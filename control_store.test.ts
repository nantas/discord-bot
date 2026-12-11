import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { ControlStore, WorkLock, canonicalJson, retiredTables, sha256 } from "./control_store.ts";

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

      const core = ["works", "gates", "effects", "event_cursors", "frictions", "runtime_meta"];
      assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
        .map(row => String(row.name)), ["event_cursors", "event_inbox", ...core.filter(name => name !== "event_cursors")].sort());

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

test("a fresh state directory gets exactly the six core tables and pragmas", context => {
  const { db } = store(context);
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => String(row.name));
  assert.deepEqual(tables, ["effects", "event_cursors", "frictions", "gates", "runtime_meta", "works"]);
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
