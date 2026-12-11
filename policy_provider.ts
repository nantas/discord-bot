import { isAbsolute } from "node:path";
import { readNativeConfig, resolveSecret, type WorkflowV2 } from "./native_config.ts";
import type { Workflow } from "./durable_v2_types.ts";
import { defaultRegistryPath, discoverRegistryRepos } from "./repo_registry.ts";
import { redactOutbound } from "./text_redact.ts";

export type RepoSource = "workflow" | "registry" | "workflow+registry";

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
  stateDir: string;
  trustedRoots: readonly string[];
  repos: ReadonlyMap<string, RepoPolicy>;
  workflows: readonly (WorkflowV2 & { configRevision: string })[];
  legacyWorkflows: ReadonlyMap<string, Workflow>;
  /** Discord channel id to the repositories bound to it. */
  channels: ReadonlyMap<string, readonly string[]>;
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

  reload(): Promise<ReloadResult> {
    const run = this.queue.then(() => this.load());
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<ReloadResult> {
    const previous = this.snapshot;
    const secrets = previous?.knownSecrets ?? [];
    try {
      const config = readNativeConfig(this.options.instancePath, { builtinConfigDir: this.options.builtinConfigDir });
      const registryPath = this.options.registryPath ?? defaultRegistryPath;
      const discovered = discoverRegistryRepos({ registryPath, includeDisabled: true });
      const secrets = this.resolveSecrets(config);
      const snapshot = buildPolicy({ config, discovered, options: this.options, registryPath, secrets, loadedAt: new Date(this.now()).toISOString() });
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

  /** A hint selects its repository when it is unbound or bound to this channel; without one the channel must be unambiguous. */
  resolveRepoForChannel(channelId: string, repoHint?: string): RepoPolicy | undefined {
    const { repos, channels } = this.current();
    if (repoHint) {
      const repo = repos.get(repoHint.trim().toLowerCase());
      return repo && (repo.channelId === null || repo.channelId === channelId) ? repo : undefined;
    }
    const bound = channels.get(channelId) ?? [];
    return bound.length === 1 ? repos.get(bound[0]!) : undefined;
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
      discordChannel: workflow.discordChannel, channelId: instance.discord.channelIds[workflow.discordChannel] ?? null,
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
  const channels = new Map<string, string[]>();
  for (const repo of repos.values()) {
    if (repo.channelId === null) continue;
    channels.set(repo.channelId, [...(channels.get(repo.channelId) ?? []), repo.repository].sort());
  }
  const policy: ControlPolicy = {
    loadedAt,
    instancePath: options.instancePath,
    registryPath,
    stateDir: instance.stateDir,
    trustedRoots: [...config.trustedRoots],
    repos: freezeMap(repos),
    workflows: freeze([...(config.v2Workflows?.values() ?? [])]),
    legacyWorkflows: freezeMap(config.workflows),
    channels: freezeMap([...channels].map(([id, list]) => [id, [...list]] as [string, readonly string[]])),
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
