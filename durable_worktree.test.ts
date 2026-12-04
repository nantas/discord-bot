import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { gitWorktrees } from "./durable_worktree.ts";
import type { Workflow } from "./event_router.ts";

const id = "0123456789abcdef".repeat(4);
const branch = "durable/0123456789ab";
const workspaceName = "durable-0123456789ab";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();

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
const { appendFileSync, readFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const file = process.argv[1];
const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(file + '.config', 'utf8'));
appendFileSync(file + '.log', JSON.stringify({ args, cwd: process.cwd(), dirty: ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'].some(k => process.env[k] !== undefined) }) + '\\n');
if (args[0] === 'config') console.log(JSON.stringify({ user: { config: { 'worktree-path': config.template } } }));
else if (args[0] === 'step') {
  const [, branch, template] = args[4].match(/^\u007b% set branch = "([^"]+)" %\u007d(.*)$/);
  console.log(JSON.stringify({ result: template.replace('{{ repo }}', path.basename(process.cwd())).replace('{{ branch | sanitize }}', branch.replaceAll('/', '-')) }));
} else if (args[0] === 'switch') {
  const workspace = JSON.parse(args[args.indexOf('--config-set') + 1].slice('worktree-path='.length));
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-qb', args[2], workspace, args[4]]);
  console.log(JSON.stringify({ path: config.returnPath ?? workspace, branch: args[2] }));
} else process.exitCode = 1;
`, { mode: 0o700 });
  return { root, workflow, parent, trustFile, wtBin, configFile,
    provider: gitWorktrees([root], { wtBin, trustFile }),
    commands: () => readFileSync(`${wtBin}.log`, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)),
  };
}

test("Worktrunk creates a transaction branch from repository HEAD at the checked template path", async (t) => {
  const f = fixture(t);
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) {
    const original = process.env[key];
    process.env[key] = "/ignored";
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
  const workspace = f.provider.path(f.workflow, id);
  assert.equal(workspace, join(f.parent, "repo", workspaceName));
  assert.equal(existsSync(dirname(workspace)), false);
  await f.provider.ensure(f.workflow, id, workspace, true);
  await f.provider.ensure(f.workflow, id, workspace, true);
  await f.provider.ensure(f.workflow, id, workspace, false);
  const commands = f.commands();
  assert.ok(commands.every(({ cwd, dirty }) => cwd === f.workflow.repoRoot && !dirty));
  const creates = commands.filter(({ args }) => args[0] === "switch");
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0].args.slice(0, 8), ["switch", "--create", branch, "--base", "HEAD", "--no-cd", "--format", "json"]);
  assert.ok(existsSync(join(workspace, ".git")));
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

test("runner activates a safe frontmatter skill name only on fresh start and preserves the trusted repoRoot", (t) => {
  const directory = scratch(t, tmpdir());
  const skill = join(directory, "SKILL.md");
  const workspace = join(directory, "workspace");
  mkdirSync(workspace);
  const repoRoot = join(directory, "trusted-repo");
  const piSession = "fixture-session";
  const piBin = join(directory, "fake-pi");
  const handoff = join(directory, "launch.json");
  const launcher = fileURLToPath(new URL("./durable_runner_child.ts", import.meta.url));
  writeFileSync(piBin, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o700 });
  writeFileSync(join(directory, `${piSession}.jsonl`), JSON.stringify({ type: "session", version: 3, id: piSession, cwd: workspace, timestamp: "2026-05-01T00:00:00Z" }) + "\n");
  function launch(markdown: string, resume: boolean) {
    writeFileSync(skill, markdown);
    writeFileSync(handoff, JSON.stringify({ token: "fake", callbackUrl: "http://127.0.0.1:1", heartbeatSeconds: 60,
      transactionId: id, sessionId: "session", generation: 1, role: "execution", directory, piSession, workspace, resume, skill,
      repoRoot, ghProfile: "test", secretNames: [], piBin, input: { checkpoint: { phase: "fixture" }, repoRoot: workspace },
    }), { mode: 0o600 });
    const args: string[] = JSON.parse(execFileSync(process.execPath, [launcher, handoff], { encoding: "utf8" }));
    assert.deepEqual(args.slice(2, 8), [resume ? "--session" : "--session-id", piSession, "--skill", skill, "--no-approve", "--"]);
    const prompt = args[8];
    const dispatchPrompt = readFileSync(new URL("./prompts/durable-dispatch.md", import.meta.url), "utf8").trim();
    assert.ok(prompt.includes(dispatchPrompt + "\n\n{"));
    const dispatch = JSON.parse(prompt.slice(prompt.lastIndexOf("\n\n{") + 2));
    assert.deepEqual(dispatch, { entrySkill: skill, repoRoot, resumed: resume, checkpoint: { phase: "fixture" } });
    return prompt;
  }
  const valid = "---\r\nname: nantas-mode\r\ndescription: Host workflow\r\n---\r\n# Workflow";
  const freshPrompt = launch(valid, false);
  assert.ok(freshPrompt.startsWith("/skill:nantas-mode "));
  assert.ok(!freshPrompt.startsWith("/skill:nantas-mode\n"));
  assert.doesNotMatch(launch(valid, true), /^\/skill:/);
  for (const markdown of ["# Body\n" + valid, "---\nname: nantas-mode\nname: duplicate\n---\n",
    "---\nname: nantas-mode /injected\n---\n", "---\nname: nantas-mode", "---\nname: Nantas-mode\n---\n"]) {
    assert.doesNotMatch(launch(markdown, false), /^\/skill:/);
  }
});
