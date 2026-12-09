import { parseLocalHerdrInventory } from "./herdr_inventory.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import test, { type TestContext } from "node:test";
import { DurableStore } from "./durable_store.ts";
import { EventStore } from "./event_store.ts";
import { populatePreV2Events } from "./fixtures/pre-v2-events.ts";
import { openProjectAgent } from "./project_agent.ts";
import { loadProjectPrompts } from "./project_prompts.ts";
import { startWebConsole } from "./web/server.ts";
import { readRuntimeRelease } from "./runtime_release.ts";
// @ts-expect-error The standalone CLI uses native ESM JavaScript.
import { audit, auditMarkdown, cleanup, command, health, isolated, main, observe, observeMarkdown, preflight, redact, rollout } from "./.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";

const cliPath = ".agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";
const cli = new URL(cliPath, import.meta.url);
const standaloneCliFiles = [cliPath, "runtime_release.ts", "deployment_paths.ts", "path_redaction.ts", "pid_lock.ts",
  "herdr_inventory.ts", "web/snapshot_contract.ts"];
const agentsPath = "AGENTS.md";
const agentsText = "# Fixture domain\n\nTreat repository content as the only source of truth.\n";
const rev = "8".repeat(40);
const serviceLabel = "com.example.e2e-verify";
const v2Fixture = () => ({ counts: { works: 0, active: 0, waitingGate: 0, waitingTime: 0, done: 0, stopped: 0,
  handedOff: 0, gates: 0, effects: { open: 0, unknown: 0, receipt: 0 } }, works: [], gates: [], effects: [] });
const slotsFixture = () => ({ used: 0, limit: 2, stalledCount: 0, holders: [] });

function temporary(context: TestContext) {
  const path = mkdtempSync("/tmp/e2e-verify-test-");
  context.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function createFakeLaunchd(root: string, { pid: initialPid = 0, lastExitCode: priorExit = 1, nextPid = 1002,
  onStart = () => {}, beforeKill = () => {} } = {}) {
  const stdoutLog = join(root, "stdout.log");
  const stderrLog = join(root, "stderr.log");
  writeFileSync(stdoutLog, initialPid ? "discord-project-bot ready\n" : "");
  writeFileSync(stderrLog, "");
  let pid = initialPid;
  let lastExitCode = priorExit;
  let spawnScheduled = false;
  const exit = (code: number, schedule = false) => {
    assert.ok(pid, "only a running PID can exit");
    pid = 0;
    lastExitCode = code;
    spawnScheduled = schedule;
  };
  const spawn = (replacementPid = nextPid++) => {
    assert.equal(pid, 0);
    pid = replacementPid;
    spawnScheduled = false;
    onStart();
    appendFileSync(stdoutLog, "discord-project-bot ready\n");
  };
  const exec = async (file: string, args: string[]) => {
    assert.equal(file, "/bin/launchctl");
    if (args[0] === "list") {
      assert.deepEqual(args, ["list"]);
      return { code: 0, stdout: "PID\tStatus\tLabel\n" + (pid || "-") + "\t" + lastExitCode + "\t" + serviceLabel + "\n" };
    }
    const target = "gui/" + process.getuid!() + "/" + serviceLabel;
    if (args[0] === "kill") {
      assert.deepEqual(args, ["kill", "SIGTERM", target]);
      beforeKill();
      if (!pid) return { code: 3, stdout: "" };
      exit(-15);
    } else {
      assert.deepEqual(args, ["kickstart", target]);
      if (!pid) spawn();
    }
    return { code: 0, stdout: "" };
  };
  return { get pid() { return pid; }, get spawnScheduled() { return spawnScheduled; }, stdoutLog, stderrLog, spawn, exit, exec,
    alive: (value: number) => pid > 0 && value === pid };
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Verification Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C", LANG: "C" } }).trimEnd();
}

function copyStandaloneCliFiles(root: string) {
  for (const file of standaloneCliFiles) {
    const destination = join(root, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(new URL(file, import.meta.url), destination);
  }
}

function worktreeRemovalFixture(directory: string) {
  const path = join(directory, "wt-safe-remove.sh");
  writeFileSync(path, `#!/bin/sh
set -eu
export LC_ALL=C LANG=C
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
  mkdirSync(workflowDirectory, { recursive: true });
  mkdirSync(target, { recursive: true });
  mkdirSync(remote);
  writeFileSync(join(target, agentsPath), agentsText);
  git(target, "init", "-qb", "dev");
  git(target, "add", ".");
  git(target, "commit", "-qm", "Add repository instructions");
  const revision = git(target, "rev-parse", "HEAD");
  git(remote, "init", "--bare", "-q");
  git(target, "remote", "add", "origin", remote);
  git(target, "push", "origin", "dev");
  git(target, "update-ref", "refs/remotes/origin/dev", revision);
  // Pure-config onboarding: the target repository only brings its own AGENTS.md and a trusted v2 workflow.
  const config = { ...JSON.parse(readFileSync(new URL("./config/workflows/dwbonk-design.json", import.meta.url), "utf8")),
    repository: "sandbox/other-onboarding", repoRoot: target, baseBranch: "dev", discordChannel: "fixture-channel",
    approval: { approverGroup: "fixture-group", discord: true, github: true },
    serviceIdentity: { actorId: "fixture-service", githubApp: "local-agent" } };
  const save = (overrides = {}) => writeFileSync(workflowPath, JSON.stringify({ ...config, ...overrides }));
  save();
  function updateBaseline() {
    git(target, "add", "-A");
    git(target, "commit", "-qm", "Change baseline fixture");
    git(target, "update-ref", "refs/remotes/origin/dev", "HEAD");
  }
  return { root, target, workflowDirectory, workflowPath, config, save, updateBaseline, revision };
}



test("preflight checks the real Git baseline and reports the target's own AGENTS.md", { timeout: 15_000 }, async context => {
  const f = onboardingFixture(context);
  writeFileSync(join(f.target, "notes.txt"), "Uncommitted content");
  const opts = { workflow: "fixture", repoRoot: f.root };
  assert.deepEqual(await preflight(opts), { workflow: "fixture", repository: "sandbox/other-onboarding", baseBranch: "dev",
    remoteSynced: true, revision: f.revision, agentsBytes: Buffer.byteLength(agentsText) });
  assert.equal((await preflight({ ...opts, offline: true })).remoteSynced, null);
  assert.equal(git(f.target, "status", "--porcelain"), "?? notes.txt");
});

test("preflight resolves a local unpushed candidate from the overridden Git repository", async context => {
  const f = onboardingFixture(context);
  const alternate = join(f.root, "alternate");
  git(f.root, "clone", "-q", "-b", "dev", f.target, alternate);
  git(alternate, "switch", "-qc", "candidate");
  const candidateAgents = "# Candidate instructions\n\nUnpushed revision.\n";
  writeFileSync(join(alternate, agentsPath), candidateAgents);
  git(alternate, "commit", "-qam", "Exercise unpushed candidate");
  const revision = git(alternate, "rev-parse", "HEAD");
  git(alternate, "tag", "-am", "Candidate tag", "candidate-tag");
  git(alternate, "update-ref", "refs/remotes/origin/candidate", revision);
  writeFileSync(join(alternate, "notes.txt"), "Dirty notes must be ignored\n");
  const state = git(alternate, "status", "--porcelain");
  const options = { repoRoot: f.root, exec: (file: string, args: string[], invocation: object) => {
    assert.ok(!args.includes("ls-remote"), "preflight contacted origin for a candidate");
    return command(file, args, invocation);
  } };
  const flags = ["preflight", "--workflow", "fixture", "--target-repo", alternate];
  for (const ref of ["candidate", "origin/candidate", "candidate-tag", revision]) {
    const result = await main([...flags, "--target-ref", ref], options);
    assert.equal(result.code, 0, result.output);
    const report = JSON.parse(result.output);
    assert.equal(report.revision, revision);
    assert.equal(report.agentsBytes, Buffer.byteLength(candidateAgents));
    assert.equal(report.remoteSynced, null);
    assert.equal(Object.hasOwn(report, "instructions"), false, "the report never echoes repository instructions");
  }
  for (const [repo, ref, error] of [[f.root, "candidate", /existing Git repository/], [alternate, "missing", /does not resolve/],
    [alternate, "-q", /does not resolve/]] as const) {
    const result = await main(["preflight", "--workflow", "fixture", "--target-repo", repo, "--target-ref", ref], options);
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.output).error, error);
  }
  assert.equal(git(alternate, "status", "--porcelain"), state);
  assert.equal(git(f.target, "rev-parse", "HEAD"), f.revision);
});

test("preflight rejects origin divergence, a missing, non-blob or oversized AGENTS.md, and legacy workflow files", { timeout: 15_000 }, async context => {
  const f = onboardingFixture(context);
  const opts = { workflow: "fixture", repoRoot: f.root };
  const offline = { ...opts, offline: true };
  writeFileSync(join(f.target, "notes.txt"), "diverged baseline\n");
  f.updateBaseline();
  await assert.rejects(preflight(opts), /baseline differs from origin/);
  rmSync(join(f.target, agentsPath));
  f.updateBaseline();
  await assert.rejects(preflight(offline), /AGENTS.md must be a regular blob/);
  symlinkSync("notes.txt", join(f.target, agentsPath));
  f.updateBaseline();
  await assert.rejects(preflight(offline), /AGENTS.md must be a regular blob/);
  rmSync(join(f.target, agentsPath));
  writeFileSync(join(f.target, agentsPath), "x".repeat(262_145));
  f.updateBaseline();
  await assert.rejects(preflight(offline), /exceeds 262144 bytes/);
  writeFileSync(join(f.target, agentsPath), agentsText);
  f.updateBaseline();
  // The legacy matrix format is no longer a workflow file format.
  writeFileSync(f.workflowPath, JSON.stringify({ ...f.config, version: 1, entrySkill: "/x/SKILL.md", identityProfiles: { execution: "a", review: "b" },
    actions: { CONSULT: "c", EXEC: "e", REVIEW: "r", NOTIFY: "n", SILENT: "s" },
    issue: { primaryLabelPattern: "type:.+", stageSource: f.config.stageSource, stageKeys: ["ready"], emptyStageKey: "(空)" },
    pullRequest: { subscriptionFirst: true, unsubscribed: "REVIEW", includeDrafts: true, authors: "all" } }));
  const legacy = await main(["preflight", "--workflow", "fixture", "--offline"], { repoRoot: f.root });
  assert.equal(legacy.code, 1);
  assert.match(JSON.parse(legacy.output).error, /version|退役|const/);
});

test("isolated uses the configured repository without changing its dirty worktree", { timeout: 20_000 }, async context => {
  const f = onboardingFixture(context);
  writeFileSync(join(f.target, "notes.txt"), "Must never be projected\n");
  const before = git(f.target, "status", "--porcelain");
  const result = await isolated({ workflow: "fixture", repoRoot: f.root });
  assert.deepEqual({ works: result.works, repositories: result.repositories, decision: result.decision, githubWrites: result.githubWrites,
    snapshot: result.snapshot, sse: result.sse, tempCleaned: result.tempCleaned, targetRepoCleanUnchanged: result.targetRepoCleanUnchanged },
  { works: 2, repositories: ["sandbox/other-onboarding", "sandbox/field-lab"], decision: "approve", githubWrites: 1, snapshot: 200, sse: 200,
    tempCleaned: true, targetRepoCleanUnchanged: true });
  assert.equal(git(f.target, "status", "--porcelain"), before);
});

test("isolated CLI validates --model and --timeout and takes the live lock only for a real model", { timeout: 15_000 }, async context => {
  const f = onboardingFixture(context);
  let seen: { workflowPath: string; model?: string; timeoutSeconds?: number } | undefined;
  const run = async (options: { workflowPath: string; model?: string; timeoutSeconds?: number }) => { seen = options; return { works: 0 }; };
  for (const args of [["--model", "gpt-4"], ["--model", "magpie/"], ["--timeout", "0"], ["--timeout", "3601"], ["--timeout", "x"]]) {
    const result = await main(["isolated", "--workflow", "fixture", "--repo-root", f.root, ...args], { run });
    assert.equal(result.code, 1, args.join(" "));
    assert.equal(JSON.parse(result.output).ok, false);
  }
  assert.equal(seen, undefined, "an invalid option never reaches the onboarding runner");
  const offline = await main(["isolated", "--workflow", "fixture", "--repo-root", f.root], { run });
  assert.equal(offline.code, 0, offline.output);
  assert.deepEqual(seen, { workflowPath: realpathSync(f.workflowPath) });
  const live = await main(["isolated", "--workflow", "fixture", "--repo-root", f.root, "--model", "magpie/group/workhorse", "--timeout", "60"], { run });
  assert.equal(live.code, 0, live.output);
  assert.deepEqual(seen, { workflowPath: realpathSync(f.workflowPath), model: "magpie/group/workhorse", timeoutSeconds: 60 });
  assert.equal(existsSync(join(tmpdir(), ".e2e-live.lock")), false, "the live lock is released after the run");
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
  f.save({ routing: { ...f.config.routing, issue: { ...f.config.routing.issue, ready: "EXEC" } } });
  await assert.rejects(preflight(opts), /routing/);
  f.save({ baseBranch: "release.lock/dev" });
  await assert.rejects(preflight(opts), /baseBranch/);
  f.save({ baseBranch: "nope" });
  await assert.rejects(preflight(opts), /missing local origin baseline/);
});




function inventoryFixture(terminals: readonly unknown[], hidden_finished = 0) {
  return parseLocalHerdrInventory(JSON.stringify({ terminals, hidden_finished }));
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

test("observe reconciles the expected event chain and fails closed on every unmet expectation", { timeout: 15_000 }, async context => {
  const issueUrl = "https://github.com/fixture/repo/issues/7";
  const row = { transactionId: "tx-chain", objectKind: "discord_request", ref: "chain", updatedAt: recent,
    repository: "fixture/repo", approvalCount: 1, status: "completed", phase: "completed", version: 5 };
  const evidence = () => ({ transaction: { ...row, shortId: "chain", envelope: { action: "ISSUE_CREATE", object: source } },
    latestWorkerSummary: null, latestDiscordUrl: discord(11), presentationReceiptCount: 1, latestPresentationStatus: "completed",
    runnerExits: [], runnerAbnormalExitCount: 0, nextCursor: null, items: [
      { kind: "approval", content: { approvalId: "approval-1", scope: "issue-create", receipt: { decision: "approve" },
        invalidated: null, consumedAt: null } },
      { kind: "approvalAudit", content: { approvalId: "approval-1", outcome: "accepted", reply: { decision: "approve" },
        createdAt: recent } },
      { kind: "callback", content: { receipt: { status: "completed", summary: "Created the GitHub issue: " + issueUrl } } },
    ] });
  let detail: object = evidence();
  let available = true;
  const baseUrl = await loopback(context, (req, res) => {
    if (req.url === "/v1/view/snapshot") return json(res, { dialogueBuckets: [], transactions: [row] });
    if (req.url === "/v1/view/transactions/chain/evidence" && available) return json(res, detail);
    res.writeHead(404).end();
  });
  // No expectations keep the previous report shape and exit code.
  const plainCli = await main(["observe", "--base-url", baseUrl, "--since", recent]);
  assert.equal(plainCli.code, 0, plainCli.output);
  assert.deepEqual(JSON.parse(plainCli.output).reconciliation, { checked: 0, passed: true, failures: [] });

  const full = await observe({ since: recent, baseUrl, expectAction: ["ISSUE_CREATE"], expectMinTx: 1,
    expectSourceMessage: discord(11), expectApproval: ["issue-create:approved", "issue-create"], expectCreatedIssue: true,
    expectPresentation: true, expectNoDrift: true, expectNoRunnerCrash: true });
  assert.deepEqual(full.reconciliation, { checked: 9, passed: true, failures: [] });
  assert.deepEqual(full.discordRequests[0].runnerExits, []);
  assert.equal(full.discordRequests[0].presentationReceiptCount, 1);
  assert.equal(full.discordRequests[0].latestPresentationStatus, "completed");
  const completeCli = await main(["observe", "--base-url", baseUrl, "--since", recent, "--expect-action", "issue_create",
    "--expect-min-tx", "1", "--expect-source-message", discord(11), "--expect-approval", "issue-create:approved,issue-create",
    "--expect-created-issue", "--expect-presentation", "--expect-no-drift", "--expect-no-runner-crash"]);
  assert.equal(completeCli.code, 0, completeCli.output);
  const completePayload = JSON.parse(completeCli.output);
  assert.equal(completePayload.ok, true);
  assert.deepEqual(completePayload.reconciliation, { checked: 9, passed: true, failures: [] });
  assert.match(observeMarkdown(full), /Reconciliation: passed \(9 checks\)/);

  const missing = await observe({ since: recent, baseUrl, expectAction: ["CONSULT", "EXEC"], expectMinTx: 3,
    expectSourceMessage: discord(12), expectApproval: ["work:approved"] });
  assert.deepEqual(missing.reconciliation.failures.map((failure: { check: string; note: string }) => [failure.check, failure.note]), [
    ["expectAction", "no matched transaction ran CONSULT in the window."],
    ["expectAction", "no matched transaction ran EXEC in the window."],
    ["expectMinTx", "matched 0 transaction(s) for the expected source message but expected at least 3."],
    ["expectSourceMessage", "no matched transaction used the expected source message."],
    ["expectApproval", "no matched transaction recorded approval work:approved."],
  ]);
  assert.equal(missing.reconciliation.checked, 5);
  const missingCli = await main(["observe", "--base-url", baseUrl, "--since", recent, "--expect-min-tx", "2"]);
  assert.equal(missingCli.code, 1);
  const missingPayload = JSON.parse(missingCli.output);
  assert.equal(missingPayload.ok, false);
  assert.deepEqual(missingPayload.reconciliation.failures.map((failure: { check: string }) => failure.check), ["expectMinTx"]);

  detail = { ...evidence(), latestDiscordUrl: null, presentationReceiptCount: 0, latestPresentationStatus: null,
    items: [{ kind: "approval", content: { approvalId: "approval-1", scope: "issue-create", receipt: { decision: "approve" },
      invalidated: null, consumedAt: null } }] };
  const bare = await main(["observe", "--base-url", baseUrl, "--expect-created-issue", "--expect-presentation"]);
  assert.equal(bare.code, 1);
  assert.deepEqual(JSON.parse(bare.output).reconciliation.failures.map((failure: { check: string }) => failure.check),
    ["expectCreatedIssue", "expectPresentation"]);
  assert.match(observeMarkdown(JSON.parse(bare.output)), /### Reconciliation failures/);
  // A completed presentation receipt satisfies the check even when no message URL is projected.
  detail = { ...evidence(), latestDiscordUrl: null, latestPresentationStatus: "completed" };
  assert.equal((await observe({ since: recent, baseUrl, expectPresentation: true })).reconciliation.passed, true);

  detail = { ...evidence(), latestDiscordUrl: discord(12) };
  const drifted = await main(["observe", "--base-url", baseUrl, "--since", recent, "--strict"]);
  assert.equal(drifted.code, 1);
  const driftedPayload = JSON.parse(drifted.output);
  assert.deepEqual(driftedPayload.reconciliation.failures.map((failure: { check: string }) => failure.check),
    ["expectNoDrift"]);
  assert.equal(driftedPayload.reconciliation.checked, 3);

  detail = { ...evidence(), runnerExits: [{ exitCode: 66, generation: 1, version: 3, consecutiveCrashes: 2, recordedAt: Date.parse(recent) }] };
  const crashed = await observe({ since: recent, baseUrl, expectNoRunnerCrash: true });
  assert.deepEqual(crashed.discordRequests[0].runnerExits,
    [{ exitCode: 66, generation: 1, version: 3, consecutiveCrashes: 2, recordedAt: Date.parse(recent) }]);
  assert.deepEqual(crashed.reconciliation, { checked: 1, passed: false,
    failures: [{ check: "expectNoRunnerCrash", note: "abnormal runner exits were recorded for chain (1 abnormal exit(s), latest exit 66)." }] });
  const crashedCli = await main(["observe", "--base-url", baseUrl, "--expect-no-runner-crash"]);
  assert.equal(crashedCli.code, 1);
  assert.deepEqual(JSON.parse(crashedCli.output).reconciliation.failures.map((failure: { check: string }) => failure.check),
    ["expectNoRunnerCrash"]);

  // An older console that serves evidence without the crash projection cannot prove the absence of crashes.
  detail = { ...evidence(), runnerExits: undefined };
  const oldPayloadCli = await main(["observe", "--base-url", baseUrl, "--strict"]);
  assert.equal(oldPayloadCli.code, 1);
  const oldPayload = JSON.parse(oldPayloadCli.output);
  assert.deepEqual(oldPayload.reconciliation.failures.map((failure: { check: string }) => failure.check), ["expectNoRunnerCrash"]);
  assert.match(oldPayload.reconciliation.failures[0].note, /crash evidence is unavailable for chain\./);
  assert.equal(oldPayload.discordRequests[0].runnerExits, null);
  assert.equal((await main(["observe", "--base-url", baseUrl, "--expect-no-runner-crash"])).code, 1);

  // A capped display window without the authoritative aggregate cannot prove the absence of crashes.
  detail = { ...evidence(), runnerExits: Array.from({ length: 20 }, (_, index) => ({ exitCode: 0, generation: 1,
    version: index, consecutiveCrashes: 1, recordedAt: Date.parse(recent) + index })), runnerAbnormalExitCount: undefined };
  const uncounted = await main(["observe", "--base-url", baseUrl, "--expect-no-runner-crash"]);
  assert.equal(uncounted.code, 1, uncounted.output);
  assert.match(JSON.parse(uncounted.output).reconciliation.failures[0].note,
    /authoritative crash count is unavailable for chain/);
  assert.equal((await main(["observe", "--base-url", baseUrl, "--strict"])).code, 1);

  available = false;
  const unavailableGate = await main(["observe", "--base-url", baseUrl, "--expect-no-runner-crash"]);
  assert.equal(unavailableGate.code, 1);
  assert.match(JSON.parse(unavailableGate.output).reconciliation.failures[0].note, /crash evidence is unavailable for tx-chain\./);
  const strictCli = await main(["observe", "--base-url", baseUrl, "--strict"]);
  assert.equal(strictCli.code, 1);
  const strictPayload = JSON.parse(strictCli.output);
  assert.deepEqual(strictPayload.reconciliation.failures.map((failure: { check: string }) => failure.check),
    ["expectNoRunnerCrash", "strict"]);
  assert.match(strictPayload.reconciliation.failures[1].note, /unavailable_pre_rollout/);
  assert.equal((await observe({ baseUrl })).evidenceEndpointStatus, "unavailable_pre_rollout");
  for (const args of [["--expect-action", ","], ["--expect-approval", " "], ["--expect-action", " , "],
    ["--expect-action", "CONSULT", "--expect-action", ","], ["--expect-approval", "work", "--expect-approval", " "]]) {
    const result = await main(["observe", "--base-url", baseUrl, ...args]);
    assert.equal(result.code, 1, result.output);
    assert.match(JSON.parse(result.output).error, /requires a non-empty value/);
  }
  await assert.rejects(observe({ baseUrl, expectAction: [] }), /--expect-action requires a non-empty value/);
  await assert.rejects(observe({ baseUrl, expectApproval: ["work,"] }), /--expect-approval requires a non-empty value/);
  await assert.rejects(observe({ baseUrl, expectMinTx: "many" }), /non-negative integer/);
  await assert.rejects(observe({ baseUrl, expectSourceMessage: "https://example.test/message" }), /Discord message URL/);
  await assert.rejects(observe({ baseUrl, expectApproval: ["issue create"] }), /SCOPE/);
});

test("observe derives approval state from the approval record rather than the audit disposition", { timeout: 15_000 }, async context => {
  const row = { transactionId: "tx-approval", objectKind: "discord_request", ref: "approval", updatedAt: recent,
    shortId: "approval", status: "completed" };
  const approval = (approvalId: string, content: object) => ({ kind: "approval",
    content: { approvalId, scope: "work", invalidated: null, consumedAt: null, ...content } });
  const audit = (approvalId: string, outcome: string, reply?: object) => ({ kind: "approvalAudit",
    content: { approvalId, outcome, ...(reply ? { reply } : {}), createdAt: recent } });
  let items: object[] = [];
  const baseUrl = await loopback(context, (req, res) => {
    if (req.url === "/v1/view/snapshot") return json(res, { dialogueBuckets: [], transactions: [row] });
    if (req.url === "/v1/view/transactions/approval/evidence") return json(res, { transaction: { ...row,
      envelope: { action: "EXEC", object: source } }, latestWorkerSummary: null, runnerExits: [], runnerAbnormalExitCount: 0,
      nextCursor: null, items });
    res.writeHead(404).end();
  });
  const failures = async (expectApproval: string[]) =>
    (await observe({ since: recent, baseUrl, expectApproval })).reconciliation.failures.map((failure: { check: string }) => failure.check);

  // durable_store records audit outcome "accepted" for the first valid reply, including a reject decision.
  items = [approval("a1", { receipt: { decision: "reject" } }), audit("a1", "accepted", { decision: "reject" })];
  assert.deepEqual(await failures(["work:rejected"]), []);
  assert.deepEqual(await failures(["work:approved"]), ["expectApproval"]);
  assert.deepEqual(await failures(["work:pending"]), ["expectApproval"]);

  // A pending approval carries no receipt, no status, and no consumed timestamp.
  items = [approval("a2", { receipt: null }), audit("a2", "accepted")];
  assert.deepEqual(await failures(["work:pending"]), []);
  assert.deepEqual(await failures(["work:approved"]), ["expectApproval"]);
  assert.deepEqual(await failures(["work:rejected"]), ["expectApproval"]);

  items = [approval("a3", { receipt: null, invalidated: "transaction_changed" })];
  assert.deepEqual(await failures(["work:invalidated"]), []);
  assert.deepEqual(await failures(["work:pending"]), ["expectApproval"]);

  // A receipt without a decision falls back to the audited reply decision, never to the audit outcome.
  items = [approval("a4", { receipt: { status: "recorded" } }), audit("a4", "accepted", { decision: "approve" })];
  assert.deepEqual(await failures(["work:approved"]), []);

  // A multiple-choice reply matches both the decision token and the selected choice ID.
  items = [approval("a5", { receipt: { decision: "choice", choice: "use-a" } }),
    audit("a5", "accepted", { decision: "choice", choice: "use-a" })];
  assert.deepEqual(await failures(["work:use-a"]), []);
  assert.deepEqual(await failures(["work:choice"]), []);
  assert.deepEqual(await failures(["work:approved"]), ["expectApproval"]);
  items = [approval("a6", { receipt: { status: "recorded" } }),
    audit("a6", "accepted", { decision: "choice", choice: "use-b" })];
  assert.deepEqual(await failures(["work:use-b"]), []);
  const cli = await main(["observe", "--base-url", baseUrl, "--since", recent, "--expect-approval", "work:rejected"]);
  assert.equal(cli.code, 1);
  assert.deepEqual(JSON.parse(cli.output).reconciliation.failures.map((failure: { check: string }) => failure.check),
    ["expectApproval"]);
});

test("global strict keeps stalled slot holders outside the Discord request window", { timeout: 15_000 }, async context => {
  const row = { transactionId: "tx-live", objectKind: "discord_request", ref: "live", updatedAt: recent, shortId: "live" };
  const evidence = { transaction: { ...row, envelope: { action: "EXEC", object: source } }, latestWorkerSummary: null,
    runnerExits: [], runnerAbnormalExitCount: 0, latestDiscordUrl: discord(11), presentationReceiptCount: 1,
    latestPresentationStatus: "completed", nextCursor: null, items: [] };
  const slots = { used: 1, limit: 4, holders: [{ transactionId: "issue-slot-holder", objectKind: "issue",
    stalledSince: 1, stallReason: "runner_unclosed_turn" }] };
  const baseUrl = await loopback(context, (req, res) => {
    if (req.url === "/v1/view/snapshot") return json(res, { dialogueBuckets: [], transactions: [row], slots });
    if (req.url === "/v1/view/transactions/live/evidence") return json(res, evidence);
    res.writeHead(404).end();
  });
  const strict = await main(["observe", "--base-url", baseUrl, "--since", recent, "--strict"]);
  assert.equal(strict.code, 1, strict.output);
  const payload = JSON.parse(strict.output);
  assert.deepEqual(payload.reconciliation.failures.map((failure: { check: string }) => failure.check), ["strict"]);
  assert.match(payload.reconciliation.failures[0].note, /stalledSlotHolder/);
  assert.deepEqual([payload.slots.used, payload.slots.limit, payload.slots.allSlotsStalled], [1, 4, false]);
  // Scoping the warning filter still applies when a source chain is requested.
  const scoped = await main(["observe", "--base-url", baseUrl, "--since", recent, "--expect-source-message",
    source.sourceMessageUrl, "--strict"]);
  assert.equal(scoped.code, 0, scoped.output);
});


function writeRelease(root: string, digit: string, builtAt: string) {
  const sha = digit.repeat(40);
  const shortSha = sha.slice(0, 12);
  const releaseId = shortSha + "-" + builtAt.replace(/[-:.]/g, "");
  const directory = join(root, "releases", releaseId);
  mkdirSync(directory, { recursive: true });
  const metadata = { releaseId, sha, shortSha, builtAt, sourceRef: "origin/main", lockfileSha256: "c".repeat(64) };
  writeFileSync(join(directory, "release.json"), JSON.stringify({ version: 1, ...metadata }));
  return metadata;
}

function activateRelease(root: string, releaseId: string) {
  const link = join(root, "next");
  symlinkSync("releases/" + releaseId, link);
  renameSync(link, join(root, "current"));
}

test("health probes snapshot and promptly disconnects SSE, emitting only safe status and log metrics", { timeout: 15_000 }, async context => {
  const root = temporary(context);
  const deployRoot = join(root, "dist");
  const published = writeRelease(deployRoot, "8", "2026-11-01T00:00:00.000Z");
  activateRelease(deployRoot, published.releaseId);
  const repoRoot = join(root, "repo");
  mkdirSync(repoRoot);
  git(repoRoot, "init", "-b", "feature");
  git(repoRoot, "commit", "--allow-empty", "-m", "fixture");
  writeFileSync(join(repoRoot, "dirty"), "uncommitted");
  let runtime: object | undefined = { mode: "dist", ...published, pid: 345 };
  let sseClosed: () => void;
  let slots: object | undefined;
  const aborted = new Promise<void>(resolve => { sseClosed = resolve; });
  const baseUrl = await loopback(context, (req, res) => {
    if (req.url === "/v1/view/snapshot") return json(res, { cursor: { persisted: 15, acknowledged: 12 }, dialogueBuckets: [{}],
      transactionCounts: { total: 4, running: 2, secret: credential }, inboxCounts: { total: 8 }, streamCursor: 987, transactions: [], slots, runtime });
    assert.equal(req.url, "/v1/view/events");
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write("event: hello\ndata: {}\n\n");
    res.once("close", sseClosed);
  });
  const exec = async (file: string, args: string[]) => {
    assert.equal(file, "/bin/launchctl");
    assert.deepEqual(args, ["list"]);
    return { code: 0, stdout: 'PID\tStatus\tLabel\n987\t0\tcom.example.other\n345\t0\t' + serviceLabel + '\n' };
  };
  const readLog = async (path: string) => {
    assert.ok(["/tmp/stdout.log", "/tmp/stderr.log"].includes(path));
    return { complete: true, text: path.endsWith("stdout.log") ? 'discord-project-bot ready ' + credential : 'Error: ' + localPath + '\nWARNING\nFATAL: ' + token };
  };
  const options = { baseUrl, label: serviceLabel, repoRoot, deployRoot, exec, readLog, stdoutLog: "/tmp/stdout.log", stderrLog: "/tmp/stderr.log" };
  const result = await health(options);
  await aborted;
  assert.deepEqual(result, { healthy: true, slots: null, slotWarnings: [], deploy: { valid: true, ...published }, runtime, runtimeMatchesDeploy: true, launchAgent: { state: "running", pid: 345, lastExitCode: 0 },
    logs: { logReadable: { stdout: true, stderr: true }, measurementWindow: { mode: "retained_tail", maxBytesPerLog: 262144, complete: true },
      readySeen: true, stderrErrorCount: 2 }, snapshot: { status: 200, ok: true, transactionCounts: { total: 4, running: 2 }, inboxCounts: { total: 8 },
      dialogueBucketsCount: 1, cursor: { persisted: 15, acknowledged: 12, lag: 3 }, streamCursor: 987 },
    sse: { status: 200, contentType: "text/event-stream", ok: true } });
  assert.equal(git(repoRoot, "branch", "--show-current"), "feature");
  assert.equal(git(repoRoot, "status", "--porcelain"), "?? dirty");
  for (const drift of [{ sha: "1".repeat(40) }, { releaseId: "888888888888-other" }]) {
    runtime = { mode: "dist", ...published, pid: 345, ...drift };
    const result = await health(options);
    assert.equal(result.healthy, false);
    assert.equal(result.runtimeMatchesDeploy, false);
  }
  runtime = undefined;
  const legacy = await health(options);
  assert.deepEqual(legacy.runtime, { mode: "unavailable_pre_rollout", releaseId: null, sha: null, pid: null });
  assert.equal(legacy.healthy, false);
  runtime = { mode: "dist", ...published, pid: 345 };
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

test("health accepts v2 snapshots without dialogueBuckets and ignores non-zero prior exit status", { timeout: 15_000 }, async context => {
  const root = temporary(context);
  const deployRoot = join(root, "dist");
  const published = writeRelease(deployRoot, "8", "2026-11-01T00:00:00.000Z");
  activateRelease(deployRoot, published.releaseId);
  const repoRoot = join(root, "repo");
  mkdirSync(repoRoot);
  git(repoRoot, "init", "-b", "feature");
  git(repoRoot, "commit", "--allow-empty", "-m", "fixture");
  const runtime = { mode: "dist", ...published, pid: 345 };
  // launchctl list keeps the PREVIOUS crashed run's exit status while the replacement PID runs.
  let launchctlStatus = 1;
  let snapshot: object = { cursor: { persisted: 15, acknowledged: 12 }, v2: v2Fixture(), slots: slotsFixture(),
    transactionCounts: { total: 4 }, inboxCounts: { total: 8 }, streamCursor: 987, transactions: [], runtime };
  const baseUrl = await loopback(context, (req, res) => {
    if (req.url === "/v1/view/snapshot") return json(res, snapshot);
    assert.equal(req.url, "/v1/view/events");
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write("event: hello\ndata: {}\n\n");
  });
  const exec = async (file: string, args: string[]) => {
    assert.equal(file, "/bin/launchctl");
    assert.deepEqual(args, ["list"]);
    return { code: 0, stdout: `345\t${launchctlStatus}\t${serviceLabel}\n` };
  };
  const readLog = async (path: string) => {
    assert.ok(["/tmp/stdout.log", "/tmp/stderr.log"].includes(path));
    return { complete: true, text: path.endsWith("stdout.log") ? "discord-project-bot ready" : "" };
  };
  const options = { baseUrl, label: serviceLabel, repoRoot, deployRoot, exec, readLog, stdoutLog: "/tmp/stdout.log", stderrLog: "/tmp/stderr.log" };

  // Pure v2 snapshot (no dialogueBuckets key) with a non-zero prior exit status while running.
  const result = await health(options);
  assert.equal(result.healthy, true);
  assert.equal(result.snapshot.ok, true);
  assert.deepEqual(result.launchAgent, { state: "running", pid: 345, lastExitCode: 1 });

  // Rollback compatibility: a legacy snapshot with dialogueBuckets is still accepted.
  snapshot = { cursor: { persisted: 15, acknowledged: 12 }, dialogueBuckets: [{}],
    transactionCounts: { total: 4 }, inboxCounts: { total: 8 }, streamCursor: 987, transactions: [], runtime };
  assert.equal((await health(options)).snapshot.ok, true);

  // Neither v2 arrays nor dialogueBuckets present: snapshot and health must both fail.
  snapshot = { cursor: { persisted: 15, acknowledged: 12 }, transactionCounts: { total: 4 }, inboxCounts: { total: 8 },
    streamCursor: 987, transactions: [], runtime };
  const missingBoth = await health(options);
  assert.equal(missingBoth.snapshot.ok, false);
  assert.equal(missingBoth.healthy, false);

  // Invalid v2 payload (missing effects array) still fails without dialogueBuckets.
  snapshot = { cursor: { persisted: 15, acknowledged: 12 }, v2: { works: [], gates: [] },
    transactionCounts: { total: 4 }, inboxCounts: { total: 8 }, streamCursor: 987, transactions: [], runtime };
  assert.equal((await health(options)).snapshot.ok, false);

  // A present v2 object must be complete, even if a legacy array is also present.
  for (const mutation of [
    (snap: any) => { delete snap.v2.counts; },
    (snap: any) => { delete snap.v2.counts.effects; },
    (snap: any) => { delete snap.v2.effects; },
    (snap: any) => { delete snap.slots; },
    (snap: any) => { delete snap.v2.effects; snap.dialogueBuckets = []; },
    (snap: any) => { snap.v2 = null; snap.dialogueBuckets = []; },
    (snap: any) => { snap.v2.counts.active = "0"; },
  ]) {
    const malformed = { cursor: { persisted: 15, acknowledged: 12 }, v2: v2Fixture(), slots: slotsFixture(),
      transactionCounts: { total: 4 }, inboxCounts: { total: 8 }, streamCursor: 987, transactions: [], runtime };
    mutation(malformed);
    snapshot = malformed;
    const rejected = await health(options);
    assert.equal(rejected.snapshot.ok, false);
    assert.equal(rejected.healthy, false);
  }

  // stopped agent with a non-zero status stays unhealthy.
  launchctlStatus = 1;
  snapshot = { cursor: { persisted: 15, acknowledged: 12 }, v2: v2Fixture(), slots: slotsFixture(),
    transactionCounts: { total: 4 }, inboxCounts: { total: 8 }, streamCursor: 987, transactions: [], runtime };
  const stoppedExec = async (file: string, args: string[]) => ({ code: 0, stdout: `-\t1\t${serviceLabel}\n` });
  const stopped = await health({ ...options, exec: stoppedExec });
  assert.deepEqual(stopped.launchAgent, { state: "stopped", pid: null, lastExitCode: 1 });
  assert.equal(stopped.healthy, false);
  assert.equal(stopped.snapshot.ok, true);
});

test("health, audit and observe accept the real Web Console v2 snapshot and SSE", { timeout: 15_000 }, async context => {
  const root = temporary(context);
  const deployRoot = join(root, "dist");
  const published = writeRelease(deployRoot, "8", "2026-11-01T00:00:00.000Z");
  activateRelease(deployRoot, published.releaseId);
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const runtime = readRuntimeRelease(new URL(`file://${join(deployRoot, "current", "release.json")}`));
  assert.equal(runtime.mode, "dist");
  const statePath = join(stateDir, "discord-ask.sqlite3");
  const events = new EventStore(join(stateDir, "events.sqlite3"), "cli-contract");
  context.after(() => events.close());
  const store = new DurableStore(events);
  store.registerWorkIndex({ workId: "contract-work", repository: "fixture/repo", target: "issue#1", anchorTaskId: "1",
    childConversationId: "2", discordScopeId: "channel:3", disposition: "handed_off" });
  const server = await startWebConsole({ host: "127.0.0.1", port: 0, stateDir, statePath,
    runtime: { ...runtime, pid: 345 }, requireViewerAuth: false, pollIntervalMs: 60_000 });
  context.after(server.close);
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const result = await health({ baseUrl, deployRoot, label: serviceLabel,
    exec: async () => ({ code: 0, stdout: `345\t1\t${serviceLabel}\n` }),
    readLog: async (path: string) => ({ complete: true, text: path.endsWith("stdout.log") ? "discord-project-bot ready" : "" }),
    stdoutLog: "/tmp/stdout.log", stderrLog: "/tmp/stderr.log" });
  assert.equal(result.healthy, true);
  assert.equal(result.snapshot.ok, true);
  assert.equal(result.runtimeMatchesDeploy, true);
  assert.equal(result.sse.ok, true);
  assert.equal(result.launchAgent.lastExitCode, 1);
  const report = await audit({ baseUrl, exec: async () => ({ code: 0, stdout: '{"terminals":[]}' }) });
  assert.equal(report.hcAvailable, true);
  assert.deepEqual(report.durableTerminals, []);
  const observation = await observe({ baseUrl, strict: true });
  assert.equal(observation.reconciliation.passed, true);
  assert.deepEqual(observation.discordRequests, []);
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

const buildTime = "2026-12-09T10:20:30.000Z";

function rolloutFixture(context: TestContext, { npmFailure = false, invalidScript = false, badReplacement = false, stopped = false, runtimePid = 0 } = {}) {
  const root = realpathSync(temporary(context));
  const deployRoot = join(root, "dist");
  const repoRoot = join(root, "source");
  mkdirSync(repoRoot);
  git(repoRoot, "init", "-b", "main");
  const files = {
    "package.json": JSON.stringify({ name: "dist-fixture", version: "1.0.0", type: "module",
      scripts: { typecheck: `node -e "require.resolve('dist-dev/package.json')"` },
      dependencies: { "dist-dep": "file:./fixture-dep" }, devDependencies: { "dist-dev": "file:./fixture-dev" } }),
    "fixture-dep/package.json": JSON.stringify({ name: "dist-dep", version: "1.0.0" }),
    "fixture-dev/package.json": JSON.stringify({ name: "dist-dev", version: "1.0.0" }),
    "discord_bot.ts": invalidScript ? "const broken = ;\n" : "export const version: number = 1;\n",
    "durable_runner_child.ts": "export {};\n",
    "config/control-plane.json": "{}",
    "config/schema/instance.schema.json": "{}",
    "prompts/example.md": "Fixture prompt.",
    "web/index.ts": "export {};\n",
  };
  for (const [name, content] of Object.entries(files)) {
    const file = join(repoRoot, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  execFileSync("npm", ["install", "--package-lock-only", "--offline", "--ignore-scripts"], { cwd: repoRoot, stdio: "pipe" });
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-m", "dist release fixture");
  git(repoRoot, "tag", "fixture-release");
  git(repoRoot, "remote", "add", "origin", repoRoot);
  const sha = git(repoRoot, "rev-parse", "HEAD");
  const lockfileSha256 = createHash("sha256").update(readFileSync(join(repoRoot, "package-lock.json"))).digest("hex");
  git(repoRoot, "switch", "-c", "feature");
  writeFileSync(join(repoRoot, "discord_bot.ts"), "dirty, invalid dev copy");
  const previous = writeRelease(deployRoot, "a", "2026-10-01T00:00:00.000Z");
  const newest = writeRelease(deployRoot, "b", "2026-11-01T00:00:00.000Z");
  const oldest = writeRelease(deployRoot, "c", "2026-09-01T00:00:00.000Z");
  activateRelease(deployRoot, previous.releaseId);
  const calls: { file: string; args: string[]; cwd?: string; timeout?: number }[] = [];
  const started: string[] = [];
  const current = () => JSON.parse(readFileSync(join(deployRoot, "current", "release.json"), "utf8"));
  let failInstall = npmFailure;
  let observedRuntime = { mode: "dist", ...previous };
  const launchd = createFakeLaunchd(root, { pid: stopped ? 0 : 1001, lastExitCode: stopped ? 1 : 0,
    onStart: () => {
      const release = current();
      started.push(release.releaseId);
      observedRuntime = badReplacement && started.length === 1 ? { mode: "dist", ...previous } : { mode: "dist", ...release };
    } });
  const exec = async (file: string, args: string[], opts: { cwd?: string; timeout?: number } = {}) => {
    calls.push({ file, args, ...opts });
    if (file === "/bin/launchctl") return launchd.exec(file, args);
    assert.ok(["git", "tar", "npm", process.execPath].includes(file));
    if (file === "npm" && failInstall) {
      failInstall = false;
      return { code: 2, stdout: "" };
    }
    const result = spawnSync(file, args, { ...opts, encoding: "utf8", env: { ...process.env, npm_config_offline: "true" } });
    return { code: result.status ?? -1, stdout: result.stdout };
  };
  const fetcher = async (url: URL) => url.pathname.endsWith("/events") ? new Response(null, {
    headers: { "content-type": "text/event-stream" },
  }) : Response.json({ runtime: { ...observedRuntime, pid: runtimePid || launchd.pid }, cursor: { persisted: 2, acknowledged: 1 },
    dialogueBuckets: [], transactionCounts: { total: 0 }, inboxCounts: { total: 0 }, streamCursor: 3 });
  return { calls, started, sha, lockfileSha256, current, deployRoot, repoRoot, previous, newest, oldest, launchd,
    options: { deployRoot, repoRoot, exec, label: serviceLabel, fetcher, alive: launchd.alive,
      stdoutLog: launchd.stdoutLog, stderrLog: launchd.stderrLog, wait: async () => {}, now: () => Date.parse(buildTime) } };
}

test("allow-stopped preserves deploy guards and supports preview", async context => {
  const f = rolloutFixture(context, { stopped: true });
  await assert.rejects(rollout({ ...f.options, apply: true, expectedSha: f.sha }), /rollout requires a running LaunchAgent/);
  await assert.rejects(rollout({ ...f.options, rollback: true, allowStopped: true }), /--allow-stopped is for deploy/);
  await assert.rejects(rollout({ ...f.options, allowStopped: "true", expectedSha: f.sha }), /allowStopped must be a boolean/);
  const unloaded = async (file: string, args: string[], opts?: { cwd?: string; timeout?: number }) =>
    file === "/bin/launchctl" && args[0] === "list" ? { code: 0, stdout: "" } : f.options.exec(file, args, opts);
  await assert.rejects(rollout({ ...f.options, exec: unloaded, apply: true, allowStopped: true, expectedSha: f.sha }), /rollout requires a loaded LaunchAgent/);
  const preview = await main(["rollout", "--allow-stopped", "--expected-sha", f.sha], f.options);
  assert.equal(preview.code, 0);
  assert.equal(JSON.parse(preview.output).applied, false);
});

test("allow-stopped starts a stopped service and verifies the new release", async context => {
  const f = rolloutFixture(context, { stopped: true });
  const result = await rollout({ ...f.options, apply: true, allowStopped: true, expectedSha: f.sha });
  assert.equal(result.applied, true);
  assert.equal(result.previousPid, null);
  assert.equal(f.current().sha, f.sha);
  assert.equal(result.health.launchAgent.pid, 1002);
  assert.ok(f.calls.some(call => call.file === "/bin/launchctl" && call.args[0] === "kickstart"));
  assert.ok(!f.calls.some(call => call.file === "/bin/launchctl" && call.args[0] === "kill"));
});

for (const transient of ["alive", "exited", "exits during kill"] as const) {
  test(`allow-stopped handles transient PID ${transient}`, async context => {
    const f = rolloutFixture(context, { stopped: true });
    let lists = 0;
    let transientAlive = transient !== "exited";
    const actions: string[] = [];
    const exec = async (file: string, args: string[], opts?: { cwd?: string; timeout?: number }) => {
      if (file === "/bin/launchctl" && args[0] === "list" && ++lists === 2) return { code: 0, stdout: `4321\t0\t${serviceLabel}\n` };
      if (file === "/bin/launchctl" && args[0] === "kill") {
        actions.push("kill");
        transientAlive = false;
        return { code: transient === "exits during kill" ? 1 : 0, stdout: "" };
      }
      if (file === "/bin/launchctl" && args[0] === "kickstart") actions.push("kickstart");
      return f.options.exec(file, args, opts);
    };
    const result = await rollout({ ...f.options, exec, alive: (pid: number) => pid === 4321 ? transientAlive : f.options.alive(pid),
      apply: true, allowStopped: true, expectedSha: f.sha });
    assert.equal(result.applied, true);
    assert.equal(result.previousPid, 4321);
    assert.equal(f.current().sha, f.sha);
    assert.deepEqual(actions, ["kill", "kickstart"]);
  });
}

test("default rollout still rejects mid-preparation LaunchAgent changes", async context => {
  const f = rolloutFixture(context);
  let lists = 0;
  const exec = async (file: string, args: string[], opts?: { cwd?: string; timeout?: number }) => {
    if (file === "/bin/launchctl" && args[0] === "list" && ++lists === 2) return { code: 0, stdout: `9999\t0\t${serviceLabel}\n` };
    return f.options.exec(file, args, opts);
  };
  await assert.rejects(rollout({ ...f.options, exec, apply: true, expectedSha: f.sha }), /LaunchAgent changed during rollout preparation/);
  assert.equal(f.current().releaseId, f.previous.releaseId);
});

test("allow-stopped recovers when a transient crash-loop PID exits during preparation", async context => {
  const f = rolloutFixture(context, { stopped: true });
  let lists = 0;
  const exec = async (file: string, args: string[], opts?: { cwd?: string; timeout?: number }) => {
    if (file === "/bin/launchctl" && args[0] === "list" && ++lists === 1) return { code: 0, stdout: `4321\t0\t${serviceLabel}\n` };
    return f.options.exec(file, args, opts);
  };
  const result = await rollout({ ...f.options, exec, apply: true, allowStopped: true, expectedSha: f.sha });
  assert.equal(result.applied, true);
  assert.equal(result.previousPid, null);
  assert.equal(f.current().sha, f.sha);
});

test("allow-stopped forwards when a crash-loop PID exits during SIGTERM", async context => {
  const f = rolloutFixture(context, { stopped: true });
  let lists = 0;
  let transientAlive = true;
  const actions: string[] = [];
  const exec = async (file: string, args: string[], opts?: { cwd?: string; timeout?: number }) => {
    if (file === "/bin/launchctl" && args[0] === "list" && ++lists <= 2) return { code: 0, stdout: `4321\t0\t${serviceLabel}\n` };
    if (file === "/bin/launchctl" && args[0] === "kill") {
      actions.push("kill");
      transientAlive = false;
      return { code: 1, stdout: "" };
    }
    if (file === "/bin/launchctl" && args[0] === "kickstart") actions.push("kickstart");
    return f.options.exec(file, args, opts);
  };
  const result = await rollout({ ...f.options, exec, alive: (pid: number) => pid === 4321 ? transientAlive : f.options.alive(pid),
    apply: true, allowStopped: true, expectedSha: f.sha });
  assert.equal(result.applied, true);
  assert.equal(result.previousPid, 4321);
  assert.equal(f.current().sha, f.sha);
  assert.deepEqual(actions, ["kill", "kickstart"]);
});

test("allow-stopped discards pre-switch errors from the old crashing generation but keeps new-release errors", async context => {
  // pre-switch-error: the old process writes to stderr after the post-prepare marker and before kickstart.
  {
    const f = rolloutFixture(context, { stopped: true });
    let lists = 0;
    let poisoned = false;
    let absoluteReads = 0;
    const exec = async (file: string, args: string[], opts?: { cwd?: string; timeout?: number }) => {
      if (file === "/bin/launchctl" && args[0] === "list" && ++lists === 3) poisoned = true;
      return f.options.exec(file, args, opts);
    };
    const readLog = async (file: string, since?: { size: number; dev: number; ino: number }) => {
      if (since) return { complete: true, marker: { size: 100, dev: 1, ino: 2 }, text: file.endsWith("stdout.log") ? "discord-project-bot ready" : "" };
      absoluteReads++;
      const stderr = poisoned && absoluteReads <= 3 ? "Error: old crash\n" : "";
      return { complete: true, marker: { size: poisoned && absoluteReads <= 3 ? 17 : 0, dev: 1, ino: 2 },
        text: file.endsWith("stdout.log") ? "discord-project-bot ready" : stderr };
    };
    const result = await rollout({ ...f.options, exec, readLog, apply: true, allowStopped: true, expectedSha: f.sha });
    assert.equal(result.applied, true);
    assert.equal(f.current().sha, f.sha);
  }
  // post-start-error: the new release itself writes an error after kickstart, so the rollout must fail and roll back.
  {
    const f = rolloutFixture(context, { stopped: true });
    let stderrBuffer = "";
    let poisoned = false;
    const exec = async (file: string, args: string[], opts?: { cwd?: string; timeout?: number }) => {
      if (file === "/bin/launchctl" && args[0] === "kickstart" && !poisoned) {
        poisoned = true;
        stderrBuffer += "Error: new crash\n";
      }
      return f.options.exec(file, args, opts);
    };
    const readLog = async (file: string, since?: { size: number; dev: number; ino: number }) => {
      const start = since ? Math.min(since.size, stderrBuffer.length) : 0;
      return { complete: true, marker: { size: stderrBuffer.length, dev: 1, ino: 2 },
        text: file.endsWith("stdout.log") ? "discord-project-bot ready" : stderrBuffer.slice(start) };
    };
    await assert.rejects(rollout({ ...f.options, exec, readLog, apply: true, allowStopped: true, expectedSha: f.sha }),
      /replacement verification failed|did not become healthy/);
    assert.equal(f.current().releaseId, f.previous.releaseId);
  }
});

for (const scenario of ["pre-switch-error", "auto-old-error", "auto-start-error", "post-start-error"] as const) {
  test(`file-backed generation log boundary: ${scenario}`, async context => {
    const f = rolloutFixture(context, { stopped: true });
    const stdoutLog = join(f.deployRoot, "stdout.log");
    const stderrLog = join(f.deployRoot, "stderr.log");
    writeFileSync(stdoutLog, "");
    writeFileSync(stderrLog, "");
    let pid = 0;
    let nextPid = 2000;
    let markerReads = 0;
    let autoSpawned = false;
    let recycled = false;
    let oldError = false;
    const isForward = () => f.current().sha === f.sha;
    const start = (bad: boolean) => {
      pid = ++nextPid;
      if (bad) appendFileSync(stderrLog, "Error: new startup failure\n");
      appendFileSync(stdoutLog, "discord-project-bot ready\n");
    };
    const exec = async (file: string, args: string[], opts?: { cwd?: string; timeout?: number }) => {
      if (file !== "/bin/launchctl") return f.options.exec(file, args, opts);
      if (args[0] === "list") {
        if (scenario === "auto-old-error" && isForward() && !autoSpawned) {
          autoSpawned = true;
          start(false);
        }
        return { code: 0, stdout: `${pid || "-"}\t0\t${serviceLabel}\n` };
      }
      if (args[0] === "kill") {
        assert.ok(pid);
        recycled = true;
        pid = 0;
      } else {
        assert.equal(args[0], "kickstart");
        start(isForward() && (scenario === "auto-start-error" || scenario === "post-start-error"));
      }
      return { code: 0, stdout: "" };
    };
    // Real files, inode/size markers and byte-offset reads model logTail's measurement window.
    const readLog = async (file: string, since?: { size: number; dev: number; ino: number }) => {
      if (!since && file === stdoutLog) {
        markerReads++;
        if (markerReads === 2 && !oldError) {
          oldError = true;
          appendFileSync(stderrLog, "Error: old crash\n");
        }
        if (scenario === "auto-start-error" && markerReads === 3 && !autoSpawned && isForward()) {
          autoSpawned = true;
          start(true);
        }
      }
      const stat = statSync(file);
      const bytes = readFileSync(file);
      const continued = !since || since.dev === stat.dev && since.ino === stat.ino && since.size <= stat.size;
      return { text: bytes.subarray(since && continued ? since.size : 0).toString(),
        marker: { size: stat.size, dev: stat.dev, ino: stat.ino }, complete: continued };
    };
    const fetcher = async (url: URL) => url.pathname.endsWith("/events") ? new Response(null, {
      headers: { "content-type": "text/event-stream" },
    }) : Response.json({ runtime: { mode: "dist", ...f.current(), pid }, cursor: { persisted: 2, acknowledged: 1 },
      dialogueBuckets: [], transactionCounts: { total: 0 }, inboxCounts: { total: 0 }, streamCursor: 3 });
    const options = { ...f.options, exec, readLog, fetcher, stdoutLog, stderrLog, alive: (value: number) => value === pid,
      apply: true, allowStopped: true, expectedSha: f.sha };
    if (scenario === "auto-start-error" || scenario === "post-start-error") {
      await assert.rejects(rollout(options), /replacement LaunchAgent did not become healthy/);
      assert.equal(f.current().releaseId, f.previous.releaseId);
      if (scenario === "auto-start-error") assert.equal(recycled, true);
    } else {
      const result = await rollout(options);
      assert.equal(result.applied, true);
      assert.equal(result.health.logs.stderrErrorCount, 0);
      assert.equal(f.current().sha, f.sha);
      if (scenario === "auto-old-error") assert.equal(recycled, true);
    }
  });
}

test("allow-stopped fails closed when launchd continuously respawns before an idle log boundary", async context => {
  const f = rolloutFixture(context, { stopped: true });
  const stdoutLog = join(f.deployRoot, "stdout.log");
  const stderrLog = join(f.deployRoot, "stderr.log");
  writeFileSync(stdoutLog, "");
  writeFileSync(stderrLog, "");
  let pid = 0;
  let nextPid = 3000;
  let kills = 0;
  const exec = async (file: string, args: string[], opts?: { cwd?: string; timeout?: number }) => {
    if (file !== "/bin/launchctl") return f.options.exec(file, args, opts);
    if (args[0] === "list") {
      if (f.current().sha === f.sha && !pid) pid = ++nextPid;
      return { code: 0, stdout: `${pid || "-"}\t0\t${serviceLabel}\n` };
    }
    if (args[0] === "kill") {
      kills++;
      appendFileSync(stdoutLog, "discord-project-bot ready\n");
      pid = 0;
      return { code: 0, stdout: "" };
    }
    assert.equal(args[0], "kickstart");
    pid = ++nextPid;
    appendFileSync(stdoutLog, "discord-project-bot ready\n");
    return { code: 0, stdout: "" };
  };
  await assert.rejects(rollout({ ...f.options, exec, stdoutLog, stderrLog, readLog: undefined,
    alive: (value: number) => value === pid, apply: true, allowStopped: true, expectedSha: f.sha }),
    /LaunchAgent restarted before a clean log window could be captured/);
  assert.ok(kills >= 3);
  assert.equal(f.current().releaseId, f.previous.releaseId);
});

test("rollout --apply succeeds from stopped state to a pure v2 snapshot with retained non-zero launchctl status", async context => {
  const f = rolloutFixture(context, { stopped: true });
  const fetcher = async (url: URL) => url.pathname.endsWith("/events") ? new Response(null, {
    headers: { "content-type": "text/event-stream" },
  }) : Response.json({ runtime: { mode: "dist", ...f.current(), pid: f.launchd.pid }, cursor: { persisted: 2, acknowledged: 1 },
    v2: v2Fixture(), slots: slotsFixture(), transactionCounts: { total: 0 }, inboxCounts: { total: 0 }, streamCursor: 3 });
  const result = await rollout({ ...f.options, fetcher, apply: true, allowStopped: true, expectedSha: f.sha });
  assert.equal(result.applied, true);
  assert.equal(f.current().sha, f.sha);
  assert.equal(result.health.healthy, true);
  assert.equal(result.health.snapshot.ok, true);
  assert.equal(result.health.logs.stderrErrorCount, 0);
  assert.deepEqual(result.health.launchAgent, { state: "running", pid: 1002, lastExitCode: 1 });
});

test("pre-merge upgrade rehearsal upgrades both SQLite stores and verifies a recovered launchd generation over HTTP and SSE", { timeout: 2_000 }, async context => {
  const root = temporary(context);
  const deployRoot = join(root, "dist");
  const published = writeRelease(deployRoot, "8", "2026-11-01T00:00:00.000Z");
  activateRelease(deployRoot, published.releaseId);
  const runtime = readRuntimeRelease(new URL("file://" + join(deployRoot, "current", "release.json")));
  assert.equal(runtime.mode, "dist");
  const eventsPath = join(root, "events.sqlite3");
  populatePreV2Events(eventsPath);
  const statePath = join(root, "discord-ask.sqlite3");
  {
    using before = new DatabaseSync(statePath);
    before.exec(readFileSync(new URL("./fixtures/pre-v3-pi-durable.sql", import.meta.url), "utf8"));
    assert.equal(before.prepare("SELECT version FROM durable_schema").get()?.version, 2);
  }

  const agent = await openProjectAgent({ statePath, models: createModels(), prompts: loadProjectPrompts(), modelRefs: {
    ask: { provider: "faux", modelId: "unused" }, announce: { provider: "faux", modelId: "unused" }, digest: { provider: "faux", modelId: "unused" },
  } });
  try {
    const backupPath = statePath + ".pre-v3.bak";
    assert.equal(statSync(backupPath).mode & 0o777, 0o600);
    using backup = new DatabaseSync(backupPath, { readOnly: true });
    using upgraded = new DatabaseSync(statePath, { readOnly: true });
    assert.equal(backup.prepare("SELECT version FROM durable_schema").get()?.version, 2);
    assert.equal(upgraded.prepare("SELECT version FROM durable_schema").get()?.version, 3);
    assert.deepEqual(upgraded.prepare("PRAGMA foreign_key_check").all(), []);
    const events = new EventStore(eventsPath, "fixture");
    try {
      new DurableStore(events);
      assert.deepEqual(events.db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(events.db.prepare("SELECT name FROM sqlite_schema WHERE name = 'dialogue_turns'").get(), undefined);
      const launchd = createFakeLaunchd(root, { pid: 345, lastExitCode: 0, beforeKill: () => launchd.exit(1, true) });
      const { exec, stdoutLog, stderrLog } = launchd;
      const logMarkers = [stdoutLog, stderrLog].map(file => {
        const { dev, ino, size } = statSync(file);
        return { dev, ino, size };
      });
      const target = "gui/" + process.getuid!() + "/" + serviceLabel;
      assert.match((await exec("/bin/launchctl", ["list"])).stdout, /345\t0/);
      assert.equal((await exec("/bin/launchctl", ["kill", "SIGTERM", target])).code, 3);
      assert.equal(launchd.spawnScheduled, true);
      assert.match((await exec("/bin/launchctl", ["list"])).stdout, /-\t1/);
      assert.equal((await exec("/bin/launchctl", ["kickstart", target])).code, 0);
      assert.equal(launchd.spawnScheduled, false);
      assert.notEqual(launchd.pid, 345);
      const server = await startWebConsole({ host: "127.0.0.1", port: 0, stateDir: root, statePath, eventsPath,
        runtime: { ...runtime, pid: launchd.pid }, requireViewerAuth: false, pollIntervalMs: 60_000 });
      try {
        const baseUrl = "http://127.0.0.1:" + server.port;
        const status = await health({ baseUrl, deployRoot, label: serviceLabel, exec, stdoutLog, stderrLog,
          logSince: { stdout: logMarkers[0], stderr: logMarkers[1] } });
        assert.equal(status.healthy, true);
        assert.equal(status.snapshot.ok, true);
        assert.equal(status.snapshot.cursor.persisted, 7);
        assert.equal(status.runtimeMatchesDeploy, true);
        assert.equal(status.sse.ok, true);
        assert.deepEqual(status.launchAgent, { state: "running", pid: launchd.pid, lastExitCode: 1 });
        assert.equal(status.logs.measurementWindow.complete, true);
        assert.equal(status.logs.stderrErrorCount, 0);
        const report = await audit({ baseUrl, exec: async (file: string, args: string[]) => {
          assert.equal(file, "hc");
          assert.deepEqual(args, ["ls", "--all", "--json"]);
          return { code: 0, stdout: '{"terminals":[]}' };
        } });
        assert.equal(report.hcAvailable, true);
        assert.deepEqual(report.durableTerminals, []);
        assert.equal((await observe({ baseUrl, strict: true })).reconciliation.passed, true);
      } finally { await server.close(); }
    } finally { events.close(); }
  } finally { await agent.close(); }
});

test("rollback recovery tolerates the failing new PID exiting during SIGTERM", async context => {
  const f = rolloutFixture(context, { badReplacement: true });
  let kills = 0;
  let exited = false;
  const exec = async (file: string, args: string[], opts?: { cwd?: string; timeout?: number }) => {
    if (file === "/bin/launchctl" && args[0] === "kill") {
      const rollbackKill = ++kills === 2;
      if (rollbackKill) exited = true;
      const result = f.options.exec(file, args, opts);
      return rollbackKill ? { code: 1, stdout: "" } : result;
    }
    return f.options.exec(file, args, opts);
  };
  const alive = (pid: number) => exited && pid === 1002 ? false : f.options.alive(pid);
  await assert.rejects(rollout({ ...f.options, exec, alive, apply: true, sha: f.sha, expectedSha: f.sha }), (error: unknown) => {
    assert.deepEqual((error as { diagnostic: unknown }).diagnostic,
      { autoRolledBack: true, restoredRelease: f.previous.releaseId, rollbackHealthy: true });
    return true;
  });
  assert.equal(f.current().releaseId, f.previous.releaseId);
  assert.deepEqual(f.started, [f.sha.slice(0, 12) + "-20261209T102030000Z", f.previous.releaseId]);
});

test("rollout dry-runs resolve deploy and rollback targets without updating refs or calling LaunchAgent", async context => {
  const f = rolloutFixture(context);
  const result = await main(["rollout", "--deploy-root", f.deployRoot, "--retain", "2", "--expected-sha", f.sha], f.options);
  assert.equal(result.code, 0);
  const { applied, action, current, target, retain, availableRollback } = JSON.parse(result.output);
  assert.deepEqual({ applied, action, current, target, retain, availableRollback }, { applied: false, action: "deploy",
    current: { valid: true, ...f.previous }, target: { sha: f.sha, shortSha: f.sha.slice(0, 12), sourceRef: "origin/main", expectedSha: f.sha },
    retain: 2, availableRollback: [f.newest, f.oldest] });
  assert.throws(() => git(f.repoRoot, "rev-parse", "--verify", "FETCH_HEAD"));
  assert.equal(existsSync(join(f.deployRoot, ".staging")), false);
  for (const [flags, expected] of [[[], f.newest], [["--release", f.oldest.releaseId], f.oldest], [["--sha", f.oldest.sha], f.oldest]] as const) {
    const rollback = await main(["rollout", "--rollback", ...flags], f.options);
    assert.equal(rollback.code, 0);
    const payload = JSON.parse(rollback.output);
    assert.equal(payload.action, "rollback");
    assert.equal(payload.applied, false);
    assert.deepEqual(payload.target, expected);
    assert.deepEqual(payload.current, { valid: true, ...f.previous });
  }
  assert.equal((await main(["rollout", "--rollback", "--release", f.previous.releaseId], f.options)).code, 1);
  assert.equal((await main(["rollout", "--sha", f.sha, "--expected-sha", f.sha, "--retain", "1"], f.options)).code, 1);
  assert.ok(f.calls.every(call => call.file === "git" && ["ls-remote", "rev-parse"].includes(call.args[2])));
  assert.equal(f.current().releaseId, f.previous.releaseId);
});

test("deploy rollout requires a confirmed 40-hex expected SHA while rollback stays exempt", async context => {
  const f = rolloutFixture(context);
  for (const args of [["--sha", f.sha], ["--apply", "--sha", f.sha], ["--apply"]]) {
    const result = await main(["rollout", ...args], f.options);
    assert.equal(result.code, 1, result.output);
    assert.deepEqual(JSON.parse(result.output),
      { ok: false, error: "--expected-sha is required for deploy rollout and must be a 40-hex commit" });
  }
  for (const expectedSha of [undefined, "", "main", f.sha.slice(0, 39), f.sha + "0", f.sha.toUpperCase()]) {
    await assert.rejects(rollout({ ...f.options, apply: true, sha: f.sha, expectedSha }),
      /--expected-sha is required for deploy rollout and must be a 40-hex commit/);
    await assert.rejects(rollout({ ...f.options, sha: f.sha, expectedSha }), /--expected-sha is required/);
  }
  assert.deepEqual(f.calls, [], "a rejected confirmation must not touch the deployment");
  assert.deepEqual(f.started, []);
  assert.equal(f.current().releaseId, f.previous.releaseId);
  // scripts/self_deploy_helper.mjs names the same confirmation expectedTargetSha.
  const plan = await rollout({ ...f.options, expectedTargetSha: f.sha });
  assert.equal(plan.applied, false);
  assert.deepEqual(plan.target, { sha: f.sha, shortSha: f.sha.slice(0, 12), sourceRef: "origin/main", expectedSha: f.sha });
  await assert.rejects(rollout({ ...f.options, expectedTargetSha: f.previous.sha }), /does not match --expected-sha/);
  const rollback = await main(["rollout", "--rollback", "--apply"], f.options);
  assert.equal(rollback.code, 0, rollback.output);
  const forbidden = await main(["rollout", "--rollback", "--apply", "--expected-sha", f.sha], f.options);
  assert.equal(forbidden.code, 1);
  assert.equal(JSON.parse(forbidden.output).error, "expected SHA and typecheck options are for deploy");
});

test("rollout rejects an unmerged commit in plan preview and --apply without touching the deployment", async context => {
  const f = rolloutFixture(context);
  // A repair commit that only exists on the local feature branch is not on origin/main.
  writeFileSync(join(f.repoRoot, "discord_bot.ts"), "export const version: number = 2;\n");
  git(f.repoRoot, "add", "discord_bot.ts");
  git(f.repoRoot, "commit", "-qm", "unmerged repair commit");
  const unmerged = git(f.repoRoot, "rev-parse", "HEAD");
  assert.notEqual(unmerged, f.sha);
  for (const [args, error] of [[["--expected-sha", unmerged], /does not match --expected-sha/], [["--apply", "--expected-sha", unmerged], /does not match --expected-sha/],
    [["--apply", "--sha", "HEAD", "--expected-sha", unmerged], /not merged into origin\/main/]] as const) {
    const result = await main(["rollout", ...args], f.options);
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, error);
  }
  // The merged origin/main tip still previews without applying.
  const plan = await main(["rollout", "--expected-sha", f.sha], f.options);
  assert.equal(plan.code, 0);
  assert.equal(JSON.parse(plan.output).applied, false);
  assert.deepEqual(f.started, []);
  assert.equal(f.current().releaseId, f.previous.releaseId);
  assert.equal(existsSync(join(f.deployRoot, ".staging")), false);
  // Only read-only Git lookups run; no staging, launchctl or npm.
  assert.ok(f.calls.every(call => call.file === "git" && ["ls-remote", "rev-parse", "merge-base", "fetch"].includes(call.args[2])));
});

test("rollout builds the resolved commit, verifies the new process and retains active and previous releases", async context => {
  const f = rolloutFixture(context);
  const result = await main(["rollout", "--apply", "--expected-sha", f.sha, "--retain", "2"], f.options);
  assert.equal(result.code, 0, result.output);
  const payload = JSON.parse(result.output);
  const expectedId = f.sha.slice(0, 12) + "-20261209T102030000Z";
  const { release, previousRelease, previousPid, prunedReleases, health: status } = payload;
  assert.deepEqual(release, { releaseId: expectedId, sha: f.sha, shortSha: f.sha.slice(0, 12),
    sourceRef: "origin/main", builtAt: buildTime, lockfileSha256: f.lockfileSha256 });
  assert.equal(previousRelease, f.previous.releaseId);
  assert.equal(previousPid, 1001);
  assert.equal(payload.ranNpmCi, true);
  assert.deepEqual(prunedReleases, [f.oldest.releaseId]);
  assert.deepEqual(f.started, [expectedId]);
  assert.equal(status.healthy, true);
  assert.equal(status.launchAgent.pid, 1002);
  assert.deepEqual(status.runtime, { mode: "dist", ...release, pid: 1002 });
  assert.equal(status.logs.measurementWindow.complete, true);
  assert.equal(status.logs.stderrErrorCount, 0);
  const current = join(f.deployRoot, "current");
  assert.equal(readlinkSync(current), "releases/" + expectedId);
  assert.deepEqual(f.current(), { version: 1, ...release, nodeVersion: process.version });
  assert.equal(readFileSync(join(current, "discord_bot.ts"), "utf8"), "export const version: number = 1;\n");
  assert.ok(existsSync(join(current, "node_modules", ".package-lock.json")));
  assert.deepEqual(readdirSync(join(f.deployRoot, "releases")).sort(), [expectedId, f.previous.releaseId, f.newest.releaseId].sort());
  assert.deepEqual(readdirSync(join(f.deployRoot, ".staging")), []);
  assert.equal(git(f.repoRoot, "branch", "--show-current"), "feature");
  assert.equal(git(f.repoRoot, "status", "--porcelain"), " M discord_bot.ts");
  assert.ok(f.calls.some(call => call.file === "git" && call.args.includes("fetch")));
  assert.ok(f.calls.some(call => call.file === "git" && call.args.includes("archive") && call.args.at(-1) === f.sha));
  assert.deepEqual(f.calls.filter(call => call.file === process.execPath).map(call => call.args),
    [["--check", "discord_bot.ts"], ["--check", "durable_runner_child.ts"]]);
  const install = f.calls.find(call => call.file === "npm");
  assert.deepEqual(install?.args, ["ci", "--omit=dev"]);
  assert.equal(install?.timeout, 180_000);
  assert.equal(dirname(install!.cwd!), join(f.deployRoot, ".staging"));
});

for (const [reason, expected] of [["expected SHA", /does not match --expected-sha/], ["npm failure", /npm ci --omit=dev failed/],
  ["invalid script", /failed syntax check: discord_bot.ts/]] as const) {
  test(`rollout preserves current and cleans staging after ${reason}`, async context => {
    const f = rolloutFixture(context, { npmFailure: reason === "npm failure", invalidScript: reason === "invalid script" });
    const result = await main(["rollout", "--apply", "--sha", "fixture-release", "--expected-sha", reason === "expected SHA" ? "f".repeat(40) : f.sha], f.options);
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.output).error, expected);
    assert.equal(f.current().releaseId, f.previous.releaseId);
    assert.ok(f.calls.filter(call => call.file === "/bin/launchctl").every(call => call.args[0] === "list"));
    assert.deepEqual(f.started, []);
    assert.equal(readdirSync(join(f.deployRoot, "releases")).length, 3);
    const staging = join(f.deployRoot, ".staging");
    if (reason === "expected SHA") {
      assert.equal(existsSync(staging), false);
      assert.ok(f.calls.every(call => call.file === "git"));
    } else assert.deepEqual(readdirSync(staging), []);
    assert.equal(existsSync(join(f.deployRoot, ".rollout.lock")), false);
  });
}

test("rollout restores the prior release after replacement health verification fails", async context => {
  const f = rolloutFixture(context, { badReplacement: true });
  const result = await main(["rollout", "--apply", "--sha", f.sha, "--expected-sha", f.sha], f.options);
  assert.equal(result.code, 1);
  assert.deepEqual(JSON.parse(result.output).diagnostic, { autoRolledBack: true, restoredRelease: f.previous.releaseId, rollbackHealthy: true });
  assert.deepEqual(f.started, [f.sha.slice(0, 12) + "-20261209T102030000Z", f.previous.releaseId]);
  assert.equal(f.current().releaseId, f.previous.releaseId);
  assert.equal(f.calls.filter(call => call.file === "/bin/launchctl" && call.args[0] === "kill").length, 2);
});

test("rollback applies the newest prior release or a specific release ID or SHA", async context => {
  const f = rolloutFixture(context);
  for (const [opts, expected] of [[{}, f.newest], [{ release: f.oldest.releaseId }, f.oldest], [{ sha: f.previous.sha }, f.previous]] as const) {
    const result = await rollout({ ...f.options, rollback: true, apply: true, ...opts });
    assert.equal(result.action, "rollback");
    assert.equal(result.ranNpmCi, false);
    assert.deepEqual(result.release, expected);
    assert.equal(result.health.runtime.releaseId, expected.releaseId);
    assert.equal(result.health.healthy, true);
    assert.equal(readlinkSync(join(f.deployRoot, "current")), "releases/" + expected.releaseId);
  }
  assert.deepEqual(f.started, [f.newest.releaseId, f.oldest.releaseId, f.previous.releaseId]);
  assert.ok(f.calls.every(call => call.file === "/bin/launchctl" || (call.file === "git" && call.args.includes("rev-parse"))));
});

test("health rejects the same release when the snapshot belongs to a different PID", async context => {
  const f = rolloutFixture(context, { runtimePid: 9876 });
  const result = await health(f.options);
  assert.equal(result.deploy.sha, f.previous.sha);
  assert.equal(result.runtime.sha, f.previous.sha);
  assert.equal(result.runtime.releaseId, result.deploy.releaseId);
  assert.equal(result.runtime.pid, 9876);
  assert.equal(result.launchAgent.pid, 1001);
  assert.equal(result.runtimeMatchesDeploy, false);
  assert.equal(result.healthy, false);
});

test("explicit rollback kickstarts a stopped LaunchAgent and verifies the restored PID and SHA", async context => {
  const f = rolloutFixture(context, { stopped: true });
  const result = await main(["rollout", "--rollback", "--apply"], f.options);
  assert.equal(result.code, 0, result.output);
  const payload = JSON.parse(result.output);
  assert.equal(payload.previousPid, null);
  assert.equal(payload.health.healthy, true);
  assert.equal(payload.health.runtime.pid, 1002);
  assert.equal(payload.health.runtime.sha, f.newest.sha);
  assert.deepEqual(f.started, [f.newest.releaseId]);
  const mutations = f.calls.filter(call => call.file === "/bin/launchctl" && call.args[0] !== "list");
  assert.deepEqual(mutations.map(call => call.args[0]), ["kickstart"]);
});

test("archived CLI imports without node_modules and enforces rollout arguments", context => {
  const root = temporary(context);
  const source = join(root, "source");
  const archive = join(root, "cli.tar");
  const extracted = join(root, "extracted");
  copyStandaloneCliFiles(source);
  git(source, "init", "-q");
  git(source, "add", "--", ...standaloneCliFiles);
  git(source, "commit", "-qm", "Archive standalone CLI");
  git(source, "archive", "--output=" + archive, "HEAD");
  mkdirSync(extracted);
  execFileSync("tar", ["-xf", archive, "-C", extracted]);
  for (let directory = realpathSync(extracted); ; directory = dirname(directory)) {
    assert.equal(existsSync(join(directory, "node_modules")), false, directory);
    if (directory === dirname(directory)) break;
  }

  const options = { cwd: extracted, encoding: "utf8" as const, timeout: 5000, env: { PATH: process.env.PATH } };
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import assert from "node:assert/strict";
     const cli = await import(${JSON.stringify(`./${cliPath}`)});
     assert.equal(typeof cli.main, "function");`], options);
  assert.ifError(imported.error);
  assert.equal(imported.status, 0, imported.stdout + imported.stderr);

  for (const [flags, error] of [
    [[], "--expected-sha is required for deploy rollout and must be a 40-hex commit"],
    [["--rollback"], "--allow-stopped is for deploy"],
  ] as const) {
    const child = spawnSync(process.execPath, [join(extracted, cliPath), "rollout", ...flags, "--allow-stopped",
      "--repo-root", extracted, "--deploy-root", join(root, "deploy"), "--label", serviceLabel], options);
    assert.ifError(child.error);
    assert.equal(child.status, 1, child.stdout + child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { ok: false, error });
  }
});

test("archived CLI previews and applies standalone rollback outside Git and rejects Git deploy roots", context => {
  const f = rolloutFixture(context);
  copyStandaloneCliFiles(f.repoRoot);
  git(f.repoRoot, "add", "--", ...standaloneCliFiles);
  git(f.repoRoot, "commit", "-qm", "archived rollback tooling");
  const archive = join(dirname(f.repoRoot), "rollback-cli.tar");
  git(f.repoRoot, "archive", "--output=" + archive, "HEAD", "--", ...standaloneCliFiles);
  for (const release of [f.previous, f.newest]) {
    execFileSync("tar", ["-xf", archive, "-C", join(f.deployRoot, "releases", release.releaseId)]);
  }
  const stdout = join(f.deployRoot, "stdout.log");
  const stderr = join(f.deployRoot, "stderr.log");
  writeFileSync(stdout, "");
  writeFileSync(stderr, "");
  const hook = `
    import cp from 'node:child_process';
    import { appendFileSync, readFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    import { promisify } from 'node:util';
    const run = promisify(cp.execFile);
    let pid = null;
    const stub = () => { throw new Error('unexpected callback invocation'); };
    stub[promisify.custom] = async (file, args, opts) => {
      if (file === 'git') return run(file, args, opts);
      if (file !== '/bin/launchctl') throw new Error('unexpected command');
      if (args[0] === 'list') return { stdout: (pid ?? '-') + '\\t1\\t' + ${JSON.stringify(serviceLabel)} + '\\n' };
      if (args[0] !== 'kickstart' || pid) throw new Error('unexpected launchctl mutation');
      pid = 2147483647;
      appendFileSync(${JSON.stringify(stdout)}, 'discord-project-bot ready\\n');
      return { stdout: '' };
    };
    cp.execFile = stub;
    syncBuiltinESMExports();
    globalThis.fetch = async url => url.pathname.endsWith('/events') ?
      new Response(null, { headers: { 'content-type': 'text/event-stream' } }) :
      Response.json({ runtime: { ...JSON.parse(readFileSync(join(${JSON.stringify(f.deployRoot)}, 'current', 'release.json'), 'utf8')), mode: 'dist', pid },
        cursor: { persisted: 0, acknowledged: 0 }, dialogueBuckets: [], transactionCounts: { total: 0 }, inboxCounts: { total: 0 }, streamCursor: 0 });
  `;
  const installed = join(f.deployRoot, "current", cliPath);
  const invoke = (root: string, ...args: string[]) => spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(hook)}`,
    installed, "rollout", "--rollback", "--deploy-root", root, "--label", serviceLabel, "--stdout-log", stdout, "--stderr-log", stderr, ...args],
    { cwd: dirname(f.deployRoot), encoding: "utf8", timeout: 5000 });
  const preview = invoke(f.deployRoot);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.equal(JSON.parse(preview.stdout).target.releaseId, f.newest.releaseId);
  assert.equal(f.current().releaseId, f.previous.releaseId);
  const applied = invoke(f.deployRoot, "--apply");
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.equal(f.current().releaseId, f.newest.releaseId);
  assert.equal(JSON.parse(applied.stdout).health.runtime.pid, 2147483647);
  for (const root of [f.repoRoot, join(f.repoRoot, "web")]) {
    const unsafe = invoke(root, "--apply");
    assert.equal(unsafe.status, 1);
    assert.match(unsafe.stdout, /must be disjoint from the source repository/);
    assert.equal(existsSync(join(root, ".rollout.lock")), false);
  }
});

test("rollback rejects Git roots and fails closed when a Git probe cannot execute", async context => {
  const f = rolloutFixture(context);
  const base = dirname(f.repoRoot);
  const separate = join(base, "separate-worktree");
  const nested = join(separate, "nested");
  mkdirSync(nested, { recursive: true });
  git(separate, "init", "--separate-git-dir", join(base, "git-metadata"));
  assert.ok(statSync(join(separate, ".git")).isFile());

  const probes: string[] = [];
  const unavailable = { ...f.options, repoRoot: undefined, exec: async (file: string, args: string[]) => {
    assert.equal(file, "git");
    probes.push(args.at(-1)!);
    return { code: -1, stdout: "" };
  } };
  for (const deployRoot of [f.repoRoot, join(f.repoRoot, "web"), nested]) {
    const result = await main(["rollout", "--rollback", "--apply", "--deploy-root", deployRoot], unavailable);
    assert.equal(result.code, 1);
    assert.match(result.output, /deploy-root must be disjoint from the source repository/);
    assert.equal(existsSync(join(deployRoot, ".rollout.lock")), false);
  }
  assert.equal(probes.length, 0);

  const result = await main(["rollout", "--rollback", "--apply"], unavailable);
  assert.equal(result.code, 1);
  assert.match(result.output, /could not verify whether deploy-root is inside a Git repository/);
  const outside = join(base, "outside-git");
  mkdirSync(outside);
  const explicit = await main(["rollout", "--rollback", "--repo-root", outside], unavailable);
  assert.equal(explicit.code, 1);
  assert.match(explicit.output, /could not verify whether the source path is a Git repository/);
  assert.deepEqual(probes, ["--git-dir", "--git-common-dir"]);
  assert.equal(f.current().releaseId, f.previous.releaseId);
  assert.equal(existsSync(join(f.deployRoot, ".rollout.lock")), false);

  const normal = await main(["rollout", "--rollback"], { ...f.options, repoRoot: undefined });
  assert.equal(normal.code, 0, normal.output);
  assert.equal(JSON.parse(normal.output).target.releaseId, f.newest.releaseId);
  const verifiedSource = await main(["rollout", "--rollback", "--repo-root", outside], f.options);
  assert.equal(verifiedSource.code, 0, verifiedSource.output);
});

const lockOwnerScript = `
  import { command, rollout } from ${JSON.stringify(cli.href)};
  const [deployRoot, repoRoot, mode, label] = process.argv.slice(1);
  let lists = 0;
  await rollout({ apply: true, rollback: true, deployRoot, repoRoot, label,
    exec: async (file, args, opts) => {
      if (file === 'git') return command(file, args, opts);
      if (args[0] !== 'list') throw new Error('unexpected launchctl mutation');
      if (++lists === 2) {
        if (mode === 'crash') process.exit(73);
        process.stdout.write('locked\\n');
        process.stdin.resume();
        await new Promise(resolve => process.stdin.once('end', resolve));
      }
      return { code: 0, stdout: '31\\t0\\t' + label + '\\n' };
    },
    readLog: async () => ({ text: '', marker: {} }),
  });
`;

test("rollout reclaims a lock after its real owner exits abruptly", async context => {
  const f = rolloutFixture(context);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", lockOwnerScript, f.deployRoot, f.repoRoot, "crash", serviceLabel],
    { encoding: "utf8", timeout: 5000 });
  assert.equal(child.status, 73, child.stderr);
  const lock = join(f.deployRoot, ".rollout.lock");
  assert.equal(Number(readFileSync(lock, "utf8")), child.pid);
  const result = await main(["rollout", "--rollback", "--apply"], f.options);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(f.started, [f.newest.releaseId]);
  assert.equal(existsSync(lock), false);
});

test("rollout cannot take a live process's lock or mutate current while blocked", async context => {
  const f = rolloutFixture(context);
  const owner = spawn(process.execPath, ["--input-type=module", "-e", lockOwnerScript, f.deployRoot, f.repoRoot, "hold", serviceLabel]);
  const closed = once(owner, "close");
  try {
    const ready = await Promise.race([once(owner.stdout, "data"), closed]);
    assert.equal(String(ready[0]), "locked\n");
    const result = await main(["rollout", "--rollback", "--apply"], f.options);
    assert.equal(result.code, 1);
    assert.match(result.output, /another rollout holds/);
    assert.equal(f.current().releaseId, f.previous.releaseId);
    assert.equal(Number(readFileSync(join(f.deployRoot, ".rollout.lock"), "utf8")), owner.pid);
    assert.deepEqual(f.started, []);
  } finally {
    owner.kill();
    await closed;
  }
});

test("deploy and rollback reject roots overlapping the source, worktree root, or Git common dir", async context => {
  const f = rolloutFixture(context);
  const alias = join(dirname(f.repoRoot), "source-alias");
  symlinkSync(f.repoRoot, alias);
  const boundary = join(dirname(f.repoRoot), "external-git");
  const separate = join(dirname(f.repoRoot), "separate-source");
  mkdirSync(separate);
  git(separate, "init", "--separate-git-dir", boundary);
  for (const [repoRoot, deployRoot] of [[f.repoRoot, f.repoRoot], [f.repoRoot, dirname(f.repoRoot)],
    [f.repoRoot, join(f.repoRoot, "new-dist")], [f.repoRoot, join(alias, "new-dist")],
    [join(f.repoRoot, "web"), join(f.repoRoot, "new-dist")], [separate, join(boundary, "new-dist")]]) {
    for (const [flags, confirmed] of [[[], ["--expected-sha", f.sha]], [["--apply"], ["--expected-sha", f.sha]], [["--rollback", "--apply"], []]] as const) {
      const result = await main(["rollout", "--repo-root", repoRoot, "--deploy-root", deployRoot, ...flags, ...confirmed], f.options);
      assert.equal(result.code, 1);
      assert.match(result.output, /must be disjoint from the source repository/);
    }
  }
  assert.equal(git(f.repoRoot, "status", "--porcelain"), " M discord_bot.ts");
  assert.equal(git(separate, "status", "--porcelain"), "");
  assert.equal(existsSync(join(boundary, "new-dist")), false);
  assert.ok(f.calls.every(call => call.file === "git" && call.args.includes("rev-parse")));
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

test("rollout requires readable logs before building and retries an unsuccessful install from fresh staging", async context => {
  const f = rolloutFixture(context, { npmFailure: true });
  const options = { ...f.options, apply: true, sha: f.sha, expectedSha: f.sha };
  await assert.rejects(rollout({ ...options, readLog: async () => ({ text: null, marker: null, complete: false }) }), /logs must be readable/);
  assert.equal(existsSync(join(f.deployRoot, ".staging")), false);
  await assert.rejects(rollout(options), /npm ci --omit=dev failed/);
  assert.deepEqual(f.started, []);
  assert.deepEqual(readdirSync(join(f.deployRoot, ".staging")), []);
  const result = await rollout(options);
  const installs = f.calls.filter(call => call.file === "npm");
  assert.equal(installs.length, 2);
  assert.notEqual(installs[0].cwd, installs[1].cwd);
  assert.equal(result.health.logs.measurementWindow.mode, "since_restart");
  assert.deepEqual(f.started, [result.release.releaseId]);
});

test("rollout pins the confirmed fetch and keeps current if staging typecheck fails", async context => {
  const f = rolloutFixture(context);
  const gitCalls: string[][] = [];
  const effects: string[][] = [];
  const hostileInheritedEnv = { ...process.env, GIT_DIR: "/invalid/misdirected.git", GIT_WORK_TREE: "/invalid/misdirected" };
  const exec = async (file: string, args: string[], opts: { cwd?: string; timeout?: number }) => {
    if (file === "git") {
      gitCalls.push(args.slice(2));
      return command(file, args, { ...opts, env: hostileInheritedEnv });
    }
    if (file === "npm") {
      effects.push(args);
      assert.equal(dirname(opts.cwd!), join(f.deployRoot, ".staging"));
      if (args[0] === "run") {
        assert.equal(opts.timeout, 120_000);
        return { code: 1, stdout: "fake compiler diagnostics" };
      }
    }
    return f.options.exec(file, args, opts);
  };
  const options = { ...f.options, apply: true, exec, verifyTypecheck: true };
  await assert.rejects(rollout({ ...options, expectedSha: f.sha, expectedTargetSha: f.previous.sha }), /conflicting expected target SHAs/);
  assert.equal(gitCalls.length, 0);
  await assert.rejects(rollout({ ...options, expectedTargetSha: f.previous.sha }), /does not match --expected-sha/);
  assert.deepEqual(f.calls, []);
  await assert.rejects(rollout({ ...options, expectedTargetSha: f.sha, expectedCurrentSha: f.oldest.sha }), /current commit changed since confirmation/);
  await assert.rejects(rollout({ ...options, expectedTargetSha: f.sha, expectedCurrentSha: f.previous.sha }), /not a fast-forward/);
  assert.equal(effects.length, 0);
  await assert.rejects(rollout({ ...options, expectedTargetSha: f.sha }), /npm run typecheck failed/);
  assert.deepEqual(effects, [["ci"], ["run", "typecheck"]]);
  assert.ok(!gitCalls.some(([name]) => ["pull", "merge", "reset", "checkout", "clean"].includes(name)));
  assert.equal(git(f.repoRoot, "rev-parse", "HEAD"), f.sha);
  assert.equal(git(f.repoRoot, "status", "--porcelain"), " M discord_bot.ts");
  assert.deepEqual(f.started, []);
  assert.equal(f.current().releaseId, f.previous.releaseId);
  assert.deepEqual(readdirSync(join(f.deployRoot, ".staging")), []);
});

test("rollout typechecks with dev dependencies and publishes only production dependencies", async context => {
  const f = rolloutFixture(context);
  const result = await main(["rollout", "--apply", "--sha", f.sha, "--expected-sha", f.sha, "--verify-typecheck"], f.options);
  assert.equal(result.code, 0, result.output);
  assert.equal(JSON.parse(result.output).ranNpmCi, true);
  assert.deepEqual(f.calls.filter(call => call.file === "npm").map(call => call.args),
    [["ci"], ["run", "typecheck"], ["prune", "--omit=dev"]]);
  assert.equal(existsSync(join(f.deployRoot, "current", "node_modules", "dist-dev")), false);
  assert.ok(existsSync(join(f.deployRoot, "current", "node_modules", "dist-dep")));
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

test("a fresh rollout CLI boot needs no npm package resolution", { timeout: 15_000 }, context => {
  const f = rolloutFixture(context);
  const blockPackages = `import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (!/^(?:node:|file:|\\.{1,2}\\/|\\/)/.test(specifier) || specifier.includes('/node_modules/')) {
        throw Object.assign(new Error('test package unavailable'), { code: 'ERR_MODULE_NOT_FOUND' });
      }
      return next(specifier, context);
    } });`;
  const hook = `data:text/javascript,${encodeURIComponent(blockPackages)}`;
  const output = execFileSync(process.execPath, ["--import", hook, cli.pathname, "rollout", "--repo-root", f.repoRoot,
    "--deploy-root", f.deployRoot, "--sha", f.sha, "--expected-sha", f.sha], { encoding: "utf8" });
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

test("CLI rejects unknown flags with JSON and redacts command output", { timeout: 15_000 }, async () => {
  const result = await main(["observe", "--apply"]);
  assert.equal(result.code, 1);
  assert.deepEqual(JSON.parse(result.output), { ok: false, error: "unknown or duplicate option" });
  assert.deepEqual(redact({ [`Bearer ${token}`]: [otherPath, `github_pat_faketoken`, `Set-Cookie: sid=FAKE1; csrf=FAKE2`],
    authorization: "Bearer fake",
    harmless: "Discord Bot onboarding evidence" }), { "[REDACTED]": ["[LOCAL PATH]", "[REDACTED]", "[REDACTED]"], authorization: "[REDACTED]", harmless: "Discord Bot onboarding evidence" });
  const credentials = { "Set-Cookie": 'sid=FAKE6; csrf="FAKE7"', Authorization: "Digest FAKE8", status: "safe" };
  assert.equal(redact(JSON.stringify(credentials)), "[REDACTED]");
  assert.equal(redact(JSON.stringify(JSON.stringify(credentials))), "[REDACTED]");
  assert.equal(redact("Authorization=Digest FAKE9; nonce=FAKE10"), "[REDACTED]");
});
