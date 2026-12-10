import { execFile } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { ApplicationCommandType, Client, Events, GatewayIntentBits, MessageFlags, PermissionFlagsBits, Routes, type APIMessage, type ButtonInteraction, type SendableChannels } from "discord.js";
import { createDialogueService } from "./discord_dialogue.ts";
import { redactSecretText, type SecretRedactionConfig } from "./text_redact.ts";
import { createSelfDeploy } from "./self_deploy.ts";
import { createHerdrWorkAdapter, type HerdrWorkAdapter } from "./herdr_work_adapter.ts";
import { createOperatorSelfOps, handleReposCommandInteraction, REPOS_SLASH_COMMAND } from "./operator_self_ops.ts";
import { readRepoInstructionContext } from "./repo_context.ts";
import {
  createDiscordWorkResultPort,
  createV2HealthCheckPort,
  createV2HerdrInventoryPort,
  createV2WorktreeLister,
  dispatchHumanGateButton,
  dispatchHumanGateModal,
  instructionWorkflows,
  isDiscordHumanGateActorAuthorized,
} from "./self_ops.ts";
import { EventStore, openPersistentCooldownStore } from "./event_store.ts";
import { configureBotModels } from "./bot_models.ts";
import { logReady } from "./bot_ready.ts";
import { readBotSettings, readNativeBotSettings, v2WorkReposByChannel, v2Worktree } from "./bot_settings.ts";
import { exitAfterCleanup } from "./bot_shutdown.ts";
import { listenForQuestions, messageStatePath, removeLegacyAskCommand } from "./discord_mention.ts";
import { untilAborted } from "./discord_reply.ts";
import { createAnnouncementPublisher } from "./discord_publish.ts";
import type { EventBus } from "./event_bus.ts";
import { approvalFailure, approvalReceipt, createDurablePresentation, discordPresentationPort, handleApprovalButtonInteraction, handleNoticeDetailInteraction, handleApprovalModalButton, handleApprovalModalSubmit, handleInboxCommandInteraction, renderHumanGatePayload } from "./durable_discord.ts";
import type { HumanGateRequest } from "./durable_v2_types.ts";
import type { ObjectRef } from "./event_router.ts";
import { openHcRunner } from "./durable_runner.ts";
import { DurableRuntime } from "./durable_runtime.ts";
import { DurableStore } from "./durable_store.ts";
import type { NativeConfig, openNativeState } from "./native_config.ts";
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

const execFileAsync = promisify(execFile);
const startedAt = Date.now();
const native = process.argv[2] === "--instance";
const shutdown = new AbortController();
let state: ReturnType<typeof openNativeState> | undefined;
let eventBus: EventBus | undefined;
let compatibilityEvents: EventStore | undefined;
let dialogueTask: Promise<void> | undefined;
let herdrReconcileTask: Promise<void> | undefined;
let eventTask: Promise<void> | undefined;
let durableTask: Promise<void> | undefined;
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
          await Promise.allSettled([announcementTask, eventTask, durableTask, dialogueTask, herdrReconcileTask]);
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
  let currentConfig: NativeConfig | undefined = nativeSettings?.config;
  let currentV2WorkRepos = nativeSettings && v2WorkReposByChannel(nativeSettings.config);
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
  let dialogue: ReturnType<typeof createDialogueService> | undefined;
  const stageFields = nativeSettings && new Map<string, string>([
    ...[...nativeSettings.config.workflows.values()].map(workflow => [workflow.repository.toLowerCase(), workflow.issue.stageSource.field] as const),
    ...[...(nativeSettings.config.v2Workflows?.values() ?? [])].flatMap(workflow => workflow.stageSource ? [[workflow.repository.toLowerCase(), workflow.stageSource.field] as const] : []),
  ]);
  let semanticHost: ReturnType<typeof import("./semantic_tool_host.ts").openSemanticToolHost> | undefined;
  const projectAgent = agent = await openProjectAgent({ models, modelRefs, prompts, statePath,
    github: { token: githubToken, fetcher: githubFetcher, issueStageField: repo => stageFields?.get(repo.toLowerCase()) }, dialogue: () => dialogue,
    // The scope dialogue conversation carries the same semantic tools as the channel's scope conversation.
    extendDialogueTools: nativeSettings ? () => semanticHost?.scopeExtension().tools ?? [] : undefined })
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
  let operatorSelfOps: ReturnType<typeof createOperatorSelfOps> | undefined;
  let herdrWorkAdapter: HerdrWorkAdapter | undefined;
  let dialogueEventsPath = statePath.replace(/\.messages\.sqlite3$/, ".dialogue.sqlite3");
  let dialogueSecrets: SecretRedactionConfig = () => [token, env.MAGPIE_API_KEY?.trim(), githubToken].filter((value): value is string => !!value);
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
    const [{ openNativeEventBus }, { createGitHubObjectReader, createRecentGitHubObjectsReader, createGitHubPullRequestActivityReaders, createGitHubReviewReader, createGitHubApprovalReviewsReader, createGitHubApprovalLifecycleReader }, { createControlledGitHubWritePort, createLiveGitHubApplyRevalidator, createV2ObjectReader, openSemanticToolHost, registerSemanticExtensions }] = await Promise.all([import("./event_bus.ts"), import("./event_github.ts"), import("./semantic_tool_host.ts")]);
    const readObject = createGitHubObjectReader(githubFetcher, undefined, true);
    const v2ObjectReader = createV2ObjectReader({
      readObject,
      workflows: () => currentConfig!.workflows,
      v2Workflows: () => currentConfig!.v2Workflows,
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
            id: intent.eventKey,
            at: intent.pointer.receivedAt,
            actor: intent.pointer.actor,
            type: intent.pointer.object.kind === "pull_request" ? "PullRequestEvent" : "IssuesEvent",
            url: number
              ? `https://github.com/${intent.repository}/${intent.pointer.object.kind === "pull_request" ? "pull" : "issues"}/${number}`
              : `https://github.com/${intent.repository}`,
            action: intent.pointer.action,
            changeSummary: intent.pointer.event === "issues" && intent.pointer.action === "opened" ? "议题已创建" : undefined,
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
          visibleRepositories: (currentV2WorkRepos?.get(channelId) ?? []).map(repository => ({ repository, capability: "write" })),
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
      secrets: controlPlaneSecrets,
      onObjectEvent: (pointer, ref, title, state) => {
        durable!.queueGitHubEvent(pointer, ref, title, state);
        // F4 Option A: a closed, merged PR of the Bot's own repository offers a deployment card.
        const self = selfWorkflow && ref.repository.fullName.toLowerCase() === selfWorkflow.repository && ref.object.kind === "pull_request";
        if (self && pointer.event === "pull_request" && pointer.action === "closed") {
          void offerMergedPullRequest(ref, pointer.headSha).catch(() => console.error("合入后部署确认卡处理失败"));
        }
      },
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
    const v2WorkflowFor = (repository: string) => currentConfig!.v2Workflows?.get(repository.toLowerCase());
    const v2ServiceIdentity = (repository: string) => v2WorkflowFor(repository)?.serviceIdentity;
    const v2GitHubRead = {
      readObject: v2ObjectReader.readForHost,
    };
    const isWorkflowActorAuthorized = (actorId: string, work: { repository: string }) => {
      const wf = v2WorkflowFor(work.repository);
      if (!wf) return false;
      if (actorId === wf.serviceIdentity.actorId) return true;
      const group = currentConfig!.instance.approverGroups[wf.approval.approverGroup];
      if (!group) return false;
      return group.discordUserIds.includes(actorId) || group.githubUserIds.includes(actorId);
    };
    const stateDir = state.directory;
    const workflowFor = (repository: string) => currentConfig!.v2Workflows?.get(repository.toLowerCase()) ?? currentConfig!.workflows.get(repository.toLowerCase());
    // W3: gate cards are rendered by deterministic code from the hashed verbatim payload.
    const postHumanGate = async (channelId: string, gate: { request: HumanGateRequest; webPort: number }, marker: string) => {
      const { files, ...body } = renderHumanGatePayload(gate);
      const result = await discord.rest.post(Routes.channelMessages(channelId), { body: { ...body, nonce: marker, enforce_nonce: true },
        ...(files?.length ? { files: [...files] } : {}), signal: shutdown.signal }) as APIMessage;
      if (typeof result.id !== "string") throw new Error("discord_message_unknown");
      return result.id;
    };
    const workResultPort = createDiscordWorkResultPort({
      store,
      secrets: controlPlaneSecrets,
      async postMessage(channelId, body) {
        const result = await discord.rest.post(Routes.channelMessages(channelId), {
          body,
          signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(30_000)]),
        }) as APIMessage;
        if (typeof result.id !== "string") throw new Error("discord_message_unknown");
        return result.id;
      },
      findMessage(channelId, marker, since) {
        return findBotMessage(channelId, marker, since, AbortSignal.any([shutdown.signal, AbortSignal.timeout(30_000)]));
      },
    });
    operatorSelfOps = createOperatorSelfOps({
      getConfig: () => currentConfig!,
      instancePath,
      onReloadConfig(next) {
        currentConfig = next;
        currentV2WorkRepos = v2WorkReposByChannel(next);
      },
      onWarning: (code) => console.warn(`repo_registry warning: ${code}`),
    });
    herdrWorkAdapter = createHerdrWorkAdapter({
      store,
      stateDir,
      hcExec: async (args) => (await execFileAsync("hc", args, { timeout: 15_000, signal: shutdown.signal })).stdout,
      onResult: async ({ workId, summary, reportKey }) => {
        if (!semanticHost) throw new Error("semantic_host_unavailable");
        semanticHost.clearExternalBlockedGates(workId);
        const res = await semanticHost.reportWorkResult({ workId, summary, reportKey });
        if (res.status === "unknown") {
          throw new Error("work_result_delivery_unknown");
        }
      },
      onBlocked: async ({ workId, question, gateKey }) => {
        if (!semanticHost) throw new Error("semantic_host_unavailable");
        await semanticHost.presentExternalBlockedGate({ workId, question, gateKey });
      },
    });
    semanticHost = openSemanticToolHost({
      harness: projectAgent.harness,
      store,
      models: { scope: modelRefs.ask, child: modelRefs.ask },
      serviceIdentity: v2ServiceIdentity,
      scopeAllowsRepository: (scopeId, repository) => currentV2WorkRepos?.get(scopeId.replace(/^channel:/, ""))?.includes(repository) ?? false,
      github: {
        read: v2GitHubRead,
        write: createControlledGitHubWritePort({
          fetchRepository: githubFetcher.fetchControlledWrite,
          readRepository: githubFetcher,
          serviceIdentity: v2ServiceIdentity,
        }),
      },
      worktrees: {
        async ensure({ repository }) { return v2Worktree(currentConfig!, repository); },
        list: createV2WorktreeLister({ store, worktreeFor: repository => v2Worktree(currentConfig!, repository) }),
      },
      registryContext: async (repository) =>
        readRepoInstructionContext({
          repository,
          allowedRepos: [...(currentConfig!.v2Workflows?.keys() ?? [])],
          config: { workflows: instructionWorkflows(currentConfig!) },
        }).context,
      presentGate: async (request) => {
        const work = store.getWorkIndex(request.workId);
        const channelId = work?.discordScopeId.match(/^channel:([1-9][0-9]*)$/)?.[1];
        if (!channelId) throw new Error("v2_gate_channel_unavailable");
        await postHumanGate(channelId, { request, webPort: currentConfig!.global.webListener.port }, `human-gate:${request.gateId}`);
      },
      revalidateApplyChange: createLiveGitHubApplyRevalidator({
        githubRead: v2GitHubRead,
        serviceIdentity: v2ServiceIdentity,
        requiredIssueStage: "ready",
        isActorAuthorized: isWorkflowActorAuthorized,
      }),
      healthCheck: createV2HealthCheckPort({ store, startedAt }),
      herdrInventory: createV2HerdrInventoryPort(async (args) =>
        (await execFileAsync("hc", args, { timeout: 5_000, signal: shutdown.signal })).stdout,
      ),
      herdrWorkAdapter,
      listRepos: (opts) => operatorSelfOps!.listRepos(opts),
      secrets: controlPlaneSecrets,
      onReportWorkResult: workResultPort.onReportWorkResult,
      reconcileWorkResult: workResultPort.reconcileWorkResult,
    });
    // W3 `hg:` buttons: self-deploy cards first, then the semantic host's pending gates.
    dispatchGate = interaction => dispatchHumanGateButton(interaction, {
      deployButton: button => selfDeploy ? selfDeploy.button(button as ButtonInteraction) : Promise.resolve(false),
      host: semanticHost,
      isActorAuthorized: (actor, pending) => { const work = store.getWorkIndex(pending.workId); return !!work && isDiscordHumanGateActorAuthorized(currentConfig!, work, actor); },
      reply: content => interaction.reply({ content, flags: MessageFlags.Ephemeral }),
    });
    registerSemanticExtensions(projectAgent.registry, semanticHost);
    dialogueEventsPath = join(state.directory, "events.sqlite3");
    dialogueSecrets = controlPlaneSecrets;
    // openNativeState holds the process lock, so a successor can adopt the same lease owner.
    const runtime = durable = new DurableRuntime({ bus: eventBus, store, config, readObject, secrets: controlPlaneSecrets, owner: `native:${config.instance.relay.consumerId}`,
      readReview: createGitHubReviewReader(githubFetcher), readApprovalReviews: createGitHubApprovalReviewsReader(githubFetcher),
      readLifecycle: createGitHubApprovalLifecycleReader(githubFetcher),
      presentation: createDurablePresentation(store, config, discordPresentationPort(discord), controlPlaneSecrets),
      runner: openHcRunner(state.directory, dispatchTimeoutSeconds * 1000) });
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
      redactSecrets: text => redactSecretText(text, controlPlaneSecrets()),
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
        if (interaction.customId.startsWith("hg-modal:")) {
          void dispatchHumanGateModal(interaction, {
            host: semanticHost,
            isActorAuthorized: (actor, pending) => {
              const work = store.getWorkIndex(pending.workId);
              return !!work && isDiscordHumanGateActorAuthorized(currentConfig!, work, actor);
            },
            reply: content => interaction.reply({ content, flags: MessageFlags.Ephemeral }),
          }).catch(failed);
        } else {
          void handleApprovalModalSubmit(runtime, interaction, options)?.catch(failed);
        }
      } else if (interaction.isChatInputCommand() && interaction.commandName === "inbox") {
        void handleInboxCommandInteraction(store, currentConfig!, interaction, controlPlaneSecrets, consoleUrl).catch(failed);
      } else if (interaction.isChatInputCommand() && interaction.commandName === "repos") {
        void handleReposCommandInteraction(
          { config: currentConfig!, ops: operatorSelfOps!, secrets: controlPlaneSecrets },
          interaction,
        ).catch(failed);
      } else if (interaction.isButton()) {
        if (interaction.customId.startsWith("self-deploy:") || interaction.customId.startsWith("hg:") || interaction.customId.startsWith("hg-input:")) return;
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
    } else if (interaction.isButton() && (interaction.customId.startsWith("hg:") || interaction.customId.startsWith("hg-input:"))) {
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
  async function findBotMessage(id: string, marker: string, since: number, signal: AbortSignal) {
    const channel = await untilAborted(signal, () => discord.channels.fetch(id));
    const user = discord.user;
    // Empty history without this permission cannot prove a missing send.
    if (!user || !channel || !("permissionsFor" in channel) || channel.guildId !== guildId ||
      !channel.permissionsFor(user)?.has(PermissionFlagsBits.ReadMessageHistory)) throw new Error("discord_read_history_unavailable");
    return presentationPort.find(id, marker, since, signal);
  }
  const service = dialogue = createDialogueService({ store: receiptStore, agent: projectAgent,
    secrets: dialogueSecrets, allowedReposAt: (guild, parent) => guild === guildId ? allowedReposAt(parent) : undefined,
    workReposAt: (guild, parent) => guild === guildId ? currentV2WorkRepos?.get(parent) ?? [] : undefined,
    shutdown: shutdown.signal, onError: dialogueError, bindScope: (id, scopeId) => semanticHost?.bindConversationScope(id, scopeId) ?? Promise.resolve(),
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
    if (herdrWorkAdapter) {
      const adapter = herdrWorkAdapter;
      herdrReconcileTask = (async () => {
        while (!shutdown.signal.aborted) {
          for (const handle of adapter.listActiveHandles()) {
            if (shutdown.signal.aborted) break;
            try {
              await adapter.reconcileWork(handle.workId);
            } catch (error) {
              if (!shutdown.signal.aborted) {
                console.error(`Herdr 工作对账失败 (${handle.workId.slice(0, 8)}): ${errorDetail(error)}`);
              }
            }
          }
          await sleep(5_000, undefined, { signal: shutdown.signal, ref: false }).catch(() => {});
        }
      })().catch((error) => {
        if (!shutdown.signal.aborted) console.error(`Herdr 对账循环退出 (${errorDetail(error)})`);
      });
    }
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
      if (durable) void ready.guilds.fetch(guildId).then(guild => guild.commands.create({ name: "inbox",
        description: "查看当前待你处理的阻塞、审批与实操清单（仅自己可见）" }))
        .catch(() => console.error("注册 /inbox 命令失败"));
      if (operatorSelfOps) void ready.guilds.fetch(guildId).then(guild => guild.commands.create(REPOS_SLASH_COMMAND as never))
        .catch(() => console.error("注册 /repos 命令失败"));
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
