import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventStore } from "./event_store.ts";
import { DurableStore } from "./durable_store.ts";
import { parseLocalHerdrInventory } from "./herdr_inventory.ts";
import {
  createLocalCollaborator,
  LOCAL_COLLABORATION_BOUNDARY,
  type LocalCollaborationTarget,
} from "./local_collaborator.ts";

function setupTempStore(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "local-collab-test-"));
  const eventStore = new EventStore(join(dir, "durable.sqlite"), "test-consumer");
  const store = new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2 });
  t.after(() => {
    eventStore.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

function localInventory(terminals: { address: string; state: "live" | "finished"; cwd?: string; name?: string }[]) {
  return parseLocalHerdrInventory(JSON.stringify({ terminals }));
}

const REGISTERED_TARGET: LocalCollaborationTarget = {
  targetId: "local-dev",
  repository: "owner/repo",
  localPath: "/tmp/local-dev-repo",
  sessionKind: "pi",
  terminalName: "local-dev-session",
};

test("fail-closed: unregistered target and unknown repository are rejected with zero side effects", async (t) => {
  const { store } = setupTempStore(t);
  let externalCalls = 0;
  const collaborator = createLocalCollaborator({
    store,
    registeredTargets: [REGISTERED_TARGET],
    inventory: () => ({ terminals: [], complete: true, remoteCount: 0 }),
    startExternalSession: async () => {
      externalCalls += 1;
      return { address: "t10" };
    },
    notifyExternalSession: async () => {
      externalCalls += 1;
    },
    stopExternalSession: async () => {
      externalCalls += 1;
    },
  });

  const startUnregistered = await collaborator.start({
    discordScopeId: "channel:100",
    targetId: "unregistered-target",
    objective: "do work",
  });
  assert.equal(startUnregistered.ok, false);
  if (!startUnregistered.ok) assert.equal(startUnregistered.error, "unregistered_local_target");
  assert.equal(startUnregistered.inheritsDurableCheckpoint, false);
  assert.equal(startUnregistered.externalProcessBoundary, "non_durable_local_process");

  const startWrongRepo = await collaborator.start({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    repository: "other/repo",
    objective: "do work",
  });
  assert.equal(startWrongRepo.ok, false);
  if (!startWrongRepo.ok) assert.equal(startWrongRepo.error, "unknown_repository");

  const notifyUnregistered = await collaborator.notify({
    discordScopeId: "channel:100",
    targetId: "unregistered-target",
    message: "hello",
  });
  assert.equal(notifyUnregistered.ok, false);
  if (!notifyUnregistered.ok) assert.equal(notifyUnregistered.error, "unregistered_local_target");

  const stopUnregistered = await collaborator.stop({
    discordScopeId: "channel:100",
    targetId: "unregistered-target",
  });
  assert.equal(stopUnregistered.ok, false);
  if (!stopUnregistered.ok) {
    assert.equal(stopUnregistered.error, "unregistered_local_target");
    assert.equal(stopUnregistered.localHandlesReaped, false);
  }

  assert.equal(externalCalls, 0);
  const workCount = (store.events.db.prepare("SELECT COUNT(*) AS n FROM work_index").get() as { n: number }).n;
  const effectCount = (store.events.db.prepare("SELECT COUNT(*) AS n FROM effects").get() as { n: number }).n;
  assert.equal(workCount, 0);
  assert.equal(effectCount, 0);
});

test("cross-machine addresses are excluded in list via herdr_inventory and rejected in notify/stop/start", async (t) => {
  const { store } = setupTempStore(t);
  let externalCalls = 0;
  const collaborator = createLocalCollaborator({
    store,
    registeredTargets: [REGISTERED_TARGET],
    hcExec: async (args) => {
      if (args[0] === "ls") {
        return JSON.stringify({
          terminals: [
            { address: "linux-box/t17", state: "live", cwd: "/tmp/local-dev-repo", name: "local-dev-session" },
            { address: "t17", state: "live", cwd: "/tmp/local-dev-repo", name: "local-dev-session" },
          ],
        });
      }
      externalCalls += 1;
      return JSON.stringify({ address: "linux-box/t99" });
    },
  });

  const listed = await collaborator.list({ discordScopeId: "channel:100" });
  assert.equal(listed.ok, true);
  if (listed.ok) {
    assert.notEqual(listed.inventory, "unknown");
    if (listed.inventory !== "unknown") {
      assert.deepEqual(listed.inventory.terminals.map((row) => row.address), ["t17"]);
      assert.equal(listed.inventory.remoteCount, 1);
    }
    assert.deepEqual(
      {
        inheritsDurableCheckpoint: listed.inheritsDurableCheckpoint,
        externalProcessBoundary: listed.externalProcessBoundary,
      },
      LOCAL_COLLABORATION_BOUNDARY,
    );
  }

  const notifyRemote = await collaborator.notify({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    address: "linux-box/t17",
    message: "ping",
  });
  assert.equal(notifyRemote.ok, false);
  if (!notifyRemote.ok) assert.equal(notifyRemote.error, "cross_machine_address_rejected");

  const stopRemote = await collaborator.stop({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    address: "linux-box/t17",
  });
  assert.equal(stopRemote.ok, false);
  if (!stopRemote.ok) {
    assert.equal(stopRemote.error, "cross_machine_address_rejected");
    assert.equal(stopRemote.localHandlesReaped, false);
  }

  // Also reject if hcExec run returns a remote address
  const badStart = await collaborator.start({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    objective: "start bad",
  });
  assert.equal(badStart.ok, false);
  if (!badStart.ok) assert.equal(badStart.error, "cross_machine_address_rejected");
  assert.equal(externalCalls, 1);
});

test("handed_off non-reap invariant: stop returns handed_off with localHandlesReaped=false and never kills local terminal", async (t) => {
  const { store } = setupTempStore(t);
  let stopCalls = 0;
  let notifyCalls = 0;
  let startCalls = 0;

  store.registerWorkIndex({
    workId: "w-handed-off",
    repository: "owner/repo",
    target: "local-dev",
    anchorTaskId: "task-1",
    childConversationId: "local:local-dev:w-handed-off",
    discordScopeId: "channel:100",
    disposition: "handed_off",
  });

  const collaborator = createLocalCollaborator({
    store,
    registeredTargets: [REGISTERED_TARGET],
    inventory: () => localInventory([{ address: "t22", state: "live", cwd: "/tmp/local-dev-repo", name: "local-dev-session" }]),
    startExternalSession: async () => {
      startCalls += 1;
      return { address: "t22" };
    },
    notifyExternalSession: async () => {
      notifyCalls += 1;
    },
    stopExternalSession: async () => {
      stopCalls += 1;
    },
  });

  const stopped = await collaborator.stop({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    workId: "w-handed-off",
    reason: "cleanup",
  });
  assert.equal(stopped.ok, true);
  assert.equal("outcome" in stopped && stopped.outcome, "already_terminal");
  assert.equal("disposition" in stopped && stopped.disposition, "handed_off");
  assert.equal(stopped.localHandlesReaped, false);
  assert.equal(stopped.inheritsDurableCheckpoint, false);
  assert.equal(stopped.externalProcessBoundary, "non_durable_local_process");

  const notified = await collaborator.notify({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    workId: "w-handed-off",
    message: "still there?",
  });
  assert.equal(notified.ok, true);
  assert.equal("outcome" in notified && notified.outcome, "ignored_terminal");

  const started = await collaborator.start({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    workId: "w-handed-off",
    objective: "restart",
  });
  assert.equal(started.ok, true);
  assert.equal("outcome" in started && started.outcome, "ignored_terminal");

  assert.equal(stopCalls, 0);
  assert.equal(notifyCalls, 0);
  assert.equal(startCalls, 0);
});

test("crash-replay idempotency: crash after start reconciles via local Herdr inventory and never spawns a second session", async (t) => {
  const { store } = setupTempStore(t);
  let spawnCount = 0;
  let crashBeforeReceipt = true;
  let inventoryHasSession = false;

  const collaborator = createLocalCollaborator({
    store,
    registeredTargets: [REGISTERED_TARGET],
    inventory: () => localInventory(
      inventoryHasSession
        ? [{ address: "t42", state: "live", cwd: "/tmp/local-dev-repo", name: "local-dev-session" }]
        : [],
    ),
    startExternalSession: async () => {
      spawnCount += 1;
      inventoryHasSession = true;
      if (crashBeforeReceipt) {
        throw new Error("simulated_crash_after_spawn");
      }
      return { address: "t42" };
    },
  });

  // First attempt crashes after spawning the external local session
  await assert.rejects(
    () => collaborator.start({
      discordScopeId: "channel:100",
      targetId: "local-dev",
      sessionKey: "s1",
      objective: "inspect local changes",
    }),
    /simulated_crash_after_spawn/,
  );
  assert.equal(spawnCount, 1);

  // Replay: effect is unknown, reconciles via local Herdr inventory without spawning a second session
  crashBeforeReceipt = false;
  const replayed = await collaborator.start({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    sessionKey: "s1",
    objective: "inspect local changes",
  });
  assert.equal(replayed.ok, true);
  if (replayed.ok && "status" in replayed) {
    assert.equal(replayed.status, "reconciled");
    assert.equal(replayed.address, "t42");
  }
  assert.equal(replayed.inheritsDurableCheckpoint, false);
  assert.equal(replayed.externalProcessBoundary, "non_durable_local_process");
  assert.equal(spawnCount, 1);

  // Third call: already has receipt, returns already_started without spawning
  const third = await collaborator.start({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    sessionKey: "s1",
    objective: "inspect local changes",
  });
  assert.equal(third.ok, true);
  if (third.ok && "status" in third) {
    assert.equal(third.status, "already_started");
    assert.equal(third.address, "t42");
  }
  assert.equal(spawnCount, 1);
});

test("scope isolation: different discordScopeId cannot start, notify, or stop another scope's work", async (t) => {
  const { store } = setupTempStore(t);
  let notifyCalls = 0;
  let stopCalls = 0;

  const collaborator = createLocalCollaborator({
    store,
    registeredTargets: [REGISTERED_TARGET],
    inventory: () => localInventory([{ address: "t55", state: "live", cwd: "/tmp/local-dev-repo", name: "local-dev-session" }]),
    startExternalSession: async () => ({ address: "t55" }),
    notifyExternalSession: async () => {
      notifyCalls += 1;
    },
    stopExternalSession: async () => {
      stopCalls += 1;
    },
  });

  const started = await collaborator.start({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    workId: "w-scoped",
    objective: "scoped session",
  });
  assert.equal(started.ok, true);

  const crossStart = await collaborator.start({
    discordScopeId: "channel:200",
    targetId: "local-dev",
    workId: "w-scoped",
    objective: "hijack",
  });
  assert.equal(crossStart.ok, false);
  if (!crossStart.ok) assert.equal(crossStart.error, "scope_isolation_violation");

  const crossNotify = await collaborator.notify({
    discordScopeId: "channel:200",
    targetId: "local-dev",
    workId: "w-scoped",
    message: "hijack",
  });
  assert.equal(crossNotify.ok, false);
  if (!crossNotify.ok) assert.equal(crossNotify.error, "scope_isolation_violation");

  const crossStop = await collaborator.stop({
    discordScopeId: "channel:200",
    targetId: "local-dev",
    workId: "w-scoped",
  });
  assert.equal(crossStop.ok, false);
  if (!crossStop.ok) {
    assert.equal(crossStop.error, "scope_isolation_violation");
    assert.equal(crossStop.localHandlesReaped, false);
  }

  assert.equal(notifyCalls, 0);
  assert.equal(stopCalls, 0);
});

test("full start -> notify -> stop lifecycle via hcExec", async (t) => {
  const { store } = setupTempStore(t);
  const commands: string[][] = [];
  let live = false;

  const collaborator = createLocalCollaborator({
    store,
    registeredTargets: [REGISTERED_TARGET],
    hcExec: async (args) => {
      commands.push(args);
      if (args[0] === "ls") {
        return JSON.stringify({
          terminals: live
            ? [{ address: "t77", state: "live", cwd: "/tmp/local-dev-repo", name: "local-dev-session" }]
            : [],
        });
      }
      if (args[0] === "run") {
        live = true;
        return JSON.stringify({ address: "t77", terminalName: "local-dev-session" });
      }
      if (args[0] === "send" || args[0] === "stop") {
        if (args[0] === "stop") live = false;
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected hc command: ${args.join(" ")}`);
    },
  });

  const started = await collaborator.start({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    objective: "run checks",
  });
  assert.equal(started.ok, true);
  if (started.ok && "address" in started) assert.equal(started.address, "t77");

  const notified = await collaborator.notify({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    message: "check status",
  });
  assert.equal(notified.ok, true);
  if (notified.ok && "address" in notified) assert.equal(notified.address, "t77");

  const stopped = await collaborator.stop({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    reason: "done",
  });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.localHandlesReaped, true);
  assert.deepEqual(commands, [
    ["run", "--cwd", "/tmp/local-dev-repo", "--name", "local-dev-session"],
    ["ls", "--all", "--json"],
    ["send", "t77", "check status"],
    ["ls", "--all", "--json"],
    ["stop", "t77"],
  ]);
});

test("blocker 1 regression: cross-scope list/notify/stop hides and blocks other-scope targets and terminals even without workId", async (t) => {
  const { store } = setupTempStore(t);
  let externalCalls = 0;

  store.registerWorkIndex({
    workId: "w-private-local",
    repository: "owner/private",
    target: "private-local",
    anchorTaskId: "private-task",
    childConversationId: "local:private-local:w-private-local",
    discordScopeId: "thread:private",
  });

  const collaborator = createLocalCollaborator({
    store,
    registeredTargets: [
      {
        targetId: "private-local",
        repository: "owner/private",
        localPath: "/tmp/w4a-private-repo",
        terminalName: "private-terminal",
      },
      REGISTERED_TARGET,
    ],
    inventory: () => localInventory([
      { address: "t1", state: "live", cwd: "/tmp/w4a-private-repo", name: "private-terminal" },
      { address: "t2", state: "live", cwd: "/tmp/local-dev-repo", name: "local-dev-session" },
    ]),
    notifyExternalSession: async () => { externalCalls += 1; },
    stopExternalSession: async () => { externalCalls += 1; },
  });

  const listed = await collaborator.list({ discordScopeId: "channel:public" });
  assert.equal(listed.ok, true);
  if (listed.ok) {
    assert.deepEqual(listed.registeredTargets.map((item) => item.targetId), ["local-dev"]);
    assert.notEqual(listed.inventory, "unknown");
    if (listed.inventory !== "unknown") {
      assert.deepEqual(listed.inventory.terminals.map((term) => term.address), ["t2"]);
    }
  }

  const notifyRes = await collaborator.notify({
    discordScopeId: "channel:public",
    targetId: "private-local",
    message: "cross-scope",
  });
  assert.equal(notifyRes.ok, false);
  if (!notifyRes.ok) assert.equal(notifyRes.error, "scope_isolation_violation");

  const stopRes = await collaborator.stop({
    discordScopeId: "channel:public",
    targetId: "private-local",
    reason: "cross-scope",
  });
  assert.equal(stopRes.ok, false);
  if (!stopRes.ok) {
    assert.equal(stopRes.error, "scope_isolation_violation");
    assert.equal(stopRes.localHandlesReaped, false);
  }
  assert.equal(externalCalls, 0);
});

test("blocker 2 regression: explicit address must match registered target localPath, terminalName, and bound work receipt", async (t) => {
  const { store } = setupTempStore(t);
  let externalCalls = 0;

  const collaborator = createLocalCollaborator({
    store,
    registeredTargets: [REGISTERED_TARGET],
    inventory: () => localInventory([
      { address: "t90", state: "live", cwd: "/tmp/unregistered-victim", name: "local-dev-session" },
      { address: "t91", state: "live", cwd: "/tmp/local-dev-repo", name: "wrong-name" },
      { address: "t92", state: "live", cwd: "/tmp/local-dev-repo", name: "local-dev-session" },
      { address: "t93", state: "live", cwd: "/tmp/local-dev-repo", name: "local-dev-session" },
    ]),
    startExternalSession: async () => ({ address: "t92" }),
    notifyExternalSession: async () => { externalCalls += 1; },
    stopExternalSession: async () => { externalCalls += 1; },
  });

  // Wrong cwd
  const wrongCwdNotify = await collaborator.notify({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    address: "t90",
    message: "hijack",
  });
  assert.equal(wrongCwdNotify.ok, false);
  if (!wrongCwdNotify.ok) assert.equal(wrongCwdNotify.error, "address_target_mismatch");

  // Wrong terminalName
  const wrongNameStop = await collaborator.stop({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    address: "t91",
  });
  assert.equal(wrongNameStop.ok, false);
  if (!wrongNameStop.ok) assert.equal(wrongNameStop.error, "address_target_mismatch");

  // Mismatched explicit address vs bound receipt
  const started = await collaborator.start({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    workId: "w-bound-addr",
    objective: "bind t92",
  });
  assert.equal(started.ok, true);

  const overrideNotify = await collaborator.notify({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    workId: "w-bound-addr",
    address: "t93",
    message: "override",
  });
  assert.equal(overrideNotify.ok, false);
  if (!overrideNotify.ok) assert.equal(overrideNotify.error, "address_target_mismatch");
  assert.equal(externalCalls, 0);
});

test("blocker 3 regression: crash-replay reconciliation rejects same-name terminal in wrong cwd", async (t) => {
  const { store } = setupTempStore(t);
  let spawns = 0;
  let replay = false;

  const collaborator = createLocalCollaborator({
    store,
    registeredTargets: [REGISTERED_TARGET],
    inventory: () => localInventory(
      replay
        ? [{ address: "t81", state: "live", cwd: "/tmp/unrelated-repo", name: "local-dev-session" }]
        : [],
    ),
    startExternalSession: async () => {
      spawns += 1;
      throw new Error("crash_before_receipt");
    },
  });

  await assert.rejects(
    () => collaborator.start({
      discordScopeId: "channel:100",
      targetId: "local-dev",
      workId: "w-reconcile-cwd",
      sessionKey: "s1",
      objective: "test",
    }),
    /crash_before_receipt/,
  );

  replay = true;
  const replayed = await collaborator.start({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    workId: "w-reconcile-cwd",
    sessionKey: "s1",
    objective: "test",
  });
  assert.equal(replayed.ok, false);
  if (!replayed.ok) assert.equal(replayed.error, "reconcile_pending");
  assert.equal(spawns, 1);
  assert.equal(store.listWorkEffects("w-reconcile-cwd")[0]?.settlement, "unknown");
});

test("blocker 4 regression: external non-Durable session cannot attach to existing Durable work", async (t) => {
  const { store } = setupTempStore(t);
  let spawns = 0;

  store.registerWorkIndex({
    workId: "w-existing-durable",
    repository: "owner/repo",
    target: "issue#9",
    anchorTaskId: "durable-task",
    childConversationId: "12345",
    discordScopeId: "channel:100",
  });

  const collaborator = createLocalCollaborator({
    store,
    registeredTargets: [REGISTERED_TARGET],
    inventory: () => localInventory([]),
    startExternalSession: async () => {
      spawns += 1;
      return { address: "t99" };
    },
  });

  const res = await collaborator.start({
    discordScopeId: "channel:100",
    targetId: "local-dev",
    workId: "w-existing-durable",
    objective: "attach",
  });
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.error, "durable_work_boundary_violation");
  assert.equal(spawns, 0);
  assert.equal(store.listWorkEffects("w-existing-durable").length, 0);
});

test("edge case 1 regression: mixed public+private works on same target cannot implicitly notify/stop private receipt", async (t) => {
  const { store } = setupTempStore(t);
  const calls: string[] = [];

  for (const [workId, scope] of [["w-private", "thread:private"], ["w-public", "channel:public"]] as const) {
    store.registerWorkIndex({
      workId,
      repository: "owner/repo",
      target: "local-dev",
      anchorTaskId: workId,
      childConversationId: `local:local-dev:${workId}`,
      discordScopeId: scope,
    });
  }
  store.beginWorkEffect({
    effectId: "e-private-start",
    workId: "w-private",
    intent: "local_collaborate_start",
    canonicalPayloadSummary: "private",
  });
  store.markWorkEffectUnknown("e-private-start");
  store.recordWorkEffectReceipt("e-private-start", "tprivate1");

  const collaborator = createLocalCollaborator({
    store,
    registeredTargets: [REGISTERED_TARGET],
    inventory: () => localInventory([
      { address: "tprivate1", state: "live", cwd: "/tmp/local-dev-repo", name: "local-dev-session" },
    ]),
    notifyExternalSession: async ({ address }) => { calls.push(`notify:${address}`); },
    stopExternalSession: async ({ address }) => { calls.push(`stop:${address}`); },
  });

  const listed = await collaborator.list({ discordScopeId: "channel:public" });
  assert.equal(listed.ok, true);
  if (listed.ok && listed.inventory !== "unknown") {
    assert.deepEqual(listed.inventory.terminals, []);
  }

  const notified = await collaborator.notify({
    discordScopeId: "channel:public",
    targetId: "local-dev",
    message: "cross-scope",
  });
  assert.equal(notified.ok, false);
  if (!notified.ok) assert.equal(notified.error, "scope_isolation_violation");

  const stopped = await collaborator.stop({
    discordScopeId: "channel:public",
    targetId: "local-dev",
  });
  assert.equal(stopped.ok, false);
  if (!stopped.ok) {
    assert.equal(stopped.error, "scope_isolation_violation");
    assert.equal(stopped.localHandlesReaped, false);
  }
  assert.deepEqual(calls, []);
});

test("edge case 2 regression: symlink inside registered localPath escaping outside cannot be matched/notified/stopped", async (t) => {
  const { dir, store } = setupTempStore(t);
  const targetPath = join(dir, "registered");
  const outsidePath = join(dir, "outside");
  const escapePath = join(targetPath, "escape");
  mkdirSync(targetPath);
  mkdirSync(outsidePath);
  symlinkSync(outsidePath, escapePath, "dir");

  const calls: string[] = [];
  const collaborator = createLocalCollaborator({
    store,
    registeredTargets: [{
      targetId: "registered-symlink",
      repository: "owner/repo",
      localPath: targetPath,
    }],
    inventory: () => localInventory([
      { address: "tescape1", state: "live", cwd: escapePath },
      { address: "ttrav1", state: "live", cwd: `${targetPath}/../outside` },
    ]),
    notifyExternalSession: async ({ address }) => { calls.push(`notify:${address}`); },
    stopExternalSession: async ({ address }) => { calls.push(`stop:${address}`); },
  });

  const notified = await collaborator.notify({
    discordScopeId: "channel:100",
    targetId: "registered-symlink",
    address: "tescape1",
    message: "escape",
  });
  assert.equal(notified.ok, false);
  if (!notified.ok) assert.equal(notified.error, "address_target_mismatch");

  const stopped = await collaborator.stop({
    discordScopeId: "channel:100",
    targetId: "registered-symlink",
    address: "tescape1",
  });
  assert.equal(stopped.ok, false);
  if (!stopped.ok) {
    assert.equal(stopped.error, "address_target_mismatch");
    assert.equal(stopped.localHandlesReaped, false);
  }

  const traversalNotify = await collaborator.notify({
    discordScopeId: "channel:100",
    targetId: "registered-symlink",
    address: "ttrav1",
    message: "traversal",
  });
  assert.equal(traversalNotify.ok, false);
  if (!traversalNotify.ok) assert.equal(traversalNotify.error, "address_target_mismatch");

  assert.deepEqual(calls, []);
});
