import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { ControlStore, WorkLock, canonicalJson, computeBucketDate, escapeFts5Query, retiredTables, sha256, type WorkRecord } from "./control_store.ts";
import { populatePreV2Events } from "./fixtures/pre-v2-events.ts";

const secret = "sk-live-abcdefghijklmnop";
const legacyObjectiveSecret = "OpaqueLegacyObjective3857";

function store(context: TestContext, suffix = "", knownSecrets: () => readonly string[] = () => [secret]) {
  const root = mkdtempSync(join(tmpdir(), "control-store-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, suffix);
  const control = new ControlStore(stateDir, { knownSecrets });
  context.after(() => control.close());
  return { control, stateDir, db: control.db };
}

test("W1 receipts, historical handoffs and deployments survive the graph and digest migration twice", context => {
  const { control, stateDir, db } = store(context);
  const repo = "owner/repo", channelId = "123", workId = "w_old";
  control.createChannelLease({ workId, repo, channelId, objective: "code" });
  control.createWork({ workId: "deploy-123", repo, channelId: "124", objective: "deploy" });
  control.createWorkStep({ workId, intent: "test", contextPath: "ctx", receiptPath: "receipt" });
  control.settleWorkStep({ workId, stepSeq: 1, outcomeStatus: "completed", linkedObjects: [{ kind: "pull_request", number: 247, relation: "implements" }] });
  db.exec(`
    ALTER TABLE works DROP COLUMN mode;
    ALTER TABLE works DROP COLUMN is_deployment;
    DROP TABLE github_objects;
    DROP TABLE object_links;
    DROP TABLE github_agent_queue;
    DROP TABLE notification_digests;
    DROP TABLE discord_deliveries;
    DROP TABLE handoff_events;
    CREATE TABLE handoff_events (
      handoff_seq INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL, repo TEXT, work_id TEXT REFERENCES works(work_id),
      step_seq INTEGER, kind TEXT NOT NULL CHECK(kind IN ('step_completed','gate_opened','gate_decided','step_failed','lease_closed','late_github_event')),
      payload_redacted TEXT NOT NULL, created_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO handoff_events VALUES(9,'123','owner/repo','w_old',1,'late_github_event','{}','2026-01-01');
  `);
  control.close();
  for (let pass = 0; pass < 2; pass++) {
    const ledger = new ControlStore(stateDir);
    try {
      assert.equal(ledger.findUnsettledChannelLease(channelId)?.mode, "coding");
      assert.equal(ledger.findUnsettledChannelLease("124"), undefined);
      assert.equal(ledger.getWork("deploy-123")?.status, "running");
      if (!pass) {
        ledger.graph.observe(repo, 247, { kind: "pull_request", state: "closed", draft: false, merged: true, headSha: "a".repeat(40),
          closedAt: "2026-01-02T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", title: "Closes #243" });
        ledger.appendHandoffEvent({ workId, channelId, repo, kind: "github_digest", payload: { notice: "merged" } });
      }
      assert.deepEqual(ledger.listHandoffEventsAfter(channelId).map(h => [h.handoffSeq, h.kind]), [[9, "late_github_event"], [10, "github_digest"]]);
      assert.deepEqual(ledger.graph.describeWorkContext(repo, workId).lines, ["Work w_old ↔ PR #247 (merged) → closes Issue #243"]);
      assert.deepEqual(ledger.graph.describeGitHubObject(repo, "issue", 243).workIds, [workId]);
      assert.deepEqual(ledger.graph.describeGitHubObject("other/repo", "issue", 243).lines, []);
      for (const table of ["github_objects", "object_links", "notification_digests", "discord_deliveries", "github_agent_queue"]) {
        assert.ok(ledger.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
      }
      assert.deepEqual(ledger.db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { ledger.close(); }
  }
});

test("auxiliary slots are counted independently per channel through hibernation and release", context => {
  const { control } = store(context);
  const start = (workId: string, mode: WorkRecord["mode"], channelId = "1") => control.createChannelLease({ workId, mode, channelId, repo: "o/r", objective: mode });
  start("review1", "review");
  start("research1", "research");
  start("code1", "coding");
  start("review2", "review", "2");
  control.transitionWork("research1", "idle_warm");
  control.transitionWork("research1", "hibernated");
  assert.throws(() => start("review3", "review"), /channel_auxiliary_limit/);
  assert.throws(() => start("code2", "coding"), /channel_lease_already_exists/);
  control.transitionWork("research1", "done");
  start("review3", "review");
  assert.equal(control.findUnsettledChannelLease("1")?.workId, "code1");
  assert.equal(control.auxiliaryCount("1"), 2);
});

test("legacy settled steps and new lease audits survive two database upgrades", context => {
  const dir = mkdtempSync(join(tmpdir(), "lease-audit-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = new ControlStore(dir);
  const work = original.createWork({ workId: "w_legacy", channelId: "123", repo: "owner/project", objective: "old" });
  original.createWorkStep({ workId: work.workId, intent: "test", contextPath: "ctx", receiptPath: "receipt" });
  original.settleWorkStep({ workId: work.workId, stepSeq: 1, outcomeStatus: "completed", summary: "legacy result" });
  original.db.exec("DROP TABLE IF EXISTS lease_audit_log");
  for (const { name } of original.db.prepare("PRAGMA table_info(work_steps)").all()) {
    if (["delivery_readiness", "pending_actions_json", "linked_objects_json"].includes(String(name))) original.db.exec('ALTER TABLE work_steps DROP COLUMN ' + name);
  }
  original.close();
  for (let pass = 0; pass < 2; pass++) {
    const upgraded = new ControlStore(dir, { knownSecrets: () => [secret] });
    try {
      const step = upgraded.getWorkStep(work.workId, 1)!;
      assert.equal(step.summaryRedacted, "legacy result");
      assert.equal(step.deliveryReadiness, null);
      assert.deepEqual(step.pendingActions, []);
      assert.deepEqual(step.linkedObjects, []);
      if (!pass) upgraded.recordLeaseAudit(work, { action: "blocked", disposition: "complete_clean", worktreeState: "unavailable",
        actorId: "12", triggerSource: "button", details: { reason: secret } });
      const rows = upgraded.db.prepare("SELECT * FROM lease_audit_log").all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.repo, work.repo);
      assert.equal(rows[0]!.channel_id, work.channelId);
      assert.equal(JSON.parse(String(rows[0]!.details_json)).reason, "[REDACTED]");
      assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { upgraded.close(); }
  }
});

test("upgrade pre-card works twice without losing work, gate or card references", context => {
  const dir = mkdtempSync(join(tmpdir(), "card-ref-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = new ControlStore(dir);
  const input = { workId: "w_card", channelId: "123", repo: "owner/project", objective: "card migration" };
  const work = original.createWork(input);
  const gate = original.openGate({ ...input, kind: "approval", title: "Review", payload: "check" });
  for (const column of ["last_card_message_id", "last_card_step_seq"]) {
    if (original.db.prepare("PRAGMA table_info(works)").all().some(row => row.name === column)) {
      original.db.exec(`ALTER TABLE works DROP COLUMN ${column}`);
    }
  }
  original.db.exec("ALTER TABLE gates DROP COLUMN details_json; DROP TABLE channel_threads");
  original.close();
  for (let pass = 0; pass < 2; pass++) {
    const upgraded = new ControlStore(dir);
    try {
      assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.deepEqual(upgraded.getGate(gate.gateId), gate);
      assert.equal(upgraded.getGate(gate.gateId)?.details, null);
      assert.equal(gate.payloadHash, sha256(canonicalJson({ kind: "approval", title: "Review", payload: "check" })));
      const thread = { threadId: "321", parentChannelId: "123", repo: work.repo, sourceKind: "gate" as const,
        sourceMessageId: "789", workId: work.workId, stepSeq: null, gateId: gate.gateId, title: "Review", seedContextRedacted: secret, createdBy: "22" };
      if (!pass) {
        upgraded.createChannelThread(thread);
        upgraded.markThreadChunkSent(thread.threadId);
      }
      const saved = upgraded.getChannelThread(thread.threadId)!;
      assert.deepEqual(saved, upgraded.getThreadBySourceMessage(thread.sourceMessageId));
      assert.equal(saved.seededChunkCount, 1);
      assert.doesNotMatch(saved.seedContextRedacted, /sk-live/);
      assert.throws(() => upgraded.createChannelThread({ ...thread, threadId: "322" }), /UNIQUE/);
      assert.deepEqual(upgraded.getWork(work.workId), { ...work, lastCardMessageId: pass ? "789" : null, lastCardStepSeq: pass ? 3 : null });
      upgraded.setWorkCardRef(work.workId, "789", 3);
      upgraded.setWorkCardRef(work.workId, "older", 2);
      assert.equal(upgraded.getWork(work.workId)?.lastCardMessageId, "789");
    } finally { upgraded.close(); }
  }
});

test("structured gate hash covers every redacted detail and rejects stale and tampered approvals", context => {
  const { control } = store(context);
  const work = control.createWork({ workId: "w-gate", channelId: "11", repo: "owner/project", objective: "ship" });
  const option = { label: "Yes", decision: "approved" as const, action: "merge", tradeoff: "risk", description: "soon" };
  const input = { workId: work.workId, channelId: work.channelId, kind: "approval", title: "Ship?", payload: "Draft",
    background: secret, impact: "everyone", recommendation: "wait", refs: ["a"], options: [option] };
  const gate = control.openGate(input);
  assert.doesNotMatch(JSON.stringify(gate), /sk-live/);
  assert.equal(gate.details?.background, "[REDACTED]");
  assert.deepEqual(gate.options, [option]);
  for (const change of [{ background: "other" }, { impact: "small" }, { recommendation: "go" }, { refs: ["b"] },
    ...["description", "action", "tradeoff"].map(key => ({ options: [{ ...option, [key]: "changed" }] }))]) {
    const changed = control.openGate({ ...input, ...change });
    assert.notEqual(gate.payloadHash, changed.payloadHash);
    assert.throws(() => control.resolveGate({ gateId: changed.gateId, decision: "approved", decidedBy: "1", expectedPayloadHash: gate.payloadHash }), /gate_payload_mismatch/);
  }
  control.db.prepare("UPDATE gates SET details_json = '{}' WHERE gate_id = ?").run(gate.gateId);
  assert.throws(() => control.resolveGate({ gateId: gate.gateId, decision: "approved", decidedBy: "1" }), /gate_payload_mismatch/);
});

test("nulling structured details cannot downgrade a gate into a legacy approval", context => {
  const { control } = store(context);
  const work = control.createWork({ workId: "w_hash", channelId: "1", repo: "o/r", objective: "review" });
  const input = { workId: work.workId, channelId: work.channelId, kind: "approval", title: "Publish", payload: "Draft" };
  const rich = control.openGate({ ...input, impact: "all users" });
  control.db.prepare("UPDATE gates SET details_json = NULL WHERE gate_id = ?").run(rich.gateId);
  const decision = { decision: "approved" as const, decidedBy: "11" };
  assert.throws(() => control.resolveGate({ gateId: rich.gateId, ...decision, expectedPayloadHash: rich.payloadHash }), /gate_payload_mismatch/);
  assert.equal(control.getGate(rich.gateId)?.status, "open");
  const legacy = control.openGate(input);
  assert.equal(legacy.details, null);
  assert.equal(control.resolveGate({ gateId: legacy.gateId, ...decision, expectedPayloadHash: legacy.payloadHash }).gate.status, "approved");
});

test("unsettled works include sleeping leases and exclude terminal works", context => {
  const { control } = store(context);
  const statuses = ["running", "blocked", "idle_warm", "hibernated", "done", "stopped", "handed_off", "failed"] as const;
  for (const status of statuses) {
    control.createWork({ workId: `w-${status}`, repo: "owner/repo", channelId: status, objective: "test" });
    if (status !== "running") control.transitionWork(`w-${status}`, status);
  }
  const warm: WorkRecord["status"] = "idle_warm";
  const hibernated: WorkRecord["status"] = "hibernated";
  assert.equal(control.getWork("w-idle_warm")?.status, warm);
  assert.equal(control.getWork("w-hibernated")?.status, hibernated);
  assert.deepEqual(control.listUnsettledWorks().map(work => work.workId).sort(), ["w-blocked", "w-hibernated", "w-idle_warm", "w-running"]);
  assert.deepEqual(control.listActiveWorks().map(work => work.workId).sort(), ["w-blocked", "w-running"]);
});

test("pi session identity is immutable once set", context => {
  const { control } = store(context);
  control.createWork({ workId: "w-session", repo: "owner/repo", channelId: "1", objective: "test" });
  assert.equal(control.updateWork("w-session", { piSessionId: "uuid-1" }).piSessionId, "uuid-1");
  assert.equal(control.updateWork("w-session", { piSessionId: "uuid-1" }).piSessionId, "uuid-1");
  assert.equal(control.transitionWork("w-session", "blocked", { piSessionId: "uuid-1" }).work.piSessionId, "uuid-1");
  for (const piSessionId of ["uuid-2", null]) {
    assert.throws(() => control.updateWork("w-session", { piSessionId }), /pi_session_id_immutable/);
    assert.throws(() => control.transitionWork("w-session", "running", { piSessionId }), /pi_session_id_immutable/);
  }
  assert.equal(control.getWork("w-session")?.piSessionId, "uuid-1");
  assert.equal(control.getWork("w-session")?.status, "blocked");
  control.createWork({ workId: "w-transition-session", repo: "owner/repo", channelId: "2", objective: "test" });
  assert.equal(control.transitionWork("w-transition-session", "running", { piSessionId: "uuid-1" }).work.piSessionId, "uuid-1");
});

/**
 * A populated database from the retired runtime: every v1 transaction table, the v2 work index and
 * effects, the pending-gate and Herdr handle tables, and the relay cursor all hold rows.
 */
function seedLegacy(path: string) {
  using db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  db.exec(`
    CREATE TABLE event_cursor (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), consumerId TEXT NOT NULL,
      persisted INTEGER NOT NULL DEFAULT 0, acknowledged INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, status TEXT NOT NULL) STRICT;
    CREATE TABLE transaction_leases (transactionId TEXT PRIMARY KEY REFERENCES transactions(transactionId), owner TEXT NOT NULL) STRICT;
    CREATE TABLE runner_cleanup_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, transactionId TEXT NOT NULL REFERENCES transactions(transactionId)) STRICT;
    CREATE TABLE transaction_sessions (launch_key TEXT PRIMARY KEY, transactionId TEXT NOT NULL REFERENCES transactions(transactionId)) STRICT;
    CREATE TABLE transaction_recovery_audit (transactionId TEXT NOT NULL REFERENCES transactions(transactionId), version INTEGER NOT NULL,
      PRIMARY KEY(transactionId, version)) STRICT;
    CREATE TABLE transaction_effects (key TEXT PRIMARY KEY, transactionId TEXT REFERENCES transactions(transactionId), kind TEXT NOT NULL) STRICT;
    CREATE TABLE approvals (approvalId TEXT PRIMARY KEY, transactionId TEXT NOT NULL REFERENCES transactions(transactionId), question TEXT NOT NULL) STRICT;
    CREATE UNIQUE INDEX approvals_worker_pending ON approvals(transactionId);
    CREATE TABLE approval_audit (approvalId TEXT NOT NULL REFERENCES approvals(approvalId), evidence TEXT NOT NULL,
      PRIMARY KEY(approvalId, evidence)) STRICT;
    CREATE TABLE native_action_events (delivery_id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE presentation_slots (slot_key TEXT PRIMARY KEY) STRICT;
    CREATE TABLE discord_message_mappings (key TEXT PRIMARY KEY) STRICT;
    CREATE TABLE discord_dialogue_turns (discord_message_id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE dialogue_turns (id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE dialogue_buckets (parent INTEGER NOT NULL REFERENCES dialogue_turns(id)) STRICT;
    CREATE TABLE active_ledger (id INTEGER PRIMARY KEY) STRICT;
    CREATE VIRTUAL TABLE bucket_entry_fts USING fts5(body);
    CREATE TRIGGER bucket_ledger_insert AFTER INSERT ON active_ledger BEGIN SELECT 1; END;
    CREATE TABLE worktree_bindings (work_id TEXT PRIMARY KEY, path TEXT NOT NULL) STRICT;
    CREATE TABLE v2_pending_gates (gate_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, entry TEXT) STRICT;
    CREATE TABLE herdr_pending_gates (gate_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, request_json TEXT) STRICT;
    CREATE TABLE herdr_work_handles (work_id TEXT PRIMARY KEY, address TEXT) STRICT;
    CREATE TABLE work_index (work_id TEXT PRIMARY KEY, repository TEXT NOT NULL, target TEXT, anchor_task_id TEXT NOT NULL,
      child_conversation_id TEXT NOT NULL, discord_scope_id TEXT NOT NULL, disposition TEXT CHECK (disposition IN ('handed_off', 'stopped'))) STRICT;
    CREATE TABLE effects (effect_id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES work_index(work_id), intent TEXT NOT NULL,
      canonical_payload_summary TEXT NOT NULL, approval_ref TEXT, remote_receipt TEXT, settlement TEXT NOT NULL CHECK (settlement IN ('open', 'receipt', 'unknown'))) STRICT;
    CREATE TABLE v2_work_index (work_id TEXT PRIMARY KEY, repository TEXT NOT NULL, target TEXT, discord_scope_id TEXT NOT NULL, disposition TEXT) STRICT;
    CREATE TABLE v2_effects (effect_id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES v2_work_index(work_id), intent TEXT NOT NULL,
      canonical_payload_summary TEXT NOT NULL, remote_receipt TEXT, settlement TEXT NOT NULL) STRICT;
    CREATE TABLE event_inbox (position INTEGER PRIMARY KEY, deliveryId TEXT NOT NULL) STRICT;
    INSERT INTO event_cursor VALUES (1, 'legacy-consumer', 7, 5);
    INSERT INTO transactions VALUES ('tx-1', 'running');
    INSERT INTO transaction_leases VALUES ('tx-1', 'worker');
    INSERT INTO runner_cleanup_queue (transactionId) VALUES ('tx-1');
    INSERT INTO transaction_sessions VALUES ('launch', 'tx-1');
    INSERT INTO transaction_recovery_audit VALUES ('tx-1', 1);
    INSERT INTO transaction_effects VALUES ('key', 'tx-1', 'discord-send');
    INSERT INTO approvals VALUES ('ap-1', 'tx-1', 'Ship it?');
    INSERT INTO approval_audit VALUES ('ap-1', 'evidence');
    INSERT INTO native_action_events VALUES ('delivery');
    INSERT INTO presentation_slots VALUES ('slot');
    INSERT INTO discord_message_mappings VALUES ('mapping');
    INSERT INTO discord_dialogue_turns VALUES ('turn');
    INSERT INTO dialogue_turns VALUES (1);
    INSERT INTO dialogue_buckets VALUES (1);
    INSERT INTO active_ledger VALUES (1);
    INSERT INTO bucket_entry_fts VALUES ('legacy searchable entry');
    INSERT INTO worktree_bindings VALUES ('w-1', '/tmp/w');
    INSERT INTO v2_pending_gates(gate_id, work_id) VALUES ('gate', 'w-1');
    INSERT INTO herdr_pending_gates(gate_id, work_id) VALUES ('gate', 'w-1');
    INSERT INTO herdr_work_handles VALUES ('w-1', 'tabc');
    INSERT INTO work_index VALUES ('w-stopped', 'owner/repo', 'issue#1 ${legacyObjectiveSecret} /Users/fixture/private.md', '1', 'conv', 'channel:100', 'stopped');
    INSERT INTO work_index VALUES ('w-open', 'owner/repo', 'issue#2', '2', 'conv', 'channel:100', NULL);
    INSERT INTO effects VALUES ('e-receipt', 'w-stopped', 'issue.create', '{}', NULL, 'https://github.com/owner/repo/issues/9', 'receipt');
    INSERT INTO effects VALUES ('e-unknown', 'w-open', 'discord-send', '{}', NULL, NULL, 'unknown');
    INSERT INTO effects VALUES ('e-open', 'w-open', 'discord-send', '{}', NULL, NULL, 'open');
    INSERT INTO v2_work_index VALUES ('w-v2', 'owner/v2', 'issue#3', '200', 'handed_off');
    INSERT INTO v2_effects VALUES ('e-v2', 'w-v2', 'issue.create', '{}', 'https://github.com/owner/v2/issues/3', 'receipt');
    INSERT INTO event_inbox VALUES (1, 'delivery-1');
  `);
  db.exec(`UPDATE effects SET approval_ref = 'gate' WHERE effect_id = 'e-receipt';
   ALTER TABLE v2_pending_gates ADD COLUMN task_id TEXT;
   ALTER TABLE herdr_pending_gates ADD COLUMN created_at INTEGER;`);
 db.prepare("UPDATE v2_pending_gates SET entry = ?").run(JSON.stringify({ summary: "Legacy ghp_onlySyntheticApproval0123 /Users/fixture/approval.txt" }));
 db.prepare("UPDATE herdr_pending_gates SET request_json = ?").run(JSON.stringify({ summary: "Herdr ghp_onlySyntheticApproval0123 /Users/fixture/approval.txt" }));
 // An effect whose work never existed can only be present when the legacy writer bypassed its own constraint.
  db.exec(`PRAGMA foreign_keys = OFF; INSERT INTO effects VALUES ('e-orphan', 'w-missing', 'discord-send', '{}', NULL, NULL, 'open'); PRAGMA foreign_keys = ON;`);
}

test("opening a populated legacy database twice is idempotent, violates no foreign keys and keeps cursors and v2 facts", context => {
  const root = mkdtempSync(join(tmpdir(), "control-store-legacy-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "events.sqlite3");
  seedLegacy(path);
  const seededTables = (new DatabaseSync(path).prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'").get() as { n: number }).n;

  for (let pass = 0; pass < 2; pass++) {
    const control = new ControlStore(root, { knownSecrets: () => [legacyObjectiveSecret] });
    try {
      const { db } = control;
      for (const table of ["transactions", "transaction_leases", "runner_cleanup_queue", "transaction_sessions", "transaction_recovery_audit",
        "transaction_effects", "approvals", "approval_audit", "approval_audit", "native_action_events", "presentation_slots", "discord_message_mappings",
        "discord_dialogue_turns", "dialogue_turns", "dialogue_buckets", "active_ledger", "bucket_entry_fts", "bucket_entry_fts_data", "worktree_bindings",
        "v2_pending_gates", "herdr_pending_gates", "herdr_work_handles", "work_index", "legacy_effects_retired", "v2_work_index", "v2_effects", "event_cursor"]) {
        assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(table), undefined, `${table} must be dropped (pass ${pass})`);
      }
      assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = 'bucket_ledger_insert'").get(), undefined);
      assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'approvals_worker_pending'").get(), undefined);
      // Tables outside the retired runtime survive untouched.
      assert.equal((db.prepare("SELECT count(*) AS n FROM event_inbox").get() as { n: number }).n, 1);
      assert.ok(db.prepare("PRAGMA table_info(effects)").all().some(({ name }) => name === "payload_hash"), "the core effects table replaces the legacy one");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
      assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
      assert.ok(Number(db.prepare("PRAGMA busy_timeout").get()?.timeout) >= 5000);

      const core = [
        "bucket_turns", "bucket_turns_fts", "bucket_turns_fts_config", "bucket_turns_fts_data",
        "bucket_turns_fts_docsize", "bucket_turns_fts_idx", "channel_buckets", "channel_threads", "effects",
        "event_cursors", "frictions", "gates", "handoff_events", "lease_audit_log", "runtime_meta", "work_steps", "works",
        "discord_deliveries", "github_agent_queue", "github_objects", "notification_digests", "object_links",
      ];
      assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
        .map(row => String(row.name)), ["event_inbox", ...core].sort());

      const cursor = control.getLatestCursor("legacy-consumer")!;
      assert.equal(cursor.deliveryId, "legacy:event_cursor");
      assert.equal(cursor.source, "relay");
      assert.deepEqual(JSON.parse(cursor.cursorValue), { persisted: 7, acknowledged: 5 });

      const works = new Map(control.listWorks().map(work => [work.workId, work]));
      assert.equal(works.size, 4, "three indexed works and one retired owner for orphan gates, on every pass");
      assert.equal(works.get("w-stopped")?.objective, "issue#1 [REDACTED] [LOCAL PATH]");
      assert.equal(db.prepare("SELECT objective FROM works WHERE work_id = 'w-stopped'").get()?.objective, "issue#1 [REDACTED] [LOCAL PATH]");
      assert.equal(works.get("w-stopped")?.status, "stopped");
      assert.equal(works.get("w-stopped")?.channelId, "100");
      assert.equal(works.get("w-open")?.status, "handed_off", "an unfinished legacy work is handed to a human instead of resumed");
      assert.equal(works.get("w-v2")?.status, "handed_off");
      assert.equal(works.get("w-v2")?.repo, "owner/v2");
      const archivedGates = db.prepare("SELECT gate_id, context_ref, status, redacted_payload FROM gates ORDER BY gate_id").all();
      assert.equal(archivedGates.length, 2);
      assert.deepEqual(archivedGates.map(row => row.status), ["superseded", "superseded"]);
      assert.deepEqual(archivedGates.map(row => row.context_ref), ["gate", "gate"]);
      assert.deepEqual(archivedGates.map(row => JSON.parse(String(row.redacted_payload)).origin).sort(), ["herdr_pending_gates", "v2_pending_gates"]);
      assert.doesNotMatch(JSON.stringify(archivedGates), /ghp_onlySyntheticApproval|approval\.txt/);
      assert.equal(control.listEffects("w-stopped").find(effect => effect.effectId === "e-receipt")?.approvalRef, archivedGates[0]?.context_ref);
      assert.deepEqual(control.listActiveWorks(), []);

      const effects = new Map(control.listEffects("w-open").map(effect => [effect.effectId, effect]));
      assert.equal(effects.size, 2);
      assert.equal(effects.get("e-unknown")?.status, "unknown");
      assert.equal(effects.get("e-open")?.status, "pending");
      assert.equal(control.listEffects("w-stopped")[0]?.status, "committed");
      assert.equal(JSON.parse(control.listEffects("w-stopped")[0]!.receiptJson!), "https://github.com/owner/repo/issues/9");
      assert.equal(control.listEffects("w-missing").length, 0, "an effect without its work is dropped with its table");
      assert.equal(control.listEffects("w-v2")[0]?.status, "committed");
      assert.deepEqual(control.listUnknownEffects().map(effect => effect.effectId), ["e-unknown"]);
      assert.deepEqual(control.listFrictions(), []);
      assert.equal(control.listOpenGates().length, 0);
      assert.equal(seededTables > 20, true);
    } finally {
      control.close();
    }
  }
  // The second pass must not have duplicated anything: reopen once more and count.
  const third = new ControlStore(root);
  try {
    assert.equal(third.listWorks().length, 4);
    assert.equal(third.listEffects("w-open").length, 2);
    assert.equal(third.getLatestCursor("legacy-consumer")?.deliveryId, "legacy:event_cursor");
  } finally { third.close(); }
});

test("a fresh state directory gets the core tables, FTS5 shadow tables and pragmas", context => {
  const { db } = store(context);
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => String(row.name));
  assert.deepEqual(tables, [
    "bucket_turns", "bucket_turns_fts", "bucket_turns_fts_config", "bucket_turns_fts_data",
    "bucket_turns_fts_docsize", "bucket_turns_fts_idx", "channel_buckets", "channel_threads", "discord_deliveries", "effects",
    "event_cursors", "frictions", "gates", "github_agent_queue", "github_objects", "handoff_events", "lease_audit_log",
    "notification_digests", "object_links", "runtime_meta", "work_steps", "works",
  ]);
  assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
});

test("terminal work states are irreversible and late transitions never regress to running", context => {
  const { control } = store(context);
  control.createWork({ workId: "w-1", repo: "owner/repo", channelId: "1", objective: "do the thing" });
  assert.deepEqual(control.listActiveWorks().map(work => work.workId), ["w-1"]);
  assert.equal(control.transitionWork("w-1", "blocked", { summary: "waiting" }).work.status, "blocked");
  assert.equal(control.transitionWork("w-1", "running").work.status, "running");
  assert.equal(control.transitionWork("w-1", "running").work.summary, "waiting", "a transition without a summary keeps the previous one");
  const done = control.transitionWork("w-1", "done", { summary: "all good" });
  assert.equal(done.changed, true);
  assert.ok(done.work.finishedAt);
  const late = control.transitionWork("w-1", "running");
  assert.equal(late.changed, false);
  assert.equal(late.work.status, "done");
  assert.equal(late.work.summary, "all good");
  assert.equal(control.transitionWork("w-1", "failed", { errorReason: "boom" }).work.errorReason, null);
  assert.deepEqual(control.listActiveWorks(), []);
  assert.throws(() => control.transitionWork("missing", "done"), /work_not_found/);
  assert.throws(() => control.createWork({ workId: "bad/id", repo: "o/r", channelId: "1", objective: "x" }), /invalid_work_id/);
  assert.throws(() => control.createWork({ workId: "w-1", repo: "o/r", channelId: "1", objective: "x" }), /UNIQUE/);
  const updated = control.updateWork("w-1", { herdrAddress: "tabc", worktreePath: "/tmp/w", receiptPath: "/tmp/r.json" });
  assert.equal(updated.herdrAddress, "tabc");
  assert.equal(updated.status, "done", "field updates never change status");
  assert.throws(() => control.updateWork("missing", { herdrAddress: "tabc" }), /work_not_found/);
});

test("openGate redacts before persisting, hashes the redacted form and resolveGate is replay-safe", context => {
  const { control, db } = store(context);
  control.createWork({ workId: "w-1", repo: "owner/repo", channelId: "1", objective: "ship" });
  const gate = control.openGate({
    workId: "w-1", channelId: "1", kind: "approval", title: "Deploy with " + secret,
    payload: { note: `Bearer abc.def and ${secret}`, path: "/Users/nantas/x" }, contextRef: "issue#7", ttlSeconds: 60,
  });
  assert.equal(gate.title, "Deploy with [REDACTED]");
  const stored = JSON.parse(gate.redactedPayload);
  assert.equal(stored.note, "[REDACTED] and [REDACTED]");
  assert.equal(stored.path, "[LOCAL PATH]");
  assert.equal(gate.payloadHash, sha256(canonicalJson({ kind: "approval", title: gate.title, payload: stored })));
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM gates").all()).includes(secret));
  assert.ok(gate.expiresAt);

  assert.throws(() => control.resolveGate({ gateId: gate.gateId, decision: "approved", decidedBy: "1", expectedPayloadHash: "0".repeat(64) }),
    /gate_payload_mismatch/);
  const resolved = control.resolveGate({ gateId: gate.gateId, decision: "approved", decidedBy: "1", note: `ok ${secret}`, expectedPayloadHash: gate.payloadHash });
  assert.equal(resolved.replay, false);
  assert.equal(resolved.gate.decisionNote, "ok [REDACTED]");
  assert.equal(control.resolveGate({ gateId: gate.gateId, decision: "approved", decidedBy: "1" }).replay, true);
  assert.throws(() => control.resolveGate({ gateId: gate.gateId, decision: "rejected", decidedBy: "1" }), /gate_not_open/);
  assert.throws(() => control.resolveGate({ gateId: "g_missing", decision: "approved", decidedBy: "1" }), /gate_not_found/);
  assert.deepEqual(control.listOpenGates(), []);

  let clock = Date.parse("2026-01-01T00:00:00Z");
  const expiring = new ControlStore(join(tmpdir(), "control-store-expiry-" + process.pid), { now: () => clock });
  context.after(() => expiring.close());
  expiring.createWork({ workId: "w-2", repo: "o/r", channelId: "1", objective: "x" });
  const timed = expiring.openGate({ workId: "w-2", channelId: "1", kind: "decision", title: "Choose", payload: "a or b", ttlSeconds: 1 });
  assert.equal(expiring.listOpenGates().length, 1);
  clock += 2_000;
  assert.throws(() => expiring.resolveGate({ gateId: timed.gateId, decision: "approved", decidedBy: "1" }), /gate_expired/);
  assert.equal(expiring.getGate(timed.gateId)?.status, "expired");
  assert.throws(() => expiring.openGate({ workId: "w-2", channelId: "1", kind: "decision", title: "  ", payload: "" }), /gate_title_required/);
  const kept = expiring.openGate({ workId: "w-2", channelId: "1", kind: "decision", title: "Keep", payload: "text" });
  expiring.updateGateMessage(kept.gateId, "msg-1");
  assert.equal(expiring.getGate(kept.gateId)?.messageId, "msg-1");
  assert.equal(expiring.supersedeOpenGates("w-2"), 1);
  const retired = expiring.getGate(kept.gateId)!;
  assert.equal(retired.status, "superseded");
  assert.deepEqual(expiring.updateGateMessage(kept.gateId, "msg-2"), { ...retired, messageId: "msg-2" });
  assert.throws(() => expiring.updateGateMessage("missing-gate", "msg-3"), /gate_not_found/);
});

test("relay cursor lookup prefers its authoritative row over newer legacy and GitHub rows", context => {
  const { control } = store(context);
  const record = (deliveryId: string, cursorValue: string) => control.recordEventCursor({ consumerId: "github-events", deliveryId, source: "fixture", eventType: "fixture", cursorValue });
  record("legacy:event_cursor", "legacy");
  assert.equal(control.getRelayCursor("github-events")?.cursorValue, "legacy");
  record("relay:cursor", "relay");
  record("legacy:event_cursor", "new legacy");
  record("github:latest", "unrelated");
  assert.equal(control.getRelayCursor("github-events")?.cursorValue, "relay");
  assert.equal(control.getRelayCursor("missing"), undefined);
});

test("effects, cursors, frictions and runtime meta round-trip with redaction", context => {
  const { control } = store(context);
  control.createWork({ workId: "w-1", repo: "owner/repo", channelId: "1", objective: "x" });
  const effect = control.recordEffect({ effectId: "e-1", workId: "w-1", kind: "herdr_work_start", payload: { cwd: "/Users/nantas/w" } });
  assert.equal(effect.status, "pending");
  assert.equal(effect.payloadHash, sha256(canonicalJson({ cwd: "[LOCAL PATH]" })));
  control.markEffectUnknown("e-1", `timeout ${secret}`);
  assert.equal(control.listUnknownEffects()[0]?.lastError, "timeout [REDACTED]");
  control.commitEffect("e-1", { address: "tabc" });
  assert.deepEqual(control.listUnknownEffects(), []);
  assert.equal(JSON.parse(control.listEffects("w-1")[0]!.receiptJson!).address, "tabc");
  assert.throws(() => control.commitEffect("missing", {}), /effect_not_found/);
  control.failEffect("e-1", "boom");
  control.reconcileEffect("e-1", "receipt");

  control.recordEventCursor({ consumerId: "relay", deliveryId: "d-1", source: "relay", eventType: "webhook", repo: "owner/repo", cursorValue: "10" });
  control.recordEventCursor({ consumerId: "relay", deliveryId: "d-2", source: "relay", eventType: "webhook", repo: "owner/repo", cursorValue: "9" });
  control.recordEventCursor({ consumerId: "relay", deliveryId: "d-1", source: "relay", eventType: "webhook", repo: "owner/repo", cursorValue: "12" });
  assert.equal(control.getLatestCursor("relay")?.cursorValue, "12");
  assert.equal(control.getLatestCursor("relay", "other/repo"), undefined);
  assert.equal(control.getLatestCursor("nobody"), undefined);

  const friction = control.recordFriction({ kind: "herdr_dead", workId: "w-1", repo: "owner/repo", summary: `died ${secret}`,
    details: { address: "tabc", path: "/Users/nantas/x" } });
  assert.equal(friction.summary, "died [REDACTED]");
  assert.deepEqual(JSON.parse(friction.detailsJson!), { address: "tabc", path: "[LOCAL PATH]" });
  control.recordFriction({ kind: "relay_stalled", summary: "slow" });
  assert.equal(control.listFrictions().length, 2);
  assert.equal(control.listFrictions({ kind: "herdr_dead" }).length, 1);
  assert.equal(control.listFrictions({ workId: "w-1" }).length, 1);
  assert.throws(() => control.recordFriction({ kind: "bogus" as never, summary: "x" }), /invalid_friction_kind/);

  control.setRuntimeMeta("launch:w-1", { sendState: "sent", key: secret });
  assert.deepEqual(control.getRuntimeMeta("launch:w-1"), { sendState: "sent", key: "[REDACTED]" });
  assert.equal(control.getRuntimeMeta("missing"), undefined);
});

test("WorkLock serializes callers per work and keeps different works independent", async () => {
  const lock = new WorkLock();
  const events: string[] = [];
  const first = lock.withWorkLock("a", async () => { events.push("a1-start"); await new Promise(resolve => setTimeout(resolve, 20)); events.push("a1-end"); });
  const second = lock.withWorkLock("a", async () => { events.push("a2-start"); });
  const other = lock.withWorkLock("b", async () => { events.push("b-start"); });
  await Promise.all([first, second, other]);
  assert.deepEqual(events, ["a1-start", "b-start", "a1-end", "a2-start"]);
  await assert.rejects(lock.withWorkLock("a", async () => { throw new Error("boom"); }), /boom/);
  assert.equal(await lock.withWorkLock("a", async () => "recovered"), "recovered");
});


test("the canonical gate payload hash binds custom option order and redacted labels", context => {
  const { control } = store(context);
  const work = control.createWork({ workId: "custom-gate", repo: "fixture/project", channelId: "900", objective: "Review" });
  const input = { workId: work.workId, channelId: work.channelId, kind: "approval", title: "Approve release", payload: "Same payload" };
  const first = control.openGate({ ...input, options: ["Ship", "Hold"] });
  assert.deepEqual(first.options, ["Ship", "Hold"]);
  const swapped = control.openGate({ ...input, options: ["Hold", "Ship"] });
  assert.notEqual(first.payloadHash, swapped.payloadHash);
  const approve = control.openGate({ ...input, options: [{ label: "Plan B", decision: "approved" }] });
  const reject = control.openGate({ ...input, options: [{ label: "Plan B", decision: "rejected" }] });
  assert.notEqual(approve.payloadHash, reject.payloadHash);
  assert.throws(() => control.resolveGate({ gateId: swapped.gateId, expectedPayloadHash: first.payloadHash, decidedBy: "1", decision: "approved" }), /gate_payload_mismatch/);
  assert.equal(control.getGate(swapped.gateId)?.status, "open");
});


test("opening a previous thin ledger redacts stored opaque objectives without altering lifecycle timestamps", context => {
  const { control, stateDir } = store(context);
  const work = control.createWork({ workId: "previous-thin", repo: "fixture/project", channelId: "900", objective: "Fixture" });
  control.db.prepare("UPDATE works SET objective = ? WHERE work_id = ?").run(`Legacy ${legacyObjectiveSecret}`, work.workId);
  control.clearRuntimeMeta("objective_redaction_v1");
  control.close();
  for (let pass = 0; pass < 2; pass++) {
    const reopened = new ControlStore(stateDir, { knownSecrets: () => [legacyObjectiveSecret] });
    try {
      assert.deepEqual(reopened.getWork(work.workId), { ...work, objective: "Legacy [REDACTED]" });
      assert.deepEqual(reopened.db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { reopened.close(); }
  }
});

test("three-way idempotent upgrade: blank, pre-v2 fixture, and populated pre-#132 v2 DB opened twice with zero FK violations", context => {
  // 1. Blank DB opened twice
  const blankDir = mkdtempSync(join(tmpdir(), "control-store-blank-"));
  context.after(() => rmSync(blankDir, { recursive: true, force: true }));
  for (let pass = 0; pass < 2; pass++) {
    const c = new ControlStore(blankDir);
    try {
      assert.deepEqual(c.db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { c.close(); }
  }

  // 2. Populated fixtures/pre-v2-events.sql DB opened twice
  const preV2Dir = mkdtempSync(join(tmpdir(), "control-store-prev2-"));
  context.after(() => rmSync(preV2Dir, { recursive: true, force: true }));
  populatePreV2Events(join(preV2Dir, "events.sqlite3"));
  for (let pass = 0; pass < 2; pass++) {
    const c = new ControlStore(preV2Dir);
    try {
      assert.deepEqual(c.db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.ok(c.getRelayCursor("fixture"));
    } finally { c.close(); }
  }

  // 3. Populated pre-#132 v2 DB with active works, gates, effects, event_cursors, and frictions opened twice
  const v2Dir = mkdtempSync(join(tmpdir(), "control-store-v2-"));
  context.after(() => rmSync(v2Dir, { recursive: true, force: true }));
  {
    using db = new DatabaseSync(join(v2Dir, "events.sqlite3"), { enableForeignKeyConstraints: true });
    db.exec(`
      CREATE TABLE works (
        work_id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_id TEXT,
        requester_id TEXT,
        objective TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'blocked', 'done', 'stopped', 'handed_off', 'failed')),
        herdr_address TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        task_path TEXT,
        receipt_path TEXT,
        session_path TEXT,
        summary TEXT,
        error_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      ) STRICT;
      CREATE TABLE gates (
        gate_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL REFERENCES works(work_id),
        channel_id TEXT NOT NULL,
        message_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        redacted_payload TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        context_ref TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'approved', 'rejected', 'expired', 'superseded')),
        decided_by TEXT,
        decision_note TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        options_json TEXT,
        decision_option TEXT
      ) STRICT;
      CREATE TABLE effects (
        effect_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL REFERENCES works(work_id),
        kind TEXT NOT NULL,
        target_ref TEXT,
        payload_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'unknown', 'failed', 'reconciled')),
        receipt_json TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        approval_ref TEXT
      ) STRICT;
      CREATE TABLE event_cursors (
        consumer_id TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        source TEXT NOT NULL,
        event_type TEXT NOT NULL,
        repo TEXT,
        cursor_value TEXT NOT NULL,
        received_at TEXT NOT NULL,
        PRIMARY KEY (consumer_id, delivery_id)
      ) STRICT;
      CREATE TABLE frictions (
        friction_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('manual_correction', 'forced_handoff', 'work_timeout', 'herdr_dead', 'gate_rejected',
          'unknown_effect', 'watchdog_alert', 'relay_stalled')),
        work_id TEXT REFERENCES works(work_id),
        repo TEXT,
        summary TEXT NOT NULL,
        details_json TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE runtime_meta (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO works VALUES ('w-legacy-v2', 'owner/repo', '100', NULL, 'u1', 'Keep v2 work', 'running', 't1', '/tmp/wt', 'feat/x',
        NULL, NULL, NULL, NULL, NULL, '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z', NULL);
      INSERT INTO gates VALUES ('g-v2', 'w-legacy-v2', '100', 'm1', 'approval', 'Ship', '{}', 'hash1', NULL, 'open',
        NULL, NULL, NULL, '2026-12-10T00:00:00.000Z', NULL, NULL, NULL);
      INSERT INTO effects VALUES ('e-v2', 'w-legacy-v2', 'github_comment', 'issue#1', 'hash2', 'committed', '{"ok":true}', NULL,
        '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z', 'g-v2');
      INSERT INTO event_cursors VALUES ('github-events', 'relay:cursor', 'relay', 'webhook', 'owner/repo', '42', '2026-12-10T00:00:00.000Z');
      INSERT INTO frictions VALUES ('f-v2', 'watchdog_alert', 'w-legacy-v2', 'owner/repo', 'Slow step', NULL, '2026-12-10T00:00:00.000Z');
    `);
  }

  for (let pass = 0; pass < 2; pass++) {
    const c = new ControlStore(v2Dir);
    try {
      assert.deepEqual(c.db.prepare("PRAGMA foreign_key_check").all(), []);
      const work = c.getWork("w-legacy-v2")!;
      assert.equal(work.objective, "Keep v2 work");
      assert.equal(work.piSessionId, null);
      assert.equal(work.currentStepSeq, 0);
      assert.equal(work.consumedStepSeq, 0);
      assert.equal(work.lastProjectedTurnSeq, 0);
      assert.equal(work.idleSinceAt, null);
      assert.equal(work.hibernatedAt, null);
      assert.equal(c.getGate("g-v2")?.status, "open");
      assert.equal(c.listEffects("w-legacy-v2").length, 1);
      assert.equal(c.getRelayCursor("github-events")?.cursorValue, "42");
      assert.equal(c.listFrictions({ workId: "w-legacy-v2" }).length, 1);
      // Verify FK constraints still point to `works` (inserting a gate for nonexistent work fails).
      assert.throws(() => c.openGate({ workId: "nonexistent", channelId: "100", kind: "approval", title: "Bad", payload: "x" }), /FOREIGN KEY/);
    } finally { c.close(); }
  }
});

test("computeBucketDate 04:00 cutoff, ensureActiveBucket rollover, redaction, and one-active-bucket constraint", context => {
  // 03:59 -> previous calendar day; 04:00 -> current calendar day; 04:01 -> current calendar day
  assert.equal(computeBucketDate(Date.parse("2026-12-11T03:59:59+08:00"), 4, "Asia/Shanghai"), "2026-12-10");
  assert.equal(computeBucketDate(Date.parse("2026-12-11T04:00:00+08:00"), 4, "Asia/Shanghai"), "2026-12-11");
  assert.equal(computeBucketDate(Date.parse("2026-12-11T04:01:00+08:00"), 4, "Asia/Shanghai"), "2026-12-11");
  // Year boundary at 03:59
  assert.equal(computeBucketDate(Date.parse("2026-01-01T03:59:00+08:00"), 4, "Asia/Shanghai"), "2025-12-31");
  // Explicit US timezone
  assert.equal(computeBucketDate(Date.parse("2026-07-15T03:30:00-07:00"), 4, "America/Los_Angeles"), "2026-07-14");
  assert.equal(computeBucketDate(Date.parse("2026-07-15T04:00:00-07:00"), 4, "America/Los_Angeles"), "2026-07-15");

  const { control, db } = store(context);
  const first = control.ensureActiveBucket({ channelId: "ch-1", repo: "Owner/Repo-A", bucketDate: "2026-12-10" });
  assert.equal(first.rolledOver, false);
  assert.equal(first.bucket.bucketId, "bkt_ch-1_2026-12-10");
  assert.equal(first.bucket.repo, "owner/repo-a");
  assert.equal(first.bucket.status, "active");

  // Same date returns existing unchanged
  const sameDay = control.ensureActiveBucket({ channelId: "ch-1", repo: "Owner/Repo-A", bucketDate: "2026-12-10" });
  assert.equal(sameDay.rolledOver, false);
  assert.equal(sameDay.bucket.bucketId, first.bucket.bucketId);

  // DB partial unique index rejects a second active bucket in the same channel
  assert.throws(() => {
    db.prepare(`INSERT INTO channel_buckets (bucket_id, channel_id, repo, bucket_date, status, opened_at)
      VALUES ('bkt_ch-1_dup', 'ch-1', 'owner/repo-a', '2026-12-10', 'active', '2026-12-10T05:00:00.000Z')`).run();
  }, /UNIQUE/);

  // Record turns and check last_turn_seq + redaction
  const t1 = control.recordBucketTurn({
    bucketId: first.bucket.bucketId,
    channelId: "ch-1",
    repo: "Owner/Repo-A",
    discordMessageId: "msg-1",
    actorId: "u-1",
    prompt: `Check token ${secret} at /Users/nantas/secret`,
    reply: `Ack ${secret}`,
  });
  assert.equal(t1.promptRedacted, "Check token [REDACTED] at [LOCAL PATH]");
  assert.equal(t1.replyRedacted, "Ack [REDACTED]");
  assert.equal(control.getBucket(first.bucket.bucketId)?.lastTurnSeq, t1.turnSeq);
  assert.equal(control.listBucketTurnsAfter(first.bucket.bucketId, 0).length, 1);
  assert.equal(control.listBucketTurnsAfter(first.bucket.bucketId, t1.turnSeq).length, 0);

  // Rollover to next day atomically closes old bucket with redacted summaries
  const rollover = control.ensureActiveBucket({
    channelId: "ch-1",
    repo: "Owner/Repo-A",
    bucketDate: "2026-12-11",
    closingSummaryBuilder: () => ({
      closingSummary: `Closed with ${secret} at /Users/nantas/repo`,
      carryoverSummary: `Carryover ${secret}`,
    }),
  });
  assert.equal(rollover.rolledOver, true);
  assert.equal(rollover.closedBucket?.status, "closed");
  assert.equal(rollover.closedBucket?.closingSummary, "Closed with [REDACTED] at [LOCAL PATH]");
  assert.equal(rollover.bucket.prevBucketId, first.bucket.bucketId);
  assert.equal(rollover.bucket.carryoverSummary, "Carryover [REDACTED]");
  assert.equal(rollover.bucket.status, "active");
});

test("same-day rebinding archives each tenant and isolates bucket lineage", context => {
  const { control, db } = store(context);
  const channelId = "ch-rebind";
  const bucketDate = "2026-12-11";
  const repoA = "owner/repo-a";
  const first = control.ensureActiveBucket({ channelId, repo: repoA, bucketDate }).bucket;
  let previous = first;
  for (const [repo, suffix, date] of [
    [null, "_r2", bucketDate],
    ["owner/repo-b", "_r3", "2026-12-10"],
    [repoA, "_r4", bucketDate],
  ] as const) {
    const summary = `Closed ${previous.bucketId}`;
    const result = control.ensureActiveBucket({ channelId, repo, bucketDate: date,
      closingSummaryBuilder: bucket => ({ closingSummary: `Closed ${bucket.bucketId}`, carryoverSummary: "Tenant-only handoff" }),
    });
    assert.equal(result.rolledOver, true);
    assert.equal(result.closedBucket?.bucketId, previous.bucketId);
    assert.equal(result.closedBucket?.status, "closed");
    assert.equal(result.closedBucket?.closingSummary, summary);
    assert.ok(result.closedBucket?.closedAt);
    assert.equal(result.bucket.bucketId, `${first.bucketId}${suffix}`);
    assert.equal(result.bucket.bucketDate, bucketDate);
    assert.equal(result.bucket.repo, repo);
    assert.equal(result.bucket.prevBucketId, null);
    assert.equal(result.bucket.carryoverSummary, null);
    assert.deepEqual(control.listChannelBuckets({ channelId, status: "active" }), [result.bucket]);
    previous = result.bucket;
  }
  assert.throws(() => db.prepare(`INSERT INTO channel_buckets (bucket_id, channel_id, repo, bucket_date, status, opened_at)
    VALUES (?, ?, ?, ?, 'active', '2026-12-11T05:00:00.000Z')`).run("duplicate", channelId, repoA, bucketDate), /UNIQUE/);

  const next = control.ensureActiveBucket({ channelId, repo: repoA, bucketDate: "2026-12-12",
    closingSummaryBuilder: () => "Same-tenant handoff" }).bucket;
  assert.equal(next.prevBucketId, previous.bucketId);
  assert.equal(next.carryoverSummary, "Same-tenant handoff");

  db.prepare("UPDATE channel_buckets SET status = 'closed' WHERE bucket_id = ?").run(next.bucketId);
  const ops = control.ensureActiveBucket({ channelId, repo: null, bucketDate: "2026-12-12" }).bucket;
  assert.equal(ops.bucketId, `${next.bucketId}_r2`);
  assert.equal(ops.prevBucketId, `${first.bucketId}_r2`);
});

test("bucket list breaks equal timestamps by insertion order across double-digit revisions", context => {
  const root = mkdtempSync(join(tmpdir(), "control-store-bucket-order-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const control = new ControlStore(root, { now: () => Date.parse("2026-06-03T05:00:00Z") });
  context.after(() => control.close());
  const channelId = "ch-many-rebinds";
  const bucketDate = "2026-06-03";
  for (let index = 0; index < 10; index++) {
    control.ensureActiveBucket({ channelId, bucketDate, repo: index % 2 ? null : "fixture/repo" });
  }
  assert.deepEqual(control.listChannelBuckets({ channelId, limit: 2 }).map(bucket => bucket.bucketId),
    [`bkt_${channelId}_${bucketDate}_r10`, `bkt_${channelId}_${bucketDate}_r9`]);
});

test("channel lease lookup helpers cross buckets and prioritize unsettled branches", context => {
  const { control } = store(context);
  const first = control.ensureActiveBucket({ channelId: "c", repo: "owner/repo", bucketDate: "2026-01-01" }).bucket;
  const one = control.recordBucketTurn({ bucketId: first.bucketId, channelId: "c", repo: "owner/repo", discordMessageId: "m1", actorId: "u", prompt: "one" });
  const next = control.ensureActiveBucket({ channelId: "c", repo: "owner/repo", bucketDate: "2026-01-02" }).bucket;
  const two = control.recordBucketTurn({ bucketId: next.bucketId, channelId: "c", repo: "owner/repo", discordMessageId: "m2", actorId: "u", prompt: "two" });
  assert.deepEqual(control.getBucketTurnByMessage("c", "m1"), one);
  assert.equal(control.getBucketTurnByMessage("other", "m1"), undefined);
  assert.deepEqual(control.listChannelTurnsAfter("c").map(t => t.turnSeq), [one.turnSeq, two.turnSeq]);
  assert.deepEqual(control.listChannelTurnsAfter("c", one.turnSeq, 1), [two]);
  assert.equal(control.getLatestHandoffSeq("c"), 0);
  const event = control.appendHandoffEvent({ channelId: "c", kind: "lease_closed", payload: {} });
  control.appendHandoffEvent({ channelId: "other", kind: "lease_closed", payload: {} });
  assert.equal(control.getLatestHandoffSeq("c"), event.handoffSeq);
  for (const id of ["w-old", "w-live"]) {
    control.createWork({ workId: id, repo: "owner/repo", channelId: "c", objective: id });
    control.updateWork(id, { branchName: "feat/test" });
  }
  control.transitionWork("w-old", "done");
  assert.deepEqual(control.findWorksByBranch("Owner/Repo", "feat/test").map(w => w.workId), ["w-live", "w-old"]);
  assert.deepEqual(control.findWorksByBranch("owner/repo", "feat/other"), []);
  assert.equal(control.findWorksByBranch("owner/repo", "feat/test", 1).length, 1);
});

test("FTS5 multi-channel same-repo search, cross-repo/ops zero-leakage, injection escaping, and trigger sync", context => {
  const { control } = store(context);
  const bAMain = control.ensureActiveBucket({ channelId: "ch-a-main", repo: "owner/repo-a", bucketDate: "2026-12-11" }).bucket;
  const bACombat = control.ensureActiveBucket({ channelId: "ch-a-combat", repo: "owner/repo-a", bucketDate: "2026-12-11" }).bucket;
  const bBMain = control.ensureActiveBucket({ channelId: "ch-b-main", repo: "owner/repo-b", bucketDate: "2026-12-11" }).bucket;
  const bOps = control.ensureActiveBucket({ channelId: "ch-ops", repo: null, bucketDate: "2026-12-11" }).bucket;

  control.recordBucketTurn({ bucketId: bAMain.bucketId, channelId: "ch-a-main", repo: "owner/repo-a", discordMessageId: "m1", actorId: "u1", prompt: "Fix shader pipeline alpha" });
  control.recordBucketTurn({ bucketId: bACombat.bucketId, channelId: "ch-a-combat", repo: "owner/repo-a", discordMessageId: "m2", actorId: "u1", prompt: "Combat shader hitstop tuning" });
  control.recordBucketTurn({ bucketId: bBMain.bucketId, channelId: "ch-b-main", repo: "owner/repo-b", discordMessageId: "m3", actorId: "u1", prompt: "RepoB shader unrelated" });
  control.recordBucketTurn({ bucketId: bOps.bucketId, channelId: "ch-ops", repo: null, discordMessageId: "m4", actorId: "u1", prompt: "Ops shader deploy check" });

  // Channel scope returns only that channel
  const chOnly = control.searchBucketHistory({ channelId: "ch-a-main", repo: "owner/repo-a", scope: "channel", query: "shader" });
  assert.deepEqual(chOnly.map(m => m.discordMessageId), ["m1"]);

  // Repo scope returns both #repo-a-main and #repo-a-combat, zero from #repo-b-main or #ops
  const repoA = control.searchBucketHistory({ channelId: "ch-a-main", repo: "Owner/Repo-A", scope: "repo", query: "shader" });
  assert.deepEqual(repoA.map(m => m.discordMessageId).sort(), ["m1", "m2"]);

  // Ops channel (repo: null) with scope: "repo" returns [] cleanly and never leaks repo turns
  assert.deepEqual(control.searchBucketHistory({ channelId: "ch-ops", repo: null, scope: "repo", query: "shader" }), []);
  assert.deepEqual(control.searchBucketHistory({ channelId: "ch-ops", repo: null, scope: "repo" }), []);

  // FTS5 special characters / injection strings do not throw
  assert.equal(escapeFts5Query('foo:bar "baz" OR *'), '"foo:bar" """baz""" "OR" "*"');
  assert.doesNotThrow(() => control.searchBucketHistory({ channelId: "ch-a-main", repo: "owner/repo-a", scope: "repo", query: 'foo:bar "baz" OR *' }));
  assert.doesNotThrow(() => control.searchBucketHistory({ channelId: "ch-a-main", repo: "owner/repo-a", scope: "repo", query: "NEAR(shader, hitstop) ^NOT" }));

  // UPDATE trigger sync: update reply on m1 and search for new reply keyword
  control.updateBucketTurnReply({ channelId: "ch-a-main", discordMessageId: "m1", reply: `Resolved unicorn_token ${secret}` });
  const afterUpdate = control.searchBucketHistory({ channelId: "ch-a-main", repo: "owner/repo-a", scope: "channel", query: "unicorn_token" });
  assert.equal(afterUpdate.length, 1);
  assert.equal(afterUpdate[0]?.replyRedacted, "Resolved unicorn_token [REDACTED]");

  // DELETE trigger sync: delete m2 and verify FTS no longer matches "hitstop"
  control.db.prepare("DELETE FROM bucket_turns WHERE discord_message_id = 'm2'").run();
  const afterDelete = control.searchBucketHistory({ channelId: "ch-a-combat", repo: "owner/repo-a", scope: "repo", query: "hitstop" });
  assert.deepEqual(afterDelete, []);
});

test("bucket search fills remaining slots with mixed CJK and ASCII substring matches after FTS5", context => {
  const { control } = store(context);
  const scope = { channelId: "ch-topic", repo: "owner/repo-a", scope: "channel" as const };
  const { bucketId } = control.ensureActiveBucket({ ...scope, bucketDate: "2026-12-11" }).bucket;
  for (const [discordMessageId, prompt] of [
    ["mixed-old", "旧标签V135_ALPHA_READONLY"], ["ranked", "V135_ALPHA_READONLY"], ["mixed", "验证标签V135_ALPHA_READONLY"],
  ] as const) {
    control.recordBucketTurn({ ...scope, bucketId, discordMessageId, actorId: "u1", prompt });
  }
  const input = { ...scope, query: " v135_alpha_readonly " };
  assert.deepEqual(control.searchBucketHistory({ ...input, limit: 1 }).map(m => m.discordMessageId), ["ranked"]);
  assert.deepEqual(control.searchBucketHistory({ ...input, limit: 3 }).map(m => m.discordMessageId), ["ranked", "mixed", "mixed-old"]);
  assert.deepEqual(control.searchBucketHistory({ ...scope, query: "V135_ALPHA_READONLY\u0000unmatched" }), []);
});

test("bucket substring search isolates Chinese prompt and reply matches by repo, channel and date", context => {
  const { control } = store(context);
  const date = "2026-12-11";
  const repo = "owner/repo-a";
  for (const [discordMessageId, channelId, turnRepo, bucketDate] of [
    ["old", "ch-a-main", repo, "2026-12-10"], ["prompt", "ch-a-main", repo, date],
    ["reply", "ch-a-topic", repo, date], ["other-repo", "ch-b-main", "owner/repo-b", date], ["ops", "ch-ops", null, date],
  ] as const) {
    const { bucketId } = control.ensureActiveBucket({ channelId, repo: turnRepo, bucketDate }).bucket;
    control.recordBucketTurn({ bucketId, channelId, repo: turnRepo, discordMessageId, actorId: "u1",
      prompt: discordMessageId === "reply" ? "未匹配内容" : "请查验分桶历史检索结果" });
    if (discordMessageId === "reply") control.updateBucketTurnReply({ channelId, discordMessageId, reply: "已经整理分桶历史检索报告" });
  }
  const input = { channelId: "ch-a-main", repo, bucketDate: date, query: "历史检索" };
  assert.deepEqual(control.searchBucketHistory({ ...input, scope: "channel" }).map(m => m.discordMessageId), ["prompt"]);
  assert.deepEqual(control.searchBucketHistory({ ...input, scope: "repo" }).map(m => m.discordMessageId), ["reply", "prompt"]);
});

for (const currentRepo of ["demo/a", null]) {
  test(`channel bucket search applies its repo boundary before the limit (${currentRepo ?? "ops"})`, context => {
    const { control } = store(context);
    const channelId = "rebound";
    for (const [repo, bucketDate, discordMessageId, prompt] of [
      ["demo/b", "2026-12-10", "old", "历史检索 旧仓独有词"],
      [currentRepo, "2026-12-11", "current", "同仓历史检索记录"],
    ] as const) {
      const { bucketId } = control.ensureActiveBucket({ channelId, repo, bucketDate }).bucket;
      control.recordBucketTurn({ bucketId, channelId, repo, discordMessageId, actorId: "u1", prompt });
    }
    const input = { channelId, repo: currentRepo?.toUpperCase() ?? null, scope: "channel" as const, limit: 1 };
    assert.deepEqual(control.searchBucketHistory({ ...input, query: "历史检索" }).map(m => m.discordMessageId), ["current"]);
    assert.deepEqual(control.searchBucketHistory({ ...input, query: "同仓" }).map(m => m.discordMessageId), ["current"]);
    assert.deepEqual(control.searchBucketHistory({ ...input, query: "仓独有" }), []);
    assert.deepEqual(control.searchBucketHistory({ ...input, limit: 2 }).map(m => m.discordMessageId), ["current"]);
  });
}

test("bucket substring lookup folds ASCII even with case-sensitive LIKE enabled", context => {
  const { control } = store(context);
  const scope = { channelId: "ch-topic", repo: "demo/a", scope: "channel" as const };
  const { bucketId } = control.ensureActiveBucket({ ...scope, bucketDate: "2026-12-11" }).bucket;
  control.recordBucketTurn({ ...scope, bucketId, discordMessageId: "mixed", actorId: "u1", prompt: "验证标签V135_ALPHA_READONLY" });
  control.db.exec("PRAGMA case_sensitive_like = ON");
  assert.deepEqual(control.searchBucketHistory({ ...scope, query: "V135_ALPHA_READONLY" }).map(m => m.discordMessageId), ["mixed"]);
});

test("bucket substring search matches percent, underscore and backslash literally", async context => {
  const { control } = store(context);
  const scope = { channelId: "ch-a-main", repo: "owner/repo-a", scope: "channel" as const };
  const { bucketId } = control.ensureActiveBucket({ ...scope, bucketDate: "2026-12-11" }).bucket;
  for (const [discordMessageId, prompt] of [["percent", "比例50%"], ["underscore", "字段甲_乙"],
    ["backslash", "路径甲\\乙"], ["decoy", "普通文本甲乙"]] as const) {
    control.recordBucketTurn({ ...scope, bucketId, discordMessageId, actorId: "u1", prompt });
  }
  for (const [query, id] of [["%", "percent"], ["_", "underscore"], ["\\", "backslash"]] as const) {
    await context.test(id, () => {
      assert.deepEqual(control.searchBucketHistory({ ...scope, query }).map(m => m.discordMessageId), [id]);
    });
  }
});

test("sleepable stepped lease lifecycle, single unsettled lease guard, immutable work_steps, and monotonic handoff_events", context => {
  let clock = Date.parse("2026-12-11T05:00:00.000Z");
  const root = mkdtempSync(join(tmpdir(), "control-store-lease-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const control = new ControlStore(root, { now: () => clock, knownSecrets: () => [secret] });
  context.after(() => control.close());

  // Create coding lease with pi_session_id
  const lease = control.createChannelLease({
    workId: "w-lease-1",
    repo: "owner/repo",
    channelId: "ch-lease",
    objective: "Implement feature",
    piSessionId: "pi-sess-abc",
  });
  assert.equal(lease.status, "running");
  assert.equal(lease.piSessionId, "pi-sess-abc");
  assert.equal(control.findUnsettledChannelLease("ch-lease")?.workId, "w-lease-1");

  // Second coding lease in same channel is rejected
  assert.throws(() => control.createChannelLease({
    workId: "w-lease-2",
    repo: "owner/repo",
    channelId: "ch-lease",
    objective: "Conflicting lease",
  }), /channel_lease_already_exists:w-lease-1/);

  // Manual deploy-* work does NOT block and is excluded by findUnsettledChannelLease
  const deployWork = control.createWork({ workId: "deploy-123", repo: "owner/repo", channelId: "ch-lease", objective: "Deploy" });
  assert.equal(deployWork.workId, "deploy-123");
  assert.equal(control.findUnsettledChannelLease("ch-lease")?.workId, "w-lease-1");

  // Step 1: create -> sent -> settle (immutable)
  const step1 = control.createWorkStep({
    workId: "w-lease-1",
    intent: `Run step 1 with ${secret}`,
    contextPath: "/tmp/ctx-1.md",
    receiptPath: "/tmp/rec-1.json",
  });
  assert.equal(step1.stepSeq, 1);
  assert.equal(step1.intentRedacted, "Run step 1 with [REDACTED]");
  assert.equal(step1.deliveryState, "pending");
  assert.equal(control.getWork("w-lease-1")?.currentStepSeq, 1);

  assert.equal(control.markWorkStepSent("w-lease-1", 1).deliveryState, "sent");

  clock += 10_000;
  const firstSettle = control.settleWorkStep({
    workId: "w-lease-1",
    stepSeq: 1,
    outcomeStatus: "completed",
    summary: `Step 1 ok ${secret}`,
    artifacts: { commit: "abc123", path: "/Users/nantas/out.txt" },
  });
  assert.equal(firstSettle.settled, true);
  assert.equal(firstSettle.step.deliveryState, "settled");
  assert.equal(firstSettle.step.outcomeStatus, "completed");
  assert.equal(firstSettle.step.summaryRedacted, "Step 1 ok [REDACTED]");
  assert.deepEqual(JSON.parse(firstSettle.step.artifactsJson!), { commit: "abc123", path: "[LOCAL PATH]" });
  assert.equal(control.getWork("w-lease-1")?.consumedStepSeq, 1);

  // Second settle attempt does NOT overwrite frozen snapshot
  clock += 10_000;
  const secondSettle = control.settleWorkStep({
    workId: "w-lease-1",
    stepSeq: 1,
    outcomeStatus: "failed",
    summary: "Should not overwrite",
    artifacts: { commit: "evil" },
  });
  assert.equal(secondSettle.settled, false);
  assert.deepEqual(secondSettle.step, firstSettle.step);

  // Sleepable transitions: running -> idle_warm -> hibernated -> running -> done
  clock += 5_000;
  const warm = control.transitionWork("w-lease-1", "idle_warm").work;
  assert.equal(warm.status, "idle_warm");
  assert.ok(warm.idleSinceAt);
  assert.equal(warm.piSessionId, "pi-sess-abc");
  assert.equal(control.findUnsettledChannelLease("ch-lease")?.workId, "w-lease-1");

  clock += 60_000;
  const hibernated = control.transitionWork("w-lease-1", "hibernated").work;
  assert.equal(hibernated.status, "hibernated");
  assert.ok(hibernated.hibernatedAt);
  assert.equal(hibernated.piSessionId, "pi-sess-abc");
  assert.equal(control.findUnsettledChannelLease("ch-lease")?.workId, "w-lease-1");

  clock += 5_000;
  const resumed = control.transitionWork("w-lease-1", "running").work;
  assert.equal(resumed.status, "running");
  assert.equal(resumed.idleSinceAt, null);
  assert.equal(resumed.hibernatedAt, null);
  assert.equal(resumed.piSessionId, "pi-sess-abc");

  const finished = control.transitionWork("w-lease-1", "done", { summary: `All done ${secret}` }).work;
  assert.equal(finished.status, "done");
  assert.equal(finished.summary, "All done [REDACTED]");
  assert.equal(control.findUnsettledChannelLease("ch-lease"), undefined);

  // Now a new coding lease can be created in ch-lease
  const lease2 = control.createChannelLease({
    workId: "w-lease-2",
    repo: "owner/repo",
    channelId: "ch-lease",
    objective: "Next lease",
  });
  assert.equal(lease2.workId, "w-lease-2");

  // Monotonic handoff_events with redaction and channel isolation
  const h1 = control.appendHandoffEvent({
    channelId: "ch-lease",
    repo: "Owner/Repo",
    workId: "w-lease-1",
    stepSeq: 1,
    kind: "step_completed",
    payload: { summary: `Done ${secret}`, path: "/Users/nantas/x" },
  });
  const hOther = control.appendHandoffEvent({
    channelId: "ch-other",
    repo: "owner/repo",
    kind: "late_github_event",
    payload: "PR merged",
  });
  const h2 = control.appendHandoffEvent({
    channelId: "ch-lease",
    repo: "owner/repo",
    workId: "w-lease-1",
    kind: "lease_closed",
    payload: "Closed",
  });
  assert.ok(h1.handoffSeq < hOther.handoffSeq && hOther.handoffSeq < h2.handoffSeq);
  assert.deepEqual(JSON.parse(h1.payloadRedacted), { summary: "Done [REDACTED]", path: "[LOCAL PATH]" });
  assert.deepEqual(control.listHandoffEventsAfter("ch-lease", 0).map(e => e.handoffSeq), [h1.handoffSeq, h2.handoffSeq]);
  assert.deepEqual(control.listHandoffEventsAfter("ch-lease", h1.handoffSeq).map(e => e.handoffSeq), [h2.handoffSeq]);
});

test("rework regressions: atomic terminal guard, tenant check, monotonic rollover, carryover default, contiguous steps, hibernated_at replay, NUL sanitize, FK rollback", context => {
  // 1. Atomic terminal guard: concurrent second connection committing done cannot be overwritten by hibernated
  let clock = Date.parse("2026-12-11T05:00:00.000Z");
  const root = mkdtempSync(join(tmpdir(), "control-store-rework-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const c1 = new ControlStore(root, { now: () => clock, knownSecrets: () => [secret] });
  context.after(() => c1.close());
  const c2 = new ControlStore(root, { now: () => clock, knownSecrets: () => [secret] });
  context.after(() => c2.close());

  c1.createChannelLease({ workId: "w-race", repo: "owner/repo", channelId: "ch-race", objective: "Race test", piSessionId: "pi-race" });
  const done = c2.transitionWork("w-race", "done", { summary: "Finished on c2" });
  assert.equal(done.changed, true);
  const lateHibernate = c1.transitionWork("w-race", "hibernated");
  assert.equal(lateHibernate.changed, false);
  assert.equal(lateHibernate.work.status, "done");
  assert.equal(c1.getWork("w-race")?.status, "done");

  // 2. Preserve hibernated_at on replay, clear on wake
  c1.createChannelLease({ workId: "w-hib-replay", repo: "owner/repo", channelId: "ch-hib", objective: "Hib replay" });
  const hFirst = c1.transitionWork("w-hib-replay", "hibernated").work;
  const firstHibAt = hFirst.hibernatedAt;
  assert.ok(firstHibAt);
  clock += 30_000;
  const hReplay = c1.transitionWork("w-hib-replay", "hibernated").work;
  assert.equal(hReplay.hibernatedAt, firstHibAt);
  const hWoke = c1.transitionWork("w-hib-replay", "running").work;
  assert.equal(hWoke.hibernatedAt, null);

  // 3. Tenant validation in recordBucketTurn
  const bA = c1.ensureActiveBucket({ channelId: "ch-a", repo: "owner/repo-a", bucketDate: "2026-01-03" }).bucket;
  assert.throws(() => c1.recordBucketTurn({
    bucketId: bA.bucketId, channelId: "ch-a", repo: "owner/repo-b", discordMessageId: "m-bad-repo", actorId: "u1", prompt: "leak",
  }), /bucket_tenant_mismatch/);
  assert.throws(() => c1.recordBucketTurn({
    bucketId: bA.bucketId, channelId: "ch-other", repo: "owner/repo-a", discordMessageId: "m-bad-ch", actorId: "u1", prompt: "leak",
  }), /bucket_tenant_mismatch/);
  assert.throws(() => c1.recordBucketTurn({
    bucketId: "bkt_missing", channelId: "ch-a", repo: "owner/repo-a", discordMessageId: "m-missing", actorId: "u1", prompt: "leak",
  }), /bucket_not_found/);
  assert.deepEqual(c1.searchBucketHistory({ channelId: "ch-a", repo: "owner/repo-b", scope: "repo", query: "leak" }), []);

  // 4. Monotonic date rollover & carryover inheritance in ensureActiveBucket
  assert.throws(() => c1.ensureActiveBucket({ channelId: "ch-a", repo: "owner/repo-a", bucketDate: "bad-date" }), /invalid_bucket_date/);
  assert.throws(() => c1.ensureActiveBucket({ channelId: "ch-a", repo: "owner/repo-a", bucketDate: "2026-13-99" }), /invalid_bucket_date/);
  assert.throws(() => c1.ensureActiveBucket({ channelId: "ch-a", repo: "owner/repo-a", bucketDate: "2026-02-30" }), /invalid_bucket_date/);
  const skewed = c1.ensureActiveBucket({ channelId: "ch-a", repo: "owner/repo-a", bucketDate: "2026-01-02" });
  assert.equal(skewed.rolledOver, false);
  assert.equal(skewed.bucket.bucketDate, "2026-01-03");
  const sameAfterSkew = c1.ensureActiveBucket({ channelId: "ch-a", repo: "owner/repo-a", bucketDate: "2026-01-03" });
  assert.equal(sameAfterSkew.rolledOver, false);
  assert.equal(sameAfterSkew.bucket.bucketId, bA.bucketId);

  // carryoverSummary undefined defaults to redacted closingSummary; explicit null stays null
  const rDefault = c1.ensureActiveBucket({
    channelId: "ch-a",
    repo: "owner/repo-a",
    bucketDate: "2026-01-04",
    closingSummaryBuilder: () => ({ closingSummary: `Default carry ${secret}` }),
  });
  assert.equal(rDefault.rolledOver, true);
  assert.equal(rDefault.closedBucket?.closingSummary, "Default carry [REDACTED]");
  assert.equal(rDefault.bucket.carryoverSummary, "Default carry [REDACTED]");

  const rExplicitNull = c1.ensureActiveBucket({
    channelId: "ch-a",
    repo: "owner/repo-a",
    bucketDate: "2026-01-05",
    closingSummaryBuilder: () => ({ closingSummary: "Closed cleanly", carryoverSummary: null }),
  });
  assert.equal(rExplicitNull.rolledOver, true);
  assert.equal(rExplicitNull.closedBucket?.closingSummary, "Closed cleanly");
  assert.equal(rExplicitNull.bucket.carryoverSummary, null);

  // 5. Contiguous consumed_step_seq in settleWorkStep (including deliveryState: "failed")
  c1.createChannelLease({ workId: "w-steps", repo: "owner/repo", channelId: "ch-steps", objective: "Step order" });
  c1.createWorkStep({ workId: "w-steps", stepSeq: 1, intent: "Step 1", contextPath: "/tmp/c1", receiptPath: "/tmp/r1" });
  c1.createWorkStep({ workId: "w-steps", stepSeq: 2, intent: "Step 2", contextPath: "/tmp/c2", receiptPath: "/tmp/r2" });
  c1.settleWorkStep({ workId: "w-steps", stepSeq: 2, outcomeStatus: "completed", summary: "S2 done" });
  assert.equal(c1.getWork("w-steps")?.consumedStepSeq, 0);
  c1.settleWorkStep({ workId: "w-steps", stepSeq: 1, outcomeStatus: "completed", summary: "S1 done" });
  assert.equal(c1.getWork("w-steps")?.consumedStepSeq, 2);

  c1.createChannelLease({ workId: "w-steps-fail", repo: "owner/repo", channelId: "ch-steps-fail", objective: "Step order fail" });
  c1.createWorkStep({ workId: "w-steps-fail", stepSeq: 1, intent: "Step 1", contextPath: "/tmp/c1", receiptPath: "/tmp/r1" });
  c1.createWorkStep({ workId: "w-steps-fail", stepSeq: 2, intent: "Step 2", contextPath: "/tmp/c2", receiptPath: "/tmp/r2" });
  c1.settleWorkStep({ workId: "w-steps-fail", stepSeq: 2, outcomeStatus: "completed", summary: "S2 ok" });
  assert.equal(c1.getWork("w-steps-fail")?.consumedStepSeq, 0);
  const failedS1 = c1.settleWorkStep({ workId: "w-steps-fail", stepSeq: 1, outcomeStatus: "failed", deliveryState: "failed", summary: "S1 failed" });
  assert.equal(failedS1.settled, true);
  assert.ok(failedS1.step.settledAt !== null);
  assert.equal(c1.getWork("w-steps-fail")?.consumedStepSeq, 2);
  const replayFailedS1 = c1.settleWorkStep({ workId: "w-steps-fail", stepSeq: 1, outcomeStatus: "completed", summary: "Overwrite" });
  assert.equal(replayFailedS1.settled, false);
  assert.equal(replayFailedS1.step.outcomeStatus, "failed");

  // 6. NUL & control char sanitization in escapeFts5Query
  assert.equal(escapeFts5Query("a\u0000b\u0007c"), '"a" "b" "c"');
  assert.doesNotThrow(() => c1.searchBucketHistory({ channelId: "ch-a", repo: "owner/repo-a", scope: "channel", query: "a\u0000b" }));

  // 7. upgradeWorksTableIfNeeded rolls back on invalid FK row before commit
  const badFkDir = mkdtempSync(join(tmpdir(), "control-store-badfk-"));
  context.after(() => rmSync(badFkDir, { recursive: true, force: true }));
  {
    using rawDb = new DatabaseSync(join(badFkDir, "events.sqlite3"));
    rawDb.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE works (
        work_id TEXT PRIMARY KEY, repo TEXT NOT NULL, channel_id TEXT NOT NULL, thread_id TEXT, requester_id TEXT,
        objective TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('running', 'blocked', 'done', 'stopped', 'handed_off', 'failed')),
        herdr_address TEXT, worktree_path TEXT, branch_name TEXT, task_path TEXT, receipt_path TEXT, session_path TEXT,
        summary TEXT, error_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT
      ) STRICT;
      CREATE TABLE gates (
        gate_id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES works(work_id), channel_id TEXT NOT NULL, message_id TEXT,
        kind TEXT NOT NULL, title TEXT NOT NULL, redacted_payload TEXT NOT NULL, payload_hash TEXT NOT NULL, context_ref TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'approved', 'rejected', 'expired', 'superseded')),
        decided_by TEXT, decision_note TEXT, expires_at TEXT, created_at TEXT NOT NULL, decided_at TEXT,
        options_json TEXT, decision_option TEXT
      ) STRICT;
      INSERT INTO works VALUES ('w-ok', 'o/r', '1', NULL, NULL, 'ok', 'running', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL);
      INSERT INTO gates VALUES ('g-orphan', 'w-missing', '1', NULL, 'approval', 'Orphan', '{}', 'h', NULL, 'open', NULL, NULL, NULL, '2026-01-01T00:00:00Z', NULL, NULL, NULL);
    `);
  }
  assert.throws(() => new ControlStore(badFkDir), /foreign_key_check_failed/);
  // Verify rollback left the original pre-#132 works table intact (not half-migrated)
  {
    using verifyDb = new DatabaseSync(join(badFkDir, "events.sqlite3"));
    const cols = new Set(verifyDb.prepare("PRAGMA table_info(works)").all().map(r => String(r.name)));
    assert.equal(cols.has("pi_session_id"), false);
  }
});
