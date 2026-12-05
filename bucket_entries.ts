import type { DatabaseSync } from "node:sqlite";
import { redact } from "./web/redact.ts";

export const bucketEntryKind = "discord.bucket-entry";
export const bucketTextLimit = 16 * 1024;
export type BucketCategory = "route" | "dispatch" | "phase" | "blocker" | "recovery" | "approval" | "discord";
export type BucketEntry = {
  category: BucketCategory;
  transactionId: string | null;
  eventTime: string;
  text: string;
  truncated?: true;
  originalBytes?: number;
};
export type BucketAttribution = {
  repository?: string | null;
  channelId?: string | null;
  objectKind?: string | null;
  objectNumber?: number | null;
};
export type BucketEntryDraft = BucketEntry & BucketAttribution & { key: string };
export type BucketSecrets = () => readonly string[] | undefined;

export function utcHour(now: number) {
  return new Date(now).toISOString().slice(0, 13) + ":00:00Z";
}

export const ledgerField = (column: string, field: keyof BucketEntry) =>
  `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.${field}') END`;
export const ledgerTime = (column: string) =>
  `CAST(round(unixepoch(${ledgerField(column, "eventTime")}, 'subsec') * 1000) AS INTEGER)`;

export const ledgerHour = (column: string) => `strftime('%Y-%m-%dT%H:00:00Z', ${ledgerTime(column)} / 1000.0, 'unixepoch')`;

const indexText = (column: string) => ledgerField(column, "text");
const populateIndex = `INSERT INTO bucket_entry_fts(rowid, text)
  SELECT rowid, ${indexText("payload")} FROM bucket_entry_outbox WHERE ready = 1`;

// The caller owns the business database's migration transaction.
export function migrateBucketLedger(db: DatabaseSync) {
  const columns = new Set(db.prepare("PRAGMA table_info(bucket_entry_outbox)").all().map(({ name }) => name));
  for (const [name, type] of Object.entries({ repository: "TEXT", channel_id: "TEXT", object_kind: "TEXT", object_number: "INTEGER" })) {
    if (!columns.has(name)) db.exec(`ALTER TABLE bucket_entry_outbox ADD COLUMN ${name} ${type}`);
  }
  const indexExists = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'bucket_entry_fts'").get();
  const time = ledgerTime("payload");
  db.exec(`
    CREATE INDEX IF NOT EXISTS bucket_ledger_time ON bucket_entry_outbox(${time}) WHERE ready = 1;
    CREATE INDEX IF NOT EXISTS bucket_ledger_hour ON bucket_entry_outbox(${ledgerHour("payload")}) WHERE ready = 1;
    CREATE INDEX IF NOT EXISTS bucket_ledger_repository_time ON bucket_entry_outbox(repository, ${time}) WHERE ready = 1;
    CREATE INDEX IF NOT EXISTS bucket_ledger_object_time ON bucket_entry_outbox(repository, object_kind, object_number, ${time}) WHERE ready = 1;
    CREATE INDEX IF NOT EXISTS bucket_ledger_transaction_time ON bucket_entry_outbox(${ledgerField("payload", "transactionId")}, ${time}) WHERE ready = 1;
    CREATE VIRTUAL TABLE IF NOT EXISTS bucket_entry_fts USING fts5(text);
    CREATE TRIGGER IF NOT EXISTS bucket_ledger_insert AFTER INSERT ON bucket_entry_outbox WHEN new.ready = 1 BEGIN
      INSERT INTO bucket_entry_fts(rowid, text) VALUES (new.rowid, ${indexText("new.payload")});
    END;
    CREATE TRIGGER IF NOT EXISTS bucket_ledger_update AFTER UPDATE OF ready, payload ON bucket_entry_outbox BEGIN
      DELETE FROM bucket_entry_fts WHERE rowid = old.rowid AND old.ready = 1;
      INSERT INTO bucket_entry_fts(rowid, text) SELECT new.rowid, ${indexText("new.payload")} WHERE new.ready = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS bucket_ledger_delete AFTER DELETE ON bucket_entry_outbox WHEN old.ready = 1 BEGIN
      DELETE FROM bucket_entry_fts WHERE rowid = old.rowid;
    END;
  `);
  if (!indexExists) db.exec(populateIndex);
}

export function rebuildBucketLedgerIndex(db: DatabaseSync) {
  db.exec("SAVEPOINT rebuild_bucket_ledger_index");
  try {
    db.exec(`DELETE FROM bucket_entry_fts; ${populateIndex}; RELEASE rebuild_bucket_ledger_index`);
  } catch (error) {
    db.exec("ROLLBACK TO rebuild_bucket_ledger_index; RELEASE rebuild_bucket_ledger_index");
    throw error;
  }
}

const separator = "[\\s`\\p{Cc}\\p{Cf}]*";
const ignorable = /[\s`\p{Cc}\p{Cf}]/gu;

export function redactBucketText(text: string, secrets: ReturnType<BucketSecrets>) {
  if (!secrets) return "[REDACTED]";
  const normalized = text.normalize("NFKC");
  const splitSecrets = [...new Set(secrets.map((secret) => secret.normalize("NFKC").replace(ignorable, "")))]
    .filter(Boolean).sort((left, right) => right.length - left.length)
    .map((secret) => [...secret].map((character) => character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(separator));
  if (splitSecrets.length) {
    const splitPattern = new RegExp(splitSecrets.join("|"), "gu");
    const clean = text.replace(splitPattern, "[REDACTED]");
    const normalizedClean = normalized.replace(splitPattern, "[REDACTED]");
    // Preserve the original text unless Unicode normalization is needed to remove a secret.
    text = normalizedClean === clean.normalize("NFKC") ? clean : normalizedClean;
  }
  return (redact(text, secrets) as string).toWellFormed();
}

export function sanitizeBucketEntry({ text, ...entry }: BucketEntry, secrets: ReturnType<BucketSecrets>): BucketEntry {
  const clean = redactBucketText(text, secrets);
  const originalBytes = Buffer.byteLength(clean);
  if (originalBytes <= bucketTextLimit) return { ...entry, text: clean };
  return { ...entry, text: truncateUtf8(clean, bucketTextLimit), truncated: true, originalBytes: entry.originalBytes ?? originalBytes };
}

export function truncateUtf8(value: string, maxBytes: number, maxChars = Infinity) {
  let bytes = 0;
  let chars = 0;
  let end = 0;
  for (const character of value) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes || ++chars > maxChars) break;
    end += character.length;
  }
  return value.slice(0, end);
}
