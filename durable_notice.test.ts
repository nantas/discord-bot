import assert from "node:assert/strict";
import test from "node:test";
import { ComponentType, MessageFlags, Routes, type Client } from "discord.js";
import { approvalButtons, discordPresentationPort, renderNoticePayload } from "./durable_discord.ts";
import { parseHandoff } from "./durable_handoff.ts";
import { consultFailureSummary, discordRequestTitle, noticeDisposition, noticeSummary, notifySummary, objectMeta, sanitizeControlPlaneText, waitingReasonLabel, waitingReasonText, consultFailurePhase, type HumanNotice } from "./durable_notice.ts";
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
  assert.match(waitingReasonText("worktree_unavailable"), /工作目录无法打开.*允许的位置.*重试/);
  assert.match(waitingReasonText("workflow_binding_changed"), /工作流/);
  assert.match(waitingReasonText("protocol_revision_drifted"), /受信协议.*远端基线变化.*重新授权/);
  assert.equal(waitingReasonLabel("protocol_revision_drifted"), waitingReasonText("protocol_revision_drifted"));
  assert.match(consultFailureSummary("protocol_revision_drifted"), /^只读咨询没有返回结果。受信协议.*原事务不能恢复.*重新发起.*发起新的咨询/);
  const summary = (name: string, action: string, changeSummary?: string) => notifySummary({ event: { name, action }, state: { kind: "issue" }, changeSummary } as RouteIntent);
  assert.equal(summary("issue_comment", "edited"), null);
  for (const action of ["field_added", "field_removed", "field_updated", "edited"]) {
    assert.equal(summary("issues", action), null);
    assert.equal(summary("issues", action, "阶段变更"), "阶段变更");
  }
  assert.equal(summary("issues", "opened"), "议题已创建");
});

test("consultation failure renders a gray notice with retry guidance and no recovery controls", () => {
  const summary = consultFailureSummary("runner_status_unknown:private-terminal-reference");
  const handoff = { intent: "info" as const, summary };
  const notice: HumanNotice = { kind: "phase-handoff", object, lifecycle: "open", ...noticeDisposition("phase-handoff", handoff, consultFailurePhase),
    summary, handoff, transactionId: id, phase: consultFailurePhase };
  const payload = renderNoticePayload({ content: summary, card: { notice, marker, count: 1 } });
  const container = payload.components?.[0];
  assert.ok(container?.type === ComponentType.Container);
  assert.equal(container.accent_color, 0x6B7280);
  assert.match(JSON.stringify(container), /⚪ 咨询未完成/);
  assert.match(JSON.stringify(container), /只读咨询没有返回结果。无法确认后台处理进程状态.*发起新的咨询/);
  const footer = container.components.at(-1);
  assert.equal(footer && "content" in footer && footer.content, `-# 咨询未完成 · \`${id.slice(0, 8)}\` · 首次发布 · ${marker}`);
  assert.doesNotMatch(JSON.stringify(container), /private-terminal-reference|恢复|批准|阶段交接/);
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

test("Discord request titles keep the first sentence and at most 48 Unicode code points", () => {
  assert.equal(discordRequestTitle(" \r\n  查看  结果。然后调整\n补充说明", "CONSULT"), "[CONSULT] 查看 结果");
  for (const boundary of ["。", "！", "？", "!", "?", "."]) {
    assert.equal(discordRequestTitle(`First sentence${boundary} Second sentence`), "First sentence");
  }
  assert.equal(discordRequestTitle("Read durable_discord.ts and v1.1 first. Then reply", "REVIEW"),
    "[REVIEW] Read durable_discord.ts and v1.1 first");
  assert.equal(discordRequestTitle("Read v1.1. This continues"), "Read v1.1");
  const spoofed = discordRequestTitle("[EXEC] Check the release", "CONSULT");
  assert.equal(spoofed, "[CONSULT] [EXEC] Check the release");
  assert.equal(discordRequestTitle(spoofed), spoofed);
  assert.equal(discordRequestTitle(spoofed, "CONSULT"), spoofed);
  assert.equal(discordRequestTitle("[CONSULT]word", "CONSULT"), "[CONSULT] word");
  for (const title of ["[CONSULT] 发布评估", "[CONSULT]发布评估"]) {
    assert.equal(discordRequestTitle(title, "CONSULT"), "[CONSULT] 发布评估");
  }
  assert.equal(discordRequestTitle("Review PR #42. Then deploy.", "CONSULT"), "[CONSULT] Review PR #42");
  assert.equal(discordRequestTitle("1. First item. Second item.", "CONSULT"), "[CONSULT] 1. First item");
  for (const action of ["CONSULT", "REVIEW", "EXEC", "ISSUE_CREATE"]) {
    const short = discordRequestTitle("😀".repeat(49), action);
    assert.equal(short, `[${action}] ${"😀".repeat(47)}…`);
    assert.equal(discordRequestTitle(short, action), short);
    assert.equal(discordRequestTitle(short), short);
  }
  assert.equal(discordRequestTitle("😀".repeat(48)), "😀".repeat(48));
  assert.equal(discordRequestTitle("  \n  ", "EXEC"), "[EXEC]");
  assert.equal(discordRequestTitle(null, "NOTIFY"), "");
  assert.equal(discordRequestTitle(undefined), "");
});

test("Discord request cards shorten legacy titles and reference the source only on sends", async () => {
  const ref = { repository: { id: 0, fullName: "fixture/repo" },
    object: { kind: "discord_request", number: 0, sourceMessageUrl: "https://discord.com/channels/42/81/803" } } as const;
  const title = "检查发版。剩余任务说明\n下一行";
  const object = objectMeta(ref, title, "CONSULT");
  assert.equal(object.title, "[CONSULT] 检查发版");
  assert.equal(objectMeta(ref).title, null);
  const notice: HumanNotice = { kind: "phase-handoff", disposition: "fyi", lifecycle: "open", badge: "仅知会",
    object: { ...object, title }, summary: "审核完成", requestSummary: title };
  assert.equal(noticeSummary(notice).split("\n")[0], "仅知会 · fixture/repo · Discord 检查发版");
  const input = { content: "", card: { notice: { ...notice, object }, marker, count: 1 }, replyTo: { messageId: "803" } };
  const payload = renderNoticePayload(input);
  assert.deepEqual(payload.message_reference, { message_id: "803", fail_if_not_exists: false });
  const [header, , body] = JSON.parse(JSON.stringify(payload)).components[0].components;
  assert.equal(header.components[0].content, "### ⚪ 仅知会 · repo · Discord [CONSULT] 检查发版");
  assert.equal(body.content, `审核完成\n**任务说明** ${title}`);
  const legacy = renderNoticePayload({ ...input, card: { ...input.card, notice } });
  assert.equal(JSON.parse(JSON.stringify(legacy)).components[0].components[0].components[0].content,
    "### ⚪ 仅知会 · repo · Discord 检查发版");
  const duplicate = renderNoticePayload({ ...input, card: { ...input.card, notice: { ...notice, requestSummary: " 审核完成 " } } });
  assert.equal(JSON.parse(JSON.stringify(duplicate)).components[0].components[2].content, "审核完成");
  assert.ok(!("message_reference" in renderNoticePayload(input, true)));

  const calls: unknown[] = [];
  const signal = new AbortController().signal;
  const rest = {
    post: async (route: string, options: unknown) => { calls.push([route, options]); return { id: "804" }; },
    patch: async (route: string, options: unknown) => { calls.push([route, options]); },
  };
  const port = discordPresentationPort({ rest } as unknown as Client);
  assert.equal(await port.send("81", input, "nonce", signal), "804");
  await port.edit("81", "804", input, signal);
  assert.deepEqual(calls, [
    [Routes.channelMessages("81"), { body: { ...payload, nonce: "nonce", enforce_nonce: true }, signal }],
    [Routes.channelMessage("81", "804"), { body: renderNoticePayload(input, true), signal }],
  ]);
});

test("completed CONSULT renders a multiline answer and redacted evidence in one Discord card", () => {
  const secret = "fake-consult-credential";
  const summary = `Release is ready.\r\n\r\n\r\n- Read \`src/release.ts\`\r\n\`\`\`sh\r\ngit status\r\n\`\`\`\r\n- Proof: ${secret}`;
  const handoff = { headline: "Decision confirmed", summary, evidence: [
    { label: "CI", url: "https://example.test/run/42", detail: `Passed for ${secret}` },
    { label: "[CI](http://example.test/run)", url: "https://example.test/safe-run" },
    { label: "HTTP", url: "http://example.test/run" },
    { label: "Malformed", url: "https://" },
    { label: "Credentials", url: "https://user:password@example.test/" },
    { label: "Sensitive URL", url: `https://example.test/${secret}` },
  ] };
  const notice: HumanNotice = { kind: "phase-handoff", disposition: "fyi", lifecycle: "open", badge: "仅知会", object,
    transactionId: id, summary, handoff, richConsult: true, requestSummary: "Frozen instruction for the Lead" };
  const render = (notice: HumanNotice) => {
    const payload = renderNoticePayload({ content: "", card: { notice, marker, count: 1 },
      sanitizeText: text => sanitizeControlPlaneText(text, [secret]) });
    assert.equal(payload.components?.length, 1);
    return JSON.parse(JSON.stringify(payload)).components[0].components[2].content as string;
  };
  const rendered = render(notice);
  assert.equal(rendered, ["**Decision confirmed**", "", "Release is ready.", "", "- Read `src/release.ts`", "```sh", "git status", "```",
    "- Proof: [REDACTED]", "", "**关键证据**", "- [CI](<https://example.test/run/42>) · Passed for [REDACTED]",
    String.raw`- [\[CI\](http://example.test/run)](<https://example.test/safe-run>)`, "- HTTP", "- Malformed", "- Credentials", "- Sensitive URL"].join("\n"));
  assert.doesNotMatch(rendered, /\[CI\]\(http:\/\//);
  assert.match(render({ ...notice, handoff: { ...handoff, headline: "Release is ready." } }), /^Release is ready\.\n/);
  const longUrl = `https://example.test/${"x".repeat(1300)}`;
  assert.ok(render({ ...notice, handoff: { summary, evidence: [{ label: "Full URL", url: longUrl }] } }).endsWith(`- [Full URL](<${longUrl}>)`));
  assert.match(noticeSummary(notice), /Decision confirmed$/);

  const long = `First finding\n${"😀".repeat(1320)}\nLast finding`;
  const action = { summary: long, intent: "action" as const, nextStep: "Check rollout", blockedBy: ["Stage validation"],
    question: "Roll forward?", options: [{ id: "roll-back", label: "Roll back", description: "Restore the previous version", recommended: true }],
    evidence: [{ label: "Keep", detail: "This still fits" }, { label: "Overflow", detail: "界".repeat(400) }, { label: "Also fits" }] };
  const overflow = render({ ...notice, ...noticeDisposition("phase-handoff", action), handoff: action });
  assert.ok(overflow.startsWith(`${long}\n\n**下一步** Check rollout\n**前置阻塞** Stage validation\n**问题** Roll forward?\n**选项**\n- Roll back（推荐） · Restore the previous version\n\n**关键证据**\n- Keep · This still fits\n- Also fits`));
  assert.ok(overflow.endsWith("\n……（完整内容与更多证据请点「技术详情」）"));
  assert.doesNotMatch(overflow, /Overflow|任务说明/);
  assert.ok(overflow.length <= 3000);
  const clipped = render({ ...notice, handoff: { summary: "😀".repeat(2000), evidence: [{ label: "Overflow" }] } });
  assert.ok(clipped.length <= 3000 && clipped.isWellFormed());
  assert.ok(clipped.endsWith("\n……（完整内容与更多证据请点「技术详情」）"));
  assert.doesNotMatch(clipped, /关键证据|Overflow/);
});

test("Discord notice counts sanitized header, body and footer against the shared V2 text limit", () => {
  const summary = "😀".repeat(2000);
  const notice: HumanNotice = { kind: "phase-handoff", disposition: "fyi", lifecycle: "open", badge: "仅知会",
    object: { ...object, repository: `fixture/${"r".repeat(1200)}` }, summary, handoff: { gate: "secret", summary }, richConsult: true };
  const payload = renderNoticePayload({ content: "", card: { notice, marker, count: 1 },
    sanitizeText: text => sanitizeControlPlaneText(text, ["secret"]) });
  const [title, , body, footer] = JSON.parse(JSON.stringify(payload)).components[0].components;
  const header = title.components[0].content;
  assert.ok(header.includes("r".repeat(1200)));
  assert.match(footer.content, /\[REDACTED\]/);
  assert.ok(footer.content.endsWith(marker));
  assert.ok(header.length + body.content.length + footer.content.length <= 4000);
  assert.ok(body.content.length < 3000 && body.content.isWellFormed());
  assert.match(body.content, /请点「技术详情」）$/);
});

test("failed CONSULT, approvals, blockers and EXEC preserve the concise Discord layout", () => {
  const summary = "Results\ngit status\n- verified";
  for (const [kind, phase] of [["phase-handoff", consultFailurePhase], ["approval", "Approve"], ["blocker", "Blocked"], ["phase-handoff", "EXEC done"]] as const) {
    const notice: HumanNotice = { kind, ...noticeDisposition(kind), lifecycle: "open", object, phase, summary,
      handoff: { summary, evidence: [{ label: "CI", detail: "Passed" }] }, requestSummary: "Original instruction" };
    const payload = renderNoticePayload({ content: "", card: { notice, marker, count: 1 } });
    assert.equal(JSON.parse(JSON.stringify(payload)).components[0].components[2].content, "Results - verified\n**任务说明** Original instruction");
  }
});

test("Discord approval preview uses the body space left after the full request and options", () => {
  const requestSummary = `${"a".repeat(600)} Include rollback plan`;
  assert.equal(requestSummary.length, 622);
  const notice: HumanNotice = { kind: "approval", disposition: "decide", lifecycle: "open", badge: "需你拍板",
    object: { ...object, kind: "discord_request", url: "https://discord.com/channels/42/81/803" }, summary: "Approve?",
    requestSummary, approvalPreview: "Draft" };
  const body = (notice: HumanNotice): string => {
    const payload = renderNoticePayload({ content: "", card: { notice, marker, count: 1 } });
    return JSON.parse(JSON.stringify(payload)).components[0].components[2].content;
  };
  assert.equal(body(notice), `Approve?\n**任务说明** ${requestSummary}\n\n**草案预览**\nDraft`);
  assert.equal(body({ ...notice, approvalPreview: "**草案预览**\nDraft" }), body(notice));
  const choices = "创建这个 Issue 吗？\n\n- 批准后创建工单。\n- 拒绝会结束请求。\n- 附意见回复后暂不建单。";
  assert.ok(body({ ...notice, summary: choices }).startsWith(choices));

  const fullRequest = `${"界".repeat(978)} Include rollback plan`;
  assert.equal(fullRequest.length, 1000);
  const longDraft = body({ ...notice, requestSummary: fullRequest, approvalPreview: "Draft ".repeat(500),
    handoff: { summary: "Approve?", options: [{ id: "yes", label: "Approve" }] } });
  assert.ok(longDraft.startsWith(`Approve?\n**任务说明** ${fullRequest}\n\n**草案预览**\nDraft `));
  assert.ok(longDraft.endsWith("…\n- Approve"));
  assert.equal(longDraft.length, 3000);
});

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
