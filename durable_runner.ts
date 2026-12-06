import { execFile } from "node:child_process";
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { stableKey, type Workflow } from "./event_router.ts";
import { redactBucketText, truncateUtf8, type BucketSecrets } from "./bucket_entries.ts";
import { projectHandoffContext } from "./durable_handoff.ts";
import type { HcTurnStatus, RunnerObservation } from "./durable_lifecycle.ts";
import type { DurableStore, Transaction } from "./durable_store.ts";

export type RunnerProbe = "live" | "offline" | "exited" | "session-unrecoverable" | "unavailable" | "unknown" | { exitCode: number };
export type RunnerStart = { terminal: string; createdMs?: number } | "unavailable" | "unknown";
export type RunnerLaunch = {
  tx: Transaction; workflow: Workflow; name: string; resume: boolean; token: string; callbackUrl: string; heartbeatSeconds: number;
  ghProfile: string; secretNames: readonly string[]; model?: string;
  parentHandoff?: ReturnType<typeof parentHandoffContext>;
};

export function parentHandoffContext(store: DurableStore, transactionId: string | undefined, secrets: BucketSecrets) {
  const parent = transactionId && store.transaction(transactionId);
  if (!parent) return;
  const item = store.phaseHandoff(parent.transactionId);
  const credentials = secrets();
  const handoff = projectHandoffContext(item?.handoff ?? { summary: parent.summary }, credentials);
  return { transactionId: parent.transactionId, repository: parent.ref.repository.fullName, status: item?.status ?? parent.status,
    phase: truncateUtf8(redactBucketText(item?.phase ?? parent.phase, credentials), 300), ...handoff };
}
export type RunnerCleanupTarget = { terminal: string; terminalName: string | null; terminalCreatedMs: number | null; workspace: string };
export type RunnerCleanupObservation = { state: "live" | "finished"; name?: string; createdMs?: number };
type RunnerCleanupOptions = { signal?: AbortSignal; authorize?: (observed: RunnerCleanupObservation) => boolean };
export type RunnerCleanupMode = "close" | "remove-finished";
export type RunnerCleanupResult = { status: "removed" | "skipped" | "unavailable" } | { status: "killed"; observedName?: string };

export interface DurableRunner {
  cleanup?(target: RunnerCleanupTarget, mode: RunnerCleanupMode, options?: RunnerCleanupOptions): Promise<RunnerCleanupResult>;
  hasTerminalAtWorkspace?(workspace: string, signal?: AbortSignal): Promise<"occupied" | "clear" | "unavailable">;
  identify?(terminal: string, workspace: string, signal?: AbortSignal): Promise<{ terminalName: string; createdMs?: number } | null>;
  inspect(tx: Transaction, signal?: AbortSignal): Promise<RunnerProbe>;
  listInventory?(signal?: AbortSignal): Promise<RunnerInventory>;
  inspectFromInventory?(tx: Transaction, snapshot: RunnerInventory): RunnerObservation;
  findFromInventory?(name: string, snapshot: RunnerInventory, workspace?: string): RunnerStart | "absent";
  readTail?(terminal: string, signal?: AbortSignal, secrets?: ReturnType<BucketSecrets>): Promise<string | undefined>;
  sessionExists(tx: Transaction): Promise<boolean>;
  find(name: string, signal?: AbortSignal, cleanupWorkspace?: string): Promise<RunnerStart | "absent">;
  retireLaunchReceipt?(name: string | null): void;
  start(input: RunnerLaunch, signal?: AbortSignal): Promise<RunnerStart>;
  send(terminal: string, message: string, signal?: AbortSignal): Promise<void>;
}

const exec = promisify(execFile);
const launcher = fileURLToPath(new URL("./durable_runner_child.ts", import.meta.url));
type Terminal = { address: string; name?: string; state: "live" | "finished"; cwd?: string; status?: string;
  exit_code?: number; created_ms?: number; turn?: unknown; parent?: string };
export type RunnerInventory = { terminals: Terminal[]; complete: boolean } | "unavailable" | "offline" | "unknown";
const turnStatuses = new Set<HcTurnStatus>(["working", "done", "idle", "blocked", "error"]);
const terminalAddress = /^t[0-9a-z]+$/;
const durableName = (name: unknown): name is string => typeof name === "string" && /^durable-/.test(name);
const terminalCreatedMs = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
export const piSessionUnrecoverableExit = 66;

export function runnerName(effectKey: string) { return `durable-${effectKey.slice(0, 24)}`; }

export function isTrustedPathDirectory(stat: Pick<Stats, "isDirectory" | "uid" | "gid" | "mode">,
  uid: number | undefined, platform: NodeJS.Platform): boolean {
  if (!stat.isDirectory()) return false;
  if (stat.uid !== 0 && (uid === undefined || stat.uid !== uid)) return false;
  if ((stat.mode & 0o002) !== 0) return false;
  if ((stat.mode & 0o020) === 0) return true;
  // macOS Homebrew uses the privileged admin group (gid 80).
  return stat.gid === 0 || (platform === "darwin" && stat.gid === 80);
}

function runnerPath(launchPath?: readonly string[]) {
  const uid = process.getuid?.();
  const entries = launchPath ?? [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)];
  return [...new Set([...entries,
    join(homedir(), ".pi", "agent", "bin"), join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin",
    "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].filter((entry) => {
    if (!isAbsolute(entry) || /\p{Cc}/u.test(entry)) return false;
    try {
      return isTrustedPathDirectory(statSync(entry), uid, process.platform);
    } catch { return false; }
  });
}

function piExecutable(paths: string[]) {
  for (const directory of paths) {
    const path = join(directory, "pi");
    try {
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch { /* Continue searching PATH. */ }
  }
  return "pi";
}

export function piSessionFile(directory: string, sessionId: string, workspace: string): string | undefined {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const file of readdirSync(directory)) {
    if (file !== `${sessionId}.jsonl` && !file.endsWith(`_${sessionId}.jsonl`)) continue;
    const path = join(directory, file);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (!fstatSync(fd).isFile()) continue;
      const buffer = Buffer.alloc(16 * 1024);
      const end = buffer.subarray(0, readSync(fd, buffer)).indexOf(10);
      if (end < 0) continue;
      const header = JSON.parse(buffer.subarray(0, end).toString("utf8"));
      if (header?.type === "session" && header.id === sessionId && typeof header.cwd === "string" &&
        realpathSync(header.cwd) === realpathSync(workspace) && typeof header.timestamp === "string" &&
        Number.isFinite(Date.parse(header.timestamp))) return path;
    } catch (error) {
      if (!(error instanceof SyntaxError) && !["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    } finally { if (fd !== undefined) closeSync(fd); }
  }
}

function realTerminalPath(path: string) {
  try { return realpathSync.native(path); }
  catch { return undefined; }
}

function containsTerminalPath(workspace: string, cwd: string) {
  const child = relative(workspace, cwd);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

export function openHcRunner(stateDir: string, dispatchTimeoutMs: number, hcBin = "hc", launchPath?: readonly string[]): DurableRunner &
  Required<Pick<DurableRunner, "cleanup" | "hasTerminalAtWorkspace" | "listInventory" | "inspectFromInventory" | "findFromInventory" | "readTail">> {
  const root = join(stateDir, "worker-sessions");
  mkdirSync(root, { mode: 0o700, recursive: true });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) throw new Error("unsafe_worker_session_directory");
  // A just-admitted child may still be opening its private handoff after a bot restart.
  for (const name of readdirSync(root)) {
    if (!/^[a-z\d-]+\.launch\.json$/i.test(name)) continue;
    const file = join(root, name);
    const handoff = lstatSync(file, { throwIfNoEntry: false });
    if (handoff && Date.now() - handoff.mtimeMs > dispatchTimeoutMs + 60_000) unlinkSync(file);
  }
  const sessionDir = (tx: Transaction) => join(root, stableKey("worker-session", tx.transactionId));
  async function hc(args: string[], signal?: AbortSignal) {
    return (await exec(hcBin, args, { timeout: dispatchTimeoutMs, signal, maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, PATH: runnerPath().join(delimiter) } })).stdout;
  }
  async function inventory(signal?: AbortSignal): Promise<RunnerInventory> {
    let output: string;
    try { output = await hc(["ls", "--all", "--json"], signal); }
    catch (error) {
      signal?.throwIfAborted();
      const failure = error as NodeJS.ErrnoException & { killed?: boolean };
      return failure.killed ? "offline" : "unavailable";
    }
    try {
      const response = JSON.parse(output) as { terminals?: Terminal[]; hidden_finished?: number };
      if (!Array.isArray(response.terminals) || response.terminals.some((t) => typeof t.address !== "string" ||
        (t.state !== "live" && t.state !== "finished"))) return "unknown";
      return { terminals: response.terminals, complete: response.hidden_finished === undefined || response.hidden_finished === 0 };
    } catch { return "unknown"; }
  }
  async function terminals(signal?: AbortSignal, requireComplete = false) {
    const result = await inventory(signal);
    if (typeof result === "string") return result;
    return requireComplete && !result.complete ? "unknown" : result.terminals;
  }
  const receiptPath = (name: string | null) => durableName(name) && /^[a-z\d-]+$/i.test(name)
    ? join(root, `${name}.launch.json.receipt`) : undefined;
  function unlinkReceipt(path: string | undefined) {
    if (!path) return;
    try { unlinkSync(path); } catch { /* A missing or inaccessible receipt does not affect cleanup. */ }
  }
  function readReceipt(path: string | undefined, workspace: string): string | undefined {
    if (!path) return;
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() || stat.size > 16_384) return;
      const receipt = JSON.parse(readFileSync(fd, "utf8"));
      if (receipt?.workspace === workspace && typeof receipt.terminal === "string" && terminalAddress.test(receipt.terminal)) {
        return receipt.terminal;
      }
    } catch { /* Reconcile from inventory when the receipt cannot be verified. */ }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  function inspectFromInventory(tx: Transaction, snapshot: RunnerInventory): RunnerObservation {
    if (typeof snapshot === "string") return snapshot === "unknown" ? { state: "mismatch" } : { state: "unavailable" };
    const { terminals: list, complete } = snapshot;
    const entry = list.find(({ address }) => address === tx.terminal);
    if (list.some(({ address, state, name }) => state === "live" && name !== undefined && name === tx.terminalName && address !== tx.terminal)) {
      return { state: "mismatch" };
    }
    if (!entry) return { state: "missing", inventoryComplete: complete };
    const createdMs = terminalCreatedMs(entry.created_ms);
    if (tx.terminalCreatedMs !== null && createdMs !== tx.terminalCreatedMs ||
      (entry.state === "finished" || entry.cwd !== undefined) && entry.cwd !== tx.workspace ||
      (entry.state === "live" || entry.name !== undefined) && entry.name !== tx.terminalName) return { state: "mismatch" };
    if (entry.state === "finished") {
      return { state: "finished", exitCode: Number.isInteger(entry.exit_code) ? entry.exit_code : undefined };
    }
    const children = list.filter(({ parent }) => parent === entry.address);
    const turn = typeof entry.turn === "number" || typeof entry.turn === "string" ? entry.turn : undefined;
    const status = entry.status as HcTurnStatus;
    const activeChildIds = children.filter(({ state }) => state === "live").map(({ address }) => address).sort();
    return { state: "live", hcStatus: turnStatuses.has(status) ? status : "unknown", turn, inventoryComplete: complete,
      activeChildren: activeChildIds.length, activeChildIds,
      recentFinishedChildren: children.filter(({ state }) => state === "finished").map(({ address }) => address).sort(),
      name: entry.name, createdMs };
  }

  function findFromInventory(name: string, snapshot: RunnerInventory, cleanupWorkspace?: string): RunnerStart | "absent" {
    const list = typeof snapshot === "string" ? snapshot : cleanupWorkspace && !snapshot.complete ? "unknown" : snapshot.terminals;
    if (!Array.isArray(list)) return list === "unavailable" ? list : "unknown";
    if (cleanupWorkspace !== undefined) {
      const inWorkspace = list.filter(candidate => candidate.cwd === cleanupWorkspace);
      const matches = inWorkspace.filter(candidate => candidate.name === name);
      if (matches.length > 1) return "unknown";
      if (matches.length === 1) return { terminal: matches[0].address, createdMs: terminalCreatedMs(matches[0].created_ms) };

      const address = readReceipt(receiptPath(name), cleanupWorkspace);
      if (address) {
        const terminal = inWorkspace.find(candidate => candidate.address === address && candidate.name === undefined);
        if (terminal) {
          const createdMs = terminalCreatedMs(terminal.created_ms);
          if (terminal.state === "live" || createdMs !== undefined) return { terminal: terminal.address, createdMs };
          return "unknown";
        }
      }
      // Herdr 0.1.22 omits finished names. Occupancy alone cannot authorize cleanup.
      if (inWorkspace.some(candidate => candidate.state === "finished" && candidate.name === undefined)) return "unknown";
      return "absent";
    }
    const terminal = list.find((candidate) => (candidate.name === name || candidate.address === name) && candidate.state === "live");
    return terminal ? { terminal: terminal.address, createdMs: terminalCreatedMs(terminal.created_ms) } : "absent";
  }
  return {
    listInventory: inventory,
    inspectFromInventory,
    findFromInventory,
    async readTail(terminal, signal, secrets) {
      if (!/^durable-[a-f0-9]{24}$/.test(terminal) && !terminalAddress.test(terminal)) return;
      try {
        const { stdout } = await exec(hcBin, ["read", terminal], {
          timeout: Math.min(dispatchTimeoutMs, 2_000), signal, maxBuffer: 128 * 1024,
          env: { ...process.env, PATH: runnerPath().join(delimiter) },
        });
        const cleaned = stdout.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\p{Cc}\p{Cf}]/gu, c => c === "\n" || c === "\t" ? c : "");
        const text = redactBucketText(cleaned, secrets).trim().split("\n").slice(-12).join("\n");
        return truncateUtf8(text.slice(-2000), 4000) || undefined;
      } catch { return undefined; }
    },
    async hasTerminalAtWorkspace(workspace, signal) {
      if (!isAbsolute(workspace)) return "unavailable";
      const list = await terminals(signal, true);
      if (!Array.isArray(list)) return "unavailable";
      const normalized = resolve(workspace);
      const canonical = realTerminalPath(workspace) ?? normalized;
      let unknownCwd = false;
      for (const { cwd, state } of list) {
        if (typeof cwd !== "string" || !isAbsolute(cwd)) {
          unknownCwd = true;
          continue;
        }
        const normalizedCwd = resolve(cwd);
        if (cwd === workspace || containsTerminalPath(normalized, normalizedCwd) || containsTerminalPath(canonical, normalizedCwd)) return "occupied";
        const canonicalCwd = realTerminalPath(cwd);
        if (canonicalCwd && (containsTerminalPath(canonical, canonicalCwd) || containsTerminalPath(normalized, canonicalCwd))) return "occupied";
        if (!canonicalCwd && state === "live") unknownCwd = true;
      }
      return unknownCwd ? "unavailable" : "clear";
    },
    async identify(terminal, workspace, signal) {
      if (!terminalAddress.test(terminal) || !workspace) return null;
      const list = await terminals(signal);
      const entry = Array.isArray(list) && list.find(({ address }) => address === terminal);
      if (!entry || entry.state !== "live" || entry.cwd !== workspace || !durableName(entry.name)) return null;
      return { terminalName: entry.name, createdMs: terminalCreatedMs(entry.created_ms) };
    },
    async cleanup({ terminal, terminalName, terminalCreatedMs: expectedCreation, workspace }, mode, { signal, authorize } = {}) {
      function finish(status: "removed" | "skipped") {
        unlinkReceipt(receiptPath(terminalName));
        return { status };
      }
      if (!terminalAddress.test(terminal) || !workspace || terminalName !== null && !durableName(terminalName)) {
        return finish("skipped");
      }
      const list = await terminals(signal);
      if (!Array.isArray(list)) return { status: "unavailable" };
      const entry = list.find(({ address }) => address === terminal);
      if (!entry) return finish("removed");
      const createdMs = terminalCreatedMs(entry.created_ms);
      if (entry.cwd !== workspace || expectedCreation !== null && createdMs !== expectedCreation ||
        entry.state === "live" && mode === "remove-finished") return finish("skipped");
      const matches = entry.state === "finished" && entry.name === undefined
        ? terminalName !== null && expectedCreation !== null
        : durableName(entry.name) && (terminalName === null || entry.name === terminalName);
      if (!matches) return finish("skipped");
      signal?.throwIfAborted();
      if (authorize && !authorize({ state: entry.state, name: entry.name, createdMs })) return finish("skipped");
      try {
        if (entry.state === "live") {
          await hc(["kill", terminal], signal);
          return { status: "killed", observedName: entry.name };
        }
        await hc(["rm", terminal], signal);
        return finish("removed");
      } catch {
        // The wrapper or another cleanup may have won the race after the listing.
        const current = await terminals(signal);
        if (Array.isArray(current)) {
          const remaining = current.find(({ address }) => address === terminal);
          if (!remaining) return finish("removed");
          if (entry.state === "live" && remaining.state === "finished" && remaining.cwd === workspace &&
            (createdMs === undefined || remaining.created_ms === createdMs) &&
            (remaining.name === undefined || remaining.name === entry.name)) return { status: "killed", observedName: entry.name };
        }
        return { status: "unavailable" };
      }
    },
    async inspect(tx, signal) {
      if (!tx.terminal) return "exited";
      const snapshot = await inventory(signal);
      if (typeof snapshot === "string") return snapshot;
      const result = inspectFromInventory(tx, snapshot);
      if (result.state === "mismatch") return "unknown";
      if (result.state === "live") return result.hcStatus === "blocked" ? "offline" : "live";
      if (result.state === "missing") return result.inventoryComplete ? "exited" : "offline";
      if (result.state === "finished") {
        if (result.exitCode === piSessionUnrecoverableExit) return "session-unrecoverable";
        return result.exitCode === undefined ? "exited" : { exitCode: result.exitCode };
      }
      return "unavailable";
    },
    async sessionExists(tx) {
      return piSessionFile(sessionDir(tx), tx.piSession, tx.workspace) !== undefined;
    },
    async find(name, signal, cleanupWorkspace) {
      return findFromInventory(name, await inventory(signal), cleanupWorkspace);
    },
    retireLaunchReceipt(name) {
      unlinkReceipt(receiptPath(name));
    },
    async start(input, signal) {
      const { tx, name, resume, workflow, token, callbackUrl, heartbeatSeconds, ghProfile, secretNames, parentHandoff, model } = input;
      const before = await inventory(signal);
      if (typeof before === "string") return before === "unavailable" ? before : "unknown";
      const terminalKey = (candidate: Terminal) => `${candidate.address}:${candidate.created_ms ?? ""}`;
      const beforeKeys = before.complete ? new Set(before.terminals.filter(candidate => candidate.cwd === tx.workspace).map(terminalKey)) : undefined;
      const directory = sessionDir(tx);
      mkdirSync(directory, { mode: 0o700, recursive: true });
      const file = join(root, `${name}.launch.json`);
      const objectUrl = tx.ref.object.kind === "discord_request" ? tx.ref.object.sourceMessageUrl
        : `https://github.com/${tx.envelope.repository}/${tx.ref.object.kind === "issue" ? "issues" : "pull"}/${tx.ref.object.number}`;
      const paths = runnerPath(launchPath);
      const trustProjectResources = workflow.trustProjectResources === true && tx.role === "execution" &&
        basename(dirname(tx.workspace)) !== ".durable-worktrees";
      // Pass the full frozen envelope on both initial launch and recovery, including optional Issue contract evidence.
      writeFileSync(file, JSON.stringify({ token, callbackUrl, heartbeatSeconds, sessionId: tx.sessionId, generation: tx.generation,
        role: tx.role, transactionId: tx.transactionId, directory, piSession: tx.piSession, workspace: tx.workspace,
        resume, skill: workflow.entrySkill, repoRoot: workflow.repoRoot, baseBranch: workflow.baseBranch, trustProjectResources,
        ghProfile, secretNames, model, piBin: piExecutable(paths), path: paths.join(delimiter),
        input: { envelope: tx.envelope, objectUrl, checkpoint: tx.checkpoint, parentHandoff } }), { mode: 0o600, flag: "wx" });
      try {
        const output = await hc(["run", "--json", "--bg", "--name", name, "--cwd", tx.workspace, "--no-parent", "--no-notify", "--",
          process.execPath, launcher, file], signal);
        const result = JSON.parse(output) as { address?: unknown; created_ms?: unknown };
        const createdMs = terminalCreatedMs(result.created_ms);
        if (typeof result.address === "string" && terminalAddress.test(result.address) && createdMs !== undefined) {
          return { terminal: result.address, createdMs };
        }
      } catch { signal?.throwIfAborted(); }
      const found = await this.find(name, signal, tx.workspace);
      if (typeof found === "object") return found;

      if (beforeKeys !== undefined) {
        const current = await terminals(signal, true);
        if (Array.isArray(current)) {
          const matches = current.filter(candidate => candidate.cwd === tx.workspace && terminalAddress.test(candidate.address) &&
            !beforeKeys.has(terminalKey(candidate)) && (candidate.name === name ||
              (candidate.state === "finished" && candidate.name === undefined && terminalCreatedMs(candidate.created_ms) !== undefined)));
          if (matches.length === 1) return { terminal: matches[0].address, createdMs: terminalCreatedMs(matches[0].created_ms) };
        }
      }
      // Once the launch command was attempted, losing the connection cannot prove it never started.
      return "unknown";
    },
    async send(terminal, message, signal) {
      const output = JSON.parse(await hc(["send", "--json", terminal, message], signal)) as { started?: boolean };
      if (output.started !== true) throw new Error("hc_send_pending");
    },
  };
}
