import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { EventPointer } from "./relay/pointer.ts";
import { RelayCursorError, type SequencedEvent } from "./event_relay.ts";
import { issueFingerprint, stableKey, type EventIdentity, type IssueState, type ObjectRef, type ObjectState, type PullRequestState } from "./durable_v2_types.ts";
import type { GitHubCooldownState, GitHubCooldownStore } from "./native_github.ts";
import { DurableError } from "./durable_store.ts";

export type EventFilter = { event: string; actions: string[] };
export type PullRequestBroadcast = { position: number; pointer: EventPointer; event: EventIdentity; state: PullRequestState };

type Cursor = { consumerId: string; persisted: number; acknowledged: number };
export type MatchOutcome = "unsubscribed" | "untrusted" | "stale" | "duplicate" | "ignored";
export type StoredInboxEvent = EventIdentity & { snapshotEvent?: EventIdentity; snapshotIndependent?: boolean };
export type InboxRow = {
  position: number; sequence: number | null; pointer: string; status: string; event: string | null; state: string | null;
  created_at: string | null; updated_at: string | null; match_outcome: MatchOutcome | null;
  next_attempt_at: number; retry_count: number;
};
const eventTelemetryColumns = {
  event_inbox: ["created_at", "updated_at", "match_outcome"],
};
export type IssueSnapshot = {
  repositoryId: number; repository: string; number: number; revision: number; fingerprint: string;
  value: string | null; dueAt: number | null; close_revision: number | null; retry_count: number;
};

export class EventStore {
  readonly db: DatabaseSync;
  private readonly now: () => number;
  constructor(path: string, consumerId: string, now = Date.now) {
    this.now = now;
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS event_cursor (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), consumerId TEXT NOT NULL,
          persisted INTEGER NOT NULL DEFAULT 0, acknowledged INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS event_inbox (
          position INTEGER PRIMARY KEY, sequence INTEGER UNIQUE, deliveryId TEXT NOT NULL,
          repositoryId INTEGER NOT NULL, objectKind TEXT NOT NULL, objectNumber INTEGER,
          pointer TEXT NOT NULL, status TEXT NOT NULL, event TEXT, state TEXT
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS event_inbox_delivery ON event_inbox(deliveryId) WHERE status <> 'duplicate';
        CREATE INDEX IF NOT EXISTS event_inbox_pending ON event_inbox(position) WHERE status = 'pending';
        CREATE INDEX IF NOT EXISTS event_inbox_object ON event_inbox(repositoryId, objectKind, objectNumber, sequence);
        CREATE TABLE IF NOT EXISTS event_pr_broadcasts (
          position INTEGER PRIMARY KEY, review_request_id TEXT, status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'skipped'))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS event_pr_broadcasts_pending ON event_pr_broadcasts(position) WHERE status = 'pending';
        CREATE TABLE IF NOT EXISTS event_issue_snapshots (
          repositoryId INTEGER NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL DEFAULT '', value TEXT, dueAt INTEGER, close_revision INTEGER,
          retry_count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(repositoryId, number)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS github_rate_limits (
          installation_id INTEGER PRIMARY KEY, cooldown_until INTEGER NOT NULL, secondary_streak INTEGER NOT NULL DEFAULT 0
        ) STRICT;
      `);
      this.atomic(() => {
        this.db.prepare("INSERT INTO event_cursor (singleton, consumerId) VALUES (1, ?) ON CONFLICT DO NOTHING").run(consumerId);
        if (this.cursor().consumerId !== consumerId) throw new Error("event_consumer_identity_mismatch");
        for (const [table, columns] of Object.entries(eventTelemetryColumns)) {
          const existing = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => name));
          for (const column of columns) {
            if (existing.has(column)) continue;
            this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
            if (column === "match_outcome") {
              this.db.exec(`UPDATE event_inbox SET match_outcome = CASE
                WHEN status IN ('stale', 'duplicate', 'untrusted') THEN status ELSE 'stale' END
                WHERE status IN ('stale', 'duplicate', 'untrusted', 'object_gone', 'object_not_found')`);
            }
          }
        }
        if (!this.db.prepare("PRAGMA table_info(event_issue_snapshots)").all().some(({ name }) => name === "close_revision")) {
          this.db.exec(`ALTER TABLE event_issue_snapshots ADD COLUMN close_revision INTEGER;
            UPDATE event_issue_snapshots SET close_revision = revision
            WHERE close_revision IS NULL AND value IS NOT NULL AND json_extract(value, '$.state') = 'closed';`);
        }
        this.migrateBackoffColumns();
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS event_inbox_created ON event_inbox(created_at, position);
        `);
        resetRetiredRuntime(this.db);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrateBackoffColumns() {
    const columns: Record<string, string[]> = {
      event_inbox: ["next_attempt_at", "retry_count"],
      event_pr_broadcasts: ["next_attempt_at", "retry_count"],
      event_issue_snapshots: ["retry_count"],
    };
    for (const [table, cols] of Object.entries(columns)) {
      const existing = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => name));
      for (const col of cols) {
        if (!existing.has(col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
      }
    }
  }

  cooldownStore(): GitHubCooldownStore {
    return {
      get: (installationId: number): GitHubCooldownState | undefined => {
        const row = this.db.prepare("SELECT cooldown_until, secondary_streak FROM github_rate_limits WHERE installation_id = ?")
          .get(installationId) as { cooldown_until: number; secondary_streak: number } | undefined;
        return row ? { cooldownUntil: row.cooldown_until, secondaryStreak: row.secondary_streak } : undefined;
      },
      set: (installationId: number, state: GitHubCooldownState): void => {
        this.db.prepare(`INSERT INTO github_rate_limits (installation_id, cooldown_until, secondary_streak)
          VALUES (?, ?, ?) ON CONFLICT(installation_id) DO UPDATE SET
          cooldown_until = MAX(cooldown_until, excluded.cooldown_until), secondary_streak = excluded.secondary_streak`)
          .run(installationId, state.cooldownUntil, state.secondaryStreak);
      },
      clear: (installationId: number): void => {
        this.db.prepare("DELETE FROM github_rate_limits WHERE installation_id = ?").run(installationId);
      },
      active: (now: number): GitHubCooldownState | undefined => {
        const row = this.db.prepare("SELECT cooldown_until, secondary_streak FROM github_rate_limits WHERE cooldown_until > ? ORDER BY cooldown_until DESC LIMIT 1")
          .get(now) as { cooldown_until: number; secondary_streak: number } | undefined;
        return row ? { cooldownUntil: row.cooldown_until, secondaryStreak: row.secondary_streak } : undefined;
      },
    };
  }

  close(): void { this.db.close(); }

  atomic<T>(run: () => T): T {
    if (this.db.isTransaction) return run();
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

  cursor(): Cursor {
    return this.db.prepare("SELECT consumerId, persisted, acknowledged FROM event_cursor").get() as Cursor;
  }

  inboxPosition(): number {
    return this.db.prepare("SELECT coalesce(max(position), 0) AS value FROM event_inbox").get()!.value as number;
  }

  private timestamp() { return new Date(this.now()).toISOString(); }

  private insertEvent(pointer: EventPointer, sequence: number | null, timestamp: string): void {
    const seen = this.db.prepare("SELECT 1 FROM event_inbox WHERE deliveryId = ? AND status <> 'duplicate'").get(pointer.deliveryId);
    this.db.prepare(`INSERT INTO event_inbox (sequence, deliveryId, repositoryId, objectKind, objectNumber, pointer, status,
      created_at, updated_at, match_outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(sequence, pointer.deliveryId, pointer.repository.id, pointer.object.kind,
        "number" in pointer.object ? pointer.object.number : null, JSON.stringify(pointer), seen ? "duplicate" : "pending",
        timestamp, timestamp, seen ? "duplicate" : null);
  }

  commitPage(after: number, events: SequencedEvent[]): number {
    return this.atomic(() => {
      if (this.cursor().persisted !== after) throw new Error("event_cursor_changed");
      let sequence = after;
      const timestamp = this.timestamp();
      for (const { sequence: next, ...pointer } of events) {
        if (next !== ++sequence) throw new RelayCursorError("sequence_gap", sequence);
        this.insertEvent(pointer, next, timestamp);
      }
      this.db.prepare("UPDATE event_cursor SET persisted = ?").run(sequence);
      return sequence;
    });
  }

  resumeRelayAt(boundary: number): void {
    this.db.prepare("UPDATE event_cursor SET persisted = ?, acknowledged = ? WHERE persisted = acknowledged AND persisted < ?")
      .run(boundary, boundary, boundary);
  }

  releaseSeen(pointer: EventPointer, before?: number): boolean {
    const status = before === undefined ? "('pending', 'processed')" : "('processed')";
    return !!this.db.prepare(`SELECT 1 FROM event_inbox WHERE repositoryId = ? AND objectKind = 'repository'
      AND objectNumber IS NULL AND status IN ${status} AND position < ?
      AND json_extract(pointer, '$.event') = 'release'
      AND json_extract(pointer, '$.action') IN ('published', 'released', 'prereleased')
      AND (json_extract(pointer, '$.releaseId') = ? OR
        ((? IS NULL OR json_extract(pointer, '$.releaseId') IS NULL) AND json_extract(pointer, '$.releaseTag') = ?)) LIMIT 1`)
      .get(pointer.repository.id, before ?? Number.MAX_SAFE_INTEGER, pointer.releaseId ?? null,
        pointer.releaseId ?? null, pointer.releaseTag ?? null);
  }

  queueDiscovery(pointer: EventPointer): void {
    this.atomic(() => {
      const { repository, object } = pointer;
      const known = object.kind === "repository" ? this.releaseSeen(pointer) :
        !!this.db.prepare("SELECT 1 FROM event_inbox WHERE repositoryId = ? AND objectKind = ? AND objectNumber = ? LIMIT 1")
          .get(repository.id, object.kind, object.number) ||
        (object.kind === "issue" && !!this.db.prepare("SELECT 1 FROM event_issue_snapshots WHERE repositoryId = ? AND number = ?")
          .get(repository.id, object.number));
      if (!known) this.insertEvent(pointer, null, this.timestamp());
    });
  }

  /** A discovery-discovered opening that already ran makes the later real `opened` webhook a duplicate. */
  discoveredOpening(row: InboxRow, ref: ObjectRef): boolean {
    return !!this.db.prepare("SELECT 1 FROM event_inbox WHERE deliveryId = ? AND status = 'processed' AND position < ?")
      .get(stableKey("object-reconcile", ref.repository.id, ref.object.kind, ref.object.number), row.position);
  }

  acknowledge(sequence: number): void {
    const result = this.db.prepare("UPDATE event_cursor SET acknowledged = max(acknowledged, ?) WHERE persisted >= ?").run(sequence, sequence);
    if (!result.changes) throw new Error("event_ack_not_persisted");
  }

  pendingEvents(afterPosition: number, throughPosition: number): InboxRow[] {
    return this.db.prepare(`SELECT * FROM event_inbox WHERE status = 'pending' AND position > ? AND position <= ?
      ORDER BY position LIMIT 100`).all(afterPosition, throughPosition) as InboxRow[];
  }

  deferEvent(position: number, nextAttemptAt: number): void {
    this.db.prepare(`UPDATE event_inbox SET next_attempt_at = ?, retry_count = retry_count + 1
      WHERE position = ? AND status = 'pending'`).run(nextAttemptAt, position);
  }

  finish(row: InboxRow, status: string, outcome: MatchOutcome | null, event?: StoredInboxEvent, state?: ObjectState): void {
    this.db.prepare(`UPDATE event_inbox SET status = ?, event = ?, state = ?, match_outcome = ?, updated_at = ?
      WHERE position = ? AND status = 'pending'`)
      .run(status, event ? JSON.stringify(event) : null, state ? JSON.stringify(state) : null, outcome, this.timestamp(), row.position);
  }

  issueChangeSummary(ref: ObjectRef, state: IssueState, position: number) {
    const row = this.db.prepare(`SELECT state FROM event_inbox WHERE repositoryId = ? AND objectKind = 'issue' AND objectNumber = ?
      AND status = 'processed' AND position < ? AND state IS NOT NULL ORDER BY position DESC LIMIT 1`).get(ref.repository.id,ref.object.number,position);
    if (!row) return;
    const previous = JSON.parse(String(row.state)) as IssueState;
    const changes = [];
    if (previous.title != null && state.title != null && previous.title !== state.title) changes.push("议题标题已更新");
    if (previous.stage !== state.stage) changes.push(`阶段从 ${previous.stage ?? "未设置"} 变为 ${state.stage ?? "未设置"}`);
    if (previous.issueType !== state.issueType) changes.push(`类型变为 ${state.issueType ?? "未设置"}`);
    return changes.join("，") || undefined;
  }

  queuePullRequestBroadcast(position: number): void {
    this.db.prepare("INSERT INTO event_pr_broadcasts (position, review_request_id, status) VALUES (?, NULL, 'pending')").run(position);
  }

  pendingPullRequestBroadcasts(now = this.now()): (PullRequestBroadcast & { retryCount: number })[] {
    return this.db.prepare(`SELECT b.position, b.retry_count, i.pointer, i.event, i.state FROM event_pr_broadcasts b
      JOIN event_inbox i USING (position) WHERE b.status = 'pending' AND b.next_attempt_at <= ? ORDER BY b.position`).all(now).map(row => ({
      position: row.position as number, retryCount: row.retry_count as number,
      pointer: JSON.parse(row.pointer as string), event: JSON.parse(row.event as string), state: JSON.parse(row.state as string),
    }));
  }

  deferPullRequestBroadcast(position: number, nextAttemptAt: number): void {
    this.db.prepare(`UPDATE event_pr_broadcasts SET next_attempt_at = ?, retry_count = retry_count + 1
      WHERE position = ? AND status = 'pending'`).run(nextAttemptAt, position);
  }

  finishPullRequestBroadcast(position: number, status: "sent" | "skipped"): void {
    this.db.prepare("UPDATE event_pr_broadcasts SET status = ? WHERE position = ? AND status = 'pending'").run(status, position);
  }

  watchIssue(ref: ObjectRef, now: number): void {
    this.db.prepare(`INSERT INTO event_issue_snapshots (repositoryId, repository, number, dueAt) VALUES (?, ?, ?, ?)
      ON CONFLICT DO NOTHING`).run(ref.repository.id, ref.repository.fullName, ref.object.number, now);
  }

  retireIssue(ref: ObjectRef): void {
    this.db.prepare("UPDATE event_issue_snapshots SET dueAt = NULL WHERE repositoryId = ? AND number = ?")
      .run(ref.repository.id, ref.object.number);
  }

  dueIssues(now: number): IssueSnapshot[] {
    return this.db.prepare("SELECT * FROM event_issue_snapshots WHERE dueAt <= ? ORDER BY dueAt").all(now) as IssueSnapshot[];
  }

  deferIssue(ref: ObjectRef, nextAttemptAt: number): void {
    this.db.prepare(`UPDATE event_issue_snapshots SET dueAt = ?, retry_count = retry_count + 1
      WHERE repositoryId = ? AND number = ? AND dueAt IS NOT NULL`)
      .run(nextAttemptAt, ref.repository.id, ref.object.number);
  }

  issueCloseRevision(ref: ObjectRef): number | null {
    const row = this.db.prepare("SELECT close_revision FROM event_issue_snapshots WHERE repositoryId = ? AND number = ?")
      .get(ref.repository.id, ref.object.number) as Pick<IssueSnapshot, "close_revision"> | undefined;
    return row?.close_revision ?? null;
  }

  snapshot(ref: ObjectRef, state: IssueState, dueAt: number) {
    const fingerprint = issueFingerprint(state);
    const row = this.db.prepare("SELECT * FROM event_issue_snapshots WHERE repositoryId = ? AND number = ?")
      .get(ref.repository.id, ref.object.number) as IssueSnapshot;
    const baseline = row.value === null;
    const previous = row.value === null ? undefined : JSON.parse(row.value) as IssueState;
    if (previous && Date.parse(previous.updatedAt) > Date.parse(state.updatedAt)) throw new Error("stale_github_issue_snapshot");
    const changed = row.fingerprint !== fingerprint;
    const revision = row.revision + Number(changed);
    let closeRevision: number | null = null;
    if (state.state === "closed") {
      const sameClose = previous?.state === "closed" && previous.closedAt === state.closedAt;
      closeRevision = sameClose ? row.close_revision ?? row.revision : revision;
    }
    this.db.prepare(`UPDATE event_issue_snapshots SET repository = ?, revision = ?, fingerprint = ?, value = ?, dueAt = ?, close_revision = ?, retry_count = 0
      WHERE repositoryId = ? AND number = ?`).run(ref.repository.fullName, revision, fingerprint, JSON.stringify(state),
        state.state === "open" ? dueAt : null, closeRevision, ref.repository.id, ref.object.number);
    return { revision, changed, baseline, isCloseRevision: closeRevision === revision };
  }

  queueSnapshot(ref: ObjectRef, state: IssueState, revision: number, now: number): void {
    const timestamp = new Date(now).toISOString();
    this.insertEvent({ ...ref, deliveryId: stableKey("snapshot", ref.repository.id, ref.object.number, revision),
      receivedAt: timestamp, event: "issue_snapshot", action: "changed", updatedAt: state.updatedAt }, null, timestamp);
    const position = this.inboxPosition();
    this.db.prepare("UPDATE event_inbox SET state = ?, event = ? WHERE position = ?")
      .run(JSON.stringify(state), String(revision), position);
  }

}

export function openPersistentCooldownStore(path: string): GitHubCooldownStore & { close(): void } {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS github_rate_limits (
        installation_id INTEGER PRIMARY KEY, cooldown_until INTEGER NOT NULL, secondary_streak INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `);
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    get(installationId: number) {
      const row = db.prepare("SELECT cooldown_until, secondary_streak FROM github_rate_limits WHERE installation_id = ?")
        .get(installationId) as { cooldown_until: number; secondary_streak: number } | undefined;
      return row ? { cooldownUntil: row.cooldown_until, secondaryStreak: row.secondary_streak } : undefined;
    },
    set(installationId: number, state: GitHubCooldownState) {
      db.prepare(`INSERT INTO github_rate_limits (installation_id, cooldown_until, secondary_streak)
        VALUES (?, ?, ?) ON CONFLICT(installation_id) DO UPDATE SET
        cooldown_until = MAX(cooldown_until, excluded.cooldown_until), secondary_streak = excluded.secondary_streak`)
        .run(installationId, state.cooldownUntil, state.secondaryStreak);
    },
    clear(installationId: number) {
      db.prepare("DELETE FROM github_rate_limits WHERE installation_id = ?").run(installationId);
    },
    active(now: number) {
      const row = db.prepare("SELECT cooldown_until, secondary_streak FROM github_rate_limits WHERE cooldown_until > ? ORDER BY cooldown_until DESC LIMIT 1")
        .get(now) as { cooldown_until: number; secondary_streak: number } | undefined;
      return row ? { cooldownUntil: row.cooldown_until, secondaryStreak: row.secondary_streak } : undefined;
    },
    close() { db.close(); },
  };
}

/**
 * F5 clean reset. The trial-run control plane keeps no legacy Bucket, Active Ledger, forced Handoff
 * or model HTTP callback state. Opening an existing events database drops those tables, triggers and
 * indexes once, idempotently. Every other table (inbox, snapshots, broadcasts, deliveries, routes,
 * reviews, v2 facts) and Pi Durable's own database stay untouched, and nothing in the control plane
 * reads or writes the retired tables again.
 */
export const retiredRuntimeTables = [
  "bucket_entry_fts", "bucket_ledger_insert", "bucket_ledger_update", "bucket_ledger_delete", "bucket_entry_outbox",
  "dialogue_turns", "dialogue_buckets", "dialogue_threads", "bucket_channel_reminders", "hourly_buckets",
  "active_ledger", "ledger_revision", "phase_handoffs", "handoff_presentations", "callback_receipts",
  "transaction_review_sessions", "transaction_review_claims", "transaction_capabilities",
  "event_subscriptions", "event_callback_receipts", "event_deliveries", "event_routes", "event_reviews", "issue_origin_links",
] as const;
export type RetiredRuntimeTable = typeof retiredRuntimeTables[number];

/** Fail closed when a caller tries to write state that belongs to the retired legacy runtime. */
export function retiredRuntimeWrite(table: string): never {
  if ((retiredRuntimeTables as readonly string[]).includes(table)) {
    throw new DurableError(410, "legacy_runtime_retired", table);
  }
  throw new Error(`unknown_runtime_table:${table}`);
}

/** Drop every retired legacy table, trigger and index that still exists in this database. */
export function resetRetiredRuntime(db: DatabaseSync): string[] {
  const retired = db.prepare(`SELECT type, name FROM sqlite_schema WHERE name IN (${retiredRuntimeTables.map(() => "?").join(", ")})
    AND type IN ('table', 'trigger', 'index')`)
    .all(...retiredRuntimeTables);
  const typeOrder: Record<string, number> = { trigger: 0, index: 1, table: 2 };
  retired.sort((a, b) => typeOrder[String(a.type)] - typeOrder[String(b.type)] ||
    (retiredRuntimeTables as readonly string[]).indexOf(String(a.name)) -
    (retiredRuntimeTables as readonly string[]).indexOf(String(b.name)));
  const names: string[] = [];
  const tables = new Map<string, string[]>();
  const incoming = new Map<string, number>();
  for (const { type, name } of retired) {
    const identifier = String(name);
    if (type === "table") {
      tables.set(identifier, []);
      incoming.set(identifier, 0);
    } else {
      db.exec(`DROP ${String(type).toUpperCase()} IF EXISTS "${identifier}"`);
      names.push(identifier);
    }
  }
  for (const [child, parents] of tables) {
    const targets = new Set(db.prepare(`PRAGMA foreign_key_list("${child}")`).all().map(row => String(row.table).toLowerCase()));
    for (const parent of targets) {
      if (parent === child || !tables.has(parent)) continue;
      parents.push(parent);
      incoming.set(parent, incoming.get(parent)! + 1);
    }
  }
  while (tables.size > 0) {
    // Preserve the configured order among available tables. If only a cycle remains,
    // attempt its first table and let SQLite reject any unsafe drop in the transaction.
    const child = [...tables.keys()].find(table => incoming.get(table) === 0) ?? tables.keys().next().value!;
    db.exec(`DROP TABLE IF EXISTS "${child}"`);
    names.push(child);
    for (const parent of tables.get(child)!) incoming.set(parent, incoming.get(parent)! - 1);
    tables.delete(child);
  }
  if (names.length > 0) {
    const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
    // These tables can coexist with v2 on a trial database. Reset their rows in foreign-key order.
    for (const table of ["approval_audit", "approvals", "transaction_recovery_audit", "transaction_sessions", "runner_cleanup_queue",
      "worktree_cleanup_queue", "transaction_leases", "native_action_events", "presentation_pending", "presentation_slots",
      "presentation_closed_objects"] as const) {
      if (exists.get(table)) db.exec(`DELETE FROM ${table}`);
    }
    if (exists.get("transaction_effects")) db.exec("DELETE FROM transaction_effects WHERE transactionId IS NOT NULL");
    if (exists.get("transactions")) db.exec("DELETE FROM transactions");
  }
  return names;
}
