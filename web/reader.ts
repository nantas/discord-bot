import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import type { BigIntStats, Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";
import { DurableStore } from "../durable_store.ts";
import { stableKey } from "../event_router.ts";
import { redact } from "./redact.ts";

type Row = Record<string, SQLOutputValue>;
type Page = { cursor?: readonly number[]; limit: number };
type PageResult<T> = { items: T[]; nextCursor: number[] | null };
type DetailRow = Record<string, unknown>;
type RowSource = {
  table: string; columns: string; payloads: Record<string, string>; join?: string; filter: string; params: SQLOutputValue[];
};
type RefFamily = "buckets" | "transactions" | "worker-sessions";
type Worker = { transactionId: string; workspace: string; piSession: string };
type Source = "events" | "pi" | "transcripts" | "bucket";
type TranscriptRevision = { stat: Stats; scanned: number; version: number };
export type Revisions = Record<Source, string>;
export type ReaderOptions = {
  stateDir: string;
  statePath: string;
  eventsPath?: string;
  now?: () => number;
  viewerSecret?: string;
  redactionSecrets?: () => readonly string[];
};

const missingPath = (error: unknown) => ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");
const chunkSize = 64 * 1024;
const maxLineSize = 256 * 1024;
const maxPageBytes = 1024 * 1024;
const maxDetailRecordBytes = 256 * 1024;
const maxDetailPageBytes = 512 * 1024;
const maxPageRows = 4096;
export const maxPageSize = 100;
const visibleTransactions = `status <> 'completed' OR transactionId IN (
  SELECT transactionId FROM transactions WHERE status = 'completed' ORDER BY updated_at DESC, transactionId LIMIT 100)`;

function readOnly(path: string): DatabaseSync | undefined {
  if (path === ":memory:" || !lstatSync(path, { throwIfNoEntry: false })) return;
  return new DatabaseSync(path, { readOnly: true });
}

function decode(value: SQLOutputValue): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

function unpack(row: Row, ...columns: string[]) {
  return { ...row, ...Object.fromEntries(columns.map((column) => [column, decode(row[column])])) };
}

function readTransaction<T>(db: DatabaseSync, read: () => T): T {
  db.exec("BEGIN");
  try { return read(); }
  finally { db.exec("ROLLBACK"); }
}

function hasTable(db: DatabaseSync, table: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

function sameFile<T extends Stats | BigIntStats>(left: T, right: T | undefined) {
  return right && left.dev === right.dev && left.ino === right.ino;
}

function privateDirectory(stat: BigIntStats | undefined): stat is BigIntStats {
  const uid = process.getuid?.();
  return !!stat?.isDirectory() && (uid === undefined || stat.uid === BigInt(uid)) && (stat.mode & 0o077n) === 0n;
}

function unchangedDirectory(before: BigIntStats, after: BigIntStats | undefined) {
  return privateDirectory(after) && sameFile(before, after) && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs;
}

function scanRows(db: DatabaseSync, sources: RowSource[], { cursor, limit }: Page): PageResult<DetailRow> {
  const items: DetailRow[] = [];
  let [sourceIndex, after] = cursor ?? [0, 0];
  let remaining = maxPageRows;
  let remainingBytes = maxDetailPageBytes;
  for (; sourceIndex < sources.length; sourceIndex++, after = 0) {
    const { table, columns, payloads, join = "", filter, params } = sources[sourceIndex];
    // Use the rowid B-tree to bound the number of candidates even when matching records are sparse.
    const keys = db.prepare(`SELECT rowid AS key FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`).all(after, remaining);
    if (!keys.length) continue;
    const through = Number(keys.at(-1)!.key);
    const fields = Object.entries(payloads);
    const source = `FROM ${table} AS s NOT INDEXED ${join}`;
    const sizes = fields.map(([column, expression]) => `coalesce(length(CAST((${expression}) AS BLOB)), 0) AS ${column}Bytes`);
    // Plan the page using byte lengths only. SQLite never hands JS payloads for lookahead or oversized rows.
    const matches = db.prepare(`SELECT s.rowid AS pageKey, ${sizes.join(", ")} ${source}
      WHERE s.rowid > ? AND s.rowid <= ? AND (${filter}) ORDER BY s.rowid LIMIT ?`)
      .all(after, through, ...params, limit - items.length + 1);
    const projections = fields.map(([column, expression]) => `CASE WHEN ? THEN (${expression}) ELSE NULL END AS ${column}`);
    const read = db.prepare(`SELECT ${columns}, ${projections.join(", ")} ${source} WHERE s.rowid = ?`);
    for (const { pageKey, ...lengths } of matches) {
      const bytes = fields.reduce((total, [column]) => total + Number(lengths[`${column}Bytes`]), 0);
      if (items.length === limit || (items.length && bytes > remainingBytes)) return { items, nextCursor: [sourceIndex, after] };
      const fits = bytes <= maxDetailRecordBytes;
      const row = read.get(...fields.map(() => Number(fits)), pageKey)!;
      items.push({ ...row, ...Object.fromEntries(fields.map(([column]) => [column,
        fits || !lengths[`${column}Bytes`] ? decode(row[column]) : { truncated: true, bytes: Number(lengths[`${column}Bytes`]) }])) });
      remainingBytes = Math.max(0, remainingBytes - bytes);
      after = Number(pageKey);
    }
    remaining -= keys.length;
    if (!remaining) return { items, nextCursor: [sourceIndex, through] };
  }
  return { items, nextCursor: null };
}

function jsonLines(fd: number, stat: Stats, { cursor, limit }: Page): PageResult<unknown> {
  const [dev, ino, offset, skip] = cursor ?? [stat.dev, stat.ino, 0, 0];
  if (dev !== stat.dev || ino !== stat.ino || offset > stat.size) throw new InvalidPageCursor();
  const items: unknown[] = [];
  const stop = Math.min(stat.size, offset + maxPageBytes);
  const buffer = Buffer.alloc(stop - offset);
  const count = buffer.length ? readSync(fd, buffer, 0, buffer.length, offset) : 0;
  const data = buffer.subarray(0, count);
  let start = 0;
  let oversized = skip === 1;
  while (start < count) {
    const newline = data.indexOf(10, start);
    if (newline < 0) break;
    if (!oversized && newline - start <= maxLineSize) {
      try { items.push(JSON.parse(data.toString("utf8", start, newline))); } catch { /* malformed line */ }
    } else {
      items.push({ type: "oversized_record", message: "Transcript record exceeds the display limit." });
    }
    start = newline + 1;
    oversized = false;
    if (items.length === limit) break;
  }
  const end = offset + count;
  if (items.length < limit && end < stat.size) {
    oversized ||= count - start > maxLineSize;
    // Only an oversized record can be resumed inside a line. A normal tail is read again from its start.
    if (oversized) start = count;
  }
  const next = offset + start;
  const hasMore = items.length === limit ? next < stat.size : end < stat.size && count > 0;
  return { items, nextCursor: hasMore ? [dev, ino, next, Number(oversized)] : null };
}

export class InvalidPageCursor extends Error {}

export function openWebReader({ stateDir, statePath, eventsPath = join(stateDir, "events.sqlite3"), now = Date.now,
  viewerSecret, redactionSecrets }: ReaderOptions) {
  let events: DatabaseSync | undefined;
  let pi: DatabaseSync | undefined;
  let closed = false;
  const transcriptRoot = resolve(stateDir, "worker-sessions");
  const refKey = randomBytes(32);
  const nonceKey = randomBytes(32);
  function navigationRef(family: RefFamily, id: string, owner = "") {
    const scope = JSON.stringify([family, owner]);
    // Derive a stable nonce with a separate key so the same record keeps its reference across snapshots.
    const nonce = createHmac("sha256", nonceKey).update(JSON.stringify([scope, id])).digest().subarray(0, 12);
    const cipher = createCipheriv("aes-256-gcm", refKey, nonce).setAAD(Buffer.from(scope));
    const encrypted = Buffer.concat([cipher.update(id, "utf8"), cipher.final()]);
    return `~1.${Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
  }
  function resolveRef(family: RefFamily, value: string, owner = "") {
    if (!value.startsWith("~1.")) return value;
    if (!/^~1\.[A-Za-z0-9_-]{39,1497}$/.test(value)) return;
    const data = Buffer.from(value.slice(3), "base64url");
    if (data.toString("base64url") !== value.slice(3)) return;
    try {
      const decipher = createDecipheriv("aes-256-gcm", refKey, data.subarray(0, 12))
        .setAAD(Buffer.from(JSON.stringify([family, owner]))).setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
    } catch { return undefined; }
  }
  function cleanFields<T extends object>(fields: T) {
    const secrets = redactionSecrets?.() ?? viewerSecret;
    return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, redact(value, secrets)])) as T;
  }
  function withRef<T extends object>(fields: T, family: RefFamily, id: string, owner?: string) {
    const display = redact(fields, redactionSecrets?.() ?? viewerSecret) as T;
    return { ...display, ref: navigationRef(family, id, owner) };
  }
  let transcriptSizes = new Map<string, TranscriptRevision>();
  const eventDb = () => closed ? undefined : events ??= readOnly(eventsPath);
  const piDb = () => closed ? undefined : pi ??= readOnly(statePath);
  const currentHour = () => new Date(now()).toISOString().slice(0, 13) + ":00:00Z";

  function* transcriptFiles(worker: Worker) {
    const directory = join(transcriptRoot, stableKey("worker-session", worker.transactionId));
    const pathStat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
    let parent: BigIntStats;
    let root: BigIntStats;
    let folder: BigIntStats;
    let names: string[];
    let rootPath: string;
    let directoryPath: string;
    let workspace: string;
    try {
      const parentPath = realpathSync(dirname(transcriptRoot));
      const initialParent = pathStat(parentPath);
      const initialRoot = pathStat(transcriptRoot);
      if (!privateDirectory(initialParent) || !privateDirectory(initialRoot)) return;
      const initialFolder = pathStat(directory);
      if (!privateDirectory(initialFolder)) return;
      parent = initialParent;
      root = initialRoot;
      folder = initialFolder;
      rootPath = join(parentPath, basename(transcriptRoot));
      directoryPath = join(rootPath, basename(directory));
      if (realpathSync(transcriptRoot) !== rootPath || realpathSync(directory) !== directoryPath) return;
      workspace = realpathSync(worker.workspace);
      names = readdirSync(directory).filter((name) => name.endsWith(".jsonl") && !/\.launch\.json(?:l)?$/i.test(name)).sort();
    } catch (error) { if (missingPath(error)) return; throw error; }
    // Directory timestamps also detect a replacement that was renamed back between identity checks.
    const stableDirectories = () => unchangedDirectory(parent, pathStat(dirname(rootPath))) &&
      unchangedDirectory(root, pathStat(transcriptRoot)) && unchangedDirectory(folder, pathStat(directory)) &&
      realpathSync(transcriptRoot) === rootPath && realpathSync(directory) === directoryPath;
    for (const name of names) {
      let fd: number | undefined;
      try {
        if (!stableDirectories()) return;
        const path = join(directoryPath, name);
        const before = pathStat(path);
        if (!before?.isFile() || before.nlink !== 1n) continue;
        if (!stableDirectories()) return;
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const opened = fstatSync(fd, { bigint: true });
        const after = pathStat(path);
        if (!opened.isFile() || opened.nlink !== 1n || !sameFile(opened, before) || !after?.isFile() || after.nlink !== 1n ||
          !sameFile(opened, after) || realpathSync(path) !== path || !stableDirectories()) continue;
        const stat = fstatSync(fd);
        const buffer = Buffer.alloc(16 * 1024);
        const newline = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).indexOf(10);
        if (newline < 0) continue;
        const header = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
        if (header?.type !== "session" || typeof header.id !== "string" || !header.id || header.id !== basename(header.id) ||
          (name !== `${header.id}.jsonl` && !name.endsWith(`_${header.id}.jsonl`)) || typeof header.cwd !== "string" ||
          !isAbsolute(header.cwd) || typeof header.timestamp !== "string" || !Number.isFinite(Date.parse(header.timestamp))) continue;
        if (realpathSync(header.cwd) !== workspace) continue;
        yield { fd, name, stat, header: header as { type: "session"; id: string; cwd: string; timestamp: string } };
      } catch (error) {
        if (!(error instanceof SyntaxError) && !missingPath(error)) throw error;
      } finally { if (fd !== undefined) closeSync(fd); }
    }
  }

  function revisions(): Revisions {
    const db = eventDb();
    // Sample the commit version before reading dependent state. A commit during this read is observed next time.
    const eventVersion = db?.prepare("PRAGMA data_version").get()?.data_version ?? 0;
    const piStorage = piDb();
    const piVersion = piStorage?.prepare("PRAGMA data_version").get()?.data_version ?? 0;
    let commitSeq = 0;
    if (piStorage) {
      if (hasTable(piStorage, "durable_metadata")) {
        commitSeq = Number(piStorage.prepare("SELECT next_seq - 1 AS seq FROM durable_metadata").get()?.seq ?? 0);
      } else if (hasTable(piStorage, "entries")) {
        commitSeq = Number(piStorage.prepare("SELECT max(commit_seq) AS seq FROM entries").get()?.seq ?? 0);
      }
    }
    const observed = new Map<string, TranscriptRevision>();
    if (db && hasTable(db, "transactions")) {
      const workers = db.prepare(`SELECT transactionId, workspace, piSession FROM transactions
        WHERE ${visibleTransactions} ORDER BY transactionId`).all() as Worker[];
      let buffer: Buffer | undefined;
      for (const worker of workers) {
        for (const { fd, name, stat } of transcriptFiles(worker)) {
          const key = `${worker.transactionId}/${name}`;
          const previous = transcriptSizes.get(key);
          const append = previous && sameFile(stat, previous.stat) && (stat.size > previous.stat.size ||
            (stat.size === previous.stat.size && stat.mtimeMs === previous.stat.mtimeMs && stat.ctimeMs === previous.stat.ctimeMs));
          let scanned = stat.size;
          let changed = !append;
          if (append && previous.scanned < stat.size) {
            buffer ??= Buffer.alloc(chunkSize);
            const count = readSync(fd, buffer, 0, Math.min(chunkSize, stat.size - previous.scanned), previous.scanned);
            scanned = previous.scanned + count;
            changed = buffer.subarray(0, count).includes(10);
          }
          observed.set(key, { stat, scanned, version: (previous?.version ?? 0) + Number(changed) });
        }
      }
    }
    transcriptSizes = observed;
    const transcripts = JSON.stringify([...observed].map(([key, { version }]) => [key, version]));
    return { events: String(eventVersion), pi: `${piVersion}:${commitSeq}`, transcripts, bucket: currentHour() };
  }

  function snapshot(): Record<string, unknown> {
    const db = eventDb();
    const hour = currentHour();
    const empty = { currentHour: hour, bucket: null, buckets: [], ledger: { version: 0, entries: [] }, subscriptions: [],
      historicalSubscriptions: [], transactions: [], recentRoutes: [], recentDeliveries: [] };
    if (!db) return cleanFields(empty);
    return readTransaction(db, () => {
      const durable = hasTable(db, "transactions");
      const bucketColumns = "hour, conversation_id AS conversationId, ledger_version AS ledgerVersion, created_at AS createdAt";
      const buckets = durable ? db.prepare(`SELECT ${bucketColumns} FROM hourly_buckets ORDER BY hour DESC LIMIT 100`).all() : [];
      const bucket = durable ? db.prepare(`SELECT ${bucketColumns} FROM hourly_buckets WHERE hour = ?`).get(hour) ?? null : null;
      const ledger = durable ? DurableStore.readLedger(db) : empty.ledger;
      const subscriptionRows = (state: "active" | "historical") => hasTable(db, "event_subscriptions") ? db.prepare(`SELECT * FROM event_subscriptions
        WHERE state ${state === "active" ? "=" : "<>"} 'active' ORDER BY rowid DESC ${state === "active" ? "" : "LIMIT 100"}`)
        .all().map((row) => unpack(row, "eventActions")) : [];
      const transactions = durable ? db.prepare(`SELECT transactionId, repository, object_kind AS objectKind, object_number AS objectNumber,
        head_sha AS headSha, phase, status, version, role, generation, waitingReason, summary, updated_at AS updatedAt,
        (SELECT count(*) FROM approvals WHERE approvals.transactionId = transactions.transactionId) AS approvalCount,
        (SELECT count(*) FROM transaction_recovery_audit WHERE transaction_recovery_audit.transactionId = transactions.transactionId) AS recoveryCount
        FROM transactions WHERE ${visibleTransactions} ORDER BY updated_at DESC, transactionId`).all() : [];
      const recentRoutes = hasTable(db, "event_routes") ? db.prepare(`SELECT routeKey, eventKey, requestId, action, status, payload
        FROM event_routes ORDER BY rowid DESC LIMIT 50`).all().map((row) => unpack(row, "payload")) : [];
      const recentDeliveries = hasTable(db, "event_deliveries") ? db.prepare(`SELECT deliveryRequestId, transactionId, eventKey, ordering, stale, payload, receipt
        FROM event_deliveries ORDER BY rowid DESC LIMIT 50`).all().map((row) => unpack(row, "payload", "receipt")) : [];
      return { ...cleanFields({ ...empty, currentHour: hour, subscriptions: subscriptionRows("active"),
        historicalSubscriptions: subscriptionRows("historical"), recentRoutes, recentDeliveries }),
        bucket: bucket && withRef(bucket, "buckets", String(bucket.hour)),
        buckets: buckets.map((row) => withRef(row, "buckets", String(row.hour))),
        ledger: { ...ledger, entries: ledger.entries.map((row) => withRef({ ...row, session_binding: decode(row.session_binding) },
          "transactions", row.transactionId)) },
        transactions: transactions.map((row) => withRef(row, "transactions", String(row.transactionId))) };
    });
  }

  function bucketTranscript(hour: string, page: Page) {
    const db = eventDb();
    const bucket = db && hasTable(db, "hourly_buckets") ? db.prepare(`SELECT hour, conversation_id AS conversationId,
      ledger_version AS ledgerVersion, created_at AS createdAt FROM hourly_buckets WHERE hour = ?`).get(hour) : undefined;
    if (!bucket) return;
    const storage = piDb();
    const viewBucket = withRef(bucket, "buckets", hour);
    if (!storage || bucket.conversationId === null) return { bucket: viewBucket, conversation: null, items: [], nextCursor: null };
    return readTransaction(storage, () => {
      const conversation = storage.prepare("SELECT record FROM conversations WHERE id = ?").get(bucket.conversationId);
      const tasks = hasTable(storage, "tasks");
      const inBucket = (conversationId: string) => `EXISTS (WITH RECURSIVE owners(id) AS (
          SELECT ${conversationId} UNION
          SELECT c.owner_conversation_id FROM owners o JOIN conversations c ON c.id = o.id WHERE c.owner_conversation_id IS NOT NULL
          ${tasks ? "UNION SELECT t.conversation_id FROM owners o JOIN conversations c ON c.id = o.id JOIN tasks t ON t.id = c.owner_task_id" : ""}
        ) SELECT 1 FROM owners WHERE id = ?)`;
      const documentOwner = tasks ? `CASE doc.scope_kind WHEN 'task' THEN (SELECT conversation_id FROM tasks WHERE id = doc.owner_id)
        ELSE doc.owner_id END` : "doc.owner_id";
      const { items, nextCursor } = scanRows(storage, [
        { table: "entries", columns: `'entry' AS kind, commit_seq AS seq, CAST(s.id AS TEXT) AS itemId,
          NULL AS document, NULL AS revisionKind, NULL AS documentVersion`, payloads: { content: "s.record" },
          filter: inBucket("s.conversation_id"), params: [bucket.conversationId] },
        { table: "document_revisions", columns: `'document' AS kind, s.seq, CAST(doc.id AS TEXT) AS itemId,
          s.kind AS revisionKind, s.version AS documentVersion`, payloads: { content: "s.content", document: "doc.record" },
        join: "CROSS JOIN documents doc ON doc.id = s.document_id",
        filter: `(doc.scope_kind IN ('conversation'${tasks ? ", 'task'" : ""}) AND ${inBucket(documentOwner)})
          OR (doc.scope_kind = 'session' AND doc.key_value = ? AND doc.kind IN (?, ?))`,
        params: [bucket.conversationId, JSON.stringify(`utc-hour:${hour}`),
          JSON.stringify("discord.bucket-ledger"), JSON.stringify("discord.session-conversation")] },
      ], page);
      return { ...cleanFields({ conversation: conversation ? decode(conversation.record) : null, items }), bucket: viewBucket, nextCursor };
    });
  }

  function transactionContext(id: string, page: Page) {
    const db = eventDb();
    if (!db || !hasTable(db, "transactions")) return;
    return readTransaction(db, () => {
      const row = db.prepare("SELECT * FROM transactions WHERE transactionId = ?").get(id);
      if (!row) return;
      const source = (kind: string, table: string, content: string, filter = "s.transactionId = ?", key: SQLOutputValue = id, join?: string) =>
        ({ table, columns: `'${kind}' AS kind, s.rowid AS position`, payloads: { content }, join, filter, params: [key] });
      const { items, nextCursor } = scanRows(db, [
        source("approval", "approvals", `json_object('approvalId', approvalId, 'generation', generation, 'version', version,
          'scope', scope, 'question', question, 'approverGroup', approverGroup, 'fingerprint', fingerprint, 'requestedAt', requestedAt,
          'receipt', json(receipt), 'invalidated', invalidated, 'consumedAt', consumed_at)`),
        source("approvalAudit", "approval_audit", `json_object('approvalId', s.approvalId, 'evidence', evidence,
          'reply', json(reply), 'outcome', outcome, 'createdAt', created_at)`, "a.transactionId = ?", id,
        "CROSS JOIN approvals a ON a.approvalId = s.approvalId"),
        source("callback", "callback_receipts", `json_object('requestId', requestId, 'role', role, 'sessionId', sessionId,
          'generation', generation, 'receipt', json(receipt), 'createdAt', created_at)`),
        source("delivery", "event_deliveries", "json_object('payload', json(payload), 'receipt', json(receipt), 'stale', stale)"),
        source("effect", "transaction_effects", `json_object('key', key, 'kind', kind, 'target', target, 'receipt', receipt, 'createdAt', created_at)`),
        source("eventCallback", "event_callback_receipts", "json_object('requestId', requestId, 'payload', json(payload), 'receipt', json(receipt))"),
        source("recovery", "transaction_recovery_audit", `json_object('version', version, 'generation', generation, 'history', json(history),
          'evidence', json(evidence), 'createdAt', created_at)`),
        source("route", "event_routes", "payload", "s.requestId = ?", row.requestId),
        source("subscription", "event_subscriptions", `json_object('subscriptionId', subscriptionId, 'repository', repository,
          'objectKind', objectKind, 'objectNumber', objectNumber, 'state', state, 'eventActions', json(eventActions), 'role', role,
          'sessionId', sessionId, 'generation', generation, 'activationSequence', activationSequence, 'deactivationSequence', deactivationSequence)`),
      ], page);
      return { ...cleanFields({ items }), transaction: withRef(unpack(row, "envelope", "observed"), "transactions", id), nextCursor };
    });
  }

  function transactionTranscript(id: string, page: Page, sessionId?: string) {
    const db = eventDb();
    const worker = db && hasTable(db, "transactions") ? db.prepare("SELECT transactionId, workspace, piSession FROM transactions WHERE transactionId = ?")
      .get(id) as Worker | undefined : undefined;
    if (!worker) return;
    const wanted = sessionId ?? worker.piSession;
    const sessions = [];
    let result: PageResult<unknown> | undefined;
    for (const { fd, stat, header } of transcriptFiles(worker)) {
      sessions.push(withRef(header, "worker-sessions", header.id, id));
      if (header.id === wanted && !result) result = jsonLines(fd, stat, page);
    }
    if (!result && page.cursor) throw new InvalidPageCursor();
    if (sessionId !== undefined && !result) return;
    return { ...cleanFields({ transactionId: id, sessionId: wanted, items: result?.items ?? [] }), sessions,
      nextCursor: result?.nextCursor ?? null };
  }

  function close() {
    if (closed) return;
    closed = true;
    try { events?.close(); } finally { pi?.close(); }
  }

  return { revisions, snapshot, bucketTranscript, transactionContext, transactionTranscript, resolveRef, close };
}

export type WebReader = ReturnType<typeof openWebReader>;
