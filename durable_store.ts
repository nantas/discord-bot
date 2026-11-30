import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { issueFingerprint, stableKey, type DispatchEnvelope, type ObjectRef, type ObjectState } from "./event_router.ts";
import type { EventStore, ReviewReceipt, ReviewRef, RouteIntent, Target } from "./event_store.ts";

export const callbackScopes = ["phase", "subscriptions", "deliveries/ack", "approvals", "heartbeat"] as const;
export type Scope = typeof callbackScopes[number];
export type Status = "queued" | "running" | "waiting-approval" | "waiting-human" | "completed";
export type Transaction = Target & {
  requestId: string; envelope: DispatchEnvelope; ref: ObjectRef; observed: ObjectState;
  phase: string; status: Status; version: number; checkpoint: string | null;
  workspace: string; piSession: string; terminal: string | null; terminalName: string | null; replayAfter: number;
  waitingReason: string | null; summary: string; nextProbe: number;
};
export type ApprovalDecision = "approve" | "reject";
export type ApprovalReply = { decision: ApprovalDecision; actor: string; channel: "discord" | "github"; evidence: string; reason?: string;
  review?: { reviewId: number; author: string; headSha: string; state: "APPROVED" | "CHANGES_REQUESTED" };
};
export type Approval = {
  approvalId: string; transactionId: string; generation: number; version: number;
  scope: "work" | "pr-review"; question: string; approverGroup: string;
  fingerprint: string; requestedAt: number; receipt: ApprovalReply | null; invalidated: string | null;
};
export type LedgerEntry = {
  transactionId: string; phase: string; status: Status; waiting_reason: string | null; summary: string;
  session_binding: string; version: number; updated_at: number;
};
export type Effect = { key: string; transactionId: string | null; kind: string; target: string; receipt: string | null; created_at: number;
  message_summary: string | null };
export type DiscordMapping = { channel_id: string; message_id: string; thread_id: string | null };
export type ReviewReconciliation = { key: string; reviewKey: string; result: ReviewReceipt | "absent" };
type RunnerCrashReceipt = { exitCode: number; generation: number; version: number; terminal: string; consecutiveCrashes: number };
export class DurableError extends Error {
  readonly status: number;
  constructor(status: number, code: string) { super(code); this.status = status; }
}

function digest(value: string) { return createHash("sha256").update(value).digest(); }
function decode<T>(value: unknown): T { return JSON.parse(value as string) as T; }
const noToken = Buffer.alloc(32);

export const missingTimelineTime = -8640000000000000;
export const missingContextTime = Number.MAX_SAFE_INTEGER;
export function eventTimelineTime(createdAt: string, pointer: string, path: string, missing = missingTimelineTime) {
  const millis = (value: string) => `CAST(round(unixepoch(${value}, 'subsec') * 1000) AS INTEGER)`;
  // Malformed legacy pointers must not raise while an index over this expression is built or maintained.
  const receivedAt = `CASE WHEN json_valid(${pointer}) THEN json_extract(${pointer}, '${path}') END`;
  return `coalesce(${millis(createdAt)}, ${millis(receivedAt)}, ${missing})`;
}

export const eventTimelineSources = {
  inbox: { table: "event_inbox", pointer: "pointer", path: "$.receivedAt" },
  delivery: { table: "event_deliveries", pointer: "payload", path: "$.pointer.receivedAt" },
} as const;

// The original Discord writer keyed a sent approval as "approval-message:<approvalId>" (17-character prefix)
// and its edit as "approval-view:<approvalId>:<version>" (14-character prefix, id up to the next colon).
export const approvalMessageIdSql = (key: string) => `substr(${key}, 18)`;
export const approvalViewIdSql = (key: string) => `substr(${key}, 15, instr(substr(${key}, 15), ':') - 1)`;

export function approvalFingerprint(state: ObjectState): string {
  const lifecycle = state.kind === "issue" ? issueFingerprint(state) : stableKey(state.state, state.headSha, state.closedAt, state.merged, state.draft);
  return stableKey(lifecycle, state.scopeFingerprint ?? null);
}

export class DurableStore {
  readonly events: EventStore;
  readonly now: () => number;
  readonly leaseMs: number;
  readonly maxConcurrent: number;

  constructor(events: EventStore, options: { now?: () => number; leaseMs?: number; maxConcurrent?: number } = {}) {
    this.events = events;
    this.now = options.now ?? Date.now;
    this.leaseMs = options.leaseMs ?? 60_000;
    this.maxConcurrent = options.maxConcurrent ?? 2;
    this.events.atomic(() => {
      events.db.exec(`
      CREATE TABLE IF NOT EXISTS transactions (
        transactionId TEXT PRIMARY KEY, requestId TEXT NOT NULL UNIQUE, envelope TEXT NOT NULL,
        repository TEXT NOT NULL, repository_id INTEGER NOT NULL, object_kind TEXT NOT NULL, object_number INTEGER NOT NULL,
        head_sha TEXT, observed TEXT NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL,
        version INTEGER NOT NULL, checkpoint TEXT, role TEXT NOT NULL, sessionId TEXT NOT NULL,
        generation INTEGER NOT NULL, workspace TEXT NOT NULL, piSession TEXT NOT NULL, terminal TEXT, terminalName TEXT,
        replayAfter INTEGER NOT NULL, waitingReason TEXT, summary TEXT NOT NULL, nextProbe INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS transaction_leases (
        transactionId TEXT PRIMARY KEY REFERENCES transactions(transactionId), owner TEXT NOT NULL,
        generation INTEGER NOT NULL, lease_until INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS transaction_review_sessions (
        transactionId TEXT PRIMARY KEY REFERENCES transactions(transactionId), generation INTEGER NOT NULL,
        sessionId TEXT NOT NULL, terminal TEXT, pr_number INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS transaction_review_claims (
        reviewKey TEXT PRIMARY KEY, transactionId TEXT NOT NULL, sessionId TEXT NOT NULL, generation INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS transaction_recovery_audit (
        transactionId TEXT NOT NULL REFERENCES transactions(transactionId), version INTEGER NOT NULL, generation INTEGER NOT NULL,
        history TEXT NOT NULL, evidence TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(transactionId, version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS transaction_capabilities (
        transactionId TEXT NOT NULL REFERENCES transactions(transactionId), generation INTEGER NOT NULL,
        role TEXT NOT NULL, sessionId TEXT NOT NULL, digest BLOB NOT NULL, scopes TEXT NOT NULL,
        PRIMARY KEY(transactionId, generation, role, sessionId)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS callback_receipts (
        transactionId TEXT NOT NULL REFERENCES transactions(transactionId), requestId TEXT NOT NULL,
        digest TEXT NOT NULL, role TEXT NOT NULL, sessionId TEXT NOT NULL, generation INTEGER NOT NULL,
        receipt TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(transactionId, requestId)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS transaction_effects (
        key TEXT PRIMARY KEY, transactionId TEXT REFERENCES transactions(transactionId), kind TEXT NOT NULL,
        target TEXT NOT NULL, receipt TEXT, created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS approvals (
        approvalId TEXT PRIMARY KEY, transactionId TEXT NOT NULL REFERENCES transactions(transactionId),
        generation INTEGER NOT NULL, version INTEGER NOT NULL, scope TEXT NOT NULL, question TEXT NOT NULL,
        approverGroup TEXT NOT NULL, fingerprint TEXT NOT NULL, requestedAt INTEGER NOT NULL,
        receipt TEXT, invalidated TEXT, consumed_at INTEGER
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS approvals_pending ON approvals(transactionId) WHERE receipt IS NULL AND invalidated IS NULL;
      CREATE TABLE IF NOT EXISTS approval_audit (
        approvalId TEXT NOT NULL REFERENCES approvals(approvalId), evidence TEXT NOT NULL,
        reply TEXT NOT NULL, outcome TEXT NOT NULL, created_at INTEGER NOT NULL, transactionId TEXT, PRIMARY KEY(approvalId, evidence)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS active_ledger (
        transactionId TEXT PRIMARY KEY REFERENCES transactions(transactionId), phase TEXT NOT NULL,
        status TEXT NOT NULL, waiting_reason TEXT, summary TEXT NOT NULL, session_binding TEXT NOT NULL,
        version INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ledger_revision (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), version INTEGER NOT NULL) STRICT;
      INSERT INTO ledger_revision VALUES (1, 0) ON CONFLICT DO NOTHING;
      CREATE TABLE IF NOT EXISTS hourly_buckets (
        hour TEXT PRIMARY KEY, conversation_id INTEGER, ledger_version INTEGER NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS native_action_events (
        delivery_id TEXT PRIMARY KEY, pointer TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS discord_message_mappings (
        key TEXT PRIMARY KEY, channel_id TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT
      ) STRICT;
      `);
      const columns = events.db.prepare("PRAGMA table_info(transaction_effects)").all();
      if (!columns.some(({ name }) => name === "message_summary")) {
        events.db.exec("ALTER TABLE transaction_effects ADD COLUMN message_summary TEXT");
      }
      const auditColumns = events.db.prepare("PRAGMA table_info(approval_audit)").all();
      if (!auditColumns.some(({ name }) => name === "transactionId")) {
        events.db.exec("ALTER TABLE approval_audit ADD COLUMN transactionId TEXT");
      }
      events.db.exec(`
        -- SQLite appends ascending rowid to each index key. A reverse scan orders both keys descending.
        CREATE INDEX IF NOT EXISTS transactions_updated ON transactions(updated_at);
        CREATE INDEX IF NOT EXISTS transaction_effects_transaction_created ON transaction_effects(transactionId, created_at, key);
        CREATE INDEX IF NOT EXISTS discord_message_mappings_thread ON discord_message_mappings(thread_id) WHERE thread_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS approvals_context ON approvals(transactionId, requestedAt);
        CREATE INDEX IF NOT EXISTS approval_audit_context ON approval_audit(approvalId, created_at);
        CREATE INDEX IF NOT EXISTS approval_audit_tx_time ON approval_audit(transactionId, created_at);
        UPDATE approval_audit SET transactionId = (SELECT transactionId FROM approvals WHERE approvals.approvalId = approval_audit.approvalId)
          WHERE transactionId IS NULL;
        CREATE INDEX IF NOT EXISTS callback_receipts_context ON callback_receipts(transactionId, created_at);
        CREATE INDEX IF NOT EXISTS event_deliveries_context ON event_deliveries(transactionId,
          ${eventTimelineTime("created_at", "payload", "$.pointer.receivedAt", missingContextTime)});
        CREATE INDEX IF NOT EXISTS transaction_effects_context ON transaction_effects(transactionId, created_at);
        CREATE INDEX IF NOT EXISTS event_callback_receipts_context ON event_callback_receipts(transactionId);
        CREATE INDEX IF NOT EXISTS transaction_recovery_audit_context ON transaction_recovery_audit(transactionId, created_at);
        CREATE INDEX IF NOT EXISTS event_subscriptions_context ON event_subscriptions(transactionId);
      `);
      for (const { table, pointer, path } of Object.values(eventTimelineSources)) {
        events.db.exec(`CREATE INDEX IF NOT EXISTS ${table}_timeline ON ${table}(${eventTimelineTime("created_at", pointer, path)})`);
      }
      // The original Discord writer omitted the transaction ID. Shared day threads and notifications have no owner.
      events.db.exec(`CREATE INDEX IF NOT EXISTS transaction_effects_unlinked ON transaction_effects(kind, key) WHERE transactionId IS NULL`);
      events.db.exec(`UPDATE transaction_effects AS e SET transactionId = coalesce(
        CASE WHEN kind = 'discord-send' AND key GLOB 'approval-message:*' THEN
          (SELECT transactionId FROM approvals WHERE approvalId = ${approvalMessageIdSql("e.key")})
        WHEN kind = 'discord-edit' AND key GLOB 'approval-view:*:[1-9]*' THEN
          (SELECT transactionId FROM approvals WHERE approvalId = ${approvalViewIdSql("e.key")})
        WHEN kind = 'discord-approval-view' AND target GLOB 'approval-message:*' THEN
          (SELECT transactionId FROM approvals WHERE approvalId = ${approvalMessageIdSql("e.target")})
        WHEN kind = 'discord-send' AND key GLOB 'blocker:*:[1-9]*' THEN
          (SELECT transactionId FROM transactions WHERE transactionId = substr(e.key, 9, instr(substr(e.key, 9), ':') - 1)) END,
        e.transactionId)
        WHERE e.transactionId IS NULL AND ((kind = 'discord-send' AND (key GLOB 'approval-message:*' OR key GLOB 'blocker:*:[1-9]*'))
          OR (kind = 'discord-edit' AND key GLOB 'approval-view:*:[1-9]*')
          OR (kind = 'discord-approval-view' AND target GLOB 'approval-message:*'));`);
    });
  }

  queueNativeAction(deliveryId: string, pointer: object) {
    this.run("INSERT INTO native_action_events VALUES (?, ?) ON CONFLICT DO NOTHING", deliveryId, JSON.stringify(pointer));
  }

  nativeActions<T>(): T[] {
    return this.events.db.prepare("SELECT pointer FROM native_action_events ORDER BY rowid").all().map(({ pointer }) => decode<T>(pointer));
  }

  finishNativeAction(deliveryId: string) {
    this.run("DELETE FROM native_action_events WHERE delivery_id = ?", deliveryId);
  }

  private get(sql: string, ...args: SQLInputValue[]) { return this.events.db.prepare(sql).get(...args); }
  private run(sql: string, ...args: SQLInputValue[]) { return this.events.db.prepare(sql).run(...args).changes; }

  admit(intent: RouteIntent, workspace: string): Transaction {
    return this.events.atomic(() => {
      const envelope = intent.envelope;
      if (!envelope) throw new Error("missing_dispatch_envelope");
      const { transactionId, requestId, role } = envelope;
      const session = randomUUID();
      const inserted = this.run(`INSERT INTO transactions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatch', 'queued',
        1, NULL, ?, ?, 1, ?, ?, NULL, NULL, ?, NULL, ?, 0, ?) ON CONFLICT DO NOTHING`, transactionId, requestId,
      JSON.stringify(envelope), intent.ref.repository.fullName.toLowerCase(), intent.ref.repository.id, envelope.object.kind,
      envelope.object.number, "headSha" in envelope.object ? envelope.object.headSha : null, JSON.stringify(intent.state),
      role, session, workspace, session, this.events.cursor().persisted, envelope.description, this.now());
      if (inserted) this.updateLedger(transactionId);
      const tx = this.transaction(transactionId);
      if (!tx || tx.requestId !== requestId || JSON.stringify(tx.envelope) !== JSON.stringify(envelope)) {
        throw new Error("dispatch_request_conflict");
      }
      return tx;
    });
  }

  transaction(id: string): Transaction | undefined {
    const row = this.get("SELECT * FROM transactions WHERE transactionId = ?", id);
    if (!row) return;
    const envelope = decode<DispatchEnvelope>(row.envelope);
    return { ...row, envelope, observed: decode(row.observed),
      ref: { repository: { id: row.repository_id as number, fullName: row.repository as string },
        object: { kind: envelope.object.kind, number: envelope.object.number } } } as Transaction;
  }

  active(): Transaction[] {
    return this.events.db.prepare("SELECT transactionId FROM active_ledger ORDER BY rowid").all()
      .map(({ transactionId }) => this.transaction(transactionId as string)!);
  }

  private updateLedger(id: string): void {
    const tx = this.transaction(id)!;
    if (tx.status === "completed") this.run("DELETE FROM active_ledger WHERE transactionId = ?", id);
    else this.run(`INSERT INTO active_ledger VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(transactionId) DO UPDATE SET
      phase = excluded.phase, status = excluded.status, waiting_reason = excluded.waiting_reason, summary = excluded.summary,
      session_binding = excluded.session_binding, version = excluded.version, updated_at = excluded.updated_at`,
    id, tx.phase, tx.status, tx.waitingReason, tx.summary, JSON.stringify({ role: tx.role, sessionId: tx.sessionId,
      generation: tx.generation, workspace: tx.workspace, piSession: tx.piSession, terminal: tx.terminal, terminalName: tx.terminalName,
      review: this.get(`SELECT sessionId, terminal, pr_number FROM transaction_review_sessions WHERE transactionId = ? AND generation = ?`, id, tx.generation) ?? null }), tx.version, this.now());
    this.run("UPDATE ledger_revision SET version = version + 1");
  }

  static readLedger(db: DatabaseSync) {
    const version = db.prepare("SELECT version FROM ledger_revision").get()!.version as number;
    const entries = db.prepare("SELECT * FROM active_ledger ORDER BY rowid").all() as LedgerEntry[];
    return { version, entries };
  }

  ledger() { return DurableStore.readLedger(this.events.db); }

  private currentHour() { return new Date(this.now()).toISOString().slice(0, 13) + ":00:00Z"; }

  touchBucket() {
    const hour = this.currentHour();
    this.run("INSERT INTO hourly_buckets VALUES (?, NULL, 0, ?) ON CONFLICT(hour) DO NOTHING", hour, this.now());
    return hour;
  }

  bucketsToRefresh(): string[] {
    return this.events.db.prepare(`SELECT hour FROM hourly_buckets WHERE conversation_id IS NULL OR
      (hour = ? AND ledger_version < (SELECT version FROM ledger_revision)) ORDER BY hour`).all(this.currentHour())
      .map(({ hour }) => hour as string);
  }

  bindBucket(hour: string, conversation: number, ledgerVersion: number) {
    this.run(`UPDATE hourly_buckets SET conversation_id = ?, ledger_version = max(ledger_version, ?)
      WHERE hour = ? AND (conversation_id IS NULL OR conversation_id = ?)`, conversation, ledgerVersion, hour, conversation);
  }

  phase(tx: Transaction, phase: string, status: Status, summary: string, checkpoint: string | null, reason: string | null) {
    const changed = this.run(`UPDATE transactions SET phase = ?, status = ?, summary = ?, checkpoint = ?, waitingReason = ?,
      version = version + 1, updated_at = ? WHERE transactionId = ? AND version = ? AND status <> 'completed'`,
    phase, status, summary, checkpoint, reason, this.now(), tx.transactionId, tx.version);
    if (!changed) throw new DurableError(409, "transaction_changed");
    if (status === "completed") {
      this.run(`UPDATE approvals SET invalidated = 'transaction_completed', version = version + 1 WHERE transactionId = ?
        AND receipt IS NULL AND invalidated IS NULL`, tx.transactionId);
      this.run(`DELETE FROM event_reviews WHERE transactionId = ? AND status = 'claimed' AND reviewKey IN
        (SELECT reviewKey FROM transaction_review_claims WHERE transactionId = ?)`, tx.transactionId, tx.transactionId);
      this.run(`DELETE FROM transaction_review_claims WHERE transactionId = ? AND NOT EXISTS
        (SELECT 1 FROM event_reviews WHERE event_reviews.reviewKey = transaction_review_claims.reviewKey)`, tx.transactionId);
      this.run("DELETE FROM transaction_review_sessions WHERE transactionId = ?", tx.transactionId);
      this.run("DELETE FROM transaction_leases WHERE transactionId = ?", tx.transactionId);
      this.run(`UPDATE event_subscriptions SET state = 'inactive', deactivationSequence = ?, deactivationPosition = ?,
        replayPending = 0 WHERE transactionId = ? AND state = 'active'`, this.events.cursor().persisted, this.events.inboxPosition(), tx.transactionId);
      this.run(`UPDATE event_deliveries SET stale = 1, updated_at = ?
        WHERE transactionId = ? AND receipt IS NULL AND stale = 0`, new Date(this.now()).toISOString(), tx.transactionId);
    }
    this.updateLedger(tx.transactionId);
    return { version: tx.version + 1, phase, status };
  }

  claim(tx: Transaction, owner: string): boolean {
    return this.events.atomic(() => {
      const current = this.transaction(tx.transactionId);
      if (!current || current.generation !== tx.generation || current.status === "completed") return false;
      const now = this.now();
      const own = this.get("SELECT owner, lease_until FROM transaction_leases WHERE transactionId = ?", tx.transactionId);
      if (own && (own.lease_until as number) > now) return own.owner === owner;
      if (current.status !== "waiting-approval" && !this.executionSlotAvailable(tx.transactionId)) return false;
      return !!this.run(`INSERT INTO transaction_leases VALUES (?, ?, ?, ?, ?) ON CONFLICT(transactionId) DO UPDATE SET
        owner = excluded.owner, generation = excluded.generation, lease_until = excluded.lease_until,
        heartbeat_at = excluded.heartbeat_at`, tx.transactionId, owner, tx.generation, now + this.leaseMs, now);
    });
  }

  executionSlotAvailable(id: string) {
    const row = this.get(`SELECT count(*) AS n FROM transaction_leases JOIN transactions USING(transactionId)
      WHERE lease_until > ? AND transactions.status <> 'waiting-approval' AND transactionId <> ?`, this.now(), id)!;
    return Number(row.n) < this.maxConcurrent;
  }

  lease(tx: Target) {
    return this.get("SELECT owner, lease_until FROM transaction_leases WHERE transactionId = ? AND generation = ?",
      tx.transactionId, tx.generation) as { owner: string; lease_until: number } | undefined;
  }

  renew(tx: Target): number {
    const now = this.now();
    if (!this.run(`UPDATE transaction_leases SET heartbeat_at = ?, lease_until = ? WHERE transactionId = ? AND generation = ?
      AND (lease_until > ? OR (SELECT status FROM transactions WHERE transactionId = ?) = 'waiting-approval'
        OR (SELECT count(*) FROM transaction_leases JOIN transactions USING(transactionId)
          WHERE lease_until > ? AND transactions.status <> 'waiting-approval') < ?)`,
    now, now + this.leaseMs, tx.transactionId, tx.generation, now, tx.transactionId, now, this.maxConcurrent)) {
      throw new DurableError(409, "lease_unavailable");
    }
    return now + this.leaseMs;
  }

  retryBlocked(tx: Transaction, evidence: string, reconciled: ReadonlyMap<string, string>,
    actor: string, reviews: ReviewReconciliation[]) {
    this.events.atomic(() => {
      const current = this.transaction(tx.transactionId);
      if (!current || current.status !== "waiting-human" || tx.version !== current.version || tx.generation !== current.generation) {
        throw new DurableError(409, "transaction_changed");
      }
      for (const [key, receipt] of reconciled) {
        const effect = this.effect(key);
        if (!effect || effect.transactionId !== tx.transactionId || effect.receipt || effect.kind !== "work" && effect.kind !== "runner-launch") {
          throw new DurableError(409, "recovery_effect_mismatch");
        }
        this.finishEffect(key, receipt);
      }
      for (const { key, reviewKey, result } of reviews) {
        const pending = this.pendingReviewPublication(tx.transactionId, key);
        if (!pending || pending.reviewKey !== reviewKey || pending.generation !== tx.generation) {
          throw new DurableError(409, "recovery_effect_mismatch");
        }
        if (result === "absent") {
          this.run("DELETE FROM transaction_review_claims WHERE reviewKey = ?", reviewKey);
          this.run("DELETE FROM event_reviews WHERE reviewKey = ? AND transactionId = ? AND status = 'publishing'", reviewKey, tx.transactionId);
        } else this.events.finishReview(reviewKey, result);
        this.finishEffect(key, JSON.stringify(result === "absent" ? { released: true } : result));
      }
      this.run("INSERT INTO transaction_recovery_audit VALUES (?, ?, ?, ?, ?, ?)", current.transactionId, current.version,
        current.generation, JSON.stringify({ phase: current.phase, status: current.status, reason: current.waitingReason,
          checkpoint: current.checkpoint, terminal: current.terminal }), JSON.stringify({ actor, evidence, reconciled: [...reconciled], reviews }), this.now());
      const status = this.pendingApproval(current.transactionId) || this.readyApprovals(current.transactionId).length ? "waiting-approval" :
        current.terminal ? "running" : "queued";
      if (status !== "waiting-approval" && !this.executionSlotAvailable(current.transactionId)) throw new DurableError(409, "lease_unavailable");
      this.phase(current, "重新核验恢复", status, current.summary, current.checkpoint, null);
      this.defer(current.transactionId, 0);
    });
  }

  recordRunnerCrash(tx: Transaction, owner: string, exitCode: number): "deferred" | "blocked" | "already-recorded" {
    return this.events.atomic(() => {
      const current = this.transaction(tx.transactionId);
      const lease = this.lease(tx);
      if (!current?.terminal || !current.terminalName || current.version !== tx.version || current.generation !== tx.generation ||
        lease?.owner !== owner || lease.lease_until <= this.now()) throw new DurableError(409, "transaction_changed");
      const id = current.transactionId;
      const key = stableKey("runner-crash", id, current.terminalName);
      if (!this.beginEffect(key, id, "runner-crash", current.terminalName)) return "already-recorded";

      // A recovered or resumed Pi session can span several hc launches in the same generation.
      const launch = this.get(`SELECT rowid, CASE WHEN json_valid(receipt) THEN json_extract(receipt, '$.boundVersion') END AS boundVersion
        FROM transaction_effects WHERE transactionId = ? AND kind = 'runner-launch' AND target = ?`, id, current.terminalName);
      const previousLaunch = launch && this.get(`SELECT target FROM transaction_effects WHERE transactionId = ? AND kind = 'runner-launch'
        AND rowid < ? ORDER BY rowid DESC LIMIT 1`, id, launch.rowid as number);
      const previousReceipt = previousLaunch && this.effect(stableKey("runner-crash", id, previousLaunch.target as string))?.receipt;
      const previous = previousReceipt ? decode<RunnerCrashReceipt>(previousReceipt) : undefined;
      const lastRetry = this.get("SELECT max(version) AS version FROM transaction_recovery_audit WHERE transactionId = ?", id);
      const boundVersion = launch?.boundVersion;
      // Binding the next terminal and each generation handoff advance the version once. Any further
      // advance between the prior crash and this binding means progress was committed during recovery.
      const priorStreak = previous && previous.version > Number(lastRetry?.version ?? 0) &&
        boundVersion === previous.version + 1 + (current.generation - previous.generation) ? previous.consecutiveCrashes : 0;
      // Older databases recorded just the terminal address. Count their first observed crash conservatively.
      const consecutiveCrashes = typeof boundVersion !== "number" || current.version === boundVersion ? priorStreak + 1 : 0;
      this.finishEffect(key, JSON.stringify({ exitCode, generation: current.generation, version: current.version,
        terminal: current.terminal, consecutiveCrashes } satisfies RunnerCrashReceipt));

      if (consecutiveCrashes >= 3) {
        const reason = `runner_crash_limit: ${consecutiveCrashes} consecutive exits without progress (exit_code: ${exitCode}, terminal: ${current.terminal})`;
        this.phase(current, "等待恢复", "waiting-human", current.summary, current.checkpoint, reason);
        return "blocked";
      }
      this.defer(id, this.now() + (consecutiveCrashes === 2 ? 10_000 : 5_000));
      return "deferred";
    });
  }

  defer(id: string, until: number) { this.run("UPDATE transactions SET nextProbe = ? WHERE transactionId = ?", until, id); }

  release(id: string, owner: string) { this.run("DELETE FROM transaction_leases WHERE transactionId = ? AND owner = ?", id, owner); }

  isWorkerCapabilityDigest(hash: Uint8Array): boolean {
    return !!this.get("SELECT 1 FROM transaction_capabilities WHERE digest = ?", hash);
  }

  issueToken(tx: Target, scopes: readonly Scope[] = callbackScopes): string {
    const token = `dcb_cap_${randomBytes(32).toString("base64url")}`;
    this.run(`INSERT INTO transaction_capabilities VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(transactionId, generation, role, sessionId)
      DO UPDATE SET digest = excluded.digest, scopes = excluded.scopes`, tx.transactionId, tx.generation, tx.role,
    tx.sessionId, digest(token), JSON.stringify(scopes));
    return token;
  }

  reviewTarget(tx: Transaction, sessionId: string) {
    return this.get(`SELECT terminal, pr_number FROM transaction_review_sessions WHERE transactionId = ? AND generation = ? AND sessionId = ?`,
      tx.transactionId, tx.generation, sessionId) as { terminal: string | null; pr_number: number } | undefined;
  }

  bindReviewSession(tx: Transaction, sessionId: string, number: number, terminal: string | null) {
    return this.events.atomic(() => {
      const current = this.transaction(tx.transactionId);
      if (!current || current.version !== tx.version || current.generation !== tx.generation || current.role !== "execution" ||
        current.status !== "running") throw new DurableError(409, "transaction_changed");
      if (!this.run("INSERT INTO transaction_review_sessions VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
        tx.transactionId, tx.generation, sessionId, terminal, number)) throw new DurableError(409, "review_session_bound");
      const binding: Target = { transactionId: tx.transactionId, generation: tx.generation, role: "review", sessionId };
      this.phase(current, current.phase, current.status, current.summary, current.checkpoint, current.waitingReason);
      return { binding, token: this.issueToken(binding, ["phase", "subscriptions", "deliveries/ack"]) };
    });
  }

  pendingReviewPublication(id: string, key: string) {
    return this.get(`SELECT event_reviews.reviewKey, repositoryId, prNumber, headSha, sessionId, generation
      FROM transaction_effects AS effect JOIN event_reviews ON event_reviews.reviewKey IN (effect.target, effect.key)
      JOIN transaction_review_claims USING(reviewKey)
      WHERE effect.key = ? AND effect.transactionId = ? AND effect.kind = 'review-publication' AND effect.receipt IS NULL
      AND event_reviews.transactionId = effect.transactionId AND event_reviews.status = 'publishing'
      AND transaction_review_claims.transactionId = effect.transactionId`, key, id) as
      (ReviewRef & { reviewKey: string; sessionId: string; generation: number }) | undefined;
  }

  reviewClaim(ref: ReviewRef, tx: Transaction, operation: "claim" | "begin" | "receipt", requestId: string, reviewId?: number) {
    const claim = operation === "claim" ? this.events.claimReview(ref, tx.transactionId) : this.events.review(ref);
    if (!claim) throw new DurableError(409, "review_claim_required");
    if (claim.status === "published") return { status: "published", reviewKey: claim.reviewKey, receipt: decode(claim.receipt) };
    if (claim.transactionId !== tx.transactionId) return { status: "pending", reviewKey: claim.reviewKey };
    if (tx.role !== "review" || tx.status !== "running") throw new DurableError(403, "review_session_required");
    if (operation === "claim" && claim.status === "claimed") this.run(`INSERT INTO transaction_review_claims VALUES (?, ?, ?, ?)
      ON CONFLICT DO NOTHING`, claim.reviewKey, tx.transactionId, tx.sessionId, tx.generation);
    const binding = this.get(`SELECT 1 FROM transaction_review_claims WHERE reviewKey = ? AND transactionId = ?
      AND sessionId = ? AND generation = ?`, claim.reviewKey, tx.transactionId, tx.sessionId, tx.generation);
    if (!binding) return { status: "pending", reviewKey: claim.reviewKey };
    if (operation === "begin" && claim.status === "claimed") {
      this.events.markPublishing(claim.reviewKey);
      const publicationId = stableKey("review-publication", claim.reviewKey, tx.transactionId, requestId);
      this.beginEffect(publicationId, tx.transactionId, "review-publication", claim.reviewKey);
      return { status: "publish", reviewKey: claim.reviewKey, publicationId };
    }
    if (operation === "receipt" && claim.status === "publishing" && reviewId !== undefined) {
      const receipt = { reviewId };
      const effect = this.get(`SELECT key FROM transaction_effects WHERE transactionId = ? AND kind = 'review-publication'
        AND receipt IS NULL AND (target = ? OR key = ?)`, tx.transactionId, claim.reviewKey, claim.reviewKey);
      if (!effect) throw new DurableError(409, "review_publication_missing");
      this.events.finishReview(claim.reviewKey, receipt);
      this.finishEffect(effect.key as string, JSON.stringify(receipt));
      return { status: "published", reviewKey: claim.reviewKey, receipt };
    }
    return { status: claim.status === "claimed" ? "claimed" : "pending", reviewKey: claim.reviewKey };
  }

  authenticate(binding: Target, token: string, scope: Scope): Transaction {
    const row = this.get(`SELECT digest, scopes FROM transaction_capabilities WHERE transactionId = ? AND generation = ?
      AND role = ? AND sessionId = ?`, binding.transactionId, binding.generation, binding.role, binding.sessionId);
    const matches = timingSafeEqual(digest(token), row ? row.digest as Uint8Array : noToken);
    const tx = this.transaction(binding.transactionId);
    const primary = tx?.role === binding.role && tx.sessionId === binding.sessionId;
    const secondary = tx?.role === "execution" && binding.role === "review" && this.reviewTarget(tx, binding.sessionId);
    if (!matches || !row || !tx || tx.generation !== binding.generation || !primary && !secondary) {
      throw new DurableError(401, "invalid_capability");
    }
    if (!decode<Scope[]>(row.scopes).includes(scope)) throw new DurableError(403, "invalid_scope");
    return { ...tx, ...binding };
  }

  hasCallback(id: string, requestId: string): boolean {
    return !!this.get("SELECT 1 FROM callback_receipts WHERE transactionId = ? AND requestId = ?", id, requestId);
  }

  callback(binding: Target, token: string, scope: Scope, requestId: string, canonicalPayload: string, apply: (tx: Transaction) => unknown) {
    return this.events.atomic(() => {
      const tx = this.authenticate(binding, token, scope);
      const hash = stableKey(scope, canonicalPayload);
      const prior = this.get("SELECT digest, receipt FROM callback_receipts WHERE transactionId = ? AND requestId = ?", tx.transactionId, requestId);
      if (prior) {
        if (prior.digest !== hash) throw new DurableError(409, "callback_request_conflict");
        const receipt = decode<Record<string, unknown>>(prior.receipt);
        if (receipt.status === "publish") {
          const key = (receipt.publicationId ?? receipt.reviewKey) as string;
          if (!this.pendingReviewPublication(tx.transactionId, key)) throw new DurableError(409, "review_publication_settled");
        }
        this.touchBucket();
        return receipt;
      }
      if (tx.status === "completed" || tx.status === "waiting-human") throw new DurableError(409, "transaction_not_running");
      if (scope !== "heartbeat" && (this.lease(tx)?.lease_until ?? 0) <= this.now()) throw new DurableError(409, "lease_unavailable");
      const receipt = apply(tx);
      this.run("INSERT INTO callback_receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?)", tx.transactionId, requestId, hash,
        tx.role, tx.sessionId, tx.generation, JSON.stringify(receipt), this.now());
      this.touchBucket();
      return receipt;
    });
  }

  handoff(tx: Transaction): Transaction {
    return this.events.atomic(() => {
      const session = randomUUID();
      const generation = tx.generation + 1;
      if (!this.run(`UPDATE transactions SET generation = ?, sessionId = ?, piSession = ?, terminal = NULL, terminalName = NULL,
        version = version + 1, nextProbe = 0, updated_at = ? WHERE transactionId = ? AND version = ? AND generation = ?`,
      generation, session, session, this.now(), tx.transactionId, tx.version, tx.generation)) throw new DurableError(409, "transaction_changed");
      const id = tx.transactionId;
      this.run("DELETE FROM transaction_capabilities WHERE transactionId = ? AND generation = ?", id, tx.generation);
      this.run("DELETE FROM transaction_review_sessions WHERE transactionId = ? AND generation = ?", id, tx.generation);
      this.run(`UPDATE event_subscriptions SET state = 'inactive', deactivationSequence = ?, deactivationPosition = ?, replayPending = 0
        WHERE transactionId = ? AND generation = ? AND role <> ? AND state = 'active'`,
        this.events.cursor().persisted, this.events.inboxPosition(), id, tx.generation, tx.role);
      const timestamp = new Date(this.now()).toISOString();
      this.run(`UPDATE event_deliveries SET stale = 1, updated_at = ? WHERE transactionId = ? AND receipt IS NULL AND stale = 0
        AND json_extract(payload, '$.role') <> ?`, timestamp, id, tx.role);
      this.run(`DELETE FROM transaction_review_claims WHERE transactionId = ? AND generation = ? AND EXISTS
        (SELECT 1 FROM event_reviews WHERE event_reviews.reviewKey = transaction_review_claims.reviewKey AND status = 'claimed')`, id, tx.generation);
      this.run("UPDATE transaction_leases SET generation = ? WHERE transactionId = ? AND generation = ?", generation, id, tx.generation);
      this.run(`UPDATE event_subscriptions SET sessionId = ?, generation = ? WHERE transactionId = ?
        AND role = ? AND sessionId = ? AND generation = ?`, session, generation, id, tx.role, tx.sessionId, tx.generation);
      this.run(`UPDATE event_deliveries SET payload = json_set(payload, '$.sessionId', ?, '$.generation', ?), updated_at = ?
        WHERE transactionId = ? AND receipt IS NULL AND json_extract(payload, '$.role') = ?
        AND json_extract(payload, '$.sessionId') = ? AND json_extract(payload, '$.generation') = ?`,
      session, generation, timestamp, id, tx.role, tx.sessionId, tx.generation);
      this.run("UPDATE approvals SET generation = ? WHERE transactionId = ? AND generation = ?", generation, id, tx.generation);
      this.updateLedger(id);
      return this.transaction(id)!;
    });
  }

  bindTerminal(tx: Transaction, terminal: string, name: string): void {
    this.run(`UPDATE transactions SET terminal = ?, terminalName = ?, status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
      version = version + 1, updated_at = ? WHERE transactionId = ? AND generation = ? AND status <> 'completed'`,
    terminal, name, this.now(), tx.transactionId, tx.generation);
    this.updateLedger(tx.transactionId);
  }

  effect(key: string): Effect | undefined {
    return this.get("SELECT * FROM transaction_effects WHERE key = ?", key) as Effect | undefined;
  }

  beginEffect(key: string, id: string | null, kind: string, target: string, summary: string | null = null): boolean {
    return !!this.run(`INSERT INTO transaction_effects (key, transactionId, kind, target, created_at, message_summary)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, key, id, kind, target, this.now(), summary);
  }

  recordDiscordEffect(key: string, receipt: string, mapping: DiscordMapping, transactionId: string | null, summary?: string | null) {
    this.events.atomic(() => {
      const { channel_id, message_id, thread_id } = mapping;
      this.mapMessage(key, channel_id, message_id, thread_id);
      this.run(`UPDATE transaction_effects SET receipt = ?, transactionId = coalesce(transactionId, ?),
        message_summary = CASE WHEN ? THEN ? ELSE message_summary END WHERE key = ? AND receipt IS NULL`,
      receipt, transactionId, Number(summary !== undefined), summary ?? null, key);
    });
  }

  finishEffect(key: string, receipt: string): void {
    this.run("UPDATE transaction_effects SET receipt = ? WHERE key = ? AND receipt IS NULL", receipt, key);
  }

  hasWorkEvidence(id: string): boolean {
    return !!this.get(`SELECT 1 FROM transaction_effects WHERE transactionId = ? AND kind = 'work'`, id);
  }

  unresolvedEffects(id: string): Effect[] {
    // Discord presentation reconciles its own intents independently of worker recovery and completion.
    return this.events.db.prepare(`SELECT * FROM transaction_effects WHERE transactionId = ? AND receipt IS NULL
      AND kind NOT IN ('discord-send', 'discord-edit', 'discord-thread', 'discord-approval-view')`).all(id) as Effect[];
  }

  mapping(key: string) {
    return this.get("SELECT * FROM discord_message_mappings WHERE key = ?", key) as DiscordMapping | undefined;
  }

  isDiscordThread(id: string) {
    return !!this.get(`SELECT 1 FROM discord_message_mappings WHERE thread_id = ? AND key LIKE 'daily-thread:%'`, id);
  }

  mapMessage(key: string, channel: string, message: string, thread: string | null = null) {
    this.run("INSERT INTO discord_message_mappings VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", key, channel, message, thread);
  }

  openApproval(tx: Transaction, requestId: string, scope: Approval["scope"], question: string, group: string, live: ObjectState) {
    if (this.pendingApproval(tx.transactionId) || this.readyApprovals(tx.transactionId).length) {
      throw new DurableError(409, "approval_already_open");
    }
    const approvalId = stableKey("approval", tx.transactionId, requestId);
    this.run("INSERT INTO approvals VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, NULL, NULL, NULL)", approvalId, tx.transactionId,
      tx.generation, scope, question, group, approvalFingerprint(live), this.now());
    this.phase(tx, "等待审批", "waiting-approval", tx.summary, tx.checkpoint, question);
    return { approvalId, version: 1 };
  }

  presentationApprovals(): Approval[] {
    return this.events.db.prepare(`SELECT approvals.* FROM approvals WHERE NOT EXISTS (
      SELECT 1 FROM transaction_effects WHERE key = 'approval-view:' || approvalId || ':' || version AND receipt IS NOT NULL
    ) ORDER BY approvals.rowid`).all().map((row) => this.readApproval(row)!);
  }

  private readApproval(row: Record<string, unknown> | undefined): Approval | undefined {
    return row && { ...row, receipt: row.receipt === null ? null : decode<ApprovalReply>(row.receipt) } as Approval | undefined;
  }

  approval(id: string) { return this.readApproval(this.get("SELECT * FROM approvals WHERE approvalId = ?", id)); }

  pendingApproval(id: string) {
    return this.readApproval(this.get("SELECT * FROM approvals WHERE transactionId = ? AND receipt IS NULL AND invalidated IS NULL", id));
  }

  objectApprovals(ref: ObjectRef): Approval[] {
    return this.events.db.prepare(`SELECT approvals.* FROM approvals JOIN transactions USING(transactionId)
      WHERE repository_id = ? AND repository = ? AND object_kind = ? AND object_number = ? AND invalidated IS NULL
      AND transactions.status <> 'completed' ORDER BY approvals.rowid`).all(ref.repository.id, ref.repository.fullName.toLowerCase(),
    ref.object.kind, ref.object.number).map((row) => this.readApproval(row)!);
  }

  recordDecision(approval: Approval, reply: ApprovalReply) {
    const current = this.approval(approval.approvalId)!;
    if (current.invalidated || current.generation !== approval.generation ||
      (current.version !== approval.version && !(current.receipt && current.version === approval.version + 1))) {
      throw new DurableError(409, "approval_changed");
    }
    const receipt = current.receipt ?? reply;
    if (!current.receipt) {
      this.run(`UPDATE approvals SET receipt = ?, version = version + 1 WHERE approvalId = ? AND version = ?
        AND receipt IS NULL AND invalidated IS NULL`, JSON.stringify(reply), approval.approvalId, approval.version);
    }
    const conflict = receipt.decision !== reply.decision;
    this.run(`INSERT INTO approval_audit (approvalId, evidence, reply, outcome, created_at, transactionId)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, current.approvalId, reply.evidence, JSON.stringify(reply),
    conflict ? "conflict" : current.receipt ? "duplicate" : "accepted", this.now(), current.transactionId);
    return { receipt, conflict };
  }

  invalidate(approval: Approval, reason: string) {
    if (!this.run(`UPDATE approvals SET invalidated = ?, version = version + 1 WHERE approvalId = ?
      AND version = ? AND invalidated IS NULL`, reason, approval.approvalId, approval.version)) return false;
    const original = stableKey("approval-delivery", approval.approvalId);
    const revoke = stableKey("approval-revocation", approval.approvalId);
    this.beginEffect(revoke, approval.transactionId, "approval-revocation", approval.approvalId);
    this.finishEffect(original, JSON.stringify({ supersededBy: revoke }));
    return true;
  }

  readyApprovals(id: string): Approval[] {
    return this.events.db.prepare(`SELECT * FROM approvals WHERE transactionId = ? AND receipt IS NOT NULL AND consumed_at IS NULL
      ORDER BY rowid`).all(id).map((row) => this.readApproval(row)!);
  }

  consume(tx: Transaction, approval: Approval) {
    return this.events.atomic(() => {
      const key = stableKey("approval-delivery", approval.approvalId);
      if (!this.run(`UPDATE approvals SET consumed_at = ? WHERE approvalId = ? AND consumed_at IS NULL AND receipt IS NOT NULL`,
        this.now(), approval.approvalId)) return;
      if (!this.approval(approval.approvalId)!.invalidated) this.beginEffect(key, tx.transactionId, "approval-delivery", approval.approvalId);
      this.phase(tx, tx.phase, "running", tx.summary, tx.checkpoint, null);
      return key;
    });
  }
}
