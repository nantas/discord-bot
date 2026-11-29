import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { stableKey, type Workflow } from "./event_router.ts";
import type { Transaction } from "./durable_store.ts";

export type RunnerProbe = "live" | "offline" | "exited" | "unavailable" | "unknown";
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
type Terminal = { address: string; name?: string; state: "live" | "finished"; cwd?: string; status?: string };

export function runnerName(effectKey: string) { return `durable-${effectKey.slice(0, 24)}`; }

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
    return (await exec("hc", args, { timeout: dispatchTimeoutMs, signal, maxBuffer: 2 * 1024 * 1024 })).stdout;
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
      const terminal = list.find(({ address, name }) => address === tx.terminal || name === tx.terminalName);
      if (!terminal) return "exited";
      if (terminal.name !== tx.terminalName || terminal.address !== tx.terminal) return "unknown";
      if (terminal.state === "finished") return "exited";
      if (terminal.cwd && terminal.cwd !== tx.workspace) return "unknown";
      return active(terminal) ? "live" : "offline";
    },
    async sessionExists(tx) {
      const directory = sessionDir(tx);
      if (!existsSync(directory)) return false;
      return readdirSync(directory).some((file) => file.endsWith(`_${tx.piSession}.jsonl`) || file === `${tx.piSession}.jsonl`);
    },
    async find(name, signal) {
      const list = await terminals(signal);
      if (!Array.isArray(list)) return list === "unavailable" ? list : "unknown";
      const terminal = list.find((candidate) => candidate.name === name && candidate.state === "live");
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
      writeFileSync(file, JSON.stringify({ token, callbackUrl, heartbeatSeconds, sessionId: tx.sessionId, generation: tx.generation,
        role: tx.role, transactionId: tx.transactionId, directory, piSession: tx.piSession, resume, skill: workflow.entrySkill, ghProfile, secretNames,
        input: { envelope: tx.envelope, objectUrl, checkpoint: tx.checkpoint } }), { mode: 0o600, flag: "wx" });
      try {
        const output = await hc(["run", "--bg", "--name", name, "--cwd", tx.workspace, "--no-parent", "--no-notify", "--",
          process.execPath, launcher, file], signal);
        // hc run prints an address on current releases. Find by stable name for ambiguous output.
        const address = /^(t[0-9a-z]+)\s*$/m.exec(output)?.[1];
        if (address) return { terminal: address };
      } catch { signal?.throwIfAborted(); }
      const found = await this.find(name, signal);
      return found === "absent" ? "unknown" : found;
    },
    async send(terminal, message, signal) {
      const output = JSON.parse(await hc(["send", "--json", terminal, message], signal)) as { started?: boolean };
      if (output.started !== true) throw new Error("hc_send_pending");
    },
  };
}
