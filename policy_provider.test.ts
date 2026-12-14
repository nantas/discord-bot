import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { inspect } from "node:util";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PolicyProvider } from "./policy_provider.ts";

const guild = "123456789012345678";
const projectChannel = "123456789012345679";
const otherChannel = "123456789012345680";
const topicChannel = "123456789012345681";
const closedTopicChannel = "123456789012345682";
const opsChannel = "123456789012345683";
const opsUser = "1001";
const betaUser = "999";
const fakeSecrets: NodeJS.ProcessEnv = {
  S_RELAY: "relay-secret-0123456789", S_DISCORD: "discord-secret-0123456789", S_MAGPIE: "magpie-secret-0123456789",
};

/** Synthetic instance, built-in config layer and registry under one private temporary directory. */
function fixture(context: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "policy-provider-"));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  const instanceDir = join(base, "instance");
  mkdirSync(instanceDir, { mode: 0o700 });
  const builtinConfigDir = join(base, "code", "config");
  const trustedRoot = join(base, "trusted");
  const alphaRoot = join(trustedRoot, "alpha");
  const betaRoot = join(trustedRoot, "beta");
  const gammaRoot = join(trustedRoot, "gamma");
  for (const root of [alphaRoot, betaRoot, gammaRoot]) mkdirSync(root, { recursive: true });
  const instancePath = join(instanceDir, "settings.local.json");
  const registryPath = join(instanceDir, "repo_registry.json");
  const instance = {
    version: 1,
    stateDir: join(instanceDir, "state"),
    trustedRoots: [trustedRoot],
    githubApps: { executor: { ghProfile: "local-agent" }, reviewer: { ghProfile: "grok-bot" } },
    approverGroups: {
      maintainers: { discordUserIds: [guild], githubUserIds: ["42"] },
      observers: { discordUserIds: ["999"], githubUserIds: ["7"] },
    },
    relay: { baseUrl: "https://relay.example.test/", consumerId: "unit", secretRef: "env:S_RELAY" },
    discord: { guildId: guild, channelIds: { project: projectChannel, other: otherChannel }, secretRef: "env:S_DISCORD" },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "group/fake", secretRef: "env:S_MAGPIE" },
    web: {},
  };
  const controlPlane = {
    version: 1,
    discordPresentation: { mode: "channel", timezone: "Asia/Shanghai", hourlyThreads: { enabled: false } },
    webListener: { host: "127.0.0.1", port: 5432 },
    transaction: { maxConcurrentTransactions: 2, leaseSeconds: 60, heartbeatSeconds: 15, dispatchTimeoutSeconds: 120 },
    relayTransport: "sse",
  };
  const workflow = (repository: string, repoRoot: string, discordChannel: string) => ({
    version: 2, repository, repoRoot, discordChannel,
    approval: { approverGroup: "maintainers", discord: true, github: true },
    serviceIdentity: { actorId: "discord-bot", githubApp: "executor" },
    routing: { defaultRoute: "notice" },
  });
  const writeJson = (path: string, value: unknown, mode?: number) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(value), mode === undefined ? undefined : { mode });
  };
  mkdirSync(join(builtinConfigDir, "workflows"), { recursive: true });
  writeJson(join(builtinConfigDir, "control-plane.json"), controlPlane);
  writeJson(join(instanceDir, "workflows", "alpha.json"), workflow("owner/alpha", alphaRoot, "project"));
  writeJson(instancePath, instance, 0o600);
  const env = { ...fakeSecrets };
  const options = { instancePath, registryPath, builtinConfigDir, env };
  return { base, instanceDir, instancePath, registryPath, builtinConfigDir, alphaRoot, betaRoot, gammaRoot, instance, workflow, writeJson, options, env };
}

test("the first snapshot aggregates workflows, channels, approvers, services and secrets", async context => {
  const f = fixture(context);
  const provider = await PolicyProvider.create({ ...f.options, herdr: { pollSeconds: 5 } });
  const policy = provider.current();
  assert.deepEqual([...policy.repos.keys()], ["owner/alpha"]);
  assert.equal(policy.repos.get("owner/alpha")?.source, "workflow");
  assert.equal(policy.repos.get("owner/alpha")?.channelId, projectChannel);
  assert.equal(policy.repos.get("owner/alpha")?.baseBranch, null);
  assert.deepEqual(provider.resolveChannelBinding(projectChannel), {
    kind: "repo", channelId: projectChannel, alias: "project", repo: "owner/alpha", role: "primary",
    approverGroup: "maintainers", triggerMode: "all_authorized", dailyCutoffHourLocal: 4, allowCrossRepoRead: true,
  });
  assert.equal(provider.resolvePrimaryChannelForRepo("Owner/Alpha"), policy.channels.get(projectChannel));
  assert.deepEqual([...policy.workflows.map(workflow => workflow.repository)], ["owner/alpha"]);
  assert.equal(provider.isDiscordApprover(guild), true);
  assert.equal(provider.isDiscordApprover("999", "maintainers"), false);
  assert.equal(provider.isDiscordApprover("999", "observers"), true);
  assert.equal(provider.isGithubApprover("7"), true);
  assert.equal(provider.isGithubApprover("7", "maintainers"), false);
  assert.equal(provider.isGithubApprover("8", "missing"), false);
  assert.equal(policy.relay.baseUrl, "https://relay.example.test/");
  assert.equal(policy.github.get("executor")?.ghProfile, "local-agent");
  assert.equal(policy.discord.guildId, guild);
  assert.equal(policy.magpie.model, "group/fake");
  assert.equal(policy.selfDeploy, null);
  assert.deepEqual(policy.herdr, { hcBin: "hc", piBin: "pi", pollSeconds: 5 });
  assert.deepEqual([...provider.knownSecrets()].sort(), ["discord-secret-0123456789", "magpie-secret-0123456789", "relay-secret-0123456789"]);
  assert.equal(provider.resolveRepoForChannel(projectChannel)?.repository, "owner/alpha");
  assert.ok(Object.isFrozen(policy) && Object.isFrozen(policy.repos.get("owner/alpha")));
});

function multiChannelFixture(context: TestContext) {
  const f = fixture(context);
  const alphaFile = join(f.instanceDir, "workflows", "alpha.json");
  const betaFile = join(f.instanceDir, "workflows", "beta.json");
  const instance = { ...f.instance,
    approverGroups: { ...f.instance.approverGroups, operators: { discordUserIds: [opsUser], githubUserIds: ["8"] } },
    discord: { ...f.instance.discord, channelIds: { ...f.instance.discord.channelIds, topic: topicChannel,
      closed: closedTopicChannel, ops: opsChannel, alternate: projectChannel }, opsChannels: { ops: { operatorGroup: "operators" } } },
  };
  const { discordChannel: _legacy, ...alphaBase } = f.workflow("Owner/Alpha", f.alphaRoot, "project");
  const alpha = { ...alphaBase, discordChannels: [{ alias: "topic", role: "topic", triggerMode: "mention_only", dailyCutoffHourLocal: 23 },
    { alias: "project", role: "primary" }, { alias: "closed", role: "topic", allowCrossRepoRead: false }] };
  const beta = { ...f.workflow("owner/beta", f.betaRoot, "other"),
    approval: { approverGroup: "observers", discord: true, github: true } };
  f.writeJson(f.instancePath, instance);
  f.writeJson(alphaFile, alpha);
  f.writeJson(betaFile, beta);
  return { ...f, instance, alphaFile, betaFile, alpha, beta };
}

test("one primary, two topics and global ops resolve with strict single-repo writes", async context => {
  const f = multiChannelFixture(context);
  const provider = await PolicyProvider.create(f.options);
  assert.equal(provider.resolvePrimaryChannelForRepo("OWNER/ALPHA")?.channelId, projectChannel);
  assert.equal(provider.resolvePrimaryChannelForRepo("owner/missing"), undefined);
  assert.equal(provider.resolveRepoForChannel(topicChannel, "OWNER/ALPHA")?.repository, "owner/alpha");
  assert.equal(provider.resolveRepoForChannel(opsChannel), undefined);
  assert.deepEqual(provider.resolveChannelBinding(topicChannel), {
    kind: "repo", alias: "topic", channelId: topicChannel, repo: "owner/alpha", role: "topic", approverGroup: "maintainers",
    triggerMode: "mention_only", dailyCutoffHourLocal: 23, allowCrossRepoRead: true,
  });
  assert.deepEqual(provider.resolveChannelBinding(opsChannel), {
    kind: "ops", alias: "ops", channelId: opsChannel, operatorGroup: "operators", triggerMode: "all_authorized", dailyCutoffHourLocal: 4,
  });
  assert.equal(provider.resolveChannelBinding("123"), undefined);
  const matrix = [
    [opsUser, opsChannel, "Owner/Alpha", true, false],
    [opsUser, opsChannel, "owner/beta", true, false],
    [betaUser, opsChannel, "owner/beta", true, false],
    [betaUser, opsChannel, "owner/alpha", false, false],
    ["1234", opsChannel, "owner/beta", false, false],
    [betaUser, projectChannel, "owner/beta", true, false],
    [opsUser, topicChannel, "owner/beta", true, false],
    [guild, topicChannel, "OWNER/ALPHA", true, true],
    [betaUser, topicChannel, "owner/alpha", false, false],
    [guild, projectChannel, "owner/beta", false, false],
    [betaUser, closedTopicChannel, "owner/beta", false, false],
    [opsUser, closedTopicChannel, "owner/beta", false, false],
    [guild, closedTopicChannel, "owner/alpha", true, true],
    [betaUser, otherChannel, "owner/beta", true, true],
    [guild, "789", "owner/alpha", false, false],
    [opsUser, opsChannel, "owner/missing", false, false],
  ] as const;
  for (const [user, channel, repo, read, write] of matrix) {
    const parent = provider.resolveChannelBinding(channel);
    const binding = parent?.kind === "repo" ? { ...parent, channelId: "998", role: "topic" as const, parentChannelId: channel, isThread: true as const } : parent;
    assert.equal(provider.isAuthorizedForBinding(user, binding), provider.isAuthorizedInChannel(user, channel));
    assert.equal(provider.canReadRepoForBinding(user, binding, repo), read);
    assert.equal(provider.canWriteRepoForBinding(user, binding, repo), write);
    assert.equal(provider.canReadRepoInChannel(user, channel, repo), read, `${user} reading ${repo} from ${channel}`);
    assert.equal(provider.canWriteRepoInChannel(user, channel, repo), write, `${user} writing ${repo} from ${channel}`);
  }
});

test("reload publishes discovery diagnostics atomically with the effective workflows", async context => {
  const f = fixture(context);
  const provider = await PolicyProvider.create(f.options);
  assert.equal(provider.current().workflowDiscoveryMode, "directory");
  assert.deepEqual(provider.current().ignoredInstanceWorkflowFiles, []);
  const selected = join(f.instanceDir, "workflows", "active.json");
  f.writeJson(selected, f.workflow("owner/beta", f.betaRoot, "other"));
  f.writeJson(join(f.instanceDir, "workflows", "ignored.json"), {});
  f.writeJson(f.instancePath, { ...f.instance, workflowConfigs: [selected] });
  const result = await provider.reload();
  assert.ok(result.ok);
  assert.equal(result.policy.workflowDiscoveryMode, "explicit");
  assert.deepEqual(result.policy.ignoredInstanceWorkflowFiles, ["alpha.json", "ignored.json"]);
  assert.ok(Object.isFrozen(result.policy.ignoredInstanceWorkflowFiles));
  assert.deepEqual([...result.policy.repos.keys()], ["owner/beta"]);
  f.writeJson(f.instancePath, f.instance);
  assert.equal((await provider.reload()).ok, false);
  assert.equal(provider.current(), result.policy);
});

test("invalid channel ownership and primary cardinality reject creation and keep the last valid reload", async context => {
  const f = multiChannelFixture(context);
  const provider = await PolicyProvider.create(f.options);
  const before = provider.current();
  const conflict = /Discord 频道 ID 或别名存在重复绑定/;
  const primary = /至多声明一个 primary/;
  const cases = [
    [f.betaFile, f.beta, { ...f.beta, discordChannel: "project" }, conflict],
    [f.betaFile, f.beta, { ...f.beta, discordChannel: "alternate" }, conflict],
    [f.betaFile, f.beta, { ...f.beta, discordChannel: "ops" }, conflict],
    [f.instancePath, f.instance, { ...f.instance, discord: { ...f.instance.discord,
      opsChannels: { alternate: { operatorGroup: "operators" } } } }, conflict],
    [f.alphaFile, f.alpha, { ...f.alpha, discordChannels: [{ alias: "project", role: "primary" }, { alias: "topic", role: "primary" }] }, primary],
  ] as const;
  for (const [path, valid, invalid, expected] of cases) {
    f.writeJson(path, invalid);
    await assert.rejects(() => PolicyProvider.create(f.options), expected);
    const result = await provider.reload();
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, expected);
    assert.equal(result.policy, before);
    assert.equal(provider.current(), before);
    f.writeJson(path, valid);
  }
  f.writeJson(f.alphaFile, { ...f.alpha, discordChannels: [{ alias: "project", role: "topic" }] });
  assert.equal((await provider.reload()).ok, true);
  assert.equal(provider.current().repos.get("owner/alpha")?.channelId, null);
});

test("secrets never leak into serialized snapshots or inspection output", async context => {
  const f = fixture(context);
  const provider = await PolicyProvider.create(f.options);
  const policy = provider.current();
  const json = JSON.stringify(policy);
  for (const secret of Object.values(fakeSecrets)) assert.ok(!json.includes(secret!), secret);
  assert.ok(!inspect(policy).includes("discord-secret-0123456789"));
  assert.ok(!inspect(policy, { depth: 6 }).includes("relay-secret"));
  assert.ok(!String(policy).includes("magpie-secret"));
  assert.deepEqual(Object.keys(policy).includes("knownSecrets"), false);
});

test("reload hot-adds a workflow layer entry and a registry entry without restarting", async context => {
  const f = fixture(context);
  f.writeJson(f.registryPath, { repos: { alpha: { path: f.alphaRoot }, gamma: { path: f.gammaRoot }, off: { path: join(f.base, "off"), bot: false } } });
  mkdirSync(join(f.base, "off"));
  const provider = await PolicyProvider.create(f.options);
  assert.equal(provider.current().repos.get("owner/alpha")?.source, "workflow+registry");
  assert.equal(provider.current().repos.get("owner/alpha")?.registryId, "alpha");
  assert.equal(provider.current().repos.get("gamma")?.source, "registry");
  assert.equal(provider.current().repos.get("gamma")?.channelId, null);
  assert.equal(provider.current().repos.has("off"), false, "bot: false entries are not dispatchable");

  f.writeJson(join(f.instanceDir, "workflows", "beta.json"), f.workflow("owner/beta", f.betaRoot, "other"));
  const result = await provider.reload();
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.policy, provider.current());
  assert.equal(result.reloadedAt, result.policy.loadedAt);
  assert.deepEqual([...result.policy.repos.keys()].sort(), ["gamma", "owner/alpha", "owner/beta"]);
  assert.equal(result.policy.channels.get(otherChannel), provider.resolvePrimaryChannelForRepo("owner/beta"));
  assert.equal(provider.resolveRepoForChannel(otherChannel)?.repository, "owner/beta");
  assert.equal(provider.resolveRepoForChannel(projectChannel, "Owner/Beta"), undefined, "a hint bound to another channel is refused");
  assert.equal(provider.resolveRepoForChannel(projectChannel, "gamma"), undefined, "registry discovery does not grant a channel write binding");
  assert.equal(provider.resolveRepoForChannel(projectChannel, "nope"), undefined);
  assert.deepEqual([...result.policy.workflows.map(workflow => workflow.repository)].sort(), ["owner/alpha", "owner/beta"]);
});

test("an invalid configuration keeps the previous snapshot and reports a redacted error", async context => {
  const f = fixture(context);
  const provider = await PolicyProvider.create(f.options);
  const before = provider.current();

  f.writeJson(f.instancePath, { ...f.instance, DISCORD_BOT_TOKEN: "oops" }, 0o600);
  const broken = await provider.reload();
  assert.equal(broken.ok, false);
  if (broken.ok) return;
  assert.equal(broken.policy, before);
  assert.ok(broken.error.length > 0);
  assert.ok(!broken.error.includes("secret"), broken.error);
  assert.equal(provider.current(), before);
  assert.equal(provider.resolveRepoForChannel(projectChannel)?.repository, "owner/alpha");

  f.writeJson(f.registryPath, { repos: { bad: { path: "relative/path" } } });
  f.writeJson(f.instancePath, f.instance, 0o600);
  const badRegistry = await provider.reload();
  assert.equal(badRegistry.ok, false);
  if (badRegistry.ok) return;
  assert.equal(badRegistry.policy, before);
  assert.match(badRegistry.error, /registry_invalid/);

  f.writeJson(f.registryPath, { repos: {} });
  const fixed = await provider.reload();
  assert.equal(fixed.ok, true);
  if (!fixed.ok) return;
  assert.notEqual(fixed.policy, before);
  assert.ok(fixed.policy.loadedAt >= before.loadedAt);
});

test("an unresolved required secret fails the load instead of producing an unusable policy", async context => {
  const f = fixture(context);
  const failed = await PolicyProvider.create({ ...f.options, env: { S_DISCORD: "x", S_MAGPIE: "y" } }).catch((error: Error) => error.message);
  assert.match(String(failed), /^policy_initial_load_failed: /);
  assert.ok(!String(failed).includes("secret-0123456789"));

  const provider = await PolicyProvider.create(f.options);
  const before = provider.current();
  f.env.S_RELAY = "";
  const result = await provider.reload();
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.policy, before);
  assert.equal(provider.current(), before);
  f.env.S_RELAY = "relay-secret-0123456789";
  assert.equal((await provider.reload()).ok, true);
  assert.ok(provider.knownSecrets().includes("relay-secret-0123456789"));
});

test("concurrent reloads are serialized and the last successful snapshot wins", async context => {
  const f = fixture(context);
  const provider = await PolicyProvider.create(f.options);
  f.writeJson(join(f.instanceDir, "workflows", "beta.json"), f.workflow("owner/beta", f.betaRoot, "other"));
  const [first, second] = await Promise.all([provider.reload(), provider.reload()]);
  assert.equal(first.ok && second.ok, true);
  assert.ok(provider.current().repos.has("owner/beta"));
  await assert.rejects(PolicyProvider.create({ ...f.options, instancePath: "relative/path" }), /policy_instance_path_must_be_absolute/);
});

test("managed binding reload changes primary and atomically retains the last valid policy", async context => {
  const f = fixture(context);
  const provider = await PolicyProvider.create(f.options);
  const path = join(f.instanceDir, "channels.override.json");
  f.writeJson(path, { version: 1, unboundChannelIds: [projectChannel], channelIds: { replacement: topicChannel },
    repoChannels: { [topicChannel]: { repo: "owner/alpha", alias: "replacement", role: "primary" } } });
  assert.ok((await provider.reload()).ok);
  const current = provider.current();
  assert.equal(current.workflowDiscoveryMode, "directory");
  assert.deepEqual(current.ignoredInstanceWorkflowFiles, []);
  assert.equal(provider.resolvePrimaryChannelForRepo("owner/alpha")?.channelId, topicChannel);
  assert.equal(provider.resolveChannelBinding(projectChannel), undefined);
  f.writeJson(path, { version: 1, repoChannels: { [otherChannel]: { repo: "owner/alpha", alias: "other", role: "primary" } } });
  assert.equal((await provider.reload()).ok, false);
  assert.equal(provider.current(), current);
  f.writeJson(path, { version: 1, unboundChannelIds: [projectChannel] });
  assert.ok((await provider.reload()).ok);
  assert.equal(provider.current().repos.get("owner/alpha")?.channelId, null);
  assert.equal(provider.current().workflows[0].discordChannel, undefined);
});

test("workflowless registry bindings enforce trust, registered groups and per-channel read/write boundaries", async context => {
  const f = fixture(context);
  const provider = await PolicyProvider.create(f.options);
  const path = join(f.instanceDir, "channels.override.json");
  const channel = { repo: "local", alias: "other", role: "topic", approverGroup: "observers" };
  const layer = { version: 1, repoChannels: { [otherChannel]: channel } };
  f.writeJson(path, layer);
  const before = provider.current();
  for (const repos of [{}, { local: { path: f.betaRoot, bot: false } }, { local: { path: f.instanceDir } }]) {
    f.writeJson(f.registryPath, { repos });
    assert.equal((await provider.reload()).ok, false);
    assert.equal(provider.current(), before);
  }
  f.writeJson(f.registryPath, { repos: { local: { path: f.betaRoot } } });
  for (const approverGroup of [undefined, "unknown"]) {
    f.writeJson(path, { ...layer, repoChannels: { [otherChannel]: { ...channel, approverGroup } } });
    assert.equal((await provider.reload()).ok, false);
  }
  f.writeJson(path, { ...layer, channelOverrides: { [projectChannel]: { approverGroup: "observers" } } });
  assert.ok((await provider.reload()).ok);
  assert.equal(provider.current().repos.get("local")?.channelId, null);
  assert.equal(provider.canWriteRepoInChannel("999", otherChannel, "local"), true);
  assert.equal(provider.canReadRepoInChannel("999", otherChannel, "owner/alpha"), true);
  assert.equal(provider.canWriteRepoInChannel("999", otherChannel, "owner/alpha"), false);
  const file = provider.current().workflowFiles.get("owner/alpha")!;
  const staged = provider.preview(new Map([[file, null], [realpathSync(path), JSON.stringify(layer)]]));
  assert.equal(staged.workflows.length, 0);
  assert.equal(provider.current().workflows.length, 1);
});
