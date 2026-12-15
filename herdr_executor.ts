import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CloseActor, CloseDisposition, ControlStore, DeliveryReadiness, LinkedObject, FrictionKind, GateDetails, GateOption, GateRecord, LeaseStatus, PendingResume, WorkRecord, WorkStepRecord } from "./control_store.ts";
import { getLocalHerdrTerminal, herdrTerminalName, isLocalTerminalAddress, isPiIdleTerminal, listLocalHerdrInventory, localTerminalOccupiesWorkspace, workspaceTerminalOccupancy, type LocalInventoryResult, type LocalTerminal, type LocalTerminalAddress } from "./herdr_inventory.ts";
import { gitWorktrees, inspectCleanliness, type WorktreeCleanliness, type WorktreeCleanupResult } from "./durable_worktree.ts";
import type { PolicyProvider, RepoPolicy } from "./policy_provider.ts";
import { deliveryReadinessValues, isTerminalWorkStatus } from "./control_store.ts";
import { redactOutbound } from "./text_redact.ts";
import { runtimeLog } from "./runtime_log.ts";

export type { LeaseStatus, WorkStatus } from "./control_store.ts";

// ----- worktree isolation -----

/** The slice of durable_worktree.ts the executor relies on; tests inject an in-memory fake. */
export interface WorktreePort {
  path(repoRoot: string, baseBranch: string | null, workId: string): string;
  ensure(repoRoot: string, baseBranch: string | null, workId: string, workspace: string): Promise<void>;
  cleanup(repoRoot: string, baseBranch: string | null, workId: string, workspace: string): Promise<WorktreeCleanupResult>;
  inspectCleanliness?(repoRoot: string, baseBranch: string | null, worktreePath: string, onAheadCount?: (count: number) => void): Promise<WorktreeCleanliness>;
}

/** A Bot-owned branch per work: never `main`, never the registered checkout. */
export function worktreeBranch(workId: string): string {
  return `durable/${createHash("sha256").update(workId, "utf8").digest("hex").slice(0, 12)}`;
}

export function gitWorktreePort(trustedRoots: readonly string[], options: Parameters<typeof gitWorktrees>[1] = {}): WorktreePort {
  const provider = gitWorktrees(trustedRoots, options);
  const asWorkflow = (repoRoot: string, baseBranch: string | null) => ({ repoRoot, baseBranch: baseBranch ?? undefined, version: 2 } as never);
  return {
    path: (repoRoot, baseBranch, workId) => provider.path(asWorkflow(repoRoot, baseBranch), createHash("sha256").update(workId, "utf8").digest("hex")),
    ensure: async (repoRoot, baseBranch, workId, workspace) =>
      provider.ensure(asWorkflow(repoRoot, baseBranch), createHash("sha256").update(workId, "utf8").digest("hex"), workspace, true),
    cleanup: async (repoRoot, baseBranch, workId, workspace) =>
      provider.cleanup!(asWorkflow(repoRoot, baseBranch), createHash("sha256").update(workId, "utf8").digest("hex"), workspace),
    inspectCleanliness: (repoRoot, baseBranch, worktreePath, onAheadCount) => inspectCleanliness(repoRoot, baseBranch, worktreePath, { trustedRoots, onAheadCount }),
  };
}

// ----- receipt contract -----

export type ReceiptStatus = "completed" | "blocked" | "failed";

export interface WorkReceiptGate extends GateDetails {
  kind: string;
  title: string;
  payload: string | Record<string, unknown>;
  options?: readonly GateOption[];
}

/** The only completion contract. The Bot never infers an outcome from a transcript when this file is absent. */
export interface WorkReceipt {
  version: 1;
  workId: string;
  status: ReceiptStatus;
  summary: string;
  artifacts?: readonly string[];
  /** Present on a blocked receipt. Validate with validateReceiptGate before opening a gate. */
  gate?: unknown;
  updatedAt?: string;
}

export const receiptLimits = { summary: 8_000, title: 200, payload: 4_000, artifacts: 50, options: 25, kind: /^[a-z][a-z0-9_-]{0,31}$/ } as const;

export type StepReceipt = Omit<WorkReceipt, "version"> & { stepSeq: number } & (
  | { version: 2 }
  | { version: 3; deliveryReadiness: DeliveryReadiness; pendingActions: string[]; linkedObjects?: LinkedObject[] }
);

export type ReceiptParseResult = { ok: true; receipt: WorkReceipt } | { ok: false; error: string };
export type StepReceiptParseResult = { ok: true; receipt: StepReceipt } | { ok: false; error: string };
export type ReceiptGateCheck = { ok: true; gate: WorkReceiptGate } | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseWorkReceipt(text: string, workId: string): ReceiptParseResult {
  return parseReceipt(text, workId);
}

export function parseStepReceipt(text: string, workId: string, expectedStepSeq: number): StepReceiptParseResult {
  return parseReceipt(text, workId, expectedStepSeq);
}

function parseReceipt(text: string, workId: string): ReceiptParseResult;
function parseReceipt(text: string, workId: string, stepSeq: number): StepReceiptParseResult;
function parseReceipt(text: string, workId: string, stepSeq?: number): ReceiptParseResult | StepReceiptParseResult {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { ok: false, error: "receipt_invalid_json" }; }
  if (!isPlainObject(parsed)) return { ok: false, error: "receipt_not_an_object" };
  if (stepSeq === undefined ? parsed.version !== 1 : parsed.version !== 2 && parsed.version !== 3) return { ok: false, error: "receipt_unsupported_version" };
  if (parsed.workId !== workId) return { ok: false, error: "receipt_work_id_mismatch" };
  if (stepSeq !== undefined && (!Number.isSafeInteger(stepSeq) || stepSeq < 1 || parsed.stepSeq !== stepSeq)) {
    return { ok: false, error: "receipt_step_seq_mismatch" };
  }
  if (parsed.status !== "completed" && parsed.status !== "blocked" && parsed.status !== "failed") return { ok: false, error: "receipt_invalid_status" };
  if (typeof parsed.summary !== "string" || parsed.summary.length > receiptLimits.summary) return { ok: false, error: "receipt_invalid_summary" };
  if (parsed.artifacts !== undefined && (!Array.isArray(parsed.artifacts) || parsed.artifacts.length > receiptLimits.artifacts ||
    !parsed.artifacts.every(item => typeof item === "string" && item.length <= 500))) return { ok: false, error: "receipt_invalid_artifacts" };
  if (parsed.updatedAt !== undefined && typeof parsed.updatedAt !== "string") return { ok: false, error: "receipt_invalid_updated_at" };
  const receipt: WorkReceipt = { version: 1, workId, status: parsed.status, summary: parsed.summary };
  if (parsed.artifacts) receipt.artifacts = [...parsed.artifacts as string[]];
  if (parsed.gate !== undefined) receipt.gate = parsed.gate;
  if (typeof parsed.updatedAt === "string") receipt.updatedAt = parsed.updatedAt;
  if (stepSeq === undefined) return { ok: true, receipt };
  if (parsed.version === 2) return { ok: true, receipt: { ...receipt, version: 2, stepSeq } };
  const { deliveryReadiness, pendingActions, linkedObjects } = parsed;
  if (!deliveryReadinessValues.some(value => value === deliveryReadiness)) return { ok: false, error: "receipt_invalid_readiness" };
  if (!Array.isArray(pendingActions) || pendingActions.length > 50 ||
      !pendingActions.every(item => typeof item === "string" && item.trim() && item.length <= 500)) {
    return { ok: false, error: "receipt_invalid_pending_actions" };
  }
  if (linkedObjects !== undefined && (!Array.isArray(linkedObjects) || linkedObjects.length > 50 || !linkedObjects.every(item =>
    isPlainObject(item) && (item.kind === "issue" || item.kind === "pull_request") && typeof item.number === "number" &&
    Number.isSafeInteger(item.number) && item.number > 0 && typeof item.relation === "string" && item.relation.trim() && item.relation.length <= 100))) {
    return { ok: false, error: "receipt_invalid_linked_objects" };
  }
  return { ok: true, receipt: { ...receipt, version: 3, stepSeq, deliveryReadiness: deliveryReadiness as DeliveryReadiness, pendingActions,
    ...(linkedObjects && { linkedObjects: linkedObjects.map(({ kind, number, relation }) => ({ kind, number, relation })) }) } };
}

/** A blocked receipt must carry a usable gate; anything else makes the Bot open a fallback alert instead. */
export function validateReceiptGate(value: unknown): ReceiptGateCheck {
  if (!isPlainObject(value)) return { ok: false, error: "receipt_invalid_gate" };
  if (typeof value.kind !== "string" || !receiptLimits.kind.test(value.kind)) return { ok: false, error: "receipt_invalid_gate_kind" };
  if (typeof value.title !== "string" || !value.title.trim() || value.title.length > receiptLimits.title) return { ok: false, error: "receipt_invalid_gate_title" };
  if (typeof value.payload === "string") {
    if (value.payload.length > receiptLimits.payload) return { ok: false, error: "receipt_invalid_gate_payload" };
  } else if (!isPlainObject(value.payload) || JSON.stringify(value.payload).length > receiptLimits.payload) return { ok: false, error: "receipt_invalid_gate_payload" };
  const fits = (field: unknown, limit: number) => field === undefined || (typeof field === "string" && field.length <= limit);
  if (!fits(value.background, 4000) || !fits(value.impact, 1500) || !fits(value.recommendation, 600) ||
      (value.refs !== undefined && (!Array.isArray(value.refs) || value.refs.length > 10 ||
        !value.refs.every(ref => typeof ref === "string" && ref.length <= 300)))) return { ok: false, error: "receipt_invalid_gate_details" };
  if (value.options !== undefined && (!Array.isArray(value.options) || value.options.length > receiptLimits.options ||
    !value.options.every(option => {
      const label = typeof option === "string" ? option : isPlainObject(option) && option.label;
      return typeof label === "string" && label.trim() && label.length <= 100 &&
        (typeof option === "string" || ((option.decision === "approved" || option.decision === "rejected") &&
          fits(option.description, 100) && fits(option.action, 300) && fits(option.tradeoff, 300)));
    }))) return { ok: false, error: "receipt_invalid_gate_options" };
  return { ok: true, gate: { kind: value.kind, title: value.title, payload: value.payload as WorkReceiptGate["payload"],
    ...(value.background !== undefined && { background: value.background as string }),
    ...(value.impact !== undefined && { impact: value.impact as string }),
    ...(value.recommendation !== undefined && { recommendation: value.recommendation as string }),
    ...(value.refs !== undefined && { refs: value.refs as string[] }),
    ...(value.options === undefined ? {} : { options: [...value.options as GateOption[]] }) } };
}

/** What the worker is told at launch. Paths are local to the Bot host and never leave it. */
interface TaskInput {
  mode?: WorkRecord["mode"];
  workId: string;
  objective: string;
  repo: string;
  worktreePath: string;
  branch: string;
  baseBranch: string | null;
  taskPath: string;
  receiptPath: string;
}

export function renderTask(input: TaskInput): string {
  return renderTaskFile(input);
}

type StepTarget = Pick<WorkStepRecord, "workId" | "stepSeq" | "contextPath" | "receiptPath">;

function stepContract({ workId, stepSeq, contextPath, receiptPath }: StepTarget): string {
  const prior = stepSeq === 1 ? "" : stepSeq === 2 ? " (receipts/step-1.json)"
    : ` (receipts/step-1.json through receipts/step-${stepSeq - 1}.json)`;
  return [
    `## Current step: workId=${workId} stepSeq=${stepSeq}`,
    `contextPath=${contextPath}`,
    `receiptPath=${receiptPath}`,
    "Reread task.md and the current step context at contextPath before acting.",
    `Prior receipts${prior} are read-only. Do not overwrite them. Never reuse a prior stepSeq or receipt path.`,
    "Report deliveryReadiness (local_unpushed, pushed_no_pr, pr_open or ready_to_close), pendingActions (string array) and optional linkedObjects.",
    "Use ready_to_close only for fully delivered work with no remaining actions, local edits or ahead commits.",
    `Publish only to receiptPath. Write v3 JSON with "stepSeq": ${stepSeq} to a temp file in the same directory, then atomically rename it to \`${receiptPath}\`. Stop if the target already exists.`,
  ].join("\n");
}

function stepPrompt(step: WorkStepRecord, taskPath: string): string {
  return `${step.intentRedacted}\n\nTask file: "${taskPath}". Work only inside the isolated worktree it names.\n\n${stepContract(step)}`;
}

export function renderStepTask(input: TaskInput & StepTarget): string {
  return renderTaskFile(input, input);
}

function renderTaskFile(input: TaskInput, step?: StepTarget): string {
  return [
    "# Work " + input.workId,
    "",
    ...(step ? [stepContract(step), ""] : []),
    "## Goal",
    "",
    input.objective,
    "",
    "## Repository context",
    "",
    `- Repository: \`${input.repo}\``,
    `- Isolated worktree (the ONLY directory you work in): \`${input.worktreePath}\``,
    `- Bot-owned branch: \`${input.branch}\`${input.baseBranch ? ` (based on \`${input.baseBranch}\`)` : ""}`,
    `- Task file: \`${input.taskPath}\``,
    "",
    "## Rules",
    "",
    "1. Work only inside the isolated worktree. Never touch the repository's main checkout or another worktree.",
    input.mode && input.mode !== "coding"
      ? `2. This is a read-only ${input.mode} task. Inspect the requested ref without switching branches. Do not change files, commit, push or publish. Report findings in the receipt.`
      : `2. Commit your changes on \`${input.branch}\`. Do not push, merge or open pull requests unless the goal says so.`,
    "3. Do not read or print credentials, settings files or secrets. Never put tokens, passwords or private keys in the receipt.",
    `4. The receipt file \`${input.receiptPath}\` is the ONLY completion contract. The Bot does not read your transcript for an outcome.`,
    "",
    "## Receipt contract",
    "",
    "Write exactly one JSON object to `" + input.receiptPath + "` when you are done, blocked or failing:",
    "",
    "```json",
    "{",
    `  "version": ${step ? 3 : 1},`,
    `  "workId": ${JSON.stringify(input.workId)},`,
    ...(step ? [`  "stepSeq": ${step.stepSeq},`,
      '  "deliveryReadiness": "local_unpushed" | "pushed_no_pr" | "pr_open" | "ready_to_close",',
      '  "pendingActions": ["remaining action, or use an empty array when complete"],',
      '  "linkedObjects": [{"kind":"issue" | "pull_request", "number": 1, "relation": "refs"}],'] : []),
    '  "status": "completed" | "blocked" | "failed",',
    '  "summary": "What you did, what changed, and anything the operator must know.",',
    '  "artifacts": ["optional list of files, commits or URLs you produced"],',
    '  "gate": { "kind": "approval", "title": "Short question", "payload": "What you need decided",',
    '    "background": "Why now", "impact": "Affected users and risks", "recommendation": "Preferred option and why", "refs": ["Evidence"],',
    '    "options": [{"label":"Approve","decision":"approved","description":"Proceed","action":"Apply change","tradeoff":"Migration required"},',
    '      {"label":"Reject","decision":"rejected","description":"Stop","action":"Keep current behavior","tradeoff":"Delay delivery"}] },',
    '  "updatedAt": "2026-01-01T00:00:00.000Z"',
    "}",
    "```",
    "",
    "- `completed`: the goal is achieved. Put a self-contained summary in `summary`.",
    "- `blocked`: you need a human decision. `gate` is REQUIRED: `kind` is a short lowercase identifier, `title` is one line,",
    "  `payload` is the question or draft. Use simple option labels such as Approve and Reject, or specify custom options as objects with `label` and `decision` (`approved` or `rejected`).",
    "  Include background (<=4000), impact and rollback risks (impact <=1500), recommendation (<=600, advisory only), and refs (<=10 links or artifacts of <=300 characters each).",
    "  For each option give a description (<=100), the concrete action (<=300) and its tradeoff (<=300). Only the operator can decide.",
    "  An omitted or malformed `gate` opens an alert gate.",
    "- `failed`: the goal cannot be achieved. Explain why in `summary`.",
    ...(step ? [] : ["- Write the receipt atomically (write a temp file in the same directory, then rename it over the target).",
      "- After a gate decision, write a new receipt when the work next settles."]),
    "",
  ].join("\n");
}

// ----- executor -----

export type WorktreeInspection = { worktreeState: WorktreeCleanliness; aheadCount?: number };
export interface WorkUpdateEvent {
  workId: string;
  status: LeaseStatus;
  summary: string | null;
  reason: string | null;
  stepSeq?: number;
  silent?: boolean;
  artifacts?: readonly string[];
}
export interface GateOpenedEvent { gate: GateRecord; work: WorkRecord }

export interface HerdrExecutorDeps {
  store: ControlStore;
  stateDir: string;
  policy: PolicyProvider;
  /** Runs a Herdr CLI command. Inventory is read through herdr_inventory.ts, never through this hook directly. */
  hcExec: (args: readonly string[]) => Promise<string>;
  worktrees?: WorktreePort;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  readyTimeoutMs?: number;
  readyPollMs?: number;
  missingReceiptGraceMs?: number;
  idleTtlMs?: number;
  archiveTtlMs?: number;
  onWorkUpdate?: (event: WorkUpdateEvent, inspection?: WorktreeInspection) => Promise<void> | void;
  onGateOpened?: (event: GateOpenedEvent) => Promise<void> | void;
}

export type TerminalWorkStatus = "stopped" | "handed_off";
export type CloseWorkDisposition = TerminalWorkStatus | "done";
export type HerdrStopOutcome = "killed" | "absent" | "unknown" | "ownership_mismatch" | "preserved";

export type StartResult =
  | { outcome: "started" | "rebound"; workId: string; address: LocalTerminalAddress; worktreePath: string }
  | { outcome: "ignored_terminal"; status: LeaseStatus }
  | { outcome: "pending"; workId: string; address: LocalTerminalAddress; reason: "pi_not_ready" }
  | { outcome: "unknown"; reason: "inventory_unavailable" }
  | { outcome: "failed"; workId: string; reason: string };

export type SendResult =
  | { outcome: "superseded" }
  | { outcome: "sent"; workId: string; address: LocalTerminalAddress; launched: boolean }
  | { outcome: "ignored_terminal"; status: LeaseStatus }
  | { outcome: "not_found" }
  | { outcome: "unknown"; reason: "inventory_unavailable" }
  | { outcome: "failed"; workId: string; reason: string };

export type DispatchStepResult = Exclude<SendResult, { outcome: "sent" | "superseded" }>
  | { outcome: "sent"; workId: string; stepSeq: number; address: LocalTerminalAddress; launched: boolean }
  | { outcome: "pending"; workId: string; stepSeq: number; address: LocalTerminalAddress; reason: "pi_not_ready" }
  | { outcome: "busy"; workId: string };

export interface DispatchStepInput { workId: string; intentRedacted: string; contextMarkdown: string }

export type InspectResult =
  | { state: "terminal" | "hibernated" | "idle_warm"; work: WorkRecord }
  | { state: "done" | "failed"; work: WorkRecord; reason: string | null }
  | { state: "blocked"; work: WorkRecord; gate: GateRecord }
  | { state: "running"; work: WorkRecord; address: LocalTerminalAddress; herdrStatus: string | null }
  | { state: "unknown"; workId: string };

export type StopResult =
  | ({ outcome: "confirmation_required"; workId: string; stepSeq: number; reason: string } & WorktreeInspection)
  | { outcome: "not_found" | "stale_step" }
  | { outcome: "already_terminal" | "disposition_conflict"; status: LeaseStatus }
  | { outcome: "committed_terminal"; work: WorkRecord; herdr: HerdrStopOutcome; worktree: WorktreeCleanupResult | null };

/** Real path of a directory that may not exist yet, so trust checks compare canonical forms. */
function canonicalDirectory(path: string) {
  const absolute = resolve(path);
  try { return realpathSync.native(absolute); } catch { /* Not created yet. */ }
  try { return join(realpathSync.native(dirname(absolute)), basename(absolute)); } catch { return absolute; }
}

export { herdrTerminalName } from "./herdr_inventory.ts";

export function buildHerdrPiCommand(piBin: string, sessionPath: string, execPath = process.execPath,
  options?: { envPath?: string; homeDir?: string }): string[] {
  const homeDir = options?.homeDir ?? homedir();
  const inheritedDirs = (options?.envPath ?? process.env.PATH ?? "").split(":");
  const dirs = [dirname(execPath)];
  if (isAbsolute(piBin)) dirs.push(dirname(piBin));
  if (homeDir) dirs.push(join(homeDir, ".pi", "agent", "bin"), join(homeDir, ".local", "bin"));
  dirs.push("/opt/homebrew/bin", "/opt/homebrew/sbin", ...inheritedDirs, "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin");
  const path = [...new Set(dirs.filter(isAbsolute))].join(":");
  return ["/usr/bin/env", `PATH=${path}`, piBin, "--session", sessionPath];
}

export function inspectPiSessionHeader(sessionPath: string, expectedWorktreePath?: string): { id: string; cwd: string } | null {
  let file: number | undefined;
  try {
    file = openSync(sessionPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(file).isFile()) return null;
    const buffer = Buffer.alloc(64 * 1024);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(file, buffer, length, buffer.length - length, null);
      const newline = buffer.subarray(length, length + count).indexOf(10);
      if (newline >= 0) { length += newline; break; }
      if (!count) break;
      length += count;
    }
    if (length === buffer.length) return null;
    const header: unknown = JSON.parse(buffer.toString("utf8", 0, length));
    if (!isPlainObject(header) || header.type !== "session" || typeof header.id !== "string" || !header.id.trim() ||
      typeof header.cwd !== "string" || !isAbsolute(header.cwd)) return null;
    if (expectedWorktreePath !== undefined && realpathSync.native(header.cwd) !== realpathSync.native(expectedWorktreePath)) return null;
    return { id: header.id, cwd: header.cwd };
  } catch { return null; }
  finally { if (file !== undefined) closeSync(file); }
}

function ensurePrivateDirectory(path: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("unsafe_work_dir");
  if (!stat) mkdirSync(path, { mode: 0o700 });
  return path;
}

function writePrivateFile(path: string, contents: string): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  const file = openSync(temp, "wx", 0o600);
  try {
    try { writeFileSync(file, contents); }
    finally { closeSync(file); }
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

interface LaunchMeta { sendState: "pending" | "unknown" | "sent" }
const launchKey = (workId: string) => `launch:${workId}`;
interface LeaseCloseMeta { disposition: CloseWorkDisposition; worktreeRemoved?: boolean; actor?: CloseActor; discard?: boolean }
function closeAudit(intent: LeaseCloseMeta) {
  const disposition: CloseDisposition | "stop_preserve" = intent.disposition === "done" ? "complete_clean" : intent.disposition === "handed_off" ? "handoff_preserve"
    : intent.discard ? "discard_unpushed" : "stop_preserve";
  return { ...(intent.actor ?? { actorId: "system", triggerSource: "auto" as const }), disposition };
}
const leaseCloseKey = (workId: string) => `lease_close:${workId}`;
const stepReadyKey = (workId: string, stepSeq: number) => `step_ready:${workId}:${stepSeq}`;
const terminalReboundKey = (workId: string) => `terminal_rebound:${workId}`;
const stepSendKey = (workId: string, seq: number) => `step_send:${workId}:${seq}`;
const receiptWatchKey = (workId: string, seq: number) => `receipt_watch:${workId}:${seq}`;
const receiptFingerprintKey = (workId: string) => `receipt_fp:${workId}`;
interface ReceiptWatch {
  quietSince?: number;
  reported?: boolean;
  correctionAttempted?: boolean;
  handoffAdvised?: boolean;
  sentAddress?: string;
}
type ValidStepReceipt = { kind: "valid"; receipt: StepReceipt; fingerprint: string };
type StepReceiptProbe = ValidStepReceipt | { kind: "missing" | "invalid" | "unsafe" };

/** Reads the last assistant message of a Pi session transcript. Diagnostic only; never a completion signal. */
export function readLatestAssistantText(sessionPath: string): string | null {
  const stat = lstatSync(sessionPath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > 16 * 1024 * 1024) return null;
  let latest: string | null = null;
  for (const line of readFileSync(sessionPath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!isPlainObject(entry)) continue;
    const message = isPlainObject(entry.message) ? entry.message : entry;
    if (message.role !== "assistant") continue;
    const text = typeof message.content === "string" ? message.content
      : Array.isArray(message.content) ? message.content.map(block => isPlainObject(block) && block.type === "text" && typeof block.text === "string" ? block.text : "").join("\n") : "";
    if (text.trim()) latest = text.trim();
  }
  return latest;
}

export class HerdrExecutor {
  private readonly deps: HerdrExecutorDeps;
  private readonly store: ControlStore;
  private worktrees: WorktreePort | undefined;

  constructor(deps: HerdrExecutorDeps) {
    if (!isAbsolute(deps.stateDir)) throw new Error("invalid_state_dir");
    this.deps = deps;
    this.store = deps.store;
    if (deps.worktrees) this.worktrees = deps.worktrees;
  }

  private port(): WorktreePort {
    this.worktrees ??= gitWorktreePort(this.deps.policy.current().trustedRoots);
    return this.worktrees;
  }

  private secrets() { return this.deps.policy.knownSecrets(); }

  private async readInventory(): Promise<LocalInventoryResult> {
    try { return await listLocalHerdrInventory(this.deps.hcExec); } catch { return "unknown"; }
  }

  private workDir(workId: string): string {
    return ensurePrivateDirectory(join(ensurePrivateDirectory(join(this.deps.stateDir, "works")), workId));
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  private hasTerminalCwd(work: WorkRecord, terminal: LocalTerminal): boolean {
    return !!work.worktreePath && !!terminal.cwd && isAbsolute(terminal.cwd) &&
      canonicalDirectory(terminal.cwd) === canonicalDirectory(work.worktreePath);
  }

  private async terminalStatus(work: WorkRecord, terminal: LocalTerminal): Promise<LocalTerminal> {
    if (terminal.state !== "live" || terminal.status !== undefined || !this.hasTerminalCwd(work, terminal)) return terminal;
    try {
      const detail = await getLocalHerdrTerminal(this.deps.hcExec, terminal.address);
      if (detail !== "unknown" && (!detail.name || detail.name === terminal.name) &&
        (!detail.cwd || this.hasTerminalCwd(work, detail))) return { ...terminal, ...detail, name: terminal.name, cwd: terminal.cwd, agent: detail.agent ?? terminal.agent };
    } catch { /* The next inventory can provide the status. */ }
    return terminal;
  }

  private async waitForPiIdle(work: WorkRecord, address: LocalTerminalAddress, allowDone = false): Promise<LocalTerminal | undefined> {
    const timeoutMs = this.deps.readyTimeoutMs ?? 15_000;
    const deadline = this.now() + timeoutMs;
    const pollMs = Math.max(1, this.deps.readyPollMs ?? 100);
    const timer = new AbortController();
    const timeout = sleep(timeoutMs, undefined, { signal: timer.signal }).catch(() => undefined);
    try {
      while (true) {
        const snapshot = await Promise.race([this.readInventory(), timeout]);
        if (snapshot === undefined) return;
        const terminal = this.findTerminal(snapshot, work);
        if (typeof terminal !== "string" && terminal.address === address) {
          const status = await Promise.race([this.terminalStatus(work, terminal), timeout]);
          if (!status) return;
          if (status.state === "finished" || this.now() <= deadline && this.hasTerminalCwd(work, status) && isPiIdleTerminal(status, { allowDone })) return status;
        }
        const remaining = deadline - this.now();
        if (remaining <= 0) return;
        const waited = await Promise.race([(this.deps.sleep ?? sleep)(Math.min(pollMs, remaining)).then(() => true), timeout]);
        if (!waited) return;
      }
    } finally { timer.abort(); }
  }

  private launchMeta(workId: string): LaunchMeta {
    const meta = this.store.getRuntimeMeta<Partial<LaunchMeta>>(launchKey(workId));
    return { sendState: "pending", ...meta };
  }

  private findTerminal(snapshot: LocalInventoryResult, work: WorkRecord): LocalTerminal | "absent" | "unknown" | "ownership_mismatch" {
    if (snapshot === "unknown" || !snapshot.complete) return "unknown";
    const name = herdrTerminalName(work.workId);
    const byName = snapshot.terminals.filter(terminal => terminal.name === name);
    const byAddress = snapshot.terminals.find(terminal => terminal.address === work.herdrAddress);
    if (byName.length > 1) return "ownership_mismatch";
    // Addresses can be reused after hc restarts. A different name is safe to ignore only outside our tree.
    if (byAddress && byAddress.name !== name && (!work.worktreePath ||
      workspaceTerminalOccupancy(work.worktreePath)({ state: "live", cwd: byAddress.cwd }) !== "clear")) return "ownership_mismatch";
    const terminal = byName[0];
    if (!terminal) return "absent";
    if (!this.hasTerminalCwd(work, terminal)) return "ownership_mismatch";
    return terminal;
  }

  private ownershipFriction(work: WorkRecord, reason: string) {
    const key = `ownership:${work.workId}`;
    if (this.store.getRuntimeMeta(key) === reason) return;
    this.store.atomic(() => {
      this.store.recordFriction({ kind: "watchdog_alert", workId: work.workId, repo: work.repo,
        summary: "Herdr ownership could not be confirmed; resources were preserved", details: { reason } });
      this.store.setRuntimeMeta(key, reason);
    });
  }

  private async notify(event: WorkUpdateEvent, inspection?: WorktreeInspection): Promise<void> {
    await this.deps.onWorkUpdate?.(event, inspection);
  }

  private async failWork(work: WorkRecord, reason: string, summary: string | null, friction: { kind: FrictionKind; summary: string; details?: Record<string, unknown> }): Promise<void> {
    const { workId } = work;
    const safeSummary = summary === null ? null : redactOutbound(summary, this.secrets()).slice(0, 1_500) || null;
    const stepSeq = work.consumedStepSeq < work.currentStepSeq ? work.consumedStepSeq + 1 : undefined;
    const updated = this.store.atomic(() => {
      if (stepSeq !== undefined && this.store.getWorkStep(workId, stepSeq)) {
        this.observeSessionId(work);
        this.store.settleWorkStep({ workId, stepSeq, outcomeStatus: "failed", deliveryState: "failed", summary: safeSummary });
        this.store.appendHandoffEvent({ channelId: work.channelId, repo: work.repo, workId, stepSeq,
          kind: "step_failed", payload: { summary: safeSummary, reason } });
        this.store.clearRuntimeMeta(stepSendKey(workId, stepSeq));
        this.store.clearRuntimeMeta(stepReadyKey(workId, stepSeq));
      }
      this.clearReceiptTracking(work);
      this.store.clearRuntimeMeta(terminalReboundKey(workId));
      this.store.supersedeOpenGates(workId);
      this.store.recordFriction({ kind: friction.kind, workId, repo: work.repo, summary: friction.summary, details: friction.details ?? {} });
      return this.store.transitionWork(workId, "failed", { summary: safeSummary, errorReason: reason }).work;
    });
    await this.notify({ workId, status: "failed", summary: updated.summary, reason, ...(stepSeq === undefined ? {} : { stepSeq }) });
  }

  private launchFailure(reason: string) {
    return { kind: "herdr_dead" as const, summary: `Work could not be launched in its isolated worktree (${reason})`, details: { error: reason } };
  }

  private trustedWorktreePath(path: string, repo: RepoPolicy): string {
    const worktreePath = canonicalDirectory(path);
    if (worktreePath === canonicalDirectory(repo.repoRoot)) throw new Error("invalid_worktree_path");
    const roots = this.deps.policy.current().trustedRoots.map(canonicalDirectory);
    if (!roots.some(root => {
      const child = relative(root, worktreePath);
      return child && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
    })) throw new Error("invalid_worktree_path");
    return worktreePath;
  }

  private async ensureWorktree(work: WorkRecord, repo: RepoPolicy): Promise<string> {
    const port = this.port();
    const worktreePath = this.trustedWorktreePath(work.worktreePath ?? port.path(repo.repoRoot, repo.baseBranch, work.workId), repo);
    try {
      await port.ensure(repo.repoRoot, repo.baseBranch, work.workId, worktreePath);
    } catch (error) {
      throw new Error(`worktree_unavailable:${error instanceof Error ? error.message : "unknown"}`);
    }
    return worktreePath;
  }

  private async launch(work: WorkRecord, repo: RepoPolicy): Promise<{ address: LocalTerminalAddress; worktreePath: string }> {
    const worktreePath = await this.ensureWorktree(work, repo);
    const dir = this.workDir(work.workId);
    const taskPath = join(dir, "task.md");
    const receiptPath = join(dir, "receipt.json");
    const sessionPath = join(dir, "session.jsonl");
    const branch = worktreeBranch(work.workId);
    writePrivateFile(taskPath, renderTask({ workId: work.workId, mode: work.mode, objective: redactOutbound(work.objective, this.secrets()), repo: repo.repository, worktreePath, branch, baseBranch: repo.baseBranch,
      taskPath, receiptPath }));
    const prepared = this.store.atomic(() => {
      this.store.setRuntimeMeta(launchKey(work.workId), { sendState: "pending" } satisfies LaunchMeta);
      return this.store.updateWork(work.workId, { worktreePath, branchName: branch, taskPath, receiptPath, sessionPath });
    });
    return { address: await this.runPi(prepared, worktreePath, sessionPath), worktreePath };
  }

  /** Records the launch before sending, so reconciliation can recover a terminal from inventory. */
  private async runPi(work: WorkRecord, worktreePath: string, sessionPath: string): Promise<LocalTerminalAddress> {
    const seq = this.store.listEffects(work.workId).length + 1;
    const effectId = createHash("sha256").update(`herdr_work_start:${work.workId}:${seq}`, "utf8").digest("hex");
    this.store.recordEffect({ effectId, workId: work.workId, kind: "herdr_work_start", payload: { worktreePath, branch: work.branchName, terminalName: herdrTerminalName(work.workId) } });
    this.store.markEffectUnknown(effectId);
    const { piBin } = this.deps.policy.current().herdr;
    let raw: string;
    try {
      raw = await this.deps.hcExec(["run", "--json", "--bg", "--name", herdrTerminalName(work.workId), "--cwd", worktreePath, "--no-parent", "--no-notify", "--",
        ...buildHerdrPiCommand(piBin, sessionPath)]);
    } catch (error) {
      // A terminal may have started even though the command failed: keep the effect unknown for reconciliation.
      this.store.markEffectUnknown(effectId, error instanceof Error ? error.message : "hc_run_failed");
      throw new Error("hc_run_failed");
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { this.store.markEffectUnknown(effectId, "invalid_herdr_response"); throw new Error("hc_run_failed"); }
    if (!isPlainObject(parsed) || !isLocalTerminalAddress(parsed.address)) {
      this.store.markEffectUnknown(effectId, "invalid_local_terminal_address");
      throw new Error("hc_run_failed");
    }
    const address = parsed.address;
    this.store.atomic(() => {
      this.store.commitEffect(effectId, { address });
      this.store.updateWork(work.workId, { herdrAddress: address });
    });
    return address;
  }

  private bindTerminal(work: WorkRecord, terminal: LocalTerminal): WorkRecord {
    return this.store.atomic(() => {
      if (work.herdrAddress !== terminal.address) {
        if (work.herdrAddress !== null) this.store.setRuntimeMeta(terminalReboundKey(work.workId), true);
        work = this.store.updateWork(work.workId, { herdrAddress: terminal.address });
      }
      for (const effect of this.store.listUnknownEffects(work.workId)) {
        if (effect.kind === "herdr_work_start") this.store.reconcileEffect(effect.effectId, { address: terminal.address });
      }
      return work;
    });
  }

  private async sendInitial(work: WorkRecord, address: LocalTerminalAddress): Promise<void> {
    if (this.launchMeta(work.workId).sendState === "sent") return;
    this.store.setRuntimeMeta(launchKey(work.workId), { sendState: "unknown" } satisfies LaunchMeta);
    await this.deps.hcExec(["send", address, taskPrompt(redactOutbound(work.objective, this.secrets()), work.taskPath!)]);
    this.store.setRuntimeMeta(launchKey(work.workId), { sendState: "sent" } satisfies LaunchMeta);
  }

  async start(workId: string): Promise<StartResult> {
    return this.store.withWorkLock(workId, async () => {
      const work = this.store.getWork(workId);
      if (!work) throw new Error("work_not_found");
      if (isTerminalWorkStatus(work.status)) return { outcome: "ignored_terminal", status: work.status };
      if (this.store.getRuntimeMeta(leaseCloseKey(workId))) return { outcome: "unknown", reason: "inventory_unavailable" };
      if (work.currentStepSeq > 0 || work.status === "hibernated") return { outcome: "failed", workId, reason: "step_dispatch_required" };
      return this.startLocked(work, await this.readInventory());
    });
  }

  private async startLocked(work: WorkRecord, snapshot: LocalInventoryResult): Promise<StartResult> {
    const workId = work.workId;
    const bound = this.findTerminal(snapshot, work);
    if (bound === "unknown" || bound === "ownership_mismatch") {
      if (bound === "ownership_mismatch") this.ownershipFriction(work, bound);
      return { outcome: "unknown", reason: "inventory_unavailable" };
    }
    if (bound !== "absent") {
      if (bound.state === "finished") {
        const applied = await this.readAndApplyReceipt(work);
        if (applied?.state === "done" || applied?.state === "failed") return { outcome: "ignored_terminal", status: applied.work.status };
        if (applied?.state === "idle_warm") return { outcome: "failed", workId, reason: "step_dispatch_required" };
        await this.markDead(work, bound);
        return { outcome: "failed", workId, reason: "herdr_dead" };
      }
      work = this.bindTerminal(work, bound);
      if (this.launchMeta(workId).sendState !== "sent") {
        const terminal = await this.terminalStatus(work, bound);
        if (terminal.state === "finished") {
          await this.markDead(work, terminal);
          return { outcome: "failed", workId, reason: "herdr_dead" };
        }
        if (!this.hasTerminalCwd(work, terminal) || !isPiIdleTerminal(terminal)) {
          return { outcome: "pending", workId, address: bound.address, reason: "pi_not_ready" };
        }
      }
      try { await this.sendInitial(work, bound.address); }
      catch { return { outcome: "unknown", reason: "inventory_unavailable" }; }
      return { outcome: "rebound", workId, address: bound.address, worktreePath: work.worktreePath! };
    }
    if (work.herdrAddress) {
      const applied = await this.readAndApplyReceipt(work);
      if (applied?.state === "done" || applied?.state === "failed") return { outcome: "ignored_terminal", status: applied.work.status };
      if (applied?.state === "idle_warm") return { outcome: "failed", workId, reason: "step_dispatch_required" };
      await this.markDead(work, undefined);
      return { outcome: "failed", workId, reason: "herdr_dead" };
    }
    if (this.store.listUnknownEffects(workId).some(effect => effect.kind === "herdr_work_start")) {
      this.ownershipFriction(work, "launch_unconfirmed");
      return { outcome: "unknown", reason: "inventory_unavailable" };
    }
    let launched: Awaited<ReturnType<HerdrExecutor["launch"]>>;
    try {
      const repo = this.deps.policy.current().repos.get(work.repo);
      if (!repo) throw new Error("unknown_repository");
      launched = await this.launch(work, repo);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "launch_failed";
      if (reason === "hc_run_failed") return { outcome: "unknown", reason: "inventory_unavailable" };
      await this.failWork(work, "launch_failed", null, this.launchFailure(reason));
      return { outcome: "failed", workId, reason };
    }
    const updated = this.store.getWork(workId)!;
    const verified = await this.waitForPiIdle(updated, launched.address);
    if (!verified) return { outcome: "pending", workId, address: launched.address, reason: "pi_not_ready" };
    if (verified.state === "finished") {
      await this.markDead(updated, verified);
      return { outcome: "failed", workId, reason: "herdr_dead" };
    }
    try { await this.sendInitial(updated, verified.address); }
    catch { return { outcome: "unknown", reason: "inventory_unavailable" }; }
    return { outcome: "started", workId, ...launched };
  }

  /** Receipt and terminal reconciliation share the same work lock as follow-up and polling. */
  async send(workId: string, text: string): Promise<SendResult> {
    return this.store.withWorkLock(workId, async () => {
      const work = this.store.getWork(workId);
      if (!work) return { outcome: "not_found" };
      if (isTerminalWorkStatus(work.status) && work.currentStepSeq > 0) return { outcome: "ignored_terminal", status: work.status };
      if (work.currentStepSeq > 0 || work.status === "hibernated") return { outcome: "failed", workId, reason: "step_dispatch_required" };
      const current = await this.reconcile(work);
      if (current.state === "terminal" || current.state === "done") return { outcome: "ignored_terminal", status: current.work.status };
      if (current.state === "failed") return { outcome: "failed", workId, reason: current.reason ?? "failed" };
      let address: LocalTerminalAddress;
      if (current.state === "running") address = current.address;
      else if (current.state === "blocked") {
        const bound = this.findTerminal(await this.readInventory(), current.work);
        if (typeof bound === "string" || bound.state !== "live") return { outcome: "unknown", reason: "inventory_unavailable" };
        address = bound.address;
      } else return { outcome: "unknown", reason: "inventory_unavailable" };
      await this.deps.hcExec(["send", address, redactOutbound(text, this.secrets())]);
      return { outcome: "sent", workId, address, launched: work.herdrAddress === null };
    });
  }

  /** Forwards external evidence only to a live terminal already owned by this lease. */
  async deliverLiveExternal(workId: string, text: string): Promise<SendResult> {
    return this.store.withWorkLock(workId, async () => {
      const work = this.store.getWork(workId);
      if (!work) return { outcome: "not_found" };
      if (isTerminalWorkStatus(work.status)) return { outcome: "ignored_terminal", status: work.status };
      if (work.status !== "running" && work.status !== "idle_warm") return { outcome: "failed", workId, reason: "lease_not_live" };
      const bound = this.findTerminal(await this.readInventory(), work);
      if (bound === "unknown") return { outcome: "unknown", reason: "inventory_unavailable" };
      if (typeof bound === "string" || bound.state !== "live") return { outcome: "failed", workId, reason: "terminal_not_live" };
      await this.deps.hcExec(["send", bound.address, redactOutbound(text, this.secrets())]);
      return { outcome: "sent", workId, address: bound.address, launched: false };
    });
  }

  async dispatchStep(input: DispatchStepInput): Promise<DispatchStepResult> {
    const { workId } = input;
    return this.store.withWorkLock(workId, async () => {
      let work = this.store.getWork(workId);
      if (!work) return { outcome: "not_found" };
      if (work.status === "running" && work.currentStepSeq > work.consumedStepSeq) {
        await this.reconcileStep(work);
        work = this.store.getWork(workId)!;
      }
      if (isTerminalWorkStatus(work.status)) return { outcome: "ignored_terminal", status: work.status };
      if (this.store.getRuntimeMeta(leaseCloseKey(workId))) return { outcome: "busy", workId };
      if (work.status === "blocked" || work.currentStepSeq > work.consumedStepSeq) return { outcome: "busy", workId };
      return this.dispatchStepLocked(work, input);
    });
  }

  async resumeAfterGate(workId: string): Promise<DispatchStepResult> {
    return this.store.withWorkLock(workId, async () => {
      const work = this.store.getWork(workId);
      if (!work) return { outcome: "not_found" };
      if (isTerminalWorkStatus(work.status)) return { outcome: "ignored_terminal", status: work.status };
      if (this.store.getRuntimeMeta(leaseCloseKey(workId))) return { outcome: "unknown", reason: "inventory_unavailable" };
      const pending = this.store.getPendingResume(workId);
      if (!pending || work.currentStepSeq === 0) return { outcome: "not_found" };
      return this.resumeStepLocked(work, pending);
    });
  }

  private async resumeStepLocked(work: WorkRecord, pending: PendingResume): Promise<DispatchStepResult> {
    const { workId } = work;
    if (work.status !== "blocked" || work.currentStepSeq !== work.consumedStepSeq) return { outcome: "busy", workId };
    return this.dispatchStepLocked(work, {
      workId, intentRedacted: "Continue the work after the gate decision.", contextMarkdown: pending.text,
    }, pending);
  }

  private sessionHeader(work: WorkRecord) {
    return work.sessionPath && work.worktreePath ? inspectPiSessionHeader(work.sessionPath, work.worktreePath) : null;
  }

  private observeSessionId(work: WorkRecord, header = this.sessionHeader(work)): void {
    if (!header) return;
    if (work.piSessionId === null) this.store.updateWork(work.workId, { piSessionId: header.id });
    else if (header.id !== work.piSessionId) this.ownershipFriction(work, "pi_session_id_mismatch");
  }

  private validateColdWake(work: WorkRecord): string | null {
    if (!work.piSessionId) return "pi_session_id_missing";
    const header = this.sessionHeader(work);
    if (!header) return "pi_session_header_invalid";
    return header.id === work.piSessionId ? null : "pi_session_id_mismatch";
  }

  private async dispatchStepLocked(work: WorkRecord, input: DispatchStepInput, pending?: PendingResume): Promise<DispatchStepResult> {
    const { workId } = work;
    const wakeFailure = (reason: string): DispatchStepResult => {
      this.ownershipFriction(work, reason);
      return { outcome: "failed", workId, reason };
    };
    let snapshot = await this.readInventory();
    let bound = this.findTerminal(snapshot, work);
    if (bound === "unknown" || bound === "ownership_mismatch") {
      if (bound === "ownership_mismatch") this.ownershipFriction(work, bound);
      return { outcome: "unknown", reason: "inventory_unavailable" };
    }
    const coldWake = work.status === "hibernated" || (work.status === "idle_warm" || work.status === "blocked") &&
      (bound === "absent" || bound.state === "finished");
    if (!coldWake && (bound === "absent" && (work.herdrAddress !== null || work.status === "idle_warm") ||
      typeof bound !== "string" && bound.state === "finished")) {
      await this.markDead(work, bound === "absent" ? undefined : bound);
      return { outcome: "failed", workId, reason: "herdr_dead" };
    }
    if (bound !== "absent" && !this.hasTerminalCwd(work, bound)) return wakeFailure("ownership_mismatch");
    const checkLaunch = (): DispatchStepResult | undefined => {
      if (coldWake) {
        const error = this.validateColdWake(work);
        if (error) return wakeFailure(error);
        if (snapshot === "unknown" || localTerminalOccupiesWorkspace(work.worktreePath!, snapshot) !== "clear") {
          return wakeFailure("cold_wake_terminal_conflict");
        }
      }
      if (this.store.listUnknownEffects(workId).some(effect => effect.kind === "herdr_work_start")) {
        this.ownershipFriction(work, "launch_unconfirmed");
        return { outcome: "unknown", reason: "inventory_unavailable" };
      }
    };
    if (coldWake || bound === "absent") {
      const refusal = checkLaunch();
      if (refusal) return refusal;
    }
    const repo = this.deps.policy.current().repos.get(work.repo);
    if (!repo) return wakeFailure("unknown_repository");
    const stepSeq = work.currentStepSeq + 1;
    // A first-step conflict must not leave a worktree outside the lease record.
    if (this.probeStepReceipt(work, stepSeq).kind !== "missing") return wakeFailure(`step_receipt_conflict:${stepSeq}`);
    // Keep the finished terminal as evidence until we know a replacement can be launched.
    if (coldWake && bound !== "absent") {
      if (bound.state !== "finished") return wakeFailure("cold_wake_terminal_conflict");
      try { await this.deps.hcExec(["rm", bound.address]); }
      catch { /* A concurrent removal is harmless only if a fresh inventory proves absence. */ }
      snapshot = await this.readInventory();
      bound = this.findTerminal(snapshot, work);
      if (bound !== "absent") return wakeFailure("cold_wake_terminal_cleanup_failed");
      const refusal = checkLaunch();
      if (refusal) return refusal;
    }
    // The completed turn signal belongs to this existing terminal. Replacement terminals must report idle.
    const warmAddress = !coldWake && bound !== "absent" && work.consumedStepSeq > 0 && bound.address === work.herdrAddress &&
      !this.store.getRuntimeMeta(terminalReboundKey(workId)) ? bound.address : null;
    const intent = redactOutbound(input.intentRedacted, this.secrets());
    let step: WorkStepRecord;
    try {
      const worktreePath = coldWake || bound !== "absent"
        ? this.trustedWorktreePath(work.worktreePath!, repo) : await this.ensureWorktree(work, repo);
      if (coldWake) {
        const error = this.validateColdWake(work);
        if (error) return wakeFailure(error);
      }
      const dir = this.workDir(workId);
      const stepsDir = ensurePrivateDirectory(join(dir, "steps"));
      const receiptsDir = ensurePrivateDirectory(join(dir, "receipts"));
      const contextPath = join(stepsDir, `step-${stepSeq}-context.md`);
      const receiptPath = join(receiptsDir, `step-${stepSeq}.json`);
      const taskPath = join(dir, "task.md");
      const sessionPath = work.sessionPath ?? join(dir, "session.jsonl");
      const branch = work.branchName ?? worktreeBranch(workId);
      const target: StepTarget = { workId, stepSeq, contextPath, receiptPath };
      writePrivateFile(contextPath, `${stepContract(target)}\n\n${redactOutbound(input.contextMarkdown, this.secrets())}`);
      writePrivateFile(taskPath, renderStepTask({ ...target, mode: work.mode, objective: intent, repo: repo.repository, worktreePath, branch,
        baseBranch: repo.baseBranch, taskPath }));
      step = this.store.atomic(() => {
        const created = this.store.createWorkStep({ ...target, intent });
        if (warmAddress) this.store.setRuntimeMeta(stepReadyKey(workId, stepSeq), warmAddress);
        this.store.updateWork(workId, { taskPath, receiptPath, sessionPath, worktreePath, branchName: branch,
          herdrAddress: bound === "absent" ? null : bound.address });
        if (pending) {
          this.store.setPendingResume(workId, null);
        }
        this.store.transitionWork(workId, "running");
        return created;
      });
    } catch {
      return wakeFailure("step_preparation_failed");
    }
    const updated = this.store.getWork(workId)!;
    const launched = bound === "absent";
    let address: LocalTerminalAddress;
    try {
      address = bound === "absent" ? await this.runPi(updated, updated.worktreePath!, updated.sessionPath!) : bound.address;
    } catch {
      return { outcome: "unknown", reason: "inventory_unavailable" };
    }
    const current = this.store.getWork(workId)!;
    const terminal = await this.waitForPiIdle(current, address, warmAddress === address);
    if (!terminal) return { outcome: "pending", workId, stepSeq, address, reason: "pi_not_ready" };
    if (terminal.state === "finished") {
      await this.markDead(current, terminal);
      return { outcome: "failed", workId, reason: "herdr_dead" };
    }
    if (!await this.deliverStep(current, step, terminal)) return { outcome: "unknown", reason: "inventory_unavailable" };
    return { outcome: "sent", workId, stepSeq, address, launched };
  }

  /** Unsent files prepared before an upgrade may still have the old step instructions. */
  private ensurePendingStepContract(work: WorkRecord, step: WorkStepRecord): void {
    const dir = this.workDir(work.workId);
    const contextName = `step-${step.stepSeq}-context.md`;
    if (work.taskPath !== join(dir, "task.md") ||
        ![join(dir, "steps", contextName), join(dir, contextName)].includes(step.contextPath) ||
        !lstatSync(dirname(step.contextPath)).isDirectory()) throw new Error("unsafe_step_files");
    const contract = `${stepContract(step)}\n\n`;
    for (const path of [work.taskPath, step.contextPath]) {
      const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!fstatSync(file).isFile()) throw new Error("unsafe_step_files");
        const text = readFileSync(file, "utf8");
        const title = `# Work ${work.workId}\n\n`;
        const prefix = path === work.taskPath && text.startsWith(title) ? title : "";
        if (!text.startsWith(prefix + contract)) writePrivateFile(path, prefix + contract + text.slice(prefix.length));
      } finally { closeSync(file); }
    }
  }

  private async deliverStep(work: WorkRecord, step: WorkStepRecord, terminal: LocalTerminal): Promise<boolean> {
    const key = stepSendKey(work.workId, step.stepSeq);
    if (this.store.getRuntimeMeta(key)) {
      this.ownershipFriction(work, "step_delivery_unconfirmed");
      return false;
    }
    const sessionError = work.piSessionId ? this.validateColdWake(work) : null;
    if (sessionError) {
      this.ownershipFriction(work, sessionError);
      return false;
    }
    try { this.ensurePendingStepContract(work, step); }
    catch {
      this.ownershipFriction(work, `step_instructions_unavailable:${step.stepSeq}`);
      return false;
    }
    // An existing target before the first send cannot be evidence of this step's delivery.
    if (this.probeStepReceipt(work, step.stepSeq).kind !== "missing") {
      this.ownershipFriction(work, `step_receipt_conflict:${step.stepSeq}`);
      return false;
    }
    this.store.setRuntimeMeta(key, true);
    try { await this.deps.hcExec(["send", terminal.address, stepPrompt(step, work.taskPath!)]); }
    catch {
      this.ownershipFriction(work, "step_delivery_unconfirmed");
      return false;
    }
    this.store.atomic(() => {
      this.store.markWorkStepSent(work.workId, step.stepSeq);
      this.store.setRuntimeMeta(receiptWatchKey(work.workId, step.stepSeq), { sentAddress: terminal.address } satisfies ReceiptWatch);
      this.store.clearRuntimeMeta(key);
      this.store.clearRuntimeMeta(stepReadyKey(work.workId, step.stepSeq));
    });
    return true;
  }

  /** Upgrade an open gate which recorded the receipt path before file fingerprints were introduced. */
  legacyGateReceiptHash(gate: GateRecord): string | undefined {
    const work = this.store.getWork(gate.workId);
    if (!work?.receiptPath || work.receiptPath !== gate.contextRef) return;
    const receipt = this.readReceipt(work);
    return receipt?.receipt.status === "blocked" ? receipt.hash : undefined;
  }

  async resume(workId: string): Promise<SendResult | DispatchStepResult> {
    return this.store.withWorkLock(workId, async () => {
      const work = this.store.getWork(workId);
      if (!work) return { outcome: "not_found" };
      if (isTerminalWorkStatus(work.status)) return { outcome: "ignored_terminal", status: work.status };
      if (this.store.getRuntimeMeta(leaseCloseKey(workId))) return { outcome: "unknown", reason: "inventory_unavailable" };
      const pending = this.store.getPendingResume(workId);
      if (!pending) return { outcome: "not_found" };
      if (work.currentStepSeq > 0) return this.resumeStepLocked(work, pending);
      return this.resumeLocked(work, pending);
    });
  }

  private async resumeLocked(work: WorkRecord, pending: PendingResume): Promise<SendResult> {
    const workId = work.workId;
    const settleReplacement = async (): Promise<SendResult | undefined> => {
      const receipt = this.readReceipt(work);
      if (!receipt) return;
      // Terminal receipts settle the work even when a legacy gate has no fingerprint.
      if (receipt.receipt.status === "blocked" && (!pending.receiptHash || receipt.hash === pending.receiptHash)) return;
      this.finishResume(workId, pending);
      const applied = await this.applyReceipt(work, receipt.receipt, receipt.hash);
      return applied.state === "done" || applied.state === "failed"
        ? { outcome: "ignored_terminal", status: applied.work.status } : { outcome: "superseded" };
    };
    const replacement = await settleReplacement();
    if (replacement) return replacement;
    const bound = this.findTerminal(await this.readInventory(), work);
    const lateReplacement = await settleReplacement();
    if (lateReplacement) return lateReplacement;
    if (bound === "absent" && work.herdrAddress || typeof bound !== "string" && bound.state === "finished") {
      await this.markDead(work, bound === "absent" ? undefined : bound);
      this.store.setPendingResume(workId, null);
      return { outcome: "failed", workId, reason: "herdr_dead" };
    }
    if (typeof bound === "string" || bound.state !== "live") {
      this.ownershipFriction(work, `resume_${typeof bound === "string" ? bound : "finished"}`);
      return { outcome: "unknown", reason: "inventory_unavailable" };
    }
    try { await this.deps.hcExec(["send", bound.address, pending.text]); }
    catch {
      this.ownershipFriction(work, "resume_delivery_failed");
      return { outcome: "unknown", reason: "inventory_unavailable" };
    }
    this.finishResume(workId, pending);
    return { outcome: "sent", workId, address: bound.address, launched: false };
  }

  private finishResume(workId: string, pending: PendingResume) {
    this.store.atomic(() => {
      this.store.setRuntimeMeta(`consumed_receipt:${workId}`, { gateId: pending.gateId, hash: pending.receiptHash });
      this.store.transitionWork(workId, "running");
      this.store.setPendingResume(workId, null);
      this.store.clearRuntimeMeta(`ownership:${workId}`);
    });
  }

  /** A finished or absent terminal with no receipt is a dead worker: fail once, record friction, stop polling. */
  private async markDead(work: WorkRecord, terminal: LocalTerminal | undefined): Promise<void> {
    let diagnostic: string | null = null;
    try { if (work.sessionPath) diagnostic = readLatestAssistantText(work.sessionPath); } catch { /* Diagnostics are optional. */ }
    await this.failWork(work, "herdr_dead", diagnostic, { kind: "herdr_dead", summary: `Herdr terminal ${terminal ? "finished" : "absent"} without a receipt`, details: {
      address: terminal?.address ?? work.herdrAddress ?? null, state: terminal ? "finished" : "absent", exitCode: terminal?.exit_code ?? null,
      herdrStatus: terminal?.status ?? null, inventoryComplete: true,
      diagnostic: diagnostic === null ? null : redactOutbound(diagnostic, this.secrets()).slice(0, 1_500) || null } });
  }

  private readReceipt(work: WorkRecord): { receipt: WorkReceipt; hash: string } | undefined {
    const path = work.receiptPath;
    if (!path) return;
    let file: number | undefined;
    try {
      file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(file);
      if (!stat.isFile() || stat.size > 1024 * 1024) return;
      const raw = readFileSync(file, "utf8");
      const parsed = parseWorkReceipt(raw, work.workId);
      const hash = createHash("sha256").update(`${stat.dev}:${stat.ino}:${stat.mtimeMs}:`).update(raw).digest("hex");
      const consumed = this.store.getRuntimeMeta<{ hash: string | null }>(`consumed_receipt:${work.workId}`);
      if (parsed.ok && (parsed.receipt.status !== "blocked" || hash !== consumed?.hash)) return { receipt: parsed.receipt, hash };
    } catch (error) {
      if (!["ENOENT", "ELOOP", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    } finally { if (file !== undefined) closeSync(file); }
  }

  private async readAndApplyReceipt(work: WorkRecord): Promise<InspectResult | undefined> {
    const receipt = this.readReceipt(work);
    return receipt && this.applyReceipt(work, receipt.receipt, receipt.hash);
  }

  private async applyReceipt(work: WorkRecord, receipt: WorkReceipt, hash: string): Promise<InspectResult> {
    const summary = redactOutbound(receipt.summary, this.secrets()).slice(0, 1_500) || null;
    if (receipt.status === "completed") {
      const inspection = await this.inspectWorktree(work);
      const status = inspection.worktreeState === "clean" ? "done" : "idle_warm";
      const updated = this.store.atomic(() => {
        this.observeSessionId(work);
        this.store.recordLeaseAudit(work, { ...closeAudit({ disposition: "done" }), action: status === "done" ? "close" : "blocked",
          worktreeState: inspection.worktreeState, details: { reason: "legacy_receipt" } });
        this.store.supersedeOpenGates(work.workId);
        return this.store.transitionWork(work.workId, status, { summary }).work;
      });
      await this.notify({ workId: work.workId, status, summary: updated.summary, reason: null }, inspection);
      return { state: status, work: updated, reason: null };
    }
    if (receipt.status === "failed") {
      this.store.transitionWork(work.workId, "failed", { summary, errorReason: "worker_failed" });
      this.store.supersedeOpenGates(work.workId);
      this.store.recordFriction({ kind: "manual_correction", workId: work.workId, repo: work.repo, summary: "Worker reported failure", details: { artifacts: receipt.artifacts ?? [] } });
      const updated = this.store.getWork(work.workId)!;
      await this.notify({ workId: work.workId, status: "failed", summary: updated.summary, reason: "worker_failed" });
      return { state: "failed", work: updated, reason: "worker_failed" };
    }
    const existing = this.store.listOpenGates(work.workId)[0];
    const gate = this.store.atomic(() => {
      if (work.status !== "blocked" || work.summary !== summary) this.store.transitionWork(work.workId, "blocked", { summary });
      return existing ?? this.openReceiptGate(work, receipt.gate, summary, `receipt:${hash}`);
    });
    const blocked = this.store.getWork(work.workId)!;
    if (!existing) await this.deps.onGateOpened?.({ gate, work: blocked });
    return { state: "blocked", work: blocked, gate };
  }

  private openReceiptGate(work: WorkRecord, gate: unknown, summary: string | null, contextRef: string): GateRecord {
    const gateCheck = gate === undefined ? undefined : validateReceiptGate(gate);
    const { workId, channelId } = work;
    if (gateCheck?.ok) {
      const input = gateCheck.gate;
      return this.store.openGate({ workId, channelId, ...input,
        contextRef, options: input.options?.length ? input.options : ["approve", "reject"] });
    }
    this.store.recordFriction({ kind: "watchdog_alert", workId, repo: work.repo, summary: "Blocked receipt without a valid gate payload",
      details: { gateError: gateCheck ? gateCheck.error : "receipt_missing_gate" } });
    return this.store.openGate({ workId, channelId, kind: "alert", title: "Worker blocked without a valid gate",
      payload: summary ?? "The worker reported blocked but did not provide a decision payload.", contextRef });
  }

  private probeStepReceipt(work: WorkRecord, stepSeq: number): StepReceiptProbe {
    const worksDir = join(this.deps.stateDir, "works");
    const workDir = join(worksDir, work.workId);
    const receiptsDir = join(workDir, "receipts");
    let file: number | undefined;
    try {
      for (const path of [worksDir, workDir, receiptsDir]) {
        if (!lstatSync(path).isDirectory()) return { kind: "unsafe" };
      }
      file = openSync(join(receiptsDir, `step-${stepSeq}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(file);
      if (!stat.isFile() || stat.size > 1024 * 1024) return { kind: "unsafe" };
      const raw = readFileSync(file);
      if (raw.length > 1024 * 1024) return { kind: "unsafe" };
      const parsed = parseStepReceipt(raw.toString("utf8"), work.workId, stepSeq);
      if (!parsed.ok) return { kind: "invalid" };
      const fingerprint = createHash("sha256").update(`${stat.dev}:${stat.ino}:${stat.mtimeMs}:`).update(raw).digest("hex");
      return { kind: "valid", receipt: parsed.receipt, fingerprint };
    } catch (error) {
      return { kind: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe" };
    } finally { if (file !== undefined) closeSync(file); }
  }

  private inspectPriorReceipt(work: WorkRecord, seq: number): { mutated: boolean; unsafe: boolean } {
    const prior = this.probeStepReceipt(work, seq);
    const unsafe = prior.kind === "unsafe";
    const saved = this.store.getRuntimeMeta<{ seq: number; fingerprint: string }>(receiptFingerprintKey(work.workId));
    if (saved?.seq === seq) {
      // A fingerprint proves that a valid file existed at settlement, including when it has since disappeared.
      return { mutated: prior.kind !== "valid" || saved.fingerprint !== prior.fingerprint, unsafe };
    }
    // Legacy rows prove settlement but cannot establish that a missing file was ever present.
    const row = this.store.getWorkStep(work.workId, seq);
    if (!row?.settledAt || prior.kind === "missing") return { mutated: false, unsafe };
    const mutated = prior.kind !== "valid" || row.outcomeStatus !== prior.receipt.status ||
      row.summaryRedacted !== (redactOutbound(prior.receipt.summary, this.secrets()) || null);
    return { mutated, unsafe };
  }

  private clearReceiptTracking(work: WorkRecord): void {
    this.store.clearRuntimeMeta(receiptWatchKey(work.workId, work.currentStepSeq));
    this.store.clearRuntimeMeta(receiptFingerprintKey(work.workId));
  }

  async inspectWorktree(work: WorkRecord): Promise<WorktreeInspection> {
    const repo = this.deps.policy.current().repos.get(work.repo);
    if (!repo || !work.worktreePath) return { worktreeState: "unavailable" };
    try {
      const port = this.port();
      let aheadCount: number | undefined;
      const onAheadCount = (count: number) => { aheadCount = count; };
      const worktreeState = await (port.inspectCleanliness
        ? port.inspectCleanliness(repo.repoRoot, repo.baseBranch, work.worktreePath, onAheadCount)
        : inspectCleanliness(repo.repoRoot, repo.baseBranch, work.worktreePath, { trustedRoots: this.deps.policy.current().trustedRoots, onAheadCount }));
      return { worktreeState, aheadCount };
    } catch { return { worktreeState: "unavailable" }; }
  }

  private async applyStepReceipt(work: WorkRecord, { receipt, fingerprint }: ValidStepReceipt): Promise<InspectResult> {
    const { workId, channelId, repo } = work;
    const { stepSeq } = receipt;
    const secrets = this.secrets();
    const summary = redactOutbound(receipt.summary, secrets) || null;
    const artifacts = receipt.artifacts?.map(item => redactOutbound(item, secrets)) ?? [];
    const inspection = receipt.status === "completed" ? await this.inspectWorktree(work) : undefined;
    const claimed = receipt.version === 3 ? receipt.deliveryReadiness : "ready_to_close";
    const deliveryReadiness = claimed === "ready_to_close" && inspection?.worktreeState !== "clean" ? "local_unpushed" : claimed;
    const status = receipt.status === "completed" ? "idle_warm" : receipt.status;
    const reason = status === "failed" ? "worker_failed" : null;
    const result = this.store.atomic(() => {
      this.observeSessionId(work);
      this.store.settleWorkStep({ workId, stepSeq, outcomeStatus: receipt.status, summary, artifacts, deliveryReadiness,
        ...(receipt.version === 3 && { pendingActions: receipt.pendingActions, linkedObjects: receipt.linkedObjects }),
        deliveryState: status === "failed" ? "failed" : "settled" });
      const updated = this.store.transitionWork(workId, status, { summary, ...(reason ? { errorReason: reason } : {}) }).work;
      this.store.supersedeOpenGates(workId);
      this.store.clearRuntimeMeta(stepSendKey(workId, stepSeq));
      this.store.clearRuntimeMeta(receiptWatchKey(workId, stepSeq));
      if (status === "failed") this.store.clearRuntimeMeta(receiptFingerprintKey(workId));
      else this.store.setRuntimeMeta(receiptFingerprintKey(workId), { seq: stepSeq, fingerprint });
      this.store.clearRuntimeMeta(stepReadyKey(workId, stepSeq));
      this.store.clearRuntimeMeta(terminalReboundKey(workId));
      if (status === "blocked") {
        const gate = this.openReceiptGate(work, receipt.gate, summary?.slice(0, 1_500) ?? null, `step:${stepSeq}`);
        this.store.appendHandoffEvent({ channelId, repo, workId, stepSeq, kind: "gate_opened",
          payload: { gateId: gate.gateId, summary, artifacts, title: gate.title, payload: gate.redactedPayload, options: gate.options } });
        return { state: status, work: updated, gate } as const;
      }
      if (status === "failed") {
        this.store.recordFriction({ kind: "manual_correction", workId, repo, summary: "Worker reported failure", details: { stepSeq, artifacts } });
      }
      this.store.appendHandoffEvent({ channelId, repo, workId, stepSeq, kind: status === "failed" ? "step_failed" : "step_completed",
        payload: { summary, artifacts, ...(reason ? { reason } : {}) } });
      return { state: status, work: updated, reason } as const;
    });
    if (result.state === "blocked") await this.deps.onGateOpened?.({ gate: result.gate, work: result.work });
    else await this.notify({ workId, status, summary: result.work.summary, reason, stepSeq, artifacts }, inspection);
    return result;
  }

  private resetReceiptQuietWindow(step: WorkStepRecord): void {
    const key = receiptWatchKey(step.workId, step.stepSeq);
    const watch = this.store.getRuntimeMeta<ReceiptWatch>(key);
    if (watch?.quietSince === undefined) return;
    delete watch.quietSince;
    this.store.setRuntimeMeta(key, watch);
  }

  /** Called under the work lock after a complete inventory confirmed the live terminal and its cwd. */
  private async observeMissingStepLocked(work: WorkRecord, step: WorkStepRecord, terminal: LocalTerminal): Promise<InspectResult | undefined> {
    const { workId, stepSeq } = step;
    if (!isPiIdleTerminal(terminal, { allowDone: true })) {
      this.resetReceiptQuietWindow(step);
      return;
    }
    // The worker may have published while we awaited inventory or hc get.
    const current = this.probeStepReceipt(work, stepSeq);
    if (current.kind === "valid") return this.applyStepReceipt(work, current);
    const key = receiptWatchKey(workId, stepSeq);
    const watch = this.store.getRuntimeMeta<ReceiptWatch>(key) ?? {};
    if (watch.handoffAdvised) return;
    const now = this.now();
    if (watch.quietSince === undefined) {
      watch.quietSince = now;
      this.store.setRuntimeMeta(key, watch);
    }
    const elapsed = now - watch.quietSince >= (this.deps.missingReceiptGraceMs ?? 60_000);
    if (!elapsed && watch.correctionAttempted) return;
    const prior = stepSeq > 1 ? this.inspectPriorReceipt(work, stepSeq - 1) : { mutated: false, unsafe: false };
    if (!elapsed && !prior.mutated && !watch.reported) return;

    const sameSession = watch.sentAddress === terminal.address && !this.store.getRuntimeMeta(terminalReboundKey(workId)) &&
      this.validateColdWake(work) === null;
    const latest = this.probeStepReceipt(work, stepSeq);
    if (latest.kind === "valid") return this.applyStepReceipt(work, latest);
    // Older executors could record a withheld reminder with only `reported` set. Keep that decision manual.
    let withheld: string | undefined;
    if (prior.unsafe) withheld = "unsafe prior receipt";
    else if (current.kind === "unsafe" || latest.kind === "unsafe") withheld = "unsafe current receipt";
    else if (!sameSession) withheld = "unverified terminal or session";
    else if (watch.reported) withheld = "previously withheld";
    const correct = !watch.correctionAttempted && !watch.handoffAdvised && !withheld;
    const path = `receipts/step-${stepSeq}.json`;
    const priorSummary = stepSeq > 1 ? `, receipts/step-${stepSeq - 1}.json mutated=${prior.mutated}` : "";
    const report = (disposition: string) => this.store.recordFriction({ kind: "manual_correction", workId, repo: work.repo,
      summary: `${workId} stepSeq=${stepSeq} ${path} ${latest.kind}${priorSummary}. ${disposition}`,
      details: { stepSeq, receiptPath: path, probe: latest.kind, priorReceiptMutated: prior.mutated, terminalStatus: terminal.status, disposition } });
    this.store.atomic(() => {
      if (correct) {
        // Claim before sending. A crash or an ambiguous send must never replay the reminder.
        report("Attempting one receipt-only reminder.");
        watch.correctionAttempted = true;
        watch.quietSince = now;
      } else {
        const reason = watch.correctionAttempted ? "" : `Automatic reminder withheld (${withheld}). `;
        report(`${reason}Authorized operator: inspect the step and use /close handoff to preserve the terminal and worktree.`);
        watch.handoffAdvised = true;
      }
      watch.reported = true;
      this.store.setRuntimeMeta(key, watch);
    });
    if (!correct) return;
    const correction = `Receipt correction only. Reread task.md at "${work.taskPath}". Stop if the receipt already exists. ` +
      `Only if work for stepSeq=${stepSeq} is already complete, write ONLY ${path} from existing evidence. ` +
      `Otherwise stop. In all cases do not redo tasks or external actions.\n\n${stepContract(step)}`;
    try { await this.deps.hcExec(["send", terminal.address, correction]); }
    catch { report("Reminder delivery unconfirmed. No retry. Inspect manually."); }
  }

  private async reconcileStep(work: WorkRecord): Promise<InspectResult> {
    const { workId } = work;
    const pendingClose = this.store.getRuntimeMeta<LeaseCloseMeta>(leaseCloseKey(workId));
    if (pendingClose) {
      try {
        const finished = await this.finishPendingCloseLocked(work, pendingClose);
        return finished.outcome === "confirmation_required" ? { state: "unknown", workId } : { state: "terminal", work: finished.work };
      } catch {
        // The committed close stays durable; the next poll retries it instead of failing the lease.
        return { state: "unknown", workId };
      }
    }
    if (work.status === "blocked") {
      const pending = this.store.getPendingResume(workId);
      if (pending) {
        const resumed = await this.resumeStepLocked(work, pending);
        const updated = this.store.getWork(workId)!;
        if (isTerminalWorkStatus(updated.status)) return { state: "terminal", work: updated };
        if (resumed.outcome === "sent") return { state: "running", work: updated, address: resumed.address, herdrStatus: null };
        return { state: "unknown", workId };
      }
      const gate = this.store.listOpenGates(workId)[0];
      return gate ? { state: "blocked", work: this.store.getWork(workId)!, gate } : { state: "unknown", workId };
    }
    const nextSeq = work.consumedStepSeq + 1;
    const step = nextSeq <= work.currentStepSeq ? this.store.getWorkStep(workId, nextSeq) : undefined;
    const canConsume = step && (step.deliveryState === "sent" ||
      step.deliveryState === "pending" && this.store.getRuntimeMeta(stepSendKey(workId, nextSeq)) === true);
    const receipt = canConsume ? this.probeStepReceipt(work, nextSeq) : undefined;
    if (receipt?.kind === "valid") return this.applyStepReceipt(work, receipt);
    if (work.status === "running") this.observeSessionId(work);
    work = this.store.getWork(workId)!;
    const snapshot = await this.readInventory();
    const bound = this.findTerminal(snapshot, work);
    if (bound === "unknown" || bound === "ownership_mismatch") {
      if (step?.deliveryState === "sent") this.resetReceiptQuietWindow(step);
      if (bound === "ownership_mismatch") this.ownershipFriction(work, bound);
      return { state: "unknown", workId };
    }
    const terminal = typeof bound !== "string" && step ? await this.terminalStatus(work, bound) : bound;
    if (terminal === "absent" || terminal.state === "finished") {
      const lateReceipt = canConsume ? this.probeStepReceipt(work, nextSeq) : undefined;
      if (lateReceipt?.kind === "valid") return this.applyStepReceipt(work, lateReceipt);
      if (work.status === "idle_warm" && work.idleSinceAt !== null &&
        this.store.getRuntimeMeta(`idle_reap:${workId}`) === work.idleSinceAt) {
        if (await this.reapTerminal(work)) return { state: "hibernated", work: await this.hibernateReapedWork(workId) };
        return { state: "idle_warm", work: this.store.getWork(workId)! };
      }
      // Between turns, the durable Pi session can be resumed even after the terminal disappears.
      if (work.status === "idle_warm") {
        const error = this.validateColdWake(work);
        if (error) this.ownershipFriction(work, error);
        return { state: "idle_warm", work };
      }
      if (terminal === "absent" && !work.herdrAddress) {
        // A launch with an unknown outcome and no observed address may still appear in later inventory.
        if (this.store.listUnknownEffects(workId).some(effect => effect.kind === "herdr_work_start")) {
          this.ownershipFriction(work, "launch_unconfirmed");
          return { state: "unknown", workId };
        }
        if (work.status === "running" && step?.deliveryState === "pending") {
          return this.recoverPreLaunchStep(work, step, snapshot);
        }
      }
      await this.markDead(work, terminal === "absent" ? undefined : terminal);
      return { state: "failed", work: this.store.getWork(workId)!, reason: "herdr_dead" };
    }
    if (!this.hasTerminalCwd(work, terminal)) {
      if (step?.deliveryState === "sent") this.resetReceiptQuietWindow(step);
      this.ownershipFriction(work, "ownership_mismatch");
      return { state: "unknown", workId };
    }
    work = this.bindTerminal(work, terminal);
    if (step?.deliveryState === "pending") {
      const allowDone = this.store.getRuntimeMeta(stepReadyKey(workId, step.stepSeq)) === terminal.address;
      if (isPiIdleTerminal(terminal, { allowDone })) await this.deliverStep(work, step, terminal);
    } else if (work.status === "running" && work.currentStepSeq === nextSeq && step?.deliveryState === "sent" && !step.settledAt) {
      const settled = await this.observeMissingStepLocked(work, step, terminal);
      if (settled) return settled;
    }
    if (work.status === "idle_warm") return { state: "idle_warm", work };
    return { state: "running", work, address: terminal.address, herdrStatus: terminal.status ?? null };
  }

  private async reconcile(work: WorkRecord): Promise<InspectResult> {
    const workId = work.workId;
    if (isTerminalWorkStatus(work.status)) return { state: "terminal", work };
    const pendingClose = this.store.getRuntimeMeta<LeaseCloseMeta>(leaseCloseKey(workId));
    if (pendingClose) {
      try {
        const finished = await this.finishPendingCloseLocked(work, pendingClose);
        return finished.outcome === "confirmation_required" ? { state: "unknown", workId } : { state: "terminal", work: finished.work };
      } catch {
        // The committed close stays durable; the next poll retries it instead of failing the lease.
        return { state: "unknown", workId };
      }
    }
    if (work.status === "hibernated") return { state: "hibernated", work };
    if (work.currentStepSeq > 0 || work.status === "idle_warm") return this.reconcileStep(work);
    const pending = this.store.getPendingResume(workId);
    if (pending) {
      const resumed = await this.resumeLocked(work, pending);
      work = this.store.getWork(workId)!;
      if (isTerminalWorkStatus(work.status)) return { state: "terminal", work };
      if (resumed.outcome !== "sent" && resumed.outcome !== "superseded") return { state: "unknown", workId };
    }
    const receipt = await this.readAndApplyReceipt(work);
    if (receipt) return receipt;
    const snapshot = await this.readInventory();
    const bound = this.findTerminal(snapshot, work);
    if (bound === "unknown" || bound === "ownership_mismatch") {
      if (bound === "ownership_mismatch") this.ownershipFriction(work, bound);
      return { state: "unknown", workId };
    }
    if (bound !== "absent" && bound.state === "finished" || bound === "absent" && work.herdrAddress !== null) {
      // Recheck after the inventory round-trip, which can race the worker's final write.
      const lateReceipt = await this.readAndApplyReceipt(work);
      if (lateReceipt) return lateReceipt;
      await this.markDead(work, bound === "absent" ? undefined : bound);
      return { state: "failed", work: this.store.getWork(workId)!, reason: "herdr_dead" };
    }
    if (work.herdrAddress === null || this.launchMeta(workId).sendState !== "sent") {
      const started = await this.startLocked(work, snapshot);
      const updated = this.store.getWork(workId)!;
      if (started.outcome === "started" || started.outcome === "rebound") {
        return { state: "running", work: updated, address: started.address, herdrStatus: null };
      }
      if (started.outcome === "failed") return { state: "failed", work: updated, reason: updated.errorReason };
      return { state: "unknown", workId };
    }
    if (bound === "absent") return { state: "unknown", workId };
    this.store.clearRuntimeMeta(`ownership:${workId}`);
    return { state: "running", work, address: bound.address, herdrStatus: bound.status ?? null };
  }

  async inspectOne(workId: string): Promise<InspectResult> {
    return this.store.withWorkLock(workId, async () => {
      const work = this.store.getWork(workId);
      return work ? this.reconcile(work) : { state: "unknown", workId };
    });
  }

  async pollActive(): Promise<InspectResult[]> {
    const results: InspectResult[] = [];
    for (const work of this.store.listUnsettledWorks()) {
      if (work.status !== "hibernated" || this.store.getRuntimeMeta(leaseCloseKey(work.workId))) results.push(await this.inspectOne(work.workId));
    }
    return results;
  }

  private expired(since: string | null, ttlMs: number): boolean {
    return since !== null && this.now() - Date.parse(since) >= ttlMs;
  }

  async reapIdleLeases(): Promise<void> {
    for (const { workId, status } of this.store.listUnsettledWorks()) {
      if (status !== "idle_warm") continue;
      await this.store.withWorkLock(workId, async () => {
        const work = this.store.getWork(workId);
        if (work?.status !== "idle_warm" || !this.expired(work.idleSinceAt, this.deps.idleTtlMs ?? 20 * 60 * 1000)) return;
        if (this.store.getRuntimeMeta(leaseCloseKey(workId))) return;
        const sessionError = this.validateColdWake(work);
        if (sessionError) {
          this.ownershipFriction(work, sessionError);
          return;
        }
        if (!await this.reapTerminal(work)) return;
        await this.hibernateReapedWork(workId);
      });
    }
  }

  private async hibernateReapedWork(workId: string): Promise<WorkRecord> {
    const sleeping = this.store.atomic(() => {
      this.store.updateWork(workId, { herdrAddress: null });
      const { work } = this.store.transitionWork(workId, "hibernated");
      this.store.clearRuntimeMeta(`idle_reap:${workId}`);
      this.store.clearRuntimeMeta(terminalReboundKey(workId));
      return work;
    });
    await this.notify({ workId, status: "hibernated", stepSeq: sleeping.currentStepSeq, summary: sleeping.summary, reason: null, silent: true });
    return sleeping;
  }

  private async recoverPreLaunchStep(
    work: WorkRecord,
    step: WorkStepRecord,
    snapshot: LocalInventoryResult,
  ): Promise<InspectResult> {
    const { workId } = work;
    const repo = this.deps.policy.current().repos?.get(work.repo);
    if (!repo || !work.worktreePath || !work.sessionPath || !work.taskPath) return { state: "unknown", workId };
    let worktreePath: string;
    try {
      worktreePath = this.trustedWorktreePath(work.worktreePath, repo);
      // Canonicalization follows symlinks, so also check the recorded directory entry.
      if (!lstatSync(resolve(work.worktreePath), { throwIfNoEntry: false })?.isDirectory() ||
          !lstatSync(worktreePath, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error("invalid_worktree_path");
      }
    } catch {
      this.ownershipFriction(work, "invalid_worktree_path");
      return { state: "unknown", workId };
    }
    if (work.piSessionId !== null) {
      const sessionError = this.validateColdWake(work);
      if (sessionError) {
        this.ownershipFriction(work, sessionError);
        return { state: "unknown", workId };
      }
    }
    if (snapshot === "unknown" || localTerminalOccupiesWorkspace(worktreePath, snapshot) !== "clear") {
      this.ownershipFriction(work, "ownership_mismatch");
      return { state: "unknown", workId };
    }
    try {
      this.store.clearRuntimeMeta(stepReadyKey(workId, step.stepSeq));
      const address = await this.runPi(work, worktreePath, work.sessionPath);
      const current = this.store.getWork(workId)!;
      const ready = await this.waitForPiIdle(current, address);
      if (!ready) return { state: "running", work: current, address, herdrStatus: null };
      if (ready.state === "finished") {
        await this.markDead(current, ready);
        return { state: "failed", work: this.store.getWork(workId)!, reason: "herdr_dead" };
      }
      await this.deliverStep(current, step, ready);
      return { state: "running", work: this.store.getWork(workId)!, address: ready.address, herdrStatus: ready.status ?? null };
    } catch {
      return { state: "unknown", workId };
    }
  }

  private async reapTerminal(work: WorkRecord): Promise<boolean> {
    const key = `idle_reap:${work.workId}`;
    const cleared = (inventory: LocalInventoryResult) => {
      if (inventory !== "unknown" && this.findTerminal(inventory, work) === "absent" && work.worktreePath &&
          localTerminalOccupiesWorkspace(work.worktreePath, inventory) === "clear" && !this.validateColdWake(work) &&
          !this.store.listUnknownEffects(work.workId).some(effect => effect.kind === "herdr_work_start")) return true;
      this.ownershipFriction(work, "idle_reap_ownership_unconfirmed");
      return false;
    };
    const snapshot = await this.readInventory();
    let bound = this.findTerminal(snapshot, work);
    if (bound === "absent") return cleared(snapshot);
    if (typeof bound === "string" || !this.hasTerminalCwd(work, bound)) {
      this.ownershipFriction(work, "idle_reap_ownership_unconfirmed");
      return false;
    }
    try {
      if (bound.state === "live") {
        const address = bound.address;
        this.store.setRuntimeMeta(key, work.idleSinceAt);
        await this.deps.hcExec(["kill", address]);
        const afterKill = await this.readInventory();
        bound = this.findTerminal(afterKill, work);
        if (bound === "absent") return cleared(afterKill);
        if (typeof bound === "string" || bound.address !== address || bound.state !== "finished" || !this.hasTerminalCwd(work, bound)) {
          this.ownershipFriction(work, "idle_reap_kill_unconfirmed");
          return false;
        }
      }
      await this.deps.hcExec(["rm", bound.address]);
      return cleared(await this.readInventory());
    } catch { /* An unconfirmed removal must preserve the work record. */ }
    this.ownershipFriction(work, "idle_reap_removal_unconfirmed");
    return false;
  }

  private logCleanupUnavailable(work: WorkRecord) {
    runtimeLog("工作树回收条件无法核实，已保留现场", undefined, { component: "herdr_executor", level: "warn",
      errorKey: "durable_worktree_cleanup_unavailable", workId: work.workId, channelId: work.channelId, repo: work.repo });
  }

  async archiveStaleHibernatedLeases(): Promise<void> {
    for (const { workId, status } of this.store.listUnsettledWorks()) {
      if (status !== "hibernated") continue;
      await this.store.withWorkLock(workId, async () => {
        const work = this.store.getWork(workId);
        if (work?.status !== "hibernated" || !work.worktreePath ||
          !this.expired(work.hibernatedAt, this.deps.archiveTtlMs ?? 7 * 24 * 60 * 60 * 1000)) return;
        if (this.store.getRuntimeMeta(leaseCloseKey(workId))) return;
        let cleanliness: WorktreeCleanliness | undefined;
        const key = `archive_preserved:${workId}`;
        if (this.store.getRuntimeMeta(key) === work.hibernatedAt) return;
        const audit = closeAudit({ disposition: "done" });
        const preserve = (reason: string) => this.store.atomic(() => {
          this.store.recordLeaseAudit(work, { ...audit, action: "blocked", worktreeState: cleanliness ?? "unavailable", details: { reason } });
          this.store.setRuntimeMeta(key, work.hibernatedAt);
          this.ownershipFriction(work, reason);
        });
        const checkInventory = async () => {
          const snapshot = await this.readInventory();
          const bound = this.findTerminal(snapshot, work);
          if (snapshot === "unknown" || bound === "unknown") {
            this.logCleanupUnavailable(work);
            if (this.store.getRuntimeMeta(`ownership:${workId}`) !== "archive_inventory_unavailable") {
              this.store.recordLeaseAudit(work, { ...audit, action: "blocked", worktreeState: "unavailable", details: { reason: "archive_inventory_unavailable" } });
            }
            this.ownershipFriction(work, "archive_inventory_unavailable");
            return false;
          }
          if (bound !== "absent" || localTerminalOccupiesWorkspace(work.worktreePath!, snapshot) !== "clear") {
            preserve("archive_workspace_unconfirmed");
            return false;
          }
          return true;
        };
        if (!await checkInventory()) return;
        const repo = this.deps.policy.current().repos.get(work.repo);
        const port = this.port();
        try {
          if (repo && lstatSync(repo.repoRoot, { throwIfNoEntry: false })?.isDirectory()) {
            cleanliness = await port.inspectCleanliness?.(repo.repoRoot, repo.baseBranch, work.worktreePath);
          }
        } catch { /* Preserve when cleanliness cannot be determined. */ }
        if (cleanliness !== "clean" || !repo) {
          preserve(`archive_${cleanliness ?? "unavailable"}`);
          return;
        }
        if (!this.deliveryReady(work)) { preserve("archive_delivery_incomplete"); return; }
        if (!await checkInventory()) return;
        let cleanup: WorktreeCleanupResult | undefined;
        try { cleanup = await port.cleanup(repo.repoRoot, repo.baseBranch, workId, work.worktreePath); }
        catch { /* Preserve when removal cannot be confirmed. */ }
        if (cleanup?.status !== "removed") {
          this.logCleanupUnavailable(work);
          preserve("archive_removal_unconfirmed");
          return;
        }
        this.store.atomic(() => {
          this.store.updateWork(workId, { worktreePath: null });
          this.store.transitionWork(workId, "done");
          this.store.recordLeaseAudit(work, { ...audit, action: "close", worktreeState: "clean", details: { reason: "archived_idle_lease" } });
          this.clearReceiptTracking(work);
          this.store.appendHandoffEvent({ channelId: work.channelId, repo: work.repo, workId, kind: "lease_closed",
            payload: { status: "done", reason: "archived_idle_lease" } });
        });
        await this.notify({ workId, status: "done", stepSeq: work.currentStepSeq, summary: work.summary, reason: "archived_idle_lease", silent: true });
      });
    }
  }

  private deliveryReady(work: WorkRecord): boolean {
    if (work.status === "blocked" || work.currentStepSeq !== work.consumedStepSeq || this.store.listOpenGates(work.workId).length) return false;
    if (!work.currentStepSeq) return true; // Legacy, non-stepped lease. Git still has to be clean.
    const step = this.store.getWorkStep(work.workId, work.currentStepSeq);
    return step?.outcomeStatus === "completed" && !step.pendingActions.length &&
      (step.deliveryReadiness === null || step.deliveryReadiness === "ready_to_close");
  }

  /** An explicit discard stops the worker and retains unpushed files for recovery. */
  async stop(workId: string, request: CloseWorkDisposition | CloseDisposition,
    card?: { stepSeq: number; stillCurrent: () => boolean; confirmation?: boolean }, actor?: CloseActor): Promise<StopResult> {
    return this.store.withWorkLock(workId, async () => {
      const work = this.store.getWork(workId);
      if (!work) return { outcome: "not_found" };
      const disposition = request === "complete_clean" ? "done" : request === "handoff_preserve" ? "handed_off"
        : request === "discard_unpushed" ? "stopped" : request;
      const intent: LeaseCloseMeta = { disposition, worktreeRemoved: false, ...(actor && { actor }),
        ...(request === "discard_unpushed" && { discard: true }) };
      const denied = (reason: string) => this.store.recordLeaseAudit(work, { ...closeAudit(intent), action: "blocked",
        worktreeState: work.worktreePath ? "unavailable" : "removed", details: { reason } });
      if (isTerminalWorkStatus(work.status)) {
        denied("already_terminal");
        return { outcome: work.status === disposition ? "already_terminal" : "disposition_conflict", status: work.status };
      }
      if (card && (!card.stillCurrent() || work.currentStepSeq !== card.stepSeq || (!card.confirmation &&
        (work.consumedStepSeq !== card.stepSeq || (work.status !== "idle_warm" && work.status !== "hibernated"))))) {
        denied("stale_step");
        return { outcome: "stale_step" };
      }
      const existing = this.store.getRuntimeMeta<LeaseCloseMeta>(leaseCloseKey(workId));
      if (existing) denied("close_already_pending");
      const finished = await this.finishPendingCloseLocked(work, existing ?? intent, !card || !!card.confirmation);
      if (finished.outcome === "confirmation_required") return finished;
      if (existing && existing.disposition !== disposition) return { outcome: "disposition_conflict", status: finished.work.status };
      return finished;
    });
  }

  /** Commits a handoff that keeps the terminal, the worktree and every other resource for the operator. */
  private commitPreservedCloseLocked(work: WorkRecord): WorkRecord {
    const { workId } = work;
    return this.store.atomic(() => {
      this.store.transitionWork(workId, "handed_off", { errorReason: "forced_handoff" });
      this.clearReceiptTracking(work);
      this.store.supersedeOpenGates(workId);
      this.store.recordFriction({ kind: "forced_handoff", workId, repo: work.repo, summary: "Work handed off to a human operator",
        details: { herdrAddress: work.herdrAddress, worktreePath: work.worktreePath } });
      this.store.appendHandoffEvent({ channelId: work.channelId, repo: work.repo, workId, kind: "lease_closed",
        payload: { status: "handed_off", herdr: "preserved", worktreeStatus: null } });
      this.store.clearRuntimeMeta(leaseCloseKey(workId));
      this.store.clearRuntimeMeta(stepReadyKey(workId, work.currentStepSeq));
      this.store.clearRuntimeMeta(terminalReboundKey(workId));
      return this.store.getWork(workId)!;
    });
  }

  /**
   * Finishes a close intent that was persisted before its destructive steps ran. Called while holding the work lock, so
   * a restarted executor, a watchdog poll and an operator retry all converge the same interrupted close exactly once.
   */
  private async finishPendingCloseLocked(work: WorkRecord, pendingClose: LeaseCloseMeta, notify = true):
    Promise<Extract<StopResult, { outcome: "committed_terminal" | "confirmation_required" }>> {
    const { workId } = work;
    const { disposition } = pendingClose;
    const closeKey = leaseCloseKey(workId);
    const worktreeAlreadyRemoved = pendingClose.worktreeRemoved === true;
    const audit = closeAudit(pendingClose);
    let inspection: WorktreeInspection = worktreeAlreadyRemoved ? { worktreeState: "clean" } : await this.inspectWorktree(work);
    const refuse = (reason: string) => {
      this.store.atomic(() => {
        this.store.recordLeaseAudit(work, { ...audit, action: "blocked", worktreeState: inspection.worktreeState,
          details: { reason, stepSeq: work.currentStepSeq, aheadCount: inspection.aheadCount } });
        this.store.clearRuntimeMeta(closeKey);
      });
      return { outcome: "confirmation_required", workId, stepSeq: work.currentStepSeq, reason, ...inspection } as const;
    };
    if (disposition === "handed_off") {
      const handed = this.store.atomic(() => {
        this.store.recordLeaseAudit(work, { ...audit, action: "handoff", worktreeState: inspection.worktreeState });
        return this.commitPreservedCloseLocked(work);
      });
      if (notify) await this.notify({ workId, status: "handed_off", summary: handed.summary, reason: "forced_handoff" });
      return { outcome: "committed_terminal", work: handed, herdr: "preserved", worktree: null };
    }
    if (disposition === "stopped" && work.worktreePath && !pendingClose.discard && inspection.worktreeState !== "clean") {
      return refuse(inspection.worktreeState);
    }
    if (disposition === "done" && !worktreeAlreadyRemoved) {
      if (inspection.worktreeState !== "clean") return refuse(inspection.worktreeState);
      if (!this.deliveryReady(work)) return refuse("delivery_incomplete");
    }
    // Persist the authorized intent before the first external side effect, including operator attribution.
    this.store.setRuntimeMeta(closeKey, pendingClose);
    // A persisted removal receipt is final. The address may already belong to a new process.
    const bound = worktreeAlreadyRemoved ? "absent" : this.findTerminal(await this.readInventory(), work);
    let herdr: HerdrStopOutcome;
    if (typeof bound === "string") {
      herdr = bound === "absent" && this.store.listUnknownEffects(workId).some(effect => effect.kind === "herdr_work_start")
        ? "unknown" : bound;
    } else {
      try {
        if (bound.state === "live") await this.deps.hcExec(["kill", bound.address]);
        const afterKill = this.findTerminal(await this.readInventory(), work);
        if (afterKill === "absent") herdr = "killed";
        else if (typeof afterKill === "string") herdr = afterKill;
        else if (afterKill.state === "finished") {
          await this.deps.hcExec(["rm", afterKill.address]);
          herdr = "killed";
        } else herdr = "unknown";
      } catch { herdr = "unknown"; }
    }
    if (pendingClose.discard && herdr !== "killed" && herdr !== "absent") return refuse("terminal_unconfirmed");
    let worktree: WorktreeCleanupResult | null = null;
    if (work.worktreePath && worktreeAlreadyRemoved) {
      worktree = { status: "removed" };
    } else if (work.worktreePath && (herdr === "killed" || herdr === "absent")) {
      const repo = this.deps.policy.current().repos.get(work.repo);
      try {
        const snapshot = await this.readInventory();
        if (!repo || snapshot === "unknown" || localTerminalOccupiesWorkspace(work.worktreePath, snapshot) !== "clear") {
          worktree = { status: "unavailable", reason: "workspace_unconfirmed" };
        } else {
          inspection = await this.inspectWorktree(work);
          const state = inspection.worktreeState;
          worktree = state === "clean" ? await this.port().cleanup(repo.repoRoot, repo.baseBranch, workId, work.worktreePath)
            : state === "unavailable" ? { status: "unavailable", reason: state } : { status: "blocked", reason: state };
        }
      } catch {
        worktree = { status: "unavailable" };
      }
      if (worktree.status === "removed") {
        this.store.setRuntimeMeta(closeKey, { ...pendingClose, worktreeRemoved: true } satisfies LeaseCloseMeta);
      }
    }
    if (worktree?.status === "blocked" && (worktree.reason === "dirty_worktree" || worktree.reason === "unpushed_commits")) {
      inspection = { worktreeState: "dirty_or_ahead" };
    }
    if (worktree?.status === "unavailable") this.logCleanupUnavailable(work);
    if (disposition === "done" && worktree?.status !== "removed") return refuse(worktree?.reason ?? "cleanup_unconfirmed");
    const updated = this.store.atomic(() => {
      this.store.recordLeaseAudit(work, { ...audit, action: disposition === "done" ? "close" : pendingClose.discard ? "discard" : "stop",
        worktreeState: inspection.worktreeState, details: { herdr, worktree, aheadCount: inspection.aheadCount } });
      if (herdr === "unknown" || herdr === "ownership_mismatch") this.ownershipFriction(work, herdr);
      if (worktree && worktree.status !== "removed") {
        this.store.recordFriction({ kind: "watchdog_alert", workId, repo: work.repo, summary: "Worktree could not be removed after stop",
          details: { worktree, herdr } });
      } else if (worktree?.status === "removed") {
        this.store.updateWork(workId, { worktreePath: null });
      }
      this.store.transitionWork(workId, disposition, disposition === "done" ? {} : { errorReason: "stopped" });
      this.clearReceiptTracking(work);
      this.store.supersedeOpenGates(workId);
      this.store.appendHandoffEvent({ channelId: work.channelId, repo: work.repo, workId, kind: "lease_closed",
        payload: { status: disposition, herdr, worktreeStatus: worktree?.status ?? null } });
      this.store.clearRuntimeMeta(closeKey);
      this.store.clearRuntimeMeta(stepReadyKey(workId, work.currentStepSeq));
      this.store.clearRuntimeMeta(terminalReboundKey(workId));
      return this.store.getWork(workId)!;
    });
    if (notify) await this.notify({ workId, status: disposition, summary: updated.summary, reason: disposition === "done" ? "closed" : "stopped" });
    return { outcome: "committed_terminal", work: updated, herdr, worktree };
  }
}

function taskPrompt(intent: string, taskPath: string): string {
  return `${intent}\n\nYour full task is in "${taskPath}". Read it first, work only inside the isolated worktree it names, ` +
    `and finish by writing the receipt file it specifies.`;
}

