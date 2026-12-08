#!/usr/bin/env node
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  committedConversationEntries,
  committedRevision,
  projectV2Facts,
  type V2EffectProjection,
  type V2GateProjection,
  type V2Projection,
  type V2TaskProjection,
  type V2WorkProjection,
} from "./durable_store.ts";
import { redactLocalPaths } from "./path_redaction.ts";
import { redact } from "./web/redact.ts";

// The attach observer reads the same committed Pi Durable facts as the Web console. It opens
// both databases read-only, never writes a row, never opens a lifecycle of its own, and never
// aborts, resumes, or cancels the observed child. Detaching only stops this process's polling:
// the child conversation and its tasks keep running.

export interface AttachOptions {
  /** Pi Durable SQLite database (conversations, entries, tasks, documents). */
  statePath?: string;
  /** Committed control-plane SQLite database (`work_index`, `effects`). */
  eventsPath?: string;
  /** Restrict the projection to one committed work. */
  workId?: string;
  /** Known credentials to redact from rendered text. */
  redactionSecrets?: readonly string[];
}

export interface AttachEntry {
  entryId: number;
  conversationId: string;
  commitSeq: number;
  kind: string;
  role: string | null;
  text: string | null;
  tools: readonly string[];
}

export interface AttachFollowOptions {
  signal: AbortSignal;
  write: (line: string) => void;
  pollMs?: number;
  limit?: number;
  /** Render the current committed snapshot before watching for commits. */
  snapshotFirst?: boolean;
}

export interface DurableAttach {
  readonly statePath: string | undefined;
  readonly eventsPath: string | undefined;
  snapshot(): V2Projection;
  entries(conversationId: string, options?: { before?: number; after?: number; limit?: number }): AttachEntry[];
  revision(): string;
  follow(options: AttachFollowOptions): Promise<void>;
  close(): void;
}

const readOnlyDatabase = (path: string | undefined) =>
  path !== undefined && path !== ":memory:" && lstatSync(path, { throwIfNoEntry: false })
    ? new DatabaseSync(path, { readOnly: true })
    : undefined;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function oneLine(value: unknown, max = 400): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function mapStrings(value: unknown, map: (text: string) => string): unknown {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([key, child]) => [key, mapStrings(child, map)]));
  }
  return value;
}

/** Redact known secrets and local absolute paths from text and structured output alike. */
export function redactAttachValue(value: unknown, secrets: readonly string[] = []): unknown {
  return mapStrings(redact(value, secrets), (text) => redactLocalPaths(text, true));
}

/** Describe one committed entry without trusting its payload shape. */
export function describeAttachEntry(record: string): Omit<AttachEntry, "entryId" | "conversationId" | "commitSeq"> {
  let parsed: unknown;
  try { parsed = JSON.parse(record); } catch { return { kind: "unreadable", role: null, text: null, tools: [] }; }
  const entry = object(parsed);
  const model = Array.isArray(entry.model) ? object(entry.model[0]) : {};
  const message = object(entry.message);
  const body = Object.keys(message).length ? message : Object.keys(model).length ? model : entry;
  const parts = Array.isArray(body.content) ? body.content.map(object) : [];
  const tools = [...new Set([
    typeof body.toolName === "string" ? body.toolName : null,
    ...parts.filter((part) => part.type === "toolCall" || part.type === "tool_use")
      .map((part) => (typeof part.name === "string" ? part.name : null)),
  ].filter((name): name is string => name !== null))];
  const text = oneLine(body.text) ?? oneLine(body.content) ?? oneLine(body.stdout) ??
    parts.map((part) => oneLine(part.text)).find((part): part is string => part !== null) ??
    oneLine(entry.text) ?? null;
  return {
    kind: typeof entry.kind === "string" ? entry.kind : typeof entry.type === "string" ? entry.type : "entry",
    role: typeof body.role === "string" ? body.role : null,
    text,
    tools,
  };
}

export function openDurableAttach(options: AttachOptions): DurableAttach {
  let pi: DatabaseSync | undefined;
  let events: DatabaseSync | undefined;
  let closed = false;
  const secrets = options.redactionSecrets ?? [];
  const statePath = options.statePath;
  const eventsPath = options.eventsPath;
  const piDb = () => closed ? undefined : pi ??= readOnlyDatabase(statePath);
  const eventsDb = () => closed ? undefined : events ??= readOnlyDatabase(eventsPath);
  const clean = (value: unknown) => {
    const redacted = redactAttachValue(value, secrets);
    return typeof redacted === "string" ? redacted : null;
  };

  function snapshot(): V2Projection {
    const db = eventsDb();
    if (!db) {
      return { works: [], gates: [], effects: [], counts: { works: 0, active: 0, waitingGate: 0, waitingTime: 0,
        done: 0, stopped: 0, handedOff: 0, gates: 0, effects: { open: 0, unknown: 0, receipt: 0 } } };
    }
    return projectV2Facts({ events: db, pi: piDb(), workId: options.workId });
  }

  function entries(conversationId: string, page: { before?: number; after?: number; limit?: number } = {}): AttachEntry[] {
    return committedConversationEntries(piDb(), conversationId, { before: page.before, after: page.after, limit: page.limit ?? 50 })
      .map((row) => {
        const described = describeAttachEntry(row.record);
        return { ...row, ...described, text: clean(described.text) };
      });
  }

  const revision = () => `${committedRevision(eventsDb())}|${committedRevision(piDb())}`;

  function renderWork(work: V2WorkProjection, write: (line: string) => void) {
    const target = work.target === null ? "-" : clean(work.target) ?? "-";
    write(`work ${work.workId} ${clean(work.repository) ?? work.repository} ${target} ${work.lifecycle}` +
      ` effects=${work.effectCounts.open}/${work.effectCounts.unknown}/${work.effectCounts.receipt}` +
      ` entries=${work.childConversationEntries.count}`);
    for (const gate of work.gates) write(`gate ${renderGate(gate)}`);
    for (const task of work.tasks.filter((task) => task.status === "waiting" || task.status === "sleeping")) {
      write(`task ${renderTask(task)}`);
    }
  }

  function follow({ signal, write, pollMs = 1_000, limit = 200, snapshotFirst = true }: AttachFollowOptions): Promise<void> {
    const seenEntries = new Map<string, number>();
    const seenWorkState = new Map<string, string>();
    const renderedEffects = new Map<string, string>();
    const effectSignature = (effect: V2EffectProjection) => `${effect.settlement}|${effect.remoteReceipt ?? ""}`;
    const pollEntries = (projection: V2Projection) => {
      for (const work of projection.works) {
        const conversationId = work.childConversationId;
        let since = seenEntries.get(conversationId) ?? 0;
        // Drain every page already committed before waiting for the next revision.
        for (;;) {
          const fresh = committedConversationEntries(piDb(), conversationId, { after: since, limit })
            .sort((left, right) => left.entryId - right.entryId);
          if (!fresh.length) break;
          for (const row of fresh) {
            const described = describeAttachEntry(row.record);
            since = Math.max(since, row.entryId);
            const role = described.role === null ? "" : ` ${described.role}`;
            write(`entry ${row.entryId} ${work.workId} ${described.kind}${role}: ${clean(described.text) ?? ""}`);
            for (const tool of described.tools) write(`tool ${row.entryId} ${work.workId} ${tool}`);
          }
          seenEntries.set(conversationId, since);
          if (fresh.length < limit) break;
        }
      }
    };
    let currentRevision = revision();
    let projection = snapshot();
    if (snapshotFirst) {
      write(`# attach state=${statePath ?? "-"} events=${eventsPath ?? "-"} revision=${currentRevision}`);
      for (const work of projection.works) {
        seenWorkState.set(work.workId, work.lifecycle);
        renderWork(work, write);
      }
      for (const effect of projection.effects) {
        renderedEffects.set(effect.effectId, effectSignature(effect));
        write(`effect ${renderEffect(effect)}`);
      }
      pollEntries(projection);
    }
    const wait = () => new Promise<void>((resolve) => {
      const timer = setTimeout(finish, pollMs);
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      }
      signal.addEventListener("abort", finish, { once: true });
    });
    return (async () => {
      while (!signal.aborted) {
        await wait();
        if (signal.aborted) break;
        const next = revision();
        if (next === currentRevision) continue;
        currentRevision = next;
        projection = snapshot();
        for (const work of projection.works) {
          if (seenWorkState.get(work.workId) === work.lifecycle) continue;
          seenWorkState.set(work.workId, work.lifecycle);
          renderWork(work, write);
        }
        for (const effect of projection.effects) {
          const signature = effectSignature(effect);
          if (renderedEffects.get(effect.effectId) === signature) continue;
          renderedEffects.set(effect.effectId, signature);
          write(`effect ${renderEffect(effect)}`);
        }
        pollEntries(projection);
      }
      // Detaching stops polling only. Nothing below reaches the observed conversation.
      write("# detached");
    })();
  }

  function renderGate(gate: V2GateProjection) {
    return `${gate.gateId ?? `task-${gate.taskId}`} ${gate.entry ?? gate.taskKind} work=${gate.workId}` +
      ` hash=${gate.payloadHash === null ? "-" : gate.payloadHash.slice(0, 12)}` +
      ` sha=${gate.expectedSha ?? "-"} waiting-on=${gate.waitingOn.join(",") || "-"}`;
  }

  function renderTask(task: V2TaskProjection) {
    return `${task.taskId} ${task.kind} ${task.status} background=${task.background} abort=${task.abortRequested}` +
      (task.sleepingUntil === null ? "" : ` until=${new Date(task.sleepingUntil).toISOString()}`) +
      (task.inputSummary === null ? "" : ` input=${clean(task.inputSummary) ?? ""}`);
  }

  function renderEffect(effect: V2EffectProjection) {
    return `${effect.effectId} ${effect.settlement} work=${effect.workId}` +
      ` intent=${clean(effect.intent) ?? effect.intent}` +
      ` summary=${clean(effect.canonicalPayloadSummary) ?? effect.canonicalPayloadSummary}` +
      ` receipt=${effect.remoteReceipt === null ? "-" : clean(effect.remoteReceipt) ?? "-"}`;
  }

  return {
    statePath,
    eventsPath,
    snapshot,
    entries,
    revision,
    follow,
    close() {
      if (closed) return;
      closed = true;
      pi?.close();
      events?.close();
      pi = undefined;
      events = undefined;
    },
  };
}

const usage = `Usage: node durable_attach.ts [options]

Read-only observer of the committed Pi Durable event stream. It prints live child output,
tool calls, parked HumanGate waits, and unreconciled effects from committed rows only.
Stopping it (Ctrl-C, SIGTERM, or terminal close) never aborts, resumes, or cancels the child.

Options:
  --state <path>              Pi Durable SQLite database (default: $DISCORD_ASK_STATE_PATH)
  --state-dir <dir>           Directory holding events.sqlite3 and discord-ask.sqlite3
  --events <path>             Control-plane SQLite database (default: <state-dir>/events.sqlite3)
  --work <workId>             Restrict the projection to one committed work
  --once                      Print the committed snapshot and exit
  --poll-ms <n>               Poll interval while following (default 1000)
  --json                      Print one JSON snapshot instead of text lines
  --redact-secret-env <name>  Redact the value of this environment variable
  --help                      Show this help
`;

export class UsageError extends Error {}

export function parseAttachArguments(argv: readonly string[]):
  { options: AttachOptions; once: boolean; json: boolean; pollMs: number } {
  const options: AttachOptions = {};
  let stateDir: string | undefined;
  let once = false;
  let json = false;
  let pollMs = 1_000;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined || next.startsWith("--")) throw new Error(`missing value for ${argument}`);
      return next;
    };
    switch (argument) {
      case "--state": options.statePath = value(); break;
      case "--events": options.eventsPath = value(); break;
      case "--state-dir": stateDir = value(); break;
      case "--work": options.workId = value(); break;
      case "--poll-ms": {
        const parsed = Number(value());
        if (!Number.isSafeInteger(parsed) || parsed < 50 || parsed > 3_600_000) throw new Error("invalid --poll-ms");
        pollMs = parsed;
        break;
      }
      case "--once": once = true; break;
      case "--json": json = true; break;
      case "--redact-secret-env": {
        const name = value();
        const secret = process.env[name];
        if (!secret) throw new Error(`missing environment secret ${name}`);
        options.redactionSecrets = [...(options.redactionSecrets ?? []), secret];
        break;
      }
      case "--help": throw new UsageError();
      default: throw new Error(`unknown option ${argument}`);
    }
  }
  if (stateDir) {
    options.statePath ??= join(stateDir, "discord-ask.sqlite3");
    options.eventsPath ??= join(stateDir, "events.sqlite3");
  }
  options.statePath ??= process.env.DISCORD_ASK_STATE_PATH;
  options.eventsPath ??= process.env.DISCORD_ASK_EVENTS_PATH;
  return { options, once, json, pollMs };
}

/** Runs the CLI. Returns the process exit code; it never touches the observed conversation. */
export async function runDurableAttach(
  argv: readonly string[],
  io: { stdout: (line: string) => void; stderr: (line: string) => void; signal?: AbortSignal } = {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
  },
): Promise<number> {
  let parsed: ReturnType<typeof parseAttachArguments>;
  try {
    parsed = parseAttachArguments(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stdout(usage.trimEnd());
      return 0;
    }
    io.stderr(`durable_attach: ${(error as Error).message}`);
    io.stderr(usage.trimEnd());
    return 2;
  }
  const { options, once, json, pollMs } = parsed;
  if (!options.statePath && !options.eventsPath) {
    io.stderr("durable_attach: provide --state-dir, --state, --events, or $DISCORD_ASK_STATE_PATH");
    return 2;
  }
  const attach = openDurableAttach(options);
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  io.signal?.addEventListener("abort", abort, { once: true });
  try {
    const projection = attach.snapshot();
    if (json) {
      io.stdout(JSON.stringify(redactAttachValue(projection, options.redactionSecrets ?? []), null, 2));
      return 0;
    }
    const lines: string[] = [];
    if (once) {
      await attach.follow({ signal: AbortSignal.abort(), write: (line) => lines.push(line), pollMs });
      for (const line of lines.filter((line) => line !== "# detached")) io.stdout(line);
      if (!projection.works.length && !projection.effects.length) {
        io.stderr("durable_attach: no committed works or effects found");
        return 1;
      }
      return 0;
    }
    await attach.follow({ signal: controller.signal, write: io.stdout, pollMs });
    return 0;
  } catch (error) {
    io.stderr(`durable_attach: ${(error as Error).message}`);
    return 1;
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
    io.signal?.removeEventListener("abort", abort);
    attach.close();
  }
}

if (import.meta.main) {
  process.exitCode = await runDurableAttach(process.argv.slice(2));
}
