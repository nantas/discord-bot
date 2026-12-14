import { ApplicationCommandOptionType as Option, ChannelType, Client, Events, MessageFlags, Routes, type APIMessage, type ButtonInteraction, type ChatInputCommandInteraction,
  type ModalSubmitInteraction, type StringSelectMenuInteraction, type RESTPostAPIChannelMessageJSONBody } from "discord.js";
import { assertValidModal, assertValidV2Message, decodeCustomId, interactionV2Options, type InteractionPlan, type OutboundDiscordMessage } from "./discord_cards.ts";
import { discordPresentationPort } from "./human_gate.ts";
import { assertDiscordNonce, splitDiscordReply } from "./discord_reply.ts";
import { channelBindingTenant, type ControlDiscordPort, type ControlPlane, type ReloadNotice } from "./control_plane.ts";
import type { BasicWorkflowFields, RoutingFields } from "./config_admin.ts";
import type { PolicyProvider } from "./policy_provider.ts";

const sub = (name: string, description: string, options: object[] = []) => ({ type: Option.Subcommand, name, description, options });
const textOption = (name: string, description: string, required = false, autocomplete = false) => ({ type: Option.String, name, description, required, autocomplete });
const choice = (name: string, description: string, values: string[], required = false) => ({ type: Option.String, name, description, required,
  choices: values.map(value => ({ name: value, value })) });
const channel = { type: Option.Channel, name: "channel", description: "目标文字频道", channel_types: [ChannelType.GuildText], required: true };
const trigger = choice("trigger_mode", "触发方式", ["all_authorized", "mention_only"]);
const cutoff = { type: Option.Integer, name: "cutoff_hour", description: "本地切桶小时", min_value: 0, max_value: 23 };
const cross = { type: Option.Boolean, name: "cross_repo_read", description: "允许跨仓只读" };
const repo = textOption("repo", "仓库名称或注册表 ID", true, true);
const id = textOption("id", "注册表 ID", true, true);
const group = textOption("approver_group", "审批组", false, true);
const app = textOption("github_app", "已登记的 GitHub App", false, true);
const branch = textOption("base_branch", "基准分支");
const route = choice("default_route", "默认事件路由", ["notice", "agent"]);
export const slashCommands = [
  { name: "channel", description: "查看或管理频道绑定", options: [
    sub("list", "查看生效的频道绑定"),
    sub("bind-repo", "绑定仓库主频道或话题频道", [channel, repo, choice("role", "频道角色", ["primary", "topic"]), group, trigger, cutoff, cross]),
    sub("bind-ops", "绑定全局只读运维频道", [channel, textOption("operator_group", "运维组", true, true), trigger, cutoff]),
    sub("update", "更新频道选项", [channel, group, trigger, cutoff, cross]), sub("unbind", "解除频道绑定", [channel]),
  ] },
  { name: "workflow", description: "查看或管理仓库工作流", options: [
    sub("show", "查看工作流与关联频道", [{ ...repo, required: false }]),
    sub("create", "为已登记仓库创建工作流", [repo, group, branch, app, route]),
    sub("edit", "编辑实例工作流", [{ ...repo, required: false }, branch, group, app, route, textOption("issue_stage_field", "Issue 阶段字段")]),
    sub("delete", "删除实例工作流并保留频道", [repo]),
  ] },
  { name: "repo", description: "查看仓库或管理注册表", options: [
    sub("list", "查看仓库、频道与工作流", [choice("scope", "范围", ["all", "workflow", "bound", "registry"])]),
    sub("toggle", "启停注册表发现", [id, { type: Option.Boolean, name: "enabled", description: "启用发现", required: true }]),
    sub("remove", "移除注册表条目", [id]),
  ] },
  { name: "status", description: "查看控制面状态（仅运维授权人员）" },
  { name: "works", description: "列出工作（仅运维授权人员）", options: [{ type: 3, name: "scope", description: "active 或 all", required: false,
    choices: [{ name: "active", value: "active" }, { name: "all", value: "all" }] }] },
  { name: "buckets", description: "查询分桶对话历史", options: [{ type: 3, name: "query", description: "搜索词", required: false }] },
  { name: "close", description: "关闭当前频道的工作租约", options: [{ type: 3, name: "mode", description: "关闭或移交人工", required: false,
    choices: [{ name: "close", value: "close" }, { name: "handoff", value: "handoff" }] },
    textOption("work_id", "要处理的工作 ID，频道有多个未结租约时必填")] },
  { name: "gates", description: "列出待确认事项（仅运维授权人员）" },
  { name: "frictions", description: "列出最近的摩擦记录（仅运维授权人员）" },
  { name: "reload", description: "重载策略配置（仅运维授权人员）" },
  { name: "repos", description: "查看或管理仓库注册表（仅运维授权人员）", options: [{ type: 3, name: "args",
    description: "list | add <id> <path> | update <id> <path> | enable <id> | disable <id> | remove <id>", required: false }] },
];
export const deployCommand = { name: "deploy", description: "预检并受控更新本机 discord-bot 服务（仅运维授权人员）" };

export interface DeployInteractions {
  slash(interaction: ChatInputCommandInteraction, stillCurrent: () => boolean): Promise<void>;
  button(interaction: ButtonInteraction, stillCurrent: () => boolean): Promise<unknown>;
}

const allowed_mentions = { parse: [] as never[], replied_user: false };
const allowedMentions = { parse: [] as never[], repliedUser: false };
function restPayload(message: OutboundDiscordMessage) {
  if (message.kind === "text") return { body: { content: message.content, allowed_mentions } };
  assertValidV2Message(message);
  return { body: { flags: message.flags, components: [...message.components], allowed_mentions },
    ...(message.files?.length && { files: [...message.files] }) };
}

/** Single REST boundary for cards and already-redacted conversational replies. */
export function createDiscordPort(client: Pick<Client, "rest" | "user">, shutdown: AbortController,
  opsChannel: () => string | undefined = () => undefined): ControlDiscordPort {
  const deadline = (signal?: AbortSignal) => AbortSignal.any([shutdown.signal, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
  return {
    get opsChannelId() { return opsChannel(); },
    async startThread(channelId, messageId, name) {
      const thread = await client.rest.post(Routes.threads(channelId, messageId), {
        body: { name, auto_archive_duration: 4320 }, signal: deadline(),
      }) as { id?: string };
      if (!thread?.id) throw new Error("discord_thread_unknown");
      return { threadId: thread.id };
    },
    async send(channelId, message, options = {}) {
      if (options.nonce !== undefined) assertDiscordNonce(options.nonce);
      const signal = deadline();
      const parts = message.kind === "text" ? splitDiscordReply(message.content).map(content => ({ kind: "text", content } as const)) : [message];
      let first = "";
      let previous: string | undefined;
      for (const [index, part] of parts.entries()) {
        const payload = restPayload(part);
        const body: RESTPostAPIChannelMessageJSONBody = payload.body;
        const reference = previous ?? options.replyTo;
        if (reference) body.message_reference = { message_id: reference, fail_if_not_exists: false };
        if (index === 0 && options.nonce) { body.nonce = options.nonce; body.enforce_nonce = true; }
        const sent = await client.rest.post(Routes.channelMessages(channelId), { ...payload, body, signal }) as APIMessage;
        if (typeof sent.id !== "string") throw new Error("discord_message_unknown");
        first ||= sent.id;
        previous = sent.id;
      }
      return first;
    },
    async edit(channelId, messageId, message) {
      const path = Routes.channelMessage(channelId, messageId);
      const signal = deadline();
      const payload = restPayload(message);
      try {
        // Explicitly replace old attachments on each revision, including when the new card has none.
        const body = message.kind === "v2" ? { ...payload.body,
          attachments: message.files?.map(({ name }, index) => ({ id: String(index), filename: name })) ?? [] } : payload.body;
        await client.rest.patch(path, { ...payload, body, signal });
      } catch (error) {
        // Only downgrade an invalid-form edit after verifying this is a pre-rollout message.
        if (message.kind !== "v2" || (error as { code?: number })?.code !== 50035) throw error;
        const original = await client.rest.get(path, { signal }) as APIMessage;
        if ((original.flags ?? 0) & MessageFlags.IsComponentsV2 || !original.content) throw error;
        const content = splitDiscordReply(message.previewText ?? original.content)[0];
        await client.rest.patch(path, { body: { content, components: [], allowed_mentions }, signal });
      }
    },
    findByMarker: (channel, marker, sinceMs, signal) => discordPresentationPort(client).find(channel, marker, sinceMs, deadline(signal)),
  };
}

const changedBindingNotice = "频道绑定或操作权限已变更。";
export type ControlInteraction = { userId: string; channelId: string; parentChannelId?: string; stillCurrent: () => boolean } & (
  | { kind: "slash"; name: string; args: string }
  | { kind: "slash_subcommand"; name: "channel" | "repo" | "workflow"; subcommand: string; options: Record<string, string | number | boolean> }
  | { kind: "basic_submit"; customId: string; fields: BasicWorkflowFields }
  | { kind: "config_submit"; customId: string; fields: RoutingFields }
  | { kind: "button"; customId: string; messageId: string; sourceEphemeral?: boolean }
  | { kind: "select"; customId: string; messageId: string; values: readonly string[] }
  | { kind: "submit"; customId: string; messageId?: string; values: readonly string[]; note: string });
export type ConfigAutocomplete = { kind: "autocomplete"; name: "channel" | "repo" | "workflow"; subcommand: string; focusedName: string; focusedValue: string;
  channelId: string; userId: string; stillCurrent: () => boolean };
type DiscordInteraction = ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;

async function executePlan(interaction: DiscordInteraction, plan: InteractionPlan, stillCurrent: () => boolean, shutdown: AbortSignal,
  reloadNotice?: ReloadNotice) {
  const stale = { content: changedBindingNotice, allowedMentions };
  if (!stillCurrent()) { await interaction.reply({ ...stale, flags: MessageFlags.Ephemeral }); return; }
  if (plan.mode === "modal") {
    if (interaction.isModalSubmit() || interaction.deferred || interaction.replied) throw new Error("discord_modal_unavailable");
    assertValidModal(plan.modal);
    await interaction.showModal(plan.modal);
    return;
  }
  if (plan.mode === "defer_update") {
    if (interaction.isChatInputCommand()) throw new Error("discord_update_unavailable");
    await interaction.deferUpdate();
  } else if (!interaction.deferred) {
    await interaction.deferReply(plan.ephemeral ? { flags: MessageFlags.Ephemeral } : {});
  }
  const result = stillCurrent() ? await plan.run() : undefined;
  const replacement = result && !shutdown.aborted ? reloadNotice?.() : undefined;
  // A successful config confirmation may intentionally rebind its own channel.
  const confirmed = interaction.isButton() && interaction.customId.startsWith("cfg:confirm:") && result?.action === "update";
  if (!result || shutdown.aborted || replacement !== undefined || (!confirmed && !stillCurrent())) {
    stale.content = replacement ?? changedBindingNotice;
    if (plan.mode === "defer_update") await interaction.followUp({ ...stale, flags: MessageFlags.Ephemeral });
    else await interaction.editReply(stale);
    return;
  }
  if (result.action === "noop") {
    if (plan.mode === "defer_reply") await interaction.deleteReply();
    return;
  }
  const { message } = result;
  const [first, ...rest] = message.kind === "text" ? splitDiscordReply(message.content) : [];
  const payload = message.kind === "v2" ? interactionV2Options(message) : { content: first || changedBindingNotice, allowedMentions };
  const privateFollowUp = plan.mode === "defer_reply" && !plan.ephemeral && result.action === "reply" && result.ephemeral;
  const textOnV2 = plan.mode === "defer_update" && result.action === "update" && message.kind === "text"
    && "message" in interaction && interaction.message?.flags?.has(MessageFlags.IsComponentsV2);
  const ephemeral = textOnV2 || (plan.mode === "defer_reply" && plan.ephemeral) || (result.action === "reply" && result.ephemeral);
  if (privateFollowUp) {
    // Discord fixes visibility at defer time. Complete the public reply before sending private data.
    await interaction.editReply({ content: "结果仅对你可见。", allowedMentions });
    if (!stillCurrent()) return;
  }
  if (textOnV2 || privateFollowUp || (plan.mode === "defer_update" && result.action === "reply")) {
    await interaction.followUp({ ...payload, flags: ("flags" in payload ? payload.flags : 0) | (ephemeral ? MessageFlags.Ephemeral : 0) });
  } else if (plan.mode === "defer_update" && result.action === "update" && message.kind === "v2" && "message" in interaction) {
    // A legacy card has content that Discord won't accept alongside V2 components.
    const legacy = () => !interaction.message?.flags?.has(MessageFlags.IsComponentsV2);
    const clearLegacy = () => interaction.editReply({ content: splitDiscordReply(message.previewText || "操作已完成。")[0], components: [], allowedMentions });
    if (legacy()) await clearLegacy();
    else {
      try { await interaction.editReply(payload); }
      catch (error) {
        if ((error as { code?: number })?.code !== 50035 || !legacy() || !stillCurrent()) throw error;
        await clearLegacy();
      }
    }
  } else await interaction.editReply(payload);
  for (const content of rest) {
    if (!stillCurrent()) break;
    await interaction.followUp({ content, allowedMentions, ...(ephemeral && { flags: MessageFlags.Ephemeral }) });
  }
}

/** Routes Discord input using the live binding and admission policy. */
export function listenDiscord(client: Pick<Client, "on" | "user">, deps: { guildId: string; shutdown: AbortController;
  controlPlane: Pick<ControlPlane, "handleMessage" | "command" | "onButton" | "resolveEffectiveBinding"> & { planInteraction?(input: ControlInteraction): InteractionPlan | undefined;
    autocomplete?(input: ConfigAutocomplete): { name: string; value: string }[] };
  policy: Pick<PolicyProvider, "isAuthorizedForBinding">;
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
    const parentChannelId = message.channel?.isThread() ? message.channel.parentId ?? undefined : undefined;
    const binding = deps.controlPlane.resolveEffectiveBinding(channelId, parentChannelId);
    if (!binding) return;
    const botId = client.user?.id;
    const content = message.content.trim();
    const prefix = /^<@!?(\d+)>/.exec(content);
    const prefixed = !!botId && prefix?.[1] === botId;
    const text = prefixed ? content.slice(prefix![0].length).trimStart() : content;
    if (!text) return;
    const addressed = prefixed || (!!botId && message.mentions.users.has(botId));
    const command = /^[/!][a-z_]+(?:[ \t\n]|$)/.test(text);
    if (!addressed && !command && (binding.triggerMode !== "all_authorized" || !deps.policy.isAuthorizedForBinding(userId, binding))) return;
    track(deps.controlPlane.handleMessage({ channelId, parentChannelId, userId, messageId: message.id, text, bot: false }));
  });
  client.on(Events.InteractionCreate, interaction => {
    if (deps.shutdown.signal.aborted || !interaction.inGuild() || interaction.guildId !== deps.guildId || !interaction.channelId) return;
    const channelId = interaction.channelId;
    const parentChannelId = interaction.channel?.isThread() ? interaction.channel.parentId ?? undefined : undefined;
    const binding = () => deps.controlPlane.resolveEffectiveBinding(channelId, parentChannelId);
    const tenant = channelBindingTenant(binding());
    if (tenant === undefined) return;
    const userId = interaction.user.id;
    const sameTenant = () => !deps.shutdown.signal.aborted && channelBindingTenant(binding()) === tenant;
    const stillCurrent = () => sameTenant() && deps.policy.isAuthorizedForBinding(userId, binding());
    const failed = () => deps.onError(new Error("discord_interaction_failed"));
    const route = async () => {
      if (interaction.isAutocomplete?.()) {
        const name = interaction.commandName;
        if (interaction.user.bot || !stillCurrent() || (name !== "repo" && name !== "channel" && name !== "workflow")) return;
        const focused = interaction.options.getFocused(true);
        const choices = deps.controlPlane.autocomplete?.({ kind: "autocomplete", name, subcommand: interaction.options.getSubcommand(),
          focusedName: focused.name, focusedValue: String(focused.value), channelId, userId, stillCurrent });
        if (choices && stillCurrent()) await interaction.respond(choices.slice(0, 25));
        return;
      }
      if (!interaction.isChatInputCommand() && !interaction.isButton() && !interaction.isStringSelectMenu() && !interaction.isModalSubmit()) return;
      const deny = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions });
      if (interaction.user.bot || !sameTenant()) return deny("该账号无权使用控制面。");
      // Deployment has its own live operator group and channel allowlist.
      if (interaction.isChatInputCommand() && interaction.commandName === deployCommand.name) {
        return deps.deploy ? deps.deploy.slash(interaction, sameTenant) : deny("此实例未启用部署命令。");
      }
      if (interaction.isButton() && /^(self-deploy|hg):/.test(interaction.customId)) return deps.deploy?.button(interaction, sameTenant);
      if (!stillCurrent()) return deny("该账号无权使用控制面。");
      const actor = { channelId, parentChannelId, userId, stillCurrent };
      let input: ControlInteraction;
      if (interaction.isChatInputCommand()) {
        if (!names.has(interaction.commandName)) return;
        const name = interaction.commandName;
        if (name === "channel" || name === "repo" || name === "workflow") {
          const subcommand = interaction.options.data[0];
          if (subcommand?.type !== Option.Subcommand) return deny("请选择子命令。");
          const options: Record<string, string | number | boolean> = Object.create(null);
          for (const option of subcommand.options ?? []) {
            if (option.type === Option.Channel && option.channel?.type !== ChannelType.GuildText) return deny("请选择文字频道。");
            if (option.value !== undefined) options[option.name] = option.value;
          }
          input = { ...actor, kind: "slash_subcommand", name, subcommand: subcommand.name, options };
        } else if (name === "close") {
          // Keep the option names distinct: a work ID may itself be "close" or "handoff".
          const mode = interaction.options.data.find(option => option.name === "mode")?.value ?? "close";
          const workId = interaction.options.data.find(option => option.name === "work_id");
          const args = workId ? `${mode} work_id:${workId.value ?? ""}` : String(mode);
          input = { ...actor, kind: "slash", name, args };
        } else {
          const args = interaction.options.data.flatMap(option => option.value === undefined ? [] : [String(option.value)]).join(" ");
          input = { ...actor, kind: "slash", name, args };
        }
      } else {
        const customId = interaction.customId;
        if (!/^(cpg|cpw|cpv|cpr|cpt|cfg):/.test(customId)) return;
        const action = decodeCustomId(customId);
        if (!action) return deny("此操作无效，请重新查询。");
        if (interaction.isModalSubmit?.() && action.kind === "config" && action.op === "basic_submit") {
          const value = (id: string) => interaction.fields.getTextInputValue(id);
          input = { ...actor, kind: "basic_submit", customId, fields: { baseBranch: value("base_branch"), approverGroup: value("approver_group"),
            githubApp: value("github_app"), stageReconcileSeconds: value("stage_reconcile_seconds") } };
        } else if (interaction.isModalSubmit?.() && action.kind === "config" && action.op === "submit") {
          const value = (id: string) => interaction.fields.getTextInputValue(id);
          input = { ...actor, kind: "config_submit", customId, fields: { defaultRoute: value("default_route"), issue: value("issue_routing"),
            pullRequest: value("pr_routing"), stageField: value("stage_field") } };
        } else if (interaction.isButton() && action.kind !== "submit" && !(action.kind === "config" && (action.op === "submit" || action.op === "basic_submit"))) {
          input = { ...actor, kind: "button", customId, messageId: interaction.message.id,
            sourceEphemeral: interaction.message.flags?.has(MessageFlags.Ephemeral) };
        } else if (interaction.isStringSelectMenu() && action.kind === "view") {
          input = { ...actor, kind: "select", customId, messageId: interaction.message.id, values: interaction.values };
        } else if (interaction.isModalSubmit() && action.kind === "submit") {
          input = { ...actor, kind: "submit", customId, messageId: interaction.message?.id,
            values: interaction.fields.getStringSelectValues("choice"), note: interaction.fields.getTextInputValue("note") };
        } else return deny("此操作无效，请重新查询。");
      }
      const plan = deps.controlPlane.planInteraction?.(input);
      if (plan) return executePlan(interaction, plan, stillCurrent, deps.shutdown.signal);
      if (input.kind !== "slash" && input.kind !== "button") return deny("此操作已失效，请重新查询。");
      let reloadNotice: ReloadNotice | undefined;
      return executePlan(interaction, { mode: "defer_reply", ephemeral: input.kind === "button", run: async () => {
        const content = input.kind === "slash" ? await deps.controlPlane.command(input.name, input.args, actor, check => { reloadNotice = check; })
          : await deps.controlPlane.onButton(input);
        return { action: "reply", message: { kind: "text", content: content ?? "此操作已失效，请重新查询。" } };
      } }, stillCurrent, deps.shutdown.signal, () => reloadNotice?.());
    };
    track(route().catch(failed));
  });
  return () => Promise.allSettled(running);
}

/** Replaces the guild's command list; `/deploy` is offered only when the instance enables self-deploy. */
export async function registerCommands(client: Pick<Client, "guilds">, guildId: string, withDeploy: boolean): Promise<void> {
  const commands = await (await client.guilds.fetch(guildId)).commands;
  await commands.set([...slashCommands, ...(withDeploy ? [deployCommand] : [])] as never);
}
