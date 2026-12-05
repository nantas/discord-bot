import assert from "node:assert/strict";
import test from "node:test";
import { ComponentType, MessageFlags, type Client } from "discord.js";
import { approvalButtons, discordPresentationPort, renderNoticePayload } from "./durable_discord.ts";
import { parseHandoff } from "./durable_handoff.ts";
import { noticeDisposition, notifySummary, objectMeta, waitingReasonText, type HumanNotice } from "./durable_notice.ts";
import type { RouteIntent } from "./event_store.ts";

const object = objectMeta({ repository: { id: 12, fullName: "fixture/repo" }, object: { kind: "issue", number: 42 } }, "检查标题");
const marker = "m:0123456789ab";
const id = "a".repeat(64);
const sha = "d".repeat(40);
const handoff = { summary: `检查结果 ${sha}\ngit log --all`, nextStep: "运行验收", options: [1, 2, 3, 4].map(n => ({ id: `option${n}`, label: "选".repeat(40) })) };

test("Handoff v1.1 optional fields validate code points and bounds", () => {
  assert.deepEqual(parseHandoff({ summary: "旧协议" }), { summary: "旧协议" });
  const valid = { summary: "范围", headline: "😀".repeat(140), blockedBy: Array(5).fill("甲".repeat(160)), nextStep: "人".repeat(240), intent: "deferred" };
  assert.deepEqual(parseHandoff(valid), valid);
  for (const fields of [{ headline: valid.headline + "a" }, { blockedBy: [...valid.blockedBy, "x"] }, { blockedBy: ["x".repeat(161)] }, { blockedBy: [null] }, { intent: "approve" }, { nextStep: "x".repeat(241) }]) assert.equal(parseHandoff({ ...valid, ...fields }), undefined);
});

test("notice disposition, waiting guidance and filtering", () => {
  assert.deepEqual(noticeDisposition("phase-handoff", {summary:"以后进行", intent:"deferred"}), {disposition:"fyi",badge:"已暂缓"});
  assert.deepEqual(noticeDisposition("phase-handoff", { summary: "x", intent: "action", blockedBy: ["依赖"] }), { disposition: "fyi", badge: "已暂缓 · 前置未结案" });
  assert.equal(noticeDisposition("phase-handoff", { summary: "x", intent: "action" }).disposition, "action");
  assert.equal(noticeDisposition("phase-handoff", { summary: "x" }).disposition, "fyi");
  assert.match(waitingReasonText("worktree_unavailable"), /工作树.*重试/);
  assert.match(waitingReasonText("workflow_binding_changed"), /工作流/);
  const summary = (name: string, action: string, changeSummary?: string) => notifySummary({ event: { name, action }, state: { kind: "issue" }, changeSummary } as RouteIntent);
  assert.equal(summary("issue_comment", "edited"), null);
  for (const action of ["field_added", "field_removed", "field_updated", "edited"]) {
    assert.equal(summary("issues", action), null);
    assert.equal(summary("issues", action, "阶段变更"), "阶段变更");
  }
  assert.equal(summary("issues", "opened"), "议题已创建");
});

test("V2 payloads respect Discord field, button, color and notification constraints", () => {
  for (const [kind, disposition, color] of [["approval", "decide", 0xF59E0B], ["blocker", "recover", 0xEF4444], ["phase-handoff", "action", 0x3B82F6], ["notify", "fyi", 0x6B7280]] as const) {
    const notice: HumanNotice = { kind, disposition, object, lifecycle: "open", badge: "徽标", summary: handoff.summary, handoff, transactionId: id, ...kind === "approval" && { approvalId: id } };
    const input = { content: "日志摘要", card: { notice, marker, count: 2, mentionUsers: ["123"] }, components: kind === "approval" ? approvalButtons({ approvalId: id, version: 1, receipt: null, invalidated: null, handoff }) : undefined };
    for (const lifecycle of ["resolved","invalidated","superseded"] as const) {
      const closed = renderNoticePayload({...input,card:{...input.card,notice:{...notice,lifecycle}}},true);
      assert.equal(JSON.parse(JSON.stringify(closed)).components[0].accent_color,0x6B7280);
    }
    const payload = renderNoticePayload(input);
    assert.ok(!("content" in payload) && !("embeds" in payload));
    assert.equal(payload.flags, MessageFlags.IsComponentsV2 | (["action", "fyi"].includes(disposition) ? MessageFlags.SuppressNotifications : 0));
    assert.equal(payload.components![0].type, ComponentType.Container);
    const json = JSON.stringify(payload);
    assert.match(json, new RegExp(`"accent_color":${color}`));
    assert.match(json, /已合并 2 次更新/);
    assert.match(json, /打开 Issue/);
    assert.match(json, /repo#42 检查标题/);
    assert.doesNotMatch(json, new RegExp(`${sha}|git log`));
    assert.deepEqual(renderNoticePayload(input, true).allowed_mentions, { parse: [] });
    if (kind === "approval") {
      const components = JSON.parse(json).components[0].components;
      const rows = components.filter((c: { type: number }) => c.type === ComponentType.ActionRow);
      assert.deepEqual(rows.map((r: { components: unknown[] }) => r.components.length), [5, 1]);
      assert.ok(rows[0].components.every((b: { label: string }) => b.label.length <= 34));
      assert.equal(rows[1].components[0].custom_id, `detail:approval:${id}`);
    }
  }
});

test("tool-prefixed titles, options and actionable instructions remain readable", () => {
  const notice: HumanNotice = {kind:"phase-handoff", disposition:"action", badge:"待你实操", lifecycle:"open",
    object:{...object,title:"git worktree cleanup on crash"}, summary:"检查", handoff:{summary:"检查", nextStep:"gh pr review #42",
      blockedBy:["  "], question:"\t", gate:"git review", options:[{id:"a",label:"npm test",description:"node report"}]}};
  const json = JSON.stringify(renderNoticePayload({content:"",card:{notice,marker,count:1}}));
  for (const value of ["git worktree cleanup on crash", "**下一步** gh pr review #42", "npm test", "node report", "git review"]) assert.ok(json.includes(value),value);
  assert.doesNotMatch(json,/\*\*前置阻塞\*\*|\*\*问题\*\*/);
  notice.handoff!.nextStep = "  ";
  assert.doesNotMatch(JSON.stringify(renderNoticePayload({content:"",card:{notice,marker,count:1}})),/\*\*下一步\*\*/);
});

test("history reconciles markers in owned nested TextDisplays and legacy plain text", async () => {
  const old = "a".repeat(24);
  const rest = { get: async () => [{ id: "foreign", author: { id: "other" }, content: marker }, { id: "card", author: { id: "bot" }, components: [{ components: [{ components: [{ content: `-# note · ${marker}` }] }] }] }, { id: "old", author: { id: "bot" }, content: `legacy\n\n-# ${old}` }] };
  const port = discordPresentationPort({ user: { id: "bot" }, rest } as unknown as Client);
  assert.equal(await port.find("channel", marker, 0), "card");
  assert.equal(await port.find("channel", old, 0), "old");
});
