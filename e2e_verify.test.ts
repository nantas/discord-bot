import { parseLocalHerdrInventory } from "./herdr_inventory.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stableKey } from "./event_router.ts";
import { cleanupLiveReviewTerminals, liveReviewProfile, runLiveReview, LiveReviewError } from "./live_review_e2e.ts";
import { fixturePr, fixtureReviewId, readFakeGitHub } from "./live_review_gh.ts";
import test, { type TestContext } from "node:test";
// @ts-expect-error The standalone CLI uses native ESM JavaScript.
import { audit, auditMarkdown, cleanup, command, health, isolated, main, observe, observeMarkdown, preflight, redact, rollout } from "./.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";

const cli = new URL("./.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs", import.meta.url);
const protocolPath = ".agents/skills/fixture-domain/bot-protocol.md";
const protocolText = "# Bot protocol\n\nDispatch requests using the trusted repository protocol.\n";
const assignmentPath = ".agents/skills/fixture-domain/playbooks/discord-bot-assignment.md";
const skillPath = ".agents/skills/fixture-domain/SKILL.md";
const rev = "8".repeat(40);
const serviceLabel = "com.example.e2e-verify";

function temporary(context: TestContext) {
  const path = mkdtempSync("/tmp/e2e-verify-test-");
  context.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Verification Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

function worktreeRemovalFixture(directory: string) {
  const path = join(directory, "wt-safe-remove.sh");
  writeFileSync(path, `#!/bin/sh
set -eu
branch="$2"
test "$3" = --target
git merge-base --is-ancestor "refs/heads/$branch" "$4"
if test "$1" = --apply; then
  git worktree remove -- "../\${branch#*/}"
  git branch -d -- "$branch"
fi
`, { mode: 0o700 });
  return path;
}

function onboardingFixture(context: TestContext) {
  const root = temporary(context);
  const target = join(root, "target");
  const remote = join(root, "remote");
  const workflowDirectory = join(root, "config/workflows");
  const workflowPath = join(workflowDirectory, "fixture.json");
  const entrySkill = join(root, "host/SKILL.md");
  mkdirSync(join(target, ".agents/skills/fixture-domain/playbooks"), { recursive: true });
  mkdirSync(join(root, "host"));
  mkdirSync(workflowDirectory, { recursive: true });
  mkdirSync(remote);
  writeFileSync(entrySkill, "# Fixture host\n");
  writeFileSync(join(target, protocolPath), protocolText);
  writeFileSync(join(target, assignmentPath), "# Fixture assignment\n");
  writeFileSync(join(target, skillPath), "# Fixture domain\n\n[Assignment](playbooks/discord-bot-assignment.md)\n");
  git(target, "init", "-qb", "dev");
  git(target, "add", ".");
  git(target, "commit", "-qm", "Add protocol and assignment");
  const revision = git(target, "rev-parse", "HEAD");
  git(remote, "init", "--bare", "-q");
  git(target, "remote", "add", "origin", remote);
  git(target, "push", "origin", "dev");
  git(target, "update-ref", "refs/remotes/origin/dev", revision);
  const config = { ...JSON.parse(readFileSync(new URL("./config/workflows/dwbonk-design.json", import.meta.url), "utf8")),
    repository: "sandbox/other-onboarding", repoRoot: target, entrySkill, botProtocolPath: protocolPath,
    identityProfiles: { execution: "fixture-execution", review: "fixture-review" }, discordChannel: "fixture-channel", approval: { approverGroup: "fixture-group", discord: true, github: true } };
  const save = (overrides = {}) => writeFileSync(workflowPath, JSON.stringify({ ...config, ...overrides }));
  save();
  function updateBaseline() {
    git(target, "add", "-A");
    git(target, "commit", "-qm", "Change baseline fixture");
    git(target, "update-ref", "refs/remotes/origin/dev", "HEAD");
  }
  return { root, target, workflowDirectory, workflowPath, config, save, updateBaseline, revision };
}

test("preflight checks the real Git baseline and reports the immutable protocol and playbook", { timeout: 15_000 }, async context => {
  const f = onboardingFixture(context);
  writeFileSync(join(f.target, protocolPath), "Uncommitted content");
  const opts = { workflow: "fixture", repoRoot: f.root };
  assert.deepEqual(await preflight(opts), { workflow: "fixture", repository: "sandbox/other-onboarding", baseBranch: "dev",
    remoteSynced: true, protocolPath, protocolRevision: f.revision, protocolBytes: Buffer.byteLength(protocolText), assignment: assignmentPath, skill: skillPath });
  assert.equal((await preflight({ ...opts, offline: true })).remoteSynced, null);
  assert.equal(git(f.target, "status", "--porcelain"), ` M ${protocolPath}`.trimEnd());
});

test("preflight rejects unsafe aliases, workflow files, invalid schema and semantic rules", { timeout: 15_000 }, async context => {
  const f = onboardingFixture(context);
  const opts = { workflow: "fixture", repoRoot: f.root, offline: true };
  for (const workflow of ["..", "../fixture", "x/y", "Fixture", "settings.local"]) {
    await assert.rejects(preflight({ ...opts, workflow }), /invalid workflow alias/);
  }
  symlinkSync(f.workflowPath, join(f.workflowDirectory, "linked.json"));
  await assert.rejects(preflight({ ...opts, workflow: "linked" }), { code: "ELOOP" });
  f.save({ unknownProperty: true });
  await assert.rejects(preflight(opts), /未知的配置字段/);
  f.save({ baseBranch: "release.lock/dev" });
  await assert.rejects(preflight(opts), /baseBranch/);
  f.save({ issue: { ...f.config.issue, fallback: { ...f.config.issue.fallback, extra: "NOTIFY" } } });
  await assert.rejects(preflight(opts), /stageKeys/);
  f.save({ baseBranch: "nope" });
  await assert.rejects(preflight(opts), /missing local origin baseline/);
});

test("preflight rejects origin divergence, non-blob and oversized protocols, and missing assignment evidence", { timeout: 15_000 }, async context => {
  const f = onboardingFixture(context);
  const opts = { workflow: "fixture", repoRoot: f.root };
  const offline = { ...opts, offline: true };
  writeFileSync(join(f.target, skillPath), "# No assignment link\n");
  f.updateBaseline();
  await assert.rejects(preflight(opts), /baseline differs from origin/);
  await assert.rejects(preflight(offline), /must link/);
  rmSync(join(f.target, assignmentPath));
  f.updateBaseline();
  await assert.rejects(preflight(offline), /regular baseline blob.*discord-bot-assignment/);
  writeFileSync(join(f.target, protocolPath), "x".repeat(6145));
  f.updateBaseline();
  await assert.rejects(preflight(offline), /exceeds 6144 bytes/);
  rmSync(join(f.target, protocolPath));
  symlinkSync("SKILL.md", join(f.target, protocolPath));
  f.updateBaseline();
  await assert.rejects(preflight(offline), /protocol is missing, unsafe/);
});

test("isolated uses the configured repository without changing its dirty worktree", { timeout: 20_000 }, async context => {
  const f = onboardingFixture(context);
  writeFileSync(join(f.target, protocolPath), "Must never be projected\n");
  const before = git(f.target, "status", "--porcelain");
  const result = await isolated({ workflow: "fixture", repoRoot: f.root });
  assert.equal(result.protocolRevision, f.revision);
  assert.equal(result.protocolBytes, Buffer.byteLength(protocolText));
  assert.equal(result.turns, 7);
  assert.deepEqual(result.ledgerScope, ["sandbox/other-onboarding"]);
  assert.deepEqual(result.dispatches, ["CONSULT", "EXEC-approved", "EXEC-direct", "REVIEW", "ISSUE_CREATE"]);
  assert.equal(result.draftHash, "518ad43175b98e99ea760004bed9462948a0ccef1c65764215eccad9a41728ac");
  assert.equal(result.recovery, "running");
  assert.equal(result.reviewProtocol, "published");
  assert.equal(result.runnerModel, "magpie/group/leader");
  assert.equal(result.snapshot, 200);
  assert.equal(result.sse, "changed");
  assert.equal(result.tempCleaned, true);
  assert.equal(result.targetRepoCleanUnchanged, true);
  assert.equal(git(f.target, "status", "--porcelain"), before);
});

test("live-review CLI validates arguments and forwards a public workflow", async context => {
  const f = onboardingFixture(context);
  const exit = await main(["live-review", "--workflow", "fixture", "--timeout", "12"], { repoRoot: f.root,
    runLive: async ({ workflowPath, timeoutSeconds, signal }: { workflowPath: string; timeoutSeconds: number; signal: AbortSignal }) => {
      assert.equal(workflowPath, realpathSync(f.workflowPath));
      assert.equal(timeoutSeconds, 12);
      assert.equal(signal.aborted, false);
      return { status: "completed" };
    } });
  assert.equal(exit.code, 0, exit.output);
  assert.equal(JSON.parse(exit.output).status, "completed");
  const retainedSandbox = join(f.root, ".e2e-live-review-fixture");
  const failed = await main(["live-review", "--workflow", "fixture"], { repoRoot: f.root,
    runLive: async () => { throw new LiveReviewError("review did not complete", {
      cleanupError: `Herdr cleanup failed with Bearer ${token}`,
    }, { retainedSandbox }); },
  });
  assert.equal(failed.code, 1);
  assert.deepEqual(JSON.parse(failed.output), { ok: false, error: "review did not complete",
    diagnostic: { cleanupError: "Herdr cleanup failed with [REDACTED]" }, retainedSandbox });
  for (const timeout of ["0", "1e3", "3610"]) {
    const invalid = await main(["live-review", "--workflow", "fixture", "--timeout", timeout], { repoRoot: f.root });
    assert.equal(invalid.code, 1);
    assert.match(invalid.output, /--timeout must be an integer/);
  }
});

function inventoryFixture(terminals: readonly unknown[], hidden_finished = 0) {
  return parseLocalHerdrInventory(JSON.stringify({ terminals, hidden_finished }));
}

test("live-review cleanup removes only sandbox terminals and their children", async () => {
  const root = "/fixtures/live-review";
  const calls: string[] = [];
  const terminals = [
    { address: "t2", state: "live" as "live" | "finished", parent: "t1", created_ms: 2 },
    { address: "t1", state: "live" as "live" | "finished", cwd: join(root, "base"), created_ms: 1 },
    { address: "t3", state: "finished" as const, cwd: `${root}-different` },
  ];
  await cleanupLiveReviewTerminals({ root }, { listInventory: async () => inventoryFixture([...terminals]) }, async (op, address) => {
    calls.push(`${op} ${address}`);
    const index = terminals.findIndex(item => item.address === address);
    if (op === "kill") terminals[index].state = "finished";
    else terminals.splice(index, 1);
  });
  assert.deepEqual(calls.sort(), ["kill t1", "kill t2", "rm t1", "rm t2"]);
  assert.deepEqual(terminals.map(item => item.address), ["t3"]);
});

test("live-review cleanup verifies sandbox occupancy through a directory alias", async context => {
  const fixture = temporary(context);
  const root = join(realpathSync(fixture), "sandbox");
  const alias = join(fixture, "alias");
  mkdirSync(join(root, "child"), { recursive: true });
  symlinkSync(root, alias);
  const terminal = { address: "t9", cwd: join(alias, "child"), created_ms: 20, state: "live" as "live" | "finished" };
  const calls: string[] = [];
  let present = true;
  await cleanupLiveReviewTerminals({ root }, { listInventory: async () => inventoryFixture(present ? [terminal] : []) },
    async (op, address) => {
      calls.push(`${op} ${address}`);
      if (op === "kill") terminal.state = "finished";
      else present = false;
    });
  assert.deepEqual(calls, ["kill t9", "rm t9"]);
});

test("live-review cleanup refuses to verify occupancy with an unresolved local live CWD", async context => {
  const fixture = realpathSync(temporary(context));
  const root = join(fixture, "sandbox");
  mkdirSync(root);
  for (const cwd of [undefined, join(fixture, "missing", "child")]) {
    const terminal = { address: "t9", cwd, state: "live" };
    await assert.rejects(cleanupLiveReviewTerminals({ root }, { listInventory: async () => inventoryFixture([terminal]) },
      async () => assert.fail("unidentified terminal must not be stopped"), 240), /Herdr cleanup could not be verified/);
  }
});

test("live-review cleanup leaves an unrelated replacement at a reused address", async () => {
  const root = "/fixtures/live-review";
  const owned = { address: "t9", created_ms: 10, cwd: `${root}/base`, state: "finished" as const };
  const replacement = { address: "t9", created_ms: 20, cwd: realpathSync(process.cwd()), state: "live" as const };
  const calls: string[] = [];
  let observed = 0;
  await cleanupLiveReviewTerminals({ root }, { listInventory: async () => {
    switch (++observed) {
      case 1: return inventoryFixture([owned], 1);
      case 2: return inventoryFixture([owned, replacement]);
      case 3: return inventoryFixture([owned]);
      default: return inventoryFixture([replacement]);
    }
  } }, async (op, address) => { calls.push(`${observed}: ${op} ${address}`); });
  assert.deepEqual(calls, ["3: rm t9"]);
  assert.ok(observed >= 5);
});

test("live-review cleanup leaves an older terminal linked to a reused parent address", async () => {
  const root = "/fixtures/live-review";
  const older = { address: "t8", parent: "t9", created_ms: 10, cwd: "/fixture/other", state: "finished" as const };
  const parent = { address: "t9", created_ms: 20, cwd: root, state: "live" as "live" | "finished" };
  const calls: string[] = [];
  let present = true;
  await cleanupLiveReviewTerminals({ root }, { listInventory: async () => inventoryFixture(present ? [older, parent] : [older]) },
    async (op, address) => {
      calls.push(`${op} ${address}`);
      if (address !== parent.address) return;
      if (op === "kill") parent.state = "finished";
      else present = false;
    });
  assert.deepEqual(calls, ["kill t9", "rm t9"]);
});

test("live-review cleanup reads creation timestamps omitted from Herdr's terminal list", async () => {
  const root = "/fixtures/live-review";
  const older = { address: "t8", parent: "t9", cwd: "/fixture/other", state: "finished" as const };
  const parent = { address: "t9", cwd: root, state: "live" as "live" | "finished" };
  const calls: string[] = [];
  const inspected: string[] = [];
  let present = true;
  await cleanupLiveReviewTerminals({ root }, { listInventory: async () => inventoryFixture(present ? [older, parent] : [older]) },
    async (op, address) => {
      calls.push(`${op} ${address}`);
      assert.equal(address, parent.address);
      if (op === "kill") parent.state = "finished";
      else present = false;
    }, 1_500, async address => {
      inspected.push(address);
      return address === older.address ? { ...older, created_ms: 10 } : { ...parent, parent: null, created_ms: 20 };
    });
  assert.deepEqual(calls, ["kill t9", "rm t9"]);
  assert.deepEqual(inspected, ["t8", "t9", "t8", "t9"]);
  assert.ok(!Object.hasOwn(older, "created_ms") && !Object.hasOwn(parent, "created_ms"));
});

for (const change of ["cwd", "parent", "disappeared"] as const) {
  test(`live-review cleanup retries without mutation when Herdr detail ${change} makes a snapshot stale`, async () => {
    const root = "/fixtures/live-review";
    const row = { address: "t9", cwd: root, state: "live" as const };
    const replacement = { ...row, cwd: realpathSync(process.cwd()) };
    const calls: string[] = [];
    const inspected: string[] = [];
    let observed = 0;
    await cleanupLiveReviewTerminals({ root }, { listInventory: async () => inventoryFixture([++observed === 1 ? row : replacement]) },
      async (op, address) => { calls.push(`${op} ${address}`); }, 1_500, async address => {
        inspected.push(address);
        if (change === "disappeared") return undefined;
        if (change === "parent") return { ...row, parent: "t1", created_ms: 20 };
        return { ...replacement, parent: null, created_ms: 20 };
      });
    assert.deepEqual(calls, []);
    assert.deepEqual(inspected, ["t9"]);
    assert.equal(observed, 3);
  });
}

for (const nextCreatedMs of [20, 30]) {
  test(`live-review cleanup remembers a confirmed terminal across a stale multi-terminal snapshot (${nextCreatedMs})`, async () => {
    const root = "/fixtures/live-review";
    const parent = { address: "t9", cwd: root, state: "live" as const };
    const child = { address: "t8", parent: "t9", cwd: root, state: "finished" as const };
    const nextParent = { ...parent, cwd: realpathSync(process.cwd()) };
    const calls: string[] = [];
    const inspections: string[] = [];
    let childDisappeared = false;
    const cleanup = cleanupLiveReviewTerminals({ root }, { listInventory: async () => inventoryFixture(childDisappeared ? [nextParent] : [parent, child]) }, async (op, address) => { calls.push(`${op} ${address}`); }, 600, async address => {
      inspections.push(address);
      if (address === child.address) {
        childDisappeared = true;
        return undefined;
      }
      return { ...(childDisappeared ? nextParent : parent), parent: null, created_ms: childDisappeared ? nextCreatedMs : 20 };
    });
    if (nextCreatedMs === 20) await assert.rejects(cleanup, /Herdr cleanup could not be verified/);
    else await cleanup;
    assert.deepEqual(calls, []);
    assert.deepEqual(inspections.slice(0, 3), ["t9", "t8", "t9"]);
  });
}

test("live-review cleanup retries a live terminal after it changes directories within the sandbox", async () => {
  const root = "/fixtures/live-review";
  const terminal = { address: "t9", created_ms: 10, cwd: `${root}/base`, state: "live" as "live" | "finished" };
  const calls: string[] = [];
  let present = true;
  await cleanupLiveReviewTerminals({ root }, { listInventory: async () => inventoryFixture(present ? [terminal] : []) },
    async (op, address) => {
      calls.push(`${op} ${address}`);
      if (calls.length === 1) {
        terminal.cwd = `${root}/base/docs`;
        throw new Error("synthetic transient kill failure");
      }
      if (op === "kill") terminal.state = "finished";
      else present = false;
    });
  assert.deepEqual(calls, ["kill t9", "kill t9", "rm t9"]);
  assert.equal(present, false);
});

test("live-review cleanup cannot verify an owned terminal that moves outside the sandbox", async () => {
  const root = "/fixtures/live-review";
  const terminal = { address: "t9", created_ms: 10, cwd: `${root}/base`, state: "live" as const };
  const calls: string[] = [];
  await assert.rejects(cleanupLiveReviewTerminals({ root }, { listInventory: async () => inventoryFixture([terminal]) },
    async (op, address) => {
      calls.push(`${op} ${address}`);
      terminal.cwd = "/fixture/unrelated";
      throw new Error("synthetic transient kill failure");
    }, 240), { name: "Error", message: "Herdr cleanup could not be verified" });
  assert.deepEqual(calls, ["kill t9"]);
});

test("live-review cleanup defers an owned parent when a child has no creation timestamp", async () => {
  const root = "/fixtures/live-review";
  const terminals = [{ address: "t9", state: "live" as const, created_ms: 20, cwd: root },
    { address: "t8", state: "live" as const, parent: "t9", cwd: "/fixture/other" }];
  const calls: string[] = [];
  await assert.rejects(cleanupLiveReviewTerminals({ root }, { listInventory: async () => inventoryFixture(terminals) },
    async (op, address) => { calls.push(`${op} ${address}`); }, 240), /Herdr cleanup could not be verified/);
  assert.deepEqual(calls, []);
});

test("live-review Seatbelt allows ordinary sandbox data and denies settings and host files", { skip: process.platform !== "darwin" }, context => {
  const fixture = mkdtempSync(join(realpathSync(process.cwd()), ".e2e-seatbelt-"));
  context.after(() => rmSync(fixture, { recursive: true, force: true }));
  const root = join(fixture, "sandbox");
  const denied = join(fixture, "host-canary");
  const allowed = join(root, "ordinary-canary");
  const syntheticSettings = join(root, "settings.fixture.json");
  mkdirSync(root);
  writeFileSync(denied, "denied canary");
  writeFileSync(allowed, "allowed canary");
  writeFileSync(syntheticSettings, "{}");
  const read = `try { process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8')); }
    catch (error) { process.stderr.write(error.code); process.exitCode = 1; }`;
  const invoke = (path: string) => spawnSync("/usr/bin/sandbox-exec", ["-p", liveReviewProfile(root, [realpathSync(process.execPath)]),
    process.execPath, "-e", read, path], { encoding: "utf8", timeout: 4_000 });
  const link = join(root, "linked-host-canary");
  symlinkSync(denied, link);
  for (const path of [denied, link]) {
    const inaccessible = invoke(path);
    assert.equal(inaccessible.status, 1);
    assert.match(inaccessible.stderr, /^(EPERM|EACCES)$/);
    assert.equal(inaccessible.stdout, "");
  }
  const protectedSettings = invoke(syntheticSettings);
  assert.equal(protectedSettings.status, 1);
  assert.equal(protectedSettings.stderr, "EPERM");
  assert.equal(protectedSettings.stdout, "");
  const accessible = invoke(allowed);
  assert.equal(accessible.status, 0, accessible.stderr);
  assert.equal(accessible.stdout, "allowed canary");
});

for (const [publication, cleanupFails] of [["api-fields", false], ["api-input", false], ["blocked", false],
  ["api-fields", true], ["blocked", true]] as const) {
  const scenario = cleanupFails ? `retains sandbox after unverified terminal cleanup (${publication})` : `isolates the runner and cleans up after ${publication}`;
  test(`live-review ${scenario}`, async context => {
    const f = onboardingFixture(context);
    writeFileSync(join(f.target, "README.md"), "# Fixture\n\nSee the protocol.\n");
    f.updateBaseline();
    const before = git(f.target, "rev-parse", "HEAD");
    const parent = mkdtempSync(join(realpathSync(process.cwd()), ".e2e-parent-"));
    context.after(() => rmSync(parent, { recursive: true, force: true }));
    let root: string | undefined;
    let cleaned = false;
    let task: Promise<unknown> | undefined;
    const fakeCredential = "ghp_" + "x".repeat(36);
    const auditInjection = "unrecognized fixture value that must never appear in diagnostics";
    let callbackToken: string | undefined;
    const run = runLiveReview({ workflowPath: f.workflowPath, sandboxParent: parent, timeoutSeconds: 6,
      async cleanup(box) {
        await task;
        assert.ok(existsSync(box.root));
        if (cleanupFails) throw new Error("synthetic terminal cleanup failure");
        cleaned = true;
      },
      runnerFactory(box, model) {
        root = box.root;
        assert.equal(model, "magpie/group/leader");
        assert.equal(statSync(box.gh).mode & 0o777, 0o700);
        assert.equal(git(box.workflow.repoRoot, "rev-parse", "HEAD"), before);
        const gh = (args: string[], input?: string) => execFileSync(box.gh, args, { input, cwd: box.workflow.repoRoot, encoding: "utf8",
          env: { PATH: process.env.PATH, GITHUB_TOKEN: fakeCredential }, stdio: ["pipe", "pipe", "pipe"] }).trim();
        assert.match(gh(["--version"]), /2\.106\.1 \(e2e-shim\)/);
        assert.deepEqual(JSON.parse(gh(["pr", "view", String(fixturePr), "--json", "number,headRefOid"])),
          { number: fixturePr, headRefOid: box.headSha });
        assert.match(gh(["pr", "diff", String(fixturePr)]), /\+<!-- Synthetic documentation review/);
        assert.throws(() => gh(["api", "repos/other/project/pulls/1/reviews", "-H", `Authorization: Bearer ${fakeCredential}`]));
        const endpoint = `repos/${box.workflow.repository}/pulls/${fixturePr}/reviews`;
        assert.deepEqual(JSON.parse(gh(["api", endpoint, "--paginate"])), []);
        assert.throws(() => gh(["api", endpoint, "-f", "event=COMMENT", "-F", `commit_id=${box.base}`, "-f", "body=wrong SHA"]));
        assert.throws(() => gh(["api", endpoint, "-f", "event=COMMENT", "-f", "body=unpinned fields"]));
        assert.throws(() => gh(["api", endpoint, "--input", "-"], JSON.stringify({ event: "COMMENT", body: "unpinned JSON" })));
        assert.throws(() => gh(["pr", "review", String(fixturePr), "--approve", "--body-file", "-"], "unpinned CLI review"));
        assert.deepEqual(readFakeGitHub(box.statePath).reviews, []);
        return { async start({ tx, callbackUrl, token, model: launched }) {
          callbackToken = token;
          assert.equal(launched, model);
          assert.equal(tx.workspace, box.workflow.repoRoot);
          const sessionDir = join(box.stateDir, "worker-sessions", stableKey("worker-session", tx.transactionId));
          mkdirSync(sessionDir, { recursive: true });
          const session = [
            { type: "session", id: tx.piSession, cwd: tx.workspace, timestamp: box.state.updatedAt },
            { type: "model_change", provider: "magpie", modelId: "group/leader" },
            { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "bash",
              arguments: { command: `curl /v1/callbacks/phase -H 'Authorization: Bearer ${token}'` } }] } },
          ];
          writeFileSync(join(sessionDir, `${tx.piSession}.jsonl`), session.map(item => JSON.stringify(item)).join("\n") + "\n");
          task = (async () => {
            async function request(scope: string, id: string, data = {}) {
              return fetch(`${callbackUrl}/v1/callbacks/${scope}`, { method: "POST", signal: AbortSignal.timeout(1_500),
                headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
                body: JSON.stringify({ requestId: id, transactionId: tx.transactionId, sessionId: tx.sessionId,
                  generation: tx.generation, role: tx.role, ...data }) });
            }
            // The runtime commits the runner binding after start returns.
            await delay(25);
            const heartbeat = await request("heartbeat", "version");
            assert.equal(heartbeat.status, 200);
            const { version } = await heartbeat.json();
            const phase = (id: string, data: object) => request("phase", id, data);
            if (publication === "blocked") {
              appendFileSync(box.auditPath, JSON.stringify({ command: auditInjection, method: auditInjection, outcome: auditInjection }) + "\n");
              const blocked = await phase("blocked", { phase: "review", version, status: "waiting-human", summary: "blocked",
                waitingReason: `Tool failed with Bearer ${fakeCredential}`, handoff: { summary: `Check ${fakeCredential}` } });
              assert.equal(blocked.status, 200);
              return;
            }
            const review = { number: fixturePr, headSha: box.headSha };
            const claim = await phase("claim", { review: { ...review, operation: "claim" } });
            assert.equal(claim.status, 200);
            const { reviewKey } = await claim.json();
            const begin = await phase("begin", { review: { ...review, operation: "begin" } });
            assert.equal((await begin.json()).status, "publish");
            const body = `Synthetic review. <!-- durable-review:${reviewKey} -->`;
            if (publication === "api-fields") {
              assert.equal(Number(gh(["api", endpoint, "-X", "POST", "-f", "event=COMMENT", "-F", `commit_id=${box.headSha}`,
                "-f", `body=${body}`, "--jq", ".id"])), fixtureReviewId);
            } else {
              assert.equal(Number(gh(["api", endpoint, "--input", "-", "--jq", ".id"], JSON.stringify({ event: "REQUEST_CHANGES",
                commit_id: box.headSha, body }))), fixtureReviewId);
            }
            assert.equal(gh(["api", endpoint, "--jq", ".[0].commit_id"]), box.headSha);
            assert.throws(() => gh(["api", endpoint, "--input", "-"], JSON.stringify({ event: "COMMENT", commit_id: box.headSha, body })));

            assert.deepEqual(readFakeGitHub(box.statePath).reviews.map(review => review.body), [body]);
            const receipt = await phase("receipt", { review: { ...review, operation: "receipt", reviewId: fixtureReviewId } });
            assert.equal((await receipt.json()).status, "published");
            const final = await phase("final", { phase: "review", status: "completed", version, summary: "published", handoff: { summary: "published" } });
            assert.equal(final.status, 200);
          })();
          void task.catch(() => {});
          return { terminal: "t999" };
        }, inspect: async () => "live", sessionExists: async () => true, find: async () => "absent",
        send: async () => assert.fail("unexpected runner send") };
      } });
    if (cleanupFails) {
      const [settled] = await Promise.allSettled([run]);
      assert.ok(root && existsSync(root), "unverified terminal cleanup must retain the sandbox");
      assert.ok(settled.status === "rejected" && settled.reason instanceof LiveReviewError);
      const { message, diagnostic, retainedSandbox } = settled.reason;
      assert.equal(retainedSandbox, root);
      assert.match(JSON.stringify(diagnostic), /synthetic terminal cleanup failure/);
      assert.equal(message, publication === "blocked" ? "review did not complete" : "Herdr cleanup could not be verified");
      if (publication === "blocked") assert.match(JSON.stringify(diagnostic), /waiting-human/);
    } else if (publication === "blocked") {
      await assert.rejects(run, error => {
        assert.ok(error instanceof LiveReviewError);
        const report = JSON.stringify(error.diagnostic);
        assert.match(report, /waiting-human/);
        assert.match(report, /"callback":"phase"/);
        assert.match(report, /"command":"unknown","method":"unknown","outcome":"unknown"/);
        assert.ok(!report.includes(auditInjection));
        assert.match(report, /"command":"unsupported"|"outcome":"denied"/);
        assert.ok(!report.includes(fakeCredential) && callbackToken && !report.includes(callbackToken));
        return true;
      });
    } else {
      const result = await run;
      assert.equal(result.status, "completed");
      assert.equal(result.reviewId, fixtureReviewId);
      assert.equal(result.sandboxCleaned, true);
    }
    assert.ok(root);
    assert.equal(existsSync(root), cleanupFails);
    assert.equal(cleaned, !cleanupFails);
    assert.equal(git(f.target, "rev-parse", "HEAD"), before);
    assert.equal(git(f.target, "status", "--porcelain"), "");
  });
}

async function loopback(context: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  context.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

const old = "2026-06-01T12:00:00Z";
const recent = "2026-06-02T12:00:00Z";
const localPath = "/Volumes/Test/Private Folder/session";
const otherPath = "/Users/test/Library/Application Support/secret";
const credential = "ghp_fixtureOnly012345678901234567890xyz";
const slack = "xoxb-1111-2222-fixture-only";
const token = "abcdefghijklmnopqrstuvwx.AbcDEF.abcdefghijklmnopqrstuvwxyz12345";
const privateText = "UNRELATED PRIVATE TRANSCRIPT MUST NOT BE EXPORTED";
const discord = (channel: number) => `https://discord.com/channels/10/${channel}/300`;
const source = { sourceMessageUrl: discord(11), protocolRevision: rev };

function json(res: ServerResponse, data: object) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

test("observe uses only safe evidence pages, classifies confirmed issues and distinguishes historical drift", { timeout: 15_000 }, async context => {
  const visited: string[] = [];
  const row = (ref: string, updatedAt: string | number, objectKind = "discord_request") => ({ ref, objectKind, updatedAt,
    transactionId: 'tx-' + ref, repository: "fixture/repo", approvalCount: 1, status: "completed",
    phase: "Cookie=sid=FAKE4; csrf=FAKE5", summary: JSON.stringify({ Cookie: "sid=FAKE1; csrf=FAKE2", Authorization: "Digest FAKE3" }), version: 4 });
  const request = (ref: string, action: string) => ({ transaction: { ...row(ref, recent), shortId: ref, envelope: { action, object: source } },
    latestWorkerSummary: null });
  const issueUrl = (number: number) => 'https://github.com/fixture/repo/issues/' + number;
  const summarize = (path: string) => path === "/v1/view/transactions/issue/evidence" ? { ...request("issue", "ISSUE_CREATE"),
    agentStatus: { latestDiscordUrl: discord(11) }, links: { discordUrl: discord(12), githubUrl: issueUrl(6) },
    sentMessages: [{ discordUrl: discord(12), messageSummary: privateText }], items: [
      { kind: "approval", content: { approvalId: "approval-1", scope: "issue-create", question: privateText,
        receipt: { decision: "approve", evidence: privateText, issueCreate: { version: 4, draftHash: rev, targetRepository: "fixture/repo" } } } },
      { kind: "approvalAudit", content: { approvalId: "approval-1", outcome: 'accepted ' + credential + ' ' + slack + ' ' + token,
        reply: { text: privateText, actorId: "4", issueCreate: { version: 4, draftHash: rev, targetRepository: "fixture/repo" } } } },
    ], nextCursor: "signed.cursor" } : null;
  const baseUrl = await loopback(context, (req, res) => {
    const path = req.url ?? "";
    visited.push(path);
    if (path === "/v1/view/snapshot") return json(res, {
      dialogueBuckets: [old, recent].map((stamp, i) => ({ hour: stamp, parentChannelId: "11", allowedRepos: [i ? 'fixture/repo ' + localPath : "fixture/old"],
        createdAt: stamp, updatedAt: stamp, transcript: privateText })),
      transactions: [row("old", old), row("issue", Date.parse(recent)), row("consult", recent), row("missing", recent), row("pr", recent, "pull_request")],
    });
    const initial = summarize(path);
    if (initial) return json(res, initial);
    if (path === "/v1/view/transactions/issue/evidence?cursor=signed.cursor") return json(res, { latestWorkerSummary: null, items: [
      { kind: "effect", content: { kind: "work", key: "work:42:issue-create", receipt: issueUrl(7) } },
      { kind: "callback", content: { receipt: { status: "completed", summary: 'Created issue: ' + issueUrl(8) } } },
      { kind: "effect", content: { kind: "work", target: issueUrl(9), receipt: null } },
      { kind: "callback", content: { receipt: { status: "failed", summary: 'Created issue: ' + issueUrl(10) } } },
      { kind: "effect", content: { kind: "work", receipt: 'See ' + issueUrl(11) + ' ' + otherPath } },
      { kind: "callback", content: { receipt: { status: "completed", summary: 'Reviewed ' + issueUrl(12) } } },
      { kind: "effect", content: { kind: "work", key: "work:t:inspect-existing", receipt: issueUrl(13) } },
    ], nextCursor: null });
    if (path === "/v1/view/transactions/consult/evidence") return json(res, { ...request("consult", "CONSULT"),
      links: { discordUrl: discord(12) }, items: [] });
    if (path === "/v1/view/transactions/old/evidence") return json(res, { ...request("old", "EXEC"), items: [] });
    assert.equal(path, "/v1/view/transactions/missing/evidence");
    res.writeHead(404).end();
  });
  const report = await observe({ since: recent, baseUrl });
  assert.equal(report.evidenceEndpointStatus, "unavailable_pre_rollout");
  assert.equal(report.dialogueBuckets.length, 1);
  assert.equal(report.dialogueBuckets[0].hour, recent);
  assert.equal(report.dialogueBuckets[0].allowedRepos[0], "fixture/repo [LOCAL PATH]");
  assert.equal(report.discordRequests.length, 3);
  const [issue, consult, missing] = report.discordRequests;
  assert.equal(issue.channelDrift, false);
  assert.equal(issue.latestChannelId, "11");
  assert.deepEqual(issue.historicalDriftedChannels, ["12"]);
  assert.equal(consult.channelDrift, true);
  assert.equal(consult.latestChannelId, "12");
  assert.deepEqual(consult.driftedChannels, ["12"]);
  assert.equal(missing.evidenceEndpointStatus, "unavailable_pre_rollout");
  assert.equal(missing.status, "completed");
  assert.equal(report.channelDriftCount, 1);
  assert.deepEqual(report.warnings.map((warning: { type: string }) => warning.type), ["channelDrift", "unavailable_pre_rollout"]);
  assert.equal(issue.protocolRevision, rev);
  assert.equal(issue.approvals[0].receipt.decision, "approve");
  assert.equal(issue.approvals[0].receipt.version, 4);
  assert.equal(issue.approvals[0].receipt.targetRepository, "fixture/repo");
  assert.equal(issue.approvals[0].receipt.draftHash, rev);
  assert.equal(issue.approvalAudits[0].reply.actorId, "4");
  assert.equal(issue.approvalAudits[0].reply.draftHash, rev);
  assert.deepEqual(issue.createdIssueUrls, [7, 8].map(issueUrl));
  assert.deepEqual(issue.mentionedIssueUrls, [6, 9, 10, 11, 12, 13].map(issueUrl));
  const markdown = observeMarkdown(report);
  assert.match(markdown, /\*\*channelDrift\*\*/);
  assert.match(markdown, /Created Issue <https:\/\/github.com\/fixture\/repo\/issues\/7>/);
  assert.match(markdown, /Mentioned Issue <https:\/\/github.com\/fixture\/repo\/issues\/9>/);
  for (const output of [JSON.stringify(report), markdown]) for (const privateValue of ["/Volumes/", "/Users/", credential, slack, token, privateText,
    "FAKE1", "FAKE2", "FAKE3", "FAKE4", "FAKE5", "sid=", "csrf="]) assert.ok(!output.includes(privateValue));
  assert.deepEqual(visited, ["/v1/view/snapshot", "/v1/view/transactions/issue/evidence", "/v1/view/transactions/issue/evidence?cursor=signed.cursor",
    "/v1/view/transactions/consult/evidence", "/v1/view/transactions/missing/evidence"]);
  const jsonCli = await main(["observe", "--base-url", baseUrl, "--since", recent]);
  const markdownCli = await main(["observe", "--base-url", baseUrl, "--since", recent, "--markdown"]);
  assert.equal(jsonCli.code, 0);
  assert.equal(markdownCli.code, 0);
  for (const { output } of [jsonCli, markdownCli]) assert.doesNotMatch(output, /FAKE[1-5]|sid=|csrf=/);
  assert.equal((await observe({ baseUrl })).discordRequests.length, 4);
  await assert.rejects(observe({ since: "tomorrow", baseUrl }), /ISO/);
  await assert.rejects(observe({ baseUrl: "https://relay.example.test" }), /127\.0\.0\.1/);
});

test("observe removes entire header-bearing fields, including double-encoded JSON with a trailing backslash", { timeout: 15_000 }, async context => {
  const normal = "Reviewed the onboarding result";
  const summaries = [
    JSON.stringify(JSON.stringify({ Authorization: "Digest fixture\\", Cookie: "sid=FAKE2" })),
    JSON.stringify({ Cookie: "sid=FAKE1; csrf=FAKE2", Authorization: "Digest FAKE3" }),
    "heading\nCookie: sid=FAKE1; csrf=FAKE2\ncontinuation FAKE3",
    'Authorization\n"\n: Digest FAKE3',
    'Recorded header `Cookie: sid=FAKE2; csrf=FAKE3`',
    'Recorded header `Cookie`: sid=FAKE6',
    normal,
  ];
  const baseUrl = await loopback(context, (req, res) => {
    if (req.url === "/v1/view/snapshot") return json(res, { dialogueBuckets: [], transactions: summaries.map((_, i) => ({
      transactionId: `tx-${i}`, objectKind: "discord_request", ref: `sample-${i}`, summary: summaries[i],
      phase: i === 0 ? "Cookie=sid=FAKE4; csrf=FAKE5" : "done",
    })) });
    const ref = req.url?.match(/^\/v1\/view\/transactions\/sample-(\d+)\/evidence$/);
    assert.ok(ref && Number(ref[1]) < summaries.length);
    json(res, { latestWorkerSummary: null, items: [] });
  });
  const jsonReport = await main(["observe", "--base-url", baseUrl]);
  const markdownReport = await main(["observe", "--base-url", baseUrl, "--markdown"]);
  for (const report of [jsonReport, markdownReport]) {
    assert.equal(report.code, 0);
    assert.doesNotMatch(report.output, /FAKE[1-6]|fixture|sid=|csrf=/);
    assert.ok(report.output.includes(normal));
  }
  const requests = JSON.parse(jsonReport.output).discordRequests;
  assert.deepEqual(requests.map((item: { summary: string }) => item.summary), [...Array(summaries.length - 1).fill("[REDACTED]"), normal]);
  assert.equal(requests[0].phase, "[REDACTED]");
});

test("health probes snapshot and promptly disconnects SSE, emitting only safe status and log metrics", { timeout: 15_000 }, async context => {
  const root = temporary(context);
  let sseClosed: () => void;
  let slots: object | undefined;
  const aborted = new Promise<void>(resolve => { sseClosed = resolve; });
  const baseUrl = await loopback(context, (req, res) => {
    if (req.url === "/v1/view/snapshot") return json(res, { cursor: { persisted: 15, acknowledged: 12 }, dialogueBuckets: [{}],
      transactionCounts: { total: 4, running: 2, secret: credential }, inboxCounts: { total: 8 }, streamCursor: 987, transactions: [], slots });
    assert.equal(req.url, "/v1/view/events");
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write("event: hello\ndata: {}\n\n");
    res.once("close", sseClosed);
  });
  const exec = async (file: string, args: string[]) => {
    if (file === "/bin/launchctl") {
      assert.deepEqual(args, ["list"]);
      return { code: 0, stdout: 'PID\tStatus\tLabel\n987\t0\tcom.example.other\n345\t0\t' + serviceLabel + '\n' };
    }
    assert.equal(file, "git");
    if (args.includes("worktree")) return { code: 0, stdout: 'worktree ' + realpathSync(root) + '\0HEAD ' + rev + '\0branch refs/heads/main\0\0' };
    return { code: 0, stdout: args.includes("status") ? "" : args.includes("--abbrev-ref") ? "main\n" : rev };
  };
  const readLog = async (path: string) => {
    assert.ok(["/tmp/stdout.log", "/tmp/stderr.log"].includes(path));
    return { complete: true, text: path.endsWith("stdout.log") ? 'discord-project-bot ready ' + credential : 'Error: ' + localPath + '\nWARNING\nFATAL: ' + token };
  };
  const options = { baseUrl, label: serviceLabel, repoRoot: root, exec, readLog, stdoutLog: "/tmp/stdout.log", stderrLog: "/tmp/stderr.log" };
  const result = await health(options);
  await aborted;
  assert.deepEqual(result, { healthy: true, slots: null, slotWarnings: [], repo: { sha: rev, branch: "main", clean: true }, launchAgent: { state: "running", pid: 345, lastExitCode: 0 },
    logs: { logReadable: { stdout: true, stderr: true }, measurementWindow: { mode: "retained_tail", maxBytesPerLog: 262144, complete: true },
      readySeen: true, stderrErrorCount: 2 }, snapshot: { status: 200, ok: true, transactionCounts: { total: 4, running: 2 }, inboxCounts: { total: 8 },
      dialogueBucketsCount: 1, cursor: { persisted: 15, acknowledged: 12, lag: 3 }, streamCursor: 987 },
    sse: { status: 200, contentType: "text/event-stream", ok: true } });
  const markdown = await main(["health", "--markdown", "--stdout-log", "/tmp/stdout.log", "--stderr-log", "/tmp/stderr.log"], options);
  assert.equal(markdown.code, 0);
  assert.match(markdown.output, /^## E2E health/);
  assert.match(markdown.output, /"stderrErrorCount": 2/);
  const unreadable = await health({ ...options, readLog: async () => ({ text: null, marker: null, complete: false }) });
  assert.equal(unreadable.healthy, false);
  assert.deepEqual(unreadable.logs.logReadable, { stdout: false, stderr: false });
  assert.equal(unreadable.logs.readySeen, null);
  assert.equal(unreadable.logs.stderrErrorCount, null);

  slots = { used: 1, limit: 2, consultUsed: 1, consultLimit: 1, stalledCount: 0, holders: [{ transactionId: "first", status: "running" }] };
  const normal = await health(options);
  assert.equal(normal.healthy, true);
  assert.equal(normal.slots.used, 1);
  assert.equal(normal.slots.allSlotsStalled, false);
  assert.deepEqual(normal.slotWarnings, []);
  slots = { used: 2, limit: 2, stalledCount: 0, holders: [{ transactionId: "first", stalledSince: 0 },
    { transactionId: "second", stalledSince: 42, stallReason: "runner_unclosed_turn" }] };
  const wedged = await health(options);
  assert.equal(wedged.healthy, false);
  assert.equal(wedged.slots.allSlotsStalled, true);
  assert.deepEqual(wedged.slotWarnings.map((warning: { type: string }) => warning.type), ["stalledSlotHolder", "stalledSlotHolder", "allSlotsStalled"]);
  const observeReport = await observe({ baseUrl });
  assert.equal(observeReport.slots.stalledCount, 2);
  assert.deepEqual(observeReport.warnings, wedged.slotWarnings);
  assert.match(observeMarkdown(observeReport), /Execution slots: 2\/2 · Stalled: 2.*allSlotsStalled/s);
  slots = { used: 2, limit: 2, stalledCount: 2 };
  assert.equal((await health(options)).healthy, false);
  slots = { used: 2, limit: 2, stalledCount: 1 };
  assert.equal((await health(options)).healthy, true);
});

test("audit excludes remote Durable Agent terminals from local reclamation candidates", async () => {
  const result = await audit({
    exec: async () => ({ code: 0, stdout: JSON.stringify({ terminals: [
      { address: "linux-work/t17", state: "live", cwd: "/home/nantas", name: "durable-remote", status: "idle" },
    ] }) }),
    fetcher: async () => Response.json({ transactions: [] }),
  });
  assert.equal(result.hcAvailable, true);
  assert.deepEqual(result.durableTerminals, []);
});

test("audit reports current Herdr presence separately from last runner observation", async () => {
  const waitingHuman = ["t2g9", "t2ft", "t2fc"].map((terminal, i) => ({
    terminal, status: "waiting-human", shortId: `parked-${i}`, hcState: "live", hcStatus: "working",
  }));
  const fetcher = async () => Response.json({ transactions: waitingHuman });
  const run = (inventory: unknown) => audit({ fetcher,
    exec: async () => ({ code: 0, stdout: JSON.stringify(inventory) }),
  });
  const empty = await run({ terminals: [] });
  assert.equal(auditMarkdown(empty).match(/absent（上次观测: live · working）/g)?.length, 3, auditMarkdown(empty));
  for (const [i, row] of empty.unfinishedTransactions.waitingHuman.entries()) {
    assert.equal(row.terminal, waitingHuman[i].terminal);
    assert.deepEqual(row.currentTerminal, { state: "absent" });
    assert.deepEqual(row.lastRunnerObservation, { state: "live", status: "working" });
  }

  const terminal = { address: "t2g9", state: "live", status: "idle" };
  const present = await run({ terminals: [terminal] });
  assert.deepEqual(present.unfinishedTransactions.waitingHuman[0].currentTerminal, terminal);
  assert.deepEqual(present.unfinishedTransactions.waitingHuman[0].lastRunnerObservation, { state: "live", status: "working" });
  assert.match(auditMarkdown(present), /t2g9 · live · idle/);
  const finished = await run({ terminals: [{ ...terminal, state: "finished", status: "done" }] });
  assert.deepEqual(finished.unfinishedTransactions.waitingHuman[0].currentTerminal, { ...terminal, state: "finished", status: "done" });

  for (const inventory of [{ terminals: [terminal], hidden_finished: 1 }, { terminals: null }]) {
    const unknown = await run(inventory);
    assert.deepEqual(unknown.unfinishedTransactions.waitingHuman.map((row: { currentTerminal: unknown }) => row.currentTerminal),
      [{ state: "unknown" }, { state: "unknown" }, { state: "unknown" }]);
    assert.doesNotMatch(auditMarkdown(unknown), /\| live · working \|/);
  }
});

test("audit detects reused addresses with conflicting Herdr terminal identity", async () => {
  const transaction = { shortId: "aaaaaaaaaaaa", terminal: "t1", terminalName: `durable-${"a".repeat(24)}`,
    status: "waiting-human", hcState: "live", hcStatus: "working" };
  const current = { address: "t1", state: "live", status: "working" };
  const run = (terminal: object) => audit({ fetcher: async () => Response.json({ transactions: [transaction] }),
    exec: async () => ({ code: 0, stdout: JSON.stringify({ terminals: [terminal] }) }),
  });
  for (const terminal of [
    { ...current, name: `durable-${"b".repeat(24)}`, cwd: "/repos/durable-bbbbbbbbbbbb" },
    { ...current, name: transaction.terminalName, cwd: "/repos/durable-bbbbbbbbbbbb" },
    { ...current, name: "interactive-shell", cwd: "/repos/standalone" },
  ]) {
    const result = await run(terminal);
    const [parked] = result.unfinishedTransactions.waitingHuman;
    assert.deepEqual(parked.currentTerminal, { state: "unknown" });
    assert.deepEqual(parked.lastRunnerObservation, { state: "live", status: "working" });
    assert.equal(result.durableTerminals[0].classification, "unknown");
    assert.equal(result.durableTerminals[0].shortId, null);
    assert.doesNotMatch(auditMarkdown(result), /t1 · live · working/);
  }
  const present = await run({ ...current, name: transaction.terminalName, cwd: "/repos/durable-aaaaaaaaaaaa" });
  assert.deepEqual(present.unfinishedTransactions.waitingHuman[0].currentTerminal, current);
});

test("audit keeps a verified parent current when its child shares the worktree", async () => {
  const shortId = "aaaaaaaaaaaa";
  const name = `durable-${"a".repeat(24)}`;
  const cwd = `/projects/durable-${shortId}`;
  const parent = { address: "t1", name, cwd, state: "live", status: "working" };
  const child = { address: "t2", parent: parent.address, name: "reviewer", cwd, state: "live", status: "working" };
  for (const terminals of [[parent], [child, parent]]) {
    const result = await audit({
      fetcher: async () => Response.json({ transactions: [{ shortId, status: "running", terminal: parent.address, terminalName: name }] }),
      exec: async () => ({ code: 0, stdout: JSON.stringify({ terminals }) }),
    });
    assert.deepEqual(result.unfinishedTransactions.running[0].currentTerminal, { address: "t1", state: "live", status: "working" });
    assert.ok(!result.warnings.some((warning: { type: string }) => warning.type === "terminalBindingConflict"));
    assert.match(auditMarkdown(result), /t1 · live · working/);
    assert.deepEqual(result.durableTerminals.map(({ address, activeChildrenCount }: { address: string; activeChildrenCount: number }) =>
      [address, activeChildrenCount]), [["t1", terminals.length - 1]]);
  }
});

test("audit classifies every terminal as unknown for an incomplete Herdr inventory", async () => {
  const result = await audit({
    fetcher: async () => Response.json({ transactions: [{ shortId: "parked", status: "waiting-human", terminal: "t1" }] }),
    exec: async () => ({ code: 0, stdout: JSON.stringify({ hidden_finished: 1, terminals: [
      { address: "t1", state: "live", status: "idle", name: "durable-parked" },
      { address: "t2", state: "finished", name: "durable-completed" },
      { address: "t3", state: "live", status: "working", name: "durable-active" },
    ] }) }),
  });
  assert.equal(result.hcComplete, false);
  assert.deepEqual(result.unfinishedTransactions.waitingHuman[0].currentTerminal, { state: "unknown" });
  assert.deepEqual(result.durableTerminals.map((terminal: { classification: string }) => terminal.classification),
    ["unknown", "unknown", "unknown"]);
});

test("audit reconciles terminals and unfinished transactions using only the Herdr list and snapshot", async () => {
  const runningId = "111111111111" + "a".repeat(52);
  const parkedId = "222222222222" + "b".repeat(52);
  const transactions = [
    { transactionId: runningId, status: "running", repository: "example/repo", objectKind: "pull_request", objectNumber: 4,
      phase: "review", hcState: "live", hcStatus: "done", stalledSince: 1200, stallReason: `secret=${credential}` },
    { transactionId: parkedId, status: "waiting-human", phase: "handoff", waitingReason: `Worktree ${localPath}`,
      summary: privateText, checkpoint: privateText },
    { shortId: "approval", status: "waiting-approval", waitingReason: `Bearer ${token}` },
    { shortId: "external", status: "waiting-external", waitingReason: "Waiting on upstream" },
    { shortId: "queued", status: "queued", queuePosition: 2, queueBlockReason: "global_limit", terminal: "tb" },
    { shortId: "closed", status: "completed", terminalName: "durable-completed" },
    { shortId: "cancelled", status: "cancelled", terminalName: "durable-cancelled" },
  ];
  const terminals = [
    { address: "t1", name: "durable-working", state: "live", status: "working" },
    { address: "t2", name: "durable-parent", state: "live", status: "done" },
    { address: "t3", parent: "t2", name: "helper", state: "live" },
    { address: "t4", name: "durable-effect-key", state: "live", status: "done" },
    { address: "t5", parent: "t4", name: "helper", state: "finished" },
    { address: "t6", cwd: `/Users/fake/projects/durable-${parkedId.slice(0, 12)}/subdir`, state: "live", status: "done" },
    { address: "t7", name: "durable-unmatched", state: "live", status: "idle" },
    { address: "t8", name: "durable-completed", state: "live", status: "done" },
    { address: "t9", name: "durable-cancelled", state: "live", status: "done" },
    { address: "ta", name: `durable-${credential}`, state: "finished" },
    { address: "tb", name: "durable-queued", state: "live", status: "done" },
  ];
  const calls: string[] = [];
  const dependencies = {
    exec: async (file: string, args: string[]) => {
      assert.deepEqual([file, ...args], ["hc", "ls", "--all", "--json"]);
      calls.push("hc");
      return { code: 0, stdout: JSON.stringify({ terminals }) };
    },
    fetcher: async (url: URL, options: RequestInit) => {
      assert.equal(url.href, "http://127.0.0.1:7444/v1/view/snapshot");
      assert.equal(options.method ?? "GET", "GET");
      assert.equal(options.body, undefined);
      calls.push("snapshot");
      return Response.json({ transactions, slots: { used: 1, limit: 1, consultUsed: 0, consultLimit: 1, stalledCount: 1,
        holders: [{ transactionId: runningId, terminal: "t4", stalledSince: 1200, stallReason: `Bearer ${slack}` }] },
      privateTranscript: privateText });
    },
  };
  const result = await audit({ baseUrl: "http://127.0.0.1:7444", ...dependencies });
  assert.deepEqual(calls.sort(), ["hc", "snapshot"]);
  assert.equal(result.hcAvailable, true);
  assert.equal(result.slots.allSlotsStalled, true);
  assert.deepEqual(result.warnings.map((warning: { type: string }) => warning.type), ["stalledSlotHolder", "allSlotsStalled"]);
  assert.deepEqual(Object.fromEntries(result.durableTerminals.map((row: { address: string; classification: string }) => [row.address, row.classification])), {
    t1: "active", t2: "active", t4: "stalled_running", t6: "reclaimable_parked", t7: "reclaimable_parked",
    t8: "reclaimable_parked", t9: "reclaimable_parked", ta: "reclaimable_finished", tb: "unknown",
  });
  const parent = result.durableTerminals.find((row: { address: string }) => row.address === "t2");
  assert.equal(parent.status, "done");
  assert.equal(parent.activeChildrenCount, 1);
  assert.equal(result.durableTerminals.find((row: { address: string }) => row.address === "t4").activeChildrenCount, 0);
  const unfinished = result.unfinishedTransactions;
  assert.deepEqual(Object.fromEntries(Object.entries(unfinished).map(([group, rows]) => [group, (rows as { shortId: string }[]).map(row => row.shortId)])), {
    waitingHuman: ["222222222222"], waitingApproval: ["approval"], waitingExternal: ["external"], running: ["111111111111"], queued: ["queued"],
  });
  assert.deepEqual(unfinished.running[0], { shortId: "111111111111", repository: "example/repo", objectKind: "pull_request", objectNumber: 4,
    status: "running", phase: "review", waitingReason: null, queuePosition: null, queueBlockReason: null,
    lastRunnerObservation: { state: "live", status: "done" }, currentTerminal: { address: "t4", state: "live", status: "done" },
    stalledSince: 1200, stallReason: "[REDACTED]", terminal: "t4" });
  assert.equal(unfinished.waitingHuman[0].terminal, "t6");
  assert.equal(unfinished.waitingHuman[0].waitingReason, "Worktree [LOCAL PATH]");
  assert.equal(unfinished.queued[0].queuePosition, 2);
  assert.equal(unfinished.queued[0].queueBlockReason, "global_limit");
  const markdown = auditMarkdown(result);
  assert.match(markdown, /执行槽 1\/1.*停滞 1/);
  assert.match(markdown, /\| t2 \| durable-parent \| live \| done \| 1 \| active \|/);
  assert.match(markdown, /#### waiting-human \(1\)/);
  assert.match(markdown, /2 · global\\_limit/);
  for (const value of [JSON.stringify(result), markdown]) {
    for (const secret of [credential, token, slack, localPath, privateText, "/Users/fake", "cwd", "checkpoint"]) {
      assert.ok(!value.includes(secret), `an unapproved audit field or value was present: ${secret}`);
    }
    assert.match(value, /REDACTED/);
    assert.match(value, /LOCAL PATH/);
  }
  const cliResult = await main(["audit", "--base-url", "http://127.0.0.1:7444", "--markdown"], dependencies);
  assert.deepEqual(cliResult, { code: 0, output: markdown });
  assert.equal((await main(["audit", "--apply"], dependencies)).code, 1);
});

test("audit retains a running slot holder outside the snapshot transaction window", async () => {
  const transactionId = "123456789abc" + "d".repeat(52);
  const result = await audit({
    exec: async () => ({ code: 0, stdout: JSON.stringify({ terminals: [{ address: "tc", name: "durable-effect", state: "live", status: "done" }] }) }),
    fetcher: async () => Response.json({
      transactions: Array.from({ length: 100 }, (_, i) => ({ shortId: `queued-${i}`, status: "queued" })),
      slots: { used: 1, limit: 2, holders: [{ transactionId, terminal: "tc", phase: "review", hcStatus: "done" }] },
    }),
  });
  assert.deepEqual(result.durableTerminals.map(({ classification, shortId }: { classification: string; shortId: string }) => ({ classification, shortId })),
    [{ classification: "stalled_running", shortId: "123456789abc" }]);
  const [holder] = result.unfinishedTransactions.running;
  assert.deepEqual([holder.shortId, holder.status, holder.phase, holder.terminal], ["123456789abc", "running", "review", "tc"]);
  assert.equal(result.unfinishedTransactions.queued.length, 100);
});

test("audit denies reclaimable classifications to finished and live terminals with conflicting bindings", async () => {
  const terminals = [
    { address: "ta", name: "durable-222222222222", state: "finished" },
    { address: "t1", name: "durable-444444444444", state: "live", status: "working" },
  ];
  const result = await audit({
    exec: async () => ({ code: 0, stdout: JSON.stringify({ terminals }) }),
    fetcher: async () => Response.json({ transactions: [
      { shortId: "111111111111", terminal: "ta", status: "completed" },
      { shortId: "222222222222", status: "waiting-human" },
      { shortId: "333333333333", terminal: "t1", status: "running" },
      { shortId: "444444444444", status: "cancelled" },
    ] }),
  });
  assert.deepEqual(result.durableTerminals.map(({ classification, shortId }: { classification: string; shortId: string | null }) => [classification, shortId]),
    [["unknown", null], ["unknown", null]]);
  assert.deepEqual(result.warnings.map((warning: { type: string }) => warning.type), ["terminalBindingConflict", "terminalBindingConflict"]);
  assert.match(auditMarkdown(result), /终端 ta 的事务归属存在冲突/);
});

test("audit redacts paths with parentheses and pipes without changing the Markdown columns", async () => {
  for (const path of ["/Users/example/Work (archive)/private-note.md", "/Users/example/Work|archive/private-note.md",
    "/tmp/Work|archive/private-note.md"]) {
    const dependencies = {
      exec: async () => ({ code: 0, stdout: JSON.stringify({ terminals: [
        { address: "td", name: `durable-example ${path}`, cwd: path, state: "live", status: "idle" },
        { address: "te", cwd: `${path}/durable-222222222222`, state: "finished" },
      ] }) }),
      fetcher: async () => Response.json({ transactions: [
        { shortId: "222222222222", status: "waiting-human", repository: "fixture|repo", phase: `Phase ${path}`, waitingReason: `Review ${path}` },
      ] }),
    };
    const result = await audit(dependencies);
    assert.equal(result.durableTerminals[0].name, "durable-example [LOCAL PATH]");
    assert.equal(result.durableTerminals[1].shortId, "222222222222");
    assert.equal(result.unfinishedTransactions.waitingHuman[0].phase, "Phase [LOCAL PATH]");
    assert.equal(result.unfinishedTransactions.waitingHuman[0].waitingReason, "Review [LOCAL PATH]");
    const markdown = auditMarkdown(result);
    const cliJson = await main(["audit"], dependencies);
    assert.equal(cliJson.code, 0);
    for (const output of [JSON.stringify(result), cliJson.output, markdown]) {
      assert.doesNotMatch(output, /private-note\.md|\/Users\/example|\/tmp\/Work|archive/);
      assert.match(output, /LOCAL PATH/);
    }
    const tableRows = markdown.split("\n").filter((line: string) => line.startsWith("|"));
    assert.deepEqual(tableRows.map((line: string) => (line.match(/(?<!\\)\|/g) ?? []).length), [9, 9, 9, 9, 8, 8, 8]);
    assert.match(tableRows[6], /fixture\\\|repo \| Phase .* \| Review .* \|/);
  }
});

test("audit keeps the ledger visible when the Herdr command fails or its JSON is invalid", async () => {
  const fetcher = async () => Response.json({ transactions: [{ status: "queued", shortId: "still-visible" }] });
  for (const exec of [async () => ({ code: 1, stdout: credential }), async () => ({ code: 0, stdout: `invalid ${credential}` }),
    async () => ({ code: 0, stdout: JSON.stringify({ terminals: [null] }) }), async () => { throw new Error(credential); }]) {
    const result = await audit({ exec, fetcher });
    assert.equal(result.hcAvailable, false);
    assert.deepEqual(result.durableTerminals, []);
    assert.deepEqual(result.warnings.map((warning: { type: string }) => warning.type), ["hcUnavailable"]);
    assert.equal(result.unfinishedTransactions.queued[0].shortId, "still-visible");
    assert.match(auditMarkdown(result), /Herdr 清单不可用/);
    assert.ok(!JSON.stringify(result).includes(credential));
  }
});

test("rollout retries failed dependency installation before touching the LaunchAgent", { timeout: 15_000 }, async context => {
  const repoRoot = realpathSync(temporary(context));
  const stampFile = join(repoRoot, ".git/e2e-verify-npm-ci.sha256");
  const lockFile = join(repoRoot, "node_modules/.package-lock.json");
  const changes: string[] = [];
  let head = rev;
  let pid = 345;
  let oldAlive = true;
  let installedLockfile = false;
  let npmRuns = 0;
  let stamp: string | null = null;
  const update = "9".repeat(40);
  const baseUrl = await loopback(context, (req, res) => {
    if (req.url === "/v1/view/snapshot") return json(res, { cursor: { persisted: 12, acknowledged: 12 }, dialogueBuckets: [],
      transactionCounts: { total: 0 }, inboxCounts: { total: 0 }, streamCursor: 9 });
    assert.equal(req.url, "/v1/view/events");
    res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
  });
  const exec = async (file: string, args: string[]) => {
    let stdout = "";
    if (file === "/bin/launchctl") {
      if (args[0] === "list") stdout = (pid || '-') + '\t0\t' + serviceLabel + '\n';
      else {
        changes.push(args[0]);
        if (args[0] === "kill") { assert.equal(args[1], "SIGTERM"); pid = 0; }
        else { assert.equal(args[0], "kickstart"); assert.equal(oldAlive, false); pid = 346; }
      }
    } else if (file === "npm") {
      assert.deepEqual(args, ["ci"]);
      changes.push("npm ci");
      // Even if npm leaves a lockfile behind, the absent stamp must require a retry.
      installedLockfile = true;
      if (++npmRuns === 1) return { code: 1, stdout: "" };
    } else {
      assert.equal(file, "git");
      const [subcommand, ...rest] = args.slice(2);
      if (subcommand === "worktree") stdout = 'worktree ' + repoRoot + '\0HEAD ' + head + '\0branch refs/heads/main\0\0';
      if (subcommand === "rev-parse") stdout = rest.includes("--git-path") ? stampFile : rest.includes("--abbrev-ref") ? "main" : head;
      if (subcommand === "pull") {
        assert.deepEqual(rest, ["--ff-only", "origin", "main"]);
        changes.push("pull");
        head = update;
      }
    }
    return { code: 0, stdout };
  };
  const containsLog = (path: string) => path.endsWith("stdout.log") || path.endsWith("stderr.log");
  const options = { apply: true, repoRoot, baseUrl, label: serviceLabel, exec, read: async () => head,
    readStamp: async (path: string) => { assert.equal(path, stampFile); return stamp; },
    writeStamp: async (path: string, value: string) => { assert.equal(path, stampFile); stamp = value.trim(); changes.push("stamp"); },
    removeStamp: async (path: string) => { assert.equal(path, stampFile); stamp = null; },
    hasInstalledLockfile: async (path: string) => { assert.equal(path, lockFile); return installedLockfile; },
    readLog: async (path: string, since?: object) => {
      assert.ok(containsLog(path));
      return { text: path.endsWith("stdout.log") && since ? "discord-project-bot ready" : "", marker: {}, complete: true };
    },
    alive: (value: number) => { assert.equal(value, 345); return oldAlive; }, wait: async () => { oldAlive = false; } };
  await assert.rejects(rollout(options), /npm ci failed/);
  assert.equal(stamp, null);
  assert.equal(pid, 345);
  assert.deepEqual(changes, ["pull", "npm ci"]);
  const result = await rollout(options);
  assert.deepEqual(changes, ["pull", "npm ci", "pull", "npm ci", "stamp", "kill", "kickstart"]);
  assert.equal(result.applied, true);
  assert.equal(result.lockfileChanged, false);
  assert.equal(result.ranNpmCi, true);
  assert.match(stamp!, /^[0-9a-f]{64}$/);
  assert.equal(result.health.launchAgent.pid, 346);
  assert.equal(result.health.repo.sha, update);
  assert.equal(result.health.logs.measurementWindow.mode, "since_restart");

  pid = 345;
  await assert.rejects(rollout({ ...options, readLog: async () => ({ text: null, marker: null, complete: false }) }), /logs must be readable/);
  assert.deepEqual(changes.slice(7), ["pull"], "matching successful stamp and installed lockfile allow skipping npm ci, but unreadable logs prevent restart");
});

test("rollout pins the confirmed fetch and keeps the old process if typecheck fails", async context => {
  const remote = join(temporary(context), "origin");
  mkdirSync(remote);
  git(remote, "init", "-qb", "main");
  writeFileSync(join(remote, "package-lock.json"), "{}\n");
  git(remote, "add", "package-lock.json");
  git(remote, "commit", "-qm", "initial fixture");
  const initial = git(remote, "rev-parse", "HEAD");
  const repoRoot = join(realpathSync(temporary(context)), "checkout");
  git(remote, "clone", "-q", remote, repoRoot);
  writeFileSync(join(remote, "revision.txt"), "confirmed source\n");
  git(remote, "add", "revision.txt");
  git(remote, "commit", "-qm", "confirmed fixture");
  const target = git(remote, "rev-parse", "HEAD");
  const effects: string[] = [];
  const gitCalls: string[][] = [];
  let installed = false;
  const hostileInheritedEnv = { ...process.env, GIT_DIR: "/invalid/misdirected.git", GIT_WORK_TREE: "/invalid/misdirected" };
  const exec = async (file: string, args: string[], options: { cwd?: string; timeout?: number }) => {
    if (file === "git") {
      gitCalls.push(args.slice(2));
      return command(file, args, { ...options, env: hostileInheritedEnv });
    }
    if (file === "/bin/launchctl" && args[0] === "list") return { code: 0, stdout: `345\t0\t${serviceLabel}\n` };
    effects.push(`${file} ${args.join(" ")}`);
    assert.equal(file, "npm");
    assert.equal(options.cwd, repoRoot);
    if (args[0] === "ci") { installed = true; return { code: 0, stdout: "" }; }
    assert.deepEqual(args, ["run", "typecheck"]);
    assert.equal(options.timeout, 120_000);
    return { code: 1, stdout: "fake compiler diagnostics" };
  };
  const options = { apply: true, repoRoot, label: serviceLabel, exec, verifyTypecheck: true,
    hasInstalledLockfile: async () => installed };
  await assert.rejects(rollout({ ...options, expectedTargetSha: initial }), /origin\/main changed since confirmation/);
  assert.equal(git(repoRoot, "rev-parse", "HEAD"), initial);
  assert.equal(existsSync(join(repoRoot, "revision.txt")), false);
  assert.deepEqual(effects, []);

  await assert.rejects(rollout({ ...options, expectedTargetSha: target }), /npm run typecheck failed/);
  assert.deepEqual(effects, ["npm ci", "npm run typecheck"]);
  assert.deepEqual(gitCalls.filter(([subcommand]) => ["pull", "merge", "reset", "checkout", "clean"].includes(subcommand)),
    [["merge", "--ff-only", "--no-autostash", target]]);
  assert.equal(git(repoRoot, "rev-parse", "HEAD"), target);
  assert.equal(git(repoRoot, "status", "--porcelain"), "");
  assert.equal(readFileSync(join(repoRoot, "revision.txt"), "utf8"), "confirmed source\n");
});

test("cleanup check delegates merged worktrees without extra files, reports blocks, and leaves refs and trees intact", { timeout: 15_000 }, async context => {
  const tmp = temporary(context);
  const root = join(tmp, "primary");
  mkdirSync(root);
  git(root, "init", "-qb", "main");
  writeFileSync(join(root, ".gitignore"), "node_modules/\nlocal-artifact\n");
  git(root, "add", ".gitignore");
  git(root, "commit", "-qm", "Initial fixture");
  const add = (branch: string) => {
    const path = join(tmp, branch.replace('/', '-'));
    git(root, "worktree", "add", "-qb", branch, path);
    return path;
  };
  const ready = add("feat/merged");
  mkdirSync(join(ready, "node_modules"));
  writeFileSync(join(ready, "node_modules/dependency"), "ignored dependency");
  const blocked = add("feat/extra");
  writeFileSync(join(blocked, "local-artifact"), "operator data");
  const untracked = add("fix/untracked");
  writeFileSync(join(untracked, "new file"), "operator data");
  const unmerged = add("feat/unmerged");
  git(unmerged, "commit", "--allow-empty", "-qm", "Unmerged fixture");
  git(root, "branch", "fix/unattached");
  git(root, "branch", "feat/unmerged-detached", "feat/unmerged");
  git(root, "branch", "release", "feat/unmerged");
  git(root, "branch", "dev");
  const maintenance = add("long-lived");
  await assert.rejects(cleanup({ repoRoot: root, target: "release" }), /cleanup target must be origin\/main or main/);
  await assert.rejects(cleanup({ repoRoot: root, target: "refs/heads/main" }), /cleanup target must be origin\/main or main/);
  await assert.rejects(cleanup({ repoRoot: root }), /could not resolve origin\/main/);
  const delegates: string[][] = [];
  const removalScript = "/fixture/wt-safe-remove.sh";
  const checked = await main(["cleanup", "--check", "--target", "main", "--repo-root", root], { removalScript, exec: async (file: string, args: string[], options: { cwd: string }) => {
    if (file === removalScript) { delegates.push(args); return { code: 0, stdout: "STATUS=READY\n" }; }
    assert.equal(file, "git");
    try { return { code: 0, stdout: git(options.cwd, ...args) }; }
    catch (error) { return { code: (error as { status: number }).status, stdout: "" }; }
  } });
  assert.equal(checked.code, 0);
  const result = JSON.parse(checked.output);
  assert.equal(result.applied, false);
  assert.equal(result.target, "refs/heads/main");
  assert.deepEqual(delegates, [["--check", "feat/merged", "--target", "refs/heads/main"]]);
  assert.deepEqual(Object.fromEntries(result.worktrees.map(({ branch, status }: { branch: string; status: string }) => [branch, status])),
    { "feat/merged": "ready", "feat/extra": "blocked", "fix/untracked": "blocked", "feat/unmerged": "unmerged" });
  assert.deepEqual(result.branches, [{ branch: "fix/unattached", status: "ready" }]);
  for (const path of [ready, blocked, untracked, unmerged, maintenance]) assert.ok(existsSync(path));
  assert.equal(git(root, "rev-parse", "fix/unattached"), git(root, "rev-parse", "main"));
  assert.equal(git(root, "rev-parse", "dev"), git(root, "rev-parse", "main"));
});

test("cleanup uses origin/main when local main is behind and deletes only proven unattached branches", async context => {
  const tmp = temporary(context);
  const root = join(tmp, "primary");
  mkdirSync(root);
  git(root, "init", "-qb", "main");
  git(root, "commit", "--allow-empty", "-qm", "Initial fixture");
  const initial = git(root, "rev-parse", "main");
  const merged = join(tmp, "merged");
  git(root, "worktree", "add", "-qb", "feat/merged", merged);
  git(merged, "commit", "--allow-empty", "-qm", "Merged remotely");
  git(root, "update-ref", "refs/remotes/origin/main", "feat/merged");
  git(root, "branch", "fix/remote-only", "feat/merged");
  git(root, "branch", "fix/local-only-check", "main");
  const unmerged = join(tmp, "unmerged");
  git(root, "worktree", "add", "-qb", "fix/unmerged", unmerged);
  git(unmerged, "commit", "--allow-empty", "-qm", "Unmerged fixture");
  git(root, "branch", "feat/unmerged-detached", "fix/unmerged");
  const dirty = join(tmp, "dirty");
  git(root, "worktree", "add", "-qb", "feat/dirty", dirty, "origin/main");
  writeFileSync(join(dirty, "keep"), "operator data");
  const removalScript = "/fixture/wt-safe-remove.sh";
  const calls: string[][] = [];
  const exec = async (file: string, args: string[], options: { cwd: string }) => {
    assert.equal(options.cwd, realpathSync(root));
    calls.push([file, ...args]);
    if (file === removalScript) return { code: 0, stdout: "STATUS=READY\n" };
    assert.equal(file, "git");
    try { return { code: 0, stdout: git(options.cwd, ...args) }; }
    catch (error) { return { code: (error as { status: number }).status, stdout: "" }; }
  };
  const check = await cleanup({ repoRoot: realpathSync(root), removalScript, exec });
  assert.equal(check.target, "refs/remotes/origin/main");
  assert.deepEqual(calls.filter(([file]) => file === removalScript), [[removalScript, "--check", "feat/merged", "--target", "refs/remotes/origin/main"]]);
  assert.ok(!calls.some(call => call.slice(-4).join(" ").startsWith("branch -d -- ")));
  assert.deepEqual(check.branches, [{ branch: "fix/local-only-check", status: "ready" }, { branch: "fix/remote-only", status: "ready" }]);
  assert.equal(check.worktrees.find((row: { branch: string }) => row.branch === "fix/unmerged").status, "unmerged");
  const local = await cleanup({ apply: true, target: "main", repoRoot: realpathSync(root), removalScript, exec });
  assert.deepEqual(local.branches, [{ branch: "fix/local-only-check", status: "removed" }]);
  assert.ok(calls.some(call => call.includes("remote.__e2e_verify_cleanup_target__.fetch=+refs/heads/main:refs/heads/main") &&
    call.slice(-4).join(" ") === "branch -d -- fix/local-only-check"));
  calls.length = 0;
  const applied = await cleanup({ apply: true, repoRoot: realpathSync(root), removalScript, exec });
  assert.deepEqual(applied.branches, [{ branch: "fix/remote-only", status: "removed" }]);
  assert.deepEqual(calls.filter(([file]) => file === removalScript), [[removalScript, "--apply", "feat/merged", "--target", "refs/remotes/origin/main"]]);
  const remoteTip = git(root, "rev-parse", "origin/main");
  const proof = calls.findIndex(call => call.slice(-4).join(" ") === `merge-base --is-ancestor ${remoteTip} refs/remotes/origin/main`);
  const deletion = calls.findIndex(call => call.slice(-4).join(" ") === "branch -d -- fix/remote-only");
  assert.ok(proof >= 0 && deletion > proof);
  assert.equal(applied.worktrees.find((row: { branch: string }) => row.branch === "feat/dirty").status, "blocked");
  assert.equal(git(root, "rev-parse", "main"), initial);
  assert.equal(git(root, "branch", "--list", "fix/remote-only"), "");
  assert.equal(git(root, "rev-parse", "feat/unmerged-detached"), git(root, "rev-parse", "fix/unmerged"));
  assert.equal(readFileSync(join(dirty, "keep"), "utf8"), "operator data");
  await assert.rejects(cleanup({ apply: true, repoRoot: merged, removalScript }), /repo-root must be the primary checkout/);
  writeFileSync(join(root, "operator-file"), "operator data");
  await assert.rejects(cleanup({ apply: true, repoRoot: root, removalScript }), /cleanup requires a clean primary main checkout/);
});

test("cleanup preserves an unattached branch advanced after its tip passes the ancestry check", async context => {
  const root = realpathSync(temporary(context));
  git(root, "init", "-qb", "main");
  git(root, "commit", "--allow-empty", "-qm", "Initial fixture");
  const ref = "refs/heads/feat/advancing";
  const originalTip = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", originalTip);
  git(root, "update-ref", ref, originalTip);
  git(root, "commit", "--allow-empty", "-qm", "Commit on local main only");
  const newTip = git(root, "rev-parse", "HEAD");
  let advanced = false;
  const result = await cleanup({ apply: true, repoRoot: root, exec: async (file: string, args: string[], options: { cwd: string }) => {
    assert.equal(file, "git");
    if (args.slice(-4).join(" ") === "branch -d -- feat/advancing") {
      git(root, "update-ref", ref, newTip, originalTip);
      advanced = true;
    }
    try { return { code: 0, stdout: git(options.cwd, ...args) }; }
    catch (error) { return { code: (error as { status: number }).status, stdout: "" }; }
  } });
  assert.equal(advanced, true);
  assert.deepEqual(result.branches, [{ branch: "feat/advancing", status: "blocked", reason: "git refused branch deletion against the verified target" }]);
  assert.equal(git(root, "rev-parse", ref), newTip);
});

test("cleanup preserves a branch checked out in another worktree just before Git deletion", async context => {
  const tmp = realpathSync(temporary(context));
  const root = join(tmp, "primary");
  const concurrent = join(tmp, "concurrent");
  mkdirSync(root);
  git(root, "init", "-qb", "main");
  git(root, "commit", "--allow-empty", "-qm", "Initial fixture");
  const tip = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", tip);
  git(root, "branch", "feat/checkout-race");
  git(root, "worktree", "add", "--detach", concurrent, tip);
  let checkedOut = false;
  const result = await cleanup({ apply: true, repoRoot: root, exec: async (file: string, args: string[], options: { cwd: string }) => {
    assert.equal(file, "git");
    const deleting = args.slice(-4).join(" ") === "branch -d -- feat/checkout-race";
    if (deleting) {
      git(concurrent, "switch", "feat/checkout-race");
      checkedOut = true;
    }
    try { return { code: 0, stdout: git(options.cwd, ...args) }; }
    catch (error) {
      if (deleting) assert.match((error as { stderr: string }).stderr, /used by worktree/);
      return { code: (error as { status: number }).status, stdout: "" };
    }
  } });
  assert.equal(checkedOut, true);
  assert.deepEqual(result.branches, [{ branch: "feat/checkout-race", status: "blocked", reason: "git refused branch deletion against the verified target" }]);
  assert.equal(git(concurrent, "symbolic-ref", "HEAD"), "refs/heads/feat/checkout-race");
  assert.equal(git(concurrent, "rev-parse", "HEAD"), tip);
});

test("cleanup blocks branch names with equals signs", async context => {
  const root = realpathSync(temporary(context));
  git(root, "init", "-qb", "main");
  git(root, "commit", "--allow-empty", "-qm", "Initial fixture");
  const tip = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", tip);
  git(root, "branch", "feat/equals=sign");
  const result = await cleanup({ apply: true, repoRoot: root });
  assert.deepEqual(result.branches, [{ branch: "feat/equals=sign", status: "blocked", reason: "branch name contains an equals sign" }]);
  assert.equal(git(root, "rev-parse", "refs/heads/feat/equals=sign"), tip);
});

test("cleanup removes pushed PR branches with a custom origin fetch mapping and local main behind", async context => {
  const tmp = realpathSync(temporary(context));
  const root = join(tmp, "primary");
  const worktree = join(tmp, "linked");
  mkdirSync(root);
  git(root, "init", "-qb", "main");
  git(root, "commit", "--allow-empty", "-qm", "Initial fixture");
  const mainTip = git(root, "rev-parse", "main");
  git(root, "worktree", "add", "-qb", "feat/linked", worktree);
  git(worktree, "commit", "--allow-empty", "-qm", "Merged remotely");
  const tip = git(worktree, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", tip);
  git(root, "update-ref", "refs/remotes/origin/other", mainTip);
  git(root, "branch", "feat/unattached", tip);
  git(root, "config", "remote.origin.url", "https://example.test/fixture.git");
  const fetch = "+refs/heads/main:refs/remotes/origin/other";
  git(root, "config", "remote.origin.fetch", fetch);
  for (const branch of ["feat/linked", "feat/unattached"]) {
    git(root, "update-ref", `refs/remotes/origin/${branch}`, tip);
    git(root, "config", `branch.${branch}.remote`, "origin");
    git(root, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
  }
  const options = { repoRoot: root, removalScript: worktreeRemovalFixture(tmp) };
  const preview = await cleanup(options);
  assert.deepEqual(preview.worktrees, [{ branch: "feat/linked", status: "ready" }]);
  assert.deepEqual(preview.branches, [{ branch: "feat/unattached", status: "ready" }]);
  assert.equal(git(root, "config", "branch.feat/unattached.merge"), "refs/heads/feat/unattached");
  const applied = await cleanup({ ...options, apply: true });
  assert.deepEqual(applied.worktrees, [{ branch: "feat/linked", status: "removed" }]);
  assert.deepEqual(applied.branches, [{ branch: "feat/unattached", status: "removed" }]);
  assert.equal(git(root, "branch", "--list", "feat/*"), "");
  assert.equal(existsSync(worktree), false);
  assert.ok(!git(root, "worktree", "list", "--porcelain").includes(worktree));
  assert.equal(git(root, "rev-parse", "main"), mainTip);
  assert.equal(git(root, "config", "remote.origin.fetch"), fetch);
  assert.throws(() => git(root, "config", "--get", "remote.__e2e_verify_cleanup_target__.fetch"));
});

for (const kind of ["merge", "fetch"]) {
  test(`cleanup preview and apply preserve branches and worktrees with unresolvable ${kind} configuration`, async context => {
    const tmp = realpathSync(temporary(context));
    const root = join(tmp, "primary");
    const worktree = join(tmp, "linked");
    mkdirSync(root);
    git(root, "init", "-qb", "main");
    git(root, "commit", "--allow-empty", "-qm", "Initial fixture");
    const mainTip = git(root, "rev-parse", "main");
    git(root, "worktree", "add", "-qb", "feat/linked", worktree);
    git(worktree, "commit", "--allow-empty", "-qm", "Merged remotely");
    const tip = git(worktree, "rev-parse", "HEAD");
    git(root, "update-ref", "refs/remotes/origin/main", tip);
    git(root, "branch", "feat/unattached", tip);
    if (kind === "merge") {
      for (const branch of ["feat/linked", "feat/unattached"]) {
        git(root, "config", `branch.${branch}.remote`, "origin");
        git(root, "config", `branch.${branch}.merge`, "other");
      }
    } else {
      git(root, "config", "remote.__e2e_verify_cleanup_target__.fetch", "+refs/heads/main:refs/remotes/origin/other");
      git(root, "update-ref", "refs/remotes/origin/other", tip);
    }
    const reason = "existing branch or fetch configuration conflicts with cleanup target";
    const exec = async (file: string, args: string[], options: { cwd: string }) => {
      assert.equal(file, "git", "the safe removal helper must not be invoked");
      assert.notEqual(args.slice(-4, -1).join(" "), "branch -d --", "the branch deletion must not be invoked");
      try { return { code: 0, stdout: git(options.cwd, ...args) }; }
      catch (error) { return { code: (error as { status: number }).status, stdout: "" }; }
    };
    const assertBlocked = async (target: string, expectedMain: string) => {
      const registration = git(root, "worktree", "list", "--porcelain");
      for (const apply of [false, true]) {
        const result = await cleanup({ apply, target, repoRoot: root, removalScript: "/fixture/wt-safe-remove.sh", exec });
        assert.deepEqual(result.worktrees, [{ branch: "feat/linked", status: "blocked", reason }]);
        assert.deepEqual(result.branches, [{ branch: "feat/unattached", status: "blocked", reason }]);
        assert.equal(existsSync(worktree), true);
        assert.equal(git(root, "worktree", "list", "--porcelain"), registration);
        assert.equal(git(worktree, "symbolic-ref", "HEAD"), "refs/heads/feat/linked");
        assert.equal(git(worktree, "rev-parse", "HEAD"), tip);
        assert.equal(git(root, "rev-parse", "refs/heads/feat/unattached"), tip);
        assert.equal(git(root, "rev-parse", "main"), expectedMain);
      }
    };
    await assertBlocked("origin/main", mainTip);
    git(root, "merge", "--ff-only", "origin/main");
    await assertBlocked("origin/main", tip);
    await assertBlocked("main", tip);
  });
}

for (const target of ["origin/main", "main"]) {
  test(`cleanup finishes a partial worktree removal against ${target} only at the original branch tip`, async context => {
    const tmp = realpathSync(temporary(context));
    const root = join(tmp, "primary");
    mkdirSync(root);
    git(root, "init", "-qb", "main");
    git(root, "commit", "--allow-empty", "-qm", "Initial fixture");
    const mainTip = git(root, "rev-parse", "main");
    const stable = join(tmp, "stable");
    const moved = join(tmp, "moved");
    git(root, "worktree", "add", "-qb", "feat/stable", stable);
    git(stable, "commit", "--allow-empty", "-qm", "Merged remotely");
    const mergedTip = git(stable, "rev-parse", "HEAD");
    const newTip = git(root, "commit-tree", `${mergedTip}^{tree}`, "-p", mergedTip, "-m", "Concurrent commit");
    git(root, "update-ref", "refs/remotes/origin/main", mergedTip);
    git(root, "worktree", "add", "-qb", "feat/moved", moved, mergedTip);
    if (target === "main") {
      git(root, "merge", "--ff-only", "origin/main");
      git(root, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
      git(root, "update-ref", "refs/remotes/origin/old-base", mainTip);
      for (const branch of ["feat/stable", "feat/moved"]) {
        git(root, "config", `branch.${branch}.remote`, "origin");
        git(root, "config", `branch.${branch}.merge`, "refs/heads/old-base");
      }
    }
    const removalScript = worktreeRemovalFixture(tmp);
    const helperFailures: string[] = [];
    const exec = async (file: string, args: string[], options: { cwd: string }) => {
      if (file === "git" && args.slice(-4).join(" ") === "branch -d -- feat/moved") {
        git(root, "update-ref", "refs/heads/feat/moved", newTip, mergedTip);
      }
      try {
        const stdout = file === "git" ? git(options.cwd, ...args) : execFileSync(file, args, { cwd: options.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return { code: 0, stdout };
      } catch (error) {
        if (file === removalScript) {
          assert.match((error as { stderr: string }).stderr, /not fully merged/);
          helperFailures.push(args[1]);
        }
        return { code: (error as { status: number }).status, stdout: "" };
      }
    };
    const options = { target, repoRoot: root, removalScript, exec };
    const preview = await cleanup(options);
    assert.deepEqual(preview.worktrees, [{ branch: "feat/moved", status: "ready" }, { branch: "feat/stable", status: "ready" }]);
    const applied = await cleanup({ ...options, apply: true });
    assert.deepEqual(helperFailures, ["feat/moved", "feat/stable"]);
    assert.deepEqual(applied.worktrees, [
      { branch: "feat/moved", status: "blocked", worktreeRemoved: true, branchRemaining: true, reason: "git refused branch deletion after worktree removal" },
      { branch: "feat/stable", status: "removed" },
    ]);
    assert.deepEqual(applied.branches, []);
    assert.equal(existsSync(stable), false);
    assert.equal(existsSync(moved), false);
    assert.equal(git(root, "branch", "--list", "feat/stable"), "");
    assert.equal(git(root, "rev-parse", "refs/heads/feat/moved"), newTip);
    assert.equal(git(root, "rev-parse", "main"), target === "main" ? mergedTip : mainTip);
  });
}

test("a fresh rollout CLI boot needs no npm package resolution", { timeout: 15_000 }, () => {
  const blockPackages = `import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (!/^(?:node:|file:|\\.{1,2}\\/|\\/)/.test(specifier) || specifier.includes('/node_modules/')) {
        throw Object.assign(new Error('test package unavailable'), { code: 'ERR_MODULE_NOT_FOUND' });
      }
      return next(specifier, context);
    } });`;
  const hook = `data:text/javascript,${encodeURIComponent(blockPackages)}`;
  const output = execFileSync(process.execPath, ["--import", hook, cli.pathname, "rollout"], { encoding: "utf8" });
  const result = JSON.parse(output);
  assert.equal(result.ok, true);
  assert.equal(result.applied, false);
  assert.doesNotMatch(output, /ERR_MODULE_NOT_FOUND/);
});

test("rollout CLI rejects labels with leading punctuation or a trailing newline", () => {
  for (const label of [".", "-deployer", "com.example.bot\n"]) {
    assert.throws(() => execFileSync(process.execPath, [cli.pathname, "rollout", "--label", label],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), error => {
      const result = error as { status: number; stdout: string };
      assert.equal(result.status, 1);
      assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: "invalid LaunchAgent label" });
      return true;
    });
  }
});

test("CLI rejects unknown flags with JSON, and rollout defaults to a dry run", { timeout: 15_000 }, async () => {
  const exec = () => assert.fail("dry run must not invoke a command");
  assert.equal((await rollout({ exec })).applied, false);
  const result = await main(["observe", "--apply"]);
  assert.equal(result.code, 1);
  assert.deepEqual(JSON.parse(result.output), { ok: false, error: "unknown or duplicate option" });
  const direct = JSON.parse(execFileSync(process.execPath, [cli.pathname, "rollout"], { encoding: "utf8" }));
  assert.equal(direct.ok, true);
  assert.equal(direct.applied, false);
  assert.deepEqual(redact({ [`Bearer ${token}`]: [otherPath, `github_pat_faketoken`, `Set-Cookie: sid=FAKE1; csrf=FAKE2`],
    authorization: "Bearer fake",
    harmless: "Discord Bot onboarding evidence" }), { "[REDACTED]": ["[LOCAL PATH]", "[REDACTED]", "[REDACTED]"], authorization: "[REDACTED]", harmless: "Discord Bot onboarding evidence" });
  const credentials = { "Set-Cookie": 'sid=FAKE6; csrf="FAKE7"', Authorization: "Digest FAKE8", status: "safe" };
  assert.equal(redact(JSON.stringify(credentials)), "[REDACTED]");
  assert.equal(redact(JSON.stringify(JSON.stringify(credentials))), "[REDACTED]");
  assert.equal(redact("Authorization=Digest FAKE9; nonce=FAKE10"), "[REDACTED]");
});
