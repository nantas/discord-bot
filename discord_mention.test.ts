import assert from "node:assert/strict";
import test from "node:test";
import { ApplicationCommandType, MessageReferenceType, MessageType } from "discord.js";
import { createMentionHandler, messageStatePath, parseApprovalMention, removeLegacyAskCommand } from "./discord_mention.ts";
import type { DialogueInput } from "./dialogue_bucket.ts";

test("approval mention commands bind the mentioned bot and cap optional or required text", () => {
  const approvalId = "a".repeat(64);
  for (const decision of ["approve", "reject", "reply"] as const) {
    const command = `<@!${botId}> ${decision} ${approvalId}`;
    const reason = "x".repeat(1000);
    assert.deepEqual(parseApprovalMention(`${command} ${reason}`, botId), { decision, approvalId, reason });
    assert.equal(parseApprovalMention(`${command} ${reason}x`, botId), undefined);
    assert.equal(parseApprovalMention(`${command} a\0b`, botId), undefined);
    assert.equal(parseApprovalMention(`prefix ${command} x`, botId), undefined);
    assert.equal(parseApprovalMention(`${command} x`, "999"), undefined);
    assert.equal(parseApprovalMention(command, botId)?.decision, decision === "reply" ? undefined : decision);
  }
  assert.equal(parseApprovalMention(`<@${botId}> reply ${approvalId}   `, botId), undefined);
  for (const size of [8, 63]) assert.equal(parseApprovalMention(`<@${botId}> reply ${approvalId.slice(0,size)} x`, botId)?.approvalId, approvalId.slice(0,size));
  for (const invalid of [approvalId.slice(0,7), `${approvalId}a`, "abcDEF12"]) assert.equal(parseApprovalMention(`<@${botId}> reply ${invalid} x`, botId), undefined);
  assert.equal(parseApprovalMention(`<@${botId}> reply ${approvalId}\nx`, botId), undefined);
});


const botId = "99";
const guildId = "guild";
const parent = "main";
const human = { id: "42", bot: false };
const routes = [
  { name: "main mention", text: "<@99> question", accepted: true },
  { name: "plain main", text: "question" },
  { name: "main reply to bot", target: "bot", accepted: true },
  { name: "main reply to V2 mapped bot", target: "card", accepted: true },
  { name: "main reply to user", target: "human" },
  { name: "main forward", target: "bot", forward: true },
  { name: "direct chat", direct: true, accepted: true },
  { name: "direct chat ignores other human", direct: true, other: true },
  { name: "direct chat ignores aside", direct: true, text: " // note" },
  { name: "explicit bot mention with a human mention", direct: true, other: true, text: "<@99> question", accepted: true },
  { name: "daily plain even with directChat", thread: "daily", direct: true },
  { name: "daily mention", thread: "daily", text: "<@!99> question", accepted: true },
  { name: "daily reply", thread: "daily", target: "bot", accepted: true },
  { name: "dedicated plain", thread: "dedicated", accepted: true },
  { name: "dedicated plain ignores other human", thread: "dedicated", other: true },
  { name: "dedicated // is conversation", thread: "dedicated", text: "// note", accepted: true },
  { name: "unconfigured channel", outside: true, text: "<@99> question" },
  { name: "no user text", text: "<@99>" },
];
for (const route of routes) test("dialogue trigger: " + route.name, async () => {
  const actual = route.thread ?? (route.outside ? "outside" : parent);
  const seen: DialogueInput[] = [];
  const handler = createMentionHandler({ guildId, allowedReposAt: id => id === parent ? ["owner/project"] : undefined,
    directChat: new Set(route.direct ? [parent] : []), isDedicatedThread: id => id === "dedicated",
    isMappedBotMessage: (_channel, id) => id === "card", shutdown: new AbortController().signal, onError: assert.fail,
    async fetchMessage(channelId, id) {
      assert.notEqual(id, "card", "a persisted exact card is authoritative without its Discord content");
      return { id, channelId, author: { id: id === "bot" ? botId : human.id }, system: false, webhookId: null,
        content: "", reference: null, type: MessageType.Default };
    },
    async accept(input) { seen.push(input); },
  });
  const text = (route.text ?? "question") + (route.other ? " <@42>" : "");
  await handler({ id: "inbound", author: { id: "12", bot: false }, channelId: actual, guildId, content: text,
    mentionedUsers: route.other ? [human] : [], system: false, webhookId: null,
    type: route.target ? MessageType.Reply : MessageType.Default,
    reference: route.target ? { channelId: actual, guildId, messageId: route.target,
      type: route.forward ? MessageReferenceType.Forward : MessageReferenceType.Default } : null,
  }, botId, { threadParentId: route.thread ? parent : undefined, sendPart: async () => assert.fail() });
  if (!route.accepted) assert.deepEqual(seen, []);
  else assert.deepEqual(seen, [{ guildId, parentChannelId: parent, actualChannelId: actual, messageId: "inbound",
    authorId: "12", text: text.replace(/<@!?99>/g, "").trim(), referenceMessageId: route.target, allowedRepos: ["owner/project"] }]);
});

test("legacy cleanup removes only the guild chat input /ask and is idempotent", async () => {
  const deleted: string[] = [];
  const existing = new Map([
    ["legacy", { name: "ask", type: ApplicationCommandType.ChatInput, delete: async () => { deleted.push("legacy"); existing.delete("legacy"); } }],
    ["other", { name: "help", type: ApplicationCommandType.ChatInput, delete: async () => assert.fail("help must remain") }],
    ["context", { name: "ask", type: ApplicationCommandType.Message, delete: async () => assert.fail("context command must remain") }],
  ]);
  const onError = (error: unknown) => assert.fail(String(error));
  const fetchCommands = async () => existing;
  await removeLegacyAskCommand(fetchCommands, onError);
  await removeLegacyAskCommand(fetchCommands, onError);
  assert.deepEqual(deleted, ["legacy"]);
  assert.deepEqual([...existing.keys()], ["other", "context"]);
  await removeLegacyAskCommand(async () => new Map(), onError);
});

test("legacy cleanup logs fetch and delete failures without throwing", async () => {
  const failures: unknown[] = [];
  const onError = (error: unknown) => { failures.push(error); };
  const fetchError = new Error("fetch failed");
  const deleteError = new Error("delete failed");
  await removeLegacyAskCommand(async () => { throw fetchError; }, onError);
  await removeLegacyAskCommand(async () => new Map([
    ["legacy", { name: "ask", type: ApplicationCommandType.ChatInput, delete: async () => { throw deleteError; } }],
    ["other", { name: "help", type: ApplicationCommandType.ChatInput, delete: async () => assert.fail("help must remain") }],
  ]), onError);
  assert.deepEqual(failures, [fetchError, deleteError]);
});

test("derives a message SQLite path only once and preserves the in-memory SQLite token", () => {
  assert.equal(messageStatePath(":memory:"), ":memory:");
  assert.equal(messageStatePath("discord-ask.sqlite3"), "discord-ask.messages.sqlite3");
  assert.equal(messageStatePath("/state/custom.messages.sqlite3"), "/state/custom.messages.sqlite3");
  assert.equal(messageStatePath("/state/custom.sqlite3"), "/state/custom.messages.sqlite3");
  assert.equal(messageStatePath("/state/custom"), "/state/custom.messages.sqlite3");
  assert.equal(messageStatePath("/state/custom.db"), "/state/custom.db.messages.sqlite3");
});
