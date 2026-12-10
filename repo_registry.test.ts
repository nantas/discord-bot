import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  discoverRegistryRepos, normalizeGitRemote, parseRegistryText, removeRegistryRepo,
  setRegistryRepoBotEnabled, upsertRegistryRepo, writeInstanceWorkflowOverride,
} from "./repo_registry.ts";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "Synthetic", GIT_AUTHOR_EMAIL: "synthetic@example.test",
      GIT_COMMITTER_NAME: "Synthetic", GIT_COMMITTER_EMAIL: "synthetic@example.test",
    },
  });
}

/** Every synthetic repository, registry and instance directory lives under a private temp root. */
function fixture(context: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "discord-registry-"));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  const registryPath = join(base, "repo_registry.json");
  const repos = join(base, "repos");
  mkdirSync(repos);
  const alpha = join(repos, "alpha");
  mkdirSync(alpha);
  git(alpha, "init", "-q", "-b", "main");
  writeFileSync(join(alpha, "AGENTS.md"), "synthetic repository instructions");
  git(alpha, "remote", "add", "origin", "git@github.com:Owner/Alpha.git");
  git(alpha, "add", "-A");
  git(alpha, "commit", "-q", "-m", "synthetic baseline");
  const worktree = join(base, "alpha-worktree");
  git(alpha, "worktree", "add", "-q", "--detach", worktree, "HEAD");
  const beta = join(repos, "beta");
  mkdirSync(beta);
  git(beta, "init", "-q", "-b", "main");
  git(beta, "remote", "add", "origin", "https://github.com/nantas/discord-bot.git");
  const gamma = join(repos, "gamma");
  mkdirSync(gamma);
  git(gamma, "init", "-q", "-b", "main");
  const dead = join(base, "missing-repo");
  const plainFile = join(base, "plain-file");
  writeFileSync(plainFile, "not a directory");
  const instanceDir = join(base, "instance");
  mkdirSync(instanceDir, { mode: 0o700 });
  function writeRegistry(entries: Record<string, unknown>) {
    writeFileSync(registryPath, JSON.stringify({ repos: entries }), { mode: 0o600 });
  }
  return { base, registryPath, repos, alpha, worktree, beta, gamma, dead, plainFile, instanceDir, writeRegistry };
}

test("discovers enabled repositories and skips dead paths without failing the registry", context => {
  const f = fixture(context);
  const warnings: string[] = [];
  // Private sentinels prove that warnings never carry a raw alias or a local path.
  const aliasSentinel = "alias-sentinel-do-not-leak";
  f.writeRegistry({
    alpha: { path: f.alpha },
    beta: { path: f.beta, bot: true },
    gamma: { path: f.gamma, bot: false },
    [aliasSentinel]: { path: f.dead },
    file: { path: f.plainFile },
  });
  const before = readFileSync(f.registryPath, "utf8");
  const discovered = discoverRegistryRepos({ registryPath: f.registryPath, onWarning: (message) => warnings.push(message) });
  assert.equal(readFileSync(f.registryPath, "utf8"), before, "discovery never writes back to the registry");
  assert.deepEqual(discovered.repos.map((repo) => repo.id), ["alpha", "beta"]);
  assert.deepEqual(discovered.repos.map((repo) => repo.botEnabled), [true, true]);
  assert.deepEqual(discovered.repos[0], {
    id: "alpha",
    path: f.alpha,
    canonicalPath: realpathSync.native(f.alpha),
    botEnabled: true,
    repository: "owner/alpha",
    hasAgentsMd: true,
  });
  assert.equal(discovered.repos[1].repository, "nantas/discord-bot");
  assert.equal(discovered.repos[1].hasAgentsMd, false);
  assert.deepEqual(discovered.skipped, [
    { id: aliasSentinel, path: f.dead, reason: "missing_or_not_directory", botEnabled: true },
    { id: "file", path: f.plainFile, reason: "missing_or_not_directory", botEnabled: true },
  ]);
  assert.deepEqual(warnings, [
    "repo_registry_entry_skipped:#3:missing_or_not_directory",
    "repo_registry_entry_skipped:#4:missing_or_not_directory",
  ]);
  for (const warning of warnings) {
    assert.ok(!warning.includes(aliasSentinel), `warning leaked a registry alias: ${warning}`);
    assert.ok(!warning.includes(f.base), `warning leaked a local path: ${warning}`);
  }

  const all = discoverRegistryRepos({ registryPath: f.registryPath, includeDisabled: true });
  assert.deepEqual(all.repos.map((repo) => [repo.id, repo.botEnabled]),
    [["alpha", true], ["beta", true], ["gamma", false]]);
  assert.equal(all.repos[2].repository, null);
  assert.deepEqual(all.skipped.map((entry) => entry.id), [aliasSentinel, "file"]);

  const missingPath = join(f.base, "absent.json");
  const missing = discoverRegistryRepos({ registryPath: missingPath, onWarning: (message) => warnings.push(message) });
  assert.deepEqual(missing, { repos: [], skipped: [] });
  assert.equal(warnings.at(-1), "repo_registry_unreadable");
  assert.ok(!warnings.at(-1)?.includes(missingPath));
});

test("reads canonical owner/repo from ordinary and linked-worktree Git remotes", context => {
  const f = fixture(context);
  assert.equal(lstatSync(join(f.worktree, ".git")).isFile(), true, "a linked worktree stores a gitdir pointer file");
  f.writeRegistry({ worktree: { path: f.worktree } });
  const [repo] = discoverRegistryRepos({ registryPath: f.registryPath }).repos;
  assert.equal(repo.repository, "owner/alpha");
  assert.equal(repo.canonicalPath, realpathSync.native(f.worktree));
  assert.equal(repo.hasAgentsMd, true);

  // A registered subdirectory belongs to no repository of its own: Git would otherwise report the
  // enclosing repository's identity for it.
  const nested = join(f.alpha, "nested");
  mkdirSync(nested);
  f.writeRegistry({ nested: { path: nested } });
  assert.equal(discoverRegistryRepos({ registryPath: f.registryPath }).repos[0].repository, null);
  f.writeRegistry({ outside: { path: f.repos } });
  assert.equal(discoverRegistryRepos({ registryPath: f.registryPath }).repos[0].repository, null);

  for (const [remote, expected] of [
    ["https://github.com/Owner/Repo.git", "owner/repo"],
    ["https://github.com/Owner/Repo", "owner/repo"],
    ["https://www.github.com/Owner/Repo.git/", "owner/repo"],
    ["git@github.com:Owner/Repo.git", "owner/repo"],
    ["ssh://git@github.com/Owner/Repo.git", "owner/repo"],
    ["git://github.com/owner/repo.git", "owner/repo"],
    ["ssh://git@github.com:22/Owner/Repo.git", "owner/repo"],
    ["https://github.com:443/Owner/Repo.git", "owner/repo"],
    ["http://github.com:80/owner/repo", "owner/repo"],
    ["git://github.com:9418/owner/repo.git", "owner/repo"],
    ["ssh://git@github.com:2222/Owner/Repo.git", null],
    ["https://github.com:8443/Owner/Repo.git", null],
    ["https://github.com/Owner/Repo?", null],
    ["https://github.com/Owner/Repo#", null],
    ["https://github.com/Owner/%2e/Repo", null],
    ["https://github.com/Owner/./Repo", null],
    ["https://github.com/Owner/../Repo", null],
    ["https://github.com/owner/repo?ref=main", null],
    ["https://github.com/owner/repo#readme", null],
    ["https://github.com/owner/repo/tree/main", null],
    ["https://github.com/owner/%2Frepo", null],
    ["https://gitlab.com/owner/repo.git", null],
    ["/Volumes/scratch/repo.git", null],
    ["https://github.com/owner", null],
    ["", null],
  ] as const) assert.equal(normalizeGitRemote(remote), expected, remote);
});

test("rejects prototype-related ids instead of silently dropping them on write", context => {
  const f = fixture(context);
  const raw = (id: string) => `{"repos":{"${id}":{"path":"${f.alpha}"}}}`;
  for (const id of ["__proto__", "constructor", "prototype"]) {
    assert.throws(() => parseRegistryText(raw(id)), /registry_invalid/, id);
    assert.throws(() => upsertRegistryRepo(f.registryPath, id, f.alpha), /registry_repo_id_invalid/, id);
  }
  // Names that merely contain those words stay valid and survive a write-then-read round trip.
  f.writeRegistry({ alpha: { path: f.alpha } });
  assert.deepEqual(upsertRegistryRepo(f.registryPath, "proto-constructor-repo", f.gamma), { path: f.gamma });
  const persisted = JSON.parse(readFileSync(f.registryPath, "utf8")) as { repos: Record<string, unknown> };
  assert.deepEqual(persisted.repos["proto-constructor-repo"], { path: f.gamma });
  assert.deepEqual(discoverRegistryRepos({ registryPath: f.registryPath }).repos.map((repo) => repo.id),
    ["alpha", "proto-constructor-repo"]);
});

test("rejects malformed registries, unsafe paths and symlinked registry files", context => {
  const f = fixture(context);
  for (const text of [
    "not json",
    "[]",
    "null",
    JSON.stringify({ repo: {} }),
    JSON.stringify({ repos: [], extra: 1 }),
    JSON.stringify({ repos: {}, extra: 1 }),
    JSON.stringify({ repos: { "owner/repo": { path: f.alpha } } }),
    JSON.stringify({ repos: { alpha: null } }),
    JSON.stringify({ repos: { alpha: { path: "relative/path" } } }),
    JSON.stringify({ repos: { alpha: { path: `${f.base}/../elsewhere` } } }),
    JSON.stringify({ repos: { alpha: { path: `${f.alpha}\0suffix` } } }),
    JSON.stringify({ repos: { alpha: { path: f.alpha.replaceAll("/", "\\") } } }),
    JSON.stringify({ repos: { alpha: { path: f.alpha, bot: "false" } } }),
    JSON.stringify({ repos: { alpha: { path: f.alpha, capability: true } } }),
  ]) assert.throws(() => parseRegistryText(text), /registry_invalid/, text);

  f.writeRegistry({ alpha: { path: f.alpha } });
  const target = join(f.base, "real-registry.json");
  writeFileSync(target, readFileSync(f.registryPath), { mode: 0o600 });
  rmSync(f.registryPath);
  symlinkSync(target, f.registryPath);
  assert.throws(() => discoverRegistryRepos({ registryPath: f.registryPath }), /registry_unsafe/);
});

test("rejects duplicate canonical directories instead of silently aliasing them", context => {
  const f = fixture(context);
  const alias = join(f.repos, "alpha-alias");
  symlinkSync(f.alpha, alias);
  f.writeRegistry({ alpha: { path: f.alpha }, alias: { path: alias } });
  assert.throws(() => discoverRegistryRepos({ registryPath: f.registryPath }), /registry_duplicate_path/);
  // Duplicate detection is independent of whether disabled entries were requested.
  f.writeRegistry({ alpha: { path: f.alpha }, alias: { path: alias, bot: false } });
  for (const includeDisabled of [false, true]) {
    assert.throws(() => discoverRegistryRepos({ registryPath: f.registryPath, includeDisabled }), /registry_duplicate_path/);
  }

  f.writeRegistry({ alpha: { path: alias } });
  assert.equal(discoverRegistryRepos({ registryPath: f.registryPath }).repos[0].canonicalPath, realpathSync.native(f.alpha));
});

test("mutates the registry atomically while preserving every other entry", context => {
  const f = fixture(context);
  f.writeRegistry({ alpha: { path: f.alpha }, beta: { path: f.beta, bot: false } });
  const read = () => JSON.parse(readFileSync(f.registryPath, "utf8")) as { repos: Record<string, unknown> };
  const tempFiles = () => readdirSync(dirname(f.registryPath)).filter((name) => name.endsWith(".tmp"));

  assert.deepEqual(setRegistryRepoBotEnabled(f.registryPath, "beta", true), { path: f.beta });
  assert.deepEqual(read(), { repos: { alpha: { path: f.alpha }, beta: { path: f.beta } } });
  assert.equal(statSync(f.registryPath).mode & 0o777, 0o600);
  assert.deepEqual(tempFiles(), []);

  assert.deepEqual(setRegistryRepoBotEnabled(f.registryPath, "alpha", false), { path: f.alpha, bot: false });
  assert.deepEqual(read().repos, { alpha: { path: f.alpha, bot: false }, beta: { path: f.beta } });
  assert.throws(() => setRegistryRepoBotEnabled(f.registryPath, "unknown", false), /registry_repo_unknown/);

  assert.deepEqual(upsertRegistryRepo(f.registryPath, "gamma", f.gamma), { path: f.gamma });
  assert.deepEqual(read().repos.gamma, { path: f.gamma });
  assert.deepEqual(upsertRegistryRepo(f.registryPath, "gamma", f.gamma, { bot: false }), { path: f.gamma, bot: false });
  assert.deepEqual(read().repos.gamma, { path: f.gamma, bot: false });
  assert.throws(() => upsertRegistryRepo(f.registryPath, "alias", f.alpha), /registry_duplicate_path/);
  assert.throws(() => upsertRegistryRepo(f.registryPath, "owner/repo", f.gamma), /registry_repo_id_invalid/);
  assert.throws(() => upsertRegistryRepo(f.registryPath, "relative", "relative/path"), /registry_path_invalid/);
  assert.throws(() => upsertRegistryRepo(f.registryPath, "missing", f.dead), /registry_path_invalid/);

  const fresh = join(f.base, "fresh", "repo_registry.json");
  mkdirSync(join(f.base, "fresh"));
  upsertRegistryRepo(fresh, "worktree", f.worktree, { bot: false });
  assert.deepEqual(JSON.parse(readFileSync(fresh, "utf8")), { repos: { worktree: { path: f.worktree, bot: false } } });
  assert.throws(() => upsertRegistryRepo(join(f.base, "absent", "repo_registry.json"), "alpha", f.alpha), /registry_unwritable/);
  assert.equal(existsSync(join(f.base, "absent")), false);

  removeRegistryRepo(f.registryPath, "gamma");
  assert.equal(Object.hasOwn(read().repos, "gamma"), false);
  assert.throws(() => removeRegistryRepo(f.registryPath, "gamma"), /registry_repo_unknown/);
  assert.deepEqual(tempFiles(), []);

  const target = join(f.base, "real-registry.json");
  writeFileSync(target, readFileSync(f.registryPath), { mode: 0o600 });
  rmSync(f.registryPath);
  symlinkSync(target, f.registryPath);
  assert.throws(() => setRegistryRepoBotEnabled(f.registryPath, "alpha", true), /registry_unsafe/);
  assert.throws(() => upsertRegistryRepo(f.registryPath, "beta", f.beta), /registry_unsafe/);
  assert.deepEqual(readdirSync(f.base, { recursive: true }).filter((name) => String(name).endsWith(".tmp")), []);
});

test("writes a validated instance-local workflow override atomically", context => {
  const f = fixture(context);
  const workflow = {
    version: 2,
    repository: "Owner/Alpha",
    repoRoot: f.alpha,
    baseBranch: "main",
    discordChannel: "project",
    approval: { approverGroup: "maintainers", discord: true, github: true },
    serviceIdentity: { actorId: "discord-bot", githubApp: "executor" },
    routing: { defaultRoute: "notice" },
  };
  const written = writeInstanceWorkflowOverride(f.instanceDir, workflow);
  assert.equal(written, join(realpathSync(f.instanceDir), "workflows", "owner__alpha.json"));
  assert.deepEqual(JSON.parse(readFileSync(written, "utf8")), workflow);
  assert.equal(statSync(written).mode & 0o777, 0o600);

  for (const [invalid, expected] of [
    [{ ...workflow, repository: "../../escape/repo" }, /实例工作流/],
    [{ ...workflow, version: 1 }, /workflow_invalid/],
    [{ ...workflow, repoRoot: "relative/path" }, /repoRoot/],
    [{ ...workflow, discordChannel: "" }, /实例工作流/],
  ] as const) {
    assert.throws(() => writeInstanceWorkflowOverride(f.instanceDir, invalid), expected);
  }
  assert.deepEqual(JSON.parse(readFileSync(written, "utf8")), workflow, "a rejected workflow never replaces the previous file");
  assert.equal(existsSync(join(f.base, "escape")), false);
  assert.throws(() => writeInstanceWorkflowOverride(join(f.base, "missing-instance"), workflow), /instance_dir_invalid/);

  const elsewhere = join(f.base, "elsewhere-workflow.json");
  writeFileSync(elsewhere, "{}");
  rmSync(written);
  symlinkSync(elsewhere, written);
  assert.throws(() => writeInstanceWorkflowOverride(f.instanceDir, workflow), /workflow_path_invalid/);
});
