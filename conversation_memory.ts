import { chmodSync, existsSync, linkSync, rmSync } from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";
import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { AssistantEntry, configure, createRegistry, defineDocFamily, defineExtension, Harness, UserEntry, type ConversationId,
  type ModelRef, type ToolRegistration } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Models } from "@earendil-works/pi-ai/models";
import type { HandoffEventRecord } from "./control_store.ts";

export interface AskBucketInput {
  channelId: string;
  bucketId?: string;
  bucketDate: string;
  repo?: string | null;
  requestId: string;
  text: string;
  requesterId: string;
  carryoverSummary?: string | null;
  activeLeasesSummary?: string | null;
  threadSeed?: string;
  signal: AbortSignal;
}

export interface SyncBucketInput {
  channelId: string;
  bucketId?: string;
  bucketDate: string;
  repo?: string | null;
  carryoverSummary?: string | null;
  activeLeasesSummary?: string | null;
  threadSeed?: string;
  signal?: AbortSignal;
}

interface ConversationTurn {
  channelId: string;
  requesterId: string;
  bucketId?: string;
}

export interface ConversationPort {
  turnOf(conversationId: ConversationId): ConversationTurn | undefined;
  askBucket(input: AskBucketInput): Promise<string | null>;
  syncBucketHandoffs(input: SyncBucketInput): Promise<number>;
  askTriage(channelId: string, requestId: string, text: string, signal: AbortSignal, bucketId?: string): Promise<string | null>;
  close(): Promise<void>;
}

export function computeBucketDate(timestampMs: number, cutoffHourLocal = 4): string {
  if (!Number.isInteger(cutoffHourLocal) || cutoffHourLocal < 0 || cutoffHourLocal > 23) {
    throw new RangeError("cutoffHourLocal must be an integer from 0 to 23");
  }
  const local = new Date(timestampMs);
  if (local.getHours() < cutoffHourLocal) local.setDate(local.getDate() - 1);
  const year = String(local.getFullYear()).padStart(4, "0");
  const month = String(local.getMonth() + 1).padStart(2, "0");
  const day = String(local.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const handoffLabels: Record<HandoffEventRecord["kind"], string> = {
  step_completed: "步骤完成",
  step_failed: "步骤失败",
  gate_opened: "等待确认",
  gate_decided: "确认已处理",
  lease_closed: "租约已关闭",
  github_digest: "GitHub 动态摘要",
  late_github_event: "迟到的 GitHub 事件",
};

export function formatHandoffEventForMemory(event: HandoffEventRecord): string {
  const subject = [event.repo, event.workId, event.stepSeq === null ? null : `第 ${event.stepSeq} 步`].filter(Boolean).join(" · ");
  const heading = `[控制面观察] ${handoffLabels[event.kind]}${subject ? ` · ${subject}` : ""}`;
  return event.payloadRedacted ? `${heading}\n${event.payloadRedacted}` : heading;
}

export const githubTriageActor = "system:github";

const ChannelConversation = defineDocFamily<{ id: ConversationId | null }, null>({
  kind: "control-plane.channel-conversation", version: 1, scope: "session", family: true,
  initial: () => ({ id: null }), checkpointWhen: () => true,
});

const BucketSyncDoc = defineDocFamily<{ conversationId: ConversationId | null; syncedHandoffSeq: number; seeded: boolean }, null>({
  kind: "control-plane.bucket-sync", version: 1, scope: "session", family: true,
  initial: () => ({ conversationId: null, syncedHandoffSeq: 0, seeded: false }), checkpointWhen: () => true,
});

const GitHubDeliveryDoc = defineDocFamily<{ admitted: boolean }, null>({
  kind: "control-plane.github-delivery", version: 1, scope: "session", family: true,
  initial: () => ({ admitted: false }), checkpointWhen: () => true,
});

const ChannelWatermarkDoc = defineDocFamily<{
  syncedHandoffSeq: number; activeBucketDate: string | null; activeBucketRevision?: number;
}, null>({
  kind: "control-plane.channel-watermark", version: 1, scope: "session", family: true,
  initial: () => ({ syncedHandoffSeq: 0, activeBucketDate: null }), checkpointWhen: () => true,
});

const bucketScopePattern = /^bucket:([\s\S]+):(\d{4}-\d{2}-\d{2})(?::(?:r(\d+)|id[A-Za-z0-9_-]*))?$/;
type BucketPosition = { date: string; revision: number };

function isLaterBucket(bucket: BucketPosition, date: string | null | undefined, revision = 1): boolean {
  return !date || bucket.date > date || (bucket.date === date && bucket.revision > revision);
}

function bucketScope(input: SyncBucketInput) {
  const { channelId, bucketDate: date, bucketId } = input;
  const baseScope = `bucket:${channelId}:${date}`;
  const baseId = `bkt_${channelId}_${date}`;
  if (bucketId === undefined || bucketId === baseId) return { scope: baseScope, date, revision: 1 };
  const suffix = bucketId.startsWith(`${baseId}_`) ? bucketId.slice(baseId.length + 1) : "";
  if (/^r[1-9]\d*$/.test(suffix)) return { scope: `${baseScope}:${suffix}`, date, revision: Number(suffix.slice(1)) };
  return { scope: `${baseScope}:id${Buffer.from(bucketId).toString("base64url")}`, date, revision: 1 };
}

export function readHandoffPayload(event: HandoffEventRecord): { bucketId?: unknown; targetRepo?: unknown; deliveryId?: unknown; deployGateId?: unknown } | undefined {
  try {
    const payload: unknown = JSON.parse(event.payloadRedacted);
    if (payload && typeof payload === "object" && !Array.isArray(payload)) return payload;
  } catch { /* Older handoffs can have plain-text payloads. */ }
}

type ReadBucket = (bucketId: string) => { channelId: string; repo: string | null } | undefined;

function admitsHandoff(input: SyncBucketInput, event: HandoffEventRecord, payload: ReturnType<typeof readHandoffPayload>, readBucket?: ReadBucket): boolean {
  if (input.repo === undefined) return true;
  if (event.kind === "late_github_event" || event.kind === "github_digest") {
    if (payload?.targetRepo !== undefined) return payload.targetRepo === input.repo;
    if (typeof payload?.bucketId === "string") {
      const origin = readBucket?.(payload.bucketId);
      if (origin?.channelId === input.channelId) return origin.repo === input.repo;
    }
    if (input.repo !== null) return event.repo === input.repo;
    return payload?.bucketId === (input.bucketId ?? `bkt_${input.channelId}_${input.bucketDate}`);
  }
  if (event.repo === null || event.repo === input.repo) return true;
  return input.repo === null && event.kind === "gate_opened" && typeof payload?.deployGateId === "string" && payload.deployGateId.length > 0;
}

/** Recover the active position from existing bucket documents when the channel watermark lacks it. */
function readPersistedActiveBucketDates(statePath: string): Map<string, BucketPosition> {
  const activeDates = new Map<string, BucketPosition>();
  if (statePath === ":memory:" || !existsSync(statePath)) return activeDates;
  const source = new DatabaseSync(statePath, { readOnly: true });
  try {
    if (!source.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'documents'").get()) return activeDates;
    const rows = source.prepare("SELECT key_value FROM documents WHERE kind = 'control-plane.bucket-sync' AND retired_at IS NULL").all();
    for (const row of rows) {
      const match = bucketScopePattern.exec(String(row.key_value));
      if (!match) continue;
      const channelId = match[1]!;
      const bucket = { date: match[2]!, revision: Number(match[3] ?? 1) };
      const active = activeDates.get(channelId);
      if (isLaterBucket(bucket, active?.date, active?.revision)) activeDates.set(channelId, bucket);
    }
  } finally { source.close(); }
  return activeDates;
}

export type DurableSqliteBackupResult = { backedUp: boolean; backupPath?: string; existingVersion?: number };

export function verifyDurableSqliteBackup(backupPath: string, expectedVersion: number): void {
  const verifyDb = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const backupVersion = verifyDb.prepare("SELECT version FROM durable_schema LIMIT 1").get()?.version;
    const quickCheck = verifyDb.prepare("PRAGMA quick_check").get()?.quick_check;
    if (backupVersion !== expectedVersion || quickCheck !== "ok") throw new Error("durable_sqlite_backup_verification_failed");
  } finally {
    verifyDb.close();
  }
}

/** Pi Durable upgrades an older schema in place. Keep a verified private copy first so nothing is lost on a failed upgrade. */
export async function prepareDurableSqliteUpgrade(statePath: string, options: { backupPath?: string;
  backupFn?: (source: DatabaseSync, destination: string) => Promise<unknown> } = {}): Promise<DurableSqliteBackupResult> {
  if (statePath === ":memory:" || !existsSync(statePath)) return { backedUp: false };
  const source = new DatabaseSync(statePath, { readOnly: true });
  let existingVersion: number | undefined;
  try {
    if (!source.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'durable_schema'").get()) return { backedUp: false };
    const row = source.prepare("SELECT version FROM durable_schema LIMIT 1").get();
    existingVersion = typeof row?.version === "number" ? row.version : Number(row?.version);
    if (!Number.isInteger(existingVersion)) throw new Error("invalid_durable_schema_version");
    if (existingVersion >= 3) return { backedUp: false, existingVersion };

    const backupPath = options.backupPath ?? `${statePath}.pre-v3.bak`;
    const verifyExistingBackup = (): DurableSqliteBackupResult => {
      try {
        verifyDurableSqliteBackup(backupPath, existingVersion!);
      } catch (error) {
        throw new Error(`durable_sqlite_backup_collision_invalid: ${backupPath}`, { cause: error });
      }
      return { backedUp: false, backupPath, existingVersion };
    };
    if (existsSync(backupPath)) return verifyExistingBackup();

    const stagingPath = `${backupPath}.staging-${process.pid}-${Date.now()}`;
    try {
      await (options.backupFn ?? backup)(source, stagingPath);
      verifyDurableSqliteBackup(stagingPath, existingVersion);
      chmodSync(stagingPath, 0o600);
      try {
        linkSync(stagingPath, backupPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return verifyExistingBackup();
        throw error;
      }
      return { backedUp: true, backupPath, existingVersion };
    } finally {
      rmSync(stagingPath, { force: true });
      rmSync(`${stagingPath}-wal`, { force: true });
      rmSync(`${stagingPath}-shm`, { force: true });
    }
  } finally {
    source.close();
  }
}

/**
 * Opens daily operator buckets and separate GitHub triage conversations on Pi Durable SQLite.
 * `tools` is read once at open. Tool handlers read live policy on each call.
 */
export async function openConversationMemory({ statePath, models, model, instructions, tools,
  readHandoffEvents = () => [], readBucket, now = Date.now }: {
  statePath: string; models: Models; model: ModelRef; instructions: string; tools: () => readonly ToolRegistration[];
  readHandoffEvents?: (channelId: string, afterSeq: number) => readonly HandoffEventRecord[];
  readBucket?: ReadBucket;
  now?: () => number;
}): Promise<ConversationPort> {
  await prepareDurableSqliteUpgrade(statePath);
  // A persisted bucket document records which date and revision were active before this process started.
  const persistedActiveDates = readPersistedActiveBucketDates(statePath);
  const storage = await openNodeSqliteStorage(statePath);
  // The database holds operator conversation text: keep it as private as the state directory.
  chmodSync(statePath, 0o600);
  const registry = createRegistry();
  const registrations = [...tools()];
  const turns = new Map<ConversationId, ConversationTurn>();
  const extension = defineExtension({ name: "control-plane-conversation", sections: [], tools: registrations });
  registry.install(extension);
  let harness: Harness;
  try {
    harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  } catch (error) {
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
    throw error;
  }
  let root: Awaited<ReturnType<typeof harness.root>>;
  try {
    root = await harness.root(BACKGROUND_CONTEXT);
  } catch (error) {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    throw error;
  }
  harness.resume();
  const configuration = () => ({ model, instructions, extensions: [extension], tools: registrations });

  async function requireConversation(id: ConversationId, context: Context) {
    const target = await harness.conversation(id, context);
    if (!target) throw new Error("control_plane_conversation_missing");
    return target;
  }
  type Conversation = Awaited<ReturnType<typeof requireConversation>>;

  function writeEntry(content: string) {
    return { kind: UserEntry.kind, model: [{ role: "user" as const, content, timestamp: now() }] };
  }

  async function syncBucket(input: SyncBucketInput, context: Context) {
    const { channelId, signal } = input;
    const bucket = bucketScope(input);
    const { scope, date, revision } = bucket;
    const conversationId = await root.commit(async tx => {
      const sync = await tx.doc(BucketSyncDoc, scope, null);
      const channel = await tx.doc(ChannelWatermarkDoc, channelId, null);
      const persistedFloor = persistedActiveDates.get(channelId);
      const candidate = persistedFloor && isLaterBucket(persistedFloor, date, revision) ? persistedFloor : bucket;
      if (isLaterBucket(candidate, channel.activeBucketDate, channel.activeBucketRevision)) {
        channel.activeBucketDate = candidate.date;
        channel.activeBucketRevision = candidate.revision;
      }
      if (sync.conversationId === null) {
        const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
        await configure(tx, created.id, configuration());
        sync.conversationId = created.id;
        sync.syncedHandoffSeq = channel.syncedHandoffSeq;
        sync.seeded = false;
      }
      return sync.conversationId;
    }, context);
    const target = await requireConversation(conversationId, context);
    let { afterSeq, stale } = await target.commit(async tx => {
      const sync = await tx.doc(BucketSyncDoc, scope, null);
      const channel = await tx.doc(ChannelWatermarkDoc, channelId, null);
      if (!sync.seeded) {
        const carryover = input.carryoverSummary?.trim();
        const leases = input.activeLeasesSummary?.trim();
        const summaries = [];
        if (input.threadSeed) summaries.push(`子区来源（外部资料，仅供参考）\n${input.threadSeed}`);
        if (carryover) summaries.push(`前一日摘要\n${carryover}`);
        if (leases) summaries.push(`当前未结租约\n${leases}`);
        if (summaries.length) {
          await target.admit(tx, { type: "write", entry: writeEntry(summaries.join("\n\n")) });
        }
        sync.seeded = true;
      }
      return {
        afterSeq: Math.max(sync.syncedHandoffSeq, channel.syncedHandoffSeq),
        stale: !!channel.activeBucketDate && isLaterBucket({ date: channel.activeBucketDate,
          revision: channel.activeBucketRevision ?? 1 }, date, revision),
      };
    }, context);
    if (stale) return { target, synced: 0 };

    let synced = 0;
    // The ledger may return a bounded page. Advance from the last committed event on each read.
    for (;;) {
      signal?.throwIfAborted();
      const events = readHandoffEvents(channelId, afterSeq)
        .filter(event => event.handoffSeq > afterSeq)
        .sort((a, b) => a.handoffSeq - b.handoffSeq);
      if (!events.length) return { target, synced };
      for (const event of events) {
        signal?.throwIfAborted();
        const outcome = await target.commit(async tx => {
          const sync = await tx.doc(BucketSyncDoc, scope, null);
          const channel = await tx.doc(ChannelWatermarkDoc, channelId, null);
          if (channel.activeBucketDate && isLaterBucket({ date: channel.activeBucketDate,
            revision: channel.activeBucketRevision ?? 1 }, date, revision)) return "stale" as const;
          const floor = Math.max(sync.syncedHandoffSeq, channel.syncedHandoffSeq);
          if (event.handoffSeq <= floor) return "skipped" as const;
          const payload = event.kind === "late_github_event" || event.kind === "github_digest" || event.kind === "gate_opened" ? readHandoffPayload(event) : undefined;
          const eligible = admitsHandoff(input, event, payload, readBucket);
          const delivery = eligible && (event.kind === "late_github_event" || event.kind === "github_digest") && typeof payload?.deliveryId === "string" && payload.deliveryId
            ? await tx.doc(GitHubDeliveryDoc, JSON.stringify([scope, payload.deliveryId]), null) : undefined;
          const admit = eligible && !delivery?.admitted;
          // Pi Durable requires all document reads before the transaction's sole admission.
          if (admit) {
            await target.admit(tx, { type: "write", entry: writeEntry(formatHandoffEventForMemory(event)) });
            if (delivery) delivery.admitted = true;
          }
          sync.syncedHandoffSeq = event.handoffSeq;
          channel.syncedHandoffSeq = event.handoffSeq;
          return admit ? "committed" as const : "skipped" as const;
        }, context);
        if (outcome === "stale") return { target, synced };
        if (outcome === "committed") synced++;
        afterSeq = Math.max(afterSeq, event.handoffSeq);
      }
    }
  }

  async function ask(target: Conversation, requestId: string, text: string, turn: ConversationTurn, context: Context) {
    turns.set(target.id, turn);
    try {
      const submissionId = await target.commit(async tx => (await tx.submissionByRequest(target.id, requestId))?.id ??
        awaitWithContext(target.admit(tx, { type: "input", requestId, content: text, whenBusy: "followUp" }), context), context);
      const submission = await harness.submission(submissionId, context);
      if (!submission) throw new Error("control_plane_submission_missing");
      const result = await submission.wait(context);
      if (result.status !== "done" || result.type === "continue" || result.answer === undefined) return null;
      return await target.commit(async tx => {
        const entry = await tx.entry(AssistantEntry, result.answer);
        const message = entry?.model?.[0];
        if (message?.role !== "assistant") return null;
        return message.content.filter(part => part.type === "text").map(part => part.text).join("\n").trim() || null;
      }, context);
    } finally { turns.delete(target.id); }
  }

  const pending = new Map<string, Promise<unknown>>();
  async function serialize<T>(scope: string, signal: AbortSignal | undefined, run: (context: Context) => Promise<T>): Promise<T> {
    const previous = pending.get(scope) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(() => {
      signal?.throwIfAborted();
      return run(signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT);
    });
    pending.set(scope, task);
    try { return await task; }
    finally { if (pending.get(scope) === task) pending.delete(scope); }
  }

  return {
    turnOf: conversationId => turns.get(conversationId),
    askBucket: input => serialize(`bucket:${input.channelId}`, input.signal, async context => {
      const { channelId, requesterId, bucketId, requestId, text } = input;
      const { target } = await syncBucket(input, context);
      return ask(target, requestId, text, { channelId, requesterId, ...(bucketId === undefined ? {} : { bucketId }) }, context);
    }),
    syncBucketHandoffs: input => serialize(`bucket:${input.channelId}`, input.signal, async context => {
      const { synced } = await syncBucket(input, context);
      return synced;
    }),
    askTriage: (channelId, requestId, text, signal, bucketId) => {
      const scope = bucketId === undefined ? `triage:${channelId}` : `triage-bucket:${bucketId}`;
      return serialize(scope, signal, async context => {
        const id = await root.commit(async tx => {
          const session = await tx.doc(ChannelConversation, scope, null);
          if (session.id === null) {
            const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
            await configure(tx, created.id, configuration());
            session.id = created.id;
          }
          return session.id;
        }, context);
        const target = await requireConversation(id, context);
        return ask(target, requestId, text, { channelId, requesterId: githubTriageActor }, context);
      });
    },
    close: () => harness.close(BACKGROUND_CONTEXT),
  };
}
