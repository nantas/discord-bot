import { execFile, execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Workflow } from "./event_router.ts";
import { isGitBranchName, trustedPath } from "./native_config.ts";

export interface WorktreeProvider {
  path(workflow: Workflow, transactionId: string): string;
  ensure(workflow: Workflow, transactionId: string, workspace: string, allowCreate: boolean, signal?: AbortSignal): Promise<void>;
}

interface WorktreeOptions {
  wtBin?: string;
  trustFile?: string;
  worktreeParentOverride?: string;
}

const exec = promisify(execFile);
const temporaryRoots = ["/tmp", "/private/tmp", "/var/folders"];

export const GIT_ROUTING_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_NAMESPACE",
  "GIT_SUPER_PREFIX",
] as const;

export function stripGitRoutingEnv(env: NodeJS.ProcessEnv): void {
  for (const key of GIT_ROUTING_ENV_VARS) delete env[key];
}

function gitEnv() {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  stripGitRoutingEnv(env);
  return env;
}

function contains(parent: string, path: string) {
  const child = relative(parent, path);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function checkNonTemporary(path: string) {
  for (const root of temporaryRoots) {
    if (contains(root, path) || lstatSync(root, { throwIfNoEntry: false }) && contains(realpathSync.native(root), path)) {
      throw new Error("temporary_worktree_path");
    }
  }
}

function absolutePath(path: string) {
  const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  if (!isAbsolute(expanded) || /[\x00-\x1f]/.test(path) || path.split(sep).includes("..")) {
    throw new Error("invalid_worktree_path");
  }
  return normalize(expanded).replace(/\/$/, "") || sep;
}

function plannedRealpath(path: string): string {
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync.native(path);
  return join(plannedRealpath(dirname(path)), basename(path));
}

function checkedPath(path: string, roots: readonly string[]) {
  const literal = absolutePath(path);
  checkNonTemporary(literal);
  const canonical = plannedRealpath(literal);
  checkNonTemporary(canonical);
  if (!roots.some((root) => contains(root, canonical))) throw new Error("untrusted_worktree_path");
  return canonical;
}

// Match Pi 1.8.0's pathsEqual, including case folding on Windows.
function trustPathKey(path: string) {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function checkPiTrust(target: string, trustFile: string) {
  const raw = readFileSync(trustFile, "utf8");
  const entries: unknown = JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) throw new Error("invalid_worktree_trust");
  const trust: Record<string, boolean | null> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== true && value !== false && value !== null) throw new Error("invalid_worktree_trust");
    trust[key] = value;
  }
  const keys = Object.keys(trust);
  for (let directory = target; ; directory = dirname(directory)) {
    const path = trustPathKey(directory);
    // The first non-null decision for equivalent keys wins in Pi's key order.
    for (const key of keys) {
      if (trustPathKey(key) !== path) continue;
      if (trust[key] === true) return;
      if (trust[key] === false) throw new Error("untrusted_worktree_parent");
    }
    if (directory === dirname(directory)) break;
  }
  throw new Error("untrusted_worktree_parent");
}

function transactionBranch(id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("invalid_worktree_identity");
  return `durable/${id.slice(0, 12)}`;
}

export function gitWorktrees(roots: readonly string[], options: WorktreeOptions = {}): WorktreeProvider {
  const wt = options.wtBin ?? "wt";
  const trustFile = options.trustFile ?? join(homedir(), ".pi", "agent", "trust.json");

  function plan(repo: string, branch: string) {
    const run = (args: string[]) => JSON.parse(execFileSync(wt, args, {
      cwd: repo, env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000,
    }));
    const config = options.worktreeParentOverride === undefined ? run(["config", "show", "--format", "json"]) : undefined;
    const template: unknown = options.worktreeParentOverride === undefined
      ? config?.user?.config?.["worktree-path"] ?? config?.system?.config?.["worktree-path"]
      : `${options.worktreeParentOverride}/{{ branch | sanitize }}`;
    if (typeof template !== "string") throw new Error("worktree_path_not_configured");
    const prefix = template.split(/\{[{%#]/, 1)[0];
    absolutePath(prefix);
    const base = checkedPath(process.env.PI_WORKTREE_ROOT || (prefix.endsWith(sep) ? prefix : dirname(prefix)), roots);
    checkPiTrust(base, trustFile);
    const { result } = run(["step", "eval", "--format", "json", `{% set branch = "${branch}" %}${template}`]);
    if (typeof result !== "string") throw new Error("invalid_worktree_path");
    const workspace = checkedPath(result, roots);
    const parent = checkedPath(dirname(absolutePath(result)), roots);
    if (parent !== dirname(workspace) || !contains(base, parent) || workspace === repo) throw new Error("worktree_binding_changed");
    checkPiTrust(parent, trustFile);
    checkPiTrust(workspace, trustFile);
    return workspace;
  }

  async function git(cwd: string, args: string[], signal?: AbortSignal) {
    return (await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: gitEnv(), timeout: 30_000, signal })).stdout;
  }

  return {
    path(workflow, id) {
      return plan(trustedPath(workflow.repoRoot, roots, "repoRoot"), transactionBranch(id));
    },
    async ensure(workflow, id, workspace, allowCreate, signal) {
      signal?.throwIfAborted();
      const { baseBranch } = workflow;
      if (baseBranch !== undefined && !isGitBranchName(baseBranch)) throw new Error("invalid_worktree_base_branch");
      const branch = transactionBranch(id);
      const repo = trustedPath(workflow.repoRoot, roots, "repoRoot");
      const parent = dirname(workspace);
      const legacy = !allowCreate && basename(workspace) === id && basename(parent) === ".durable-worktrees";
      if (workspace === repo || allowCreate && workspace !== plan(repo, branch)) throw new Error("worktree_binding_changed");
      if (!legacy) {
        if (checkedPath(workspace, roots) !== workspace || checkedPath(parent, roots) !== parent) throw new Error("worktree_binding_changed");
        checkPiTrust(parent, trustFile);
        checkPiTrust(workspace, trustFile);
      }

      const registration = async () => (await git(repo, ["worktree", "list", "--porcelain", "-z"], signal))
        .split("\0\0").slice(1).map((record) => record.split("\0"))
        .find(([entry]) => entry === `worktree ${workspace}`);
      if (!lstatSync(workspace, { throwIfNoEntry: false })) {
        if (!allowCreate || await registration()) throw new Error("worktree_missing");
        // Pin Worktrunk to the checked path even if local configuration changes during creation.
        if (workspace.includes("{")) throw new Error("invalid_worktree_path");
        let base = "HEAD";
        if (baseBranch !== undefined) {
          const remoteRef = `refs/remotes/origin/${baseBranch}`;
          // Fetch dereferences a symbolic destination, which could move a local branch.
          const symbolic = await git(repo, ["symbolic-ref", "--quiet", "--no-recurse", remoteRef], signal).then(
            () => true, (error: unknown) => {
              signal?.throwIfAborted();
              if ((error as { code?: number | string }).code !== 1) throw new Error("worktree_base_ref_unavailable");
              return false;
            });
          if (symbolic) throw new Error("worktree_base_ref_unavailable");
          try {
            // Require a configured remote because Git also accepts a relative path here.
            await git(repo, ["remote", "get-url", "origin"], signal);
            // Fetch only the explicit destination, independent of the remote fetch configuration.
            await git(repo, ["fetch", "--no-tags", "--refmap=", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head",
              "--", "origin", `+refs/heads/${baseBranch}:${remoteRef}`], signal);
          } catch {
            signal?.throwIfAborted();
            throw new Error("worktree_base_fetch_failed");
          }
          try {
            base = (await git(repo, ["rev-parse", "--verify", "--end-of-options", `${remoteRef}^{commit}`], signal)).trimEnd();
          } catch {
            signal?.throwIfAborted();
            throw new Error("worktree_base_commit_unavailable");
          }
          if (!/^[a-f0-9]{40}$/.test(base)) throw new Error("worktree_base_commit_unavailable");
        }
        mkdirSync(parent, { mode: 0o700, recursive: true });
        if (trustedPath(parent, roots, "worktree") !== parent) throw new Error("worktree_binding_changed");
        const { stdout } = await exec(wt, ["switch", "--create", branch, "--base", base, "--no-cd", "--format", "json",
          "--no-hooks", "--config-set", `worktree-path=${JSON.stringify(workspace)}`], { cwd: repo, env: gitEnv(), timeout: 30_000, signal });
        const result = JSON.parse(stdout);
        if (typeof result.path !== "string" || !isAbsolute(result.path) || checkedPath(result.path, roots) !== workspace ||
          checkedPath(dirname(result.path), roots) !== parent || result.branch !== branch) throw new Error("worktree_binding_changed");
      }
      const registered = await registration();
      if (!registered || allowCreate && !registered.includes(`branch refs/heads/${branch}`)) throw new Error("worktree_binding_changed");
      const common = await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal);
      if (trustedPath(parent, roots, "worktree") !== parent || trustedPath(workspace, roots, "worktree") !== workspace ||
        realpathSync.native((await git(workspace, ["rev-parse", "--show-toplevel"], signal)).trimEnd()) !== workspace ||
        realpathSync.native((await git(workspace, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal)).trimEnd()) !==
          realpathSync.native(common.trimEnd())) throw new Error("worktree_binding_changed");
      if (!legacy) {
        checkPiTrust(parent, trustFile);
        checkPiTrust(workspace, trustFile);
      }
    },
  };
}
