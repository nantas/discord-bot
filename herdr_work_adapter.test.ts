import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DurableStore } from "./durable_store.ts";
import { EventStore } from "./event_store.ts";
import {
  createHerdrWorkAdapter,
  ensureHerdrWorkHandlesSchema,
  extractLatestAssistantTurn,
  hasMatchingUserObjective,
  HERDR_WORK_TERMINAL_NAME_RE,
  herdrWorkSessionPath,
  herdrWorkTerminalName,
} from "./herdr_work_adapter.ts";

function setupEnv(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "herdr-work-adapter-test-"));
  const dbPath = join(dir, "durable.sqlite");
  const stateDir = join(dir, "state");
  const repoPath = join(dir, "repo");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(repoPath, { recursive: true });

  const eventStore = new EventStore(dbPath, "test-consumer");
  const store = new DurableStore(eventStore, { leaseMs: 60_000, maxConcurrent: 2 });

  t.after(() => {
    eventStore.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return { dir, dbPath, stateDir, repoPath, eventStore, store };
}

test("deterministic naming and safe session path reject symlinks", (t) => {
  const { dir, stateDir } = setupEnv(t);
  const name1 = herdrWorkTerminalName("work-alpha-1");
  const name2 = herdrWorkTerminalName("work-alpha-1");
  const name3 = herdrWorkTerminalName("work-beta-2");

  assert.equal(name1, name2);
  assert.notEqual(name1, name3);
  assert.match(name1, HERDR_WORK_TERMINAL_NAME_RE);
  assert.ok(name1.startsWith("bot-"));

  const sessionPath = herdrWorkSessionPath(stateDir, "work-alpha-1");
  assert.ok(sessionPath.endsWith(".jsonl"));
  const wsDirStat = statSync(join(stateDir, "work-sessions"));
  assert.equal(wsDirStat.isDirectory(), true);
  assert.equal(wsDirStat.mode & 0o077, 0);

  // Symlinked session file must be rejected
  const symlinkWorkId = "work-symlink-file";
  const targetSessionPath = herdrWorkSessionPath(stateDir, symlinkWorkId);
  const realTarget = join(dir, "outside.jsonl");
  writeFileSync(realTarget, "", "utf8");
  symlinkSync(realTarget, targetSessionPath);
  assert.throws(() => herdrWorkSessionPath(stateDir, symlinkWorkId), /unsafe_work_session_file/);

  // Symlinked work-sessions dir must be rejected
  const badStateDir = join(dir, "bad-state");
  mkdirSync(badStateDir, { recursive: true });
  symlinkSync(join(dir, "repo"), join(badStateDir, "work-sessions"));
  assert.throws(() => herdrWorkSessionPath(badStateDir, "work-1"), /unsafe_work_sessions_dir/);
});

test("extractLatestAssistantTurn handles Pi JSONL shapes, ignores tool-only turns, and tolerates truncated tail", (t) => {
  const { dir, stateDir } = setupEnv(t);
  const sessionPath = herdrWorkSessionPath(stateDir, "work-jsonl");

  assert.equal(extractLatestAssistantTurn(sessionPath), null);

  const lines = [
    JSON.stringify({ type: "session", id: "sess-1" }),
    JSON.stringify({
      type: "message",
      id: "msg-1",
      message: { role: "user", content: [{ type: "text", text: "Fix bug" }] },
    }),
    JSON.stringify({
      type: "message",
      id: "msg-2",
      message: { role: "assistant", content: [{ type: "text", text: "First response" }] },
    }),
    // Tool-call-only turn should be skipped
    JSON.stringify({
      type: "message",
      id: "msg-3",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "checking files" },
          { type: "toolCall", id: "tc-1", name: "read", arguments: {} },
        ],
      },
    }),
    // Direct role shape with substantive text
    JSON.stringify({
      id: "msg-4",
      role: "assistant",
      content: [
        { type: "tool_use", id: "tu-1", name: "bash" },
        { type: "text", text: "Final summary ready" },
      ],
    }),
    // Truncated trailing line (mid-write)
    '{"type":"message","id":"msg-5","message":{"role":"assistant","content":[{"type":"text","te',
  ];
  writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");

  const turn = extractLatestAssistantTurn(sessionPath);
  assert.deepEqual(turn, { entryId: "msg-4", text: "Final summary ready" });

  // Symlinked session file is rejected
  const symPath = join(dir, "sym-session.jsonl");
  symlinkSync(sessionPath, symPath);
  assert.ok(lstatSync(symPath).isSymbolicLink());
  assert.throws(() => extractLatestAssistantTurn(symPath), /unsafe_work_session_file/);
});

test("startWork is idempotent, rebinds on crash recovery without duplicate spawn, and fails closed on unknown inventory", async (t) => {
  const { stateDir, repoPath, store } = setupEnv(t);
  const workId = "work-rebind-1";
  const terminalName = herdrWorkTerminalName(workId);

  let inventoryMode: "empty" | "live" | "unknown" = "unknown";
  const hcCalls: string[][] = [];

  const adapter = createHerdrWorkAdapter({
    store,
    stateDir,
    hcExec: async (args) => {
      hcCalls.push(args);
      if (args[0] === "ls") {
        if (inventoryMode === "unknown") return "not-json";
        if (inventoryMode === "empty") return JSON.stringify({ terminals: [] });
        return JSON.stringify({
          terminals: [
            { address: "t101", state: "live", name: terminalName, cwd: repoPath, status: "idle" },
          ],
        });
      }
      if (args[0] === "run") {
        return JSON.stringify({ address: "t101", created_ms: 1000 });
      }
      if (args[0] === "send") {
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
  });

  // 1. Unknown inventory fails closed without spawning
  const unknownRes = await adapter.startWork({
    workId,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Implement adapter",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.deepEqual(unknownRes, { status: "unknown", reason: "inventory_unavailable" });
  assert.equal(hcCalls.some((c) => c[0] === "run"), false);

  // 2. Empty inventory -> starts pi --session <sessionPath> and delivers objective
  inventoryMode = "empty";
  const started = await adapter.startWork({
    workId,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Implement adapter",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.ok("status" in started && started.status === "started");
  assert.equal(started.address, "t101");
  assert.equal(started.terminalName, terminalName);
  const runCall = hcCalls.find((c) => c[0] === "run");
  assert.ok(runCall);
  assert.ok(runCall.includes("--session"));
  assert.ok(runCall.includes(started.sessionPath));
  assert.ok(runCall.includes("--cwd"));
  assert.ok(runCall.includes(repoPath));
  assert.ok(runCall.includes("--name"));
  assert.ok(runCall.includes(terminalName));
  assert.ok(hcCalls.some((c) => c[0] === "send" && c[1] === "t101" && c[2] === "Implement adapter"));

  // 3. Crash recovery / second startWork sees live terminal -> rebinds without duplicate spawn
  inventoryMode = "live";
  const runCountBefore = hcCalls.filter((c) => c[0] === "run").length;
  const rebound = await adapter.startWork({
    workId,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Implement adapter",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.ok("status" in rebound && rebound.status === "rebound");
  assert.equal(rebound.address, "t101");
  assert.equal(hcCalls.filter((c) => c[0] === "run").length, runCountBefore);
});

test("sendWork delivers to live terminal and respawns with identical --session JSONL after exit", async (t) => {
  const { stateDir, repoPath, store } = setupEnv(t);
  const workId = "work-send-respawn";
  const terminalName = herdrWorkTerminalName(workId);

  let terminalState: "none" | "live1" | "finished1" | "live2" = "none";
  const runCalls: string[][] = [];
  const sendCalls: string[][] = [];

  const adapter = createHerdrWorkAdapter({
    store,
    stateDir,
    hcExec: async (args) => {
      if (args[0] === "ls") {
        if (terminalState === "none") return JSON.stringify({ terminals: [] });
        if (terminalState === "live1") {
          return JSON.stringify({
            terminals: [{ address: "t201", state: "live", name: terminalName, cwd: repoPath, status: "idle" }],
          });
        }
        if (terminalState === "finished1") {
          return JSON.stringify({
            terminals: [{ address: "t201", state: "finished", name: terminalName, cwd: repoPath, exit_code: 0 }],
          });
        }
        return JSON.stringify({
          terminals: [{ address: "t202", state: "live", name: terminalName, cwd: repoPath, status: "idle" }],
        });
      }
      if (args[0] === "run") {
        runCalls.push(args);
        if (runCalls.length === 1) {
          terminalState = "live1";
          return JSON.stringify({ address: "t201" });
        }
        terminalState = "live2";
        return JSON.stringify({ address: "t202" });
      }
      if (args[0] === "send") {
        sendCalls.push(args);
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
  });

  const started = await adapter.startWork({
    workId,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Initial objective",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.ok("status" in started && started.status === "started");
  const sessionPath = started.sessionPath;

  // Send to live terminal
  const sentLive = await adapter.sendWork({ workId, text: "Follow up 1" });
  assert.deepEqual(sentLive, { status: "sent", workId, address: "t201", respawned: false });

  // Terminal exits -> sendWork respawns with identical --session path
  terminalState = "finished1";
  const sentRespawn = await adapter.sendWork({ workId, text: "Resume work" });
  assert.deepEqual(sentRespawn, { status: "sent", workId, address: "t202", respawned: true });
  assert.equal(runCalls.length, 2);
  assert.ok(runCalls[1].includes(sessionPath));
  assert.ok(sendCalls.some((c) => c[1] === "t202" && c[2] === "Resume work"));
});

test("reconcileWork delivers onResult idempotently, retries on failure, and bridges blocked gate to sendWork", async (t) => {
  const { stateDir, repoPath, store } = setupEnv(t);
  const workId = "work-reconcile-gate";
  const terminalName = herdrWorkTerminalName(workId);

  let status: "working" | "blocked" | "idle" = "working";
  let failOnBlocked = true;
  let failOnResult = true;
  const blockedEvents: { workId: string; question: string; gateKey: string }[] = [];
  const resultEvents: { workId: string; summary: string; reportKey: string }[] = [];
  const sendCalls: string[][] = [];

  let adapter!: ReturnType<typeof createHerdrWorkAdapter>;
  adapter = createHerdrWorkAdapter({
    store,
    stateDir,
    hcExec: async (args) => {
      if (args[0] === "ls") {
        if (status === "working" && sendCalls.length === 0) {
          return JSON.stringify({ terminals: [] });
        }
        return JSON.stringify({
          terminals: [{ address: "t301", state: "live", name: terminalName, cwd: repoPath, status }],
        });
      }
      if (args[0] === "run") {
        return JSON.stringify({ address: "t301" });
      }
      if (args[0] === "send") {
        sendCalls.push(args);
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
    onBlocked: async (evt) => {
      if (failOnBlocked) throw new Error("transient_gate_error");
      blockedEvents.push(evt);
      // Verify calling sendWork from inside onBlocked does NOT deadlock
      await adapter.sendWork({ workId: evt.workId, text: "Operator answer: proceed" });
    },
    onResult: async (evt) => {
      if (failOnResult) throw new Error("transient_result_error");
      resultEvents.push(evt);
    },
  });

  const started = await adapter.startWork({
    workId,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Do work",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.ok("status" in started && started.status === "started");
  const sessionPath = started.sessionPath;

  // Working state
  const workingRes = await adapter.reconcileWork(workId);
  assert.equal(workingRes.state, "working");

  // Blocked state with assistant question
  status = "blocked";
  writeFileSync(
    sessionPath,
    `${JSON.stringify({
      type: "message",
      id: "gate-turn-1",
      message: { role: "assistant", content: [{ type: "text", text: "Should I proceed with migration?" }] },
    })}\n`,
    "utf8",
  );

  // First blocked attempt fails -> last_blocked_entry_id NOT persisted
  await assert.rejects(() => adapter.reconcileWork(workId), /transient_gate_error/);
  assert.equal(blockedEvents.length, 0);

  // Retry succeeds and sends operator answer via sendWork
  failOnBlocked = false;
  const blockedRes = await adapter.reconcileWork(workId);
  assert.equal(blockedRes.state, "blocked");
  assert.equal(blockedEvents.length, 1);
  assert.equal(blockedEvents[0].gateKey, "gate-turn-1");
  assert.ok(sendCalls.some((c) => c[1] === "t301" && c[2] === "Operator answer: proceed"));

  // Reconcile again while still blocked with same entryId -> idempotent, no duplicate onBlocked
  await adapter.reconcileWork(workId);
  assert.equal(blockedEvents.length, 1);

  // Idle state with final summary
  status = "idle";
  writeFileSync(
    sessionPath,
    [
      JSON.stringify({
        type: "message",
        id: "gate-turn-1",
        message: { role: "assistant", content: [{ type: "text", text: "Should I proceed with migration?" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "result-turn-2",
        message: { role: "assistant", content: [{ type: "text", text: "Migration completed." }] },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  // First result attempt fails -> last_delivered_entry_id NOT persisted
  await assert.rejects(() => adapter.reconcileWork(workId), /transient_result_error/);
  assert.equal(resultEvents.length, 0);

  // Retry succeeds -> returns completed_turn when new result is delivered
  failOnResult = false;
  const completedRes = await adapter.reconcileWork(workId);
  assert.equal(completedRes.state, "completed_turn");
  assert.equal(resultEvents.length, 1);
  assert.equal(resultEvents[0].reportKey, "result-turn-2");
  assert.equal(resultEvents[0].summary, "Migration completed.");

  // Reconcile again with same entryId -> idempotent, no duplicate onResult, returns idle
  const idleAgain = await adapter.reconcileWork(workId);
  assert.equal(idleAgain.state, "idle");
  assert.equal(resultEvents.length, 1);
});

test("handed_off never kills/removes terminal and blocks subsequent startWork/sendWork", async (t) => {
  const { stateDir, repoPath, store } = setupEnv(t);
  const workId = "work-handed-off";
  const terminalName = herdrWorkTerminalName(workId);
  const hcCalls: string[][] = [];
  let spawned = false;

  const adapter = createHerdrWorkAdapter({
    store,
    stateDir,
    hcExec: async (args) => {
      hcCalls.push(args);
      if (args[0] === "ls") {
        return JSON.stringify({
          terminals: spawned
            ? [{ address: "t401", state: "live", name: terminalName, cwd: repoPath, status: "idle" }]
            : [],
        });
      }
      if (args[0] === "run") {
        spawned = true;
        return JSON.stringify({ address: "t401" });
      }
      if (args[0] === "send") return JSON.stringify({ ok: true });
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
  });

  await adapter.startWork({
    workId,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Hand off later",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });

  const stopRes = await adapter.stopWork({ workId, disposition: "handed_off", reason: "operator_takeover" });
  assert.deepEqual(stopRes, {
    outcome: "committed_terminal",
    disposition: "handed_off",
    localHandlesReaped: false,
  });
  assert.equal(hcCalls.some((c) => c[0] === "kill" || c[0] === "rm"), false);

  const startAgain = await adapter.startWork({
    workId,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Should be ignored",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.deepEqual(startAgain, {
    outcome: "ignored_terminal",
    disposition: "handed_off",
    localHandlesReaped: false,
  });

  const sendAgain = await adapter.sendWork({ workId, text: "Should be ignored" });
  assert.deepEqual(sendAgain, {
    outcome: "ignored_terminal",
    disposition: "handed_off",
    localHandlesReaped: false,
  });
});

test("stopped verifies ownership before kill+rm and retains terminal on unknown inventory or mismatch", async (t) => {
  const { stateDir, repoPath, store } = setupEnv(t);
  const workUnknown = "work-stop-unknown";
  const workMismatch = "work-stop-mismatch";
  const workOwned = "work-stop-owned";

  let invOverride: string | null = null;
  const hcCalls: string[][] = [];
  const terminals = new Map<string, { address: string; name: string }>();

  const adapter = createHerdrWorkAdapter({
    store,
    stateDir,
    hcExec: async (args) => {
      hcCalls.push(args);
      if (args[0] === "ls") {
        if (invOverride !== null) return invOverride;
        return JSON.stringify({
          terminals: [...terminals.values()].map((entry) => ({
            address: entry.address,
            state: "live",
            name: entry.name,
            cwd: repoPath,
            status: "idle",
          })),
        });
      }
      if (args[0] === "run") {
        const nameIdx = args.indexOf("--name");
        const name = args[nameIdx + 1];
        const address = `t50${terminals.size + 1}`;
        terminals.set(name, { address, name });
        return JSON.stringify({ address });
      }
      if (args[0] === "send" || args[0] === "kill" || args[0] === "rm") {
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
  });

  for (const workId of [workUnknown, workMismatch, workOwned]) {
    await adapter.startWork({
      workId,
      repository: "nantas/discord-bot",
      target: workId,
      repoPath,
      objective: "Start",
      discordScopeId: "scope:1",
      anchorTaskId: `task:${workId}`,
    });
  }

  // 1. Unknown inventory -> retains terminal
  invOverride = "corrupt-json";
  const resUnknown = await adapter.stopWork({ workId: workUnknown, disposition: "stopped", reason: "cancel" });
  assert.deepEqual(resUnknown, {
    outcome: "committed_terminal",
    disposition: "stopped",
    localHandlesReaped: false,
    reason: "inventory_unknown",
  });
  assert.equal(hcCalls.some((c) => c[0] === "kill" || c[0] === "rm"), false);

  // 2. Ownership mismatch -> retains terminal
  invOverride = JSON.stringify({
    terminals: [
      { address: "t502", state: "live", name: "someone-elses-terminal", cwd: repoPath, status: "idle" },
    ],
  });
  const resMismatch = await adapter.stopWork({ workId: workMismatch, disposition: "stopped", reason: "cancel" });
  assert.deepEqual(resMismatch, {
    outcome: "committed_terminal",
    disposition: "stopped",
    localHandlesReaped: false,
    reason: "ownership_mismatch",
  });
  assert.equal(hcCalls.some((c) => c[0] === "kill" || c[0] === "rm"), false);

  // 3. Verified ownership -> kills and removes terminal
  invOverride = null;
  const resOwned = await adapter.stopWork({ workId: workOwned, disposition: "stopped", reason: "cancel" });
  assert.deepEqual(resOwned, {
    outcome: "committed_terminal",
    disposition: "stopped",
    localHandlesReaped: true,
  });
  assert.ok(hcCalls.some((c) => c[0] === "kill" && c[1] === "t503"));
  assert.ok(hcCalls.some((c) => c[0] === "rm" && c[1] === "t503"));
});

test("herdr_work_handles schema is idempotent on double-open with zero FK violations", (t) => {
  const { dbPath, stateDir } = setupEnv(t);
  const es1 = new EventStore(dbPath, "test-consumer");
  ensureHerdrWorkHandlesSchema(es1.db);
  es1.db.prepare(
    `INSERT INTO herdr_work_handles (work_id, terminal_name, address, session_path, repo_path, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("w-double-open", "bot-1234", "t999", join(stateDir, "s.jsonl"), "/tmp/repo", 12345);
  es1.close();

  const es2 = new EventStore(dbPath, "test-consumer");
  const store2 = new DurableStore(es2, { leaseMs: 60_000, maxConcurrent: 2 });
  createHerdrWorkAdapter({
    store: store2,
    stateDir,
    hcExec: async () => JSON.stringify({ terminals: [] }),
  });

  const fkViolations = es2.db.prepare("PRAGMA foreign_key_check").all();
  assert.deepEqual(fkViolations, []);

  const row = es2.db.prepare("SELECT work_id, address FROM herdr_work_handles WHERE work_id = ?").get("w-double-open") as
    | { work_id: string; address: string }
    | undefined;
  assert.deepEqual(row ? { ...row } : undefined, { work_id: "w-double-open", address: "t999" });
  es2.close();
});

test("regression(Blocker 1): crash recovery rebind delivers pending initial objective after spawn_response or initial_send failure", async (t) => {
  const { stateDir, repoPath, store } = setupEnv(t);

  // Case A: hc run succeeds on Herdr side but response is lost -> next startWork rebinds and sends objective (1 run + 1 send)
  const workLostResp = "work-lost-spawn-resp";
  const nameLostResp = herdrWorkTerminalName(workLostResp);
  let liveLostResp = false;
  let runCountA = 0;
  let sendCountA = 0;

  const adapterA = createHerdrWorkAdapter({
    store,
    stateDir,
    hcExec: async (args) => {
      if (args[0] === "ls") {
        return JSON.stringify({
          terminals: liveLostResp
            ? [{ address: "t601", state: "live", name: nameLostResp, cwd: repoPath, status: "idle" }]
            : [],
        });
      }
      if (args[0] === "run") {
        runCountA += 1;
        liveLostResp = true;
        throw new Error("spawn_response_lost");
      }
      if (args[0] === "send") {
        sendCountA += 1;
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
  });

  await assert.rejects(
    () =>
      adapterA.startWork({
        workId: workLostResp,
        repository: "nantas/discord-bot",
        target: "issue:119",
        repoPath,
        objective: "First objective",
        discordScopeId: "scope:1",
        anchorTaskId: "task:1",
      }),
    /spawn_response_lost/,
  );

  const reboundA = await adapterA.startWork({
    workId: workLostResp,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "First objective",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.ok("status" in reboundA && reboundA.status === "rebound");
  assert.equal(runCountA, 1);
  assert.equal(sendCountA, 1);

  // Subsequent startWork does not re-send initial objective
  const reboundA2 = await adapterA.startWork({
    workId: workLostResp,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "First objective",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.ok("status" in reboundA2 && reboundA2.status === "rebound");
  assert.equal(runCountA, 1);
  assert.equal(sendCountA, 1);

  // Case B: hc run succeeds, initial hc send fails -> handle persisted as pending, next startWork rebinds and sends
  const workSendFail = "work-initial-send-fail";
  const nameSendFail = herdrWorkTerminalName(workSendFail);
  let liveSendFail = false;
  let failSend = true;
  let runCountB = 0;
  let successSendCountB = 0;

  const adapterB = createHerdrWorkAdapter({
    store,
    stateDir,
    hcExec: async (args) => {
      if (args[0] === "ls") {
        return JSON.stringify({
          terminals: liveSendFail
            ? [{ address: "t602", state: "live", name: nameSendFail, cwd: repoPath, status: "idle" }]
            : [],
        });
      }
      if (args[0] === "run") {
        runCountB += 1;
        liveSendFail = true;
        return JSON.stringify({ address: "t602" });
      }
      if (args[0] === "send") {
        if (failSend) throw new Error("initial_send_failed");
        successSendCountB += 1;
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
  });

  await assert.rejects(
    () =>
      adapterB.startWork({
        workId: workSendFail,
        repository: "nantas/discord-bot",
        target: "issue:119",
        repoPath,
        objective: "Second objective",
        discordScopeId: "scope:1",
        anchorTaskId: "task:1",
      }),
    /initial_send_failed/,
  );

  failSend = false;
  const reboundB = await adapterB.startWork({
    workId: workSendFail,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Second objective",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.ok("status" in reboundB && reboundB.status === "rebound");
  assert.equal(runCountB, 1);
  assert.equal(successSendCountB, 1);
});

test("regression(Blocker 2): concurrent reconcileWork invokes onBlocked/onResult once and allows sendWork inside onBlocked", async (t) => {
  const { stateDir, repoPath, store } = setupEnv(t);
  const workId = "work-concurrent-reconcile";
  const terminalName = herdrWorkTerminalName(workId);

  let status: "blocked" | "idle" = "blocked";
  let blockedCalls = 0;
  let resultCalls = 0;
  const sendCalls: string[][] = [];

  let adapter!: ReturnType<typeof createHerdrWorkAdapter>;
  adapter = createHerdrWorkAdapter({
    store,
    stateDir,
    hcExec: async (args) => {
      if (args[0] === "ls") {
        return JSON.stringify({
          terminals: sendCalls.length === 0 && status === "blocked" && blockedCalls === 0
            ? []
            : [{ address: "t701", state: "live", name: terminalName, cwd: repoPath, status }],
        });
      }
      if (args[0] === "run") return JSON.stringify({ address: "t701" });
      if (args[0] === "send") {
        sendCalls.push(args);
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
    onBlocked: async (evt) => {
      blockedCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      await adapter.sendWork({ workId: evt.workId, text: "Approved" });
    },
    onResult: async () => {
      resultCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
    },
  });

  const started = await adapter.startWork({
    workId,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Concurrent check",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.ok("status" in started && started.status === "started");
  const sessionPath = started.sessionPath;

  writeFileSync(
    sessionPath,
    `${JSON.stringify({
      type: "message",
      id: "blk-1",
      message: { role: "assistant", content: [{ type: "text", text: "Need approval" }] },
    })}\n`,
    "utf8",
  );

  const [b1, b2] = await Promise.all([adapter.reconcileWork(workId), adapter.reconcileWork(workId)]);
  assert.equal(b1.state, "blocked");
  assert.equal(b2.state, "blocked");
  assert.equal(blockedCalls, 1);
  assert.ok(sendCalls.some((c) => c[1] === "t701" && c[2] === "Approved"));

  status = "idle";
  writeFileSync(
    sessionPath,
    `${JSON.stringify({
      type: "message",
      id: "res-1",
      message: { role: "assistant", content: [{ type: "text", text: "Done!" }] },
    })}\n`,
    "utf8",
  );

  const [r1, r2] = await Promise.all([adapter.reconcileWork(workId), adapter.reconcileWork(workId)]);
  assert.equal(resultCalls, 1);
  const states = [r1.state, r2.state].sort();
  assert.deepEqual(states, ["completed_turn", "idle"]);
});

test("regression(Blocker 3): sendWork respawn rejects unsafe sessionPath replaced by directory without calling hc run", async (t) => {
  const { stateDir, repoPath, store } = setupEnv(t);
  const workId = "work-unsafe-respawn";
  const terminalName = herdrWorkTerminalName(workId);

  let terminalState: "none" | "live" | "finished" = "none";
  let runCalls = 0;

  const adapter = createHerdrWorkAdapter({
    store,
    stateDir,
    hcExec: async (args) => {
      if (args[0] === "ls") {
        if (terminalState === "none") return JSON.stringify({ terminals: [] });
        if (terminalState === "live") {
          return JSON.stringify({
            terminals: [{ address: "t801", state: "live", name: terminalName, cwd: repoPath, status: "idle" }],
          });
        }
        return JSON.stringify({
          terminals: [{ address: "t801", state: "finished", name: terminalName, cwd: repoPath, exit_code: 0 }],
        });
      }
      if (args[0] === "run") {
        runCalls += 1;
        terminalState = "live";
        return JSON.stringify({ address: "t801" });
      }
      if (args[0] === "send") return JSON.stringify({ ok: true });
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
  });

  const started = await adapter.startWork({
    workId,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Init",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.ok("status" in started && started.status === "started");

  // Replace sessionPath with a directory after terminal finishes
  terminalState = "finished";
  rmSync(started.sessionPath, { recursive: true, force: true });
  mkdirSync(started.sessionPath, { recursive: true });

  await assert.rejects(() => adapter.sendWork({ workId, text: "Resume" }), /unsafe_work_session_file/);
  assert.equal(runCalls, 1);
});

test("regression(Fix 4): startWork returns ignored_terminal for stopped work even if session path is unsafe", async (t) => {
  const { stateDir, repoPath, store } = setupEnv(t);
  const workId = "work-stopped-unsafe-path";
  const terminalName = herdrWorkTerminalName(workId);
  let spawned = false;

  const adapter = createHerdrWorkAdapter({
    store,
    stateDir,
    hcExec: async (args) => {
      if (args[0] === "ls") {
        return JSON.stringify({
          terminals: spawned
            ? [{ address: "t901", state: "live", name: terminalName, cwd: repoPath, status: "idle" }]
            : [],
        });
      }
      if (args[0] === "run") {
        spawned = true;
        return JSON.stringify({ address: "t901" });
      }
      if (args[0] === "send" || args[0] === "kill" || args[0] === "rm") {
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
  });

  const started = await adapter.startWork({
    workId,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Start",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.ok("status" in started && started.status === "started");

  await adapter.stopWork({ workId, disposition: "stopped", reason: "done" });

  // Corrupt sessionPath into a directory after stopping
  rmSync(started.sessionPath, { recursive: true, force: true });
  mkdirSync(started.sessionPath, { recursive: true });

  const res = await adapter.startWork({
    workId,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Start again",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.deepEqual(res, {
    outcome: "ignored_terminal",
    disposition: "stopped",
    localHandlesReaped: false,
  });
});

test("regression(R3-round2): ACK lost while terminal is working or JSONL has user message does not re-send on rebind", async (t) => {
  const { stateDir, repoPath, store, eventStore } = setupEnv(t);
  const workId = "work-ack-lost-working";
  const terminalName = herdrWorkTerminalName(workId);
  const sessionPath = herdrWorkSessionPath(stateDir, workId);

  let runCalls = 0;
  let sendCalls = 0;
  let live = false;

  const adapter = createHerdrWorkAdapter({
    store,
    stateDir,
    hcExec: async (args) => {
      if (args[0] === "ls") {
        return JSON.stringify({
          terminals: live
            ? [{ address: "t950", state: "live", name: terminalName, cwd: repoPath, status: "working" }]
            : [],
        });
      }
      if (args[0] === "run") {
        runCalls += 1;
        live = true;
        return JSON.stringify({ address: "t950" });
      }
      if (args[0] === "send") {
        sendCalls += 1;
        // Objective was actually delivered and terminal is now working + JSONL has user message,
        // but the ACK was lost over IPC.
        writeFileSync(
          sessionPath,
          `${JSON.stringify({
            type: "message",
            id: "u-1",
            message: { role: "user", content: [{ type: "text", text: "Do work" }] },
          })}\n`,
          "utf8",
        );
        throw new Error("send_ack_lost");
      }
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
  });

  await assert.rejects(
    () =>
      adapter.startWork({
        workId,
        repository: "nantas/discord-bot",
        target: "issue:119",
        repoPath,
        objective: "Do work",
        discordScopeId: "scope:1",
        anchorTaskId: "task:1",
      }),
    /send_ack_lost/,
  );

  assert.equal(hasMatchingUserObjective(sessionPath, "Do work"), true);
  assert.equal(hasMatchingUserObjective(sessionPath, "Different objective"), false);
  assert.equal(extractLatestAssistantTurn(sessionPath), null);

  // Rebind sees matching user objective -> marks 'sent' and must NOT re-send!
  const rebound = await adapter.startWork({
    workId,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Do work",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.ok("status" in rebound && rebound.status === "rebound");
  assert.equal(runCalls, 1);
  assert.equal(sendCalls, 1);

  const row = eventStore.db
    .prepare("SELECT initial_send_state FROM herdr_work_handles WHERE work_id = ?")
    .get(workId) as { initial_send_state: string } | undefined;
  assert.equal(row?.initial_send_state, "sent");
});

test("regression(3-state): legacy upgrade (delivered vs undelivered) and initial_send failure followed by sendWork(followup)", async (t) => {
  // 1. Legacy table migration without initial_send_state column
  const dir = mkdtempSync(join(tmpdir(), "herdr-legacy-upgrade-"));
  const dbPath = join(dir, "durable.sqlite");
  const stateDir = join(dir, "state");
  const repoPath = join(dir, "repo");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(repoPath, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const workDelivered = "work-legacy-delivered";
  const workUndelivered = "work-legacy-undelivered";
  const nameDelivered = herdrWorkTerminalName(workDelivered);
  const nameUndelivered = herdrWorkTerminalName(workUndelivered);
  const sessionDelivered = herdrWorkSessionPath(stateDir, workDelivered);
  const sessionUndelivered = herdrWorkSessionPath(stateDir, workUndelivered);

  writeFileSync(
    sessionDelivered,
    `${JSON.stringify({ role: "user", content: "Legacy delivered objective" })}\n`,
    "utf8",
  );
  writeFileSync(sessionUndelivered, "", "utf8");

  const es1 = new EventStore(dbPath, "test-consumer");
  const store1 = new DurableStore(es1, { leaseMs: 60_000, maxConcurrent: 2 });
  // Create legacy schema WITHOUT initial_send_state
  es1.db.exec(`
    CREATE TABLE herdr_work_handles (
      work_id TEXT PRIMARY KEY,
      terminal_name TEXT NOT NULL,
      address TEXT,
      session_path TEXT NOT NULL,
      repo_path TEXT NOT NULL,
      last_delivered_entry_id TEXT,
      last_blocked_entry_id TEXT,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);
  store1.registerWorkIndex({
    workId: workDelivered,
    repository: "nantas/discord-bot",
    target: "issue:119",
    anchorTaskId: "task:1",
    childConversationId: `herdr:${nameDelivered}`,
    discordScopeId: "scope:1",
  });
  store1.registerWorkIndex({
    workId: workUndelivered,
    repository: "nantas/discord-bot",
    target: "issue:119",
    anchorTaskId: "task:2",
    childConversationId: `herdr:${nameUndelivered}`,
    discordScopeId: "scope:1",
  });
  es1.db.prepare(
    `INSERT INTO herdr_work_handles (work_id, terminal_name, address, session_path, repo_path, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(workDelivered, nameDelivered, "t1001", sessionDelivered, repoPath, 100);
  es1.db.prepare(
    `INSERT INTO herdr_work_handles (work_id, terminal_name, address, session_path, repo_path, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(workUndelivered, nameUndelivered, "t1002", sessionUndelivered, repoPath, 100);
  es1.close();

  const es2 = new EventStore(dbPath, "test-consumer");
  t.after(() => es2.close());
  const store2 = new DurableStore(es2, { leaseMs: 60_000, maxConcurrent: 2 });

  const sentCalls: string[][] = [];
  const adapter = createHerdrWorkAdapter({
    store: store2,
    stateDir,
    hcExec: async (args) => {
      if (args[0] === "ls") {
        return JSON.stringify({
          terminals: [
            { address: "t1001", state: "live", name: nameDelivered, cwd: repoPath, status: "idle" },
            { address: "t1002", state: "live", name: nameUndelivered, cwd: repoPath, status: "idle" },
          ],
        });
      }
      if (args[0] === "send") {
        sentCalls.push(args);
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
  });

  // Migrated rows start as 'unknown'
  const migratedDelivered = es2.db
    .prepare("SELECT initial_send_state FROM herdr_work_handles WHERE work_id = ?")
    .get(workDelivered) as { initial_send_state: string };
  assert.equal(migratedDelivered.initial_send_state, "unknown");

  // Upgrade delivered -> JSONL has matching user objective -> 0 sends, becomes 'sent'
  const resDelivered = await adapter.startWork({
    workId: workDelivered,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Legacy delivered objective",
    discordScopeId: "scope:1",
    anchorTaskId: "task:1",
  });
  assert.ok("status" in resDelivered && resDelivered.status === "rebound");
  assert.equal(sentCalls.filter((c) => c[1] === "t1001").length, 0);

  // Upgrade undelivered -> idle + no matching objective in JSONL -> delivers once, becomes 'sent'
  const resUndelivered = await adapter.startWork({
    workId: workUndelivered,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Legacy undelivered objective",
    discordScopeId: "scope:1",
    anchorTaskId: "task:2",
  });
  assert.ok("status" in resUndelivered && resUndelivered.status === "rebound");
  assert.deepEqual(
    sentCalls.filter((c) => c[1] === "t1002"),
    [["send", "t1002", "Legacy undelivered objective"]],
  );

  // 2. initial_send fails, then sendWork("followup") writes a different user message, then startWork rebinds -> still delivers objective!
  const workFollowup = "work-followup-before-rebind";
  const nameFollowup = herdrWorkTerminalName(workFollowup);
  const sessionFollowup = herdrWorkSessionPath(stateDir, workFollowup);
  let liveFollowup = false;
  let failInitialSend = true;
  const followupSends: string[][] = [];

  const adapterFollowup = createHerdrWorkAdapter({
    store: store2,
    stateDir,
    hcExec: async (args) => {
      if (args[0] === "ls") {
        return JSON.stringify({
          terminals: liveFollowup
            ? [{ address: "t1003", state: "live", name: nameFollowup, cwd: repoPath, status: "idle" }]
            : [],
        });
      }
      if (args[0] === "run") {
        liveFollowup = true;
        return JSON.stringify({ address: "t1003" });
      }
      if (args[0] === "send") {
        if (failInitialSend && args[2] === "Primary objective") {
          throw new Error("initial_send_failed");
        }
        followupSends.push(args);
        if (args[2] === "followup") {
          writeFileSync(
            sessionFollowup,
            `${JSON.stringify({ type: "message", id: "f-1", message: { role: "user", content: [{ type: "text", text: "followup" }] } })}\n`,
            "utf8",
          );
        }
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected hc args: ${args.join(" ")}`);
    },
  });

  await assert.rejects(
    () =>
      adapterFollowup.startWork({
        workId: workFollowup,
        repository: "nantas/discord-bot",
        target: "issue:119",
        repoPath,
        objective: "Primary objective",
        discordScopeId: "scope:1",
        anchorTaskId: "task:3",
      }),
    /initial_send_failed/,
  );

  await adapterFollowup.sendWork({ workId: workFollowup, text: "followup" });
  failInitialSend = false;

  const reboundFollowup = await adapterFollowup.startWork({
    workId: workFollowup,
    repository: "nantas/discord-bot",
    target: "issue:119",
    repoPath,
    objective: "Primary objective",
    discordScopeId: "scope:1",
    anchorTaskId: "task:3",
  });
  assert.ok("status" in reboundFollowup && reboundFollowup.status === "rebound");
  assert.deepEqual(followupSends, [
    ["send", "t1003", "followup"],
    ["send", "t1003", "Primary objective"],
  ]);
});
