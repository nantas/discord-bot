import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { MessageFlags, type ButtonInteraction, type ChatInputCommandInteraction, type RESTPostAPIChannelMessageJSONBody } from "discord.js";
import { createSelfDeploy, createSelfDeployMonitor, openSelfDeployState } from "./self_deploy.ts";
// @ts-expect-error The standalone helper uses native ESM JavaScript.
import { runSelfDeployHelper } from "./scripts/self_deploy_helper.mjs";
// @ts-expect-error The standalone rollout CLI uses native ESM JavaScript.
import { VerificationError } from "./.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";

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
    return { applied: true, previousPid: 1, health: { healthy: true, repo: { sha: target }, launchAgent: { pid: 2 } } };
  } });
  assert.equal(f.state.readJob(id)?.status, "failed");
  assert.equal(result.id, freshId);
  assert.equal(result.status, "succeeded");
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
