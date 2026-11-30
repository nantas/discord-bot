import { randomBytes } from "node:crypto";
import type { Revisions, WebReader } from "./reader.ts";

type Change = { id: number; sources: (keyof Revisions)[] };
type Listener = (change: Change) => void;
export type StreamOptions = { ringCapacity?: number; pollIntervalMs?: number };

export function createWebStream(reader: Pick<WebReader, "revisions" | "snapshot">,
  { ringCapacity = 256, pollIntervalMs = 1_000 }: StreamOptions = {}) {
  if (!Number.isSafeInteger(ringCapacity) || ringCapacity < 1 || ringCapacity > 65_536 ||
    !Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 2_147_483_647) {
    throw new Error("invalid_web_stream_options");
  }
  const ring: Change[] = new Array(ringCapacity);
  const listeners = new Set<Listener>();
  let previous: Revisions | undefined;
  // A fresh starting cursor keeps reconnects carrying the previous process's IDs out of the replay window.
  const initial = randomBytes(6).readUIntBE(0, 6);
  let cursor = initial;
  let closed = false;

  function refresh() {
    if (closed) return;
    const revisions = reader.revisions();
    const before = previous;
    previous = revisions;
    if (!before) return;
    const sources = (Object.keys(revisions) as (keyof Revisions)[]).filter((key) => revisions[key] !== before[key]);
    if (sources.length === 0) return;
    const change = { id: ++cursor, sources };
    ring[cursor % ringCapacity] = change;
    for (const listener of listeners) listener(change);
  }

  function notify() {
    try { refresh(); } catch { /* Retry transient read failures on the next poll or request. */ }
  }

  const timer = setInterval(notify, pollIntervalMs);
  timer.unref();

  return {
    snapshot() {
      // The revision sample precedes the read so an external commit racing the snapshot is covered by replay.
      refresh();
      const sampledCursor = cursor;
      return { ...reader.snapshot(), streamCursor: sampledCursor };
    },
    subscribe(lastId: number | undefined, listener: Listener) {
      refresh();
      const after = lastId ?? cursor;
      if (!Number.isSafeInteger(after) || after < Math.max(initial, cursor - ringCapacity) || after > cursor) {
        return { cursor, resync: true } as const;
      }
      // Snapshot sampling, replay, and registration run synchronously on the same event loop.
      const replay: Change[] = [];
      for (let id = after + 1; id <= cursor; id++) replay.push(ring[id % ringCapacity]);
      listeners.add(listener);
      return { cursor, replay, unsubscribe: () => { listeners.delete(listener); } } as const;
    },
    notify,
    close() {
      closed = true;
      clearInterval(timer);
      listeners.clear();
    },
  };
}
