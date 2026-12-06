import test from "node:test";
import assert from "node:assert/strict";
import { evaluateRunnerLifecycle, planAdmitQueue, type HcTurnStatus, type LifecycleState, type QueueCandidate, type RunnerObservation } from "./durable_lifecycle.ts";

const start: LifecycleState = { lastProgressAt: 0, stalledSince: null, stallReason: null };
const live = (hcStatus: HcTurnStatus, activeChildren = 0): RunnerObservation => ({
  state: "live", hcStatus, activeChildren, recentFinishedChildren: [],
});

test("live runner states obey their grace windows without requesting a message", () => {
  for (const [status, reason, grace] of [
    ["done", "runner_unclosed_turn", 60_000], ["idle", "runner_unclosed_turn", 60_000],
    ["blocked", "runner_blocked", 30_000], ["error", "runner_error", 15_000],
  ] as const) {
    const observation = live(status);
    assert.deepEqual(evaluateRunnerLifecycle(start, observation, 10), { action: "stall", reason, since: 10 });
    const stalled = { ...start, stalledSince: 10, stallReason: reason };
    assert.deepEqual(evaluateRunnerLifecycle(stalled, observation, 10 + grace - 1), { action: "stall", reason, since: 10 });
    assert.deepEqual(evaluateRunnerLifecycle(stalled, observation, 10 + grace), reason === "runner_error"
      ? { action: "recover-exit", closeTerminal: true }
      : { action: "halt", reason, closeTerminal: true, ...(reason === "runner_unclosed_turn" && { captureTail: true }) });
  }
  const changed = { ...start, stalledSince: 1, stallReason: "runner_error" as const };
  assert.deepEqual(evaluateRunnerLifecycle(changed, live("blocked"), 30_000), { action: "stall", reason: "runner_blocked", since: 30_000 });
  assert.deepEqual(evaluateRunnerLifecycle(changed, live("error"), 1_001, { errorGraceSeconds: 1 }), { action: "recover-exit", closeTerminal: true });
});

test("working and pending children are healthy until the global progress deadline", () => {
  for (const observation of [live("working"), live("done", 1), live("idle", 2), live("unknown")]) {
    assert.deepEqual(evaluateRunnerLifecycle(start, observation, 3_599_999),
      { action: observation.state === "live" && observation.hcStatus === "unknown" ? "defer" : "healthy" });
    assert.deepEqual(evaluateRunnerLifecycle(start, observation, 3_600_000),
      { action: "halt", reason: "runner_progress_timeout", closeTerminal: true });
  }
  assert.deepEqual(evaluateRunnerLifecycle(start, { state: "mismatch" }, 3_600_000), { action: "defer" });
});

test("unavailable and incomplete inventories defer until the global progress deadline", () => {
  for (const observation of [{ state: "unavailable" }, { state: "missing", inventoryComplete: false }] as const) {
    assert.deepEqual(evaluateRunnerLifecycle(start, observation, 3_599_999), { action: "defer" });
    assert.deepEqual(evaluateRunnerLifecycle(start, observation, 3_600_000),
      { action: "halt", reason: "runner_progress_timeout", closeTerminal: true });
  }
});

test("confirmed disappearance and an uncoded exit use the same recovery path as numeric exits", () => {
  assert.deepEqual(evaluateRunnerLifecycle(start, { state: "missing", inventoryComplete: true }, 100),
    { action: "recover-exit", closeTerminal: false });
  for (const exitCode of [undefined, 0, 1, 66]) {
    assert.deepEqual(evaluateRunnerLifecycle(start, { state: "finished", exitCode }, 100),
      { action: "recover-exit", exitCode, closeTerminal: false });
  }
});

const candidate = (id: string, readyAt: number, priority: QueueCandidate["priority"], extra: Partial<QueueCandidate> = {}): QueueCandidate =>
  ({ id, readyAt, priority, consult: false, ...extra });

test("admission ranks resumed work, direct requests and regular work with deterministic FIFO", () => {
  const candidates = [candidate("second", 20, "resuming"), candidate("old", 1, "queued"),
    candidate("discord", 9, "discord_request"), candidate("first", 10, "resuming"), candidate("a", 10, "resuming", { order: 4 })];
  const capacity = { limit: 2, used: 0, consultUsed: 0 };
  const result = planAdmitQueue(candidates, capacity, 30);
  assert.deepEqual(result, [
    { id: "first", queuePosition: 1, queueBlockReason: null }, { id: "a", queuePosition: 2, queueBlockReason: null },
    { id: "second", queuePosition: 3, queueBlockReason: "slots_full" },
    { id: "discord", queuePosition: 4, queueBlockReason: "slots_full" }, { id: "old", queuePosition: 5, queueBlockReason: "slots_full" },
  ]);
  assert.deepEqual(planAdmitQueue([...candidates].reverse(), capacity, 30), result);
  assert.equal(planAdmitQueue(candidates, capacity, 900_001)[0].id, "old");
});

test("blocked candidates and the CONSULT cap leave capacity for eligible work", () => {
  const candidates = [candidate("retry", 1, "resuming", { blocked: "retry_backoff" }),
    candidate("effect", 2, "resuming", { blocked: "unresolved_effects" }),
    candidate("consult", 3, "discord_request", { consult: true }), candidate("exec", 4, "queued")];
  assert.deepEqual(planAdmitQueue(candidates, { limit: 2, used: 1, consultUsed: 1 }, 5).map(r => r.queueBlockReason),
    ["retry_backoff", "unresolved_effects", "consult_slot_cap", null]);
  assert.equal(planAdmitQueue([candidates[2]], { limit: 1, used: 0, consultUsed: 0 }, 5)[0].queueBlockReason, null);
});
