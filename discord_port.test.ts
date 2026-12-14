import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Events, MessageFlags, type REST } from "discord.js";
import { ControlPlane, type ControlPlaneDeps } from "./control_plane.ts";
import { ControlStore } from "./control_store.ts";
import { assertValidModal, assertValidV2Message, renderHumanGateV2Card, renderDeployReceiptCard, renderWorkGateModal,
  renderWorkStepCard, type InteractionPlan, type RenderedModal, type RenderedV2Message } from "./discord_cards.ts";
import { createDiscordPort, listenDiscord, slashCommands, type ControlInteraction, type DeployInteractions } from "./discord_port.ts";
import { PolicyProvider, type ChannelTriggerMode } from "./policy_provider.ts";

const guildId = "100";
const botId = "200";
const repoChannel = "300";
const opsChannel = "301";
const unboundChannel = "302";
const owner = "400";
const operator = "401";

async function fixture(context: TestContext, planInteraction?: (input: ControlInteraction) => InteractionPlan | undefined, deploy?: DeployInteractions) {
  const dir = mkdtempSync(join(tmpdir(), "discord-ingress-"));
  const instancePath = join(dir, "instance.json");
  const workflowPath = join(dir, "workflow.json");
  const globalPath = join(dir, "defaults.json");
  const write = (path: string, value: object) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  const setMode = (triggerMode: ChannelTriggerMode) => write(globalPath, {
    version: 1, discordPresentation: { mode: "channel", timezone: "UTC" },
    channels: { project: { triggerMode } },
    webListener: { host: "127.0.0.1", port: 5432 }, relayTransport: "sse",
    transaction: { maxConcurrentTransactions: 2, leaseSeconds: 60, heartbeatSeconds: 15, dispatchTimeoutSeconds: 120 },
  });
  setMode("all_authorized");
  const workflow = {
    version: 2, repository: "owner/project", repoRoot: dir,
    approval: { approverGroup: "owners", discord: true, github: true },
    serviceIdentity: { actorId: "synthetic-bot", githubApp: "execution" }, routing: { defaultRoute: "notice" },
  };
  write(workflowPath, { ...workflow, discordChannel: "project" });
  const instance = {
    version: 1, globalConfig: globalPath, workflowConfigs: [workflowPath], trustedRoots: [dir],
    githubApps: { execution: { ghProfile: "local-agent" }, review: { ghProfile: "grok-bot" } },
    approverGroups: {
      owners: { discordUserIds: [owner], githubUserIds: [owner] },
      operators: { discordUserIds: [operator], githubUserIds: [operator] },
    },
    ...(deploy && { selfDeploy: { repoPath: dir, operatorGroup: "operators", allowedChannelAliases: ["project"],
      launchAgentLabel: "com.example.bot", helperLabel: "com.example.helper" } }),
    discord: { guildId, channelIds: { project: repoChannel, ops: opsChannel, unbound: unboundChannel },
      opsChannels: { ops: { operatorGroup: "operators" } }, secretRef: "env:FAKE_DISCORD" },
    relay: { baseUrl: "https://relay.example.test/", consumerId: "synthetic", secretRef: "env:FAKE_RELAY" },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "fake", secretRef: "env:FAKE_MAGPIE" }, web: {},
  };
  write(instancePath, instance);
  const store = new ControlStore(dir);
  context.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const policy = await PolicyProvider.create({ instancePath, registryPath: join(dir, "registry.json"), resolveSecret: () => "synthetic-credential" });
  const client = Object.assign(new EventEmitter(), { user: { id: botId } });
  const calls: string[] = [];
  const chats = new Map<string, string[]>();
  const stops: { workId: string; disposition: string }[] = [];
  const answers: string[] = [];
  const deliveries: { channel: string; content: string; policy: ReturnType<PolicyProvider["current"]> }[] = [];
  const deliver = (channel: string, content: string) => {
    deliveries.push({ channel, content, policy: policy.current() });
    answers.push(content);
  };
  const errors: unknown[] = [];
  const shutdown = new AbortController();
  let beforeStop: (() => Promise<void>) | undefined;
  const controlPlane = new ControlPlane({ policy, store, shutdown,
    discord: { async edit() { assert.fail("unexpected edit"); }, async send(channel, message) { deliver(channel, message.kind === "text" ? message.content : message.previewText!); return "message"; } },
    memory: () => ({ turnOf: () => undefined, async askBucket({ channelId, text }) {
      calls.push(text);
      const channelChats = chats.get(channelId) ?? [];
      channelChats.push(text);
      chats.set(channelId, channelChats);
      return "回答";
    }, async syncBucketHandoffs() { return 0; }, async askTriage() { return null; }, async close() {} }),
    executor: { async resume(workId) {
      store.setPendingResume(workId, null);
      return { outcome: "sent", workId, address: "t1", launched: false };
    }, async stop(workId, disposition) {
      stops.push({ workId, disposition });
      await beforeStop?.();
      const status = disposition === "discard_unpushed" ? "stopped" : disposition === "handoff_preserve" ? "handed_off"
        : disposition === "complete_clean" ? "done" : disposition;
      return { outcome: "committed_terminal", work: store.transitionWork(workId, status).work, herdr: "absent", worktree: null };
    } } as ControlPlaneDeps["executor"], hcExec: async () => "{}", health: () => ({ ok: true, ready: true, pid: 123,
      release: { mode: "checkout", sha: null }, runtimeVersion: 3, frictionsCount: 0 }),
  });
  const wait = listenDiscord(client as unknown as Parameters<typeof listenDiscord>[0], {
    guildId, shutdown, policy, deploy, controlPlane: { planInteraction, resolveEffectiveBinding: controlPlane.resolveEffectiveBinding.bind(controlPlane), autocomplete: controlPlane.autocomplete.bind(controlPlane),
      handleMessage: controlPlane.handleMessage.bind(controlPlane), command: controlPlane.command.bind(controlPlane),
      async onButton(button) { calls.push(button.customId); return "确认回执"; },
    }, onError: error => errors.push(error),
  });
  let next = 0;
  const message = (content: string, options: { user?: string; channel?: string; bot?: boolean; guild?: string; mention?: boolean } = {}) => {
    client.emit(Events.MessageCreate, {
      inGuild: () => true, guildId: options.guild ?? guildId, channelId: options.channel ?? repoChannel,
      author: { id: options.user ?? owner, bot: options.bot ?? false }, id: String(++next), content,
      mentions: { users: new Set(options.mention ? [botId] : []) },
    });
  };
  const interaction = (channelId: string, commandName?: string, option?: { name: string; value: string } | { name: string; value: string }[], deferred = false, user = owner) => client.emit(Events.InteractionCreate, {
    inGuild: () => true, guildId, channelId, user: { id: user }, commandName, deferred, customId: `cpg:g_${"1".repeat(32)}:0`, message: { id: "1" }, options: { data: Array.isArray(option) ? option : option ? [option] : [] },
    isChatInputCommand: () => commandName !== undefined, isButton: () => commandName === undefined,
    deferReply: async () => { assert.ok(!deferred); deferred = true; },
    reply: async ({ content }: { content: string }) => {
      if (deferred) throw new Error("already deferred");
      answers.push(content);
    },
    editReply: async ({ content }: { content: string }) => {
      assert.ok(deferred);
      deliver(channelId, content);
    },
  });
  const invalidate = () => write(workflowPath, { ...workflow, discordChannels: [{ alias: "project", role: "primary" }, { alias: "unbound", role: "primary" }] });
  return { client, policy, store, controlPlane, calls, chats, stops, answers, errors, wait, message, interaction, setMode, invalidate,
    instance, instancePath, workflow, workflowPath, dir, write, deliveries,
    onStop: (callback: typeof beforeStop) => { beforeStop = callback; },
    unbind: () => write(workflowPath, { ...workflow, discordChannel: "unbound" }),
    rebind: () => write(workflowPath, { ...workflow, repository: "owner/rebound", discordChannel: "project" }) };
}

async function reloadFixture(context: TestContext, topicCount = 0) {
  const f = await fixture(context);
  const betaPath = join(f.dir, "beta.json");
  const topics = Array.from({ length: topicCount }, (_, i) => ({ alias: `team-design-review-topic-${i}`, role: "topic" }));
  const channelIds = { project: repoChannel, opsA: "901", opsB: "902", alpha: "903", beta: "904", review: "905",
    ...Object.fromEntries(topics.map(({ alias }, i) => [alias, String(750000 + i)])) };
  const save = (rebound = false) => {
    const opsChannels = { opsB: { operatorGroup: "other" }, ...(!rebound && { opsA: { operatorGroup: "operators" } }) };
    f.write(f.instancePath, { ...f.instance, workflowConfigs: [f.workflowPath, betaPath],
      approverGroups: { ...f.instance.approverGroups, other: { discordUserIds: ["402"], githubUserIds: ["402"] } },
      discord: { ...f.instance.discord, channelIds, opsChannels } });
    f.write(betaPath, { ...f.workflow, repository: "owner/beta", approval: { ...f.workflow.approval, approverGroup: "other" },
      discordChannels: [{ alias: "beta", role: "primary" }, ...(rebound ? [{ alias: "opsA", role: "topic" }] : [])] });
  };
  f.write(f.workflowPath, { ...f.workflow, repository: "owner/alpha",
    discordChannels: [{ alias: "alpha", role: "primary" }, { alias: "review", role: "topic" }, ...topics] });
  mkdirSync(join(f.dir, "workflows"));
  for (const name of ["bad.json", "closed.json", "synthetic-credential-904.json"]) f.write(join(f.dir, "workflows", name), {});
  save();
  assert.ok((await f.policy.reload()).ok);
  return { ...f, rebindOps: () => save(true) };
}

test("reload scopes aliases and ignored filenames using live repo and ops group permissions", async context => {
  const f = await reloadFixture(context);
  const local = await f.controlPlane.command("reload", "", { channelId: "903", userId: owner });
  assert.match(local, /显式 workflowConfigs/);
  assert.match(local, /primary alpha、topic review/);
  assert.match(local, /3 个.*未加载/);
  assert.doesNotMatch(local.replace(f.policy.current().loadedAt, ""), /beta|opsA|opsB|\.json|90[1-5]/);
  assert.ok(f.policy.canReadRepoInChannel(operator, "901", "owner/beta"));
  assert.equal(f.policy.isAuthorizedInChannel(operator, "902"), false);
  const global = await f.controlPlane.command("reload", "", { channelId: "901", userId: operator });
  assert.match(global, /显式 workflowConfigs/);
  assert.match(global, /bad\.json、closed\.json、\[REDACTED\]-\[REDACTED\]\.json/);
  assert.doesNotMatch(global.replace(f.policy.current().loadedAt, ""), /synthetic|90[1-5]|\/|opsB/);
  assert.match(global, /ops opsA、primary alpha、primary beta、topic review/);
});

test("/reload redacts override-only bindings and withholds their details after a concurrent managed rebind", async context => {
  const f = await reloadFixture(context);
  const id = "987654321012345678";
  const alias = `managed-${id}`;
  const override = join(f.dir, "channels.override.json");
  const base = { version: 1, channelIds: { [alias]: id } };
  f.write(override, { ...base, opsChannels: { [alias]: { operatorGroup: "operators" } } });
  f.write(join(f.dir, "workflows", `ignored-${id}.json`), {});
  f.interaction("901", "reload", undefined, false, operator);
  await f.wait();
  assert.equal(f.policy.resolveChannelBinding(id)?.kind, "ops");
  assert.match(f.answers[0], /显式 workflowConfigs\n.*4 个.*未加载.*ignored-\[REDACTED\]\.json/);
  assert.match(f.answers[0], /ops managed-\[REDACTED\]/);
  assert.ok(!f.answers[0].includes(id));

  const before = f.policy.current();
  f.interaction(id, "reload", undefined, false, operator);
  // Let Discord defer and the first read finish before the managed layer changes.
  await Promise.resolve();
  await Promise.resolve();
  assert.notEqual(f.policy.current(), before);
  f.write(override, { ...base, repoChannels: { [id]: { alias, repo: "owner/beta", role: "topic" } } });
  assert.ok((await f.policy.reload("managed")).ok);
  await f.wait();
  assert.deepEqual(f.errors, []);
  assert.equal(f.policy.resolveRepoForChannel(id)?.repository, "owner/beta");
  assert.equal(f.policy.isAuthorizedInChannel(operator, id), false);
  assert.equal(f.deliveries[1].policy, f.policy.current());
  assert.equal(f.answers[1], "频道归属或权限已变更，请重新查询。");
  f.interaction(id, "reload", undefined, false, "402");
  await f.wait();
  assert.match(f.answers[2], /primary beta、topic managed-\[REDACTED\]/);
  assert.ok(!f.answers[2].includes(id));
  assert.deepEqual(f.errors, []);
});

test("reload keeps discovery and ignored file count ahead of a long binding preview", async context => {
  const f = await reloadFixture(context, 85);
  const reply = await f.controlPlane.command("reload", "", { channelId: "903", userId: owner });
  assert.ok(reply.length <= 2000);
  assert.match(reply, /显式 workflowConfigs\n.*3 个.*未加载/);
  assert.match(reply, /primary alpha.*topic team-design-review-topic-0.*…$/);
});

for (const slash of [true, false]) for (const rebound of [true, false]) {
  test(`concurrent ${slash ? "/reload" : "!reload"} withholds stale details after ${rebound ? "a rebind" : "another snapshot"}`, async context => {
    const f = await reloadFixture(context);
    const before = f.policy.current();
    for (const [channel, user] of [["901", operator], ["902", "402"]]) {
      if (slash) f.interaction(channel, "reload", undefined, false, user);
      else f.message("!reload", { channel, user });
    }
    // Slash defers first. Let the first serialized read complete, then change the files before the second read.
    if (slash) await Promise.resolve();
    await Promise.resolve();
    assert.notEqual(f.policy.current(), before);
    assert.equal(f.policy.resolveChannelBinding("901")?.kind, "ops");
    if (rebound) f.rebindOps();
    else rmSync(join(f.dir, "workflows", "closed.json"));
    await f.wait();
    assert.deepEqual(f.errors, []);
    if (rebound) assert.equal(f.policy.resolveRepoForChannel("901")?.repository, "owner/beta");
    else assert.deepEqual(f.policy.current().ignoredInstanceWorkflowFiles, ["bad.json", "synthetic-credential-904.json"]);
    assert.equal(f.policy.isAuthorizedInChannel(operator, "901"), !rebound);
    assert.ok(f.deliveries.some(item => item.channel === "902" && item.content.includes("bad.json")));
    const stale = f.deliveries.filter(item => item.channel === "901");
    for (const item of stale) {
      assert.equal(item.policy, f.policy.current());
      assert.doesNotMatch(item.content, /opsA|opsB|alpha|beta|review|\.json/);
    }
    assert.equal(stale.length, slash || !rebound ? 1 : 0);
    if (slash && rebound) assert.equal(stale[0].content, "频道归属或权限已变更，请重新查询。");
    if (!rebound) assert.match(stale[0].content, /^已重载配置/);
  });
}

test("registered threads inherit the live parent policy on both Discord ingress paths and fail closed", async context => {
  const inputs: ControlInteraction[] = [];
  const f = await fixture(context, input => { inputs.push(input); return undefined; });
  const threadId = "771";
  f.store.createChannelThread({ threadId, sourceMessageId: threadId, sourceKind: "step", repo: "owner/project", parentChannelId: repoChannel,
    title: "discuss", workId: null, gateId: null, stepSeq: 1, createdBy: owner, seedContextRedacted: "source" });
  let seq = 0;
  const emit = async (channelId: string, parentId: string, content: string) => {
    const common = { inGuild: () => true, guildId, channelId, channel: { id: channelId, isThread: () => true, parentId } };
    f.client.emit(Events.MessageCreate, { ...common, id: String(++seq), author: { id: owner }, content, mentions: { users: new Set() } });
    f.client.emit(Events.InteractionCreate, { ...common, user: { id: owner }, message: { id: "123" }, isChatInputCommand: () => false,
      isButton: () => true, customId: "cpr:step:w_receipt:1:1", deferReply: async () => {}, editReply: async () => {} });
    await f.wait();
  };
  await emit("772", repoChannel, "!status");
  await emit(threadId, opsChannel, "!status");
  assert.deepEqual([inputs.length, f.answers.length, f.calls.length], [0, 0, 0]);
  await emit(threadId, repoChannel, "discussion");
  assert.equal(inputs[0].channelId, threadId);
  assert.equal(inputs[0].parentChannelId, repoChannel);
  assert.deepEqual(f.chats.get(threadId), ["discussion"]);
  f.setMode("mention_only");
  assert.ok((await f.policy.reload()).ok);
  await emit(threadId, repoChannel, "ordinary text");
  assert.deepEqual(f.chats.get(threadId), ["discussion"]);
  assert.equal(inputs.length, 2);
  f.unbind();
  assert.ok((await f.policy.reload()).ok);
  assert.equal(inputs[0].stillCurrent(), false);
  await emit(threadId, repoChannel, "!status");
  f.rebind();
  assert.ok((await f.policy.reload()).ok);
  await emit(threadId, repoChannel, "!status");
  assert.equal(inputs.length, 2);
  assert.deepEqual(f.errors, []);
  assert.equal(f.answers.length, 1);
});

test("Discord admits only bound-channel authorized chatter and honors explicit inputs", async context => {
  const f = await fixture(context);
  f.message("   direct chat  ");
  f.message(` \t<@!${botId}>  \n prefixed chat `);
  f.message("repo operator chatter", { user: operator });
  f.message("owner chatter in ops", { channel: opsChannel });
  f.message("global operator chatter", { user: operator, channel: opsChannel });
  f.message("bot loop", { bot: true });
  f.message("wrong guild", { guild: "999" });
  f.message(` <@${botId}> !status`, { channel: unboundChannel });
  f.message("unbound chatter", { channel: unboundChannel });
  f.message(" \t ");
  f.message(`<@${botId}>  `);
  await f.wait();
  assert.deepEqual(f.chats, new Map([[repoChannel, ["direct chat", "prefixed chat"]], [opsChannel, ["global operator chatter"]]]));
  assert.deepEqual(f.answers, ["回答", "回答", "回答"]);

  f.message(`<@${botId}> request`, { user: operator, mention: true });
  f.message("!status", { user: operator });
  f.message("/status", { user: operator });
  await f.wait();
  assert.deepEqual(f.answers.slice(3), ["该账号无权使用控制面。", "该账号无权执行控制面命令。", "该账号无权执行控制面命令。"]);
  f.interaction(unboundChannel, "status");
  f.interaction(unboundChannel);
  f.interaction(repoChannel, "status");
  f.interaction(repoChannel);
  await f.wait();
  assert.deepEqual(f.calls.slice(3), [`cpg:g_${"1".repeat(32)}:0`]);
  assert.equal(f.answers.filter(text => text.startsWith("控制面：")).length, 1);
  assert.equal(f.answers.filter(text => text === "确认回执").length, 1);
  assert.deepEqual(f.errors, []);
});

test("a slash reload reports the new policy even if the invoking channel changed tenants", async context => {
  const f = await fixture(context);
  assert.equal(slashCommands.some(command => command.name === "gate"), false);
  f.rebind();
  f.interaction(repoChannel, "reload");
  await f.wait();
  assert.equal(f.policy.resolvePrimaryChannelForRepo("owner/rebound")?.channelId, repoChannel);
  assert.match(f.answers[0], /^已重载配置/);
  assert.match(f.answers[0], /频道归属或权限已变更/);
  assert.doesNotMatch(f.answers[0], /project|rebound|\.json/);
  assert.deepEqual(f.errors, []);
});

for (const slash of [true, false]) test(`${slash ? "/reload" : "!reload"} reports a removed binding once and ignores later messages and slash commands`, async context => {
  const f = await fixture(context);
  f.unbind();
  if (slash) f.interaction(repoChannel, "reload");
  else f.message("!reload");
  await f.wait();
  assert.equal(f.policy.resolveChannelBinding(repoChannel), undefined);
  assert.equal(f.answers[0], `已重载配置（${f.policy.current().loadedAt}）：仓库 1 个，工作流 1 个。\n显式 workflowConfigs\n当前频道已不再绑定。`);
  f.message("!reload");
  f.interaction(repoChannel, "reload");
  await f.wait();
  assert.equal(f.answers.length, 1);
  assert.deepEqual(f.errors, []);
});

for (const slash of [true, false]) test(`${slash ? "/reload" : "!reload"} withholds details after revocation within the same repo`, async context => {
  const f = await fixture(context);
  f.write(f.workflowPath, { ...f.workflow, discordChannel: "project", approval: { ...f.workflow.approval, approverGroup: "operators" } });
  if (slash) f.interaction(repoChannel, "reload");
  else f.message("!reload");
  await f.wait();
  assert.deepEqual(f.errors, []);
  assert.equal(f.policy.resolveRepoForChannel(repoChannel)?.repository, "owner/project");
  assert.equal(f.policy.isAuthorizedInChannel(owner, repoChannel), false);
  assert.equal(f.answers.length, slash ? 1 : 0);
  if (slash) {
    assert.equal(f.answers[0], "频道归属或权限已变更，请重新查询。");
    assert.doesNotMatch(f.answers[0], /project|\.json/);
  }
});

test("Discord registers an optional close work_id and routes it independently of mode and option order", async context => {
  const close = slashCommands.find(command => command.name === "close")!;
  const option = close.options!.find(item => item.name === "work_id");
  assert.equal(option?.type, 3);
  assert.ok(option && "required" in option);
  assert.equal(option?.required, false);
  const f = await fixture(context, input => f.controlPlane.planInteraction(input));
  const lease = { repo: "owner/project", channelId: repoChannel, objective: "fixture" };
  f.store.createChannelLease({ ...lease, workId: "w_coding" });
  f.store.createChannelLease({ ...lease, workId: "w_review", mode: "review" });
  f.store.createChannelLease({ ...lease, workId: "w_research", mode: "research" });
  f.interaction(repoChannel, "close", { name: "work_id", value: "w_review" });
  await f.wait();
  f.interaction(repoChannel, "close", [{ name: "work_id", value: "w_research" }, { name: "mode", value: "handoff" }]);
  await f.wait();
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.stops, [{ workId: "w_review", disposition: "done" }, { workId: "w_research", disposition: "handed_off" }]);
  assert.equal(f.store.getWork("w_coding")?.status, "running");
});

test("Discord routes the /buckets query and /close mode", async context => {
  const f = await fixture(context);
  f.message("planning ledger");
  f.message("unrelated notes");
  await f.wait();
  f.interaction(repoChannel, "buckets", { name: "query", value: "planning ledger" });
  await f.wait();
  assert.match(f.answers.at(-1)!, /planning ledger/);
  assert.doesNotMatch(f.answers.at(-1)!, /unrelated notes/);
  for (const [workId, mode] of [["w_handoff", "handoff"], ["w_close", undefined]] as const) {
    f.store.createWork({ workId, repo: "owner/project", channelId: repoChannel, objective: "fixture" });
    f.interaction(repoChannel, "close", mode ? { name: "mode", value: mode } : undefined);
    await f.wait();
    assert.match(f.answers.at(-1)!, /committed_terminal/);
  }
  assert.deepEqual(f.stops, [{ workId: "w_handoff", disposition: "handed_off" }, { workId: "w_close", disposition: "done" }]);
  assert.deepEqual(f.errors, []);
});

for (const deferred of [false, true]) {
  test(`Discord slash replies cannot disclose an old tenant's outcome after rebind (${deferred ? "deferred" : "inline"})`, async context => {
    const f = await fixture(context);
    const work = f.store.createWork({ workId: "w_old_slash", repo: "owner/project", channelId: repoChannel, objective: "Fixture" });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.onStop(async () => { started.resolve(); await release.promise; });
    f.interaction(repoChannel, "close", undefined, deferred);
    await started.promise;
    f.rebind();
    try {
      assert.equal((await f.policy.reload()).ok, true);
      assert.equal(f.policy.resolvePrimaryChannelForRepo("owner/rebound")?.channelId, repoChannel);
    } finally {
      release.resolve();
      await f.wait();
    }
    assert.deepEqual(f.answers, ["频道绑定或操作权限已变更。"]);
    assert.equal(f.store.getWork(work.workId)?.status, "done");
    assert.deepEqual(f.errors, []);
  });
}

test("Discord REST sends chained text and V2 multipart files with a nonce, edits in place and scans nested receipt markers", async () => {
  const posted: Parameters<REST["post"]>[1][] = [];
  const edited: Parameters<REST["patch"]>[1][] = [];
  const marker = "self-deploy:123456789abc";
  const receipt = renderDeployReceiptCard({ id: "123456789abc", success: false });
  const rest = {
    async post(_route, options) { posted.push(options); return { id: String(posted.length) }; },
    async patch(_route, options) { edited.push(options); },
    async get() { return [
      { author: { id: "someone-else" }, id: "999", components: receipt.components },
      { author: { id: botId }, id: "888", components: receipt.components },
    ]; },
  } satisfies Pick<REST, "post" | "patch" | "get">;
  const port = createDiscordPort({ rest, user: { id: botId } } as unknown as Parameters<typeof createDiscordPort>[0], new AbortController());
  const allowed_mentions = { parse: [], replied_user: false };
  assert.equal(await port.send(repoChannel, { kind: "text", content: "x".repeat(2400) }, { replyTo: "root", nonce: "test" }), "1");
  assert.equal(posted.length, 2);
  assert.deepEqual(posted[0]!.body, { content: "x".repeat(1900), message_reference: { message_id: "root", fail_if_not_exists: false },
    nonce: "test", enforce_nonce: true, allowed_mentions });
  assert.deepEqual(posted[1]!.body, { content: "x".repeat(500), message_reference: { message_id: "1", fail_if_not_exists: false }, allowed_mentions });
  const step = renderWorkStepCard({ workId: "w_1", stepSeq: 1, repo: "o/r", status: "idle_warm", summary: "z".repeat(2000) });
  assert.equal(await port.send(repoChannel, step, { nonce: "card" }), "3");
  const body = { components: step.components, flags: MessageFlags.IsComponentsV2, allowed_mentions };
  assert.deepEqual(posted[2]!.body, { ...body, nonce: "card", enforce_nonce: true });
  assert.deepEqual(posted[2]!.files, step.files);
  await port.edit(repoChannel, "3", step);
  assert.equal(step.files, undefined);
  assert.deepEqual(edited[0]!.body, { ...body, attachments: [] });
  assert.deepEqual(edited[0]!.files, step.files);
  await port.edit(repoChannel, "1", { kind: "text", content: "revised" });
  assert.deepEqual(edited[1]!.body, { content: "revised", allowed_mentions });
  assert.equal(await port.findByMarker!(repoChannel, marker, Date.now()), "888");
  await assert.rejects(port.send(repoChannel, { ...step, flags: 0 }), /invalid_discord_flags/);
  assert.equal(posted.length, 3);
  assert.deepEqual(await port.startThread!(repoChannel, "3", "讨论"), { threadId: "4" });
  assert.deepEqual(posted[3]!.body, { name: "讨论", auto_archive_duration: 4320 });
  const diff = renderHumanGateV2Card({ textBlocks: ["review"], buttons: [], attachment: { filename: "case.diff", bytes: Buffer.from("+test") } });
  await port.send(repoChannel, diff);
  await port.edit(repoChannel, "5", diff);
  assert.deepEqual(posted[4]!.files, diff.files);
  assert.deepEqual(edited[2]!.files, diff.files);
  assert.deepEqual(edited[2]!.body, { components: diff.components, flags: MessageFlags.IsComponentsV2, allowed_mentions,
    attachments: [{ id: "0", filename: "case.diff" }] });
});

test("a failed V2 edit can clear old controls only on a confirmed legacy message", async () => {
  let flags = 0;
  const edits: unknown[] = [];
  const rest = { async patch(_route, options) {
    edits.push(options?.body);
    if (Object.hasOwn(options!.body as object, "flags")) throw Object.assign(new Error("invalid form"), { code: 50035 });
  }, async get() { return { flags, content: "previous" }; } } satisfies Pick<REST, "patch" | "get">;
  const port = createDiscordPort({ rest: rest as unknown as REST, user: null }, new AbortController());
  const receipt = renderDeployReceiptCard({ id: "123456789abc", success: false });
  await port.edit(repoChannel, "1", receipt);
  assert.deepEqual(edits[1], { content: receipt.previewText, components: [], allowed_mentions: { parse: [], replied_user: false } });
  flags = MessageFlags.IsComponentsV2;
  await assert.rejects(port.edit(repoChannel, "2", receipt), /invalid form/);
  assert.equal(edits.length, 3);
});

const gateId = `g_${"a".repeat(32)}`;
const modal = renderWorkGateModal({ gateId, title: "门禁", options: [{ label: "继续" }] });
const receipt = renderDeployReceiptCard({ id: "123456789abc", success: false });
function emitInteraction(client: EventEmitter, kind: ControlInteraction["kind"], customId: string, onDefer?: () => Promise<void>, user = owner) {
  const events: [string, unknown][] = [];
  const record = (name: string) => async (payload?: unknown) => {
    events.push([name, payload]);
    if (name.startsWith("defer")) await onDefer?.();
  };
  client.emit(Events.InteractionCreate, {
    inGuild: () => true, guildId, channelId: repoChannel, user: { id: user }, customId, message: { id: "555", flags: { has: (flag: number) => flag === MessageFlags.IsComponentsV2 } },
    commandName: "status", options: { data: [] }, values: ["active"],
    fields: { getStringSelectValues: (id: string) => { assert.equal(id, "choice"); return ["0"]; },
      getTextInputValue: (id: string) => { assert.equal(id, "note"); return "已检查"; } },
    isButton: () => kind === "button", isStringSelectMenu: () => kind === "select", isModalSubmit: () => kind === "submit",
    isChatInputCommand: () => kind === "slash", showModal: record("showModal"), deferReply: record("deferReply"),
    deferUpdate: record("deferUpdate"), editReply: record("editReply"), followUp: record("followUp"), reply: record("reply"),
  });
  return events;
}

test("deployment operator admission is independent of repository write access", async context => {
  const routed: string[] = [];
  const guards: (() => boolean)[] = [];
  const f = await fixture(context, undefined, {
    async slash(i, current) { routed.push(i.commandName); guards.push(current); },
    async button(i, current) { routed.push(i.customId); guards.push(current); },
  });
  const group = f.policy.current().selfDeploy!.operatorGroup;
  assert.equal(f.policy.isDiscordApprover(operator, group), true);
  assert.equal(f.policy.isAuthorizedInChannel(operator, repoChannel), false);
  const ids = ["deploy", `hg:${"a".repeat(64)}:confirm`, "self-deploy:confirm:123456789abc"];
  for (const id of ids) {
    const event = { inGuild: () => true, guildId, channelId: repoChannel, user: { id: operator, bot: false }, commandName: id, customId: id,
      isChatInputCommand: () => id === "deploy", isButton: () => id !== "deploy", reply: async () => routed.push("denied") };
    f.client.emit(Events.InteractionCreate, event);
    f.client.emit(Events.InteractionCreate, { ...event, channelId: unboundChannel });
  }
  await f.wait();
  assert.deepEqual(routed, ids);
  assert.ok(guards.every(current => current()));
  f.rebind();
  assert.ok((await f.policy.reload()).ok);
  assert.ok(guards.every(current => !current()));
  assert.deepEqual(f.errors, []);
});

test("registry lists with trailing arguments and mutation results are deferred privately by the live plan", async context => {
  const f = await fixture(context, input => f.controlPlane.planInteraction(input));
  const replies: unknown[] = [];
  const deferrals: unknown[] = [];
  for (const value of ["list all", "disable widget"]) {
    f.client.emit(Events.InteractionCreate, { inGuild: () => true, guildId, channelId: repoChannel, user: { id: owner },
      isChatInputCommand: () => true, isButton: () => false, commandName: "repos", options: { data: [{ name: "args", value }] },
      deferReply: async (payload: object) => { deferrals.push(payload); }, editReply: async (payload: object) => { replies.push(payload); } });
    await f.wait();
  }
  assert.deepEqual(f.errors, []);
  assert.deepEqual(deferrals, [{ flags: MessageFlags.Ephemeral }, { flags: MessageFlags.Ephemeral }]);
  assertValidV2Message(replies[0] as RenderedV2Message);
  assert.match(JSON.stringify(replies[0]), /仓库 · 注册表/);
  assert.match(JSON.stringify(replies[1]), /无权修改仓库注册表/);
});

test("legacy gate decision clears controls and replies as text without sending V2 on a legacy message", async context => {
  const f = await fixture(context, input => f.controlPlane.planInteraction(input));
  const work = f.store.createWork({ workId: "w_legacy", repo: "owner/project", channelId: repoChannel, objective: "test" });
  const pending = f.store.openGate({ ...work, messageId: "123", kind: "approval", title: "继续检查", payload: "已完成复核" });
  const edits: unknown[] = [];
  f.client.emit(Events.InteractionCreate, { inGuild: () => true, guildId, channelId: repoChannel, user: { id: owner },
    customId: `cpg:${pending.gateId}:0`, isChatInputCommand: () => false, isButton: () => true, message: { id: "123", flags: { has: () => false } },
    deferUpdate: async () => {}, editReply: async (payload: object) => {
      if ("flags" in payload) throw Object.assign(new Error("legacy"), { code: 50035 });
      edits.push(payload);
    } });
  await f.wait();
  assert.deepEqual(f.errors, []);
  assert.equal(f.store.getGate(pending.gateId)?.status, "approved");
  const content = (edits[0] as { content: string }).content;
  assert.match(content, /^### 已批准 · <@400> 选择「approve」\n.*已完成复核/s);
  assert.deepEqual(edits, [{ content, components: [], allowedMentions: { parse: [], repliedUser: false } }]);
});

test("interaction plans acknowledge immediately, defer without IsComponentsV2, and submit Label fields", async context => {
  const inputs: ControlInteraction[] = [];
  const f = await fixture(context, input => {
    inputs.push(input);
    if (input.kind === "button") return { mode: "modal", modal };
    if (input.kind === "slash") return { mode: "defer_reply", ephemeral: true, run: async () => ({ action: "reply", message: receipt }) };
    return { mode: "defer_update", run: async () => ({ action: "update", message: receipt }) };
  });
  const open = emitInteraction(f.client, "button", `cpg:m:${gateId}`);
  assert.deepEqual(open.map(([name]) => name), ["showModal"]);
  assertValidModal(open[0][1] as RenderedModal);
  const slash = emitInteraction(f.client, "slash", "");
  const select = emitInteraction(f.client, "select", "cpv:works:active:0");
  const submit = emitInteraction(f.client, "submit", `cpg:ms:${gateId}`);
  await f.wait();
  assert.deepEqual(slash[0], ["deferReply", { flags: MessageFlags.Ephemeral }]);
  assert.deepEqual(select[0], ["deferUpdate", undefined]);
  assert.deepEqual(submit[0], ["deferUpdate", undefined]);
  for (const events of [slash, select, submit]) {
    assert.equal(events[1][0], "editReply");
    assertValidV2Message(events[1][1] as RenderedV2Message);
    assert.equal(events.length, 2);
  }
  assert.ok(inputs[2].kind === "select" && inputs[2].values[0] === "active");
  assert.ok(inputs[3].kind === "submit" && inputs[3].values[0] === "0" && inputs[3].note === "已检查" && inputs[3].messageId === "555");
  assert.deepEqual(f.errors, []);
});

for (const [kind, customId] of [["button", "cpw:close:w_1:1"], ["select", "cpv:works:active:0"], ["submit", `cpg:ms:${gateId}`]] as const) {
  test(`${kind} rechecks authorization and tenant after a defer before running the operation`, async context => {
    let planned = 0, executed = 0;
    const f = await fixture(context, () => {
      planned++;
      return { mode: "defer_update", run: async () => { executed++; return { action: "update", message: receipt }; } };
    });
    const denied = emitInteraction(f.client, kind, customId, undefined, operator);
    await f.wait();
    assert.equal(planned, 0);
    assert.equal(denied[0][0], "reply");
    const stale = emitInteraction(f.client, kind, customId, async () => { f.rebind(); assert.ok((await f.policy.reload()).ok); });
    await f.wait();
    assert.equal(planned, 1);
    assert.equal(executed, 0);
    assert.deepEqual(stale.map(([name]) => name), ["deferUpdate", "followUp"]);
    assert.match(JSON.stringify(stale), /操作权限已变更/);
    assert.doesNotMatch(JSON.stringify(stale), /self-deploy/);
    assert.deepEqual(f.errors, []);
  });
}

test("a text result cannot overwrite a V2 source message", async context => {
  const f = await fixture(context, () => ({ mode: "defer_update", run: async () => ({ action: "update", message: { kind: "text", content: "已处理" } }) }));
  const events = emitInteraction(f.client, "button", "cpw:close:w_1:1");
  await f.wait();
  assert.deepEqual(events.map(([name]) => name), ["deferUpdate", "followUp"]);
  assert.equal((events[1][1] as { flags: number }).flags, MessageFlags.Ephemeral);
  assert.deepEqual(f.errors, []);
});

test("immediate modal and deferred results both recheck permission at delivery time", async context => {
  let revoke: () => void;
  const f = await fixture(context, input => {
    if (input.kind === "button") { revoke(); return { mode: "modal", modal }; }
    return { mode: "defer_update", run: async () => { revoke(); return { action: "update", message: receipt }; } };
  });
  const allowed = f.policy.isAuthorizedForBinding.bind(f.policy);
  revoke = () => { f.policy.isAuthorizedForBinding = () => false; };
  const denied = emitInteraction(f.client, "button", `cpg:m:${gateId}`);
  await f.wait();
  assert.deepEqual(denied.map(([name]) => name), ["reply"]);
  f.policy.isAuthorizedForBinding = allowed;
  const stale = emitInteraction(f.client, "submit", `cpg:ms:${gateId}`);
  await f.wait();
  assert.deepEqual(stale.map(([name]) => name), ["deferUpdate", "followUp"]);
  assert.doesNotMatch(JSON.stringify(stale), /self-deploy/);
  assert.deepEqual(f.errors, []);
});

test("private results from a public defer are delivered only by ephemeral follow-up", async context => {
  const f = await fixture(context, () => ({ mode: "defer_reply", ephemeral: false,
    run: async () => ({ action: "reply", message: receipt, ephemeral: true }) }));
  const events = emitInteraction(f.client, "slash", "");
  await f.wait();
  assert.deepEqual(events.map(([name]) => name), ["deferReply", "editReply", "followUp"]);
  assert.doesNotMatch(JSON.stringify(events[1]), /self-deploy/);
  assert.equal((events[2][1] as RenderedV2Message).flags, MessageFlags.Ephemeral | MessageFlags.IsComponentsV2);
  assert.deepEqual(f.errors, []);
});

test("Discord follows text and slash reloads and keeps the last valid binding after failure", async context => {
  const f = await fixture(context);
  f.setMode("mention_only");
  f.message("pre-reload chat");
  await f.wait();
  f.message("/reload");
  await f.wait();
  assert.match(f.answers.at(-1)!, /已重载配置/);
  const valid = f.policy.current();
  f.message("silenced chat");
  f.message(`lead <@${botId}>`, { mention: true });
  f.message(`<@${botId}>  explicit chat `);
  f.message("!status");
  await f.wait();
  assert.deepEqual(f.calls, ["pre-reload chat", `lead <@${botId}>`, "explicit chat"]);
  assert.equal(f.answers.filter(text => text.startsWith("控制面：")).length, 1);

  f.invalidate();
  f.interaction(repoChannel, "reload");
  await f.wait();
  assert.match(f.answers.at(-1)!, /沿用上一次有效配置.*primary/);
  assert.equal(f.policy.current(), valid);
  f.message("still silenced");
  await f.wait();
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.errors, []);
});

test("workflow creation and binding order required options before optional fields", () => {
  for (const command of slashCommands.filter(c => ["workflow", "channel", "repo"].includes(c.name))) {
    for (const sub of command.options as {name: string; options: { name: string; required?: boolean; autocomplete?: boolean }[]}[]) {
      const required = sub.options.filter(o => o.required);
      assert.deepEqual(sub.options.slice(0, required.length), required);
      if (sub.name === "create") assert.deepEqual(required.map(o => o.name), ["repo"]);
      if (sub.name === "bind-repo") assert.deepEqual(required.map(o => o.name), ["channel", "repo"]);
      if (["toggle", "remove"].includes(sub.name)) assert.equal(sub.options.find(o => o.name === "id")?.autocomplete, true);
      if (["show", "edit"].includes(sub.name)) assert.equal(required.length, 0);
      assert.ok(!sub.options.some(o => o.name === "path"));
    }
  }
});

test("native configuration options preserve Discord channels, zero, false and modal text", async context => {
  const registered = Object.fromEntries(slashCommands.map(command => [command.name, command.options])) as Record<string, { name: string; type: number; options: Record<string, unknown>[] }[]>;
  for (const [name, subs] of [["channel", ["list", "bind-repo", "bind-ops", "update", "unbind"]], ["repo", ["list", "toggle", "remove"]], ["workflow", ["show", "create", "edit", "delete"]]] as const) {
    assert.deepEqual(registered[name].map(s => s.name), subs);
    assert.ok(registered[name].every(s => s.type === 1));
    for (const option of registered[name].flatMap(s => s.options)) {
      if (option.type === 7) assert.deepEqual(option.channel_types, [0]);
      if (option.name === "cutoff_hour") assert.deepEqual([option.type, option.min_value, option.max_value], [4, 0, 23]);
      if (["repo", "operator_group", "approver_group", "github_app"].includes(String(option.name))) assert.equal(option.autocomplete, true);
    }
  }
  const inputs: ControlInteraction[] = [];
  const f = await fixture(context, input => {
    inputs.push(input);
    return { mode: "defer_reply", ephemeral: true, run: async () => ({ action: "reply", message: receipt }) };
  });
  const calls: unknown[] = [];
  const event = { inGuild: () => true, guildId, channelId: repoChannel, user: { id: owner }, commandName: "channel",
    isChatInputCommand: () => true, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    options: { data: [{ type: 1, name: "update", options: [{ type: 7, name: "channel", value: unboundChannel, channel: { type: 0 } },
      { type: 4, name: "cutoff_hour", value: 0 }, { type: 5, name: "cross_repo_read", value: false }] }] },
    deferReply: async (p: unknown) => calls.push(p), editReply: async () => {}, reply: async () => calls.push("denied") };
  const submit = { ...event, isChatInputCommand: () => false, isModalSubmit: () => true, customId: "cfg:submit:0123456789ab",
    fields: { getTextInputValue: (name: string) => name } };
  for (const interaction of [event, submit, { ...submit, customId: "cfg:basic_submit:0123456789ab" }]) {
    f.client.emit(Events.InteractionCreate, interaction);
    f.client.emit(Events.InteractionCreate, { ...interaction, channelId: unboundChannel });
  }
  await f.wait();
  assert.deepEqual(f.errors, []);
  assert.deepEqual(calls, Array(3).fill({ flags: MessageFlags.Ephemeral }));
  assert.equal(inputs.length, 3);
  assert.equal(inputs[2].kind, "basic_submit");
  assert.deepEqual(inputs[2].fields, { baseBranch: "base_branch", approverGroup: "approver_group", githubApp: "github_app", stageReconcileSeconds: "stage_reconcile_seconds" });
  assert.ok(inputs[0].kind === "slash_subcommand" && inputs[0].subcommand === "update");
  assert.deepEqual({ ...inputs[0].options }, { channel: unboundChannel, cutoff_hour: 0, cross_repo_read: false });
  assert.equal(inputs[1].kind, "config_submit");
  assert.deepEqual(inputs[1].fields, { defaultRoute: "default_route", issue: "issue_routing", pullRequest: "pr_routing", stageField: "stage_field" });
});

test("autocomplete filters sensitive registry ids before the limit and silently ignores unauthorized or unbound inputs", async context => {
  const f = await fixture(context, undefined, { async slash() {}, async button() {} });
  const ids = ["synthetic-credential", "ghp_syntheticFake", ...Array.from({ length: 30 }, (_, i) => "widget-" + i)];
  writeFileSync(f.policy.current().registryPath, JSON.stringify({ repos: Object.fromEntries(ids.map(id => [id, { path: "/missing/" + id }])) }));
  const responses: { name: string; value: string }[][] = [];
  const input = { inGuild: () => true, guildId, channelId: opsChannel, user: { id: operator }, commandName: "repo", isAutocomplete: () => true,
    options: { getSubcommand: () => "toggle", getFocused: () => ({ name: "id", value: "" }) }, respond: async (choices: typeof responses[number]) => responses.push(choices) };
  for (const event of [input, { ...input, channelId: unboundChannel }, { ...input, user: { id: owner } }]) f.client.emit(Events.InteractionCreate, event);
  await f.wait();
  assert.deepEqual(f.errors, []);
  assert.equal(responses.length, 1);
  assert.deepEqual(responses[0], ids.slice(2, 27).map(value => ({ name: value, value })));
});
