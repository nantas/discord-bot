import { Client, Events, MessageFlags, Routes, type APIMessage, type ButtonInteraction, type ChatInputCommandInteraction,
  type RESTPostAPIChannelMessageJSONBody } from "discord.js";
import { assertDiscordNonce, splitDiscordReply } from "./discord_reply.ts";
import { channelBindingTenant, type ControlDiscordPort, type ControlPlane } from "./control_plane.ts";
import type { PolicyProvider } from "./policy_provider.ts";
import { redactOutbound } from "./text_redact.ts";

/** Guild slash commands; each maps to `ControlPlane.command(name, "<option values>")`. */
export const slashCommands = [
  { name: "status", description: "查看控制面状态（仅运维授权人员）" },
  { name: "works", description: "列出工作（仅运维授权人员）", options: [{ type: 3, name: "scope", description: "active 或 all", required: false,
    choices: [{ name: "active", value: "active" }, { name: "all", value: "all" }] }] },
  { name: "buckets", description: "查询分桶对话历史", options: [{ type: 3, name: "query", description: "搜索词", required: false }] },
  { name: "close", description: "关闭当前频道的工作租约", options: [{ type: 3, name: "mode", description: "关闭或移交人工", required: false,
    choices: [{ name: "close", value: "close" }, { name: "handoff", value: "handoff" }] }] },
  { name: "gates", description: "列出待确认事项（仅运维授权人员）" },
  { name: "frictions", description: "列出最近的摩擦记录（仅运维授权人员）" },
  { name: "reload", description: "重载策略配置（仅运维授权人员）" },
  { name: "repos", description: "查看或管理仓库注册表（仅运维授权人员）", options: [{ type: 3, name: "args",
    description: "list | add <id> <path> | update <id> <path> | enable <id> | disable <id> | remove <id>", required: false }] },
];
export const deployCommand = { name: "deploy", description: "预检并受控更新本机 discord-bot 服务（仅运维授权人员）" };

export interface DeployInteractions {
  slash(interaction: ChatInputCommandInteraction): Promise<void>;
  button(interaction: ButtonInteraction): Promise<unknown>;
}

/** Sends already-redacted text for the control plane. Long text is split; buttons and the reply reference ride the first part. */
export function createDiscordPort(client: Pick<Client, "rest">, shutdown: AbortController): ControlDiscordPort {
  return {
    async send(channelId, content, options = {}) {
      if (options.nonce) assertDiscordNonce(options.nonce);
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(30_000)]);
      const parts = splitDiscordReply(content);
      let first = "";
      let previous: string | undefined;
      for (const [index, part] of parts.entries()) {
        const body: RESTPostAPIChannelMessageJSONBody = { content: part, allowed_mentions: { parse: [], replied_user: false } };
        const reference = previous ?? (index === 0 ? options.replyTo : undefined);
        if (reference) body.message_reference = { message_id: reference, fail_if_not_exists: false };
        if (index === 0 && options.nonce) { body.nonce = options.nonce; body.enforce_nonce = true; }
        if (index === 0 && options.buttons?.length) {
          body.components = [{ type: 1, components: options.buttons.map(button => ({ type: 2, style: 1, label: button.label, custom_id: button.customId })) }];
        }
        const message = await client.rest.post(Routes.channelMessages(channelId), { body, signal }) as APIMessage;
        if (typeof message.id !== "string") throw new Error("discord_message_unknown");
        first ||= message.id;
        previous = message.id;
      }
      return first;
    },
  };
}

const changedBindingNotice = "频道绑定或操作权限已变更。";

async function replyText(interaction: ChatInputCommandInteraction, text: string, stillCurrent: () => boolean) {
  if (!text || !stillCurrent()) {
    if (interaction.deferred) await interaction.editReply({ content: changedBindingNotice });
    else await interaction.reply({ content: changedBindingNotice, flags: MessageFlags.Ephemeral });
    return;
  }
  const [head, ...rest] = splitDiscordReply(text);
  if (interaction.deferred) await interaction.editReply({ content: head ?? "" });
  else await interaction.reply({ content: head ?? "" });
  for (const part of rest) {
    if (!stillCurrent()) break;
    await interaction.followUp({ content: part });
  }
}

/** Routes Discord input using the live binding and admission policy. */
export function listenDiscord(client: Pick<Client, "on" | "user">, deps: { guildId: string; shutdown: AbortController;
  controlPlane: Pick<ControlPlane, "handleMessage" | "command" | "onButton">;
  policy: Pick<PolicyProvider, "resolveChannelBinding" | "isAuthorizedInChannel">;
  deploy?: DeployInteractions; onError: (error: unknown) => void }): () => Promise<unknown> {
  const running = new Set<Promise<void>>();
  const track = (task: Promise<unknown>) => {
    const tracked = task.then(() => undefined, deps.onError).finally(() => { running.delete(tracked); });
    running.add(tracked);
  };
  const names = new Set(slashCommands.map(command => command.name));
  client.on(Events.MessageCreate, message => {
    if (deps.shutdown.signal.aborted || !message.inGuild() || message.guildId !== deps.guildId || message.author.bot) return;
    const { channelId } = message;
    const userId = message.author.id;
    const binding = deps.policy.resolveChannelBinding(channelId);
    if (!binding) return;
    const botId = client.user?.id;
    const content = message.content.trim();
    const prefix = /^<@!?(\d+)>/.exec(content);
    const prefixed = !!botId && prefix?.[1] === botId;
    const text = prefixed ? content.slice(prefix![0].length).trimStart() : content;
    if (!text) return;
    const addressed = prefixed || (!!botId && message.mentions.users.has(botId));
    const command = /^[/!][a-z_]+(?:[ \t\n]|$)/.test(text);
    if (!addressed && !command && (binding.triggerMode !== "all_authorized" || !deps.policy.isAuthorizedInChannel(userId, channelId))) return;
    track(deps.controlPlane.handleMessage({ channelId, userId, messageId: message.id, text, bot: false }));
  });
  client.on(Events.InteractionCreate, interaction => {
    if (deps.shutdown.signal.aborted || !interaction.inGuild() || interaction.guildId !== deps.guildId || !interaction.channelId) return;
    const channelId = interaction.channelId;
    const tenant = channelBindingTenant(deps.policy.resolveChannelBinding(channelId));
    if (tenant === undefined) return;
    const userId = interaction.user.id;
    const authorized = deps.policy.isAuthorizedInChannel(userId, channelId);
    const stillCurrent = () => channelBindingTenant(deps.policy.resolveChannelBinding(channelId)) === tenant
      && (!authorized || deps.policy.isAuthorizedInChannel(userId, channelId));
    const failed = () => deps.onError(new Error("discord_interaction_failed"));
    if (interaction.isChatInputCommand() && interaction.commandName === deployCommand.name) {
      track((deps.deploy ? deps.deploy.slash(interaction) : interaction.reply({ content: redactOutbound("此实例未启用部署命令。"), flags: MessageFlags.Ephemeral })).catch(failed));
    } else if (interaction.isChatInputCommand() && names.has(interaction.commandName)) {
      const args = interaction.options.data.flatMap(option => option.value === undefined ? [] : [String(option.value)]).join(" ");
      const canReply = interaction.commandName === "reload" ? () => true : stillCurrent;
      track(deps.controlPlane.command(interaction.commandName, args, { channelId, userId })
        .then(answer => replyText(interaction, answer, canReply)).catch(failed));
    } else if (interaction.isButton() && interaction.customId.startsWith("cpg:")) {
      track(deps.controlPlane.onButton({ customId: interaction.customId, userId, channelId })
        .then(answer => {
          if (!stillCurrent()) return interaction.reply({ content: changedBindingNotice, flags: MessageFlags.Ephemeral });
          return answer ? interaction.reply({ content: answer, flags: MessageFlags.Ephemeral }) : undefined;
        }).catch(failed));
    } else if (interaction.isButton() && deps.deploy && (interaction.customId.startsWith("self-deploy:") || interaction.customId.startsWith("hg:"))) {
      track(deps.deploy.button(interaction).catch(failed));
    }
  });
  return () => Promise.allSettled(running);
}

/** Replaces the guild's command list; `/deploy` is offered only when the instance enables self-deploy. */
export async function registerCommands(client: Pick<Client, "guilds">, guildId: string, withDeploy: boolean): Promise<void> {
  const commands = await (await client.guilds.fetch(guildId)).commands;
  await commands.set([...slashCommands, ...(withDeploy ? [deployCommand] : [])] as never);
}
