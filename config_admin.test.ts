import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { ConfigAdmin, ConfigError, type ConfigAdminAction } from "./config_admin.ts";
import { ControlStore } from "./control_store.ts";
import { ControlPlane } from "./control_plane.ts";
import type { ControlInteraction } from "./discord_port.ts";
import { HerdrExecutor } from "./herdr_executor.ts";
import { ComponentType } from "discord.js";
import { PolicyProvider } from "./policy_provider.ts";

const operator = { userId: "11", channelId: "10", stillCurrent: () => true };
const member = { ...operator, userId: "22", channelId: "20" };
const bind = { kind: "channel_bind_repo", channelId: "21", role: "topic", repo: "o/a" } as const;
const settingsSentinel = "private-synthetic-reference";
async function fixture(t: TestContext, mode: "directory" | "explicit" | "missing" | "outside" = "directory") {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "admin-config-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "trusted", "a"), added = join(root, "trusted", "b");
  const builtinConfigDir = join(root, "defaults");
  const workflows = join(root, "workflows");
  const instancePath = join(root, "settings.local.json");
  const channelPath = join(root, "channels.override.json");
  const registryPath = join(root, "registry.json");
  const write = (path: string, data: object) => writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
  for (const dir of [repo, added, builtinConfigDir, workflows]) mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", added, ...args]);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "git@github.com:o/b.git");
  const source = join(mode === "outside" ? root : workflows, "a.json");
  write(source, { version: 2, repository: "o/a", repoRoot: repo, discordChannels: [{ alias: "main", role: "primary" }],
    approval: { approverGroup: "team", discord: true, github: true }, serviceIdentity: { actorId: "robot", githubApp: "exec" }, routing: { defaultRoute: "notice" } });
  write(join(builtinConfigDir, "control-plane.json"), { version: 1, discordPresentation: { mode: "channel", timezone: "UTC" },
    webListener: { host: "127.0.0.1", port: 5600 }, transaction: { maxConcurrentTransactions: 2, leaseSeconds: 60, heartbeatSeconds: 15, dispatchTimeoutSeconds: 120 },
    relayTransport: "sse" });
  write(instancePath, { version: 1, trustedRoots: [join(root, "trusted")], githubApps: { exec: { ghProfile: "local-agent" }, review: { ghProfile: "grok-bot" } },
    approverGroups: { ops: { discordUserIds: ["11", "12"], githubUserIds: ["45"] }, team: { discordUserIds: ["11", "22"], githubUserIds: ["42"] } },
    relay: { baseUrl: "https://relay.example.test/", consumerId: "fixture", secretRef: "env:TEST_RELAY" },
    discord: { guildId: "100", secretRef: "env:TEST_DISCORD", channelIds: { main: "20", ops: "10" }, opsChannels: { ops: { operatorGroup: "ops" } } },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "fake", secretRef: "env:TEST_MAGPIE" }, web: {},
    ...((mode === "explicit" || mode === "outside") && { workflowConfigs: [source] }),
    ...(mode !== "missing" && { selfDeploy: { repoPath: repo, operatorGroup: "ops", launchAgentLabel: "fixture.bot", helperLabel: "fixture.helper" } }) });
  const before = readFileSync(instancePath);
  let reads = 0;
  const policy = await PolicyProvider.create({ instancePath, registryPath, builtinConfigDir, resolveSecret: () => { reads++; return settingsSentinel; } });
  const store = new ControlStore(join(root, "state"));
  t.after(() => store.close());
  const state = { now: 1, installed: true, checks: [] as string[], audit: [] as string[] };
  const admin = new ConfigAdmin({ policy, store, now: () => state.now, audit: line => state.audit.push(line),
    githubAppCheck: async (repo, app, signal) => {
      assert.ok(!signal.aborted);
      state.checks.push(`${repo}:${app}`);
      return state.installed ? { ok: true } : { ok: false, reason: settingsSentinel };
    } });
  const onboard = { kind: "repo_onboard", id: "b", path: added, primaryChannelId: "30", approverGroup: "team" } as const;
  const apply = async (action: ConfigAdminAction) => {
    const view = await admin.preview(action, operator);
    assert.ok(view.id && view.changed);
    await admin.confirm(view.id, operator);
    return view;
  };
  return { admin, policy, store, root, repo, added, git, source, workflows, registryPath, channelPath, state, instancePath, onboard, apply,
    verifyHost() { assert.deepEqual(readFileSync(instancePath), before); assert.equal(reads, 3); assert.ok(!JSON.stringify(state.audit).includes(settingsSentinel)); } };
}

test("thread config inherits live read and operator rights and rejects stale confirmations", async t => {
  const f = await fixture(t);
  const { store, policy } = f;
  const unexpected = (): never => assert.fail("unexpected external call");
  const plane = new ControlPlane({ store, policy, shutdown: new AbortController(), hcExec: unexpected,
    executor: new HerdrExecutor({ store, policy, stateDir: join(f.root, "state"), hcExec: unexpected }),
    memory: unexpected, discord: { send: unexpected, edit: unexpected }, health: unexpected });
  const origin = { channelId: "800", parentChannelId: member.channelId, stillCurrent: () => true };
  const read = { ...origin, kind: "slash_subcommand", name: "repo", subcommand: "config", options: { repo: "o/a" }, userId: member.userId } as const;
  assert.equal(plane.planInteraction(read), undefined);
  store.createChannelThread({ threadId: origin.channelId, parentChannelId: origin.parentChannelId, repo: "o/a", sourceKind: "step",
    sourceMessageId: origin.channelId, workId: null, gateId: null, stepSeq: 1, title: "Discuss", seedContextRedacted: "Context", createdBy: member.userId });
  assert.equal(plane.planInteraction({ ...read, parentChannelId: "10" }), undefined);
  const preview = async (command: ControlInteraction) => {
    const plan = plane.planInteraction(command);
    assert.ok(plan?.mode === "defer_reply" && plan.ephemeral);
    const result = await plan.run();
    assert.ok(result.action === "reply" && result.message.kind === "v2");
    return result.message;
  };
  const confirmation = (card: Awaited<ReturnType<typeof preview>>) => {
    const container = card.components[0];
    assert.ok(container.type === ComponentType.Container);
    const row = container.components.find(component => component.type === ComponentType.ActionRow);
    const button = row?.components[0];
    assert.ok(button && "custom_id" in button && button.custom_id.startsWith("cfg:confirm:"));
    const plan = plane.planInteraction({ ...origin, userId: operator.userId, kind: "button", messageId: "900",
      sourceEphemeral: true, customId: button.custom_id });
    assert.equal(plan?.mode, "defer_update");
    return plan;
  };
  assert.match((await preview(read)).previewText!, /当前配置.*defaultRoute = notice/s);
  assert.match((await preview({ ...read, options: { repo: "o/other" } })).previewText!, /无权查看/);
  const change = { ...read, options: { repo: "o/a", base_branch: "release" } };
  assert.match((await preview(change)).previewText!, /仅全局运维组/);
  const update = await preview({ ...read, name: "channel", subcommand: "update", userId: operator.userId,
    options: { channel: member.channelId, cutoff_hour: 5 } });
  assert.equal((await confirmation(update).run()).action, "update");
  assert.equal(plane.resolveEffectiveBinding(origin.channelId)?.dailyCutoffHourLocal, 5);
  const pending = await preview({ ...change, userId: operator.userId });
  assert.match(pending.previewText!, /配置预检.*release/s);
  const confirm = confirmation(pending);
  await f.apply({ kind: "channel_bind_repo", channelId: "21", role: "primary", repo: "o/a" });
  await f.apply({ kind: "channel_unbind", channelId: member.channelId });
  assert.equal(plane.planInteraction(read), undefined);
  const revoked = await confirm.run();
  assert.ok(revoked.action === "reply" && revoked.message.kind === "text" && revoked.message.content.includes("权限"));
  assert.notEqual(policy.current().repos.get("o/a")?.baseBranch, "release");
  f.verifyHost();
});

test("global operators alone can preview writes and authorized members can view their v2 settings", async t => {
  const f = await fixture(t);
  for (const action of [bind, f.onboard, { kind: "repo_config", repo: "o/a", baseBranch: "dev" }, { kind: "repo_remove", id: "b" }] as const) {
    await assert.rejects(f.admin.preview(action, member), /全局运维组/);
  }
  const view = await f.admin.preview({ kind: "repo_config", repo: "o/a" }, member);
  assert.equal(view.id, undefined);
  assert.match(view.detail, /defaultRoute = notice/);
  assert.ok(!JSON.stringify(view).includes(f.root));
  const missing = await fixture(t, "missing");
  await assert.rejects(missing.admin.preview(bind, operator), /selfDeploy.operatorGroup/);
  assert.equal(f.state.checks.length, 0);
  f.verifyHost();
});

test("explicit discovery blocks onboard and non-instance edits, permits listed instance workflows", async t => {
  const f = await fixture(t, "explicit");
  await assert.rejects(f.admin.preview(f.onboard, operator), /workflowConfigs/);
  assert.deepEqual(f.state.checks, []);
  await f.apply({ kind: "repo_config", repo: "o/a", baseBranch: "release/v1" });
  assert.equal(f.policy.current().repos.get("o/a")?.baseBranch, "release/v1");
  assert.equal(statSync(f.source).mode & 0o777, 0o600);
  const outside = await fixture(t, "outside");
  await assert.rejects(outside.admin.preview({ kind: "repo_config", repo: "o/a", baseBranch: "dev" }, operator), /workflowConfigs/);
  f.verifyHost();
});

test("target guards and primary transfer preserve options, update ops, unbind and isolate same-day rebindings", async t => {
  const f = await fixture(t);
  const unbind = { kind: "channel_unbind", channelId: "20" } as const;
  await assert.rejects(f.admin.preview(unbind, operator), /唯一 primary/);
  await assert.rejects(f.admin.preview({ ...bind, repo: "missing/repo" }, operator), /工作流/);
  await assert.rejects(f.admin.preview({ kind: "channel_bind_ops", channelId: "22", operatorGroup: "missing" }, operator), /operator_group/);
  for (const hour of [-1, 24, 0.5]) await assert.rejects(f.admin.preview({ ...bind, dailyCutoffHourLocal: hour }, operator), /0 至 23/);
  assert.equal(existsSync(f.channelPath), false);
  await f.apply({ kind: "channel_update", channelId: "20", dailyCutoffHourLocal: 0, allowCrossRepoRead: false });
  await f.apply({ ...bind, triggerMode: "mention_only" });
  const preview = await f.apply({ ...bind, role: "primary" });
  assert.match(preview.detail, /20 同步从 primary 降为 topic/);
  assert.equal(f.policy.resolvePrimaryChannelForRepo("o/a")?.channelId, "21");
  assert.equal(f.policy.resolveChannelBinding("21")?.triggerMode, "mention_only");
  assert.deepEqual(f.policy.resolveChannelBinding("20"), { kind: "repo", channelId: "20", repo: "o/a", alias: "main", role: "topic",
    approverGroup: "team", triggerMode: "all_authorized", dailyCutoffHourLocal: 0, allowCrossRepoRead: false });
  const ops = { kind: "channel_bind_ops", channelId: "20", operatorGroup: "ops" } as const;
  const pending = await f.admin.preview(ops, operator);
  f.store.createChannelLease({ workId: "w_lease", repo: "o/a", channelId: "20", objective: "work" });
  await assert.rejects(f.admin.confirm(pending.id!, operator), /未结租约/);
  await assert.rejects(f.admin.preview(unbind, operator), /未结租约/);
  f.store.transitionWork("w_lease", "stopped");
  assert.match((await f.apply(ops)).detail, /_r2/);
  assert.match((await f.apply({ kind: "channel_update", channelId: "20", dailyCutoffHourLocal: 23, allowCrossRepoRead: false })).detail, /ops 忽略/);
  assert.equal(f.policy.resolveChannelBinding("20")?.dailyCutoffHourLocal, 23);
  await f.apply(unbind);
  assert.equal(f.policy.resolveChannelBinding("20"), undefined);
  assert.equal(statSync(f.channelPath).mode & 0o777, 0o600);
  f.verifyHost();
});

test("previews expire at five minutes, bind the initiator, channel and live authorization and reject replays", async t => {
  const f = await fixture(t);
  const { id } = await f.admin.preview(bind, operator);
  assert.match(id!, /^[0-9a-f]{12}$/);
  for (const actor of [{ ...operator, userId: "12" }, { ...operator, channelId: "20" }, { ...operator, stillCurrent: () => false }]) {
    await assert.rejects(f.admin.confirm(id!, actor), /过期/);
    assert.throws(() => f.admin.cancel(id!, actor));
  }
  f.state.now += 300_000;
  await assert.rejects(f.admin.confirm(id!, operator), /过期/);
  const oldest = await f.admin.preview(bind, operator);
  for (let i = 0; i < 64; i++) await f.admin.preview(bind, operator);
  await assert.rejects(f.admin.confirm(oldest.id!, operator), /过期/);
  const next = await f.admin.preview(bind, operator);
  f.admin.cancel(next.id!, operator);
  await assert.rejects(f.admin.confirm(next.id!, operator), /过期/);
  assert.equal(existsSync(f.channelPath), false);
  const saved = await f.apply(bind);
  await assert.rejects(f.admin.confirm(saved.id!, operator), /过期/);
  assert.equal(f.state.audit.length, 1);
  assert.match(f.state.audit[0], /config_applied.*11.*channel_bind_repo/);
  f.verifyHost();
});

test("onboard preflight checks Git root, origin, group, branch, app, permissions and duplicate registry paths with zero writes", async t => {
  const f = await fixture(t);
  for (const [patch, reason] of [[{ path: f.root }, /trustedRoots/], [{ path: f.repo }, /origin/], [{ id: "../escape" }, /ID/],
    [{ approverGroup: "unknown" }, /approver_group/], [{ baseBranch: "a..b" }, /base_branch/], [{ githubApp: "unknown" }, /github_app/],
    [{ primaryChannelId: "20" }, /已绑定/]] as const) await assert.rejects(f.admin.preview({ ...f.onboard, ...patch }, operator), reason);
  assert.deepEqual(f.state.checks, []);
  f.state.installed = false;
  await assert.rejects(f.admin.preview(f.onboard, operator), error => error instanceof Error && /安装/.test(error.message) && !error.message.includes(settingsSentinel));
  f.state.installed = true;
  const original = f.policy.current();
  writeFileSync(f.registryPath, JSON.stringify({ repos: { duplicate: { path: f.added } } }));
  await assert.rejects(f.admin.preview(f.onboard, operator), /duplicate_path/);
  assert.equal(f.policy.current(), original);
  assert.equal(existsSync(f.channelPath), false);
  assert.equal(existsSync(join(f.workflows, "b.json")), false);
  f.verifyHost();
});

test("onboard, config and routing submit validate the staged policy without touching the host file or resolving secrets", async t => {
  const f = await fixture(t);
  renameSync(f.instancePath, `${f.instancePath}.offline`);
  const view = await f.admin.preview(f.onboard, operator);
  assert.equal(existsSync(f.registryPath), false);
  assert.equal(existsSync(f.channelPath), false);
  assert.equal(f.policy.current().repos.has("o/b"), false);
  assert.ok(!JSON.stringify(view).includes(f.root));
  await f.admin.confirm(view.id!, operator);
  assert.deepEqual(f.state.checks, ["o/b:exec", "o/b:exec"]);
  for (const path of [f.channelPath, f.registryPath, join(f.workflows, "b.json")]) assert.equal(statSync(path).mode & 0o777, 0o600);
  const raw = JSON.parse(readFileSync(join(f.workflows, "b.json"), "utf8"));
  assert.deepEqual(raw.discordChannels, [{ alias: "channel-30", role: "primary" }]);
  assert.equal(raw.discordChannel, undefined);
  assert.equal(f.policy.resolvePrimaryChannelForRepo("o/b")?.channelId, "30");
  assert.equal(f.policy.current().repos.get("o/b")?.source, "workflow+registry");
  const config = await f.admin.preview({ kind: "repo_config", repo: "o/b", baseBranch: "dev", approverGroup: "ops" }, operator);
  assert.ok(config.id && config.editable);
  const fields = f.admin.routing(config.id, operator);
  for (const issue of ["[]", "broken", '{"wrong":"run"}']) await assert.rejects(f.admin.submit(config.id, operator, { ...fields, issue }), /JSON/);
  const routed = await f.admin.submit(config.id, operator, { defaultRoute: "agent", issue: '{"ready":"agent"}', pullRequest: '{"opened":"notice"}', stageField: "Stage" });
  await assert.rejects(f.admin.confirm(config.id, operator), /过期/);
  await f.admin.confirm(routed.id!, operator);
  const wf = f.policy.current().workflows.find(w => w.repository === "o/b")!;
  assert.deepEqual(wf.routing, { defaultRoute: "agent", issue: { ready: "agent" }, pullRequest: { opened: "notice" } });
  assert.equal(wf.stageSource?.field, "Stage");
  assert.equal(wf.approval.approverGroup, "ops");
  assert.equal(wf.baseBranch, "dev");
  await f.apply({ kind: "repo_toggle", id: "b", enabled: false });
  assert.equal(f.policy.current().repos.get("o/b")?.source, "workflow");
  await assert.rejects(f.admin.preview({ kind: "repo_remove", id: "b" }, operator), /工作流/);
  renameSync(`${f.instancePath}.offline`, f.instancePath);
  f.verifyHost();
});

test("remove refuses unsettled registry work, then removes a settled registration", async t => {
  const f = await fixture(t);
  writeFileSync(f.registryPath, JSON.stringify({ repos: { b: { path: f.added } } }));
  f.store.createChannelLease({ workId: "w_registry", repo: "o/b", channelId: "40", objective: "ongoing" });
  const remove = { kind: "repo_remove", id: "b" } as const;
  await assert.rejects(f.admin.preview(remove, operator), /未结租约/);
  f.store.transitionWork("w_registry", "done");
  await f.apply(remove);
  assert.deepEqual(JSON.parse(readFileSync(f.registryPath, "utf8")), { repos: {} });
  f.verifyHost();
});

test("failed reload restores previous bytes and removes new files before a second reload", async t => {
  const f = await fixture(t);
  const prior = '{ "repos": {} }\n';
  writeFileSync(f.registryPath, prior);
  const preview = await f.admin.preview(f.onboard, operator);
  const reload = f.policy.reload.bind(f.policy);
  const calls: boolean[] = [];
  f.policy.reload = async mode => {
    calls.push(existsSync(f.channelPath));
    return calls.length === 1 ? { ok: false, error: settingsSentinel, policy: f.policy.current() } : reload(mode);
  };
  await assert.rejects(f.admin.confirm(preview.id!, operator), /已回滚/);
  assert.deepEqual(calls, [true, false]);
  assert.equal(readFileSync(f.registryPath, "utf8"), prior);
  assert.equal(existsSync(join(f.workflows, "b.json")), false);
  assert.equal(f.policy.current().repos.has("o/b"), false);
  assert.equal(f.state.audit.length, 0);
  f.verifyHost();
});

test("preview rejects symlinks, invalid candidates and pre-confirm file drift", async t => {
  const f = await fixture(t);
  const pending = await f.admin.preview(bind, operator);
  const prior = '{"version":1}';
  writeFileSync(f.channelPath, prior);
  await assert.rejects(f.admin.confirm(pending.id!, operator), /过期/);
  assert.equal(readFileSync(f.channelPath, "utf8"), prior);
  writeFileSync(f.channelPath, '{"version":1,"unboundChannelIds":["20"]}');
  await assert.rejects(f.admin.preview(bind, operator), /primary/);
  rmSync(f.channelPath);
  symlinkSync(f.source, f.channelPath);
  await assert.rejects(f.admin.preview(bind, operator), /路径不安全/);
  f.verifyHost();
});

test("ignored ops options never produce an empty override", async t => {
  const f = await fixture(t);
  const ignored = await f.admin.preview({ kind: "channel_update", channelId: "10", allowCrossRepoRead: false }, operator);
  assert.match(ignored.detail, /ops 忽略/);
  assert.equal(ignored.id, undefined);
  assert.equal(ignored.changed, false);
  assert.equal(existsSync(f.channelPath), false);
  f.verifyHost();
});

test("a valid host-side change must reload before a different command can publish it", async t => {
  const f = await fixture(t);
  const prior = JSON.stringify({ version: 1, channelOverrides: { "20": { triggerMode: "mention_only" } } });
  writeFileSync(f.channelPath, prior);
  await assert.rejects(f.admin.preview({ kind: "repo_config", repo: "o/a", baseBranch: "dev" }, operator), /reload/);
  assert.equal(readFileSync(f.channelPath, "utf8"), prior);
  assert.equal(f.policy.resolveChannelBinding("20")?.triggerMode, "all_authorized");
  f.verifyHost();
});

test("no pending preview or managed file stores a credential passed as a workflow field", async t => {
  const f = await fixture(t);
  await assert.rejects(f.admin.preview({ kind: "repo_config", repo: "o/a", issueStageField: settingsSentinel }, operator), /敏感/);
  assert.ok(!readFileSync(f.source, "utf8").includes(settingsSentinel));
  f.verifyHost();
});

test("the final commit boundary rejects a lease created after the async preflight", async t => {
  const f = await fixture(t);
  await f.apply(bind);
  const preview = await f.admin.preview({ kind: "channel_unbind", channelId: bind.channelId }, operator);
  const confirmation = f.admin.confirm(preview.id!, operator);
  f.store.createChannelLease({ workId: "w_late", repo: bind.repo, channelId: bind.channelId, objective: "late" });
  await assert.rejects(confirmation, /租约|过期/);
  assert.equal(f.policy.resolveRepoForChannel(bind.channelId)?.repository, bind.repo);
  f.verifyHost();
});

test("review: routing rejects reserved keys in either map before issuing a replacement preview", async t => {
  const f = await fixture(t);
  const original = readFileSync(f.source);
  const preview = await f.admin.preview({ kind: "repo_config", repo: "o/a" }, operator);
  const fields = f.admin.routing(preview.id!, operator);
  for (const key of ["__proto__", "constructor", "prototype"]) {
    for (const name of ["issue", "pullRequest"] as const) {
      const map = { [key]: "agent" as const };
      await assert.rejects(f.admin.submit(preview.id!, operator, { ...fields, [name]: JSON.stringify(map) }), ConfigError);
      await assert.rejects(f.admin.preview({ kind: "repo_config", repo: "o/a", [name]: map }, operator), ConfigError);
    }
  }
  assert.deepEqual(readFileSync(f.source), original);
  assert.deepEqual(f.admin.routing(preview.id!, operator), fields);
  assert.deepEqual(f.state.audit, []);
});

test("review: stage fields must fit the routing modal and contain no control characters", async t => {
  const f = await fixture(t);
  const original = readFileSync(f.source);
  const action = { kind: "repo_config", repo: "o/a" } as const;
  const preview = await f.admin.preview(action, operator);
  const fields = f.admin.routing(preview.id!, operator);
  for (const stageField of ["x".repeat(101), "Phase\u0000X", "Stage\n", "\tStage", "A\u0085B"]) {
    await assert.rejects(f.admin.preview({ ...action, issueStageField: stageField }, operator), ConfigError);
    await assert.rejects(f.admin.submit(preview.id!, operator, { ...fields, stageField }), ConfigError);
  }
  assert.deepEqual(readFileSync(f.source), original);
  const stageField = "x".repeat(100);
  const updated = await f.admin.submit(preview.id!, operator, { ...fields, stageField });
  assert.equal(f.admin.routing(updated.id!, operator).stageField, stageField);
  await f.admin.confirm(updated.id!, operator);
  assert.equal(f.policy.current().workflows[0].stageSource?.field, stageField);
});

test("review: onboard resolves omitted path from the registry and keeps every trust guard", async t => {
  const f = await fixture(t);
  const disabled = join(f.root, "trusted", "c");
  mkdirSync(disabled, { recursive: true });
  f.state.installed = true;
  const gitC = (...args: string[]) => execFileSync("git", ["-C", disabled, ...args]);
  gitC("init", "-q");
  gitC("remote", "add", "origin", "git@github.com:o/c.git");
  writeFileSync(f.registryPath, JSON.stringify({ repos: {
    b: { path: f.added },
    c: { path: disabled, bot: false },
    gone: { path: join(f.root, "untrusted-x") },
  } }));
  // Enabled entry without path succeeds.
  const view = await f.apply({ kind: "repo_onboard", id: "b", primaryChannelId: "30", approverGroup: "team" });
  assert.match(view.detail, /接入 o\/b/);
  assert.equal(JSON.parse(readFileSync(f.registryPath, "utf8")).repos.b.path, realpathSync.native(f.added));
  // Disabled entry without path re-enables it.
  const reenabled = await f.apply({ kind: "repo_onboard", id: "c", primaryChannelId: "31", approverGroup: "team" });
  assert.match(reenabled.detail, /接入 o\/c/);
  const stored = JSON.parse(readFileSync(f.registryPath, "utf8")).repos;
  assert.equal(stored.c.bot, undefined);
  assert.equal(stored.c.path, realpathSync.native(disabled));
  // Unknown id without path rejects with a clear error.
  await assert.rejects(f.admin.preview({ kind: "repo_onboard", id: "unknown-id", primaryChannelId: "32", approverGroup: "team" }, operator),
    /注册表中没有此 ID，请提供受信仓库绝对路径/);
  // Registered path outside trusted roots still rejects.
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  execFileSync("git", ["-C", outside, "init", "-q"]);
  execFileSync("git", ["-C", outside, "remote", "add", "origin", "git@github.com:o/outside.git"]);
  writeFileSync(f.registryPath, JSON.stringify({ repos: { b: { path: outside } } }));
  await assert.rejects(f.admin.preview({ kind: "repo_onboard", id: "b", primaryChannelId: "33", approverGroup: "team" }, operator), /trustedRoots|受信/);
  // Conflicting registered id with explicit path still rejects.
  const other = join(f.root, "trusted", "d");
  const yetAnother = join(f.root, "trusted", "e");
  for (const dir of [other, yetAnother]) {
    mkdirSync(dir, { recursive: true });
    const run = (...args: string[]) => execFileSync("git", ["-C", dir, ...args]);
    run("init", "-q");
    run("remote", "add", "origin", `git@github.com:o/${basename(dir)}.git`);
  }
  writeFileSync(f.registryPath, JSON.stringify({ repos: { conflict: { path: other } } }));
  await assert.rejects(f.admin.preview({ kind: "repo_onboard", id: "conflict", path: yetAnother, primaryChannelId: "33", approverGroup: "team" }, operator),
    /注册表 ID 已被其他目录占用/);
  // TOCTOU: registry drift between preview and confirm rejects.
  const toc = join(f.root, "trusted", "toc");
  mkdirSync(toc, { recursive: true });
  const tocGit = (...args: string[]) => execFileSync("git", ["-C", toc, ...args]);
  tocGit("init", "-q");
  tocGit("remote", "add", "origin", "git@github.com:o/toc.git");
  writeFileSync(f.registryPath, JSON.stringify({ repos: { toc: { path: toc } } }));
  const pending = await f.admin.preview({ kind: "repo_onboard", id: "toc", primaryChannelId: "34", approverGroup: "team" }, operator);
  writeFileSync(f.registryPath, JSON.stringify({ repos: { toc: { path: toc }, extra: { path: f.added } } }));
  await assert.rejects(f.admin.confirm(pending.id!, operator), /过期/);
  // bind-repo missing-workflow error points to /repo onboard: topic-bind an unbound channel (21) to the
  // registered-but-never-onboarded "gone" entry ("untrusted-x" path never onboarded) to hit the guard.
  writeFileSync(f.registryPath, JSON.stringify({ repos: { gone: { path: join(f.root, "untrusted-x") } } }));
  const refresh = await f.policy.reload("managed").catch(() => undefined);
  assert.ok(refresh?.ok);
  await assert.rejects(f.admin.preview({ kind: "channel_bind_repo", channelId: "21", repo: "o/gone", role: "topic" }, operator), /\/repo onboard/);
});

test("review: registry-derived paths and symlink targets cannot contain secrets", async t => {
  for (const symlink of [false, true]) {
    const f = await fixture(t);
    const sensitive = join(f.root, "trusted", settingsSentinel);
    renameSync(f.added, sensitive);
    const path = symlink ? join(f.root, "trusted", "benign-link") : sensitive;
    if (symlink) symlinkSync(sensitive, path);
    writeFileSync(f.registryPath, JSON.stringify({ repos: { b: { path } } }));
    const before = readFileSync(f.registryPath, "utf8");
    await assert.rejects(f.admin.preview({ kind: "repo_onboard", id: "b", primaryChannelId: "30", approverGroup: "team" }, operator), /敏感/);
    assert.deepEqual(f.state.checks, []);
    assert.equal(readFileSync(f.registryPath, "utf8"), before);
    assert.equal(existsSync(f.channelPath), false);
    assert.equal(existsSync(join(f.workflows, "b.json")), false);
  }
});

test("review: an unavailable registry directory gives a safe conflict instead of a raw filesystem error", async t => {
  const f = await fixture(t);
  const prior = JSON.stringify({ repos: { b: { path: join(f.root, "missing-checkout") } } });
  writeFileSync(f.registryPath, prior);
  await assert.rejects(f.admin.preview(f.onboard, operator), error => error instanceof ConfigError && error.message === "注册表 ID 已被其他目录占用。");
  assert.equal(readFileSync(f.registryPath, "utf8"), prior);
  assert.deepEqual(f.state.checks, []);
  assert.equal(existsSync(f.channelPath), false);
});
