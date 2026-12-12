import assert from "node:assert/strict";
import test from "node:test";
import { ButtonStyle, ComponentType as C, MessageFlags } from "discord.js";
import { assertValidModal, assertValidV2Message, decodeCustomId, encodeCustomId, listPageSize, parseSafeGitHubUrl,
  renderBucketsListCard, renderDeployPreflightCard, renderDeployReceiptCard, renderDeployUpdateCard,
  renderFrictionsListCard, renderGatesListCard, renderGitHubEventCard, renderHumanGateV2Card, renderReposListCard,
  renderStatusCard, renderWorkGateCard, renderWorkGateModal, renderWorksListCard, renderWorkStepCard,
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
    assert.deepEqual(actions.map(item => item.label), ["关闭并回收", "移交人工"]);
    assert.deepEqual(actions.map(item => item.custom_id), ["cpw:close:w_123:3", "cpw:handoff:w_123:3"]);
    assert.ok(actions.every(item => item.style === ButtonStyle.Secondary && item.disabled === !["idle_warm", "hibernated"].includes(status)));
    assert.doesNotMatch(message.previewText!, /^# 假|^> |\]\(|https?:\/\/|@everyone|<@123>/m);
  }
  assert.equal(renderWorkStepCard({ ...base, status: "done", summary: "a".repeat(1600) }).files, undefined);
  const long = renderWorkStepCard({ ...base, status: "done", summary: "a".repeat(1600), artifacts: [`output ${secret}`] }, secrets);
  assert.equal(long.files?.[0].name, "step-3-summary.md");
  assert.equal(long.files?.[0].data.toString(), `${"a".repeat(1600)}\n产物\n- output [REDACTED]`);
  assert.match(long.previewText!, /省略 \d+ 个字符，完整摘要与产物见附件/);
  assert.ok(parts(long, 0x22C55E).some(item => item.type === C.File && item.file.url === "attachment://step-3-summary.md"));
});

test("legacy 128-character work IDs do not discard a receipt or an entire page", () => {
  const workId = "w_" + "a".repeat(126);
  const legacy = renderWorkStepCard({ repo: "acme/widget-app", workId, status: "idle_warm", stepSeq: 1, summary: "legacy result" });
  assert.equal(buttons(legacy, 0xF59E0B).length, 0);
  assert.match(legacy.previewText!, /legacy result.*\/close/s);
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
  assert.match(prior.previewText!, /第 1 步 · 热待命\n-# 已有后续步骤，请在新卡片操作。/);
  assert.ok(buttons(prior, 0xF59E0B).every(button => button.disabled));
  assert.throws(() => renderWorksListCard({ scope: "filter", page: 0, total: 0, items: [] }), /list_scope/);
});

test("work gates show semantic choices, safe notes, a Label modal and a disabled resolution", () => {
  const open = buttons(renderWorkGateCard(gate, secrets), 0xF59E0B);
  assert.deepEqual(open.map(item => item.style), [ButtonStyle.Success, ButtonStyle.Danger, ButtonStyle.Secondary, ButtonStyle.Secondary]);
  assert.equal(open[0].label, "同意 [REDACTED]");
  assert.equal(open.at(-1)!.label, "附说明裁决…");
  assert.equal(open.at(-1)!.custom_id, `cpg:m:${gateId}`);
  for (const decision of ["approved", "rejected"] as const) {
    const message = renderWorkGateCard({ ...gate, resolved: { decision, userId: "42", option: "选择", note: hostile, unix: 123 } }, secrets);
    assert.ok(buttons(message, decision === "approved" ? 0x22C55E : 0xEF4444).every(item => item.disabled));
    assert.match(message.previewText!, /-# 已由 <@42> 裁决：选择（.*） · <t:123:R>$/);
    assert.doesNotMatch(message.previewText!, /@everyone|<@123>|https?:\/\//);
  }
  const modal = renderWorkGateModal({ ...gate, note: secret }, secrets);
  assertValidModal(modal);
  assert.equal(modal.custom_id, `cpg:ms:${gateId}`);
  assert.equal(modal.title, "裁决 · 发布 [REDACTED]");
  assert.ok(!JSON.stringify(modal).includes(secret));
  const [choice, note] = modal.components;
  assert.ok(choice.type === C.Label && choice.component.type === C.StringSelect);
  assert.deepEqual(choice.component.options[0], { label: "同意 [REDACTED]", value: "0", description: "[REDACTED]" });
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

test("status uses health, readiness and release validity and shows refresh, counts and shortcuts", () => {
  const base = { ok: true, ready: true, release: { mode: "dist", sha: "a".repeat(40) }, pid: 345, runtimeVersion: 3, repos: 2, running: 1,
    blocked: 2, idleWarm: 3, hibernated: 4, openGates: 5, pendingEffects: 6, frictions: 7, policyLoadedUnix: 100 };
  const message = renderStatusCard(base);
  const section = parts(message, 0x22C55E)[0];
  assert.ok(section.type === C.Section && section.accessory.type === C.Button && "label" in section.accessory);
  assert.equal(section.accessory.label, "刷新");
  assert.deepEqual(buttons(message, 0x22C55E).map(item => item.label), ["活跃工作", "开放门禁", "最近摩擦"]);
  assert.match(message.previewText!, /`aaaaaaa`.*PID 345.*运行.*阻塞中.*待命.*休眠.*开放门禁.*待核查效应.*累计摩擦.*<t:100:R>/s);
  assert.doesNotMatch(message.previewText!, /a{40}|\{"/);
  for (const change of [{ ok: false }, { ready: false }, { release: { mode: "invalid", sha: null } }, { release: { mode: "dist", sha: "abc" } }]) {
    parts(renderStatusCard({ ...base, ...change }), 0xEF4444);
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
    assert.equal(components.filter(item => item.type === C.Section).length, listPageSize);
    assert.ok(!JSON.stringify(message).includes("切换范围"));
    assert.deepEqual(buttons(message, color).map(item => [item.label, item.disabled]), [["上一页", true], ["下一页", false]]);
    const end = render({ page: 1, total: listPageSize + 1, scope: "active", items: [{ title: "last" }] });
    assert.deepEqual(buttons(end, color).map(item => item.disabled), [false, true]);
  }
});

test("deployment cards pin short SHAs, expiry, disabled actions, health and a final receipt marker", () => {
  const base = { id: "123456789abc", currentSha: "a".repeat(40), targetSha: "b".repeat(40) };
  const preview = renderDeployPreflightCard({ ...base, behind: 2, subjects: [`abcdef0 ${hostile}`], typecheck: true, expireUnix: 123 }, secrets);
  assert.deepEqual(buttons(preview, 0xF59E0B).map(item => item.style), [ButtonStyle.Danger, ButtonStyle.Secondary]);
  assert.match(preview.previewText!, /`aaaaaaa` → 目标提交 `bbbbbbb`.*`abcdef0`.*-# 确认有效期至 <t:123:R>/s);
  for (const status of ["queued", "cancelled", "failed"] as const) {
    const message = renderDeployUpdateCard({ ...base, status, error: hostile }, secrets);
    const actions = buttons(message, status === "queued" ? 0x3B82F6 : status === "cancelled" ? 0x64748B : 0xEF4444);
    assert.ok(actions.length === 2 && actions.every(item => item.disabled));
    assert.match(message.previewText!, /`bbbbbbb`/);
  }
  const receipt = renderDeployReceiptCard({ ...base, success: true, previousPid: 1, newPid: 2, ranNpmCi: true });
  parts(receipt, 0x22C55E);
  assert.match(receipt.previewText!, /`bbbbbbb`.*1 → 2.*npm ci.*健康核验通过.*-# self-deploy:123456789abc$/s);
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
