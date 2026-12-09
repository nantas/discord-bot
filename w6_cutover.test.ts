import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DurableStore } from "./durable_store.ts";
import { EventStore, resetRetiredRuntime, retiredRuntimeTables, retiredRuntimeWrite } from "./event_store.ts";
import { populatePreV2Events } from "./fixtures/pre-v2-events.ts";
import { parseWorkflowConfigV2 } from "./native_config.ts";

// Historical table names from the pre-cutover EventStore, DurableStore and bucket ledger.
const legacyTables = [
  "event_subscriptions", "event_deliveries", "event_routes", "bucket_entry_outbox", "event_reviews",
  "transaction_review_sessions", "transaction_review_claims", "transaction_capabilities", "callback_receipts",
  "issue_origin_links", "phase_handoffs", "handoff_presentations", "active_ledger", "ledger_revision",
  "hourly_buckets", "bucket_channel_reminders", "dialogue_buckets", "dialogue_turns", "dialogue_threads", "bucket_entry_fts",
];
const callbackReceiptInsert = "INSERT INTO event_callback_receipts VALUES ('fixture', 'request', '{}', '{}')";

test("F5 drops the retired ledger and dispatch tables while preserving durable work and receipts on every reopen", t => {
  const root = mkdtempSync(join(tmpdir(), "w6-reset-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const eventsPath = join(root, "events.sqlite3");
  const piPath = join(root, "agent.sqlite3");
  using pi = new DatabaseSync(piPath);
  pi.exec("CREATE TABLE durable_schema(version INTEGER); INSERT INTO durable_schema VALUES (3);");
  const piBytes = readFileSync(piPath);
  const first = new EventStore(eventsPath, "w6-fixture");
  try {
    const store = new DurableStore(first);
    store.registerWorkIndex({ workId: "existing-work", repository: "fixture/repo", target: "issue#1", anchorTaskId: "1",
      childConversationId: "2", discordScopeId: "channel:3", disposition: "handed_off" });
    store.beginWorkEffect({ effectId: "existing-effect", workId: "existing-work", intent: "issue.create", canonicalPayloadSummary: "A synthetic draft" });
    store.markWorkEffectUnknown("existing-effect");
    store.recordWorkEffectReceipt("existing-effect", "https://github.com/fixture/repo/issues/2");
    first.db.exec(`INSERT INTO transactions (transactionId, requestId, envelope, repository, repository_id, object_kind, object_number, observed, phase, status, version, role, sessionId, generation, workspace, piSession, replayAfter, summary, nextProbe, updated_at)
      VALUES ('old-tx', 'old-request', '{}', 'fixture/repo', 1, 'issue', 1, '{}', 'dispatch', 'queued', 1, 'execution', 'old-session', 1, '/fixture', 'old-pi', 0, 'legacy', 0, 0);`);
    first.db.exec("CREATE TABLE v2_pending_gates(gate_id TEXT PRIMARY KEY); INSERT INTO v2_pending_gates VALUES ('kept-gate');");
    for (const name of legacyTables) first.db.exec(`CREATE TABLE "${name}" (value TEXT); INSERT INTO "${name}" VALUES ('retired');`);
    first.db.exec(`CREATE TABLE event_callback_receipts (
      transactionId TEXT NOT NULL, requestId TEXT NOT NULL, payload TEXT NOT NULL, receipt TEXT NOT NULL,
      PRIMARY KEY(transactionId, requestId)
    ) STRICT;
    ${callbackReceiptInsert};
    CREATE TRIGGER bucket_ledger_insert AFTER INSERT ON bucket_entry_outbox BEGIN SELECT 1; END;
    CREATE TRIGGER bucket_ledger_update AFTER UPDATE ON bucket_entry_outbox BEGIN SELECT 1; END;
    CREATE TRIGGER bucket_ledger_delete AFTER DELETE ON bucket_entry_outbox BEGIN SELECT 1; END;`);
  } finally { first.close(); }
  for (let pass = 0; pass < 2; pass++) {
    const events = new EventStore(eventsPath, "w6-fixture");
    try {
      const store = new DurableStore(events);
      for (const name of [...legacyTables, "event_callback_receipts", "bucket_ledger_insert", "bucket_ledger_update", "bucket_ledger_delete"]) {
        assert.equal(events.db.prepare("SELECT name FROM sqlite_schema WHERE name = ?").get(name), undefined, name);
        assert.throws(() => retiredRuntimeWrite(name), { message: "legacy_runtime_retired", status: 410 });
      }
      for (const name of legacyTables) assert.throws(() => events.db.exec(`INSERT INTO "${name}" VALUES ('new legacy write')`), /no such table/);
      assert.throws(() => events.db.exec(callbackReceiptInsert), /no such table: event_callback_receipts/);
      assert.equal(events.db.prepare("SELECT count(*) AS count FROM transactions").get()?.count, 0);
      assert.equal(store.getWorkIndex("existing-work")?.disposition, "handed_off");
      assert.equal(store.listWorkEffects("existing-work")[0]?.remoteReceipt, "https://github.com/fixture/repo/issues/2");
      assert.equal(events.db.prepare("SELECT gate_id FROM v2_pending_gates").get()?.gate_id, "kept-gate");
    } finally { events.close(); }
  }
  assert.deepEqual(readFileSync(piPath), piBytes);
});


test("F5 upgrades every populated table from the frozen pre-v2 database and preserves v2 facts on both opens", t => {
  const root = mkdtempSync(join(tmpdir(), "w6-fk-reset-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "events.sqlite3");
  populatePreV2Events(path);

  // Copy committed v2 facts into the legacy file without opening it through the upgrade path yet.
  const v2Path = join(root, "v2.sqlite3");
  const v2 = new EventStore(v2Path, "fixture");
  const before = new Map();
  try {
    const store = new DurableStore(v2);
    store.registerWorkIndex({ workId: "work", repository: "fixture/repo", target: "issue#1", anchorTaskId: "1",
      childConversationId: "2", discordScopeId: "channel:3", disposition: "handed_off" });
    store.beginWorkEffect({ effectId: "effect", workId: "work", intent: "issue.create", canonicalPayloadSummary: "fixture" });
    store.markWorkEffectUnknown("effect");
    store.recordWorkEffectReceipt("effect", "receipt");
    using legacy = new DatabaseSync(path);
    legacy.prepare("ATTACH DATABASE ? AS v2").run(v2Path);
    for (const table of ["work_index", "effects"]) {
      const ddl = v2.db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(table)?.sql;
      assert.ok(typeof ddl === "string", `Missing v2 schema for ${table}`);
      legacy.exec(ddl);
      legacy.exec(`INSERT INTO main.${table} SELECT * FROM v2.${table}`);
      before.set(table, v2.db.prepare(`SELECT * FROM ${table}`).all());
    }
  } finally { v2.close(); }

  for (let pass = 0; pass < 2; pass++) {
    const events = new EventStore(path, "fixture");
    try {
      new DurableStore(events);
      assert.equal(events.db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
      assert.deepEqual(events.db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.deepEqual(events.db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'bucket_entry_fts*'").all(), []);
      for (const name of retiredRuntimeTables) assert.equal(events.db.prepare("SELECT name FROM sqlite_schema WHERE name = ?").get(name), undefined, name);
      for (const name of ["transactions", "approvals", "approval_audit", "transaction_sessions", "transaction_leases", "runner_cleanup_queue", "worktree_cleanup_queue", "transaction_recovery_audit", "transaction_effects"]) {
        assert.equal(events.db.prepare(`SELECT count(*) AS count FROM "${name}"`).get()?.count, 0, name);
      }
      for (const [table, rows] of before) assert.deepEqual(events.db.prepare(`SELECT * FROM ${table}`).all(), rows, table);
      assert.equal(events.cursor().persisted, 7);
      assert.equal(events.cursor().acknowledged, 5);
    } finally { events.close(); }
  }
});

test("F5 drops a populated foreign key child earlier than its parent even when retirement order is reversed", () => {
  using db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  db.exec(`
    CREATE TABLE dialogue_turns (id INTEGER PRIMARY KEY);
    CREATE TABLE dialogue_buckets (parent INTEGER NOT NULL REFERENCES dialogue_turns(id));
    INSERT INTO dialogue_turns VALUES (1);
    INSERT INTO dialogue_buckets VALUES (1);
  `);
  assert.ok(retiredRuntimeTables.indexOf("dialogue_turns") < retiredRuntimeTables.indexOf("dialogue_buckets"));
  assert.deepEqual(resetRetiredRuntime(db), ["dialogue_buckets", "dialogue_turns"]);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("the public dwbonk workflow accepts only the v2 route and service identity contract", () => {
  const file = new URL("./config/workflows/dwbonk-design.json", import.meta.url);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const workflow = parseWorkflowConfigV2(JSON.stringify(raw));
  assert.equal(workflow.routing.issue?.ready, "agent");
  for (const retired of ["botProtocolPath", "entrySkill", "issue", "actions"]) {
    assert.throws(() => parseWorkflowConfigV2(JSON.stringify({ ...raw, [retired]: {} })), /未知的配置字段/);
  }
});


test("the standard model entry points and prompts do not expose retired dispatch and HTTP callback fields", () => {
  for (const path of ["discord_bot.ts", "discord_dialogue.ts", "project_agent.ts", "project_prompts.ts", "semantic_tool_host.ts",
    "durable_runner_child.ts", "prompts/dialogue.md", "prompts/durable-dispatch.md"]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.doesNotMatch(source, /DURABLE_CALLBACK_[A-Z_]+|\bdispatch_repo_task\b|\bsearch_ledger_history\b|\bbotProtocolPath\b/, path);
  }
});
