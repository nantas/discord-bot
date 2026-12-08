import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ledgerField, migrateBucketLedger, sanitizeBucketEntry, type BucketEntryDraft, type BucketSecrets } from "./bucket_entries.ts";
import type { EventPointer } from "./relay/pointer.ts";
import { RelayCursorError, type SequencedEvent } from "./event_relay.ts";
import { issueFingerprint, stableKey, type Decision, type DiscordDispatchEnvelope, type DispatchEnvelope, type EventIdentity, type IssueState,
  type ObjectRef, type ObjectState, type PullRequestState, type Role } from "./event_router.ts";
import type { GitHubCooldownState, GitHubCooldownStore } from "./native_github.ts";

export type Target = { transactionId: string; role: Role; sessionId: string; generation: number };
export type EventFilter = { event: string; actions: string[] };
// replayAfter is the durable transaction cursor captured before the object could produce events.
export type Subscribe = Target & ObjectRef & { requestId: string; eventActions: EventFilter[]; replayAfter: number };
export type Unsubscribe = Target & { requestId: string; subscriptionId: string; reason: string; evidenceRef: string };
export type SubscriptionReceipt = { subscriptionId: string; activationSequence: number };
export type UnsubscriptionReceipt = { subscriptionId: string; deactivationSequence: number };
type BoundDelivery = Target & EventIdentity & { deliveryRequestId: string };
export type GitHubDelivery = BoundDelivery & { subscriptionId: string; ref: ObjectRef; state: ObjectState; pointer: EventPointer };
type DiscordIssueDelivery = BoundDelivery & { supplement: DiscordDispatchEnvelope };
export type Delivery = GitHubDelivery | DiscordIssueDelivery;
export type DeliveryAck = Target & Pick<Delivery, "deliveryRequestId" | "deliveryId" | "eventKey">;
export type RouteIntent = {
  changeSummary?: string;
  requestId: string; ref: ObjectRef; state: ObjectState; event: EventIdentity;
  decision: Decision; pointer: EventPointer; envelope?: DispatchEnvelope;
};
export type PullRequestBroadcast = { position: number; reviewRequestId: string | null; pointer: EventPointer;
  event: EventIdentity; state: PullRequestState };
export type ReviewRef = { repositoryId: number; prNumber: number; headSha: string };
export type ReviewReceipt = { reviewId: number };
export type ReviewClaim = ReviewRef & { reviewKey: string; transactionId: string };

type Cursor = { consumerId: string; persisted: number; acknowledged: number };
export type MatchOutcome = "subscribed" | "unsubscribed" | "already_delivered" | "untrusted" | "stale" | "duplicate";
export type StoredInboxEvent = EventIdentity & { snapshotEvent?: EventIdentity; snapshotIndependent?: boolean };
export type InboxRow = {
  position: number; sequence: number | null; pointer: string; status: string; event: string | null; state: string | null;
  created_at: string | null; updated_at: string | null; match_outcome: MatchOutcome | null;
  next_attempt_at: number; retry_count: number;
};
const eventTelemetryColumns = {
  event_inbox: ["created_at", "updated_at", "match_outcome"],
  event_routes: ["created_at", "updated_at"],
  event_deliveries: ["created_at", "updated_at", "acked_at"],
};
export type Subscription = Target & SubscriptionReceipt & {
  repositoryId: number; repository: string; objectKind: ObjectRef["object"]["kind"]; objectNumber: number;
  eventActions: string; activationPosition: number; replayAfter: number; deactivationPosition: number | null;
  replay_next_attempt_at: number; replay_retry_count: number;
};
export type IssueSnapshot = {
  repositoryId: number; repository: string; number: number; revision: number; fingerprint: string;
  value: string | null; dueAt: number | null; close_revision: number | null; retry_count: number;
};

type ReviewRow = { transactionId: string; reviewKey: string; status: "claimed" | "publishing" | "published"; receipt: string | null };

export class EventStore {
  readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly bucketSecrets: BucketSecrets;
  private readonly ledgerChannel?: (repository: string) => string | undefined;

  constructor(path: string, consumerId: string, now = Date.now, bucketSecrets: BucketSecrets = () => [],
    ledgerChannel?: (repository: string) => string | undefined) {
    this.now = now;
    this.bucketSecrets = bucketSecrets;
    this.ledgerChannel = ledgerChannel;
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
        CREATE TABLE IF NOT EXISTS event_subscriptions (
          subscriptionId TEXT PRIMARY KEY, repositoryId INTEGER NOT NULL, repository TEXT NOT NULL,
          objectKind TEXT NOT NULL, objectNumber INTEGER NOT NULL, transactionId TEXT NOT NULL,
          role TEXT NOT NULL, sessionId TEXT NOT NULL, generation INTEGER NOT NULL, eventActions TEXT NOT NULL,
          activationSequence INTEGER NOT NULL, activationPosition INTEGER NOT NULL, replayAfter INTEGER NOT NULL,
          deactivationSequence INTEGER, deactivationPosition INTEGER, state TEXT NOT NULL, replayPending INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS event_subscriptions_object ON event_subscriptions(repositoryId, objectKind, objectNumber);
        CREATE INDEX IF NOT EXISTS event_subscriptions_replaying ON event_subscriptions(transactionId) WHERE replayPending = 1;
        CREATE TABLE IF NOT EXISTS event_callback_receipts (
          transactionId TEXT NOT NULL, requestId TEXT NOT NULL, payload TEXT NOT NULL, receipt TEXT NOT NULL,
          PRIMARY KEY(transactionId, requestId)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS event_deliveries (
          deliveryRequestId TEXT PRIMARY KEY, transactionId TEXT NOT NULL, eventKey TEXT NOT NULL,
          payload TEXT NOT NULL, ordering INTEGER NOT NULL, receipt TEXT, stale INTEGER NOT NULL DEFAULT 0,
          UNIQUE(transactionId, eventKey)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS event_deliveries_event ON event_deliveries(eventKey);
        CREATE INDEX IF NOT EXISTS event_deliveries_pending ON event_deliveries(transactionId, ordering) WHERE receipt IS NULL AND stale = 0;
        CREATE TABLE IF NOT EXISTS event_routes (
          routeKey TEXT PRIMARY KEY, eventKey TEXT NOT NULL, requestId TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
          action TEXT NOT NULL, status TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS event_routes_event ON event_routes(eventKey);
        CREATE INDEX IF NOT EXISTS event_routes_pending ON event_routes(action) WHERE status = 'pending';
        CREATE TABLE IF NOT EXISTS event_pr_broadcasts (
          position INTEGER PRIMARY KEY, review_request_id TEXT, status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'skipped'))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS event_pr_broadcasts_pending ON event_pr_broadcasts(position) WHERE status = 'pending';
        CREATE TABLE IF NOT EXISTS bucket_entry_outbox (
          key TEXT PRIMARY KEY, payload TEXT NOT NULL, ready INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS bucket_entry_outbox_ready ON bucket_entry_outbox(ready) WHERE ready = 1;
        CREATE TABLE IF NOT EXISTS event_reviews (
          repositoryId INTEGER NOT NULL, prNumber INTEGER NOT NULL, headSha TEXT NOT NULL,
          transactionId TEXT NOT NULL, reviewKey TEXT NOT NULL UNIQUE, status TEXT NOT NULL, receipt TEXT,
          PRIMARY KEY(repositoryId, prNumber, headSha)
        ) STRICT;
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
        this.migrateReviewRouteCoverage();
        if (!this.db.prepare("PRAGMA table_info(event_issue_snapshots)").all().some(({ name }) => name === "close_revision")) {
          this.db.exec(`ALTER TABLE event_issue_snapshots ADD COLUMN close_revision INTEGER;
            UPDATE event_issue_snapshots SET close_revision = revision
            WHERE close_revision IS NULL AND value IS NOT NULL AND json_extract(value, '$.state') = 'closed';`);
        }
        this.migrateBackoffColumns();
        const upgraded = !this.db.prepare("PRAGMA table_info(bucket_entry_outbox)").all().some(({ name }) => name === "repository");
        migrateBucketLedger(this.db);
        if (upgraded) this.attributeLegacyRoutes();
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS event_inbox_created ON event_inbox(created_at, position);
          CREATE INDEX IF NOT EXISTS event_inbox_outcome_created ON event_inbox(match_outcome, created_at, position);
          CREATE INDEX IF NOT EXISTS event_routes_created ON event_routes(created_at, routeKey);
          CREATE INDEX IF NOT EXISTS event_deliveries_created ON event_deliveries(created_at, deliveryRequestId);
        `);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrateBackoffColumns() {
    const columns: Record<string, string[]> = {
      event_inbox: ["next_attempt_at", "retry_count"],
      event_deliveries: ["next_attempt_at", "retry_count"],
      event_routes: ["next_attempt_at", "retry_count"],
      event_pr_broadcasts: ["next_attempt_at", "retry_count"],
      event_subscriptions: ["replay_next_attempt_at", "replay_retry_count"],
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

  private migrateReviewRouteCoverage() {
    const columns = this.db.prepare("PRAGMA table_info(event_routes)").all();
    if (columns.some(({ name }) => name === "review_dispatched")) return;
    this.db.exec(`
      ALTER TABLE event_routes ADD COLUMN review_dispatched INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE event_routes ADD COLUMN review_repository_id INTEGER;
      ALTER TABLE event_routes ADD COLUMN review_pr_number INTEGER;
      ALTER TABLE event_routes ADD COLUMN review_head_sha TEXT;
      UPDATE event_routes SET review_repository_id = json_extract(payload, '$.ref.repository.id'),
        review_pr_number = json_extract(payload, '$.ref.object.number'), review_head_sha = json_extract(payload, '$.state.headSha')
      WHERE action = 'REVIEW' AND json_extract(payload, '$.state.state') = 'open';
      CREATE INDEX event_routes_review_head ON event_routes(review_repository_id, review_pr_number, review_head_sha)
        WHERE review_repository_id IS NOT NULL;
    `);
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'transactions'").get()) {
      // Old REVIEW routes could complete without dispatch when a review already existed.
      this.db.exec(`UPDATE event_routes SET review_dispatched = 1 WHERE action = 'REVIEW' AND status = 'complete'
        AND EXISTS (SELECT 1 FROM transactions WHERE transactions.requestId = event_routes.requestId)`);
    }
  }

  private attributeLegacyRoutes() {
    const legacy = new Map(this.db.prepare(`SELECT key, ${ledgerField("payload", "category")} AS category
      FROM bucket_entry_outbox WHERE repository IS NULL AND ${ledgerField("payload", "category")} IN ('route', 'discord')`)
      .all().map(({ key, category }) => [key as string, category]));
    if (!legacy.size) return;
    const hasEffects = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'transaction_effects'").get();
    const notify = hasEffects && this.db.prepare("SELECT 1 FROM transaction_effects WHERE key = ? AND kind IN ('discord-send', 'discord-edit')");
    const candidates = new Map<string, [string, string, number] | null>();
    const collect = (semanticKey: string, category: string, ref: [string, string, number]) => {
      const key = stableKey("bucket-entry", semanticKey);
      if (legacy.get(key) !== category) return;
      const previous = candidates.get(key);
      if (previous === null) return;
      candidates.set(key, previous && previous.some((value, index) => value !== ref[index]) ? null : ref);
    };
    for (const row of this.db.prepare("SELECT requestId, payload FROM event_routes").iterate()) {
      let intent: Partial<RouteIntent>;
      try { intent = JSON.parse(row.payload as string) as Partial<RouteIntent>; } catch { continue; }
      const repository = intent?.ref?.repository?.fullName;
      const kind = intent?.ref?.object?.kind;
      const number = intent?.ref?.object?.number;
      if (typeof repository !== "string" || (kind !== "issue" && kind !== "pull_request") ||
        typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) continue;
      const ref: [string, string, number] = [repository, kind, number];
      const delivery = intent.pointer?.deliveryId;
      if (typeof delivery === "string") collect(`route:${delivery}`, "route", ref);
      const effect = `notify:${row.requestId}`;
      if (intent.decision?.action === "NOTIFY" && notify && notify.get(effect)) collect(`discord:${effect}`, "discord", ref);
    }
    const attribute = this.db.prepare(`UPDATE bucket_entry_outbox SET repository = ?, object_kind = ?, object_number = ?
      WHERE key = ? AND (object_kind IS NULL OR object_kind IS ?) AND (object_number IS NULL OR object_number IS ?)`);
    for (const [key, ref] of candidates) if (ref) attribute.run(...ref, key, ref[1], ref[2]);
  }

  close(): void { this.db.close(); }

  atomic<T>(run: () => T): T {
    // Synchronous callers may already own the outer transaction (durable callbacks).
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
        this.db.prepare("SELECT 1 FROM event_inbox WHERE repositoryId = ? AND objectKind = ? AND objectNumber = ? LIMIT 1")
          .get(repository.id, object.kind, object.number) ||
        this.db.prepare("SELECT 1 FROM event_subscriptions WHERE repositoryId = ? AND objectKind = ? AND objectNumber = ? LIMIT 1")
          .get(repository.id, object.kind, object.number) ||
        (object.kind === "issue" && this.db.prepare("SELECT 1 FROM event_issue_snapshots WHERE repositoryId = ? AND number = ?")
          .get(repository.id, object.number));
      if (!known) this.insertEvent(pointer, null, this.timestamp());
    });
  }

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

  private callback<T>(target: Target & { requestId: string }, payload: object, apply: () => T): T {
    return this.atomic(() => {
      const prior = this.db.prepare("SELECT payload, receipt FROM event_callback_receipts WHERE transactionId = ? AND requestId = ?")
        .get(target.transactionId, target.requestId);
      const serialized = JSON.stringify(payload);
      if (prior) {
        if (prior.payload !== serialized) throw new Error("callback_request_conflict");
        return JSON.parse(prior.receipt as string) as T;
      }
      const receipt = apply();
      this.db.prepare("INSERT INTO event_callback_receipts VALUES (?, ?, ?, ?)")
        .run(target.transactionId, target.requestId, serialized, JSON.stringify(receipt));
      return receipt;
    });
  }

  subscribe(input: Subscribe): SubscriptionReceipt {
    const { repository, object, transactionId, role, sessionId, generation } = input;
    const filters = new Map<string, Set<string>>();
    for (const { event, actions } of input.eventActions) {
      const all = filters.get(event) ?? new Set<string>();
      actions.forEach((action) => all.add(action));
      filters.set(event, all);
    }
    const eventActions = [...filters.keys()].sort().map((event) => ({ event, actions: [...filters.get(event)!].sort() }));
    return this.callback(input, ["subscribe", repository.id, repository.fullName, object.kind, object.number,
      role, sessionId, generation, eventActions, input.replayAfter], () => {
      const activationSequence = this.cursor().persisted;
      const { replayAfter } = input;
      if (replayAfter > activationSequence) throw new Error("subscription_replay_cursor_ahead");
      const subscriptionId = randomUUID();
      this.db.prepare(`INSERT INTO event_subscriptions (subscriptionId, repositoryId, repository, objectKind, objectNumber,
        transactionId, role, sessionId, generation, eventActions, activationSequence, activationPosition, replayAfter, state, replayPending)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1)`)
        .run(subscriptionId, repository.id, repository.fullName, object.kind, object.number, transactionId, role,
          sessionId, generation, JSON.stringify(eventActions), activationSequence, this.inboxPosition(), replayAfter);
      return { subscriptionId, activationSequence };
    });
  }

  unsubscribe(input: Unsubscribe): UnsubscriptionReceipt {
    const { subscriptionId, transactionId, role, sessionId, generation, reason, evidenceRef } = input;
    return this.callback(input, ["unsubscribe", subscriptionId, role, sessionId, generation, reason, evidenceRef], () => {
      const deactivationSequence = this.cursor().persisted;
      const result = this.db.prepare(`UPDATE event_subscriptions SET state = 'inactive', deactivationSequence = ?,
        deactivationPosition = ?, replayPending = 0 WHERE subscriptionId = ? AND transactionId = ? AND role = ?
        AND sessionId = ? AND generation = ? AND state = 'active'`)
        .run(deactivationSequence, this.inboxPosition(), subscriptionId, transactionId, role, sessionId, generation);
      if (!result.changes) throw new Error("subscription_binding_mismatch");
      return { subscriptionId, deactivationSequence };
    });
  }

  matching(row: InboxRow, ref: ObjectRef, event: EventIdentity): Subscription[] {
    const matches = this.db.prepare(`SELECT * FROM event_subscriptions WHERE repositoryId = ? AND repository = ?
      AND objectKind = ? AND objectNumber = ? AND (deactivationPosition IS NULL OR deactivationPosition >= ?)
      AND (activationPosition < ? OR (replayAfter < ? AND activationSequence >= ?))
      ORDER BY CASE role WHEN 'execution' THEN 0 ELSE 1 END, generation DESC, rowid DESC`)
      .all(ref.repository.id, ref.repository.fullName, ref.object.kind, ref.object.number, row.position,
        row.position, row.sequence, row.sequence) as Subscription[];
    return matches.filter((subscription) => accepts(subscription, event));
  }

  pendingReplays(now = this.now()): Subscription[] {
    return this.db.prepare("SELECT * FROM event_subscriptions WHERE replayPending = 1 AND state = 'active' AND replay_next_attempt_at <= ? ORDER BY rowid")
      .all(now) as Subscription[];
  }

  deferReplay(subscriptionId: string, nextAttemptAt: number): void {
    this.db.prepare(`UPDATE event_subscriptions SET replay_next_attempt_at = ?, replay_retry_count = replay_retry_count + 1
      WHERE subscriptionId = ? AND replayPending = 1`).run(nextAttemptAt, subscriptionId);
  }

  replayEvents(sub: Subscription): InboxRow[] {
    return this.db.prepare(`SELECT * FROM event_inbox WHERE repositoryId = ? AND objectKind = ? AND objectNumber = ?
      AND sequence > ? AND sequence <= ? AND status = 'processed' ORDER BY sequence`)
      .all(sub.repositoryId, sub.objectKind, sub.objectNumber, sub.replayAfter, sub.activationSequence) as InboxRow[];
  }

  replayReady(sub: Subscription): boolean {
    return !this.db.prepare(`SELECT 1 FROM event_inbox WHERE status = 'pending' AND repositoryId = ?
      AND objectKind = ? AND objectNumber = ? AND sequence > ? AND sequence <= ? LIMIT 1`)
      .get(sub.repositoryId, sub.objectKind, sub.objectNumber, sub.replayAfter, sub.activationSequence);
  }

  finishReplay(sub: Subscription): boolean {
    return !!this.db.prepare("UPDATE event_subscriptions SET replayPending = 0 WHERE subscriptionId = ? AND replayPending = 1")
      .run(sub.subscriptionId).changes;
  }

  isRouteTrigger(transactionId: string, eventKey: string): boolean {
    return transactionId === stableKey("transaction", eventKey) &&
      !!this.db.prepare("SELECT 1 FROM event_routes WHERE eventKey = ?").get(eventKey);
  }

  deliver(sub: Subscription, ref: ObjectRef, state: ObjectState, event: EventIdentity, pointer: EventPointer, ordering: number,
    counterpartKey?: string): boolean {
    const { subscriptionId, transactionId, role, sessionId, generation } = sub;
    if (this.isRouteTrigger(transactionId, event.eventKey) ||
      this.hasCounterpartDelivery(transactionId, event.eventKey, counterpartKey)) return false;
    const deliveryRequestId = stableKey("delivery", transactionId, event.eventKey);
    const delivery: GitHubDelivery = { ...event, subscriptionId, transactionId, role, sessionId, generation, deliveryRequestId, ref, state, pointer };
    const timestamp = this.timestamp();
    return !!this.db.prepare(`INSERT INTO event_deliveries (deliveryRequestId, transactionId, eventKey, payload, ordering, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(transactionId, eventKey) DO UPDATE
      SET stale = 0, ordering = excluded.ordering, updated_at = excluded.updated_at
      WHERE event_deliveries.stale = 1 AND event_deliveries.receipt IS NULL`)
      .run(deliveryRequestId, transactionId, event.eventKey, JSON.stringify(delivery), ordering, timestamp, timestamp).changes;
  }

  private hasCounterpartDelivery(transactionId: string, eventKey: string, counterpartKey?: string): boolean {
    if (counterpartKey && counterpartKey !== eventKey &&
      this.db.prepare("SELECT 1 FROM event_deliveries WHERE transactionId = ? AND eventKey = ?").get(transactionId, counterpartKey)) {
      return true;
    }
    return !!this.db.prepare(`WITH inbox_keys AS (
      SELECT CASE WHEN json_valid(inbox.event) THEN json_extract(inbox.event, '$.eventKey') END AS webhookKey,
        CASE WHEN json_valid(inbox.event) THEN json_extract(inbox.event, '$.snapshotEvent.eventKey') END AS snapshotKey
      FROM event_inbox AS inbox WHERE inbox.status = 'processed' AND inbox.event IS NOT NULL
        AND CASE WHEN json_valid(inbox.event) THEN json_extract(inbox.event, '$.snapshotIndependent') END IS NOT 1
    )
    SELECT 1 FROM inbox_keys AS inbox JOIN event_deliveries AS delivery
      ON (inbox.webhookKey = :eventKey AND delivery.eventKey = inbox.snapshotKey)
        OR (inbox.snapshotKey = :eventKey AND delivery.eventKey = inbox.webhookKey)
    WHERE delivery.transactionId = :transactionId AND delivery.eventKey <> :eventKey
    LIMIT 1`).get({ transactionId, eventKey });
  }

  wasDelivered(eventKey: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM event_deliveries WHERE eventKey = ?
      UNION ALL
      SELECT 1 FROM event_inbox AS inbox
      JOIN event_deliveries AS delivery
        ON delivery.eventKey = CASE WHEN json_valid(inbox.event) THEN json_extract(inbox.event, '$.snapshotEvent.eventKey') END
      WHERE inbox.status = 'processed' AND inbox.event IS NOT NULL
        AND CASE WHEN json_valid(inbox.event) THEN json_extract(inbox.event, '$.snapshotIndependent') END IS NOT 1
        AND CASE WHEN json_valid(inbox.event) THEN json_extract(inbox.event, '$.eventKey') END = ?
      LIMIT 1`).get(eventKey, eventKey);
  }

  deliverDiscordIssue(target: Target, supplement: DiscordDispatchEnvelope) {
    const { eventKey } = supplement.event;
    const deliveryRequestId = stableKey("delivery", target.transactionId, eventKey);
    const { transactionId, role, sessionId, generation } = target;
    const delivery: DiscordIssueDelivery = { transactionId, role, sessionId, generation, ...supplement.event, deliveryRequestId, supplement };
    const now = this.timestamp();
    this.db.prepare(`INSERT INTO event_deliveries (deliveryRequestId, transactionId, eventKey, payload, ordering, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(transactionId, eventKey) DO NOTHING`)
      .run(deliveryRequestId, transactionId, eventKey, JSON.stringify(delivery), this.inboxPosition(), now, now);
  }

  pendingDeliveries(now = this.now()): (Delivery & { retryCount?: number })[] {
    return (this.db.prepare(`SELECT payload, retry_count FROM (
      SELECT payload, retry_count, next_attempt_at, ordering, row_number() OVER (PARTITION BY transactionId ORDER BY ordering, rowid) AS rank
      FROM event_deliveries AS delivery WHERE receipt IS NULL AND stale = 0
      AND NOT EXISTS (SELECT 1 FROM event_subscriptions WHERE replayPending = 1 AND transactionId = delivery.transactionId)
    ) WHERE rank = 1 AND next_attempt_at <= ? ORDER BY ordering`).all(now))
      .map((row) => Object.assign(JSON.parse(row.payload as string) as Delivery, { retryCount: row.retry_count as number }));
  }

  deferDelivery(deliveryRequestId: string, nextAttemptAt: number): void {
    this.db.prepare(`UPDATE event_deliveries SET next_attempt_at = ?, retry_count = retry_count + 1
      WHERE deliveryRequestId = ? AND receipt IS NULL AND stale = 0`).run(nextAttemptAt, deliveryRequestId);
  }

  staleDelivery(deliveryRequestId: string): void {
    this.db.prepare("UPDATE event_deliveries SET stale = 1, updated_at = ? WHERE deliveryRequestId = ? AND receipt IS NULL AND stale = 0")
      .run(this.timestamp(), deliveryRequestId);
  }

  ackDelivery(ack: DeliveryAck): DeliveryAck {
    return this.atomic(() => {
      const row = this.db.prepare("SELECT payload, receipt FROM event_deliveries WHERE deliveryRequestId = ?").get(ack.deliveryRequestId);
      if (!row) throw new Error("delivery_receipt_mismatch");
      const delivery = JSON.parse(row.payload as string) as Delivery;
      const { deliveryRequestId, deliveryId, eventKey, transactionId, role, sessionId, generation } = delivery;
      const receipt = { deliveryRequestId, deliveryId, eventKey, transactionId, role, sessionId, generation };
      if ((Object.keys(receipt) as (keyof DeliveryAck)[]).some((field) => receipt[field] !== ack[field])) {
        throw new Error("delivery_receipt_mismatch");
      }
      if (row.receipt === null) {
        const timestamp = this.timestamp();
        this.db.prepare("UPDATE event_deliveries SET receipt = ?, updated_at = ?, acked_at = ? WHERE deliveryRequestId = ?")
          .run(JSON.stringify(receipt), timestamp, timestamp, deliveryRequestId);
      }
      return receipt;
    });
  }

  issueChangeSummary(ref: ObjectRef, state: ObjectState, position: number) {
    const row = this.db.prepare(`SELECT state FROM event_inbox WHERE repositoryId = ? AND objectKind = 'issue' AND objectNumber = ?
      AND status = 'processed' AND position < ? AND state IS NOT NULL ORDER BY position DESC LIMIT 1`).get(ref.repository.id,ref.object.number,position);
    if (!row || state.kind !== "issue") return;
    const previous = JSON.parse(String(row.state)) as IssueState;
    const changes = [];
    if (previous.title != null && state.title != null && previous.title !== state.title) changes.push("议题标题已更新");
    if (previous.stage !== state.stage) changes.push(`阶段从 ${previous.stage ?? "未设置"} 变为 ${state.stage ?? "未设置"}`);
    if (previous.issueType !== state.issueType) changes.push(`类型变为 ${state.issueType ?? "未设置"}`);
    return changes.join("，") || undefined;
  }

  route(intent: RouteIntent): string | undefined {
    const status = intent.decision.action === "SILENT" ? "complete" : "pending";
    const { state, ref, event } = intent;
    const routeKey = state.kind === "pull_request" && state.state === "open" &&
      !(event.name === "pull_request" && event.action === "reopened")
      ? stableKey("review-route", ref.repository.id, ref.object.number, state.headSha)
      : event.eventKey;
    const timestamp = this.timestamp();
    const reviewHead = intent.decision.action === "REVIEW" && state.kind === "pull_request" && state.state === "open" ? state.headSha : null;
    return this.atomic(() => {
      const result = this.db.prepare(`INSERT INTO event_routes (routeKey, eventKey, requestId, payload, action, status, created_at, updated_at,
        review_repository_id, review_pr_number, review_head_sha)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at
        WHERE event_routes.status = 'stale' RETURNING requestId`)
        .get(routeKey, event.eventKey, intent.requestId, JSON.stringify(intent), intent.decision.action, status, timestamp, timestamp,
          reviewHead ? ref.repository.id : null, reviewHead ? ref.object.number : null, reviewHead);
      if (result?.requestId === intent.requestId) {
        this.queueBucketEntry({ key: `route:${intent.pointer.deliveryId}`, category: "route", transactionId: intent.envelope?.transactionId ?? null,
          repository: ref.repository.fullName, objectKind: ref.object.kind, objectNumber: ref.object.number,
          eventTime: intent.pointer.receivedAt, text: `${intent.decision.action} · ${ref.repository.fullName} #${ref.object.number} · ${event.name}/${event.action}\n${intent.decision.description ?? ""}` });
      }
      return result?.requestId as string | undefined;
    });
  }

  queueBucketEntry({ key, repository, channelId, objectKind, objectNumber, ...entry }: BucketEntryDraft, ready = true) {
    const payload = JSON.stringify(sanitizeBucketEntry(entry, this.bucketSecrets()));
    this.db.prepare(`INSERT INTO bucket_entry_outbox (key, payload, ready, repository, channel_id, object_kind, object_number)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET
        repository = coalesce(bucket_entry_outbox.repository, excluded.repository),
        channel_id = coalesce(bucket_entry_outbox.channel_id, excluded.channel_id),
        object_kind = coalesce(bucket_entry_outbox.object_kind, excluded.object_kind),
        object_number = coalesce(bucket_entry_outbox.object_number, excluded.object_number)
      WHERE bucket_entry_outbox.ready = 0 AND excluded.ready = 0`).run(stableKey("bucket-entry", key), payload, Number(ready),
        repository ?? null, channelId ?? (repository && this.ledgerChannel?.(repository)) ?? null, objectKind ?? null, objectNumber ?? null);
  }

  completeBucketEntry(key: string, channelId: string) {
    this.db.prepare("UPDATE bucket_entry_outbox SET ready = 1, channel_id = ? WHERE key = ? AND ready = 0")
      .run(channelId, stableKey("bucket-entry", key));
  }

  pendingRoutes(actions: readonly Decision["action"][], now = this.now()): (RouteIntent & { retryCount?: number })[] {
    return this.db.prepare("SELECT payload, retry_count FROM event_routes WHERE status = 'pending' AND next_attempt_at <= ? AND action IN (SELECT value FROM json_each(?)) ORDER BY rowid")
      .all(now, JSON.stringify(actions))
      .map((row) => Object.assign(JSON.parse(row.payload as string) as RouteIntent, { retryCount: row.retry_count as number }));
  }

  deferRoute(requestId: string, nextAttemptAt: number): void {
    this.db.prepare(`UPDATE event_routes SET next_attempt_at = ?, retry_count = retry_count + 1
      WHERE requestId = ? AND status = 'pending'`).run(nextAttemptAt, requestId);
  }

  reviewRouteCoverage(eventKey: string, requestId: string | null, openHead?: ReviewRef): "dispatched" | "pending" | undefined {
    const relevant = "AND (review_dispatched = 1 OR status = 'pending')";
    const rows = this.db.prepare(`SELECT review_dispatched FROM event_routes WHERE action = 'REVIEW' AND eventKey = ? ${relevant}`).all(eventKey);
    if (requestId) {
      const row = this.db.prepare(`SELECT review_dispatched FROM event_routes WHERE action = 'REVIEW' AND requestId = ? ${relevant}`).get(requestId);
      if (row) rows.push(row);
    }
    if (openHead) {
      const row = this.db.prepare(`SELECT review_dispatched FROM event_routes WHERE review_repository_id = ? AND review_pr_number = ?
        AND review_head_sha = ? ${relevant} ORDER BY review_dispatched DESC LIMIT 1`).get(openHead.repositoryId, openHead.prNumber, openHead.headSha);
      if (row) rows.push(row);
    }
    if (rows.some(({ review_dispatched }) => review_dispatched === 1)) return "dispatched";
    if (rows.length) return "pending";
  }

  finishRoute(requestId: string, status: "complete" | "stale", reviewDispatched = false): void {
    this.db.prepare("UPDATE event_routes SET status = ?, updated_at = ?, review_dispatched = ? WHERE requestId = ? AND status = 'pending'")
      .run(status, this.timestamp(), Number(reviewDispatched), requestId);
  }

  queuePullRequestBroadcast(position: number, reviewRequestId: string | undefined): void {
    this.db.prepare(`INSERT INTO event_pr_broadcasts (position, review_request_id, status) VALUES (?, ?, 'pending')`)
      .run(position, reviewRequestId ?? null);
  }

  pendingPullRequestBroadcasts(now = this.now()): (PullRequestBroadcast & { retryCount: number })[] {
    return this.db.prepare(`SELECT b.position, b.review_request_id, b.retry_count, i.pointer, i.event, i.state FROM event_pr_broadcasts b
      JOIN event_inbox i USING (position) WHERE b.status = 'pending' AND b.next_attempt_at <= ? ORDER BY b.position`).all(now).map(row => ({
        position: row.position as number, reviewRequestId: row.review_request_id as string | null,
        retryCount: row.retry_count as number,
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

  hasPublishedReview(ref: ReviewRef): boolean {
    return !!this.db.prepare(`SELECT 1 FROM event_reviews WHERE repositoryId = ? AND prNumber = ?
      AND headSha = ? AND status = 'published'`).get(ref.repositoryId, ref.prNumber, ref.headSha);
  }

  review(ref: ReviewRef): ReviewRow | undefined {
    return this.db.prepare("SELECT transactionId, reviewKey, status, receipt FROM event_reviews WHERE repositoryId = ? AND prNumber = ? AND headSha = ?")
      .get(ref.repositoryId, ref.prNumber, ref.headSha) as ReviewRow | undefined;
  }

  claimReview(ref: ReviewRef, transactionId: string): ReviewRow {
    const reviewKey = stableKey("review", ref.repositoryId, ref.prNumber, ref.headSha);
    this.db.prepare("INSERT INTO event_reviews VALUES (?, ?, ?, ?, ?, 'claimed', NULL) ON CONFLICT DO NOTHING")
      .run(ref.repositoryId, ref.prNumber, ref.headSha, transactionId, reviewKey);
    return this.review(ref)!;
  }

  hasWorkerReviewClaim(reviewKey: string): boolean {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'transaction_review_claims'").get()) return false;
    return !!this.db.prepare("SELECT 1 FROM transaction_review_claims WHERE reviewKey = ?").get(reviewKey);
  }

  markPublishing(reviewKey: string): void {
    const result = this.db.prepare("UPDATE event_reviews SET status = 'publishing' WHERE reviewKey = ? AND status = 'claimed'").run(reviewKey);
    if (!result.changes) throw new Error("review_claim_changed");
  }

  retryReview(reviewKey: string): void {
    this.db.prepare("UPDATE event_reviews SET status = 'claimed' WHERE reviewKey = ? AND status = 'publishing'").run(reviewKey);
  }

  finishReview(reviewKey: string, receipt: ReviewReceipt): void {
    this.db.prepare("UPDATE event_reviews SET status = 'published', receipt = ? WHERE reviewKey = ? AND status = 'publishing'")
      .run(JSON.stringify(receipt), reviewKey);
  }
}

export function accepts(sub: Subscription, event: EventIdentity): boolean {
  return (JSON.parse(sub.eventActions) as EventFilter[]).some((filter) => filter.event === event.name && filter.actions.includes(event.action));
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
