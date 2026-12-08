import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  committedConversationEntries,
  committedRevision,
  DurableStore,
  projectV2Facts,
  type V2Projection,
} from "./durable_store.ts";
import { describeAttachEntry, openDurableAttach, parseAttachArguments, runDurableAttach } from "./durable_attach.ts";
import { EventStore } from "./event_store.ts";

const time = Date.parse("2026-01-01T03:45:00Z");

function temporaryDirectory(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "durable-attach-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

type Fixture = {
  directory: string;
  statePath: string;
  eventsPath: string;
  events: EventStore;
  store: DurableStore;
};

async function attachFixture(t: TestContext): Promise<Fixture> {
  const directory = temporaryDirectory(t);
  const statePath = join(directory, "discord-ask.sqlite3");
  const eventsPath = join(directory, "events.sqlite3");
  const events = new EventStore(eventsPath, "attach-test", () => time);
  t.after(() => events.close());
  const store = new DurableStore(events, { now: () => time });
  const storage = await openNodeSqliteStorage(statePath);
  await storage.close(BACKGROUND_CONTEXT);
  const db = new DatabaseSync(statePath);
  try {
    // Conversation 7 is the active child; 8 finished all of its tasks; 9 is parked on a gate.
    db.exec("INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES " +
      "(7, NULL, NULL, '{}'), (8, NULL, NULL, '{}'), (9, NULL, NULL, '{}')");
    const task = db.prepare(`INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record)
      VALUES (?, ?, ?, ?, 0, 0, ?)`);
    task.run(10, 7, "pi.generation", "running", JSON.stringify({ id: 10, conversationId: 7, kind: "pi.generation",
      background: false, state: { status: "running" }, startedAt: time - 5_000,
      input: { objective: "审查 #42 的范围", credential: "synthetic-attach-secret" } }));
    task.run(11, 8, "pi.generation", "terminal", JSON.stringify({ id: 11, conversationId: 8, kind: "pi.generation",
      background: false, state: { status: "terminal" }, startedAt: time - 9_000, endedAt: time - 8_000 }));
    task.run(12, 9, "pi.tool", "waiting", JSON.stringify({ id: 12, conversationId: 9, kind: "pi.tool",
      background: false, state: { status: "waiting", on: [13], policy: "all" }, startedAt: time - 3_000,
      input: { tool: "ask_operator", prompt: "批准这次外部写入" } }));
    const entry = db.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, ?, ?)");
    entry.run(1, 7, 1, JSON.stringify({ kind: "pi.user", model: [{ role: "user", content: "检查评论范围" }] }));
    entry.run(2, 7, 2, JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", content: [
      { type: "text", text: "读取 review.md" }, { type: "toolCall", id: "call-1", name: "read", arguments: { path: "review.md" } },
    ] }] }));
    entry.run(3, 8, 3, JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", content: "审查完成" }] }));
    entry.run(4, 9, 4, JSON.stringify({ kind: "pi.tool-result", model: [{ role: "toolResult", toolName: "ask_operator",
      content: "等待操作者" }] }));
  } finally { db.close(); }

  store.registerWorkIndex({ workId: "w-active", repository: "fixture/console", target: "pull_request:42",
    anchorTaskId: "10", childConversationId: "7", discordScopeId: "scope-1" });
  store.registerWorkIndex({ workId: "w-done", repository: "fixture/console", target: "pull_request:43",
    anchorTaskId: "11", childConversationId: "8", discordScopeId: "scope-1" });
  store.registerWorkIndex({ workId: "w-gate", repository: "fixture/hands", target: null,
    anchorTaskId: "12", childConversationId: "9", discordScopeId: "scope-2" });
  store.registerWorkIndex({ workId: "w-stop", repository: "fixture/console", target: "issue:7",
    anchorTaskId: "11", childConversationId: "8", discordScopeId: "scope-1", disposition: "stopped" });
  store.registerWorkIndex({ workId: "w-hand", repository: "fixture/console", target: "issue:8",
    anchorTaskId: "11", childConversationId: "8", discordScopeId: "scope-1", disposition: "handed_off" });

  store.beginWorkEffect({ effectId: "e-open", workId: "w-active", intent: "issue.create", canonicalPayloadSummary: "draft sha 1" });
  store.beginWorkEffect({ effectId: "e-unknown", workId: "w-gate", intent: "review.publish", canonicalPayloadSummary: "review sha 2" });
  store.markWorkEffectUnknown("e-unknown");
  store.beginWorkEffect({ effectId: "e-receipt", workId: "w-stop", intent: "discord.send", canonicalPayloadSummary: "message 3" });
  store.markWorkEffectUnknown("e-receipt");
  store.recordWorkEffectReceipt("e-receipt", "discord:100000000000000001/100000000000000002/100000000000000003");
  // The committed gate table is written by the semantic tool host; seed the same shape here.
  events.db.exec(`CREATE TABLE IF NOT EXISTS v2_pending_gates (
    gate_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, task_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
    expected_sha TEXT, entry TEXT NOT NULL) STRICT;`);
  events.db.prepare(`INSERT INTO v2_pending_gates (gate_id, work_id, task_id, payload_hash, expected_sha, entry)
    VALUES ('gate-1', 'w-gate', '12', ?, ?, 'ask_operator')`).run("a".repeat(64), "b".repeat(40));
  return { directory, statePath, eventsPath, events, store };
}

function projection(fixture: Fixture): V2Projection {
  const events = new DatabaseSync(fixture.eventsPath, { readOnly: true });
  const pi = new DatabaseSync(fixture.statePath, { readOnly: true });
  try { return projectV2Facts({ events, pi }); } finally { events.close(); pi.close(); }
}

const eventTables = ["work_index", "effects", "v2_pending_gates", "transactions", "transaction_leases"];
const piTables = ["conversations", "entries", "tasks", "submissions", "documents"];

/** Hash committed rows instead of file bytes: SQLite may create an empty WAL when a viewer opens. */
function contentDigest(path: string, tables: readonly string[]) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const present = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
      .map((row) => String((row as { name: unknown }).name));
    return createHash("sha256").update(JSON.stringify(tables.filter((table) => present.includes(table))
      .map((table) => db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()))).digest("hex");
  } finally { db.close(); }
}

function databaseDigests(fixture: Fixture) {
  return { events: contentDigest(fixture.eventsPath, eventTables), pi: contentDigest(fixture.statePath, piTables) };
}

test("projection derives works, waits, effects and terminal states from committed rows", async (t) => {
  const fixture = await attachFixture(t);
  const facts = projection(fixture);
  assert.deepEqual(facts.works.map((work) => [work.workId, work.lifecycle]), [
    ["w-active", "active"],
    ["w-done", "done"],
    ["w-gate", "waiting-gate"],
    ["w-hand", "handed_off"],
    ["w-stop", "stopped"],
  ]);
  assert.deepEqual(facts.counts, {
    works: 5, active: 1, waitingGate: 1, waitingTime: 0, done: 1, stopped: 1, handedOff: 1,
    gates: 1, effects: { open: 1, unknown: 1, receipt: 1 },
  });
  const gate = facts.gates[0];
  assert.equal(gate.workId, "w-gate");
  assert.equal(gate.gateId, "gate-1");
  assert.equal(gate.entry, "ask_operator");
  assert.equal(gate.payloadHash, "a".repeat(64));
  assert.equal(gate.expectedSha, "b".repeat(40));
  assert.deepEqual(gate.waitingOn, ["13"]);
  const active = facts.works.find((work) => work.workId === "w-active")!;
  assert.deepEqual(active.effectCounts, { open: 1, unknown: 0, receipt: 0 });
  assert.equal(active.childConversationEntries.count, 2);
  assert.deepEqual(active.tasks.map((task) => [task.taskId, task.status, task.kind]),
    [["10", "running", "pi.generation"]]);
  assert.deepEqual(facts.works.find((work) => work.workId === "w-stop")!.effectCounts,
    { open: 0, unknown: 0, receipt: 1 });
  assert.equal(facts.effects.find((effect) => effect.effectId === "e-receipt")!.settlement, "receipt");
});

test("deleting derived indexes and views rebuilds the identical projection", async (t) => {
  const fixture = await attachFixture(t);
  const before = JSON.stringify(projection(fixture));
  const eventsDb = new DatabaseSync(fixture.eventsPath);
  try {
    eventsDb.exec("CREATE VIEW IF NOT EXISTS derived_v2_works AS SELECT work_id, disposition FROM work_index");
    eventsDb.exec("CREATE INDEX IF NOT EXISTS derived_work_scope ON work_index(discord_scope_id)");
  } finally { eventsDb.close(); }
  const piDb = new DatabaseSync(fixture.statePath);
  try { piDb.exec("CREATE INDEX IF NOT EXISTS derived_entry_seq ON entries(commit_seq)"); } finally { piDb.close(); }
  const withDerived = JSON.stringify(projection(fixture));
  assert.equal(withDerived, before);
  for (const path of [fixture.eventsPath, fixture.statePath]) {
    const db = new DatabaseSync(path);
    try {
      const names = db.prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('index', 'view') AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string; type: string }[];
      assert.ok(names.length > 0, "the fixture must have derived indexes to delete");
      for (const { name, type } of names) db.exec(`DROP ${type === "view" ? "VIEW" : "INDEX"} "${name.replaceAll('"', '""')}"`);
    } finally { db.close(); }
  }
  assert.equal(JSON.stringify(projection(fixture)), before);
});

test("the projection never reads the Active Ledger runtime as a second source of truth", async (t) => {
  const fixture = await attachFixture(t);
  const before = JSON.stringify(projection(fixture));
  // The Active Ledger runtime tables must not feed the projection at all.
  fixture.events.db.prepare("INSERT INTO ledger_revision (singleton, version) VALUES (1, 9) ON CONFLICT(singleton) DO UPDATE SET version = 9").run();
  assert.equal(JSON.stringify(projection(fixture)), before);
  fixture.events.db.exec("DROP TABLE active_ledger; DROP TABLE ledger_revision;");
  assert.equal(JSON.stringify(projection(fixture)), before);
});

test("the attach observer reads committed entries, tool calls, and parked gates read-only", async (t) => {
  const fixture = await attachFixture(t);
  const attach = openDurableAttach({ statePath: fixture.statePath, eventsPath: fixture.eventsPath,
    redactionSecrets: ["synthetic-attach-secret"] });
  t.after(() => attach.close());
  const digests = databaseDigests(fixture);
  const revision = attach.revision();
  const snapshot = attach.snapshot();
  assert.equal(snapshot.counts.gates, 1);
  const gateWork = snapshot.works.find((work) => work.workId === "w-gate")!;
  assert.equal(gateWork.lifecycle, "waiting-gate");
  assert.equal(gateWork.gates[0].gateId, "gate-1");
  const active = snapshot.works.find((work) => work.workId === "w-active")!;
  assert.equal(active.tasks[0].inputSummary?.includes("synthetic-attach-secret"), true);
  const entries = attach.entries("7");
  assert.deepEqual(entries.map((entry) => [entry.entryId, entry.kind, entry.role]), [
    [2, "pi.assistant", "assistant"],
    [1, "pi.user", "user"],
  ]);
  assert.deepEqual(entries[0].tools, ["read"]);
  assert.equal(entries[0].text, "读取 review.md");
  const lines: string[] = [];
  await attach.follow({ signal: AbortSignal.abort(), write: (line) => lines.push(line) });
  const output = lines.join("\n");
  assert.match(output, /^# attach state=/m);
  assert.match(output, /^work w-active fixture\/console pull_request:42 active effects=1\/0\/0 entries=2$/m);
  assert.match(output, /^work w-gate fixture\/hands - waiting-gate/m);
  assert.match(output, /^gate gate-1 ask_operator work=w-gate hash=aaaaaaaaaaaa sha=bbbb/m);
  assert.match(output, /^task 12 pi\.tool waiting/m);
  assert.match(output, /^entry 1 w-active pi\.user user: 检查评论范围$/m);
  assert.match(output, /^tool 2 w-active read$/m);
  assert.match(output, /^effect e-receipt receipt work=w-stop/m);
  assert.ok(!output.includes("synthetic-attach-secret"), "known secrets must be redacted");
  attach.close();
  assert.deepEqual(databaseDigests(fixture), digests);
  const pi = new DatabaseSync(fixture.statePath, { readOnly: true });
  const events = new DatabaseSync(fixture.eventsPath, { readOnly: true });
  try {
    assert.equal(`${committedRevision(events)}|${committedRevision(pi)}`, revision);
    assert.equal(pi.prepare("SELECT count(*) AS count FROM tasks").get()!.count, 3);
  } finally { pi.close(); events.close(); }
});

test("detaching the observer leaves the child conversation running and creates no lifecycle", async (t) => {
  const fixture = await attachFixture(t);
  const attach = openDurableAttach({ statePath: fixture.statePath, eventsPath: fixture.eventsPath });
  t.after(() => attach.close());
  const eventsDigest = databaseDigests(fixture);
  const controller = new AbortController();
  const lines: string[] = [];
  const running = attach.follow({ signal: controller.signal, write: (line) => lines.push(line), pollMs: 40 });
  // Commit a new assistant entry while the observer follows; only committed rows may appear.
  const writer = new DatabaseSync(fixture.statePath);
  writer.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (100, 7, NULL, 5, ?)")
    .run(JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", content: "已提交的范围结论" }] }));
  await new Promise((resolve) => setTimeout(resolve, 160));
  controller.abort();
  await running;
  const output = lines.join("\n");
  assert.match(output, /^entry 100 w-active pi\.assistant assistant: 已提交的范围结论$/m);
  assert.match(output, /^# detached$/m);
  const task = writer.prepare("SELECT status, abort_requested, record FROM tasks WHERE id = 10").get() as
    { status: string; abort_requested: number; record: string };
  assert.equal(task.status, "running");
  assert.equal(task.abort_requested, 0);
  assert.equal(JSON.parse(task.record).state.status, "running");
  const tables = writer.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all()
    .map((row) => String((row as { name: unknown }).name));
  assert.ok(!tables.some((name) => name.includes("attach")), "attach must not create its own tables");
  writer.close();
  assert.equal(databaseDigests(fixture).events, eventsDigest.events, "attach must not write control-plane rows");
  const after = new DatabaseSync(fixture.statePath, { readOnly: true });
  try {
    assert.equal(after.prepare("SELECT count(*) AS count FROM tasks").get()!.count, 3);
  } finally { after.close(); }
});

test("the CLI prints the committed snapshot and exits without touching the databases", async (t) => {
  const fixture = await attachFixture(t);
  const digests = databaseDigests(fixture);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runDurableAttach(["--state-dir", fixture.directory, "--once"],
    { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) });
  assert.equal(code, 0, stderr.join("\n"));
  const output = stdout.join("\n");
  assert.match(output, /^work w-active fixture\/console pull_request:42 active/m);
  assert.match(output, /^gate gate-1 ask_operator work=w-gate/m);
  assert.match(output, /^entry 2 w-active pi\.assistant assistant: 读取 review\.md$/m);
  assert.deepEqual(databaseDigests(fixture), digests);

  const json: string[] = [];
  assert.equal(await runDurableAttach(["--state-dir", fixture.directory, "--json"],
    { stdout: (line) => json.push(line), stderr: (line) => stderr.push(line) }), 0);
  const parsed = JSON.parse(json.join("\n")) as V2Projection;
  assert.equal(parsed.counts.works, 5);
  assert.deepEqual(databaseDigests(fixture), digests);

  assert.equal(await runDurableAttach(["--help"], { stdout: () => undefined, stderr: () => undefined }), 0);
  assert.equal(await runDurableAttach(["--unknown"], { stdout: () => undefined, stderr: () => undefined }), 2);
  assert.equal(await runDurableAttach(["--poll-ms", "1"], { stdout: () => undefined, stderr: () => undefined }), 2);
  assert.equal(await runDurableAttach([], { stdout: () => undefined, stderr: () => undefined }), 2);
});

test("running the CLI as a process never writes to either database", async (t) => {
  const fixture = await attachFixture(t);
  const digests = databaseDigests(fixture);
  const output = execFileSync(process.execPath, ["durable_attach.ts", "--state-dir", fixture.directory, "--once"],
    { cwd: new URL(".", import.meta.url).pathname, encoding: "utf8", timeout: 30_000 });
  assert.match(output, /^work w-gate fixture\/hands - waiting-gate/m);
  assert.match(output, /^entry 1 w-active pi\.user user: 检查评论范围$/m);
  assert.deepEqual(databaseDigests(fixture), digests);
});

test("attach helpers parse arguments and describe committed entries", async (t) => {
  await attachFixture(t).then((fixture) => {
    const parsed = parseAttachArguments(["--state-dir", fixture.directory, "--work", "w-gate", "--poll-ms", "250"]);
    assert.equal(parsed.options.statePath, fixture.statePath);
    assert.equal(parsed.options.eventsPath, fixture.eventsPath);
    assert.equal(parsed.options.workId, "w-gate");
    assert.equal(parsed.pollMs, 250);
    assert.throws(() => parseAttachArguments(["--work"]), /missing value/);
    assert.equal(describeAttachEntry(JSON.stringify({ kind: "pi.tool-result",
      model: [{ role: "toolResult", toolName: "read", content: "Scope reviewed." }] })).text, "Scope reviewed.");
    assert.deepEqual(describeAttachEntry(JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", content: [
      { type: "text", text: "Checking" }, { type: "toolCall", name: "bash" }] }] })).tools, ["bash"]);
    assert.deepEqual(describeAttachEntry("not json"), { kind: "unreadable", role: null, text: null, tools: [] });
  });
});

test("committed entry pages seek by id in both directions", async (t) => {
  const fixture = await attachFixture(t);
  const pi = new DatabaseSync(fixture.statePath, { readOnly: true });
  try {
    assert.deepEqual(committedConversationEntries(pi, "7", { limit: 1 }).map((row) => row.entryId), [2]);
    assert.deepEqual(committedConversationEntries(pi, "7", { before: 2, limit: 5 }).map((row) => row.entryId), [1]);
    assert.deepEqual(committedConversationEntries(pi, "7", { after: 1, limit: 5 }).map((row) => row.entryId), [2]);
    assert.deepEqual(committedConversationEntries(undefined, "7", { limit: 5 }), []);
  } finally { pi.close(); }
});
