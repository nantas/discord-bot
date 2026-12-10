import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRepositoryName, readNativeConfig, type AnyWorkflow, type NativeConfig, type WorkflowV2 } from "./native_config.ts";
import {
  defaultRegistryPath, discoverRegistryRepos, removeRegistryRepo, setRegistryRepoBotEnabled, upsertRegistryRepo,
  workflowSlug, writeWorkflowFileAtomic, type SkippedRegistryEntry,
} from "./repo_registry.ts";

/**
 * Identity of whoever asked for a control-plane change. Only a Discord operator can authorize a
 * mutation; GitHub events and unknown origins are refused even when they name an operator's id.
 */
export type SelfOpsActor = { source: "discord_operator"; discordUserId: string } | { source: "github_event" | "unknown"; discordUserId?: string };

export type ControlPlaneRepoInfo = {
  /** Registry id, or null for a repository known only through a workflow file. */
  id: string | null;
  /** Canonical `owner/repo`, from the workflow when one matches and otherwise from the Git remote. */
  repository: string | null;
  canonicalPath: string;
  /** A workflow-only repository has no registry switch and is therefore always enabled. */
  botEnabled: boolean;
  hasAgentsMd: boolean;
  configuredWorkflow: boolean;
  discordChannel: string | null;
  channelId: string | null;
};

export function discoverControlPlaneRepos(input: {
  config: NativeConfig;
  registryPath?: string;
  includeDisabled?: boolean;
  onWarning?: (code: string) => void;
}): { repos: ControlPlaneRepoInfo[]; skipped: SkippedRegistryEntry[] } {
  const { config, onWarning } = input;
  const byRepository = new Map<string, AnyWorkflow>();
  const byRoot = new Map<string, AnyWorkflow>();
  const workflows = [...(config.v2Workflows?.values() ?? []), ...config.workflows.values()];
  for (const workflow of workflows) {
    byRepository.set(workflow.repository, workflow);
    const root = canonicalDirectory(workflow.repoRoot) ?? workflow.repoRoot;
    if (!byRoot.has(root)) byRoot.set(root, workflow);
  }

  // Every registry entry takes part in the merge, so a workflow can never re-enable a repository
  // that the registry explicitly disabled. Callers filter disabled entries out of the result.
  const { repos, skipped } = discoverRegistryRepos({ registryPath: input.registryPath, includeDisabled: true, onWarning });
  const matched = new Set<AnyWorkflow>();
  const info: ControlPlaneRepoInfo[] = repos.map((repo) => {
    // A registered directory is matched to its workflow by repository name or by canonical root.
    const workflow = (repo.repository !== null ? byRepository.get(repo.repository) : undefined) ?? byRoot.get(repo.canonicalPath);
    if (workflow) matched.add(workflow);
    return {
      id: repo.id,
      repository: workflow?.repository ?? repo.repository,
      canonicalPath: repo.canonicalPath,
      botEnabled: repo.botEnabled,
      hasAgentsMd: repo.hasAgentsMd,
      configuredWorkflow: workflow !== undefined,
      discordChannel: workflow?.discordChannel ?? null,
      channelId: workflow ? config.instance.discord.channelIds[workflow.discordChannel] ?? null : null,
    };
  });
  for (const workflow of workflows) {
    if (matched.has(workflow)) continue;
    const root = canonicalDirectory(workflow.repoRoot) ?? workflow.repoRoot;
    info.push({
      id: null,
      repository: workflow.repository,
      canonicalPath: root,
      botEnabled: true,
      hasAgentsMd: isRegularFile(join(root, "AGENTS.md")),
      configuredWorkflow: true,
      discordChannel: workflow.discordChannel,
      channelId: config.instance.discord.channelIds[workflow.discordChannel] ?? null,
    });
  }
  if (input.includeDisabled === true) return { repos: info, skipped };
  return { repos: info.filter((repo) => repo.id === null || repo.botEnabled), skipped: skipped.filter((entry) => entry.botEnabled) };
}

export type OperatorSelfOpsDeps = {
  getConfig: () => NativeConfig;
  instancePath: string;
  registryPath?: string;
  builtinConfigDir?: string;
  /** Fallback when the instance declares no `selfDeploy.operatorGroup`. */
  operatorGroup?: string;
  onReloadConfig?: (next: NativeConfig) => void | Promise<void>;
  onWarning?: (code: string) => void;
};

function canonicalDirectory(path: string): string | undefined {
  try {
    const canonical = realpathSync.native(path);
    return statSync(canonical).isDirectory() ? canonical : undefined;
  } catch {
    return undefined;
  }
}

function isRegularFile(path: string) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function insideRoots(canonical: string, roots: readonly string[]) {
  return roots.some((root) => {
    const child = relative(root, canonical);
    return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
  });
}

/** Throws before any mutation unless the actor is a Discord member of the configured operator group. */
export function assertAuthorizedOperator(config: NativeConfig, actor: SelfOpsActor, operatorGroup?: string) {
  const group = config.instance.selfDeploy?.operatorGroup ?? operatorGroup;
  const members = group ? config.instance.approverGroups[group]?.discordUserIds : undefined;
  if (actor?.source !== "discord_operator" || !actor.discordUserId || !members?.includes(actor.discordUserId)) {
    throw new Error("operator_authorization_required");
  }
}

// One write queue per canonical instance path, shared by every operator object that targets the
// same instance, so a slow consumer can never let a later write interleave with an earlier rollback.
const instanceQueues = new Map<string, Promise<unknown>>();

function queueKey(instancePath: string) {
  try {
    return realpathSync.native(resolve(instancePath));
  } catch {
    return resolve(instancePath);
  }
}

export function createOperatorSelfOps(deps: OperatorSelfOpsDeps) {
  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const key = queueKey(deps.instancePath);
    const run = (instanceQueues.get(key) ?? Promise.resolve()).then(task, task);
    const settled = run.catch(() => {});
    instanceQueues.set(key, settled);
    void settled.then(() => { if (instanceQueues.get(key) === settled) instanceQueues.delete(key); });
    return run;
  }
  function discover(includeDisabled?: boolean) {
    return discoverControlPlaneRepos({ config: deps.getConfig(), registryPath: deps.registryPath, includeDisabled, onWarning: deps.onWarning });
  }
  function authorize(actor: SelfOpsActor) {
    assertAuthorizedOperator(deps.getConfig(), actor, deps.operatorGroup);
  }
  const registryPath = () => deps.registryPath ?? defaultRegistryPath;

  return {
    listRepos(options: { includeDisabled?: boolean } = {}) {
      return discover(options.includeDisabled);
    },

    setRepoBot(input: { actor: SelfOpsActor; repoId: string; enabled: boolean }) {
      return exclusive(async () => {
        authorize(input.actor);
        const entry = setRegistryRepoBotEnabled(registryPath(), input.repoId, input.enabled);
        return { entry, ...discover(true) };
      });
    },

    upsertRepo(input: { actor: SelfOpsActor; repoId: string; repoPath: string; bot?: boolean }) {
      return exclusive(async () => {
        authorize(input.actor);
        const canonical = canonicalDirectory(input.repoPath);
        if (canonical === undefined || !insideRoots(canonical, deps.getConfig().trustedRoots)) throw new Error("untrusted_repo_path");
        const entry = upsertRegistryRepo(registryPath(), input.repoId, input.repoPath, { bot: input.bot });
        return { entry, ...discover(true) };
      });
    },

    removeRepo(input: { actor: SelfOpsActor; repoId: string }) {
      return exclusive(async () => {
        authorize(input.actor);
        removeRegistryRepo(registryPath(), input.repoId);
        return discover(true);
      });
    },

    /** Writes an instance workflow override, then reloads. A failed reload restores the previous file. */
    upsertWorkflow(input: { actor: SelfOpsActor; workflow: WorkflowV2 }) {
      return exclusive(() => upsertWorkflow(input));
    },
  };

  async function upsertWorkflow(input: { actor: SelfOpsActor; workflow: WorkflowV2 }) {
    authorize(input.actor);
    const config = deps.getConfig();
    const { workflow } = input;
    if (!workflow || workflow.version !== 2 || !isRepositoryName(workflow.repository)) throw new Error("workflow_invalid");
    const root = canonicalDirectory(workflow.repoRoot);
    if (root === undefined || !insideRoots(root, config.trustedRoots)) throw new Error("untrusted_repo_path");
    if (!Object.hasOwn(config.instance.discord.channelIds, workflow.discordChannel)) throw new Error("workflow_channel_unknown");
    if (!Object.hasOwn(config.instance.approverGroups, workflow.approval.approverGroup)) throw new Error("workflow_approver_group_unknown");
    if (!Object.hasOwn(config.instance.githubApps, workflow.serviceIdentity.githubApp)) throw new Error("workflow_github_app_unknown");

    const instanceDir = dirname(deps.instancePath);
    const canonicalInstanceDir = canonicalDirectory(instanceDir);
    if (canonicalInstanceDir === undefined) throw new Error("instance_dir_invalid");
    const workflowsDir = join(canonicalInstanceDir, "workflows");
    assertWorkflowDirectory(workflowsDir);
    const repository = workflow.repository.toLowerCase();
    // The instance layer may already define this repository under an operator-chosen file name. Two
    // files for one repository in a layer conflict, so the file the running configuration actually
    // loaded for it is updated in place. Discovery mode loads every file in the directory, and an
    // explicit `workflowConfigs` list is the only other source, so no directory scan is needed.
    const target = loadedWorkflowFile(config.instance.workflowConfigs, workflowsDir, repository)
      ?? join(workflowsDir, `${workflowSlug(repository)}.json`);
    const link = lstatSync(target, { throwIfNoEntry: false });
    const previous = link?.isFile() ? readFileSync(target, "utf8") : undefined;
    if (previous === undefined) mkdirSync(workflowsDir, { mode: 0o700, recursive: true });
    const written = writeWorkflowFileAtomic(target, workflow);
    try {
      const next = readNativeConfig(deps.instancePath, { builtinConfigDir: deps.builtinConfigDir });
      const loaded = next.v2Workflows?.get(repository);
      // An instance that lists `workflowConfigs` explicitly never discovers a new file by
      // convention; a write that the running configuration did not pick up is not a success.
      const canonicalWritten = realpathSync.native(written);
      // JSON normalization drops optional fields that were passed as explicit `undefined`.
      const expected = JSON.parse(JSON.stringify({ ...workflow, repository, repoRoot: root }));
      if (!next.instance.workflowConfigs.includes(canonicalWritten) || !loaded
        || !isDeepStrictEqual(JSON.parse(JSON.stringify(omitRevision(loaded))), expected)) {
        throw new Error("workflow_override_not_loaded");
      }
      await deps.onReloadConfig?.(next);
      return { path: written, config: next };
    } catch (error) {
      // Never leave a workflow on disk that the running configuration could not load.
      try {
        rollback(written, previous);
      } catch (rollbackError) {
        throw rollbackError;
      }
      throw error;
    }
  }
}

function omitRevision({ configRevision, ...workflow }: WorkflowV2 & { configRevision: string }): WorkflowV2 {
  return workflow;
}

/** Refuses a linked or non-directory `workflows/` layer before anything enumerates or writes it. */
function assertWorkflowDirectory(directory: string) {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) throw new Error("workflow_path_invalid");
}

const settingsFile = /^settings.*\.json$/;

/**
 * The loaded workflow file under `directory` (a plain regular file, never `settings*.json`) that
 * defines `repository`. Only files the running configuration actually loaded are considered, so an
 * inactive sibling never wins over the effective one.
 */
function loadedWorkflowFile(loaded: readonly string[], directory: string, repository: string) {
  for (const path of loaded) {
    if (dirname(path) !== directory || settingsFile.test(basename(path))) continue;
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { repository?: unknown };
      if (typeof parsed?.repository === "string" && parsed.repository.toLowerCase() === repository) return path;
    } catch { /* An unreadable file is left to readNativeConfig to report. */ }
  }
  return undefined;
}

/** Restores `previous` over `target` atomically, or removes a newly created file. Never silent. */
function rollback(target: string, previous: string | undefined) {
  const temp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    if (previous === undefined) {
      unlinkSync(target);
      return;
    }
    writeFileSync(temp, previous, { mode: 0o600, flag: "wx" });
    renameSync(temp, target);
  } catch (cause) {
    try { unlinkSync(temp); } catch { /* The temp file may never have been created. */ }
    throw new Error("workflow_rollback_failed", { cause });
  }
}
