import { ApplicationCommandType, Constants, Events, Routes, type Client, type RESTGetAPIChannelMessageResult } from "discord.js";
import { fetchReply, isBotReplyTarget, replyTargetId, sendDiscordReply, stripBotMention, type FetchMessage, type ReplyMessage, type SendReplyPart } from "./discord_reply.ts";
import type { DialogueInput } from "./dialogue_bucket.ts";

type QuestionMessage = ReplyMessage & { guildId: string | null; mentionedUsers?: readonly { id: string; bot: boolean }[] };
type QuestionChannel = { threadParentId?: string | null; sendPart: SendReplyPart };
type MentionOptions = {
  guildId: string;
  allowedReposAt(parentChannelId: string): readonly string[] | undefined;
  directChat: ReadonlySet<string>;
  isDedicatedThread(thread: string, guild: string, parent: string): boolean;
  isMappedBotMessage?(channel: string, message: string): boolean;
  shutdown: AbortSignal;
  accept(input: DialogueInput): Promise<void> | undefined;
  onError(error: unknown): void;
  onApproval?(command: NonNullable<ReturnType<typeof parseApprovalMention>>, message: QuestionMessage): Promise<string>;
  onHumanGateReply?(command: NonNullable<ReturnType<typeof parseHumanGateMention>>, message: QuestionMessage): Promise<string | void> | string | void;
};

export function parseHumanGateMention(text: string, botId: string) {
  const mention = /^<@!?(\d+)>[\t ]+/.exec(text);
  if (!mention || mention[1] !== botId) return;
  const command = text.slice(mention[0].length);
  const match = /^gate[\t ]+([a-f0-9]{64})[\t ]+([a-f0-9]{64})(?:[\t ]+([^\0]*))?(?![\s\S])/.exec(command);
  const argument = match?.[3];
  if (!match || (argument?.length ?? 0) > 1500) return;
  return { gateId: match[1], payloadHash: match[2], ...(argument?.trim() ? { argument } : {}) };
}

export function parseApprovalMention(text: string, botId: string) {
  const mention = /^<@!?(\d+)>[\t ]+/.exec(text);
  if (!mention || mention[1] !== botId) return;
  const command = text.slice(mention[0].length).trim();
  const match = /^(approve|reject|reply)[\t ]+([a-f\d]{8,64})(?:[\t ]+([^\0]{1,1000}))?$/.exec(command);
  if (!match || match[1] === "reply" && !match[3]?.trim()) return;
  return { decision: match[1] as "approve" | "reject" | "reply", approvalId: match[2], reason: match[3] };
}

export function createMentionHandler({ guildId, allowedReposAt, directChat, isDedicatedThread, isMappedBotMessage, shutdown,
  fetchMessage, accept, onApproval, onHumanGateReply }: MentionOptions & { fetchMessage: FetchMessage }) {
  return async (message: QuestionMessage, botId: string, channel: QuestionChannel) => {
    if (shutdown.aborted || message.guildId !== guildId || message.system || message.webhookId || message.author.bot || message.author.id === botId) return;
    const approval = parseApprovalMention(message.content, botId);
    if (approval) {
      if (onApproval) await sendDiscordReply(channel.sendPart, await onApproval(approval, message), shutdown);
      return;
    }
    const isThread = channel.threadParentId !== undefined;
    const parent = isThread ? channel.threadParentId : message.channelId;
    if (!parent) return;
    const allowedRepos = allowedReposAt(parent);
    if (!allowedRepos) return;
    if (onHumanGateReply) {
      const gate = parseHumanGateMention(message.content, botId);
      if (gate) {
        const result = await onHumanGateReply(gate, message);
        if (typeof result === "string" && result) await sendDiscordReply(channel.sendPart, result, shutdown);
        return;
      }
    }

    const withoutBot = stripBotMention(message.content, botId);
    const mentioned = withoutBot !== message.content;
    const text = withoutBot.trim();
    const anotherHuman = message.mentionedUsers?.some(({ id, bot }) => id !== botId && id !== message.author.id && !bot &&
      (message.content.includes("<@" + id + ">") || message.content.includes("<@!" + id + ">")));
    const plain = !anotherHuman && (isThread ? isDedicatedThread(message.channelId, guildId, parent) : directChat.has(parent) && !text.startsWith("//"));
    const reference = replyTargetId(message);
    if (!mentioned && !plain) {
      if (!reference || reference === message.id) return;
      if (!isMappedBotMessage?.(message.channelId, reference)) {
        const reply = await fetchReply(message, fetchMessage, AbortSignal.any([shutdown, AbortSignal.timeout(5_000)]), new Set([message.id]));
        if (!reply || !isBotReplyTarget(reply, botId)) return;
      }
    }
    if (!text || shutdown.aborted) return;
    await accept({ guildId, parentChannelId: parent, actualChannelId: message.channelId, messageId: message.id,
      authorId: message.author.id, text, referenceMessageId: reference ?? undefined, allowedRepos });
  };
}

export function listenForQuestions(client: Client, options: MentionOptions) {
  function findCachedMessage(channelId: string, messageId: string) {
    const channel = client.channels.cache.get(channelId);
    const cached = channel?.isTextBased() ? channel.messages.cache.get(messageId) : undefined;
    if (cached && !cached.partial) return cached;
  }
  const handle = createMentionHandler({
    ...options,
    fetchMessage: async (channelId, messageId, signal) => {
      const cached = findCachedMessage(channelId, messageId);
      if (cached) return cached;
      const message = await client.rest.get(Routes.channelMessage(channelId, messageId), { signal }) as RESTGetAPIChannelMessageResult;
      const reference = message.message_reference;
      return {
        id: message.id,
        channelId: message.channel_id,
        author: message.author,
        content: message.content,
        system: !Constants.NonSystemMessageTypes.some((type) => type === message.type),
        webhookId: message.webhook_id ?? null,
        type: message.type,
        reference: reference ? {
          channelId: reference.channel_id,
          guildId: reference.guild_id,
          messageId: reference.message_id,
          type: reference.type,
        } : null,
      };
    },
  });
  const running = new Set<Promise<void>>();
  client.on(Events.MessageCreate, (message) => {
    const botId = client.user?.id;
    const channel = message.channel;
    if (!botId || options.shutdown.aborted || !message.inGuild() || !channel.isSendable()) return;
    const { id, guildId, channelId, author, content, system, webhookId, type, reference } = message;
    const task = handle({ id, guildId, channelId, author, content, system, webhookId, type, reference,
      mentionedUsers: [...message.mentions.users.values()] }, botId, {
      threadParentId: channel.isThread() ? channel.parentId : undefined,
      sendPart: ({ failIfNotExists, ...part }, previousId) => previousId
        ? channel.send({ ...part, reply: { messageReference: previousId, failIfNotExists } })
        : message.reply({ ...part, failIfNotExists }),
    }).catch(options.onError);
    running.add(task);
    void task.then(() => running.delete(task));
  });
  return () => Promise.allSettled(running);
}

type LegacyCommand = { name: string; type: ApplicationCommandType; delete(): Promise<unknown> };

export async function removeLegacyAskCommand(
  fetchCommands: () => Promise<ReadonlyMap<string, LegacyCommand>>,
  onError: (error: unknown) => void,
) {
  try {
    const existing = await fetchCommands();
    for (const command of existing.values()) {
      if (command.name === "ask" && command.type === ApplicationCommandType.ChatInput) await command.delete();
    }
  } catch (error) {
    onError(error);
  }
}

export function messageStatePath(path: string) {
  const sqliteSuffix = ".sqlite3";
  const messagesSuffix = `.messages${sqliteSuffix}`;
  if (path === ":memory:" || path.endsWith(messagesSuffix)) return path;
  const base = path.endsWith(sqliteSuffix) ? path.slice(0, -sqliteSuffix.length) : path;
  return `${base}${messagesSuffix}`;
}
