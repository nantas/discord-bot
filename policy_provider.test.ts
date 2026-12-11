import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { inspect } from "node:util";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PolicyProvider } from "./policy_provider.ts";

const guild = "123456789012345678";
const projectChannel = "123456789012345679";
const otherChannel = "123456789012345680";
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
  writeJson(join(builtinConfigDir, "workflows", "alpha.json"), workflow("owner/alpha", alphaRoot, "project"));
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
  assert.deepEqual(policy.channels.get(projectChannel), ["owner/alpha"]);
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
  assert.deepEqual(result.policy.channels.get(otherChannel), ["owner/beta"]);
  assert.equal(provider.resolveRepoForChannel(otherChannel)?.repository, "owner/beta");
  assert.equal(provider.resolveRepoForChannel(projectChannel, "Owner/Beta"), undefined, "a hint bound to another channel is refused");
  assert.equal(provider.resolveRepoForChannel(projectChannel, "gamma")?.repository, "gamma", "an unbound registry repo is reachable with a hint");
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
