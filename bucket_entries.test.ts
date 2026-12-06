import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { type BucketEntry, type BucketAttribution } from "./bucket_entries.ts";
import { createDurablePresentation, type DiscordPresentationPort } from "./durable_discord.ts";
import { DurableRuntime } from "./durable_runtime.ts";
import { DurableStore } from "./durable_store.ts";
import { EventBus } from "./event_bus.ts";
import type { SequencedEvent } from "./event_relay.ts";
import { GitHubObjectUnavailable } from "./event_github.ts";
import { eventIdentity, freezeEnvelope, routeIssue, type IssueState, type ObjectRef, type Workflow } from "./event_router.ts";
import { searchLedgerHistory } from "./ledger_search.ts";
import { EventStore } from "./event_store.ts";
import type { NativeConfig } from "./native_config.ts";
import { openProjectAgent } from "./project_agent.ts";
import { loadProjectPrompts } from "./project_prompts.ts";

const h1 = "2026-01-01T01:00:00Z";
const h2 = "2026-01-01T02:00:00Z";
const h3 = "2026-01-01T03:00:00Z";
const eventTime = "2026-01-01T01:58:00Z";
const ref = { repository: { id: 7, fullName: "fixture/bucket" }, object: { kind: "issue", number: 11 } } as const;
const issue: IssueState = { kind: "issue", state: "open", labels: [], stage: "draft", updatedAt: eventTime, scopeFingerprint: "fixture-scope" };
const credential = "staged-fixture-example";
const relayCredential = "observed-fixture-relay";
const splitCredential = "staged-`fix\u200bture-\nexample";
const normalizedRelay = "ｏｂｓｅｒｖｅｄ-fixture-relay";
const knownSecrets = () => [credential, relayCredential];

async function fixture(t: TestContext, ask = false) {
  const folder = mkdtempSync(join(tmpdir(), "bucket-entries-"));
  const eventsPath = join(folder, "events.sqlite3");
  const statePath = join(folder, "discord-ask.sqlite3");
  const workflow: Workflow = { ...JSON.parse(readFileSync(new URL("./config/workflows/dwbonk-design.json", import.meta.url), "utf8")),
    repository: ref.repository.fullName, repoRoot: folder, entrySkill: realpathSync("prompts/durable-dispatch.md"), configRevision: "fixture-revision" };
  workflow.issue.fallback.draft = "SILENT";
  const config = {
    global: { ...JSON.parse(readFileSync(new URL("./config/control-plane.json", import.meta.url), "utf8")),
      discordPresentation: { mode: "channel", timezone: "UTC", hourlyThreads: { enabled: false } } },
    trustedRoots: [folder],
    instance: { version: 1, stateDir: folder, globalConfig: "fixture-global", workflowConfigs: ["fixture-workflow"], trustedRoots: [folder], discord: { guildId: "123", channelIds: { [workflow.discordChannel]: "456" }, secretRef: "env:FIXTURE_DISCORD" },
      relay: { baseUrl: "https://relay.example.test", consumerId: "fixture", secretRef: "env:FIXTURE_RELAY" },
      magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "fixture", secretRef: "env:FIXTURE_MAGPIE" }, web: {},
      githubApps: { [workflow.identityProfiles.execution]: { ghProfile: "local-agent" }, [workflow.identityProfiles.review]: { ghProfile: "grok-bot" } },
      approverGroups: { [workflow.approval.approverGroup]: { discordUserIds: ["789"], githubUserIds: [] } } },
    workflows: new Map([[ref.repository.fullName, workflow]]),
  } as NativeConfig;
  let now = Date.parse("2026-01-01T01:59:30Z");
  let agent: Awaited<ReturnType<typeof openProjectAgent>>;
  let bus: EventBus;
  let runtime: DurableRuntime;
  let presentation: ReturnType<typeof createDurablePresentation>;
  let sendFailure = false;
  let objectUnavailable = false;
  const sent = new Map<string, string>();
  const deliveries: SequencedEvent[] = [];
  const port: DiscordPresentationPort = {
    async send(_channel, message) {
      const id = String(sent.size + 1);
      sent.set(id, message.content);
      if (sendFailure) { sendFailure = false; throw new Error("simulated lost send receipt"); }
      return id;
    },
    async find(_channel, marker) { return [...sent].find(([, content]) => content.endsWith(marker))?.[0]; },
    async edit(_channel, id, message) { assert.ok(sent.has(id)); sent.set(id, message.content); },
    async thread() { assert.fail("channel mode does not open threads"); },
  };
  const model = { provider: "faux", modelId: "fixture" };
  const models = createModels();
  if (ask) {
    const faux = fauxProvider({ models: [{ id: model.modelId }] });
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage([fauxText("Standalone answer")])]);
  }
  const clock = () => now;
  async function reopen() {
    bus?.close();
    await agent?.close();
    agent = await openProjectAgent({ statePath, models, modelRefs: { ask: model, announce: model, digest: model }, prompts: loadProjectPrompts() });
    const readObject = async () => {
      if (objectUnavailable) throw new GitHubObjectUnavailable(410);
      return issue;
    };
    bus = new EventBus(eventsPath, { consumerId: "fixture", pull: async (after) => deliveries.filter(({ sequence }) => sequence > after),
      ack: async () => {} }, config.workflows, { readObject, bucketSecrets: knownSecrets, ledgerChannel: () => "456",
      dispatch: (...args) => runtime.dispatch(...args) }, clock);
    const store = new DurableStore(bus.store, { now: clock });
    presentation = createDurablePresentation(store, config, port, knownSecrets);
    runtime = new DurableRuntime({ bus, store, config, readObject, presentation, owner: "bucket-test",
      readLifecycle: async () => true, readReview: async () => undefined, readRelated: async () => false,
      readPublishedReview: async () => false, reconcileReviewPublication: async () => "unknown",
      worktrees: { path: () => folder, ensure: async () => {} },
      runner: { inspect: async (tx) => tx.terminal ? "live" : "exited", sessionExists: async () => true,
        find: async () => "absent", start: async () => ({ terminal: "bucket-worker" }), send: async () => {} } });
  }
  t.after(async () => { bus?.close(); await agent?.close(); rmSync(folder, { recursive: true, force: true }); });
  await reopen();
  function pointer(deliveryId: string, object: ObjectRef = ref) {
    return { ...object, event: "issues", action: "opened", receivedAt: eventTime, deliveryId };
  }
  function intent(action: "CONSULT" | "EXEC" | "NOTIFY", deliveryId = `delivery-${action}`) {
    const input = pointer(deliveryId);
    const event = { ...eventIdentity(input, issue, 1), eventKey: deliveryId };
    const decision = { ...routeIssue(workflow, issue), action, description: "Review the fixture" };
    const envelope = freezeEnvelope(workflow, ref, issue, event, decision);
    return { pointer: input, event, decision, envelope, ref, state: issue, requestId: envelope?.requestId ?? deliveryId };
  }
  function entries() {
    return bus.store.db.prepare("SELECT payload, repository, channel_id AS channelId, object_kind AS objectKind, object_number AS objectNumber FROM bucket_entry_outbox WHERE ready = 1 ORDER BY rowid").all()
      .map(({ payload, ...attribution }) => ({ data: JSON.parse(payload as string) as BucketEntry, attribution: attribution as BucketAttribution }));
  }
  function piEntries() {
    using db = new DatabaseSync(statePath, { readOnly: true });
    return db.prepare("SELECT conversation_id AS conversation, record FROM entries ORDER BY id").all()
      .map(({ conversation, record }) => ({ conversation, ...JSON.parse(record as string) as { kind: string; data: BucketEntry } }));
  }
  function bucketRows() {
    return bus.store.db.prepare("SELECT hour, conversation_id AS conversation, ledger_version FROM hourly_buckets ORDER BY hour").all()
      .map((row) => ({ ...row }));
  }
  return { get agent() { return agent; }, get store() { return runtime.store; }, get runtime() { return runtime; }, get bus() { return bus; },
    get presentation() { return presentation; }, get now() { return clock(); }, set now(value) { now = value; },
    entries, piEntries, bucketRows, reopen, pointer, intent, deliveries, sent, workflow, statePath, eventsPath,
    failSend: () => { sendFailure = true; }, markObjectGone: () => { objectUnavailable = true; } };
}

test("a legacy unbound hour survives upgrade without new Pi conversation creation", async (t) => {
  const f = await fixture(t);
  f.bus.store.db.prepare("INSERT INTO hourly_buckets VALUES (?, NULL, 0, ?)").run(h1, f.now);
  const original = f.bucketRows();
  await f.reopen();
  using db = new DatabaseSync(f.statePath, { readOnly: true });
  const count = () => db.prepare("SELECT count(*) AS n FROM conversations").get()?.n;
  const baseline = count();
  f.deliveries.push({ sequence: 1, ...f.pointer("first-entry-after-upgrade") });
  await f.bus.pullOnce();
  await f.bus.processOnce();
  await f.runtime.processOnce();
  assert.equal(f.entries().length, 1);
  assert.equal(f.entries()[0].data.category, "route");
  assert.deepEqual(f.bucketRows(), original);
  assert.deepEqual(f.piEntries(), []);
  assert.equal(count(), baseline);
});

test("delayed GitHub 410 invalidation keeps its pointer timestamp across rollover", async (t) => {
  const f = await fixture(t);
  const tx = f.store.admit(f.intent("CONSULT"), f.workflow.repoRoot);
  const approval = f.store.openApproval(tx, "gone-approval", "work", "Continue?", f.workflow.approval.approverGroup, issue);
  await f.runtime.processOnce();
  const historical = f.entries();
  const receivedAt = "2026-01-01T01:59:50Z";
  f.now = Date.parse(receivedAt);
  f.runtime.queueGitHubEvent({ ...f.pointer("github-gone"), action: "closed", receivedAt }, ref);
  f.now = Date.parse(h2);
  f.markObjectGone();
  await f.runtime.processOnce();
  assert.equal(f.store.approval(approval.approvalId)?.invalidated, "github_object_changed");
  assert.deepEqual(f.bucketRows(), []);
  assert.deepEqual(f.entries().slice(0, historical.length), historical);
  const invalidations = f.entries().filter(({ data }) => data.text === "审批失效 · github_object_changed");
  assert.deepEqual(invalidations.map(({ data }) => [data.transactionId, Date.parse(data.eventTime)]),
    [[tx.transactionId, Date.parse(receivedAt)]]);
});

test("all route actions write one summary per committed delivery", async (t) => {
  const f = await fixture(t);
  const actions = ["EXEC", "CONSULT", "REVIEW", "NOTIFY", "SILENT"] as const;
  for (const action of actions) {
    const route = f.intent("NOTIFY", `route-${action}`);
    const intent = { ...route, decision: { ...route.decision, action } };
    f.bus.store.route(intent);
    f.bus.store.route(intent);
  }
  await f.runtime.processOnce();
  assert.deepEqual(f.entries().map(({ data }) => [data.category, data.eventTime, data.text.split(" · ")[0]]),
    actions.map((action) => ["route", eventTime, action]));
});

test("real lifecycle commits write scoped entries and leave heartbeats and standalone ask outside Buckets", async (t) => {
  const f = await fixture(t, true);
  const route = f.intent("EXEC");
  f.bus.store.route(route);
  await f.bus.processOnce();
  await f.runtime.processOnce();
  const id = route.envelope!.transactionId;
  const tx = () => f.store.transaction(id)!;
  const binding = tx();
  const token = f.store.issueToken(binding);
  const phase = f.store.callback(binding, token, "phase", "progress", "progress-payload", (current) =>
    f.store.phase(current, "实施", "running", "Committed progress", null, null));
  assert.deepEqual(f.store.callback(binding, token, "phase", "progress", "progress-payload", () => assert.fail("duplicate phase")), phase);
  const approval = f.store.openApproval(tx(), "approve-work", "work", "Proceed?", f.workflow.approval.approverGroup, issue);
  await f.runtime.processOnce();
  await f.runtime.discordReply(approval.approvalId, 1, { guildId: "123", id: "789", bot: false }, { decision: "approve", evidence: "discord-fixture" });
  await f.runtime.processOnce();
  f.store.invalidate(f.store.approval(approval.approvalId)!, "scope_changed");
  f.store.halt(tx(), "bucket-test", "Operator inspection");
  await f.presentation.blocker(tx());
  await f.runtime.retryBlocked(id, tx(), "Operator reconciled the runner");
  f.store.handoff(tx());
  f.store.phase(tx(), "完成", "completed", "All done", null, null);
  const notify = f.intent("NOTIFY");
  f.bus.store.route(notify);
  await f.bus.processOnce();
  const silent = { ...notify, requestId: "silent", pointer: f.pointer("silent"), event: { ...notify.event, eventKey: "silent", deliveryId: "silent" },
    decision: { ...notify.decision, action: "SILENT" as const } };
  f.bus.store.route(silent);
  assert.equal(f.bus.store.db.prepare("SELECT action FROM event_routes WHERE requestId = ?").get(silent.requestId)?.action, "SILENT");
  assert.ok(f.entries().some(({ data }) => data.text.startsWith("SILENT")));
  await f.runtime.processOnce();
  const entries = f.entries();
  assert.ok(entries.some(({ data }) => data.text.startsWith("SILENT")), JSON.stringify(entries.map(({ data }) => data.text)));
  assert.deepEqual(entries.map(({ data }) => data.category), ["route", "dispatch", "dispatch", "phase", "phase", "approval", "discord",
    "approval", "discord", "recovery", "phase", "approval", "blocker", "discord", "recovery", "recovery", "phase", "route", "discord", "route", "discord", "discord"]);
  assert.match(entries.at(-1)!.data.text, /阻塞已恢复/);
  assert.equal(entries.filter(({ data }) => data.text.includes("Committed progress") && data.text.startsWith("实施")).length, 1);
  for (const text of ["请求审批", "审批决定 · discord · approve", "审批失效 · scope_changed", "重新核验恢复", "事务换代", "完成 · completed", "NOTIFY", "SILENT"]) {
    assert.ok(entries.some(({ data }) => data.text.includes(text)), text);
  }
  assert.deepEqual(f.bucketRows(), []);
  for (const { attribution } of entries) assert.deepEqual(attribution,
    { repository: ref.repository.fullName, objectKind: "issue", objectNumber: 11, channelId: "456" });

  f.now = Date.parse(h2);
  const complete = tx();
  const currentToken = f.store.issueToken(complete);
  assert.deepEqual(f.store.callback(complete, currentToken, "heartbeat", "after-finish", "heartbeat-payload", () => assert.fail("completed heartbeat")),
    { ok: true, directive: "shutdown", phase: "完成", status: "completed", version: complete.version, leaseUntil: null });
  const signal = AbortSignal.timeout(5_000);
  const dialogue = await f.agent.openDialogue("synthetic", signal);
  assert.equal(await f.agent.runDialogue(dialogue, "dialogue:one", "Standalone question", async () => ({ requestId: "dialogue:one",
    submissionId: null, scope: "", protocols: "", ledger: "", rollover: "", replyTarget: "" }), () => {}, signal), "Standalone answer");
  await f.runtime.processOnce();
  assert.deepEqual(f.bucketRows(), []);
  assert.deepEqual(f.entries(), entries);
  assert.ok(f.piEntries().length > 0, "standalone ask has real Pi entries");
  assert.ok(!f.piEntries().some(({ kind }) => kind === "discord.bucket-entry"));
});

test("pre-write redaction and UTF-8 byte limits hold in the continuous ledger", async (t) => {
  const f = await fixture(t);
  const input = `${credential} ${splitCredential} ${normalizedRelay}\n${"字🙂".repeat(4_100)}`;
  const prefix = "Phase · completed\n";
  const clean = `${prefix}[REDACTED] [REDACTED] [REDACTED]\n${"字🙂".repeat(4_100)}`;
  const tx = f.store.admit(f.intent("CONSULT"), "/fixture");
  f.store.phase(tx, "Phase", "completed", input, null, null);
  const saved = f.entries().find(({ data }) => data.category === "phase")!.data;
  assert.ok(saved.text.startsWith(`${prefix}[REDACTED] [REDACTED] [REDACTED]`));
  assert.equal(saved.truncated, true);
  assert.equal(saved.originalBytes, Buffer.byteLength(clean));
  assert.ok(Buffer.byteLength(saved.text) <= 16 * 1024);
  assert.ok(Buffer.byteLength(saved.text) >= 16 * 1024 - 3);
  assert.ok(clean.startsWith(saved.text));
  assert.equal(saved.text, saved.text.toWellFormed());
  await f.runtime.processOnce();
  assert.deepEqual(f.entries().find(({ data }) => data.category === "phase")?.data, saved);
  assert.deepEqual(f.piEntries(), []);
});

test("duplicate relay delivery after restart keeps one indexed event at the original time", async (t) => {
  const f = await fixture(t);
  const pointer = f.pointer("duplicate-relay");
  f.deliveries.push({ sequence: 1, ...pointer });
  await f.bus.pullOnce();
  await f.bus.processOnce();
  const prior = f.entries();
  assert.equal(prior.length, 1);
  assert.equal(prior[0].data.eventTime, eventTime);
  f.now = Date.parse(h2);
  await f.reopen();
  f.deliveries.push({ sequence: 2, ...pointer });
  await f.bus.pullOnce();
  await f.bus.processOnce();
  await f.runtime.processOnce();
  assert.deepEqual(f.entries(), prior);
  assert.deepEqual(f.bucketRows(), []);
  assert.equal(f.bus.store.db.prepare("SELECT status FROM event_inbox WHERE sequence = 2").get()?.status, "duplicate");
  const scope = { allowedRepos: [ref.repository.fullName], secrets: knownSecrets };
  assert.equal(searchLedgerHistory(f.eventsPath, scope, { hour: h1, query: "SILENT" }).items.length, 1);
  assert.equal(searchLedgerHistory(f.eventsPath, scope, { hour: h2, query: "SILENT" }).items.length, 0);
});

test("delayed phase, approval, and a reconciled Discord send keep original event times and unacknowledged sends stay hidden", async (t) => {
  const f = await fixture(t);
  const route = f.intent("CONSULT");
  await f.runtime.dispatch(route, f.workflow);
  await f.runtime.processOnce();
  const id = route.envelope!.transactionId;
  const tx = () => f.store.transaction(id)!;
  const priorRows = f.bucketRows();
  const priorEntries = f.entries();
  const binding = tx();
  const token = f.store.issueToken(binding);
  f.store.callback(binding, token, "phase", "late-phase", "payload", (current) =>
    f.store.phase(current, "复核", "running", "Delayed phase", null, null));
  const approval = f.store.openApproval(tx(), "first-approval", "work", "Inspect next hour?", f.workflow.approval.approverGroup, issue);
  await f.runtime.processOnce();
  f.store.recordDecision(f.store.approval(approval.approvalId)!, { decision: "approve", actor: "101", channel: "github", evidence: "fixture-review" }, eventTime);
  const notify = f.intent("NOTIFY");
  f.failSend();
  await assert.rejects(f.presentation.notify(notify, f.workflow), /simulated lost send receipt/);
  assert.equal(f.entries().filter(({ data }) => data.category === "discord").length, 1);
  assert.equal(f.bus.store.db.prepare("SELECT count(*) AS count FROM bucket_entry_outbox WHERE ready = 0").get()?.count, 1);
  const scope = { allowedRepos: [ref.repository.fullName], secrets: knownSecrets };
  assert.equal(searchLedgerHistory(f.eventsPath, scope, { category: "discord", query: "议题已创建" }).items.length, 0);
  const latePhaseTime = new Date(f.now).toISOString();
  f.now = Date.parse(h2);
  await f.reopen();
  await f.presentation.notify(notify, f.workflow);
  await f.presentation.notify(notify, f.workflow);
  await f.runtime.processOnce();
  assert.deepEqual(f.bucketRows().slice(0, 1), priorRows);
  assert.deepEqual(f.entries().slice(0, priorEntries.length), priorEntries);
  const written = f.entries().slice(priorEntries.length);
  assert.equal(written.filter(({ data }) => data.text.startsWith("复核 · running\nDelayed phase") && data.eventTime === latePhaseTime && data.transactionId === id).length, 1);
  assert.equal(written.filter(({ data }) => data.text.startsWith("审批决定 · github") && data.eventTime === eventTime && data.transactionId === id).length, 1);
  assert.equal(written.filter(({ data }) => data.category === "discord" && data.text.includes("议题已创建") && data.eventTime === latePhaseTime).length, 1);
  assert.equal(searchLedgerHistory(f.eventsPath, scope, { category: "discord", query: "议题已创建", hour: h1 }).items.length, 1);
  assert.equal(f.sent.size, 2, "the lost receipt was reconciled without sending a second notification");
  f.store.phase(tx(), "完成", "completed", "Done", null, null);
  await f.runtime.processOnce();
  f.now = Date.parse(h3);
  await f.runtime.processOnce();
  assert.deepEqual(f.bucketRows(), []);
});

test("a live heartbeat across rollover renews the lease without opening a Bucket or staging an entry", async (t) => {
  const f = await fixture(t);
  const route = f.intent("CONSULT");
  await f.runtime.dispatch(route, f.workflow);
  await f.runtime.processOnce();
  const tx = f.store.transaction(route.envelope!.transactionId)!;
  const token = f.store.issueToken(tx);
  const prior = f.entries();
  f.now = Date.parse(h2);
  const deadline = f.store.callback(tx, token, "heartbeat", "live-heartbeat", "heartbeat-payload", (current) => f.store.renew(current));
  assert.equal(deadline, f.now + 60_000);
  await f.runtime.processOnce();
  assert.deepEqual(f.entries(), prior);
  assert.deepEqual(f.bucketRows(), []);
});
