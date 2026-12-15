import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export function herdrTerminalName(workId: string): string {
  return `bot-${createHash("sha256").update(workId, "utf8").digest("hex").slice(0, 16)}`;
}

export type LocalTerminalAddress = string & { readonly __localTerminalAddress: unique symbol };
export const isLocalTerminalAddress = (address: unknown): address is LocalTerminalAddress =>
  typeof address === "string" && /^t[0-9a-z]+$/.test(address);
export const isRemoteTerminalAddress = (address: unknown): boolean =>
  typeof address === "string" && /^[^/\s]+\/t[0-9a-z]+$/.test(address);

export type LocalTerminal = { address: LocalTerminalAddress; state: "live" | "finished"; parent?: string;
  name?: string; cwd?: string; status?: string; agent?: string; exit_code?: number; created_ms?: number; turn?: unknown };
type NormalizedStatus = { status?: string; agent?: string };

// `hc ls --all --json` reports `status: "idle"` with `agent: "pi"`; `hc get <addr> --json` reports
// `status: { app, state, msg? }` or `status: null`. Normalize both to a plain status string.
function normalizeStatus(status: unknown, agent: unknown): NormalizedStatus | undefined {
  if (agent !== undefined && agent !== null && typeof agent !== "string") return undefined;
  const resolvedAgent = typeof agent === "string" ? agent : undefined;
  if (status === undefined || status === null) return { agent: resolvedAgent };
  if (typeof status === "string") return { status, agent: resolvedAgent };
  if (typeof status === "object" && !Array.isArray(status)) {
    const { app, state } = status as Record<string, unknown>;
    if (typeof state !== "string" || app !== undefined && app !== null && typeof app !== "string") return undefined;
    return { status: state, agent: typeof app === "string" ? app : "" };
  }
  return undefined;
}

function parseTerminalRow(row: unknown): LocalTerminal | undefined {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return undefined;
  const wire = row as Record<string, unknown>;
  if ((wire.state !== "live" && wire.state !== "finished") ||
    (wire.parent != null && typeof wire.parent !== "string")) return undefined;
  const { address, state, parent, name, cwd, status, agent, exit_code, created_ms, turn } = wire;
  if (isRemoteTerminalAddress(address)) return undefined;
  if (!isLocalTerminalAddress(address) || (name != null && typeof name !== "string")) return undefined;
  const normalized = normalizeStatus(status, agent);
  if (normalized === undefined) return undefined;
  return { address, state, parent: parent ?? undefined, name: name ?? undefined, cwd: typeof cwd === "string" ? cwd : undefined,
    status: normalized.status, agent: normalized.agent,
    exit_code: typeof exit_code === "number" ? exit_code : undefined,
    created_ms: typeof created_ms === "number" ? created_ms : undefined, turn };
}
export type LocalInventorySnapshot = { terminals: readonly LocalTerminal[]; complete: boolean; remoteCount: number };
export type LocalInventoryResult = LocalInventorySnapshot | "unknown";

export function parseLocalHerdrInventory(rawJson: string): LocalInventoryResult {
  try {
    const response = JSON.parse(rawJson);
    if (!Array.isArray(response?.terminals)) return "unknown";
    const hidden = response.hidden_finished;
    if (hidden !== undefined && (!Number.isSafeInteger(hidden) || hidden < 0)) return "unknown";
    const terminals: LocalTerminal[] = [];
    const addresses = new Set<LocalTerminalAddress>();
    let remoteCount = 0;
    for (const row of response.terminals) {
      if ((row?.state !== "live" && row?.state !== "finished") ||
        (row.parent != null && typeof row.parent !== "string")) return "unknown";
      if (isRemoteTerminalAddress(row.address)) { remoteCount++; continue; }
      const terminal = parseTerminalRow(row);
      if (!terminal || addresses.has(terminal.address)) return "unknown";
      addresses.add(terminal.address);
      terminals.push(terminal);
    }
    return { terminals, complete: hidden === undefined || hidden === 0, remoteCount };
  } catch { return "unknown"; }
}

export async function listLocalHerdrInventory(hcExec: (args: readonly string[]) => Promise<string>): Promise<LocalInventoryResult> {
  return parseLocalHerdrInventory(await hcExec(["ls", "--all", "--json"]));
}

export function parseLocalHerdrTerminal(rawJson: string): LocalTerminal | "unknown" {
  try { return parseTerminalRow(JSON.parse(rawJson)) ?? "unknown"; }
  catch { return "unknown"; }
}

export async function getLocalHerdrTerminal(hcExec: (args: readonly string[]) => Promise<string>,
  address: LocalTerminalAddress): Promise<LocalTerminal | "unknown"> {
  const parsed = parseLocalHerdrTerminal(await hcExec(["get", address, "--json"]));
  return parsed !== "unknown" && parsed.address === address ? parsed : "unknown";
}

export function isPiIdleTerminal(terminal: Pick<LocalTerminal, "state" | "status" | "agent">, options?: { allowDone?: boolean }): boolean {
  // Herdr reports done at the prompt after a completed turn. New terminals must report idle.
  return terminal.state === "live" && (terminal.status === "idle" || (options?.allowDone === true && terminal.status === "done")) &&
    (terminal.agent === undefined || terminal.agent === "pi");
}

function realTerminalPath(path: string) {
  try { return realpathSync.native(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    // A dangling link survives its target. Strip trailing separators so lstat inspects the link itself.
    try { return lstatSync(path.replace(/\/+$/, ""), { throwIfNoEntry: false }) ? null : undefined; }
    catch { return null; }
  }
}

function containsTerminalPath(workspace: string, cwd: string) {
  const child = relative(workspace, cwd);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

type WorkspaceOccupancy = "occupied" | "clear" | "unavailable";

type OccupancyCheck = (terminal: Pick<LocalTerminal, "cwd" | "state">) => WorkspaceOccupancy;

function workspaceGuard(workspace: string, resolveRealPath: typeof realTerminalPath): OccupancyCheck | undefined {
  if (!isAbsolute(workspace)) return;
  const canonical = resolveRealPath(workspace);
  if (!canonical) return;
  const normalized = resolve(workspace);
  const inWorkspace = (cwd: string) => containsTerminalPath(normalized, cwd) || containsTerminalPath(canonical, cwd);
  return ({ cwd, state }) => {
    if (state !== "live") return "clear";
    if (!cwd || !isAbsolute(cwd)) return "unavailable";
    if (inWorkspace(resolve(cwd))) return "occupied";
    // Only ENOENT permits walking upward. A surviving symlink may still point into this workspace.
    for (let path = cwd; ; path = dirname(path)) {
      const real = resolveRealPath(path);
      if (real) return inWorkspace(real) ? "occupied" : "clear";
      if (real === null || dirname(path) === path || path.split(sep).includes("..")) return "unavailable";
    }
  };
}

export function workspaceTerminalOccupancy(workspace: string, resolveRealPath = realTerminalPath): OccupancyCheck {
  return workspaceGuard(workspace, resolveRealPath) ?? (() => "unavailable");
}

export function localTerminalOccupiesWorkspace(workspace: string, snapshot: LocalInventorySnapshot,
  resolveRealPath = realTerminalPath): WorkspaceOccupancy {
  if (!snapshot.complete) return "unavailable";
  const occupancy = workspaceGuard(workspace, resolveRealPath);
  if (!occupancy) return "unavailable";
  let result: WorkspaceOccupancy = "clear";
  for (const terminal of snapshot.terminals) {
    const current = occupancy(terminal);
    if (current === "occupied") return current;
    if (current === "unavailable") result = current;
  }
  return result;
}
