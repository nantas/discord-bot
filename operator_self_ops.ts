import { lstatSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isRepositoryName, readNativeConfig, type AnyWorkflow, type NativeConfig, type WorkflowV2 } from "./native_config.ts";
import {
  defaultRegistryPath, discoverRegistryRepos, removeRegistryRepo, setRegistryRepoBotEnabled, upsertRegistryRepo,
  workflowSlug, writeInstanceWorkflowOverride, type SkippedRegistryEntry,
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

  const { repos, skipped } = discoverRegistryRepos({ registryPath: input.registryPath, includeDisabled: input.includeDisabled, onWarning });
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
  return { repos: info, skipped };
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

export function createOperatorSelfOps(deps: OperatorSelfOpsDeps) {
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

    async setRepoBot(input: { actor: SelfOpsActor; repoId: string; enabled: boolean }) {
      authorize(input.actor);
      const entry = setRegistryRepoBotEnabled(registryPath(), input.repoId, input.enabled);
      return { entry, ...discover(true) };
    },

    async upsertRepo(input: { actor: SelfOpsActor; repoId: string; repoPath: string; bot?: boolean }) {
      authorize(input.actor);
      const canonical = canonicalDirectory(input.repoPath);
      if (canonical === undefined || !insideRoots(canonical, deps.getConfig().trustedRoots)) throw new Error("untrusted_repo_path");
      const entry = upsertRegistryRepo(registryPath(), input.repoId, input.repoPath, { bot: input.bot });
      return { entry, ...discover(true) };
    },

    async removeRepo(input: { actor: SelfOpsActor; repoId: string }) {
      authorize(input.actor);
      removeRegistryRepo(registryPath(), input.repoId);
      return discover(true);
    },

    /** Writes an instance workflow override, then reloads. A failed reload restores the previous file. */
    async upsertWorkflow(input: { actor: SelfOpsActor; workflow: WorkflowV2 }) {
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
      const target = join(canonicalDirectory(instanceDir) ?? instanceDir, "workflows", `${workflowSlug(workflow.repository.toLowerCase())}.json`);
      const link = lstatSync(target, { throwIfNoEntry: false });
      const previous = link?.isFile() ? readFileSync(target, "utf8") : undefined;
      const written = writeInstanceWorkflowOverride(instanceDir, workflow);
      try {
        const next = readNativeConfig(deps.instancePath, { builtinConfigDir: deps.builtinConfigDir });
        await deps.onReloadConfig?.(next);
        return { path: written, config: next };
      } catch (error) {
        // Never leave a workflow on disk that the running configuration could not load.
        try {
          unlinkSync(written);
          if (previous !== undefined) {
            const restore = `${target}.rollback`;
            writeFileSync(restore, previous, { mode: 0o600 });
            renameSync(restore, target);
          }
        } catch { /* The rejected override is already removed; nothing more can be undone. */ }
        throw error;
      }
    },
  };
}
