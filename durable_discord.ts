import { setTimeout as delay } from "node:timers/promises";
import { ButtonStyle, ComponentType, MessageFlags, SeparatorSpacingSize, TextInputStyle, Routes, type ModalSubmitInteraction, type ChatInputCommandInteraction, type APIActionRowComponent, type APIButtonComponentWithCustomId,
  type APIMessage, type ButtonInteraction, type Client, type InteractionDeferReplyOptions, type REST } from "discord.js";
import { conciseText, consultFailureBadge, consultFailurePhase, plainText, noticeDisposition, noticeSummary, objectLabel, objectMeta, sanitizeControlPlaneText, waitingReasonText, type HumanNotice, type PresentationSlot } from "./durable_notice.ts";
import type { Workflow } from "./event_router.ts";
import { stableKey } from "./event_router.ts";
import type { NativeConfig } from "./native_config.ts";
import type { DurablePresentation, DurableRuntime } from "./durable_runtime.ts";
import { DurableError, type Approval, type ApprovalDecision, type DiscordMapping, type DurableStore } from "./durable_store.ts";
import { redactSecretText, type SecretRedactionConfig } from "./text_redact.ts";
import { chunkStructuredMarkdown, truncateStructuredMarkdown } from "./human_text_guard.ts";
import { humanGateChoiceButtons, renderHumanGate, validateHumanGateReply, type PreparedHumanGate } from "./human_gate.ts";
import type { HumanGateReply, HumanGateRequest } from "./durable_v2_types.ts";

export function approvalButtons(approval: Pick<Approval, "approvalId" | "version" | "receipt" | "invalidated">) {
  const disabled = !!(approval.receipt || approval.invalidated);
  const { approvalId, version } = approval;
  const button = (custom_id: string, label: string, style: APIButtonComponentWithCustomId["style"]): APIButtonComponentWithCustomId => ({
    type: ComponentType.Button, style, label, custom_id, disabled,
  });
  const components = [button(`approval:approve:${approvalId}:${version}`, "Approve", ButtonStyle.Success),
    button(`approval:reject:${approvalId}:${version}`, "Reject", ButtonStyle.Danger)];
  return [{ type: ComponentType.ActionRow, components }] satisfies APIActionRowComponent<APIButtonComponentWithCustomId>[];
}

export function parseApprovalButton(id: string): { decision: ApprovalDecision; approvalId: string; version: number; choice?: string } | undefined {
  if (id.length > 100) return;
  const legacy = /^approval:(approve|reject):([a-f\d]{64}):([1-9]\d{0,8})(?![\s\S])/.exec(id);
  if (legacy) return { decision: legacy[1] as "approve" | "reject", approvalId: legacy[2], version: Number(legacy[3]) };
  const full = /^approval:choice:([a-f\d]{64}):([1-9]\d{0,8}):([A-Za-z0-9_-]{1,32})(?![\s\S])/.exec(id);
  if (full) return { decision: "choice", approvalId: full[1], version: Number(full[2]), choice: full[3] };
  const compact = /^approval:c:([A-Za-z0-9_-]{43}):([1-9]\d{0,8}):([A-Za-z0-9_-]{1,32})(?![\s\S])/.exec(id);
  if (!compact) return;
  const bytes = Buffer.from(compact[1], "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== compact[1]) return;
  return { decision: "choice", approvalId: bytes.toString("hex"), version: Number(compact[2]), choice: compact[3] };
}

type ApprovalButtonStage = "defer" | "reply";
type ApprovalButtonInteraction = Pick<ButtonInteraction, "customId" | "id" | "guildId"> & {
  user: Pick<ButtonInteraction["user"], "id" | "bot">;
  deferReply(options: InteractionDeferReplyOptions): Promise<unknown>;
  editReply(receipt: string): Promise<unknown>;
};

const approvalErrorNames = ["DiscordAPIError", "HTTPError", "DiscordjsError", "AbortError", "TimeoutError", "TypeError", "Error"] as const;
const terminalApprovalReplyCodes = [10062, 10015, 40060, 50027, "InteractionAlreadyReplied", "InteractionNotReplied", "ABORT_ERR"] as const;
const approvalDiagnosticCodes = [...terminalApprovalReplyCodes, 50013, 50001,
  "ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ECONNABORTED",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"] as const;

function approvalErrorFields(error: unknown) {
  if (!error || typeof error !== "object") return {};
  const fields = error as { constructor?: { name?: unknown }; status?: unknown; code?: unknown };
  return { name: error instanceof DOMException ? error.name : fields.constructor?.name, status: fields.status, code: fields.code };
}

export function approvalButtonDiagnostic(stage: ApprovalButtonStage, error: unknown) {
  const fields = approvalErrorFields(error);
  const name = approvalErrorNames.find((name) => name === fields.name);
  const code = approvalDiagnosticCodes.find((code) => code === fields.code);
  const status = fields.status;
  return { stage, ...(name && { name }), ...(code !== undefined && { code }),
    ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 && { status }) };
}

type ApprovalInteractionOptions = { signal?: AbortSignal; retryDelayMs?: number;
  onDiagnostic?: (diagnostic: ReturnType<typeof approvalButtonDiagnostic>) => void };

export function handleApprovalButtonInteraction(runtime: Pick<DurableRuntime, "discordReply">, interaction: ApprovalButtonInteraction,
  options: ApprovalInteractionOptions = {}) {
  const command = parseApprovalButton(interaction.customId);
  if (!command) return;
  return respondToApproval(interaction, () => runtime.discordReply(command.approvalId, command.version,
    { guildId: interaction.guildId, id: interaction.user.id, bot: interaction.user.bot },
    { decision: command.decision, evidence: `discord-interaction:${interaction.id}`, ...command.choice && { choice: command.choice } }, options.signal), options);
}

export async function handleApprovalModalButton(store: DurableStore, config: NativeConfig, interaction: ButtonInteraction) {
  const match = /^approval-modal:([a-f0-9]{64})$/.exec(interaction.customId);
  if (!match) return;
  const approval = store.approval(match[1]);
  const tx = approval && store.transaction(approval.transactionId);
  const workflow = tx && config.workflows.get(tx.ref.repository.fullName);
  if (interaction.guildId !== config.instance.discord.guildId || interaction.user.bot || !workflow || !approval ||
    workflow.approval.approverGroup !== approval.approverGroup || !config.instance.approverGroups[approval.approverGroup]?.discordUserIds.includes(interaction.user.id)) {
    await interaction.reply({ flags: MessageFlags.Ephemeral, content: "你没有该审批的权限。" });
    return;
  }
  const status = tx?.status;
  const canOpen = status === "waiting-approval";
  if (!tx || !canOpen || approval.receipt || approval.invalidated || tx.generation !== approval.generation ||
    tx.envelope.route.configRevision !== workflow.configRevision) {
    await interaction.reply({ flags: MessageFlags.Ephemeral, content: "该审批已结案或依据已变更。" });
    return;
  }
  await interaction.showModal({ custom_id: `approval-modal-submit:${approval.approvalId}:${approval.version}`, title: "附意见回复审批", components: [
    { type: ComponentType.ActionRow, components: [{ type: ComponentType.TextInput, custom_id: "reply_text", label: "审批意见或补充说明", style: TextInputStyle.Paragraph, required: true, min_length: 1, max_length: 1500 }] },
    { type: ComponentType.ActionRow, components: [{ type: ComponentType.TextInput, custom_id: "decision_override", label: "动作（留空=回复，可填 approve / reject）", style: TextInputStyle.Short, required: false, max_length: 16 }] },
  ] });
}

export function handleApprovalModalSubmit(runtime: Pick<DurableRuntime, "discordReply">, interaction: ModalSubmitInteraction, options: ApprovalInteractionOptions = {}) {
  const match = /^approval-modal-submit:([a-f0-9]{64}):([1-9]\d{0,8})$/.exec(interaction.customId);
  if (!match) return;
  return respondToApproval(interaction, async () => {
    const reason = interaction.fields.getTextInputValue("reply_text").trim();
    const override = interaction.fields.getTextInputValue("decision_override").trim();
    if (!reason || reason.length > 1500 || reason.includes("\0")) throw new DurableError(400, "invalid_approval_reply");
    const decision = !override ? "reply" : ["approve","批准"].includes(override) ? "approve" : ["reject","拒绝"].includes(override) ? "reject" : undefined;
    if (!decision) throw new DurableError(400,"invalid_modal_decision");
    return runtime.discordReply(match[1], Number(match[2]), { guildId: interaction.guildId, id: interaction.user.id, bot: interaction.user.bot },
      { decision, reason, evidence: `discord-modal:${interaction.id}` }, options.signal);
  }, options);
}

async function respondToApproval(interaction: ApprovalButtonInteraction, decide: () => Promise<{decision: ApprovalDecision}>,
  { signal, retryDelayMs = 500, onDiagnostic = diagnostic => console.error("Discord 审批回复失败", diagnostic) }: ApprovalInteractionOptions) {
  if (signal?.aborted) return;
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  } catch (error) {
    onDiagnostic(approvalButtonDiagnostic("defer", error));
    return;
  }
  if (signal?.aborted) return;

  let receipt: string;
  try {
    const result = await decide();
    receipt = approvalReceipt(result.decision);
  } catch (error) {
    receipt = approvalFailure(error);
  }

  if (signal?.aborted) return;
  try {
    await interaction.editReply(receipt);
  } catch (error) {
    const diagnostic = approvalButtonDiagnostic("reply", error);
    const { status, code, name } = approvalErrorFields(error);
    if (signal?.aborted || name === "AbortError" || typeof status === "number" && status >= 400 && status < 500 ||
      terminalApprovalReplyCodes.some((terminalCode) => terminalCode === code)) {
      onDiagnostic(diagnostic);
      return;
    }
    try {
      await delay(retryDelayMs, undefined, { signal });
      signal?.throwIfAborted();
    } catch {
      onDiagnostic(diagnostic);
      return;
    }
    try {
      await interaction.editReply(receipt);
    } catch (retryError) {
      onDiagnostic(approvalButtonDiagnostic("reply", retryError));
    }
  }
}

type Components = ReturnType<typeof approvalButtons>;
type DiscordAttachment = { name: string; data: Buffer | Uint8Array | string };
type MessageInput = { content: string; sanitizeText?: (text: string) => string; card?: { notice: HumanNotice; marker: string; count: number; mentionUsers?: string[] }; components?: Components; replyTo?: { messageId: string }; files?: readonly DiscordAttachment[] };
type SendMessageInput = MessageInput & { humanGate?: Pick<PreparedHumanGate, "request" | "webPort"> };
type PresentationChannel = { id: string; guildId?: string; parentId?: string; isThread: boolean; available: boolean };
export type DiscordPresentationPort = {
  send(channel: string, message: SendMessageInput, nonce: string, signal?: AbortSignal): Promise<string>;
  find(channel: string, marker: string, since: number, signal?: AbortSignal): Promise<string | undefined>;
  edit(channel: string, id: string, message: MessageInput, signal?: AbortSignal): Promise<void>;
  channel?(id: string, signal?: AbortSignal): Promise<PresentationChannel | undefined>;
};

function workflowChannels(config: NativeConfig) {
  return new Set([...config.workflows.values()].map(w => config.instance.discord.channelIds[w.discordChannel]).filter(Boolean));
}

function isChannelDeletedError(error: unknown) {
  const discord = error as { status?: number; code?: number } | null;
  return discord?.status === 404 || discord?.code === 10003;
}

function isChannelUnavailableError(error: unknown) {
  const discord = error as { status?: number; code?: number } | null;
  return isChannelDeletedError(error) || discord?.status === 403 ||
    discord?.code === 50001 || discord?.code === 50013 || discord?.code === 50083;
}

class PresentationChannelUnavailable extends Error {}

export function createDurablePresentation(store: DurableStore, config: NativeConfig, port: DiscordPresentationPort,
  knownSecrets: SecretRedactionConfig = () => []): DurablePresentation {
  const inFlight = new Map<string, Promise<DiscordMapping>>();
  const channelId = (workflow: Workflow) => config.instance.discord.channelIds[workflow.discordChannel];
  const configuredWorkflowChannels = workflowChannels(config);
  const threadId = (target: string) => configuredWorkflowChannels.has(target) ? null : target;

  function summarize(content: string) {
    const secrets = knownSecrets();
    if (!secrets) return null;
    const safe = redactSecretText(content, secrets);
    const normalized = safe.replace(/`/g, "").replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").trim();
    // Removing formatting and control characters can join fragments of a credential.
    return redactSecretText(normalized, secrets).slice(0, 240).replace(/[\uD800-\uDBFF]$/u, "");
  }

  function beginPresentation(key: string, transactionId: string | null, kind: "discord-send" | "discord-edit",
    target: string, content: string, summary: string | null) {
    return store.events.atomic(() => {
      const first = store.beginEffect(key, transactionId, kind, target, summary);
        // An existing staged entry keeps the original send text when the effect is recovered.
      return first;
    });
  }

  async function send(key: string, channel: string, message: MessageInput, transactionId: string | null, signal?: AbortSignal) {
    const saved = store.mapping(key);
    if (saved) return saved;
    let task = inFlight.get(key);
    if (task) return task;
    task = (async () => {
      const nonce = stableKey("discord-message", key).slice(0, 24);
      const marker = `m:${nonce.slice(0,12)}`;
      const summary = transactionId ? summarize(message.content) : null;
      const first = beginPresentation(key, transactionId, "discord-send", channel, message.content, summary);
      const effect = store.effect(key)!;
      // The original intent fixes the destination even if the retry happens the next day.
      const target = effect.target;
      async function request<T>(call: () => Promise<T>, unavailable: (error: unknown) => boolean) {
        try {
          return await call();
        } catch (error) {
          if (unavailable(error)) throw new PresentationChannelUnavailable("discord_channel_unavailable", { cause: error });
          throw error;
        }
      }
      // Only deletion makes it safe to abandon a channel whose send receipt is still unknown.
      const find = (value: string) => request(() => port.find(target, value, effect.created_at, signal), isChannelDeletedError);
      const current = first ? undefined : await find(marker);
      const legacy = !first && !current ? await find(`\n\n-# ${nonce}`) : undefined;
      const existing = current ?? legacy;
      if (!existing && !first && store.now() - effect.created_at < 30_000) throw new Error("discord_send_pending");
      const id = existing ?? await request(() => port.send(target, { ...message,
        content: truncateStructuredMarkdown(message.content, 1900, "\n……（其余内容已省略）") + "\n-# " + marker }, nonce, signal), isChannelUnavailableError);
      const mapping: DiscordMapping = { format_version: message.card && !legacy ? "v2" : "legacy", channel_id: target, message_id: id, thread_id: threadId(target) };
      store.recordDiscordEffect(key, id, mapping, transactionId,
        existing ? undefined : summary);
      return store.mapping(key)!;
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, task);
    return task;
  }

  const slotWork = new Map<string, Promise<unknown>>();
  async function withSlot<T>(key: string, work: () => Promise<T>) {
    const previous = slotWork.get(key);
    const task = (async () => { await previous?.catch(() => {}); return work(); })();
    slotWork.set(key, task);
    try { return await task; } finally { if (slotWork.get(key) === task) slotWork.delete(key); }
  }

  async function syncRetiredSlot(slot: PresentationSlot, signal?: AbortSignal) {
    await withSlot(slot.slot_key, async () => {
      const current = store.getPresentationSlot(slot.slot_key);
      if (!current?.pending_sync || current.message_id !== slot.message_id || current.digest !== slot.digest ||
        current.updated_at !== slot.updated_at || current.last_notice_json !== slot.last_notice_json) return;
      const notice = JSON.parse(slot.last_notice_json) as HumanNotice;
      const key = `slot-sync:${stableKey(slot.slot_key, slot.message_id, slot.digest, slot.updated_at, notice.lifecycle)}`;
      const sanitizeText = (value: string) => sanitizeControlPlaneText(value, knownSecrets());
      const content = sanitizeText(noticeSummary(notice));
      const summary = summarize(content);
      const txId = notice.transactionId ?? null;
      beginPresentation(key, txId, "discord-edit", slot.message_id, content, summary);
      const card = {notice, marker: store.presentationMarker(slot), count: slot.update_count};
      await port.edit(slot.thread_id, slot.message_id, {content, sanitizeText, ...(slot.format_version === "v2" && {card})}, signal);
      store.events.atomic(() => {
        store.acknowledgeSlotSync(slot);
        store.recordDiscordEffect(key, "presented", {channel_id: slot.thread_id, thread_id: threadId(slot.thread_id),
          message_id: slot.message_id, format_version: slot.format_version}, txId, summary);
      });
    });
  }

  async function present(key: string, parent: string, raw: HumanNotice, approval?: Approval, signal?: AbortSignal) {
    if (store.effect(key)?.receipt && !store.pendingPresentation(key)) return;
    const secrets = knownSecrets();
    let notice: HumanNotice = JSON.parse(JSON.stringify(raw), (_key, value) => typeof value === "string" ? sanitizeControlPlaneText(value, secrets) : value);
    Object.assign(notice, { kind: raw.kind, lifecycle: raw.lifecycle, disposition: raw.disposition,
      transactionId: raw.transactionId, approvalId: raw.approvalId, handoffKey: raw.handoffKey });
    notice.object.kind = raw.object.kind;
    const original = approval && store.mapping(`approval-message:${approval.approvalId}`);
    const messageKey = approval ? `approval-message:${approval.approvalId}` : key;
    const destinationId = store.pendingPresentation(key)?.destination ?? original?.channel_id ?? store.effect(messageKey)?.target ?? parent;
    if (store.effect(key)?.receipt && !store.pendingPresentation(key)) return;
    const plan = store.stagePresentation(key, destinationId, JSON.stringify(notice));
    notice = JSON.parse(plan.notice_json) as HumanNotice;
    const githubConsult = notice.object.kind === "issue" && notice.transactionId &&
      store.transaction(notice.transactionId)?.envelope.action === "CONSULT";
    const progress = githubConsult ? "consult-progress" : "progress";
    const slotKind = notice.kind === "phase-handoff" ? progress : notice.kind;
    let retired: PresentationSlot[] = [];
    async function deliver(target: string) {
      const slotKey = stableKey(target, notice.object.repository, notice.object.kind, notice.object.number, notice.approvalId ?? slotKind);
      return withSlot(slotKey, async () => {
        const pending = store.pendingPresentation(key);
        if (!pending || (original?.channel_id ?? pending.destination) !== target) return;
        const prior = store.getPresentationSlot(slotKey);
        const digest = stableKey(JSON.stringify({ ...notice, transactionId: undefined, handoffKey: undefined }));
        const txId = notice.transactionId ?? null;
        if (prior?.digest === digest && JSON.parse(prior.last_notice_json).lifecycle === notice.lifecycle) {
          store.events.atomic(() => {
            store.beginEffect(key, txId, "discord-edit", target);
            if (notice.kind === "phase-handoff" && prior.last_notice_json !== JSON.stringify(notice)) {
              retired = store.upsertPresentationSlot({ ...prior, last_notice_json: JSON.stringify(notice), updated_at: store.now() });
            }
            store.finishEffect(key, "unchanged");
            store.completePresentation(key);
          });
          return;
        }
        const rank = { fyi: 0, action: 1, decide: 2, recover: 3 };
        const escalate = prior && rank[notice.disposition] > rank[prior.disposition];
        const count = prior && !escalate ? prior.update_count + 1 : 1;
        const slotMarker = (seed: string) => `m:${stableKey("discord-message", seed).slice(0, 12)}`;
        const marker = slotMarker(messageKey);
        const sanitizeText = (text: string) => sanitizeControlPlaneText(text, knownSecrets());
        const content = sanitizeText(noticeSummary(notice));
        const group = config.workflows.get(raw.object.repository)?.approval.approverGroup;
        const mentionUsers = group && config.global.discordPresentation.mentionApprovers ? config.instance.approverGroups[group]?.discordUserIds : undefined;
        const message = { content, sanitizeText, card: { notice, marker, count, mentionUsers }, components: approval && approvalButtons(approval) };
        const editId = original?.message_id ?? (!escalate && prior?.message_id);
        const format = original?.format_version ?? prior?.format_version ?? "v2";
        let messageId: string;
        if (editId) {
          messageId = editId;
          beginPresentation(key, txId, "discord-edit", editId, content, summarize(content));
          await port.edit(target, editId, format === "legacy" ? { content, components: message.components } : message, signal);
        } else {
          try {
            messageId = (await send(messageKey, target, message, txId, signal)).message_id;
          } catch (error) {
            if (!(error instanceof PresentationChannelUnavailable)) throw error;
            // Change the pending intent under the old slot lock so another attempt cannot send to the old target.
            if (store.retargetUnconfirmedPresentation(key, messageKey, target, parent)) return parent;
            throw error.cause ?? error;
          }
        }
        if (escalate) {
          const old = JSON.parse(prior.last_notice_json) as HumanNotice;
          old.lifecycle = "superseded"; old.badge = "已更新 · 见最新消息"; old.presentedBody = undefined;
          await port.edit(target, prior.message_id, { content: sanitizeText(noticeSummary(old)), sanitizeText, ...(prior.format_version === "v2" && { card: { notice: old, marker: slotMarker(prior.message_id), count: prior.update_count } }) }, signal);
        }
        store.events.atomic(() => {
          store.completePresentation(key);
          retired = store.upsertPresentationSlot({
            slot_key: slotKey, channel_id: parent, thread_id: target, message_id: messageId, disposition: notice.disposition,
            digest, update_count: count, format_version: editId ? format : store.mapping(messageKey)?.format_version ?? "v2", last_notice_json: JSON.stringify(notice), created_at: prior?.created_at ?? store.now(), updated_at: store.now()
          });
          if (editId) store.recordDiscordEffect(key, "presented", { channel_id: target, message_id: messageId, thread_id: threadId(target), format_version: format }, txId, summarize(content));
          else if (key !== messageKey) { store.beginEffect(key, txId, "discord-approval-view", messageKey); store.finishEffect(key, "presented"); }
        });
      });
    }
    const fallback = await deliver(original?.channel_id ?? plan.destination);
    if (fallback) await deliver(fallback);
    for (const slot of retired) {
      if (signal?.aborted) return;
      await syncRetiredSlot(slot, signal).catch(() => {}); // processOnce retries the durable pending row.
    }
  }
  return {
    syncRetiredSlot,
    async approval(tx, approval, signal) {
      const workflow = config.workflows.get(tx.ref.repository.fullName);
      if (!workflow) return;
      await withSlot(`approval-message:${approval.approvalId}`, () => present(`approval-view:${approval.approvalId}:${approval.version}`, channelId(workflow), {
        kind: "approval", object: objectMeta(tx.ref, tx.objectTitle), ...noticeDisposition("approval"),
        lifecycle: approval.invalidated ? "invalidated" : approval.receipt ? "resolved" : "open", badge: approval.invalidated ? "已失效" : approval.receipt ? approvalBadge(approval.receipt.decision) : "需你拍板",
        summary: approval.question, synthetic: true, transactionId: tx.transactionId, approvalId: approval.approvalId,
      }, approval, signal));
    },
    async resolveBlocker(slot, signal) {
      const previous = JSON.parse(slot.last_notice_json) as HumanNotice;
      const tx = previous.transactionId ? store.transaction(previous.transactionId) : undefined;
      const consultFailed = tx?.envelope.action === "CONSULT" && tx.status === "completed" && tx.phase === consultFailurePhase;
      const notice: HumanNotice = {...previous, disposition: "fyi", lifecycle: "resolved", badge: consultFailed ? consultFailureBadge : "阻塞已恢复",
        ...(consultFailed && { phase: consultFailurePhase }), summary: consultFailed ? tx.summary : "该对象的事务已解除阻塞。", waitingReason: undefined};
      const key = `blocker-resolved:${slot.slot_key}:${slot.message_id}:${slot.digest}`;
      const sanitizeText = (value: string) => sanitizeControlPlaneText(value, knownSecrets());
      const content = sanitizeText(noticeSummary(notice));
      const summary = summarize(content);
      const txId = notice.transactionId ?? null;
      beginPresentation(key, txId, "discord-edit", slot.message_id, content, summary);
      const marker = `m:${stableKey("discord-message", key).slice(0,12)}`;
      await port.edit(slot.thread_id, slot.message_id, {content, sanitizeText,
        ...(slot.format_version === "v2" && {card: {notice, marker, count: slot.update_count}})}, signal);
      store.events.atomic(() => {
        const current = store.getPresentationSlot(slot.slot_key);
        if (current?.message_id === slot.message_id && current.digest === slot.digest) {
          store.upsertPresentationSlot({...slot, disposition: "fyi", digest: stableKey(key), last_notice_json: JSON.stringify(notice), updated_at: store.now()});
        }
        store.recordDiscordEffect(key, "resolved", {channel_id: slot.thread_id, thread_id: threadId(slot.thread_id),
          message_id: slot.message_id, format_version: slot.format_version}, txId, summary);
      });
    },
    async blocker(tx, signal) {
      const workflow = config.workflows.get(tx.ref.repository.fullName);
      if (!workflow) return;
      const summary = waitingReasonText(tx.waitingReason);
      await present(`blocker:${tx.transactionId}:${tx.version}`, channelId(workflow), {
        kind: "blocker", ...noticeDisposition("blocker"), lifecycle: "open", object: objectMeta(tx.ref, tx.objectTitle),
        summary, synthetic: true, transactionId: tx.transactionId, waitingReason: tx.waitingReason ?? undefined,
      }, undefined, signal);
    },
  };
}

export function renderNoticePayload(message: MessageInput, editing = false) {
  const reference: { message_reference?: { message_id: string; fail_if_not_exists: false } } = !editing && message.replyTo
    ? { message_reference: { message_id: message.replyTo.messageId, fail_if_not_exists: false } } : {};
  return { ...renderNoticeBody(message, editing), ...reference };
}

const footerLabels: Record<string, string> = { approval: "审批请求", blocker: "阻塞待恢复", notify: "动态通知" };
function footerLabel(notice: HumanNotice) {
  if (notice.phase === consultFailurePhase) return consultFailureBadge;
  if (notice.kind === "phase-handoff") return "阶段交接";
  return footerLabels[notice.kind] ?? plainText(notice.kind, 60);
}

function renderNoticeBody(message: MessageInput, editing: boolean) {
  const allowed_mentions = { parse: [] };
  if (!message.card) return { content: message.content, components: message.components, allowed_mentions };
  const { notice, marker, count, mentionUsers } = message.card;
  const { disposition, badge, object } = notice;
  const colors = { recover: 0xEF4444, decide: 0xF59E0B, action: 0x3B82F6, fyi: 0x6B7280 };
  const tone = notice.lifecycle === "open" ? disposition : "fyi";
  const sanitizeText = message.sanitizeText ?? ((value: string) => value);
  const text = (content: string) => ({ type: ComponentType.TextDisplay, content: sanitizeText(content) });
  const objectTitle = plainText(object.title ?? "", 140);
  const header = text(`### ${{ recover: "🔴", decide: "🟠", action: "🔵", fyi: "⚪" }[tone]} ${badge} · ${objectLabel(object)} ${objectTitle}`.trim());
  const id = notice.approvalId ?? notice.transactionId;
  const short = id ? `\`${id.slice(0, 8)}\`` : `#${object.number}`;
  const footer = text(`-# ${footerLabel(notice)} · ${short} · ${count > 1 ? `已合并 ${count} 次更新` : "首次发布"}`);
  footer.content += ` · ${marker}`;
  const textLimit = 4000;
  header.content = truncateStructuredMarkdown(header.content, textLimit - footer.content.length, "…");
  const url = URL.canParse(object.url) && new URL(object.url);
  const title = url && url.protocol === "https:" ? { type: ComponentType.Section, components: [header], accessory: { type: ComponentType.Button, style: ButtonStyle.Link, url: object.url, label: object.kind === "issue" ? "打开 Issue" : "打开 PR" } } : header;
  const users = !editing && (tone === "recover" || tone === "decide") ? mentionUsers?.slice(0, 100) : undefined;
  const bodyLimit = Math.max(0, Math.min(3000, textLimit - header.content.length - footer.content.length));
  const speakers = users?.filter(id => /^[1-9]\d{0,19}$/.test(id)).slice(0, 20);
  let body = "";
  const mentions = speakers?.length ? speakers.map(id => `<@${id}>`).join(" ") : "";
  const previewHeading = "**草案预览**";
  const draft = notice.approvalPreview ? sanitizeText(notice.approvalPreview).trimStart() : "";
  const preview = draft.startsWith(previewHeading) ? draft.slice(previewHeading.length).replace(/^\r?\n/, "") : draft;
  {
    const lines = [conciseText(notice.summary) || "查看技术详情了解进展。"];
    if (mentions) lines.push(mentions);
    if (draft) {
      const reserved = sanitizeText(lines.join("\n")).length + previewHeading.length + 3;
      const budget = Math.min(2200, bodyLimit - reserved);
      if (budget > 0) lines.push("", previewHeading, truncateStructuredMarkdown(preview, budget, "…"));
    }
    if (bodyLimit) body = truncateStructuredMarkdown(sanitizeText(lines.join("\n")), bodyLimit, "…");
  }
  const buttons = message.components?.flatMap(row => row.components) ?? [];
  const add = (label: string, custom_id: string, disabled = false) => buttons.push({ type: ComponentType.Button, style: ButtonStyle.Secondary, label, custom_id, disabled });
  if (notice.approvalId) { add("附意见回复…", `approval-modal:${notice.approvalId}`, notice.lifecycle !== "open"); add("技术详情", `detail:approval:${notice.approvalId}`); }
  else if (notice.transactionId) {
    const specific = `detail:handoff:${notice.transactionId}:${notice.phase}`;
    add("技术详情", notice.phase && specific.length <= 100 ? specific : `detail:tx:${notice.transactionId}`);
  }
  const rows = [];
  for (let i = 0;i < buttons.length;i += 5) rows.push({ type: ComponentType.ActionRow, components: buttons.slice(i, i + 5) });
  const bodyComponents = body ? [{ type: ComponentType.Separator, spacing: SeparatorSpacingSize.Small }, { type: ComponentType.TextDisplay, content: body }] : [];
  return {
    flags: MessageFlags.IsComponentsV2 | (!editing && (tone === "action" || tone === "fyi") ? MessageFlags.SuppressNotifications : 0), allowed_mentions: speakers?.length ? { parse: [], users: speakers } : allowed_mentions,
    components: [{ type: ComponentType.Container, accent_color: colors[tone], components: [title, ...bodyComponents, ...rows, footer] }]
  };
}

function hasMarker(value: unknown, marker: string): boolean {
  if (!value || typeof value !== "object") return false;
  const item = value as { content?: string; components?: unknown[] };
  return !!item.content?.endsWith(marker) || !!item.components?.some(child => hasMarker(child, marker));
}

export function discordPresentationPort(client: Pick<Client, "rest" | "user">): DiscordPresentationPort {
  const rest: REST = client.rest;
  const body = renderNoticePayload;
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
      const payload = message.humanGate ? renderHumanGatePayload(message.humanGate) : { ...body(message), files: message.files };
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
        const found = messages.find(message => message.author.id === botId && hasMarker(message,marker));
        if (found) return found.id;
        const oldest = messages.at(-1);
        if (!oldest || messages.length < 100 || Date.parse(oldest.timestamp) < since - 300_000) return;
        before = oldest.id;
      }
    },
    async edit(channel, id, message, signal) {
      await rest.patch(Routes.channelMessage(channel, id), { body: body(message, true), signal });
    },
  };
}

export function resolveReplyTargetContext(store: DurableStore, channel: string, message: string, allowedRepos: readonly string[],
  secrets: SecretRedactionConfig = () => []) {
  const db = store.events.db;
  const slots = db.prepare(`SELECT last_notice_json FROM presentation_slots s
    WHERE s.thread_id = ? AND s.message_id = ? AND EXISTS (
      SELECT 1 FROM discord_message_mappings m WHERE m.channel_id = s.thread_id AND m.message_id = s.message_id
    ) LIMIT 2`).all(channel, message);
  if (slots.length !== 1) return;
  const notice = JSON.parse(String(slots[0].last_notice_json)) as HumanNotice;
  const tx = notice.transactionId ? store.transaction(notice.transactionId) : undefined;
  const repository = notice.object.repository.toLowerCase();
  if (notice.transactionId && (!tx || tx.ref.repository.fullName.toLowerCase() !== repository ||
    tx.ref.object.kind !== notice.object.kind || tx.ref.object.number !== notice.object.number)) return;
  if (!allowedRepos.includes(repository)) return;
  const approval = notice.approvalId ? store.approval(notice.approvalId) : undefined;
  if (notice.kind === "approval" && (!approval || !tx || approval.transactionId !== tx.transactionId)) return;
  const target = tx?.envelope.object;
  return {
    cardKind: notice.kind, lifecycle: notice.lifecycle, repository,
    object: { kind: notice.object.kind, number: notice.object.number, title: tx ? tx.objectTitle ?? null : notice.object.title },
    transaction: tx && { id: tx.transactionId, status: tx.status, phase: tx.phase, action: tx.envelope.action,
    },
    approval: approval && { status: approval.invalidated ? "invalidated" : approval.receipt ? "resolved" : "pending",
      decision: approval.receipt?.decision, question: approval.question },
  };
}

export type ReplyTargetContext = NonNullable<ReturnType<typeof resolveReplyTargetContext>>;

export async function handleNoticeDetailInteraction(store: DurableStore, config: NativeConfig, interaction: ButtonInteraction,
  secrets: SecretRedactionConfig, consoleUrl: string) {
  const match = /^detail:(approval|tx|handoff):([a-f0-9]{64})(?::(.+))?$/s.exec(interaction.customId);
  if (!match) return;
  const approval = match[1] === "approval" ? store.approval(match[2]) : undefined;
  const tx = match[1] === "approval" && !approval ? undefined : store.transaction(approval?.transactionId ?? match[2]);
  const workflow = tx && config.workflows.get(tx.ref.repository.fullName);
  const channel = workflow && config.instance.discord.channelIds[workflow.discordChannel];
  const scope = tx?.discordScope;
  const interactionParent = interaction.channel?.isThread() ? interaction.channel.parentId : interaction.channelId;
  const fromOrigin = scope && scope.guildId === interaction.guildId && interactionParent === scope.parentChannelId &&
    workflowChannels(config).has(scope.parentChannelId);
  if (!tx || !channel || interaction.user.bot || interaction.guildId !== config.instance.discord.guildId ||
    !(interactionParent === channel || fromOrigin)) {
    await interaction.reply({ flags: MessageFlags.Ephemeral, content: "当前频道无法查看此详情。" });
    return;
  }
  const summary = approval?.question ?? tx.summary;
  const request = tx.envelope.description;
  const credentials = secrets();
  const sanitizeDetail = (text: string) => sanitizeControlPlaneText(text, credentials);
  const detail = sanitizeDetail([`### 技术详情`, summary,
    request && request !== summary && `原始请求\n${request}`,
    `事务 ID ${tx.transactionId}`, approval && `审批 ID ${approval.approvalId}`, tx.waitingReason && `恢复原因 ${tx.waitingReason}`, `本机控制台 ${consoleUrl}`].filter(Boolean).join("\n\n"));
  let first = true;
  for (const content of chunkStructuredMarkdown(detail, 3800)) {
    const payload = {
      flags: (MessageFlags.Ephemeral | MessageFlags.IsComponentsV2) as MessageFlags.IsComponentsV2,
      allowedMentions: { parse: [] }, components: [{ type: ComponentType.Container as const, components: [{ type: ComponentType.TextDisplay as const, content }] }]
    };
    if (first) await interaction.reply(payload); else await interaction.followUp(payload);
    first = false;
  }
}

export async function handleInboxCommandInteraction(store: DurableStore, config: NativeConfig, interaction: ChatInputCommandInteraction,
  secrets: SecretRedactionConfig, consoleUrl: string) {
  if (interaction.commandName !== "inbox") return;
  if (interaction.guildId !== config.instance.discord.guildId || interaction.user.bot) {
    await interaction.reply({ flags: MessageFlags.Ephemeral, content: "此命令仅供配置服务器中的用户使用。" });
    return;
  }
  const workflows = new Map([...config.workflows].filter(([, workflow]) =>
    config.instance.approverGroups[workflow.approval.approverGroup]?.discordUserIds.includes(interaction.user.id)));
  const credentials = secrets();
  const clean = (value: string) => sanitizeControlPlaneText(value, credentials);
  const groups: string[][] = [[], [], []];
  function add(group: number, object: HumanNotice["object"], summary: string, channel?: string, message?: string) {
    const url = channel && message ? `https://discord.com/channels/${interaction.guildId}/${channel}/${message}` : object.url;
    const title = plainText(object.title ?? "", 95);
    const name = `${objectLabel(object)} ${title}`.trim();
    const label = "查看";
    const lead = conciseText(summary, 120);
    groups[group].push(clean(`${name} · ${lead} [${label}](<${url}>)`));
  }
  const channels = new Set([...workflows.values()].map(w => config.instance.discord.channelIds[w.discordChannel]));
  const slots = [...channels].flatMap(channel => store.listOpenPresentationSlots(channel))
    .map(slot => ({slot, notice: JSON.parse(slot.last_notice_json) as HumanNotice}));
  for (const tx of store.active()) {
    if (tx.status !== "waiting-human" || !workflows.has(tx.ref.repository.fullName)) continue;
    const mapping = store.mapping(`blocker:${tx.transactionId}:${tx.version}`);
    const prior = mapping ?? slots.find(({notice}) => notice.kind === "blocker" && notice.transactionId === tx.transactionId)?.slot;
    add(0, objectMeta(tx.ref, tx.objectTitle), waitingReasonText(tx.waitingReason), prior?.thread_id ?? prior?.channel_id, prior?.message_id);
  }
  for (const approval of store.openApprovals()) {
    const tx = store.transaction(approval.transactionId);
    if (!tx || workflows.get(tx.ref.repository.fullName)?.approval.approverGroup !== approval.approverGroup) continue;
    const mapping = store.mapping(`approval-message:${approval.approvalId}`);
    add(1, objectMeta(tx.ref, tx.objectTitle), approval.question, mapping?.thread_id ?? mapping?.channel_id, mapping?.message_id);
  }
  for (const {slot,notice} of slots) {
    if (slot.disposition !== "action") continue;
    if (workflows.has(notice.object.repository)) add(2, notice.object, notice.summary, slot.thread_id, slot.message_id);
  }
  const names = ["🔴 阻塞待恢复", "🟠 需你拍板", "🔵 待你实操"];
  let content = "### 我的待办";
  let count = 0;
  const total = groups.reduce((sum, items) => sum + items.length, 0);
  const footer = clean(`本机控制台 ${consoleUrl}`);
  outer: for (const [index, items] of groups.entries()) {
    for (const [number, item] of items.entries()) {
      const line = `${number === 0 ? `\n\n**${names[index]}**` : ""}\n${item}`;
      if (content.length + line.length + footer.length + 80 >= 4000) break outer;
      content += line;
      count++;
    }
  }
  if (!total) content += "\n当前没有待你处理的事项。";
  if (count < total) content += `\n……另有 ${total - count} 项未显示，请打开控制台查看。`;
  content += `\n-# ${footer}`;
  await interaction.reply({ flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2, allowedMentions: {parse:[]},
    components: [{type: ComponentType.Container, components: [{type: ComponentType.TextDisplay, content}]}] });
}

export function approvalReceipt(decision: ApprovalDecision) {
  return { approve: "已登记批准，事务将继续推进。", reject: "已登记拒绝。",
    choice: "已提交选择，事务将继续推进。", reply: "已提交回复，事务将继续推进。" }[decision];
}

export function approvalBadge(decision: ApprovalDecision) {
  return { approve: "已批准", reject: "已拒绝", choice: "已选择", reply: "已回复" }[decision];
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

export function approvalFailure(error: unknown) {
  const code = error instanceof DurableError ? error.message : "";
  if (code === "invalid_approver") return "你没有该审批的权限。";
  if (code === "approval_decision_conflict") return "该审批已收到不同决定。";
  if (code === "invalid_approval_choice") return "该审批没有此选项。";
  if (code === "invalid_modal_decision") return "动作请留空或填写 approve、reject、批准、拒绝。";
  if (code === "invalid_approval_reply") return "请输入有效的回复文本。";
  if (code === "approval_id_ambiguous") return "审批短 ID 存在歧义，请使用更长前缀或点击卡片按钮。";
  if (code === "approval_not_found") return "找不到该审批。";
  if (code === "github_object_changed" || code === "approval_changed" || code === "approval_version_changed") return "该审批的依据已变更。";
  return "暂时无法处理审批。";
}
