export const V2_SNAPSHOT_COUNT_KEYS = ["works", "active", "waitingGate", "waitingTime", "done", "stopped", "handedOff", "gates"] as const;
export const V2_EFFECT_COUNT_KEYS = ["open", "unknown", "receipt"] as const;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return record(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export function isValidV2Snapshot(snapshot: unknown): boolean {
  if (!record(snapshot)) return false;
  const { v2, slots } = snapshot;
  if (!plainObject(v2) || !plainObject(v2.counts) || !plainObject(v2.counts.effects) || !plainObject(slots)) return false;
  const { counts } = v2;
  const effects = v2.counts.effects;
  return V2_SNAPSHOT_COUNT_KEYS.every(key => Number.isSafeInteger(counts[key])) &&
    V2_EFFECT_COUNT_KEYS.every(key => Number.isSafeInteger(effects[key])) &&
    Array.isArray(v2.works) && Array.isArray(v2.gates) && Array.isArray(v2.effects) &&
    [slots.used, slots.limit, slots.stalledCount].every(Number.isSafeInteger) && Array.isArray(slots.holders);
}

export function isValidHealthSnapshot(snapshot: unknown): boolean {
  if (!record(snapshot)) return false;
  const { cursor, transactionCounts, inboxCounts, streamCursor } = snapshot;
  return record(cursor) && Number.isSafeInteger(cursor.persisted) && Number.isSafeInteger(cursor.acknowledged) &&
    record(transactionCounts) && Number.isSafeInteger(transactionCounts.total) &&
    record(inboxCounts) && Number.isSafeInteger(inboxCounts.total) && Number.isSafeInteger(streamCursor) &&
    (Object.hasOwn(snapshot, "v2") ? isValidV2Snapshot(snapshot) : Array.isArray(snapshot.dialogueBuckets));
}
