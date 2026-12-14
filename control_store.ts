import { ObjectGraphStore } from "./object_graph.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactObject, redactOutbound } from "./text_redact.ts";

export const workIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const terminalWorkStatuses = ["done", "stopped", "handed_off", "failed"] as const;
export const activeWorkStatuses = ["running", "blocked"] as const;
export const sleepableWorkStatuses = ["idle_warm", "hibernated"] as const;
export const unsettledWorkStatuses = [...activeWorkStatuses, ...sleepableWorkStatuses] as const;
export const bucketStatuses = ["active", "closed"] as const;
export const stepDeliveryStates = ["pending", "sent", "settled", "failed"] as const;
export const stepOutcomeStatuses = ["completed", "blocked", "failed"] as const;
export const handoffEventKinds = [
  "step_completed",
  "gate_opened",
  "gate_decided",
  "step_failed",
  "lease_closed",
  "late_github_event",
  "github_digest",
] as const;
export const gateStatuses = ["open", "approved", "rejected", "expired", "superseded"] as const;
export const effectStatuses = ["pending", "committed", "unknown", "failed", "reconciled"] as const;
export const frictionKinds = ["manual_correction", "forced_handoff", "work_timeout", "herdr_dead", "gate_rejected",
  "unknown_effect", "watchdog_alert", "relay_stalled"] as const;

export type WorkStatus = typeof terminalWorkStatuses[number] | typeof activeWorkStatuses[number];
export type LeaseStatus = WorkStatus | typeof sleepableWorkStatuses[number];
export type TerminalWorkStatus = typeof terminalWorkStatuses[number];
export type BucketStatus = typeof bucketStatuses[number];
export type StepDeliveryState = typeof stepDeliveryStates[number];
export type StepOutcomeStatus = typeof stepOutcomeStatuses[number];
export type HandoffEventKind = typeof handoffEventKinds[number];
export type GateStatus = typeof gateStatuses[number];
export type EffectStatus = typeof effectStatuses[number];
export type FrictionKind = typeof frictionKinds[number];

export type WorkMode = "coding" | "review" | "research";
export interface WorkRecord {
  mode: WorkMode;
  workId: string;
  repo: string;
  channelId: string;
  threadId: string | null;
  requesterId: string | null;
  objective: string;
  status: LeaseStatus;
  herdrAddress: string | null;
  worktreePath: string | null;
  branchName: string | null;
  taskPath: string | null;
  receiptPath: string | null;
  sessionPath: string | null;
  piSessionId: string | null;
  currentStepSeq: number;
  consumedStepSeq: number;
  lastProjectedTurnSeq: number;
  idleSinceAt: string | null;
  hibernatedAt: string | null;
  lastCardMessageId: string | null;
  lastCardStepSeq: number | null;
  summary: string | null;
  errorReason: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface ChannelBucketRecord {
  bucketId: string;
  channelId: string;
  repo: string | null;
  bucketDate: string;
  status: BucketStatus;
  prevBucketId: string | null;
  carryoverSummary: string | null;
  closingSummary: string | null;
  lastTurnSeq: number;
  openedAt: string;
  closedAt: string | null;
}

export interface BucketTurnRecord {
  turnSeq: number;
  bucketId: string;
  channelId: string;
  repo: string | null;
  discordMessageId: string;
  actorId: string;
  promptRedacted: string;
  replyRedacted: string | null;
  linkedWorkId: string | null;
  createdAt: string;
}

export interface BucketHistoryMatch extends BucketTurnRecord {
  bucketDate: string;
}

export const deliveryReadinessValues = ["local_unpushed", "pushed_no_pr", "pr_open", "ready_to_close"] as const;
export type DeliveryReadiness = typeof deliveryReadinessValues[number];
export type LinkedObject = { kind: "issue" | "pull_request"; number: number; relation: string };
export type CloseDisposition = "complete_clean" | "handoff_preserve" | "discard_unpushed";
export type CloseActor = { actorId: string; triggerSource: "button" | "slash_command" | "tool" | "auto" };

export interface WorkStepRecord {
  workId: string;
  stepSeq: number;
  intentRedacted: string;
  contextPath: string;
  receiptPath: string;
  deliveryState: StepDeliveryState;
  outcomeStatus: StepOutcomeStatus | null;
  summaryRedacted: string | null;
  artifactsJson: string | null;
  deliveryReadiness: DeliveryReadiness | null;
  pendingActions: string[];
  linkedObjects: LinkedObject[];
  createdAt: string;
  settledAt: string | null;
}

export interface HandoffEventRecord {
  handoffSeq: number;
  channelId: string;
  repo: string | null;
  workId: string | null;
  stepSeq: number | null;
  kind: HandoffEventKind;
  payloadRedacted: string;
  createdAt: string;
}

export interface PendingResume {
  gateId: string;
  text: string;
  receiptHash: string | null;
}

export type GateDecision = "approved" | "rejected";
export type GateOption = string | { label: string; decision: GateDecision; description?: string; action?: string; tradeoff?: string };
export interface GateDetails {
  background?: string;
  impact?: string;
  recommendation?: string;
  refs?: readonly string[];
}

export interface ChannelThreadRecord {
  threadId: string;
  parentChannelId: string;
  repo: string;
  sourceKind: "step" | "gate";
  sourceMessageId: string;
  workId: string | null;
  stepSeq: number | null;
  gateId: string | null;
  title: string;
  seedContextRedacted: string;
  seededChunkCount: number;
  createdBy: string;
  createdAt: string;
}

function gateHash(kind: string, title: string, redactedPayload: string, options: readonly GateOption[] | null, details: GateDetails | null) {
  let payload: unknown = redactedPayload;
  try { payload = JSON.parse(redactedPayload); } catch { /* Opaque text is hashed as-is. */ }
  return sha256(canonicalJson({ kind, title, payload, ...(options && { options }), ...(details && { details }) }));
}

export interface GateRecord {
  gateId: string;
  workId: string;
  channelId: string;
  messageId: string | null;
  kind: string;
  title: string;
  /** Always redacted before it is persisted. */
  redactedPayload: string;
  payloadHash: string;
  contextRef: string | null;
  options: readonly GateOption[] | null;
  details: GateDetails | null;
  status: GateStatus;
  decidedBy: string | null;
  decisionNote: string | null;
  decisionOption: string | null;
  expiresAt: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface EffectRecord {
  effectId: string;
  workId: string;
  kind: string;
  targetRef: string | null;
  approvalRef: string | null;
  payloadHash: string;
  status: EffectStatus;
  receiptJson: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EventCursor {
  consumerId: string;
  deliveryId: string;
  source: string;
  eventType: string;
  repo: string | null;
  cursorValue: string;
  receivedAt: string;
}

export interface FrictionRecord {
  frictionId: string;
  kind: FrictionKind;
  workId: string | null;
  repo: string | null;
  summary: string;
  detailsJson: string | null;
  createdAt: string;
}

export type WorkPatch = Partial<Pick<WorkRecord,
  "herdrAddress" | "worktreePath" | "branchName" | "taskPath" | "receiptPath" | "sessionPath"
  | "piSessionId" | "currentStepSeq" | "consumedStepSeq" | "lastProjectedTurnSeq">>;

/**
 * Computes the 04:00-cutoff daily bucket date (YYYY-MM-DD) in the given IANA timeZone (or system local).
 * Messages between 00:00 and 03:59 belong to the previous calendar day; at/after 04:00 belong to the current day.
 */
export function computeBucketDate(epochMs: number, cutoffHourLocal = 4, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));
  const lookup = (type: string) => Number(parts.find(part => part.type === type)?.value ?? 0);
  const year = lookup("year");
  const month = lookup("month");
  const day = lookup("day");
  const hour = lookup("hour");
  const adjusted = new Date(Date.UTC(year, month - 1, day - (hour < cutoffHourLocal ? 1 : 0)));
  return adjusted.toISOString().slice(0, 10);
}

/** Escapes user-supplied FTS5 query strings into space-joined double-quoted literal phrases. */
export function escapeFts5Query(raw: string): string {
  const sanitized = raw.replace(/[\u0000-\u001f\u007f]/g, " ");
  const tokens = sanitized.trim().split(/\s+/).filter(Boolean);
  return tokens.map(token => `"${token.replaceAll('"', '""')}"`).join(" ");
}

export function isTerminalWorkStatus(status: LeaseStatus): status is TerminalWorkStatus {
  return (terminalWorkStatuses as readonly string[]).includes(status);
}

/** Canonical JSON: object keys sorted recursively, no whitespace. Used for stable payload hashes. */
export function canonicalJson(value: unknown): string {
  const encode = (input: unknown): string => {
    if (input === null || typeof input !== "object") return JSON.stringify(input) ?? "null";
    if (Array.isArray(input)) return `[${input.map(encode).join(",")}]`;
    const entries = Object.entries(input as Record<string, unknown>).filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${encode(child)}`).join(",")}}`;
  };
  return encode(value);
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Serializes every mutation of one work across all holders that share the same instance. */
export class WorkLock {
  private readonly tails = new Map<string, Promise<void>>();

  async withWorkLock<T>(workId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(workId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => next, () => next);
    this.tails.set(workId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(workId) === tail) this.tails.delete(workId);
    }
  }
}

/**
 * Legacy tables removed at cutover. Rows that still matter (cursor, work index, effects) are copied
 * into the core tables first; everything else belonged to the retired v1 transaction runtime.
 */
export const retiredTables = [
  "bucket_entry_fts", "bucket_ledger_insert", "bucket_ledger_update", "bucket_ledger_delete", "bucket_entry_outbox",
  "dialogue_turns", "dialogue_buckets", "dialogue_threads", "bucket_channel_reminders", "hourly_buckets",
  "active_ledger", "ledger_revision", "phase_handoffs", "handoff_presentations", "callback_receipts",
  "transaction_review_sessions", "transaction_review_claims", "transaction_capabilities",
  "event_subscriptions", "event_callback_receipts", "event_deliveries", "event_routes", "event_reviews", "issue_origin_links",
  "transactions", "transaction_leases", "runner_cleanup_queue", "worktree_cleanup_queue", "transaction_sessions",
  "transaction_recovery_audit", "transaction_effects", "approvals", "approval_audit", "native_action_events",
  "presentation_closed_objects", "presentation_pending", "presentation_slots", "discord_message_mappings",
  "discord_dialogue_turns", "work_index", "legacy_effects_retired", "worktree_bindings", "deliveries", "subscriptions",
  "v2_pending_gates", "herdr_pending_gates", "herdr_work_handles",
  "event_cursor", "v2_work_index", "v2_effects",
] as const;

const legacyWorkDisposition: Record<string, TerminalWorkStatus> = { handed_off: "handed_off", stopped: "stopped" };

export interface ControlStoreOptions {
  maxAuxiliaryPerChannel?: number;
  now?: () => number;
  /** Database file name inside the state directory; only test fixtures that own a directory choose another. */
  filename?: string;
  knownSecrets?: () => readonly string[];
  lock?: WorkLock;
}

export class ControlStore {
  readonly db: DatabaseSync;
  readonly lock: WorkLock;
  readonly graph: ObjectGraphStore;
  readonly maxAuxiliaryPerChannel: number;
  private readonly now: () => number;
  private readonly secrets: () => readonly string[];
  private closed = false;

  constructor(stateDir: string, options: ControlStoreOptions = {}) {
    if (!isAbsolute(stateDir)) throw new Error("invalid_state_dir");
    this.now = options.now ?? Date.now;
    this.secrets = options.knownSecrets ?? (() => []);
    this.lock = options.lock ?? new WorkLock();
    this.graph = new ObjectGraphStore(this, this.secrets);
    this.maxAuxiliaryPerChannel = options.maxAuxiliaryPerChannel ?? 2;
    if (!Number.isSafeInteger(this.maxAuxiliaryPerChannel) || this.maxAuxiliaryPerChannel < 0) throw new Error("invalid_auxiliary_limit");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(stateDir, options.filename ?? "events.sqlite3"));
    try {
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
      this.upgradeWorksTableIfNeeded();
      this.atomic(() => this.migrate());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private timestamp() { return new Date(this.now()).toISOString(); }
  private knownSecrets() { return this.secrets(); }

  withWorkLock<T>(workId: string, fn: () => Promise<T>): Promise<T> {
    return this.lock.withWorkLock(workId, fn);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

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

  private tableExists(name: string) {
    return !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
  }

  private columns(table: string) {
    return new Set(this.db.prepare(`PRAGMA table_info("${table}")`).all().map(({ name }) => String(name)));
  }

  private static readonly worksTableSql = `
      CREATE TABLE IF NOT EXISTS works (
        work_id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_id TEXT,
        requester_id TEXT,
        objective TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'blocked', 'idle_warm', 'hibernated', 'done', 'stopped', 'handed_off', 'failed')),
        herdr_address TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        task_path TEXT,
        receipt_path TEXT,
        session_path TEXT,
        pi_session_id TEXT,
        current_step_seq INTEGER NOT NULL DEFAULT 0,
        consumed_step_seq INTEGER NOT NULL DEFAULT 0,
        last_projected_turn_seq INTEGER NOT NULL DEFAULT 0,
        idle_since_at TEXT,
        hibernated_at TEXT,
        last_card_message_id TEXT,
        last_card_step_seq INTEGER,
        summary TEXT,
        error_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS works_status ON works(status, updated_at);
      CREATE INDEX IF NOT EXISTS works_channel ON works(channel_id, status);`;

  /**
   * Rebuilds a pre-#132 `works` table outside the migration transaction so `PRAGMA foreign_keys = OFF`
   * and `PRAGMA legacy_alter_table = ON` take effect and preserve all child foreign-key references.
   */
  private upgradeWorksTableIfNeeded(): void {
    if (!this.tableExists("works")) return;
    const cols = this.columns("works");
    const row = this.db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'works'").get() as { sql: string } | undefined;
    const hasNewCols = cols.has("pi_session_id") && cols.has("current_step_seq") && cols.has("consumed_step_seq")
      && cols.has("last_projected_turn_seq") && cols.has("idle_since_at") && cols.has("hibernated_at");
    const hasNewCheck = Boolean(row?.sql.includes("'idle_warm'") && row?.sql.includes("'hibernated'"));
    if (hasNewCols && hasNewCheck) return;

    this.db.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;");
    try {
      this.atomic(() => {
        this.db.exec('ALTER TABLE "works" RENAME TO "works_pre_132"');
        this.db.exec(ControlStore.worksTableSql);
        this.db.exec(`
          INSERT INTO "works" (
            work_id, repo, channel_id, thread_id, requester_id, objective, status,
            herdr_address, worktree_path, branch_name, task_path, receipt_path, session_path,
            summary, error_reason, created_at, updated_at, finished_at
          )
          SELECT
            work_id, repo, channel_id, thread_id, requester_id, objective, status,
            herdr_address, worktree_path, branch_name, task_path, receipt_path, session_path,
            summary, error_reason, created_at, updated_at, finished_at
          FROM "works_pre_132";
          DROP TABLE "works_pre_132";
        `);
        const fkErrors = this.db.prepare("PRAGMA foreign_key_check").all();
        if (fkErrors.length) throw new Error("foreign_key_check_failed");
      });
    } finally {
      this.db.exec("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;");
    }
  }

  /** Idempotent: safe on an empty directory, a populated v1/v2 database, or a second open of either. */
  private migrate(): void {
    const now = this.timestamp();
    // The v1 effects table shares its name with the core ledger. Move it aside before the core table is created.
    if (this.tableExists("effects") && !this.columns("effects").has("payload_hash")) {
      this.db.exec('ALTER TABLE "effects" RENAME TO "legacy_effects_retired"');
    }
    this.db.exec(ControlStore.worksTableSql);
    const workColumns = this.columns("works");
    if (!workColumns.has("mode")) this.db.exec("ALTER TABLE works ADD COLUMN mode TEXT NOT NULL DEFAULT 'coding' CHECK(mode IN ('coding','review','research'))");
    if (!workColumns.has("is_deployment")) this.db.exec(`
      ALTER TABLE works ADD COLUMN is_deployment INTEGER NOT NULL DEFAULT 0;
      UPDATE works SET is_deployment=1 WHERE work_id LIKE 'deploy-%';
    `);
    const handoffSql = this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='handoff_events'").get()?.sql;
    const upgradeHandoff = handoffSql && !String(handoffSql).includes("'github_digest'");
    if (upgradeHandoff) this.db.exec("ALTER TABLE handoff_events RENAME TO handoff_before_digest; DROP INDEX IF EXISTS handoff_events_channel_seq");
    const backfillLinks = !this.tableExists("object_links");
    this.graph.migrate();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS notification_digests (
        channel_id TEXT NOT NULL, repo TEXT NOT NULL, object_kind TEXT NOT NULL, object_number INTEGER NOT NULL,
        window_id TEXT NOT NULL, discord_message_id TEXT, event_count INTEGER NOT NULL, entries_json TEXT NOT NULL,
        latest_comment_id INTEGER, window_started_at INTEGER NOT NULL, last_event_at INTEGER NOT NULL,
        memory_synced_at INTEGER, status TEXT NOT NULL,
        PRIMARY KEY(channel_id,repo,object_kind,object_number,window_id)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS active_digest ON notification_digests(channel_id,repo,object_kind,object_number) WHERE status='active';
      CREATE TABLE IF NOT EXISTS discord_deliveries (
        delivery_key TEXT PRIMARY KEY, event_id TEXT NOT NULL, channel_id TEXT NOT NULL, message_id TEXT NOT NULL,
        kind TEXT NOT NULL, action TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS delivery_event ON discord_deliveries(event_id);
      CREATE TABLE IF NOT EXISTS github_agent_queue (
        event_id TEXT PRIMARY KEY, object_key TEXT NOT NULL, due_at INTEGER NOT NULL, event_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS agent_object ON github_agent_queue(object_key,due_at);
    `);
    if (!workColumns.has("last_card_message_id")) this.db.exec("ALTER TABLE works ADD COLUMN last_card_message_id TEXT");
    if (!workColumns.has("last_card_step_seq")) this.db.exec("ALTER TABLE works ADD COLUMN last_card_step_seq INTEGER");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channel_threads (
        thread_id TEXT PRIMARY KEY,
        parent_channel_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        source_kind TEXT NOT NULL CHECK (source_kind IN ('step', 'gate')),
        source_message_id TEXT NOT NULL UNIQUE,
        work_id TEXT,
        step_seq INTEGER,
        gate_id TEXT,
        title TEXT NOT NULL,
        seed_context_redacted TEXT NOT NULL,
        seeded_chunk_count INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS channel_threads_parent ON channel_threads(parent_channel_id);
      CREATE TABLE IF NOT EXISTS gates (
        gate_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL REFERENCES works(work_id),
        channel_id TEXT NOT NULL,
        message_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        redacted_payload TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        context_ref TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'approved', 'rejected', 'expired', 'superseded')),
        decided_by TEXT,
        decision_note TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS gates_work_open ON gates(work_id) WHERE status = 'open';
      CREATE TABLE IF NOT EXISTS effects (
        effect_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL REFERENCES works(work_id),
        kind TEXT NOT NULL,
        target_ref TEXT,
        payload_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'unknown', 'failed', 'reconciled')),
        receipt_json TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS effects_unknown ON effects(status) WHERE status = 'unknown';
      CREATE TABLE IF NOT EXISTS event_cursors (
        consumer_id TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        source TEXT NOT NULL,
        event_type TEXT NOT NULL,
        repo TEXT,
        cursor_value TEXT NOT NULL,
        received_at TEXT NOT NULL,
        PRIMARY KEY (consumer_id, delivery_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS frictions (
        friction_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('manual_correction', 'forced_handoff', 'work_timeout', 'herdr_dead', 'gate_rejected',
          'unknown_effect', 'watchdog_alert', 'relay_stalled')),
        work_id TEXT REFERENCES works(work_id),
        repo TEXT,
        summary TEXT NOT NULL,
        details_json TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS frictions_created ON frictions(created_at);
      CREATE TABLE IF NOT EXISTS runtime_meta (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS channel_buckets (
        bucket_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        repo TEXT,
        bucket_date TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'closed')),
        prev_bucket_id TEXT REFERENCES channel_buckets(bucket_id),
        carryover_summary TEXT,
        closing_summary TEXT,
        last_turn_seq INTEGER NOT NULL DEFAULT 0,
        opened_at TEXT NOT NULL,
        closed_at TEXT
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS channel_buckets_one_active ON channel_buckets(channel_id) WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS channel_buckets_repo_date ON channel_buckets(repo, bucket_date DESC);
      CREATE TABLE IF NOT EXISTS bucket_turns (
        turn_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        bucket_id TEXT NOT NULL REFERENCES channel_buckets(bucket_id),
        channel_id TEXT NOT NULL,
        repo TEXT,
        discord_message_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        prompt_redacted TEXT NOT NULL,
        reply_redacted TEXT,
        linked_work_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (channel_id, discord_message_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS bucket_turns_bucket_seq ON bucket_turns(bucket_id, turn_seq ASC);
      CREATE VIRTUAL TABLE IF NOT EXISTS bucket_turns_fts USING fts5(
        prompt_redacted,
        reply_redacted,
        content='bucket_turns',
        content_rowid='turn_seq'
      );
      CREATE TRIGGER IF NOT EXISTS bucket_turns_fts_ai AFTER INSERT ON bucket_turns BEGIN
        INSERT INTO bucket_turns_fts(rowid, prompt_redacted, reply_redacted)
        VALUES (new.turn_seq, new.prompt_redacted, coalesce(new.reply_redacted, ''));
      END;
      CREATE TRIGGER IF NOT EXISTS bucket_turns_fts_au AFTER UPDATE OF prompt_redacted, reply_redacted ON bucket_turns BEGIN
        INSERT INTO bucket_turns_fts(bucket_turns_fts, rowid, prompt_redacted, reply_redacted)
        VALUES ('delete', old.turn_seq, old.prompt_redacted, coalesce(old.reply_redacted, ''));
        INSERT INTO bucket_turns_fts(rowid, prompt_redacted, reply_redacted)
        VALUES (new.turn_seq, new.prompt_redacted, coalesce(new.reply_redacted, ''));
      END;
      CREATE TRIGGER IF NOT EXISTS bucket_turns_fts_ad AFTER DELETE ON bucket_turns BEGIN
        INSERT INTO bucket_turns_fts(bucket_turns_fts, rowid, prompt_redacted, reply_redacted)
        VALUES ('delete', old.turn_seq, old.prompt_redacted, coalesce(old.reply_redacted, ''));
      END;
      CREATE TABLE IF NOT EXISTS work_steps (
        work_id TEXT NOT NULL REFERENCES works(work_id),
        step_seq INTEGER NOT NULL,
        intent_redacted TEXT NOT NULL,
        context_path TEXT NOT NULL,
        receipt_path TEXT NOT NULL,
        delivery_state TEXT NOT NULL CHECK (delivery_state IN ('pending', 'sent', 'settled', 'failed')),
        outcome_status TEXT CHECK (outcome_status IN ('completed', 'blocked', 'failed')),
        summary_redacted TEXT,
        artifacts_json TEXT,
        created_at TEXT NOT NULL,
        settled_at TEXT,
        PRIMARY KEY (work_id, step_seq)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS lease_audit_log (
        audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
        work_id TEXT NOT NULL REFERENCES works(work_id),
        repo TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        action TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        trigger_source TEXT NOT NULL,
        disposition TEXT NOT NULL,
        worktree_state TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS lease_audit_work ON lease_audit_log(work_id, audit_id);
      CREATE TABLE IF NOT EXISTS handoff_events (
        handoff_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_id TEXT NOT NULL,
        repo TEXT,
        work_id TEXT REFERENCES works(work_id),
        step_seq INTEGER,
        kind TEXT NOT NULL CHECK (kind IN ('step_completed', 'gate_opened', 'gate_decided', 'step_failed', 'lease_closed', 'late_github_event', 'github_digest')),
        payload_redacted TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS handoff_events_channel_seq ON handoff_events(channel_id, handoff_seq ASC);
    `);
    if (upgradeHandoff) this.db.exec(`
      INSERT INTO handoff_events (handoff_seq,channel_id,repo,work_id,step_seq,kind,payload_redacted,created_at)
        SELECT handoff_seq,channel_id,repo,work_id,step_seq,kind,payload_redacted,created_at FROM handoff_before_digest;
      DROP TABLE handoff_before_digest;
    `);
    const stepColumns = this.columns("work_steps");
    for (const name of ["delivery_readiness", "pending_actions_json", "linked_objects_json"]) {
      if (!stepColumns.has(name)) this.db.exec(`ALTER TABLE work_steps ADD COLUMN ${name} TEXT`);
    }
    if (!this.columns("gates").has("details_json")) this.db.exec("ALTER TABLE gates ADD COLUMN details_json TEXT");
    if (!this.columns("gates").has("options_json")) this.db.exec("ALTER TABLE gates ADD COLUMN options_json TEXT");
    if (!this.columns("gates").has("decision_option")) this.db.exec("ALTER TABLE gates ADD COLUMN decision_option TEXT");
    if (!this.columns("effects").has("approval_ref")) this.db.exec("ALTER TABLE effects ADD COLUMN approval_ref TEXT");
    this.importLegacyRows(now);
    if (backfillLinks) {
      for (const row of this.db.prepare(`SELECT repo, work_id, linked_objects_json FROM work_steps JOIN works USING(work_id)
        WHERE settled_at IS NOT NULL AND linked_objects_json IS NOT NULL AND linked_objects_json <> '[]'`).all()) {
        this.graph.linkWork(String(row.repo), String(row.work_id), JSON.parse(String(row.linked_objects_json)), "receipt");
      }
    }
    // Existing thin ledgers may already contain objectives written before write-boundary redaction.
    if (this.getRuntimeMeta("objective_redaction_v1") !== true) {
      const secrets = this.knownSecrets();
      const redact = this.db.prepare("UPDATE works SET objective = ? WHERE work_id = ?");
      for (const row of this.db.prepare("SELECT work_id, objective FROM works").all()) {
        const objective = redactOutbound(String(row.objective), secrets);
        if (objective !== row.objective) redact.run(objective, row.work_id);
      }
      this.setRuntimeMeta("objective_redaction_v1", true);
    }
    this.dropRetiredTables();
    const violations = this.db.prepare("PRAGMA foreign_key_check").all();
    if (violations.length) throw new Error(`control_store_foreign_key_violation:${violations.map(row => String(row.table)).join(",")}`);
  }

  /** Copies the rows that survive the cutover. INSERT OR IGNORE keeps a second run a no-op. */
  private importLegacyRows(now: string): void {
    const secrets = this.knownSecrets();
    if (this.tableExists("event_cursor") && this.columns("event_cursor").has("consumerId")) {
      const rows = this.db.prepare("SELECT consumerId, persisted, acknowledged FROM event_cursor").all() as
        { consumerId: string; persisted?: unknown; acknowledged?: unknown }[];
      for (const row of rows) {
        this.db.prepare(`INSERT OR IGNORE INTO event_cursors (consumer_id, delivery_id, source, event_type, repo, cursor_value, received_at)
          VALUES (?, 'legacy:event_cursor', 'relay', 'relay_sequence', NULL, ?, ?)`)
          .run(row.consumerId, JSON.stringify({ persisted: row.persisted ?? null, acknowledged: row.acknowledged ?? null }), now);
      }
    }
    for (const table of ["work_index", "v2_work_index"]) {
      if (!this.tableExists(table)) continue;
      const columns = this.columns(table);
      if (!["work_id", "repository", "discord_scope_id"].every(column => columns.has(column))) continue;
      const target = columns.has("target") ? "target" : "NULL";
      const rows = this.db.prepare(`SELECT work_id, repository, ${target} AS target, discord_scope_id, ${columns.has("disposition") ? "disposition" : "NULL"} AS disposition
        FROM "${table}"`).all() as { work_id: string; repository: string; target: string | null; discord_scope_id: string; disposition: string | null }[];
      for (const row of rows) {
        const status: TerminalWorkStatus = legacyWorkDisposition[row.disposition ?? ""] ?? "handed_off";
        this.db.prepare(`INSERT OR IGNORE INTO works (work_id, repo, channel_id, objective, status, summary, error_reason,
          created_at, updated_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, 'legacy_cutover', ?, ?, ?)`)
          .run(row.work_id, row.repository, row.discord_scope_id.replace(/^channel:/, ""), redactOutbound(row.target ?? "", secrets),
            status, "imported from the retired runtime at cutover", now, now, now);
      }
    }
    for (const table of ["legacy_effects_retired", "v2_effects"]) {
      if (!this.tableExists(table)) continue;
      const columns = this.columns(table);
      if (!["effect_id", "work_id", "intent", "settlement"].every(column => columns.has(column))) continue;
      const summary = columns.has("canonical_payload_summary") ? "canonical_payload_summary" : "NULL";
      const receipt = columns.has("remote_receipt") ? "remote_receipt" : "NULL";
      const approvalRef = columns.has("approval_ref") ? "approval_ref" : "NULL";
      const rows = this.db.prepare(`SELECT effect_id, work_id, intent, ${summary} AS summary, ${receipt} AS remote_receipt, ${approvalRef} AS approval_ref, settlement
        FROM "${table}"`).all() as { effect_id: string; work_id: string; intent: string; summary: string | null; remote_receipt: string | null; approval_ref: string | null; settlement: string }[];
      const status: Record<string, EffectStatus> = { open: "pending", receipt: "committed", unknown: "unknown" };
      for (const row of rows) {
        if (!this.getWork(row.work_id)) continue;
        this.db.prepare(`INSERT OR IGNORE INTO effects (effect_id, work_id, kind, payload_hash, status, receipt_json, approval_ref, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.effect_id, row.work_id, row.intent, sha256(row.summary ?? ""), status[row.settlement] ?? "unknown",
          row.remote_receipt ? JSON.stringify(redactObject(row.remote_receipt, secrets)) : null,
          row.approval_ref === null ? null : redactOutbound(row.approval_ref, secrets), now, now);
      }
    }
    this.archiveLegacyGates(now, secrets);
  }

  private archiveLegacyGates(now: string, secrets: readonly string[]) {
    for (const table of ["v2_pending_gates", "herdr_pending_gates"]) {
      if (!this.tableExists(table)) continue;
      for (const row of this.db.prepare(`SELECT * FROM "${table}"`).all()) {
        if (typeof row.gate_id !== "string" || typeof row.work_id !== "string") continue;
        const workId = this.getWork(row.work_id) ? row.work_id : `legacy_${sha256(row.work_id).slice(0, 24)}`;
        if (!this.getWork(workId)) {
          this.createWork({ workId, repo: "legacy/unknown", channelId: "", objective: "Archived legacy gate owner" });
          this.transitionWork(workId, "handed_off", { errorReason: "legacy_cutover" });
        }
        const fields = Object.fromEntries(Object.entries(row).map(([key, value]) => {
          if ((key === "entry" || key === "request_json") && typeof value === "string") {
            try { return [key, JSON.parse(value)]; } catch { /* Keep opaque text for redaction. */ }
          }
          return [key, value];
        }));
        const payload = canonicalJson(redactObject({ origin: table, record: fields }, secrets));
        const gateId = `g_${sha256(`${table}:${row.gate_id}`).slice(0, 32)}`;
        this.db.prepare(`INSERT OR IGNORE INTO gates (gate_id, work_id, channel_id, kind, title, redacted_payload, payload_hash,
          context_ref, status, created_at, decided_at) VALUES (?, ?, ?, 'legacy_retired', 'Archived legacy gate', ?, ?, ?, 'superseded', ?, ?)`)
          .run(gateId, workId, this.getWork(workId)!.channelId, payload, sha256(payload), redactOutbound(row.gate_id, secrets), now, now);
      }
    }

  }

  /** Drops retired tables children-first so no foreign-key constraint is violated, all inside the caller's transaction. */
  private dropRetiredTables(): string[] {
    const existing = new Set<string>((this.db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (${retiredTables.map(() => "?").join(", ")})`)
      .all(...retiredTables) as { name: string }[]).map(row => row.name));
    const dropped: string[] = [];
    // Indexes and triggers named after retired tables are dropped first; SQLite removes the rest with its table.
    for (const { type, name } of this.db.prepare(`SELECT type, name FROM sqlite_schema WHERE type IN ('trigger', 'index')
      AND tbl_name IN (${retiredTables.map(() => "?").join(", ")}) AND name NOT LIKE 'sqlite_%'`).all(...retiredTables) as { type: string; name: string }[]) {
      this.db.exec(`DROP ${type.toUpperCase()} IF EXISTS "${name.replaceAll('"', '""')}"`);
    }
    const pending = new Map<string, string[]>();
    const incoming = new Map<string, number>();
    for (const table of existing) {
      pending.set(table, []);
      incoming.set(table, 0);
    }
    for (const [child, parents] of pending) {
      const targets = new Set(this.db.prepare(`PRAGMA foreign_key_list("${child}")`).all().map(row => String(row.table).toLowerCase()));
      for (const parent of targets) {
        if (parent === child || !pending.has(parent)) continue;
        parents.push(parent);
        incoming.set(parent, incoming.get(parent)! + 1);
      }
    }
    while (pending.size) {
      const child = [...pending.keys()].find(table => incoming.get(table) === 0) ?? pending.keys().next().value!;
      this.db.exec(`DROP TABLE IF EXISTS "${child}"`);
      dropped.push(child);
      for (const parent of pending.get(child)!) incoming.set(parent, incoming.get(parent)! - 1);
      pending.delete(child);
    }
    return dropped;
  }

  // ----- works -----

  private rowToWork(row: Record<string, unknown>): WorkRecord {
    return {
      workId: String(row.work_id), repo: String(row.repo), channelId: String(row.channel_id),
      threadId: row.thread_id === null ? null : String(row.thread_id), requesterId: row.requester_id === null ? null : String(row.requester_id),
      mode: row.mode as WorkMode, objective: String(row.objective), status: String(row.status) as LeaseStatus,
      herdrAddress: row.herdr_address === null ? null : String(row.herdr_address),
      worktreePath: row.worktree_path === null ? null : String(row.worktree_path),
      branchName: row.branch_name === null ? null : String(row.branch_name), taskPath: row.task_path === null ? null : String(row.task_path),
      receiptPath: row.receipt_path === null ? null : String(row.receipt_path), sessionPath: row.session_path === null ? null : String(row.session_path),
      piSessionId: row.pi_session_id === null ? null : String(row.pi_session_id),
      currentStepSeq: Number(row.current_step_seq ?? 0),
      consumedStepSeq: Number(row.consumed_step_seq ?? 0),
      lastProjectedTurnSeq: Number(row.last_projected_turn_seq ?? 0),
      idleSinceAt: row.idle_since_at === null ? null : String(row.idle_since_at),
      hibernatedAt: row.hibernated_at === null ? null : String(row.hibernated_at),
      lastCardMessageId: row.last_card_message_id === null ? null : String(row.last_card_message_id),
      lastCardStepSeq: row.last_card_step_seq === null ? null : Number(row.last_card_step_seq),
      summary: row.summary === null ? null : String(row.summary), errorReason: row.error_reason === null ? null : String(row.error_reason),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at), finishedAt: row.finished_at === null ? null : String(row.finished_at),
    };
  }

  private selectWork(workId: string): WorkRecord | undefined {
    const row = this.db.prepare("SELECT * FROM works WHERE work_id = ?").get(workId) as Record<string, unknown> | undefined;
    return row && this.rowToWork(row);
  }

  /**
   * Legacy compatibility entry point for pre-#134 callers and multi-work test fixtures.
   * New coding leases must use `createChannelLease()` (or pass `singleChannelLease: true`)
   * to enforce at most one unsettled non-deploy lease per channel.
   */
  createWork(input: { workId: string; repo: string; channelId: string; threadId?: string | null; requesterId?: string | null; objective: string; piSessionId?: string | null; mode?: WorkMode; deployment?: boolean; singleChannelLease?: boolean }): WorkRecord {
    if (!workIdPattern.test(input.workId)) throw new Error("invalid_work_id");
    return this.atomic(() => {
      const mode = input.mode ?? "coding";
      // Old deployment journals only carry a reserved ID. New deployments opt out explicitly.
      const deployment = input.deployment ?? (!input.mode && !input.singleChannelLease && input.workId.startsWith("deploy-"));
      if (!deployment && mode !== "coding" && this.auxiliaryCount(input.channelId) >= this.maxAuxiliaryPerChannel) {
        throw new Error("channel_auxiliary_limit");
      }
      if (!deployment && mode === "coding" && (input.singleChannelLease || input.mode)) {
        const unsettled = this.findUnsettledChannelLease(input.channelId);
        if (unsettled) throw new Error(`channel_lease_already_exists:${unsettled.workId}`);
      }
      const now = this.timestamp();
      this.db.prepare(`INSERT INTO works (work_id, repo, channel_id, thread_id, requester_id, objective, status, pi_session_id, created_at, updated_at, mode, is_deployment)
        VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`)
        .run(input.workId, input.repo, input.channelId, input.threadId ?? null, input.requesterId ?? null,
          redactOutbound(input.objective, this.knownSecrets()), input.piSessionId ?? null, now, now, mode, Number(deployment));
      return this.selectWork(input.workId)!;
    });
  }

  channelBlockedByOtherRepo(channelId: string, repo: string) {
    return !!this.db.prepare(`SELECT 1 FROM works WHERE channel_id=? AND repo<>? AND is_deployment=0
      AND status IN ('running','blocked','idle_warm','hibernated') LIMIT 1`).get(channelId, repo);
  }

  auxiliaryCount(channelId: string) {
    return Number(this.db.prepare(`SELECT count(*) AS n FROM works WHERE channel_id=? AND mode IN ('review','research')
      AND status IN ('running','blocked','idle_warm','hibernated') AND is_deployment=0`).get(channelId)!.n);
  }

  /** Claim the coding slot or one of the bounded auxiliary slots in a write transaction. */
  createChannelLease(input: { mode?: WorkMode; workId: string; repo: string; channelId: string; threadId?: string | null; requesterId?: string | null; objective: string; piSessionId?: string | null }): WorkRecord {
    return this.createWork({ ...input, singleChannelLease: true, deployment: false });
  }

  listUnsettledChannelLeases(channelId: string): WorkRecord[] {
    return this.db.prepare(`SELECT * FROM works WHERE channel_id=? AND is_deployment=0
      AND status IN ('running','blocked','idle_warm','hibernated') ORDER BY created_at DESC, work_id DESC`)
      .all(channelId).map(row => this.rowToWork(row));
  }

  /** Only coding steps implicitly resume an existing lease. Closing must consider every mode. */
  findUnsettledChannelLease(channelId: string): WorkRecord | undefined {
    return this.listUnsettledChannelLeases(channelId).find(work => work.mode === "coding");
  }

  getWork(workId: string): WorkRecord | undefined { return this.selectWork(workId); }

  /** A delayed Discord send must not replace the reference for a newer step. */
  setWorkCardRef(workId: string, messageId: string, stepSeq: number): void {
    if (!messageId || !Number.isSafeInteger(stepSeq) || stepSeq < 0) throw new Error("invalid_work_card_ref");
    this.db.prepare(`UPDATE works SET last_card_message_id = ?, last_card_step_seq = ?
      WHERE work_id = ? AND (last_card_step_seq IS NULL OR last_card_step_seq <= ?)`).run(messageId, stepSeq, workId, stepSeq);
  }

  findWorksByBranch(repo: string, branchName: string, limit = 20): WorkRecord[] {
    const rows = this.db.prepare(`SELECT * FROM works WHERE lower(trim(repo)) = ? AND branch_name = ?
      ORDER BY CASE WHEN status IN ('running', 'blocked', 'idle_warm', 'hibernated') THEN 0 ELSE 1 END,
      updated_at DESC, created_at DESC LIMIT ?`).all(this.normalizeRepo(repo), branchName, limit) as Record<string, unknown>[];
    return rows.map(row => this.rowToWork(row));
  }

  findWorksMentionedInText(repo: string, text: string): WorkRecord[] {
    const tokens = [...new Set(text.match(/[A-Za-z0-9][A-Za-z0-9_-]{0,127}/g) ?? [])];
    if (!tokens.length) return [];
    const normalizedRepo = this.normalizeRepo(repo);
    const seen = new Map<string, WorkRecord>();
    for (let i = 0; i < tokens.length; i += 200) {
      const batch = tokens.slice(i, i + 200);
      const rows = this.db.prepare(`SELECT * FROM works WHERE lower(trim(repo)) = ? AND work_id IN (${batch.map(() => "?").join(", ")})
        ORDER BY CASE WHEN status IN ('running', 'blocked', 'idle_warm', 'hibernated') THEN 0 ELSE 1 END,
        updated_at DESC, created_at DESC`).all(normalizedRepo, ...batch) as Record<string, unknown>[];
      for (const row of rows) {
        const work = this.rowToWork(row);
        const escaped = work.workId.replaceAll(/[$()*+.?[\\\]^{|}]/g, "\\$&");
        if (new RegExp(`(^|[^A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`).test(text)) {
          seen.set(work.workId, work);
        }
      }
    }
    const unsettled = new Set<string>(["running", "blocked", "idle_warm", "hibernated"]);
    return [...seen.values()].sort((a, b) =>
      Number(unsettled.has(b.status)) - Number(unsettled.has(a.status)) ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      b.createdAt.localeCompare(a.createdAt));
  }

  listWorks(filter: { statuses?: readonly LeaseStatus[]; repo?: string; channelId?: string; limit?: number } = {}): WorkRecord[] {
    const clauses: string[] = [];
    const args: (string | number)[] = [];
    if (filter.statuses?.length) {
      clauses.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
      args.push(...filter.statuses);
    }
    if (filter.repo !== undefined) { clauses.push("repo = ?"); args.push(filter.repo); }
    if (filter.channelId !== undefined) { clauses.push("channel_id = ?"); args.push(filter.channelId); }
    args.push(filter.limit ?? 500);
    const rows = this.db.prepare(`SELECT * FROM works ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY created_at DESC, work_id DESC LIMIT ?`).all(...args) as Record<string, unknown>[];
    return rows.map(row => this.rowToWork(row));
  }

  listActiveWorks(): WorkRecord[] {
    return this.db.prepare("SELECT * FROM works WHERE status IN ('running', 'blocked') ORDER BY created_at DESC, work_id DESC")
      .all().map(row => this.rowToWork(row));
  }

  listUnsettledWorks(): WorkRecord[] {
    return this.db.prepare("SELECT * FROM works WHERE status IN ('running', 'blocked', 'idle_warm', 'hibernated') ORDER BY created_at DESC, work_id DESC")
      .all().map(row => this.rowToWork(row));
  }

  /** Non-status fields may be recorded at any time; status changes go through transitionWork. */
  updateWork(workId: string, patch: WorkPatch): WorkRecord {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (!entries.length) return this.selectWork(workId)!;
    const columns: Record<keyof WorkPatch, string> = {
      herdrAddress: "herdr_address",
      worktreePath: "worktree_path",
      branchName: "branch_name",
      taskPath: "task_path",
      receiptPath: "receipt_path",
      sessionPath: "session_path",
      piSessionId: "pi_session_id",
      currentStepSeq: "current_step_seq",
      consumedStepSeq: "consumed_step_seq",
      lastProjectedTurnSeq: "last_projected_turn_seq",
    };
    const assignments = entries.map(([key]) => `${columns[key as keyof WorkPatch]} = ?`);
    return this.atomic(() => {
      if (patch.piSessionId !== undefined) {
        const existing = this.selectWork(workId);
        if (!existing) throw new Error("work_not_found");
        if (existing.piSessionId !== null && patch.piSessionId !== existing.piSessionId) throw new Error("pi_session_id_immutable");
      }
      const result = this.db.prepare(`UPDATE works SET ${assignments.join(", ")}, updated_at = ? WHERE work_id = ?`)
        .run(...entries.map(([, value]) => value), this.timestamp(), workId);
      if (!result.changes) throw new Error("work_not_found");
      return this.selectWork(workId)!;
    });
  }

  /** Terminal states are irreversible: a late transition returns the existing record unchanged. */
  transitionWork(workId: string, status: LeaseStatus, patch: { summary?: string | null; errorReason?: string | null; piSessionId?: string | null; currentStepSeq?: number; consumedStepSeq?: number; lastProjectedTurnSeq?: number } = {}): { work: WorkRecord; changed: boolean } {
    return this.atomic(() => {
      const existing = this.selectWork(workId);
      if (!existing) throw new Error("work_not_found");
      if (patch.piSessionId !== undefined && existing.piSessionId !== null && patch.piSessionId !== existing.piSessionId) throw new Error("pi_session_id_immutable");
      if (isTerminalWorkStatus(existing.status)) return { work: existing, changed: false };
      const now = this.timestamp();
      const terminal = isTerminalWorkStatus(status);
      const secrets = this.knownSecrets();
      const summary = patch.summary == null ? null : redactOutbound(patch.summary, secrets);
      const hasErrorReason = typeof patch.errorReason === "string";
      const errorReason = hasErrorReason ? redactOutbound(patch.errorReason!, secrets) : null;
      const idleSinceAt = status === "idle_warm"
        ? (existing.idleSinceAt ?? now)
        : status === "running" ? null : existing.idleSinceAt;
      const hibernatedAt = status === "hibernated"
        ? (existing.hibernatedAt ?? now)
        : status === "running" ? null : existing.hibernatedAt;
      const piSessionId = patch.piSessionId !== undefined ? patch.piSessionId : existing.piSessionId;
      const currentStepSeq = patch.currentStepSeq ?? existing.currentStepSeq;
      const consumedStepSeq = patch.consumedStepSeq ?? existing.consumedStepSeq;
      const lastProjectedTurnSeq = patch.lastProjectedTurnSeq ?? existing.lastProjectedTurnSeq;
      const result = this.db.prepare(`UPDATE works SET status = ?, summary = coalesce(?, summary), error_reason = CASE WHEN ? THEN ? ELSE error_reason END,
        pi_session_id = ?, current_step_seq = ?, consumed_step_seq = ?, last_projected_turn_seq = ?,
        idle_since_at = ?, hibernated_at = ?, updated_at = ?, finished_at = CASE WHEN ? THEN ? ELSE finished_at END
        WHERE work_id = ? AND status NOT IN ('done', 'stopped', 'handed_off', 'failed')`)
        .run(status, summary, hasErrorReason ? 1 : 0, errorReason, piSessionId, currentStepSeq, consumedStepSeq, lastProjectedTurnSeq,
          idleSinceAt, hibernatedAt, now, terminal ? 1 : 0, now, workId);
      return { work: this.selectWork(workId)!, changed: Number(result.changes) > 0 };
    });
  }

  createChannelThread(thread: Omit<ChannelThreadRecord, "createdAt" | "seededChunkCount">): void {
    const secrets = this.knownSecrets();
    this.db.prepare(`INSERT INTO channel_threads (thread_id, parent_channel_id, repo, source_kind, source_message_id, work_id,
      step_seq, gate_id, title, seed_context_redacted, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(thread.threadId, thread.parentChannelId, thread.repo, thread.sourceKind, thread.sourceMessageId, thread.workId,
        thread.stepSeq, thread.gateId, redactOutbound(thread.title, secrets), redactOutbound(thread.seedContextRedacted, secrets), thread.createdBy, this.timestamp());
  }

  getChannelThread(threadId: string): ChannelThreadRecord | undefined {
    return this.db.prepare(`SELECT thread_id AS threadId, parent_channel_id AS parentChannelId, repo, source_kind AS sourceKind,
      source_message_id AS sourceMessageId, work_id AS workId, step_seq AS stepSeq, gate_id AS gateId, title,
      seed_context_redacted AS seedContextRedacted, seeded_chunk_count AS seededChunkCount, created_by AS createdBy,
      created_at AS createdAt FROM channel_threads WHERE thread_id = ?`).get(threadId) as ChannelThreadRecord | undefined;
  }

  getThreadBySourceMessage(messageId: string): ChannelThreadRecord | undefined {
    const row = this.db.prepare("SELECT thread_id FROM channel_threads WHERE source_message_id = ?").get(messageId);
    return row && this.getChannelThread(String(row.thread_id));
  }

  markThreadChunkSent(threadId: string): void {
    this.db.prepare("UPDATE channel_threads SET seeded_chunk_count = seeded_chunk_count + 1 WHERE thread_id = ?").run(threadId);
  }

  // ----- gates -----

  private rowToGate(row: Record<string, unknown>): GateRecord {
    return {
      gateId: String(row.gate_id), workId: String(row.work_id), channelId: String(row.channel_id),
      messageId: row.message_id === null ? null : String(row.message_id), kind: String(row.kind), title: String(row.title),
      redactedPayload: String(row.redacted_payload), payloadHash: String(row.payload_hash), contextRef: row.context_ref === null ? null : String(row.context_ref),
      details: row.details_json === null ? null : JSON.parse(String(row.details_json)) as GateDetails,
      options: row.options_json === null ? null : JSON.parse(String(row.options_json)) as GateOption[],
      status: String(row.status) as GateStatus, decidedBy: row.decided_by === null ? null : String(row.decided_by),
      decisionNote: row.decision_note === null ? null : String(row.decision_note), decisionOption: row.decision_option === null ? null : String(row.decision_option),
      expiresAt: row.expires_at === null ? null : String(row.expires_at),
      createdAt: String(row.created_at), decidedAt: row.decided_at === null ? null : String(row.decided_at),
    };
  }

  /** Persists only redacted text. The hash covers the redacted form so replays compare what was stored. */
  openGate(input: GateDetails & { workId: string; channelId: string; messageId?: string | null; kind: string; title: string; payload: unknown;
    contextRef?: string | null; ttlSeconds?: number | null; options?: readonly GateOption[] }): GateRecord {
    if (!input.title.trim()) throw new Error("gate_title_required");
    const secrets = this.knownSecrets();
    const title = redactOutbound(input.title, secrets);
    const redactedPayload = typeof input.payload === "string" ? redactOutbound(input.payload, secrets) : JSON.stringify(redactObject(input.payload, secrets));
    const { background, impact, recommendation, refs } = input;
    const context = { background, impact, recommendation, refs };
    const redactLabel = (label: string) => redactOutbound(label, secrets).replace(/\s+/g, " ").trim();
    let structured = Object.values(context).some(value => value !== undefined);
    const options = input.options?.map(option => {
      if (typeof option === "string") return redactLabel(option);
      const { label, decision, description, action, tradeoff } = option;
      structured ||= description !== undefined || action !== undefined || tradeoff !== undefined;
      return { label: redactLabel(label), decision, ...redactObject({ description, action, tradeoff }, secrets) };
    }) ?? null;
    // Even an option-only extension marks a structured gate. Legacy rows must omit details from the hash.
    const details = structured ? redactObject(context, secrets) : null;
    const payloadHash = gateHash(input.kind, title, redactedPayload, options, details);
    const now = this.timestamp();
    const expiresAt = input.ttlSeconds ? new Date(this.now() + input.ttlSeconds * 1000).toISOString() : null;
    const gateId = `g_${randomUUID().replaceAll("-", "")}`;
    this.db.prepare(`INSERT INTO gates (gate_id, work_id, channel_id, message_id, kind, title, redacted_payload, payload_hash, context_ref,
      status, expires_at, created_at, options_json, details_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`)
      .run(gateId, input.workId, input.channelId, input.messageId ?? null, input.kind, title, redactedPayload, payloadHash, input.contextRef ?? null, expiresAt, now, options ? JSON.stringify(options) : null, details ? JSON.stringify(details) : null);
    return this.rowToGate(this.db.prepare("SELECT * FROM gates WHERE gate_id = ?").get(gateId) as Record<string, unknown>);
  }

  private expireGates(): void {
    this.db.prepare("UPDATE gates SET status = 'expired', decided_at = ? WHERE status = 'open' AND expires_at IS NOT NULL AND expires_at <= ?")
      .run(this.timestamp(), this.timestamp());
  }

  listOpenGates(workId?: string): GateRecord[] {
    this.expireGates();
    const rows = (workId === undefined
      ? this.db.prepare("SELECT * FROM gates WHERE status = 'open' ORDER BY created_at, gate_id").all()
      : this.db.prepare("SELECT * FROM gates WHERE status = 'open' AND work_id = ? ORDER BY created_at, gate_id").all(workId)) as Record<string, unknown>[];
    return rows.map(row => this.rowToGate(row));
  }

  getGate(gateId: string): GateRecord | undefined {
    const row = this.db.prepare("SELECT * FROM gates WHERE gate_id = ?").get(gateId) as Record<string, unknown> | undefined;
    return row && this.rowToGate(row);
  }

  updateGateMessage(gateId: string, messageId: string): GateRecord {
    const result = this.db.prepare("UPDATE gates SET message_id = ? WHERE gate_id = ?").run(messageId, gateId);
    if (!result.changes) throw new Error("gate_not_found");
    return this.getGate(gateId)!;
  }

  /** Approving or rejecting the same gate twice with the same decision is a replay, not an error. */
  resolveGate(input: { gateId: string; decision: "approved" | "rejected"; decidedBy: string; note?: string | null; expectedPayloadHash?: string | null;
    option?: string; resumeText?: string; resumeReceiptHash?: string }):
    { gate: GateRecord; replay: boolean } {
    this.expireGates();
    return this.atomic(() => {
      const gate = this.getGate(input.gateId);
      if (!gate) throw new Error("gate_not_found");
      const option = input.option === undefined ? null : redactOutbound(input.option, this.knownSecrets());
      if (gate.status !== "open") {
        if (gate.status === input.decision && gate.decidedBy === input.decidedBy && gate.decisionOption === option) return { gate, replay: true };
        throw new Error(gate.status === "expired" ? "gate_expired" : "gate_not_open");
      }
      if ((input.expectedPayloadHash && input.expectedPayloadHash !== gate.payloadHash) ||
          gateHash(gate.kind, gate.title, gate.redactedPayload, gate.options, gate.details) !== gate.payloadHash) {
        throw new Error("gate_payload_mismatch");
      }
      this.db.prepare("UPDATE gates SET status = ?, decided_by = ?, decision_note = ?, decision_option = ?, decided_at = ? WHERE gate_id = ? AND status = 'open'")
        .run(input.decision, input.decidedBy, redactOutbound(input.note ?? "", this.knownSecrets()) || null, option, this.timestamp(), input.gateId);
      if (input.resumeText !== undefined) {
        this.setPendingResume(gate.workId, { gateId: gate.gateId, text: input.resumeText,
          receiptHash: gate.contextRef?.startsWith("receipt:") ? gate.contextRef.slice(8) : input.resumeReceiptHash ?? null });
      }
      const resolvedGate = this.getGate(input.gateId)!;
      const work = this.selectWork(gate.workId);
      if (work) {
        this.appendHandoffEvent({
          channelId: resolvedGate.channelId,
          repo: work.repo,
          workId: work.workId,
          stepSeq: work.currentStepSeq || null,
          kind: "gate_decided",
          payload: { gateId: resolvedGate.gateId, decision: input.decision, option, note: resolvedGate.decisionNote },
        });
      }
      return { gate: resolvedGate, replay: false };
    });
  }

  getPendingResume(workId: string): PendingResume | null {
    return this.getRuntimeMeta<PendingResume | null>(`resume:${workId}`) ?? null;
  }

  setPendingResume(workId: string, pending: PendingResume | null): void {
    this.setRuntimeMeta(`resume:${workId}`, pending);
  }

  supersedeOpenGates(workId: string, exceptGateId?: string): number {
    return Number(this.db.prepare("UPDATE gates SET status = 'superseded', decided_at = ? WHERE status = 'open' AND work_id = ? AND gate_id IS NOT ?")
      .run(this.timestamp(), workId, exceptGateId ?? "").changes);
  }

  // ----- effects -----

  private rowToEffect(row: Record<string, unknown>): EffectRecord {
    return {
      effectId: String(row.effect_id), workId: String(row.work_id), kind: String(row.kind), targetRef: row.target_ref === null ? null : String(row.target_ref),
      approvalRef: row.approval_ref === null ? null : String(row.approval_ref),
      payloadHash: String(row.payload_hash), status: String(row.status) as EffectStatus, receiptJson: row.receipt_json === null ? null : String(row.receipt_json),
      lastError: row.last_error === null ? null : String(row.last_error), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }

  private selectEffect(effectId: string): EffectRecord {
    const row = this.db.prepare("SELECT * FROM effects WHERE effect_id = ?").get(effectId) as Record<string, unknown> | undefined;
    if (!row) throw new Error("effect_not_found");
    return this.rowToEffect(row);
  }

  recordEffect(input: { effectId: string; workId: string; kind: string; targetRef?: string | null; payload?: unknown }): EffectRecord {
    const now = this.timestamp();
    this.db.prepare(`INSERT INTO effects (effect_id, work_id, kind, target_ref, payload_hash, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`)
      .run(input.effectId, input.workId, input.kind, input.targetRef ?? null, sha256(canonicalJson(redactObject(input.payload ?? null, this.knownSecrets()))), now, now);
    return this.selectEffect(input.effectId);
  }

  private setEffectStatus(effectId: string, status: EffectStatus, patch: { receiptJson?: string | null; lastError?: string | null } = {}): EffectRecord {
    this.db.prepare(`UPDATE effects SET status = ?, receipt_json = coalesce(?, receipt_json), last_error = ?, updated_at = ? WHERE effect_id = ?`)
      .run(status, patch.receiptJson ?? null, patch.lastError ?? null, this.timestamp(), effectId);
    return this.selectEffect(effectId);
  }

  /** Records that an external call may have happened without a confirmed receipt. */
  markEffectUnknown(effectId: string, lastError?: string | null): EffectRecord {
    return this.setEffectStatus(effectId, "unknown", { lastError: redactOutbound(lastError ?? "", this.knownSecrets()) || null });
  }
  commitEffect(effectId: string, receipt: unknown): EffectRecord {
    return this.setEffectStatus(effectId, "committed", { receiptJson: JSON.stringify(redactObject(receipt, this.knownSecrets())) });
  }
  failEffect(effectId: string, error: string): EffectRecord {
    return this.setEffectStatus(effectId, "failed", { lastError: redactOutbound(error, this.knownSecrets()) });
  }
  reconcileEffect(effectId: string, receipt: unknown): EffectRecord {
    return this.setEffectStatus(effectId, "reconciled", { receiptJson: JSON.stringify(redactObject(receipt, this.knownSecrets())) });
  }
  listEffects(workId: string): EffectRecord[] {
    return (this.db.prepare("SELECT * FROM effects WHERE work_id = ? ORDER BY created_at, effect_id").all(workId) as Record<string, unknown>[]).map(row => this.rowToEffect(row));
  }
  listUnknownEffects(workId?: string): EffectRecord[] {
    const rows = (workId === undefined ? this.db.prepare("SELECT * FROM effects WHERE status = 'unknown' ORDER BY created_at, effect_id").all()
      : this.db.prepare("SELECT * FROM effects WHERE status = 'unknown' AND work_id = ? ORDER BY created_at, effect_id").all(workId)) as Record<string, unknown>[];
    return rows.map(row => this.rowToEffect(row));
  }

  // ----- event cursors, frictions, runtime meta -----

  recordEventCursor(input: { consumerId: string; deliveryId: string; source: string; eventType: string; repo?: string | null; cursorValue: string }): EventCursor {
    const receivedAt = this.timestamp();
    this.db.prepare(`INSERT INTO event_cursors (consumer_id, delivery_id, source, event_type, repo, cursor_value, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(consumer_id, delivery_id) DO UPDATE SET source = excluded.source, event_type = excluded.event_type, repo = excluded.repo,
        cursor_value = excluded.cursor_value, received_at = excluded.received_at`)
      .run(input.consumerId, input.deliveryId, input.source, input.eventType, input.repo ?? null, input.cursorValue, receivedAt);
    return { ...input, repo: input.repo ?? null, receivedAt };
  }

  private rowToCursor(row: Record<string, unknown>): EventCursor {
    return {
      consumerId: String(row.consumer_id), deliveryId: String(row.delivery_id), source: String(row.source), eventType: String(row.event_type),
      repo: row.repo === null ? null : String(row.repo), cursorValue: String(row.cursor_value), receivedAt: String(row.received_at),
    };
  }

  getEventCursor(consumerId: string, deliveryId: string): EventCursor | undefined {
    const row = this.db.prepare("SELECT * FROM event_cursors WHERE consumer_id = ? AND delivery_id = ?").get(consumerId, deliveryId) as Record<string, unknown> | undefined;
    return row && this.rowToCursor(row);
  }

  getRelayCursor(consumerId: string): EventCursor | undefined {
    return this.getEventCursor(consumerId, "relay:cursor") ?? this.getEventCursor(consumerId, "legacy:event_cursor");
  }

  /** Latest recorded cursor for a consumer; numeric cursors compare numerically, otherwise by receipt time. */
  getLatestCursor(consumerId: string, repo?: string): EventCursor | undefined {
    const rows = (repo === undefined
      ? this.db.prepare("SELECT * FROM event_cursors WHERE consumer_id = ?").all(consumerId)
      : this.db.prepare("SELECT * FROM event_cursors WHERE consumer_id = ? AND repo = ?").all(consumerId, repo)) as Record<string, unknown>[];
    const numeric = rows.every(row => /^-?\d+$/.test(String(row.cursor_value)));
    rows.sort((left, right) => numeric ? Number(right.cursor_value) - Number(left.cursor_value)
      : String(right.received_at).localeCompare(String(left.received_at)) || String(right.delivery_id).localeCompare(String(left.delivery_id)));
    return rows.length ? this.rowToCursor(rows[0]) : undefined;
  }

  recordFriction(input: { kind: FrictionKind; workId?: string | null; repo?: string | null; summary: string; details?: unknown }): FrictionRecord {
    if (!(frictionKinds as readonly string[]).includes(input.kind)) throw new Error("invalid_friction_kind");
    const secrets = this.knownSecrets();
    const frictionId = `f_${randomUUID().replaceAll("-", "")}`;
    const createdAt = this.timestamp();
    this.db.prepare(`INSERT INTO frictions (friction_id, kind, work_id, repo, summary, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(frictionId, input.kind, input.workId ?? null, input.repo ?? null, redactOutbound(input.summary, secrets),
        input.details === undefined ? null : JSON.stringify(redactObject(input.details, secrets)), createdAt);
    return { frictionId, kind: input.kind, workId: input.workId ?? null, repo: input.repo ?? null, summary: redactOutbound(input.summary, secrets),
      detailsJson: input.details === undefined ? null : JSON.stringify(redactObject(input.details, secrets)), createdAt };
  }

  listFrictions(filter: { kind?: FrictionKind; workId?: string; limit?: number } = {}): FrictionRecord[] {
    const clauses: string[] = [];
    const args: (string | number)[] = [];
    if (filter.kind !== undefined) { clauses.push("kind = ?"); args.push(filter.kind); }
    if (filter.workId !== undefined) { clauses.push("work_id = ?"); args.push(filter.workId); }
    args.push(filter.limit ?? 200);
    const rows = this.db.prepare(`SELECT * FROM frictions ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY created_at DESC, friction_id DESC LIMIT ?`).all(...args) as Record<string, unknown>[];
    return rows.map(row => ({
      frictionId: String(row.friction_id), kind: String(row.kind) as FrictionKind, workId: row.work_id === null ? null : String(row.work_id),
      repo: row.repo === null ? null : String(row.repo), summary: String(row.summary), detailsJson: row.details_json === null ? null : String(row.details_json),
      createdAt: String(row.created_at),
    }));
  }

  setRuntimeMeta<T = unknown>(key: string, value: T): void {
    this.db.prepare(`INSERT INTO runtime_meta (key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(key, JSON.stringify(redactObject(value, this.knownSecrets())), this.timestamp());
  }

  clearRuntimeMeta(key: string): void { this.db.prepare("DELETE FROM runtime_meta WHERE key = ?").run(key); }

  getRuntimeMeta<T = unknown>(key: string): T | undefined {
    const row = this.db.prepare("SELECT value_json FROM runtime_meta WHERE key = ?").get(key) as { value_json: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.value_json) as T;
  }

  // ----- channel_buckets & bucket_turns (04:00 daily buckets & tenant-isolated FTS5) -----

  computeBucketDate(epochMs: number, cutoffHourLocal = 4, timeZone?: string): string {
    return computeBucketDate(epochMs, cutoffHourLocal, timeZone);
  }

  private normalizeRepo(repo: string | null | undefined): string | null {
    if (repo === null || repo === undefined) return null;
    const trimmed = repo.trim().toLowerCase();
    return trimmed.length ? trimmed : null;
  }

  private rowToBucket(row: Record<string, unknown>): ChannelBucketRecord {
    return {
      bucketId: String(row.bucket_id),
      channelId: String(row.channel_id),
      repo: row.repo === null ? null : String(row.repo),
      bucketDate: String(row.bucket_date),
      status: String(row.status) as BucketStatus,
      prevBucketId: row.prev_bucket_id === null ? null : String(row.prev_bucket_id),
      carryoverSummary: row.carryover_summary === null ? null : String(row.carryover_summary),
      closingSummary: row.closing_summary === null ? null : String(row.closing_summary),
      lastTurnSeq: Number(row.last_turn_seq ?? 0),
      openedAt: String(row.opened_at),
      closedAt: row.closed_at === null ? null : String(row.closed_at),
    };
  }

  private rowToBucketTurn(row: Record<string, unknown>): BucketTurnRecord {
    return {
      turnSeq: Number(row.turn_seq),
      bucketId: String(row.bucket_id),
      channelId: String(row.channel_id),
      repo: row.repo === null ? null : String(row.repo),
      discordMessageId: String(row.discord_message_id),
      actorId: String(row.actor_id),
      promptRedacted: String(row.prompt_redacted),
      replyRedacted: row.reply_redacted === null ? null : String(row.reply_redacted),
      linkedWorkId: row.linked_work_id === null ? null : String(row.linked_work_id),
      createdAt: String(row.created_at),
    };
  }

  getBucket(bucketId: string): ChannelBucketRecord | undefined {
    const row = this.db.prepare("SELECT * FROM channel_buckets WHERE bucket_id = ?").get(bucketId) as Record<string, unknown> | undefined;
    return row && this.rowToBucket(row);
  }

  getActiveBucket(channelId: string): ChannelBucketRecord | undefined {
    const row = this.db.prepare("SELECT * FROM channel_buckets WHERE channel_id = ? AND status = 'active'").get(channelId) as Record<string, unknown> | undefined;
    return row && this.rowToBucket(row);
  }

  listChannelBuckets(filter: { channelId?: string; repo?: string | null; status?: BucketStatus; limit?: number } = {}): ChannelBucketRecord[] {
    const clauses: string[] = [];
    const args: (string | number)[] = [];
    if (filter.channelId !== undefined) { clauses.push("channel_id = ?"); args.push(filter.channelId); }
    if (filter.repo !== undefined) {
      if (filter.repo === null) clauses.push("repo IS NULL");
      else { clauses.push("repo = ?"); args.push(filter.repo.toLowerCase()); }
    }
    if (filter.status !== undefined) { clauses.push("status = ?"); args.push(filter.status); }
    args.push(filter.limit ?? 100);
    const rows = this.db.prepare(`SELECT * FROM channel_buckets ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY bucket_date DESC, opened_at DESC, rowid DESC LIMIT ?`).all(...args) as Record<string, unknown>[];
    return rows.map(row => this.rowToBucket(row));
  }

  ensureActiveBucket(input: {
    channelId: string;
    repo: string | null;
    bucketDate: string;
    closingSummaryBuilder?: (closingBucket: ChannelBucketRecord) => { closingSummary: string; carryoverSummary?: string | null } | string;
  }): { bucket: ChannelBucketRecord; rolledOver: boolean; closedBucket?: ChannelBucketRecord } {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.bucketDate)) throw new Error("invalid_bucket_date");
    const [year, month, day] = input.bucketDate.split("-").map(Number);
    if (new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) !== input.bucketDate) {
      throw new Error("invalid_bucket_date");
    }
    return this.atomic(() => {
      const repo = this.normalizeRepo(input.repo);
      const existing = this.getActiveBucket(input.channelId);
      if (existing && existing.repo === repo && input.bucketDate <= existing.bucketDate) {
        return { bucket: existing, rolledOver: false };
      }
      const effectiveDate = existing && input.bucketDate < existing.bucketDate ? existing.bucketDate : input.bucketDate;
      const secrets = this.knownSecrets();
      const now = this.timestamp();
      let prevBucketId: string | null = null;
      let carryoverSummary: string | null = null;
      let closedBucket: ChannelBucketRecord | undefined;

      if (existing) {
        const built = input.closingSummaryBuilder?.(existing);
        let closingSummary: string | null = null;
        if (typeof built === "string") {
          closingSummary = redactOutbound(built, secrets);
          carryoverSummary = closingSummary;
        } else if (built) {
          closingSummary = redactOutbound(built.closingSummary, secrets);
          carryoverSummary = built.carryoverSummary === undefined
            ? closingSummary
            : built.carryoverSummary === null
              ? null
              : redactOutbound(built.carryoverSummary, secrets);
        }
        this.db.prepare("UPDATE channel_buckets SET status = 'closed', closing_summary = ?, closed_at = ? WHERE bucket_id = ? AND status = 'active'")
          .run(closingSummary, now, existing.bucketId);
        if (existing.repo === repo) prevBucketId = existing.bucketId;
        else carryoverSummary = null;
        closedBucket = this.getBucket(existing.bucketId)!;
      } else {
        const latestClosed = this.db.prepare(`SELECT bucket_id FROM channel_buckets
          WHERE channel_id = ? AND repo IS ? AND status = 'closed'
          ORDER BY bucket_date DESC, opened_at DESC, rowid DESC LIMIT 1`)
          .get(input.channelId, repo) as { bucket_id: string } | undefined;
        prevBucketId = latestClosed?.bucket_id ?? null;
      }

      const baseId = `bkt_${input.channelId}_${effectiveDate}`;
      const bucketExists = this.db.prepare("SELECT 1 FROM channel_buckets WHERE bucket_id = ?");
      let bucketId = baseId;
      for (let revision = 2; bucketExists.get(bucketId); revision++) bucketId = `${baseId}_r${revision}`;
      this.db.prepare(`INSERT INTO channel_buckets (bucket_id, channel_id, repo, bucket_date, status, prev_bucket_id, carryover_summary, last_turn_seq, opened_at)
        VALUES (?, ?, ?, ?, 'active', ?, ?, 0, ?)`)
        .run(bucketId, input.channelId, repo, effectiveDate, prevBucketId, carryoverSummary, now);
      return { bucket: this.getBucket(bucketId)!, rolledOver: Boolean(closedBucket), closedBucket };
    });
  }

  recordBucketTurn(input: {
    bucketId: string;
    channelId: string;
    repo: string | null;
    discordMessageId: string;
    actorId: string;
    prompt: string;
    reply?: string | null;
    linkedWorkId?: string | null;
  }): BucketTurnRecord {
    return this.atomic(() => {
      const bucket = this.db.prepare("SELECT channel_id, repo FROM channel_buckets WHERE bucket_id = ?")
        .get(input.bucketId) as { channel_id: string; repo: string | null } | undefined;
      if (!bucket) throw new Error("bucket_not_found");
      const repo = this.normalizeRepo(input.repo);
      if (input.channelId !== bucket.channel_id || repo !== bucket.repo) {
        throw new Error("bucket_tenant_mismatch");
      }
      const secrets = this.knownSecrets();
      const now = this.timestamp();
      const promptRedacted = redactOutbound(input.prompt, secrets);
      const replyRedacted = input.reply == null ? null : redactOutbound(input.reply, secrets);
      const info = this.db.prepare(`INSERT INTO bucket_turns
        (bucket_id, channel_id, repo, discord_message_id, actor_id, prompt_redacted, reply_redacted, linked_work_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.bucketId, input.channelId, repo, input.discordMessageId, input.actorId,
          promptRedacted, replyRedacted, input.linkedWorkId ?? null, now);
      const turnSeq = Number(info.lastInsertRowid);
      this.db.prepare("UPDATE channel_buckets SET last_turn_seq = MAX(last_turn_seq, ?) WHERE bucket_id = ?")
        .run(turnSeq, input.bucketId);
      const row = this.db.prepare("SELECT * FROM bucket_turns WHERE turn_seq = ?").get(turnSeq) as Record<string, unknown>;
      return this.rowToBucketTurn(row);
    });
  }

  updateBucketTurnReply(input: { channelId: string; discordMessageId: string; reply: string | null; linkedWorkId?: string | null }): BucketTurnRecord {
    const secrets = this.knownSecrets();
    const replyRedacted = input.reply == null ? null : redactOutbound(input.reply, secrets);
    const result = input.linkedWorkId !== undefined
      ? this.db.prepare("UPDATE bucket_turns SET reply_redacted = ?, linked_work_id = ? WHERE channel_id = ? AND discord_message_id = ?")
          .run(replyRedacted, input.linkedWorkId, input.channelId, input.discordMessageId)
      : this.db.prepare("UPDATE bucket_turns SET reply_redacted = ? WHERE channel_id = ? AND discord_message_id = ?")
          .run(replyRedacted, input.channelId, input.discordMessageId);
    if (!result.changes) throw new Error("bucket_turn_not_found");
    const row = this.db.prepare("SELECT * FROM bucket_turns WHERE channel_id = ? AND discord_message_id = ?")
      .get(input.channelId, input.discordMessageId) as Record<string, unknown>;
    return this.rowToBucketTurn(row);
  }

  getBucketTurnByMessage(channelId: string, discordMessageId: string): BucketTurnRecord | undefined {
    const row = this.db.prepare("SELECT * FROM bucket_turns WHERE channel_id = ? AND discord_message_id = ?")
      .get(channelId, discordMessageId) as Record<string, unknown> | undefined;
    return row && this.rowToBucketTurn(row);
  }

  listChannelTurnsAfter(channelId: string, afterTurnSeq = 0, limit = 200): BucketTurnRecord[] {
    const rows = this.db.prepare("SELECT * FROM bucket_turns WHERE channel_id = ? AND turn_seq > ? ORDER BY turn_seq ASC LIMIT ?")
      .all(channelId, afterTurnSeq, limit) as Record<string, unknown>[];
    return rows.map(row => this.rowToBucketTurn(row));
  }

  listBucketTurnsAfter(bucketId: string, afterTurnSeq = 0, limit = 200): BucketTurnRecord[] {
    const rows = this.db.prepare("SELECT * FROM bucket_turns WHERE bucket_id = ? AND turn_seq > ? ORDER BY turn_seq ASC LIMIT ?")
      .all(bucketId, afterTurnSeq, limit) as Record<string, unknown>[];
    return rows.map(row => this.rowToBucketTurn(row));
  }

  searchBucketHistory(input: {
    channelId: string;
    repo: string | null;
    scope: "channel" | "repo";
    query?: string;
    bucketDate?: string;
    limit?: number;
  }): BucketHistoryMatch[] {
    const limit = input.limit ?? 50;
    const clauses: string[] = [];
    const args: (string | number)[] = [];

    const repo = this.normalizeRepo(input.repo);
    if (repo === null && (input.scope === "repo" || input.repo !== null)) return [];
    if (input.scope === "channel") {
      clauses.push("t.channel_id = ?");
      args.push(input.channelId);
    }
    if (repo === null) {
      clauses.push("b.repo IS NULL");
    } else {
      clauses.push("b.repo = ?");
      args.push(repo);
    }

    if (input.bucketDate !== undefined) {
      clauses.push("b.bucket_date = ?");
      args.push(input.bucketDate);
    }

    const query = input.query?.trim() ?? "";
    const scope = clauses.join(" AND ");
    const select = `SELECT t.*, b.bucket_date FROM bucket_turns t JOIN channel_buckets b ON b.bucket_id = t.bucket_id`;
    const escapedQuery = escapeFts5Query(query);
    let rows: Record<string, unknown>[] = [];
    if (escapedQuery) {
      rows = this.db.prepare(`${select}
        JOIN bucket_turns_fts ON bucket_turns_fts.rowid = t.turn_seq
        WHERE ${scope} AND bucket_turns_fts MATCH ?
        ORDER BY bm25(bucket_turns_fts), t.turn_seq DESC LIMIT ?`).all(...args, escapedQuery, limit);
    } else if (!query) {
      rows = this.db.prepare(`${select} WHERE ${scope} ORDER BY t.turn_seq DESC LIMIT ?`).all(...args, limit);
    }

    if (query && !query.includes("\u0000") && rows.length < limit) {
      const matches = this.db.prepare(`${select}
        WHERE ${scope} AND (instr(lower(t.prompt_redacted), lower(?)) > 0 OR instr(lower(coalesce(t.reply_redacted, '')), lower(?)) > 0)
        ORDER BY t.turn_seq DESC LIMIT ?`).all(...args, query, query, limit);
      const rankedTurns = new Set(rows.map(row => row.turn_seq));
      for (const match of matches) {
        if (rankedTurns.has(match.turn_seq)) continue;
        rows.push(match);
        if (rows.length >= limit) break;
      }
    }
    return rows.map(row => ({ ...this.rowToBucketTurn(row), bucketDate: String(row.bucket_date) }));
  }

  recordLeaseAudit(work: WorkRecord, input: CloseActor & {
    action: "close" | "handoff" | "discard" | "blocked" | "stop";
    disposition: CloseDisposition | "stop_preserve";
    worktreeState: "clean" | "dirty_or_ahead" | "unavailable" | "removed";
    details?: unknown;
  }): void {
    this.db.prepare(`INSERT INTO lease_audit_log
      (work_id, repo, channel_id, action, actor_id, trigger_source, disposition, worktree_state, details_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(work.workId, work.repo, work.channelId, input.action, input.actorId,
      input.triggerSource, input.disposition, input.worktreeState, JSON.stringify(redactObject(input.details ?? {}, this.knownSecrets())), this.timestamp());
  }

  // ----- work_steps (stepped execution receipts) -----

  private rowToWorkStep(row: Record<string, unknown>): WorkStepRecord {
    return {
      workId: String(row.work_id),
      stepSeq: Number(row.step_seq),
      intentRedacted: String(row.intent_redacted),
      contextPath: String(row.context_path),
      receiptPath: String(row.receipt_path),
      deliveryState: String(row.delivery_state) as StepDeliveryState,
      outcomeStatus: row.outcome_status === null ? null : String(row.outcome_status) as StepOutcomeStatus,
      summaryRedacted: row.summary_redacted === null ? null : String(row.summary_redacted),
      artifactsJson: row.artifacts_json === null ? null : String(row.artifacts_json),
      deliveryReadiness: row.delivery_readiness as DeliveryReadiness | null,
      pendingActions: JSON.parse(String(row.pending_actions_json ?? "[]")),
      linkedObjects: JSON.parse(String(row.linked_objects_json ?? "[]")),
      createdAt: String(row.created_at),
      settledAt: row.settled_at === null ? null : String(row.settled_at),
    };
  }

  getWorkStep(workId: string, stepSeq: number): WorkStepRecord | undefined {
    const row = this.db.prepare("SELECT * FROM work_steps WHERE work_id = ? AND step_seq = ?").get(workId, stepSeq) as Record<string, unknown> | undefined;
    return row && this.rowToWorkStep(row);
  }

  listWorkSteps(workId: string): WorkStepRecord[] {
    const rows = this.db.prepare("SELECT * FROM work_steps WHERE work_id = ? ORDER BY step_seq ASC").all(workId) as Record<string, unknown>[];
    return rows.map(row => this.rowToWorkStep(row));
  }

  createWorkStep(input: {
    workId: string;
    stepSeq?: number;
    intent: string;
    contextPath: string;
    receiptPath: string;
    deliveryState?: StepDeliveryState;
  }): WorkStepRecord {
    return this.atomic(() => {
      const work = this.selectWork(input.workId);
      if (!work) throw new Error("work_not_found");
      const maxRow = this.db.prepare("SELECT coalesce(MAX(step_seq), 0) AS max_seq FROM work_steps WHERE work_id = ?")
        .get(input.workId) as { max_seq: number };
      const stepSeq = input.stepSeq ?? Math.max(work.currentStepSeq, Number(maxRow.max_seq)) + 1;
      const now = this.timestamp();
      const intentRedacted = redactOutbound(input.intent, this.knownSecrets());
      const deliveryState = input.deliveryState ?? "pending";
      this.db.prepare(`INSERT INTO work_steps
        (work_id, step_seq, intent_redacted, context_path, receipt_path, delivery_state, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(input.workId, stepSeq, intentRedacted, input.contextPath, input.receiptPath, deliveryState, now);
      this.db.prepare("UPDATE works SET current_step_seq = MAX(current_step_seq, ?), updated_at = ? WHERE work_id = ?")
        .run(stepSeq, now, input.workId);
      return this.getWorkStep(input.workId, stepSeq)!;
    });
  }

  markWorkStepSent(workId: string, stepSeq: number): WorkStepRecord {
    const existing = this.getWorkStep(workId, stepSeq);
    if (!existing) throw new Error("work_step_not_found");
    if (existing.deliveryState === "pending") {
      this.db.prepare("UPDATE work_steps SET delivery_state = 'sent' WHERE work_id = ? AND step_seq = ? AND delivery_state = 'pending'")
        .run(workId, stepSeq);
    }
    return this.getWorkStep(workId, stepSeq)!;
  }

  /**
   * Settles a step receipt once. Subsequent settle calls on an already-settled step do not overwrite
   * the frozen outcome, summary, artifacts, or settledAt snapshot.
   */
  settleWorkStep(input: {
    workId: string;
    stepSeq: number;
    outcomeStatus: StepOutcomeStatus;
    summary?: string | null;
    artifacts?: unknown;
    deliveryReadiness?: DeliveryReadiness;
    pendingActions?: readonly string[];
    linkedObjects?: readonly LinkedObject[];
    deliveryState?: "settled" | "failed";
  }): { step: WorkStepRecord; settled: boolean } {
    return this.atomic(() => {
      const existing = this.getWorkStep(input.workId, input.stepSeq);
      if (!existing) throw new Error("work_step_not_found");
      if (existing.deliveryState === "settled" || existing.settledAt !== null) {
        return { step: existing, settled: false };
      }
      const secrets = this.knownSecrets();
      const now = this.timestamp();
      const summaryRedacted = input.summary == null ? null : redactOutbound(input.summary, secrets);
      const artifactsJson = input.artifacts === undefined ? null : JSON.stringify(redactObject(input.artifacts, secrets));
      const deliveryState = input.deliveryState ?? "settled";
      this.db.prepare(`UPDATE work_steps
        SET delivery_state = ?, outcome_status = ?, summary_redacted = ?, artifacts_json = ?, settled_at = ?,
          delivery_readiness = ?, pending_actions_json = ?, linked_objects_json = ?
        WHERE work_id = ? AND step_seq = ? AND settled_at IS NULL`)
        .run(deliveryState, input.outcomeStatus, summaryRedacted, artifactsJson, now, input.deliveryReadiness ?? null,
          JSON.stringify(redactObject(input.pendingActions ?? [], secrets)), JSON.stringify(redactObject(input.linkedObjects ?? [], secrets)),
          input.workId, input.stepSeq);
      if (input.linkedObjects?.length) this.graph.linkWork(this.selectWork(input.workId)!.repo, input.workId, input.linkedObjects, "receipt");
      const workRow = this.db.prepare("SELECT consumed_step_seq FROM works WHERE work_id = ?")
        .get(input.workId) as { consumed_step_seq: number };
      let consumed = Number(workRow.consumed_step_seq ?? 0);
      const following = this.db.prepare("SELECT step_seq, settled_at FROM work_steps WHERE work_id = ? AND step_seq > ? ORDER BY step_seq ASC")
        .all(input.workId, consumed) as { step_seq: number; settled_at: string | null }[];
      for (const row of following) {
        if (Number(row.step_seq) !== consumed + 1 || row.settled_at === null) break;
        consumed += 1;
      }
      this.db.prepare("UPDATE works SET consumed_step_seq = ?, updated_at = ? WHERE work_id = ?")
        .run(consumed, now, input.workId);
      return { step: this.getWorkStep(input.workId, input.stepSeq)!, settled: true };
    });
  }

  // ----- handoff_events (unidirectional events.sqlite3 -> control-plane.sqlite3) -----

  private rowToHandoffEvent(row: Record<string, unknown>): HandoffEventRecord {
    return {
      handoffSeq: Number(row.handoff_seq),
      channelId: String(row.channel_id),
      repo: row.repo === null ? null : String(row.repo),
      workId: row.work_id === null ? null : String(row.work_id),
      stepSeq: row.step_seq === null ? null : Number(row.step_seq),
      kind: String(row.kind) as HandoffEventKind,
      payloadRedacted: String(row.payload_redacted),
      createdAt: String(row.created_at),
    };
  }

  appendHandoffEvent(input: {
    channelId: string;
    repo?: string | null;
    workId?: string | null;
    stepSeq?: number | null;
    kind: HandoffEventKind;
    payload: unknown;
  }): HandoffEventRecord {
    if (!(handoffEventKinds as readonly string[]).includes(input.kind)) throw new Error("invalid_handoff_event_kind");
    const secrets = this.knownSecrets();
    const payloadRedacted = typeof input.payload === "string"
      ? redactOutbound(input.payload, secrets)
      : JSON.stringify(redactObject(input.payload, secrets));
    const repo = this.normalizeRepo(input.repo);
    const now = this.timestamp();
    const info = this.db.prepare(`INSERT INTO handoff_events (channel_id, repo, work_id, step_seq, kind, payload_redacted, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(input.channelId, repo, input.workId ?? null, input.stepSeq ?? null, input.kind, payloadRedacted, now);
    const row = this.db.prepare("SELECT * FROM handoff_events WHERE handoff_seq = ?").get(Number(info.lastInsertRowid)) as Record<string, unknown>;
    return this.rowToHandoffEvent(row);
  }

  getLatestHandoffSeq(channelId: string): number {
    const row = this.db.prepare("SELECT coalesce(MAX(handoff_seq), 0) AS max_seq FROM handoff_events WHERE channel_id = ?")
      .get(channelId) as { max_seq: number };
    return Number(row.max_seq);
  }

  listHandoffEventsAfter(channelId: string, afterSeq = 0, limit = 200): HandoffEventRecord[] {
    const rows = this.db.prepare("SELECT * FROM handoff_events WHERE channel_id = ? AND handoff_seq > ? ORDER BY handoff_seq ASC LIMIT ?")
      .all(channelId, afterSeq, limit) as Record<string, unknown>[];
    return rows.map(row => this.rowToHandoffEvent(row));
  }
}
