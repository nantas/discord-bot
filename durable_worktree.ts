import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Workflow } from "./event_router.ts";
import { trustedPath } from "./native_config.ts";

export interface WorktreeProvider {
  path(workflow: Workflow, transactionId: string): string;
  ensure(workflow: Workflow, transactionId: string, workspace: string, allowCreate: boolean, signal?: AbortSignal): Promise<void>;
}

const exec = promisify(execFile);

export function gitWorktrees(roots: readonly string[]): WorktreeProvider {
  function path(workflow: Workflow, id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("invalid_worktree_identity");
    const repo = trustedPath(workflow.repoRoot, roots, "repoRoot");
    let parent = dirname(repo);
    try { parent = trustedPath(parent, roots, "worktree"); }
    catch { parent = repo; }
    return join(parent, ".durable-worktrees", id);
  }
  async function git(cwd: string, args: string[], signal?: AbortSignal) {
    const env = { ...process.env };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete env[key];
    return (await exec("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { env, timeout: 30_000, signal })).stdout.trim();
  }
  return {
    path,
    async ensure(workflow, id, workspace, allowCreate, signal) {
      if (workspace !== path(workflow, id)) throw new Error("worktree_binding_changed");
      const container = dirname(workspace);
      if (allowCreate && !lstatSync(container, { throwIfNoEntry: false })) mkdirSync(container, { mode: 0o700, recursive: true });
      if (trustedPath(container, roots, "worktree") !== container || !lstatSync(container).isDirectory()) throw new Error("worktree_binding_changed");
      const repo = workflow.repoRoot;
      const common = await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal);
      const listed = async () => (await git(repo, ["worktree", "list", "--porcelain", "-z"], signal))
        .split("\0").includes(`worktree ${workspace}`);
      if (!lstatSync(workspace, { throwIfNoEntry: false })) {
        if (!allowCreate || await listed()) throw new Error("worktree_missing");
        await git(repo, ["worktree", "add", "--detach", "--", workspace, "HEAD"], signal);
      }
      if (trustedPath(workspace, roots, "worktree") !== workspace || !await listed() ||
        realpathSync(await git(workspace, ["rev-parse", "--show-toplevel"], signal)) !== workspace ||
        realpathSync(await git(workspace, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal)) !== realpathSync(common)) {
        throw new Error("worktree_binding_changed");
      }
    },
  };
}
