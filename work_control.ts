import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, relative } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { DurableStore } from "./durable_store.ts";
import type {
  EffectRecord,
  HumanGateVerbatim,
  WorkIndexRecord,
  WorkTerminalDisposition,
} from "./durable_v2_types.ts";
import { resolveWorkspaceReadPath } from "./durable_worktree.ts";
import { stableKey } from "./durable_v2_types.ts";

export type WorkKey = string;

export function workKey(repository: string, target: string | null, objective: string): WorkKey {
  return stableKey("work", repository.toLowerCase(), target ?? stableKey("objective", objective));
}

function normalizeCanonical(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : normalizeCanonical(item)));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== undefined) out[key] = normalizeCanonical(child);
  }
  return out;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeCanonical(value));
}

export function gatePayloadHash(verbatim: HumanGateVerbatim): string {
  return createHash("sha256").update(canonicalJson(verbatim), "utf8").digest("hex");
}

export function canonicalPayloadSummary(intent: string, payload: unknown): string {
  const raw = canonicalJson({ intent, payload });
  return raw.length <= 512 ? raw : `${raw.slice(0, 440)}#${createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16)}`;
}

export type GateOutcome =
  | "delivered"
  | "duplicate"
  | "invalid"
  | "closed"
  | "not_found"
  | "ignored_terminal"
  | "unauthorized";

export type StopOutcome =
  | {
    outcome: "committed_terminal" | "already_terminal";
    disposition: WorkTerminalDisposition;
    already: boolean;
    localHandlesReaped: false;
    recoveryApprovalsCreated: 0;
  }
  | {
    outcome: "reconcile_required";
    disposition: WorkTerminalDisposition;
    unknownEffectIds: readonly string[];
    localHandlesReaped: false;
    recoveryApprovalsCreated: 0;
  }
  | {
    outcome: "disposition_conflict";
    disposition: WorkTerminalDisposition;
  }
  | {
    outcome: "not_found";
  };

export interface WorkLockManager {
  withWorkLock<T>(key: WorkKey, fn: () => Promise<T>): Promise<T>;
}

export function createWorkLockManager(): WorkLockManager {
  const tails = new Map<WorkKey, Promise<void>>();
  return {
    async withWorkLock<T>(key: WorkKey, fn: () => Promise<T>): Promise<T> {
      const prev = tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = prev.then(() => next, () => next);
      tails.set(key, tail);
      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (tails.get(key) === tail) tails.delete(key);
      }
    },
  };
}

function rowToWorkIndex(row: Record<string, unknown> | undefined): WorkIndexRecord | undefined {
  if (!row) return undefined;
  return {
    workId: String(row.work_id),
    repository: String(row.repository),
    target: row.target === null ? null : String(row.target),
    anchorTaskId: String(row.anchor_task_id),
    childConversationId: String(row.child_conversation_id),
    discordScopeId: String(row.discord_scope_id),
    disposition: row.disposition === null ? null : (String(row.disposition) as WorkTerminalDisposition),
  };
}

function rowToEffect(row: Record<string, unknown>): EffectRecord {
  return {
    effectId: String(row.effect_id),
    workId: String(row.work_id),
    intent: String(row.intent),
    canonicalPayloadSummary: String(row.canonical_payload_summary),
    approvalRef: row.approval_ref === null ? null : String(row.approval_ref),
    remoteReceipt: row.remote_receipt === null ? null : String(row.remote_receipt),
    settlement: String(row.settlement) as EffectRecord["settlement"],
  };
}

export function getWorkIndexByChild(store: DurableStore, childConversationId: string): WorkIndexRecord | undefined {
  const row = store.events.db.prepare(
    `SELECT work_id, repository, target, anchor_task_id, child_conversation_id, discord_scope_id, disposition
     FROM work_index WHERE child_conversation_id = ? LIMIT 1`,
  ).get(childConversationId) as Record<string, unknown> | undefined;
  return rowToWorkIndex(row);
}

export function findWorkIndexByTarget(
  store: DurableStore,
  repository: string,
  target: string,
  discordScopeId?: string,
): WorkIndexRecord | undefined {
  const normalizedRepo = repository.toLowerCase();
  const row = discordScopeId
    ? (store.events.db.prepare(
      `SELECT work_id, repository, target, anchor_task_id, child_conversation_id, discord_scope_id, disposition
       FROM work_index WHERE repository = ? AND target = ? AND discord_scope_id = ? ORDER BY rowid DESC LIMIT 1`,
    ).get(normalizedRepo, target, discordScopeId) as Record<string, unknown> | undefined)
    : (store.events.db.prepare(
      `SELECT work_id, repository, target, anchor_task_id, child_conversation_id, discord_scope_id, disposition
       FROM work_index WHERE repository = ? AND target = ? ORDER BY rowid DESC LIMIT 1`,
    ).get(normalizedRepo, target) as Record<string, unknown> | undefined);
  return rowToWorkIndex(row);
}

export function listActiveWorksForScope(store: DurableStore, discordScopeId: string): WorkIndexRecord[] {
  const rows = store.events.db.prepare(
    `SELECT work_id, repository, target, anchor_task_id, child_conversation_id, discord_scope_id, disposition
     FROM work_index WHERE discord_scope_id = ? AND disposition IS NULL ORDER BY rowid ASC`,
  ).all(discordScopeId) as Record<string, unknown>[];
  return rows.map((row) => rowToWorkIndex(row)!);
}

export function listWorksForScope(store: DurableStore, discordScopeId: string): WorkIndexRecord[] {
  const rows = store.events.db.prepare(
    `SELECT work_id, repository, target, anchor_task_id, child_conversation_id, discord_scope_id, disposition
     FROM work_index WHERE discord_scope_id = ? ORDER BY rowid ASC`,
  ).all(discordScopeId) as Record<string, unknown>[];
  return rows.map((row) => rowToWorkIndex(row)!);
}

export function listOpenOrUnknownEffects(store: DurableStore, workId?: string): EffectRecord[] {
  const rows = workId
    ? (store.events.db.prepare(
      `SELECT effect_id, work_id, intent, canonical_payload_summary, approval_ref, remote_receipt, settlement
       FROM effects WHERE work_id = ? AND settlement IN ('open', 'unknown') ORDER BY effect_id`,
    ).all(workId) as Record<string, unknown>[])
    : (store.events.db.prepare(
      `SELECT effect_id, work_id, intent, canonical_payload_summary, approval_ref, remote_receipt, settlement
       FROM effects WHERE settlement IN ('open', 'unknown') ORDER BY effect_id`,
    ).all() as Record<string, unknown>[]);
  return rows.map(rowToEffect);
}

export async function stopWorkControl(
  deps: {
    store: DurableStore;
    locks: WorkLockManager;
    abortConversation: (conversationId: string, ctx: Context) => Promise<void>;
    onQueueCleanup?: (work: WorkIndexRecord, reason: string) => void | Promise<void>;
  },
  input: {
    workId: string;
    disposition: WorkTerminalDisposition;
    reason: string;
    ctx: Context;
  },
): Promise<StopOutcome> {
  const locked = await deps.locks.withWorkLock(input.workId, async () => {
    const existing = deps.store.getWorkIndex(input.workId);
    if (!existing) return { early: { outcome: "not_found" } as StopOutcome };
    if (existing.disposition !== null) {
      if (existing.disposition === input.disposition) {
        return {
          early: {
            outcome: "already_terminal",
            disposition: existing.disposition,
            already: true,
            localHandlesReaped: false,
            recoveryApprovalsCreated: 0,
          } as StopOutcome,
        };
      }
      return {
        early: {
          outcome: "disposition_conflict",
          disposition: existing.disposition,
        } as StopOutcome,
      };
    }

    const unknownEffectIds = deps.store
      .listWorkEffects(input.workId)
      .filter((effect) => effect.settlement === "unknown")
      .map((effect) => effect.effectId);

    // P3 frozen invariant: commit terminal disposition in WorkIndex BEFORE calling conv.abort(ctx).
    // Release the work lock before aborting the conversation so in-flight afterRun hooks cannot deadlock.
    const updated = deps.store.setWorkDisposition(input.workId, input.disposition);
    return { updated, unknownEffectIds };
  });

  if ("early" in locked && locked.early) {
    return locked.early;
  }

  const { updated, unknownEffectIds } = locked;
  await deps.abortConversation(updated.childConversationId, input.ctx);

  if (input.disposition === "stopped") {
    await deps.onQueueCleanup?.(updated, input.reason);
  }

  if (unknownEffectIds.length > 0) {
    return {
      outcome: "reconcile_required",
      disposition: input.disposition,
      unknownEffectIds,
      localHandlesReaped: false,
      recoveryApprovalsCreated: 0,
    };
  }

  return {
    outcome: "committed_terminal",
    disposition: input.disposition,
    already: false,
    localHandlesReaped: false,
    recoveryApprovalsCreated: 0,
  };
}

export type ReconcileResult =
  | { status: "found"; remoteReceipt: string }
  | { status: "absent" | "unknown" };

export async function reconcileWorkEffects(
  store: DurableStore,
  reconcileFn: (effect: EffectRecord) => Promise<ReconcileResult>,
  workId?: string,
): Promise<{ checked: number; reconciled: number; stillUnknown: number; open: number }> {
  const pending = listOpenOrUnknownEffects(store, workId);
  let reconciled = 0;
  let stillUnknown = 0;
  let open = 0;
  for (const effect of pending) {
    if (effect.settlement === "open") {
      open += 1;
      continue;
    }
    const result = await reconcileFn(effect);
    if (result.status === "found") {
      store.recordWorkEffectReceipt(effect.effectId, result.remoteReceipt);
      reconciled += 1;
    } else {
      stillUnknown += 1;
    }
  }
  return { checked: pending.length, reconciled, stillUnknown, open };
}

function isSensitiveSettingsFilename(filePath: string): boolean {
  return /^settings[^/]*\.json$/i.test(basename(filePath));
}

export function readWorkspaceFile(
  workspaceRoot: string,
  inputPath: string,
  options: { offset?: number; limit?: number } = {},
): { path: string; totalLines: number; content: string } {
  const resolved = resolveWorkspaceReadPath(workspaceRoot, inputPath);
  if (isSensitiveSettingsFilename(resolved)) throw new Error("sensitive_file_blocked");
  const stat = statSync(resolved);
  if (!stat.isFile()) throw new Error("not_a_file");
  if (stat.size > 512 * 1024) throw new Error("file_too_large");
  const raw = readFileSync(resolved, "utf8");
  const lines = raw.split(/\r?\n/);
  const offset = Math.max(1, options.offset ?? 1);
  const limit = Math.min(500, Math.max(1, options.limit ?? 200));
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  return {
    path: relative(resolveWorkspaceReadPath(workspaceRoot, "."), resolved) || ".",
    totalLines: lines.length,
    content: slice.join("\n"),
  };
}

export function listWorkspaceDir(
  workspaceRoot: string,
  inputPath = ".",
): { path: string; entries: { name: string; kind: "file" | "dir" | "other" }[] } {
  const canonicalRoot = resolveWorkspaceReadPath(workspaceRoot, ".");
  const resolved = resolveWorkspaceReadPath(workspaceRoot, inputPath);
  const stat = statSync(resolved);
  if (!stat.isDirectory()) throw new Error("not_a_directory");
  const entries = readdirSync(resolved, { withFileTypes: true })
    .filter((entry) => !isSensitiveSettingsFilename(entry.name) && entry.name !== ".git" && entry.name !== "node_modules")
    .map((entry) => {
      const kind: "file" | "dir" | "other" = entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other";
      return { name: entry.name, kind };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    path: relative(canonicalRoot, resolved) || ".",
    entries,
  };
}

export function searchWorkspaceText(
  workspaceRoot: string,
  pattern: string,
  options: { path?: string; maxMatches?: number } = {},
): { matches: { path: string; line: number; text: string }[] } {
  if (!pattern) throw new Error("empty_search_pattern");
  const canonicalRoot = resolveWorkspaceReadPath(workspaceRoot, ".");
  const start = resolveWorkspaceReadPath(workspaceRoot, options.path ?? ".");
  const maxMatches = Math.min(200, Math.max(1, options.maxMatches ?? 50));
  const matches: { path: string; line: number; text: string }[] = [];

  function walk(dir: string): void {
    if (matches.length >= maxMatches) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (matches.length >= maxMatches) break;
      if (entry.name === ".git" || entry.name === "node_modules" || isSensitiveSettingsFilename(entry.name)) continue;
      const candidate = `${dir}/${entry.name}`;
      const lstat = lstatSync(candidate, { throwIfNoEntry: false });
      if (!lstat || lstat.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(candidate);
      } else if (entry.isFile() && lstat.size <= 256 * 1024) {
        const text = readFileSync(candidate, "utf8");
        if (text.includes("\0")) continue;
        const rel = relative(canonicalRoot, candidate);
        const lines = text.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx += 1) {
          if (lines[idx].includes(pattern)) {
            matches.push({ path: rel, line: idx + 1, text: lines[idx].slice(0, 300) });
            if (matches.length >= maxMatches) break;
          }
        }
      }
    }
  }

  const startStat = statSync(start);
  if (startStat.isFile()) {
    if (!isSensitiveSettingsFilename(start)) {
      const text = readFileSync(start, "utf8");
      const rel = relative(canonicalRoot, start);
      const lines = text.split(/\r?\n/);
      for (let idx = 0; idx < lines.length && matches.length < maxMatches; idx += 1) {
        if (lines[idx].includes(pattern)) {
          matches.push({ path: rel, line: idx + 1, text: lines[idx].slice(0, 300) });
        }
      }
    }
  } else if (startStat.isDirectory()) {
    walk(start);
  }
  return { matches };
}
