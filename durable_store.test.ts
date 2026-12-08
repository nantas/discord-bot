import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DurableStore } from "./durable_store.ts";
import { EventStore } from "./event_store.ts";

test("upgrades existing v1 events.sqlite3 with committed v1 rows and is idempotent on double-open", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "discord-durable-store-v1-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "events.sqlite3");

  {
    const legacyEvents = new EventStore(dbPath, "consumer-v1");
    legacyEvents.db.exec(`
      CREATE TABLE IF NOT EXISTS transactions (
        transactionId TEXT PRIMARY KEY, requestId TEXT NOT NULL UNIQUE, envelope TEXT NOT NULL,
        repository TEXT NOT NULL, repository_id INTEGER NOT NULL, object_kind TEXT NOT NULL, object_number INTEGER NOT NULL,
        head_sha TEXT, observed TEXT NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL,
        version INTEGER NOT NULL, checkpoint TEXT, role TEXT NOT NULL, sessionId TEXT NOT NULL,
        generation INTEGER NOT NULL, workspace TEXT NOT NULL, piSession TEXT NOT NULL, terminal TEXT, terminalName TEXT,
        replayAfter INTEGER NOT NULL, waitingReason TEXT, summary TEXT NOT NULL, nextProbe INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);
    legacyEvents.db.prepare(`
      INSERT INTO event_cursor (singleton, consumerId, persisted, acknowledged)
      VALUES (1, 'consumer-v1', 42, 41)
      ON CONFLICT(singleton) DO UPDATE SET persisted = 42, acknowledged = 41
    `).run();
    legacyEvents.db.prepare(`
      INSERT INTO transactions (
        transactionId, requestId, envelope, repository, repository_id, object_kind, object_number,
        head_sha, observed, phase, status, version, checkpoint, role, sessionId, generation,
        workspace, piSession, terminal, terminalName, replayAfter, waitingReason, summary, nextProbe, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "tx-v1-legacy",
      "req-v1-legacy",
      "{}",
      "owner/repo",
      123,
      "issue",
      7,
      null,
      "{}",
      "triage",
      "completed",
      1,
      null,
      "review",
      "session-v1",
      1,
      "/tmp/ws",
      "pi-v1",
      null,
      null,
      0,
      null,
      "legacy completed",
      0,
      1000,
    );
    legacyEvents.close();
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const events = new EventStore(dbPath, "consumer-v1");
    const store = new DurableStore(events);
    try {
      const cursor = events.db.prepare("SELECT consumerId, persisted, acknowledged FROM event_cursor WHERE singleton = 1").get();
      assert.deepEqual({ ...cursor }, { consumerId: "consumer-v1", persisted: 42, acknowledged: 41 });

      const txRow = events.db.prepare("SELECT transactionId, status, summary FROM transactions WHERE transactionId = ?").get("tx-v1-legacy");
      assert.deepEqual({ ...txRow }, { transactionId: "tx-v1-legacy", status: "completed", summary: "legacy completed" });

      const work = store.registerWorkIndex({
        workId: `work-after-upgrade-${attempt}`,
        repository: "owner/repo",
        target: "issue#7",
        anchorTaskId: "task-1",
        childConversationId: "conv-1",
        discordScopeId: "scope-1",
      });
      assert.equal(work.disposition, null);
      assert.equal(store.getWorkIndex(work.workId)?.repository, "owner/repo");

      const tables = events.db.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('work_index', 'effects') ORDER BY name",
      ).all().map((row) => row.name);
      assert.deepEqual(tables, ["effects", "work_index"]);
    } finally {
      events.close();
    }
  }
});

test("enforces WorkIndex and Effects constraints, idempotency, immutability, and CAS invariants", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "discord-durable-store-constraints-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "events.sqlite3");

  const events = new EventStore(dbPath, "consumer-test");
  context.after(() => events.close());
  const store = new DurableStore(events);

  const fkEnabled = events.db.prepare("PRAGMA foreign_keys").get();
  assert.equal(fkEnabled?.foreign_keys, 1);

  // Missing parent FK must fail
  assert.throws(() => {
    store.beginWorkEffect({
      effectId: "eff-orphan",
      workId: "missing-work",
      intent: "create_issue",
      canonicalPayloadSummary: "{\"title\":\"x\"}",
    });
  }, /FOREIGN KEY constraint failed/i);

  // Register WorkIndex and verify idempotency + field drift rejection
  const workInput = {
    workId: "work-1",
    repository: "owner/repo",
    target: "pr#12",
    anchorTaskId: "anchor-1",
    childConversationId: "child-1",
    discordScopeId: "discord-1",
  };
  const registered = store.registerWorkIndex(workInput);
  assert.deepEqual(registered, { ...workInput, disposition: null });
  assert.deepEqual(store.registerWorkIndex(workInput), registered);
  assert.throws(() => store.registerWorkIndex({ ...workInput, repository: "owner/other" }), /work_index_conflict/);

  // Invalid disposition enum at SQLite and API layers
  assert.throws(() => store.setWorkDisposition("work-1", "running" as never), /invalid_work_disposition/);
  assert.throws(() => {
    events.db.prepare("UPDATE work_index SET disposition = 'running' WHERE work_id = 'work-1'").run();
  }, /CHECK constraint failed/i);

  // Terminal immutability: NULL -> handed_off once, idempotent repeat, reject conflict, never revert to NULL
  const handedOff = store.setWorkDisposition("work-1", "handed_off");
  assert.equal(handedOff.disposition, "handed_off");
  assert.equal(store.setWorkDisposition("work-1", "handed_off").disposition, "handed_off");
  assert.throws(() => store.setWorkDisposition("work-1", "stopped"), /work_disposition_conflict/);
  assert.throws(() => store.setWorkDisposition("work-1", null as never), /invalid_work_disposition/);
  assert.throws(() => store.registerWorkIndex({ ...workInput, disposition: null }), /work_index_conflict/);

  // Effects: begin, idempotent repeat, field drift rejection
  const effInput = {
    effectId: "eff-1",
    workId: "work-1",
    intent: "create_pr",
    canonicalPayloadSummary: "{\"branch\":\"feat/x\"}",
    approvalRef: "appr-1",
  };
  const opened = store.beginWorkEffect(effInput);
  assert.deepEqual(opened, {
    ...effInput,
    remoteReceipt: null,
    settlement: "open",
  });
  assert.deepEqual(store.beginWorkEffect(effInput), opened);
  assert.throws(() => store.beginWorkEffect({ ...effInput, intent: "merge_pr" }), /work_effect_conflict/);

  // Reject open -> receipt directly
  assert.throws(() => store.recordWorkEffectReceipt("eff-1", "https://github.com/owner/repo/pull/1"), /work_effect_not_unknown/);

  // SQLite CHECK constraint rejects invalid settlement / receipt combinations
  assert.throws(() => {
    events.db.prepare(
      "INSERT INTO effects (effect_id, work_id, intent, canonical_payload_summary, settlement) VALUES ('eff-bad', 'work-1', 'x', '{}', 'bogus')",
    ).run();
  }, /CHECK constraint failed/i);
  assert.throws(() => {
    events.db.prepare(
      "INSERT INTO effects (effect_id, work_id, intent, canonical_payload_summary, remote_receipt, settlement) VALUES ('eff-bad2', 'work-1', 'x', '{}', NULL, 'receipt')",
    ).run();
  }, /CHECK constraint failed/i);
  assert.throws(() => {
    events.db.prepare(
      "INSERT INTO effects (effect_id, work_id, intent, canonical_payload_summary, remote_receipt, settlement) VALUES ('eff-bad3', 'work-1', 'x', '{}', '', 'receipt')",
    ).run();
  }, /CHECK constraint failed/i);
  assert.throws(() => {
    events.db.prepare(
      "INSERT INTO effects (effect_id, work_id, intent, canonical_payload_summary, remote_receipt, settlement) VALUES ('eff-bad3b', 'work-1', 'x', '{}', '   \t\n', 'receipt')",
    ).run();
  }, /CHECK constraint failed/i);
  assert.throws(() => {
    events.db.prepare(
      "INSERT INTO effects (effect_id, work_id, intent, canonical_payload_summary, remote_receipt, settlement) VALUES ('eff-bad4', 'work-1', 'x', '{}', 'rec-1', 'open')",
    ).run();
  }, /CHECK constraint failed/i);

  // Atomic CAS open -> unknown -> receipt
  const claim1 = store.markWorkEffectUnknown("eff-1");
  assert.equal(claim1.claimed, true);
  assert.equal(claim1.effect.settlement, "unknown");
  const claim2 = store.markWorkEffectUnknown("eff-1");
  assert.equal(claim2.claimed, false);
  assert.equal(claim2.effect.settlement, "unknown");

  assert.throws(() => store.recordWorkEffectReceipt("eff-1", ""), /invalid_work_effect_receipt/);
  assert.throws(() => store.recordWorkEffectReceipt("eff-1", "   \t\n"), /invalid_work_effect_receipt/);
  for (const unicodeWs of ["\u00a0", "\u1680", "\u2003", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", "\ufeff", "\u00a0\u2003\ufeff"]) {
    assert.throws(() => store.recordWorkEffectReceipt("eff-1", unicodeWs), /invalid_work_effect_receipt/);
    assert.throws(() => {
      events.db.prepare(
        "INSERT INTO effects (effect_id, work_id, intent, canonical_payload_summary, remote_receipt, settlement) VALUES ('eff-bad-ws', 'work-1', 'x', '{}', ?, 'receipt')",
      ).run(unicodeWs);
    }, /CHECK constraint failed/i);
    assert.throws(() => {
      events.db.prepare(
        "UPDATE effects SET settlement = 'receipt', remote_receipt = ? WHERE effect_id = 'eff-1'",
      ).run(unicodeWs);
    }, /CHECK constraint failed/i);
  }
  assert.equal(store.getEffect("eff-1")?.settlement, "unknown");
  assert.throws(() => {
    events.db.prepare(
      "UPDATE effects SET settlement = 'receipt', remote_receipt = '   \t\n' WHERE effect_id = 'eff-1'",
    ).run();
  }, /CHECK constraint failed/i);
  assert.equal(store.getEffect("eff-1")?.settlement, "unknown");
  const settled = store.recordWorkEffectReceipt("eff-1", "https://github.com/owner/repo/pull/1");
  assert.equal(settled.settlement, "receipt");
  assert.equal(settled.remoteReceipt, "https://github.com/owner/repo/pull/1");
  assert.deepEqual(store.recordWorkEffectReceipt("eff-1", "https://github.com/owner/repo/pull/1"), settled);
  assert.throws(() => store.recordWorkEffectReceipt("eff-1", "https://github.com/owner/repo/pull/2"), /work_effect_receipt_conflict/);
  assert.deepEqual(store.listWorkEffects("work-1"), [settled]);
});

test("crash-window subprocess leaves effect unknown and prevents duplicate external writes on recovery", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "discord-durable-store-crash-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "events.sqlite3");
  const ledgerPath = join(dir, "external-ledger.jsonl");
  const childScript = join(dir, "crash-worker.mjs");

  await writeFile(childScript, `
import { appendFileSync } from "node:fs";
import { EventStore } from ${JSON.stringify(join(process.cwd(), "event_store.ts"))};
import { DurableStore } from ${JSON.stringify(join(process.cwd(), "durable_store.ts"))};

const [dbPath, ledgerPath] = process.argv.slice(2);
const events = new EventStore(dbPath, "crash-consumer");
const store = new DurableStore(events);
store.registerWorkIndex({
  workId: "work-crash-1",
  repository: "owner/repo",
  target: "issue#99",
  anchorTaskId: "anchor-crash-1",
  childConversationId: "child-crash-1",
  discordScopeId: "scope-crash-1",
});
store.beginWorkEffect({
  effectId: "eff-crash-1",
  workId: "work-crash-1",
  intent: "create_issue",
  canonicalPayloadSummary: "{\\"title\\":\\"Crash test\\"}",
  approvalRef: "appr-crash-1",
});
const { claimed } = store.markWorkEffectUnknown("eff-crash-1");
if (!claimed) throw new Error("expected first claim to succeed");
appendFileSync(ledgerPath, JSON.stringify({ id: "ext-obj-1", effectId: "eff-crash-1" }) + "\\n", "utf8");
// Crash abruptly before recordWorkEffectReceipt
process.kill(process.pid, "SIGKILL");
`, "utf8");

  const result = spawnSync(process.execPath, [childScript, dbPath, ledgerPath], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  assert.equal(result.signal, "SIGKILL");

  const ledgerLinesBefore = (await readFile(ledgerPath, "utf8")).trim().split("\n").filter(Boolean);
  assert.equal(ledgerLinesBefore.length, 1);

  // Parent reopens store after crash
  const events = new EventStore(dbPath, "crash-consumer");
  context.after(() => events.close());
  const store = new DurableStore(events);

  const afterCrash = store.getEffect("eff-crash-1");
  assert.ok(afterCrash);
  assert.equal(afterCrash.settlement, "unknown");
  assert.equal(afterCrash.remoteReceipt, null);

  // Repeated markWorkEffectUnknown must NOT claim again -> zero duplicate external object
  const retryClaim = store.markWorkEffectUnknown("eff-crash-1");
  assert.equal(retryClaim.claimed, false);
  assert.equal(retryClaim.effect.settlement, "unknown");
  const ledgerLinesAfter = (await readFile(ledgerPath, "utf8")).trim().split("\n").filter(Boolean);
  assert.equal(ledgerLinesAfter.length, 1);

  // Unresolved lookup keeps settlement as "unknown"
  assert.equal(store.getEffect("eff-crash-1")?.settlement, "unknown");

  // Verified lookup settles unknown -> receipt idempotently
  const settled = store.recordWorkEffectReceipt("eff-crash-1", "ext-obj-1");
  assert.equal(settled.settlement, "receipt");
  assert.equal(settled.remoteReceipt, "ext-obj-1");
  assert.deepEqual(store.recordWorkEffectReceipt("eff-crash-1", "ext-obj-1"), settled);
});
