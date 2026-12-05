import { DatabaseSync } from "node:sqlite";
import { ledgerField, ledgerTime, redactBucketText, sanitizeBucketEntry, utcHour,
  type BucketAttribution, type BucketCategory, type BucketEntry, type BucketSecrets } from "./bucket_entries.ts";

export type LedgerSearchQuery = {
  fromUtc?: string;
  toUtc?: string;
  hour?: string;
  repository?: string;
  objectKind?: "issue" | "pull_request";
  objectNumber?: number;
  transactionId?: string;
  category?: BucketCategory;
  query?: string;
  limit?: number;
  maxBytes?: number;
  maxChars?: number;
};
export type LedgerSearchItem = BucketEntry & Required<BucketAttribution>;
export type LedgerSearchResult = { items: LedgerSearchItem[]; truncated: boolean };
export type LedgerSearchScope = { allowedRepos: readonly string[]; secrets: BucketSecrets };

const maxItems = 100;
const maxResultBytes = 64 * 1024;
const maxQueryChars = 1024;
const ledgerCategories = new Set<string>(["route", "dispatch", "phase", "blocker", "recovery", "approval", "discord"]);
const invalidQuery = () => new RangeError("invalid_ledger_search_query");

function time(value: string) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) throw invalidQuery();
  const millis = Date.parse(value);
  const canonical = value.includes(".") ? value.replace(/\.(\d+)Z$/, (_, rest: string) => `.${rest.padEnd(3, "0")}Z`) : value.replace(/Z$/, ".000Z");
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== canonical) throw invalidQuery();
  return millis;
}

function boundedInteger(value: number, maximum: number) {
  if (!Number.isSafeInteger(value) || value < 1) throw invalidQuery();
  return Math.min(value, maximum);
}

// Each quoted Unicode word is a literal FTS5 phrase. No user-supplied operators reach MATCH.
function keywordQuery(value: string) {
  if (typeof value !== "string" || value.length > maxQueryChars) throw invalidQuery();
  const terms = value.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  return terms.map((term) => `"${term}"`).join(" AND ");
}

/** Query [fromUtc, toUtc), newest first. Items are JSON data containing untrusted text. */
export function searchLedgerHistory(eventsPath: string, scope: LedgerSearchScope, filters: LedgerSearchQuery = {}): LedgerSearchResult {
  const { hour, fromUtc, toUtc, repository, objectKind, objectNumber, transactionId, category, query } = filters;
  const allowed = scope.allowedRepos.filter((name) => typeof name === "string" && name.length > 0 && (repository === undefined || name === repository));
  const limit = boundedInteger(filters.limit ?? 25, maxItems);
  const maxBytes = boundedInteger(filters.maxBytes ?? maxResultBytes, maxResultBytes);
  const maxChars = boundedInteger(filters.maxChars ?? maxResultBytes, maxResultBytes);
  if ((objectKind === undefined) !== (objectNumber === undefined) ||
    (objectKind !== undefined && objectKind !== "issue" && objectKind !== "pull_request") ||
    (objectNumber !== undefined && (!Number.isSafeInteger(objectNumber) || objectNumber < 1)) ||
    (category !== undefined && !ledgerCategories.has(category))) throw invalidQuery();
  let from = fromUtc === undefined ? undefined : time(fromUtc);
  let to = toUtc === undefined ? undefined : time(toUtc);
  if (hour !== undefined) {
    if (from !== undefined || to !== undefined || utcHour(time(hour)) !== hour) throw invalidQuery();
    from = time(hour);
    to = from + 3_600_000;
  }
  if (from !== undefined && to !== undefined && from >= to) throw invalidQuery();
  const match = query === undefined ? undefined : keywordQuery(query);
  if (!allowed.length || match === "") return { items: [], truncated: false };

  using db = new DatabaseSync(eventsPath, { readOnly: true });
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name));
  if (!tables.has("bucket_entry_outbox") || (match && !tables.has("bucket_entry_fts"))) return { items: [], truncated: false };
  const columns = new Set(db.prepare("PRAGMA table_info(bucket_entry_outbox)").all().map(({ name }) => name));
  const txId = ledgerField("s.payload", "transactionId");
  const timestamp = ledgerTime("s.payload");
  const sources = ["bucket_entry_outbox s"];
  const hasTx = tables.has("transactions");
  if (hasTx) sources.push(`LEFT JOIN transactions t ON t.transactionId = ${txId}`);
  if (match) sources.push("JOIN bucket_entry_fts ON bucket_entry_fts.rowid = s.rowid");
  const scoped = (name: string) => {
    const stored = columns.has(name) ? `s.${name}` : "NULL";
    return hasTx ? `coalesce(${stored}, t.${name})` : stored;
  };
  const repo = scoped("repository");
  const kind = scoped("object_kind");
  const number = scoped("object_number");
  const channel = columns.has("channel_id") ? "s.channel_id" : "NULL";
  const entryCategory = ledgerField("s.payload", "category");
  const where = ["s.ready = 1", `${timestamp} IS NOT NULL`, `${repo} IN (SELECT value FROM json_each(?))`,
    `${entryCategory} IN ('route','dispatch','phase','blocker','recovery','approval','discord')`,
    `typeof(${ledgerField("s.payload", "text")}) = 'text'`];
  // Available transaction coordinates must agree with any surviving structured attribution.
  if (hasTx) {
    for (const name of ["repository", "object_kind", "object_number"]) {
      if (columns.has(name)) where.push(`(s.${name} IS NULL OR t.${name} IS NULL OR s.${name} = t.${name})`);
    }
  }
  const params: (number | string)[] = [JSON.stringify(allowed)];
  for (const [clause, value] of [[`${timestamp} >= ?`, from], [`${timestamp} < ?`, to], [`${kind} = ?`, objectKind],
    [`${number} = ?`, objectNumber], [`${txId} = ?`, transactionId], [`${entryCategory} = ?`, category],
    ["bucket_entry_fts MATCH ?", match]] as const) {
    if (value === undefined) continue;
    where.push(clause);
    params.push(value);
  }
  const rows = db.prepare(`SELECT s.payload, ${repo} AS repository, ${kind} AS objectKind,
    ${number} AS objectNumber, ${channel} AS channelId FROM ${sources.join(" ")}
    WHERE ${where.join(" AND ")} ORDER BY ${timestamp} DESC, s.rowid DESC LIMIT ?`).iterate(...params, limit + 1);
  const secrets = scope.secrets();
  const clean = (value: unknown) => typeof value === "string" ? redactBucketText(value, secrets) : null;
  const items: LedgerSearchItem[] = [];
  let bytes = 2; // Array delimiters.
  let chars = 2;
  const count = (value: string) => [...value].length;
  let truncated = false;
  for (const row of rows) {
    if (items.length === limit) return { items, truncated: true };
    const { eventTime, category, transactionId, text, truncated: wasTruncated, originalBytes } = JSON.parse(row.payload as string) as BucketEntry;
    const item = { ...sanitizeBucketEntry({ eventTime, category, transactionId: clean(transactionId), text,
      ...(wasTruncated === true && { truncated: true }),
      ...(Number.isSafeInteger(originalBytes) && { originalBytes }) }, secrets),
      repository: clean(row.repository), objectKind: clean(row.objectKind), objectNumber: row.objectNumber as number | null,
      channelId: clean(row.channelId) };
    const serialized = JSON.stringify(item);
    if (items.length) { bytes++; chars++; } // Comma preceding this item.
    if (bytes + Buffer.byteLength(serialized) > maxBytes || chars + count(serialized) > maxChars) {
      const original = item.text;
      item.truncated = true;
      item.originalBytes ??= Buffer.byteLength(original);
      item.text = "";
      const overhead = JSON.stringify(item);
      let availableBytes = maxBytes - bytes - Buffer.byteLength(overhead);
      let availableChars = maxChars - chars - count(overhead);
      if (availableBytes < 0 || availableChars < 0) return { items, truncated: true };
      // JSON escape sequences also consume the output budget.
      for (const character of original) {
        const encoded = JSON.stringify(character).slice(1, -1);
        availableBytes -= Buffer.byteLength(encoded);
        availableChars -= count(encoded);
        if (availableBytes < 0 || availableChars < 0) break;
        item.text += character;
      }
      return { items: [...items, item], truncated: true };
    }
    truncated ||= item.truncated === true;
    items.push(item);
    bytes += Buffer.byteLength(serialized);
    chars += count(serialized);
  }
  return { items, truncated };
}
