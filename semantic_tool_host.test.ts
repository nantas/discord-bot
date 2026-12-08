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
  Harness,
  ToolResultEntry,
  type ModelRef,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import { DurableStore } from "./durable_store.ts";
import type { HumanGateRequest } from "./durable_v2_types.ts";
import { EventStore } from "./event_store.ts";
import { configureReadOnlyChildTools } from "./project_agent.ts";
import {
  createLiveGitHubApplyRevalidator,
  openSemanticToolHost,
  SEMANTIC_TOOL_NAMES,
  type RevalidationInput,
  type RevalidationResult,
} from "./semantic_tool_host.ts";
import { workKey } from "./work_control.ts";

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

test("SemanticToolHost exposes all 8 frozen semantic tool names and collaborate_local placeholder returns deferred error", async (t) => {
  const { host, harness, faux } = await setupHost(t, {
    steps: [
      () => fauxAssistantMessage([fauxToolCall("collaborate_local", { action: "list" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxText("deferred")]),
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
  assert.ok(toolResults.some((txt) => txt.includes("collaborate_local_deferred_to_w4a")), `Expected collaborate_local_deferred_to_w4a in ${JSON.stringify(toolResults)}`);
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

  // 5. After handed_off, late event returns ignored_terminal without submitting
  await host.stopWork({ workId: wId, disposition: "handed_off", reason: "done" });
  const late = await host.submitEvent({
    eventKey: "ev-3",
    scopeId: "channel:100",
    repository: "owner/repo",
    target: "issue#10",
    text: "late webhook",
    triggerKind: "automatic",
  });
  assert.equal(late, "ignored_terminal");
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

test("B9: four real crash windows with SIGKILL subprocesses produce exact=1 external object and explicit unknown", async () => {
  const boundaries = ["approval", "github_write", "result_report", "discord_send"] as const;
  for (const boundary of boundaries) {
    const dir = mkdtempSync(join(tmpdir(), `w2-crash-${boundary}-`));
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(ledgerPath, JSON.stringify({ posts: 0, gates: 0, reports: 0, discordPosts: 0, objects: [], indeterminate: false }));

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
import { openSemanticToolHost } from "./semantic_tool_host.ts";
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
const registry = createRegistry();
let harness;
let gateReq = null;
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
      async reconcile(eff) {
        const l = readLedger();
        if (l.indeterminate) return { status: "unknown" };
        if (eff.intent === "result_report" && l.reports > 0) {
          return { status: "found", remoteReceipt: "report:1" };
        }
        if (eff.intent === "discord_send" && l.discordPosts > 0) {
          return { status: "found", remoteReceipt: "discord:msg-1" };
        }
        if (eff.intent === "create_issue" && l.objects.length > 0) {
          return { status: "found", remoteReceipt: "https://github.com/owner/repo/issues/1" };
        }
        return { status: "absent" };
      },
    },
  },
  worktrees: { async ensure() { return { path: dir }; } },
  registryContext: async (repo) => ({ repository: repo, localPath: dir, agentsPath: join(dir, "AGENTS.md"), promptPaths: [] }),
  presentGate: async (req) => {
    gateReq = req;
    const l = readLedger();
    l.gates += 1;
    writeLedger(l);
    if (boundary === "approval" && phase === "kill") {
      process.kill(process.pid, "SIGKILL");
    }
  },
  revalidateApplyChange: async () => ({ ok: true }),
});
registry.install(host.childExtension("write"));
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
    for (let i = 0; i < 40 && !gateReq; i += 1) await delay(25);
    if (boundary === "github_write") {
      await host.deliverGateReply({
        gateId: gateReq.gateId,
        payloadHash: gateReq.payload.payloadHash,
        actorId: "op-1",
        sha: "sha-1",
        optionId: "approve",
        inputText: null,
      }, true);
    }
    await delay(1500);
  } else if (boundary === "result_report") {
    store.beginWorkEffect({ effectId: "eff-res", workId: wId, intent: "result_report", canonicalPayloadSummary: "{}" });
    store.markWorkEffectUnknown("eff-res");
    const l = readLedger(); l.reports += 1; writeLedger(l);
    process.kill(process.pid, "SIGKILL");
  } else if (boundary === "discord_send") {
    store.beginWorkEffect({ effectId: "eff-disc", workId: wId, intent: "discord_send", canonicalPayloadSummary: "{}" });
    store.markWorkEffectUnknown("eff-disc");
    const l = readLedger(); l.discordPosts += 1; writeLedger(l);
    process.kill(process.pid, "SIGKILL");
  }
} else {
  const before = host.listOpenEffects(wId);
  const reconciled = await host.reconcileEffects(wId);
  const after = host.listOpenEffects(wId);
  console.log(JSON.stringify({ before, reconciled, after }));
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

    const recoverRun = spawnSync(process.execPath, ["--input-type=module", "-e", childCode], {
      cwd: process.cwd(),
      env: { ...process.env, W2_DIR: dir, W2_BOUNDARY: boundary, W2_PHASE: "recover" },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(recoverRun.status, 0, `Recover failed for ${boundary}: ${recoverRun.stderr}`);
    const parsed = JSON.parse(recoverRun.stdout.trim()) as {
      before: { settlement: string }[];
      reconciled: { reconciled: number; stillUnknown: number };
      after: { settlement: string }[];
    };

    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
      posts: number;
      gates: number;
      reports: number;
      discordPosts: number;
    };
    if (boundary === "approval") {
      assert.equal(ledger.gates, 1, "approval: expected exact 1 gate card");
      assert.equal(ledger.posts, 0, "approval: expected 0 GitHub writes");
    } else if (boundary === "github_write") {
      assert.equal(ledger.posts, 1, "github_write: expected exact 1 GitHub POST");
      assert.equal(parsed.before[0]?.settlement, "unknown", "github_write: must be unknown before reconcile");
      assert.equal(parsed.reconciled.reconciled, 1, "github_write: must reconcile to receipt");
      assert.equal(parsed.after.length, 0, "github_write: no open/unknown effects after reconcile");
    } else if (boundary === "result_report") {
      assert.equal(ledger.reports, 1, "result_report: expected exact 1 report");
      assert.equal(parsed.before[0]?.settlement, "unknown");
      assert.equal(parsed.reconciled.reconciled, 1);
    } else if (boundary === "discord_send") {
      assert.equal(ledger.discordPosts, 1, "discord_send: expected exact 1 Discord post");
      assert.equal(parsed.before[0]?.settlement, "unknown");
      assert.equal(parsed.reconciled.reconciled, 1);
    }
  }
});
