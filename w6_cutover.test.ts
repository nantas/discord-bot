import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DurableStore } from "./durable_store.ts";
import { EventStore, retiredRuntimeTables, retiredRuntimeWrite } from "./event_store.ts";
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


// Exact CREATE TABLE definitions from 47d3e0058e8d:durable_store.ts.
test("F5 resets populated pre-v2 foreign keys while preserving v2 facts", t => {
  const root = mkdtempSync(join(tmpdir(), "w6-fk-reset-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "events.sqlite3");
  const initial = new EventStore(path, "cutover");
  const store = new DurableStore(initial);
  store.registerWorkIndex({ workId: "work", repository: "fixture/repo", target: "issue#1", anchorTaskId: "1",
    childConversationId: "2", discordScopeId: "channel:3", disposition: "handed_off" });
  store.beginWorkEffect({ effectId: "effect", workId: "work", intent: "issue.create", canonicalPayloadSummary: "fixture" });
  store.markWorkEffectUnknown("effect");
  store.recordWorkEffectReceipt("effect", "receipt");
  const workBefore = initial.db.prepare("SELECT * FROM work_index").all();
  const effectsBefore = initial.db.prepare("SELECT * FROM effects").all();
  initial.db.exec(`
CREATE TABLE IF NOT EXISTS transaction_review_sessions (
        transactionId TEXT PRIMARY KEY REFERENCES transactions(transactionId), generation INTEGER NOT NULL,
        sessionId TEXT NOT NULL, terminal TEXT, pr_number INTEGER NOT NULL
      ) STRICT;
CREATE TABLE IF NOT EXISTS transaction_review_claims (
        reviewKey TEXT PRIMARY KEY, transactionId TEXT NOT NULL, sessionId TEXT NOT NULL, generation INTEGER NOT NULL
      ) STRICT;
CREATE TABLE IF NOT EXISTS transaction_capabilities (
        transactionId TEXT NOT NULL REFERENCES transactions(transactionId), generation INTEGER NOT NULL,
        role TEXT NOT NULL, sessionId TEXT NOT NULL, digest BLOB NOT NULL, scopes TEXT NOT NULL,
        PRIMARY KEY(transactionId, generation, role, sessionId)
      ) STRICT;
CREATE TABLE IF NOT EXISTS callback_receipts (
        transactionId TEXT NOT NULL REFERENCES transactions(transactionId), requestId TEXT NOT NULL,
        digest TEXT NOT NULL, role TEXT NOT NULL, sessionId TEXT NOT NULL, generation INTEGER NOT NULL,
        receipt TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(transactionId, requestId)
      ) STRICT;
CREATE TABLE IF NOT EXISTS issue_origin_links (
        approval_id TEXT PRIMARY KEY NOT NULL REFERENCES approvals(approvalId),
        origin_tx_id TEXT NOT NULL REFERENCES transactions(transactionId),
        target_repository TEXT NOT NULL, issue_number INTEGER NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE IF NOT EXISTS phase_handoffs (
        handoffKey TEXT PRIMARY KEY, transactionId TEXT NOT NULL REFERENCES transactions(transactionId),
        generation INTEGER NOT NULL, version INTEGER NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL,
        handoff TEXT NOT NULL, created_at INTEGER NOT NULL, presented_at INTEGER
      ) STRICT;
CREATE TABLE IF NOT EXISTS handoff_presentations (
        cache_key TEXT PRIMARY KEY, body TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE IF NOT EXISTS active_ledger (
        transactionId TEXT PRIMARY KEY REFERENCES transactions(transactionId), phase TEXT NOT NULL,
        status TEXT NOT NULL, waiting_reason TEXT, summary TEXT NOT NULL, session_binding TEXT NOT NULL,
        version INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE IF NOT EXISTS ledger_revision (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), version INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS hourly_buckets (
        hour TEXT PRIMARY KEY, conversation_id INTEGER, ledger_version INTEGER NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
CREATE TABLE IF NOT EXISTS bucket_channel_reminders (
        channel_id TEXT NOT NULL, window_start TEXT NOT NULL, scope TEXT NOT NULL, fingerprint TEXT NOT NULL, body TEXT,
        attempted_at INTEGER, message_id TEXT, PRIMARY KEY (channel_id, window_start)
      ) STRICT;
CREATE TABLE IF NOT EXISTS dialogue_buckets (
        guild_id TEXT NOT NULL, parent_channel_id TEXT NOT NULL, scope_hash TEXT NOT NULL, utc_hour TEXT NOT NULL,
        conversation_id INTEGER, allowed_repos_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (guild_id, parent_channel_id, scope_hash, utc_hour), UNIQUE (conversation_id)
      ) STRICT;
CREATE TABLE IF NOT EXISTS dialogue_turns (
        discord_message_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, parent_channel_id TEXT NOT NULL,
        actual_channel_id TEXT NOT NULL, scope_hash TEXT NOT NULL, utc_hour TEXT NOT NULL,
        conversation_id INTEGER, request_id TEXT NOT NULL UNIQUE, submission_id INTEGER, author_id TEXT NOT NULL,
        inbound_text TEXT NOT NULL, reference_message_id TEXT, status TEXT NOT NULL CHECK(status IN ('queued','outbox','done','withheld')),
        reply_segments_json TEXT NOT NULL DEFAULT '[]', sent_message_ids_json TEXT NOT NULL DEFAULT '[]',
        attempted_segments INTEGER NOT NULL DEFAULT 0, github_calls INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        FOREIGN KEY (guild_id, parent_channel_id, scope_hash, utc_hour)
          REFERENCES dialogue_buckets(guild_id, parent_channel_id, scope_hash, utc_hour)
      ) STRICT;
CREATE TABLE IF NOT EXISTS dialogue_threads (
        thread_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, parent_channel_id TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
    INSERT INTO transactions (transactionId, requestId, envelope, repository, repository_id, object_kind, object_number, observed, phase, status, version, role, sessionId, generation, workspace, piSession, replayAfter, summary, nextProbe, updated_at)
      VALUES ('tx', 'request', '{}', 'fixture/repo', 1, 'issue', 1, '{}', 'dispatch', 'queued', 1, 'execution', 'session', 1, '/fixture', 'pi', 0, 'legacy', 0, 0);
    INSERT INTO approvals (approvalId, transactionId, generation, version, scope, question, approverGroup, fingerprint, requestedAt) VALUES ('approval', 'tx', 1, 1, 'scope', 'question', 'group', 'fingerprint', 0);
    INSERT INTO approval_audit (approvalId, evidence, reply, outcome, created_at) VALUES ('approval', 'evidence', 'reply', 'outcome', 0);
    INSERT INTO issue_origin_links VALUES ('approval', 'tx', 'fixture/repo', 1, 0);
    INSERT INTO phase_handoffs VALUES ('handoff', 'tx', 1, 1, 'phase', 'status', '{}', 0, NULL);
    INSERT INTO active_ledger VALUES ('tx', 'phase', 'status', NULL, 'summary', 'binding', 1, 0);
    INSERT INTO callback_receipts VALUES ('tx', 'request', 'digest', 'role', 'session', 1, '{}', 0);
    INSERT INTO transaction_capabilities VALUES ('tx', 1, 'role', 'session', X'01', '{}');
    INSERT INTO transaction_review_sessions VALUES ('tx', 1, 'session', NULL, 1);
    INSERT INTO transaction_review_claims VALUES ('review', 'tx', 'session', 1);
    INSERT INTO transaction_sessions (launch_key, transactionId, generation, role, sessionId, started_at) VALUES ('launch', 'tx', 1, 'role', 'session', 0);
    INSERT INTO transaction_leases (transactionId, owner, generation, lease_until, heartbeat_at) VALUES ('tx', 'owner', 1, 0, 0);
    INSERT INTO runner_cleanup_queue (terminal, workspace, transactionId, generation, role, mode, reason, next_attempt_at, created_at) VALUES ('terminal', '/fixture', 'tx', 1, 'primary', 'close', 'reason', 0, 0);
    INSERT INTO worktree_cleanup_queue (transactionId, workspace, reason, next_attempt_at, created_at, updated_at) VALUES ('tx', '/fixture', 'reason', 0, 0, 0);
    INSERT INTO transaction_recovery_audit VALUES ('tx', 1, 1, '{}', '{}', 0);
    INSERT INTO transaction_effects (key, transactionId, kind, target, receipt, created_at) VALUES ('legacy-effect', 'tx', 'kind', 'target', NULL, 0);
    INSERT INTO dialogue_buckets VALUES ('guild', 'channel', 'scope', 'hour', NULL, '[]', 0, 0);
    INSERT INTO dialogue_turns (discord_message_id, guild_id, parent_channel_id, actual_channel_id, scope_hash, utc_hour, request_id, author_id, inbound_text, status, created_at, updated_at) VALUES ('message', 'guild', 'channel', 'channel', 'scope', 'hour', 'turn-request', 'author', 'hello', 'queued', 0, 0);
    CREATE TABLE bucket_entry_outbox (id INTEGER PRIMARY KEY);
    INSERT INTO bucket_entry_outbox VALUES (1);
    CREATE VIRTUAL TABLE bucket_entry_fts USING fts5(content, content='bucket_entry_outbox');
    CREATE TABLE event_callback_receipts (transactionId TEXT NOT NULL, requestId TEXT NOT NULL, payload TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(transactionId, requestId)) STRICT;
    INSERT INTO event_callback_receipts VALUES ('tx', 'request', '{}', '{}');
  `);
  assert.equal(initial.db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  assert.deepEqual(initial.db.prepare("PRAGMA foreign_key_check").all(), []);
  initial.close();
  for (let pass = 0; pass < 2; pass++) {
    const events = new EventStore(path, "cutover");
    try {
      new DurableStore(events);
      assert.deepEqual(events.db.prepare("PRAGMA foreign_key_check").all(), []);
      for (const name of retiredRuntimeTables) assert.equal(events.db.prepare("SELECT name FROM sqlite_schema WHERE name = ?").get(name), undefined, name);
      for (const name of ["transactions", "approvals", "approval_audit", "transaction_sessions", "transaction_leases", "runner_cleanup_queue", "worktree_cleanup_queue", "transaction_recovery_audit", "transaction_effects"]) {
        assert.equal(events.db.prepare(`SELECT count(*) AS count FROM "${name}"`).get()?.count, 0, name);
      }
      assert.deepEqual(events.db.prepare("SELECT * FROM work_index").all(), workBefore);
      assert.deepEqual(events.db.prepare("SELECT * FROM effects").all(), effectsBefore);
    } finally { events.close(); }
  }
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
