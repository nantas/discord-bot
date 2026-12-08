import { consultFailurePhase, consultFailureSummary, discordRequestTitle, type HumanNotice, type PresentationSlot } from "./durable_notice.ts";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { rebuildBucketLedgerIndex, type BucketCategory } from "./bucket_entries.ts";
import { issueFingerprint, stableKey, validDiscordDispatch, type DiscordDispatchEnvelope, type DiscordRequestState, type DispatchEnvelope, type ObjectRef, type ObjectState, type TransactionRef } from "./event_router.ts";
import type { EventStore, ReviewReceipt, ReviewRef, RouteIntent, Target } from "./event_store.ts";
import { truncateHandoffText, type Handoff } from "./durable_handoff.ts";
import type { LifecycleState, QueueBlockReason, RunnerObservation } from "./durable_lifecycle.ts";
import type { RunnerCleanupMode, RunnerCleanupObservation, RunnerCleanupTarget } from "./durable_runner.ts";
import type { EffectRecord, WorkIndexRecord, WorkTerminalDisposition } from "./durable_v2_types.ts";

// SQLite uses this identity for phase cards across daily threads. Other notice kinds keep their own slots.
const githubConsultSlot = `json_extract(last_notice_json,'$.object.kind') = 'issue' AND EXISTS (
  SELECT 1 FROM transactions t WHERE t.transactionId = json_extract(last_notice_json,'$.transactionId')
  AND json_extract(t.envelope,'$.action') = 'CONSULT')`;
const phaseSlotGroup = `json_array(json_extract(last_notice_json,'$.object.repository'), json_extract(last_notice_json,'$.object.kind'),
  CASE WHEN json_extract(last_notice_json,'$.object.kind') = 'discord_request' THEN json_extract(last_notice_json,'$.transactionId')
    ELSE json_extract(last_notice_json,'$.object.number') END, coalesce(json_extract(last_notice_json,'$.handoff.gate'), ''), ${githubConsultSlot})`;
const resolveActionSlot = `UPDATE presentation_slots SET pending_sync = 1,
  last_notice_json = json_set(json_remove(last_notice_json,'$.presentedBody'),'$.lifecycle','resolved','$.badge','已结束')`;
const openAction = `disposition = 'action' AND json_extract(last_notice_json,'$.lifecycle') = 'open'`;

export const callbackScopes = ["phase", "subscriptions", "deliveries/ack", "approvals", "heartbeat"] as const;
export type Scope = typeof callbackScopes[number];
export type Status = "queued" | "running" | "waiting-approval" | "waiting-external" | "waiting-human" | "completed" | "cancelled";
export const terminalStatus = (status: Status) => status === "completed" || status === "cancelled";
export type Transaction = Target & LifecycleState & {
  hcObservedAt: number | null;
  readyAt: number; queueOrder: number; resuming: boolean; queueBlockReason: QueueBlockReason | null; queuePosition: number | null;
  objectTitle: string | null;
  discordScope?: DiscordDispatchScope;
  requestId: string; envelope: DispatchEnvelope; ref: TransactionRef; observed: ObjectState | DiscordRequestState;
  phase: string; status: Status; version: number; checkpoint: string | null;
  workspace: string; piSession: string; terminal: string | null; terminalName: string | null; terminalCreatedMs: number | null; replayAfter: number;
  waitingReason: string | null; summary: string; nextProbe: number; approvalRevision: number;
};
export type ApprovalDecision = "approve" | "reject" | "choice" | "reply";
export type DiscordDispatchScope = {
  guildId: string; parentChannelId: string; channelId: string; messageId: string;
  originatingRepository: string; originatingConfigRevision: string; issueTargetRepository?: string; pullRequestNumber?: number;
};
export type IssueDraft = { title: string; body: string; labels?: string[]; initialStage?: string };
export type IssueOriginLink = { originTxId: string; targetRepository: string; issueNumber: number; approvalId: string; createdAt: number };
export type IssueDraftBinding = { targetRepository: string; draftHash: string; draft: IssueDraft };
export type CreatedIssue = { repository: string; issueNumber: number };
export type ApprovalBinding = { transactionVersion: number; issue?: IssueDraftBinding; recovery?: { effectKeys: string[] };
  supplement?: DiscordDispatchEnvelope };
export type ApprovalReply = { decision: ApprovalDecision; actor: string; channel: "discord" | "github"; evidence: string; reason?: string; choice?: string;
  issueCreate?: { approvalId: string; transactionId: string; generation: number; version: number; targetRepository: string; draftHash: string; initialStage?: string };
  review?: { reviewId: number; author: string; headSha: string; state: "APPROVED" | "CHANGES_REQUESTED" };
};
export type Approval = {
  approvalId: string; transactionId: string; generation: number; version: number;
  scope: "work" | "pr-review" | "issue-create" | "discord-exec" | "discord-supplement" | "tx-recovery"; binding?: ApprovalBinding; question: string; handoff: Handoff | null; approverGroup: string;
  fingerprint: string; requestedAt: number; receipt: ApprovalReply | null; invalidated: string | null;
  reconcile_next_attempt_at?: number; reconcile_retry_count?: number;
};
export type PhaseHandoffRecord = {
  handoffKey: string; transactionId: string; generation: number; version: number; phase: string; status: Status;
  handoff: Handoff; created_at: number; presented_at: number | null;
};
export type LedgerEntry = {
  transactionId: string; phase: string; status: Status; waiting_reason: string | null; summary: string;
  session_binding: string; version: number; updated_at: number;
};
export type Effect = { key: string; transactionId: string | null; kind: string; target: string; receipt: string | null; created_at: number;
  message_summary: string | null };
export type DiscordMapping = { format_version?: "legacy" | "v2"; channel_id: string; message_id: string; thread_id: string | null };
export type ReviewReconciliation = { key: string; reviewKey: string; result: ReviewReceipt | "absent" };
type RunnerCrashReceipt = { exitCode?: number; generation: number; version: number; terminal: string; consecutiveCrashes: number };
type Lease = { owner: string; generation: number; lease_until: number; counts_slot: number };
type RunnerCleanupEntry = RunnerCleanupTarget & {
  id: number; transactionId: string; generation: number; role: "primary" | "review"; mode: RunnerCleanupMode; attempts: number;
};
type WorktreeCleanupEntry = { transactionId: string; workspace: string; attempts: number };
type WorktreeCleanupOutcome = { status: "removed" } | { status: "blocked"; reason: string } | { status: "retry"; delayMs: number };

const worktreeCleanupEligible = `q.status = 'pending' AND q.next_attempt_at <= ?
  AND EXISTS (SELECT 1 FROM transactions t WHERE t.transactionId = q.transactionId
    AND t.status IN ('completed', 'cancelled') AND t.workspace = q.workspace)
  AND NOT EXISTS (SELECT 1 FROM runner_cleanup_queue r WHERE r.transactionId = q.transactionId OR r.workspace = q.workspace)
  AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.workspace = q.workspace AND t.status NOT IN ('completed', 'cancelled'))
  AND NOT EXISTS (SELECT 1 FROM transaction_review_sessions s WHERE s.transactionId = q.transactionId)`;

export class DurableError extends Error {
  readonly status: number;
  readonly detail?: string;
  constructor(status: number, code: string, detail?: string) { super(code); this.status = status; this.detail = detail; }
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

export function approvalFingerprint(state: ObjectState | DiscordRequestState): string {
  if (state.kind === "discord_request") return state.scopeFingerprint;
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
    events.db.exec("PRAGMA foreign_keys = ON;");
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
        generation INTEGER NOT NULL, lease_until INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL,
        counts_slot INTEGER NOT NULL DEFAULT 1 CHECK(counts_slot IN (0, 1))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS runner_cleanup_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT, terminal TEXT NOT NULL, terminalName TEXT, terminalCreatedMs INTEGER, workspace TEXT NOT NULL,
        transactionId TEXT NOT NULL REFERENCES transactions(transactionId), generation INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('primary', 'review')), mode TEXT NOT NULL CHECK(mode IN ('close', 'remove-finished')),
        reason TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE(transactionId, generation, role, terminal)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS runner_cleanup_due ON runner_cleanup_queue(next_attempt_at);
      CREATE TABLE IF NOT EXISTS worktree_cleanup_queue (
        transactionId TEXT PRIMARY KEY REFERENCES transactions(transactionId), workspace TEXT NOT NULL, reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'blocked')), blocked_reason TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS worktree_cleanup_due ON worktree_cleanup_queue(status, next_attempt_at);
      CREATE TABLE IF NOT EXISTS transaction_sessions (
        launch_key TEXT PRIMARY KEY, transactionId TEXT NOT NULL REFERENCES transactions(transactionId), generation INTEGER NOT NULL,
        role TEXT NOT NULL, sessionId TEXT NOT NULL, piSession TEXT, terminal TEXT, terminalName TEXT,
        started_at INTEGER NOT NULL, closed_at INTEGER, close_reason TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS transaction_sessions_history ON transaction_sessions(transactionId, generation, started_at);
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
        receipt TEXT, invalidated TEXT, consumed_at INTEGER,
        reconcile_next_attempt_at INTEGER NOT NULL DEFAULT 0, reconcile_retry_count INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS approvals_worker_pending_v2 ON approvals(transactionId)
        WHERE scope NOT IN ('tx-recovery', 'discord-supplement') AND receipt IS NULL AND invalidated IS NULL;
      DROP INDEX IF EXISTS approvals_worker_pending;
      CREATE UNIQUE INDEX IF NOT EXISTS approvals_recovery_pending ON approvals(transactionId) WHERE scope = 'tx-recovery' AND receipt IS NULL AND invalidated IS NULL;
      DROP INDEX IF EXISTS approvals_pending;
      CREATE TABLE IF NOT EXISTS issue_origin_links (
        approval_id TEXT PRIMARY KEY NOT NULL REFERENCES approvals(approvalId),
        origin_tx_id TEXT NOT NULL REFERENCES transactions(transactionId),
        target_repository TEXT NOT NULL, issue_number INTEGER NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS issue_origin_links_tx ON issue_origin_links(origin_tx_id);
      CREATE INDEX IF NOT EXISTS issue_origin_links_issue ON issue_origin_links(target_repository, issue_number);
      CREATE TABLE IF NOT EXISTS phase_handoffs (
        handoffKey TEXT PRIMARY KEY, transactionId TEXT NOT NULL REFERENCES transactions(transactionId),
        generation INTEGER NOT NULL, version INTEGER NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL,
        handoff TEXT NOT NULL, created_at INTEGER NOT NULL, presented_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS phase_handoffs_pending ON phase_handoffs(created_at) WHERE presented_at IS NULL;
      CREATE TABLE IF NOT EXISTS handoff_presentations (
        cache_key TEXT PRIMARY KEY, body TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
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
      CREATE TABLE IF NOT EXISTS bucket_channel_reminders (
        channel_id TEXT NOT NULL, window_start TEXT NOT NULL, scope TEXT NOT NULL, fingerprint TEXT NOT NULL, body TEXT,
        attempted_at INTEGER, message_id TEXT, PRIMARY KEY (channel_id, window_start)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS dialogue_buckets (
        guild_id TEXT NOT NULL, parent_channel_id TEXT NOT NULL, scope_hash TEXT NOT NULL, utc_hour TEXT NOT NULL,
        conversation_id INTEGER, allowed_repos_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (guild_id, parent_channel_id, scope_hash, utc_hour), UNIQUE (conversation_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS dialogue_turns (
        discord_message_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, parent_channel_id TEXT NOT NULL,
        actual_channel_id TEXT NOT NULL, scope_hash TEXT NOT NULL, utc_hour TEXT NOT NULL,
        conversation_id INTEGER, request_id TEXT NOT NULL UNIQUE, submission_id INTEGER, author_id TEXT NOT NULL,
        inbound_text TEXT NOT NULL, reference_message_id TEXT, status TEXT NOT NULL CHECK(status IN ('queued','outbox','done','withheld')),
        reply_segments_json TEXT NOT NULL DEFAULT '[]', sent_message_ids_json TEXT NOT NULL DEFAULT '[]',
        attempted_segments INTEGER NOT NULL DEFAULT 0, github_calls INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        FOREIGN KEY (guild_id, parent_channel_id, scope_hash, utc_hour)
          REFERENCES dialogue_buckets(guild_id, parent_channel_id, scope_hash, utc_hour)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS dialogue_turns_bucket ON dialogue_turns(guild_id, parent_channel_id, scope_hash, utc_hour, created_at);
      CREATE INDEX IF NOT EXISTS dialogue_turns_unfinished ON dialogue_turns(created_at) WHERE status IN ('queued','outbox');
      CREATE TABLE IF NOT EXISTS dialogue_threads (
        thread_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, parent_channel_id TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS native_action_events (
        delivery_id TEXT PRIMARY KEY, pointer TEXT NOT NULL,
        next_attempt_at INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS presentation_closed_objects (
        repository TEXT NOT NULL, object_kind TEXT NOT NULL, object_number INTEGER NOT NULL,
        PRIMARY KEY (repository, object_kind, object_number)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS presentation_pending (
        effect_key TEXT PRIMARY KEY, destination TEXT NOT NULL, notice_json TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS presentation_slots (
        slot_key TEXT PRIMARY KEY, channel_id TEXT NOT NULL, thread_id TEXT NOT NULL, message_id TEXT NOT NULL,
        disposition TEXT NOT NULL, digest TEXT NOT NULL, update_count INTEGER NOT NULL DEFAULT 1,
        format_version TEXT NOT NULL DEFAULT 'v2', last_notice_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        pending_sync INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS discord_message_mappings (
        key TEXT PRIMARY KEY, channel_id TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS work_index (
        work_id TEXT PRIMARY KEY,
        repository TEXT NOT NULL,
        target TEXT,
        anchor_task_id TEXT NOT NULL,
        child_conversation_id TEXT NOT NULL,
        discord_scope_id TEXT NOT NULL,
        disposition TEXT CHECK (disposition IN ('handed_off', 'stopped'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS effects (
        effect_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL REFERENCES work_index(work_id),
        intent TEXT NOT NULL,
        canonical_payload_summary TEXT NOT NULL,
        approval_ref TEXT,
        remote_receipt TEXT,
        settlement TEXT NOT NULL CHECK (settlement IN ('open', 'receipt', 'unknown')),
        CHECK (
          (settlement = 'receipt' AND remote_receipt IS NOT NULL AND length(trim(remote_receipt, char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0)
          OR (settlement IN ('open', 'unknown') AND remote_receipt IS NULL)
        )
      ) STRICT;
      CREATE INDEX IF NOT EXISTS effects_by_work ON effects(work_id, effect_id);
      `);
      if (!events.db.prepare("PRAGMA table_info(transactions)").all().some(({ name }) => name === "terminalCreatedMs")) {
        events.db.exec("ALTER TABLE transactions ADD COLUMN terminalCreatedMs INTEGER");
      }
      const nativeActionColumns = events.db.prepare("PRAGMA table_info(native_action_events)").all();
      if (!nativeActionColumns.some(({ name }) => name === "next_attempt_at")) {
        events.db.exec("ALTER TABLE native_action_events ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0");
      }
      if (!nativeActionColumns.some(({ name }) => name === "retry_count")) {
        events.db.exec("ALTER TABLE native_action_events ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0");
      }
      const approvalColumns = events.db.prepare("PRAGMA table_info(approvals)").all();
      if (!approvalColumns.some(({ name }) => name === "reconcile_next_attempt_at")) {
        events.db.exec("ALTER TABLE approvals ADD COLUMN reconcile_next_attempt_at INTEGER NOT NULL DEFAULT 0");
      }
      if (!approvalColumns.some(({ name }) => name === "reconcile_retry_count")) {
        events.db.exec("ALTER TABLE approvals ADD COLUMN reconcile_retry_count INTEGER NOT NULL DEFAULT 0");
      }
      if (!events.db.prepare("PRAGMA table_info(transactions)").all().some(({ name }) => name === "object_title")) {
        events.db.exec("ALTER TABLE transactions ADD COLUMN object_title TEXT");
      }
      const mappingColumns = events.db.prepare("PRAGMA table_info(discord_message_mappings)").all();
      if (!mappingColumns.some(({ name }) => name === "format_version")) {
        events.db.exec("ALTER TABLE discord_message_mappings ADD COLUMN format_version TEXT NOT NULL DEFAULT 'legacy'");
      }
      if (!mappingColumns.some(({ name }) => name === "target_repository")) {
        events.db.exec("ALTER TABLE discord_message_mappings ADD COLUMN target_repository TEXT");
      }
      if (!mappingColumns.some(({ name }) => name === "issue_number")) {
        events.db.exec("ALTER TABLE discord_message_mappings ADD COLUMN issue_number INTEGER");
      }
      if (!events.db.prepare("PRAGMA table_info(presentation_slots)").all().some(({name}) => name === "pending_sync")) {
        events.db.exec(`ALTER TABLE presentation_slots ADD COLUMN pending_sync INTEGER NOT NULL DEFAULT 0;
          UPDATE presentation_slots SET pending_sync = 1, last_notice_json = json_set(last_notice_json,'$.badge',
            CASE json_extract(last_notice_json,'$.lifecycle') WHEN 'superseded' THEN '已更新 · 见最新消息' ELSE '已结束' END)
          WHERE disposition = 'action' AND json_extract(last_notice_json,'$.lifecycle') IN ('superseded','resolved')`);
      }
      events.db.exec("CREATE INDEX IF NOT EXISTS presentation_slots_pending_sync ON presentation_slots(updated_at) WHERE pending_sync = 1");
      const reviewColumns = events.db.prepare("PRAGMA table_info(transaction_review_sessions)").all();
      if (!reviewColumns.some(({ name }) => name === "terminalName")) {
        events.db.exec("ALTER TABLE transaction_review_sessions ADD COLUMN terminalName TEXT");
      }
      if (!reviewColumns.some(({ name }) => name === "terminalCreatedMs")) {
        events.db.exec("ALTER TABLE transaction_review_sessions ADD COLUMN terminalCreatedMs INTEGER");
      }
      if (!events.db.prepare("PRAGMA table_info(transaction_leases)").all().some(({ name }) => name === "counts_slot")) {
        events.db.exec(`ALTER TABLE transaction_leases ADD COLUMN counts_slot INTEGER NOT NULL DEFAULT 1 CHECK(counts_slot IN (0, 1));
          UPDATE transaction_leases SET counts_slot = 0 WHERE transactionId IN
            (SELECT transactionId FROM transactions WHERE status = 'waiting-approval');`);
      }
      const transactionColumns = new Set(events.db.prepare("PRAGMA table_info(transactions)").all().map(({ name }) => name));
      for (const [name, type] of Object.entries({ last_progress_at: "INTEGER", stalled_since: "INTEGER", stall_reason: "TEXT",
        ready_at: "INTEGER", resuming: "INTEGER NOT NULL DEFAULT 0", queue_block_reason: "TEXT", queue_position: "INTEGER",
        hc_state: "TEXT", hc_status: "TEXT", hc_turn: "TEXT", hc_active_children: "INTEGER",
        hc_finished_children: "TEXT", hc_seen_active_children: "TEXT", hc_observed_at: "INTEGER" })) {
        if (!transactionColumns.has(name)) events.db.exec(`ALTER TABLE transactions ADD COLUMN ${name} ${type}`);
      }
      if (!transactionColumns.has("last_progress_at")) {
        events.db.exec(`UPDATE transactions SET last_progress_at = updated_at, ready_at = updated_at;
          INSERT INTO transaction_sessions (launch_key, transactionId, generation, role, sessionId, piSession, terminal, terminalName,
            started_at, closed_at, close_reason)
          SELECT 'legacy:' || transactionId, transactionId, generation, role, sessionId, piSession, terminal, terminalName,
            updated_at, CASE WHEN status = 'completed' THEN updated_at END, CASE WHEN status = 'completed' THEN status END
          FROM transactions WHERE terminal IS NOT NULL;
          INSERT INTO transaction_sessions (launch_key, transactionId, generation, role, sessionId, terminal, terminalName, started_at)
          SELECT 'legacy-review:' || s.transactionId, s.transactionId, s.generation, 'review', s.sessionId, s.terminal, s.terminalName, t.updated_at
          FROM transaction_review_sessions s JOIN transactions t USING(transactionId);
          UPDATE transaction_leases SET counts_slot = 0 WHERE counts_slot <> 0 AND (lease_until <= ${Math.trunc(this.now())}
            OR transactionId IN (SELECT transactionId FROM transactions WHERE status <> 'running'));`);
        for (const tx of this.active()) {
          if (tx.status.startsWith("waiting-")) this.parkRunners(tx, tx.waitingReason ?? tx.status);
          if (tx.status === "running" && this.recordedRunnerExit(tx)) this.markQueued(tx.transactionId, tx.nextProbe);
        }
      }
      const columns = events.db.prepare("PRAGMA table_info(transaction_effects)").all();
      if (!columns.some(({ name }) => name === "message_summary")) {
        events.db.exec("ALTER TABLE transaction_effects ADD COLUMN message_summary TEXT");
      }
      if (!events.db.prepare("PRAGMA table_info(approvals)").all().some(({ name }) => name === "handoff")) {
        events.db.exec("ALTER TABLE approvals ADD COLUMN handoff TEXT");
      }
      if (!events.db.prepare("PRAGMA table_info(approvals)").all().some(({ name }) => name === "binding")) {
      events.db.exec("ALTER TABLE approvals ADD COLUMN binding TEXT");
    }
    if (!events.db.prepare("PRAGMA table_info(transactions)").all().some(({ name }) => name === "discord_scope")) {
      events.db.exec("ALTER TABLE transactions ADD COLUMN discord_scope TEXT");
    }
    const auditColumns = events.db.prepare("PRAGMA table_info(approval_audit)").all();
      if (!auditColumns.some(({ name }) => name === "transactionId")) {
        events.db.exec("ALTER TABLE approval_audit ADD COLUMN transactionId TEXT");
      }
      events.db.exec(`
        -- SQLite appends ascending rowid to each index key. A reverse scan orders both keys descending.
        CREATE INDEX IF NOT EXISTS transactions_updated ON transactions(updated_at);
        CREATE INDEX IF NOT EXISTS transaction_effects_transaction_created ON transaction_effects(transactionId, created_at, key);
        CREATE INDEX IF NOT EXISTS discord_message_mappings_target ON discord_message_mappings(channel_id, message_id);
        CREATE INDEX IF NOT EXISTS presentation_slots_discord_target ON presentation_slots(thread_id, message_id);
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

  updateObjectTitle(ref: ObjectRef, title: string) {
    this.run(`UPDATE transactions SET object_title = ? WHERE repository_id = ? AND object_kind = ? AND object_number = ? AND object_title IS NOT ?`,
      title, ref.repository.id, ref.object.kind, ref.object.number, title);
  }

  queueNativeAction(deliveryId: string, pointer: object) {
    this.run("INSERT INTO native_action_events (delivery_id, pointer) VALUES (?, ?) ON CONFLICT DO NOTHING", deliveryId, JSON.stringify(pointer));
  }

  nativeActions<T>(now = this.now()): T[] {
    return this.events.db.prepare("SELECT pointer FROM native_action_events WHERE next_attempt_at <= ? ORDER BY rowid")
      .all(now).map(({ pointer }) => decode<T>(pointer));
  }

  dueNativeActions<T>(now = this.now()): { deliveryId: string; pointer: T; retryCount: number }[] {
    return this.events.db.prepare("SELECT delivery_id, pointer, retry_count FROM native_action_events WHERE next_attempt_at <= ? ORDER BY rowid")
      .all(now).map(({ delivery_id, pointer, retry_count }) => ({
        deliveryId: delivery_id as string,
        pointer: decode<T>(pointer),
        retryCount: retry_count as number,
      }));
  }

  deferNativeAction(deliveryId: string, nextAttemptAt: number) {
    this.run("UPDATE native_action_events SET next_attempt_at = ?, retry_count = retry_count + 1 WHERE delivery_id = ?",
      nextAttemptAt, deliveryId);
  }

  finishNativeAction(deliveryId: string) {
    this.run("DELETE FROM native_action_events WHERE delivery_id = ?", deliveryId);
  }

  private get(sql: string, ...args: SQLInputValue[]) { return this.events.db.prepare(sql).get(...args); }
  private run(sql: string, ...args: SQLInputValue[]) { return this.events.db.prepare(sql).run(...args).changes; }

  admit(intent: RouteIntent, workspace: string): Transaction {
    if (!intent.envelope) throw new Error("missing_dispatch_envelope");
    return this.insertDispatch(intent.envelope, intent.ref.repository.id, intent.state, workspace);
  }

  admitDiscord(envelope: DiscordDispatchEnvelope, workspace: string, scope: DiscordDispatchScope, hold = false) {
    if (!validDiscordDispatch(envelope)) throw new DurableError(400, "invalid_discord_dispatch");
    return this.insertDispatch(envelope, 0, { kind: "discord_request", title: discordRequestTitle(envelope.object.title ?? envelope.object.summary, envelope.action),
      scopeFingerprint: stableKey("discord-request", envelope.requestId, envelope.object.requester.authorizationReceipt) }, workspace, scope, hold);
  }

  private insertDispatch(envelope: DispatchEnvelope, repositoryId: number, state: ObjectState | DiscordRequestState,
    workspace: string, scope?: DiscordDispatchScope, hold = false): Transaction {
    return this.events.atomic(() => {
      const { transactionId, requestId, role } = envelope;
      const session = randomUUID();
      const inserted = this.run(`INSERT INTO transactions (transactionId, requestId, envelope, repository, repository_id,
        object_kind, object_number, head_sha, observed, phase, status, version, checkpoint, role, sessionId, generation,
        workspace, piSession, terminal, terminalName, replayAfter, waitingReason, summary, nextProbe, updated_at, discord_scope, ready_at, last_progress_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatch', ?,
        1, NULL, ?, ?, 1, ?, ?, NULL, NULL, ?, NULL, ?, 0, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, transactionId, requestId,
      JSON.stringify(envelope), envelope.repository.toLowerCase(), repositoryId, envelope.object.kind,
      "number" in envelope.object ? envelope.object.number : 0, "headSha" in envelope.object ? envelope.object.headSha : null, JSON.stringify(state),
      hold ? "waiting-approval" : "queued", role, session, workspace, session, this.events.cursor().persisted,
      envelope.description, this.now(), scope ? JSON.stringify(scope) : null, this.now(), this.now());
      if ((inserted || state.kind !== "discord_request") && state.title != null) this.run("UPDATE transactions SET object_title = ? WHERE transactionId = ?", state.title, transactionId);
      if (inserted) {
        this.updateLedger(transactionId);
        this.bucketEntry(`tx:${transactionId}`, "dispatch", transactionId, `创建事务 · ${envelope.action}\n${envelope.description}`);
      }
      const tx = this.transaction(transactionId);
      if (!tx || tx.requestId !== requestId || JSON.stringify(tx.envelope) !== JSON.stringify(envelope) || JSON.stringify(tx.discordScope) !== JSON.stringify(scope)) {
        throw new Error("dispatch_request_conflict");
      }
      return tx;
    });
  }

  transaction(id: string): Transaction | undefined {
    // Approval decisions can advance without changing the worker's Phase version.
    const row = this.get(`SELECT transactions.*, transactions.rowid AS queueOrder, (SELECT coalesce(sum(version), 0) FROM approvals
      WHERE approvals.transactionId = transactions.transactionId) AS approvalRevision
      FROM transactions WHERE transactionId = ?`, id);
    if (!row) return;
    const envelope = decode<DispatchEnvelope>(row.envelope);
    return { ...row, objectTitle: row.object_title, envelope, observed: decode(row.observed),
      lastProgressAt: row.last_progress_at, stalledSince: row.stalled_since, stallReason: row.stall_reason, hcObservedAt: row.hc_observed_at,
      readyAt: row.ready_at, resuming: row.resuming === 1, queueBlockReason: row.queue_block_reason, queuePosition: row.queue_position,
      discordScope: row.discord_scope ? decode<DiscordDispatchScope>(row.discord_scope) : undefined,
      ref: { repository: { id: row.repository_id as number, fullName: row.repository as string },
        object: envelope.object.kind === "discord_request" ? { kind: "discord_request", number: 0, sourceMessageUrl: envelope.object.sourceMessageUrl }
          : { kind: envelope.object.kind, number: envelope.object.number } } } as Transaction;
  }

  active(): Transaction[] {
    return this.events.db.prepare("SELECT transactionId FROM active_ledger ORDER BY rowid").all()
      .map(({ transactionId }) => this.transaction(transactionId as string)!);
  }

  activeIssue(repository: string, issueNumber: number) {
    return this.activeObject(repository, "issue", issueNumber, false);
  }

  activeObject(repository: string, kind: "issue" | "pull_request", number: number, consult: boolean) {
    const discordNumber = kind === "issue" ? "json_extract(envelope, '$.object.issueNumber')"
      : "coalesce(json_extract(envelope, '$.object.pullRequestNumber'), json_extract(discord_scope, '$.pullRequestNumber'))";
    const row = this.get(`SELECT transactionId FROM transactions
      WHERE repository = ? AND status NOT IN ('completed', 'cancelled') AND (json_extract(envelope, '$.action') = 'CONSULT') = ?
        AND (? = 0 OR status <> 'waiting-human')
        AND ((object_kind = ? AND object_number = ?) OR (object_kind = 'discord_request' AND ${discordNumber} = ?))
      ORDER BY (json_extract(envelope, '$.action') = 'EXEC') DESC, rowid LIMIT 1`,
    repository, Number(consult), Number(consult), kind, number, number);
    return row ? this.transaction(String(row.transactionId)) : undefined;
  }

  reusedConsult(eventKey: string) {
    const row = this.get("SELECT receipt FROM event_callback_receipts WHERE transactionId = 'discord-consult-reuse' AND requestId = ?", eventKey);
    return row ? this.transaction(decode<string>(row.receipt)) : undefined;
  }

  recordConsultReuse(eventKey: string, transactionId: string) {
    this.run("INSERT INTO event_callback_receipts VALUES ('discord-consult-reuse', ?, '{}', ?)", eventKey, JSON.stringify(transactionId));
  }

  supplementTarget(eventKey: string) {
    const row = this.get("SELECT transactionId FROM event_deliveries WHERE eventKey = ? LIMIT 1", eventKey);
    return row?.transactionId as string | undefined;
  }

  hasPendingSupplement(transactionId: string) {
    return !!this.get(`SELECT 1 FROM event_deliveries WHERE transactionId = ? AND receipt IS NULL AND stale = 0
      AND json_type(payload, '$.supplement') = 'object' LIMIT 1`, transactionId);
  }

  private updateLedger(id: string): void {
    const tx = this.transaction(id)!;
    if (terminalStatus(tx.status)) this.run("DELETE FROM active_ledger WHERE transactionId = ?", id);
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

  private bucketEntry(key: string, category: BucketCategory, transactionId: string, text: string,
    eventTime = new Date(this.now()).toISOString(), session?: Pick<Transaction, "generation" | "sessionId" | "piSession" | "terminal">) {
    const row = this.get("SELECT repository, object_kind, object_number FROM transactions WHERE transactionId = ?", transactionId)!;
    this.events.queueBucketEntry({ key, category, transactionId, text, eventTime, ...session && {
      generation: session.generation, sessionId: session.sessionId, piSession: session.piSession, terminal: session.terminal,
    },
      repository: row.repository as string, objectKind: row.object_kind as string, objectNumber: row.object_number as number });
  }

  rebuildLedgerIndex() { rebuildBucketLedgerIndex(this.events.db); }

  phase(tx: Transaction, phase: string, status: Status, summary: string, checkpoint: string | null, reason: string | null,
    handoff: Handoff | null = null) {
    return this.events.atomic(() => {
      const changed = this.run(`UPDATE transactions SET phase = ?, status = ?, summary = ?, checkpoint = ?, waitingReason = ?,
        version = version + 1, updated_at = ?, last_progress_at = ?, stalled_since = NULL, stall_reason = NULL,
        queue_position = NULL, queue_block_reason = NULL
        WHERE transactionId = ? AND version = ? AND generation = ? AND status NOT IN ('completed', 'cancelled')`,
      phase, status, summary, checkpoint, reason, this.now(), this.now(), tx.transactionId, tx.version, tx.generation);
      if (!changed) throw new DurableError(409, "transaction_changed");
      if (status === "queued" && tx.status !== "queued") {
        this.run("UPDATE transactions SET ready_at = ?, resuming = 1, nextProbe = 0 WHERE transactionId = ?", this.now(), tx.transactionId);
      }
      if (status !== "running") {
        this.run("UPDATE transaction_leases SET counts_slot = 0 WHERE transactionId = ? AND counts_slot = 1", tx.transactionId);
        if (tx.status === "running" || terminalStatus(status)) this.parkRunners(tx, reason ?? status);
      }
      if (phase !== tx.phase || terminalStatus(status)) {
        this.run(`${resolveActionSlot}
          WHERE ${openAction} AND json_extract(last_notice_json,'$.transactionId') = ?
          AND json_extract(last_notice_json,'$.phase') <> ?`, tx.transactionId, phase);
      }
      const category = status === "waiting-human" ? "blocker" : tx.status === "waiting-human" ? "recovery" : "phase";
      this.bucketEntry(`phase:${tx.transactionId}:${tx.generation}:${tx.version + 1}`, category, tx.transactionId,
        `${phase} · ${status}\n${[summary, reason].filter(Boolean).join("\n")}`, undefined, status.startsWith("waiting-") || terminalStatus(status) ? tx : undefined);
      if (handoff) {
        const key = `phase-handoff:${tx.transactionId}:${tx.version + 1}`;
        this.run(`INSERT INTO phase_handoffs VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          key, tx.transactionId, tx.generation, tx.version + 1, phase, status, JSON.stringify(handoff), this.now());
        this.bucketEntry(key, "phase", tx.transactionId, `交接 · ${phase} · ${status}\n${handoff.summary}`, undefined, tx);
      }
      if (status === "completed" && handoff?.evidence?.length) this.recordIssueOrigins(tx, handoff.evidence);
      if (terminalStatus(status)) {
        const now = this.now();
        this.run(`INSERT INTO worktree_cleanup_queue (transactionId, workspace, reason, next_attempt_at, created_at, updated_at)
          SELECT transactionId, workspace, ?, ?, ?, ? FROM transactions WHERE transactionId = ? AND workspace <> ''`, status, now, now, now, tx.transactionId);
        const invalidated = this.events.db.prepare(`UPDATE approvals SET invalidated = ?, version = version + 1
          WHERE transactionId = ? AND receipt IS NULL AND invalidated IS NULL RETURNING approvalId, version`).all(`transaction_${status}`, tx.transactionId);
        for (const { approvalId, version } of invalidated) {
          this.bucketEntry(`approval-invalidation:${approvalId}:${version}`, "approval", tx.transactionId, status === "completed" ? "审批失效 · 事务已完成" : "审批失效 · 事务已取消");
        }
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
    });
  }

  private approvedIssueDraft(approval: Approval) {
    const binding = approval.binding;
    const receipt = approval.receipt?.issueCreate;
    if (!binding?.issue || approval.receipt?.decision !== "approve" || !receipt ||
      receipt.approvalId !== approval.approvalId || receipt.transactionId !== approval.transactionId ||
      receipt.generation !== approval.generation || receipt.version !== binding.transactionVersion ||
      receipt.targetRepository !== binding.issue.targetRepository || receipt.draftHash !== binding.issue.draftHash ||
      receipt.initialStage !== binding.issue.draft.initialStage) return;
    return binding.issue;
  }

  canRegisterIssueCreation(tx: Transaction, approvalId?: string) {
    const rows = this.events.db.prepare(`SELECT * FROM approvals WHERE transactionId = ? AND generation = ? AND scope = 'issue-create'
      AND consumed_at IS NOT NULL AND invalidated IS NULL AND (? IS NULL OR approvalId = ?)`)
      .all(tx.transactionId, tx.generation, approvalId ?? null, approvalId ?? null);
    return rows.some(row => this.approvedIssueDraft(this.readApproval(row)!));
  }

  private recordIssueOrigins(tx: Transaction, evidence: NonNullable<Handoff["evidence"]>) {
    for (const { repository, issueNumber, approvalId } of this.approvedIssueEvidence(tx, evidence)) {
      this.run(`INSERT INTO issue_origin_links (approval_id, origin_tx_id, target_repository, issue_number, created_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, approvalId, tx.transactionId, repository, issueNumber, this.now());
    }
  }

  private approvedIssueEvidence(tx: Transaction, evidence: NonNullable<Handoff["evidence"]>) {
    const parseIssue = (url: string | null | undefined): CreatedIssue | undefined => {
      const match = url && /^https:\/\/github\.com\/([A-Za-z\d_.-]+\/[A-Za-z\d_.-]+)\/issues\/([1-9]\d*)(?![\s\S])/.exec(url);
      if (!match) return;
      const issueNumber = Number(match[2]);
      if (Number.isSafeInteger(issueNumber)) return { repository: match[1].toLowerCase(), issueNumber };
    };
    const matches: (CreatedIssue & { approvalId: string })[] = [];
    const candidates = new Map<string, Set<number>>();
    for (const { url } of evidence) {
      const candidate = parseIssue(url);
      if (!candidate) continue;
      const { repository, issueNumber } = candidate;
      if (tx.ref.object.kind === "issue" && tx.ref.repository.fullName.toLowerCase() === repository &&
        tx.ref.object.number === issueNumber) continue;
      const numbers = candidates.get(repository) ?? new Set<number>();
      numbers.add(issueNumber);
      candidates.set(repository, numbers);
    }
    if (!candidates.size) return matches;
    const approvals = this.events.db.prepare(`SELECT * FROM approvals WHERE transactionId = ?
      AND scope = 'issue-create' AND consumed_at IS NOT NULL ORDER BY rowid DESC`).all(tx.transactionId);
    const withoutReceipt: { repository: string; approvalId: string }[] = [];
    for (const row of approvals) {
      const approval = this.readApproval(row)!;
      const issue = this.approvedIssueDraft(approval);
      if (!issue) continue;
      const numbers = candidates.get(issue.targetRepository);
      if (!numbers?.size) continue;
      if (approval.invalidated || approval.generation !== tx.generation) {
        // Revocation closes the write grant. An earlier worker ACK can still establish provenance.
        const historical = approval.invalidated === "issue_draft_superseded" && approval.generation <= tx.generation ||
          approval.invalidated === "transaction_generation_changed" && approval.generation < tx.generation;
        if (!historical || !this.get(
          `SELECT 1 FROM transaction_effects WHERE key = ? AND CASE WHEN json_valid(receipt) THEN
            json_extract(receipt, '$.transactionId') = ? AND json_extract(receipt, '$.generation') = ? AND json_extract(receipt, '$.role') = ? END`,
          stableKey("approval-delivery", approval.approvalId), tx.transactionId, approval.generation, tx.role)) continue;
      }
      const effect = this.effect(`work:${tx.transactionId}:issue-create:${approval.approvalId}`);
      const created = effect?.transactionId === tx.transactionId && effect.kind === "work" ? parseIssue(effect.receipt) : undefined;
      if (created?.repository === issue.targetRepository) {
        if (numbers.delete(created.issueNumber)) matches.push({ ...created, approvalId: approval.approvalId });
      } else {
        withoutReceipt.push({ repository: issue.targetRepository, approvalId: approval.approvalId });
      }
    }
    for (const { repository, approvalId } of withoutReceipt) {
      const numbers = candidates.get(repository);
      if (numbers?.size !== 1) continue;
      matches.push({ repository, issueNumber: [...numbers][0], approvalId });
      candidates.delete(repository);
    }
    return matches;
  }

  issueOrigins(query: { originTxId: string } | { targetRepository: string; issueNumber: number }): IssueOriginLink[] {
    const byTransaction = "originTxId" in query;
    return this.events.db.prepare(`SELECT origin_tx_id AS originTxId, target_repository AS targetRepository,
      issue_number AS issueNumber, approval_id AS approvalId, created_at AS createdAt FROM issue_origin_links
      WHERE ${byTransaction ? "origin_tx_id = ?" : "target_repository = ? AND issue_number = ?"} ORDER BY created_at, approval_id`)
      .all(...(byTransaction ? [query.originTxId] : [query.targetRepository.toLowerCase(), query.issueNumber]))
      .map(row => ({ ...row }) as IssueOriginLink);
  }

  phaseHandoff(transactionId: string, phase?: string) {
    const row = this.get(`SELECT * FROM phase_handoffs WHERE transactionId = ? AND (? IS NULL OR phase = ?)
      ORDER BY version DESC, rowid DESC LIMIT 1`, transactionId, phase ?? null, phase ?? null);
    return row && ({ ...row, handoff: decode<Handoff>(row.handoff) } as PhaseHandoffRecord);
  }

  blockerHandoff(tx: Transaction): Pick<PhaseHandoffRecord, "handoffKey" | "handoff"> | undefined {
    const row = this.get(`SELECT handoffKey, handoff FROM phase_handoffs
      WHERE transactionId = ? AND generation = ? AND version = ? AND status = 'waiting-human'`,
      tx.transactionId, tx.generation, tx.version);
    return row && { handoffKey: String(row.handoffKey), handoff: decode<Handoff>(row.handoff) };
  }

  pendingPhaseHandoffs(): PhaseHandoffRecord[] {
    const rows = this.events.db.prepare(`SELECT * FROM phase_handoffs WHERE presented_at IS NULL AND status <> 'waiting-human' ORDER BY created_at, rowid`).all();
    return rows.map((row) => ({ ...row, handoff: decode<Handoff>(row.handoff) }) as PhaseHandoffRecord);
  }

  completedIssue(tx: Transaction, item: PhaseHandoffRecord): CreatedIssue | undefined {
    if (tx.envelope.action !== "ISSUE_CREATE" || tx.status !== "completed" || item.status !== "completed" ||
      item.transactionId !== tx.transactionId || item.generation !== tx.generation || item.version !== tx.version) return;
    const matches = this.approvedIssueEvidence(tx, item.handoff.evidence ?? []);
    if (matches.length === 1) {
      const { repository, issueNumber } = matches[0];
      return { repository, issueNumber };
    }
  }

  getPresentedHandoff(key: string): string | undefined {
    return this.events.db.prepare("SELECT body FROM handoff_presentations WHERE cache_key = ?").get(key)?.body as string | undefined;
  }

  savePresentedHandoff(key: string, body: string) {
    this.events.db.prepare(`INSERT INTO handoff_presentations VALUES (?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET body = excluded.body, created_at = excluded.created_at`).run(key, body, this.now());
  }

  markPhaseHandoffPresented(handoffKey: string) {
    this.run("UPDATE phase_handoffs SET presented_at = ? WHERE handoffKey = ? AND presented_at IS NULL", this.now(), handoffKey);
  }

  private queueRunnerCleanup(tx: Transaction, target: Omit<RunnerCleanupTarget, "workspace">, role: RunnerCleanupEntry["role"],
    mode: RunnerCleanupMode, reason: string) {
    const now = this.now();
    this.run(`INSERT INTO runner_cleanup_queue
      (terminal, terminalName, terminalCreatedMs, workspace, transactionId, generation, role, mode, reason, next_attempt_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(transactionId, generation, role, terminal) DO UPDATE SET
        terminalName = coalesce(excluded.terminalName, runner_cleanup_queue.terminalName),
        terminalCreatedMs = coalesce(excluded.terminalCreatedMs, runner_cleanup_queue.terminalCreatedMs),
        mode = CASE WHEN excluded.mode = 'close' THEN 'close' ELSE runner_cleanup_queue.mode END,
        reason = CASE WHEN excluded.mode = 'close' THEN excluded.reason ELSE runner_cleanup_queue.reason END,
        next_attempt_at = CASE WHEN excluded.mode = 'close' AND runner_cleanup_queue.mode = 'remove-finished'
          THEN excluded.next_attempt_at ELSE runner_cleanup_queue.next_attempt_at END`,
    target.terminal, target.terminalName, target.terminalCreatedMs, tx.workspace, tx.transactionId, tx.generation, role, mode, reason, now, now);
  }

  private queueClosedRunners(tx: Transaction, reason: string) {
    const { terminal, terminalName, terminalCreatedMs } = tx;
    if (terminal && (reason === "handoff" || !this.recordedRunnerExit(tx))) {
      this.queueRunnerCleanup(tx, { terminal, terminalName, terminalCreatedMs }, "primary", "close", reason);
    }
    const review = this.get(`SELECT terminal, terminalName, terminalCreatedMs FROM transaction_review_sessions
      WHERE transactionId = ? AND generation = ? AND terminal IS NOT NULL`, tx.transactionId, tx.generation) as
      Omit<RunnerCleanupTarget, "workspace"> | undefined;
    if (review) this.queueRunnerCleanup(tx, review, "review", "close", `${reason}-review`);
    this.run(`UPDATE transaction_sessions SET closed_at = ?, close_reason = ? WHERE transactionId = ?
      AND generation = ? AND closed_at IS NULL`, this.now(), reason, tx.transactionId, tx.generation);
  }

  private parkRunners(tx: Transaction, reason: string) {
    this.queueClosedRunners(tx, reason);
    if (this.run(`DELETE FROM transaction_review_sessions WHERE transactionId = ? AND generation = ?`, tx.transactionId, tx.generation)) {
      this.run(`UPDATE event_subscriptions SET state = 'inactive', deactivationSequence = ?, deactivationPosition = ?, replayPending = 0
        WHERE transactionId = ? AND generation = ? AND role <> ? AND state = 'active'`,
      this.events.cursor().persisted, this.events.inboxPosition(), tx.transactionId, tx.generation, tx.role);
      this.run(`UPDATE event_deliveries SET stale = 1, updated_at = ? WHERE transactionId = ? AND receipt IS NULL AND stale = 0
        AND json_extract(payload, '$.role') <> ?`, new Date(this.now()).toISOString(), tx.transactionId, tx.role);
    }
  }

  dueWorktreeCleanups(limit: number): WorktreeCleanupEntry[] {
    return this.events.db.prepare(`SELECT q.transactionId, q.workspace, q.attempts FROM worktree_cleanup_queue q
      WHERE ${worktreeCleanupEligible} ORDER BY q.next_attempt_at, q.transactionId LIMIT ?`)
      .all(this.now(), limit) as WorktreeCleanupEntry[];
  }

  worktreeCleanupReady(entry: WorktreeCleanupEntry): boolean {
    return !!this.get(`SELECT 1 FROM worktree_cleanup_queue q
      WHERE q.transactionId = ? AND q.workspace = ? AND q.attempts = ? AND ${worktreeCleanupEligible}`,
    entry.transactionId, entry.workspace, entry.attempts, this.now());
  }

  finishWorktreeCleanup(entry: WorktreeCleanupEntry, outcome: WorktreeCleanupOutcome) {
    const match = "WHERE transactionId = ? AND workspace = ? AND attempts = ? AND status = 'pending'";
    const binding = [entry.transactionId, entry.workspace, entry.attempts];
    const now = this.now();
    if (outcome.status === "removed") this.run(`DELETE FROM worktree_cleanup_queue ${match}`, ...binding);
    else if (outcome.status === "blocked") this.run(`UPDATE worktree_cleanup_queue SET status = 'blocked', blocked_reason = ?,
      updated_at = ? ${match}`, outcome.reason, now, ...binding);
    else this.run(`UPDATE worktree_cleanup_queue SET attempts = attempts + 1, next_attempt_at = ?, updated_at = ? ${match}`,
      now + outcome.delayMs, now, ...binding);
  }

  dueRunnerCleanups(limit: number): RunnerCleanupEntry[] {
    return this.events.db.prepare(`SELECT id, terminal, terminalName, terminalCreatedMs, workspace, transactionId, generation, role, mode, attempts
      FROM runner_cleanup_queue WHERE next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT ?`)
      .all(this.now(), limit) as RunnerCleanupEntry[];
  }

  bindRunnerCleanup(entry: RunnerCleanupEntry, terminal: string, createdMs: number | undefined): RunnerCleanupEntry | undefined {
    const terminalCreatedMs = createdMs ?? null;
    if (this.run(`UPDATE OR IGNORE runner_cleanup_queue SET terminal = ?, terminalCreatedMs = ?
      WHERE id = ? AND terminal = ? AND terminalName IS ? AND terminalCreatedMs IS ? AND mode = ? AND attempts = ?`,
    terminal, terminalCreatedMs, entry.id, entry.terminal, entry.terminalName, entry.terminalCreatedMs, entry.mode, entry.attempts)) {
      return { ...entry, terminal, terminalCreatedMs };
    }
  }

  runnerCleanupConflicts(entry: RunnerCleanupEntry, observed: RunnerCleanupObservation): boolean {
    const createdMs = observed.createdMs ?? null;
    const sameInstance = "terminal = ? AND (? IS NULL OR terminalCreatedMs IS NULL OR terminalCreatedMs = ?)";
    const binding = [entry.terminal, createdMs, createdMs];
    if (this.get(`SELECT 1 FROM transaction_review_sessions WHERE ${sameInstance}`, ...binding)) return true;
    // The crashed primary may still be bound during recovery. It can only authorize removal of its own finished record.
    const removingCrash = entry.mode === "remove-finished" && entry.role === "primary" && observed.state === "finished";
    return !!this.get(`SELECT 1 FROM transactions WHERE status = 'running' AND ${sameInstance}
      AND NOT (? AND transactionId = ? AND generation = ? AND terminalName IS ?)`,
    ...binding, Number(removingCrash), entry.transactionId, entry.generation, entry.terminalName);
  }

  rememberRunnerCleanupIdentity(entry: RunnerCleanupEntry, observed: RunnerCleanupObservation): RunnerCleanupEntry | undefined {
    const terminalName = entry.terminalName ?? observed.name ?? null;
    const terminalCreatedMs = entry.terminalCreatedMs ?? observed.createdMs ?? null;
    const match = "WHERE id = ? AND mode = ? AND attempts = ? AND terminalName IS ? AND terminalCreatedMs IS ?";
    if (this.run(`UPDATE runner_cleanup_queue SET terminalName = ?, terminalCreatedMs = ? ${match}`,
      terminalName, terminalCreatedMs, entry.id, entry.mode, entry.attempts, entry.terminalName, entry.terminalCreatedMs)) {
      return { ...entry, terminalName, terminalCreatedMs };
    }
  }

  finishRunnerCleanup(entry: RunnerCleanupEntry, delayMs?: number) {
    const match = "WHERE id = ? AND mode = ? AND attempts = ? AND terminalName IS ? AND terminalCreatedMs IS ?";
    const binding = [entry.id, entry.mode, entry.attempts, entry.terminalName, entry.terminalCreatedMs];
    if (delayMs === undefined) this.run(`DELETE FROM runner_cleanup_queue ${match}`, ...binding);
    else this.run(`UPDATE runner_cleanup_queue SET attempts = attempts + 1, next_attempt_at = ? ${match}`,
      this.now() + delayMs, ...binding);
  }

  private checkSnapshot(tx: Transaction, owner: string, now: number, claiming = false) {
    const current = this.transaction(tx.transactionId);
    const lease = this.get("SELECT * FROM transaction_leases WHERE transactionId = ?", tx.transactionId) as Lease | undefined;
    if (!current || terminalStatus(current.status) || current.status !== tx.status || current.generation !== tx.generation ||
      current.version !== tx.version || current.terminal !== tx.terminal || current.terminalName !== tx.terminalName ||
      current.terminalCreatedMs !== tx.terminalCreatedMs ||
      current.approvalRevision !== tx.approvalRevision ||
      lease && lease.lease_until > now && (lease.owner !== owner || lease.generation !== tx.generation) &&
        !(claiming && current.status === "queued" && !lease.counts_slot)) {
      throw new DurableError(409, "transaction_changed");
    }
    return { current, lease };
  }

  claim(tx: Transaction, owner: string): boolean {
    return this.events.atomic(() => {
      const now = this.now();
      let snapshot;
      try { snapshot = this.checkSnapshot(tx, owner, now, true); }
      catch (error) {
        if (error instanceof DurableError && error.status === 409) return false;
        throw error;
      }
      const { current, lease } = snapshot;
      if (current.nextProbe > now || current.status !== "running" && current.status !== "queued") return false;
      if (!this.executionSlotAvailable(tx.transactionId, now)) return false;
      if (current.status === "queued") {
        this.run(`UPDATE transactions SET status = 'running', queue_position = NULL, queue_block_reason = NULL
          WHERE transactionId = ?`, tx.transactionId);
        this.updateLedger(tx.transactionId);
      }
      if (lease && lease.lease_until > now && lease.counts_slot) return true;
      this.run(`INSERT INTO transaction_leases (transactionId, owner, generation, lease_until, heartbeat_at, counts_slot)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(transactionId) DO UPDATE SET owner = excluded.owner,
        generation = excluded.generation, lease_until = excluded.lease_until,
        heartbeat_at = CASE WHEN transaction_leases.lease_until > excluded.heartbeat_at AND transaction_leases.generation = excluded.generation
          THEN transaction_leases.heartbeat_at ELSE excluded.heartbeat_at END,
        counts_slot = excluded.counts_slot`, tx.transactionId, owner, tx.generation, now + this.leaseMs, now, 1);
      return true;
    });
  }

  executionCapacity() {
    const row = this.get(`SELECT count(*) AS used, count(*) FILTER (WHERE json_extract(t.envelope, '$.action') = 'CONSULT') AS consultUsed
      FROM transaction_leases l JOIN transactions t USING(transactionId)
      WHERE l.lease_until > ? AND l.counts_slot = 1 AND t.status = 'running'`, this.now())!;
    return { limit: this.maxConcurrent, used: Number(row.used), consultUsed: Number(row.consultUsed) };
  }

  expireExecutionSlots() {
    this.run("UPDATE transaction_leases SET counts_slot = 0 WHERE counts_slot = 1 AND lease_until <= ?", this.now());
  }

  markQueued(id: string, nextProbe = 0) {
    if (this.run(`UPDATE transactions SET status = 'queued', ready_at = ?, resuming = 1, nextProbe = ?,
      stalled_since = NULL, stall_reason = NULL, queue_position = NULL, queue_block_reason = NULL
      WHERE transactionId = ? AND status NOT IN ('queued', 'completed', 'cancelled')`, Math.max(this.now(), nextProbe), nextProbe, id)) {
      this.run("UPDATE transaction_leases SET counts_slot = 0 WHERE transactionId = ? AND counts_slot = 1", id);
      this.updateLedger(id);
    }
  }

  hasPendingDelivery(tx: Transaction) {
    return !!this.get(`SELECT 1 FROM event_deliveries WHERE transactionId = ? AND receipt IS NULL AND stale = 0
      AND json_extract(payload, '$.generation') = ? AND json_extract(payload, '$.sessionId') = ? AND json_extract(payload, '$.role') = ?`,
    tx.transactionId, tx.generation, tx.sessionId, tx.role);
  }

  runnerClosePending(id: string) {
    return !!this.get("SELECT 1 FROM runner_cleanup_queue WHERE transactionId = ? AND mode = 'close'", id);
  }

  recordQueuePlacement(id: string, position: number, reason: QueueBlockReason | null) {
    this.run(`UPDATE transactions SET queue_position = ?, queue_block_reason = ? WHERE transactionId = ? AND status = 'queued'
      AND (queue_position IS NOT ? OR queue_block_reason IS NOT ?)`, position, reason, id, position, reason);
  }

  recordRunnerObservation(tx: Transaction, obs: RunnerObservation) {
    const state = obs.state === "missing" && !obs.inventoryComplete ? "missing-incomplete" : obs.state;
    const binding = [tx.transactionId, tx.generation, tx.version] as const;
    const running = "transactionId = ? AND generation = ? AND version = ? AND status = 'running'";
    const now = this.now();
    if (obs.state !== "live") {
      // Keep the binding's last live baseline across unavailable or incomplete observations.
      this.run(`UPDATE transactions SET hc_state = ?, hc_observed_at = ? WHERE ${running} AND hc_state IS NOT ?`,
        state, now, ...binding, state);
      return this.transaction(tx.transactionId)!;
    }
    const { hcStatus, activeChildren, activeChildIds, recentFinishedChildren } = obs;
    const observedTurn = obs.turn === undefined ? null : String(obs.turn);
    const numericTurn = (turn: unknown) => typeof turn === "string" && /^\d+$/.test(turn) ? BigInt(turn) : null;
    const observedNumber = numericTurn(observedTurn);
    return this.events.atomic(() => {
      const prior = this.get(`SELECT hc_turn, hc_active_children, hc_seen_active_children,
        CASE WHEN json_valid(hc_seen_active_children) THEN
          CASE WHEN json_type(hc_seen_active_children) = 'array' THEN hc_seen_active_children END
        END AS active,
        CASE WHEN json_valid(hc_finished_children) THEN
          CASE WHEN json_type(hc_finished_children) = 'array' THEN hc_finished_children END
        END AS finished FROM transactions WHERE ${running}`, ...binding);
      const priorTurn = typeof prior?.hc_turn === "string" ? prior.hc_turn : null;
      const priorNumber = numericTurn(priorTurn);
      const turn = priorNumber !== null && (observedNumber === null || observedNumber < priorNumber) ? priorTurn : observedTurn;
      const turnAdvanced = priorNumber !== null && observedNumber !== null && observedNumber > priorNumber;
      const priorActive = Number(prior?.hc_active_children ?? 0);
      let effectiveActive = activeChildren;
      let childSpawned: boolean;
      let seenActive = prior?.hc_seen_active_children ?? null;
      const childSet = (stored: unknown) => new Set(stored == null ? [] : decode<unknown[]>(stored).filter(id => typeof id === "string"));
      if (activeChildIds === undefined) {
        if (obs.inventoryComplete === false) effectiveActive = Math.max(priorActive, activeChildren);
        childSpawned = effectiveActive > priorActive;
      } else {
        const previousSeenActive = childSet(prior?.active);
        childSpawned = activeChildIds.some(id => !previousSeenActive.has(id));
        seenActive = JSON.stringify([...new Set([...previousSeenActive, ...activeChildIds])].sort());
      }
      const previousFinished = childSet(prior?.finished);
      const childFinished = recentFinishedChildren.some(id => !previousFinished.has(id));
      const finished = JSON.stringify([...new Set([...previousFinished, ...recentFinishedChildren])].sort());
      this.run(`UPDATE transactions SET hc_state = 'live', hc_status = ?, hc_turn = ?, hc_active_children = ?, hc_finished_children = ?,
        hc_seen_active_children = ?, hc_observed_at = ?, last_progress_at = CASE WHEN
          (hc_status IS NOT NULL AND hc_status <> 'working' AND ? = 'working') OR
          ? OR ? OR ?
          THEN ? ELSE last_progress_at END
        WHERE ${running} AND
          (hc_state IS NOT 'live' OR hc_status IS NOT ? OR hc_turn IS NOT ? OR hc_active_children IS NOT ? OR
            hc_finished_children IS NOT ? OR hc_seen_active_children IS NOT ?)`,
      hcStatus, turn, effectiveActive, finished, seenActive, now, hcStatus, Number(childSpawned), Number(turnAdvanced), Number(childFinished), now,
      ...binding, hcStatus, turn, effectiveActive, finished, seenActive);
      return this.transaction(tx.transactionId)!;
    });
  }

  recordStall(tx: Transaction, reason: LifecycleState["stallReason"], since: number | null) {
    this.run(`UPDATE transactions SET stall_reason = ?, stalled_since = ? WHERE transactionId = ? AND generation = ? AND version = ?
      AND status = 'running' AND (stall_reason IS NOT ? OR stalled_since IS NOT ?)`,
    reason, since, tx.transactionId, tx.generation, tx.version, reason, since);
  }

  noteProgress(tx: Target) {
    this.run("UPDATE transactions SET last_progress_at = ? WHERE transactionId = ? AND generation = ? AND status = 'running'",
      this.now(), tx.transactionId, tx.generation);
  }

  sessions(id: string) {
    return this.events.db.prepare("SELECT * FROM transaction_sessions WHERE transactionId = ? ORDER BY started_at, rowid").all(id);
  }

  executionSlotAvailable(id: string, now = this.now()) {
    const row = this.get(`SELECT count(*) AS n, count(*) FILTER (WHERE json_extract(t.envelope, '$.action') = 'CONSULT') AS consults,
      (SELECT json_extract(envelope, '$.action') FROM transactions WHERE transactionId = ?) AS action
      FROM transaction_leases l JOIN transactions t ON t.transactionId = l.transactionId
      WHERE l.lease_until > ? AND l.counts_slot = 1 AND t.status = 'running' AND l.transactionId <> ?`, id, now, id)!;
    return Number(row.n) < this.maxConcurrent &&
      (row.action !== "CONSULT" || Number(row.consults) < Math.max(1, this.maxConcurrent - 1));
  }

  lease(tx: Target) {
    return this.get("SELECT * FROM transaction_leases WHERE transactionId = ? AND generation = ?",
      tx.transactionId, tx.generation) as Lease | undefined;
  }

  renew(tx: Transaction): number {
    return this.events.atomic(() => {
      const now = this.now();
      const lease = this.lease(tx);
      if (tx.status !== "running" || this.primaryRunnerExited(tx) || !lease ||
        (!lease.counts_slot || lease.lease_until <= now) && !this.executionSlotAvailable(tx.transactionId, now)) {
        throw new DurableError(409, "lease_unavailable");
      }
      this.run(`UPDATE transaction_leases SET heartbeat_at = ?, lease_until = ?, counts_slot = 1 WHERE transactionId = ? AND generation = ?`,
        now, now + this.leaseMs, tx.transactionId, tx.generation);
      return now + this.leaseMs;
    });
  }

  verifyRecoveryReceipts(tx: Transaction, reconciled: ReadonlyMap<string, string>) {
    for (const key of reconciled.keys()) {
      const effect = this.effect(key);
      if (!effect || effect.transactionId !== tx.transactionId || effect.receipt || effect.kind !== "work" && effect.kind !== "runner-launch") {
        throw new DurableError(409, "recovery_effect_mismatch");
      }
    }
    for (const [key, id] of reconciled) {
      const approval = this.approval(id);
      if (approval?.scope !== "tx-recovery" || approval.transactionId !== tx.transactionId || approval.generation !== tx.generation ||
        approval.binding?.transactionVersion !== tx.version || !approval.binding.recovery?.effectKeys.includes(key) ||
        approval.invalidated || approval.receipt?.channel !== "discord" || approval.receipt.decision !== "approve") {
        throw new DurableError(409, "recovery_receipt_required");
      }
    }
  }

  retryBlocked(tx: Transaction, evidence: string, reconciled: ReadonlyMap<string, string>,
    actor: string, reviews: ReviewReconciliation[], owner: string) {
    this.events.atomic(() => {
      this.checkSnapshot(tx, owner, this.now());
      if (tx.status !== "waiting-human") throw new DurableError(409, "transaction_changed");
      const current = tx;
      this.verifyRecoveryReceipts(tx, reconciled);
      for (const [key, receipt] of reconciled) this.finishEffect(key, receipt);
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
      this.run(`UPDATE approvals SET invalidated = 'transaction_changed', version = version + 1
        WHERE transactionId = ? AND scope = 'tx-recovery' AND receipt IS NULL AND invalidated IS NULL`, current.transactionId);
      this.phase(current, "重新核验恢复", "waiting-approval", current.summary, current.checkpoint, null);
      if (!this.pendingApproval(current.transactionId)) this.markQueued(current.transactionId);
    });
  }

  cancelTransaction(tx: Transaction, reason: string, actor: string) {
    return this.events.atomic(() => {
      const current = this.transaction(tx.transactionId);
      if (!current || terminalStatus(current.status) || current.generation !== tx.generation || current.version !== tx.version) {
        throw new DurableError(409, "transaction_changed");
      }
      for (const effect of this.unresolvedEffects(tx.transactionId)) {
        if (effect.kind !== "runner-launch") continue;
        this.queueRunnerCleanup(current, { terminal: effect.target, terminalName: effect.target, terminalCreatedMs: null },
          "primary", "close", "operator_cancelled");
        this.finishEffect(effect.key, JSON.stringify({ status: "cleanup_queued" }));
      }
      this.run("INSERT INTO transaction_recovery_audit VALUES (?, ?, ?, ?, ?, ?)", tx.transactionId, tx.version, tx.generation,
        JSON.stringify({ phase: current.phase, status: current.status, reason: current.waitingReason }),
        JSON.stringify({ actor, reason }), this.now());
      this.phase(current, "已取消", "cancelled", reason, current.checkpoint, "operator_cancelled", { intent: "info", summary: reason });
      return this.transaction(tx.transactionId)!;
    });
  }

  recordedRunnerExit(tx: Transaction): RunnerCrashReceipt | undefined {
    if (!tx.terminal || !tx.terminalName) return;
    const receipt = this.effect(stableKey("runner-crash", tx.transactionId, tx.terminalName))?.receipt;
    const recorded = receipt && decode<RunnerCrashReceipt>(receipt);
    if (recorded && recorded.generation === tx.generation && recorded.terminal === tx.terminal) return recorded;
  }

  primaryRunnerExited(tx: Transaction): boolean {
    // A linked review session tracks its own terminal.
    return tx.role === tx.envelope.role && this.recordedRunnerExit(tx) !== undefined;
  }

  halt(tx: Transaction, owner: string, reason: string, exitCode?: number, diagnostic?: string) {
    this.events.atomic(() => {
      if (exitCode !== undefined) {
        this.recordRunnerExit(tx, owner, exitCode, reason);
        return;
      }
      const now = this.now();
      const { current } = this.checkSnapshot(tx, owner, now);
      if ((current.terminal === null) !== (current.terminalName === null)) throw new DurableError(409, "transaction_changed");
      if (this.recordedRunnerExit(current)) {
        this.blockRunnerExit(current, owner, now, reason);
        return;
      }
      if (current.envelope.action === "CONSULT") this.completeConsultFailure(current, reason);
      else this.phase(current, "等待恢复", "waiting-human", diagnostic ? `${current.summary}\n${diagnostic}` : current.summary, current.checkpoint, reason);
    });
  }

  recordRunnerExit(tx: Transaction, owner: string, exitCode?: number, blocker?: string, closeTerminal = false): "deferred" | "blocked" | "completed" | { exitCode?: number } {
    return this.events.atomic(() => {
      const { transactionId: id, terminal, terminalName, generation, version } = tx;
      const now = this.now();
      this.checkSnapshot(tx, owner, now);
      if (!terminal || !terminalName || tx.status === "queued" || tx.status === "waiting-human") {
        throw new DurableError(409, "transaction_changed");
      }
      const key = stableKey("runner-crash", id, terminalName);
      const recorded = this.recordedRunnerExit(tx);
      if (recorded) {
        if (blocker) return this.blockRunnerExit(tx, owner, now, blocker);
        if (tx.envelope.action === "CONSULT") return this.completeConsultFailure(tx, "runner_exited");
        return { exitCode: recorded.exitCode };
      }
      if (this.effect(key)) throw new DurableError(409, "transaction_changed");
      this.beginEffect(key, id, "runner-crash", terminalName);

      // A recovered or resumed Pi session can span several hc launches in the same generation.
      const launch = this.get(`SELECT rowid, CASE WHEN json_valid(receipt) THEN json_extract(receipt, '$.boundVersion') END AS boundVersion
        FROM transaction_effects WHERE transactionId = ? AND kind = 'runner-launch' AND target = ?`, id, terminalName);
      const previousLaunch = launch && this.get(`SELECT target FROM transaction_effects WHERE transactionId = ? AND kind = 'runner-launch'
        AND rowid < ? ORDER BY rowid DESC LIMIT 1`, id, launch.rowid as number);
      const previousReceipt = previousLaunch && this.effect(stableKey("runner-crash", id, previousLaunch.target as string))?.receipt;
      const previous = previousReceipt ? decode<RunnerCrashReceipt>(previousReceipt) : undefined;
      const lastRetry = this.get("SELECT max(version) AS version FROM transaction_recovery_audit WHERE transactionId = ?", id);
      const boundVersion = launch?.boundVersion;
      // Binding the next terminal and each generation handoff advance the version once. Any further
      // advance between the prior crash and this binding means progress was committed during recovery.
      const priorStreak = previous && previous.version > Number(lastRetry?.version ?? 0) &&
        boundVersion === previous.version + 1 + (generation - previous.generation) ? previous.consecutiveCrashes : 0;
      // Older databases recorded just the terminal address. Count their first observed crash conservatively.
      const session = this.get("SELECT started_at FROM transaction_sessions WHERE transactionId = ? AND terminalName = ? ORDER BY rowid DESC LIMIT 1", id, terminalName);
      const observedProgress = typeof session?.started_at === "number" && tx.lastProgressAt > session.started_at;
      const consecutiveCrashes = !observedProgress && (typeof boundVersion !== "number" || version === boundVersion) ? priorStreak + 1 : 0;
      this.finishEffect(key, JSON.stringify({ exitCode, generation, version, terminal, consecutiveCrashes } satisfies RunnerCrashReceipt));
      this.queueRunnerCleanup(tx, { terminal, terminalName, terminalCreatedMs: tx.terminalCreatedMs }, "primary",
        closeTerminal ? "close" : "remove-finished", "runner-exit");
      this.parkRunners(tx, "runner-exit");
      if (tx.envelope.action === "CONSULT") return this.completeConsultFailure(tx, blocker ?? "runner_exited");
      if (blocker || consecutiveCrashes >= 3) {
        return this.blockRunnerExit(tx, owner, now, blocker ??
          `runner_circuit_open: ${consecutiveCrashes} consecutive exits without progress (exit_code: ${exitCode ?? "unknown"}, terminal: ${terminal})`);
      }
      this.settleExitLease(tx, owner, now, true);
      this.markQueued(id, now + (consecutiveCrashes === 2 ? 10_000 : 5_000));
      this.bucketEntry(key, "recovery", id, `运行器退出，等待重试 · exit ${exitCode ?? "unknown"}`, undefined, tx);
      return "deferred";
    });
  }

  completeParkedConsult(tx: Transaction) {
    if (tx.status === "waiting-human" && tx.envelope.action === "CONSULT") {
      // A parked worker cannot publish progress. The phase version protects against concurrent recovery.
      this.completeConsultFailure(tx, tx.waitingReason ?? "dispatch_failed");
    }
  }

  private completeConsultFailure(tx: Transaction, reason: string) {
    return this.events.atomic(() => {
      for (const effect of this.unresolvedEffects(tx.transactionId)) {
        if (effect.kind !== "runner-launch") continue;
        // Use the stable launch name until Herdr resolves it to an address.
        this.queueRunnerCleanup(tx, { terminal: effect.target, terminalName: effect.target, terminalCreatedMs: null },
          "primary", "close", "consult-launch-unknown");
        this.finishEffect(effect.key, JSON.stringify({ status: "cleanup_queued" }));
      }
      const summary = consultFailureSummary(reason);
      this.phase(tx, consultFailurePhase, "completed", summary, tx.checkpoint, null, { intent: "info", summary });
      return "completed" as const;
    });
  }

  private blockRunnerExit(tx: Transaction, owner: string, now: number, reason: string) {
    if (tx.envelope.action === "CONSULT") return this.completeConsultFailure(tx, reason);
    const reviewMayBeLive = !!this.get(`SELECT 1 FROM transaction_review_sessions WHERE transactionId = ? AND generation = ?
      AND sessionId <> ?`, tx.transactionId, tx.generation, tx.sessionId);
    this.settleExitLease(tx, owner, now, reviewMayBeLive);
    this.phase(tx, "等待恢复", "waiting-human", tx.summary, tx.checkpoint, reason);
    return "blocked" as const;
  }

  private settleExitLease(tx: Transaction, owner: string, now: number, keepExclusion: boolean) {
    const args = [tx.transactionId, owner, tx.generation] as const;
    if (keepExclusion) this.run(`UPDATE transaction_leases SET counts_slot = 0 WHERE transactionId = ? AND owner = ?
      AND generation = ? AND lease_until > ?`, ...args, now);
    this.run(`DELETE FROM transaction_leases WHERE transactionId = ? AND owner = ? AND generation = ?${keepExclusion ? " AND lease_until <= ?" : ""}`,
      ...args, ...(keepExclusion ? [now] : []));
  }

  private defer(id: string, until: number) { this.run("UPDATE transactions SET nextProbe = ? WHERE transactionId = ?", until, id); }

  deferProbe(tx: Transaction, owner: string, until: number) {
    this.events.atomic(() => {
      const { current } = this.checkSnapshot(tx, owner, this.now());
      if (current.nextProbe !== tx.nextProbe) throw new DurableError(409, "transaction_changed");
      this.defer(tx.transactionId, until);
    });
  }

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

  historicalReviewTarget(tx: Transaction, sessionId: string) {
    return this.get(`SELECT terminal FROM transaction_sessions WHERE transactionId = ? AND generation = ? AND role = 'review'
      AND sessionId = ? ORDER BY started_at DESC, rowid DESC LIMIT 1`, tx.transactionId, tx.generation, sessionId) as
      { terminal: string | null } | undefined;
  }

  bindReviewSession(tx: Transaction, sessionId: string, number: number, terminal: string | null,
    identity?: { terminalName: string; createdMs?: number } | null) {
    return this.events.atomic(() => {
      const current = this.transaction(tx.transactionId);
      if (!current || current.version !== tx.version || current.generation !== tx.generation || current.role !== "execution" ||
        current.status !== "running") throw new DurableError(409, "transaction_changed");
      if (!this.run(`INSERT INTO transaction_review_sessions
        (transactionId, generation, sessionId, terminal, pr_number, terminalName, terminalCreatedMs) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING`, tx.transactionId, tx.generation, sessionId, terminal, number, identity?.terminalName ?? null,
      identity?.createdMs ?? null)) throw new DurableError(409, "review_session_bound");
      const binding: Target = { transactionId: tx.transactionId, generation: tx.generation, role: "review", sessionId };
      this.run(`INSERT INTO transaction_sessions (launch_key, transactionId, generation, role, sessionId, terminal, terminalName, started_at)
        VALUES (?, ?, ?, 'review', ?, ?, ?, ?)`, stableKey("review-session", tx.transactionId, tx.generation, sessionId),
      tx.transactionId, tx.generation, sessionId, terminal, identity?.terminalName ?? null, this.now());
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
      const prior = this.get("SELECT rowid, digest, receipt FROM callback_receipts WHERE transactionId = ? AND requestId = ?", tx.transactionId, requestId);
      if (prior) {
        if (prior.digest !== hash) throw new DurableError(409, "callback_request_conflict");
        if (scope === "heartbeat" && tx.status !== "running") throw new DurableError(409, "transaction_not_running");
        const receipt = decode<Record<string, unknown>>(prior.receipt);
        if (receipt.status === "publish") {
          const key = (receipt.publicationId ?? receipt.reviewKey) as string;
          if (!this.pendingReviewPublication(tx.transactionId, key)) throw new DurableError(409, "review_publication_settled");
        }
        if (receipt.status === "claimed") {
          const reviewKey = receipt.reviewKey as string;
          // Completion removes unpublished claims without writing a publication receipt, including in older databases.
          const removedOnCompletion = terminalStatus(tx.status) && !this.get(`SELECT 1 FROM transaction_review_claims
            WHERE reviewKey = ? AND transactionId = ? AND sessionId = ? AND generation = ?`, reviewKey, tx.transactionId, tx.sessionId, tx.generation);
          // A release settles the earlier claim even if the same binding acquires the review again.
          // Link through the original begin receipt to account for releases made by older versions.
          if (removedOnCompletion || this.get(`SELECT 1 FROM callback_receipts AS publication
            JOIN transaction_effects AS effect ON effect.key = coalesce(json_extract(publication.receipt, '$.publicationId'), ?)
            WHERE publication.transactionId = ? AND publication.rowid > ? AND publication.role = ?
              AND publication.sessionId = ? AND publication.generation = ? AND json_extract(publication.receipt, '$.status') = 'publish'
              AND json_extract(publication.receipt, '$.reviewKey') = ? AND effect.transactionId = publication.transactionId
              AND effect.kind = 'review-publication'
              AND CASE WHEN json_valid(effect.receipt) THEN json_extract(effect.receipt, '$.released') END = 1 LIMIT 1`,
            reviewKey, tx.transactionId, prior.rowid as number, tx.role, tx.sessionId, tx.generation, reviewKey)) {
            throw new DurableError(409, "review_claim_released");
          }
        }
        return receipt;
      }
      if (scope === "heartbeat" && tx.status !== "running") {
        return { ok: true, leaseUntil: null, directive: "shutdown", version: tx.version, phase: tx.phase, status: tx.status };
      }
      if (tx.status !== "running") throw new DurableError(409, "transaction_not_running");
      if (scope !== "heartbeat" && (this.lease(tx)?.lease_until ?? 0) <= this.now()) throw new DurableError(409, "lease_unavailable");
      const receipt = apply(tx);
      if (scope === "phase" || scope === "deliveries/ack") this.noteProgress(tx);
      this.run("INSERT INTO callback_receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?)", tx.transactionId, requestId, hash,
        tx.role, tx.sessionId, tx.generation, JSON.stringify(receipt), this.now());
      return receipt;
    });
  }

  handoff(tx: Transaction): Transaction {
    return this.events.atomic(() => {
      const session = randomUUID();
      const generation = tx.generation + 1;
      this.queueClosedRunners(tx, "handoff");
      if (!this.run(`UPDATE transactions SET generation = ?, sessionId = ?, piSession = ?, terminal = NULL, terminalName = NULL,
        terminalCreatedMs = NULL, version = version + 1, nextProbe = 0, updated_at = ? WHERE transactionId = ? AND version = ? AND generation = ?`,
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
      this.run(`UPDATE approvals SET invalidated = 'transaction_generation_changed', version = version + 1
        WHERE transactionId = ? AND generation = ? AND binding IS NOT NULL AND invalidated IS NULL
        AND (scope <> 'discord-supplement' OR receipt IS NULL)`, id, tx.generation);
      for (const { approvalId } of this.events.db.prepare(`SELECT approvalId FROM approvals
        WHERE transactionId = ? AND generation = ? AND binding IS NOT NULL`).all(id, tx.generation)) {
        for (const kind of ["approval-delivery", "approval-revocation"]) {
          this.finishEffect(stableKey(kind, String(approvalId)), JSON.stringify({ invalidated: "transaction_generation_changed" }));
        }
      }
      this.run("UPDATE approvals SET generation = ? WHERE transactionId = ? AND generation = ? AND binding IS NULL", generation, id, tx.generation);
      this.updateLedger(id);
      this.bucketEntry(`handoff:${id}:${generation}`, "recovery", id, `事务换代 · ${tx.generation} → ${generation}`, undefined, tx);
      return this.transaction(id)!;
    });
  }

  recordLaunch(tx: Transaction, owner: string, key: string, name: string, terminal: string, { reconciling = false, createdMs }: {
    reconciling?: boolean; createdMs?: number;
  } = {}) {
    this.events.atomic(() => {
      const now = this.now();
      const current = this.transaction(tx.transactionId);
      if (tx.status === "queued" && current?.status === "running") tx = { ...tx, status: "running" };
      const { lease } = this.checkSnapshot(tx, owner, now);
      const effect = this.effect(key);
      if (!reconciling && (lease?.owner !== owner || lease.generation !== tx.generation) ||
        !effect || effect.transactionId !== tx.transactionId || effect.kind !== "runner-launch" || effect.target !== name ||
        effect.receipt !== null || tx.status === "waiting-human") throw new DurableError(409, "transaction_changed");
      this.run(`UPDATE transactions SET terminal = ?, terminalName = ?, terminalCreatedMs = ?,
        status = 'running', version = version + 1, updated_at = ?, last_progress_at = ?, stalled_since = NULL, stall_reason = NULL,
        hc_state = NULL, hc_status = NULL, hc_turn = NULL, hc_active_children = NULL, hc_finished_children = NULL,
        hc_seen_active_children = NULL, hc_observed_at = NULL
        WHERE transactionId = ?`, terminal, name, createdMs ?? null, now, now, tx.transactionId);
      this.run(`INSERT INTO transaction_sessions (launch_key, transactionId, generation, role, sessionId, piSession, terminal, terminalName, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, key, tx.transactionId, tx.generation, tx.role, tx.sessionId, tx.piSession, terminal, name, now);
      this.updateLedger(tx.transactionId);
      this.finishEffect(key, JSON.stringify({ terminal, boundVersion: tx.version + 1 }));
      this.bucketEntry(`launch:${key}`, tx.resuming ? "recovery" : "dispatch", tx.transactionId,
        `${tx.resuming ? "恢复" : "派发"}工作会话 · 第 ${tx.generation} 代`, undefined, { ...tx, terminal });
    });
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
      this.mapMessage(key, channel_id, message_id, thread_id, mapping.format_version);
      const changed = this.run(`UPDATE transaction_effects SET receipt = ?, transactionId = coalesce(transactionId, ?),
        message_summary = CASE WHEN ? THEN ? ELSE message_summary END WHERE key = ? AND receipt IS NULL`,
      receipt, transactionId, Number(summary !== undefined), summary ?? null, key);
      if (changed) this.events.completeBucketEntry(`discord:${key}`, channel_id);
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

  pendingPresentation(key: string) {
    return this.get("SELECT destination,notice_json FROM presentation_pending WHERE effect_key=?",key) as
      {destination: string; notice_json: string} | undefined;
  }

  stagePresentation(key: string, destination: string, noticeJson: string) {
    this.run("INSERT INTO presentation_pending VALUES (?, ?, ?) ON CONFLICT DO NOTHING",key,destination,noticeJson);
    return this.pendingPresentation(key)!;
  }

  retargetUnconfirmedPresentation(key: string, messageKey: string, fromTarget: string, toTarget: string): boolean {
    return this.events.atomic(() => {
      const effect = this.effect(messageKey);
      if (fromTarget === toTarget || this.mapping(messageKey) ||
        (effect && (effect.receipt !== null || effect.kind !== "discord-send" || effect.target !== fromTarget))) return false;
      if (!this.run("UPDATE presentation_pending SET destination = ? WHERE effect_key = ? AND destination = ?", toTarget, key, fromTarget)) return false;
      this.run(`DELETE FROM transaction_effects WHERE key = ? AND kind = 'discord-send' AND target = ? AND receipt IS NULL`, messageKey, fromTarget);
      return true;
    });
  }

  completePresentation(key: string) {
    this.run("DELETE FROM presentation_pending WHERE effect_key=?",key);
  }

  getPresentationSlot(key: string) {
    return this.get("SELECT * FROM presentation_slots WHERE slot_key = ?", key) as PresentationSlot | undefined;
  }

  // Rank before filtering lifecycle or disposition: a newer FYI or closed card suppresses older actions.
  listOpenPresentationSlots(channel: string) {
    return this.events.db.prepare(`SELECT slots.* FROM presentation_slots slots JOIN (SELECT rowid AS slot_row, row_number() OVER (
      PARTITION BY CASE WHEN json_extract(last_notice_json,'$.kind') = 'phase-handoff' THEN ${phaseSlotGroup} ELSE slot_key END
      ORDER BY updated_at DESC, rowid DESC) AS ordinal FROM presentation_slots WHERE channel_id = ?) ranked ON ranked.slot_row = slots.rowid
      WHERE ordinal = 1 AND json_extract(last_notice_json,'$.lifecycle') = 'open'
      AND NOT (disposition = 'action' AND EXISTS (SELECT 1 FROM transactions
        WHERE transactionId = json_extract(last_notice_json,'$.transactionId') AND status = 'completed'
        AND phase <> json_extract(last_notice_json,'$.phase'))) ORDER BY updated_at DESC`).all(channel) as PresentationSlot[];
  }

  recoveredBlockerSlots() {
    return this.events.db.prepare(`SELECT s.* FROM presentation_slots s JOIN transactions owner
      ON owner.transactionId = json_extract(s.last_notice_json,'$.transactionId')
      WHERE s.disposition = 'recover' AND json_extract(s.last_notice_json,'$.lifecycle') = 'open'
      AND ((owner.status = 'completed' AND json_extract(owner.envelope, '$.action') = 'CONSULT') OR
        NOT EXISTS (SELECT 1 FROM transactions t WHERE t.repository_id = owner.repository_id AND t.object_kind = owner.object_kind
          AND t.object_number = owner.object_number AND t.status = 'waiting-human'
          AND (owner.object_kind <> 'discord_request' OR t.transactionId = owner.transactionId)))`).all() as PresentationSlot[];
  }

  observePresentationObject(ref: ObjectRef, state: ObjectState['state']) {
    const repository = ref.repository.fullName.toLowerCase();
    const {kind, number} = ref.object;
    if (state === 'open') {
      this.run('DELETE FROM presentation_closed_objects WHERE repository = ? AND object_kind = ? AND object_number = ?', repository, kind, number);
      return;
    }
    this.events.atomic(() => {
      this.run('INSERT OR IGNORE INTO presentation_closed_objects VALUES (?, ?, ?)', repository, kind, number);
      this.run(`${resolveActionSlot} WHERE ${openAction}
        AND lower(json_extract(last_notice_json,'$.object.repository')) = ? AND json_extract(last_notice_json,'$.object.kind') = ?
        AND json_extract(last_notice_json,'$.object.number') = ?`, repository, kind, number);
    });
  }

  pendingPresentationSlotSyncs(): PresentationSlot[] {
    return this.events.db.prepare("SELECT * FROM presentation_slots WHERE pending_sync = 1 ORDER BY updated_at, rowid").all() as PresentationSlot[];
  }

  acknowledgeSlotSync(slot: PresentationSlot) {
    this.run(`UPDATE presentation_slots SET pending_sync = 0 WHERE slot_key = ? AND message_id = ? AND digest = ?
      AND updated_at = ? AND last_notice_json = ? AND pending_sync = 1`, slot.slot_key, slot.message_id, slot.digest, slot.updated_at, slot.last_notice_json);
  }

  presentationMarker(slot: PresentationSlot) {
    // Phase handoff sends and in-place edits use their effect key to render the footer.
    const mapping = this.get(`SELECT key FROM discord_message_mappings WHERE channel_id = ? AND message_id = ?
      AND key NOT LIKE 'slot-sync:%' ORDER BY rowid DESC LIMIT 1`, slot.thread_id, slot.message_id);
    return `m:${stableKey("discord-message", String(mapping?.key ?? slot.message_id)).slice(0,12)}`;
  }

  upsertPresentationSlot(slot: PresentationSlot) {
    return this.events.atomic(() => this.writePresentationSlot(slot));
  }

  private writePresentationSlot(slot: PresentationSlot) {
    let pending = 0;
    let retired: PresentationSlot[] = [];
    const notice = JSON.parse(slot.last_notice_json) as HumanNotice;
    if (notice.kind === 'phase-handoff') {
      const {repository, kind, number} = notice.object;
      const gate = notice.handoff?.gate ?? '';
      const githubConsult = kind === "issue" && !!notice.transactionId && this.transaction(notice.transactionId)?.envelope.action === "CONSULT";
      retired = this.events.db.prepare(`UPDATE presentation_slots SET pending_sync = (disposition = 'action'),
        last_notice_json = json_set(json_remove(last_notice_json,'$.presentedBody'),'$.lifecycle','superseded','$.badge','已更新 · 见最新消息')
        WHERE channel_id = ? AND slot_key <> ? AND json_extract(last_notice_json,'$.kind') = 'phase-handoff'
        AND ${phaseSlotGroup} = json_array(?, ?, CAST(? AS INTEGER), ?, CAST(? AS INTEGER)) AND json_extract(last_notice_json,'$.lifecycle') = 'open' RETURNING *`)
        .all(slot.channel_id, slot.slot_key, repository, kind, number, gate, Number(githubConsult)).filter(row => row.pending_sync === 1) as PresentationSlot[];
      // A delayed Discord receipt can arrive after its phase changed or after GitHub reported closure.
      if (notice.disposition === 'action') {
        const closed = this.get('SELECT 1 FROM presentation_closed_objects WHERE repository = ? AND object_kind = ? AND object_number = ?', repository.toLowerCase(), kind, number);
        const moved = this.get(`SELECT 1 FROM transactions WHERE transactionId = ? AND phase <> ? AND
          (status = 'completed' OR EXISTS (SELECT 1 FROM phase_handoffs WHERE transactionId = transactions.transactionId AND phase = ?))`,
        notice.transactionId ?? null, notice.phase ?? null, notice.phase ?? null);
        if ((closed || moved) && notice.lifecycle === 'open') {
          notice.lifecycle = 'resolved';
          notice.badge = '已结束';
          notice.presentedBody = undefined;
          pending = 1;
        }
      }
    }
    this.run(`INSERT INTO presentation_slots (slot_key, channel_id, thread_id, message_id, disposition, digest,
      update_count, format_version, last_notice_json, created_at, updated_at, pending_sync) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slot_key) DO UPDATE SET message_id=excluded.message_id, disposition=excluded.disposition,
      digest=excluded.digest, update_count=excluded.update_count, format_version=excluded.format_version,
      last_notice_json=excluded.last_notice_json, updated_at=excluded.updated_at, pending_sync=excluded.pending_sync`,
    slot.slot_key, slot.channel_id, slot.thread_id, slot.message_id, slot.disposition, slot.digest, slot.update_count,
    slot.format_version, JSON.stringify(notice), slot.created_at, slot.updated_at, pending);
    if (pending) retired.push(this.getPresentationSlot(slot.slot_key)!);
    return retired;
  }

  mapping(key: string) {
    return this.get("SELECT key, channel_id, message_id, thread_id, format_version FROM discord_message_mappings WHERE key = ?", key) as DiscordMapping | undefined;
  }

  mappedIssue(key: string, channel: string, message: string): CreatedIssue | undefined {
    const row = this.get(`SELECT target_repository, issue_number FROM discord_message_mappings
      WHERE key = ? AND channel_id = ? AND message_id = ?`, key, channel, message);
    if (typeof row?.target_repository === "string" && typeof row.issue_number === "number" &&
      Number.isSafeInteger(row.issue_number) && row.issue_number > 0) {
      return { repository: row.target_repository, issueNumber: row.issue_number };
    }
  }

  bindCompletedIssue(key: string, channel: string, message: string, issue: CreatedIssue) {
    this.run(`UPDATE discord_message_mappings SET target_repository = ?, issue_number = ?
      WHERE key = ? AND channel_id = ? AND message_id = ?`, issue.repository, issue.issueNumber, key, channel, message);
  }

  registerDialogueThread(thread: string, guild: string, parent: string) {
    this.run(`INSERT INTO dialogue_threads (thread_id, guild_id, parent_channel_id, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(thread_id) DO NOTHING`, thread, guild, parent, this.now());
  }

  dialogueThreadParent(thread: string, guild: string): string | undefined {
    return this.get("SELECT parent_channel_id FROM dialogue_threads WHERE thread_id = ? AND guild_id = ?", thread, guild)?.parent_channel_id as string | undefined;
  }

  isDedicatedDialogueThread(thread: string, guild: string, parent: string) {
    return this.dialogueThreadParent(thread, guild) === parent;
  }

  dailyThreadParent(thread: string): string | undefined {
    return this.get(`SELECT channel_id FROM discord_message_mappings WHERE thread_id = ? AND key LIKE 'daily-thread:%'`, thread)?.channel_id as string | undefined;
  }

  isDiscordThread(id: string) {
    return this.dailyThreadParent(id) !== undefined;
  }

  mapMessage(key: string, channel: string, message: string, thread: string | null = null, format: "legacy" | "v2" = "legacy") {
    this.run(`INSERT INTO discord_message_mappings (key,channel_id,message_id,thread_id,format_version)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, key, channel, message, thread, format);
  }

  openApproval(tx: Transaction, requestId: string, scope: Approval["scope"], question: string | undefined, group: string, live: Transaction["observed"],
    handoff: Handoff | null = null, issue?: IssueDraftBinding) {
    const prompt = question ?? (handoff && truncateHandoffText(handoff.question ?? handoff.summary, 1500));
    if (!prompt) throw new DurableError(400, "invalid_callback");
    return this.events.atomic(() => {
      if (this.pendingApproval(tx.transactionId) || this.readyApprovals(tx.transactionId).length) {
        throw new DurableError(409, "approval_already_open");
      }
      if (issue) {
        const previous = this.readApproval(this.get(`SELECT * FROM approvals WHERE transactionId = ? AND generation = ?
          AND scope = 'issue-create' AND invalidated IS NULL ORDER BY rowid DESC LIMIT 1`, tx.transactionId, tx.generation));
        if (previous?.binding?.issue?.draftHash === issue.draftHash && previous.binding.issue.targetRepository === issue.targetRepository &&
          previous.receipt?.decision === "reply") throw new DurableError(409, "issue_draft_unchanged");
        const approved = previous?.receipt?.issueCreate;
        if (previous && approved && (approved.draftHash !== issue.draftHash || approved.targetRepository !== issue.targetRepository)) {
          this.invalidate(previous, "issue_draft_superseded");
        }
      }
      const approvalId = stableKey("approval", tx.transactionId, requestId);
      const binding = issue ? { transactionVersion: tx.version + 1, issue }
        : live.kind === "discord_request" ? { transactionVersion: tx.version + 1 } : undefined;
      this.insertApproval(tx, approvalId, scope, prompt, group, handoff, binding, approvalFingerprint(live));
      this.phase(tx, "等待审批", "waiting-approval", tx.summary, tx.checkpoint, prompt);
      this.run("UPDATE transaction_leases SET counts_slot = 0 WHERE transactionId = ? AND generation = ?", tx.transactionId, tx.generation);
      const summary = handoff && handoff.summary !== prompt ? `\n${handoff.summary}` : "";
      this.bucketEntry(`approval-request:${approvalId}`, "approval", tx.transactionId, `请求审批 · ${scope}\n${prompt}${summary}`);
      return { approvalId, version: 1, ...(issue && { targetRepository: issue.targetRepository, draftHash: issue.draftHash }) };
    });
  }

  openControlApproval(tx: Transaction, scope: "discord-exec" | "tx-recovery", question: string, group: string,
    recovery?: ApprovalBinding["recovery"]) {
    return this.events.atomic(() => {
      const approvalId = stableKey(scope, tx.transactionId, tx.generation, tx.version);
      const previous = this.approval(approvalId);
      if (previous) return previous;
      if (scope === "tx-recovery") {
        this.run(`UPDATE approvals SET invalidated = 'transaction_changed', version = version + 1
          WHERE transactionId = ? AND scope = 'tx-recovery' AND receipt IS NULL AND invalidated IS NULL`, tx.transactionId);
      } else if (this.pendingApproval(tx.transactionId)) throw new DurableError(409, "approval_already_open");
      this.insertApproval(tx, approvalId, scope, question, group, null, { transactionVersion: tx.version, recovery }, approvalFingerprint(tx.observed));
      this.bucketEntry(`approval-request:${approvalId}`, "approval", tx.transactionId, `请求审批 · ${scope}\n${question}`);
      return this.approval(approvalId)!;
    });
  }

  openSupplementApproval(tx: Transaction, request: DiscordDispatchEnvelope, group: string) {
    const id = request.authorization.evidenceRef;
    const question = `Issue #${request.object.issueNumber}\n${request.object.summary}`;
    this.insertApproval(tx, id, "discord-supplement", question, group, null, { transactionVersion: tx.version, supplement: request },
      approvalFingerprint(tx.observed));
    this.bucketEntry(`approval-request:${id}`, "approval", tx.transactionId, `请求审批 · discord-supplement\n${question}`);
  }

  private insertApproval(tx: Transaction, id: string, scope: Approval["scope"], question: string, group: string,
    handoff: Handoff | null, binding: ApprovalBinding | undefined, fingerprint: string) {
    this.run(`INSERT INTO approvals (approvalId, transactionId, generation, version, scope, question, approverGroup, fingerprint, requestedAt, handoff, binding)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`, id, tx.transactionId, tx.generation, scope, question, group,
    fingerprint, this.now(), handoff && JSON.stringify(handoff), binding ? JSON.stringify(binding) : null);
  }

  consumeControlApproval(approval: Approval) {
    this.run("UPDATE approvals SET consumed_at = ? WHERE approvalId = ? AND consumed_at IS NULL AND receipt IS NOT NULL", this.now(), approval.approvalId);
  }

  presentationApprovals(): Approval[] {
    return this.events.db.prepare(`SELECT approvals.* FROM approvals WHERE NOT EXISTS (
      SELECT 1 FROM transaction_effects WHERE key = 'approval-view:' || approvalId || ':' || version AND receipt IS NOT NULL
    ) ORDER BY approvals.rowid`).all().map((row) => this.readApproval(row)!);
  }

  private readApproval(row: Record<string, unknown> | undefined): Approval | undefined {
    return row && { ...row, ...(row.binding ? { binding: decode<ApprovalBinding>(row.binding) } : { binding: undefined }), receipt: row.receipt === null ? null : decode<ApprovalReply>(row.receipt),
      handoff: row.handoff === null ? null : decode<Handoff>(row.handoff) } as Approval | undefined;
  }

  resolveApprovalId(id: string): string {
    if (/^[a-f0-9]{64}$/.test(id)) return id;
    if (!/^[a-f0-9]{8,63}$/.test(id)) throw new DurableError(404, "approval_not_found");
    const rows = this.events.db.prepare("SELECT approvalId FROM approvals WHERE approvalId LIKE ? LIMIT 2").all(id + "%");
    if (!rows.length) throw new DurableError(404, "approval_not_found");
    if (rows.length > 1) throw new DurableError(409, "approval_id_ambiguous");
    return String(rows[0].approvalId);
  }

  approval(id: string) { return this.readApproval(this.get("SELECT * FROM approvals WHERE approvalId = ?", id)); }

  pendingApproval(id: string) {
    return this.readApproval(this.get("SELECT * FROM approvals WHERE transactionId = ? AND scope NOT IN ('tx-recovery', 'discord-supplement') AND receipt IS NULL AND invalidated IS NULL", id));
  }

  openApprovals(): Approval[] {
    return this.events.db.prepare(`SELECT approvals.* FROM approvals JOIN transactions USING(transactionId)
      WHERE approvals.receipt IS NULL AND approvals.invalidated IS NULL AND transactions.status NOT IN ('completed', 'cancelled')
      AND approvals.generation = transactions.generation ORDER BY approvals.rowid`).all().map((row) => this.readApproval(row)!);
  }

  scheduleApprovalReconcile(approvalId: string, nextAttemptAt: number, outcome: "defer" | "fail" | "reset") {
    if (outcome === "fail") {
      this.run(`UPDATE approvals SET reconcile_next_attempt_at = ?, reconcile_retry_count = reconcile_retry_count + 1 WHERE approvalId = ?`,
        nextAttemptAt, approvalId);
    } else if (outcome === "reset") {
      this.run(`UPDATE approvals SET reconcile_next_attempt_at = ?, reconcile_retry_count = 0 WHERE approvalId = ?`,
        nextAttemptAt, approvalId);
    } else {
      this.run(`UPDATE approvals SET reconcile_next_attempt_at = ? WHERE approvalId = ?`, nextAttemptAt, approvalId);
    }
  }

  objectApprovals(ref: ObjectRef): Approval[] {
    return this.events.db.prepare(`SELECT approvals.* FROM approvals JOIN transactions USING(transactionId)
      WHERE repository_id = ? AND repository = ? AND object_kind = ? AND object_number = ? AND invalidated IS NULL
      AND scope NOT IN ('issue-create', 'discord-supplement') AND transactions.status NOT IN ('completed', 'cancelled') ORDER BY approvals.rowid`).all(ref.repository.id, ref.repository.fullName.toLowerCase(),
    ref.object.kind, ref.object.number).map((row) => this.readApproval(row)!);
  }

  recordDecision(approval: Approval, reply: ApprovalReply, eventTime?: string) {
    return this.events.atomic(() => {
      const current = this.approval(approval.approvalId)!;
      if (current.invalidated || current.generation !== approval.generation ||
        (current.version !== approval.version && !(current.receipt && current.version === approval.version + 1))) {
        throw new DurableError(409, "approval_changed");
      }
      if (reply.decision === "choice" && !current.handoff?.options?.some(({ id }) => id === reply.choice)) {
        throw new DurableError(400, "invalid_approval_choice");
      }
      if (reply.decision === "reply" && (!reply.reason?.trim() || reply.reason.length > (reply.evidence.startsWith("discord-modal:") ? 1500 : 1000) || reply.reason.includes("\0"))) {
        throw new DurableError(400, "invalid_approval_reply");
      }
      const receipt = current.receipt ?? reply;
      if (!current.receipt) {
        this.run(`UPDATE approvals SET receipt = ?, version = version + 1 WHERE approvalId = ? AND version = ?
          AND receipt IS NULL AND invalidated IS NULL`, JSON.stringify(reply), approval.approvalId, approval.version);
        this.bucketEntry(`approval-decision:${approval.approvalId}:${approval.version + 1}`, "approval", current.transactionId,
          `审批决定 · ${reply.channel} · ${reply.decision}${reply.choice ? ` · ${reply.choice}` : ""}${reply.reason ? `\n${reply.reason}` : ""}`, eventTime);
      }
      const conflict = receipt.decision !== reply.decision ||
        reply.decision === "choice" && receipt.choice !== reply.choice || reply.decision === "reply" && receipt.reason !== reply.reason;
      this.run(`INSERT INTO approval_audit (approvalId, evidence, reply, outcome, created_at, transactionId)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, current.approvalId, reply.evidence, JSON.stringify(reply),
      conflict ? "conflict" : current.receipt ? "duplicate" : "accepted", this.now(), current.transactionId);
      return { receipt, conflict };
    });
  }

  invalidate(approval: Approval, reason: string, eventTime?: string) {
    return this.events.atomic(() => {
      if (!this.run(`UPDATE approvals SET invalidated = ?, version = version + 1 WHERE approvalId = ?
        AND version = ? AND invalidated IS NULL`, reason, approval.approvalId, approval.version)) return false;
      const original = stableKey("approval-delivery", approval.approvalId);
      const revoke = stableKey("approval-revocation", approval.approvalId);
      this.beginEffect(revoke, approval.transactionId, "approval-revocation", approval.approvalId);
      this.finishEffect(original, JSON.stringify({ supersededBy: revoke }));
      this.bucketEntry(`approval-invalidation:${approval.approvalId}:${approval.version + 1}`, "approval", approval.transactionId,
        `审批失效 · ${reason}`, eventTime);
      return true;
    });
  }

  readyApprovals(id: string): Approval[] {
    return this.events.db.prepare(`SELECT * FROM approvals WHERE transactionId = ? AND receipt IS NOT NULL AND consumed_at IS NULL
      AND generation = (SELECT generation FROM transactions WHERE transactionId = approvals.transactionId) ORDER BY rowid`).all(id).map((row) => this.readApproval(row)!);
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

  private readWorkIndex(row: Record<string, unknown> | undefined): WorkIndexRecord | undefined {
    if (!row) return undefined;
    return {
      workId: String(row.work_id),
      repository: String(row.repository),
      target: row.target === null ? null : String(row.target),
      anchorTaskId: String(row.anchor_task_id),
      childConversationId: String(row.child_conversation_id),
      discordScopeId: String(row.discord_scope_id),
      disposition: row.disposition === null ? null : String(row.disposition) as WorkTerminalDisposition,
    };
  }

  private readEffect(row: Record<string, unknown> | undefined): EffectRecord | undefined {
    if (!row) return undefined;
    return {
      effectId: String(row.effect_id),
      workId: String(row.work_id),
      intent: String(row.intent),
      canonicalPayloadSummary: String(row.canonical_payload_summary),
      approvalRef: row.approval_ref === null ? null : String(row.approval_ref),
      remoteReceipt: row.remote_receipt === null ? null : String(row.remote_receipt),
      settlement: String(row.settlement) as EffectRecord["settlement"],
    };
  }

  getWorkIndex(workId: string): WorkIndexRecord | undefined {
    return this.readWorkIndex(this.events.db.prepare(
      `SELECT work_id, repository, target, anchor_task_id, child_conversation_id, discord_scope_id, disposition
       FROM work_index WHERE work_id = ?`,
    ).get(workId));
  }

  registerWorkIndex(record: Omit<WorkIndexRecord, "disposition"> & { disposition?: WorkTerminalDisposition | null }): WorkIndexRecord {
    for (const [field, value] of [
      ["workId", record.workId],
      ["repository", record.repository],
      ["anchorTaskId", record.anchorTaskId],
      ["childConversationId", record.childConversationId],
      ["discordScopeId", record.discordScopeId],
    ] as const) {
      if (typeof value !== "string" || value.length === 0) throw new Error(`invalid_work_index_${field}`);
    }
    const target = record.target ?? null;
    if (record.disposition !== undefined && record.disposition !== null
      && record.disposition !== "handed_off" && record.disposition !== "stopped") {
      throw new Error(`invalid_work_disposition: ${String(record.disposition)}`);
    }
    return this.events.atomic(() => {
      const existing = this.getWorkIndex(record.workId);
      if (existing) {
        const dispositionMatches = record.disposition === undefined || existing.disposition === record.disposition;
        if (
          existing.repository !== record.repository
          || existing.target !== target
          || existing.anchorTaskId !== record.anchorTaskId
          || existing.childConversationId !== record.childConversationId
          || existing.discordScopeId !== record.discordScopeId
          || !dispositionMatches
        ) {
          throw new Error(`work_index_conflict: ${record.workId}`);
        }
        return existing;
      }
      this.run(
        `INSERT INTO work_index (work_id, repository, target, anchor_task_id, child_conversation_id, discord_scope_id, disposition)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        record.workId,
        record.repository,
        target,
        record.anchorTaskId,
        record.childConversationId,
        record.discordScopeId,
        record.disposition ?? null,
      );
      return this.getWorkIndex(record.workId)!;
    });
  }

  setWorkDisposition(workId: string, disposition: WorkTerminalDisposition): WorkIndexRecord {
    if (disposition !== "handed_off" && disposition !== "stopped") {
      throw new Error(`invalid_work_disposition: ${String(disposition)}`);
    }
    return this.events.atomic(() => {
      const existing = this.getWorkIndex(workId);
      if (!existing) throw new Error(`work_index_not_found: ${workId}`);
      if (existing.disposition === disposition) return existing;
      if (existing.disposition !== null) {
        throw new Error(`work_disposition_conflict: ${workId} already ${existing.disposition}`);
      }
      this.run(`UPDATE work_index SET disposition = ? WHERE work_id = ? AND disposition IS NULL`, disposition, workId);
      return this.getWorkIndex(workId)!;
    });
  }

  getEffect(effectId: string): EffectRecord | undefined {
    return this.readEffect(this.events.db.prepare(
      `SELECT effect_id, work_id, intent, canonical_payload_summary, approval_ref, remote_receipt, settlement
       FROM effects WHERE effect_id = ?`,
    ).get(effectId));
  }

  listWorkEffects(workId: string): EffectRecord[] {
    return this.events.db.prepare(
      `SELECT effect_id, work_id, intent, canonical_payload_summary, approval_ref, remote_receipt, settlement
       FROM effects WHERE work_id = ? ORDER BY effect_id`,
    ).all(workId).map((row) => this.readEffect(row)!);
  }

  beginWorkEffect(effect: {
    effectId: string;
    workId: string;
    intent: string;
    canonicalPayloadSummary: string;
    approvalRef?: string | null;
  }): EffectRecord {
    for (const [field, value] of [
      ["effectId", effect.effectId],
      ["workId", effect.workId],
      ["intent", effect.intent],
      ["canonicalPayloadSummary", effect.canonicalPayloadSummary],
    ] as const) {
      if (typeof value !== "string" || value.length === 0) throw new Error(`invalid_work_effect_${field}`);
    }
    const approvalRef = effect.approvalRef ?? null;
    return this.events.atomic(() => {
      const existing = this.getEffect(effect.effectId);
      if (existing) {
        if (
          existing.workId !== effect.workId
          || existing.intent !== effect.intent
          || existing.canonicalPayloadSummary !== effect.canonicalPayloadSummary
          || existing.approvalRef !== approvalRef
        ) {
          throw new Error(`work_effect_conflict: ${effect.effectId}`);
        }
        return existing;
      }
      this.run(
        `INSERT INTO effects (effect_id, work_id, intent, canonical_payload_summary, approval_ref, remote_receipt, settlement)
         VALUES (?, ?, ?, ?, ?, NULL, 'open')`,
        effect.effectId,
        effect.workId,
        effect.intent,
        effect.canonicalPayloadSummary,
        approvalRef,
      );
      return this.getEffect(effect.effectId)!;
    });
  }

  markWorkEffectUnknown(effectId: string): { claimed: boolean; effect: EffectRecord } {
    return this.events.atomic(() => {
      const existing = this.getEffect(effectId);
      if (!existing) throw new Error(`work_effect_not_found: ${effectId}`);
      const changes = this.run(
        `UPDATE effects SET settlement = 'unknown' WHERE effect_id = ? AND settlement = 'open'`,
        effectId,
      );
      return { claimed: changes === 1, effect: this.getEffect(effectId)! };
    });
  }

  recordWorkEffectReceipt(effectId: string, remoteReceipt: string): EffectRecord {
    if (typeof remoteReceipt !== "string" || remoteReceipt.trim().length === 0) {
      throw new Error(`invalid_work_effect_receipt: ${effectId}`);
    }
    return this.events.atomic(() => {
      const existing = this.getEffect(effectId);
      if (!existing) throw new Error(`work_effect_not_found: ${effectId}`);
      if (existing.settlement === "open") {
        throw new Error(`work_effect_not_unknown: ${effectId}`);
      }
      if (existing.settlement === "receipt") {
        if (existing.remoteReceipt === remoteReceipt) return existing;
        throw new Error(`work_effect_receipt_conflict: ${effectId}`);
      }
      const changes = this.run(
        `UPDATE effects SET settlement = 'receipt', remote_receipt = ? WHERE effect_id = ? AND settlement = 'unknown'`,
        remoteReceipt,
        effectId,
      );
      if (changes !== 1) throw new Error(`work_effect_receipt_cas_failed: ${effectId}`);
      return this.getEffect(effectId)!;
    });
  }
}

// ---------------------------------------------------------------------------
// Committed v2 fact projection (read-only)
//
// The Web console and the `durable_attach.ts` observer render the same projection.
// Every function below only reads committed rows: no CREATE, INSERT, UPDATE, DELETE,
// no derived index, and no view. Deleting derived indexes or views therefore cannot
// change the projection, and the Active Ledger runtime is never consulted.
// ---------------------------------------------------------------------------

export const v2WorkLifecycles = ["active", "waiting-gate", "waiting-time", "done", "stopped", "handed_off"] as const;
export type V2WorkLifecycle = typeof v2WorkLifecycles[number];
export const v2TaskStatuses = ["pending", "running", "waiting", "sleeping", "completing", "terminal"] as const;
export type V2TaskStatus = typeof v2TaskStatuses[number];

export interface V2TaskProjection {
  taskId: string;
  kind: string;
  status: V2TaskStatus;
  background: boolean;
  abortRequested: boolean;
  owner: string | null;
  startedAt: number | null;
  endedAt: number | null;
  waitingOn: string[];
  sleepingUntil: number | null;
  /** Committed task input, rendered as plain text by the reader. */
  inputSummary: string | null;
}

export interface V2GateProjection {
  workId: string;
  /** Present only when the committed gate table records this parked task. */
  gateId: string | null;
  taskId: string;
  entry: string | null;
  payloadHash: string | null;
  expectedSha: string | null;
  taskKind: string;
  waitingOn: string[];
  since: number | null;
}

export interface V2EffectProjection extends EffectRecord {
  pageKey: number;
}

export interface V2WorkProjection extends WorkIndexRecord {
  lifecycle: V2WorkLifecycle;
  tasks: V2TaskProjection[];
  gates: V2GateProjection[];
  effects: V2EffectProjection[];
  effectCounts: { open: number; unknown: number; receipt: number };
  childConversationEntries: { count: number; lastEntryId: number | null };
  liveSubmissions: number;
}

export interface V2ProjectionCounts {
  works: number;
  active: number;
  waitingGate: number;
  waitingTime: number;
  done: number;
  stopped: number;
  handedOff: number;
  gates: number;
  effects: { open: number; unknown: number; receipt: number };
}

export interface V2Projection {
  works: V2WorkProjection[];
  gates: V2GateProjection[];
  effects: V2EffectProjection[];
  counts: V2ProjectionCounts;
}

export interface V2ProjectionSources {
  /** Committed control-plane facts: `work_index`, `effects`, and the optional gate table. */
  events: DatabaseSync;
  /** Pi Durable committed task graph and transcripts. */
  pi?: DatabaseSync;
  /** Restrict the projection to one committed work. */
  workId?: string;
}

const v2GateTable = "v2_pending_gates";
const v2GateColumns = ["gate_id", "work_id", "task_id", "payload_hash", "expected_sha", "entry"] as const;
const taskStatuses = new Set<string>(v2TaskStatuses);

function projectionHasTable(db: DatabaseSync | undefined, table: string): boolean {
  return !!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

function projectionColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set(db.prepare("SELECT name FROM pragma_table_info(?)").all(table)
    .map((row) => String((row as Record<string, SQLOutputValue>).name)));
}

function projectionId(value: string): number | string {
  return /^(?:0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : value;
}

function projectionTime(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function projectionText(value: unknown, max = 512): string | null {
  if (typeof value !== "string" || !value) return null;
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function projectionIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string | number =>
    typeof item === "string" || typeof item === "number").map(String) : [];
}

/**
 * Pi stores a sleeping task's awaited signals as `{ signal, key }` objects, while an older
 * string form and numeric task ids appear in generation dependencies. Render the signal name.
 */
function projectionSignals(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): string[] => {
    if (typeof item === "string" || typeof item === "number") return [String(item)];
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const name = (item as Record<string, unknown>).signal;
      if (typeof name === "string" && name) return [name];
    }
    return [];
  });
}

type RecordedTaskState = {
  kind: string | null;
  owner: string | null;
  waitingOn: string[];
  sleepingUntil: number | null;
  inputSummary: string | null;
  startedAt: number | null;
  endedAt: number | null;
};

function recordedTaskState(record: SQLOutputValue | undefined): RecordedTaskState {
  const empty: RecordedTaskState = { kind: null, owner: null, waitingOn: [], sleepingUntil: null,
    inputSummary: null, startedAt: null, endedAt: null };
  if (typeof record !== "string") return empty;
  let value: unknown;
  try { value = JSON.parse(record); } catch { return empty; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return empty;
  const parsed = value as Record<string, unknown>;
  const state = parsed.state && typeof parsed.state === "object" && !Array.isArray(parsed.state)
    ? parsed.state as Record<string, unknown> : {};
  const input = parsed.input === undefined ? null : JSON.stringify(parsed.input);
  return {
    kind: typeof parsed.kind === "string" ? parsed.kind : null,
    owner: typeof parsed.owner === "string" || typeof parsed.owner === "number" ? String(parsed.owner) : null,
    waitingOn: state.status === "sleeping" ? projectionSignals(state.signals) : projectionIds(state.on),
    sleepingUntil: state.status === "sleeping" ? projectionTime(state.until) : null,
    inputSummary: projectionText(input),
    startedAt: projectionTime(parsed.startedAt),
    endedAt: projectionTime(parsed.endedAt),
  };
}

function projectedTasks(pi: DatabaseSync | undefined, work: WorkIndexRecord): V2TaskProjection[] {
  if (!pi || !projectionHasTable(pi, "tasks")) return [];
  const rows = new Map<string, Record<string, SQLOutputValue>>();
  const select = pi.prepare(`SELECT id, conversation_id, kind, status, abort_requested, background, record
    FROM tasks WHERE conversation_id = ? ORDER BY id`);
  for (const row of select.all(projectionId(work.childConversationId))) rows.set(String(row.id), row);
  const anchor = pi.prepare(`SELECT id, conversation_id, kind, status, abort_requested, background, record
    FROM tasks WHERE id = ?`).get(projectionId(work.anchorTaskId));
  if (anchor) rows.set(String(anchor.id), anchor);
  return [...rows.values()]
    .map((row) => {
      const state = recordedTaskState(row.record);
      const status = String(row.status);
      return {
        taskId: String(row.id),
        kind: state.kind ?? String(row.kind),
        status: (taskStatuses.has(status) ? status : "terminal") as V2TaskStatus,
        background: Number(row.background) === 1,
        abortRequested: Number(row.abort_requested) === 1,
        owner: state.owner,
        startedAt: state.startedAt,
        endedAt: state.endedAt,
        waitingOn: state.waitingOn,
        sleepingUntil: state.sleepingUntil,
        inputSummary: state.inputSummary,
      };
    })
    .sort((left, right) => Number(left.taskId) - Number(right.taskId) || left.taskId.localeCompare(right.taskId));
}

function childConversationStats(pi: DatabaseSync | undefined, conversationId: string) {
  if (!pi || !projectionHasTable(pi, "entries")) return { count: 0, lastEntryId: null };
  const row = pi.prepare("SELECT count(*) AS count, max(id) AS lastEntryId FROM entries WHERE conversation_id = ?")
    .get(projectionId(conversationId));
  return { count: Number(row?.count ?? 0), lastEntryId: row?.lastEntryId == null ? null : Number(row.lastEntryId) };
}

function liveSubmissionCount(pi: DatabaseSync | undefined, conversationId: string) {
  if (!pi || !projectionHasTable(pi, "submissions")) return 0;
  const row = pi.prepare(`SELECT count(*) AS count FROM submissions
    WHERE conversation_id = ? AND status IN ('queued', 'placed')`).get(projectionId(conversationId));
  return Number(row?.count ?? 0);
}

function pendingGateRows(events: DatabaseSync): Map<string, Record<string, SQLOutputValue>> {
  const gates = new Map<string, Record<string, SQLOutputValue>>();
  if (!projectionHasTable(events, v2GateTable)) return gates;
  const columns = projectionColumns(events, v2GateTable);
  if (!v2GateColumns.every((column) => columns.has(column))) return gates;
  const rows = events.prepare(`SELECT gate_id, work_id, task_id, payload_hash, expected_sha, entry
    FROM ${v2GateTable} ORDER BY gate_id`).all() as Record<string, SQLOutputValue>[];
  for (const row of rows) gates.set(`${String(row.work_id)}\u0000${String(row.task_id)}`, row);
  return gates;
}

/**
 * A parked HumanGate is a committed gate row, not merely a waiting task. Pi parks the tool task
 * (`ask_operator`, `apply_change`) in `sleeping` while the owning generation stays `waiting` on that
 * child, so the gate must be joined by its own `task_id` rather than inferred from the parent's wait.
 */
function projectedGates(tasks: V2TaskProjection[], workId: string,
  pending: Map<string, Record<string, SQLOutputValue>>): V2GateProjection[] {
  const byTask = new Map(tasks.map((task) => [task.taskId, task]));
  const gates: V2GateProjection[] = [];
  for (const [key, row] of pending) {
    if (!key.startsWith(`${workId}\u0000`)) continue;
    const taskId = String(row.task_id);
    const task = byTask.get(taskId);
    gates.push({
      workId,
      gateId: String(row.gate_id),
      taskId,
      entry: String(row.entry),
      payloadHash: String(row.payload_hash),
      expectedSha: row.expected_sha == null ? null : String(row.expected_sha),
      taskKind: task?.kind ?? "unknown",
      waitingOn: task?.waitingOn ?? [],
      since: task?.startedAt ?? null,
    });
  }
  return gates.sort((left, right) => Number(left.taskId) - Number(right.taskId) || left.taskId.localeCompare(right.taskId));
}

function workLifecycle(work: WorkIndexRecord, tasks: V2TaskProjection[], gates: V2GateProjection[],
  liveSubmissions: number): V2WorkLifecycle {
  if (work.disposition === "stopped") return "stopped";
  if (work.disposition === "handed_off") return "handed_off";
  if (gates.length > 0) return "waiting-gate";
  // A sleeping task without a committed gate waits on a timer or a non-gate signal.
  if (tasks.some((task) => task.status === "sleeping")) return "waiting-time";
  // A waiting task whose dependency is still running is ordinary progress, not a parked gate.
  if (tasks.length > 0 && tasks.every((task) => task.status === "terminal") && liveSubmissions === 0) return "done";
  return "active";
}

function committedEffectRows(events: DatabaseSync, workId?: string): V2EffectProjection[] {
  if (!projectionHasTable(events, "effects")) return [];
  const rows = (workId === undefined
    ? events.prepare(`SELECT rowid AS pageKey, effect_id, work_id, intent, canonical_payload_summary,
        approval_ref, remote_receipt, settlement FROM effects ORDER BY rowid`).all()
    : events.prepare(`SELECT rowid AS pageKey, effect_id, work_id, intent, canonical_payload_summary,
        approval_ref, remote_receipt, settlement FROM effects WHERE work_id = ? ORDER BY rowid`).all(workId)) as Record<string, SQLOutputValue>[];
  return rows.map((row) => ({
    pageKey: Number(row.pageKey),
    effectId: String(row.effect_id),
    workId: String(row.work_id),
    intent: String(row.intent),
    canonicalPayloadSummary: String(row.canonical_payload_summary),
    approvalRef: row.approval_ref == null ? null : String(row.approval_ref),
    remoteReceipt: row.remote_receipt == null ? null : String(row.remote_receipt),
    settlement: String(row.settlement) as EffectRecord["settlement"],
  }));
}

/** Project every committed v2 work, effect, and parked gate straight from durable rows. */
export function projectV2Facts({ events, pi, workId }: V2ProjectionSources): V2Projection {
  const works: V2WorkProjection[] = [];
  const effects = committedEffectRows(events, workId);
  if (projectionHasTable(events, "work_index")) {
    const rows = (workId === undefined
      ? events.prepare(`SELECT work_id, repository, target, anchor_task_id, child_conversation_id, discord_scope_id, disposition
          FROM work_index ORDER BY work_id`).all()
      : events.prepare(`SELECT work_id, repository, target, anchor_task_id, child_conversation_id, discord_scope_id, disposition
          FROM work_index WHERE work_id = ?`).all(workId)) as Record<string, SQLOutputValue>[];
    const gates = pendingGateRows(events);
    for (const row of rows) {
      const work: WorkIndexRecord = {
        workId: String(row.work_id),
        repository: String(row.repository),
        target: row.target == null ? null : String(row.target),
        anchorTaskId: String(row.anchor_task_id),
        childConversationId: String(row.child_conversation_id),
        discordScopeId: String(row.discord_scope_id),
        disposition: row.disposition == null ? null : String(row.disposition) as WorkTerminalDisposition,
      };
      const tasks = projectedTasks(pi, work);
      const workGates = projectedGates(tasks, work.workId, gates);
      const workEffects = effects.filter((effect) => effect.workId === work.workId);
      const liveSubmissions = liveSubmissionCount(pi, work.childConversationId);
      works.push({
        ...work,
        lifecycle: workLifecycle(work, tasks, workGates, liveSubmissions),
        tasks,
        gates: workGates,
        effects: workEffects,
        effectCounts: {
          open: workEffects.filter((effect) => effect.settlement === "open").length,
          unknown: workEffects.filter((effect) => effect.settlement === "unknown").length,
          receipt: workEffects.filter((effect) => effect.settlement === "receipt").length,
        },
        childConversationEntries: childConversationStats(pi, work.childConversationId),
        liveSubmissions,
      });
    }
  }
  const liveGates = works.flatMap((work) => work.gates);
  const effectCounts = {
    open: effects.filter((effect) => effect.settlement === "open").length,
    unknown: effects.filter((effect) => effect.settlement === "unknown").length,
    receipt: effects.filter((effect) => effect.settlement === "receipt").length,
  };
  return {
    works,
    gates: liveGates,
    effects,
    counts: {
      works: works.length,
      active: works.filter((work) => work.lifecycle === "active").length,
      waitingGate: works.filter((work) => work.lifecycle === "waiting-gate").length,
      waitingTime: works.filter((work) => work.lifecycle === "waiting-time").length,
      done: works.filter((work) => work.lifecycle === "done").length,
      stopped: works.filter((work) => work.lifecycle === "stopped").length,
      handedOff: works.filter((work) => work.lifecycle === "handed_off").length,
      gates: liveGates.length,
      effects: effectCounts,
    },
  };
}

/** Read committed transcript entries for one Pi Durable conversation, newest first unless `after` is given. */
export function committedConversationEntries(
  pi: DatabaseSync | undefined,
  conversationId: string,
  { before, after, limit }: { before?: number; after?: number; limit: number },
): { entryId: number; conversationId: string; commitSeq: number; record: string }[] {
  if (!pi || !projectionHasTable(pi, "entries")) return [];
  const ascending = after !== undefined;
  const rows = (ascending
    ? pi.prepare(`SELECT id, conversation_id, commit_seq, record FROM entries
        WHERE conversation_id = ? AND id > ? ORDER BY id ASC LIMIT ?`).all(projectionId(conversationId), after, limit)
    : pi.prepare(`SELECT id, conversation_id, commit_seq, record FROM entries
        WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?`)
      .all(projectionId(conversationId), before ?? Number.MAX_SAFE_INTEGER, limit)) as Record<string, SQLOutputValue>[];
  return rows.map((row) => ({ entryId: Number(row.id), conversationId: String(row.conversation_id),
    commitSeq: Number(row.commit_seq), record: String(row.record) }));
}

/** Detect committed changes without reading transcript payloads. */
export function committedRevision(db: DatabaseSync | undefined): string {
  if (!db) return "absent";
  const dataVersion = Number(db.prepare("PRAGMA data_version").get()?.data_version ?? 0);
  const sequence = projectionHasTable(db, "durable_metadata")
    ? String((db.prepare("SELECT next_seq - 1 AS seq FROM durable_metadata").get() as Record<string, SQLOutputValue> | undefined)?.seq ?? 0)
    : projectionHasTable(db, "entries")
      ? String((db.prepare("SELECT max(commit_seq) AS seq FROM entries").get() as Record<string, SQLOutputValue> | undefined)?.seq ?? 0)
      : "0";
  return `${dataVersion}:${sequence}`;
}
