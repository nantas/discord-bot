import { DatabaseSync } from "node:sqlite";
import type { EventPointer } from "./pointer.ts";

export type StorageLimits = {
  maxEvents: number;
  maxReceipts: number;
  eventRetentionMs: number;
  receiptRetentionMs: number;
};

type State = {
  consumerId: string;
  sequence: number;
  pruned: number;
  acknowledged: number;
  delivered: number;
  receipts: number;
};

export type SequencedPointer = EventPointer & { sequence: number };
type PullResult =
  | { kind: "expired"; minAfter: number }
  | { kind: "ahead"; maxAfter: number }
  | { kind: "ok"; events: SequencedPointer[] };

export class RelayStore {
  private readonly db: DatabaseSync;
  private readonly limits: StorageLimits;

  constructor(path: string, consumerId: string, limits: StorageLimits) {
    this.limits = limits;
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS relay_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          consumerId TEXT NOT NULL,
          sequence INTEGER NOT NULL DEFAULT 0,
          pruned INTEGER NOT NULL DEFAULT 0,
          acknowledged INTEGER NOT NULL DEFAULT 0,
          delivered INTEGER NOT NULL DEFAULT 0,
          receipts INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS events (
          sequence INTEGER PRIMARY KEY,
          pointer TEXT NOT NULL,
          acknowledged_at INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS delivery_receipts (
          delivery_id TEXT PRIMARY KEY,
          sequence INTEGER NOT NULL UNIQUE,
          pruned_at INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS delivery_receipts_expiry ON delivery_receipts (pruned_at)
          WHERE pruned_at IS NOT NULL;
      `);
      this.db.prepare("INSERT OR IGNORE INTO relay_state (singleton, consumerId) VALUES (1, ?)").run(consumerId);
      if (this.state().consumerId !== consumerId) throw new Error("consumer_identity_mismatch");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private state(): State {
    return this.db.prepare("SELECT * FROM relay_state WHERE singleton = 1").get() as State;
  }

  private transaction<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  ingest(pointer: EventPointer, now: number, beforeCommit?: () => void): { sequence: number; duplicate: boolean } | undefined {
    return this.transaction(() => {
      const state = this.prune(now);
      const receipt = this.db.prepare("SELECT sequence FROM delivery_receipts WHERE delivery_id = ?").get(pointer.deliveryId);
      if (receipt) return { sequence: receipt.sequence as number, duplicate: true };
      if (state.sequence - state.pruned >= this.limits.maxEvents || state.receipts >= this.limits.maxReceipts) return;
      const sequence = state.sequence + 1;
      if (!Number.isSafeInteger(sequence)) throw new Error("sequence_exhausted");
      this.db.prepare("INSERT INTO events (sequence, pointer) VALUES (?, ?)").run(sequence, JSON.stringify(pointer));
      this.db.prepare("INSERT INTO delivery_receipts (delivery_id, sequence) VALUES (?, ?)").run(pointer.deliveryId, sequence);
      this.db.prepare("UPDATE relay_state SET sequence = ?, receipts = receipts + 1 WHERE singleton = 1").run(sequence);
      beforeCommit?.();
      return { sequence, duplicate: false };
    });
  }

  pull(after: number, limit: number): PullResult {
    const { pruned, delivered } = this.state();
    if (after < pruned) return { kind: "expired", minAfter: pruned };
    if (after > delivered) return { kind: "ahead", maxAfter: delivered };
    const rows = this.db.prepare("SELECT sequence, pointer FROM events WHERE sequence > ? ORDER BY sequence LIMIT ?")
      .all(after, limit) as { sequence: number; pointer: string }[];
    const events = rows.map(({ sequence, pointer }) => ({ ...JSON.parse(pointer) as EventPointer, sequence }));
    const last = events.at(-1);
    if (last && last.sequence > delivered) {
      this.db.prepare("UPDATE relay_state SET delivered = max(delivered, ?) WHERE singleton = 1").run(last.sequence);
    }
    return { kind: "ok", events };
  }

  ack(sequence: number, now: number): { acknowledged: number } | { maxSequence: number } {
    return this.transaction(() => {
      const { acknowledged, delivered } = this.state();
      if (sequence > delivered) return { maxSequence: delivered };
      if (sequence <= acknowledged) return { acknowledged };
      this.db.prepare("UPDATE events SET acknowledged_at = ? WHERE sequence > ? AND sequence <= ?")
        .run(now, acknowledged, sequence);
      this.db.prepare("UPDATE relay_state SET acknowledged = ? WHERE singleton = 1").run(sequence);
      return { acknowledged: sequence };
    });
  }

  maintain(now: number): void {
    this.transaction(() => this.prune(now));
  }

  private prune(now: number): State {
    const state = this.state();
    if (state.pruned < state.acknowledged) {
      const firstProtected = this.db.prepare(`
        SELECT sequence FROM events WHERE sequence <= ? AND acknowledged_at > ? ORDER BY sequence LIMIT 1
      `).get(state.acknowledged, now - this.limits.eventRetentionMs);
      const pruned = firstProtected ? (firstProtected.sequence as number) - 1 : state.acknowledged;
      if (pruned > state.pruned) {
        this.db.prepare("DELETE FROM events WHERE sequence <= ?").run(pruned);
        this.db.prepare("UPDATE delivery_receipts SET pruned_at = ? WHERE sequence > ? AND sequence <= ?")
          .run(now, state.pruned, pruned);
        state.pruned = pruned;
        this.db.prepare("UPDATE relay_state SET pruned = ? WHERE singleton = 1").run(pruned);
      }
    }
    const { changes } = this.db.prepare("DELETE FROM delivery_receipts WHERE pruned_at <= ?")
      .run(now - this.limits.receiptRetentionMs);
    if (changes) {
      state.receipts -= Number(changes);
      this.db.prepare("UPDATE relay_state SET receipts = ? WHERE singleton = 1").run(state.receipts);
    }
    return state;
  }

  capacity(): { events: number; unacknowledged: number; receipts: number; status: "ok" | "warning" | "full" } {
    const { sequence, acknowledged, pruned, receipts } = this.state();
    const events = sequence - pruned;
    const usage = Math.max(events / this.limits.maxEvents, receipts / this.limits.maxReceipts);
    return { events, unacknowledged: sequence - acknowledged, receipts, status: usage >= 1 ? "full" : usage >= 0.8 ? "warning" : "ok" };
  }
}
