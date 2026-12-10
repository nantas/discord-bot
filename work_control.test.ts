import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DurableStore } from "./durable_store.ts";
import { EventBus } from "./event_bus.ts";
import { routeEventV2 } from "./durable_v2_types.ts";
import { EventStore } from "./event_store.ts";
import { isWorkflowConfigV2, parseWorkflowConfigV2 } from "./native_config.ts";
import { loadRolePrompt, renderRoleInstructions } from "./project_prompts.ts";
import type { EventPointer } from "./relay/pointer.ts";
import {
  canonicalJson,
  createWorkLockManager,
  gatePayloadHash,
  listOpenOrUnknownEffects,
  listWorkspaceDir,
  readWorkspaceFile,
  reconcileWorkEffects,
  searchWorkspaceText,
  stopWorkControl,
  workKey,
} from "./work_control.ts";

function makeTempStore(t: test.TestContext): DurableStore {
  const dir = mkdtempSync(join(tmpdir(), "w2-work-control-"));
  const eventStore = new EventStore(join(dir, "events.sqlite3"), "test-consumer");
  t.after(() => eventStore.close());
  return new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2 });
}

test("canonicalJson and gatePayloadHash are deterministic across key orders", () => {
  const a = {
    title: "Create PR",
    prompt: "Approve PR creation",
    options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
    diff: null,
    draft: "body",
    pullRequest: null,
    sha: "abc123",
    command: null,
    blastRadius: null,
    rawExternalKind: null,
    rawRedactedPayload: null,
  };
  const b = {
    rawRedactedPayload: null,
    rawExternalKind: null,
    blastRadius: null,
    command: null,
    sha: "abc123",
    pullRequest: null,
    draft: "body",
    diff: null,
    options: [{ label: "Yes", id: "yes" }, { label: "No", id: "no" }],
    prompt: "Approve PR creation",
    title: "Create PR",
  };
  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.equal(gatePayloadHash(a), gatePayloadHash(b));
});

test("WorkLockManager serializes concurrent operations per work_key", async () => {
  const locks = createWorkLockManager();
  const order: string[] = [];
  await Promise.all([
    locks.withWorkLock("w1", async () => {
      order.push("a:start");
      await new Promise((r) => setTimeout(r, 25));
      order.push("a:end");
    }),
    locks.withWorkLock("w1", async () => {
      order.push("b:start");
      order.push("b:end");
    }),
  ]);
  assert.deepEqual(order, ["a:start", "a:end", "b:start", "b:end"]);
});

test("pure Node workspace read tools enforce root boundary and block settings*.json", (t) => {
  const root = mkdtempSync(join(tmpdir(), "w2-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "w2-outside-"));
  writeFileSync(join(outside, "secret.txt"), "top-secret");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "index.ts"), "export const hello = 'world';\n");
  writeFileSync(join(root, "settings.local.json"), '{"token":"secret"}');
  symlinkSync(join(outside, "secret.txt"), join(root, "src", "escape.txt"));

  assert.equal(readWorkspaceFile(root, "src/index.ts").content, "export const hello = 'world';\n");
  assert.deepEqual(
    listWorkspaceDir(root, ".").entries.map((e) => e.name),
    ["src"],
  );
  assert.equal(searchWorkspaceText(root, "hello").matches.length, 1);

  assert.throws(() => readWorkspaceFile(root, "../outside/secret.txt"), /workspace_escape/);
  assert.throws(() => readWorkspaceFile(root, "src/escape.txt"), /workspace_escape/);
  assert.throws(() => readWorkspaceFile(root, "settings.local.json"), /sensitive_file_blocked/);
  void t;
});

test("stopWorkControl commits handed_off before abort, is idempotent, and never reaps local handles", async () => {
  const store = makeTempStore(test as unknown as test.TestContext);
  const locks = createWorkLockManager();
  const wId = workKey("owner/repo", "issue#1", "fix bug");
  store.registerWorkIndex({
    workId: wId,
    repository: "owner/repo",
    target: "issue#1",
    anchorTaskId: "task-1",
    childConversationId: "2",
    discordScopeId: "channel:100",
  });

  const events: string[] = [];
  const first = await stopWorkControl({
    store,
    locks,
    abortConversation: async () => {
      const row = store.getWorkIndex(wId);
      events.push(`abort:disposition=${row?.disposition}`);
    },
  }, { workId: wId, disposition: "handed_off", reason: "operator took over", ctx: BACKGROUND_CONTEXT });

  assert.deepEqual(events, ["abort:disposition=handed_off"]);
  assert.equal(first.outcome, "committed_terminal");
  if (first.outcome === "committed_terminal") {
    assert.equal(first.disposition, "handed_off");
    assert.equal(first.already, false);
    assert.equal(first.localHandlesReaped, false);
    assert.equal(first.recoveryApprovalsCreated, 0);
  }

  const second = await stopWorkControl({
    store,
    locks,
    abortConversation: async () => {
      events.push("should_not_abort_again");
    },
  }, { workId: wId, disposition: "handed_off", reason: "repeat", ctx: BACKGROUND_CONTEXT });
  assert.equal(second.outcome, "already_terminal");
  if (second.outcome === "already_terminal") {
    assert.equal(second.already, true);
  }
  assert.equal(events.length, 1);

  const conflict = await stopWorkControl({
    store,
    locks,
    abortConversation: async () => {},
  }, { workId: wId, disposition: "stopped", reason: "late stop", ctx: BACKGROUND_CONTEXT });
  assert.equal(conflict.outcome, "disposition_conflict");
});

test("stopWorkControl(stopped) returns reconcile_required when an effect is already unknown", async (t) => {
  const store = makeTempStore(t);
  const locks = createWorkLockManager();
  const wId = workKey("owner/repo", "pr#5", "review");
  store.registerWorkIndex({
    workId: wId,
    repository: "owner/repo",
    target: "pr#5",
    anchorTaskId: "task-2",
    childConversationId: "3",
    discordScopeId: "channel:100",
  });
  store.beginWorkEffect({
    effectId: "eff-unknown-1",
    workId: wId,
    intent: "create_pr",
    canonicalPayloadSummary: '{"intent":"create_pr"}',
  });
  store.markWorkEffectUnknown("eff-unknown-1");

  let cleanupQueued = false;
  const result = await stopWorkControl({
    store,
    locks,
    abortConversation: async () => {},
    onQueueCleanup: () => {
      cleanupQueued = true;
    },
  }, { workId: wId, disposition: "stopped", reason: "user stopped", ctx: BACKGROUND_CONTEXT });

  assert.equal(cleanupQueued, true);
  assert.equal(result.outcome, "reconcile_required");
  if (result.outcome === "reconcile_required") {
    assert.deepEqual(result.unknownEffectIds, ["eff-unknown-1"]);
  }

  // Reconciler resolves unknown -> receipt when remote object is found, and leaves absent as unknown.
  store.beginWorkEffect({
    effectId: "eff-unknown-2",
    workId: wId,
    intent: "create_issue",
    canonicalPayloadSummary: '{"intent":"create_issue"}',
  });
  store.markWorkEffectUnknown("eff-unknown-2");

  const summary = await reconcileWorkEffects(store, async (eff) => {
    if (eff.effectId === "eff-unknown-1") return { status: "found", remoteReceipt: "https://github.com/owner/repo/pull/5" };
    return { status: "absent" };
  }, wId);
  assert.equal(summary.reconciled, 1);
  assert.equal(summary.stillUnknown, 1);
  assert.equal(store.getEffect("eff-unknown-1")?.settlement, "receipt");
  assert.equal(store.getEffect("eff-unknown-2")?.settlement, "unknown");
  assert.equal(listOpenOrUnknownEffects(store, wId).length, 1);

  // B8: handed_off with an unknown effect also returns reconcile_required (never hiding unknown)
  const wHandoff = workKey("owner/repo", "pr#6", "handoff-unknown");
  store.registerWorkIndex({
    workId: wHandoff,
    repository: "owner/repo",
    target: "pr#6",
    anchorTaskId: "task-3",
    childConversationId: "4",
    discordScopeId: "channel:100",
  });
  store.beginWorkEffect({
    effectId: "eff-handoff-unknown",
    workId: wHandoff,
    intent: "create_pr",
    canonicalPayloadSummary: '{"intent":"create_pr"}',
  });
  store.markWorkEffectUnknown("eff-handoff-unknown");
  const handoffResult = await stopWorkControl({
    store,
    locks,
    abortConversation: async () => {},
  }, { workId: wHandoff, disposition: "handed_off", reason: "operator takeover", ctx: BACKGROUND_CONTEXT });
  assert.equal(handoffResult.outcome, "reconcile_required");
  if (handoffResult.outcome === "reconcile_required") {
    assert.equal(handoffResult.disposition, "handed_off");
    assert.deepEqual(handoffResult.unknownEffectIds, ["eff-handoff-unknown"]);
    assert.equal(handoffResult.localHandlesReaped, false);
    assert.equal(handoffResult.recoveryApprovalsCreated, 0);
  }
});

test("v2 workflow config, notice/agent routing, and role prompt rendering", async (t) => {
  const v2Json = JSON.stringify({
    version: 2,
    repository: "Owner/Repo",
    repoRoot: "/tmp/repo",
    baseBranch: "main",
    discordChannel: "project",
    approval: { approverGroup: "maintainers", discord: true, github: true },
    serviceIdentity: { actorId: "bot-service[bot]", githubApp: "bot-app" },
    routing: {
      issue: { ready: "agent", draft: "notice" },
      pullRequest: { opened: "agent", closed: "notice" },
      defaultRoute: "notice",
    },
  });
  const wf = parseWorkflowConfigV2(v2Json);
  assert.equal(wf.version, 2);
  assert.equal(wf.repository, "owner/repo");
  assert.equal(isWorkflowConfigV2(v2Json), true);
  assert.equal(parseWorkflowConfigV2(v2Json).version, 2);

  const issueReadyPointer: EventPointer = {
    deliveryId: "del-1",
    receivedAt: "2026-12-08T12:00:00.000Z",
    repository: { id: 1, fullName: "Owner/Repo" },
    object: { kind: "issue", number: 42 },
    event: "issues",
    action: "labeled",
    updatedAt: "2026-12-08T12:00:00.000Z",
  };
  const readyDecision = routeEventV2(wf, issueReadyPointer, {
    kind: "issue",
    state: "open",
    labels: ["type:work-package"],
    stage: "ready",
    updatedAt: "2026-12-08T12:00:00.000Z",
  });
  assert.equal(readyDecision.route, "agent");
  assert.equal(readyDecision.target, "issue#42");
  assert.equal(readyDecision.serviceIdentity.actorId, "bot-service[bot]");

  const draftDecision = routeEventV2(wf, issueReadyPointer, {
    kind: "issue",
    state: "open",
    labels: ["type:work-package"],
    stage: "draft",
    updatedAt: "2026-12-08T12:00:00.000Z",
  });
  assert.equal(draftDecision.route, "notice");
  assert.notEqual(readyDecision.eventKey, draftDecision.eventKey, "distinct stage transitions must produce distinct eventKeys");
  const redeliveryDecision = routeEventV2(wf, { ...issueReadyPointer, deliveryId: "del-redelivery" }, {
    kind: "issue",
    state: "open",
    labels: ["type:work-package"],
    stage: "ready",
    updatedAt: "2026-12-08T12:00:00.000Z",
  });
  assert.equal(redeliveryDecision.eventKey, readyDecision.eventKey, "semantic redeliveries must dedupe to the same eventKey");

  // EventBus v2 routing: notice does not wake LLM, agent routes with serviceIdentity
  const dir = mkdtempSync(join(tmpdir(), "w2-bus-"));
  const routed: string[] = [];
  const bus = new EventBus(
    join(dir, "events.sqlite3"),
    {
      consumerId: "test",
      async pull() {
        return [
          { sequence: 1, ...issueReadyPointer },
          { sequence: 2, ...issueReadyPointer, deliveryId: "del-2", action: "unlabeled" },
        ];
      },
      async ack() {},
    },
    new Map(),
    {
      readObject: async () => {
        throw new Error("v1 readObject should not be called");
      },
      v2Workflows: new Map([[wf.repository, wf]]),
      readObjectV2: async (_ref, _w) => ({
        kind: "issue",
        state: "open",
        labels: [],
        stage: "draft",
        updatedAt: "2026-12-08T12:00:00.000Z",
      }),
      routeV2: async (intent) => {
        routed.push(`${intent.route}:${intent.serviceIdentity.actorId}`);
      },
    },
  );
  t.after(() => bus.close());
  await bus.pullOnce();
  await (bus as unknown as { process: () => Promise<void> }).process();
  assert.equal(routed.length, 2);
  assert.ok(routed.every((r) => r === "notice:bot-service[bot]"));

  // Role prompt template renders without exposing generation/version/callback token/ACK
  const roleTemplate = loadRolePrompt();
  const instructions = renderRoleInstructions(roleTemplate, "## 规范\n简短。", {
    role: "scope-coordinator",
    repositories: [{ repository: "owner/repo", capability: "write" }],
  });
  assert.match(instructions, /scope-coordinator/);
  assert.doesNotMatch(instructions, /callbackToken|DURABLE_GENERATION|protocolRevision/);
});
