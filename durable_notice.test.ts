import assert from "node:assert/strict";
import test from "node:test";
import { ComponentType, MessageFlags, Routes, type Client } from "discord.js";
import { approvalButtons, discordPresentationPort, renderNoticePayload } from "./durable_discord.ts";
import { noticeDisposition, objectMeta, waitingReasonText, type HumanNotice } from "./durable_notice.ts";

const object = objectMeta({ repository: { id: 12, fullName: "fixture/repo" }, object: { kind: "issue", number: 42 } }, "检查标题");
const marker = "m:0123456789ab";
const id = "a".repeat(64);
const sha = "d".repeat(40);
const handoff = { summary: `检查结果 ${sha}\ngit log --all`, nextStep: "运行验收", options: [1, 2, 3, 4].map(n => ({ id: `option${n}`, label: "选".repeat(40) })) };

test("Discord channel lookup distinguishes unavailable threads from transient errors", async () => {
  const signal = new AbortController().signal;
  const thread = { id: "82", guild_id: "42", parent_id: "81", type: 11 };
  let result: unknown;
  let error: unknown;
  const rest = { get: async (route: string, options: unknown) => {
    assert.equal(route, Routes.channel("82"));
    assert.deepEqual(options, { signal });
    if (error) throw error;
    return result;
  } };
  const port = discordPresentationPort({ rest } as unknown as Client);
  for (const type of [10, 11, 12]) {
    for (const thread_metadata of [{}, { archived: true }, { locked: true }]) {
      result = { ...thread, type, thread_metadata };
      assert.deepEqual(await port.channel!("82", signal), { id: "82", guildId: "42", parentId: "81", isThread: true,
        available: !thread_metadata.archived && !thread_metadata.locked });
    }
  }
  result = { id: "82", type: 0 };
  assert.deepEqual(await port.channel!("82", signal), { id: "82", guildId: undefined, parentId: undefined, isThread: false, available: true });
  for (const failure of [{ status: 404 }, { status: 403 }, { code: 10003 }, { code: 50001 }, { code: 50013 }, { code: 50083 }]) {
    error = failure;
    assert.equal(await port.channel!("82", signal), undefined);
  }
  for (const failure of [{ status: 500 }, new Error("disconnected"), new DOMException("Aborted", "AbortError")]) {
    error = failure;
    await assert.rejects(port.channel!("82", signal), received => received === failure);
  }
});

test("history reconciles markers in owned nested TextDisplays and legacy plain text", async () => {
  const old = "a".repeat(24);
  const rest = { get: async () => [{ id: "foreign", author: { id: "other" }, content: marker }, { id: "card", author: { id: "bot" }, components: [{ components: [{ components: [{ content: `-# note · ${marker}` }] }] }] }, { id: "old", author: { id: "bot" }, content: `legacy\n\n-# ${old}` }] };
  const port = discordPresentationPort({ user: { id: "bot" }, rest } as unknown as Client);
  assert.equal(await port.find("channel", marker, 0), "card");
  assert.equal(await port.find("channel", old, 0), "old");
});

test("a 2400-character narrative preserves the full approval draft and mentions within Discord's budget", () => {
  const prefix = "目标仓库 fixture/repo\n标题 审查草案\n";
  const preview = `${prefix}${"文".repeat(2200 - prefix.length - "\n终。".length)}\n终。`;
  assert.equal(preview.length, 2200);
  const mentionUsers = Array.from({ length: 20 }, (_, index) => (1_000_000_000_000_000_000n + BigInt(index)).toString());
  const notice: HumanNotice = { kind: "approval", ...noticeDisposition("approval"), lifecycle: "open", object,
    approvalId: id, summary: "请核对草案。", approvalPreview: preview, presentedBody: "字".repeat(2400) };
  for (const approvalPreview of [preview, `**草案预览**\n${preview}`]) {
    const payload = renderNoticePayload({ content: "", card: { notice: { ...notice, approvalPreview }, marker, count: 1, mentionUsers } });
    const rows = JSON.parse(JSON.stringify(payload)).components[0].components as { content?: string; components?: { content?: string }[] }[];
    const text = rows.flatMap(row => [row.content ?? "", ...(row.components ?? []).map(child => child.content ?? "")]).join("");
    assert.ok(text.includes(`**草案预览**\n${preview}`));
    assert.equal(text.match(/\*\*草案预览\*\*/g)?.length, 1);
    assert.deepEqual([...text.matchAll(/<@(\d+)>/g)].map(match => match[1]), mentionUsers);
    assert.ok(text.length <= 4000);
  }
});

test("a transaction halted by the retired legacy runtime explains the v2 cutover instead of offering recovery", () => {
  assert.match(waitingReasonText("legacy_runtime_retired"), /退役/);
});
