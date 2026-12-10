import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { DurableStore } from "./durable_store.ts";
import type { WorkTerminalDisposition } from "./durable_v2_types.ts";
import { stableKey } from "./durable_v2_types.ts";
import {
  isLocalTerminalAddress,
  listLocalHerdrInventory,
  type LocalInventoryResult,
  type LocalTerminal,
  type LocalTerminalAddress,
} from "./herdr_inventory.ts";
import {
  canonicalPayloadSummary,
  createWorkLockManager,
  type WorkLockManager,
} from "./work_control.ts";

export const HERDR_WORK_TERMINAL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function herdrWorkTerminalName(workId: string): string {
  const hash = createHash("sha256").update(workId, "utf8").digest("hex").slice(0, 16);
  return `bot-${hash}`;
}

export function herdrWorkSessionPath(stateDir: string, workId: string): string {
  if (!stateDir || !isAbsolute(stateDir)) {
    throw new Error("invalid_state_dir");
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const canonicalStateDir = realpathSync.native(stateDir);
  const workSessionsDir = join(canonicalStateDir, "work-sessions");

  const dirStat = lstatSync(workSessionsDir, { throwIfNoEntry: false });
  if (dirStat) {
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error("unsafe_work_sessions_dir");
    }
  } else {
    mkdirSync(workSessionsDir, { mode: 0o700 });
    const createdStat = lstatSync(workSessionsDir, { throwIfNoEntry: false });
    if (!createdStat || createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
      throw new Error("unsafe_work_sessions_dir");
    }
  }

  const hash = createHash("sha256").update(workId, "utf8").digest("hex").slice(0, 16);
  const sessionPath = join(workSessionsDir, `${hash}.jsonl`);
  const fileStat = lstatSync(sessionPath, { throwIfNoEntry: false });
  if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
    throw new Error("unsafe_work_session_file");
  }
  return sessionPath;
}

export interface AssistantTurn {
  entryId: string;
  text: string;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (
      block
      && typeof block === "object"
      && (block as { type?: unknown }).type === "text"
      && typeof (block as { text?: unknown }).text === "string"
    ) {
      const text = ((block as { text: string }).text).trim();
      if (text.length > 0) {
        parts.push(text);
      }
    }
  }
  return parts.join("\n").trim();
}

export function extractLatestAssistantTurn(sessionPath: string): AssistantTurn | null {
  const stat = lstatSync(sessionPath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("unsafe_work_session_file");
  }

  const raw = readFileSync(sessionPath, "utf8");
  const lines = raw.split(/\r?\n/);
  let latest: AssistantTurn | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;

    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      // Tolerate an incomplete/truncated final line (or unparseable line) without throwing.
      continue;
    }

    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;

    let messageObj: Record<string, unknown> | undefined;
    let entryId: string | undefined;

    if (record.type === "message" && record.message && typeof record.message === "object") {
      messageObj = record.message as Record<string, unknown>;
      if (typeof record.id === "string" && record.id.length > 0) {
        entryId = record.id;
      } else if (typeof messageObj.id === "string" && messageObj.id.length > 0) {
        entryId = messageObj.id;
      }
    } else if (record.role === "assistant") {
      messageObj = record;
      if (typeof record.id === "string" && record.id.length > 0) {
        entryId = record.id;
      }
    }

    if (!messageObj || messageObj.role !== "assistant") continue;
    const text = extractTextFromContent(messageObj.content);
    if (!text) continue;

    latest = {
      entryId: entryId ?? `line:${i + 1}`,
      text,
    };
  }

  return latest;
}

export function hasMatchingUserObjective(sessionPath: string, objective: string): boolean {
  const targetObjective = objective.trim();
  if (!targetObjective) return false;

  const stat = lstatSync(sessionPath, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("unsafe_work_session_file");
  }

  const raw = readFileSync(sessionPath, "utf8");
  const lines = raw.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;

    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;

    let messageObj: Record<string, unknown> | undefined;
    if (record.type === "message" && record.message && typeof record.message === "object") {
      messageObj = record.message as Record<string, unknown>;
    } else if (record.role === "user") {
      messageObj = record;
    }

    if (!messageObj || messageObj.role !== "user") continue;
    if (extractTextFromContent(messageObj.content) === targetObjective) {
      return true;
    }
  }

  return false;
}

export type InitialSendState = "pending" | "unknown" | "sent";

export function ensureHerdrWorkHandlesSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS herdr_work_handles (
      work_id TEXT PRIMARY KEY,
      terminal_name TEXT NOT NULL,
      address TEXT,
      session_path TEXT NOT NULL,
      repo_path TEXT NOT NULL,
      initial_send_state TEXT NOT NULL DEFAULT 'pending',
      last_delivered_entry_id TEXT,
      last_blocked_entry_id TEXT,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);
  const cols = db.prepare(`PRAGMA table_info(herdr_work_handles)`).all() as { name?: unknown }[];
  if (!cols.some((c) => c.name === "initial_send_state")) {
    db.exec(`ALTER TABLE herdr_work_handles ADD COLUMN initial_send_state TEXT NOT NULL DEFAULT 'unknown'`);
  }
}

export interface HerdrWorkHandle {
  workId: string;
  terminalName: string;
  address: LocalTerminalAddress | null;
  sessionPath: string;
  repoPath: string;
  initialSendState: InitialSendState;
  lastDeliveredEntryId: string | null;
  lastBlockedEntryId: string | null;
  updatedAt: number;
}

function parseInitialSendState(value: unknown): InitialSendState {
  if (value === "sent") return "sent";
  if (value === "unknown") return "unknown";
  return "pending";
}

function rowToHandle(row: Record<string, unknown>): HerdrWorkHandle {
  const rawAddress = row.address === null ? null : String(row.address);
  return {
    workId: String(row.work_id),
    terminalName: String(row.terminal_name),
    address: rawAddress && isLocalTerminalAddress(rawAddress) ? rawAddress : null,
    sessionPath: String(row.session_path),
    repoPath: String(row.repo_path),
    initialSendState: parseInitialSendState(row.initial_send_state),
    lastDeliveredEntryId: row.last_delivered_entry_id === null ? null : String(row.last_delivered_entry_id),
    lastBlockedEntryId: row.last_blocked_entry_id === null ? null : String(row.last_blocked_entry_id),
    updatedAt: Number(row.updated_at),
  };
}

function readHandle(db: DatabaseSync, workId: string): HerdrWorkHandle | undefined {
  const row = db.prepare(
    `SELECT work_id, terminal_name, address, session_path, repo_path,
            initial_send_state, last_delivered_entry_id, last_blocked_entry_id, updated_at
     FROM herdr_work_handles WHERE work_id = ?`,
  ).get(workId) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return rowToHandle(row);
}

function upsertHandle(
  db: DatabaseSync,
  handle: {
    workId: string;
    terminalName: string;
    address: LocalTerminalAddress | null;
    sessionPath: string;
    repoPath: string;
    initialSendState?: InitialSendState;
    updatedAt: number;
  },
): void {
  if (handle.initialSendState !== undefined) {
    db.prepare(
      `INSERT INTO herdr_work_handles (
         work_id, terminal_name, address, session_path, repo_path, initial_send_state, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(work_id) DO UPDATE SET
         terminal_name = excluded.terminal_name,
         address = excluded.address,
         session_path = excluded.session_path,
         repo_path = excluded.repo_path,
         initial_send_state = excluded.initial_send_state,
         updated_at = excluded.updated_at`,
    ).run(
      handle.workId,
      handle.terminalName,
      handle.address,
      handle.sessionPath,
      handle.repoPath,
      handle.initialSendState,
      handle.updatedAt,
    );
    return;
  }
  db.prepare(
    `INSERT INTO herdr_work_handles (
       work_id, terminal_name, address, session_path, repo_path, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(work_id) DO UPDATE SET
       terminal_name = excluded.terminal_name,
       address = excluded.address,
       session_path = excluded.session_path,
       repo_path = excluded.repo_path,
       updated_at = excluded.updated_at`,
  ).run(
    handle.workId,
    handle.terminalName,
    handle.address,
    handle.sessionPath,
    handle.repoPath,
    handle.updatedAt,
  );
}

export interface HerdrWorkAdapterDeps {
  store: DurableStore;
  stateDir: string;
  hcExec: (args: string[]) => Promise<string>;
  locks?: WorkLockManager;
  now?: () => number;
  piBin?: string;
  onResult?: (event: { workId: string; summary: string; reportKey: string }) => Promise<void> | void;
  onBlocked?: (event: { workId: string; question: string; gateKey: string }) => Promise<void> | void;
}

export interface StartWorkInput {
  workId: string;
  repository: string;
  target: string | null;
  repoPath: string;
  objective: string;
  discordScopeId: string;
  anchorTaskId: string;
}

export type StartWorkResult =
  | {
    outcome: "ignored_terminal";
    disposition: WorkTerminalDisposition;
    localHandlesReaped: false;
  }
  | {
    status: "unknown";
    reason: "inventory_unavailable";
  }
  | {
    status: "started" | "rebound";
    workId: string;
    address: LocalTerminalAddress;
    terminalName: string;
    sessionPath: string;
  };

export type SendWorkResult =
  | {
    outcome: "ignored_terminal";
    disposition: WorkTerminalDisposition;
    localHandlesReaped: false;
  }
  | {
    status: "unknown";
    reason: "inventory_unavailable";
  }
  | {
    status: "not_found";
    workId: string;
  }
  | {
    status: "sent";
    workId: string;
    address: LocalTerminalAddress;
    respawned: boolean;
  };

export type ReconcileWorkResult =
  | { state: "terminal"; disposition: WorkTerminalDisposition }
  | { state: "unknown" }
  | { state: "working"; address: LocalTerminalAddress; turn: unknown }
  | { state: "blocked"; address: LocalTerminalAddress; question: string | null; gateKey: string | null }
  | { state: "idle" | "done" | "finished" | "completed_turn"; address: LocalTerminalAddress; summary: string | null; reportKey: string | null }
  | { state: "error"; address: LocalTerminalAddress; exitCode: number | null }
  | { state: "absent"; sessionPath: string | null };

export type StopWorkResult =
  | {
    outcome: "not_found";
  }
  | {
    outcome: "disposition_conflict";
    disposition: WorkTerminalDisposition;
  }
  | {
    outcome: "already_terminal";
    disposition: WorkTerminalDisposition;
    localHandlesReaped: false;
  }
  | {
    outcome: "committed_terminal";
    disposition: WorkTerminalDisposition;
    localHandlesReaped: boolean;
    reason?: "inventory_unknown" | "ownership_mismatch" | "inventory_incomplete" | "no_bound_terminal" | "already_absent";
  };

export interface HerdrWorkAdapter {
  startWork(input: StartWorkInput): Promise<StartWorkResult>;
  sendWork(input: { workId: string; text: string }): Promise<SendWorkResult>;
  reconcileWork(workId: string): Promise<ReconcileWorkResult>;
  stopWork(input: { workId: string; disposition: WorkTerminalDisposition; reason: string }): Promise<StopWorkResult>;
  getHandle(workId: string): HerdrWorkHandle | null;
  listActiveHandles(): HerdrWorkHandle[];
}

function findBoundTerminal(
  terminals: readonly LocalTerminal[],
  terminalName: string,
  persistedAddress: LocalTerminalAddress | null,
): LocalTerminal | undefined {
  const liveMatches = terminals.filter(
    (t) =>
      t.state === "live"
      && (t.name === terminalName || (persistedAddress !== null && t.address === persistedAddress && (t.name === undefined || t.name === terminalName))),
  );
  if (liveMatches.length > 0) return liveMatches[0];

  const finishedMatches = terminals.filter(
    (t) =>
      t.state === "finished"
      && (t.name === terminalName || (persistedAddress !== null && t.address === persistedAddress && (t.name === undefined || t.name === terminalName))),
  );
  if (finishedMatches.length > 0) return finishedMatches[0];
  return undefined;
}

export function createHerdrWorkAdapter(deps: HerdrWorkAdapterDeps): HerdrWorkAdapter {
  const db = deps.store.events.db;
  ensureHerdrWorkHandlesSchema(db);
  const locks = deps.locks ?? createWorkLockManager();
  const reconcileLocks = createWorkLockManager();
  const now = deps.now ?? Date.now;
  const piBin = deps.piBin ?? "pi";

  async function readInventory(): Promise<LocalInventoryResult> {
    try {
      return await listLocalHerdrInventory(deps.hcExec);
    } catch {
      return "unknown";
    }
  }

  async function spawnPiTerminal(input: {
    workId: string;
    intent: "herdr_work_start" | "herdr_work_respawn";
    terminalName: string;
    repoPath: string;
    sessionPath: string;
  }): Promise<LocalTerminalAddress> {
    const seq = deps.store.listWorkEffects(input.workId).length + 1;
    const effectId = stableKey(input.intent, input.workId, input.terminalName, String(seq));
    deps.store.beginWorkEffect({
      effectId,
      workId: input.workId,
      intent: input.intent,
      canonicalPayloadSummary: canonicalPayloadSummary(input.intent, {
        terminalName: input.terminalName,
        repoPath: input.repoPath,
        sessionPath: input.sessionPath,
      }),
    });
    deps.store.markWorkEffectUnknown(effectId);

    const raw = await deps.hcExec([
      "run",
      "--json",
      "--bg",
      "--name",
      input.terminalName,
      "--cwd",
      input.repoPath,
      "--no-parent",
      "--no-notify",
      "--",
      piBin,
      "--session",
      input.sessionPath,
    ]);
    const parsed = JSON.parse(raw) as { address?: unknown };
    if (!isLocalTerminalAddress(parsed.address)) {
      throw new Error(`invalid_local_terminal_address: ${String(parsed.address)}`);
    }
    deps.store.recordWorkEffectReceipt(effectId, parsed.address);
    return parsed.address;
  }

  return {
    async startWork(input) {
      if (!input.repoPath || !isAbsolute(input.repoPath)) {
        throw new Error("invalid_repo_path");
      }
      const terminalName = herdrWorkTerminalName(input.workId);

      return locks.withWorkLock(input.workId, async () => {
        const existingWork = deps.store.getWorkIndex(input.workId);
        if (existingWork) {
          if (existingWork.disposition !== null) {
            return {
              outcome: "ignored_terminal",
              disposition: existingWork.disposition,
              localHandlesReaped: false,
            };
          }
        } else {
          deps.store.registerWorkIndex({
            workId: input.workId,
            repository: input.repository,
            target: input.target,
            anchorTaskId: input.anchorTaskId,
            childConversationId: `herdr:${terminalName}`,
            discordScopeId: input.discordScopeId,
          });
        }

        const sessionPath = herdrWorkSessionPath(deps.stateDir, input.workId);

        const inv = await readInventory();
        if (inv === "unknown") {
          return { status: "unknown", reason: "inventory_unavailable" };
        }

        const existingHandle = readHandle(db, input.workId);
        const bound = findBoundTerminal(inv.terminals, terminalName, existingHandle?.address ?? null);
        if (bound && bound.state === "live") {
          const boundSessionPath = existingHandle?.sessionPath ?? sessionPath;
          const effectiveRepoPath = existingHandle?.repoPath ?? input.repoPath;
          const state = existingHandle?.initialSendState ?? "pending";

          if (state === "sent" || input.objective.trim().length === 0) {
            upsertHandle(db, {
              workId: input.workId,
              terminalName,
              address: bound.address,
              sessionPath: boundSessionPath,
              repoPath: effectiveRepoPath,
              initialSendState: "sent",
              updatedAt: now(),
            });
            return {
              status: "rebound",
              workId: input.workId,
              address: bound.address,
              terminalName,
              sessionPath: boundSessionPath,
            };
          }

          if (hasMatchingUserObjective(boundSessionPath, input.objective)) {
            upsertHandle(db, {
              workId: input.workId,
              terminalName,
              address: bound.address,
              sessionPath: boundSessionPath,
              repoPath: effectiveRepoPath,
              initialSendState: "sent",
              updatedAt: now(),
            });
            return {
              status: "rebound",
              workId: input.workId,
              address: bound.address,
              terminalName,
              sessionPath: boundSessionPath,
            };
          }

          if (state === "unknown" && bound.status === "working") {
            upsertHandle(db, {
              workId: input.workId,
              terminalName,
              address: bound.address,
              sessionPath: boundSessionPath,
              repoPath: effectiveRepoPath,
              initialSendState: "unknown",
              updatedAt: now(),
            });
            return {
              status: "rebound",
              workId: input.workId,
              address: bound.address,
              terminalName,
              sessionPath: boundSessionPath,
            };
          }

          upsertHandle(db, {
            workId: input.workId,
            terminalName,
            address: bound.address,
            sessionPath: boundSessionPath,
            repoPath: effectiveRepoPath,
            initialSendState: "unknown",
            updatedAt: now(),
          });
          await deps.hcExec(["send", bound.address, input.objective]);
          db.prepare(
            `UPDATE herdr_work_handles SET initial_send_state = 'sent', updated_at = ? WHERE work_id = ?`,
          ).run(now(), input.workId);

          return {
            status: "rebound",
            workId: input.workId,
            address: bound.address,
            terminalName,
            sessionPath: boundSessionPath,
          };
        }

        const effectiveSessionPath = existingHandle?.sessionPath ?? sessionPath;
        const address = await spawnPiTerminal({
          workId: input.workId,
          intent: "herdr_work_start",
          terminalName,
          repoPath: input.repoPath,
          sessionPath: effectiveSessionPath,
        });

        const hasObjective = input.objective.trim().length > 0;
        upsertHandle(db, {
          workId: input.workId,
          terminalName,
          address,
          sessionPath: effectiveSessionPath,
          repoPath: input.repoPath,
          initialSendState: hasObjective ? "pending" : "sent",
          updatedAt: now(),
        });

        if (hasObjective) {
          db.prepare(
            `UPDATE herdr_work_handles SET initial_send_state = 'unknown', updated_at = ? WHERE work_id = ?`,
          ).run(now(), input.workId);
          await deps.hcExec(["send", address, input.objective]);
          db.prepare(
            `UPDATE herdr_work_handles SET initial_send_state = 'sent', updated_at = ? WHERE work_id = ?`,
          ).run(now(), input.workId);
        }

        return {
          status: "started",
          workId: input.workId,
          address,
          terminalName,
          sessionPath: effectiveSessionPath,
        };
      });
    },

    async sendWork(input) {
      return locks.withWorkLock(input.workId, async () => {
        const work = deps.store.getWorkIndex(input.workId);
        if (!work) {
          return { status: "not_found", workId: input.workId };
        }
        if (work.disposition !== null) {
          return {
            outcome: "ignored_terminal",
            disposition: work.disposition,
            localHandlesReaped: false,
          };
        }

        const handle = readHandle(db, input.workId);
        if (!handle) {
          return { status: "not_found", workId: input.workId };
        }

        const inv = await readInventory();
        if (inv === "unknown") {
          return { status: "unknown", reason: "inventory_unavailable" };
        }

        const bound = findBoundTerminal(inv.terminals, handle.terminalName, handle.address);
        if (bound && bound.state === "live") {
          await deps.hcExec(["send", bound.address, input.text]);
          if (bound.address !== handle.address) {
            upsertHandle(db, {
              workId: input.workId,
              terminalName: handle.terminalName,
              address: bound.address,
              sessionPath: handle.sessionPath,
              repoPath: handle.repoPath,
              updatedAt: now(),
            });
          }
          return {
            status: "sent",
            workId: input.workId,
            address: bound.address,
            respawned: false,
          };
        }

        const safeSessionPath = herdrWorkSessionPath(deps.stateDir, input.workId);
        const newAddress = await spawnPiTerminal({
          workId: input.workId,
          intent: "herdr_work_respawn",
          terminalName: handle.terminalName,
          repoPath: handle.repoPath,
          sessionPath: safeSessionPath,
        });

        upsertHandle(db, {
          workId: input.workId,
          terminalName: handle.terminalName,
          address: newAddress,
          sessionPath: safeSessionPath,
          repoPath: handle.repoPath,
          updatedAt: now(),
        });

        await deps.hcExec(["send", newAddress, input.text]);

        return {
          status: "sent",
          workId: input.workId,
          address: newAddress,
          respawned: true,
        };
      });
    },

    async reconcileWork(workId) {
      return reconcileLocks.withWorkLock(workId, async () => {
        const snapshot = await locks.withWorkLock(workId, async (): Promise<
          | { kind: "immediate"; result: ReconcileWorkResult }
          | {
            kind: "blocked";
            address: LocalTerminalAddress;
            turn: AssistantTurn | null;
            lastBlockedEntryId: string | null;
          }
          | {
            kind: "result";
            state: "idle" | "done" | "finished";
            address: LocalTerminalAddress;
            turn: AssistantTurn | null;
            lastDeliveredEntryId: string | null;
          }
        > => {
          const work = deps.store.getWorkIndex(workId);
          if (!work) {
            return { kind: "immediate", result: { state: "absent", sessionPath: null } };
          }
          if (work.disposition !== null) {
            return { kind: "immediate", result: { state: "terminal", disposition: work.disposition } };
          }

          const handle = readHandle(db, workId);
          if (!handle) {
            return { kind: "immediate", result: { state: "absent", sessionPath: null } };
          }

          const inv = await readInventory();
          if (inv === "unknown") {
            return { kind: "immediate", result: { state: "unknown" } };
          }

          const bound = findBoundTerminal(inv.terminals, handle.terminalName, handle.address);
          if (!bound) {
            return { kind: "immediate", result: { state: "absent", sessionPath: handle.sessionPath } };
          }

          if (bound.state === "live") {
            if (bound.status === "working") {
              return {
                kind: "immediate",
                result: { state: "working", address: bound.address, turn: bound.turn },
              };
            }
            if (bound.status === "blocked") {
              const turn = extractLatestAssistantTurn(handle.sessionPath);
              return {
                kind: "blocked",
                address: bound.address,
                turn,
                lastBlockedEntryId: handle.lastBlockedEntryId,
              };
            }
            if (bound.status === "error") {
              return {
                kind: "immediate",
                result: { state: "error", address: bound.address, exitCode: bound.exit_code ?? null },
              };
            }
            // idle, done, or unspecified live status
            const turn = extractLatestAssistantTurn(handle.sessionPath);
            return {
              kind: "result",
              state: bound.status === "done" ? "done" : "idle",
              address: bound.address,
              turn,
              lastDeliveredEntryId: handle.lastDeliveredEntryId,
            };
          }

          // finished terminal
          if (bound.exit_code !== undefined && bound.exit_code !== 0) {
            return {
              kind: "immediate",
              result: { state: "error", address: bound.address, exitCode: bound.exit_code },
            };
          }

          const turn = extractLatestAssistantTurn(handle.sessionPath);
          return {
            kind: "result",
            state: "finished",
            address: bound.address,
            turn,
            lastDeliveredEntryId: handle.lastDeliveredEntryId,
          };
        });

        if (snapshot.kind === "immediate") {
          return snapshot.result;
        }

        if (snapshot.kind === "blocked") {
          const { turn, address } = snapshot;
          const latestWork = deps.store.getWorkIndex(workId);
          if (latestWork && latestWork.disposition !== null) {
            return { state: "terminal", disposition: latestWork.disposition };
          }
          const latestHandle = readHandle(db, workId);
          const lastBlockedEntryId = latestHandle?.lastBlockedEntryId ?? snapshot.lastBlockedEntryId;
          if (turn && turn.entryId !== lastBlockedEntryId && deps.onBlocked) {
            await deps.onBlocked({ workId, question: turn.text, gateKey: turn.entryId });
            await locks.withWorkLock(workId, async () => {
              db.prepare(
                `UPDATE herdr_work_handles SET last_blocked_entry_id = ?, updated_at = ? WHERE work_id = ?`,
              ).run(turn.entryId, now(), workId);
            });
          }
          return {
            state: "blocked",
            address,
            question: turn?.text ?? null,
            gateKey: turn?.entryId ?? null,
          };
        }

        const { state, turn, address } = snapshot;
        const latestWork = deps.store.getWorkIndex(workId);
        if (latestWork && latestWork.disposition !== null) {
          return { state: "terminal", disposition: latestWork.disposition };
        }
        const latestHandle = readHandle(db, workId);
        const lastDeliveredEntryId = latestHandle?.lastDeliveredEntryId ?? snapshot.lastDeliveredEntryId;
        if (turn && turn.entryId !== lastDeliveredEntryId && deps.onResult) {
          await deps.onResult({ workId, summary: turn.text, reportKey: turn.entryId });
          await locks.withWorkLock(workId, async () => {
            db.prepare(
              `UPDATE herdr_work_handles SET last_delivered_entry_id = ?, updated_at = ? WHERE work_id = ?`,
            ).run(turn.entryId, now(), workId);
          });
          return {
            state: "completed_turn",
            address,
            summary: turn.text,
            reportKey: turn.entryId,
          };
        }
        return {
          state,
          address,
          summary: turn?.text ?? null,
          reportKey: turn?.entryId ?? null,
        };
      });
    },

    async stopWork(input) {
      const committed = await locks.withWorkLock(input.workId, async (): Promise<
        | { kind: "done"; result: StopWorkResult }
        | { kind: "committed"; handle: HerdrWorkHandle | undefined }
      > => {
        const work = deps.store.getWorkIndex(input.workId);
        if (!work) {
          return { kind: "done", result: { outcome: "not_found" } };
        }
        if (work.disposition !== null) {
          if (work.disposition === input.disposition) {
            return {
              kind: "done",
              result: {
                outcome: "already_terminal",
                disposition: work.disposition,
                localHandlesReaped: false,
              },
            };
          }
          return {
            kind: "done",
            result: {
              outcome: "disposition_conflict",
              disposition: work.disposition,
            },
          };
        }

        deps.store.setWorkDisposition(input.workId, input.disposition);
        const handle = readHandle(db, input.workId);
        return { kind: "committed", handle };
      });

      if (committed.kind === "done") {
        return committed.result;
      }

      if (input.disposition === "handed_off") {
        return {
          outcome: "committed_terminal",
          disposition: "handed_off",
          localHandlesReaped: false,
        };
      }

      const handle = committed.handle;
      if (!handle || !handle.address) {
        return {
          outcome: "committed_terminal",
          disposition: "stopped",
          localHandlesReaped: false,
          reason: "no_bound_terminal",
        };
      }

      const inv = await readInventory();
      if (inv === "unknown") {
        return {
          outcome: "committed_terminal",
          disposition: "stopped",
          localHandlesReaped: false,
          reason: "inventory_unknown",
        };
      }

      const terminal = inv.terminals.find((t) => t.address === handle.address);
      if (!terminal) {
        return {
          outcome: "committed_terminal",
          disposition: "stopped",
          localHandlesReaped: false,
          reason: inv.complete ? "already_absent" : "inventory_incomplete",
        };
      }

      if (terminal.name !== handle.terminalName) {
        return {
          outcome: "committed_terminal",
          disposition: "stopped",
          localHandlesReaped: false,
          reason: "ownership_mismatch",
        };
      }

      if (terminal.state === "live") {
        await deps.hcExec(["kill", handle.address]);
      }
      await deps.hcExec(["rm", handle.address]);

      return {
        outcome: "committed_terminal",
        disposition: "stopped",
        localHandlesReaped: true,
      };
    },

    getHandle(workId) {
      return readHandle(db, workId) ?? null;
    },

    listActiveHandles() {
      const rows = db.prepare(
        `SELECT h.work_id, h.terminal_name, h.address, h.session_path, h.repo_path,
                h.initial_send_state, h.last_delivered_entry_id, h.last_blocked_entry_id, h.updated_at
         FROM herdr_work_handles h
         INNER JOIN work_index w ON w.work_id = h.work_id
         WHERE w.disposition IS NULL
         ORDER BY h.updated_at ASC, h.work_id ASC`,
      ).all() as Record<string, unknown>[];
      return rows.map(rowToHandle);
    },
  };
}
