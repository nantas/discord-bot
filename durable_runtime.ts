import { notifySummary, type PresentationSlot } from "./durable_notice.ts";
import { randomUUID } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { BucketSecrets } from "./bucket_entries.ts";
import type { EventBus } from "./event_bus.ts";
import { GitHubObjectUnavailable, retryDelayMs, type ReadApprovalLifecycle, type ReadApprovalReviews, type ReadGitHubReview, type ReadPublishedReview, type ReadRelatedPullRequest, type ReconcileReviewPublication } from "./event_github.ts";
import { isGitHubRef, isStale, stableKey, validDiscordDispatch, type DiscordDispatchEnvelope, type ObjectRef, type ObjectState, type ReadObject, type Workflow } from "./event_router.ts";
import type { Delivery, RouteIntent, Target } from "./event_store.ts";
import { type NativeConfig } from "./native_config.ts";
import { gitWorktrees, protocolRevisionDriftReason, worktreeCleanupBlockReasons, type WorktreeCleanupResult, type WorktreeProvider } from "./durable_worktree.ts";
import type { EventPointer } from "./relay/pointer.ts";
import { parentHandoffContext, piSessionUnrecoverableExit, runnerName, type DurableRunner, type RunnerInventory } from "./durable_runner.ts";
import { evaluateRunnerLifecycle, planAdmitQueue, type QueueCandidate, type RunnerObservation } from "./durable_lifecycle.ts";
import { approvalFingerprint, DurableError, DurableStore, terminalStatus, type Approval, type ApprovalReply, type DiscordDispatchScope, type Effect, type PhaseHandoffRecord, type ReviewReconciliation, type Transaction } from "./durable_store.ts";

export type DurablePresentation = {
  notify(intent: RouteIntent, workflow: Workflow, signal?: AbortSignal): Promise<void>;
  approval(tx: Transaction, approval: Approval, signal?: AbortSignal): Promise<void>;
  blocker(tx: Transaction, signal?: AbortSignal): Promise<void>;
  syncRetiredSlot?(slot: PresentationSlot, signal?: AbortSignal): Promise<void>;
  resolveBlocker?(slot: PresentationSlot, signal?: AbortSignal): Promise<void>;
  handoff?(tx: Transaction, item: PhaseHandoffRecord, signal?: AbortSignal): Promise<void>;
};

type DiscordDispatchResult = {
  transactionId: string; action?: "CONSULT" | "EXEC"; approvalId?: string;
  disposition?: "merged" | "invalidated" | "rejected" | "pending-approval" | "dispatched";
  reused?: boolean; status?: Transaction["status"];
  activeExecution?: { transactionId: string; action: Transaction["envelope"]["action"]; status: Transaction["status"]; phase: string };
};

export class DurableRuntime {
  readonly store: DurableStore;
  readonly bus: EventBus;
  readonly config: NativeConfig;
  private readonly owner: string;
  private readonly runner: DurableRunner;
  private readonly worktrees: WorktreeProvider;
  private readonly readObject: ReadObject;
  private readonly readRepositoryId?: (workflow: Workflow, signal?: AbortSignal) => Promise<number>;
  private readonly readReview: ReadGitHubReview;
  private readonly readApprovalReviews?: ReadApprovalReviews;
  private readonly readPublishedReview: ReadPublishedReview;
  private readonly reconcileReviewPublication: ReconcileReviewPublication;
  private readonly readLifecycle: ReadApprovalLifecycle;
  private readonly readRelated: ReadRelatedPullRequest;
  private readonly presentation: DurablePresentation;
  private readonly callbackUrl: string;
  private readonly secrets: BucketSecrets;
  private tick?: Promise<void>;
  private cleanupTick?: Promise<void>;
  private wake?: AbortController;
  private wakeRequested = false;
  private readonly terminatingTerminals = new Set<string>();
  private readonly pendingReviewAdmissions = new Map<string, Set<{ invalidated: boolean }>>();
  private readonly retryAfter = new Map<string, number>();
  private readonly launchAbsence = new Map<string, { key: string; since: number }>();
  private readonly approvalReconcileAfter = new Map<string, number>();
  private readonly sending = new Set<string>();
  private readonly stepping = new Set<string>();

  constructor({ bus, config, runner, readObject, readRepositoryId, readReview, readApprovalReviews, readPublishedReview, reconcileReviewPublication, readLifecycle, readRelated, presentation, callbackUrl, store, owner, worktrees, secrets = () => undefined }: {
    bus: EventBus; config: NativeConfig; runner: DurableRunner; readObject: ReadObject; readReview: ReadGitHubReview;
    readApprovalReviews?: ReadApprovalReviews;
    readRepositoryId?: DurableRuntime["readRepositoryId"];
    readLifecycle: ReadApprovalLifecycle; readRelated: ReadRelatedPullRequest; readPublishedReview: ReadPublishedReview;
    reconcileReviewPublication: ReconcileReviewPublication;
    presentation: DurablePresentation;
    callbackUrl?: string; store?: DurableStore; owner?: string; worktrees?: WorktreeProvider; secrets?: BucketSecrets;
  }) {
    this.owner = owner ?? randomUUID();
    this.bus = bus;
    this.config = config;
    this.runner = runner;
    this.worktrees = worktrees ?? gitWorktrees(config.trustedRoots);
    this.readObject = readObject;
    this.readRepositoryId = readRepositoryId;
    this.readReview = readReview;
    this.readApprovalReviews = readApprovalReviews;
    this.readPublishedReview = readPublishedReview;
    this.reconcileReviewPublication = reconcileReviewPublication;
    this.readLifecycle = readLifecycle;
    this.readRelated = readRelated;
    this.presentation = presentation;
    this.secrets = secrets;
    this.callbackUrl = callbackUrl ?? `http://127.0.0.1:${config.global.callbackListener.port}`;
    this.store = store ?? new DurableStore(bus.store, { leaseMs: config.global.transaction.leaseSeconds * 1000,
      maxConcurrent: config.global.transaction.maxConcurrentTransactions });
  }

  workflow(tx: Transaction) { return this.config.workflows.get(tx.ref.repository.fullName); }

  existingDiscordDispatch(transactionId: string, eventKey?: string): DiscordDispatchResult | undefined {
    const approval = this.store.approval(stableKey("discord-exec", transactionId, 1, 1));
    const merged = eventKey && this.store.supplementTarget(eventKey);
    if (merged) return { transactionId: merged, action: "EXEC" as const, disposition: "merged" as const,
      ...(approval && { approvalId: approval.approvalId }) };
    if (approval?.scope === "discord-supplement") return { transactionId: approval.transactionId, action: "EXEC" as const,
      disposition: approval.invalidated ? "invalidated" : approval.receipt ? "rejected" : "pending-approval", approvalId: approval.approvalId };
    const tx = this.store.transaction(transactionId);
    const reused = eventKey ? this.store.reusedConsult(eventKey) : undefined;
    if (reused) return this.consultDispatchResult(reused, true);
    if (tx?.envelope.object.kind !== "discord_request") return;
    if (tx.envelope.action === "CONSULT") return this.consultDispatchResult(tx, false);
    return { transactionId, ...(tx.envelope.object.issueNumber && { action: "EXEC" as const, disposition: "dispatched" as const }),
      ...(approval && { approvalId: approval.approvalId }) };
  }

  private consultDispatchResult(tx: Transaction, reused: boolean) {
    const target = this.consultObject(tx.envelope);
    const active = target && this.store.activeObject(...target, false);
    return { transactionId: tx.transactionId, reused, status: tx.status, action: "CONSULT" as const,
      ...(active && { activeExecution: { transactionId: active.transactionId, action: active.envelope.action, status: active.status, phase: active.phase } }) };
  }

  private consultObject({ repository, object }: Transaction["envelope"]) {
    if (object.kind !== "discord_request") return [repository, object.kind, object.number] as const;
    if (object.issueNumber !== undefined) return [repository, "issue", object.issueNumber] as const;
    if (object.pullRequestNumber !== undefined) return [repository, "pull_request", object.pullRequestNumber] as const;
  }

  private dispatchWorkspace(envelope: Transaction["envelope"], workflow: Workflow) {
    try { return this.worktrees.path(workflow, envelope.transactionId); }
    catch (error) {
      if (envelope.action !== "CONSULT") throw error;
      // A failed plan allocated no workspace. Admission and the terminal failure commit together.
      return "";
    }
  }

  dispatchDiscord(envelope: DiscordDispatchEnvelope, workflow: Workflow, scope: DiscordDispatchScope, needsApproval: boolean): DiscordDispatchResult {
    if (!validDiscordDispatch(envelope)) throw new DurableError(400, "invalid_discord_dispatch");
    if (workflow.repository !== envelope.repository || workflow.configRevision !== envelope.route.configRevision) {
      throw new DurableError(409, "workflow_binding_changed");
    }
    return this.store.events.atomic(() => {
      const { transactionId, event } = envelope;
      const previous = this.existingDiscordDispatch(transactionId, event.eventKey);
      if (previous) return previous;
      if (envelope.action === "CONSULT") {
        const target = this.consultObject(envelope);
        const existing = target && this.store.activeObject(...target, true);
        if (existing) {
          this.store.recordConsultReuse(event.eventKey, existing.transactionId);
          return this.consultDispatchResult(existing, true);
        }
      }
      const issueNumber = envelope.object.issueNumber;
      const active = envelope.action === "EXEC" && issueNumber !== undefined ? this.store.activeIssue(workflow.repository, issueNumber) : undefined;
      if (active) {
        if (active.envelope.route.configRevision !== workflow.configRevision) throw new DurableError(409, "workflow_binding_changed");
        if (active.status === "waiting-approval" && this.store.pendingApproval(active.transactionId)?.scope === "discord-exec") {
          throw new DurableError(409, "issue_dispatch_pending_approval");
        }
        if (needsApproval) this.store.openSupplementApproval(active, envelope, workflow.approval.approverGroup);
        else this.store.events.deliverDiscordIssue(active, envelope);
      } else {
        const workspace = this.dispatchWorkspace(envelope, workflow);
        const tx = this.store.admitDiscord(envelope, workspace, scope, needsApproval);
        if (!workspace) this.halt(tx, "worktree_unavailable");
        if (needsApproval) this.store.openControlApproval(tx, "discord-exec", issueNumber === undefined ? envelope.object.summary
          : `Issue #${issueNumber}\n${envelope.object.summary}`, workflow.approval.approverGroup);
      }
      return this.existingDiscordDispatch(transactionId, event.eventKey)!;
    });
  }

  assertIssueTarget(tx: Transaction, repository: string) {
    const scope = tx.discordScope;
    const origin = scope ? this.config.workflows.get(scope.originatingRepository) : this.workflow(tx);
    if (!origin || origin.configRevision !== (scope?.originatingConfigRevision ?? tx.envelope.route.configRevision) ||
      scope?.issueTargetRepository !== undefined && scope.issueTargetRepository !== repository ||
      !(origin.allowedIssueTargetRepos ?? [origin.repository]).includes(repository)) {
      throw new DurableError(403, "issue_target_not_allowed");
    }
  }

  proposeRecovery(id: string, allowedRepos: readonly string[], question: string) {
    const tx = this.store.transaction(id);
    const workflow = tx && this.workflow(tx);
    if (!tx || !workflow || !allowedRepos.includes(workflow.repository)) throw new DurableError(404, "transaction_not_found");
    if (tx.status !== "waiting-human" || workflow.configRevision !== tx.envelope.route.configRevision) throw new DurableError(409, "transaction_changed");
    const effectKeys = this.recoveryKeys(id);
    const details = effectKeys.length ? `\n待核实的外部操作（${effectKeys.length} 项）\n${effectKeys.join("\n")}` : "\n无待对账的工作或启动副作用。";
    return this.store.openControlApproval(tx, "tx-recovery", `恢复阻塞事务\n${question}${details}`, workflow.approval.approverGroup, { effectKeys });
  }

  private recoveryKeys(id: string) {
    return this.store.unresolvedEffects(id).filter(({ kind }) => kind === "work" || kind === "runner-launch").map(({ key }) => key).sort();
  }

  async approvalState(tx: Transaction, signal?: AbortSignal) {
    const workflow = this.workflow(tx);
    if (!workflow || workflow.configRevision !== tx.envelope.route.configRevision) throw new DurableError(409, "workflow_binding_changed");
    if (!isGitHubRef(tx.ref)) return tx.observed;
    const live = await this.readObject(tx.ref, workflow, signal);
    if (live.state !== "open" || live.kind !== tx.ref.object.kind || approvalFingerprint(live) !== approvalFingerprint(tx.observed)) {
      throw new DurableError(409, "github_object_changed");
    }
    return live;
  }

  async relatedPullRequest(tx: Transaction, number: number, signal?: AbortSignal): Promise<ObjectRef> {
    const workflow = this.workflow(tx);
    if (tx.role !== "execution" || tx.envelope.action === "CONSULT" || !isGitHubRef(tx.ref) || tx.ref.object.kind !== "issue" || !workflow || workflow.configRevision !== tx.envelope.route.configRevision ||
      !await this.readRelated(tx.ref, number, workflow, signal)) throw new DurableError(403, "subscription_object_out_of_scope");
    const ref = { repository: tx.ref.repository, object: { kind: "pull_request" as const, number } };
    await this.readObject(ref, workflow, signal); // Confirms the numeric repository identity and target.
    return ref;
  }

  async bindReviewSession(id: string, expected: { generation: number; version: number }, number: number,
    sessionId: string, terminal: string | null, signal?: AbortSignal) {
    const tx = this.store.transaction(id);
    if (!tx || tx.version !== expected.version || tx.generation !== expected.generation) throw new DurableError(409, "transaction_changed");
    if (!Number.isSafeInteger(number) || number < 1 || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) ||
      terminal !== null && !/^[a-z0-9_-]{1,32}$/.test(terminal)) throw new DurableError(400, "invalid_review_binding");
    if (!terminal) {
      await this.relatedPullRequest(tx, number, signal);
      return this.store.bindReviewSession(tx, sessionId, number, terminal);
    }
    if (this.terminatingTerminals.has(terminal)) throw new DurableError(409, "terminal_cleanup_in_progress");
    const admission = { invalidated: false };
    const pending = this.pendingReviewAdmissions.get(terminal) ?? new Set();
    pending.add(admission);
    this.pendingReviewAdmissions.set(terminal, pending);
    try {
      await this.relatedPullRequest(tx, number, signal);
      const identity = await this.runner.identify?.(terminal, tx.workspace, signal);
      if (admission.invalidated || this.terminatingTerminals.has(terminal)) {
        throw new DurableError(409, "terminal_cleanup_in_progress");
      }
      return this.store.bindReviewSession(tx, sessionId, number, terminal, identity);
    } finally {
      pending.delete(admission);
      if (!pending.size) this.pendingReviewAdmissions.delete(terminal);
    }
  }

  async reviewCallbackState(tx: Transaction, number: number, headSha: string, reviewId?: number, signal?: AbortSignal) {
    const workflow = this.workflow(tx);
    if (!workflow || workflow.configRevision !== tx.envelope.route.configRevision || tx.role !== "review") {
      throw new DurableError(403, "review_session_required");
    }
    const expected = tx.ref.object.kind === "discord_request" ? tx.discordScope?.pullRequestNumber
      : tx.ref.object.kind === "pull_request" ? tx.ref.object.number : this.store.reviewTarget(tx, tx.sessionId)?.pr_number;
    if (expected !== number) throw new DurableError(403, "review_object_out_of_scope");
    const ref = await this.reviewRef(tx, workflow, number, signal);
    const live = await this.readObject(ref, workflow, signal);
    if (live.kind !== "pull_request" || (reviewId === undefined && (live.headSha !== headSha || live.state !== "open")) ||
      ("headSha" in tx.envelope.object && tx.envelope.object.headSha !== headSha)) throw new DurableError(409, "github_review_stale");
    if (reviewId !== undefined && !await this.readPublishedReview(ref, workflow, headSha,
      stableKey("review", ref.repository.id, number, headSha), reviewId, signal)) throw new DurableError(409, "review_receipt_mismatch");
    return { repositoryId: ref.repository.id, prNumber: number, headSha };
  }

  private async reviewRef(tx: Transaction, workflow: Workflow, number: number, signal?: AbortSignal): Promise<ObjectRef> {
    const id = isGitHubRef(tx.ref) ? tx.ref.repository.id : await this.readRepositoryId?.(workflow, signal);
    if (id === undefined || !Number.isSafeInteger(id) || id <= 0) throw new DurableError(409, "review_repository_unavailable");
    return { repository: { fullName: workflow.repository, id }, object: { kind: "pull_request", number } };
  }

  async dispatch(intent: RouteIntent, workflow: Workflow, signal?: AbortSignal) {
    if (intent.decision.action === "NOTIFY") {
      if (notifySummary(intent)) await this.presentation.notify(intent, workflow, signal);
      return;
    }
    let admitted = intent;
    if (!intent.state.scopeFingerprint) {
      // A route already frozen by #3 has the original object coordinates but no scope digest.
      const live = await this.readObject(intent.ref, workflow, signal);
      if (approvalFingerprint({ ...live, scopeFingerprint: undefined }) !== approvalFingerprint(intent.state)) {
        throw new DurableError(409, "dispatch_object_changed");
      }
      admitted = { ...intent, state: { ...intent.state, scopeFingerprint: live.scopeFingerprint } };
    }
    this.store.events.atomic(() => {
      const envelope = admitted.envelope!;
      const { action, object, event, transactionId } = envelope;
      if (action === "CONSULT" && object.kind !== "discord_request") {
        if (this.store.transaction(transactionId) || this.store.reusedConsult(event.eventKey)) {
          return this.bus.store.finishRoute(intent.requestId, "complete");
        }
        const active = this.store.activeObject(workflow.repository, object.kind, object.number, true);
        if (active) {
          this.store.recordConsultReuse(event.eventKey, active.transactionId);
          return this.bus.store.finishRoute(intent.requestId, "complete");
        }
      }
      if (action === "EXEC" && object.kind === "issue" &&
        this.store.activeIssue(workflow.repository, object.number)?.envelope.object.kind === "discord_request") {
        // Keep the GitHub route pending for live-object revalidation after Discord EXEC releases the Issue.
        throw new DurableError(409, "issue_exec_active");
      }
      const workspace = this.dispatchWorkspace(envelope, workflow);
      const tx = this.store.admit(admitted, workspace);
      if (!workspace && tx.status === "queued") this.halt(tx, "worktree_unavailable");
      this.bus.store.finishRoute(intent.requestId, "complete", action === "REVIEW");
    });
  }

  async deliver(delivery: Delivery, signal?: AbortSignal) {
    let tx = this.store.transaction(delivery.transactionId);
    if (tx?.role === "execution" && delivery.role === "review") {
      const auxiliary = this.store.reviewTarget(tx, delivery.sessionId);
      if (auxiliary) tx = { ...tx, role: "review", sessionId: delivery.sessionId, terminal: auxiliary.terminal, terminalName: null };
    }
    if (tx && terminalStatus(tx.status)) return this.bus.store.staleDelivery(delivery.deliveryRequestId);
    if (tx?.status === "waiting-external" && tx.generation === delivery.generation && tx.sessionId === delivery.sessionId && tx.role === delivery.role) {
      this.store.events.atomic(() => this.store.markQueued(delivery.transactionId));
      this.scheduleSoon();
      return;
    }
    if (!tx || tx.status !== "running" || !tx.terminal ||
      tx.generation !== delivery.generation || tx.sessionId !== delivery.sessionId || tx.role !== delivery.role || this.stepping.has(tx.transactionId) ||
      this.store.recordedRunnerExit(tx) || this.store.lease(tx)?.owner !== this.owner || (this.store.lease(tx)?.lease_until ?? 0) <= this.store.now()) return;
    if ("supplement" in delivery && !this.authorizedSupplement(tx, delivery.supplement)) {
      return this.bus.store.staleDelivery(delivery.deliveryRequestId);
    }
    // The worker ACKs after durable acceptance and deduplicates by the original deliveryRequestId.
    const parentHandoff = "supplement" in delivery ? parentHandoffContext(this.store, delivery.supplement.object.parentTransactionId, this.secrets) : undefined;
    await this.sendBound(tx, delivery.deliveryRequestId, { type: "event-delivery", ...delivery, parentHandoff }, signal);
  }

  private async sendBound(tx: Transaction, requestId: string, payload: object, signal?: AbortSignal) {
    const now = this.store.now();
    if ((this.retryAfter.get(requestId) ?? 0) > now || !tx.terminal || this.sending.has(tx.transactionId)) return;
    // A resend carries the same request ID and is safe for the worker's durable receiver.
    this.retryAfter.set(requestId, now + 15_000);
    this.sending.add(tx.transactionId);
    try { await this.runner.send(tx.terminalName ?? tx.terminal, JSON.stringify(payload).replaceAll("<", "\\u003c"), signal); }
    finally { this.sending.delete(tx.transactionId); }
  }

  scheduleSoon() {
    this.wakeRequested = true;
    this.wake?.abort();
  }

  async run(signal: AbortSignal) {
    try {
      while (!signal.aborted) {
        this.wakeRequested = false;
        await this.processOnce(signal);
        if (this.wakeRequested || signal.aborted) continue;
        this.wake = new AbortController();
        await delay(1_000, undefined, { signal: AbortSignal.any([signal, this.wake.signal]) }).catch(() => {});
        this.wake = undefined;
      }
    } finally { await this.cleanupTick; }
  }

  processOnce(signal?: AbortSignal): Promise<void> {
    this.tick ??= this.process(signal).finally(() => {
      this.tick = undefined;
      void this.sweepOrphanTerminals(signal);
    });
    return this.tick;
  }

  sweepOrphanTerminals(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    this.cleanupTick ??= this.drainRunnerCleanup(signal).catch(() => {
        if (!signal?.aborted) console.warn("durable_runner_cleanup_queue_failed");
      }).then(() => this.drainWorktreeCleanup(signal)).catch(() => {
        if (!signal?.aborted) console.warn("durable_worktree_cleanup_queue_failed");
    }).finally(() => { this.cleanupTick = undefined; });
    return this.cleanupTick;
  }

  private async drainRunnerCleanup(signal?: AbortSignal) {
    if (!this.runner.cleanup) return;
    for (const queued of this.store.dueRunnerCleanups(16)) {
      if (signal?.aborted) return;
      let entry = queued;
      if (entry.terminal === entry.terminalName) {
        const found = await this.runner.find(entry.terminalName, signal, entry.workspace).catch(() => "unavailable" as const);
        if (signal?.aborted) return;
        const bound = typeof found === "object" && this.store.bindRunnerCleanup(entry, found.terminal, found.createdMs);
        if (!bound) {
          // A timed-out launch may become visible after the first successful inventory read.
          const delayMs = found === "absent" && entry.attempts > 0 ? undefined : this.cleanupDelay(entry.attempts);
          this.store.finishRunnerCleanup(entry, delayMs);
          if (delayMs === undefined) this.runner.retireLaunchReceipt?.(entry.terminalName);
          continue;
        }
        entry = bound;
      }
      const { terminal, terminalName, terminalCreatedMs, workspace, mode, attempts } = entry;
      let result;
      try {
        result = await this.runner.cleanup!({ terminal, terminalName, terminalCreatedMs, workspace }, mode, {
          signal,
          authorize: (observed) => {
            if (this.store.runnerCleanupConflicts(entry, observed)) return false;
            const verified = this.store.rememberRunnerCleanupIdentity(entry, observed);
            if (!verified) return false;
            entry = verified;
            this.terminatingTerminals.add(terminal);
            for (const admission of this.pendingReviewAdmissions.get(terminal) ?? []) admission.invalidated = true;
            return true;
          },
        });
      } catch { result = { status: "unavailable" } as const; }
      finally { this.terminatingTerminals.delete(terminal); }
      if (signal?.aborted && result.status === "unavailable") return;
      if (result.status === "removed" || result.status === "skipped") {
        this.store.finishRunnerCleanup(entry);
        if (entry.mode === "close") this.scheduleSoon();
      }
      else if (result.status === "killed") this.store.finishRunnerCleanup(entry, 2_000);
      else {
        const delayMs = this.cleanupDelay(attempts);
        this.store.finishRunnerCleanup(entry, delayMs);
        console.warn("durable_runner_cleanup_unavailable", { mode, attempt: attempts + 1, delayMs });
      }
    }
  }

  private cleanupDelay(attempts: number) {
    return Math.min(300_000, 2_000 * 2 ** Math.min(attempts, 8));
  }

  private async drainWorktreeCleanup(signal?: AbortSignal) {
    if (!this.worktrees.cleanup || signal?.aborted) return;
    for (const entry of this.store.dueWorktreeCleanups(16)) {
      if (signal?.aborted) return;
      if (!this.store.worktreeCleanupReady(entry)) continue;
      const { transactionId, workspace, attempts } = entry;
      let result: WorktreeCleanupResult = { status: "unavailable" };
      let unavailableReason = "terminal_inventory_unavailable";
      try {
        const occupancy = await this.runner.hasTerminalAtWorkspace?.(workspace, signal);
        if (signal?.aborted) return;
        if (!this.store.worktreeCleanupReady(entry)) continue;
        if (occupancy === "occupied") unavailableReason = "terminal_occupied";
        if (occupancy === "clear") {
          const tx = this.store.transaction(transactionId);
          const workflow = tx && this.workflow(tx);
          unavailableReason = "worktree_provider_unavailable";
          result = workflow
            ? await this.worktrees.cleanup(workflow, transactionId, workspace, signal)
            : { status: "blocked", reason: "workflow_missing" };
        }
      } catch { /* Retry without forwarding command or provider errors to the log. */ }
      if (signal?.aborted && result.status === "unavailable") return;
      if (result.status === "unavailable") {
        const delayMs = this.cleanupDelay(attempts);
        this.store.finishWorktreeCleanup(entry, { status: "retry", delayMs });
        console.warn("durable_worktree_cleanup_unavailable", { reason: unavailableReason, attempt: attempts + 1, delayMs });
      } else {
        this.store.finishWorktreeCleanup(entry, result);
        if (result.status === "blocked") {
          const reason = worktreeCleanupBlockReasons.has(result.reason) ? result.reason : "unknown_reason";
          console.warn("durable_worktree_cleanup_blocked", { reason });
        }
      }
    }
  }

  private async process(signal?: AbortSignal) {
    if (signal?.aborted) return;
    for (const [key, time] of this.retryAfter) if (time <= this.store.now()) this.retryAfter.delete(key);
    await this.reconcileNativeActions(signal);
    await this.reconcileOpenApprovals(signal);
    for (const approval of this.store.presentationApprovals()) {
      if (signal?.aborted) return;
      const tx = this.store.transaction(approval.transactionId)!;
      await this.presentation.approval(tx, approval, signal).catch(() => {});
    }
    if (this.presentation.handoff) {
      // The phase outbox handles standalone cards. Reconcile renders waiting-human handoffs on the blocker.
      for (const item of this.store.pendingPhaseHandoffs()) {
        if (signal?.aborted) return;
        const tx = this.store.transaction(item.transactionId)!;
        try {
          await this.presentation.handoff(tx, item, signal);
          this.store.markPhaseHandoffPresented(item.handoffKey);
        } catch { /* Retain the pending item for Discord receipt reconciliation. */ }
      }
    }
    this.store.expireExecutionSlots();
    const active = this.store.active();
    const activeIds = new Set(active.map(tx => tx.transactionId));
    for (const id of this.launchAbsence.keys()) if (!activeIds.has(id)) this.launchAbsence.delete(id);
    const inventory = active.some(tx => tx.status === "running") && this.runner.listInventory
      ? await this.runner.listInventory(signal).catch(() => "offline" as const) : undefined;
    for (const tx of active) {
      if (signal?.aborted) return;
      await this.stepSafely(tx, () => this.reconcile(tx, inventory, signal), signal);
    }
    // Keep identity-checked physical cleanup independent of slot release and admission.
    void this.sweepOrphanTerminals(signal);
    const now = this.store.now();
    const plan = (time: number) => planAdmitQueue(this.store.active().filter(tx => tx.status === "queued")
      .map(tx => this.queueCandidate(tx, time)), this.store.executionCapacity(), time, this.config.global.transaction);
    for (const { id } of plan(now)) {
      if (signal?.aborted) return;
      const tx = this.store.transaction(id);
      if (tx?.status === "queued" && !this.queueCandidate(tx, now).blocked && this.store.executionSlotAvailable(id)) {
        await this.stepSafely(tx, () => this.admit(tx, signal), signal);
      }
    }
    for (const { id, queuePosition, queueBlockReason } of plan(this.store.now())) {
      this.store.recordQueuePlacement(id, queuePosition, queueBlockReason);
    }
    if (this.presentation.resolveBlocker) {
      for (const slot of this.store.recoveredBlockerSlots()) {
        if (signal?.aborted) return;
        await this.presentation.resolveBlocker(slot, signal).catch(() => {}); // Leave the open slot for the next tick.
      }
    }
    if (this.presentation.syncRetiredSlot) {
      for (const slot of this.store.pendingPresentationSlotSyncs()) {
        if (signal?.aborted) return;
        await this.presentation.syncRetiredSlot(slot, signal).catch(() => {}); // Keep pending until Discord acknowledges the edit.
      }
    }
  }

  // Only the trusted native control process exposes this method to its local operator.
  async retryBlocked(id: string, expected: { generation: number; version: number }, evidence: string,
    { reconciled = new Map<string, string>(), actor = "local-control", signal }: {
      reconciled?: ReadonlyMap<string, string>; actor?: string; signal?: AbortSignal;
    } = {}) {
    const tx = this.store.transaction(id);
    if (!tx || tx.status !== "waiting-human" || tx.version !== expected.version || tx.generation !== expected.generation || this.stepping.has(id) || this.sending.has(id)) {
      throw new DurableError(409, "transaction_changed");
    }
    if (!evidence.trim() || evidence.length > 8000 || [...reconciled.values()].some((value) => !value.trim() || value.length > 8000)) {
      throw new DurableError(400, "invalid_recovery_evidence");
    }
    this.store.verifyRecoveryReceipts(tx, reconciled);
    if (this.recoveryKeys(id).some(key => !reconciled.has(key))) throw new DurableError(409, "recovery_receipt_required");
    this.stepping.add(id);
    try {
      const reviews = await this.recoverReviewPublications(tx, signal);
      signal?.throwIfAborted();
      this.store.retryBlocked(tx, evidence, reconciled, actor, reviews, this.owner);
      this.scheduleSoon();
      return this.store.transaction(id)!;
    } finally { this.stepping.delete(id); }
  }

  cancelTransaction(id: string, expected: { generation: number; version: number }, reason: string, actor: string) {
    const tx = this.store.transaction(id);
    if (!tx || tx.generation !== expected.generation || tx.version !== expected.version) throw new DurableError(409, "transaction_changed");
    if (!reason.trim() || reason.length > 8000 || reason.includes("\0")) throw new DurableError(400, "invalid_cancel_reason");
    const cancelled = this.store.cancelTransaction(tx, reason, actor);
    this.scheduleSoon();
    return cancelled;
  }

  private async recoverReviewPublications(tx: Transaction, signal?: AbortSignal) {
    const reviews: ReviewReconciliation[] = [];
    for (const effect of this.store.unresolvedEffects(tx.transactionId)) {
      if (effect.kind === "review-publication") reviews.push(await this.recoverReviewPublication(tx, effect, signal));
    }
    return reviews;
  }

  private async recoverReviewPublication(tx: Transaction, effect: Effect, signal?: AbortSignal): Promise<ReviewReconciliation> {
    const workflow = this.workflow(tx);
    const pending = this.store.pendingReviewPublication(tx.transactionId, effect.key);
    if (!pending || !workflow || pending.generation !== tx.generation ||
      workflow.configRevision !== tx.envelope.route.configRevision) throw new DurableError(409, "recovery_effect_mismatch");
    const ref = await this.reviewRef(tx, workflow, pending.prNumber, signal);
    if (pending.repositoryId !== ref.repository.id) throw new DurableError(409, "recovery_effect_mismatch");
    const { reviewKey } = pending;
    const live = await this.readObject(ref, workflow, signal);
    if (live.kind !== "pull_request") throw new DurableError(409, "review_publication_unknown");
    const result = await this.reconcileReviewPublication(ref, workflow, pending.headSha, reviewKey, signal);
    if (result === "unknown") throw new DurableError(409, "review_publication_unknown");
    if (result === "absent") {
      const auxiliary = pending.sessionId === tx.sessionId ? undefined : this.store.reviewTarget(tx, pending.sessionId) ?? this.store.historicalReviewTarget(tx, pending.sessionId);
      const probe = auxiliary?.terminal ? await this.runner.find(auxiliary.terminal, signal) :
        pending.sessionId === tx.sessionId && tx.terminal ? await this.runner.inspect(tx, signal) : "unknown";
      if (probe !== "absent" && probe !== "exited" && probe !== "session-unrecoverable" &&
        !(typeof probe === "object" && "exitCode" in probe)) {
        throw new DurableError(409, "review_publisher_not_confirmed_stopped");
      }
      // A POST could have landed between the first query and the terminal probe.
      const confirmed = await this.reconcileReviewPublication(ref, workflow, pending.headSha, reviewKey, signal);
      if (confirmed === "unknown") throw new DurableError(409, "review_publication_unknown");
      return { key: effect.key, reviewKey, result: confirmed };
    }
    return { key: effect.key, reviewKey, result };
  }

  private halt(tx: Transaction, reason: string, exitCode?: number, diagnostic?: string) {
    this.store.halt(tx, this.owner, reason, exitCode, diagnostic);
    this.scheduleSoon();
  }

  // The provider verifies a conversation transaction's frozen protocol revision against the exact
  // commit it creates the worktree from (after fetching) or against the HEAD of an existing worktree,
  // and reports drift through `ProtocolRevisionDrift` before anything executes.
  private async checkWorktree(tx: Transaction, workflow: Workflow, create: boolean, signal?: AbortSignal) {
    const { object } = tx.envelope;
    try {
      await this.worktrees.ensure(workflow, tx.transactionId, tx.workspace, create, signal,
        object.kind === "discord_request" ? object.protocolRevision : undefined);
      return true;
    } catch (error) {
      if (signal?.aborted) throw error;
      this.halt(tx, (error as { code?: unknown }).code === protocolRevisionDriftReason ? protocolRevisionDriftReason : "worktree_unavailable");
      return false;
    }
  }

  private async stepSafely(tx: Transaction, step: () => unknown, signal?: AbortSignal) {
    const id = tx.transactionId;
    const retryKey = stableKey("transaction-step", id);
    if (this.sending.has(id) || this.stepping.has(id) || this.retryAfter.has(retryKey)) return;
    this.stepping.add(id);
    try { await step(); }
    catch (error) {
      if (signal?.aborted || error instanceof DurableError && error.status === 409) return;
      this.retryAfter.set(retryKey, this.store.now() + 15_000);
    } finally { this.stepping.delete(id); }
  }

  private queueCandidate(tx: Transaction, now: number): QueueCandidate {
    const id = tx.transactionId;
    const lease = this.store.lease(tx);
    const workflow = this.workflow(tx);
    const blocked = tx.nextProbe > now || this.retryAfter.has(stableKey("transaction-step", id)) ? "retry_backoff" :
      lease?.counts_slot && lease.lease_until > now && lease.owner !== this.owner || this.sending.has(id) || this.stepping.has(id) ? "lease_held" :
      this.runner.cleanup && this.store.runnerClosePending(id) ? "runner_cleanup_pending" :
      this.store.unresolvedEffects(id).some(({ kind }) => !["approval-delivery", "approval-revocation"].includes(kind)) ? "unresolved_effects" :
      !workflow || workflow.configRevision !== tx.envelope.route.configRevision ? "workflow_unavailable" : undefined;
    return { id, readyAt: tx.readyAt, order: tx.queueOrder, consult: tx.envelope.action === "CONSULT", blocked,
      priority: tx.resuming ? "resuming" : tx.envelope.object.kind === "discord_request" ? "discord_request" : "queued" };
  }

  private async reconcile(tx: Transaction, inventory: RunnerInventory | undefined, signal?: AbortSignal) {
    const id = tx.transactionId;
    tx = this.store.transaction(id)!;
    if (tx.status === "waiting-human") {
      if (tx.envelope.action === "CONSULT") return this.store.completeParkedConsult(tx);
      return this.presentation.blocker(tx, signal);
    }
    const pendingControlApproval = !tx.terminal && tx.envelope.object.kind === "discord_request" &&
      tx.envelope.action === "EXEC" && tx.envelope.authorization.source === "approval";
    if (tx.status === "waiting-approval" && !pendingControlApproval && !this.store.pendingApproval(id) ||
      tx.status === "waiting-external" && this.store.hasPendingDelivery(tx)) {
      this.store.events.atomic(() => this.store.markQueued(id));
      return;
    }
    if (tx.status !== "running" && tx.status !== "queued") return;
    const now = this.store.now();
    const lease = this.store.lease(tx);
    if (tx.nextProbe > now || lease && lease.lease_until > now && lease.owner !== this.owner) return;
    const pendingLaunch = this.store.unresolvedEffects(id).find(({ kind }) => kind === "runner-launch");
    if (pendingLaunch) {
      const found = inventory !== undefined && this.runner.findFromInventory
        ? this.runner.findFromInventory(pendingLaunch.target, inventory, tx.workspace)
        : await this.runner.find(pendingLaunch.target, signal, tx.workspace).catch(() => "unavailable" as const);
      signal?.throwIfAborted();
      if (found !== "absent") {
        this.launchAbsence.delete(id);
        if (typeof found !== "object" || this.terminatingTerminals.has(found.terminal)) return;
        return this.store.events.atomic(() => {
          if (!this.store.claim(tx, this.owner)) return;
          this.store.recordLaunch(tx, this.owner, pendingLaunch.key, pendingLaunch.target, found.terminal,
            { reconciling: true, createdMs: found.createdMs });
        });
      }
      // Start the absence grace period only after Herdr returns a complete inventory.
      const previous = this.launchAbsence.get(id);
      if (previous?.key !== pendingLaunch.key) {
        this.launchAbsence.set(id, { key: pendingLaunch.key, since: this.store.now() });
        return;
      }
      if (this.store.now() - previous.since < this.cleanupDelay(0)) return;
      this.launchAbsence.delete(id);
      this.halt(tx, `runner_launch_unknown:${pendingLaunch.key}`);
      if (tx.envelope.action !== "CONSULT") return this.presentation.blocker(this.store.transaction(id)!, signal);
      return;
    }
    this.launchAbsence.delete(id);
    if (tx.status === "queued") {
      if (tx.envelope.action === "CONSULT") {
        const workflow = this.workflow(tx);
        if (!workflow || workflow.configRevision !== tx.envelope.route.configRevision) return this.halt(tx, "workflow_binding_changed");
      }
      return;
    }
    if (this.store.recordedRunnerExit(tx)) {
      this.store.events.atomic(() => this.store.markQueued(id, tx.nextProbe));
      return;
    }
    if (!tx.terminal) return;
    const obs = inventory === "unavailable" ? { state: "unavailable" } as const :
      inventory !== undefined && this.runner.inspectFromInventory
        ? this.runner.inspectFromInventory(tx, inventory) : await this.observeLegacyRunner(tx, signal);
    signal?.throwIfAborted();
    const current = this.store.recordRunnerObservation(tx, obs);
    if (current.version !== tx.version || current.generation !== tx.generation || current.status !== "running") return;
    tx = current;
    // A complete inventory can temporarily omit a newly bound terminal.
    if (obs.state === "missing" && obs.inventoryComplete && now - (tx.hcObservedAt ?? now) < this.cleanupDelay(0)) return;
    if (obs.state === "mismatch" || obs.state === "unavailable" && inventory === undefined) {
      this.halt(tx, obs.state === "unavailable" ? "hc_unavailable" : `runner_status_unknown:${tx.terminal}`);
      if (tx.envelope.action !== "CONSULT") return this.presentation.blocker(this.store.transaction(id)!, signal);
      return;
    }
    const decision = evaluateRunnerLifecycle(tx, obs, now, this.config.global.transaction);
    if (decision.action === "stall") {
      this.store.recordStall(tx, decision.reason, decision.since);
      return;
    }
    if (decision.action === "halt") {
      const tail = decision.captureTail && tx.terminal && await this.runner.readTail?.(tx.terminalName ?? tx.terminal, signal, this.secrets());
      signal?.throwIfAborted();
      this.halt(tx, decision.reason, undefined, tail || undefined);
      if (tx.envelope.action !== "CONSULT") return this.presentation.blocker(this.store.transaction(id)!, signal);
      return;
    }
    if (decision.action === "recover-exit") {
      const unresolved = this.store.unresolvedEffects(id).find(({ kind }) => !["approval-delivery", "approval-revocation"].includes(kind));
      const result = this.store.recordRunnerExit(tx, this.owner, decision.exitCode,
        unresolved && `side_effect_unknown:${unresolved.key}`, decision.closeTerminal);
      if (result === "blocked") return this.presentation.blocker(this.store.transaction(id)!, signal);
      return;
    }
    if (decision.action !== "healthy") return;
    this.store.recordStall(tx, null, null);
    const workflow = this.boundWorkflow(tx);
    if (!workflow) return this.halt(tx, "workflow_binding_changed");
    for (const effect of this.store.unresolvedEffects(id)) {
      if (effect.kind !== "review-publication") continue;
      const pending = this.store.pendingReviewPublication(id, effect.key);
      if (!pending || pending.sessionId === tx.sessionId) continue;
      const auxiliary = this.store.reviewTarget(tx, pending.sessionId);
      if (!auxiliary?.terminal) continue;
      const aux = inventory !== undefined && this.runner.findFromInventory
        ? this.runner.findFromInventory(auxiliary.terminal, inventory) : await this.runner.find(auxiliary.terminal, signal);
      if (aux === "absent") return this.halt(tx, `side_effect_unknown:${effect.key}`);
    }
    if (!this.store.executionSlotAvailable(id) || !await this.checkWorktree(tx, workflow, false, signal) || !this.store.claim(tx, this.owner)) return;
    return this.flushDecisions(tx, signal);
  }

  private async observeLegacyRunner(tx: Transaction, signal?: AbortSignal): Promise<RunnerObservation> {
    const probe = await this.runner.inspect(tx, signal);
    if (probe === "live") return { state: "live", hcStatus: "working", activeChildren: 0, recentFinishedChildren: [] };
    if (probe === "unavailable") return { state: "unavailable" };
    if (probe === "unknown") return { state: "mismatch" };
    if (probe === "offline") return { state: "missing", inventoryComplete: false };
    return { state: "finished", exitCode: typeof probe === "object" ? probe.exitCode :
      probe === "session-unrecoverable" ? piSessionUnrecoverableExit : undefined };
  }

  private boundWorkflow(tx: Transaction): Workflow | undefined {
    const workflow = this.workflow(tx);
    if (!workflow || workflow.configRevision !== tx.envelope.route.configRevision) return;
    try {
      if (realpathSync(workflow.entrySkill) !== workflow.entrySkill) return;
      if (tx.envelope.action === "CONSULT") {
        accessSync(workflow.entrySkill, constants.R_OK);
        if (!statSync(workflow.entrySkill).isFile()) return;
      }
      return workflow;
    } catch { return undefined; }
  }

  private async admit(tx: Transaction, signal?: AbortSignal) {
    const workflow = this.boundWorkflow(tx);
    if (!workflow) return this.halt(tx, "workflow_binding_changed");
    if (!tx.terminal && tx.envelope.object.kind === "discord_request" && tx.envelope.action === "EXEC") {
      const group = this.config.instance.approverGroups[workflow.approval.approverGroup];
      const approval = tx.envelope.authorization.source === "approval" ? this.store.approval(tx.envelope.authorization.evidenceRef) : undefined;
      const approver = tx.envelope.authorization.source === "approval"
        ? approval?.scope === "discord-exec" && approval.transactionId === tx.transactionId && !approval.invalidated &&
          approval.receipt?.channel === "discord" && approval.receipt.decision === "approve" && approval.receipt.actor
        : tx.envelope.object.requester.discordUserId;
      if (!approver || !group?.discordUserIds.includes(approver)) return this.halt(tx, "workflow_binding_changed");
    }
    if (!await this.checkWorktree(tx, workflow, !tx.terminal && tx.generation === 1, signal)) return;
    if (!tx.terminal && tx.generation === 1 && isGitHubRef(tx.ref)) {
      try {
        const live = await this.readObject(tx.ref, workflow, signal);
        if (approvalFingerprint(live) !== approvalFingerprint(tx.observed)) return this.halt(tx, "dispatch_object_changed");
      } catch (error) {
        if (error instanceof GitHubObjectUnavailable) return this.halt(tx, "dispatch_object_unavailable");
        throw error;
      }
    }
    const exitCode = this.store.recordedRunnerExit(tx)?.exitCode;
    const resume = !!tx.terminal && exitCode !== piSessionUnrecoverableExit && await this.runner.sessionExists(tx);
    if (tx.terminal && !resume && !tx.checkpoint && this.store.hasWorkEvidence(tx.transactionId)) return this.halt(tx, "missing_checkpoint");
    await this.launch(tx, workflow, resume, signal);
    const current = this.store.transaction(tx.transactionId);
    if (current?.status === "running" && current.terminal && !this.store.recordedRunnerExit(current)) await this.flushDecisions(current, signal);
  }

  private async launch(tx: Transaction, workflow: Workflow, resume: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const intent = this.store.events.atomic(() => {
      if (this.store.unresolvedEffects(tx.transactionId).some(({ kind }) => !["approval-delivery", "approval-revocation"].includes(kind)) ||
        !this.store.claim(tx, this.owner)) return;
      tx = this.store.transaction(tx.transactionId)!;
      const launchTx = tx.terminal && !resume ? this.store.handoff(tx) : tx;
      const key = stableKey("launch", launchTx.transactionId, launchTx.generation, resume ? launchTx.terminal : null, launchTx.version);
      const name = runnerName(key);
      if (!this.store.beginEffect(key, launchTx.transactionId, "runner-launch", name)) throw new DurableError(409, "transaction_changed");
      return { tx: launchTx, key, name, token: this.store.issueToken(launchTx) };
    });
    if (!intent) return;
    tx = intent.tx;
    const { key, name, token } = intent;
    const { discord, magpie, relay, web, githubApps } = this.config.instance;
    const secretNames = [discord.secretRef, magpie.secretRef, relay.secretRef, web.secretRef, web.operatorSecretRef]
      .flatMap((ref) => ref?.startsWith("env:") ? [ref.slice(4)] : []);
    let result;
    try {
      const parentHandoff = tx.envelope.object.kind === "discord_request"
        ? parentHandoffContext(this.store, tx.envelope.object.parentTransactionId, this.secrets) : undefined;
      result = await this.runner.start({ tx, workflow, resume, token, name, callbackUrl: this.callbackUrl,
        ghProfile: githubApps[workflow.identityProfiles[tx.role]].ghProfile, secretNames, parentHandoff,
        heartbeatSeconds: this.config.global.transaction.heartbeatSeconds, model: this.config.global.transaction.runnerModel }, signal);
    } catch (error) {
      if (signal?.aborted || tx.envelope.action !== "CONSULT") throw error;
      result = "unknown" as const;
    }
    if (typeof result === "object") {
      if (this.terminatingTerminals.has(result.terminal)) return;
      return this.store.recordLaunch(tx, this.owner, key, name, result.terminal, { createdMs: result.createdMs });
    }
    this.store.events.atomic(() => {
      if (result === "unavailable") this.store.finishEffect(key, JSON.stringify({ started: false, reason: "hc_unavailable" }));
      this.halt(tx, result === "unavailable" ? "hc_unavailable" : `runner_launch_unknown:${key}`);
    });
    if (tx.envelope.action !== "CONSULT") await this.presentation.blocker(this.store.transaction(tx.transactionId)!, signal);
  }

  private async flushDecisions(tx: Transaction, signal?: AbortSignal) {
    if (tx.status !== "running") return;
    for (const approval of this.store.readyApprovals(tx.transactionId)) {
      const invalidation = approval.invalidated ?? await this.approvalInvalidation(tx, approval, signal);
      const consumed = this.store.events.atomic(() => {
        const lease = this.store.lease(tx);
        if (lease?.owner !== this.owner || lease.lease_until <= this.store.now() || !lease.counts_slot ||
          !this.store.claim(tx, this.owner)) return false;
        if (invalidation) this.store.invalidate(approval, invalidation);
        this.store.consume(tx, approval);
        return true;
      });
      if (!consumed) break;
      tx = this.store.transaction(tx.transactionId)!;
    }
    for (const effect of this.store.unresolvedEffects(tx.transactionId)) {
      if (effect.kind === "approval-delivery") await this.sendDecision(tx, effect, signal);
    }
    for (const effect of this.store.unresolvedEffects(tx.transactionId)) {
      if (effect.kind === "approval-revocation") await this.sendDecision(tx, effect, signal);
    }
  }

  private async approvalInvalidation(tx: Transaction, approval: Approval, signal?: AbortSignal) {
    const receipt = approval.receipt!;
    if (!this.authorized(tx, approval, receipt.channel, receipt.actor)) return "approval_policy_changed";
    const { live: current, reason } = await this.liveApprovalObject(tx, approval, signal);
    if (!current) return reason ?? "approval_changed";
    if (receipt.channel === "github") {
      if (!isGitHubRef(tx.ref)) return "github_review_invalidated";
      const evidence = receipt.review;
      const live = evidence && await this.readReview(tx.ref, this.workflow(tx)!, evidence.reviewId, signal);
      if (!live || live.actor !== evidence?.author || live.headSha !== evidence.headSha || live.decision !== receipt.decision ||
        evidence.state !== (live.decision === "approve" ? "APPROVED" : "CHANGES_REQUESTED")) return "github_review_invalidated";
    }
  }

  private async sendDecision(tx: Transaction, effect: Effect, signal?: AbortSignal) {
    if ((this.retryAfter.get(effect.key) ?? 0) > this.store.now()) return;
    let approval = this.store.approval(effect.target)!;
    const revocation = effect.kind === "approval-revocation";
    if (approval.generation !== tx.generation) return;
    if (!revocation) {
      const invalidation = approval.invalidated ?? await this.approvalInvalidation(tx, approval, signal);
      const current = this.store.events.atomic(() => {
        const bound = this.decisionTarget(tx, effect);
        if (!bound) return;
        const latest = this.store.approval(effect.target)!;
        if (latest.version !== approval.version) return;
        if (invalidation) this.store.invalidate(latest, invalidation);
        if (!latest.invalidated && !invalidation) return bound;
      });
      if (!current) return;
      approval = this.store.approval(effect.target)!;
    }
    const current = this.decisionTarget(tx, effect);
    if (!current) return;
    await this.sendBound(current, effect.key, { type: revocation ? "approval-invalidation" : "approval-decision", requestId: effect.key,
      approvalId: approval.approvalId, transactionId: tx.transactionId, role: tx.role, sessionId: tx.sessionId,
      generation: tx.generation, scope: approval.scope, receipt: revocation ? null : approval.receipt, invalidated: approval.invalidated,
      ...(revocation && { supersedesRequestId: stableKey("approval-delivery", approval.approvalId) }) }, signal);
  }

  private decisionTarget(tx: Transaction, effect: Effect) {
    const current = this.store.transaction(tx.transactionId);
    const lease = this.store.lease(tx);
    if (current?.generation !== tx.generation || current.sessionId !== tx.sessionId || current.terminal !== tx.terminal ||
      current.terminalName !== tx.terminalName || current.status !== "running" ||
      this.store.effect(effect.key)?.receipt || this.store.recordedRunnerExit(current) ||
      lease?.owner !== this.owner || lease.lease_until <= this.store.now() || !lease.counts_slot) return;
    return current;
  }

  ackDecision(tx: Target, requestId: string) {
    const effect = this.store.effect(requestId);
    const current = this.store.transaction(tx.transactionId);
    if (!effect || !["approval-delivery", "approval-revocation"].includes(effect.kind) || effect.transactionId !== tx.transactionId ||
      current?.role !== tx.role || current.sessionId !== tx.sessionId) {
      throw new DurableError(409, "approval_delivery_mismatch");
    }
    this.store.finishEffect(requestId, JSON.stringify(tx));
  }

  async discordReply(id: string, version: number | undefined, actor: { id: string; guildId: string | null; bot: boolean },
    action: Pick<ApprovalReply, "decision" | "evidence" | "reason" | "choice">, signal?: AbortSignal) {
    if (actor.bot || actor.guildId !== this.config.instance.discord.guildId) throw new DurableError(403, "invalid_approver");
    const approval = this.store.approval(this.store.resolveApprovalId(id));
    if (!approval) throw new DurableError(404, "approval_not_found");
    if (version !== undefined && (approval.receipt ? version !== approval.version - 1 : version !== approval.version)) {
      throw new DurableError(409, "approval_version_changed");
    }
    return this.resolve(approval, { ...action, actor: actor.id, channel: "discord" }, signal);
  }

  private authorized(tx: Transaction, approval: Approval, channel: ApprovalReply["channel"], actor: string) {
    const workflow = this.workflow(tx);
    if (!workflow || workflow.configRevision !== tx.envelope.route.configRevision || workflow.approval.approverGroup !== approval.approverGroup) return false;
    const group = this.config.instance.approverGroups[approval.approverGroup];
    return (channel === "discord" ? group?.discordUserIds : group?.githubUserIds)?.includes(actor) === true;
  }

  private approvalObjectChange(tx: Transaction, approval: Approval, live: ObjectState) {
    if (live.kind === "pull_request" && live.state === "closed" && live.merged) return "pr_merged";
    if (live.kind !== tx.ref.object.kind || live.state !== "open" || approvalFingerprint(live) !== approval.fingerprint) {
      return "github_object_changed";
    }
  }

  private async readApprovalObject(tx: Transaction, approval: Approval, workflow: Workflow, signal?: AbortSignal) {
    if (!isGitHubRef(tx.ref)) return { reason: "approval_changed" };
    try {
      const live = await this.readObject(tx.ref, workflow, signal);
      const reason = this.approvalObjectChange(tx, approval, live);
      return reason ? { reason } : { live };
    } catch (error) {
      if (!(error instanceof GitHubObjectUnavailable)) throw error;
      return { reason: "github_object_changed" };
    }
  }

  private async liveApprovalObject(tx: Transaction, approval: Approval, signal?: AbortSignal, recheckUnchanged = true) {
    const workflow = this.workflow(tx)!;
    if (approval.binding && (approval.generation !== tx.generation || (tx.version !== approval.binding.transactionVersion &&
      !(approval.receipt && tx.status === "running" &&
        (tx.version === approval.binding.transactionVersion + 1 || tx.resuming && tx.version === approval.binding.transactionVersion + 2))))) return { reason: "approval_changed" };
    const issue = approval.binding?.issue;
    if (issue) {
      try { this.assertIssueTarget(tx, issue.targetRepository); }
      catch { return { reason: "issue_target_not_allowed" }; }
    }
    if (issue || !isGitHubRef(tx.ref)) {
      return approval.fingerprint === approvalFingerprint(tx.observed) ? { live: tx.observed } : { reason: "approval_changed" };
    }
    const first = await this.readApprovalObject(tx, approval, workflow, signal);
    if (!first.live) return first;
    const sameRound = await this.readLifecycle(tx.ref, workflow, approval.requestedAt, signal);
    if (sameRound === true) return recheckUnchanged ? this.readApprovalObject(tx, approval, workflow, signal) : first;
    if (sameRound === undefined || first.live.kind === "pull_request") {
      const current = await this.readApprovalObject(tx, approval, workflow, signal);
      if (current.reason) return current;
    }
    if (sameRound === undefined) throw new Error("github_lifecycle_unavailable");
    return { reason: "github_object_changed" };
  }

  private recordedDiscordDecision(approval: Approval, reply: ApprovalReply, eventTime?: string) {
    if (reply.channel !== "discord") return;
    const latest = this.store.approval(approval.approvalId);
    if (latest?.receipt) return this.store.recordDecision(latest, reply, eventTime);
  }

  private decisionReceipt(result: ReturnType<DurableStore["recordDecision"]>) {
    if (result.conflict) throw new DurableError(409, "approval_decision_conflict");
    return result.receipt;
  }

  private async resolve(approval: Approval, reply: ApprovalReply, signal?: AbortSignal, eventTime?: string) {
    const tx = this.store.transaction(approval.transactionId)!;
    if (!this.authorized(tx, approval, reply.channel, reply.actor)) throw new DurableError(403, "invalid_approver");
    signal?.throwIfAborted();
    const recorded = this.recordedDiscordDecision(approval, reply, eventTime);
    if (recorded) return this.decisionReceipt(recorded);
    if (approval.scope === "discord-supplement") return this.resolveSupplementApproval(approval, reply);
    if (approval.scope === "discord-exec" || approval.scope === "tx-recovery") return this.resolveControlApproval(tx, approval, reply, signal);
    const { live, reason } = await this.liveApprovalObject(tx, approval, signal);
    signal?.throwIfAborted();
    const staleReview = live && reply.review && (live.kind !== "pull_request" || live.headSha !== reply.review.headSha || live.draft);
    const result = this.store.events.atomic(() => {
      const recorded = this.recordedDiscordDecision(approval, reply, eventTime);
      if (recorded) return recorded;
      const current = this.store.transaction(tx.transactionId)!;
      if (current.generation !== tx.generation || approval.generation !== current.generation || approval.invalidated ||
        (approval.binding && current.version !== tx.version)) {
        throw new DurableError(409, "approval_changed");
      }
      if (!live) {
        this.store.invalidate(approval, reason, eventTime);
        return;
      }
      if (staleReview) throw new DurableError(409, "github_review_stale");
      if (current.status !== "waiting-approval" && !this.store.approval(approval.approvalId)?.receipt) {
        throw new DurableError(409, "transaction_not_waiting_approval");
      }
      const issue = approval.binding?.issue;
      if (issue && reply.decision === "approve") {
        reply = { ...reply, issueCreate: { approvalId: approval.approvalId, transactionId: tx.transactionId, generation: tx.generation,
          version: approval.binding!.transactionVersion, targetRepository: issue.targetRepository, draftHash: issue.draftHash,
          ...(issue.draft.initialStage !== undefined && { initialStage: issue.draft.initialStage }) } };
      }
      return this.store.recordDecision(approval, reply, eventTime);
    });
    if (!result) throw new DurableError(409, "github_object_changed");
    this.scheduleSoon();
    return this.decisionReceipt(result);
  }

  private supplementWorkflow(tx: Transaction, request: DiscordDispatchEnvelope) {
    const workflow = this.workflow(tx);
    const number = tx.envelope.object.kind === "discord_request" ? tx.envelope.object.issueNumber
      : tx.envelope.object.kind === "issue" ? tx.envelope.object.number : undefined;
    if (!terminalStatus(tx.status) && tx.envelope.action !== "CONSULT" && request.action === "EXEC" &&
      workflow?.repository === request.repository && number !== undefined &&
      number === request.object.issueNumber && request.route.configRevision === workflow.configRevision &&
      tx.envelope.route.configRevision === workflow.configRevision) return workflow;
  }

  private authorizedSupplement(tx: Transaction, request: DiscordDispatchEnvelope) {
    const workflow = this.supplementWorkflow(tx, request);
    if (!workflow) return false;
    if (request.authorization.source === "repository-policy") {
      return this.config.instance.approverGroups[workflow.approval.approverGroup]?.discordUserIds.includes(request.object.requester.discordUserId);
    }
    const approval = this.store.approval(request.authorization.evidenceRef);
    const receipt = approval?.receipt;
    return approval?.scope === "discord-supplement" && approval.transactionId === tx.transactionId &&
      approval.binding?.supplement?.event.eventKey === request.event.eventKey && !approval.invalidated &&
      receipt?.channel === "discord" && receipt.decision === "approve" && this.authorized(tx, approval, receipt.channel, receipt.actor);
  }

  private resolveSupplementApproval(approval: Approval, reply: ApprovalReply) {
    if (reply.channel !== "discord" || reply.decision === "choice") throw new DurableError(403, "invalid_control_approval");
    const result = this.store.events.atomic(() => {
      const current = this.store.transaction(approval.transactionId)!;
      const request = approval.binding?.supplement;
      if (current.generation !== approval.generation || !request || !this.supplementWorkflow(current, request)) {
        throw new DurableError(409, "approval_changed");
      }
      const result = this.store.recordDecision(approval, reply);
      this.store.consumeControlApproval(approval);
      if (!result.conflict && result.receipt.decision === "approve") this.store.events.deliverDiscordIssue(current, request);
      return result;
    });
    return this.decisionReceipt(result);
  }

  private async resolveControlApproval(tx: Transaction, approval: Approval, reply: ApprovalReply, signal?: AbortSignal) {
    if (reply.channel !== "discord" || reply.decision === "choice") throw new DurableError(403, "invalid_control_approval");
    const recovery = approval.scope === "tx-recovery";
    const expectedStatus = recovery ? "waiting-human" : "waiting-approval";
    const effectKeys = approval.binding?.recovery?.effectKeys ?? [];
    if (tx.status !== expectedStatus || tx.generation !== approval.generation || tx.version !== approval.binding?.transactionVersion ||
      recovery && JSON.stringify(this.recoveryKeys(tx.transactionId)) !== JSON.stringify(effectKeys)) {
      throw new DurableError(409, "approval_changed");
    }
    if (recovery && reply.decision === "approve") {
      for (const key of effectKeys) {
        const effect = this.store.effect(key);
        if (effect?.kind === "runner-launch" && await this.runner.find(effect.target, signal) !== "absent") {
          throw new DurableError(409, "runner_launch_not_confirmed_absent");
        }
      }
    }
    const reviews = recovery && reply.decision === "approve" ? await this.recoverReviewPublications(tx, signal) : [];
    signal?.throwIfAborted();
    const result = this.store.events.atomic(() => {
      const recorded = this.recordedDiscordDecision(approval, reply);
      if (recorded) return recorded;
      const current = this.store.transaction(tx.transactionId)!;
      if (current.version !== tx.version || current.generation !== tx.generation || current.status !== expectedStatus ||
        recovery && JSON.stringify(this.recoveryKeys(tx.transactionId)) !== JSON.stringify(effectKeys)) throw new DurableError(409, "approval_changed");
      const result = this.store.recordDecision(approval, reply);
      this.store.consumeControlApproval(approval);
      if (recovery && reply.decision === "approve") {
        const reconciled = new Map(effectKeys.map(key => [key, approval.approvalId]));
        this.store.retryBlocked(this.store.transaction(tx.transactionId)!, reply.evidence, reconciled, reply.actor, reviews, this.owner);
      } else if (!recovery) {
        const status = reply.decision === "approve" ? "queued" : "completed";
        this.store.phase(current, reply.decision === "approve" ? "dispatch" : "派发未获批准", status, current.summary, null, null);
      }
      return result;
    });
    this.scheduleSoon();
    return this.decisionReceipt(result);
  }

  queueGitHubEvent(pointer: EventPointer, ref: ObjectRef, title?: string | null, state?: ObjectState["state"]) {
    if (state) this.store.observePresentationObject(ref, state);
    if (title != null) this.store.updateObjectTitle(ref, title);
    if (!this.store.objectApprovals(ref).length) return;
    const review = pointer.event === "pull_request_review" && ["submitted", "dismissed"].includes(pointer.action ?? "");
    if (review || this.isLifecycleEvent(pointer)) {
      this.store.queueNativeAction(pointer.deliveryId, pointer);
      this.scheduleSoon();
    }
  }

  private async reconcileNativeActions(signal?: AbortSignal) {
    for (const { deliveryId, pointer, retryCount } of this.store.dueNativeActions<EventPointer>()) {
      if (signal?.aborted) return;
      if (pointer.object.kind === "repository") continue;
      const ref = { repository: pointer.repository, object: pointer.object };
      const workflow = this.config.workflows.get(ref.repository.fullName.toLowerCase());
      try {
        if (workflow) {
          const state = await this.readObject(ref, workflow, signal);
          if (!isStale(pointer, state)) await this.githubEvent(pointer, ref, state, workflow, signal);
        }
        this.store.finishNativeAction(deliveryId);
      } catch (error) {
        if (signal?.aborted) return;
        if (!(error instanceof GitHubObjectUnavailable)) {
          const failedAt = this.store.now();
          this.store.deferNativeAction(deliveryId, failedAt + retryDelayMs(retryCount, error, failedAt));
          continue;
        }
        this.store.events.atomic(() => {
          for (const approval of this.store.objectApprovals(ref)) {
            this.store.invalidate(approval, "github_object_changed", pointer.receivedAt);
          }
          this.store.finishNativeAction(deliveryId);
        });
      }
    }
  }

  private async reconcileOpenApprovals(signal?: AbortSignal) {
    const approvals = this.store.openApprovals();
    const openIds = new Set(approvals.map(({ approvalId }) => approvalId));
    for (const id of this.approvalReconcileAfter.keys()) if (!openIds.has(id)) this.approvalReconcileAfter.delete(id);
    for (const approval of approvals) {
      if (signal?.aborted) return;
      if (approval.scope === "discord-supplement") continue;
      const tx = this.store.transaction(approval.transactionId);
      if (!tx || tx.generation !== approval.generation || tx.status !== "waiting-approval") continue;
      const workflow = this.workflow(tx);
      if (!workflow) continue;
      const interval = workflow.issue.stageSource.reconcileSeconds * 1000;
      const now = this.store.now();
      const persistedDue = approval.reconcile_next_attempt_at ?? 0;
      const due = Math.max(persistedDue, this.approvalReconcileAfter.get(approval.approvalId) ?? approval.requestedAt + interval);
      if (now < due) continue;
      this.approvalReconcileAfter.set(approval.approvalId, now + interval);
      this.store.scheduleApprovalReconcile(approval.approvalId, now + interval, "defer");
      try {
        await this.reconcileApproval(tx, approval, workflow, signal);
        const settledAt = this.store.now();
        this.approvalReconcileAfter.set(approval.approvalId, settledAt + interval);
        this.store.scheduleApprovalReconcile(approval.approvalId, settledAt + interval, "reset");
      } catch (error) {
        if (signal?.aborted) return;
        const failedAt = this.store.now();
        const delayMs = Math.max(interval, retryDelayMs(approval.reconcile_retry_count ?? 0, error, failedAt));
        this.approvalReconcileAfter.set(approval.approvalId, failedAt + delayMs);
        this.store.scheduleApprovalReconcile(approval.approvalId, failedAt + delayMs, "fail");
      }
    }
  }

  private pendingApprovalSnapshot(approval: Approval) {
    const current = this.store.approval(approval.approvalId);
    const tx = this.store.transaction(approval.transactionId);
    if (current && tx && current.receipt === null && current.invalidated === null && current.version === approval.version &&
      current.generation === approval.generation && tx.generation === approval.generation && tx.status === "waiting-approval") return current;
  }

  private async reconcileApproval(tx: Transaction, approval: Approval, workflow: Workflow, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const ref = tx.ref;
    if (!this.pendingApprovalSnapshot(approval) || !isGitHubRef(ref)) return;
    const { live, reason } = await this.liveApprovalObject(tx, approval, signal, false);
    signal?.throwIfAborted();
    if (!this.pendingApprovalSnapshot(approval)) return;
    if (!live) return this.invalidatePendingApproval(approval, reason, signal);
    if (live.kind !== "pull_request" || live.draft || approval.scope !== "pr-review" || !this.readApprovalReviews) return;
    const reviews = await this.readApprovalReviews(ref, workflow, signal);
    signal?.throwIfAborted();
    if (!this.pendingApprovalSnapshot(approval)) return;
    if (!reviews) {
      const current = await this.readApprovalObject(tx, approval, workflow, signal);
      signal?.throwIfAborted();
      if (current.reason) this.invalidatePendingApproval(approval, current.reason, signal);
      return;
    }
    const candidates = reviews.filter((candidate) => candidate.headSha === live.headSha &&
      candidate.submittedAt >= approval.requestedAt && this.authorized(tx, approval, "github", candidate.actor))
      .sort((a, b) => a.submittedAt - b.submittedAt || a.reviewId - b.reviewId);
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      if (!this.pendingApprovalSnapshot(approval)) return;
      const currentObject = await this.liveApprovalObject(tx, approval, signal);
      signal?.throwIfAborted();
      if (!this.pendingApprovalSnapshot(approval)) return;
      if (!currentObject.live) return this.invalidatePendingApproval(approval, currentObject.reason, signal);
      if (currentObject.live.kind !== "pull_request" || currentObject.live.draft || currentObject.live.headSha !== candidate.headSha) return;

      // Keep review detail as the last remote read before committing the pending snapshot.
      const verified = await this.readReview(ref, workflow, candidate.reviewId, signal);
      signal?.throwIfAborted();
      if (!verified || verified.actor !== candidate.actor || verified.headSha !== candidate.headSha ||
        verified.submittedAt !== candidate.submittedAt || verified.decision !== candidate.decision) {
        if (!this.pendingApprovalSnapshot(approval)) return;
        continue;
      }
      this.store.events.atomic(() => {
        const current = this.pendingApprovalSnapshot(approval);
        if (!current) return;
        this.store.recordDecision(current, this.githubReviewReply(ref, candidate.reviewId, verified), new Date(verified.submittedAt).toISOString());
      });
      return;
    }
  }

  private invalidatePendingApproval(approval: Approval, reason: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.store.events.atomic(() => {
      const current = this.pendingApprovalSnapshot(approval);
      if (current) this.store.invalidate(current, reason);
    });
  }

  private githubReviewReply(ref: ObjectRef, reviewId: number,
    review: NonNullable<Awaited<ReturnType<ReadGitHubReview>>>): ApprovalReply {
    return { channel: "github", actor: review.actor, decision: review.decision,
      evidence: `github-review:${ref.repository.id}:${ref.object.number}:${reviewId}`,
      review: { reviewId, author: review.actor, headSha: review.headSha,
        state: review.decision === "approve" ? "APPROVED" : "CHANGES_REQUESTED" } };
  }

  private isLifecycleEvent(pointer: EventPointer) {
    return (pointer.event === "pull_request" && ["closed", "synchronize", "reopened", "converted_to_draft"].includes(pointer.action ?? "")) ||
      pointer.event === "issue_snapshot" || (pointer.event === "issues" &&
        ["closed", "reopened", "edited", "labeled", "unlabeled", "typed", "untyped", "status_changed",
          "field_added", "field_updated", "field_removed"].includes(pointer.action ?? ""));
  }

  private async githubEvent(pointer: EventPointer, ref: ObjectRef, state: ObjectState, workflow: Workflow, signal?: AbortSignal) {
    const candidates = this.store.objectApprovals(ref);
    if (!candidates.length) return;
    if (this.isLifecycleEvent(pointer)) {
      this.store.events.atomic(() => {
        for (const approval of candidates) {
          const reopened = pointer.action === "reopened" && !!pointer.updatedAt && Date.parse(pointer.updatedAt) >= approval.requestedAt;
          if (approval.receipt || !reopened && approvalFingerprint(state) === approval.fingerprint) continue;
          this.store.invalidate(approval, state.state === "closed" && state.kind === "pull_request" && state.merged ? "pr_merged" : "github_object_changed", pointer.receivedAt);
        }
      });
      return;
    }
    if (pointer.event === "pull_request_review" && pointer.action === "dismissed" && pointer.reviewId) {
      const claimed = candidates.filter(({ receipt }) => receipt?.review?.reviewId === pointer.reviewId);
      if (claimed.length && !await this.readReview(ref, workflow, pointer.reviewId, signal)) {
        this.store.events.atomic(() => {
          for (const approval of claimed) this.store.invalidate(approval, "github_review_invalidated", pointer.receivedAt);
        });
      }
      return;
    }
    if (pointer.event !== "pull_request_review" || pointer.action !== "submitted" || !pointer.reviewId ||
      state.kind !== "pull_request" || state.state !== "open" || state.draft || pointer.headSha !== state.headSha ||
      !candidates.some(({ scope }) => scope === "pr-review")) return;
    const review = await this.readReview(ref, workflow, pointer.reviewId, signal);
    if (!review || review.headSha !== state.headSha || !pointer.updatedAt || Date.parse(pointer.updatedAt) !== review.submittedAt) return;
    for (const approval of candidates) {
      if (approval.scope !== "pr-review" || review.submittedAt < approval.requestedAt) continue;
      try {
        await this.resolve(approval, this.githubReviewReply(ref, pointer.reviewId, review), signal, new Date(review.submittedAt).toISOString());
      } catch (error) { if (!(error instanceof DurableError)) throw error; }
    }
  }
}
