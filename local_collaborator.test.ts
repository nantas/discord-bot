import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
