import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { assertValidV2Message, type RenderedV2Message } from "./discord_cards.ts";
import { createDiscordPort } from "./discord_port.ts";
import { ComponentType, MessageFlags, type REST, type ButtonInteraction, type ChatInputCommandInteraction, type RESTPostAPIChannelMessageJSONBody } from "discord.js";
import { createSelfDeploy, createSelfDeployMonitor, mergeGateId, openSelfDeployState, type SelfDeployPolicy } from "./self_deploy.ts";
import type { RuntimeReleaseInfo } from "./runtime_release.ts";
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

function fixture(context: TestContext, runtime?: RuntimeReleaseInfo) {
  const stateDir = mkdtempSync(join(tmpdir(), "discord-deploy-test-"));
  const shutdown = new AbortController();
  context.after(() => { shutdown.abort(); rmSync(stateDir, { recursive: true, force: true }); });
  const selfDeploy = { operatorGroup: "ops", repoPath: "/example/checkout", deployRoot: "/example/dist",
    launchAgentLabel: "com.example.bot", helperLabel,
    allowedChannelAliases: ["ops"], stdoutLog: "/example/output.log", stderrLog: "/example/error.log", timeoutSec: 30 };
  const instance: Parameters<typeof createSelfDeploy>[0]["instance"] = {
    version: 1, stateDir, selfDeploy, globalConfig: "/example/global", workflowConfigs: [], trustedRoots: ["/example"],
    githubApps: {}, approverGroups: { ops: { discordUserIds: [operatorId, secondaryOperator], githubUserIds: ["45"] } },
    discord: { guildId, channelIds: { ops: channelId }, secretRef: "env:FAKE_DISCORD" },
    relay: { baseUrl: "https://relay.example.test/", secretRef: "env:FAKE_RELAY", consumerId: "fake" },
    magpie: { baseUrl: "http://127.0.0.1:1200/", model: "fake", secretRef: "env:FAKE_MAGPIE" }, web: {},
  };
  const modes = { counts: "0\t12", target, repoRoot: selfDeploy.repoPath, kickError: false, unmerged: false };
  const gitCalls: string[][] = [];
  const sent: { channel: string; body: RESTPostAPIChannelMessageJSONBody; text: string }[] = [];
  const rest = { async post(route, options) {
    const body = options!.body as RESTPostAPIChannelMessageJSONBody;
    assert.ok(!("content" in body));
    assertValidV2Message(options!.body as RenderedV2Message);
    const text = body.components!.flatMap(part => part.type === ComponentType.Container
      ? part.components.flatMap(item => item.type === ComponentType.TextDisplay ? [item.content] : []) : []).join("\n");
    sent.push({ channel: route.split("/")[2], body, text });
    return { id: String(sent.length) };
  } } satisfies Pick<REST, "post">;
  const discord = createDiscordPort({ rest: rest as REST, user: null }, new AbortController());
  const kicked: string[] = [];
  const state = openSelfDeployState(stateDir);
  let next = 0;
  let time = 500_000;
  const now = () => time;
  const advance = (ms: number) => { time += ms; };
  const options: Parameters<typeof createSelfDeploy>[0] = {
    instance, stateDir, baseUrl: "http://127.0.0.1:4011/", signal: shutdown.signal,
    now, randomId: () => (++next).toString(16).padStart(12, "0"),
    readRelease: () => runtime ?? { mode: "checkout", releaseId: null, sha: null, shortSha: null, builtAt: null, sourceRef: null, lockfileSha256: null },
    send: discord.send,
    async gitRun(cwd, args) {
      assert.equal(cwd, selfDeploy.repoPath);
      gitCalls.push(args);
      const [name, flag, ref] = args;
      if (name === "rev-parse" && flag === "--show-toplevel") return modes.repoRoot;
      if (name === "rev-parse" && flag === "--verify") {
        if (ref === "HEAD") { assert.notEqual(runtime?.mode, "dist"); return current; }
        assert.equal(ref, "refs/remotes/origin/main^{commit}");
        return modes.target;
      }
      if (name === "fetch") {
        assert.deepEqual(args, ["fetch", "--no-auto-maintenance", "--no-write-fetch-head", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
        return "";
      }
      if (name === "rev-list" && args[1] === "--count") {
        assert.deepEqual(args, ["rev-list", "--count", `${modes.target}..${target}`]);
        return modes.unmerged ? "1" : "0";
      }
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
  const record = (action: string) => async (value: unknown) => {
    if ((action === "editReply" || action === "update") && typeof value === "object" && value !== null) {
      assertValidV2Message(value as RenderedV2Message);
      assert.ok(!("content" in value));
    }
    calls.push([action, value]);
  };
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

test("live deployment policy tightens old cards and expands approvers, channels and repository targets", async context => {
  const f = fixture(context);
  const destination = "94";
  const original = f.options.instance.selfDeploy!;
  const replacement = "/example/replacement";
  const repo = { repository: "fixture/bot", channelId };
  let policy: SelfDeployPolicy = { deploy: original, guildId, channelIds: new Map([["ops", channelId], ["new", destination]]),
    discordOperators: [operatorId], githubOperators: ["45"], selfRepository: repo };
  let preflightPath = "";
  const service = createSelfDeploy({ ...f.options, getPolicy: () => policy, knownSecrets: () => [token],
    gitRun: async (cwd, args, timeout) => {
      preflightPath = cwd;
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return cwd;
      return f.options.gitRun!(original.repoPath, args, timeout);
    } })!;
  const first = interaction();
  await service.slash(first.slash);
  assert.match(first.response(), /确认部署/);
  const stale = interaction(`self-deploy:confirm:${id}`);
  policy = { ...policy, discordOperators: [secondaryOperator], deploy: { ...original, operatorGroup: "new-team", allowedChannelAliases: ["new"] },
    githubOperators: ["46"], selfRepository: { ...repo, channelId: destination } };
  await service.button(stale.button);
  assert.match(stale.response(), /无权部署/);
  assert.deepEqual(f.kicked, []);
  const oldChannel = interaction(undefined, { user: { id: secondaryOperator, bot: false } });
  await service.slash(oldChannel.slash);
  assert.match(oldChannel.response(), /无权部署/);
  const newChannel = interaction(undefined, { user: { id: secondaryOperator, bot: false }, channelId: destination });
  policy = { ...policy, deploy: { ...policy.deploy, repoPath: replacement } };
  await service.slash(newChannel.slash);
  assert.match(newChannel.response(), /确认部署/);
  assert.equal(preflightPath, replacement);
  const input = { repository: repo.repository, number: 7, headSha: target, baseBranch: "main" };
  assert.deepEqual(await service.postMerge({ ...input, mergedById: "45" }), { offered: false, reason: "merge_actor_not_operator" });
  const offered = await service.postMerge({ ...input, mergedById: "46" });
  assert.equal(offered.offered, true);
  assert.equal(f.sent[0]?.channel, destination);
  if (!offered.offered) return;
  const approveMerge = interaction(`hg:${offered.gateId}:confirm`, { channelId: destination, user: { id: secondaryOperator, bot: false } });
  policy = { ...policy, githubOperators: [] };
  assert.equal(await service.button(approveMerge.button), true);
  assert.match(approveMerge.response(), /权限已变更/);
  assert.deepEqual(f.kicked, []);
  policy = { ...policy, githubOperators: ["46"] };
  assert.equal(await service.button(approveMerge.button), true);
  assert.deepEqual(f.kicked, [helperLabel]);
  assert.equal(f.state.jobs().at(-1)?.repoPath, replacement);
});

test("preflight verifies the canonical checkout and reports divergence or no change from the running commit", async context => {
  const f = fixture(context);
  f.modes.repoRoot = "/example/elsewhere";
  assert.match((await preview(f)).response(), /必须是仓库根目录/);
  assert.equal(f.gitCalls.some(([name]) => name === "fetch"), false);
  f.modes.repoRoot = f.options.instance.selfDeploy!.repoPath;
  f.modes.counts = "1\t2";
  assert.match((await preview(f)).response(), /无法快进/);
  f.modes.counts = "2\t0";
  assert.match((await preview(f)).response(), /无法快进/);
  f.modes.counts = "0\t0";
  f.modes.target = current;
  assert.match((await preview(f)).response(), /最新提交.*无需部署/);
  assert.ok(!f.state.readPending(id));
});

test("preflight uses the running dist manifest and rejects an invalid release", async context => {
  const dist = fixture(context, { mode: "dist", releaseId: "aaaaaaaaaaaa-fixture", sha: current, shortSha: current.slice(0, 12),
    builtAt: "2026-12-01T00:00:00.000Z", sourceRef: "origin/main", lockfileSha256: "c".repeat(64) });
  const card = await preview(dist);
  assert.ok(card.response().includes(`当前提交 \`${current.slice(0, 7)}\``));
  assert.ok(!card.response().includes(current));
  assert.equal(dist.state.readPending(id)?.currentSha, current);
  assert.ok(!dist.gitCalls.some(args => args.includes("HEAD") || args[0] === "status"));
  const invalid = fixture(context, { mode: "invalid", releaseId: null, sha: null, shortSha: null, builtAt: null, sourceRef: null, lockfileSha256: null });
  assert.match((await preview(invalid)).response(), /发布清单无效/);
  assert.equal(invalid.gitCalls.some(([name]) => name === "fetch"), false);
});

test("preview is ephemeral and redacted, and confirmation validates its format, owner, age, and one-time use", async context => {
  const f = fixture(context);
  const card = await preview(f);
  assert.deepEqual(card.calls[0], ["deferReply", { flags: MessageFlags.Ephemeral }]);
  const rendered = card.response();
  assert.equal(card.calls[1][0], "editReply");
  assertValidV2Message(card.calls[1][1] as RenderedV2Message);
  assert.ok(!rendered.includes(current) && !rendered.includes(target));
  assert.equal(f.state.readPending(id)?.targetSha, target);
  for (const expected of ["`aaaaaaa`", "`bbbbbbb`", "待更新 12 条提交", "最近 10 条", "重启前 `typecheck` 已开启", "确认部署", "取消", "REDACTED", "-# 确认将于 <t:800:R> 过期"]) {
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
  const cancelled = await click(f, `self-deploy:cancel:${id}`);
  assert.match(cancelled.response(), /已取消/);
  assert.ok(!Object.hasOwn(cancelled.calls.at(-1)![1] as object, "content"));
  assertValidV2Message(cancelled.calls.at(-1)![1] as RenderedV2Message);
  assert.ok(cancelled.response().includes("`bbbbbbb`"));
  assert.match((await click(f)).response(), /已使用/);
  await preview(f);
  f.advance(300_000);
  assert.match((await click(f, "self-deploy:confirm:000000000002")).response(), /已过期/);
  assert.deepEqual(f.state.jobs(), []);
  assert.deepEqual(f.kicked, []);
});

test("a lost preflight edit response never retries the same V2 reply with legacy content", async context => {
  const f = fixture(context);
  const slash = interaction().slash;
  const edits: unknown[] = [];
  slash.editReply = async payload => { edits.push(payload); throw new Error("lost response"); };
  await assert.rejects(f.service.slash(slash), /lost response/);
  assert.equal(edits.length, 1);
  assertValidV2Message(edits[0] as RenderedV2Message);
  assert.equal(f.state.readPending(id)?.targetSha, target);
});

test("only one confirmation queues work and a kickstart failure produces a redacted direct reply", async context => {
  const f = fixture(context);
  await preview(f);
  await preview(f);
  const [first, second, duplicate] = await Promise.all([click(f), click(f, "self-deploy:confirm:000000000002"), click(f)]);
  assert.match(first.response(), /已入队执行/);
  assert.deepEqual(first.calls.map(call => call[0]), ["deferUpdate", "editReply"]);
  assertValidV2Message(first.calls.at(-1)![1] as RenderedV2Message);
  assert.ok(first.response().includes("`bbbbbbb`"));
  assert.match(second.response(), /部署正在进行.*000000000001/);
  assert.match(duplicate.response(), /已使用|正在处理/);
  assert.deepEqual(f.kicked, [helperLabel]);
  assert.match((await preview(f)).response(), /正在进行/);
  assert.deepEqual(f.state.jobs().map(({ id, status, targetSha, currentSha, notified, preRestartTypecheck }) =>
    ({ id, status, targetSha, currentSha, notified, preRestartTypecheck })),
    [{ id, status: "queued", targetSha: target, currentSha: current, notified: false, preRestartTypecheck: true }]);
  f.advance(90_000);
  await f.service.monitor.scan();
  f.modes.kickError = true;
  await preview(f);
  const failedClick = await click(f, "self-deploy:confirm:000000000003");
  assert.match(failedClick.response(), /无法启动部署 LaunchAgent/);
  assertValidV2Message(failedClick.calls.at(-1)![1] as RenderedV2Message);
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
  assert.match(f.sent[0].text, /部署失败.*无法启动部署 LaunchAgent/s);
  assert.ok(!f.sent[0].text.includes(token));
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
      health: { healthy: true, deploy: { sha: target }, runtime: { mode: "dist", sha: target }, launchAgent: { pid: 12 } } };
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
  assert.match(f.sent[0].text, /部署成功\n健康核验通过，服务已切换至 `bbbbbbb`，无需操作。\n-# PID 11 → 12/);
  assert.ok(f.sent[0].text.endsWith(` · 发布编号 self-deploy:${goodId}`));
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

async function defaultHelperFixture(context: TestContext, outcome: "success" | "forward-timeout" | "recovery-timeout" | "target-mismatch") {
  const f = fixture(context);
  await preview(f);
  await click(f);
  f.shutdown.abort();
  const root = realpathSync(f.stateDir);
  const origin = join(root, "origin");
  const repoPath = join(root, "checkout");
  const deployRoot = join(root, "dist");
  mkdirSync(origin);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
  git(origin, "init", "-qb", "main");
  for (const file of ["package-lock.json", "discord_bot.ts", "durable_runner_child.ts", "config/control-plane.json",
    "config/schema/instance.schema.json", "prompts/fixture.md", "web/fixture.ts"]) {
    const path = join(origin, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.endsWith(".ts") ? "export {};\n" : "{}\n");
  }
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "initial");
  const currentSha = git(origin, "rev-parse", "HEAD");
  git(origin, "clone", "-q", origin, repoPath);
  git(repoPath, "switch", "-qc", "feature");
  writeFileSync(join(repoPath, "discord_bot.ts"), "invalid dirty source");
  git(origin, "commit", "--allow-empty", "-qm", "confirmed");
  const targetSha = git(origin, "rev-parse", "HEAD");
  const oldId = currentSha.slice(0, 12) + "-initial";
  const oldRelease = join(deployRoot, "releases", oldId);
  mkdirSync(oldRelease, { recursive: true });
  writeFileSync(join(oldRelease, "release.json"), JSON.stringify({ version: 1, releaseId: oldId, sha: currentSha,
    shortSha: currentSha.slice(0, 12), builtAt: "2026-12-01T00:00:00.000Z", sourceRef: "origin/main", lockfileSha256: "d".repeat(64) }));
  symlinkSync("releases/" + oldId, join(deployRoot, "current"));
  const stdoutLog = join(f.stateDir, "stdout.log");
  const stderrLog = join(f.stateDir, "stderr.log");
  writeFileSync(stdoutLog, "old service\n");
  writeFileSync(stderrLog, "");
  const job = f.state.readJob(id)!;
  // A confirmed target that no longer matches origin must fail closed instead of deploying.
  const confirmedTarget = outcome === "target-mismatch" ? "f".repeat(40) : targetSha;
  f.state.writeJob({ ...job, repoPath, deployRoot, currentSha, targetSha: confirmedTarget, stdoutLog, stderrLog });
  const previousPid = 2147483647;
  const newPid = 2147483646;
  const restoredPid = 2147483645;
  let pid = previousPid;
  const calls: string[] = [];
  const snapshots: [number, string][] = [];
  const monitorAbort = new AbortController();
  context.after(() => monitorAbort.abort());
  const monitor = createSelfDeployMonitor({ state: f.state, signal: monitorAbort.signal, now: f.now, send: f.options.send });
  const result = await runSelfDeployHelper({ stateDir: f.stateDir, now: f.now,
    async exec(file: string, args: string[], opts: { cwd?: string; timeout: number; env: NodeJS.ProcessEnv; recovery?: boolean }) {
      if (file === "git" || file === "tar" || file === process.execPath) return command(file, args, opts);
      calls.push(`${file} ${args.join(" ")}`);
      if (file === "/bin/launchctl") {
        assert.equal(opts.timeout, 10_000);
        if (args[0] === "list") return { code: 0, stdout: `${pid}\t0\t${job.launchAgentLabel}\n` };
        assert.deepEqual(args, ["kill", "SIGTERM", `gui/${process.getuid!()}/${job.launchAgentLabel}`]);
        if (opts.recovery) {
          assert.equal(pid, newPid);
          assert.equal(readlinkSync(join(deployRoot, "current")), "releases/" + oldId);
          pid = restoredPid;
        } else {
          assert.equal(pid, previousPid);
          assert.notEqual(readlinkSync(join(deployRoot, "current")), "releases/" + oldId);
          pid = newPid;
        }
        appendFileSync(stdoutLog, "discord-project-bot ready\n");
      } else {
        assert.equal(file, "npm");
        assert.equal(dirname(opts.cwd!), join(deployRoot, ".staging"));
        if (args[0] === "ci") {
          mkdirSync(join(opts.cwd!, "node_modules"));
          writeFileSync(join(opts.cwd!, "node_modules", ".package-lock.json"), "{}\n");
        }
      }
      return { code: 0, stdout: "" };
    },
    async fetcher(url: URL) {
      assert.equal(url.pathname, "/health");
      const release = JSON.parse(readFileSync(join(deployRoot, "current", "release.json"), "utf8"));
      snapshots.push([pid, release.sha]);
      const forwardTimeout = outcome !== "success" && pid === newPid;
      const recoveryTimeout = outcome === "recovery-timeout" && pid === restoredPid;
      if (forwardTimeout) {
        f.advance(90_001);
        await monitor.scan();
        assert.equal(f.state.readJob(id)?.status, "running");
        assert.equal(f.sent.length, 0);
      }
      if (recoveryTimeout) {
        f.advance(45_000);
        await monitor.scan();
        assert.equal(f.state.readJob(id)?.status, "failed");
        assert.equal(f.sent.length, 1);
      }
      return Response.json({
        ok: true, ready: true, pid: forwardTimeout || recoveryTimeout ? previousPid : pid, startedAt: 1000,
        release: { mode: "dist", ...release }, worksCount: 0, gatesCount: 0, frictionsCount: 0, runtimeVersion: 2,
      });
    },
  });
  assert.equal(git(repoPath, "rev-parse", "HEAD"), currentSha);
  assert.equal(git(repoPath, "branch", "--show-current"), "feature");
  assert.equal(git(repoPath, "status", "--porcelain"), "M discord_bot.ts");
  if (outcome === "target-mismatch") {
    assert.equal(result.status, "failed");
    assert.match(result.error, /does not match --expected-sha/);
    assert.equal(readlinkSync(join(deployRoot, "current")), "releases/" + oldId);
    assert.deepEqual(calls, []);
    assert.deepEqual(snapshots, []);
    assert.equal(pid, previousPid);
    await monitor.scan();
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /部署失败/);
  } else if (outcome !== "success") {
    const healthy = outcome === "forward-timeout";
    const summary = healthy ? `已自动回切至 ${oldId} 并通过健康核验` : `已自动回切至 ${oldId}（恢复健康尚未确认）`;
    assert.equal(result.status, "failed");
    assert.deepEqual(result.recovery, { autoRolledBack: true, restoredRelease: oldId, rollbackHealthy: healthy });
    assert.match(result.error, healthy ? /deployment deadline exceeded/ : /部署等待超时/);
    assert.ok(result.error.includes(summary));
    assert.equal(readlinkSync(join(deployRoot, "current")), "releases/" + oldId);
    assert.equal(pid, restoredPid);
    assert.deepEqual(snapshots, [[newPid, targetSha], [restoredPid, currentSha]]);
    await monitor.scan();
    assert.equal(f.sent.length, 1);
    assert.ok(f.sent[0].text.includes(summary));
  } else {
    assert.equal(result.status, "succeeded", result.error);
    assert.equal(result.previousPid, previousPid);
    assert.equal(result.newPid, newPid);
    assert.equal(result.deployedSha, targetSha);
    assert.equal(result.ranNpmCi, true);
    assert.deepEqual(calls, ["/bin/launchctl list", "npm ci", "npm run typecheck", "npm prune --omit=dev", "/bin/launchctl list",
      `/bin/launchctl kill SIGTERM gui/${process.getuid!()}/${job.launchAgentLabel}`, "/bin/launchctl list", "/bin/launchctl list"]);
  }
}

test("default helper stages the confirmed dist update without changing a dirty feature checkout", context => defaultHelperFixture(context, "success"));

test("default helper fails closed when the confirmed target no longer matches origin", context => defaultHelperFixture(context, "target-mismatch"));

test("default helper restores and verifies the previous PID and SHA when forward health exhausts the deadline", context => defaultHelperFixture(context, "forward-timeout"));

test("recovery timeout receipt identifies the restored release with health still unconfirmed", context => defaultHelperFixture(context, "recovery-timeout"));

test("timeout receipt preserves verified recovery when the monitor finishes before the helper", async context => {
  const f = fixture(context);
  await preview(f);
  await click(f);
  const release = "aaaaaaaaaaaa-fixture";
  const result = await runSelfDeployHelper({ stateDir: f.stateDir, now: f.now, async runRollout({ onRecoveryUpdate }: {
    onRecoveryUpdate: (update: { autoRolledBack: true; restoredRelease: string; rollbackHealthy: boolean }) => Promise<void>;
  }) {
    await onRecoveryUpdate({ autoRolledBack: true, restoredRelease: release, rollbackHealthy: false });
    assert.equal(f.state.readJob(id)?.recovery?.rollbackHealthy, false);
    await onRecoveryUpdate({ autoRolledBack: true, restoredRelease: release, rollbackHealthy: true });
    f.advance(135_001);
    await f.service.monitor.scan();
    await onRecoveryUpdate({ autoRolledBack: true, restoredRelease: release, rollbackHealthy: false });
    throw new VerificationError("late result");
  } });
  assert.equal(result.status, "failed");
  assert.equal(result.error, `部署等待超时，已自动回切至 ${release} 并通过健康核验`);
  assert.deepEqual(result.recovery, { autoRolledBack: true, restoredRelease: release, rollbackHealthy: true });
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0].text.includes(result.error));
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
  const options = { stateDir: f.stateDir, now: f.now, async runRollout({ onRecoveryUpdate, ...args }: Record<string, unknown>) {
    count++;
    assert.equal(typeof onRecoveryUpdate, "function");
    assert.deepEqual(args, { apply: true, baseUrl: f.options.baseUrl, label: "com.example.bot", repoRoot: "/example/checkout", deployRoot: "/example/dist",
      stdoutLog: "/example/output.log", stderrLog: "/example/error.log", verifyTypecheck: true, expectedTargetSha: target, expectedCurrentSha: current });
    assert.equal(f.state.readJob(id)?.status, "running");
    await gate.promise;
    return { applied: true, previousPid: 321, ranNpmCi: true,
      health: { healthy: true, deploy: { sha: target }, runtime: { mode: "dist", sha: target }, launchAgent: { pid: 322 } } };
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
  assert.deepEqual(f.sent[0].body.allowed_mentions, { parse: [], replied_user: false });
  assert.equal(f.sent[0].body.nonce, `self-deploy:${id}`);
  assert.equal(f.sent[0].body.enforce_nonce, true);
  assert.match(f.sent[0].text, /部署成功.*321 → 322/s);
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
      health: { healthy: true, deploy: { sha: target }, runtime: { mode: "dist", sha: target }, launchAgent: { pid: 2 } } };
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
  const monitor = createSelfDeployMonitor({ state: f.state, signal: abort.signal, async send(channel, message, options) {
    await f.options.send(channel, message, options);
    throw new Error("response lost");
  }, async find(channel, marker) {
    assert.equal(channel, channelId);
    assert.equal(marker, `self-deploy:${id}`);
    const port = createDiscordPort({ user: { id: "bot" }, rest: { async get() {
      return f.sent.map(({ body }, index) => ({ ...body, id: String(index + 1), author: { id: "bot" } }));
    } } } as unknown as Parameters<typeof createDiscordPort>[0], abort);
    return port.findByMarker!(channel, marker, f.now());
  } });
  await monitor.scan();
  assert.equal(f.state.readJob(id)?.notified, false);
  await monitor.scan();
  assert.equal(f.state.readJob(id)?.notified, true);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /部署失败/);
  assert.ok(!f.sent[0].text.includes(token));
});

test("helper rejects a healthy response when deploy or dist runtime SHA differs from confirmation", async context => {
  for (const [deploySha, runtimeSha] of [[current, target], [target, current]]) {
    const f = fixture(context);
    await preview(f);
    await click(f);
    f.shutdown.abort();
    const result = await runSelfDeployHelper({ stateDir: f.stateDir, now: f.now, async runRollout() {
      return { applied: true, previousPid: 321, ranNpmCi: true, health: { healthy: true, deploy: { sha: deploySha },
        runtime: { mode: "dist", sha: runtimeSha }, launchAgent: { pid: 322 } } };
    } });
    assert.equal(result.status, "failed");
    assert.match(result.error, /did not verify the confirmed commit/);
    assert.equal(result.deployedSha, undefined);
  }
});

test("helper records timeout when rollout finishes after the deadline before the monitor scans", async context => {
  const f = fixture(context);
  await preview(f);
  await click(f);
  f.shutdown.abort();
  const result = await runSelfDeployHelper({ stateDir: f.stateDir, now: f.now, async runRollout() {
    f.advance(90_001);
    return { applied: true, previousPid: 321, ranNpmCi: true, health: { healthy: true, deploy: { sha: target },
      runtime: { mode: "dist", sha: target }, launchAgent: { pid: 322 } } };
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
    return { applied: true, previousPid: 321, ranNpmCi: true, health: { healthy: true, deploy: { sha: target },
      runtime: { mode: "dist", sha: target }, launchAgent: { pid: 322 } } };
  } });
  f.advance(134_999);
  await f.service.monitor.scan();
  assert.equal(f.state.readJob(id)?.status, "running");
  f.advance(1);
  await f.service.monitor.scan();
  assert.match(f.sent[0].text, /部署等待超时/);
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
  assert.equal(f.sent[0].text, `### 部署失败 · \`bbbbbbb\`\n请检查 LaunchAgent 与本机日志。\n-# 发布编号 self-deploy:${id}`);
  assert.equal(f.state.readJob(id)?.notified, true);
});

const selfRepository = { repository: "fixture/discord-bot", channelId };
const merge = { repository: "fixture/discord-bot", number: 7, headSha: target, baseBranch: "main", mergedById: "45" };

function mergeFixture(context: TestContext, overrides: Partial<Parameters<typeof createSelfDeploy>[0]> = {}) {
  const f = fixture(context);
  const service = createSelfDeploy({ ...f.options, knownSecrets: () => [token], selfRepository, ...overrides })!;
  return { ...f, service };
}

test("post-merge confirmation is a hashed HumanGate card that confirms exactly like /deploy", async context => {
  const f = mergeFixture(context);
  const result = await f.service.postMerge(merge);
  assert.equal(result.offered, true);
  if (!result.offered) return;
  assert.equal(result.targetSha, target);
  assert.equal(result.gateId, mergeGateId(result.id));
  assert.equal(f.sent.length, 1);
  const card = f.sent[0];
  assert.equal(card.channel, channelId);
  assert.match(String(card.body.nonce), /^[a-f0-9]{24}$/);
  assert.ok(String(card.body.nonce).length <= 25);
  assert.equal(card.body.enforce_nonce, true);
  assert.deepEqual(card.body.allowed_mentions, { parse: [], replied_user: false });
  const rendered = JSON.stringify(card.body);
  for (const expected of [current, target, "待更新 12 条提交", `rollout --apply --expected-sha ${target}`, "合入 #7", "45 秒",
    `hg:${result.gateId}:confirm`, `hg:${result.gateId}:cancel`, "确认部署", "取消", "REDACTED"]) {
    assert.ok(rendered.includes(expected), expected);
  }
  assert.ok(!rendered.includes(token));
  const pending = f.state.readPending(result.id)!;
  assert.equal(pending.origin, "merge");
  assert.equal(pending.targetSha, target);
  assert.equal(pending.requestedBy, "github:45");
  assert.match(pending.gate!.payloadHash, /^[a-f0-9]{64}$/);
  assert.equal(f.state.readPendingByGate(result.gateId)?.id, result.id);
  // A redelivered merge webhook must not produce a second card.
  assert.deepEqual(await f.service.postMerge(merge), { offered: false, reason: "already_offered" });
  assert.equal(f.sent.length, 1);

  const outsider = interaction(`hg:${result.gateId}:confirm`, { user: { id: "999", bot: false } });
  await f.service.button(outsider.button);
  assert.match(outsider.response(), /无权部署/);
  const otherChannel = interaction(`hg:${result.gateId}:confirm`, { channelId: "99" });
  await f.service.button(otherChannel.button);
  assert.match(otherChannel.response(), /无权部署/);
  // A tampered pending record cannot pass the payload hash check.
  f.state.writePending({ ...pending, gate: { ...pending.gate!, payloadHash: "e".repeat(64) } });
  assert.match((await click(f, `hg:${result.gateId}:confirm`)).response(), /确认无效/);
  f.state.writePending(pending);
  // The /deploy button path refuses merge-origin cards, and cancel simply closes the card.
  assert.match((await click(f, `self-deploy:confirm:${result.id}`)).response(), /确认无效/);
  const cancelled = await f.service.postMerge({ ...merge, number: 8 });
  assert.equal(cancelled.offered, true);
  if (!cancelled.offered) return;
  const cancel = interaction(`hg:${cancelled.gateId}:cancel`);
  assert.equal(await f.service.button(cancel.button), true);
  assert.match(cancel.response(), /已取消/);
  assertValidV2Message(cancel.calls.at(-1)![1] as RenderedV2Message);
  assert.ok(cancel.response().includes(`hg:${cancelled.gateId}:cancel`));
  assert.equal(f.state.readPending(cancelled.id), undefined);
  assert.deepEqual(f.kicked, []);
  // Any allowlisted operator may confirm the public card; the job is identical to /deploy.
  const operator = interaction(`hg:${result.gateId}:confirm`, { user: { id: secondaryOperator, bot: false } });
  assert.equal(await f.service.button(operator.button), true);
  assert.match(operator.response(), /已入队执行/);
  assertValidV2Message(operator.calls.at(-1)![1] as RenderedV2Message);
  assert.ok(operator.response().includes(`hg:${result.gateId}:confirm`));
  assert.deepEqual(f.kicked, [helperLabel]);
  assert.deepEqual(f.state.jobs().map(({ id, status, targetSha, currentSha, requestedBy, confirmedBy, preRestartTypecheck }) =>
    ({ id, status, targetSha, currentSha, requestedBy, confirmedBy, preRestartTypecheck })),
    [{ id: result.id, status: "queued", targetSha: target, currentSha: current, requestedBy: secondaryOperator, confirmedBy: secondaryOperator, preRestartTypecheck: true }]);
  assert.equal(f.state.readPending(result.id), undefined);
  assert.equal(await f.service.button(interaction(`hg:${"f".repeat(64)}:confirm`).button), false);
});

test("post-merge cards expire after five minutes and are never offered for unmerged or unauthorized merges", async context => {
  const f = mergeFixture(context);
  assert.deepEqual(await f.service.postMerge({ ...merge, repository: "fixture/other" }), { offered: false, reason: "repository_not_self" });
  assert.deepEqual(await f.service.postMerge({ ...merge, mergedById: "999" }), { offered: false, reason: "merge_actor_not_operator" });
  assert.deepEqual(await f.service.postMerge({ ...merge, mergedById: null }), { offered: false, reason: "merge_actor_not_operator" });
  assert.deepEqual(await f.service.postMerge({ ...merge, mergedById: undefined }), { offered: false, reason: "merge_actor_not_operator" });
  f.modes.unmerged = true;
  assert.deepEqual(await f.service.postMerge(merge), { offered: false, reason: "pr_head_not_merged" });
  f.modes.unmerged = false;
  f.modes.counts = "0\t0";
  assert.deepEqual(await f.service.postMerge(merge), { offered: false, reason: "not_deployable" });
  f.modes.counts = "1\t2";
  assert.deepEqual(await f.service.postMerge(merge), { offered: false, reason: "not_deployable" });
  f.modes.counts = "0\t12";
  assert.deepEqual(await f.state.pending(), []);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(await f.service.postMerge({ ...merge, baseBranch: undefined }), { offered: false, reason: "base_branch_not_main" });
  assert.deepEqual(await f.service.postMerge({ ...merge, baseBranch: "develop" }), { offered: false, reason: "base_branch_not_main" });
  assert.deepEqual(await f.state.pending(), []);
  const noSecrets = mergeFixture(context, { knownSecrets: () => undefined });
  assert.deepEqual(await noSecrets.service.postMerge(merge), { offered: false, reason: "secrets_unavailable" });
  const unregistered = mergeFixture(context, { selfRepository: undefined });
  assert.deepEqual(await unregistered.service.postMerge(merge), { offered: false, reason: "repository_not_self" });
  const offered = await f.service.postMerge(merge);
  assert.equal(offered.offered, true);
  if (!offered.offered) return;
  f.advance(300_000);
  assert.match((await click(f, `hg:${offered.gateId}:confirm`)).response(), /已过期/);
  assert.deepEqual(f.state.jobs(), []);
  // A failed send keeps an unconfirmed delivery. A retry uses the same card and nonce.
  const base = fixture(context);
  const diagnostics: string[] = [];
  const attempts: unknown[] = [];
  const options = { ...base.options, knownSecrets: () => [token], selfRepository, onError: (message: string) => diagnostics.push(message) };
  const failing = createSelfDeploy({ ...options, async send(_channel, message, body) {
    assertValidV2Message(message);
    attempts.push(body.nonce);
    throw new Error("Discord unavailable");
  } })!;
  await assert.rejects(failing.postMerge(merge), /Discord unavailable/);
  const [pending] = base.state.pending();
  assert.equal(pending?.gate?.deliveryPending, true);
  const premature = interaction(`hg:${pending!.gate!.gateId}:confirm`);
  await failing.button(premature.button);
  assert.match(premature.response(), /待送达确认/);
  assert.deepEqual(base.kicked, []);
  const restarted = createSelfDeploy({ ...options, async send(_channel, message, body) { assertValidV2Message(message); attempts.push(body.nonce); } })!;
  assert.deepEqual(await restarted.postMerge(merge), { offered: true, id: pending!.id, gateId: pending!.gate!.gateId, targetSha: target });
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.equal(base.state.pending()[0]?.gate?.deliveryPending, undefined);
  assert.deepEqual(diagnostics, ["合入后部署确认卡发送失败"]);
});

test("concurrent merge deliveries offer one card and foreign HumanGate buttons pass through untouched", async context => {
  const f = mergeFixture(context);
  const gate = Promise.withResolvers<void>();
  // Hold both calls inside preflight so they race past the synchronous checks together.
  const gitRun = f.options.gitRun!;
  const racing = createSelfDeploy({ ...f.options, knownSecrets: () => [token], selfRepository,
    async gitRun(cwd, args, timeout) { await gate.promise; return gitRun(cwd, args, timeout); } })!;
  const first = racing.postMerge(merge);
  const second = racing.postMerge(merge);
  gate.resolve();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map(result => result.offered), [true, false]);
  assert.deepEqual(results[1], { offered: false, reason: "already_pending" });
  assert.equal(f.sent.length, 1);
  assert.equal(f.state.pending().length, 1);
  // A later call for the same PR is still deduplicated by the durable pending record.
  assert.deepEqual(await racing.postMerge(merge), { offered: false, reason: "already_offered" });

  const foreign = interaction(`hg:${"c".repeat(64)}:approve`);
  assert.equal(await f.service.button(foreign.button), false);
  assert.deepEqual(foreign.calls, []);
  const foreignCancel = interaction(`hg:${mergeGateId("000000000009")}:cancel`);
  assert.equal(await f.service.button(foreignCancel.button), false);
  assert.deepEqual(foreignCancel.calls, []);
  // Only a gate actually issued here receives a reply.
  const other = createSelfDeploy({ ...f.options, knownSecrets: () => [token], selfRepository, stateDir: f.stateDir })!;
  const offered = await other.postMerge({ ...merge, number: 9 });
  assert.equal(offered.offered, true);
  if (!offered.offered) return;
  f.advance(300_000);
  assert.match((await click(f, `hg:${offered.gateId}:confirm`)).response(), /已过期/);
});

test("two clicks on one merge card settle it once and later clicks on a settled card are answered", async context => {
  const f = mergeFixture(context);
  const last = (i: ReturnType<typeof interaction>) => String(i.response());
  const offered = await f.service.postMerge(merge);
  assert.equal(offered.offered, true);
  if (!offered.offered) return;
  const cancels = [interaction(`hg:${offered.gateId}:cancel`), interaction(`hg:${offered.gateId}:cancel`)];
  assert.deepEqual(await Promise.all(cancels.map(i => f.service.button(i.button))), [true, true]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.state.readPending(offered.id), undefined);
  assert.deepEqual(cancels.map(last).map(text => [/已取消部署/.test(text), /正在处理/.test(text)]), [[true, false], [false, true]]);
  for (const i of cancels) assert.equal(await f.service.button(i.button), true);
  assert.match(last(cancels[1]!), /已使用或已取消/);

  // Concurrent confirm clicks queue exactly one job and kick the helper once.
  f.modes.counts = "0\t1";
  const confirmed = await f.service.postMerge({ ...merge, number: 10 });
  assert.equal(confirmed.offered, true);
  if (!confirmed.offered) return;
  const confirms = [interaction(`hg:${confirmed.gateId}:confirm`), interaction(`hg:${confirmed.gateId}:confirm`)];
  assert.deepEqual(await Promise.all(confirms.map(i => f.service.button(i.button))), [true, true]);
  assert.deepEqual(f.kicked, [helperLabel]);
  assert.equal(f.state.jobs().length, 1);
  assert.deepEqual(confirms.map(last).map(text => [/已入队执行/.test(text), /正在处理/.test(text)]).sort(), [[false, true], [true, false]]);
  assert.equal(await f.service.button(confirms[0]!.button), true);
  assert.match(last(confirms[0]!), /已使用或已取消/);

  // An expired card answers both the first and the second click; foreign gates are untouched.
  f.state.writeJob({ ...f.state.jobs()[0]!, status: "failed", error: "synthetic", finishedAt: f.now(), notified: true });
  const expired = await f.service.postMerge({ ...merge, number: 11 });
  assert.equal(expired.offered, true);
  if (!expired.offered) return;
  f.advance(300_000);
  const late = interaction(`hg:${expired.gateId}:confirm`);
  assert.equal(await f.service.button(late.button), true);
  assert.match(last(late), /已过期/);
  assert.equal(await f.service.button(late.button), true);
  assert.match(last(late), /已过期/);
  assert.equal(f.state.jobs().length, 1);
  assert.equal(f.kicked.length, 1);
  const foreign = interaction(`hg:${"e".repeat(64)}:confirm`);
  assert.equal(await f.service.button(foreign.button), false);
  assert.deepEqual(foreign.calls, []);
  // Concurrent clicks on a /deploy card likewise settle once.
  f.advance(300_000);
  await preview(f);
  const pendingId = f.state.pending().at(-1)!.id;
  const clicks = [interaction(`self-deploy:confirm:${pendingId}`), interaction(`self-deploy:confirm:${pendingId}`)];
  assert.deepEqual(await Promise.all(clicks.map(i => f.service.button(i.button))), [true, true]);
  assert.equal(f.state.jobs().length, 2);
  assert.ok(clicks.map(last).some(text => /正在处理/.test(text)));
});


test("merge-card journal is durable before posting and reconciles the Discord receipt after a crash", async context => {
  const base = fixture(context);
  const journals: { sent: boolean; messageId?: string; nonce: string }[] = [];
  const nonces: string[] = [];
  const config = { ...base.options, knownSecrets: () => [token], selfRepository,
    async send(_channel: string, message: RenderedV2Message, body: { nonce: string }) {
      assertValidV2Message(message);
      const pending = base.state.pending()[0];
      assert.equal(pending?.gate?.deliveryPending, true);
      assert.equal(journals.at(-1)?.sent, false);
      assert.equal(pending?.gate?.nonce, journals.at(-1)?.nonce);
      assert.ok(typeof body.nonce === "string" && body.nonce.length <= 25);
      nonces.push(body.nonce);
      return { id: "discord-confirmation-42" };
    } };
  await assert.rejects(createSelfDeploy(config)!.postMerge(merge, offer => {
    if (offer.sent) throw new Error("simulated failure after Discord ack, before ledger update");
    journals.push(offer);
  }), /after Discord ack/);
  assert.equal(base.state.pending()[0]?.gate?.messageId, "discord-confirmation-42");
  assert.deepEqual(await createSelfDeploy(config)!.postMerge(merge, offer => journals.push(offer)), { offered: false, reason: "already_offered" });
  assert.equal(nonces.length, 1);
  assert.deepEqual(journals.map(offer => [offer.sent, offer.messageId, offer.nonce]), [
    [false, undefined, nonces[0]], [true, "discord-confirmation-42", nonces[0]],
  ]);
});
