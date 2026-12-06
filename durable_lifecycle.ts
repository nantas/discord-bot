export const lifecycleDefaults = {
  unclosedTurnGraceSeconds: 60,
  blockedGraceSeconds: 30,
  errorGraceSeconds: 15,
  progressTimeoutSeconds: 3600,
  queueAgingSeconds: 900,
};

export type LifecyclePolicy = Partial<typeof lifecycleDefaults>;
export type HcTurnStatus = "working" | "done" | "idle" | "blocked" | "error" | "unknown";
export type RunnerObservation =
  | { state: "live"; hcStatus: HcTurnStatus; turn?: string | number; activeChildren: number;
      activeChildIds?: readonly string[]; recentFinishedChildren: readonly string[]; inventoryComplete?: boolean; name?: string; createdMs?: number }
  | { state: "finished"; exitCode?: number; reason?: string }
  | { state: "missing"; inventoryComplete: boolean }
  | { state: "mismatch" | "unavailable" };

export type StallReason = "runner_unclosed_turn" | "runner_blocked" | "runner_error";
export type LifecycleState = { lastProgressAt: number; stalledSince: number | null; stallReason: StallReason | null };
type LifecycleDecision =
  | { action: "healthy" | "defer" }
  | { action: "stall"; reason: StallReason; since: number }
  | { action: "halt"; reason: Exclude<StallReason, "runner_error"> | "runner_progress_timeout"; closeTerminal: true; captureTail?: true }
  | { action: "recover-exit"; exitCode?: number; closeTerminal: boolean };

export function evaluateRunnerLifecycle(tx: LifecycleState, obs: RunnerObservation, nowMs: number,
  policy: LifecyclePolicy = {}): LifecycleDecision {
  const rules = { ...lifecycleDefaults, ...policy };
  if (obs.state === "finished") return { action: "recover-exit", exitCode: obs.exitCode, closeTerminal: false };
  if (obs.state === "missing" && obs.inventoryComplete) return { action: "recover-exit", closeTerminal: false };
  const timedOut = nowMs - tx.lastProgressAt >= rules.progressTimeoutSeconds * 1000;
  const timeout = { action: "halt", reason: "runner_progress_timeout", closeTerminal: true } as const;
  if (obs.state !== "live") return timedOut && obs.state !== "mismatch" ? timeout : { action: "defer" };

  const { hcStatus, activeChildren } = obs;
  const unclosed = (hcStatus === "done" || hcStatus === "idle") && activeChildren === 0;
  const reason = unclosed ? "runner_unclosed_turn" : hcStatus === "blocked" ? "runner_blocked" : hcStatus === "error" ? "runner_error" : null;
  if (reason) {
    const elapsed = tx.stallReason === reason ? nowMs - (tx.stalledSince ?? nowMs) : 0;
    const grace = unclosed ? rules.unclosedTurnGraceSeconds : hcStatus === "blocked" ? rules.blockedGraceSeconds : rules.errorGraceSeconds;
    if (elapsed >= grace * 1000) {
      if (reason === "runner_error") return { action: "recover-exit", closeTerminal: true };
      return { action: "halt", reason, closeTerminal: true, ...(unclosed && { captureTail: true }) };
    }
    if (!timedOut) {
      return { action: "stall", reason, since: tx.stallReason === reason ? tx.stalledSince ?? nowMs : nowMs };
    }
  }
  if (timedOut) return timeout;
  return { action: hcStatus === "unknown" ? "defer" : "healthy" };
}

export type QueueBlockReason = "slots_full" | "consult_slot_cap" | "retry_backoff" | "unresolved_effects" |
  "lease_held" | "workflow_unavailable" | "runner_cleanup_pending";
export type QueueCandidate = {
  id: string; readyAt: number; order?: number; consult: boolean; priority: "resuming" | "discord_request" | "queued";
  blocked?: Exclude<QueueBlockReason, "slots_full" | "consult_slot_cap">;
};

export function planAdmitQueue(candidates: readonly QueueCandidate[], capacity: { limit: number; used: number; consultUsed: number },
  nowMs: number, policy: LifecyclePolicy = {}) {
  const agingMs = (policy.queueAgingSeconds ?? lifecycleDefaults.queueAgingSeconds) * 1000;
  const priority = { resuming: 1, discord_request: 2, queued: 3 };
  const rank = (item: QueueCandidate) => nowMs - item.readyAt >= agingMs ? 0 : priority[item.priority];
  const sorted = [...candidates].sort((a, b) => rank(a) - rank(b) || a.readyAt - b.readyAt || (a.order ?? 0) - (b.order ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let { used, consultUsed } = capacity;
  const consultLimit = Math.max(1, capacity.limit - 1);
  return sorted.map((item, index) => {
    const queueBlockReason: QueueBlockReason | null = item.blocked ?? (used >= capacity.limit ? "slots_full" :
      item.consult && consultUsed >= consultLimit ? "consult_slot_cap" : null);
    if (!queueBlockReason) {
      used++;
      if (item.consult) consultUsed++;
    }
    return { id: item.id, queuePosition: index + 1, queueBlockReason };
  });
}
