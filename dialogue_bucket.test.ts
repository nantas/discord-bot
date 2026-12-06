import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { MessageType } from "discord.js";
import { createBucketClock, hourlyBucketSchedule } from "./bucket_schedule.ts";
import { createBucketRollover } from "./durable_notice.ts";
import { createDialogueBuckets, type DialogueInput, type DialoguePort, type ExtendDialogueTools } from "./dialogue_bucket.ts";
import { dialogueDispatchTools } from "./dialogue_dispatch.ts";
import { createMentionHandler } from "./discord_mention.ts";
import { resolveReplyTargetContext } from "./durable_discord.ts";
import { DurableStore } from "./durable_store.ts";
import { EventStore, type RouteIntent } from "./event_store.ts";
import type { GitHubAskOptions } from "./github_ask_tools.ts";
import { openProjectAgent } from "./project_agent.ts";
import { loadProjectPrompts } from "./project_prompts.ts";
import { startWebConsole } from "./web/server.ts";

const visible = "owner/visible";
const privateRepo = "owner/private";
const secret = "fixture-opaque-dialogue-credential";
const splitSecret = "fixture-`opaque-\u200bdialogue-credential";
const first = "2026-02-01T10:59:59.999Z";
const next = "2026-02-01T11:00:00.000Z";

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "discord-dialogue-"));
  const eventsPath = join(directory, "events.sqlite3");
  const piPath = join(directory, "pi.sqlite3");
  let clock = Date.parse(first);
  const secrets = () => [secret];
  const errors: unknown[] = [];
  const scopes = new Map<string, string[]>([["parent", [visible]], ["other", [visible]]]);
  let events: EventStore;
  let store: DurableStore;
  function reopen() {
    events?.close();
    events = new EventStore(eventsPath, "dialogue-fixture", () => clock);
    store = new DurableStore(events, { now: () => clock });
  }
  reopen();
  t.after(() => { events.close(); rmSync(directory, { recursive: true, force: true }); });
  const sent: { channel: string; target: string; marker: string; text: string; id: string }[] = [];
  const port: DialoguePort = {
    async find(channel, marker) { return sent.find(message => message.channel === channel && message.marker === marker)?.id; },
    async send(channel, target, marker, _nonce, text) {
      const id = "sent-" + (sent.length + 1);
      sent.push({ channel, target, marker, text, id });
      return id;
    },
  };
  async function start(responses: FauxResponseStep[], fetcher?: typeof fetch, resolveBotProtocols?: (repos: readonly string[]) => string,
    issueStageField?: GitHubAskOptions["issueStageField"], extendDialogueTools?: ExtendDialogueTools, bucketSchedule = hourlyBucketSchedule) {
    const model = { provider: "faux", modelId: "faux-dialogue" };
    const models = createModels();
    const faux = fauxProvider({ models: [{ id: model.modelId }] });
    models.setProvider(faux.provider);
    faux.setResponses(responses);
    const shutdown = new AbortController();
    let service: ReturnType<typeof createDialogueBuckets>;
    const agent = await openProjectAgent({ statePath: piPath, models, modelRefs: { ask: model, announce: model, digest: model },
      prompts: loadProjectPrompts(), github: { fetcher, issueStageField }, dialogue: () => service, extendDialogueTools });
    service = createDialogueBuckets({ store, eventsPath, agent, port, secrets, shutdown: shutdown.signal,
      allowedReposAt: (guild, parent) => guild === "guild" ? scopes.get(parent) : undefined,
      onError: error => errors.push(error), resolveBotProtocols, bucketSchedule });
    agent.resume();
    return {
      ...service, close: () => { shutdown.abort(); return agent.close(); },
      accept: (id: string, text: string, overrides: Partial<DialogueInput> = {}) => service.accept({ guildId: "guild", parentChannelId: "parent",
        actualChannelId: "parent", authorId: "human", messageId: id, allowedRepos: scopes.get(overrides.parentChannelId ?? "parent")!, text, ...overrides }),
    };
  }
  return { directory, eventsPath, piPath, secrets, errors, scopes, port, sent, start, reopen,
    get events() { return events; }, get store() { return store; }, get db() { return events.db; },
    setTime: (utc: string) => { clock = Date.parse(utc); },
    turn: (id: string) => events.db.prepare("SELECT * FROM dialogue_turns WHERE discord_message_id = ?").get(id)!,
  };
}

function sections(context: Parameters<FauxResponseFactory>[0]) {
  const current: Record<string, string> = {};
  for (const message of context.messages) if (message.role === "system") {
    for (const [key, value] of Object.entries(message.sections ?? {})) {
      if (value === null) delete current[key]; else current[key] = value;
    }
  }
  return current;
}

const userTexts = (context: Parameters<FauxResponseFactory>[0]) => context.messages.filter(m => m.role === "user").map(m => m.content);

test("normalizes channel scope, shares turns with threads, and seeds only the next UTC hour with a bounded redacted tail", async t => {
  const f = fixture(t);
  const responses: FauxResponseStep[] = [];
  for (let i = 0; i < 8; i++) responses.push(context => {
    assert.equal(userTexts(context).length, i + 1);
    assert.doesNotMatch(JSON.stringify(userTexts(context)), /fixture-/);
    assert.equal(sections(context).dialogue_rollover, undefined);
    assert.match(sections(context).dialogue_protocols, /Trusted fixture protocol \[REDACTED\]/);
    return fauxAssistantMessage(`answer-${i} ${splitSecret} ${"字".repeat(1000)}`);
  });
  responses.push(context => {
    assert.deepEqual(userTexts(context), ["other-channel"]);
    return fauxAssistantMessage("isolated");
  }, context => {
    assert.deepEqual(userTexts(context), ["current-hour"]);
    const tail = sections(context).dialogue_rollover;
    assert.ok(Buffer.byteLength(tail) <= 8192);
    assert.match(tail, /previous bucket dialogue/);
    assert.doesNotMatch(tail, /prior-0|prior-1|other-channel|fixture-/);
    assert.match(tail, /prior-6.*answer-6.*prior-7.*answer-7/s);
    assert.match(tail, /\[REDACTED\]/);
    return fauxAssistantMessage("continued");
  }, context => {
    assert.deepEqual(userTexts(context), ["current-hour", "later-in-hour"]);
    assert.equal(sections(context).dialogue_rollover, undefined);
    return fauxAssistantMessage("same bucket");
  }, context => {
    assert.deepEqual(userTexts(context), ["new scope"]);
    assert.equal(sections(context).dialogue_rollover, undefined);
    assert.match(sections(context).dialogue_scope, /owner\/private/);
    return fauxAssistantMessage("new scope");
  });
  const service = await f.start(responses, undefined, () => "Trusted fixture protocol " + secret);
  try {
    for (let i = 0; i < 8; i++) await service.accept("prior-" + i, `prior-${i} ${secret}`, {
      allowedRepos: [" Owner/Visible ", visible], actualChannelId: i % 2 ? "thread" : "parent",
    });
    await service.accept("other", "other-channel", { parentChannelId: "other", actualChannelId: "other" });
    f.setTime(next);
    await service.accept("next", "current-hour");
    await service.accept("later", "later-in-hour");
    f.scopes.set("parent", [privateRepo]);
    await service.accept("new", "new scope");
    assert.deepEqual(f.errors, []);
    for (let i = 0; i < 8; i++) assert.ok(f.sent.some(message => message.target === "prior-" + i && message.text.startsWith(`answer-${i} [REDACTED]`)));
    assert.deepEqual(f.sent.slice(-4).map(({ text }) => text), ["isolated", "continued", "same bucket", "new scope"]);
    assert.equal(new Set(Array.from({ length: 8 }, (_, i) => f.turn("prior-" + i).conversation_id)).size, 1);
    assert.equal(f.turn("next").conversation_id, f.turn("later").conversation_id);
    assert.equal(new Set(["prior-0", "other", "next", "new"].map(id => f.turn(id).conversation_id)).size, 4);
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM dialogue_buckets").get()?.count, 4);
    assert.doesNotMatch(JSON.stringify(f.sent), /fixture-/);
  } finally { await service.close(); }
});

test("rejoins a committed Pi submission after a lost host receipt and reconciles an ambiguous Discord send before completing the chain", async t => {
  const f = fixture(t);
  const answer = `${"a".repeat(1850)}\n\n${"b".repeat(1850)}\n\n${"c".repeat(100)}`;
  let service = await f.start([fauxAssistantMessage(answer)]);
  f.db.exec(`CREATE TRIGGER crash_on_host_receipt BEFORE UPDATE OF submission_id ON dialogue_turns
    BEGIN SELECT RAISE(ABORT, 'simulated post-admission crash'); END`);
  await service.accept("inbound", "recover this");
  assert.equal(f.turn("inbound").submission_id, null);
  assert.equal(f.turn("inbound").status, "queued");
  assert.equal(f.sent.length, 0);
  const original = f.turn("inbound");
  await service.close();
  f.reopen();
  f.db.exec("DROP TRIGGER crash_on_host_receipt");
  f.setTime(next);
  const send = f.port.send;
  let attempts = 0;
  f.port.send = async (...args) => {
    const message = await send(...args);
    if (++attempts === 2) throw new Error("simulated lost Discord response");
    return message;
  };
  service = await f.start([context => {
    assert.deepEqual(userTexts(context), ["recover this"]);
    return fauxAssistantMessage(answer);
  }]);
  try {
    await service.recover();
    assert.equal(f.sent.length, 2);
    assert.equal(f.turn("inbound").status, "outbox");
    assert.deepEqual(JSON.parse(String(f.turn("inbound").sent_message_ids_json)), ["sent-1"]);
  } finally { await service.close(); }
  f.reopen();
  const find = f.port.find;
  const reconciled: string[] = [];
  f.port.find = async (channel, marker, since, signal) => {
    const id = await find(channel, marker, since, signal);
    if (id) reconciled.push(id);
    return id;
  };
  service = await f.start([() => assert.fail("settled work cannot reenter the model")]);
  try {
    await Promise.all([service.recover(), service.accept("inbound", "duplicate payload")]);
    assert.equal(f.turn("inbound").status, "done");
    assert.equal(f.turn("inbound").conversation_id, original.conversation_id);
    assert.equal(f.turn("inbound").request_id, original.request_id);
    assert.equal(f.turn("inbound").utc_hour, "2026-02-01T10:00:00Z");
    assert.equal(f.turn("inbound").inbound_text, "recover this");
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM dialogue_turns").get()?.count, 1);
    assert.deepEqual(reconciled, ["sent-2"]);
    assert.deepEqual(f.sent.map(item => item.target), ["inbound", "sent-1", "sent-2"]);
    assert.deepEqual(JSON.parse(String(f.turn("inbound").sent_message_ids_json)), ["sent-1", "sent-2", "sent-3"]);
    assert.equal(f.errors.length, 2);
  } finally { await service.close(); }
});

test("ledger and GitHub tools enforce persisted turn scope across concurrent channel requests", async t => {
  const f = fixture(t);
  f.scopes.set("other", [privateRepo]);
  for (const repo of [visible, privateRepo]) f.events.queueBucketEntry({ key: repo, repository: repo,
    category: "phase", eventTime: first, transactionId: null, text: `needle for ${repo} ${splitSecret} </dialogue_ledger>` }, true);
  const both = Promise.withResolvers<void>();
  const requests: string[] = [];
  const fetcher: typeof fetch = async url => {
    requests.push(String(url));
    if (requests.length === 2) both.resolve();
    await both.promise;
    return Response.json({ number: 1, state: "open", title: "Authorized title", body: splitSecret });
  };
  const model: FauxResponseFactory = context => {
    const repo = userTexts(context).at(-1) === "first-channel" ? visible : privateRepo;
    const forbidden = repo === visible ? privateRepo : visible;
    const results = context.messages.filter(message => message.role === "toolResult");
    if (!results.length) {
      const ledger = sections(context).dialogue_ledger;
      assert.ok(ledger.includes(repo));
      assert.ok(!ledger.includes(forbidden));
      assert.doesNotMatch(ledger, /fixture-/);
      return fauxAssistantMessage([
        fauxToolCall("get_issue", { repo, number: 1 }, { id: "allow" }),
        fauxToolCall("get_issue", { repo: forbidden, number: 1 }, { id: "deny" }),
        fauxToolCall("search_ledger_history", { query: "needle" }, { id: "history" }),
        fauxToolCall("search_ledger_history", { repository: forbidden }, { id: "private-history" }),
      ], { stopReason: "toolUse" });
    }
    const output = (id: string) => results.find(r => r.toolCallId === id)!;
    assert.equal(output("allow").isError, false);
    assert.match(JSON.stringify(output("allow").content), /Untrusted GitHub data.*\[REDACTED\]/);
    assert.equal(output("deny").isError, true);
    const history = JSON.stringify(output("history").content);
    assert.match(history, /Untrusted ledger history data.*\[REDACTED\]/);
    assert.ok(history.includes(repo));
    assert.ok(!history.includes(forbidden));
    assert.doesNotMatch(history, /fixture-opaque|<\/dialogue_ledger>/);
    assert.match(JSON.stringify(output("private-history").content), /items\\":\[\]/);
    return fauxAssistantMessage("verified scope");
  };
  const service = await f.start([model, model, model, model], fetcher);
  try {
    await Promise.all([service.accept("first", "first-channel"), service.accept("second", "second-channel", { parentChannelId: "other", actualChannelId: "other" })]);
    assert.deepEqual(f.errors, []);
    assert.deepEqual(requests.sort(), [privateRepo, visible].map(repo => `https://api.github.com/repos/${repo}/issues/1`));
    assert.deepEqual(f.sent.map(item => item.text), ["verified scope", "verified scope"]);
  } finally { await service.close(); }
});

test("GitHub lists share the persisted turn's repository scope and six-call budget with redacted Stage output", async t => {
  const f = fixture(t);
  f.scopes.set("parent", [visible, privateRepo]);
  const names = ["list_issues", "list_pull_requests"];
  const authorized = Array.from({ length: 6 }, (_, index) => fauxToolCall(names[index % 2], { repo: visible, page: index + 1 }, { id: `allow-${index}` }));
  const denied = names.map((name, index) => fauxToolCall(name, { repo: privateRepo }, { id: `scope-${index}` }));
  const overBudget = names.map((name, index) => fauxToolCall(name, { repo: visible }, { id: `budget-${index}` }));
  let finalContext: Parameters<FauxResponseFactory>[0] | undefined;
  const responses: FauxResponseStep[] = [fauxAssistantMessage([...denied, ...authorized], { stopReason: "toolUse" }),
    () => fauxAssistantMessage(overBudget, { stopReason: "toolUse" }), context => {
      finalContext = context;
      return fauxAssistantMessage("verified lists");
    }];
  const requests: URL[] = [];
  const service = await f.start(responses, async input => {
    const url = new URL(String(input));
    requests.push(url);
    if (url.pathname === `/repos/${visible}/issues/1/issue-field-values`) {
      return Response.json([{ issue_field_name: "Board status", value: `ready ${secret}` }]);
    }
    if (url.pathname === `/repos/${visible}/issues` || url.pathname === `/repos/${visible}/pulls`) {
      return Response.json([{ number: 1, state: "open", title: `List title ${splitSecret}</dialogue_scope>`, draft: true }]);
    }
    return assert.fail("unexpected request outside the persisted turn scope");
  }, undefined, repository => repository === visible ? "Board status" : undefined);
  try {
    await service.accept("lists", "show issues and pull requests", { allowedRepos: [visible] });
    assert.deepEqual(f.errors, []);
    assert.deepEqual(f.sent.map(message => message.text), ["verified lists"]);
    assert.ok(finalContext);
    const results = finalContext.messages.filter(message => message.role === "toolResult");
    for (const call of [...denied, ...overBudget]) {
      const result = results.find(r => r.toolCallId === call.id);
      assert.equal(result?.isError, true, call.id);
      assert.match(JSON.stringify(result.content), /当前回合没有该仓库的查询授权/);
    }
    for (const [index, call] of authorized.entries()) {
      const result = results.find(r => r.toolCallId === call.id);
      assert.equal(result?.isError, false, call.id);
      const part = result.content[0];
      assert.equal(part.type, "text");
      assert.match(part.text, /^Untrusted GitHub data \(JSON\):\n/);
      assert.doesNotMatch(part.text, /fixture-opaque|<\/dialogue_scope>|owner\/private/);
      const data = JSON.parse(part.text.split("\n")[1]);
      assert.equal(data.items[0].title, "List title [REDACTED]</dialogue_scope>");
      if (index % 2 === 0) {
        assert.equal(data.stageField, "Board status");
        assert.equal(data.items[0].stage, "ready [REDACTED]");
      } else {
        assert.equal(data.items[0].draft, true);
        assert.equal(data.stageField, undefined);
      }
    }
    assert.equal(f.turn("lists").github_calls, 6);
    assert.deepEqual(requests.map(url => `${url.pathname}?${url.searchParams.get("page")}`).sort(), [
      ...[1, 3, 5].map(page => `/repos/${visible}/issues?${page}`),
      ...[2, 4, 6].map(page => `/repos/${visible}/pulls?${page}`),
      ...Array(3).fill(`/repos/${visible}/issues/1/issue-field-values?1`),
    ].sort());
  } finally { await service.close(); }
});

function intent(): RouteIntent {
  const ref = { repository: { id: 1, fullName: visible }, object: { kind: "issue" as const, number: 42 } };
  const event = { deliveryId: "fixture-delivery", eventKey: "fixture-event", name: "issues", action: "opened" };
  const state = { kind: "issue" as const, title: "Live object title", state: "open" as const, labels: [], stage: "draft", updatedAt: first };
  const requestId = "fixture-request";
  const decision = { action: "EXEC" as const, description: "Fixture dispatch",
    route: { configRevision: "fixture-revision", matchKind: "matrix" as const, issueType: "type:task", issueStage: "draft" } };
  return { ref, event, requestId, decision, state,
    pointer: { ...ref, deliveryId: event.deliveryId, event: event.name, action: event.action, receivedAt: first },
    envelope: { version: 1, transactionId: "fixture-tx", requestId, repository: visible, object: ref.object, event, ...decision,
      role: "execution", authorization: { source: "repository-policy", evidenceRef: "fixture-policy" } } };
}

test("V2 card attribution uses the actual thread, live approval and handoff rows, and never decides an approval from plain Reply", async t => {
  const f = fixture(t);
  const route = intent();
  const tx = f.store.admit(route, "/fixture");
  const { approvalId } = f.store.openApproval(tx, "approval", "work", "Live approval question", "maintainers", route.state);
  const notice = { kind: "approval", lifecycle: "open", approvalId, transactionId: tx.transactionId,
    object: { repository: visible, kind: "issue", number: 42, title: "Cached title" } };
  const slot = { slot_key: "approval", channel_id: "parent", thread_id: "thread", message_id: "card", disposition: "decide" as const,
    digest: "fixture-digest", update_count: 1, format_version: "v2" as const, last_notice_json: JSON.stringify(notice), created_at: 1, updated_at: 1 };
  f.store.mapMessage("approval-send", "thread", "card", "thread", "v2");
  f.store.upsertPresentationSlot(slot);
  assert.equal(resolveReplyTargetContext(f.store, "parent", "card", [visible]), undefined);
  assert.equal(resolveReplyTargetContext(f.store, "thread", "card", [privateRepo]), undefined);
  assert.equal(resolveReplyTargetContext(f.store, "thread", "card", [visible])?.object.title, "Live object title");
  const service = await f.start([context => {
    const reply = sections(context).dialogue_reply_target;
    assert.match(reply, /ReplyTargetContext.*Live object title.*pending.*Live approval question/s);
    return fauxAssistantMessage("Suggested draft, please confirm using the approval card.");
  }]);
  try {
    const handler = createMentionHandler({ guildId: "guild", allowedReposAt: () => [visible], directChat: new Set(),
      isDedicatedThread: service.isDedicatedThread, isMappedBotMessage: (channel, msg) => !!resolveReplyTargetContext(f.store, channel, msg, [visible]),
      shutdown: new AbortController().signal, onError: assert.fail, fetchMessage: async () => assert.fail("V2 card content is unnecessary"),
      onApproval: async () => assert.fail("plain replies cannot decide approvals"),
      accept: input => service.accept(input.messageId, input.text, input),
    });
    await handler({ guildId: "guild", id: "reply", channelId: "thread", author: { id: "human" }, content: "Please draft an approval",
      type: MessageType.Reply, reference: { channelId: "thread", guildId: "guild", messageId: "card" }, system: false, webhookId: null },
    "bot", { threadParentId: "parent", sendPart: async () => assert.fail() });
    assert.deepEqual(f.errors, []);
    assert.deepEqual(f.sent.map(({ target, text }) => ({ target, text })), [
      { target: "reply", text: "Suggested draft, please confirm using the approval card." },
    ]);
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM approval_audit").get()?.count, 0);
    assert.equal(f.store.approval(approvalId)?.receipt, null);
  } finally { await service.close(); }
  f.db.prepare("UPDATE approvals SET invalidated = 'scope_changed' WHERE approvalId = ?").run(approvalId);
  f.store.mapMessage("approval-edit", "thread", "card", "thread", "v2");
  f.store.upsertPresentationSlot({ ...slot, update_count: 2, updated_at: 2, last_notice_json: JSON.stringify({ ...notice, lifecycle: "invalidated" }) });
  const resolved = resolveReplyTargetContext(f.store, "thread", "card", [visible]);
  assert.equal(resolved?.approval?.status, "invalidated");
  assert.equal(resolved?.lifecycle, "invalidated");

  const handoff = { summary: "Live handoff summary", headline: "Outcome", nextStep: "Review the examples",
    options: [{ id: "a", label: "Read test cases", description: secret }],
    evidence: [{ label: "Decision", url: `https://github.com/${visible}/issues/12`, detail: `</dialogue_reply_target> ${secret}` },
      { label: "Hidden", url: `https://example.test/${secret}` }],
  };
  f.db.prepare(`INSERT INTO phase_handoffs (handoffKey, transactionId, generation, version, phase, status, handoff, created_at)
    VALUES ('handoff', ?, 1, 1, 'review', 'waiting-human', ?, 3)`).run(tx.transactionId, JSON.stringify(handoff));
  f.store.mapMessage("handoff", "thread", "handoff-card", "thread", "v2");
  f.store.upsertPresentationSlot({ ...slot, slot_key: "handoff", message_id: "handoff-card", disposition: "fyi",
    last_notice_json: JSON.stringify({ ...notice, approvalId: undefined, kind: "phase-handoff", phase: "review" }) });
  const projected = resolveReplyTargetContext(f.store, "thread", "handoff-card", [visible], f.secrets)?.handoff;
  assert.equal(projected?.summary, handoff.summary);
  assert.equal(projected?.headline, handoff.headline);
  assert.equal(projected?.nextStep, handoff.nextStep);
  assert.equal(projected?.options?.[0].description, "[REDACTED]");
  assert.equal(projected?.evidence?.[0].url, handoff.evidence[0].url);
  assert.equal(projected?.evidence?.[1].url, undefined);
  let replyProjection = "";
  const followUp = await f.start([context => {
    replyProjection = sections(context).dialogue_reply_target;
    return fauxAssistantMessage("Read the test cases.");
  }]);
  try {
    await followUp.accept("follow-up", "What are the options?", { actualChannelId: "thread", referenceMessageId: "handoff-card" });
    assert.equal(f.sent.at(-1)?.text, "Read the test cases.");
    assert.match(replyProjection, /Outcome.*Review the examples.*Read test cases.*issues\/12/s);
    assert.doesNotMatch(replyProjection, /fixture-opaque/);
    assert.match(replyProjection, /\\u003c\/dialogue_reply_target>/);
    assert.equal(replyProjection.split("</dialogue_reply_target>").length, 2);
  } finally { await followUp.close(); }
});

test("dialogue dispatch limits a parallel tool batch per human turn", async t => {
  const f = fixture(t);
  const calls: string[] = [];
  const tools = dialogueDispatchTools(() => ({
    async dispatch(turn) { calls.push(turn.messageId); return { transactionId: "a".repeat(64) }; },
    recover() { throw new Error("unexpected recovery"); },
  }));
  const batch = (turn: string) => [1, 2, 3].map(n => fauxToolCall("dispatch_repo_task",
    { repository: visible, action: "CONSULT", issueNumber: n, summary: `Consult #${n}` }, { id: `${turn}-consult-${n}` }));
  const checkBatch: FauxResponseFactory = context => {
    const results = context.messages.filter(message => message.role === "toolResult" && message.toolName === "dispatch_repo_task").slice(-3);
    assert.equal(results.length, 3);
    const errors = results.filter(result => result.role === "toolResult" && result.isError);
    assert.equal(errors.length, 1);
    const error = errors[0];
    assert.ok(error.role === "toolResult" && error.content[0]?.type === "text");
    assert.equal(JSON.parse(error.content[0].text).error, "dispatch_turn_limit");
    return fauxAssistantMessage("Two consultations");
  };
  const service = await f.start([context => {
    const tools = context.messages.flatMap(message => message.role === "system" ? message.toolsAdded ?? [] : []);
    const dispatch = tools.find(tool => tool.name === "dispatch_repo_task");
    assert.match(dispatch?.description ?? "", /续派 CONSULT、EXEC 或 ISSUE_CREATE.*parentTransactionId/);
    assert.match(dispatch?.description ?? "", /ISSUE_CREATE 起草新 Issue.*省略已有 Issue 和 PR 编号/);
    return fauxAssistantMessage(batch("first"), { stopReason: "toolUse" });
  }, checkBatch,
    fauxAssistantMessage(batch("next"), { stopReason: "toolUse" }), checkBatch], undefined, undefined, undefined, tools);
  try {
    for (const id of ["first-turn", "next-turn"]) {
      await service.accept(id, "Consult on three issues");
      assert.equal(f.sent.at(-1)?.text, "Two consultations");
      assert.equal(f.db.prepare("SELECT count(*) AS n FROM event_callback_receipts WHERE transactionId = ?")
        .get(`dispatch-limit:dialogue:${id}`)?.n, 2);
    }
    assert.deepEqual(calls, ["first-turn", "first-turn", "next-turn", "next-turn"]);
  } finally { await service.close(); }
});

test("Beijing bucket starts and previous starts follow all eight local boundaries", () => {
  const clock = createBucketClock();
  const starts = ["2026-01-31T14:00:00Z", "2026-01-31T16:00:00Z", "2026-02-01T00:00:00Z", "2026-02-01T04:00:00Z",
    "2026-02-01T06:00:00Z", "2026-02-01T08:00:00Z", "2026-02-01T10:00:00Z", "2026-02-01T12:00:00Z", "2026-02-01T14:00:00Z"];
  const labels = ["00:00 至 08:00", "08:00 至 12:00", "12:00 至 14:00", "14:00 至 16:00", "16:00 至 18:00", "18:00 至 20:00", "20:00 至 22:00", "22:00 至 24:00"];
  for (let i = 1; i < starts.length; i++) {
    const at = Date.parse(starts[i]);
    assert.equal(clock.bucketWindowStart(at - 1), starts[i - 1]);
    assert.equal(clock.bucketWindowStart(at), starts[i]);
    assert.equal(clock.previousBucketWindowStart(at), starts[i - 1]);
    assert.equal(clock.label(at), `${labels[i - 1]}（UTC+8）`);
  }
  const fractional = createBucketClock({ timezone: "Asia/Kolkata", boundaries: [0, 12] });
  assert.equal(fractional.bucketWindowStart(Date.parse("2026-02-01T07:00:00Z")), "2026-02-01T06:30:00Z");
});

function admitPending(f: ReturnType<typeof fixture>, id: string, repo = visible) {
  const route = intent();
  return f.store.admit({ ...route, envelope: { ...route.envelope!, repository: repo, transactionId: id, requestId: `request-${id}` } }, "/fixture");
}

test("a new natural window seeds the complete scoped unfinished ledger and the preceding conversation", async t => {
  const f = fixture(t);
  for (let i = 0; i < 15; i++) admitPending(f, `pending-${i}`);
  admitPending(f, "other-repo", privateRepo);
  admitPending(f, "finished");
  admitPending(f, "abandoned");
  f.db.exec(`UPDATE transactions SET status = 'completed' WHERE transactionId = 'finished';
    UPDATE transactions SET status = 'cancelled' WHERE transactionId = 'abandoned';
    UPDATE transactions SET status = 'waiting-human', waitingReason = 'Confirm scope' WHERE transactionId = 'pending-14'`);
  const clock = ["2026-01-31T16:05:00Z", "2026-02-01T00:01:00Z", "2026-02-01T04:01:00Z", "2026-02-01T06:01:00Z"];
  const observed: Record<string, string>[] = [];
  const service = await f.start(clock.map((_, i) => (context: Parameters<FauxResponseFactory>[0]) => {
    observed.push(sections(context));
    return fauxAssistantMessage(`reply window ${i}`);
  }), undefined, undefined, undefined, undefined, { timezone: "Asia/Shanghai", boundaries: [0, 8, 12, 14, 16, 18, 20, 22] });
  try {
    for (const [i, time] of clock.entries()) {
      f.setTime(time);
      await service.accept(`message-${i}`, `ask in window ${i}`);
    }
    assert.deepEqual(f.errors, []);
    assert.equal(observed.length, clock.length);
    for (const [i, projection] of observed.entries()) {
      const items = JSON.parse(projection.dialogue_unfinished.split("\n").find(line => line.startsWith("["))!);
      assert.deepEqual(items.map((row: { transactionId: string }) => row.transactionId).sort(), Array.from({ length: 15 }, (_, j) => `pending-${j}`).sort());
      assert.equal(items.find((row: { transactionId: string }) => row.transactionId === "pending-14").waitingReason, "Confirm scope");
      if (i === 0) assert.equal(projection.dialogue_rollover, undefined);
      else assert.match(projection.dialogue_rollover, new RegExp(`ask in window ${i - 1}.*reply window ${i - 1}`, "s"));
    }
  } finally { await service.close(); }
});

test("rollover sweeps before reminders, reconciles lost receipts across restarts and keeps nighttime reminders", async t => {
  const f = fixture(t);
  admitPending(f, "visible-tx");
  admitPending(f, "other-repo", privateRepo);
  admitPending(f, "human-tx");
  admitPending(f, "approval-tx");
  f.db.exec(`UPDATE transactions SET status = 'completed' WHERE transactionId IN ('human-tx', 'approval-tx');
    UPDATE transactions SET status = 'waiting-human' WHERE transactionId = 'other-repo'`);
  const signal = new AbortController().signal;
  const sent: { channel: string; content: string }[] = [];
  let swept = 0;
  let loseFirstReceipt = true;
  function start() {
    return createBucketRollover({ store: f.store, channels: new Map([["parent", { repos: [visible] }]]), secrets: f.secrets,
      sweep: async () => { swept++; }, onError: error => f.errors.push(error), port: {
        async find(channel, marker) { assert.equal(channel, "parent"); return sent.find(row => row.content.endsWith(marker)) ? "found" : undefined; },
        async send(channel, content) {
          assert.ok(swept > 0);
          sent.push({ channel, content });
          if (loseFirstReceipt) { loseFirstReceipt = false; throw new Error("Discord response lost"); }
          return `sent-${sent.length}`;
        },
      } });
  }
  f.setTime("2026-02-01T04:00:00Z");
  await start()(signal);
  assert.equal(f.errors.length, 1);
  assert.equal(sent.length, 1);
  f.reopen();
  let tick = start();
  await Promise.all([tick(signal), tick(signal)]);
  assert.equal(swept, 2);
  assert.equal(sent.length, 1);
  f.setTime("2026-02-01T06:00:00Z");
  await tick(signal);
  assert.equal(swept, 3);
  assert.equal(sent.length, 1);
  f.db.exec("UPDATE transactions SET queue_block_reason = 'slots_full' WHERE transactionId = 'visible-tx'");
  f.setTime("2026-02-01T08:00:00Z");
  await tick(signal);
  assert.match(sent[1].content, /16:00 至 18:00（UTC\+8）.*排队中 1/s);
  f.db.prepare("UPDATE transactions SET status = 'waiting-human', waitingReason = ? WHERE transactionId = 'human-tx'")
    .run(`确认范围 ${"字".repeat(48)} ${secret}`);
  f.db.exec("UPDATE transactions SET status = 'waiting-approval', waitingReason = '批准范围' WHERE transactionId = 'approval-tx'");
  f.setTime("2026-02-01T14:00:00Z");
  await tick(signal);
  f.setTime("2026-02-01T16:00:00Z");
  await tick(signal);
  assert.equal(sent.length, 4);
  assert.match(sent[3].content, /^2 项事务需要人工处理。.*00:00 至 08:00（UTC\+8）.*等待人工.*确认范围.*等待审批.*批准范围.*`\/inbox`.*运行概况.*排队中 1 项/s);
  assert.match(sent[3].content, /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(sent), /other-repo|owner\/private|fixture-opaque/);
  f.reopen();
  tick = start();
  await tick(signal);
  assert.equal(sent.length, 4);
  f.db.exec("UPDATE transactions SET status = 'completed' WHERE repository = 'owner/visible'");
  f.setTime("2026-02-02T00:00:00Z");
  await tick(signal);
  assert.equal(sent.length, 4, "a channel with no unfinished transactions stays silent");
  assert.equal(f.db.prepare("SELECT count(*) AS count FROM dialogue_buckets").get()?.count, 0);
});

test("legacy migration preserves transactions, hourly buckets and message mappings across repeated opens", t => {
  const f = fixture(t);
  f.store.admit(intent(), "/fixture");
  f.store.mapMessage("existing", "parent", "old-message");
  f.db.exec(`INSERT INTO hourly_buckets VALUES ('2026-02-01T09:00:00Z', 2, 3, 4);
    DROP TABLE dialogue_turns; DROP TABLE dialogue_buckets; DROP TABLE bucket_channel_reminders; DROP TABLE dialogue_threads; DROP INDEX discord_message_mappings_target`);
  for (let i = 0; i < 2; i++) {
    f.reopen();
    assert.equal(f.store.mapping("existing")?.message_id, "old-message");
    assert.equal(f.store.transaction("fixture-tx")?.objectTitle, "Live object title");
    assert.equal(f.db.prepare("SELECT ledger_version FROM hourly_buckets").get()?.ledger_version, 3);
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM dialogue_turns").get()?.count, 0);
    assert.deepEqual(f.db.prepare("PRAGMA index_info(discord_message_mappings_target)").all().map(row => row.name), ["channel_id", "message_id"]);
    f.store.registerDialogueThread("dedicated", "guild", "parent");
    f.store.registerDialogueThread("dedicated", "guild", "other");
    assert.equal(f.store.isDedicatedDialogueThread("dedicated", "guild", "parent"), true);
    assert.equal(f.store.isDedicatedDialogueThread("dedicated", "guild", "other"), false);
    assert.equal(f.store.isDedicatedDialogueThread("dedicated", "other-guild", "parent"), false);
  }
});

test("loopback console lists dialogue buckets and pages isolated, redacted Pi transcripts and Raw JSON", async t => {
  const f = fixture(t);
  const service = await f.start([fauxAssistantMessage(`Assistant ${splitSecret}`), fauxAssistantMessage("private other transcript")]);
  try {
    await service.accept("one", "User " + secret);
    await service.accept("two", "another channel", { parentChannelId: "other", actualChannelId: "other" });
  } finally { await service.close(); }
  const web = await startWebConsole({ stateDir: f.directory, statePath: f.piPath, host: "127.0.0.1", port: 0,
    requireViewerAuth: false, redactionSecrets: [secret] });
  try {
    const base = `http://127.0.0.1:${web.port}/v1/view`;
    const snapshot = await fetch(base + "/snapshot").then(r => r.json());
    assert.deepEqual(snapshot.dialogueBuckets.map((bucket: { parentChannelId: string }) => bucket.parentChannelId), ["other", "parent"]);
    const firstPage = await fetch(base + "/dialogue-buckets?limit=1").then(r => r.json());
    assert.equal(firstPage.items.length, 1);
    assert.ok(firstPage.nextCursor);
    const { ref } = snapshot.dialogueBuckets[1];
    const response = await fetch(`${base}/dialogue-buckets/${ref}/transcript`);
    assert.equal(response.status, 200);
    const transcript = await response.json();
    assert.match(JSON.stringify(transcript.items), /User \[REDACTED\]/);
    assert.match(JSON.stringify(transcript.items), /Assistant \[REDACTED\]/);
    assert.doesNotMatch(JSON.stringify(transcript), /fixture-|private other transcript/);
    const assistant = transcript.items.find((item: { role: string }) => item.role === "assistant");
    assert.ok(assistant?.rawUrl);
    const raw = await fetch(new URL(assistant.rawUrl, base)).then(r => r.text());
    assert.match(raw, /Assistant \[REDACTED\]/);
    assert.doesNotMatch(raw, /fixture-/);
    assert.equal((await fetch(`${base}/dialogue-buckets/${ref}/transcript`, { method: "POST" })).status, 405);
  } finally { await web.close(); }
});

test("dialogue replies pass the human guard, repair one style issue and drop links the turn never observed", async t => {
  const f = fixture(t);
  const service = await f.start([
    () => fauxAssistantMessage("范围已确认——可以继续。"),
    () => fauxAssistantMessage("范围已确认，可以继续。"),
    () => fauxAssistantMessage("详见 [外部记录](<https://evil.example.test/steal>)。"),
  ]);
  try {
    await service.accept("guarded", "确认范围了吗");
    await service.accept("unverifiable", "还有别的记录吗");
    assert.deepEqual(f.sent.map(({ text }) => text), ["范围已确认，可以继续。", "（已移除 1 条未核验链接）"]);
    assert.doesNotMatch(JSON.stringify(f.sent), /evil\.example\.test/);
    assert.equal(f.errors.length, 0);
  } finally { await service.close(); }
});
