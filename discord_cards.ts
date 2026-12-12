import { ButtonStyle, ComponentType as C, MessageFlags, TextInputStyle, type APIButtonComponentWithCustomId,
  type APIComponentInContainer, type APIMessageComponent, type APIMessageTopLevelComponent,
  type APIModalInteractionResponseCallbackData, type APITextDisplayComponent } from "discord.js";
import type { GitHubEvent } from "./github_templates.ts";
import { redactOutbound } from "./text_redact.ts";

export interface RenderedV2Message {
  readonly kind: "v2";
  readonly components: readonly APIMessageTopLevelComponent[];
  readonly flags: number;
  readonly files?: readonly { readonly name: string; readonly data: Buffer }[];
  readonly previewText?: string;
}
export type RenderedModal = APIModalInteractionResponseCallbackData;
export type OutboundDiscordMessage = { readonly kind: "text"; readonly content: string } | RenderedV2Message;
export type InteractionResult = { action: "update"; message: OutboundDiscordMessage }
  | { action: "reply"; message: OutboundDiscordMessage; ephemeral?: boolean } | { action: "noop" };
export type InteractionPlan = { mode: "modal"; modal: RenderedModal }
  | { mode: "defer_update"; run: () => Promise<InteractionResult> }
  | { mode: "defer_reply"; ephemeral: boolean; run: () => Promise<InteractionResult> };

/** Discord.js takes AttachmentPayloads for interactions and RawFiles for REST. */
export function interactionV2Options(message: RenderedV2Message) {
  assertValidV2Message(message);
  return { flags: MessageFlags.IsComponentsV2 as const, components: [...message.components], allowedMentions: { parse: [], repliedUser: false },
    attachments: [],
    ...(message.files && { files: message.files.map(({ name, data }) => ({ name, attachment: data })) }) };
}

const colors = { green: 0x22C55E, blue: 0x3B82F6, amber: 0xF59E0B, red: 0xEF4444, slate: 0x64748B, purple: 0x8B5CF6 };
const views = ["status", "works", "gates", "frictions", "buckets", "repos"] as const;
export type CardView = typeof views[number];
export type CardAction =
  | { kind: "decision"; gateId: string; index: number }
  | { kind: "modal" | "submit"; gateId: string }
  | { kind: "close" | "handoff"; workId: string; stepSeq: number }
  | { kind: "view"; view: CardView; scope: string; page: number; token?: string }
  | { kind: "item"; view: CardView; id: string };

const token = (value: string) => /^[A-Za-z0-9_-]+$/.test(value);
const integer = (value: string) => /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value));
const isView = (value: string): value is CardView => views.some(view => view === value);

/** Pages and option indices are zero-based. Step zero is reserved for legacy work without a step receipt. */
export function decodeCustomId(value: unknown): CardAction | null {
  if (typeof value !== "string" || Buffer.byteLength(value) > 100) return null;
  const parts = value.split(":");
  if (!parts.every(token)) return null;
  const [prefix, op, id, number, extra] = parts;
  if (prefix === "cpg") {
    const legacy = parts.length === 3 && op.startsWith("g_");
    const gateId = legacy ? op : id;
    if (!/^g_[a-f0-9]{32}$/.test(gateId)) return null;
    if (parts.length === 3 && (op === "m" || op === "ms")) return { kind: op === "m" ? "modal" : "submit", gateId };
    const index = legacy ? id : number;
    if ((legacy || (op === "d" && parts.length === 4)) && integer(index)) return { kind: "decision", gateId, index: Number(index) };
  }
  if (prefix === "cpw" && parts.length === 4 && (op === "close" || op === "handoff") && /^[A-Za-z0-9]/.test(id) && integer(number)) {
    return { kind: op, workId: id, stepSeq: Number(number) };
  }
  if (prefix === "cpv" && parts.length === 4 && op === "item" && isView(id)) return { kind: "item", view: id, id: number };
  if (prefix === "cpv" && (parts.length === 4 || parts.length === 5) && isView(op) && integer(number)) {
    return { kind: "view", view: op, scope: id, page: Number(number), ...(extra && { token: extra }) };
  }
  return null;
}

export function encodeCustomId(action: CardAction): string {
  let id: string;
  switch (action.kind) {
    case "decision": id = `cpg:d:${action.gateId}:${action.index}`; break;
    case "modal": case "submit": id = `cpg:${action.kind === "modal" ? "m" : "ms"}:${action.gateId}`; break;
    case "close": case "handoff": id = `cpw:${action.kind}:${action.workId}:${action.stepSeq}`; break;
    case "view":
      if (!token(action.scope)) throw new Error("invalid_card_action");
      id = `cpv:${action.view}:${action.scope}:${action.page}${action.token === undefined ? "" : `:${action.token}`}`;
      break;
    case "item": id = `cpv:item:${action.view}:${action.id}`; break;
  }
  if (!decodeCustomId(id)) throw new Error("invalid_card_action");
  return id;
}

export function parseSafeGitHubUrl(url: unknown): string | undefined {
  if (typeof url !== "string" || url.length > 512 || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^\s<>"'`\\]*)?$/.test(url)) return;
  if (/[\p{Cc}\p{Cf}]/u.test(url) || url.split("/").some(part => /^(?:\.|%2e){1,2}$/i.test(part))) return;
  return url;
}

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(`invalid_discord_${reason}`);
}
function checkId(ids: Set<string>, id: string) {
  check(typeof id === "string" && id && Buffer.byteLength(id) <= 100 && !ids.has(id), "custom_id");
  ids.add(id);
}

/** Validate the actual tree, including nested accessories and the multipart attachment manifest. */
export function assertValidV2Message(message: Omit<RenderedV2Message, "kind"> & { readonly kind?: "v2" }): void {
  check(Number.isSafeInteger(message.flags) && (message.flags & MessageFlags.IsComponentsV2), "flags");
  check(!("content" in message) && !("embeds" in message), "legacy_content");
  const files = new Set((message.files ?? []).map(file => file.name));
  check(files.size === (message.files?.length ?? 0), "duplicate_files");
  const ids = new Set<string>();
  let count = 0, length = 0;
  function visit(component: APIMessageComponent) {
    check(++count <= 40, "component_count");
    if (component.type === C.TextDisplay) {
      check(typeof component.content === "string" && component.content.length > 0 && (length += component.content.length) <= 4000, "text_length");
    } else if (component.type === C.Section) {
      check(component.components.length >= 1 && component.components.length <= 3 && component.components.every(child => child.type === C.TextDisplay), "section_text");
      check(component.accessory?.type === C.Button || component.accessory?.type === C.Thumbnail, "section_accessory");
      visit(component.accessory);
    } else if (component.type === C.File) {
      const name = component.file?.url?.match(/^attachment:\/\/([^/\\]+)$/)?.[1];
      check(name && files.delete(name), "attachment");
    } else if (component.type === C.Button) {
      if (component.style === ButtonStyle.Link) check(parseSafeGitHubUrl(component.url) && !("custom_id" in component), "link");
      else if (component.style !== ButtonStyle.Premium) checkId(ids, component.custom_id);
      check(!("label" in component) || (component.label?.length ?? 0) <= 80, "button_label");
    } else if (component.type === C.ActionRow) {
      check(component.components.length > 0 && component.components.length <= 5 &&
        (component.components.length === 1 || component.components.every(child => child.type === C.Button)), "action_row");
    } else if ((component.type >= C.UserSelect && component.type <= C.ChannelSelect) || component.type === C.StringSelect) {
      check("custom_id" in component, "select_id");
      checkId(ids, component.custom_id);
    }
    if ("components" in component) component.components.forEach(visit);
  }
  check(message.components.length > 0, "empty");
  message.components.forEach(visit);
  check(!files.size, "unreferenced_file");
}

export function assertValidModal(modal: RenderedModal): void {
  check(modal.title.length > 0 && modal.title.length <= 45, "modal_title");
  check(modal.components.length >= 1 && modal.components.length <= 5, "modal_count");
  const ids = new Set<string>();
  checkId(ids, modal.custom_id);
  for (const label of modal.components) {
    check(label.type === C.Label && label.label.length > 0 && label.label.length <= 45, "modal_label");
    check(!("disabled" in label && label.disabled) && !("disabled" in label.component && label.component.disabled), "modal_disabled");
    checkId(ids, label.component.custom_id);
    if (label.component.type === C.StringSelect) check(label.component.options.length > 0 && label.component.options.length <= 25, "modal_options");
  }
}

type Secrets = readonly string[];
function clip(text: string, max: number) {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}
/** Neutralize Discord markup before inserting untrusted text into our own headings or paragraphs. */
function external(value: string, secrets: Secrets, max = 1600) {
  return clip(redactOutbound(value, secrets)
    .replace(/[\u202a-\u202e\u2066-\u2069]/gu, "")
    .replaceAll("://", "：//").replace(/\bwww\./gi, "www．")
    .replace(/[@<>`\\*~|]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0xFEE0))
    .replace(/\](?=\s*\()/g, "］").replaceAll("__", "＿＿")
    .replace(/^([ \t]*)(#{1,6}|-#|[-+]|\d+\.)(?=\s)/gm, (_, indent, marker: string) =>
      indent + marker.replace(/[#.+-]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0xFEE0))), max);
}
const line = (value: string, secrets: Secrets, max = 180) => external(value.replace(/\s+/g, " ").trim(), secrets, max);
const time = (unix: number) => `<t:${Math.floor(unix)}:R>`;
const sha = (value: string) => `\`${value.slice(0, 7)}\``;
const headline = (value: string, secrets: Secrets) => line(value, secrets).replace(/\b[a-f0-9]{40}\b/gi, sha);
const text = (content: string): APITextDisplayComponent => ({ type: C.TextDisplay, content });
const separator = { type: C.Separator } as const;
function button(custom_id: string, label: string, style: APIButtonComponentWithCustomId["style"] = ButtonStyle.Secondary,
  disabled = false): APIButtonComponentWithCustomId {
  return { type: C.Button, style, custom_id, label, disabled };
}
function rows(buttons: APIButtonComponentWithCustomId[]): APIComponentInContainer[] {
  const result: APIComponentInContainer[] = [];
  for (let i = 0; i < buttons.length; i += 5) result.push({ type: C.ActionRow, components: buttons.slice(i, i + 5) });
  return result;
}

/** Final serialization boundary shared by messages and modals. Never rewrite routing IDs or option values. */
function redactDisplay<T>(tree: T, secrets: Secrets): T {
  return JSON.parse(JSON.stringify(tree, function (key, value) {
    if (typeof value !== "string") return value;
    if (key === "value" && this.type !== C.TextInput) return value;
    if (!["content", "label", "description", "placeholder", "title", "value"].includes(key)) return value;
    const clean = key === "content" ? redactOutbound(value, secrets) : external(value, secrets, 4000);
    if (key === "label") return clip(clean, this.type === C.Button ? 34 : this.type === C.Label ? 45 : 100);
    if (key === "description") return clip(clean, 100);
    if (key === "title") return clip(clean.replace(/\s+/g, " "), 45);
    if (key === "value" && this.type === C.TextInput) return clip(clean, this.max_length ?? 4000);
    return clean;
  }));
}

function card(accent_color: number, parts: APIComponentInContainer[], secrets: Secrets, attachment?: { name: string; text: string }): RenderedV2Message {
  const files = attachment && [{ name: attachment.name, data: Buffer.from(redactOutbound(attachment.text, secrets)) }];
  if (attachment) {
    const controls = parts.findIndex(part => part.type === C.ActionRow);
    parts.splice(controls < 0 ? parts.length : controls, 0, { type: C.File, file: { url: `attachment://${attachment.name}` } });
  }
  const components = redactDisplay<APIMessageTopLevelComponent[]>([{ type: C.Container, accent_color, components: parts }], secrets);
  const previewText = components.flatMap(container => container.type === C.Container ? container.components.flatMap(part =>
    part.type === C.TextDisplay ? [part.content] : part.type === C.Section ? part.components.map(item => item.content) : []) : []).join("\n");
  const message: RenderedV2Message = { kind: "v2", flags: MessageFlags.IsComponentsV2, components, previewText, ...(files && { files }) };
  assertValidV2Message(message);
  return message;
}

const stepStates = {
  idle_warm: [colors.amber, "热待命", "可继续派发，空闲 20 分钟后休眠。"],
  hibernated: [colors.slate, "已休眠", "继续派发即可唤醒。"],
  done: [colors.green, "已完成", "无需操作。"], stopped: [colors.slate, "已停止", "无需操作。"],
  handed_off: [colors.slate, "已移交人工", "请人工接手。"], failed: [colors.red, "执行失败", "请核对失败原因。"],
} as const;
export type WorkStepView = { repo: string; workId: string; stepSeq: number; status: keyof typeof stepStates;
  branchName?: string | null; summary?: string | null; artifacts?: readonly string[]; actionsDisabled?: boolean };
export function renderWorkStepCard(view: WorkStepView, secrets: Secrets = []) {
  const { workId, stepSeq, status } = view;
  const [color, state, next] = stepStates[status];
  const disabled = view.actionsDisabled || (status !== "idle_warm" && status !== "hibernated");
  const heading = stepSeq ? `第 ${stepSeq} 步 · ${state}` : state;
  const hint = view.actionsDisabled ? "-# 已有后续步骤，请在新卡片操作。" : next;
  const full = redactOutbound([view.summary, ...(view.artifacts?.length ? ["产物", ...view.artifacts.map(item => `- ${item}`)] : [])].filter(Boolean).join("\n"), secrets);
  const attachment = full.length > 1600 ? { name: stepSeq ? `step-${stepSeq}-summary.md` : `work-${workId}-summary.md`, text: full } : undefined;
  const excerpt = attachment ? full.slice(0, 500).replace(/[\uD800-\uDBFF]$/, "") : full;
  const parts: APIComponentInContainer[] = [text(`### [${headline(view.repo, secrets)}] ${heading}\n${hint}\n-# 工作 \`${workId}\`${view.branchName ? ` · 分支 ${line(view.branchName, secrets)}` : ""}`)];
  if (full) parts.push(separator, text(external(excerpt, secrets, 3200) + (attachment ? `…\n-# 省略 ${full.length - excerpt.length} 个字符，完整摘要与产物见附件。` : "")));
  // Older work IDs can be 128 bytes. Never truncate a routing key to fit Discord's 100-byte limit.
  if (Buffer.byteLength(`cpw:handoff:${workId}:${stepSeq}`) <= 100) {
    parts.push(...rows((["close", "handoff"] as const).map(kind => button(encodeCustomId({ kind, workId, stepSeq }),
      kind === "close" ? "关闭并回收" : "移交人工", ButtonStyle.Secondary, disabled))));
  } else if (!disabled) parts.push(text("请用 `/close` 关闭当前租约，或用 `/close handoff` 移交人工。"));
  return card(color, parts, secrets, attachment);
}

export type WorkGateChoice = { label: string; decision?: "approved" | "rejected"; description?: string };
export type WorkGateView = { gateId: string; workId: string; title: string; payload: string; payloadHash: string; options: readonly WorkGateChoice[];
  resolved?: { decision: "approved" | "rejected"; userId: string; option: string; note?: string | null; unix: number } };
const choiceStyle = (option: WorkGateChoice) => option.decision === "approved" ? ButtonStyle.Success
  : option.decision === "rejected" ? ButtonStyle.Danger : ButtonStyle.Secondary;
export function renderWorkGateCard(view: WorkGateView, secrets: Secrets = [], allowNote = true) {
  const { gateId, resolved, options } = view;
  const approved = resolved?.decision === "approved";
  const status = !resolved ? "需要确认" : approved ? "已批准" : "已拒绝";
  const header = `### ${status} · ${headline(view.title, secrets)}\n-# 工作 \`${view.workId}\` · 门禁 \`${gateId}\` · 校验 \`${view.payloadHash.slice(0, 16)}\``;
  const actor = resolved && (/^\d{1,20}$/.test(resolved.userId) ? `<@${resolved.userId}>` : line(resolved.userId, secrets, 60));
  const footer = resolved
    ? `-# 已由 ${actor} 裁决：${line(resolved.option, secrets, 100)}${resolved.note ? `（${line(resolved.note, secrets, 500)}）` : ""} · ${time(resolved.unix)}`
    : `请选择一项，或回复 \`/gate ${gateId} <序号|选项> [说明]\`。裁决前工作暂停。`;
  const parts: APIComponentInContainer[] = [text(header), separator];
  // Reserve space for all 25 receipt choices and the decision before sizing the excerpt.
  const labels = options.slice(0, 25).map((option, index) => `${index + 1}. ${line(option.label, secrets, 105)}`).join("\n");
  const budget = Math.max(0, Math.min(1400, 3900 - header.length - labels.length - footer.length));
  const payload = redactOutbound(view.payload, secrets);
  const excerpt = payload.slice(0, budget).replace(/[\uD800-\uDBFF]$/, "");
  const attachment = payload.length > excerpt.length ? { name: `gate-${gateId}.md`, text: payload } : undefined;
  if (payload) parts.push(text(external(excerpt, secrets) + (attachment ? `…\n-# 省略 ${payload.length - excerpt.length} 个字符，完整说明见附件。` : "")));
  if (labels) parts.push(text(labels));
  if (!resolved) parts.push(text(footer));
  const buttons = options.slice(0, 25).map((option, index) => button(encodeCustomId({ kind: "decision", gateId, index }),
    option.label, choiceStyle(option), !!resolved));
  if (allowNote) buttons.push(button(encodeCustomId({ kind: "modal", gateId }), "附说明裁决…", ButtonStyle.Secondary, !!resolved));
  parts.push(...rows(buttons));
  if (resolved) parts.push(text(footer));
  return card(!resolved ? colors.amber : approved ? colors.green : colors.red, parts, secrets, attachment);
}

export function renderWorkGateModal(view: Pick<WorkGateView, "gateId" | "options" | "title"> & { note?: string }, secrets: Secrets = []): RenderedModal {
  const modal = redactDisplay<RenderedModal>({ custom_id: encodeCustomId({ kind: "submit", gateId: view.gateId }), title: `裁决 · ${view.title}`,
    components: [
      { type: C.Label, label: "裁决选项", component: { type: C.StringSelect, custom_id: "choice", placeholder: "请选择一项",
        options: view.options.slice(0, 25).map(({ label, description }, index) => ({ label, value: String(index), ...(description && { description }) })) } },
      { type: C.Label, label: "补充说明", description: "说明将随裁决一起显示。", component: { type: C.TextInput, custom_id: "note",
        style: TextInputStyle.Paragraph, required: false, max_length: 500, placeholder: "说明理由或后续要求", ...(view.note && { value: view.note }) } },
    ] }, secrets);
  assertValidModal(modal);
  return modal;
}

export function renderHumanGateV2Card(view: { textBlocks: readonly string[]; buttons: readonly { label: string; customId: string; optionId: string }[];
  attachment: { filename: string; bytes: Buffer } | null; omitted?: number }, secrets: Secrets = []) {
  const parts: APIComponentInContainer[] = view.textBlocks.map((block, index) => text((index === 0 ? "### " : "") + external(block, secrets, 4000)));
  if (view.omitted) parts.push(text(`-# 省略 ${view.omitted} 个字符，完整原文见附件。`));
  const buttons = view.buttons.map(({ label, customId, optionId }) => button(customId, label,
    ["confirm", "reject", "rejected"].includes(optionId) ? ButtonStyle.Danger : ["approve", "approved"].includes(optionId) ? ButtonStyle.Success : ButtonStyle.Secondary));
  parts.push(...rows(buttons));
  return card(colors.amber, parts, secrets, view.attachment ? { name: view.attachment.filename, text: view.attachment.bytes.toString("utf8") } : undefined);
}

export type StatusView = { ok: boolean; ready: boolean; release: { mode: string; sha: string | null }; pid: number; runtimeVersion: number;
  repos: number; running: number; blocked: number; idleWarm: number; hibernated: number; openGates: number; pendingEffects: number;
  frictions: number; policyLoadedUnix: number };
const viewId = (view: CardView, scope: string, page = 0, token?: string) => encodeCustomId({ kind: "view", view, scope, page, token });
export function renderStatusCard(view: StatusView, secrets: Secrets = []) {
  const { release } = view;
  const valid = release.mode === "checkout" || (release.mode === "dist" && !!release.sha && /^[a-f0-9]{40}$/.test(release.sha));
  const healthy = view.ok && view.ready && valid;
  const state = healthy ? "控制面运行正常" : !view.ok ? "服务异常" : !view.ready ? "Discord 未就绪" : "发布清单无效";
  return card(healthy ? colors.green : colors.red, [
    { type: C.Section, components: [text(`### ${state}\n${healthy ? "无需操作。" : "请核对服务与部署日志。"}`),
      text(`-# ${line(release.mode, secrets)} ${valid && release.sha ? sha(release.sha) : ""} · PID ${view.pid} · 运行时 v${view.runtimeVersion}`)],
      accessory: button(viewId("status", "current"), "刷新") }, separator,
    text(`**运行** ${view.running} · **阻塞中** ${view.blocked}\n**待命** ${view.idleWarm} · **休眠** ${view.hibernated}`), separator,
    text(`**开放门禁** ${view.openGates} · **待核查效应** ${view.pendingEffects} · **累计摩擦** ${view.frictions}\n-# ${view.repos} 个仓库 · 策略加载 ${time(view.policyLoadedUnix)}`),
    ...rows([button(viewId("works", "active"), "活跃工作"), button(viewId("gates", "open"), "开放门禁"), button(viewId("frictions", "recent"), "最近摩擦")]),
  ], secrets);
}

export function renderDetailCard(title: string, detail: string, secrets: Secrets = []) {
  const full = redactOutbound(detail, secrets);
  const preview = full.slice(0, 3400).replace(/[\uD800-\uDBFF]$/, "");
  const attachment = full.length > preview.length ? { name: "details.md", text: full } : undefined;
  return card(colors.blue, [text(`### ${headline(title, secrets)}`), separator,
    text(external(preview, secrets, 3400) + (attachment ? `…\n-# 省略 ${full.length - preview.length} 个字符，完整记录见附件。` : ""))], secrets, attachment);
}

export const listPageSize = 8;
export type ListView = { scope: string; page: number; total: number; token?: string;
  /** Only the requested page, filtered for the current actor and tenant before rendering. */
  items: readonly { title: string; detail?: string; id?: string }[];
  scopes?: readonly { label: string; value: string; description?: string }[] };
const listTitles = { works: "工作租约", gates: "门禁", frictions: "最近摩擦", buckets: "分桶历史", repos: "仓库" };
function renderList(view: keyof typeof listTitles, model: ListView, secrets: Secrets) {
  const { items, page, total, scope, scopes, token: queryToken } = model;
  check(scope !== "filter", "list_scope");
  check(items.length <= listPageSize, "page_size");
  const pages = Math.max(1, Math.ceil(total / listPageSize));
  const id = (index: number) => viewId(view, scope, index, queryToken);
  const parts: APIComponentInContainer[] = [text(`### ${listTitles[view]} · 共 ${total} 条\n-# 第 ${page + 1} / ${pages} 页`), separator];
  if (!items.length) parts.push(text("没有匹配的记录，无需操作。"));
  for (const item of items) {
    const entry = text(`**${line(item.title, secrets, 130)}**${item.detail ? `\n${line(item.detail, secrets, 280)}` : ""}`);
    parts.push(item.id && Buffer.byteLength(`cpv:item:${view}:${item.id}`) <= 100
      ? { type: C.Section, components: [entry], accessory: button(encodeCustomId({ kind: "item", view, id: item.id }), "详情") } : entry);
  }
  if (scopes?.length) {
    check(scopes.length <= 25 && scopes.every(option => token(option.value) && option.value.length <= 100), "scope_options");
    parts.push({ type: C.ActionRow, components: [{ type: C.StringSelect, custom_id: viewId(view, "filter", 0, queryToken), placeholder: "切换范围",
      options: scopes.map(option => ({ ...option, default: option.value === scope })) }] });
  }
  parts.push(...rows([button(id(Math.max(page - 1, 0)), "上一页", ButtonStyle.Secondary, page === 0),
    button(id(page + 1), "下一页", ButtonStyle.Secondary, page + 1 >= pages)]));
  return card(view === "frictions" ? colors.red : colors.blue, parts, secrets);
}
export const renderWorksListCard = (view: ListView, secrets: Secrets = []) => renderList("works", view, secrets);
export const renderGatesListCard = (view: ListView, secrets: Secrets = []) => renderList("gates", view, secrets);
export const renderFrictionsListCard = (view: ListView, secrets: Secrets = []) => renderList("frictions", view, secrets);
export const renderBucketsListCard = (view: ListView, secrets: Secrets = []) => renderList("buckets", view, secrets);
export const renderReposListCard = (view: ListView, secrets: Secrets = []) => renderList("repos", view, secrets);

function deployButtons(id: string, disabled: boolean, gateId?: string) {
  const action = (name: string) => gateId ? `hg:${gateId}:${name}` : `self-deploy:${name}:${id}`;
  return rows([button(action("confirm"), "确认部署", ButtonStyle.Danger, disabled), button(action("cancel"), "取消", ButtonStyle.Secondary, disabled)]);
}
export function renderDeployPreflightCard(view: { id: string; currentSha: string; targetSha: string; behind: number; subjects: readonly string[];
  typecheck: boolean; expireUnix: number }, secrets: Secrets = []) {
  const commits = view.subjects.slice(0, 10).map(subject => line(subject, secrets, 170).replace(/^([a-f0-9]{7,40})\s/, (_, hash) => `${sha(hash)} `));
  const omitted = view.behind - commits.length;
  return card(colors.amber, [text(`### 部署预检通过 · 待更新 ${view.behind} 条提交\n确认后将重启服务。\n当前提交 ${sha(view.currentSha)} → 目标提交 ${sha(view.targetSha)}`),
    separator, text([`重启前 typecheck ${view.typecheck ? "开启" : "关闭"}`, ...commits,
      ...(omitted > 0 ? [`-# 仅列出最近 ${commits.length} 条，另有 ${omitted} 条请在仓库提交历史中查看。`] : [])].join("\n")),
    text(`-# 确认有效期至 ${time(view.expireUnix)}`), ...deployButtons(view.id, false)], secrets);
}
export function renderDeployUpdateCard(view: { id: string; gateId?: string; targetSha: string; status: "queued" | "cancelled" | "failed"; error?: string }, secrets: Secrets = []) {
  const [color, title, next] = view.status === "queued" ? [colors.blue, "部署已入队执行", "等待 LaunchAgent 切换，结果将发到本频道。"] as const
    : view.status === "cancelled" ? [colors.slate, "已取消部署", "无需操作。"] as const
    : [colors.red, "部署失败", line(view.error || "请核对部署日志。", secrets, 500)] as const;
  return card(color, [text(`### ${title} · ${sha(view.targetSha)}\n${next}`), ...deployButtons(view.id, true, view.gateId)], secrets);
}
export function renderDeployReceiptCard(view: { id: string; success: boolean; targetSha?: string; previousPid?: number; newPid?: number;
  ranNpmCi?: boolean; detail?: string }, secrets: Secrets = []) {
  const version = view.targetSha && /^[a-f0-9]{40}$/.test(view.targetSha) ? ` · ${sha(view.targetSha)}` : "";
  const detail = view.success ? `PID ${view.previousPid} → ${view.newPid} · ${view.ranNpmCi ? "已运行" : "跳过"} \`npm ci\`\n健康核验通过，无需操作。`
    : view.detail ? `${line(view.detail, secrets, 700)}${view.detail.includes("请") ? "" : "\n请核对部署日志。"}` : "请检查 LaunchAgent 与本机日志。";
  return card(view.success ? colors.green : colors.red, [text(`### ${view.success ? "部署成功" : "部署失败"}${version}`), separator,
    text(detail), text(`-# self-deploy:${view.id}`)], secrets);
}

/** Only the normalized event URL is eligible to become an external link. */
export function renderGitHubEventCard(event: GitHubEvent, secrets: Secrets = []) {
  const { action, type } = event;
  const merged = type === "PullRequestEvent" && action === "closed" && event.merged === true;
  const color = merged ? colors.purple : type === "ReleaseEvent" ? colors.green : action === "closed" ? colors.slate : colors.blue;
  const n = Number.isSafeInteger(event.number) ? ` #${event.number}` : "";
  const change = action === "opened" ? "已创建" : action === "closed" ? "已关闭" : action === "reopened" ? "已重新打开"
    : action === "ready_for_review" ? "已就绪待评审" : "有更新";
  const headlines = {
    IssuesEvent: `议题${n} ${change}`, PullRequestEvent: `PR${n} ${merged ? "已合并" : action === "opened" ? "已提交" : change}`,
    PullRequestReviewEvent: `PR${n} 收到评审`, PullRequestReviewCommentEvent: `PR${n} 有新的评审评论`,
    IssueCommentEvent: `${event.commentTarget === "pull_request" ? "PR" : "议题"}${n} 有新评论`, CommitCommentEvent: "提交有新评论",
    ReleaseEvent: `发布${event.releasePrerelease ? "预览版" : "新版本"}`, PushEvent: "有新推送",
  };
  const url = parseSafeGitHubUrl(event.url);
  const safe = url && redactOutbound(url, secrets) === url ? url : undefined;
  const details = [event.title, event.tag, event.ref, event.reviewState, event.filePath, event.commentBody, event.pullRequestBody, event.releaseBody,
    event.changeSummary, ...(event.commitSubjects ?? []), event.workflow && [event.workflow.name, event.workflow.status, event.workflow.conclusion].join(" · ")];
  const full = redactOutbound(details.filter(Boolean).join("\n"), secrets);
  const excerpt = full.slice(0, 800).replace(/[\uD800-\uDBFF]$/, "");
  const intro = `### [${headline(event.repository, secrets)}] ${headlines[type]}`;
  const omitted = full.length - excerpt.length;
  const body = [intro, external(excerpt, secrets), omitted ? `-# 省略 ${omitted} 个字符，${safe ? "点击「查看 GitHub」阅读原文。" : "请到仓库查看原文。"}` : "无需操作。"].filter(Boolean).join("\n");
  const when = Date.parse(event.at ?? "");
  const footer = `-# ${line(event.actor || "未知作者", secrets, 100)} · ${Number.isFinite(when) ? time(when / 1000) : "时间未知"}`;
  return card(color, [safe ? { type: C.Section, components: [text(body)],
    accessory: { type: C.Button, style: ButtonStyle.Link, url: safe, label: "查看 GitHub" } } : text(body), text(footer)], secrets);
}
