import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createPreviewSecretCache, openNativeState, readNativeConfig, resolveSecret, trustedPath } from "./native_config.ts";
import { createSelfAuthorMatcher } from "./native_github.ts";
import { defaultDeployRoot, readRuntimeRelease } from "./runtime_release.ts";
import { EventStore } from "./event_store.ts";

const guild = "123456789012345678";
const channel = "123456789012345679";
const secret = "FAKE-PRIVATE-VALUE-DO-NOT-LOG";
const installationToken = "FAKE-GITHUB-INSTALLATION-TOKEN";
const discordToken = "FAKE-DISCORD-TOKEN";
const relayToken = "FAKE-RELAY-TOKEN";
const magpieKey = "FAKE-MAGPIE-KEY";

function assertNoCredentials(stdout: string, stderr: string) {
  for (const value of [installationToken, discordToken, magpieKey, relayToken]) {
    assert.ok(!stdout.includes(value) && !stderr.includes(value), "child output contains a synthetic credential");
  }
}
const repo = "owner/project";
const id = "b".repeat(64);
const workflowSchema = new URL("./docs/architecture/workflow-config-schema.md", import.meta.url);
const entry = fileURLToPath(new URL("./discord_bot.ts", import.meta.url));

function fixture(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "discord-native-"));
  const worktreeScratch = realpathSync(mkdtempSync(join(homedir(), "discord-native-wt-")));
  context.after(() => {
    rmSync(directory, { recursive: true, force: true });
    rmSync(worktreeScratch, { recursive: true, force: true });
  });
  const root = join(directory, "trusted");
  const repoRoot = join(root, "repository");
  const skillPath = join(repoRoot, "SKILL.md");
  mkdirSync(repoRoot, { recursive: true });
  writeFileSync(skillPath, "synthetic skill");
  const path = join(directory, "settings.local.json");
  const workflowPath = join(directory, "workflow.json");
  const globalPath = join(directory, "control-plane.json");
  const stateDir = join(directory, "state");
  const instance = {
    version: 1, stateDir, globalConfig: globalPath, workflowConfigs: [workflowPath], trustedRoots: [root],
    githubApps: { executor: { ghProfile: "local-agent" }, reviewer: { ghProfile: "grok-bot" } },
    approverGroups: { maintainers: { discordUserIds: [guild], githubUserIds: ["42"] } },
    relay: { baseUrl: "https://relay.example.test/", consumerId: "unit", secretRef: "env:C1_RELAY" },
    discord: { guildId: guild, channelIds: { project: channel }, secretRef: "env:C1_DISCORD" },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "group/fake", secretRef: "env:C1_MAGPIE" },
    web: { secretRef: "keychain:Fake Viewer" },
  };
  const global = {
    version: 1, bucketSeconds: 3600, discordPresentation: { mode: "daily", timezone: "Asia/Shanghai", hourlyThreads: { enabled: false } },
    webListener: { host: "127.0.0.1", port: 5432 }, callbackListener: { host: "127.0.0.1", port: 5433 },
    transaction: { maxConcurrentTransactions: 2, leaseSeconds: 30, heartbeatSeconds: 10, dispatchTimeoutSeconds: 20, approvalTimeoutSeconds: 3600 },
    relayTransport: "sse",
  };
  const workflow = {
    version: 1, repository: "Owner/Project", repoRoot, entrySkill: skillPath,
    identityProfiles: { execution: "executor", review: "reviewer" }, discordChannel: "project",
    approval: { approverGroup: "maintainers", discord: true, github: true },
    actions: { CONSULT: "read", EXEC: "execute", REVIEW: "review", NOTIFY: "notify", SILENT: "record" },
    issue: {
      primaryLabelPattern: "^type:", stageSource: { kind: "github-organization-issue-field", field: "stage", reconcileSeconds: 60 },
      stageKeys: ["empty", "ready"], emptyStageKey: "empty", matrix: { "type:task": { empty: "CONSULT", ready: "EXEC" } },
      fallback: { empty: "CONSULT", ready: "NOTIFY" }, overrides: [{ label: "type:task", stage: "ready", description: "synthetic action" }],
    },
    pullRequest: { subscriptionFirst: true, includeDrafts: true, authors: "all", unsubscribed: "REVIEW" },
  };
  function save() {
    writeFileSync(path, JSON.stringify(instance), { mode: 0o600 });
    writeFileSync(globalPath, JSON.stringify(global));
    writeFileSync(workflowPath, JSON.stringify(workflow));
  }
  save();
  return { directory, worktreeScratch, path, stateDir, root, repoRoot, skillPath, instance, global, workflow, workflowPath, globalPath, save };
}

test("native self-deploy config validates trusted paths, references, labels and defaults", context => {
  const f = fixture(context);
  const base = { operatorGroup: "maintainers", repoPath: f.repoRoot,
    launchAgentLabel: "com.example.bot", helperLabel: "com.example.bot-deployer", allowedChannelAliases: ["project"] };
  const read = (selfDeploy: unknown) => {
    writeFileSync(f.path, JSON.stringify({ ...f.instance, selfDeploy }));
    return readNativeConfig(f.path).instance.selfDeploy;
  };
  assert.equal(read(undefined), undefined);
  assert.deepEqual(read(base), { ...base, repoPath: realpathSync(f.repoRoot), deployRoot: defaultDeployRoot, preRestartTypecheck: true, timeoutSec: 300 });
  assert.equal(read({ ...base, deployRoot: join(f.directory, "dist") })?.deployRoot, join(realpathSync(f.directory), "dist"));
  assert.equal(read({ ...base, preRestartTypecheck: false, timeoutSec: 30 })?.preRestartTypecheck, false);
  const escape = join(f.root, "escape");
  symlinkSync(f.directory, escape);
  for (const [overrides, error] of [
    [{ unexpected: true }, /selfDeploy.*未知的配置字段/],
    [{ operatorGroup: "toString" }, /operatorGroup/],
    [{ launchAgentLabel: "gui/1/bot" }, /launchAgentLabel/],
    [{ launchAgentLabel: "." }, /launchAgentLabel/],
    [{ launchAgentLabel: "com.example.bot\n" }, /launchAgentLabel/],
    [{ helperLabel: "-deployer" }, /helperLabel/],
    [{ helperLabel: "com.example.deployer\n" }, /helperLabel/],
    [{ helperLabel: base.launchAgentLabel }, /helperLabel/],
    [{ allowedChannelAliases: ["toString"] }, /allowedChannelAliases/],
    [{ allowedChannelAliases: [] }, /allowedChannelAliases/],
    [{ allowedChannelAliases: ["project", "project"] }, /allowedChannelAliases/],
    [{ repoPath: escape }, /repoPath.*受信/],
    [{ repoPath: join(f.repoRoot, "missing") }, /repoPath.*目录/],
    [{ repoPath: f.skillPath }, /repoPath.*目录/],
    [{ deployRoot: "relative" }, /deployRoot/],
    [{ deployRoot: "/tmp/../elsewhere" }, /deployRoot/],
    [{ deployRoot: "/tmp/invalid\0root" }, /deployRoot/],
    [{ stdoutLog: "relative" }, /stdoutLog/],
    [{ stderrLog: "/tmp/../escape.log" }, /stderrLog/],
    [{ timeoutSec: 29 }, /timeoutSec/],
    [{ timeoutSec: 1801 }, /timeoutSec/],
    [{ preRestartTypecheck: "true" }, /preRestartTypecheck/],
  ] as const) assert.throws(() => read({ ...base, ...overrides }), error);
});

test("native self-deploy rejects release roots overlapping the canonical Git source", context => {
  const f = fixture(context);
  const alias = join(f.directory, "source-alias");
  symlinkSync(f.repoRoot, alias);
  for (const deployRoot of [f.repoRoot, f.root, join(f.repoRoot, "not-yet", "dist"), join(alias, "dist")]) {
    writeFileSync(f.path, JSON.stringify({ ...f.instance, selfDeploy: { operatorGroup: "maintainers", repoPath: f.repoRoot,
      launchAgentLabel: "com.example.bot", helperLabel: "com.example.deployer", deployRoot } }));
    assert.throws(() => readNativeConfig(f.path), /selfDeploy.deployRoot.*相互独立/);
  }
});

test("native configuration pins dist layers when current is repointed", context => {
  const f = fixture(context);
  const dist = join(f.directory, "dist");
  const current = join(dist, "current");
  f.instance.globalConfig = join(current, "config", "control-plane.json");
  f.instance.workflowConfigs = [join(current, "config", "workflow.json")];
  f.save();
  const releases = ["aaaaaaa-first", "bbbbbbb-second"].map((id, index) => {
    const config = join(dist, "releases", id, "config");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "control-plane.json"), JSON.stringify({ ...f.global, objectReconcileSeconds: (index + 1) * 120 }));
    writeFileSync(join(config, "workflow.json"), JSON.stringify({ ...f.workflow, repository: `owner/release-${index}` }));
    return realpathSync(config);
  });
  symlinkSync("releases/aaaaaaa-first", current);
  const first = readNativeConfig(f.path);
  const next = join(dist, "next");
  symlinkSync("releases/bbbbbbb-second", next);
  renameSync(next, current);
  writeFileSync(f.globalPath, "invalid dev config");
  writeFileSync(f.workflowPath, "invalid dev config");
  const second = readNativeConfig(f.path);
  for (const [index, loaded] of [first, second].entries()) {
    assert.equal(loaded.instance.globalConfig, join(releases[index], "control-plane.json"));
    assert.deepEqual(loaded.instance.workflowConfigs, [join(releases[index], "workflow.json")]);
    assert.equal(loaded.global.objectReconcileSeconds, (index + 1) * 120);
    assert.deepEqual([...loaded.workflows.keys()], [`owner/release-${index}`]);
  }
});

test("runtime schemas are the documented Draft 2020-12 schemas", () => {
  const blocks = [...readFileSync(workflowSchema, "utf8").matchAll(/```json\n([\s\S]+?)\n```/g)]
    .map(([, body]) => JSON.parse(body)).filter(block => Object.hasOwn(block, "$schema"));
  assert.equal(blocks.length, 4);
  for (const [index, layer] of ["instance", "control-plane", "workflow.v2", "channels.override"].entries()) {
    const url = new URL(`./config/schema/${layer}.schema.json`, import.meta.url);
    assert.deepEqual(JSON.parse(readFileSync(url, "utf8")), blocks[index]);
  }
});

test("native broadcast exclusions default to empty and validate logins and positive user IDs", context => {
  const f = fixture(context);
  assert.deepEqual(readNativeConfig(f.path).global.discordPresentation.excludeGithubAuthors, []);
  for (const [excludeGithubAuthors, valid] of [[['Ext-Bot[bot]', '123456'], true], [[], true],
    [[''], false], [['a', 'a'], false], [['0'], false], [['01'], false], [[42], false], [['Display Name'], false], [['foo--bar'], false]] as const) {
    writeFileSync(f.globalPath, JSON.stringify({ ...f.global, discordPresentation: { ...f.global.discordPresentation, excludeGithubAuthors } }));
    if (valid) assert.deepEqual(readNativeConfig(f.path).global.discordPresentation.excludeGithubAuthors, excludeGithubAuthors);
    else assert.throws(() => readNativeConfig(f.path), /excludeGithubAuthors/);
  }
});

test("self authors match only verified App and human identities plus explicit exclusions", () => {
  const isSelfAuthor = createSelfAuthorMatcher({
    "local-agent": { botUserId: 41, authorName: "Exec-Login" },
    "grok-bot": { botUserId: 42, authorName: "Reviewer Display Name" },
    unverified: { botUserId: 43, authorName: "omitted-actor" },
    human: { login: "Human-Login", authorName: "Human-Alias", githubUserId: 44, userId: 45 },
  }, new Map([["local-agent", { slug: "Local-App" }], ["grok-bot", { slug: "Review-App" }]]), ["Extra-Login", "46"]);
  for (const login of ["local-app[BOT]", "review-app[bot]", "Human-Login", "human-alias", "extra-login"]) {
    assert.equal(isSelfAuthor({ login }), true, login);
  }
  for (const id of [41, "42", 44, "45", 46, "46"]) assert.equal(isSelfAuthor({ login: "renamed", id }), true, String(id));
  for (const author of [undefined, {}, { login: "exec-login", id: 8 }, { login: "Reviewer Display Name" }, { login: "omitted-actor", id: 43 },
    { login: "46", id: "046" }, { login: "review-app" }]) assert.equal(isSelfAuthor(author), false, JSON.stringify(author));
  const humanDisplayName = createSelfAuthorMatcher({ human: { authorName: "A Human", userId: Number.MAX_SAFE_INTEGER + 1 } }, new Map());
  assert.equal(humanDisplayName({ login: "A Human", id: Number.MAX_SAFE_INTEGER + 1 }), false);
});

test("object reconciliation defaults to 900 seconds and validates an explicit interval", (context) => {
  const f = fixture(context);
  assert.equal(readNativeConfig(f.path).global.objectReconcileSeconds, 900);
  writeFileSync(f.globalPath, JSON.stringify({ ...f.global, objectReconcileSeconds: 600 }));
  assert.equal(readNativeConfig(f.path).global.objectReconcileSeconds, 600);
  for (const objectReconcileSeconds of [59, 2_147_484, "600", 600.5]) {
    writeFileSync(f.globalPath, JSON.stringify({ ...f.global, objectReconcileSeconds }));
    assert.throws(() => readNativeConfig(f.path), /objectReconcileSeconds/);
  }
});

test("retired scheduler settings are inert while lifecycle bounds still apply", context => {
  const f = fixture(context);
  const loaded = readNativeConfig(f.path).global;
  assert.equal(Object.hasOwn(loaded, "bucketSeconds"), false);
  assert.equal(Object.hasOwn(loaded, "bucketSchedule"), false);
  assert.equal(Object.hasOwn(loaded.discordPresentation, "hourlyThreads"), false);
  assert.equal(loaded.callbackListener, undefined);
  assert.deepEqual(loaded.transaction, { ...f.global.transaction, unclosedTurnGraceSeconds: 60, blockedGraceSeconds: 30,
    errorGraceSeconds: 15, progressTimeoutSeconds: 3600, queueAgingSeconds: 900 });
  const write = (transaction: object) => writeFileSync(f.globalPath, JSON.stringify({ ...f.global, transaction }));
  write({ ...f.global.transaction, blockedGraceSeconds: 20 });
  assert.equal(readNativeConfig(f.path).global.transaction.blockedGraceSeconds, 20);
  write({ ...f.global.transaction, queueAgingSeconds: 0 });
  assert.throws(() => readNativeConfig(f.path), /queueAgingSeconds/);
});

test("directChat accepts only a boolean for a configured Discord alias and defaults off", (context) => {
  const f = fixture(context);
  assert.equal(readNativeConfig(f.path).global.channels, undefined);
  const configure = (channels: unknown) => writeFileSync(f.globalPath, JSON.stringify({ ...f.global, channels }));
  configure({ project: {} });
  assert.equal(readNativeConfig(f.path).global.channels?.project.directChat ?? false, false);
  configure({ project: { directChat: true } });
  assert.equal(readNativeConfig(f.path).global.channels?.project.directChat, true);
  configure({ missing: { directChat: false } });
  assert.throws(() => readNativeConfig(f.path), /未知 Discord 频道别名/);
  configure({ project: { directChat: "true" } });
  assert.throws(() => readNativeConfig(f.path), /directChat/);
});

test("loads the strict layers, canonical paths, normalized repositories and the frozen workflow revision", (context) => {
  const f = fixture(context);
  const config = readNativeConfig(f.path);
  assert.deepEqual([...config.workflows.keys()], [repo]);
  assert.equal(config.workflows.get(repo)?.repoRoot, realpathSync.native(f.repoRoot));
  assert.equal(config.workflows.get(repo)?.entrySkill, realpathSync.native(f.skillPath));
  assert.match(config.workflows.get(repo)!.configRevision, /^[a-f0-9]{64}$/);
  assert.equal(trustedPath(f.repoRoot, config.trustedRoots, "worktree"), realpathSync.native(f.repoRoot));
  assert.equal(config.global.discordPresentation.mode, "daily", "legacy broadcast configuration remains valid");
  assert.equal(config.global.discordPresentation.timezone, "Asia/Shanghai");
  assert.equal(config.global.transaction.approvalTimeoutSeconds, 3600);
  const { approvalTimeoutSeconds: _legacy, ...transaction } = f.global.transaction;
  writeFileSync(f.globalPath, JSON.stringify({ ...f.global, transaction }));
  assert.equal(readNativeConfig(f.path).global.transaction.approvalTimeoutSeconds, undefined);
  assert.equal(resolveSecret(f.instance.discord.secretRef, { C1_DISCORD: secret }), secret);
});

test("validates optional Git short branch names when loading workflow configuration", (context) => {
  const f = fixture(context);
  assert.equal(Object.hasOwn(readNativeConfig(f.path).workflows.get(repo)!, "baseBranch"), false);
  for (const baseBranch of ["dev", "release/2026.12", "release/1.2-rc"]) {
    writeFileSync(f.workflowPath, JSON.stringify({ ...f.workflow, baseBranch }));
    assert.equal(readNativeConfig(f.path).workflows.get(repo)?.baseBranch, baseBranch);
  }
  for (const baseBranch of [null, 42, "", "HEAD", "--upload-pack=x", "/dev", "dev/", "dev.", "dev.lock",
    "a..b", "a//b", "a@{1}", "a/.b", "a.lock/b", "a b", "a\tb", "a\nb", "a\u00a0b", "a\u007fb", "a\u0085b",
    ...["~", "^", ":", "?", "*", "[", "\\"].map((character) => `a${character}b`)]) {
    writeFileSync(f.workflowPath, JSON.stringify({ ...f.workflow, baseBranch }));
    assert.throws(() => readNativeConfig(f.path), /仓库配置\[0\]\.baseBranch/, JSON.stringify(baseBranch));
  }
});

test("the retired botProtocolPath key is rejected", (context) => {
  const f = fixture(context);
  const read = (values: object) => {
    writeFileSync(f.workflowPath, JSON.stringify({ ...f.workflow, ...values }));
    return readNativeConfig(f.path).workflows.get(repo)!;
  };
  for (const values of [{ botProtocolPath: ".agents/skills/repo-domain/bot-protocol.md", baseBranch: "dev" }, { botProtocolPath: "" }]) {
    assert.throws(() => read(values), /未知的配置字段/);
  }
});
test("issue targets default to the canonical workflow repository and preserve an explicit empty allowlist", (context) => {
  const f = fixture(context);
  const read = (allowedIssueTargetRepos?: unknown) => {
    writeFileSync(f.workflowPath, JSON.stringify({ ...f.workflow, allowedIssueTargetRepos }));
    return readNativeConfig(f.path).workflows.get(repo)!.allowedIssueTargetRepos;
  };
  assert.deepEqual(read(), [repo]);
  assert.deepEqual(read([]), []);
  assert.deepEqual(read(["Sibling/Some_Repo"]), ["sibling/some_repo"]);
  for (const invalid of [null, ["foo"], ["foo/.."], ["foo/p", "Foo/P"], ["foo/p", "foo/p"], [" foo/p"], ["foo/p\n"], [42]]) {
    assert.throws(() => read(invalid), /allowedIssueTargetRepos/, JSON.stringify(invalid));
  }
});

test("project resource trust is opt-in and accepts only booleans", (context) => {
  const f = fixture(context);
  assert.equal(readNativeConfig(f.path).workflows.get(repo)?.trustProjectResources, undefined);
  for (const trustProjectResources of [true, false]) {
    writeFileSync(f.workflowPath, JSON.stringify({ ...f.workflow, trustProjectResources }));
    assert.equal(readNativeConfig(f.path).workflows.get(repo)?.trustProjectResources, trustProjectResources);
  }
  for (const trustProjectResources of [null, "true", 1, [], {}]) {
    writeFileSync(f.workflowPath, JSON.stringify({ ...f.workflow, trustProjectResources }));
    assert.throws(() => readNativeConfig(f.path), /仓库配置\[0\]\.trustProjectResources/, JSON.stringify(trustProjectResources));
  }
});

test("native loopback viewer credentials are optional and operator authentication can stand alone", (context) => {
  const f = fixture(context);
  const { web: _legacyWeb, ...instance } = f.instance;
  const operatorSecretRef = "env:C1_CONSOLE_OPERATOR";
  for (const [name, value] of [["C1_CONSOLE_OPERATOR", secret], ["C1_CONSOLE_RELAY", relayToken]]) {
    const previous = process.env[name];
    context.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
  const relay = { ...instance.relay, secretRef: "env:C1_CONSOLE_RELAY" };
  for (const webConfig of [{}, { operatorSecretRef }]) {
    writeFileSync(f.path, JSON.stringify({ ...instance, relay, web: webConfig }));
    const { instance: config } = readNativeConfig(f.path);
    assert.deepEqual(config.web, webConfig);
    const credentials = createPreviewSecretCache(config, []);
    assert.equal(credentials.viewerSecret, undefined);
    assert.equal(credentials.resolveOperatorCredential?.(), "operatorSecretRef" in webConfig ? secret : undefined);
    assert.ok(credentials.presentationSecrets()?.includes(relayToken));
  }
});

test("rejects unknown fields at nested levels in each layer, omitting both field and value", (context) => {
  const f = fixture(context);
  for (const [path, malformed] of [
    [f.path, { ...f.instance, githubApps: { ...f.instance.githubApps, reviewer: { ghProfile: "grok-bot", [secret]: secret } } }],
    [f.globalPath, { ...f.global, channels: { project: { triggerMode: "all_authorized", [secret]: secret } } }],
    [f.workflowPath, { ...f.workflow, issue: { ...f.workflow.issue, overrides: [{ ...f.workflow.issue.overrides[0], [secret]: secret }] } }],
  ] as const) {
    writeFileSync(path, JSON.stringify(malformed));
    assert.throws(() => readNativeConfig(f.path), (error: Error) => /未知的配置字段/.test(error.message) && !error.message.includes(secret));
    f.save();
  }
  writeFileSync(f.path, `{"${secret}":invalid`);
  assert.throws(() => readNativeConfig(f.path), (error: Error) => /有效的 JSON/.test(error.message) && !error.message.includes(secret));
});

test("rejects dangling or conflicting identities, repositories, channels, approvals and workflow coordinates", (context) => {
  const f = fixture(context);
  function check(overrides: Record<string, unknown>, message: RegExp) {
    writeFileSync(f.workflowPath, JSON.stringify({ ...f.workflow, ...overrides }));
    assert.throws(() => readNativeConfig(f.path), message);
  }
  for (const identityProfiles of [{ execution: "reviewer", review: "executor" }, { execution: "executor", review: "executor" }, { execution: "toString", review: "reviewer" }]) {
    check({ identityProfiles }, /执行角色必须引用 local-agent/);
  }
  check({ discordChannel: "absent" }, /未登记的 Discord/);
  check({ approval: { ...f.workflow.approval, approverGroup: "absent" } }, /未登记的审批组/);
  check({ issue: { ...f.workflow.issue, overrides: [...f.workflow.issue.overrides, ...f.workflow.issue.overrides] } }, /唯一的有效标签与阶段/);
  check({ issue: { ...f.workflow.issue, primaryLabelPattern: "[" } }, /正则无效/);
  f.save();
  const duplicate = join(f.directory, "duplicate.json");
  writeFileSync(duplicate, JSON.stringify({ ...f.workflow, repository: repo }));
  f.instance.workflowConfigs.push(duplicate);
  f.save();
  assert.throws(() => readNativeConfig(f.path), /重复配置仓库/);
  rmSync(duplicate);
  symlinkSync(f.workflowPath, duplicate);
  assert.throws(() => readNativeConfig(f.path), /重复载入配置文件/);
});

test("checks listener bounds, IANA time zone, heartbeat and positive timeout bounds", (context) => {
  const f = fixture(context);
  for (const [overrides, expected] of [
    [{ webListener: { host: "127.0.0.1", port: 1023 } }, /webListener.port/],
    [{ webListener: { host: "127.0.0.1", port: 65536 } }, /webListener.port/],
    [{ webListener: { host: "0.0.0.0", port: 5432 } }, /webListener.host/],
    [{ discordPresentation: { ...f.global.discordPresentation, timezone: "+01:00" } }, /IANA/],
    [{ discordPresentation: { ...f.global.discordPresentation, timezone: "Asia/Nonexistent" } }, /IANA/],
    [{ transaction: { ...f.global.transaction, leaseSeconds: 10 } }, /心跳间隔必须小于租期/],
    [{ transaction: { ...f.global.transaction, heartbeatSeconds: 0 } }, /heartbeatSeconds/],
    [{ transaction: { ...f.global.transaction, dispatchTimeoutSeconds: 1.5 } }, /dispatchTimeoutSeconds/],
    ...["", "magpie /group/leader", "magpie/group/leader\n", "magpie/group/\u0081leader"].map(runnerModel =>
      [{ transaction: { ...f.global.transaction, runnerModel } }, /runnerModel/] as const),
    [{ transaction: { ...f.global.transaction, approvalTimeoutSeconds: 0 } }, /approvalTimeoutSeconds/],
  ] as const) {
    writeFileSync(f.globalPath, JSON.stringify({ ...f.global, ...overrides }));
    assert.throws(() => readNativeConfig(f.path), expected);
  }
});

test("blocks symlink and traversal escapes while resolving in-root links", (context) => {
  const f = fixture(context);
  const adjacent = `${f.root}-adjacent`;
  mkdirSync(adjacent);
  writeFileSync(join(adjacent, "SKILL.md"), "outside skill");
  const link = join(f.root, "escape");
  symlinkSync(adjacent, link, "dir");
  assert.throws(() => trustedPath(link, [realpathSync.native(f.root)], "worktree"), /超出受信路径/);
  f.workflow.entrySkill = join(link, "SKILL.md");
  f.save();
  assert.throws(() => readNativeConfig(f.path), /entrySkill 超出受信路径/);
  f.workflow.entrySkill = f.skillPath;
  f.workflow.repoRoot = `${f.root}/../trusted-adjacent`;
  f.save();
  assert.throws(() => readNativeConfig(f.path), /repoRoot.*上级目录跳转/);
  const safeLink = join(f.root, "alias");
  symlinkSync(f.repoRoot, safeLink, "dir");
  f.workflow.repoRoot = safeLink;
  f.save();
  assert.equal(readNativeConfig(f.path).workflows.get(repo)?.repoRoot, realpathSync.native(f.repoRoot));
});

test("enforces private file permissions and only accepts env and Keychain secret references", (context) => {
  const f = fixture(context);
  chmodSync(f.path, 0o640);
  assert.throws(() => readNativeConfig(f.path), /0600/);
  chmodSync(f.path, 0o600);
  const alias = join(f.directory, "alias.json");
  symlinkSync(f.path, alias);
  assert.throws(() => readNativeConfig(alias), /无法读取配置文件/);
  chmodSync(f.directory, 0o755);
  assert.throws(() => readNativeConfig(f.path), /私有目录/);
  chmodSync(f.directory, 0o700);
  for (const invalid of [`literal:${secret}`, "env:bad name", "keychain:"]) {
    f.instance.discord.secretRef = invalid;
    f.save();
    assert.throws(() => readNativeConfig(f.path), (error: Error) => /secretRef/.test(error.message) && !error.message.includes(secret));
  }
  assert.throws(() => resolveSecret(`env:${secret}`, {}), (error: Error) => !error.message.includes(secret));
  f.instance.discord.secretRef = "env:C1_DISCORD";
  f.instance.relay.baseUrl = `https://user:${secret}@relay.example.test/`;
  f.save();
  assert.throws(() => readNativeConfig(f.path), (error: Error) => /relay.baseUrl/.test(error.message) && !error.message.includes(secret));
});

test("rejects invalid raw URI characters and empty query or fragment delimiters", (context) => {
  const f = fixture(context);
  for (const endpoint of [
    "https://relay.example.test\\api/",
    "https://relay.example.test?",
    "https://relay.example.test#",
    "https://relay.example.test/with space",
    "https://relay.example.test/<bad>",
    "https://relay.example.test/%z0",
  ]) {
    f.instance.relay.baseUrl = endpoint;
    f.save();
    assert.throws(() => readNativeConfig(f.path), /relay.baseUrl/);
  }
  f.instance.relay.baseUrl = "https://relay.example.test/api/%7Ev1";
  f.save();
  assert.equal(readNativeConfig(f.path).instance.relay.baseUrl, f.instance.relay.baseUrl);
});

test("isolates state locks and refuses linked SQLite files", (context) => {
  const f = fixture(context);
  const lock = openNativeState(f.stateDir);
  try {
    assert.throws(() => openNativeState(f.stateDir), /已有实例/);
    openNativeState(join(f.directory, "other-state")).close();
  } finally {
    lock.close();
  }
  openNativeState(f.stateDir).close();
  symlinkSync(f.workflowPath, join(f.stateDir, `github-discord.${channel}.sqlite3-wal`));
  assert.throws(() => openNativeState(f.stateDir), /不安全的状态文件/);
});

async function childFixture(f: ReturnType<typeof fixture>) {
  // The child exercises default viewing without a configured viewer credential.
  const trustedRoots = [...new Set([...f.instance.trustedRoots, f.worktreeScratch])];
  writeFileSync(f.path, JSON.stringify({ ...f.instance, trustedRoots, web: {} }));
  const home = join(f.directory, "home");
  const registry = join(home, ".pi", "agent");
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  writeFileSync(join(registry, "trust.json"), JSON.stringify({ [f.worktreeScratch]: true }), { mode: 0o600 });
  const profiles = Object.fromEntries(["local-agent", "grok-bot"].map((profile, index) => {
    const path = join(registry, `${profile}.pem`);
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeFileSync(path, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
    return [profile, { appId: index + 11, slug: `synthetic-${profile}`, privateKeyPath: path }];
  }));
  writeFileSync(join(registry, "gh-agent-identity.json"), JSON.stringify({ profiles }), { mode: 0o600 });
  const publicKeys = Object.fromEntries(Object.values(profiles).map(({ appId, privateKeyPath }) => [appId,
    createPublicKey(readFileSync(privateKeyPath)).export({ format: "pem", type: "spki" }),
  ]));
  const tools = join(f.directory, "bin");
  mkdirSync(tools);
  writeFileSync(join(tools, "hc"), `#!/bin/sh
case "$1" in
  ls) printf '%s\\n' '{"terminals":[]}' ;;
  run) printf '%s\\n' 't999' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(tools, "wt"), `#!${process.execPath}
const path = require('node:path');
const args = process.argv.slice(2);
const template = ${JSON.stringify(`${f.worktreeScratch}/{{ repo }}/{{ branch | sanitize }}`)};
if (args[0] === 'config') console.log(JSON.stringify({ user: { config: { 'worktree-path': template } } }));
else if (args[0] === 'step') {
  const [, branch, tpl] = args[4].match(/^\\{% set branch = "([^"]+)" %\\}(.*)$/);
  console.log(JSON.stringify({ result: tpl.replace('{{ repo }}', path.basename(process.cwd())).replace('{{ branch | sanitize }}', branch.replaceAll('/', '-')) }));
} else process.exitCode = 1;
`, { mode: 0o700 });
  const preload = join(f.directory, "fake-adapters.mjs");
  writeFileSync(preload, `
    import assert from 'node:assert/strict';
    import { verify } from 'node:crypto';
    import { Client, Events, MessageFlags } from ${JSON.stringify(import.meta.resolve("discord.js"))};
    const mode = process.env.C1_MODE;
    const installationToken = ${JSON.stringify(installationToken)};
    const discordToken = ${JSON.stringify(discordToken)};
    const relayToken = ${JSON.stringify(relayToken)};
    const magpieKey = ${JSON.stringify(magpieKey)};
    const keys = ${JSON.stringify(publicKeys)};
    const channel = ${JSON.stringify(channel)};
    const guild = ${JSON.stringify(guild)};
    const loopbackFetch = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      const auth = new Headers(options.headers).get('authorization');
      if (url.pathname === '/v1/chat/completions' && url.origin === 'http://127.0.0.1:3425') {
        assert.equal(mode, 'notify');
        assert.equal(auth, 'Bearer ' + magpieKey);
        const messages = JSON.parse(options.body).messages;
        const raw = messages.find(message => message.role === 'user').content;
        const input = JSON.parse(typeof raw === 'string' ? raw : raw.map(block => block.text).join(""));
        assert.equal(input.newEvents[0].url, 'https://github.com/owner/project/issues/1');
        assert.equal(input.newEvents[0].changeSummary, '议题已创建');
        assert.doesNotMatch(JSON.stringify(messages.filter(message => ['system', 'developer'].includes(message.role))), /releaseSummaries|otherEvents/);
        const separator = String.fromCharCode(10, 10);
        const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({ id: 'fake', object: 'chat.completion.chunk',
          created: 1, model: 'group/fake', choices: [{ index: 0, delta, finish_reason }] }) + separator;
        const content = '## owner/project' + separator + '🆕 新建 [Issue #1](https://github.com/owner/project/issues/1)';
        return new Response(chunk({ role: 'assistant', content }, null) + chunk({}, 'stop') + 'data: [DONE]' + separator,
          { headers: { 'Content-Type': 'text/event-stream' } });
      }
      assert.equal(options.redirect, 'error');
      if (url.origin === 'http://127.0.0.1:3425') {
        assert.equal(url.pathname, '/v1/models');
        assert.equal(auth, 'Bearer ' + magpieKey);
        if (mode === 'magpie-error') throw new Error(magpieKey);
        return Response.json({ data: [{ id: 'group/fake' }] });
      }
      if (url.origin === 'https://relay.example.test') {
        assert.equal(auth, 'Bearer ' + relayToken);
        assert.equal(options.headers['X-Relay-Consumer'], 'unit');
        if (url.pathname === '/v1/ack') {
          const { sequence } = JSON.parse(options.body);
          assert.equal(sequence, mode === 'pr-feed' ? 5 : 1);
          return Response.json({ acknowledged: sequence });
        }
        assert.equal(url.pathname, '/v1/events');
        const after = Number(url.searchParams.get('after'));
        if (mode === 'pr-feed' && after === 0) {
          const pointer = (sequence, event, action, extra = {}) => ({ sequence, event, action, deliveryId: 'feed-' + sequence,
            receivedAt: new Date().toISOString(), repository: { id: 55, fullName: 'owner/project' },
            object: { kind: 'pull_request', number: 1 }, ...extra });
          return Response.json({ nextAfter: 5, events: [
            pointer(1, 'push', undefined, { object: { kind: 'repository' }, pushRef: 'refs/heads/main', headSha: 'a'.repeat(40) }),
            pointer(2, 'pull_request', 'opened'),
            pointer(3, 'pull_request_review_comment', 'created', { commentId: 8 }),
            pointer(4, 'pull_request_review', 'submitted', { reviewId: 9 }),
            pointer(5, 'pull_request_review', 'submitted', { reviewId: 10 }),
          ] });
        }
        if ((mode === 'relay' || mode === 'notify') && after === 0) return Response.json({ nextAfter: 1, events: [{
          sequence: 1, deliveryId: 'fake-opened', receivedAt: new Date().toISOString(),
          repository: { id: 55, fullName: 'owner/project' }, object: { kind: mode === 'notify' ? 'issue' : 'pull_request', number: 1 },
          event: mode === 'notify' ? 'issues' : 'pull_request', action: 'opened',
        }] });
        return Response.json({ events: [], nextAfter: after });
      }
      assert.equal(url.origin, 'https://api.github.com');
      if (mode === 'notify' && ['/repos/owner/project', '/repos/owner/project/issues/1',
        '/repos/owner/project/issues/1/issue-field-values'].includes(url.pathname)) {
        assert.equal(auth, 'Bearer ' + installationToken);
        if (url.pathname === '/repos/owner/project') return Response.json({ id: 55, full_name: 'owner/project' });
        if (url.pathname === '/repos/owner/project/issues/1') {
          return Response.json({ number: 1, state: 'open', labels: [], updated_at: '2026-01-01T00:00:00Z' });
        }
        if (url.pathname === '/repos/owner/project/issues/1/issue-field-values') {
          return Response.json([{ issue_field_name: 'stage', data_type: 'single_select', value: 1, single_select_option: { name: 'ready' } }]);
        }
      }
      if (mode === 'hot-reload' && url.pathname === '/repos/owner/dwbonk-design/issues') {
        assert.equal(auth, 'Bearer ' + installationToken);
        return Response.json({ repository: 'owner/dwbonk-design' });
      }
      if (mode === 'mixed-case' && ['/repos/owner/project/issues', '/repos/owner/project/pulls'].includes(url.pathname.toLowerCase())) {
        assert.equal(auth, 'Bearer ' + installationToken);
        assert.equal(options.method, 'GET');
        return Response.json({ path: url.pathname });
      }
      if (url.pathname === '/repos/owner/project/pulls/1') {
        assert.equal(auth, 'Bearer ' + installationToken);
        if (mode !== 'pr-feed') setTimeout(() => console.log('fake PR read complete'), 100);
        return Response.json({ number: 1, head: { sha: 'a'.repeat(40) }, base: { repo: { id: 55 } },
          state: 'open', draft: mode !== 'pr-feed', closed_at: null, merged: false, updated_at: '2026-01-01T00:00:00Z',
          user: { id: 51, login: 'external-contributor' }, title: 'External PR' });
      }
      if (mode === 'pr-feed' && ['/repos/owner/project/pulls/comments/8', '/repos/owner/project/pulls/1/reviews/9', '/repos/owner/project/pulls/1/reviews/10'].includes(url.pathname)) {
        assert.equal(auth, 'Bearer ' + installationToken);
        const id = Number(url.pathname.split('/').at(-1));
        return Response.json({ id, pull_request_url: 'https://api.github.com/repos/owner/project/pulls/1',
          user: { id: id === 10 ? 52 : 51, login: id === 10 ? 'synthetic-grok-bot[bot]' : 'external-contributor' },
          ...(id === 8 ? { pull_request_review_id: 9 } : { state: 'APPROVED', body: 'Looks good @everyone',
            url: 'https://github.com/owner/project/pull/1#pullrequestreview-' + id }) });
      }
      if (url.pathname === '/repos/owner/project') return Response.json({ id: 55, full_name: 'Owner/Project' });
      if (mode === 'controlled-write' && url.pathname === '/repos/owner/project/issues' && options.method === 'POST') {
        assert.equal(auth, 'Bearer ' + installationToken + '-write');
        assert.equal(options.redirect, 'error');
        assert.deepEqual(JSON.parse(options.body), { title: 'Fixture issue', body: '' });
        return Response.json({ html_url: 'https://github.com/owner/project/issues/7' }, { status: 201 });
      }
      if (url.pathname === '/repos/owner/project/releases' || url.pathname === '/repos/owner/project/issues') {
        assert.equal(auth, 'Bearer ' + installationToken);
        if (url.pathname.endsWith('/issues')) setTimeout(() => console.log('fake discovery complete'), 50);
        return Response.json([]);
      }
      if (url.pathname === '/repos/owner/project/events') {
        console.log('unexpected Events API polling');
        throw new Error('native Events API polling');
      }
      const [head, claims, signature] = auth.slice(7).split('.');
      const { iss } = JSON.parse(Buffer.from(claims, 'base64url'));
      assert.equal(verify('RSA-SHA256', Buffer.from(head + '.' + claims), keys[iss], Buffer.from(signature, 'base64url')), true);
      if (url.pathname === '/app') {
        if (mode === 'interrupted') {
          await new Promise((_, reject) => {
            // Keep the child alive while this simulated network request is pending.
            const pendingRequest = setInterval(() => {}, 1_000);
            options.signal.addEventListener('abort', () => {
              clearInterval(pendingRequest);
              reject(new Error(installationToken));
            }, { once: true });
            console.log('fake app waiting');
          });
        }
        return Response.json({ id: mode === 'wrong-app' ? 99 : Number(iss), slug: iss === '11' ? 'synthetic-local-agent' : 'synthetic-grok-bot' });
      }
      if (url.pathname === (mode === 'mixed-case' ? '/repos/Owner/Project/installation' : '/repos/owner/project/installation')) {
        return mode === 'denied' && iss === '12' ? new Response(installationToken, { status: 404 })
          : Response.json({ app_id: Number(iss), id: Number(iss) + 100, suspended_at: null });
      }
      if (mode === 'hot-reload' && url.pathname === '/repos/owner/preflight/installation') {
        assert.equal(options.method, 'GET');
        return Response.json({ app_id: Number(iss), id: Number(iss) + 100, suspended_at: null,
          permissions: { contents: 'read', issues: 'write', pull_requests: 'read' } });
      }
      if (mode === 'hot-reload' && url.pathname === '/repos/owner/dwbonk-design/installation') {
        console.log('fake hot-add installation ' + iss);
        return Response.json({ app_id: Number(iss), id: Number(iss) + 100, suspended_at: null });
      }
      if (mode === 'hot-reload' && url.pathname === '/repos/owner/uninstalled/installation') {
        return new Response(null, { status: 404 });
      }
      assert.equal(url.pathname, '/app/installations/111/access_tokens');
      assert.equal(iss, '11');
      assert.equal(options.method, 'POST');
      const requested = JSON.parse(options.body);
      if (mode === 'controlled-write' && requested.permissions.issues === 'write') {
        assert.deepEqual(requested, { repositories: ['project'], permissions: { issues: 'write' } });
        console.log('fake GitHub issue write token request');
        return Response.json({ token: installationToken + '-write', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      }
      if (mode === 'hot-reload' && requested.repositories[0] === 'dwbonk-design') {
        assert.deepEqual(requested, { repositories: ['dwbonk-design'], permissions: { contents: 'read', issues: 'read', pull_requests: 'read' } });
        console.log('fake hot-add token request');
      } else {
        assert.deepEqual(requested, { repositories: [mode === 'mixed-case' ? 'Project' : 'project'],
          permissions: { contents: 'read', issues: 'read', pull_requests: 'read' } });
        console.log('fake GitHub token request');
      }
      if (mode === 'mint-denied') return new Response(installationToken, { status: 422 });
      return Response.json({ token: installationToken, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    };
    Client.prototype.login = async function (token) {
      assert.equal(token, discordToken);
      let posts = 0, edits = 0;
      this.rest.post = async (route, { body }) => {
        assert.equal(route, '/channels/' + channel + '/messages');
        assert.equal(body.enforce_nonce, true);
        assert.match(body.nonce, /^[a-f0-9]{24}$/);
        assert.equal(++posts, 1);
        return verifyCard(body, false);
      };
      this.rest.patch = async (route, { body }) => {
        assert.equal(mode, 'pr-feed');
        assert.equal(posts, 1);
        assert.equal(++edits, 1);
        assert.equal(route, '/channels/' + channel + '/messages/fake-pr-open');
        assert.deepEqual(body.attachments, []);
        return verifyCard(body, true);
      };
      function verifyCard(body, editing) {
        assert.deepEqual(body.allowed_mentions, { parse: [], replied_user: false });
        assert.equal(body.flags, MessageFlags.IsComponentsV2);
        assert.equal(body.content, undefined);
        assert.equal(body.embeds, undefined);
        assert.equal(body.components.length, 1);
        const [container] = body.components;
        assert.equal(container.type, 17);
        const [section, footer] = container.components;
        assert.equal(section.type, 9);
        assert.equal(section.components[0].type, 10);
        assert.equal(footer.type, 10);
        const text = section.components[0].content;
        const assertLink = url => assert.deepEqual(section.accessory, { type: 2, style: 5, label: '查看 GitHub', url });
        if (mode === 'pr-feed' || mode === 'relay') {
          assert.ok(footer.content.includes('external-contributor'), footer.content);
          if (!editing) {
            assert.ok(mode === 'relay' || text.includes('已提交'), text);
            assertLink('https://github.com/owner/project/pull/1');
            return { id: 'fake-pr-open' };
          }
          assertLink('https://github.com/owner/project/pull/1#pullrequestreview-9');
          assert.ok(text.includes('已批准'), text);
          assert.ok(!text.includes('APPROVED'), text);
          assert.ok(!text.includes('@everyone'), text);
          assert.ok(text.includes('最新 2 条动态'), text);
          setTimeout(() => console.log('fake external PR activity sent'), 100);
          return { id: 'fake-pr-open' };
        }
        if (mode === 'notify') {
          assertLink('https://github.com/owner/project/issues/1');
          assert.ok(text.includes('已创建'), text);
          setTimeout(() => console.log('fake event notification complete'), 100);
          return { id: 'fake-event-notification' };
        }
        throw new Error('unexpected Discord post in mode ' + mode);
      };
      if (mode === 'discord-error') throw new Error(discordToken);
      const consoleUrl = 'http://127.0.0.1:' + process.env.C1_WEB_PORT;
      const health = await loopbackFetch(consoleUrl + '/health', { signal: AbortSignal.timeout(2000) });
      assert.equal(health.status, 200);
      assert.equal(health.headers.get('set-cookie'), null);
      const snapshot = await health.json();
      assert.equal(snapshot.ok, true);
      assert.equal(snapshot.runtimeVersion, 3);
      this.emit(Events.ClientReady, {
        channels: { fetch: async (id) => ({ id, isSendable: () => true, isDMBased: () => false, guildId: guild }) },
        guilds: { fetch: async () => ({ commands: { fetch: async () => new Map(), set: async () => new Map() } }) },
      });
    };
    if (mode === 'reconnect') {
      const originalLogin = Client.prototype.login;
      let ready = false;
      Client.prototype.isReady = () => ready;
      Client.prototype.login = async function (token) {
        await originalLogin.call(this, token);
        const url = 'http://127.0.0.1:' + process.env.C1_WEB_PORT + '/health';
        const getReady = async () => (await (await loopbackFetch(url)).json()).ready;
        ready = true;
        assert.equal(await getReady(), true);
        ready = false;
        this.emit(Events.ShardDisconnect, {}, 0);
        this.emit(Events.ShardReconnecting, 0);
        assert.equal(await getReady(), false);
        ready = true;
        this.emit(Events.ShardResume, 0, 0);
        assert.equal(await getReady(), true);
        console.log('fake Discord reconnected');
      };
    }
    Client.prototype.destroy = async function () { console.log('fake Discord disconnected'); };
  `);
  // Reserve two distinct loopback ports together, then release them before starting the child.
  // The deployed LaunchAgent can own the default ports while the runtime tests run.
  const listeners = [createServer(), createServer()];
  try {
    const [webPort, callbackPort] = await Promise.all(listeners.map((listener) => new Promise<number>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", () => resolve((listener.address() as AddressInfo).port));
    })));
    f.global.webListener.port = webPort;
    f.global.callbackListener.port = callbackPort;
    writeFileSync(f.globalPath, JSON.stringify(f.global));
  } finally {
    await Promise.all(listeners.map((listener) => new Promise<void>((resolve) => listener.close(() => resolve()))));
  }
  const args = ["--import", preload, entry, "--instance", f.path];
  const options = (mode: string) => ({ cwd: f.directory, env: { HOME: home, USERPROFILE: home, PATH: `${tools}:/usr/bin:/bin`, C1_MODE: mode,
    C1_DISCORD: discordToken, C1_MAGPIE: magpieKey, C1_RELAY: relayToken, C1_WEB_PORT: String(f.global.webListener.port) } });
  return { args, options };
}

async function runUntil(args: string[], options: ReturnType<Awaited<ReturnType<typeof childFixture>>["options"]>, marker: string, finish: NodeJS.Signals) {
  const child = spawn(process.execPath, args, options);
  let stdout = "";
  let stderr = "";
  let sent = false;
  const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
  child.stdout.setEncoding("utf8").on("data", (data: string) => {
    stdout += data;
    if (!sent && stdout.includes(`${marker}\n`)) sent = child.kill(finish);
  });
  child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr += data; });
  const result = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  }).finally(() => clearTimeout(kill));
  assertNoCredentials(stdout, stderr);
  assert.ok(sent, `process did not reach marker ${marker}\n${stdout}\n${stderr}`);
  return { ...result, stdout, stderr };
}

test("native GitHub shares the scoped token across repository casing and mints with the original repository name", async context => {
  const f = fixture(context);
  const { args, options } = await childFixture(f);
  const source = `
    import assert from 'node:assert/strict';
    import { readNativeConfig } from ${JSON.stringify(import.meta.resolve("./native_config.ts"))};
    import { openNativeGitHub } from ${JSON.stringify(import.meta.resolve("./native_github.ts"))};
    const config = readNativeConfig(${JSON.stringify(f.path)});
    const workflow = config.workflows.get('owner/project');
    config.workflows.delete('owner/project');
    config.workflows.set('Owner/Project', { ...workflow, repository: 'Owner/Project' });
    const read = await openNativeGitHub(config, new AbortController().signal);
    for (const path of ['/repos/owner/project/issues', '/repos/oWnEr/pRoJeCt/pulls']) {
      const response = await read('https://api.github.com' + path);
      assert.deepEqual(await response.json(), { path });
    }
    await assert.rejects(read('https://api.github.com/repos/Owner/Private/issues'), /超出已验证的只读仓库范围/);
  `;
  const result = spawnSync(process.execPath, [...args.slice(0, 2), "--input-type=module", "-e", source],
    { ...options("mixed-case"), encoding: "utf8", timeout: 5_000 });
  assertNoCredentials(result.stdout, result.stderr);
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.equal(result.stdout.trim(), "fake GitHub token request");
});

test("GitHub hot-add verifies both installations and shares a scoped token before reading a newly allowed repository", async context => {
  const f = fixture(context);
  const { args, options } = await childFixture(f);
  const source = `
    import assert from 'node:assert/strict';
    import { readNativeConfig } from ${JSON.stringify(import.meta.resolve("./native_config.ts"))};
    import { openNativeGitHub } from ${JSON.stringify(import.meta.resolve("./native_github.ts"))};
    const config = readNativeConfig(${JSON.stringify(f.path)});
    const repos = new Set(['owner/project']);
    const excluded = [];
    const read = await openNativeGitHub(config, new AbortController().signal, fetch, undefined,
      { allowReadRepository: repo => repos.has(repo), excludedAuthors: () => excluded });
    const check = repo => read.githubAppCheck(repo, 'executor', new AbortController().signal);
    assert.deepEqual(await check('owner/preflight'), { ok: true, actorId: 'synthetic-local-agent[bot]' });
    assert.equal((await check('owner/project')).ok, false, 'missing permissions');
    assert.equal((await check('owner/uninstalled')).ok, false);
    await assert.rejects(read('https://api.github.com/repos/owner/preflight/issues'), /超出已验证的只读仓库范围/);
    const issues = 'https://api.github.com/repos/owner/dwbonk-design/issues';
    await assert.rejects(read(issues), /超出已验证的只读仓库范围/);
    repos.add('owner/dwbonk-design');
    for (const response of await Promise.all([read(issues), read(issues)])) {
      assert.deepEqual(await response.json(), { repository: 'owner/dwbonk-design' });
    }
    repos.delete('owner/dwbonk-design');
    await assert.rejects(read(issues), /超出已验证的只读仓库范围/);
    repos.add('owner/uninstalled');
    await assert.rejects(read('https://api.github.com/repos/owner/uninstalled/issues'), /未在配置仓库中有效安装/);
    const author = { login: 'External-Actor', id: 19 };
    assert.equal(read.isSelfAuthor(author), false);
    excluded.push('19');
    assert.equal(read.isSelfAuthor(author), true);
    excluded.pop();
    assert.equal(read.isSelfAuthor(author), false);
  `;
  const result = spawnSync(process.execPath, [...args.slice(0, 2), "--input-type=module", "-e", source],
    { ...options("hot-reload"), encoding: "utf8", timeout: 5_000 });
  assertNoCredentials(result.stdout, result.stderr);
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.deepEqual(result.stdout.trim().split("\n").sort(), ["fake GitHub token request", "fake hot-add installation 11",
    "fake hot-add installation 12", "fake hot-add token request"]);
});

test("the native read port refuses every write and stays inside verified repositories", async context => {
  const f = fixture(context);
  const { args, options } = await childFixture(f);
  const source = `
    import assert from 'node:assert/strict';
    import { readNativeConfig } from ${JSON.stringify(import.meta.resolve("./native_config.ts"))};
    import { openNativeGitHub } from ${JSON.stringify(import.meta.resolve("./native_github.ts"))};
    const config = readNativeConfig(${JSON.stringify(f.path)});
    const read = await openNativeGitHub(config, new AbortController().signal);
    const issues = 'https://api.github.com/repos/owner/project/issues';
    await assert.rejects(read(issues, { method: 'POST' }), /只读仓库范围/);
    await assert.rejects(read.fetchControlledWrite(issues, { method: 'DELETE' }), /接口范围/);
    await assert.rejects(read.fetchControlledWrite(issues + '?page=1', { method: 'POST' }), /接口范围/);
    await assert.rejects(read.fetchControlledWrite('https://example.test/repos/owner/project/issues', { method: 'POST' }), /接口范围/);
    await assert.rejects(read.fetchControlledWrite('https://api.github.com/repos/owner/private/issues', { method: 'POST' }), /接口范围/);
  `;
  const result = spawnSync(process.execPath, [...args.slice(0, 2), "--input-type=module", "-e", source],
    { ...options("read-only"), encoding: "utf8", timeout: 5_000 });
  assertNoCredentials(result.stdout, result.stderr);
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.equal(result.stdout.trim(), "fake GitHub token request");
});

test("native health follows the current Discord gateway readiness through disconnect and reconnect", async context => {
  const f = fixture(context);
  const { args, options } = await childFixture(f);
  const result = await runUntil(args, options("reconnect"), "fake Discord reconnected", "SIGTERM");
  assert.equal(result.code, 0, result.stderr);
});

test("native process ACKs the relay page and stores the verified pointer without a legacy dispatch", async (context) => {
  const f = fixture(context);
  const { args, options } = await childFixture(f);
  const result = await runUntil(args, options("relay"), "fake PR read complete", "SIGTERM");
  assert.equal(result.code, 0, result.stderr);
  using db = new DatabaseSync(join(f.stateDir, "events.sqlite3"), { readOnly: true });
  // One relay cursor row in the control store's event_cursors table, acknowledged after the inbox commit.
  const cursors = db.prepare("SELECT consumer_id, delivery_id, cursor_value FROM event_cursors WHERE source = 'relay'").all();
  assert.deepEqual(cursors.map(row => ({ ...row })), [{ consumer_id: "unit", delivery_id: "relay:cursor", cursor_value: JSON.stringify({ persisted: 1, acknowledged: 1 }) }]);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'event_cursor'").get(), undefined);
  const state = JSON.parse(db.prepare("SELECT state FROM event_inbox WHERE sequence = 1").get()!.state as string);
  assert.equal(state.kind, "pull_request");
  assert.equal(state.headSha, "a".repeat(40));
  for (const table of ["transactions", "event_routes", "work_index"]) assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(table), undefined, table);
});

test("native process broadcasts an external PR opening and review from deterministic templates, ignoring push and self-authored reviews", async context => {
  const f = fixture(context);
  const { args, options } = await childFixture(f);
  const result = await runUntil(args, options("pr-feed"), "fake external PR activity sent", "SIGTERM");
  assert.equal(result.code, 0, result.stderr);
  using events = new DatabaseSync(join(f.stateDir, "events.sqlite3"), { readOnly: true });
  // Push is ignored; the PR opening and both review events are processed, and the queue keeps only external reviews.
  assert.deepEqual(events.prepare("SELECT sequence, status FROM event_inbox ORDER BY sequence").all().map(row => ({ ...row })),
    [{ sequence: 1, status: "ignored" }, { sequence: 2, status: "processed" }, { sequence: 3, status: "processed" },
      { sequence: 4, status: "processed" }, { sequence: 5, status: "processed" }]);
  // Both sources announce review 9. The PR card is edited exactly once.
  assert.deepEqual(events.prepare("SELECT action, message_id FROM discord_deliveries ORDER BY rowid").all().map(r => [r.action, r.message_id]),
    [["send", "fake-pr-open"], ["edit", "fake-pr-open"]]);
  assert.deepEqual(events.prepare("SELECT status, count(*) AS count FROM event_pr_broadcasts GROUP BY status ORDER BY status").all().map(row => ({ ...row })),
    [{ status: "sent", count: 3 }, { status: "skipped", count: 1 }]);
  assert.equal(events.prepare("SELECT count(*) AS count FROM event_cursors WHERE consumer_id = 'github-events'").get()?.count, 2);
  assert.equal(events.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'transactions'").get(), undefined);
});

test("native process hands a v2 notice route to the control plane, which posts a redacted template with a stable nonce", async (context) => {
  const f = fixture(context);
  writeFileSync(f.workflowPath, JSON.stringify({ version: 2, repository: f.workflow.repository, repoRoot: f.workflow.repoRoot,
    discordChannel: f.workflow.discordChannel, approval: f.workflow.approval, serviceIdentity: { actorId: "fixture", githubApp: "executor" },
    routing: { defaultRoute: "notice" }, stageSource: f.workflow.issue.stageSource }));
  const { args, options } = await childFixture(f);
  const result = await runUntil(args, options("notify"), "fake event notification complete", "SIGTERM");
  assert.equal(result.code, 0, result.stderr);
  using db = new DatabaseSync(join(f.stateDir, "events.sqlite3"), { readOnly: true });
  assert.equal(db.prepare("SELECT status FROM event_inbox WHERE sequence = 1").get()?.status, "processed");
  // The control plane records the delivery it acted on.
  assert.deepEqual(db.prepare("SELECT consumer_id, repo FROM event_cursors WHERE source = 'github'").all().map(row => ({ ...row })),
    [{ consumer_id: "github-events", repo: "owner/project" }]);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'transactions'").get(), undefined);
  assert.doesNotMatch(result.stdout, /unexpected Events API polling/);
});

test("native startup rejects an uncovered review installation and suppresses credential-bearing adapter failures", async (context) => {
  const { args, options } = await childFixture(fixture(context));
  for (const [mode, expected] of [
    ["wrong-app", /GitHub App 身份验证失败/],
    ["denied", /未在配置仓库中有效安装/],
    ["magpie-error", /无法连接 Magpie/],
    ["discord-error", /Discord 登录失败/],
  ] as const) {
    const result = spawnSync(process.execPath, args, { ...options(mode), encoding: "utf8", timeout: 5_000 });
    assertNoCredentials(result.stdout, result.stderr);
    assert.equal(result.status, 1, result.stderr || String(result.error));
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stdout, /discord-project-bot ready/);
  }
});

test("native startup never declares readiness when GitHub denies the required read token", async (context) => {
  const { args, options } = await childFixture(fixture(context));
  const result = spawnSync(process.execPath, args, { ...options("mint-denied"), encoding: "utf8", timeout: 5_000 });
  assertNoCredentials(result.stdout, result.stderr);
  assert.equal(result.status, 1, result.stderr || String(result.error));
  assert.match(result.stdout, /fake GitHub token request/);
  assert.match(result.stderr, /^[^\r\n]+\n$/);
  const entry = JSON.parse(result.stderr);
  assert.deepEqual(entry, { ts: new Date(entry.ts).toISOString(), releaseSha: readRuntimeRelease().sha,
    level: "error", component: "discord_bot", errorKey: "startup", error: "Error", message: "无法取得 GitHub App 只读凭据", suppressed: 0 });
  assert.doesNotMatch(result.stdout, /discord-project-bot ready/);
});

test("startup requires --instance and explains the usage without touching state", async (context) => {
  const { args, options } = await childFixture(fixture(context));
  for (const argv of [[entry], [entry, "--instance"]]) {
    const result = spawnSync(process.execPath, argv, { ...options("usage"), encoding: "utf8", timeout: 5_000 });
    assertNoCredentials(result.stdout, result.stderr);
    assert.equal(result.status, 1, result.stderr || String(result.error));
    assert.match(result.stderr, /用法：node discord_bot\.ts --instance/);
    assert.doesNotMatch(result.stdout, /discord-project-bot ready/);
  }
  assert.equal(args.at(-2), "--instance");
});

test("SIGTERM cancels App startup before opening Discord or SQLite", async (context) => {
  const f = fixture(context);
  const { args, options } = await childFixture(f);
  const result = await runUntil(args, options("interrupted"), "fake app waiting", "SIGTERM");
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /discord-project-bot ready|已打开 Pi Durable/);
});
