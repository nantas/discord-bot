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
export type BucketEntryDraft = BucketEntry & { key: string };
export type BucketReceipt = { hour: string; conversation: number; ledgerVersion: number; writtenAt: number };
export type BucketSecrets = () => readonly string[] | undefined;

export function utcHour(now: number) {
  return new Date(now).toISOString().slice(0, 13) + ":00:00Z";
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
  let bytes = 0;
  let end = 0;
  for (const character of clean) {
    bytes += Buffer.byteLength(character);
    if (bytes > bucketTextLimit) break;
    end += character.length;
  }
  return { ...entry, text: clean.slice(0, end), truncated: true, originalBytes: entry.originalBytes ?? originalBytes };
}
