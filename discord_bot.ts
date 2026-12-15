import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { Client, Events, GatewayIntentBits, Status } from "discord.js";
import { configureControlModels } from "./bot_models.ts";
import { logReady } from "./bot_ready.ts";
import { exitAfterCleanup } from "./bot_shutdown.ts";
import type { ConfigAdminDeps } from "./config_admin.ts";
import { ControlPlane, type ControlDiscordPort, type DeployPort } from "./control_plane.ts";
import { ControlStore } from "./control_store.ts";
import { openConversationMemory, type ConversationPort } from "./conversation_memory.ts";
import { createDiscordPort, listenDiscord, registerCommands, type DeployInteractions } from "./discord_port.ts";
import { EventBus, routedEvent, type EventBusPorts } from "./event_bus.ts";
import { createGitHubRelatedPullRequestReader, createGitHubObjectReader, createGitHubPullRequestActivityReaders, createRecentGitHubObjectsReader, createV2ObjectReader } from "./event_github.ts";
import { EventStore } from "./event_store.ts";
import { createRelayTransport, type RelayTransport } from "./event_relay.ts";
import { startHealthServer, type HealthSnapshot } from "./health_contract.ts";
import { HerdrExecutor, type WorktreePort } from "./herdr_executor.ts";
import { openNativeState, readNativeConfig, resolveSecret } from "./native_config.ts";
import { openNativeGitHub } from "./native_github.ts";
import { createPolicyProvider, type ControlPolicy, type PolicyProvider } from "./policy_provider.ts";
import { runtimeLog as report } from "./runtime_log.ts";
import { readRuntimeRelease } from "./runtime_release.ts";
import { createSelfDeploy } from "./self_deploy.ts";
import { redactOutbound } from "./text_redact.ts";
import { Watchdog } from "./watchdog.ts";

const shutdown = new AbortController();
const startedAt = Date.now();
const exec = promisify(execFile);
const release = readRuntimeRelease();
const instructions = readFileSync(new URL("./prompts/control-plane.md", import.meta.url), "utf8");
let stopping = false;
let conversation: ConversationPort | undefined;
let client: Client | undefined;
let controlStore: ControlStore | undefined;
let healthServer: Awaited<ReturnType<typeof startHealthServer>> | undefined;
let finishDiscord: (() => Promise<unknown>) | undefined;

function stop() {
  if (!shutdown.signal.aborted) shutdown.abort();
  if (stopping) return;
  stopping = true;
  void exitAfterCleanup(async () => {
    try {
      await Promise.allSettled([finishDiscord?.(), healthServer?.close(), conversation?.close()]);
    } finally {
      try { client?.destroy(); } finally { controlStore?.close(); }
    }
  });
}

function selfRepository(current: ControlPolicy) {
  const self = current.selfDeploy;
  const repo = self && [...current.repos.values()].find(entry => entry.repoRoot === self.repoPath);
  return repo?.channelId ? { repository: repo.repository, channelId: repo.channelId } : undefined;
}

/** Prefer the global operations channel for runtime alerts. */
function opsChannel(current: ControlPolicy): string | undefined {
  return [...current.channels.values()].find(binding => binding.kind === "ops")?.channelId
    ?? selfRepository(current)?.channelId ?? current.channels.keys().next().value;
}

type ControlRuntimeOptions = Pick<Parameters<typeof openConversationMemory>[0], "models" | "model" | "instructions"> & {
  store: ControlStore;
  policy: PolicyProvider;
  port: ControlDiscordPort;
  github: typeof fetch;
  githubAppCheck?: ConfigAdminDeps["githubAppCheck"];
  isSelfAuthor: NonNullable<EventBusPorts["pullRequestActivity"]>["isSelfAuthor"];
  relay: RelayTransport;
  hcExec: (args: readonly string[]) => Promise<string>;
  worktrees?: WorktreePort;
  shutdown: AbortController;
  snapshot: () => HealthSnapshot;
  discordReady: () => boolean;
  selfDeploy?: DeployPort;
  now?: () => number;
  report: typeof report;
};

/** Track gateway transitions separately because Client.isReady() can remain true during reconnects. */
export function trackDiscordReadiness(discord: Client, signal: AbortSignal, errors: Pick<Watchdog, "recordError" | "recordSuccess" | "markDiscordReady">) {
  let connected = false;
  const disconnected = () => { connected = false; errors.recordError("Discord 网关"); };
  const ready = () => { connected = true; errors.recordSuccess("Discord 网关"); errors.markDiscordReady(); };
  discord.on(Events.ShardDisconnect, disconnected);
  discord.on(Events.ShardReconnecting, disconnected);
  discord.on(Events.ClientReady, ready);
  discord.on(Events.ShardResume, ready);
  discord.on(Events.ShardReady, ready);
  return () => discord.isReady() && !signal.aborted && connected &&
    (discord.ws.shards.size === 0 || [...discord.ws.shards.values()].every(shard => shard.status === Status.Ready));
}

/** Production wiring with injectable process and network boundaries. */
export async function openControlRuntime({ store, policy, port, github, githubAppCheck, isSelfAuthor, relay, hcExec, worktrees, shutdown,
  snapshot, discordReady, selfDeploy, model, models, instructions, now = Date.now, report }: ControlRuntimeOptions) {
  const stateDir = policy.current().stateDir;
  const secrets = () => policy.knownSecrets();
  let lastRelayContactAt: number | undefined;
  const watchdog = new Watchdog({ relayCursor: () => {
    const cursor = store.getRelayCursor(relay.consumerId);
    if (!cursor) return undefined;
    const value = (() => { try { return JSON.parse(cursor.cursorValue) as unknown; } catch { return undefined; } })();
    const persisted = typeof value === "object" && value !== null && typeof (value as { persisted?: unknown }).persisted === "number" ? (value as { persisted: number }).persisted : undefined;
    const acknowledged = typeof value === "object" && value !== null && typeof (value as { acknowledged?: unknown }).acknowledged === "number" ? (value as { acknowledged: number }).acknowledged : undefined;
    return { consumerId: cursor.consumerId, receivedAt: cursor.receivedAt, persisted, acknowledged };
  }, relayLastContactAt: () => lastRelayContactAt, discordReady, hcExec, now,
    leaseMaintenance: { reapIdleLeases: () => executor.reapIdleLeases(), archiveStaleHibernatedLeases: () => executor.archiveStaleHibernatedLeases() } });
  const track = async <T>(source: string, operation: () => Promise<T>, failed: (result: T) => boolean = () => false) => {
    try {
      const result = await operation();
      if (failed(result)) watchdog.recordError(source);
      else watchdog.recordSuccess(source);
      return result;
    } catch (error) {
      if (!shutdown.signal.aborted) watchdog.recordError(source);
      throw error;
    }
  };
  const discordPort: ControlDiscordPort = { ...port, get opsChannelId() { return port.opsChannelId; },
    send: (...args) => track("Discord 投递", () => port.send(...args)),
    edit: (...args) => track("Discord 编辑", () => port.edit(...args)) };
  const runHerdr: typeof hcExec = args => track(`Herdr ${args[0]}`, () => hcExec(args));
  const requestGitHub: typeof github = (input, init) => track("GitHub HTTP", () => github(input, init), response => response.status >= 500 || response.status === 429);
  const eventTransport: RelayTransport = { ...relay,
    pull: (...args) => { lastRelayContactAt ??= now(); return track("Relay 拉取", () => relay.pull(...args)).then(result => { if (!args[2]?.aborted) lastRelayContactAt = now(); return result; }); },
    ack: (...args) => { lastRelayContactAt ??= now(); return track("Relay ACK", () => relay.ack(...args)).then(result => { if (!args[1]?.aborted) lastRelayContactAt = now(); return result; }); } };
  const executor = new HerdrExecutor({ store, stateDir, policy, hcExec: runHerdr, worktrees, now,
    onWorkUpdate: (event, inspection) => plane.onWorkUpdate(event, inspection).catch(error => report("工作状态通知失败", error, { component: "control_plane", workId: event.workId })),
    onGateOpened: event => plane.presentGate(event).catch(error => report("确认卡发送失败", error, { component: "control_plane", workId: event.work.workId, channelId: event.work.channelId, repo: event.work.repo })) });
  const plane: ControlPlane = new ControlPlane({ store, policy, executor, discord: discordPort, hcExec: runHerdr, health: snapshot, github: { fetcher: requestGitHub },
    githubAppCheck, audit: message => console.info(message), deploy: selfDeploy, shutdown, now, memory: () => memory, onError: error => report("控制面处理失败", error, { component: "control_plane" }) });
  const memory: ConversationPort = await openConversationMemory({ statePath: join(stateDir, "control-plane.sqlite3"), models, model, instructions,
    tools: () => plane.tools(), now, readBucket: bucketId => store.getBucket(bucketId),
    readHandoffEvents: (channelId, afterSeq) => store.listHandoffEventsAfter(channelId, afterSeq) }).catch(error => { throw new Error("无法打开 Pi Durable SQLite 状态", { cause: error }); });

  const readObject = createGitHubObjectReader(requestGitHub, undefined, true);
  const relatedPullRequests = createGitHubRelatedPullRequestReader(requestGitHub);
  const eventBus = new EventBus(store, eventTransport,
    () => policy.current().legacyWorkflows, {
      readObject, v2Workflows: () => new Map(policy.current().workflows.map(workflow => [workflow.repository, workflow])),
      readObjectV2: createV2ObjectReader({ readObject, resolveRepositoryId: async (repository, signal) => {
        const response = await requestGitHub(`https://api.github.com/repos/${repository}`, { signal });
        if (!response.ok) { await response.body?.cancel(); throw new Error(`repository_unavailable:${repository}`); }
        const identity = await response.json() as { full_name?: string; id?: number } | null;
        if (identity?.full_name?.toLowerCase() !== repository.toLowerCase() || typeof identity.id !== "number" || identity.id <= 0) throw new Error(`repository_identity_mismatch:${repository}`);
        return identity.id;
      } }).readObjectV2,
      async onObjectEvent(pointer, ref, state, signal) {
        const repository = ref.repository.fullName.toLowerCase();
        const number = ref.object.number;
        store.graph.observe(repository, number, state);
        if (state.kind !== "issue" || pointer.event !== "issues") return;
        const related = await relatedPullRequests.list(ref, { repository }, signal).catch(error => {
          if (!signal?.aborted) report("读取关联 PR 失败", error, { component: "event_bus", errorKey: "related_pr", level: "warn" });
          return [];
        });
        if (!related.length || signal?.aborted) return;
        store.atomic(() => {
          for (const pr of related) if (pr.snapshot) {
            store.graph.upsertGitHubObject({ repo: repository, kind: "pull_request", number: pr.number, ...pr.snapshot });
          }
          store.graph.upsertObjectLinks(repository, related.map(pr => ({ fromKind: "pull_request", fromId: pr.number,
            kind: "issue", number, relation: "refs", source: "timeline" })));
        });
      },
      flushDigests: () => plane.flushGitHubDigests(),
      routeV2: async intent => { await plane.onGitHubEvent(routedEvent(intent.pointer, intent.workflow, intent.state, intent.eventKey, intent.route, intent.commentBody, intent.changeSummary)); },
      readRecentObjects: createRecentGitHubObjectsReader(requestGitHub),
      pullRequestActivity: { ...createGitHubPullRequestActivityReaders(requestGitHub), isSelfAuthor },
      enqueueAnnouncement: (workflow, event) => plane.onGitHubEvent({ ...event, repository: workflow.repository.toLowerCase() }),
      secrets, onPending: (operation, id) => report(`事件总线待处理 (${operation})${operation === "relay" ? ` ${redactOutbound(id)}` : ""}`, undefined,
        { component: "event_bus", errorKey: `pending_${operation}`, level: "warn" }),
    }, now);
  const tick = () => {
    const current = policy.current();
    const channel = opsChannel(current);
    return watchdog.reportOnce(current, store, channel ? content => port.send(channel, { kind: "text", content }) : undefined);
  };
  return { executor, plane, memory, eventBus, watchdog, tick, track };
}

/** One composition root: policy, store, executor, control plane, event bus, watchdog, deploy, health and Discord. */
async function main() {
  const [flag, instancePath] = process.argv.slice(2);
  if (flag !== "--instance" || !instancePath || process.argv.length !== 4) throw new Error("用法：node discord_bot.ts --instance <私有实例配置>");
  const policy = await createPolicyProvider({ instancePath });
  const config = readNativeConfig(instancePath);
  const first = policy.current();
  const secrets = () => policy.knownSecrets();
  const state = openNativeState(first.stateDir);
  const store = controlStore = new ControlStore(state.directory, { knownSecrets: secrets });
  const events = new EventStore(store, first.relay.consumerId);
  const hcExec = async (args: readonly string[]) => (await exec("hc", args, { timeout: 15_000, signal: shutdown.signal })).stdout;
  const count = (table: string) => Number(store.db.prepare(`SELECT count(*) AS total FROM ${table}`).get()!.total);
  let discordReady = () => false;
  const snapshot = (): HealthSnapshot => ({ ok: true, ready: discordReady(), pid: process.pid, startedAt, release,
    worksCount: store.listActiveWorks().length, gatesCount: store.listOpenGates().length, frictionsCount: count("frictions"), runtimeVersion: 3 });
  healthServer = await startHealthServer({ ...first.webListener, getSnapshot: snapshot });

  const discord = client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent], allowedMentions: { parse: [] } });
  const port = createDiscordPort(discord, shutdown, () => opsChannel(policy.current()));
  const github = await openNativeGitHub(config, shutdown.signal, undefined, undefined, { cooldownStore: events.cooldownStore(),
    allowReadRepository: repo => {
      const current = policy.current();
      return current.legacyWorkflows.has(repo) || current.workflows.some(workflow => workflow.repository === repo);
    }, excludedAuthors: () => policy.current().excludedAuthors });
  const { models, modelRef } = await configureControlModels({ baseUrl: first.magpie.baseUrl, apiKey: resolveSecret(config.instance.magpie.secretRef), modelId: first.magpie.model });
  const selfDeploy = createSelfDeploy({ instance: config.instance, stateDir: state.directory,
    baseUrl: `http://${healthServer.host}:${healthServer.port}/`, signal: shutdown.signal, knownSecrets: secrets,
    redactSecrets: text => redactOutbound(text, secrets()), getPolicy: () => {
      const current = policy.current();
      const deploy = current.selfDeploy;
      if (!deploy) return;
      const group = current.approverGroups.get(deploy.operatorGroup);
      return { deploy, guildId: current.discord.guildId, channelIds: current.discord.channelIds,
        discordOperators: group?.discordUserIds ?? [], githubOperators: group?.githubUserIds ?? [], selfRepository: selfRepository(current) };
    }, find: port.findByMarker, send: port.send, onError: message => report(message) });
  const deploy: DeployInteractions | undefined = selfDeploy;

  const relay = createRelayTransport(first.relay.baseUrl, first.relay.consumerId, resolveSecret(config.instance.relay.secretRef));
  const { executor, plane, memory, eventBus, watchdog, tick, track } = await openControlRuntime({ store, policy, port, github, githubAppCheck: github.githubAppCheck, isSelfAuthor: github.isSelfAuthor,
    relay, hcExec, shutdown, snapshot, discordReady: () => discordReady(), selfDeploy, model: modelRef, models, instructions, report });
  discordReady = trackDiscordReadiness(discord, shutdown.signal, watchdog);
  conversation = memory;
  watchdog.start(shutdown.signal, tick);

  finishDiscord = listenDiscord(discord, { guildId: config.instance.discord.guildId, shutdown, controlPlane: plane,
    policy, deploy, onError: error => report("Discord 输入处理失败", error) });
  discord.on(Events.Error, error => { watchdog.recordError("Discord 网关"); report("Discord 客户端错误", error); });
  discord.once(Events.ClientReady, (ready) => {
    if (shutdown.signal.aborted) return;
    void selfDeploy?.monitor.scan();
    void registerCommands(ready, config.instance.discord.guildId, !!selfDeploy).catch(error => report("注册斜杠命令失败", error));
    void eventBus.run(shutdown.signal).catch(() => { report("事件总线循环退出"); process.exitCode = 1; stop(); });
    void (async () => { while (!shutdown.signal.aborted) { await track("工作轮询", async () => { await executor.reapIdleLeases(); await executor.pollActive(); }).catch(error => report("工作轮询失败", error, { component: "herdr_executor", errorKey: "poll" })); await sleep(5_000, undefined, { signal: shutdown.signal, ref: false }).catch(() => {}); } })();
    logReady();
  });
  try { await discord.login(resolveSecret(config.instance.discord.secretRef)); } catch (error) { throw new Error("Discord 登录失败", { cause: error }); }
}

if (import.meta.main) {
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  main().catch((error: unknown) => {
    if (!shutdown.signal.aborted) {
      const message = error instanceof Error && error.constructor === Error ? error.message : "Discord Bot 启动失败";
      const component = message.includes("Pi Durable SQLite") ? "conversation_memory" : message.includes("entrySkill") ? "native_config" : "discord_bot";
      report(message, error, { component, errorKey: "startup" });
      process.exitCode = 1;
    }
    stop();
  });
}
