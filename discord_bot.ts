import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ApplicationCommandType, Client, Events, GatewayIntentBits, MessageFlags, PermissionFlagsBits, Routes, type APIMessage, type ButtonInteraction, type SendableChannels } from "discord.js";
import { createDialogueBuckets } from "./dialogue_bucket.ts";
import { createBucketRollover } from "./durable_notice.ts";
import { createBotProtocolLoader } from "./bot_protocol.ts";
import { dialogueDispatch, dialogueDispatchTools } from "./dialogue_dispatch.ts";
import { redactBucketText, type BucketSecrets } from "./bucket_entries.ts";
import { createSelfDeploy } from "./self_deploy.ts";
import { readRepoInstructionContext } from "./repo_context.ts";
import { dispatchHumanGateButton, instructionWorkflows, isDiscordHumanGateActorAuthorized } from "./self_ops.ts";
import { EventStore, openPersistentCooldownStore } from "./event_store.ts";
import { configureBotModels } from "./bot_models.ts";
import { logReady } from "./bot_ready.ts";
import { readBotSettings, readNativeBotSettings } from "./bot_settings.ts";
import { exitAfterCleanup } from "./bot_shutdown.ts";
import { listenForQuestions, messageStatePath, removeLegacyAskCommand } from "./discord_mention.ts";
import { untilAborted } from "./discord_reply.ts";
import { createAnnouncementPublisher } from "./discord_publish.ts";
import type { EventBus } from "./event_bus.ts";
import { openDurableCallbacks } from "./durable_callbacks.ts";
import { approvalFailure, approvalReceipt, createDurablePresentation, discordPresentationPort, handleApprovalButtonInteraction, handleNoticeDetailInteraction, handleApprovalModalButton, handleApprovalModalSubmit, handleInboxCommandInteraction, renderHumanGatePayload } from "./durable_discord.ts";
import type { HumanGateRequest } from "./durable_v2_types.ts";
import type { ObjectRef } from "./event_router.ts";
import { openHcRunner } from "./durable_runner.ts";
import { DurableRuntime } from "./durable_runtime.ts";
import { DurableStore } from "./durable_store.ts";
import type { openNativeState } from "./native_config.ts";
import { discordText, fetchProjectActivity, openProjectAgent, type ProjectEvent } from "./project_agent.ts";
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
let compatibilityEvents: EventStore | undefined;
let dialogueTask: Promise<void> | undefined;
let rolloverTask: Promise<void> | undefined;
let eventTask: Promise<void> | undefined;
let durableTask: Promise<void> | undefined;
let callbacks: Awaited<ReturnType<typeof openDurableCallbacks>> | undefined;
let webConsole: Awaited<ReturnType<typeof startWebConsole>> | undefined;
let agent: Awaited<ReturnType<typeof openProjectAgent>> | undefined;
let client: Client | undefined;
let finishQuestions: (() => Promise<unknown>) | undefined;
let questionsDone: Promise<unknown> | undefined;
let announcementTask: Promise<void> | undefined;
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
          await Promise.allSettled([announcementTask, eventTask, durableTask, dialogueTask, rolloverTask, callbacks?.close()]);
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
            compatibilityEvents?.close();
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
  const githubReadCredentials = new Set<string>();
  let startupCooldownStore: ReturnType<typeof openPersistentCooldownStore> | undefined;
  if (nativeSettings) {
    const nativeState = (await import("./native_config.ts")).openNativeState(nativeSettings.config.instance.stateDir);
    state = nativeState;
    env.STATE_PATH = join(nativeState.directory, "github-discord.sqlite3");
    env.DISCORD_ASK_STATE_PATH = join(nativeState.directory, "discord-ask.sqlite3");
    startupCooldownStore = openPersistentCooldownStore(join(nativeState.directory, "events.sqlite3"));
  }
  const githubFetcher = nativeSettings
    ? await (await import("./native_github.ts")).openNativeGitHub(nativeSettings.config, shutdown.signal, undefined, value => {
      githubReadCredentials.add(value);
      webConsole?.registerRedactionSecret(value);
    }, { cooldownStore: startupCooldownStore }) : undefined;
  shutdown.signal.throwIfAborted();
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
  let dialogue: ReturnType<typeof createDialogueBuckets> | undefined;
  let dispatcher: ReturnType<typeof dialogueDispatch> | undefined;
  let protocols: ReturnType<typeof createBotProtocolLoader> | undefined;
  const stageFields = nativeSettings && new Map([...nativeSettings.config.workflows.values()].map(workflow =>
    [workflow.repository.toLowerCase(), workflow.issue.stageSource.field]));
  const projectAgent = agent = await openProjectAgent({ models, modelRefs, prompts, statePath,
    github: { token: githubToken, fetcher: githubFetcher, issueStageField: repo => stageFields?.get(repo.toLowerCase()) }, dialogue: () => dialogue,
    extendDialogueTools: nativeSettings ? dialogueDispatchTools(() => dispatcher) : undefined })
    .catch((error: unknown) => { throw native ? new Error("无法打开 Pi Durable SQLite 状态") : error; });
  shutdown.signal.throwIfAborted();
  console.log(native ? "已打开 Pi Durable SQLite 状态" : `Pi Durable SQLite 路径为 ${statePath}`);
  const discord = client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [] },
  });
  const publishAnnouncement = createAnnouncementPublisher(discord.rest);
  const nativeFeeds = new Map<string, ReturnType<typeof openProjectFeed>>();
  let durable: DurableRuntime | undefined;
  let selfDeploy: ReturnType<typeof createSelfDeploy>;
let dispatchGate: ((interaction: ButtonInteraction) => Promise<boolean>) | undefined;
  let dialogueStore: DurableStore | undefined;
  let dialogueEventsPath = statePath.replace(/\.messages\.sqlite3$/, ".dialogue.sqlite3");
  let dialogueSecrets: BucketSecrets = () => [token, env.MAGPIE_API_KEY?.trim(), githubToken].filter((value): value is string => !!value);
  if (nativeSettings && state && githubFetcher) {
    const { config } = nativeSettings;
    const { createPreviewSecretCache, resolveSecretRefAsync } = await import("./native_config.ts");
    const runtimeSecrets = [token, env.MAGPIE_API_KEY?.trim(), githubToken];
    const { relaySecret, viewerSecret, operatorSecret, resolveOperatorCredential, presentationSecrets } =
      createPreviewSecretCache(config.instance, runtimeSecrets);
    const observedRelaySecrets = new Set<string>();
    const controlPlaneSecrets = () => {
      const secrets = presentationSecrets();
      return secrets && [...secrets, ...observedRelaySecrets, ...githubReadCredentials];
    };
    const [{ openNativeEventBus }, { createGitHubObjectReader, createRecentGitHubObjectsReader, createGitHubPullRequestActivityReaders, createGitHubReviewReader, createGitHubApprovalReviewsReader, createGitHubApprovalLifecycleReader, createGitHubRelatedPullRequestReader, createPublishedReviewReader, createReviewPublicationReconciler }, { createControlledGitHubWritePort, createLiveGitHubApplyRevalidator, createV2ObjectReader, openSemanticToolHost, registerSemanticExtensions }] = await Promise.all([import("./event_bus.ts"), import("./event_github.ts"), import("./semantic_tool_host.ts")]);
    const readObject = createGitHubObjectReader(githubFetcher, undefined, true);
    const v2ObjectReader = createV2ObjectReader({
      readObject,
      workflows: config.workflows,
      v2Workflows: config.v2Workflows,
      async resolveRepositoryId(repository, signal) {
        const response = await githubFetcher(`https://api.github.com/repos/${repository}`, { signal });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`repository_unavailable:${repository}`);
        }
        const identity = (await response.json()) as { full_name?: string; id?: number } | null;
        if (identity?.full_name?.toLowerCase() !== repository.toLowerCase() || typeof identity?.id !== "number" || identity.id <= 0) {
          throw new Error(`repository_identity_mismatch:${repository}`);
        }
        return identity.id;
      },
    });
    const reported = new Map<string, string>();
    let semanticHost: ReturnType<typeof openSemanticToolHost> | undefined;
    // The Bot's own registered workflow makes `discord-bot` an operable self-ops repository.
    const selfDeployRepoPath = config.instance.selfDeploy?.repoPath;
    const selfWorkflow = selfDeployRepoPath && [...(config.v2Workflows?.values() ?? []), ...config.workflows.values()]
      .find(wf => wf.repoRoot === selfDeployRepoPath);
    let offerMergedPullRequest: (ref: ObjectRef, headSha?: string) => Promise<void> = async () => {};
    eventBus = openNativeEventBus(config, state, {
      readObject,
      readObjectV2: v2ObjectReader.readObjectV2,
      async routeV2(intent) {
        const channelId = config.instance.discord.channelIds[intent.workflow.discordChannel];
        if (!channelId) throw new Error("v2_discord_channel_unavailable");
        if (intent.route === "notice") {
          const feed = nativeFeeds.get(channelId);
          if (!feed) throw new Error("announcement_channel_unavailable");
          const number = "number" in intent.pointer.object ? intent.pointer.object.number : undefined;
          feed.enqueue(intent.repository, {
            id: intent.pointer.deliveryId,
            type: intent.pointer.object.kind === "pull_request" ? "PullRequestEvent" : "IssuesEvent",
            url: number
              ? `https://github.com/${intent.repository}/${intent.pointer.object.kind === "pull_request" ? "pull" : "issues"}/${number}`
              : `https://github.com/${intent.repository}`,
            action: intent.pointer.action,
            number,
            title: intent.state?.title ?? undefined,
          });
          return;
        }
        if (!semanticHost) throw new Error("semantic_host_unavailable");
        const outcome = await semanticHost.submitEvent({
          eventKey: intent.eventKey,
          scopeId: `channel:${channelId}`,
          repository: intent.repository,
          target: intent.target,
          text: `${intent.pointer.event}:${intent.pointer.action ?? "received"} on ${intent.repository} ${intent.target ?? ""}`.trim(),
          triggerKind: "automatic",
          serviceIdentity: intent.serviceIdentity,
        });
        if (outcome === "rejected_identity") {
          throw new Error("v2_service_identity_rejected");
        }
      },
      readRecentObjects: createRecentGitHubObjectsReader(githubFetcher),
      pullRequestActivity: { ...createGitHubPullRequestActivityReaders(githubFetcher), isSelfAuthor: githubFetcher.isSelfAuthor },
      enqueueAnnouncement(workflow, event) {
        const channelId = config.instance.discord.channelIds[workflow.discordChannel];
        const feed = nativeFeeds.get(channelId);
        if (!feed) throw new Error("announcement_channel_unavailable");
        feed.enqueue(workflow.repository, event);
      },
      bucketSecrets: controlPlaneSecrets,
      ledgerChannel: (repository) => {
        const workflow = config.workflows.get(repository) ?? config.v2Workflows?.get(repository);
        return workflow && config.instance.discord.channelIds[workflow.discordChannel];
      },
      onObjectEvent: (pointer, ref, title, state) => {
        durable!.queueGitHubEvent(pointer, ref, title, state);
        // F4 Option A: a closed, merged PR of the Bot's own repository offers a deployment card.
        const self = selfWorkflow && ref.repository.fullName.toLowerCase() === selfWorkflow.repository && ref.object.kind === "pull_request";
        if (self && pointer.event === "pull_request" && pointer.action === "closed") {
          void offerMergedPullRequest(ref, pointer.headSha).catch(() => console.error("合入后部署确认卡处理失败"));
        }
      },
      dispatch: (...args) => durable!.dispatch(...args),
      sendDelivery: (...args) => durable!.deliver(...args),
      onPending(operation, id) {
        if (reported.get(operation) === id) return;
        reported.set(operation, id);
        console.error(`事件总线待处理 (${operation})` + (operation === "relay" ? ` ${id}` : ""));
      },
    }, relaySecret);
    githubFetcher.bindCooldownStore(eventBus.store.cooldownStore());
    startupCooldownStore?.close();
    startupCooldownStore = undefined;
    const { leaseSeconds, maxConcurrentTransactions, dispatchTimeoutSeconds } = config.global.transaction;
    const store = dialogueStore = new DurableStore(eventBus.store, { leaseMs: leaseSeconds * 1000, maxConcurrent: maxConcurrentTransactions });
    const firstV2Workflow = config.v2Workflows?.values().next().value;
    const v2ServiceIdentity = firstV2Workflow?.serviceIdentity ?? {
      actorId: config.instance.relay.consumerId,
      githubApp: Object.keys(config.instance.githubApps)[0] ?? "default",
    };
    const v2GitHubRead = {
      readObject: v2ObjectReader.readForHost,
    };
    const isWorkflowActorAuthorized = (actorId: string, work: { repository: string }) => {
      const wf = config.v2Workflows?.get(work.repository.toLowerCase()) ?? config.workflows.get(work.repository.toLowerCase());
      if (!wf) return false;
      if (wf.version === 2 && actorId === wf.serviceIdentity.actorId) return true;
      const group = config.instance.approverGroups[wf.approval.approverGroup];
      if (!group) return false;
      return group.discordUserIds.includes(actorId) || group.githubUserIds.includes(actorId);
    };
    const stateDir = state.directory;
    // Every repository admitted to this instance may supply its own instruction context (F1).
    const admittedRepos = [...config.workflows.keys(), ...(config.v2Workflows?.keys() ?? [])];
    const workflowFor = (repository: string) => config.v2Workflows?.get(repository.toLowerCase()) ?? config.workflows.get(repository.toLowerCase());
    // W3: gate cards are rendered by deterministic code from the hashed verbatim payload.
    const postHumanGate = async (channelId: string, gate: { request: HumanGateRequest; webPort: number }, marker: string) => {
      const { files, ...body } = renderHumanGatePayload(gate);
      const result = await discord.rest.post(Routes.channelMessages(channelId), { body: { ...body, nonce: marker, enforce_nonce: true },
        ...(files?.length ? { files: [...files] } : {}), signal: shutdown.signal }) as APIMessage;
      if (typeof result.id !== "string") throw new Error("discord_message_unknown");
      return result.id;
    };
    semanticHost = openSemanticToolHost({
      harness: projectAgent.harness,
      store,
      models: { scope: modelRefs.ask, child: modelRefs.ask },
      serviceIdentity: v2ServiceIdentity,
      github: {
        read: v2GitHubRead,
        write: createControlledGitHubWritePort({
          fetchRepository: githubFetcher,
          serviceIdentity: v2ServiceIdentity,
        }),
      },
      worktrees: {
        async ensure({ repository }) {
          const wf = config.v2Workflows?.get(repository.toLowerCase()) ?? config.workflows.get(repository.toLowerCase());
          if (!wf) throw new Error(`unknown_repository:${repository}`);
          return { path: wf.repoRoot };
        },
      },
      registryContext: async (repository) =>
        readRepoInstructionContext({ repository, allowedRepos: admittedRepos, config: { workflows: instructionWorkflows(config) } }).context,
      presentGate: async (request) => {
        const work = store.getWorkIndex(request.workId);
        const channelAlias = (work && workflowFor(work.repository)?.discordChannel) ?? firstV2Workflow?.discordChannel;
        const channelId = channelAlias ? config.instance.discord.channelIds[channelAlias] : undefined;
        if (!channelId) throw new Error("v2_gate_channel_unavailable");
        await postHumanGate(channelId, { request, webPort: config.global.webListener.port }, `human-gate:${request.gateId}`);
      },
      revalidateApplyChange: createLiveGitHubApplyRevalidator({
        githubRead: v2GitHubRead,
        serviceIdentity: v2ServiceIdentity,
        requiredIssueStage: "ready",
        isActorAuthorized: isWorkflowActorAuthorized,
      }),
    });
    // W3 `hg:` buttons: self-deploy cards first, then the semantic host's pending gates.
    dispatchGate = interaction => dispatchHumanGateButton(interaction, {
      deployButton: button => selfDeploy ? selfDeploy.button(button as ButtonInteraction) : Promise.resolve(false),
      host: semanticHost,
      isActorAuthorized: (actor, pending) => { const work = store.getWorkIndex(pending.workId); return !!work && isDiscordHumanGateActorAuthorized(config, work, actor); },
      reply: content => interaction.reply({ content, flags: MessageFlags.Ephemeral }),
    });
    registerSemanticExtensions(projectAgent.registry, semanticHost);
    dialogueEventsPath = join(state.directory, "events.sqlite3");
    dialogueSecrets = controlPlaneSecrets;
    // openNativeState holds the process lock, so a successor can adopt the same lease owner.
    const runtime = durable = new DurableRuntime({ bus: eventBus, store, config, readObject, secrets: controlPlaneSecrets, owner: `native:${config.instance.relay.consumerId}`,
      async readRepositoryId(workflow, signal) {
        const response = await githubFetcher(`https://api.github.com/repos/${workflow.repository}`, { signal });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("review_repository_unavailable");
        }
        const identity = await response.json() as { full_name?: string; id?: number } | null;
        if (identity?.full_name?.toLowerCase() !== workflow.repository || typeof identity?.id !== "number") throw new Error("review_repository_unavailable");
        return identity.id;
      },
      readReview: createGitHubReviewReader(githubFetcher), readApprovalReviews: createGitHubApprovalReviewsReader(githubFetcher),
      readLifecycle: createGitHubApprovalLifecycleReader(githubFetcher),
      readRelated: createGitHubRelatedPullRequestReader(githubFetcher),
      readPublishedReview: createPublishedReviewReader(githubFetcher, githubFetcher.isReviewAuthor),
      reconcileReviewPublication: createReviewPublicationReconciler(githubFetcher, githubFetcher.isReviewAuthor),
      presentation: createDurablePresentation(store, config, discordPresentationPort(discord), controlPlaneSecrets,
        (input, signal) => projectAgent.presentHandoff(input, signal)),
      runner: openHcRunner(state.directory, dispatchTimeoutSeconds * 1000) });
    protocols = createBotProtocolLoader(config.workflows, controlPlaneSecrets);
    dispatcher = dialogueDispatch(runtime, protocols.resolve, controlPlaneSecrets);
    callbacks = await openDurableCallbacks(runtime, { ...config.global.callbackListener,
      operatorSecret: resolveOperatorCredential && (() => {
        const secret = resolveOperatorCredential();
        webConsole?.registerRedactionSecret(secret);
        return secret;
      }) });
    const { startWebConsole } = await import("./web/server.ts");
    shutdown.signal.throwIfAborted();
    webConsole = await startWebConsole({ ...config.global.webListener,
      requireViewerAuth: false, viewerSecret, operatorSecret, redactionSecrets: [...runtimeSecrets, ...githubReadCredentials],
      // Keep the startup credential and the current Keychain value in the redaction set.
      relayRedaction: { startupSecret: relaySecret, refresh: config.instance.relay.secretRef.startsWith("keychain:") ? async () => {
        const secret = await resolveSecretRefAsync(config.instance.relay.secretRef);
        observedRelaySecrets.add(secret);
        return secret;
      } : undefined },
      stateDir: state.directory, statePath, discordGuildId: guildId, maxConcurrentTransactions, renderPage: renderWebConsolePage });
    shutdown.signal.throwIfAborted();
    const consoleUrl = `http://${config.global.webListener.host}:${config.global.webListener.port}/`;
    selfDeploy = createSelfDeploy({ instance: config.instance, stateDir: state.directory, baseUrl: consoleUrl,
      signal: shutdown.signal, find: findBotMessage,
      redactSecrets: text => redactBucketText(text, controlPlaneSecrets()),
      knownSecrets: controlPlaneSecrets,
      selfRepository: selfWorkflow ? { repository: selfWorkflow.repository, channelId: config.instance.discord.channelIds[selfWorkflow.discordChannel] } : undefined,
      async send(channel, body, signal, files) {
        const message = await discord.rest.post(Routes.channelMessages(channel), { body, signal,
          ...(files?.length ? { files: [...files] } : {}) }) as APIMessage;
        if (typeof message.id !== "string") throw new Error("discord_message_unknown");
      },
      onError: message => console.error(message),
    });
    if (selfWorkflow) {
      const workflow = selfWorkflow;
      offerMergedPullRequest = async (ref, headSha) => {
        const target = workflowFor(ref.repository.fullName);
        if (!target || ref.object.kind !== "pull_request") return;
        const state = target.version === 2 ? await v2ObjectReader.readObjectV2(ref, target) : await readObject(ref, target);
        if (state.kind !== "pull_request" || !state.merged || state.headSha !== headSha) return;
        await selfDeploy?.postMerge({ repository: ref.repository.fullName, number: ref.object.number, headSha: state.headSha,
          baseBranch: state.baseRef, mergedById: state.mergedBy?.id });
      };
    }
    discord.on(Events.InteractionCreate, (interaction) => {
      if (shutdown.signal.aborted) return;
      const options = {signal: shutdown.signal};
      const failed = () => console.error("Discord 交互回复失败");
      if (interaction.isModalSubmit()) {
        void handleApprovalModalSubmit(runtime, interaction, options)?.catch(failed);
      } else if (interaction.isChatInputCommand() && interaction.commandName === "inbox") {
        void handleInboxCommandInteraction(store, config, interaction, controlPlaneSecrets, consoleUrl).catch(failed);
      } else if (interaction.isButton()) {
        if (interaction.customId.startsWith("self-deploy:") || interaction.customId.startsWith("hg:")) return;
        if (interaction.customId.startsWith("detail:")) void handleNoticeDetailInteraction(store, config, interaction, controlPlaneSecrets, consoleUrl).catch(failed);
        else if (interaction.customId.startsWith("approval-modal:")) void handleApprovalModalButton(store, config, interaction).catch(failed);
        else void handleApprovalButtonInteraction(runtime, interaction, options)?.catch(failed);
      }
    });
  }
  discord.on(Events.InteractionCreate, (interaction) => {
    if (shutdown.signal.aborted) return;
    const disabled = { content: "此实例未启用部署命令。", flags: MessageFlags.Ephemeral } as const;
    const failed = () => console.error("Discord 部署交互回复失败");
    if (interaction.isChatInputCommand() && interaction.commandName === "deploy") {
      void (selfDeploy ? selfDeploy.slash(interaction) : interaction.reply(disabled)).catch(failed);
    } else if (interaction.isButton() && interaction.customId.startsWith("self-deploy:")) {
      void (selfDeploy ? selfDeploy.button(interaction) : interaction.reply(disabled)).catch(failed);
    } else if (interaction.isButton() && interaction.customId.startsWith("hg:")) {
      // Post-merge deployment cards share the W3 button format; remaining gates go to the semantic host.
      void (dispatchGate ? dispatchGate(interaction) : Promise.resolve(false)).catch(failed);
    }
  });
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
  const instanceChannels = nativeSettings?.config.instance.discord.channelIds ?? {};
  const configured = new Set([...Object.values(instanceChannels), ...subscriptions.keys(), ...askChannels]);
  const directChat = new Set(Object.entries(nativeSettings?.config.global.channels ?? {}).flatMap(([alias, value]) =>
    value.directChat ? [instanceChannels[alias]] : []));
  const allowedReposAt = (parent: string) => configured.has(parent) ? subscriptions.get(parent)?.repos ?? [] : undefined;
  const dialogueError = (error: unknown) => console.error(`频道对话处理失败 (${errorDetail(error)})`);
  const presentationPort = discordPresentationPort(discord);
  const receiptStore = dialogueStore ?? new DurableStore(compatibilityEvents = new EventStore(dialogueEventsPath, "discord-dialogue"));
  const bucketSchedule = nativeSettings?.config.global.bucketSchedule;
  async function findBotMessage(id: string, marker: string, since: number, signal: AbortSignal) {
    const channel = await untilAborted(signal, () => discord.channels.fetch(id));
    const user = discord.user;
    // Empty history without this permission cannot prove a missing send.
    if (!user || !channel || !("permissionsFor" in channel) || channel.guildId !== guildId ||
      !channel.permissionsFor(user)?.has(PermissionFlagsBits.ReadMessageHistory)) throw new Error("discord_read_history_unavailable");
    return presentationPort.find(id, marker, since, signal);
  }
  const service = dialogue = createDialogueBuckets({ store: receiptStore, eventsPath: dialogueEventsPath, agent: projectAgent, bucketSchedule,
    secrets: dialogueSecrets, allowedReposAt: (guild, parent) => guild === guildId ? allowedReposAt(parent) : undefined,
    shutdown: shutdown.signal, onError: dialogueError, resolveBotProtocols: protocols?.project,
    port: {
      find: findBotMessage,
      async send(channel, target, marker, nonce, text, signal) {
        const message = await discord.rest.post(Routes.channelMessages(channel), { signal, body: {
          content: `${text}\n-# ${marker}`, nonce, enforce_nonce: true,
          allowed_mentions: { parse: [], replied_user: false },
          message_reference: { message_id: target, fail_if_not_exists: false },
        } }) as APIMessage;
        if (typeof message.id !== "string") throw new Error("discord_message_unknown");
        return message.id;
      },
    },
  });
  projectAgent.resume();
  finishQuestions = listenForQuestions(discord, {
    guildId, allowedReposAt, directChat,
    isDedicatedThread: service.isDedicatedThread,
    isMappedBotMessage: (channel, message) => !!receiptStore.events.db.prepare(
      "SELECT 1 FROM discord_message_mappings WHERE channel_id = ? AND message_id = ? LIMIT 1").get(channel, message),
    shutdown: shutdown.signal,
    accept: service.accept,
    onApproval: durable && ((command, message) => durable!.discordReply(command.approvalId, undefined,
      { guildId: message.guildId, id: message.author.id, bot: message.author.bot ?? false },
      { decision: command.decision, reason: command.reason, evidence: `discord-message:${message.id}` }, shutdown.signal)
      .then((result) => approvalReceipt(result.decision), approvalFailure)),
    onError: dialogueError,
  });

  discord.once(Events.ClientReady, async (ready) => {
    if (shutdown.signal.aborted) return;
    if (selfDeploy) void selfDeploy.monitor.scan();
    void ready.guilds.fetch(guildId).then(async ({ commands }) => {
      if (selfDeploy) {
        await commands.create({ name: "deploy", description: "预检并受控更新本机 discord-bot 服务" });
      } else {
        for (const command of (await commands.fetch()).values()) {
          if (command.name === "deploy" && command.type === ApplicationCommandType.ChatInput) await command.delete();
        }
      }
    }).catch(() => console.error("更新 Discord /deploy 命令失败"));
    dialogueTask = (async () => {
      while (!shutdown.signal.aborted) {
        await service.recover();
        await sleep(10_000, undefined, { signal: shutdown.signal, ref: false });
      }
    })().catch(error => { if (!shutdown.signal.aborted) dialogueError(error); });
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
        const runtime = durable;
        const rollover = createBucketRollover({ store: receiptStore, schedule: bucketSchedule, channels: subscriptions,
          sweep: signal => runtime.sweepOrphanTerminals(signal), secrets: dialogueSecrets, onError: dialogueError,
          port: { find: findBotMessage, async send(channel, content, nonce, signal) {
            const message = await discord.rest.post(Routes.channelMessages(channel), { signal, body: {
              content, nonce, enforce_nonce: true, allowed_mentions: { parse: [] },
            } }) as APIMessage;
            if (typeof message.id !== "string") throw new Error("discord_message_unknown");
            return message.id;
          } },
        });
        rolloverTask = (async () => {
          while (!shutdown.signal.aborted) {
            await rollover(shutdown.signal).catch(error => { if (!shutdown.signal.aborted) dialogueError(error); });
            await sleep(10_000, undefined, { signal: shutdown.signal, ref: false });
          }
        })().catch(error => { if (!shutdown.signal.aborted) dialogueError(error); });
        void ready.guilds.fetch(guildId).then(guild => guild.commands.create({ name: "inbox",
          description: "查看当前待你处理的阻塞、审批与实操清单（仅自己可见）" }))
          .catch(() => console.error("注册 /inbox 命令失败"));
      }
      void removeLegacyAskCommand(
        async () => (await ready.guilds.fetch(guildId)).commands.fetch(),
        (error) => console.error(`清理旧 /ask 命令失败 (${errorDetail(error)})`),
      );
      const feedChannels = channels.filter((channel) => channel !== undefined);
      if (subscriptions.size) {
        announcementTask = (native ? runRoutedFeed(feedChannels) : pollActivity(feedChannels)).catch((error: unknown) => {
          if (shutdown.signal.aborted) return;
          console.error(`播报循环退出 (${errorDetail(error)})`);
          process.exitCode = 1;
          stop();
        });
      } else {
        logReady();
      }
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
      console.log(`已连接服务器 ${guildId}，配置的频道为 ${channelIds.join(", ")}`);
    } catch (error) {
      if (shutdown.signal.aborted) return;
      console.error(!native && error instanceof Error && error.constructor === Error ? error.message : `Discord 初始化失败 (${errorDetail(error)})`);
      process.exitCode = 1;
      stop();
    }
  });

  type FeedChannel = { channel: SendableChannels; subscription: ProjectChannel };
  function openFeed({ channel, subscription }: FeedChannel, routedEvents = false) {
    const routedIntervals = new Map<ProjectEvent["type"], number | null>([
      ["ReleaseEvent", 60], ["IssuesEvent", null], ["IssueCommentEvent", null], ["PullRequestEvent", null],
      ["PullRequestReviewEvent", null], ["PullRequestReviewCommentEvent", null],
    ]);
    return openProjectFeed({
      statePath: subscription.feedStatePath,
      routedEvents,
      channelId: channel.id,
      repos: subscription.repos,
      announcementTypes: subscription.announcementTypes,
      announcementIntervals: routedEvents ? routedIntervals : subscription.announcementIntervals,
      maxEventAgeMinutes: routedEvents ? 24 * 60 : announcementMaxAgeMinutes,
      summarize: projectAgent.summarize,
      summarizeDigest: projectAgent.summarizeDigest,
      inspectGeneration: projectAgent.inspectGeneration,
      abortGeneration: projectAgent.abortGeneration,
      publish: ({ content, nonce }, signal) => publishAnnouncement(channel.id, { content: discordText(content), nonce }, signal),
      secrets: dialogueSecrets,
      rewriteHumanText: projectAgent.rewriteHumanText,
      onError: (source, reason) => console.error(`频道 ${channel.id} 的 ${source} 播报暂未完成 (${native ? "运行时错误" : reason})`),
    });
  }

  async function runRoutedFeed(channels: FeedChannel[]) {
    const signal = shutdown.signal;
    try {
      for (const channel of channels) nativeFeeds.set(channel.channel.id, openFeed(channel, true));
      logReady();
      // A slow summary in one channel must not delay another channel's feed.
      const ticks = channels.map(async ({ channel }) => {
        const feed = nativeFeeds.get(channel.id)!;
        while (!signal.aborted) {
          try {
            await feed.tick({ fetchedAt: new Date().toISOString(), repositories: [] }, signal);
          } catch (error) {
            if (!signal.aborted) console.error(`频道 ${channel.id} 的动态播报暂未完成 (${errorName(error)})`);
          }
          await sleep(1_000, undefined, { signal }).catch(() => {});
        }
      });
      await Promise.all(ticks);
    } finally {
      for (const feed of nativeFeeds.values()) feed.close();
      nativeFeeds.clear();
    }
  }

  function pollActivity(channels: readonly FeedChannel[]) {
    return runProjectPoll(channels.map((entry) => ({
      channelId: entry.channel.id,
      repos: entry.subscription.repos,
      pollIntervalSeconds: entry.subscription.pollIntervalSeconds,
      openFeed: () => openFeed(entry),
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
