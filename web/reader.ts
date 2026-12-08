import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import type { BigIntStats, Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";
import { approvalViewIdSql, committedConversationEntries, eventTimelineSources, eventTimelineTime, missingContextTime, missingTimelineTime, projectV2Facts, v2WorkLifecycles } from "../durable_store.ts";
import { redactLocalPaths } from "../path_redaction.ts";
import { stableKey } from "../event_router.ts";
import { bucketEntryKind, ledgerField, ledgerHour, ledgerTime, redactBucketText } from "../bucket_entries.ts";
import { redact } from "./redact.ts";

type Row = Record<string, SQLOutputValue>;
type Page = { cursor?: readonly number[]; limit: number };
type PageResult<T> = { items: T[]; nextCursor: number[] | null };
type DetailRow = Record<string, unknown>;
type RowSource = {
  table: string; columns: string; payloads: Record<string, string>; join?: string; filter: string; params: SQLOutputValue[];
};
export const inboxFilters = ["all", "subscribed", "unsubscribed", "delivered", "attention"] as const;
export const transactionFilters = ["all", "active", "running", "queued", "waiting", "waiting-approval", "waiting-external", "waiting-human", "completed", "cancelled"] as const;
export const timelineTypes = ["inbox", "delivery", "transaction", "message", "bucket", "ledger"] as const;
export const workFilters = ["all", ...v2WorkLifecycles] as const;
export const effectSettlements = ["all", "open", "unknown", "receipt"] as const;
export const rawKinds = ["inbox", "delivery", "route", "transaction", "effect", "bucket-doc", "bucket-entry", "worker-entry", "callback", "ledger-entry"] as const;
type InboxFilter = typeof inboxFilters[number];
type WorkFilter = typeof workFilters[number];
type EffectFilter = typeof effectSettlements[number];
type TransactionFilter = typeof transactionFilters[number];
type TimelineType = typeof timelineTypes[number];
export type RawKind = typeof rawKinds[number];
type RefFamily = "buckets" | "dialogue-buckets" | "transactions" | "works" | "worker-sessions" | "raw";
type Worker = { transactionId: string; workspace: string; piSession: string };
type Source = "events" | "pi" | "transcripts" | "bucket" | "slots";
type TranscriptRevision = { stat: Stats; scanned: number; version: number };
export type Revisions = Record<Source, string>;
export type ReaderOptions = {
  stateDir: string;
  statePath: string;
  eventsPath?: string;
  now?: () => number;
  maxConcurrentTransactions?: number;
  viewerSecret?: string;
  discordGuildId?: string;
  redactionSecrets?: () => readonly string[];
};

const missingPath = (error: unknown) => ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");
const chunkSize = 64 * 1024;
const maxLineSize = 256 * 1024;
const maxPageBytes = 1024 * 1024;
const maxDetailRecordBytes = 256 * 1024;
const maxDetailPageBytes = 512 * 1024;
const maxPageRows = 4096;
const maxSummarySessionCache = 256;
export const maxPageSize = 100;
const bucketColumns = "hour, conversation_id AS conversationId, ledger_version AS ledgerVersion, created_at AS createdAt";
const launchSucceeded = `kind = 'runner-launch' AND CASE WHEN json_valid(receipt)
  THEN json_extract(receipt, '$.started') IS NOT 0 ELSE receipt IS NOT NULL END`;
const emptyInboxCounts = { total: 0, subscribed: 0, unsubscribed: 0, pending: 0, delivered: 0, attention: 0 };
const emptyTransactionCounts = { total: 0, running: 0, queued: 0, waitingApproval: 0, waitingHuman: 0, waitingExternal: 0, completed: 0, cancelled: 0 };
const bucketKeys = (hour: string) => [`utc-hour:${hour}`, JSON.stringify(`utc-hour:${hour}`)];
const ledgerKind = "discord.bucket-ledger";
const snowflake = (id: unknown): id is string => typeof id === "string" && /^\d{15,22}$/.test(id);

function githubObjectUrl(repository: unknown, objectKind: unknown, objectNumber: unknown) {
  if (typeof repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    repository.split("/").some((part) => part === "." || part === "..") ||
    typeof objectNumber !== "number" || !Number.isSafeInteger(objectNumber) || objectNumber < 1) return null;
  const path = objectKind === "issue" ? "issues" : objectKind === "pull_request" ? "pull" : null;
  return path && `https://github.com/${repository}/${path}/${objectNumber}`;
}

function discordMessageUrl(guildId: unknown, channelId: unknown, messageId: unknown, threadId: unknown) {
  const channel = threadId ?? channelId;
  if (!snowflake(guildId) || !snowflake(channel) || (messageId != null && !snowflake(messageId))) return null;
  const path = `https://discord.com/channels/${guildId}/${channel}`;
  return messageId == null ? path : `${path}/${messageId}`;
}
const numberKey = (value: string) => /^(?:0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
const isoTime = (value: number) => new Date(value).toISOString();
export function validBucketHour(hour: string) {
  return /^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(hour) && Number.isFinite(Date.parse(hour)) &&
    isoTime(Date.parse(hour)).replace(".000Z", "Z") === hour;
}

function validRawId(kind: RawKind, value: string, fromRef: boolean) {
  if (kind === "worker-entry") return fromRef;
  if (kind === "inbox" || kind === "callback") return numberKey(value) !== undefined;
  if (kind === "bucket-entry" || kind === "ledger-entry") return fromRef && numberKey(value) !== undefined;
  if (kind === "bucket-doc") {
    if (value.startsWith("hour-")) return validBucketHour(value.slice(5));
    if (value.startsWith("doc-")) return fromRef && numberKey(value.slice(4)) !== undefined;
    if (value.startsWith("revision-")) return fromRef && numberKey(value.slice(9)) !== undefined;
    return false;
  }
  return value.length > 0 && value.length <= 256 && (fromRef ? !/[\u0000-\u001f\u007f]/.test(value) : /^[\w.:-]+$/.test(value));
}
const jsonPath = (column: string, path: string) => `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '${path}') END`;
const jsonOrText = (column: string) => `CASE WHEN json_valid(${column}) THEN json(${column}) ELSE ${column} END`;
// Durable writes JSON. Older document bodies may wrap the underlying object in a JSON string.
const documentBody = (column: string) => `CASE WHEN json_valid(${column}) THEN CASE json_type(${column})
  WHEN 'text' THEN json_extract(${column}, '$') ELSE ${column} END ELSE ${column} END`;

function discordEffects(alias: string) {
  // Keep absent IDs null and reject non-text values without returning large SQLite integers to JS.
  const receiptId = (field: string) => {
    const value = jsonPath(`${alias}.receipt`, `$.${field}`);
    return `CASE typeof(${value}) WHEN 'null' THEN NULL WHEN 'text' THEN ${value} ELSE '' END`;
  };
  const channel = receiptId("channelId");
  const message = receiptId("messageId");
  const thread = receiptId("threadId");
  const join = `LEFT JOIN discord_message_mappings m ON m.key = ${alias}.key
    LEFT JOIN discord_message_mappings original ON m.key IS NULL AND original.key = CASE
      WHEN ${alias}.kind = 'discord-approval-view' THEN ${alias}.target
      WHEN ${alias}.kind = 'discord-edit' AND ${alias}.key GLOB 'approval-view:*:[1-9]*'
        THEN 'approval-message:' || ${approvalViewIdSql(`${alias}.key`)} END`;
  return {
    join,
    match: `(${alias}.kind GLOB 'discord*' OR m.key IS NOT NULL
      OR ${channel} IS NOT NULL OR ${message} IS NOT NULL OR ${thread} IS NOT NULL)`,
    completed: `(${alias}.receipt IS NOT NULL OR m.key IS NOT NULL)`,
    channel: `coalesce(m.channel_id, original.channel_id, ${channel})`,
    message: `coalesce(m.message_id, original.message_id, ${message})`,
    thread: `coalesce(m.thread_id, original.thread_id, ${thread})`,
  };
}
const sqlTime = (expression: string) => `CAST(round(unixepoch(${expression}, 'subsec') * 1000) AS INTEGER)`;
const boundedText = (expression: string, bytes = 16 * 1024) => `CASE WHEN length(CAST((${expression}) AS BLOB)) <= ${bytes} THEN (${expression}) END`;
const routeDecision = (column: string) => boundedText(jsonPath(column, "$.decision"));
const pointerTime = (column: string, path = "$") => jsonPath(column, `${path}.receivedAt`);
const pointerRepo = (column: string, path = "$") => boundedText(jsonPath(column, `${path}.repository.fullName`));
const pointerObject = (column: string, path = "$") => boundedText(jsonPath(column, `${path}.object`));

function visibleTransactionRows(db: DatabaseSync, columns: string) {
  const rows = (comparison: "IN" | "NOT IN") => db.prepare(`SELECT ${columns} FROM transactions t WHERE status ${comparison} ('completed', 'cancelled')
    ORDER BY updated_at DESC, transactionId LIMIT 100`).all();
  return [...rows("NOT IN"), ...rows("IN")].sort((left, right) => Number(right.updatedAt) - Number(left.updatedAt) ||
    Buffer.compare(Buffer.from(String(left.transactionId)), Buffer.from(String(right.transactionId))));
}

function orderedRows(db: DatabaseSync, columns: string, source: string, filter: string, time: string, rowid: string,
  limit: number, before?: { time: number; rowid?: number; includeTies: boolean }) {
  const read = (condition: string, order: string, count: number, ...args: number[]) =>
    db.prepare(`SELECT ${columns} FROM ${source} WHERE (${filter}) ${condition} ORDER BY ${order} LIMIT ?`).all(...args, count);
  const order = `${time} DESC, ${rowid} DESC`;
  if (!before) return read("", order, limit);
  // Seek within the cursor timestamp first so tied rows resume at the cursor rowid even through an
  // expression index, where rowid is not part of the index key.
  const tied = (): Row[] => {
    if (!before.includeTies) return [];
    return before.rowid === undefined ? read(`AND ${time} = ?`, `${rowid} DESC`, limit, before.time) :
      read(`AND ${time} = ? AND ${rowid} < ?`, `${rowid} DESC`, limit, before.time, before.rowid);
  };
  const ties = tied();
  if (ties.length === limit) return ties;
  return [...ties, ...read(`AND ${time} < ?`, order, limit - ties.length, before.time)];
}

function cursorState(db: DatabaseSync | undefined) {
  const row = db && hasTable(db, "event_cursor") ? db.prepare("SELECT persisted, acknowledged FROM event_cursor WHERE singleton = 1").get() : undefined;
  return { persisted: Number(row?.persisted ?? 0), acknowledged: Number(row?.acknowledged ?? 0) };
}

function inboxMatch(db: DatabaseSync, alias = "i") {
  const eventKey = jsonPath(`${alias}.event`, "$.eventKey");
  const outcomeColumn = telemetry(db, "event_inbox", "match_outcome", alias);
  const hasDeliveries = hasTable(db, "event_deliveries");
  const hasRoutes = hasTable(db, "event_routes");
  const delivery = (filter: string) => hasDeliveries ?
    `EXISTS (SELECT 1 FROM event_deliveries d WHERE d.eventKey = ${eventKey} AND ${filter})` : "0";
  const route = (filter: string) => hasRoutes ?
    `EXISTS (SELECT 1 FROM event_routes r WHERE r.eventKey = ${eventKey} AND ${filter})` : "0";
  const status = `${alias}.status`;
  const outcome = `coalesce(${outcomeColumn}, CASE WHEN ${status} IN ('duplicate', 'untrusted', 'stale') THEN ${status}
    WHEN ${status} IN ('object_gone', 'object_not_found') THEN 'stale'
    WHEN ${status} = 'processed' AND ${delivery("1")} THEN 'subscribed'
    WHEN ${status} = 'processed' AND ${route("1")} THEN 'unsubscribed' END)`;
  return { eventKey, outcome, delivered: delivery("d.receipt IS NOT NULL AND d.stale = 0"),
    attention: `(${outcome} IN ('untrusted', 'stale') OR ${delivery("d.stale = 1")} OR ${route("r.status = 'stale'")})` };
}

function hasColumn(db: DatabaseSync, table: string, column: string) {
  return !!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column);
}

function telemetry(db: DatabaseSync, table: string, column: string, alias = "") {
  return hasColumn(db, table, column) ? `${alias}${alias ? "." : ""}${column}` : "NULL";
}

function pageResult<RowType, Item>(rows: RowType[], limit: number, item: (row: RowType) => Item, key: (row: RowType) => number[]) {
  const hasMore = rows.length > limit;
  const visible = rows.slice(0, limit);
  return { items: visible.map(item), hasMore, nextCursor: hasMore ? key(visible.at(-1)!) : null };
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function preview(value: unknown, max = 240) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, max) || null : null;
}

const previewWords = new Intl.Segmenter(undefined, { granularity: "word" });
function workerPreview(value: unknown) {
  const text = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  const max = 420;
  if (text.length <= max) return text || null;
  const limit = max - 1;
  let end = 0;
  for (const { index, segment } of previewWords.segment(text)) {
    const through = index + segment.length;
    if (through > limit) break;
    end = through;
  }
  // Long unbroken strings still need a bounded preview. Drop a split surrogate pair.
  const prefix = end ? text.slice(0, end) : text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
  return prefix.trimEnd() + "…";
}

function transcriptSummary(value: unknown, fallbackKind = "entry", summarize = preview) {
  const record = object(value);
  if (record.kind === bucketEntryKind) {
    const entry = object(record.data);
    return { kind: bucketEntryKind, role: typeof entry.category === "string" ? entry.category : null,
      timestamp: typeof entry.eventTime === "string" ? entry.eventTime : null, preview: summarize(entry.text), toolNames: [],
      ...(entry.truncated === true && { truncated: true, originalBytes: entry.originalBytes }),
    };
  }
  const model = Array.isArray(record.model) ? object(record.model[0]) : {};
  const message = object(record.message);
  const body = Object.keys(message).length ? message : Object.keys(model).length ? model : record;
  const kind = typeof record.type === "string" ? record.type : typeof record.kind === "string" ? record.kind : fallbackKind;
  const role = typeof body.role === "string" ? body.role : null;
  const timestamp = body.timestamp ?? record.timestamp;
  const parts = Array.isArray(body.content) ? body.content.map(object) : [];
  const toolNames = [...new Set([body.toolName, record.toolName, ...parts.filter((part) => part.type === "toolCall" || part.type === "tool_use")
    .map((part) => part.name)].map((name) => preview(name, 120)).filter((name): name is string => name !== null))].slice(0, 16);
  return { kind, role, timestamp: typeof timestamp === "string" || typeof timestamp === "number" ? timestamp : null,
    preview: summarize(body.text ?? body.content ?? body.stdout ?? body.toolResult) ??
      parts.map((part) => summarize(part.text)).find(Boolean) ?? summarize(record.text ?? record.input ?? record.message), toolNames };
}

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

type ContextSource = { table: string; kind: string; stamp?: string; content: string; filter: string; key: SQLOutputValue; join: string; rawId: string };

function contextPage(db: DatabaseSync, sources: ContextSource[], { cursor, limit }: Page) {
  const candidates = sources.flatMap(({ table, stamp, filter, key, join }, rank) => {
    const read = (condition: string, order: string, count: number, ...args: number[]) => db.prepare(`
      SELECT ${stamp ?? missingContextTime} AS stamp, s.rowid AS position FROM ${table} s ${join}
      WHERE (${filter}) ${condition} ORDER BY ${order} LIMIT ?`).all(key, ...args, count)
      .map((row) => ({ stamp: Number(row.stamp), rank, position: Number(row.position) }));
    const count = limit + 1;
    const order = stamp ? `${stamp}, s.rowid` : "s.rowid";
    if (!cursor) return read("", order, count);
    const [afterTime, afterRank, afterRow] = cursor;
    const afterTie = rank === afterRank ? "AND s.rowid > ?" : "";
    const tieArgs = rank === afterRank ? [afterRow] : [];
    if (!stamp) {
      if (afterTime < missingContextTime) return read("", order, count);
      return rank < afterRank ? [] : read(afterTie, order, count, ...tieArgs);
    }
    // Seek the tied rowids separately from later timestamps to keep both queries indexable.
    const tied = rank < afterRank ? [] : read(`AND ${stamp} = ? ${afterTie}`, "s.rowid", count, afterTime, ...tieArgs);
    if (tied.length === count) return tied;
    return [...tied, ...read(`AND ${stamp} > ?`, order, count - tied.length, afterTime)];
  });
  candidates.sort((a, b) => a.stamp - b.stamp || a.rank - b.rank || a.position - b.position);
  const items = [];
  let remainingBytes = maxDetailPageBytes;
  for (const { stamp, rank, position } of candidates.slice(0, limit)) {
    const { table, kind, content, join, rawId } = sources[rank];
    const source = `FROM ${table} s ${join} WHERE s.rowid = ?`;
    const bytes = Number(db.prepare(`SELECT coalesce(length(CAST((${content}) AS BLOB)), 0) AS bytes ${source}`).get(position)!.bytes);
    if (items.length && bytes > remainingBytes) break;
    const { rawId: rawKey, content: payload } = db.prepare(`SELECT ${rawId} AS rawId,
      CASE WHEN ? THEN (${content}) END AS content ${source}`).get(Number(bytes <= maxDetailRecordBytes), position)!;
    items.push({ kind, position, timestamp: stamp === missingContextTime ? null : stamp, rawId: rawKey,
      content: bytes <= maxDetailRecordBytes ? decode(payload) : { truncated: true, bytes } });
    remainingBytes = Math.max(0, remainingBytes - bytes);
  }
  const last = candidates[items.length - 1];
  return { items, nextCursor: items.length < candidates.length ? [last.stamp, last.rank, last.position] : null };
}

function jsonLines(fd: number, stat: Stats, { cursor, limit }: Page): PageResult<{ content: unknown; offset?: number }> {
  const [dev, ino, offset, skip] = cursor ?? [stat.dev, stat.ino, 0, 0];
  if (dev !== stat.dev || ino !== stat.ino || offset > stat.size) throw new InvalidPageCursor();
  const items: { content: unknown; offset?: number }[] = [];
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
      try { items.push({ content: JSON.parse(data.toString("utf8", start, newline)), offset: offset + start }); } catch { /* malformed line */ }
    } else {
      items.push({ content: { type: "oversized_record", message: "Transcript record exceeds the display limit." } });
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
  viewerSecret, discordGuildId, redactionSecrets, maxConcurrentTransactions = 2 }: ReaderOptions) {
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
  function rawLink(kind: RawKind, id: string | number) {
    const key = String(id);
    const pathId = kind === "inbox" ? key : navigationRef("raw", key, kind);
    return `/v1/view/raw/${kind}/${encodeURIComponent(pathId)}`;
  }
  function humanText(value: unknown, max?: number) {
    return preview(redact(value, redactionSecrets?.() ?? viewerSecret), max);
  }
  function actionTarget(value: string | null) {
    return value && redact(value, redactionSecrets?.() ?? viewerSecret) === value ? value : null;
  }
  const githubUrl = (repository: unknown, kind: unknown, number: unknown) => actionTarget(githubObjectUrl(repository, kind, number));
  const discordUrl = ({ channelId, messageId, threadId }: Record<string, unknown>) =>
    actionTarget(discordMessageUrl(discordGuildId, channelId, messageId, threadId));
  let transcriptSizes = new Map<string, TranscriptRevision>();
  const summarySessions = new Map<string, { sessionId: string; name: string }>();
  const eventDb = () => closed ? undefined : events ??= readOnly(eventsPath);
  const piDb = () => closed ? undefined : pi ??= readOnly(statePath);
  const currentHour = () => new Date(now()).toISOString().slice(0, 13) + ":00:00Z";

  function* summarySessionNames(directory: string, sessionId: string, cachedName?: string) {
    if (!sessionId || basename(sessionId) !== sessionId || sessionId.includes("\0")) return;
    const directName = `${sessionId}.jsonl`;
    yield directName;
    if (cachedName && cachedName !== directName) yield cachedName;
    // Pi also uses timestamp-prefixed filenames. Keep only matching names and
    // close the directory before validating any candidate files.
    const suffix = `_${directName}`;
    const candidates: string[] = [];
    try {
      const entries = opendirSync(directory);
      try {
        for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
          if (entry.name !== cachedName && entry.name.endsWith(suffix)) candidates.push(entry.name);
        }
      } finally { entries.closeSync(); }
    } catch (error) { if (missingPath(error)) return; throw error; }
    yield* candidates.sort();
  }

  function* transcriptFiles(worker: Worker, sessionId?: string) {
    const directory = join(transcriptRoot, stableKey("worker-session", worker.transactionId));
    const pathStat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
    let parent: BigIntStats;
    let root: BigIntStats;
    let folder: BigIntStats;
    let rootPath: string;
    let directoryPath: string;
    let workspace: string;
    let workspaceMissing = false;
    if (!isAbsolute(worker.workspace)) return;
    let names: Iterable<string>;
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
      try { workspace = realpathSync(worker.workspace); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        workspace = resolve(worker.workspace);
        workspaceMissing = true;
      }
      const cached = sessionId === undefined ? undefined : summarySessions.get(worker.transactionId);
      names = sessionId === undefined ? readdirSync(directory).filter((name) => name.endsWith(".jsonl")).sort() :
        summarySessionNames(directoryPath, sessionId, cached && cached.sessionId === sessionId ? cached.name : undefined);
    } catch (error) { if (missingPath(error)) return; throw error; }
    // Directory timestamps also detect a replacement that was renamed back between identity checks.
    const stableDirectories = () => unchangedDirectory(parent, pathStat(dirname(rootPath))) &&
      unchangedDirectory(root, pathStat(transcriptRoot)) && unchangedDirectory(folder, pathStat(directory)) &&
      realpathSync(transcriptRoot) === rootPath && realpathSync(directory) === directoryPath;
    for (const name of names) {
      if (/\.launch\.jsonl$/i.test(name)) continue;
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
          (sessionId !== undefined && header.id !== sessionId) ||
          (name !== `${header.id}.jsonl` && !name.endsWith(`_${header.id}.jsonl`)) || typeof header.cwd !== "string" ||
          !isAbsolute(header.cwd) || typeof header.timestamp !== "string" || !Number.isFinite(Date.parse(header.timestamp))) continue;
        if ((workspaceMissing ? resolve(header.cwd) : realpathSync(header.cwd)) !== workspace) continue;
        if (sessionId !== undefined) {
          summarySessions.delete(worker.transactionId);
          summarySessions.set(worker.transactionId, { sessionId, name });
          if (summarySessions.size > maxSummarySessionCache) summarySessions.delete(summarySessions.keys().next().value!);
        }
        yield { fd, name, stat, header: header as { type: "session"; id: string; cwd: string; timestamp: string } };
        if (sessionId !== undefined) return;
      } catch (error) {
        if (!(error instanceof SyntaxError) && !missingPath(error)) throw error;
      } finally { if (fd !== undefined) closeSync(fd); }
    }
  }

  function revisions(): Revisions {
    const db = eventDb();
    // SQLite data_version fingerprints all committed event DB writes, including transaction
    // telemetry, leases and session history. Sample it first to cover races with snapshot reads.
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
        WHERE status NOT IN ('completed', 'cancelled') OR transactionId IN (SELECT transactionId FROM transactions WHERE status IN ('completed', 'cancelled')
          ORDER BY updated_at DESC, transactionId LIMIT 100) ORDER BY transactionId`).all() as Worker[];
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
    // Lease expiry can change slot utilization without a SQLite commit.
    const slots = db ? JSON.stringify(liveLeases(db, now()).map(row => [row.transactionId, row.leaseUntil])) : "[]";
    return { events: String(eventVersion), pi: `${piVersion}:${commitSeq}`, transcripts, bucket: currentHour(), slots };
  }

  function hourlyRows(db: DatabaseSync, limit: number, hour?: string, before?: string) {
    const comparison = hour ? "= ?" : before ? "< ?" : "IS NOT NULL";
    const selection = hour ?? before;
    const params = () => selection ? [selection] : [];
    const legacy = hasTable(db, "hourly_buckets");
    const ledger = hasTable(db, "bucket_entry_outbox");
    const hourKey = ledgerHour("payload");
    const queries = [];
    const bindings: (string | number)[] = [];
    if (legacy) {
      queries.push(`SELECT hour FROM hourly_buckets WHERE hour ${comparison}`);
      bindings.push(...params());
    }
    if (ledger) {
      queries.push(`SELECT ${hourKey} AS hour FROM bucket_entry_outbox WHERE ready = 1 AND ${hourKey} ${comparison}
        GROUP BY ${hourKey}`);
      bindings.push(...params());
    }
    if (!queries.length) return [];
    const rows = db.prepare(`SELECT hour FROM (${queries.join(" UNION ")}) ORDER BY hour DESC LIMIT ?`).all(...bindings, limit);
    const oldRow = legacy && db.prepare(`SELECT ${bucketColumns} FROM hourly_buckets WHERE hour = ?`);
    const ledgerCount = ledger && db.prepare(`SELECT count(*) AS count, min(${ledgerTime("payload")}) AS createdAt
      FROM bucket_entry_outbox WHERE ready = 1 AND ${hourKey} = ?`);
    return rows.map(({ hour }) => {
      const aggregate = ledgerCount ? ledgerCount.get(hour) : undefined;
      const old = oldRow ? oldRow.get(hour) : undefined;
      return { ...{ hour, conversationId: null, ledgerVersion: null, createdAt: aggregate?.createdAt ?? null }, ...old,
        ledgerEntryCount: aggregate?.count ?? 0 };
    });
  }

  function ledgerSource(db: DatabaseSync) {
    const entry = (field: Parameters<typeof ledgerField>[1]) => ledgerField("s.payload", field);
    const tx = hasTable(db, "transactions");
    const attr = (field: string) => {
      const column = telemetry(db, "bucket_entry_outbox", field, "s");
      return tx ? `coalesce(${column}, t.${field})` : column;
    };
    return { source: `bucket_entry_outbox s ${tx ? `LEFT JOIN transactions t ON t.transactionId = ${entry("transactionId")}` : ""}`,
      fields: `s.rowid AS id, 'recorded' AS status, ${entry("category")} AS title,
        ${boundedText(entry("text"), 16 * 1024)} AS summary, ${attr("repository")} AS repository,
        json_object('kind', ${attr("object_kind")}, 'number', ${attr("object_number")}) AS objectRef,
        ${telemetry(db, "bucket_entry_outbox", "channel_id", "s")} AS channelId,
        ${entry("transactionId")} AS transactionId, ${entry("truncated")} AS truncated,
        ${entry("originalBytes")} AS originalBytes, ${ledgerHour("s.payload")} AS bucketHour` };
  }

  function ledgerText(value: unknown) {
    const secrets = redactionSecrets?.() ?? (viewerSecret ? [viewerSecret] : []);
    return typeof value === "string" ? redactBucketText(value, secrets) : null;
  }

  function dialogueBucketRow(row: Row) {
    const { position, allowedRepos, ...fields } = row;
    return withRef({ ...fields, allowedRepos: decode(allowedRepos) }, "dialogue-buckets", String(position));
  }

  const dialogueColumns = `rowid AS position, guild_id AS guildId, parent_channel_id AS parentChannelId, utc_hour AS hour,
    allowed_repos_json AS allowedRepos, conversation_id AS conversationId, created_at AS createdAt, updated_at AS updatedAt`;

  function dialogueBuckets({ cursor, limit }: Page) {
    const db = eventDb();
    if (!db || !hasTable(db, "dialogue_buckets")) return { items: [], nextCursor: null, hasMore: false };
    const rows = db.prepare(`SELECT ${dialogueColumns} FROM dialogue_buckets WHERE rowid < ? ORDER BY rowid DESC LIMIT ?`)
      .all(cursor?.[0] ?? Number.MAX_SAFE_INTEGER, limit + 1);
    return pageResult(rows, limit, dialogueBucketRow, row => [Number(row.position)]);
  }

  function hasCountedLeases(db: DatabaseSync) {
    return hasTable(db, "transaction_leases") && hasColumn(db, "transaction_leases", "counts_slot");
  }

  const liveSlot = "counts_slot = 1 AND lease_until > ?";
  function liveLeases(db: DatabaseSync, at: number, holders = false) {
    if (!hasCountedLeases(db)) return [];
    const details = holders ? `, t.object_kind AS objectKind, t.status, t.phase, t.terminal, ${jsonPath("t.envelope", "$.action")} AS action,
      ${["hc_state AS hcState", "hc_status AS hcStatus", "stalled_since AS stalledSince", "stall_reason AS stallReason"].map(mapping => {
        const [column, name] = mapping.split(" AS ");
        return `${telemetry(db, "transactions", column, "t")} AS ${name}`;
      }).join(", ")}` : "";
    return db.prepare(`SELECT l.transactionId, l.lease_until AS leaseUntil${details} FROM transaction_leases l
      ${holders ? "JOIN transactions t ON t.transactionId = l.transactionId" : ""} WHERE ${liveSlot} ORDER BY l.transactionId`).all(at);
  }

  function lifecycleFields(db: DatabaseSync, at: number) {
    const counts = hasCountedLeases(db) ? `EXISTS (SELECT 1 FROM transaction_leases l WHERE l.transactionId = t.transactionId
      AND ${liveSlot.replace("?", String(Math.trunc(at)))})` : "0";
    const fields = Object.entries({ queue_position: "queuePosition", ready_at: "readyAt", queue_block_reason: "queueBlockReason",
      hc_state: "hcState", hc_status: "hcStatus", hc_turn: "hcTurn", hc_active_children: "hcActiveChildren",
      hc_finished_children: "hcFinishedChildren", hc_observed_at: "hcObservedAt", stalled_since: "stalledSince",
      stall_reason: "stallReason", last_progress_at: "lastProgressAt" });
    return [`${counts} AS countsSlot`, ...fields.map(([column, name]) => `${telemetry(db, "transactions", column, "t")} AS ${name}`)].join(", ");
  }

  const emptySlots = { used: 0, limit: maxConcurrentTransactions, consultUsed: 0,
    consultLimit: Math.max(1, maxConcurrentTransactions - 1), stalledCount: 0, holders: [] };
  const emptyV2 = { counts: { works: 0, active: 0, waitingGate: 0, waitingTime: 0, done: 0, stopped: 0, handedOff: 0,
    gates: 0, effects: { open: 0, unknown: 0, receipt: 0 } }, works: [], gates: [], effects: [] };

  function snapshot(): Record<string, unknown> {
    const db = eventDb();
    const hour = currentHour();
    const at = now();
    const empty = { currentHour: hour, bucket: null, buckets: [], dialogueBuckets: [], ledger: { version: 0, entries: [] }, subscriptions: [],
      historicalSubscriptions: [], transactions: [], recentRoutes: [], recentDeliveries: [], cursor: cursorState(undefined),
      inboxCounts: emptyInboxCounts, transactionCounts: emptyTransactionCounts, slots: emptySlots, v2: emptyV2 };
    if (!db) return cleanFields(empty);
    return readTransaction(db, () => {
      const durable = hasTable(db, "transactions");
      const buckets = hourlyRows(db, 100);
      const bucket = hourlyRows(db, 1, hour)[0] ?? null;
      const ledger = durable ? { version: db.prepare("SELECT version FROM ledger_revision").get()?.version ?? 0,
        entries: db.prepare(`SELECT l.transactionId, l.phase, l.status, l.waiting_reason, l.summary,
          ${boundedText("l.session_binding")} AS session_binding, l.version, l.updated_at,
          t.repository, t.object_kind AS objectKind, t.object_number AS objectNumber, t.terminalName
          FROM active_ledger l LEFT JOIN transactions t ON t.transactionId = l.transactionId ORDER BY l.rowid LIMIT 100`).all() } : empty.ledger;
      const inbox = hasTable(db, "event_inbox") ? inboxMatch(db) : undefined;
      const inboxCounts = inbox ? db.prepare(`SELECT count(*) AS total,
        count(*) FILTER (WHERE ${inbox.outcome} = 'subscribed') AS subscribed,
        count(*) FILTER (WHERE ${inbox.outcome} = 'unsubscribed') AS unsubscribed,
        count(*) FILTER (WHERE i.status = 'pending') AS pending,
        count(*) FILTER (WHERE ${inbox.delivered}) AS delivered,
        count(*) FILTER (WHERE ${inbox.attention}) AS attention FROM event_inbox i`).get() : emptyInboxCounts;
      const transactionCounts = durable ? db.prepare(`SELECT count(*) AS total,
        count(*) FILTER (WHERE status = 'running') AS running, count(*) FILTER (WHERE status = 'queued') AS queued,
        count(*) FILTER (WHERE status = 'waiting-approval') AS waitingApproval,
        count(*) FILTER (WHERE status = 'waiting-human') AS waitingHuman,
        count(*) FILTER (WHERE status = 'waiting-external') AS waitingExternal,
        count(*) FILTER (WHERE status = 'completed') AS completed, count(*) FILTER (WHERE status = 'cancelled') AS cancelled FROM transactions`).get() : emptyTransactionCounts;
      const subscriptionRows = (state: "active" | "historical") => hasTable(db, "event_subscriptions") ? db.prepare(`SELECT * FROM event_subscriptions
        WHERE state ${state === "active" ? "=" : "<>"} 'active' ORDER BY rowid DESC LIMIT 100`)
        .all().map((row) => unpack(row, "eventActions")) : [];
      const transactions = durable ? visibleTransactionRows(db, `transactionId, repository, object_kind AS objectKind, object_number AS objectNumber,
        head_sha AS headSha, phase, status, version, role, generation, terminal, terminalName,
        ${boundedText("waitingReason")} AS waitingReason, ${boundedText("summary")} AS summary, updated_at AS updatedAt, ${lifecycleFields(db, at)},
        (SELECT count(*) FROM approvals WHERE approvals.transactionId = t.transactionId) AS approvalCount,
        (SELECT count(*) FROM transaction_recovery_audit WHERE transaction_recovery_audit.transactionId = t.transactionId) AS recoveryCount`) : [];
      const recentRoutes = hasTable(db, "event_routes") ? db.prepare(`SELECT routeKey, eventKey, requestId, action, status, ${boundedText("payload")} AS payload
        FROM event_routes ORDER BY rowid DESC LIMIT 50`).all().map((row) => unpack(row, "payload")) : [];
      const recentDeliveries = hasTable(db, "event_deliveries") ? db.prepare(`SELECT deliveryRequestId, transactionId, eventKey, ordering, stale,
        ${boundedText("payload")} AS payload, ${boundedText("receipt")} AS receipt FROM event_deliveries ORDER BY rowid DESC LIMIT 50`).all().map((row) => unpack(row, "payload", "receipt")) : [];
      const leases = durable ? liveLeases(db, at, true) : [];
      return { ...cleanFields({ ...empty, cursor: cursorState(db), inboxCounts, transactionCounts, subscriptions: subscriptionRows("active"),
        historicalSubscriptions: subscriptionRows("historical"), recentRoutes, recentDeliveries }),
        slots: { ...emptySlots, used: leases.length, consultUsed: leases.filter(row => row.action === "CONSULT").length,
          stalledCount: leases.filter(row => row.stalledSince != null).length, holders: leases.map(({ action: _action, ...row }) =>
            withRef(row, "transactions", String(row.transactionId))) },
        bucket: bucket && withRef(bucket, "buckets", String(bucket.hour)),
        buckets: buckets.map((row) => withRef(row, "buckets", String(row.hour))),
        dialogueBuckets: dialogueBuckets({ limit: 100 }).items,
        ledger: { ...ledger, entries: ledger.entries.map((row) => withRef({ ...row, session_binding: decode(row.session_binding),
          githubUrl: githubUrl(row.repository, row.objectKind, row.objectNumber) }, "transactions", String(row.transactionId))) },
        transactions: transactions.map((row) => withRef({ ...unpack(row, "hcFinishedChildren"), countsSlot: !!row.countsSlot, githubUrl: githubUrl(row.repository, row.objectKind, row.objectNumber) },
          "transactions", String(row.transactionId))),
        v2: v2Snapshot() };
    });
  }

  function v2Snapshot() {
    const projection = v2Projection();
    if (!projection) return emptyV2;
    return { counts: projection.counts, works: projection.works.slice(0, 50).map(v2WorkView),
      gates: projection.gates.slice(0, 50).map(v2GateView),
      effects: projection.effects.slice(-50).reverse().map(v2EffectView) };
  }

  function inbox(filter: InboxFilter, { cursor, limit }: Page) {
    const db = eventDb();
    if (!db || !hasTable(db, "event_inbox")) return { items: [], cursor: cursorState(db), nextCursor: null, hasMore: false };
    return readTransaction(db, () => {
      const match = inboxMatch(db);
      const predicates = { all: "1", subscribed: `${match.outcome} = 'subscribed'`, unsubscribed: `${match.outcome} = 'unsubscribed'`,
        delivered: match.delivered, attention: match.attention };
      const rows = db.prepare(`SELECT i.position, i.sequence, i.deliveryId, i.status, ${match.outcome} AS matchOutcome,
        ${match.eventKey} AS eventKey, ${sourceTime(db, "event_inbox", "i", "i.pointer")} AS timestampMs,
        ${telemetry(db, "event_inbox", "updated_at", "i")} AS updatedAt,
        ${pointerRepo("i.pointer")} AS repository, ${pointerObject("i.pointer")} AS objectRef,
        ${boundedText(jsonPath("i.pointer", "$.event"))} AS event, ${boundedText(jsonPath("i.pointer", "$.action"))} AS action
        FROM event_inbox i WHERE ${cursor ? "i.position < ? AND" : ""} ${predicates[filter]}
        ORDER BY i.position DESC LIMIT ?`).all(...(cursor ?? []), limit + 1);
      const deliveries = hasTable(db, "event_deliveries") ? db.prepare(`SELECT deliveryRequestId, transactionId, stale,
        receipt IS NOT NULL AS acknowledged, ${telemetry(db, "event_deliveries", "acked_at")} AS ackedAt
        FROM event_deliveries WHERE eventKey = ? ORDER BY ordering DESC, deliveryRequestId DESC LIMIT 31`) : undefined;
      const routes = hasTable(db, "event_routes") ? db.prepare(`SELECT routeKey, requestId, action, status, ${routeDecision("payload")} AS decision
        FROM event_routes WHERE eventKey = ? ORDER BY rowid DESC LIMIT 31`) : undefined;
      return { ...pageResult(rows, limit, ({ timestampMs, ...row }) => {
        const deliveryRows = row.eventKey ? deliveries?.all(row.eventKey) ?? [] : [];
        const routeRows = row.eventKey ? routes?.all(row.eventKey) ?? [] : [];
        const routeViews = routeRows.slice(0, 30).map((route) => ({ ...cleanFields(unpack(route, "decision")), rawUrl: rawLink("route", String(route.routeKey)) }));
        const pointer = unpack(row, "objectRef");
        const { kind, number } = object(pointer.objectRef);
        return { ...cleanFields(pointer), githubUrl: githubUrl(row.repository, kind, number),
          timestamp: timestampMs === null ? null : isoTime(Number(timestampMs)),
          deliveries: deliveryRows.slice(0, 30).map((delivery) => ({ ...cleanFields(delivery), stale: !!delivery.stale,
            acknowledged: !!delivery.acknowledged, transactionRef: navigationRef("transactions", String(delivery.transactionId)),
            rawUrl: rawLink("delivery", String(delivery.deliveryRequestId)) })),
          routes: routeViews, route: routeViews[0] ?? null, hasMoreDeliveries: deliveryRows.length > 30, hasMoreRoutes: routeRows.length > 30,
          rawUrl: rawLink("inbox", Number(row.position)) };
      }, (row) => [Number(row.position)]), cursor: cursorState(db) };
    });
  }

  function triggerEventSql(db: DatabaseSync, alias: string) {
    const envelope = `${alias}.envelope`;
    const name = jsonPath(envelope, "$.event.name");
    const action = jsonPath(envelope, "$.event.action");
    const fromEnvelope = `nullif(${name}, '') || '.' || nullif(${action}, '')`;
    if (!hasTable(db, "event_routes")) return fromEnvelope;
    const fromRoute = (root: string, nameKey: string) => `nullif(${jsonPath("r.payload", `${root}.${nameKey}`)}, '') || '.' ||
      nullif(${jsonPath("r.payload", `${root}.action`)}, '')`;
    return `coalesce(${fromEnvelope}, (SELECT coalesce(${fromRoute("$.pointer", "event")}, ${fromRoute("$.event", "name")})
      FROM event_routes r WHERE r.requestId = ${alias}.requestId))`;
  }

  function shortTransactionId(id: string) {
    return actionTarget(id) ? id.slice(0, 8) : "[REDACTED]";
  }

  function transactions(status: TransactionFilter, { cursor, limit }: Page) {
    const db = eventDb();
    if (!db || !hasTable(db, "transactions")) return { items: [], nextCursor: null, hasMore: false };
    const predicate = status === "all" ? "1" : status === "active" ? "t.status NOT IN ('completed', 'cancelled')" :
      status === "waiting" ? "t.status IN ('waiting-approval', 'waiting-human', 'waiting-external')" : `t.status = '${status}'`;
    const effects = discordEffects("e");
    const rows = orderedRows(db, `t.rowid AS pageKey, t.transactionId, t.repository, t.object_kind AS objectKind,
      t.object_number AS objectNumber, t.phase, t.status, t.terminal, t.terminalName, t.generation,
      ${triggerEventSql(db, "t")} AS triggerEvent, ${lifecycleFields(db, now())},
      ${boundedText("t.waitingReason")} AS waitingReason, ${boundedText("t.summary")} AS summary, t.updated_at AS updatedAt,
      (coalesce(t.terminal, '') <> '' OR EXISTS (SELECT 1 FROM transaction_effects WHERE transactionId = t.transactionId AND ${launchSucceeded})) AS agentLaunched,
      ((SELECT count(*) FROM transaction_effects e ${effects.join} WHERE e.transactionId = t.transactionId AND ${effects.match}) +
        (SELECT count(*) FROM callback_receipts WHERE transactionId = t.transactionId)) AS messageCount`,
      "transactions t", predicate, "t.updated_at", "t.rowid", limit + 1,
      cursor && { time: cursor[0], rowid: cursor[1], includeTies: true });
    return pageResult(rows, limit, ({ pageKey: _pageKey, ...row }) => ({ ...withRef({ ...unpack(row, "hcFinishedChildren"), countsSlot: !!row.countsSlot, agentLaunched: !!row.agentLaunched,
      githubUrl: githubUrl(row.repository, row.objectKind, row.objectNumber), summary: humanText(row.summary),
      waitingReason: humanText(row.waitingReason), shortId: shortTransactionId(String(row.transactionId)) }, "transactions", String(row.transactionId)),
      rawUrl: rawLink("transaction", String(row.transactionId)) }), (row) => [Number(row.updatedAt), Number(row.pageKey)]);
  }

  function sourceTime(db: DatabaseSync, table: string, alias: string, pointer: string, path?: string) {
    return `coalesce(${sqlTime(telemetry(db, table, "created_at", alias))}, ${sqlTime(pointerTime(pointer, path))})`;
  }

  function callbackTimelineSource() {
    // Older receipts have no scope column. Only the typed heartbeat response carries a lease expiry.
    const receipt = "CASE WHEN json_valid(receipt) THEN receipt END";
    const fieldIs = (key: string, type: string) => `json_type(${receipt}, '$.${key}') = '${type}'`;
    const heartbeat = [fieldIs("leaseUntil", "integer"), fieldIs("version", "integer"),
      fieldIs("phase", "text"), fieldIs("status", "text")].join(" AND ");
    const state = ["phase", "status", "version"].map((key) => `json_extract(${receipt}, '$.${key}')`).join(", ");
    // Find the last heartbeat in each run before applying the timeline cursor or limit.
    return `(SELECT *, lead(heartbeatState) OVER (
        PARTITION BY transactionId, role, sessionId, generation
        ORDER BY created_at, rowid
      ) AS nextHeartbeatState
      FROM (SELECT rowid, created_at, transactionId, role, sessionId, generation, receipt,
        CASE WHEN ${heartbeat} THEN json_array(${state}) END AS heartbeatState FROM callback_receipts)
    ) s JOIN transactions t ON t.transactionId = s.transactionId`;
  }

  function timeline(types: TimelineType[], { cursor, limit }: Page) {
    const db = eventDb();
    if (!db) return { items: [], nextCursor: null, hasMore: false };
    return readTransaction(db, () => {
      const rows: (Row & { category: TimelineType; rank: number; rawKind: RawKind; stamp: number; pageKey: number })[] = [];
      function read(category: TimelineType, rank: number, rawKind: RawKind, table: string, time: string, fields: string,
        condition = "1", source = `${table} s`, ordered = false) {
        if (!types.includes(category) || !hasTable(db!, table)) return;
        const columns = `${time} AS stamp, s.rowid AS pageKey, ${fields}`;
        const found = ordered ? orderedRows(db!, columns, source, condition, time, "s.rowid", limit + 1,
          cursor && { time: cursor[0], rowid: rank === cursor[1] ? cursor[2] : undefined, includeTies: rank <= cursor[1] }) :
          db!.prepare(`SELECT ${columns} FROM ${source} WHERE (${condition}) ${cursor ? `AND (${time}, ${rank}, s.rowid) < (?, ?, ?)` : ""}
            ORDER BY stamp DESC, s.rowid DESC LIMIT ?`).all(...(cursor ?? []), limit + 1);
        rows.push(...found.map((row) => ({ ...row, category, rank, rawKind, stamp: Number(row.stamp), pageKey: Number(row.pageKey) })));
      }
      function readEvents(category: "inbox" | "delivery", rank: number, fields: string) {
        const { table, pointer, path } = eventTimelineSources[category];
        const time = eventTimelineTime(telemetry(db!, table, "created_at", "s"), `s.${pointer}`, path);
        read(category, rank, category, table, time, fields, "1", undefined, true);
      }
      if (types.includes("inbox") && hasTable(db, "event_inbox")) {
        const match = inboxMatch(db, "s");
        readEvents("inbox", 1, `s.position AS id, s.status,
          ${boundedText(jsonPath("s.pointer", "$.event"))} AS title, ${match.outcome} AS summary, ${pointerRepo("s.pointer")} AS repository,
          ${pointerObject("s.pointer")} AS objectRef, NULL AS transactionId, NULL AS bucketHour`);
      }
      if (types.includes("delivery") && hasTable(db, "event_deliveries")) {
        readEvents("delivery", 2, `s.deliveryRequestId AS id,
          CASE WHEN s.stale = 1 THEN 'stale' WHEN s.receipt IS NOT NULL THEN 'acknowledged' ELSE 'pending' END AS status,
          'Subscription delivery' AS title, ${boundedText(jsonPath("s.payload", "$.action"))} AS summary,
          ${pointerRepo("s.payload", "$.ref")} AS repository, ${pointerObject("s.payload", "$.ref")} AS objectRef,
          s.transactionId, NULL AS bucketHour`);
      }
      read("transaction", 3, "transaction", "transactions", "s.updated_at", `s.transactionId AS id, s.status, s.phase AS title,
        ${boundedText("s.summary")} AS summary, s.repository, json_object('kind', s.object_kind, 'number', s.object_number) AS objectRef,
        s.transactionId, NULL AS bucketHour`, "1", undefined, true);
      if (types.includes("message") && hasTable(db, "transactions") && hasTable(db, "transaction_effects")) {
        const effects = discordEffects("s");
        read("message", 4, "effect", "transaction_effects", "s.created_at", `s.key AS id,
          CASE WHEN ${effects.completed} THEN 'completed' ELSE 'pending' END AS status,
          s.kind AS title, ${boundedText(telemetry(db, "transaction_effects", "message_summary", "s"))} AS summary,
          t.repository, CASE WHEN t.transactionId IS NOT NULL THEN json_object('kind', t.object_kind, 'number', t.object_number) END AS objectRef,
          s.transactionId, NULL AS bucketHour`, effects.match,
        `transaction_effects s LEFT JOIN transactions t ON t.transactionId = s.transactionId ${effects.join}`);
      }
      if (types.includes("message") && hasTable(db, "transactions")) {
        read("message", 5, "callback", "callback_receipts", "s.created_at", `s.rowid AS id,
          CASE WHEN s.heartbeatState IS NULL THEN 'received' ELSE ${boundedText(jsonPath("s.receipt", "$.status"))} END AS status,
          CASE WHEN s.heartbeatState IS NULL THEN 'Worker callback' ELSE 'Worker heartbeat' END AS title,
          CASE WHEN s.heartbeatState IS NOT NULL THEN s.role END AS role,
          ${boundedText(jsonPath("s.receipt", "$.phase"))} AS summary, t.repository,
          json_object('kind', t.object_kind, 'number', t.object_number) AS objectRef, s.transactionId, NULL AS bucketHour`,
        "s.heartbeatState IS NULL OR s.heartbeatState IS NOT s.nextHeartbeatState", callbackTimelineSource());
      }
      const current = currentHour();
      read("bucket", 6, "bucket-doc", "hourly_buckets", "s.created_at", `s.hour AS id, 'recorded' AS status,
        'Hourly bucket' AS title, NULL AS summary, NULL AS repository, NULL AS objectRef, NULL AS transactionId, s.hour AS bucketHour`);
      if (types.includes("ledger") && hasTable(db, "bucket_entry_outbox")) {
        const { source, fields } = ledgerSource(db);
        const stamp = ledgerTime("s.payload");
        read("ledger", 7, "ledger-entry", "bucket_entry_outbox", stamp, fields, `s.ready = 1 AND ${stamp} IS NOT NULL`, source, true);
      }
      rows.sort((a, b) => b.stamp - a.stamp || b.rank - a.rank || b.pageKey - a.pageKey);
      return pageResult(rows, limit, ({ stamp, pageKey, rank, rawKind, ...row }) => {
        const id = String(row.id);
        const status = row.category === "bucket" ? row.bucketHour === current ? "active" : "historical" : row.status;
        const title = humanText(row.title) ?? (row.category === "inbox" ? "Webhook event" : row.category);
        const summary = row.category === "ledger" ? humanText(ledgerText(row.summary)) : humanText(row.summary);
        const fields = unpack({ ...row, id: `${row.category}:${rank}:${pageKey}`, title, status, summary }, "objectRef");
        const { kind, number } = object(fields.objectRef);
        return { ...cleanFields(fields), githubUrl: githubUrl(row.repository, kind, number),
          timestamp: stamp === missingTimelineTime ? null : isoTime(stamp),
          transactionRef: typeof row.transactionId === "string" ? navigationRef("transactions", row.transactionId) : null,
          bucketRef: typeof row.bucketHour === "string" ? navigationRef("buckets", row.bucketHour) : null,
          rawUrl: rawLink(rawKind, row.category === "bucket" ? `hour-${id}` : id) };
      }, (row) => [row.stamp, row.rank, row.pageKey]);
    });
  }

  function findLedger(storage: DatabaseSync | undefined, hour: string) {
    if (!storage || !hasTable(storage, "documents")) return;
    return storage.prepare(`SELECT id FROM documents WHERE scope_kind = 'session' AND key_value IN (?, ?) AND kind IN (?, ?)
      AND retired_at IS NULL ORDER BY id DESC LIMIT 1`).get(...bucketKeys(hour), ledgerKind, JSON.stringify(ledgerKind));
  }

  function ledgerStats(storage: DatabaseSync, docId: SQLOutputValue) {
    // BucketLedger checkpoints every change as a complete base in project_agent.ts.
    return storage.prepare(`SELECT seq, ${jsonPath("body", "$.version")} AS version,
      CASE WHEN json_valid(body) THEN json_array_length(body, '$.entries') ELSE 0 END AS entryCount
      FROM (SELECT seq, ${documentBody("content")} AS body FROM document_revisions
        WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1)`).get(docId);
  }

  function bucketItem(row: Row, persistedTransactionCount: number, current = currentHour()) {
    const hour = String(row.hour);
    const isCurrent = hour === current;
    return { ...withRef({ ...row, isCurrent, lifecycleState: isCurrent ? "active" : "historical", persistedTransactionCount }, "buckets", hour),
      rawUrl: rawLink("bucket-doc", `hour-${hour}`) };
  }

  function buckets({ cursor, limit }: Page) {
    const db = eventDb();
    if (!db) return { items: [], nextCursor: null, hasMore: false };
    const rows = readTransaction(db, () => hourlyRows(db, limit + 1, undefined, cursor && isoTime(cursor[0]).replace(".000Z", "Z")));
    const storage = piDb();
    const current = currentHour();
    const readPage = () => pageResult(rows, limit, (row) => {
      const document = findLedger(storage, String(row.hour));
      return bucketItem(row, document ? Number(ledgerStats(storage!, document.id)?.entryCount ?? 0) : 0, current);
    }, (row) => [Date.parse(String(row.hour))]);
    return storage ? readTransaction(storage, readPage) : readPage();
  }

  function bucketScope(storage: DatabaseSync) {
    const tasks = hasTable(storage, "tasks");
    const owners = (conversationId: string) => `EXISTS (WITH RECURSIVE owners(id) AS (
      SELECT ${conversationId} UNION
      SELECT c.owner_conversation_id FROM owners o JOIN conversations c ON c.id = o.id WHERE c.owner_conversation_id IS NOT NULL
      ${tasks ? "UNION SELECT t.conversation_id FROM owners o JOIN conversations c ON c.id = o.id JOIN tasks t ON t.id = c.owner_task_id" : ""}
    ) SELECT 1 FROM owners WHERE id = ?)`;
    const documentOwner = tasks ? `CASE doc.scope_kind WHEN 'task' THEN (SELECT conversation_id FROM tasks WHERE id = doc.owner_id)
      ELSE doc.owner_id END` : "doc.owner_id";
    const documents = `(doc.scope_kind IN ('conversation'${tasks ? ", 'task'" : ""}) AND ${owners(documentOwner)})
      OR (doc.scope_kind = 'session' AND doc.key_value IN (?, ?))`;
    return { owners, documents };
  }

  function bucketOverview(hour: string) {
    const db = eventDb();
    if (!db) return;
    const row = readTransaction(db, () => hourlyRows(db, 1, hour)[0]);
    if (!row) return;
    const storage = piDb();
    const contextStats = { entryCount: 0, documentCount: 0, documentRevisionCount: 0, persistedTransactionCount: 0 };
    if (!storage || !hasTable(storage, "documents")) return { bucket: bucketItem(row, 0), persistedLedger: null, startupDocuments: [], contextStats };
    return readTransaction(storage, () => {
      const document = findLedger(storage, hour);
      const stats = document && ledgerStats(storage, document.id);
      const entryCount = Number(stats?.entryCount ?? 0);
      const ledger = documentBody("rev.content");
      const entries = stats ? storage.prepare(`SELECT ${boundedText(jsonPath("item.value", "$.transactionId"), 1024)} AS transactionId,
        ${boundedText(jsonPath("item.value", "$.phase"))} AS phase, ${boundedText(jsonPath("item.value", "$.status"))} AS status,
        ${boundedText(jsonPath("item.value", "$.waiting_reason"))} AS waitingReason,
        ${boundedText(jsonPath("item.value", "$.summary"))} AS summary, ${jsonPath("item.value", "$.updated_at")} AS updatedAt,
        ${jsonPath("item.value", "$.version")} AS version FROM document_revisions rev, json_each(CASE WHEN json_valid(${ledger}) THEN ${ledger} END, '$.entries') item
        WHERE rev.document_id = ? AND rev.seq = ? AND item.type = 'object' LIMIT 100`).all(document!.id, stats.seq) : [];
      const txMetadata = entries.length && hasTable(db, "transactions") ? db.prepare(`SELECT repository, object_kind AS objectKind,
        object_number AS objectNumber FROM transactions WHERE transactionId = ?`) : undefined;
      const persistedLedger = stats ? { version: stats.version, entryCount, hasMore: entryCount > entries.length,
        entries: entries.map((entry) => {
          const id = entry.transactionId;
          const { repository = null, objectKind = null, objectNumber = null } = typeof id === "string" ? txMetadata?.get(id) ?? {} : {};
          const fields = { ...entry, repository, objectKind, objectNumber, githubUrl: githubUrl(repository, objectKind, objectNumber),
            summary: humanText(entry.summary), waitingReason: humanText(entry.waitingReason) };
          return typeof id === "string" ? { ...withRef(fields, "transactions", id), rawUrl: rawLink("transaction", id) } : cleanFields(fields);
        }), rawUrl: rawLink("bucket-doc", `doc-${document!.id}`) } : null;
      const scope = bucketScope(storage);
      const params = [row.conversationId, ...bucketKeys(hour)];
      let remainingBytes = maxDetailPageBytes;
      const readBody = storage.prepare("SELECT content FROM document_revisions WHERE document_id = ? AND seq = ?");
      const startupDocuments = storage.prepare(`SELECT doc.id, doc.scope_kind AS scope, ${boundedText("doc.kind")} AS documentKind,
        ${boundedText("doc.key_value")} AS key, ${boundedText(jsonPath("doc.record", "$.updatedAt"))} AS updatedAt,
        rev.seq AS revision, length(CAST(rev.content AS BLOB)) AS contentBytes
        FROM documents doc LEFT JOIN document_revisions rev ON rev.document_id = doc.id AND rev.seq = (
          SELECT max(seq) FROM document_revisions WHERE document_id = doc.id)
        WHERE (${scope.documents}) AND doc.retired_at IS NULL ORDER BY doc.id LIMIT 100`).all(...params).map(({ contentBytes, ...doc }) => {
        const kind = decode(doc.documentKind);
        const summary = kind === ledgerKind ? `Ledger revision ${stats?.version ?? "unknown"} · ${entryCount} transactions` :
          kind === "discord.session-conversation" ? (row.conversationId === null ? "Conversation is unbound" : `Conversation ${row.conversationId}`) : kind;
        let content: unknown = null;
        if (contentBytes !== null) {
          const bytes = Number(contentBytes);
          const limit = Math.min(maxDetailRecordBytes, remainingBytes);
          if (bytes > limit) content = { truncated: true, bytes };
          else {
            const decoded = decode(readBody.get(doc.id, doc.revision)!.content);
            const normalized = typeof decoded === "string" && /^\s*[\[{]/.test(decoded) ? decode(decoded) : decoded;
            content = cleanFields({ content: normalized }).content;
            const size = Buffer.byteLength(JSON.stringify(content));
            if (size > limit) content = { truncated: true, bytes };
            else remainingBytes -= size;
          }
        }
        return { ...cleanFields({ ...unpack(doc, "key"), kind, summary }), content, rawUrl: rawLink("bucket-doc", `doc-${doc.id}`) };
      });
      const entryStats = storage.prepare(`SELECT count(*) AS entryCount FROM entries WHERE ${scope.owners("conversation_id")}`).get(row.conversationId);
      const documentStats = storage.prepare(`SELECT count(*) AS documentCount,
        coalesce(sum((SELECT count(*) FROM document_revisions WHERE document_id = doc.id)), 0) AS documentRevisionCount
        FROM documents doc WHERE ${scope.documents}`).get(...params);
      return { bucket: bucketItem(row, entryCount), persistedLedger, startupDocuments,
        contextStats: { ...contextStats, ...entryStats, ...documentStats, persistedTransactionCount: entryCount } };
    });
  }

  function hourlyLedger(hour: string, { cursor, limit }: Page) {
    const db = eventDb();
    if (!db) return;
    return readTransaction(db, () => {
      const bucket = hourlyRows(db, 1, hour)[0];
      if (!bucket) return;
      if (!bucket.ledgerEntryCount) return { items: [], nextCursor: null, hasMore: false };
      const { source, fields } = ledgerSource(db);
      const stamp = ledgerTime("s.payload");
      const start = Date.parse(hour);
      const params = [start, start + 3_600_000, ...(cursor ?? []), limit + 1];
      const rows = db.prepare(`SELECT ${fields}, ${stamp} AS stamp FROM ${source}
        WHERE s.ready = 1 AND ${stamp} >= ? AND ${stamp} < ? ${cursor ? `AND (${stamp}, s.rowid) < (?, ?)` : ""}
        ORDER BY stamp DESC, s.rowid DESC LIMIT ?`).all(...params);
      return pageResult(rows, limit, ({ stamp, id, bucketHour: _currentHour, ...row }) => {
        const fields = unpack({ ...row, summary: ledgerText(row.summary) }, "objectRef");
        const { kind, number } = object(fields.objectRef);
        return { ...cleanFields(fields), category: "ledger", timestamp: isoTime(Number(stamp)),
          githubUrl: githubUrl(row.repository, kind, number),
          transactionRef: typeof row.transactionId === "string" ? navigationRef("transactions", row.transactionId) : null,
          rawUrl: rawLink("ledger-entry", Number(id)) };
      }, ({ stamp, id }) => [Number(stamp), Number(id)]);
    });
  }

  function bucketTranscript(hour: string, page: Page) {
    const db = eventDb();
    const bucket = db && readTransaction(db, () => hourlyRows(db, 1, hour)[0]);
    if (!bucket) return;
    const storage = piDb();
    const viewBucket = withRef(bucket, "buckets", hour);
    if (bucket.ledgerVersion === null || !storage || !hasTable(storage, "conversations")) return { bucket: viewBucket, conversation: null, items: [], nextCursor: null, hasMore: false };
    return readTransaction(storage, () => {
      const conversation = storage.prepare(`SELECT ${boundedText("record", maxDetailRecordBytes)} AS record FROM conversations WHERE id = ?`).get(bucket.conversationId);
      const scope = bucketScope(storage);
      const { items, nextCursor } = scanRows(storage, [
        { table: "entries", columns: `'entry' AS kind, commit_seq AS seq, CAST(s.id AS TEXT) AS itemId,
          NULL AS document, NULL AS revisionKind, NULL AS documentVersion`, payloads: { content: "s.record" },
          filter: scope.owners("s.conversation_id"), params: [bucket.conversationId] },
        { table: "document_revisions", columns: `'document' AS kind, s.seq, CAST(doc.id AS TEXT) AS itemId, s.rowid AS revisionPosition,
          s.kind AS revisionKind, s.version AS documentVersion, doc.kind AS documentKind`, payloads: { content: "s.content", document: "doc.record" },
        join: "CROSS JOIN documents doc ON doc.id = s.document_id", filter: scope.documents,
        params: [bucket.conversationId, ...bucketKeys(hour)] },
      ], page);
      const transcript = items.map(({ revisionPosition, documentKind, ...row }) => {
        const clean = cleanFields(row);
        const details = transcriptSummary(clean.content, String(row.kind));
        const kind = revisionPosition === undefined ? "bucket-entry" : "bucket-doc";
        const rawUrl = rawLink(kind, revisionPosition === undefined ? String(row.itemId) : `revision-${revisionPosition}`);
        return { ...clean, ...details, kind: row.kind, entryKind: details.kind,
          preview: details.preview ?? preview(humanText(decode(documentKind as SQLOutputValue))), rawUrl };
      });
      return { ...cleanFields({ conversation: conversation ? decode(conversation.record) : null }), items: transcript,
        bucket: viewBucket, nextCursor, hasMore: nextCursor !== null };
    });
  }

  function dialogueTranscript(position: number, page: Page) {
    const db = eventDb();
    if (!db || !hasTable(db, "dialogue_buckets")) return;
    const row = db.prepare(`SELECT ${dialogueColumns} FROM dialogue_buckets WHERE rowid = ?`).get(position);
    if (!row) return;
    const bucket = dialogueBucketRow(row);
    const storage = piDb();
    if (!storage || row.conversationId === null || !hasTable(storage, "entries")) {
      return { bucket, items: [], nextCursor: null, hasMore: false };
    }
    return readTransaction(storage, () => {
      const { items, nextCursor } = scanRows(storage, [{ table: "entries",
        columns: `'entry' AS kind, commit_seq AS seq, CAST(s.id AS TEXT) AS itemId`,
        payloads: { content: "s.record" }, filter: "s.conversation_id = ?", params: [row.conversationId] }], page);
      return { bucket, items: items.map(item => {
        const clean = cleanFields(item);
        const details = transcriptSummary(clean.content, "entry");
        return { ...clean, ...details, kind: "entry", entryKind: details.kind, rawUrl: rawLink("bucket-entry", String(item.itemId)) };
      }), nextCursor, hasMore: nextCursor !== null };
    });
  }

  function agentStatus(db: DatabaseSync, id: string, row: Row) {
    const launch = db.prepare(`SELECT created_at, ${jsonPath("receipt", "$.terminal")} AS terminal, target AS terminalName
      FROM transaction_effects WHERE transactionId = ? AND ${launchSucceeded} ORDER BY created_at DESC, key DESC LIMIT 1`).get(id);
    return { launched: !!row.terminal || !!launch, terminal: row.terminal ?? launch?.terminal ?? null,
      terminalName: row.terminalName ?? launch?.terminalName ?? null, launchReceiptAt: launch?.created_at ?? null };
  }

  function sentMessages(db: DatabaseSync, transactionId: string) {
    const discord = discordEffects("e");
    const effects = db.prepare(`SELECT e.key AS id, e.kind, e.created_at AS timestamp,
      CASE WHEN ${discord.completed} THEN 'completed' ELSE 'pending' END AS status,
      ${discord.channel} AS channelId, ${discord.message} AS messageId, ${discord.thread} AS threadId,
      ${boundedText(telemetry(db, "transaction_effects", "message_summary", "e"))} AS messageSummary,
      e.rowid AS position FROM transaction_effects e ${discord.join}
      WHERE e.transactionId = ? AND ${discord.match} ORDER BY e.created_at DESC, e.rowid DESC LIMIT 101`).all(transactionId)
      .map((row) => ({ ...row, discordUrl: discordUrl(row) }));
    const latestDiscordUrl = effects.find((effect) => effect.discordUrl)?.discordUrl ?? null;
    const callbacks = db.prepare(`SELECT requestId AS id, 'callback' AS kind, created_at AS timestamp, rowid AS position,
      NULL AS channelId, NULL AS messageId, NULL AS threadId, role, ${boundedText(jsonPath("receipt", "$.phase"))} AS phase,
      ${boundedText(jsonPath("receipt", "$.status"))} AS status, ${boundedText(jsonPath("receipt", "$.summary"))} AS messageSummary
      FROM callback_receipts WHERE transactionId = ? ORDER BY created_at DESC, rowid DESC LIMIT 101`).all(transactionId);
    const rows: (Row & { discordUrl: string | null })[] = [...effects, ...callbacks.map((row) => ({ ...row, discordUrl: null }))];
    rows.sort((left, right) => Number(right.timestamp) - Number(left.timestamp) ||
      Number(right.kind === "callback") - Number(left.kind === "callback") || Number(right.position) - Number(left.position));
    return { latestDiscordUrl, sentMessages: rows.slice(0, 100).map(({ position, discordUrl, ...row }) => ({ ...cleanFields(row), discordUrl,
      messageSummary: humanText(row.messageSummary ?? row.phase ?? (row.kind === "callback" && `${row.role} callback` || null)),
      rawUrl: row.kind === "callback" ? rawLink("callback", Number(position)) : rawLink("effect", String(row.id)) })),
      sentMessagesHasMore: rows.length > 100 };
  }

  // presentationReceiptCount counts completed Discord presentations; the latest one may still be pending.
  function presentationEvidence(db: DatabaseSync, transactionId: string) {
    const discord = discordEffects("e");
    const status = `CASE WHEN ${discord.completed} THEN 'completed' ELSE 'pending' END`;
    const latest = db.prepare(`SELECT ${status} AS status FROM transaction_effects e ${discord.join}
      WHERE e.transactionId = ? AND ${discord.match} ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1`).get(transactionId);
    const counts = db.prepare(`SELECT sum(CASE WHEN ${discord.completed} THEN 1 ELSE 0 END) AS completed
      FROM transaction_effects e ${discord.join} WHERE e.transactionId = ? AND ${discord.match}`).get(transactionId);
    const completed = counts?.completed;
    return { presentationReceiptCount: Number.isSafeInteger(completed) ? Number(completed) : 0,
      latestPresentationStatus: typeof latest?.status === "string" ? latest.status : null };
  }

  // Runner exits are durable receipts. Expose the crash accounting and the newest receipts, never the
  // terminal address or diagnostics. runnerAbnormalExitCount covers every recorded exit, before the display cap.
  function runnerEvidence(db: DatabaseSync, transactionId: string) {
    const integer = (value: SQLOutputValue | undefined) => Number.isSafeInteger(value) ? Number(value) : null;
    const abnormal = db.prepare(`SELECT count(*) AS abnormal FROM transaction_effects
      WHERE transactionId = ? AND kind = 'runner-crash' AND (${jsonPath("receipt", "$.exitCode")} IS NOT 0)`).get(transactionId);
    const exits = db.prepare(`SELECT ${jsonPath("receipt", "$.exitCode")} AS exitCode, ${jsonPath("receipt", "$.generation")} AS generation,
      ${jsonPath("receipt", "$.version")} AS version, ${jsonPath("receipt", "$.consecutiveCrashes")} AS consecutiveCrashes,
      created_at AS recordedAt FROM transaction_effects WHERE transactionId = ? AND kind = 'runner-crash'
      ORDER BY created_at DESC, rowid DESC LIMIT 20`).all(transactionId).map((row) => ({ exitCode: integer(row.exitCode),
      generation: integer(row.generation), version: integer(row.version), consecutiveCrashes: integer(row.consecutiveCrashes),
      recordedAt: integer(row.recordedAt) }));
    return { runnerExits: exits, runnerAbnormalExitCount: integer(abnormal?.abnormal) ?? 0 };
  }

  function transactionRow(db: DatabaseSync, id: string) {
    return db.prepare(`SELECT transactionId, requestId, ${boundedText("envelope", maxDetailRecordBytes)} AS envelope,
        repository, repository_id, object_kind, object_number, head_sha, ${boundedText("observed")} AS observed, phase, status,
        version, ${boundedText("checkpoint", maxDetailRecordBytes)} AS checkpoint, role, sessionId, generation, workspace,
        piSession, terminal, terminalName, replayAfter, ${boundedText("waitingReason")} AS waitingReason,
        ${boundedText("summary")} AS summary, nextProbe, updated_at, updated_at AS updatedAt,
        ${triggerEventSql(db, "t")} AS triggerEvent, ${lifecycleFields(db, now())} FROM transactions t WHERE transactionId = ?`).get(id);
  }

  function latestWorkerSummary(worker: Worker) {
    if (!worker.piSession || !worker.workspace) return null;
    for (const { fd, stat } of transcriptFiles(worker, worker.piSession)) {
      const offset = Math.max(0, stat.size - maxLineSize - chunkSize);
      const buffer = Buffer.alloc(stat.size - offset);
      const tail = buffer.subarray(0, buffer.length ? readSync(fd, buffer, 0, buffer.length, offset) : 0);
      let end = tail.lastIndexOf(10);
      while (end > 0) {
        const previous = tail.lastIndexOf(10, end - 1);
        if (previous < 0 && offset > 0) break;
        if (end - previous - 1 <= maxLineSize) {
          const record = object(decode(tail.toString("utf8", previous + 1, end)));
          const role = object(record.message).role;
          if (record.type === "message" && (role === "assistant" || role === "user")) {
            const { preview } = transcriptSummary(redact(record, redactionSecrets?.() ?? viewerSecret), "entry", workerPreview);
            if (preview) return preview;
          }
        }
        end = previous;
      }
    }
    return null;
  }

  function transactionOverviewFields(db: DatabaseSync, id: string, row: Row, { includeTranscriptSummary = true } = {}) {
    const status = agentStatus(db, id, row);
    const { latestDiscordUrl, ...messages } = sentMessages(db, id);
    const presentation = presentationEvidence(db, id);
    const url = githubUrl(row.repository, row.object_kind, row.object_number);
    const terminal = status.terminal;
    const attachCommand = typeof terminal === "string" && terminal.length <= 128 &&
      /^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)?$/.test(terminal) ? actionTarget(`hc attach ${terminal}`) : null;
    const links = { ...cleanFields({ workspace: row.workspace, terminal, terminalName: status.terminalName }),
      githubUrl: url, discordUrl: latestDiscordUrl, attachCommand };
    const summary = includeTranscriptSummary && typeof row.piSession === "string" && typeof row.workspace === "string" ?
      latestWorkerSummary({ transactionId: id, piSession: row.piSession, workspace: row.workspace }) : null;
    const sessions = hasTable(db, "transaction_sessions") ? db.prepare(`SELECT generation, role, sessionId, piSession, terminal, terminalName,
      started_at AS startedAt, closed_at AS closedAt, close_reason AS closeReason FROM transaction_sessions WHERE transactionId = ?
      ORDER BY generation, started_at, launch_key`).all(id) : [];
    return { transaction: withRef({ ...unpack(row, "envelope", "observed", "hcFinishedChildren"), countsSlot: !!row.countsSlot, githubUrl: url, shortId: shortTransactionId(id) }, "transactions", id),
      sessions: sessions.map(cleanFields),
      agentStatus: { ...cleanFields(status), latestDiscordUrl }, links, latestWorkerSummary: summary,
      ...presentation, ...runnerEvidence(db, id), ...messages, rawUrl: rawLink("transaction", id) };
  }

  function transactionOverview(id: string) {
    const db = eventDb();
    if (!db || !hasTable(db, "transactions")) return;
    return readTransaction(db, () => {
      const row = transactionRow(db, id);
      return row && transactionOverviewFields(db, id, row);
    });
  }

  function transactionDetails(id: string, page: Page, evidenceOnly: boolean) {
    const db = eventDb();
    if (!db || !hasTable(db, "transactions")) return;
    return readTransaction(db, () => {
      const row = transactionRow(db, id);
      if (!row) return;
      const source = (kind: string, table: string, content: string, { stamp, filter = "s.transactionId = ?", key = id, join = "", rawId = "NULL" }:
        Partial<Omit<ContextSource, "kind" | "table" | "content">> = {}): ContextSource =>
        ({ kind, table, content, stamp, filter, key, join, rawId });
      const eventStamp = (table: string, path: string) => eventTimelineTime(telemetry(db, table, "created_at", "s"), "s.payload", path, missingContextTime);
      const discord = discordEffects("s");
      // Evidence pages must not carry terminal addresses or runner diagnostics. The context view keeps the full receipt.
      const crashReceipt = evidenceOnly ? `CASE WHEN s.kind = 'runner-crash' THEN json_object(
        'exitCode', ${jsonPath("s.receipt", "$.exitCode")}, 'generation', ${jsonPath("s.receipt", "$.generation")},
        'version', ${jsonPath("s.receipt", "$.version")}, 'consecutiveCrashes', ${jsonPath("s.receipt", "$.consecutiveCrashes")})
        ELSE s.receipt END` : "s.receipt";
      const effectTarget = evidenceOnly ? `CASE WHEN s.kind = 'runner-crash' THEN NULL ELSE s.target END` : "s.target";
      const sources = [
        source("approval", "approvals", `json_object('approvalId', approvalId, 'generation', generation, 'version', version,
          'scope', scope, 'question', question, 'approverGroup', approverGroup, 'fingerprint', fingerprint, 'requestedAt', requestedAt,
          'receipt', ${jsonOrText("receipt")}, 'invalidated', invalidated, 'consumedAt', consumed_at)`, { stamp: "s.requestedAt" }),
        source("approvalAudit", "approval_audit", `json_object('approvalId', s.approvalId, 'evidence', evidence,
          'reply', ${jsonOrText("reply")}, 'outcome', outcome, 'createdAt', created_at)`, { stamp: "s.created_at" }),
        source("callback", "callback_receipts", `json_object('requestId', requestId, 'role', role, 'sessionId', sessionId,
          'generation', generation, 'receipt', ${jsonOrText("receipt")}, 'createdAt', created_at)`, { stamp: "s.created_at", rawId: "s.rowid" }),
        source("delivery", "event_deliveries", `json_object('payload', ${jsonOrText("payload")}, 'receipt', ${jsonOrText("receipt")}, 'stale', stale)`,
          { stamp: eventStamp("event_deliveries", "$.pointer.receivedAt"), rawId: "s.deliveryRequestId" }),
        source("effect", "transaction_effects", `json_object('key', s.key, 'kind', s.kind, 'target', ${effectTarget}, 'receipt', ${crashReceipt},
          'createdAt', s.created_at, 'channelId', ${discord.channel}, 'messageId', ${discord.message}, 'threadId', ${discord.thread},
          'messageSummary', ${telemetry(db, "transaction_effects", "message_summary", "s")})`,
        { stamp: "s.created_at", join: discord.join, rawId: "s.key" }),
        source("eventCallback", "event_callback_receipts", `json_object('requestId', requestId, 'payload', ${jsonOrText("payload")}, 'receipt', ${jsonOrText("receipt")})`),
        source("recovery", "transaction_recovery_audit", `json_object('version', version, 'generation', generation, 'history', ${jsonOrText("history")},
          'evidence', ${jsonOrText("evidence")}, 'createdAt', created_at)`, { stamp: "s.created_at" }),
        source("route", "event_routes", "payload", { stamp: eventStamp("event_routes", "$.pointer.receivedAt"),
          filter: "s.requestId = ?", key: row.requestId, rawId: "s.routeKey" }),
        source("subscription", "event_subscriptions", `json_object('subscriptionId', subscriptionId, 'repository', repository,
          'objectKind', objectKind, 'objectNumber', objectNumber, 'state', state, 'eventActions', ${jsonOrText("eventActions")}, 'role', role,
          'sessionId', sessionId, 'generation', generation, 'activationSequence', activationSequence, 'deactivationSequence', deactivationSequence)`),
      ];
      const evidenceKinds = ["approval", "approvalAudit", "callback", "effect"];
      const { items, nextCursor } = contextPage(db, evidenceOnly ? sources.filter(({ kind }) => evidenceKinds.includes(kind)) : sources, page);
      const contextItems = items.map(({ rawId, ...item }) => {
        const clean = { ...cleanFields(item), ...(item.kind === "effect" ? { discordUrl: discordUrl(object(item.content)) } : {}) };
        return typeof rawId === "number" || typeof rawId === "string" ? { ...clean, rawUrl: rawLink(item.kind as RawKind, rawId) } : clean;
      });
      return { ...transactionOverviewFields(db, id, row, { includeTranscriptSummary: !evidenceOnly }),
        items: contextItems, nextCursor, hasMore: nextCursor !== null };
    });
  }

  function transactionContext(id: string, page: Page) {
    return transactionDetails(id, page, false);
  }

  function transactionEvidence(id: string, page: Page) {
    return transactionDetails(id, page, true);
  }

  function findWorker(id: string) {
    const db = eventDb();
    return db && hasTable(db, "transactions") ? db.prepare("SELECT transactionId, workspace, piSession FROM transactions WHERE transactionId = ?")
      .get(id) as Worker | undefined : undefined;
  }

  function transactionTranscript(id: string, page: Page, sessionId?: string) {
    const worker = findWorker(id);
    if (!worker) return;
    const wanted = sessionId ?? worker.piSession;
    const sessions = [];
    let result: PageResult<DetailRow> | undefined;
    for (const { fd, stat, header } of transcriptFiles(worker)) {
      sessions.push(withRef(header, "worker-sessions", header.id, id));
      if (header.id === wanted && !result) {
        const read = jsonLines(fd, stat, page);
        result = { nextCursor: read.nextCursor, items: read.items.map(({ content, offset }) => {
          const clean = redact(content, redactionSecrets?.() ?? viewerSecret);
          return { ...object(clean), ...transcriptSummary(clean),
            rawUrl: offset === undefined ? null : rawLink("worker-entry", JSON.stringify([id, wanted, stat.dev, stat.ino, offset])) };
        }) };
      }
    }
    if (!result && page.cursor) throw new InvalidPageCursor();
    if (sessionId !== undefined && !result) return;
    return { ...cleanFields({ transactionId: id, sessionId: wanted }), items: result?.items ?? [], sessions,
      nextCursor: result?.nextCursor ?? null, hasMore: result?.nextCursor != null };
  }

  function boundedRecord(db: DatabaseSync | undefined, table: string, predicate: string, value: SQLOutputValue, json: string[]) {
    if (!db || !hasTable(db, table)) return;
    // Table and predicate are internal constants. Column names come from SQLite metadata and are quoted as identifiers.
    const columns = db.prepare("SELECT name FROM pragma_table_info(?)").all(table);
    const bytes = columns.map(({ name }) => `coalesce(length(CAST("${String(name).replaceAll('"', '""')}" AS BLOB)), 0)`).join(" + ");
    const size = db.prepare(`SELECT ${bytes} AS bytes FROM ${table} WHERE ${predicate} LIMIT 1`).get(value);
    if (!size) return;
    if (Number(size.bytes) > maxDetailRecordBytes) return { truncated: true, bytes: size.bytes };
    const row = db.prepare(`SELECT * FROM ${table} WHERE ${predicate} LIMIT 1`).get(value);
    return row && unpack(row, ...json.filter((column) => Object.hasOwn(row, column)));
  }

  function rawBucketDocument(key: string): unknown {
    const storage = piDb();
    if (key.startsWith("hour-")) {
      const hour = key.slice(5);
      const db = eventDb();
      const bucket = db && hourlyRows(db, 1, hour)[0];
      if (!bucket) return;
      const document = findLedger(storage, hour);
      return document ? rawBucketDocument(`doc-${document.id}`) : bucket;
    }
    if (!storage) return;
    if (key.startsWith("revision-")) return boundedRecord(storage, "document_revisions", "rowid = ?", Number(key.slice(9)), ["content"]);
    const id = Number(key.slice(4));
    return readTransaction(storage, () => {
      const document = boundedRecord(storage, "documents", "id = ?", id, ["record", "key_value", "kind"]);
      if (!document) return;
      const revision = boundedRecord(storage, "document_revisions", `rowid = (SELECT rowid FROM document_revisions
        WHERE document_id = ? ORDER BY seq DESC LIMIT 1)`, id, ["content"]);
      return { document, revision: revision ?? null };
    });
  }

  function rawWorkerEntry(key: string) {
    // The encrypted reference is minted only for a complete line in a validated worker file.
    const [id, sessionId, dev, ino, offset] = JSON.parse(key) as [string, string, number, number, number];
    const worker = findWorker(id);
    if (!worker) return;
    for (const { fd, stat, header } of transcriptFiles(worker)) {
      if (header.id !== sessionId || stat.dev !== dev || stat.ino !== ino || offset >= stat.size) continue;
      const data = Buffer.alloc(Math.min(stat.size - offset, maxLineSize + 1));
      const line = data.subarray(0, readSync(fd, data, 0, data.length, offset));
      const newline = line.indexOf(10);
      if (newline < 0) return;
      try { return { record: JSON.parse(line.subarray(0, newline).toString("utf8")) }; } catch { return; }
    }
  }

  function raw(kind: RawKind, lookup: string, id: string) {
    if (!validRawId(kind, id, lookup.startsWith("~1."))) return { invalid: true } as const;
    const events = eventDb();
    const storage = kind === "bucket-entry" ? piDb() : undefined;
    const read = () => {
      switch (kind) {
        case "inbox": return boundedRecord(events, "event_inbox", "position = ?", Number(id), ["pointer", "event", "state"]);
        case "delivery": return boundedRecord(events, "event_deliveries", "deliveryRequestId = ?", id, ["payload", "receipt"]);
        case "route": return boundedRecord(events, "event_routes", "routeKey = ?", id, ["payload"]);
        case "transaction": return boundedRecord(events, "transactions", "transactionId = ?", id, ["envelope", "observed", "checkpoint"]);
        case "effect": return boundedRecord(events, "transaction_effects", "key = ?", id, ["receipt"]);
        case "callback": return boundedRecord(events, "callback_receipts", "rowid = ?", Number(id), ["receipt"]);
        case "bucket-entry": return boundedRecord(storage, "entries", "id = ?", Number(id), ["record"]);
        case "ledger-entry": {
          const row = boundedRecord(events, "bucket_entry_outbox", "rowid = ? AND ready = 1", Number(id), ["payload"]);
          const payload = object(row?.payload);
          return row && (typeof payload.text === "string" ? { ...row, payload: { ...payload, text: ledgerText(payload.text) } } : row);
        }
        case "bucket-doc": return rawBucketDocument(id);
        case "worker-entry": return rawWorkerEntry(id);
      }
    };
    const db = storage ?? events;
    const row = db ? readTransaction(db, read) : read();
    if (row === undefined) return;
    const redacted = redact(row, redactionSecrets?.() ?? viewerSecret);
    const bytes = Buffer.byteLength(JSON.stringify(redacted));
    return { data: bytes > maxDetailRecordBytes ? { truncated: true, bytes } : redacted } as const;
  }

  // ---- committed v2 projection -------------------------------------------------
  // Works, waits, effects and terminal states come from committed `work_index`, `effects`,
  // and Pi Durable task/transcript rows. Nothing here reads the Active Ledger runtime or a
  // derived index, so a deleted projection index or view cannot change what is shown.

  function redactPaths(value: unknown): unknown {
    if (typeof value === "string") return redactLocalPaths(value, true);
    if (Array.isArray(value)) return value.map(redactPaths);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, redactPaths(child)]));
    }
    return value;
  }

  /** Committed v2 text hides known secrets and local absolute paths, and stays plain text. */
  function v2Text(value: unknown, max?: number) {
    return preview(redact(redactPaths(value), redactionSecrets?.() ?? viewerSecret), max);
  }

  function v2Projection(workId?: string) {
    const db = eventDb();
    return db ? projectV2Facts({ events: db, pi: piDb(), workId }) : undefined;
  }

  function v2TaskView(task: { taskId: string; kind: string; status: string; background: boolean; abortRequested: boolean;
    owner: string | null; startedAt: number | null; endedAt: number | null; waitingOn: string[];
    sleepingUntil: number | null; inputSummary: string | null }) {
    return cleanFields({ taskId: task.taskId, kind: task.kind, status: task.status, background: task.background,
      abortRequested: task.abortRequested, owner: task.owner,
      startedAt: task.startedAt === null ? null : isoTime(task.startedAt),
      endedAt: task.endedAt === null ? null : isoTime(task.endedAt),
      waitingOn: task.waitingOn, sleepingUntil: task.sleepingUntil === null ? null : isoTime(task.sleepingUntil),
      input: v2Text(task.inputSummary) });
  }

  function v2GateView(gate: { workId: string; gateId: string | null; taskId: string; entry: string | null;
    payloadHash: string | null; expectedSha: string | null; taskKind: string; waitingOn: string[]; since: number | null }) {
    return cleanFields({ gateId: gate.gateId, taskId: gate.taskId, entry: gate.entry, taskKind: gate.taskKind,
      payloadHash: gate.payloadHash, expectedSha: gate.expectedSha, waitingOn: gate.waitingOn,
      since: gate.since === null ? null : isoTime(gate.since), workRef: navigationRef("works", gate.workId) });
  }

  function v2EffectView(effect: { effectId: string; workId: string; intent: string; canonicalPayloadSummary: string;
    approvalRef: string | null; remoteReceipt: string | null; settlement: string }) {
    return cleanFields({ effectId: effect.effectId, workId: effect.workId, settlement: effect.settlement,
      intent: v2Text(effect.intent), payloadSummary: v2Text(effect.canonicalPayloadSummary),
      approvalRef: v2Text(effect.approvalRef), remoteReceipt: v2Text(effect.remoteReceipt),
      workRef: navigationRef("works", effect.workId) });
  }

  function v2WorkView(work: { workId: string; repository: string; target: string | null; lifecycle: string;
    disposition: string | null; anchorTaskId: string; childConversationId: string; discordScopeId: string;
    effectCounts: { open: number; unknown: number; receipt: number };
    childConversationEntries: { count: number; lastEntryId: number | null };
    liveSubmissions: number; gates: unknown[]; effects: unknown[]; tasks: unknown[] }) {
    return withRef({ workId: work.workId, repository: work.repository, target: work.target, lifecycle: work.lifecycle,
      disposition: work.disposition, anchorTaskId: work.anchorTaskId, childConversationId: work.childConversationId,
      discordScopeId: work.discordScopeId, effectCounts: work.effectCounts, gateCount: work.gates.length,
      effectCount: work.effects.length, taskCount: work.tasks.length,
      childEntries: work.childConversationEntries.count, lastEntryId: work.childConversationEntries.lastEntryId,
      liveSubmissions: work.liveSubmissions }, "works", work.workId);
  }

  function v2Page<T>(values: T[], page: Page, item: (value: T) => unknown) {
    const start = page.cursor?.[0] ?? 0;
    const slice = values.slice(start, start + page.limit);
    const next = start + slice.length < values.length ? [start + slice.length] : null;
    return { items: slice.map(item), nextCursor: next, hasMore: next !== null, total: values.length };
  }

  function works(filter: WorkFilter, page: Page) {
    const projection = v2Projection();
    if (!projection) return { items: [], nextCursor: null, hasMore: false, total: 0, cursor: cursorState(undefined) };
    const selected = filter === "all" ? projection.works : projection.works.filter((work) => work.lifecycle === filter);
    return { ...v2Page(selected, page, (work) => ({ ...v2WorkView(work),
      gates: work.gates.map(v2GateView) })), counts: projection.counts, cursor: cursorState(eventDb()) };
  }

  function effects(filter: EffectFilter, page: Page) {
    const projection = v2Projection();
    if (!projection) return { items: [], nextCursor: null, hasMore: false, total: 0, cursor: cursorState(undefined) };
    const selected = (filter === "all" ? projection.effects : projection.effects.filter((effect) => effect.settlement === filter))
      .slice().reverse();
    return { ...v2Page(selected, page, v2EffectView), counts: projection.counts.effects, cursor: cursorState(eventDb()) };
  }

  function workOverview(id: string) {
    const projection = v2Projection(id);
    const work = projection?.works[0];
    if (!work) return;
    return { work: v2WorkView(work), tasks: work.tasks.map(v2TaskView), gates: work.gates.map(v2GateView),
      effects: work.effects.map(v2EffectView), counts: projection!.counts };
  }

  function workTranscript(id: string, page: Page) {
    const projection = v2Projection(id);
    const work = projection?.works[0];
    const storage = piDb();
    if (!work) return;
    const rows = committedConversationEntries(storage, work.childConversationId,
      { before: page.cursor?.[0], limit: page.limit + 1 });
    const more = rows.length > page.limit;
    const pageRows = rows.slice(0, page.limit);
    const items = pageRows.map((row) => {
      const clean = redact(redactPaths(decode(row.record)), redactionSecrets?.() ?? viewerSecret);
      return { entryId: row.entryId, commitSeq: row.commitSeq, ...object(clean), ...transcriptSummary(clean) };
    });
    return { work: v2WorkView(work), items, nextCursor: more ? [pageRows[pageRows.length - 1].entryId] : null,
      hasMore: more };
  }

  function close() {
    if (closed) return;
    closed = true;
    try { events?.close(); } finally { pi?.close(); }
  }

  return { revisions, snapshot, timeline, inbox, transactions, buckets, bucketOverview, hourlyLedger, bucketTranscript, dialogueBuckets, dialogueTranscript,
    transactionOverview, transactionContext, transactionEvidence, transactionTranscript, works, workOverview, workTranscript, effects, raw, resolveRef, close };
}

export type WebReader = ReturnType<typeof openWebReader>;
