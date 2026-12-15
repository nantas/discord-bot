import { DatabaseSync } from "node:sqlite";
import { basename, dirname } from "node:path";
import type { EventPointer } from "./relay/pointer.ts";
import { RelayCursorError, type SequencedEvent } from "./event_relay.ts";
import { isIssueTransition, issueFingerprint, stableKey, type EventIdentity, type IssueState, type ObjectRef, type ObjectState, type PullRequestState } from "./durable_v2_types.ts";
import type { GitHubCooldownState, GitHubCooldownStore } from "./native_github.ts";
import { ControlStore } from "./control_store.ts";

export type EventFilter = { event: string; actions: string[] };
export type PullRequestBroadcast = { position: number; pointer: EventPointer; event: EventIdentity; state: PullRequestState };

type Cursor = { consumerId: string; persisted: number; acknowledged: number };
/** The relay cursor is one row of the control store's `event_cursors`, written in the same transaction as the inbox. */
const relayCursorId = "relay:cursor";
export type MatchOutcome = "unsubscribed" | "untrusted" | "stale" | "duplicate" | "ignored";
export type StoredInboxEvent = EventIdentity & { eventId?: string; changeSummary?: string; commentBody?: string; snapshotEvent?: EventIdentity; snapshotIndependent?: boolean };
export type InboxRow = {
  position: number; sequence: number | null; pointer: string; status: string; event: string | null; state: string | null;
  created_at: string | null; updated_at: string | null; match_outcome: MatchOutcome | null;
  next_attempt_at: number; retry_count: number;
};
const eventTelemetryColumns = {
  event_inbox: ["created_at", "updated_at", "match_outcome", "event_id"],
};
export type IssueSnapshot = {
  repositoryId: number; repository: string; number: number; revision: number; fingerprint: string;
  value: string | null; dueAt: number | null; close_revision: number | null; retry_count: number;
};

export class EventStore {
  readonly db: DatabaseSync;
  readonly store: ControlStore;
  private readonly consumerId: string;
  private readonly now: () => number;

  /** `path` is the control store database inside a state directory; pass a `ControlStore` to share the owner's connection. */
  constructor(location: string | ControlStore, consumerId: string, now = Date.now) {
    this.now = now;
    this.consumerId = consumerId;
    this.store = typeof location === "string" ? new ControlStore(dirname(location), { filename: basename(location) }) : location;
    this.db = this.store.db;
    try {
      this.db.exec(`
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
      });
    } catch (error) {
      this.store.close();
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

  close(): void { this.store.close(); }

  atomic<T>(run: () => T): T { return this.store.atomic(run); }

  /** Latest relay sequence position. A database opened before the cutover adopts its imported legacy cursor. */
  cursor(): Cursor {
    const recorded = this.store.getRelayCursor(this.consumerId);
    const value = recorded ? JSON.parse(recorded.cursorValue) as Partial<Cursor> | null : null;
    return { consumerId: this.consumerId, persisted: value?.persisted ?? 0, acknowledged: value?.acknowledged ?? 0 };
  }

  private saveCursor(cursor: Pick<Cursor, "persisted" | "acknowledged">): void {
    this.store.recordEventCursor({ consumerId: this.consumerId, deliveryId: relayCursorId, source: "relay", eventType: "relay_sequence",
      cursorValue: JSON.stringify({ persisted: cursor.persisted, acknowledged: cursor.acknowledged }) });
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
      const cursor = this.cursor();
      if (cursor.persisted !== after) throw new Error("event_cursor_changed");
      let sequence = after;
      const timestamp = this.timestamp();
      for (const { sequence: next, ...pointer } of events) {
        if (next !== ++sequence) throw new RelayCursorError("sequence_gap", sequence);
        this.insertEvent(pointer, next, timestamp);
      }
      this.saveCursor({ persisted: sequence, acknowledged: cursor.acknowledged });
      return sequence;
    });
  }

  resumeRelayAt(boundary: number): void {
    const cursor = this.cursor();
    if (cursor.persisted === cursor.acknowledged && cursor.persisted < boundary) this.saveCursor({ persisted: boundary, acknowledged: boundary });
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
    const cursor = this.cursor();
    if (cursor.persisted < sequence) throw new Error("event_ack_not_persisted");
    this.saveCursor({ persisted: cursor.persisted, acknowledged: Math.max(cursor.acknowledged, sequence) });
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
    this.db.prepare(`UPDATE event_inbox SET status = ?, event = ?, state = ?, match_outcome = ?, updated_at = ?, event_id = ?
      WHERE position = ? AND status = 'pending'`)
      .run(status, event ? JSON.stringify(event) : null, state ? JSON.stringify(state) : null, outcome, this.timestamp(), event?.eventId ?? event?.eventKey ?? null, row.position);
  }

  recordAnnouncement(position: number, id: string, comment?: string) {
    this.db.prepare(`UPDATE event_inbox SET event_id=?, event=json_set(event,'$.commentBody',?) WHERE position=?`)
      .run(id, comment ?? null, position);
  }

  snapshotSummary(row: InboxRow, ref: ObjectRef, state: IssueState) {
    if (!row.event || !row.state) return;
    const saved = JSON.parse(row.event) as { changeSummary?: string };
    if (!saved.changeSummary || issueFingerprint(JSON.parse(row.state)) !== issueFingerprint(state)) return;
    return this.hasPendingIssueTransition(ref) ? undefined : saved.changeSummary;
  }

  hasPendingIssueTransition(ref: ObjectRef) {
    const pending = this.db.prepare(`SELECT pointer FROM event_inbox WHERE repositoryId=? AND objectKind='issue'
      AND objectNumber=? AND status='pending' AND json_extract(pointer,'$.event')='issues'`)
      .all(ref.repository.id, ref.object.number);
    return pending.some(row => isIssueTransition(JSON.parse(String(row.pointer))));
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
    const changes: string[] = [];
    if (previous) {
      if (previous.state !== state.state) changes.push(`状态从 ${previous.state} 变为 ${state.state}`);
      if (previous.stage !== state.stage) changes.push(`阶段从 ${previous.stage ?? "未设置"} 变为 ${state.stage ?? "未设置"}`);
      if ((previous.issueType ?? null) !== (state.issueType ?? null)) changes.push(`类型变为 ${state.issueType ?? "未设置"}`);
      const labels = (issue: IssueState) => [...new Set(issue.labels)].sort().join("、");
      if (labels(previous) !== labels(state)) changes.push(`标签变为 ${labels(state) || "无"}`);
    }
    return { revision, changed, baseline, changeSummary: changes.join("，"), isCloseRevision: closeRevision === revision };
  }

  queueSnapshot(ref: ObjectRef, state: IssueState, revision: number, now: number, changeSummary: string): void {
    if (!changeSummary) return;
    const timestamp = new Date(now).toISOString();
    this.insertEvent({ ...ref, deliveryId: stableKey("snapshot", ref.repository.id, ref.object.number, revision),
      receivedAt: timestamp, event: "issue_snapshot", action: "changed", updatedAt: state.updatedAt }, null, timestamp);
    const position = this.inboxPosition();
    this.db.prepare("UPDATE event_inbox SET state = ?, event = ? WHERE position = ?")
      .run(JSON.stringify(state), JSON.stringify({ revision, changeSummary }), position);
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
