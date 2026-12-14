import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { ControlStore } from "./control_store.ts";
import { ButtonStyle, ComponentType, type APIButtonComponentWithCustomId } from "discord.js";
import { assertValidModal, assertValidV2Message, type InteractionPlan, type InteractionResult, type RenderedV2Message } from "./discord_cards.ts";
import type { ControlInteraction } from "./discord_port.ts";
import type { ControlDiscordPort, ControlPlaneDeps } from "./control_plane.ts";
import { ControlPlane, projectRepoListRows } from "./control_plane.ts";
import { HerdrExecutor, validateReceiptGate, worktreeBranch, type DispatchStepInput } from "./herdr_executor.ts";
import { PolicyProvider, type ChannelBindingPolicy } from "./policy_provider.ts";
import type { AskBucketInput, ConversationPort } from "./conversation_memory.ts";
import type { GitHubEvent } from "./github_templates.ts";
import { discoverRegistryRepos } from "./repo_registry.ts";

const approver = "42";
const outsider = "43";
const repoAActor = { userId: "44", channelId: "900" };
const repoBActor = { userId: "45", channelId: "902" };
const secret = "synthetic-control-plane-secret";
const self = { repository: "owner/discord-bot", repoRoot: "/example/bot", channelId: "900", approverGroup: "ops" };
const repo = { repository: "owner/project", repoRoot: "/example/project", baseBranch: "main", channelId: "900", approverGroup: "ops",
  serviceIdentity: null, routing: null, configRevision: "r1", source: "registry" as const, registryId: "owner/project" };
const repoA = { ...repo, approverGroup: "repo-a", registryId: "repo-a" };
const repoB = { ...repo, repository: "owner/other", channelId: repoBActor.channelId, approverGroup: "repo-b", registryId: "repo-b" };

const reloadAliases = new Map([["900", "main"], ["901", "operations"], ["902", "other"], ["903", "review"]]);

function fixture(context: TestContext, aliases = new Map<string, string>()) {
  const stateDir = mkdtempSync(join(tmpdir(), "control-plane-"));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const store = new ControlStore(stateDir, { knownSecrets: () => [secret], now: () => clock });
  context.after(() => store.close());
  const registryPath = join(stateDir, "repo_registry.json");
  const state = { reloads: 0, approverGroup: "ops", allowCrossRepoRead: false, primaryBound: true, topicRepo: repo.repository as string | null,
    repos: new Map([[repo.repository, repo as (typeof repo | typeof self)]]) };
  const current = () => ({ loadedAt: "2026-01-01T00:00:00.000Z", registryPath, repos: state.repos, excludedAuthors: ["self-bot"],
    workflowDiscoveryMode: "directory", ignoredInstanceWorkflowFiles: [],
    workflows: [], legacyWorkflows: new Map(),
    trustedRoots: [stateDir], discord: { channelIds: new Map([...aliases].map(([id, alias]) => [alias, id])) }, selfDeploy: { repoPath: "/example/bot", operatorGroup: "ops" }, knownSecrets: [secret],
    channels: new Map(["900", "901", "902", "903"].flatMap(id => {
      const binding = resolveChannelBinding(id);
      return binding ? [[id, binding] as const] : [];
    })),
    approverGroups: new Map([["ops", { discordUserIds: [approver], githubUserIds: ["7"] }]]) });
  const groups = new Map([[repoAActor.userId, repoA.approverGroup], [repoBActor.userId, repoB.approverGroup]]);
  const isDiscordApprover = (userId: string, group?: string) => {
    const membership = userId === approver ? state.approverGroup : groups.get(userId);
    return !!membership && (!group || group === membership);
  };
  const resolveChannelBinding = (channelId: string): ChannelBindingPolicy | undefined => {
    const common = { channelId, alias: aliases.get(channelId) ?? channelId, triggerMode: "all_authorized" as const, dailyCutoffHourLocal: 4 };
    if (channelId === "901" || (channelId === "903" && state.topicRepo === null)) return { ...common, kind: "ops", operatorGroup: "ops" };
    if (!["900", "902", "903"].includes(channelId) || (channelId === "900" && !state.primaryBound)) return undefined;
    const repository = channelId === "902" ? repoB.repository : channelId === "903" ? state.topicRepo! : repo.repository;
    return { ...common, kind: "repo", repo: repository, role: channelId === "903" ? "topic" : "primary", allowCrossRepoRead: state.allowCrossRepoRead,
      approverGroup: state.repos.get(repository)?.approverGroup ?? "none" };
  };
  let published: ReturnType<typeof current> | undefined;
  const policy = { current: () => published ?? current(), isDiscordApprover, isGithubApprover: (userId: string) => userId === "7",
    resolveChannelBinding, resolvePrimaryChannelForRepo: (repository: string) => resolveChannelBinding(state.repos.get(repository)?.channelId ?? ""),
    isAuthorizedForBinding: (userId: string, binding?: ChannelBindingPolicy) => !!binding && policy.isAuthorizedInChannel(userId,
      binding.kind === "repo" && binding.isThread ? binding.parentChannelId! : binding.channelId),
    canReadRepoForBinding: (userId: string, binding: ChannelBindingPolicy | undefined, target: string) => !!binding && policy.canReadRepoInChannel(userId,
      binding.kind === "repo" && binding.isThread ? binding.parentChannelId! : binding.channelId, target),
    canWriteRepoForBinding: PolicyProvider.prototype.canWriteRepoForBinding,
    isAuthorizedInChannel: (userId: string, channelId: string) => (userId === approver && !!resolveChannelBinding(channelId))
      || (userId === repoAActor.userId && [repoAActor.channelId, "903"].includes(channelId)) || (userId === repoBActor.userId && channelId === repoBActor.channelId),
    canReadRepoInChannel: (userId: string, channelId: string, target: string) => {
      const binding = resolveChannelBinding(channelId);
      return isDiscordApprover(userId, state.repos.get(target)?.approverGroup) && state.repos.has(target)
        && (binding?.kind === "ops" || (binding?.kind === "repo" && (binding.allowCrossRepoRead || binding.repo === target)));
    },
    canWriteRepoInChannel: (userId: string, channelId: string, target: string) => {
      const binding = resolveChannelBinding(channelId);
      return binding?.kind === "repo" && binding.repo === target && isDiscordApprover(userId, binding.approverGroup);
    },
    reload: async () => {
      state.reloads++;
      published = { ...current(), loadedAt: "2026-01-02T00:00:00.000Z" };
      return { ok: true, reloadedAt: published.loadedAt, policy: published };
    },
    knownSecrets: () => [secret] } as unknown as PolicyProvider;
  const faults = { discord: false, unknownMessage: false, deployAck: false, expireDeployGate: false, workerOutcome: "sent" as "sent" | "failed" | "not_found" | "ignored_terminal", stepPending: false };
  const calls = { executor: [] as string[], edits: [] as { channelId: string; messageId: string; message: RenderedV2Message }[],
    sends: [] as { channelId: string; content: string; options?: unknown; buttons?: APIButtonComponentWithCustomId[]; card?: RenderedV2Message }[], memory: [] as string[],
    asks: [] as AskBucketInput[], steps: [] as DispatchStepInput[], inventory: [] as (readonly string[])[] };
  const executor = {
    async dispatchStep(input: DispatchStepInput) {
      calls.steps.push(input);
      const step = store.createWorkStep({ workId: input.workId, intent: input.intentRedacted, contextPath: "ctx", receiptPath: "receipt" });
      store.transitionWork(input.workId, "running", { piSessionId: "pi_fixture" });
      if (!faults.stepPending) store.markWorkStepSent(input.workId, step.stepSeq);
      return { outcome: faults.stepPending ? "pending" : "sent", workId: input.workId, stepSeq: step.stepSeq, address: "t1" };
    },
    async deliverLiveExternal(workId: string) {
      calls.executor.push(`deliverLiveExternal ${workId}`);
      return { outcome: faults.workerOutcome, workId, address: "t1", launched: false };
    },
    async send(workId: string, text: string) { calls.executor.push(`send ${workId} ${text.split("\n")[0]}`); return { outcome: faults.workerOutcome, workId, address: "t1", launched: false }; },
    async resume(workId: string) { calls.executor.push(`resume ${workId} ${store.getPendingResume(workId)?.text}`);
      store.setPendingResume(workId, null); return { outcome: "sent", workId, address: "t1", launched: false }; },
    async resumeAfterGate(workId: string) {
      calls.executor.push(`resumeAfterGate ${workId}`);
      store.setPendingResume(workId, null);
      return { outcome: "sent", workId, stepSeq: 2, address: "t1" };
    },
    async stop(workId: string, disposition: "done" | "stopped" | "handed_off") {
      calls.executor.push(`stop ${workId} ${disposition}`);
      return { outcome: "committed_terminal", work: store.transitionWork(workId, disposition).work, herdr: "absent", worktree: null };
    },
  } as unknown as HerdrExecutor;
  const discord: ControlDiscordPort = { opsChannelId: "901", async edit(channelId, messageId, message) {
    assert.equal(message.kind, "v2");
    assertValidV2Message(message);
    calls.edits.push({ channelId, messageId, message });
    if (faults.unknownMessage) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
    if (faults.discord) throw new Error("fixture Discord unavailable");
  }, async send(channelId, message, options) {
    if (faults.discord) throw new Error("fixture Discord unavailable");
    if (message.kind === "text") calls.sends.push({ channelId, content: message.content, options });
    else {
      assertValidV2Message(message);
      const buttons = message.components.flatMap(part => part.type === ComponentType.Container ? part.components.flatMap(row =>
        row.type === ComponentType.ActionRow ? row.components.filter((item): item is APIButtonComponentWithCustomId => item.type === ComponentType.Button && "custom_id" in item) : []) : []);
      calls.sends.push({ channelId, content: message.previewText!, options, buttons, card: message });
    }
    return `m${calls.sends.length}`; } };
  let turn: ReturnType<ConversationPort["turnOf"]> = { channelId: "900", requesterId: approver };
  let onAsk: ((input: AskBucketInput) => Promise<string | null>) | undefined;
  const memory: ConversationPort = { turnOf: () => turn,
    async askBucket(input) {
      calls.asks.push(input);
      calls.memory.push(`ask ${input.channelId} ${input.text}`);
      const previous = turn;
      turn = { channelId: input.channelId, requesterId: input.requesterId, bucketId: input.bucketId };
      try { return onAsk ? await onAsk(input) : `回答 ${secret}`; }
      finally { turn = previous; }
    },
    async syncBucketHandoffs() { return 0; },
    async askTriage(channelId, _requestId, text) { calls.memory.push(`triage ${channelId} ${text}`); return `分流 ${secret}`; },
    async close() {} };
  let deployPosted = false;
  const deploy: ControlPlaneDeps["deploy"] = { async postMerge(pr, journal) {
    const offer = { gateId: "g", targetSha: pr.headSha, channelId: "900", nonce: "fake-deploy-nonce" };
    if (deployPosted) {
      journal({ ...offer, sent: true, messageId: "deploy-fixture-msg" });
      return { offered: false, reason: "already_offered" };
    }
    journal({ ...offer, sent: false });
    calls.executor.push(`deploy ${pr.number} ${pr.headSha}`);
    deployPosted = true;
    if (faults.deployAck) throw new Error("fixture crash after Discord ack");
    if (faults.expireDeployGate) {
      clock += 5 * 60_000;
      store.listOpenGates();
    }
    journal({ ...offer, sent: true, messageId: "deploy-fixture-msg" });
    return { offered: true, id: "1", gateId: "g", targetSha: pr.headSha }; } };
  const health = { ok: true, ready: true, token: secret, pid: 432, runtimeVersion: 3, frictionsCount: 7, release: { mode: "dist", sha: "b".repeat(40) } };
  const plane = new ControlPlane({ store, policy, executor, discord, memory: () => memory, deploy,
    hcExec: async args => { calls.inventory.push(args); return '{"terminals":[{"address":"t1","state":"live","name":"bot-x"}]}'; },
    health: () => health, now: () => clock, shutdown: new AbortController() });
  const tools = plane.tools();
  const runTool = async (name: string, args: object, actor?: { channelId: string; userId: string }, activePlane = plane) => {
    const previous = turn;
    if (actor) turn = { channelId: actor.channelId, requesterId: actor.userId };
    try {
      const tool = (activePlane === plane ? tools : activePlane.tools()).find(entry => entry.name === name)!;
      const response = await tool.execute(args as never, { conversationId: "conversation-1" } as never, undefined as never) as { output: { text: string }[] };
      return response.output[0]!.text;
    } finally { if (actor) turn = previous; }
  };
  return { plane, store, calls, registryPath, state, faults, tools, runTool, health, policy,
    onAsk: (handler: typeof onAsk) => { onAsk = handler; }, setClock: (time: number) => { clock = time; },
    reloads: () => state.reloads, advanceClock: () => { clock += 1_000; } };
}

const actor = { channelId: "900", userId: approver };
const outsiderActor = { channelId: "900", userId: outsider };
const slash = (name: string, args = "", by = actor): ControlInteraction => ({ ...by, kind: "slash", name, args, stillCurrent: () => true });
const click = (customId: string, by = actor, messageId = "m1") => ({ ...by, kind: "button" as const, customId, messageId, stillCurrent: () => true });
const select = (customId: string, value: string): ControlInteraction => ({ ...click(customId), kind: "select", values: [value] });
async function execute(plan: InteractionPlan | undefined, mode: "defer_reply" | "defer_update", ephemeral = true) {
  assert.ok(plan && plan.mode !== "modal");
  assert.equal(plan.mode, mode);
  if (plan.mode === "defer_reply") assert.equal(plan.ephemeral, ephemeral);
  const result = await plan.run();
  assert.notEqual(result.action, "noop");
  if (result.action !== "noop" && result.message.kind === "v2") {
    assertValidV2Message(result.message);
    assert.ok(!JSON.stringify(result.message.components).includes(secret));
    for (const file of result.message.files ?? []) assert.ok(!file.data.toString().includes(secret));
  }
  return result;
}
function cardResult(result: InteractionResult, action: "reply" | "update" = "reply") {
  assert.ok(result.action === action && result.message.kind === "v2", JSON.stringify(result));
  return result.message;
}
function privateNotice(result: InteractionResult, text: RegExp) {
  assert.ok(result.action === "reply" && result.ephemeral && result.message.kind === "text");
  assert.match(result.message.content, text);
}
function controls(message: RenderedV2Message) {
  const container = message.components[0];
  assert.equal(container.type, ComponentType.Container);
  return { color: container.accent_color, buttons: container.components.flatMap(row => row.type === ComponentType.ActionRow
    ? row.components.filter((item): item is APIButtonComponentWithCustomId => item.type === ComponentType.Button && "custom_id" in item) : []) };
}
const message = (text: string, userId = approver) => ({ channelId: "900", userId, messageId: "m1", text, bot: false });

test("operator commands are deterministic redacted tables, and every command needs an approver", async context => {
  const f = fixture(context, reloadAliases);
  for (const name of ["status", "works", "gates", "frictions", "reload", "repos", "buckets", "close", "start", "send", "stop", "gate", "deploy", "bogus"]) {
    assert.equal(await f.plane.command(name, "", outsiderActor), "该账号无权执行控制面命令。", name);
  }
  assert.equal(f.reloads(), 0, "an unauthorized /reload never touches the policy");
  f.store.createWork({ workId: "w_abc123", repo: repo.repository, channelId: "900", objective: `Fix login ${secret}`, requesterId: approver });
  assert.equal(await f.plane.command("status", "", actor), "控制面：运行正常 · 仓库 1 个\n活跃租约 1 · 待确认事项 0 · 待核查操作 0 · 累计摩擦 7 条");
  assert.equal(await f.plane.command("works", "", actor), "• `w_abc123` [owner/project] 运行中 · Fix login [REDACTED]");
  assert.equal(await f.plane.command("gates", "", actor), "没有待确认事项。");
  assert.equal(await f.plane.command("frictions", "", actor), "没有记录到摩擦。");
  assert.equal(await f.plane.command("reload", "", actor),
    "已重载配置（2026-01-02T00:00:00.000Z）：仓库 1 个，工作流 0 个。\n目录自动发现\n已绑定频道：primary main、topic review");
  assert.equal(f.reloads(), 1);
  assert.equal(await f.plane.command("deploy", "", actor), "请使用 `/deploy` 斜杠命令预检并确认部署。");
  assert.match(await f.plane.command("bogus", "", actor), /^未知命令。可用：`\/status`/);
  await f.plane.command("stop", "w_abc123 handoff", actor);
  assert.equal(await f.plane.command("stop", "", actor), "当前频道没有未结租约。");
  assert.deepEqual(f.calls.executor, ["stop w_abc123 handed_off"]);
});

test("operations-channel commands can read a repository but cannot change its work or gate", async context => {
  const f = fixture(context);
  const ops = { ...actor, channelId: "901" };
  const work = f.store.createWork({ workId: "w_ops_boundary", repo: repo.repository, channelId: actor.channelId, objective: "Scoped work" });
  const gate = f.store.openGate({ workId: work.workId, channelId: actor.channelId, kind: "approval", title: "Scoped gate", payload: "fixture" });
  assert.match(await f.plane.command("works", "", ops), /Scoped work/);
  assert.match(await f.plane.command("gates", "", ops), /Scoped gate/);
  assert.match(await f.plane.command("start", "new work", ops), /请直接在绑定目标仓库的频道/);
  assert.match(await f.plane.command("send", `${work.workId} update`, ops), /请直接在绑定目标仓库的频道/);
  assert.match(await f.plane.command("close", "", ops), /无权操作/);
  assert.match(await f.plane.command("stop", work.workId, ops), /无权操作/);
  assert.match(await f.plane.command("gate", `${gate.gateId} approve`, ops), /无权决定/);
  assert.equal(f.store.getGate(gate.gateId)?.status, "open");
  assert.deepEqual(f.calls.executor, []);
});

test("the dashboard shows global counts but its private shortcuts and detail views recheck repository visibility", async context => {
  const f = fixture(context);
  f.state.repos.set(repoB.repository, repoB);
  for (const status of ["running", "blocked", "idle_warm", "hibernated"] as const) {
    const hidden = status !== "running";
    const target = hidden ? repoB : repo;
    const work = f.store.createWork({ workId: `w_${status}`, repo: target.repository, channelId: target.channelId,
      objective: hidden ? "private work" : `visible work ${secret}` });
    f.store.transitionWork(work.workId, status);
    f.store.openGate({ ...work, title: hidden ? "private gate" : "visible gate", kind: "approval", payload: "fixture" });
    f.store.recordFriction({ workId: work.workId, kind: "manual_correction", summary: hidden ? "private friction" : "visible friction" });
    if (hidden) {
      f.store.recordEffect({ workId: work.workId, effectId: status, kind: "fixture" });
      f.store.markEffectUnknown(status);
    }
  }
  const dashboard = cardResult(await execute(f.plane.planInteraction(slash("status")), "defer_reply", false));
  assert.equal(controls(dashboard).color, 0x22C55E);
  assert.match(dashboard.previewText!, /`dist` `bbbbbbb` · PID 432 · 运行时 v3/);
  assert.match(dashboard.previewText!, /运行中\*\* 1 .*阻塞工作\*\* 1.*热待命\*\* 1 .*已休眠\*\* 1/s);
  assert.match(dashboard.previewText!, /待确认事项\*\* 4 .*待核查操作\*\* 3 .*累计摩擦\*\* 7 条.*2 个仓库 · 策略加载 <t:1767225600:R>/s);
  assert.match(dashboard.previewText!, /4 项待确认事项、1 项阻塞工作、3 项待核查操作/);
  assert.doesNotMatch(dashboard.previewText!, /无需操作/);
  assert.doesNotMatch(dashboard.previewText!, /private|visible|token|\{"/);
  f.health.ready = false;
  const refresh = cardResult(await execute(f.plane.planInteraction(click("cpv:status:current:0")), "defer_update"), "update");
  assert.equal(controls(refresh).color, 0xEF4444);
  assert.match(refresh.previewText!, /Discord 未就绪/);
  for (const button of controls(dashboard).buttons) {
    const result = cardResult(await execute(f.plane.planInteraction({ ...click(button.custom_id), sourceEphemeral: false }), "defer_reply"));
    assert.match(result.previewText!, /共 1 条.*visible/s);
    assert.doesNotMatch(result.previewText!, /private|owner\/other/);
  }
  assert.deepEqual(f.calls.executor, []);
  assert.deepEqual(f.calls.inventory, []);
});

test("works, gates and frictions paginate after visibility filtering, with read-only private details", async context => {
  const f = fixture(context);
  f.state.repos.set(repoB.repository, repoB);
  let gateId = "";
  for (let i = 0; i < 42; i++) {
    const target = i < 9 ? repo : repoB;
    const label = i < 9 ? `visible${i}` : `private${i}`;
    f.advanceClock();
    const work = f.store.createWork({ workId: `w_${i}`, repo: target.repository, channelId: target.channelId, objective: `${label} ${secret}` });
    const gate = f.store.openGate({ ...work, kind: "approval", title: label, payload: `evidence ${secret}`, options: ["approve", "reject"] });
    if (!i) gateId = gate.gateId;
    f.store.recordFriction({ workId: work.workId, kind: "manual_correction", summary: label });
  }
  for (const [name, scope] of [["works", "active"], ["gates", "open"], ["frictions", "recent"]]) {
    const first = cardResult(await execute(f.plane.planInteraction(slash(name)), "defer_reply"));
    assert.match(first.previewText!, /共 9 条.*第 1 \/ 2 页/s);
    assert.equal(first.previewText!.match(/visible/g)?.length, 8);
    assert.doesNotMatch(first.previewText!, /private/);
    const [previous, next] = controls(first).buttons;
    assert.ok(previous.disabled && !next.disabled);
    assert.equal(next.custom_id, `cpv:${name}:${scope}:1`);
    const second = cardResult(await execute(f.plane.planInteraction(click(next.custom_id)), "defer_update"), "update");
    assert.match(second.previewText!, /共 9 条.*第 2 \/ 2 页/s);
    assert.equal(second.previewText!.match(/visible/g)?.length, 1);
    assert.ok(controls(second).buttons.at(-1)?.disabled);
  }
  f.store.transitionWork("w_0", "stopped");
  const all = cardResult(await execute(f.plane.planInteraction(select("cpv:works:filter:0", "all")), "defer_update"), "update");
  assert.match(all.previewText!, /共 9 条/);
  const active = cardResult(await execute(f.plane.planInteraction(slash("works", "active")), "defer_reply"));
  assert.match(active.previewText!, /共 8 条/);
  const work = click("cpv:item:works:w_0");
  const gate = click(`cpv:item:gates:${gateId}`);
  assert.match(cardResult(await execute(f.plane.planInteraction(work), "defer_reply")).previewText!, /已停止.*visible0 \[REDACTED\]/s);
  const preview = cardResult(await execute(f.plane.planInteraction(gate), "defer_reply"));
  assert.match(preview.previewText!, /等待确认.*请回到原确认卡点击按钮裁决.*裁决前工作暂停。.*待裁决问题.*evidence \[REDACTED\].*任务目标.*visible0.*方案对比.*1\. 批准 · approve\n2\. 拒绝 · reject/s);
  assert.ok(preview.previewText!.includes(`/gate ${gateId} <序号> [说明]`));
  assert.deepEqual(controls(preview).buttons.map(b => b.label), ["查看完整背景"]);
  const pending = [work, gate].map(input => f.plane.planInteraction(input));
  f.state.repos.delete(repo.repository);
  for (const plan of pending) privateNotice(await execute(plan, "defer_reply"), /无权/);
  privateNotice(await execute(f.plane.planInteraction(select("cpv:works:filter:0", "search")), "defer_update"), /失效/);
});

test("private list copy distinguishes decisions, history and blocked work with concrete next actions", async context => {
  const f = fixture(context);
  const work = f.store.createWork({ workId: "w_example", repo: repo.repository, channelId: actor.channelId, objective: "Verify" });
  f.store.transitionWork(work.workId, "blocked");
  const gate = f.store.openGate({ ...work, title: "是否继续", payload: "核实结果", kind: "approval", options: ["approve", "reject"] });
  const active = cardResult(await execute(f.plane.planInteraction(slash("works")), "defer_reply"));
  assert.match(active.previewText!, /工作租约 · 活跃租约（共 1 条）.*`owner\/project` · `w_example`.*等待确认，请运行 `\/gates` 查看并处理。裁决前工作暂停。/s);
  const pending = cardResult(await execute(f.plane.planInteraction(slash("gates")), "defer_reply"));
  assert.match(pending.previewText!, /点击对应的「详情」查看裁决方式。裁决前，相关工作暂停。.*是否继续.*方案 1 · 批准 · approve\n方案 2 · 拒绝 · reject\n核实结果/s);
  assert.doesNotMatch(pending.previewText!, /1=|选项：|g_[a-f0-9]{32}/);
  await f.plane.decideGate(gate.gateId, "2", "已暂停。", actor.userId, actor.channelId);
  const detail = cardResult(await execute(f.plane.planInteraction(click(`cpv:item:gates:${gate.gateId}`)), "defer_reply"));
  assert.match(detail.previewText!, /已拒绝 · <@42> 选择「reject」.*说明「已暂停」/s);
  assert.deepEqual(controls(detail).buttons.map(b => b.label), ["查看完整背景"]);
  const history = cardResult(await execute(f.plane.planInteraction(slash("frictions")), "defer_reply"));
  assert.match(history.previewText!, /确认被拒绝 · `w_example` · <t:1767225600:R>.*是否继续.*原确认卡.*`\/works`/s);
  assert.doesNotMatch(history.previewText!, /gate_rejected|确认被拒绝：/);
});

test("bucket days count actual turns and search page tokens are bounded, expiring and scoped to user, tenant and channel", async context => {
  const f = fixture(context);
  const topic = { ...actor, channelId: "903" };
  for (let day = 1; day <= 10; day++) {
    const { bucket } = f.store.ensureActiveBucket({ channelId: topic.channelId, repo: repo.repository,
      bucketDate: `2026-01-${String(day).padStart(2, "0")}`, closingSummaryBuilder: () => "Daily summary" });
    for (let turn = 1; turn <= 2; turn++) f.store.recordBucketTurn({ ...bucket, discordMessageId: `msg-${day}-${turn}`, actorId: actor.userId,
      prompt: `${turn === 1 ? "widget" : "unrelated"} ${day}` });
  }
  assert.match(await f.plane.command("buckets", "", topic), /2026-01-10 · 进行中 · 2 轮对话.*Daily summary/s);
  const days = cardResult(await execute(f.plane.planInteraction(slash("buckets", "", topic)), "defer_reply"));
  assert.match(days.previewText!, /共 10 条.*2026-01-10 · 进行中 · 2 轮对话.*已结束 · 2 轮对话.*Daily summary/s);
  const older = cardResult(await execute(f.plane.planInteraction(click("cpv:buckets:days:1", topic)), "defer_update"), "update");
  assert.match(older.previewText!, /第 2 \/ 2 页.*2026-01-01/s);
  const turns = cardResult(await execute(f.plane.planInteraction({ ...select("cpv:buckets:filter:0", "turns"), ...topic }), "defer_update"), "update");
  assert.match(turns.previewText!, /共 20 条.*unrelated 10.*widget 10/s);
  const query = async () => cardResult(await execute(f.plane.planInteraction(slash("buckets", "widget", topic)), "defer_reply"));
  const hits = await query();
  assert.match(hits.previewText!, /共 10 条.*widget/s);
  assert.doesNotMatch(hits.previewText!, /unrelated/);
  const id = controls(hits).buttons[1].custom_id;
  assert.match(id, /^cpv:buckets:search:1:[\w-]{16}$/);
  assert.doesNotMatch(id, /widget/);
  assert.match(cardResult(await execute(f.plane.planInteraction(click(id, topic)), "defer_update"), "update").previewText!, /第 2 \/ 2 页/);
  const invalid = async (input: ControlInteraction) => privateNotice(await execute(f.plane.planInteraction(input), "defer_update"), /重新运行 `\/buckets/);
  await invalid(click(id, actor));
  await invalid(click(id, { ...topic, userId: repoAActor.userId }));
  await invalid(click("cpv:buckets:search:1", topic));
  await invalid(click("cpv:buckets:search:1:unknown", topic));
  f.state.topicRepo = null;
  await invalid(click(id, topic));
  f.state.topicRepo = repo.repository;
  for (let i = 0; i < 256; i++) await query();
  await invalid(click(id, topic));
  const fresh = controls(await query()).buttons[1].custom_id;
  f.setClock(Date.parse("2026-01-01T00:15:00Z"));
  await invalid(click(fresh, topic));
});

test("review: slash stage field validation sees the original input before whitespace normalization", async context => {
  const f = fixture(context);
  for (const field of ["Stage\n", "x".repeat(101)]) {
    const plan = f.plane.planInteraction({ ...actor, stillCurrent: () => true, kind: "slash_subcommand", name: "workflow", subcommand: "edit",
      options: { repo: repo.repository, issue_stage_field: field } });
    assert.match(cardResult(await execute(plan, "defer_reply")).previewText!, /issue_stage_field/);
  }
  assert.equal(f.reloads(), 0);
});

test("review: channel list pagination rejects unrecognized scopes", async context => {
  const f = fixture(context);
  const invalid = await execute(f.plane.planInteraction(click("cpv:channels:evil:0")), "defer_update");
  privateNotice(invalid, /此视图已失效/);
  const bindings = await execute(f.plane.planInteraction(click("cpv:channels:bindings:0")), "defer_update");
  assert.match(cardResult(bindings, "update").previewText!, /频道绑定 · 生效配置/);
});

test("native config reads filter cross-group channels, registry and suggestions, and reject ordinary approver writes", async context => {
  const f = fixture(context);
  f.state.repos.set(repoA.repository, repoA);
  f.state.repos.set(repoB.repository, repoB);
  const by = { ...repoAActor, stillCurrent: () => true };
  const get = async (name: "repo" | "channel", subcommand: string, options: Record<string, string> = {}) =>
    cardResult(await execute(f.plane.planInteraction({ ...by, kind: "slash_subcommand", name, subcommand, options }), "defer_reply"));
  for (const list of [await get("channel", "list"), await get("repo", "list", { scope: "workflow" })]) {
    assert.match(list.previewText!, /owner\/project/);
    assert.doesNotMatch(list.previewText!, /owner\/other|repo-b|<#901>/);
  }
  const request = { ...by, kind: "autocomplete", name: "workflow", subcommand: "edit", focusedName: "approver_group", focusedValue: "" } as const;
  assert.deepEqual(f.plane.autocomplete(request), []);
  assert.deepEqual(f.plane.autocomplete({ ...request, ...actor }), [{ name: "ops", value: "ops" }]);
  assert.deepEqual(f.plane.autocomplete({ ...request, ...actor, stillCurrent: () => false }), []);
  const denied = await get("channel", "unbind", { channel: "903" });
  assert.match(denied.previewText!, /仅全局运维组/);
  assert.equal(f.reloads(), 0);
});

async function workflowSlashFixture(context: TestContext, explicit = false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "workflow-slash-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "trusted", "a"), added = join(root, "trusted", "b");
  const workflows = join(root, "workflows");
  const instancePath = join(root, "fixture.json");
  const registryPath = join(root, "registry.json");
  const write = (path: string, data: object) => writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
  for (const dir of [repo, added, join(root, "defaults"), workflows]) mkdirSync(dir, { recursive: true });
  for (const [dir, origin] of [[repo, "git@github.com:o/a.git"], [added, "git@github.com:o/b.git"]] as const) {
    execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
    execFileSync("git", ["-C", dir, "remote", "add", "origin", origin]);
  }
  write(join(root, "defaults", "control-plane.json"), { version: 1, discordPresentation: { mode: "channel", timezone: "UTC" },
    webListener: { host: "127.0.0.1", port: 5600 }, transaction: { maxConcurrentTransactions: 2, leaseSeconds: 60, heartbeatSeconds: 15, dispatchTimeoutSeconds: 120 },
    relayTransport: "sse" });
  const source = join(workflows, "a.json");
  if (explicit) write(source, { version: 2, repository: "o/a", repoRoot: repo, approval: { approverGroup: "team", discord: true, github: true },
    serviceIdentity: { actorId: "robot", githubApp: "exec" }, routing: { defaultRoute: "notice" } });
  write(instancePath, { version: 1, ...(explicit && { workflowConfigs: [source] }), trustedRoots: [join(root, "trusted")],
    githubApps: { exec: { ghProfile: "local-agent" }, review: { ghProfile: "grok-bot" } },
    approverGroups: { ops: { discordUserIds: ["11"], githubUserIds: ["45"] }, team: { discordUserIds: ["11", "22"], githubUserIds: ["42"] } },
    relay: { baseUrl: "https://relay.example.test/", consumerId: "fixture", secretRef: "env:TEST_RELAY" },
    discord: { guildId: "100", secretRef: "env:TEST_DISCORD", channelIds: { ops: "10" }, opsChannels: { ops: { operatorGroup: "ops" } } },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "fake", secretRef: "env:TEST_MAGPIE" }, web: {},
    selfDeploy: { repoPath: repo, operatorGroup: "ops", launchAgentLabel: "fixture.bot", helperLabel: "fixture.helper" } });
  const policy = await PolicyProvider.create({ instancePath, registryPath, builtinConfigDir: join(root, "defaults"),
    resolveSecret: () => "synthetic-workflow-slash-secret" });
  const store = new ControlStore(join(root, "state"));
  context.after(() => store.close());
  const unexpected = (): never => { throw new Error("unexpected external call"); };
  const plane = new ControlPlane({ store, policy, shutdown: new AbortController(), hcExec: unexpected,
    executor: new HerdrExecutor({ store, policy, stateDir: join(root, "state"), hcExec: unexpected }),
    memory: unexpected, discord: { send: unexpected, edit: unexpected }, health: unexpected, githubAppCheck: async () => ({ ok: true }) });
  const op = { userId: "11", channelId: "10", stillCurrent: () => true };
  const slash = async (name: "workflow" | "channel" | "repo", subcommand: string, options: Record<string, string | boolean>, channelId = "10") =>
    cardResult(await execute(plane.planInteraction({ ...op, channelId, kind: "slash_subcommand", name, subcommand, options }), "defer_reply"));
  const button = (card: RenderedV2Message, operation: string) => {
    const id = controls(card).buttons.find(b => b.custom_id.startsWith("cfg:" + operation + ":"))?.custom_id;
    assert.ok(id);
    return plane.planInteraction({ ...op, kind: "button", messageId: "999", customId: id, sourceEphemeral: true });
  };
  const confirm = async (card: RenderedV2Message) => assert.match(cardResult(await execute(button(card, "confirm"), "defer_update"), "update").previewText!, /已应用/);
  writeFileSync(registryPath, JSON.stringify({ repos: { b: { path: added } } }));
  assert.ok((await policy.reload("managed")).ok);
  return { root, registryPath, repo, added, workflows, plane, policy, op, slash, button, confirm };
}

test("registry autocomplete and confirmation preserve distinct raw ids for toggle and remove", async context => {
  const { root, registryPath, added, policy, plane, op, slash, confirm } = await workflowSlashFixture(context);
  const other = join(root, "trusted", "other");
  mkdirSync(other);
  execFileSync("git", ["-C", other, "init", "-q"]);
  execFileSync("git", ["-C", other, "remote", "add", "origin", "git@github.com:o/other.git"]);
  writeFileSync(registryPath, JSON.stringify({ repos: { b: { path: added }, "b ": { path: other } } }));
  assert.ok((await policy.reload("managed")).ok);
  for (const subcommand of ["toggle", "remove"]) {
    const choices = plane.autocomplete({ ...op, kind: "autocomplete", name: "repo", subcommand, focusedName: "id", focusedValue: "b " });
    assert.deepEqual(choices, [{ name: "b ", value: "b " }]);
    const card = await slash("repo", subcommand, { id: choices[0].value, ...(subcommand === "toggle" && { enabled: false }) });
    assert.match(card.previewText!, /o\/other/);
    await confirm(card);
    const { repos } = JSON.parse(readFileSync(registryPath, "utf8"));
    assert.deepEqual(repos.b, { path: added });
    assert.deepEqual(repos["b "], subcommand === "toggle" ? { path: other, bot: false } : undefined);
    assert.equal(policy.current().repos.has("o/b"), true);
    assert.equal(policy.current().repos.has("o/other"), false);
    assert.match((await slash("repo", subcommand, { id: "   ", enabled: false })).previewText!, /命令参数无效/);
  }
});

test("explicit workflow cards and suggestions offer editing but not deletion", async context => {
  const { plane, op, slash } = await workflowSlashFixture(context, true);
  const view = await slash("workflow", "show", { repo: "o/a" });
  assert.deepEqual(controls(view).buttons.map(b => b.label), ["取消", "编辑基础配置", "编辑事件路由"]);
  const ask = (subcommand: string) => plane.autocomplete({ ...op, kind: "autocomplete", name: "workflow", subcommand, focusedName: "repo", focusedValue: "" });
  assert.deepEqual(ask("edit"), [{ name: "o/a", value: "o/a" }]);
  assert.deepEqual(ask("delete"), []);
});

test("bind suggestions exclude invalid local keys and ops workflow requests explain missing repo", async context => {
  const { root, registryPath, added, policy, plane, op, slash } = await workflowSlashFixture(context);
  const repos: Record<string, { path: string }> = { b: { path: added } };
  for (const id of ["bad id", "-test", "local"]) {
    const path = join(root, "trusted", id);
    mkdirSync(path);
    repos[id] = { path };
  }
  writeFileSync(registryPath, JSON.stringify({ repos }));
  assert.ok((await policy.reload("managed")).ok);
  assert.deepEqual(plane.autocomplete({ ...op, kind: "autocomplete", name: "channel", subcommand: "bind-repo", focusedName: "repo", focusedValue: "" })
    .map(item => item.value).sort(), ["local", "o/b"]);
  for (const subcommand of ["show", "edit"]) assert.match((await slash("workflow", subcommand, {})).previewText!, /运维频道请显式指定 repo 参数/);
});

test("review: real policy slash workflow management validates raw ids and keeps channel bindings", async context => {
  const { root, workflows, plane, policy, op, slash, button, confirm } = await workflowSlashFixture(context);
  const oldPath = process.env.PATH;
  writeFileSync(join(root, "git"), '#!/bin/sh\ntouch "${0%/*}/unexpected-git"\nexit 1\n', { mode: 0o700 });
  try {
    process.env.PATH = `${root}:${oldPath}`;
    for (const [name, subcommand, focusedName, expected] of [["workflow", "create", "repo", "o/b"], ["workflow", "show", "repo", "o/b"],
      ["channel", "bind-repo", "repo", "o/b"], ["repo", "toggle", "id", "b"]] as const) {
      assert.deepEqual(plane.autocomplete({ ...op, kind: "autocomplete", name, subcommand, focusedName, focusedValue: "" }), [{ name: expected, value: expected }]);
    }
  } finally { process.env.PATH = oldPath; }
  assert.equal(existsSync(join(root, "unexpected-git")), false);
  const args = { repo: "b", approver_group: "team", github_app: "exec" };
  for (const invalid of ["   ", "b "]) {
    const raw = await slash("workflow", "create", { ...args, repo: invalid });
    assert.match(raw.previewText!, /命令参数无效/);
    assert.doesNotMatch(raw.previewText!, /配置预检|o\/b|o\/a/);
  }
  assert.equal(existsSync(join(workflows, "o__b.json")), false);
  assert.match((await slash("repo", "list", {})).previewText!, /仅注册表/);
  await confirm(await slash("channel", "bind-repo", { repo: "b", channel: "30", approver_group: "team" }));
  const candidates = (userId: string) => plane.autocomplete({ ...op, userId, channelId: "30", kind: "autocomplete", name: "workflow",
    subcommand: "create", focusedName: "repo", focusedValue: "" });
  assert.ok(policy.isAuthorizedInChannel("22", "30"));
  assert.deepEqual(candidates(op.userId), [{ name: "o/b", value: "o/b" }]);
  assert.ok(!JSON.stringify(candidates(op.userId)).includes(root));
  assert.deepEqual(candidates("22"), []);
  assert.match((await slash("repo", "list", { scope: "bound" })).previewText!, /仅频道（无工作流）/);
  assert.match((await slash("workflow", "show", {}, "30")).previewText!, /无工作流/);
  await confirm(await slash("workflow", "create", args));
  assert.match((await slash("repo", "list", { scope: "workflow" })).previewText!, /有工作流/);
  const show = () => slash("workflow", "show", { repo: "b" });
  const view = await show();
  assert.match(view.previewText!, /基础配置.*事件路由.*agent.*notice/s);
  const basic = button(view, "basic");
  assert.ok(basic?.mode === "modal");
  assertValidModal(basic.modal);
  const basicCard = cardResult(await execute(plane.planInteraction({ ...op, kind: "basic_submit", customId: basic.modal.custom_id,
    fields: { baseBranch: "dev", approverGroup: "ops", githubApp: "review", stageReconcileSeconds: "" } }), "defer_reply"));
  await confirm(basicCard);
  assert.equal(policy.current().workflows[0].baseBranch, "dev");
  const routing = button(await show(), "modal");
  assert.ok(routing?.mode === "modal");
  assertValidModal(routing.modal);
  await confirm(cardResult(await execute(plane.planInteraction({ ...op, kind: "config_submit", customId: routing.modal.custom_id,
    fields: { defaultRoute: "agent", stageField: "Stage", issue: "{}", pullRequest: "{}" } }), "defer_reply")));
  assert.equal(policy.current().workflows[0].routing.defaultRoute, "agent");
  await confirm(cardResult(await execute(button(await show(), "delete"), "defer_reply")));
  assert.equal(policy.current().workflows.length, 0);
  assert.equal(policy.resolveRepoForChannel("30")?.repository, "o/b");
});

test("registry and workflow suggestions use only authorized metadata and never return paths", async context => {
  const f = fixture(context);
  f.state.repos.set(repoA.repository, repoA);
  f.state.repos.set(repoB.repository, repoB);
  const active = { ...repoA, registryId: "active-id" };
  f.state.repos.set("owner/active", active);
  const canonical = join(dirname(f.registryPath), "canonical-checkout");
  mkdirSync(canonical, { recursive: true });
  const canonicalRepo = { ...repoA, repository: "owner/canonical", registryId: null, repoRoot: realpathSync.native(canonical) };
  f.state.repos.set("owner/canonical", canonicalRepo);
  const freshPath = join(dirname(f.registryPath), "fresh-checkout");
  mkdirSync(freshPath, { recursive: true });
  execFileSync("git", ["-C", freshPath, "init", "-q"]);
  execFileSync("git", ["-C", freshPath, "remote", "add", "origin", "git@github.com:o/fresh.git"]);
  writeFileSync(f.registryPath, JSON.stringify({ repos: {
    "active-id": { path: join(dirname(f.registryPath), "missing-active") },
    fresh: { path: freshPath },
    disabled: { path: join(dirname(f.registryPath), "missing-disabled"), bot: false },
    canonical: { path: canonical }, "b ": { path: canonical }, "bad id": { path: canonical }, "settings-myrepo": { path: canonical },
  } }));
  const ask = (name: "channel" | "repo", subcommand: string) => f.plane.autocomplete({ ...actor, stillCurrent: () => true, kind: "autocomplete",
    name, subcommand, focusedName: "id", focusedValue: "" });
  const create = f.plane.autocomplete({ ...actor, stillCurrent: () => true, kind: "autocomplete", name: "workflow", subcommand: "create", focusedName: "repo", focusedValue: "" });
  assert.deepEqual(create, []); // Active workflows and un-reloaded entries are excluded.
  assert.ok(!JSON.stringify(create).includes(dirname(f.registryPath)), "autocomplete must never expose paths");
  // toggle and remove list all registry ids.
  for (const subcommand of ["toggle", "remove"]) {
    assert.deepEqual(ask("repo", subcommand).map(v => v.value).sort(), ["active-id", "canonical", "disabled", "fresh", "b ", "bad id", "settings-myrepo"].sort());
  }
  // Non-operators get nothing.
  assert.deepEqual(f.plane.autocomplete({ ...repoAActor, stillCurrent: () => true, kind: "autocomplete", name: "workflow",
    subcommand: "create", focusedName: "repo", focusedValue: "" }), []);
  for (const invalid of ["fresh ", "   "]) {
    const bad = await execute(f.plane.planInteraction({ ...actor, stillCurrent: () => true, kind: "slash_subcommand", name: "workflow",
      subcommand: "create", options: { repo: invalid, approver_group: "ops" } }), "defer_reply");
    assert.ok(bad.action === "reply" && bad.message.kind === "v2");
    assert.match(bad.message.previewText!, /命令参数无效/);
    assert.doesNotMatch(bad.message.previewText!, /配置预检|fresh/);
  }
});

test("review: registry autocomplete stays within Discord's deadline on a large registry", async context => {
  const f = fixture(context);
  const repos = Object.fromEntries(Array.from({ length: 3500 }, (_, index) => [`repo${index}`, { path: join(dirname(f.registryPath), `missing-${index}`) }]));
  writeFileSync(f.registryPath, JSON.stringify({ repos }));
  const ask = (focusedValue: string, subcommand: "toggle" | "remove") => f.plane.autocomplete({ ...actor, stillCurrent: () => true,
    kind: "autocomplete", name: "repo", subcommand, focusedName: "id", focusedValue });
  const start = performance.now();
  const choices = ask("repo3499", "toggle");
  const elapsed = performance.now() - start;
  assert.deepEqual(choices.map(v => v.value), ["repo3499"]);
  assert.ok(elapsed < 3000, `registry autocomplete took ${elapsed}ms`);
  assert.deepEqual(ask("repo3499", "toggle").map(v => v.value), ["repo3499"]);
  assert.deepEqual(ask("repo3499", "remove").map(v => v.value), ["repo3499"]);
});

test("blank and list slash repos share the operator projection and never reload during pagination", async context => {
  const f = fixture(context);
  const repos = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`widget-${index}`, { path: join(dirname(f.registryPath), `missing-${index}`) }]));
  writeFileSync(f.registryPath, JSON.stringify({ repos }));
  const rows = projectRepoListRows(f.policy, actor);
  assert.equal(rows.length, 10);
  assert.equal(rows[0].missing, true);
  assert.ok(!JSON.stringify(rows).includes(dirname(f.registryPath)));
  for (const args of ["", "  ", "list", "list all", "  list\tmore "]) {
    const first = cardResult(await execute(f.plane.planInteraction(slash("repos", args)), "defer_reply"));
    assert.match(first.previewText!, /共 10 条.*第 1 \/ 2 页/s);
    const last = cardResult(await execute(f.plane.planInteraction(click(controls(first).buttons[1].custom_id)), "defer_update"), "update");
    assert.match(last.previewText!, /第 2 \/ 2 页.*`widget-9`.*目录异常.*`\/repos update`.*`\/repos disable`/s);
  }
  assert.equal(f.reloads(), 0);
  for (const sub of ["disable", "enable", "remove", "add", "update", "unknown"]) {
    const result = await execute(f.plane.planInteraction(slash("repos", `${sub} widget-1`)), "defer_reply");
    assert.ok(result.action === "reply" && result.ephemeral && result.message.kind === "text");
    if (sub === "disable") assert.match(result.message.content, /策略已重载/);
  }
});

test("/repos manages the registry through repo_registry.ts and reloads the live policy", async context => {
  const f = fixture(context);
  const checkout = mkdtempSync(join(tmpdir(), "registry-checkout-"));
  context.after(() => rmSync(checkout, { recursive: true, force: true }));
  assert.equal(await f.plane.command("repos", "", actor), "没有可查看的仓库注册表条目。");
  assert.equal(f.reloads(), 0);
  const added = await f.plane.command("repos", `add sample ${checkout}`, actor);
  assert.match(added, /• sample （未识别远程仓库） · 已启用 · 未纳入策略\n策略已重载/);
  assert.equal(readRegistry(f.registryPath)[0]?.botEnabled, true);
  assert.match(await f.plane.command("repos", "disable sample", actor), /• sample .* · 已禁用/);
  assert.equal(readRegistry(f.registryPath)[0]?.botEnabled, false);
  assert.match(await f.plane.command("repos", "remove sample", actor), /策略已重载/);
  assert.deepEqual(readRegistry(f.registryPath), []);
  assert.match(await f.plane.command("repos", "enable missing", actor), /仓库注册表更新失败：registry_repo_unknown/);
  assert.equal(f.reloads(), 3);
});

test("legacy registry removal cannot bypass the workflow or unsettled lease guards", async context => {
  const f = fixture(context);
  const checkout = dirname(f.registryPath);
  const prior = JSON.stringify({ repos: { sample: { path: checkout } } });
  writeFileSync(f.registryPath, prior);
  f.state.repos.set(repo.repository, { ...repo, registryId: "sample", repoRoot: checkout });
  assert.match(await f.plane.command("repos", "remove sample", actor), /工作流/);
  f.state.repos.delete(repo.repository);
  f.store.createChannelLease({ workId: "w_registered", repo: "sample", channelId: "900", objective: "check" });
  assert.match(await f.plane.command("repos", "remove sample", actor), /未结租约/);
  assert.equal(readFileSync(f.registryPath, "utf8"), prior);
  assert.equal(f.reloads(), 0);
});

test("/repos scopes a repository approver's read and rejects every registry mutation", async context => {
  const f = fixture(context);
  f.state.repos.set(repoA.repository, repoA);
  f.state.repos.set(repoB.repository, repoB);
  const root = dirname(f.registryPath);
  const checkout = (id: string, repository?: string) => {
    const path = join(root, id);
    mkdirSync(path);
    if (repository) {
      execFileSync("git", ["init", "-q", path]);
      execFileSync("git", ["-C", path, "remote", "add", "origin", `https://github.com/${repository}.git`]);
    }
    return { path };
  };
  const registry = { repos: {
    "repo-a": checkout("repo-a", repoA.repository),
    "repo-b": checkout("repo-b", repoB.repository),
    disabled: { ...checkout("disabled", repoA.repository), bot: false },
    unrecognized: checkout("unrecognized"),
    skipped: { path: join(root, "missing") },
  } };
  const unchanged = JSON.stringify(registry);
  writeFileSync(f.registryPath, unchanged, { mode: 0o600 });
  assert.deepEqual(projectRepoListRows(f.policy, repoAActor), [{ id: "repo-a", repository: repoA.repository }]);
  const privateList = cardResult(await execute(f.plane.planInteraction(slash("repos", "list extra", repoAActor)), "defer_reply"));
  assert.match(privateList.previewText!, /`repo-a` · `owner\/project`/);
  assert.doesNotMatch(privateList.previewText!, /owner\/other|disabled|skipped/);
  assert.deepEqual(projectRepoListRows(f.policy, { ...actor, channelId: "unbound" }), []);
  assert.equal(projectRepoListRows(f.policy, actor).find(row => row.id === "repo-a")?.inPolicy, true);
  assert.equal(await f.plane.command("repos", "list", repoAActor), "• repo-a owner/project");
  assert.equal(await f.plane.command("repos", "list", repoBActor), "• repo-b owner/other");
  const alternate = checkout("alternate").path;
  for (const args of [`add new-entry ${alternate}`, `update repo-b ${alternate}`, "enable disabled", "disable repo-b", "remove repo-b", "unknown repo-b"]) {
    assert.equal(await f.plane.command("repos", args, repoAActor), "该账号无权修改仓库注册表。");
    assert.equal(readFileSync(f.registryPath, "utf8"), unchanged);
  }
  f.state.repos.delete(repoA.repository);
  assert.equal(await f.plane.command("repos", "list", repoAActor), "没有可查看的仓库注册表条目。");
  assert.equal(f.reloads(), 0);
  const globalList = await f.plane.command("repos", "list", { ...actor, channelId: "901" });
  assert.match(globalList, /repo-b owner\/other/);
  assert.match(globalList, /disabled owner\/project · 已禁用/);
  assert.match(globalList, /unrecognized （未识别远程仓库）/);
  assert.match(globalList, /skipped · 目录不存在或不是目录/);
  writeFileSync(f.registryPath, JSON.stringify({ repos: { ...registry.repos, duplicate: registry.repos["repo-b"] } }));
  assert.equal(await f.plane.command("repos", "list", repoAActor), "暂时无法读取仓库注册表。");
  assert.equal(f.reloads(), 0, "listing registry entries must never reload policy");
});

test("recent work and friction limits apply to visible rows", async context => {
  const f = fixture(context);
  f.state.repos.set(repoA.repository, repoA);
  f.state.repos.set(repoB.repository, repoB);
  f.store.createWork({ workId: "w_visible", repo: repoA.repository, channelId: repoA.channelId, objective: "Visible work" });
  f.store.recordFriction({ kind: "herdr_dead", workId: "w_visible", summary: "Visible friction" });
  f.advanceClock();
  for (let index = 0; index < 35; index++) {
    f.store.createWork({ workId: `w_hidden_${index}`, repo: repoB.repository, channelId: repoB.channelId, objective: "Hidden work" });
  }
  for (let index = 0; index < 25; index++) {
    f.store.recordFriction({ kind: "herdr_dead", repo: repoB.repository, workId: `w_hidden_${index}`, summary: "Hidden friction" });
  }
  assert.equal(await f.plane.command("works", "all", repoAActor), "• `w_visible` [owner/project] 运行中 · Visible work");
  assert.equal(await f.plane.command("frictions", "", repoAActor), "• 2026-01-01 00:00:00 herdr_dead w_visible · Visible friction");
  const output = await f.plane.inspect(repoAActor);
  const view = JSON.parse(output);
  assert.deepEqual(view.works.map((work: { workId: string }) => work.workId), ["w_visible"]);
  assert.deepEqual(view.frictions.map((friction: { summary: string }) => friction.summary), ["Visible friction"]);
  assert.doesNotMatch(output, /owner\/other|w_hidden|Hidden/);
});

function readRegistry(registryPath: string) {
  return discoverRegistryRepos({ registryPath, includeDisabled: true }).repos.map(entry => ({ id: entry.id, botEnabled: entry.botEnabled }));
}

test("a conversation reply is redacted in both directions and non-approvers never reach the model", async context => {
  const f = fixture(context);
  await f.plane.handleMessage(message(`请检查 /Users/fixture/private/outline.md 和 ${secret}`));
  assert.deepEqual(f.calls.memory, ["ask 900 请检查 [LOCAL PATH] 和 [REDACTED]"]);
  assert.deepEqual(f.calls.sends, [{ channelId: "900", content: "回答 [REDACTED]", options: { replyTo: "m1" } }]);
  f.calls.sends.length = 0;
  await f.plane.handleMessage(message("hi", outsider));
  assert.deepEqual(f.calls.sends, [{ channelId: "900", content: "该账号无权使用控制面。", options: { replyTo: "m1" } }]);
  assert.equal(f.calls.memory.length, 1);
  await f.plane.handleMessage({ ...message("hi"), bot: true });
  assert.equal(f.calls.sends.length, 1, "bot messages are ignored");
});

test("the legacy gate loop posts a redacted card, journals it and resumes the worker with the decision", async context => {
  const f = fixture(context);
  const work = f.store.createWork({ workId: "w_gate", repo: repo.repository, channelId: "900", objective: "ship" });
  const gate = f.store.openGate({ workId: work.workId, channelId: "900", kind: "approval", title: `Deploy ${secret}?'`,
    payload: { question: "Ship it?", options: ["Ship now", "Hold", `key=${secret}`] } });
  await f.plane.presentGate({ gate, work });
  const card = f.calls.sends[0]!;
  assert.equal(f.store.getGate(gate.gateId)!.messageId, "m1");
  assert.match(card.content, /^### 等待确认 · Deploy \[REDACTED\]\?'\n请点击下方按钮选择方案，裁决前工作暂停。\n-# owner\/project.*方案对比.*1\. 拒绝 · Ship now\n2\. 拒绝 · Hold\n3\. 拒绝 · key=\[REDACTED\]\n/s);
  assert.match(card.content, /\{"question":"Ship it\?","options":\["Ship now","Hold","key=\[REDACTED\]"\]\}.*任务目标.*ship.*-# 工作 `w_gate` · 确认编号 `g_[a-f0-9]{32}` · 校验 `[a-f0-9]{16}`\n-# 也可回复 `\/gate g_[a-f0-9]{32} <序号> \[说明\]`。$/s);
  const options = card.options as { nonce: string };
  assert.deepEqual(card.buttons?.map(button => [button.label, button.custom_id]), [["拒绝 · Ship now", `cpg:d:${gate.gateId}:0`], ["拒绝 · Hold", `cpg:d:${gate.gateId}:1`], ["拒绝 · key=[REDACTED]", `cpg:d:${gate.gateId}:2`], ["附说明裁决…", `cpg:m:${gate.gateId}`], ["查看完整背景", `cpr:gate:${gate.gateId}:1`], ["展开到子区", `cpt:gate:${gate.gateId}`]]);
  assert.match(options.nonce, /^[a-f0-9]{24}$/);
  const [opened] = f.store.listHandoffEventsAfter("900");
  assert.equal(opened?.kind, "gate_opened");
  assert.match(opened!.payloadRedacted, /Deploy \[REDACTED\]/);
  assert.deepEqual(f.calls.memory, []);
  assert.equal(await f.plane.onButton({ customId: `cpg:${gate.gateId}:1`, userId: outsider, channelId: "900" }), "该账号无权决定该确认。");
  assert.equal(await f.plane.onButton({ customId: "hg:abcdef:confirm", userId: approver, channelId: "900" }), undefined, "foreign buttons pass through");
  assert.equal(await f.plane.onButton({ customId: "cpg:not-a-gate:0", userId: approver, channelId: "900" }), undefined, "malformed gate buttons pass through");
  assert.equal(await f.plane.onButton({ customId: `cpg:g_${"0".repeat(32)}:0`, userId: approver, channelId: "900" }), "确认不存在。");
  assert.equal(await f.plane.command("gate", `${gate.gateId} 9`, actor), "选项无效。可用：1=Ship now / 2=Hold / 3=key=[REDACTED]");
  assert.equal(await f.plane.command("gate", `${gate.gateId} 2 hold ${secret} please`, actor), `确认 \`${gate.gateId}\` 已拒绝：Hold（hold [REDACTED] please）`);
  assert.equal(f.calls.edits[0].messageId, "m1");
  assert.match(f.calls.edits[0].message.previewText!, /已拒绝 · <@42> 选择「Hold」.*说明「hold \[REDACTED\] please」/s);
  // The worker's objective keeps the verbatim title; the decision note is redacted before it leaves.
  assert.equal(f.calls.executor[0], `resume w_gate 确认 ${gate.gateId}「Deploy [REDACTED]?'」已被拒绝。决定：Hold。说明：hold [REDACTED] please。`);
  assert.equal(f.store.listFrictions({ kind: "gate_rejected" }).length, 1);
  assert.equal(await f.plane.onButton({ customId: `cpg:${gate.gateId}:1`, userId: approver, channelId: "900" }), `确认 \`${gate.gateId}\` 已拒绝：Hold`);
  assert.equal(f.calls.executor.length, 1, "a repeated click with the same decision is a replay, not a second delivery");
  const second = f.store.openGate({ workId: work.workId, channelId: "900", kind: "approval", title: "Again", payload: "text" });
  assert.equal(await f.plane.onButton({ customId: `cpg:${second.gateId}:0`, userId: approver, channelId: "900" }), `确认 \`${second.gateId}\` 已通过：approve`);
  assert.match(f.calls.executor[1]!, /^resume w_gate 确认 .*「Again」已通过。决定：approve。$/);
});

test("gate interactions share a single decision, including modal replay, conflicts and failed Discord edits", async context => {
  const f = fixture(context);
  const work = f.store.createWork({ workId: "w_modal", repo: repo.repository, channelId: actor.channelId, objective: "Review" });
  const options = [{ label: "继续", decision: "approved" }, { label: "暂停", decision: "rejected" }] as const;
  const gate = f.store.openGate({ ...work, kind: "approval", title: "是否继续", payload: `说明 ${secret}`, options });
  await f.plane.presentGate({ work, gate });
  const [approve, reject, note] = f.calls.sends[0].buttons!;
  assert.deepEqual([approve.style, reject.style, note.style], [ButtonStyle.Success, ButtonStyle.Danger, ButtonStyle.Secondary]);
  const opened = f.plane.planInteraction(click(note.custom_id));
  assert.equal(opened?.mode, "modal");
  assertValidModal(opened.modal);
  const [contextBlock, choice, field] = opened.modal.components;
  assert.ok(contextBlock.type === ComponentType.TextDisplay && contextBlock.content.includes("说明 [REDACTED]"));
  assert.ok(choice.type === ComponentType.Label && choice.component.type === ComponentType.StringSelect);
  assert.equal(choice.component.custom_id, "choice");
  assert.deepEqual(choice.component.options.map(o => o.value), ["0", "1"]);
  assert.ok(field.type === ComponentType.Label && field.component.type === ComponentType.TextInput && field.component.custom_id === "note");
  const submit = { ...click(opened.modal.custom_id), kind: "submit" as const, values: ["1"], note: `等待复核 ${secret}` };
  for (const values of [[], ["-1"], ["01"], ["2"], ["0", "1"]]) {
    privateNotice(await execute(f.plane.planInteraction({ ...submit, values }), "defer_reply"), /无效/);
  }
  privateNotice(await execute(f.plane.planInteraction({ ...submit, userId: outsider }), "defer_reply"), /权限/);
  assert.equal(f.store.getGate(gate.gateId)?.status, "open");
  f.faults.discord = true;
  privateNotice(await execute(f.plane.planInteraction(submit), "defer_reply"), /已拒绝.*等待复核 \[REDACTED\]/);
  const stored = f.store.getGate(gate.gateId)!;
  assert.equal(stored.status, "rejected");
  assert.equal(stored.decisionNote, "等待复核 [REDACTED]");
  assert.equal(f.calls.edits[0].messageId, stored.messageId);
  const edited = f.calls.edits[0].message;
  assert.match(edited.previewText!, /^### 已拒绝 · <@42> 选择「暂停」.*说明「等待复核 \[REDACTED\]」.*校验 `[a-f0-9]{16}` · <t:\d+:R>$/s);
  assert.equal(controls(edited).color, 0xEF4444);
  assert.deepEqual(controls(edited).buttons.map(b => b.disabled), [true, true, true, false, false]);
  f.faults.discord = false;
  privateNotice(await execute(f.plane.planInteraction(click(note.custom_id)), "defer_reply"), /已被处理/);
  assert.equal(f.calls.edits.length, 2, "the obsolete modal button also repairs a failed card edit");
  assert.deepEqual(f.calls.edits[1], f.calls.edits[0]);
  privateNotice(await execute(f.plane.planInteraction(click(approve.custom_id)), "defer_update"), /已被处理/);
  assert.equal(f.calls.edits.length, 3, "a conflicting click repairs a previously failed edit");
  assert.deepEqual(f.calls.edits[2], f.calls.edits[0]);
  f.state.repos.set(repoA.repository, repoA);
  privateNotice(await execute(f.plane.planInteraction(click(reject.custom_id, repoAActor)), "defer_update"), /已被处理/);
  assert.deepEqual(f.calls.edits[3], f.calls.edits[0], "a different authorized approver restores the original decision and actor");
  privateNotice(await execute(f.plane.planInteraction(click(reject.custom_id)), "defer_update"), /无权/);
  assert.equal(f.calls.edits.length, 4, "a revoked approver cannot repair the card");
  f.state.repos.set(repo.repository, repo);
  const replay = cardResult(await execute(f.plane.planInteraction(click(`cpg:${gate.gateId}:1`)), "defer_update"), "update");
  assert.deepEqual(replay, edited);
  assert.deepEqual(f.store.getGate(gate.gateId), stored);
  assert.equal(f.calls.executor.length, 1);
  assert.equal(f.store.listFrictions({ kind: "gate_rejected" }).length, 1);
  assert.equal(f.store.listHandoffEventsAfter(actor.channelId).filter(row => row.kind === "gate_decided").length, 1);
});

test("changing a structured gate invalidates old buttons and already-open modals, even when the ledger hash was updated", async context => {
  const f = fixture(context);
  const work = f.store.createWork({ workId: "w_revision", channelId: "900", repo: repo.repository, objective: "Check" });
  const input = { workId: work.workId, channelId: work.channelId, title: "Ship?", payload: "Deploy?", kind: "approval" };
  const gate = f.store.openGate({ ...input, impact: "staging only" });
  await f.plane.presentGate({ gate, work });
  const [approve, , note] = f.calls.sends[0].buttons!;
  const modal = f.plane.planInteraction(click(note.custom_id));
  assert.equal(modal?.mode, "modal");
  const submit = { ...click(modal.modal.custom_id), kind: "submit" as const, values: ["0"], note: "checked" };
  const deferred = f.plane.planInteraction(submit);
  const changed = f.store.openGate({ ...input, impact: "production" });
  f.store.db.prepare("UPDATE gates SET details_json = ?, payload_hash = ? WHERE gate_id = ?").run(JSON.stringify(changed.details), changed.payloadHash, gate.gateId);
  privateNotice(await execute(deferred, "defer_reply"), /变更|失效/);
  assert.match((await f.plane.onButton({ ...actor, customId: approve.custom_id }))!, /变更|失效/);
  assert.equal(f.store.getGate(gate.gateId)!.status, "open");
  assert.deepEqual(f.calls.executor, []);
  await f.plane.presentGate({ work, gate: f.store.getGate(gate.gateId)! });
  const fresh = f.calls.sends.at(-1)!.buttons![0];
  assert.ok(fresh.custom_id.length <= 100 && fresh.custom_id !== approve.custom_id);
  assert.match((await f.plane.onButton({ ...actor, customId: fresh.custom_id }))!, /已通过/);
  assert.equal(f.store.getGate(gate.gateId)!.status, "approved");
});

test("decision races and late modal submissions respect live gate and channel authorization", async context => {
  const f = fixture(context);
  const topic = { ...actor, channelId: "903" };
  const work = f.store.createWork({ workId: "w_gate_race", repo: repo.repository, channelId: topic.channelId, objective: "Review" });
  const gate = f.store.openGate({ ...work, kind: "approval", title: "Review", payload: "fixture", options: ["approve", "reject"] });
  const open = click(`cpg:m:${gate.gateId}`, topic);
  const choice = click(`cpg:d:${gate.gateId}:0`, topic);
  const submit = { ...click(`cpg:ms:${gate.gateId}`, topic), kind: "submit" as const, values: ["1"], note: "No" };
  assert.equal(f.plane.planInteraction(open)?.mode, "modal");
  privateNotice(await execute(f.plane.planInteraction({ ...open, stillCurrent: () => false }), "defer_reply"), /权限/);
  privateNotice(await execute(f.plane.planInteraction({ ...open, channelId: "900" }), "defer_reply"), /其他频道/);
  f.state.approverGroup = "different";
  privateNotice(await execute(f.plane.planInteraction(open), "defer_reply"), /无权/);
  privateNotice(await execute(f.plane.planInteraction(choice), "defer_update"), /无权/);
  f.state.approverGroup = "ops";
  const pending = f.plane.planInteraction(submit);
  f.state.topicRepo = repoB.repository;
  privateNotice(await execute(pending, "defer_reply"), /变更/);
  privateNotice(await execute(f.plane.planInteraction(submit), "defer_reply"), /无权/);
  f.state.topicRepo = repo.repository;
  assert.equal(f.store.getGate(gate.gateId)?.status, "open");
  const [approved, conflict] = await Promise.all([execute(f.plane.planInteraction(choice), "defer_update"), execute(f.plane.planInteraction(submit), "defer_reply")]);
  const resolved = cardResult(approved, "update");
  assert.equal(controls(resolved).color, 0x22C55E);
  assert.match(resolved.previewText!, /已批准 · <@42> 选择「approve」/);
  assert.deepEqual(controls(resolved).buttons.map(b => b.disabled), [true, true, true, false, false]);
  privateNotice(conflict, /已被处理/);
  assert.equal(f.calls.executor.length, 1);
  assert.equal(f.store.getGate(gate.gateId)?.status, "approved");
  const expired = f.store.openGate({ ...work, kind: "approval", title: "Expired", payload: "", ttlSeconds: 1 });
  f.advanceClock();
  privateNotice(await execute(f.plane.planInteraction(click(`cpg:m:${expired.gateId}`, topic)), "defer_reply"), /过期/);
  const empty = f.store.openGate({ ...work, kind: "approval", title: "Empty", payload: "", options: [] });
  privateNotice(await execute(f.plane.planInteraction(click(`cpg:m:${empty.gateId}`, topic)), "defer_reply"), /没有可选项/);
});

test("legacy work updates post directly and journal the redacted outcome", async context => {
  const f = fixture(context);
  const work = f.store.createWork({ workId: "w_done", repo: repo.repository, channelId: "900", objective: "ship" });
  f.store.transitionWork(work.workId, "done", { summary: `Done. token=${secret}` });
  await f.plane.onWorkUpdate({ workId: work.workId, status: "done", summary: `Done. token=${secret}`, reason: null });
  assert.equal(f.calls.sends[0]!.content, "### [owner/project] 已完成\n工作租约已结束，无需操作。\nDone. token=[REDACTED]\n-# 工作 `w_done`");
  assert.deepEqual(f.calls.memory, []);
  const handoffs = f.store.listHandoffEventsAfter("900");
  assert.equal(handoffs[0]?.kind, "step_completed");
  assert.match(handoffs[0]!.payloadRedacted, /Done. token=\[REDACTED\]/);
  await f.plane.onWorkUpdate({ workId: "w_missing", status: "failed", summary: null, reason: "herdr_dead" });
  assert.equal(f.calls.sends.length, 1, "an unknown work has no channel to post to");
});

test("typed slots run beside coding, cap auxiliary work and close only the requested review", async context => {
  const f = fixture(context);
  const start = async (mode: string) => JSON.parse(await f.runTool("dispatch_work_step", { intent: mode, mode, new_lease: true }));
  const coding = await start("coding");
  const review = await start("review");
  const research = await start("research");
  assert.deepEqual([coding.ok, review.ok, research.ok], [true, true, true]);
  assert.equal(new Set(f.store.listActiveWorks().map(w => w.branchName)).size, 3);
  assert.equal((await start("review")).ok, false);
  assert.equal((await start("coding")).ok, false);
  await f.runTool("close_work_lease", { work_id: review.workId, disposition: "done" });
  assert.equal(f.store.getWork(review.workId)?.status, "done");
  assert.equal(f.store.findUnsettledChannelLease("900")?.workId, coding.workId);
  assert.equal((await start("review")).ok, true);
});

test("digest edits one message by comment ID and filters conversation memory", async context => {
  const f = fixture(context);
  const comment: GitHubEvent = { id: "created", repository: repo.repository, number: 7, commentId: 11,
    type: "IssueCommentEvent", action: "created", url: "https://github.com/owner/project/issues/7", commentBody: "first version" };
  await f.plane.onGitHubEvent(comment);
  await f.plane.onGitHubEvent({ ...comment, id: "edited", action: "edited", commentBody: "second version" });
  await f.plane.onGitHubEvent({ ...comment, id: "another", commentId: 12, commentBody: "another comment" });
  assert.equal(f.calls.sends.length, 1);
  assert.deepEqual(f.calls.edits.map(e => e.messageId), ["m1", "m1"]);
  assert.match(f.calls.edits[1]!.message.previewText!, /最新 2 条动态.*second version/s);
  assert.doesNotMatch(f.calls.edits[1]!.message.previewText!, /first version/);
  assert.deepEqual(f.store.listHandoffEventsAfter("900").map(h => h.kind), ["github_digest"]);
  assert.deepEqual(f.store.db.prepare("SELECT event_id, action FROM discord_deliveries ORDER BY rowid").all().map(r => [r.event_id, r.action]),
    [["created", "send"], ["edited", "edit"], ["another", "edit"]]);
});

test("digest window slides, isolates objects, retries temporary failures and replaces only deleted cards", async context => {
  const f = fixture(context);
  const comment: GitHubEvent = { id: "a", repository: repo.repository, number: 7, commentId: 11,
    type: "IssueCommentEvent", action: "created", url: "https://github.com/owner/project/issues/7", commentBody: "first version" };
  const start = Date.UTC(2026, 0, 1);
  f.setClock(start);
  await f.plane.onGitHubEvent(comment);
  await f.plane.onGitHubEvent({ ...comment, number: 8, id: "b" });
  await f.plane.onGitHubEvent({ ...comment, commentTarget: "pull_request", id: "pr" });
  assert.equal(f.calls.sends.length, 3);
  f.setClock(start + 299_000);
  await f.plane.onGitHubEvent({ ...comment, id: "c", commentId: 12 });
  f.setClock(start + 598_000);
  const field: GitHubEvent = { ...comment, type: "IssuesEvent", action: "field_updated", commentId: undefined, id: "d", changeSummary: "ready" };
  f.faults.discord = true;
  await assert.rejects(f.plane.onGitHubEvent(field), /fixture Discord unavailable/);
  assert.equal(f.store.db.prepare("SELECT 1 FROM discord_deliveries WHERE event_id='d'").get(), undefined);
  assert.equal(f.calls.sends.length, 3);
  f.faults.discord = false;
  f.faults.unknownMessage = true;
  await f.plane.onGitHubEvent(field);
  f.faults.unknownMessage = false;
  assert.equal(f.calls.sends.length, 4);
  assert.match(f.calls.sends.at(-1)!.content, /最新 3 条动态.*ready/s);
  await f.plane.onGitHubEvent({ ...field, id: "e", action: "labeled" });
  assert.deepEqual(f.calls.edits.map(e => e.messageId), ["m1", "m1", "m1", "m4"]);
  assert.deepEqual(f.store.db.prepare("SELECT action,message_id FROM discord_deliveries WHERE event_id IN ('d','e') ORDER BY rowid").all()
    .map(r => [r.action, r.message_id]), [["send", "m4"], ["edit", "m4"]]);
  f.setClock(start + 898_000);
  await f.plane.onGitHubEvent({ ...comment, id: "f" });
  assert.equal(f.calls.sends.length, 5);
  assert.deepEqual(f.store.db.prepare("SELECT status,event_count FROM notification_digests WHERE object_number=7 AND object_kind='issue' ORDER BY window_started_at").all()
    .map(r => [r.status, r.event_count]), [["closed", 4], ["active", 1]]);
  assert.equal(f.store.listHandoffEventsAfter("900").length, 4);
});

test("PR opened, review submitted and merge reach memory immediately inside a shared window", async context => {
  const f = fixture(context);
  const event: GitHubEvent = { id: "open", type: "PullRequestEvent", number: 17, action: "opened", route: "agent",
    repository: repo.repository, url: "https://github.com/owner/project/pull/17" };
  await f.plane.onGitHubEvent(event);
  await f.plane.onGitHubEvent({ ...event, id: "review", type: "PullRequestReviewEvent", action: "submitted", reviewState: "APPROVED" });
  await f.plane.onGitHubEvent({ ...event, id: "merge", action: "closed", merged: true });
  assert.equal(f.calls.sends.length, 1);
  assert.deepEqual(f.calls.edits.map(e => e.messageId), ["m1", "m1"]);
  assert.deepEqual(f.store.listHandoffEventsAfter("900").map(h => JSON.parse(h.payloadRedacted).deliveryId), ["open", "review", "merge"]);
});

test("GitHub events are deduplicated, filtered by author and routed by the string work ID", async context => {
  const f = fixture(context);
  // A numeric-looking work id is matched as a string; Number() would never find it.
  f.store.createWork({ workId: "12345678", repo: repo.repository, channelId: "900", objective: "watch comments" });
  const comment: GitHubEvent = { id: "c1", repository: "owner/project", type: "IssueCommentEvent", action: "created", url: "https://github.com/owner/project/issues/1",
    actor: "external", number: 1, commentBody: `status of 12345678? and of 123456789 (no match) ${secret}` };
  await f.plane.onGitHubEvent(comment);
  await f.plane.onGitHubEvent(comment);
  assert.deepEqual(f.calls.executor, ["deliverLiveExternal 12345678"]);
  assert.equal(f.calls.sends.length, 1, "a redelivered event is dropped");
  assert.match(f.calls.sends[0]!.content, /status of 12345678\? and of 123456789 \(no match\) \[REDACTED\]/);
  assert.match((f.calls.sends[0]!.options as { nonce: string }).nonce, /^[a-f0-9]{24}$/);
  await f.plane.onGitHubEvent({ ...comment, id: "c2", actor: "self-bot" });
  assert.equal(f.calls.sends.length, 1, "excluded authors are not echoed");
  await f.plane.onGitHubEvent({ ...comment, id: "c3", route: "agent", commentBody: "no work named here" });
  assert.equal(f.calls.memory.length, 0);
  f.setClock(Date.UTC(2026, 0, 1, 0, 0, 25));
  await f.plane.flushGitHubDigests();
  assert.equal(f.calls.sends.length, 1);
  assert.equal(f.calls.edits.length, 1);
  assert.match(f.calls.edits[0]!.message.previewText!, /分流 \[REDACTED\]/);
  assert.match(f.calls.memory[0]!, /triage 900 只读分流/);
  assert.equal(f.calls.executor.length, 1, "an agent-routed event that names no work reaches no worker");
  await f.plane.onGitHubEvent({ ...comment, id: "c4", route: "agent" });
  f.setClock(Date.UTC(2026, 0, 1, 0, 0, 50));
  await f.plane.flushGitHubDigests();
  assert.equal(f.calls.executor.length, 2, "an agent-routed event that names a work still reaches that worker");
  assert.equal(f.calls.sends.length, 1);
  assert.equal(f.calls.edits.length, 1);
});

test("a merged PR of the Bot's own repository by an authorized GitHub approver records a gate and offers the deployment card once", async context => {
  const f = fixture(context);
  f.state.repos = new Map([[repo.repository, repo], [self.repository, self]]);
  const merged: GitHubEvent = { id: "pr-merged", repository: self.repository, type: "PullRequestEvent", action: "closed", merged: true, number: 7,
    url: "https://github.com/owner/discord-bot/pull/7", actor: "merger", mergedById: "8", headSha: "a".repeat(40), baseBranch: "main" };
  await f.plane.onGitHubEvent(merged);
  assert.deepEqual(f.calls.executor, [], "a merger outside the approver group triggers no deployment");
  await f.plane.onGitHubEvent({ ...merged, id: "pr-merged-approved", mergedById: "7" });
  assert.deepEqual(f.calls.executor, ["deploy 7 " + "a".repeat(40)]);
  const gate = f.store.listOpenGates()[0]!;
  assert.equal(gate.kind, "self_deploy");
  const listing = cardResult(await execute(f.plane.planInteraction(slash("gates", "", { ...actor, channelId: "901" })), "defer_reply"));
  assert.doesNotMatch(listing.previewText!, /fake-deploy-nonce|deployGateId/);
  assert.match(listing.previewText!, /部署确认卡/);
  assert.equal(gate.messageId, "deploy-fixture-msg");
  assert.match(gate.title, /合入 #7 后部署确认/);
  assert.equal(f.store.getWork(gate.workId)!.status, "handed_off");
  assert.ok(gate.expiresAt, "the offer expires with the deployment confirmation window");
  assert.equal(await f.plane.command("gate", `${gate.gateId} approve`, actor), "部署确认请在部署确认卡上点击按钮处理。");
  await f.plane.onGitHubEvent({ ...merged, id: "redelivered", mergedById: "7" });
  assert.equal(f.calls.executor.length, 1, "a redelivered merge does not offer the deployment twice");
  assert.equal(f.store.listOpenGates().length, 1);
  assert.ok(f.store.listHandoffEventsAfter("900").some(event => event.kind === "gate_opened" && event.workId === gate.workId));
  assert.deepEqual(f.calls.memory, []);
});

test("a missing receipt on the newest step cannot re-enable an older card on hibernation", async context => {
  const f = fixture(context);
  const workId = "w_missing_card";
  f.store.createWork({ workId, repo: repo.repository, channelId: actor.channelId, objective: "start" });
  for (const stepSeq of [1, 2]) {
    const summary = `result ${stepSeq}`;
    f.store.createWorkStep({ workId, intent: "step", contextPath: "context", receiptPath: "receipt" });
    f.store.settleWorkStep({ workId, stepSeq, outcomeStatus: "completed", summary });
    f.store.transitionWork(workId, "idle_warm", { summary });
    f.faults.discord = stepSeq === 2;
    await f.plane.onWorkUpdate({ workId, stepSeq, status: "idle_warm", summary, reason: null });
  }
  f.faults.discord = false;
  f.store.transitionWork(workId, "hibernated");
  await f.plane.onWorkUpdate({ workId, stepSeq: 2, status: "hibernated", silent: true, summary: "result 2", reason: null });
  assert.equal(f.calls.sends.length, 1);
  const old = f.calls.edits.at(-1)!;
  assert.equal(old.messageId, "m1");
  assert.deepEqual(controls(old.message).buttons.map(b => b.disabled), [true, true, false, false]);
  assert.match(old.message.previewText!, /仅供查看.*result 1/s);
  assert.doesNotMatch(old.message.previewText!, /已休眠|result 2/);
});

test("a committed card close repairs stale controls after lost authorization unless the tenant changed", async context => {
  for (const changeTenant of [false, true]) {
    const f = fixture(context);
    const channelId = "903", workId = "w_race";
    f.store.createWork({ workId, channelId, repo: repo.repository, objective: "test" });
    f.store.transitionWork(workId, "idle_warm", { currentStepSeq: 1, consumedStepSeq: 1 });
    f.store.setWorkCardRef(workId, "m1", 1);
    const executor = f.plane["deps"].executor;
    const stop = executor.stop.bind(executor);
    executor.stop = async (...args) => {
      const committed = await stop(...args);
      if (changeTenant) f.state.topicRepo = repoB.repository;
      else f.state.approverGroup = "other";
      return committed;
    };
    privateNotice(await execute(f.plane.planInteraction(click("cpw:close:w_race:1", { ...actor, channelId })), "defer_update"), /权限|失效/);
    assert.equal(f.store.getWork(workId)?.status, "done");
    assert.equal(f.calls.edits.length, changeTenant ? 0 : 1);
    if (!changeTenant) {
      assert.equal(f.calls.edits[0].messageId, "m1");
      assert.match(f.calls.edits[0].message.previewText!, /已完成/);
      assert.deepEqual(controls(f.calls.edits[0].message).buttons.map(b => b.disabled), [true, true, false, false]);
    }
  }
});

test("legacy work indexes and empty objectives keep the rest of the list and detail accessible", async context => {
  const f = fixture(context);
  const work = f.store.createWork({ workId: "w_old", channelId: actor.channelId, repo: repo.repository, objective: "" });
  f.store.db.prepare("UPDATE works SET work_id = ? WHERE work_id = ?").run("owner/repo:123", work.workId);
  f.store.createWork({ workId: "w_empty", channelId: actor.channelId, repo: repo.repository, objective: "" });
  const list = cardResult(await execute(f.plane.planInteraction(slash("works", "all")), "defer_reply"));
  assert.match(list.previewText!, /共 2 条/);
  assert.match(list.previewText!, /owner\/repo:123/);
  const detail = cardResult(await execute(f.plane.planInteraction(click("cpv:item:works:w_empty")), "defer_reply"));
  assert.match(detail.previewText!, /（无内容）/);
});

test("step cards preserve long receipts across silent sleep, supersession and one-click closure", async context => {
  const f = fixture(context);
  const topic = { ...actor, channelId: "903" };
  const workId = "w_card";
  f.store.createWork({ workId, repo: repo.repository, channelId: topic.channelId, objective: "Deliver results" });
  f.store.updateWork(workId, { branchName: "durable/widget" });
  const complete = async (summary: string) => {
    const { stepSeq } = f.store.createWorkStep({ workId, intent: "Update", contextPath: "context", receiptPath: "receipt" });
    const artifacts = [`docs/step-${stepSeq}.md`];
    f.store.settleWorkStep({ workId, stepSeq, outcomeStatus: "completed", summary, artifacts });
    f.store.transitionWork(workId, "idle_warm", { summary });
    await f.plane.onWorkUpdate({ workId, status: "idle_warm", stepSeq, summary, artifacts, reason: null });
  };
  const silence = { workId, status: "hibernated" as const, stepSeq: 1, summary: null, reason: null, silent: true };
  await f.plane.onWorkUpdate(silence);
  assert.equal(f.calls.sends.length + f.calls.edits.length, 0);
  await complete("a".repeat(1601) + secret);
  const first = f.calls.sends[0].card!;
  assert.match(first.previewText!, /分支 `durable\/widget`/);
  assert.equal(first.files, undefined);
  assert.match(first.previewText!, /a{1601}\[REDACTED\]\n\*\*产物\*\*\n- docs\/step-1.md/);
  assert.equal(f.store.getWork(workId)?.lastCardMessageId, "m1");
  f.store.transitionWork(workId, "hibernated");
  f.state.topicRepo = repoB.repository;
  await f.plane.onWorkUpdate(silence);
  assert.equal(f.calls.edits.length, 0);
  f.state.topicRepo = repo.repository;
  await f.plane.onWorkUpdate(silence);
  assert.equal(f.calls.sends.length, 1);
  const sleeping = f.calls.edits[0];
  assert.equal(sleeping.messageId, "m1");
  assert.equal(controls(sleeping.message).color, 0x64748B);
  assert.ok(controls(sleeping.message).buttons.every(button => !button.disabled));
  assert.deepEqual(sleeping.message.files, first.files);
  const close = click(controls(first).buttons[0].custom_id, topic);
  f.store.transitionWork(workId, "running");
  privateNotice(await execute(f.plane.planInteraction(close), "defer_update"), /失效/);
  f.store.transitionWork(workId, "blocked");
  privateNotice(await execute(f.plane.planInteraction(close), "defer_update"), /失效/);
  f.store.transitionWork(workId, "running");
  await complete("Second result");
  assert.equal(f.store.getWork(workId)?.lastCardStepSeq, 2);
  assert.equal(f.store.getWork(workId)?.lastCardMessageId, "m2");
  assert.equal(f.calls.edits[1].messageId, "m1");
  assert.deepEqual(f.calls.edits[1].message.files, first.files);
  assert.match(f.calls.edits[1].message.previewText!, /已有更新步骤.*最新步骤卡/);
  assert.deepEqual(controls(f.calls.edits[1].message).buttons.map(b => b.disabled), [true, true, false, false]);
  privateNotice(await execute(f.plane.planInteraction(close), "defer_update"), /失效/);
  const current = click(controls(f.calls.sends[1].card!).buttons[0].custom_id, topic, "m2");
  privateNotice(await execute(f.plane.planInteraction({ ...current, channelId: actor.channelId }), "defer_update"), /无权/);
  f.state.approverGroup = "other";
  privateNotice(await execute(f.plane.planInteraction(current), "defer_update"), /无权/);
  f.state.approverGroup = "ops";
  assert.deepEqual(f.calls.executor, []);
  const terminal = cardResult(await execute(f.plane.planInteraction(current), "defer_update"), "update");
  assert.match(terminal.previewText!, /第 2 步 · 已完成.*Second result.*step-2.md/s);
  assert.deepEqual(controls(terminal).buttons.map(b => b.disabled), [true, true, false, false]);
  privateNotice(await execute(f.plane.planInteraction(current), "defer_update"), /已经结束/);
  assert.deepEqual(f.calls.edits.at(-1)?.message, terminal);
  assert.deepEqual(f.calls.executor, ["stop w_card done"]);
});

test("thread title fallback and emoji boundaries obey Discord's name limit", async context => {
  const f = fixture(context);
  const work = f.store.createWork({ workId: "w_" + "x".repeat(126), channelId: "900", repo: repo.repository, objective: "Review" });
  const names: string[] = [];
  f.plane["deps"].discord.startThread = async (_channel, messageId, name) => { names.push(name); return { threadId: messageId }; };
  for (const [id, title] of [["801", "\u202e"], ["802", "a".repeat(99) + "😀"]]) {
    const gate = f.store.openGate({ ...work, title, messageId: id, payload: "foo_https://evil.com/phish", kind: "approval" });
    privateNotice(await execute(f.plane.planInteraction(click(`cpt:gate:${gate.gateId}`, actor, id)), "defer_reply"), /已展开/);
    assert.equal(f.store.getChannelThread(id)?.title, names.at(-1));
  }
  assert.deepEqual(names, [work.workId.slice(0, 100), "a".repeat(99)]);
  assert.ok(names.every(name => name.isWellFormed() && name.length > 0 && name.length <= 100));
  assert.ok(f.calls.sends.every(m => !m.content.includes("://evil.com")));
});

test("thread chunk retry resumes a frozen seed once after a partial send, including concurrent clicks", async context => {
  const f = fixture(context);
  const work = f.store.createWork({ workId: "w_seed", channelId: "900", repo: repo.repository, objective: "Share" });
  const summary = "first line\n" + "x".repeat(6000) + "\nlast line";
  f.store.createWorkStep({ workId: work.workId, intent: "Share", contextPath: "ctx", receiptPath: "receipt" });
  f.store.settleWorkStep({ workId: work.workId, stepSeq: 1, outcomeStatus: "completed", summary });
  f.store.setWorkCardRef(work.workId, "801", 1);
  let starts = 0, attempts = 0;
  const nonces: (string | undefined)[] = [];
  const port = f.plane["deps"].discord;
  port.startThread = async () => { starts++; return { threadId: "801" }; };
  const send = port.send.bind(port);
  port.send = async (...args) => {
    nonces.push(args[2]?.nonce);
    if (++attempts === 2) throw new Error("transient failure");
    return send(...args);
  };
  let plane = f.plane;
  const expand = () => execute(plane.planInteraction(click("cpt:step:w_seed:1", actor, "801")), "defer_reply");
  privateNotice(await expand(), /全文未发完/);
  assert.equal(f.store.getChannelThread("801")?.seededChunkCount, 1);
  plane = new ControlPlane(f.plane["deps"]);
  f.store.updateWork(work.workId, { branchName: "changed-after-creation" });
  f.state.primaryBound = false;
  privateNotice(await expand(), /权限/);
  assert.equal(attempts, 2);
  f.state.primaryBound = true;
  for (const result of await Promise.all([expand(), expand()])) privateNotice(result, /已展开到 <#801>/);
  const sent = f.calls.sends.map(m => m.content);
  assert.equal(starts, 1);
  assert.ok(sent.length >= 4);
  assert.equal(f.store.getChannelThread("801")?.seededChunkCount, sent.length);
  assert.equal(sent.join(""), f.store.getChannelThread("801")?.seedContextRedacted);
  assert.ok(sent.join("").includes(summary));
  assert.doesNotMatch(sent.join(""), /changed-after-creation/);
  await expand();
  assert.equal(attempts, sent.length + 1);
  assert.ok(nonces[1] && nonces[1] === nonces[2]);
  assert.equal(new Set(nonces).size, sent.length);
});

test("step readers, work details and thread expansion use durable, live-authorized source records", async context => {
  const f = fixture(context);
  const topic = { ...actor, channelId: "903" };
  const workId = "w_reader";
  const work = f.store.createWork({ workId, channelId: topic.channelId, repo: repo.repository, objective: "Publish" });
  const summary = "reader result\n```ts\n" + "🚀".repeat(3000) + "\n```\nend " + secret;
  const artifacts = ["spec.md"];
  f.store.createWorkStep({ workId, intent: "Publish", contextPath: "context", receiptPath: "receipt" });
  f.store.settleWorkStep({ workId, stepSeq: 1, outcomeStatus: "completed", summary, artifacts });
  f.store.transitionWork(workId, "idle_warm", { summary });
  await f.plane.onWorkUpdate({ workId, stepSeq: 1, status: "idle_warm", summary, artifacts, reason: null });
  const [, , read, expand] = f.calls.sends[0].buttons!;
  const discord = f.plane["deps"].discord;
  let attempts = 0;
  discord.startThread = async () => { attempts++; throw Object.assign(new Error("Missing Permissions"), { code: 50013 }); };
  privateNotice(await execute(f.plane.planInteraction(click(expand.custom_id, { ...topic, userId: outsider })), "defer_reply"), /权限/);
  privateNotice(await execute(f.plane.planInteraction(click(expand.custom_id, topic, "fake")), "defer_reply"), /无权/);
  assert.equal(attempts, 0);
  privateNotice(await execute(f.plane.planInteraction(click(expand.custom_id, topic)), "defer_reply"), /查看完整摘要.*权限/);
  assert.equal(attempts, 1);
  assert.equal(f.store.getThreadBySourceMessage("m1"), undefined);
  discord.startThread = async () => ({ threadId: "999" });
  privateNotice(await execute(f.plane.planInteraction(click(expand.custom_id, topic)), "defer_reply"), /<#999>/);
  const thread = f.store.getChannelThread("999")!;
  assert.equal(thread.stepSeq, 1);
  assert.ok(thread.seededChunkCount >= 4);
  assert.match(thread.seedContextRedacted, /w_reader.*reader result.*end \[REDACTED\].*spec.md/s);
  assert.doesNotMatch(thread.seedContextRedacted, /synthetic/);
  const detail = cardResult(await execute(f.plane.planInteraction(click(`cpv:item:works:${workId}`, topic)), "defer_reply"));
  const workReader = controls(detail).buttons[0];
  assert.equal(workReader.custom_id, `cpr:work:${workId}:1`);
  const fromDetail = cardResult(await execute(f.plane.planInteraction({ ...click(workReader.custom_id, topic), sourceEphemeral: true }), "defer_update"), "update");
  assert.match(fromDetail.previewText!, /reader result/);
  f.store.transitionWork(workId, "done");
  const reader = cardResult(await execute(f.plane.planInteraction(click(read.custom_id, topic)), "defer_reply"));
  const next = { ...click(controls(reader).buttons[1].custom_id, topic), sourceEphemeral: true };
  const last = cardResult(await execute(f.plane.planInteraction(next), "defer_update"), "update");
  assert.match(last.previewText!, /end \[REDACTED\].*spec.md/s);
  const binding = f.plane.resolveEffectiveBinding("999", "903");
  assert.ok(binding?.kind === "repo" && binding.role === "topic" && binding.isThread);
  assert.equal(f.plane.resolveEffectiveBinding("999", "900"), undefined);
  const pending = f.plane.planInteraction(next);
  f.state.topicRepo = null;
  privateNotice(await execute(pending, "defer_update"), /变更/);
  for (const tenant of [null, repoB.repository]) {
    f.state.topicRepo = tenant;
    assert.equal(f.plane.resolveEffectiveBinding("999"), undefined);
    await f.plane.handleMessage({ ...message("ignored"), channelId: "999", parentChannelId: topic.channelId });
    assert.equal(f.plane.planInteraction({ ...click(read.custom_id), channelId: "999", parentChannelId: topic.channelId }), undefined);
  }
  assert.deepEqual(f.calls.asks, []);
  assert.equal(f.store.getActiveBucket("999"), undefined);
  assert.equal(work.channelId, "903");
  f.state.topicRepo = repo.repository;
  const gate = f.store.openGate({ ...work, title: "verify", payload: "private content", kind: "approval" });
  f.state.topicRepo = null;
  privateNotice(await execute(f.plane.planInteraction({ ...click(`cpr:gate:${gate.gateId}:1`, topic), sourceEphemeral: true }), "defer_update"), /无权/);
});

test("fleet inspection scopes live rows and exposes the stepped lease identity", async context => {
  const f = fixture(context);
  const ops = { ...actor, channelId: "901" };
  f.state.repos.set(repoB.repository, { ...repoB, approverGroup: "ops" });
  const work = f.store.createWork({ workId: "w_fleet", repo: repo.repository, channelId: "900", objective: `Fix ${secret}` });
  f.store.updateWork(work.workId, { herdrAddress: "t1", piSessionId: "pi_fixture", branchName: "durable/fixture", currentStepSeq: 3, consumedStepSeq: 2 });
  f.store.transitionWork(work.workId, "idle_warm");
  await assert.rejects(f.runTool("inspect_fleet", {}, outsiderActor), /unauthorized/);
  assert.match(await f.runTool("inspect_fleet", { repo: repoB.repository }), /无权读取/);
  assert.deepEqual(f.calls.inventory, []);
  const view = JSON.parse(await f.runTool("inspect_fleet", { repo: repo.repository.toUpperCase() }, ops));
  assert.deepEqual(view.currentChannel, { channelId: "901", alias: "901", kind: "ops", role: "ops", repo: null });
  assert.equal(view.currentChannelLeaseWorkId, null);
  assert.deepEqual(view.works[0], { workId: "w_fleet", mode: "coding", links: [], repo: repo.repository, channelId: "900", inCurrentChannel: false, branchName: "durable/fixture",
    deliveryReadiness: null, pendingActions: [], latestStepSummary: null,
    status: "idle_warm", piSessionId: "pi_fixture", currentStepSeq: 3, consumedStepSeq: 2,
    idleSinceAt: f.store.getWork(work.workId)?.idleSinceAt, hibernatedAt: null, herdrAddress: "t1", objective: "Fix [REDACTED]", summary: null, errorReason: null });
  assert.equal(view.herdr.terminals[0].name, "bot-x");
  assert.equal(view.health.token, "[REDACTED]");
  assert.deepEqual(f.calls.inventory, [["ls", "--all", "--json"]]);
  assert.deepEqual(f.calls.executor, []);
  assert.match(await f.plane.command("works", "", actor), /热待命.*Step 3.*Pi pi_fixture/);
  f.store.transitionWork(work.workId, "hibernated");
  assert.match(await f.plane.command("works", "", actor), /已休眠.*Step 3.*Pi pi_fixture/);
});

test("fleet inspection distinguishes the topic channel lease from the primary channel lease", async context => {
  const f = fixture(context);
  const topic = { ...actor, channelId: "903" };
  const primaryLease = f.store.createChannelLease({ workId: "w_primary", repo: repo.repository, channelId: actor.channelId, objective: "Primary work" });
  const topicView = JSON.parse(await f.runTool("inspect_fleet", {}, topic));
  assert.deepEqual(topicView.currentChannel, { channelId: topic.channelId, alias: "903", kind: "repo", role: "topic", repo: repo.repository });
  assert.equal(topicView.currentChannelLeaseWorkId, null);
  assert.deepEqual(topicView.works.map(({ workId, inCurrentChannel }: { workId: string; inCurrentChannel: boolean }) => [workId, inCurrentChannel]),
    [[primaryLease.workId, false]]);

  const dispatch = JSON.parse(await f.runTool("dispatch_work_step", { intent: "Topic work", new_lease: true }, topic));
  assert.equal(dispatch.ok, true);
  const afterDispatch = JSON.parse(await f.plane.inspect(topic));
  assert.equal(afterDispatch.currentChannelLeaseWorkId, dispatch.workId);
  assert.equal(afterDispatch.works.find((work: { workId: string }) => work.workId === dispatch.workId)?.inCurrentChannel, true);
  assert.equal(afterDispatch.works.find((work: { workId: string }) => work.workId === primaryLease.workId)?.inCurrentChannel, false);

  const unboundView = JSON.parse(await f.plane.inspect({ ...actor, channelId: "999" }));
  assert.deepEqual(unboundView.currentChannel, { channelId: "999" });
  assert.equal(unboundView.currentChannelLeaseWorkId, null);
});

test("fleet inspection hides the previous repo lease after a channel is rebound", async context => {
  const f = fixture(context);
  const prior = { ...repoB, repository: "demo/b", approverGroup: "ops" };
  f.state.repos.set(prior.repository, prior);
  const work = f.store.createChannelLease({ workId: "w_previous_binding", repo: prior.repository, channelId: "903", objective: "Previous repo work" });
  const output = await f.runTool("inspect_fleet", {}, { ...actor, channelId: "903" });
  const view = JSON.parse(output);
  assert.equal(view.currentChannelLeaseWorkId, null);
  assert.equal(view.currentChannelLeaseBlockedByOtherRepo, true);
  assert.ok(!output.includes(work.workId));
  assert.ok(!output.includes(prior.repository));
  assert.deepEqual(view.works, []);
});

test("dispatch in a rebound channel hides the old lease and does not suggest /close", async context => {
  const f = fixture(context);
  const topic = { ...actor, channelId: "903" };
  const prior = { ...repoB, repository: "demo/b", approverGroup: "ops" };
  f.state.repos.set(prior.repository, prior);
  const work = f.store.createChannelLease({ workId: "w_rebound_dispatch", repo: prior.repository, channelId: topic.channelId, objective: "Previous repo work" });
  for (const newLease of [false, true]) {
    const output = await f.runTool("dispatch_work_step", { intent: "Topic work", new_lease: newLease }, topic);
    const result = JSON.parse(output);
    assert.equal(result.ok, false);
    assert.ok(!output.includes(work.workId));
    assert.ok(!output.includes(prior.repository));
    assert.ok(!output.includes("/close"));
    assert.match(result.error, /具备原仓库权限的操作者关闭旧租约/);
  }
  assert.deepEqual(f.calls.steps, []);
});

test("fleet inspection does not return a stale ops channel lease outside the visible repos", async context => {
  const f = fixture(context);
  f.state.repos.set(repoB.repository, repoB);
  const work = f.store.createChannelLease({ workId: "w_stale_ops", repo: repoB.repository, channelId: "901", objective: "Previous repo work" });
  const output = await f.runTool("inspect_fleet", {}, { ...actor, channelId: "901" });
  const view = JSON.parse(output);
  assert.equal(view.currentChannelLeaseWorkId, null);
  assert.equal(view.currentChannelLeaseBlockedByOtherRepo, undefined);
  assert.ok(!output.includes(work.workId));
});

test("fleet inspection respects an explicit repo filter for the current channel lease", async context => {
  const f = fixture(context);
  f.state.repos.set(repoB.repository, { ...repoB, approverGroup: "ops" });
  f.state.allowCrossRepoRead = true;
  const work = f.store.createChannelLease({ workId: "w_filtered_out", repo: repo.repository, channelId: actor.channelId, objective: "Current repo work" });
  const output = await f.plane.inspect(actor, repoB.repository);
  const view = JSON.parse(output);
  assert.deepEqual(view.repos.map((entry: { repository: string }) => entry.repository), [repoB.repository]);
  assert.equal(view.currentChannelLeaseWorkId, null);
  assert.ok(!output.includes(work.workId));
});

test("repo-scoped tools, commands and gate buttons follow the repository approval group", async context => {
  const f = fixture(context);
  for (const name of ["start", "send"]) assert.match(await f.plane.command(name, "unused", actor), /请直接在绑定目标仓库的频道/);
  await f.plane.handleMessage(message("!start review branch carefully"));
  assert.deepEqual(f.store.listWorks(), []);
  const work = f.store.createWork({ workId: "w_denied", repo: repo.repository, channelId: actor.channelId, objective: "Review" });
  const gate = f.store.openGate({ workId: work.workId, channelId: "900", kind: "approval", title: "Review", payload: "fixture" });
  f.state.approverGroup = "other";
  assert.match(await f.plane.command("status", "", actor), /活跃租约/);
  assert.match(await f.plane.command("stop", work.workId, actor), /无权操作/);
  assert.match(await f.plane.command("gate", `${gate.gateId} 1`, actor), /无权决定/);
  assert.match((await f.plane.onButton({ customId: f.plane.gateButtonId(gate.gateId, 0), userId: approver, channelId: "900" }))!, /无权决定/);
  assert.match(await f.runTool("dispatch_work_step", { intent: "cross-group" }), /无权操作此仓库/);
  assert.deepEqual(f.calls.executor, []);
  assert.deepEqual(f.calls.steps, []);
});

test("at 04:00 the channel rolls to one new bucket and serializes duplicate inbound messages", async context => {
  const f = fixture(context);
  f.setClock(new Date(2026, 0, 2, 3, 59).getTime());
  const first = message(`Prepare ${secret}`);
  f.onAsk(async () => {
    assert.equal(JSON.parse(await f.runTool("dispatch_work_step", { intent: "Prepare" })).ok, true);
    return `Ready ${secret}`;
  });
  await Promise.all([f.plane.handleMessage(first), f.plane.handleMessage(first)]);
  const initial = f.store.getActiveBucket("900")!;
  assert.equal(initial.bucketDate, "2026-01-01");
  assert.equal(f.calls.asks.length, 1);
  assert.deepEqual(f.calls.sends.map(entry => entry.content), ["Ready [REDACTED]", "Ready [REDACTED]"]);
  const [turn] = f.store.listBucketTurnsAfter(initial.bucketId);
  assert.ok(turn?.linkedWorkId);
  assert.equal(f.store.listBucketTurnsAfter(initial.bucketId).length, 1);
  f.setClock(new Date(2026, 0, 2, 4).getTime());
  await f.plane.handleMessage(first);
  assert.equal(f.store.getActiveBucket("900")?.bucketId, initial.bucketId, "a cached reply does not roll the channel");
  f.onAsk(undefined);
  await f.plane.handleMessage({ ...message("Follow up"), messageId: "m2" });
  const next = f.store.getActiveBucket("900")!;
  assert.equal(next.bucketDate, "2026-01-02");
  assert.equal(next.prevBucketId, initial.bucketId);
  assert.equal(f.store.getBucket(initial.bucketId)?.status, "closed");
  assert.match(f.calls.asks[1]!.carryoverSummary!, /Prepare \[REDACTED\].*Ready \[REDACTED\]/);
  assert.ok(f.calls.asks[1]!.carryoverSummary!.includes(turn.linkedWorkId));
  const branchName = worktreeBranch(turn.linkedWorkId);
  assert.ok(f.calls.asks[1]!.activeLeasesSummary!.includes(`${turn.linkedWorkId} · 分支 ${branchName}`));
});

test("bucket history and /buckets stay within the channel tenant", async context => {
  const f = fixture(context);
  f.state.repos.set(repoB.repository, repoB);
  const ops = { ...actor, channelId: "901" };
  for (const [channelId, repository, label] of [["900", repo.repository, "primary"], ["903", repo.repository, "topic"],
    ["902", repoB.repository, "crossrepo"], ["901", null, "operations"]] as const) {
    const { bucket } = f.store.ensureActiveBucket({ channelId, repo: repository, bucketDate: "2026-01-01" });
    f.store.recordBucketTurn({ bucketId: bucket.bucketId, channelId, repo: repository, discordMessageId: label, actorId: approver, prompt: `ledger ${label} ${secret}` });
  }
  const query = { query: "ledger" };
  const search = async (args: object, who = actor) => JSON.parse(await f.runTool("search_past_buckets", args, who)) as { discordMessageId: string; promptRedacted: string }[];
  const hits = await search(query);
  assert.deepEqual(hits.map(hit => hit.discordMessageId).sort(), ["primary", "topic"]);
  assert.ok(hits.every(hit => hit.promptRedacted.endsWith("[REDACTED]")));
  assert.deepEqual((await search({ ...query, scope: "channel" })).map(hit => hit.discordMessageId), ["primary"]);
  assert.deepEqual(await search({ query: "crossrepo" }), []);
  assert.deepEqual(await search({ ...query, bucket_date: "2025-12-31" }), []);
  assert.deepEqual((await search({ ...query, scope: "repo" }, ops)).map(hit => hit.discordMessageId), ["operations"]);
  assert.match(await f.plane.command("buckets", "topic", actor), /topic \[REDACTED\]/);
  assert.match(await f.plane.command("buckets", "crossrepo", actor), /没有匹配/);
  assert.match(await f.plane.command("buckets", "topic", ops), /没有匹配/);
  assert.match(await f.plane.command("buckets", "operations", ops), /operations \[REDACTED\]/);
  assert.deepEqual(f.calls.inventory, []);
});

test("repository reads use the bound base ref and start no Herdr worker", async context => {
  const f = fixture(context);
  const repoRoot = join(dirname(f.registryPath), "checkout");
  execFileSync("git", ["init", "-q", "-b", "main", repoRoot]);
  const git = (...args: string[]) => execFileSync("git", ["-C", repoRoot, ...args]);
  writeFileSync(join(repoRoot, "fixture.md"), `committed ${secret}\n`);
  git("add", "fixture.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture commit");
  writeFileSync(join(repoRoot, "fixture.md"), "uncommitted contents");
  f.state.repos.set(repo.repository, { ...repo, repoRoot });
  f.state.repos.set(repoB.repository, { ...repoB, approverGroup: "ops" });
  const args = { mode: "file", target: "fixture.md" };
  const output = JSON.parse(await f.runTool("read_repo_at_ref", args));
  assert.equal(output.ref, "main");
  assert.equal(output.output, "committed [REDACTED]\n");
  assert.match(await f.runTool("read_repo_at_ref", { ...args, repo: repoB.repository }), /无权读取/);
  const ops = { ...actor, channelId: "901" };
  assert.match(await f.runTool("read_repo_at_ref", args, ops), /请指定/);
  assert.deepEqual(JSON.parse(await f.runTool("read_repo_at_ref", { ...args, repo: repo.repository }, ops)), output);
  assert.match(await f.runTool("read_repo_at_ref", { mode: "grep", target: "committed" }), /fixture.md/);
  assert.match(await f.runTool("read_repo_at_ref", { mode: "log", target: "fixture.md" }), /fixture commit/);
  assert.deepEqual(f.calls.executor, []);
  assert.deepEqual(f.calls.steps, []);
  assert.deepEqual(f.calls.inventory, []);
});

test("step dispatch creates and continues the single lease and projects only new turns", async context => {
  const f = fixture(context);
  await assert.rejects(f.runTool("dispatch_work_step", { intent: "unauthorized" }, outsiderActor), /unauthorized/);
  assert.match(await f.runTool("dispatch_work_step", { intent: "ops" }, { ...actor, channelId: "901" }), /绑定目标仓库的频道/);
  assert.deepEqual(f.store.listWorks(), []);
  const results: Record<string, unknown>[] = [];
  f.onAsk(async input => {
    results.push(JSON.parse(await f.runTool("dispatch_work_step", { intent: input.text, new_lease: input.text === "Try a second lease" })));
    return "Recorded";
  });
  await f.plane.handleMessage(message(`Initial task ${secret}`));
  const work = f.store.findUnsettledChannelLease("900")!;
  const first = f.store.getBucketTurnByMessage("900", "m1")!;
  assert.deepEqual(results[0], { ok: true, workId: work.workId, stepSeq: 1, reusedLease: false, outcome: "sent", status: "running" });
  assert.equal(work.branchName, worktreeBranch(work.workId));
  assert.equal(work.requesterId, approver);
  assert.equal(work.objective, "Initial task [REDACTED]");
  assert.equal(work.lastProjectedTurnSeq, first.turnSeq);
  assert.equal(first.linkedWorkId, work.workId);
  f.store.settleWorkStep({ workId: work.workId, stepSeq: 1, outcomeStatus: "completed", summary: `Step receipt ${secret}` });
  f.store.transitionWork(work.workId, "idle_warm");
  await f.plane.handleMessage({ ...message("Try a second lease"), messageId: "m2" });
  assert.match(String(results[1]?.error), /\/close.*另一个话题频道/);
  assert.equal(f.store.getWork(work.workId)?.lastProjectedTurnSeq, first.turnSeq);
  f.faults.stepPending = true;
  await f.plane.handleMessage({ ...message("Continue this lease"), messageId: "m3" });
  assert.deepEqual(results[2], { ok: true, workId: work.workId, stepSeq: 2, reusedLease: true, outcome: "pending", status: "running" });
  assert.equal(f.store.listWorks().length, 1);
  assert.doesNotMatch(f.calls.steps[1]!.contextMarkdown, /问：Initial task/);
  assert.match(f.calls.steps[1]!.contextMarkdown, /Step 1 \(completed\) · Initial task \[REDACTED\]/);
  assert.match(f.calls.steps[1]!.contextMarkdown, /Try a second lease/);
  assert.match(f.calls.steps[1]!.contextMarkdown, /Continue this lease/);
  assert.match(f.calls.steps[1]!.contextMarkdown, /Step receipt \[REDACTED\]/);
  const continuation = f.store.getBucketTurnByMessage("900", "m3")!;
  assert.equal(f.store.getWork(work.workId)?.lastProjectedTurnSeq, continuation.turnSeq);
  assert.equal(continuation.linkedWorkId, work.workId);
});

test("normalized PR title and body refresh the branch graph while an older event cannot regress it", async context => {
  const f = fixture(context);
  const work = f.store.createChannelLease({ workId: "w_pr", repo: repo.repository, channelId: "900", objective: "Implement" });
  f.store.updateWork(work.workId, { branchName: "durable/pr" });
  const event: GitHubEvent = { id: "draft", type: "PullRequestEvent", repository: repo.repository, action: "opened", at: "2026-01-01T00:00:00Z",
    title: "Refs #9", pullRequestBody: "Closes #10, fixes #11 and resolves #12", number: 27, draft: true, ref: "refs/heads/durable/pr",
    url: "https://github.com/owner/project/pull/27" };
  await f.plane.onGitHubEvent(event);
  const graph = () => f.store.graph.describeWorkContext(repo.repository, work.workId);
  assert.deepEqual(graph().issues.sort((a,b) => a-b), [9,10,11,12]);
  assert.match(f.calls.sends[0]!.content, /PR #27 .*draft.*refs Issue #9/);
  await f.plane.onGitHubEvent({ ...event, id: "closed", action: "closed", draft: false, pullRequestBody: "Closes #10", at: "2026-01-02T00:00:00Z" });
  await f.plane.onGitHubEvent({ ...event, id: "late" });
  assert.deepEqual(graph().issues.sort((a,b) => a-b), [9,10]);
  assert.match(graph().lines[0]!, /PR #27 .*closed/);
});

test("receipt and PR relations are visible in fleet, lease context and both card surfaces", async context => {
  const f = fixture(context);
  const workId = "w_graph";
  f.store.createChannelLease({ workId, repo: repo.repository, channelId: actor.channelId, objective: "Deliver" });
  f.store.createWorkStep({ workId, intent: "prepare", contextPath: "ctx", receiptPath: "receipt" });
  f.store.settleWorkStep({ workId, stepSeq: 1, outcomeStatus: "completed", summary: "Prepared",
    linkedObjects: [{ kind: "pull_request", number: 247, relation: "implements" }] });
  f.store.transitionWork(workId, "idle_warm");
  f.store.graph.observe(repo.repository, 247, { kind: "pull_request", title: "Refs #243", state: "open", draft: true,
    headSha: "a".repeat(40), merged: false, closedAt: null, updatedAt: "2026-01-01T00:00:00Z" });
  await f.plane.onWorkUpdate({ workId, status: "idle_warm", summary: "Prepared", stepSeq: 1, reason: null });
  await f.plane.onGitHubEvent({ repository: repo.repository, type: "IssuesEvent", id: "i", number: 243, action: "labeled",
    url: "https://github.com/owner/project/issues/243" });
  await f.plane.handleMessage(message("检查交付状态"));
  const line = "Work w_graph ↔ PR #247 (draft) → refs Issue #243";
  assert.deepEqual(JSON.parse(await f.runTool("inspect_fleet", {})).works[0].links, [line]);
  for (const text of [f.calls.sends[0]!.content, f.calls.sends[1]!.content, f.calls.asks[0]!.activeLeasesSummary!]) assert.ok(text.includes(line), text);
});

test("pending delivery stays visible in fleet, conversation and the hibernated card", async context => {
  const f = fixture(context);
  const workId = "w_pending";
  f.store.createChannelLease({ workId, repo: repo.repository, channelId: actor.channelId, objective: "Deliver" });
  f.store.createWorkStep({ workId, intent: "prepare", contextPath: "ctx", receiptPath: "receipt" });
  f.store.settleWorkStep({ workId, stepSeq: 1, outcomeStatus: "completed", summary: "Prepared", deliveryReadiness: "pushed_no_pr",
    pendingActions: ["Open PR " + secret] });
  f.store.transitionWork(workId, "idle_warm");
  await f.plane.onWorkUpdate({ workId, status: "idle_warm", summary: "Prepared", stepSeq: 1, reason: null });
  const view = JSON.parse(await f.runTool("inspect_fleet", {})).works[0];
  assert.equal(view.deliveryReadiness, "pushed_no_pr");
  assert.equal(view.latestStepSummary, "Prepared");
  assert.deepEqual(view.pendingActions, ["Open PR [REDACTED]"]);
  assert.doesNotMatch(JSON.stringify(f.calls.sends[0]), /cpw:close/);
  f.store.transitionWork(workId, "hibernated");
  await f.plane.onWorkUpdate({ workId, status: "hibernated", silent: true, summary: "Prepared", stepSeq: 1, reason: null });
  assert.match(f.calls.edits[0]!.message.previewText!, /待继续交付.*Open PR/s);
  assert.doesNotMatch(JSON.stringify(f.calls.edits), /cpw:close/);
  await f.plane.handleMessage(message("检查交付状态"));
  assert.match(f.calls.asks[0]!.activeLeasesSummary!, /Prepared.*pushed_no_pr.*Open PR \[REDACTED\]/);
});

for (const entry of ["slash", "tool"] as const) {
  test(`${entry} close selects a lone review and ignores deployment records`, async context => {
    const f = fixture(context);
    const lease = { repo: repo.repository, channelId: actor.channelId, objective: "fixture" };
    f.store.createWork({ ...lease, workId: "deploy-10", deployment: true });
    f.store.createChannelLease({ ...lease, workId: "w_review", mode: "review" });
    f.store.transitionWork("w_review", "idle_warm");
    if (entry === "slash") privateNotice(await execute(f.plane.planInteraction(slash("close")), "defer_reply"), /w_review.*committed_terminal/);
    else assert.equal(JSON.parse(await f.runTool("close_work_lease", { disposition: "done" })).workId, "w_review");
    assert.deepEqual(f.calls.executor, ["stop w_review done"]);
    assert.equal(f.store.getWork("deploy-10")?.status, "running");
    assert.equal(await f.runTool("close_work_lease", { disposition: "done" }), "当前频道没有未结租约。");
  });

  test(`${entry} close refuses an ambiguous channel until a specific work_id is supplied`, async context => {
    const f = fixture(context);
    const lease = { repo: repo.repository, channelId: actor.channelId, objective: "fixture" };
    f.store.createChannelLease({ ...lease, workId: "w_coding" });
    f.store.createChannelLease({ ...lease, workId: "w_review", mode: "review" });
    f.store.transitionWork("w_review", "idle_warm");
    const close = async (id?: string) => {
      if (entry === "tool") return f.runTool("close_work_lease", { disposition: "done", ...(id && { work_id: id }) });
      const result = await execute(f.plane.planInteraction(slash("close", id ? `work_id:${id}` : "")), "defer_reply");
      assert.ok(result.action === "reply" && result.ephemeral && result.message.kind === "text");
      return result.message.content;
    };
    const ambiguous = await close();
    assert.match(ambiguous, /w_coding.*coding.*running/);
    assert.match(ambiguous, /w_review.*review.*idle_warm/);
    assert.match(ambiguous, /work_id/);
    assert.deepEqual(f.calls.executor, []);
    assert.equal(f.store.getWork("w_coding")?.status, "running");
    assert.match(await close("w_review"), /w_review.*committed_terminal/);
    assert.deepEqual(f.calls.executor, ["stop w_review done"]);
    assert.equal(f.store.getWork("w_review")?.status, "done");
    assert.equal(f.store.getWork("w_coding")?.status, "running");
  });
}

test("empty close_work_lease defaults to checked completion, including for a sole research lease", async context => {
  const f = fixture(context);
  const lease = { repo: repo.repository, channelId: actor.channelId, objective: "fixture" };
  f.store.createChannelLease({ ...lease, workId: "w_research", mode: "research" });
  f.store.createChannelLease({ ...lease, workId: "w_review", mode: "review" });
  assert.match(await f.runTool("close_work_lease", {}), /work_id/);
  assert.deepEqual(f.calls.executor, []);
  assert.match(await f.runTool("close_work_lease", { work_id: "w_review" }), /w_review.*committed_terminal/);
  assert.match(await f.runTool("close_work_lease", {}), /w_research.*committed_terminal/);
  assert.deepEqual(f.calls.executor, ["stop w_review done", "stop w_research done"]);
});

test("close selection does not expose stale bindings or fall back to coding for invalid work IDs", async context => {
  const f = fixture(context);
  const lease = { channelId: actor.channelId, repo: repo.repository, objective: "fixture" };
  f.store.createChannelLease({ ...lease, workId: "w_coding" });
  f.store.createChannelLease({ ...lease, workId: "w_previous", repo: repoB.repository, mode: "research" });
  const summary = await f.runTool("close_work_lease", { disposition: "done" });
  assert.doesNotMatch(summary, /w_previous/);
  assert.deepEqual(f.calls.executor, []);
  f.store.transitionWork("w_previous", "handed_off");
  for (const work_id of ["", " ", 1, "w_missing"]) {
    await f.runTool("close_work_lease", { disposition: "done", work_id });
    assert.deepEqual(f.calls.executor, []);
  }
  assert.equal(f.store.getWork("w_coding")?.status, "running");
});

test("close tool and command aliases settle the current channel's lease", async context => {
  const f = fixture(context);
  for (const [id, action, disposition] of [
    ["tool", () => f.runTool("close_work_lease", { disposition: "handed_off" }), "handed_off"],
    ["close", () => f.plane.command("close", "", actor), "done"],
    ["close_handoff", () => f.plane.command("close", "handoff", actor), "handed_off"],
    ["stop", () => f.plane.command("stop", "", actor), "done"],
    ["stop_handoff", () => f.plane.command("stop", "handoff", actor), "handed_off"],
  ] as const) {
    const work = f.store.createWork({ workId: id, repo: repo.repository, channelId: "900", objective: "Test close" });
    f.store.transitionWork(work.workId, "hibernated");
    assert.equal(JSON.parse(await action()).status, disposition);
    assert.equal(f.store.getWork(work.workId)?.status, disposition);
  }
  const explicit = f.store.createWork({ workId: "stop_explicit", repo: repo.repository, channelId: "900", objective: "Test explicit stop" });
  f.store.transitionWork(explicit.workId, "hibernated");
  assert.equal(JSON.parse(await f.plane.command("stop", "stop_explicit", actor)).status, "stopped");
  assert.equal(f.store.getWork("stop_explicit")?.status, "stopped");
  assert.match(await f.runTool("close_work_lease", { disposition: "done" }, { ...actor, channelId: "901" }), /无权操作/);
  assert.deepEqual(f.calls.executor, ["stop tool handed_off", "stop close done", "stop close_handoff handed_off", "stop stop done", "stop stop_handoff handed_off", "stop stop_explicit stopped"]);
});

test("stepped result and gate cards keep their complete redacted details without running the model", async context => {
  const f = fixture(context);
  const work = f.store.createWork({ workId: "w_stepped", repo: repo.repository, channelId: "903", objective: "Run step" });
  f.store.updateWork(work.workId, { currentStepSeq: 1, consumedStepSeq: 1 });
  f.store.transitionWork(work.workId, "idle_warm");
  const event = { workId: work.workId, status: "idle_warm", stepSeq: 1, summary: `First line\nSecond line ${secret}`,
    reason: null, artifacts: ["docs/receipt.md", `note ${secret}`] } as const;
  f.store.appendHandoffEvent({ channelId: work.channelId, repo: work.repo, workId: work.workId, kind: "step_completed", stepSeq: 1, payload: event.summary });
  await f.plane.onWorkUpdate(event);
  await f.plane.onWorkUpdate(event);
  const [card, replay] = f.calls.sends;
  assert.equal(card?.channelId, "903");
  assert.equal(card?.content, "### [owner/project] 第 1 步 · 热待命\n可继续派发任务，空闲 20 分钟后自动休眠。不再继续时，点「关闭并回收」结束租约并清理干净的工作树，或点「移交人工」保留现场。\nFirst line\nSecond line [REDACTED]\n**产物**\n- docs/receipt.md\n- note [REDACTED]\n-# 工作 `w_stepped`");
  assert.match((card!.options as { nonce: string }).nonce, /^[a-f0-9]{24}$/);
  assert.deepEqual(replay, card);
  assert.deepEqual(f.store.listHandoffEventsAfter("903").map(item => item.kind), ["step_completed"]);

  const gate = f.store.openGate({ workId: work.workId, channelId: "903", kind: "approval", title: "Continue?", payload: "fixture" });
  f.store.appendHandoffEvent({ channelId: "903", repo: work.repo, workId: work.workId, kind: "gate_opened", stepSeq: 1, payload: gate.title });
  await f.plane.presentGate({ gate, work: f.store.getWork(work.workId)! });
  const topic = { ...actor, channelId: "903" };
  await f.plane.command("gate", `${gate.gateId} approve ${secret}`, topic);
  await f.plane.command("gate", `${gate.gateId} approve ${secret}`, topic);
  assert.deepEqual(f.calls.executor, ["resumeAfterGate w_stepped"]);
  assert.deepEqual(f.calls.memory, []);
  const handoffs = f.store.listHandoffEventsAfter("903");
  assert.deepEqual(handoffs.map(item => [item.kind, item.stepSeq]), [["step_completed", 1], ["gate_opened", 1], ["gate_decided", 1]]);
  assert.equal(JSON.parse(handoffs[2]!.payloadRedacted).note, "[REDACTED]");
});

for (const scenario of ["ops", "other repo", "ops fallback"] as const) {
  test(`same-day policy reload from a repo topic to ${scenario} isolates chat and reroutes GitHub`, async context => {
    const reboundRepo = scenario === "other repo" ? repoB.repository : null;
    const f = fixture(context);
    const stateDir = dirname(f.registryPath);
    const builtinConfigDir = join(stateDir, "config");
    const workflowDir = join(stateDir, "workflows");
    mkdirSync(builtinConfigDir);
    const instancePath = join(stateDir, "fixture.json");
    const repoRoot = join(stateDir, "repo-a");
    const otherRoot = join(stateDir, "repo-b");
    mkdirSync(workflowDir, { recursive: true });
    mkdirSync(repoRoot);
    mkdirSync(otherRoot);
    execFileSync("git", ["-C", otherRoot, "init", "-q", "-b", "main"]);
    writeFileSync(join(otherRoot, "shared.md"), "Repo B committed file\n");
    execFileSync("git", ["-C", otherRoot, "add", "shared.md"]);
    execFileSync("git", ["-C", otherRoot, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
      "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture baseline"]);
    const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    writeJson(join(builtinConfigDir, "control-plane.json"), {
      version: 1, discordPresentation: { mode: "channel", timezone: "UTC", hourlyThreads: { enabled: false } },
      webListener: { host: "127.0.0.1", port: 5432 }, relayTransport: "sse",
      transaction: { maxConcurrentTransactions: 2, leaseSeconds: 60, heartbeatSeconds: 15, dispatchTimeoutSeconds: 120 },
    });
    const topic = { ...actor, channelId: "123456789012345681" };
    const primary = "123456789012345679";
    const instance = {
      version: 1, stateDir, trustedRoots: [stateDir],
      githubApps: { executor: { ghProfile: "local-agent" }, reviewer: { ghProfile: "grok-bot" } },
      approverGroups: { operators: { discordUserIds: [actor.userId], githubUserIds: ["42"] } },
      relay: { baseUrl: "https://relay.example.test/", consumerId: "unit", secretRef: "env:FIXTURE_RELAY" },
      discord: { guildId: "123456789012345678", channelIds: { a: primary, b: "123456789012345680", topic: topic.channelId },
        secretRef: "env:FIXTURE_DISCORD" },
      magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "group/fake", secretRef: "env:FIXTURE_MAGPIE" }, web: {},
    };
    const writeWorkflow = (alias: string, repository: string, repoRoot: string, hasTopic: boolean) =>
      writeJson(join(workflowDir, `${alias}.json`), {
        version: 2, repository, repoRoot, baseBranch: "main", approval: { approverGroup: "operators", discord: true, github: true },
        serviceIdentity: { actorId: "fixture-bot", githubApp: "executor" }, routing: { defaultRoute: "notice" },
        discordChannels: [{ alias, role: "primary", allowCrossRepoRead: false }, ...(hasTopic ? [{ alias: "topic", role: "topic", allowCrossRepoRead: false }] : [])],
      });
    writeWorkflow("a", repo.repository, repoRoot, true);
    writeWorkflow("b", repoB.repository, otherRoot, false);
    writeJson(instancePath, instance);
    const policy = await PolicyProvider.create({ instancePath, registryPath: f.registryPath, builtinConfigDir,
      env: { FIXTURE_RELAY: "fixture-relay", FIXTURE_DISCORD: "fixture-discord", FIXTURE_MAGPIE: "fixture-magpie" } });
    const plane = new ControlPlane({ ...f.plane["deps"], policy });
    const post = (messageId: string, text: string) => plane.handleMessage({ ...topic, messageId, text, bot: false });
    f.setClock(new Date(2026, 0, 1, 5).getTime());
    await post("old-chat", "Repo A private topic history");
    const old = f.store.getActiveBucket(topic.channelId)!;
    assert.equal(old.repo, repo.repository);
    const work = f.store.createWork({ workId: "w_rebound_topic", repo: repo.repository, channelId: topic.channelId, objective: "Old lease" });
    f.store.transitionWork(work.workId, "done");
    const event: GitHubEvent = { id: "retry-after-reload", repository: repo.repository, type: "IssueCommentEvent",
      actor: "fixture", commentBody: `Follow up on ${work.workId}`, url: "https://github.com/owner/project/issues/1" };
    f.faults.discord = true;
    await assert.rejects(plane.onGitHubEvent(event), /fixture Discord unavailable/);
    f.faults.discord = false;
    assert.equal(f.store.listHandoffEventsAfter(topic.channelId).length, 1);

    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    f.onAsk(async () => {
      started.resolve();
      return release.promise;
    });
    const pending = post("old-in-flight", "Repo A in-flight prompt");
    await started.promise;
    const queued = post("old-queued", "Repo A queued-only details");
    try {
      if (scenario === "ops fallback") rmSync(join(workflowDir, "a.json"));
      else writeWorkflow("a", repo.repository, repoRoot, false);
      if (reboundRepo === null) writeJson(instancePath, { ...instance, discord: { ...instance.discord, opsChannels: { topic: { operatorGroup: "operators" } } } });
      else writeWorkflow("b", repoB.repository, otherRoot, true);
      await post("reload", "!reload");
      assert.match(f.calls.sends.at(-1)!.content, /^已重载配置/);
      await assert.rejects(f.runTool("dispatch_work_step", { intent: "Stale request" }, undefined, plane), /unauthorized/);
    } finally {
      release.resolve("Repo A in-flight answer");
      await Promise.all([pending, queued]);
      f.onAsk(undefined);
    }
    assert.equal(f.store.getBucketTurnByMessage(topic.channelId, "old-queued"), undefined, "old queued content never enters the new tenant's ledger");
    assert.equal(f.store.getActiveBucket(topic.channelId)?.bucketId, old.bucketId, "the queued request did not create a bucket");
    assert.match(f.calls.sends.at(-1)!.content, /^已重载配置/, "the previous tenant's pending answer was not posted");
    await post("new-chat", "Current binding conversation");
    assert.match(f.calls.sends.at(-1)!.content, /^回答 /);
    const current = f.store.getActiveBucket(topic.channelId)!;
    assert.equal(current.repo, reboundRepo);
    assert.equal(current.bucketId, `${old.bucketId}_r2`);
    assert.equal(current.carryoverSummary, null);
    assert.equal(current.prevBucketId, null);
    assert.deepEqual(f.calls.asks.map(ask => [ask.bucketId, ask.repo]),
      [[old.bucketId, repo.repository], [old.bucketId, repo.repository], [current.bucketId, reboundRepo]]);
    assert.match(f.store.getBucket(old.bucketId)!.closingSummary!, /Repo A private topic history/);
    await post("history-old", "!buckets private topic");
    assert.match(f.calls.sends.at(-1)!.content, /没有匹配/);
    await post("history-new", "!buckets Current binding");
    assert.match(f.calls.sends.at(-1)!.content, /Current binding conversation/);

    if (reboundRepo === null) {
      const read = await f.runTool("read_repo_at_ref", { repo: repoB.repository, mode: "file", target: "shared.md" }, topic, plane);
      assert.match(read, /Repo B committed file/);
      assert.match(await f.runTool("dispatch_work_step", { intent: "No repository writes" }, topic, plane), /绑定目标仓库的频道/);
      assert.deepEqual(f.calls.steps, []);
    }
    await plane.onGitHubEvent(event);
    await plane.onGitHubEvent({ ...event, id: "first-delivery-after-reload" });
    const fallbackChannel = scenario === "ops fallback" ? topic.channelId : primary;
    assert.deepEqual(f.calls.sends.slice(-2).map(send => send.channelId), [fallbackChannel, fallbackChannel]);
    const fallbackBucket = f.store.getActiveBucket(fallbackChannel)!;
    const targetBuckets = (channelId: string) => f.store.listHandoffEventsAfter(channelId).map(handoff => {
      assert.equal(handoff.repo, repo.repository);
      return JSON.parse(handoff.payloadRedacted).bucketId;
    });
    if (scenario === "ops fallback") {
      assert.deepEqual(targetBuckets(topic.channelId), [old.bucketId, current.bucketId, current.bucketId]);
    } else {
      assert.deepEqual(targetBuckets(topic.channelId), [old.bucketId], "the rebound channel receives no additional prior-repo events");
      assert.deepEqual(targetBuckets(primary), [fallbackBucket.bucketId, fallbackBucket.bucketId]);
    }
    const handoffKinds = f.store.listHandoffEventsAfter(topic.channelId).map(item => item.kind);

    const sent = f.calls.sends.length;
    const gate = f.store.openGate({ workId: work.workId, channelId: topic.channelId, kind: "approval", title: "Prior repo gate", payload: "fixture" });
    await plane.presentGate({ gate, work });
    await plane.onWorkUpdate({ workId: work.workId, status: "done", summary: "Prior repo completion", reason: null });
    assert.equal(f.calls.sends.length, sent, "prior repo lifecycle cards are not posted in the rebound channel");
    assert.deepEqual(f.store.listHandoffEventsAfter(topic.channelId).map(item => item.kind), [...handoffKinds, "gate_opened", "step_completed"]);
  });
}

for (const text of ["!close", "!stop handoff"]) {
  test(`queued ${text} cannot mutate the new tenant's lease`, async context => {
    const f = fixture(context);
    const topic = { ...actor, channelId: "903" };
    f.state.topicRepo = null;
    const work = f.store.createChannelLease({ ...topic, workId: "w_queued_command", repo: repo.repository, objective: "Fixture" });
    const start = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    f.onAsk(async () => { start.resolve(); return release.promise; });
    const chat = f.plane.handleMessage({ ...message("Hold the queue"), ...topic });
    await start.promise;
    const command = f.plane.handleMessage({ ...message(text), ...topic });
    f.state.topicRepo = repo.repository;
    release.resolve("Ops reply");
    await Promise.all([chat, command]);
    assert.equal(f.store.getWork(work.workId)?.status, work.status);
    assert.deepEqual(f.calls.executor, []);
    assert.deepEqual(f.calls.sends, []);
  });
}

for (const name of ["close", "gate", "gate button"]) {
  test(`in-flight ${name} does not reveal an old tenant result after rebind`, async context => {
    const f = fixture(context);
    const topic = { ...actor, channelId: "903" };
    const work = f.store.createChannelLease({ ...topic, workId: "w_pending_command", repo: repo.repository, objective: "Fixture" });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const executor = f.plane["deps"].executor;
    const stop = executor.stop.bind(executor);
    const resume = executor.resume.bind(executor);
    executor.stop = async (...args) => { started.resolve(); await release.promise; return stop(...args); };
    executor.resume = async (...args) => { started.resolve(); await release.promise; return resume(...args); };
    const gate = name !== "close" ? f.store.openGate({ workId: work.workId, channelId: topic.channelId,
      kind: "approval", title: "Old tenant gate title", payload: "fixture" }) : undefined;
    const text = gate ? `!gate ${gate.gateId} approve old-tenant-note` : "!close";
    const handling = name === "gate button" ? f.plane.onButton({ ...topic, customId: f.plane.gateButtonId(gate!.gateId, 0) })
      : f.plane.handleMessage({ ...message(text), ...topic });
    await started.promise;
    f.state.topicRepo = repoB.repository;
    release.resolve();
    if (name === "gate button") assert.equal(await handling, "");
    else await handling;
    assert.deepEqual(f.calls.sends, []);
    if (gate) assert.equal(f.store.getGate(gate.gateId)?.status, "approved");
    else assert.equal(f.store.getWork(work.workId)?.status, "done");
  });
}

for (const legacy of [false, true]) {
  test(`multi-route GitHub retry tracks each bucket (${legacy ? "legacy plan" : "current plan"})`, async context => {
    const f = fixture(context);
    const topic = "903";
    const work = f.store.createWork({ workId: "w_rerouted", repo: repo.repository, channelId: topic, objective: "Fixture" });
    f.store.transitionWork(work.workId, "done");
    const event: GitHubEvent = { id: "rerouted", repository: repo.repository, type: "IssueCommentEvent", actor: "fixture",
      commentBody: work.workId, url: "https://github.com/owner/project/issues/1" };
    const deliveryId = `${event.repository}:${event.type}:${event.id}`;
    const key = `github_delivery:${deliveryId}`;
    f.faults.discord = true;
    await assert.rejects(f.plane.onGitHubEvent(event), /fixture Discord unavailable/);
    const first = f.store.getActiveBucket(topic)!;
    if (legacy) {
      f.store.db.prepare("UPDATE handoff_events SET payload_redacted = json_remove(payload_redacted, '$.targetRepo') WHERE channel_id = ?").run(topic);
      f.store.setRuntimeMeta(key, { workers: [], delivered: [`handoff:${topic}`], channelId: topic, workId: work.workId });
    }
    await assert.rejects(f.plane.onGitHubEvent(event), /fixture Discord unavailable/);
    assert.equal(f.store.listHandoffEventsAfter(topic).length, 1, "same bucket stays idempotent");
    f.state.topicRepo = null;
    await assert.rejects(f.plane.onGitHubEvent(event), /fixture Discord unavailable/);
    assert.equal(f.store.listHandoffEventsAfter(repo.channelId).length, 1);
    f.state.repos.delete(repo.repository);
    f.state.primaryBound = false;
    f.plane["deps"].discord.opsChannelId = topic;
    const ops = f.store.ensureActiveBucket({ channelId: topic, repo: null, bucketDate: first.bucketDate }).bucket;
    if (legacy) f.store.setRuntimeMeta(key, { workers: [], delivered: [`handoff:${topic}`, `handoff:${repo.channelId}`],
      channelId: repo.channelId, workId: work.workId });
    await assert.rejects(f.plane.onGitHubEvent(event), /fixture Discord unavailable/);
    await assert.rejects(f.plane.onGitHubEvent(event), /fixture Discord unavailable/);
    const payloads = f.store.listHandoffEventsAfter(topic).map(item => JSON.parse(item.payloadRedacted));
    assert.deepEqual(payloads.map(payload => [payload.bucketId, payload.targetRepo]), [[first.bucketId, legacy ? undefined : repo.repository], [ops.bucketId, null]]);
    const plan = f.store.getRuntimeMeta<{ delivered: string[]; triageBuckets: Record<string, string> }>(key);
    assert.ok(plan?.delivered.includes(`handoff:${topic}:ops`));
    assert.equal(plan?.triageBuckets[`handoff:${topic}:ops`], ops.bucketId);
    f.faults.discord = false;
    await f.plane.onGitHubEvent(event);
    assert.equal(f.calls.sends.at(-1)?.channelId, topic);
    assert.equal(f.store.listHandoffEventsAfter(topic).length, 2);
  });
}

test("a late PR branch event reaches the originating topic's day-two bucket once without waking hibernated work", async context => {
  const f = fixture(context);
  const topic = { ...message("Day one discussion"), channelId: "903" };
  f.setClock(new Date(2026, 0, 1, 4).getTime());
  await f.plane.handleMessage(topic);
  const before = f.store.getActiveBucket("903")!;
  const work = f.store.createWork({ workId: "w_topic", repo: repo.repository, channelId: "903", objective: "Open PR" });
  f.store.updateWork(work.workId, { branchName: "durable/topic", currentStepSeq: 1, consumedStepSeq: 1 });
  f.store.transitionWork(work.workId, "hibernated");
  const event: GitHubEvent = { id: "late-pr", repository: repo.repository, type: "PullRequestEvent", action: "closed", ref: "refs/heads/durable/topic",
    actor: "someone", url: "https://github.com/owner/project/pull/9", number: 9, title: `Merged ${secret}` };
  f.setClock(new Date(2026, 0, 2, 4).getTime());
  f.faults.discord = true;
  await assert.rejects(f.plane.onGitHubEvent(event), /fixture Discord unavailable/);
  const active = f.store.getActiveBucket("903")!;
  assert.equal(active.bucketDate, "2026-01-02");
  assert.equal(active.prevBucketId, before.bucketId);
  f.faults.discord = false;
  await f.plane.onGitHubEvent(event);
  await f.plane.onGitHubEvent(event);
  assert.equal(f.calls.sends.length, 2);
  assert.equal(f.calls.sends[1]?.channelId, "903");
  assert.match(f.calls.sends[1]!.content, /Merged \[REDACTED\]/);
  assert.deepEqual(f.calls.executor, []);
  assert.deepEqual(f.calls.inventory, []);
  assert.equal(f.store.getActiveBucket("900"), undefined);
  const handoffs = f.store.listHandoffEventsAfter("903");
  assert.deepEqual(handoffs.map(item => [item.kind, item.workId]), [["github_digest", work.workId]]);
  assert.equal(JSON.parse(handoffs[0]!.payloadRedacted).bucketId, active.bucketId);
  await f.plane.onGitHubEvent({ ...event, id: "late-triage", route: "agent", ref: "durable/topic" });
  f.setClock(new Date(2026, 0, 2, 4, 1).getTime());
  await f.plane.flushGitHubDigests();
  assert.match(f.calls.memory.at(-1)!, /^triage 903 只读分流/);
  assert.equal(f.calls.edits.at(-1)!.messageId, "m2");
  assert.ok(f.calls.edits.at(-1)!.message.previewText!.includes("分流 [REDACTED]"));
  assert.deepEqual(f.calls.executor, []);

  const live = f.store.createWork({ workId: "w_live", repo: repo.repository, channelId: "903", objective: "Live work" });
  f.store.updateWork(live.workId, { branchName: "durable/topic", currentStepSeq: 1, consumedStepSeq: 1 });
  f.store.transitionWork(live.workId, "idle_warm");
  const sentBefore = f.calls.sends.length;
  await f.plane.onGitHubEvent({ ...event, id: "live-pr", route: "agent" });
  f.setClock(new Date(2026, 0, 2, 4, 2).getTime());
  await f.plane.flushGitHubDigests();
  assert.deepEqual(f.calls.executor, ["deliverLiveExternal w_live"]);
  assert.equal(f.calls.sends.length, sentBefore, "worker absorbed the event");
  assert.equal(f.store.listHandoffEventsAfter("903").at(-1)?.workId, live.workId);
});

test("approval strings fail closed and custom wording requires explicit semantics", async context => {
  const f = fixture(context);
  const work = f.store.createWork({ workId: "w_yes_no", repo: repo.repository, channelId: "900", objective: "Decide" });
  for (const [option, expected] of [
    ["Continue monitoring; don't deploy", "rejected"], ["No", "rejected"], ["Okay for discussion", "rejected"],
    ["Approve", "approved"], ["Yes", "approved"], ["确认", "approved"], ["确认后不要部署", "rejected"],
    [{ label: "Use plan B", decision: "approved" }, "approved"], [{ label: "Start a new review", decision: "rejected" }, "rejected"],
  ] as const) {
    const gate = f.store.openGate({ workId: work.workId, channelId: "900", kind: "approval", title: "Continue?", payload: "fixture", options: [option] });
    await f.plane.command("gate", `${gate.gateId} 1`, actor);
    assert.equal(f.store.getGate(gate.gateId)?.status, expected, JSON.stringify(option));
  }
  assert.equal(f.store.listFrictions({ kind: "gate_rejected", workId: work.workId }).length, 5);
});

test("structured gate decisions are visible in card text, truncated buttons and the gate listing", async context => {
  const f = fixture(context);
  const longLabel = "Hold " + "x".repeat(90);
  const parsed = validateReceiptGate({ kind: "approval", title: "Review options", payload: "fixture",
    options: [{ label: "Keep monitoring", decision: "approved" }, { label: longLabel, decision: "rejected" }] });
  assert.ok(parsed.ok);
  const work = f.store.createWork({ workId: "w_visible_decision", repo: repo.repository, channelId: "900", objective: "Decide" });
  const gate = f.store.openGate({ ...parsed.gate, workId: work.workId, channelId: work.channelId });
  await f.plane.presentGate({ gate, work });
  const message = f.calls.sends[0]!;
  const optionsLine = `1. 批准 · Keep monitoring\n2. 拒绝 · ${longLabel}`;
  assert.ok(message.content.includes(optionsLine), message.content);
  assert.ok((await f.plane.command("gates", "", actor)).includes(optionsLine));
  const buttons = message.buttons!;
  assert.equal(buttons[0]?.label, "批准 · Keep monitoring");
  assert.equal(buttons[1]?.label?.length, 34);
  assert.equal(buttons[1]?.label, `拒绝 · ${longLabel}`.slice(0, 33) + "…");
});

test("a failed worker delivery retries, and permanent skips are never journaled as delivered", async context => {
  const f = fixture(context);
  f.store.createWork({ workId: "w_target", repo: repo.repository, channelId: "900", objective: "Fixture" });
  f.store.createWork({ workId: "w_second", repo: repo.repository, channelId: "900", objective: "Fixture" });
  const comment: GitHubEvent = { repository: repo.repository, id: "rev2-skip", type: "IssueCommentEvent", url: "https://github.com/owner/project/issues/1",
    actor: "fixture", commentBody: "See w_target and w_second" };
  const deliveryId = "owner/project:IssueCommentEvent:rev2-skip";
  const key = `github_delivery:${deliveryId}`;
  f.faults.workerOutcome = "failed";
  await assert.rejects(f.plane.onGitHubEvent(comment), /github_worker_delivery_pending/);
  const handoffTarget = `handoff:900:repo:${repo.repository}`;
  const initialPlan = f.store.getRuntimeMeta<{ delivered: string[]; triageBuckets: Record<string, string> }>(key);
  assert.deepEqual(initialPlan?.delivered, [handoffTarget]);
  assert.equal(initialPlan?.triageBuckets[handoffTarget], f.store.getActiveBucket("900")!.bucketId);
  assert.equal(f.store.getEventCursor("github-events", deliveryId), undefined);
  f.faults.workerOutcome = "ignored_terminal";
  f.faults.discord = true;
  await assert.rejects(f.plane.onGitHubEvent(comment), /fixture Discord unavailable/);
  const plan = f.store.getRuntimeMeta<{ delivered: string[]; skipped: string[] }>(key);
  assert.deepEqual(plan?.delivered, [handoffTarget]);
  assert.deepEqual(new Set(plan?.skipped), new Set(["worker:w_target", "worker:w_second"]));
  const sends = f.calls.executor.length;
  f.faults.discord = false;
  await f.plane.onGitHubEvent(comment);
  assert.equal(f.calls.executor.length, sends);
  assert.ok(f.store.getEventCursor("github-events", deliveryId));
});


test("a posted deployment card is journaled before posting and settles an already-offered replay without a failure", async context => {
  const f = fixture(context);
  f.state.repos.set(self.repository, self);
  f.faults.deployAck = true;
  const merged: GitHubEvent = { id: "rev2-crash", repository: self.repository, type: "PullRequestEvent", action: "closed", merged: true,
    number: 7, url: "https://github.com/owner/discord-bot/pull/7", mergedById: "7", headSha: "c".repeat(40), baseBranch: "main" };
  await assert.rejects(f.plane.onGitHubEvent(merged), /crash after Discord ack/);
  const [pending] = f.store.listOpenGates();
  assert.equal(pending?.kind, "self_deploy");
  assert.equal(pending?.messageId, null);
  assert.equal(JSON.parse(pending!.redactedPayload).nonce, "fake-deploy-nonce");
  assert.equal(f.store.getEventCursor("github-events", `${self.repository}:PullRequestEvent:rev2-crash`), undefined);
  f.faults.deployAck = false;
  await f.plane.onGitHubEvent(merged);
  assert.equal(f.store.listOpenGates().length, 1);
  assert.equal(f.store.getGate(pending!.gateId)?.messageId, "deploy-fixture-msg");
  assert.deepEqual(f.store.listFrictions(), []);
  assert.equal(f.calls.executor.length, 1);
  assert.ok(f.store.getEventCursor("github-events", `${self.repository}:PullRequestEvent:rev2-crash`));
});


test("a Discord deployment acknowledgment updates an expired gate without reopening it", async context => {
  const f = fixture(context);
  f.state.repos.set(self.repository, self);
  f.faults.expireDeployGate = true;
  const merged: GitHubEvent = { id: "rev3-expiry", repository: self.repository, type: "PullRequestEvent", action: "closed", merged: true,
    number: 8, url: "https://github.com/owner/discord-bot/pull/8", mergedById: "7", headSha: "d".repeat(40), baseBranch: "main" };
  await f.plane.onGitHubEvent(merged);
  const record = f.store.db.prepare("SELECT status, message_id, decided_at, expires_at FROM gates WHERE kind = 'self_deploy'").get();
  assert.equal(record?.status, "expired");
  assert.equal(record?.message_id, "deploy-fixture-msg");
  assert.equal(record?.expires_at, "2026-01-01T00:05:00.000Z");
  assert.equal(record?.decided_at, record?.expires_at);
  assert.deepEqual(f.store.listOpenGates(), []);
});

test("composed ControlPlane and HerdrExecutor record one gate_decided and never launch legacy terminals on GitHub events", async context => {
  const f = fixture(context);
  const stateDir = dirname(f.registryPath);
  const repoRoot = join(stateDir, "real-repo");
  mkdirSync(repoRoot, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" });
  git("init", "-qb", "main");
  writeFileSync(join(repoRoot, "README.md"), "hello\n");
  git("add", "README.md");
  git("-c", "user.name=Fixture", "-c", "user.email=f@example.test", "commit", "-qm", "init");

  f.state.repos.set(repo.repository, { ...repo, repoRoot });
  const hcCalls: (readonly string[])[] = [];
  const terminals = new Map<string, { address: string; name: string; cwd: string; state: string; status: string }>();
  const policy = {
    ...f.plane["deps"].policy,
    current: () => ({
      ...f.plane["deps"].policy.current(),
      trustedRoots: [stateDir, realpathSync(stateDir)],
      herdr: { piBin: "pi", readyTimeoutMs: 500, pollIntervalMs: 1 },
    }),
  };
  const executor = new HerdrExecutor({
    stateDir,
    store: f.store,
    policy: policy as unknown as PolicyProvider,
    readyTimeoutMs: 500,
    readyPollMs: 1,
    worktrees: {
      path: (_r: string, _b: string | null, workId: string) => {
        const dir = join(stateDir, "wt", workId);
        mkdirSync(dir, { recursive: true });
        return dir;
      },
      async ensure(_r, _b, _workId, workspace) {
        mkdirSync(workspace, { recursive: true });
      },
      async cleanup() { return { status: "removed" }; },
      async inspectCleanliness() { return "clean"; },
    },
    hcExec: async args => {
      hcCalls.push(args);
      if (args[0] === "ls") return JSON.stringify({ terminals: [...terminals.values()] });
      if (args[0] === "run") {
        const cwd = args[args.indexOf("--cwd") + 1]!;
        const nameIdx = args.indexOf("--name");
        const name = nameIdx >= 0 ? args[nameIdx + 1]! : "t1";
        terminals.set("t1", { address: "t1", name, cwd, state: "live", status: "idle" });
        return JSON.stringify({ address: "t1" });
      }
      if (args[0] === "get") {
        const t = terminals.get(args[1]!);
        return JSON.stringify(t ? { ...t, status: { state: "idle" }, agent: "pi" } : { state: "finished" });
      }
      if (args[0] === "send") {
        const work = f.store.listWorks()[0]!;
        const step = Number(/^## Current step: workId=\S+ stepSeq=(\d+)$/m.exec(args[2]!)?.[1]);
        const path = /^receiptPath=(.+)$/m.exec(args[2]!)?.[1];
        assert.equal(step, work.currentStepSeq);
        assert.ok(path && path.endsWith(`/receipts/step-${step}.json`));
        assert.equal(path, work.receiptPath);
        assert.ok(args[2]!.includes(`workId=${work.workId}`));
        assert.ok(args[2]!.includes(`contextPath=${f.store.getWorkStep(work.workId, step)!.contextPath}`));
        assert.match(args[2]!, /Prior receipts.*read-only.*Do not overwrite/);
        writeFileSync(path, JSON.stringify(step === 1
          ? { version: 2, workId: work.workId, stepSeq: step, status: "blocked", summary: "need approval",
              gate: { kind: "approval", title: "Approve step", payload: { step }, options: [{ label: "Yes", decision: "approved" }] } }
          : { version: 2, workId: work.workId, stepSeq: step, status: "completed", summary: "resumed ok" }));
        return "{}";
      }
      return "{}";
    },
  });

  const plane = new ControlPlane({ ...f.plane["deps"], executor });
  const work = f.store.createWork({ workId: "w_step", repo: repo.repository, channelId: "900", objective: "stepped" });
  f.store.updateWork(work.workId, { branchName: worktreeBranch(work.workId) });
  const step1 = await executor.dispatchStep({ workId: work.workId, intentRedacted: "step 1", contextMarkdown: "ctx" });
  assert.equal(step1.outcome === "sent" ? "sent" : ("reason" in step1 ? step1.reason : step1.outcome), "sent");
  const inspected = await executor.inspectOne(work.workId);
  assert.equal(inspected.state, "blocked");
  const [gate] = f.store.listOpenGates(work.workId);
  assert.ok(gate);

  await plane.decideGate(gate.gateId, "Yes", "", approver, "900");
  await plane.decideGate(gate.gateId, "Yes", "", approver, "900");
  assert.equal(f.store.getWork(work.workId)?.currentStepSeq, 2);
  assert.equal(hcCalls.filter(([command]) => command === "send").length, 2);
  assert.equal((await executor.inspectOne(work.workId)).state, "idle_warm");
  assert.equal(f.store.getWork(work.workId)?.consumedStepSeq, 2);
  const decisions = f.store.listHandoffEventsAfter("900").filter(e => e.kind === "gate_decided");
  assert.equal(decisions.length, 1, "single gate decision must journal gate_decided strictly once");

  // Legacy running work without a live terminal must never trigger hc run on late GitHub events
  const runsBefore = hcCalls.filter(c => c[0] === "run").length;
  f.store.createWork({ workId: "w_legacy", repo: repo.repository, channelId: "900", objective: "legacy" });
  await plane.onGitHubEvent({ id: "lg1", type: "IssueCommentEvent", action: "created", repository: repo.repository, url: "https://github.com/owner/project/issues/1", route: "notice", commentBody: "ping w_legacy" });
  await plane.onGitHubEvent({ id: "lg2", type: "IssueCommentEvent", action: "created", repository: repo.repository, url: "https://github.com/owner/project/issues/1", route: "agent", commentBody: "ping w_legacy" });
  assert.equal(hcCalls.filter(c => c[0] === "run").length, runsBefore, "GitHub events must never launch missing legacy terminals");
});

test("late workId mention routes to originating channel even after 100 newer works", async context => {
  const f = fixture(context);
  f.store.createWork({ workId: "w_topic", channelId: "903", repo: repo.repository, objective: "topic work" });
  f.store.transitionWork("w_topic", "done");
  for (let i = 0; i < 105; i++) {
    f.advanceClock();
    f.store.createWork({ workId: `new_${i}`, channelId: "900", repo: repo.repository, objective: "later" });
  }
  await f.plane.onGitHubEvent({
    id: "late-105", type: "IssueCommentEvent", action: "created", repository: repo.repository, url: "https://github.com/owner/project/issues/1", route: "notice",
    commentBody: "Review for w_topic", at: "2026-01-02T12:00:00Z",
  });
  assert.equal(f.calls.sends.at(-1)?.channelId, "903");
  assert.equal(f.store.listHandoffEventsAfter("903", 0).at(-1)?.workId, "w_topic");
});

test("dispatch_work_step paginates past 200 unprojected turns and preserves all turns", async context => {
  const f = fixture(context);
  const { bucket } = f.store.ensureActiveBucket({ channelId: "900", repo: repo.repository, bucketDate: "2026-01-01" });
  for (let i = 1; i <= 201; i++) {
    f.store.recordBucketTurn({
      bucketId: bucket.bucketId, channelId: "900", repo: repo.repository, discordMessageId: `m_${i}`, actorId: approver, prompt: `turn-${i}`,
    });
  }
  const dispatched = JSON.parse(await f.runTool("dispatch_work_step", { intent: "execute" }));
  assert.equal(dispatched.ok, true);
  assert.ok(f.calls.steps[0]?.contextMarkdown.includes("turn-1"), "earliest turn 1 must be preserved in contextMarkdown");
  assert.ok(f.calls.steps[0]?.contextMarkdown.includes("turn-201"), "newest turn 201 must be included in contextMarkdown");
  assert.equal(f.store.getWork(dispatched.workId)?.lastProjectedTurnSeq, 201);
});

test("dispatch_work_step retains all 61 unprojected turns without dropping early requirements", async context => {
  const f = fixture(context);
  const { bucket } = f.store.ensureActiveBucket({ channelId: "900", repo: repo.repository, bucketDate: "2026-01-01" });
  for (let i = 1; i <= 61; i++) {
    f.store.recordBucketTurn({
      bucketId: bucket.bucketId, channelId: "900", repo: repo.repository, discordMessageId: `req_${i}`, actorId: approver,
      prompt: i === 1 ? "Keep the CSV export" : `note ${i}`,
    });
  }
  const dispatched = JSON.parse(await f.runTool("dispatch_work_step", { intent: "implement these requirements" }));
  assert.equal(dispatched.ok, true);
  assert.ok(f.calls.steps[0]?.contextMarkdown.includes("Keep the CSV export"), "turn 1 requirement must be included");
  assert.ok(f.calls.steps[0]?.contextMarkdown.includes("note 61"), "turn 61 note must be included");
  assert.equal(f.store.getWork(dispatched.workId)?.lastProjectedTurnSeq, 61);
});
