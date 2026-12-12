import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Events } from "discord.js";
import { ControlPlane, type ControlPlaneDeps } from "./control_plane.ts";
import { ControlStore } from "./control_store.ts";
import { listenDiscord } from "./discord_port.ts";
import { PolicyProvider, type ChannelTriggerMode } from "./policy_provider.ts";

const guildId = "100";
const botId = "200";
const repoChannel = "300";
const opsChannel = "301";
const unboundChannel = "302";
const owner = "400";
const operator = "401";

async function fixture(context: TestContext) {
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
  write(instancePath, {
    version: 1, globalConfig: globalPath, workflowConfigs: [workflowPath], trustedRoots: [dir],
    githubApps: { execution: { ghProfile: "local-agent" }, review: { ghProfile: "grok-bot" } },
    approverGroups: {
      owners: { discordUserIds: [owner], githubUserIds: [owner] },
      operators: { discordUserIds: [operator], githubUserIds: [operator] },
    },
    discord: { guildId, channelIds: { project: repoChannel, ops: opsChannel, unbound: unboundChannel },
      opsChannels: { ops: { operatorGroup: "operators" } }, secretRef: "env:FAKE_DISCORD" },
    relay: { baseUrl: "https://relay.example.test/", consumerId: "synthetic", secretRef: "env:FAKE_RELAY" },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "fake", secretRef: "env:FAKE_MAGPIE" }, web: {},
  });
  const store = new ControlStore(dir);
  context.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const policy = await PolicyProvider.create({ instancePath, registryPath: join(dir, "registry.json"), resolveSecret: () => "synthetic-credential" });
  const client = Object.assign(new EventEmitter(), { user: { id: botId } });
  const calls: string[] = [];
  const chats = new Map<string, string[]>();
  const stops: { workId: string; disposition: string }[] = [];
  const answers: string[] = [];
  const errors: unknown[] = [];
  const shutdown = new AbortController();
  let beforeStop: (() => Promise<void>) | undefined;
  const controlPlane = new ControlPlane({ policy, store, shutdown,
    discord: { async send(_channel, text) { answers.push(text); return "message"; } },
    memory: () => ({ turnOf: () => undefined, async askBucket({ channelId, text }) {
      calls.push(text);
      const channelChats = chats.get(channelId) ?? [];
      channelChats.push(text);
      chats.set(channelId, channelChats);
      return "回答";
    }, async syncBucketHandoffs() { return 0; }, async askTriage() { return null; }, async close() {} }),
    executor: { async stop(workId, disposition) {
      stops.push({ workId, disposition });
      await beforeStop?.();
      return { outcome: "committed_terminal", work: store.transitionWork(workId, disposition).work, herdr: "absent", worktree: null };
    } } as ControlPlaneDeps["executor"], hcExec: async () => "{}", health: () => ({}),
  });
  const wait = listenDiscord(client as unknown as Parameters<typeof listenDiscord>[0], {
    guildId, shutdown, policy, controlPlane: {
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
  const interaction = (channelId: string, commandName?: string, option?: { name: string; value: string }, deferred = false) => client.emit(Events.InteractionCreate, {
    inGuild: () => true, guildId, channelId, user: { id: owner }, commandName, deferred, customId: "cpg:test:0", options: { data: option ? [option] : [] },
    isChatInputCommand: () => commandName !== undefined, isButton: () => commandName === undefined,
    reply: async ({ content }: { content: string }) => {
      if (deferred) throw new Error("already deferred");
      answers.push(content);
    },
    editReply: async ({ content }: { content: string }) => {
      assert.ok(deferred);
      answers.push(content);
    },
  });
  const invalidate = () => write(workflowPath, { ...workflow, discordChannels: [{ alias: "project", role: "topic" }] });
  return { policy, store, calls, chats, stops, answers, errors, wait, message, interaction, setMode, invalidate,
    onStop: (callback: typeof beforeStop) => { beforeStop = callback; },
    rebind: () => write(workflowPath, { ...workflow, repository: "owner/rebound", discordChannel: "project" }) };
}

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
  assert.deepEqual(f.calls.slice(3), ["cpg:test:0"]);
  assert.equal(f.answers.filter(text => text.startsWith("控制面：")).length, 1);
  assert.equal(f.answers.filter(text => text === "确认回执").length, 1);
  assert.deepEqual(f.errors, []);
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
