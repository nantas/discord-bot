import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import type { BigIntStats, Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";
import { approvalViewIdSql, committedConversationEntries, eventTimelineSources, eventTimelineTime, missingContextTime, missingTimelineTime, projectV2Facts, v2WorkLifecycles } from "../durable_store.ts";
import { redactLocalPaths } from "../path_redaction.ts";
import { stableKey } from "../event_router.ts";
import { redactSecretText } from "../text_redact.ts";
import { redact } from "./redact.ts";

type Row = Record<string, SQLOutputValue>;
type Page = { cursor?: readonly number[]; limit: number };
type PageResult<T> = { items: T[]; nextCursor: number[] | null };
type DetailRow = Record<string, unknown>;
type RowSource = {
  table: string; columns: string; payloads: Record<string, string>; join?: string; filter: string; params: SQLOutputValue[];
};
export const inboxFilters = ["all", "processed", "pending", "attention"] as const;
export const transactionFilters = ["all", "active", "running", "queued", "waiting", "waiting-approval", "waiting-external", "waiting-human", "completed", "cancelled"] as const;
export const timelineTypes = ["inbox", "transaction", "message"] as const;
export const workFilters = ["all", ...v2WorkLifecycles] as const;
export const effectSettlements = ["all", "open", "unknown", "receipt"] as const;
export const rawKinds = ["inbox", "transaction", "effect", "worker-entry", "work", "gate"] as const;
type InboxFilter = typeof inboxFilters[number];
type WorkFilter = typeof workFilters[number];
type EffectFilter = typeof effectSettlements[number];
type TransactionFilter = typeof transactionFilters[number];
type TimelineType = typeof timelineTypes[number];
export type RawKind = typeof rawKinds[number];
type RefFamily = "transactions" | "works" | "worker-sessions" | "raw";
type Worker = { transactionId: string; workspace: string; piSession: string };
type Source = "events" | "pi" | "transcripts" | "slots";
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
const launchSucceeded = `kind = 'runner-launch' AND CASE WHEN json_valid(receipt)
  THEN json_extract(receipt, '$.started') IS NOT 0 ELSE receipt IS NOT NULL END`;
const emptyInboxCounts = { total: 0, subscribed: 0, unsubscribed: 0, pending: 0, delivered: 0, attention: 0 };
const emptyTransactionCounts = { total: 0, running: 0, queued: 0, waitingApproval: 0, waitingHuman: 0, waitingExternal: 0, completed: 0, cancelled: 0 };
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
function validRawId(kind: RawKind, value: string, fromRef: boolean) {
  if (kind === "worker-entry") return fromRef;
  if (kind === "inbox") return numberKey(value) !== undefined;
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
  const status = `${alias}.status`;
  const outcome = `coalesce(${outcomeColumn}, CASE WHEN ${status} IN ('duplicate', 'untrusted', 'stale') THEN ${status}
    WHEN ${status} IN ('object_gone', 'object_not_found') THEN 'stale'
    WHEN ${status} = 'processed' THEN 'unsubscribed' END)`;
  // Event deliveries to worker subscriptions and matrix routes are retired; nothing is pending delivery.
  return { eventKey, outcome, delivered: "0", attention: `(${outcome} IN ('untrusted', 'stale'))` };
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
    return { events: String(eventVersion), pi: `${piVersion}:${commitSeq}`, transcripts, slots };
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
    const at = now();
    const empty = { transactions: [], cursor: cursorState(undefined),
      inboxCounts: emptyInboxCounts, transactionCounts: emptyTransactionCounts, slots: emptySlots, v2: emptyV2 };
    if (!db) return cleanFields(empty);
    return readTransaction(db, () => {
      const durable = hasTable(db, "transactions");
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
      const transactions = durable ? visibleTransactionRows(db, `transactionId, repository, object_kind AS objectKind, object_number AS objectNumber,
        head_sha AS headSha, phase, status, version, role, generation, terminal, terminalName,
        ${boundedText("waitingReason")} AS waitingReason, ${boundedText("summary")} AS summary, updated_at AS updatedAt, ${lifecycleFields(db, at)},
        (SELECT count(*) FROM approvals WHERE approvals.transactionId = t.transactionId) AS approvalCount,
        (SELECT count(*) FROM transaction_recovery_audit WHERE transaction_recovery_audit.transactionId = t.transactionId) AS recoveryCount`) : [];
      const leases = durable ? liveLeases(db, at, true) : [];
      return { ...cleanFields({ ...empty, cursor: cursorState(db), inboxCounts, transactionCounts }),
        slots: { ...emptySlots, used: leases.length, consultUsed: leases.filter(row => row.action === "CONSULT").length,
          stalledCount: leases.filter(row => row.stalledSince != null).length, holders: leases.map(({ action: _action, ...row }) =>
            withRef(row, "transactions", String(row.transactionId))) },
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
      const predicates = { all: "1", processed: "i.status = 'processed'", pending: "i.status = 'pending'", attention: match.attention };
      const rows = db.prepare(`SELECT i.position, i.sequence, i.deliveryId, i.status, ${match.outcome} AS matchOutcome,
        ${match.eventKey} AS eventKey, ${sourceTime(db, "event_inbox", "i", "i.pointer")} AS timestampMs,
        ${telemetry(db, "event_inbox", "updated_at", "i")} AS updatedAt,
        ${pointerRepo("i.pointer")} AS repository, ${pointerObject("i.pointer")} AS objectRef,
        ${boundedText(jsonPath("i.pointer", "$.event"))} AS event, ${boundedText(jsonPath("i.pointer", "$.action"))} AS action
        FROM event_inbox i WHERE ${cursor ? "i.position < ? AND" : ""} ${predicates[filter]}
        ORDER BY i.position DESC LIMIT ?`).all(...(cursor ?? []), limit + 1);
      return { ...pageResult(rows, limit, ({ timestampMs, ...row }) => {
        const pointer = unpack(row, "objectRef");
        const { kind, number } = object(pointer.objectRef);
        return { ...cleanFields(pointer), githubUrl: githubUrl(row.repository, kind, number),
          timestamp: timestampMs === null ? null : isoTime(Number(timestampMs)),
          rawUrl: rawLink("inbox", Number(row.position)) };
      }, (row) => [Number(row.position)]), cursor: cursorState(db) };
    });
  }

  function triggerEventSql(db: DatabaseSync, alias: string) {
    const envelope = `${alias}.envelope`;
    const name = jsonPath(envelope, "$.event.name");
    const action = jsonPath(envelope, "$.event.action");
    return `nullif(${name}, '') || '.' || nullif(${action}, '')`;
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
      (SELECT count(*) FROM transaction_effects e ${effects.join} WHERE e.transactionId = t.transactionId AND ${effects.match}) AS messageCount`,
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
      function readEvents(category: "inbox", rank: number, fields: string) {
        const { table, pointer, path } = eventTimelineSources[category];
        const time = eventTimelineTime(telemetry(db!, table, "created_at", "s"), `s.${pointer}`, path);
        read(category, rank, category, table, time, fields, "1", undefined, true);
      }
      if (types.includes("inbox") && hasTable(db, "event_inbox")) {
        const match = inboxMatch(db, "s");
        readEvents("inbox", 1, `s.position AS id, s.status,
          ${boundedText(jsonPath("s.pointer", "$.event"))} AS title, ${match.outcome} AS summary, ${pointerRepo("s.pointer")} AS repository,
          ${pointerObject("s.pointer")} AS objectRef, NULL AS transactionId`);
      }
      read("transaction", 3, "transaction", "transactions", "s.updated_at", `s.transactionId AS id, s.status, s.phase AS title,
        ${boundedText("s.summary")} AS summary, s.repository, json_object('kind', s.object_kind, 'number', s.object_number) AS objectRef,
        s.transactionId`, "1", undefined, true);
      if (types.includes("message") && hasTable(db, "transactions") && hasTable(db, "transaction_effects")) {
        const effects = discordEffects("s");
        read("message", 4, "effect", "transaction_effects", "s.created_at", `s.key AS id,
          CASE WHEN ${effects.completed} THEN 'completed' ELSE 'pending' END AS status,
          s.kind AS title, ${boundedText(telemetry(db, "transaction_effects", "message_summary", "s"))} AS summary,
          t.repository, CASE WHEN t.transactionId IS NOT NULL THEN json_object('kind', t.object_kind, 'number', t.object_number) END AS objectRef,
          s.transactionId`, effects.match,
        `transaction_effects s LEFT JOIN transactions t ON t.transactionId = s.transactionId ${effects.join}`);
      }
      rows.sort((a, b) => b.stamp - a.stamp || b.rank - a.rank || b.pageKey - a.pageKey);
      return pageResult(rows, limit, ({ stamp, pageKey, rank, rawKind, ...row }) => {
        const id = String(row.id);
        const status = row.status;
        const title = humanText(row.title) ?? (row.category === "inbox" ? "Webhook event" : row.category);
        const summary = humanText(row.summary);
        const fields = unpack({ ...row, id: `${row.category}:${rank}:${pageKey}`, title, status, summary }, "objectRef");
        const { kind, number } = object(fields.objectRef);
        return { ...cleanFields(fields), githubUrl: githubUrl(row.repository, kind, number),
          timestamp: stamp === missingTimelineTime ? null : isoTime(stamp),
          transactionRef: typeof row.transactionId === "string" ? navigationRef("transactions", row.transactionId) : null,
          rawUrl: rawLink(rawKind, id) };
      }, (row) => [row.stamp, row.rank, row.pageKey]);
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
    const rows: (Row & { discordUrl: string | null })[] = effects;
    rows.sort((left, right) => Number(right.timestamp) - Number(left.timestamp) || Number(right.position) - Number(left.position));
    return { latestDiscordUrl, sentMessages: rows.slice(0, 100).map(({ position: _position, ...row }) => ({ ...cleanFields(row),
      discordUrl: row.discordUrl, messageSummary: humanText(row.messageSummary ?? row.phase ?? null), rawUrl: rawLink("effect", String(row.id)) })),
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
        source("effect", "transaction_effects", `json_object('key', s.key, 'kind', s.kind, 'target', ${effectTarget}, 'receipt', ${crashReceipt},
          'createdAt', s.created_at, 'channelId', ${discord.channel}, 'messageId', ${discord.message}, 'threadId', ${discord.thread},
          'messageSummary', ${telemetry(db, "transaction_effects", "message_summary", "s")})`,
        { stamp: "s.created_at", join: discord.join, rawId: "s.key" }),
        source("recovery", "transaction_recovery_audit", `json_object('version', version, 'generation', generation, 'history', ${jsonOrText("history")},
          'evidence', ${jsonOrText("evidence")}, 'createdAt', created_at)`, { stamp: "s.created_at" }),
      ];
      const evidenceKinds = ["approval", "approvalAudit", "effect"];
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
    const read = () => {
      switch (kind) {
        case "inbox": return boundedRecord(events, "event_inbox", "position = ?", Number(id), ["pointer", "event", "state"]);
        case "transaction": return boundedRecord(events, "transactions", "transactionId = ?", id, ["envelope", "observed", "checkpoint"]);
        case "effect": return boundedRecord(events, "transaction_effects", "key = ?", id, ["receipt"]);
        case "work": return boundedRecord(events, "work_index", "work_id = ?", id, []);
        case "gate": return boundedRecord(events, "v2_pending_gates", "gate_id = ?", id, ["entry"]);
        case "worker-entry": return rawWorkerEntry(id);
      }
    };
    const db = events;
    const row = db ? readTransaction(db, read) : read();
    if (row === undefined) return;
    const redacted = redact(row, redactionSecrets?.() ?? viewerSecret);
    const bytes = Buffer.byteLength(JSON.stringify(redacted));
    return { data: bytes > maxDetailRecordBytes ? { truncated: true, bytes } : redacted } as const;
  }

  // ---- committed v2 projection -------------------------------------------------
  // Works, waits, effects and terminal states come from committed `work_index`, `effects`,
  // and Pi Durable task/transcript rows. Nothing here reads a retired runtime table or a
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

  return { revisions, snapshot, timeline, inbox, transactions,
    transactionOverview, transactionContext, transactionEvidence, transactionTranscript, works, workOverview, workTranscript, effects, raw, resolveRef, close };
}

export type WebReader = ReturnType<typeof openWebReader>;
