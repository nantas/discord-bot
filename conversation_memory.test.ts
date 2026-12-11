import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { defineTool } from "@earendil-works/pi-durable";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { openConversationMemory, prepareDurableSqliteUpgrade } from "./conversation_memory.ts";

async function open(statePath: string, toolCalls: string[] = []) {
  const tools = () => [defineTool({ name: "inspect", description: "read state", parameters: { type: "object", properties: {} }, replay: "unsafe", callers: ["model"],
    async execute(_args, api) { toolCalls.push(`inspect ${String(api.conversationId)}`); return { output: [{ type: "text", text: "{}" }] }; } })];
  return openConversationMemory({ statePath, models: createModels(), model: { provider: "faux", modelId: "unused" }, instructions: "You are the control plane.", tools });
}

test("per-channel memory keeps observation notes across restarts without starting a model run", async context => {
  const dir = mkdtempSync(join(tmpdir(), "conversation-memory-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, "control-plane.sqlite3");
  const memory = await open(statePath);
  try {
    assert.equal(memory.turnOf("unknown" as never), undefined);
    await memory.observe("900", "[控制面观察] 工作 w_one 已完成");
    await memory.observe("900", "[控制面观察] 工作 w_two 等待确认");
    await memory.observe("901", "[GitHub 观察] 另一个频道");
  } finally {
    await memory.close();
  }
  const entries = () => {
    const db = new DatabaseSync(statePath, { readOnly: true });
    try { return (db.prepare("SELECT count(*) AS count FROM entries").get()!.count); } finally { db.close(); }
  };
  assert.equal(entries(), 3, "each note is one durable history entry");
  const reopened = await open(statePath);
  try {
    await reopened.observe("900", "[控制面观察] 重启后的记录");
    assert.equal(reopened.turnOf("c" as never), undefined);
  } finally {
    await reopened.close();
  }
  assert.equal(entries(), 4);
  assert.equal(statSync(statePath).mode & 0o777, 0o600, "the conversation database stays private");
});

test("a model that cannot answer yields null instead of a fabricated reply, and the turn is bound to its channel", async context => {
  const dir = mkdtempSync(join(tmpdir(), "conversation-memory-ask-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const toolCalls: string[] = [];
  const memory = await open(join(dir, "control-plane.sqlite3"), toolCalls);
  try {
    const outcome = await memory.ask("900", "request-1", "现在怎么样？", "42", new AbortController().signal).then(value => ({ value }), error => ({ error }));
    assert.ok(!("error" in outcome), `ask rejected: ${"error" in outcome ? String(outcome.error) : ""}`);
    assert.equal(outcome.value, null);
    assert.deepEqual(toolCalls, [], "a model that never runs cannot call a tool");
  } finally {
    await memory.close();
  }
});

test("an older Pi Durable schema is backed up before the upgrade", async context => {
  const dir = mkdtempSync(join(tmpdir(), "conversation-upgrade-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, "control-plane.sqlite3");
  {
    using db = new DatabaseSync(statePath);
    db.exec(readFileSync(new URL("./fixtures/pre-v3-pi-durable.sql", import.meta.url), "utf8"));
    assert.equal(db.prepare("SELECT version FROM durable_schema").get()?.version, 2);
  }
  assert.deepEqual(await prepareDurableSqliteUpgrade(statePath), { backedUp: true, backupPath: `${statePath}.pre-v3.bak`, existingVersion: 2 });
  assert.equal(statSync(`${statePath}.pre-v3.bak`).mode & 0o777, 0o600);
  assert.deepEqual(await prepareDurableSqliteUpgrade(statePath), { backedUp: false, backupPath: `${statePath}.pre-v3.bak`, existingVersion: 2 });
  const memory = await open(statePath);
  try {
    using upgraded = new DatabaseSync(statePath, { readOnly: true });
    assert.equal(upgraded.prepare("SELECT version FROM durable_schema").get()?.version, 3);
    assert.deepEqual(upgraded.prepare("PRAGMA foreign_key_check").all(), []);
    await memory.observe("900", "after upgrade");
  } finally {
    await memory.close();
  }
});
