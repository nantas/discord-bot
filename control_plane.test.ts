import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { ControlStore } from "./control_store.ts";
import { ComponentType, type APIButtonComponentWithCustomId } from "discord.js";
import { assertValidV2Message } from "./discord_cards.ts";
import type { ControlDiscordPort, ControlPlaneDeps } from "./control_plane.ts";
import { ControlPlane } from "./control_plane.ts";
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

function fixture(context: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), "control-plane-"));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const store = new ControlStore(stateDir, { knownSecrets: () => [secret], now: () => clock });
  context.after(() => store.close());
  const registryPath = join(stateDir, "repo_registry.json");
  const state = { reloads: 0, approverGroup: "ops", allowCrossRepoRead: false, primaryBound: true, topicRepo: repo.repository as string | null,
    repos: new Map([[repo.repository, repo as (typeof repo | typeof self)]]) };
  const current = () => ({ loadedAt: "2026-01-01T00:00:00.000Z", registryPath, repos: state.repos, excludedAuthors: ["self-bot"],
    trustedRoots: [stateDir], discord: { channelIds: { main: "900" } }, selfDeploy: { repoPath: "/example/bot", operatorGroup: "ops" }, knownSecrets: [secret],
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
    const common = { channelId, alias: channelId, triggerMode: "all_authorized" as const, dailyCutoffHourLocal: 4 };
    if (channelId === "901" || (channelId === "903" && state.topicRepo === null)) return { ...common, kind: "ops", operatorGroup: "ops" };
    if (!["900", "902", "903"].includes(channelId) || (channelId === "900" && !state.primaryBound)) return undefined;
    const repository = channelId === "902" ? repoB.repository : channelId === "903" ? state.topicRepo! : repo.repository;
    return { ...common, kind: "repo", repo: repository, role: channelId === "903" ? "topic" : "primary", allowCrossRepoRead: state.allowCrossRepoRead,
      approverGroup: state.repos.get(repository)?.approverGroup ?? "none" };
  };
  const policy = { current, isDiscordApprover, isGithubApprover: (userId: string) => userId === "7",
    resolveChannelBinding, resolvePrimaryChannelForRepo: (repository: string) => resolveChannelBinding(state.repos.get(repository)?.channelId ?? ""),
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
    reload: async () => { state.reloads++; return { ok: true, reloadedAt: "2026-01-02T00:00:00.000Z", policy: current() }; },
    knownSecrets: () => [secret] } as unknown as PolicyProvider;
  const faults = { discord: false, deployAck: false, expireDeployGate: false, workerOutcome: "sent" as "sent" | "failed" | "not_found" | "ignored_terminal", stepPending: false };
  const calls = { executor: [] as string[], sends: [] as { channelId: string; content: string; options?: unknown; buttons?: APIButtonComponentWithCustomId[] }[], memory: [] as string[],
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
  const discord: ControlDiscordPort = { opsChannelId: "901", async edit() { assert.fail("unexpected edit"); }, async send(channelId, message, options) {
    if (faults.discord) throw new Error("fixture Discord unavailable");
    if (message.kind === "text") calls.sends.push({ channelId, content: message.content, options });
    else {
      assertValidV2Message(message);
      const buttons = message.components.flatMap(part => part.type === ComponentType.Container ? part.components.flatMap(row =>
        row.type === ComponentType.ActionRow ? row.components.filter((item): item is APIButtonComponentWithCustomId => item.type === ComponentType.Button && "custom_id" in item) : []) : []);
      calls.sends.push({ channelId, content: message.previewText!, options, buttons });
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
  const plane = new ControlPlane({ store, policy, executor, discord, memory: () => memory, deploy,
    hcExec: async args => { calls.inventory.push(args); return '{"terminals":[{"address":"t1","state":"live","name":"bot-x"}]}'; },
    health: () => ({ ready: true, token: secret }), now: () => clock, shutdown: new AbortController() });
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
  return { plane, store, calls, registryPath, state, faults, tools, runTool,
    onAsk: (handler: typeof onAsk) => { onAsk = handler; }, setClock: (time: number) => { clock = time; },
    reloads: () => state.reloads, advanceClock: () => { clock += 1_000; } };
}

const actor = { channelId: "900", userId: approver };
const outsiderActor = { channelId: "900", userId: outsider };
const message = (text: string, userId = approver) => ({ channelId: "900", userId, messageId: "m1", text, bot: false });

test("operator commands are deterministic redacted tables, and every command needs an approver", async context => {
  const f = fixture(context);
  for (const name of ["status", "works", "gates", "frictions", "reload", "repos", "buckets", "close", "start", "send", "stop", "gate", "deploy", "bogus"]) {
    assert.equal(await f.plane.command(name, "", outsiderActor), "该账号无权执行控制面命令。", name);
  }
  assert.equal(f.reloads(), 0, "an unauthorized /reload never touches the policy");
  f.store.createWork({ workId: "w_abc123", repo: repo.repository, channelId: "900", objective: `Fix login ${secret}`, requesterId: approver });
  assert.match(await f.plane.command("status", "", actor),
    /^控制面：策略加载于 2026-01-01T00:00:00\.000Z，仓库 1 个\n活跃工作 1 · 待确认 0 · 未决效应 0\n健康：\{"ready":true,"token":?\[REDACTED\]\}$/);
  assert.equal(await f.plane.command("works", "", actor), "• `w_abc123` [owner/project] 运行中 · Fix login [REDACTED]");
  assert.equal(await f.plane.command("gates", "", actor), "没有待确认事项。");
  assert.equal(await f.plane.command("frictions", "", actor), "没有记录到摩擦。");
  assert.equal(await f.plane.command("reload", "", actor), "已重载配置（2026-01-02T00:00:00.000Z）：仓库 1 个。");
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

test("/repos manages the registry through repo_registry.ts and reloads the live policy", async context => {
  const f = fixture(context);
  const checkout = mkdtempSync(join(tmpdir(), "registry-checkout-"));
  context.after(() => rmSync(checkout, { recursive: true, force: true }));
  assert.equal(await f.plane.command("repos", "", actor), "用法：`/repos list|add <id> <path>|update <id> <path>|enable <id>|disable <id>|remove <id>`");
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
  assert.equal(f.reloads(), 1, "only the global operator's list reloaded policy");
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
  assert.match(card.content, /^### 需要确认 · Deploy \[REDACTED\]\?'\n-# 工作 `w_gate` · 门禁 `g_[a-f0-9]{32}` · 校验 `[a-f0-9]{16}`\n\{"question":"Ship it\?","options":\["Ship now","Hold","key=\[REDACTED\]"\]\}\n/);
  assert.match(card.content, /1\. Ship now\n2\. Hold\n3\. key=\[REDACTED\]\n请选择一项，或回复 `\/gate g_[a-f0-9]{32} <序号\|选项> \[说明\]`。裁决前工作暂停。$/);
  const options = card.options as { nonce: string };
  assert.deepEqual(card.buttons?.map(button => [button.label, button.custom_id]), [["Ship now", `cpg:d:${gate.gateId}:0`], ["Hold", `cpg:d:${gate.gateId}:1`], ["key=[REDACTED]", `cpg:d:${gate.gateId}:2`]]);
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
  // The worker's objective keeps the verbatim title; the decision note is redacted before it leaves.
  assert.equal(f.calls.executor[0], `resume w_gate 确认 ${gate.gateId}「Deploy [REDACTED]?'」已被拒绝。决定：Hold。说明：hold [REDACTED] please。`);
  assert.equal(f.store.listFrictions({ kind: "gate_rejected" }).length, 1);
  assert.equal(await f.plane.onButton({ customId: `cpg:${gate.gateId}:1`, userId: approver, channelId: "900" }), `确认 \`${gate.gateId}\` 已拒绝：Hold`);
  assert.equal(f.calls.executor.length, 1, "a repeated click with the same decision is a replay, not a second delivery");
  const second = f.store.openGate({ workId: work.workId, channelId: "900", kind: "approval", title: "Again", payload: "text" });
  assert.equal(await f.plane.onButton({ customId: `cpg:${second.gateId}:0`, userId: approver, channelId: "900" }), `确认 \`${second.gateId}\` 已通过：approve`);
  assert.match(f.calls.executor[1]!, /^resume w_gate 确认 .*「Again」已通过。决定：approve。$/);
});

test("legacy work updates post directly and journal the redacted outcome", async context => {
  const f = fixture(context);
  const work = f.store.createWork({ workId: "w_done", repo: repo.repository, channelId: "900", objective: "ship" });
  f.store.transitionWork(work.workId, "done", { summary: `Done. token=${secret}` });
  await f.plane.onWorkUpdate({ workId: work.workId, status: "done", summary: `Done. token=${secret}`, reason: null });
  assert.equal(f.calls.sends[0]!.content, "**工作 `w_done`** · [owner/project] · 已完成\nDone. token=[REDACTED]");
  assert.deepEqual(f.calls.memory, []);
  const handoffs = f.store.listHandoffEventsAfter("900");
  assert.equal(handoffs[0]?.kind, "step_completed");
  assert.match(handoffs[0]!.payloadRedacted, /Done. token=\[REDACTED\]/);
  await f.plane.onWorkUpdate({ workId: "w_missing", status: "failed", summary: null, reason: "herdr_dead" });
  assert.equal(f.calls.sends.length, 1, "an unknown work has no channel to post to");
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
  assert.equal(f.calls.sends.length, 2, "unmatched agent route posts the read-only triage result");
  assert.match(f.calls.memory[0]!, /triage 900 只读分流/);
  assert.equal(f.calls.executor.length, 1, "an agent-routed event that names no work reaches no worker");
  await f.plane.onGitHubEvent({ ...comment, id: "c4", route: "agent" });
  assert.equal(f.calls.executor.length, 2, "an agent-routed event that names a work still reaches that worker");
  assert.equal(f.calls.sends.length, 2);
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
  assert.deepEqual(view.works[0], { workId: "w_fleet", repo: repo.repository, channelId: "900", inCurrentChannel: false, branchName: "durable/fixture",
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
  assert.match(await f.plane.command("status", "", actor), /活跃工作/);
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
  assert.equal(card?.content, "**工作 `w_stepped`** · [owner/project] · Step 1 · 热待命（空闲 20m 后休眠）\nFirst line\nSecond line [REDACTED]\n产物\n- docs/receipt.md\n- note [REDACTED]");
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
    const workflowDir = join(builtinConfigDir, "workflows");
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
  assert.deepEqual(handoffs.map(item => [item.kind, item.workId]), [["late_github_event", work.workId]]);
  assert.equal(JSON.parse(handoffs[0]!.payloadRedacted).bucketId, active.bucketId);
  await f.plane.onGitHubEvent({ ...event, id: "late-triage", route: "agent", ref: "durable/topic" });
  assert.match(f.calls.memory.at(-1)!, /^triage 903 只读分流/);
  assert.equal(f.calls.sends.at(-1)!.content, "分流 [REDACTED]");
  assert.deepEqual(f.calls.executor, []);

  const live = f.store.createWork({ workId: "w_live", repo: repo.repository, channelId: "903", objective: "Live work" });
  f.store.updateWork(live.workId, { branchName: "durable/topic", currentStepSeq: 1, consumedStepSeq: 1 });
  f.store.transitionWork(live.workId, "idle_warm");
  const sentBefore = f.calls.sends.length;
  await f.plane.onGitHubEvent({ ...event, id: "live-pr", route: "agent" });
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
  const optionsLine = `选项：1=[批准] Keep monitoring / 2=[拒绝] ${longLabel}`;
  assert.ok(message.content.includes(`1. [批准] Keep monitoring\n2. [拒绝] ${longLabel}`), message.content);
  assert.ok((await f.plane.command("gates", "", actor)).includes(optionsLine));
  const buttons = message.buttons!;
  assert.equal(buttons[0]?.label, "[批准] Keep monitoring");
  assert.equal(buttons[1]?.label?.length, 34);
  assert.equal(buttons[1]?.label, `[拒绝] ${longLabel}`.slice(0, 33) + "…");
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
        if (work.receiptPath) {
          const step = work.currentStepSeq;
          writeFileSync(work.receiptPath, JSON.stringify(step === 1
            ? { version: 2, workId: work.workId, stepSeq: step, status: "blocked", summary: "need approval",
                gate: { kind: "approval", title: "Approve step", payload: { step }, options: [{ label: "Yes", decision: "approved" }] } }
            : { version: 2, workId: work.workId, stepSeq: step, status: "completed", summary: "resumed ok" }));
        }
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
  assert.equal(f.store.getWork(work.workId)?.currentStepSeq, 2);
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
