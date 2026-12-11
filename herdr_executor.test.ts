import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ControlStore } from "./control_store.ts";
import { HerdrExecutor, gitWorktreePort, herdrTerminalName, parseWorkReceipt, renderTask, validateReceiptGate, worktreeBranch, type WorktreePort } from "./herdr_executor.ts";
import { PolicyProvider } from "./policy_provider.ts";
import type { WorktreeCleanupResult } from "./durable_worktree.ts";

const guild = "123456789012345678";
const channel = "123456789012345679";
const secret = "discord-secret-0123456789";

/** In-memory Herdr: `run` starts a live terminal, `kill` finishes it, `rm` removes it, inventory reflects the map. */
function fakeHerdr() {
  const terminals = new Map<string, { address: string; state: "live" | "finished"; name: string; cwd: string; status: string; exit_code?: number }>();
  const calls: string[][] = [];
  const sent: { address: string; text: string }[] = [];
  const state = { inventoryUnavailable: false, inventoryJson: undefined as string | undefined, runFails: false, runAddress: undefined as string | undefined, counter: 0 };
  const hcExec = async (args: readonly string[]) => {
    const list = [...args];
    calls.push(list);
    if (list[0] === "ls") {
      if (state.inventoryUnavailable) throw new Error("hc unavailable");
      return state.inventoryJson ?? JSON.stringify({ terminals: [...terminals.values()] });
    }
    if (list[0] === "run") {
      if (state.runFails) throw new Error("hc run exploded");
      const cwd = list[list.indexOf("--cwd") + 1]!;
      const name = list[list.indexOf("--name") + 1]!;
      const address = state.runAddress ?? `t${++state.counter}`;
      terminals.set(address, { address, state: "live", name, cwd, status: "idle" });
      return JSON.stringify({ address });
    }
    if (list[0] === "send") { sent.push({ address: list[1]!, text: list[2]! }); return ""; }
    if (list[0] === "kill") { const terminal = terminals.get(list[1]!); if (terminal) terminal.state = "finished"; return ""; }
    if (list[0] === "rm") { terminals.delete(list[1]!); return ""; }
    throw new Error(`unexpected hc command ${list[0]}`);
  };
  const runs = () => calls.filter(call => call[0] === "run");
  return { hcExec, terminals, calls, sent, state, runs };
}

function fakeWorktree(base: string): WorktreePort & { ensured: string[]; cleaned: string[]; result: WorktreeCleanupResult } {
  const wt = {
    ensured: [] as string[], cleaned: [] as string[], result: { status: "removed" } as WorktreeCleanupResult,
    path: (repoRoot: string, _base: string | null, workId: string) => join(base, "trusted", "worktrees", workId.slice(0, 12)),
    async ensure(_repoRoot: string, _base: string | null, workId: string, workspace: string) { wt.ensured.push(workspace); assert.ok(workId); },
    async cleanup(_repoRoot: string, _base: string | null, _workId: string, workspace: string) { wt.cleaned.push(workspace); return wt.result; },
  };
  return wt;
}

interface Harness {
  root: string; repoRoot: string; store: ControlStore; herdr: ReturnType<typeof fakeHerdr>; wt: ReturnType<typeof fakeWorktree>;
  executor: HerdrExecutor; updates: { workId: string; status: string; summary: string | null; reason: string | null }[]; gates: string[];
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
  mkdirSync(join(builtinConfigDir, "workflows"), { recursive: true });
  const writeJson = (path: string, value: unknown, mode?: number) => writeFileSync(path, JSON.stringify(value), mode === undefined ? undefined : { mode });
  writeJson(join(builtinConfigDir, "control-plane.json"), {
    version: 1, discordPresentation: { mode: "channel", timezone: "Asia/Shanghai", hourlyThreads: { enabled: false } },
    webListener: { host: "127.0.0.1", port: 5432 },
    transaction: { maxConcurrentTransactions: 2, leaseSeconds: 60, heartbeatSeconds: 15, dispatchTimeoutSeconds: 120 }, relayTransport: "sse",
  });
  writeJson(join(builtinConfigDir, "workflows", "repo.json"), {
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
  const store = new ControlStore(stateDir, { knownSecrets: () => policy.knownSecrets() });
  context.after(() => store.close());
  const herdr = fakeHerdr();
  const wt = fakeWorktree(root);
  if (options.worktreePath) wt.path = () => options.worktreePath!;
  const updates: Harness["updates"] = [];
  const gates: Harness["gates"] = [];
  const executor = new HerdrExecutor({
    store, stateDir, policy, hcExec: herdr.hcExec, worktrees: wt,
    onWorkUpdate: event => { updates.push(event); },
    onGateOpened: event => { gates.push(event.gate.gateId); },
  });
  const createWork = (workId: string) => store.createWork({ workId, repo: "owner/repo", channelId: channel, threadId: null, requesterId: "u1", objective: "Fix the failing test" });
  const receipt = (workId: string, value: unknown) => {
    const work = store.getWork(workId)!;
    assert.ok(work.receiptPath, "receipt path is recorded at launch");
    writeFileSync(work.receiptPath, typeof value === "string" ? value : JSON.stringify(value));
  };
  return { root, repoRoot, store, herdr, wt, executor, updates, gates, receipt, createWork };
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
  assert.deepEqual(validateReceiptGate({ kind: "approval", title: "Ship?", payload: { a: 1 }, options: ["Yes", "No"] }),
    { ok: true, gate: { kind: "approval", title: "Ship?", payload: { a: 1 }, options: ["Yes", "No"] } });
  const task = renderTask({ workId: "w-1", objective: "goal", repo: "owner/repo", worktreePath: "/wt", branch: "durable/abc", baseBranch: "dev", taskPath: "/wt-task.md", receiptPath: "/receipt.json" });
  for (const needle of ["goal", "`owner/repo`", "/wt", "durable/abc", "`dev`", "/receipt.json", '"status": "completed" | "blocked" | "failed"', "Never touch", "main checkout"]) {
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
