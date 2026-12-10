import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareHumanGate, validateHumanGateReply } from "./human_gate.ts";
import { readRepoInstructionContext, readRepoWorkspaceFile, type RepoContextSource } from "./repo_context.ts";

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
