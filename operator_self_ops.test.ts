import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createDialogueService } from "./discord_dialogue.ts";
import { DurableStore } from "./durable_store.ts";
import { EventStore } from "./event_store.ts";
import { readNativeConfig, type NativeConfig, type WorkflowV2 } from "./native_config.ts";
import { assertAuthorizedOperator, createOperatorSelfOps, discoverControlPlaneRepos, handleReposCommandInteraction, type ReposCommandInteraction, type SelfOpsActor } from "./operator_self_ops.ts";

const operatorId = "111111111111111111";
const outsiderId = "222222222222222222";
const projectChannel = "123456789012345679";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "Synthetic", GIT_AUTHOR_EMAIL: "synthetic@example.test",
      GIT_COMMITTER_NAME: "Synthetic", GIT_COMMITTER_EMAIL: "synthetic@example.test",
    },
  });
}

/**
 * Every repository, registry, workflow and instance file is synthetic and lives under one private
 * temporary root. The instance file only names fake `env:` secret refs that are never resolved.
 */
function fixture(context: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "discord-self-ops-"));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  const instanceDir = join(base, "instance");
  mkdirSync(instanceDir, { mode: 0o700 });
  const builtinConfigDir = join(base, "code", "config");
  const trustedRoot = join(base, "trusted");
  const outsideRoot = join(base, "outside");
  const registryPath = join(base, "registry", "repo_registry.json");
  mkdirSync(join(base, "registry"));

  function repo(parent: string, name: string, remote?: string) {
    const path = join(parent, name);
    mkdirSync(path, { recursive: true });
    git(path, "init", "-q", "-b", "main");
    if (remote) git(path, "remote", "add", "origin", remote);
    return path;
  }
  const alpha = repo(trustedRoot, "alpha", "git@github.com:Owner/Alpha.git");
  writeFileSync(join(alpha, "AGENTS.md"), "synthetic instructions");
  const gamma = repo(trustedRoot, "gamma", "git@github.com:Owner/Gamma.git");
  const delta = repo(trustedRoot, "delta", "git@github.com:Owner/Delta.git");
  const betaRoot = join(trustedRoot, "beta");
  mkdirSync(betaRoot, { recursive: true });
  writeFileSync(join(betaRoot, "AGENTS.md"), "beta instructions");
  const rogue = repo(outsideRoot, "rogue", "git@github.com:Owner/Rogue.git");
  const dead = join(base, "missing-repo");

  const instancePath = join(instanceDir, "settings.local.json");
  const instance = {
    version: 1 as const,
    selfDeploy: undefined as object | undefined,
    workflowConfigs: undefined as string[] | undefined,
    trustedRoots: [trustedRoot],
    githubApps: { executor: { ghProfile: "local-agent" }, reviewer: { ghProfile: "grok-bot" } },
    approverGroups: {
      operators: { discordUserIds: [operatorId], githubUserIds: ["42"] },
      maintainers: { discordUserIds: [outsiderId], githubUserIds: ["43"] },
    },
    relay: { baseUrl: "https://relay.example.test/", consumerId: "unit", secretRef: "env:SELF_OPS_RELAY" },
    discord: { guildId: "123456789012345678", channelIds: { project: projectChannel }, secretRef: "env:SELF_OPS_DISCORD" },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "group/fake", secretRef: "env:SELF_OPS_MAGPIE" },
    web: {},
  };
  const controlPlane = {
    version: 1,
    discordPresentation: { mode: "channel", timezone: "Asia/Shanghai", hourlyThreads: { enabled: false } },
    webListener: { host: "127.0.0.1", port: 5432 },
    transaction: { maxConcurrentTransactions: 2, leaseSeconds: 60, heartbeatSeconds: 15, dispatchTimeoutSeconds: 120 },
    relayTransport: "sse",
  };
  function workflow(repository: string, repoRoot: string, discordChannel = "project", extra: Partial<WorkflowV2> = {}): WorkflowV2 {
    return {
      version: 2, repository, repoRoot, discordChannel,
      approval: { approverGroup: "maintainers", discord: true, github: true },
      serviceIdentity: { actorId: "discord-bot", githubApp: "executor" },
      routing: { defaultRoute: "notice" },
      ...extra,
    };
  }
  function writeJson(path: string, value: unknown, mode?: number) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(value), mode === undefined ? undefined : { mode });
  }
  const save = () => writeFileSync(instancePath, JSON.stringify(instance), { mode: 0o600 });
  mkdirSync(join(builtinConfigDir, "workflows"), { recursive: true });
  writeJson(join(builtinConfigDir, "control-plane.json"), controlPlane);
  writeJson(join(builtinConfigDir, "workflows", "alpha.json"), workflow("owner/alpha", alpha));
  save();
  const writeRegistry = (entries: Record<string, unknown>) => writeJson(registryPath, { repos: entries }, 0o600);
  const readRegistry = () => JSON.parse(readFileSync(registryPath, "utf8")) as { repos: Record<string, unknown> };
  const load = () => readNativeConfig(instancePath, { builtinConfigDir });

  function selfOps(options: { operatorGroup?: string; onReloadConfig?: (next: NativeConfig) => void | Promise<void>; onWarning?: (code: string) => void } = {}) {
    let current: NativeConfig = load();
    return {
      ops: createOperatorSelfOps({
        getConfig: () => current,
        instancePath, registryPath, builtinConfigDir,
        ...options,
        // The live configuration only advances once the consumer has accepted the reload.
        onReloadConfig: async (next) => { await options.onReloadConfig?.(next); current = next; },
      }),
      config: () => current,
    };
  }
  return {
    base, instanceDir, instancePath, builtinConfigDir, trustedRoot, outsideRoot, registryPath,
    alpha, betaRoot, gamma, delta, rogue, dead, instance, workflow, writeJson, save, writeRegistry, readRegistry, load, selfOps,
  };
}

const operator: SelfOpsActor = { source: "discord_operator", discordUserId: operatorId };
const outsider: SelfOpsActor = { source: "discord_operator", discordUserId: outsiderId };

test("merges registry repositories with configured workflows into one control-plane view", context => {
  const f = fixture(context);
  const aliasSentinel = "alias-sentinel-do-not-leak";
  f.writeRegistry({
    alpha: { path: f.alpha },
    gamma: { path: f.gamma, bot: false },
    delta: { path: f.delta },
    [aliasSentinel]: { path: f.dead },
  });
  f.writeJson(join(f.instanceDir, "workflows", "beta.json"), f.workflow("owner/beta", f.betaRoot));
  // A workflow that names a registered directory but a different repository than its Git remote.
  f.writeJson(join(f.instanceDir, "workflows", "gamma-alias.json"), f.workflow("owner/gamma-alias", f.gamma));
  const warnings: string[] = [];

  const { repos, skipped } = discoverControlPlaneRepos({ config: f.load(), registryPath: f.registryPath, includeDisabled: true, onWarning: (code) => warnings.push(code) });
  assert.deepEqual(skipped, [{ id: aliasSentinel, path: f.dead, reason: "missing_or_not_directory", botEnabled: true }]);
  assert.deepEqual(warnings, ["repo_registry_entry_skipped:#3:missing_or_not_directory"]);
  for (const warning of warnings) {
    assert.ok(!warning.includes(aliasSentinel) && !warning.includes(f.base), `warning leaked private data: ${warning}`);
  }
  assert.deepEqual(repos, [
    { id: "alpha", repository: "owner/alpha", canonicalPath: realpathSync.native(f.alpha), botEnabled: true, hasAgentsMd: true,
      configuredWorkflow: true, discordChannel: "project", channelId: projectChannel },
    // Hidden by `bot: false` unless disabled entries are requested.
    { id: "gamma", repository: "owner/gamma-alias", canonicalPath: realpathSync.native(f.gamma), botEnabled: false, hasAgentsMd: false,
      configuredWorkflow: true, discordChannel: "project", channelId: projectChannel },
    // Registry-only: default-on switch, no workflow, identity comes from the Git remote.
    { id: "delta", repository: "owner/delta", canonicalPath: realpathSync.native(f.delta), botEnabled: true, hasAgentsMd: false,
      configuredWorkflow: false, discordChannel: null, channelId: null },
    // Workflow-only: no registry entry, always enabled.
    { id: null, repository: "owner/beta", canonicalPath: realpathSync.native(f.betaRoot), botEnabled: true, hasAgentsMd: true,
      configuredWorkflow: true, discordChannel: "project", channelId: projectChannel },
  ]);
});

test("hides disabled registry repositories by default even when a workflow configures them", context => {
  const f = fixture(context);
  const sentinel = "disabled-dead-sentinel";
  f.writeRegistry({ alpha: { path: f.alpha }, gamma: { path: f.gamma, bot: false }, [sentinel]: { path: f.dead, bot: false } });
  f.writeJson(join(f.instanceDir, "workflows", "gamma.json"), f.workflow("owner/gamma", f.gamma));
  const disabledWarnings: string[] = [];
  const enabled = discoverControlPlaneRepos({ config: f.load(), registryPath: f.registryPath, onWarning: (code) => disabledWarnings.push(code) });
  assert.deepEqual(enabled.repos.map((repo) => [repo.id, repo.repository, repo.botEnabled]), [["alpha", "owner/alpha", true]]);
  assert.deepEqual(enabled.skipped, [], "a disabled dead entry is hidden like any other disabled entry");
  const all = discoverControlPlaneRepos({ config: f.load(), registryPath: f.registryPath, includeDisabled: true });
  assert.deepEqual(all.repos.map((repo) => [repo.id, repo.botEnabled, repo.configuredWorkflow]), [["alpha", true, true], ["gamma", false, true]]);
  assert.equal(all.repos[1].discordChannel, "project");
  assert.deepEqual(all.skipped.map((entry) => entry.id), [sentinel]);
  for (const warning of disabledWarnings) assert.ok(!warning.includes(sentinel) && !warning.includes(f.base), warning);
  // The operator view applies the same filter.
  const { ops } = f.selfOps({ operatorGroup: "operators" });
  assert.deepEqual(ops.listRepos().repos.map((repo) => repo.id), ["alpha"]);
  assert.deepEqual(ops.listRepos({ includeDisabled: true }).repos.map((repo) => [repo.id, repo.botEnabled]), [["alpha", true], ["gamma", false]]);
  // Missing registry file: only configured workflows remain, with one code-only warning and no throw.
  const warnings: string[] = [];
  const missing = discoverControlPlaneRepos({ config: f.load(), registryPath: join(f.base, "absent.json"), onWarning: (code) => warnings.push(code) });
  assert.deepEqual(missing.repos.map((repo) => [repo.id, repo.repository, repo.botEnabled]), [[null, "owner/alpha", true], [null, "owner/gamma", true]]);
  assert.deepEqual(missing.skipped, []);
  assert.deepEqual(warnings, ["repo_registry_unreadable"]);
});

test("authorizes only Discord members of the configured operator group", context => {
  const f = fixture(context);
  const config = f.load();
  assert.equal(assertAuthorizedOperator(config, operator, "operators"), undefined);
  assert.throws(() => assertAuthorizedOperator(config, outsider, "operators"), /^Error: operator_authorization_required$/);
  assert.throws(() => assertAuthorizedOperator(config, { source: "discord_operator", discordUserId: "" }, "operators"), /operator_authorization_required/);
  // A GitHub event carrying the operator's own id is still an untrusted source.
  assert.throws(() => assertAuthorizedOperator(config, { source: "github_event", discordUserId: operatorId }, "operators"), /operator_authorization_required/);
  assert.throws(() => assertAuthorizedOperator(config, { source: "unknown" }, "operators"), /operator_authorization_required/);
  // No operator group configured, or a group that does not exist: fail closed.
  assert.throws(() => assertAuthorizedOperator(config, operator), /operator_authorization_required/);
  assert.throws(() => assertAuthorizedOperator(config, operator, "ghost-group"), /operator_authorization_required/);
  // A group that lists the outsider but not the operator.
  assert.throws(() => assertAuthorizedOperator(config, operator, "viewers"), /operator_authorization_required/);

  // `selfDeploy.operatorGroup` wins over the dependency fallback.
  f.instance.selfDeploy = {
    operatorGroup: "maintainers", repoPath: f.alpha, deployRoot: join(f.base, "dist"),
    launchAgentLabel: "com.example.bot", helperLabel: "com.example.helper",
  };
  f.save();
  const withDeploy = f.load();
  assert.equal(assertAuthorizedOperator(withDeploy, outsider, "ghost-group"), undefined);
  assert.throws(() => assertAuthorizedOperator(withDeploy, operator, "operators"), /operator_authorization_required$/);
});

test("refuses every mutation from an unauthorized actor before touching disk", async context => {
  const f = fixture(context);
  f.writeRegistry({ alpha: { path: f.alpha } });
  const before = readFileSync(f.registryPath, "utf8");
  const { ops } = f.selfOps({ operatorGroup: "operators" });
  const githubActor: SelfOpsActor = { source: "github_event", discordUserId: operatorId };
  const requests = [
    () => ops.setRepoBot({ actor: githubActor, repoId: "alpha", enabled: false }),
    () => ops.setRepoBot({ actor: outsider, repoId: "alpha", enabled: false }),
    () => ops.upsertRepo({ actor: githubActor, repoId: "gamma", repoPath: f.gamma }),
    () => ops.removeRepo({ actor: outsider, repoId: "alpha" }),
    () => ops.upsertWorkflow({ actor: githubActor, workflow: f.workflow("owner/gamma", f.gamma) }),
  ];
  for (const request of requests) {
    await assert.rejects(request, /^Error: operator_authorization_required$/);
  }
  assert.equal(readFileSync(f.registryPath, "utf8"), before);
  assert.equal(existsSync(join(f.instanceDir, "workflows")), false);

  // Without any operator group the gate stays closed even for a real approver.
  const { ops: closed } = f.selfOps();
  await assert.rejects(closed.setRepoBot({ actor: operator, repoId: "alpha", enabled: false }), /operator_authorization_required$/);
  assert.equal(readFileSync(f.registryPath, "utf8"), before);
});

test("toggles, adds and removes registry repositories through the operator gate", async context => {
  const f = fixture(context);
  f.writeRegistry({ alpha: { path: f.alpha }, gamma: { path: f.gamma, bot: false } });
  const { ops } = f.selfOps({ operatorGroup: "operators" });

  assert.deepEqual(await ops.listRepos(), await ops.listRepos({ includeDisabled: false }));
  assert.deepEqual((await ops.listRepos()).repos.map((repo) => repo.id), ["alpha"]);
  const off = await ops.setRepoBot({ actor: operator, repoId: "alpha", enabled: false });
  assert.deepEqual(off.entry, { path: f.alpha, bot: false });
  assert.deepEqual(off.repos.map((repo) => [repo.id, repo.botEnabled]), [["alpha", false], ["gamma", false]]);
  assert.equal(off.repos[0].configuredWorkflow, true);
  await assert.rejects(ops.setRepoBot({ actor: operator, repoId: "unknown", enabled: true }), /registry_repo_unknown$/);

  const added = await ops.upsertRepo({ actor: operator, repoId: "delta", repoPath: f.delta, bot: false });
  assert.deepEqual(added.entry, { path: f.delta, bot: false });
  assert.deepEqual(f.readRegistry().repos.delta, { path: f.delta, bot: false });
  const on = await ops.upsertRepo({ actor: operator, repoId: "delta", repoPath: f.delta });
  assert.deepEqual(on.entry, { path: f.delta });
  assert.equal(on.repos.find((repo) => repo.id === "delta")?.repository, "owner/delta");

  const removed = await ops.removeRepo({ actor: operator, repoId: "gamma" });
  assert.equal(removed.repos.some((repo) => repo.id === "gamma"), false);
  assert.deepEqual(Object.keys(f.readRegistry().repos), ["alpha", "delta"]);
  await assert.rejects(ops.removeRepo({ actor: operator, repoId: "gamma" }), /registry_repo_unknown$/);
  assert.deepEqual(readdirSync(join(f.base, "registry")).filter((name) => name.endsWith(".tmp")), []);
});

test("rejects repository paths that escape the configured trusted roots", async context => {
  const f = fixture(context);
  f.writeRegistry({ gamma: { path: f.gamma } });
  const { ops } = f.selfOps({ operatorGroup: "operators" });
  const before = readFileSync(f.registryPath, "utf8");
  const link = join(f.trustedRoot, "rogue-link");
  symlinkSync(f.rogue, link);
  const outsideSymlink = join(f.outsideRoot, "alpha-link");
  symlinkSync(f.alpha, outsideSymlink);

  // The real directory escapes through a link placed inside the trusted root.
  await assert.rejects(ops.upsertRepo({ actor: operator, repoId: "rogue", repoPath: link }), /^Error: untrusted_repo_path$/);
  await assert.rejects(ops.upsertRepo({ actor: operator, repoId: "rogue", repoPath: f.rogue }), /^Error: untrusted_repo_path$/);
  await assert.rejects(ops.upsertRepo({ actor: operator, repoId: "dead", repoPath: f.dead }), /^Error: untrusted_repo_path$/);
  assert.equal(readFileSync(f.registryPath, "utf8"), before, "rejected paths never reach the registry");
  // A link outside the trusted root that resolves back inside it is accepted by its real location.
  assert.deepEqual((await ops.upsertRepo({ actor: operator, repoId: "alpha-link", repoPath: outsideSymlink })).entry, { path: outsideSymlink });
  assert.deepEqual(Object.keys(f.readRegistry().repos), ["gamma", "alpha-link"]);
  assert.equal((await ops.listRepos()).repos.find((repo) => repo.id === "alpha-link")?.repository, "owner/alpha");

  await assert.rejects(ops.upsertWorkflow({ actor: operator, workflow: { ...f.workflow("owner/rogue", link) } }), /^Error: untrusted_repo_path$/);
  await assert.rejects(ops.upsertWorkflow({ actor: operator, workflow: { ...f.workflow("owner/rogue", f.rogue) } }), /^Error: untrusted_repo_path$/);
  assert.equal(existsSync(join(f.instanceDir, "workflows")), false);
});

test("writes an instance workflow override and reloads the live configuration", async context => {
  const f = fixture(context);
  f.writeRegistry({ gamma: { path: f.gamma } });
  const reloaded: string[] = [];
  const { ops, config } = f.selfOps({ operatorGroup: "operators", onReloadConfig: (next) => { reloaded.push([...next.v2Workflows!.keys()].join(",")); } });

  const result = await ops.upsertWorkflow({ actor: operator, workflow: f.workflow("Owner/Gamma", f.gamma) });
  assert.equal(result.path, join(realpathSync(f.instanceDir), "workflows", "owner__gamma.json"));
  assert.equal(result.config, config());
  assert.deepEqual(reloaded, ["owner/alpha,owner/gamma"]);
  assert.deepEqual(JSON.parse(readFileSync(result.path, "utf8")), f.workflow("Owner/Gamma", f.gamma));
  assert.equal(readFileSync(result.path).toString().endsWith("\n"), true);
  // The refreshed view now reports the registry entry as configured.
  const listed = await ops.listRepos();
  assert.deepEqual(listed.repos.find((repo) => repo.id === "gamma"),
    { id: "gamma", repository: "owner/gamma", canonicalPath: realpathSync.native(f.gamma), botEnabled: true, hasAgentsMd: false,
      configuredWorkflow: true, discordChannel: "project", channelId: projectChannel });

  // A second write for the same repository replaces the override in place.
  await ops.upsertWorkflow({ actor: operator, workflow: f.workflow("owner/gamma", f.gamma, "project", { baseBranch: "dev" }) });
  assert.equal(config().v2Workflows!.get("owner/gamma")?.baseBranch, "dev");
  assert.deepEqual(readdirSync(join(f.instanceDir, "workflows")), ["owner__gamma.json"]);
});

test("validates workflow bindings before writing and rolls back when the reload fails", async context => {
  const f = fixture(context);
  const target = join(f.instanceDir, "workflows", "owner__gamma.json");
  mkdirSync(join(f.instanceDir, "workflows"));
  writeFileSync(target, `${JSON.stringify(f.workflow("owner/gamma", f.gamma), null, 2)}\n`, { mode: 0o600 });
  const original = readFileSync(target, "utf8");
  const valid = f.workflow("owner/gamma", f.gamma, "project", { baseBranch: "dev" });

  const rejecting = f.selfOps({ operatorGroup: "operators", onReloadConfig: () => { throw new Error("runtime_rejected_reload"); } });
  await assert.rejects(rejecting.ops.upsertWorkflow({ actor: operator, workflow: valid }), /runtime_rejected_reload$/);
  assert.equal(readFileSync(target, "utf8"), original, "a failed reload restores the previous override");
  assert.equal(rejecting.config().v2Workflows!.has("owner/gamma"), true);
  assert.deepEqual(readdirSync(join(f.instanceDir, "workflows")), ["owner__gamma.json"]);

  // A newly created override is removed again when the reload fails.
  rmSync(target);
  await assert.rejects(rejecting.ops.upsertWorkflow({ actor: operator, workflow: valid }), /runtime_rejected_reload$/);
  assert.equal(existsSync(target), false);

  // The reload itself can fail when the instance file became invalid after the first load.
  const conflicting = f.selfOps({ operatorGroup: "operators" });
  f.instance.trustedRoots = [f.trustedRoot, f.trustedRoot];
  f.save();
  await assert.rejects(conflicting.ops.upsertWorkflow({ actor: operator, workflow: valid }), /trustedRoots/);
  assert.equal(existsSync(target), false);
  assert.deepEqual([...conflicting.config().v2Workflows!.keys()], ["owner/alpha"]);
  // With a previous override in place, the same failure restores it byte for byte.
  writeFileSync(target, original, { mode: 0o600 });
  f.instance.trustedRoots = [f.trustedRoot, f.trustedRoot];
  f.save();
  await assert.rejects(conflicting.ops.upsertWorkflow({ actor: operator, workflow: valid }), /trustedRoots/);
  assert.equal(readFileSync(target, "utf8"), original);
  f.instance.trustedRoots = [f.trustedRoot];
  f.save();

  const { ops } = f.selfOps({ operatorGroup: "operators" });
  for (const [workflow, expected] of [
    [f.workflow("owner/gamma", f.gamma, "ghost-channel"), /^Error: workflow_channel_unknown$/],
    [{ ...valid, approval: { approverGroup: "ghost-group", discord: true, github: true } }, /^Error: workflow_approver_group_unknown$/],
    [{ ...valid, serviceIdentity: { actorId: "discord-bot", githubApp: "ghost-app" } }, /^Error: workflow_github_app_unknown$/],
    [{ ...valid, version: 1 }, /^Error: workflow_invalid$/],
    [{ ...valid, repository: "../../escape/repo" }, /^Error: workflow_invalid$/],
  ] as [WorkflowV2, RegExp][]) {
    await assert.rejects(ops.upsertWorkflow({ actor: operator, workflow }), expected);
    assert.equal(readFileSync(target, "utf8"), original, `${expected} must not replace the previous file`);
  }
  assert.equal(existsSync(join(f.base, "escape")), false);
});

test("updates an existing instance workflow file in place instead of adding a second definition", async context => {
  const f = fixture(context);
  const custom = join(f.instanceDir, "workflows", "gamma.json");
  f.writeJson(custom, f.workflow("owner/gamma", f.gamma));
  // Explicit workflow lists keep working as long as they already name the file being updated.
  f.instance.workflowConfigs = [join(f.builtinConfigDir, "workflows", "alpha.json"), custom];
  f.save();
  const { ops, config } = f.selfOps({ operatorGroup: "operators" });

  const result = await ops.upsertWorkflow({ actor: operator, workflow: f.workflow("Owner/Gamma", f.gamma, "project", { baseBranch: "dev" }) });
  assert.equal(result.path, realpathSync(custom));
  assert.deepEqual(readdirSync(join(f.instanceDir, "workflows")), ["gamma.json"], "no owner__gamma.json duplicate is created");
  assert.deepEqual(JSON.parse(readFileSync(custom, "utf8")), f.workflow("Owner/Gamma", f.gamma, "project", { baseBranch: "dev" }));
  assert.equal(config().v2Workflows!.get("owner/gamma")?.baseBranch, "dev");
  assert.equal(config().v2Workflows!.has("owner/alpha"), true);
  assert.equal(statMode(custom), 0o600);
});

function statMode(path: string) {
  return lstatSync(path).mode & 0o777;
}

test("refuses a write that an explicit workflowConfigs list would never load, and cleans it up", async context => {
  const f = fixture(context);
  f.instance.workflowConfigs = [join(f.builtinConfigDir, "workflows", "alpha.json")];
  f.save();
  const { ops, config } = f.selfOps({ operatorGroup: "operators" });
  const target = join(f.instanceDir, "workflows", "owner__gamma.json");
  await assert.rejects(ops.upsertWorkflow({ actor: operator, workflow: f.workflow("owner/gamma", f.gamma) }), /^Error: workflow_override_not_loaded$/);
  assert.equal(existsSync(target), false, "the ineffective override is removed again");
  assert.deepEqual([...config().v2Workflows!.keys()], ["owner/alpha"]);
  assert.deepEqual(readdirSync(join(f.instanceDir, "workflows")), []);

  // A file the explicit list already names is updated in place and therefore does load.
  const listed = join(f.instanceDir, "workflows", "gamma-custom.json");
  f.writeJson(listed, f.workflow("owner/gamma", f.gamma));
  f.instance.workflowConfigs = [join(f.builtinConfigDir, "workflows", "alpha.json"), listed];
  f.save();
  const second = f.selfOps({ operatorGroup: "operators" });
  const updated = await second.ops.upsertWorkflow({ actor: operator, workflow: f.workflow("owner/gamma", f.gamma, "project", { baseBranch: "dev" }) });
  assert.equal(updated.path, realpathSync(listed));
  assert.equal(second.config().v2Workflows!.get("owner/gamma")?.baseBranch, "dev");
  assert.deepEqual(readdirSync(join(f.instanceDir, "workflows")), ["gamma-custom.json"]);
});

test("serializes concurrent workflow writes so a failed rollback never removes a later success", async context => {
  const f = fixture(context);
  let calls = 0;
  const events: string[] = [];
  const { ops, config } = f.selfOps({ operatorGroup: "operators", onReloadConfig: async () => {
    const call = ++calls;
    events.push(`start-${call}`);
    await new Promise((resolve) => setTimeout(resolve, call === 1 ? 40 : 5));
    events.push(`end-${call}`);
    if (call === 1) throw new Error("first_reload_rejected");
  } });
  const target = join(f.instanceDir, "workflows", "owner__gamma.json");
  const second = f.workflow("owner/gamma", f.gamma, "project", { baseBranch: "dev" });

  const results = await Promise.allSettled([
    ops.upsertWorkflow({ actor: operator, workflow: f.workflow("owner/gamma", f.gamma) }),
    ops.upsertWorkflow({ actor: operator, workflow: second }),
  ]);
  assert.deepEqual(results.map((result) => result.status), ["rejected", "fulfilled"]);
  assert.equal((results[0] as PromiseRejectedResult).reason.message, "first_reload_rejected");
  assert.deepEqual(events, ["start-1", "end-1", "start-2", "end-2"], "reloads never overlap");
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), second, "the first rollback does not delete the second write");
  assert.equal(config().v2Workflows!.get("owner/gamma")?.baseBranch, "dev");
  assert.deepEqual(readdirSync(join(f.instanceDir, "workflows")), ["owner__gamma.json"]);
  assert.equal(calls, 2);
});

test("restores the previous override atomically and reports a rollback that cannot complete", async context => {
  const f = fixture(context);
  const workflowsDir = join(f.instanceDir, "workflows");
  const target = join(workflowsDir, "owner__gamma.json");
  mkdirSync(workflowsDir);
  const original = `${JSON.stringify(f.workflow("owner/gamma", f.gamma), null, 2)}\n`;
  writeFileSync(target, original, { mode: 0o600 });
  const valid = f.workflow("owner/gamma", f.gamma, "project", { baseBranch: "dev" });
  const rejecting = () => f.selfOps({ operatorGroup: "operators", onReloadConfig: () => { throw new Error("reload_rejected"); } });

  // A directory squatting on the former fixed `.rollback` name must not defeat the restore.
  mkdirSync(`${target}.rollback`);
  await assert.rejects(rejecting().ops.upsertWorkflow({ actor: operator, workflow: valid }), /reload_rejected$/);
  assert.equal(readFileSync(target, "utf8"), original);
  assert.deepEqual(readdirSync(workflowsDir).filter((name) => name !== "owner__gamma.json.rollback"), ["owner__gamma.json"]);

  // When the restore itself cannot write, the failure is reported instead of swallowed: the
  // consumer rejects the reload and makes the directory unwritable before rollback runs.
  const unrollable = f.selfOps({ operatorGroup: "operators", onReloadConfig: () => { chmodSync(workflowsDir, 0o500); throw new Error("reload_rejected"); } });
  try {
    await assert.rejects(unrollable.ops.upsertWorkflow({ actor: operator, workflow: valid }), /^Error: workflow_rollback_failed$/);
  } finally {
    chmodSync(workflowsDir, 0o700);
  }
  assert.deepEqual(readdirSync(workflowsDir).filter((name) => !name.includes(".tmp")), ["owner__gamma.json", "owner__gamma.json.rollback"]);
});

test("shares one write queue between operator objects that target the same instance", async context => {
  const f = fixture(context);
  let calls = 0;
  const events: string[] = [];
  const reload = async () => {
    const call = ++calls;
    events.push(`start-${call}`);
    await new Promise((resolve) => setTimeout(resolve, call === 1 ? 40 : 5));
    events.push(`end-${call}`);
    if (call === 1) throw new Error("first_reload_rejected");
  };
  const first = f.selfOps({ operatorGroup: "operators", onReloadConfig: reload });
  const second = f.selfOps({ operatorGroup: "operators", onReloadConfig: reload });
  const target = join(f.instanceDir, "workflows", "owner__gamma.json");
  const later = f.workflow("owner/gamma", f.gamma, "project", { baseBranch: "dev" });

  const results = await Promise.allSettled([
    first.ops.upsertWorkflow({ actor: operator, workflow: f.workflow("owner/gamma", f.gamma) }),
    second.ops.upsertWorkflow({ actor: operator, workflow: later }),
  ]);
  assert.deepEqual(results.map((result) => result.status), ["rejected", "fulfilled"]);
  assert.deepEqual(events, ["start-1", "end-1", "start-2", "end-2"], "the queue is shared, not per object");
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), later);
  assert.equal(second.config().v2Workflows!.get("owner/gamma")?.baseBranch, "dev");
  assert.deepEqual(readdirSync(join(f.instanceDir, "workflows")), ["owner__gamma.json"]);
});

test("refuses a linked or non-directory workflows layer before enumerating or writing it", async context => {
  const f = fixture(context);
  const { ops } = f.selfOps({ operatorGroup: "operators" });
  const real = join(f.base, "elsewhere", "workflows");
  mkdirSync(real, { recursive: true });
  symlinkSync(real, join(f.instanceDir, "workflows"));
  await assert.rejects(ops.upsertWorkflow({ actor: operator, workflow: f.workflow("owner/gamma", f.gamma) }), /^Error: workflow_path_invalid$/);
  assert.deepEqual(readdirSync(real), [], "nothing is written through the link");
  rmSync(join(f.instanceDir, "workflows"));

  writeFileSync(join(f.instanceDir, "workflows"), "not a directory");
  try {
    await assert.rejects(ops.upsertWorkflow({ actor: operator, workflow: f.workflow("owner/gamma", f.gamma) }), /^Error: workflow_path_invalid$/);
    assert.equal(readFileSync(join(f.instanceDir, "workflows"), "utf8"), "not a directory");
  } finally {
    rmSync(join(f.instanceDir, "workflows"));
  }
});

test("never targets settings*.json inside the workflows directory", async context => {
  const f = fixture(context);
  const shadow = join(f.instanceDir, "workflows", "settings.shadow.json");
  f.writeJson(shadow, f.workflow("owner/gamma", f.gamma));
  f.instance.workflowConfigs = [join(f.builtinConfigDir, "workflows", "alpha.json")];
  f.save();
  const { ops, config } = f.selfOps({ operatorGroup: "operators" });
  const before = readFileSync(shadow, "utf8");

  // The unloaded settings file is not matched; the slug path is written, found unloaded, and removed.
  await assert.rejects(ops.upsertWorkflow({ actor: operator, workflow: f.workflow("owner/gamma", f.gamma) }), /^Error: workflow_override_not_loaded$/);
  assert.equal(readFileSync(shadow, "utf8"), before);
  assert.deepEqual(readdirSync(join(f.instanceDir, "workflows")), ["settings.shadow.json"]);
  assert.deepEqual([...config().v2Workflows!.keys()], ["owner/alpha"]);
});

test("explicit workflow lists update the loaded file, not an inactive sibling with the same repository", async context => {
  const f = fixture(context);
  const active = join(f.instanceDir, "workflows", "active.json");
  const inactive = join(f.instanceDir, "workflows", "000-inactive.json");
  f.writeJson(inactive, f.workflow("owner/gamma", f.gamma, "project", { baseBranch: "stale" }));
  f.writeJson(active, f.workflow("owner/gamma", f.gamma));
  f.instance.workflowConfigs = [join(f.builtinConfigDir, "workflows", "alpha.json"), active];
  f.save();
  const { ops, config } = f.selfOps({ operatorGroup: "operators" });
  const inactiveBefore = readFileSync(inactive, "utf8");

  const result = await ops.upsertWorkflow({ actor: operator, workflow: f.workflow("owner/gamma", f.gamma, "project", { baseBranch: "dev" }) });
  assert.equal(result.path, realpathSync(active));
  assert.equal(JSON.parse(readFileSync(active, "utf8")).baseBranch, "dev");
  assert.equal(readFileSync(inactive, "utf8"), inactiveBefore);
  assert.equal(config().v2Workflows!.get("owner/gamma")?.baseBranch, "dev");
  assert.deepEqual(readdirSync(join(f.instanceDir, "workflows")), ["000-inactive.json", "active.json"]);
});

test("treats optional fields passed as explicit undefined like omitted fields", async context => {
  const f = fixture(context);
  const { ops, config } = f.selfOps({ operatorGroup: "operators" });
  const workflow = f.workflow("owner/gamma", f.gamma, "project", { baseBranch: undefined, stageSource: undefined });
  const result = await ops.upsertWorkflow({ actor: operator, workflow });
  assert.equal(result.config.v2Workflows!.get("owner/gamma")?.baseBranch, undefined);
  assert.equal(config().v2Workflows!.get("owner/gamma")?.baseBranch, undefined);
  assert.deepEqual(JSON.parse(readFileSync(result.path, "utf8")), { version: 2, repository: "owner/gamma", repoRoot: f.gamma, discordChannel: "project",
    approval: workflow.approval, serviceIdentity: workflow.serviceIdentity, routing: workflow.routing });
});

test("/repos slash handler enforces operator authorization and emits zero local paths or secrets", async context => {
  const f = fixture(context);
  f.writeRegistry({ alpha: { path: f.alpha }, gamma: { path: f.gamma, bot: false }, dead: { path: f.dead } });
  const { ops, config } = f.selfOps({ operatorGroup: "operators" });
  const secretToken = "ghp_syntheticSuperSecret12345";

  function makeInteraction(input: {
    userId: string;
    bot?: boolean;
    subcommand: string;
    includeDisabled?: boolean;
    repoId?: string;
  }) {
    const replies: { content: string; flags?: number }[] = [];
    const interaction: ReposCommandInteraction = {
      user: { id: input.userId, bot: input.bot },
      options: {
        getSubcommand: () => input.subcommand,
        getBoolean: (name) => (name === "include_disabled" ? input.includeDisabled ?? null : null),
        getString: (name) => (name === "repo_id" ? input.repoId ?? null : null),
      },
      async reply(opts) {
        replies.push(opts);
      },
    };
    return { interaction, replies };
  }

  // Unauthorized user and bot user are rejected ephemerally with zero mutations
  for (const denied of [
    makeInteraction({ userId: outsiderId, subcommand: "list" }),
    makeInteraction({ userId: operatorId, bot: true, subcommand: "disable", repoId: "alpha" }),
  ]) {
    await handleReposCommandInteraction({ config: config(), operatorGroup: "operators", ops, secrets: () => [secretToken] }, denied.interaction);
    assert.equal(denied.replies.length, 1);
    assert.equal(denied.replies[0]?.flags, 64);
    assert.equal(denied.replies[0]?.content, "你没有执行仓库管理命令的权限。");
  }
  assert.equal((f.readRegistry().repos.alpha as { bot?: boolean } | undefined)?.bot, undefined);

  // When secrets() returns undefined, output is strictly withheld (fail-closed)
  const unavailableSecrets = makeInteraction({ userId: operatorId, subcommand: "list" });
  await handleReposCommandInteraction({ config: config(), operatorGroup: "operators", ops, secrets: () => undefined }, unavailableSecrets.interaction);
  assert.equal(unavailableSecrets.replies.length, 1);
  assert.equal(unavailableSecrets.replies[0]?.flags, 64);
  assert.equal(unavailableSecrets.replies[0]?.content, "当前脱敏配置暂不可用，已暂停输出仓库信息。");

  // Authorized list excludes disabled by default and never leaks local paths
  const listDefault = makeInteraction({ userId: operatorId, subcommand: "list" });
  await handleReposCommandInteraction({ config: config(), operatorGroup: "operators", ops, secrets: () => [secretToken] }, listDefault.interaction);
  const reply1 = listDefault.replies[0]!;
  assert.equal(reply1.flags, 64);
  assert.equal(reply1.content.includes("alpha"), true);
  assert.equal(reply1.content.includes("gamma"), false);
  assert.equal(reply1.content.includes(f.base), false);
  assert.equal(reply1.content.includes(f.alpha), false);
  assert.equal(reply1.content.includes(f.dead), false);
  assert.equal(reply1.content.includes("missing_or_not_directory"), true);

  // include_disabled: true shows disabled repo
  const listAll = makeInteraction({ userId: operatorId, subcommand: "list", includeDisabled: true });
  await handleReposCommandInteraction({ config: config(), operatorGroup: "operators", ops, secrets: () => [secretToken] }, listAll.interaction);
  assert.equal(listAll.replies[0]?.content.includes("gamma"), true);
  assert.equal(listAll.replies[0]?.content.includes("禁用"), true);

  // disable / enable / remove / unknown
  const disableRes = makeInteraction({ userId: operatorId, subcommand: "disable", repoId: "alpha" });
  await handleReposCommandInteraction({ config: config(), operatorGroup: "operators", ops }, disableRes.interaction);
  assert.equal(disableRes.replies[0]?.content, "已禁用仓库 `alpha`。");
  assert.equal((f.readRegistry().repos.alpha as { bot?: boolean } | undefined)?.bot, false);

  const enableRes = makeInteraction({ userId: operatorId, subcommand: "enable", repoId: "alpha" });
  await handleReposCommandInteraction({ config: config(), operatorGroup: "operators", ops }, enableRes.interaction);
  assert.equal(enableRes.replies[0]?.content, "已启用仓库 `alpha`。");
  assert.equal((f.readRegistry().repos.alpha as { bot?: boolean } | undefined)?.bot, undefined);

  const removeRes = makeInteraction({ userId: operatorId, subcommand: "remove", repoId: "gamma" });
  await handleReposCommandInteraction({ config: config(), operatorGroup: "operators", ops }, removeRes.interaction);
  assert.equal(removeRes.replies[0]?.content, "已从注册表移除仓库 `gamma`。");
  assert.equal(f.readRegistry().repos.gamma, undefined);

  const unknownRes = makeInteraction({ userId: operatorId, subcommand: "disable", repoId: "missing" });
  await handleReposCommandInteraction({ config: config(), operatorGroup: "operators", ops }, unknownRes.interaction);
  assert.equal(unknownRes.replies[0]?.content, "找不到指定的仓库注册项。");
});

test("discord_dialogue canUseTool permits inspect(repos/health) in 0-workflow channels while enforcing start_work isolation", context => {
  const dir = mkdtempSync(join(tmpdir(), "dialogue-repos-gate-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test");
  context.after(() => eventStore.close());
  const store = new DurableStore(eventStore);
  const shutdown = new AbortController();

  const service = createDialogueService({
    store,
    agent: { openDialogue: async () => 1 as never, runDialogue: async () => null },
    port: { find: async () => undefined, send: async () => "m1" },
    secrets: () => [],
    allowedReposAt: (_g, channelId) => (channelId === "ask-ch" ? [] : undefined),
    workReposAt: (_g, channelId) => (channelId === "ask-ch" ? [] : undefined),
    shutdown: shutdown.signal,
    onError: assert.fail,
  });

  const configuredTurn = {
    requestId: "r1",
    submissionId: "s1" as never,
    allowedRepos: [],
    guildId: "g1",
    parentChannelId: "ask-ch",
    channelId: "ask-ch",
    messageId: "m1",
    authorId: "u1",
  };
  assert.equal(service.canUseTool(configuredTurn, { query: "repos" }), true);
  assert.equal(service.canUseTool(configuredTurn, { query: "health" }), true);
  assert.equal(service.canUseTool(configuredTurn, { query: "repos", repository: "owner/alpha" }), false);
  assert.equal(service.canUseTool(configuredTurn, { repository: "owner/alpha", objective: "test", capability: "read" }), false);

  const unconfiguredTurn = { ...configuredTurn, parentChannelId: "unknown-ch", channelId: "unknown-ch" };
  assert.equal(service.canUseTool(unconfiguredTurn, { query: "repos" }), false);
});
