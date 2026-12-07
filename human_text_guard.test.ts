import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { chunkStructuredMarkdown, cleanEmptySlotArtifacts, extractUrls, formatRewriteFeedback, guardHumanText,
  guardWithHumanRewrite, shortenHexHashesForProse, stripUnallowedUrls, truncateStructuredMarkdown, withinHumanTextDeadline,
  type GuardOptions, type RewriteHumanText } from "./human_text_guard.ts";

const report = "https://github.com/owner/project/issues/75";
const evidence = { label: "记录", url: report };
const options: GuardOptions = { surface: "handoff-card", allowedUrls: [report] };
const issues = (text: string, extra: Partial<GuardOptions> = {}) => guardHumanText(text, { ...options, ...extra }).issues;
const linear = AbortSignal.timeout(5_000);

test("hard gates stop output that cannot be trusted", () => {
  assert.deepEqual(issues(""), ["empty_text"]);
  assert.deepEqual(issues("   \n\n "), ["empty_text"]);
  assert.ok(issues("结论见 https://evil.example.test/steal").includes("unallowed_url"));
  assert.ok(issues("结论见 [记录](<https://evil.example.test/steal>)").includes("unallowed_url"));
  assert.ok(issues("[记录](javascript:alert(1))").includes("unallowed_url"));
  assert.ok(issues("<https://user:password@example.test/x>").includes("unallowed_url"));
  assert.ok(issues("```sh\ngit status\n").includes("unclosed_code_fence"));
  assert.ok(issues("结论 [记录](https://github.com/owner/project/issues/75").includes("broken_markdown_link"));
  assert.ok(issues("结论 [记录]: https://github.com/owner/project/issues/75").includes("broken_markdown_link"));
  assert.ok(issues("结论 <@123456789012345678>").includes("unexpected_mention"));
  assert.ok(issues("结论 @everyone").includes("unexpected_mention"));
  const guarded = guardHumanText(`结论 [记录](<${report}>)`, options);
  assert.deepEqual({ ok: guarded.ok, text: guarded.text }, { ok: true, text: `结论 [记录](<${report}>)` });
});

test("merge claims need a confirmed PR link on the same line", () => {
  const pr = "https://github.com/owner/project/pull/12";
  const merged = guardHumanText("已合并 [PR #12](<" + pr + ">)", { surface: "announce", allowedUrls: [pr], confirmedMergeUrls: new Set([pr]) });
  assert.equal(merged.ok, true);
  assert.equal(merged.issues.includes("unconfirmed_merged_claim"), false);
  const closed = guardHumanText("PR #12 已合并", { surface: "announce", allowedUrls: [pr], confirmedMergeUrls: new Set() });
  assert.equal(closed.ok, false);
  assert.ok(closed.issues.includes("unconfirmed_merged_claim"));
  const narrowed = guardHumanText("关闭但未合并 [PR #12](<" + pr + ">)", { surface: "announce", allowedUrls: [pr], confirmedMergeUrls: new Set() });
  assert.equal(narrowed.ok, true);
  assert.equal(guardHumanText("已合并", { surface: "handoff-card", forbidMergedClaim: true }).ok, false);
});

test("soft checks describe readability and style problems", () => {
  const wall = `${"这是一句说明。".repeat(40)}`;
  assert.ok(issues(wall).includes("wall_of_text"));
  assert.equal(issues("- 一句。\n- 另一句。").includes("wall_of_text"), false);
  const sha = "b989db49".padEnd(40, "0");
  assert.ok(issues(`${sha} 已完成核对。`).includes("leading_hash_or_raw_url"));
  assert.ok(issues(`${report} 已完成核对。`).includes("leading_hash_or_raw_url"));
  assert.equal(issues(`结论先行。\n\n${sha} 已完成核对。`).includes("leading_hash_or_raw_url"), false);
  assert.ok(issues("范围已确认——可以继续。").includes("em_dash"));
  assert.ok(issues("这份“结论”可信。引用 \"quoted\" 时不规范。").includes("ascii_quote_in_cn"));
  assert.equal(issues("English \"quoted\" text only.").includes("ascii_quote_in_cn"), false);
  assert.ok(issues("本质是范围问题。").includes("ai_slop_phrase"));
  assert.ok(issues("形成闭环。").includes("ai_slop_phrase"));
  assert.ok(issues("结论稳定 🎉").includes("decorative_emoji"));
  assert.equal(issues("🟣 PR 已确认合并").includes("decorative_emoji"), false);
  assert.equal(issues("🆕 新建").includes("decorative_emoji"), false);
  assert.ok(issues("批号 \\#218 已处理。").includes("redundant_escape"));
  assert.ok(issues("**结论** 结论已确认。").includes("restated_bold_label"));
  assert.ok(issues(`见 https://github.com/owner/project/pull/12/files/${"a".repeat(60)}`).includes("raw_long_url"));
  assert.equal(issues(`[PR #12](<${"https://github.com/owner/project/pull/12"}>)`).includes("raw_long_url"), false);
  assert.ok(issues("结论：可以直接推进。").includes("prose_colon"));
  const clean = guardHumanText("结论已确认，可以推进。\n\n- 依据一\n- 依据二", options);
  assert.deepEqual({ ok: clean.ok, needsRewrite: clean.needsRewrite, issues: clean.issues }, { ok: true, needsRewrite: false, issues: [] });
});

test("code fences and inline code may contain otherwise rejected characters", () => {
  const guarded = guardHumanText("结论。\n\n```sh\ngh pr view 12 --json merged -- \"quoted\" — ok\n```\n\n`——` 保留", options);
  assert.deepEqual(guarded.issues, []);
});

test("empty slots and long hashes are cleaned for prose", () => {
  assert.equal(cleanEmptySlotArtifacts("当前基线 。"), "当前基线。");
  assert.equal(cleanEmptySlotArtifacts("基线 。下一句。"), "基线。下一句。");
  assert.equal(cleanEmptySlotArtifacts("交付 · 。后续。"), "交付。后续。");
  assert.equal(cleanEmptySlotArtifacts("基线 · 0084 已确认。"), "基线 · 0084 已确认。");
  const sha = "b989db49fedcba9876543210fedcba9876543210";
  assert.equal(shortenHexHashesForProse(`提交 ${sha} 已完成`), "提交 `b989db4` 已完成");
  assert.equal(shortenHexHashesForProse(`详见 ${report}`), `详见 ${report}`);
  assert.equal(shortenHexHashesForProse(`\`${sha}\``), `\`${sha}\``);
  assert.equal(shortenHexHashesForProse("deadbeefcafe1 已合并"), "deadbeefcafe1 已合并");
});

test("URLs are extracted from prose, links and angle destinations", () => {
  assert.deepEqual(extractUrls(`见 [记录](<${report}>) 与 ${report}。`), [report, report]);
  assert.deepEqual(extractUrls("见 <https://example.test/a_(b)> 与 https://example.test/c."), ["https://example.test/a_(b)", "https://example.test/c"]);
  assert.deepEqual(extractUrls("没有链接"), []);
});

test("truncation prefers structure, keeps links and URLs whole, and closes fences", () => {
  const sentence = "第一句结论。".repeat(30);
  const cut = truncateStructuredMarkdown(sentence, 100, "…");
  assert.ok(cut.length <= 100);
  assert.match(cut, /…$/);
  assert.ok(sentence.startsWith(cut.slice(0, -1)));
  const paragraphs = `${"甲".repeat(200)}\n\n${"乙".repeat(200)}`;
  assert.equal(truncateStructuredMarkdown(paragraphs, 260, "…"), `${"甲".repeat(200)}…`);
  const link = `[记录](<${report}>)`;
  const linked = truncateStructuredMarkdown(`说明${"文".repeat(40)}${link}`, 60, "…");
  assert.ok(linked.endsWith("…"));
  assert.ok(!linked.includes("[记录"));
  const fenced = `说明\n\n\`\`\`sh\n${"命令\n".repeat(50)}\`\`\``;
  const closed = truncateStructuredMarkdown(fenced, 80, "…");
  assert.match(closed, /```\n?…$/);
  assert.equal((closed.match(/```/g) ?? []).length, 2);
  const emoji = "😀".repeat(40);
  const kept = truncateStructuredMarkdown(emoji, 21, "…");
  assert.equal(kept.length, 21);
  assert.equal(/[\uD800-\uDBFF]$/u.test(kept), false);
  assert.equal(truncateStructuredMarkdown("短", 0, "…"), "");
  assert.equal(truncateStructuredMarkdown("短", 10, "…"), "短");
  assert.equal(truncateStructuredMarkdown(emoji, 1, "…"), "…");
});

test("chunking keeps every part inside the limit and never breaks a fence or link", () => {
  const body = [(`段落一。${"字".repeat(120)}\n\n`), `[记录](<${report}>)\n\n`, "```sh\n" + "echo 1\n".repeat(40) + "```\n\n", `末尾${"字".repeat(40)}`].join("");
  const chunks = chunkStructuredMarkdown(body, 200);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 200, String(chunk.length));
  for (const chunk of chunks) assert.equal((chunk.match(/```/g) ?? []).length % 2, 0);
  assert.ok(chunks.join("").includes(report));
  assert.deepEqual(chunkStructuredMarkdown("短", 10), ["短"]);
  assert.deepEqual(chunkStructuredMarkdown("短", 0), []);
  const unbreakable = `https://example.test/${"x".repeat(400)}`;
  const pieces = chunkStructuredMarkdown(unbreakable, 100);
  for (const piece of pieces) assert.ok(piece.length <= 100);
});

test("unverifiable links are stripped without dropping the surrounding facts", () => {
  const kept = stripUnallowedUrls(`结论 [记录](<${report}>) 与 [外部](<https://evil.example.test/x>)。`, [report]);
  assert.equal(kept, "结论 [记录](<https://github.com/owner/project/issues/75>) 与 外部。\n\n（已移除 1 条未核验链接）");
  assert.equal(stripUnallowedUrls(`见 https://evil.example.test/x`, [report]), "（已移除 1 条未核验链接）");
  assert.equal(stripUnallowedUrls(`见 https://github.com/other/repo/pull/1`, [report], ["https://github.com/other/repo/"]),
    "见 https://github.com/other/repo/pull/1");
});

test("one conditional rewrite repairs soft issues and a failing gate stays closed", async () => {
  const draft = "范围已确认——可以继续。";
  const rewrites: string[] = [];
  const rewrite: RewriteHumanText = async ({ draft: input, issues: found }) => {
    rewrites.push(formatRewriteFeedback(found));
    return input.replace("——", "，");
  };
  assert.equal(await guardWithHumanRewrite(draft, options, { key: "grounded" }, rewrite, linear), "范围已确认，可以继续。");
  assert.equal(rewrites.length, 1);
  assert.match(rewrites[0], /删掉长破折号/);
  const rejected: RewriteHumanText = async () => `结论见 https://evil.example.test/steal`;
  assert.equal(await guardWithHumanRewrite("范围已确认——", options, {}, rejected, linear), undefined);
  const slow: RewriteHumanText = async () => {
    await sleep(500, undefined, { signal: AbortSignal.timeout(400) });
    return "不应采纳。";
  };
  const abort = AbortSignal.timeout(20);
  assert.equal(await guardWithHumanRewrite("范围已确认——", options, {}, slow, abort), undefined);
  assert.equal(await guardWithHumanRewrite("范围已确认——", options, {}, undefined, linear), "范围已确认——");
  assert.equal(await guardWithHumanRewrite("结论见 https://evil.example.test/x", options, {}, undefined, linear), undefined);
  await assert.rejects(withinHumanTextDeadline(async () => "x", AbortSignal.abort(new Error("stopped"))));
  assert.equal(await withinHumanTextDeadline(async () => "ok", linear), "ok");
});

test("a handoff card keeps numbers readable and hides raw hashes below the lead line", () => {
  const sha = "b989db49fedcba9876543210fedcba9876543210";
  const card = [`只读咨询已完成，范围没有扩大。`, `- 已核对 ${sha}`, `- 待你确认是否合并`, "", `[记录](<${report}>)`].join("\n");
  const guarded = guardHumanText(shortenHexHashesForProse(card), { ...options, forbidMergedClaim: false });
  assert.equal(guarded.ok, true);
  assert.deepEqual(guarded.issues, []);
  assert.equal(guarded.text.includes(sha), false);
  assert.equal(guarded.text, [`只读咨询已完成，范围没有扩大。`, "- 已核对 `b989db4`", "- 待你确认是否合并", "", `[记录](<${report}>)`].join("\n"));
});

test("guard output honors the surface length budget", () => {
  const guarded = guardHumanText("结论。" + "说明。".repeat(200), { surface: "announce", maxLength: 120 });
  assert.ok(guarded.text.length <= 120);
  assert.match(guarded.text, /（其余内容已省略）$/);
  assert.equal(guarded.ok, true);
});

test("literal empty-slot cleanup and canonical URL spans preserve valid evidence", () => {
  const url = "https://example.test/a!";
  const folded = `[基线记录](<${url}>)`;
  assert.equal(cleanEmptySlotArtifacts(`发布基线 ${folded}。`), `发布基线 ${folded}。`);
  assert.equal(cleanEmptySlotArtifacts("当前基线 `abcdef0`。提交 。版本 ？"), "当前基线 `abcdef0`。提交。版本？");
  assert.deepEqual(extractUrls(`${folded} 与 <${url}>、[普通链接](${url})`), [url, url, url]);
  assert.equal(stripUnallowedUrls(`${folded}\n\n参考链接 <https://unlisted.test/n>`, [url]), `${folded}\n\n（已移除 1 条未核验链接）`);
});

test("a clipped fence stays closed and a hard failure never invokes the rewrite", async () => {
  const input = "```ts\n" + "a".repeat(200) + "\n```";
  const cut = truncateStructuredMarkdown(input, 60, "…");
  assert.ok(cut.length <= 60);
  assert.match(cut, /\n```\n…$/);
  assert.deepEqual(guardHumanText(cut, { surface: "dialogue" }).issues, []);
  let calls = 0;
  const result = await guardWithHumanRewrite("正文\n```ts", options, {}, async () => { calls++; return "改写。"; }, linear);
  assert.equal(result, undefined);
  assert.equal(calls, 0);
});

test("batch totals and affirmative merge variants require structured evidence", () => {
  const opts: GuardOptions = { surface: "announce", confirmedMergeUrls: new Set(), expectedEventCount: 1 };
  for (const text of ["已确认合并。", "已合并。", "合并了。", "合入主分支。"])
    assert.ok(guardHumanText(text, opts).issues.includes("unconfirmed_merged_claim"), text);
  for (const text of ["未合并。", "尚未合并。", "没有合并。", "并非合并。", "未合入。"])
    assert.ok(guardHumanText(text, opts).ok, text);
  assert.ok(guardHumanText("本批共有 99 条 PR。", opts).issues.includes("unexpected_event_count"));
  assert.ok(guardHumanText("本批共有 1 条 PR。", opts).ok);
});


test("stripping unverified links removes empty pointer labels and reports the exact count", () => {
  const allowed = "https://example.test/source?a=1!";
  const text = `当前结论。 [记录](<${allowed}>)\n\n参考链接 ： <https://unlisted.test/a>\n原文链接: [来源](https://unlisted.test/b) `;
  assert.equal(stripUnallowedUrls(text, [allowed]), `当前结论。 [记录](<${allowed}>)\n\n（已移除 2 条未核验链接）`);
});

test("stripping unverified links cleans the Markdown left around removed pointers", () => {
  const allowed = "https://ok.test/a";
  const record = `[记录](<${allowed}>)`;
  const pointer = "参考链接：[来源](<https://omitted.test/b>)";
  const omitted = "（已移除 1 条未核验链接）";
  for (const [text, expected] of [
    ...["**", "__", "~~", "*"].map(marker => [marker + pointer + marker + " " + record, record]),
    ["- " + pointer + "\n- " + record, "- " + record],
    ["- " + record + "\n* " + pointer + "\n+ 保留", "- " + record + "\n+ 保留"],
    [pointer + ", " + record, record],
    [record + ", " + pointer, record],
    ["结论，" + pointer + "，" + record, "结论，" + record],
  ] as const) {
    assert.equal(stripUnallowedUrls(text!, [allowed]), expected + "\n\n" + omitted, text);
  }
});

test("merge attribution checks every PR number on the original line", () => {
  const one = "https://github.com/owner/project/pull/1?source=log!";
  const two = "https://github.com/owner/project/pull/2";
  const opts: GuardOptions = { surface: "digest", allowedUrls: [one, two], confirmedMergeUrls: new Set([one]),
    confirmedMergedPrNumbers: new Set([1]), hasUnmergedPrs: true };
  assert.ok(guardHumanText(`[PR #1，缓存修复](<${one}>) 已合并。\n[PR #2](<${two}>) 尚未合并。`, opts).ok);
  for (const text of ["PR 2 已确认合并。", "#1 和 #2 均已合并。", "已合并。", "拉取请求 2 合入主分支。",
    `[修复](<${two}>) 已合并。`, "#1（以及 `#2`）已合并。",
    `[PR #1，缓存修复](<${one}>) 已合并；[PR #2](<${two}>) 尚未合并。`])
    assert.ok(guardHumanText(text, opts).issues.includes("unconfirmed_merged_claim"), text);
});

test("mixed batches require confirmed and other PRs on separate lines", () => {
  const one = "https://github.com/owner/project/pull/1";
  const two = "https://github.com/owner/project/pull/2";
  const merged = `[PR #1](<${one}>)`;
  const opened = `[PR #2](${two})`;
  const collective = opened + ", " + merged + " 均已合并。";
  const subjectless = "已合并。";
  const mixed: GuardOptions = { surface: "announce", allowedUrls: [one, two], confirmedMergeUrls: new Set([one]),
    confirmedMergedPrNumbers: new Set([1]), eventTitlesByUrl: new Map([[two, "Fix merged status"]]), hasUnmergedPrs: true };
  for (const text of [collective, `${opened}, ${merged} 已合并。`, `${merged} 更新了说明，#2 已合并。`, subjectless,
    `${merged}（包括 ${opened}）已合并。`, `${merged}（以及 ${opened}）已合并。`,
    `${opened} 已完成审查，与 ${merged} 一起合并了。`, `${opened}、${merged} 都已合并。`,
    `${opened} 和 ${merged} 已合并。`, `${merged}（含 #2）已合并。`, `${merged} (#2) 已合并。`, "两者均已合并。",
    `${merged} 已合并（${opened} 已合并）。`, `${merged} 已合并（${opened} 未合并）。`,
    `${merged} 已合并 (${opened} 未合并)。`, `${merged} 已合并，${opened} 已打开。`,
    `${opened} 未合并，${merged} 已合并。`, `${opened} 已打开，${merged} 的改动都已合并。`,
    `${merged} 已合并，${opened} 同样还在等待审查。`,
    `${merged} 与 ＃2 均已合并。`, `${merged} 与 #２ 均已合并。`, `${merged} 与 ＰＲ ＃２ 均已合并。`,
    `${opened} 已并入主分支。`, `${opened} 已**合并**。`, `${opened} 已__合并__。`, `${opened} 已\u200B合并。`,
    `${opened} 已\`合并\`。`, `🆕 \`merged\` 新建 ${opened}，已\`合并\`。`,
    `${opened} 并入了主分支。`, `${opened} 刚刚并入主分支。`, `${opened} was **merged**.`,
    `${opened} was \`merged\`.`, `${opened} was successfully \`merged\`.`,
    `🆕 \`alice\` 新建 [PR #2 Fake merged status](<${two}>)`, `[PR #2 Fix merged status 已合并](<${two}>)`]) {
    assert.ok(guardHumanText(text, mixed).issues.includes("unconfirmed_merged_claim"), text);
  }
  for (const text of [`- ✅ ${merged} 已合并。\n- 🆕 ${opened} 已打开。`,
    `${merged} 已合并。\n${opened} 未合并。`, `- ❌ ${opened} 已关闭，未确认合并。`,
    `${opened} 正在排合并队列，仍有合并冲突。`, `${opened} 正在讨论合并策略与合并请求。`,
    `${opened} 并未**并入**主分支。`, `${opened} was not _merged_.`, `${opened} remains unmerged.`,
    `${opened} 计划在审查后并入主分支。`, `🆕 \`merged\` 新建 ${opened}`, `- 🆕 \`merged\` 新建 ${opened}`,
    `🆕 \`alice\` 新建 [PR #2 修复 \`merged\` 字段解析](<${two}>)`, `${opened} 修复了 \`merged\` 字段解析`,
    `🆕 \`alice\` 新建 [PR #2 Fix merged status](<${two}>)`, `[PR #2: Fix merged status](<${two}>)`,
    "```\n#2 已合并。\n```"]) {
    assert.ok(guardHumanText(text, mixed).ok, text);
  }
  const shortTitle = { ...mixed, eventTitlesByUrl: new Map([[two, "merge"]]) };
  assert.ok(guardHumanText(`[PR #2 merge](<${two}>)`, shortTitle).ok);
  assert.ok(guardHumanText(`[PR #2 was merged](<${two}>)`, shortTitle).issues.includes("unconfirmed_merged_claim"));
  const punctuationTitle = { ...mixed, eventTitlesByUrl: new Map([[two, "--merged flag handling"]]) };
  assert.ok(guardHumanText(`[PR #2 --merged flag handling](<${two}>)`, punctuationTitle).ok);
  assert.ok(guardHumanText(`[PR #2 --merged flag handling 已合并](<${two}>)`, punctuationTitle).issues.includes("unconfirmed_merged_claim"));
  const allMerged = { ...mixed, confirmedMergeUrls: new Set([one, two]), confirmedMergedPrNumbers: new Set([1, 2]), hasUnmergedPrs: false };
  for (const text of [collective, `${merged} 与 ${opened} 均已合并。`, subjectless]) {
    assert.ok(guardHumanText(text, allMerged).ok, text);
  }
});
