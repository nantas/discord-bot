import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { readNativeConfig } from "./native_config.ts";

const guild = "123456789012345678";
const projectChannel = "123456789012345679";
const otherChannel = "123456789012345680";

/**
 * Discovery fixtures never touch the real instance. Every synthetic file lives under a private
 * temporary directory, and the instance file stays a 0600 regular file in a 0700 directory.
 */
function fixture(context: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "discord-config-discovery-"));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  const instanceDir = join(base, "instance");
  mkdirSync(instanceDir, { mode: 0o700 });
  const builtinConfigDir = join(base, "code", "config");
  const trustedRoot = join(base, "trusted");
  const alphaRoot = join(trustedRoot, "alpha");
  const betaRoot = join(trustedRoot, "beta");
  for (const root of [alphaRoot, betaRoot]) {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "SKILL.md"), "synthetic skill");
  }
  const instancePath = join(instanceDir, "settings.local.json");

  const instance = {
    version: 1,
    trustedRoots: [trustedRoot],
    githubApps: { executor: { ghProfile: "local-agent" }, reviewer: { ghProfile: "grok-bot" } },
    approverGroups: { maintainers: { discordUserIds: [guild], githubUserIds: ["42"] } },
    relay: { baseUrl: "https://relay.example.test/", consumerId: "unit", secretRef: "env:C1_RELAY" },
    discord: { guildId: guild, channelIds: { project: projectChannel, other: otherChannel }, secretRef: "env:C1_DISCORD" },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "group/fake", secretRef: "env:C1_MAGPIE" },
    web: {},
  };
  const controlPlane = {
    version: 1,
    discordPresentation: { mode: "channel", timezone: "Asia/Shanghai", hourlyThreads: { enabled: false } },
    webListener: { host: "127.0.0.1", port: 5432 },
    transaction: { maxConcurrentTransactions: 2, leaseSeconds: 60, heartbeatSeconds: 15, dispatchTimeoutSeconds: 120 },
    relayTransport: "sse",
  };
  function workflow(repository: string, repoRoot: string, discordChannel: string) {
    return {
      version: 2, repository, repoRoot, discordChannel,
      approval: { approverGroup: "maintainers", discord: true, github: true },
      serviceIdentity: { actorId: "discord-bot", githubApp: "executor" },
      routing: { defaultRoute: "notice" },
    };
  }
  function writeJson(path: string, value: unknown, mode?: number) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value), mode === undefined ? undefined : { mode });
  }
  function save() {
    writeFileSync(instancePath, JSON.stringify(instance), { mode: 0o600 });
  }
  mkdirSync(join(builtinConfigDir, "workflows"), { recursive: true });
  writeJson(join(builtinConfigDir, "control-plane.json"), controlPlane);
  writeJson(join(instanceDir, "workflows", "alpha.json"), workflow("owner/alpha", alphaRoot, "project"));
  save();
  return {
    base, instanceDir, builtinConfigDir, instancePath, trustedRoot, alphaRoot, betaRoot,
    instance, controlPlane, workflow, writeJson, save,
    localDir: (path: string) => join(instanceDir, path),
    builtinDir: (path: string) => join(builtinConfigDir, path),
  };
}

test("discovers instance workflows and built-in global defaults by directory convention", context => {
  const f = fixture(context);
  f.writeJson(join(f.instanceDir, "control-plane.local.json"), {
    objectReconcileSeconds: 600,
    transaction: { leaseSeconds: 90, heartbeatSeconds: 20 },
    channels: { project: { triggerMode: "mention_only", dailyCutoffHourLocal: 0 } },
    discordPresentation: { hourlyThreads: { enabled: true } },
  });
  f.writeJson(join(f.instanceDir, "workflows", "beta.json"), f.workflow("owner/beta", f.betaRoot, "other"));

  const config = readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir });
  const canonicalInstanceDir = realpathSync(f.instanceDir);
  const canonicalBuiltinDir = realpathSync(f.builtinConfigDir);

  assert.equal(config.workflowDiscoveryMode, "directory");
  assert.deepEqual(config.ignoredInstanceWorkflowFiles, []);
  assert.equal(config.instance.stateDir, join(canonicalInstanceDir, "state"));
  assert.equal(config.instance.globalConfig, join(canonicalBuiltinDir, "control-plane.json"));
  // Nested object merge: the local layer only overrides the fields it names.
  assert.equal(config.global.objectReconcileSeconds, 600);
  const { transaction } = config.global;
  assert.equal(transaction.maxConcurrentTransactions, 2);
  assert.equal(transaction.leaseSeconds, 90);
  assert.equal(transaction.heartbeatSeconds, 20);
  assert.equal(transaction.dispatchTimeoutSeconds, 120);
  assert.equal(config.global.discordPresentation.timezone, "Asia/Shanghai");
  assert.equal(Object.hasOwn(config.global.discordPresentation, "hourlyThreads"), false);
  assert.deepEqual(config.channelBindings.get(projectChannel), {
    kind: "repo", channelId: projectChannel, alias: "project", repo: "owner/alpha", role: "primary",
    approverGroup: "maintainers", triggerMode: "mention_only", dailyCutoffHourLocal: 0, allowCrossRepoRead: true,
  });
  assert.deepEqual([...config.v2Workflows.keys()].sort(), ["owner/alpha", "owner/beta"]);
  assert.equal(config.v2Workflows.get("owner/alpha")?.repoRoot, realpathSync.native(f.alphaRoot));
  assert.equal(config.v2Workflows.get("owner/beta")?.repoRoot, realpathSync.native(f.betaRoot));
  assert.equal(config.v2Workflows.get("owner/beta")?.discordChannel, "other");
  assert.deepEqual(config.instance.workflowConfigs, [
    join(canonicalInstanceDir, "workflows", "alpha.json"),
    join(canonicalInstanceDir, "workflows", "beta.json"),
  ]);
});

test("rejects invalid channel options and unknown operations groups", context => {
  const f = fixture(context);
  const load = () => readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir });
  const file = f.localDir("control-plane.local.json");
  for (const [options, expected] of [
    [{ dailyCutoffHourLocal: -1 }, /dailyCutoffHourLocal/], [{ dailyCutoffHourLocal: 24 }, /dailyCutoffHourLocal/],
    [{ dailyCutoffHourLocal: 4.5 }, /dailyCutoffHourLocal/], [{ triggerMode: "always" }, /triggerMode/],
    [{ allowCrossRepoRead: "false" }, /allowCrossRepoRead/],
  ] as const) {
    f.writeJson(file, { channels: { project: options } });
    assert.throws(load, expected);
  }
  rmSync(file);
  const writeOps = (opsChannels: object) => f.writeJson(f.instancePath, { ...f.instance, discord: { ...f.instance.discord, opsChannels } });
  writeOps({ absent: { operatorGroup: "maintainers" } });
  assert.throws(load, /未登记的 Discord 频道/);
  writeOps({ other: { operatorGroup: "absent" } });
  assert.throws(load, /未登记的运维组/);
  writeOps({ other: { operatorGroup: "maintainers", triggerMode: "mention_only", dailyCutoffHourLocal: 23 } });
  assert.deepEqual(load().channelBindings.get(otherChannel), {
    kind: "ops", channelId: otherChannel, alias: "other", operatorGroup: "maintainers", triggerMode: "mention_only", dailyCutoffHourLocal: 23,
  });
});

test("keeps a discovered instance identical when the code directory is relocated", context => {
  const f = fixture(context);
  f.writeJson(join(f.instanceDir, "control-plane.local.json"), { webListener: { port: 6000 } });
  f.writeJson(join(f.instanceDir, "workflows", "beta.json"), f.workflow("owner/beta", f.betaRoot, "other"));
  const before = readFileSync(f.instancePath, "utf8");
  const relocated = join(f.base, "dist", "releases", "second", "config");
  cpSync(f.builtinConfigDir, relocated, { recursive: true });

  const first = readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir });
  const second = readNativeConfig(f.instancePath, { builtinConfigDir: relocated });

  assert.equal(readFileSync(f.instancePath, "utf8"), before, "relocation must not rewrite the instance file");
  assert.equal(second.instance.stateDir, first.instance.stateDir);
  assert.deepEqual(second.global, first.global);
  assert.deepEqual([...second.v2Workflows.keys()], [...first.v2Workflows.keys()]);
  assert.equal(second.global.webListener.port, 6000);
  assert.equal(second.instance.globalConfig, join(realpathSync(relocated), "control-plane.json"));
});

test("ignores built-in workflows, including malformed and duplicate examples", context => {
  const f = fixture(context);
  f.writeJson(f.builtinDir("workflows/invalid.json"), {});
  f.writeJson(join(f.instanceDir, "workflows", "alpha.json"),
    f.workflow("Owner/Alpha", f.betaRoot, "other"));

  const config = readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir });
  assert.deepEqual([...config.v2Workflows.keys()], ["owner/alpha"]);
  assert.equal(config.v2Workflows.get("owner/alpha")?.discordChannel, "other");
  assert.equal(config.v2Workflows.get("owner/alpha")?.repoRoot, realpathSync.native(f.betaRoot));

  // A second file for the same repository inside one layer stays a clean conflict.
  f.writeJson(join(f.instanceDir, "workflows", "alpha-duplicate.json"), f.workflow("owner/alpha", f.alphaRoot, "project"));
  assert.throws(() => readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir }), /重复配置仓库/);
  rmSync(join(f.instanceDir, "workflows", "alpha-duplicate.json"));

  f.writeJson(f.builtinDir("workflows/beta.json"), f.workflow("owner/alpha", f.alphaRoot, "project"));
  assert.equal(readNativeConfig(f.instancePath, f).v2Workflows.size, 1);
});

test("explicit discovery reports only unloaded instance JSON basenames without parsing them", context => {
  const f = fixture(context);
  const selected = f.localDir("workflows/selected.json");
  f.writeJson(selected, f.workflow("owner/alpha", f.alphaRoot, "project"));
  f.writeJson(f.localDir("workflows/z.json"), { invalid: true });
  f.writeJson(f.localDir("workflows/a.json"), {});
  f.writeJson(f.localDir("workflows/notes.txt"), {});
  mkdirSync(f.localDir("workflows/folder.json"));
  symlinkSync(selected, f.localDir("workflows/link.json"));
  f.writeJson(f.instancePath, { ...f.instance, workflowConfigs: [selected] });
  const config = readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir });
  assert.equal(config.workflowDiscoveryMode, "explicit");
  assert.deepEqual(config.ignoredInstanceWorkflowFiles, ["a.json", "alpha.json", "z.json"]);
  assert.deepEqual(config.instance.workflowConfigs, [realpathSync(selected)]);
  f.writeJson(f.instancePath, { ...f.instance, workflowConfigs: [selected, f.localDir("workflows/alpha.json")] });
  assert.throws(() => readNativeConfig(f.instancePath, f), /重复配置仓库/);
});

test("keeps explicit instance paths exactly backwards compatible", context => {
  const f = fixture(context);
  const explicitState = join(f.base, "explicit-state");
  const explicitGlobal = join(f.base, "explicit", "control-plane.json");
  const explicitWorkflow = join(f.base, "explicit", "alpha.json");
  f.writeJson(explicitGlobal, { ...f.controlPlane, objectReconcileSeconds: 480 });
  f.writeJson(explicitWorkflow, f.workflow("owner/alpha", f.alphaRoot, "project"));
  // Discovery layers must be ignored while the instance names explicit paths.
  f.writeJson(join(f.instanceDir, "control-plane.local.json"), { objectReconcileSeconds: 123 });
  f.writeJson(join(f.instanceDir, "workflows", "beta.json"), f.workflow("owner/beta", f.betaRoot, "other"));
  writeFileSync(f.instancePath, JSON.stringify({
    ...f.instance, stateDir: explicitState, globalConfig: explicitGlobal, workflowConfigs: [explicitWorkflow],
  }), { mode: 0o600 });

  const config = readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir });
  assert.equal(config.instance.stateDir, explicitState);
  assert.equal(config.instance.globalConfig, realpathSync(explicitGlobal));
  assert.deepEqual(config.instance.workflowConfigs, [realpathSync(explicitWorkflow)]);
  assert.equal(config.global.objectReconcileSeconds, 480);
  assert.deepEqual([...config.v2Workflows.keys()], ["owner/alpha"]);

  // An explicit empty list stays explicit: it disables discovery instead of falling back to it.
  writeFileSync(f.instancePath, JSON.stringify({ ...f.instance, workflowConfigs: [] }), { mode: 0o600 });
  const none = readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir });
  assert.equal(none.instance.stateDir, join(realpathSync(f.instanceDir), "state"));
  assert.deepEqual(none.instance.workflowConfigs, []);
  assert.equal(none.v2Workflows.size, 0);
  assert.equal(none.workflowDiscoveryMode, "explicit");
  assert.deepEqual(none.ignoredInstanceWorkflowFiles, ["alpha.json", "beta.json"]);

  // Mixing one explicit field with discovery reuses the declared state directory.
  writeFileSync(f.instancePath, JSON.stringify({ ...f.instance, stateDir: explicitState }), { mode: 0o600 });
  const mixed = readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir });
  assert.equal(mixed.instance.stateDir, explicitState);
  assert.deepEqual([...mixed.v2Workflows.keys()].sort(), ["owner/alpha", "owner/beta"]);
});

test("defaults the built-in layer to the config directory beside the running code", context => {
  const f = fixture(context);
  writeFileSync(f.instancePath, JSON.stringify({ ...f.instance, workflowConfigs: [] }), { mode: 0o600 });
  const config = readNativeConfig(f.instancePath);
  const builtinGlobal = fileURLToPath(new URL("./config/control-plane.json", import.meta.url));
  const expected = JSON.parse(readFileSync(builtinGlobal, "utf8"));
  assert.equal(config.instance.globalConfig, realpathSync(builtinGlobal));
  assert.equal(config.global.webListener.port, expected.webListener.port);
  assert.equal(config.global.discordPresentation.timezone, expected.discordPresentation.timezone);
  assert.equal(config.instance.stateDir, join(realpathSync(f.instanceDir), "state"));
  assert.equal(config.v2Workflows.size, 0);
});

test("rejects unsafe, malformed or misnamed discovery layers", context => {
  const f = fixture(context);
  const localPath = join(f.instanceDir, "control-plane.local.json");
  const target = join(f.base, "elsewhere.json");
  f.writeJson(target, { objectReconcileSeconds: 300 });
  symlinkSync(target, localPath);
  assert.throws(() => readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir }), /全局配置本地覆盖/);
  rmSync(localPath);

  for (const [local, expected] of [["[]", /必须\u662f JSON 对象/u], ["[123]", /必须\u662f JSON 对象/u], ["\"text\"", /必须\u662f JSON 对象/u],
    [JSON.stringify({ unknownLayerKey: true }), /未知的配置字段/],
    [JSON.stringify({ transaction: { unknownField: 1 } }), /未知的配置字段/]] as const) {
    writeFileSync(localPath, local);
    assert.throws(() => readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir }), expected, local);
  }
  rmSync(localPath);

  const builtinGlobal = f.builtinDir("control-plane.json");
  const savedGlobal = readFileSync(builtinGlobal, "utf8");
  rmSync(builtinGlobal);
  assert.throws(() => readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir }),
    /全局配置.*必须指向可用文件/);
  writeFileSync(builtinGlobal, savedGlobal);

  const workflowsDir = f.localDir("workflows");
  rmSync(workflowsDir, { recursive: true });
  writeFileSync(workflowsDir, "not a directory");
  assert.throws(() => readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir }), /实例仓库配置.*必须是目录/);
  rmSync(workflowsDir);
});

test("tolerates missing workflow layers and loads no workflow", context => {
  const f = fixture(context);
  rmSync(f.localDir("workflows"), { recursive: true });
  const config = readNativeConfig(f.instancePath, { builtinConfigDir: f.builtinConfigDir });
  assert.deepEqual(config.instance.workflowConfigs, []);
  assert.equal(config.workflows.size, 0);
  assert.equal(config.v2Workflows.size, 0);
});

test("v2 accepts neither channel field but never both; local ids and primary ownership are validated", context => {
  const f = fixture(context);
  const file = f.localDir("workflows/alpha.json");
  const load = () => readNativeConfig(f.instancePath, f);
  const workflow = f.workflow("owner/alpha", f.alphaRoot, "project");
  f.writeJson(file, { ...workflow, discordChannels: [] });
  assert.throws(load, /不能同时/);
  f.writeJson(file, { ...workflow, discordChannel: undefined });
  assert.equal(load().channelBindings.size, 0);
  const first = { repo: "local", role: "primary", alias: "project", approverGroup: "maintainers" };
  const path = f.localDir("channels.override.json");
  for (const repo of ["../escape/path", "-unsafe", "x".repeat(101)]) {
    f.writeJson(path, { version: 1, repoChannels: { [projectChannel]: { ...first, repo } } });
    assert.throws(load, /频道覆盖配置/);
  }
  f.writeJson(path, { version: 1, repoChannels: { [projectChannel]: first, [otherChannel]: { ...first, alias: "other" } } });
  assert.throws(load, /primary/);
});

test("managed overrides swap the primary, suppress base ops, and validate every binding", context => {
  const f = fixture(context);
  const load = () => readNativeConfig(f.instancePath, f);
  const path = f.localDir("channels.override.json");
  f.writeJson(f.instancePath, { ...f.instance, discord: { ...f.instance.discord, opsChannels: { other: { operatorGroup: "maintainers" } } } });
  const before = readFileSync(f.instancePath);
  const override = { version: 1, channelIds: { ops: "34" }, opsChannels: { ops: { operatorGroup: "maintainers" } },
    unboundChannelIds: [projectChannel, otherChannel], repoChannels: {
      [projectChannel]: { repo: "owner/alpha", alias: "project", role: "topic" },
      [otherChannel]: { repo: "Owner/Alpha", alias: "other", role: "primary" },
    }, channelOverrides: { [otherChannel]: { dailyCutoffHourLocal: 0, allowCrossRepoRead: false }, "34": { triggerMode: "mention_only", allowCrossRepoRead: true } } };
  f.writeJson(path, override);
  const config = load();
  assert.equal(config.workflowDiscoveryMode, "directory");
  assert.deepEqual(config.ignoredInstanceWorkflowFiles, []);
  assert.equal(config.v2Workflows.get("owner/alpha")?.discordChannel, "other");
  assert.deepEqual(config.channelBindings.get(otherChannel), { kind: "repo", alias: "other", channelId: otherChannel, repo: "owner/alpha",
    role: "primary", approverGroup: "maintainers", dailyCutoffHourLocal: 0, triggerMode: "all_authorized", allowCrossRepoRead: false });
  assert.deepEqual(config.channelBindings.get("34"), { kind: "ops", alias: "ops", channelId: "34", operatorGroup: "maintainers",
    triggerMode: "mention_only", dailyCutoffHourLocal: 4 });
  for (const change of [{ channelIds: { project: "3" } }, { channelIds: { duplicate: otherChannel } }, { unboundChannelIds: [projectChannel] },
    { repoChannels: {} }, { repoChannels: { ...override.repoChannels, [projectChannel]: { repo: "owner/alpha", alias: "project", role: "primary" } } },
    { opsChannels: { ops: { operatorGroup: "missing" } } }, { channelOverrides: { "34": { dailyCutoffHourLocal: 24 } } },
    { channelOverrides: { "34": { approverGroup: "maintainers" } } }, { channelOverrides: { [otherChannel]: { approverGroup: "missing" } } },
    { channelOverrides: { "99": {} } }, { secretRef: "env:BAD" }]) {
    f.writeJson(path, { ...override, ...change });
    assert.throws(load);
  }
  rmSync(path);
  symlinkSync(f.builtinDir("control-plane.json"), path);
  assert.throws(load, /普通文件/);
  assert.deepEqual(readFileSync(f.instancePath), before);
});

test("explicit discovery counts only ignored local workflow basenames without parsing them", context => {
  const f = fixture(context);
  const local = f.localDir("workflows/alpha.json");
  f.writeJson(local, f.workflow("owner/alpha", f.alphaRoot, "project"));
  f.writeJson(f.localDir("workflows/ignored.json"), { invalid: true });
  f.writeJson(f.instancePath, { ...f.instance, workflowConfigs: [local] });
  const config = readNativeConfig(f.instancePath, f);
  assert.equal(config.workflowDiscoveryMode, "explicit");
  assert.deepEqual(config.ignoredInstanceWorkflowFiles, ["ignored.json"]);
});

test("review: channel overrides reject reserved aliases in mappings, ops and repo bindings", context => {
  const f = fixture(context);
  const load = () => readNativeConfig(f.instancePath, f);
  for (const alias of ["__proto__", "constructor", "prototype"]) {
    f.writeJson(f.instancePath, { ...f.instance, discord: { ...f.instance.discord, channelIds: { ...f.instance.discord.channelIds, [alias]: "99" } } });
    for (const layer of [{ channelIds: { [alias]: "99" } }, { opsChannels: { [alias]: { operatorGroup: "maintainers" } } },
      { repoChannels: { "99": { alias, repo: "owner/alpha", role: "topic" } } }]) {
      f.writeJson(f.localDir("channels.override.json"), { version: 1, ...layer });
      assert.throws(load, /频道覆盖配置.*别名/);
    }
  }
});
