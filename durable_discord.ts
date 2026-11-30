import { ButtonStyle, ComponentType, Routes, type APIActionRowComponent, type APIButtonComponentWithCustomId,
  type APIMessage, type Client, type REST } from "discord.js";
import type { Workflow } from "./event_router.ts";
import { stableKey } from "./event_router.ts";
import type { NativeConfig } from "./native_config.ts";
import type { DurablePresentation } from "./durable_runtime.ts";
import { DurableError, type Approval, type ApprovalDecision, type DiscordMapping, type DurableStore } from "./durable_store.ts";
import { redact } from "./web/redact.ts";

export function approvalButtons(approval: Pick<Approval, "approvalId" | "version" | "receipt" | "invalidated">) {
  const disabled = !!(approval.receipt || approval.invalidated);
  const button = (action: ApprovalDecision, label: string, style: ButtonStyle.Success | ButtonStyle.Danger): APIButtonComponentWithCustomId => ({
    type: ComponentType.Button, style, label, custom_id: `approval:${action}:${approval.approvalId}:${approval.version}`, disabled,
  });
  return [{
    type: ComponentType.ActionRow,
    components: [button("approve", "Approve", ButtonStyle.Success), button("reject", "Reject", ButtonStyle.Danger)],
  }] satisfies APIActionRowComponent<APIButtonComponentWithCustomId>[];
}

export function parseApprovalButton(id: string) {
  const match = /^approval:(approve|reject):([a-f\d]{64}):([1-9]\d{0,8})$/.exec(id);
  if (!match) return;
  return { decision: match[1] as ApprovalDecision, approvalId: match[2], version: Number(match[3]) };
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

export function createDurablePresentation(store: DurableStore, config: NativeConfig, port: DiscordPresentationPort,
  knownSecrets: () => readonly string[] | undefined = () => []): DurablePresentation {
  const { mode, timezone } = config.global.discordPresentation;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  const inFlight = new Map<string, Promise<DiscordMapping>>();
  const creatingThreads = new Map<string, Promise<string>>();
  const channelId = (workflow: Workflow) => config.instance.discord.channelIds[workflow.discordChannel];

  function summarize(content: string) {
    const secrets = knownSecrets();
    if (!secrets) return null;
    const safe = redact(content, secrets) as string;
    const normalized = safe.replace(/`/g, "").replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").trim();
    // Removing formatting and control characters can join fragments of a credential.
    return (redact(normalized, secrets) as string).slice(0, 240).replace(/[\uD800-\uDBFF]$/u, "");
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
      const first = store.beginEffect(key, transactionId, "discord-send", channel, summary);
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

  return {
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
      const result = approval.invalidated ? "\n审批依据已失效" : approval.receipt ? `\n已${approval.receipt.decision === "approve" ? "批准" : "拒绝"}` : "";
      const { kind, number } = tx.ref.object;
      const url = `https://github.com/${workflow.repository}/${kind === "issue" ? "issues" : "pull"}/${number}`;
      const content = `${url}\n${approval.question}\n审批 ID \`${approval.approvalId}\`${result}`;
      const body = { content, components: approvalButtons(approval) };
      const recoverSend = !!store.effect(messageKey);
      const prior = store.mapping(messageKey) ?? await post(messageKey, channelId(workflow), body, tx.transactionId, signal);
      if (recoverSend && result) {
        const summary = summarize(content);
        store.beginEffect(key, tx.transactionId, "discord-edit", prior.message_id, summary);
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

export function approvalFailure(error: unknown) {
  const code = error instanceof DurableError ? error.message : "";
  if (code === "invalid_approver") return "你没有该审批的权限。";
  if (code === "approval_decision_conflict") return "该审批已收到不同决定。";
  if (code === "approval_not_found") return "找不到该审批。";
  if (code === "github_object_changed" || code === "approval_changed" || code === "approval_version_changed") return "该审批的依据已变更。";
  return "暂时无法处理审批。";
}
