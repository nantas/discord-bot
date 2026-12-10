import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export function herdrTerminalName(workId: string): string {
  return `bot-${createHash("sha256").update(workId, "utf8").digest("hex").slice(0, 16)}`;
}

export type LocalTerminalAddress = string & { readonly __localTerminalAddress: unique symbol };
export const isLocalTerminalAddress = (address: unknown): address is LocalTerminalAddress =>
  typeof address === "string" && /^t[0-9a-z]+$/.test(address);
export const isRemoteTerminalAddress = (address: unknown): boolean =>
  typeof address === "string" && /^[^/\s]+\/t[0-9a-z]+$/.test(address);

export type LocalTerminal = { address: LocalTerminalAddress; state: "live" | "finished"; parent?: string;
  name?: string; cwd?: string; status?: string; exit_code?: number; created_ms?: number; turn?: unknown };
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
      const { address, state, parent, name, cwd, status, exit_code, created_ms, turn } = row;
      if (isRemoteTerminalAddress(address)) { remoteCount++; continue; }
      if (!isLocalTerminalAddress(address) || addresses.has(address) || (name !== undefined && typeof name !== "string")) return "unknown";
      addresses.add(address);
      terminals.push({ address, state, parent: parent ?? undefined, name, cwd: typeof cwd === "string" ? cwd : undefined,
        status: typeof status === "string" ? status : undefined, exit_code: typeof exit_code === "number" ? exit_code : undefined,
        created_ms: typeof created_ms === "number" ? created_ms : undefined, turn });
    }
    return { terminals, complete: hidden === undefined || hidden === 0, remoteCount };
  } catch { return "unknown"; }
}

export async function listLocalHerdrInventory(hcExec: (args: string[]) => Promise<string>): Promise<LocalInventoryResult> {
  return parseLocalHerdrInventory(await hcExec(["ls", "--all", "--json"]));
}

function realTerminalPath(path: string) {
  try { return realpathSync.native(path); }
  catch { return undefined; }
}

function containsTerminalPath(workspace: string, cwd: string) {
  const child = relative(workspace, cwd);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

type WorkspaceOccupancy = "occupied" | "clear" | "unavailable";

export function workspaceTerminalOccupancy(workspace: string, resolveRealPath = realTerminalPath):
  (terminal: Pick<LocalTerminal, "cwd" | "state">) => WorkspaceOccupancy {
  if (!isAbsolute(workspace)) return () => "unavailable";
  const normalized = resolve(workspace);
  const canonical = resolveRealPath(workspace) ?? normalized;
  const inWorkspace = (cwd: string) => containsTerminalPath(normalized, cwd) || containsTerminalPath(canonical, cwd);
  return ({ cwd, state }) => {
    if (cwd === undefined || !isAbsolute(cwd)) return "unavailable";
    if (inWorkspace(resolve(cwd))) return "occupied";
    const canonicalCwd = resolveRealPath(cwd);
    if (canonicalCwd && inWorkspace(canonicalCwd)) return "occupied";
    return !canonicalCwd && state === "live" ? "unavailable" : "clear";
  };
}

export function localTerminalOccupiesWorkspace(workspace: string, snapshot: LocalInventorySnapshot,
  resolveRealPath = realTerminalPath): WorkspaceOccupancy {
  if (!isAbsolute(workspace) || !snapshot.complete) return "unavailable";
  const occupancy = workspaceTerminalOccupancy(workspace, resolveRealPath);
  let result: WorkspaceOccupancy = "clear";
  for (const terminal of snapshot.terminals) {
    const current = occupancy(terminal);
    if (current === "occupied") return current;
    if (current === "unavailable") result = current;
  }
  return result;
}
