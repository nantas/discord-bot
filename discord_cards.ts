import { ButtonStyle, ComponentType as C, MessageFlags, TextInputStyle, type APIButtonComponentWithCustomId,
  type APIComponentInContainer, type APIMessageComponent, type APIMessageTopLevelComponent,
  type APIModalInteractionResponseCallbackData, type APITextDisplayComponent } from "discord.js";
import type { BasicWorkflowFields, ConfigPreview, RoutingFields } from "./config_admin.ts";
import type { DeliveryReadiness, WorkMode } from "./control_store.ts";
import type { WorktreeCleanliness } from "./durable_worktree.ts";
import type { GitHubEvent } from "./github_templates.ts";
import { redactOutbound } from "./text_redact.ts";
import { paginateMarkdown } from "./discord_reply.ts";
export { paginateMarkdown };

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
const views = ["status", "works", "gates", "frictions", "buckets", "repos", "channels", "catalog"] as const;
export type CardView = typeof views[number];
export type CardAction =
  | (ReaderSource & ({ kind: "reader"; page: number } | { kind: "thread" }))
  | { kind: "config"; op: "confirm" | "cancel" | "modal" | "submit" | "basic" | "basic_submit" | "delete"; id: string }
  | { kind: "decision"; gateId: string; index: number; revision?: string }
  | { kind: "modal" | "submit"; gateId: string; revision?: string }
  | { kind: "close" | "handoff" | "preserve" | "discard"; workId: string; stepSeq: number }
  | { kind: "view"; view: CardView; scope: string; page: number; token?: string }
  | { kind: "item"; view: CardView; id: string };

const token = (value: string) => /^[A-Za-z0-9_-]+$/.test(value);
const integer = (value: string) => /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value));
const isView = (value: string): value is CardView => views.some(view => view === value);

/** List pages and option indices are zero-based. Reader pages start at 1. Legacy steps use 0. */
export function decodeCustomId(value: unknown): CardAction | null {
  if (typeof value !== "string" || Buffer.byteLength(value) > 100) return null;
  const parts = value.split(":");
  if (!parts.every(token)) return null;
  const [prefix, op, id, number, extra] = parts;
  if (prefix === "cfg" && parts.length === 3 && /^[a-f0-9]{12}$/.test(id)
    && (op === "confirm" || op === "cancel" || op === "modal" || op === "submit" || op === "basic" || op === "basic_submit" || op === "delete")) return { kind: "config", op, id };
  if ((prefix === "cpr" || prefix === "cpt") && (op === "step" || op === "gate" || op === "work")) {
    if (op === "gate" ? !/^g_[a-f0-9]{32}$/.test(id) : !/^[A-Za-z0-9]/.test(id)) return null;
    if (op === "step" && !integer(number)) return null;
    const source: ReaderSource = op === "step" ? { source: op, id, stepSeq: Number(number) } : { source: op, id };
    const length = op === "step" ? 4 : 3;
    if (prefix === "cpt") return op !== "work" && parts.length === length ? { kind: "thread", ...source } : null;
    const page = parts[length];
    return parts.length === length + 1 && integer(page) && Number(page) > 0 ? { kind: "reader", ...source, page: Number(page) } : null;
  }
  if (prefix === "cpg") {
    const legacy = parts.length === 3 && op.startsWith("g_");
    const gateId = legacy ? op : id;
    if (!/^g_[a-f0-9]{32}$/.test(gateId)) return null;
    const revision = op === "d" ? extra : number;
    if (revision && !/^[A-Za-z0-9_-]{43}$/.test(revision)) return null;
    const pinned = revision ? { revision } : {};
    if (parts.length <= 4 && (op === "m" || op === "ms")) return { kind: op === "m" ? "modal" : "submit", gateId, ...pinned };
    const index = legacy ? id : number;
    if ((legacy || (op === "d" && parts.length <= 5)) && integer(index)) return { kind: "decision", gateId, index: Number(index), ...pinned };
  }
  if (prefix === "cpw" && parts.length === 4 && (op === "close" || op === "handoff" || op === "preserve" || op === "discard") && /^[A-Za-z0-9]/.test(id) && integer(number)) {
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
    case "reader": case "thread":
      id = [action.kind === "reader" ? "cpr" : "cpt", action.source, action.id,
        ...(action.source === "step" ? [action.stepSeq] : []), ...(action.kind === "reader" ? [action.page] : [])].join(":");
      break;
    case "config": id = `cfg:${action.op}:${action.id}`; break;
    case "decision": id = `cpg:d:${action.gateId}:${action.index}`; break;
    case "modal": case "submit": id = `cpg:${action.kind === "modal" ? "m" : "ms"}:${action.gateId}`; break;
    case "close": case "handoff": case "preserve": case "discard": id = `cpw:${action.kind}:${action.workId}:${action.stepSeq}`; break;
    case "view":
      if (!token(action.scope)) throw new Error("invalid_card_action");
      id = `cpv:${action.view}:${action.scope}:${action.page}${action.token === undefined ? "" : `:${action.token}`}`;
      break;
    case "item": id = `cpv:item:${action.view}:${action.id}`; break;
  }
  if ("revision" in action && action.revision !== undefined) id += ":" + action.revision;
  if (!decodeCustomId(id)) throw new Error("invalid_card_action");
  return id;
}

export function parseSafeGitHubUrl(url: unknown): string | undefined {
  if (typeof url !== "string" || url.length > 512 || /[\p{Cc}\p{Cf}\s<>"'`\\]/u.test(url)) return;
  const path = url.split(/[?#]/, 1)[0];
  const match = /^https:\/\/github\.com(\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/.*)?$/.exec(path);
  if (!match || path.split("/").some(part => /^(?:\.|%2e){1,2}$/i.test(part))) return;
  const parsed = new URL(url);
  if (parsed.origin !== "https://github.com" || (parsed.pathname !== match[1] && !parsed.pathname.startsWith(`${match[1]}/`))) return;
  return url;
}

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(`invalid_discord_${reason}`);
}
function checkId(ids: Set<string>, id: string) {
  check(typeof id === "string" && id && Buffer.byteLength(id) <= 100 && !ids.has(id), "custom_id");
  ids.add(id);
}

function checkChoices(options: readonly { label: string; value: string; description?: string }[]) {
  const valid = (s: string) => typeof s === "string" && s.trim().length > 0 && s.length <= 100;
  check(Array.isArray(options) && options.length > 0 && options.length <= 25 && options.every(option =>
    option && valid(option.label) && valid(option.value) && (option.description === undefined || valid(option.description))), "select_options");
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
      if (component.style !== ButtonStyle.Premium) {
        check((!!component.emoji || !!component.label?.trim()) && (component.label?.length ?? 0) <= 80, "button_label");
      }
    } else if (component.type === C.ActionRow) {
      check(component.components.length > 0 && component.components.length <= 5 &&
        (component.components.length === 1 || component.components.every(child => child.type === C.Button)), "action_row");
    } else if ((component.type >= C.UserSelect && component.type <= C.ChannelSelect) || component.type === C.StringSelect) {
      check("custom_id" in component, "select_id");
      if (component.type === C.StringSelect) checkChoices(component.options);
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
  let length = 0;
  for (const label of modal.components) {
    if (label.type === C.TextDisplay) {
      check(typeof label.content === "string" && label.content.trim().length && (length += label.content.length) <= 4000, "modal_text");
      continue;
    }
    check(label.type === C.Label && label.label.length > 0 && label.label.length <= 45, "modal_label");
    check(label.description === undefined || (typeof label.description === "string" && label.description.length <= 100), "modal_label_description");
    check(!("disabled" in label && label.disabled) && !("disabled" in label.component && label.component.disabled), "modal_disabled");
    checkId(ids, label.component.custom_id);
    if (label.component.type === C.StringSelect) checkChoices(label.component.options);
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
    .replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, "")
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
    if (key === "label") return clip(clean.trim(), this.type === C.Button ? 34 : this.type === C.Label ? 45 : 100) || "未命名";
    if (key === "description") return clip(clean.trim(), 100) || undefined;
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
  idle_warm: [colors.amber, "热待命", "可继续派发任务，空闲 20 分钟后自动休眠。"],
  hibernated: [colors.slate, "已休眠", "工作已休眠，继续派发即可唤醒。"],
  done: [colors.green, "已完成", "工作租约已结束，无需操作。"], stopped: [colors.slate, "已停止", "工作租约已停止，无需操作。"],
  handed_off: [colors.slate, "已移交人工", "工作现场已保留，请人工接手。接手前工作树将持续保留，不会自动清理或推进。"],
  failed: [colors.red, "执行失败", "工作已终止，不会自动重试。请核对失败原因后重新派发任务。"],
} as const;

/** Preserve layout and GitHub links while neutralizing mentions, disguised links and control characters. */
export function safeMarkdown(value: string, secrets: Secrets = []) {
  const clean = value.replace(/\r\n?/g, "\n").replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, "");
  return redactOutbound(clean, secrets).replace(/[@<>]/g, c => String.fromCharCode(c.charCodeAt(0) + 0xFEE0))
    .replace(/\](?=\s*\()(?:\(([^()\s]+)\))?/g, (match, url) => parseSafeGitHubUrl(url) ? match : "］" + match.slice(1))
    .replace(/\bwww\./gi, "www．")
    // A bare delimiter also catches schemes following digits or punctuation. Never whitelist nested schemes.
    .replace(/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s"'()\[\],;|<>`（）＜＞]+|:\/\//gi,
      url => parseSafeGitHubUrl(url) && !url.slice("https://".length).includes("://") ? url : url.replaceAll("://", "：//"));
}

function excerptOf(value: string, max: number) {
  const [first, more] = paginateMarkdown(value, max - 2);
  return more ? first + "\n…" : first;
}

export type ReaderSource = { source: "gate" | "work"; id: string } | { source: "step"; id: string; stepSeq: number };
function readingButtons(source: ReaderSource, insideThread: boolean) {
  const reader = encodeCustomId({ kind: "reader", ...source, page: 1 });
  const controls = [button(reader, source.source === "gate" ? "查看完整背景" : "查看完整摘要")];
  if (!insideThread && source.source !== "work") controls.push(button(encodeCustomId({ kind: "thread", ...source }), "展开到子区"));
  return rows(controls);
}

export function renderMarkdownReader(source: ReaderSource, content: string, page: number, secrets: Secrets = []) {
  const pages = paginateMarkdown(safeMarkdown(content, secrets), 3300);
  const current = Math.max(1, Math.min(page, pages.length));
  const go = (page: number, label: string, disabled: boolean) => button(encodeCustomId({ ...source, kind: "reader", page }), label, ButtonStyle.Secondary, disabled);
  return card(colors.blue, [text(`### ${source.source === "gate" ? "完整背景" : "完整摘要"} · ${current} / ${pages.length}`),
    text(pages[current - 1]), ...rows([go(Math.max(1, current - 1), "上一页", current === 1), go(current + 1, "下一页", current === pages.length)])], secrets);
}

export function stepMarkdown(view: Pick<WorkStepView, "summary" | "artifacts" | "pendingActions">, secrets: Secrets = []) {
  const summary = safeMarkdown(view.summary ?? "", secrets).trim();
  const artifacts = view.artifacts?.map(item => "- " + safeMarkdown(item, secrets)) ?? [];
  const pending = view.pendingActions?.map(item => "- " + safeMarkdown(item, secrets)) ?? [];
  return [summary, ...(pending.length ? ["**待办**", ...pending] : []), ...(artifacts.length ? ["**产物**", ...artifacts] : [])].filter(Boolean).join("\n");
}

type DeliveryView = { deliveryReadiness?: DeliveryReadiness | null; pendingActions?: readonly string[];
  worktreeState?: WorktreeCleanliness; aheadCount?: number };

export function deliveryNote(view: DeliveryView, secrets: Secrets) {
  const status = view.worktreeState === "unavailable" ? "暂时无法核实工作树状态。"
    : view.aheadCount ? `当前分支领先基线 ${view.aheadCount} 个提交。`
    : view.worktreeState === "dirty_or_ahead" || view.deliveryReadiness === "local_unpushed" ? "本地仍有改动或未推送的提交。"
    : "";
  const progress = view.deliveryReadiness === "pr_open" ? "PR 尚未合入。" : view.deliveryReadiness === "pushed_no_pr" ? "已推送，尚未创建 PR。" : "";
  const pending = view.pendingActions?.length ? "待办 · " + excerptOf(safeMarkdown(view.pendingActions.join("、"), secrets).replace(/\s+/g, " "), 450) : "";
  return [status, progress, pending].filter(Boolean).join("\n");
}

export function renderCloseConfirmation(view: DeliveryView & { workId: string; stepSeq: number }, secrets: Secrets = []) {
  const { workId, stepSeq } = view;
  const parts: APIComponentInContainer[] = [text([`### 工作 ${line(workId, secrets)} 尚未关闭`,
    deliveryNote(view, secrets) || "交付或回收条件尚未满足。", "可继续派发。移交会保留会话和工作树。确认放弃会停止工兵，保留未推送的本地内容，工作记为已停止。"].join("\n"))];
  if (decodeCustomId(`cpw:preserve:${workId}:${stepSeq}`)) parts.push(...rows([
    button(encodeCustomId({ kind: "preserve", workId, stepSeq }), "保留现场并移交"),
    button(encodeCustomId({ kind: "discard", workId, stepSeq }), "确认放弃交付并停止", ButtonStyle.Danger),
  ]));
  else parts.push(text("请使用 /close handoff 移交人工。"));
  return card(colors.amber, parts, secrets);
}

export type WorkStepView = DeliveryView & { links?: readonly string[]; mode?: WorkMode; repo: string; workId: string; stepSeq: number; status: keyof typeof stepStates;
  branchName?: string | null; summary?: string | null; artifacts?: readonly string[]; actionsDisabled?: boolean; threadId?: string | null };
export function renderWorkStepCard(view: WorkStepView, secrets: Secrets = []) {
  const { workId, stepSeq, status } = view;
  const [color, state, next] = stepStates[status];
  const disabled = view.actionsDisabled || (status !== "idle_warm" && status !== "hibernated");
  const incomplete = !disabled && (!!view.pendingActions?.length || !!view.worktreeState && view.worktreeState !== "clean" ||
    !!view.deliveryReadiness && view.deliveryReadiness !== "ready_to_close");
  const heading = (stepSeq ? `第 ${stepSeq} 步 · ${state}` : state) + (incomplete ? " · 步骤完成（待继续交付）" : "");
  const controls = decodeCustomId(`cpw:handoff:${workId}:${stepSeq}`)?.kind === "handoff";
  const hint = view.actionsDisabled ? "已有更新步骤，本卡记录仅供查看，无需在本卡操作。如需处置，请前往最新步骤卡或运行 `/works`。"
    : incomplete ? [next, deliveryNote(view, secrets), "也可移交人工，保留现场。"].filter(Boolean).join("\n")
    : disabled ? next : next + (controls ? "不再继续时，点「关闭并回收」结束租约并清理干净的工作树，或点「移交人工」保留现场。"
      : "请用 `/close` 关闭当前租约，或用 `/close handoff` 移交人工。");
  const full = stepMarkdown({ summary: view.summary, artifacts: view.artifacts }, secrets);
  const parts: APIComponentInContainer[] = [text(`### [${headline(view.repo, secrets)}] ${heading}\n${hint}`)];
  if (full.length > (view.links?.length ? 2500 : 2800)) {
    const summary = safeMarkdown(view.summary ?? "", secrets).trim();
    const artifacts = stepMarkdown({ artifacts: view.artifacts }, secrets);
    parts.push(separator);
    if (summary) parts.push(text(excerptOf(summary, view.links?.length ? 1600 : 1900)));
    if (artifacts) parts.push(text(excerptOf(artifacts, 800)));
    parts.push(text("-# 正文已节选。"));
  } else if (full) parts.push(separator, text(full));
  if (view.links?.length) parts.push(text(line(view.links.join(" · "), secrets, 300)));
  parts.push(text(`-# ${view.mode && view.mode !== "coding" ? `${view.mode} · ` : ""}工作 \`${line(workId, secrets)}\`${view.branchName ? ` · 分支 \`${line(view.branchName, secrets)}\`` : ""}`));
  if (controls) {
    parts.push(...rows((["close", "handoff"] as const).filter(kind => kind !== "close" || !incomplete).map(kind => button(encodeCustomId({ kind, workId, stepSeq }),
      kind === "close" ? "关闭并回收" : "移交人工", ButtonStyle.Secondary, disabled))));
  }
  if (controls && decodeCustomId(`cpr:step:${workId}:${stepSeq}:9999`)) parts.push(...readingButtons({ source: "step", id: workId, stepSeq }, !!view.threadId));
  return card(color, parts, secrets);
}

export type WorkGateChoice = { label: string; decision?: "approved" | "rejected"; description?: string; action?: string; tradeoff?: string };
export type WorkGateView = { gateId: string; workId: string; title: string; payload: string; payloadHash: string; options: readonly WorkGateChoice[];
  repo?: string; objective?: string; branchName?: string | null; stepSeq?: number; summary?: string | null; artifacts?: readonly string[];
  background?: string | null; impact?: string; recommendation?: string; refs?: readonly string[]; threadId?: string | null;
  revision?: string; readOnly?: boolean; closedReason?: "expired" | "superseded";
  resolved?: { decision: "approved" | "rejected"; userId: string; option: string; note?: string | null; unix: number } };
const choiceStyle = (option: WorkGateChoice) => option.decision === "approved" ? ButtonStyle.Success
  : option.decision === "rejected" ? ButtonStyle.Danger : ButtonStyle.Secondary;
function choiceText(option: WorkGateChoice, index: number, secrets: Secrets) {
  const label = line(option.label, secrets, 100) || `选项 ${index + 1}`;
  return option.decision ? `${option.decision === "approved" ? "批准" : "拒绝"} · ${label}` : label;
}

function optionText(option: WorkGateChoice, index: number, secrets: Secrets) {
  return [`${index + 1}. ${choiceText(option, index, secrets)}`, option.description && line(option.description, secrets),
    option.action && "行动 · " + line(option.action, secrets, 500), option.tradeoff && "代价 · " + line(option.tradeoff, secrets, 500)].filter(Boolean).join(" ｜ ");
}

export function gateMarkdown(view: WorkGateView, secrets: Secrets = [], budget?: number) {
  const references = [...(view.refs ?? []), ...(view.artifacts ?? [])];
  const sections = [
    ["待裁决问题", view.payload], ["任务目标", view.objective], ["本步背景", view.background],
    ["本步进展", view.summary !== view.background ? view.summary : undefined], ["影响", view.impact],
    ["工兵建议，由你裁决", view.recommendation], ["方案对比", view.options.map((o, i) => optionText(o, i, secrets)).join("\n")],
    ["关联资料与产物", references.map(item => "- " + item).join("\n")],
  ].flatMap(([name, value]) => {
    const content = value && safeMarkdown(value, secrets).trim();
    return content ? [{ header: `**${name}**\n`, content }] : [];
  });
  if (budget && sections.length) {
    // Distribute unused space from short sections to longer ones without dropping later sections.
    let remaining = budget - sections.reduce((total, s) => total + s.header.length + 2, 0);
    const comparison = sections.find(s => s.header === "**方案对比**\n");
    const reserve = comparison ? Math.min(comparison.content.length, remaining - 200 * (sections.length - 1)) : 0;
    const prioritize = comparison && reserve > remaining / sections.length;
    if (prioritize) {
      if (comparison.content.length > reserve) comparison.content = excerptOf(comparison.content, reserve);
      remaining -= comparison.content.length;
    }
    const rest = sections.filter(s => !prioritize || s !== comparison);
    let count = rest.length;
    for (const section of rest.sort((a, b) => a.content.length - b.content.length)) {
      const limit = Math.floor(remaining / count--);
      if (section.content.length > limit) section.content = excerptOf(section.content, limit);
      remaining -= section.content.length;
    }
  }
  return sections.map(s => s.header + s.content).join("\n\n");
}

export function renderWorkGateCard(view: WorkGateView, secrets: Secrets = [], allowNote = true) {
  const { gateId, resolved, options, readOnly } = view;
  const approved = resolved?.decision === "approved";
  const status = view.closedReason === "expired" ? "已过期" : view.closedReason === "superseded" ? "已被替代"
    : !resolved ? "等待确认" : approved ? "已批准" : "已拒绝";
  const title = headline(view.title, secrets) || "未命名事项";
  const heading: string[] = [];
  const command = `\`/gate ${gateId} <序号> [说明]\``;
  const checksum = `校验 \`${line(view.payloadHash.slice(0, 16), secrets, 16)}\``;
  let footer = `-# 工作 \`${line(view.workId, secrets, 128)}\` · 确认编号 \`${gateId}\``;
  if (!view.stepSeq) footer += ` · ${checksum}`;
  if (resolved) {
    const actor = /^\d{1,20}$/.test(resolved.userId) ? `<@${resolved.userId}>` : line(resolved.userId, secrets, 60);
    const note = line(resolved.note ?? "", secrets, 500).replace(/[。！？.!?]+$/, "");
    const outcome = approved ? "工作将继续执行，无需操作。" : "工作已按拒绝处理，无需操作。";
    heading.push(`### ${status} · ${actor} 选择「${line(resolved.option, secrets, 100) || "未命名选项"}」\n${outcome}${note ? `\n说明「${note}」` : ""}`);
    footer += ` · ${time(resolved.unix)}`;
  } else {
    const hint = view.closedReason ? "此确认已结束，无需操作。" : !options.length ? "暂无可选方案，请联系工作发起人核对。"
      : readOnly ? "请回到原确认卡点击按钮裁决，也可用下方命令在原频道回复。裁决前工作暂停。"
      : "请点击下方按钮选择方案，裁决前工作暂停。";
    heading.push(`### ${status} · ${title}\n${hint}`);
    if (!view.closedReason && options.length) footer += `\n-# ${readOnly ? "在原频道回复" : "也可回复"} ${command}。`;
  }
  const metadata = [view.repo && line(view.repo, secrets, 100), view.branchName && `分支 ` + line(view.branchName, secrets, 100),
    view.stepSeq && `第 ${view.stepSeq} 步`, view.stepSeq && checksum].filter(Boolean).join(" · ");
  if (resolved) heading.push(`裁决前的背景 · ${title}`);
  if (metadata) heading.push("-# " + metadata);
  const header = heading.join("\n");
  const parts: APIComponentInContainer[] = [text(header)];
  const body = gateMarkdown(view, secrets, Math.min(3200, 3960 - header.length - footer.length));
  if (body) parts.push(separator, text(body));
  parts.push(text(footer));
  if (!readOnly && !view.closedReason && options.length) {
    const buttons = options.slice(0, 25).map((option, index) => button(encodeCustomId({ kind: "decision", gateId, index, revision: view.revision }),
      choiceText(option, index, secrets), choiceStyle(option), !!resolved));
    if (allowNote) buttons.push(button(encodeCustomId({ kind: "modal", gateId, revision: view.revision }), "附说明裁决…", ButtonStyle.Secondary, !!resolved));
    parts.push(...rows(buttons));
  }
  parts.push(...readingButtons({ source: "gate", id: gateId }, !!view.threadId || !!readOnly));
  return card(view.closedReason ? colors.slate : !resolved ? colors.amber : approved ? colors.green : colors.red, parts, secrets);
}

export function renderWorkGateModal(view: Pick<WorkGateView, "gateId" | "options" | "title" | "impact" | "recommendation" | "revision"> & { note?: string; payload?: string }, secrets: Secrets = []): RenderedModal {
  const choices = view.options.slice(0, 25);
  const optionBudget = Math.min(200, Math.floor(1600 / Math.max(1, choices.length)) - 1);
  const modal = redactDisplay<RenderedModal>({ custom_id: encodeCustomId({ kind: "submit", gateId: view.gateId, revision: view.revision }), title: `裁决 · ${view.title}`,
    components: [
      text([`**待裁决问题** · ${line(view.payload || view.title, secrets, 300)}`,
        view.impact && `**影响** · ${line(view.impact, secrets, 180)}`,
        view.recommendation && `**工兵建议，由你裁决** · ${line(view.recommendation, secrets, 160)}`,
        choices.map((o, i) => clip(optionText(o, i, secrets), optionBudget)).join("\n")].filter(Boolean).join("\n")),
      { type: C.Label, label: "裁决选项", description: "请核对原确认卡中的背景，再选择方案并提交。关闭表单不会提交，工作仍将暂停。",
        component: { type: C.StringSelect, custom_id: "choice", placeholder: "请选择一项",
          options: choices.map((option, index) => ({ label: choiceText(option, index, secrets), value: String(index),
            description: option.description?.trim() || option.action?.trim() || option.tradeoff?.trim() })) } },
      { type: C.Label, label: "补充说明", description: "说明将随裁决一起显示。", component: { type: C.TextInput, custom_id: "note",
        style: TextInputStyle.Paragraph, required: false, max_length: 500, placeholder: "说明理由或后续要求", ...(view.note && { value: view.note }) } },
    ] }, secrets);
  assertValidModal(modal);
  return modal;
}

export function renderHumanGateV2Card(view: { textBlocks: readonly string[]; buttons: readonly { label: string; customId: string; optionId: string }[];
  attachment: { filename: string; bytes: Buffer } | null; omitted?: number; omittedChoices?: number }, secrets: Secrets = []) {
  const parts: APIComponentInContainer[] = view.textBlocks.map((block, index) => {
    const clean = external(block, secrets, 4000);
    const content = index === 2 ? clean.replace(/^门禁 ([a-f0-9]{64})\n校验 ([a-f0-9]{64})/, "-# 确认编号 `$1` · 校验 `$2`") : clean;
    return text((index === 0 ? "### " : "") + (content.trim() ? content : "（无内容）"));
  });
  if (view.omitted) parts.push(text(`-# 省略 ${view.omitted} 字，全文见${view.attachment ? "附件" : "门禁记录"}。`));
  const omittedChoices = (view.omittedChoices ?? 0) + Math.max(0, view.buttons.length - 25);
  if (omittedChoices) parts.push(text(`-# 另有 ${omittedChoices} 个选项未显示按钮，见${view.attachment ? "附件" : "原文"}。`));
  const buttons = view.buttons.slice(0, 25).map(({ label, customId, optionId }) => button(customId, line(label, secrets, 80) || optionId,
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
  const pending = [view.openGates && `${view.openGates} 项待确认事项`, view.blocked && `${view.blocked} 项阻塞工作`,
    view.pendingEffects && `${view.pendingEffects} 项待核查操作`].filter(Boolean);
  const state = healthy ? "控制面状态" : !view.ok ? "服务异常" : !view.ready ? "Discord 未就绪" : "发布清单无效";
  const next = !view.ok ? "服务可能无法处理指令，请核对本机服务与部署日志，恢复后点击「刷新」复查。"
    : !view.ready ? "期间无法接收频道指令，请核对本机服务与部署日志，恢复后点击「刷新」复查。"
    : !valid ? "新部署操作将被拦截，请核对本机发布目录与部署日志，修复后点击「刷新」复查。"
    : !pending.length ? "服务运行正常，当前无待处理事项，无需操作。"
    : `服务运行正常，当前有 ${pending.join("、")}。${view.openGates || view.blocked ? "请点击下方按钮查看。" : ""}${view.pendingEffects ? "请核对操作回执。" : ""}`;
  const version = !valid ? "" : release.mode === "checkout" ? "开发目录 · " : `\`dist\` ${sha(release.sha!)} · `;
  return card(healthy ? colors.green : colors.red, [
    { type: C.Section, components: [text(`### ${state}\n${next}`)],
      accessory: button(viewId("status", "current"), "刷新") }, separator,
    text(`**运行中** ${view.running} · **阻塞工作** ${view.blocked}\n**热待命** ${view.idleWarm} · **已休眠** ${view.hibernated}`), separator,
    text(`**待确认事项** ${view.openGates} · **待核查操作** ${view.pendingEffects} · **累计摩擦** ${view.frictions} 条\n-# 待核查操作指尚无明确回执的操作。摩擦记录包括失败、拒绝和移交。\n-# ${version}PID ${view.pid} · 运行时 v${view.runtimeVersion} · ${view.repos} 个仓库 · 策略加载 ${time(view.policyLoadedUnix)}`),
    ...rows([button(viewId("works", "active"), "活跃租约"), button(viewId("gates", "open"), "待确认事项"), button(viewId("frictions", "recent"), "最近摩擦")]),
  ], secrets);
}

export function renderDetailCard(title: string, detail: string, secrets: Secrets = [], work?: Pick<WorkStepView, "workId" | "branchName">) {
  const full = safeMarkdown(detail, secrets).trim();
  const parts: APIComponentInContainer[] = [text(`### ${headline(title, secrets)}`), separator, text(excerptOf(full, 3400))];
  if (work) parts.push(text(`-# 工作 \`${line(work.workId, secrets, 128)}\`${work.branchName ? ` · 分支 \`${line(work.branchName, secrets, 120)}\`` : ""}`));
  if (work && decodeCustomId(`cpr:work:${work.workId}:9999`)) parts.push(...readingButtons({ source: "work", id: work.workId }, true));
  return card(colors.blue, parts, secrets);
}

export const listPageSize = 8;
export type ListView = { scope: string; page: number; total: number; token?: string;
  /** Only the requested page, filtered for the current actor and tenant before rendering. */
  items: readonly { channelId?: string; title: string; detail?: string; id?: string; identifiers?: readonly string[]; unix?: number;
    hint?: "blocked" | "missing" | "rejected"; choices?: readonly WorkGateChoice[] }[];
  scopes?: readonly { label: string; value: string; description?: string }[] };
const listTitles = { works: "工作租约", gates: "确认", frictions: "摩擦记录", buckets: "分桶历史", repos: "仓库", channels: "频道绑定", catalog: "仓库" };
const scopeLabels = new Map(Object.entries({ active: "活跃租约", all: "最近 30 条", open: "待确认事项", recent: "最近摩擦",
  days: "按日期", turns: "最近对话", search: "搜索结果", list: "注册表", bindings: "生效配置", known: "全部", bound: "已绑定", workflow: "工作流", registry: "注册表" }));
function renderList(view: keyof typeof listTitles, model: ListView, secrets: Secrets) {
  const { items, page, total, scope, scopes, token: queryToken } = model;
  check(scope !== "filter", "list_scope");
  check(items.length <= listPageSize, "page_size");
  const pages = Math.max(1, Math.ceil(total / listPageSize));
  const id = (index: number) => viewId(view, scope, index, queryToken);
  const label = scopeLabels.get(scope) ?? "当前范围";
  const parts: APIComponentInContainer[] = [text(`### ${listTitles[view]} · ${label}（共 ${total} 条）\n-# 第 ${page + 1} / ${pages} 页`), separator];
  if (view === "gates" && items.some(item => item.choices?.length)) parts.push(text("点击对应的「详情」查看裁决方式。裁决前，相关工作暂停。"));
  if (view === "buckets" && items.length) parts.push(text(scope === "days" ? "每条记录对应一个日期。切换到「最近对话」查看问答，或用 `/buckets 关键词` 搜索。"
    : "每条记录对应一轮问答。可用 `/buckets 关键词` 查找相关对话。"));
  if (!items.length) parts.push(text("没有匹配的记录，无需操作。"));
  for (const [index, item] of items.entries()) {
    const number = page * listPageSize + index + 1;
    const identifiers = item.identifiers?.slice(0, 2).map(value => `\`${line(value, secrets, 65)}\``).join(" · ");
    const title = line(item.title, secrets, identifiers ? 65 : 130);
    const channel = item.channelId && /^[1-9]\d{0,19}$/.test(item.channelId) ? `<#${item.channelId}>` : "";
    const heading = [channel, title, identifiers, Number.isFinite(item.unix) ? time(item.unix!) : ""].filter(Boolean).join(" · ");
    const hint = item.hint === "blocked" ? "等待确认，请运行 `/gates` 查看并处理。裁决前工作暂停。" : item.hint === "missing"
      ? "目录异常，此条目无法加载。请核对路径，用 `/repos update` 更新或用 `/repos disable` 停用。"
      : item.hint === "rejected" ? "本次裁决已结束，请在原确认卡查看说明，用 `/works` 查看后续进展。" : "";
    const choices = item.choices?.map((choice, i) => `方案 ${i + 1} · ${choiceText(choice, i, secrets)}`).join("\n");
    const summary = [choices && clip(choices, 140), item.detail && line(item.detail, secrets, choices ? 90 : 215)].filter(Boolean).join("\n");
    const detail = [clip(summary, 440 - heading.length - hint.length), hint].filter(Boolean).join("\n");
    const entry = text(`${number}. **${heading || "未命名"}**${detail ? `\n${detail}` : ""}`);
    parts.push(item.id && decodeCustomId(`cpv:item:${view}:${item.id}`)?.kind === "item"
      ? { type: C.Section, components: [entry], accessory: button(encodeCustomId({ kind: "item", view, id: item.id }), `详情 ${number}`) } : entry);
  }
  if (scopes?.length) {
    check(scopes.length <= 25 && scopes.every(option => token(option.value) && option.value.length <= 100), "scope_options");
    parts.push({ type: C.ActionRow, components: [{ type: C.StringSelect, custom_id: viewId(view, "filter", 0, queryToken), placeholder: "切换范围",
      options: scopes.map(option => ({ ...option, default: option.value === scope })) }] });
  }
  parts.push(...rows([button(id(Math.max(page - 1, 0)), "上一页", ButtonStyle.Secondary, page === 0),
    button(id(page + 1), "下一页", ButtonStyle.Secondary, page + 1 >= pages)]));
  const color = view !== "frictions" ? colors.blue : total ? colors.red : colors.slate;
  return card(color, parts, secrets);
}
export const renderWorksListCard = (view: ListView, secrets: Secrets = []) => renderList("works", view, secrets);
export const renderGatesListCard = (view: ListView, secrets: Secrets = []) => renderList("gates", view, secrets);
export const renderFrictionsListCard = (view: ListView, secrets: Secrets = []) => renderList("frictions", view, secrets);
export const renderBucketsListCard = (view: ListView, secrets: Secrets = []) => renderList("buckets", view, secrets);
export const renderReposListCard = (view: ListView, secrets: Secrets = []) => renderList("repos", view, secrets);

export const renderChannelListCard = (view: ListView, secrets: Secrets = []) => renderList("channels", view, secrets);
export const renderRepoCatalogCard = (view: ListView, secrets: Secrets = []) => renderList("catalog", view, secrets);

function deployButtons(id: string, disabled: boolean, gateId?: string) {
  const action = (name: string) => gateId ? `hg:${gateId}:${name}` : `self-deploy:${name}:${id}`;
  return rows([button(action("confirm"), "确认部署", ButtonStyle.Danger, disabled), button(action("cancel"), "取消", ButtonStyle.Secondary, disabled)]);
}
export function renderDeployPreflightCard(view: { id: string; currentSha: string; targetSha: string; behind: number; subjects: readonly string[];
  typecheck: boolean; expireUnix: number }, secrets: Secrets = []) {
  const commits = view.subjects.slice(0, 10).map(subject => line(subject, secrets, 170).replace(/^([a-f0-9]{7,40})\s/, (_, hash) => `${sha(hash)} `));
  const omitted = view.behind - commits.length;
  return card(colors.amber, [text(`### 部署预检通过 · 待更新 ${view.behind} 条提交\n确认后将重启服务。\n当前提交 ${sha(view.currentSha)} → 目标提交 ${sha(view.targetSha)}`),
    separator, text([`重启前 \`typecheck\` 已${view.typecheck ? "开启，将检查代码类型" : "关闭，将跳过代码类型检查"}。`, ...commits,
      ...(omitted > 0 ? [`-# 仅列出最近 ${commits.length} 条，另有 ${omitted} 条请在仓库提交历史中查看。`] : [])].join("\n")),
    text(`-# 确认将于 ${time(view.expireUnix)} 过期，逾期请重新运行 \`/deploy\`。`), ...deployButtons(view.id, false)], secrets);
}
export function renderDeployUpdateCard(view: { id: string; gateId?: string; targetSha: string; status: "queued" | "cancelled" | "failed"; error?: string }, secrets: Secrets = []) {
  const [color, title, next] = view.status === "queued" ? [colors.blue, "部署已入队执行", "正在等待本机服务切换至新版本。无需重复确认，结果将发到本频道。"] as const
    : view.status === "cancelled" ? [colors.slate, "已取消部署", "无需操作。"] as const
    : [colors.red, "部署失败", line(view.error || "请核对部署日志。", secrets, 500)] as const;
  return card(color, [text(`### ${title} · ${sha(view.targetSha)}\n${next}`), ...deployButtons(view.id, true, view.gateId)], secrets);
}
export function renderDeployReceiptCard(view: { id: string; success: boolean; targetSha?: string; previousPid?: number; newPid?: number;
  ranNpmCi?: boolean; detail?: string }, secrets: Secrets = []) {
  const target = view.targetSha && /^[a-f0-9]{40}$/.test(view.targetSha) ? sha(view.targetSha) : "";
  const detail = view.success ? `健康核验通过，服务已切换至 ${target || "新版本"}，无需操作。`
    : view.detail ? `${line(view.detail, secrets, 700)}${view.detail.includes("请") ? "" : "\n请核对部署日志。"}` : "请检查 LaunchAgent 与本机日志。";
  const technical = view.success ? `PID ${view.previousPid} → ${view.newPid} · ${view.ranNpmCi ? "已运行" : "跳过"} \`npm ci\`（安装依赖） · ` : "";
  const title = view.success ? "部署成功" : `部署失败${target ? ` · ${target}` : ""}`;
  return card(view.success ? colors.green : colors.red, [text(`### ${title}`), separator,
    text(detail), text(`-# ${technical}发布编号 self-deploy:${view.id}`)], secrets);
}

const reviewStates = new Map(Object.entries({ APPROVED: "已批准", CHANGES_REQUESTED: "要求修改", COMMENTED: "仅评论", DISMISSED: "已撤销" }));

const activityActions = new Map(Object.entries({ created: "新增评论", edited: "已编辑", opened: "已创建", closed: "已关闭",
  reopened: "重新打开", labeled: "新增标签", unlabeled: "移除标签", field_added: "新增字段", field_updated: "更新字段",
  field_removed: "移除字段", changed: "字段变化", synchronize: "更新提交", ready_for_review: "就绪待评审", submitted: "提交评审" }));

export function githubActivitySummary(event: GitHubEvent, secrets: Secrets) {
  const action = event.type === "PullRequestEvent" && event.merged ? "已合并" : activityActions.get(event.action ?? "") ?? "更新";
  const state = event.reviewState && reviewStates.get(event.reviewState.toUpperCase());
  return line([event.actor, state || action, event.changeSummary, event.filePath, event.commentBody || event.title].filter(Boolean).join(" · "), secrets, 300);
}

/** Only the normalized event URL is eligible to become an external link. */
export function renderGitHubEventCard(event: GitHubEvent, secrets: Secrets = [], digest?: {
  links: readonly string[]; entries: readonly string[]; triage?: string;
}) {
  const { action, type } = event;
  const merged = type === "PullRequestEvent" && action === "closed" && event.merged === true;
  const color = merged ? colors.purple : type === "ReleaseEvent" ? colors.green : action === "closed" ? colors.slate : colors.blue;
  const n = Number.isSafeInteger(event.number) ? ` #${event.number}` : "";
  const change = action === "opened" ? "已创建" : action === "closed" ? "已关闭" : action === "reopened" ? "已重新打开"
    : action === "ready_for_review" ? "已就绪待评审" : "有更新";
  const headlines = {
    IssuesEvent: `议题${n} ${change}`, PullRequestEvent: `PR${n} ${merged ? "已合并" : action === "closed" && event.merged === false ? "已关闭（未合并）" : action === "opened" ? "已提交" : change}`,
    PullRequestReviewEvent: `PR${n} 收到评审`, PullRequestReviewCommentEvent: `PR${n} 有新的评审评论`,
    IssueCommentEvent: `${event.commentTarget === "pull_request" ? "PR" : "议题"}${n} ${action === "edited" ? "评论已更新" : "有新评论"}`, CommitCommentEvent: "提交有新评论",
    ReleaseEvent: `发布${event.releasePrerelease ? "预览版" : "新版本"}`, PushEvent: "有新推送",
  };
  const url = parseSafeGitHubUrl(event.url);
  const safe = url && redactOutbound(url, secrets) === url ? url : undefined;
  const state = event.reviewState && (reviewStates.get(event.reviewState.toUpperCase()) ?? event.reviewState);
  const comment = event.commentBody && `${event.type === "PullRequestReviewEvent" ? "评审" : "评论"}摘录 · ${event.commentBody}`;
  const details = [event.title, event.tag, state, event.filePath, comment, event.pullRequestBody, event.releaseBody,
    event.changeSummary, ...(event.commitSubjects ?? []), event.workflow && [event.workflow.name, event.workflow.status, event.workflow.conclusion].join(" · ")];
  const context = digest ? [event.commentBody && event.title, event.pullRequestBody] : details;
  const full = redactOutbound(context.filter(Boolean).join("\n"), secrets);
  const excerpt = full.slice(0, 800).replace(/[\uD800-\uDBFF]$/, "");
  const intro = `### [${headline(event.repository, secrets)}] ${headlines[type]}`;
  const omitted = full.length - excerpt.length;
  const updates = digest?.entries.length ? [`最新 ${digest.entries.length} 条动态`,
    ...digest.entries.map(item => `- ${line(item, secrets, 220)}`)].join("\n") : "";
  const body = [intro, digest?.links.length && line(digest.links.join(" · "), secrets, 320),
    digest?.triage && line(digest.triage, secrets, 600), updates, event.ref && `分支 \`${line(event.ref, secrets)}\``, external(excerpt, secrets),
    omitted && `-# 省略 ${omitted} 个字符，${safe ? "点击「查看 GitHub」阅读原文。" : "请到仓库查看原文。"}`,
    "仅作动态同步，无需在此卡片操作。"].filter(Boolean).join("\n");
  const when = Date.parse(event.at ?? "");
  const footer = `-# ${line(event.actor || "未知作者", secrets, 100)} · ${Number.isFinite(when) ? time(when / 1000) : "时间未知"}`;
  return card(color, [safe ? { type: C.Section, components: [text(body)],
    accessory: { type: C.Button, style: ButtonStyle.Link, url: safe, label: "查看 GitHub" } } : text(body), text(footer)], secrets);
}

export function renderConfigPreviewCard(view: ConfigPreview, secrets: Secrets = []) {
  const { id, changed, editable } = view;
  const full = external(view.detail, secrets, Infinity);
  const detail = clip(full, 3200);
  const attachment = detail.length < full.length ? { name: "config-diff.txt", text: view.detail } : undefined;
  const parts: APIComponentInContainer[] = [text(`### ${changed ? "配置预检" : "当前配置"} · ${line(view.title, secrets)}`), separator,
    text(detail + (attachment ? "\n完整差异见附件。" : ""))];
  if (id) {
    const control = (op: Extract<CardAction, { kind: "config" }>["op"]) => encodeCustomId({ kind: "config", op, id });
    parts.push(text("-# 仅发起人可操作，5 分钟后失效。"), ...rows([
      ...(changed ? [button(control("confirm"), "确认应用", ButtonStyle.Success)] : []), button(control("cancel"), "取消"),
      ...(editable ? [button(control("basic"), "编辑基础配置", ButtonStyle.Primary), button(control("modal"), "编辑事件路由", ButtonStyle.Primary),
        ...(!changed && view.deletable ? [button(control("delete"), "删除工作流", ButtonStyle.Danger)] : [])] : []),
    ]));
  }
  return card(changed ? colors.amber : colors.blue, parts, secrets, attachment);
}

export function renderConfigReceiptCard(status: "applied" | "cancelled" | "failed", detail: string, secrets: Secrets = []) {
  const [color, heading] = { applied: [colors.green, "配置已应用并重载"], cancelled: [colors.slate, "配置变更已取消"], failed: [colors.red, "配置未应用"] }[status] as [number, string];
  return card(color, [text(`### ${heading}\n${external(detail, secrets)}`)], secrets);
}

function modalField(secrets: Secrets) {
  return (custom_id: string, label: string, value: string, max_length: number, required = false) => {
    // Never put clipped or redacted data back into an editable field.
    check(value.length <= max_length && redactOutbound(value, secrets) === value, "workflow_field");
    return { type: C.Label, label, component: { type: C.TextInput, custom_id, required, max_length,
      style: max_length === 4000 ? TextInputStyle.Paragraph : TextInputStyle.Short, ...(value && { value }) } } as const;
  };
}

export function renderRepoBasicModal(id: string, fields: BasicWorkflowFields, secrets: Secrets = []): RenderedModal {
  const field = modalField(secrets);
  const modal: RenderedModal = { custom_id: encodeCustomId({ kind: "config", op: "basic_submit", id }), title: "编辑基础配置",
    components: [field("base_branch", "基准分支（留空不变）", fields.baseBranch, 255), field("approver_group", "审批组", fields.approverGroup, 100, true),
      field("github_app", "GitHub App", fields.githubApp, 100, true),
      field("stage_reconcile_seconds", "阶段同步间隔（秒，至少 60，留空不变）", fields.stageReconcileSeconds, 16)] };
  assertValidModal(modal);
  return modal;
}

export function renderRepoRoutingModal(id: string, fields: RoutingFields, secrets: Secrets = []): RenderedModal {
  const field = modalField(secrets);
  const modal: RenderedModal = { custom_id: encodeCustomId({ kind: "config", op: "submit", id }), title: "编辑事件路由",
    components: [field("default_route", "默认路由（notice 或 agent）", fields.defaultRoute, 6, true),
      field("issue_routing", "Issue 路由（JSON 对象）", fields.issue, 4000),
      field("pr_routing", "Pull Request 路由（JSON 对象）", fields.pullRequest, 4000),
      field("stage_field", "Issue 阶段字段（留空清除）", fields.stageField, 100)] };
  assertValidModal(modal);
  return modal;
}
