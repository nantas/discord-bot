import { isAbsolute } from "node:path";
import { nativeConfigReader, trustedPath, type readNativeConfig, resolveSecret, type WorkflowV2 } from "./native_config.ts";
import type { Workflow } from "./durable_v2_types.ts";
import { defaultRegistryPath, discoverRegistryRepos } from "./repo_registry.ts";
import { redactOutbound } from "./text_redact.ts";

export type RepoSource = "workflow" | "registry" | "workflow+registry";

export type ChannelTriggerMode = "all_authorized" | "mention_only";

export type ChannelBindingPolicy =
  | { kind: "ops"; channelId: string; alias: string; operatorGroup: string; triggerMode: ChannelTriggerMode; dailyCutoffHourLocal: number }
  | { kind: "repo"; channelId: string; alias: string; repo: string; role: "primary" | "topic"; approverGroup: string; isThread?: true; parentChannelId?: string;
      triggerMode: ChannelTriggerMode; dailyCutoffHourLocal: number; allowCrossRepoRead: boolean };

/** One dispatchable repository: its trusted checkout, optional Discord binding and approval group. */
export interface RepoPolicy {
  /** Lowercase `owner/repo`, or the registry id when the remote cannot be derived. */
  repository: string;
  repoRoot: string;
  baseBranch: string | null;
  discordChannel: string | null;
  channelId: string | null;
  approverGroup: string | null;
  serviceIdentity: { actorId: string; githubApp: string } | null;
  routing: WorkflowV2["routing"] | null;
  configRevision: string | null;
  source: RepoSource;
  registryId: string | null;
}

export interface ApproverGroupPolicy { discordUserIds: readonly string[]; githubUserIds: readonly string[] }

export interface HerdrPolicy { hcBin: string; piBin: string; pollSeconds: number }

/** Immutable snapshot of every configuration layer. Secrets are reachable only through knownSecrets(). */
export interface ControlPolicy {
  loadedAt: string;
  instancePath: string;
  registryPath: string;
  workflowFiles: ReadonlyMap<string, string>;
  stateDir: string;
  trustedRoots: readonly string[];
  repos: ReadonlyMap<string, RepoPolicy>;
  workflows: readonly (WorkflowV2 & { configRevision: string })[];
  legacyWorkflows: ReadonlyMap<string, Workflow>;
  workflowDiscoveryMode: NativeConfigSnapshot["workflowDiscoveryMode"];
  ignoredInstanceWorkflowFiles: readonly string[];
  /** One binding per Discord channel id. */
  channels: ReadonlyMap<string, Readonly<ChannelBindingPolicy>>;
  approverGroups: ReadonlyMap<string, ApproverGroupPolicy>;
  relay: { baseUrl: string; consumerId: string };
  github: ReadonlyMap<string, { ghProfile: string }>;
  discord: { guildId: string; channelIds: ReadonlyMap<string, string> };
  magpie: { baseUrl: string; model: string };
  herdr: HerdrPolicy;
  /** Loopback listener for the health probe. */
  webListener: { host: string; port: number };
  selfDeploy: Readonly<NonNullable<NativeConfigSnapshot["instance"]["selfDeploy"]>> | null;
  /** Lowercase GitHub logins the Bot never echoes: its own identities and configured exclusions. */
  readonly excludedAuthors: readonly string[];
  readonly knownSecrets: readonly string[];
}

type NativeConfigSnapshot = ReturnType<typeof readNativeConfig>;

export type ReloadResult =
  | { ok: true; policy: ControlPolicy; reloadedAt: string }
  | { ok: false; error: string; policy: ControlPolicy };

export interface PolicyProviderOptions {
  instancePath: string;
  registryPath?: string;
  builtinConfigDir?: string;
  env?: NodeJS.ProcessEnv;
  resolveSecret?: (ref: string, env: NodeJS.ProcessEnv) => string;
  herdr?: Partial<HerdrPolicy>;
  now?: () => number;
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
  }
  return value;
}

function freezeMap<K, V>(entries: Iterable<[K, V]>) {
  return new Map([...entries].map(([key, value]) => [key, freeze(value)] as [K, V])) as ReadonlyMap<K, V>;
}

function safeError(error: unknown, secrets: readonly string[]) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "unknown";
  return redactOutbound(message, secrets).slice(0, 300);
}

/**
 * One live view over the instance file, control-plane defaults, workflow layers and the repository
 * registry. reload() builds a complete snapshot and swaps it in atomically; an invalid configuration
 * leaves the previous snapshot in place.
 */
export class PolicyProvider {
  private snapshot: ControlPolicy | undefined;
  #reader?: ReturnType<typeof nativeConfigReader>;
  private readonly options: PolicyProviderOptions;
  private readonly now: () => number;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(options: PolicyProviderOptions) {
    if (!isAbsolute(options.instancePath)) throw new Error("policy_instance_path_must_be_absolute");
    this.options = { ...options, env: options.env ?? process.env, resolveSecret: options.resolveSecret ?? resolveSecret,
      herdr: { hcBin: "hc", piBin: "pi", pollSeconds: 15, ...options.herdr } };
    this.now = options.now ?? Date.now;
  }

  /** Loads once and fails loudly when the first snapshot cannot be built. */
  static async create(options: PolicyProviderOptions): Promise<PolicyProvider> {
    const provider = new PolicyProvider(options);
    const first = await provider.reload();
    if (!first.ok) throw new Error(`policy_initial_load_failed: ${first.error}`);
    return provider;
  }

  current(): ControlPolicy {
    if (!this.snapshot) throw new Error("policy_not_loaded");
    return this.snapshot;
  }

  /** Evaluate staged non-secret files through the same loader, without publishing or reopening the host file. */
  preview(files: ReadonlyMap<string, string | null>): ControlPolicy {
    const { registryPath, knownSecrets, loadedAt } = this.current();
    const config = this.#reader!(files);
    const discovered = discoverRegistryRepos({ registryPath, includeDisabled: true }, files.get(registryPath) === null ? '{"repos":{}}' : files.get(registryPath) ?? undefined);
    return buildPolicy({ config, discovered, options: this.options, registryPath, secrets: knownSecrets, loadedAt });
  }

  reload(mode: "all" | "managed" = "all"): Promise<ReloadResult> {
    const run = this.queue.then(() => this.load(mode));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(mode: "all" | "managed"): Promise<ReloadResult> {
    const previous = this.snapshot;
    const secrets = previous?.knownSecrets ?? [];
    try {
      const reader = mode === "managed" ? this.#reader! : nativeConfigReader(this.options.instancePath, this.options);
      const config = reader();
      const registryPath = this.options.registryPath ?? defaultRegistryPath;
      const discovered = discoverRegistryRepos({ registryPath, includeDisabled: true });
      const secrets = mode === "managed" ? previous!.knownSecrets : this.resolveSecrets(config);
      const snapshot = buildPolicy({ config, discovered, options: this.options, registryPath, secrets, loadedAt: new Date(this.now()).toISOString() });
      this.#reader = reader;
      this.snapshot = snapshot;
      return { ok: true, policy: snapshot, reloadedAt: snapshot.loadedAt };
    } catch (error) {
      return { ok: false, error: safeError(error, secrets), policy: previous! };
    }
  }

  private resolveSecrets(config: NativeConfigSnapshot) {
    const env = this.options.env!;
    const resolve = this.options.resolveSecret!;
    const values = new Set<string>();
    for (const ref of [config.instance.discord.secretRef, config.instance.relay.secretRef, config.instance.magpie.secretRef]) {
      values.add(resolve(ref, env));
    }
    // Viewer and operator credentials are optional; an unresolved one only suppresses redaction coverage.
    for (const ref of [config.instance.web.secretRef, config.instance.web.operatorSecretRef]) {
      if (ref === undefined) continue;
      try { values.add(resolve(ref, env)); } catch { /* Optional credential. */ }
    }
    values.delete("");
    return [...values];
  }

  isDiscordApprover(discordUserId: string, group?: string): boolean {
    return isApprover(this.current().approverGroups, "discordUserIds", discordUserId, group);
  }

  isGithubApprover(githubUserId: string, group?: string): boolean {
    return isApprover(this.current().approverGroups, "githubUserIds", githubUserId, group);
  }

  resolveChannelBinding(channelId: string): ChannelBindingPolicy | undefined {
    return this.current().channels.get(channelId);
  }

  resolvePrimaryChannelForRepo(repo: string): Extract<ChannelBindingPolicy, { kind: "repo" }> | undefined {
    const id = this.current().repos.get(repo.toLowerCase())?.channelId;
    const binding = id ? this.resolveChannelBinding(id) : undefined;
    return binding?.kind === "repo" && binding.role === "primary" ? binding : undefined;
  }

  isAuthorizedInChannel(userId: string, channelId: string): boolean {
    return this.isAuthorizedForBinding(userId, this.resolveChannelBinding(channelId));
  }

  isAuthorizedForBinding(userId: string, binding: ChannelBindingPolicy | undefined): boolean {
    return !!binding && this.isDiscordApprover(userId, binding.kind === "ops" ? binding.operatorGroup : binding.approverGroup);
  }

  canReadRepoInChannel(userId: string, channelId: string, targetRepo: string): boolean {
    return this.canReadRepoForBinding(userId, this.resolveChannelBinding(channelId), targetRepo);
  }

  canReadRepoForBinding(userId: string, binding: ChannelBindingPolicy | undefined, targetRepo: string): boolean {
    const { channels, repos, approverGroups } = this.current();
    const target = repos.get(targetRepo.toLowerCase());
    if (!binding || !target || (binding.kind === "repo" && !binding.allowCrossRepoRead && binding.repo !== target.repository)) return false;
    if (target.approverGroup !== null && isApprover(approverGroups, "discordUserIds", userId, target.approverGroup)) return true;
    for (const channel of channels.values()) {
      if (channel.kind === "repo" && channel.repo === target.repository && isApprover(approverGroups, "discordUserIds", userId, channel.approverGroup)) return true;
      if (channel.kind === "ops" && isApprover(approverGroups, "discordUserIds", userId, channel.operatorGroup)) return true;
    }
    return false;
  }

  canWriteRepoInChannel(userId: string, channelId: string, targetRepo: string): boolean {
    return this.canWriteRepoForBinding(userId, this.resolveChannelBinding(channelId), targetRepo);
  }

  canWriteRepoForBinding(userId: string, binding: ChannelBindingPolicy | undefined, targetRepo: string): boolean {
    return binding?.kind === "repo" && binding.repo === targetRepo.toLowerCase()
      && this.isDiscordApprover(userId, binding.approverGroup);
  }

  /** Resolves the repository owned by a primary or topic channel. */
  resolveRepoForChannel(channelId: string, repoHint?: string): RepoPolicy | undefined {
    const binding = this.resolveChannelBinding(channelId);
    if (binding?.kind !== "repo" || (repoHint && binding.repo !== repoHint.trim().toLowerCase())) return undefined;
    return this.current().repos.get(binding.repo);
  }

  knownSecrets(): readonly string[] {
    return this.current().knownSecrets;
  }
}

function isApprover(groups: ReadonlyMap<string, ApproverGroupPolicy>, field: "discordUserIds" | "githubUserIds", userId: string, group?: string) {
  if (group !== undefined) return groups.get(group)?.[field].includes(userId) ?? false;
  for (const members of groups.values()) if (members[field].includes(userId)) return true;
  return false;
}

interface BuildInput {
  config: NativeConfigSnapshot;
  discovered: ReturnType<typeof discoverRegistryRepos>;
  options: PolicyProviderOptions;
  registryPath: string;
  secrets: readonly string[];
  loadedAt: string;
}

function buildPolicy({ config, discovered, options, registryPath, secrets, loadedAt }: BuildInput): ControlPolicy {
  const { instance } = config;
  const repos = new Map<string, RepoPolicy>();
  for (const workflow of [...config.workflows.values(), ...(config.v2Workflows?.values() ?? [])]) {
    repos.set(workflow.repository, {
      repository: workflow.repository, repoRoot: workflow.repoRoot, baseBranch: workflow.baseBranch ?? null,
      discordChannel: null, channelId: null,
      approverGroup: workflow.approval.approverGroup,
      serviceIdentity: "serviceIdentity" in workflow ? { ...workflow.serviceIdentity } : null,
      routing: "routing" in workflow ? workflow.routing : null, configRevision: workflow.configRevision,
      source: "workflow", registryId: null,
    });
  }
  for (const entry of discovered.repos) {
    if (!entry.botEnabled) continue;
    const key = entry.repository ?? entry.id.toLowerCase();
    // A registry entry joins its workflow by repository name or by the same trusted checkout.
    const existing = repos.get(key) ?? [...repos.values()].find(repo => repo.repoRoot === entry.canonicalPath)
      ?? (entry.repository ? repos.get(entry.repository) : undefined);
    if (existing) {
      Object.assign(existing, { source: "workflow+registry" as const, registryId: entry.id });
      continue;
    }
    repos.set(key, {
      repository: key, repoRoot: entry.canonicalPath, baseBranch: null, discordChannel: null, channelId: null, approverGroup: null,
      serviceIdentity: null, routing: null, configRevision: null, source: "registry", registryId: entry.id,
    });
  }
  for (const binding of config.channelBindings.values()) {
    if (binding.kind !== "repo") continue;
    const target = repos.get(binding.repo);
    if (!target) throw new Error("频道绑定的仓库未登记或已停用。");
    if (target.configRevision === null) {
      trustedPath(target.repoRoot, config.trustedRoots, "repoRoot");
      if (!target.approverGroup || binding.role === "primary") target.approverGroup = binding.approverGroup;
    }
    if (binding.role === "primary") {
      target.channelId = binding.channelId;
      target.discordChannel = binding.alias;
    }
  }
  const policy: ControlPolicy = {
    loadedAt,
    instancePath: options.instancePath,
    registryPath,
    workflowFiles: freezeMap(config.workflowFiles),
    stateDir: instance.stateDir,
    trustedRoots: [...config.trustedRoots],
    repos: freezeMap(repos),
    workflows: freeze([...(config.v2Workflows?.values() ?? [])]),
    legacyWorkflows: freezeMap(config.workflows),
    workflowDiscoveryMode: config.workflowDiscoveryMode ?? "directory",
    ignoredInstanceWorkflowFiles: freeze(config.ignoredInstanceWorkflowFiles ?? []),
    channels: freezeMap(config.channelBindings),
    approverGroups: freezeMap(Object.entries(instance.approverGroups).map(([name, group]) => [name, { ...group, discordUserIds: [...group.discordUserIds],
      githubUserIds: [...group.githubUserIds] }] as [string, ApproverGroupPolicy])),
    relay: freeze({ baseUrl: instance.relay.baseUrl, consumerId: instance.relay.consumerId }),
    github: freezeMap(Object.entries(instance.githubApps).map(([name, app]) => [name, { ...app }] as [string, { ghProfile: string }])),
    discord: { guildId: instance.discord.guildId, channelIds: freezeMap(Object.entries(instance.discord.channelIds)) },
    magpie: freeze({ baseUrl: instance.magpie.baseUrl, model: instance.magpie.model }),
    herdr: freeze({ hcBin: "hc", piBin: "pi", pollSeconds: 15, ...options.herdr }),
    webListener: freeze({ ...config.global.webListener }),
    selfDeploy: instance.selfDeploy ? freeze({ ...instance.selfDeploy }) : null,
    excludedAuthors: freeze([...new Set([
      ...(config.global?.discordPresentation?.excludeGithubAuthors ?? []),
      ...[...repos.values()].flatMap(repo => repo.serviceIdentity === null ? [] : [repo.serviceIdentity.actorId]),
    ].map(author => author.trim().toLowerCase()).filter(Boolean))].sort()),
    knownSecrets: secrets,
  };
  freeze(policy.discord);
  // Secrets stay reachable for redaction but never appear in JSON or default inspection output.
  Object.defineProperty(policy, "knownSecrets", { value: freeze([...secrets]), enumerable: false, writable: false, configurable: false });
  return Object.freeze(policy);
}

export async function createPolicyProvider(options: PolicyProviderOptions): Promise<PolicyProvider> {
  return PolicyProvider.create(options);
}
