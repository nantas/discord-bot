import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isAbsolute, join } from "node:path";
import { isValidHealthSnapshot, type HealthSnapshot } from "./health_contract.ts";
import { listLocalHerdrInventory, herdrTerminalName, type LocalInventoryResult } from "./herdr_inventory.ts";
import { redactObject, redactOutbound } from "./text_redact.ts";

export const usage = "用法：node cli.ts <status|works|gates|frictions|health|audit> [--state-dir <dir>] [--base-url <url>] [--json]";

const commands = ["status", "works", "gates", "frictions", "health", "audit"] as const;
type Command = typeof commands[number];
export interface CliOptions { command: Command; stateDir?: string; baseUrl?: string; json: boolean }

export function parseArgs(argv: readonly string[]): CliOptions {
  const [command, ...rest] = argv;
  if (!command || !(commands as readonly string[]).includes(command)) throw new Error(usage);
  const options: CliOptions = { command: command as Command, json: false };
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (flag === "--json") options.json = true;
    else if (flag === "--state-dir" && value && !value.startsWith("--")) { options.stateDir = value; index++; }
    else if (flag === "--base-url" && value && !value.startsWith("--")) { options.baseUrl = value; index++; }
    else throw new Error(`${flag}: 未知参数或缺少数值。${usage}`);
  }
  if (options.command !== "health" && !options.stateDir) throw new Error(`除 health 外的命令需要 --state-dir <dir>。${usage}`);
  if (options.stateDir && !isAbsolute(options.stateDir)) throw new Error(`--state-dir 必须是绝对路径。${usage}`);
  if (options.baseUrl && URL.parse(options.baseUrl)?.protocol !== "http:") throw new Error(`--base-url 必须是 http 回环地址。${usage}`);
  if (options.command === "health" && !options.baseUrl) throw new Error(`health 需要 --base-url <url>。${usage}`);
  return options;
}

type Row = Record<string, unknown>;
interface Reader { works: Row[]; active: Row[]; unsettled: Row[]; openGates: Row[]; frictions: Row[]; unknownEffects: Row[]; cursors: Row[] }

/** Opens the control store's database without writing: no migration, no cursor update, no lock held past the read. */
export function readState(stateDir: string): Reader {
  const path = join(stateDir, "events.sqlite3");
  if (!existsSync(path)) throw new Error(`找不到 ${path}；请确认 --state-dir 指向实例的 stateDir。`);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const all = (sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as Row[];
    return {
      works: all("SELECT * FROM works ORDER BY created_at DESC, work_id DESC LIMIT 200"),
      active: all("SELECT * FROM works WHERE status IN ('running', 'blocked') ORDER BY created_at DESC, work_id DESC"),
      unsettled: all("SELECT * FROM works WHERE status IN ('running', 'blocked', 'idle_warm', 'hibernated') ORDER BY created_at DESC, work_id DESC"),
      openGates: all("SELECT * FROM gates WHERE status = 'open' AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at, gate_id", new Date().toISOString()),
      frictions: all("SELECT * FROM frictions ORDER BY created_at DESC, friction_id DESC LIMIT 100"),
      unknownEffects: all("SELECT * FROM effects WHERE status = 'unknown' ORDER BY created_at, effect_id"),
      cursors: all("SELECT consumer_id, delivery_id, source, event_type, repo, cursor_value, received_at FROM event_cursors ORDER BY received_at DESC LIMIT 20"),
    };
  } finally {
    db.close();
  }
}

async function fetchHealth(baseUrl: string): Promise<{ ok: boolean; snapshot?: HealthSnapshot; error?: string }> {
  try {
    const response = await fetch(new URL("health", baseUrl), { signal: AbortSignal.timeout(5_000), redirect: "error" });
    const snapshot: unknown = await response.json();
    if (!response.ok || !isValidHealthSnapshot(snapshot)) return { ok: false, error: "健康快照不符合约定" };
    return { ok: snapshot.ok && snapshot.ready, snapshot };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.name : "unknown" };
  }
}

const defaultHcExec = (args: readonly string[]) => new Promise<string>((resolve, reject) =>
  execFile("hc", args, { timeout: 10_000 }, (error, stdout) => error ? reject(error) : resolve(stdout)));

/** Gathers one command's data. Reads never write: the store is opened read-only and Herdr is only listed. */
export async function collect(options: CliOptions, hcExec: (args: readonly string[]) => Promise<string> = defaultHcExec): Promise<Record<string, unknown>> {
  const state = options.stateDir ? readState(options.stateDir) : undefined;
  const active = state?.active ?? [];
  switch (options.command) {
    case "health": {
      if (!options.baseUrl) throw new Error(`health 需要 --base-url <url>。${usage}`);
      return fetchHealth(options.baseUrl);
    }
    case "status":
      return { policy: "见运行中服务 /health", activeWorks: active.length, openGates: state!.openGates.length,
        unknownEffects: state!.unknownEffects.length, recentFrictions: state!.frictions.slice(0, 10), cursors: state!.cursors };
    case "works":
      return { works: state!.works };
    case "gates":
      return { gates: state!.openGates };
    case "frictions":
      return { frictions: state!.frictions };
    case "audit": {
      let inventory: LocalInventoryResult;
      try { inventory = await listLocalHerdrInventory(hcExec); } catch { inventory = "unknown"; }
      const terminals = inventory === "unknown" ? [] : inventory.terminals;
      const inventoryUnavailable = inventory === "unknown" || !inventory.complete;
      return { complete: inventory === "unknown" ? false : inventory.complete, works: state!.unsettled.map(work => {
        const bound = terminals.find(terminal => terminal.address === work.herdr_address
          || (work.work_id !== undefined && terminal.name === herdrTerminalName(String(work.work_id))));
        const herdr = work.status === "hibernated"
          ? bound ? bound.state : inventoryUnavailable ? "unknown" : "hibernated"
          : inventoryUnavailable && !bound ? "unknown" : bound ? bound.state : "absent";
        return { ...work, herdr };
      }), unknownEffects: state!.unknownEffects };
    }
  }
}

function cell(value: unknown, width: number): string {
  const text = redactOutbound(value === null || value === undefined ? "-" : typeof value === "object" ? JSON.stringify(value) : String(value))
    .replace(/[\r\n\t]+/g, " ").trim();
  return text.length > width ? `${text.slice(0, width - 1)}…` : text;
}

function table(rows: readonly Row[], columns: readonly (readonly [string, number])[]): string {
  const head = columns.map(([name, width]) => cell(name, width).padEnd(width)).join(" ");
  return [head, "-".repeat(head.length).slice(0, head.length),
    ...rows.map(row => columns.map(([key, width]) => cell(row[key], width).padEnd(width)).join(" "))].join("\n");
}

/** Column widths leave room for a full control-plane id, so an operator can copy it into a command. */
const idColumn = 18;
const longIdColumn = 36;

/** Human-readable output. Every cell is redacted; JSON output redacts every string in the structure. */
export function render(options: CliOptions, data: Record<string, unknown>): string {
  const rows = (key: string) => (data[key] as Row[] | undefined) ?? [];
  const label = (value: unknown) => ({ running: "运行中", blocked: "等待确认", idle_warm: "热待命", hibernated: "已休眠", done: "已完成", stopped: "已停止", handed_off: "已移交", failed: "失败" } as Record<string, string>)[String(value)] ?? String(value);
  const worksColumns = [["work_id", idColumn], ["repo", 20], ["status", 8], ["consumed_step_seq", 17], ["pi_session_id", longIdColumn], ["updated_at", 24], ["objective", 60]] as const;
  const auditColumns = [["work_id", idColumn], ["repo", 20], ["status", 8], ["updated_at", 24], ["herdr", 10]] as const;
  const body = (() => {
    switch (options.command) {
      case "health": {
        if (!data.ok) return `不健康：${data.error ?? "快照未就绪"}`;
        const snapshot = data.snapshot as HealthSnapshot;
        return `健康：PID ${snapshot.pid} · 启动于 ${new Date(snapshot.startedAt).toISOString()} · 发布 ${snapshot.release.mode}\n` +
          table([["worksCount", snapshot.worksCount], ["gatesCount", snapshot.gatesCount], ["frictionsCount", snapshot.frictionsCount]].map(([k, v]) => ({ metric: k, value: v })),
            [["metric", 16], ["value", 10]]);
      }
      case "status":
        return `活跃工作 ${data.activeWorks} · 待确认 ${data.openGates} · 未决效应 ${data.unknownEffects}\n` +
          table(rows("recentFrictions").map(row => ({ ...row, friction_id: row.friction_id })), [["friction_id", longIdColumn], ["kind", 20], ["created_at", 24], ["summary", 70]]);
      case "works":
        return table(rows("works").map(row => ({ ...row, status: label(row.status) })), worksColumns);
      case "gates":
        return table(rows("gates"), [["gate_id", longIdColumn], ["work_id", idColumn], ["kind", 14], ["created_at", 24], ["title", 70]]);
      case "frictions":
        return table(rows("frictions"), [["friction_id", longIdColumn], ["kind", 20], ["work_id", idColumn], ["created_at", 24], ["summary", 70]]);
      case "audit":
        return `Herdr 清单：${data.complete ? "完整" : "不完整或不可用"}\n` +
          table(rows("works").map(row => ({ ...row, status: label(row.status) })), auditColumns) +
          (rows("unknownEffects").length ? `\n未决效应：${rows("unknownEffects").map(effect => String(effect.effect_id).slice(0, 12)).join(", ")}` : "");
    }
  })();
  return redactOutbound(body || "（无记录）");
}

export interface CliIo { out(text: string): void; err(text: string): void }

export async function main(argv: readonly string[], io: CliIo = { out: text => console.log(text), err: text => console.error(text) }): Promise<number> {
  try {
    const options = parseArgs(argv);
    const data = await collect(options);
    io.out(options.json ? JSON.stringify(redactObject(data), null, 2) : render(options, data));
    return options.command === "health" && !(data as { ok: boolean }).ok ? 1 : 0;
  } catch (error) {
    io.err(redactOutbound(error instanceof Error ? error.message : "unknown"));
    return 2;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
