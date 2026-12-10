import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { DurableStore } from "./durable_store.ts";
import { EventStore } from "./event_store.ts";
import { readRepoInstructionContext } from "./repo_context.ts";
import { openSemanticToolHost } from "./semantic_tool_host.ts";
import {
  canonicalSelfOpsPath,
  classifyDiscordInteractionFailure,
  collectSelfOpsDiagnostics,
  createDiscordWorkResultPort,
  createV2HealthCheckPort,
  createV2HerdrInventoryPort,
  createV2WorktreeLister,
  dispatchHumanGateButton,
  evaluateRepairPrGuard,
  instructionWorkflows,
  isDiscordHumanGateActorAuthorized,
  mergeGateId,
  redactSelfOpsText,
  redactSelfOpsValue,
  requiredVerificationLevels,
  selfOpsLeak,
  validateRolloutTarget,
  type RepairEvidence,
} from "./self_ops.ts";

const token = "ghp_syntheticNeverDisclose";
const sha = "b".repeat(40);
const home = process.env.HOME ?? "/Users/nobody";

const repair = {
  worktreePath: `${home}/projects/worktrees/discord-bot/feat-issue-1-self-ops`,
  mainCheckoutPath: `${home}/projects/discord-bot`,
  branch: "feat/issue-1-self-ops", baseBranch: "main",
  changedPaths: ["README.md"], headSha: sha,
  verification: { L1: { passed: true, evidence: "typecheck+check+test 12/12" } },
  review: { reviewer: "reviewer-agent", author: "repair-agent", verdict: "pass", evidence: "review.md verdict PASS" },
} satisfies RepairEvidence;

test("diagnostic snapshots redact secrets, credentials and local paths while pinpointing a Discord failure class", async () => {
  const logs = [
    `Discord 交互回复失败 token=${token}`,
    `loaded settings from ${home}/Library/Application Support/Discord Bot/settings.local.json`,
    `relay cursor persisted=12 acknowledged=12 cookie: session=abc`,
    "已连接服务器 91，配置的频道为 90",
  ];
  const snapshot = await collectSelfOpsDiagnostics({
    async health() { return { healthy: true, runtime: { mode: "dist", sha }, deploy: { sha }, path: `${home}/dist/current` }; },
    async audit() { throw new Error("audit unavailable"); },
    logs: () => logs,
    async durableRuns() { return [{ id: "run-1", status: "running", apiKey: "sk-syntheticKeyValue", args: ["--token", "abcdef"] }]; },
    async workIndex() { return [{ workId: "w1", repository: "fixture/discord-bot", state: "parked" }]; },
    async effects() { return [{ effectId: "e1", intent: "discord_send", settlement: "unknown", text: `Bearer syntheticBearerValue` }]; },
    async relay() { return { cursor: { persisted: 12, acknowledged: 11 }, baseUrl: "https://user:pass@relay.example.test/" }; },
  }, { repository: "fixture/discord-bot", secrets: [token, "syntheticBearerValue"], now: () => new Date("2026-12-08T00:00:00Z") });
  const text = JSON.stringify(snapshot);
  for (const leak of [token, "syntheticBearerValue", "sk-syntheticKeyValue", home, "Users/nobody", "user:pass@", "session=abc", "abcdef"]) {
    assert.ok(!text.includes(leak), leak);
  }
  assert.equal(selfOpsLeak(snapshot, [token, "syntheticBearerValue"]), undefined);
  assert.equal(snapshot.discordInteractions.failureClass, "button_delivery_failed");
  assert.match(snapshot.discordInteractions.evidence[0]!, /Discord 交互回复失败 token=\[REDACTED\]/);
  assert.equal(snapshot.logs.returned, 4);
  assert.equal((snapshot.health as { path: string }).path, "[LOCAL PATH]");
  assert.deepEqual(snapshot.audit, { unavailable: true });
  assert.deepEqual((snapshot.durableRuns as { apiKey: string }[])[0], { id: "run-1", status: "running", apiKey: "[REDACTED]", args: ["--token", "[REDACTED]"] });
  assert.deepEqual(snapshot.effects, [{ effectId: "e1", intent: "discord_send", settlement: "unknown", text: "[REDACTED]" }]);
  assert.deepEqual(snapshot.relay, { cursor: { persisted: 12, acknowledged: 11 }, baseUrl: "https://[REDACTED]@relay.example.test/" });
  assert.equal(snapshot.generatedAt, "2026-12-08T00:00:00.000Z");
  assert.deepEqual(snapshot.redaction, { applied: true });
  // Without known secrets the structural patterns still fire, and the snapshot stays JSON-safe and bounded.
  const bare = await collectSelfOpsDiagnostics({ health: () => ({ token: "x".repeat(1000), nested: { deep: { deeper: { value: 1 } } } }), audit: () => ({}),
    logs: () => [`Discord 部署回执发送失败 Authorization: Bearer abc`] }, { repository: "fixture/discord-bot" });
  assert.equal(bare.discordInteractions.failureClass, "button_delivery_failed");
  assert.doesNotMatch(JSON.stringify(bare), /Bearer abc|x{400}/);
  assert.equal((redactSelfOpsValue(Array.from({ length: 60 }, (_, i) => i), []) as unknown[]).length, 51);
});

test("failure classification prioritizes permission, then expiry, then delivery and mention failures", () => {
  assert.equal(classifyDiscordInteractionFailure([]), "unknown");
  assert.equal(classifyDiscordInteractionFailure(["已连接服务器"]), "unknown");
  assert.equal(classifyDiscordInteractionFailure(["Discord 交互回复失败", "Discord 审批回复失败 {code:50013}"]), "permission_denied");
  assert.equal(classifyDiscordInteractionFailure(["Discord 审批回复失败", "human_gate_stale_receipt"]), "expired_receipt");
  assert.equal(classifyDiscordInteractionFailure(["Discord 审批回复失败"]), "button_delivery_failed");
  assert.equal(classifyDiscordInteractionFailure(["频道对话处理失败 (Runtime error)"]), "mention_delivery_failed");
  assert.equal(classifyDiscordInteractionFailure(["部署确认已过期，请重新预检。"]), "expired_receipt");
  assert.equal(classifyDiscordInteractionFailure(["此账号或频道无权部署。"]), "permission_denied");
});

test("text redaction covers credentials, webhooks, cookies and paths", () => {
  const redacted = redactSelfOpsText([
    `path=${home}/projects/x y=/Volumes/Shuttle/dist token=${token}`,
    "Bot AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA --token cliValue cookie: a=b",
    "https://discord.com/api/webhooks/123/abcdef github_pat_XXXXXXXX sk-1234567890",
    "password: hunter2 api_key: keyValue",
  ].join("\n"), [token]);
  assert.equal(redacted, [
    "path=[LOCAL PATH] y=[LOCAL PATH] token=[REDACTED]",
    "[REDACTED] --token [REDACTED] cookie: [REDACTED]",
    "[REDACTED] [REDACTED] [REDACTED]",
    "password: [REDACTED] api_key: [REDACTED]",
  ].join("\n"));
  assert.equal(selfOpsLeak({ a: token }, [token]), "known secret");
  assert.equal(selfOpsLeak({ a: `${home}/x` }, []), "local path");
  assert.equal(selfOpsLeak({ a: "sk-abcdefghijklmnop" }, []), "credential pattern");
});

test("verification levels follow the changed-path routing matrix", () => {
  assert.deepEqual(requiredVerificationLevels(["discord_bot.ts"]), ["L1"]);
  assert.deepEqual(requiredVerificationLevels(["prompts/x.md", "event_bus.ts"]), ["L1", "L2"]);
  assert.deepEqual(requiredVerificationLevels(["durable_store.ts", "event_store.ts"]), ["L1", "L3"]);
  assert.deepEqual(requiredVerificationLevels(["scripts/self_deploy_helper.mjs", "self_deploy.ts", "self_ops.ts"]), ["L1", "L4"]);
  assert.deepEqual(requiredVerificationLevels(["native_config.ts", "durable_store.ts", "runtime_release.ts"]), ["L1", "L2", "L3", "L4"]);
});

test("repair PRs require an isolated worktree, matched verification, independent review and no automation", () => {
  const ok = evaluateRepairPrGuard(repair);
  assert.deepEqual(ok, { ok: true, openPr: true, merge: "human", deployer: "self_deploy_helper", requiredLevels: ["L1"], violations: [] });
  const violations = (patch: Partial<RepairEvidence>) => evaluateRepairPrGuard({ ...repair, ...patch }).violations;

  assert.deepEqual(violations({ worktreePath: repair.mainCheckoutPath }), ["repair_must_use_isolated_worktree", "worktree_outside_trusted_root"]);
  assert.ok(violations({ worktreePath: `${repair.mainCheckoutPath}/worktrees/x` }).includes("repair_must_use_isolated_worktree"));
  assert.ok(violations({ worktreePath: "/tmp/scratch" }).includes("worktree_outside_trusted_root"));
  assert.ok(violations({ worktreePath: `${home}/projects/worktrees/../escape` }).includes("worktree_path_invalid"));
  assert.ok(violations({ branch: "main" }).includes("repair_branch_must_not_be_base"));
  assert.ok(violations({ changedPaths: [] }).includes("no_changes"));
  assert.ok(violations({ changedPaths: ["../outside.ts"] }).includes("changed_path_invalid"));
  assert.ok(violations({ headSha: "abc" }).includes("head_sha_invalid"));
  assert.ok(violations({ autoMerge: true }).includes("auto_merge_forbidden"));
  assert.ok(violations({ deployer: "bot" }).includes("bot_process_must_not_deploy"));
  assert.equal(evaluateRepairPrGuard({ ...repair, deployer: "self_deploy_helper" }).ok, true);

  const missing = violations({ changedPaths: ["durable_store.ts", "prompts/x.md", "scripts/self_deploy_helper.mjs"] });
  assert.deepEqual(missing, ["l2_evidence_missing", "l3_evidence_missing", "l4_evidence_missing"]);
  const partial = violations({ verification: { L1: { passed: true } } });
  assert.deepEqual(partial, ["l1_evidence_missing"]);
  assert.deepEqual(violations({ verification: { L1: { passed: false, evidence: "failed" } } }), ["l1_evidence_missing"]);
  assert.deepEqual(violations({ review: undefined }), ["independent_review_missing"]);
  assert.deepEqual(violations({ review: { ...repair.review, reviewer: "repair-agent" } }), ["review_not_independent"]);
  assert.deepEqual(violations({ review: { ...repair.review, verdict: "pending" } }), ["review_not_passed"]);
  assert.deepEqual(violations({ review: { ...repair.review, evidence: "" } }), ["review_evidence_missing"]);
  const custom = evaluateRepairPrGuard({ ...repair, worktreePath: "/srv/worktrees/x", mainCheckoutPath: "/srv/main" }, { worktreeRoot: "/srv/worktrees" });
  assert.equal(custom.ok, true);
});

test("rollout targets must be the merged main tip containing the PR head, and merge gate ids are deterministic", () => {
  assert.deepEqual(validateRolloutTarget({ expectedSha: sha, mainSha: sha }), { ok: true, targetSha: sha });
  assert.deepEqual(validateRolloutTarget({ expectedSha: sha, mainSha: sha, mergedHeadContained: true }), { ok: true, targetSha: sha });
  assert.deepEqual(validateRolloutTarget({ expectedSha: "c".repeat(40), mainSha: sha }), { ok: false, reason: "expected_sha_not_merged" });
  assert.deepEqual(validateRolloutTarget({ expectedSha: sha, mainSha: sha, mergedHeadContained: false }), { ok: false, reason: "pr_head_not_merged" });
  assert.deepEqual(validateRolloutTarget({ expectedSha: "abc", mainSha: sha }), { ok: false, reason: "expected_sha_invalid" });
  assert.deepEqual(validateRolloutTarget({ expectedSha: sha, mainSha: "" }), { ok: false, reason: "main_sha_invalid" });
  assert.match(mergeGateId("000000000001"), /^[a-f0-9]{64}$/);
  assert.notEqual(mergeGateId("000000000001"), mergeGateId("000000000002"));
  assert.equal(mergeGateId("000000000001"), mergeGateId("000000000001"));
});

test("redaction covers whole Basic/Bearer schemes, escaped paths and underscore CLI flags in text, argv and leak oracle", () => {
  const escaped = String.raw`\/Users\/w5review\/private\/settings.local.json`;
  const inputs = ["Authorization: Basic dXNlcjpwYXNz", "Basic dXNlcjpwYXNz", `loaded ${escaped}`, "--api_key underscoreCliSecret",
    "--auth_token=hyphenValue", "/private/var/folders/x /home/operator/secret.json", "run --api-key keyValue --cookie c=1"];
  const outputs = inputs.map(input => redactSelfOpsText(input, []));
  for (const [input, output] of inputs.map((input, index) => [input, outputs[index]!] as const)) {
    assert.ok(!/dXNlcjpwYXNz|underscoreCliSecret|hyphenValue|keyValue|c=1|Users|Volumes|private|home/.test(output), `${input} → ${output}`);
    assert.equal(selfOpsLeak(input, []), input.startsWith("run") ? "cli flag value" : selfOpsLeak(input, []));
    assert.equal(selfOpsLeak(output, []), undefined, output);
  }
  assert.deepEqual(outputs.slice(0, 4), ["Authorization: [REDACTED]", "[REDACTED]", "loaded [LOCAL PATH]", "--api_key [REDACTED]"]);
  const argv = redactSelfOpsValue({ args: ["prog", "--api_key", "argvSecret", "--auth-token", "argvToken", "--ok", "value"] }, []) as { args: string[] };
  assert.deepEqual(argv.args, ["prog", "--api_key", "[REDACTED]", "--auth-token", "[REDACTED]", "--ok", "value"]);
  for (const [input, reason] of [["Authorization: Basic dXNlcjpwYXNz", "scheme credential"], [escaped, "local path"], ["/home/x/y", "local path"],
    ["--api_key v", "cli flag value"], ["--auth_token=v", "cli flag value"]] as const) {
    assert.equal(selfOpsLeak(input, []), reason, input);
  }
  assert.equal(selfOpsLeak("--api_key [REDACTED]", []), undefined);
});

test("repair isolation compares real paths so a symlinked worktree cannot alias the main checkout", context => {
  const root = realpathish(mkdtempSync(join(tmpdir(), "w5-guard-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "main"));
  mkdirSync(join(root, "worktrees"));
  symlinkSync(join(root, "main"), join(root, "worktrees", "repair"), "dir");
  symlinkSync(join(root, "main"), join(root, "alias"), "dir");
  const base: RepairEvidence = { ...repair, mainCheckoutPath: join(root, "main"), worktreePath: join(root, "worktrees", "repair") };
  const decision = evaluateRepairPrGuard(base, { worktreeRoot: join(root, "worktrees") });
  assert.equal(decision.ok, false);
  assert.ok(decision.violations.includes("repair_must_use_isolated_worktree"));
  assert.ok(evaluateRepairPrGuard({ ...base, mainCheckoutPath: join(root, "alias") }, { worktreeRoot: join(root, "worktrees") })
    .violations.includes("repair_must_use_isolated_worktree"));
  // A symlinked worktrees root itself is fine when the worktree really lives elsewhere.
  mkdirSync(join(root, "worktrees", "real"));
  assert.equal(evaluateRepairPrGuard({ ...base, worktreePath: join(root, "worktrees", "real") }, { worktreeRoot: join(root, "worktrees") }).ok, true);
  assert.equal(evaluateRepairPrGuard({ ...base, worktreePath: join(root, "worktrees", "real") }, { worktreeRoot: join(root, "worktrees", "real", "missing") }).ok, false);
  assert.equal(canonicalSelfOpsPath(join(root, "alias", "not-yet", "created")), join(realpathish(root), "main", "not-yet", "created"));
  assert.equal(evaluateRepairPrGuard({ ...base, worktreePath: join(root, "main", "sub", "wt") }).violations.includes("repair_must_use_isolated_worktree"), true);
});

test("the registry-context adapter admits v2-only repositories alongside v1 workflows", context => {
  const root = realpathish(mkdtempSync(join(tmpdir(), "w5-repos-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const v1 = join(root, "v1");
  const v2 = join(root, "v2");
  for (const [path, name] of [[v1, "fixture/v1"], [v2, "fixture/v2"]] as const) {
    mkdirSync(join(path, "prompts"), { recursive: true });
    writeFileSync(join(path, "AGENTS.md"), `# ${name}`);
    writeFileSync(join(path, "prompts", "a.md"), "prompt");
  }
  const registry = join(root, "registry.json");
  writeFileSync(registry, JSON.stringify({ repos: { v1: { path: v1 }, v2: { path: v2 } } }));
  const config = { workflows: new Map([["fixture/v1", { repoRoot: v1 }]]),
    v2Workflows: new Map([["fixture/v2", { repository: "fixture/v2", repoRoot: v2 }]]) };
  const merged = instructionWorkflows(config);
  assert.deepEqual([...merged.keys()], ["fixture/v1", "fixture/v2"]);
  assert.equal((merged.get("fixture/v2") as { repoRoot: string }).repoRoot, v2);
  for (const repository of ["fixture/v1", "fixture/v2"]) {
    const read = readRepoInstructionContext({ repository, allowedRepos: [...config.workflows.keys(), ...config.v2Workflows.keys()],
      config: { workflows: merged }, registryPath: registry });
    assert.equal(read.context.agentsPath, "AGENTS.md");
    assert.deepEqual(read.context.promptPaths, ["prompts/a.md"]);
    assert.equal(read.context.repository, repository);
  }
  assert.throws(() => readRepoInstructionContext({ repository: "fixture/v2", allowedRepos: ["fixture/v2"], config, registryPath: registry }), /repository_not_admitted/,
    "the raw config without the adapter still rejects v2-only repositories");
});

function realpathish(path: string) {
  return canonicalSelfOpsPath(path);
}

test("hg: buttons go to self-deploy first, then to the semantic host with the pending gate's exact reply", async () => {
  const gateId = "a".repeat(64);
  const calls: { deploy: string[]; replies: unknown[]; delivered: unknown[]; authorized: string[] } = { deploy: [], replies: [], delivered: [], authorized: [] };
  const run = async (outcome: string, pending: { workId: string; payloadHash: string; expectedSha: string | null } | undefined, { bot = false, authorized = true } = {}) => {
    const host = { getPendingGate: (id: string) => (id === gateId ? pending : undefined),
      async deliverGateReply(reply: unknown, actorAuthorised: boolean) { calls.delivered.push({ reply, actorAuthorised }); return outcome; } };
    const interaction = { customId: `hg:${gateId}:approve`, user: { id: "92", bot } };
    const handled = await dispatchHumanGateButton(interaction, {
      async deployButton() { calls.deploy.push(interaction.customId); return false; },
      host, isActorAuthorized: async actor => { calls.authorized.push(actor.user.id); return authorized; },
      reply: async content => { calls.replies.push(content); },
    });
    return { handled, reply: calls.replies.at(-1) };
  };
  const pending = { workId: "w1", payloadHash: "b".repeat(64), expectedSha: "c".repeat(40) };
  const ok = await run("delivered", pending);
  assert.deepEqual(ok, { handled: true, reply: "已提交，事务将继续推进。" });
  assert.deepEqual(calls.delivered, [{ reply: { gateId, payloadHash: pending.payloadHash, actorId: "92", sha: pending.expectedSha, optionId: "approve", inputText: null },
    actorAuthorised: true }]);
  assert.deepEqual(calls.authorized, ["92"]);
  assert.equal((await run("unauthorized", pending, { authorized: false })).reply, "你没有该确认卡的权限。");
  assert.equal(calls.delivered.at(-1)!.actorAuthorised, false);
  assert.equal((await run("unauthorized", pending, { bot: true })).reply, "你没有该确认卡的权限。");
  // The authorizer receives the whole interaction (bot flag and guild) and decides; here it is a stub.
  assert.deepEqual(calls.authorized, ["92", "92", "92"]);
  assert.equal((await run("ignored_terminal", pending)).reply, "该工作已结束，确认不再生效。");
  assert.equal((await run("invalid", { ...pending, expectedSha: null })).reply, "确认与卡片不一致，请核对后重试。");
  assert.equal(calls.delivered.at(-1)!.reply.sha, null);
  assert.equal((await run("stale", pending)).reply, "确认已失效，请查看最新卡片。");
  assert.equal((await run("something_new", pending)).reply, "确认卡暂时无法处理，请稍后重试。");
  // Unknown gates and self-deploy-handled clicks never reach the host or send a bogus reply.
  const before = calls.delivered.length;
  const replies = calls.replies.length;
  assert.equal((await run("delivered", undefined)).handled, false);
  const deploy = await dispatchHumanGateButton({ customId: `hg:${"d".repeat(64)}:confirm`, user: { id: "92", bot: false } }, {
    deployButton: async () => true, isActorAuthorized: () => assert.fail("unused"), reply: async () => assert.fail("unused"),
  });
  assert.equal(deploy, true);
  assert.equal(calls.delivered.length, before);
  assert.equal(calls.replies.length, replies);
});

test("Discord gate buttons authorize only discordUserIds of the workflow's approver group inside the configured guild", async () => {
  const gateId = "9".repeat(64);
  const config = {
    workflows: new Map([["fixture/v1", { approval: { approverGroup: "maintainers" } }]]),
    v2Workflows: new Map([["fixture/v2", { approval: { approverGroup: "ops" }, serviceIdentity: { actorId: "service-actor", githubApp: "app" } }]]),
    instance: { discord: { guildId: "91" }, approverGroups: {
      maintainers: { discordUserIds: ["92"], githubUserIds: ["45"] }, ops: { discordUserIds: ["93", "99"], githubUserIds: [] } } },
  };
  const pending = { workId: "w1", payloadHash: "b".repeat(64), expectedSha: null };
  const delivered: { reply: unknown; authorized: boolean }[] = [];
  const replies: string[] = [];
  const click = (work: { repository: string }, user: { id: string; bot: boolean }, guildId: string | null | undefined) => {
    const interaction = { customId: `hg:${gateId}:approve`, user, ...(guildId === undefined ? {} : { guildId }) };
    return dispatchHumanGateButton(interaction, {
      deployButton: async () => false,
      host: { getPendingGate: () => pending, async deliverGateReply(reply, authorized) { delivered.push({ reply, authorized }); return authorized ? "delivered" : "unauthorized"; } },
      isActorAuthorized: actor => isDiscordHumanGateActorAuthorized(config, work, actor), reply: async content => { replies.push(content); },
    });
  };
  assert.equal(await click({ repository: "Fixture/V1" }, { id: "92", bot: false }, "91"), true);
  assert.deepEqual({ ...delivered.at(-1), reply: (delivered.at(-1)!.reply as { actorId: string }).actorId }, { authorized: true, reply: "92" });
  assert.equal(replies.at(-1), "已提交，事务将继续推进。");
  for (const [work, user, guild] of [
    [{ repository: "fixture/v1" }, { id: "45", bot: false }, "91"],           // githubUserIds never authorize a Discord button
    [{ repository: "fixture/v2" }, { id: "service-actor", bot: false }, "91"], // v2 service identity never authorizes a Discord button
    [{ repository: "fixture/v2" }, { id: "93", bot: false }, null],            // missing guild
    [{ repository: "fixture/v2" }, { id: "93", bot: false }, undefined],
    [{ repository: "fixture/v2" }, { id: "93", bot: false }, "99"],            // another guild
    [{ repository: "fixture/v2" }, { id: "99", bot: true }, "91"],             // bot even when listed
    [{ repository: "fixture/unknown" }, { id: "93", bot: false }, "91"],       // unregistered repository
  ] as const) {
    assert.equal(await click(work, user, guild), true);
    assert.equal(delivered.at(-1)!.authorized, false, `${user.id}@${guild}`);
    assert.equal(replies.at(-1), "你没有该确认卡的权限。");
  }
  // Unknown gates still pass through with zero replies.
  const before = replies.length;
  assert.equal(await dispatchHumanGateButton({ customId: `hg:${"0".repeat(64)}:approve`, user: { id: "92", bot: false }, guildId: "91" }, {
    deployButton: async () => false, isActorAuthorized: () => assert.fail("unused"), reply: async () => assert.fail("unused"),
    host: { getPendingGate: () => undefined, deliverGateReply: () => assert.fail("unused") },
  }), false);
  assert.equal(replies.length, before);
  assert.equal(isDiscordHumanGateActorAuthorized(config, { repository: "fixture/v2" }, { customId: "x", user: { id: "93", bot: false }, guildId: "91" }), true);
});

test("v2 production inspect ports return release health, local Herdr terminals, and active worktrees", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w5-inspect-ports-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test-consumer");
  t.after(() => eventStore.close());
  const store = new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2 });

  const wtPath = join(dir, "repo-wt");
  mkdirSync(wtPath, { recursive: true });
  store.registerWorkIndex({
    workId: "work-active",
    repository: "owner/repo",
    target: "issue#1",
    anchorTaskId: "t-1",
    childConversationId: "101",
    discordScopeId: "channel:555",
  });
  store.registerWorkIndex({
    workId: "work-stopped",
    repository: "owner/repo",
    target: "issue#2",
    anchorTaskId: "t-2",
    childConversationId: "102",
    discordScopeId: "channel:555",
    disposition: "stopped",
  });

  const models = createModels();
  models.setProvider(fauxProvider({ models: [{ id: "m" }] }).provider);
  const registry = createRegistry();
  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: { provider: "faux", modelId: "m" }, child: { provider: "faux", modelId: "m" } },
    serviceIdentity: { actorId: "bot[bot]", githubApp: "app" },
    github: { read: { async readObject() { return {}; } }, write: { async write() { return "unused"; } } },
    worktrees: {
      async ensure() { return { path: wtPath }; },
      list: createV2WorktreeLister({ store, worktreeFor: () => ({ path: wtPath }) }),
    },
    registryContext: async (repository) => ({ repository, localPath: wtPath, agentsPath: "AGENTS.md", promptPaths: [] }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
    healthCheck: createV2HealthCheckPort({
      store,
      startedAt: 1_700_000_000_000,
      now: () => 1_700_000_010_000,
      pid: 4242,
      readRelease: () => ({
        mode: "dist",
        releaseId: "abc1234-r1",
        sha: "a".repeat(40),
        shortSha: "a".repeat(7),
        builtAt: "2026-12-09T00:00:00Z",
        sourceRef: "main",
        lockfileSha256: "b".repeat(64),
      }),
    }),
    herdrInventory: createV2HerdrInventoryPort(async (args) => {
      assert.deepEqual(args, ["ls", "--all", "--json"]);
      return JSON.stringify({
        terminals: [
          { address: "t1abc", state: "live", cwd: wtPath, name: "work-active" },
          { address: "t2xyz", state: "live", cwd: "/tmp/unrelated", name: "unrelated" },
        ],
        hidden_finished: 0,
      });
    }),
  });
  registry.install(host.scopeExtension());
  harness = await Harness.open(new MemoryStorage(), { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  harness.resume();
  t.after(async () => { await harness.close(BACKGROUND_CONTEXT).catch(() => {}); });

  const inspectTool = host.scopeTools("channel:555").find((tool) => tool.name === "inspect")!;
  const fakeApi = {
    conversationId: 1 as never,
    taskId: "t-inspect" as never,
    callId: "c-inspect",
    toolName: "inspect",
    readSignal: async () => null,
    commit: async (fn: (tx: never) => Promise<unknown>) => fn({} as never),
    conversation: async () => null,
    executeTool: async () => ({ content: [] }),
  } as never;

  const healthRes = await inspectTool.execute({ query: "health" }, fakeApi, BACKGROUND_CONTEXT);
  const health = JSON.parse((healthRes.output![0] as { text: string }).text);
  assert.deepEqual(health, {
    status: "ok",
    timestamp: 1_700_000_010_000,
    pid: 4242,
    startedAt: 1_700_000_000_000,
    runtime: {
      mode: "dist",
      releaseId: "abc1234-r1",
      sha: "a".repeat(40),
      shortSha: "a".repeat(7),
      builtAt: "2026-12-09T00:00:00Z",
      sourceRef: "main",
    },
    activeWorks: 1,
  });

  const termRes = await inspectTool.execute({ query: "terminals" }, fakeApi, BACKGROUND_CONTEXT);
  const terms = JSON.parse((termRes.output![0] as { text: string }).text);
  assert.equal(terms.terminals.length, 1);
  assert.equal(terms.terminals[0].address, "t1abc");

  const wtRes = await inspectTool.execute({ query: "worktrees" }, fakeApi, BACKGROUND_CONTEXT);
  const wts = JSON.parse((wtRes.output![0] as { text: string }).text);
  assert.deepEqual(wts.worktrees, [{ repository: "owner/repo", path: wtPath, workId: "work-active" }]);

  // Missing/failing hc binary gracefully returns "unknown"
  const brokenInventory = createV2HerdrInventoryPort(async () => { throw new Error("ENOENT"); });
  assert.equal(await brokenInventory(), "unknown");
});

test("createDiscordWorkResultPort posts with enforce_nonce, redacts secrets, and reconciles by marker", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w5-result-port-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test-consumer");
  t.after(() => eventStore.close());
  const store = new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2 });

  const work = store.registerWorkIndex({
    workId: "w-push-1",
    repository: "owner/repo",
    target: "issue#7",
    anchorTaskId: "t-7",
    childConversationId: "201",
    discordScopeId: "channel:777",
  });

  const posted: Array<{ channelId: string; body: { content: string; nonce: string; enforce_nonce: true } }> = [];
  const port = createDiscordWorkResultPort({
    store,
    secrets: () => ["super-secret-token"],
    async postMessage(channelId, body) {
      posted.push({ channelId, body });
      return `msg-${posted.length}`;
    },
    async findMessage(channelId, marker) {
      assert.equal(channelId, "777");
      const match = posted.find((p) => p.channelId === channelId && p.body.content.endsWith(marker));
      return match ? "msg-1" : undefined;
    },
  });

  const effectId = "e".repeat(64);
  const endMarker = `r:${"e".repeat(16)}:end`;
  const receipt = await port.onReportWorkResult({
    work,
    effectId,
    summary: `Done with super-secret-token at ${home}/secret/file`,
  });
  assert.equal(receipt, "msg-1");
  assert.equal(posted.length, 1);
  assert.equal(posted[0].body.enforce_nonce, true);
  assert.equal(posted[0].body.nonce, endMarker);
  assert.ok(!posted[0].body.content.includes("super-secret-token"));
  assert.ok(posted[0].body.content.endsWith(`-# ${endMarker}`));

  const found = await port.reconcileWorkResult({
    effectId,
    workId: work.workId,
    intent: "result_report",
    canonicalPayloadSummary: "{}",
    approvalRef: null,
    remoteReceipt: null,
    settlement: "unknown",
  });
  assert.deepEqual(found, { status: "found", remoteReceipt: "msg-1" });

  const missing = await port.reconcileWorkResult({
    effectId: "f".repeat(64),
    workId: work.workId,
    intent: "result_report",
    canonicalPayloadSummary: "{}",
    approvalRef: null,
    remoteReceipt: null,
    settlement: "unknown",
  });
  assert.deepEqual(missing, { status: "absent" });

  // Regression 1: secrets() returning undefined must fail closed to [REDACTED]
  const redactedPosts: string[] = [];
  const failClosedPort = createDiscordWorkResultPort({
    store,
    secrets: () => undefined,
    async postMessage(_channelId, body) {
      redactedPosts.push(body.content);
      return "msg-redacted";
    },
    async findMessage() {
      return undefined;
    },
  });
  await failClosedPort.onReportWorkResult({
    work,
    effectId: "a".repeat(64),
    summary: "Sensitive plaintext that must never leak",
  });
  assert.equal(redactedPosts.length, 1);
  assert.ok(!redactedPosts[0].includes("Sensitive plaintext"));
  assert.ok(redactedPosts[0].startsWith("[REDACTED]\n-# "));

  // Regression 2: multi-segment send where segment 2 fails must reconcile as unknown (not receipt), and replay must not re-send segment 1
  const multiPosted: Array<{ content: string; nonce: string }> = [];
  let failSecond = true;
  const multiPort = createDiscordWorkResultPort({
    store,
    secrets: () => [],
    async postMessage(_channelId, body) {
      if (multiPosted.length === 1 && failSecond) {
        throw new Error("discord_500_on_second_segment");
      }
      multiPosted.push({ content: body.content, nonce: body.nonce });
      return `multi-${multiPosted.length}`;
    },
    async findMessage(_channelId, marker) {
      const idx = multiPosted.findIndex((p) => p.content.endsWith(marker));
      return idx >= 0 ? `multi-${idx + 1}` : undefined;
    },
  });
  const longSummary = `${"alpha ".repeat(200)}\n\n${"beta ".repeat(200)}`;
  const multiEffectId = "b".repeat(64);
  await assert.rejects(() => multiPort.onReportWorkResult({ work, effectId: multiEffectId, summary: longSummary }), /discord_500_on_second_segment/);
  assert.equal(multiPosted.length, 1);
  const partialReconcile = await multiPort.reconcileWorkResult({
    effectId: multiEffectId,
    workId: work.workId,
    intent: "result_report",
    canonicalPayloadSummary: "{}",
    approvalRef: null,
    remoteReceipt: null,
    settlement: "unknown",
  });
  assert.deepEqual(partialReconcile, { status: "absent" });

  // Retry succeeds and sends only segment 2 without duplicating segment 1
  failSecond = false;
  const completedReceipt = await multiPort.onReportWorkResult({ work, effectId: multiEffectId, summary: longSummary });
  assert.equal(completedReceipt, "multi-2");
  assert.equal(multiPosted.length, 2);
  assert.ok(multiPosted[1].content.endsWith(`-# r:${"b".repeat(16)}:end`));
  const completedReconcile = await multiPort.reconcileWorkResult({
    effectId: multiEffectId,
    workId: work.workId,
    intent: "result_report",
    canonicalPayloadSummary: "{}",
    approvalRef: null,
    remoteReceipt: null,
    settlement: "unknown",
  });
  assert.deepEqual(completedReconcile, { status: "found", remoteReceipt: "multi-2" });
});
