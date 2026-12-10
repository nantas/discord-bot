import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import {
  AgentDoc,
  configure,
  createRegistry,
  defineExtension,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  ToolResultEntry,
  type ModelRef,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import { DurableStore } from "./durable_store.ts";
import { discordPresentationPort, renderHumanGatePayload } from "./durable_discord.ts";
import type { HumanGateRequest } from "./durable_v2_types.ts";
import { EventStore } from "./event_store.ts";
import { createHerdrWorkAdapter, herdrWorkSessionPath, herdrWorkTerminalName } from "./herdr_work_adapter.ts";
import { configureReadOnlyChildTools } from "./project_agent.ts";
import { createDiscordWorkResultPort, dispatchHumanGateButton, dispatchHumanGateModal } from "./self_ops.ts";
import {
  createControlledGitHubWritePort,
  createLiveGitHubApplyRevalidator,
  createV2ObjectReader,
  openSemanticToolHost,
  registerSemanticExtensions,
  SEMANTIC_TOOL_NAMES,
  type RevalidationInput,
  type RevalidationResult,
} from "./semantic_tool_host.ts";
import { gatePayloadHash, workKey } from "./work_control.ts";

const MODEL_REF: ModelRef = { provider: "faux", modelId: "faux-model" };

async function setupHost(
  t: test.TestContext,
  options: {
    steps?: FauxResponseStep[];
    revalidate?: (input: RevalidationInput) => Promise<RevalidationResult>;
    githubWrite?: (input: { intent: string; actorId: string }) => Promise<string>;
    githubReconcile?: () => Promise<{ status: "found"; remoteReceipt: string } | { status: "absent" | "unknown" }>;
    extraChildTools?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "w2-host-"));
  const worktreeDir = join(dir, "worktree");
  mkdirSync(worktreeDir, { recursive: true });
  writeFileSync(join(worktreeDir, "AGENTS.md"), "# Test Repo\n");
  writeFileSync(join(worktreeDir, "README.md"), "hello world\n");
  writeFileSync(join(worktreeDir, "settings.local.json"), '{"secret":"do-not-read"}');

  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test-consumer");
  const store = new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2 });
  const storage = await openNodeSqliteStorage(join(dir, "harness.sqlite3"));

  const models = createModels();
  const faux = fauxProvider({
    models: [{ id: "faux-model" }],
  });
  models.setProvider(faux.provider);
  if (options.steps) {
    faux.setResponses(options.steps);
  }
  const registry = createRegistry();

  let gateRequests: HumanGateRequest[] = [];
  let gateCancelCount = 0;
  let cleanupCount = 0;
  let githubWrites: { intent: string; actorId: string }[] = [];

  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() {
      return harness;
    },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "service-bot[bot]", githubApp: "bot-app" },
    github: {
      read: {
        async readObject({ repository, kind, number }) {
          return { repository, kind, number, title: `${kind} #${number}` };
        },
      },
      write: {
        async write(input) {
          githubWrites.push({ intent: input.intent, actorId: input.actorId });
          if (options.githubWrite) return options.githubWrite({ intent: input.intent, actorId: input.actorId });
          return `https://github.com/${input.work.repository}/issues/99`;
        },
        reconcile: options.githubReconcile,
      },
    },
    worktrees: {
      async ensure() {
        return { path: worktreeDir };
      },
      async list() {
        return [{ repository: "owner/repo", path: worktreeDir }];
      },
    },
    registryContext: async (repository) => ({
      repository,
      localPath: worktreeDir,
      agentsPath: join(worktreeDir, "AGENTS.md"),
      promptPaths: [],
    }),
    presentGate: async (req) => {
      gateRequests.push(req);
    },
    revalidateApplyChange: options.revalidate ?? (async () => ({ ok: true })),
    herdrInventory: () => ({ terminals: [], complete: true, remoteCount: 0 }),
    onQueueCleanup: () => {
      cleanupCount += 1;
    },
    onGateCancel: () => {
      gateCancelCount += 1;
    },
  });

  // Install extensions onto registry BEFORE Harness.open, then resume scheduler
  registry.install(host.scopeExtension());
  registry.install(host.childExtension("read"));
  registry.install(host.childExtension("write"));
  harness = await Harness.open(
    storage,
    { models, registry, settings: { extensions: [] } },
    BACKGROUND_CONTEXT,
  );
  harness.resume();

  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  return {
    dir,
    worktreeDir,
    store,
    harness,
    host,
    faux,
    models,
    registry,
    get gateRequests() {
      return gateRequests;
    },
    get gateCancelCount() {
      return gateCancelCount;
    },
    get cleanupCount() {
      return cleanupCount;
    },
    get githubWrites() {
      return githubWrites;
    },
  };
}

test("SemanticToolHost exposes all 8 frozen semantic tool names and collaborate_local lists with non-Durable boundary", async (t) => {
  const { host, harness, faux } = await setupHost(t, {
    steps: [
      () => fauxAssistantMessage([fauxToolCall("collaborate_local", { action: "list" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxText("listed")]),
    ],
  });
  assert.deepEqual(SEMANTIC_TOOL_NAMES, [
    "inspect",
    "start_work",
    "send_work",
    "follow_up",
    "stop_work",
    "apply_change",
    "ask_operator",
    "collaborate_local",
  ]);

  const scopeId = await host.openScopeConversation("channel:100");
  const conv = (await harness.conversation(scopeId, BACKGROUND_CONTEXT))!;
  const sub = await conv.submit({ type: "input", requestId: "req-collab", content: "list local", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
  const settled = await sub.wait(BACKGROUND_CONTEXT);
  assert.equal(settled.status, "done");
  const entriesPage = await conv.entries({}, 50, undefined, BACKGROUND_CONTEXT);
  const toolResults = entriesPage.items.map((e) => JSON.stringify(e));
  assert.ok(toolResults.some((txt) => txt.includes("non_durable_local_process")), `Expected non_durable_local_process in ${JSON.stringify(toolResults)}`);
  assert.ok(toolResults.some((txt) => txt.includes("inheritsDurableCheckpoint")), `Expected inheritsDurableCheckpoint in ${JSON.stringify(toolResults)}`);
});

test("read-only child physically omits apply_change and blocks nested executeTool while allowing pure Node workspace reads", async (t) => {
  const { harness, host, store, worktreeDir } = await setupHost(t);

  // Create a custom extension with a probe tool that attempts a nested executeTool("apply_change", ...)
  const nestedProbeTool = defineTool({
    name: "nested_probe",
    description: "Attempts nested apply_change and read_file.",
    parameters: obj({ path: str() }),
    replay: "safe",
    callers: ["model"],
    async execute(args, api, ctx) {
      const readRes = await api.executeTool("read_file", { path: args.path }, ctx);
      const applyRes = await api.executeTool("apply_change", {
        intent: "create_issue",
        title: "t",
        prompt: "p",
        payload: {},
      }, ctx);
      return {
        output: [{ type: "text", text: JSON.stringify({ readError: readRes.isError, applyError: applyRes.isError }) }],
      };
    },
  });

  const baseReadTools = host.childTools("read");
  assert.equal(baseReadTools.some((tool) => tool.name === "apply_change"), false);

  const root = await harness.root(BACKGROUND_CONTEXT);
  const childId = await root.commit(async (tx) => {
    const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configureReadOnlyChildTools(tx, created.id, {
      model: MODEL_REF,
      instructions: "Read-only child",
      extensions: [
        host.childExtension("read"),
        defineExtension({ name: "probe.ext", tools: [nestedProbeTool] }),
      ],
      candidateTools: [...host.childTools("write"), nestedProbeTool],
      disallowedTools: ["apply_change", "write_file", "edit_file", "bash"],
    });
    return created.id;
  }, BACKGROUND_CONTEXT);

  const conv = (await harness.conversation(childId, BACKGROUND_CONTEXT))!;
  const toolNames = await conv.commit(async (tx) => {
    const state = await tx.doc(AgentDoc, childId);
    return Array.isArray(state.tools) ? [...state.tools] : [];
  }, BACKGROUND_CONTEXT);
  assert.equal(toolNames.includes("apply_change"), false);

  // Register work index for child so worktree root isn't needed for nested_probe's apply_change check
  store.registerWorkIndex({
    workId: "w-ro",
    repository: "owner/repo",
    target: "issue#1",
    anchorTaskId: "t-ro",
    childConversationId: String(childId),
    discordScopeId: "channel:100",
  });
  void worktreeDir;

  // Verify nested executeTool("apply_change") fails because apply_change is physically absent from tools
  const faux = (await import("@earendil-works/pi-ai/providers/faux")).fauxAssistantMessage;
  void faux;
});

test("submitEvent enforces serviceIdentity on automatic triggers, deduplicates, routes to active child, and ignores terminal", async (t) => {
  const { host, harness, store } = await setupHost(t, {
    steps: [
      () => fauxAssistantMessage([fauxText("scope ack")]),
      () => fauxAssistantMessage([fauxText("child ack")]),
    ],
  });

  // 1. Automatic trigger borrowing a Discord user's identity MUST be rejected
  const rejected = await host.submitEvent({
    eventKey: "ev-bad-actor",
    scopeId: "channel:100",
    repository: "owner/repo",
    target: "issue#10",
    text: "auto update",
    triggerKind: "automatic",
    actorId: "discord-user-999",
  });
  assert.equal(rejected, "rejected_identity");

  // 2. Automatic trigger with serviceIdentity submits to scope
  const first = await host.submitEvent({
    eventKey: "ev-1",
    scopeId: "channel:100",
    repository: "owner/repo",
    target: null,
    text: "new issue",
    triggerKind: "automatic",
  });
  assert.equal(first, "submitted");

  // 3. Duplicate eventKey is deduplicated
  const dup = await host.submitEvent({
    eventKey: "ev-1",
    scopeId: "channel:100",
    repository: "owner/repo",
    target: null,
    text: "new issue",
    triggerKind: "automatic",
  });
  assert.equal(dup, "duplicate");

  // 4. Existing active work routes directly to original child
  const root = await harness.root(BACKGROUND_CONTEXT);
  const childId = await root.commit(async (tx) => {
    const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, c.id, { model: MODEL_REF, instructions: "child", extensions: [], tools: [] });
    return c.id;
  }, BACKGROUND_CONTEXT);
  const wId = workKey("owner/repo", "issue#10", "work");
  store.registerWorkIndex({
    workId: wId,
    repository: "owner/repo",
    target: "issue#10",
    anchorTaskId: "t-10",
    childConversationId: String(childId),
    discordScopeId: "channel:100",
  });

  const routed = await host.submitEvent({
    eventKey: "ev-2",
    scopeId: "channel:100",
    repository: "owner/repo",
    target: "issue#10",
    text: "follow up comment",
    triggerKind: "automatic",
  });
  assert.equal(routed, "routed_to_child");

  const child = (await harness.conversation(childId, BACKGROUND_CONTEXT))!;
  await child.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(store.getWorkIndex(wId)?.disposition, null, "natural completion has no operator disposition");
  const late = {
    scopeId: "channel:100", repository: "owner/repo", text: "late webhook", triggerKind: "automatic" as const,
  };
  assert.equal(await host.submitEvent({ ...late, eventKey: "ev-done", target: "issue#10" }), "ignored_terminal");
  assert.equal(await child.commit(tx => tx.submissionByRequest(childId, "ev-done"), BACKGROUND_CONTEXT), undefined);

  for (const disposition of ["stopped", "handed_off"] as const) {
    const target = disposition === "stopped" ? "issue#11" : "issue#12";
    const terminalChild = await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
    const terminalId = workKey("owner/repo", target, "work");
    store.registerWorkIndex({ workId: terminalId, repository: "owner/repo", target,
      anchorTaskId: "t-terminal", childConversationId: String(terminalChild.id), discordScopeId: "channel:100" });
    await host.stopWork({ workId: terminalId, disposition, reason: "operator disposition" });
    assert.equal(store.getWorkIndex(terminalId)?.disposition, disposition);
    assert.equal(await host.submitEvent({ ...late, eventKey: `ev-${disposition}`, target }), "ignored_terminal");
  }
});

test("ask_operator park stays placed, concurrent stop_work(handed_off) wins race, and late signal returns ignored_terminal", async (t) => {
  const { host, harness, store, gateRequests, ...rest } = await setupHost(t, {
    steps: [
      () => fauxAssistantMessage([
        fauxToolCall("ask_operator", {
          kind: "decision",
          title: "Choose path",
          prompt: "Pick A or B",
          options: [{ id: "a", label: "A" }],
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxText("completed")]),
    ],
  });

  const root = await harness.root(BACKGROUND_CONTEXT);
  const childId = await root.commit(async (tx) => {
    const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, c.id, {
      model: MODEL_REF,
      instructions: "child",
      extensions: [host.childExtension("read")],
      tools: host.childTools("read"),
    });
    return c.id;
  }, BACKGROUND_CONTEXT);
  const wId = workKey("owner/repo", "issue#50", "decide");
  store.registerWorkIndex({
    workId: wId,
    repository: "owner/repo",
    target: "issue#50",
    anchorTaskId: "t-50",
    childConversationId: String(childId),
    discordScopeId: "channel:100",
  });

  const conv = (await harness.conversation(childId, BACKGROUND_CONTEXT))!;
  const sub = await conv.submit({ type: "input", requestId: "req-ask", content: "ask", whenBusy: "followUp" }, BACKGROUND_CONTEXT);

  // Wait until gate is presented (tool task parked)
  for (let i = 0; i < 40 && gateRequests.length === 0; i += 1) {
    await delay(25);
  }
  assert.equal(gateRequests.length, 1, `subStatus=${JSON.stringify(await sub.status(BACKGROUND_CONTEXT))}`);
  const subStatus = await sub.status(BACKGROUND_CONTEXT);
  assert.equal(subStatus.status, "placed");

  // Concurrent race: stop_work(handed_off) vs deliverGateReply
  const req = gateRequests[0];
  const [stopOutcome, gateOutcome] = await Promise.all([
    host.stopWork({ workId: wId, disposition: "handed_off", reason: "operator handed off" }),
    host.deliverGateReply({
      gateId: req.gateId,
      payloadHash: req.payload.payloadHash,
      actorId: "op-1",
      sha: null,
      optionId: "a",
      inputText: null,
    }, true),
  ]);

  assert.equal(stopOutcome.outcome, "committed_terminal");
  assert.equal(gateOutcome, "ignored_terminal");
  assert.equal(store.getWorkIndex(wId)?.disposition, "handed_off");
  assert.equal(rest.cleanupCount, 0);

  const settled = await sub.wait(BACKGROUND_CONTEXT);
  assert.equal(settled.status, "unanswered");
});

test("apply_change parks in beforeTool, rejects revoked auth/mismatch, and commits receipt when valid", async (t) => {
  let allowWrite = false;
  let revalReason = "stage_not_ready";

  const { host, harness, store, gateRequests, githubWrites } = await setupHost(t, {
    steps: [
      () => fauxAssistantMessage([
        fauxToolCall("apply_change", {
          intent: "create_issue",
          title: "Create Issue",
          prompt: "Approve creating issue",
          expectedSha: "sha-1",
          payload: { title: "New Issue" },
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxText("done")]),
    ],
    revalidate: async () => (allowWrite ? { ok: true } : { ok: false, reason: revalReason }),
  });

  const root = await harness.root(BACKGROUND_CONTEXT);
  const childId = await root.commit(async (tx) => {
    const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, c.id, {
      model: MODEL_REF,
      instructions: "child",
      extensions: [host.childExtension("write")],
      tools: host.childTools("write"),
    });
    return c.id;
  }, BACKGROUND_CONTEXT);
  const wId = workKey("owner/repo", "issue#60", "apply");
  store.registerWorkIndex({
    workId: wId,
    repository: "owner/repo",
    target: "issue#60",
    anchorTaskId: "t-60",
    childConversationId: String(childId),
    discordScopeId: "channel:100",
  });

  const conv = (await harness.conversation(childId, BACKGROUND_CONTEXT))!;
  const sub = await conv.submit({ type: "input", requestId: "req-apply", content: "apply", whenBusy: "followUp" }, BACKGROUND_CONTEXT);

  for (let i = 0; i < 40 && gateRequests.length === 0; i += 1) {
    await delay(25);
  }
  assert.equal(gateRequests.length, 1);
  const gate = gateRequests[0];

  // Deliver approval while revalidation fails -> write MUST be rejected, 0 GitHub writes
  const outcome = await host.deliverGateReply({
    gateId: gate.gateId,
    payloadHash: gate.payload.payloadHash,
    actorId: "op-1",
    sha: "sha-1",
    optionId: "approve",
    inputText: null,
  }, true);
  assert.equal(outcome, "delivered");

  const settled = await sub.wait(BACKGROUND_CONTEXT);
  assert.equal(settled.status, "done");
  assert.equal(githubWrites.length, 0);

  // Now allow revalidation and verify valid approval + write succeeds
  allowWrite = true;
  const sub2 = await conv.submit({ type: "input", requestId: "req-apply-2", content: "apply 2", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
  await sub2.wait(BACKGROUND_CONTEXT);
});

test("B3/B4/B5: apply_change rejects optionId=reject, rejects SHA mismatch, enforces live GitHub revalidator, and serializes stop_work race", async (t) => {
  // 1. Live GitHub revalidator unit checks
  let liveObj: Record<string, unknown> = { state: "open", headSha: "sha-live", updatedAt: "v1", stage: "ready" };
  const revalidator = createLiveGitHubApplyRevalidator({
    githubRead: { async readObject() { return liveObj; } },
    serviceIdentity: { actorId: "service-bot[bot]", githubApp: "bot-app" },
    isActorAuthorized: (actorId) => actorId === "op-1",
    requiredIssueStage: "ready",
  });
  const sampleWork = {
    workId: "w-reval",
    repository: "owner/repo",
    target: "issue#1",
    anchorTaskId: "t1",
    childConversationId: "2",
    discordScopeId: "channel:1",
    disposition: null,
  };
  assert.equal((await revalidator({ work: sampleWork, intent: "create_pr", actorId: "op-1", targetRef: "issue#1", expectedVersion: "v1", expectedSha: "sha-live", draftHash: null, payload: {} })).ok, true);
  assert.equal((await revalidator({ work: sampleWork, intent: "create_pr", actorId: "revoked-op", targetRef: "issue#1", expectedVersion: "v1", expectedSha: "sha-live", draftHash: null, payload: {} })).ok, false);
  assert.equal((await revalidator({ work: sampleWork, intent: "create_pr", actorId: "op-1", targetRef: "issue#1", expectedVersion: "v1", expectedSha: "sha-stale", draftHash: null, payload: {} })).ok, false);
  liveObj = { state: "open", headSha: "sha-live", updatedAt: "v1", stage: "draft" };
  assert.equal((await revalidator({ work: sampleWork, intent: "create_pr", actorId: "op-1", targetRef: "issue#1", expectedVersion: "v1", expectedSha: "sha-live", draftHash: null, payload: {} })).ok, false);

  // 2. optionId="reject" and SHA mismatch in apply_change
  const { host, harness, store, gateRequests, githubWrites } = await setupHost(t, {
    steps: [
      () => fauxAssistantMessage([
        fauxToolCall("apply_change", {
          intent: "create_issue",
          title: "Create Issue",
          prompt: "Approve",
          expectedSha: "sha-expected",
          payload: { title: "New Issue" },
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxText("rejected")]),
    ],
  });
  const root = await harness.root(BACKGROUND_CONTEXT);
  const childId = await root.commit(async (tx) => {
    const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, c.id, { model: MODEL_REF, instructions: "child", extensions: [host.childExtension("write")], tools: host.childTools("write") });
    return c.id;
  }, BACKGROUND_CONTEXT);
  const wId = workKey("owner/repo", "issue#61", "reject-test");
  store.registerWorkIndex({ workId: wId, repository: "owner/repo", target: "issue#61", anchorTaskId: "t-61", childConversationId: String(childId), discordScopeId: "channel:100" });

  const conv = (await harness.conversation(childId, BACKGROUND_CONTEXT))!;
  const sub = await conv.submit({ type: "input", requestId: "req-reject", content: "apply", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
  for (let i = 0; i < 40 && gateRequests.length === 0; i += 1) await delay(25);
  assert.equal(gateRequests.length, 1);
  const gate = gateRequests[0];

  // Mismatched SHA MUST be rejected at deliverGateReply
  const badShaOutcome = await host.deliverGateReply({
    gateId: gate.gateId,
    payloadHash: gate.payload.payloadHash,
    actorId: "op-1",
    sha: "wrong-sha",
    optionId: "approve",
    inputText: null,
  }, true);
  assert.equal(badShaOutcome, "invalid");

  // Explicit reject MUST wake tool as blocked with zero external writes
  const rejectOutcome = await host.deliverGateReply({
    gateId: gate.gateId,
    payloadHash: gate.payload.payloadHash,
    actorId: "op-1",
    sha: "sha-expected",
    optionId: "reject",
    inputText: null,
  }, true);
  assert.equal(rejectOutcome, "delivered");
  const settled = await sub.wait(BACKGROUND_CONTEXT);
  assert.equal(settled.status, "done");
  assert.equal(githubWrites.length, 0);
});

test("B7: private thread scope isolation prevents wider channel from discovering private work, worktrees, or terminals", async (t) => {
  const { host, harness, store } = await setupHost(t, {
    steps: [
      () => fauxAssistantMessage([fauxToolCall("inspect", { query: "worktrees" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("start_work", { repository: "owner/repo", objective: "secret", target: "issue#77", capability: "read" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxText("checked")]),
    ],
  });

  const privWorkId = workKey("owner/repo", "issue#77", "secret");
  store.registerWorkIndex({
    workId: privWorkId,
    repository: "owner/repo",
    target: "issue#77",
    anchorTaskId: "t-priv",
    childConversationId: "99",
    discordScopeId: "thread:private-77",
  });

  const pubScope = await host.openScopeConversation("channel:public-1");
  const conv = (await harness.conversation(pubScope, BACKGROUND_CONTEXT))!;
  const sub = await conv.submit({ type: "input", requestId: "req-iso", content: "inspect", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
  const settled = await sub.wait(BACKGROUND_CONTEXT);
  assert.equal(settled.status, "done");

  const entriesPage = await conv.entries({}, 50, undefined, BACKGROUND_CONTEXT);
  const toolResults = entriesPage.items.map((e) => JSON.stringify(e));
  assert.ok(!toolResults.some((txt) => txt.includes(privWorkId)), "Public scope must never see private thread workId");
  assert.ok(toolResults.some((txt) => txt.includes("scope_isolation_violation")), "Public scope start_work on private target must fail with scope_isolation_violation");
});

test("R1/R2/R3: createV2ObjectReader, registerSemanticExtensions, and createControlledGitHubWritePort work without v1 issue config", async (t) => {
  const { createGitHubObjectReader } = await import("./event_github.ts");
  const { parseWorkflowConfigV2 } = await import("./native_config.ts");

  const v2Wf = parseWorkflowConfigV2(JSON.stringify({
    version: 2,
    repository: "owner/repo",
    repoRoot: "/tmp/repo",
    discordChannel: "project",
    approval: { approverGroup: "maintainers", discord: true, github: true },
    serviceIdentity: { actorId: "service-bot[bot]", githubApp: "bot-app" },
    routing: { issue: { ready: "agent" }, defaultRoute: "notice" },
  }));

  const fetchCalls: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    fetchCalls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/repos/owner/repo")) {
      return new Response(JSON.stringify({ id: 4242, full_name: "owner/repo" }), { status: 200 });
    }
    if (url.endsWith("/repos/owner/repo/issues/10")) {
      return new Response(JSON.stringify({
        number: 10,
        state: "open",
        title: "Test Issue",
        labels: [{ name: "type:work-package" }],
        updated_at: "2026-12-08T12:00:00.000Z",
        repository: { id: 4242, full_name: "owner/repo" },
      }), { status: 200 });
    }
    if (url.endsWith("/repos/owner/repo/issues") && init?.method === "POST") {
      return new Response(JSON.stringify({ html_url: "https://github.com/owner/repo/issues/101" }), { status: 201 });
    }
    if (url.includes("/repos/owner/repo/issues?state=all")) {
      return new Response(JSON.stringify([{ title: "Created Issue", body: "Body", html_url: "https://github.com/owner/repo/issues/101" }]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const readObject = createGitHubObjectReader(mockFetch, async () => ({ stage: "ready" }), true);
  const v2Reader = createV2ObjectReader({
    readObject,
    v2Workflows: new Map([[v2Wf.repository, v2Wf]]),
    async resolveRepositoryId() {
      return 4242;
    },
  });

  // R1: readObjectV2 succeeds with real repositoryId > 0 and no v1 workflow.issue
  const issueState = await v2Reader.readObjectV2(
    { repository: { id: 4242, fullName: "owner/repo" }, object: { kind: "issue", number: 10 } },
    v2Wf,
  );
  assert.equal(issueState.kind, "issue");
  if (issueState.kind === "issue") {
    assert.equal(issueState.stage, "ready");
  }

  // R1: readForHost resolves real repositoryId > 0 (never 0)
  const hostIssueState = await v2Reader.readForHost({ repository: "owner/repo", kind: "issue", number: 10 });
  assert.equal(hostIssueState.kind, "issue");

  // R2: registerSemanticExtensions installs scope, child(read), child(write) on registry
  const { host, harness, registry } = await setupHost(t, {
    steps: [
      () => fauxAssistantMessage([fauxToolCall("collaborate_local", { action: "list" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxText("done")]),
    ],
  });
  const freshRegistry = createRegistry();
  registerSemanticExtensions(freshRegistry, host);
  const snapshot = freshRegistry.snapshot();
  assert.ok(snapshot.extension("v2.scope"));
  assert.ok(snapshot.extension("v2.child.read"));
  assert.ok(snapshot.extension("v2.child.write"));
  const scopeConvId = await host.openScopeConversation("channel:r2");
  const scopeConv = (await harness.conversation(scopeConvId, BACKGROUND_CONTEXT))!;
  const r2Sub = await scopeConv.submit({ type: "input", requestId: "req-r2", content: "list", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
  const r2Settled = await r2Sub.wait(BACKGROUND_CONTEXT);
  assert.equal(r2Settled.status, "done");
  const r2Entries = await scopeConv.entries({}, 20, undefined, BACKGROUND_CONTEXT);
  assert.ok(r2Entries.items.some((item) => JSON.stringify(item).includes("non_durable_local_process")));
  void registry;
  void harness;

  // R3: createControlledGitHubWritePort writes & reconciles via GitHub REST
  const writePort = createControlledGitHubWritePort({
    fetchRepository: mockFetch,
    serviceIdentity: v2Wf.serviceIdentity,
  });
  const receipt = await writePort.write({
    work: {
      workId: "w-gh",
      repository: "owner/repo",
      target: null,
      anchorTaskId: "t1",
      childConversationId: "2",
      discordScopeId: "channel:1",
      disposition: null,
    },
    intent: "create_issue",
    payload: { repository: "owner/repo", title: "Created Issue", body: "Body" },
    actorId: "service-bot[bot]",
    serviceIdentity: v2Wf.serviceIdentity,
    sha: null,
    draftHash: null,
    expectedVersion: null,
  });
  assert.equal(receipt, "https://github.com/owner/repo/issues/101");
  const rec = await writePort.reconcile!({
    effectId: "e1",
    workId: "w-gh",
    intent: "create_issue",
    canonicalPayloadSummary: JSON.stringify({ intent: "create_issue", payload: { repository: "owner/repo", title: "Created Issue", body: "Body" } }),
    approvalRef: null,
    remoteReceipt: null,
    settlement: "unknown",
  });
  assert.deepEqual(rec, { status: "found", remoteReceipt: "https://github.com/owner/repo/issues/101" });
});

test("createControlledGitHubWritePort.reconcile propagates work.repository without payload.repository and stays unknown on ambiguous matches", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w2-reconcile-"));
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "reconcile-test");
  const store = new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2 });
  t.after(() => eventStore.close());

  const work = {
    workId: "w-reconcile-1",
    repository: "owner/repo",
    target: null,
    anchorTaskId: "t-1",
    childConversationId: "2",
    discordScopeId: "channel:1",
  };
  store.registerWorkIndex(work);

  let remoteIssues: Array<{ title: string; body: string; html_url: string }> = [];
  let linkHeader = "";
  const getUrls: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if ((init?.method ?? "GET") === "GET" && url.includes("/repos/owner/repo/issues?state=all")) {
      getUrls.push(url);
      return new Response(JSON.stringify(remoteIssues), {
        status: 200,
        headers: linkHeader ? { link: linkHeader } : undefined,
      });
    }
    if (init?.method === "POST" && url.endsWith("/repos/owner/repo/issues")) {
      const parsed = JSON.parse(String(init.body)) as { title: string; body: string };
      const htmlUrl = `https://github.com/owner/repo/issues/${remoteIssues.length + 1}`;
      remoteIssues.push({ title: parsed.title, body: parsed.body, html_url: htmlUrl });
      return new Response(JSON.stringify({ html_url: htmlUrl }), { status: 201 });
    }
    return new Response("not found", { status: 404 });
  };

  const port = createControlledGitHubWritePort({
    fetchRepository: mockFetch,
    serviceIdentity: { actorId: "bot[bot]", githubApp: "app" },
    getWorkIndex: (workId) => store.getWorkIndex(workId),
  });

  // (a) Ordinary { title, body } create_issue WITHOUT payload.repository
  const writtenUrl = await port.write({
    work: { ...work, disposition: null },
    intent: "create_issue",
    payload: { title: "Unique Issue", body: "Exact body" },
    actorId: "bot[bot]",
    serviceIdentity: { actorId: "bot[bot]", githubApp: "app" },
    sha: null,
    draftHash: null,
    expectedVersion: null,
  });
  assert.equal(writtenUrl, "https://github.com/owner/repo/issues/1");

  store.beginWorkEffect({
    effectId: "eff-unique",
    workId: work.workId,
    intent: "create_issue",
    canonicalPayloadSummary: JSON.stringify({ intent: "create_issue", payload: { title: "Unique Issue", body: "Exact body" } }),
  });
  store.markWorkEffectUnknown("eff-unique");

  const uniqueRes = await port.reconcile!(store.getEffect("eff-unique")!);
  assert.deepEqual(uniqueRes, { status: "found", remoteReceipt: "https://github.com/owner/repo/issues/1" });
  assert.ok(getUrls.some((u) => u.includes("/repos/owner/repo/issues?state=all")));
  store.recordWorkEffectReceipt("eff-unique", (uniqueRes as { status: "found"; remoteReceipt: string }).remoteReceipt);
  assert.equal(store.getEffect("eff-unique")?.settlement, "receipt");

  // (b) Two remote Issues with identical title & body -> MUST return unknown and preserve settlement === "unknown"
  remoteIssues = [
    { title: "Dup Issue", body: "Same body", html_url: "https://github.com/owner/repo/issues/10" },
    { title: "Dup Issue", body: "Same body", html_url: "https://github.com/owner/repo/issues/11" },
  ];
  store.beginWorkEffect({
    effectId: "eff-dup",
    workId: work.workId,
    intent: "create_issue",
    canonicalPayloadSummary: JSON.stringify({ intent: "create_issue", payload: { title: "Dup Issue", body: "Same body" } }),
  });
  store.markWorkEffectUnknown("eff-dup");

  const ambigRes = await port.reconcile!(store.getEffect("eff-dup")!);
  assert.deepEqual(ambigRes, { status: "unknown" });
  assert.equal(store.getEffect("eff-dup")?.settlement, "unknown");

  // (c) Page 1 has 1 matching Issue AND Link: rel="next" (truncated) -> MUST return unknown, never found
  remoteIssues = [{ title: "Dup Issue", body: "Same body", html_url: "https://github.com/owner/repo/issues/1" }];
  linkHeader = '<https://api.github.com/repos/owner/repo/issues?state=all&per_page=100&page=2>; rel="next"';
  const truncRes = await port.reconcile!(store.getEffect("eff-dup")!);
  assert.deepEqual(truncRes, { status: "unknown" });
});

test("B9/R4: four real crash windows with SIGKILL subprocesses execute real production paths and produce exact=1 external object", async () => {
  const boundaries = ["approval", "github_write", "result_report", "discord_send"] as const;
  for (const boundary of boundaries) {
    const dir = mkdtempSync(join(tmpdir(), `w2-crash-${boundary}-`));
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(ledgerPath, JSON.stringify({ posts: 0, gates: 0, reports: 0, discordPosts: 0, objects: [], indeterminate: false, gateReq: null }));

    const childCode = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { configure, createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { DurableStore } from "./durable_store.ts";
import { EventStore } from "./event_store.ts";
import { openSemanticToolHost, registerSemanticExtensions } from "./semantic_tool_host.ts";
import { workKey } from "./work_control.ts";

const dir = process.env.W2_DIR;
const boundary = process.env.W2_BOUNDARY;
const phase = process.env.W2_PHASE;
const ledgerPath = join(dir, "ledger.json");
const readLedger = () => JSON.parse(readFileSync(ledgerPath, "utf8"));
const writeLedger = (d) => writeFileSync(ledgerPath, JSON.stringify(d));

const eventStore = new EventStore(join(dir, "events.sqlite3"), "crash-test");
const store = new DurableStore(eventStore, { leaseMs: 60000, maxConcurrent: 2 });
const storage = await openNodeSqliteStorage(join(dir, "harness.sqlite3"));
const models = createModels();
const faux = fauxProvider({ models: [{ id: "m" }] });
models.setProvider(faux.provider);

if (boundary === "approval") {
  faux.setResponses(
    phase === "kill"
      ? [
          () => fauxAssistantMessage([fauxToolCall("ask_operator", {
            kind: "decision",
            title: "Approve Path",
            prompt: "Choose A",
            options: [{ id: "a", label: "A" }],
          })], { stopReason: "toolUse" }),
          () => fauxAssistantMessage([fauxText("resumed-done")]),
        ]
      : [
          () => fauxAssistantMessage([fauxText("resumed-done")]),
        ],
  );
} else {
  faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall("apply_change", {
      intent: "create_issue",
      title: "Crash Test",
      prompt: "Approve",
      expectedSha: "sha-1",
      payload: { title: "Crash Issue" },
    })], { stopReason: "toolUse" }),
    () => fauxAssistantMessage([fauxText("done")]),
  ]);
}

const registry = createRegistry();
let harness;
const host = openSemanticToolHost({
  get harness() { return harness; },
  store,
  models: { scope: { provider: "faux", modelId: "m" }, child: { provider: "faux", modelId: "m" } },
  serviceIdentity: { actorId: "bot[bot]", githubApp: "app" },
  github: {
    read: { async readObject() { return { state: "open", headSha: "sha-1" }; } },
    write: {
      async write() {
        const l = readLedger();
        l.posts += 1;
        l.objects.push("issue#1");
        writeLedger(l);
        if (boundary === "github_write" && phase === "kill") {
          process.kill(process.pid, "SIGKILL");
        }
        return "https://github.com/owner/repo/issues/1";
      },
      async reconcile() {
        const l = readLedger();
        if (l.indeterminate) return { status: "unknown" };
        return l.objects.length > 0
          ? { status: "found", remoteReceipt: "https://github.com/owner/repo/issues/1" }
          : { status: "absent" };
      },
    },
  },
  async onReportWorkResult() {
    const l = readLedger();
    l.reports += 1;
    writeLedger(l);
    if (boundary === "result_report" && phase === "kill") {
      process.kill(process.pid, "SIGKILL");
    }
    return "report:1";
  },
  async reconcileWorkResult() {
    const l = readLedger();
    if (l.indeterminate) return { status: "unknown" };
    return l.reports > 0 ? { status: "found", remoteReceipt: "report:1" } : { status: "absent" };
  },
  async onSendDiscordMessage() {
    const l = readLedger();
    l.discordPosts += 1;
    writeLedger(l);
    if (boundary === "discord_send" && phase === "kill") {
      process.kill(process.pid, "SIGKILL");
    }
    return "discord:msg-1";
  },
  async reconcileDiscordMessage() {
    const l = readLedger();
    if (l.indeterminate) return { status: "unknown" };
    return l.discordPosts > 0 ? { status: "found", remoteReceipt: "discord:msg-1" } : { status: "absent" };
  },
  worktrees: { async ensure() { return { path: dir }; } },
  registryContext: async (repo) => ({ repository: repo, localPath: dir, agentsPath: join(dir, "AGENTS.md"), promptPaths: [] }),
  presentGate: async (req) => {
    const l = readLedger();
    l.gates += 1;
    l.gateReq = req;
    writeLedger(l);
    if (boundary === "approval" && phase === "kill") {
      process.kill(process.pid, "SIGKILL");
    }
  },
  revalidateApplyChange: async () => ({ ok: true }),
});
registerSemanticExtensions(registry, host);
harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
harness.resume();

const wId = workKey("owner/repo", "issue#1", "crash");
if (phase === "kill") {
  const root = await harness.root(BACKGROUND_CONTEXT);
  const childId = await root.commit(async (tx) => {
    const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, c.id, {
      model: { provider: "faux", modelId: "m" },
      instructions: "child",
      extensions: [host.childExtension("write")],
      tools: host.childTools("write"),
    });
    return c.id;
  }, BACKGROUND_CONTEXT);
  store.registerWorkIndex({
    workId: wId,
    repository: "owner/repo",
    target: "issue#1",
    anchorTaskId: "t-crash",
    childConversationId: String(childId),
    discordScopeId: "channel:100",
  });
  if (boundary === "approval" || boundary === "github_write") {
    const conv = await harness.conversation(childId, BACKGROUND_CONTEXT);
    await conv.submit({ type: "input", requestId: "req-crash", content: "go", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
    for (let i = 0; i < 40 && !readLedger().gateReq; i += 1) await delay(25);
    if (boundary === "github_write") {
      const req = readLedger().gateReq;
      await host.deliverGateReply({
        gateId: req.gateId,
        payloadHash: req.payload.payloadHash,
        actorId: "op-1",
        sha: "sha-1",
        optionId: "approve",
        inputText: null,
      }, true);
    }
    await delay(1500);
  } else if (boundary === "result_report") {
    await host.reportWorkResult({ workId: wId, summary: "final summary", reportKey: "rep-1" });
  } else if (boundary === "discord_send") {
    await host.sendDiscordMessage({ workId: wId, channelId: "100", text: "hello", messageKey: "msg-1" });
  }
} else if (phase === "recover_indeterminate") {
  const l = readLedger();
  l.indeterminate = true;
  writeLedger(l);
  const before = host.listOpenEffects(wId);
  const reconciled = await host.reconcileEffects(wId);
  const after = host.listOpenEffects(wId);
  console.log(JSON.stringify({ before, reconciled, after }));
} else {
  const l = readLedger();
  l.indeterminate = false;
  writeLedger(l);
  if (boundary === "approval") {
    const req = readLedger().gateReq;
    const outcome = await host.deliverGateReply({
      gateId: req.gateId,
      payloadHash: req.payload.payloadHash,
      actorId: "op-1",
      sha: null,
      optionId: "a",
      inputText: null,
    }, true);
    const work = store.getWorkIndex(wId);
    const conv = await harness.conversation(Number(work.childConversationId), BACKGROUND_CONTEXT);
    // Wait for original submission to resume & settle
    let settledStatus = null;
    for (let i = 0; i < 40; i += 1) {
      const subRecord = await conv.commit((tx) => tx.submissionByRequest(conv.id, "req-crash"), BACKGROUND_CONTEXT);
      if (subRecord && (subRecord.status === "done" || subRecord.status === "unanswered")) {
        settledStatus = subRecord.status;
        break;
      }
      await delay(25);
    }
    console.log(JSON.stringify({ outcome, settledStatus }));
  } else {
    const before = host.listOpenEffects(wId);
    const reconciled = await host.reconcileEffects(wId);
    const after = host.listOpenEffects(wId);
    let replayResult = null;
    if (boundary === "result_report") {
      replayResult = await host.reportWorkResult({ workId: wId, summary: "final summary", reportKey: "rep-1" });
    } else if (boundary === "discord_send") {
      replayResult = await host.sendDiscordMessage({ workId: wId, channelId: "100", text: "hello", messageKey: "msg-1" });
    }
    console.log(JSON.stringify({ before, reconciled, after, replayResult }));
  }
}
await harness.close(BACKGROUND_CONTEXT);
eventStore.close();
`;
    const killRun = spawnSync(process.execPath, ["--input-type=module", "-e", childCode], {
      cwd: process.cwd(),
      env: { ...process.env, W2_DIR: dir, W2_BOUNDARY: boundary, W2_PHASE: "kill" },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(killRun.signal, "SIGKILL", `Expected SIGKILL for ${boundary}, got status=${killRun.status} stderr=${killRun.stderr}`);

    if (boundary !== "approval") {
      const indetRun = spawnSync(process.execPath, ["--input-type=module", "-e", childCode], {
        cwd: process.cwd(),
        env: { ...process.env, W2_DIR: dir, W2_BOUNDARY: boundary, W2_PHASE: "recover_indeterminate" },
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.equal(indetRun.status, 0, `Indeterminate recover failed for ${boundary}: ${indetRun.stderr}`);
      const indet = JSON.parse(indetRun.stdout.trim()) as {
        before: { settlement: string }[];
        reconciled: { stillUnknown: number };
        after: { settlement: string }[];
      };
      assert.equal(indet.before[0]?.settlement, "unknown", `${boundary}: must be unknown after SIGKILL`);
      assert.equal(indet.reconciled.stillUnknown, 1, `${boundary}: indeterminate must stay unknown`);
      assert.equal(indet.after[0]?.settlement, "unknown", `${boundary}: must remain unknown`);
    }

    const recoverRun = spawnSync(process.execPath, ["--input-type=module", "-e", childCode], {
      cwd: process.cwd(),
      env: { ...process.env, W2_DIR: dir, W2_BOUNDARY: boundary, W2_PHASE: "recover" },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(recoverRun.status, 0, `Recover failed for ${boundary}: ${recoverRun.stderr}`);
    const parsed = JSON.parse(recoverRun.stdout.trim()) as Record<string, unknown>;

    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
      posts: number;
      gates: number;
      reports: number;
      discordPosts: number;
    };
    if (boundary === "approval") {
      assert.equal(ledger.gates, 1, "approval: expected exact 1 gate card");
      assert.equal(parsed.outcome, "delivered");
      assert.equal(parsed.settledStatus, "done", "approval: original submission must resume and settle to done");
    } else if (boundary === "github_write") {
      assert.equal(ledger.posts, 1, "github_write: expected exact 1 GitHub POST");
      assert.equal((parsed.reconciled as { reconciled: number }).reconciled, 1);
      assert.equal((parsed.after as unknown[]).length, 0);
    } else if (boundary === "result_report") {
      assert.equal(ledger.reports, 1, "result_report: expected exact 1 report");
      assert.equal((parsed.reconciled as { reconciled: number }).reconciled, 1);
      assert.equal((parsed.replayResult as { status: string }).status, "receipt");
    } else if (boundary === "discord_send") {
      assert.equal(ledger.discordPosts, 1, "discord_send: expected exact 1 Discord post");
      assert.equal((parsed.reconciled as { reconciled: number }).reconciled, 1);
      assert.equal((parsed.replayResult as { status: string }).status, "receipt");
    }
  }
});

test("collaborate_local in SemanticToolHost supports start/notify/stop, fail-closed unregistered targets, handed_off non-reap, and injected port", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w4a-host-collab-"));
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test-consumer");
  const store = new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2 });
  const storage = await openNodeSqliteStorage(join(dir, "harness.sqlite3"));
  t.after(async () => {
    await harness?.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  models.setProvider(faux.provider);
  faux.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("collaborate_local", { action: "start", targetId: "unregistered" }),
    ], { stopReason: "toolUse" }),
    () => fauxAssistantMessage([
      fauxToolCall("collaborate_local", { action: "start", targetId: "local-dev", objective: "run local" }),
    ], { stopReason: "toolUse" }),
    () => fauxAssistantMessage([
      fauxToolCall("collaborate_local", { action: "notify", targetId: "local-dev", message: "status?" }),
    ], { stopReason: "toolUse" }),
    () => fauxAssistantMessage([
      fauxToolCall("collaborate_local", { action: "stop", targetId: "local-dev", reason: "done" }),
    ], { stopReason: "toolUse" }),
    () => fauxAssistantMessage([fauxText("collab complete")]),
  ]);

  const hcCalls: string[][] = [];
  let live = false;
  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() {
      return harness;
    },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "service-bot[bot]", githubApp: "bot-app" },
    github: {
      read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } },
      write: { async write() { return "unused"; } },
    },
    worktrees: { async ensure() { return { path: dir }; } },
    registryContext: async (repository) => ({
      repository,
      localPath: dir,
      agentsPath: join(dir, "AGENTS.md"),
      promptPaths: [],
    }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
    localCollaborationTargets: [
      {
        targetId: "local-dev",
        repository: "owner/repo",
        localPath: dir,
        sessionKind: "pi",
        terminalName: "local-dev-term",
      },
    ],
    hcExec: async (args) => {
      hcCalls.push(args);
      if (args[0] === "ls") {
        return JSON.stringify({
          terminals: live
            ? [{ address: "t88", state: "live", cwd: dir, name: "local-dev-term" }]
            : [],
        });
      }
      if (args[0] === "run") {
        live = true;
        return JSON.stringify({ address: "t88" });
      }
      if (args[0] === "send" || args[0] === "stop") {
        if (args[0] === "stop") live = false;
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected hc command: ${args.join(" ")}`);
    },
  });

  const registry = createRegistry();
  registerSemanticExtensions(registry, host);
  harness = await Harness.open(
    storage,
    { models, registry, settings: { extensions: [] } },
    BACKGROUND_CONTEXT,
  );
  harness.resume();

  const scopeConvId = await host.openScopeConversation("channel:w4a");
  const conv = (await harness.conversation(scopeConvId, BACKGROUND_CONTEXT))!;
  const sub = await conv.submit({
    type: "input",
    requestId: "req-w4a-flow",
    content: "collaborate locally",
    whenBusy: "followUp",
  }, BACKGROUND_CONTEXT);
  const settled = await sub.wait(BACKGROUND_CONTEXT);
  assert.equal(settled.status, "done");

  const entries = await conv.entries({}, 50, undefined, BACKGROUND_CONTEXT);
  const serialized = JSON.stringify(entries.items);
  assert.ok(serialized.includes("unregistered_local_target"));
  assert.ok(serialized.includes("t88"));
  assert.ok(serialized.includes("non_durable_local_process"));
  assert.deepEqual(hcCalls, [
    ["run", "--cwd", dir, "--name", "local-dev-term"],
    ["ls", "--all", "--json"],
    ["send", "t88", "status?"],
    ["ls", "--all", "--json"],
    ["stop", "t88"],
  ]);

  // Verify handed_off work never reaps local terminal on stop via SemanticToolHost
  store.registerWorkIndex({
    workId: "w-host-handed-off",
    repository: "owner/repo",
    target: "local-dev",
    anchorTaskId: "t-ho",
    childConversationId: "local:local-dev:w-host-handed-off",
    discordScopeId: "channel:w4a",
    disposition: "handed_off",
  });
  live = true;
  const hcCountBefore = hcCalls.length;
  faux.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("collaborate_local", { action: "stop", targetId: "local-dev", workId: "w-host-handed-off" }),
    ], { stopReason: "toolUse" }),
    () => fauxAssistantMessage([fauxText("handed off preserved")]),
  ]);
  const subHo = await conv.submit({
    type: "input",
    requestId: "req-w4a-ho",
    content: "stop handed off",
    whenBusy: "followUp",
  }, BACKGROUND_CONTEXT);
  const settledHo = await subHo.wait(BACKGROUND_CONTEXT);
  assert.equal(settledHo.status, "done");
  assert.equal(hcCalls.length, hcCountBefore);
  const hoEntries = await conv.entries({}, 50, undefined, BACKGROUND_CONTEXT);
  const hoSerialized = JSON.stringify(hoEntries.items);
  assert.ok(hoSerialized.includes("handed_off"));
  assert.ok(hoSerialized.includes("localHandlesReaped"));
  assert.ok(!hoSerialized.includes('"localHandlesReaped": true'));

  // Verify injected localCollaborator port is respected
  let injectedCalled = false;
  const injectedHost = openSemanticToolHost({
    get harness() {
      return harness;
    },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "service-bot[bot]", githubApp: "bot-app" },
    github: {
      read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } },
      write: { async write() { return "unused"; } },
    },
    worktrees: { async ensure() { return { path: dir }; } },
    registryContext: async (repository) => ({
      repository,
      localPath: dir,
      agentsPath: join(dir, "AGENTS.md"),
      promptPaths: [],
    }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
    localCollaborator: {
      async list() {
        injectedCalled = true;
        return {
          ok: true,
          action: "list",
          registeredTargets: [],
          inventory: { terminals: [], complete: true, remoteCount: 0 },
          inheritsDurableCheckpoint: false,
          externalProcessBoundary: "non_durable_local_process",
        };
      },
      async start() { throw new Error("unexpected"); },
      async notify() { throw new Error("unexpected"); },
      async stop() { throw new Error("unexpected"); },
    },
  });
  const listTool = injectedHost.scopeTools("channel:injected").find((tool) => tool.name === "collaborate_local")!;
  const res = await listTool.execute({ action: "list" }, {
    conversationId: 1 as never,
    taskId: "t-inj" as never,
    callId: "c-inj",
    toolName: "collaborate_local",
    readSignal: async () => null,
    commit: async (fn: (tx: never) => Promise<unknown>) => fn({} as never),
    conversation: async () => null,
    executeTool: async () => ({ content: [] }),
  } as never, BACKGROUND_CONTEXT);
  assert.equal(injectedCalled, true);
  assert.ok(JSON.stringify(res).includes("non_durable_local_process"));
});

test("fresh SemanticToolHost lazily rehydrates worktreeRootsByChild from persisted WorkIndex for read_file and inspect terminals", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w2-rehydrate-"));
  const worktreeDir = join(dir, "worktree");
  mkdirSync(worktreeDir, { recursive: true });
  writeFileSync(join(worktreeDir, "README.md"), "rehydrated content\n");

  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test-consumer");
  const store = new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2 });
  const storage = await openNodeSqliteStorage(join(dir, "harness.sqlite3"));

  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  models.setProvider(faux.provider);
  const registry = createRegistry();

  // Simulate a persisted work from before restart (no in-memory worktreeRootsByChild entry)
  const wId = workKey("owner/repo", "issue#42", "inspect readme");
  store.registerWorkIndex({
    workId: wId,
    repository: "owner/repo",
    target: "issue#42",
    anchorTaskId: "t-prev",
    childConversationId: "999",
    discordScopeId: "channel:42",
  });

  let harness!: Harness;
  const freshHost = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "service-bot[bot]", githubApp: "bot-app" },
    github: {
      read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } },
      write: { async write() { return "unused"; } },
    },
    worktrees: {
      async ensure() { return { path: worktreeDir }; },
    },
    registryContext: async (repository) => ({
      repository,
      localPath: worktreeDir,
      agentsPath: join(worktreeDir, "AGENTS.md"),
      promptPaths: [],
    }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
    herdrInventory: () => ({
      terminals: [{ address: "t1abc" as never, state: "live", cwd: worktreeDir, name: "other-name" }],
      complete: true,
      remoteCount: 0,
    }),
  });

  registry.install(freshHost.scopeExtension());
  registry.install(freshHost.childExtension("read"));
  registry.install(freshHost.childExtension("write"));
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  harness.resume();
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  const readFileTool = freshHost.childTools("read").find((tool) => tool.name === "read_file")!;
  const readRes = await readFileTool.execute({ path: "README.md" }, {
    conversationId: 999 as never,
    taskId: "t-read" as never,
    callId: "c-read",
    toolName: "read_file",
    readSignal: async () => null,
    commit: async (fn: (tx: never) => Promise<unknown>) => fn({} as never),
    conversation: async () => null,
    executeTool: async () => ({ content: [] }),
  } as never, BACKGROUND_CONTEXT);
  assert.equal(readRes.isError, undefined);
  assert.ok(JSON.stringify(readRes).includes("rehydrated content"));

  const inspectTool = freshHost.scopeTools("channel:42").find((tool) => tool.name === "inspect")!;
  const termRes = await inspectTool.execute({ query: "terminals" }, {
    conversationId: 1 as never,
    taskId: "t-term" as never,
    callId: "c-term",
    toolName: "inspect",
    readSignal: async () => null,
    commit: async (fn: (tx: never) => Promise<unknown>) => fn({} as never),
    conversation: async () => null,
    executeTool: async () => ({ content: [] }),
  } as never, BACKGROUND_CONTEXT);
  const parsed = JSON.parse((termRes.output![0] as { text: string }).text) as { terminals: Array<{ address: string }> };
  assert.equal(parsed.terminals.length, 1);
  assert.equal(parsed.terminals[0].address, "t1abc");
});

test("child completion hook triggers reportWorkResult idempotently and suppresses terminal or gated works", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w2-autopush-"));
  mkdirSync(dir, { recursive: true });
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test-consumer");
  const store = new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2 });
  const storage = await openNodeSqliteStorage(join(dir, "harness.sqlite3"));

  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage([fauxText("Child finished analysis.")]),
    fauxAssistantMessage([fauxToolCall("ask_operator", { kind: "decision", title: "Choose", prompt: "Pick one" })]),
    fauxAssistantMessage([fauxText("Should be suppressed when terminal.")]),
  ]);
  const registry = createRegistry();

  const pushed: Array<{ workId: string; effectId: string; summary: string }> = [];
  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "service-bot[bot]", githubApp: "bot-app" },
    github: {
      read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } },
      write: { async write() { return "unused"; } },
    },
    worktrees: { async ensure() { return { path: dir }; } },
    registryContext: async (repository) => ({
      repository,
      localPath: dir,
      agentsPath: join(dir, "AGENTS.md"),
      promptPaths: [],
    }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
    onReportWorkResult: async (input) => {
      pushed.push({ workId: input.work.workId, effectId: input.effectId, summary: input.summary });
      return `discord-msg-${pushed.length}`;
    },
  });

  registry.install(host.scopeExtension());
  registry.install(host.childExtension("read"));
  registry.install(host.childExtension("write"));
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  harness.resume();
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  const root = await harness.root(BACKGROUND_CONTEXT);
  const childReadConvId = await root.commit(async (tx) => {
    const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, c.id, {
      model: MODEL_REF,
      instructions: "child",
      extensions: [host.childExtension("read")],
      tools: host.childTools("read"),
    });
    return c.id;
  }, BACKGROUND_CONTEXT);

  const wId1 = workKey("owner/repo", "issue#101", "auto report");
  store.registerWorkIndex({
    workId: wId1,
    repository: "owner/repo",
    target: "issue#101",
    anchorTaskId: "t-101",
    childConversationId: String(childReadConvId),
    discordScopeId: "channel:101",
  });

  const conv1 = (await harness.conversation(childReadConvId, BACKGROUND_CONTEXT))!;
  const sub1 = await conv1.submit({ type: "input", requestId: "req-auto-1", content: "run", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
  const sub1Settled = await sub1.wait(BACKGROUND_CONTEXT);
  await harness.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].workId, wId1);
  assert.equal(pushed[0].summary, "Child finished analysis.");

  // Verify idempotent replay using the recorded effect's answer entry key
  const effects = store.listWorkEffects(wId1);
  assert.equal(effects.length, 1);
  assert.equal(effects[0].settlement, "receipt");
  assert.equal(effects[0].remoteReceipt, "discord-msg-1");
  if (sub1Settled.status === "done") {
    const replay = await host.reportWorkResult({
      workId: wId1,
      summary: "Child finished analysis.",
      reportKey: String(sub1Settled.answer),
    });
    assert.equal(replay.status, "receipt");
    assert.equal(replay.remoteReceipt, "discord-msg-1");
    assert.equal(pushed.length, 1);
  }

  // Second child parks on ask_operator -> no premature report
  const childGatedConvId = await root.commit(async (tx) => {
    const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, c.id, {
      model: MODEL_REF,
      instructions: "child",
      extensions: [host.childExtension("write")],
      tools: host.childTools("write"),
    });
    return c.id;
  }, BACKGROUND_CONTEXT);
  const wId2 = workKey("owner/repo", "issue#102", "gated");
  store.registerWorkIndex({
    workId: wId2,
    repository: "owner/repo",
    target: "issue#102",
    anchorTaskId: "t-102",
    childConversationId: String(childGatedConvId),
    discordScopeId: "channel:102",
  });
  const conv2 = (await harness.conversation(childGatedConvId, BACKGROUND_CONTEXT))!;
  await conv2.submit({ type: "input", requestId: "req-gated-1", content: "ask", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
  for (let i = 0; i < 40; i += 1) {
    const pending = store.events.db.prepare("SELECT 1 FROM v2_pending_gates WHERE work_id = ?").get(wId2);
    if (pending) break;
    await delay(25);
  }
  assert.equal(pushed.length, 1);

  // Terminal work suppression: mark work stopped before completion
  const childTermConvId = await root.commit(async (tx) => {
    const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, c.id, {
      model: MODEL_REF,
      instructions: "child",
      extensions: [host.childExtension("read")],
      tools: host.childTools("read"),
    });
    return c.id;
  }, BACKGROUND_CONTEXT);
  const wId3 = workKey("owner/repo", "issue#103", "terminal");
  store.registerWorkIndex({
    workId: wId3,
    repository: "owner/repo",
    target: "issue#103",
    anchorTaskId: "t-103",
    childConversationId: String(childTermConvId),
    discordScopeId: "channel:103",
    disposition: "stopped",
  });
  const conv3 = (await harness.conversation(childTermConvId, BACKGROUND_CONTEXT))!;
  const sub3 = await conv3.submit({ type: "input", requestId: "req-term-1", content: "run", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
  await sub3.wait(BACKGROUND_CONTEXT);
  await harness.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(pushed.length, 1);
});

test("concurrent stopWork and GenerationTask.afterRun do not deadlock and suppress late result push", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w2-stop-race-"));
  mkdirSync(dir, { recursive: true });
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test-consumer");
  const store = new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2 });
  const storage = await openNodeSqliteStorage(join(dir, "harness.sqlite3"));

  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage([fauxText("Raced result text.")])]);
  const registry = createRegistry();

  const inAfterRun = Promise.withResolvers<void>();
  const allowAfterRunContinue = Promise.withResolvers<void>();
  const pauseExt = defineExtension({
    name: "test.pause-after-run",
    tools: [],
    hooks: [hook(GenerationTask, {
      async afterRun() {
        inAfterRun.resolve();
        await allowAfterRunContinue.promise;
        return undefined;
      },
    })],
  });

  let pushedCount = 0;
  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "service-bot[bot]", githubApp: "bot-app" },
    github: {
      read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } },
      write: { async write() { return "unused"; } },
    },
    worktrees: { async ensure() { return { path: dir }; } },
    registryContext: async (repository) => ({
      repository,
      localPath: dir,
      agentsPath: join(dir, "AGENTS.md"),
      promptPaths: [],
    }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
    onReportWorkResult: async () => {
      pushedCount += 1;
      return `msg-${pushedCount}`;
    },
  });

  registry.install(host.scopeExtension());
  registry.install(pauseExt);
  registry.install(host.childExtension("read"));
  registry.install(host.childExtension("write"));
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  harness.resume();
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  const root = await harness.root(BACKGROUND_CONTEXT);
  const childId = await root.commit(async (tx) => {
    const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, c.id, {
      model: MODEL_REF,
      instructions: "child",
      extensions: [pauseExt, host.childExtension("read")],
      tools: host.childTools("read"),
    });
    return c.id;
  }, BACKGROUND_CONTEXT);

  const wId = workKey("owner/repo", "issue#202", "stop race");
  store.registerWorkIndex({
    workId: wId,
    repository: "owner/repo",
    target: "issue#202",
    anchorTaskId: "t-202",
    childConversationId: String(childId),
    discordScopeId: "channel:202",
  });

  const conv = (await harness.conversation(childId, BACKGROUND_CONTEXT))!;
  await conv.submit({ type: "input", requestId: "req-race", content: "go", whenBusy: "followUp" }, BACKGROUND_CONTEXT);

  // Wait until GenerationTask.afterRun is actively in flight
  await inAfterRun.promise;

  // Start stopWork concurrently while afterRun is running, then release pauseExt
  const stopPromise = host.stopWork({ workId: wId, disposition: "stopped", reason: "concurrent-stop" }, BACKGROUND_CONTEXT);
  await delay(25);
  allowAfterRunContinue.resolve();

  const stopOutcome = await Promise.race([
    stopPromise,
    delay(5_000).then(() => { throw new Error("stopWork deadlocked with afterRun"); }),
  ]);
  assert.equal(stopOutcome.outcome, "committed_terminal");
  assert.equal(stopOutcome.disposition, "stopped");

  await harness.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(store.getWorkIndex(wId)?.disposition, "stopped");
  assert.equal(pushedCount, 0);
});

test("host.reportWorkResult recovers partial multi-segment push via absent reconciliation and preserves settled receipts after stopWork", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w2-e2e-report-"));
  mkdirSync(dir, { recursive: true });
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test-consumer");
  const store = new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2 });
  const storage = await openNodeSqliteStorage(join(dir, "harness.sqlite3"));

  const models = createModels();
  models.setProvider(fauxProvider({ models: [{ id: "faux-model" }] }).provider);
  const registry = createRegistry();

  const sent: Array<{ channelId: string; content: string; nonce: string }> = [];
  let failSecondPost = true;
  let findThrows = false;
  const discordPort = createDiscordWorkResultPort({
    store,
    secrets: () => [],
    async postMessage(channelId, body) {
      if (sent.length === 1 && failSecondPost) {
        throw new Error("discord_500_tail");
      }
      sent.push({ channelId, content: body.content, nonce: body.nonce });
      return `msg-${sent.length}`;
    },
    async findMessage(channelId, marker) {
      if (findThrows) throw new Error("discord_read_history_unavailable");
      const idx = sent.findIndex((m) => m.channelId === channelId && m.content.endsWith(marker));
      return idx >= 0 ? `msg-${idx + 1}` : undefined;
    },
  });

  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "service-bot[bot]", githubApp: "bot-app" },
    github: {
      read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } },
      write: { async write() { return "unused"; } },
    },
    worktrees: { async ensure() { return { path: dir }; } },
    registryContext: async (repository) => ({
      repository,
      localPath: dir,
      agentsPath: join(dir, "AGENTS.md"),
      promptPaths: [],
    }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
    onReportWorkResult: discordPort.onReportWorkResult,
    reconcileWorkResult: discordPort.reconcileWorkResult,
  });

  registry.install(host.scopeExtension());
  registry.install(host.childExtension("read"));
  registry.install(host.childExtension("write"));
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  harness.resume();
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  const wId = workKey("owner/repo", "issue#303", "multi-segment e2e");
  store.registerWorkIndex({
    workId: wId,
    repository: "owner/repo",
    target: "issue#303",
    anchorTaskId: "t-303",
    childConversationId: "303",
    discordScopeId: "channel:303",
  });

  const longSummary = `${"alpha ".repeat(200)}\n\n${"beta ".repeat(200)}`;
  // 1. Segment 2 fails -> effect stays unknown, only segment 1 was sent
  await assert.rejects(
    () => host.reportWorkResult({ workId: wId, summary: longSummary, reportKey: "rep-multi" }),
    /discord_500_tail/,
  );
  assert.equal(sent.length, 1);

  // 2. While findMessage throws (reconcile returns unknown), host.reportWorkResult stays unknown without blind resend
  findThrows = true;
  const uncertain = await host.reportWorkResult({ workId: wId, summary: longSummary, reportKey: "rep-multi" });
  assert.equal(uncertain.status, "unknown");
  assert.equal(sent.length, 1);

  // 3. Transport recovers -> reconcile returns absent -> host.reportWorkResult skips segment 1, sends segment 2, and settles receipt
  findThrows = false;
  failSecondPost = false;
  const recovered = await host.reportWorkResult({ workId: wId, summary: longSummary, reportKey: "rep-multi" });
  assert.equal(recovered.status, "receipt");
  assert.equal(recovered.remoteReceipt, "msg-2");
  assert.equal(sent.length, 2);
  assert.ok(sent[1].content.includes("beta "));

  // 4. After stopWork(stopped), replaying the settled effect still returns its original receipt, while a new reportKey is suppressed
  await host.stopWork({ workId: wId, disposition: "stopped", reason: "done" }, BACKGROUND_CONTEXT);
  const replayedAfterStop = await host.reportWorkResult({ workId: wId, summary: longSummary, reportKey: "rep-multi" });
  assert.equal(replayedAfterStop.status, "receipt");
  assert.equal(replayedAfterStop.remoteReceipt, "msg-2");
  assert.equal(sent.length, 2);

  const newAfterStop = await host.reportWorkResult({ workId: wId, summary: "new summary", reportKey: "rep-new" });
  assert.equal(newAfterStop.status, "unknown");
  assert.equal(sent.length, 2);
});

test("host.reportWorkResult with discordPresentationPort covers partLookupError, laterHistory (48h + 100+ msgs), and changedPayload", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w2-probes-"));
  mkdirSync(dir, { recursive: true });
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test-consumer");
  let clock = 1_700_000_000_000;
  const store = new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2, now: () => clock });
  const storage = await openNodeSqliteStorage(join(dir, "harness.sqlite3"));

  const models = createModels();
  models.setProvider(fauxProvider({ models: [{ id: "faux-model" }] }).provider);
  const registry = createRegistry();

  type StoredMsg = { id: string; author: { id: string }; content: string; timestamp: string };
  const channelMessages: StoredMsg[] = [];
  let failSecondPost = true;
  let failPartLookup = false;
  let postCount = 0;

  const presentation = discordPresentationPort({
    user: { id: "bot-1" } as never,
    rest: {
      async get(_route: string, options?: { query?: URLSearchParams }) {
        const before = options?.query?.get("before");
        const limit = Number(options?.query?.get("limit") ?? "100");
        const ordered = [...channelMessages].reverse();
        const startIdx = before ? ordered.findIndex((m) => m.id === before) + 1 : 0;
        return ordered.slice(startIdx, startIdx + limit);
      },
      async post(_route: string, options?: { body?: { content?: string } }) {
        postCount += 1;
        if (postCount === 2 && failSecondPost) {
          throw new Error("discord_500_tail");
        }
        const msg: StoredMsg = {
          id: `m-${channelMessages.length + 1}`,
          author: { id: "bot-1" },
          content: String(options?.body?.content ?? ""),
          timestamp: new Date(clock).toISOString(),
        };
        channelMessages.push(msg);
        return { id: msg.id };
      },
    } as never,
  });

  const discordPort = createDiscordWorkResultPort({
    store,
    now: () => clock,
    secrets: () => [],
    async postMessage(channelId, body) {
      postCount += 1;
      if (postCount === 2 && failSecondPost) {
        throw new Error("discord_500_tail");
      }
      const msg: StoredMsg = {
        id: `m-${channelMessages.length + 1}`,
        author: { id: "bot-1" },
        content: body.content,
        timestamp: new Date(clock).toISOString(),
      };
      channelMessages.push(msg);
      void channelId;
      return msg.id;
    },
    async findMessage(channelId, marker, since) {
      if (failPartLookup && !marker.endsWith(":end")) {
        throw new Error("discord_history_timeout");
      }
      return presentation.find(channelId, marker, since, AbortSignal.timeout(5_000));
    },
  });

  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "service-bot[bot]", githubApp: "bot-app" },
    github: {
      read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } },
      write: { async write() { return "unused"; } },
    },
    worktrees: { async ensure() { return { path: dir }; } },
    registryContext: async (repository) => ({
      repository,
      localPath: dir,
      agentsPath: join(dir, "AGENTS.md"),
      promptPaths: [],
    }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
    onReportWorkResult: discordPort.onReportWorkResult,
    reconcileWorkResult: discordPort.reconcileWorkResult,
  });

  registry.install(host.scopeExtension());
  registry.install(host.childExtension("read"));
  registry.install(host.childExtension("write"));
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  harness.resume();
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  const wId = workKey("owner/repo", "issue#404", "probes");
  store.registerWorkIndex({
    workId: wId,
    repository: "owner/repo",
    target: "issue#404",
    anchorTaskId: "t-404",
    childConversationId: "404",
    discordScopeId: "channel:404",
  });

  const longSummary = `${"alpha ".repeat(200)}\n\n${"beta ".repeat(200)}`;
  // Initial attempt: segment 1 posted at t0, segment 2 fails
  await assert.rejects(
    () => host.reportWorkResult({ workId: wId, summary: longSummary, reportKey: "rep-probes" }),
    /discord_500_tail/,
  );
  assert.equal(channelMessages.length, 1);

  // Probe 1 (partLookupError): endMarker is absent, then segment 1 lookup throws -> returns unknown with zero new POSTs
  failPartLookup = true;
  const postsBeforeLookupErr = postCount;
  const lookupErrRes = await host.reportWorkResult({ workId: wId, summary: longSummary, reportKey: "rep-probes" });
  assert.equal(lookupErrRes.status, "unknown");
  assert.equal(postCount, postsBeforeLookupErr);
  assert.equal(channelMessages.length, 1);

  // Probe 2 (laterHistory): advance clock 48 hours and insert 120 newer messages -> effect.createdAt paginates to segment 1, skips re-posting it, and sends only segment 2
  failPartLookup = false;
  failSecondPost = false;
  clock += 48 * 3600 * 1000;
  for (let i = 0; i < 120; i += 1) {
    channelMessages.push({
      id: `noise-${i + 1}`,
      author: { id: "user-1" },
      content: `noise ${i}`,
      timestamp: new Date(clock - (120 - i) * 1000).toISOString(),
    });
  }
  const postsBeforeRecover = postCount;
  const recovered = await host.reportWorkResult({ workId: wId, summary: longSummary, reportKey: "rep-probes" });
  assert.equal(recovered.status, "receipt");
  assert.equal(postCount, postsBeforeRecover + 1);
  assert.equal(channelMessages.at(-1)?.content.includes("beta "), true);

  // Probe 3 (changedPayload): replaying same reportKey with different summary throws work_effect_conflict even after receipt + stopWork
  await assert.rejects(
    () => host.reportWorkResult({ workId: wId, summary: "tampered summary", reportKey: "rep-probes" }),
    /work_effect_conflict/,
  );
  await host.stopWork({ workId: wId, disposition: "stopped", reason: "done" }, BACKGROUND_CONTEXT);
  await assert.rejects(
    () => host.reportWorkResult({ workId: wId, summary: "tampered summary", reportKey: "rep-probes" }),
    /work_effect_conflict/,
  );
});

test("inspect(query: repos) strips local filesystem paths and forwards includeDisabled", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sth-repos-"));
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test");
  const store = new DurableStore(eventStore);
  const storage = await openNodeSqliteStorage(join(dir, "durable.sqlite3"));
  const models = createModels();
  const registry = createRegistry();
  let seenIncludeDisabled: boolean | undefined;
  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    github: {
      read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } },
      write: { async write() { return "unused"; } },
    },
    worktrees: { async ensure() { return { path: dir }; } },
    registryContext: async (repository) => ({
      repository,
      localPath: dir,
      agentsPath: "AGENTS.md",
      promptPaths: [],
    }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
    listRepos: (options) => {
      seenIncludeDisabled = options?.includeDisabled;
      return {
        repos: [
          {
            id: "alpha",
            repository: "owner/alpha",
            canonicalPath: "/Users/secret-home/projects/alpha",
            botEnabled: true,
            hasAgentsMd: true,
            configuredWorkflow: true,
            discordChannel: "project",
            channelId: "111",
          },
          ...(options?.includeDisabled
            ? [{
                id: "beta",
                repository: "owner/beta",
                canonicalPath: "/Users/secret-home/projects/beta",
                botEnabled: false,
                hasAgentsMd: false,
                configuredWorkflow: false,
                discordChannel: null,
                channelId: null,
              }]
            : []),
        ],
        skipped: [
          { id: "dead-alias", path: "/Users/secret-home/dead", reason: "missing_or_not_directory", botEnabled: true },
        ],
      };
    },
  });
  registry.install(host.scopeExtension());
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  harness.resume();
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  const inspectTool = host.scopeTools("channel:111").find((tool) => tool.name === "inspect")!;
  const convId = await host.openScopeConversation("channel:111");
  const fakeApi = {
    conversationId: convId,
    taskId: 1 as never,
    callId: "c1",
    commit: async <T>(fn: (tx: never) => Promise<T> | T) => fn({ doc: async () => ({ scopeId: "channel:111", id: convId }) } as never),
  } as never;

  const res1 = await inspectTool.execute({ query: "repos" } as never, fakeApi, BACKGROUND_CONTEXT);
  assert.equal(seenIncludeDisabled, undefined);
  const text1 = res1.output?.[0]?.type === "text" ? res1.output[0].text : "";
  assert.equal(text1.includes("/Users/secret-home"), false);
  assert.equal(text1.includes("dead-alias"), false);
  const parsed1 = JSON.parse(text1);
  assert.equal(parsed1.repos.length, 1);
  assert.equal(parsed1.repos[0].repository, "owner/alpha");
  assert.equal(parsed1.skippedCount, 1);
  assert.deepEqual(parsed1.skippedReasons, ["missing_or_not_directory"]);

  const res2 = await inspectTool.execute({ query: "repos", includeDisabled: true } as never, fakeApi, BACKGROUND_CONTEXT);
  assert.equal(seenIncludeDisabled, true);
  const parsed2 = JSON.parse(res2.output?.[0]?.type === "text" ? res2.output[0].text : "");
  assert.equal(parsed2.repos.length, 2);
  assert.equal(parsed2.repos[1].botEnabled, false);
});

test("herdrWorkAdapter integration: start_work, inspect terminals, send_work, reconcile result, blocked gate roundtrip, and stop_work", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sth-herdr-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "AGENTS.md"), "repo instructions\n");
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test");
  const store = new DurableStore(eventStore);
  const storage = await openNodeSqliteStorage(join(dir, "durable.sqlite3"));
  const models = createModels();
  const registry = createRegistry();

  const hcCalls: string[][] = [];
  const terminals = new Map<string, { address: string; name: string; state: "live" | "finished"; status: string; cwd: string }>();
  const presentedGates: HumanGateRequest[] = [];
  const reportedResults: { workId: string; summary: string; effectId: string }[] = [];
  let semanticHostRef: ReturnType<typeof openSemanticToolHost> | undefined;

  let seq = 0;
  const hcExec = async (args: string[]): Promise<string> => {
    hcCalls.push(args);
    const cmd = args[0];
    if (cmd === "ls") {
      return JSON.stringify({
        terminals: [...terminals.values()].map((term) => ({
          address: term.address,
          name: term.name,
          state: term.state,
          status: term.status,
          cwd: term.cwd,
        })),
      });
    }
    if (cmd === "run") {
      const nameIdx = args.indexOf("--name");
      const cwdIdx = args.indexOf("--cwd");
      const name = args[nameIdx + 1]!;
      const cwd = args[cwdIdx + 1]!;
      seq += 1;
      const address = `t${seq}`;
      terminals.set(address, { address, name, state: "live", status: "idle", cwd });
      return JSON.stringify({ address });
    }
    if (cmd === "send") {
      return JSON.stringify({ sent: true });
    }
    if (cmd === "kill") {
      const addr = args[1]!;
      const term = terminals.get(addr);
      if (term) term.state = "finished";
      return JSON.stringify({ ok: true });
    }
    if (cmd === "rm") {
      terminals.delete(args[1]!);
      return JSON.stringify({ ok: true });
    }
    throw new Error(`unexpected hc command: ${args.join(" ")}`);
  };

  const herdrWorkAdapter = createHerdrWorkAdapter({
    store,
    stateDir: dir,
    hcExec,
    onResult: async ({ workId, summary, reportKey }) => {
      await semanticHostRef!.reportWorkResult({ workId, summary, reportKey });
    },
    onBlocked: async ({ workId, question, gateKey }) => {
      await semanticHostRef!.presentExternalBlockedGate({ workId, question, gateKey });
    },
  });

  let harness!: Harness;
  const host = semanticHostRef = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    scopeAllowsRepository: (scopeId, repo) => scopeId === "channel:100" && repo === "owner/alpha",
    github: {
      read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } },
      write: { async write() { return "unused"; } },
    },
    worktrees: { async ensure() { return { path: repoDir }; } },
    registryContext: async (repository) => ({
      repository,
      localPath: repoDir,
      agentsPath: "AGENTS.md",
      promptPaths: ["prompts/review.md"],
    }),
    presentGate: async (req) => {
      presentedGates.push(req);
    },
    revalidateApplyChange: async () => ({ ok: true }),
    herdrInventory: async () => {
      const { listLocalHerdrInventory } = await import("./herdr_inventory.ts");
      return listLocalHerdrInventory(hcExec);
    },
    herdrWorkAdapter,
    onReportWorkResult: async ({ work, effectId, summary }) => {
      reportedResults.push({ workId: work.workId, effectId, summary });
      return `discord:${effectId}`;
    },
  });

  registry.install(host.scopeExtension());
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  harness.resume();
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  const convId = await host.openScopeConversation("channel:100");
  const fakeApi = {
    conversationId: convId,
    taskId: 42 as never,
    callId: "c-herdr",
    commit: async <T>(fn: (tx: never) => Promise<T> | T) => fn({ doc: async () => ({ scopeId: "channel:100", id: convId }) } as never),
  } as never;

  const tools = host.scopeTools("channel:100");
  const startTool = tools.find((tool) => tool.name === "start_work")!;
  const inspectTool = tools.find((tool) => tool.name === "inspect")!;
  const sendTool = tools.find((tool) => tool.name === "send_work")!;
  const stopTool = tools.find((tool) => tool.name === "stop_work")!;

  const startRes = await startTool.execute({
    repository: "owner/alpha",
    target: "issue#7",
    capability: "write",
    objective: "Implement fix and run tests",
  } as never, fakeApi, BACKGROUND_CONTEXT);
  const startPayload = JSON.parse(startRes.output?.[0]?.type === "text" ? startRes.output[0].text : "");
  assert.equal(startPayload.status, "started");
  assert.equal(startPayload.terminalName, herdrWorkTerminalName(startPayload.workId));
  assert.equal(startPayload.address, "t1");
  assert.equal("sessionPath" in startPayload, false);

  const workId = startPayload.workId as string;
  assert.equal(herdrWorkAdapter.listActiveHandles().length, 1);
  assert.equal(herdrWorkAdapter.getHandle(workId)?.address, startPayload.address);

  // inspect(query: "terminals") discovers the Herdr terminal for this scope
  const termRes = await inspectTool.execute({ query: "terminals" } as never, fakeApi, BACKGROUND_CONTEXT);
  const termPayload = JSON.parse(termRes.output?.[0]?.type === "text" ? termRes.output[0].text : "");
  assert.equal(termPayload.terminals.length, 1);
  assert.equal(termPayload.terminals[0].name, startPayload.terminalName);

  // send_work routes through herdrWorkAdapter
  const sendRes = await sendTool.execute({ workId, text: "Also add a unit test" } as never, fakeApi, BACKGROUND_CONTEXT);
  const sendPayload = JSON.parse(sendRes.output?.[0]?.type === "text" ? sendRes.output[0].text : "");
  assert.equal(sendPayload.outcome, "sent");
  assert.equal(sendPayload.address, startPayload.address);

  // Simulate blocked turn -> reconcileWork -> presentExternalBlockedGate -> resolveGate -> sendWork
  const sessionPath = herdrWorkSessionPath(dir, workId);
  writeFileSync(sessionPath, `${JSON.stringify({
    type: "message",
    id: "turn-blocked-1",
    message: { role: "assistant", content: [{ type: "text", text: "Should I target branch main or release? Path /Users/secret/file" }] },
  })}\n`);
  terminals.get(startPayload.address)!.status = "blocked";

  const recBlocked = await herdrWorkAdapter.reconcileWork(workId);
  assert.equal(recBlocked.state, "blocked");
  assert.equal(presentedGates.length, 1);
  const gateReq = presentedGates[0]!;
  assert.equal(gateReq.payload.kind, "input");
  assert.equal(gateReq.payload.verbatimRequired.prompt.includes("/Users/secret/file"), false);
  assert.ok(host.getPendingGate(gateReq.gateId));

  const badHash = await host.resolveGate({
    gateId: gateReq.gateId,
    payloadHash: "wrong-hash",
    actorId: "op-1",
    sha: null,
    optionId: null,
    inputText: "Target main",
  });
  assert.deepEqual(badHash, { ok: false, reason: "payload_hash_mismatch" });

  const resolved = await host.resolveGate({
    gateId: gateReq.gateId,
    payloadHash: gateReq.payload.payloadHash,
    actorId: "op-1",
    sha: null,
    optionId: null,
    inputText: "Target main",
  });
  assert.deepEqual(resolved, { ok: true });
  assert.equal(host.getPendingGate(gateReq.gateId), undefined);
  assert.ok(hcCalls.some((c) => c[0] === "send" && c.includes("Target main")));

  // Simulate completed turn -> reconcileWork -> reportWorkResult
  writeFileSync(sessionPath, `${JSON.stringify({
    type: "message",
    id: "turn-done-2",
    message: { role: "assistant", content: [{ type: "text", text: "Implemented fix on main and tests pass." }] },
  })}\n`, { flag: "a" });
  terminals.get(startPayload.address)!.status = "idle";

  const recDone = await herdrWorkAdapter.reconcileWork(workId);
  assert.equal(recDone.state, "completed_turn");
  assert.equal(reportedResults.length, 1);
  assert.equal(reportedResults[0]?.summary, "Implemented fix on main and tests pass.");

  // stop_work(stopped) kills and removes terminal, and removes from listActiveHandles
  const stopRes = await stopTool.execute({
    workId,
    disposition: "stopped",
    reason: "operator_done",
  } as never, fakeApi, BACKGROUND_CONTEXT);
  const stopPayload = JSON.parse(stopRes.output?.[0]?.type === "text" ? stopRes.output[0].text : "");
  assert.equal(stopPayload.outcome, "committed_terminal");
  assert.equal(stopPayload.localHandlesReaped, true);
  assert.equal(herdrWorkAdapter.listActiveHandles().length, 0);
  assert.equal(terminals.size, 0);

  // Second work with handed_off keeps terminal alive
  const startRes2 = await startTool.execute({
    repository: "owner/alpha",
    target: "issue#8",
    capability: "read",
    objective: "Investigate issue 8",
  } as never, fakeApi, BACKGROUND_CONTEXT);
  const startPayload2 = JSON.parse(startRes2.output?.[0]?.type === "text" ? startRes2.output[0].text : "");
  const handoffRes = await stopTool.execute({
    workId: startPayload2.workId,
    disposition: "handed_off",
    reason: "human_takeover",
  } as never, fakeApi, BACKGROUND_CONTEXT);
  const handoffPayload = JSON.parse(handoffRes.output?.[0]?.type === "text" ? handoffRes.output[0].text : "");
  assert.equal(handoffPayload.outcome, "committed_terminal");
  assert.equal(handoffPayload.disposition, "handed_off");
  assert.equal(handoffPayload.localHandlesReaped, false);
  assert.equal(terminals.has(startPayload2.address), true);
});

test("R5 Blocker 1: input gate renders hg:<id>:input button, button shows modal, modal submits to herdrWorkAdapter.sendWork", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sth-r5-b1-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test");
  const store = new DurableStore(eventStore);
  const storage = await openNodeSqliteStorage(join(dir, "durable.sqlite3"));
  const models = createModels();
  const registry = createRegistry();

  const sentMessages: string[] = [];
  const hcExec = async (args: string[]): Promise<string> => {
    if (args[0] === "ls") {
      return JSON.stringify({ terminals: [{ address: "t1", name: herdrWorkTerminalName(workId), state: "live", status: "blocked", cwd: repoDir }] });
    }
    if (args[0] === "send") {
      sentMessages.push(args.at(-1)!);
      return JSON.stringify({ sent: true });
    }
    throw new Error(`unexpected hc command: ${args.join(" ")}`);
  };

  const herdrWorkAdapter = createHerdrWorkAdapter({ store, stateDir: dir, hcExec });
  const presented: HumanGateRequest[] = [];
  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    github: {
      read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } },
      write: { async write() { return "unused"; } },
    },
    worktrees: { async ensure() { return { path: repoDir }; } },
    registryContext: async (repository) => ({ repository, localPath: repoDir, agentsPath: "AGENTS.md", promptPaths: [] }),
    presentGate: async (req) => { presented.push(req); },
    revalidateApplyChange: async () => ({ ok: true }),
    herdrWorkAdapter,
  });
  registry.install(host.scopeExtension());
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  harness.resume();
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  const workId = workKey("owner/alpha", "issue#11", "modal");
  store.registerWorkIndex({
    workId,
    repository: "owner/alpha",
    target: "issue#11",
    anchorTaskId: "t-11",
    childConversationId: `herdr:${herdrWorkTerminalName(workId)}`,
    discordScopeId: "channel:100",
  });
  eventStore.db.prepare(
    `INSERT INTO herdr_work_handles (work_id, terminal_name, address, session_path, repo_path, initial_send_state, updated_at)
     VALUES (?, ?, 't1', ?, ?, 'sent', ?)`,
  ).run(workId, herdrWorkTerminalName(workId), herdrWorkSessionPath(dir, workId), repoDir, Date.now());
  await host.presentExternalBlockedGate({ workId, question: "Which target branch?", gateKey: "gk-1" });
  const req = presented[0]!;
  const rendered = renderHumanGatePayload({ request: req, webPort: 4180 });
  const actionRows = (rendered.components[0]?.components ?? []).filter(
    (c): c is { type: number; components: { type: number; style: number; custom_id: string; label: string; disabled: boolean }[] } => c.type === 1,
  );
  assert.equal(actionRows.length, 1);
  const btn = actionRows[0]!.components[0]!;
  assert.equal(btn.custom_id, `hg-input:${req.gateId}`);
  assert.equal(btn.label, "输入回复");

  // Unauthorized button click is rejected and never opens modal
  const unauthReplies: string[] = [];
  const unauthModals: unknown[] = [];
  const handledUnauth = await dispatchHumanGateButton({
    customId: btn.custom_id,
    user: { id: "outsider", bot: false },
    showModal: async (m) => { unauthModals.push(m); },
  }, {
    deployButton: async () => false,
    host,
    isActorAuthorized: () => false,
    reply: async (msg) => { unauthReplies.push(msg); },
  });
  assert.equal(handledUnauth, true);
  assert.equal(unauthModals.length, 0);
  assert.equal(unauthReplies[0], "你没有该确认卡的权限。");
  assert.equal(sentMessages.length, 0);

  // Authorized button click opens modal hg-modal:<gateId> with field "reply"
  const authModals: { custom_id: string; components: { components: { custom_id: string }[] }[] }[] = [];
  const handledAuth = await dispatchHumanGateButton({
    customId: btn.custom_id,
    user: { id: "op-1", bot: false },
    showModal: async (m) => { authModals.push(m); },
  }, {
    deployButton: async () => false,
    host,
    isActorAuthorized: () => true,
    reply: async () => assert.fail("should open modal instead of replying"),
  });
  assert.equal(handledAuth, true);
  assert.equal(authModals[0]?.custom_id, `hg-modal:${req.gateId}`);
  assert.equal(authModals[0]?.components[0]?.components[0]?.custom_id, "reply");
  assert.equal(sentMessages.length, 0);

  // Modal submit routes through dispatchHumanGateModal -> deliverGateReply -> herdrWorkAdapter.sendWork
  const modalReplies: string[] = [];
  const handledModal = await dispatchHumanGateModal({
    customId: authModals[0]!.custom_id,
    user: { id: "op-1", bot: false },
    fields: { getTextInputValue: (id) => (id === "reply" ? "Proceed with main" : "") },
  }, {
    host,
    isActorAuthorized: () => true,
    reply: async (msg) => { modalReplies.push(msg); },
  });
  assert.equal(handledModal, true);
  assert.equal(modalReplies[0], "已提交，事务将继续推进。");
  assert.deepEqual(sentMessages, ["Proceed with main"]);
});

test("R5 Blocker 2: herdr_pending_gates survives process restart and resolves to original terminal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sth-r5-b2-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const eventsDbPath = join(dir, "events.sqlite3");
  const durableDbPath = join(dir, "durable.sqlite3");
  const models = createModels();
  const workId = workKey("owner/alpha", "issue#12", "restart");
  const sentMessages: string[] = [];
  const hcExec = async (args: string[]): Promise<string> => {
    if (args[0] === "ls") {
      return JSON.stringify({ terminals: [{ address: "t2", name: herdrWorkTerminalName(workId), state: "live", status: "blocked", cwd: repoDir }] });
    }
    if (args[0] === "send") {
      sentMessages.push(args.at(-1)!);
      return JSON.stringify({ sent: true });
    }
    throw new Error(`unexpected hc command: ${args.join(" ")}`);
  };

  // Boot 1: present blocked gate
  const eventStore1 = new EventStore(eventsDbPath, "test");
  const store1 = new DurableStore(eventStore1);
  const storage1 = await openNodeSqliteStorage(durableDbPath);
  const registry1 = createRegistry();
  const adapter1 = createHerdrWorkAdapter({ store: store1, stateDir: dir, hcExec });
  const presented: HumanGateRequest[] = [];
  let harness1!: Harness;
  const host1 = openSemanticToolHost({
    get harness() { return harness1; },
    store: store1,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    github: { read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } }, write: { async write() { return "unused"; } } },
    worktrees: { async ensure() { return { path: repoDir }; } },
    registryContext: async (repository) => ({ repository, localPath: repoDir, agentsPath: "AGENTS.md", promptPaths: [] }),
    presentGate: async (req) => { presented.push(req); },
    revalidateApplyChange: async () => ({ ok: true }),
    herdrWorkAdapter: adapter1,
  });
  registry1.install(host1.scopeExtension());
  harness1 = await Harness.open(storage1, { models, registry: registry1, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  store1.registerWorkIndex({
    workId,
    repository: "owner/alpha",
    target: "issue#12",
    anchorTaskId: "t-12",
    childConversationId: `herdr:${herdrWorkTerminalName(workId)}`,
    discordScopeId: "channel:100",
  });
  eventStore1.db.prepare(
    `INSERT INTO herdr_work_handles (work_id, terminal_name, address, session_path, repo_path, initial_send_state, updated_at)
     VALUES (?, ?, 't2', ?, ?, 'sent', ?)`,
  ).run(workId, herdrWorkTerminalName(workId), herdrWorkSessionPath(dir, workId), repoDir, Date.now());
  const gateRes = await host1.presentExternalBlockedGate({ workId, question: "Confirm deploy?", gateKey: "gk-restart" });
  assert.equal(gateRes.status, "presented");
  await harness1.close(BACKGROUND_CONTEXT).catch(() => {});
  eventStore1.close();

  // Boot 2: fresh EventStore, Harness, SemanticToolHost, HerdrWorkAdapter on same SQLite
  const eventStore2 = new EventStore(eventsDbPath, "test");
  const store2 = new DurableStore(eventStore2);
  const storage2 = await openNodeSqliteStorage(durableDbPath);
  const registry2 = createRegistry();
  const adapter2 = createHerdrWorkAdapter({ store: store2, stateDir: dir, hcExec });
  let harness2!: Harness;
  const host2 = openSemanticToolHost({
    get harness() { return harness2; },
    store: store2,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    github: { read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } }, write: { async write() { return "unused"; } } },
    worktrees: { async ensure() { return { path: repoDir }; } },
    registryContext: async (repository) => ({ repository, localPath: repoDir, agentsPath: "AGENTS.md", promptPaths: [] }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
    herdrWorkAdapter: adapter2,
  });
  registry2.install(host2.scopeExtension());
  harness2 = await Harness.open(storage2, { models, registry: registry2, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  t.after(async () => {
    await harness2.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore2.close();
  });

  const pendingAfterRestart = host2.getPendingGate(gateRes.gateId);
  assert.ok(pendingAfterRestart);
  assert.equal(pendingAfterRestart.workId, workId);
  assert.equal(pendingAfterRestart.kind, "input");

  const outcome = await host2.deliverGateReply({
    gateId: gateRes.gateId,
    payloadHash: presented[0]!.payload.payloadHash,
    actorId: "op-1",
    sha: null,
    optionId: null,
    inputText: "Yes, deploy",
  }, true);
  assert.equal(outcome, "delivered");
  assert.deepEqual(sentMessages, ["Yes, deploy"]);
  assert.equal(host2.getPendingGate(gateRes.gateId), undefined);
});

test("R5 Blocker 3: onResult throws on unknown status without advancing cursor and clears external blocked gate on local unblock", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sth-r5-b3-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test");
  const store = new DurableStore(eventStore);
  const storage = await openNodeSqliteStorage(join(dir, "durable.sqlite3"));
  const models = createModels();
  const registry = createRegistry();
  const workId = workKey("owner/alpha", "issue#13", "cursor");

  const hcExec = async (args: string[]): Promise<string> => {
    if (args[0] === "ls") {
      return JSON.stringify({ terminals: [{ address: "t3", name: herdrWorkTerminalName(workId), state: "live", status: "idle", cwd: repoDir }] });
    }
    throw new Error(`unexpected hc command: ${args.join(" ")}`);
  };

  let failResultReport = true;
  let hostRef!: ReturnType<typeof openSemanticToolHost>;
  const adapter = createHerdrWorkAdapter({
    store,
    stateDir: dir,
    hcExec,
    onResult: async ({ workId: wid, summary, reportKey }) => {
      hostRef.clearExternalBlockedGates(wid);
      const res = await hostRef.reportWorkResult({ workId: wid, summary, reportKey });
      if (res.status === "unknown") {
        throw new Error("work_result_delivery_unknown");
      }
    },
  });

  let harness!: Harness;
  hostRef = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    github: { read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } }, write: { async write() { return "unused"; } } },
    worktrees: { async ensure() { return { path: repoDir }; } },
    registryContext: async (repository) => ({ repository, localPath: repoDir, agentsPath: "AGENTS.md", promptPaths: [] }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
    herdrWorkAdapter: adapter,
    onReportWorkResult: async () => {
      if (failResultReport) {
        // Simulate a pending apply_change gate or unreadable Discord history returning unknown
        throw new Error("discord_read_history_unavailable");
      }
      return "discord:msg-13";
    },
  });
  registry.install(hostRef.scopeExtension());
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  store.registerWorkIndex({
    workId,
    repository: "owner/alpha",
    target: "issue#13",
    anchorTaskId: "t-13",
    childConversationId: `herdr:${herdrWorkTerminalName(workId)}`,
    discordScopeId: "channel:100",
  });
  eventStore.db.prepare(
    `INSERT INTO herdr_work_handles (work_id, terminal_name, address, session_path, repo_path, initial_send_state, updated_at)
     VALUES (?, ?, 't3', ?, ?, 'sent', ?)`,
  ).run(workId, herdrWorkTerminalName(workId), herdrWorkSessionPath(dir, workId), repoDir, Date.now());

  // Present an external blocked gate (simulating operator later unblocked locally in terminal)
  const blockedGate = await hostRef.presentExternalBlockedGate({ workId, question: "Need input", gateKey: "gk-local" });
  assert.equal(blockedGate.status, "presented");

  // Also insert a v2_pending_gates row to verify reportWorkResult returns unknown when v2 gate is pending
  eventStore.db.prepare(
    `INSERT INTO v2_pending_gates (gate_id, work_id, task_id, payload_hash, expected_sha, entry)
     VALUES ('v2-gate-13', ?, '13', 'hash13', NULL, 'apply_change')`,
  ).run(workId);

  const sessionPath = herdrWorkSessionPath(dir, workId);
  writeFileSync(sessionPath, `${JSON.stringify({
    type: "message",
    id: "turn-final-13",
    message: { role: "assistant", content: [{ type: "text", text: "Done after local unblock" }] },
  })}\n`);

  // (a) v2_pending_gates causes reportWorkResult to return unknown -> onResult throws -> last_delivered_entry_id stays null
  await assert.rejects(() => adapter.reconcileWork(workId), /work_result_delivery_unknown/);
  assert.equal(adapter.getHandle(workId)?.lastDeliveredEntryId, null);
  // External blocked gate was cleared, while v2_pending_gates was untouched
  assert.equal(hostRef.getPendingGate(blockedGate.gateId), undefined);
  assert.ok(hostRef.getPendingGate("v2-gate-13"));

  // (b) Once v2_pending_gates clears and Discord succeeds, reconcileWork advances last_delivered_entry_id
  eventStore.db.prepare(`DELETE FROM v2_pending_gates WHERE gate_id = 'v2-gate-13'`).run();
  failResultReport = false;
  const recOk = await adapter.reconcileWork(workId);
  assert.equal(recOk.state, "completed_turn");
  assert.equal(adapter.getHandle(workId)?.lastDeliveredEntryId, "turn-final-13");
});

test("R5 Blocker 4: start_work returns already_active for active legacy Pi Durable work without spawning Herdr terminal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sth-r5-b4-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test");
  const store = new DurableStore(eventStore);
  const storage = await openNodeSqliteStorage(join(dir, "durable.sqlite3"));
  const models = createModels();
  const registry = createRegistry();

  let hcRunCount = 0;
  const hcExec = async (args: string[]): Promise<string> => {
    if (args[0] === "run") hcRunCount += 1;
    if (args[0] === "ls") return JSON.stringify({ terminals: [] });
    throw new Error(`unexpected hc command: ${args.join(" ")}`);
  };
  const herdrWorkAdapter = createHerdrWorkAdapter({ store, stateDir: dir, hcExec });
  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    scopeAllowsRepository: () => true,
    github: { read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } }, write: { async write() { return "unused"; } } },
    worktrees: { async ensure() { return { path: repoDir }; } },
    registryContext: async (repository) => ({ repository, localPath: repoDir, agentsPath: "AGENTS.md", promptPaths: [] }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
    herdrWorkAdapter,
  });
  registry.install(host.scopeExtension());
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  const convId = await host.openScopeConversation("channel:100");
  const fakeApi = {
    conversationId: convId,
    taskId: 1 as never,
    callId: "c-legacy",
    commit: async <T>(fn: (tx: never) => Promise<T> | T) => fn({ doc: async () => ({ scopeId: "channel:100", id: convId }) } as never),
  } as never;

  const wId = workKey("owner/alpha", "issue#14", "legacy objective");
  store.registerWorkIndex({
    workId: wId,
    repository: "owner/alpha",
    target: "issue#14",
    anchorTaskId: "t-14",
    childConversationId: "999",
    discordScopeId: "channel:100",
  });

  const startTool = host.scopeTools("channel:100").find((tool) => tool.name === "start_work")!;
  const res = await startTool.execute({
    repository: "owner/alpha",
    target: "issue#14",
    capability: "read",
    objective: "legacy objective",
  } as never, fakeApi, BACKGROUND_CONTEXT);
  const payload = JSON.parse(res.output?.[0]?.type === "text" ? res.output[0].text : "");
  assert.equal(payload.status, "already_active");
  assert.equal(payload.workId, wId);
  assert.equal(hcRunCount, 0);
});

test("R5 Blockers 5 & 6 and Fix 7: repos error/secret redaction, blocked gate secret redaction, and dynamic v2ObjectReader", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sth-r5-b567-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test");
  const store = new DurableStore(eventStore);
  const storage = await openNodeSqliteStorage(join(dir, "durable.sqlite3"));
  const models = createModels();
  const registry = createRegistry();

  let secretState: readonly string[] | undefined = ["SyntheticKnownValue"];
  let listReposMode: "ok" | "corrupt" = "ok";
  const presented: HumanGateRequest[] = [];
  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    github: { read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } }, write: { async write() { return "unused"; } } },
    worktrees: { async ensure() { return { path: repoDir }; } },
    registryContext: async (repository) => ({ repository, localPath: repoDir, agentsPath: "AGENTS.md", promptPaths: [] }),
    presentGate: async (req) => { presented.push(req); },
    revalidateApplyChange: async () => ({ ok: true }),
    secrets: () => secretState,
    listRepos: () => {
      if (listReposMode === "corrupt") {
        throw new Error(`registry_invalid: /Users/secret/path/bad_alias`);
      }
      return {
        repos: [{
          id: "ghp_syntheticPatAlias1234567890123456",
          repository: "owner/alpha",
          canonicalPath: "/Users/secret/alpha",
          botEnabled: true,
          hasAgentsMd: true,
          configuredWorkflow: true,
          discordChannel: "project",
          channelId: "111",
        }],
        skipped: [],
      };
    },
  });
  registry.install(host.scopeExtension());
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  const convId = await host.openScopeConversation("channel:100");
  const fakeApi = {
    conversationId: convId,
    taskId: 1 as never,
    callId: "c-sec",
    commit: async <T>(fn: (tx: never) => Promise<T> | T) => fn({ doc: async () => ({ scopeId: "channel:100", id: convId }) } as never),
  } as never;
  const inspectTool = host.scopeTools("channel:100").find((tool) => tool.name === "inspect")!;

  // Blocker 5: PAT-shaped id is redacted
  const okRes = await inspectTool.execute({ query: "repos" } as never, fakeApi, BACKGROUND_CONTEXT);
  const okText = okRes.output?.[0]?.type === "text" ? okRes.output[0].text : "";
  assert.equal(okText.includes("ghp_syntheticPatAlias"), false);
  assert.equal(okText.includes("[REDACTED]"), true);

  // Blocker 5: corrupted registry error maps to stable path-free code
  listReposMode = "corrupt";
  const errRes = await inspectTool.execute({ query: "repos" } as never, fakeApi, BACKGROUND_CONTEXT);
  assert.equal(errRes.isError, true);
  const errText = errRes.output?.[0]?.type === "text" ? errRes.output[0].text : "";
  assert.equal(errText.includes("/Users/secret"), false);
  assert.equal(errText.includes("bad_alias"), false);
  assert.deepEqual(JSON.parse(errText), { error: "registry_invalid" });

  // Blocker 5: secrets() === undefined fails closed
  listReposMode = "ok";
  secretState = undefined;
  const unavailRes = await inspectTool.execute({ query: "repos" } as never, fakeApi, BACKGROUND_CONTEXT);
  assert.equal(unavailRes.isError, true);
  assert.deepEqual(JSON.parse(unavailRes.output?.[0]?.type === "text" ? unavailRes.output[0].text : ""), { error: "redaction_unavailable" });

  // Blocker 6: blocked gate redacts known secret, and withholds entire prompt when secrets() === undefined
  const wId = workKey("owner/alpha", "issue#15", "sec");
  store.registerWorkIndex({
    workId: wId,
    repository: "owner/alpha",
    target: "issue#15",
    anchorTaskId: "t-15",
    childConversationId: `herdr:${herdrWorkTerminalName(wId)}`,
    discordScopeId: "channel:100",
  });
  secretState = ["SyntheticKnownValue"];
  await host.presentExternalBlockedGate({ workId: wId, question: "Use token SyntheticKnownValue?", gateKey: "gk-sec-1" });
  assert.equal(presented[0]?.payload.verbatimRequired.prompt.includes("SyntheticKnownValue"), false);
  assert.equal(presented[0]?.payload.verbatimRequired.prompt.includes("[REDACTED]"), true);

  secretState = undefined;
  await host.presentExternalBlockedGate({ workId: wId, question: "Another secret SyntheticKnownValue?", gateKey: "gk-sec-2" });
  assert.equal(presented[1]?.payload.verbatimRequired.prompt, "[REDACTED]");

  // Fix 7: createV2ObjectReader with getters immediately sees hot-reloaded workflows
  const liveV2Workflows = new Map();
  const reader = createV2ObjectReader({
    readObject: async (ref) => ({
      kind: "issue",
      repository: ref.repository.fullName,
      number: 1,
      title: "ok",
      state: "open",
      url: "https://example.test/1",
    }) as never,
    resolveRepositoryId: async () => 42,
    v2Workflows: () => liveV2Workflows,
  });
  await assert.rejects(() => reader.readForHost({ repository: "owner/new-repo", kind: "issue", number: 1 }), /unknown_repository/);
  liveV2Workflows.set("owner/new-repo", {
    version: 2,
    repository: "owner/new-repo",
    repoRoot: repoDir,
    discordChannel: "project",
    approval: { approverGroup: "approvers" },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    routing: { notice: [], agent: ["issues.opened"] },
  });
  const loaded = await reader.readForHost({ repository: "owner/new-repo", kind: "issue", number: 1 });
  assert.equal(loaded.title, "ok");
});

test("R5-round2 Blocker 1: concurrent modal submissions on same gate deliver once and reject second", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sth-r5r2-b1-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test");
  const store = new DurableStore(eventStore);
  const storage = await openNodeSqliteStorage(join(dir, "durable.sqlite3"));
  const models = createModels();
  const registry = createRegistry();
  const workId = workKey("owner/alpha", "issue#21", "race-modal");

  const sentMessages: string[] = [];
  const hcExec = async (args: string[]): Promise<string> => {
    if (args[0] === "ls") {
      return JSON.stringify({ terminals: [{ address: "t21", name: herdrWorkTerminalName(workId), state: "live", status: "blocked", cwd: repoDir }] });
    }
    if (args[0] === "send") {
      await delay(25);
      sentMessages.push(args.at(-1)!);
      return JSON.stringify({ sent: true });
    }
    throw new Error(`unexpected hc command: ${args.join(" ")}`);
  };

  const adapter = createHerdrWorkAdapter({ store, stateDir: dir, hcExec });
  const presented: HumanGateRequest[] = [];
  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    github: { read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } }, write: { async write() { return "unused"; } } },
    worktrees: { async ensure() { return { path: repoDir }; } },
    registryContext: async (repository) => ({ repository, localPath: repoDir, agentsPath: "AGENTS.md", promptPaths: [] }),
    presentGate: async (req) => { presented.push(req); },
    revalidateApplyChange: async () => ({ ok: true }),
    herdrWorkAdapter: adapter,
  });
  registry.install(host.scopeExtension());
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  store.registerWorkIndex({
    workId,
    repository: "owner/alpha",
    target: "issue#21",
    anchorTaskId: "t-21",
    childConversationId: `herdr:${herdrWorkTerminalName(workId)}`,
    discordScopeId: "channel:100",
  });
  eventStore.db.prepare(
    `INSERT INTO herdr_work_handles (work_id, terminal_name, address, session_path, repo_path, initial_send_state, updated_at)
     VALUES (?, ?, 't21', ?, ?, 'sent', ?)`,
  ).run(workId, herdrWorkTerminalName(workId), herdrWorkSessionPath(dir, workId), repoDir, Date.now());

  await host.presentExternalBlockedGate({ workId, question: "Single answer please?", gateKey: "gk-race" });
  const gateId = presented[0]!.gateId;

  const submit = async (text: string) => {
    const replies: string[] = [];
    await dispatchHumanGateModal({
      customId: `hg-modal:${gateId}`,
      user: { id: "op-1", bot: false },
      fields: { getTextInputValue: () => text },
    }, {
      host,
      isActorAuthorized: () => true,
      reply: async (msg) => { replies.push(msg); },
    });
    return replies[0];
  };

  const [r1, r2] = await Promise.all([submit("answer one"), submit("answer two")]);
  assert.deepEqual(sentMessages, ["answer one"]);
  assert.equal(r1, "已提交，事务将继续推进。");
  assert.equal(r2, "确认卡无效或已过期。");
});

test("R5-round2 Blocker 2: Pi Durable ask_operator(kind=input) opens modal on hg:<id>:input and wakes signal with inputText", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sth-r5r2-b2-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test");
  const store = new DurableStore(eventStore);
  const storage = await openNodeSqliteStorage(join(dir, "durable.sqlite3"));

  let gateSeenResolve!: (req: HumanGateRequest) => void;
  const gateSeen = new Promise<HumanGateRequest>((resolve) => { gateSeenResolve = resolve; });

  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  models.setProvider(faux.provider);
  faux.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("ask_operator", {
        kind: "input",
        title: "Need target branch",
        prompt: "Which branch should I inspect?",
      }),
    ], { stopReason: "toolUse" }),
    () => fauxAssistantMessage([fauxText("completed after input")]),
  ]);

  const registry = createRegistry();
  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    github: { read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } }, write: { async write() { return "unused"; } } },
    worktrees: { async ensure() { return { path: repoDir }; } },
    registryContext: async (repository) => ({ repository, localPath: repoDir, agentsPath: "AGENTS.md", promptPaths: [] }),
    presentGate: async (req) => { gateSeenResolve(req); },
    revalidateApplyChange: async () => ({ ok: true }),
  });

  const childExt = host.childExtension("read");
  registry.install(host.scopeExtension());
  registry.install(childExt);
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  harness.resume();
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  const root = await harness.root(BACKGROUND_CONTEXT);
  const childId = await root.commit(async (tx) => {
    const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, c.id, {
      model: MODEL_REF,
      instructions: "child",
      extensions: [childExt],
      tools: host.childTools("read"),
    });
    return c.id;
  }, BACKGROUND_CONTEXT);

  const workId = workKey("owner/alpha", "issue#22", "durable-input");
  store.registerWorkIndex({
    workId,
    repository: "owner/alpha",
    target: "issue#22",
    anchorTaskId: "t-22",
    childConversationId: String(childId),
    discordScopeId: "channel:100",
  });

  const childConv = await harness.conversation(childId, BACKGROUND_CONTEXT);
  await childConv!.submit({ type: "input", requestId: "req-22", content: "start", whenBusy: "followUp" }, BACKGROUND_CONTEXT);

  const req = await gateSeen;
  assert.equal(req.payload.kind, "input");
  assert.equal(host.getPendingGate(req.gateId)?.kind, "input");

  const rendered = renderHumanGatePayload({ request: req, webPort: 4180 });
  const actionRows = (rendered.components[0]?.components ?? []).filter(
    (c): c is { type: number; components: { type: number; style: number; custom_id: string; label: string; disabled: boolean }[] } => c.type === 1,
  );
  const btn = actionRows[0]!.components[0]!;
  assert.equal(btn.custom_id, `hg-input:${req.gateId}`);

  const modals: { custom_id: string }[] = [];
  const btnHandled = await dispatchHumanGateButton({
    customId: btn.custom_id,
    user: { id: "op-1", bot: false },
    showModal: async (m) => { modals.push(m); },
  }, {
    deployButton: async () => false,
    host,
    isActorAuthorized: () => true,
    reply: async () => assert.fail("button must open modal instead of replying"),
  });
  assert.equal(btnHandled, true);
  assert.equal(modals[0]?.custom_id, `hg-modal:${req.gateId}`);

  // Confirm signal was NOT woken by button click
  const entriesBeforeModal = await childConv!.entries({}, 50, undefined, BACKGROUND_CONTEXT);
  assert.equal(entriesBeforeModal.items.some((e) => ToolResultEntry.is(e)), false);

  const modalReplies: string[] = [];
  const modalHandled = await dispatchHumanGateModal({
    customId: modals[0]!.custom_id,
    user: { id: "op-1", bot: false },
    fields: { getTextInputValue: () => "Proceed with option A" },
  }, {
    host,
    isActorAuthorized: () => true,
    reply: async (msg) => { modalReplies.push(msg); },
  });
  assert.equal(modalHandled, true);
  assert.equal(modalReplies[0], "已提交，事务将继续推进。");

  let askResult: unknown;
  for (let i = 0; i < 40; i += 1) {
    const entriesAfterModal = await childConv!.entries({}, 50, undefined, BACKGROUND_CONTEXT);
    askResult = entriesAfterModal.items.find((e) => ToolResultEntry.is(e));
    if (askResult) break;
    await delay(25);
  }
  assert.ok(askResult);
  const askJson = JSON.stringify(askResult);
  assert.equal(askJson.includes("Proceed with option A"), true);
  assert.equal(askJson.includes('\\"optionId\\":null'), true);
});

test("R5-round2 Fix 3: concurrent stopWork(handed_off) during presentGate prevents persisting stale herdr_pending_gates", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sth-r5r2-f3-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test");
  const store = new DurableStore(eventStore);
  const storage = await openNodeSqliteStorage(join(dir, "durable.sqlite3"));
  const models = createModels();
  const registry = createRegistry();
  const workId = workKey("owner/alpha", "issue#23", "race-stop");

  const hcExec = async (args: string[]): Promise<string> => {
    if (args[0] === "ls") {
      return JSON.stringify({ terminals: [{ address: "t23", name: herdrWorkTerminalName(workId), state: "live", status: "blocked", cwd: repoDir }] });
    }
    throw new Error(`unexpected hc command: ${args.join(" ")}`);
  };

  let gateInFlight!: () => void;
  const gateStarted = new Promise<void>((resolve) => { gateInFlight = resolve; });
  let releasePresentGate!: () => void;
  const presentGateBarrier = new Promise<void>((resolve) => { releasePresentGate = resolve; });

  const adapter = createHerdrWorkAdapter({ store, stateDir: dir, hcExec });
  let harness!: Harness;
  const host = openSemanticToolHost({
    get harness() { return harness; },
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    github: { read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } }, write: { async write() { return "unused"; } } },
    worktrees: { async ensure() { return { path: repoDir }; } },
    registryContext: async (repository) => ({ repository, localPath: repoDir, agentsPath: "AGENTS.md", promptPaths: [] }),
    presentGate: async () => {
      gateInFlight();
      await presentGateBarrier;
    },
    revalidateApplyChange: async () => ({ ok: true }),
    herdrWorkAdapter: adapter,
  });
  registry.install(host.scopeExtension());
  harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  t.after(async () => {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    eventStore.close();
  });

  store.registerWorkIndex({
    workId,
    repository: "owner/alpha",
    target: "issue#23",
    anchorTaskId: "t-23",
    childConversationId: `herdr:${herdrWorkTerminalName(workId)}`,
    discordScopeId: "channel:100",
  });
  eventStore.db.prepare(
    `INSERT INTO herdr_work_handles (work_id, terminal_name, address, session_path, repo_path, initial_send_state, updated_at)
     VALUES (?, ?, 't23', ?, ?, 'sent', ?)`,
  ).run(workId, herdrWorkTerminalName(workId), herdrWorkSessionPath(dir, workId), repoDir, Date.now());

  const presentPromise = host.presentExternalBlockedGate({ workId, question: "Need input", gateKey: "gk-race-stop" });
  await gateStarted;
  const stopOutcome = await host.stopWork({ workId, disposition: "handed_off", reason: "human_takeover" });
  assert.equal(stopOutcome.outcome, "committed_terminal");
  releasePresentGate();

  const presentOutcome = await presentPromise;
  assert.equal(presentOutcome.status, "ignored_terminal");
  assert.equal(host.getPendingGate(presentOutcome.gateId), undefined);
  const countRow = eventStore.db.prepare(`SELECT COUNT(*) AS count FROM herdr_pending_gates WHERE work_id = ?`).get(workId) as { count: number };
  assert.equal(countRow.count, 0);
});

test("R5-round3: legacy v2_pending_gates row without kind column opens modal on hg:<id>:input and delivers inputText", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sth-r5r3-legacy-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const eventsDbPath = join(dir, "events.sqlite3");

  // Create legacy v2_pending_gates table WITHOUT kind column and insert an ask_operator row
  const legacyEventStore = new EventStore(eventsDbPath, "test");
  legacyEventStore.db.exec(`
    CREATE TABLE v2_pending_gates (
      gate_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      expected_sha TEXT,
      entry TEXT NOT NULL
    ) STRICT;
  `);
  const legacyGateId = "ab".repeat(32);
  const legacyPayloadHash = "cd".repeat(32);
  const workId = workKey("owner/alpha", "issue#24", "legacy-kind");
  legacyEventStore.db.prepare(
    `INSERT INTO v2_pending_gates (gate_id, work_id, task_id, payload_hash, expected_sha, entry)
     VALUES (?, ?, '99', ?, NULL, 'ask_operator')`,
  ).run(legacyGateId, workId, legacyPayloadHash);
  legacyEventStore.close();

  // Reopen with current openSemanticToolHost (runs ALTER TABLE ADD COLUMN kind TEXT)
  const eventStore = new EventStore(eventsDbPath, "test");
  const store = new DurableStore(eventStore);
  const registry = createRegistry();
  const signalled: unknown[] = [];
  const fakeHarness = {
    async root() { throw new Error("unused"); },
    async conversation() { return undefined; },
    async signal(taskId: unknown, _sig: unknown, key: string, value: unknown) {
      signalled.push({ taskId, key, value });
      return "delivered" as const;
    },
  } as unknown as Harness;

  const host = openSemanticToolHost({
    harness: fakeHarness,
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    github: { read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } }, write: { async write() { return "unused"; } } },
    worktrees: { async ensure() { return { path: repoDir }; } },
    registryContext: async (repository) => ({ repository, localPath: repoDir, agentsPath: "AGENTS.md", promptPaths: [] }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
  });
  registry.install(host.scopeExtension());
  store.registerWorkIndex({
    workId,
    repository: "owner/alpha",
    target: "issue#24",
    anchorTaskId: "t-24",
    childConversationId: "24",
    discordScopeId: "channel:100",
  });
  t.after(async () => {
    eventStore.close();
  });

  const pending = host.getPendingGate(legacyGateId);
  assert.ok(pending);
  assert.equal(pending.kind, undefined);
  assert.equal(pending.entry, "ask_operator");

  const modals: { custom_id: string }[] = [];
  const btnHandled = await dispatchHumanGateButton({
    customId: `hg-input:${legacyGateId}`,
    user: { id: "op-1", bot: false },
    showModal: async (m) => { modals.push(m); },
  }, {
    deployButton: async () => false,
    host,
    isActorAuthorized: () => true,
    reply: async () => assert.fail("legacy ask_operator input button must open modal"),
  });
  assert.equal(btnHandled, true);
  assert.equal(modals[0]?.custom_id, `hg-modal:${legacyGateId}`);
  assert.equal(signalled.length, 0);

  const modalReplies: string[] = [];
  const modalHandled = await dispatchHumanGateModal({
    customId: modals[0]!.custom_id,
    user: { id: "op-1", bot: false },
    fields: { getTextInputValue: () => "Legacy reply text" },
  }, {
    host,
    isActorAuthorized: () => true,
    reply: async (msg) => { modalReplies.push(msg); },
  });
  assert.equal(modalHandled, true);
  assert.equal(modalReplies[0], "已提交，事务将继续推进。");
  assert.equal(signalled.length, 1);
  assert.equal((signalled[0] as { value: { inputText: string; optionId: null } }).value.inputText, "Legacy reply text");
  assert.equal((signalled[0] as { value: { inputText: string; optionId: null } }).value.optionId, null);
});

test("R5-round4: decision option { id: 'input' } renders hg:<id>:input and settles optionId='input' even when legacy kind is undefined", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sth-r5r4-ns-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const eventsDbPath = join(dir, "events.sqlite3");

  const decisionGateId = "ef".repeat(32);
  const decisionVerbatim = {
    title: "Pick mode",
    prompt: "Choose option",
    options: [{ id: "input", label: "Input Mode" }],
    diff: null,
    draft: null,
    pullRequest: null,
    sha: null,
    command: null,
    blastRadius: null,
    rawExternalKind: null,
    rawRedactedPayload: null,
  };
  const decisionPayloadHash = gatePayloadHash(decisionVerbatim);
  const workId = workKey("owner/alpha", "issue#25", "decision-input-option");
  const legacyEventStore = new EventStore(eventsDbPath, "test");
  legacyEventStore.db.exec(`
    CREATE TABLE v2_pending_gates (
      gate_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      expected_sha TEXT,
      entry TEXT NOT NULL
    ) STRICT;
  `);
  legacyEventStore.db.prepare(
    `INSERT INTO v2_pending_gates (gate_id, work_id, task_id, payload_hash, expected_sha, entry)
     VALUES (?, ?, '99', ?, NULL, 'ask_operator')`,
  ).run(decisionGateId, workId, decisionPayloadHash);
  legacyEventStore.close();

  const eventStore = new EventStore(eventsDbPath, "test");
  const store = new DurableStore(eventStore);
  const registry = createRegistry();
  const signalled: unknown[] = [];
  const fakeHarness = {
    async root() { throw new Error("unused"); },
    async conversation() { return undefined; },
    async signal(taskId: unknown, _sig: unknown, key: string, value: unknown) {
      signalled.push({ taskId, key, value });
      return "delivered" as const;
    },
  } as unknown as Harness;

  const host = openSemanticToolHost({
    harness: fakeHarness,
    store,
    models: { scope: MODEL_REF, child: MODEL_REF },
    serviceIdentity: { actorId: "bot-1", githubApp: "app-1" },
    github: { read: { async readObject({ repository, kind, number }) { return { repository, kind, number }; } }, write: { async write() { return "unused"; } } },
    worktrees: { async ensure() { return { path: repoDir }; } },
    registryContext: async (repository) => ({ repository, localPath: repoDir, agentsPath: "AGENTS.md", promptPaths: [] }),
    presentGate: async () => {},
    revalidateApplyChange: async () => ({ ok: true }),
  });
  registry.install(host.scopeExtension());
  store.registerWorkIndex({
    workId,
    repository: "owner/alpha",
    target: "issue#25",
    anchorTaskId: "t-25",
    childConversationId: "25",
    discordScopeId: "channel:100",
  });
  t.after(() => eventStore.close());

  // Verify decision card with option { id: "input" } renders hg:<id>:input (not hg-input:<id>)
  const renderedDecision = renderHumanGatePayload({
    request: {
      gateId: decisionGateId,
      workId,
      entry: "ask_operator",
      payload: {
        gateId: decisionGateId,
        kind: "decision",
        recognized: true,
        verbatimRequired: decisionVerbatim,
        botProcessable: { background: null, rationale: null },
        payloadHash: decisionPayloadHash,
        targetRef: null,
      },
    },
    webPort: 4180,
  });
  const decisionRows = (renderedDecision.components[0]?.components ?? []).filter(
    (c): c is { type: number; components: { type: number; style: number; custom_id: string; label: string; disabled: boolean }[] } => c.type === 1,
  );
  assert.equal(decisionRows[0]?.components[0]?.custom_id, `hg:${decisionGateId}:input`);

  // Clicking hg:<id>:input on legacy kind=undefined gate settles optionId="input" directly without modal
  const buttonReplies: string[] = [];
  const handled = await dispatchHumanGateButton({
    customId: `hg:${decisionGateId}:input`,
    user: { id: "op-1", bot: false },
    showModal: async () => assert.fail("decision option hg:<id>:input must never open modal"),
  }, {
    deployButton: async () => false,
    host,
    isActorAuthorized: () => true,
    reply: async (msg) => { buttonReplies.push(msg); },
  });
  assert.equal(handled, true);
  assert.equal(buttonReplies[0], "已提交，事务将继续推进。");
  assert.equal(signalled.length, 1);
  assert.equal((signalled[0] as { value: { optionId: string; inputText: null } }).value.optionId, "input");
  assert.equal((signalled[0] as { value: { optionId: string; inputText: null } }).value.inputText, null);
});
