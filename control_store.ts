import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactObject, redactOutbound } from "./text_redact.ts";

export const workIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const terminalWorkStatuses = ["done", "stopped", "handed_off", "failed"] as const;
export const activeWorkStatuses = ["running", "blocked"] as const;
export const gateStatuses = ["open", "approved", "rejected", "expired", "superseded"] as const;
export const effectStatuses = ["pending", "committed", "unknown", "failed", "reconciled"] as const;
export const frictionKinds = ["manual_correction", "forced_handoff", "work_timeout", "herdr_dead", "gate_rejected",
  "unknown_effect", "watchdog_alert", "relay_stalled"] as const;

export type WorkStatus = typeof terminalWorkStatuses[number] | typeof activeWorkStatuses[number];
export type TerminalWorkStatus = typeof terminalWorkStatuses[number];
export type GateStatus = typeof gateStatuses[number];
export type EffectStatus = typeof effectStatuses[number];
export type FrictionKind = typeof frictionKinds[number];

export interface WorkRecord {
  workId: string;
  repo: string;
  channelId: string;
  threadId: string | null;
  requesterId: string | null;
  objective: string;
  status: WorkStatus;
  herdrAddress: string | null;
  worktreePath: string | null;
  branchName: string | null;
  taskPath: string | null;
  receiptPath: string | null;
  sessionPath: string | null;
  summary: string | null;
  errorReason: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface PendingResume {
  gateId: string;
  text: string;
  receiptHash: string | null;
}

export type GateDecision = "approved" | "rejected";
export type GateOption = string | { label: string; decision: GateDecision };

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

export type WorkPatch = Partial<Pick<WorkRecord, "herdrAddress" | "worktreePath" | "branchName" | "taskPath" | "receiptPath" | "sessionPath">>;

export function isTerminalWorkStatus(status: WorkStatus): status is TerminalWorkStatus {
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
  now?: () => number;
  /** Database file name inside the state directory; only test fixtures that own a directory choose another. */
  filename?: string;
  knownSecrets?: () => readonly string[];
  lock?: WorkLock;
}

export class ControlStore {
  readonly db: DatabaseSync;
  readonly lock: WorkLock;
  private readonly now: () => number;
  private readonly secrets: () => readonly string[];
  private closed = false;

  constructor(stateDir: string, options: ControlStoreOptions = {}) {
    if (!isAbsolute(stateDir)) throw new Error("invalid_state_dir");
    this.now = options.now ?? Date.now;
    this.secrets = options.knownSecrets ?? (() => []);
    this.lock = options.lock ?? new WorkLock();
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(stateDir, options.filename ?? "events.sqlite3"));
    try {
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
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

  /** Idempotent: safe on an empty directory, a populated v1/v2 database, or a second open of either. */
  private migrate(): void {
    const now = this.timestamp();
    // The v1 effects table shares its name with the core ledger. Move it aside before the core table is created.
    if (this.tableExists("effects") && !this.columns("effects").has("payload_hash")) {
      this.db.exec('ALTER TABLE "effects" RENAME TO "legacy_effects_retired"');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS works (
        work_id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_id TEXT,
        requester_id TEXT,
        objective TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'blocked', 'done', 'stopped', 'handed_off', 'failed')),
        herdr_address TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        task_path TEXT,
        receipt_path TEXT,
        session_path TEXT,
        summary TEXT,
        error_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS works_status ON works(status, updated_at);
      CREATE INDEX IF NOT EXISTS works_channel ON works(channel_id, status);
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
    `);
    if (!this.columns("gates").has("options_json")) this.db.exec("ALTER TABLE gates ADD COLUMN options_json TEXT");
    if (!this.columns("gates").has("decision_option")) this.db.exec("ALTER TABLE gates ADD COLUMN decision_option TEXT");
    if (!this.columns("effects").has("approval_ref")) this.db.exec("ALTER TABLE effects ADD COLUMN approval_ref TEXT");
    this.importLegacyRows(now);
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
      objective: String(row.objective), status: String(row.status) as WorkStatus,
      herdrAddress: row.herdr_address === null ? null : String(row.herdr_address),
      worktreePath: row.worktree_path === null ? null : String(row.worktree_path),
      branchName: row.branch_name === null ? null : String(row.branch_name), taskPath: row.task_path === null ? null : String(row.task_path),
      receiptPath: row.receipt_path === null ? null : String(row.receipt_path), sessionPath: row.session_path === null ? null : String(row.session_path),
      summary: row.summary === null ? null : String(row.summary), errorReason: row.error_reason === null ? null : String(row.error_reason),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at), finishedAt: row.finished_at === null ? null : String(row.finished_at),
    };
  }

  private selectWork(workId: string): WorkRecord | undefined {
    const row = this.db.prepare("SELECT * FROM works WHERE work_id = ?").get(workId) as Record<string, unknown> | undefined;
    return row && this.rowToWork(row);
  }

  createWork(input: { workId: string; repo: string; channelId: string; threadId?: string | null; requesterId?: string | null; objective: string }): WorkRecord {
    if (!workIdPattern.test(input.workId)) throw new Error("invalid_work_id");
    const now = this.timestamp();
    this.db.prepare(`INSERT INTO works (work_id, repo, channel_id, thread_id, requester_id, objective, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)`)
      .run(input.workId, input.repo, input.channelId, input.threadId ?? null, input.requesterId ?? null, redactOutbound(input.objective, this.knownSecrets()), now, now);
    return this.selectWork(input.workId)!;
  }

  getWork(workId: string): WorkRecord | undefined { return this.selectWork(workId); }

  listWorks(filter: { statuses?: readonly WorkStatus[]; repo?: string; channelId?: string; limit?: number } = {}): WorkRecord[] {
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

  /** Non-status fields may be recorded at any time; status changes go through transitionWork. */
  updateWork(workId: string, patch: WorkPatch): WorkRecord {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (!entries.length) return this.selectWork(workId)!;
    const columns: Record<keyof WorkPatch, string> = { herdrAddress: "herdr_address", worktreePath: "worktree_path", branchName: "branch_name",
      taskPath: "task_path", receiptPath: "receipt_path", sessionPath: "session_path" };
    const assignments = entries.map(([key]) => `${columns[key as keyof WorkPatch]} = ?`);
    const result = this.db.prepare(`UPDATE works SET ${assignments.join(", ")}, updated_at = ? WHERE work_id = ?`)
      .run(...entries.map(([, value]) => value), this.timestamp(), workId);
    if (!result.changes) throw new Error("work_not_found");
    return this.selectWork(workId)!;
  }

  /** Terminal states are irreversible: a late transition returns the existing record unchanged. */
  transitionWork(workId: string, status: WorkStatus, patch: { summary?: string | null; errorReason?: string | null } = {}): { work: WorkRecord; changed: boolean } {
    const existing = this.selectWork(workId);
    if (!existing) throw new Error("work_not_found");
    if (isTerminalWorkStatus(existing.status)) return { work: existing, changed: false };
    const now = this.timestamp();
    const terminal = isTerminalWorkStatus(status);
    this.db.prepare(`UPDATE works SET status = ?, summary = coalesce(?, summary), error_reason = CASE WHEN ? THEN ? ELSE error_reason END,
      updated_at = ?, finished_at = CASE WHEN ? THEN ? ELSE finished_at END WHERE work_id = ?`)
      .run(status, patch.summary ?? null, typeof patch.errorReason === "string" ? 1 : 0, patch.errorReason ?? null, now, terminal ? 1 : 0, now, workId);
    return { work: this.selectWork(workId)!, changed: true };
  }

  // ----- gates -----

  private rowToGate(row: Record<string, unknown>): GateRecord {
    return {
      gateId: String(row.gate_id), workId: String(row.work_id), channelId: String(row.channel_id),
      messageId: row.message_id === null ? null : String(row.message_id), kind: String(row.kind), title: String(row.title),
      redactedPayload: String(row.redacted_payload), payloadHash: String(row.payload_hash), contextRef: row.context_ref === null ? null : String(row.context_ref),
      options: row.options_json === null ? null : JSON.parse(String(row.options_json)) as GateOption[],
      status: String(row.status) as GateStatus, decidedBy: row.decided_by === null ? null : String(row.decided_by),
      decisionNote: row.decision_note === null ? null : String(row.decision_note), decisionOption: row.decision_option === null ? null : String(row.decision_option),
      expiresAt: row.expires_at === null ? null : String(row.expires_at),
      createdAt: String(row.created_at), decidedAt: row.decided_at === null ? null : String(row.decided_at),
    };
  }

  /** Persists only redacted text. The hash covers the redacted form so replays compare what was stored. */
  openGate(input: { workId: string; channelId: string; messageId?: string | null; kind: string; title: string; payload: unknown;
    contextRef?: string | null; ttlSeconds?: number | null; options?: readonly GateOption[] }): GateRecord {
    if (!input.title.trim()) throw new Error("gate_title_required");
    const secrets = this.knownSecrets();
    const title = redactOutbound(input.title, secrets);
    const redactedPayload = typeof input.payload === "string" ? redactOutbound(input.payload, secrets) : JSON.stringify(redactObject(input.payload, secrets));
    let hashedPayload: unknown = redactedPayload;
    try { hashedPayload = JSON.parse(redactedPayload); } catch { /* Opaque text is hashed as-is. */ }
    const redactLabel = (label: string) => redactOutbound(label, secrets).replace(/\s+/g, " ").trim();
    const options = input.options?.map(option => typeof option === "string"
      ? redactLabel(option) : { label: redactLabel(option.label), decision: option.decision });
    const payloadHash = sha256(canonicalJson({ kind: input.kind, title, payload: hashedPayload, ...(options && { options }) }));
    const now = this.timestamp();
    const expiresAt = input.ttlSeconds ? new Date(this.now() + input.ttlSeconds * 1000).toISOString() : null;
    const gateId = `g_${randomUUID().replaceAll("-", "")}`;
    this.db.prepare(`INSERT INTO gates (gate_id, work_id, channel_id, message_id, kind, title, redacted_payload, payload_hash, context_ref,
      status, expires_at, created_at, options_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`)
      .run(gateId, input.workId, input.channelId, input.messageId ?? null, input.kind, title, redactedPayload, payloadHash, input.contextRef ?? null, expiresAt, now, options ? JSON.stringify(options) : null);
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
      if (input.expectedPayloadHash && input.expectedPayloadHash !== gate.payloadHash) throw new Error("gate_payload_mismatch");
      this.db.prepare("UPDATE gates SET status = ?, decided_by = ?, decision_note = ?, decision_option = ?, decided_at = ? WHERE gate_id = ? AND status = 'open'")
        .run(input.decision, input.decidedBy, redactOutbound(input.note ?? "", this.knownSecrets()) || null, option, this.timestamp(), input.gateId);
      if (input.resumeText !== undefined) {
        this.setPendingResume(gate.workId, { gateId: gate.gateId, text: input.resumeText,
          receiptHash: gate.contextRef?.startsWith("receipt:") ? gate.contextRef.slice(8) : input.resumeReceiptHash ?? null });
      }
      return { gate: this.getGate(input.gateId)!, replay: false };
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
}
