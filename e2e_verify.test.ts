import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
// @ts-expect-error The standalone CLI uses native ESM JavaScript.
import { cleanup, health, isolated, main, observe, observeMarkdown, preflight, redact, rollout } from "./.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";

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
  assert.equal(result.snapshot, 200);
  assert.equal(result.sse, "changed");
  assert.equal(result.tempCleaned, true);
  assert.equal(result.targetRepoCleanUnchanged, true);
  assert.equal(git(f.target, "status", "--porcelain"), before);
});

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
  await assert.rejects(cleanup({ repoRoot: root, target: "release" }), /cleanup target must be refs\/heads\/main/);
  const delegates: string[][] = [];
  const removalScript = "/fixture/wt-safe-remove.sh";
  const result = await cleanup({ repoRoot: root, removalScript, exec: async (file: string, args: string[], options: { cwd: string }) => {
    if (file === removalScript) { delegates.push(args); return { code: 0, stdout: "STATUS=READY\n" }; }
    assert.equal(file, "git");
    try { return { code: 0, stdout: git(options.cwd, ...args) }; }
    catch (error) { return { code: (error as { status: number }).status, stdout: "" }; }
  } });
  assert.equal(result.applied, false);
  assert.deepEqual(delegates, [["--check", "feat/merged", "--target", "refs/heads/main"]]);
  assert.deepEqual(Object.fromEntries(result.worktrees.map(({ branch, status }: { branch: string; status: string }) => [branch, status])),
    { "feat/merged": "ready", "feat/extra": "blocked", "fix/untracked": "blocked", "feat/unmerged": "unmerged" });
  assert.deepEqual(result.branches, [{ branch: "fix/unattached", status: "ready" }]);
  for (const path of [ready, blocked, untracked, unmerged, maintenance]) assert.ok(existsSync(path));
  assert.equal(git(root, "rev-parse", "fix/unattached"), git(root, "rev-parse", "main"));
  assert.equal(git(root, "rev-parse", "dev"), git(root, "rev-parse", "main"));
});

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
