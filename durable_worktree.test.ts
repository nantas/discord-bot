import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { buildReadOnlyWorkspaceSeatbeltCommand, gitWorktrees, inspectCleanliness, resolveWorkspaceReadPath } from "./durable_worktree.ts";
import type { Workflow } from "./durable_v2_types.ts";

const id = "0123456789abcdef".repeat(4);
const branch = "durable/0123456789ab";
const workspaceName = "durable-0123456789ab";

function poisonedGitRouting(repo: string) {
  return {
    GIT_DIR: join(repo, ".git"),
    GIT_WORK_TREE: repo,
    GIT_COMMON_DIR: join(repo, ".git"),
    GIT_INDEX_FILE: join(repo, ".git", "index"),
    GIT_OBJECT_DIRECTORY: join(repo, ".git", "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(repo, "alternate-objects"),
    GIT_PREFIX: "wrong-directory/",
    GIT_NAMESPACE: "unrelated",
    GIT_SUPER_PREFIX: "wrong-superproject/",
  };
}

const gitRoutingNames = Object.keys(poisonedGitRouting("."));

function git(cwd: string, ...args: string[]) {
  const env = { ...process.env };
  for (const name of gitRoutingNames) delete env[name];
  return execFileSync("git", args, { cwd, encoding: "utf8", env }).trimEnd();
}

function scratch(t: TestContext, root: string) {
  const dir = realpathSync.native(mkdtempSync(join(root, "durable-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function repository(path: string) {
  mkdirSync(path);
  git(path, "init", "-q");
  git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", "fixture");
  return { repoRoot: path } as Workflow;
}

function fixture(t: TestContext) {
  const root = scratch(t, homedir());
  const workflow = repository(join(root, "repo"));
  const parent = join(root, "worktrees");
  const trustFile = join(root, "trust.json");
  const wtBin = join(root, "fake-wt");
  const configFile = `${wtBin}.config`;
  writeFileSync(trustFile, JSON.stringify({ [root]: true }));
  writeFileSync(configFile, JSON.stringify({ template: `${parent}/{{ repo }}/{{ branch | sanitize }}` }));
  writeFileSync(wtBin, `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const file = process.argv[1];
const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(file + '.config', 'utf8'));
const routing = ${JSON.stringify(gitRoutingNames)}.filter(k => Object.hasOwn(process.env, k));
appendFileSync(file + '.log', JSON.stringify({ args, cwd: process.cwd(), routing }) + '\\n');
if (args[0] === 'config') console.log(JSON.stringify({ user: { config: { 'worktree-path': config.template } } }));
else if (args[0] === 'step') {
  const [, branch, template] = args[4].match(/^\u007b% set branch = "([^"]+)" %\u007d(.*)$/);
  console.log(JSON.stringify({ result: template.replace('{{ repo }}', path.basename(process.cwd())).replace('{{ branch | sanitize }}', branch.replaceAll('/', '-')) }));
} else if (args[0] === 'switch') {
  const workspace = JSON.parse(args[args.indexOf('--config-set') + 1].slice('worktree-path='.length));
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-qb', args[2], workspace, args[4]]);
  if (config.revokeWorkspaceTrust) {
    const trustFile = path.join(path.dirname(file), 'trust.json');
    const trust = JSON.parse(readFileSync(trustFile, 'utf8'));
    writeFileSync(trustFile, JSON.stringify({ ...trust, [workspace]: false }));
  }
  console.log(JSON.stringify({ path: config.returnPath ?? workspace, branch: args[2] }));
} else if (args[0] === 'remove') {
  const [, foreground, hooks, branch, workspace] = args;
  if (args.length !== 5 || foreground !== '--foreground' || hooks !== '--no-hooks' || branch !== '--no-delete-branch') process.exit(2);
  if (config.unsupportedRemove) { console.error("error: unexpected argument '--no-delete-branch' found"); process.exit(2); }
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'worktree', 'remove', '--', workspace]);
  if (config.advanceAfterRemove) execFileSync('git', ['update-ref', 'refs/heads/durable/0123456789ab', config.advanceAfterRemove]);
} else process.exitCode = 1;
`, { mode: 0o700 });
  return { root, workflow, parent, trustFile, wtBin, configFile,
    provider: gitWorktrees([root], { wtBin, trustFile }),
    commands: () => readFileSync(`${wtBin}.log`, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)),
  };
}

test("Worktrunk creates and verifies the target worktree despite inherited Git routing", async (t) => {
  const f = fixture(t);
  const unrelated = repository(join(f.root, "unrelated")).repoRoot;
  const poison = poisonedGitRouting(unrelated);
  const original = { ...process.env };
  const workspace = join(f.parent, "repo", workspaceName);
  assert.equal(existsSync(dirname(workspace)), false);
  Object.assign(process.env, poison);
  try {
    assert.equal(f.provider.path(f.workflow, id), workspace);
    await f.provider.ensure(f.workflow, id, workspace, true);
    await f.provider.ensure(f.workflow, id, workspace, true);
    await f.provider.ensure(f.workflow, id, workspace, false);
  } finally {
    for (const key of Object.keys(poison)) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  }
  for (const { cwd, routing } of f.commands()) {
    assert.equal(cwd, f.workflow.repoRoot);
    assert.deepEqual(routing, []);
  }
  assert.equal(git(workspace, "branch", "--show-current"), branch);
  assert.equal(git(workspace, "rev-parse", "HEAD"), git(f.workflow.repoRoot, "rev-parse", "HEAD"));
  assert.equal(git(workspace, "rev-parse", "--path-format=absolute", "--git-common-dir"), join(f.workflow.repoRoot, ".git"));
  assert.equal(git(unrelated, "branch", "--list", branch), "");
  const creates = f.commands().filter(({ args }) => args[0] === "switch");
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0].args.slice(0, 8), ["switch", "--create", branch, "--base", "HEAD", "--no-cd", "--format", "json"]);
  assert.ok(existsSync(join(workspace, ".git")));
});

function remoteRepository(t: TestContext) {
  const f = fixture(t);
  const repo = f.workflow.repoRoot;
  const origin = join(f.root, "origin.git");
  const writer = join(f.root, "writer");
  const targetRef = "refs/remotes/origin/dev";
  const commit = (cwd: string, message: string) => git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", message);
  const trackedFile = "tracked.txt";
  writeFileSync(join(repo, trackedFile), "baseline\n");
  git(repo, "add", trackedFile);
  commit(repo, "tracked baseline");
  git(repo, "branch", "-M", "local-work");
  const localHead = git(repo, "rev-parse", "HEAD");
  git(f.root, "init", "-q", "--bare", origin);
  git(origin, "fetch", "-q", repo, "refs/heads/local-work:refs/heads/dev");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "fetch", "-q", "origin", "dev");
  assert.equal(git(repo, "rev-parse", targetRef), localHead);
  git(f.root, "clone", "-q", "--branch", "dev", origin, writer);
  writeFileSync(join(writer, trackedFile), "remote update\n");
  git(writer, "add", trackedFile);
  commit(writer, "advance origin dev");
  git(origin, "fetch", "-q", writer, "refs/heads/dev:refs/heads/dev");
  const remoteHead = git(origin, "rev-parse", "refs/heads/dev");
  assert.notEqual(remoteHead, localHead);
  return { ...f, repo, origin, targetRef, localHead, remoteHead, trackedFile, workflow: { ...f.workflow, baseBranch: "dev" } };
}

test("Worktrunk creates from freshly fetched origin/dev without changing the local branch, index or files", async (t) => {
  const f = remoteRepository(t);
  const file = join(f.repo, f.trackedFile);
  writeFileSync(file, "staged edit\n");
  git(f.repo, "add", f.trackedFile);
  writeFileSync(file, "unstaged edit\n");
  const fetchHead = readFileSync(join(f.repo, ".git", "FETCH_HEAD"), "utf8");
  const status = git(f.repo, "status", "--porcelain");
  assert.equal(status, "MM tracked.txt");
  git(f.repo, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/dev:refs/heads/custom-destination");

  const tools = join(f.root, "bin");
  const gitBin = execFileSync("which", ["git"], { encoding: "utf8" }).trimEnd();
  const gitLog = join(f.root, "git-fetch-prompt");
  mkdirSync(tools);
  writeFileSync(join(tools, "git"), `#!${process.execPath}
const { writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[2] === 'fetch') writeFileSync(${JSON.stringify(gitLog)}, String(process.env.GIT_TERMINAL_PROMPT));
process.exitCode = spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' }).status ?? 1;
`, { mode: 0o700 });
  const path = process.env.PATH;
  const prompt = process.env.GIT_TERMINAL_PROMPT;
  process.env.PATH = [tools, path ?? ""].join(delimiter);
  process.env.GIT_TERMINAL_PROMPT = "1";
  t.after(() => {
    process.env.PATH = path;
    if (prompt === undefined) delete process.env.GIT_TERMINAL_PROMPT;
    else process.env.GIT_TERMINAL_PROMPT = prompt;
  });

  const workspace = f.provider.path(f.workflow, id);
  await f.provider.ensure(f.workflow, id, workspace, true);
  assert.equal(readFileSync(gitLog, "utf8"), "0");
  assert.equal(git(f.repo, "rev-parse", f.targetRef), f.remoteHead);
  assert.equal(git(workspace, "rev-parse", "HEAD"), f.remoteHead);
  assert.equal(readFileSync(join(workspace, f.trackedFile), "utf8"), "remote update\n");
  assert.equal(f.commands().find(({ args }) => args[0] === "switch").args[4], f.remoteHead);
  assert.equal(git(f.repo, "branch", "--show-current"), "local-work");
  assert.equal(git(f.repo, "rev-parse", "HEAD"), f.localHead);
  assert.equal(git(f.repo, "branch", "--list", "custom-destination"), "");
  assert.equal(readFileSync(join(f.repo, ".git", "FETCH_HEAD"), "utf8"), fetchHead);
  assert.equal(git(f.repo, "status", "--porcelain"), status);
  assert.equal(git(f.repo, "show", `:${f.trackedFile}`), "staged edit");
  assert.equal(readFileSync(file, "utf8"), "unstaged edit\n");

  git(f.repo, "remote", "set-url", "origin", join(f.root, "unavailable.git"));
  await f.provider.ensure(f.workflow, id, workspace, false);
  assert.equal(git(workspace, "rev-parse", "HEAD"), f.remoteHead);
});

test("invalid base branches are rejected at runtime before creating a worktree", async (t) => {
  const f = fixture(t);
  const workspace = f.provider.path(f.workflow, id);
  for (const baseBranch of ["--upload-pack=x", "a..b", "/dev", "dev.lock"]) {
    await assert.rejects(f.provider.ensure({ ...f.workflow, baseBranch }, id, workspace, true), /invalid_worktree_base_branch/);
  }
  assert.equal(existsSync(workspace), false);
  assert.ok(f.commands().every(({ args }) => args[0] !== "switch"));
});

test("a symbolic remote tracking ref cannot move the local branch", async (t) => {
  const f = remoteRepository(t);
  const workspace = f.provider.path(f.workflow, id);
  git(f.repo, "symbolic-ref", f.targetRef, "refs/heads/local-work");
  await assert.rejects(f.provider.ensure(f.workflow, id, workspace, true), /worktree_base_ref_unavailable/);
  assert.equal(git(f.repo, "rev-parse", "HEAD"), f.localHead);
  assert.equal(existsSync(workspace), false);
  assert.ok(f.commands().every(({ args }) => args[0] !== "switch"));
});

test("a missing remote branch or failed fetch cannot create a worktree from stale local refs", async (t) => {
  const f = remoteRepository(t);
  const workspace = f.provider.path(f.workflow, id);
  git(f.repo, "update-ref", "refs/remotes/origin/missing", f.localHead);
  await assert.rejects(f.provider.ensure({ ...f.workflow, baseBranch: "missing" }, id, workspace, true), /worktree_base_fetch_failed/);
  git(f.repo, "remote", "set-url", "origin", join(f.root, "unavailable.git"));
  await assert.rejects(f.provider.ensure(f.workflow, id, workspace, true), /worktree_base_fetch_failed/);
  assert.equal(git(f.repo, "rev-parse", f.targetRef), f.localHead);
  git(f.repo, "remote", "remove", "origin");
  symlinkSync(f.origin, join(f.repo, "origin"));
  await assert.rejects(f.provider.ensure(f.workflow, id, workspace, true), /worktree_base_fetch_failed/);
  assert.equal(git(f.repo, "branch", "--list", branch), "");
  assert.equal(existsSync(workspace), false);
  assert.ok(f.commands().every(({ args }) => args[0] !== "switch"));
});

test("temporary planned paths and symlink aliases are rejected before creation", (t) => {
  const f = fixture(t);
  const alias = join(f.root, "temp-alias");
  symlinkSync(realpathSync.native(tmpdir()), alias);
  for (const temporary of ["/tmp", "/private/tmp", "/var/folders", alias]) {
    const provider = gitWorktrees(["/"], { wtBin: f.wtBin, trustFile: f.trustFile, worktreeParentOverride: join(temporary, "durable-worktrees") });
    assert.throws(() => provider.path(f.workflow, id), /temporary_worktree_path/, temporary);
  }
  assert.equal(existsSync(`${f.wtBin}.log`), false);
  const parent = "/tmp-worktrees";
  writeFileSync(f.trustFile, JSON.stringify({ [parent]: true }));
  const provider = gitWorktrees(["/"], { wtBin: f.wtBin, trustFile: f.trustFile, worktreeParentOverride: parent });
  assert.equal(provider.path(f.workflow, id), join(parent, workspaceName));
});

test("parent trust fails closed on missing, malformed, false and non-boolean entries", (t) => {
  const f = fixture(t);
  const parent = join(f.parent, "repo");
  for (const contents of ["{}", "{", JSON.stringify({ [f.root]: true, [parent]: false }),
    JSON.stringify({ [f.root]: true, [parent]: "true" })]) {
    writeFileSync(f.trustFile, contents);
    assert.throws(() => f.provider.path(f.workflow, id), /trust|JSON|property name/i);
  }
  rmSync(f.trustFile);
  assert.throws(() => f.provider.path(f.workflow, id), { code: "ENOENT" });
  assert.ok(f.commands().every(({ args }) => args[0] !== "switch"));
});

test("equivalent trust paths use the first non-null decision in file order", (t) => {
  const f = fixture(t);
  const workspace = join(f.parent, "repo", workspaceName);
  const rootWithSlash = `${f.root}/`;
  const workspaceWithSlash = `${workspace}/`;
  const saveTrust = (entries: Record<string, boolean | null>) => writeFileSync(f.trustFile, JSON.stringify(entries));
  const plan = () => f.provider.path(f.workflow, id);
  saveTrust({ [rootWithSlash]: true });
  assert.equal(plan(), workspace);
  saveTrust({ [rootWithSlash]: true, [workspaceWithSlash]: false, [workspace]: true });
  assert.throws(plan, { message: "untrusted_worktree_parent" });
  saveTrust({ [rootWithSlash]: true, [workspace]: true, [workspaceWithSlash]: false });
  assert.equal(plan(), workspace);
  saveTrust({ [rootWithSlash]: true, [workspace]: null, [workspaceWithSlash]: false });
  assert.throws(plan, { message: "untrusted_worktree_parent" });
});

test("trust files accept a leading UTF-8 BOM and validate unrelated entries before allowing a path", (t) => {
  const f = fixture(t);
  const workspace = join(f.parent, "repo", workspaceName);
  const plan = () => f.provider.path(f.workflow, id);
  writeFileSync(f.trustFile, "\uFEFF" + JSON.stringify({ [f.root]: true }));
  assert.equal(plan(), workspace);
  writeFileSync(f.trustFile, JSON.stringify({ [f.root]: true, "/example/other": 7 }));
  assert.throws(plan, { message: "invalid_worktree_trust" });
});

test("the nearest workspace or parent trust decision can deny creation and recovery", async (t) => {
  const f = fixture(t);
  const workspace = join(f.parent, "repo", workspaceName);
  const parent = dirname(workspace);
  const saveTrust = (entries: Record<string, unknown>) => writeFileSync(f.trustFile, JSON.stringify({ [f.root]: true, ...entries }));
  for (const denied of [workspace, parent]) {
    saveTrust({ [f.parent]: true, [denied]: false });
    assert.throws(() => f.provider.path(f.workflow, id), /untrusted_worktree_parent/);
    await assert.rejects(f.provider.ensure(f.workflow, id, workspace, true), /untrusted_worktree_parent/);
  }
  assert.ok(f.commands().every(({ args }) => args[0] !== "switch"));
  saveTrust({ [parent]: true, [workspace]: "true" });
  assert.throws(() => f.provider.path(f.workflow, id), /invalid_worktree_trust/);
  saveTrust({ [parent]: null, [workspace]: null });
  assert.equal(f.provider.path(f.workflow, id), workspace);
  await f.provider.ensure(f.workflow, id, workspace, true);
  await f.provider.ensure(f.workflow, id, workspace, false);
  for (const denied of [workspace, parent]) {
    saveTrust({ [f.parent]: true, [denied]: false });
    await assert.rejects(f.provider.ensure(f.workflow, id, workspace, false), /untrusted_worktree_parent/);
  }
});

test("revoking workspace trust during creation prevents launch and subsequent recovery", async (t) => {
  const f = fixture(t);
  const workspace = f.provider.path(f.workflow, id);
  writeFileSync(f.configFile, JSON.stringify({ template: `${f.parent}/{{ repo }}/{{ branch | sanitize }}`, revokeWorkspaceTrust: true }));
  await assert.rejects(f.provider.ensure(f.workflow, id, workspace, true), /untrusted_worktree_parent/);
  assert.ok(existsSync(join(workspace, ".git")));
  await assert.rejects(f.provider.ensure(f.workflow, id, workspace, false), /untrusted_worktree_parent/);
});

test("trusted parents and checkout paths are checked on both sides of creation", async (t) => {
  const f = fixture(t);
  const outside = scratch(t, homedir());
  symlinkSync(outside, f.parent);
  assert.throws(() => f.provider.path(f.workflow, id), /untrusted_worktree_path/);
  assert.ok(f.commands().every(({ args }) => args[0] !== "switch"));
  rmSync(f.parent);
  const workspace = f.provider.path(f.workflow, id);
  const alias = join(f.root, "returned-alias");
  symlinkSync(realpathSync.native(tmpdir()), alias);
  writeFileSync(f.configFile, JSON.stringify({ template: `${f.parent}/{{ repo }}/{{ branch | sanitize }}`,
    returnPath: join(alias, basename(workspace)) }));
  await assert.rejects(f.provider.ensure(f.workflow, id, workspace, true), /temporary_worktree_path/);
  assert.equal(f.commands().filter(({ args }) => args[0] === "switch").length, 1);
});

test("legacy recovery verifies the stored linked worktree without invoking Worktrunk", async (t) => {
  const root = scratch(t, tmpdir());
  const workflow = repository(join(root, "repo"));
  const legacy = join(root, ".durable-worktrees", id);
  git(workflow.repoRoot, "worktree", "add", "-q", "--detach", legacy, "HEAD");
  const provider = gitWorktrees([root], { wtBin: join(root, "absent-wt"), trustFile: join(root, "absent-trust.json") });
  await provider.ensure(workflow, id, legacy, false);
  const unrelated = join(workflow.repoRoot, ".durable-worktrees", id);
  mkdirSync(unrelated, { recursive: true });
  await assert.rejects(provider.ensure(workflow, id, unrelated, false), /worktree_binding_changed/);
  rmSync(legacy, { recursive: true });
  await assert.rejects(provider.ensure(workflow, id, legacy, false), /worktree_missing/);
});

test("cleanup removes only the transaction worktree and ref with hooks disabled, then succeeds again", async (t) => {
  const f = fixture(t);
  const { repoRoot } = f.workflow;
  const workspace = f.provider.path(f.workflow, id);
  await f.provider.ensure(f.workflow, id, workspace, true);
  const gitDir = git(workspace, "rev-parse", "--absolute-git-dir");
  writeFileSync(join(gitDir, "COMMIT_EDITMSG"), "previous commit message\n");
  writeFileSync(join(repoRoot, ".git", "info", "exclude"), "\nartifact-cache\n", { flag: "a" });
  writeFileSync(join(workspace, "artifact-cache"), "disposable ignored output\n");
  assert.equal(git(workspace, "status", "--porcelain", "--untracked-files=all"), "");
  const mainHead = git(repoRoot, "rev-parse", "HEAD");
  const other = join(f.root, "human-worktree");
  git(repoRoot, "worktree", "add", "-qb", "human", other, "HEAD");
  const hook = join(repoRoot, ".git", "hooks", "reference-transaction");
  const hookMarker = join(f.root, "hook-executed");
  writeFileSync(hook, `#!/bin/sh\ntouch '${hookMarker}'\nexit 1\n`, { mode: 0o700 });
  assert.deepEqual(await f.provider.cleanup(f.workflow, id, workspace), { status: "removed" });
  assert.equal(existsSync(workspace), false);
  assert.equal(git(repoRoot, "branch", "--list", branch), "");
  assert.equal(git(repoRoot, "rev-parse", "HEAD"), mainHead);
  assert.equal(git(other, "branch", "--show-current"), "human");
  assert.equal(existsSync(hookMarker), false);
  assert.deepEqual(await f.provider.cleanup(f.workflow, id, workspace), { status: "removed" });
  assert.deepEqual(f.commands().filter(({ args }) => args[0] === "remove").map(({ args }) => args),
    [["remove", "--foreground", "--no-hooks", "--no-delete-branch", workspace]]);
});

test("cleanup refuses dirty, locked, busy, misbound and untrusted worktrees", async (t) => {
  const f = fixture(t);
  const { repoRoot } = f.workflow;
  const tracked = "tracked.txt";
  writeFileSync(join(repoRoot, tracked), "track me\n");
  git(repoRoot, "add", tracked);
  git(repoRoot, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false", "commit", "-qm", "tracked file");
  const workspace = f.provider.path(f.workflow, id);
  await f.provider.ensure(f.workflow, id, workspace, true);
  const blocked = (reason: string) => ({ status: "blocked", reason });
  const cleanup = () => f.provider.cleanup(f.workflow, id, workspace);
  assert.deepEqual(await f.provider.cleanup(f.workflow, id, repoRoot), blocked("main_worktree"));
  const human = join(f.root, "human-worktree");
  git(repoRoot, "worktree", "add", "-qb", "human", human, "HEAD");
  assert.deepEqual(await f.provider.cleanup(f.workflow, id, human), blocked("unmanaged_worktree"));
  assert.deepEqual(await gitWorktrees([repoRoot], { wtBin: f.wtBin, trustFile: f.trustFile }).cleanup(f.workflow, id, workspace), blocked("untrusted_worktree"));
  const otherRepo = repository(join(f.root, "other-repo"));
  const legacyMain = join(f.root, ".durable-worktrees", id);
  mkdirSync(dirname(legacyMain));
  const unrelated = repository(legacyMain);
  git(legacyMain, "worktree", "add", "-qb", "other-linked", join(otherRepo.repoRoot, "linked"), "HEAD");
  assert.deepEqual(await f.provider.cleanup({ ...unrelated, repoRoot: join(otherRepo.repoRoot, "linked") }, id, legacyMain), blocked("main_worktree"));
  writeFileSync(f.trustFile, JSON.stringify({ [f.root]: true, [workspace]: false }));
  assert.deepEqual(await cleanup(), blocked("untrusted_worktree"));
  writeFileSync(f.trustFile, JSON.stringify({ [f.root]: true }));

  git(repoRoot, "worktree", "lock", "--reason", "inspection", workspace);
  assert.deepEqual(await cleanup(), blocked("locked_worktree"));
  git(repoRoot, "worktree", "unlock", workspace);
  writeFileSync(join(workspace, tracked), "modified\n");
  assert.deepEqual(await cleanup(), blocked("dirty_worktree"));
  git(workspace, "add", tracked);
  assert.deepEqual(await cleanup(), blocked("dirty_worktree"));
  git(workspace, "restore", "--staged", "--worktree", tracked);
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    git(workspace, "update-index", `--${flag}`, tracked);
    writeFileSync(join(workspace, tracked), "hidden local edit\n");
    assert.equal(git(workspace, "status", "--porcelain", "--untracked-files=all"), "");
    assert.deepEqual(await cleanup(), blocked("dirty_worktree"));
    assert.equal(readFileSync(join(workspace, tracked), "utf8"), "hidden local edit\n");
    git(workspace, "update-index", `--no-${flag}`, tracked);
    git(workspace, "restore", "--worktree", tracked);
  }
  writeFileSync(join(workspace, "untracked"), "untracked\n");
  assert.deepEqual(await cleanup(), blocked("dirty_worktree"));
  rmSync(join(workspace, "untracked"));
  const gitDir = git(workspace, "rev-parse", "--absolute-git-dir");
  for (const operation of ["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer"]) {
    const path = join(gitDir, operation);
    if (operation.startsWith("rebase-") || operation === "sequencer") mkdirSync(path);
    else writeFileSync(path, `${git(workspace, "rev-parse", "HEAD")}\n`);
    assert.deepEqual(await cleanup(), blocked("worktree_in_progress"));
    rmSync(path, { recursive: true });
  }
  for (const lock of ["index.lock", "HEAD.lock"]) {
    const lockFile = join(gitDir, lock);
    writeFileSync(lockFile, "");
    assert.deepEqual(await cleanup(), blocked("worktree_in_progress"));
    assert.ok(existsSync(lockFile));
    rmSync(lockFile);
  }
  git(workspace, "switch", "-qc", "other-branch");
  assert.deepEqual(await cleanup(), blocked("unexpected_branch"));
  assert.ok(existsSync(workspace));
  assert.equal(git(repoRoot, "branch", "--list", branch).trim(), branch);
  assert.equal(f.commands().filter(({ args }) => args[0] === "remove").length, 0);
});

test("cleanup verifies both the detached HEAD and the transaction ref against the allowed history", async (t) => {
  const f = remoteRepository(t);
  const workspace = f.provider.path(f.workflow, id);
  const ref = `refs/heads/${branch}`;
  await f.provider.ensure(f.workflow, id, workspace, true);
  const commitEmpty = () => {
    git(workspace, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false",
      "commit", "--allow-empty", "-qm", "private work");
    return git(workspace, "rev-parse", "HEAD");
  };
  const privateTip = commitEmpty();
  const blocked = { status: "blocked", reason: "unpushed_commits" };
  const cleanup = () => f.provider.cleanup(f.workflow, id, workspace);
  git(workspace, "switch", "-q", "--detach", f.remoteHead);
  git(f.repo, "symbolic-ref", "refs/remotes/origin/not-pushed", ref);
  assert.equal(git(f.repo, "rev-list", "--count", privateTip, "--not", "--remotes=origin"), "0");
  assert.deepEqual(await cleanup(), blocked);
  assert.deepEqual(await f.provider.cleanup({ ...f.workflow, baseBranch: undefined }, id, workspace), blocked);
  assert.equal(git(f.repo, "rev-parse", branch), privateTip);
  assert.ok(existsSync(workspace));
  git(f.repo, "update-ref", ref, f.remoteHead);
  git(workspace, "switch", "-q", "--detach", privateTip);
  assert.deepEqual(await cleanup(), blocked);
  git(f.repo, "update-ref", "refs/heads/local-work", privateTip);
  assert.deepEqual(await cleanup(), blocked);
  git(f.origin, "fetch", "-q", workspace, "HEAD:refs/heads/delivered");
  git(f.repo, "fetch", "-q", "origin", "delivered");
  git(f.repo, "update-ref", "-d", f.targetRef);
  assert.deepEqual(await cleanup(), blocked);
  git(f.repo, "symbolic-ref", f.targetRef, "refs/remotes/origin/delivered");
  assert.deepEqual(await cleanup(), blocked);
  git(f.repo, "symbolic-ref", "--delete", f.targetRef);
  git(f.repo, "update-ref", f.targetRef, f.remoteHead);
  assert.deepEqual(await cleanup(), { status: "removed" });
  assert.equal(git(f.repo, "rev-parse", "refs/heads/local-work"), privateTip);
});

test("cleanup blocks when untracked status output would exceed the Git command buffer", async (t) => {
  const root = scratch(t, tmpdir());
  const workflow = repository(join(root, "repo"));
  const workspace = join(root, ".durable-worktrees", id);
  git(workflow.repoRoot, "worktree", "add", "-qb", branch, workspace, "HEAD");
  const file = (number: number) => join(workspace, `${number}-${"x".repeat(215)}`);
  for (let number = 0; number < 5_000; number++) writeFileSync(file(number), "");
  const provider = gitWorktrees([root]);
  assert.deepEqual(await provider.cleanup(workflow, id, workspace), { status: "blocked", reason: "dirty_worktree" });
  assert.ok(existsSync(file(0)));
  assert.ok(existsSync(file(4_999)));
  assert.equal(git(workspace, "branch", "--show-current"), branch);
});

test("cleanup stops retrying a clean worktree with an initialized submodule", async (t) => {
  const root = scratch(t, tmpdir());
  const workflow = repository(join(root, "repo"));
  const submodule = repository(join(root, "submodule"));
  const workspace = join(root, ".durable-worktrees", id);
  git(workflow.repoRoot, "-c", "protocol.file.allow=always", "submodule", "add", "-q", submodule.repoRoot, "library");
  git(workflow.repoRoot, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-qm", "add submodule");
  git(workflow.repoRoot, "worktree", "add", "-qb", branch, workspace, "HEAD");
  git(workspace, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--quiet");
  assert.equal(git(workspace, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"), "");
  const provider = gitWorktrees([root]);
  assert.deepEqual(await provider.cleanup(workflow, id, workspace), { status: "blocked", reason: "worktree_submodules" });
  assert.ok(existsSync(join(workspace, "library", ".git")));
  assert.equal(git(workspace, "branch", "--show-current"), branch);
});

test("cleanup falls back when Worktrunk lacks a flag and reclaims a controlled legacy worktree", async (t) => {
  const f = fixture(t);
  const workspace = f.provider.path(f.workflow, id);
  await f.provider.ensure(f.workflow, id, workspace, true);
  writeFileSync(f.configFile, JSON.stringify({ template: `${f.parent}/{{ repo }}/{{ branch | sanitize }}`, unsupportedRemove: true }));
  assert.deepEqual(await f.provider.cleanup(f.workflow, id, workspace), { status: "removed" });
  const root = scratch(t, tmpdir());
  const legacy = join(root, ".durable-worktrees", id);
  const workflow = repository(join(root, "repo"));
  git(workflow.repoRoot, "worktree", "add", "-qb", branch, legacy, "HEAD");
  const provider = gitWorktrees([root], { wtBin: join(root, "missing-wt"), trustFile: join(root, "missing-trust") });
  assert.deepEqual(await provider.cleanup(workflow, id, legacy), { status: "removed" });
  assert.deepEqual(await provider.cleanup(workflow, id, legacy), { status: "removed" });
  assert.equal(existsSync(legacy), false);
});

test("cleanup removes only the matching prunable registration and preserves any staged changes", async (t) => {
  const f = fixture(t);
  const { repoRoot } = f.workflow;
  const workspace = f.provider.path(f.workflow, id);
  await f.provider.ensure(f.workflow, id, workspace, true);
  const other = join(f.root, "different-stale-worktree");
  git(repoRoot, "worktree", "add", "-q", "--detach", other, "HEAD");
  rmSync(other, { recursive: true });
  const index = join(git(workspace, "rev-parse", "--absolute-git-dir"), "index");
  const cleanIndex = readFileSync(index);
  writeFileSync(join(workspace, "staged"), "keep the index\n");
  git(workspace, "add", "staged");
  rmSync(workspace, { recursive: true });
  assert.deepEqual(await f.provider.cleanup(f.workflow, id, workspace), { status: "blocked", reason: "dirty_worktree" });
  writeFileSync(index, cleanIndex);
  assert.deepEqual(await f.provider.cleanup(f.workflow, id, workspace), { status: "removed" });
  assert.ok(git(repoRoot, "worktree", "list", "--porcelain").includes(`worktree ${other}`));
  assert.equal(git(repoRoot, "branch", "--list", branch), "");
});

test("cleanup preserves a ref checked out elsewhere or advanced during removal", async (t) => {
  const f = fixture(t);
  const { repoRoot } = f.workflow;
  const workspace = f.provider.path(f.workflow, id);
  await f.provider.ensure(f.workflow, id, workspace, true);
  git(workspace, "switch", "-q", "--detach");
  const other = join(f.root, "holds-branch");
  git(repoRoot, "worktree", "add", "-q", other, branch);
  assert.deepEqual(await f.provider.cleanup(f.workflow, id, workspace), { status: "blocked", reason: "branch_in_use" });
  git(other, "switch", "-q", "--detach");
  git(other, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false",
    "commit", "--allow-empty", "-qm", "new tip");
  const newTip = git(other, "rev-parse", "HEAD");
  writeFileSync(f.configFile, JSON.stringify({ template: `${f.parent}/{{ repo }}/{{ branch | sanitize }}`, advanceAfterRemove: newTip }));
  assert.equal((await f.provider.cleanup(f.workflow, id, workspace)).status, "unavailable");
  assert.equal(existsSync(workspace), false);
  assert.equal(git(repoRoot, "rev-parse", branch), newTip);
  assert.deepEqual(await f.provider.cleanup(f.workflow, id, workspace), { status: "blocked", reason: "unpushed_commits" });
  git(repoRoot, "symbolic-ref", `refs/heads/${branch}`, "refs/heads/preserve");
  const unexpectedRef = { status: "blocked", reason: "unexpected_ref" };
  assert.deepEqual(await f.provider.cleanup(f.workflow, id, workspace), unexpectedRef);
  git(repoRoot, "update-ref", "refs/heads/preserve", newTip);
  assert.deepEqual(await f.provider.cleanup(f.workflow, id, workspace), unexpectedRef);
  assert.equal(git(repoRoot, "rev-parse", "preserve"), newTip);
});

test("resolveWorkspaceReadPath allows inside files and rejects traversal, sibling prefixes, and external symlinks", t => {
  const root = scratch(t, tmpdir());
  const workspace = join(root, "ws");
  const sibling = join(root, "ws-sibling");
  mkdirSync(join(workspace, "sub"), { recursive: true });
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(workspace, "inside.txt"), "inside\n");
  writeFileSync(join(workspace, "sub", "nested.txt"), "nested\n");
  writeFileSync(join(root, "outside-marker.txt"), "outside-secret\n");
  writeFileSync(join(sibling, "secret.txt"), "sibling-secret\n");
  symlinkSync(join(root, "outside-marker.txt"), join(workspace, "outside-link.txt"));

  assert.equal(resolveWorkspaceReadPath(workspace, "inside.txt"), realpathSync.native(join(workspace, "inside.txt")));
  assert.equal(resolveWorkspaceReadPath(workspace, "sub/nested.txt"), realpathSync.native(join(workspace, "sub", "nested.txt")));

  assert.throws(() => resolveWorkspaceReadPath(workspace, "../outside-marker.txt"), /workspace_escape/);
  assert.throws(() => resolveWorkspaceReadPath(workspace, "../ws-sibling/secret.txt"), /workspace_escape/);
  assert.throws(() => resolveWorkspaceReadPath(workspace, "outside-link.txt"), /workspace_escape/);
  assert.throws(() => resolveWorkspaceReadPath(workspace, "missing-inside.txt"), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  assert.throws(
    () => buildReadOnlyWorkspaceSeatbeltCommand({ workspaceRoot: workspace, executable: "/bin/cat", platform: "linux" }),
    /seatbelt_unsupported_platform/,
  );
});

test("macOS Seatbelt read-only workspace command confines reads to workspace and denies writes", { skip: process.platform !== "darwin" }, t => {
  const root = scratch(t, tmpdir());
  const workspace = join(root, "ws");
  const secondMarkerDir = scratch(t, tmpdir());
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "inside.txt"), "inside-fixture");
  writeFileSync(join(workspace, "settings.json"), "{\"secret\":\"must-deny\"}");
  writeFileSync(join(root, "outside-marker.txt"), "outside-secret");
  writeFileSync(join(secondMarkerDir, "host-marker.txt"), "second-outside-secret");
  symlinkSync(join(root, "outside-marker.txt"), join(workspace, "outside-link.txt"));

  const runSandboxed = (executable: string, args: string[]) => {
    const cmd = buildReadOnlyWorkspaceSeatbeltCommand({
      workspaceRoot: workspace,
      executable,
      args,
    });
    return execFileSync(cmd.command, cmd.args, { cwd: workspace, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  };

  // Inside workspace read succeeds for both /bin/cat and Node
  assert.equal(runSandboxed("/bin/cat", ["inside.txt"]), "inside-fixture");
  assert.equal(
    runSandboxed(process.execPath, ["-e", "process.stdout.write(require('node:fs').readFileSync('inside.txt', 'utf8'))"]),
    "inside-fixture",
  );

  // Undeclared system/host path (/etc/hosts) fails with permission denied
  assert.throws(
    () => runSandboxed("/bin/cat", ["/etc/hosts"]),
    (error: { status?: number; stderr?: string }) => error.status !== 0 && /Operation not permitted|Permission denied/i.test(error.stderr ?? ""),
  );

  // settings.json even inside workspace fails with permission denied
  assert.throws(
    () => runSandboxed("/bin/cat", ["settings.json"]),
    (error: { status?: number; stderr?: string }) => error.status !== 0 && /Operation not permitted|Permission denied/i.test(error.stderr ?? ""),
  );

  // Traversal outside workspace fails with permission denied
  assert.throws(
    () => runSandboxed("/bin/cat", ["../outside-marker.txt"]),
    (error: { status?: number; stderr?: string }) => error.status !== 0 && /Operation not permitted|Permission denied/i.test(error.stderr ?? ""),
  );

  // Internal symlink to outside file fails with permission denied
  assert.throws(
    () => runSandboxed("/bin/cat", ["outside-link.txt"]),
    (error: { status?: number; stderr?: string }) => error.status !== 0 && /Operation not permitted|Permission denied/i.test(error.stderr ?? ""),
  );

  // Second external host marker dir fails with permission denied
  assert.throws(
    () => runSandboxed("/bin/cat", [join(secondMarkerDir, "host-marker.txt")]),
    (error: { status?: number; stderr?: string }) => error.status !== 0 && /Operation not permitted|Permission denied/i.test(error.stderr ?? ""),
  );

  // File write inside workspace fails with permission denied
  assert.throws(
    () => runSandboxed("/bin/sh", ["-c", "echo nope > write-attempt.txt"]),
    (error: { status?: number; stderr?: string }) => error.status !== 0 && /Operation not permitted|Permission denied/i.test(error.stderr ?? ""),
  );
  assert.equal(existsSync(join(workspace, "write-attempt.txt")), false);
});

test("inspectCleanliness reports clean for clean worktree with origin/<baseBranch>, local <baseBranch>, and null/undefined baseBranch", async t => {
  const root = scratch(t, tmpdir());
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "tracked.txt"), "initial\n");
  git(repo, "add", "tracked.txt");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-qm", "initial");

  const wt = join(root, "wt-clean");
  git(repo, "-c", "core.hooksPath=/dev/null", "worktree", "add", "-qb", "feat/clean", wt, "main");

  // Local-only baseBranch ("main")
  assert.equal(await inspectCleanliness(repo, "main", wt, { trustedRoots: [root] }), "clean");
  // null / undefined baseBranch falls back to repoRoot HEAD
  assert.equal(await inspectCleanliness(repo, null, wt, { trustedRoots: [root] }), "clean");
  assert.equal(await inspectCleanliness(repo, undefined, wt, { trustedRoots: [root] }), "clean");

  // With refs/remotes/origin/main
  const mainSha = git(repo, "rev-parse", "main");
  git(repo, "update-ref", "refs/remotes/origin/main", mainSha);
  assert.equal(await inspectCleanliness(repo, "main", wt), "clean");
});

test("inspectCleanliness reports dirty_or_ahead for unstaged, staged, untracked, and skip-worktree changes", async t => {
  const root = scratch(t, tmpdir());
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "tracked.txt"), "initial\n");
  git(repo, "add", "tracked.txt");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-qm", "initial");

  const wt = join(root, "wt-dirty");
  git(repo, "-c", "core.hooksPath=/dev/null", "worktree", "add", "-qb", "feat/dirty", wt, "main");

  // 1. Unstaged modification
  writeFileSync(join(wt, "tracked.txt"), "unstaged\n");
  assert.equal(await inspectCleanliness(repo, "main", wt), "dirty_or_ahead");
  git(wt, "checkout", "--", "tracked.txt");
  assert.equal(await inspectCleanliness(repo, "main", wt), "clean");

  // 2. Staged change
  writeFileSync(join(wt, "tracked.txt"), "staged\n");
  git(wt, "add", "tracked.txt");
  assert.equal(await inspectCleanliness(repo, "main", wt), "dirty_or_ahead");
  git(wt, "reset", "--hard", "HEAD", "-q");
  assert.equal(await inspectCleanliness(repo, "main", wt), "clean");

  // 3. Untracked file
  writeFileSync(join(wt, "untracked.txt"), "untracked\n");
  assert.equal(await inspectCleanliness(repo, "main", wt), "dirty_or_ahead");
  rmSync(join(wt, "untracked.txt"));
  assert.equal(await inspectCleanliness(repo, "main", wt), "clean");

  // 4. Skip-worktree index flag
  git(wt, "update-index", "--skip-worktree", "tracked.txt");
  assert.equal(await inspectCleanliness(repo, "main", wt), "dirty_or_ahead");
});

test("inspectCleanliness reports dirty_or_ahead for ahead commits and clean once merged into origin/<baseBranch>", async t => {
  const root = scratch(t, tmpdir());
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "tracked.txt"), "initial\n");
  git(repo, "add", "tracked.txt");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-qm", "initial");
  git(repo, "update-ref", "refs/remotes/origin/main", git(repo, "rev-parse", "main"));

  const wt = join(root, "wt-ahead");
  git(repo, "-c", "core.hooksPath=/dev/null", "worktree", "add", "-qb", "feat/ahead", wt, "main");

  writeFileSync(join(wt, "tracked.txt"), "committed\n");
  git(wt, "add", "tracked.txt");
  git(wt, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-qm", "ahead commit");

  // Clean working tree, but 1 commit ahead of origin/main -> dirty_or_ahead
  assert.equal(await inspectCleanliness(repo, "main", wt), "dirty_or_ahead");

  // Fast-forward origin/main to include the commit -> 0 ahead commits -> clean
  const aheadSha = git(wt, "rev-parse", "HEAD");
  git(repo, "update-ref", "refs/remotes/origin/main", aheadSha);
  assert.equal(await inspectCleanliness(repo, "main", wt), "clean");
});

test("inspectCleanliness fails closed to unavailable on invalid, missing, main, untrusted, in-progress, or aborted inputs", async t => {
  const root = scratch(t, tmpdir());
  const otherRoot = scratch(t, tmpdir());
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "tracked.txt"), "initial\n");
  git(repo, "add", "tracked.txt");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-qm", "initial");

  const wt = join(root, "wt-check");
  git(repo, "-c", "core.hooksPath=/dev/null", "worktree", "add", "-qb", "feat/check", wt, "main");
  const wtGitDir = git(wt, "rev-parse", "--path-format=absolute", "--git-dir");

  // Missing worktree
  assert.equal(await inspectCleanliness(repo, "main", join(root, "missing-wt")), "unavailable");
  // Main repo path passed as worktree
  assert.equal(await inspectCleanliness(repo, "main", repo), "unavailable");
  // Relative paths
  assert.equal(await inspectCleanliness("relative/repo", "main", wt), "unavailable");
  assert.equal(await inspectCleanliness(repo, "main", "relative/wt"), "unavailable");
  // Invalid baseBranch
  assert.equal(await inspectCleanliness(repo, "", wt), "unavailable");
  assert.equal(await inspectCleanliness(repo, "HEAD", wt), "unavailable");
  assert.equal(await inspectCleanliness(repo, "bad..branch", wt), "unavailable");
  // Missing baseBranch ref
  assert.equal(await inspectCleanliness(repo, "nonexistent-branch", wt), "unavailable");
  // Untrusted path outside trustedRoots
  assert.equal(await inspectCleanliness(repo, "main", wt, { trustedRoots: [otherRoot] }), "unavailable");
  // Symlink worktree
  const symlinkWt = join(root, "wt-symlink");
  symlinkSync(wt, symlinkWt);
  assert.equal(await inspectCleanliness(repo, "main", symlinkWt), "unavailable");
  // Aborted signal
  const ac = new AbortController();
  ac.abort();
  assert.equal(await inspectCleanliness(repo, "main", wt, { signal: ac.signal }), "unavailable");

  // MERGE_HEAD in progress
  const headSha = git(wt, "rev-parse", "HEAD");
  writeFileSync(join(wtGitDir, "MERGE_HEAD"), `${headSha}\n`);
  assert.equal(await inspectCleanliness(repo, "main", wt), "unavailable");
  rmSync(join(wtGitDir, "MERGE_HEAD"));
  assert.equal(await inspectCleanliness(repo, "main", wt), "clean");

  // .lock file in progress
  writeFileSync(join(wtGitDir, "index.lock"), "");
  assert.equal(await inspectCleanliness(repo, "main", wt), "unavailable");
  rmSync(join(wtGitDir, "index.lock"));
  assert.equal(await inspectCleanliness(repo, "main", wt), "clean");
});

test("inspectCleanliness accepts clean SHA-256 Git repositories and worktrees", async t => {
  const root = scratch(t, tmpdir());
  const repo = join(root, "repo-sha256");
  mkdirSync(repo);
  git(repo, "init", "--object-format=sha256", "-q", "-b", "main");
  writeFileSync(join(repo, "tracked.txt"), "initial\n");
  git(repo, "add", "tracked.txt");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-qm", "initial");

  const wt = join(root, "wt-sha256");
  git(repo, "-c", "core.hooksPath=/dev/null", "worktree", "add", "-qb", "feat/sha256", wt, "main");
  assert.equal(await inspectCleanliness(repo, "main", wt, { trustedRoots: [root] }), "clean");
});
