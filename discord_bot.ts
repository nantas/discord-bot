import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, Events, GatewayIntentBits, type SendableChannels } from "discord.js";
import { configureBotModels } from "./bot_models.ts";
import { logReady } from "./bot_ready.ts";
import { readBotSettings, readNativeBotSettings } from "./bot_settings.ts";
import { exitAfterCleanup } from "./bot_shutdown.ts";
import { listenForQuestions, messageStatePath, removeLegacyAskCommand } from "./discord_mention.ts";
import { createAnnouncementPublisher } from "./discord_publish.ts";
import type { EventBus } from "./event_bus.ts";
import { openDurableCallbacks } from "./durable_callbacks.ts";
import { approvalFailure, approvalReceipt, createDurablePresentation, discordPresentationPort, handleApprovalButtonInteraction, handleNoticeDetailInteraction, handleApprovalModalButton, handleApprovalModalSubmit, handleInboxCommandInteraction } from "./durable_discord.ts";
import { openHcRunner } from "./durable_runner.ts";
import { DurableRuntime } from "./durable_runtime.ts";
import { DurableStore } from "./durable_store.ts";
import type { openNativeState } from "./native_config.ts";
import { discordText, fetchProjectActivity, openProjectAgent } from "./project_agent.ts";
import { projectChannels, type ProjectChannel } from "./project_channels.ts";
import { openProjectFeed } from "./project_feed.ts";
import { runProjectPoll } from "./project_poll.ts";
import { loadProjectPrompts } from "./project_prompts.ts";
import type { startWebConsole } from "./web/server.ts";
import { renderWebConsolePage } from "./web/ui.ts";

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "Unknown error";
}

function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`请设置 ${name}`);
  return value;
}

const native = process.argv[2] === "--instance";
const shutdown = new AbortController();
let state: ReturnType<typeof openNativeState> | undefined;
let eventBus: EventBus | undefined;
let eventTask: Promise<void> | undefined;
let durableTask: Promise<void> | undefined;
let callbacks: Awaited<ReturnType<typeof openDurableCallbacks>> | undefined;
let webConsole: Awaited<ReturnType<typeof startWebConsole>> | undefined;
let agent: Awaited<ReturnType<typeof openProjectAgent>> | undefined;
let client: Client | undefined;
let finishQuestions: (() => Promise<unknown>) | undefined;
let questionsDone: Promise<unknown> | undefined;
let pollTask: Promise<void> | undefined;
let starting = true;
let stopping = false;

function stop() {
  if (!shutdown.signal.aborted) shutdown.abort();
  if (starting || stopping) return;
  stopping = true;
  void exitAfterCleanup(async () => {
    try {
      const [viewer, runtime] = await Promise.allSettled([
        webConsole?.close(),
        (async () => {
          if (finishQuestions) questionsDone = Promise.race([finishQuestions(), sleep(5_000, undefined, { ref: false })]);
          await questionsDone;
          await Promise.allSettled([pollTask, eventTask, durableTask, callbacks?.close()]);
        })(),
      ]);
      if (viewer.status === "rejected") throw viewer.reason;
      if (runtime.status === "rejected") throw runtime.reason;
    } finally {
      try {
        await agent?.close();
      } finally {
        try {
          await client?.destroy();
        } finally {
          try {
            eventBus?.close();
          } finally {
            state?.close();
          }
        }
      }
    }
  });
}

function handleSignal() {
  if (!shutdown.signal.aborted) stop();
}

function reportStartupError(error: unknown) {
  console.error(error instanceof Error && error.constructor === Error ? error.message : `Discord Bot 启动失败 (${native ? "运行时错误" : errorName(error)})`);
  process.exitCode = 1;
}

async function main() {
  const instancePath = process.argv[3];
  if (native && (!instancePath || process.argv.length !== 4)) throw new Error("用法：node discord_bot.ts --instance <私有实例配置>");
  const nativeSettings = native ? await readNativeBotSettings(instancePath) : undefined;
  const settings = nativeSettings ?? readBotSettings(process.argv[2]);
  const { env } = settings;
  const githubFetcher = nativeSettings
    ? await (await import("./native_github.ts")).openNativeGitHub(nativeSettings.config, shutdown.signal) : undefined;
  shutdown.signal.throwIfAborted();
  if (nativeSettings) {
    const nativeState = (await import("./native_config.ts")).openNativeState(nativeSettings.config.instance.stateDir);
    state = nativeState;
    env.STATE_PATH = join(nativeState.directory, "github-discord.sqlite3");
    env.DISCORD_ASK_STATE_PATH = join(nativeState.directory, "discord-ask.sqlite3");
  }
  const token = required(env, "DISCORD_BOT_TOKEN");
  const guildId = required(env, "DISCORD_GUILD_ID");
  if (!/^\d{17,20}$/.test(guildId)) throw new Error("DISCORD_GUILD_ID 必须是 Discord ID");
  const { subscriptions, askChannels } = projectChannels(env, settings.channelRepos, settings.askChannels);
  const announcementMaxAgeMinutes = env.ANNOUNCEMENT_MAX_AGE_MINUTES ? Number(env.ANNOUNCEMENT_MAX_AGE_MINUTES) : undefined;
  if (announcementMaxAgeMinutes !== undefined && (!Number.isSafeInteger(announcementMaxAgeMinutes) || announcementMaxAgeMinutes < 1)) {
    throw new Error("ANNOUNCEMENT_MAX_AGE_MINUTES 必须是正整数");
  }
  const githubToken = env.GITHUB_TOKEN?.trim();
  const prompts = loadProjectPrompts(console.log);
  const { models, modelRefs } = await configureBotModels(env, fetch, subscriptions.size > 0).catch((error: unknown) => {
    throw native ? new Error("无法初始化 Magpie 模型") : error;
  });
  shutdown.signal.throwIfAborted();
  if (!native) {
    const askModel = `模型 ${modelRefs.ask.provider} 问答=${modelRefs.ask.modelId}`;
    console.log(subscriptions.size ? `${askModel} 即时播报=${modelRefs.announce.modelId} 定时汇总=${modelRefs.digest.modelId}` : askModel);
  }
  const statePath = messageStatePath(env.DISCORD_ASK_STATE_PATH || "discord-ask.sqlite3");
  const projectAgent = agent = await openProjectAgent({ models, modelRefs, prompts, statePath, github: { token: githubToken, fetcher: githubFetcher } })
    .catch((error: unknown) => { throw native ? new Error("无法打开 Pi Durable SQLite 状态") : error; });
  shutdown.signal.throwIfAborted();
  console.log(native ? "已打开 Pi Durable SQLite 状态" : `Pi Durable SQLite 路径为 ${statePath}`);
  const discord = client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [] },
  });
  let durable: DurableRuntime | undefined;
  if (nativeSettings && state && githubFetcher) {
    const { config } = nativeSettings;
    const { createPreviewSecretCache, resolveSecretRefAsync } = await import("./native_config.ts");
    const runtimeSecrets = [token, env.MAGPIE_API_KEY?.trim(), githubToken];
    const { relaySecret, viewerSecret, operatorSecret, resolveOperatorCredential, presentationSecrets } =
      createPreviewSecretCache(config.instance, runtimeSecrets);
    const observedRelaySecrets = new Set<string>();
    const controlPlaneSecrets = () => {
      const secrets = presentationSecrets();
      return secrets && [...secrets, ...observedRelaySecrets];
    };
    const [{ openNativeEventBus }, { createGitHubObjectReader, createGitHubReviewReader, createGitHubApprovalReviewsReader, createGitHubApprovalLifecycleReader, createGitHubRelatedPullRequestReader, createPublishedReviewReader, createReviewPublicationReconciler }] = await Promise.all([import("./event_bus.ts"), import("./event_github.ts")]);
    const readObject = createGitHubObjectReader(githubFetcher, undefined, true);
    const reported = new Map<string, string>();
    eventBus = openNativeEventBus(config, state, {
      readObject,
      bucketSecrets: controlPlaneSecrets,
      onObjectEvent: (...args) => durable!.queueGitHubEvent(...args),
      dispatch: (...args) => durable!.dispatch(...args),
      sendDelivery: (...args) => durable!.deliver(...args),
      onPending(operation, id) {
        if (reported.get(operation) === id) return;
        reported.set(operation, id);
        console.error(`事件总线待处理 (${operation})` + (operation === "relay" ? ` ${id}` : ""));
      },
    }, relaySecret);
    const { leaseSeconds, maxConcurrentTransactions, dispatchTimeoutSeconds } = config.global.transaction;
    const store = new DurableStore(eventBus.store, { leaseMs: leaseSeconds * 1000, maxConcurrent: maxConcurrentTransactions });
    // openNativeState holds the process lock, so a successor can adopt the same lease owner.
    const runtime = durable = new DurableRuntime({ bus: eventBus, store, config, readObject, owner: `native:${config.instance.relay.consumerId}`,
      readReview: createGitHubReviewReader(githubFetcher), readApprovalReviews: createGitHubApprovalReviewsReader(githubFetcher),
      readLifecycle: createGitHubApprovalLifecycleReader(githubFetcher),
      readRelated: createGitHubRelatedPullRequestReader(githubFetcher),
      readPublishedReview: createPublishedReviewReader(githubFetcher, githubFetcher.isReviewAuthor),
      reconcileReviewPublication: createReviewPublicationReconciler(githubFetcher, githubFetcher.isReviewAuthor),
      presentation: createDurablePresentation(store, config, discordPresentationPort(discord), controlPlaneSecrets),
      runner: openHcRunner(state.directory, dispatchTimeoutSeconds * 1000),
      openBucket: (hour, ledger) => projectAgent.openBucket(hour, ledger, controlPlaneSecrets, store.now),
      appendBucketEntries: (entries, ledger, now) => projectAgent.appendBucketEntries(entries, ledger, now, controlPlaneSecrets) });
    callbacks = await openDurableCallbacks(runtime, { ...config.global.callbackListener,
      operatorSecret: resolveOperatorCredential && (() => {
        const secret = resolveOperatorCredential();
        webConsole?.registerRedactionSecret(secret);
        return secret;
      }) });
    const { startWebConsole } = await import("./web/server.ts");
    shutdown.signal.throwIfAborted();
    webConsole = await startWebConsole({ ...config.global.webListener,
      requireViewerAuth: false, viewerSecret, operatorSecret, redactionSecrets: runtimeSecrets,
      // Keep the startup credential and the current Keychain value in the redaction set.
      relayRedaction: { startupSecret: relaySecret, refresh: config.instance.relay.secretRef.startsWith("keychain:") ? async () => {
        const secret = await resolveSecretRefAsync(config.instance.relay.secretRef);
        observedRelaySecrets.add(secret);
        return secret;
      } : undefined },
      stateDir: state.directory, statePath, discordGuildId: guildId, renderPage: renderWebConsolePage });
    shutdown.signal.throwIfAborted();
    const consoleUrl = `http://${config.global.webListener.host}:${config.global.webListener.port}/`;
    discord.on(Events.InteractionCreate, (interaction) => {
      if (shutdown.signal.aborted) return;
      const options = {signal: shutdown.signal};
      const failed = () => console.error("Discord 交互回复失败");
      if (interaction.isModalSubmit()) {
        void handleApprovalModalSubmit(runtime, interaction, options)?.catch(failed);
      } else if (interaction.isChatInputCommand() && interaction.commandName === "inbox") {
        void handleInboxCommandInteraction(store, config, interaction, controlPlaneSecrets, consoleUrl).catch(failed);
      } else if (interaction.isButton()) {
        if (interaction.customId.startsWith("detail:")) void handleNoticeDetailInteraction(store, config, interaction, controlPlaneSecrets, consoleUrl).catch(failed);
        else if (interaction.customId.startsWith("approval-modal:")) void handleApprovalModalButton(store, config, interaction).catch(failed);
        else void handleApprovalButtonInteraction(runtime, interaction, options)?.catch(failed);
      }
    });
  }
  function fetchActivity(repos: readonly string[], signal: AbortSignal, limit: number, includeAnnouncementDetails = false) {
    return fetchProjectActivity(repos, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      token: githubToken,
      fetcher: githubFetcher,
      limit,
      includeAnnouncementDetails,
    });
  }

  function errorDetail(error: unknown) {
    return native ? "运行时错误" : errorName(error);
  }

  discord.on(Events.Error, (error) => console.error(`Discord 客户端错误 (${errorDetail(error)})`));
  finishQuestions = listenForQuestions(discord, {
    guildId,
    subscriptions,
    askChannels,
    shutdown: shutdown.signal,
    fetchActivity,
    ask: projectAgent.ask,
    onApproval: durable && ((command, message) => durable!.discordReply(command.approvalId, undefined,
      { guildId: message.guildId, id: message.author.id, bot: message.author.bot ?? false },
      { decision: command.decision, reason: command.reason, evidence: `discord-message:${message.id}` }, shutdown.signal)
      .then((result) => approvalReceipt(result.decision), approvalFailure)),
    onError: (error) => console.error(`项目问答失败 (${errorDetail(error)})`),
  });

  discord.once(Events.ClientReady, async (ready) => {
    if (shutdown.signal.aborted) return;
    try {
      const channelIds = [...subscriptions.keys(), ...askChannels];
      const channels = await Promise.all(channelIds.map(async (channelId) => {
        const channel = await ready.channels.fetch(channelId);
        if (!channel?.isSendable() || channel.isDMBased() || channel.guildId !== guildId) {
          throw new Error(`频道 ${channelId} 无法发送消息，或不属于指定服务器`);
        }
        if (askChannels.has(channelId) && channel.isThread()) {
          throw new Error(`DISCORD_ASK_CHANNELS 中的频道 ${channelId} 是线程，请配置其父频道`);
        }
        const subscription = subscriptions.get(channelId);
        return subscription ? { channel, subscription } : undefined;
      }));
      if (shutdown.signal.aborted) return;
      if (durable) {
        void ready.guilds.fetch(guildId).then(guild => guild.commands.create({ name: "inbox",
          description: "查看当前待你处理的阻塞、审批与实操清单（仅自己可见）" }))
          .catch(() => console.error("注册 /inbox 命令失败"));
      }
      void removeLegacyAskCommand(
        async () => (await ready.guilds.fetch(guildId)).commands.fetch(),
        (error) => console.error(`清理旧 /ask 命令失败 (${errorDetail(error)})`),
      );
      eventTask = eventBus?.run(shutdown.signal).catch(() => {
        console.error("事件总线循环退出");
        process.exitCode = 1;
        stop();
      });
      durableTask = durable?.run(shutdown.signal).catch(() => {
        console.error("持久事务循环退出");
        process.exitCode = 1;
        stop();
      });
      if (subscriptions.size) {
        pollTask = pollActivity(channels.filter((channel) => channel !== undefined)).catch((error: unknown) => {
          console.error(`播报循环退出 (${errorDetail(error)})`);
          process.exitCode = 1;
          stop();
        });
      } else {
        logReady();
      }
      console.log(`已连接服务器 ${guildId}，配置的频道为 ${channelIds.join(", ")}`);
    } catch (error) {
      if (shutdown.signal.aborted) return;
      console.error(!native && error instanceof Error && error.constructor === Error ? error.message : `Discord 初始化失败 (${errorDetail(error)})`);
      process.exitCode = 1;
      stop();
    }
  });

  function pollActivity(channels: readonly { channel: SendableChannels; subscription: ProjectChannel }[]) {
    const publishAnnouncement = createAnnouncementPublisher(discord.rest);
    return runProjectPoll(channels.map(({ channel, subscription }) => ({
      channelId: channel.id,
      repos: subscription.repos,
      pollIntervalSeconds: subscription.pollIntervalSeconds,
      openFeed: () => openProjectFeed({
        statePath: subscription.feedStatePath,
        channelId: channel.id,
        repos: subscription.repos,
        announcementTypes: subscription.announcementTypes,
        announcementIntervals: subscription.announcementIntervals,
        maxEventAgeMinutes: announcementMaxAgeMinutes,
        summarize: projectAgent.summarize,
        summarizeDigest: projectAgent.summarizeDigest,
        inspectGeneration: projectAgent.inspectGeneration,
        abortGeneration: projectAgent.abortGeneration,
        publish: ({ content, nonce }, signal) => publishAnnouncement(channel.id, { content: discordText(content), nonce }, signal),
        onError: (source, reason) => console.error(`频道 ${channel.id} 的 ${source} 播报暂未完成 (${native ? "运行时错误" : reason})`),
      }),
    })), {
      signal: shutdown.signal,
      fetchActivity: (repos, signal) => fetchActivity(repos, signal, 100, true),
      onOpenError: (channelId, error) => console.error(`频道 ${channelId} 无法打开播报状态 (${native ? "运行时错误" : String(error)})`),
      onFetchError: (error) => console.error(`GitHub 轮询失败 (${errorDetail(error)})`),
      onTickError: (error) => console.error(`GitHub 播报处理失败 (${errorDetail(error)})`),
      beforeClose: () => questionsDone,
      onReady: logReady,
    });
  }

  starting = false;
  try {
    await discord.login(token);
  } catch (error) {
    throw native ? new Error("Discord 登录失败") : error;
  }
}

process.on("SIGINT", handleSignal);
process.on("SIGTERM", handleSignal);
main().catch((error: unknown) => {
  if (shutdown.signal.aborted && !starting) return;
  if (!shutdown.signal.aborted) reportStartupError(error);
  starting = false;
  stop();
});
