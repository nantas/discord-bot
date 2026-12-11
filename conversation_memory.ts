import { chmodSync, existsSync, linkSync, rmSync } from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";
import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { AssistantEntry, configure, createRegistry, defineDocFamily, defineExtension, Harness, UserEntry, type ConversationId,
  type ModelRef, type ToolRegistration } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Models } from "@earendil-works/pi-ai/models";

/** One channel's conversation: the control-plane model's only durable memory. No child task graphs live here. */
export interface ConversationPort {
  /** The channel and requester of the latest message submitted to a conversation. */
  turnOf(conversationId: ConversationId): { channelId: string; requesterId: string } | undefined;
  /** Submits one operator message and returns the model's final text, or null when it produced none. */
  ask(channelId: string, requestId: string, text: string, requesterId: string, signal: AbortSignal): Promise<string | null>;
  /** Appends a note to the channel's history without starting a model run. */
  observe(channelId: string, note: string): Promise<void>;
  close(): Promise<void>;
}

export const githubTriageActor = "system:github";

const ChannelConversation = defineDocFamily<{ id: ConversationId | null }, null>({
  kind: "control-plane.channel-conversation", version: 1, scope: "session", family: true,
  initial: () => ({ id: null }), checkpointWhen: () => true,
});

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
 * Opens the per-channel conversation memory on Pi Durable SQLite. `tools` is read once at open; tool
 * handlers are expected to read live policy themselves on every call.
 */
export async function openConversationMemory({ statePath, models, model, instructions, tools, now = Date.now }: {
  statePath: string; models: Models; model: ModelRef; instructions: string; tools: () => readonly ToolRegistration[]; now?: () => number;
}): Promise<ConversationPort> {
  await prepareDurableSqliteUpgrade(statePath);
  const storage = await openNodeSqliteStorage(statePath);
  // The database holds operator conversation text: keep it as private as the state directory.
  chmodSync(statePath, 0o600);
  const registry = createRegistry();
  const registrations = [...tools()];
  const turns = new Map<ConversationId, { channelId: string; requesterId: string }>();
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

  async function conversation(scope: string, context: Context) {
    const conversationId = await root.commit(async tx => {
      const session = await tx.doc(ChannelConversation, scope, null);
      if (session.id === null) {
        const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
        await configure(tx, created.id, configuration());
        session.id = created.id;
      }
      return session.id;
    }, context);
    return harness.conversation(conversationId, context);
  }

  const asks = new Map<string, Promise<unknown>>();
  return {
    turnOf: conversationId => turns.get(conversationId),
    async ask(channelId, requestId, text, requesterId, signal) {
      const scope = requesterId === githubTriageActor ? `triage:${channelId}` : `channel:${channelId}`;
      const previous = asks.get(scope) ?? Promise.resolve();
      const task = previous.catch(() => undefined).then(async () => {
        signal.throwIfAborted();
        const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
        const target = await conversation(scope, context);
        if (!target) throw new Error("control_plane_conversation_missing");
        turns.set(target.id, { channelId, requesterId });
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
      });
      asks.set(scope, task);
      try { return await task; }
      finally { if (asks.get(scope) === task) asks.delete(scope); }
    },

    async observe(channelId, note) {
      const target = await conversation(`channel:${channelId}`, BACKGROUND_CONTEXT);
      if (!target) throw new Error("control_plane_conversation_missing");
      await target.commit(tx => target.admit(tx, { type: "write", entry: { kind: UserEntry.kind,
        model: [{ role: "user", content: note, timestamp: now() }] } }), BACKGROUND_CONTEXT);
    },
    close: () => harness.close(BACKGROUND_CONTEXT),
  };
}
