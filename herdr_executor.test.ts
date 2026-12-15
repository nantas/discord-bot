import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import test, { type TestContext } from "node:test";
import { ControlStore } from "./control_store.ts";
import { HerdrExecutor, buildHerdrPiCommand, gitWorktreePort, herdrTerminalName, parseStepReceipt, parseWorkReceipt, renderTask, validateReceiptGate, worktreeBranch, type WorktreePort } from "./herdr_executor.ts";
import { PolicyProvider } from "./policy_provider.ts";
import type { WorktreeCleanliness, WorktreeCleanupResult } from "./durable_worktree.ts";

const guild = "123456789012345678";
const channel = "123456789012345679";
const secret = "discord-secret-0123456789";

/** In-memory Herdr: `run` starts a live terminal, `kill` finishes it, `rm` removes it, inventory reflects the map. */
function fakeHerdr() {
  type Terminal = { address: string; state: "live" | "finished"; name: string; cwd: string; status: string | null; exit_code?: number };
  const terminals = new Map<string, Terminal>();
  const calls: string[][] = [];
  const sent: { address: string; text: string }[] = [];
  const state = {
    inventoryUnavailable: false, inventoryJson: undefined as string | undefined, runFails: false, runAddress: undefined as string | undefined, counter: 0,
    runStatus: "idle" as Terminal["status"], runState: "live" as Terminal["state"],
    getStatus: null as { app?: string; state: string } | null, getAgent: undefined as string | undefined,
    beforeCommand: undefined as ((args: readonly string[]) => Promise<void>) | undefined,
  };
  const hcExec = async (args: readonly string[]) => {
    const list = [...args];
    calls.push(list);
    await state.beforeCommand?.(list);
    if (list[0] === "ls") {
      if (state.inventoryUnavailable) throw new Error("hc unavailable");
      return state.inventoryJson ?? JSON.stringify({ terminals: [...terminals.values()] });
    }
    if (list[0] === "run") {
      if (state.runFails) throw new Error("hc run exploded");
      const cwd = list[list.indexOf("--cwd") + 1]!;
      const name = list[list.indexOf("--name") + 1]!;
      const address = state.runAddress ?? `t${++state.counter}`;
      terminals.set(address, { address, state: state.runState, name, cwd, status: state.runStatus });
      return JSON.stringify({ address });
    }
    if (list[0] === "get") {
      assert.deepEqual(list, ["get", list[1], "--json"]);
      return JSON.stringify({ ...terminals.get(list[1]!), status: state.getStatus, agent: state.getAgent });
    }
    if (list[0] === "send") { sent.push({ address: list[1]!, text: list[2]! }); return ""; }
    if (list[0] === "kill") { const terminal = terminals.get(list[1]!); if (terminal) terminal.state = "finished"; return ""; }
    if (list[0] === "rm") { terminals.delete(list[1]!); return ""; }
    throw new Error(`unexpected hc command ${list[0]}`);
  };
  const runs = () => calls.filter(call => call[0] === "run");
  return { hcExec, terminals, calls, sent, state, runs };
}

function fakeWorktree(base: string) {
  const wt: WorktreePort & { ensured: string[]; cleaned: string[]; result: WorktreeCleanupResult; inspected: string[]; cleanliness: WorktreeCleanliness } = {
    ensured: [], cleaned: [], result: { status: "removed" },
    inspected: [], cleanliness: "clean",
    path: (_repoRoot: string, _base: string | null, workId: string) => join(base, "trusted", "worktrees", workId.slice(0, 12)),
    async ensure(_repoRoot: string, _base: string | null, workId: string, workspace: string) {
      wt.ensured.push(workspace);
      assert.ok(workId);
      mkdirSync(workspace, { recursive: true });
    },
    async cleanup(_repoRoot: string, _base: string | null, _workId: string, workspace: string) {
      wt.cleaned.push(workspace);
      if (wt.result.status === "removed") rmSync(workspace, { recursive: true });
      return wt.result;
    },
    async inspectCleanliness(_repoRoot: string, _base: string | null, workspace: string) {
      wt.inspected.push(workspace);
      return wt.cleanliness;
    },
  };
  return wt;
}

interface Harness {
  root: string; repoRoot: string; store: ControlStore; herdr: ReturnType<typeof fakeHerdr>; wt: ReturnType<typeof fakeWorktree>;
  executor: HerdrExecutor; deps: ConstructorParameters<typeof HerdrExecutor>[0];
  updates: { workId: string; status: string; summary: string | null; reason: string | null; stepSeq?: number; artifacts?: readonly string[] }[]; gates: string[];
  clock: { now: number; sleeps: number[]; afterSleep?: () => void };
  receipt: (workId: string, value: unknown) => void; createWork: (workId: string) => void;
}

async function harness(context: TestContext, options: { worktreePath?: string } = {}): Promise<Harness> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "herdr-executor-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const repoRoot = join(root, "trusted", "repo");
  const instanceDir = join(root, "instance");
  const builtinConfigDir = join(root, "code", "config");
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(instanceDir, { recursive: true, mode: 0o700 });
  mkdirSync(builtinConfigDir, { recursive: true });
  mkdirSync(join(instanceDir, "workflows"));
  const writeJson = (path: string, value: unknown, mode?: number) => writeFileSync(path, JSON.stringify(value), mode === undefined ? undefined : { mode });
  writeJson(join(builtinConfigDir, "control-plane.json"), {
    version: 1, discordPresentation: { mode: "channel", timezone: "Asia/Shanghai", hourlyThreads: { enabled: false } },
    webListener: { host: "127.0.0.1", port: 5432 },
    transaction: { maxConcurrentTransactions: 2, leaseSeconds: 60, heartbeatSeconds: 15, dispatchTimeoutSeconds: 120 }, relayTransport: "sse",
  });
  writeJson(join(instanceDir, "workflows", "repo.json"), {
    version: 2, repository: "owner/repo", repoRoot, baseBranch: "dev", discordChannel: "project",
    approval: { approverGroup: "maintainers", discord: true, github: true }, serviceIdentity: { actorId: "discord-bot", githubApp: "executor" },
    routing: { defaultRoute: "notice" },
  });
  const instancePath = join(instanceDir, "settings.local.json");
  writeJson(instancePath, {
    version: 1, trustedRoots: [join(root, "trusted")], githubApps: { executor: { ghProfile: "local-agent" }, reviewer: { ghProfile: "grok-bot" } },
    approverGroups: { maintainers: { discordUserIds: [guild], githubUserIds: ["42"] } },
    relay: { baseUrl: "https://relay.example.test/", consumerId: "unit", secretRef: "env:S_RELAY" },
    discord: { guildId: guild, channelIds: { project: channel }, secretRef: "env:S_DISCORD" },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "group/fake", secretRef: "env:S_MAGPIE" }, web: {},
  }, 0o600);
  const registryPath = join(instanceDir, "repo_registry.json");
  writeJson(registryPath, { repos: {} });
  const policy = await PolicyProvider.create({ instancePath, registryPath, builtinConfigDir, env: { S_RELAY: "relay-secret-0123456789", S_DISCORD: secret, S_MAGPIE: "magpie-secret-0123456789" } });
  const stateDir = join(root, "state");
  const clock: Harness["clock"] = { now: Date.parse("2026-01-01T00:00:00Z"), sleeps: [] };
  const store = new ControlStore(stateDir, { now: () => clock.now, knownSecrets: () => policy.knownSecrets() });
  context.after(() => store.close());
  const herdr = fakeHerdr();
  const wt = fakeWorktree(root);
  if (options.worktreePath) wt.path = () => options.worktreePath!;
  const updates: Harness["updates"] = [];
  const gates: Harness["gates"] = [];
  const deps: ConstructorParameters<typeof HerdrExecutor>[0] = {
    store, stateDir, policy, hcExec: herdr.hcExec, worktrees: wt,
    now: () => clock.now, readyTimeoutMs: 300,
    sleep: async ms => { clock.sleeps.push(ms); clock.now += ms; clock.afterSleep?.(); },
    onWorkUpdate: event => { updates.push(event); },
    onGateOpened: event => { gates.push(event.gate.gateId); },
  };
  const executor = new HerdrExecutor(deps);
  const createWork = (workId: string) => store.createWork({ workId, repo: "owner/repo", channelId: channel, threadId: null, requesterId: "u1", objective: "Fix the failing test" });
  const receipt = (workId: string, value: unknown) => {
    const work = store.getWork(workId)!;
    assert.ok(work.receiptPath, "receipt path is recorded at launch");
    writeFileSync(work.receiptPath, typeof value === "string" ? value : JSON.stringify(value));
  };
  return { root, repoRoot, store, herdr, wt, executor, deps, updates, gates, clock, receipt, createWork };
}

test("start launches Pi only inside the isolated worktree, writes task.md and records the terminal", async context => {
  const h = await harness(context);
  h.createWork("w-1");
  const result = await h.executor.start("w-1");
  assert.equal(result.outcome, "started");
  if (result.outcome !== "started") return;
  assert.match(result.address, /^t\d+$/);
  assert.equal(result.worktreePath, h.wt.path(h.repoRoot, "dev", "w-1"));
  assert.deepEqual(h.wt.ensured, [result.worktreePath]);
  assert.equal(h.herdr.runs().length, 1);
  const run = h.herdr.runs()[0]!;
  assert.equal(run[run.indexOf("--cwd") + 1], result.worktreePath);
  assert.notEqual(run[run.indexOf("--cwd") + 1], h.repoRoot, "never launch pi in the main checkout");
  assert.equal(run[run.indexOf("--name") + 1], herdrTerminalName("w-1"));
  assert.ok(run.includes("--no-parent") && run[0] === "run" && run.includes("--bg"));
  const work = h.store.getWork("w-1")!;
  assert.equal(work.status, "running");
  assert.equal(work.herdrAddress, result.address);
  assert.equal(work.branchName, worktreeBranch("w-1"));
  assert.match(work.branchName!, /^durable\/[a-f0-9]{12}$/);
  const task = readFileSync(work.taskPath!, "utf8");
  assert.ok(task.includes("Fix the failing test") && task.includes(result.worktreePath) && task.includes(work.receiptPath!) && task.includes('"version": 1'));
  assert.equal(h.herdr.sent.length, 1);
  assert.ok(h.herdr.sent[0]!.text.startsWith("Fix the failing test"));
  const effects = h.store.listEffects("w-1");
  assert.deepEqual(effects.map(effect => [effect.kind, effect.status]), [["herdr_work_start", "committed"]]);
  assert.deepEqual(h.store.listUnknownEffects(), []);
  // A second start rebinds to the live terminal instead of launching another one.
  const again = await h.executor.start("w-1");
  assert.equal(again.outcome, "rebound");
  assert.equal(h.herdr.runs().length, 1);
  assert.equal(h.herdr.sent.length, 1, "the initial objective is delivered exactly once");
  // Terminal state is respected.
  h.store.transitionWork("w-1", "done", { summary: "ok" });
  assert.deepEqual(await h.executor.start("w-1"), { outcome: "ignored_terminal", status: "done" });
  await assert.rejects(h.executor.start("missing"), /work_not_found/);
});

test("start refuses a worktree that is the main checkout or outside the trusted roots", async context => {
  const inside = await harness(context, { worktreePath: "" });
  inside.createWork("w-1");
  const repoRoot = inside.repoRoot;
  inside.wt.path = () => repoRoot;
  const result = await inside.executor.start("w-1");
  assert.equal(result.outcome, "failed");
  assert.equal(inside.store.getWork("w-1")?.status, "failed");
  assert.equal(inside.store.getWork("w-1")?.errorReason, "launch_failed");
  assert.equal(inside.herdr.runs().length, 0, "pi is never launched in the main checkout");
  assert.deepEqual(inside.store.listFrictions({ kind: "herdr_dead" }).map(friction => friction.summary), ["Work could not be launched in its isolated worktree (invalid_worktree_path)"]);
  assert.deepEqual(inside.updates.map(update => update.status), ["failed"]);

  const outside = await harness(context, { worktreePath: join(tmpdir(), "elsewhere", "w-1") });
  outside.createWork("w-2");
  assert.equal((await outside.executor.start("w-2")).outcome, "failed");
  assert.equal(outside.herdr.runs().length, 0);
});

test("a completed receipt finishes the work, redacts the summary and leaves the active pool", async context => {
  const h = await harness(context);
  h.createWork("w-1");
  await h.executor.start("w-1");
  h.receipt("w-1", { version: 1, workId: "w-1", status: "completed", summary: `Fixed it in /Users/nantas/x using ${secret}`, artifacts: ["src/a.ts"], updatedAt: "2026-01-01T00:00:00.000Z" });
  const [result] = await h.executor.pollActive();
  assert.equal(result?.state, "done");
  if (result?.state !== "done") return;
  assert.equal(result.work.status, "done");
  assert.equal(result.work.summary, "Fixed it in [LOCAL PATH] using [REDACTED]");
  assert.deepEqual(h.updates, [{ workId: "w-1", status: "done", summary: "Fixed it in [LOCAL PATH] using [REDACTED]", reason: null }]);
  assert.deepEqual(await h.executor.pollActive(), [], "a finished work is no longer polled");
  assert.equal((await h.executor.inspectOne("w-1")).state, "terminal");
  assert.deepEqual(h.gates, []);
});

test("a blocked receipt with a valid gate opens one redacted gate, blocks the work and stays idempotent", async context => {
  const h = await harness(context);
  h.createWork("w-1");
  await h.executor.start("w-1");
  h.receipt("w-1", { version: 1, workId: "w-1", status: "blocked", summary: "Need a decision", gate: { kind: "approval", title: `Deploy ${secret}?`, payload: { plan: "push to dev", note: "token: ghp_16C7e42F292c6912E7710c838347Ae178B4a" }, options: ["Approve", "Reject"] } });
  const first = await h.executor.inspectOne("w-1");
  assert.equal(first.state, "blocked");
  if (first.state !== "blocked") return;
  assert.equal(first.work.status, "blocked");
  assert.equal(first.gate.kind, "approval");
  assert.equal(first.gate.title, "Deploy [REDACTED]?");
  assert.deepEqual(JSON.parse(first.gate.redactedPayload), { plan: "push to dev", note: "token: [REDACTED]" });
  assert.equal(h.gates.length, 1);
  const second = await h.executor.inspectOne("w-1");
  assert.equal(second.state, "blocked");
  assert.equal(h.store.listOpenGates("w-1").length, 1, "re-polling never opens a duplicate gate");
  assert.equal(h.gates.length, 1);

  // The operator approves; the decision goes back to the worker and the consumed receipt is cleared.
  h.store.resolveGate({ gateId: first.gate.gateId, decision: "approved", decidedBy: guild, resumeText: "Approved: go ahead" });
  assert.ok(existsSync(first.work.receiptPath!), "receipt still present before resume");
  const resumed = await h.executor.resume("w-1");
  assert.equal(resumed.outcome, "sent");
  assert.equal(h.store.getWork("w-1")?.status, "running");
  assert.ok(existsSync(first.work.receiptPath!), "the old receipt is consumed logically, without deleting a concurrent replacement");
  assert.equal(h.herdr.sent.at(-1)?.text, "Approved: go ahead");
  assert.equal((await h.executor.inspectOne("w-1")).state, "running");
  assert.deepEqual(await h.executor.resume("w-1"), { outcome: "not_found" }, "resume only applies to a blocked work");
});

test("a blocked receipt without a valid gate opens a fallback alert gate and records friction instead of hanging", async context => {
  const h = await harness(context);
  h.createWork("w-1");
  await h.executor.start("w-1");
  h.receipt("w-1", { version: 1, workId: "w-1", status: "blocked", summary: `Stuck on ${secret}`, gate: { kind: "Approval", title: "", payload: "" } });
  const result = await h.executor.inspectOne("w-1");
  assert.equal(result.state, "blocked");
  if (result.state !== "blocked") return;
  assert.equal(result.gate.kind, "alert");
  assert.equal(result.gate.title, "Worker blocked without a valid gate");
  assert.equal(result.gate.redactedPayload, "Stuck on [REDACTED]");
  assert.equal(h.gates.length, 1);
  const frictions = h.store.listFrictions({ workId: "w-1" });
  assert.deepEqual(frictions.map(friction => friction.kind), ["watchdog_alert"]);
  assert.equal(JSON.parse(frictions[0]!.detailsJson!).gateError, "receipt_invalid_gate_kind");

  h.createWork("w-2");
  await h.executor.start("w-2");
  h.receipt("w-2", { version: 1, workId: "w-2", status: "blocked", summary: "No gate at all" });
  const missing = await h.executor.inspectOne("w-2");
  assert.equal(missing.state, "blocked");
  assert.equal(h.store.listFrictions({ workId: "w-2" })[0]?.kind, "watchdog_alert");
});

test("a failed receipt fails the work, records friction and notifies", async context => {
  const h = await harness(context);
  h.createWork("w-1");
  await h.executor.start("w-1");
  h.receipt("w-1", { version: 1, workId: "w-1", status: "failed", summary: "The build is broken upstream" });
  const result = await h.executor.inspectOne("w-1");
  assert.equal(result.state, "failed");
  const work = h.store.getWork("w-1")!;
  assert.equal(work.status, "failed");
  assert.equal(work.errorReason, "worker_failed");
  assert.equal(work.summary, "The build is broken upstream");
  assert.deepEqual(h.store.listFrictions({ workId: "w-1" }).map(friction => friction.kind), ["manual_correction"]);
  assert.deepEqual(h.updates, [{ workId: "w-1", status: "failed", summary: "The build is broken upstream", reason: "worker_failed" }]);
});

test("a dead terminal without a receipt fails the work once with a diagnostic from the session and records herdr_dead", async context => {
  const h = await harness(context);
  h.createWork("w-1");
  const started = await h.executor.start("w-1");
  if (started.outcome !== "started") throw new Error("not started");
  const work = h.store.getWork("w-1")!;
  writeFileSync(work.sessionPath!, [
    JSON.stringify({ type: "message", message: { role: "user", content: "do it" } }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "I cannot continue because the fixture is missing." }] } }),
    "{truncated line",
  ].join("\n"));
  h.herdr.terminals.get(started.address)!.state = "finished";
  h.herdr.terminals.get(started.address)!.exit_code = 1;
  const result = await h.executor.inspectOne("w-1");
  assert.equal(result.state, "failed");
  const failed = h.store.getWork("w-1")!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.errorReason, "herdr_dead");
  assert.equal(failed.summary, "I cannot continue because the fixture is missing.");
  const friction = h.store.listFrictions({ kind: "herdr_dead" })[0]!;
  assert.deepEqual(JSON.parse(friction.detailsJson!), { address: started.address, state: "finished", exitCode: 1, herdrStatus: "idle", inventoryComplete: true,
    diagnostic: "I cannot continue because the fixture is missing." });
  assert.equal(h.updates.at(-1)?.reason, "herdr_dead");
  assert.deepEqual(await h.executor.pollActive(), [], "polling stops after the work fails");
  assert.equal((await h.executor.inspectOne("w-1")).state, "terminal");

  // Absent terminal: same outcome, no diagnostic when there is no session transcript.
  h.createWork("w-2");
  const second = await h.executor.start("w-2");
  if (second.outcome !== "started") throw new Error("not started");
  h.herdr.terminals.delete(second.address);
  const absent = await h.executor.inspectOne("w-2");
  assert.equal(absent.state, "failed");
  assert.equal(JSON.parse(h.store.listFrictions({ workId: "w-2" })[0]!.detailsJson!).state, "absent");
});

test("an unknown inventory preserves the work and its resources without failing or killing anything", async context => {
  const h = await harness(context);
  h.createWork("w-1");
  const started = await h.executor.start("w-1");
  if (started.outcome !== "started") throw new Error("not started");
  h.herdr.state.inventoryUnavailable = true;
  assert.deepEqual(await h.executor.inspectOne("w-1"), { state: "unknown", workId: "w-1" });
  assert.equal(h.store.getWork("w-1")?.status, "running");
  assert.deepEqual(h.store.listFrictions(), []);
  assert.deepEqual(h.updates, []);
  assert.deepEqual(await h.executor.send("w-1", "hello"), { outcome: "unknown", reason: "inventory_unavailable" });
  h.createWork("w-3");
  assert.deepEqual(await h.executor.start("w-3"), { outcome: "unknown", reason: "inventory_unavailable" });
  assert.equal(h.herdr.runs().length, 1);
  assert.ok(h.herdr.terminals.has(started.address));
  h.herdr.state.inventoryUnavailable = false;
  assert.equal((await h.executor.inspectOne("w-1")).state, "running");
  // An incomplete inventory that omits the terminal is also unknown, not dead.
  h.herdr.state.inventoryJson = JSON.stringify({ terminals: [], hidden_finished: 3 });
  assert.deepEqual(await h.executor.inspectOne("w-1"), { state: "unknown", workId: "w-1" });
});

test("a live terminal keeps the work running and send delivers to it; a failed launch records an unknown effect", async context => {
  const h = await harness(context);
  h.createWork("w-1");
  const started = await h.executor.start("w-1");
  if (started.outcome !== "started") throw new Error("not started");
  h.herdr.terminals.get(started.address)!.status = "working";
  const running = await h.executor.inspectOne("w-1");
  assert.deepEqual(running, { state: "running", work: h.store.getWork("w-1"), address: started.address, herdrStatus: "working" });
  const sent = await h.executor.send("w-1", "please continue");
  assert.deepEqual(sent, { outcome: "sent", workId: "w-1", address: started.address, launched: false });
  assert.equal(h.herdr.sent.at(-1)?.text, "please continue");
  assert.deepEqual(await h.executor.send("missing", "x"), { outcome: "not_found" });

  // A malformed receipt is ignored while the worker is still live.
  h.receipt("w-1", "{not json");
  assert.equal((await h.executor.inspectOne("w-1")).state, "running");
  h.receipt("w-1", { version: 1, workId: "other", status: "completed", summary: "x" });
  assert.equal((await h.executor.inspectOne("w-1")).state, "running");

  h.createWork("w-2");
  h.herdr.state.runFails = true;
  const failed = await h.executor.start("w-2");
  assert.deepEqual(failed, { outcome: "unknown", reason: "inventory_unavailable" });
  assert.equal(h.store.getWork("w-2")?.status, "running");
  assert.deepEqual(h.store.listUnknownEffects("w-2").map(effect => effect.kind), ["herdr_work_start"], "an unconfirmed launch stays unknown for reconciliation");
  h.herdr.state.runFails = false;
  h.createWork("w-3");
  h.herdr.state.runAddress = "not-an-address";
  assert.equal((await h.executor.start("w-3")).outcome, "unknown");
  assert.deepEqual(h.store.listEffects("w-3").map(effect => effect.status), ["unknown"]);
});

test("stop with handed_off preserves the terminal and worktree; stop with stopped terminates and removes them", async context => {
  const h = await harness(context);
  h.createWork("w-1");
  const started = await h.executor.start("w-1");
  if (started.outcome !== "started") throw new Error("not started");
  h.receipt("w-1", { version: 1, workId: "w-1", status: "blocked", summary: "need a decision", gate: { kind: "approval", title: "Deploy?", payload: "ok?" } });
  await h.executor.inspectOne("w-1");
  const handed = await h.executor.stop("w-1", "handed_off");
  assert.equal(handed.outcome, "committed_terminal");
  if (handed.outcome !== "committed_terminal") return;
  assert.equal(handed.work.status, "handed_off");
  assert.equal(handed.work.errorReason, "forced_handoff");
  assert.equal(handed.herdr, "preserved");
  assert.equal(handed.worktree, null);
  assert.ok(h.herdr.terminals.get(started.address)?.state === "live", "terminal preserved");
  assert.deepEqual(h.wt.cleaned, [], "worktree preserved");
  assert.deepEqual(h.store.listFrictions({ workId: "w-1" }).map(friction => friction.kind), ["forced_handoff"]);
  assert.equal(h.store.listOpenGates("w-1").length, 0, "open gates are superseded");
  assert.equal(h.updates.at(-1)?.status, "handed_off");
  assert.deepEqual(JSON.parse(h.store.listHandoffEventsAfter(channel).at(-1)!.payloadRedacted),
    { status: "handed_off", herdr: "preserved", worktreeStatus: null });
  assert.deepEqual(await h.executor.stop("w-1", "handed_off"), { outcome: "already_terminal", status: "handed_off" });
  assert.deepEqual(await h.executor.stop("w-1", "stopped"), { outcome: "disposition_conflict", status: "handed_off" });
  assert.deepEqual(await h.executor.stop("missing", "stopped"), { outcome: "not_found" });

  h.createWork("w-2");
  const second = await h.executor.start("w-2");
  if (second.outcome !== "started") throw new Error("not started");
  const stopped = await h.executor.stop("w-2", "stopped");
  assert.equal(stopped.outcome, "committed_terminal");
  if (stopped.outcome !== "committed_terminal") return;
  assert.equal(stopped.work.status, "stopped");
  assert.equal(stopped.herdr, "killed");
  assert.deepEqual(stopped.worktree, { status: "removed" });
  assert.deepEqual(h.wt.cleaned, [second.worktreePath]);
  assert.equal(h.store.getWork("w-2")?.worktreePath, null);
  assert.ok(!h.herdr.terminals.has(second.address));
  assert.ok(h.herdr.calls.some(call => call[0] === "kill" && call[1] === second.address));
  assert.ok(h.herdr.calls.some(call => call[0] === "rm" && call[1] === second.address));
  assert.deepEqual(h.store.listFrictions({ workId: "w-2" }), []);
  assert.equal(h.updates.at(-1)?.status, "stopped");

  // A worktree that cannot be removed is reported through friction, never silently dropped.
  h.createWork("w-3");
  await h.executor.start("w-3");
  h.wt.result = { status: "blocked", reason: "dirty_worktree" };
  const blocked = await h.executor.stop("w-3", "stopped");
  assert.deepEqual(blocked.outcome === "committed_terminal" && blocked.worktree, { status: "blocked", reason: "dirty_worktree" });
  assert.deepEqual(h.store.listFrictions({ workId: "w-3" }).map(friction => friction.kind), ["watchdog_alert"]);
  assert.ok(h.store.getWork("w-3")?.worktreePath, "a blocked worktree path stays recorded for the operator");
});

test("legacy automatic completion preserves a dirty worktree as a resumable lease", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  await h.executor.start(leaseId);
  h.wt.cleanliness = "dirty_or_ahead";
  writeSession(h);
  h.receipt(leaseId, { version: 1, workId: leaseId, status: "completed", summary: "local commit" });
  assert.equal((await h.executor.inspectOne(leaseId)).state, "idle_warm");
  await h.executor.pollActive();
  assert.equal(h.store.getWork(leaseId)?.status, "idle_warm");
  assert.equal(h.store.db.prepare("SELECT count(*) AS n FROM lease_audit_log WHERE action = 'blocked' AND trigger_source = 'auto'").get()?.n, 1);
  assert.equal((await dispatch(h)).outcome, "sent");
});

test("pending actions block clean closure even when the receipt claims readiness", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  await dispatch(h);
  h.receipt(leaseId, { version: 3, workId: leaseId, stepSeq: 1, status: "completed", summary: "Pending review",
    deliveryReadiness: "ready_to_close", pendingActions: ["Resolve review"] });
  assert.equal((await h.executor.inspectOne(leaseId)).state, "idle_warm");
  assert.equal((await h.executor.stop(leaseId, "done")).outcome, "confirmation_required");
  assert.equal(h.herdr.terminals.size, 1);
  assert.deepEqual(h.wt.cleaned, []);
});

test("close recovery preserves the original actor and never touches a replacement terminal", async context => {
  const h = await harness(context);
  const work = await completeFirstStep(h);
  h.store.db.exec("CREATE TRIGGER fail_close BEFORE INSERT ON handoff_events BEGIN SELECT RAISE(ABORT, 'close_write_failed'); END");
  await assert.rejects(h.executor.stop(leaseId, "done", undefined, { actorId: guild, triggerSource: "button" }), /close_write_failed/);
  h.store.db.exec("DROP TRIGGER fail_close");
  h.herdr.terminals.set("t1", { address: "t1", state: "live", cwd: work.worktreePath!, name: herdrTerminalName(leaseId), status: "idle" });
  await new HerdrExecutor(h.deps).pollActive();
  assert.equal(h.store.getWork(leaseId)?.status, "done");
  assert.equal(h.herdr.terminals.get("t1")?.state, "live");
  assert.deepEqual(h.store.db.prepare("SELECT * FROM lease_audit_log").all().map(row => [row.actor_id, row.trigger_source, row.action]),
    [[guild, "button", "close"]]);
});

test("guard rechecks Git after terminal shutdown and refuses a raced or blocked cleanup", async context => {
  for (const race of ["write", "cleanup", "occupant"]) {
    const h = await harness(context);
    const work = await completeFirstStep(h);
    h.herdr.state.beforeCommand = async ([command]) => {
      if (command !== "kill") return;
      if (race === "write") h.wt.cleanliness = "dirty_or_ahead";
      if (race === "cleanup") h.wt.result = { status: "blocked", reason: "unpushed_commits" };
      if (race === "occupant") h.herdr.terminals.set("tx", { address: "tx", name: "other", cwd: work.worktreePath!, state: "live", status: "idle" });
    };
    assert.equal((await h.executor.stop(leaseId, "done")).outcome, "confirmation_required");
    assert.equal(h.store.getWork(leaseId)?.status, "idle_warm");
    assert.ok(existsSync(work.worktreePath!));
    assert.equal(h.store.getRuntimeMeta(`lease_close:${leaseId}`), undefined);
    assert.equal(h.store.db.prepare("SELECT action FROM lease_audit_log").get()?.action, "blocked");
    assert.equal(h.store.listHandoffEventsAfter(channel).filter(event => event.kind === "lease_closed").length, 0);
  }
});

test("an unconfirmed terminal stop cannot complete a confirmed discard", async context => {
  const h = await harness(context);
  const work = await completeFirstStep(h);
  h.herdr.state.inventoryUnavailable = true;
  assert.equal((await h.executor.stop(leaseId, "discard_unpushed")).outcome, "confirmation_required");
  assert.equal(h.store.getWork(leaseId)?.status, "idle_warm");
  assert.ok(existsSync(work.worktreePath!));
  assert.equal(h.herdr.terminals.size, 1);
});

test("review has a read-only task and its own terminal, receipt, branch and cleanup", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  await dispatch(h);
  const coding = h.store.getWork(leaseId)!;
  const workId = "w-review";
  h.store.createChannelLease({ workId, repo: coding.repo, channelId: channel, mode: "review", objective: "Review #5" });
  assert.equal((await h.executor.dispatchStep({ workId, intentRedacted: "Review #5", contextMarkdown: "review only" })).outcome, "sent");
  const review = h.store.getWork(workId)!;
  for (const key of ["herdrAddress", "branchName", "worktreePath", "sessionPath", "receiptPath"] as const) {
    assert.ok(review[key]);
    assert.notEqual(review[key], coding[key]);
  }
  assert.match(readFileSync(review.taskPath!, "utf8"), /read-only review/);
  h.receipt(workId, { version: 3, workId, stepSeq: 1, status: "completed", deliveryReadiness: "ready_to_close",
    summary: "Reviewed", pendingActions: [], linkedObjects: [{ kind: "pull_request", number: 5, relation: "reviews" }] });
  assert.equal((await h.executor.inspectOne(workId)).state, "idle_warm");
  assert.equal((await h.executor.stop(workId, "done")).outcome, "committed_terminal");
  assert.deepEqual(h.wt.cleaned, [review.worktreePath]);
  assert.equal(h.herdr.terminals.get(coding.herdrAddress!)?.state, "live");
  assert.deepEqual(h.store.getWork(leaseId), coding);
});

test("v3 delivery fields are validated and frozen, and v2 receipts remain readable", async context => {
  const v2 = { version: 2, workId: leaseId, stepSeq: 1, status: "completed", summary: "local work" };
  assert.deepEqual(parseStepReceipt(JSON.stringify(v2), leaseId, 1), { ok: true, receipt: v2 });
  const v3 = { ...v2, version: 3, deliveryReadiness: "pr_open", pendingActions: ["review " + secret],
    linkedObjects: [{ kind: "pull_request", number: 5, relation: "implements" }] };
  assert.deepEqual(parseStepReceipt(JSON.stringify(v3), leaseId, 1), { ok: true, receipt: v3 });
  for (const bad of [{ deliveryReadiness: "done" }, { pendingActions: undefined }, { pendingActions: [4] },
    { linkedObjects: [{ kind: "issue", number: 0, relation: "refs" }] }, { linkedObjects: [{ kind: "project", number: 4, relation: "refs" }] }]) {
    assert.equal(parseStepReceipt(JSON.stringify({ ...v3, ...bad }), leaseId, 1).ok, false);
  }
  const h = await harness(context);
  h.createWork(leaseId);
  await dispatch(h);
  writeSession(h);
  h.receipt(leaseId, v3);
  assert.equal((await h.executor.inspectOne(leaseId)).state, "idle_warm");
  const step = h.store.getWorkStep(leaseId, 1)!;
  assert.equal(step.deliveryReadiness, "pr_open");
  assert.deepEqual(step.pendingActions, ["review [REDACTED]"]);
  assert.deepEqual(step.linkedObjects, v3.linkedObjects);
  assert.deepEqual(h.store.graph.describeGitHubObject("owner/repo", "pull_request", 5).workIds, [leaseId]);
  assert.equal((await h.executor.stop(leaseId, "done")).outcome, "confirmation_required");
  h.clock.now += idleTtlMs;
  await h.executor.reapIdleLeases();
  h.clock.now += archiveTtlMs;
  await h.executor.archiveStaleHibernatedLeases();
  assert.equal(h.store.getWork(leaseId)?.status, "hibernated");
  assert.deepEqual(h.wt.cleaned, []);
});

test("v2 retains local delivery state and a close with dirty work needs a deliberate disposition", async context => {
  const h = await harness(context);
  h.wt.cleanliness = "dirty_or_ahead";
  const work = await completeFirstStep(h);
  assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryReadiness, "local_unpushed");
  const audit = { actorId: guild, triggerSource: "button" as const };
  assert.equal((await h.executor.stop(leaseId, "complete_clean", undefined, audit)).outcome, "confirmation_required");
  assert.deepEqual(h.store.getWork(leaseId), work);
  assert.equal(h.herdr.terminals.size, 1);
  assert.equal((await h.executor.stop(leaseId, "discard_unpushed", undefined, audit)).outcome, "committed_terminal");
  assert.equal(h.store.getWork(leaseId)?.status, "stopped");
  assert.equal(h.herdr.terminals.size, 0);
  assert.ok(existsSync(work.worktreePath!));
  assert.deepEqual(h.wt.cleaned, []);
  assert.deepEqual(h.store.db.prepare("SELECT * FROM lease_audit_log ORDER BY audit_id").all().map(row =>
    [row.action, row.actor_id, row.trigger_source, row.disposition, row.worktree_state]), [
    ["blocked", guild, "button", "complete_clean", "dirty_or_ahead"], ["discard", guild, "button", "discard_unpushed", "dirty_or_ahead"]]);
});

test("done closes clean leases and preserves dirty worktrees", async context => {
  const h = await harness(context);
  for (const cleanliness of ["clean", "dirty_or_ahead", "unavailable"] as const) {
    const id = `w-${cleanliness}`;
    h.createWork(id);
    const started = await h.executor.start(id);
    assert.equal(started.outcome, "started");
    if (started.outcome !== "started") throw new Error("not started");
    h.wt.cleanliness = cleanliness;
    const audit = { actorId: guild, triggerSource: "slash_command" as const };
    const result = await h.executor.stop(id, "done", undefined, audit);
    const row = h.store.db.prepare("SELECT * FROM lease_audit_log WHERE work_id = ?").get(id)!;
    assert.deepEqual([row.actor_id, row.trigger_source, row.worktree_state, row.disposition], [guild, "slash_command", cleanliness, "complete_clean"]);
    if (cleanliness !== "clean") {
      assert.equal(result.outcome, "confirmation_required");
      assert.equal(row.action, "blocked");
      assert.equal(h.store.getWork(id)?.status, "running");
      assert.ok(existsSync(started.worktreePath));
      assert.equal(h.wt.cleaned.includes(started.worktreePath), false);
      assert.equal(h.herdr.terminals.get(started.address)?.state, "live");
      assert.equal((await h.executor.stop(id, "handoff_preserve", undefined, audit)).outcome, "committed_terminal");
      assert.equal(h.store.getWork(id)?.status, "handed_off");
      assert.equal(h.herdr.terminals.get(started.address)?.state, "live");
      assert.equal(h.store.db.prepare("SELECT action FROM lease_audit_log WHERE work_id = ? ORDER BY audit_id DESC").get(id)?.action, "handoff");
      continue;
    }
    assert.equal(row.action, "close");
    assert.equal(result.outcome, "committed_terminal");
    if (result.outcome !== "committed_terminal") throw new Error("not closed");
    assert.equal(result.work.status, "done");
    assert.equal(result.work.errorReason, null);
    assert.equal(result.herdr, "killed");
    assert.equal(h.wt.cleaned.includes(started.worktreePath), cleanliness === "clean");
    assert.equal(existsSync(started.worktreePath), cleanliness !== "clean");
    assert.equal(h.store.listFrictions({ workId: id }).some(item => item.kind === "watchdog_alert"), cleanliness !== "clean");
    assert.deepEqual(JSON.parse(h.store.listHandoffEventsAfter(channel).at(-1)!.payloadRedacted),
      { status: "done", herdr: "killed", worktreeStatus: cleanliness === "clean" ? "removed" : cleanliness === "unavailable" ? "unavailable" : "blocked" });
    assert.equal(h.updates.at(-1)?.reason, "closed");
  }
});

test("stop never kills a terminal the Bot does not own and tolerates an unknown inventory", async context => {
  const h = await harness(context);
  h.createWork("w-1");
  const started = await h.executor.start("w-1");
  if (started.outcome !== "started") throw new Error("not started");
  h.herdr.terminals.get(started.address)!.name = "someone-elses-terminal";
  const mismatch = await h.executor.stop("w-1", "stopped");
  assert.equal(mismatch.outcome === "committed_terminal" && mismatch.herdr, "ownership_mismatch");
  assert.ok(!h.herdr.calls.some(call => call[0] === "kill"));

  h.createWork("w-2");
  await h.executor.start("w-2");
  h.herdr.state.inventoryUnavailable = true;
  const unknown = await h.executor.stop("w-2", "stopped");
  assert.equal(unknown.outcome === "committed_terminal" && unknown.herdr, "unknown");
  assert.equal(h.store.getWork("w-2")?.status, "stopped");
  assert.ok(!h.herdr.calls.some(call => call[0] === "kill"));
});

test("an index.lock hiding local commits and edits blocks unconfirmed stop without killing the worker", async context => {
  const h = await harness(context);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(h.repoRoot, "init", "-qb", "dev");
  git(h.repoRoot, "commit", "--allow-empty", "-qm", "base");
  h.createWork(leaseId);
  h.wt.ensure = async (repo, base, workId, path) => {
    git(repo, "worktree", "add", "-qb", worktreeBranch(workId), path, base!);
  };
  h.wt.inspectCleanliness = gitWorktreePort([join(h.root, "trusted")]).inspectCleanliness;
  assert.equal((await dispatch(h)).outcome, "sent");
  const work = h.store.getWork(leaseId)!;
  const path = work.worktreePath!;
  assert.equal((await h.executor.inspectWorktree(work)).worktreeState, "clean");
  git(path, "commit", "--allow-empty", "-qm", "unpushed");
  writeFileSync(join(path, "dirty.txt"), "local edits");
  assert.equal(git(path, "rev-list", "--count", "dev..HEAD"), "1");
  assert.equal((await h.executor.inspectWorktree(work)).worktreeState, "dirty_or_ahead");
  const lock = join(git(path, "rev-parse", "--path-format=absolute", "--git-dir"), "index.lock");
  writeFileSync(lock, "");
  assert.equal((await h.executor.inspectWorktree(work)).worktreeState, "unavailable");
  const result = await h.executor.stop(leaseId, "stopped", undefined, { actorId: guild, triggerSource: "tool" });
  assert.equal(result.outcome, "confirmation_required");
  assert.equal(result.outcome === "confirmation_required" && result.reason, "unavailable");
  assert.deepEqual(h.store.getWork(leaseId), work);
  assert.equal(h.herdr.terminals.get(work.herdrAddress!)?.state, "live");
  assert.ok(!h.herdr.calls.some(([cmd]) => cmd === "kill" || cmd === "rm"));
  assert.deepEqual(h.wt.cleaned, []);
  const audit = h.store.db.prepare("SELECT * FROM lease_audit_log WHERE work_id=?").get(leaseId)!;
  assert.deepEqual([audit.action, audit.worktree_state, audit.actor_id, audit.trigger_source], ["blocked", "unavailable", guild, "tool"]);
  assert.equal((await h.executor.stop(leaseId, "handoff_preserve")).outcome, "committed_terminal");
  assert.equal(h.herdr.terminals.get(work.herdrAddress!)?.state, "live");
  assert.equal(readFileSync(join(path, "dirty.txt"), "utf8"), "local edits");
  assert.ok(existsSync(lock));
});

test("confirmed discard may stop an unavailable worktree but must keep it intact", async context => {
  const h = await harness(context);
  const work = await completeFirstStep(h);
  h.wt.cleanliness = "unavailable";
  assert.equal((await h.executor.stop(leaseId, "stopped")).outcome, "confirmation_required");
  assert.equal((await h.executor.stop(leaseId, "discard_unpushed")).outcome, "committed_terminal");
  assert.equal(h.store.getWork(leaseId)?.status, "stopped");
  assert.equal(h.herdr.terminals.size, 0);
  assert.deepEqual(h.wt.cleaned, []);
  assert.ok(existsSync(work.worktreePath!));
});

test("production worktree port creates a real isolated branch and rejects a reused worktree checked out on another branch", async context => {
  const root = realpathSync(mkdtempSync(join(homedir(), ".thin-worktree-test-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const parent = join(root, "worktrees");
  const trustFile = join(root, "pi-trust.json");
  const wtBin = join(root, "wt");
  mkdirSync(repo);
  mkdirSync(parent);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(repo, "init", "-qb", "main");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "initial");
  writeFileSync(trustFile, JSON.stringify({ [root]: true }));
  writeFileSync(wtBin, `#!${process.execPath}
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'step') {
  const [, branch, template] = /^\\{% set branch = "([^"]+)" %\\}(.*)$/.exec(args[4]);
  console.log(JSON.stringify({ result: template.replace('{{ branch | sanitize }}', branch.replaceAll('/', '-')) }));
} else if (args[0] === 'switch') {
  const workspace = JSON.parse(args[args.indexOf('--config-set') + 1].slice('worktree-path='.length));
  execFileSync('git', ['worktree', 'add', '-qb', args[2], workspace, args[4]]);
  console.log(JSON.stringify({ path: workspace, branch: args[2] }));
} else process.exit(1);
`, { mode: 0o700 });
  const port = gitWorktreePort([root], { trustFile, wtBin, worktreeParentOverride: parent });
  const workId = "fresh-work";
  const workspace = port.path(repo, null, workId);
  assert.equal(existsSync(workspace), false);
  await port.ensure(repo, null, workId, workspace);
  assert.equal(git(workspace, "branch", "--show-current"), worktreeBranch(workId));
  assert.equal(git(repo, "branch", "--show-current"), "main");
  git(workspace, "switch", "-c", "unrelated");
  await assert.rejects(port.ensure(repo, null, workId, workspace), /worktree_binding_changed/);
});

test("send and poll prioritize receipts, and incomplete inventory can neither deliver nor fail active work", async context => {
  const h = await harness(context);
  h.createWork("receive");
  const started = await h.executor.start("receive");
  assert.equal(started.outcome, "started");
  if (started.outcome !== "started") return;
  const bound = h.herdr.terminals.get(started.address)!;
  h.herdr.state.inventoryJson = JSON.stringify({ terminals: [bound], hidden_finished: 1 });
  assert.equal((await h.executor.send("receive", "late question")).outcome, "unknown");
  assert.equal((await h.executor.inspectOne("receive")).state, "unknown");
  assert.equal(h.herdr.sent.length, 1);
  h.herdr.state.inventoryJson = undefined;
  h.herdr.terminals.delete(started.address);
  h.receipt("receive", { version: 1, workId: "receive", status: "completed", summary: "Receipt wins" });
  assert.deepEqual(await h.executor.send("receive", "too late"), { outcome: "ignored_terminal", status: "done" });
  assert.equal(h.store.getWork("receive")?.status, "done");
  assert.deepEqual(h.store.listFrictions(), []);
});

test("address reuse, unnamed and wrong-cwd terminals cannot receive work messages or trigger cleanup", async context => {
  const h = await harness(context);
  for (const change of [{ name: "foreigner" }, { name: undefined }, { cwd: "/Users/fixture/unrelated" }]) {
    const id = `foreign-${h.herdr.runs().length}`;
    h.createWork(id);
    const started = await h.executor.start(id);
    assert.equal(started.outcome, "started");
    if (started.outcome !== "started") return;
    Object.assign(h.herdr.terminals.get(started.address)!, change);
    assert.equal((await h.executor.send(id, "private follow-up")).outcome, "unknown");
    assert.equal((await h.executor.inspectOne(id)).state, "unknown");
    assert.equal(h.store.getWork(id)?.status, "running");
    const result = await h.executor.stop(id, "stopped");
    assert.equal(result.outcome === "committed_terminal" && result.herdr, "ownership_mismatch");
    assert.equal(h.herdr.terminals.get(started.address)?.state, "live");
    assert.ok(h.store.listFrictions({ workId: id }).some(row => row.kind === "watchdog_alert"));
  }
  assert.equal(h.herdr.sent.length, 3);
  assert.deepEqual(h.wt.cleaned, []);
  assert.ok(!h.herdr.calls.some(call => call[0] === "kill" || call[0] === "rm"));
});

test("a persisted unbound work starts once when inventory recovers on a later poll", async context => {
  const h = await harness(context);
  h.createWork("retry-start");
  h.herdr.state.inventoryUnavailable = true;
  assert.equal((await h.executor.start("retry-start")).outcome, "unknown");
  assert.equal(h.store.getWork("retry-start")?.herdrAddress, null);
  h.herdr.state.inventoryUnavailable = false;
  assert.equal((await h.executor.pollActive())[0]?.state, "running");
  assert.equal((await h.executor.pollActive())[0]?.state, "running");
  assert.equal(h.herdr.runs().length, 1);
  assert.equal(h.herdr.sent.length, 1);
});

test("parseWorkReceipt enforces the contract and renderTask documents it", () => {
  const valid: Record<string, unknown> = { version: 1, workId: "w-1", status: "completed", summary: "ok" };
  assert.deepEqual(parseWorkReceipt(JSON.stringify(valid), "w-1"), { ok: true, receipt: { version: 1, workId: "w-1", status: "completed", summary: "ok" } } as unknown);
  const cases: [unknown, string][] = [
    [{ ...valid, version: 2 }, "receipt_unsupported_version"],
    [{ ...valid, workId: "w-2" }, "receipt_work_id_mismatch"],
    [{ ...valid, status: "done" }, "receipt_invalid_status"],
    [{ ...valid, summary: 7 }, "receipt_invalid_summary"],
    [{ ...valid, artifacts: "a.ts" }, "receipt_invalid_artifacts"],
    [{ ...valid, updatedAt: 5 }, "receipt_invalid_updated_at"],
  ];
  for (const [value, error] of cases) assert.deepEqual(parseWorkReceipt(JSON.stringify(value), "w-1"), { ok: false, error }, JSON.stringify(value));
  assert.deepEqual(parseWorkReceipt("{", "w-1"), { ok: false, error: "receipt_invalid_json" });
  assert.deepEqual(parseWorkReceipt("[]", "w-1"), { ok: false, error: "receipt_not_an_object" });
  assert.deepEqual(parseWorkReceipt(JSON.stringify({ ...valid, status: "blocked", gate: "approval" }), "w-1").ok, true, "the envelope parses; the gate is checked separately");
  const gates: [unknown, string][] = [
    ["approval", "receipt_invalid_gate"],
    [{ kind: "Approval", title: "t", payload: "p" }, "receipt_invalid_gate_kind"],
    [{ kind: "approval", title: " ", payload: "p" }, "receipt_invalid_gate_title"],
    [{ kind: "approval", title: "t", payload: 5 }, "receipt_invalid_gate_payload"],
    [{ kind: "approval", title: "t", payload: "p", options: [""] }, "receipt_invalid_gate_options"],
  ];
  for (const [gate, error] of gates) assert.deepEqual(validateReceiptGate(gate), { ok: false, error }, JSON.stringify(gate));
  const choice = { label: "Ship", decision: "approved", description: "d".repeat(100), action: "a".repeat(300), tradeoff: "t".repeat(300) };
  const rich = { kind: "approval", title: "Ship?", payload: "now?", background: "b".repeat(4000), impact: "i".repeat(1500),
    recommendation: "r".repeat(600), refs: Array(10).fill("p".repeat(300)), options: [choice] };
  assert.deepEqual(validateReceiptGate(rich), { ok: true, gate: rich });
  for (const field of ["background", "impact", "recommendation"] as const) {
    assert.equal(validateReceiptGate({ ...rich, [field]: rich[field] + "!" }).ok, false);
  }
  for (const field of ["action", "tradeoff", "description"] as const) {
    assert.equal(validateReceiptGate({ ...rich, options: [{ ...choice, [field]: choice[field] + "!" }] }).ok, false);
  }
  for (const refs of [Array(11).fill("x"), ["x".repeat(301)], [false]]) assert.equal(validateReceiptGate({ ...rich, refs }).ok, false);
  assert.deepEqual(validateReceiptGate({ kind: "approval", title: "Ship?", payload: { a: 1 }, options: ["Yes", "No"] }),
    { ok: true, gate: { kind: "approval", title: "Ship?", payload: { a: 1 }, options: ["Yes", "No"] } });
  const task = renderTask({ workId: "w-1", objective: "goal", repo: "owner/repo", worktreePath: "/wt", branch: "durable/abc", baseBranch: "dev", taskPath: "/wt-task.md", receiptPath: "/receipt.json" });
  for (const needle of ["goal", "`owner/repo`", "/wt", "durable/abc", "`dev`", "/receipt.json", '"status": "completed" | "blocked" | "failed"', "Never touch", "main checkout",
    "background", "impact", "recommendation", "refs", "description", "tradeoff", "action"]) {
    assert.ok(task.includes(needle), needle);
  }
});


test("a terminal at a new address cannot rebind with only a name and no cwd", async context => {
  const h = await harness(context);
  h.createWork("address-change");
  const started = await h.executor.start("address-change");
  assert.equal(started.outcome, "started");
  if (started.outcome !== "started") return;
  const old = h.herdr.terminals.get(started.address)!;
  h.herdr.terminals.delete(started.address);
  const candidate = { ...old, address: "t99" };
  Reflect.deleteProperty(candidate, "cwd");
  h.herdr.terminals.set(candidate.address, candidate);
  assert.equal((await h.executor.start("address-change")).outcome, "unknown");
  assert.equal((await h.executor.send("address-change", "private")).outcome, "unknown");
  assert.equal((await h.executor.inspectOne("address-change")).state, "unknown");
  h.receipt("address-change", { workId: "address-change", version: 1, status: "blocked", summary: "Wait", gate: { kind: "approval", title: "Proceed?", payload: "fixture" } });
  await h.executor.inspectOne("address-change");
  const [gate] = h.store.listOpenGates("address-change");
  h.store.resolveGate({ gateId: gate!.gateId, decision: "approved", decidedBy: guild, resumeText: "Private decision" });
  assert.equal((await h.executor.resume("address-change")).outcome, "unknown");
  assert.equal(h.store.getWork("address-change")?.herdrAddress, started.address);
  const stopped = await h.executor.stop("address-change", "stopped");
  assert.equal(stopped.outcome === "committed_terminal" && stopped.herdr, "ownership_mismatch");
  assert.equal(h.herdr.terminals.get("t99")?.state, "live");
  assert.equal(h.herdr.sent.length, 1);
  assert.deepEqual(h.wt.cleaned, []);
  assert.ok(!h.herdr.calls.some(call => call[0] === "kill" || call[0] === "rm"));
});


test("terminal receipts settle pending legacy gates without a receipt hash before worker death checks", async context => {
  const h = await harness(context);
  for (const [id, status, ended, operation] of [
    ["legacy-complete", "completed", "absent", "poll"], ["legacy-failed", "failed", "finished", "send"],
  ] as const) {
    h.createWork(id);
    const started = await h.executor.start(id);
    assert.equal(started.outcome, "started");
    if (started.outcome !== "started") return;
    h.store.transitionWork(id, "blocked");
    const gate = h.store.openGate({ workId: id, channelId: channel, kind: "approval", title: "Legacy", payload: "fixture" });
    h.store.resolveGate({ gateId: gate.gateId, decision: "approved", decidedBy: guild, resumeText: "Do not replay me" });
    assert.equal(h.store.getPendingResume(id)?.receiptHash, null);
    h.receipt(id, { version: 1, workId: id, status, summary: "Terminal proof" });
    if (ended === "absent") h.herdr.terminals.delete(started.address);
    else h.herdr.terminals.get(started.address)!.state = "finished";
    const sends = h.herdr.sent.length;
    if (operation === "poll") await h.executor.pollActive();
    else await h.executor.send(id, "late follow-up");
    const settled = h.store.getWork(id);
    assert.equal(settled?.status, status === "completed" ? "done" : "failed");
    assert.equal(settled?.errorReason, status === "completed" ? null : "worker_failed");
    assert.equal(settled?.summary, "Terminal proof");
    assert.equal(h.store.getPendingResume(id), null);
    assert.equal(h.herdr.sent.length, sends);
    assert.deepEqual(h.store.listFrictions({ workId: id, kind: "herdr_dead" }), []);
  }
});

const leaseId = "w-lease";
const sessionId = "41033e70-8501-408a-97c7-7f804653c8bc";
const idleTtlMs = 20 * 60 * 1000;
const archiveTtlMs = 7 * 24 * 60 * 60 * 1000;

function dispatch(h: Harness, intentRedacted = "Implement the first change", contextMarkdown = "Incremental context") {
  return h.executor.dispatchStep({ workId: leaseId, intentRedacted, contextMarkdown });
}

function assertStepDelivery(h: Harness, seq: number, body = "Incremental context") {
  const work = h.store.getWork(leaseId)!;
  const step = h.store.getWorkStep(leaseId, seq)!;
  const prompt = h.herdr.sent.at(-1)!.text;
  assert.ok(prompt.includes(work.taskPath!));
  assert.equal(step.contextPath, join(dirname(work.taskPath!), "steps", `step-${seq}-context.md`));
  assert.equal(step.receiptPath, join(dirname(work.taskPath!), "receipts", `step-${seq}.json`));
  const context = readFileSync(step.contextPath, "utf8");
  const header = context.slice(0, context.indexOf("\n\n"));
  assert.ok(header.startsWith("## Current step"));
  assert.equal(context, `${header}\n\n${body}`);
  for (const surface of [prompt, readFileSync(work.taskPath!, "utf8"), header]) {
    for (const term of [`workId=${leaseId}`, `stepSeq=${seq}`, `contextPath=${step.contextPath}`, `receiptPath=${step.receiptPath}`,
      "Reread task.md and the current step context", "read-only", "Do not overwrite", "Never reuse a prior stepSeq or receipt path",
      "v3 JSON", "deliveryReadiness", "pendingActions", "linkedObjects", `"stepSeq": ${seq}`, "temp file in the same directory", `rename it to \`${step.receiptPath}\``]) {
      assert.ok(surface.includes(term), term);
    }
    if (seq > 1) assert.ok(surface.includes(`receipts/step-${seq - 1}.json`));
  }
}

function writeSession(h: Harness, id = sessionId, cwd = h.store.getWork(leaseId)!.worktreePath!) {
  const work = h.store.getWork(leaseId)!;
  writeFileSync(work.sessionPath!, `${JSON.stringify({ type: "session", version: 3, id, cwd })}\nignored transcript entry\n`);
}

async function completeFirstStep(h: Harness) {
  h.createWork(leaseId);
  assert.equal((await dispatch(h)).outcome, "sent");
  writeSession(h);
  h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 1, status: "completed", summary: "First change complete", artifacts: ["src/first.ts"] });
  assert.equal((await h.executor.inspectOne(leaseId)).state, "idle_warm");
  assert.equal(h.store.getWork(leaseId)?.piSessionId, sessionId);
  return h.store.getWork(leaseId)!;
}

async function hibernate(h: Harness) {
  await completeFirstStep(h);
  h.clock.now += idleTtlMs;
  await h.executor.reapIdleLeases();
  const work = h.store.getWork(leaseId)!;
  assert.equal(work.status, "hibernated");
  assert.equal(h.herdr.terminals.size, 0);
  return work;
}

test("external evidence is forwarded only to the owned live terminal of a stepped lease", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  const step = await dispatch(h);
  if (step.outcome !== "sent") throw new Error(`Unexpected dispatch: ${step.outcome}`);
  assert.deepEqual(await h.executor.send(leaseId, "ordinary follow-up"), { outcome: "failed", workId: leaseId, reason: "step_dispatch_required" });
  const assertDelivery = async (text: string) => {
    assert.deepEqual(await h.executor.deliverLiveExternal(leaseId, text),
      { outcome: "sent", workId: leaseId, address: step.address, launched: false });
    assert.deepEqual(h.herdr.calls.at(-1), ["send", step.address, text.replace(secret, "[REDACTED]")]);
    assert.equal(h.store.listWorkSteps(leaseId).length, 1);
  };
  await assertDelivery(`external while running ${secret}`);
  writeSession(h);
  h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 1, status: "completed", summary: "Done" });
  assert.equal((await h.executor.inspectOne(leaseId)).state, "idle_warm");
  await assertDelivery("external while warm");

  const terminal = h.herdr.terminals.get(step.address)!;
  const ownedName = terminal.name;
  terminal.name = "unrelated-terminal";
  const sendCount = h.herdr.sent.length;
  assert.deepEqual(await h.executor.deliverLiveExternal(leaseId, "external with conflicting ownership"),
    { outcome: "failed", workId: leaseId, reason: "terminal_not_live" });
  assert.equal(h.herdr.sent.length, sendCount);
  terminal.name = ownedName;
  h.clock.now += idleTtlMs;
  await h.executor.reapIdleLeases();
  assert.equal(h.store.getWork(leaseId)?.status, "hibernated");
  const callCount = h.herdr.calls.length;
  assert.deepEqual(await h.executor.deliverLiveExternal(leaseId, "external while asleep"),
    { outcome: "failed", workId: leaseId, reason: "lease_not_live" });
  assert.equal(h.herdr.calls.length, callCount, "hibernated delivery requires no Herdr invocation");
  h.store.transitionWork(leaseId, "done");
  assert.deepEqual(await h.executor.deliverLiveExternal(leaseId, "external after close"), { outcome: "ignored_terminal", status: "done" });
  assert.deepEqual(await h.executor.deliverLiveExternal("missing", "external without a lease"), { outcome: "not_found" });
  assert.equal(h.herdr.calls.length, callCount);
});

test("buildHerdrPiCommand preserves PATH for bare Pi with Node first", () => {
  assert.deepEqual(buildHerdrPiCommand("pi", "/fixture/session.jsonl", "/opt/node/bin/node", {
    homeDir: "/fixture/home", envPath: ":/custom/bin:/opt/node/bin:/fixture/home/.local/bin:/opt/homebrew/bin::/usr/bin:",
  }), ["/usr/bin/env",
    "PATH=/opt/node/bin:/fixture/home/.pi/agent/bin:/fixture/home/.local/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/custom/bin:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin",
    "pi", "--session", "/fixture/session.jsonl"]);
});

test("buildHerdrPiCommand prioritizes the absolute Pi directory and accepts an empty home", () => {
  assert.deepEqual(buildHerdrPiCommand("/custom/pi/bin/pi", "/fixture/session.jsonl", "/usr/bin/node", {
    homeDir: "", envPath: "/third-party/bin:/custom/pi/bin:/usr/bin",
  }), ["/usr/bin/env", "PATH=/usr/bin:/custom/pi/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/third-party/bin:/usr/local/bin:/bin:/usr/sbin:/sbin",
    "/custom/pi/bin/pi", "--session", "/fixture/session.jsonl"]);
});

test("buildHerdrPiCommand excludes relative PATH directories", () => {
  const command = buildHerdrPiCommand("./pi", "/fixture/session.jsonl", "/opt/node/bin/node", {
    envPath: ":/usr/bin:.:tools::/usr/bin:", homeDir: "relative-home",
  });
  assert.deepEqual(command, ["/usr/bin/env",
    "PATH=/opt/node/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin",
    "./pi", "--session", "/fixture/session.jsonl"]);
});

test("buildHerdrPiCommand uses the process PATH and home directory by default", () => {
  const previousPath = process.env.PATH;
  process.env.PATH = "/fixture/inherited/bin";
  try {
    const command = buildHerdrPiCommand("pi", "/fixture/session.jsonl", "/opt/node/bin/node");
    const dirs = command[1]!.slice("PATH=".length).split(":");
    assert.equal(dirs[0], "/opt/node/bin");
    assert.ok(dirs.includes("/fixture/inherited/bin"));
    if (homedir()) {
      assert.ok(dirs.includes(join(homedir(), ".pi", "agent", "bin")));
      assert.ok(dirs.includes(join(homedir(), ".local", "bin")));
    }
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

test("step 2 continues an idle_warm lease on its live Pi terminal after status done", async context => {
  const h = await harness(context);
  const work = await completeFirstStep(h);
  h.herdr.terminals.get(work.herdrAddress!)!.status = "done";
  assert.deepEqual(await dispatch(h, "Implement the second change"), {
    outcome: "sent", workId: leaseId, stepSeq: 2, address: work.herdrAddress, launched: false,
  });
  assert.equal(h.herdr.runs().length, 1);
  assert.deepEqual(h.herdr.sent.map(({ address }) => address), [work.herdrAddress, work.herdrAddress]);
  assert.equal(h.store.getWorkStep(leaseId, 2)?.deliveryState, "sent");
  assertStepDelivery(h, 2);
});

test("gate resume detects a rewritten prior receipt and corrects only step 2 once", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  assert.equal((await dispatch(h)).outcome, "sent");
  writeSession(h);
  h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 1, status: "blocked", summary: "Waiting",
    gate: { kind: "approval", title: "Continue?", payload: "Review" } });
  const blocked = await h.executor.inspectOne(leaseId);
  assert.equal(blocked.state, "blocked");
  const first = h.store.getWorkStep(leaseId, 1)!;
  h.herdr.terminals.get("t1")!.status = "done";
  h.store.resolveGate({ gateId: blocked.gate.gateId, decision: "approved", decidedBy: guild, resumeText: `Proceed ${secret}` });
  assert.equal((await h.executor.resumeAfterGate(leaseId)).outcome, "sent");
  assertStepDelivery(h, 2, "Proceed [REDACTED]");
  const wrong = JSON.stringify({ version: 2, workId: leaseId, stepSeq: 1, status: "completed", summary: `Wrong ${secret}` });
  writeFileSync(first.receiptPath, wrong);
  await Promise.all([h.executor.pollActive(), h.executor.inspectOne(leaseId)]);
  const restarted = new HerdrExecutor(h.deps);
  await restarted.pollActive();
  assert.deepEqual(h.store.getWorkStep(leaseId, 1), first);
  assert.equal(first.outcomeStatus, "blocked");
  assert.equal(h.store.getWorkStep(leaseId, 2)?.deliveryState, "sent");
  assert.equal(h.store.getWork(leaseId)?.consumedStepSeq, 1);
  assert.equal(h.store.getWork(leaseId)?.status, "running");
  assert.deepEqual(h.gates, [blocked.gate.gateId]);
  assert.deepEqual([...h.updates], []);
  const friction = h.store.listFrictions({ workId: leaseId, kind: "manual_correction" });
  assert.equal(friction.length, 1, "missing step 2 and rewritten step 1 must be diagnosed once");
  for (const term of [leaseId, "stepSeq=2", "receipts/step-2.json", "missing", "receipts/step-1.json", "mutated"]) {
    assert.ok(friction[0]!.summary.includes(term), term);
  }
  assert.equal(JSON.parse(friction[0]!.detailsJson!).priorReceiptMutated, true);
  for (const term of [h.root, secret, "Wrong"]) assert.ok(!JSON.stringify(friction).includes(term));
  assert.equal(h.herdr.sent.length, 3);
  assert.equal(h.herdr.sent[2]!.address, "t1");
  for (const term of ["task.md", "stepSeq=2", "receipts/step-2.json", '"stepSeq": 2', "already exists", "do not redo", "external actions"]) {
    assert.ok(h.herdr.sent[2]!.text.includes(term), term);
  }
  h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 2, status: "completed", summary: "Recovered" });
  await Promise.all([restarted.pollActive(), restarted.inspectOne(leaseId)]);
  assert.equal(h.store.getWork(leaseId)?.status, "idle_warm");
  assert.equal(h.store.getWork(leaseId)?.consumedStepSeq, 2);
  assert.equal(h.store.getRuntimeMeta(`receipt_watch:${leaseId}:2`), undefined);
  assert.equal(readFileSync(first.receiptPath, "utf8"), wrong);
  assert.deepEqual(h.store.getWorkStep(leaseId, 1), first);
  assert.deepEqual(h.updates.map(update => update.stepSeq), [2]);
});

test("idle grace resets on working, unknown status and incomplete inventory, then advises handoff once", async context => {
  const h = await harness(context);
  const work = await completeFirstStep(h);
  assert.equal((await dispatch(h)).outcome, "sent");
  assertStepDelivery(h, 2);
  const terminal = h.herdr.terminals.get(work.herdrAddress!)!;
  const inspect = () => h.executor.inspectOne(leaseId);
  const friction = () => h.store.listFrictions({ workId: leaseId, kind: "manual_correction" });
  for (const status of ["working", "unknown", null, "incomplete"]) {
    terminal.status = "idle";
    await inspect();
    h.clock.now += 60_000;
    terminal.status = status;
    if (status === "incomplete") h.herdr.state.inventoryJson = JSON.stringify({ terminals: [{ ...terminal, status: "done" }], hidden_finished: 1 });
    assert.equal((await inspect()).state, status === "incomplete" ? "unknown" : "running");
    h.herdr.state.inventoryJson = undefined;
    assert.equal(h.store.getRuntimeMeta<{ quietSince?: number }>(`receipt_watch:${leaseId}:2`)?.quietSince, undefined);
  }
  terminal.status = "idle";
  await inspect();
  h.clock.now += 59_999;
  await inspect();
  assert.equal(friction().length, 0);
  h.clock.now++;
  await inspect();
  assert.equal(friction().length, 1);
  assert.equal(h.herdr.sent.length, 3);
  assert.match(friction()[0]!.summary, /stepSeq=2.*missing.*mutated=false/);
  h.clock.now += 59_999;
  await inspect();
  assert.equal(friction().length, 1);
  h.clock.now++;
  await Promise.all([inspect(), h.executor.pollActive()]);
  assert.equal(friction().length, 2);
  assert.match(friction()[0]!.summary, /\/close handoff/);
  assert.equal(h.herdr.sent.length, 3);
  assert.equal(h.store.getWork(leaseId)?.status, "running");
  assert.equal(h.herdr.terminals.size, 1);
  assert.deepEqual(h.wt.cleaned, []);
  assert.equal((await h.executor.stop(leaseId, "handed_off")).outcome, "committed_terminal");
  assert.equal(h.store.getRuntimeMeta(`receipt_watch:${leaseId}:2`), undefined);
  assert.equal(h.store.getRuntimeMeta(`receipt_fp:${leaseId}`), undefined);
  assert.equal(h.herdr.terminals.size, 1);
  assert.deepEqual(h.wt.cleaned, []);
});

test("invalid receipt triggers one claimed reminder even if send fails and the executor restarts", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  assert.equal((await dispatch(h)).outcome, "sent");
  writeSession(h);
  h.receipt(leaseId, "incomplete json");
  const deps = { ...h.deps, missingReceiptGraceMs: 50 };
  let claimed = false;
  h.herdr.state.beforeCommand = async ([command]) => {
    if (command !== "send") return;
    const watch = h.store.getRuntimeMeta<{ correctionAttempted: boolean; quietSince: number }>(`receipt_watch:${leaseId}:1`);
    claimed = watch?.correctionAttempted === true && watch.quietSince === h.clock.now;
    throw new Error(`do not log ${h.root} ${secret}`);
  };
  const executor = new HerdrExecutor(deps);
  await executor.pollActive();
  h.clock.now += 50;
  await executor.pollActive();
  assert.ok(claimed);
  const restarted = new HerdrExecutor(deps);
  h.clock.now += 50;
  await Promise.all([restarted.pollActive(), restarted.inspectOne(leaseId)]);
  assert.equal(h.herdr.calls.filter(([command]) => command === "send").length, 2);
  const friction = h.store.listFrictions({ workId: leaseId, kind: "manual_correction" });
  assert.equal(friction.length, 3);
  assert.ok(friction.every(row => row.summary.includes("receipts/step-1.json invalid")));
  assert.ok(friction.some(row => row.summary.includes("unconfirmed")));
  assert.ok(friction.some(row => row.summary.includes("/close handoff")));
  for (const term of ["do not log", h.root, secret, "incomplete json"]) assert.ok(!JSON.stringify(friction).includes(term));
  assert.equal(h.store.getWork(leaseId)?.consumedStepSeq, 0);
  h.herdr.terminals.get("t1")!.state = "finished";
  assert.equal((await restarted.inspectOne(leaseId)).state, "failed");
  assert.equal(h.store.getRuntimeMeta(`receipt_watch:${leaseId}:1`), undefined);
});

for (const unsafe of ["symlink", "oversize", "rebound", "wrong session", "no delivery address"] as const) {
  test(`receipt recovery preserves the lease and advises manual handoff for ${unsafe}`, async context => {
    const h = await harness(context);
    const work = await completeFirstStep(h);
    assert.equal((await dispatch(h)).outcome, "sent");
    const step = h.store.getWorkStep(leaseId, 2)!;
    if (unsafe === "symlink") symlinkSync(work.receiptPath!, step.receiptPath);
    if (unsafe === "oversize") writeFileSync(step.receiptPath, Buffer.alloc(1024 * 1024 + 1));
    if (unsafe === "wrong session") writeSession(h, "replacement");
    if (unsafe === "no delivery address") h.store.clearRuntimeMeta(`receipt_watch:${leaseId}:2`);
    if (unsafe === "rebound") {
      const original = h.herdr.terminals.get("t1")!;
      h.herdr.terminals.delete("t1");
      h.herdr.terminals.set("t2", { ...original, address: "t2" });
      await h.executor.pollActive();
      h.herdr.terminals.delete("t2");
      h.herdr.terminals.set("t1", original);
    }
    await h.executor.pollActive();
    h.clock.now += 60_000;
    await Promise.all([h.executor.inspectOne(leaseId), h.executor.pollActive()]);
    const friction = h.store.listFrictions({ workId: leaseId, kind: "manual_correction" });
    assert.equal(friction.length, 1);
    assert.match(friction[0]!.summary, /Automatic reminder withheld.*\/close handoff/);
    assert.equal(h.store.getRuntimeMeta<{ handoffAdvised: boolean }>(`receipt_watch:${leaseId}:2`)?.handoffAdvised, true);
    if (unsafe === "symlink" || unsafe === "oversize") assert.ok(friction.every(row => row.summary.includes("unsafe")));
    assert.equal(h.herdr.calls.filter(([command]) => command === "send").length, 2);
    assert.equal(h.store.getWork(leaseId)?.consumedStepSeq, 1);
    assert.deepEqual(h.store.getWorkStep(leaseId, 2), step);
    assert.equal(h.herdr.terminals.size, 1);
    assert.deepEqual(h.wt.cleaned, []);
  });
}

for (const legacy of [false, true]) {
  test(`prior mutation is detected using ${legacy ? "the legacy settled summary" : "the settled fingerprint"}`, async context => {
    const h = await harness(context);
    const first = await completeFirstStep(h);
    const key = `receipt_fp:${leaseId}`;
    const fp = h.store.getRuntimeMeta<{ seq: number; fingerprint: string }>(key)!;
    assert.equal(fp.seq, 1);
    assert.match(fp.fingerprint, /^[a-f0-9]{64}$/);
    if (legacy) h.store.clearRuntimeMeta(key);
    assert.equal((await dispatch(h)).outcome, "sent");
    await h.executor.pollActive();
    assert.equal(h.herdr.sent.length, 2);
    const prior = JSON.parse(readFileSync(first.receiptPath!, "utf8"));
    writeFileSync(first.receiptPath!, JSON.stringify({ ...prior, ...(legacy ? { summary: "New summary" } : { artifacts: ["changed"] }) }));
    await h.executor.pollActive();
    assert.equal(h.herdr.sent.length, 3);
    assert.equal(h.store.listFrictions({ kind: "manual_correction" }).length, 1);
    assert.equal(h.store.getWorkStep(leaseId, 1)?.summaryRedacted, "First change complete");
  });
}

for (const [ledger, damage] of [
  ["legacy", "wrong step"], ["legacy", "truncated"], ["legacy", "symlink"],
  ["modern", "deleted"], ["modern", "symlink"], ["modern", "oversize"],
] as const) {
  test(`prior receipt damage is diagnosed immediately for ${ledger} ledger and ${damage} file`, async context => {
    const h = await harness(context);
    const work = await completeFirstStep(h);
    const frozen = h.store.getWorkStep(leaseId, 1)!;
    if (ledger === "legacy") h.store.clearRuntimeMeta(`receipt_fp:${leaseId}`);
    assert.equal((await dispatch(h)).outcome, "sent");
    const path = work.receiptPath!;
    if (damage === "wrong step") writeFileSync(path, JSON.stringify({ version: 2, workId: leaseId, stepSeq: 2, status: "completed", summary: "Misplaced" }));
    if (damage === "truncated") writeFileSync(path, "{truncated");
    if (damage === "oversize") writeFileSync(path, Buffer.alloc(1024 * 1024 + 1));
    if (damage === "deleted" || damage === "symlink") rmSync(path);
    if (damage === "symlink") symlinkSync(work.taskPath!, path);
    const before = h.clock.now;
    await h.executor.pollActive();
    assert.equal(h.clock.now, before);
    const friction = h.store.listFrictions({ workId: leaseId, kind: "manual_correction" });
    assert.equal(friction.length, 1);
    assert.equal(JSON.parse(friction[0]!.detailsJson!).priorReceiptMutated, true);
    assert.match(friction[0]!.summary, /stepSeq=2.*step-2\.json missing.*step-1\.json mutated=true/);
    const unsafe = damage === "symlink" || damage === "oversize";
    assert.equal(h.herdr.sent.length, unsafe ? 2 : 3);
    if (unsafe) assert.match(friction[0]!.summary, /withheld \(unsafe prior receipt\).*\/close handoff/);
    assert.deepEqual(h.store.getWorkStep(leaseId, 1), frozen);
    assert.equal(h.store.getWork(leaseId)?.consumedStepSeq, 1);
  });
}

for (const condition of ["unsafe current file", "missing session"] as const) {
  test(`withheld reminder stays manual after recovery of ${condition}`, async context => {
    const h = await harness(context);
    h.createWork(leaseId);
    assert.equal((await dispatch(h)).outcome, "sent");
    if (condition !== "missing session") writeSession(h);
    h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 1, status: "completed", summary: "First change" });
    assert.equal((await h.executor.inspectOne(leaseId)).state, "idle_warm");
    const prior = h.store.getWorkStep(leaseId, 1)!;
    assert.equal((await dispatch(h)).outcome, "sent");
    const current = h.store.getWorkStep(leaseId, 2)!;
    writeFileSync(prior.receiptPath, JSON.stringify({ version: 2, workId: leaseId, stepSeq: 1, status: "completed", summary: "Changed" }));
    if (condition === "unsafe current file") symlinkSync(prior.receiptPath, current.receiptPath);
    await h.executor.pollActive();
    const initial = h.store.listFrictions({ workId: leaseId, kind: "manual_correction" });
    const watch = h.store.getRuntimeMeta<{ reported?: boolean; handoffAdvised?: boolean; correctionAttempted?: boolean }>(`receipt_watch:${leaseId}:2`)!;
    assert.equal(h.herdr.sent.length, 2);
    if (condition === "unsafe current file") rmSync(current.receiptPath);
    else writeSession(h);
    h.clock.now += 60_000;
    const restarted = new HerdrExecutor(h.deps);
    await Promise.all([restarted.inspectOne(leaseId), restarted.pollActive()]);
    assert.equal(h.herdr.sent.length, 2, "no reminder after referral to a human");
    assert.equal(initial.length, 1);
    assert.match(initial[0]!.summary, /withheld.*\/close handoff/);
    assert.ok(initial[0]!.summary.includes(condition === "unsafe current file" ? "unsafe current receipt" : "unverified terminal or session"));
    assert.equal(watch.reported, true);
    assert.equal(watch.handoffAdvised, true);
    assert.equal(watch.correctionAttempted, undefined);
    assert.deepEqual(h.store.listFrictions({ workId: leaseId, kind: "manual_correction" }), initial);
    assert.deepEqual(h.store.getWorkStep(leaseId, 1), prior);
    h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 2, status: "completed", summary: "Recovered manually" });
    assert.equal((await restarted.inspectOne(leaseId)).state, "idle_warm");
    assert.equal(h.store.getRuntimeMeta(`receipt_watch:${leaseId}:2`), undefined);
  });
}

test("a previously withheld reminder from an older executor only adds handoff guidance", async context => {
  const h = await harness(context);
  const work = await completeFirstStep(h);
  assert.equal((await dispatch(h)).outcome, "sent");
  const key = `receipt_watch:${leaseId}:2`;
  h.store.setRuntimeMeta(key, { sentAddress: work.herdrAddress, quietSince: h.clock.now, reported: true });
  h.clock.now += 60_000;
  const restarted = new HerdrExecutor(h.deps);
  await restarted.pollActive();
  await restarted.pollActive();
  assert.equal(h.herdr.sent.length, 2);
  assert.equal(h.store.getRuntimeMeta<{ handoffAdvised: boolean }>(key)?.handoffAdvised, true);
  const friction = h.store.listFrictions({ workId: leaseId, kind: "manual_correction" });
  assert.equal(friction.length, 1);
  assert.match(friction[0]!.summary, /withheld.*\/close handoff/);
});

test("fresh receipt conflict is rejected before creating an orphan worktree", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  const dir = join(h.deps.stateDir, "works", leaseId);
  mkdirSync(join(dir, "receipts"), { recursive: true });
  const path = join(dir, "receipts", "step-1.json");
  writeFileSync(path, "stray");
  const expected = h.wt.path(h.repoRoot, "dev", leaseId);
  assert.deepEqual(await dispatch(h), { outcome: "failed", workId: leaseId, reason: "step_receipt_conflict:1" });
  assert.equal(h.store.getWork(leaseId)?.worktreePath, null);
  assert.equal((await h.executor.stop(leaseId, "stopped")).outcome, "committed_terminal");
  assert.deepEqual(h.wt.ensured, []);
  assert.equal(existsSync(expected), false);
  assert.equal(existsSync(join(dir, "steps")), false);
  assert.equal(readFileSync(path, "utf8"), "stray");
  assert.equal(h.herdr.runs().length, 0);
});

test("a receipt arriving during the inventory round trip wins over a correction", async context => {
  const h = await harness(context);
  await completeFirstStep(h);
  assert.equal((await dispatch(h)).outcome, "sent");
  await h.executor.pollActive();
  h.clock.now += 60_000;
  h.herdr.state.beforeCommand = async ([command]) => {
    if (command === "ls") h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 2, status: "completed", summary: "Just in time" });
  };
  assert.equal((await h.executor.inspectOne(leaseId)).state, "idle_warm");
  assert.equal(h.herdr.sent.length, 2);
  assert.deepEqual(h.store.listFrictions({ kind: "manual_correction" }), []);
});

for (const attempted of [false, true]) {
  test(`pending receipt ${attempted ? "recovers after an unknown send" : "cannot settle or authorize an unsent step"}`, async context => {
    const h = await harness(context);
    h.createWork(leaseId);
    if (attempted) h.herdr.state.beforeCommand = async ([command]) => { if (command === "send") throw new Error("send interrupted"); };
    else h.herdr.state.runStatus = "working";
    assert.equal((await dispatch(h)).outcome, attempted ? "unknown" : "pending");
    assert.equal(h.store.getRuntimeMeta(`step_send:${leaseId}:1`), attempted ? true : undefined);
    assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryState, "pending");
    h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 1, status: "completed", summary: "Fixture" });
    h.herdr.terminals.get("t1")!.status = "idle";
    const restarted = new HerdrExecutor(h.deps);
    await restarted.pollActive();
    await restarted.pollActive();
    assert.equal(h.store.getWork(leaseId)?.status, attempted ? "idle_warm" : "running");
    assert.equal(h.store.getWork(leaseId)?.consumedStepSeq, attempted ? 1 : 0);
    assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryState, attempted ? "settled" : "pending");
    assert.equal(h.herdr.calls.filter(([cmd]) => cmd === "send").length, attempted ? 1 : 0);
    assert.equal(h.store.getRuntimeMeta(`step_send:${leaseId}:1`), undefined);
    assert.equal(h.updates.length, attempted ? 1 : 0);
  });
}

test("upgrade restores the step header on legacy pending files before the first send", async context => {
  const h = await harness(context);
  const first = await completeFirstStep(h);
  const terminal = h.herdr.terminals.get(first.herdrAddress!)!;
  terminal.status = "working";
  assert.equal((await dispatch(h, "Second change", `Incremental context ${secret}`)).outcome, "pending");
  const step = h.store.getWorkStep(leaseId, 2)!;
  const task = readFileSync(first.taskPath!, "utf8");
  writeFileSync(first.taskPath!, task.slice(0, task.indexOf("## Current step")) + task.slice(task.indexOf("## Goal")));
  writeFileSync(step.contextPath, "Incremental context [REDACTED]");
  terminal.status = "idle";
  const restarted = new HerdrExecutor(h.deps);
  await restarted.pollActive();
  assert.equal(h.herdr.sent.length, 2);
  assertStepDelivery(h, 2, "Incremental context [REDACTED]");
  assert.match(readFileSync(first.taskPath!, "utf8"), /Second change/);
});

test("a pre-existing future receipt blocks step creation without changing the settled lease", async context => {
  const h = await harness(context);
  const first = await completeFirstStep(h);
  const path = join(dirname(first.receiptPath!), "step-2.json");
  const stray = JSON.stringify({ version: 2, workId: leaseId, stepSeq: 2, status: "completed", summary: "Stray" });
  writeFileSync(path, stray);
  const task = readFileSync(first.taskPath!);
  assert.equal((await dispatch(h, "Second change")).outcome, "failed");
  assert.deepEqual(h.store.getWork(leaseId), first);
  assert.equal(h.store.getWorkStep(leaseId, 2), undefined);
  assert.deepEqual(readFileSync(first.taskPath!), task);
  assert.equal(readFileSync(path, "utf8"), stray);
  assert.equal(h.herdr.sent.length, 1);
});

test("a warm pending step still accepts done when polling resumes after a restart", async context => {
  const h = await harness(context);
  const work = await completeFirstStep(h);
  const terminal = h.herdr.terminals.get(work.herdrAddress!)!;
  terminal.status = "working";
  assert.equal((await dispatch(h, "Implement the second change")).outcome, "pending");
  assert.equal(h.herdr.sent.length, 1);
  const restarted = new HerdrExecutor(h.deps);
  terminal.status = "done";
  await restarted.pollActive();
  await restarted.pollActive();
  assert.equal(h.store.getWorkStep(leaseId, 2)?.deliveryState, "sent");
  assert.deepEqual(h.herdr.sent.map(({ address }) => address), [work.herdrAddress, work.herdrAddress]);
  assert.equal(h.herdr.runs().length, 1);
  assertStepDelivery(h, 2);
});

for (const swap of [
  { timing: "before dispatch", status: "done" },
  { timing: "before dispatch", status: "working" },
  { timing: "before dispatch with polling", status: "done" },
  { timing: "after pending", status: "done" },
] as const) {
  test(`step 2 waits for idle after a terminal address change ${swap.timing} (${swap.status})`, async context => {
    const h = await harness(context);
    const work = await completeFirstStep(h);
    assert.equal(work.herdrAddress, "t1");
    const initial = h.herdr.terminals.get("t1")!;
    const replacement = { ...initial, address: "t2", status: swap.status };
    const swapTerminals = () => {
      h.herdr.terminals.delete("t1");
      h.herdr.terminals.set("t2", replacement);
    };
    let store = h.store;
    let executor = h.executor;
    context.after(() => store.close());
    const reopen = () => {
      store.close();
      store = new ControlStore(h.deps.stateDir, { now: () => h.clock.now, knownSecrets: () => h.deps.policy.knownSecrets() });
      executor = new HerdrExecutor({ ...h.deps, store });
    };
    if (swap.timing === "after pending") initial.status = "working";
    else swapTerminals();
    if (swap.timing === "before dispatch with polling") {
      await executor.pollActive();
      assert.equal(store.getWork(leaseId)?.herdrAddress, "t2");
      reopen();
    }
    const result = await executor.dispatchStep({ workId: leaseId, intentRedacted: "Implement the second change", contextMarkdown: "Second step context" });
    assert.deepEqual(result, { outcome: "pending", workId: leaseId, stepSeq: 2,
      address: swap.timing === "after pending" ? "t1" : "t2", reason: "pi_not_ready" });
    assert.equal(h.herdr.sent.length, 1);
    if (swap.timing === "after pending") swapTerminals();

    reopen();
    h.herdr.terminals.get("t2")!.status = "done";
    await executor.pollActive();
    assert.equal(store.getWorkStep(leaseId, 2)?.deliveryState, "pending");
    assert.equal(h.herdr.sent.length, 1);

    h.herdr.terminals.get("t2")!.status = "idle";
    await executor.pollActive();
    await executor.pollActive();
    assert.equal(store.getWorkStep(leaseId, 2)?.deliveryState, "sent");
    assert.deepEqual(h.herdr.sent.map(({ address }) => address), ["t1", "t2"]);
    assert.equal(h.herdr.runs().length, 1);

    if (swap.timing === "before dispatch with polling") {
      writeFileSync(store.getWorkStep(leaseId, 2)!.receiptPath,
        JSON.stringify({ version: 2, workId: leaseId, stepSeq: 2, status: "completed", summary: "Step 2 complete" }));
      assert.equal((await executor.inspectOne(leaseId)).state, "idle_warm");
      h.herdr.terminals.get("t2")!.status = "done";
      assert.deepEqual(await executor.dispatchStep({ workId: leaseId, intentRedacted: "Third change", contextMarkdown: "Third step context" }),
        { outcome: "sent", workId: leaseId, stepSeq: 3, address: "t2", launched: false });
      assert.deepEqual(h.herdr.sent.map(({ address }) => address), ["t1", "t2", "t2"]);
      assert.equal(h.herdr.runs().length, 1);
    }
  });
}

for (const mode of ["legacy start", "fresh step 1", "cold-wake step 3"] as const) {
  test(`${mode} waits for idle when a newly launched Pi reports done`, async context => {
    const h = await harness(context);
    if (mode === "cold-wake step 3") {
      await completeFirstStep(h);
      assert.equal((await dispatch(h, "Second change")).outcome, "sent");
      h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 2, status: "completed", summary: "Step 2 complete" });
      assert.equal((await h.executor.inspectOne(leaseId)).state, "idle_warm");
      h.clock.now += idleTtlMs;
      await h.executor.reapIdleLeases();
      assert.equal(h.store.getWork(leaseId)?.status, "hibernated");
    } else {
      h.createWork(leaseId);
    }
    const stepSeq = mode === "cold-wake step 3" ? 3 : 1;
    const sendsBefore = h.herdr.sent.length;
    const runsBefore = h.herdr.runs().length;
    h.herdr.state.runStatus = "done";
    const result = mode === "legacy start" ? await h.executor.start(leaseId) : await dispatch(h, "Next change");
    assert.equal(result.outcome, "pending");
    const restarted = new HerdrExecutor(h.deps);
    await restarted.pollActive();
    assert.equal(h.herdr.sent.length, sendsBefore);
    if (mode !== "legacy start") assert.equal(h.store.getWorkStep(leaseId, stepSeq)?.deliveryState, "pending");
    h.herdr.terminals.get(result.address)!.status = "idle";
    await restarted.pollActive();
    await restarted.pollActive();
    assert.equal(h.herdr.sent.length, sendsBefore + 1);
    assert.equal(h.herdr.sent.at(-1)?.address, result.address);
    assert.equal(h.herdr.runs().length, runsBefore + 1);
    if (mode !== "legacy start") assert.equal(h.store.getWorkStep(leaseId, stepSeq)?.deliveryState, "sent");
  });
}

function assertPiCommand(args: string[], sessionPath: string) {
  const separator = args.indexOf("--");
  assert.ok(separator >= 0);
  const [env, path, ...piArgs] = args.slice(separator + 1);
  assert.equal(env, "/usr/bin/env");
  assert.ok(path?.startsWith("PATH="));
  const dirs = path.slice("PATH=".length).split(":");
  assert.equal(dirs[0], dirname(process.execPath));
  assert.ok(dirs.every(isAbsolute));
  assert.deepEqual(piArgs, ["pi", "--session", sessionPath]);
}

test("step launch injects Node PATH and waits until the local Pi inventory reports idle", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  h.herdr.state.runStatus = null;
  h.clock.afterSleep = () => {
    assert.equal(h.herdr.sent.length, 0);
    h.herdr.terminals.get("t1")!.status = "idle";
  };
  assert.equal((await dispatch(h)).outcome, "sent");
  assert.deepEqual(h.clock.sleeps, [100]);
  const work = h.store.getWork(leaseId)!;
  assertPiCommand(h.herdr.runs()[0]!, work.sessionPath!);
  const step = h.store.getWorkStep(leaseId, 1)!;
  assert.equal(step.deliveryState, "sent");
  assert.equal(h.herdr.sent.length, 1);
  assert.ok(h.herdr.sent[0]!.text.includes(work.taskPath!));
  for (const file of [step.contextPath, work.taskPath!]) assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const path of [dirname(step.contextPath), dirname(step.receiptPath)]) assert.equal(statSync(path).mode & 0o777, 0o700);
  assertStepDelivery(h, 1, "Incremental context");
  const task = readFileSync(work.taskPath!, "utf8");
  for (const term of [step.contextPath, step.receiptPath, '"version": 3', '"stepSeq": 1', "rename"]) assert.ok(task.includes(term));
});

test("readiness also uses the single-terminal Pi status object", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  h.herdr.state.runStatus = null;
  h.herdr.state.getStatus = { app: "pi", state: "idle" };
  assert.equal((await dispatch(h)).outcome, "sent");
  assert.deepEqual(h.herdr.calls.filter(([command]) => command === "get" || command === "send").map(([command]) => command), ["get", "send"]);
  assert.equal(h.clock.sleeps.length, 0);
});

test("if the terminal finishes during readiness polling, diagnose immediately without sending", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  h.herdr.state.runStatus = "working";
  h.clock.afterSleep = () => {
    const terminal = h.herdr.terminals.get("t1")!;
    terminal.state = "finished";
    terminal.exit_code = 127;
  };
  assert.deepEqual(await dispatch(h), { outcome: "failed", workId: leaseId, reason: "herdr_dead" });
  assert.deepEqual(h.clock.sleeps, [100]);
  assert.deepEqual(h.herdr.sent, []);
  assert.equal(h.store.getWork(leaseId)?.status, "failed");
  const [friction] = h.store.listFrictions({ workId: leaseId, kind: "herdr_dead" });
  assert.equal(JSON.parse(friction!.detailsJson!).exitCode, 127);
});

for (const version of [1, 2]) {
  test(`v${version} readiness timeout leaves delivery pending and polling sends once when Pi is idle`, async context => {
    const h = await harness(context);
    h.createWork(leaseId);
    h.herdr.state.runStatus = null;
    h.herdr.state.getStatus = { app: "other", state: "idle" };
    const result = version === 1 ? await h.executor.start(leaseId) : await dispatch(h);
    assert.deepEqual(result, { outcome: "pending", workId: leaseId, address: "t1", reason: "pi_not_ready", ...(version === 2 ? { stepSeq: 1 } : {}) });
    assert.deepEqual(h.clock.sleeps, [100, 100, 100]);
    if (version === 2) assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryState, "pending");
    else assert.deepEqual(h.store.getRuntimeMeta(`launch:${leaseId}`), { sendState: "pending" });
    await h.executor.pollActive();
    assert.equal(h.herdr.sent.length, 0);
    h.herdr.state.getStatus = { app: "pi", state: "idle" };
    await h.executor.pollActive();
    await h.executor.pollActive();
    assert.equal(h.herdr.sent.length, 1);
    assert.equal(h.herdr.runs().length, 1);
    if (version === 2) assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryState, "sent");
  });
}

test("a queued step card close rechecks the idle lease and step under the work lock", async context => {
  const h = await harness(context);
  await completeFirstStep(h);
  const expected = { stepSeq: 1, stillCurrent: () => true };
  const dispatching = dispatch(h, "Continue before the old close acquires the lock");
  const closing = h.executor.stop(leaseId, "done", expected);
  assert.equal((await dispatching).outcome, "sent");
  assert.equal((await closing).outcome, "stale_step");
  assert.equal((await h.executor.stop(leaseId, "handed_off", { ...expected, stepSeq: 2 })).outcome, "stale_step");
  assert.equal(h.store.getWork(leaseId)?.status, "running");
  h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 2, status: "completed", summary: "Second result" });
  assert.equal((await h.executor.inspectOne(leaseId)).state, "idle_warm");
  assert.equal((await h.executor.stop(leaseId, "done", expected)).outcome, "stale_step");
  assert.equal((await h.executor.stop(leaseId, "done", { stepSeq: 2, stillCurrent: () => false })).outcome, "stale_step");
  assert.equal(h.herdr.terminals.size, 1);
  assert.equal((await h.executor.stop(leaseId, "handed_off", { ...expected, stepSeq: 2 })).outcome, "committed_terminal");
});

test("two immutable step receipts survive a 20-minute idle reap and cold wake of the same session", async context => {
  const h = await harness(context);
  const warm = await completeFirstStep(h);
  const frozenStep = h.store.getWorkStep(leaseId, 1)!;
  assert.equal(warm.idleSinceAt, new Date(h.clock.now).toISOString());
  assert.equal(h.herdr.terminals.get(warm.herdrAddress!)?.state, "live");
  h.clock.now += idleTtlMs - 1;
  await h.executor.reapIdleLeases();
  assert.equal(h.store.getWork(leaseId)?.status, "idle_warm");
  h.clock.now++;
  await h.executor.reapIdleLeases();
  const sleeping = h.store.getWork(leaseId)!;
  assert.equal(sleeping.status, "hibernated");
  assert.equal(sleeping.hibernatedAt, new Date(h.clock.now).toISOString());
  assert.equal(sleeping.herdrAddress, null);
  assert.equal(sleeping.piSessionId, sessionId);
  assert.equal(sleeping.sessionPath, warm.sessionPath);
  assert.equal(sleeping.worktreePath, warm.worktreePath);
  assert.deepEqual(h.herdr.calls.filter(([command]) => command === "kill" || command === "rm"), [["kill", "t1"], ["rm", "t1"]]);
  assert.equal(h.herdr.terminals.size, 0);
  const calls = h.herdr.calls.length;
  assert.deepEqual(await h.executor.pollActive(), []);
  assert.deepEqual(await h.executor.inspectOne(leaseId), { state: "hibernated", work: sleeping });
  assert.equal(h.herdr.calls.length, calls);

  h.herdr.state.runStatus = "working";
  h.clock.afterSleep = () => {
    assert.equal(h.herdr.sent.length, 1, "cold wake cannot send until Pi is ready");
    h.herdr.terminals.get("t2")!.status = "idle";
  };
  assert.deepEqual(await dispatch(h, "Implement the second change"), { outcome: "sent", workId: leaseId, stepSeq: 2, address: "t2", launched: true });
  assertPiCommand(h.herdr.runs()[1]!, warm.sessionPath!);
  assert.equal(h.store.getWork(leaseId)?.hibernatedAt, null);
  assert.equal(h.store.getWork(leaseId)?.idleSinceAt, null);
  writeFileSync(frozenStep.receiptPath, JSON.stringify({ version: 2, workId: leaseId, stepSeq: 1, status: "failed", summary: "Must not replay" }));
  h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 1, status: "completed", summary: "Wrong file index" });
  assert.equal((await h.executor.inspectOne(leaseId)).state, "running");
  assert.equal(h.store.getWork(leaseId)?.consumedStepSeq, 1);
  h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 2, status: "completed", summary: `Second change ${secret}`, artifacts: [`artifact ${secret}`] });
  assert.equal((await h.executor.inspectOne(leaseId)).state, "idle_warm");
  assert.equal((await h.executor.inspectOne(leaseId)).state, "idle_warm");
  assert.deepEqual(h.store.listWorkSteps(leaseId).map(({ stepSeq, outcomeStatus, deliveryState }) => [stepSeq, outcomeStatus, deliveryState]),
    [[1, "completed", "settled"], [2, "completed", "settled"]]);
  assert.equal(h.store.getWork(leaseId)?.consumedStepSeq, 2);
  assert.equal(h.store.getWork(leaseId)?.piSessionId, sessionId);
  assert.deepEqual(h.store.getWorkStep(leaseId, 1), frozenStep);
  assert.deepEqual(h.store.listHandoffEventsAfter(channel).map(({ kind, stepSeq }) => [kind, stepSeq]), [["step_completed", 1], ["step_completed", 2]]);
  assert.deepEqual(h.updates[1], { workId: leaseId, status: "hibernated", stepSeq: 1, reason: null, summary: warm.summary, silent: true });
  assert.deepEqual(h.updates[2], { workId: leaseId, status: "idle_warm", stepSeq: 2, reason: null,
    summary: "Second change [REDACTED]", artifacts: ["artifact [REDACTED]"] });
});

for (const invalid of ["missing", "symlink", "wrong-id", "wrong-cwd"] as const) {
  test(`a ${invalid} session fails closed before creating a step or waking`, async context => {
    const h = await harness(context);
    const sleeping = await hibernate(h);
    const task = readFileSync(sleeping.taskPath!, "utf8");
    if (invalid === "missing") rmSync(sleeping.sessionPath!);
    else if (invalid === "wrong-id") writeSession(h, "different-id");
    else if (invalid === "wrong-cwd") writeSession(h, sessionId, h.repoRoot);
    else {
      const target = join(h.root, "fixture-transcript.jsonl");
      writeFileSync(target, readFileSync(sleeping.sessionPath!, "utf8"));
      rmSync(sleeping.sessionPath!);
      symlinkSync(target, sleeping.sessionPath!);
    }
    const reason = invalid === "wrong-id" ? "pi_session_id_mismatch" : "pi_session_header_invalid";
    assert.deepEqual(await dispatch(h), { outcome: "failed", workId: leaseId, reason });
    assert.equal(h.herdr.runs().length, 1);
    assert.equal(h.herdr.sent.length, 1);
    assert.deepEqual(h.store.getWork(leaseId), sleeping);
    assert.equal(h.store.listWorkSteps(leaseId).length, 1);
    assert.equal(readFileSync(sleeping.taskPath!, "utf8"), task);
    assert.equal(h.store.listFrictions({ workId: leaseId, kind: "watchdog_alert" }).length, 1);
  });
}

for (const status of ["idle_warm", "hibernated"] as const) {
  for (const handle of ["absent", "recycled", "finished"] as const) {
    test(`${status} cold wake repairs an ${handle} address after polling`, async context => {
      const h = await harness(context);
      const previous = status === "hibernated" ? await hibernate(h) : await completeFirstStep(h);
      h.store.updateWork(leaseId, { herdrAddress: "t1" });
      h.herdr.terminals.clear();
      if (handle === "recycled") h.herdr.terminals.set("t1", { address: "t1", state: "live", name: "other", cwd: join(h.root, "deleted"), status: "idle" });
      if (handle === "finished") h.herdr.terminals.set("t1", { address: "t1", state: "finished", name: herdrTerminalName(leaseId), cwd: previous.worktreePath!, status: "done" });
      const before = h.herdr.calls.length;
      await h.executor.pollActive();
      assert.equal(h.store.getWork(leaseId)?.status, status);
      assert.deepEqual(await dispatch(h), { outcome: "sent", workId: leaseId, stepSeq: 2, address: "t2", launched: true });
      assertPiCommand(h.herdr.runs()[1]!, previous.sessionPath!);
      assert.equal(h.store.getWork(leaseId)?.herdrAddress, "t2");
      assert.equal(h.store.getWork(leaseId)?.piSessionId, sessionId);
      assert.deepEqual(h.herdr.calls.slice(before).filter(([cmd]) => cmd === "kill" || cmd === "rm"), handle === "finished" ? [["rm", "t1"]] : []);
      assert.equal(h.herdr.terminals.has("t1"), handle === "recycled");
    });
  }
}

for (const conflict of ["occupant", "wrong-session", "unknown-launch", "wrong-cwd", "same-workspace", "duplicate-name"]) {
  test("cold wake preserves the lease on " + conflict, async context => {
    const h = await harness(context);
    const work = await completeFirstStep(h);
    const old = h.herdr.terminals.get("t1")!;
    h.herdr.terminals.clear();
    if (conflict === "wrong-session") writeSession(h, "foreign");
    if (conflict === "unknown-launch") {
      h.store.recordEffect({ workId: leaseId, kind: "herdr_work_start", effectId: "unknown" });
      h.store.markEffectUnknown("unknown");
    }
    if (conflict === "occupant") h.herdr.terminals.set("tx", { ...old, address: "tx", name: "other" });
    if (conflict === "same-workspace") h.herdr.terminals.set("t1", { ...old, name: "other" });
    if (conflict === "wrong-cwd") h.herdr.terminals.set("t1", { ...old, cwd: h.root });
    if (conflict === "duplicate-name") {
      h.herdr.terminals.set("t1", old);
      h.herdr.terminals.set("tx", { ...old, address: "tx" });
    }
    const result = await dispatch(h);
    assert.ok(result.outcome === "unknown" || result.outcome === "failed");
    assert.deepEqual(h.store.getWork(leaseId), work);
    assert.equal(h.herdr.runs().length, 1);
    assert.equal(h.herdr.sent.length, 1);
    assert.ok(!h.herdr.calls.some(([cmd]) => cmd === "kill" || cmd === "rm"));
  });
}

for (const recycled of ["absent", "finished", "recycled"] as const) {
  test(`gate decision cold-wakes a ${recycled} terminal into the next step`, async context => {
    const h = await harness(context);
    h.createWork(leaseId);
    assert.equal((await dispatch(h)).outcome, "sent");
    writeSession(h);
    h.receipt(leaseId, { version: 2, workId: leaseId, stepSeq: 1, status: "blocked", summary: "Waiting for a decision",
      gate: { kind: "approval", title: "Continue?", payload: `Fixture ${secret}` } });
    const settled = await h.executor.inspectOne(leaseId);
    assert.equal(settled.state, "blocked");
    if (settled.state !== "blocked") return;
    assert.equal(settled.gate.redactedPayload, "Fixture [REDACTED]");
    assert.equal(settled.work.piSessionId, sessionId);
    assert.deepEqual(await dispatch(h), { outcome: "busy", workId: leaseId });
    const address = settled.work.herdrAddress!;
    if (recycled === "absent") h.herdr.terminals.delete(address);
    else if (recycled === "recycled") Object.assign(h.herdr.terminals.get(address)!, { name: "other", cwd: h.root });
    else h.herdr.terminals.get(address)!.state = "finished";
    h.store.resolveGate({ gateId: settled.gate.gateId, decision: "approved", decidedBy: guild, resumeText: `Proceed with the change ${secret}` });
    if (recycled === "absent") {
      rmSync(settled.work.sessionPath!);
      assert.equal((await h.executor.resumeAfterGate(leaseId)).outcome, "failed");
      assert.equal(h.herdr.runs().length, 1);
      assert.equal(h.store.getWork(leaseId)?.status, "blocked");
      assert.ok(h.store.getPendingResume(leaseId));
      writeSession(h);
    }
    // Exercise both public resume entry points.
    const resumed = recycled === "absent" ? await h.executor.resumeAfterGate(leaseId) : await h.executor.resume(leaseId);
    assert.deepEqual(resumed, { outcome: "sent", workId: leaseId, stepSeq: 2, address: "t2", launched: true });
    assert.equal(h.herdr.terminals.has(address), recycled === "recycled");
    assertPiCommand(h.herdr.runs()[1]!, settled.work.sessionPath!);
    assert.equal(h.store.getWork(leaseId)?.piSessionId, sessionId);
    assert.equal(h.store.getPendingResume(leaseId), null);
    assertStepDelivery(h, 2, "Proceed with the change [REDACTED]");
    assert.deepEqual(h.store.listHandoffEventsAfter(channel).map(event => event.kind), ["gate_opened", "gate_decided"]);
    assert.equal((await h.executor.resumeAfterGate(leaseId)).outcome, "not_found");
    assert.equal(h.herdr.sent.length, 2);
  });
}

for (const first of ["reap", "dispatch"] as const) {
  test(`${first} holding the lock first delivers Step 2 exactly once without losing it`, async context => {
    const h = await harness(context);
    await completeFirstStep(h);
    h.clock.now += idleTtlMs;
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const pauseOn = first === "reap" ? "kill" : "send";
    h.herdr.state.beforeCommand = async ([command]) => {
      if (command !== pauseOn) return;
      entered.resolve();
      await proceed.promise;
    };
    const followup = "Deliver the follow-up exactly once";
    const reaping = first === "reap" ? h.executor.reapIdleLeases() : undefined;
    const dispatching = first === "dispatch" ? dispatch(h, followup) : undefined;
    await entered.promise;
    const second = first === "reap" ? dispatch(h, followup) : h.executor.reapIdleLeases();
    proceed.resolve();
    const [result] = await Promise.all([dispatching ?? second, reaping ?? second]);
    assert.ok(result && result.outcome === "sent");
    assert.equal(result.address, first === "reap" ? "t2" : "t1");
    assert.equal(h.herdr.sent.length, 2);
    assert.equal(h.herdr.sent.filter(({ text }) => text.startsWith(followup)).length, 1);
    assert.equal(h.herdr.calls.filter(([command]) => command === "kill").length, first === "reap" ? 1 : 0);
    assert.equal(h.herdr.terminals.size, 1);
    assert.equal(h.store.getWorkStep(leaseId, 2)?.deliveryState, "sent");
    assert.equal(h.store.getWork(leaseId)?.status, "running");
  });
}

for (const condition of ["clean", "dirty_or_ahead", "unavailable", "occupied", "unremoved"] as const) {
  test(`archival with ${condition} worktree is fail-closed at the 7-day boundary`, async context => {
    const h = await harness(context);
    const sleeping = await hibernate(h);
    const history = h.store.listWorkSteps(leaseId);
    if (condition === "occupied") {
      h.herdr.terminals.set("t99", { address: "t99", state: "live", name: "other-terminal", cwd: sleeping.worktreePath!, status: "idle" });
    } else if (condition === "unremoved") h.wt.result = { status: "blocked", reason: "dirty_worktree" };
    else h.wt.cleanliness = condition;
    h.clock.now += archiveTtlMs - 1;
    await h.executor.archiveStaleHibernatedLeases();
    assert.deepEqual(h.wt.inspected, [sleeping.worktreePath], "only v2 settlement inspects the worktree before the archive TTL");
    assert.deepEqual(h.wt.cleaned, []);
    assert.deepEqual(h.store.getWork(leaseId), sleeping);
    h.clock.now++;
    await h.executor.archiveStaleHibernatedLeases();
    h.wt.cleanliness = "clean";
    h.wt.result = { status: "removed" };
    h.herdr.terminals.delete("t99");
    await h.executor.archiveStaleHibernatedLeases();
    const archived = h.store.getWork(leaseId)!;
    assert.equal(archived.piSessionId, sessionId);
    assert.equal(archived.sessionPath, sleeping.sessionPath);
    assert.deepEqual(h.store.listWorkSteps(leaseId), history);
    const closes = h.store.listHandoffEventsAfter(channel).filter(({ kind }) => kind === "lease_closed");
    if (condition === "clean") {
      assert.equal(archived.status, "done");
      assert.equal(h.store.getRuntimeMeta(`receipt_fp:${leaseId}`), undefined);
      assert.deepEqual(h.updates.filter(update => update.status === "done"), [{ workId: leaseId, status: "done", stepSeq: sleeping.currentStepSeq,
        reason: "archived_idle_lease", summary: sleeping.summary, silent: true }]);
      assert.equal(archived.worktreePath, null);
      assert.equal(existsSync(sleeping.worktreePath!), false);
      assert.deepEqual(h.wt.cleaned, [sleeping.worktreePath]);
      assert.equal(closes.length, 1);
    } else {
      assert.deepEqual(archived, sleeping);
      assert.equal(existsSync(sleeping.worktreePath!), true);
      assert.equal(h.wt.cleaned.length, condition === "unremoved" ? 1 : 0);
      assert.equal(closes.length, 0);
    }
  });
}

test("an incomplete inventory prevents a cold wake without allocating another step", async context => {
  const h = await harness(context);
  const sleeping = await hibernate(h);
  h.herdr.state.inventoryJson = JSON.stringify({ terminals: [], hidden_finished: 1 });
  assert.deepEqual(await dispatch(h), { outcome: "unknown", reason: "inventory_unavailable" });
  assert.deepEqual(h.store.getWork(leaseId), sleeping);
  assert.equal(h.herdr.runs().length, 1);
});

test("reaping preserves a lease when the observed session ID differs from the locked ID", async context => {
  const h = await harness(context);
  const warm = await completeFirstStep(h);
  writeSession(h, "unexpected-session-id");
  h.clock.now += idleTtlMs;
  await h.executor.reapIdleLeases();
  await h.executor.reapIdleLeases();
  assert.deepEqual(h.store.getWork(leaseId), warm);
  assert.equal(h.herdr.terminals.get(warm.herdrAddress!)?.state, "live");
  assert.equal(h.store.listFrictions({ workId: leaseId, kind: "watchdog_alert" }).length, 1);
});

test("a surviving dangling symlink under a live terminal prevents dual launch on cold wake", async context => {
  const h = await harness(context);
  const work = await hibernate(h);
  const sub = join(work.worktreePath!, "gone");
  const link = join(h.root, "surviving-link");
  mkdirSync(sub);
  symlinkSync(sub, link);
  rmSync(sub, { recursive: true });
  for (const cwd of [link, join(link, "child")]) {
    h.herdr.terminals.set("tx", { address: "tx", state: "live", name: "other", cwd, status: "working" });
    assert.deepEqual(await dispatch(h), { outcome: "failed", workId: leaseId, reason: "cold_wake_terminal_conflict" });
    assert.equal(h.herdr.runs().length, 1);
    assert.deepEqual(h.store.getWork(leaseId), work);
    assert.equal(h.herdr.terminals.get("tx")?.state, "live");
  }
});

for (const fault of ["session mismatch", "foreign occupant", "unknown launch"] as const) {
  test("cold wake retains finished terminal evidence on " + fault, async context => {
    const h = await harness(context);
    const work = await completeFirstStep(h);
    const terminal = h.herdr.terminals.get(work.herdrAddress!)!;
    terminal.state = "finished";
    terminal.exit_code = 1;
    if (fault === "session mismatch") writeSession(h, "different-session");
    if (fault === "foreign occupant") h.herdr.terminals.set("tx", { ...terminal, name: "foreign", address: "tx", state: "live" });
    if (fault === "unknown launch") {
      h.store.recordEffect({ workId: leaseId, effectId: "pending-launch", kind: "herdr_work_start" });
      h.store.markEffectUnknown("pending-launch");
    }
    const before = h.herdr.calls.length;
    const result = await dispatch(h);
    if (fault === "unknown launch") assert.deepEqual(result, { outcome: "unknown", reason: "inventory_unavailable" });
    else assert.deepEqual(result, { outcome: "failed", workId: leaseId,
      reason: fault === "session mismatch" ? "pi_session_id_mismatch" : "cold_wake_terminal_conflict" });
    assert.deepEqual(h.herdr.calls.slice(before).filter(([cmd]) => cmd !== "ls" && cmd !== "get"), []);
    assert.equal(h.herdr.terminals.get(terminal.address)?.exit_code, 1);
    assert.deepEqual(h.store.getWork(leaseId), work);
  });
}

test("a newly allocated live terminal after rm blocks a finished cold wake", async context => {
  const h = await harness(context);
  const work = await completeFirstStep(h);
  h.herdr.terminals.get("t1")!.state = "finished";
  h.herdr.state.beforeCommand = async ([cmd]) => {
    if (cmd === "rm") h.herdr.terminals.set("tx", { address: "tx", state: "live", name: "unrelated", cwd: work.worktreePath!, status: "idle" });
  };
  assert.deepEqual(await dispatch(h), { outcome: "failed", workId: leaseId, reason: "cold_wake_terminal_conflict" });
  assert.equal(h.herdr.runs().length, 1);
  assert.equal(h.store.getWork(leaseId)?.currentStepSeq, 1);
  assert.equal(h.herdr.terminals.get("tx")?.state, "live");
});

test("a terminal absent before reaping hibernates on a verified session and can wake again", async context => {
  const h = await harness(context);
  const warm = await completeFirstStep(h);
  h.herdr.terminals.delete(warm.herdrAddress!);
  h.clock.now += idleTtlMs;
  await h.executor.reapIdleLeases();
  assert.equal((await h.executor.inspectOne(leaseId)).state, "hibernated");
  assert.equal(h.store.getWork(leaseId)?.herdrAddress, null);
  assert.equal(h.store.listFrictions({ workId: leaseId, kind: "herdr_dead" }).length, 0);
  assert.equal((await dispatch(h)).outcome, "sent");
  assertPiCommand(h.herdr.runs()[1]!, warm.sessionPath!);
});

test("an absent idle terminal with a corrupt session cannot hibernate or launch", async context => {
  const h = await harness(context);
  const warm = await completeFirstStep(h);
  h.herdr.terminals.clear();
  writeFileSync(warm.sessionPath!, "invalid");
  h.clock.now += idleTtlMs;
  await h.executor.reapIdleLeases();
  assert.deepEqual(await dispatch(h), { outcome: "failed", workId: leaseId, reason: "pi_session_header_invalid" });
  assert.deepEqual(h.store.getWork(leaseId), warm);
  assert.equal(h.herdr.runs().length, 1);
  assert.equal(h.store.listFrictions({ workId: leaseId, kind: "watchdog_alert" }).length, 1);
});

test("a reap interrupted after removing the terminal finishes hibernation on retry", async context => {
  const h = await harness(context);
  const warm = await completeFirstStep(h);
  h.clock.now += idleTtlMs;
  h.herdr.state.beforeCommand = async ([command]) => {
    if (command !== "rm") return;
    h.herdr.terminals.delete(warm.herdrAddress!);
    throw new Error("Fixture lost the removal acknowledgment");
  };
  await h.executor.reapIdleLeases();
  assert.equal(h.store.getWork(leaseId)?.status, "idle_warm");
  await h.executor.reapIdleLeases();
  assert.equal(h.store.getWork(leaseId)?.status, "hibernated");
  assert.equal(h.herdr.calls.filter(([command]) => command === "kill" || command === "rm").length, 2);
});

test("a symlink to a steps directory cannot redirect context writes", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  const legacy = await h.executor.start(leaseId);
  assert.equal(legacy.outcome, "started");
  const workDir = dirname(h.store.getWork(leaseId)!.taskPath!);
  symlinkSync(h.root, join(workDir, "steps"));
  assert.deepEqual(await dispatch(h), { outcome: "failed", workId: leaseId, reason: "step_preparation_failed" });
  assert.equal(h.store.getWork(leaseId)?.currentStepSeq, 0);
  assert.equal(h.herdr.sent.length, 1);
  assert.equal(existsSync(join(h.root, "step-1-context.md")), false);
});

test("a failed v2 receipt freezes failure details and emits one step_failed event", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  assert.equal((await dispatch(h)).outcome, "sent");
  writeSession(h);
  const invalidSequence = { version: 2, workId: leaseId, stepSeq: 2, status: "failed", summary: "Wrong sequence" };
  assert.deepEqual(parseStepReceipt(JSON.stringify(invalidSequence), leaseId, 1), { ok: false, error: "receipt_step_seq_mismatch" });
  h.receipt(leaseId, { ...invalidSequence, stepSeq: 1, summary: `Failed with ${secret}`, artifacts: ["build.log"] });
  assert.equal((await h.executor.inspectOne(leaseId)).state, "failed");
  assert.equal((await h.executor.inspectOne(leaseId)).state, "terminal");
  assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryState, "failed");
  assert.equal(h.store.getWork(leaseId)?.consumedStepSeq, 1);
  assert.equal(h.store.getWork(leaseId)?.piSessionId, sessionId);
  assert.deepEqual(h.updates, [{ workId: leaseId, status: "failed", stepSeq: 1, reason: "worker_failed",
    summary: "Failed with [REDACTED]", artifacts: ["build.log"] }]);
  assert.deepEqual(h.store.listHandoffEventsAfter(channel).map(event => event.kind), ["step_failed"]);
});

test("interrupted idle reap followed by pollActive preserves idle_warm and finishes hibernation", async context => {
  const h = await harness(context);
  await completeFirstStep(h);
  h.clock.now += idleTtlMs;
  let failRm = true;
  h.herdr.state.beforeCommand = async ([command]) => {
    if (command === "rm" && failRm) throw new Error("temporary rm failure");
  };
  await h.executor.reapIdleLeases();
  assert.equal(h.store.getWork(leaseId)?.status, "idle_warm");
  await h.executor.pollActive();
  assert.equal(h.store.getWork(leaseId)?.status, "idle_warm");
  failRm = false;
  await h.executor.reapIdleLeases();
  assert.equal(h.store.getWork(leaseId)?.status, "hibernated");
  assert.equal(h.store.getWork(leaseId)?.herdrAddress, null);
});

test("pre-runPi crash with unavailable repo preserves running pending step without markDead", async context => {
  const h = await harness(context);
  const workDir = join(h.root, "state", "works", leaseId);
  const worktreePath = join(h.root, "trusted", "wt-prelaunch");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(worktreePath, { recursive: true });
  h.store.createWork({ workId: leaseId, repo: "missing/repo", channelId: channel, objective: "Recover pre-launch" });
  h.store.updateWork(leaseId, {
    worktreePath,
    taskPath: join(workDir, "task.md"),
    sessionPath: join(workDir, "session.jsonl"),
    receiptPath: join(workDir, "step-1.json"),
  });
  h.store.createWorkStep({
    workId: leaseId,
    stepSeq: 1,
    intent: "step one",
    contextPath: join(workDir, "step-1-context.md"),
    receiptPath: join(workDir, "step-1.json"),
  });
  const minimalExecutor = new HerdrExecutor({
    store: h.store,
    stateDir: join(h.root, "state"),
    policy: { knownSecrets: () => [], current: () => ({}) } as never,
    hcExec: async () => JSON.stringify({ terminals: [], hidden_finished: 0 }),
  });
  const inspected = await minimalExecutor.inspectOne(leaseId);
  assert.equal(inspected.state, "unknown");
  const after = h.store.getWork(leaseId)!;
  assert.equal(after.status, "running");
  assert.equal(after.consumedStepSeq, 0);
  assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryState, "pending");
  assert.equal(h.store.listEffects(leaseId).length, 0);
});

test("pre-runPi crash with valid repo recovers by launching Pi and delivering step 1", async context => {
  const h = await harness(context);
  const workDir = join(h.root, "state", "works", leaseId);
  const worktreePath = h.wt.path(h.repoRoot, "dev", leaseId);
  mkdirSync(workDir, { recursive: true });
  mkdirSync(worktreePath, { recursive: true });
  const taskPath = join(workDir, "task.md");
  const contextPath = join(workDir, "step-1-context.md");
  const receiptPath = join(workDir, "step-1.json");
  const sessionPath = join(workDir, "session.jsonl");
  writeFileSync(taskPath, "step task");
  writeFileSync(contextPath, "step context");
  h.createWork(leaseId);
  h.store.updateWork(leaseId, { worktreePath, taskPath, sessionPath, receiptPath });
  h.store.createWorkStep({ workId: leaseId, stepSeq: 1, intent: "step one", contextPath, receiptPath });
  h.herdr.state.runStatus = "done";
  const inspected = await h.executor.inspectOne(leaseId);
  assert.equal(inspected.state, "running");
  assert.equal(h.herdr.sent.length, 0);
  assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryState, "pending");
  const restarted = new HerdrExecutor(h.deps);
  await restarted.pollActive();
  assert.equal(h.herdr.sent.length, 0);
  h.herdr.terminals.get("t1")!.status = "idle";
  await restarted.pollActive();
  await restarted.pollActive();
  assert.equal(h.herdr.runs().length, 1);
  assert.equal(h.herdr.sent.length, 1);
  assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryState, "sent");
});

for (const invalidPath of ["outside current trusted roots", "repo root", "symlink", "missing directory"]) {
  test(`pre-runPi recovery preserves the pending step (${invalidPath})`, async context => {
    const h = await harness(context);
    const workDir = join(h.root, "state", "works", leaseId);
    const worktreeDir = join(h.root, "trusted", "wt-prelaunch");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(worktreeDir);
    const taskPath = join(workDir, "task.md");
    const contextPath = join(workDir, "step-1-context.md");
    const receiptPath = join(workDir, "step-1.json");
    const sessionPath = join(workDir, "session.jsonl");
    writeFileSync(taskPath, "step task");
    writeFileSync(contextPath, "step context");
    const formerlyTrustedPath = join(h.root, "previously-trusted", "worktree");
    mkdirSync(formerlyTrustedPath, { recursive: true });
    const symlinkPath = join(h.root, "trusted", "worktree-link");
    symlinkSync(worktreeDir, symlinkPath, "dir");
    const worktreePath = {
      "outside current trusted roots": formerlyTrustedPath,
      "repo root": h.repoRoot,
      "symlink": symlinkPath,
      "missing directory": join(h.root, "trusted", "missing"),
    }[invalidPath]!;
    h.createWork(leaseId);
    h.store.updateWork(leaseId, { worktreePath, taskPath, sessionPath, receiptPath });
    h.store.createWorkStep({ workId: leaseId, stepSeq: 1, intent: "step one", contextPath, receiptPath });

    assert.deepEqual(await h.executor.inspectOne(leaseId), { state: "unknown", workId: leaseId });
    assert.equal(h.herdr.runs().length, 0);
    assert.equal(h.herdr.sent.length, 0);
    assert.deepEqual(h.store.listEffects(leaseId), []);
    assert.equal(h.store.getWork(leaseId)?.status, "running");
    assert.equal(h.store.getWork(leaseId)?.worktreePath, worktreePath);
    assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryState, "pending");
    assert.equal(readFileSync(taskPath, "utf8"), "step task");
    assert.equal(readFileSync(contextPath, "utf8"), "step context");
    const [friction] = h.store.listFrictions({ workId: leaseId, kind: "watchdog_alert" });
    assert.deepEqual(JSON.parse(friction!.detailsJson!), { reason: "invalid_worktree_path" });
  });
}

for (const agent of [undefined, "pi"]) {
  test(`hc get object status missing app keeps dispatchStep pending with top-level agent ${agent}`, async context => {
    const h = await harness(context);
    h.createWork(leaseId);
    h.herdr.state.runStatus = null;
    h.herdr.state.getStatus = { state: "idle" };
    h.herdr.state.getAgent = agent;

    const result = await h.executor.dispatchStep({ workId: leaseId, intentRedacted: "one", contextMarkdown: "one" });
    assert.ok(h.herdr.calls.some(call => call[0] === "get"));
    assert.equal(result.outcome, "pending");
    assert.equal(h.herdr.sent.length, 0);
    assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryState, "pending");
  });
}

test("stop recovers atomically if a prior lease_closed handoff journal write failed", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  const started = await h.executor.start(leaseId);
  assert.equal(started.outcome, "started");

  h.store.db.exec("CREATE TRIGGER fail_close BEFORE INSERT ON handoff_events BEGIN SELECT RAISE(ABORT, 'close_write_failed'); END");
  await assert.rejects(h.executor.stop(leaseId, "done"), /close_write_failed/);
  h.store.db.exec("DROP TRIGGER fail_close");

  assert.notEqual(h.store.getWork(leaseId)?.status, "done", "work must remain non-terminal when lease_closed fails");
  const retry = await h.executor.stop(leaseId, "done");
  assert.equal(retry.outcome, "committed_terminal");
  if (retry.outcome !== "committed_terminal") throw new Error("expected committed_terminal");
  assert.equal(retry.work.status, "done");
  assert.equal(h.store.listHandoffEventsAfter(channel).filter(e => e.kind === "lease_closed").length, 1);
});

test("complete_clean blocks an unsettled step and journals the attempted close", async context => {
  const h = await harness(context);
  h.createWork(leaseId);
  assert.equal((await dispatch(h)).outcome, "sent");
  const result = await h.executor.stop(leaseId, "complete_clean", undefined, { actorId: guild, triggerSource: "tool" });
  assert.equal(result.outcome, "confirmation_required");
  assert.equal(h.store.getWork(leaseId)?.status, "running");
  assert.equal(h.herdr.terminals.size, 1);
  const audit = h.store.db.prepare("SELECT * FROM lease_audit_log").get()!;
  assert.deepEqual([audit.action, audit.trigger_source, audit.actor_id, audit.disposition], ["blocked", "tool", guild, "complete_clean"]);
});

test("interrupted stop is protected from pollActive while it cannot commit and converges on retry", async context => {
  for (const mode of ["stepped", "legacy"] as const) {
    const h = await harness(context);
    const expected = mode === "stepped" ? "idle_warm" : "running";
    if (mode === "stepped") {
      await completeFirstStep(h);
      assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryReadiness, "ready_to_close");
    } else {
      h.createWork(leaseId);
      assert.equal((await h.executor.start(leaseId)).outcome, "started");
    }

    h.store.db.exec("CREATE TRIGGER fail_close BEFORE INSERT ON handoff_events WHEN NEW.kind = 'lease_closed' BEGIN SELECT RAISE(ABORT, 'close_write_failed'); END");
    await assert.rejects(h.executor.stop(leaseId, "done"), /close_write_failed/);
    assert.equal(h.store.getWork(leaseId)?.status, expected);
    assert.equal(h.herdr.terminals.size, 0);
    assert.ok(h.store.getRuntimeMeta(`lease_close:${leaseId}`), "lease_close marker must persist after failed commit");

    // A restarted executor only sees the persisted close marker, never in-memory state.
    const restarted = new HerdrExecutor({ ...h.deps });
    // Watchdog pollActive retries the committed close and can neither fail the lease nor clear its marker uncommitted.
    const polledBeforeDrop = await restarted.pollActive();
    assert.deepEqual(polledBeforeDrop, [{ state: "unknown", workId: leaseId }]);
    assert.equal(h.store.getWork(leaseId)?.status, expected);
    assert.ok(h.store.getRuntimeMeta(`lease_close:${leaseId}`), "a failed retry keeps the committed close marker");
    assert.equal(h.store.listHandoffEventsAfter(channel).filter(e => e.kind === "lease_closed").length, 0);

    h.store.db.exec("DROP TRIGGER fail_close");
    const polledAfterDrop = await restarted.pollActive();
    assert.equal(polledAfterDrop.length, 1);
    assert.equal(polledAfterDrop[0]?.state, "terminal", "the watchdog finishes the interrupted close without another manual close");
    const converged = h.store.getWork(leaseId)!;
    assert.equal(converged.status, "done");
    assert.equal(converged.worktreePath, null);
    assert.equal(h.store.listHandoffEventsAfter(channel).filter(e => e.kind === "lease_closed").length, 1);
    assert.equal(h.store.getRuntimeMeta(`lease_close:${leaseId}`), undefined, "lease_close marker must be cleared on commit");

    assert.deepEqual(await restarted.stop(leaseId, "done"), { outcome: "already_terminal", status: "done" });
    assert.deepEqual(await restarted.stop(leaseId, "handed_off"), { outcome: "disposition_conflict", status: "done" });
    assert.equal(h.herdr.terminals.size, 0);
    assert.equal(h.store.listHandoffEventsAfter(channel).filter(e => e.kind === "lease_closed").length, 1);
    assert.equal(h.store.listFrictions({ workId: leaseId, kind: "herdr_dead" }).length, 0);
  }
});

test("a conflicting handoff after an interrupted done close finishes the original close intent", async context => {
  const h = await harness(context);
  const worktreePath = (await completeFirstStep(h)).worktreePath!;
  assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryReadiness, "ready_to_close");

  h.store.db.exec("CREATE TRIGGER fail_close BEFORE INSERT ON handoff_events WHEN NEW.kind = 'lease_closed' BEGIN SELECT RAISE(ABORT, 'close_write_failed'); END");
  await assert.rejects(h.executor.stop(leaseId, "done"), /close_write_failed/);
  h.store.db.exec("DROP TRIGGER fail_close");
  assert.equal(existsSync(worktreePath), false, "the interrupted close already removed the worktree");
  assert.deepEqual(h.store.getRuntimeMeta(`lease_close:${leaseId}`), { disposition: "done", worktreeRemoved: true });

  // The restarted executor sees a committed done close; a handed_off request may never overwrite it with a false receipt.
  const restarted = new HerdrExecutor({ ...h.deps });
  assert.deepEqual(await restarted.stop(leaseId, "handed_off"), { outcome: "disposition_conflict", status: "done" });
  const work = h.store.getWork(leaseId)!;
  assert.equal(work.status, "done");
  assert.equal(work.worktreePath, null);
  assert.equal(work.errorReason, null);
  const closeEvents = h.store.listHandoffEventsAfter(channel).filter(e => e.kind === "lease_closed");
  assert.equal(closeEvents.length, 1, "the original close writes exactly one receipt");
  assert.deepEqual(JSON.parse(closeEvents[0]!.payloadRedacted), { status: "done", herdr: "absent", worktreeStatus: "removed" });
  assert.equal(h.store.getRuntimeMeta(`lease_close:${leaseId}`), undefined);
  assert.deepEqual(h.store.listFrictions({ workId: leaseId, kind: "forced_handoff" }), [], "a conflicting handoff never records a preserved handoff");
  assert.equal(h.wt.cleaned.length, 1, "convergence never cleans an already removed worktree twice");
});

test("stop retry after worktree removal clears worktreePath with zero watchdog_alert frictions", async context => {
  const h = await harness(context);
  const baseInspect = h.wt.inspectCleanliness!;
  h.wt.inspectCleanliness = async (repoRoot, base, workspace) =>
    existsSync(workspace) ? baseInspect(repoRoot, base, workspace) : "unavailable";

  const worktreePath = (await completeFirstStep(h)).worktreePath!;
  assert.equal(h.store.getWorkStep(leaseId, 1)?.deliveryReadiness, "ready_to_close");
  assert.equal(existsSync(worktreePath), true);

  h.store.db.exec("CREATE TRIGGER fail_close BEFORE INSERT ON handoff_events WHEN NEW.kind = 'lease_closed' BEGIN SELECT RAISE(ABORT, 'close_write_failed'); END");
  await assert.rejects(h.executor.stop(leaseId, "done"), /close_write_failed/);
  assert.equal(existsSync(worktreePath), false, "first stop removes the worktree directory on disk");
  assert.equal(h.store.getWork(leaseId)?.worktreePath, worktreePath, "rolled-back DB still retains old worktreePath");
  assert.deepEqual(h.store.getRuntimeMeta(`lease_close:${leaseId}`), { disposition: "done", worktreeRemoved: true });

  h.store.db.exec("DROP TRIGGER fail_close");
  const retry = await h.executor.stop(leaseId, "done");
  assert.equal(retry.outcome, "committed_terminal");
  if (retry.outcome !== "committed_terminal") throw new Error("expected committed_terminal");
  assert.deepEqual(retry.worktree, { status: "removed" });
  assert.equal(retry.work.status, "done");
  assert.equal(retry.work.worktreePath, null);
  assert.deepEqual(h.wt.inspected, [worktreePath, worktreePath, worktreePath], "v2 settlement, preflight and pre-cleanup only, no retry inspection");
  assert.equal(h.wt.cleaned.length, 1, "retry must not re-clean an already removed worktree");
  assert.equal(h.store.listFrictions({ workId: leaseId, kind: "watchdog_alert" }).length, 0);
  const closeEvents = h.store.listHandoffEventsAfter(channel).filter(e => e.kind === "lease_closed");
  assert.equal(closeEvents.length, 1);
  assert.equal(JSON.parse(closeEvents[0]!.payloadRedacted).worktreeStatus, "removed");
  assert.equal(h.store.getRuntimeMeta(`lease_close:${leaseId}`), undefined);
});

test("pollActive converges hibernated leases with pending lease_close markers while skipping normal hibernated leases", async context => {
  const h = await harness(context);
  await hibernate(h);

  const otherId = "w-lease-normal";
  const otherSessionId = "51033e70-8501-408a-97c7-7f804653c8bd";
  h.createWork(otherId);
  assert.equal((await h.executor.dispatchStep({ workId: otherId, intentRedacted: "Normal hibernated lease", contextMarkdown: "Ctx" })).outcome, "sent");
  const otherWork = h.store.getWork(otherId)!;
  writeFileSync(otherWork.sessionPath!, `${JSON.stringify({ type: "session", version: 3, id: otherSessionId, cwd: otherWork.worktreePath! })}\n`);
  h.receipt(otherId, { version: 2, workId: otherId, stepSeq: 1, status: "completed", summary: "Normal step complete" });
  assert.equal((await h.executor.inspectOne(otherId)).state, "idle_warm");
  h.clock.now += idleTtlMs;
  await h.executor.reapIdleLeases();
  assert.equal(h.store.getWork(otherId)?.status, "hibernated");

  h.store.db.exec("CREATE TRIGGER fail_close BEFORE INSERT ON handoff_events WHEN NEW.kind = 'lease_closed' BEGIN SELECT RAISE(ABORT, 'close_write_failed'); END");
  await assert.rejects(h.executor.stop(leaseId, "done"), /close_write_failed/);
  assert.deepEqual(h.store.getRuntimeMeta(`lease_close:${leaseId}`), { disposition: "done", worktreeRemoved: true });
  assert.equal(h.store.getWork(leaseId)?.status, "hibernated");

  h.store.db.exec("DROP TRIGGER fail_close");
  const restarted = new HerdrExecutor({ ...h.deps });
  const results = await restarted.pollActive();
  assert.equal(results.length, 1);
  assert.equal(results[0]!.state, "terminal");
  if (results[0]!.state !== "terminal") throw new Error("expected terminal");
  assert.equal(results[0]!.work.workId, leaseId);
  assert.equal(results[0]!.work.status, "done");
  assert.equal(results[0]!.work.worktreePath, null);
  assert.equal(h.store.listHandoffEventsAfter(channel).filter(e => e.kind === "lease_closed").length, 1);
  assert.equal(h.store.getRuntimeMeta(`lease_close:${leaseId}`), undefined);

  assert.equal(h.store.getWork(otherId)?.status, "hibernated");
  const callsAfterConvergence = h.herdr.calls.length;
  assert.deepEqual(await restarted.pollActive(), []);
  assert.equal(h.herdr.calls.length, callsAfterConvergence, "normal hibernated lease triggers zero Herdr calls in pollActive");
});
