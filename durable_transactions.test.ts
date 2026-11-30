import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { parseApprovalMention } from "./discord_mention.ts";
import { openDurableCallbacks } from "./durable_callbacks.ts";
import { approvalButtons, createDurablePresentation, parseApprovalButton, type DiscordPresentationPort } from "./durable_discord.ts";
import { openHcRunner, type DurableRunner, type RunnerLaunch, type RunnerProbe, type RunnerStart } from "./durable_runner.ts";
import { DurableRuntime, type DurablePresentation } from "./durable_runtime.ts";
import { DurableStore } from "./durable_store.ts";
import { EventBus } from "./event_bus.ts";
import { createGitHubApprovalLifecycleReader, createGitHubRelatedPullRequestReader, createGitHubReviewReader, createReviewPublicationReconciler, type ReadGitHubReview, type ReconcileReviewPublication } from "./event_github.ts";
import type { SequencedEvent } from "./event_relay.ts";
import { eventIdentity, freezeEnvelope, routeIssue, stableKey, type IssueState, type ObjectRef, type PullRequestState, type Workflow } from "./event_router.ts";
import { EventStore, type Delivery, type RouteIntent } from "./event_store.ts";
import { createPreviewSecretCache, type NativeConfig } from "./native_config.ts";
import { openProjectAgent } from "./project_agent.ts";
import { loadProjectPrompts } from "./project_prompts.ts";

const repository = { id: 44, fullName: "sandbox/project" };
const issue = { repository, object: { kind: "issue", number: 12 } } as const;
const pr = { repository, object: { kind: "pull_request", number: 29 } } as const;
const head = "a".repeat(40);
const time = "2026-01-01T15:59:55Z";
const issueState: IssueState = { kind: "issue", state: "open", stage: "draft", labels: [], updatedAt: time };
const prState: PullRequestState = { kind: "pull_request", state: "open", headSha: head, draft: false, updatedAt: time, merged: false, closedAt: null };
const guild = "42";
const actor = { guildId: guild, id: "52", bot: false };

function fixture(context: TestContext, isolatedGit = false, runnerAdapter?: (folder: string, fallback: DurableRunner) => DurableRunner) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "durable-transactions-")));
  const path = join(folder, "events.sqlite3");
  const repoRoot = isolatedGit ? join(folder, "repo") : folder;
  if (isolatedGit) {
    mkdirSync(repoRoot);
    execFileSync("git", ["-C", repoRoot, "init", "-q"]);
    execFileSync("git", ["-C", repoRoot, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture", "--allow-empty"]);
  }
  const doc = readFileSync(new URL("./docs/architecture/workflow-config-schema.md", import.meta.url), "utf8");
  const workflow = { ...JSON.parse([...doc.matchAll(/```json\n([\s\S]+?)\n```/g)].at(-1)![1]), repository: repository.fullName,
    repoRoot, entrySkill: realpathSync("prompts/durable-dispatch.md"), configRevision: "fixture-revision" } as Workflow;
  workflow.issue.fallback.draft = "CONSULT";
  const config = {
    global: JSON.parse(readFileSync(new URL("./config/control-plane.json", import.meta.url), "utf8")),
    workflows: new Map([[repository.fullName, workflow]]), trustedRoots: [folder],
    instance: { discord: { guildId: guild, channelIds: { [workflow.discordChannel]: "parent-channel" }, secretRef: "env:FAKE_DISCORD" },
      relay: { secretRef: "env:FAKE_RELAY" }, web: { secretRef: "keychain:Fake Web" },
      magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "group/fake", secretRef: "env:FAKE_MAGPIE" },
      githubApps: { [workflow.identityProfiles.execution]: { ghProfile: "local-agent" }, [workflow.identityProfiles.review]: { ghProfile: "grok-bot" } },
      approverGroups: { [workflow.approval.approverGroup]: { discordUserIds: [actor.id], githubUserIds: ["61"] } } },
  } as NativeConfig;
  let now = Date.parse(time);
  let runtime: DurableRuntime;
  let bus: EventBus;
  let leaseMs = 60_000;
  let liveIssue = { ...issueState };
  let livePr = { ...prState };
  let sameRound = true;
  let related = false;
  let review: Awaited<ReturnType<ReadGitHubReview>>;
  let reads = 0;
  let failReview = false;
  let failSend = false;
  let reviewReadCount = 0;
  let publishedReview = true;
  let reconcilePublication: ReconcileReviewPublication = async () => "unknown";
  const ledgerSnapshots = new Map<string, ReturnType<DurableStore["ledger"]>>();
  let reviewRead: (() => Promise<void>) | undefined;
  let probe: RunnerProbe = "live";
  let session: boolean | (() => Promise<boolean>) = true;
  let startResult: RunnerStart | undefined;
  const launches: RunnerLaunch[] = [];
  const messages: { terminal: string; message: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const blockers: string[] = [];
  const approvals: string[] = [];
  const events: SequencedEvent[] = [];
  const acknowledged: number[] = [];
  const runner: DurableRunner = {
    inspect: async (tx) => tx.terminal ? probe : "exited",
    sessionExists: async () => typeof session === "boolean" ? session : session(),
    find: async () => "absent",
    async start(input) { launches.push(input); return startResult ?? { terminal: `terminal-${launches.length}` }; },
    async send(terminal, text) {
      messages.push({ terminal, message: JSON.parse(text) });
      if (failSend) { failSend = false; throw new Error("lost_send_receipt"); }
    },
  };
  const presentation: DurablePresentation = {
    notify: async () => {}, approval: async (_, approval) => { approvals.push(approval.approvalId); },
    blocker: async (tx) => { blockers.push(tx.waitingReason!); },
  };
  function reopen() {
    bus?.close();
    const readObject = async (ref: ObjectRef) => { reads++; return { ...(ref.object.kind === "issue" ? liveIssue : livePr) }; };
    bus = new EventBus(path, { consumerId: "fake-consumer", pull: async (after) => events.filter(({ sequence }) => sequence > after),
      ack: async (sequence) => { acknowledged.push(sequence); } }, config.workflows, { readObject,
      onInput: () => runtime.observeInput(), onObjectEvent: (...args) => runtime.queueGitHubEvent(...args),
      dispatch: (...args) => runtime.dispatch(...args), sendDelivery: (...args) => runtime.deliver(...args) }, () => now);
    const store = new DurableStore(bus.store, { now: () => now, leaseMs });
    runtime = new DurableRuntime({ bus, store, config, runner: runnerAdapter?.(folder, runner) ?? runner, readObject, readLifecycle: async () => sameRound, readRelated: async () => related,
      readPublishedReview: async () => publishedReview, reconcileReviewPublication: (...args) => reconcilePublication(...args), readReview: async () => {
      reviewReadCount++;
      if (failReview) throw new Error("review rate limit");
      await reviewRead?.();
      return review;
    }, presentation, worktrees: isolatedGit ? undefined : { path: () => folder, ensure: async () => {} }, openBucket: async (hour, ledger) => {
      if (!opened.includes(hour)) opened.push(hour);
      ledgerSnapshots.set(hour, ledger);
      return opened.indexOf(hour) + 1;
    } });
    return runtime;
  }
  reopen();
  context.after(() => { bus.close(); rmSync(folder, { force: true, recursive: true }); });
  function intent(ref: ObjectRef = issue, serial = "dispatch-1"): RouteIntent {
    const state = ref.object.kind === "issue" ? liveIssue : livePr;
    const pointer = { ...ref, event: ref.object.kind === "issue" ? "issues" : "pull_request", action: "opened", deliveryId: serial, receivedAt: time };
    const event = { ...eventIdentity(pointer, state, 1), eventKey: serial };
    const decision = state.kind === "issue" ? routeIssue(workflow, state) : {
      action: "REVIEW" as const, description: workflow.actions.REVIEW, route: { configRevision: workflow.configRevision },
    };
    const envelope = freezeEnvelope(workflow, ref, state, event, decision)!;
    return { ref, state, pointer, event, envelope, decision, requestId: envelope.requestId };
  }
  return { get bus() { return bus; }, get runtime() { return runtime; }, get store() { return runtime.store; }, get reads() { return reads; },
    get now() { return now; }, get reviewReads() { return reviewReadCount; }, ledgerSnapshots, path, config, workflow, folder, launches, messages, opened, blockers, approvals, events, acknowledged,
    reopen, intent, advance: (ms: number) => { now += ms; }, set issue(state: IssueState) { liveIssue = state; },
    set pr(state: PullRequestState) { livePr = state; }, set lease(ms: number) { leaseMs = ms; },
    set sameRound(value: boolean) { sameRound = value; }, set related(value: boolean) { related = value; }, set review(value: typeof review) { review = value; }, set failReview(value: boolean) { failReview = value; },
    set reconcilePublication(value: ReconcileReviewPublication) { reconcilePublication = value; },
    set failSend(value: boolean) { failSend = value; }, set publishedReview(value: boolean) { publishedReview = value; },
    set reviewRead(value: typeof reviewRead) { reviewRead = value; }, set probe(value: RunnerProbe) { probe = value; },
    set session(value: typeof session) { session = value; }, set startResult(value: RunnerStart | undefined) { startResult = value; },
    async launch(ref?: ObjectRef) {
      const dispatch = intent(ref);
      await runtime.dispatch(dispatch, workflow);
      await runtime.processOnce();
      const id = dispatch.envelope!.transactionId;
      return { id, token: launches.at(-1)!.token };
    },
  };
}

type Fixture = ReturnType<typeof fixture>;
function select(f: Fixture, sql: string, ...args: string[]) {
  return f.bus.store.db.prepare(sql).all(...args).map((row) => ({ ...row }));
}
async function http(context: TestContext, f: Fixture) {
  const server = await openDurableCallbacks(f.runtime, { port: 0 });
  context.after(server.close);
  return async (scope: string, id: string, token: string, data: object = {}, headers: Record<string, string> = {}) => {
    const { transactionId, sessionId, role, generation } = f.store.transaction(id)!;
    const response = await fetch(`${server.url}/v1/callbacks/${scope}`, { method: "POST", headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json", ...headers,
    }, body: JSON.stringify({ transactionId, sessionId, role, generation, ...data }) });
    return { status: response.status, body: await response.json() };
  };
}

function routeEvent(f: Fixture, ref: ObjectRef, event: string, action: string, extra: Partial<SequencedEvent> = {}) {
  const sequence = f.events.length + 1;
  f.events.push({ ...ref, sequence, deliveryId: `github-delivery-${sequence}`, receivedAt: new Date(f.now).toISOString(), event, action, ...extra });
}
async function consume(f: Fixture) { await f.bus.pullOnce(0); await f.bus.processOnce(); }

// The Git object pins the original DDL, including STRICT flags, indexes and column defaults.
test("upgrades the exact deployed EventStore schema, preserving all eight tables and their rows", () => {
  const baseline = execFileSync("git", ["show", "94c7d91:event_store.ts"], { encoding: "utf8" });
  const ddl = baseline.match(/this\.db\.exec\(`([\s\S]+?)`\);/)![1];
  const db = new DatabaseSync(":memory:");
  db.exec(ddl);
  db.exec(`INSERT INTO event_cursor VALUES (1, 'fixture', 3, 2);
    INSERT INTO event_inbox VALUES (1, 3, 'delivery', 44, 'issue', 12, '{}', 'processed', '{}', '{}'),
      (2, NULL, 'delivery', 44, 'issue', 12, '{}', 'duplicate', NULL, NULL),
      (3, NULL, 'gone', 44, 'issue', 13, '{}', 'object_gone', NULL, NULL);
    INSERT INTO event_subscriptions VALUES ('sub', 44, 'sandbox/project', 'issue', 12, 'tx', 'execution', 'session', 1, '[]', 3, 1, 0, NULL, NULL, 'active', 0);
    INSERT INTO event_callback_receipts VALUES ('tx','request','{}','{}');
    INSERT INTO event_deliveries VALUES ('work','tx','event','{}',1,'{}',0);
    INSERT INTO event_routes VALUES ('route','event','request','{}','CONSULT','complete');
    INSERT INTO event_reviews VALUES (44,29,'sha','tx','review','published','{}');
    INSERT INTO event_issue_snapshots VALUES (44,'sandbox/project',12,1,'fingerprint','{}',NULL);`);
  const directory = mkdtempSync(join(tmpdir(), "durable-upgrade-"));
  const path = join(directory, "events.sqlite3");
  try {
    db.prepare("VACUUM INTO ?").run(path);
    const additions = new Map([
      ["event_inbox", ["created_at", "updated_at", "match_outcome"]],
      ["event_deliveries", ["created_at", "updated_at", "acked_at"]],
      ["event_routes", ["created_at", "updated_at"]],
    ]);
    for (let open = 0; open < 2; open++) {
      const store = new EventStore(path, "fixture");
      try {
        new DurableStore(store);
        for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()) {
          const table = String(name);
          const columns = db.prepare(`PRAGMA table_info(${table})`).all();
          const migrated = store.db.prepare(`PRAGMA table_info(${table})`).all();
          assert.deepEqual(migrated.slice(0, columns.length), columns);
          assert.deepEqual(migrated.slice(columns.length).map(({ name, type }) => [name, type]),
            (additions.get(table) ?? []).map((name) => [name, "TEXT"]));
          const projection = columns.map(({ name }) => name).join(", ");
          assert.deepEqual(store.db.prepare(`SELECT ${projection} FROM ${table}`).all(), db.prepare(`SELECT * FROM ${table}`).all());
        }
        const index = "SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = 'index' AND name = ?";
        for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index'").all()) {
          assert.deepEqual(store.db.prepare(index).get(name), db.prepare(index).get(name));
        }
        for (const [name, columns] of [
          ["event_inbox_created", ["created_at", "position"]],
          ["event_inbox_outcome_created", ["match_outcome", "created_at", "position"]],
          ["event_deliveries_created", ["created_at", "deliveryRequestId"]],
          ["event_routes_created", ["created_at", "routeKey"]],
        ] as const) {
          assert.deepEqual(store.db.prepare(`PRAGMA index_info(${name})`).all().map(({ name }) => name), columns);
        }
        const histories = store.db.prepare("SELECT created_at, updated_at, match_outcome FROM event_inbox ORDER BY position").all();
        assert.deepEqual(histories.map((row) => ({ ...row })), [null, "duplicate", "stale"].map((match_outcome) =>
          ({ created_at: null, updated_at: null, match_outcome })));
        assert.deepEqual(store.db.prepare("SELECT * FROM active_ledger").all(), []);
      } finally { store.close(); }
    }
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("reopens the deployed Discord effect and mapping schema with old receipts intact", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "discord-effect-upgrade-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "events.sqlite3");
  const baseline = execFileSync("git", ["show", "48dbc52:durable_store.ts"], { encoding: "utf8" });
  const ddl = baseline.match(/events\.db\.exec\(`([\s\S]+?)`\)\);/)![1];
  const db = new DatabaseSync(path);
  try {
    db.exec(ddl);
    db.exec(`INSERT INTO transaction_effects VALUES ('send-key', NULL, 'discord-send', 'channel', 'message', 123);
      INSERT INTO discord_message_mappings VALUES ('send-key', 'channel', 'message', NULL);`);
  } finally { db.close(); }
  for (let open = 0; open < 2; open++) {
    const events = new EventStore(path, "fixture");
    try {
      const store = new DurableStore(events);
      assert.deepEqual({ ...store.effect("send-key") }, { key: "send-key", transactionId: null, kind: "discord-send",
        target: "channel", receipt: "message", created_at: 123, message_summary: null });
      assert.deepEqual({ ...store.mapping("send-key") }, { key: "send-key", channel_id: "channel", message_id: "message", thread_id: null });
      assert.deepEqual(events.db.prepare("PRAGMA index_info(transaction_effects_transaction_created)").all().map(({ name }) => name),
        ["transactionId", "created_at", "key"]);
      assert.equal(events.db.prepare("PRAGMA index_info(discord_message_mappings_thread)").get()?.name, "thread_id");
    } finally { events.close(); }
  }
});

test("reopening a legacy approval audit preserves rows and backfills their transaction IDs", (context) => {
  const f = fixture(context);
  const issueIntent = f.intent();
  const prIntent = f.intent(pr, "dispatch-pr");
  const open = (intent: RouteIntent) => {
    const tx = f.store.admit(intent, f.folder);
    const approval = f.store.openApproval(tx, "legacy-approval", "work", "Approve work?", "maintainers", intent.state);
    return { transactionId: tx.transactionId, approvalId: approval.approvalId };
  };
  const issueApproval = open(issueIntent);
  const prApproval = open(prIntent);
  const { db } = f.bus.store;
  db.exec("DROP INDEX approval_audit_tx_time; ALTER TABLE approval_audit DROP COLUMN transactionId;");
  const insert = db.prepare(`INSERT INTO approval_audit (rowid, approvalId, evidence, reply, outcome, created_at)
    VALUES (?, ?, 'legacy-evidence', '{"decision":"approve"}', 'accepted', ?)`);
  insert.run(5, issueApproval.approvalId, 123);
  insert.run(9, prApproval.approvalId, 123);

  for (let restart = 0; restart < 2; restart++) {
    f.reopen();
    assert.deepEqual(select(f, "SELECT rowid, * FROM approval_audit ORDER BY rowid").map((row) => ({ ...row })), [
      { rowid: 5, ...issueApproval, evidence: "legacy-evidence", reply: '{"decision":"approve"}', outcome: "accepted", created_at: 123 },
      { rowid: 9, ...prApproval, evidence: "legacy-evidence", reply: '{"decision":"approve"}', outcome: "accepted", created_at: 123 },
    ]);
    assert.deepEqual(select(f, "PRAGMA foreign_key_check(approval_audit)"), []);
  }
});

test("five real loopback callbacks enforce binding, scope, strict delivery ACKs and immutable receipts", async (context) => {
  const f = fixture(context);
  await assert.rejects(openDurableCallbacks(f.runtime, { host: "0.0.0.0", port: 0 }), /loopback/);
  await assert.rejects(openDurableCallbacks(f.runtime, { host: "::1", port: 0 }), /loopback/);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const invalid = "f".repeat(43);
  const heartbeat = { requestId: "heartbeat-1" };
  assert.equal((await post("heartbeat", id, invalid, heartbeat)).status, 401);
  assert.equal((await post("heartbeat", id, token, heartbeat, { origin: "https://attacker.invalid" })).status, 403);
  assert.equal((await post("heartbeat", id, token, { ...heartbeat, role: "review" })).status, 401);
  assert.equal((await post("heartbeat", id, token, { ...heartbeat, sessionId: "another" })).status, 401);
  assert.equal((await post("heartbeat", id, token, { ...heartbeat, generation: 2 })).status, 401);
  const lease = await post("heartbeat", id, token, heartbeat);
  assert.equal(lease.status, 200);
  f.advance(1000);
  assert.deepEqual(await post("heartbeat", id, token, heartbeat), lease);
  assert.equal((await post("heartbeat", id, token, { ...heartbeat, changed: true })).status, 409);
  assert.equal((await post("phase", id, token, heartbeat)).status, 409);
  const update = { requestId: "phase-1", version: lease.body.version, phase: "回源", status: "running", summary: "已回源", checkpoint: "checkpoint-1", heartbeat: true };
  const advanced = await post("phase", id, token, update);
  assert.equal(advanced.status, 200);
  assert.deepEqual(await post("phase", id, token, update), advanced);
  assert.equal((await post("phase", id, token, { ...update, requestId: "stale-version" })).status, 409);
  assert.equal((await post("subscriptions", id, token, { requestId: "wrong-object", operation: "register", object: pr.object })).status, 403);
  f.related = true;
  const linked = await post("subscriptions", id, token, { requestId: "linked-object", operation: "register", object: pr.object,
    eventActions: [{ event: "pull_request", actions: ["closed"] }] });
  assert.equal(linked.status, 200);
  f.related = false;
  const sub = await post("subscriptions", id, token, { requestId: "sub-1", operation: "register",
    eventActions: [{ event: "issue_comment", actions: ["created"] }] });
  assert.equal(sub.status, 200);
  routeEvent(f, issue, "issue_comment", "created", { commentId: 10 });
  await consume(f);
  const [delivery] = f.bus.store.pendingDeliveries();
  const { deliveryRequestId, deliveryId, eventKey } = delivery;
  const ack = { requestId: "ack-1", deliveryRequestId, deliveryId, eventKey };
  assert.equal((await post("deliveries/ack", id, token, { ...ack, eventKey: "wrong" })).status, 409);
  assert.equal((await post("deliveries/ack", id, token, { ...ack, deliveryId: "wrong" })).status, 409);
  assert.equal((await post("deliveries/ack", id, token, { ...ack, deliveryRequestId: "wrong" })).status, 409);
  const accepted = await post("deliveries/ack", id, token, ack);
  assert.equal(accepted.status, 200);
  assert.deepEqual(await post("deliveries/ack", id, token, ack), accepted);
  const unsub = await post("subscriptions", id, token, { requestId: "unsub-1", operation: "unregister", subscriptionId: sub.body.subscriptionId,
    reason: "finished", evidenceRef: "checkpoint-1" });
  assert.equal(unsub.status, 200);
  assert.equal((await post("approvals", id, token, { requestId: "bad-scope", scope: "merge", question: "Merge" })).status, 400);
  const approval = await post("approvals", id, token, { requestId: "a-1", scope: "work", question: "Proceed?" });
  assert.equal(approval.status, 200);
  const limited = f.store.issueToken(f.store.transaction(id)!, ["heartbeat"]);
  assert.equal((await post("phase", id, limited, { requestId: "new" })).status, 403);
  assert.equal((await post("heartbeat", id, limited, { requestId: "fresh" })).status, 200);
  assert.equal(select(f, "SELECT length(digest) AS bytes FROM transaction_capabilities")[0].bytes, 32);
  assert.equal(JSON.stringify(select(f, "SELECT * FROM transactions")).includes(token), false);
});

test("UTC rollover only on input, late callbacks update the new ledger, and completed transactions retain receipts", async (context) => {
  const f = fixture(context);
  await f.runtime.processOnce();
  assert.deepEqual(f.opened, []);
  const { id, token } = await f.launch();
  assert.deepEqual(f.opened, ["2026-01-01T15:00:00Z"]);
  f.advance(7200_000);
  f.reopen();
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 1);
  assert.deepEqual(f.opened, ["2026-01-01T15:00:00Z"]);
  const post = await http(context, f);
  const lease = await post("heartbeat", id, token, { requestId: "recover-heartbeat" });
  assert.equal(lease.status, 200);
  const phase = await post("phase", id, token, { requestId: "late", phase: "收尾", summary: "Done", status: "completed", version: lease.body.version });
  assert.equal(phase.status, 200);
  await f.runtime.processOnce();
  assert.deepEqual(f.opened, ["2026-01-01T15:00:00Z", "2026-01-01T17:00:00Z"]);
  assert.deepEqual(f.store.ledger().entries, []);
  const [old, current] = select(f, "SELECT hour, ledger_version FROM hourly_buckets ORDER BY hour");
  assert.equal(current.ledger_version, f.store.ledger().version);
  assert.ok(Number(current.ledger_version) > Number(old.ledger_version));
  assert.equal(f.store.transaction(id)?.status, "completed");
  assert.equal(select(f, "SELECT * FROM callback_receipts WHERE requestId = 'late'").length, 1);
  f.reopen();
  await f.runtime.processOnce();
  assert.equal(f.opened.length, 2);
  assert.equal(f.launches.length, 1);
});

test("a UTC bucket reuses the same Pi Durable 1.6.1 conversation across process reopen without a schema change", async (context) => {
  const f = fixture(context);
  const statePath = join(f.folder, "durable.sqlite3");
  const model = { provider: "faux", modelId: "unused" };
  const open = () => openProjectAgent({ statePath, models: createModels(), modelRefs: { ask: model, announce: model, digest: model },
    prompts: loadProjectPrompts() });
  const schema = () => {
    using db = new DatabaseSync(statePath, { readOnly: true });
    return db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' ORDER BY name").all();
  };
  const initial = await open();
  const baseline = schema();
  const hour = "2026-01-01T15:00:00Z";
  const id = await initial.openBucket(hour, f.store.ledger());
  await initial.close();
  f.store.admit(f.intent(), f.folder);
  const restarted = await open();
  try {
    assert.equal(await restarted.openBucket(hour, f.store.ledger()), id);
    assert.notEqual(await restarted.openBucket("2026-01-01T16:00:00Z", f.store.ledger()), id);
    assert.deepEqual(schema(), baseline);
  } finally { await restarted.close(); }
});

test("transaction leases reject concurrent owners and enforce independently acquired global slots", (context) => {
  const f = fixture(context);
  const a = f.store.admit(f.intent(issue, "a"), f.folder);
  const b = f.store.admit(f.intent(issue, "b"), f.folder);
  const c = f.store.admit(f.intent(issue, "c"), f.folder);
  assert.equal(f.store.claim(a, "owner-a"), true);
  assert.equal(f.store.claim(a, "owner-other"), false);
  assert.equal(f.store.claim(b, "owner-b"), true);
  assert.equal(f.store.claim(c, "owner-c"), false);
  f.advance(59_000);
  assert.equal(f.store.renew(b), f.now + 60_000);
  f.advance(1_001);
  assert.equal(f.store.claim(a, "owner-other"), true);
  assert.equal(f.store.lease(a)?.owner, "owner-other");
  f.store.release(a.transactionId, "owner-other");
  assert.equal(f.store.claim(c, "owner-c"), true);
});

test("dispatch and explicit subscriptions survive duplicate events, restart and lost delivery ACK", async (context) => {
  const f = fixture(context);
  routeEvent(f, issue, "issues", "opened");
  await consume(f);
  assert.equal(select(f, "SELECT * FROM transactions").length, 1);
  assert.deepEqual(f.acknowledged, [1]);
  f.reopen();
  await f.runtime.processOnce();
  const tx = f.store.active()[0];
  const post = await http(context, f);
  const token = f.launches[0].token;
  await post("subscriptions", tx.transactionId, token, { requestId: "sub", operation: "register",
    eventActions: [{ event: "issue_comment", actions: ["created"] }] });
  routeEvent(f, issue, "issue_comment", "created", { commentId: 30 });
  routeEvent(f, issue, "issue_comment", "created", { commentId: 30, deliveryId: "github-delivery-2" });
  await consume(f);
  assert.equal(select(f, "SELECT * FROM transactions").length, 1);
  assert.equal(f.messages.length, 1);
  const first = f.messages[0].message as unknown as Delivery;
  f.advance(16_000);
  await f.bus.processOnce();
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[1].message.deliveryRequestId, first.deliveryRequestId);
  assert.equal((await post("deliveries/ack", tx.transactionId, token, { requestId: "real-ack", deliveryRequestId: first.deliveryRequestId,
    eventKey: first.eventKey, deliveryId: first.deliveryId })).status, 200);
  assert.equal(f.bus.store.pendingDeliveries().length, 0);
});

test("transient hc offline preserves binding, a new terminal can resume Pi, missing Pi triggers atomic generation change", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const original = f.store.transaction(id)!;
  await post("subscriptions", id, token, { requestId: "sub", operation: "register", eventActions: [{ event: "issue_comment", actions: ["created"] }] });
  routeEvent(f, issue, "issue_comment", "created", { commentId: 40 });
  await consume(f);
  const [delivery] = f.bus.store.pendingDeliveries();
  f.probe = "offline";
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.terminal, original.terminal);
  assert.equal(f.launches.length, 1);
  f.probe = "exited";
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 1);
  f.advance(15_001);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].resume, true);
  assert.equal(f.launches[1].tx.piSession, original.piSession);
  assert.equal(f.store.transaction(id)?.generation, 1);
  mkdirSync(join(f.folder, "worker-sessions"), { mode: 0o700 });
  const directory = join(f.folder, "worker-sessions", stableKey("worker-session", id));
  mkdirSync(directory);
  const transcript = join(directory, `${original.piSession}.jsonl`);
  writeFileSync(transcript, '{"type":"session"');
  const hc = openHcRunner(f.folder, 2_000);
  f.session = () => hc.sessionExists(original);
  // Force a failed SQLite commit midway through handoff to prove no state is torn.
  f.bus.store.db.exec("CREATE TRIGGER break_handoff BEFORE UPDATE OF payload ON event_deliveries BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.generation, 1);
  assert.equal(select(f, "SELECT generation FROM event_subscriptions")[0].generation, 1);
  f.bus.store.db.exec("DROP TRIGGER break_handoff");
  f.advance(15_001);
  await f.runtime.processOnce();
  const changed = f.store.transaction(id)!;
  assert.equal(f.launches.length, 3);
  assert.equal(f.launches[2].resume, false);
  assert.equal(changed.generation, 2);
  assert.notEqual(changed.piSession, original.piSession);
  assert.equal(select(f, "SELECT generation FROM event_subscriptions")[0].generation, 2);
  const [moved] = f.bus.store.pendingDeliveries();
  assert.equal(moved.deliveryRequestId, delivery.deliveryRequestId);
  assert.equal(moved.generation, 2);
  assert.equal((await post("heartbeat", id, f.launches[1].token, { requestId: "old", sessionId: original.sessionId, generation: 1 })).status, 401);
  assert.equal((await post("deliveries/ack", id, f.launches[2].token, { requestId: "new", deliveryRequestId: moved.deliveryRequestId,
    eventKey: moved.eventKey, deliveryId: moved.deliveryId })).status, 200);
});

test("hc unavailability and unknown runner or side effect outcomes halt with recorded evidence", async (context) => {
  for (const [probe, effect, expected] of [["unavailable", false, /^hc_unavailable$/], ["unknown", false, /^runner_status_unknown:/],
    ["exited", true, /^side_effect_unknown:/]] as const) {
    await context.test(`${probe} ${effect}`, async (child) => {
      const f = fixture(child);
      const { id, token } = await f.launch();
      if (effect) {
        const post = await http(child, f);
        const result = await post("phase", id, token, { requestId: "effect", version: f.store.transaction(id)!.version,
          phase: "write", status: "running", summary: "about to write", effect: { key: `work:${id}:write-1`, target: "object" } });
        assert.equal(result.status, 200);
      }
      f.probe = probe;
      await f.runtime.processOnce();
      assert.equal(f.launches.length, 1);
      assert.equal(f.store.transaction(id)?.status, "waiting-human");
      assert.match(f.store.transaction(id)!.waitingReason!, expected);
      await f.runtime.processOnce();
      assert.match(f.blockers[0], expected);
    });
  }
});

function fakeDiscord() {
  const sends: { channel: string; content: string; id: string; nonce: string }[] = [];
  const threads: string[] = [];
  const edits: { channel: string; id: string; disabled: boolean }[] = [];
  let lose = false;
  const port: DiscordPresentationPort = {
    async send(channel, message, nonce) {
      const id = `message-${sends.length + 1}`;
      sends.push({ channel, content: message.content, id, nonce });
      if (lose) { lose = false; throw new Error("lost send ACK"); }
      return id;
    },
    async find(channel, marker) { return sends.find((message) => message.channel === channel && message.content.endsWith(marker))?.id; },
    async thread(_channel, anchor, day) { threads.push(day); return `thread-${anchor}`; },
    async edit(channel, id, message) { edits.push({ channel, id, disabled: !!message.components?.[0].components.every(({ disabled }) => disabled) }); },
  };
  return { port, sends, threads, edits, loseNext: () => { lose = true; } };
}

test("Discord uses configured local days and channel mode, reconciling sends across restart", async (context) => {
  const f = fixture(context);
  const d = fakeDiscord();
  let view = createDurablePresentation(f.store, f.config, d.port);
  await view.notify(f.intent(), f.workflow);
  assert.equal(d.sends[1].channel, "thread-message-1");
  f.advance(500);
  await view.notify(f.intent(issue, "second"), f.workflow);
  assert.deepEqual(d.threads, ["2026-01-01"]);
  f.advance(10_000);
  await view.notify(f.intent(issue, "third"), f.workflow);
  assert.deepEqual(d.threads, ["2026-01-01", "2026-01-02"]);
  f.config.global.discordPresentation.mode = "channel";
  view = createDurablePresentation(f.store, f.config, d.port);
  d.loseNext();
  const fourth = f.intent(issue, "fourth");
  await assert.rejects(view.notify(fourth, f.workflow), /lost send ACK/);
  const count = d.sends.length;
  f.reopen();
  view = createDurablePresentation(f.store, f.config, d.port);
  await view.notify(fourth, f.workflow);
  assert.equal(d.sends.length, count);
  assert.equal(d.sends.at(-1)!.channel, "parent-channel");
  assert.equal(d.threads.length, 2);
});

test("Discord approval command and buttons enforce guild, version, actor, and disabled presentation", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const result = await post("approvals", id, token, { requestId: "approval-1", scope: "work", question: "Proceed?" });
  const approvalId = result.body.approvalId as string;
  const approval = f.store.approval(approvalId)!;
  assert.equal(result.status, 200);
  const button = approvalButtons(approval)[0].components[1];
  assert.equal(button.disabled, false);
  assert.deepEqual(parseApprovalButton(button.custom_id), { approvalId, decision: "reject", version: 1 });
  assert.deepEqual(parseApprovalMention(`<@!99> reject ${approvalId} needs more proof`, "99"), { approvalId, decision: "reject", reason: "needs more proof" });
  assert.deepEqual(parseApprovalMention(`<@99> approve ${approvalId}`, "99"), { approvalId, decision: "approve", reason: undefined });
  assert.equal(parseApprovalMention(`<@98> approve ${approvalId}`, "99"), undefined);
  assert.equal(parseApprovalMention(`<@42>\tapprove ${approvalId}`, "42")?.approvalId, approvalId);
  assert.equal(parseApprovalMention(`<@42>tapprove ${approvalId}`, "42"), undefined);
  const action = { decision: "reject" as const, evidence: "discord-test", reason: "needs more proof" };
  await assert.rejects(f.runtime.discordReply(approvalId, 1, { ...actor, guildId: "wrong" }, action), /invalid_approver/);
  await assert.rejects(f.runtime.discordReply(approvalId, 1, { ...actor, id: "wrong" }, action), /invalid_approver/);
  await assert.rejects(f.runtime.discordReply(approvalId, 1, { ...actor, bot: true }, action), /invalid_approver/);
  await assert.rejects(f.runtime.discordReply(approvalId, 2, actor, action), /approval_version_changed/);
  const d = fakeDiscord();
  const view = createDurablePresentation(f.store, f.config, d.port);
  await view.approval(f.store.transaction(id)!, approval);
  const receipt = await f.runtime.discordReply(approvalId, 1, actor, action);
  assert.equal(receipt.reason, action.reason);
  assert.deepEqual(await f.runtime.discordReply(approvalId, undefined, actor, { ...action, evidence: "discord-repeat" }), receipt);
  await view.approval(f.store.transaction(id)!, f.store.approval(approvalId)!);
  assert.equal(d.edits[0].disabled, true);
  assert.equal(d.edits[0].id, d.sends[1].id);
  await view.approval(f.store.transaction(id)!, f.store.approval(approvalId)!);
  assert.equal(d.edits.length, 1);
  assert.deepEqual(select(f, `SELECT kind, channel_id, message_id, thread_id, message_summary
    FROM transaction_effects JOIN discord_message_mappings USING(key) WHERE transactionId = ? ORDER BY transaction_effects.rowid`, id), [
    { kind: "discord-send", channel_id: "parent-channel", message_id: "message-1", thread_id: null, message_summary: "2026-01-01" },
    { kind: "discord-thread", channel_id: "parent-channel", message_id: "message-1", thread_id: "thread-message-1", message_summary: "2026-01-01" },
    { kind: "discord-send", channel_id: "thread-message-1", message_id: "message-2", thread_id: "thread-message-1",
      message_summary: `https://github.com/sandbox/project/issues/12 Proceed? 审批 ID ${approvalId}` },
    { kind: "discord-edit", channel_id: "thread-message-1", message_id: "message-2", thread_id: "thread-message-1",
      message_summary: `https://github.com/sandbox/project/issues/12 Proceed? 审批 ID ${approvalId} 已拒绝` },
  ]);
});

test("Discord previews scrub credentials before truncation and reconcile the original send across restart", async (context) => {
  const f = fixture(context);
  f.config.global.discordPresentation.mode = "channel";
  const d = fakeDiscord();
  const tx = f.store.admit(f.intent(), f.folder);
  const configuredSecret = "fake-literal-that-has-no-token-shape";
  const credential = `dcb_cap_${"Q".repeat(43)}`;
  const contextText = `恢复原因\n\n${configuredSecret} ${credential} ${"x".repeat(300)}`;
  const secrets = () => [configuredSecret];
  const view = () => createDurablePresentation(f.store, f.config, d.port, secrets);
  const key = `blocker:${tx.transactionId}:${tx.version}`;
  d.loseNext();
  await assert.rejects(view().blocker({ ...tx, waitingReason: contextText }), /lost send ACK/);
  const pending = f.store.effect(key)!;
  assert.equal(pending.transactionId, tx.transactionId);
  assert.equal(pending.receipt, null);
  assert.equal(pending.message_summary?.length, 240);
  assert.match(pending.message_summary!, /恢复原因 \[REDACTED\] \[REDACTED\] xxx/);
  assert.ok(!JSON.stringify(pending).includes(configuredSecret));
  assert.ok(!JSON.stringify(pending).includes(credential));
  assert.deepEqual(f.store.unresolvedEffects(tx.transactionId), []);
  assert.equal(f.store.mapping(key), undefined);
  f.reopen();
  await view().blocker({ ...tx, waitingReason: "new copy during recovery" });
  assert.equal(d.sends.length, 1);
  assert.equal(f.store.effect(key)?.receipt, "message-1");
  assert.equal(f.store.effect(key)?.message_summary, pending.message_summary);
  assert.deepEqual({ ...f.store.mapping(key) }, { key, channel_id: "parent-channel", message_id: "message-1", thread_id: null });
  const nextVersion = tx.version + 1;
  await createDurablePresentation(f.store, f.config, d.port, () => undefined)
    .blocker({ ...tx, version: nextVersion, waitingReason: configuredSecret });
  const withoutSummary = f.store.effect(`blocker:${tx.transactionId}:${nextVersion}`)!;
  assert.equal(withoutSummary.receipt, "message-2");
  assert.equal(withoutSummary.message_summary, null);
});

test("Discord blocker previews redact credentials joined by normalization before persisting them", async (context) => {
  const f = fixture(context);
  f.config.global.discordPresentation.mode = "channel";
  const d = fakeDiscord();
  const tx = f.store.admit(f.intent(), f.folder);
  const configuredSecret = "synthetic-preview-credential";
  const view = createDurablePresentation(f.store, f.config, d.port, () => [configuredSecret]);

  await view.blocker({ ...tx, waitingReason: "恢复原因\nsynthetic-preview-`credential synthetic-preview-\u0000credential" });

  const [{ message_summary }] = select(f, "SELECT message_summary FROM transaction_effects WHERE key = ?",
    `blocker:${tx.transactionId}:${tx.version}`);
  assert.equal(message_summary, `事务 ${tx.transactionId} 等待恢复 恢复原因 [REDACTED] [REDACTED]`);
});

test("operator authentication registers rotated viewer credentials before Discord previews are persisted", async (context) => {
  const f = fixture(context);
  f.config.global.discordPresentation.mode = "channel";
  const viewerEnv = "DURABLE_PREVIEW_TEST_VIEWER";
  const operatorEnv = "DURABLE_PREVIEW_TEST_OPERATOR";
  const relayEnv = "DURABLE_PREVIEW_TEST_RELAY";
  const initialViewer = "preview-original-viewer-fixture";
  const rotatedViewer = "preview-rotated-viewer-fixture";
  const operator = "preview-operator-fixture";
  const relay = "preview-relay-fixture";
  for (const [name, value] of [[viewerEnv, initialViewer], [operatorEnv, operator], [relayEnv, relay]]) {
    const previous = process.env[name];
    context.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
  f.config.instance.web = { secretRef: `env:${viewerEnv}`, operatorSecretRef: `env:${operatorEnv}` };
  f.config.instance.relay.secretRef = `env:${relayEnv}`;
  const { resolveOperatorCredential, presentationSecrets } = createPreviewSecretCache(f.config.instance, []);
  const server = await openDurableCallbacks(f.runtime, { port: 0, operatorSecret: resolveOperatorCredential });
  context.after(server.close);
  const retry = () => fetch(`${server.url}/v1/operator/transactions/retry`, {
    method: "POST", headers: { authorization: `Bearer ${operator}` },
  });

  process.env[viewerEnv] = rotatedViewer;
  // Authentication succeeds and the handler reaches media-type validation before any retry runs.
  assert.equal((await retry()).status, 415);
  const tx = f.store.admit(f.intent(), f.folder);
  const view = createDurablePresentation(f.store, f.config, fakeDiscord().port, presentationSecrets);
  await view.blocker({ ...tx, waitingReason: `${initialViewer} ${rotatedViewer} ${operator} ${relay}` });
  const [{ message_summary }] = select(f, "SELECT message_summary FROM transaction_effects WHERE key = ?",
    `blocker:${tx.transactionId}:${tx.version}`);
  assert.equal(message_summary, `事务 ${tx.transactionId} 等待恢复 [REDACTED] [REDACTED] [REDACTED] [REDACTED]`);

  process.env[viewerEnv] = operator;
  assert.equal((await retry()).status, 401);
  delete process.env[viewerEnv];
  assert.equal((await retry()).status, 401);
});

test("Discord and GitHub decisions race through real SQLite CAS, restart consumes the winning decision once", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const approval = await post("approvals", id, token, { requestId: "approve-review", scope: "pr-review", question: "Accept review?" });
  const approvalId = approval.body.approvalId as string;
  await post("subscriptions", id, token, { requestId: "sub", operation: "register",
    eventActions: [{ event: "pull_request_review", actions: ["submitted"] }, { event: "issue_comment", actions: ["created"] }] });
  f.advance(3_600_000 * 26);
  f.reopen();
  await f.runtime.processOnce();
  assert.equal(f.store.pendingApproval(id)?.approvalId, approvalId);
  routeEvent(f, pr, "issue_comment", "created", { commentId: 7 });
  await consume(f);
  await f.runtime.processOnce();
  assert.equal(f.store.pendingApproval(id)?.approvalId, approvalId);
  assert.equal(select(f, "SELECT * FROM approval_audit").length, 0);
  f.review = { actor: "61", decision: "approve", headSha: head, submittedAt: f.now };
  const updatedAt = new Date(f.now).toISOString();
  routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId: 190, updatedAt });
  await consume(f);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.reviewRead = async () => { started.resolve(); await release.promise; };
  const github = f.runtime.processOnce();
  await started.promise;
  const discord = f.runtime.discordReply(approvalId, 1, actor, { decision: "reject", evidence: "discord-disagreement" });
  release.resolve();
  await Promise.allSettled([discord, github]);
  const outcomes = select(f, "SELECT outcome FROM approval_audit ORDER BY outcome").map(({ outcome }) => outcome);
  assert.deepEqual(outcomes, ["accepted", "conflict"]);
  const winning = f.store.approval(approvalId)!.receipt!;
  assert.ok(winning.channel === "discord" || winning.channel === "github");
  f.advance(61_000);
  f.reopen();
  await f.runtime.processOnce();
  await f.runtime.processOnce();
  const sent = f.messages.filter(({ message }) => message.type === "approval-decision");
  assert.ok(sent.length >= 1);
  assert.equal(new Set(sent.map(({ message }) => message.requestId)).size, 1);
  assert.equal(select(f, "SELECT * FROM transaction_effects WHERE kind = 'approval-delivery'").length, 1);
  assert.equal(select(f, "SELECT count(*) AS n FROM approvals WHERE consumed_at IS NOT NULL")[0].n, 1);
  assert.equal(f.store.approval(approvalId)!.receipt?.decision, winning.decision);
});

test("a committed decision survives process loss before consumption and retries until durably acknowledged", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  let post = await http(context, f);
  const { body } = await post("approvals", id, token, { requestId: "approval", scope: "work", question: "Proceed?" });
  await f.runtime.discordReply(body.approvalId, body.version, actor, { decision: "approve", evidence: "discord-click" });
  assert.equal(f.store.readyApprovals(id).length, 1);
  assert.equal(f.messages.length, 0);
  f.advance(61_000);
  f.reopen();
  await f.runtime.processOnce();
  assert.equal(f.store.readyApprovals(id).length, 0);
  assert.equal(f.messages.length, 1);
  const { requestId } = f.messages[0].message;
  f.advance(16_000);
  await f.runtime.processOnce();
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[1].message.requestId, requestId);
  post = await http(context, f);
  const current = f.store.transaction(id)!;
  assert.equal((await post("phase", id, token, { requestId: "receipt", version: current.version, phase: "work", status: "running",
    summary: "Approval received", approvalRequestId: requestId })).status, 200);
  f.advance(16_000);
  await f.runtime.processOnce();
  assert.equal(f.messages.length, 2);
  assert.equal(select(f, "SELECT count(*) AS n FROM transaction_effects WHERE kind = 'approval-delivery' AND receipt IS NOT NULL")[0].n, 1);
});

test("an unacknowledged approval retry replaces stale authorization with a separately keyed invalidation", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const { body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
  await f.runtime.discordReply(body.approvalId, body.version, actor, { decision: "approve", evidence: "discord-click" });
  f.failSend = true;
  await f.runtime.processOnce();
  const original = structuredClone(f.messages[0].message);
  assert.equal(original.type, "approval-decision");
  assert.equal((original.receipt as { decision: string }).decision, "approve");
  f.pr = { ...prState, headSha: "b".repeat(40) };
  f.advance(16_000);
  const reads = f.reads;
  await f.runtime.processOnce();
  assert.ok(f.reads > reads);
  assert.deepEqual(f.messages[0].message, original);
  assert.equal(f.messages.length, 2);
  const notice = f.messages[1].message;
  assert.equal(notice.type, "approval-invalidation");
  assert.equal(notice.invalidated, "github_object_changed");
  assert.equal(notice.receipt, null);
  assert.notEqual(notice.requestId, original.requestId);
  assert.equal(notice.supersedesRequestId, original.requestId);
  assert.equal(f.store.approval(body.approvalId)?.receipt?.decision, "approve");
});

test("a native GitHub review dismissed before consumption is invalidated even when PR SHA is unchanged", async (context) => {
  for (const webhook of [true, false]) await context.test(webhook ? "dismissal webhook received" : "dismissal webhook missing", async (child) => {
    const f = fixture(child);
    const { id, token } = await f.launch(pr);
    const post = await http(child, f);
    const { body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
    f.advance(5_000);
    const submitted = new Date(f.now).toISOString();
    f.review = { actor: "61", decision: "approve", headSha: head, submittedAt: f.now };
    f.probe = "offline";
    routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId: 21, updatedAt: submitted });
    await consume(f);
    await f.runtime.processOnce();
    assert.deepEqual(f.store.readyApprovals(id)[0]?.receipt?.review, { reviewId: 21, author: "61", headSha: head, state: "APPROVED" });
    assert.equal(f.messages.length, 0);
    f.review = undefined;
    if (webhook) {
      routeEvent(f, pr, "pull_request_review", "dismissed", { headSha: head, reviewId: 21, updatedAt: submitted });
      await consume(f);
      assert.equal(select(f, "SELECT * FROM native_action_events").length, 1);
    }
    const reads = f.reviewReads;
    f.advance(16_000);
    f.probe = "live";
    await f.runtime.processOnce();
    assert.ok(f.reviewReads > reads);
    assert.equal(f.messages.length, 1);
    assert.equal(f.messages[0].message.type, "approval-invalidation");
    assert.equal(f.messages[0].message.invalidated, "github_review_invalidated");
    assert.equal(f.store.approval(body.approvalId)?.receipt?.channel, "github");
  });
});

test("dismissal of a consumed review does not unpark a newer approval and its notice has a separate ACK", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const first = await post("approvals", id, token, { requestId: "approval-a", scope: "pr-review", question: "First?" });
  f.advance(1000);
  const submitted = new Date(f.now).toISOString();
  f.review = { actor: "61", decision: "approve", headSha: head, submittedAt: f.now };
  routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId: 21, updatedAt: submitted });
  await consume(f);
  await f.runtime.processOnce();
  const original = f.messages.find(({ message }) => message.approvalId === first.body.approvalId)!.message;
  assert.equal((await post("deliveries/ack", id, token, { requestId: "ack-a", approvalRequestId: original.requestId })).status, 200);
  const second = await post("approvals", id, token, { requestId: "approval-b", scope: "work", question: "Second?" });
  assert.equal(second.status, 200);
  f.review = undefined;
  routeEvent(f, pr, "pull_request_review", "dismissed", { headSha: head, reviewId: 21, updatedAt: submitted });
  await consume(f);
  await f.runtime.processOnce();
  const parked = f.store.transaction(id)!;
  assert.equal(parked.status, "waiting-approval");
  assert.equal(f.store.pendingApproval(id)?.approvalId, second.body.approvalId);
  const notice = f.messages.find(({ message }) => message.type === "approval-invalidation")!.message;
  assert.equal(notice.approvalId, first.body.approvalId);
  assert.equal((await post("deliveries/ack", id, token, { requestId: "ack-revocation", approvalRequestId: notice.requestId })).status, 200);
  assert.equal((await post("phase", id, token, { requestId: "cannot-advance", version: parked.version,
    status: "running", phase: "work", summary: "new work" })).body.error, "approval_pending");
  const answer = await f.runtime.discordReply(second.body.approvalId, second.body.version, actor, { decision: "approve", evidence: "discord-b" });
  assert.equal(answer.decision, "approve");
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "running");
});

test("a committed approval whose GitHub scope drifted before recovery is retained as history and delivered as invalidated", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const { body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
  await f.runtime.discordReply(body.approvalId, body.version, actor, { decision: "approve", evidence: "discord-click" });
  f.pr = { ...prState, headSha: "b".repeat(40) };
  f.advance(61_000);
  f.reopen();
  await f.runtime.processOnce();
  const sent = f.messages.find(({ message }) => message.type === "approval-invalidation")?.message;
  assert.equal(sent?.invalidated, "github_object_changed");
  assert.equal(sent?.receipt, null);
  assert.equal(f.store.approval(body.approvalId)?.receipt?.decision, "approve");
});

test("GitHub review read failures preserve explicit delivery and later settle the same pending approval", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const { body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
  await post("subscriptions", id, token, { requestId: "sub", operation: "register",
    eventActions: [{ event: "pull_request_review", actions: ["submitted"] }] });
  f.advance(5_000);
  const published = new Date(f.now).toISOString();
  f.review = { actor: "61", decision: "approve", headSha: head, submittedAt: f.now };
  f.failReview = true;
  routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId: 11, updatedAt: published });
  await consume(f);
  assert.equal(f.messages[0].message.type, "event-delivery");
  assert.equal(f.messages[0].message.name, "pull_request_review");
  await f.runtime.processOnce();
  assert.equal(f.store.approval(body.approvalId)?.receipt, null);
  assert.equal(select(f, "SELECT * FROM native_action_events").length, 1);
  f.failReview = false;
  await f.runtime.processOnce();
  assert.equal(f.store.approval(body.approvalId)?.receipt?.channel, "github");
  assert.equal(select(f, "SELECT * FROM native_action_events").length, 0);
  routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId: 11, updatedAt: published });
  await consume(f);
  await f.runtime.processOnce();
  assert.equal(select(f, "SELECT * FROM approval_audit").length, 1);
});

test("approval revalidates changed SHA, closed rounds, authorized GitHub actor and Stage", async (context) => {
  for (const scenario of ["sha", "closed-round", "unapproved-actor", "merged", "stage"] as const) {
    await context.test(scenario, async (child) => {
      const f = fixture(child);
      const ref = scenario === "stage" ? issue : pr;
      const { id, token } = await f.launch(ref);
      const post = await http(child, f);
      const receipt = await post("approvals", id, token, { requestId: "a", scope: ref === issue ? "work" : "pr-review", question: "Proceed?" });
      const approvalId = receipt.body.approvalId as string;
      f.advance(10_000);
      const updatedAt = new Date(f.now).toISOString();
      if (scenario === "sha") f.pr = { ...prState, headSha: "b".repeat(40) };
      if (scenario === "closed-round") f.sameRound = false;
      if (scenario === "unapproved-actor") {
        f.review = { actor: "outside-group", headSha: head, submittedAt: f.now, decision: "approve" };
        routeEvent(f, pr, "pull_request_review", "submitted", { reviewId: 21, headSha: head, updatedAt });
      }
      if (scenario === "merged") {
        f.pr = { ...prState, state: "closed", merged: true, updatedAt, closedAt: updatedAt };
        routeEvent(f, pr, "pull_request", "closed", { headSha: head, updatedAt, closed_at: updatedAt, merged: true });
      }
      if (scenario === "stage") {
        f.issue = { ...issueState, stage: "in-review", updatedAt };
        routeEvent(f, issue, "issues", "edited", { updatedAt });
      }
      if (scenario === "sha" || scenario === "closed-round") {
        const reads = f.reads;
        await assert.rejects(f.runtime.discordReply(approvalId, 1, actor, { decision: "approve", evidence: `discord-${scenario}` }), /github_object_changed/);
        assert.equal(f.reads, reads + 1);
      } else {
        await consume(f);
        await f.runtime.processOnce();
      }
      const current = f.store.approval(approvalId)!;
      assert.equal(current.receipt, null);
      if (scenario === "unapproved-actor") assert.equal(current.invalidated, null);
      else assert.equal(current.invalidated, scenario === "merged" ? "pr_merged" : "github_object_changed");
    });
  }
});

test("GitHub native readers require human review identity, the submitted commit, and an unchanged object round", async (context) => {
  const f = fixture(context);
  const review = (type: string, login: string, state = "APPROVED") => ({ id: 3, user: { type, login, id: 61 },
    commit_id: head, submitted_at: time, state });
  const read = (data: unknown, path: string) => async (input: string | URL | Request) => {
    assert.equal(new URL(String(input)).pathname, path);
    return Response.json(data);
  };
  const path = "/repos/sandbox/project/pulls/29/reviews/3";
  for (const data of [review("Bot", "robot"), review("User", "robot[bot]"), review("User", "human", "DISMISSED")]) {
    assert.equal(await createGitHubReviewReader(read(data, path))(pr, f.workflow, 3), undefined);
  }
  assert.deepEqual(await createGitHubReviewReader(read(review("User", "human", "CHANGES_REQUESTED"), path))(pr, f.workflow, 3),
    { actor: "61", headSha: head, submittedAt: Date.parse(time), decision: "reject" });
  const timeline = createGitHubApprovalLifecycleReader(read([{ event: "reopened", created_at: time }], "/repos/sandbox/project/issues/29/timeline"));
  assert.equal(await timeline(pr, f.workflow, Date.parse(time) - 1), false);
  assert.equal(await timeline(pr, f.workflow, Date.parse(time) + 1_000), true);
  const related = createGitHubRelatedPullRequestReader(read([{ event: "cross-referenced", source: { issue: { number: 29,
    repository_url: "https://api.github.com/repos/sandbox/project", pull_request: {} } } }], "/repos/sandbox/project/issues/12/timeline"));
  assert.equal(await related(issue, 29, f.workflow), true);
  assert.equal(await related(issue, 30, f.workflow), false);
});

test("an execution-linked review session and an unmatched PR route contend on the same EventBus claim", async (context) => {
  const f = fixture(context);
  const execution = await f.launch(issue);
  f.related = true;
  const linked = await f.runtime.bindReviewSession(execution.id, f.store.transaction(execution.id)!, pr.object.number, "linked-review", "terminal-review");
  routeEvent(f, pr, "pull_request", "opened", { headSha: head, updatedAt: time });
  await consume(f);
  await f.runtime.processOnce();
  const independent = f.launches.find(({ tx }) => tx.envelope.action === "REVIEW")!;
  assert.ok(independent);
  const post = await http(context, f);
  const target = { number: pr.object.number, headSha: head };
  const claim = (operation: string) => ({ ...target, operation });
  const aux = (requestId: string, review: object) => post("phase", execution.id, linked.token, { ...linked.binding, requestId, review });
  const direct = (requestId: string, review: object) => post("phase", independent.tx.transactionId, independent.token, { requestId, review });
  assert.equal((await post("phase", execution.id, execution.token, { requestId: "bad-role", review: claim("claim") })).status, 403);
  const [a, b] = await Promise.all([aux("claim-linked", claim("claim")), direct("claim-direct", claim("claim"))]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual([a.body.status, b.body.status].sort(), ["claimed", "pending"]);
  assert.equal(a.body.reviewKey, b.body.reviewKey);
  const winner = a.body.status === "claimed" ? aux : direct;
  const loser = a.body.status === "claimed" ? direct : aux;
  const [permit, blocked] = await Promise.all([winner("begin-winner", claim("begin")), loser("begin-loser", claim("begin"))]);
  assert.equal(permit.body.status, "publish");
  assert.equal(blocked.body.status, "pending");
  assert.deepEqual(await f.bus.publishReview(pr, head, "separate-api-caller", {
    reconcile: async () => assert.fail("worker already owns publication"),
    publish: async () => assert.fail("worker already owns publication"),
  }), { status: "pending" });
  assert.equal((await winner("second-attempt", claim("begin"))).body.status, "pending");
  f.publishedReview = false;
  assert.equal((await winner("fake-receipt", { ...claim("receipt"), reviewId: 7 })).status, 409);
  f.publishedReview = true;
  assert.equal((await winner("receipt", { ...claim("receipt"), reviewId: 7 })).body.status, "published");
  assert.deepEqual((await loser("check-result", claim("claim"))).body.receipt, { reviewId: 7 });
  assert.equal(select(f, "SELECT * FROM event_reviews").length, 1);
  assert.equal(select(f, "SELECT * FROM transaction_effects WHERE kind = 'review-publication'").length, 1);
});

test("operator recovery reconciles a review whose publisher exited before its local receipt", async (context) => {
  for (const landed of [false, true]) await context.test(landed ? "POST landed" : "POST never sent", async (child) => {
    const f = fixture(child);
    const { id, token } = await f.launch(pr);
    const post = await http(child, f);
    const review = { number: pr.object.number, headSha: head };
    const claim = await post("phase", id, token, { requestId: "claim", review: { ...review, operation: "claim" } });
    const begin = await post("phase", id, token, { requestId: "begin", review: { ...review, operation: "begin" } });
    assert.equal(claim.body.status, "claimed");
    assert.equal(begin.body.status, "publish");
    f.probe = "exited";
    await f.runtime.processOnce();
    const waiting = f.store.transaction(id)!;
    assert.equal(waiting.status, "waiting-human");
    assert.equal(waiting.waitingReason, `side_effect_unknown:${begin.body.publicationId}`);
    const reads: string[] = [];
    let inaccessible = true;
    const authored = { id: 67, user: { type: "Bot", login: "independent[bot]" }, commit_id: head, state: "COMMENTED",
      body: `<!-- durable-review:${claim.body.reviewKey} -->`, submitted_at: time };
    f.reconcilePublication = createReviewPublicationReconciler(async (input) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, "/repos/sandbox/project/pulls/29/reviews");
      const page = url.searchParams.get("page")!;
      reads.push(page);
      if (inaccessible) return new Response(null, { status: 403 });
      if (page === "1") return Response.json([{ ...authored, user: { type: "Bot", login: "other[bot]" } },
        { ...authored, commit_id: "b".repeat(40) }], { headers: { link: `<${url.origin}${url.pathname}?page=2>; rel="next"` } });
      return Response.json(landed ? [authored] : []);
    }, (login) => login === "independent[bot]");
    await assert.rejects(f.runtime.retryBlocked(id, waiting, "GitHub evidence unavailable"), /review_publication_unknown/);
    assert.equal(f.store.transaction(id)!.version, waiting.version);
    assert.equal(f.bus.store.review({ repositoryId: repository.id, prNumber: pr.object.number, headSha: head })?.status, "publishing");
    inaccessible = false;
    if (!landed) {
      f.probe = "live";
      await assert.rejects(f.runtime.retryBlocked(id, waiting, "do not release live publisher"), /review_publisher_not_confirmed_stopped/);
      f.probe = "exited";
    }
    reads.length = 0;
    const resumed = await f.runtime.retryBlocked(id, waiting, "operator confirmed publisher exit");
    assert.equal(resumed.status, "running");
    assert.deepEqual(reads, landed ? ["1", "2"] : ["1", "2", "1", "2"]);
    const original = await post("phase", id, token, { requestId: "begin", review: { ...review, operation: "begin" } });
    assert.equal(original.body.error, "review_publication_settled");
    const reconciled = f.store.effect(begin.body.publicationId as string)!;
    assert.deepEqual(JSON.parse(reconciled.receipt!), landed ? { reviewId: 67 } : { released: true });
    const competitor = f.intent(pr, "new-review-competitor");
    await f.runtime.dispatch(competitor, f.workflow);
    f.probe = "live";
    await f.runtime.processOnce();
    const candidate = f.launches.find(({ tx }) => tx.requestId === competitor.requestId)!;
    const reused = await post("phase", candidate.tx.transactionId, candidate.token, { requestId: "new-claim", review: { ...review, operation: "claim" } });
    if (landed) assert.deepEqual(reused.body.receipt, { reviewId: 67 });
    else {
      assert.equal(reused.body.status, "claimed");
      const newBegin = await post("phase", candidate.tx.transactionId, candidate.token, { requestId: "new-begin", review: { ...review, operation: "begin" } });
      assert.equal(newBegin.body.status, "publish");
      assert.notEqual(newBegin.body.publicationId, begin.body.publicationId);
    }
  });
});

test("a stopped linked reviewer can reconcile a claim while the primary execution runner is still live", async (context) => {
  const f = fixture(context);
  const { id } = await f.launch(issue);
  f.related = true;
  const linked = await f.runtime.bindReviewSession(id, f.store.transaction(id)!, pr.object.number, "linked-review", "review-terminal");
  const post = await http(context, f);
  const review = { number: pr.object.number, headSha: head };
  await post("phase", id, linked.token, { ...linked.binding, requestId: "claim", review: { ...review, operation: "claim" } });
  const begin = await post("phase", id, linked.token, { ...linked.binding, requestId: "begin", review: { ...review, operation: "begin" } });
  assert.equal(begin.body.status, "publish");
  await f.runtime.processOnce();
  const waiting = f.store.transaction(id)!;
  assert.equal(waiting.status, "waiting-human");
  assert.equal(waiting.waitingReason, `side_effect_unknown:${begin.body.publicationId}`);
  f.reconcilePublication = async () => "absent";
  const resumed = await f.runtime.retryBlocked(id, waiting, "linked reviewer terminal exited");
  assert.equal(resumed.status, "running");
  assert.equal(f.bus.store.review({ repositoryId: repository.id, prNumber: pr.object.number, headSha: head }), undefined);
});

test("two concurrent transactions use distinct verified Git worktrees and recover the same bindings", async (context) => {
  const f = fixture(context, true);
  const intents = [f.intent(issue, "first-workspace"), f.intent(issue, "second-workspace")];
  await Promise.all(intents.map((value) => f.runtime.dispatch(value, f.workflow)));
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
  const [first, second] = f.launches.map(({ tx }) => tx.workspace);
  assert.notEqual(first, second);
  assert.notEqual(first, f.workflow.repoRoot);
  assert.notEqual(second, f.workflow.repoRoot);
  writeFileSync(join(first, "work-in-flight"), "first only");
  assert.ok(!readdirSync(second).includes("work-in-flight"));
  for (const { tx } of f.launches) assert.equal(f.store.transaction(tx.transactionId)?.workspace, tx.workspace);
  f.reopen();
  f.advance(61_000);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
});

test("a trusted operator can retry a parked transaction with compare-and-set evidence and preserved history", async (context) => {
  const f = fixture(context);
  const { id } = await f.launch();
  f.probe = "unavailable";
  await f.runtime.processOnce();
  const blocked = f.store.transaction(id)!;
  assert.equal(blocked.status, "waiting-human");
  await assert.rejects(f.runtime.retryBlocked(id, { generation: blocked.generation, version: blocked.version - 1 }, "operator confirmed"), /transaction_changed/);
  await assert.rejects(f.runtime.retryBlocked(id, blocked, ""), /invalid_recovery_evidence/);
  const resumed = await f.runtime.retryBlocked(id, blocked, "operator verified local hc recovered");
  assert.equal(resumed.status, "running");
  assert.equal(resumed.generation, blocked.generation);
  const [audit] = select(f, "SELECT * FROM transaction_recovery_audit WHERE transactionId = ?", id);
  assert.equal(JSON.parse(String(audit.history)).reason, "hc_unavailable");
  assert.equal(JSON.parse(String(audit.evidence)).evidence, "operator verified local hc recovered");
  f.probe = "live";
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "running");
  assert.equal(f.launches.length, 1);
});

test("loopback operator retry authenticates separately from worker callbacks and records the authenticated principal", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  f.probe = "unavailable";
  await f.runtime.processOnce();
  const waiting = f.store.transaction(id)!;
  const secret = "fixture-operator-and-viewer-secret";
  let configuredSecret = secret;
  const server = await openDurableCallbacks(f.runtime, { port: 0, operatorSecret: () => configuredSecret });
  context.after(server.close);
  const body = { transactionId: id, version: waiting.version, generation: waiting.generation, evidence: "operator verified local hc is up" };
  const retry = (credential?: string, overrides: object = {}, headers: Record<string, string> = {}) =>
    fetch(`${server.url}/v1/operator/transactions/retry`, { method: "POST", headers: {
      "content-type": "application/json", ...(credential && { authorization: `Bearer ${credential}` }), ...headers,
    }, body: JSON.stringify({ ...body, ...overrides }) });
  for (const credential of [undefined, "wrong", token]) assert.equal((await retry(credential)).status, 401);
  configuredSecret = token;
  assert.equal((await retry(token)).status, 401);
  configuredSecret = secret;
  assert.equal((await retry(secret, {}, { origin: "https://another-origin.example" })).status, 403);
  assert.equal((await retry(secret, { actor: "forged" })).status, 400);
  assert.equal((await retry(secret, { version: waiting.version - 1 })).status, 409);
  assert.equal(f.store.transaction(id)?.status, "waiting-human");
  const response = await retry(secret);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { transactionId: id, version: waiting.version + 1, generation: waiting.generation, status: "running" });
  assert.equal((await retry(secret)).status, 409);
  const [entry] = select(f, "SELECT evidence FROM transaction_recovery_audit");
  assert.deepEqual(JSON.parse(String(entry.evidence)), { actor: "loopback-operator", evidence: body.evidence, reconciled: [], reviews: [] });
});

test("parked approvals retain leases without taking slots and re-acquire before delivery", async (context) => {
  const f = fixture(context);
  const post = await http(context, f);
  const parked: { id: string; approvalId: string }[] = [];
  for (const serial of ["one", "two"]) {
    const intent = f.intent(issue, serial);
    await f.runtime.dispatch(intent, f.workflow);
    await f.runtime.processOnce();
    const id = intent.envelope!.transactionId;
    const launch = f.launches.find(({ tx }) => tx.transactionId === id)!;
    const { body, status } = await post("approvals", id, launch.token, { requestId: "approval", scope: "work", question: "Proceed?" });
    assert.equal(status, 200);
    parked.push({ id, approvalId: body.approvalId });
    assert.equal((await post("heartbeat", id, launch.token, { requestId: "parked-heartbeat" })).status, 200);
  }
  for (const serial of ["three", "four"]) await f.runtime.dispatch(f.intent(issue, serial), f.workflow);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 4);
  const { id, approvalId } = parked[0];
  await f.runtime.discordReply(approvalId, 1, actor, { decision: "approve", evidence: "discord-approve" });
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "waiting-approval");
  assert.equal(f.messages.length, 0);
  const { tx, token } = f.launches.find(({ tx }) => !parked.some(({ id }) => id === tx.transactionId))!;
  const current = f.store.transaction(tx.transactionId)!;
  assert.equal((await post("phase", tx.transactionId, token, { requestId: "finish", status: "completed", version: current.version,
    phase: "done", summary: "done" })).status, 200);
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "running");
  assert.equal(f.messages[0].message.type, "approval-decision");
});

test("the current bound Bucket refreshes the latest Active Ledger within the same UTC hour", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const [before] = select(f, "SELECT hour, conversation_id, ledger_version FROM hourly_buckets");
  const post = await http(context, f);
  const current = f.store.transaction(id)!;
  assert.equal((await post("phase", id, token, { requestId: "local-update", phase: "实施", summary: "New summary", status: "running", version: current.version })).status, 200);
  assert.equal(select(f, "SELECT ledger_version FROM hourly_buckets")[0].ledger_version, before.ledger_version);
  await f.runtime.processOnce();
  const [after] = select(f, "SELECT hour, conversation_id, ledger_version FROM hourly_buckets");
  assert.equal(after.conversation_id, before.conversation_id);
  assert.equal(after.ledger_version, f.store.ledger().version);
  assert.equal(f.ledgerSnapshots.get(String(after.hour))?.entries[0].summary, "New summary");
});

test("hc 0.1.22 finished records distinguish clean exits, crashes and unrecoverable Pi sessions", async (context) => {
  for (const exitCode of [0, 1, 66]) await context.test(`exit ${exitCode}`, async (child) => {
    let hc: DurableRunner;
    const f = fixture(child, false, (folder, fallback) => {
      hc = openHcRunner(folder, 2_000);
      return { ...fallback, inspect: hc.inspect, sessionExists: hc.sessionExists };
    });
    let terminals = "[]";
    const tools = join(f.folder, "bin");
    mkdirSync(tools);
    const list = join(tools, "hc");
    const setTerminals = (items: object[]) => {
      terminals = JSON.stringify(items);
      writeFileSync(list, `#!/bin/sh\nprintf '%s\\n' '{"terminals":${terminals}}'\n`, { mode: 0o700 });
    };
    const path = process.env.PATH;
    process.env.PATH = `${tools}:${path}`;
    child.after(() => { process.env.PATH = path; });
    setTerminals([]);
    const { id, token } = await f.launch();
    const tx = f.store.transaction(id)!;
    const directory = join(f.folder, "worker-sessions", stableKey("worker-session", id));
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(join(directory, `${tx.piSession}.jsonl`), JSON.stringify({ type: "session", version: 3,
      id: tx.piSession, cwd: tx.workspace, timestamp: time }) + "\n");
    setTerminals([{ address: tx.terminal, name: "conflicting-live-name", cwd: tx.workspace, state: "live", status: "done" }]);
    assert.equal(await hc!.inspect(tx), "unknown");
    setTerminals([{ address: tx.terminal, agent: "node", cwd: tx.workspace, reason: "exited", state: "finished", exit_code: exitCode }]);
    assert.deepEqual(await hc!.inspect(tx), exitCode === 66 ? "session-unrecoverable" : exitCode === 0 ? "exited" : { exitCode });
    await f.runtime.processOnce();
    if (exitCode === 1) {
      assert.equal(f.launches.length, 1);
      f.advance(5_000);
      await f.runtime.processOnce();
    }
    assert.equal(f.launches.length, 2);
    const next = f.store.transaction(id)!;
    if (exitCode === 66) {
      assert.equal(next.generation, tx.generation + 1);
      assert.notEqual(next.piSession, tx.piSession);
      const post = await http(child, f);
      assert.equal((await post("heartbeat", id, token, { requestId: "stale", generation: tx.generation, sessionId: tx.sessionId })).status, 401);
    } else {
      assert.equal(next.generation, tx.generation);
      assert.equal(next.piSession, tx.piSession);
    }
    assert.equal(f.launches[1].resume, exitCode !== 66);
  });
});

test("startup exit 127 backs off across restarts and blocks after three consecutive crashes", async (context) => {
  const f = fixture(context, false, (folder, fallback) => ({ ...fallback, inspect: openHcRunner(folder, 2_000).inspect }));
  const tools = join(f.folder, "bin");
  mkdirSync(tools);
  const hc = join(tools, "hc");
  const path = process.env.PATH;
  process.env.PATH = `${tools}:${path}`;
  context.after(() => { process.env.PATH = path; });
  f.lease = 2_000;
  f.session = false;
  f.reopen();
  const { id } = await f.launch();
  // The deployed launch receipt held only the hc address.
  f.bus.store.db.prepare("UPDATE transaction_effects SET receipt = ? WHERE transactionId = ? AND kind = 'runner-launch'")
    .run("terminal-1", id);
  const setCrash = () => {
    const { terminal, workspace } = f.store.transaction(id)!;
    const terminals = [{ address: terminal, cwd: workspace, state: "finished", exit_code: 127 }];
    writeFileSync(hc, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ terminals })}'\n`, { mode: 0o700 });
  };
  for (const [generation, backoff] of [[1, 5_000], [2, 10_000]]) {
    setCrash();
    await f.runtime.processOnce();
    assert.equal(f.store.transaction(id)?.nextProbe, f.now + backoff);
    assert.equal(f.store.transaction(id)?.generation, generation);
    f.reopen();
    f.advance(backoff - 1);
    await f.runtime.processOnce();
    assert.equal(f.launches.length, generation);
    assert.equal(f.store.transaction(id)?.generation, generation);
    f.advance(1);
    await f.runtime.processOnce();
    assert.equal(f.launches.length, generation + 1);
    assert.equal(f.store.transaction(id)?.generation, generation + 1);
  }
  setCrash();
  await f.runtime.processOnce();
  const blocked = f.store.transaction(id)!;
  assert.equal(blocked.status, "waiting-human");
  assert.match(blocked.waitingReason!, /runner_crash_limit: 3 consecutive exits without progress \(exit_code: 127, terminal: terminal-3\)/);
  assert.deepEqual(f.blockers, [blocked.waitingReason]);
  assert.equal(f.store.ledger().entries[0].waiting_reason, blocked.waitingReason);
  const crashReceipts = () => select(f, "SELECT receipt FROM transaction_effects WHERE kind = 'runner-crash' ORDER BY rowid")
    .map(({ receipt }) => JSON.parse(String(receipt)));
  assert.deepEqual(crashReceipts().map(({ exitCode, generation, consecutiveCrashes, terminal }) =>
    ({ exitCode, generation, consecutiveCrashes, terminal })), [1, 2, 3].map((generation) =>
    ({ exitCode: 127, generation, consecutiveCrashes: generation, terminal: `terminal-${generation}` })));
  f.advance(60_000);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 3);
  assert.equal(f.store.transaction(id)?.generation, 3);

  await f.runtime.retryBlocked(id, blocked, "operator fixed the runner executable");
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 4);
  setCrash();
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.nextProbe, f.now + 5_000);
  assert.equal(crashReceipts().at(-1).consecutiveCrashes, 1);
});

test("runner phase progress resets the consecutive crash streak on the same Pi session", async (context) => {
  const f = fixture(context);
  const { id } = await f.launch();
  const post = await http(context, f);
  f.probe = { exitCode: 1 };
  await f.runtime.processOnce();
  f.advance(5_000);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].resume, true);
  assert.equal(f.store.transaction(id)?.generation, 1);
  assert.equal((await post("phase", id, f.launches[1].token, { requestId: "progress", phase: "实施", summary: "Committed progress",
    status: "running", version: f.store.transaction(id)?.version })).status, 200);
  await f.runtime.processOnce();
  f.advance(5_000);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 3);
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "running");
  assert.equal(f.store.transaction(id)?.nextProbe, f.now + 5_000);
  assert.deepEqual(select(f, "SELECT receipt FROM transaction_effects WHERE kind = 'runner-crash' ORDER BY rowid")
    .map(({ receipt }) => JSON.parse(String(receipt)).consecutiveCrashes), [1, 0, 1]);
});

test("a phase callback committed during runner backoff resets the next crash streak", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const crashStreaks = () => select(f, "SELECT receipt FROM transaction_effects WHERE kind = 'runner-crash' ORDER BY rowid")
    .map(({ receipt }) => JSON.parse(String(receipt)).consecutiveCrashes);

  f.probe = { exitCode: 127 };
  await f.runtime.processOnce();
  assert.deepEqual(crashStreaks(), [1]);
  const crashed = f.store.transaction(id)!;
  assert.equal(crashed.nextProbe, f.now + 5_000);
  f.advance(1_000);
  assert.equal((await post("phase", id, token, { requestId: "late-progress", phase: "实施", summary: "Committed during backoff",
    status: "running", version: crashed.version })).status, 200);
  assert.equal(f.store.transaction(id)?.version, crashed.version + 1);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 1);

  f.advance(4_000);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].resume, true);
  await f.runtime.processOnce();
  assert.deepEqual(crashStreaks(), [1, 1]);
  assert.equal(f.store.transaction(id)?.nextProbe, f.now + 5_000);
});

test("the default runner resolves Pi and hands off a trusted PATH with configured secrets stripped", async (context) => {
  const f = fixture(context);
  const tools = join(f.folder, "bin");
  const writableTools = join(f.folder, "writable-bin");
  mkdirSync(tools, { mode: 0o700 });
  mkdirSync(writableTools);
  chmodSync(writableTools, 0o777);
  writeFileSync(join(writableTools, "pi"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  writeFileSync(join(tools, "hc"), `#!/bin/sh
case "$1" in
  ls) printf '%s\\n' '{"terminals":[]}' ;;
  run) printf '%s\\n' "$@" > "$0.args"; printf '%s\\n' 't999' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(tools, "pi"), `#!/usr/bin/env node
console.log(JSON.stringify({ args: process.argv.slice(2), profile: process.env.PI_GH_IDENTITY, generation: process.env.DURABLE_GENERATION,
  path: process.env.PATH, node: process.execPath, installed: Boolean(process.env.DURABLE_CALLBACK_TOKEN),
  leaked: Boolean(process.env.FAKE_RELAY || process.env.FAKE_DISCORD || process.env.GITHUB_TOKEN || process.env.DISCORD_BOT_TOKEN),
  magpieAliasPresent: Object.hasOwn(process.env, "FAKE_MAGPIE") }));
`, { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = [writableTools, tools, ".", path ?? ""].join(delimiter);
  context.after(() => { process.env.PATH = path; });
  const { id } = await f.launch(pr);
  const expected = f.launches[0];
  const root = join(f.folder, "worker-sessions");
  const runner = openHcRunner(f.folder, 2_000);
  assert.deepEqual(await runner.start(expected), { terminal: "t999" });
  assert.equal(await runner.sessionExists(expected.tx), false);
  const handoff = join(root, `${expected.name}.launch.json`);
  const file = fileURLToPath(new URL("./durable_runner_child.ts", import.meta.url));
  const launch = () => {
    const hcArgs = readFileSync(join(tools, "hc.args"), "utf8").trimEnd().split("\n");
    const [node, ...argv] = hcArgs.slice(hcArgs.indexOf("--") + 1);
    assert.equal(node, process.execPath);
    assert.deepEqual(argv, [file, handoff]);
    const launchInput = JSON.parse(readFileSync(handoff, "utf8"));
    assert.equal(launchInput.piBin, join(tools, "pi"));
    const entries = launchInput.path.split(delimiter);
    assert.equal(entries[0], dirname(process.execPath));
    assert.ok(entries.includes(tools));
    assert.ok(!entries.includes(writableTools));
    assert.ok(entries.every(isAbsolute));
    const result = JSON.parse(execFileSync(node, argv, { encoding: "utf8", env: {
      PATH: "/usr/bin:/bin", FAKE_RELAY: "fake", FAKE_DISCORD: "fake", FAKE_MAGPIE: "fake",
      GITHUB_TOKEN: "fake", DISCORD_BOT_TOKEN: "fake",
    } }));
    assert.equal(result.magpieAliasPresent, false);
    assert.equal(result.path, launchInput.path);
    assert.equal(result.node, process.execPath);
    return result;
  };
  const first = launch();
  assert.equal(first.args[2], "--session-id");
  assert.equal(first.args[3], expected.tx.piSession);
  assert.match(first.args.at(-1), /https:\/\/github.com\/sandbox\/project\/pull\/29/);
  assert.equal(first.args.at(-1).includes(expected.token), false);
  assert.equal(first.profile, "grok-bot");
  assert.equal(first.generation, "1");
  assert.equal(first.installed, true);
  assert.equal(first.leaked, false);
  assert.deepEqual(readdirSync(root).filter((name) => name.endsWith(".launch.json")), []);
  const directory = first.args[1];
  const transcript = join(directory, `2026-01-01_${expected.tx.piSession}.jsonl`);
  writeFileSync(transcript, "");
  assert.equal(await runner.sessionExists(expected.tx), false);
  writeFileSync(transcript, '{"type":"session"');
  assert.equal(await runner.sessionExists(expected.tx), false);
  writeFileSync(transcript, JSON.stringify({ type: "session", version: 3, id: expected.tx.piSession,
    cwd: expected.tx.workspace, timestamp: time }) + "\n");
  assert.equal(await runner.sessionExists(expected.tx), true);
  assert.deepEqual(await runner.start({ ...expected, tx: f.store.transaction(id)!, resume: true }), { terminal: "t999" });
  const resumed = launch();
  assert.deepEqual(resumed.args.slice(2, 8), ["--session", expected.tx.piSession, "--skill", f.workflow.entrySkill, "--no-approve", "--"]);
  assert.match(resumed.args.at(-1), /"resumed": true/);
});
