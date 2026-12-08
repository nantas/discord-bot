import { parseLocalHerdrInventory } from "./herdr_inventory.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ButtonStyle, DiscordAPIError, MessageFlags, MessageType, type InteractionDeferReplyOptions } from "discord.js";
import { createMentionHandler, parseApprovalMention } from "./discord_mention.ts";
import { approvalButtonDiagnostic, approvalButtons, approvalReceipt, createDurablePresentation, handleApprovalButtonInteraction, handleNoticeDetailInteraction, handleApprovalModalButton, handleApprovalModalSubmit, handleInboxCommandInteraction, approvalFailure, renderNoticePayload, parseApprovalButton, resolveReplyTargetContext, type DiscordPresentationPort } from "./durable_discord.ts";
import { noticeDisposition, objectMeta } from "./durable_notice.ts";
import { isTrustedPathDirectory, openHcRunner, type DurableRunner, type RunnerLaunch, type RunnerProbe, type RunnerStart } from "./durable_runner.ts";
import { DurableRuntime, type DurablePresentation } from "./durable_runtime.ts";
import { DurableError, DurableStore } from "./durable_store.ts";
import { gitWorktrees, type WorktreeProvider } from "./durable_worktree.ts";
import { EventBus } from "./event_bus.ts";
import { GitHubObjectUnavailable, createGitHubApprovalLifecycleReader, createGitHubApprovalReviewsReader, createGitHubRelatedPullRequestReader, createGitHubReviewReader, type ReadApprovalReviews, type ReadGitHubReview } from "./event_github.ts";
import type { SequencedEvent } from "./event_relay.ts";
import { stableKey, type IssueState, type ObjectRef, type PullRequestState, type Workflow } from "./event_router.ts";
import { EventStore } from "./event_store.ts";
import type { NativeConfig } from "./native_config.ts";

const repository = { id: 44, fullName: "sandbox/project" };
const issue = { repository, object: { kind: "issue", number: 12 } } as const;
const pr = { repository, object: { kind: "pull_request", number: 29 } } as const;
const head = "a".repeat(40);
const time = "2026-01-01T15:59:55Z";
const issueState: IssueState = { kind: "issue", state: "open", stage: "ready", labels: ["type:tooling"], updatedAt: time };
const consultIssueState: IssueState = { ...issueState, stage: "draft", labels: [] };
const prState: PullRequestState = { kind: "pull_request", state: "open", headSha: head, draft: false, updatedAt: time, merged: false, closedAt: null };
const guild = "42";
const actor = { guildId: guild, id: "52", bot: false };

function pauseRead(context: TestContext) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  context.after(() => release.resolve());
  return { started: started.promise, release: release.resolve, async wait() {
    started.resolve();
    await release.promise;
  } };
}

function fixture(context: TestContext, isolatedGit = false, runnerAdapter?: (folder: string, fallback: DurableRunner) => DurableRunner,
  makePresentation?: (store: DurableStore, config: NativeConfig) => DurablePresentation, overrideWorktrees?: WorktreeProvider) {
  const folder = realpathSync(mkdtempSync(join(isolatedGit ? homedir() : tmpdir(), "durable-transactions-")));
  const path = join(folder, "events.sqlite3");
  const repoRoot = isolatedGit ? join(folder, "repo") : folder;
  let isolatedWorktrees: ReturnType<typeof gitWorktrees> | undefined;
  if (isolatedGit) {
    mkdirSync(repoRoot);
    execFileSync("git", ["-C", repoRoot, "init", "-q"]);
    execFileSync("git", ["-C", repoRoot, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture", "--allow-empty"]);
    const wtParent = join(folder, "worktrees");
    const trustFile = join(folder, "trust.json");
    const wtBin = join(folder, "fake-wt");
    writeFileSync(trustFile, JSON.stringify({ [folder]: true }));
    writeFileSync(wtBin, `#!${process.execPath}
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const args = process.argv.slice(2);
const template = ${JSON.stringify(`${wtParent}/{{ repo }}/{{ branch | sanitize }}`)};
if (args[0] === 'config') console.log(JSON.stringify({ user: { config: { 'worktree-path': template } } }));
else if (args[0] === 'step') {
  const [, branch, tpl] = args[4].match(/^\\{% set branch = "([^"]+)" %\\}(.*)$/);
  console.log(JSON.stringify({ result: tpl.replace('{{ repo }}', path.basename(process.cwd())).replace('{{ branch | sanitize }}', branch.replaceAll('/', '-')) }));
} else if (args[0] === 'switch') {
  const workspace = JSON.parse(args[args.indexOf('--config-set') + 1].slice('worktree-path='.length));
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-qb', args[2], workspace, args[4]]);
  console.log(JSON.stringify({ path: workspace, branch: args[2] }));
} else if (args[0] === 'remove' && args.slice(1, 4).join(' ') === '--foreground --no-hooks --no-delete-branch') {
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'worktree', 'remove', '--', args[4]]);
} else process.exitCode = 1;
`, { mode: 0o700 });
    isolatedWorktrees = gitWorktrees([folder], { wtBin, trustFile });
  }
  const doc = readFileSync(new URL("./fixtures/legacy-workflow.json", import.meta.url), "utf8");
  const { baseBranch: _deploymentBase, trustProjectResources: _deploymentTrust, ...example } = JSON.parse(doc);
  const workflow = { ...example, repository: repository.fullName, repoRoot,
    entrySkill: realpathSync("prompts/durable-dispatch.md"), configRevision: "fixture-revision" } as Workflow;
  const config = {
    global: JSON.parse(readFileSync(new URL("./config/control-plane.json", import.meta.url), "utf8")),
    workflows: new Map([[repository.fullName, workflow]]), trustedRoots: [folder],
    instance: { discord: { guildId: guild, channelIds: { [workflow.discordChannel]: "parent-channel" }, secretRef: "env:FAKE_DISCORD" },
      relay: { secretRef: "env:FAKE_RELAY" }, web: { secretRef: "keychain:Fake Web" },
      magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "group/fake", secretRef: "env:FAKE_MAGPIE" },
      githubApps: { [workflow.identityProfiles.execution]: { ghProfile: "local-agent" }, [workflow.identityProfiles.review]: { ghProfile: "grok-bot" } },
      approverGroups: { [workflow.approval.approverGroup]: { discordUserIds: [actor.id], githubUserIds: ["61"] } } },
  } as NativeConfig;
  let now = Date.parse(time);
  let runtime: DurableRuntime;
  let bus: EventBus;
  let leaseMs = 60_000;
  let liveIssue = { ...issueState };
  let livePr = { ...prState };
  let sameRound: boolean | (() => Promise<boolean | undefined>) = true;
  let review: Awaited<ReturnType<ReadGitHubReview>>;
  let readApprovalReviews: ReadApprovalReviews | undefined;
  let beforeObjectRead: ((ref: ObjectRef) => void) | undefined;
  let reads = 0;
  let failReview = false;
  let failSend = false;
  let reviewReadCount = 0;
  let reviewRead: ((reviewId: number) => Promise<void>) | undefined;
  let reviewById: ((reviewId: number) => ReturnType<ReadGitHubReview>) | undefined;
  let probe: RunnerProbe = "live";
  let session: boolean | (() => Promise<boolean>) = true;
  let startResult: RunnerStart | undefined;
  const launches: RunnerLaunch[] = [];
  const messages: { terminal: string; message: Record<string, unknown> }[] = [];
  const blockers: string[] = [];
  const approvals: string[] = [];
  const events: SequencedEvent[] = [];
  const acknowledged: number[] = [];
  const runner: DurableRunner = {
    inspect: async (tx) => tx.terminal ? probe : "exited",
    sessionExists: async () => typeof session === "boolean" ? session : session(),
    find: async () => "absent",
    async start(input) { launches.push(input); return startResult ?? { terminal: `terminal-${launches.length}` }; },
  };
  const presentation: DurablePresentation = {
    approval: async (_, approval) => { approvals.push(approval.approvalId); },
    blocker: async (tx) => { blockers.push(tx.waitingReason!); },
  };
  function reopen() {
    bus?.close();
    const readObject = async (ref: ObjectRef) => {
      reads++;
      beforeObjectRead?.(ref);
      return { ...(ref.object.kind === "issue" ? liveIssue : livePr) };
    };
    bus = new EventBus(path, { consumerId: "fake-consumer", pull: async (after) => events.filter(({ sequence }) => sequence > after),
      ack: async (sequence) => { acknowledged.push(sequence); } }, config.workflows, { readObject,
      onObjectEvent: (...args) => runtime.queueGitHubEvent(...args) }, () => now);
    const store = new DurableStore(bus.store, { now: () => now, leaseMs });
    runtime = new DurableRuntime({ bus, store, config, runner: runnerAdapter?.(folder, runner) ?? runner, readObject, readApprovalReviews,
      readLifecycle: async () => typeof sameRound === "function" ? sameRound() : sameRound, readReview: async (_ref, _workflow, reviewId) => {
      reviewReadCount++;
      if (failReview) throw new Error("review rate limit");
      await reviewRead?.(reviewId);
      return reviewById ? reviewById(reviewId) : review;
    }, presentation: makePresentation?.(store, config) ?? presentation, secrets: () => ["fake-input-secret"],
    worktrees: overrideWorktrees ?? isolatedWorktrees ?? { path: () => folder, ensure: async () => {} } });
    return runtime;
  }
  reopen();
  context.after(() => { bus.close(); rmSync(folder, { force: true, recursive: true }); });
  // The retired matrix and Dispatch Envelope no longer admit transactions. Tests seed the queued row the
  // runtime would have admitted, with the same stored envelope shape the runtime still reads.
  function seed(ref: ObjectRef = issue, serial = "dispatch-1") {
    const state = ref.object.kind === "issue" ? liveIssue : livePr;
    const pointer = { ...ref, event: ref.object.kind === "issue" ? "issues" : "pull_request", action: "opened", deliveryId: serial, receivedAt: time };
    const review = ref.object.kind === "pull_request";
    const transactionId = stableKey("transaction", repository.id, ref.object.kind, ref.object.number, serial);
    const envelope = { transactionId, requestId: serial, repository: ref.repository.fullName, event: { key: serial },
      description: review ? "Review the PR" : "Implement the issue", route: { configRevision: workflow.configRevision }, ...(review
        ? { action: "REVIEW", role: "review", object: { kind: "pull_request", number: ref.object.number, headSha: head } }
        : { action: "EXEC", role: "execution", object: { kind: "issue", number: ref.object.number } }) };
    const session = `session-${serial}`;
    bus.store.db.prepare(`INSERT INTO transactions (transactionId, requestId, envelope, repository, repository_id, object_kind, object_number, head_sha,
      observed, phase, status, version, checkpoint, role, sessionId, generation, workspace, piSession, terminal, terminalName, replayAfter, waitingReason,
      summary, nextProbe, updated_at, ready_at, last_progress_at, object_title)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatch', 'queued', 1, NULL, ?, ?, 1, ?, ?, NULL, NULL, ?, NULL, ?, 0, ?, ?, ?, ?)`).run(transactionId, serial,
      JSON.stringify(envelope), ref.repository.fullName, ref.repository.id, ref.object.kind, ref.object.number, review ? head : null,
      JSON.stringify({ ...pointer, ...state }), envelope.role, session, folder, session, bus.store.cursor().persisted, envelope.description, now, now, now,
      state.title ?? null);
    return transactionId;
  }
  return { get bus() { return bus; }, get runtime() { return runtime; }, get store() { return runtime.store; }, get reads() { return reads; },
    get now() { return now; }, get reviewReads() { return reviewReadCount; }, path, config, workflow, folder, launches, blockers, approvals, events, acknowledged,
    reopen, seed, advance: (ms: number) => { now += ms; }, set issue(state: IssueState) { liveIssue = state; },
    set pr(state: PullRequestState) { livePr = state; }, set lease(ms: number) { leaseMs = ms; },
    set sameRound(value: typeof sameRound) { sameRound = value; }, set review(value: typeof review) { review = value; },
    set reviewById(value: typeof reviewById) { reviewById = value; }, set failReview(value: boolean) { failReview = value; },
    set beforeObjectRead(value: typeof beforeObjectRead) { beforeObjectRead = value; },
    set approvalReviews(value: ReadApprovalReviews) { readApprovalReviews = value; },
    set reviewRead(value: typeof reviewRead) { reviewRead = value; }, set probe(value: RunnerProbe) { probe = value; },
    set session(value: typeof session) { session = value; }, set startResult(value: RunnerStart | undefined) { startResult = value; },
    async launch(ref?: ObjectRef, serial?: string) {
      const id = seed(ref, serial);
      await runtime.processOnce();
      return { id };
    },
  };
}

type Fixture = ReturnType<typeof fixture>;
function select(f: Fixture, sql: string, ...args: (string | number)[]) {
  return f.bus.store.db.prepare(sql).all(...args).map((row) => ({ ...row }));
}
function counted(f: Fixture) {
  return Number(select(f, "SELECT count(*) AS n FROM transaction_leases WHERE lease_until > ? AND counts_slot = 1", f.now)[0].n);
}
// Occupies real independent execution slots without letting their runners advance.
let peerSequence = 13;
async function occupySlots(f: Fixture, count: number) {
  const peers: string[] = [];
  const prior = counted(f);
  for (let index = 0; index < count; index++) {
    const number = peerSequence++;
    const peerId = f.seed({ repository, object: { kind: "issue", number } }, `peer-${number}`);
  const peer = f.store.transaction(peerId)!;
  assert.equal(f.store.claim(peer, "peer-owner"), true);
  f.store.deferProbe(f.store.transaction(peerId)!, "peer-owner", f.now + 300_000);
    peers.push(peerId);
  }
  assert.equal(counted(f), prior + count);
  return peers;
}
// Opens an approval the way the retired model callback used to, without the HTTP surface.
function openApproval(f: Fixture, id: string, data: { requestId: string; scope: "work" | "pr-review" | "issue-create"; question: string }) {
  const tx = f.store.transaction(id)!;
  const live = (tx.observed ?? { ...issueState }) as PullRequestState;
  const approval = f.store.openApproval(tx, data.requestId, data.scope, data.question, f.workflow.approval.approverGroup, live);
  return { status: 200, body: { approvalId: approval.approvalId } };
}
function recoveryState(f: Fixture, id: string) {
  return {
    transaction: f.store.transaction(id),
    leases: select(f, "SELECT * FROM transaction_leases WHERE transactionId = ?", id),
    effects: select(f, "SELECT * FROM transaction_effects WHERE transactionId = ? ORDER BY rowid", id),
  };
}
function routeEvent(f: Fixture, ref: ObjectRef, event: string, action: string, extra: Partial<SequencedEvent> = {}) {
  const sequence = f.events.length + 1;
  f.events.push({ ...ref, sequence, deliveryId: `github-delivery-${sequence}`, receivedAt: new Date(f.now).toISOString(), event, action, ...extra });
}
async function consume(f: Fixture) { await f.bus.pullOnce(0); await f.bus.processOnce(); }

async function eventually(check: () => boolean, description: string) {
  const deadline = Date.now() + 12_000;
  while (!check() && Date.now() < deadline) await delay(10);
  assert.ok(check(), description);
}
function cleanupQueue(f: Fixture) {
  return select(f, "SELECT * FROM runner_cleanup_queue ORDER BY terminal, id");
}
function worktreeQueue(f: Fixture) {
  return select(f, "SELECT * FROM worktree_cleanup_queue ORDER BY transactionId");
}
function fakeDiscord() {
  const sends: { channel: string; content: string; id: string; nonce: string; components?: ReturnType<typeof approvalButtons> }[] = [];
  const threads: string[] = [];
  const edits: { channel: string; id: string; disabled: boolean }[] = [];
  let lose = false;
  const port: DiscordPresentationPort & { thread(channel: string, anchor: string, day: string): Promise<string> } = {
    async send(channel, message, nonce) {
      const id = `message-${sends.length + 1}`;
      sends.push({ channel, content: message.content, id, nonce, components: message.components });
      if (lose) { lose = false; throw new Error("lost send ACK"); }
      return id;
    },
    async find(channel, marker) { return sends.find((message) => message.channel === channel && message.content.endsWith(marker))?.id; },
    async thread(_channel, anchor, day) { threads.push(day); return `thread-${anchor}`; },
    async edit(channel, id, message) { edits.push({ channel, id, disabled: !!message.components?.[0].components.every(({ disabled }) => disabled) }); },
  };
  return { port, sends, threads, edits, loseNext: () => { lose = true; } };
}
function approvalClick(decision: "approve" | "reject" = "approve") {
  const approvalId = "a".repeat(64);
  const calls: unknown[][] = [];
  const diagnostics: ReturnType<typeof approvalButtonDiagnostic>[] = [];
  const runtime = {
    async discordReply(...args: Parameters<DurableRuntime["discordReply"]>) {
      calls.push(["decision", ...args]);
      return { ...args[3], actor: args[2].id, channel: "discord" as const };
    },
  };
  const interaction = {
    id: "click", customId: `approval:${decision}:${approvalId}:1`, guildId: guild, user: { id: actor.id, bot: false },
    async deferReply(options: InteractionDeferReplyOptions) { calls.push(["defer", options]); },
    async editReply(receipt: string) { calls.push(["edit", receipt]); },
  };
  const options = { retryDelayMs: 1, onDiagnostic: (diagnostic: ReturnType<typeof approvalButtonDiagnostic>) => diagnostics.push(diagnostic) };
  return { approvalId, runtime, interaction, options, calls, diagnostics };
}

test("a delayed first Herdr observation does not reset consecutive runner crashes", async context => {
  for (const initial of ["error", "working"] as const) await context.test(initial, async child => {
    let finished = false;
    let available = true;
    const f = fixture(child, false, (_, runner) => ({ ...runner,
      async listInventory() { return available ? { complete: true, terminals: [], remoteCount: 0 } : "unavailable"; },
      inspectFromInventory() {
        return finished ? { state: "finished", exitCode: 1 } :
          { state: "live", hcStatus: initial, turn: 1, activeChildren: 0, recentFinishedChildren: [] };
      },
    }));
    const { id } = await f.launch();
    for (let crash = 1; crash <= 3; crash++) {
      const launchedAt = f.now;
      assert.equal(f.store.transaction(id)?.terminal, `terminal-${crash}`);
      f.advance(1_000);
      await f.runtime.processOnce();
      assert.equal(f.store.transaction(id)?.lastProgressAt, launchedAt);
      if (initial === "error") {
        f.advance(14_999);
        await f.runtime.processOnce();
        assert.equal(f.store.transaction(id)?.status, "running");
        f.advance(1);
      } else {
        available = false;
        f.advance(1_000);
        await f.runtime.processOnce();
        available = true;
        f.advance(1_000);
        await f.runtime.processOnce();
        assert.equal(f.store.transaction(id)?.lastProgressAt, launchedAt);
        finished = true;
        f.advance(1_000);
      }
      await f.runtime.processOnce();
      const tx = f.store.transaction(id)!;
      assert.equal(f.store.recordedRunnerExit(tx)?.consecutiveCrashes, crash);
      assert.equal(counted(f), 0);
      if (crash === 3) {
        assert.equal(tx.status, "waiting-human");
        assert.match(tx.waitingReason!, /^runner_circuit_open: 3 consecutive exits/);
      } else {
        assert.equal(tx.status, "queued");
        assert.equal(tx.nextProbe, f.now + crash * 5_000);
        finished = false;
        f.advance(crash * 5_000);
        await f.runtime.processOnce();
      }
    }
  });
});

test("Herdr semantic progress requires an advancing turn, more children, a new finish or resumed work", async context => {
  const f = fixture(context);
  const { id } = await f.launch();
  let tx = f.store.transaction(id)!;
  const observations = [
    ["working", 9, 0, [], false], ["working", 10, 0, [], true], ["done", 9, 0, [], false],
    ["working", 9, 0, [], true], ["done", 9, 1, [], true], ["done", 9, 0, [], false],
    ["done", 9, 0, ["child"], true], ["done", 9, 0, ["child"], false], ["done", 9, 0, [], false],
  ] as const;
  for (const [hcStatus, turn, activeChildren, recentFinishedChildren, progress] of observations) {
    const previous = tx.lastProgressAt;
    f.advance(1_000);
    tx = f.store.recordRunnerObservation(tx, { state: "live", hcStatus, turn, activeChildren, recentFinishedChildren });
    assert.equal(tx.lastProgressAt, progress ? f.now : previous, JSON.stringify([hcStatus, turn, activeChildren, recentFinishedChildren]));
  }
});

test("finished child cleanup does not postpone the global progress deadline", async context => {
  let children = ["child-a", "child-b"];
  const f = fixture(context, false, (_, runner) => ({ ...runner,
    async listInventory() { return { complete: true, terminals: [], remoteCount: 0 }; },
    inspectFromInventory() { return { state: "live", hcStatus: "working", turn: 1, activeChildren: 0, recentFinishedChildren: children }; },
  }));
  const { id } = await f.launch();
  f.advance(1_000);
  await f.runtime.processOnce();
  const progressAt = f.now;
  assert.equal(f.store.transaction(id)?.lastProgressAt, progressAt, "children already finished by the first poll count as progress");
  f.advance(3_599_999);
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "running");
  children = ["child-b"];
  f.advance(1);
  await f.runtime.processOnce();
  const tx = f.store.transaction(id)!;
  assert.equal(tx.status, "waiting-human");
  assert.equal(tx.waitingReason, "runner_progress_timeout");
  assert.equal(counted(f), 0);
  assert.equal(cleanupQueue(f).find(row => row.transactionId === id)?.mode, "close");
});

test("live Herdr baselines survive an outage and distinguish turn progress from the same turn and fewer finished children", async context => {
  for (const scenario of ["advanced", "same", "shrunk"] as const) await context.test(scenario, async child => {
    let available = true;
    let turn = 9;
    let children = ["child-a", "child-b"];
    const f = fixture(child, false, (_, runner) => ({ ...runner,
      async listInventory() { return available ? { complete: true, terminals: [], remoteCount: 0 } : "unavailable"; },
      inspectFromInventory() { return { state: "live", hcStatus: "working", turn, activeChildren: 1, recentFinishedChildren: children }; },
    }));
    const { id } = await f.launch();
    f.advance(1_000);
    await f.runtime.processOnce();
    const progressAt = f.now;
    const fields = () => select(f, `SELECT hc_state, hc_status, hc_turn, hc_active_children, hc_finished_children, hc_observed_at
      FROM transactions WHERE transactionId = ?`, id)[0];
    assert.equal(f.store.transaction(id)?.lastProgressAt, progressAt);
    f.advance(3_599_999);
    available = false;
    await f.runtime.processOnce();
    assert.equal(f.store.transaction(id)?.status, "running");
    assert.equal(f.store.transaction(id)?.lastProgressAt, progressAt);
    assert.deepEqual(fields(), { hc_state: "unavailable", hc_status: "working", hc_turn: "9", hc_active_children: 1,
      hc_finished_children: '["child-a","child-b"]', hc_observed_at: f.now });
    available = true;
    if (scenario === "advanced") turn = 10;
    if (scenario === "shrunk") children = ["child-b"];
    f.advance(1);
    await f.runtime.processOnce();
    const tx = f.store.transaction(id)!;
    assert.equal(fields().hc_state, "live");
    assert.equal(fields().hc_turn, String(turn));
    if (scenario === "advanced") {
      assert.equal(tx.status, "running");
      assert.equal(tx.lastProgressAt, f.now);
      assert.equal(counted(f), 1);
    } else {
      assert.equal(tx.status, "waiting-human");
      assert.equal(tx.waitingReason, "runner_progress_timeout");
      assert.equal(counted(f), 0);
    }
  });
});

test("incomplete Herdr frames cannot replay known child and turn progress at the global deadline", async context => {
  for (const signal of ["finished child", "active child", "lower turn", "missing turn"] as const) await context.test(signal, async child => {
    let complete = true;
    let bound: { address: string; name: string | undefined; cwd: string };
    const f = fixture(child, false, (folder, runner) => ({ ...runner,
      inspectFromInventory: openHcRunner(folder, 5_000, "/fixture/no-hc").inspectFromInventory,
      async listInventory() {
        const turn = complete ? 10 : signal === "missing turn" ? undefined : signal === "lower turn" ? 9 : 10;
        const live = ["tla", "tlb"].slice(complete || signal !== "active child" ? 0 : 1);
        const finished = ["tfa", "tfb"].slice(complete || signal !== "finished child" ? 0 : 1);
        const children = [...live.map(address => ({ address, state: "live" as const, parent: bound.address })),
          ...finished.map(address => ({ address, state: "finished" as const, parent: bound.address }))];
        return parseLocalHerdrInventory(JSON.stringify({ hidden_finished: complete ? 0 : 1,
          terminals: [{ ...bound, state: "live", status: "working", turn }, ...children] }));
      },
    }));
    f.startResult = { terminal: "t1" };
    const { id } = await f.launch();
    const binding = f.store.transaction(id)!;
    bound = { address: binding.terminal!, name: binding.terminalName ?? undefined, cwd: binding.workspace };
    f.advance(1_000);
    await f.runtime.processOnce();
    const progressAt = f.now;
    const baseline = () => select(f, "SELECT hc_turn, hc_active_children, hc_finished_children FROM transactions WHERE transactionId = ?", id)[0];
    const expected = { hc_turn: "10", hc_active_children: 2, hc_finished_children: '["tfa","tfb"]' };
    assert.equal(f.store.transaction(id)?.lastProgressAt, progressAt);
    assert.deepEqual(baseline(), expected);
    complete = false;
    f.advance(3_599_999);
    await f.runtime.processOnce();
    assert.equal(f.store.transaction(id)?.status, "running");
    assert.equal(f.store.transaction(id)?.lastProgressAt, progressAt);
    assert.deepEqual(baseline(), { ...expected, hc_active_children: signal === "active child" ? 1 : 2 });
    complete = true;
    f.advance(1);
    await f.runtime.processOnce();
    const tx = f.store.transaction(id)!;
    assert.equal(tx.status, "waiting-human");
    assert.equal(tx.waitingReason, "runner_progress_timeout");
    assert.equal(counted(f), 0);
    assert.deepEqual(baseline(), expected);
  });
});

test("live child identities detect new workers without replaying known children after incomplete inventory", async context => {
  for (const scenario of ["new after gap", "same after gap", "direct replacement"] as const) await context.test(scenario, async child => {
    let complete = true;
    let active = ["tca"];
    let parent: { address: string; name: string | undefined; cwd: string };
    const f = fixture(child, false, (folder, runner) => ({ ...runner,
      inspectFromInventory: openHcRunner(folder, 5_000, "/fixture/no-hc").inspectFromInventory,
      async listInventory() {
        return parseLocalHerdrInventory(JSON.stringify({ hidden_finished: complete ? 0 : 1,
          terminals: [{ ...parent, state: "live", status: "working", turn: 1 },
            ...active.map(address => ({ address, parent: parent.address, state: "live" }))] }));
      },
    }));
    f.startResult = { terminal: "t1" };
    const { id } = await f.launch();
    const binding = f.store.transaction(id)!;
    parent = { address: binding.terminal!, name: binding.terminalName ?? undefined, cwd: binding.workspace };
    const telemetry = () => select(f, "SELECT hc_active_children, hc_seen_active_children FROM transactions WHERE transactionId = ?", id)[0];
    f.advance(1_000);
    await f.runtime.processOnce();
    const progressAt = f.now;
    assert.equal(f.store.transaction(id)?.lastProgressAt, progressAt);
    assert.deepEqual(telemetry(), { hc_active_children: 1, hc_seen_active_children: '["tca"]' });
    if (scenario !== "direct replacement") {
      complete = false;
      active = [];
      f.advance(3_599_999);
      await f.runtime.processOnce();
      assert.equal(f.store.transaction(id)?.lastProgressAt, progressAt);
      assert.deepEqual(telemetry(), { hc_active_children: 0, hc_seen_active_children: '["tca"]' });
      f.advance(1);
    } else {
      f.advance(3_600_000);
    }
    active = [scenario === "same after gap" ? "tca" : "tcb"];
    await f.runtime.processOnce();
    const current = f.store.transaction(id)!;
    if (scenario === "same after gap") {
      assert.equal(current.status, "waiting-human");
      assert.equal(current.waitingReason, "runner_progress_timeout");
      assert.equal(counted(f), 0);
      assert.deepEqual(telemetry(), { hc_active_children: 1, hc_seen_active_children: '["tca"]' });
    } else {
      assert.equal(current.status, "running");
      assert.equal(current.lastProgressAt, f.now);
      assert.equal(counted(f), 1);
      assert.deepEqual(telemetry(), { hc_active_children: 1, hc_seen_active_children: '["tca","tcb"]' });
    }
  });
});

test("finished child baselines recover from malformed and non-array legacy data", async context => {
  const f = fixture(context);
  const { id } = await f.launch();
  const tx = f.store.transaction(id)!;
  const write = f.bus.store.db.prepare("UPDATE transactions SET hc_finished_children = ? WHERE transactionId = ?");
  for (const prior of [null, '{broken', '{"unexpected":true}', '[3,"child-b"]']) {
    write.run(prior, id);
    f.advance(1_000);
    const observed = f.store.recordRunnerObservation(tx, { state: "live", hcStatus: "working", activeChildren: 0,
      recentFinishedChildren: ["child-b", "child-a", "child-a"] });
    assert.equal(observed.lastProgressAt, f.now);
    assert.equal(select(f, "SELECT hc_finished_children FROM transactions WHERE transactionId = ?", id)[0].hc_finished_children, '["child-a","child-b"]');
  }
});

test("a lost replacement launch acknowledgement is reconciled before the old crash receipt", async context => {
  let replacementName: string | undefined;
  const finds: string[] = [];
  const f = fixture(context, false, (_, runner) => ({ ...runner,
    async start(input) {
      const result = await runner.start(input);
      if (!input.resume) return result;
      replacementName = input.name;
      throw new Error("lost launch acknowledgement");
    },
    async find(name, _signal, workspace) {
      assert.equal(workspace, f.folder);
      finds.push(name);
      return name === replacementName ? { terminal: "terminal-2", createdMs: 222 } : "absent";
    },
  }));
  const { id } = await f.launch();
  f.probe = "exited";
  await f.runtime.processOnce();
  f.advance(5_000);
  await f.runtime.processOnce();
  const old = f.store.transaction(id)!;
  assert.equal(old.terminal, "terminal-1");
  assert.ok(f.store.recordedRunnerExit(old));
  const pending = f.store.unresolvedEffects(id).find(({ kind }) => kind === "runner-launch")!;
  assert.equal(pending.target, replacementName);
  const leaseUntil = f.store.lease(old)!.lease_until;
  f.reopen();
  f.probe = "live";
  await f.runtime.processOnce();
  assert.deepEqual(finds, [], "a restart cannot take another owner's active lease");
  f.advance(leaseUntil - f.now);
  await f.runtime.processOnce();
  const recovered = f.store.transaction(id)!;
  assert.deepEqual(finds, [replacementName]);
  assert.equal(recovered.terminal, "terminal-2");
  assert.equal(recovered.terminalCreatedMs, 222);
  assert.equal(recovered.status, "running");
  assert.equal(recovered.piSession, old.piSession);
  assert.equal(f.store.recordedRunnerExit(recovered), undefined);
  assert.deepEqual(JSON.parse(f.store.effect(pending.key)!.receipt!), { terminal: "terminal-2", boundVersion: recovered.version });
  assert.equal(f.launches.length, 2);
});

test("Discord approval command and buttons enforce guild, version, actor, and disabled presentation", async (context) => {
  const f = fixture(context);
  const { id } = await f.launch();
  const result = openApproval(f, id, { requestId: "approval-1", scope: "work", question: "Proceed?" });
  const approvalId = result.body.approvalId as string;
  const approval = f.store.approval(approvalId)!;
  assert.equal(result.status, 200);
  const button = approvalButtons(approval)[0].components[1];
  assert.equal(button.disabled, false);
  assert.deepEqual(parseApprovalButton(button.custom_id), { approvalId, decision: "reject", version: 1 });
  assert.deepEqual(parseApprovalMention(`<@!99> reject ${approvalId} needs more proof`, "99"), { approvalId, decision: "reject", reason: "needs more proof" });
  assert.deepEqual(parseApprovalMention(`<@99> approve ${approvalId}`, "99"), { approvalId, decision: "approve", reason: undefined });
  assert.equal(parseApprovalMention(`<@98> approve ${approvalId}`, "99"), undefined);
  assert.equal(parseApprovalMention(`<@42>\tapprove ${approvalId}`, "42")?.approvalId, approvalId);
  assert.equal(parseApprovalMention(`<@42>tapprove ${approvalId}`, "42"), undefined);
  const action = { decision: "reject" as const, evidence: "discord-test", reason: "needs more proof" };
  await assert.rejects(f.runtime.discordReply(approvalId, 1, { ...actor, guildId: "wrong" }, action), /invalid_approver/);
  await assert.rejects(f.runtime.discordReply(approvalId, 1, { ...actor, id: "wrong" }, action), /invalid_approver/);
  await assert.rejects(f.runtime.discordReply(approvalId, 1, { ...actor, bot: true }, action), /invalid_approver/);
  await assert.rejects(f.runtime.discordReply(approvalId, 2, actor, action), /approval_version_changed/);
  const d = fakeDiscord();
  const view = createDurablePresentation(f.store, f.config, d.port);
  await view.approval(f.store.transaction(id)!, approval);
  const receipt = await f.runtime.discordReply(approvalId, 1, actor, action);
  assert.equal(receipt.reason, action.reason);
  assert.deepEqual(await f.runtime.discordReply(approvalId, undefined, actor, { ...action, evidence: "discord-repeat" }), receipt);
  await view.approval(f.store.transaction(id)!, f.store.approval(approvalId)!);
  assert.equal(d.edits[0].disabled, true);
  assert.equal(d.edits[0].id, d.sends[0].id);
  await view.approval(f.store.transaction(id)!, f.store.approval(approvalId)!);
  assert.equal(d.edits.length, 1);
  assert.deepEqual(select(f, `SELECT kind, channel_id, message_id, thread_id, message_summary
    FROM transaction_effects JOIN discord_message_mappings USING(key) WHERE transactionId = ? ORDER BY transaction_effects.rowid`, id), [
    { kind: "discord-send", channel_id: "parent-channel", message_id: "message-1", thread_id: null,
      message_summary: "需你拍板 · sandbox/project#12 Proceed?" },
    { kind: "discord-edit", channel_id: "parent-channel", message_id: "message-1", thread_id: null,
      message_summary: "已拒绝 · sandbox/project#12 Proceed?" },
  ]);
});

test("Discord approval buttons acknowledge ephemerally before committing and map decisions and DurableErrors", async () => {
  for (const decision of ["approve", "reject"] as const) {
    const { approvalId, runtime, interaction, options, calls, diagnostics } = approvalClick(decision);
    await handleApprovalButtonInteraction(runtime, interaction, options);
    assert.deepEqual(calls, [["defer", { flags: MessageFlags.Ephemeral }],
      ["decision", approvalId, 1, actor, { decision, evidence: "discord-interaction:click" }, undefined],
      ["edit", decision === "approve" ? "已登记批准，事务将继续推进。" : "已登记拒绝。"]]);
    assert.deepEqual(diagnostics, []);
  }
  const { runtime, interaction, options, calls, diagnostics } = approvalClick();
  runtime.discordReply = async () => { throw new DurableError(403, "invalid_approver"); };
  await handleApprovalButtonInteraction(runtime, interaction, options);
  assert.deepEqual(calls, [["defer", { flags: MessageFlags.Ephemeral }], ["edit", "你没有该审批的权限。"]]);
  assert.deepEqual(diagnostics, []);
});

test("Discord approval defer failure leaves the decision untouched and logs only safe metadata", async () => {
  const { runtime, interaction, options, calls, diagnostics } = approvalClick();
  const secret = "fake-credential-in-defer-error";
  interaction.deferReply = async () => { throw Object.assign(new Error(secret), {
    name: `https://discord.example/${secret}`, status: 502, code: "ECONNRESET", headers: { authorization: secret },
  }); };
  await handleApprovalButtonInteraction(runtime, interaction, options);
  assert.deepEqual(calls, []);
  assert.deepEqual(diagnostics, [{ stage: "defer", name: "Error", status: 502, code: "ECONNRESET" }]);
  assert.equal(JSON.stringify(diagnostics).includes(secret), false);
  assert.deepEqual(approvalButtonDiagnostic("reply", { constructor: { name: `https://discord.example/${secret}` },
    code: "ECONNRESET\nBearer token", status: 400.5, message: secret, stack: secret }), { stage: "reply" });
});

test("Discord approval diagnostics reject arbitrary codes and class names, including real Discord API error bodies", () => {
  const marker = "SYNTHETIC_PRIVATE_MARKER";
  const body = { message: marker, code: marker } as unknown as ConstructorParameters<typeof DiscordAPIError>[0];
  const apiError = new DiscordAPIError(body, marker, 400, "PATCH", `https://discord.example/${marker}`, {});
  class SYNTHETIC_PRIVATE_MARKER extends Error {
    code = 918273;
    status = 600;
  }
  const diagnostics = [approvalButtonDiagnostic("reply", apiError), approvalButtonDiagnostic("defer", new SYNTHETIC_PRIVATE_MARKER(marker))];
  assert.deepEqual(diagnostics, [{ stage: "reply", name: "DiscordAPIError", status: 400 }, { stage: "defer" }]);
  assert.equal(JSON.stringify(diagnostics).includes(marker), false);
});

test("Discord approval receipt retries one transient failure and reports terminal and exhausted failures safely", async (context) => {
  for (const [label, first, second, expectedAttempts] of [
    ["transient success", { status: 503 }, undefined, 2],
    ["HTTP 4xx", { status: 429 }, undefined, 1],
    ...[10062, 10015, 40060, 50027, "InteractionAlreadyReplied", "InteractionNotReplied"].map((code) => [`Discord ${code}`, { code }, undefined, 1] as const),
    ["transient exhausted", { code: "ETIMEDOUT" }, { status: 502, code: "ECONNRESET" }, 2],
  ] as const) await context.test(label, async () => {
    const { runtime, interaction, options, calls, diagnostics } = approvalClick();
    const secret = "fake-credential-in-reply-error";
    const edit = interaction.editReply;
    let attempts = 0;
    interaction.editReply = async (receipt) => {
      await edit(receipt);
      const fields = attempts++ === 0 ? first : second;
      if (fields) throw Object.assign(new Error(secret), { ...fields, url: `https://discord.example/${secret}`, body: secret });
    };
    await handleApprovalButtonInteraction(runtime, interaction, options);
    assert.equal(attempts, expectedAttempts);
    assert.equal(calls.filter(([operation]) => operation === "decision").length, 1);
    assert.deepEqual(calls.filter(([operation]) => operation === "edit"), Array.from({ length: expectedAttempts }, () => ["edit", "已登记批准，事务将继续推进。"]));
    const failure = expectedAttempts === 1 ? first : second;
    assert.deepEqual(diagnostics, failure ? [{ stage: "reply", name: "Error", ...failure }] : []);
    assert.equal(JSON.stringify(diagnostics).includes(secret), false);
  });
});

test("Discord approval retains the decision when cancellation arrives before the first receipt edit", async () => {
  const { runtime, interaction, options, calls, diagnostics } = approvalClick();
  const controller = new AbortController();
  const decision = runtime.discordReply;
  runtime.discordReply = async (...args) => {
    const result = await decision(...args);
    controller.abort();
    return result;
  };
  await handleApprovalButtonInteraction(runtime, interaction, { ...options, signal: controller.signal });
  assert.deepEqual(calls.map(([operation]) => operation), ["defer", "decision"]);
  assert.deepEqual(diagnostics, []);
});

test("aborting the Discord reply backoff prevents retry without replaying the decision", async () => {
  const { runtime, interaction, options, calls, diagnostics } = approvalClick();
  const controller = new AbortController();
  const edit = interaction.editReply;
  const firstEdit = Promise.withResolvers<void>();
  interaction.editReply = async (receipt) => {
    await edit(receipt);
    firstEdit.resolve();
    throw Object.assign(new Error("fake-credential-in-abort"), { status: 503 });
  };
  const handling = handleApprovalButtonInteraction(runtime, interaction, { ...options, signal: controller.signal, retryDelayMs: 10_000 });
  await firstEdit.promise;
  await Promise.resolve();
  controller.abort();
  await handling;
  assert.deepEqual(calls.map(([operation]) => operation), ["defer", "decision", "edit"]);
  assert.deepEqual(diagnostics, [{ stage: "reply", name: "Error", status: 503 }]);
});

test("approval reconciliation preserves review order on a detail failure and skips changed detail on retry", async (context) => {
  const f = fixture(context);
  const { id } = await f.launch(pr);
  const { status, body } = openApproval(f, id, { requestId: "approval", scope: "pr-review", question: "Accept?" });
  assert.equal(status, 200);
  const review = { actor: "61", headSha: head, submittedAt: f.now + 1_000, decision: "approve" as const };
  const details: number[] = [];
  let failFirst = true;
  const firstDetail = pauseRead(context);
  f.approvalReviews = async () => [{ ...review, reviewId: 22 }, { ...review, reviewId: 21 }];
  f.reviewById = async (reviewId) => {
    details.push(reviewId);
    if (reviewId === 22) return review;
    assert.equal(reviewId, 21);
    if (failFirst) {
      await firstDetail.wait();
      throw new Error("temporary detail failure");
    }
    return { ...review, decision: "reject" };
  };
  f.reopen();
  const interval = f.workflow.issue.stageSource.reconcileSeconds * 1000;
  f.advance(interval);
  const ticking = f.runtime.processOnce();
  await firstDetail.started;
  firstDetail.release();
  await ticking;
  assert.deepEqual(details, [21]);
  assert.equal(f.store.approval(body.approvalId)?.receipt, null);
  assert.equal(f.store.approval(body.approvalId)?.version, 1);
  assert.equal(f.store.approval(body.approvalId)?.invalidated, null);
  assert.deepEqual(select(f, "SELECT outcome FROM approval_audit"), []);
  failFirst = false;
  f.advance(interval);
  await f.runtime.processOnce();
  assert.deepEqual(details.slice(1, 3), [21, 22]);
  assert.equal(f.store.approval(body.approvalId)?.receipt?.review?.reviewId, 22);
});

test("approval reconciliation skips a review dismissed during pre-commit lifecycle verification", { timeout: 5000 }, async (context) => {
  const f = fixture(context);
  const { id } = await f.launch(pr);
  const { status, body } = openApproval(f, id, { requestId: "approval", scope: "pr-review", question: "Accept?" });
  assert.equal(status, 200);
  const first = { actor: "61", headSha: head, submittedAt: f.now + 1_000, decision: "approve" as const };
  const second = { ...first, submittedAt: f.now + 2_000, decision: "reject" as const };
  f.approvalReviews = async () => [{ ...first, reviewId: 21 }, { ...second, reviewId: 22 }];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  context.after(() => release.resolve());
  let lifecycleReads = 0;
  f.sameRound = async () => {
    if (++lifecycleReads === 2) {
      started.resolve();
      await release.promise;
    }
    return true;
  };
  let dismissed = false;
  const detailIds: number[] = [];
  f.reviewById = async (reviewId) => {
    detailIds.push(reviewId);
    if (reviewId === 21) return dismissed ? undefined : first;
    assert.equal(reviewId, 22);
    return second;
  };
  f.reopen();
  f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1000);
  const ticking = f.runtime.processOnce();
  await started.promise;
  try {
    assert.equal(f.store.pendingApproval(id)?.approvalId, body.approvalId);
    dismissed = true;
  } finally {
    release.resolve();
    await ticking;
  }
  assert.deepEqual(detailIds.slice(0, 2), [21, 22]);
  const approval = f.store.approval(body.approvalId);
  assert.equal(approval?.version, 2);
  assert.equal(approval?.invalidated, null);
  assert.equal(approval?.receipt?.review?.reviewId, 22);
  assert.equal(approval?.receipt?.decision, "reject");
  assert.deepEqual(select(f, "SELECT outcome, evidence FROM approval_audit"), [
    { outcome: "accepted", evidence: `github-review:${repository.id}:${pr.object.number}:22` },
  ]);
});

test("Discord can win while approval reconciliation reads a review and its queued webhook remains idempotent", { timeout: 5000 }, async (context) => {
  const f = fixture(context);
  const { id } = await f.launch(pr);
  const { status, body } = openApproval(f, id, { requestId: "approval", scope: "pr-review", question: "Accept?" });
  assert.equal(status, 200);
  const review = { actor: "61", headSha: head, submittedAt: f.now + 1_000, decision: "reject" as const };
  f.approvalReviews = async () => [{ ...review, reviewId: 21 }, { ...review, reviewId: 22 }];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  context.after(() => release.resolve());
  const details: number[] = [];
  f.reviewById = async (reviewId) => {
    details.push(reviewId);
    started.resolve();
    await release.promise;
    return review;
  };
  f.reopen();
  f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1000);
  const ticking = f.runtime.processOnce();
  await started.promise;
  try {
    routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId: 21, updatedAt: new Date(review.submittedAt).toISOString() });
    await consume(f);
    assert.equal(select(f, "SELECT count(*) AS n FROM native_action_events")[0].n, 1);
    await f.runtime.discordReply(body.approvalId, 1, actor, { decision: "approve", evidence: "discord-first" });
  } finally {
    release.resolve();
    await ticking;
  }
  assert.deepEqual(details, [21]);
  assert.equal(f.store.approval(body.approvalId)?.version, 2);
  assert.deepEqual(select(f, "SELECT outcome, evidence FROM approval_audit"), [{ outcome: "accepted", evidence: "discord-first" }]);
  await f.runtime.processOnce();
  assert.deepEqual(details, [21, 21]);
  assert.deepEqual(select(f, "SELECT outcome, evidence FROM approval_audit ORDER BY rowid"), [
    { outcome: "accepted", evidence: "discord-first" }, { outcome: "conflict", evidence: `github-review:${repository.id}:${pr.object.number}:21` },
  ]);
  assert.equal(f.store.approval(body.approvalId)?.receipt?.evidence, "discord-first");
  assert.equal(select(f, "SELECT count(*) AS n FROM native_action_events")[0].n, 0);
});

test("polling stops at the suspended read when Discord commits first", async (context) => {
  for (const stage of ["review list", "candidate lifecycle", "dismissed detail", "valid same decision", "valid opposite decision"] as const) {
    await context.test(stage, async (child) => {
      const f = fixture(child);
      const { id } = await f.launch(pr);
      const { status, body } = openApproval(f, id, { requestId: "approval", scope: "pr-review", question: "Accept?" });
      assert.equal(status, 200);
      const first = { actor: "61", headSha: head, submittedAt: f.now + 1_000, decision: "approve" as const };
      const second = { ...first, submittedAt: f.now + 2_000 };
      const paused = pauseRead(child);
      const details: number[] = [];
      let inRound = 0;
      let dismissed = false;
      f.approvalReviews = async () => {
        if (stage === "review list") await paused.wait();
        return [{ ...first, reviewId: 21 }, { ...second, reviewId: 22 }];
      };
      f.sameRound = async () => {
        if (stage === "candidate lifecycle" && ++inRound === 2) await paused.wait();
        return true;
      };
      f.reviewById = async (reviewId) => {
        details.push(reviewId);
        if (reviewId === 22) return second;
        if (stage !== "review list" && stage !== "candidate lifecycle") await paused.wait();
        return dismissed ? undefined : first;
      };
      f.reopen();
      f.probe = "offline";
      f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1000);
      const ticking = f.runtime.processOnce();
      await paused.started;
      const decision = stage === "valid opposite decision" ? "reject" : "approve";
      const expected = { decision, evidence: "discord-first", actor: actor.id, channel: "discord" };
      try {
        assert.deepEqual(await f.runtime.discordReply(body.approvalId, 1, actor, { decision, evidence: expected.evidence }), expected);
        dismissed = stage === "candidate lifecycle" || stage === "dismissed detail";
      } finally {
        paused.release();
        await ticking;
      }
      assert.deepEqual(details, stage === "review list" || stage === "candidate lifecycle" ? [] : [21]);
      assert.deepEqual(f.store.approval(body.approvalId)?.receipt, expected);
      assert.equal(f.store.approval(body.approvalId)?.version, 2);
      assert.equal(f.store.approval(body.approvalId)?.invalidated, null);
      assert.deepEqual(select(f, "SELECT outcome, evidence FROM approval_audit"), [{ outcome: "accepted", evidence: expected.evidence }]);
      assert.deepEqual(select(f, "SELECT key FROM transaction_effects WHERE kind = 'approval-revocation'"), []);
    });
  }
});

test("a lifecycle merge after an open PR read records pr_merged in the tick and Discord paths", async (context) => {
  for (const source of ["polling", "Discord"]) await context.test(source, async (child) => {
    const f = fixture(child);
    const { id } = await f.launch(pr);
    const { status, body } = openApproval(f, id, { requestId: "approval", scope: "work", question: "Accept?" });
    assert.equal(status, 200);
    f.sameRound = async () => {
      f.pr = { ...prState, state: "closed", merged: true, closedAt: new Date(f.now).toISOString() };
      return false;
    };
    const reads = f.reads;
    if (source === "polling") {
      f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1000);
      await f.runtime.processOnce();
    } else {
      await assert.rejects(f.runtime.discordReply(body.approvalId, 1, actor, { decision: "approve", evidence: "discord-click" }), /github_object_changed/);
    }
    assert.equal(f.reads, reads + 2);
    assert.equal(f.store.approval(body.approvalId)?.invalidated, "pr_merged");
    assert.equal(f.store.approval(body.approvalId)?.receipt, null);
  });
});

test("periodic lifecycle invalidation cannot overwrite a concurrent Discord approval", { timeout: 5000 }, async (context) => {
  const f = fixture(context);
  const { id } = await f.launch(pr);
  const { status, body } = openApproval(f, id, { requestId: "approval", scope: "work", question: "Accept?" });
  assert.equal(status, 200);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  context.after(() => release.resolve());
  let lifecycleReads = 0;
  f.sameRound = async () => {
    if (++lifecycleReads > 1) return true;
    started.resolve();
    await release.promise;
    f.pr = { ...prState, state: "closed", merged: true, closedAt: new Date(f.now).toISOString() };
    return false;
  };
  f.probe = "offline";
  f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1000);
  await occupySlots(f, 2);
  const ticking = f.runtime.processOnce();
  await started.promise;
  try {
    await f.runtime.discordReply(body.approvalId, 1, actor, { decision: "approve", evidence: "discord-first" });
    assert.equal(f.store.approval(body.approvalId)?.version, 2);
  } finally {
    release.resolve();
    await ticking;
  }
  assert.equal(f.store.approval(body.approvalId)?.version, 2);
  assert.equal(f.store.approval(body.approvalId)?.invalidated, null);
  assert.equal(f.store.approval(body.approvalId)?.receipt?.evidence, "discord-first");
  assert.deepEqual(select(f, "SELECT kind FROM transaction_effects WHERE kind = 'approval-revocation'"), []);
});

test("an unavailable review list immediately rechecks whether the PR changed or disappeared", async (context) => {
  for (const [scenario, code, expected] of [["unchanged", 404, null], ["unchanged", 410, null],
    ["unavailable", 410, "github_object_changed"], ["merged", 404, "pr_merged"]] as const) {
    await context.test(`${scenario} after ${code}`, async (child) => {
      const f = fixture(child);
      const { id } = await f.launch(pr);
      const { status, body } = openApproval(f, id, { requestId: "approval", scope: "pr-review", question: "Accept?" });
      assert.equal(status, 200);
      const listing = pauseRead(child);
      f.approvalReviews = createGitHubApprovalReviewsReader(async () => {
        await listing.wait();
        return new Response(null, { status: code });
      });
      f.reopen();
      f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1000);
      const reads = f.reads;
      const ticking = f.runtime.processOnce();
      await listing.started;
      try {
        if (scenario === "unavailable") f.beforeObjectRead = () => { throw new GitHubObjectUnavailable(410); };
        if (scenario === "merged") f.pr = { ...prState, state: "closed", merged: true, closedAt: new Date(f.now).toISOString() };
      } finally {
        listing.release();
        await ticking;
      }
      assert.equal(f.reads, reads + 2);
      assert.equal(f.store.approval(body.approvalId)?.invalidated, expected);
      assert.equal(f.store.approval(body.approvalId)?.receipt, null);
      assert.equal(f.store.approval(body.approvalId)?.version, expected ? 2 : 1);
      assert.deepEqual(select(f, "SELECT outcome FROM approval_audit"), []);
    });
  }
});

test("GitHub approval review lists distinguish unavailable objects and temporary HTTP failures", async (context) => {
  const f = fixture(context);
  for (const status of [404, 410, 503]) {
    const reader = createGitHubApprovalReviewsReader(async () => new Response("untrusted body", { status }));
    if (status < 500) assert.equal(await reader(pr, f.workflow), undefined);
    else await assert.rejects(reader(pr, f.workflow), /github_review_read_503/);
  }
});

test("approval revalidates changed SHA, closed rounds, authorized GitHub actor and Stage", async (context) => {
  for (const scenario of ["sha", "closed-round", "unapproved-actor", "merged", "stage"] as const) {
    await context.test(scenario, async (child) => {
      const f = fixture(child);
      const ref = scenario === "stage" ? issue : pr;
      const { id } = await f.launch(ref);
      const receipt = openApproval(f, id, { requestId: "a", scope: ref === issue ? "work" : "pr-review", question: "Proceed?" });
      const approvalId = receipt.body.approvalId as string;
      f.advance(10_000);
      const updatedAt = new Date(f.now).toISOString();
      if (scenario === "sha") f.pr = { ...prState, headSha: "b".repeat(40) };
      if (scenario === "closed-round") f.sameRound = false;
      if (scenario === "unapproved-actor") {
        f.review = { actor: "outside-group", headSha: head, submittedAt: f.now, decision: "approve" };
        routeEvent(f, pr, "pull_request_review", "submitted", { reviewId: 21, headSha: head, updatedAt });
      }
      if (scenario === "merged") {
        f.pr = { ...prState, state: "closed", merged: true, updatedAt, closedAt: updatedAt };
        routeEvent(f, pr, "pull_request", "closed", { headSha: head, updatedAt, closed_at: updatedAt, merged: true });
      }
      if (scenario === "stage") {
        f.issue = { ...issueState, stage: "in-review", updatedAt };
        routeEvent(f, issue, "issues", "edited", { updatedAt });
      }
      if (scenario === "sha" || scenario === "closed-round") {
        const reads = f.reads;
        await assert.rejects(f.runtime.discordReply(approvalId, 1, actor, { decision: "approve", evidence: `discord-${scenario}` }), /github_object_changed/);
        assert.equal(f.reads, reads + (scenario === "closed-round" ? 2 : 1));
      } else {
        await consume(f);
        await f.runtime.processOnce();
      }
      const current = f.store.approval(approvalId)!;
      assert.equal(current.receipt, null);
      if (scenario === "unapproved-actor") assert.equal(current.invalidated, null);
      else assert.equal(current.invalidated, scenario === "merged" ? "pr_merged" : "github_object_changed");
    });
  }
});

test("GitHub native readers require human review identity, the submitted commit, and an unchanged object round", async (context) => {
  const f = fixture(context);
  const review = (type: string, login: string, state = "APPROVED") => ({ id: 3, user: { type, login, id: 61 },
    commit_id: head, submitted_at: time, state });
  const read = (data: unknown, path: string) => async (input: string | URL | Request) => {
    assert.equal(new URL(String(input)).pathname, path);
    return Response.json(data);
  };
  const path = "/repos/sandbox/project/pulls/29/reviews/3";
  for (const data of [review("Bot", "robot"), review("User", "robot[bot]"), review("User", "human", "DISMISSED")]) {
    assert.equal(await createGitHubReviewReader(read(data, path))(pr, f.workflow, 3), undefined);
  }
  assert.deepEqual(await createGitHubReviewReader(read(review("User", "human", "CHANGES_REQUESTED"), path))(pr, f.workflow, 3),
    { actor: "61", headSha: head, submittedAt: Date.parse(time), decision: "reject" });
  const timeline = createGitHubApprovalLifecycleReader(read([{ event: "reopened", created_at: time }], "/repos/sandbox/project/issues/29/timeline"));
  assert.equal(await timeline(pr, f.workflow, Date.parse(time) - 1), false);
  assert.equal(await timeline(pr, f.workflow, Date.parse(time) + 1_000), true);
  for (const status of [404, 410]) {
    const unavailable = createGitHubApprovalLifecycleReader(async () => new Response(null, { status }));
    assert.equal(await unavailable(pr, f.workflow, Date.parse(time)), undefined, `HTTP ${status}`);
  }
  const related = createGitHubRelatedPullRequestReader(read([{ event: "cross-referenced", source: { issue: { number: 29,
    repository_url: "https://api.github.com/repos/sandbox/project", pull_request: {} } } }], "/repos/sandbox/project/issues/12/timeline"));
  assert.equal(await related(issue, 29, f.workflow), true);
  assert.equal(await related(issue, 30, f.workflow), false);
});

test("a competing slot claim during the queued recovery probe prevents launch", async context => {
  const f = fixture(context);
  const { id } = await f.launch();
  f.probe = { exitCode: 1 };
  await f.runtime.processOnce();
  await occupySlots(f, 1);
  const before = f.store.transaction(id)!;
  f.advance(5_000);
  // For a resumable exit, checking session existence is an asynchronous boundary before the claim.
  let probes = 0;
  f.session = async () => {
    probes++;
    assert.equal(counted(f), 1);
    await occupySlots(f, 1);
    return true;
  };
  await f.runtime.processOnce();
  assert.equal(probes, 1);
  assert.equal(counted(f), 2);
  assert.equal(f.launches.length, 1);
  const queued = f.store.transaction(id)!;
  assert.equal(queued.status, "queued");
  assert.equal(queued.version, before.version);
  assert.equal(queued.generation, before.generation);
  assert.equal(queued.terminal, before.terminal);
  assert.equal(queued.piSession, before.piSession);
  assert.deepEqual(f.store.unresolvedEffects(id), []);
});

test("a failing exit write rolls back its receipt, lease and deferral together", async (context) => {
  const f = fixture(context);
  const { id } = await f.launch();
  const prepared = f.store.transaction(id)!;
  const lease = f.store.lease(prepared)!;
  f.bus.store.db.exec(`CREATE TRIGGER reject_exit_receipt BEFORE UPDATE ON transaction_effects
    WHEN NEW.kind = 'runner-crash' BEGIN SELECT RAISE(ABORT, 'injected_write_failure'); END`);
  f.probe = { exitCode: 1 };
  await f.runtime.processOnce();
  f.bus.store.db.exec("DROP TRIGGER reject_exit_receipt");
  assert.equal(select(f, "SELECT count(*) AS n FROM transaction_effects WHERE kind = 'runner-crash'")[0].n, 0);
  const current = f.store.transaction(id)!;
  assert.equal(current.status, "running");
  assert.equal(current.nextProbe, prepared.nextProbe);
  const kept = f.store.lease(current)!;
  assert.deepEqual({ counts_slot: kept.counts_slot, lease_until: kept.lease_until },
    { counts_slot: lease.counts_slot, lease_until: lease.lease_until });
});

test("a failure writing nextProbe rolls back an already-written exit receipt and lease downgrade", async (context) => {
  const f = fixture(context);
  const { id } = await f.launch();
  const tx = f.store.transaction(id)!;
  const lease = f.store.lease(tx)!;
  assert.equal(lease.counts_slot, 1);
  const before = recoveryState(f, id);
  f.bus.store.db.exec(`CREATE TRIGGER reject_exit_deferral BEFORE UPDATE OF nextProbe ON transactions
    WHEN NEW.nextProbe > OLD.nextProbe BEGIN
      SELECT CASE WHEN EXISTS (SELECT 1 FROM transaction_effects WHERE transactionId = NEW.transactionId
        AND kind = 'runner-crash' AND json_extract(receipt, '$.exitCode') = 66)
        AND EXISTS (SELECT 1 FROM transaction_leases WHERE transactionId = NEW.transactionId AND counts_slot = 0)
      THEN RAISE(ABORT, 'injected_deferral_failure') ELSE RAISE(ABORT, 'exit_writes_not_visible') END;
    END`);
  assert.throws(() => f.store.recordRunnerExit(tx, lease.owner, 66), { message: "injected_deferral_failure" });
  assert.deepEqual(recoveryState(f, id), before);
  assert.equal(f.store.recordedRunnerExit(tx), undefined);
  assert.equal(counted(f), 1);
});

test("runner PATH requires a trusted directory owner and limits group write access to privileged groups", () => {
  const uid = 501;
  const directory = { isDirectory: () => true, uid, gid: 20, mode: 0o755 };

  assert.equal(isTrustedPathDirectory(directory, uid, "darwin"), true);
  assert.equal(isTrustedPathDirectory({ ...directory, mode: 0o700 }, uid, "darwin"), true);
  for (const mode of [0o777, 0o1777, 0o757]) {
    for (const gid of [0, 20, 80]) {
      assert.equal(isTrustedPathDirectory({ ...directory, uid: 0, gid, mode }, uid, "darwin"), false,
        `world-writable directory with mode ${mode.toString(8)} and gid ${gid}`);
    }
  }

  const groupWritable = { ...directory, mode: 0o775 };
  assert.equal(isTrustedPathDirectory({ ...groupWritable, gid: 0 }, uid, "darwin"), true);
  assert.equal(isTrustedPathDirectory({ ...groupWritable, gid: 0 }, uid, "linux"), true);
  assert.equal(isTrustedPathDirectory({ ...groupWritable, gid: 80 }, uid, "darwin"), true);
  assert.equal(isTrustedPathDirectory({ ...groupWritable, gid: 80 }, uid, "linux"), false);
  assert.equal(isTrustedPathDirectory(groupWritable, uid, "darwin"), false);
  assert.equal(isTrustedPathDirectory({ ...groupWritable, gid: 1000 }, uid, "linux"), false);
  assert.equal(isTrustedPathDirectory({ ...directory, uid: 502 }, uid, "darwin"), false);
  assert.equal(isTrustedPathDirectory({ ...groupWritable, uid: 502, gid: 80 }, uid, "darwin"), false);
  assert.equal(isTrustedPathDirectory({ ...directory, isDirectory: () => false }, uid, "darwin"), false);
  assert.equal(isTrustedPathDirectory({ ...directory, uid: 0 }, undefined, "darwin"), true);
  assert.equal(isTrustedPathDirectory(directory, undefined, "darwin"), false);
});

test("hc cleanup verifies live and finished terminals before touching them", { timeout: 30_000 }, async (context) => {
  const f = fixture(context);
  const hc = fakeCleanupHc(f.folder);
  const { cleanup, find } = openHcRunner(f.folder, 10_000, hc.bin);
  const workspace = f.folder;
  const target = { terminal: "t123", terminalName: "durable-primary", terminalCreatedMs: 123, workspace };
  const live = { address: target.terminal, name: target.terminalName, cwd: workspace, state: "live", created_ms: 123 } as const;
  assert.deepEqual(await cleanup({ ...target, terminal: "--all" }, "close"), { status: "skipped" });
  assert.deepEqual(await cleanup({ ...target, terminal: "t123\n" }, "close"), { status: "skipped" });
  assert.deepEqual(await cleanup({ ...target, terminalName: "external" }, "close"), { status: "skipped" });
  assert.deepEqual(hc.commands(), []);
  hc.set([{ ...live, created_ms: Number.MAX_SAFE_INTEGER + 1 }]);
  assert.equal((await find(target.terminalName) as { createdMs?: number }).createdMs, undefined);
  hc.set([live]);
  assert.deepEqual(await find(target.terminalName), { terminal: target.terminal, createdMs: 123 });
  assert.deepEqual(await cleanup(target, "remove-finished"), { status: "skipped" });
  hc.set([{ ...live, state: "finished" }]);
  assert.equal(await find(target.terminalName), "absent");
  assert.equal(await find(target.terminalName, undefined, "/another/repo"), "absent");
  assert.deepEqual(await find(target.terminalName, undefined, workspace), { terminal: target.terminal, createdMs: 123 });
  for (const entry of [
    { ...live, name: "durable-mismatch" }, { ...live, cwd: "/another/repo" }, { ...live, name: "external" },
    { ...live, cwd: undefined }, { ...live, cwd: "" }, { ...live, created_ms: 124 },
    { ...live, state: "finished" as const, name: "external" }, { ...live, state: "finished" as const, cwd: undefined },
    { ...live, state: "finished" as const, name: undefined, created_ms: 124 },
    { ...live, state: "finished" as const, name: undefined, created_ms: undefined },
  ]) {
    hc.set([entry]);
    assert.deepEqual(await cleanup(target, "close"), { status: "skipped" });
  }
  for (const entry of [
    { ...live, name: "external" }, { ...live, cwd: undefined }, { ...live, state: "finished" as const, name: undefined },
    { ...live, state: "finished" as const, name: "external" },
  ]) {
    hc.set([entry]);
    assert.deepEqual(await cleanup({ ...target, terminalName: null }, "close"), { status: "skipped" });
  }
  hc.set([{ ...live, name: undefined, state: "finished" }]);
  assert.deepEqual(await cleanup({ ...target, terminalCreatedMs: null }, "close"), { status: "skipped" });
  assert.deepEqual(await cleanup({ ...target, terminalCreatedMs: null, terminalName: null }, "close"), { status: "skipped" });
  assert.ok(hc.commands().every(([command]) => command === "ls"));

  hc.set([live]);
  assert.deepEqual(await cleanup(target, "close"), { status: "killed", observedName: "durable-primary" });
  assert.deepEqual(hc.read(), [{ address: target.terminal, cwd: workspace, state: "finished", created_ms: 123 }]);
  assert.deepEqual(await cleanup(target, "close"), { status: "removed" });
  assert.deepEqual(await cleanup(target, "close"), { status: "removed" });
  hc.set([{ ...live, state: "finished", name: undefined }]);
  assert.deepEqual(await cleanup(target, "remove-finished"), { status: "removed" });
  hc.set([{ ...live, name: "durable-review" }]);
  const auxiliary = { ...target, terminalName: null, terminalCreatedMs: null };
  const result = await cleanup(auxiliary, "close");
  assert.deepEqual(result, { status: "killed", observedName: "durable-review" });
  assert.deepEqual(await cleanup(auxiliary, "close"), { status: "skipped" });
  assert.deepEqual(await cleanup({ ...auxiliary, terminalName: "durable-review", terminalCreatedMs: 123 }, "close"), { status: "removed" });
  assert.deepEqual(hc.commands().filter(([command]) => command !== "ls"), [
    ["kill", "t123"], ["rm", "t123"], ["rm", "t123"], ["kill", "t123"], ["rm", "t123"],
  ]);
});

function cleanupFixture(context: TestContext, useHcProbe = false, adapt?: (runner: DurableRunner) => DurableRunner, isolatedGit = false) {
  let hc: ReturnType<typeof fakeCleanupHc>;
  let launched = 0;
  const f = fixture(context, isolatedGit, (folder, fallback) => {
    hc ??= fakeCleanupHc(folder);
    const runner = openHcRunner(folder, 10_000, hc.bin);
    const adapter: DurableRunner = { ...fallback, cleanup: runner.cleanup, identify: runner.identify,
      hasTerminalAtWorkspace: runner.hasTerminalAtWorkspace, inspect: useHcProbe ? runner.inspect : fallback.inspect,
      async start(input) {
        await fallback.start(input);
        const terminal = `t${++launched}`;
        const createdMs = 1_000 + launched;
        hc.set([...hc.read(), { address: terminal, name: input.name, cwd: input.tx.workspace, state: "live", created_ms: createdMs }]);
        return { terminal, createdMs };
      },
    };
    return adapt?.(adapter) ?? adapter;
  });
  return { f, hc: hc! };
}

test("Herdr workspace occupancy covers child directories and fails closed for an unresolved live cwd", async (context) => {
  const f = fixture(context);
  const hc = fakeCleanupHc(f.folder);
  const { hasTerminalAtWorkspace } = openHcRunner(f.folder, 10_000, hc.bin);
  const workspace = join(f.folder, "workspace");
  const child = join(workspace, "child");
  const sibling = join(f.folder, "workspace-sibling");
  const alias = join(f.folder, "workspace-alias");
  mkdirSync(child, { recursive: true });
  mkdirSync(sibling);
  symlinkSync(workspace, alias);
  for (const state of ["live", "finished"] as const) {
    hc.set([{ address: "t1", state, cwd: `${workspace}/child/../child` }]);
    assert.equal(await hasTerminalAtWorkspace(workspace), "occupied");
    hc.set([{ address: "t1", state, cwd: join(alias, "child") }]);
    assert.equal(await hasTerminalAtWorkspace(workspace), "occupied");
  }
  hc.set([{ address: "t1", state: "live", cwd: sibling }]);
  assert.equal(await hasTerminalAtWorkspace(workspace), "clear");
  hc.set([{ address: "t1", state: "live", cwd: alias }]);
  rmSync(alias);
  assert.equal(await hasTerminalAtWorkspace(workspace), "unavailable");
  hc.set([{ address: "t1", state: "finished", cwd: alias }]);
  assert.equal(await hasTerminalAtWorkspace(workspace), "clear");
  hc.set([{ address: "t1", state: "live", cwd: join(workspace, "removed-child") }]);
  assert.equal(await hasTerminalAtWorkspace(workspace), "occupied");
});

test("the crash receipt survives finished-terminal cleanup and still drives recovery", { timeout: 30_000 }, async (context) => {
  const { f, hc } = cleanupFixture(context, true);
  const { id } = await f.launch();
  const tx = f.store.transaction(id)!;
  hc.set([{ address: "t1", cwd: f.folder, state: "finished", exit_code: 66, created_ms: 1_001 }]);
  await f.runtime.processOnce();
  assert.deepEqual(cleanupQueue(f).map(({ terminal, terminalName, mode, reason }) => [terminal, terminalName, mode, reason]),
    [["t1", tx.terminalName, "remove-finished", "runner-exit"]]);
  await eventually(() => cleanupQueue(f).length === 0, "finished crashed terminal was removed");
  assert.deepEqual(hc.read(), []);
  const receipt = { exitCode: 66, generation: tx.generation, version: tx.version, terminal: tx.terminal, consecutiveCrashes: 1 };
  assert.deepEqual(f.store.recordedRunnerExit(f.store.transaction(id)!), receipt);
  assert.equal(f.store.transaction(id)?.nextProbe, f.now + 5_000);
  f.advance(5_000);
  await f.runtime.processOnce();
  assert.equal(f.launches[1].resume, false, "a persisted exit 66 requires a fresh Pi session");
  assert.equal(f.store.transaction(id)?.generation, tx.generation + 1);
  assert.deepEqual(f.store.recordedRunnerExit(tx), receipt);
  await eventually(() => cleanupQueue(f).length === 0, "handoff accepted the already-removed terminal");
  assert.deepEqual(hc.commands().filter(([command]) => command !== "ls"), [["rm", "t1"]]);
});

test("failed fake hc mutations back off and races with disappearing targets are idempotent", async (context) => {
  const { f, hc } = cleanupFixture(context);
  const { id } = await f.launch();
  const warn = context.mock.method(console, "warn", () => {});
  f.store.phase(f.store.transaction(id)!, "done", "completed", "Done", null, null);
  hc.direct("kill", { fail: true });
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f)[0]?.attempts === 1, "unchanged live terminal was rescheduled");
  assert.equal(cleanupQueue(f)[0].next_attempt_at, f.now + 2_000);
  assert.equal(hc.read()[0].state, "live");
  hc.set(hc.read().map((entry) => ({ ...entry, name: undefined, state: "finished" })));
  hc.direct("rm", { fail: true });
  f.advance(2_000);
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f)[0]?.attempts === 2, "unchanged finished record was rescheduled");
  assert.equal(cleanupQueue(f)[0].next_attempt_at, f.now + 4_000);
  hc.direct("rm", { fail: true, vanish: true });
  f.advance(4_000);
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f).length === 0, "failed rm with an absent re-list was accepted");
  assert.equal(warn.mock.callCount(), 2);
  const runner = openHcRunner(f.folder, 10_000, hc.bin);
  const target = { terminal: "t1", terminalName: "durable-test", terminalCreatedMs: 2_001, workspace: f.folder };
  hc.set([{ address: "t1", name: "durable-test", created_ms: 2_001, cwd: f.folder, state: "live" }]);
  hc.direct("kill", { fail: true, vanish: true });
  assert.deepEqual(await runner.cleanup(target, "close"), { status: "removed" });
});

test("an already closed object settles late card receipts without retaining the narrative", t => {
  const f = fixture(t);
  f.store.observePresentationObject(issue, "closed");
  const notice = { kind: "phase-handoff", lifecycle: "open", disposition: "action", badge: "待你实操", summary: "待处理。",
    presentedBody: "仍在等待。", object: objectMeta(issue) };
  f.store.upsertPresentationSlot({ slot_key: "late", thread_id: "parent-channel", channel_id: "parent-channel", message_id: "message-1",
    disposition: "action", digest: "late", update_count: 1, format_version: "v2", last_notice_json: JSON.stringify(notice),
    created_at: 1, updated_at: 1 });
  const slot = f.store.getPresentationSlot("late")!;
  assert.equal(slot.pending_sync, 1);
  const saved = JSON.parse(slot.last_notice_json);
  assert.equal(saved.lifecycle, "resolved");
  assert.equal(saved.presentedBody, undefined);
});

test("approval reconciliation backoff persists across restarts at the same clock and upgrades legacy approvals idempotently", async (context) => {
  const f = fixture(context);
  const { id } = await f.launch(pr);
  const { body } = openApproval(f, id, { requestId: "approval", scope: "pr-review", question: "Accept?" });
  let calls = 0;
  f.approvalReviews = async () => { calls++; throw new Error("HTTP 503"); };
  f.reopen();
  f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1000);
  await f.runtime.processOnce();
  for (let i = 0; i < 3; i++) {
    f.reopen();
    f.approvalReviews = async () => { calls++; throw new Error("HTTP 503"); };
    await f.runtime.processOnce();
  }
  assert.equal(calls, 1);
  assert.equal(f.store.approval(body.approvalId)?.receipt, null);

  // Legacy approvals table without reconcile_next_attempt_at / reconcile_retry_count upgrades idempotently
  const dir = mkdtempSync(join(tmpdir(), "approval-upgrade-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacyPath = join(dir, "events.sqlite3");
  const es1 = new EventStore(legacyPath, "fixture");
  es1.close();
  const raw = new DatabaseSync(legacyPath);
  raw.exec("DROP TABLE IF EXISTS approvals;");
  raw.exec(`CREATE TABLE approvals (
    approvalId TEXT PRIMARY KEY, transactionId TEXT NOT NULL, generation INTEGER NOT NULL,
    version INTEGER NOT NULL, scope TEXT NOT NULL, question TEXT NOT NULL,
    approverGroup TEXT NOT NULL, fingerprint TEXT NOT NULL, requestedAt INTEGER NOT NULL,
    receipt TEXT, invalidated TEXT, consumed_at INTEGER
  ) STRICT;`);
  raw.close();
  for (let open = 0; open < 2; open++) {
    const es = new EventStore(legacyPath, "fixture");
    try {
      new DurableStore(es);
      const cols = es.db.prepare("PRAGMA table_info(approvals)").all().map(({ name }) => name);
      assert.ok(cols.includes("reconcile_next_attempt_at"));
      assert.ok(cols.includes("reconcile_retry_count"));
    } finally {
      es.close();
    }
  }
});

function fakeCleanupHc(folder: string) {
  const bin = join(folder, "fake-cleanup-hc");
  const state = `${bin}.json`;
  const log = `${bin}.log`;
  writeFileSync(log, "");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const [command, ...args] = process.argv.slice(2);
const file = process.argv[1];
fs.appendFileSync(file + '.log', JSON.stringify([command, ...args]) + '\\n');
const terminals = JSON.parse(fs.readFileSync(file + '.json', 'utf8'));
const directiveFile = file + '.' + command + '.json';
const directive = fs.existsSync(directiveFile) ? JSON.parse(fs.readFileSync(directiveFile, 'utf8')) : {};
if (directive.gated) {
  fs.unlinkSync(directiveFile);
  const lock = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(file + '.' + command + '.release')) Atomics.wait(lock, 0, 0, 10);
  fs.unlinkSync(file + '.' + command + '.release');
}
if (directive.fail) {
  if (directive.vanish) fs.writeFileSync(file + '.json', JSON.stringify(terminals.filter((entry) => entry.address !== args[0])));
  process.exit(1);
}
if (command === 'ls' && args.join(' ') === '--all --json') {
  if (directive.hideFinishedOnce) {
    fs.unlinkSync(directiveFile);
    console.log(JSON.stringify({ terminals: terminals.filter(entry => entry.state !== 'finished'),
      hidden_finished: terminals.filter(entry => entry.state === 'finished').length }));
  } else console.log(JSON.stringify({ terminals }));
} else if (command === 'run' && directive.finished) {
  const [node, ...childArgs] = args.slice(args.indexOf('--') + 1);
  const { status } = require('node:child_process').spawnSync(node, childArgs, {
    env: { ...process.env, HC_TERMINAL_ID: directive.withReceipt ? directive.finished.address : '' },
  });
  if (status !== directive.finished.exit_code) throw new Error('unexpected child exit');
  if (!directive.delayVisibility) fs.writeFileSync(file + '.json', JSON.stringify([...terminals, directive.finished]));
  if (directive.withReceipt) process.exit(1);
  console.log('invalid launch response');
} else {
  const index = terminals.findIndex((entry) => entry.address === args[0]);
  const entry = terminals[index];
  if (args.length !== 1 || !entry) process.exit(1);
  if (command === 'kill' && entry.state === 'live') {
    entry.state = 'finished';
    delete entry.name;
  } else if (command === 'rm' && entry.state === 'finished') {
    terminals.splice(index, 1);
  } else process.exit(2);
  fs.writeFileSync(file + '.json', JSON.stringify(terminals));
}
`, { mode: 0o700 });
  type FakeTerminal = { address: string; cwd?: string; name?: string; state: "live" | "finished"; exit_code?: number; created_ms?: number };
  const set = (terminals: FakeTerminal[]) => writeFileSync(state, JSON.stringify(terminals));
  set([]);
  return { bin, set, read: () => JSON.parse(readFileSync(state, "utf8")) as FakeTerminal[],
    direct: (command: string, directive: { fail?: boolean; vanish?: boolean; gated?: boolean; hideFinishedOnce?: boolean }) =>
      writeFileSync(`${bin}.${command}.json`, JSON.stringify(directive)),
    loseLaunchAcknowledgement: (finished: FakeTerminal, withReceipt: boolean, delayVisibility = false) =>
      writeFileSync(`${bin}.run.json`, JSON.stringify({ finished, withReceipt, delayVisibility })),
    release: (command: string) => writeFileSync(`${bin}.${command}.release`, ""),
    commands: (): string[][] => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}
