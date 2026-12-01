import { execFile } from "node:child_process";
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { stableKey, type Workflow } from "./event_router.ts";
import type { Transaction } from "./durable_store.ts";

export type RunnerProbe = "live" | "offline" | "exited" | "session-unrecoverable" | "unavailable" | "unknown" | { exitCode: number };
export type RunnerStart = { terminal: string } | "unavailable" | "unknown";
export type RunnerLaunch = {
  tx: Transaction; workflow: Workflow; name: string; resume: boolean; token: string; callbackUrl: string; heartbeatSeconds: number;
  ghProfile: string; secretNames: readonly string[];
};
export interface DurableRunner {
  inspect(tx: Transaction, signal?: AbortSignal): Promise<RunnerProbe>;
  sessionExists(tx: Transaction): Promise<boolean>;
  find(name: string, signal?: AbortSignal): Promise<RunnerStart | "absent">;
  start(input: RunnerLaunch, signal?: AbortSignal): Promise<RunnerStart>;
  send(terminal: string, message: string, signal?: AbortSignal): Promise<void>;
}

const exec = promisify(execFile);
const launcher = fileURLToPath(new URL("./durable_runner_child.ts", import.meta.url));
type Terminal = { address: string; name?: string; state: "live" | "finished"; cwd?: string; status?: string; exit_code?: number };
export const piSessionUnrecoverableExit = 66;

export function runnerName(effectKey: string) { return `durable-${effectKey.slice(0, 24)}`; }

function runnerPath() {
  const uid = process.getuid?.();
  return [...new Set([dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter),
    join(homedir(), ".pi", "agent", "bin"), join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin",
    "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].filter((entry) => {
    if (!isAbsolute(entry) || /\p{Cc}/u.test(entry)) return false;
    try {
      const stat = statSync(entry);
      return stat.isDirectory() && (stat.uid === 0 || stat.uid === uid) && (stat.mode & 0o022) === 0;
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

export function openHcRunner(stateDir: string, dispatchTimeoutMs: number): DurableRunner {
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
    return (await exec("hc", args, { timeout: dispatchTimeoutMs, signal, maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, PATH: runnerPath().join(delimiter) } })).stdout;
  }
  async function terminals(signal?: AbortSignal): Promise<Terminal[] | "unavailable" | "offline" | "unknown"> {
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
      return response.terminals;
    } catch { return "unknown"; }
  }
  const active = (terminal: Terminal) => terminal.state === "live" && terminal.status !== "blocked";
  return {
    async inspect(tx, signal) {
      if (!tx.terminal) return "exited";
      const list = await terminals(signal);
      if (!Array.isArray(list)) return list;
      const addressMatch = list.find(({ address }) => address === tx.terminal);
      const liveNameMatch = list.find(({ state, name }) => state === "live" && name === tx.terminalName);
      if (liveNameMatch && liveNameMatch.address !== tx.terminal) return "unknown";
      if (!addressMatch) return "exited";
      if (addressMatch.state === "finished") {
        // hc 0.1.22 omits the name from finished records. When provided it must still match.
        if (addressMatch.cwd !== tx.workspace || addressMatch.name !== undefined && addressMatch.name !== tx.terminalName) return "unknown";
        const { exit_code: exitCode } = addressMatch;
        if (exitCode === piSessionUnrecoverableExit) return "session-unrecoverable";
        return typeof exitCode === "number" && Number.isInteger(exitCode) ? { exitCode } : "exited";
      }
      if (addressMatch.name !== tx.terminalName) return "unknown";
      if (addressMatch.cwd && addressMatch.cwd !== tx.workspace) return "unknown";
      return active(addressMatch) ? "live" : "offline";
    },
    async sessionExists(tx) {
      return piSessionFile(sessionDir(tx), tx.piSession, tx.workspace) !== undefined;
    },
    async find(name, signal) {
      const list = await terminals(signal);
      if (!Array.isArray(list)) return list === "unavailable" ? list : "unknown";
      const terminal = list.find((candidate) => (candidate.name === name || candidate.address === name) && candidate.state === "live");
      return terminal ? { terminal: terminal.address } : "absent";
    },
    async start(input, signal) {
      const { tx, name, resume, workflow, token, callbackUrl, heartbeatSeconds, ghProfile, secretNames } = input;
      const list = await terminals(signal);
      if (!Array.isArray(list)) return list === "unavailable" ? list : "unknown";
      const directory = sessionDir(tx);
      mkdirSync(directory, { mode: 0o700, recursive: true });
      const file = join(root, `${name}.launch.json`);
      const objectUrl = `https://github.com/${tx.envelope.repository}/${tx.ref.object.kind === "issue" ? "issues" : "pull"}/${tx.ref.object.number}`;
      const paths = runnerPath();
      writeFileSync(file, JSON.stringify({ token, callbackUrl, heartbeatSeconds, sessionId: tx.sessionId, generation: tx.generation,
        role: tx.role, transactionId: tx.transactionId, directory, piSession: tx.piSession, workspace: tx.workspace,
        resume, skill: workflow.entrySkill, ghProfile, secretNames, piBin: piExecutable(paths), path: paths.join(delimiter),
        input: { envelope: tx.envelope, objectUrl, checkpoint: tx.checkpoint } }), { mode: 0o600, flag: "wx" });
      try {
        const output = await hc(["run", "--bg", "--name", name, "--cwd", tx.workspace, "--no-parent", "--no-notify", "--",
          process.execPath, launcher, file], signal);
        // hc run prints an address on current releases. Find by stable name for ambiguous output.
        const address = /^(t[0-9a-z]+)\s*$/m.exec(output)?.[1];
        if (address) return { terminal: address };
      } catch { signal?.throwIfAborted(); }
      const found = await this.find(name, signal);
      // Once the launch command was attempted, losing the connection cannot prove it never started.
      return typeof found === "object" ? found : "unknown";
    },
    async send(terminal, message, signal) {
      const output = JSON.parse(await hc(["send", "--json", terminal, message], signal)) as { started?: boolean };
      if (output.started !== true) throw new Error("hc_send_pending");
    },
  };
}
