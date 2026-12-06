import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { MessageFlags, type ButtonInteraction, type ChatInputCommandInteraction, type RESTPostAPIChannelMessageJSONBody } from "discord.js";
import { createSelfDeploy, createSelfDeployMonitor, openSelfDeployState } from "./self_deploy.ts";
// @ts-expect-error The standalone helper uses native ESM JavaScript.
import { runSelfDeployHelper } from "./scripts/self_deploy_helper.mjs";
// @ts-expect-error The standalone rollout CLI uses native ESM JavaScript.
import { command, VerificationError } from "./.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";

const current = "a".repeat(40);
const target = "b".repeat(40);
const channelId = "90";
const guildId = "91";
const operatorId = "92";
const secondaryOperator = "93";
const id = "000000000001";
const helperLabel = "com.example.deployer";
const token = "ghp_syntheticNeverDisclose";

function fixture(context: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), "discord-deploy-test-"));
  const shutdown = new AbortController();
  context.after(() => { shutdown.abort(); rmSync(stateDir, { recursive: true, force: true }); });
  const selfDeploy = { operatorGroup: "ops", repoPath: "/example/checkout", launchAgentLabel: "com.example.bot", helperLabel,
    allowedChannelAliases: ["ops"], stdoutLog: "/example/output.log", stderrLog: "/example/error.log", timeoutSec: 30 };
  const instance: Parameters<typeof createSelfDeploy>[0]["instance"] = {
    version: 1, stateDir, selfDeploy, globalConfig: "/example/global", workflowConfigs: [], trustedRoots: ["/example"],
    githubApps: {}, approverGroups: { ops: { discordUserIds: [operatorId, secondaryOperator], githubUserIds: ["45"] } },
    discord: { guildId, channelIds: { ops: channelId }, secretRef: "env:FAKE_DISCORD" },
    relay: { baseUrl: "https://relay.example.test/", secretRef: "env:FAKE_RELAY", consumerId: "fake" },
    magpie: { baseUrl: "http://127.0.0.1:1200/", model: "fake", secretRef: "env:FAKE_MAGPIE" }, web: {},
  };
  const modes = { branch: "main", dirty: "", counts: "0\t12", target, kickError: false };
  const gitCalls: string[][] = [];
  const sent: { channel: string; body: RESTPostAPIChannelMessageJSONBody }[] = [];
  const kicked: string[] = [];
  const state = openSelfDeployState(stateDir);
  let next = 0;
  let time = 500_000;
  const now = () => time;
  const advance = (ms: number) => { time += ms; };
  const options: Parameters<typeof createSelfDeploy>[0] = {
    instance, stateDir, baseUrl: "http://127.0.0.1:4011/", signal: shutdown.signal,
    now, randomId: () => (++next).toString(16).padStart(12, "0"),
    async send(channel, body) { sent.push({ channel, body }); },
    async gitRun(cwd, args) {
      assert.equal(cwd, selfDeploy.repoPath);
      gitCalls.push(args);
      const [name, flag, ref] = args;
      if (name === "rev-parse" && flag === "--show-toplevel") return cwd;
      if (name === "rev-parse" && flag === "--abbrev-ref") return modes.branch;
      if (name === "rev-parse") return ref === "HEAD" ? current : modes.target;
      if (name === "status") return modes.dirty;
      if (name === "fetch") { assert.deepEqual(args, ["fetch", "origin", "main"]); return ""; }
      if (name === "rev-list") { assert.equal(args.at(-1), `${current}...${modes.target}`); return modes.counts; }
      assert.deepEqual(args, ["log", "-10", "--format=%h %s", `${current}..${modes.target}`]);
      return [`aaa Publish ${token}`, ...Array.from({ length: 9 }, (_, index) => `abc Change ${index}`)].join("\n");
    },
    async startHelper(label) {
      kicked.push(label);
      assert.equal(state.jobs().at(-1)?.status, "queued");
      if (modes.kickError) throw new Error(token);
    },
  };
  return { stateDir, options, service: createSelfDeploy(options)!, state, modes, gitCalls, sent, kicked, now, advance, shutdown };
}

function interaction(customId?: string, overrides: { guildId?: string | null; channelId?: string; user?: { id: string; bot: boolean } } = {}) {
  const calls: [string, unknown][] = [];
  const record = (action: string) => async (value: unknown) => { calls.push([action, value]); };
  const fake = { guildId, channelId, user: { id: operatorId, bot: false }, ...overrides, customId,
    deferReply: record("deferReply"), editReply: record("editReply"), deferUpdate: record("deferUpdate"),
    reply: record("reply"), update: record("update") };
  return { calls, slash: fake as unknown as ChatInputCommandInteraction, button: fake as unknown as ButtonInteraction,
    response: () => JSON.stringify(calls.at(-1)?.[1]) };
}

async function preview(f: ReturnType<typeof fixture>) {
  const slash = interaction();
  await f.service.slash(slash.slash);
  return slash;
}

async function click(f: ReturnType<typeof fixture>, customId = `self-deploy:confirm:${id}`) {
  const button = interaction(customId);
  await f.service.button(button.button);
  return button;
}

test("self-deploy rejects labels with a leading punctuation mark or trailing newline", context => {
  const f = fixture(context);
  for (const label of [".", "-deployer", "com.example.bot\n"]) {
    for (const field of ["launchAgentLabel", "helperLabel"] as const) {
      const instance = { ...f.options.instance, selfDeploy: { ...f.options.instance.selfDeploy!, [field]: label } };
      assert.throws(() => createSelfDeploy({ ...f.options, instance }), /LaunchAgent 标签无效/);
    }
  }
});

test("Guild, bot, identity and configured channel checks reject both deployment entry points", async context => {
  const f = fixture(context);
  for (const overrides of [{ guildId: "99" }, { guildId: null }, { channelId: "99" },
    { user: { id: "999", bot: false } }, { user: { id: operatorId, bot: true } }]) {
    const i = interaction(`self-deploy:confirm:${id}`, overrides);
    await f.service.slash(i.slash);
    assert.deepEqual(i.calls[0], ["deferReply", { flags: MessageFlags.Ephemeral }]);
    assert.match(i.response(), /无权部署/);
    await f.service.button(i.button);
    assert.match(i.response(), /无权部署/);
  }
  assert.deepEqual(f.gitCalls, []);
  assert.deepEqual(f.kicked, []);
  assert.equal(createSelfDeploy({ ...f.options, instance: { ...f.options.instance, selfDeploy: undefined } }), undefined);
});

test("preflight rejects dirty and non-main checkouts, branches with local commits, and reports current main", async context => {
  const f = fixture(context);
  f.modes.branch = "feature";
  assert.match((await preview(f)).response(), /必须在 main/);
  f.modes.branch = "main";
  f.modes.dirty = "?? fixture";
  assert.match((await preview(f)).response(), /未提交变更/);
  assert.equal(f.gitCalls.some(([name]) => name === "fetch"), false);
  f.modes.dirty = "";
  f.modes.counts = "1\t2";
  assert.match((await preview(f)).response(), /无法快进/);
  f.modes.counts = "2\t0";
  assert.match((await preview(f)).response(), /无法快进/);
  f.modes.counts = "0\t0";
  f.modes.target = current;
  assert.match((await preview(f)).response(), /最新提交.*无需部署/);
  assert.ok(!f.state.readPending(id));
});

test("preview is ephemeral and redacted, and confirmation validates its format, owner, age, and one-time use", async context => {
  const f = fixture(context);
  const card = await preview(f);
  assert.deepEqual(card.calls[0], ["deferReply", { flags: MessageFlags.Ephemeral }]);
  const rendered = card.response();
  for (const expected of [current, target, "待更新 12 条提交", "最近 10 条", "typecheck 开启", "确认部署", "取消", "REDACTED"]) {
    assert.ok(rendered.includes(expected), expected);
  }
  assert.doesNotMatch(rendered, new RegExp(token));
  assert.ok(f.state.readPending(id));
  for (const malformed of [`self-deploy:confirm:${id}\n`, "self-deploy:confirm:abcdef", "self-deploy:push:000000000001"]) {
    assert.match((await click(f, malformed)).response(), /确认无效/);
  }
  const other = interaction(`self-deploy:confirm:${id}`, { user: { id: secondaryOperator, bot: false } });
  await f.service.button(other.button);
  assert.match(other.response(), /确认无效/);
  const changed = createSelfDeploy({ ...f.options, baseUrl: "http://127.0.0.1:4012/" })!;
  const stale = interaction(`self-deploy:confirm:${id}`);
  await changed.button(stale.button);
  assert.match(stale.response(), /确认无效/);
  assert.match((await click(f, `self-deploy:cancel:${id}`)).response(), /已取消/);
  assert.match((await click(f)).response(), /已使用/);
  await preview(f);
  f.advance(300_000);
  assert.match((await click(f, "self-deploy:confirm:000000000002")).response(), /已过期/);
  assert.deepEqual(f.state.jobs(), []);
  assert.deepEqual(f.kicked, []);
});

test("only one confirmation queues work and a kickstart failure produces a redacted direct reply", async context => {
  const f = fixture(context);
  await preview(f);
  await preview(f);
  const [first, second, duplicate] = await Promise.all([click(f), click(f, "self-deploy:confirm:000000000002"), click(f)]);
  assert.match(first.response(), /已入队执行/);
  assert.match(second.response(), /部署正在进行.*000000000001/);
  assert.match(duplicate.response(), /已使用/);
  assert.deepEqual(f.kicked, [helperLabel]);
  assert.match((await preview(f)).response(), /正在进行/);
  assert.deepEqual(f.state.jobs().map(({ id, status, targetSha, currentSha, notified, preRestartTypecheck }) =>
    ({ id, status, targetSha, currentSha, notified, preRestartTypecheck })),
    [{ id, status: "queued", targetSha: target, currentSha: current, notified: false, preRestartTypecheck: true }]);
  f.advance(90_000);
  await f.service.monitor.scan();
  f.modes.kickError = true;
  await preview(f);
  assert.match((await click(f, "self-deploy:confirm:000000000003")).response(), /无法启动部署 LaunchAgent/);
  const failed = f.state.readJob("000000000003");
  assert.equal(failed?.status, "failed");
  assert.equal(failed.notified, true);
  assert.ok(!JSON.stringify(failed).includes(token));
});

test("a kickstart failure survives a failed Discord edit and is reported once after restart", async context => {
  const f = fixture(context);
  const receiptFailure = Promise.withResolvers<void>();
  const service = createSelfDeploy({ ...f.options,
    async send() { throw new Error("Discord unavailable"); },
    onError: () => receiptFailure.resolve(),
  })!;
  await service.slash(interaction().slash);
  f.modes.kickError = true;
  const confirmation = interaction(`self-deploy:confirm:${id}`).button;
  confirmation.editReply = async () => { throw new Error("Discord unavailable"); };
  await assert.rejects(service.button(confirmation), /Discord unavailable/);
  await receiptFailure.promise;
  assert.equal(f.state.readJob(id)?.status, "failed");
  assert.equal(f.state.readJob(id)?.notified, false);
  f.shutdown.abort();

  const restarted = createSelfDeployMonitor({ state: f.state, signal: new AbortController().signal, send: f.options.send });
  await restarted.scan();
  await restarted.scan();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].body.content!, /部署失败.*无法启动部署 LaunchAgent/);
  assert.ok(!f.sent[0].body.content!.includes(token));
  assert.equal(f.state.readJob(id)?.notified, true);
});

test("corrupt task files do not block finished receipts and prevent new rollouts", async context => {
  const f = fixture(context);
  await preview(f);
  await click(f);
  f.shutdown.abort();
  const job = f.state.readJob(id)!;
  const queuedId = "000000000002";
  f.state.writeJob({ ...job, status: "failed", error: "synthetic rollout failure", finishedAt: f.now() });
  f.state.writeJob({ ...job, id: queuedId });
  const jobs = join(f.stateDir, "self-deploy", "jobs");
  writeFileSync(join(jobs, "000000000003.json"), "");
  writeFileSync(join(jobs, "000000000004.json"), JSON.stringify({ token, status: "running" }));
  const diagnostics: string[] = [];
  const onError = (message: string) => diagnostics.push(message);
  const restart = new AbortController();
  context.after(() => restart.abort());
  const restarted = createSelfDeploy({ ...f.options, signal: restart.signal, onError })!;
  await restarted.monitor.scan();
  assert.equal(f.sent.length, 1);
  assert.equal(f.state.readJob(id)?.notified, true);
  const slash = interaction();
  await restarted.slash(slash.slash);
  assert.match(slash.response(), /任务文件损坏/);
  assert.equal(await runSelfDeployHelper({ stateDir: f.stateDir, now: f.now, onError,
    runRollout: () => assert.fail("corrupt records could represent active jobs") }), undefined);
  assert.equal(f.state.readJob(queuedId)?.status, "queued");
  assert.ok(diagnostics.some(message => message.includes("000000000003")));
  assert.ok(diagnostics.some(message => message.includes("000000000004")));
  assert.ok(!diagnostics.join("\n").includes(token));
});

test("a success record missing its deployed SHA is isolated and blocks another deployment", async context => {
  const f = fixture(context);
  await preview(f);
  await click(f);
  f.shutdown.abort();
  const queued = f.state.readJob(id)!;
  const success = await runSelfDeployHelper({ stateDir: f.stateDir, now: f.now, async runRollout() {
    return { applied: true, previousPid: 11, ranNpmCi: false,
      health: { healthy: true, repo: { sha: target }, launchAgent: { pid: 12 } } };
  } });
  assert.equal(success.status, "succeeded");
  const jobs = join(f.stateDir, "self-deploy", "jobs");
  writeFileSync(join(jobs, `${id}.json`), JSON.stringify({ ...success, deployedSha: undefined }));
  const goodId = "000000000002";
  const queuedId = "000000000003";
  f.state.writeJob({ ...success, id: goodId });
  f.state.writeJob({ ...queued, id: queuedId });

  const diagnostics: string[] = [];
  const onError = (message: string) => diagnostics.push(message);
  const restart = new AbortController();
  context.after(() => restart.abort());
  const restarted = createSelfDeploy({ ...f.options, signal: restart.signal, onError })!;
  await restarted.monitor.scan();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].body.content!, new RegExp(`部署成功，提交 ${target}.*PID 11 → 12`));
  assert.ok(f.sent[0].body.content!.endsWith(`self-deploy:${goodId}`));
  assert.equal(f.state.readJob(goodId)?.notified, true);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], new RegExp(`任务 ${id}$`));

  const slash = interaction();
  await restarted.slash(slash.slash);
  assert.match(slash.response(), /任务文件损坏/);
  assert.equal(await runSelfDeployHelper({ stateDir: f.stateDir, now: f.now, onError,
    runRollout: () => assert.fail("must not deploy with a damaged success record") }), undefined);
  assert.equal(f.state.readJob(queuedId)?.status, "queued");
});

test("default helper rollout queries LaunchAgent and completes the confirmed update", async context => {
  const f = fixture(context);
  await preview(f);
  await click(f);
  f.shutdown.abort();
  const origin = join(realpathSync(f.stateDir), "origin");
  const repoPath = join(realpathSync(f.stateDir), "checkout");
  mkdirSync(origin);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
  git(origin, "init", "-qb", "main");
  writeFileSync(join(origin, "package-lock.json"), "{}\n");
  writeFileSync(join(origin, ".gitignore"), "node_modules/\n");
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "initial");
  const currentSha = git(origin, "rev-parse", "HEAD");
  git(origin, "clone", "-q", origin, repoPath);
  git(origin, "commit", "--allow-empty", "-qm", "confirmed");
  const targetSha = git(origin, "rev-parse", "HEAD");
  const stdoutLog = join(f.stateDir, "stdout.log");
  const stderrLog = join(f.stateDir, "stderr.log");
  writeFileSync(stdoutLog, "old service\n");
  writeFileSync(stderrLog, "");
  const job = f.state.readJob(id)!;
  f.state.writeJob({ ...job, repoPath, currentSha, targetSha, stdoutLog, stderrLog });
  const previousPid = 2147483647;
  const newPid = 322;
  let pid = previousPid;
  const calls: string[] = [];
  const result = await runSelfDeployHelper({ stateDir: f.stateDir, now: f.now,
    async exec(file: string, args: string[], opts: { cwd?: string; timeout: number; env: NodeJS.ProcessEnv }) {
      if (file === "git") return command(file, args, opts);
      calls.push(`${file} ${args.join(" ")}`);
      if (file === "/bin/launchctl") {
        assert.equal(opts.timeout, 10_000);
        if (args[0] === "list") return { code: 0, stdout: `${pid}\t0\t${job.launchAgentLabel}\n` };
        assert.deepEqual(args, ["kill", "SIGTERM", `gui/${process.getuid!()}/${job.launchAgentLabel}`]);
        pid = newPid;
        appendFileSync(stdoutLog, "discord-project-bot ready\n");
      } else {
        assert.equal(file, "npm");
        assert.equal(opts.cwd, repoPath);
        if (args[0] === "ci") {
          mkdirSync(join(repoPath, "node_modules"));
          writeFileSync(join(repoPath, "node_modules", ".package-lock.json"), "{}\n");
        } else assert.deepEqual(args, ["run", "typecheck"]);
      }
      return { code: 0, stdout: "" };
    },
    async fetcher(url: URL) {
      if (url.pathname === "/v1/view/events") return new Response(null, { headers: { "content-type": "text/event-stream" } });
      assert.equal(url.pathname, "/v1/view/snapshot");
      return Response.json({ cursor: { persisted: 0, acknowledged: 0 }, dialogueBuckets: [],
        transactionCounts: { total: 0 }, inboxCounts: { total: 0 }, streamCursor: 0 });
    },
  });
  assert.equal(result.status, "succeeded", result.error);
  assert.equal(result.previousPid, previousPid);
  assert.equal(result.newPid, newPid);
  assert.equal(result.deployedSha, targetSha);
  assert.equal(git(repoPath, "rev-parse", "HEAD"), targetSha);
  assert.deepEqual(calls, ["/bin/launchctl list", "npm ci", "npm run typecheck", "/bin/launchctl list",
    `/bin/launchctl kill SIGTERM gui/${process.getuid!()}/${job.launchAgentLabel}`, "/bin/launchctl list", "/bin/launchctl list"]);
});

test("helper reaps a stale PID, runs the queued job once, and leaves a receipt for the next process", async context => {
  const f = fixture(context);
  await preview(f);
  await click(f);
  f.shutdown.abort();
  const root = join(f.stateDir, "self-deploy");
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, "jobs", `${id}.json`)).mode & 0o777, 0o600);
  const lock = join(root, "helper.lock");
  writeFileSync(lock, "2147483647\n", { mode: 0o600 });
  const gate = Promise.withResolvers<void>();
  let count = 0;
  const options = { stateDir: f.stateDir, now: f.now, async runRollout(args: unknown) {
    count++;
    assert.deepEqual(args, { apply: true, baseUrl: f.options.baseUrl, label: "com.example.bot", repoRoot: "/example/checkout",
      stdoutLog: "/example/output.log", stderrLog: "/example/error.log", verifyTypecheck: true, expectedTargetSha: target });
    assert.equal(f.state.readJob(id)?.status, "running");
    await gate.promise;
    return { applied: true, previousPid: 321, ranNpmCi: true,
      health: { healthy: true, repo: { sha: target }, launchAgent: { pid: 322 } } };
  } };
  const active = runSelfDeployHelper(options);
  await runSelfDeployHelper(options);
  assert.equal(count, 1);
  assert.equal(f.state.readJob(id)?.helperPid, process.pid);
  gate.resolve();
  const result = await active;
  assert.equal(result.status, "succeeded");
  assert.equal(result.deployedSha, target);
  assert.equal(result.newPid, 322);
  assert.equal(result.notified, false);
  assert.ok(!existsSync(lock));
  assert.equal(f.sent.length, 0);

  const monitor = createSelfDeployMonitor({ state: f.state, signal: new AbortController().signal, send: f.options.send });
  await monitor.scan();
  await monitor.scan();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].channel, channelId);
  assert.deepEqual(f.sent[0].body.allowed_mentions, { parse: [] });
  assert.equal(f.sent[0].body.enforce_nonce, true);
  assert.match(f.sent[0].body.content!, /部署成功.*321 → 322/);
  assert.equal(f.state.readJob(id)?.notified, true);

  const cli = spawnSync(process.execPath, ["scripts/self_deploy_helper.mjs", "--state-dir", f.stateDir], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout, "");
});

test("helper processes the fresh queue entry when an older entry has expired", async context => {
  const f = fixture(context);
  await preview(f);
  await click(f);
  f.shutdown.abort();
  f.advance(90_000);
  const freshId = "000000000002";
  f.state.writeJob({ ...f.state.readJob(id)!, id: freshId, createdAt: f.now() });
  const result = await runSelfDeployHelper({ stateDir: f.stateDir, now: f.now, async runRollout() {
    assert.equal(f.state.readJob(freshId)?.status, "running");
    return { applied: true, previousPid: 1, ranNpmCi: false,
      health: { healthy: true, repo: { sha: target }, launchAgent: { pid: 2 } } };
  } });
  assert.equal(f.state.readJob(id)?.status, "failed");
  assert.equal(result.id, freshId);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(f.state.readJob(freshId), result);
});

test("the original monitor reports helper errors safely and reconciles a lost send response", async context => {
  const f = fixture(context);
  await preview(f);
  await click(f);
  f.shutdown.abort();
  const result = await runSelfDeployHelper({ stateDir: f.stateDir, now: f.now, runRollout: async () => {
    throw new VerificationError(`origin/main changed since confirmation token=${token}`);
  } });
  assert.equal(result.status, "failed");
  assert.match(result.error, /origin\/main changed since confirmation/);
  assert.ok(!JSON.stringify(result).includes(token));
  const abort = new AbortController();
  context.after(() => abort.abort());
  const monitor = createSelfDeployMonitor({ state: f.state, signal: abort.signal, async send(channel, body) {
    await f.options.send(channel, body, abort.signal);
    throw new Error("response lost");
  }, async find(channel, marker) {
    assert.equal(channel, channelId);
    assert.equal(marker, `self-deploy:${id}`);
    return f.sent.find(receipt => receipt.body.content!.endsWith(marker));
  } });
  await monitor.scan();
  assert.equal(f.state.readJob(id)?.notified, false);
  await monitor.scan();
  assert.equal(f.state.readJob(id)?.notified, true);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].body.content!, /部署失败/);
  assert.ok(!f.sent[0].body.content!.includes(token));
});

test("helper records timeout when rollout finishes after the deadline before the monitor scans", async context => {
  const f = fixture(context);
  await preview(f);
  await click(f);
  f.shutdown.abort();
  const result = await runSelfDeployHelper({ stateDir: f.stateDir, now: f.now, async runRollout() {
    f.advance(90_001);
    return { applied: true, health: { healthy: true, repo: { sha: target }, launchAgent: { pid: 322 } } };
  } });
  assert.equal(result.finishedAt, 590_001);
  assert.equal(result.status, "failed");
  assert.match(result.error, /部署等待超时/);
  assert.equal(result.deployedSha, undefined);
  assert.deepEqual(f.state.readJob(id), result);
});

test("monitor times out running work once and late helper completion cannot overwrite it", async context => {
  const f = fixture(context);
  await preview(f);
  await click(f);
  const gate = Promise.withResolvers<void>();
  const active = runSelfDeployHelper({ stateDir: f.stateDir, now: f.now, async runRollout() {
    await gate.promise;
    return { applied: true, health: { healthy: true, repo: { sha: target }, launchAgent: { pid: 322 } } };
  } });
  f.advance(89_999);
  await f.service.monitor.scan();
  assert.equal(f.state.readJob(id)?.status, "running");
  f.advance(1);
  await f.service.monitor.scan();
  assert.match(f.sent[0].body.content!, /部署等待超时/);
  assert.match((await preview(f)).response(), /辅助进程仍在运行/);
  gate.resolve();
  await active;
  assert.equal(f.state.readJob(id)?.status, "failed");
  assert.equal(f.state.readJob(id)?.notified, true);
  await f.service.monitor.scan();
  assert.equal(f.sent.length, 1);
});

test("a deployment receipt replaces unverified diagnostic text and keeps its recovery marker", async context => {
  const f = fixture(context);
  await preview(f);
  await click(f);
  f.shutdown.abort();
  const job = f.state.readJob(id)!;
  f.state.writeJob({ ...job, status: "failed", error: `synthetic-private-detail <https://unlisted.example.test/diagnostic>`, finishedAt: f.now() });
  const monitor = createSelfDeployMonitor({ state: f.state, signal: new AbortController().signal, send: f.options.send,
    redactSecrets: text => text.replaceAll("synthetic-private-detail", "[REDACTED]") });
  await monitor.scan();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].body.content, `部署失败，请检查 LaunchAgent 与本机日志。\n-# self-deploy:${id}`);
  assert.equal(f.state.readJob(id)?.notified, true);
});
