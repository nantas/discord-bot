import { execFile, execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Workflow } from "./event_router.ts";
import { isGitBranchName, trustedPath } from "./native_config.ts";

export type WorktreeCleanupResult = { status: "removed" } | { status: "blocked"; reason: string } | { status: "unavailable"; reason?: string };

export interface WorktreeProvider {
  path(workflow: Workflow, transactionId: string): string;
  ensure(workflow: Workflow, transactionId: string, workspace: string, allowCreate: boolean, signal?: AbortSignal): Promise<void>;
  cleanup?(workflow: Workflow, transactionId: string, workspace: string, signal?: AbortSignal): Promise<WorktreeCleanupResult>;
}

interface WorktreeOptions {
  wtBin?: string;
  trustFile?: string;
  worktreeParentOverride?: string;
}

const exec = promisify(execFile);
const temporaryRoots = ["/tmp", "/private/tmp", "/var/folders"];

function gitEnv() {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete env[key];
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

class CleanupBlocked extends Error {}
class WorktrunkUnavailable extends Error {}

const objectId = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const operationFiles = ["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer"];
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

export function gitWorktrees(roots: readonly string[], options: WorktreeOptions = {}): WorktreeProvider & Required<Pick<WorktreeProvider, "cleanup">> {
  const wt = options.wtBin ?? "wt";
  const trustFile = options.trustFile ?? join(homedir(), ".pi", "agent", "trust.json");
  const planConfig = ["config", "show", "--format", "json"];

  function planEvaluation(repo: string, branch: string, configOutput: string | undefined) {
    const config = configOutput === undefined ? undefined : JSON.parse(configOutput);
    const template: unknown = options.worktreeParentOverride === undefined
      ? config?.user?.config?.["worktree-path"] ?? config?.system?.config?.["worktree-path"]
      : `${options.worktreeParentOverride}/{{ branch | sanitize }}`;
    if (typeof template !== "string") throw new Error("worktree_path_not_configured");
    const prefix = template.split(/\{[{%#]/, 1)[0];
    absolutePath(prefix);
    const base = checkedPath(process.env.PI_WORKTREE_ROOT || (prefix.endsWith(sep) ? prefix : dirname(prefix)), roots);
    checkPiTrust(base, trustFile);
    return {
      args: ["step", "eval", "--format", "json", `{% set branch = "${branch}" %}${template}`],
      workspace(output: string) {
        const { result } = JSON.parse(output);
        if (typeof result !== "string") throw new Error("invalid_worktree_path");
        const workspace = checkedPath(result, roots);
        const parent = checkedPath(dirname(absolutePath(result)), roots);
        if (parent !== dirname(workspace) || !contains(base, parent) || workspace === repo) throw new Error("worktree_binding_changed");
        checkPiTrust(parent, trustFile);
        checkPiTrust(workspace, trustFile);
        return workspace;
      },
    };
  }

  function plan(repo: string, branch: string) {
    const run = (args: string[]) => execFileSync(wt, args, {
      cwd: repo, env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000,
    });
    const evaluation = planEvaluation(repo, branch, options.worktreeParentOverride === undefined ? run(planConfig) : undefined);
    return evaluation.workspace(run(evaluation.args));
  }

  async function cleanupPlan(repo: string, branch: string, signal?: AbortSignal) {
    const run = async (args: string[]) => {
      try { return (await exec(wt, args, { cwd: repo, env: gitEnv(), timeout: 5_000, signal })).stdout; }
      catch { signal?.throwIfAborted(); throw new WorktrunkUnavailable(); }
    };
    const evaluation = planEvaluation(repo, branch, options.worktreeParentOverride === undefined ? await run(planConfig) : undefined);
    return evaluation.workspace(await run(evaluation.args));
  }

  async function git(cwd: string, args: string[], signal?: AbortSignal) {
    return (await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: gitEnv(), timeout: 30_000, signal })).stdout;
  }

  async function clean(workflow: Workflow, id: string, workspace: string, signal?: AbortSignal): Promise<WorktreeCleanupResult> {
    signal?.throwIfAborted();
    let repo: string;
    let branch: string;
    let legacy: boolean;
    const { baseBranch } = workflow;
    if (baseBranch !== undefined && !isGitBranchName(baseBranch)) return { status: "blocked", reason: "invalid_base_branch" };
    try {
      repo = trustedPath(workflow.repoRoot, roots, "repoRoot");
      branch = transactionBranch(id);
      if (workspace === repo) return { status: "blocked", reason: "main_worktree" };
      legacy = basename(workspace) === id && basename(dirname(workspace)) === ".durable-worktrees";
      const literal = absolutePath(workspace);
      const canonical = legacy ? plannedRealpath(literal) : checkedPath(literal, roots);
      if (canonical !== workspace || !roots.some((root) => contains(root, canonical))) throw new Error();
      if (!legacy && (basename(workspace) !== branch.replace("/", "-") || await cleanupPlan(repo, branch, signal) !== workspace)) {
        return { status: "blocked", reason: "unmanaged_worktree" };
      }
    } catch (error) {
      signal?.throwIfAborted();
      return error instanceof WorktrunkUnavailable
        ? { status: "unavailable", reason: "worktrunk_unavailable" }
        : { status: "blocked", reason: "untrusted_worktree" };
    }

    const ref = `refs/heads/${branch}`;
    const sameWorkspace = (path: string) => {
      if (path === workspace) return true;
      try { return plannedRealpath(path) === workspace; }
      catch (error) {
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
        throw error;
      }
    };
    const run = (args: string[], cwd = repo) => git(cwd, ["--no-replace-objects", "-c", "core.fsmonitor=false", ...args], signal);
    const worktrees = async () => {
      const output = await run(["worktree", "list", "--porcelain", "-z"]);
      if (!output.endsWith("\0\0")) throw new Error();
      return output.slice(0, -2).split("\0\0").map((record) => {
        const [entry, ...fields] = record.split("\0");
        if (!entry.startsWith("worktree ") || !isAbsolute(entry.slice(9))) throw new Error();
        return { path: entry.slice(9), fields, branch: fields.find((value) => value.startsWith("branch "))?.slice(7),
          head: fields.find((value) => value.startsWith("HEAD "))?.slice(5) };
      });
    };
    const refSha = async (name: string) => {
      const refs = await run(["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", name]);
      for (const line of refs.trimEnd().split("\n")) {
        const [candidate, sha, symbolic] = line.split("\0");
        if (candidate !== name) continue;
        if (!objectId.test(sha) || symbolic !== "") throw new CleanupBlocked("unexpected_ref");
        return sha;
      }
      // for-each-ref omits dangling symbolic refs, which still occupy the name.
      try { await run(["symbolic-ref", "--quiet", "--no-recurse", name]); }
      catch (error) {
        signal?.throwIfAborted();
        if ((error as { code?: number }).code === 1) return undefined;
        throw error;
      }
      throw new CleanupBlocked("unexpected_ref");
    };
    const commit = async (cwd: string, revision: string) => {
      const sha = (await run(["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`], cwd)).trimEnd();
      if (!objectId.test(sha)) throw new Error();
      return sha;
    };
    const gitDirectory = async (cwd: string, option: "--git-dir" | "--git-common-dir") =>
      realpathSync.native((await run(["rev-parse", "--path-format=absolute", option], cwd)).trimEnd());
    const checkOperation = (gitDir: string) => {
      if (operationFiles.some((file) => exists(join(gitDir, file)))) throw new CleanupBlocked("worktree_in_progress");
    };
    const pointsToWorkspace = (gitDir: string) => {
      const pointer = join(gitDir, "gitdir");
      return lstatSync(pointer, { throwIfNoEntry: false })?.isFile() &&
        resolve(gitDir, readFileSync(pointer, "utf8").trimEnd()) === join(workspace, ".git");
    };
    const checkPresent = async (common: string) => {
      if (trustedPath(workspace, roots, "worktree") !== workspace ||
        realpathSync.native((await run(["rev-parse", "--show-toplevel"], workspace)).trimEnd()) !== workspace ||
        await gitDirectory(workspace, "--git-common-dir") !== common) throw new CleanupBlocked("worktree_binding_changed");
      const gitDir = await gitDirectory(workspace, "--git-dir");
      if (dirname(gitDir) !== join(common, "worktrees") || !pointsToWorkspace(gitDir)) throw new CleanupBlocked("worktree_binding_changed");
      // Check Git operation state even if an unfinished operation has left the tree clean.
      checkOperation(gitDir);
      if (await run(["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], workspace)) {
        throw new CleanupBlocked("dirty_worktree");
      }
      const headRef = (await run(["rev-parse", "--symbolic-full-name", "HEAD"], workspace)).trimEnd();
      if (headRef !== "HEAD" && headRef !== ref) throw new CleanupBlocked("unexpected_branch");
      return commit(workspace, "HEAD");
    };
    const checkMissing = async (common: string, head: string) => {
      // Check the missing worktree's own Git metadata before removing its registration.
      const parent = join(common, "worktrees");
      const candidates = readdirSync(parent, { withFileTypes: true }).filter((entry) => entry.isDirectory())
        .map(({ name }) => join(parent, name)).filter(pointsToWorkspace);
      if (candidates.length !== 1) throw new CleanupBlocked("worktree_binding_changed");
      checkOperation(candidates[0]);
      const staged = await run(["--git-dir", candidates[0], "diff", "--cached", "--name-only", "--no-ext-diff", head, "--"]);
      if (staged) throw new CleanupBlocked("dirty_worktree");
    };

    try {
      const entries = await worktrees();
      if (sameWorkspace(entries[0].path)) throw new CleanupBlocked("main_worktree");
      const registered = entries.slice(1).filter((entry) => sameWorkspace(entry.path));
      if (registered.length > 1 || registered.length && registered[0].path !== workspace) throw new CleanupBlocked("worktree_binding_changed");
      const entry = registered[0];
      const present = exists(workspace);
      if (present && !entry) throw new CleanupBlocked("unregistered_worktree");
      let head: string | undefined;
      let common: string | undefined;
      if (entry) {
        if (entry.fields.some((field) => /^locked(?: |$)/.test(field))) throw new CleanupBlocked("locked_worktree");
        if (entry.branch !== ref && (entry.branch !== undefined || !entry.fields.includes("detached"))) {
          throw new CleanupBlocked("unexpected_branch");
        }
        if (!entry.head || !objectId.test(entry.head)) throw new CleanupBlocked("worktree_binding_changed");
        common = await gitDirectory(repo, "--git-common-dir");
        if (present) head = await checkPresent(common);
        else {
          if (!entry.fields.some((field) => /^prunable(?: |$)/.test(field))) throw new CleanupBlocked("worktree_binding_changed");
          await checkMissing(common, entry.head);
          head = entry.head;
        }
        if (head !== entry.head) throw new CleanupBlocked("worktree_binding_changed");
      }
      const verifiedBranchSha = await refSha(ref);
      if (!entry && !verifiedBranchSha) return { status: "removed" };
      if (entries.some((other) => other !== entry && other.branch === ref)) throw new CleanupBlocked("branch_in_use");
      const tips = new Set([head, verifiedBranchSha].filter((sha) => sha !== undefined));
      if (tips.size) {
        if (baseBranch !== undefined && !await refSha(`refs/remotes/origin/${baseBranch}`)) throw new CleanupBlocked("unpushed_commits");
        const localBase = baseBranch === undefined ? [await commit(repo, "HEAD")] : [];
        for (const sha of tips) {
          if ((await run(["rev-list", "--count", sha, "--not", ...localBase, "--remotes=origin"])).trimEnd() !== "0") {
            throw new CleanupBlocked("unpushed_commits");
          }
        }
      }
      if (entry) {
        if (present) {
          if (await checkPresent(common!) !== head) throw new CleanupBlocked("worktree_binding_changed");
        } else if (exists(workspace)) throw new CleanupBlocked("worktree_binding_changed");
        let useGit = legacy || !present;
        if (!useGit) {
          try {
            await exec(wt, ["remove", "--foreground", "--no-hooks", "--no-delete-branch", workspace], {
              cwd: repo, timeout: 30_000, signal,
              env: { ...gitEnv(), GIT_CONFIG_PARAMETERS: "'core.hooksPath=/dev/null' 'core.fsmonitor=false'" },
            });
          } catch (error) {
            signal?.throwIfAborted();
            const failure = error as { code?: string | number; stderr?: string };
            useGit = failure.code === "ENOENT" || failure.code === "EACCES" ||
              /(?:unexpected argument|unrecognized (?:option|subcommand)|unknown (?:flag|option|command))[^\n]*(?:--foreground|--no-hooks|--no-delete-branch|remove)/i.test(failure.stderr ?? "");
            if (useGit && await checkPresent(common!) !== head) throw new CleanupBlocked("worktree_binding_changed");
            // Any other error might have occurred after removal. Check the actual registration below.
          }
        }
        if (useGit) await run(["worktree", "remove", "--", workspace]);
      }
      const remaining = await worktrees();
      if (remaining.some((registered) => sameWorkspace(registered.path)) || exists(workspace)) {
        return { status: "unavailable", reason: "worktree_remove_unconfirmed" };
      }
      if (remaining.some(({ branch }) => branch === ref)) throw new CleanupBlocked("branch_in_use");
      if (verifiedBranchSha) await run(["update-ref", "--no-deref", "-d", ref, verifiedBranchSha]);
      else if (await refSha(ref)) return { status: "unavailable", reason: "worktree_ref_changed" };
      return { status: "removed" };
    } catch (error) {
      signal?.throwIfAborted();
      return error instanceof CleanupBlocked ? { status: "blocked", reason: error.message } : { status: "unavailable" };
    }
  }

  return {
    cleanup: clean,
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
