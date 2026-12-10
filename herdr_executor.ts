import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ControlStore, FrictionKind, GateRecord, WorkRecord, WorkStatus } from "./control_store.ts";
import { isLocalTerminalAddress, listLocalHerdrInventory, type LocalInventoryResult, type LocalTerminal, type LocalTerminalAddress } from "./herdr_inventory.ts";
import { gitWorktrees, type WorktreeCleanupResult } from "./durable_worktree.ts";
import type { PolicyProvider, RepoPolicy } from "./policy_provider.ts";
import { isTerminalWorkStatus } from "./control_store.ts";
import { redactOutbound } from "./text_redact.ts";

export type { WorkStatus } from "./control_store.ts";

// ----- worktree isolation -----

/** The slice of durable_worktree.ts the executor relies on; tests inject an in-memory fake. */
export interface WorktreePort {
  path(repoRoot: string, baseBranch: string | null, workId: string): string;
  ensure(repoRoot: string, baseBranch: string | null, workId: string, workspace: string): Promise<void>;
  cleanup(repoRoot: string, baseBranch: string | null, workId: string, workspace: string): Promise<WorktreeCleanupResult>;
}

/** A Bot-owned branch per work: never `main`, never the registered checkout. */
export function worktreeBranch(workId: string): string {
  return `durable/${createHash("sha256").update(workId, "utf8").digest("hex").slice(0, 12)}`;
}

export function gitWorktreePort(trustedRoots: readonly string[], options: { worktreeParentOverride?: string } = {}): WorktreePort {
  const provider = gitWorktrees(trustedRoots, options);
  const asWorkflow = (repoRoot: string, baseBranch: string | null) => ({ repoRoot, baseBranch: baseBranch ?? undefined, version: 2 } as never);
  return {
    path: (repoRoot, baseBranch, workId) => provider.path(asWorkflow(repoRoot, baseBranch), createHash("sha256").update(workId, "utf8").digest("hex")),
    ensure: async (repoRoot, baseBranch, workId, workspace) =>
      provider.ensure(asWorkflow(repoRoot, baseBranch), createHash("sha256").update(workId, "utf8").digest("hex"), workspace, false),
    cleanup: async (repoRoot, baseBranch, workId, workspace) =>
      provider.cleanup!(asWorkflow(repoRoot, baseBranch), createHash("sha256").update(workId, "utf8").digest("hex"), workspace),
  };
}

// ----- receipt contract -----

export type ReceiptStatus = "completed" | "blocked" | "failed";

export interface WorkReceiptGate {
  kind: string;
  title: string;
  payload: string | Record<string, unknown>;
  options?: readonly string[];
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

export type ReceiptParseResult = { ok: true; receipt: WorkReceipt } | { ok: false; error: string };
export type ReceiptGateCheck = { ok: true; gate: WorkReceiptGate } | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseWorkReceipt(text: string, workId: string): ReceiptParseResult {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { ok: false, error: "receipt_invalid_json" }; }
  if (!isPlainObject(parsed)) return { ok: false, error: "receipt_not_an_object" };
  if (parsed.version !== 1) return { ok: false, error: "receipt_unsupported_version" };
  if (parsed.workId !== workId) return { ok: false, error: "receipt_work_id_mismatch" };
  if (parsed.status !== "completed" && parsed.status !== "blocked" && parsed.status !== "failed") return { ok: false, error: "receipt_invalid_status" };
  if (typeof parsed.summary !== "string" || parsed.summary.length > receiptLimits.summary) return { ok: false, error: "receipt_invalid_summary" };
  if (parsed.artifacts !== undefined && (!Array.isArray(parsed.artifacts) || parsed.artifacts.length > receiptLimits.artifacts ||
    !parsed.artifacts.every(item => typeof item === "string" && item.length <= 500))) return { ok: false, error: "receipt_invalid_artifacts" };
  if (parsed.updatedAt !== undefined && typeof parsed.updatedAt !== "string") return { ok: false, error: "receipt_invalid_updated_at" };
  const receipt: WorkReceipt = { version: 1, workId, status: parsed.status, summary: parsed.summary };
  if (parsed.artifacts) receipt.artifacts = [...parsed.artifacts as string[]];
  if (parsed.gate !== undefined) receipt.gate = parsed.gate;
  if (typeof parsed.updatedAt === "string") receipt.updatedAt = parsed.updatedAt;
  return { ok: true, receipt };
}

/** A blocked receipt must carry a usable gate; anything else makes the Bot open a fallback alert instead. */
export function validateReceiptGate(value: unknown): ReceiptGateCheck {
  if (!isPlainObject(value)) return { ok: false, error: "receipt_invalid_gate" };
  if (typeof value.kind !== "string" || !receiptLimits.kind.test(value.kind)) return { ok: false, error: "receipt_invalid_gate_kind" };
  if (typeof value.title !== "string" || !value.title.trim() || value.title.length > receiptLimits.title) return { ok: false, error: "receipt_invalid_gate_title" };
  if (typeof value.payload === "string") {
    if (value.payload.length > receiptLimits.payload) return { ok: false, error: "receipt_invalid_gate_payload" };
  } else if (!isPlainObject(value.payload) || JSON.stringify(value.payload).length > receiptLimits.payload) return { ok: false, error: "receipt_invalid_gate_payload" };
  if (value.options !== undefined && (!Array.isArray(value.options) || value.options.length > receiptLimits.options ||
    !value.options.every(option => typeof option === "string" && option.trim() && option.length <= 100))) return { ok: false, error: "receipt_invalid_gate_options" };
  return { ok: true, gate: { kind: value.kind, title: value.title, payload: value.payload as WorkReceiptGate["payload"],
    ...(value.options === undefined ? {} : { options: [...value.options as string[]] }) } };
}

/** What the worker is told at launch. Paths are local to the Bot host and never leave it. */
export function renderTask(input: { workId: string; objective: string; repo: string; worktreePath: string; branch: string; baseBranch: string | null;
  taskPath: string; receiptPath: string }): string {
  return [
    "# Work " + input.workId,
    "",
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
    `2. Commit your changes on \`${input.branch}\`. Do not push, merge or open pull requests unless the goal says so.`,
    "3. Do not read or print credentials, settings files or secrets. Never put tokens, passwords or private keys in the receipt.",
    `4. The receipt file \`${input.receiptPath}\` is the ONLY completion contract. The Bot does not read your transcript for an outcome.`,
    "",
    "## Receipt contract",
    "",
    "Write exactly one JSON object to `" + input.receiptPath + "` when you are done, blocked or failing:",
    "",
    "```json",
    "{",
    '  "version": 1,',
    `  "workId": ${JSON.stringify(input.workId)},`,
    '  "status": "completed" | "blocked" | "failed",',
    '  "summary": "What you did, what changed, and anything the operator must know.",',
    '  "artifacts": ["optional list of files, commits or URLs you produced"],',
    '  "gate": { "kind": "approval", "title": "Short question", "payload": "What you need decided", "options": ["Approve", "Reject"] },',
    '  "updatedAt": "2026-01-01T00:00:00.000Z"',
    "}",
    "```",
    "",
    "- `completed`: the goal is achieved. Put a self-contained summary in `summary`.",
    "- `blocked`: you need a human decision. `gate` is REQUIRED: `kind` is a short lowercase identifier, `title` is one line,",
    "  `payload` is the exact question or draft, `options` lists the allowed answers. Omit or malform `gate` and the Bot opens an alert gate instead.",
    "- `failed`: the goal cannot be achieved. Explain why in `summary`.",
    "- Write the receipt once, atomically (write a temp file in the same directory, then rename it over the target). Do not rewrite it later.",
    "",
  ].join("\n");
}

// ----- executor -----

export interface WorkUpdateEvent { workId: string; status: WorkStatus; summary: string | null; reason: string | null }
export interface GateOpenedEvent { gate: GateRecord; work: WorkRecord }

export interface HerdrExecutorDeps {
  store: ControlStore;
  stateDir: string;
  policy: PolicyProvider;
  /** Runs a Herdr CLI command. Inventory is read through herdr_inventory.ts, never through this hook directly. */
  hcExec: (args: readonly string[]) => Promise<string>;
  worktrees?: WorktreePort;
  onWorkUpdate?: (event: WorkUpdateEvent) => Promise<void> | void;
  onGateOpened?: (event: GateOpenedEvent) => Promise<void> | void;
}

export type TerminalWorkStatus = "stopped" | "handed_off";
export type HerdrStopOutcome = "killed" | "absent" | "unknown" | "ownership_mismatch" | "preserved";

export type StartResult =
  | { outcome: "started" | "rebound"; workId: string; address: LocalTerminalAddress; worktreePath: string }
  | { outcome: "ignored_terminal"; status: WorkStatus }
  | { outcome: "unknown"; reason: "inventory_unavailable" }
  | { outcome: "failed"; workId: string; reason: string };

export type SendResult =
  | { outcome: "sent"; workId: string; address: LocalTerminalAddress; launched: boolean }
  | { outcome: "ignored_terminal"; status: WorkStatus }
  | { outcome: "not_found" }
  | { outcome: "unknown"; reason: "inventory_unavailable" }
  | { outcome: "failed"; workId: string; reason: string };

export type InspectResult =
  | { state: "terminal"; work: WorkRecord }
  | { state: "done" | "failed"; work: WorkRecord; reason: string | null }
  | { state: "blocked"; work: WorkRecord; gate: GateRecord }
  | { state: "running"; work: WorkRecord; address: LocalTerminalAddress; herdrStatus: string | null }
  | { state: "unknown"; workId: string };

export type StopResult =
  | { outcome: "not_found" }
  | { outcome: "already_terminal" | "disposition_conflict"; status: WorkStatus }
  | { outcome: "committed_terminal"; work: WorkRecord; herdr: HerdrStopOutcome; worktree: WorktreeCleanupResult | null };

/** Real path of a directory that may not exist yet, so trust checks compare canonical forms. */
function canonicalDirectory(path: string) {
  const absolute = resolve(path);
  try { return realpathSync.native(absolute); } catch { /* Not created yet. */ }
  try { return join(realpathSync.native(dirname(absolute)), basename(absolute)); } catch { return absolute; }
}

export function herdrTerminalName(workId: string): string {
  return `bot-${createHash("sha256").update(workId, "utf8").digest("hex").slice(0, 16)}`;
}

interface LaunchMeta { sendState: "pending" | "unknown" | "sent" }
const launchKey = (workId: string) => `launch:${workId}`;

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
    const dir = join(this.deps.stateDir, "works", workId);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) throw new Error("unsafe_work_dir");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  private launchMeta(workId: string): LaunchMeta {
    const meta = this.store.getRuntimeMeta<Partial<LaunchMeta>>(launchKey(workId));
    return { sendState: "pending", ...meta };
  }

  private findTerminal(snapshot: Exclude<LocalInventoryResult, "unknown">, work: WorkRecord): LocalTerminal | undefined {
    const name = herdrTerminalName(work.workId);
    return snapshot.terminals.find(terminal => terminal.address === work.herdrAddress || (terminal.name === name && work.herdrAddress === null));
  }

  private async notify(event: WorkUpdateEvent): Promise<void> {
    await this.deps.onWorkUpdate?.(event);
  }

  private async failWork(work: WorkRecord, reason: string, summary: string | null, friction: { kind: FrictionKind; summary: string; details?: Record<string, unknown> }): Promise<void> {
    this.store.transitionWork(work.workId, "failed", { summary: summary === null ? null : redactOutbound(summary, this.secrets()).slice(0, 1_500) || null, errorReason: reason });
    this.store.supersedeOpenGates(work.workId);
    const updated = this.store.getWork(work.workId)!;
    this.store.recordFriction({ kind: friction.kind, workId: work.workId, repo: work.repo, summary: friction.summary, details: friction.details ?? {} });
    await this.notify({ workId: work.workId, status: "failed", summary: updated.summary, reason });
  }

  private launchFailure(reason: string) {
    return { kind: "herdr_dead" as const, summary: `Work could not be launched in its isolated worktree (${reason})`, details: { error: reason } };
  }

  /** Launches Pi inside the isolated worktree and records the terminal address before any message is sent. */
  private async launch(work: WorkRecord, repo: RepoPolicy): Promise<{ address: LocalTerminalAddress; worktreePath: string }> {
    const port = this.port();
    const worktreePath = canonicalDirectory(work.worktreePath ?? port.path(repo.repoRoot, repo.baseBranch, work.workId));
    if (worktreePath === canonicalDirectory(repo.repoRoot)) throw new Error("invalid_worktree_path");
    const roots = this.deps.policy.current().trustedRoots.map(canonicalDirectory);
    if (!roots.some(root => {
      const child = relative(root, worktreePath);
      return child && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
    })) throw new Error("invalid_worktree_path");
    try {
      await port.ensure(repo.repoRoot, repo.baseBranch, work.workId, worktreePath);
    } catch (error) {
      throw new Error(`worktree_unavailable:${error instanceof Error ? error.message : "unknown"}`);
    }
    const dir = this.workDir(work.workId);
    const taskPath = join(dir, "task.md");
    const receiptPath = join(dir, "receipt.json");
    const sessionPath = join(dir, "session.jsonl");
    const branch = worktreeBranch(work.workId);
    writeFileSync(taskPath, renderTask({ workId: work.workId, objective: work.objective, repo: repo.repository, worktreePath, branch, baseBranch: repo.baseBranch,
      taskPath, receiptPath }), { mode: 0o600 });
    this.store.updateWork(work.workId, { worktreePath, branchName: branch, taskPath, receiptPath, sessionPath });

    const seq = this.store.listEffects(work.workId).length + 1;
    const effectId = createHash("sha256").update(`herdr_work_start:${work.workId}:${seq}`, "utf8").digest("hex");
    this.store.recordEffect({ effectId, workId: work.workId, kind: "herdr_work_start", payload: { worktreePath, branch, terminalName: herdrTerminalName(work.workId) } });
    this.store.markEffectUnknown(effectId);
    const { piBin } = this.deps.policy.current().herdr;
    let raw: string;
    try {
      raw = await this.deps.hcExec(["run", "--json", "--bg", "--name", herdrTerminalName(work.workId), "--cwd", worktreePath, "--no-parent", "--no-notify", "--",
        piBin, "--session", sessionPath]);
    } catch (error) {
      // A terminal may have started even though the command failed: keep the effect unknown for reconciliation.
      this.store.markEffectUnknown(effectId, error instanceof Error ? error.message : "hc_run_failed");
      throw new Error("hc_run_failed");
    }
    let parsed: { address?: unknown };
    try { parsed = JSON.parse(raw) as { address?: unknown }; } catch { this.store.markEffectUnknown(effectId, "invalid_herdr_response"); throw new Error("hc_run_failed"); }
    if (!isLocalTerminalAddress(parsed.address)) {
      this.store.markEffectUnknown(effectId, "invalid_local_terminal_address");
      throw new Error("hc_run_failed");
    }
    this.store.commitEffect(effectId, { address: parsed.address });
    this.store.updateWork(work.workId, { herdrAddress: parsed.address });
    return { address: parsed.address, worktreePath };
  }

  private async sendInitial(work: WorkRecord, address: LocalTerminalAddress): Promise<void> {
    if (this.launchMeta(work.workId).sendState === "sent") return;
    this.store.setRuntimeMeta(launchKey(work.workId), { sendState: "unknown" } satisfies LaunchMeta);
    await this.deps.hcExec(["send", address, initialPrompt(work)]);
    this.store.setRuntimeMeta(launchKey(work.workId), { sendState: "sent" } satisfies LaunchMeta);
  }

  async start(workId: string): Promise<StartResult> {
    return this.store.withWorkLock(workId, async () => {
      const work = this.store.getWork(workId);
      if (!work) throw new Error("work_not_found");
      if (isTerminalWorkStatus(work.status)) return { outcome: "ignored_terminal", status: work.status };
      const repo = this.deps.policy.current().repos.get(work.repo);
      if (!repo) throw new Error(`unknown_repository:${work.repo}`);
      const snapshot = await this.readInventory();
      if (snapshot === "unknown") return { outcome: "unknown", reason: "inventory_unavailable" };
      const bound = this.findTerminal(snapshot, work);
      if (bound?.state === "live") {
        const worktreePath = work.worktreePath ?? bound.cwd ?? this.port().path(repo.repoRoot, repo.baseBranch, work.workId);
    // Rebind only to a terminal running in our worktree; anything else belongs to someone else.
    if (work.worktreePath && bound.cwd && canonicalDirectory(bound.cwd) !== canonicalDirectory(work.worktreePath)) {
      throw new Error("herdr_terminal_worktree_mismatch");
    }
        this.store.updateWork(work.workId, { herdrAddress: bound.address, ...(work.worktreePath ? {} : { worktreePath }) });
        try {
          await this.sendInitial(work, bound.address);
        } catch (error) {
          await this.failWork(work, "herdr_dead", null, { kind: "herdr_dead", summary: "Bound Herdr terminal did not accept the initial message", details: { address: bound.address, state: "live", error: error instanceof Error ? error.message : "send_failed" } });
          return { outcome: "failed", workId, reason: "herdr_dead" };
        }
        return { outcome: "rebound", workId, address: bound.address, worktreePath };
      }
      if (bound?.state === "finished") {
        await this.markDead(work, bound, snapshot);
        return { outcome: "failed", workId, reason: "herdr_dead" };
      }
      try {
        const { address, worktreePath } = await this.launch(work, repo);
        await this.sendInitial(this.store.getWork(workId)!, address);
        return { outcome: "started", workId, address, worktreePath };
      } catch (error) {
        const reason = error instanceof Error ? error.message : "launch_failed";
        if (reason === "hc_run_failed") {
          // The launch effect stays unknown: a terminal may exist that this host could not bind.
          await this.failWork(work, "herdr_dead", null, { kind: "herdr_dead", summary: "Herdr run command failed; the launch effect is unknown", details: { address: null, state: "unknown", error: reason } });
        } else {
          await this.failWork(work, "launch_failed", null, this.launchFailure(reason));
        }
        return { outcome: "failed", workId, reason };
      }
    });
  }

  /** Delivers text to the live terminal. A work that was never launched is launched first; a dead terminal fails the work. */
  async send(workId: string, text: string): Promise<SendResult> {
    return this.store.withWorkLock(workId, async () => {
      const work = this.store.getWork(workId);
      if (!work) return { outcome: "not_found" };
      if (isTerminalWorkStatus(work.status)) return { outcome: "ignored_terminal", status: work.status };
      return this.deliver(work, text);
    });
  }

  /** After a gate is decided: clears the consumed receipt, returns the work to running and delivers the decision. */
  async resume(workId: string, text: string): Promise<SendResult> {
    return this.store.withWorkLock(workId, async () => {
      const work = this.store.getWork(workId);
      if (!work) return { outcome: "not_found" };
      if (isTerminalWorkStatus(work.status)) return { outcome: "ignored_terminal", status: work.status };
      if (work.status !== "blocked") return { outcome: "not_found" };
      if (work.receiptPath) rmSync(work.receiptPath, { force: true });
      this.store.transitionWork(workId, "running");
      return this.deliver(this.store.getWork(workId)!, text);
    });
  }

  private async deliver(work: WorkRecord, text: string): Promise<SendResult> {
    const snapshot = await this.readInventory();
    if (snapshot === "unknown") return { outcome: "unknown", reason: "inventory_unavailable" };
    const bound = this.findTerminal(snapshot, work);
    if (bound?.state === "live") {
      await this.deps.hcExec(["send", bound.address, text]);
      return { outcome: "sent", workId: work.workId, address: bound.address, launched: false };
    }
    if (work.herdrAddress !== null || bound?.state === "finished") {
      await this.markDead(work, bound, snapshot);
      return { outcome: "failed", workId: work.workId, reason: "herdr_dead" };
    }
    const repo = this.deps.policy.current().repos.get(work.repo);
    if (!repo) throw new Error(`unknown_repository:${work.repo}`);
    try {
      const { address } = await this.launch(work, repo);
      await this.deps.hcExec(["send", address, text]);
      return { outcome: "sent", workId: work.workId, address, launched: true };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "launch_failed";
      await this.failWork(work, "launch_failed", null, this.launchFailure(reason));
      return { outcome: "failed", workId: work.workId, reason };
    }
  }

  /** A finished or absent terminal with no receipt is a dead worker: fail once, record friction, stop polling. */
  private async markDead(work: WorkRecord, terminal: LocalTerminal | undefined, snapshot: Exclude<LocalInventoryResult, "unknown">): Promise<void> {
    const diagnostic = work.sessionPath ? readLatestAssistantText(work.sessionPath) : null;
    await this.failWork(work, "herdr_dead", diagnostic, { kind: "herdr_dead", summary: `Herdr terminal ${terminal ? "finished" : "absent"} without a receipt`, details: {
      address: terminal?.address ?? work.herdrAddress ?? null, state: terminal ? "finished" : "absent", exitCode: terminal?.exit_code ?? null,
      herdrStatus: terminal?.status ?? null, inventoryComplete: snapshot.complete,
      diagnostic: diagnostic === null ? null : redactOutbound(diagnostic, this.secrets()).slice(0, 1_500) || null } });
  }

  private async applyReceipt(work: WorkRecord, receiptPath: string): Promise<InspectResult> {
    const stat = lstatSync(receiptPath, { throwIfNoEntry: false });
    if (!stat) return { state: "unknown", workId: work.workId };
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 1024 * 1024) return { state: "unknown", workId: work.workId };
    const parsed = parseWorkReceipt(readFileSync(receiptPath, "utf8"), work.workId);
    if (!parsed.ok) return { state: "unknown", workId: work.workId };
    const { receipt } = parsed;
    const gateCheck = receipt.status === "blocked" && receipt.gate !== undefined ? validateReceiptGate(receipt.gate) : undefined;
    const summary = redactOutbound(receipt.summary, this.secrets()).slice(0, 1_500) || null;
    if (receipt.status === "completed") {
      this.store.transitionWork(work.workId, "done", { summary });
      const updated = this.store.getWork(work.workId)!;
      await this.notify({ workId: work.workId, status: "done", summary: updated.summary, reason: null });
      return { state: "done", work: updated, reason: null };
    }
    if (receipt.status === "failed") {
      this.store.transitionWork(work.workId, "failed", { summary, errorReason: "worker_failed" });
      this.store.supersedeOpenGates(work.workId);
      this.store.recordFriction({ kind: "manual_correction", workId: work.workId, repo: work.repo, summary: "Worker reported failure", details: { artifacts: receipt.artifacts ?? [] } });
      const updated = this.store.getWork(work.workId)!;
      await this.notify({ workId: work.workId, status: "failed", summary: updated.summary, reason: "worker_failed" });
      return { state: "failed", work: updated, reason: "worker_failed" };
    }
    const open = this.store.listOpenGates(work.workId).filter(gate => gate.status === "open");
    let gate: GateRecord;
    if (open.length) {
      gate = open[0]!;
    } else {
      if (gateCheck?.ok) {
        gate = this.store.openGate({ workId: work.workId, channelId: work.channelId, kind: gateCheck.gate.kind, title: gateCheck.gate.title, payload: gateCheck.gate.payload,
          contextRef: receiptPath });
      } else {
        gate = this.store.openGate({ workId: work.workId, channelId: work.channelId, kind: "alert", title: "Worker blocked without a valid gate",
          payload: summary ?? "The worker reported blocked but did not provide a decision payload.", contextRef: receiptPath });
        this.store.recordFriction({ kind: "watchdog_alert", workId: work.workId, repo: work.repo, summary: "Blocked receipt without a valid gate payload",
          details: { gateError: gateCheck ? gateCheck.error : "receipt_missing_gate" } });
      }
      await this.deps.onGateOpened?.({ gate, work: this.store.getWork(work.workId)! });
    }
    this.store.transitionWork(work.workId, "blocked", { summary });
    return { state: "blocked", work: this.store.getWork(work.workId)!, gate };
  }

  async inspectOne(workId: string): Promise<InspectResult> {
    return this.store.withWorkLock(workId, async () => {
      const work = this.store.getWork(workId);
      if (!work) return { state: "unknown", workId };
      if (isTerminalWorkStatus(work.status)) return { state: "terminal", work };
      if (work.receiptPath) {
        const applied = await this.applyReceipt(work, work.receiptPath);
        if (applied.state !== "unknown") return applied;
      }
      if (work.herdrAddress === null) return { state: "unknown", workId };
      const snapshot = await this.readInventory();
      if (snapshot === "unknown") return { state: "unknown", workId };
      const bound = this.findTerminal(snapshot, work);
      if (bound?.state === "live") return { state: "running", work, address: bound.address, herdrStatus: bound.status ?? null };
      if (bound === undefined && !snapshot.complete) return { state: "unknown", workId };
      await this.markDead(work, bound, snapshot);
      return { state: "failed", work: this.store.getWork(workId)!, reason: "herdr_dead" };
    });
  }

  async pollActive(): Promise<InspectResult[]> {
    const results: InspectResult[] = [];
    for (const work of this.store.listActiveWorks()) results.push(await this.inspectOne(work.workId));
    return results;
  }

  /** `handed_off` preserves everything for a human; `stopped` terminates the terminal and removes the Bot-owned worktree. */
  async stop(workId: string, disposition: TerminalWorkStatus): Promise<StopResult> {
    return this.store.withWorkLock(workId, async () => {
      const work = this.store.getWork(workId);
      if (!work) return { outcome: "not_found" };
      if (isTerminalWorkStatus(work.status)) {
        return { outcome: work.status === disposition ? "already_terminal" : "disposition_conflict", status: work.status };
      }
      this.store.transitionWork(workId, disposition, { errorReason: disposition === "handed_off" ? "forced_handoff" : "stopped" });
      this.store.supersedeOpenGates(workId);
      const updated = this.store.getWork(workId)!;
      if (disposition === "handed_off") {
        this.store.recordFriction({ kind: "forced_handoff", workId, repo: work.repo, summary: "Work handed off to a human operator",
          details: { herdrAddress: work.herdrAddress, worktreePath: work.worktreePath } });
        await this.notify({ workId, status: "handed_off", summary: updated.summary, reason: "forced_handoff" });
        return { outcome: "committed_terminal", work: updated, herdr: "preserved", worktree: null };
      }
      const snapshot = await this.readInventory();
      let herdr: HerdrStopOutcome = "unknown";
      if (snapshot !== "unknown") {
        const bound = this.findTerminal(snapshot, work);
        // Herdr addresses can be reused: only a terminal carrying our name, or an unnamed one at our persisted address, is ours.
        if (bound && bound.name !== undefined && bound.name !== herdrTerminalName(workId)) {
          herdr = "ownership_mismatch";
        } else if (bound) {
          if (bound.state === "live") await this.deps.hcExec(["kill", bound.address]);
          await this.deps.hcExec(["rm", bound.address]);
          herdr = "killed";
        } else {
          herdr = "absent";
        }
      }
      let worktree: WorktreeCleanupResult | null = null;
      if (work.worktreePath) {
        const repo = this.deps.policy.current().repos.get(work.repo);
        try {
          worktree = await this.port().cleanup(repo?.repoRoot ?? work.worktreePath, repo?.baseBranch ?? null, workId, work.worktreePath);
        } catch {
          worktree = { status: "unavailable" };
        }
        if (worktree.status !== "removed") {
          this.store.recordFriction({ kind: "watchdog_alert", workId, repo: work.repo, summary: "Worktree could not be removed after stop",
            details: { worktree, herdr } });
        } else {
          this.store.updateWork(workId, { worktreePath: null });
        }
      }
      await this.notify({ workId, status: "stopped", summary: updated.summary, reason: "stopped" });
      return { outcome: "committed_terminal", work: this.store.getWork(workId)!, herdr, worktree };
    });
  }
}

function initialPrompt(work: WorkRecord): string {
  return `${work.objective}\n\nYour full task is in "${work.taskPath}". Read it first, work only inside the isolated worktree it names, ` +
    `and finish by writing the receipt file it specifies.`;
}

