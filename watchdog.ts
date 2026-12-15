import { setTimeout as delay } from "node:timers/promises";
import type { ControlPolicy } from "./policy_provider.ts";
import type { FrictionKind } from "./control_store.ts";
import { listLocalHerdrInventory, herdrTerminalName, type LocalInventoryResult } from "./herdr_inventory.ts";
import { redactOutbound } from "./text_redact.ts";

export type AnomalyKind = "discord_not_ready" | "relay_stalled" | "work_timeout" | "herdr_inventory_unavailable" | "herdr_dead" | "unknown_effect" | "repeated_errors";

export interface Anomaly {
  kind: AnomalyKind;
  /** Stable identity used to rate-limit repeats of the same observation. */
  key: string;
  friction: FrictionKind;
  summary: string;
  details?: Record<string, unknown>;
}

export interface WatchedWork { workId: string; repo: string; status: string; updatedAt: string; herdrAddress?: string | null; piSessionId?: string | null }
export interface WatchedEffect { effectId: string; workId: string; kind: string }

export interface WatchdogDeps {
  now?: () => number;
  relayCursor: () => { consumerId: string; receivedAt: string; persisted?: number; acknowledged?: number } | undefined;
  /** Epoch ms of the last successful Relay poll/ACK (or Relay loop start); a finite value enables contact-stall detection. */
  relayLastContactAt?: () => number | undefined;
  discordReady: () => boolean;
  hcExec: (args: readonly string[]) => Promise<string>;
  /** A source must report this many consecutive errors before it is flagged. */
  errorThreshold?: number;
  intervalMs?: number;
  /** The same anomaly is recorded and alerted at most this often. */
  repeatMs?: number;
  discordStartupGraceMs?: number;
  relayStallMs?: number;
  workStallMs?: number;
  /** Optional 20-minute idle reaping and 7-day hibernated archival hooks; failures never abort observation. */
  leaseMaintenance?: {
    reapIdleLeases(): Promise<unknown>;
    archiveStaleHibernatedLeases(): Promise<unknown>;
  };
}

const defaults = { errorThreshold: 3, intervalMs: 60_000, repeatMs: 6 * 3_600_000, relayStallMs: 15 * 60_000, workStallMs: 60 * 60_000 };

/** State the watchdog reads. Everything here is read-only; findings go back through `record`. */
export interface WatchedState {
  listActiveWorks(): WatchedWork[];
  /** When present, the watchdog reads the full unsettled set (including idle_warm and hibernated leases). */
  listUnsettledWorks?(): WatchedWork[];
  listUnknownEffects(): WatchedEffect[];
  listOpenGates?(): { workId: string }[];
  recordFriction(input: { kind: FrictionKind; workId?: string | null; repo?: string | null; summary: string; details?: unknown }): unknown;
}

/**
 * Independent read-only observer of the control plane. It never shares the conversation's model
 * session and never mutates works: it only records deduplicated frictions and, when an ops channel
 * is configured, raises a redacted alert.
 */
export class Watchdog {
  private readonly deps: WatchdogDeps;
  private readonly now: () => number;
  private readonly errorThreshold: number;
  private readonly intervalMs: number;
  private readonly repeatMs: number;
  private readonly discordStartupGraceMs: number;
  /** The grace clock begins when the Watchdog starts running, not when it is constructed. */
  private discordGraceStartedAt: number | undefined;
  private discordSeenReady = false;
  private readonly relayStallMs: number;
  private readonly workStallMs: number;
  private readonly seen = new Map<string, number>();
  private readonly errors = new Map<string, number>();
  private running: Promise<void> | undefined;

  constructor(deps: WatchdogDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.discordStartupGraceMs = deps.discordStartupGraceMs ?? 60_000;
    ({ errorThreshold: this.errorThreshold = defaults.errorThreshold, intervalMs: this.intervalMs = defaults.intervalMs,
      repeatMs: this.repeatMs = defaults.repeatMs, relayStallMs: this.relayStallMs = defaults.relayStallMs,
      workStallMs: this.workStallMs = defaults.workStallMs } = deps);
  }

  /** Counts a failed operation of one source; the count resets on the next success. */
  recordError(source: string) { this.errors.set(source, (this.errors.get(source) ?? 0) + 1); }
  recordSuccess(source: string) { this.errors.delete(source); }

  /** Ends the startup grace immediately, so a ready-then-disconnected client is never suppressed. */
  markDiscordReady() { this.discordSeenReady = true; }

  /** One observation pass. Returns every anomaly it found, including ones `report` later suppresses as repeats. */
  async checkOnce(works: readonly WatchedWork[], effects: readonly WatchedEffect[], openGates = new Set<string>()): Promise<Anomaly[]> {
    const now = this.now();
    this.discordGraceStartedAt ??= now;
    const anomalies: Anomaly[] = [];
    if (this.deps.discordReady()) {
      this.discordSeenReady = true;
    } else if (this.discordSeenReady || now - this.discordGraceStartedAt >= this.discordStartupGraceMs) {
      anomalies.push({ kind: "discord_not_ready", key: "discord_not_ready", friction: "watchdog_alert", summary: "Discord 客户端未就绪" });
    }
    const cursor = this.deps.relayCursor();
    const receivedAt = cursor ? Date.parse(cursor.receivedAt) : NaN;
    const unackedBacklog = !!cursor && Number.isFinite(receivedAt) && Number.isFinite(cursor.persisted) && Number.isFinite(cursor.acknowledged)
      && cursor.persisted! > cursor.acknowledged! && now - receivedAt > this.relayStallMs;
    const lastContact = this.deps.relayLastContactAt?.();
    const contactStalled = Number.isFinite(lastContact) && now - lastContact! > this.relayStallMs;
    // An idle repository legitimately leaves an old cursor with nothing to acknowledge; only a genuine
    // unacknowledged backlog or a lack of successful Relay contact is a stall.
    if (unackedBacklog || contactStalled) {
      const [summary, details] = unackedBacklog
        ? ["Relay 游标长时间未确认", { consumerId: cursor!.consumerId, persisted: cursor!.persisted, acknowledged: cursor!.acknowledged, lastReceivedAt: cursor!.receivedAt }]
        : ["Relay 长时间无成功通信", { ...(cursor ? { consumerId: cursor.consumerId } : {}), lastContactAt: new Date(lastContact!).toISOString() }];
      anomalies.push({ kind: "relay_stalled", key: "relay_stalled", friction: "relay_stalled", summary,
        details: unackedBacklog && contactStalled
          ? { ...details, lastContactAt: new Date(lastContact!).toISOString() } : details });
    }
    let inventory: LocalInventoryResult = "unknown";
    // A durable session can be resumed between turns even if hc discarded the old address.
    const terminalBackedWorks = works.filter(work => work.status !== "hibernated" &&
      !(work.piSessionId && (work.status === "idle_warm" || work.status === "blocked" && openGates.has(work.workId))));
    if (terminalBackedWorks.length) {
      try { inventory = await listLocalHerdrInventory(this.deps.hcExec); } catch { inventory = "unknown"; }
      if (inventory === "unknown" || !inventory.complete) {
        anomalies.push({ kind: "herdr_inventory_unavailable", key: "herdr_inventory_unavailable", friction: "watchdog_alert",
          summary: inventory === "unknown" ? "Herdr 清单不可用，无法核对活跃工作" : "Herdr 清单不完整，无法核对活跃工作" });
      }
    }
    for (const work of terminalBackedWorks) {
      if (work.status !== "running" && work.status !== "blocked") continue; // idle_warm waits for the 20-minute reaper, not stalled
      if (work.status === "blocked" && openGates.has(work.workId)) continue;
      if (now - Date.parse(work.updatedAt) <= this.workStallMs) continue;
      anomalies.push({ kind: "work_timeout", key: `work_timeout:${work.workId}`, friction: "work_timeout",
        summary: `活跃工作 ${work.workId} 超过预期时间没有进展`, details: { workId: work.workId, repo: work.repo, status: work.status } });
    }
    if (inventory !== "unknown" && inventory.complete) {
      for (const work of terminalBackedWorks) {
        if (!work.herdrAddress) continue;
        const terminal = inventory.terminals.find(candidate => candidate.address === work.herdrAddress);
        if (terminal?.state === "live" && (terminal.name === undefined || terminal.name === herdrTerminalName(work.workId))) continue;
        const terminalState = terminal ? terminal.state === "live" ? "ownership_mismatch" : terminal.state : "absent";
        anomalies.push({ kind: "herdr_dead", key: `herdr_dead:${work.workId}`, friction: "herdr_dead",
          summary: `工作 ${work.workId} 的 Herdr 终端异常离线`,
          details: { workId: work.workId, repo: work.repo, status: work.status, herdrAddress: work.herdrAddress, terminalState } });
      }
    }
    for (const effect of effects) {
      anomalies.push({ kind: "unknown_effect", key: `unknown_effect:${effect.effectId}`, friction: "unknown_effect",
        summary: `工作 ${effect.workId} 的 ${effect.kind} 效应结果未知，需人工对账`, details: { effectId: effect.effectId } });
    }
    for (const [source, count] of this.errors) {
      if (count >= this.errorThreshold) {
        anomalies.push({ kind: "repeated_errors", key: `repeated_errors:${source}`, friction: "watchdog_alert", summary: `${source} 连续失败 ${count} 次` });
      }
    }
    return anomalies;
  }

  /** Records a friction and alerts for each anomaly that is new or past its repeat interval. */
  async reportOnce(policy: ControlPolicy, state: WatchedState, alert?: (content: string) => Promise<unknown>): Promise<Anomaly[]> {
    if (this.deps.leaseMaintenance) {
      const maintenance = this.deps.leaseMaintenance;
      let ok = true;
      try { await maintenance.reapIdleLeases(); } catch { this.recordError("租约维护"); ok = false; }
      try { await maintenance.archiveStaleHibernatedLeases(); } catch { this.recordError("租约维护"); ok = false; }
      if (ok) this.recordSuccess("租约维护");
    }
    const found = await this.checkOnce(state.listUnsettledWorks?.() ?? state.listActiveWorks(), state.listUnknownEffects(),
      new Set(state.listOpenGates?.().map(gate => gate.workId)));
    const now = this.now();
    const raised: Anomaly[] = [];
    for (const anomaly of found) {
      const last = this.seen.get(anomaly.key);
      if (last !== undefined && now - last < this.repeatMs) continue;
      this.seen.set(anomaly.key, now);
      state.recordFriction({ kind: anomaly.friction, workId: typeof anomaly.details?.workId === "string" ? anomaly.details.workId : null,
        summary: anomaly.summary, details: anomaly.details });
      raised.push(anomaly);
      if (alert) {
        await alert(redactOutbound(`**控制面巡检**：${anomaly.summary}${anomaly.details ? `\n${JSON.stringify(anomaly.details)}` : ""}`, policy.knownSecrets))
          .catch(() => undefined);
      }
    }
    // An anomaly that cleared may be raised again when it returns.
    const live = new Set(found.map(anomaly => anomaly.key));
    for (const key of this.seen.keys()) if (!live.has(key)) this.seen.delete(key);
    return raised;
  }

  /** Runs `tick` on an independent timer until `signal` aborts. A failing tick never stops the loop. */
  start(signal: AbortSignal, tick: () => Promise<unknown>): void {
    this.discordGraceStartedAt ??= this.now();
    this.running ??= (async () => {
      while (!signal.aborted) {
        try {
          await tick();
        } catch { /* The next tick observes the same state. */ }
        await delay(this.intervalMs, undefined, { signal }).catch(() => {});
      }
    })();
  }

  async stop(): Promise<void> {
    await this.running;
  }
}
