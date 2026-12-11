import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareHumanGate, validateHumanGateReply } from "./human_gate.ts";
import { readRepoAtRef, readRepoInstructionContext, readRepoWorkspaceFile, type RepoContextSource } from "./repo_context.ts";

test("registry path read returns current instruction files and no cached copy", () => {
  const scratch = mkdtempSync(join(tmpdir(), "repo-context-"));
  try {
    const repo = join(scratch, "alpha");
    mkdirSync(join(repo, "prompts"), { recursive: true });
    writeFileSync(join(repo, "AGENTS.md"), "alpha one\n");
    writeFileSync(join(repo, "prompts", "note.md"), "note one\n");
    const registry = writeRegistry(scratch, { alpha: repo });
    const first = readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(repo), registryPath: registry,
    });
    assert.equal(first.context.repository, "fixture/alpha");
    assert.equal(first.context.agentsPath, "AGENTS.md");
    assert.deepEqual(first.context.promptPaths, ["prompts/note.md"]);
    assert.equal(first.agentsText, "alpha one\n");
    assert.deepEqual(first.prompts, [{ relativePath: "prompts/note.md", text: "note one\n" }]);
    writeFileSync(join(repo, "AGENTS.md"), "alpha two\n");
    const second = readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(repo), registryPath: registry,
    });
    assert.equal(second.agentsText, "alpha two\n");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("workspace reads reject parent segments, outside absolute paths, and external symlinks", () => {
  const scratch = mkdtempSync(join(tmpdir(), "repo-context-escape-"));
  try {
    const repo = join(scratch, "alpha");
    const outside = join(scratch, "outside.txt");
    mkdirSync(repo);
    writeFileSync(outside, "secret\n");
    writeFileSync(join(repo, "AGENTS.md"), "inside\n");
    assert.throws(() => readRepoWorkspaceFile(repo, "../outside.txt"), /workspace_escape/);
    assert.throws(() => readRepoWorkspaceFile(repo, "../alpha/AGENTS.md"), /workspace_escape/);
    assert.throws(() => readRepoWorkspaceFile(repo, outside), /workspace_escape/);
    rmSync(join(repo, "AGENTS.md"));
    symlinkSync(outside, join(repo, "AGENTS.md"));
    const registry = writeRegistry(scratch, { alpha: repo });
    const read = () => readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(repo), registryPath: registry,
    });
    assert.throws(read, /workspace_escape/);
    rmSync(join(repo, "AGENTS.md"));
    writeFileSync(join(repo, "AGENTS.md"), "inside\n");
    mkdirSync(join(repo, "prompts"));
    symlinkSync(outside, join(repo, "prompts", "outside.md"));
    assert.throws(read, /workspace_escape/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a directory switched during open cannot return external bytes even if restored before fstat", (t) => {
  const scratch = fs.realpathSync.native(mkdtempSync(join(tmpdir(), "repo-context-race-")));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = join(scratch, "repo");
  const dir = join(repo, "dir");
  const parked = join(repo, "parked");
  const outside = join(scratch, "outside");
  const target = join(dir, "AGENTS.md");
  mkdirSync(dir, { recursive: true });
  mkdirSync(outside);
  writeFileSync(target, "SAFE");
  writeFileSync(join(outside, "AGENTS.md"), "SECRET");
  assert.equal(readRepoWorkspaceFile(repo, "dir/AGENTS.md"), "SAFE");
  const open = fs.openSync;
  const read = fs.readFileSync;
  let swapped = false;
  let openedFd: number | undefined;
  let readFromSwappedFile = false;
  t.mock.method(fs, "readFileSync", (path: Parameters<typeof read>[0], options: Parameters<typeof read>[1]) => {
    if (path === openedFd) readFromSwappedFile = true;
    return read(path, options);
  });
  t.mock.method(fs, "openSync", (path: Parameters<typeof open>[0], flags: Parameters<typeof open>[1], mode: Parameters<typeof open>[2]) => {
    if (path !== target) return open(path, flags, mode);
    swapped = true;
    renameSync(dir, parked);
    symlinkSync(outside, dir);
    try {
      openedFd = open(path, flags, mode);
      return openedFd;
    } finally {
      unlinkSync(dir);
      renameSync(parked, dir);
    }
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => readRepoWorkspaceFile(repo, "dir/AGENTS.md"), /workspace_escape/);
    assert.equal(swapped, true);
    assert.notEqual(openedFd, undefined);
    assert.equal(readFromSwappedFile, false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("invalid registries, missing admission, and channel exclusion are rejected", () => {
  const scratch = mkdtempSync(join(tmpdir(), "repo-context-invalid-"));
  try {
    const repo = join(scratch, "alpha");
    const other = join(scratch, "other");
    mkdirSync(repo);
    mkdirSync(other);
    writeFileSync(join(repo, "AGENTS.md"), "alpha\n");
    const registry = writeRegistry(scratch, { alpha: repo });
    writeFileSync(join(scratch, "extra-top.json"), JSON.stringify({ repos: { alpha: { path: repo } }, extra: true }));
    writeFileSync(join(scratch, "extra-entry.json"), JSON.stringify({ repos: { alpha: { path: repo, sha: "1" } } }));
    writeFileSync(join(scratch, "array.json"), JSON.stringify({ repos: [{ path: repo }] }));
    writeFileSync(join(scratch, "relative.json"), JSON.stringify({ repos: { alpha: { path: "relative/path" } } }));
    writeFileSync(join(scratch, "parent.json"), JSON.stringify({ repos: { alpha: { path: `${repo}/../other` } } }));
    symlinkSync(repo, join(scratch, "alias"));
    writeFileSync(join(scratch, "duplicate.json"), JSON.stringify({ repos: { alpha: { path: repo }, alias: { path: join(scratch, "alias") } } }));
    assert.throws(() => readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(repo), registryPath: join(scratch, "extra-top.json"),
    }), /registry_invalid/);
    assert.throws(() => readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(repo), registryPath: join(scratch, "extra-entry.json"),
    }), /registry_invalid/);
    assert.throws(() => readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(repo), registryPath: join(scratch, "array.json"),
    }), /registry_invalid/);
    assert.throws(() => readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(repo), registryPath: join(scratch, "relative.json"),
    }), /registry_invalid/);
    assert.throws(() => readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(repo), registryPath: join(scratch, "parent.json"),
    }), /registry_invalid/);
    assert.throws(() => readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(repo), registryPath: join(scratch, "duplicate.json"),
    }), /registry_invalid/);
    const linkedRegistry = join(scratch, "linked-registry.json");
    symlinkSync(registry, linkedRegistry);
    assert.throws(() => readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(repo), registryPath: linkedRegistry,
    }), /registry_invalid/);
    assert.throws(() => readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(other), registryPath: registry,
    }), /registry_path_mismatch/);
    assert.throws(() => readRepoInstructionContext({
      repository: "fixture/missing", allowedRepos: ["fixture/missing"], config: workflow(repo), registryPath: registry,
    }), /repository_not_admitted/);
    assert.throws(() => readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: [], config: workflow(repo), registryPath: registry,
    }), /repository_not_allowed/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("unrelated dead or non-directory registry entries are skipped while missing requested repo fails", () => {
  const scratch = mkdtempSync(join(tmpdir(), "repo-context-dead-"));
  try {
    const repo = join(scratch, "alpha");
    const notADir = join(scratch, "regular-file");
    const deadRepo = join(scratch, "does-not-exist");
    mkdirSync(repo);
    writeFileSync(join(repo, "AGENTS.md"), "alpha ok\n");
    writeFileSync(notADir, "not a directory\n");
    const registry = writeRegistry(scratch, {
      alpha: repo,
      "secret-alias-dead": deadRepo,
      "secret-alias-file": notADir,
    });
    const warnings: string[] = [];
    const read = readRepoInstructionContext({
      repository: "fixture/alpha",
      allowedRepos: ["fixture/alpha"],
      config: workflow(repo),
      registryPath: registry,
      onWarning: (msg) => warnings.push(msg),
    });
    assert.equal(read.agentsText, "alpha ok\n");
    assert.equal(warnings.length, 2);
    assert.ok(warnings.some((w) => w.includes("#2") && w.includes("missing_or_unreadable")));
    assert.ok(warnings.some((w) => w.includes("#3") && w.includes("not_a_directory")));
    for (const w of warnings) {
      assert.equal(w.includes("secret-alias"), false);
      assert.equal(w.includes(deadRepo), false);
      assert.equal(w.includes(notADir), false);
    }

    assert.throws(() => readRepoInstructionContext({
      repository: "fixture/alpha",
      allowedRepos: ["fixture/alpha"],
      config: workflow(deadRepo),
      registryPath: registry,
      onWarning: () => {},
    }), /registry_path_mismatch/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a second repository completes a gate roundtrip from its own instruction file", () => {
  const scratch = mkdtempSync(join(tmpdir(), "repo-context-beta-"));
  try {
    const repo = join(scratch, "beta");
    mkdirSync(repo);
    writeFileSync(join(repo, "AGENTS.md"), "beta instructions\n");
    const registry = writeRegistry(scratch, { beta: repo });
    const read = readRepoInstructionContext({
      repository: "fixture/beta", allowedRepos: ["fixture/beta"], config: workflow(repo), registryPath: registry, mode: "write",
    });
    assert.deepEqual(read.context.promptPaths, []);
    assert.equal(read.agentsText, "beta instructions\n");
    const gateId = "12".repeat(32);
    const prepared = prepareHumanGate({
      gateId, workId: "work-beta", entry: "ask_operator", kind: "decision", recognized: true,
      title: "choose", prompt: read.agentsText, options: [{ id: "go", label: "Go" }], knownSecrets: [], webPort: 4180,
    });
    const accepted = validateHumanGateReply(prepared.request, {
      gateId, payloadHash: prepared.request.payload.payloadHash, actorId: "42", sha: null, optionId: "go", inputText: null,
    }, ["42"]);
    assert.equal(accepted.optionId, "go");
    assert.equal(prepared.request.payload.verbatimRequired.prompt, "beta instructions\n");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("registry bot flag allows omitted or true and rejects false with repository_disabled", () => {
  const scratch = mkdtempSync(join(tmpdir(), "repo-context-bot-flag-"));
  try {
    const enabledRepo = join(scratch, "enabled");
    const omittedRepo = join(scratch, "omitted");
    const disabledRepo = join(scratch, "disabled");
    for (const dir of [enabledRepo, omittedRepo, disabledRepo]) {
      mkdirSync(dir);
      writeFileSync(join(dir, "AGENTS.md"), "ok\n");
    }
    const registry = join(scratch, "registry.json");
    writeFileSync(registry, JSON.stringify({
      repos: {
        enabled: { path: enabledRepo, bot: true },
        omitted: { path: omittedRepo },
        disabled: { path: disabledRepo, bot: false },
      },
    }));
    const enabledRead = readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(enabledRepo), registryPath: registry,
    });
    assert.equal(enabledRead.agentsText, "ok\n");
    const omittedRead = readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(omittedRepo), registryPath: registry,
    });
    assert.equal(omittedRead.agentsText, "ok\n");
    assert.throws(() => readRepoInstructionContext({
      repository: "fixture/alpha", allowedRepos: ["fixture/alpha"], config: workflow(disabledRepo), registryPath: registry,
    }), /repository_disabled/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("instruction modules do not name target workflow branches", () => {
  const source = `${readFileSync(new URL("./repo_context.ts", import.meta.url), "utf8")}\n${readFileSync(new URL("./human_gate.ts", import.meta.url), "utf8")}`;
  for (const name of ["EXEC", "CONSULT", "REVIEW", "dwbonk", "fixture"]) assert.equal(source.includes(name), false, name);
});

function workflow(repoRoot: string): RepoContextSource {
  return { workflows: new Map([["fixture/alpha", { repoRoot }], ["fixture/beta", { repoRoot }]]) };
}

function writeRegistry(scratch: string, repos: Record<string, string>) {
  const path = join(scratch, "registry.json");
  writeFileSync(path, JSON.stringify({ repos: Object.fromEntries(Object.entries(repos).map(([id, repoPath]) => [id, { path: repoPath }])) }));
  return path;
}

function initGitRepo(repoPath: string, extraInitArgs: readonly string[] = []) {
  mkdirSync(repoPath, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", repoPath, ...args], { encoding: "utf8" });
  git("init", "-b", "main", ...extraInitArgs);
  git("config", "user.name", "Test User");
  git("config", "user.email", "test@example.com");
  return git;
}

test("readRepoAtRef reads file, grep, and log from baseBranch ignoring dirty working tree and untracked secrets", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "repo-ref-read-"));
  try {
    const repo = join(scratch, "repo");
    const git = initGitRepo(repo);
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "app.ts"), "export const version = 1;\nexport const flag = '--open-files-in-pager=sh';\nexport const opt = '-e';\n");
    writeFileSync(join(repo, "README.md"), "# Test Repo\n");
    git("add", ".");
    git("commit", "-m", "feat: initial commit");

    writeFileSync(join(repo, "src", "app.ts"), "export const version = 2;\n");
    git("add", "src/app.ts");
    git("commit", "-m", "feat: bump version");

    // Dirty uncommitted edit and untracked secret in working tree
    writeFileSync(join(repo, "src", "app.ts"), "DIRTY_UNCOMMITTED_CHANGE\n");
    writeFileSync(join(repo, "untracked_secret.txt"), "UNTRACKED_SECRET_VALUE\n");

    // Pollute GIT_DIR / GIT_WORK_TREE in process.env to verify sanitized env strips them
    const prevGitDir = process.env.GIT_DIR;
    const prevWorkTree = process.env.GIT_WORK_TREE;
    process.env.GIT_DIR = join(scratch, "nonexistent.git");
    process.env.GIT_WORK_TREE = scratch;
    try {
      const fileRes = await readRepoAtRef({
        repoRoot: repo,
        baseBranch: "main",
        trustedRoots: [scratch],
        mode: "file",
        target: "src/app.ts",
      });
      assert.equal(fileRes.ok, true);
      if (fileRes.ok) {
        assert.equal(fileRes.ref, "main");
        assert.match(fileRes.commit, /^[0-9a-f]{40}$/);
        assert.equal(fileRes.output, "export const version = 2;\n");
        assert.equal(fileRes.truncated, false);
        assert.equal(fileRes.output.includes("DIRTY_UNCOMMITTED_CHANGE"), false);
      }

      const grepHit = await readRepoAtRef({
        repoRoot: repo,
        baseBranch: "main",
        trustedRoots: [scratch],
        mode: "grep",
        target: "version",
      });
      assert.equal(grepHit.ok, true);
      if (grepHit.ok) {
        assert.ok(grepHit.output.includes("src/app.ts:1:export const version = 2;"));
        assert.equal(grepHit.output.includes("DIRTY_UNCOMMITTED_CHANGE"), false);
        assert.equal(grepHit.output.includes("UNTRACKED_SECRET_VALUE"), false);
      }

      const grepMiss = await readRepoAtRef({
        repoRoot: repo,
        baseBranch: "main",
        trustedRoots: [scratch],
        mode: "grep",
        target: "UNTRACKED_SECRET_VALUE",
      });
      assert.equal(grepMiss.ok, true);
      if (grepMiss.ok) {
        assert.equal(grepMiss.output, "");
        assert.equal(grepMiss.truncated, false);
      }

      const logAll = await readRepoAtRef({
        repoRoot: repo,
        baseBranch: "main",
        trustedRoots: [scratch],
        mode: "log",
        target: "",
      });
      assert.equal(logAll.ok, true);
      if (logAll.ok) {
        assert.ok(logAll.output.includes("feat: bump version"));
        assert.ok(logAll.output.includes("feat: initial commit"));
      }

      const logReadme = await readRepoAtRef({
        repoRoot: repo,
        baseBranch: "main",
        trustedRoots: [scratch],
        mode: "log",
        target: "README.md",
      });
      assert.equal(logReadme.ok, true);
      if (logReadme.ok) {
        assert.ok(logReadme.output.includes("feat: initial commit"));
        assert.equal(logReadme.output.includes("feat: bump version"), false);
      }
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
      if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = prevWorkTree;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("readRepoAtRef blocks flag injection, path traversal, invalid refs, and untrusted or symlinked roots", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "repo-ref-security-"));
  try {
    const trusted = join(scratch, "trusted");
    const untrusted = join(scratch, "untrusted");
    const repo = join(trusted, "repo");
    const symlinkRepo = join(trusted, "symlink-repo");
    const git = initGitRepo(repo);
    writeFileSync(join(repo, "flags.txt"), "line1 --open-files-in-pager=sh\nline2 -e\n");
    git("add", ".");
    git("commit", "-m", "init");
    symlinkSync(repo, symlinkRepo);

    // Flag-like grep patterns are treated literally, never as flags
    const grepFlag1 = await readRepoAtRef({
      repoRoot: repo,
      baseBranch: null,
      trustedRoots: [trusted],
      mode: "grep",
      target: "--open-files-in-pager=sh",
    });
    assert.equal(grepFlag1.ok, true);
    if (grepFlag1.ok) assert.ok(grepFlag1.output.includes("flags.txt:1:line1 --open-files-in-pager=sh"));

    const grepFlag2 = await readRepoAtRef({
      repoRoot: repo,
      baseBranch: null,
      trustedRoots: [trusted],
      mode: "grep",
      target: "-e",
    });
    assert.equal(grepFlag2.ok, true);
    if (grepFlag2.ok) assert.ok(grepFlag2.output.includes("flags.txt:2:line2 -e"));

    const grepNoMatchFlag = await readRepoAtRef({
      repoRoot: repo,
      baseBranch: null,
      trustedRoots: [trusted],
      mode: "grep",
      target: "--version",
    });
    assert.equal(grepNoMatchFlag.ok, true);
    if (grepNoMatchFlag.ok) assert.equal(grepNoMatchFlag.output, "");

    // Invalid paths
    for (const badPath of ["../secret", "/etc/passwd", "a:b", "-foo", "a/./b", "a\\b", ""]) {
      const res = await readRepoAtRef({
        repoRoot: repo,
        baseBranch: "main",
        trustedRoots: [trusted],
        mode: "file",
        target: badPath,
      });
      assert.deepEqual(res, { ok: false, error: "invalid_path" }, `expected invalid_path for ${badPath}`);
    }

    // Invalid refs
    for (const badRef of ["--all", "main..other", "HEAD@{1}", "bad ref", "main\0"]) {
      const res = await readRepoAtRef({
        repoRoot: repo,
        baseBranch: badRef,
        trustedRoots: [trusted],
        mode: "file",
        target: "flags.txt",
      });
      assert.deepEqual(res, { ok: false, error: "invalid_ref" }, `expected invalid_ref for ${badRef}`);
    }

    // Nonexistent ref
    assert.deepEqual(
      await readRepoAtRef({
        repoRoot: repo,
        baseBranch: "nonexistent-branch",
        trustedRoots: [trusted],
        mode: "file",
        target: "flags.txt",
      }),
      { ok: false, error: "ref_not_found" },
    );

    // Untrusted and symlinked repoRoot
    initGitRepo(untrusted);
    assert.deepEqual(
      await readRepoAtRef({
        repoRoot: untrusted,
        baseBranch: "main",
        trustedRoots: [trusted],
        mode: "log",
        target: "",
      }),
      { ok: false, error: "repo_root_untrusted" },
    );
    assert.deepEqual(
      await readRepoAtRef({
        repoRoot: symlinkRepo,
        baseBranch: "main",
        trustedRoots: [trusted],
        mode: "log",
        target: "",
      }),
      { ok: false, error: "repo_root_untrusted" },
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("readRepoAtRef rejects binary files, redacts secrets across modes, and truncates cleanly", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "repo-ref-redact-"));
  try {
    const repo = join(scratch, "repo");
    const git = initGitRepo(repo);
    const knownSecret = "my-super-secret-value-12345";
    const ghLikeToken = "ghp_" + "a".repeat(36);
    writeFileSync(join(repo, "binary.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]));
    writeFileSync(join(repo, "secrets.txt"), `known=${knownSecret}\ntoken=${ghLikeToken}\n`);
    writeFileSync(join(repo, "large.txt"), `${"A".repeat(253)}😀${"B".repeat(200)}\n`);
    git("add", ".");
    git("commit", "-m", `add ${knownSecret} and ${ghLikeToken}`);

    // Binary file rejected
    assert.deepEqual(
      await readRepoAtRef({
        repoRoot: repo,
        baseBranch: "main",
        trustedRoots: [scratch],
        mode: "file",
        target: "binary.bin",
      }),
      { ok: false, error: "binary_file_unsupported" },
    );

    // Redaction in file, grep, and log
    for (const [mode, target] of [
      ["file", "secrets.txt"],
      ["grep", "known="],
      ["log", ""],
    ] as const) {
      const res = await readRepoAtRef({
        repoRoot: repo,
        baseBranch: "main",
        trustedRoots: [scratch],
        mode,
        target,
        knownSecrets: [knownSecret],
      });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.output.includes(knownSecret), false, `${mode} leaked knownSecret`);
        assert.equal(res.output.includes(ghLikeToken), false, `${mode} leaked ghLikeToken`);
        assert.ok(res.output.includes("[REDACTED]"), `${mode} missing [REDACTED]`);
      }
    }

    // Truncation at maxBytes=256 without splitting 4-byte emoji at byte 253..257
    const truncRes = await readRepoAtRef({
      repoRoot: repo,
      baseBranch: "main",
      trustedRoots: [scratch],
      mode: "file",
      target: "large.txt",
      maxBytes: 256,
    });
    assert.equal(truncRes.ok, true);
    if (truncRes.ok) {
      assert.equal(truncRes.truncated, true);
      assert.equal(truncRes.output, "A".repeat(253));
      assert.equal(truncRes.output.includes("\uFFFD"), false);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("readRepoAtRef supports SHA-256 Git repositories", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "repo-ref-sha256-"));
  try {
    const repo = join(scratch, "repo256");
    const git = initGitRepo(repo, ["--object-format=sha256"]);
    writeFileSync(join(repo, "hello.txt"), "sha256 hello\n");
    git("add", ".");
    git("commit", "-m", "sha256 commit");

    const fileRes = await readRepoAtRef({
      repoRoot: repo,
      baseBranch: "main",
      trustedRoots: [scratch],
      mode: "file",
      target: "hello.txt",
    });
    assert.equal(fileRes.ok, true);
    if (fileRes.ok) {
      assert.match(fileRes.commit, /^[0-9a-f]{64}$/);
      assert.equal(fileRes.output, "sha256 hello\n");
    }

    const grepRes = await readRepoAtRef({
      repoRoot: repo,
      baseBranch: "main",
      trustedRoots: [scratch],
      mode: "grep",
      target: "sha256",
    });
    assert.equal(grepRes.ok, true);
    if (grepRes.ok) {
      assert.match(grepRes.commit, /^[0-9a-f]{64}$/);
      assert.ok(grepRes.output.includes("hello.txt:1:sha256 hello"));
    }

    const logRes = await readRepoAtRef({
      repoRoot: repo,
      baseBranch: "main",
      trustedRoots: [scratch],
      mode: "log",
      target: "hello.txt",
    });
    assert.equal(logRes.ok, true);
    if (logRes.ok) {
      assert.match(logRes.commit, /^[0-9a-f]{64}$/);
      assert.ok(logRes.output.includes("sha256 commit"));
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("readRepoAtRef redacts before truncating at both 256-byte and 12000-byte boundaries across file, grep, and log", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "repo-context-redact-boundary-"));
  const repo = join(scratch, "repo");
  try {
    initGitRepo(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    const marker = "EXAMPLE-SECRET-MARKER";
    const prodSecret = "synthetic-prod-secret-value";

    // Probe D: 256-byte cap with secret straddling byte 256 in file, grep, and log
    writeFileSync(join(repo, "small.txt"), `${".".repeat(249)}${marker}\n`, "utf8");
    // V1: 12000-byte production cap with secret starting at byte 11994 in file and grep
    writeFileSync(join(repo, "prod.txt"), `${"a".repeat(11994)}${prodSecret}\n`, "utf8");
    git("add", "small.txt", "prod.txt");
    git("commit", "-m", `${".".repeat(234)}${marker}`);

    const fileSmall = await readRepoAtRef({
      repoRoot: repo, baseBranch: "main", trustedRoots: [scratch], mode: "file", target: "small.txt", maxBytes: 256, knownSecrets: [marker],
    });
    assert.equal(fileSmall.ok, true);
    if (fileSmall.ok) {
      assert.equal(fileSmall.truncated, true);
      assert.equal(fileSmall.output.includes("EXAMPLE"), false, "256-byte file cap must not leak secret prefix");
    }

    const fileProd = await readRepoAtRef({
      repoRoot: repo, baseBranch: "main", trustedRoots: [scratch], mode: "file", target: "prod.txt", maxBytes: 12_000, knownSecrets: [prodSecret],
    });
    assert.equal(fileProd.ok, true);
    if (fileProd.ok) {
      assert.equal(fileProd.truncated, true);
      assert.equal(fileProd.output.includes("synthe"), false, "12000-byte file cap must not leak secret prefix");
    }

    const grepSmall = await readRepoAtRef({
      repoRoot: repo, baseBranch: "main", trustedRoots: [scratch], mode: "grep", target: "EXAMPLE", maxBytes: 256, knownSecrets: [marker],
    });
    assert.equal(grepSmall.ok, true);
    if (grepSmall.ok) {
      assert.equal(grepSmall.output.includes("EXAMPLE"), false, "256-byte grep cap must not leak secret prefix");
    }

    const grepProd = await readRepoAtRef({
      repoRoot: repo, baseBranch: "main", trustedRoots: [scratch], mode: "grep", target: "synthe", maxBytes: 12_000, knownSecrets: [prodSecret],
    });
    assert.equal(grepProd.ok, true);
    if (grepProd.ok) {
      assert.equal(grepProd.output.includes("synthe"), false, "12000-byte grep cap must not leak secret prefix");
    }

    const logSmall = await readRepoAtRef({
      repoRoot: repo, baseBranch: "main", trustedRoots: [scratch], mode: "log", target: "", maxBytes: 256, knownSecrets: [marker],
    });
    assert.equal(logSmall.ok, true);
    if (logSmall.ok) {
      assert.equal(logSmall.output.includes("EXAMPLE"), false, "256-byte log cap must not leak secret prefix");
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
