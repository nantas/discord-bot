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
  write(registryPath, { repos: { b: { path: added } } });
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
  const create = { kind: "workflow_create", repo: "b", githubApp: "exec", approverGroup: "team" } as const;
  const apply = async (action: ConfigAdminAction) => {
    const view = await admin.preview(action, operator);
    assert.ok(view.id && view.changed);
    await admin.confirm(view.id, operator);
    return view;
  };
  return { admin, policy, store, root, repo, added, git, source, workflows, registryPath, channelPath, state, instancePath, create, apply,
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
  const read = { ...origin, kind: "slash_subcommand", name: "workflow", subcommand: "show", options: { repo: "o/a" }, userId: member.userId } as const;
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
  const change = { ...read, subcommand: "edit", options: { repo: "o/a", base_branch: "release" } };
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
  for (const action of [bind, f.create, { kind: "workflow_edit", repo: "o/a", baseBranch: "dev" }, { kind: "repo_remove", id: "b" }] as const) {
    await assert.rejects(f.admin.preview(action, member), /全局运维组/);
  }
  const view = await f.admin.preview({ kind: "workflow_edit", repo: "o/a" }, member);
  assert.equal(view.id, undefined);
  assert.match(view.detail, /defaultRoute = notice/);
  assert.ok(!JSON.stringify(view).includes(f.root));
  const missing = await fixture(t, "missing");
  await assert.rejects(missing.admin.preview(bind, operator), /selfDeploy.operatorGroup/);
  assert.equal(f.state.checks.length, 0);
  f.verifyHost();
});

test("explicit discovery blocks create and non-instance edits, permits listed instance workflows", async t => {
  const f = await fixture(t, "explicit");
  await assert.rejects(f.admin.preview(f.create, operator), /workflowConfigs/);
  assert.deepEqual(f.state.checks, []);
  await assert.rejects(f.admin.preview({ kind: "workflow_delete", repo: "o/a" }, operator), /workflowConfigs/);
  await f.apply({ kind: "channel_bind_repo", channelId: "30", repo: "b", approverGroup: "team" });
  await f.apply({ kind: "channel_update", channelId: "30", approverGroup: "ops" });
  await f.apply({ kind: "channel_unbind", channelId: "30" });
  await f.apply({ kind: "workflow_edit", repo: "o/a", baseBranch: "release/v1" });
  assert.equal(f.policy.current().repos.get("o/a")?.baseBranch, "release/v1");
  assert.equal(statSync(f.source).mode & 0o777, 0o600);
  const outside = await fixture(t, "outside");
  await assert.rejects(outside.admin.preview({ kind: "workflow_edit", repo: "o/a", baseBranch: "dev" }, operator), /workflowConfigs/);
  f.verifyHost();
});

for (const pin of [false, true]) test(`topic rebind ${pin ? "pins only the group" : "is a no-op"} and inherits later alias defaults`, async t => {
  const f = await fixture(t);
  await f.apply(bind);
  const before = readFileSync(f.channelPath);
  const action = pin ? { ...bind, approverGroup: "team" } : bind;
  const preview = await f.admin.preview(action, operator);
  assert.equal(preview.changed, pin);
  if (pin) {
    assert.ok(preview.id);
    await f.admin.confirm(preview.id, operator);
    await f.apply({ kind: "workflow_edit", repo: "o/a", approverGroup: "ops" });
  } else {
    assert.equal(preview.id, undefined);
    assert.deepEqual(readFileSync(f.channelPath), before);
  }
  assert.deepEqual(JSON.parse(readFileSync(f.channelPath, "utf8")).repoChannels["21"], {
    alias: "channel-21", repo: "o/a", role: "topic", ...(pin && { approverGroup: "team" }),
  });
  writeFileSync(join(f.root, "control-plane.local.json"), JSON.stringify({ channels: {
    "channel-21": { dailyCutoffHourLocal: 9, triggerMode: "mention_only", allowCrossRepoRead: false },
  } }));
  assert.ok((await f.policy.reload("managed")).ok);
  assert.deepEqual(f.policy.resolveChannelBinding("21"), { kind: "repo", channelId: "21", alias: "channel-21", repo: "o/a", role: "topic",
    approverGroup: "team", triggerMode: "mention_only", dailyCutoffHourLocal: 9, allowCrossRepoRead: false });
  f.verifyHost();
});

test("inline same-role rebind only adds requested overrides and never masks the workflow declaration", async t => {
  const f = await fixture(t);
  const primary = { ...bind, channelId: "20", role: "primary" } as const;
  assert.equal((await f.admin.preview(primary, operator)).changed, false);
  assert.equal(existsSync(f.channelPath), false);
  await f.apply({ ...primary, dailyCutoffHourLocal: 0, allowCrossRepoRead: false });
  await f.apply({ ...primary, approverGroup: "team" });
  assert.deepEqual(JSON.parse(readFileSync(f.channelPath, "utf8")), { version: 1,
    channelOverrides: { "20": { dailyCutoffHourLocal: 0, allowCrossRepoRead: false, approverGroup: "team" } } });
  f.verifyHost();
});

async function inlineFixture(t: TestContext, role: "primary" | "topic", options: Record<string, unknown>) {
  const f = await fixture(t);
  const workflow = JSON.parse(readFileSync(f.source, "utf8"));
  workflow.discordChannels = [{ alias: "main", role, ...options }];
  writeFileSync(f.source, JSON.stringify(workflow));
  assert.ok((await f.policy.reload("managed")).ok);
  return f;
}

for (const role of ["primary", "topic"] as const) test(`inline role switch to ${role} preserves all declared channel options`, async t => {
  const explicit = { triggerMode: "mention_only", dailyCutoffHourLocal: 0, allowCrossRepoRead: false };
  const f = await inlineFixture(t, role === "primary" ? "topic" : "primary", explicit);
  await f.apply({ ...bind, channelId: "20", role });
  assert.deepEqual(JSON.parse(readFileSync(f.channelPath, "utf8")).repoChannels["20"], { repo: "o/a", alias: "main", role, ...explicit });
  assert.deepEqual(f.policy.resolveChannelBinding("20"), { kind: "repo", channelId: "20", repo: "o/a", alias: "main", role, approverGroup: "team", ...explicit });
  f.verifyHost();
});

test("inline role switch merges raw options, partial channel overrides and the requested change in order", async t => {
  const f = await inlineFixture(t, "topic", { triggerMode: "mention_only", dailyCutoffHourLocal: 8, allowCrossRepoRead: false });
  await f.apply({ kind: "channel_update", channelId: "20", dailyCutoffHourLocal: 0 });
  await f.apply({ ...bind, channelId: "20", role: "primary" });
  const row = JSON.parse(readFileSync(f.channelPath, "utf8")).repoChannels["20"];
  assert.deepEqual(row, { repo: "o/a", alias: "main", role: "primary", triggerMode: "mention_only", dailyCutoffHourLocal: 0, allowCrossRepoRead: false });
  await f.apply({ ...bind, channelId: "20", triggerMode: "all_authorized" });
  assert.deepEqual(JSON.parse(readFileSync(f.channelPath, "utf8")).repoChannels["20"], { ...row, role: "topic", triggerMode: "all_authorized" });
  f.verifyHost();
});

for (const indirect of [false, true]) test(`inline ${indirect ? "automatic demotion" : "direct demotion"} preserves only explicit options and inherits later defaults`, async t => {
  const f = await inlineFixture(t, "primary", { allowCrossRepoRead: false });
  await f.apply(indirect ? { ...bind, role: "primary" } : { ...bind, channelId: "20" });
  assert.deepEqual(JSON.parse(readFileSync(f.channelPath, "utf8")).repoChannels["20"], {
    repo: "o/a", alias: "main", role: "topic", allowCrossRepoRead: false,
  });
  writeFileSync(join(f.root, "control-plane.local.json"), JSON.stringify({ channels: {
    main: { dailyCutoffHourLocal: 9, triggerMode: "mention_only", allowCrossRepoRead: true },
  } }));
  assert.ok((await f.policy.reload("managed")).ok);
  assert.deepEqual(f.policy.resolveChannelBinding("20"), { kind: "repo", repo: "o/a", alias: "main", channelId: "20", role: "topic",
    approverGroup: "team", dailyCutoffHourLocal: 9, triggerMode: "mention_only", allowCrossRepoRead: false });
  f.verifyHost();
});

for (const indirect of [false, true]) test(`singular discordChannel supports ${indirect ? "automatic" : "direct"} demotion without pinning defaults`, async t => {
  const f = await fixture(t);
  const workflow = JSON.parse(readFileSync(f.source, "utf8"));
  delete workflow.discordChannels;
  workflow.discordChannel = "chat";
  writeFileSync(f.source, JSON.stringify(workflow));
  writeFileSync(f.channelPath, JSON.stringify({ version: 1, channelIds: { chat: "23" } }));
  assert.ok((await f.policy.reload("managed")).ok);
  assert.equal(f.policy.resolvePrimaryChannelForRepo("o/a")?.channelId, "23");
  await f.apply(indirect ? { ...bind, role: "primary" } : { ...bind, channelId: "23" });
  assert.deepEqual(JSON.parse(readFileSync(f.channelPath, "utf8")).repoChannels["23"], { repo: "o/a", alias: "chat", role: "topic" });
  writeFileSync(join(f.root, "control-plane.local.json"), JSON.stringify({ channels: {
    chat: { triggerMode: "mention_only", dailyCutoffHourLocal: 0, allowCrossRepoRead: false },
  } }));
  assert.ok((await f.policy.reload("managed")).ok);
  assert.deepEqual(f.policy.resolveChannelBinding("23"), { kind: "repo", repo: "o/a", alias: "chat", channelId: "23", role: "topic",
    approverGroup: "team", triggerMode: "mention_only", dailyCutoffHourLocal: 0, allowCrossRepoRead: false });
  f.verifyHost();
});

test("role changes never revive options from a masked inline declaration", async t => {
  const f = await inlineFixture(t, "primary", { triggerMode: "mention_only", dailyCutoffHourLocal: 0, allowCrossRepoRead: false });
  await f.apply({ kind: "channel_unbind", channelId: "20" });
  await f.apply({ ...bind, channelId: "20" });
  await f.apply({ ...bind, channelId: "20", role: "primary" });
  assert.deepEqual(JSON.parse(readFileSync(f.channelPath, "utf8")).repoChannels["20"], { repo: "o/a", alias: "main", role: "primary" });
  f.verifyHost();
});

test("inline role changes reject changed or missing workflow sources before applying", async t => {
  const f = await inlineFixture(t, "primary", { allowCrossRepoRead: false });
  const action = { ...bind, channelId: "20" };
  const preview = await f.admin.preview(action, operator);
  writeFileSync(f.source, readFileSync(f.source, "utf8") + "\n");
  await assert.rejects(f.admin.confirm(preview.id!, operator), /reload/);
  rmSync(f.source);
  await assert.rejects(f.admin.preview(action, operator), /reload/);
  assert.equal(existsSync(f.channelPath), false);
  f.verifyHost();
});

test("managed primary demotion preserves explicit overrides without pinning omitted options", async t => {
  const f = await fixture(t);
  await f.apply({ ...bind, role: "primary", dailyCutoffHourLocal: 7 });
  await f.apply({ kind: "channel_update", channelId: "21", dailyCutoffHourLocal: 0, allowCrossRepoRead: false });
  await f.apply({ ...bind, channelId: "22", role: "primary" });
  assert.deepEqual(JSON.parse(readFileSync(f.channelPath, "utf8")).repoChannels["21"], {
    repo: "o/a", alias: "channel-21", role: "topic", dailyCutoffHourLocal: 0, allowCrossRepoRead: false,
  });
  f.verifyHost();
});

test("promotion retains an explicit topic group equal to the workflow default", async t => {
  const f = await fixture(t);
  await f.apply({ ...bind, approverGroup: "team" });
  await f.apply({ ...bind, role: "primary" });
  await f.apply({ kind: "workflow_edit", repo: "o/a", approverGroup: "ops" });
  assert.equal(f.policy.resolvePrimaryChannelForRepo("o/a")?.approverGroup, "team");
  assert.equal(JSON.parse(readFileSync(f.channelPath, "utf8")).repoChannels["21"].approverGroup, "team");
  assert.equal(f.policy.isAuthorizedInChannel("22", "20"), false, "demoted channel continues inheriting the workflow default");
  f.verifyHost();
});

test("channel update can pin the inherited group even without an immediate effective change", async t => {
  const f = await fixture(t);
  const pin = { kind: "channel_update", channelId: "20", approverGroup: "team" } as const;
  await f.apply(pin);
  assert.equal((await f.admin.preview(pin, operator)).changed, false);
  assert.equal(JSON.parse(readFileSync(f.channelPath, "utf8")).channelOverrides["20"].approverGroup, "team");
  await f.apply({ kind: "workflow_edit", repo: "o/a", approverGroup: "ops" });
  assert.equal(f.policy.resolvePrimaryChannelForRepo("o/a")?.approverGroup, "team");
  f.verifyHost();
});

test("target guards and primary transfer preserve options, update ops, unbind and isolate same-day rebindings", async t => {
  const f = await fixture(t);
  const unbind = { kind: "channel_unbind", channelId: "20" } as const;
  assert.match((await f.admin.preview(unbind, operator)).detail, /回退至 ops/);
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

test("workflow creation validates origin, registration, group, branch and app before writing", async t => {
  const f = await fixture(t);
  for (const [patch, reason] of [[{ repo: "../escape" }, /未登记/], [{ repo: "settings-danger" }, /安全的仓库标识/],
    [{ approverGroup: "unknown" }, /approver_group/], [{ baseBranch: "a..b" }, /base_branch/], [{ githubApp: "unknown" }, /github_app/],
    [{ repo: "o/a" }, /已有工作流/]] as const) await assert.rejects(f.admin.preview({ ...f.create, ...patch }, operator), reason);
  f.git("remote", "remove", "origin");
  await assert.rejects(f.admin.preview(f.create, operator), /origin/);
  f.git("remote", "add", "origin", "git@github.com:o/b.git");
  assert.deepEqual(f.state.checks, []);
  f.state.installed = false;
  await assert.rejects(f.admin.preview(f.create, operator), error => error instanceof Error && /安装/.test(error.message) && !error.message.includes(settingsSentinel));
  f.state.installed = true;
  const original = f.policy.current();
  writeFileSync(f.registryPath, JSON.stringify({ repos: { b: { path: f.added }, duplicate: { path: f.added } } }));
  await assert.rejects(f.admin.preview(f.create, operator), /duplicate_path/);
  assert.equal(f.policy.current(), original);
  assert.equal(existsSync(f.channelPath), false);
  assert.equal(existsSync(join(f.workflows, "o__b.json")), false);
  f.verifyHost();
});

test("workflow create, edit and routing submit validate the staged policy without touching the host file or resolving secrets", async t => {
  const f = await fixture(t);
  const registry = readFileSync(f.registryPath);
  renameSync(f.instancePath, `${f.instancePath}.offline`);
  const view = await f.admin.preview(f.create, operator);
  assert.deepEqual(readFileSync(f.registryPath), registry);
  assert.equal(existsSync(f.channelPath), false);
  assert.equal(f.policy.current().repos.get("o/b")?.source, "registry");
  assert.ok(!JSON.stringify(view).includes(f.root));
  await f.admin.confirm(view.id!, operator);
  assert.deepEqual(f.state.checks, ["o/b:exec", "o/b:exec"]);
  for (const path of [f.registryPath, join(f.workflows, "o__b.json")]) assert.equal(statSync(path).mode & 0o777, 0o600);
  const raw = JSON.parse(readFileSync(join(f.workflows, "o__b.json"), "utf8"));
  assert.equal(raw.discordChannels, undefined);
  assert.equal(raw.discordChannel, undefined);
  assert.equal(f.policy.resolvePrimaryChannelForRepo("o/b"), undefined);
  assert.equal(existsSync(f.channelPath), false);
  assert.equal(f.policy.current().repos.get("o/b")?.source, "workflow+registry");
  const config = await f.admin.preview({ kind: "workflow_edit", repo: "o/b", baseBranch: "dev", approverGroup: "ops" }, operator);
  assert.ok(config.id && config.editable);
  const fields = f.admin.routing(config.id, operator);
  for (const issue of ["[]", "broken", '{"wrong":"run"}']) await assert.rejects(f.admin.submitRouting(config.id, operator, { ...fields, issue }), /JSON/);
  const routed = await f.admin.submitRouting(config.id, operator, { defaultRoute: "agent", issue: '{"ready":"agent"}', pullRequest: '{"opened":"notice"}', stageField: "Stage" });
  await assert.rejects(f.admin.confirm(config.id, operator), /过期/);
  await f.admin.confirm(routed.id!, operator);
  const wf = f.policy.current().workflows.find(w => w.repository === "o/b")!;
  assert.deepEqual(wf.routing, { defaultRoute: "agent", issue: { ready: "agent" }, pullRequest: { opened: "notice" } });
  assert.equal(wf.stageSource?.field, "Stage");
  assert.equal(wf.approval.approverGroup, "ops");
  assert.equal(wf.baseBranch, "dev");
  await assert.rejects(f.admin.preview({ kind: "repo_toggle", id: "b", enabled: false }, operator), /工作流/);
  assert.equal(f.policy.current().repos.get("o/b")?.source, "workflow+registry");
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
  const prior = readFileSync(f.registryPath, "utf8");
  writeFileSync(f.registryPath, prior);
  const preview = await f.admin.preview(f.create, operator);
  const reload = f.policy.reload.bind(f.policy);
  const calls: boolean[] = [];
  f.policy.reload = async mode => {
    calls.push(existsSync(join(f.workflows, "o__b.json")));
    return calls.length === 1 ? { ok: false, error: settingsSentinel, policy: f.policy.current() } : reload(mode);
  };
  await assert.rejects(f.admin.confirm(preview.id!, operator), /已回滚/);
  assert.deepEqual(calls, [true, false]);
  assert.equal(readFileSync(f.registryPath, "utf8"), prior);
  assert.equal(existsSync(join(f.workflows, "o__b.json")), false);
  assert.equal(f.policy.current().repos.get("o/b")?.source, "registry");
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
  await assert.rejects(f.admin.preview(bind, operator), /reload/);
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
  await assert.rejects(f.admin.preview({ kind: "workflow_edit", repo: "o/a", baseBranch: "dev" }, operator), /reload/);
  assert.equal(readFileSync(f.channelPath, "utf8"), prior);
  assert.equal(f.policy.resolveChannelBinding("20")?.triggerMode, "all_authorized");
  f.verifyHost();
});

test("no pending preview or managed file stores a credential passed as a workflow field", async t => {
  const f = await fixture(t);
  await assert.rejects(f.admin.preview({ kind: "workflow_edit", repo: "o/a", issueStageField: settingsSentinel }, operator), /敏感/);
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

test("a changed origin or unsafe workflow slug cannot pass preflight or reach the App check", async t => {
  const f = await fixture(t);
  const preview = await f.admin.preview(f.create, operator);
  f.git("remote", "set-url", "origin", "git@github.com:settings-demo/b.git");
  await assert.rejects(f.admin.confirm(preview.id!, operator), /origin/);
  assert.ok((await f.policy.reload("managed")).ok);
  await assert.rejects(f.admin.preview(f.create, operator), /路径不安全/);
  assert.deepEqual(f.state.checks, ["o/b:exec"]);
  assert.equal(existsSync(join(f.workflows, "o__b.json")), false);
  f.verifyHost();
});

test("workflowless bindings choose roles and groups independently and guard both registry mutations", async t => {
  const f = await fixture(t);
  const first = { kind: "channel_bind_repo", channelId: "30", repo: "b" } as const;
  await assert.rejects(f.admin.preview(first, operator), /approver_group/);
  await assert.rejects(f.admin.preview({ kind: "channel_update", channelId: "10", approverGroup: "team" }, operator), /ops/);
  await f.apply({ ...first, approverGroup: "team" });
  await f.apply({ ...first, channelId: "31" });
  assert.equal(f.policy.resolvePrimaryChannelForRepo("o/b")?.channelId, "30");
  await f.apply({ ...first, channelId: "31", role: "primary", approverGroup: "ops" });
  assert.equal(f.policy.resolvePrimaryChannelForRepo("o/b")?.channelId, "31");
  assert.equal(f.policy.isAuthorizedForBinding("22", f.policy.resolveChannelBinding("30")), true);
  assert.equal(f.policy.isAuthorizedForBinding("22", f.policy.resolveChannelBinding("31")), false);
  assert.equal(f.policy.canReadRepoInChannel("22", "20", "o/b"), true);
  await f.apply({ kind: "channel_unbind", channelId: "31" });
  assert.equal(f.policy.current().repos.get("o/b")?.channelId, null);
  for (const change of [{ kind: "repo_toggle", id: "b", enabled: false }, { kind: "repo_remove", id: "b" }] as const) {
    await assert.rejects(f.admin.preview(change, operator), /channel unbind/);
  }
  await f.apply({ kind: "channel_unbind", channelId: "30" });
  await f.apply({ kind: "repo_toggle", id: "b", enabled: false });
  assert.equal(f.policy.current().repos.has("o/b"), false);
  f.verifyHost();
});

test("deleting a workflow without registration requires unbinding even its last primary", async t => {
  const f = await fixture(t);
  const remove = { kind: "workflow_delete", repo: "o/a" } as const;
  await assert.rejects(f.admin.preview(remove, operator), /channel unbind/);
  const preview = await f.apply({ kind: "channel_unbind", channelId: "20" });
  assert.match(preview.detail, /回退至 ops/);
  assert.equal(f.policy.resolvePrimaryChannelForRepo("o/a"), undefined);
  await f.apply(remove);
  assert.equal(existsSync(f.source), false);
  assert.equal(f.policy.current().repos.has("o/a"), false);
  f.verifyHost();
});

async function localRegistryFixture(t: TestContext, id = "a") {
  const f = await fixture(t);
  execFileSync("git", ["-C", f.repo, "init", "-q"]);
  writeFileSync(f.registryPath, JSON.stringify({ repos: { [id]: { path: f.repo } } }));
  assert.ok((await f.policy.reload("managed")).ok);
  assert.equal(f.policy.current().repos.get("o/a")?.source, "workflow+registry");
  return f;
}

test("delete migrates all bound channels to the same checkout's local registry key without an origin", async t => {
  const f = await localRegistryFixture(t, "A");
  await f.apply({ ...bind, approverGroup: "ops" });
  const preview = await f.apply({ kind: "workflow_delete", repo: "o/a" });
  assert.match(preview.detail, /仓库标识 o\/a → a/);
  assert.equal(existsSync(f.source), false);
  assert.ok((await f.policy.reload("managed")).ok);
  assert.equal(f.policy.current().repos.has("o/a"), false);
  const layer = JSON.parse(readFileSync(f.channelPath, "utf8"));
  for (const [id, group] of [["20", "team"], ["21", "ops"]]) {
    assert.equal(layer.repoChannels[id].repo, "a");
    assert.equal(layer.repoChannels[id].approverGroup, group);
    assert.equal(f.policy.resolveRepoForChannel(id)?.repoRoot, f.repo);
  }
  f.verifyHost();
});

test("delete rejects an identity change for a local repo with unsettled leases", async t => {
  const f = await localRegistryFixture(t);
  const deleteWorkflow = { kind: "workflow_delete", repo: "o/a" } as const;
  const pending = await f.admin.preview(deleteWorkflow, operator);
  f.store.createChannelLease({ workId: "w_local", repo: "o/a", channelId: "20", objective: "active" });
  await assert.rejects(f.admin.confirm(pending.id!, operator), /未结租约.*仓库标识/);
  await assert.rejects(f.admin.preview(deleteWorkflow, operator), /未结租约.*仓库标识/);
  assert.equal(existsSync(f.source), true);
  assert.equal(existsSync(f.channelPath), false);
});

test("delete rejects invalid local keys and never transfers channels to a different checkout", async t => {
  const f = await localRegistryFixture(t, "bad id");
  const action = { kind: "workflow_delete", repo: "o/a" } as const;
  await assert.rejects(f.admin.preview(action, operator), /仓库标识无效/);
  f.git("remote", "set-url", "origin", "git@github.com:o/a.git");
  writeFileSync(f.registryPath, JSON.stringify({ repos: { a: { path: f.added } } }));
  assert.ok((await f.policy.reload("managed")).ok);
  await assert.rejects(f.admin.preview(action, operator), /过期/);
  assert.equal(existsSync(f.source), true);
  assert.equal(existsSync(f.channelPath), false);
});

test("delete rolls back both files byte-for-byte then preserves legacy aliases, overrides and leases", async t => {
  const f = await fixture(t);
  execFileSync("git", ["-C", f.repo, "init", "-q"]);
  execFileSync("git", ["-C", f.repo, "remote", "add", "origin", "git@github.com:o/a.git"]);
  writeFileSync(f.registryPath, JSON.stringify({ repos: { a: { path: f.repo }, b: { path: f.added } } }));
  assert.ok((await f.policy.reload("managed")).ok);
  await f.apply(bind);
  await f.apply({ kind: "channel_update", channelId: "21", approverGroup: "ops", dailyCutoffHourLocal: 0, allowCrossRepoRead: false });
  f.store.createChannelLease({ workId: "w_existing", repo: "o/a", channelId: "20", objective: "active" });
  const before = [readFileSync(f.source), readFileSync(f.channelPath)];
  const bindings = [...f.policy.current().channels.values()];
  const view = await f.admin.preview({ kind: "workflow_edit", repo: "o/a" }, operator);
  const pending = await f.admin.stageDelete(view.id!, operator);
  const reload = f.policy.reload.bind(f.policy);
  let failed = false;
  f.policy.reload = async mode => {
    if (failed) return reload(mode);
    failed = true;
    assert.equal(existsSync(f.source), false);
    return { ok: false, error: "failed", policy: f.policy.current() };
  };
  await assert.rejects(f.admin.confirm(pending.id!, operator), /已回滚/);
  assert.deepEqual([readFileSync(f.source), readFileSync(f.channelPath)], before);
  assert.equal(f.policy.current().repos.get("o/a")?.source, "workflow+registry");
  await f.apply({ kind: "workflow_delete", repo: "o/a" });
  assert.equal(existsSync(f.source), false);
  const layer = JSON.parse(readFileSync(f.channelPath, "utf8"));
  assert.equal(layer.channelIds.main, "20");
  assert.equal(layer.repoChannels["20"].approverGroup, "team");
  assert.equal(layer.repoChannels["21"].approverGroup, "ops");
  assert.deepEqual([...f.policy.current().channels.values()], bindings);
  assert.equal(f.policy.current().repos.get("o/a")?.configRevision, null);
  assert.equal(f.store.listUnsettledWorks()[0].workId, "w_existing");
  f.verifyHost();
});

test("basic modal edits stage timing and rechecks changed app on confirm without rewriting inline channels", async t => {
  const f = await fixture(t);
  await f.apply({ kind: "workflow_edit", repo: "o/a", issueStageField: "Phase" });
  const view = await f.admin.preview({ kind: "workflow_edit", repo: "o/a" }, operator);
  const fields = f.admin.basic(view.id!, operator);
  assert.equal(fields.stageReconcileSeconds, "300");
  for (const value of ["59", "60.5", "nan"]) await assert.rejects(f.admin.submitBasic(view.id!, operator, { ...fields, stageReconcileSeconds: value }), /60/);
  const pending = await f.admin.submitBasic(view.id!, operator, { ...fields, githubApp: "review", stageReconcileSeconds: "120" });
  f.state.installed = false;
  await assert.rejects(f.admin.confirm(pending.id!, operator), /安装/);
  assert.equal(f.policy.current().workflows[0].stageSource?.reconcileSeconds, 300);
  f.state.installed = true;
  await f.admin.confirm(pending.id!, operator);
  assert.deepEqual(f.state.checks, Array(3).fill("o/a:review"));
  assert.equal(f.policy.current().workflows[0].stageSource?.reconcileSeconds, 120);
  assert.deepEqual(JSON.parse(readFileSync(f.source, "utf8")).discordChannels, [{ alias: "main", role: "primary" }]);
  f.verifyHost();
});

test("review: routing rejects reserved keys in either map before issuing a replacement preview", async t => {
  const f = await fixture(t);
  const original = readFileSync(f.source);
  const preview = await f.admin.preview({ kind: "workflow_edit", repo: "o/a" }, operator);
  const fields = f.admin.routing(preview.id!, operator);
  for (const key of ["__proto__", "constructor", "prototype"]) {
    for (const name of ["issue", "pullRequest"] as const) {
      const map = { [key]: "agent" as const };
      await assert.rejects(f.admin.submitRouting(preview.id!, operator, { ...fields, [name]: JSON.stringify(map) }), ConfigError);
      await assert.rejects(f.admin.preview({ kind: "workflow_edit", repo: "o/a", [name + "Routing"]: map }, operator), ConfigError);
    }
  }
  assert.deepEqual(readFileSync(f.source), original);
  assert.deepEqual(f.admin.routing(preview.id!, operator), fields);
  assert.deepEqual(f.state.audit, []);
});

test("review: stage fields must fit the routing modal and contain no control characters", async t => {
  const f = await fixture(t);
  const original = readFileSync(f.source);
  const action = { kind: "workflow_edit", repo: "o/a" } as const;
  const preview = await f.admin.preview(action, operator);
  const fields = f.admin.routing(preview.id!, operator);
  for (const stageField of ["x".repeat(101), "Phase\u0000X", "Stage\n", "\tStage", "A\u0085B"]) {
    await assert.rejects(f.admin.preview({ ...action, issueStageField: stageField }, operator), ConfigError);
    await assert.rejects(f.admin.submitRouting(preview.id!, operator, { ...fields, stageField }), ConfigError);
  }
  assert.deepEqual(readFileSync(f.source), original);
  const stageField = "x".repeat(100);
  const updated = await f.admin.submitRouting(preview.id!, operator, { ...fields, stageField });
  assert.equal(f.admin.routing(updated.id!, operator).stageField, stageField);
  await f.admin.confirm(updated.id!, operator);
  assert.equal(f.policy.current().workflows[0].stageSource?.field, stageField);
});

test("review: workflow creation resolves identity from the registry and keeps every trust guard", async t => {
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
  assert.ok((await f.policy.reload("managed")).ok);
  const view = await f.apply(f.create);
  assert.match(view.title, /创建工作流 · o\/b/);
  assert.equal(JSON.parse(readFileSync(f.registryPath, "utf8")).repos.b.path, realpathSync.native(f.added));
  await assert.rejects(f.admin.preview({ ...f.create, repo: "c" }, operator), /未登记或已停用/);
  await f.apply({ kind: "repo_toggle", id: "c", enabled: true });
  const reenabled = await f.apply({ ...f.create, repo: "c" });
  assert.match(reenabled.title, /创建工作流 · o\/c/);
  const stored = JSON.parse(readFileSync(f.registryPath, "utf8")).repos;
  assert.equal(stored.c.bot, undefined);
  assert.equal(stored.c.path, realpathSync.native(disabled));
  // Unknown id without path rejects with a clear error.
  await assert.rejects(f.admin.preview({ ...f.create, repo: "unknown-id" }, operator), /未登记/);
  // Registered path outside trusted roots still rejects.
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  execFileSync("git", ["-C", outside, "init", "-q"]);
  execFileSync("git", ["-C", outside, "remote", "add", "origin", "git@github.com:o/outside.git"]);
  writeFileSync(f.registryPath, JSON.stringify({ repos: { b: { path: outside } } }));
  assert.ok((await f.policy.reload("managed")).ok);
  await assert.rejects(f.admin.preview(f.create, operator), /trustedRoots|受信/);
  await assert.rejects(f.admin.preview({ ...bind, repo: "b" }, operator), /trustedRoots|受信/);
  // A registered id resolving to a different checkout than the loaded snapshot is stale.
  const other = join(f.root, "trusted", "d");
  const yetAnother = join(f.root, "trusted", "e");
  for (const dir of [other, yetAnother]) {
    mkdirSync(dir, { recursive: true });
    const run = (...args: string[]) => execFileSync("git", ["-C", dir, ...args]);
    run("init", "-q");
    run("remote", "add", "origin", `git@github.com:o/${basename(dir)}.git`);
  }
  writeFileSync(f.registryPath, JSON.stringify({ repos: { conflict: { path: other } } }));
  assert.ok((await f.policy.reload("managed")).ok);
  writeFileSync(f.registryPath, JSON.stringify({ repos: { conflict: { path: yetAnother } } }));
  await assert.rejects(f.admin.preview({ ...f.create, repo: "conflict" }, operator), /过期/);
  // TOCTOU: registry drift between preview and confirm rejects.
  const toc = join(f.root, "trusted", "toc");
  mkdirSync(toc, { recursive: true });
  const tocGit = (...args: string[]) => execFileSync("git", ["-C", toc, ...args]);
  tocGit("init", "-q");
  tocGit("remote", "add", "origin", "git@github.com:o/toc.git");
  writeFileSync(f.registryPath, JSON.stringify({ repos: { toc: { path: toc } } }));
  assert.ok((await f.policy.reload("managed")).ok);
  const pending = await f.admin.preview({ ...f.create, repo: "toc" }, operator);
  writeFileSync(f.registryPath, JSON.stringify({ repos: { toc: { path: toc }, extra: { path: f.added } } }));
  await assert.rejects(f.admin.confirm(pending.id!, operator), /过期/);
  // A missing registry path cannot provide a channel target.
  writeFileSync(f.registryPath, JSON.stringify({ repos: { gone: { path: join(f.root, "untrusted-x") } } }));
  const refresh = await f.policy.reload("managed").catch(() => undefined);
  assert.ok(refresh?.ok);
  await assert.rejects(f.admin.preview({ kind: "channel_bind_repo", channelId: "21", repo: "o/gone", role: "topic" }, operator), /未登记/);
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
    assert.ok((await f.policy.reload("managed")).ok);
    await assert.rejects(f.admin.preview(f.create, operator), /敏感/);
    await assert.rejects(f.admin.preview({ ...bind, repo: "b" }, operator), /敏感/);
    assert.deepEqual(f.state.checks, []);
    assert.equal(readFileSync(f.registryPath, "utf8"), before);
    assert.equal(existsSync(f.channelPath), false);
    assert.equal(existsSync(join(f.workflows, "o__b.json")), false);
  }
});

test("review: an unavailable registry directory gives a safe conflict instead of a raw filesystem error", async t => {
  const f = await fixture(t);
  const prior = JSON.stringify({ repos: { b: { path: join(f.root, "missing-checkout") } } });
  writeFileSync(f.registryPath, prior);
  await assert.rejects(f.admin.preview(f.create, operator), error => error instanceof ConfigError && /trustedRoots/.test(error.message) && !error.message.includes(f.root));
  assert.equal(readFileSync(f.registryPath, "utf8"), prior);
  assert.deepEqual(f.state.checks, []);
  assert.equal(existsSync(f.channelPath), false);
});
