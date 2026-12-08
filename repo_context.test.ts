import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
      title: "choose", prompt: read.agentsText, options: [{ id: "go", label: "Go" }], webPort: 4180,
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
