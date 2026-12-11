import { createHash } from "node:crypto";
import { ButtonStyle, ComponentType, DiscordAPIError, MessageFlags, Routes, type APIMessage, type Client, type REST } from "discord.js";
import { assertDiscordNonce } from "./discord_reply.ts";
import { redactLocalPaths } from "./path_redaction.ts";
import { redactOutbound } from "./text_redact.ts";

export type HumanGateKind = "decision" | "approval" | "input";
export type HumanGateEntry = "ask_operator" | "apply_change";

export interface HumanGateVerbatim {
  title: string;
  prompt: string;
  options: readonly { id: string; label: string }[];
  diff: string | null;
  draft: string | null;
  pullRequest: string | null;
  sha: string | null;
  command: string | null;
  blastRadius: string | null;
  /** 未识别外部门禁的原始类型。recognized 为 true 时必须是 null。 */
  rawExternalKind: string | null;
  /** 未识别外部门禁脱敏后的全文。recognized 为 true 时必须是 null。 */
  rawRedactedPayload: string | null;
}

export interface HumanGatePayload {
  gateId: string;
  kind: HumanGateKind;
  /** false 时先脱敏，再整段作为 verbatim_required 交付，禁止降级。 */
  recognized: boolean;
  verbatimRequired: HumanGateVerbatim;
  /** 只允许背景摘要和推荐理由，不进入 payloadHash。 */
  botProcessable: { background: string | null; rationale: string | null };
  payloadHash: string;
  targetRef: string | null;
}

export interface HumanGateRequest {
  gateId: string;
  workId: string;
  entry: HumanGateEntry;
  payload: HumanGatePayload;
}

/** 回送是驻留信号。不是模型改写后的自由文本。 */
export interface HumanGateReply {
  gateId: string;
  payloadHash: string;
  actorId: string;
  sha: string | null;
  optionId: string | null;
  inputText: string | null;
}

const hidden = "[REDACTED]";
const textLimit = 4000;
const verbatimKeys = ["title", "prompt", "options", "diff", "draft", "pullRequest", "sha", "command", "blastRadius", "rawExternalKind", "rawRedactedPayload"] as const;

const sensitiveKey = /token|secret|authorization|cookie|password|apikey|credential|privatekey|capability/;

function fail(code: string): never {
  throw new Error(code);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function canonicalJson(value: unknown): string {
  return encodeCanonical(value, new Set());
}

function encodeCanonical(value: unknown, ancestors: Set<object>): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("human_gate_invalid_json");
    return JSON.stringify(value);
  }
  if (!Array.isArray(value) && !isPlainObject(value)) fail("human_gate_invalid_json");
  if (ancestors.has(value) || Object.getOwnPropertySymbols(value).length) fail("human_gate_invalid_json");
  ancestors.add(value);
  try {
    const keys = Object.keys(value);
    if (Array.isArray(value)) {
      if (keys.length !== value.length || keys.some((key, index) => key !== String(index))) fail("human_gate_invalid_json");
      return `[${value.map((item) => encodeCanonical(item, ancestors)).join(",")}]`;
    }
    return `{${keys.sort().map((key) => `${JSON.stringify(key)}:${encodeCanonical(value[key], ancestors)}`).join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

function normalizedKey(key: string) {
  return key.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function isSensitiveKey(key: string) {
  return sensitiveKey.test(normalizedKey(key));
}

function knownSecretPattern(secrets: readonly string[]) {
  const pieces = [...new Set(secrets.filter((secret) => secret.length > 0))]
    .sort((left, right) => right.length - left.length)
    .map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return pieces.length ? new RegExp(pieces.join("|"), "gu") : undefined;
}

function redactHumanGateText(value: string, knownSecrets: readonly string[]): string {
  payloadText(value);
  if (/^\s*(?:\{|\[)/.test(value)) {
    let parsed: unknown;
    try { parsed = JSON.parse(value); }
    catch { /* Treat incomplete JSON as opaque text. */ }
    if (parsed !== undefined) {
      const original = canonicalJson(parsed);
      const redacted = canonicalJson(redactStructured(parsed, knownSecrets));
      return original === redacted ? value : redacted;
    }
  }
  return redactOpaqueText(value, knownSecrets);
}

function redactOpaqueText(value: string, knownSecrets: readonly string[]): string {
  const pattern = knownSecretPattern(knownSecrets);
  const seeded = pattern ? value.replace(pattern, hidden) : value;
  return redactLocalPaths(seeded
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, hidden)
    .replace(/\bBearer(?:[ \t]+|%20)[A-Za-z0-9._~+/=-]+/gi, hidden)
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{4,}/gi, hidden)
    .replace(/\bBot[ \t]+[A-Za-z0-9._~+/=-]{20,}/gi, hidden)
    .replace(/((?:^|[\s"'])(?:set-)?cookie\s*:\s*)[^\r\n"']+/gi, `$1${hidden}`)
    .replace(/(\s--(?:[\w-]*token|[\w-]*secret|password|api-key|cookie)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, `$1${hidden}`)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s<>"']+:[^/\s<>"']+@/gi, `$1${hidden}@`)
    .replace(/\bhttps?:\/\/(?:[\w-]+\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+/gi, hidden)
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, hidden)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, hidden)
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, hidden)
    .replace(/\b(?:mfa\.[\w-]{20,}|[\w-]{23,28}\.[\w-]{6}\.[\w-]{20,})\b/g, hidden)
    .replace(/\b(?:transaction_capabilities|callback_receipts)\b[^\r\n]*\b(?:[a-f0-9]{64}|[A-Za-z0-9_-]{43})(?![\w-])/gi, hidden)
    .replace(/\bdcb_cap_[A-Za-z0-9_-]{43}\b/g, hidden)
    .replace(/(["'`])[^"'`\r\n]*\.launch\.json\1/gi, `"${hidden}"`)
    .replace(/(?<![^\s"'`<>,;()[\]{}])[^\s"'`<>,;()[\]{}]*\.launch\.json\b/gi, hidden)
    .replace(/((?<![\w.-])["']?[\w.-]*(?:token|secret|authorization|cookie|private[_-]?key|api[_-]?key|password|credentials?|capabilit(?:y|ies)|digest)["']?\s*[:=]\s*)(?:\[REDACTED\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi, `$1${hidden}`)
    .replace(/(?:file:\\?\/\\?\/)?\\\/(?:Users|Volumes|private|tmp|var|opt|home|etc|Library|Applications|System|dev|usr)\\?\/[^\r\n"'`<>]*/gi, "[LOCAL PATH]"));
}

function redactStructured(value: unknown, knownSecrets: readonly string[]): unknown {
  if (typeof value === "string") return redactHumanGateText(value, knownSecrets);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("human_gate_invalid_json");
    return value;
  }
  if (typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.map((item) => redactStructured(item, knownSecrets));
  if (!isPlainObject(value)) fail("human_gate_invalid_json");
  const redacted = new Map<string, unknown>();
  for (const [key, child] of Object.entries(value)) {
    const safeKey = redactOpaqueText(payloadText(key), knownSecrets);
    if (redacted.has(safeKey)) fail("human_gate_redacted_key_collision");
    redacted.set(safeKey, isSensitiveKey(key) ? hidden : redactStructured(child, knownSecrets));
  }
  return Object.fromEntries(redacted);
}

function snapshotVerbatim(input: HumanGateVerbatim): HumanGateVerbatim {
  if (!isPlainObject(input)) fail("human_gate_verbatim");
  const keys = Object.keys(input);
  if (keys.length !== verbatimKeys.length || verbatimKeys.some((key) => !Object.hasOwn(input, key))) fail("human_gate_verbatim");
  const title = payloadText(input.title);
  const prompt = payloadText(input.prompt);
  if (!Array.isArray(input.options) || Object.keys(input.options).length !== input.options.length) fail("human_gate_verbatim");
  const options = input.options.map((option) => {
    if (!isPlainObject(option) || Object.keys(option).length !== 2 || !Object.hasOwn(option, "id") || !Object.hasOwn(option, "label")) {
      fail("human_gate_option");
    }
    return { id: requiredText(option.id, "human_gate_option"), label: payloadText(option.label) };
  });
  return {
    title, prompt, options,
    diff: nullableText(input.diff),
    draft: nullableText(input.draft),
    pullRequest: nullableText(input.pullRequest),
    sha: nullableText(input.sha),
    command: nullableText(input.command),
    blastRadius: nullableText(input.blastRadius),
    rawExternalKind: nullableText(input.rawExternalKind),
    rawRedactedPayload: nullableText(input.rawRedactedPayload),
  };
}

function requiredText(value: unknown, code: string) {
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0")) fail(code);
  return value;
}

function payloadText(value: unknown) {
  if (typeof value !== "string" || !value.isWellFormed()) fail("human_gate_verbatim");
  return value;
}

function nullableText(value: unknown) {
  return value === null ? null : payloadText(value);
}

export function computeHumanGatePayloadHash(verbatim: HumanGateVerbatim): string {
  return createHash("sha256").update(canonicalJson(snapshotVerbatim(verbatim)), "utf8").digest("hex");
}

export interface PrepareHumanGateInput {
  gateId: string;
  workId: string;
  entry: HumanGateEntry;
  kind: HumanGateKind;
  recognized: boolean;
  title?: string;
  prompt?: string;
  options?: readonly { id: string; label: string }[];
  diff?: string | null;
  draft?: string | null;
  pullRequest?: string | null;
  sha?: string | null;
  command?: string | null;
  blastRadius?: string | null;
  rawExternalKind?: string | null;
  externalPayload?: unknown;
  botProcessable?: { background?: string | null; rationale?: string | null } | null;
  targetRef?: string | null;
  knownSecrets: readonly string[];
  webPort: number;
}

export interface HumanGateAttachment {
  filename: string;
  bytes: Buffer;
}

export interface PreparedHumanGate {
  request: HumanGateRequest;
  webPort: number;
  fullText: string;
  cardText: string;
  textBlocks: readonly string[];
  overflow: boolean;
  attachment: HumanGateAttachment | null;
  deepLink: string;
}

export function prepareHumanGate(input: PrepareHumanGateInput): PreparedHumanGate {
  const gateId = requiredText(input.gateId, "human_gate_gate_id");
  if (!/^[a-f0-9]{64}$/.test(gateId)) fail("human_gate_gate_id");
  const workId = requiredText(input.workId, "human_gate_work_id");
  if (!workId) fail("human_gate_work_id");
  if (input.entry !== "ask_operator" && input.entry !== "apply_change") fail("human_gate_entry");
  if (input.kind !== "decision" && input.kind !== "approval" && input.kind !== "input") fail("human_gate_kind");
  if (typeof input.recognized !== "boolean") fail("human_gate_recognized");
  const secrets = input.knownSecrets;
  if (!Array.isArray(secrets) || Array.from(secrets).some((secret) => typeof secret !== "string" || !secret.isWellFormed())) {
    fail("human_gate_secrets_unavailable");
  }
  const botProcessable = readBotProcessable(input.recognized, input.botProcessable, secrets);
  const verbatim = input.recognized ? recognizedVerbatim(input, secrets) : unrecognizedVerbatim(input, secrets);
  if (input.kind === "input" && verbatim.options.length > 0) fail("human_gate_options");
  const optionIds = new Set<string>();
  for (const option of verbatim.options) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(option.id) || optionIds.has(option.id)) fail("human_gate_option");
    optionIds.add(option.id);
  }
  const targetRef = input.targetRef == null ? null : requiredText(input.targetRef, "human_gate_sha");
  if (targetRef !== null && redactHumanGateText(targetRef, secrets) !== targetRef) fail("human_gate_sha");
  if (verbatim.sha !== null && targetRef !== null && verbatim.sha !== targetRef) fail("human_gate_sha");
  const payload: HumanGatePayload = {
    gateId, kind: input.kind, recognized: input.recognized, verbatimRequired: verbatim, botProcessable,
    payloadHash: computeHumanGatePayloadHash(verbatim), targetRef,
  };
  const request: HumanGateRequest = { gateId, workId, entry: input.entry, payload };
  return { request, webPort: input.webPort, ...renderHumanGate(request, input.webPort) };
}

function recognizedVerbatim(input: PrepareHumanGateInput, secrets: readonly string[]): HumanGateVerbatim {
  if (input.rawExternalKind != null || input.externalPayload != null) fail("human_gate_recognized_raw");
  const redact = (value: string) => redactHumanGateText(value, secrets);
  const options = [...(input.options ?? [])].map((option) => ({ id: redact(option.id), label: redact(option.label) }));
  return snapshotVerbatim({
    title: redact(input.title ?? ""),
    prompt: redact(input.prompt ?? ""),
    options,
    diff: input.diff == null ? null : redact(input.diff),
    draft: input.draft == null ? null : redact(input.draft),
    pullRequest: input.pullRequest == null ? null : redact(input.pullRequest),
    sha: input.sha == null ? null : redact(input.sha),
    command: input.command == null ? null : redact(input.command),
    blastRadius: input.blastRadius == null ? null : redact(input.blastRadius),
    rawExternalKind: null,
    rawRedactedPayload: null,
  });
}

function unrecognizedVerbatim(input: PrepareHumanGateInput, secrets: readonly string[]): HumanGateVerbatim {
  if (input.externalPayload === undefined) fail("human_gate_external_payload");
  if (input.rawExternalKind !== undefined && input.rawExternalKind !== null && typeof input.rawExternalKind !== "string") {
    fail("human_gate_external_kind");
  }
  const rawExternalKind = input.rawExternalKind == null ? null : redactHumanGateText(input.rawExternalKind, secrets);
  let rawRedactedPayload: string;
  if (typeof input.externalPayload === "string") rawRedactedPayload = redactHumanGateText(input.externalPayload, secrets);
  else {
    const external = JSON.parse(canonicalJson(input.externalPayload));
    rawRedactedPayload = canonicalJson(redactStructured(external, secrets));
  }
  return snapshotVerbatim({
    title: "", prompt: "", options: [], diff: null, draft: null, pullRequest: null, sha: null, command: null, blastRadius: null,
    rawExternalKind, rawRedactedPayload,
  });
}

function readBotProcessable(recognized: boolean, value: PrepareHumanGateInput["botProcessable"], secrets: readonly string[]) {
  if (value == null) return { background: null, rationale: null };
  if (!isPlainObject(value)) fail("human_gate_bot_processable");
  for (const key of Object.keys(value)) {
    if (key !== "background" && key !== "rationale") fail("human_gate_bot_processable");
  }
  const background = value.background ?? null;
  const rationale = value.rationale ?? null;
  if (background !== null && typeof background !== "string") fail("human_gate_bot_processable");
  if (rationale !== null && typeof rationale !== "string") fail("human_gate_bot_processable");
  if (!recognized && (background !== null || rationale !== null)) fail("human_gate_downgrade");
  return {
    background: background === null ? null : redactHumanGateText(background, secrets),
    rationale: rationale === null ? null : redactHumanGateText(rationale, secrets),
  };
}

export function humanGateButtonId(gateId: string, optionId: string) {
  return `hg:${gateId}:${optionId}`;
}

export function humanGateFullText(payload: HumanGatePayload): string {
  if (!payload.recognized) {
    if (payload.verbatimRequired.rawRedactedPayload === null) fail("human_gate_raw_payload");
    return payload.verbatimRequired.rawRedactedPayload;
  }
  if (payload.verbatimRequired.rawExternalKind !== null || payload.verbatimRequired.rawRedactedPayload !== null) fail("human_gate_recognized_raw");
  const lines: string[] = [];
  const verbatim = payload.verbatimRequired;
  const add = (name: string, value: string | null) => {
    if (value !== null) lines.push(`${name}: ${value}`);
  };
  add("title", verbatim.title);
  add("prompt", verbatim.prompt);
  if (verbatim.options.length) {
    lines.push("options:");
    for (const option of verbatim.options) lines.push(`${option.id} ${option.label}`);
  }
  for (const name of ["diff", "draft", "pullRequest", "sha", "command", "blastRadius"] as const) add(name, verbatim[name]);
  add("targetRef", payload.targetRef);
  return lines.join("\n");
}

function attachmentName(payload: HumanGatePayload) {
  return `${payload.gateId}${payload.verbatimRequired.diff === null ? ".md" : ".diff"}`;
}

export function humanGateDeepLink(port: number, gateId: string) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) fail("human_gate_web_port");
  if (!/^[a-f0-9]{64}$/.test(gateId)) fail("human_gate_gate_id");
  return `http://127.0.0.1:${port}/?gate=${gateId}`;
}

export function renderHumanGate(request: HumanGateRequest, webPort: number) {
  const { payload } = request;
  if (request.gateId !== payload.gateId) fail("human_gate_gate_id");
  if (payload.payloadHash !== computeHumanGatePayloadHash(payload.verbatimRequired)) fail("human_gate_hash");
  if (!payload.recognized && (payload.botProcessable.background !== null || payload.botProcessable.rationale !== null)) fail("human_gate_downgrade");
  const { fullText, header, metadata, bodyLimit, overflow } = humanGateLayout(payload);
  const deepLink = humanGateDeepLink(webPort, payload.gateId);
  const filename = attachmentName(payload);
  const footer = overflow ? `${metadata}\n${filename}\n${deepLink}` : metadata;
  const body = overflow ? `${utf16Prefix(fullText, Math.max(0, bodyLimit - (footer.length - metadata.length) - 1))}…` : fullText;
  const attachment = overflow ? { filename, bytes: Buffer.from(fullText, "utf8") } : null;
  const textBlocks = [header, body, footer].filter(Boolean);
  const aside = botAside(payload.botProcessable);
  if (aside && textBlocks.join("\n").length + 1 + aside.length <= textLimit) textBlocks.push(aside);
  const cardText = textBlocks.join("\n");
  if (cardText.length > textLimit) fail("human_gate_card_too_long");
  return { fullText, cardText, textBlocks, overflow, attachment, deepLink };
}

function humanGateLayout(payload: HumanGatePayload) {
  const fullText = humanGateFullText(payload);
  const rawKind = payload.verbatimRequired.rawExternalKind;
  const header = `### HumanGate · ${payload.kind}\n${payload.gateId}`;
  const metadata = `${payload.payloadHash}${rawKind === null ? "" : `\n${rawKind}`}`;
  const bodyLimit = Math.max(0, Math.min(3000, textLimit - header.length - metadata.length - 2));
  return { fullText, header, metadata, bodyLimit, overflow: fullText.length > bodyLimit };
}

function utf16Prefix(value: string, maxLength: number) {
  if (value.length <= maxLength) return value;
  let end = Math.max(0, maxLength);
  const tail = value.charCodeAt(end);
  const head = value.charCodeAt(end - 1);
  if (end > 0 && tail >= 0xDC00 && tail <= 0xDFFF && head >= 0xD800 && head <= 0xDBFF) end -= 1;
  return value.slice(0, end);
}

function botAside(bot: HumanGatePayload["botProcessable"]) {
  const lines: string[] = [];
  for (const [name, value] of [["background", bot.background], ["rationale", bot.rationale]] as const) {
    if (!value) continue;
    try {
      const redacted = redactOutbound(value).replace(/[\r\n]+/g, " ").trim();
      if (redacted) lines.push(`${name}: ${redacted}`);
    } catch {
      // A display guard failure omits the aside. The verbatim payload stays unchanged.
    }
  }
  return lines.join("\n");
}

export function humanGateChoiceButtons(request: HumanGateRequest) {
  const { payload } = request;
  if (payload.kind === "input" && payload.verbatimRequired.options.length === 0) {
    const customId = `hg-input:${payload.gateId}`;
    if (customId.length > 100) fail("human_gate_button_too_long");
    return [{ optionId: "input", label: "输入回复", customId }];
  }
  if (payload.kind === "input" || payload.verbatimRequired.options.length === 0) return [];
  return payload.verbatimRequired.options.map((option) => {
    const customId = humanGateButtonId(payload.gateId, option.id);
    if (customId.length > 100) fail("human_gate_button_too_long");
    const label = utf16Prefix(option.label.replace(/\s+/g, " ").trim(), 80) || option.id;
    return { optionId: option.id, label, customId };
  });
}

export interface HumanGateReplyCheck {
  bot?: boolean;
  attachment?: Buffer;
  attachmentText?: string | null;
  requireOverflowAttachment?: boolean;
}

export function validateHumanGateReply(request: HumanGateRequest, reply: HumanGateReply, authorizedActorIds: readonly string[],
  check: HumanGateReplyCheck = {}): HumanGateReply {
  if (reply.gateId !== request.gateId || reply.gateId !== request.payload.gateId) fail("human_gate_gate_id");
  const recomputed = computeHumanGatePayloadHash(request.payload.verbatimRequired);
  if (!/^[a-f0-9]{64}$/.test(reply.payloadHash) || reply.payloadHash !== request.payload.payloadHash || reply.payloadHash !== recomputed) {
    fail("human_gate_hash");
  }
  if (check.bot || !reply.actorId || reply.actorId.includes("\0") || !authorizedActorIds.includes(reply.actorId)) fail("human_gate_actor");
  const verbatimSha = request.payload.verbatimRequired.sha;
  const targetRef = request.payload.targetRef;
  if (verbatimSha !== null && targetRef !== null && verbatimSha !== targetRef) fail("human_gate_sha");
  if (verbatimSha !== null && reply.sha !== verbatimSha) fail("human_gate_sha");
  if (targetRef !== null && reply.sha !== targetRef) fail("human_gate_sha");
  if (verbatimSha === null && targetRef === null && reply.sha !== null) fail("human_gate_sha");
  const { kind, recognized, verbatimRequired, botProcessable } = request.payload;
  if (recognized === true) {
    if (verbatimRequired.rawExternalKind !== null || verbatimRequired.rawRedactedPayload !== null) fail("human_gate_recognized_raw");
  } else if (recognized !== false || verbatimRequired.rawRedactedPayload === null ||
    botProcessable.background !== null || botProcessable.rationale !== null || Object.keys(botProcessable).length !== 2) {
    fail("human_gate_downgrade");
  }
  if (kind === "input") {
    if (reply.optionId !== null || verbatimRequired.options.length > 0) fail("human_gate_option");
    if (typeof reply.inputText !== "string" || !reply.inputText.trim() || reply.inputText.length > 1500 || reply.inputText.includes("\0")) {
      fail("human_gate_input");
    }
  } else if (kind === "decision" || kind === "approval") {
    if (reply.inputText !== null) fail("human_gate_input");
    if (verbatimRequired.options.length > 0) {
      if (!verbatimRequired.options.some((option) => option.id === reply.optionId)) fail("human_gate_option");
    } else if (reply.optionId !== null) fail("human_gate_option");
  } else fail("human_gate_kind");
  if (check.requireOverflowAttachment || check.attachmentText != null || check.attachment) {
    const { fullText, overflow } = humanGateLayout(request.payload);
    if (check.requireOverflowAttachment && overflow && typeof check.attachmentText !== "string") fail("human_gate_attachment");
    if (check.attachmentText != null && check.attachmentText !== fullText) fail("human_gate_attachment");
    if (check.attachment && !check.attachment.equals(Buffer.from(fullText, "utf8"))) fail("human_gate_attachment");
  }
  return {
    gateId: reply.gateId, payloadHash: reply.payloadHash, actorId: reply.actorId, sha: reply.sha,
    optionId: reply.optionId, inputText: reply.inputText,
  };
}

export function parseHumanGateButton(id: string): { gateId: string; optionId: string } | undefined {
  if (id.length > 100) return;
  const match = /^hg:([a-f0-9]{64}):([A-Za-z0-9_-]{1,32})(?![\s\S])/.exec(id);
  if (!match) return;
  return { gateId: match[1], optionId: match[2] };
}

export function renderHumanGatePayload({ request, webPort }: Pick<PreparedHumanGate, "request" | "webPort">) {
  const prepared = renderHumanGate(request, webPort);
  const buttons = humanGateChoiceButtons(request);
  const rows = [];
  for (let index = 0; index < buttons.length; index += 5) {
    rows.push({ type: ComponentType.ActionRow, components: buttons.slice(index, index + 5).map((button) => ({
      type: ComponentType.Button, style: ButtonStyle.Primary, label: button.label, custom_id: button.customId, disabled: false,
    })) });
  }
  return {
    flags: MessageFlags.IsComponentsV2,
    allowed_mentions: { parse: [] as const },
    components: [{ type: ComponentType.Container, components: [
      ...prepared.textBlocks.map((content) => ({ type: ComponentType.TextDisplay, content })), ...rows,
    ] }],
    ...(prepared.attachment ? { files: [{ name: prepared.attachment.filename, data: prepared.attachment.bytes }] } : {}),
  };
}

export interface HumanGatePresentationReceipt extends Pick<HumanGateReply, "gateId" | "payloadHash" | "sha"> {
  messageId: string;
  attachmentText?: string | null;
  active: boolean;
  settled?: boolean;
}

export function handleHumanGateButtonInteraction(interaction: { customId: string; messageId?: string; user: { id: string; bot: boolean } },
  request: HumanGateRequest, authorizedActorIds: readonly string[], presented: HumanGatePresentationReceipt,
  consumeGate: (gateId: string) => boolean): HumanGateReply | undefined {
  const parsed = parseHumanGateButton(interaction.customId);
  if (!parsed || parsed.gateId !== request.gateId) return;
  if (presented.settled === true) throw new Error("human_gate_already_settled");
  if (presented.active !== true || presented.gateId !== request.gateId ||
    (interaction.messageId !== undefined && interaction.messageId !== presented.messageId)) throw new Error("human_gate_stale_receipt");
  const reply = validateHumanGateReply(request, {
    gateId: parsed.gateId, payloadHash: presented.payloadHash, actorId: interaction.user.id,
    sha: presented.sha, optionId: parsed.optionId, inputText: null,
  }, authorizedActorIds, { bot: interaction.user.bot, attachmentText: presented.attachmentText, requireOverflowAttachment: true });
  // The host atomically claims this gate in its settlement store after all presentation checks pass.
  if (consumeGate(reply.gateId) !== true) throw new Error("human_gate_already_settled");
  return reply;
}

export type DiscordPresentationPort = {
  channel: (id: string, signal?: AbortSignal) => Promise<{ id: string; guildId?: string; parentId?: string; isThread: boolean; available: boolean } | undefined>;
  send: (channel: string, message: { humanGate?: Pick<PreparedHumanGate, "request" | "webPort">; content?: string; files?: { name: string; data: Buffer }[] }, nonce: string, signal?: AbortSignal) => Promise<string>;
  find: (channel: string, marker: string, since: number, signal?: AbortSignal) => Promise<string | undefined>;
  edit: (channel: string, id: string, message: { content?: string }, signal?: AbortSignal) => Promise<void>;
};

function hasMarker(value: unknown, marker: string): boolean {
  if (!value || typeof value !== "object") return false;
  const item = value as { content?: string; components?: unknown[] };
  return !!item.content?.endsWith(marker) || !!item.components?.some(child => hasMarker(child, marker));
}

function isChannelUnavailableError(error: unknown): boolean {
  return error instanceof DiscordAPIError && (error.status === 404 || error.status === 403);
}

export function discordPresentationPort(client: Pick<Client, "rest" | "user">): DiscordPresentationPort {
  const rest: REST = client.rest;
  return {
    async channel(id, signal) {
      try {
        const channel = await rest.get(Routes.channel(id), { signal }) as { id: string; guild_id?: string; parent_id?: string | null;
          type: number; thread_metadata?: { locked?: boolean; archived?: boolean } };
        const isThread = [10, 11, 12].includes(channel.type);
        return { id: channel.id, guildId: channel.guild_id, parentId: channel.parent_id ?? undefined, isThread,
          available: !isThread || (!channel.thread_metadata?.locked && !channel.thread_metadata?.archived) };
      } catch (error) {
        if (isChannelUnavailableError(error)) return;
        throw error;
      }
    },
    async send(channel, message, nonce, signal) {
      assertDiscordNonce(nonce);
      const payload = message.humanGate ? renderHumanGatePayload(message.humanGate) : {
        content: message.content ?? "", components: undefined, allowed_mentions: { parse: [] as const }, files: message.files,
      };
      const { files, ...rendered } = payload;
      const result = await rest.post(Routes.channelMessages(channel), { body: { ...rendered, nonce, enforce_nonce: true }, signal,
        ...(files?.length ? { files: [...files] } : {}) }) as APIMessage;
      if (typeof result.id !== "string") throw new Error("discord_message_unknown");
      return result.id;
    },
    async find(channel, marker, since, signal) {
      const botId = client.user?.id;
      if (!botId) throw new Error("discord_not_ready");
      let before: string | undefined;
      for (;;) {
        const query = new URLSearchParams({ limit: "100", ...(before && { before }) });
        const messages = await rest.get(Routes.channelMessages(channel), { query, signal }) as APIMessage[];
        const found = messages.find(message => message.author.id === botId && hasMarker(message, marker));
        if (found) return found.id;
        const oldest = messages.at(-1);
        if (!oldest || messages.length < 100 || Date.parse(oldest.timestamp) < since - 300_000) return;
        before = oldest.id;
      }
    },
    async edit(channel, id, message, signal) {
      await rest.patch(Routes.channelMessage(channel, id), { body: { content: message.content ?? "" }, signal });
    },
  };
}
