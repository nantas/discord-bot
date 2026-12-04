import { setTimeout as delay } from "node:timers/promises";
import { ButtonStyle, ComponentType, MessageFlags, Routes, type APIActionRowComponent, type APIButtonComponentWithCustomId,
  type APIMessage, type ButtonInteraction, type Client, type InteractionDeferReplyOptions, type REST } from "discord.js";
import { untilAborted } from "./discord_reply.ts";
import { formatHandoffFallback, truncateHandoffText, type Handoff } from "./durable_handoff.ts";
import type { Workflow } from "./event_router.ts";
import { stableKey } from "./event_router.ts";
import type { NativeConfig } from "./native_config.ts";
import type { DurablePresentation, DurableRuntime } from "./durable_runtime.ts";
import { DurableError, type Approval, type ApprovalDecision, type DiscordMapping, type DurableStore } from "./durable_store.ts";
import { redactBucketText, type BucketSecrets } from "./bucket_entries.ts";

export function approvalButtons(approval: Pick<Approval, "approvalId" | "version" | "receipt" | "invalidated" | "handoff">,
  safeLabel = (label: string) => label) {
  const disabled = !!(approval.receipt || approval.invalidated);
  const { approvalId, version } = approval;
  const button = (custom_id: string, label: string, style: APIButtonComponentWithCustomId["style"]): APIButtonComponentWithCustomId => ({
    type: ComponentType.Button, style, label, custom_id, disabled,
  });
  const options = approval.handoff?.options;
  const components = options?.length ? options.map(({ label, id, recommended }) => {
    const fullId = `approval:choice:${approvalId}:${version}:${id}`;
    const customId = fullId.length <= 100 ? fullId : `approval:c:${Buffer.from(approvalId, "hex").toString("base64url")}:${version}:${id}`;
    return button(customId, truncateHandoffText(safeLabel(label), 80), recommended ? ButtonStyle.Success : ButtonStyle.Primary);
  }) : [button(`approval:approve:${approvalId}:${version}`, "Approve", ButtonStyle.Success),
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

export async function handleApprovalButtonInteraction(runtime: Pick<DurableRuntime, "discordReply">, interaction: ApprovalButtonInteraction,
  { signal, retryDelayMs = 500, onDiagnostic = (diagnostic) => console.error("Discord 审批回复失败", diagnostic) }: {
    signal?: AbortSignal; retryDelayMs?: number; onDiagnostic?: (diagnostic: ReturnType<typeof approvalButtonDiagnostic>) => void;
  } = {}) {
  const command = parseApprovalButton(interaction.customId);
  if (!command || signal?.aborted) return;
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  } catch (error) {
    onDiagnostic(approvalButtonDiagnostic("defer", error));
    return;
  }
  if (signal?.aborted) return;

  let receipt: string;
  try {
    const result = await runtime.discordReply(command.approvalId, command.version,
      { guildId: interaction.guildId, id: interaction.user.id, bot: interaction.user.bot },
      { decision: command.decision, evidence: `discord-interaction:${interaction.id}`, ...command.choice && { choice: command.choice } }, signal);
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
type MessageInput = { content: string; components?: Components };
export type DiscordPresentationPort = {
  send(channel: string, message: MessageInput, nonce: string, signal?: AbortSignal): Promise<string>;
  find(channel: string, marker: string, since: number, signal?: AbortSignal): Promise<string | undefined>;
  thread(channel: string, anchor: string, day: string, signal?: AbortSignal): Promise<string>;
  edit(channel: string, id: string, message: MessageInput, signal?: AbortSignal): Promise<void>;
};

function dayKey(format: Intl.DateTimeFormat, now: number) {
  const parts = format.formatToParts(now);
  return ["year", "month", "day"].map((type) => parts.find((part) => part.type === type)!.value).join("-");
}

type HandoffRenderer = (key: string, handoff: Handoff, signal: AbortSignal) => Promise<string | null>;

export function createDurablePresentation(store: DurableStore, config: NativeConfig, port: DiscordPresentationPort,
  knownSecrets: BucketSecrets = () => [], presentHandoff?: HandoffRenderer, renderTimeoutMs = 5_000): DurablePresentation {
  const { mode, timezone } = config.global.discordPresentation;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  const inFlight = new Map<string, Promise<DiscordMapping>>();
  const creatingThreads = new Map<string, Promise<string>>();
  const channelId = (workflow: Workflow) => config.instance.discord.channelIds[workflow.discordChannel];

  function summarize(content: string) {
    const secrets = knownSecrets();
    if (!secrets) return null;
    const safe = redactBucketText(content, secrets);
    const normalized = safe.replace(/`/g, "").replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").trim();
    // Removing formatting and control characters can join fragments of a credential.
    return redactBucketText(normalized, secrets).slice(0, 240).replace(/[\uD800-\uDBFF]$/u, "");
  }

  function beginPresentation(key: string, transactionId: string | null, kind: "discord-send" | "discord-edit",
    target: string, content: string, summary: string | null) {
    return store.events.atomic(() => {
      const first = store.beginEffect(key, transactionId, kind, target, summary);
      if (!key.startsWith("daily-anchor:")) {
        const effect = store.effect(key)!;
        // An existing staged entry keeps the original send text when the effect is recovered.
        const text = first || kind === "discord-edit" ? content : effect.message_summary ?? "Discord 通知";
        store.events.queueBucketEntry({ key: `discord:${key}`, category: "discord", transactionId,
          eventTime: new Date(effect.created_at).toISOString(), text: redactBucketText(text, knownSecrets()) }, false);
      }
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
      const marker = `\n\n-# ${nonce}`;
      const summary = transactionId ? summarize(message.content) : null;
      const first = beginPresentation(key, transactionId, "discord-send", channel, message.content, summary);
      const effect = store.effect(key)!;
      // The original intent fixes the destination even if the retry happens the next day.
      channel = effect.target;
      const existing = first ? undefined : await port.find(channel, marker, effect.created_at, signal);
      if (!existing && !first && store.now() - effect.created_at < 30_000) throw new Error("discord_send_pending");
      const id = existing ?? await port.send(channel, { ...message, content: message.content.slice(0, 1900) + marker }, nonce, signal);
      const mapping = { channel_id: channel, message_id: id, thread_id: store.isDiscordThread(channel) ? channel : null };
      store.recordDiscordEffect(key, id, mapping, key.startsWith("daily-anchor:") ? null : transactionId,
        existing ? undefined : summary);
      return store.mapping(key)!;
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, task);
    return task;
  }

  async function destination(channel: string, transactionId: string | null, signal?: AbortSignal) {
    if (mode === "channel") return channel;
    const day = dayKey(date, store.now());
    const key = `daily-thread:${channel}:${day}`;
    const mapped = store.mapping(key);
    if (mapped?.thread_id) return mapped.thread_id;
    const current = creatingThreads.get(key);
    if (current) return current;
    const create = (async () => {
      const anchor = await send(`daily-anchor:${channel}:${day}`, channel, { content: day }, transactionId, signal);
      store.beginEffect(key, transactionId, "discord-thread", anchor.message_id, day);
      const thread = await port.thread(channel, anchor.message_id, day, signal);
      store.recordDiscordEffect(key, thread, { channel_id: channel, message_id: anchor.message_id, thread_id: thread }, null);
      return thread;
    })().finally(() => creatingThreads.delete(key));
    creatingThreads.set(key, create);
    return create;
  }

  async function post(key: string, parent: string, body: MessageInput, transactionId: string | null, signal?: AbortSignal) {
    const effect = store.effect(key);
    return send(key, effect?.target ?? await destination(parent, transactionId, signal), body, transactionId, signal);
  }

  async function render(key: string, handoff: Handoff, limit: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const secrets = knownSecrets();
    const safe: Handoff = JSON.parse(JSON.stringify(handoff), (_key, value: unknown) =>
      typeof value === "string" ? redactBucketText(value, secrets) : value);
    if (presentHandoff) {
      const timeout = new AbortController();
      const deadline = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
      const timer = setTimeout(() => timeout.abort(), renderTimeoutMs);
      try {
        const generated = await untilAborted(deadline, async () => presentHandoff(key, safe, deadline)).catch(() => null);
        signal?.throwIfAborted();
        const clean = typeof generated === "string" && redactBucketText(generated.replace(/\0/g, "").trim(), knownSecrets());
        if (clean && clean.length <= Math.min(1800, limit)) return clean;
      } finally {
        clearTimeout(timer);
      }
    }
    return formatHandoffFallback(safe, limit);
  }

  return {
    async handoff(tx, item, signal) {
      if (store.mapping(item.handoffKey)) return;
      const workflow = config.workflows.get(tx.ref.repository.fullName);
      if (!workflow) throw new Error("handoff_workflow_unavailable");
      const content = await render(item.handoffKey, item.handoff, 1800, signal);
      await post(item.handoffKey, channelId(workflow), { content }, tx.transactionId, signal);
    },
    async notify(intent, workflow, signal) {
      const { kind, number } = intent.ref.object;
      const url = `https://github.com/${workflow.repository}/${kind === "issue" ? "issues" : "pull"}/${number}`;
      await post(`notify:${intent.requestId}`, channelId(workflow), { content: `${url}\n${intent.event.name}/${intent.event.action} · ${intent.state.state}` }, null, signal);
    },
    async approval(tx, approval, signal) {
      const key = `approval-view:${approval.approvalId}:${approval.version}`;
      if (store.effect(key)?.receipt) return;
      const messageKey = `approval-message:${approval.approvalId}`;
      const workflow = config.workflows.get(tx.ref.repository.fullName);
      if (!workflow) return;
      const result = approval.invalidated ? "\n审批依据已失效" : approval.receipt ? `\n${approvalReceipt(approval.receipt.decision).slice(0, -1)}` : "";
      const { kind, number } = tx.ref.object;
      const url = `https://github.com/${workflow.repository}/${kind === "issue" ? "issues" : "pull"}/${number}`;
      const idLine = `\n审批 ID \`${approval.approvalId}\``;
      let content = `${url}\n${approval.question}${idLine}${result}`;
      if (approval.handoff) {
        const safeQuestion = approval.question !== truncateHandoffText(approval.handoff.question ?? approval.handoff.summary, 1500)
          ? `${truncateHandoffText(redactBucketText(approval.question, knownSecrets()), 300, "…")}\n` : "";
        const prefix = `${url}\n${safeQuestion}`;
        const footer = result ? idLine + result : `${idLine}\n可点击按钮或使用 \`@bot reply ${approval.approvalId} <文本>\`。`;
        content = prefix + await render(messageKey, approval.handoff, 1900 - prefix.length - footer.length, signal) + footer;
      }
      const body = { content, components: approvalButtons(approval, approval.handoff ? (label) => redactBucketText(label, knownSecrets()) : undefined) };
      const recoverSend = !!store.effect(messageKey);
      const prior = store.mapping(messageKey) ?? await post(messageKey, channelId(workflow), body, tx.transactionId, signal);
      if (recoverSend && result) {
        const summary = summarize(content);
        beginPresentation(key, tx.transactionId, "discord-edit", prior.message_id, content, summary);
        await port.edit(prior.channel_id, prior.message_id, body, signal);
        const thread = prior.thread_id ?? (store.isDiscordThread(prior.channel_id) ? prior.channel_id : null);
        store.recordDiscordEffect(key, "presented", { ...prior, thread_id: thread }, tx.transactionId, summary);
        return;
      }
      store.events.atomic(() => {
        store.beginEffect(key, tx.transactionId, "discord-approval-view", messageKey);
        store.finishEffect(key, "presented");
      });
    },
    async blocker(tx, signal) {
      const workflow = config.workflows.get(tx.ref.repository.fullName);
      if (!workflow) return;
      await post(`blocker:${tx.transactionId}:${tx.version}`, channelId(workflow), {
        content: `事务 \`${tx.transactionId}\` 等待恢复\n${tx.waitingReason ?? ""}`,
      }, tx.transactionId, signal);
    },
  };
}

export function discordPresentationPort(client: Pick<Client, "rest" | "user">): DiscordPresentationPort {
  const rest: REST = client.rest;
  const body = (message: MessageInput) => ({ ...message, allowed_mentions: { parse: [] } });
  async function findThread(id: string, signal?: AbortSignal) {
    try {
      const channel = await rest.get(Routes.channel(id), { signal }) as { id?: string; parent_id?: string; type?: number };
      return channel.id && channel.parent_id && (channel.type === 10 || channel.type === 11) ? channel : undefined;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return;
      throw error;
    }
  }
  return {
    async send(channel, message, nonce, signal) {
      const result = await rest.post(Routes.channelMessages(channel), { body: { ...body(message), nonce, enforce_nonce: true }, signal }) as APIMessage;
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
        const found = messages.find(({ author, content }) => author.id === botId && content.endsWith(marker));
        if (found) return found.id;
        const oldest = messages.at(-1);
        if (!oldest || messages.length < 100 || Date.parse(oldest.timestamp) < since - 300_000) return;
        before = oldest.id;
      }
    },
    async thread(channel, anchor, day, signal) {
      // A message thread's ID is its source message ID. Reconcile by ID before any retry.
      const prior = await findThread(anchor, signal);
      if (prior?.id && prior.parent_id === channel) return prior.id;
      const result = await rest.post(Routes.threads(channel, anchor), { body: { name: day, auto_archive_duration: 1440 }, signal }) as { id?: string };
      if (result.id !== anchor) throw new Error("discord_thread_unknown");
      return result.id;
    },
    async edit(channel, id, message, signal) {
      await rest.patch(Routes.channelMessage(channel, id), { body: body(message), signal });
    },
  };
}

export function approvalReceipt(decision: ApprovalDecision) {
  return { approve: "已批准。", reject: "已拒绝。", choice: "已提交选择。", reply: "已提交回复。" }[decision];
}

export function approvalFailure(error: unknown) {
  const code = error instanceof DurableError ? error.message : "";
  if (code === "invalid_approver") return "你没有该审批的权限。";
  if (code === "approval_decision_conflict") return "该审批已收到不同决定。";
  if (code === "invalid_approval_choice") return "该审批没有此选项。";
  if (code === "invalid_approval_reply") return "请输入有效的回复文本。";
  if (code === "approval_not_found") return "找不到该审批。";
  if (code === "github_object_changed" || code === "approval_changed" || code === "approval_version_changed") return "该审批的依据已变更。";
  return "暂时无法处理审批。";
}
