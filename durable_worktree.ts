import { execFile, execFileSync, spawn } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Workflow } from "./durable_v2_types.ts";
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

const blockedReasons = ["invalid_base_branch", "main_worktree", "unmanaged_worktree", "untrusted_worktree", "unexpected_ref",
  "worktree_in_progress", "worktree_binding_changed", "dirty_worktree", "unexpected_branch", "unregistered_worktree",
  "locked_worktree", "branch_in_use", "unpushed_commits", "worktree_submodules", "workflow_missing"] as const;
export const worktreeCleanupBlockReasons: ReadonlySet<string> = new Set(blockedReasons);

class CleanupBlocked extends Error {
  readonly reason: (typeof blockedReasons)[number];
  constructor(reason: (typeof blockedReasons)[number]) {
    super(reason);
    this.reason = reason;
  }
}
class WorktrunkUnavailable extends Error {}

const gitHooksDisabled = ["-c", "core.hooksPath=/dev/null"];
const cleanupGitSettings = ["--no-replace-objects", "-c", "core.fsmonitor=false"];
const blobId = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const commitId = /^[a-f0-9]{40}$/;

function scanGit(cwd: string, args: string[], inspect: (chunk: string) => boolean, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const timeout = AbortSignal.timeout(30_000);
    const child = spawn("git", [...gitHooksDisabled, ...cleanupGitSettings, ...args], {
      cwd, env: gitEnv(), stdio: ["ignore", "pipe", "pipe"], signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    let matched = false;
    let failure: unknown;
    child.stderr.resume();
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (matched || failure) return;
      try { matched = inspect(chunk); }
      catch (error) { failure = error; }
      if (matched || failure) child.kill();
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (failure) reject(failure);
      else if (matched || code === 0) resolve(matched);
      else reject(new Error("git_scan_failed"));
    });
  });
}

function scanRecords(delimiter: string, inspect: (record: string) => boolean) {
  let pending = "";
  return (chunk: string) => {
    const records = (pending + chunk).split(delimiter);
    pending = records.pop()!;
    return records.some(inspect);
  };
}

function submoduleRemovalRefused(error: unknown) {
  const { stderr } = error as { stderr?: string };
  return /working trees containing submodules cannot be (?:moved or )?removed|worktree contains submodules/i.test(stderr ?? "");
}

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

  async function git(cwd: string, args: string[], signal?: AbortSignal, input?: string) {
    const command = exec("git", [...gitHooksDisabled, ...args], { cwd, env: gitEnv(), timeout: 30_000, signal });
    if (input !== undefined) {
      // An early Git failure can close stdin. The command promise reports its exit separately.
      command.child.stdin!.on("error", () => {});
      command.child.stdin!.end(input);
    }
    return (await command).stdout;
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
    const run = (args: string[], cwd = repo, input?: string) => git(cwd, [...cleanupGitSettings, ...args], signal, input);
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
      if (operationFiles.some((file) => exists(join(gitDir, file))) || readdirSync(gitDir).some((name) => name.endsWith(".lock"))) {
        throw new CleanupBlocked("worktree_in_progress");
      }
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
      // Index flags can hide tracked edits from porcelain status.
      checkOperation(gitDir);
      if (await scanGit(workspace, ["ls-files", "-v", "-z"], scanRecords("\0", (record) => /^[a-zS]/.test(record)), signal) ||
        await scanGit(workspace, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], (chunk) => chunk.length > 0, signal)) {
        throw new CleanupBlocked("dirty_worktree");
      }
      if (exists(join(gitDir, "modules")) || await scanGit(workspace, ["ls-files", "--stage", "-z"], scanRecords("\0", (record) => {
        if (!record.startsWith("160000 ")) return false;
        const submodule = join(workspace, record.slice(record.indexOf("\t") + 1));
        return !!lstatSync(submodule, { throwIfNoEntry: false })?.isDirectory() && exists(join(submodule, ".git"));
      }), signal)) throw new CleanupBlocked("worktree_submodules");
      checkOperation(gitDir);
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
        const bases = new Set<string>();
        const origin = "refs/remotes/origin/";
        let baseBranchFound = false;
        await scanGit(repo, ["for-each-ref", "--format=%(refname)%00%(symref)%00%(objectname)%00%(objecttype)", "refs/remotes/origin"],
          scanRecords("\n", (record) => {
            const [name, symbolic, sha, type] = record.split("\0");
            if (name.startsWith(origin) && symbolic === "" && type === "commit" && objectId.test(sha)) {
              bases.add(sha);
              if (name === `${origin}${baseBranch}`) baseBranchFound = true;
            }
            return false;
          }), signal);
        if (baseBranch === undefined) bases.add(await commit(repo, "HEAD"));
        else if (!baseBranchFound) throw new CleanupBlocked("unpushed_commits");
        const exclusions = [...bases].map((sha) => `^${sha}\n`).join("");
        for (const sha of tips) {
          if ((await run(["rev-list", "--count", "--stdin"], repo, `${sha}\n${exclusions}`)).trimEnd() !== "0") {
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
            if (submoduleRemovalRefused(error)) throw new CleanupBlocked("worktree_submodules");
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
      if (error instanceof CleanupBlocked) return { status: "blocked", reason: error.reason };
      return submoduleRemovalRefused(error) ? { status: "blocked", reason: "worktree_submodules" } : { status: "unavailable" };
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
      let created = false;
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
        // Verify the exact commit the worktree will be created from, after the fetch resolved it.
        mkdirSync(parent, { mode: 0o700, recursive: true });
        if (trustedPath(parent, roots, "worktree") !== parent) throw new Error("worktree_binding_changed");
        const { stdout } = await exec(wt, ["switch", "--create", branch, "--base", base, "--no-cd", "--format", "json",
          "--no-hooks", "--config-set", `worktree-path=${JSON.stringify(workspace)}`], { cwd: repo, env: gitEnv(), timeout: 30_000, signal });
        const result = JSON.parse(stdout);
        if (typeof result.path !== "string" || !isAbsolute(result.path) || checkedPath(result.path, roots) !== workspace ||
          checkedPath(dirname(result.path), roots) !== parent || result.branch !== branch) throw new Error("worktree_binding_changed");
        created = true;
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

export function resolveWorkspaceReadPath(workspaceRoot: string, inputPath: string): string {
  if (/[\x00-\x1f]/.test(inputPath)) throw new Error("workspace_escape");
  const canonicalRoot = realpathSync.native(workspaceRoot);
  const candidate = isAbsolute(inputPath) ? resolve(inputPath) : resolve(canonicalRoot, inputPath);
  if (!contains(canonicalRoot, candidate)) throw new Error("workspace_escape");
  const canonicalTarget = realpathSync.native(candidate);
  if (!contains(canonicalRoot, canonicalTarget)) throw new Error("workspace_escape");
  return canonicalTarget;
}

export interface ReadOnlyWorkspaceSeatbeltOptions {
  workspaceRoot: string;
  executable: string;
  args?: readonly string[];
  readableFiles?: readonly string[];
  readableDirs?: readonly string[];
  platform?: NodeJS.Platform;
}

export interface ReadOnlyWorkspaceSeatbeltCommand {
  command: "/usr/bin/sandbox-exec";
  args: string[];
  profile: string;
  canonicalRoot: string;
}

function canonicalExistingPath(path: string): string {
  return lstatSync(path, { throwIfNoEntry: false }) ? realpathSync.native(path) : resolve(path);
}

export function buildReadOnlyWorkspaceSeatbeltCommand(
  options: ReadOnlyWorkspaceSeatbeltOptions,
): ReadOnlyWorkspaceSeatbeltCommand {
  if ((options.platform ?? process.platform) !== "darwin") {
    throw new Error("seatbelt_unsupported_platform");
  }
  const canonicalRoot = realpathSync.native(options.workspaceRoot);
  const rule = (type: string, path: string) => `(${type} ${JSON.stringify(path)})`;
  const systemReadAllowlist = [
    rule("literal", "/"),
    rule("subpath", "/System/Library"),
    rule("subpath", "/System/Cryptexes"),
    rule("subpath", "/System/Volumes/Preboot/Cryptexes"),
    rule("subpath", "/usr/lib"),
    rule("subpath", "/bin"),
    rule("subpath", "/usr/bin"),
    rule("subpath", "/usr/share/icu"),
    rule("subpath", "/usr/share/zoneinfo"),
    rule("subpath", "/private/var/db/dyld"),
    rule("literal", "/dev/null"),
    rule("literal", "/dev/urandom"),
    rule("literal", "/dev/random"),
  ];
  const readableFiles = new Set<string>((options.readableFiles ?? []).map(canonicalExistingPath));
  const readableDirs = new Set<string>((options.readableDirs ?? []).map(canonicalExistingPath));
  if (isAbsolute(options.executable) && lstatSync(options.executable, { throwIfNoEntry: false })) {
    const canonicalExec = realpathSync.native(options.executable);
    readableFiles.add(canonicalExec);
    const execDir = dirname(canonicalExec);
    const execPrefix = dirname(execDir);
    const userHome = realpathSync.native(homedir());
    if (
      basename(execDir) === "bin"
      && execPrefix !== "/"
      && execPrefix !== "/usr"
      && execPrefix !== "/usr/local"
      && execPrefix !== userHome
      && execPrefix !== homedir()
    ) {
      readableDirs.add(execPrefix);
    }
  }
  const callerAllowedData = [
    ...[...readableDirs].map((path) => rule("subpath", path)),
    ...[...readableFiles].map((path) => rule("literal", path)),
  ];
  const profile = [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    "(deny file-read-data)",
    `(allow file-read-data ${systemReadAllowlist.join(" ")})`,
    ...(callerAllowedData.length ? [`(allow file-read-data ${callerAllowedData.join(" ")})`] : []),
    `(allow file-read-data ${rule("subpath", canonicalRoot)})`,
    '(deny file-read-data (regex #"/[sS][eE][tT][tT][iI][nN][gG][sS][^/]*[.][jJ][sS][oO][nN]$"))',
  ].join("\n");
  return {
    command: "/usr/bin/sandbox-exec",
    args: ["-p", profile, "--", options.executable, ...(options.args ?? [])],
    profile,
    canonicalRoot,
  };
}

export type WorktreeCleanliness = "clean" | "dirty_or_ahead" | "unavailable";

function isValidInputPath(path: string): boolean {
  return typeof path === "string" && isAbsolute(path) && !/[\x00-\x1f]/.test(path) && !path.split(sep).includes("..");
}

function hasOperationInProgress(gitDir: string): boolean {
  return operationFiles.some((file) => exists(join(gitDir, file))) || readdirSync(gitDir).some((name) => name.endsWith(".lock"));
}

export async function inspectCleanliness(
  repoRoot: string,
  baseBranch: string | null | undefined,
  worktreePath: string,
  options?: { trustedRoots?: readonly string[]; signal?: AbortSignal; onAheadCount?: (count: number) => void },
): Promise<WorktreeCleanliness> {
  const signal = options?.signal;
  if (signal?.aborted) return "unavailable";
  if (!isValidInputPath(repoRoot) || !isValidInputPath(worktreePath)) return "unavailable";
  if (baseBranch !== null && baseBranch !== undefined && !isGitBranchName(baseBranch)) return "unavailable";

  try {
    if (!lstatSync(repoRoot, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(worktreePath, { throwIfNoEntry: false })?.isDirectory()) {
      return "unavailable";
    }
    const canonicalRepo = options?.trustedRoots
      ? trustedPath(repoRoot, options.trustedRoots, "repoRoot")
      : realpathSync.native(repoRoot);
    const canonicalWorktree = options?.trustedRoots
      ? trustedPath(worktreePath, options.trustedRoots, "worktree")
      : realpathSync.native(worktreePath);
    if (canonicalWorktree === canonicalRepo) return "unavailable";

    const run = async (cwd: string, args: string[]) => {
      const timeout = AbortSignal.timeout(30_000);
      const { stdout } = await exec("git", [...gitHooksDisabled, ...cleanupGitSettings, ...args], {
        cwd,
        env: gitEnv(),
        timeout: 30_000,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      return stdout;
    };
    const gitDirectory = async (cwd: string, option: "--git-dir" | "--git-common-dir") =>
      realpathSync.native((await run(cwd, ["rev-parse", "--path-format=absolute", option])).trimEnd());
    const resolveCommit = async (cwd: string, revision: string): Promise<string | undefined> => {
      try {
        const sha = (await run(cwd, ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`])).trimEnd();
        return objectId.test(sha) ? sha : undefined;
      } catch {
        return undefined;
      }
    };

    const repoCommonDir = await gitDirectory(canonicalRepo, "--git-common-dir");
    const wtToplevel = realpathSync.native((await run(canonicalWorktree, ["rev-parse", "--show-toplevel"])).trimEnd());
    if (wtToplevel !== canonicalWorktree) return "unavailable";
    if (await gitDirectory(canonicalWorktree, "--git-common-dir") !== repoCommonDir) return "unavailable";

    const wtGitDir = await gitDirectory(canonicalWorktree, "--git-dir");
    if (dirname(wtGitDir) !== join(repoCommonDir, "worktrees")) return "unavailable";
    const pointer = join(wtGitDir, "gitdir");
    const worktreeGitFile = join(canonicalWorktree, ".git");
    if (!lstatSync(pointer, { throwIfNoEntry: false })?.isFile() ||
      !exists(worktreeGitFile) ||
      realpathSync.native(resolve(wtGitDir, readFileSync(pointer, "utf8").trimEnd())) !== realpathSync.native(worktreeGitFile)) {
      return "unavailable";
    }

    if (hasOperationInProgress(wtGitDir)) return "unavailable";

    if (exists(join(wtGitDir, "modules")) || await scanGit(canonicalWorktree, ["ls-files", "--stage", "-z"], scanRecords("\0", (record) => {
      if (!record.startsWith("160000 ")) return false;
      const submodule = join(canonicalWorktree, record.slice(record.indexOf("\t") + 1));
      return !!lstatSync(submodule, { throwIfNoEntry: false })?.isDirectory() && exists(join(submodule, ".git"));
    }), signal)) {
      return "unavailable";
    }

    if (await scanGit(canonicalWorktree, ["ls-files", "-v", "-z"], scanRecords("\0", (record) => /^[a-zS]/.test(record)), signal) ||
      await scanGit(canonicalWorktree, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], (chunk) => chunk.length > 0, signal)) {
      return "dirty_or_ahead";
    }

    if (hasOperationInProgress(wtGitDir)) return "unavailable";

    const baseSha = baseBranch == null
      ? await resolveCommit(canonicalRepo, "HEAD")
      : (await resolveCommit(canonicalRepo, `refs/remotes/origin/${baseBranch}`))
        ?? (await resolveCommit(canonicalRepo, `refs/heads/${baseBranch}`));
    if (!baseSha) return "unavailable";

    const aheadCount = (await run(canonicalWorktree, ["rev-list", "--count", `${baseSha}..HEAD`])).trimEnd();
    if (!/^\d+$/.test(aheadCount)) return "unavailable";
    options?.onAheadCount?.(Number(aheadCount));
    if (aheadCount !== "0") return "dirty_or_ahead";

    if (hasOperationInProgress(wtGitDir)) return "unavailable";
    return "clean";
  } catch {
    return "unavailable";
  }
}
