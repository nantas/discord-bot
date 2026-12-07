import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ReviewRef, Target } from "./event_store.ts";
import { isGitHubRef, type ObjectRef } from "./event_router.ts";
import { GitHubObjectUnavailable } from "./event_github.ts";
import { isSequence, jsonObject } from "./relay/pointer.ts";
import { parseHandoff, type Handoff } from "./durable_handoff.ts";
import type { DurableRuntime } from "./durable_runtime.ts";
import { isRepositoryName } from "./native_config.ts";
import { callbackScopes, DurableError, type IssueDraftBinding, type Scope, type Transaction } from "./durable_store.ts";

function bad(detail?: string): never { throw new DurableError(400, "invalid_callback", detail); }
function text(value: unknown, field: string, limit = 256) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0")) {
    return bad(`${field} must be a non-empty string of at most ${limit} characters without NUL`);
  }
  return value;
}
function optionalHandoff(value: unknown) {
  if (value === undefined) return null;
  return parseHandoff(value) ?? bad("handoff must satisfy the Handoff schema and include summary");
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(",")}}`;
  return JSON.stringify(value);
}
function eventFilters(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 30) return bad("eventActions must contain 1 to 30 filters");
  return value.map((entry) => {
    const filter = jsonObject(entry);
    if (!filter || !Array.isArray(filter.actions) || !filter.actions.length || filter.actions.length > 30) {
      return bad("each eventActions filter must have 1 to 30 actions");
    }
    const event = text(filter.event, "eventActions.event", 64);
    const actions = filter.actions.map((action) => text(action, "eventActions.actions entry", 64));
    if (![event, ...actions].every((part) => /^[a-z0-9_]+$/.test(part))) return bad("event filter names and actions must use lowercase letters, digits or underscores");
    return { event, actions };
  });
}
type ReviewOperation = { operation: "claim" | "begin" | "receipt"; ref: ReviewRef; reviewId?: number };
type CallbackEvidence = { ref?: ObjectRef; live?: Transaction["observed"]; version?: number; review?: ReviewOperation;
  handoff?: Handoff | null; question?: string; issue?: IssueDraftBinding };

function issueDraft(data: Record<string, unknown>): IssueDraftBinding {
  const value = jsonObject(data.draft);
  const targetRepository = text(data.targetRepository, "targetRepository").toLowerCase();
  if (!isRepositoryName(targetRepository)) return bad("targetRepository must be an owner/repo name");
  if (!value || Object.keys(value).some(key => !["title", "body", "labels", "initialStage"].includes(key))) return bad("draft must be an object with title, body and optional labels and initialStage");
  const title = text(value.title, "draft.title").normalize("NFC").trim();
  const body = text(value.body, "draft.body", 48 * 1024).normalize("NFC").replace(/\r\n?/g, "\n").trim();
  if (/[\r\n\p{Cc}]/u.test(title)) return bad("draft.title must be a single line without control characters");
  const inputLabels = value.labels;
  if (inputLabels !== undefined && (!Array.isArray(inputLabels) || inputLabels.length > 50)) return bad("draft.labels must be an array of at most 50 labels");
  const labels = [...new Set((inputLabels ?? []).map(label => text(label, "draft.labels entry", 50).normalize("NFC").trim()))].sort();
  if (labels.some(label => /\p{Cc}/u.test(label))) return bad("draft.labels must not contain control characters");
  const initialStage = value.initialStage === undefined ? undefined : text(value.initialStage, "draft.initialStage", 64);
  if (initialStage !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(initialStage)) return bad("draft.initialStage must start with an alphanumeric character and contain only letters, digits, underscores or hyphens");
  const draft = { title, body, ...(labels.length ? { labels } : {}), ...(initialStage !== undefined && { initialStage }) };
  return { targetRepository, draft, draftHash: createHash("sha256").update(canonical(draft)).digest("hex") };
}

function approvalScope(data: Record<string, unknown>, tx: Transaction) {
  const { scope } = data;
  if (scope === "work" || scope === "pr-review" && tx.ref.object.kind === "pull_request") {
    if (data.draft !== undefined || data.targetRepository !== undefined) return bad("draft and targetRepository are only allowed for issue-create");
    return scope;
  }
  if (scope === "issue-create" && tx.role === tx.envelope.role && (tx.role === "execution" || tx.role === "review")) return scope;
  return bad("scope must be work, pr-review for a pull request, or issue-create for the primary session");
}

async function verify(runtime: DurableRuntime, scope: Scope, tx: Transaction, data: Record<string, unknown>): Promise<CallbackEvidence> {
  const signal = AbortSignal.timeout(8_000);
  if (tx.envelope.action === "CONSULT") {
    if (scope === "approvals" && data.scope !== "issue-create") throw new DurableError(403, "consult_read_only");
    if (scope === "phase" && data.effect !== undefined) {
      const effect = jsonObject(data.effect);
      const prefix = `work:${tx.transactionId}:`;
      if (typeof effect?.key !== "string" || !effect.key.startsWith(prefix)) throw new DurableError(403, "consult_read_only");
      const issueCreation = /^issue-create(?::([a-f0-9]{64}))?$/.exec(effect.key.slice(prefix.length));
      const settling = effect.receipt !== undefined && runtime.store.effect(effect.key)?.transactionId === tx.transactionId;
      if (!issueCreation || !settling && !runtime.store.canRegisterIssueCreation(tx, issueCreation[1])) {
        throw new DurableError(403, "consult_read_only");
      }
    }
  }
  if (scope === "phase" && data.review !== undefined) {
    if (data.handoff !== undefined) return bad("handoff must be omitted for review operations");
    const review = jsonObject(data.review);
    if (!review) return bad("review must be an object");
    const { operation, number, headSha } = review;
    if (operation !== "claim" && operation !== "begin" && operation !== "receipt") return bad("review.operation must be claim, begin or receipt");
    if (!isSequence(number) || !number) return bad("review.number must be a positive integer");
    if (typeof headSha !== "string" || headSha.length !== 40 || !/^[a-f0-9]+$/.test(headSha)) {
      return bad("review.headSha must be 40 lowercase hexadecimal characters");
    }
    let reviewId: number | undefined;
    if (operation === "receipt") {
      if (!isSequence(review.reviewId) || !review.reviewId) return bad("review.reviewId must be a positive integer for receipt");
      reviewId = review.reviewId;
    }
    const ref = await runtime.reviewCallbackState(tx, number, headSha, reviewId, signal);
    return { review: { operation, ref, reviewId }, version: tx.version };
  }
  if (scope === "approvals") {
    const approval = approvalScope(data, tx);
    const handoff = optionalHandoff(data.handoff);
    const question = data.question === undefined && handoff ? undefined : text(data.question, "question", 1_500);
    let issue: IssueDraftBinding | undefined;
    if (approval === "issue-create") {
      if (!handoff) return bad("issue-create requires handoff");
      issue = issueDraft(data);
      runtime.assertIssueTarget(tx, issue.targetRepository);
    }
    // The feedback draft authorizes creating a separate Issue, independently of the source object lifecycle.
    return { live: issue ? tx.observed : await runtime.approvalState(tx, signal), version: tx.version, handoff, question, issue };
  }
  if (scope !== "subscriptions" || data.operation !== "register") return {};
  if (!isGitHubRef(tx.ref)) throw new DurableError(403, "subscription_object_out_of_scope");
  const auxiliary = tx.role === "review" && tx.ref.object.kind === "issue" && runtime.store.reviewTarget(tx, tx.sessionId);
  if (auxiliary) {
    const object = data.object === undefined ? undefined : jsonObject(data.object);
    if (data.object !== undefined && (object?.kind !== "pull_request" || object.number !== auxiliary.pr_number)) {
      throw new DurableError(403, "subscription_object_out_of_scope");
    }
    return { ref: { repository: tx.ref.repository, object: { kind: "pull_request", number: auxiliary.pr_number } } };
  }
  if (data.object === undefined) return {};
  const object = jsonObject(data.object);
  if (object?.kind === tx.ref.object.kind && object.number === tx.ref.object.number) return {};
  if (object?.kind !== "pull_request" || !isSequence(object.number) || !object.number) throw new DurableError(403, "subscription_object_out_of_scope");
  return { ref: await runtime.relatedPullRequest(tx, object.number, signal), version: tx.version };
}

function apply(runtime: DurableRuntime, scope: Scope, tx: Transaction, requestId: string, data: Record<string, unknown>, evidence: CallbackEvidence) {
  const { bus, store } = runtime;
  const binding: Target = { transactionId: tx.transactionId, role: tx.role, sessionId: tx.sessionId, generation: tx.generation };
  if (evidence.version !== undefined && tx.version !== evidence.version) throw new DurableError(409, "transaction_changed");
  switch (scope) {
    case "phase": {
      const exited = store.primaryRunnerExited(tx);
      if (evidence.review) {
        const { ref, operation, reviewId } = evidence.review;
        if (operation !== "receipt" && exited) throw new DurableError(409, "lease_unavailable");
        return store.reviewClaim(ref, tx, operation, requestId, reviewId);
      }
      if (tx.role !== tx.envelope.role) throw new DurableError(403, "primary_session_required");
      if (data.status !== "running" && data.status !== "completed" && data.status !== "waiting-external" &&
        data.status !== "waiting-human") return bad("status must be running, completed, waiting-external or waiting-human");
      if (!isSequence(data.version)) return bad("version must be a non-negative integer");
      if (data.version !== tx.version) throw new DurableError(409, "transaction_changed");
      if (tx.status === "waiting-approval" || store.readyApprovals(tx.transactionId).length) throw new DurableError(409, "approval_pending");
      const phase = text(data.phase, "phase");
      const summary = text(data.summary, "summary", 8_000);
      const handoff = optionalHandoff(data.handoff);
      const reason = data.waitingReason === undefined ? null : text(data.waitingReason, "waitingReason", 1500);
      if (data.status === "waiting-human" && (!reason || !handoff)) return bad("waiting-human requires waitingReason and handoff");
      const checkpoint = data.checkpoint === undefined ? tx.checkpoint : text(data.checkpoint, "checkpoint", 16_000);
      if (data.approvalRequestId !== undefined) runtime.ackDecision(binding, text(data.approvalRequestId, "approvalRequestId"));
      if (data.effect !== undefined) {
        const effect = jsonObject(data.effect);
        if (!effect) return bad("effect must be an object");
        const key = text(effect.key, "effect.key");
        const expected = `work:${tx.transactionId}:`;
        if (!key.startsWith(expected)) return bad("effect.key must start with work:<transactionId>:");
        const target = text(effect.target, "effect.target", 1000);
        const existing = store.effect(key);
        if (existing && (existing.transactionId !== tx.transactionId || existing.target !== target || existing.kind !== "work")) {
          throw new DurableError(409, "effect_conflict");
        }
        if (!existing && effect.receipt !== undefined) throw new DurableError(409, "effect_intent_required");
        if (!existing) {
          if (exited) throw new DurableError(409, "lease_unavailable");
          store.beginEffect(key, tx.transactionId, "work", target);
        } else if (effect.receipt !== undefined) {
          const receipt = text(effect.receipt, "effect.receipt", 8000);
          if (existing.receipt && existing.receipt !== receipt) throw new DurableError(409, "effect_conflict");
          store.finishEffect(key, receipt);
        }
      }
      if (data.status === "completed") {
        if (store.unresolvedEffects(tx.transactionId).length) throw new DurableError(409, "effect_pending");
        if (store.hasPendingSupplement(tx.transactionId)) throw new DurableError(409, "discord_supplement_pending");
      }
      if (data.heartbeat === true && data.status === "running" && !exited) store.renew(tx);
      return store.phase(tx, phase, data.status, summary, checkpoint, reason, handoff);
    }
    case "subscriptions": {
      if (data.operation === "unregister") return bus.unsubscribe({ ...binding, requestId,
        subscriptionId: text(data.subscriptionId, "subscriptionId"), reason: text(data.reason, "reason"), evidenceRef: text(data.evidenceRef, "evidenceRef", 1000) });
      if (data.operation !== "register") return bad("operation must be register or unregister");
      const ref = evidence.ref ?? tx.ref;
      if (!isGitHubRef(ref)) throw new DurableError(403, "subscription_object_out_of_scope");
      return bus.subscribe({ ...binding, ...ref, requestId, replayAfter: tx.replayAfter, eventActions: eventFilters(data.eventActions) });
    }
    case "deliveries/ack": {
      if (data.approvalRequestId !== undefined) {
        if (data.deliveryRequestId !== undefined || data.deliveryId !== undefined || data.eventKey !== undefined) return bad("approvalRequestId must be sent without deliveryRequestId, deliveryId or eventKey");
        const approvalRequestId = text(data.approvalRequestId, "approvalRequestId");
        runtime.ackDecision(binding, approvalRequestId);
        return { approvalRequestId };
      }
      const deliveryRequestId = text(data.deliveryRequestId, "deliveryRequestId");
      if (store.events.db.prepare("SELECT stale FROM event_deliveries WHERE deliveryRequestId = ?").get(deliveryRequestId)?.stale === 1) {
        throw new DurableError(409, "delivery_receipt_mismatch");
      }
      return bus.ackDelivery({ ...binding, deliveryRequestId, deliveryId: text(data.deliveryId, "deliveryId"), eventKey: text(data.eventKey, "eventKey") });
    }
    case "approvals": {
      const approval = approvalScope(data, tx);
      const workflow = runtime.workflow(tx);
      if (!workflow || workflow.configRevision !== tx.envelope.route.configRevision) throw new DurableError(409, "workflow_binding_changed");
      if (evidence.issue) runtime.assertIssueTarget(tx, evidence.issue.targetRepository);
      return store.openApproval(tx, requestId, approval, evidence.question, workflow.approval.approverGroup, evidence.live!, evidence.handoff, evidence.issue);
    }
    case "heartbeat": return { ok: true, leaseUntil: store.renew(tx), directive: "continue", version: tx.version, phase: tx.phase, status: tx.status };
  }
}

const operatorPath = "/v1/operator/transactions/retry";
const cancelPath = "/v1/operator/cancel";
const digest = (value: string) => createHash("sha256").update(value).digest();

type ResponseObserver = (status: number, error?: { code: string; detail?: string }) => void;

async function handle(request: IncomingMessage, response: ServerResponse, runtime: DurableRuntime,
  operatorSecret: (() => string | undefined) | undefined, shutdown: AbortSignal, onResponseStatus?: ResponseObserver) {
  response.setHeader("content-type", "application/json");
  response.setHeader("cache-control", "no-store");
  let callbackError: { code: string; detail?: string } | undefined;
  if (onResponseStatus) response.once("finish", () => onResponseStatus(response.statusCode, callbackError));
  const reply = (status: number, body: unknown) => {
    if (status >= 400 && body && typeof body === "object" && "error" in body && typeof body.error === "string") {
      callbackError = { code: body.error, ...("detail" in body && typeof body.detail === "string" && { detail: body.detail }) };
    }
    response.writeHead(status);
    response.end(JSON.stringify(body));
  };
  try {
    const port = request.socket.localPort;
    if (request.headers.host !== `127.0.0.1:${port}` || request.headers.origin) throw new DurableError(403, "invalid_origin");
    const scope = callbackScopes.find((path) => request.url === `/v1/callbacks/${path}`);
    const cancel = request.url === cancelPath;
    const operator = (cancel || request.url === operatorPath) && operatorSecret !== undefined;
    if (request.method !== "POST" || !scope && !operator) throw new DurableError(404, "unknown_callback");
    const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (operator) {
      const hash = token && digest(token);
      if (!hash || runtime.store.isWorkerCapabilityDigest(hash)) throw new DurableError(401, "invalid_operator_credential");
      const configured = operatorSecret();
      if (!configured || !timingSafeEqual(hash, digest(configured))) throw new DurableError(401, "invalid_operator_credential");
    } else if (!token || !/^dcb_cap_[A-Za-z0-9_-]{43}$/.test(token)) throw new DurableError(401, "invalid_capability");
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) throw new DurableError(415, "invalid_media_type");
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > 64 * 1024) {
        response.setHeader("connection", "close");
        throw new DurableError(413, "callback_too_large");
      }
      chunks.push(chunk);
    }
    let data: Record<string, unknown> | undefined;
    try { data = jsonObject(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)))); }
    catch { return bad("body must be valid UTF-8 JSON"); }
    if (!data) return bad("body must be a JSON object");
    if (!isSequence(data.generation) || !data.generation) return bad("generation must be a positive integer");
    shutdown.throwIfAborted();
    if (operator && cancel) {
      if (!isSequence(data.version) || !data.version || Object.keys(data).some(key =>
        !["transactionId", "generation", "version", "reason"].includes(key))) return bad("cancel requires a positive version and only transactionId, generation, version and reason");
      const result = runtime.cancelTransaction(text(data.transactionId, "transactionId"), { generation: data.generation, version: data.version },
        text(data.reason, "reason", 8000), "loopback-operator");
      return reply(200, { transactionId: result.transactionId, generation: result.generation, version: result.version, status: result.status });
    }
    if (operator) {
      if (!isSequence(data.version) || !data.version || Object.keys(data).some((key) =>
        !["transactionId", "generation", "version", "evidence", "reconciled"].includes(key))) return bad("retry requires a positive version and only transactionId, generation, version, evidence and optional reconciled");
      const reconciled = new Map<string, string>();
      if (data.reconciled !== undefined) {
        const receipts = jsonObject(data.reconciled);
        if (!receipts) return bad("reconciled must be an object of effect keys and receipts");
        for (const [key, receipt] of Object.entries(receipts)) reconciled.set(text(key, "reconciled key"), text(receipt, "reconciled receipt", 8000));
      }
      const result = await runtime.retryBlocked(text(data.transactionId, "transactionId"), { generation: data.generation, version: data.version },
        text(data.evidence, "evidence", 8000), { reconciled, actor: "loopback-operator", signal: AbortSignal.any([shutdown, AbortSignal.timeout(30_000)]) });
      return reply(200, { transactionId: result.transactionId, generation: result.generation, version: result.version, status: result.status });
    }
    if (!scope || data.role !== "execution" && data.role !== "review") return bad("role must be execution or review");
    const binding: Target = { transactionId: text(data.transactionId, "transactionId"), role: data.role,
      sessionId: text(data.sessionId, "sessionId"), generation: data.generation };
    const requestId = text(data.requestId, "requestId");
    const tx = runtime.store.authenticate(binding, token, scope);
    const evidence = tx.status !== "running" || runtime.store.hasCallback(tx.transactionId, requestId)
      ? {} : await verify(runtime, scope, tx, data);
    shutdown.throwIfAborted();
    const receipt = runtime.store.callback(binding, token, scope, requestId, canonical(data),
      (current) => apply(runtime, scope, current, requestId, data, evidence));
    reply(200, receipt);
    if (scope === "approvals" || scope === "phase" && data.status !== undefined && data.status !== "running") runtime.scheduleSoon();
  } catch (error) {
    if (error instanceof DurableError) return reply(error.status, { error: error.message, ...(error.detail && { detail: error.detail }) });
    if (error instanceof GitHubObjectUnavailable) return reply(409, { error: "github_object_changed" });
    const code = error instanceof Error ? error.message : "";
    if (["delivery_receipt_mismatch", "callback_request_conflict", "subscription_binding_mismatch", "subscription_replay_cursor_ahead"].includes(code)) {
      return reply(409, { error: code });
    }
    reply(500, { error: "callback_failed" });
  }
}

export async function openDurableCallbacks(runtime: DurableRuntime,
  options: { host?: string; port?: number; operatorSecret?: () => string | undefined;
    onResponseStatus?: ResponseObserver } = {}) {
  const { host = "127.0.0.1", port = 5433, operatorSecret, onResponseStatus } = options;
  if (host !== "127.0.0.1") throw new Error("callback_listener_requires_loopback");
  const shutdown = new AbortController();
  const pending = new Set<Promise<void>>();
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (request, response) => {
    const task = handle(request, response, runtime, operatorSecret, shutdown.signal, onResponseStatus);
    pending.add(task);
    void task.then(() => pending.delete(task), () => pending.delete(task));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolve(); });
  });
  const { port: actual } = server.address() as AddressInfo;
  return { url: `http://${host}:${actual}`, close: async () => {
    shutdown.abort();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    await Promise.allSettled(pending);
  } };
}
