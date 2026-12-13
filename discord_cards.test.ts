import assert from "node:assert/strict";
import test from "node:test";
import { ButtonStyle, ComponentType as C, MessageFlags } from "discord.js";
import { assertValidModal, assertValidV2Message, decodeCustomId, encodeCustomId, listPageSize, parseSafeGitHubUrl,
  renderConfigPreviewCard, renderConfigReceiptCard, renderChannelListCard, renderRepoRoutingModal,
  renderBucketsListCard, renderDeployPreflightCard, renderDeployReceiptCard, renderDeployUpdateCard,
  renderFrictionsListCard, renderGatesListCard, renderGitHubEventCard, renderHumanGateV2Card, renderReposListCard,
  renderDetailCard, renderStatusCard, renderWorkGateCard, renderWorkGateModal, renderWorksListCard, renderWorkStepCard,
  type CardAction, type RenderedModal, type RenderedV2Message, type WorkGateView } from "./discord_cards.ts";

const gateId = `g_${"a".repeat(32)}`;
const secret = "synthetic-credential";
const secrets = [secret];
const hostile = `# 假标题\n> 假引文\n[链接](https://evil.test) @everyone <@123> ${secret}`;
const gate: WorkGateView = { workId: "w_123", gateId, title: `发布 ${secret}`, payload: hostile, payloadHash: "b".repeat(64),
  options: [{ label: `同意 ${secret}`, decision: "approved", description: secret }, { label: "拒绝", decision: "rejected" }, { label: "其他" }] };

function parts(message: RenderedV2Message, accent: number) {
  assertValidV2Message(message);
  assert.equal(message.flags, MessageFlags.IsComponentsV2);
  assert.equal(message.kind, "v2");
  assert.ok(!("content" in message) && !("embeds" in message));
  assert.ok(!JSON.stringify(message).includes(secret));
  for (const file of message.files ?? []) assert.ok(!file.data.toString().includes(secret));
  const container = message.components[0];
  assert.equal(container.type, C.Container);
  assert.equal(container.accent_color, accent);
  return container.components;
}
function buttons(message: RenderedV2Message, accent: number) {
  return parts(message, accent).flatMap(row => row.type === C.ActionRow ? row.components.flatMap(item =>
    item.type === C.Button && "custom_id" in item ? [item] : []) : []);
}

test("gate, step and view ids round-trip, including legacy gates, while invalid fields fail closed", () => {
  const actions: CardAction[] = [{ kind: "decision", gateId, index: 0 }, { kind: "modal", gateId }, { kind: "submit", gateId },
    { kind: "close", workId: "w_123", stepSeq: 9 }, { kind: "handoff", workId: "w_123", stepSeq: 3 },
    { kind: "view", view: "works", scope: "active", page: 0 }, { kind: "view", view: "buckets", scope: "repo", page: 7, token: "opaque-1" },
    { kind: "item", view: "gates", id: gateId }];
  for (const action of actions) assert.deepEqual(decodeCustomId(encodeCustomId(action)), action);
  assert.deepEqual(decodeCustomId(`cpg:${gateId}:0`), actions[0]);
  assert.equal(encodeCustomId(actions[0]), `cpg:d:${gateId}:0`);
  for (const id of [null, undefined, 5, "", "bad:works:a:1", "cpg:fake:0", `cpg:d:${gateId}:1:2`, `cpg:ms:${gateId}:0`,
    `cpg:${gateId}:00`, `cpg:${gateId}:1\n`, "cpw:run:w_123:2", "cpw:close:path/else:3", "cpw:close:w_123:-2", "cpw:handoff:w:1e2",
    "cpv:works:active:9007199254740992", "cpv:other:active:0", "cpv:item:unknown:1", "cpv:item:works:", "cpv:works:all:0:",
    "cpv:buckets:all:0:abc:def", "cpv:repos:a b:1", "cpv:works:all:1.5", `cpv:works:all:0:${"a".repeat(90)}`]) {
    assert.equal(decodeCustomId(id), null, String(id));
  }
  assert.throws(() => encodeCustomId({ kind: "view", view: "works", scope: "all", page: -1 }));
  assert.throws(() => encodeCustomId({ kind: "view", view: "works", scope: "all:2", page: 1 }));
});

test("work step lifetime, exact attachment threshold, redaction and Markdown isolation", () => {
  const base = { repo: "owner/repo", workId: "w_123", stepSeq: 3, branchName: `branch-${secret}` };
  const colors = { idle_warm: 0xF59E0B, hibernated: 0x64748B, done: 0x22C55E, stopped: 0x64748B, handed_off: 0x64748B, failed: 0xEF4444 };
  for (const status of Object.keys(colors) as (keyof typeof colors)[]) {
    const message = renderWorkStepCard({ ...base, status, summary: hostile }, secrets);
    const actions = buttons(message, colors[status]);
    if (status === "handed_off") assert.match(message.previewText!, /工作现场已保留，请人工接手。接手前工作树将持续保留，不会自动清理或推进。/);
    assert.deepEqual(actions.map(item => item.label), ["关闭并回收", "移交人工"]);
    assert.deepEqual(actions.map(item => item.custom_id), ["cpw:close:w_123:3", "cpw:handoff:w_123:3"]);
    assert.ok(actions.every(item => item.style === ButtonStyle.Secondary && item.disabled === !["idle_warm", "hibernated"].includes(status)));
    assert.doesNotMatch(message.previewText!, /^# 假|^> |\]\(|https?:\/\/|@everyone|<@123>/m);
  }
  assert.equal(renderWorkStepCard({ ...base, status: "done", summary: "a".repeat(1600) }).files, undefined);
  const long = renderWorkStepCard({ ...base, status: "done", summary: "a".repeat(1600), artifacts: [`output ${secret}`] }, secrets);
  assert.equal(long.files?.[0].name, "step-3-summary.md");
  assert.equal(long.files?.[0].data.toString(), `${"a".repeat(1600)}\n产物\n- output [REDACTED]`);
  assert.match(long.previewText!, /省略 1200 个字符与 1 项产物，完整摘要与产物见附件 `step-3-summary.md`/);
  assert.ok(parts(long, 0x22C55E).some(item => item.type === C.File && item.file.url === "attachment://step-3-summary.md"));
});

test("empty and bidi-only content, options and descriptions remain valid after sanitization", () => {
  for (const blank of ["", "\u202e", " \u2067 "]) {
    const view = { ...gate, payload: blank, options: [{ label: blank, description: blank }] };
    const detail = renderDetailCard("detail", blank, secrets);
    parts(detail, 0x3B82F6);
    assert.match(detail.previewText!, /（无内容）/);
    parts(renderWorkStepCard({ repo: "a/b", workId: "w_1", stepSeq: 1, status: "idle_warm", summary: blank }), 0xF59E0B);
    const button = buttons(renderWorkGateCard(view, secrets), 0xF59E0B)[0];
    assert.ok(button.label?.trim());
    const modal = renderWorkGateModal(view, secrets);
    assertValidModal(modal);
    const select = modal.components[0];
    assert.ok(select.type === C.Label && select.component.type === C.StringSelect);
    assert.ok(select.component.options[0].label.trim());
    assert.ok(!("description" in select.component.options[0]));
    const human = renderHumanGateV2Card({ textBlocks: ["标题", blank], buttons: [{ customId: "hg:1:o", label: blank, optionId: "o" }], attachment: null });
    assert.ok(buttons(human, 0xF59E0B)[0].label?.trim());
    const list = renderWorksListCard({ scope: "active", page: 0, total: 0, items: [], scopes: [{ label: blank, description: blank, value: "active" }] });
    parts(list, 0x3B82F6);
    assert.ok(!JSON.stringify(list).includes('"description"'));
  }
});

test("message and modal validators reject unusable buttons and malformed select choices", () => {
  const base = { kind: "v2", flags: MessageFlags.IsComponentsV2 };
  const validate = (item: object) => assertValidV2Message({ ...base, components: [{ type: C.ActionRow, components: [item] }] } as RenderedV2Message);
  for (const label of [undefined, "", "  "]) assert.throws(() => validate({ type: C.Button, style: ButtonStyle.Secondary, custom_id: "id", label }), /button_label/);
  const modal = renderWorkGateModal(gate, secrets);
  for (const options of [[], [{ label: "", value: "0" }], [{ label: "a", value: " " }], [{ label: "a", value: "1", description: "" }],
    [{ label: "a", value: "1", description: "x".repeat(101) }], [{ label: "a".repeat(101), value: "0" }]]) {
    const select = { type: C.StringSelect, custom_id: "choice", options };
    assert.throws(() => validate(select), /select_options/);
    assert.throws(() => assertValidModal({ ...modal, components: [{ type: C.Label, label: "选择", component: select }] } as RenderedModal), /select_options/);
  }
});

test("legacy routing keys cannot create controls or unsafe attachment filenames", () => {
  const workId = "owner/repo:123";
  const result = renderWorkStepCard({ workId, repo: "a/b", stepSeq: 0, status: "idle_warm", summary: "x".repeat(1601) });
  assert.equal(buttons(result, 0xF59E0B).length, 0);
  assert.ok(!result.files![0].name.includes("/"));
  const list = renderWorksListCard({ items: [{ title: workId, id: workId }], total: 1, scope: "all", page: 0 });
  assert.ok(!parts(list, 0x3B82F6).some(c => c.type === C.Section));
});

test("dot segments remain rejected before a query or fragment", () => {
  for (const suffix of ["/..?a=1", "/..#frag", "/%2e%2e?a=1", "/.%2e#frag", "/%2e#frag", "/folder/../x"]) {
    assert.equal(parseSafeGitHubUrl(`https://github.com/acme/widget-app${suffix}`), undefined);
  }
});

test("legacy 128-character work IDs do not discard a receipt or an entire page", () => {
  const workId = "w_" + "a".repeat(126);
  const legacy = renderWorkStepCard({ repo: "acme/widget-app", workId, status: "idle_warm", stepSeq: 1, summary: "legacy result" });
  assert.equal(buttons(legacy, 0xF59E0B).length, 0);
  assert.match(legacy.previewText!, /\/close.*legacy result/s);
  const list = renderWorksListCard({ page: 0, total: 1, scope: "active", items: [{ title: workId, id: workId }] });
  parts(list, 0x3B82F6);
  assert.ok(list.previewText?.includes(workId));
});

test("legacy and superseded work cards describe their own receipt and reserve the filter route", () => {
  const base = { repo: "acme/widget-app", workId: "w_synthetic", status: "idle_warm" as const };
  const legacy = renderWorkStepCard({ ...base, stepSeq: 0, summary: "x".repeat(1601) });
  parts(legacy, 0xF59E0B);
  assert.doesNotMatch(legacy.previewText!, /第 0 步/);
  assert.equal(legacy.files?.[0].name, "work-w_synthetic-summary.md");
  const prior = renderWorkStepCard({ ...base, stepSeq: 1, actionsDisabled: true });
  assert.match(prior.previewText!, /第 1 步 · 热待命\n已有更新步骤，本卡记录仅供查看，无需在本卡操作。.*`\/works`/);
  assert.ok(buttons(prior, 0xF59E0B).every(button => button.disabled));
  assert.throws(() => renderWorksListCard({ scope: "filter", page: 0, total: 0, items: [] }), /list_scope/);
});

test("work gates show semantic choices, safe notes, a Label modal and a disabled resolution", () => {
  const open = buttons(renderWorkGateCard(gate, secrets), 0xF59E0B);
  assert.deepEqual(open.map(item => item.style), [ButtonStyle.Success, ButtonStyle.Danger, ButtonStyle.Secondary, ButtonStyle.Secondary]);
  assert.equal(open[0].label, "批准 · 同意 [REDACTED]");
  assert.equal(open.at(-1)!.label, "附说明裁决…");
  assert.equal(open.at(-1)!.custom_id, `cpg:m:${gateId}`);
  for (const decision of ["approved", "rejected"] as const) {
    const message = renderWorkGateCard({ ...gate, resolved: { decision, userId: "42", option: "选择", note: hostile, unix: 123 } }, secrets);
    assert.ok(buttons(message, decision === "approved" ? 0x22C55E : 0xEF4444).every(item => item.disabled));
    assert.match(message.previewText!, /^### 已(批准|拒绝) · <@42> 选择「选择」\n.*无需操作。\n说明「.*」.*裁决前的背景.*<t:123:R>$/s);
    assert.doesNotMatch(message.previewText!, /@everyone|<@123>|https?:\/\//);
  }
  const modal = renderWorkGateModal({ ...gate, note: secret }, secrets);
  assertValidModal(modal);
  assert.equal(modal.custom_id, `cpg:ms:${gateId}`);
  assert.equal(modal.title, "裁决 · 发布 [REDACTED]");
  assert.ok(!JSON.stringify(modal).includes(secret));
  const [choice, note] = modal.components;
  assert.ok(choice.type === C.Label && choice.component.type === C.StringSelect);
  assert.deepEqual(choice.component.options[0], { label: "批准 · 同意 [REDACTED]", value: "0", description: "[REDACTED]" });
  assert.ok(note.type === C.Label && note.component.type === C.TextInput);
  assert.equal(note.component.value, "[REDACTED]");
  const many = Array.from({ length: 25 }, (_, i) => ({ label: `${i}${"长".repeat(98)}` }));
  const large = renderWorkGateCard({ ...gate, options: many, payload: "x".repeat(4000) }, secrets);
  assert.ok(large.previewText?.includes(many[24].label));
  assert.equal(buttons(large, 0xF59E0B).length, 26);
  const localized = renderWorkGateModal(gate, [secret, "说明", "选项", "请选择一项", "理由"]);
  assert.doesNotMatch(JSON.stringify(localized), /说明|选项|请选择一项|理由/);
  const human = renderHumanGateV2Card({ textBlocks: [hostile], buttons: [{ optionId: "confirm", label: secret, customId: "hg:a:confirm" }],
    attachment: { filename: "draft.md", bytes: Buffer.from(`notes ${secret}`) } }, secrets);
  assert.equal(human.files![0].data.toString(), "notes [REDACTED]");
  const overflow = renderWorkGateCard({ ...gate, payload: "资料".repeat(1000) + secret }, secrets);
  assert.equal(overflow.files?.[0].data.toString(), "资料".repeat(1000) + "[REDACTED]");
  assert.match(overflow.previewText!, /省略 \d+ 个字符.*附件/);
  assert.equal(buttons(human, 0xF59E0B)[0].style, ButtonStyle.Danger);
});

test("step and gate overflow show at most six lines and preserve the original redacted attachments", () => {
  const summary = Array.from({ length: 80 }, (_, i) => `记录 ${i + 1} · ${"内容".repeat(10)}`).join("\n");
  const step = renderWorkStepCard({ repo: "acme/widget-app", workId: "w_widget", stepSeq: 2, branchName: "feature/filters", status: "idle_warm",
    summary, artifacts: ["docs/check.md", `notes/${secret}`] }, secrets);
  parts(step, 0xF59E0B);
  assert.equal(step.previewText!.split("\n").filter(row => row.startsWith("记录")).length, 6);
  assert.match(step.previewText!, /关闭并回收.*清理干净的工作树.*移交人工.*保留现场.*省略 \d+ 个字符与 2 项产物.*`step-2-summary.md`.*分支 `feature\/filters`$/s);
  assert.equal(step.files![0].data.toString(), `${summary}\n产物\n- docs/check.md\n- notes/[REDACTED]`);
  const input = { ...gate, payload: summary.split("\n").slice(0, 7).join("\n") };
  const approval = renderWorkGateCard(input, secrets);
  parts(approval, 0xF59E0B);
  assert.match(approval.previewText!, /^### 等待确认.*裁决前工作暂停.*1\. 批准 · 同意.*2\. 拒绝 · 拒绝.*记录 1 .*记录 6 .*完整背景见附件 `gate-g_.*-# 工作 `w_123`.*`\/gate /s);
  assert.doesNotMatch(approval.previewText!, /记录 7/);
  assert.equal(approval.files![0].data.toString(), input.payload);
  const wide = renderWorkGateCard({ ...gate, payload: "甲".repeat(401) }, secrets);
  parts(wide, 0xF59E0B);
  assert.equal(wide.previewText!.match(/甲/g)?.length, 400);
  assert.match(wide.previewText!, /省略 1 个字符/);
  const resolved = renderWorkGateCard({ ...gate, resolved: { decision: "approved", userId: "alex", option: "继续", note: "已核实。", unix: 123 } }, secrets);
  parts(resolved, 0x22C55E);
  assert.match(resolved.previewText!, /^### 已批准 · alex 选择「继续」\n工作将继续执行，无需操作。\n说明「已核实」\n裁决前的背景/);
  const rejected = renderWorkGateCard({ ...gate, resolved: { decision: "rejected", userId: "sam", option: "不再兼容旧参数", unix: 123 } }, secrets);
  parts(rejected, 0xEF4444);
  assert.equal(rejected.previewText!.split("\n")[0], "### 已拒绝 · sam 选择「不再兼容旧参数」");
  assert.doesNotMatch(resolved.previewText!, /裁决：|。」/);
});

test("status uses health, readiness and release validity and shows refresh, counts and shortcuts", () => {
  const base = { ok: true, ready: true, release: { mode: "dist", sha: "a".repeat(40) }, pid: 345, runtimeVersion: 3, repos: 2, running: 1,
    blocked: 2, idleWarm: 3, hibernated: 4, openGates: 5, pendingEffects: 6, frictions: 7, policyLoadedUnix: 100 };
  const message = renderStatusCard(base);
  const section = parts(message, 0x22C55E)[0];
  assert.ok(section.type === C.Section && section.accessory.type === C.Button && "label" in section.accessory);
  assert.equal(section.accessory.label, "刷新");
  assert.deepEqual(buttons(message, 0x22C55E).map(item => item.label), ["活跃租约", "待确认事项", "最近摩擦"]);
  assert.equal(section.components.length, 1);
  assert.match(message.previewText!, /5 项待确认事项、2 项阻塞工作、6 项待核查操作.*运行中.*阻塞工作.*热待命.*已休眠.*待确认事项.*待核查操作.*累计摩擦.*-# `dist` `aaaaaaa` · PID 345 · 运行时 v3 · 2 个仓库 · 策略加载 <t:100:R>$/s);
  assert.doesNotMatch(message.previewText!, /无需操作|待核查效应/);
  const quiet = renderStatusCard({ ...base, release: { mode: "checkout", sha: null }, blocked: 0, openGates: 0, pendingEffects: 0 });
  parts(quiet, 0x22C55E);
  assert.match(quiet.previewText!, /服务运行正常，当前无待处理事项，无需操作。.*累计摩擦.*\n-# 开发目录 · PID/s);
  assert.doesNotMatch(message.previewText!, /a{40}|\{"/);
  for (const change of [{ ok: false }, { ready: false }, { release: { mode: "invalid", sha: null } }, { release: { mode: "dist", sha: "abc" } }]) {
    const error = renderStatusCard({ ...base, ...change });
    parts(error, 0xEF4444);
    assert.doesNotMatch(error.previewText!, /invalid|  ·|无需操作/);
    if (change.release) {
      assert.match(error.previewText!, /^### 发布清单无效\n新部署操作将被拦截，请核对本机发布目录与部署日志，修复后点击「刷新」复查。/);
      assert.match(error.previewText!, /-# PID 345 · 运行时 v3 · 2 个仓库 · 策略加载 <t:100:R>$/);
      assert.equal(error.previewText!.match(/发布清单无效/g)?.length, 1);
    }
    if (change.ready === false) assert.match(error.previewText!, /无法接收频道指令.*刷新/);
  }
});

test("all lists include page navigation, scoped selection, and unique detail controls within Discord budgets", () => {
  const items = Array.from({ length: listPageSize }, (_, index) => ({ id: `item-${index}`, title: hostile.repeat(4), detail: hostile.repeat(10) }));
  for (const render of [renderWorksListCard, renderGatesListCard, renderFrictionsListCard, renderBucketsListCard, renderReposListCard]) {
    const message = render({ page: 0, total: listPageSize + 1, scope: "active", items, token: "opaque", scopes: [
      { label: secret, value: "active", description: secret }, { label: "全部", value: "all" }] }, [secret, "切换范围"]);
    const color = render === renderFrictionsListCard ? 0xEF4444 : 0x3B82F6;
    const components = parts(message, color);
    assert.match(message.previewText!, /第 1 \/ 2 页/);
    const sections = components.filter(item => item.type === C.Section);
    assert.equal(sections.length, listPageSize);
    for (const [index, section] of sections.entries()) {
      assert.ok(section.components[0].content.startsWith(`${index + 1}. `));
      assert.ok(section.accessory.type === C.Button && "label" in section.accessory && section.accessory.label === `详情 ${index + 1}`);
    }
    assert.ok(!JSON.stringify(message).includes("切换范围"));
    assert.deepEqual(buttons(message, color).map(item => [item.label, item.disabled]), [["上一页", true], ["下一页", false]]);
    const end = render({ page: 1, total: listPageSize + 1, scope: "active", items: [{ title: "last" }] });
    assert.deepEqual(buttons(end, color).map(item => item.disabled), [false, true]);
  }
});

test("list headers state their scope and empty friction history is neutral", () => {
  const empty = renderFrictionsListCard({ page: 0, scope: "recent", total: 0, items: [] });
  parts(empty, 0x64748B);
  assert.match(empty.previewText!, /最近摩擦（共 0 条）.*无需操作/s);
  const results = renderBucketsListCard({ page: 0, scope: "search", total: 1, items: [{ title: "匹配" }] });
  parts(results, 0x3B82F6);
  assert.match(results.previewText!, /分桶历史 · 搜索结果（共 1 条）.*一轮问答/s);
});

test("deployment cards pin short SHAs, expiry, disabled actions, health and a final receipt marker", () => {
  const base = { id: "123456789abc", currentSha: "a".repeat(40), targetSha: "b".repeat(40) };
  const preview = renderDeployPreflightCard({ ...base, behind: 2, subjects: [`abcdef0 ${hostile}`], typecheck: true, expireUnix: 123 }, secrets);
  assert.deepEqual(buttons(preview, 0xF59E0B).map(item => item.style), [ButtonStyle.Danger, ButtonStyle.Secondary]);
  assert.match(preview.previewText!, /`aaaaaaa` → 目标提交 `bbbbbbb`.*重启前 `typecheck` 已开启.*`abcdef0`.*-# 确认将于 <t:123:R> 过期/s);
  for (const status of ["queued", "cancelled", "failed"] as const) {
    const message = renderDeployUpdateCard({ ...base, status, error: hostile }, secrets);
    const actions = buttons(message, status === "queued" ? 0x3B82F6 : status === "cancelled" ? 0x64748B : 0xEF4444);
    assert.ok(actions.length === 2 && actions.every(item => item.disabled));
    assert.match(message.previewText!, /`bbbbbbb`/);
  }
  const receipt = renderDeployReceiptCard({ ...base, success: true, previousPid: 1, newPid: 2, ranNpmCi: true });
  parts(receipt, 0x22C55E);
  assert.match(receipt.previewText!, /部署成功\n健康核验通过，服务已切换至 `bbbbbbb`，无需操作。\n-# PID 1 → 2 · 已运行 `npm ci`（安装依赖） · 发布编号 self-deploy:123456789abc$/);
  parts(renderDeployReceiptCard({ ...base, success: false, detail: hostile }, secrets), 0xEF4444);
});

test("GitHub URL whitelist rejects ambiguous authority, malformed paths, control bytes and unsafe delimiters", () => {
  const url = "https://github.com/owner/repo/issues/3#issuecomment-17";
  assert.equal(parseSafeGitHubUrl(url), url);
  for (const bad of [undefined, 1, "javascript:alert(1)", "https://github.com.evil/owner/repo", "https://github.com@evil.test/owner/repo",
    "http://github.com/owner/repo", "https://github.com/owner", "https://github.com/../repo", ...["<", ">", "'", "\"", "`", "\\", " ", "\n", "\0"].map(ch => url + ch)]) {
    assert.equal(parseSafeGitHubUrl(bad), undefined);
  }
  const github = renderGitHubEventCard({ id: "x", type: "IssuesEvent", action: "opened", url, title: hostile, repository: "owner/repo", actor: secret }, secrets);
  assert.equal(parts(github, 0x3B82F6)[0].type, C.Section);
});

test("guards reject invalid sections, excessive nested counts, text, orphan files, modal controls and duplicate or oversized IDs", () => {
  const text = { type: C.TextDisplay, content: "ok" };
  const button = { type: C.Button, style: ButtonStyle.Secondary, label: "go", custom_id: "action" };
  const section = { type: C.Section, components: [text], accessory: button };
  const row = { type: C.ActionRow, components: [button] };
  const valid = { kind: "v2", flags: 32768, components: [section] };
  const validate = (patch: object) => assertValidV2Message({ ...valid, ...patch } as RenderedV2Message);
  validate({});
  validate({ components: Array(40).fill({ ...text, content: "x".repeat(100) }) });
  for (const patch of [{ flags: 0 }, { content: undefined }, { embeds: [] }, { components: [] }, { components: [row, section] },
    { components: [{ ...section, accessory: undefined }] }, { components: [{ ...section, accessory: text }] },
    ...[[], [button], Array(4).fill(text)].map(components => ({ components: [{ ...section, components }] })),
    { components: [...Array(38).fill(text), section] }, { components: [{ ...text, content: "x".repeat(3999) }, section] },
    { files: [{ name: "a", data: Buffer.from("x") }] }, { components: [{ type: C.File, file: { url: "attachment://a" } }] },
    ...[{ custom_id: "" }, { custom_id: "测".repeat(34) }, { label: "x".repeat(81) }].map(fields => ({ components: [{ ...row, components: [{ ...button, ...fields }] }] }))]) {
    assert.throws(() => validate(patch), /invalid_discord_/);
  }
  const modal = renderWorkGateModal(gate, secrets);
  const label = modal.components[0];
  assert.ok(label.type === C.Label);
  for (const patch of [{ title: "x".repeat(46) }, { components: [] }, { components: Array(6).fill(label) },
    { components: [{ ...label, label: "x".repeat(46) }] }, { components: [{ ...label, component: { ...label.component, disabled: true } }] }]) {
    assert.throws(() => assertValidModal({ ...modal, ...patch } as RenderedModal), /invalid_discord_/);
  }
});

test("configuration cards use bounded ids, private-safe diffs and a lossless JSON routing modal", () => {
  const id = "abcdef123456";
  const preview = renderConfigPreviewCard({ id, title: hostile, changed: true, editable: true, detail: hostile.repeat(80) }, secrets);
  const controls = buttons(preview, 0xF59E0B);
  assert.deepEqual(controls.map(b => b.label), ["确认应用", "取消", "编辑高级路由"]);
  assert.equal(preview.files?.length, 1);
  const fields = { defaultRoute: "notice", stageField: "Stage", issue: '{"ready":"agent"}', pullRequest: '{"opened":"notice"}' };
  const modal = renderRepoRoutingModal(id, fields, secrets);
  assertValidModal(modal);
  assert.deepEqual(modal.components.map(row => row.type === C.Label && row.component.custom_id), ["default_route", "issue_routing", "pr_routing", "stage_field"]);
  assert.throws(() => renderRepoRoutingModal(id, { ...fields, issue: secret }, secrets));
  assert.throws(() => renderRepoRoutingModal(id, { ...fields, issue: "a".repeat(4001) }));
  for (const value of [...controls.map(b => b.custom_id), modal.custom_id]) {
    assert.ok(Buffer.byteLength(value) <= 100);
    assert.equal(encodeCustomId(decodeCustomId(value)!), value);
  }
  for (const value of ["cfg:invalid:abcdef123456", "cfg:confirm:bad", "cfg:cancel:abcdef123456:extra"]) assert.equal(decodeCustomId(value), null);
  assert.equal(buttons(renderConfigReceiptCard("applied", hostile, secrets), 0x22C55E).length, 0);
  const list = renderChannelListCard({ page: 0, scope: "bindings", total: 1, items: [{ channelId: "123", title: "topic", detail: hostile }] }, secrets);
  parts(list, 0x3B82F6);
  assert.match(list.previewText!, /<#123> · topic/);
});

test("review: a diff expanded by redaction attaches the complete safe text while the preview fits V2", () => {
  const detail = "zz ".repeat(900);
  const preview = renderConfigPreviewCard({ id: "abcdef123456", title: "配置", changed: true, detail }, ["zz"]);
  assertValidV2Message(preview);
  assert.ok(preview.previewText!.length <= 4000);
  assert.match(preview.previewText!, /完整差异见附件/);
  assert.equal(preview.files?.[0].name, "config-diff.txt");
  assert.equal(preview.files?.[0].data.toString(), "[REDACTED] ".repeat(900));
  const shrunk = renderConfigPreviewCard({ title: "配置", changed: false, detail: (secret + " ").repeat(170) }, secrets);
  assertValidV2Message(shrunk);
  assert.equal(shrunk.files, undefined);
});
