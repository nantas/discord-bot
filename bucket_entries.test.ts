import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { type BucketEntry } from "./bucket_entries.ts";
import { createDurablePresentation, type DiscordPresentationPort } from "./durable_discord.ts";
import { DurableRuntime } from "./durable_runtime.ts";
import { DurableStore } from "./durable_store.ts";
import { EventBus } from "./event_bus.ts";
import type { SequencedEvent } from "./event_relay.ts";
import { GitHubObjectUnavailable } from "./event_github.ts";
import { eventIdentity, freezeEnvelope, routeIssue, type IssueState, type ObjectRef, type Workflow } from "./event_router.ts";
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
      ack: async () => {} }, config.workflows, { readObject, bucketSecrets: knownSecrets,
      dispatch: (...args) => runtime.dispatch(...args) }, clock);
    const store = new DurableStore(bus.store, { now: clock });
    presentation = createDurablePresentation(store, config, port, knownSecrets);
    runtime = new DurableRuntime({ bus, store, config, readObject, presentation, owner: "bucket-test",
      readLifecycle: async () => true, readReview: async () => undefined, readRelated: async () => false,
      readPublishedReview: async () => false, reconcileReviewPublication: async () => "unknown",
      worktrees: { path: () => folder, ensure: async () => {} },
      runner: { inspect: async (tx) => tx.terminal ? "live" : "exited", sessionExists: async () => true,
        find: async () => "absent", start: async () => ({ terminal: "bucket-worker" }), send: async () => {} },
      openBucket: (hour, ledger) => agent.openBucket(hour, ledger, knownSecrets, clock),
      appendBucketEntries: (entries, ledger, now) => agent.appendBucketEntries(entries, ledger, now, knownSecrets) });
  }
  t.after(async () => { bus?.close(); await agent?.close(); rmSync(folder, { recursive: true, force: true }); });
  await reopen();
  function pointer(deliveryId: string, object: ObjectRef = ref) {
    return { ...object, event: "issues", action: "opened", receivedAt: eventTime, deliveryId };
  }
  function intent(action: "CONSULT" | "NOTIFY", deliveryId = `delivery-${action}`) {
    const input = pointer(deliveryId);
    const event = { ...eventIdentity(input, issue, 1), eventKey: deliveryId };
    const decision = { ...routeIssue(workflow, issue), action, description: "Review the fixture" };
    const envelope = freezeEnvelope(workflow, ref, issue, event, decision);
    return { pointer: input, event, decision, envelope, ref, state: issue, requestId: envelope?.requestId ?? deliveryId };
  }
  function entries() {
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
    entries, bucketRows, reopen, pointer, intent, deliveries, sent, workflow, statePath,
    failSend: () => { sendFailure = true; }, markObjectGone: () => { objectUnavailable = true; } };
}

test("pre-entry SQLite upgrades keep existing control-plane rows and the outbox survives reopening", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "bucket-migration-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "events.sqlite3");
  const old = new EventStore(path, "old-consumer");
  const durable = new DurableStore(old);
  old.commitPage(0, [{ sequence: 1, ...ref, event: "issues", action: "opened", receivedAt: eventTime, deliveryId: "pre-upgrade" }]);
  old.db.prepare(`INSERT INTO event_routes (routeKey, eventKey, requestId, payload, action, status)
    VALUES ('old-route', 'old-event', 'old-request', '{}', 'SILENT', 'complete')`).run();
  durable.touchBucket();
  old.db.exec("DROP TABLE bucket_entry_outbox");
  const rows = (events: EventStore) => [events.cursor(), ...["event_inbox", "event_routes", "hourly_buckets"].map((table) =>
    events.db.prepare(`SELECT * FROM ${table}`).all())];
  const snapshot = rows(old);
  old.close();
  for (let open = 0; open < 2; open++) {
    const events = new EventStore(path, "old-consumer");
    try {
      const store = new DurableStore(events);
      assert.deepEqual(rows(events), snapshot);
      if (open === 0) events.queueBucketEntry({ key: "route:upgrade", category: "route", transactionId: null, eventTime, text: "SILENT" });
      assert.equal(store.pendingBucketEntries()[0].text, "SILENT");
      assert.equal(store.pendingBucketEntries().length, 1);
    } finally { events.close(); }
  }
});

test("Pi Ledger removes workspace credentials while preserving structured session bindings", async (t) => {
  const f = await fixture(t);
  const tx = f.store.admit(f.intent("CONSULT"), `/fixture/${relayCredential}`);
  f.store.phase(tx, "Review", "waiting-human", "Check the workspace", null, null);
  await f.runtime.processOnce();
  using db = new DatabaseSync(f.statePath, { readOnly: true });
  const revisions = db.prepare(`SELECT rev.content FROM document_revisions rev JOIN documents doc ON doc.id = rev.document_id
    WHERE doc.kind = ? ORDER BY rev.seq`).all(JSON.stringify("discord.bucket-ledger"));
  assert.ok(revisions.length > 0);
  const staged = f.store.ledger().entries[0];
  assert.equal(JSON.parse(staged.session_binding).workspace, `/fixture/${relayCredential}`);
  for (const { content } of revisions) {
    const encoded = content as string;
    assert.ok(!encoded.includes(relayCredential), "Pi ledger revision contains an unredacted workspace");
    const wrapper = JSON.parse(encoded);
    const ledger = typeof wrapper === "string" ? JSON.parse(wrapper) : wrapper;
    assert.deepEqual(JSON.parse(ledger.entries[0].session_binding),
      { ...JSON.parse(staged.session_binding), workspace: "/fixture/[REDACTED]" });
  }
});

test("a legacy unbound pointer survives upgrade without opening an empty Pi conversation", async (t) => {
  const f = await fixture(t);
  assert.equal(f.store.touchBucket(), h1);
  f.bus.store.db.exec("DROP TABLE bucket_entry_outbox");
  await f.reopen();
  using db = new DatabaseSync(f.statePath, { readOnly: true });
  const initial = db.prepare("SELECT count(*) AS n FROM conversations").get()?.n;
  await f.runtime.processOnce();
  assert.deepEqual(f.bucketRows(), [{ hour: h1, conversation: null, ledger_version: 0 }]);
  assert.deepEqual(f.entries(), []);
  assert.equal(db.prepare("SELECT count(*) AS n FROM conversations").get()?.n, initial);

  f.deliveries.push({ sequence: 1, ...f.pointer("first-entry-after-upgrade") });
  await f.bus.pullOnce();
  await f.bus.processOnce();
  await f.runtime.processOnce();
  const [entry] = f.entries();
  assert.equal(f.entries().length, 1);
  assert.equal(entry.data.category, "route");
  assert.deepEqual(f.bucketRows(), [{ hour: h1, conversation: entry.conversation, ledger_version: 0 }]);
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
  const [prior, active] = f.bucketRows();
  assert.deepEqual([prior.hour, active.hour], [h1, h2]);
  assert.deepEqual(f.entries().filter(({ conversation }) => conversation === prior.conversation), historical);
  const invalidations = f.entries().filter(({ data }) => data.text === "审批失效 · github_object_changed");
  assert.deepEqual(invalidations.map(({ conversation, data }) => [conversation, data.transactionId, Date.parse(data.eventTime)]),
    [[active.conversation, tx.transactionId, Date.parse(receivedAt)]]);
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
  const route = f.intent("CONSULT");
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
  assert.ok(f.store.pendingBucketEntries().some(({ text }) => text.startsWith("SILENT")));
  await f.runtime.processOnce();
  assert.deepEqual(f.store.pendingBucketEntries(), []);
  const entries = f.entries();
  assert.ok(entries.some(({ data }) => data.text.startsWith("SILENT")), JSON.stringify(entries.map(({ data }) => data.text)));
  assert.deepEqual(entries.map(({ data }) => data.category), ["route", "dispatch", "dispatch", "phase", "phase", "approval", "discord",
    "approval", "discord", "phase", "approval", "blocker", "discord", "recovery", "recovery", "phase", "route", "discord", "route", "discord", "discord"]);
  assert.match(entries.at(-1)!.data.text, /阻塞已恢复/);
  assert.equal(entries.filter(({ data }) => data.text.includes("Committed progress") && data.text.startsWith("实施")).length, 1);
  for (const text of ["请求审批", "审批决定 · discord · approve", "审批失效 · scope_changed", "重新核验恢复", "事务换代", "完成 · completed", "NOTIFY", "SILENT"]) {
    assert.ok(entries.some(({ data }) => data.text.includes(text)), text);
  }
  assert.deepEqual(f.bucketRows().map(({ hour }) => hour), [h1]);

  f.now = Date.parse(h2);
  const complete = tx();
  const currentToken = f.store.issueToken(complete);
  assert.deepEqual(f.store.callback(complete, currentToken, "heartbeat", "after-finish", "heartbeat-payload", () => assert.fail("completed heartbeat")),
    { phase: "完成", status: "completed", version: complete.version, leaseUntil: null });
  assert.equal(await f.agent.ask({ mode: "general", sessionKey: "ask:synthetic", requestId: "ask-one", question: "Standalone question",
    replyHistory: [], signal: AbortSignal.timeout(5_000) }), "Standalone answer");
  await f.runtime.processOnce();
  assert.deepEqual(f.bucketRows().map(({ hour }) => hour), [h1]);
  assert.deepEqual(f.entries().filter(({ kind }) => kind === "discord.bucket-entry"), entries);
  assert.ok(f.entries().length > entries.length, "standalone ask has its own real Pi entries");
});

test("pre-write redaction and UTF-8 byte limits hold in both SQLite stores", async (t) => {
  const f = await fixture(t);
  const input = `${credential} ${splitCredential} ${normalizedRelay}\n${"字🙂".repeat(4_100)}`;
  const prefix = "Phase · completed\n";
  const clean = `${prefix}[REDACTED] [REDACTED] [REDACTED]\n${"字🙂".repeat(4_100)}`;
  const tx = f.store.admit(f.intent("CONSULT"), "/fixture");
  f.store.phase(tx, "Phase", "completed", input, null, null);
  const saved = f.store.pendingBucketEntries().find(({ category }) => category === "phase")!;
  const { key: _key, ...expected } = saved;
  assert.ok(saved.text.startsWith(`${prefix}[REDACTED] [REDACTED] [REDACTED]`));
  assert.equal(saved.truncated, true);
  assert.equal(saved.originalBytes, Buffer.byteLength(clean));
  assert.ok(Buffer.byteLength(saved.text) <= 16 * 1024);
  assert.ok(Buffer.byteLength(saved.text) >= 16 * 1024 - 3);
  assert.ok(clean.startsWith(saved.text));
  assert.equal(saved.text, saved.text.toWellFormed());
  await f.runtime.processOnce();
  assert.deepEqual(f.entries().find(({ data }) => data.category === "phase")?.data, expected);
});

test("crash after Pi commit replays across UTC hours without duplicate entries or empty hours", async (t) => {
  const f = await fixture(t);
  const pointer = f.pointer("duplicate-relay");
  f.deliveries.push({ sequence: 1, ...pointer });
  await f.bus.pullOnce();
  await f.bus.processOnce();
  const queued = f.store.pendingBucketEntries();
  assert.equal(queued.length, 1);
  // Fail the events.sqlite3 transaction after Pi has durably appended, including on an immediate retry.
  f.bus.store.db.exec(`CREATE TEMP TRIGGER crash_before_outbox_ack BEFORE DELETE ON bucket_entry_outbox
    BEGIN SELECT RAISE(ABORT, 'simulated crash at the outbox acknowledgement'); END`);
  const warn = t.mock.method(console, "warn", () => {});
  await f.runtime.processOnce();
  assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args), [["durable_bucket_flush_failed"], ["durable_bucket_flush_failed"]]);
  assert.deepEqual(f.store.pendingBucketEntries(), queued);
  assert.deepEqual(f.bucketRows(), []);
  const prior = f.entries();
  assert.equal(prior.length, 1);
  assert.equal(prior[0].data.eventTime, eventTime);

  f.now = Date.parse(h2);
  await f.reopen();
  f.deliveries.push({ sequence: 2, ...pointer });
  await f.bus.pullOnce();
  await f.bus.processOnce();
  await f.runtime.processOnce();
  assert.deepEqual(f.store.pendingBucketEntries(), []);
  assert.deepEqual(f.entries(), prior);
  assert.deepEqual(f.bucketRows().map(({ hour, conversation }) => ({ hour, conversation })), [{ hour: h1, conversation: prior[0].conversation }]);
  assert.equal(f.bus.store.db.prepare("SELECT status FROM event_inbox WHERE sequence = 2").get()?.status, "duplicate");
});

test("delayed phase, approval, and a reconciled Discord send append to the current UTC hour", async (t) => {
  const f = await fixture(t);
  const route = f.intent("CONSULT");
  await f.runtime.dispatch(route, f.workflow);
  await f.runtime.processOnce();
  const id = route.envelope!.transactionId;
  const tx = () => f.store.transaction(id)!;
  const approval = f.store.openApproval(tx(), "first-approval", "work", "Inspect next hour?", f.workflow.approval.approverGroup, issue);
  await f.runtime.processOnce();
  const priorRows = f.bucketRows();
  const priorEntries = f.entries();
  const binding = tx();
  const token = f.store.issueToken(binding);
  f.store.callback(binding, token, "phase", "late-phase", "payload", (current) =>
    f.store.phase(current, "复核", "waiting-approval", "Delayed phase", null, null));
  f.store.recordDecision(f.store.approval(approval.approvalId)!, { decision: "approve", actor: "101", channel: "github", evidence: "fixture-review" }, eventTime);
  const notify = f.intent("NOTIFY");
  f.failSend();
  await assert.rejects(f.presentation.notify(notify, f.workflow), /simulated lost send receipt/);
  assert.equal(f.store.pendingBucketEntries().filter(({ category }) => category === "discord").length, 0);
  const latePhaseTime = new Date(f.now).toISOString();
  f.now = Date.parse(h2);
  await f.reopen();
  await f.presentation.notify(notify, f.workflow);
  await f.presentation.notify(notify, f.workflow);
  await f.runtime.processOnce();
  assert.deepEqual(f.bucketRows().slice(0, 1), priorRows);
  assert.deepEqual(f.entries().slice(0, priorEntries.length), priorEntries);
  const current = f.bucketRows()[1];
  assert.equal(current.hour, h2);
  const written = f.entries().filter(({ conversation }) => conversation === current.conversation);
  assert.equal(written.filter(({ data }) => data.text.includes("Delayed phase") && data.eventTime === latePhaseTime && data.transactionId === id).length, 1);
  assert.equal(written.filter(({ data }) => data.text.startsWith("审批决定 · github") && data.eventTime === eventTime && data.transactionId === id).length, 1);
  assert.equal(written.filter(({ data }) => data.category === "discord" && data.text.includes("议题已创建") && data.eventTime === latePhaseTime).length, 1);
  assert.equal(f.sent.size, 2, "the lost receipt was reconciled without sending a second notification");
  f.store.phase(tx(), "完成", "completed", "Done", null, null);
  await f.runtime.processOnce();
  f.now = Date.parse(h3);
  await f.runtime.processOnce();
  assert.deepEqual(f.bucketRows().map(({ hour }) => hour), [h1, h2]);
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
  assert.deepEqual(f.store.pendingBucketEntries(), []);
  await f.runtime.processOnce();
  assert.deepEqual(f.entries(), prior);
  assert.deepEqual(f.bucketRows().map(({ hour }) => hour), [h1]);
});
