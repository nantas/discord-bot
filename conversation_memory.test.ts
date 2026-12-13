import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type ProviderStreams } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { defineTool, UserEntry } from "@earendil-works/pi-durable";
import { computeBucketDate, openConversationMemory, prepareDurableSqliteUpgrade } from "./conversation_memory.ts";
import { ControlStore } from "./control_store.ts";

type OpenOptions = Partial<Parameters<typeof openConversationMemory>[0]>;

async function open(statePath: string, options?: OpenOptions) {
  return openConversationMemory({ statePath, models: createModels(), model: { provider: "faux", modelId: "unused" },
    instructions: "You are the control plane.", tools: () => [], ...options });
}

function recordingModel() {
  const model = { provider: "fixture", modelId: "memory" };
  const baseUrl = "http://127.0.0.1";
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const history: string[][] = [];
  const stream: ProviderStreams["stream"] = (ref, context) => {
    history.push(context.messages.filter(message => message.role === "user").map(message => {
      if (typeof message.content === "string") return message.content;
      return message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    }));
    const message: AssistantMessage = {
      role: "assistant", api: ref.api, provider: ref.provider, model: ref.id, timestamp: Date.now(),
      usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
      content: [{ type: "text", text: "Fixture response" }], stopReason: "stop",
    };
    const response = createAssistantMessageEventStream();
    response.push({ type: "start", partial: { ...message, content: [], stopReason: "pending" } });
    response.push({ type: "text_end", contentIndex: 0, content: "Fixture response", partial: message });
    response.push({ type: "done", reason: "stop", message });
    return response;
  };
  const models = createModels();
  models.setProvider(createProvider({ id: model.provider, name: "Memory fixture", baseUrl, api: { stream, streamSimple: stream },
    auth: { apiKey: { name: "Fixture", resolve: async () => ({ auth: { apiKey: "fixture-model-key" } }) } },
    models: [{ id: model.modelId, name: "Memory fixture", api: "fixture", provider: model.provider, baseUrl,
      input: ["text"], reasoning: false, cost, contextWindow: 128_000, maxTokens: 8_192 }] }));
  return { models, model, history };
}

const day1 = { channelId: "900", bucketDate: "2026-06-02" };
const askInput = { ...day1, requestId: "request-1", text: "现在怎么样？", requesterId: "42", signal: new AbortController().signal };
const summaries = { carryoverSummary: "昨天交付了审查结果", activeLeasesSummary: "w_lease 等待后续步骤" };
const seed = "前一日摘要\n昨天交付了审查结果\n\n当前未结租约\nw_lease 等待后续步骤";
const observations = [
  "[控制面观察] 步骤完成 · fixture/repo · w_lease · 第 1 步\n检查通过",
  '[控制面观察] 等待确认 · w_lease · 第 2 步\n{"summary":"等待评审","gateId":"g_fixture"}',
  "[控制面观察] 迟到的 GitHub 事件 · fixture/repo\n收到了评审意见",
];

function fixture(context: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "conversation-memory-"));
  const statePath = join(dir, "control-plane.sqlite3");
  const store = new ControlStore(dir);
  const provider = recordingModel();
  context.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const input = { channelId: day1.channelId, workId: "w_lease" };
  store.createChannelLease({ ...input, repo: "fixture/repo", objective: "Inspect the fixture" });
  const appendFirst = () => store.appendHandoffEvent({ ...input, repo: "fixture/repo", stepSeq: 1,
    kind: "step_completed", payload: "检查通过" });
  const appendSecond = () => store.appendHandoffEvent({ ...input, stepSeq: 2,
    kind: "gate_opened", payload: { summary: "等待评审", gateId: "g_fixture" } });
  const appendThird = () => store.appendHandoffEvent({ channelId: input.channelId, repo: "fixture/repo",
    kind: "late_github_event", payload: "收到了评审意见" });
  return { statePath, store, appendFirst, appendSecond, appendThird, history: provider.history,
    open: (options?: OpenOptions) => open(statePath, { ...provider,
      readHandoffEvents: (channelId, afterSeq) => store.listHandoffEventsAfter(channelId, afterSeq), ...options }) };
}

function entries(statePath: string) {
  using db = new DatabaseSync(statePath, { readOnly: true });
  return db.prepare(`SELECT conversation_id AS conversationId, commit_seq AS commitSeq,
    json_extract(record, '$.kind') AS kind, json_extract(record, '$.model[0].content') AS content
    FROM entries ORDER BY id`).all();
}

function userEntries(statePath: string) {
  return entries(statePath).filter(row => row.kind === UserEntry.kind);
}

test("uses the local 04:00 cutoff and rolls over calendar boundaries", () => {
  const local = (year: number, month: number, day: number, hour: number, minute = 0) =>
    new Date(year, month - 1, day, hour, minute).getTime();
  assert.equal(computeBucketDate(local(2026, 6, 2, 3, 59)), "2026-06-01");
  assert.equal(computeBucketDate(local(2026, 6, 2, 4)), "2026-06-02");
  assert.equal(computeBucketDate(local(2024, 3, 1, 3)), "2024-02-29");
  assert.equal(computeBucketDate(local(2026, 1, 1, 3, 30)), "2025-12-31");
  assert.equal(computeBucketDate(local(2026, 6, 2, 5, 59), 6), "2026-06-01");
  assert.equal(computeBucketDate(local(2026, 6, 2, 6), 6), "2026-06-02");
  assert.equal(computeBucketDate(local(2026, 6, 2, 0), 0), "2026-06-02");
  assert.equal(computeBucketDate(local(2026, 6, 2, 23), 23), "2026-06-02");
  for (const cutoff of [-1, 24, 4.5, NaN]) assert.throws(() => computeBucketDate(0, cutoff), RangeError);
});

test("thread seed and handoffs commit once across restart, independent of a higher parent watermark", async context => {
  const data = fixture(context);
  const thread = { ...askInput, channelId: "901", threadSeed: "parent w_lease on feat/example", text: "Child question" };
  data.store.appendHandoffEvent({ channelId: thread.channelId, repo: "fixture/repo", kind: "step_completed", payload: "child first" });
  data.appendFirst();
  const initial = await data.open();
  try {
    await initial.askBucket(askInput);
    await initial.askBucket(thread);
  } finally { await initial.close(); }
  const memory = await data.open();
  try {
    data.store.appendHandoffEvent({ channelId: thread.channelId, repo: "fixture/repo", kind: "step_completed", payload: "child second" });
    data.appendSecond();
    await memory.askBucket({ ...askInput, requestId: "q2" });
    await memory.askBucket({ ...thread, requestId: "q3", text: "Child next" });
    const child = data.history.at(-1)!.join("\n");
    assert.match(child, /parent w_lease on feat\/example.*child first.*Child question.*child second.*Child next/s);
    assert.equal(child.match(/子区来源/g)?.length, 1);
    assert.doesNotMatch(child, /检查通过|等待评审|现在怎么样/);
    assert.doesNotMatch(data.history.at(-2)!.join("\n"), /child|子区来源/i);
  } finally { await memory.close(); }
});

test("restarts before ask, then admits three ledger events in order before the operator input", async context => {
  const data = fixture(context);
  const initial = await data.open();
  try {
    data.appendFirst();
    data.appendSecond();
    data.appendThird();
    data.store.appendHandoffEvent({ channelId: "901", kind: "lease_closed", payload: "另一个频道的租约" });
  } finally {
    await initial.close();
  }
  const memory = await data.open({ readHandoffEvents: (channelId, afterSeq) =>
    data.store.listHandoffEventsAfter(channelId, afterSeq, 2).reverse() });
  try {
    assert.equal(memory.turnOf("unknown" as never), undefined);
    assert.equal(await memory.askBucket(askInput), "Fixture response");
    assert.deepEqual(data.history, [[...observations, askInput.text]]);
    const users = userEntries(data.statePath);
    assert.equal(users.length, 4);
    assert.deepEqual(users.slice(0, 3).map(row => row.content), observations);
    assert.equal(new Set(users.map(row => row.commitSeq)).size, 4);
    assert.equal(new Set(users.map(row => row.conversationId)).size, 1);
    const count = entries(data.statePath).length;
    for (let attempt = 0; attempt < 5; attempt++) {
      assert.equal(await memory.syncBucketHandoffs(day1), 0);
      assert.equal(entries(data.statePath).length, count);
    }
    assert.equal(await memory.askBucket({ ...askInput, text: "duplicate request" }), "Fixture response");
    assert.equal(data.history.length, 1);
    assert.equal(entries(data.statePath).length, count);
    assert.equal(statSync(data.statePath).mode & 0o777, 0o600);
  } finally {
    await memory.close();
  }
});

test("a failed second admission leaves the first event committed and resumes from it after restart", async context => {
  const data = fixture(context);
  const first = data.appendFirst();
  data.appendSecond();
  data.appendThird();
  const memory = await data.open();
  try {
    using db = new DatabaseSync(data.statePath);
    db.exec(`CREATE TRIGGER fail_second_handoff BEFORE INSERT ON entries
      WHEN instr(NEW.record, 'g_fixture') > 0 BEGIN SELECT RAISE(ABORT, 'fixture second event failure'); END;`);
    await assert.rejects(memory.syncBucketHandoffs(day1), /fixture second event failure/);
    assert.deepEqual(userEntries(data.statePath).map(row => row.content), observations.slice(0, 1));
    db.exec("DROP TRIGGER fail_second_handoff");
  } finally {
    await memory.close();
  }
  const cursors: number[] = [];
  const reopened = await data.open({ readHandoffEvents(channelId, afterSeq) {
    cursors.push(afterSeq);
    return data.store.listHandoffEventsAfter(channelId, afterSeq);
  } });
  try {
    assert.equal(await reopened.syncBucketHandoffs(day1), 2);
    assert.equal(cursors[0], first.handoffSeq);
    assert.deepEqual(userEntries(data.statePath).map(row => row.content), observations);
    assert.deepEqual(data.history, [], "sync does not start a model run");
  } finally {
    await reopened.close();
  }
});

test("the next bucket seeds once and inherits the last synchronized event across restarts", async context => {
  const data = fixture(context);
  data.appendFirst();
  const second = data.appendSecond();
  const memory = await data.open();
  try {
    assert.equal(await memory.syncBucketHandoffs(day1), 2);
  } finally {
    await memory.close();
  }
  data.appendThird();
  const day2 = { channelId: day1.channelId, bucketDate: "2026-06-03", ...summaries };
  const cursors: number[] = [];
  const reopened = await data.open({ readHandoffEvents(channelId, afterSeq) {
    cursors.push(afterSeq);
    return data.store.listHandoffEventsAfter(channelId, afterSeq);
  } });
  try {
    assert.equal(await reopened.syncBucketHandoffs(day2), 1);
    assert.equal(cursors[0], second.handoffSeq);
    const users = userEntries(data.statePath);
    assert.deepEqual(users.map(row => row.content), [observations[0], observations[1], seed, observations[2]]);
    assert.equal(users[0].conversationId, users[1].conversationId);
    assert.equal(users[2].conversationId, users[3].conversationId);
    assert.notEqual(users[0].conversationId, users[2].conversationId);
  } finally {
    await reopened.close();
  }
  const next = await data.open();
  try {
    assert.equal(await next.askBucket({ ...askInput, ...day2 }), "Fixture response");
    assert.deepEqual(data.history, [[seed, observations[2], askInput.text]]);
    assert.equal(userEntries(data.statePath).filter(row => row.content === seed).length, 1);
  } finally {
    await next.close();
  }
});

test("GitHub triage has its own history and leaves pending operator handoff events untouched", async context => {
  const data = fixture(context);
  data.appendFirst();
  const memory = await data.open();
  try {
    assert.equal(await memory.askTriage(day1.channelId, "request-1", "分流此 GitHub 事件", askInput.signal), "Fixture response");
    assert.deepEqual(data.history, [["分流此 GitHub 事件"]]);
    assert.equal(userEntries(data.statePath).length, 1);
    assert.equal(await memory.askBucket(askInput), "Fixture response");
    assert.equal(await memory.askTriage(day1.channelId, "request-2", "检查后续事件", askInput.signal), "Fixture response");
    assert.deepEqual(data.history, [["分流此 GitHub 事件"], [observations[0], askInput.text], ["分流此 GitHub 事件", "检查后续事件"]]);
    const baseId = `bkt_${day1.channelId}_${day1.bucketDate}`;
    assert.equal(await memory.askTriage(day1.channelId, "bucket-triage", "Repo A triage", askInput.signal, baseId), "Fixture response");
    assert.equal(await memory.askTriage(day1.channelId, "bucket-triage", "Ops triage", askInput.signal, `${baseId}_r2`), "Fixture response");
    assert.deepEqual(data.history.slice(-2), [["Repo A triage"], ["Ops triage"]]);
  } finally {
    await memory.close();
  }
});

test("a model that cannot answer yields null", async context => {
  const dir = mkdtempSync(join(tmpdir(), "conversation-memory-ask-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const toolCalls: string[] = [];
  const tools = () => [defineTool({ name: "inspect", description: "read state", parameters: { type: "object", properties: {} }, replay: "unsafe", callers: ["model"],
    async execute(_args, api) { toolCalls.push(`inspect ${String(api.conversationId)}`); return { output: [{ type: "text", text: "{}" }] }; } })];
  const memory = await open(join(dir, "control-plane.sqlite3"), { tools });
  try {
    assert.equal(await memory.askBucket(askInput), null);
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
    await memory.askBucket({ ...askInput, text: "after upgrade" });
  } finally {
    await memory.close();
  }
});

test("replaying an older bucket after a newer bucket consumed an event admits zero duplicates", async context => {
  const dir = mkdtempSync(join(tmpdir(), "conversation-replay-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new ControlStore(dir);
  context.after(() => store.close());
  const channelId = "900";
  store.createWork({ workId: "w1", repo: "owner/repo", channelId, objective: "test" });
  store.appendHandoffEvent({ channelId, repo: "owner/repo", workId: "w1", kind: "step_completed", payload: { n: 1 } });
  store.appendHandoffEvent({ channelId, repo: "owner/repo", workId: "w1", kind: "step_completed", payload: { n: 2 } });

  const model = recordingModel();
  const statePath = join(dir, "control-plane.sqlite3");
  const memory = await open(statePath, {
    models: model.models,
    model: model.model,
    readHandoffEvents: (ch, afterSeq) => store.listHandoffEventsAfter(ch, afterSeq),
  });
  try {
    await memory.askBucket({ channelId, bucketDate: "2026-01-01", requestId: "r1", requesterId: "u1", text: "day1", signal: AbortSignal.timeout(5_000) });
    store.appendHandoffEvent({ channelId, repo: "owner/repo", workId: "w1", kind: "step_completed", payload: { n: 3 } });
    await memory.askBucket({ channelId, bucketDate: "2026-01-02", requestId: "r2", requesterId: "u1", text: "day2", signal: AbortSignal.timeout(5_000) });
    await memory.askBucket({ channelId, bucketDate: "2026-01-01", requestId: "r3", requesterId: "u1", text: "day1-retry", signal: AbortSignal.timeout(5_000) });

    const copiesOf3 = model.history.flat().filter(entry => entry.includes('"n":3'));
    assert.equal(copiesOf3.length, 1, "event 3 must be admitted into bucket memory strictly once");
  } finally {
    await memory.close();
  }
});

test("a legacy watermark without an active bucket date restores the fence from the persisted bucket documents", async context => {
  const data = fixture(context);
  const day2 = { channelId: day1.channelId, bucketDate: "2026-06-03" };
  const legacy = await data.open();
  try {
    assert.equal(await legacy.syncBucketHandoffs(day1), 0);
    assert.equal(await legacy.syncBucketHandoffs(day2), 0);
  } finally {
    await legacy.close();
  }
  // An older build persisted both bucket documents but recorded no active date on the channel watermark.
  {
    using db = new DatabaseSync(data.statePath);
    const watermark = db.prepare(`SELECT id FROM documents
      WHERE kind = 'control-plane.channel-watermark' AND key_value = ? AND retired_at IS NULL`).get(day1.channelId) as { id: number };
    const revisions = db.prepare("SELECT seq, content FROM document_revisions WHERE document_id = ?").all(watermark.id) as { seq: number; content: string }[];
    assert.equal(revisions.length, 1, "the watermark keeps a single current revision");
    const value = JSON.parse(revisions[0]!.content);
    assert.equal(value.activeBucketDate, day2.bucketDate, "the active date is persisted before it is stripped");
    delete value.activeBucketDate;
    db.prepare("UPDATE document_revisions SET content = ? WHERE document_id = ? AND seq = ?")
      .run(JSON.stringify(value), watermark.id, revisions[0]!.seq);
  }
  data.appendThird();
  const memory = await data.open();
  try {
    assert.equal(await memory.syncBucketHandoffs(day1), 0, "the bucket retried first must not take the active bucket's event");
    assert.equal(await memory.syncBucketHandoffs(day2), 1, "the recovered active bucket admits the event");
    assert.equal(userEntries(data.statePath).filter(row => row.content === observations[2]).length, 1);
    assert.equal(await memory.askBucket({ ...askInput, ...day2, requestId: "day2-legacy-ask", text: "day2 legacy ask" }), "Fixture response");
    assert.equal(data.history.at(-1)?.includes(observations[2]), true, "the active bucket model receives the event");
  } finally {
    await memory.close();
  }
});

test("same-day rebinding separates conversations and advances past ineligible handoffs", async context => {
  const data = fixture(context);
  const channelId = day1.channelId;
  const baseId = `bkt_${channelId}_${day1.bucketDate}`;
  const first = { ...day1, bucketId: baseId, repo: "fixture/repo" };
  const ops = { ...day1, bucketId: `${baseId}_r2`, repo: null };
  const nextRepo = { ...day1, bucketId: `${baseId}_r3`, repo: "fixture/other" };
  const cursors: number[] = [];
  const openMemory = () => data.open({ readHandoffEvents(id, afterSeq) {
    cursors.push(afterSeq);
    return data.store.listHandoffEventsAfter(id, afterSeq, 2);
  } });
  const ask = (memory: Awaited<ReturnType<typeof openMemory>>, bucket: typeof first | typeof ops | typeof nextRepo, text: string) =>
    memory.askBucket({ ...askInput, ...bucket, requestId: text, text });
  const append = (kind: Parameters<ControlStore["appendHandoffEvent"]>[0]["kind"], repo: string | null, payload: unknown) =>
    data.store.appendHandoffEvent({ channelId, kind, repo, payload });
  const memory = await openMemory();
  try {
    data.appendFirst();
    assert.equal(await memory.askBucket({ ...askInput, text: "Legacy repo A prompt", carryoverSummary: "Repo A summary" }), "Fixture response");
    assert.equal(await ask(memory, first, "Repo A retry"), "Fixture response");
    assert.ok(data.history.at(-1)?.includes("Legacy repo A prompt"), "explicit legacy bucket ID uses the existing conversation");

    for (const kind of ["step_completed", "step_failed", "lease_closed", "gate_decided", "gate_opened"] as const) {
      append(kind, first.repo, "Repo A lifecycle");
    }
    append("late_github_event", first.repo, { bucketId: first.bucketId, notice: "Repo A delivery" });
    append("late_github_event", first.repo, "Unstructured legacy delivery");
    append("late_github_event", first.repo, { bucketId: ops.bucketId, notice: "Ops delivery" });
    append("gate_opened", first.repo, { deployGateId: "deploy-123" });
    append("lease_closed", null, "Global handoff");
    const lastSkipped = append("step_completed", first.repo, "Last ineligible event");
    assert.equal(await memory.syncBucketHandoffs(ops), 3);
    assert.equal(await ask(memory, ops, "Ops prompt"), "Fixture response");
    assert.equal(cursors.at(-1), lastSkipped.handoffSeq);
    assert.deepEqual(data.history.at(-1), [
      `[控制面观察] 迟到的 GitHub 事件 · fixture/repo\n{"bucketId":"${ops.bucketId}","notice":"Ops delivery"}`,
      '[控制面观察] 等待确认 · fixture/repo\n{"deployGateId":"deploy-123"}',
      "[控制面观察] 租约已关闭\nGlobal handoff", "Ops prompt",
    ]);
    const global = append("lease_closed", null, "Current bucket only");
    const reads = cursors.length;
    assert.equal(await memory.syncBucketHandoffs(first), 0);
    assert.equal(await ask(memory, first, "Old repo retry"), "Fixture response");
    assert.equal(cursors.length, reads, "the stale revision does not poll the ledger");
    assert.equal(await memory.syncBucketHandoffs(ops), 1);
    assert.equal(cursors.at(-1), global.handoffSeq);
  } finally {
    await memory.close();
  }

  // Strip the revision from the checkpoint to exercise recovery from the persisted bucket keys.
  {
    using db = new DatabaseSync(data.statePath);
    const result = db.prepare(`UPDATE document_revisions SET content = json_remove(content, '$.activeBucketRevision')
      WHERE document_id IN (SELECT id FROM documents WHERE kind = 'control-plane.channel-watermark' AND key_value = ?)
      AND json_extract(content, '$.activeBucketRevision') = 2`).run(channelId);
    assert.equal(result.changes, 1);
  }
  append("lease_closed", null, "After restart");
  const reopened = await openMemory();
  try {
    const reads = cursors.length;
    assert.equal(await reopened.syncBucketHandoffs(first), 0);
    assert.equal(cursors.length, reads);
    assert.equal(await reopened.syncBucketHandoffs(ops), 1);
    append("step_failed", first.repo, "Late Repo A handoff");
    append("step_completed", nextRepo.repo, "Repo B handoff");
    const before = append("lease_closed", null, "Global Repo B handoff");
    assert.equal(await reopened.syncBucketHandoffs(nextRepo), 2);
    assert.equal(await ask(reopened, nextRepo, "Repo B prompt"), "Fixture response");
    assert.equal(cursors.at(-1), before.handoffSeq);
    assert.deepEqual(data.history.at(-1), ["[控制面观察] 步骤完成 · fixture/other\nRepo B handoff",
      "[控制面观察] 租约已关闭\nGlobal Repo B handoff", "Repo B prompt"]);
    const prompts = userEntries(data.statePath).filter(row => ["Legacy repo A prompt", "Ops prompt", "Repo B prompt"].includes(String(row.content)));
    assert.equal(new Set(prompts.map(row => row.conversationId)).size, 3);
  } finally {
    await reopened.close();
  }
});

test("GitHub handoffs admit only their target tenant and each delivery once per conversation across restart", async context => {
  const data = fixture(context);
  const ensure = (repo: string | null) => data.store.ensureActiveBucket({ ...day1, repo }).bucket;
  const initial = ensure("fixture/repo");
  const ops = ensure(null);
  const current = ensure(initial.repo);
  const deliveryId = "fixture/repo:IssueCommentEvent:rerouted";
  const append = (bucket: typeof initial, notice: string, id = deliveryId) => data.store.appendHandoffEvent({ channelId: bucket.channelId,
    kind: "late_github_event", repo: initial.repo, payload: { deliveryId: id, targetRepo: bucket.repo, bucketId: bucket.bucketId, notice } });
  append(initial, "Original repo notice");
  append(ops, "Ops notice");
  append(ops, "Ops-only notice", "fixture/repo:IssueCommentEvent:ops-only");
  append(current, "Repo retry notice");
  const memory = await data.open();
  try {
    assert.equal(await memory.syncBucketHandoffs(current), 1);
  } finally {
    await memory.close();
  }
  append(current, "Repo retry after restart");
  const reopened = await data.open();
  try {
    assert.equal(await reopened.syncBucketHandoffs(current), 0);
    assert.equal(await reopened.askBucket({ ...askInput, ...current }), "Fixture response");
    assert.deepEqual(data.history.at(-1), [
      `[控制面观察] 迟到的 GitHub 事件 · fixture/repo\n${JSON.stringify({ deliveryId, targetRepo: initial.repo, bucketId: initial.bucketId, notice: "Original repo notice" })}`,
      askInput.text,
    ]);
  } finally {
    await reopened.close();
  }
});

test("ops admits prior-day targeted GitHub handoffs after the 04:00 rollover", async context => {
  const data = fixture(context);
  const beforeDate = computeBucketDate(new Date(2026, 5, 3, 3, 59).getTime());
  const afterDate = computeBucketDate(new Date(2026, 5, 3, 4).getTime());
  const before = data.store.ensureActiveBucket({ ...day1, bucketDate: beforeDate, repo: null }).bucket;
  const append = (deliveryId: string, targetRepo: string | null, bucketId: string) => data.store.appendHandoffEvent({
    channelId: before.channelId, kind: "late_github_event", repo: "fixture/repo", payload: { deliveryId, targetRepo, bucketId } });
  append("legitimate ops delivery", null, before.bucketId);
  const after = data.store.ensureActiveBucket({ ...day1, bucketDate: afterDate, repo: null }).bucket;
  append("repo delivery", "fixture/repo", after.bucketId);
  const memory = await data.open();
  try {
    assert.equal(await memory.askBucket({ ...askInput, ...after }), "Fixture response");
    assert.deepEqual(data.history.at(-1), [
      `[控制面观察] 迟到的 GitHub 事件 · fixture/repo\n${JSON.stringify({ deliveryId: "legitimate ops delivery", targetRepo: null, bucketId: before.bucketId })}`,
      askInput.text,
    ]);
  } finally {
    await memory.close();
  }
});

test("retrying an older bucket after a newer bucket opens never steals handoff events from the active bucket", async context => {
  const data = fixture(context);
  const day2 = { channelId: day1.channelId, bucketDate: "2026-06-03" };
  const memory = await data.open();
  try {
    assert.equal(await memory.syncBucketHandoffs(day1), 0);
    assert.equal(await memory.syncBucketHandoffs(day2), 0);
    data.appendThird();
    assert.equal(await memory.syncBucketHandoffs(day1), 0, "stale bucket sync must admit zero events");
    assert.equal(await memory.askBucket({ ...askInput, ...day1, requestId: "day1-retry", text: "day1 retry" }), "Fixture response");
    assert.equal(data.history.at(-1)?.includes(observations[2]), false, "stale bucket retry must not steal the active bucket's event");

    assert.equal(await memory.syncBucketHandoffs(day2), 1, "active bucket must admit the new event");
    assert.equal(await memory.askBucket({ ...askInput, ...day2, requestId: "day2-ask", text: "day2 ask" }), "Fixture response");
    assert.equal(data.history.at(-1)?.includes(observations[2]), true, "active bucket model must receive the new event");
    assert.equal(userEntries(data.statePath).filter(row => row.content === observations[2]).length, 1);
  } finally {
    await memory.close();
  }

  // Verify the active bucket fence persists across restarts.
  const fourth = data.store.appendHandoffEvent({ channelId: day1.channelId, repo: "fixture/repo",
    kind: "late_github_event", payload: "重启后的新事件" });
  assert.ok(fourth.handoffSeq > 0);
  const reopened = await data.open();
  try {
    assert.equal(await reopened.syncBucketHandoffs(day1), 0);
    assert.equal(await reopened.syncBucketHandoffs(day2), 1);
  } finally {
    await reopened.close();
  }
});
