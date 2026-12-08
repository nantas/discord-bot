import { parseLocalHerdrInventory } from "./herdr_inventory.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { dialogueDispatch, dialogueDispatchTools } from "./dialogue_dispatch.ts";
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
import { openDurableCallbacks } from "./durable_callbacks.ts";
import { approvalButtonDiagnostic, approvalButtons, approvalReceipt, createDurablePresentation, handleApprovalButtonInteraction, handleNoticeDetailInteraction, handleApprovalModalButton, handleApprovalModalSubmit, handleInboxCommandInteraction, approvalFailure, renderNoticePayload, parseApprovalButton, resolveReplyTargetContext, type DiscordPresentationPort } from "./durable_discord.ts";
import { formatHandoffFallback, parseHandoff, projectHandoffContext, type Handoff } from "./durable_handoff.ts";
import { noticeDisposition, objectMeta } from "./durable_notice.ts";
import { isTrustedPathDirectory, openHcRunner, type DurableRunner, type RunnerLaunch, type RunnerProbe, type RunnerStart } from "./durable_runner.ts";
import { DurableRuntime, type DurablePresentation } from "./durable_runtime.ts";
import { DurableError, DurableStore, type PhaseHandoffRecord } from "./durable_store.ts";
import { gitWorktrees, type WorktreeProvider } from "./durable_worktree.ts";
import { EventBus } from "./event_bus.ts";
import { GitHubObjectUnavailable, createGitHubApprovalLifecycleReader, createGitHubApprovalReviewsReader, createGitHubRelatedPullRequestReader, createGitHubReviewReader, createReviewPublicationReconciler, type ReadApprovalReviews, type ReadGitHubReview, type ReconcileReviewPublication } from "./event_github.ts";
import type { SequencedEvent } from "./event_relay.ts";
import { eventIdentity, freezeEnvelope, routeIssue, stableKey, type IssueState, type ObjectRef, type PullRequestState, type Workflow } from "./event_router.ts";
import { EventStore, type Delivery, type RouteIntent } from "./event_store.ts";
import { createPreviewSecretCache, type NativeConfig } from "./native_config.ts";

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
  const doc = readFileSync(new URL("./docs/architecture/workflow-config-schema.md", import.meta.url), "utf8");
  const { baseBranch: _deploymentBase, trustProjectResources: _deploymentTrust, ...example } = JSON.parse([...doc.matchAll(/```json\n([\s\S]+?)\n```/g)].at(-1)![1]);
  const workflow = { ...example, repository: repository.fullName, repoRoot,
    entrySkill: realpathSync("prompts/durable-dispatch.md"), configRevision: "fixture-revision" } as Workflow;
  workflow.issue.fallback.draft = "CONSULT";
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
  let related = false;
  let review: Awaited<ReturnType<ReadGitHubReview>>;
  let readApprovalReviews: ReadApprovalReviews | undefined;
  let beforeObjectRead: ((ref: ObjectRef) => void) | undefined;
  let reads = 0;
  let failReview = false;
  let failSend = false;
  let reviewReadCount = 0;
  let publishedReview = true;
  let reconcilePublication: ReconcileReviewPublication = async () => "unknown";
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
    async send(terminal, text) {
      messages.push({ terminal, message: JSON.parse(text) });
      if (failSend) { failSend = false; throw new Error("lost_send_receipt"); }
    },
  };
  const presentation: DurablePresentation = {
    notify: async () => {}, approval: async (_, approval) => { approvals.push(approval.approvalId); },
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
      onObjectEvent: (...args) => runtime.queueGitHubEvent(...args),
      dispatch: (...args) => runtime.dispatch(...args), sendDelivery: (...args) => runtime.deliver(...args) }, () => now);
    const store = new DurableStore(bus.store, { now: () => now, leaseMs });
    runtime = new DurableRuntime({ bus, store, config, runner: runnerAdapter?.(folder, runner) ?? runner, readObject, readApprovalReviews,
      readRepositoryId: async () => repository.id,
      readLifecycle: async () => typeof sameRound === "function" ? sameRound() : sameRound, readRelated: async () => related,
      readPublishedReview: async () => publishedReview, reconcileReviewPublication: (...args) => reconcilePublication(...args), readReview: async (_ref, _workflow, reviewId) => {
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
  function intent(ref: ObjectRef = issue, serial = "dispatch-1"): RouteIntent {
    const state = ref.object.kind === "issue" ? liveIssue : livePr;
    const pointer = { ...ref, event: ref.object.kind === "issue" ? "issues" : "pull_request", action: "opened", deliveryId: serial, receivedAt: time };
    const event = { ...eventIdentity(pointer, state, 1), eventKey: serial };
    const decision = state.kind === "issue" ? routeIssue(workflow, state) : {
      action: "REVIEW" as const, description: workflow.actions.REVIEW, route: { configRevision: workflow.configRevision },
    };
    const envelope = freezeEnvelope(workflow, ref, state, event, decision)!;
    return { ref, state, pointer, event, envelope, decision, requestId: envelope.requestId };
  }
  return { get bus() { return bus; }, get runtime() { return runtime; }, get store() { return runtime.store; }, get reads() { return reads; },
    get now() { return now; }, get reviewReads() { return reviewReadCount; }, path, config, workflow, folder, launches, messages, blockers, approvals, events, acknowledged,
    reopen, intent, advance: (ms: number) => { now += ms; }, set issue(state: IssueState) { liveIssue = state; },
    set pr(state: PullRequestState) { livePr = state; }, set lease(ms: number) { leaseMs = ms; },
    set sameRound(value: typeof sameRound) { sameRound = value; }, set related(value: boolean) { related = value; }, set review(value: typeof review) { review = value; },
    set reviewById(value: typeof reviewById) { reviewById = value; }, set failReview(value: boolean) { failReview = value; },
    set reconcilePublication(value: ReconcileReviewPublication) { reconcilePublication = value; },
    set beforeObjectRead(value: typeof beforeObjectRead) { beforeObjectRead = value; },
    set approvalReviews(value: ReadApprovalReviews) { readApprovalReviews = value; },
    set failSend(value: boolean) { failSend = value; }, set publishedReview(value: boolean) { publishedReview = value; },
    set reviewRead(value: typeof reviewRead) { reviewRead = value; }, set probe(value: RunnerProbe) { probe = value; },
    set session(value: typeof session) { session = value; }, set startResult(value: RunnerStart | undefined) { startResult = value; },
    async launch(ref?: ObjectRef, serial?: string) {
      const dispatch = intent(ref, serial);
      await runtime.dispatch(dispatch, workflow);
      await runtime.processOnce();
      const id = dispatch.envelope!.transactionId;
      return { id, token: launches.at(-1)!.token };
    },
  };
}

type Fixture = ReturnType<typeof fixture>;
async function approveRecovery(f: Fixture, transactionId: string) {
  const proposal = f.runtime.proposeRecovery(transactionId, [f.workflow.repository], "Verified the external effect");
  await f.runtime.discordReply(proposal.approvalId, proposal.version, actor, { decision: "approve", evidence: "discord-interaction:7001" });
  return proposal.approvalId;
}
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
    const intent = f.intent({ repository, object: { kind: "issue", number } }, `peer-${number}`);
    await f.runtime.dispatch(intent, f.workflow);
    const peerId = intent.envelope!.transactionId;
    const peer = f.store.transaction(peerId)!;
    assert.equal(f.store.claim(peer, "peer-owner"), true);
    f.store.deferProbe(f.store.transaction(peerId)!, "peer-owner", f.now + 300_000);
    peers.push(peerId);
  }
  assert.equal(counted(f), prior + count);
  return peers;
}
async function parkedApproval(f: Fixture, context: TestContext) {
  const post = await http(context, f);
  const { id, token } = await f.launch();
  assert.equal((await post("approvals", id, token, { requestId: "approval", scope: "work", question: "Proceed?" })).status, 200);
  const tx = f.store.transaction(id)!;
  assert.equal(tx.status, "waiting-approval");
  assert.equal(f.store.lease(tx)?.counts_slot, 0);
  return { id, token, post, tx };
}
function recoveryState(f: Fixture, id: string) {
  return {
    transaction: f.store.transaction(id),
    leases: select(f, "SELECT * FROM transaction_leases WHERE transactionId = ?", id),
    effects: select(f, "SELECT * FROM transaction_effects WHERE transactionId = ? ORDER BY rowid", id),
    capabilities: select(f, "SELECT * FROM transaction_capabilities WHERE transactionId = ? ORDER BY generation, role, sessionId", id),
  };
}
async function http(context: TestContext, f: Fixture) {
  const server = await openDurableCallbacks(f.runtime, { port: 0 });
  context.after(server.close);
  return async (scope: string, id: string, token: string, data: object = {}, headers: Record<string, string> = {}) => {
    const { transactionId, sessionId, role, generation } = f.store.transaction(id)!;
    const response = await fetch(`${server.url}/v1/callbacks/${scope}`, { method: "POST", headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json", ...headers,
    }, body: JSON.stringify({ transactionId, sessionId, role, generation, ...data }) });
    return { status: response.status, body: await response.json() };
  };
}

function routeEvent(f: Fixture, ref: ObjectRef, event: string, action: string, extra: Partial<SequencedEvent> = {}) {
  const sequence = f.events.length + 1;
  f.events.push({ ...ref, sequence, deliveryId: `github-delivery-${sequence}`, receivedAt: new Date(f.now).toISOString(), event, action, ...extra });
}
async function consume(f: Fixture) { await f.bus.pullOnce(0); await f.bus.processOnce(); }

test("reconciliation samples Herdr once per tick and closes stalled runners without nudging", async context => {
  for (const [status, grace, reason] of [["done", 60_000, "runner_unclosed_turn"], ["idle", 60_000, "runner_unclosed_turn"],
    ["blocked", 30_000, "runner_blocked"], ["working", 3_600_000, "runner_progress_timeout"]] as const) {
    await context.test(status, async child => {
      let lists = 0;
      let tails = 0;
      let activeChildren = status === "done" ? 1 : 0;
      const f = fixture(child, false, (_, runner) => ({ ...runner,
        async listInventory() { lists++; return { complete: true, terminals: [], remoteCount: 0 }; },
        inspectFromInventory() { return { state: "live", hcStatus: status, activeChildren, recentFinishedChildren: [] }; },
        async readTail() { tails++; return "Last sanitized runner output"; },
      }));
      const { id, token } = await f.launch();
      await f.launch(pr, "peer-inventory");
      const post = await http(child, f);
      const firstLists = lists;
      await f.runtime.processOnce();
      assert.equal(lists, firstLists + 1, "one inventory for both running transactions");
      let tx = f.store.transaction(id)!;
      if (activeChildren) {
        assert.equal(tx.stalledSince, null);
        f.advance(60_000);
        await f.runtime.processOnce();
        assert.equal(f.store.transaction(id)?.status, "running");
        activeChildren = 0;
        await f.runtime.processOnce();
        tx = f.store.transaction(id)!;
        assert.equal(tx.stalledSince, f.now);
      }
      const observed = select(f, "SELECT hc_observed_at FROM transactions WHERE transactionId = ?", id);
      const lease = f.store.lease(tx)!;
      f.advance(grace - 1);
      assert.equal((await post("heartbeat", id, token, { requestId: "keep-alive" })).body.directive, "continue");
      await f.runtime.processOnce();
      assert.equal(f.store.transaction(id)?.status, "running");
      assert.equal(f.store.transaction(id)?.lastProgressAt, tx.lastProgressAt);
      assert.deepEqual(select(f, "SELECT hc_observed_at FROM transactions WHERE transactionId = ?", id), observed);
      assert.ok(f.store.lease(tx)!.lease_until > lease.lease_until);
      f.advance(1);
      await f.runtime.processOnce();
      const blocked = f.store.transaction(id)!;
      assert.equal(blocked.status, "waiting-human");
      assert.equal(blocked.waitingReason, reason);
      assert.equal(f.store.lease(blocked)?.counts_slot, 0);
      assert.equal(cleanupQueue(f).find(({ transactionId }) => transactionId === id)?.mode, "close");
      assert.deepEqual(f.messages, []);
      if (reason === "runner_unclosed_turn") {
        assert.match(blocked.summary, /Last sanitized runner output/);
        assert.ok(tails >= 1);
      } else assert.equal(tails, 0);
    });
  }
});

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

test("bound runners halt at the global progress deadline during persistent Herdr inventory loss", async context => {
  for (const failure of ["unavailable", "incomplete"] as const) await context.test(failure, async child => {
    const f = fixture(child, false, (_, runner) => ({ ...runner,
      async listInventory() { return failure === "unavailable" ? "unavailable" : { complete: false, terminals: [], remoteCount: 0 }; },
      inspectFromInventory(_tx, inventory) {
        assert.deepEqual(inventory, { complete: false, terminals: [], remoteCount: 0 });
        return { state: "missing", inventoryComplete: false };
      },
    }));
    f.lease = 3_700_000;
    f.reopen();
    const { id, token } = await f.launch();
    const post = await http(child, f);
    await f.runtime.processOnce();
    assert.equal(f.store.transaction(id)?.status, "running");
    f.advance(3_599_999);
    await f.runtime.processOnce();
    const running = f.store.transaction(id)!;
    assert.equal(running.status, "running");
    assert.equal(running.lastProgressAt, f.now - 3_599_999);
    // A launcher's heartbeat can keep the slot occupied while Herdr is down.
    assert.equal((await post("heartbeat", id, token, { requestId: "outage-heartbeat" })).body.directive, "continue");
    assert.equal(counted(f), 1);
    f.advance(1);
    await f.runtime.processOnce();
    assert.equal(f.store.transaction(id)?.status, "waiting-human");
    assert.equal(f.store.transaction(id)?.waitingReason, "runner_progress_timeout");
    assert.equal(counted(f), 0);
    assert.equal(cleanupQueue(f).find(row => row.transactionId === id)?.mode, "close");
  });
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

test("a pre-lifecycle queued launch survives a Herdr outage and reconciles only confirmed observations", async context => {
  for (const terminalAppears of [true, false]) await context.test(terminalAppears ? "found" : "absent", async child => {
    const pendingName = "durable-legacy-worker";
    let result: RunnerStart | "absent" = "unavailable";
    let finds = 0;
    const f = fixture(child, false, (_, runner) => ({ ...runner,
      async find(name, _signal, workspace) {
        finds++;
        assert.equal(name, pendingName);
        assert.equal(workspace, f.folder);
        return result;
      },
    }));
    const dispatch = f.intent();
    const { transactionId: id } = dispatch.envelope!;
    await f.runtime.dispatch(dispatch, f.workflow);
    const key = stableKey("legacy-pending-launch", id);
    assert.ok(f.store.beginEffect(key, id, "runner-launch", pendingName));
    const db = f.bus.store.db;
    db.exec("DROP TABLE transaction_sessions; ALTER TABLE transactions DROP COLUMN last_progress_at");
    f.reopen();
    await f.runtime.processOnce();
    f.advance(25 * 60 * 60_000);
    await f.runtime.processOnce();
    assert.equal(finds, 2);
    assert.equal(f.store.transaction(id)?.status, "queued");
    assert.equal(f.store.effect(key)?.receipt, null);
    const current = f.store.transaction(id)!;
    assert.equal(counted(f), 0);
    assert.equal(current.terminal, null);
    result = "absent";
    await f.runtime.processOnce();
    assert.equal(f.store.transaction(id)?.status, "queued", "first complete absence is provisional");
    f.advance(1_999);
    await f.runtime.processOnce();
    assert.equal(f.store.transaction(id)?.status, "queued");
    f.advance(1);
    if (terminalAppears) result = { terminal: "terminal-legacy", createdMs: 111 };
    await f.runtime.processOnce();
    const reconciled = f.store.transaction(id)!;
    if (terminalAppears) {
      assert.equal(reconciled.terminal, "terminal-legacy");
      assert.equal(reconciled.status, "running");
      assert.equal(counted(f), 1);
      assert.deepEqual(JSON.parse(f.store.effect(key)!.receipt!), { terminal: "terminal-legacy", boundVersion: reconciled.version });
    } else {
      assert.equal(reconciled.status, "waiting-human");
      assert.equal(reconciled.waitingReason, `runner_launch_unknown:${key}`);
      assert.equal(counted(f), 0);
    }
    assert.equal(f.launches.length, 0);
  });
});

test("uncoded Herdr errors, finished entries and confirmed missing terminals converge on crash backoff", async context => {
  let observation: "error" | "finished" | "missing" = "error";
  const f = fixture(context, false, (_, runner) => ({ ...runner,
    async listInventory() { return { complete: true, terminals: [], remoteCount: 0 }; },
    inspectFromInventory() {
      if (observation === "finished") return { state: "finished" };
      if (observation === "missing") return { state: "missing", inventoryComplete: true };
      return { state: "live", hcStatus: "error", activeChildren: 0, recentFinishedChildren: [] };
    },
  }));
  const { id } = await f.launch();
  await f.runtime.processOnce();
  f.advance(14_999);
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "running");
  f.advance(1);
  await f.runtime.processOnce();
  let crashed = f.store.transaction(id)!;
  assert.equal(crashed.status, "queued");
  assert.equal(crashed.nextProbe, f.now + 5_000);
  assert.equal(f.store.recordedRunnerExit(crashed)?.consecutiveCrashes, 1);
  assert.equal(cleanupQueue(f)[0].mode, "close");
  observation = "finished";
  f.advance(5_000);
  await f.runtime.processOnce();
  await f.runtime.processOnce();
  crashed = f.store.transaction(id)!;
  assert.equal(crashed.nextProbe, f.now + 10_000);
  assert.equal(f.store.recordedRunnerExit(crashed)?.consecutiveCrashes, 2);
  assert.equal(cleanupQueue(f)[1].mode, "remove-finished");
  observation = "missing";
  f.advance(10_000);
  await f.runtime.processOnce();
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "running", "a first complete inventory is provisional");
  f.advance(2_000);
  await f.runtime.processOnce();
  const blocked = f.store.transaction(id)!;
  assert.equal(blocked.status, "waiting-human");
  assert.match(blocked.waitingReason!, /^runner_circuit_open: 3 .*exit_code: unknown/);
  assert.equal(f.store.recordedRunnerExit(blocked)?.consecutiveCrashes, 3);
  assert.equal(counted(f), 0);
  assert.deepEqual(f.messages, []);
});

test("explicit waiting-external closes the process and resumes on a subscribed event", async context => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  assert.equal((await post("subscriptions", id, token, { requestId: "subscribe-comments", operation: "register",
    eventActions: [{ event: "issue_comment", actions: ["created"] }] })).status, 200);
  const tx = f.store.transaction(id)!;
  const park = { requestId: "external-park", version: tx.version, phase: "waiting", status: "waiting-external", summary: "Await comment" };
  assert.equal((await post("phase", id, token, park)).status, 200);
  assert.equal((await post("phase", id, token, park)).status, 200, "the parking receipt is repeatable");
  assert.equal(f.store.lease(tx)?.counts_slot, 0);
  assert.deepEqual(cleanupQueue(f).map(({ terminal, mode }) => [terminal, mode]), [[tx.terminal, "close"]]);
  assert.deepEqual(worktreeQueue(f), []);
  assert.equal((await post("heartbeat", id, token, { requestId: "old" })).body.directive, "shutdown");
  routeEvent(f, issue, "issue_comment", "created", { commentId: 777 });
  await consume(f);
  assert.equal(f.store.transaction(id)?.status, "queued");
  await f.runtime.processOnce();
  await f.bus.processOnce();
  const active = f.store.transaction(id)!;
  assert.equal(active.status, "running");
  assert.equal(active.piSession, tx.piSession);
  assert.equal(active.workspace, tx.workspace);
  assert.notEqual(active.terminal, tx.terminal);
  assert.equal(f.launches[1].resume, true);
  assert.equal(f.messages.filter(({ message }) => message.type === "event-delivery").length, 1);
  const entries = select(f, `SELECT payload FROM bucket_entry_outbox WHERE json_extract(payload, '$.sessionId') = ?`, tx.sessionId)
    .map(({ payload }) => JSON.parse(String(payload)));
  assert.ok(entries.some(entry => entry.generation === tx.generation && entry.piSession === tx.piSession && entry.terminal === tx.terminal));
  assert.ok(f.store.sessions(id).some(row => row.close_reason === "waiting-external" && row.closed_at !== null));
});

test("human parking requires a reason and handoff and operator cancel retires the transaction", async context => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const tx = f.store.transaction(id)!;
  const park = { requestId: "human-park", version: tx.version, phase: "waiting", status: "waiting-human", summary: "Need scope" };
  const invalid = "private fixture value\0";
  for (const [scope, payload, field] of [
    ["phase", { ...park, requestId: "bad-phase-approval", handoff: { summary: "scope" }, waitingReason: "scope", approvalRequestId: invalid }, "approvalRequestId"],
    ["deliveries/ack", { requestId: "bad-approval-ack", approvalRequestId: invalid }, "approvalRequestId"],
    ["subscriptions", { requestId: "bad-unsubscribe-reason", operation: "unregister", subscriptionId: "subscription", reason: invalid }, "reason"],
  ] as const) {
    assert.deepEqual(await post(scope, id, token, payload), { status: 400, body: { error: "invalid_callback",
      detail: `${field} must be a non-empty string of at most 256 characters without NUL` } });
  }
  assert.equal((await post("phase", id, token, { ...park, waitingReason: "scope_missing" })).status, 400);
  assert.equal((await post("phase", id, token, { ...park, handoff: { summary: "Please identify the target" } })).status, 400);
  assert.equal((await post("phase", id, token, { ...park, waitingReason: "scope_missing",
    handoff: { summary: "Please identify the target" } })).status, 200);
  const blocked = f.store.transaction(id)!;
  assert.equal(blocked.waitingReason, "scope_missing");
  assert.equal(f.store.phaseHandoff(id)?.handoff.summary, "Please identify the target");
  assert.equal(f.store.lease(blocked)?.counts_slot, 0);
  assert.equal(worktreeQueue(f).length, 0);
  const recovery = f.runtime.proposeRecovery(id, [f.workflow.repository], "Recover the transaction?");
  const credential = "fake-local-operator";
  const server = await openDurableCallbacks(f.runtime, { port: 0, operatorSecret: () => credential });
  context.after(server.close);
  const cancel = (version: number, bearer = credential, overrides: object = {}) => fetch(`${server.url}/v1/operator/cancel`, {
    method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify({ transactionId: id, generation: blocked.generation, version, reason: "Obsolete request", ...overrides }),
  });
  for (const [field, limit] of [["transactionId", 256], ["reason", 8000]] as const) {
    const bad = await cancel(blocked.version, credential, { [field]: invalid });
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: "invalid_callback",
      detail: `${field} must be a non-empty string of at most ${limit} characters without NUL` });
  }
  assert.equal((await cancel(blocked.version, token)).status, 401);
  assert.equal((await cancel(blocked.version - 1)).status, 409);
  const response = await cancel(blocked.version);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "cancelled");
  assert.equal((await cancel(blocked.version + 1)).status, 409);
  assert.deepEqual(f.store.active(), []);
  assert.equal(counted(f), 0);
  assert.equal(f.store.approval(recovery.approvalId)?.invalidated, "transaction_cancelled");
  assert.equal(worktreeQueue(f)[0].reason, "cancelled");
  assert.equal(cleanupQueue(f)[0].mode, "close");
  assert.equal((await post("heartbeat", id, token, { requestId: "cancelled-heartbeat" })).body.directive, "shutdown");
  const audit = select(f, "SELECT evidence FROM transaction_recovery_audit WHERE transactionId = ?", id);
  assert.deepEqual(JSON.parse(String(audit[0].evidence)), { actor: "loopback-operator", reason: "Obsolete request" });
});

test("running cancellation atomically releases the lease and closes both runner roles", async context => {
  const f = fixture(context);
  const { id } = await f.launch();
  f.store.bindReviewSession(f.store.transaction(id)!, "review-binding", pr.object.number, "t42");
  const tx = f.store.transaction(id)!;
  assert.equal(counted(f), 1);
  const done = f.runtime.cancelTransaction(id, tx, "Stopped by operator", "fixture-operator");
  assert.equal(done.status, "cancelled");
  assert.equal(counted(f), 0);
  assert.deepEqual(cleanupQueue(f).map(({ role, terminal, mode }) => [role, terminal, mode]).sort(),
    [["primary", tx.terminal, "close"], ["review", "t42", "close"]]);
  assert.deepEqual(f.store.sessions(id).map(({ close_reason }) => close_reason), ["operator_cancelled", "operator_cancelled"]);
  assert.equal(worktreeQueue(f)[0].workspace, tx.workspace);
});

test("pre-lifecycle SQLite upgrade preserves bindings and unleases existing parked runners across two opens", async context => {
  const f = fixture(context);
  const { id } = await f.launch();
  const tx = f.store.transaction(id)!;
  f.store.phase(tx, "waiting", "waiting-human", "Keep this summary", "Keep the checkpoint", "legacy_reason");
  const legacy = f.store.transaction(id)!;
  const db = f.bus.store.db;
  db.exec(`DELETE FROM runner_cleanup_queue; UPDATE transaction_leases SET counts_slot = 1; DROP TABLE transaction_sessions;`);
  for (const name of ["last_progress_at", "stalled_since", "stall_reason", "ready_at", "resuming", "queue_block_reason", "queue_position",
    "hc_state", "hc_status", "hc_turn", "hc_active_children", "hc_seen_active_children", "hc_finished_children", "hc_observed_at"]) db.exec(`ALTER TABLE transactions DROP COLUMN ${name}`);
  let history;
  for (let pass = 0; pass < 2; pass++) {
    f.reopen();
    const row = f.store.transaction(id)!;
    assert.deepEqual([row.version, row.status, row.piSession, row.summary, row.checkpoint, row.workspace, row.terminal],
      [legacy.version, legacy.status, legacy.piSession, legacy.summary, legacy.checkpoint, legacy.workspace, legacy.terminal]);
    assert.equal(f.store.lease(row)?.counts_slot, 0);
    assert.equal(row.lastProgressAt, f.now);
    assert.equal(select(f, "SELECT hc_seen_active_children FROM transactions WHERE transactionId = ?", id)[0].hc_seen_active_children,
      pass === 0 ? null : '["legacy-child"]');
    f.bus.store.db.prepare("UPDATE transactions SET hc_seen_active_children = '[\"legacy-child\"]' WHERE transactionId = ?").run(id);
    assert.equal(f.store.sessions(id).length, 1);
    assert.equal(f.store.sessions(id)[0].sessionId, tx.sessionId);
    assert.equal(f.store.sessions(id)[0].close_reason, "legacy_reason");
    assert.equal(cleanupQueue(f).length, 1);
    assert.equal(cleanupQueue(f)[0].mode, "close");
    if (history) assert.deepEqual(f.store.sessions(id), history);
    history = f.store.sessions(id);
  }
});

// The Git object pins the original DDL, including STRICT flags, indexes and column defaults.
test("upgrades the exact deployed EventStore schema, preserving all eight tables and their rows", () => {
  const baseline = execFileSync("git", ["show", "94c7d91:event_store.ts"], { encoding: "utf8" });
  const ddl = baseline.match(/this\.db\.exec\(`([\s\S]+?)`\);/)![1];
  const db = new DatabaseSync(":memory:");
  db.exec(ddl);
  db.exec(`INSERT INTO event_cursor VALUES (1, 'fixture', 3, 2);
    INSERT INTO event_inbox VALUES (1, 3, 'delivery', 44, 'issue', 12, '{}', 'processed', '{}', '{}'),
      (2, NULL, 'delivery', 44, 'issue', 12, '{}', 'duplicate', NULL, NULL),
      (3, NULL, 'gone', 44, 'issue', 13, '{}', 'object_gone', NULL, NULL);
    INSERT INTO event_subscriptions VALUES ('sub', 44, 'sandbox/project', 'issue', 12, 'tx', 'execution', 'session', 1, '[]', 3, 1, 0, NULL, NULL, 'active', 0);
    INSERT INTO event_callback_receipts VALUES ('tx','request','{}','{}');
    INSERT INTO event_deliveries VALUES ('work','tx','event','{}',1,'{}',0);
    INSERT INTO event_routes VALUES ('route','event','request','{}','CONSULT','complete');
    INSERT INTO event_reviews VALUES (44,29,'sha','tx','review','published','{}');
    INSERT INTO event_issue_snapshots VALUES (44,'sandbox/project',12,1,'fingerprint','{}',NULL);`);
  const directory = mkdtempSync(join(tmpdir(), "durable-upgrade-"));
  const path = join(directory, "events.sqlite3");
  try {
    db.prepare("VACUUM INTO ?").run(path);
    const additions = new Map([
      ["event_inbox", ["created_at", "updated_at", "match_outcome", "next_attempt_at", "retry_count"]],
      ["event_subscriptions", ["replay_next_attempt_at", "replay_retry_count"]],
      ["event_deliveries", ["created_at", "updated_at", "acked_at", "next_attempt_at", "retry_count"]],
      ["event_routes", ["created_at", "updated_at", "review_dispatched", "review_repository_id", "review_pr_number", "review_head_sha", "next_attempt_at", "retry_count"]],
      ["event_issue_snapshots", ["close_revision", "retry_count"]],
    ]);
    const addedIntegerColumns = new Set([
      "close_revision", "review_dispatched", "review_repository_id", "review_pr_number",
      "next_attempt_at", "retry_count", "replay_next_attempt_at", "replay_retry_count",
    ]);
    for (let open = 0; open < 2; open++) {
      const store = new EventStore(path, "fixture");
      try {
        new DurableStore(store);
        for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()) {
          const table = String(name);
          const columns = db.prepare(`PRAGMA table_info(${table})`).all();
          const migrated = store.db.prepare(`PRAGMA table_info(${table})`).all();
          assert.deepEqual(migrated.slice(0, columns.length), columns);
          assert.deepEqual(migrated.slice(columns.length).map(({ name, type }) => [name, type]),
            (additions.get(table) ?? []).map((name) => [name, addedIntegerColumns.has(name) ? "INTEGER" : "TEXT"]));
          const projection = columns.map(({ name }) => name).join(", ");
          assert.deepEqual(store.db.prepare(`SELECT ${projection} FROM ${table}`).all(), db.prepare(`SELECT * FROM ${table}`).all());
        }
        const index = "SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = 'index' AND name = ?";
        for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index'").all()) {
          assert.deepEqual(store.db.prepare(index).get(name), db.prepare(index).get(name));
        }
        for (const [name, columns] of [
          ["event_inbox_created", ["created_at", "position"]],
          ["event_inbox_outcome_created", ["match_outcome", "created_at", "position"]],
          ["event_deliveries_created", ["created_at", "deliveryRequestId"]],
          ["event_routes_created", ["created_at", "routeKey"]],
          ["event_routes_review_head", ["review_repository_id", "review_pr_number", "review_head_sha"]],
          ["event_pr_broadcasts_pending", ["position"]],
        ] as const) {
          assert.deepEqual(store.db.prepare(`PRAGMA index_info(${name})`).all().map(({ name }) => name), columns);
        }
        const histories = store.db.prepare("SELECT created_at, updated_at, match_outcome FROM event_inbox ORDER BY position").all();
        assert.deepEqual(histories.map((row) => ({ ...row })), [null, "duplicate", "stale"].map((match_outcome) =>
          ({ created_at: null, updated_at: null, match_outcome })));
        assert.deepEqual(store.db.prepare("SELECT * FROM active_ledger").all(), []);
      } finally { store.close(); }
    }
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("reopens the deployed Discord effect and mapping schema with old receipts intact", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "discord-effect-upgrade-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "events.sqlite3");
  const baseline = execFileSync("git", ["show", "48dbc52:durable_store.ts"], { encoding: "utf8" });
  const ddl = baseline.match(/events\.db\.exec\(`([\s\S]+?)`\)\);/)![1];
  const db = new DatabaseSync(path);
  try {
    db.exec(ddl);
    db.exec(`INSERT INTO transaction_effects VALUES ('send-key', NULL, 'discord-send', 'channel', 'message', 123);
      INSERT INTO discord_message_mappings VALUES ('send-key', 'channel', 'message', NULL);`);
  } finally { db.close(); }
  for (let open = 0; open < 2; open++) {
    const events = new EventStore(path, "fixture");
    try {
      const store = new DurableStore(events);
      assert.deepEqual({ ...store.effect("send-key") }, { key: "send-key", transactionId: null, kind: "discord-send",
        target: "channel", receipt: "message", created_at: 123, message_summary: null });
      assert.deepEqual({ ...store.mapping("send-key") }, { key: "send-key", channel_id: "channel", message_id: "message", thread_id: null, format_version: "legacy" });
      assert.ok(events.db.prepare("SELECT * FROM pragma_table_info('transactions') WHERE name='object_title'").get());
      assert.deepEqual(store.listOpenPresentationSlots("channel"), []);
      assert.deepEqual(events.db.prepare("PRAGMA index_info(transaction_effects_transaction_created)").all().map(({ name }) => name),
        ["transactionId", "created_at", "key"]);
      assert.equal(events.db.prepare("PRAGMA index_info(discord_message_mappings_thread)").get()?.name, "thread_id");
    } finally { events.close(); }
  }
});

test("deployed leases gain a slot flag mapped from their transaction status", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "lease-upgrade-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "events.sqlite3");
  const baseline = execFileSync("git", ["show", "4b18db9:durable_store.ts"], { encoding: "utf8" });
  const ddl = baseline.match(/events\.db\.exec\(`([\s\S]+?)`\);/)![1];
  assert.ok(!/counts_slot/.test(ddl), "the baseline schema predates the slot flag");
  const db = new DatabaseSync(path);
  try {
    db.exec(ddl);
    db.exec(`INSERT INTO transactions VALUES
      ('parked', 'request-parked', '{"version":1}', 'sandbox/project', 44, 'issue', 12, NULL, '{}', '等待审批', 'waiting-approval',
        4, NULL, 'execution', 'session-parked', 1, '/workspace/parked', 'pi-parked', 'terminal-parked', 'name-parked', 0, 'Proceed?', 'summary', 0, 123),
      ('working', 'request-working', '{"version":1}', 'sandbox/project', 44, 'issue', 13, NULL, '{}', '实施', 'running',
        3, 'checkpoint', 'execution', 'session-working', 2, '/workspace/working', 'pi-working', 'terminal-working', 'name-working', 0, NULL, 'summary', 0, 123);
      INSERT INTO transaction_leases VALUES ('parked', 'owner-parked', 1, 5000, 4000), ('working', 'owner-working', 2, 6000, 5000);`);
  } finally { db.close(); }
  let upgraded: Record<string, unknown>[] | undefined;
  for (let open = 0; open < 2; open++) {
    const events = new EventStore(path, "fixture");
    try {
      new DurableStore(events, { now: () => 4_500 });
      const columns = events.db.prepare("PRAGMA table_info(transaction_leases)").all();
      assert.deepEqual(columns.slice(-1).map(({ name, type, notnull, dflt_value }) => [name, type, notnull, dflt_value]),
        [["counts_slot", "INTEGER", 1, "1"]]);
      const leases = events.db.prepare("SELECT * FROM transaction_leases ORDER BY transactionId").all()
        .map(({ transactionId, owner, generation, lease_until, heartbeat_at, counts_slot }) =>
          ({ transactionId, owner, generation, lease_until, heartbeat_at, counts_slot }));
      assert.deepEqual(leases, [
        { transactionId: "parked", owner: "owner-parked", generation: 1, lease_until: 5000, heartbeat_at: 4000, counts_slot: 0 },
        { transactionId: "working", owner: "owner-working", generation: 2, lease_until: 6000, heartbeat_at: 5000, counts_slot: 1 },
      ]);
      if (upgraded) assert.deepEqual(leases, upgraded);
      upgraded = leases;
    } finally { events.close(); }
  }
});

test("reopening a legacy approval audit preserves rows and backfills their transaction IDs", (context) => {
  const f = fixture(context);
  const issueIntent = f.intent();
  const prIntent = f.intent(pr, "dispatch-pr");
  const open = (intent: RouteIntent) => {
    const tx = f.store.admit(intent, f.folder);
    const approval = f.store.openApproval(tx, "legacy-approval", "work", "Approve work?", "maintainers", intent.state);
    return { transactionId: tx.transactionId, approvalId: approval.approvalId };
  };
  const issueApproval = open(issueIntent);
  const prApproval = open(prIntent);
  const { db } = f.bus.store;
  db.exec("DROP INDEX approval_audit_tx_time; ALTER TABLE approval_audit DROP COLUMN transactionId;");
  const insert = db.prepare(`INSERT INTO approval_audit (rowid, approvalId, evidence, reply, outcome, created_at)
    VALUES (?, ?, 'legacy-evidence', '{"decision":"approve"}', 'accepted', ?)`);
  insert.run(5, issueApproval.approvalId, 123);
  insert.run(9, prApproval.approvalId, 123);

  for (let restart = 0; restart < 2; restart++) {
    f.reopen();
    assert.deepEqual(select(f, "SELECT rowid, * FROM approval_audit ORDER BY rowid").map((row) => ({ ...row })), [
      { rowid: 5, ...issueApproval, evidence: "legacy-evidence", reply: '{"decision":"approve"}', outcome: "accepted", created_at: 123 },
      { rowid: 9, ...prApproval, evidence: "legacy-evidence", reply: '{"decision":"approve"}', outcome: "accepted", created_at: 123 },
    ]);
    assert.deepEqual(select(f, "PRAGMA foreign_key_check(approval_audit)"), []);
  }
});

test("five real loopback callbacks enforce binding, scope, strict delivery ACKs and immutable receipts", async (context) => {
  const f = fixture(context);
  await assert.rejects(openDurableCallbacks(f.runtime, { host: "0.0.0.0", port: 0 }), /loopback/);
  await assert.rejects(openDurableCallbacks(f.runtime, { host: "::1", port: 0 }), /loopback/);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const invalid = "f".repeat(43);
  const heartbeat = { requestId: "heartbeat-1" };
  assert.equal((await post("heartbeat", id, invalid, heartbeat)).status, 401);
  assert.equal((await post("heartbeat", id, token, heartbeat, { origin: "https://attacker.invalid" })).status, 403);
  assert.equal((await post("heartbeat", id, token, { ...heartbeat, role: "review" })).status, 401);
  assert.equal((await post("heartbeat", id, token, { ...heartbeat, sessionId: "another" })).status, 401);
  assert.equal((await post("heartbeat", id, token, { ...heartbeat, generation: 2 })).status, 401);
  const lease = await post("heartbeat", id, token, heartbeat);
  assert.equal(lease.status, 200);
  f.advance(1000);
  assert.deepEqual(await post("heartbeat", id, token, heartbeat), lease);
  assert.equal((await post("heartbeat", id, token, { ...heartbeat, changed: true })).status, 409);
  assert.equal((await post("phase", id, token, heartbeat)).status, 409);
  const update = { requestId: "phase-1", version: lease.body.version, phase: "回源", status: "running", summary: "已回源", checkpoint: "checkpoint-1", heartbeat: true };
  const advanced = await post("phase", id, token, update);
  assert.equal(advanced.status, 200);
  assert.deepEqual(await post("phase", id, token, update), advanced);
  assert.equal((await post("phase", id, token, { ...update, requestId: "stale-version" })).status, 409);
  assert.equal((await post("subscriptions", id, token, { requestId: "wrong-object", operation: "register", object: pr.object })).status, 403);
  f.related = true;
  const linked = await post("subscriptions", id, token, { requestId: "linked-object", operation: "register", object: pr.object,
    eventActions: [{ event: "pull_request", actions: ["closed"] }] });
  assert.equal(linked.status, 200);
  f.related = false;
  const sub = await post("subscriptions", id, token, { requestId: "sub-1", operation: "register",
    eventActions: [{ event: "issue_comment", actions: ["created"] }] });
  assert.equal(sub.status, 200);
  routeEvent(f, issue, "issue_comment", "created", { commentId: 10 });
  await consume(f);
  const [delivery] = f.bus.store.pendingDeliveries();
  const { deliveryRequestId, deliveryId, eventKey } = delivery;
  const ack = { requestId: "ack-1", deliveryRequestId, deliveryId, eventKey };
  assert.equal((await post("deliveries/ack", id, token, { ...ack, eventKey: "wrong" })).status, 409);
  assert.equal((await post("deliveries/ack", id, token, { ...ack, deliveryId: "wrong" })).status, 409);
  assert.equal((await post("deliveries/ack", id, token, { ...ack, deliveryRequestId: "wrong" })).status, 409);
  const accepted = await post("deliveries/ack", id, token, ack);
  assert.equal(accepted.status, 200);
  assert.deepEqual(await post("deliveries/ack", id, token, ack), accepted);
  const unsub = await post("subscriptions", id, token, { requestId: "unsub-1", operation: "unregister", subscriptionId: sub.body.subscriptionId,
    reason: "finished", evidenceRef: "checkpoint-1" });
  assert.equal(unsub.status, 200);
  assert.equal((await post("approvals", id, token, { requestId: "bad-scope", scope: "merge", question: "Merge" })).status, 400);
  const approval = await post("approvals", id, token, { requestId: "a-1", scope: "work", question: "Proceed?" });
  assert.equal(approval.status, 200);
  const limited = f.store.issueToken(f.store.transaction(id)!, ["heartbeat"]);
  assert.equal((await post("phase", id, limited, { requestId: "new" })).status, 403);
  assert.equal((await post("heartbeat", id, limited, { requestId: "fresh" })).status, 200);
  assert.equal(select(f, "SELECT length(digest) AS bytes FROM transaction_capabilities")[0].bytes, 32);
  assert.equal(JSON.stringify(select(f, "SELECT * FROM transactions")).includes(token), false);
});

test("late callbacks use original commit time and completed transactions retain receipts", async (context) => {
  const f = fixture(context);
  f.config.global.transaction.progressTimeoutSeconds = 10_800;
  const { id, token } = await f.launch();
  f.advance(7200_000);
  f.reopen();
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 1);
  const post = await http(context, f);
  const lease = await post("heartbeat", id, token, { requestId: "recover-heartbeat" });
  assert.equal(lease.status, 200);
  const phase = await post("phase", id, token, { requestId: "late", phase: "收尾", summary: "Done", status: "completed", version: lease.body.version });
  assert.equal(phase.status, 200);
  assert.deepEqual(f.store.ledger().entries, []);
  assert.equal(f.store.transaction(id)?.status, "completed");
  assert.equal(select(f, "SELECT * FROM callback_receipts WHERE requestId = 'late'").length, 1);
  f.reopen();
  await f.runtime.processOnce();
  assert.deepEqual(select(f, "SELECT hour FROM hourly_buckets"), []);
  const [entry] = select(f, "SELECT payload FROM bucket_entry_outbox WHERE json_extract(payload, '$.category') = 'phase'");
  assert.equal(JSON.parse(String(entry.payload)).eventTime, new Date(f.now).toISOString());
  assert.equal(f.launches.length, 1);
});

test("transaction leases reject concurrent owners and enforce independently acquired global slots", (context) => {
  const f = fixture(context);
  const a = f.store.admit(f.intent(issue, "a"), f.folder);
  const b = f.store.admit(f.intent(issue, "b"), f.folder);
  const c = f.store.admit(f.intent(issue, "c"), f.folder);
  assert.equal(f.store.claim(a, "owner-a"), true);
  assert.equal(f.store.claim(a, "owner-other"), false);
  assert.equal(f.store.claim(b, "owner-b"), true);
  assert.equal(f.store.claim(c, "owner-c"), false);
  f.advance(59_000);
  assert.equal(f.store.renew(f.store.transaction(b.transactionId)!), f.now + 60_000);
  f.advance(1_001);
  assert.equal(f.store.claim(f.store.transaction(a.transactionId)!, "owner-other"), true);
  assert.equal(f.store.lease(a)?.owner, "owner-other");
  f.store.release(a.transactionId, "owner-other");
  assert.equal(f.store.claim(c, "owner-c"), true);
});

test("dispatch and explicit subscriptions survive duplicate events, restart and lost delivery ACK", async (context) => {
  const f = fixture(context);
  routeEvent(f, issue, "issues", "opened");
  await consume(f);
  assert.equal(select(f, "SELECT * FROM transactions").length, 1);
  assert.deepEqual(f.acknowledged, [1]);
  f.reopen();
  await f.runtime.processOnce();
  const tx = f.store.active()[0];
  const post = await http(context, f);
  const token = f.launches[0].token;
  await post("subscriptions", tx.transactionId, token, { requestId: "sub", operation: "register",
    eventActions: [{ event: "issue_comment", actions: ["created"] }] });
  routeEvent(f, issue, "issue_comment", "created", { commentId: 30 });
  routeEvent(f, issue, "issue_comment", "created", { commentId: 30, deliveryId: "github-delivery-2" });
  await consume(f);
  assert.equal(select(f, "SELECT * FROM transactions").length, 1);
  assert.equal(f.messages.length, 1);
  const first = f.messages[0].message as unknown as Delivery;
  f.advance(16_000);
  await f.bus.processOnce();
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[1].message.deliveryRequestId, first.deliveryRequestId);
  assert.equal((await post("deliveries/ack", tx.transactionId, token, { requestId: "real-ack", deliveryRequestId: first.deliveryRequestId,
    eventKey: first.eventKey, deliveryId: first.deliveryId })).status, 200);
  assert.equal(f.bus.store.pendingDeliveries().length, 0);
});

test("transient hc offline preserves binding, a new terminal can resume Pi, missing Pi triggers atomic generation change", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const original = f.store.transaction(id)!;
  await post("subscriptions", id, token, { requestId: "sub", operation: "register", eventActions: [{ event: "issue_comment", actions: ["created"] }] });
  routeEvent(f, issue, "issue_comment", "created", { commentId: 40 });
  await consume(f);
  const [delivery] = f.bus.store.pendingDeliveries();
  f.probe = "offline";
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.terminal, original.terminal);
  assert.equal(f.launches.length, 1);
  f.probe = "exited";
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 1);
  f.advance(15_001);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].resume, true);
  assert.equal(f.launches[1].tx.piSession, original.piSession);
  assert.equal(f.store.transaction(id)?.generation, 1);
  mkdirSync(join(f.folder, "worker-sessions"), { mode: 0o700 });
  const directory = join(f.folder, "worker-sessions", stableKey("worker-session", id));
  mkdirSync(directory);
  const transcript = join(directory, `${original.piSession}.jsonl`);
  writeFileSync(transcript, '{"type":"session"');
  const hc = openHcRunner(f.folder, 2_000);
  f.session = () => hc.sessionExists(original);
  await f.runtime.processOnce();
  f.advance(10_000);
  const beforeHandoff = select(f, "SELECT * FROM runner_cleanup_queue");
  assert.equal(beforeHandoff.length, 2);
  // Force a failed SQLite commit midway through handoff to prove no state is torn.
  f.bus.store.db.exec("CREATE TRIGGER break_handoff BEFORE UPDATE OF payload ON event_deliveries BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.generation, 1);
  assert.equal(select(f, "SELECT generation FROM event_subscriptions")[0].generation, 1);
  assert.deepEqual(select(f, "SELECT * FROM runner_cleanup_queue"), beforeHandoff);
  f.bus.store.db.exec("DROP TRIGGER break_handoff");
  f.advance(15_001);
  await f.runtime.processOnce();
  const changed = f.store.transaction(id)!;
  assert.equal(f.launches.length, 3);
  assert.equal(f.launches[2].resume, false);
  assert.equal(changed.generation, 2);
  assert.notEqual(changed.piSession, original.piSession);
  assert.equal(select(f, "SELECT generation FROM event_subscriptions")[0].generation, 2);
  const [moved] = f.bus.store.pendingDeliveries();
  assert.equal(moved.deliveryRequestId, delivery.deliveryRequestId);
  assert.equal(moved.generation, 2);
  assert.equal((await post("heartbeat", id, f.launches[1].token, { requestId: "old", sessionId: original.sessionId, generation: 1 })).status, 401);
  assert.equal((await post("deliveries/ack", id, f.launches[2].token, { requestId: "new", deliveryRequestId: moved.deliveryRequestId,
    eventKey: moved.eventKey, deliveryId: moved.deliveryId })).status, 200);
});

test("hc unavailability and unknown runner or side effect outcomes halt with recorded evidence", async (context) => {
  for (const [probe, effect, expected] of [["unavailable", false, /^hc_unavailable$/], ["unknown", false, /^runner_status_unknown:/],
    ["exited", true, /^side_effect_unknown:/]] as const) {
    await context.test(`${probe} ${effect}`, async (child) => {
      const f = fixture(child);
      const { id, token } = await f.launch();
      if (effect) {
        const post = await http(child, f);
        const result = await post("phase", id, token, { requestId: "effect", version: f.store.transaction(id)!.version,
          phase: "write", status: "running", summary: "about to write", effect: { key: `work:${id}:write-1`, target: "object" } });
        assert.equal(result.status, 200);
      }
      f.probe = probe;
      await f.runtime.processOnce();
      assert.equal(f.launches.length, 1);
      assert.equal(f.store.transaction(id)?.status, "waiting-human");
      assert.match(f.store.transaction(id)!.waitingReason!, expected);
      await f.runtime.processOnce();
      assert.match(f.blockers[0], expected);
    });
  }
});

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

const handoffFixture: Handoff = {
  gate: "自定义评估", summary: "提交评估结论", question: "采用哪个方案？",
  options: [{ id: "use-a", label: "方案甲", recommended: true }, { id: "b".repeat(32), label: "方案乙" },
    { id: "use-c", label: "方案丙" }, { id: "other", label: "再讨论" }],
  evidence: [{ label: "原始记录", url: "https://example.test/report", detail: "可复核数据" }], replyHint: "可补充理由。",
};

test("Handoff validation enforces the documented shape and boundary lengths", () => {
  assert.deepEqual(parseHandoff(handoffFixture), handoffFixture);
  assert.ok(parseHandoff({ summary: "😀".repeat(2000), gate: "x".repeat(120), question: "x".repeat(1000), replyHint: "x".repeat(300),
    options: [{ id: "x".repeat(32), label: "x".repeat(80), description: "x".repeat(300), recommended: false }],
    evidence: Array.from({ length: 10 }, () => ({ label: "x".repeat(120), detail: "x".repeat(400) })) }));
  for (const entry of [null, [], {}, { summary: "" }, { summary: "x".repeat(2001) }, { ...handoffFixture, status: "ready" },
    { ...handoffFixture, gate: "x".repeat(121) }, { ...handoffFixture, question: "x".repeat(1001) }, { ...handoffFixture, replyHint: "x".repeat(301) },
    { ...handoffFixture, options: [] }, { ...handoffFixture, options: [...handoffFixture.options!, { id: "fifth", label: "Fifth" }] },
    { ...handoffFixture, options: [handoffFixture.options![0], { ...handoffFixture.options![0], label: "重复" }] },
    ...[{ id: "unsafe\n" }, { id: "x".repeat(33) }, { label: "x".repeat(81) }, { description: "x".repeat(301) },
      { label: "a\0b" }, { recommended: "yes" }, { custom: true }].map((bad) => ({ ...handoffFixture, options: [{ id: "x", label: "x", ...bad }] })),
    ...[{ url: "http://example.test" }, { url: "https://example.test/\0" }, { detail: "a\0b" }, { path: "elsewhere" },
      { label: "x".repeat(121) }, { detail: "x".repeat(401) }].map((bad) => ({ ...handoffFixture, evidence: [{ label: "x", ...bad }] })),
    { ...handoffFixture, evidence: Array.from({ length: 11 }, () => ({ label: "x" })) }, { ...handoffFixture, summary: "a\0b" }]) {
    assert.equal(parseHandoff(entry), undefined);
  }
  const long = formatHandoffFallback({ ...handoffFixture, summary: "😀".repeat(2000), evidence: [{ label: "长链接", url: `https://example.test/${"a".repeat(2000)}` }] });
  assert.ok(long.length <= 1800);
  assert.doesNotMatch(long, /[\uD800-\uDFFF]/u);
  assert.match(long, /方案乙[\s\S]+长链接/);
  assert.doesNotMatch(long, /https:\/\//);
});

test("upgrades old approval rows and creates the independent phase handoff outbox idempotently", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const { body, status } = await post("approvals", id, token, { requestId: "legacy", scope: "work", question: "Legacy question" });
  assert.equal(status, 200);
  f.store.events.db.exec(`ALTER TABLE approvals DROP COLUMN handoff; ALTER TABLE approvals DROP COLUMN binding;
    ALTER TABLE transactions DROP COLUMN discord_scope; DROP TABLE phase_handoffs;
    DROP INDEX approvals_worker_pending_v2; DROP INDEX approvals_recovery_pending;
    CREATE UNIQUE INDEX approvals_pending ON approvals(transactionId) WHERE receipt IS NULL AND invalidated IS NULL;`);
  assert.ok(!select(f, "PRAGMA table_info(approvals)").some(({ name }) => name === "handoff"));
  for (let pass = 0; pass < 2; pass++) {
    f.reopen();
    assert.equal(select(f, "PRAGMA table_info(approvals)").filter(({ name, type, notnull }) => name === "handoff" && type === "TEXT" && notnull === 0).length, 1);
    assert.equal(f.store.approval(body.approvalId)?.question, "Legacy question");
    assert.equal(f.store.approval(body.approvalId)?.handoff, null);
    assert.equal(f.store.approval(body.approvalId)?.binding, undefined);
    assert.equal(f.store.transaction(id)?.discordScope, undefined);
    assert.deepEqual(select(f, `SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN
      ('approvals_pending', 'approvals_worker_pending', 'approvals_worker_pending_v2', 'approvals_recovery_pending') ORDER BY name`).map(row => row.name),
      ["approvals_recovery_pending", "approvals_worker_pending_v2"]);
    assert.deepEqual(f.store.pendingPhaseHandoffs(), []);
    assert.equal(select(f, "SELECT strict FROM pragma_table_list WHERE name = 'phase_handoffs'")[0].strict, 1);
  }
});

test("phase handoffs persist atomically and recover a lost Discord receipt after completion and restart", async (context) => {
  const discord = fakeDiscord();
  const f = fixture(context, false, undefined, (store, config) => {
    config.global.discordPresentation.mode = "channel";
    return createDurablePresentation(store, config, discord.port);
  });
  const { id, token } = await f.launch();
  let post = await http(context, f);
  const phase = (requestId: string, status: "running" | "completed", handoff?: Handoff) => ({ requestId,
    phase: requestId, status, version: f.store.transaction(id)!.version, summary: "worker progress", handoff });
  assert.equal((await post("phase", id, token, phase("intermediate", "running"))).status, 200);
  await f.runtime.processOnce();
  assert.equal(discord.sends.length, 0);
  const running = phase("running-op", "running", handoffFixture);
  assert.deepEqual(await post("phase", id, token, { ...running, handoff: { ...handoffFixture, extra: true } }),
    { status: 400, body: { error: "invalid_callback", detail: "handoff must satisfy the Handoff schema and include summary" } });
  f.store.events.db.exec("CREATE TRIGGER reject_handoff BEFORE INSERT ON phase_handoffs BEGIN SELECT raise(ABORT, 'fixture'); END");
  assert.equal((await post("phase", id, token, running)).status, 500);
  assert.equal(f.store.transaction(id)?.version, running.version);
  assert.deepEqual(f.store.pendingPhaseHandoffs(), []);
  assert.equal(f.store.hasCallback(id, running.requestId), false);
  f.store.events.db.exec("DROP TRIGGER reject_handoff");
  const committed = await post("phase", id, token, running);
  assert.equal(committed.status, 200);
  assert.deepEqual(await post("phase", id, token, running), committed);
  const [queued] = f.store.pendingPhaseHandoffs();
  assert.equal(queued.handoffKey, `phase-handoff:${id}:${running.version + 1}`);
  assert.deepEqual(queued.handoff, handoffFixture);
  const entry = f.bus.store.db.prepare("SELECT payload FROM bucket_entry_outbox WHERE key = ? AND ready = 1")
    .get(stableKey("bucket-entry", queued.handoffKey));
  assert.ok(entry && JSON.parse(String(entry.payload)).text.includes(handoffFixture.summary));
  await f.runtime.processOnce();
  assert.equal(discord.sends.length, 1);
  assert.match(discord.sends[0].content, /提交评估结论/);
  const completed = phase("finished", "completed", { summary: "已结束" });
  assert.equal((await post("phase", id, token, completed)).status, 200);
  assert.equal(f.store.transaction(id)?.status, "completed");
  discord.loseNext();
  await f.runtime.processOnce();
  assert.equal(discord.sends.length, 2);
  assert.equal(f.store.unresolvedEffects(id).length, 0);
  assert.equal(f.store.pendingPhaseHandoffs()[0].status, "completed");
  f.reopen();
  post = await http(context, f);
  assert.equal((await post("phase", id, token, completed)).status, 200);
  await f.runtime.processOnce();
  await f.runtime.processOnce();
  assert.equal(discord.sends.length, 2);
  assert.match(discord.sends[1].content, /已结束/);
  assert.deepEqual(f.store.pendingPhaseHandoffs(), []);
  assert.equal(select(f, "SELECT count(*) AS n FROM phase_handoffs WHERE presented_at IS NOT NULL")[0].n, 2);
});

test("a waiting-human phase renders its exact handoff on one recover card and edits that card on recovery", async context => {
  const discord = fakeDiscord();
  const sent: ReturnType<typeof renderNoticePayload>[] = [];
  const resolved: ReturnType<typeof renderNoticePayload>[] = [];
  const f = fixture(context, false, undefined, (store, config) => createDurablePresentation(store, config, {
    ...discord.port,
    async send(channel, message, nonce, signal) {
      sent.push(renderNoticePayload(message));
      return discord.port.send(channel, message, nonce, signal);
    },
    async edit(channel, id, message, signal) {
      if (message.card?.notice.lifecycle === "resolved") resolved.push(renderNoticePayload(message, true));
      await discord.port.edit(channel, id, message, signal);
    },
  }));
  const { id, token } = await f.launch();
  const post = await http(context, f);
  f.config.global.discordPresentation.mentionApprovers = true;
  const handoff = { ...handoffFixture, headline: "目标尚未确定", nextStep: "确认受影响的仓库", blockedBy: ["需要工作仓信息"] };
  const waiting = { requestId: "merged-blocker", version: f.store.transaction(id)!.version, status: "waiting-human",
    phase: "确认范围", summary: "Need scope", waitingReason: "worktree_unavailable", handoff };
  assert.equal((await post("phase", id, token, waiting)).status, 200);
  const blocked = f.store.transaction(id)!;
  const row = f.store.phaseHandoff(id)!;
  assert.equal(row.version, blocked.version);
  assert.equal(row.status, "waiting-human");
  assert.deepEqual(row.handoff, handoff);
  assert.ok(select(f, "SELECT payload FROM bucket_entry_outbox WHERE key = ?", stableKey("bucket-entry", row.handoffKey)).length);
  assert.deepEqual(f.store.pendingPhaseHandoffs(), []);

  f.reopen();
  await f.runtime.processOnce();
  await f.runtime.processOnce();
  assert.equal(sent.length, 1);
  assert.equal(discord.sends[0].channel, "parent-channel");
  assert.equal(JSON.parse(JSON.stringify(sent[0])).components[0].accent_color, 0xEF4444);
  assert.deepEqual(sent[0].allowed_mentions, { parse: [], users: [actor.id] });
  const contents = JSON.stringify(sent[0].components);
  assert.ok(contents.includes(`<@${actor.id}>`));
  for (const value of ["事务的工作目录无法打开", handoff.headline, handoff.summary, handoff.nextStep, handoff.blockedBy[0],
    handoff.question!, handoff.options![0].label, handoff.evidence![0].label, handoff.evidence![0].url!, handoff.gate!]) {
    assert.ok(contents.includes(value), value);
  }
  const slot = f.store.listOpenPresentationSlots("parent-channel")[0];
  const notice = JSON.parse(slot.last_notice_json);
  assert.equal(notice.kind, "blocker");
  assert.deepEqual(notice.handoff, handoff);
  assert.equal(discord.sends.length, 1);
  f.advance(60_000);
  await f.runtime.retryBlocked(id, f.store.transaction(id)!, "已核实");
  await f.runtime.processOnce();
  assert.equal(resolved.length, 1);
  assert.equal(JSON.parse(JSON.stringify(resolved[0])).components[0].accent_color, 0x6B7280);
  assert.equal(discord.edits.at(-1)?.id, slot.message_id);
  assert.equal(discord.sends.length, 1);
  assert.deepEqual(f.store.phaseHandoff(id)?.handoff, handoff);
});

test("deterministic phase rendering redacts secrets and silently deduplicates equivalent notices", async (context) => {
  const discord = fakeDiscord();
  const f = fixture(context);
  const { id } = await f.launch();
  const tx = f.store.transaction(id)!;
  f.config.global.discordPresentation.mode = "channel";
  const secrets = () => ["fixture-private-token"];
  const handoff = { ...handoffFixture, summary: "检查 fixture-private-token" };
  const render = createDurablePresentation(f.store, f.config, discord.port, secrets);
  for (const key of ["error", "timeout"]) {
    await render.handoff!(tx, { handoffKey: key, transactionId: id, phase: tx.phase, status: tx.status, version: tx.version,
      generation: tx.generation, handoff, created_at: f.now, presented_at: null });
  }
  assert.equal(discord.sends.length, 1);
  assert.match(discord.sends[0].content, /检查 \[REDACTED\]/);
  assert.equal(discord.edits.length, 0);
});

test("Living Card survives restart, edits a changed digest, and supersedes a card on escalation", async context => {
  const f = fixture(context);
  const intent = f.intent();
  intent.state.title = "验收对象";
  const tx = f.store.admit(intent,f.folder);
  assert.equal(tx.objectTitle,"验收对象");
  f.config.global.discordPresentation.mode = "channel";
  const discord = fakeDiscord();
  const payloads: string[] = [];
  const port: DiscordPresentationPort = {...discord.port, async edit(channel,id,message,signal) {
    payloads.push(JSON.stringify(renderNoticePayload(message,true)));
    await discord.port.edit(channel,id,message,signal);
  }};
  const post = (key:string, handoff:Handoff) => createDurablePresentation(f.store,f.config,port).handoff!(tx,{
    transactionId:tx.transactionId, generation:tx.generation,version:tx.version,phase:"检查",status:tx.status,
    created_at:f.now,presented_at:null,handoffKey:key,handoff,
  });
  await post("first",{summary:"记录 1"});
  f.reopen();
  await post("duplicate",{summary:"记录 1"});
  assert.equal(f.store.effect("duplicate")?.receipt,"unchanged");
  await post("second",{summary:"记录 2"});
  await post("third",{summary:"验证",intent:"action"});
  assert.equal(discord.sends.length,2);
  assert.deepEqual(discord.edits.map(edit => edit.id),["message-1","message-1"]);
  assert.match(payloads[0],/已合并 2 次更新/);
  assert.match(payloads[1],/已更新 · 见最新消息/);
  const slots = f.store.listOpenPresentationSlots("parent-channel");
  assert.equal(slots.length,1);
  assert.equal(slots[0].message_id,"message-2");
  assert.equal(slots[0].disposition,"action");
});

test("legacy approval edits stay plain text and details require the bound guild and channel",async context => {
  const f = fixture(context);
  const tx = f.store.admit(f.intent(),f.folder);
  const handoff = {summary:"技术摘要",evidence:[{label:"可复核",detail:`git show ${head} fixture-private`,url:"https://example.test/report"}]};
  const approval = f.store.openApproval(tx,"test-details","work","继续？",f.workflow.approval.approverGroup,issueState,handoff);
  const frozen = f.store.approval(approval.approvalId)!;
  f.store.mapMessage(`approval-message:${approval.approvalId}`,"parent-channel","old");
  const discord = fakeDiscord();
  const view = createDurablePresentation(f.store,f.config,{...discord.port,async edit(channel,id,message) {
    assert.equal(channel,"parent-channel"); assert.equal(id,"old");
    const payload = renderNoticePayload(message,true);
    assert.equal(payload.flags,undefined); assert.match(payload.content!,/已失效/);
  }});
  await view.approval(tx,{...frozen,invalidated:"stale",version:2});
  const replies:{flags:number}[] = [];
  const interaction = {customId:`detail:approval:${approval.approvalId}`,guildId:guild,channelId:"parent-channel",user:{bot:false},
    reply:async (p:{flags:number})=>{replies.push(p);}};
  const detail = (channelId:string,guildId:string) => handleNoticeDetailInteraction(f.store,f.config,
    {...interaction,channelId,guildId} as unknown as Parameters<typeof handleNoticeDetailInteraction>[2],()=>["fixture-private"],"http://127.0.0.1:5432/");
  await detail("other",guild); await detail("parent-channel","foreign"); await detail("parent-channel",guild);
  assert.deepEqual(replies.map(r=>r.flags),[MessageFlags.Ephemeral,MessageFlags.Ephemeral,MessageFlags.Ephemeral|MessageFlags.IsComponentsV2]);
  const json = JSON.stringify(replies[2]);
  for (const text of [handoff.summary,head,"git show","https://example.test/report",approval.approvalId,tx.transactionId,"http://127.0.0.1:5432/","[REDACTED]"]) assert.ok(json.includes(text),text);
  assert.ok(!json.includes("fixture-private"));
});

test("approval modal opens immediately for the assigned group and submit uses the frozen version", async context => {
  const f = fixture(context);
  const tx = f.store.admit(f.intent(), f.folder);
  const {approvalId,version} = f.store.openApproval(tx,"modal","work","继续？",f.workflow.approval.approverGroup,issueState);
  const opened: string[] = [];
  const rejected: unknown[] = [];
  const button = {customId:`approval-modal:${approvalId}`,guildId:guild,user:{id:actor.id,bot:false},
    showModal:async (data:unknown) => {opened.push(JSON.stringify(data));}, reply:async (data:unknown) => {rejected.push(data);}};
  const show = (input:typeof button) => handleApprovalModalButton(f.store,f.config,input as unknown as Parameters<typeof handleApprovalModalButton>[2]);
  await show({...button,guildId:"foreign"});
  await show({...button,user:{id:"foreign",bot:false}});
  await show({...button,user:{id:actor.id,bot:true}});
  await show(button);
  assert.equal(rejected.length,3);
  assert.equal(opened.length,1);
  for (const value of [`approval-modal-submit:${approvalId}:${version}`,"reply_text","decision_override","附意见回复审批"]) assert.ok(opened[0].includes(value));
  const submit = async (override:string, reason:string, user=actor.id, revision=version) => {
    const steps:string[] = [];
    const interaction = {customId:`approval-modal-submit:${approvalId}:${revision}`,guildId:guild,user:{id:user,bot:false},id:"cmd",
      fields:{getTextInputValue:(key:string) => {assert.equal(steps[0],"deferred"); return key === "reply_text" ? reason : override;}},
      deferReply:async (p:{flags:number}) => {assert.equal(p.flags,MessageFlags.Ephemeral);steps.push("deferred");},
      editReply:async (text:string) => {steps.push(text);}};
    await handleApprovalModalSubmit(f.runtime,interaction as unknown as Parameters<typeof handleApprovalModalSubmit>[1]);
    return steps[1];
  };
  assert.match(await submit("other","text"),/动作/);
  assert.match(await submit("","  "),/有效/);
  assert.match(await submit("approve","note","bad"),/权限/);
  assert.match(await submit("reject","note",actor.id,version+1),/变更/);
  const note = "字".repeat(1500);
  assert.equal(await submit("",note),"已提交回复，事务将继续推进。");
  assert.equal(f.store.approval(approvalId)?.receipt?.reason,note);
  assert.equal(f.store.approval(approvalId)?.receipt?.evidence,"discord-modal:cmd");
  await show(button);
  assert.equal(rejected.length,4);
  for (const [input,decision] of [["批准","approve"],["拒绝","reject"],["approve","approve"],["reject","reject"]]) {
    const interaction = {customId:`approval-modal-submit:${approvalId}:1`,guildId:guild,user:{id:actor.id},id:"x",fields:{getTextInputValue:(k:string)=>k === "reply_text" ? "意见" : input},deferReply:async()=>{},editReply:async()=>{}};
    let seen:string|undefined;
    await handleApprovalModalSubmit({discordReply:async (_id,_v,_a,r)=>{seen=r.decision;return {...r,actor:actor.id,channel:"discord"};}},interaction as unknown as Parameters<typeof handleApprovalModalSubmit>[1]);
    assert.equal(seen,decision);
  }
});

test("approval mention resolves a unique prefix and rejects ambiguous prefixes",async context => {
  const f = fixture(context);
  const tx = f.store.admit(f.intent(),f.folder);
  const {approvalId} = f.store.openApproval(tx,"prefix","work","继续？",f.workflow.approval.approverGroup,issueState);
  const prefix = approvalId.slice(0,8);
  assert.equal(parseApprovalMention(`<@99> reply ${prefix} 通过`,"99")?.approvalId,prefix);
  assert.equal(f.store.resolveApprovalId(prefix),approvalId);
  assert.throws(()=>f.store.resolveApprovalId("not-hex!"),/approval_not_found/);
  assert.equal((await f.runtime.discordReply(prefix,undefined,actor,{decision:"reply",reason:"通过",evidence:"fixture"})).decision,"reply");
  const second = prefix + (approvalId[8] === "0" ? "1" : "0") + approvalId.slice(9);
  f.store.events.db.prepare(`INSERT INTO approvals (approvalId,transactionId,generation,version,scope,question,approverGroup,fingerprint,requestedAt)
    SELECT ?,transactionId,generation,version,scope,question,approverGroup,fingerprint,requestedAt FROM approvals WHERE approvalId=?`).run(second,approvalId);
  assert.throws(()=>f.store.resolveApprovalId(prefix), e=> approvalFailure(e).includes("歧义"));
  assert.equal(f.store.resolveApprovalId(approvalId.slice(0,9)),approvalId);
});

test("blocker resolution waits for all transactions on the object, then retries a gray edit after restart", async context => {
  const discord = fakeDiscord();
  let fail = true;
  const resolved: ReturnType<typeof renderNoticePayload>[] = [];
  const f = fixture(context, false, undefined, (store, config) => {
    config.global.discordPresentation.mode = "channel";
    return createDurablePresentation(store, config, {...discord.port, async edit(channel, id, input, signal) {
      if (input.card?.notice.lifecycle === "resolved") {
        if (fail) { fail = false; throw new Error("temporary PATCH failure"); }
        resolved.push(renderNoticePayload(input,true));
      }
      await discord.port.edit(channel,id,input,signal);
    }});
  });
  const one = f.store.admit(f.intent(issue,"first"),f.folder);
  const two = f.store.admit(f.intent(issue,"second"),f.folder);
  for (const tx of [one,two]) f.store.phase(tx,"检查","waiting-human","等待",null,"worktree_unavailable");
  await f.runtime.processOnce();
  const slot = () => f.store.listOpenPresentationSlots("parent-channel").find(s => s.disposition === "recover");
  const original = slot()!;
  assert.ok(original);
  await f.runtime.retryBlocked(one.transactionId, f.store.transaction(one.transactionId)!, "已核实");
  await f.runtime.processOnce();
  assert.equal(slot()?.message_id, original.message_id);
  assert.equal(resolved.length,0);
  f.store.phase(f.store.transaction(two.transactionId)!,"完成","completed","已结束",null,null);
  await f.runtime.processOnce();
  assert.ok(slot(),"failed PATCH keeps the retry intent open");
  f.reopen();
  await f.runtime.processOnce();
  await f.runtime.processOnce();
  assert.equal(resolved.length,1);
  assert.equal(JSON.parse(JSON.stringify(resolved[0])).components[0].accent_color,0x6B7280);
  assert.deepEqual(resolved[0].allowed_mentions,{parse:[]});
  assert.equal(slot(),undefined);
  const closed = f.store.getPresentationSlot(original.slot_key)!;
  assert.equal(closed.message_id,original.message_id);
  assert.equal(JSON.parse(closed.last_notice_json).lifecycle,"resolved");
  assert.equal(JSON.parse(closed.last_notice_json).badge,"阻塞已恢复");
});

test("legacy blocker resolution patches the original plain message without V2 flags", async context => {
  const f = fixture(context);
  const tx = f.store.admit(f.intent(),f.folder);
  const object = {repository: "sandbox/project",kind:"issue",number:12,title:"标题",url:"https://github.com/sandbox/project/issues/12"};
  const notice = {kind:"blocker",disposition:"recover",lifecycle:"open",badge:"阻塞待恢复",object,summary:"等待",transactionId:tx.transactionId};
  const slot = {slot_key:"legacy",channel_id:"parent-channel",thread_id:"old-thread",message_id:"old-message",disposition:"recover" as const,
    digest:"old",update_count:1,format_version:"legacy" as const,last_notice_json:JSON.stringify(notice),created_at:f.now,updated_at:f.now};
  f.store.upsertPresentationSlot(slot);
  let edits = 0;
  const port = {...fakeDiscord().port, async edit(channel:string,message:string,input:Parameters<DiscordPresentationPort["edit"]>[2]) {
    assert.equal(channel,slot.thread_id); assert.equal(message,slot.message_id);
    const payload = renderNoticePayload(input,true);
    assert.match(payload.content!,/阻塞已恢复/); assert.equal(payload.flags,undefined); assert.deepEqual(payload.allowed_mentions,{parse:[]});
    edits++;
  }};
  await createDurablePresentation(f.store,f.config,port).resolveBlocker!(slot);
  assert.equal(edits,1); assert.equal(f.store.recoveredBlockerSlots().length,0);
});

function stageHistoricalHandoff(f: Fixture, item: PhaseHandoffRecord, thread: string) {
  const tx = f.store.transaction(item.transactionId)!;
  f.store.mapMessage("daily-thread:parent-channel:2026-01-01", "parent-channel", thread, thread);
  f.store.stagePresentation(item.handoffKey, thread, JSON.stringify({ kind: "phase-handoff",
    ...noticeDisposition("phase-handoff", item.handoff), lifecycle: "open", object: objectMeta(tx.ref, tx.objectTitle),
    summary: item.handoff.summary, handoff: item.handoff, transactionId: tx.transactionId, phase: item.phase, handoffKey: item.handoffKey,
  }));
}

test("retired action cards patch their original Discord message and retry durable edits after restart", async context => {
  for (const scenario of ["historical-thread", "phase", "closed", "closed-legacy"]) {
    for (const loseAck of [false,true]) await context.test(`${scenario}, lost acknowledgement=${loseAck}`, async t => {
      const discord = fakeDiscord();
      const patches: {channel:string; id:string; payload:ReturnType<typeof renderNoticePayload>}[] = [];
      let fail = loseAck;
      const f = fixture(t, false, undefined, (store,config) => createDurablePresentation(store,config,{...discord.port,
        async edit(channel,id,input) {
          patches.push({channel,id,payload:renderNoticePayload(input,true)});
          if (fail) {fail=false; throw new Error("lost PATCH acknowledgement");}
        },
      }));
      f.issue = consultIssueState;
      const first = f.store.admit(f.intent(),f.folder);
      const retiredByPhase = scenario === "phase";
      f.store.phase(first,"signoff",retiredByPhase ? "running" : "completed","检查",null,null,{gate:"deploy",intent:"action",summary:"请操作"});
      if (scenario === "historical-thread") stageHistoricalHandoff(f, f.store.phaseHandoff(first.transactionId)!, "historical-thread");
      await f.runtime.processOnce();
      const original = f.store.listOpenPresentationSlots("parent-channel").find(slot => slot.disposition === "action")!;
      assert.ok(original);
      const marker= f.store.presentationMarker(original);
      assert.equal(patches.length,0,"terminal CONSULT handoffs remain actionable");
      if (scenario === "closed-legacy") f.store.events.db.prepare("UPDATE presentation_slots SET format_version='legacy' WHERE slot_key=?").run(original.slot_key);
      if (scenario === "historical-thread") {
        f.advance(86_400_000);
        const next = f.store.admit(f.intent(issue,"day2"),f.folder);
        const handoff: Handoff = {gate:"deploy",intent:"info",summary:"已完成"};
        f.store.phase(next,"done","completed","已完成",null,null,handoff);
        const item = f.store.pendingPhaseHandoffs()[0];
        // Call the actual presenter without a runtime tick to prove the immediate cross-thread PATCH.
        const view = createDurablePresentation(f.store,f.config,{...discord.port,async edit(channel,id,input) {
          patches.push({channel,id,payload:renderNoticePayload(input,true)});
          if (fail) {fail=false;throw new Error("temporary edit failure");}
        }});
        await view.handoff!(f.store.transaction(next.transactionId)!,item);
        f.store.markPhaseHandoffPresented(item.handoffKey);
      } else {
        if (retiredByPhase) f.store.phase(f.store.transaction(first.transactionId)!,"done","completed","完成",null,null);
        else f.store.observePresentationObject(issue,"closed");
        assert.equal(f.store.pendingPresentationSlotSyncs().length,1);
        await f.runtime.processOnce();
      }
      assert.equal(patches.length,1);
      assert.equal(f.store.getPresentationSlot(original.slot_key)?.pending_sync,loseAck ? 1 : 0);
      f.reopen();
      await f.runtime.processOnce(); await f.runtime.processOnce();
      assert.equal(patches.length,loseAck ? 2 : 1);
      assert.equal(f.store.pendingPresentationSlotSyncs().length,0);
      for (const {channel,id,payload} of patches) {
        assert.equal(channel,original.thread_id); assert.equal(id,original.message_id);
        assert.deepEqual(payload.allowed_mentions,{parse:[]});
        assert.match(JSON.stringify(payload),scenario === "historical-thread" ? /已更新 · 见最新消息/ : /已结束/);
        if (scenario === "closed-legacy") {assert.equal(payload.flags,undefined); assert.ok(payload.content);}
        else {
          const container=JSON.parse(JSON.stringify(payload)).components[0];
          assert.equal(container.accent_color,0x6B7280);
          assert.ok(container.components.at(-1).content.endsWith(marker));
          assert.equal(payload.flags,MessageFlags.IsComponentsV2); assert.equal(payload.content,undefined);
        }
      }
    });
  }
});

test("pending slot migration queues previously retired cards exactly once and ignores stale acknowledgements", context => {
  const f = fixture(context);
  const slot = {slot_key:"fixture",channel_id:"channel",thread_id:"thread",message_id:"message",disposition:"action" as const,
    digest:"old",update_count:1,format_version:"v2" as const,last_notice_json:JSON.stringify({kind:"phase-handoff",object:{repository:"fixture/project",kind:"issue",number:1},
      lifecycle:"resolved",badge:"待你实操",disposition:"action",summary:"验收"}),created_at:f.now,updated_at:f.now};
  f.store.upsertPresentationSlot(slot);
  f.store.events.db.exec("DROP INDEX presentation_slots_pending_sync; ALTER TABLE presentation_slots DROP COLUMN pending_sync");
  f.reopen();
  const [pending] = f.store.pendingPresentationSlotSyncs();
  assert.equal(JSON.parse(pending.last_notice_json).badge,"已结束");
  f.store.events.db.prepare("UPDATE presentation_slots SET updated_at=updated_at+1 WHERE slot_key=?").run(slot.slot_key);
  f.store.acknowledgeSlotSync(pending);
  assert.equal(f.store.pendingPresentationSlotSyncs().length,1);
  f.store.acknowledgeSlotSync(f.store.pendingPresentationSlotSyncs()[0]);
  f.reopen(); assert.deepEqual(f.store.pendingPresentationSlotSyncs(),[]);
});

test("action inbox follows phase, historical thread replacement and GitHub closure, preserving terminal CONSULT work", async context => {
  const f = fixture(context);
  const discord = fakeDiscord();
  const view = () => createDurablePresentation(f.store,f.config,discord.port);
  f.issue = consultIssueState;
  const tx = f.store.admit(f.intent(),f.folder);
  assert.equal(tx.envelope.action,"CONSULT");
  const inbox = async () => {
    let content = "";
    const interaction = {commandName:"inbox",guildId:guild,user:{id:actor.id,bot:false},reply:async (data:{components:{components:{content:string}[]}[]}) => {content=data.components[0].components[0].content;}};
    await handleInboxCommandInteraction(f.store,f.config,interaction as unknown as Parameters<typeof handleInboxCommandInteraction>[2],()=>[],"http://127.0.0.1:5432/");
    return content;
  };
  const present = async (transactionId:string, phase:string, status:"running"|"completed", intent:"action"|"info", key:string, historicalThread?: string) => {
    const handoff: Handoff = {intent, gate:"deploy",summary:key};
    f.store.phase(f.store.transaction(transactionId)!,phase,status,key,null,null,handoff);
    const item = f.store.pendingPhaseHandoffs().find(item=>item.handoff.summary===key)!;
    const current = f.store.transaction(transactionId)!;
    if (historicalThread) stageHistoricalHandoff(f, item, historicalThread);
    await view().handoff!(current,item);
    f.store.markPhaseHandoffPresented(item.handoffKey);
  };
  await present(tx.transactionId,"deploy","running","action","中间待办");
  assert.match(await inbox(),/中间待办/);
  f.store.phase(f.store.transaction(tx.transactionId)!,"done","completed","结束",null,null);
  assert.doesNotMatch(await inbox(),/中间待办/);
  const terminal = f.store.admit(f.intent(issue,"terminal"),f.folder);
  await present(terminal.transactionId,"signoff","completed","action","终态待办", "historical-thread");
  assert.match(await inbox(),/终态待办/);
  const day1 = f.store.listOpenPresentationSlots("parent-channel").find(s=>s.disposition==="action")!;
  f.advance(86_400_000);
  const next = f.store.admit(f.intent(issue,"day2"),f.folder);
  await present(next.transactionId,"followup","running","info","仅作通知");
  assert.equal(JSON.parse(f.store.getPresentationSlot(day1.slot_key)!.last_notice_json).lifecycle,"superseded");
  // Simulate two open historical rows from an older database. The newer FYI still wins the inbox read.
  f.bus.store.db.prepare(`UPDATE presentation_slots SET last_notice_json = json_set(last_notice_json,'$.lifecycle','open') WHERE slot_key = ?`).run(day1.slot_key);
  assert.doesNotMatch(await inbox(),/终态待办/);
  await present(next.transactionId,"external","completed","action","对象待办");
  assert.match(await inbox(),/对象待办/);
  f.issue={...issueState,state:"closed",closedAt:time};
  f.events.push({sequence:1,receivedAt:time,deliveryId:"closed-action",event:"issues",action:"closed",...issue});
  await f.bus.pullOnce(); await f.bus.processOnce();
  f.reopen();
  assert.doesNotMatch(await inbox(),/对象待办/);
});

test("personal inbox orders authorized open items, redacts text, and bounds overflow",async context => {
  const f = fixture(context);
  const request = async (user=actor.id) => {
    let response: {flags:number;components:{components:{content:string}[]}[];allowedMentions:unknown}|undefined;
    const command = {commandName:"inbox",guildId:guild,user:{id:user,bot:false},reply:async (p:NonNullable<typeof response>)=>{response=p;}};
    await handleInboxCommandInteraction(f.store,f.config,command as unknown as Parameters<typeof handleInboxCommandInteraction>[2],()=>["fake-private"],"http://127.0.0.1:5432/");
    assert.ok(response); assert.equal(response.flags,MessageFlags.Ephemeral|MessageFlags.IsComponentsV2);
    assert.deepEqual(response.allowedMentions,{parse:[]}); return response.components[0].components[0].content;
  };
  assert.match(await request(),/没有待你处理/);
  f.config.global.discordPresentation.mode = "channel";
  const intent=f.intent(); intent.state.title="标题 fake-private";
  const tx=f.store.admit(intent,f.folder);
  const view=createDurablePresentation(f.store,f.config,fakeDiscord().port,()=>["fake-private"]);
  const actionTx = f.store.admit(f.intent(issue,"external-todo"), f.folder);
  f.store.phase(actionTx,"test","completed","已交接",null,null);
  await view.handoff!(f.store.transaction(actionTx.transactionId)!,{transactionId:actionTx.transactionId,generation:1,version:2,phase:"test",status:"completed",created_at:f.now,presented_at:null,handoffKey:"action",handoff:{intent:"action",summary:"实操"}});
  const {approvalId}=f.store.openApproval(tx,"inbox","work","审批 fake-private",f.workflow.approval.approverGroup,issueState);
  f.store.mapMessage(`approval-message:${approvalId}`,"chan","approval-msg","thread");
  f.store.phase(f.store.transaction(tx.transactionId)!,"恢复","waiting-human","检查",null,"worktree_unavailable");
  await view.blocker(f.store.transaction(tx.transactionId)!);
  const content=await request();
  assert.match(content,/阻塞待恢复[\s\S]*需你拍板[\s\S]*待你实操/);
  assert.match(content,/discord\.com\/channels\/42\/thread\/approval-msg/);
  assert.match(content,/标题 \[REDACTED\]/); assert.doesNotMatch(content,/fake-private/);
  assert.match(await request("not-approver"),/没有待你处理/);
  const action=f.store.listOpenPresentationSlots("parent-channel").find(s=>s.disposition === "action")!;
  for (let n=0; n<120; n++) {
    const notice = JSON.parse(action.last_notice_json);
    notice.handoff.gate = `gate-${n}`;
    f.store.upsertPresentationSlot({...action, slot_key:`more:${n}`, last_notice_json:JSON.stringify(notice)});
  }
  const many=await request(); assert.ok(many.length<4000); assert.match(many,/另有 \d+ 项.*控制台/s);
});

test("Discord sends across local day boundaries to the main channel and reconciles sends across restart", async (context) => {
  const f = fixture(context);
  const d = fakeDiscord();
  f.config.global.discordPresentation.mode = "daily";
  let view = createDurablePresentation(f.store, f.config, d.port);
  await view.notify(f.intent(), f.workflow);
  f.advance(500);
  await view.notify(f.intent({ ...issue, object: { kind: "issue", number: 13 } }, "second"), f.workflow);
  f.advance(10_000);
  await view.notify(f.intent({ ...issue, object: { kind: "issue", number: 14 } }, "third"), f.workflow);
  assert.deepEqual(d.sends.map(send => send.channel), Array(3).fill("parent-channel"));
  f.config.global.discordPresentation.mode = "channel";
  view = createDurablePresentation(f.store, f.config, d.port);
  d.loseNext();
  const fourth = f.intent({ ...issue, object: { kind: "issue", number: 15 } }, "fourth");
  await assert.rejects(view.notify(fourth, f.workflow), /lost send ACK/);
  const count = d.sends.length;
  f.reopen();
  view = createDurablePresentation(f.store, f.config, d.port);
  await view.notify(fourth, f.workflow);
  assert.equal(d.sends.length, count);
  assert.equal(d.sends.at(-1)!.channel, "parent-channel");
  assert.deepEqual(d.threads, []);
});

test("Discord approval command and buttons enforce guild, version, actor, and disabled presentation", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const result = await post("approvals", id, token, { requestId: "approval-1", scope: "work", question: "Proceed?" });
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

test("Handoff approvals render bound choice buttons and deliver the exact choice receipt", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  assert.equal((await post("approvals", id, token, { requestId: "missing", scope: "work" })).status, 400);
  assert.equal((await post("approvals", id, token, { requestId: "oversized", scope: "work", question: "q".repeat(1501), handoff: handoffFixture })).status, 400);
  const { body, status } = await post("approvals", id, token, { requestId: "choose", scope: "work", handoff: handoffFixture });
  assert.equal(status, 200);
  const approval = f.store.approval(body.approvalId)!;
  assert.equal(approval.question, handoffFixture.question);
  assert.deepEqual(approval.handoff, handoffFixture);
  const d = fakeDiscord();
  f.config.global.discordPresentation.mode = "channel";
  const view = createDurablePresentation(f.store, f.config, d.port);
  await view.approval(f.store.transaction(id)!, approval);
  const buttons = d.sends[0].components![0].components;
  const longest = handoffFixture.options![1].id;
  const encoded = Buffer.from(approval.approvalId, "hex").toString("base64url");
  assert.match(d.sends[0].content, /需你拍板/);
  assert.deepEqual(buttons.map(({ label, style, disabled }) => [label, style, disabled]), [
    ["方案甲", ButtonStyle.Success, false], ["方案乙", ButtonStyle.Primary, false],
    ["方案丙", ButtonStyle.Primary, false], ["再讨论", ButtonStyle.Primary, false],
  ]);
  assert.equal(buttons[0].custom_id, `approval:choice:${approval.approvalId}:1:use-a`);
  assert.equal(buttons[1].custom_id, `approval:c:${encoded}:1:${longest}`);
  assert.deepEqual(parseApprovalButton(buttons[0].custom_id), { approvalId: approval.approvalId, version: 1, decision: "choice", choice: "use-a" });
  for (const length of [2, 3]) {
    const handoff = { ...handoffFixture, options: handoffFixture.options!.slice(0, length) };
    assert.equal(approvalButtons({ ...approval, handoff })[0].components.length, length);
  }
  const wide = approvalButtons({ ...approval, version: 999999999 })[0].components[1];
  assert.ok(wide.custom_id.length <= 100);
  assert.deepEqual(parseApprovalButton(wide.custom_id), { approvalId: approval.approvalId, version: 999999999, decision: "choice", choice: longest });
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const malformed = encoded.slice(0, -1) + alphabet[alphabet.indexOf(encoded.at(-1)!) + 1];
  for (const input of [`approval:choice:${approval.approvalId}:1:${longest}`, `approval:c:${malformed}:1:use-a`,
    `approval:c:${encoded.slice(1)}:1:use-a`, `approval:c:${encoded}:01:use-a`, `${buttons[0].custom_id}\n`]) {
    assert.equal(parseApprovalButton(input), undefined);
  }
  await assert.rejects(f.runtime.discordReply(approval.approvalId, 1, actor, { decision: "choice", choice: "unknown", evidence: "bad-choice" }),
    { status: 400, message: "invalid_approval_choice" });
  assert.equal(f.store.approval(approval.approvalId)?.receipt, null);
  const responses: string[] = [];
  await handleApprovalButtonInteraction(f.runtime, { id: "option-click", customId: buttons[1].custom_id, guildId: guild,
    user: { id: actor.id, bot: false }, deferReply: async () => {}, editReply: async (reply) => { responses.push(reply); } });
  assert.deepEqual(responses, ["已提交选择，事务将继续推进。"]);
  await assert.rejects(f.runtime.discordReply(approval.approvalId, 1, actor, { decision: "choice", choice: "use-a", evidence: "conflict" }),
    /approval_decision_conflict/);
  await f.runtime.processOnce();
  assert.deepEqual(f.messages.find(({ message }) => message.type === "approval-decision")?.message.receipt,
    { decision: "choice", choice: longest, actor: actor.id, channel: "discord", evidence: "discord-interaction:option-click" });
  await view.approval(f.store.transaction(id)!, f.store.approval(approval.approvalId)!);
  assert.equal(d.edits[0].disabled, true);
});

test("Discord approval mentions carry notes, reasons and free replies through to Lead", async (context) => {
  for (const [decision, reason, response] of [["approve", "keep the tests", "已登记批准，事务将继续推进。"], ["reject", "needs proof", "已登记拒绝。"],
    ["reply", "Use the alternative plan.\nPlease include the evidence.", "已提交回复，事务将继续推进。"]] as const) {
    await context.test(decision, async (child) => {
      const f = fixture(child);
      const { id, token } = await f.launch();
      const post = await http(child, f);
      const handoff = { summary: "s".repeat(2000) };
      const question = decision === "reply" ? undefined : "q".repeat(1500);
      const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "work", handoff, question });
      assert.equal(status, 200);
      const approvalId = body.approvalId as string;
      assert.equal(f.store.approval(approvalId)?.question, question ?? "s".repeat(1500));
      if (decision === "reply") {
        await assert.rejects(f.runtime.discordReply(approvalId, undefined, actor, { decision, evidence: "empty", reason: "  " }), /invalid_approval_reply/);
      }
      const handler = createMentionHandler({ guildId: guild, allowedReposAt: () => [], directChat: new Set(["channel"]),
        isDedicatedThread: () => false, shutdown: new AbortController().signal,
        fetchMessage: async () => assert.fail("unexpected fetch"), accept: async () => assert.fail("unexpected dialogue"),
        onError: assert.fail, onApproval: async (command, message) => {
          const result = await f.runtime.discordReply(command.approvalId, undefined,
            { guildId: message.guildId, id: message.author.id, bot: message.author.bot ?? false },
            { decision: command.decision, reason: command.reason, evidence: `discord-message:${message.id}` });
          return approvalReceipt(result.decision);
        },
      });
      const responses: string[] = [];
      await handler({ id: "answer", guildId: guild, channelId: "channel", author: { id: actor.id, bot: false },
        content: `<@99> ${decision} ${approvalId} ${reason}`, webhookId: null, system: false, type: MessageType.Default, reference: null }, "99", {
        sendPart: async ({ content }) => { responses.push(content!); return { id: "receipt" }; },
      });
      assert.deepEqual(responses, [response]);
      await f.runtime.processOnce();
      assert.deepEqual(f.messages.find(({ message }) => message.type === "approval-decision")?.message.receipt,
        { decision, reason, actor: actor.id, channel: "discord", evidence: "discord-message:answer" });
    });
  }
});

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

test("Discord previews scrub credentials before truncation and reconcile the original send across restart", async (context) => {
  const f = fixture(context);
  f.config.global.discordPresentation.mode = "channel";
  const d = fakeDiscord();
  const tx = f.store.admit(f.intent(), f.folder);
  const configuredSecret = "fake-literal-that-has-no-token-shape";
  const credential = `dcb_cap_${"Q".repeat(43)}`;
  const contextText = `恢复原因\n\n${configuredSecret} ${credential} ${"x".repeat(300)}`;
  const secrets = () => [configuredSecret];
  const view = () => createDurablePresentation(f.store, f.config, d.port, secrets);
  const key = `blocker:${tx.transactionId}:${tx.version}`;
  d.loseNext();
  await assert.rejects(view().blocker({ ...tx, waitingReason: contextText }), /lost send ACK/);
  const pending = f.store.effect(key)!;
  assert.equal(pending.transactionId, tx.transactionId);
  assert.equal(pending.receipt, null);
  assert.ok(pending.message_summary!.length <= 240);
  assert.match(pending.message_summary!, /阻塞待恢复/);
  assert.ok(!JSON.stringify(pending).includes(configuredSecret));
  assert.ok(!JSON.stringify(pending).includes(credential));
  assert.deepEqual(f.store.unresolvedEffects(tx.transactionId), []);
  assert.equal(f.store.mapping(key), undefined);
  f.reopen();
  await view().blocker({ ...tx, waitingReason: "new copy during recovery" });
  assert.equal(d.sends.length, 1);
  assert.equal(f.store.effect(key)?.receipt, "message-1");
  assert.equal(f.store.effect(key)?.message_summary, pending.message_summary);
  assert.deepEqual({ ...f.store.mapping(key) }, { key, channel_id: "parent-channel", message_id: "message-1", thread_id: null, format_version: "v2" });
  const nextVersion = tx.version + 1;
  await createDurablePresentation(f.store, f.config, d.port, () => undefined)
    .blocker({ ...tx, version: nextVersion, waitingReason: configuredSecret });
  const withoutSummary = f.store.effect(`blocker:${tx.transactionId}:${nextVersion}`)!;
  assert.equal(withoutSummary.receipt, "message-2");
  assert.equal(withoutSummary.message_summary, null);
});

test("Discord blocker previews redact credentials joined by normalization before persisting them", async (context) => {
  const f = fixture(context);
  f.config.global.discordPresentation.mode = "channel";
  const d = fakeDiscord();
  const tx = f.store.admit(f.intent(), f.folder);
  const configuredSecret = "synthetic-preview-credential";
  const view = createDurablePresentation(f.store, f.config, d.port, () => [configuredSecret]);

  await view.blocker({ ...tx, waitingReason: "恢复原因\nsynthetic-preview-`credential synthetic-preview-\u0000credential" });

  const [{ message_summary }] = select(f, "SELECT message_summary FROM transaction_effects WHERE key = ?",
    `blocker:${tx.transactionId}:${tx.version}`);
  assert.match(String(message_summary), /阻塞待恢复/);
  assert.match(f.store.listOpenPresentationSlots("parent-channel")[0].last_notice_json, /恢复原因.*REDACTED.*REDACTED/s);
});

test("operator authentication registers rotated viewer credentials before Discord previews are persisted", async (context) => {
  const f = fixture(context);
  f.config.global.discordPresentation.mode = "channel";
  const viewerEnv = "DURABLE_PREVIEW_TEST_VIEWER";
  const operatorEnv = "DURABLE_PREVIEW_TEST_OPERATOR";
  const relayEnv = "DURABLE_PREVIEW_TEST_RELAY";
  const initialViewer = "preview-original-viewer-fixture";
  const rotatedViewer = "preview-rotated-viewer-fixture";
  const operator = "preview-operator-fixture";
  const relay = "preview-relay-fixture";
  for (const [name, value] of [[viewerEnv, initialViewer], [operatorEnv, operator], [relayEnv, relay]]) {
    const previous = process.env[name];
    context.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
  f.config.instance.web = { secretRef: `env:${viewerEnv}`, operatorSecretRef: `env:${operatorEnv}` };
  f.config.instance.relay.secretRef = `env:${relayEnv}`;
  const { resolveOperatorCredential, presentationSecrets } = createPreviewSecretCache(f.config.instance, []);
  const server = await openDurableCallbacks(f.runtime, { port: 0, operatorSecret: resolveOperatorCredential });
  context.after(server.close);
  const retry = () => fetch(`${server.url}/v1/operator/transactions/retry`, {
    method: "POST", headers: { authorization: `Bearer ${operator}` },
  });

  process.env[viewerEnv] = rotatedViewer;
  // Authentication succeeds and the handler reaches media-type validation before any retry runs.
  assert.equal((await retry()).status, 415);
  const tx = f.store.admit(f.intent(), f.folder);
  const view = createDurablePresentation(f.store, f.config, fakeDiscord().port, presentationSecrets);
  await view.blocker({ ...tx, waitingReason: `${initialViewer} ${rotatedViewer} ${operator} ${relay}` });
  const [{ message_summary }] = select(f, "SELECT message_summary FROM transaction_effects WHERE key = ?",
    `blocker:${tx.transactionId}:${tx.version}`);
  assert.match(String(message_summary), /阻塞待恢复/);
  assert.match(f.store.listOpenPresentationSlots("parent-channel")[0].last_notice_json, /\[REDACTED\] \[REDACTED\] \[REDACTED\] \[REDACTED\]/);

  process.env[viewerEnv] = operator;
  assert.equal((await retry()).status, 401);
  delete process.env[viewerEnv];
  assert.equal((await retry()).status, 401);
});

test("Discord and GitHub decisions race through real SQLite CAS, restart consumes the winning decision once", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const approval = await post("approvals", id, token, { requestId: "approve-review", scope: "pr-review", question: "Accept review?" });
  const approvalId = approval.body.approvalId as string;
  await post("subscriptions", id, token, { requestId: "sub", operation: "register",
    eventActions: [{ event: "pull_request_review", actions: ["submitted"] }, { event: "issue_comment", actions: ["created"] }] });
  f.advance(3_600_000 * 26);
  f.reopen();
  await f.runtime.processOnce();
  assert.equal(f.store.pendingApproval(id)?.approvalId, approvalId);
  routeEvent(f, pr, "issue_comment", "created", { commentId: 7 });
  await consume(f);
  await f.runtime.processOnce();
  assert.equal(f.store.pendingApproval(id)?.approvalId, approvalId);
  assert.equal(select(f, "SELECT * FROM approval_audit").length, 0);
  f.review = { actor: "61", decision: "approve", headSha: head, submittedAt: f.now };
  const updatedAt = new Date(f.now).toISOString();
  routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId: 190, updatedAt });
  await consume(f);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.reviewRead = async () => { started.resolve(); await release.promise; };
  const github = f.runtime.processOnce();
  await started.promise;
  const discord = f.runtime.discordReply(approvalId, 1, actor, { decision: "reject", evidence: "discord-disagreement" });
  release.resolve();
  await Promise.allSettled([discord, github]);
  const outcomes = select(f, "SELECT outcome FROM approval_audit ORDER BY outcome").map(({ outcome }) => outcome);
  assert.deepEqual(outcomes, ["accepted", "conflict"]);
  const winning = f.store.approval(approvalId)!.receipt!;
  assert.ok(winning.channel === "discord" || winning.channel === "github");
  f.advance(61_000);
  f.reopen();
  await f.runtime.processOnce();
  await f.runtime.processOnce();
  const sent = f.messages.filter(({ message }) => message.type === "approval-decision");
  assert.ok(sent.length >= 1);
  assert.equal(new Set(sent.map(({ message }) => message.requestId)).size, 1);
  assert.equal(select(f, "SELECT * FROM transaction_effects WHERE kind = 'approval-delivery'").length, 1);
  assert.equal(select(f, "SELECT count(*) AS n FROM approvals WHERE consumed_at IS NOT NULL")[0].n, 1);
  assert.equal(f.store.approval(approvalId)!.receipt?.decision, winning.decision);
});

test("a committed decision survives process loss before consumption and retries until durably acknowledged", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  let post = await http(context, f);
  const { body } = await post("approvals", id, token, { requestId: "approval", scope: "work", question: "Proceed?" });
  await f.runtime.discordReply(body.approvalId, body.version, actor, { decision: "approve", evidence: "discord-click" });
  assert.equal(f.store.readyApprovals(id).length, 1);
  assert.equal(f.messages.length, 0);
  f.advance(61_000);
  f.reopen();
  await f.runtime.processOnce();
  assert.equal(f.store.readyApprovals(id).length, 0);
  assert.equal(f.messages.length, 1);
  const { requestId } = f.messages[0].message;
  f.advance(16_000);
  await f.runtime.processOnce();
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[1].message.requestId, requestId);
  post = await http(context, f);
  const current = f.store.transaction(id)!;
  assert.equal((await post("phase", id, f.launches.at(-1)!.token, { requestId: "receipt", version: current.version, phase: "work", status: "running",
    summary: "Approval received", approvalRequestId: requestId })).status, 200);
  f.advance(16_000);
  await f.runtime.processOnce();
  assert.equal(f.messages.length, 2);
  assert.equal(select(f, "SELECT count(*) AS n FROM transaction_effects WHERE kind = 'approval-delivery' AND receipt IS NOT NULL")[0].n, 1);
});

test("an unacknowledged approval retry replaces stale authorization with a separately keyed invalidation", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const { body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
  await f.runtime.discordReply(body.approvalId, body.version, actor, { decision: "approve", evidence: "discord-click" });
  f.failSend = true;
  await f.runtime.processOnce();
  const original = structuredClone(f.messages[0].message);
  assert.equal(original.type, "approval-decision");
  assert.equal((original.receipt as { decision: string }).decision, "approve");
  f.pr = { ...prState, headSha: "b".repeat(40) };
  f.advance(16_000);
  const reads = f.reads;
  await f.runtime.processOnce();
  assert.ok(f.reads > reads);
  assert.deepEqual(f.messages[0].message, original);
  assert.equal(f.messages.length, 2);
  const notice = f.messages[1].message;
  assert.equal(notice.type, "approval-invalidation");
  assert.equal(notice.invalidated, "github_object_changed");
  assert.equal(notice.receipt, null);
  assert.notEqual(notice.requestId, original.requestId);
  assert.equal(notice.supersedesRequestId, original.requestId);
  assert.equal(f.store.approval(body.approvalId)?.receipt?.decision, "approve");
});

test("a native GitHub review dismissed before consumption is invalidated even when PR SHA is unchanged", async (context) => {
  const scenarios = [["webhook", true], ["webhook", false], ["polling", true], ["polling", false]] as const;
  for (const [source, webhook] of scenarios) await context.test(`${source} commit, dismissal webhook ${webhook ? "received" : "missing"}`, async (child) => {
    const f = fixture(child);
    f.lease = 3_600_000;
    f.reopen();
    const details = pauseRead(child);
    const review = { actor: "61", decision: "approve" as const, headSha: head, submittedAt: f.now + 5_000 };
    if (source === "polling") {
      f.approvalReviews = async () => [{ ...review, reviewId: 21 }];
      f.reviewRead = () => details.wait();
      f.reopen();
    }
    const { id, token } = await f.launch(pr);
    const post = await http(child, f);
    const { body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
    f.advance(5_000);
    const submitted = new Date(f.now).toISOString();
    f.review = review;
    const peers = await occupySlots(f, 2);
    if (source === "webhook") {
      routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId: 21, updatedAt: submitted });
      await consume(f);
      await f.runtime.processOnce();
    } else {
      f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1000 - 5_000);
      const ticking = f.runtime.processOnce();
      await details.started;
      details.release();
      await ticking;
    }
    const original = f.store.readyApprovals(id)[0]?.receipt;
    assert.deepEqual(original?.review, { reviewId: 21, author: "61", headSha: head, state: "APPROVED" });
    assert.equal(f.messages.length, 0);
    f.review = undefined;
    if (webhook) {
      routeEvent(f, pr, "pull_request_review", "dismissed", { headSha: head, reviewId: 21, updatedAt: submitted });
      await consume(f);
      assert.equal(select(f, "SELECT * FROM native_action_events").length, 1);
    }
    const reads = f.reviewReads;
    f.advance(16_000);
    f.store.phase(f.store.transaction(peers[0])!, "done", "completed", "done", null, null);
    await f.runtime.processOnce();
    assert.ok(f.reviewReads > reads);
    assert.equal(f.messages.length, 1);
    assert.equal(f.messages[0].message.type, "approval-invalidation");
    const notice = f.messages[0].message;
    assert.equal(notice.invalidated, "github_review_invalidated");
    assert.equal(f.store.approval(body.approvalId)?.receipt?.channel, "github");
    assert.deepEqual(f.store.approval(body.approvalId)?.receipt, original);
    assert.equal(f.store.approval(body.approvalId)?.version, 3);
    assert.equal(notice.requestId, stableKey("approval-revocation", body.approvalId));
    assert.equal(notice.supersedesRequestId, stableKey("approval-delivery", body.approvalId));
    assert.deepEqual(select(f, "SELECT key FROM transaction_effects WHERE kind = 'approval-revocation'"), [{ key: notice.requestId }]);
    assert.deepEqual(select(f, "SELECT outcome, evidence FROM approval_audit"), [{ outcome: "accepted", evidence: original?.evidence }]);
    assert.equal((await post("deliveries/ack", id, f.launches.at(-1)!.token, { requestId: "ack-revocation", approvalRequestId: notice.requestId })).status, 200);
    f.advance(16_000);
    await f.runtime.processOnce();
    assert.equal(f.messages.length, 1);
  });
});

test("dismissal of a consumed review does not unpark a newer approval and its notice has a separate ACK", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const first = await post("approvals", id, token, { requestId: "approval-a", scope: "pr-review", question: "First?" });
  f.advance(1000);
  const submitted = new Date(f.now).toISOString();
  f.review = { actor: "61", decision: "approve", headSha: head, submittedAt: f.now };
  routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId: 21, updatedAt: submitted });
  await consume(f);
  await f.runtime.processOnce();
  let liveToken = f.launches.findLast(({ tx }) => tx.transactionId === id)!.token;
  const original = f.messages.find(({ message }) => message.approvalId === first.body.approvalId)!.message;
  assert.equal((await post("deliveries/ack", id, liveToken, { requestId: "ack-a", approvalRequestId: original.requestId })).status, 200);
  const second = await post("approvals", id, liveToken, { requestId: "approval-b", scope: "work", question: "Second?" });
  assert.equal(second.status, 200);
  f.review = undefined;
  routeEvent(f, pr, "pull_request_review", "dismissed", { headSha: head, reviewId: 21, updatedAt: submitted });
  await consume(f);
  await f.runtime.processOnce();
  const parked = f.store.transaction(id)!;
  assert.equal(parked.status, "waiting-approval");
  assert.equal(f.store.pendingApproval(id)?.approvalId, second.body.approvalId);
  assert.equal(f.messages.some(({ message }) => message.type === "approval-invalidation"), false);
  assert.deepEqual(await post("phase", id, liveToken, { requestId: "cannot-advance", version: parked.version,
    status: "running", phase: "work", summary: "new work" }), notRunning);
  const answer = await f.runtime.discordReply(second.body.approvalId, second.body.version, actor, { decision: "approve", evidence: "discord-b" });
  assert.equal(answer.decision, "approve");
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "running");
  liveToken = f.launches.findLast(({ tx }) => tx.transactionId === id)!.token;
  const notice = f.messages.find(({ message }) => message.type === "approval-invalidation")!.message;
  assert.equal(notice.approvalId, first.body.approvalId);
  assert.equal((await post("deliveries/ack", id, liveToken, { requestId: "ack-revocation", approvalRequestId: notice.requestId })).status, 200);
});

test("a committed approval whose GitHub scope drifted before recovery is retained as history and delivered as invalidated", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const { body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
  await f.runtime.discordReply(body.approvalId, body.version, actor, { decision: "approve", evidence: "discord-click" });
  f.pr = { ...prState, headSha: "b".repeat(40) };
  f.advance(61_000);
  f.reopen();
  await f.runtime.processOnce();
  const sent = f.messages.find(({ message }) => message.type === "approval-invalidation")?.message;
  assert.equal(sent?.invalidated, "github_object_changed");
  assert.equal(sent?.receipt, null);
  assert.equal(f.store.approval(body.approvalId)?.receipt?.decision, "approve");
});

test("GitHub review read failures preserve explicit delivery and later settle the same pending approval", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  await post("subscriptions", id, token, { requestId: "sub", operation: "register",
    eventActions: [{ event: "pull_request_review", actions: ["submitted"] }] });
  const { body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
  f.advance(5_000);
  const published = new Date(f.now).toISOString();
  f.review = { actor: "61", decision: "approve", headSha: head, submittedAt: f.now };
  f.failReview = true;
  routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId: 11, updatedAt: published });
  await consume(f);
  assert.equal(f.bus.store.pendingDeliveries()[0]?.name, "pull_request_review");
  assert.equal(f.messages.length, 0);
  await f.runtime.processOnce();
  assert.equal(f.store.approval(body.approvalId)?.receipt, null);
  assert.equal(select(f, "SELECT * FROM native_action_events").length, 1);
  f.failReview = false;
  f.advance(5_000);
  await f.runtime.processOnce();
  assert.equal(f.store.approval(body.approvalId)?.receipt?.channel, "github");
  await f.bus.processOnce();
  assert.ok(f.messages.some(({ message }) => message.type === "event-delivery" && message.name === "pull_request_review"));
  assert.equal(select(f, "SELECT * FROM native_action_events").length, 0);
  routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId: 11, updatedAt: published });
  await consume(f);
  await f.runtime.processOnce();
  assert.equal(select(f, "SELECT * FROM approval_audit").length, 1);
});

test("a missed review webhook is reconciled only when due, using the earliest authorized current-head review across pages", async (context) => {
  const f = fixture(context);
  const requestedAt = f.now;
  const submittedAt = requestedAt + 2_000;
  const iso = (value: number) => new Date(value).toISOString();
  function review(id: number, submitted = submittedAt, state = "APPROVED") {
    return { id, submitted_at: iso(submitted), commit_id: head, user: { id: 61, type: "User", login: "maintainer" }, state };
  }
  const reviewsPath = `https://api.github.com/repos/${repository.fullName}/pulls/${pr.object.number}/reviews?per_page=100`;
  const requests: string[] = [];
  const secondPage = pauseRead(context);
  let dismissed = false;
  f.approvalReviews = createGitHubApprovalReviewsReader(async (url, init) => {
    const path = String(url);
    requests.push(path);
    assert.ok(init?.signal);
    if (path === reviewsPath) return Response.json([
      { ...review(1, requestedAt), user: { id: 61, type: "Bot", login: "automation" } },
      { ...review(2, requestedAt), user: { id: 61, type: "User", login: "automation[bot]" } },
      { ...review(3, requestedAt), commit_id: "b".repeat(40) },
      review(4, requestedAt - 1_000),
      { ...review(5, requestedAt), user: { id: 62, type: "User", login: "unlisted" } },
      review(6, requestedAt, "COMMENTED"),
      review(21, submittedAt - 1_000),
      review(50),
    ], { headers: { Link: `<${reviewsPath}&page=2>; rel="next", <${reviewsPath}&page=2>; rel="last"` } });
    assert.equal(path, `${reviewsPath}&page=2`);
    await secondPage.wait();
    return Response.json([review(9, submittedAt + 1_000), review(22, submittedAt, "CHANGES_REQUESTED")]);
  });
  const detailIds: number[] = [];
  f.reviewById = async (id) => {
    detailIds.push(id);
    if (id === 21) return dismissed ? undefined : { actor: "61", headSha: head, submittedAt: submittedAt - 1_000, decision: "approve" };
    if (id === 22) return { actor: "61", headSha: head, submittedAt, decision: "reject" };
    if (id === 23) return { actor: "61", headSha: head, submittedAt, decision: "reject" };
    if (id === 24) return { actor: "61", headSha: head, submittedAt, decision: "approve" };
    assert.fail(`unexpected review detail ${id}`);
  };
  f.reopen();
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
  assert.equal(status, 200);
  const approvalId: string = body.approvalId;
  assert.equal(f.store.openApprovals()[0]?.requestedAt, requestedAt);
  const interval = f.workflow.issue.stageSource.reconcileSeconds * 1000;
  const reads = f.reads;
  await f.runtime.processOnce();
  f.advance(interval - 1);
  await f.runtime.processOnce();
  assert.equal(f.reads, reads);
  assert.deepEqual(requests, []);
  assert.equal(f.store.approval(approvalId)?.receipt, null);
  assert.equal(f.messages.length, 0);

  f.advance(1);
  f.reopen();
  const ticking = f.runtime.processOnce();
  await secondPage.started;
  try {
    assert.equal(f.store.pendingApproval(id)?.approvalId, approvalId);
    dismissed = true;
  } finally {
    secondPage.release();
    await ticking;
  }
  assert.deepEqual(requests, [reviewsPath, `${reviewsPath}&page=2`]);
  assert.deepEqual(detailIds.slice(0, 2), [21, 22]);
  assert.equal(f.store.approval(approvalId)?.version, 2);
  assert.equal(f.store.approval(approvalId)?.invalidated, null);
  const chosen = { channel: "github", actor: "61", decision: "reject",
    evidence: `github-review:${repository.id}:${pr.object.number}:22`, review: { reviewId: 22, author: "61", headSha: head, state: "CHANGES_REQUESTED" } };
  assert.deepEqual(f.store.approval(approvalId)?.receipt, chosen);
  assert.deepEqual(f.store.openApprovals(), []);
  assert.equal(select(f, "SELECT count(*) AS n FROM native_action_events")[0].n, 0);

  routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId: 22, updatedAt: iso(submittedAt) });
  await consume(f);
  assert.equal(select(f, "SELECT count(*) AS n FROM native_action_events")[0].n, 1);
  await f.runtime.processOnce();
  assert.equal(select(f, "SELECT count(*) AS n FROM native_action_events")[0].n, 0);
  assert.deepEqual(select(f, "SELECT outcome, evidence FROM approval_audit"), [{ outcome: "accepted", evidence: chosen.evidence }]);
  assert.deepEqual(f.store.approval(approvalId)?.receipt, chosen);
  for (const reviewId of [23, 24]) {
    routeEvent(f, pr, "pull_request_review", "submitted", { headSha: head, reviewId, updatedAt: iso(submittedAt) });
    await consume(f);
  }
  await f.runtime.processOnce();
  assert.deepEqual(select(f, "SELECT outcome, evidence FROM approval_audit ORDER BY rowid"), [
    { outcome: "accepted", evidence: chosen.evidence },
    { outcome: "duplicate", evidence: `github-review:${repository.id}:${pr.object.number}:23` },
    { outcome: "conflict", evidence: `github-review:${repository.id}:${pr.object.number}:24` },
  ]);
  assert.deepEqual(f.store.approval(approvalId)?.receipt, chosen);
  assert.equal(f.store.approval(approvalId)?.version, 2);
  assert.equal(requests.length, 2);
});

test("approval reconciliation preserves review order on a detail failure and skips changed detail on retry", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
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
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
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
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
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
      const { id, token } = await f.launch(pr);
      const post = await http(child, f);
      const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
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

test("polling discards review detail when the pending snapshot changes or the tick is cancelled", async (context) => {
  for (const change of ["invalidation", "completed", "waiting-human", "approval version", "approval generation",
    "transaction generation", "abort", "abort after Discord"] as const) {
    await context.test(change, async (child) => {
      const f = fixture(child);
      const { id, token } = await f.launch(pr);
      const post = await http(child, f);
      const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
      assert.equal(status, 200);
      const approvalId: string = body.approvalId;
      const first = { actor: "61", headSha: head, submittedAt: f.now + 1_000, decision: "approve" as const };
      const paused = pauseRead(child);
      const details: number[] = [];
      f.approvalReviews = async () => [{ ...first, reviewId: 21 }, { ...first, reviewId: 22 }];
      f.reviewById = async (reviewId) => {
        details.push(reviewId);
        if (reviewId === 21) await paused.wait();
        return first;
      };
      f.lease = 3_600_000;
      f.reopen();
      if (change === "invalidation") await occupySlots(f, 2);
      const controller = new AbortController();
      f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1000);
      const ticking = f.runtime.processOnce(controller.signal);
      await paused.started;
      const db = f.store.events.db;
      const view = () => ({ approval: f.store.approval(approvalId), audit: select(f, "SELECT * FROM approval_audit"),
        effects: select(f, "SELECT * FROM transaction_effects WHERE kind IN ('approval-delivery', 'approval-revocation')"),
        tx: select(f, "SELECT status, generation FROM transactions WHERE transactionId = ?", id) });
      try {
        const discord = change === "abort after Discord" ? await f.runtime.discordReply(approvalId, 1, actor,
          { decision: "approve", evidence: "discord-first" }) : null;
        switch (change) {
          case "invalidation": assert.equal(f.store.invalidate(f.store.approval(approvalId)!, "github_object_changed"), true); break;
          case "completed":
          case "waiting-human": db.prepare("UPDATE transactions SET status = ? WHERE transactionId = ?").run(change, id); break;
          case "approval version": db.prepare("UPDATE approvals SET version = version + 1 WHERE approvalId = ?").run(approvalId); break;
          case "approval generation": db.prepare("UPDATE approvals SET generation = generation + 1 WHERE approvalId = ?").run(approvalId); break;
          case "transaction generation": db.prepare("UPDATE transactions SET generation = generation + 1 WHERE transactionId = ?").run(id); break;
          case "abort":
          case "abort after Discord": controller.abort(); break;
        }
        const expected = view();
        assert.deepEqual(expected.approval?.receipt, discord);
        assert.equal(expected.audit.length, discord ? 1 : 0);
        paused.release();
        await ticking;
        assert.deepEqual(details, [21]);
        assert.deepEqual(view(), change === "invalidation" ? { ...expected, tx: [{ status: "queued", generation: 1 }] } : expected);
        if (change === "waiting-human") {
          assert.equal(f.store.pendingApproval(id)?.approvalId, approvalId);
          const reads = f.reads;
          f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1000);
          await f.runtime.processOnce();
          assert.equal(f.reads, reads);
          assert.deepEqual(view(), expected);
        }
      } finally {
        paused.release();
        await ticking;
      }
    });
  }
});

test("issue status and field webhooks invalidate pending approvals only when the live fingerprint changes", async (context) => {
  const changes = [
    { action: "status_changed", before: "ready", after: "in-progress" },
    { action: "field_added", before: null, after: "ready" },
    { action: "field_updated", before: "ready", after: "in-progress" },
    { action: "field_removed", before: "ready", after: null },
  ];
  for (const { action, before, after } of changes) {
    await context.test(action, async (child) => {
      const f = fixture(child);
      // Permit a work approval before the Issue has a Stage in this fixture.
      if (before === null) f.workflow.issue.matrix["type:tooling"][f.workflow.issue.emptyStageKey] = "EXEC";
      f.issue = { ...issueState, stage: before };
      const { id } = await parkedApproval(f, child);
      const pending = f.store.pendingApproval(id);
      assert.ok(pending);
      assert.equal(pending.invalidated, null);
      assert.equal(pending.receipt, null);

      f.advance(1_000);
      const updatedAt = new Date(f.now).toISOString();
      f.issue = { ...issueState, stage: before, updatedAt };
      routeEvent(f, issue, "issues", action, { updatedAt });
      await consume(f);
      await f.runtime.processOnce();
      assert.deepEqual(f.store.pendingApproval(id), pending);

      f.advance(1_000);
      const changedAt = new Date(f.now).toISOString();
      f.issue = { ...issueState, stage: after, updatedAt: changedAt };
      routeEvent(f, issue, "issues", action, { updatedAt: changedAt });
      assert.ok(f.now < pending.requestedAt + f.workflow.issue.stageSource.reconcileSeconds * 1_000);
      await consume(f);
      await f.runtime.processOnce();
      const invalidated = f.store.approval(pending.approvalId);
      assert.equal(invalidated?.invalidated, "github_object_changed");
      assert.equal(invalidated?.receipt, null);
      assert.equal(f.store.pendingApproval(id), undefined);
    });
  }
});

test("a GitHub field-added transaction has one main-channel approval and field changes invalidate that same card", async context => {
  for (const [action, stage] of [["field_updated", "in-progress"], ["field_removed", null]] as const) {
    await context.test(action, async child => {
      const discord = fakeDiscord();
      const edits: ReturnType<typeof renderNoticePayload>[] = [];
      const f = fixture(child, false, undefined, (store, config) => {
        config.global.discordPresentation.mode = "daily";
        return createDurablePresentation(store, config, { ...discord.port, async edit(channel, id, input, signal) {
          edits.push(renderNoticePayload(input, true));
          await discord.port.edit(channel, id, input, signal);
        } });
      });
      const channel = "parent-channel";
      f.workflow.issue.matrix["type:tooling"][f.workflow.issue.emptyStageKey] = "SILENT";
      f.workflow.issue.matrix["type:tooling"]["in-progress"] = "SILENT";
      f.issue = { ...issueState, stage: null };
      f.bus.watchIssue(issue);
      await f.bus.processOnce();
      assert.deepEqual(select(f, "SELECT revision FROM event_issue_snapshots"), [{ revision: 1 }]);
      f.advance(1_000);
      const addedAt = new Date(f.now).toISOString();
      f.issue = { ...issueState, updatedAt: addedAt };
      routeEvent(f, issue, "issues", "field_added", { updatedAt: addedAt });
      await consume(f);
      const transactions = select(f, "SELECT transactionId FROM transactions");
      assert.equal(transactions.length, 1);
      const id = transactions[0].transactionId as string;
      assert.equal(f.store.transaction(id)?.envelope.event.action, "field_added");
      assert.equal(f.store.transaction(id)?.envelope.action, "EXEC");
      assert.deepEqual(select(f, "SELECT revision FROM event_issue_snapshots"), [{ revision: 2 }]);
      f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1_000);
      const reads = f.reads;
      await f.bus.processOnce();
      await f.bus.processOnce();
      assert.ok(f.reads > reads, "the scheduled Issue snapshot actually polled GitHub");
      assert.deepEqual(select(f, "SELECT revision FROM event_issue_snapshots"), [{ revision: 2 }]);
      assert.deepEqual(select(f, "SELECT transactionId FROM transactions"), transactions);

      await f.runtime.processOnce();
      const post = await http(child, f);
      const result = await post("approvals", id, f.launches[0].token, { requestId: "work-approval", scope: "work", question: "Proceed?" });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      const { approvalId } = result.body;
      await f.runtime.processOnce();
      assert.equal(discord.sends.length, 1);
      const [sent] = discord.sends;
      assert.equal(sent.channel, channel);
      assert.ok(sent.components?.[0].components.every(button => !button.disabled));
      assert.equal(resolveReplyTargetContext(f.store, channel, sent.id, [repository.fullName])?.transaction?.id, id);

      f.advance(1_000);
      const changedAt = new Date(f.now).toISOString();
      f.issue = { ...issueState, stage, updatedAt: changedAt };
      routeEvent(f, issue, "issues", action, { updatedAt: changedAt });
      await consume(f);
      assert.deepEqual(f.store.nativeActions<{ action: string }>().map(pointer => pointer.action), [action]);
      await f.runtime.processOnce();
      const approval = f.store.approval(approvalId)!;
      assert.equal(approval.invalidated, "github_object_changed");
      assert.equal(approval.scope, "work");
      assert.equal(approval.receipt, null);
      assert.deepEqual(discord.edits, [{ channel, id: sent.id, disabled: true }]);
      assert.match(JSON.stringify(edits[0]), /已失效/);
      const decisions = JSON.parse(JSON.stringify(edits[0])).components[0].components.flatMap((component: { components?: { custom_id?: string; disabled?: boolean }[] }) =>
        (component.components ?? []).filter(button => button.custom_id?.startsWith("approval")));
      assert.equal(decisions.length, 3);
      assert.ok(decisions.every((button: { disabled: boolean }) => button.disabled));
      assert.equal(f.store.mapping(`approval-view:${approvalId}:${approval.version}`)?.message_id, sent.id);
      assert.equal(discord.sends.length, 1);
      assert.deepEqual(discord.threads, []);
      assert.deepEqual(select(f, "SELECT transactionId FROM transactions"), transactions);
    });
  }
});

test("a lifecycle merge after an open PR read records pr_merged in the tick and Discord paths", async (context) => {
  for (const source of ["polling", "Discord"]) await context.test(source, async (child) => {
    const f = fixture(child);
    const { id, token } = await f.launch(pr);
    const post = await http(child, f);
    const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "work", question: "Accept?" });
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

test("polling rechecks the object when the approval timeline is unavailable", async (context) => {
  for (const [code, object] of [[404, "unchanged"], [410, "unchanged"], [404, "merged"],
    [410, "closed"], [404, "missing"]] as const) {
    await context.test(`${code}, ${object}`, async (child) => {
      const f = fixture(child);
      const { id, token } = await f.launch(pr);
      const post = await http(child, f);
      const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
      assert.equal(status, 200);
      const requestedAt = f.now;
      const review = { actor: "61", headSha: head, submittedAt: requestedAt + 1_000, decision: "approve" as const };
      let timelineReads = 0;
      let reviewLists = 0;
      let timelineAvailable = false;
      const timeline = createGitHubApprovalLifecycleReader(async (url) => {
        assert.equal(new URL(String(url)).pathname, `/repos/${repository.fullName}/issues/${pr.object.number}/timeline`);
        timelineReads++;
        if (timelineAvailable) return Response.json([]);
        if (object === "missing") f.beforeObjectRead = () => { throw new GitHubObjectUnavailable(404); };
        if (object === "merged" || object === "closed") {
          f.pr = { ...prState, state: "closed", merged: object === "merged", closedAt: new Date(f.now).toISOString() };
        }
        return new Response(null, { status: code });
      });
      f.sameRound = () => timeline(pr, f.workflow, requestedAt);
      f.approvalReviews = async () => {
        reviewLists++;
        return [{ ...review, reviewId: 21 }];
      };
      f.review = review;
      f.reopen();
      if (object === "unchanged") f.probe = "offline";
      const interval = f.workflow.issue.stageSource.reconcileSeconds * 1000;
      const reads = f.reads;
      f.advance(interval);
      await f.runtime.processOnce();
      assert.equal(timelineReads, 1);
      assert.equal(f.reads, reads + 2);
      assert.equal(reviewLists, 0);
      assert.equal(f.reviewReads, 0);
      assert.equal(f.store.approval(body.approvalId)?.receipt, null);
      assert.deepEqual(select(f, "SELECT outcome FROM approval_audit"), []);

      if (object !== "unchanged") {
        const reason = object === "merged" ? "pr_merged" : "github_object_changed";
        assert.equal(f.store.approval(body.approvalId)?.version, 2);
        assert.equal(f.store.approval(body.approvalId)?.invalidated, reason);
        assert.deepEqual(f.messages.map(({ message }) => [message.type, message.invalidated]), [["approval-invalidation", reason]]);
        return;
      }

      const pending = f.store.approval(body.approvalId);
      assert.equal(pending?.version, 1);
      assert.equal(pending?.invalidated, null);
      assert.equal(f.messages.length, 0);
      assert.deepEqual(select(f, "SELECT key FROM transaction_effects WHERE kind = 'approval-revocation'"), []);
      timelineAvailable = true;
      f.advance(interval - 1);
      await f.runtime.processOnce();
      assert.equal(timelineReads, 1);
      assert.deepEqual(f.store.approval(body.approvalId), pending);
      f.advance(1);
      await f.runtime.processOnce();
      assert.equal(timelineReads, 5, "polling plus pre-delivery revalidation after resuming");
      assert.equal(reviewLists, 1);
      assert.equal(f.reviewReads, 3);
      assert.equal(f.store.approval(body.approvalId)?.version, 2);
      assert.equal(f.store.approval(body.approvalId)?.invalidated, null);
      const evidence = `github-review:${repository.id}:${pr.object.number}:21`;
      assert.equal(f.store.approval(body.approvalId)?.receipt?.evidence, evidence);
      assert.deepEqual(select(f, "SELECT outcome, evidence FROM approval_audit"), [{ outcome: "accepted", evidence }]);
      assert.deepEqual(f.messages.map(({ message }) => message.type), ["approval-decision"]);
    });
  }
});

test("periodic lifecycle invalidation cannot overwrite a concurrent Discord approval", { timeout: 5000 }, async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "work", question: "Accept?" });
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
      const { id, token } = await f.launch(pr);
      const post = await http(child, f);
      const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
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

test("approval reconciliation invalidates missing, changed, closed and merged objects without a webhook", async (context) => {
  for (const scenario of ["missing", "head changed", "reopened", "closed", "merged", "merged while listing reviews"]) await context.test(scenario, async (child) => {
    const f = fixture(child);
    const { id, token } = await f.launch(pr);
    const post = await http(child, f);
    const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
    assert.equal(status, 200);
    let reviewRequests = 0;
    const mergedWhileListing = scenario === "merged while listing reviews";
    f.approvalReviews = async () => {
      reviewRequests++;
      if (!mergedWhileListing) return [];
      f.pr = { ...prState, state: "closed", closedAt: new Date(f.now).toISOString(), merged: true };
      return [{ reviewId: 21, actor: "61", headSha: head, submittedAt: f.now, decision: "approve" }];
    };
    if (mergedWhileListing) f.reviewById = async () => ({ actor: "61", headSha: head, submittedAt: f.now, decision: "approve" });
    f.reopen();
    const interval = f.workflow.issue.stageSource.reconcileSeconds * 1000;
    f.advance(interval - 1);
    if (scenario === "missing") f.beforeObjectRead = () => { throw new GitHubObjectUnavailable(404); };
    else if (scenario === "head changed") f.pr = { ...prState, headSha: "b".repeat(40) };
    else if (scenario === "reopened") f.sameRound = false;
    else if (!mergedWhileListing) f.pr = { ...prState, state: "closed", closedAt: new Date(f.now).toISOString(), merged: scenario === "merged" };
    await f.runtime.processOnce();
    assert.equal(f.store.pendingApproval(id)?.approvalId, body.approvalId);
    f.advance(1);
    await f.runtime.processOnce();
    const reason = scenario === "merged" || mergedWhileListing ? "pr_merged" : "github_object_changed";
    assert.equal(f.store.approval(body.approvalId)?.invalidated, reason);
    assert.equal(f.store.approval(body.approvalId)?.receipt, null);
    assert.deepEqual(f.store.openApprovals(), []);
    assert.equal(reviewRequests, Number(mergedWhileListing));
    assert.ok(f.messages.some(({ message }) => message.type === "approval-invalidation" && message.invalidated === reason));
  });
});

test("polling invalidates object changes during the review list before reading candidate detail", async (context) => {
  for (const change of ["missing", "closed", "merged", "head", "draft", "round", "scope"] as const) {
    await context.test(change, async (child) => {
      const f = fixture(child);
      const { id, token } = await f.launch(pr);
      const post = await http(child, f);
      const { status, body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
      assert.equal(status, 200);
      const listing = pauseRead(child);
      const submittedAt = f.now + 1_000;
      f.approvalReviews = async () => {
        await listing.wait();
        return [{ reviewId: 21, actor: "61", headSha: head, submittedAt, decision: "approve" }];
      };
      f.reopen();
      f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1000);
      const ticking = f.runtime.processOnce();
      await listing.started;
      try {
        assert.equal(f.store.pendingApproval(id)?.approvalId, body.approvalId);
        switch (change) {
          case "missing": f.beforeObjectRead = () => { throw new GitHubObjectUnavailable(404); }; break;
          case "closed":
          case "merged": f.pr = { ...prState, state: "closed", merged: change === "merged", closedAt: new Date(f.now).toISOString() }; break;
          case "head": f.pr = { ...prState, headSha: "b".repeat(40) }; break;
          case "draft": f.pr = { ...prState, draft: true }; break;
          case "round": f.sameRound = false; break;
          case "scope": f.pr = { ...prState, scopeFingerprint: "changed-scope" }; break;
        }
      } finally {
        listing.release();
        await ticking;
      }
      const reason = change === "merged" ? "pr_merged" : "github_object_changed";
      assert.equal(f.reviewReads, 0);
      assert.equal(f.store.approval(body.approvalId)?.receipt, null);
      assert.equal(f.store.approval(body.approvalId)?.invalidated, reason);
      assert.equal(f.store.approval(body.approvalId)?.version, 2);
      assert.deepEqual(select(f, "SELECT outcome FROM approval_audit"), []);
      assert.deepEqual(f.messages.map(({ message }) => [message.type, message.invalidated]), [["approval-invalidation", reason]]);
    });
  }
});

test("one approval's transient read failure leaves other approvals and transaction ticks progressing, then retries at the next interval", async (context) => {
  const f = fixture(context);
  const post = await http(context, f);
  const peer = { repository, object: { kind: "pull_request", number: pr.object.number + 1 } } as const;
  const primaryTx = await f.launch(pr);
  const first = await post("approvals", primaryTx.id, primaryTx.token, { requestId: "first", scope: "pr-review", question: "First?" });
  const peerTx = await f.launch(peer, "peer-approval");
  const second = await post("approvals", peerTx.id, peerTx.token, { requestId: "second", scope: "pr-review", question: "Second?" });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const requests: number[] = [];
  let failFirst = true;
  const submittedAt = f.now + 1_000;
  f.approvalReviews = async (ref) => {
    requests.push(ref.object.number);
    if (ref.object.number === pr.object.number && failFirst) throw new Error("transient GitHub review read timeout");
    return [{ reviewId: ref.object.number, actor: "61", headSha: head, submittedAt, decision: "approve" }];
  };
  f.review = { actor: "61", headSha: head, submittedAt, decision: "approve" };
  f.reopen();
  const interval = f.workflow.issue.stageSource.reconcileSeconds * 1000;
  f.advance(interval);
  await f.runtime.processOnce();
  assert.deepEqual(requests, [pr.object.number, peer.object.number]);
  assert.equal(f.store.approval(first.body.approvalId)?.receipt, null);
  assert.equal(f.store.approval(second.body.approvalId)?.receipt?.decision, "approve");
  assert.ok(f.messages.some(({ message }) => message.type === "approval-decision" && message.approvalId === second.body.approvalId));

  failFirst = false;
  f.advance(interval - 1);
  await f.runtime.processOnce();
  assert.deepEqual(requests, [pr.object.number, peer.object.number]);
  assert.equal(f.store.approval(first.body.approvalId)?.receipt, null);
  f.advance(1);
  await f.runtime.processOnce();
  assert.deepEqual(requests, [pr.object.number, peer.object.number, pr.object.number]);
  assert.equal(f.store.approval(first.body.approvalId)?.receipt?.decision, "approve");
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
      const { id, token } = await f.launch(ref);
      const post = await http(child, f);
      const receipt = await post("approvals", id, token, { requestId: "a", scope: ref === issue ? "work" : "pr-review", question: "Proceed?" });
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

test("an execution-linked review session and an unmatched PR route contend on the same EventBus claim", async (context) => {
  const f = fixture(context);
  const execution = await f.launch(issue);
  f.related = true;
  const linked = await f.runtime.bindReviewSession(execution.id, f.store.transaction(execution.id)!, pr.object.number, "linked-review", "terminal-review");
  routeEvent(f, pr, "pull_request", "opened", { headSha: head, updatedAt: time });
  await consume(f);
  await f.runtime.processOnce();
  const independent = f.launches.find(({ tx }) => tx.envelope.action === "REVIEW")!;
  assert.ok(independent);
  const post = await http(context, f);
  const target = { number: pr.object.number, headSha: head };
  const claim = (operation: string) => ({ ...target, operation });
  const aux = (requestId: string, review: object) => post("phase", execution.id, linked.token, { ...linked.binding, requestId, review });
  const direct = (requestId: string, review: object) => post("phase", independent.tx.transactionId, independent.token, { requestId, review });
  assert.equal((await post("phase", execution.id, execution.token, { requestId: "bad-role", review: claim("claim") })).status, 403);
  const [a, b] = await Promise.all([aux("claim-linked", claim("claim")), direct("claim-direct", claim("claim"))]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual([a.body.status, b.body.status].sort(), ["claimed", "pending"]);
  assert.equal(a.body.reviewKey, b.body.reviewKey);
  const winner = a.body.status === "claimed" ? aux : direct;
  const loser = a.body.status === "claimed" ? direct : aux;
  const [permit, blocked] = await Promise.all([winner("begin-winner", claim("begin")), loser("begin-loser", claim("begin"))]);
  assert.equal(permit.body.status, "publish");
  assert.equal(blocked.body.status, "pending");
  assert.deepEqual(await f.bus.publishReview(pr, head, "separate-api-caller", {
    reconcile: async () => assert.fail("worker already owns publication"),
    publish: async () => assert.fail("worker already owns publication"),
  }), { status: "pending" });
  assert.equal((await winner("second-attempt", claim("begin"))).body.status, "pending");
  f.publishedReview = false;
  assert.equal((await winner("fake-receipt", { ...claim("receipt"), reviewId: 7 })).status, 409);
  f.publishedReview = true;
  assert.equal((await winner("receipt", { ...claim("receipt"), reviewId: 7 })).body.status, "published");
  assert.deepEqual((await loser("check-result", claim("claim"))).body.receipt, { reviewId: 7 });
  assert.equal(select(f, "SELECT * FROM event_reviews").length, 1);
  assert.equal(select(f, "SELECT * FROM transaction_effects WHERE kind = 'review-publication'").length, 1);
});

test("completing a primary review before publication invalidates its cached claim", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const claim = { requestId: "claim", review: { operation: "claim", number: pr.object.number, headSha: head } };
  const original = await post("phase", id, token, claim);
  assert.equal(original.status, 200);
  assert.equal(original.body.status, "claimed");
  assert.equal(select(f, "SELECT 1 FROM transaction_review_claims").length, 1);
  assert.equal(select(f, "SELECT 1 FROM event_reviews").length, 1);
  assert.equal((await post("phase", id, token, { requestId: "done", status: "completed", version: f.store.transaction(id)!.version,
    phase: "done", summary: "No review needed" })).status, 200);
  assert.equal(select(f, "SELECT 1 FROM transaction_review_claims").length, 0);
  assert.equal(select(f, "SELECT 1 FROM event_reviews").length, 0);
  assert.equal(select(f, "SELECT 1 FROM transaction_effects WHERE kind = 'review-publication'").length, 0);

  f.reopen();
  const replay = await http(context, f);
  const released = { status: 409, body: { error: "review_claim_released" } };
  assert.deepEqual(await replay("phase", id, token, { ...claim, review: { ...claim.review, headSha: "b".repeat(40) } }),
    { status: 409, body: { error: "callback_request_conflict" } });
  assert.deepEqual(await replay("phase", id, token, claim), released);

  const competitor = f.intent(pr, "review-after-completion");
  await f.runtime.dispatch(competitor, f.workflow);
  await f.runtime.processOnce();
  const next = f.launches[1];
  assert.deepEqual(await replay("phase", next.tx.transactionId, next.token, { ...claim, requestId: "new-claim" }), original);
  assert.deepEqual(await replay("phase", id, token, claim), released);
});

test("operator recovery reconciles a review whose publisher exited before its local receipt", async (context) => {
  for (const landed of [false, true]) await context.test(landed ? "POST landed" : "POST never sent", async (child) => {
    const f = fixture(child);
    const launch = await f.launch(pr);
    const { id } = launch;
    let { token } = launch;
    let post = await http(child, f);
    const review = { number: pr.object.number, headSha: head };
    const claim = await post("phase", id, token, { requestId: "claim", review: { ...review, operation: "claim" } });
    const begin = await post("phase", id, token, { requestId: "begin", review: { ...review, operation: "begin" } });
    assert.equal(claim.body.status, "claimed");
    assert.equal(begin.body.status, "publish");
    const originalClaim = { requestId: "claim", review: { ...review, operation: "claim" } };
    assert.deepEqual(await post("phase", id, token, originalClaim), claim);
    f.probe = "exited";
    await f.runtime.processOnce();
    const waiting = f.store.transaction(id)!;
    assert.equal(waiting.status, "waiting-human");
    assert.equal(waiting.waitingReason, `side_effect_unknown:${begin.body.publicationId}`);
    const reads: string[] = [];
    let inaccessible = true;
    const authored = { id: 67, user: { type: "Bot", login: "independent[bot]" }, commit_id: head, state: "COMMENTED",
      body: `<!-- durable-review:${claim.body.reviewKey} -->`, submitted_at: time };
    f.reconcilePublication = createReviewPublicationReconciler(async (input) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, "/repos/sandbox/project/pulls/29/reviews");
      const page = url.searchParams.get("page")!;
      reads.push(page);
      if (inaccessible) return new Response(null, { status: 403 });
      if (page === "1") return Response.json([{ ...authored, user: { type: "Bot", login: "other[bot]" } },
        { ...authored, commit_id: "b".repeat(40) }], { headers: { link: `<${url.origin}${url.pathname}?page=2>; rel="next"` } });
      return Response.json(landed ? [authored] : []);
    }, (login) => login === "independent[bot]");
    await assert.rejects(f.runtime.retryBlocked(id, waiting, "GitHub evidence unavailable"), /review_publication_unknown/);
    assert.equal(f.store.transaction(id)!.version, waiting.version);
    assert.equal(f.bus.store.review({ repositoryId: repository.id, prNumber: pr.object.number, headSha: head })?.status, "publishing");
    inaccessible = false;
    if (!landed) {
      f.probe = "live";
      await assert.rejects(f.runtime.retryBlocked(id, waiting, "do not release live publisher"), /review_publisher_not_confirmed_stopped/);
      f.probe = "exited";
    }
    reads.length = 0;
    const resumed = await f.runtime.retryBlocked(id, waiting, "operator confirmed publisher exit");
    assert.equal(resumed.status, "queued");
    assert.deepEqual(reads, landed ? ["1", "2"] : ["1", "2", "1", "2"]);
    const original = await post("phase", id, token, { requestId: "begin", review: { ...review, operation: "begin" } });
    assert.equal(original.body.error, "review_publication_settled");
    const reconciled = f.store.effect(begin.body.publicationId as string)!;
    assert.deepEqual(JSON.parse(reconciled.receipt!), landed ? { reviewId: 67 } : { released: true });
    if (landed) assert.deepEqual(await post("phase", id, token, originalClaim), claim);
    else {
      const staleClaim = { status: 409, body: { error: "review_claim_released" } };
      assert.deepEqual(await post("phase", id, token, originalClaim), staleClaim);
      assert.deepEqual(await post("phase", id, token, { ...originalClaim, extra: true }),
        { status: 409, body: { error: "callback_request_conflict" } });
      await f.runtime.processOnce();
      token = f.launches.at(-1)!.token;
      // Reclaim in the resumed session, then release it for the competitor below.
      const freshClaim = { ...originalClaim, requestId: "fresh-claim" };
      assert.deepEqual(await post("phase", id, token, freshClaim), claim);
      assert.deepEqual(await post("phase", id, token, originalClaim), staleClaim);
      assert.deepEqual(await post("phase", id, token, freshClaim), claim);
      const freshBegin = await post("phase", id, token, { requestId: "fresh-begin", review: { ...review, operation: "begin" } });
      assert.equal(freshBegin.body.status, "publish");
      await f.runtime.processOnce();
      await f.runtime.retryBlocked(id, f.store.transaction(id)!, "second publisher also stopped before sending");
      f.reopen();
      post = await http(child, f);
      assert.deepEqual(await post("phase", id, token, originalClaim), staleClaim);
      assert.deepEqual(await post("phase", id, token, freshClaim), staleClaim);
      f.advance(60_001);
    }
    const competitor = f.intent(pr, "new-review-competitor");
    await f.runtime.dispatch(competitor, f.workflow);
    f.probe = "live";
    await f.runtime.processOnce();
    const candidate = f.launches.find(({ tx }) => tx.requestId === competitor.requestId)!;
    const reused = await post("phase", candidate.tx.transactionId, candidate.token, { requestId: "new-claim", review: { ...review, operation: "claim" } });
    if (landed) assert.deepEqual(reused.body.receipt, { reviewId: 67 });
    else {
      assert.equal(reused.body.status, "claimed");
      const newBegin = await post("phase", candidate.tx.transactionId, candidate.token, { requestId: "new-begin", review: { ...review, operation: "begin" } });
      assert.equal(newBegin.body.status, "publish");
      assert.notEqual(newBegin.body.publicationId, begin.body.publicationId);
    }
  });
});

test("a stopped linked reviewer can reconcile a claim while the primary execution runner is still live", async (context) => {
  const f = fixture(context);
  const { id } = await f.launch(issue);
  f.related = true;
  const linked = await f.runtime.bindReviewSession(id, f.store.transaction(id)!, pr.object.number, "linked-review", "review-terminal");
  const post = await http(context, f);
  const review = { number: pr.object.number, headSha: head };
  await post("phase", id, linked.token, { ...linked.binding, requestId: "claim", review: { ...review, operation: "claim" } });
  const begin = await post("phase", id, linked.token, { ...linked.binding, requestId: "begin", review: { ...review, operation: "begin" } });
  assert.equal(begin.body.status, "publish");
  await f.runtime.processOnce();
  const waiting = f.store.transaction(id)!;
  assert.equal(waiting.status, "waiting-human");
  assert.equal(waiting.waitingReason, `side_effect_unknown:${begin.body.publicationId}`);
  f.reconcilePublication = async () => "absent";
  const resumed = await f.runtime.retryBlocked(id, waiting, "linked reviewer terminal exited");
  assert.equal(resumed.status, "queued");
  assert.equal(f.bus.store.review({ repositoryId: repository.id, prNumber: pr.object.number, headSha: head }), undefined);
});

test("two concurrent transactions use distinct verified Git worktrees and recover the same bindings", async (context) => {
  const f = fixture(context, true);
  const intents = [f.intent(issue, "first-workspace"), f.intent(issue, "second-workspace")];
  await Promise.all(intents.map((value) => f.runtime.dispatch(value, f.workflow)));
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
  const [first, second] = f.launches.map(({ tx }) => tx.workspace);
  assert.notEqual(first, second);
  assert.notEqual(first, f.workflow.repoRoot);
  assert.notEqual(second, f.workflow.repoRoot);
  writeFileSync(join(first, "work-in-flight"), "first only");
  assert.ok(!readdirSync(second).includes("work-in-flight"));
  for (const { tx } of f.launches) assert.equal(f.store.transaction(tx.transactionId)?.workspace, tx.workspace);
  f.reopen();
  f.advance(61_000);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
});

test("a trusted operator can retry a parked transaction with compare-and-set evidence and preserved history", async (context) => {
  const f = fixture(context);
  const { id } = await f.launch();
  f.probe = "unavailable";
  await f.runtime.processOnce();
  const blocked = f.store.transaction(id)!;
  assert.equal(blocked.status, "waiting-human");
  await assert.rejects(f.runtime.retryBlocked(id, { generation: blocked.generation, version: blocked.version - 1 }, "operator confirmed"), /transaction_changed/);
  await assert.rejects(f.runtime.retryBlocked(id, blocked, ""), /invalid_recovery_evidence/);
  const resumed = await f.runtime.retryBlocked(id, blocked, "operator verified local hc recovered");
  assert.equal(resumed.status, "queued");
  assert.equal(resumed.generation, blocked.generation);
  const [audit] = select(f, "SELECT * FROM transaction_recovery_audit WHERE transactionId = ?", id);
  assert.equal(JSON.parse(String(audit.history)).reason, "hc_unavailable");
  assert.equal(JSON.parse(String(audit.evidence)).evidence, "operator verified local hc recovered");
  f.probe = "live";
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "running");
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].resume, true);
});

test("loopback operator retry authenticates separately from worker callbacks and records the authenticated principal", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const workKey = `work:${id}:write-1`;
  const reviewKey = "fixture-review-publication";
  const settledKey = `work:${id}:already-settled`;
  const foreign = f.intent(issue, "foreign-effect-owner");
  await f.runtime.dispatch(foreign, f.workflow);
  const foreignKey = `work:${foreign.envelope!.transactionId}:write-1`;
  f.store.beginEffect(foreignKey, foreign.envelope!.transactionId, "work", "another object");
  f.store.beginEffect(workKey, id, "work", "object");
  f.store.beginEffect(settledKey, id, "work", "object");
  f.store.finishEffect(settledKey, "first receipt");
  f.probe = "unavailable";
  await f.runtime.processOnce();
  const waiting = f.store.transaction(id)!;
  const secret = "fixture-operator-and-viewer-secret";
  let configuredSecret = secret;
  const server = await openDurableCallbacks(f.runtime, { port: 0, operatorSecret: () => configuredSecret });
  context.after(server.close);
  const body = { transactionId: id, version: waiting.version, generation: waiting.generation, evidence: "operator verified local hc is up" };
  const retry = (credential?: string, overrides: object = {}, headers: Record<string, string> = {}) =>
    fetch(`${server.url}/v1/operator/transactions/retry`, { method: "POST", headers: {
      "content-type": "application/json", ...(credential && { authorization: `Bearer ${credential}` }), ...headers,
    }, body: JSON.stringify({ ...body, ...overrides }) });
  for (const credential of [undefined, "wrong", token]) assert.equal((await retry(credential)).status, 401);
  configuredSecret = token;
  assert.equal((await retry(token)).status, 401);
  configuredSecret = secret;
  assert.equal((await retry(secret, {}, { origin: "https://another-origin.example" })).status, 403);
  assert.equal((await retry(secret, { actor: "forged" })).status, 400);
  assert.equal((await retry(secret, { version: waiting.version - 1 })).status, 409);
  for (const reconciled of [null, [], "receipt", { [workKey]: 4 }, { [workKey]: " " }, { [workKey]: "x".repeat(8001) }]) {
    assert.equal((await retry(secret, { reconciled })).status, 400);
  }
  for (const [overrides, field, limit] of [[{ transactionId: "bad\0id" }, "transactionId", 256],
    [{ reconciled: { "bad\0key": "receipt" } }, "reconciled key", 256],
    [{ reconciled: { [workKey]: "bad\0receipt" } }, "reconciled receipt", 8000]] as const) {
    const bad = await retry(secret, overrides);
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: "invalid_callback",
      detail: `${field} must be a non-empty string of at most ${limit} characters without NUL` });
  }
  const receipt = "verified work result";
  f.store.beginEffect(reviewKey, id, "review-publication", "review");
  const forgedReview = await retry(secret, { reconciled: { [workKey]: receipt, [reviewKey]: "forged review" } });
  assert.equal(forgedReview.status, 409);
  assert.deepEqual(await forgedReview.json(), { error: "recovery_effect_mismatch" });
  f.store.finishEffect(reviewKey, '{"reviewId":67}');
  for (const badKey of ["missing-effect", foreignKey, settledKey]) {
    const invalid = await retry(secret, { reconciled: { [workKey]: receipt, [badKey]: "other receipt" } });
    assert.equal(invalid.status, 409);
    assert.deepEqual(await invalid.json(), { error: "recovery_effect_mismatch" });
    assert.equal(f.store.effect(workKey)?.receipt, null);
  }
  assert.equal(f.store.transaction(id)?.status, "waiting-human");
  assert.equal(select(f, "SELECT * FROM transaction_recovery_audit").length, 0);
  const response = await retry(secret, { reconciled: { [workKey]: receipt } });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "recovery_receipt_required" });
  const approved = await approveRecovery(f, id);
  assert.equal(f.store.transaction(id)?.version, waiting.version + 1);
  assert.equal(f.store.transaction(id)?.generation, waiting.generation);
  assert.equal(f.store.transaction(id)?.status, "queued");
  assert.equal((await retry(secret, { reconciled: { [workKey]: approved } })).status, 409);
  const [entry] = select(f, "SELECT evidence FROM transaction_recovery_audit");
  assert.deepEqual(JSON.parse(String(entry.evidence)), { actor: actor.id, evidence: "discord-interaction:7001",
    reconciled: [[workKey, approved]], reviews: [] });
  assert.equal(f.store.effect(workKey)?.receipt, approved);
  assert.equal(f.store.effect(foreignKey)?.receipt, null);
  assert.equal(f.store.effect(settledKey)?.receipt, "first receipt");
});

const dialogueTurn = (allowedRepos = [repository.fullName], authorId = actor.id) => ({
  guildId: guild, parentChannelId: "81", channelId: "82", messageId: "803", authorId, allowedRepos,
});

function dailyDiscord(f: Fixture, channel?: DiscordPresentationPort["channel"]) {
  const discord = fakeDiscord();
  const cards: { channel: string; id: string; payload: ReturnType<typeof renderNoticePayload> }[] = [];
  f.config.global.discordPresentation.mode = "daily";
  return { ...discord, cards, view: createDurablePresentation(f.store, f.config, { ...discord.port, channel,
    async send(target, message, nonce, signal) {
      const payload = renderNoticePayload(message);
      // The fake Discord server has no source message 803.
      if (payload.message_reference?.message_id === "803") assert.equal(payload.message_reference.fail_if_not_exists, false);
      const id = await discord.port.send(target, message, nonce, signal);
      if (message.card) cards.push({ channel: target, id, payload });
      return id;
    },
    async edit(target, id, message, signal) {
      assert.equal(message.replyTo, undefined);
      await discord.port.edit(target, id, message, signal);
    },
  }) };
}

test("daily mode sends Discord request handoffs, approvals and blockers back to their source", async context => {
  for (const target of ["81", "82"]) await context.test(target === "81" ? "main channel" : "dedicated thread", async child => {
    const f = fixture(child);
    f.config.instance.discord.channelIds[f.workflow.discordChannel] = "81";
    f.store.registerDialogueThread("82", guild, "81");
    const { view, cards, edits, threads } = dailyDiscord(f, async id => {
      assert.equal(id, "82");
      return { id, parentId: "81", guildId: guild, isThread: true, available: true };
    });
    const source = { ...dialogueTurn(), channelId: target };
    const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
    const summary = "Check release readiness. The full request includes rollback details.";
    const request = { repository: repository.fullName, summary };
    const consultId = (await service.dispatch(source, { ...request, action: "CONSULT" })).transactionId;
    const consult = () => f.store.transaction(consultId)!;
    assert.equal(consult().objectTitle, "[CONSULT] Check release readiness");
    const sourceObject = consult().envelope.object;
    assert.equal(sourceObject.kind, "discord_request");
    assert.equal(sourceObject.summary, summary);
    assert.ok(consult().envelope.description.endsWith(summary));
    const handoff = { intent: "action" as const, gate: "Release", summary: "The full handoff contains rollback details." };
    f.store.phase(consult(), "Review", "running", handoff.summary, null, null, handoff);
    const firstHandoff = f.store.phaseHandoff(consultId)!;
    await view.handoff!(consult(), firstHandoff);
    const progressSlot = stableKey(target, repository.fullName, "discord_request", consultId, "progress:Release");
    assert.match(JSON.stringify(cards[0].payload), /The full handoff contains rollback details/);
    f.store.phase(consult(), "Review", "running", "Updated summary", null, null, { ...handoff, summary: "Updated summary" });
    const lastHandoff = f.store.phaseHandoff(consultId)!;
    await view.handoff!(consult(), lastHandoff);
    assert.deepEqual(edits, [{ channel: target, id: cards[0].id, disabled: false }]);
    assert.equal(f.store.getPresentationSlot(progressSlot)?.update_count, 2);
    assert.equal(resolveReplyTargetContext(f.store, target, cards[0].id, [repository.fullName])?.handoff?.summary, "Updated summary");

    const draftId = (await service.dispatch(source, { ...request, action: "ISSUE_CREATE" })).transactionId;
    const draftTx = f.store.transaction(draftId)!;
    const draft = { title: "Proposed Issue", body: "Full text of Issue draft" };
    const { approvalId } = f.store.openApproval(draftTx, "draft", "issue-create", "Approve draft?", f.workflow.approval.approverGroup,
      draftTx.observed, null, { targetRepository: repository.fullName, draftHash: head, draft });
    await view.approval(f.store.transaction(draftId)!, f.store.approval(approvalId)!);
    assert.match(JSON.stringify(cards[1].payload), /Full text of Issue draft/);
    f.store.phase(consult(), "Review", "waiting-human", "Needs recovery", null, "worktree_unavailable");
    await view.blocker(consult());

    assert.equal(cards.length, 3);
    assert.deepEqual(threads, []);
    const expected = [
      { id: consultId, kind: "phase-handoff", key: firstHandoff.handoffKey, slot: progressSlot },
      { id: draftId, kind: "approval", key: `approval-message:${approvalId}`,
        slot: stableKey(target, repository.fullName, "discord_request", draftId, approvalId) },
      { id: consultId, kind: "blocker", key: `blocker:${consultId}:${consult().version}`,
        slot: stableKey(target, repository.fullName, "discord_request", consultId, "blocker") },
    ];
    for (const [index, { id, kind, key, slot }] of expected.entries()) {
      const card = cards[index];
      assert.deepEqual(card.payload.message_reference, { message_id: "803", fail_if_not_exists: false });
      assert.equal(card.channel, target);
      const [header, , body] = JSON.parse(JSON.stringify(card.payload)).components[0].components;
      const action = kind === "approval" ? "ISSUE_CREATE" : "CONSULT";
      assert.ok(header.components[0].content.endsWith(`[${action}] Check release readiness`));
      assert.doesNotMatch(header.components[0].content, /The full request includes rollback details/);
      assert.ok(body.content.split("\n").includes(`**任务说明** ${summary}`));
      const mapping = f.store.mapping(key)!;
      assert.deepEqual([mapping.channel_id, mapping.thread_id, mapping.message_id], [target, target === "82" ? target : null, card.id]);
      const stored = f.store.getPresentationSlot(slot)!;
      assert.deepEqual([stored.channel_id, stored.thread_id, stored.message_id], ["81", target, card.id]);
      assert.equal(resolveReplyTargetContext(f.store, target, card.id, [repository.fullName])?.cardKind, kind);
      assert.equal(resolveReplyTargetContext(f.store, target, card.id, [repository.fullName])?.transaction?.id, id);
    }
    assert.equal(f.store.mapping(lastHandoff.handoffKey)?.thread_id, target === "82" ? target : null);
    const inbox: unknown[] = [];
    await handleInboxCommandInteraction(f.store, f.config, { commandName: "inbox", guildId: guild, user: actor,
      reply: async (result: unknown) => { inbox.push(result); } } as unknown as Parameters<typeof handleInboxCommandInteraction>[2], () => [], "http://localhost/");
    for (const { id } of cards) assert.ok(JSON.stringify(inbox).includes(`https://discord.com/channels/${guild}/${target}/${id}`));
    assert.match(JSON.stringify(inbox), /\[CONSULT\] Check release readiness/);

    const blocker = f.store.getPresentationSlot(expected[2].slot)!;
    await view.resolveBlocker!(blocker);
    assert.equal(f.store.mapping(`blocker-resolved:${blocker.slot_key}:${blocker.message_id}:${blocker.digest}`)?.thread_id, target === "82" ? target : null);
    f.store.phase(consult(), "Next", "running", "Continuing", null, null);
    const [retired] = f.store.pendingPresentationSlotSyncs();
    assert.equal(retired.slot_key, progressSlot);
    await view.syncRetiredSlot!(retired);
    const [sync] = select(f, "SELECT channel_id, thread_id FROM discord_message_mappings WHERE key LIKE 'slot-sync:%'");
    assert.deepEqual(sync, { channel_id: target, thread_id: target === "82" ? target : null });
  });
});

test("daily mode fails closed on invalid, unconfigured or unavailable Discord request sources", async context => {
  const activeThread = { id: "82", parentId: "81", isThread: true, available: true, guildId: guild };
  for (const { name, source, lookup, url } of [
    { name: "wrong guild", url: "https://discord.com/channels/99/82/803" },
    { name: "unconfigured source parent", source: { parentChannelId: "91" } },
    { name: "unconfigured channel", lookup: { ...activeThread, parentId: "91", isThread: false } },
    { name: "scope mismatch", url: `https://discord.com/channels/${guild}/82/804` },
    { name: "invalid source URL", url: `https://example.test/channels/${guild}/82/803` },
    { name: "archived or locked thread", lookup: { ...activeThread, available: false } },
    { name: "missing thread", lookup: undefined },
    { name: "wrong thread guild", lookup: { ...activeThread, guildId: "99" } },
  ]) await context.test(name, async child => {
    const f = fixture(child);
    f.config.instance.discord.channelIds[f.workflow.discordChannel] = "81";
    const { view, cards, threads } = dailyDiscord(f, async id => {
      assert.equal(id, "82");
      return lookup;
    });
    const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
    const { transactionId: id } = await service.dispatch({ ...dialogueTurn(), ...source },
      { repository: repository.fullName, action: "CONSULT", summary: "Check release" });
    const tx = f.store.transaction(id)!;
    const ref = url ? { repository: { id: 0, fullName: tx.ref.repository.fullName },
      object: { kind: "discord_request", number: 0, sourceMessageUrl: url } } as const : tx.ref;
    await view.blocker({ ...tx, ref, waitingReason: "worktree_unavailable" });
    assert.deepEqual(threads, []);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].channel, "81");
    assert.ok(!("message_reference" in cards[0].payload));
  });
});

test("daily mode validates thread origins with local records when the Discord port has no lookup", async context => {
  const f = fixture(context);
  f.config.instance.discord.channelIds[f.workflow.discordChannel] = "81";
  const { view, cards, sends } = dailyDiscord(f);
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  f.store.registerDialogueThread("82", guild, "81");
  f.store.mapMessage("daily-thread:81:2026-01-01", "81", "83", "83");
  for (const [channelId, hasScope, target] of [["82", false, "82"], ["83", false, "83"], ["84", true, "84"], ["85", false, "81"]] as const) {
    const { transactionId } = await service.dispatch({ ...dialogueTurn(), channelId },
      { repository: repository.fullName, action: "CONSULT", summary: "Check release" });
    if (!hasScope) f.store.events.db.prepare("UPDATE transactions SET discord_scope = NULL WHERE transactionId = ?").run(transactionId);
    await view.blocker({ ...f.store.transaction(transactionId)!, waitingReason: "worktree_unavailable" });
    const card = cards.at(-1)!;
    assert.equal(card.channel, target);
    assert.deepEqual(card.payload.message_reference, target === channelId ? { message_id: "803", fail_if_not_exists: false } : undefined);
  }
  assert.equal(sends.length, 4, "local proof still recognizes the historical thread and fallback sends directly to the main channel");
});

test("daily mode retries transient lookup failures before staging a Discord request card", async context => {
  const f = fixture(context);
  f.config.instance.discord.channelIds[f.workflow.discordChannel] = "81";
  const unavailable = new Error("Discord HTTP 500");
  let healthy = false;
  const { view, sends, cards } = dailyDiscord(f, async id => {
    if (!healthy) throw unavailable;
    return { id, parentId: "81", isThread: true, available: true };
  });
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const { transactionId } = await service.dispatch(dialogueTurn(), { repository: repository.fullName, action: "CONSULT", summary: "Check release" });
  const tx = { ...f.store.transaction(transactionId)!, waitingReason: "worktree_unavailable" };
  await assert.rejects(view.blocker(tx), error => error === unavailable);
  assert.deepEqual(sends, []);
  assert.equal(f.store.pendingPresentation(`blocker:${transactionId}:${tx.version}`), undefined);
  healthy = true;
  await view.blocker(tx);
  assert.equal(cards[0].channel, "82");
  assert.deepEqual(cards[0].payload.message_reference, { message_id: "803", fail_if_not_exists: false });
  // A retry reuses the staged destination even though the source lookup is no longer consulted.
  healthy = false;
  await view.blocker(tx);
  assert.equal(sends.length, 1);
  assert.equal(f.store.pendingPresentationSlotSyncs().length, 0);
});

test("a source thread that disappears after validation falls back immediately on first send", async context => {
  for (const [mode, failure, action, sourceIsBroadcast] of [
    ["channel", { status: 404, code: 10003 }, "CONSULT", false],
    ["daily", { status: 404, code: 10003 }, "CONSULT", false],
    ["daily", { code: 50083 }, "ISSUE_CREATE", false],
    ["daily", { status: 404, code: 10003 }, "CONSULT", true],
  ] as const) await context.test(`${mode} mode, Discord ${failure.code}${sourceIsBroadcast ? ", source is the broadcast thread" : ""}`, async child => {
    const f = fixture(child);
    f.config.global.discordPresentation.mode = mode;
    f.config.instance.discord.channelIds[f.workflow.discordChannel] = "81";
    const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
    const { transactionId } = await service.dispatch(dialogueTurn(), { repository: repository.fullName, action, summary: "Check release" });
    const tx = f.store.transaction(transactionId)!;
    const approvalId = action === "ISSUE_CREATE"
      ? f.store.openApproval(tx, "draft", "issue-create", "Approve draft?", f.workflow.approval.approverGroup, tx.observed,
        null, { targetRepository: repository.fullName, draftHash: head, draft: { title: "Issue", body: "Draft" } }).approvalId
      : undefined;
    const key = approvalId ? `approval-view:${approvalId}:1` : `blocker:${transactionId}:${tx.version}`;
    const messageKey = approvalId ? `approval-message:${approvalId}` : key;
    const discord = fakeDiscord();
    const attempts: string[] = [];
    let available = true;
    if (sourceIsBroadcast) f.store.mapMessage("daily-thread:81:2026-01-01", "81", "82", "82");
    const target = "81";
    const view = createDurablePresentation(f.store, f.config, { ...discord.port,
      async channel(id) {
        assert.equal(id, "82");
        assert.equal(available, true);
        return { id, parentId: "81", isThread: true, available, guildId: guild };
      },
      async send(channel, input, nonce, signal) {
        attempts.push(channel);
        const payload = renderNoticePayload(input);
        if (channel === "82") {
          available = false;
          assert.deepEqual(payload.message_reference, { message_id: "803", fail_if_not_exists: false });
          assert.equal(f.store.pendingPresentation(key)?.destination, "82");
          assert.equal(f.store.effect(messageKey)?.target, "82");
          throw failure;
        }
        assert.ok(!("message_reference" in payload));
        if (input.card) {
          assert.equal(channel, target);
          assert.equal(f.store.pendingPresentation(key)?.destination, target);
          assert.equal(f.store.effect(messageKey)?.target, target);
        }
        return discord.port.send(channel, input, nonce, signal);
      },
      async find() { assert.fail("a definitive failure should fall back as a first send"); },
      async edit(channel, id, input, signal) {
        assert.equal(channel, target);
        assert.equal(input.replyTo, undefined);
        await discord.port.edit(channel, id, input, signal);
      },
    });
    if (approvalId) {
      const approval = f.store.approval(approvalId)!;
      const current = f.store.transaction(transactionId)!;
      await Promise.all([view.approval(current, approval), view.approval(current, { ...approval, version: 2, invalidated: "test" })]);
      assert.equal(discord.edits.length, 1);
      assert.equal(f.store.mapping(`approval-view:${approvalId}:2`)?.channel_id, target);
    } else await view.blocker({ ...tx, waitingReason: "worktree_unavailable" });
    assert.deepEqual(attempts, ["82", target]);
    assert.deepEqual(discord.threads, []);
    assert.equal(f.store.pendingPresentation(key), undefined);
    const mapping = f.store.mapping(messageKey)!;
    assert.equal(f.store.effect(messageKey)?.receipt, mapping.message_id);
    assert.deepEqual([mapping.channel_id, mapping.thread_id], [target, null]);
    const slot = stableKey(target, repository.fullName, "discord_request", transactionId, approvalId ?? "blocker");
    const placed = f.store.getPresentationSlot(slot)!;
    assert.deepEqual([placed.channel_id, placed.thread_id, placed.message_id], ["81", target, mapping.message_id]);
    assert.equal(f.store.getPresentationSlot(stableKey("82", repository.fullName, "discord_request", transactionId, approvalId ?? "blocker")), undefined);
  });
});
test("an ambiguous source send reconciles history before changing destinations", async context => {
  const deleted = { status: 404, code: 10003 };
  const accessLost = { status: 403, code: 50001 };
  for (const { name, mode, accepted, historyError, archived, target } of [
    { name: "history recovers the lost ACK", mode: "daily", accepted: true, target: "82" },
    { name: "history reports a deleted thread", mode: "daily", accepted: false, historyError: deleted, target: "81" },
    { name: "history access is lost after Discord accepted the card", mode: "channel", accepted: true, historyError: accessLost },
    { name: "thread is archived after empty history in channel mode", mode: "channel", accepted: false, archived: true, target: "81" },
    { name: "thread is archived after empty history in daily mode", mode: "daily", accepted: false, archived: true, target: "81" },
  ] as const) await context.test(name, async child => {
    const f = fixture(child);
    f.config.global.discordPresentation.mode = mode;
    f.config.instance.discord.channelIds[f.workflow.discordChannel] = "81";
    const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
    const { transactionId } = await service.dispatch(dialogueTurn(), { repository: repository.fullName, action: "CONSULT", summary: "Check release" });
    const tx = { ...f.store.transaction(transactionId)!, waitingReason: "worktree_unavailable" };
    const key = `blocker:${transactionId}:${tx.version}`;
    const failure = Object.assign(new Error("Discord HTTP 503 after send"), { status: 503 });
    const discord = fakeDiscord();
    const attempts: string[] = [];
    let lookups = 0;
    let finds = 0;
    const view = createDurablePresentation(f.store, f.config, { ...discord.port,
      async channel(id) {
        assert.equal(id, "82");
        if (++lookups > 1) {
          assert.equal(archived, true, "only empty history requires checking thread availability again");
          assert.equal(finds, 2, "check history for both current and legacy markers before retrying the send");
        }
        return { id, parentId: "81", isThread: true, available: lookups === 1, guildId: guild };
      },
      async send(channel, input, nonce, signal) {
        attempts.push(channel);
        if (channel === "82") {
          assert.deepEqual(attempts, ["82"], "do not re-send to the original thread in these cases");
          if (accepted) await discord.port.send(channel, input, nonce, signal);
          throw failure;
        }
        assert.ok(!("message_reference" in renderNoticePayload(input)));
        return discord.port.send(channel, input, nonce, signal);
      },
      async find(channel, marker, since, signal) {
        finds++;
        assert.equal(channel, "82");
        if (historyError) throw historyError;
        return discord.port.find(channel, marker, since, signal);
      },
    });
    await assert.rejects(view.blocker(tx), error => error === failure);
    assert.deepEqual(attempts, ["82"]);
    const pending = f.store.pendingPresentation(key)!;
    const effect = f.store.effect(key)!;
    assert.equal(pending.destination, "82");
    assert.equal(effect.target, "82");
    assert.equal(effect.receipt, null);
    assert.equal(f.store.mapping(key), undefined);
    f.advance(3_600_000);
    if (historyError === accessLost) {
      await assert.rejects(view.blocker(tx), error => error === accessLost);
      assert.deepEqual(attempts, ["82"]);
      assert.deepEqual(discord.sends.map(send => send.channel), ["82"]);
      assert.deepEqual(f.store.pendingPresentation(key), pending);
      assert.deepEqual(f.store.effect(key), effect);
      assert.equal(f.store.mapping(key), undefined);
    } else {
      await view.blocker(tx);
      assert.deepEqual(attempts, target === "82" ? ["82"] : ["82", target]);
      assert.deepEqual(discord.threads, []);
      assert.equal(f.store.pendingPresentation(key), undefined);
      assert.equal(f.store.mapping(key)?.channel_id, target);
      assert.equal(f.store.effect(key)?.target, target);
    }
    assert.equal(finds, archived ? 2 : 1);
    assert.equal(lookups, archived ? 2 : 1);
  });
});

test("legacy daily mode sends every GitHub card disposition directly to the main channel", async context => {
  const f = fixture(context);
  const { view, cards, sends, threads } = dailyDiscord(f, async () => assert.fail("GitHub object has no Discord source"));
  for (const ref of [issue, pr]) {
    const intent = f.intent(ref, ref.object.kind);
    const tx = f.store.admit(intent, f.folder);
    await view.notify(intent, f.workflow);
    for (const handoff of [{ gate: "Update", summary: "GitHub handoff" },
      { gate: "Follow-up", summary: "Run the acceptance check", intent: "action" as const }]) {
      f.store.phase(f.store.transaction(tx.transactionId)!, "Review", "running", handoff.summary, null, null, handoff);
      await view.handoff!(f.store.transaction(tx.transactionId)!, f.store.phaseHandoff(tx.transactionId)!);
    }
    const current = f.store.transaction(tx.transactionId)!;
    const { approvalId } = f.store.openApproval(current, "approval", "work", "Proceed?", f.workflow.approval.approverGroup, current.observed);
    await view.approval(f.store.transaction(tx.transactionId)!, f.store.approval(approvalId)!);
    await view.blocker({ ...current, waitingReason: "worktree_unavailable" });
  }
  assert.deepEqual(threads, []);
  assert.equal(sends.length, 10);
  assert.equal(cards.length, 10);
  for (const card of cards) {
    assert.equal(card.channel, "parent-channel");
    assert.ok(!("message_reference" in card.payload));
  }
  for (const [index, badge] of ["仅知会", "仅知会", "待你实操", "需你拍板", "阻塞待恢复"].entries()) {
    assert.match(sends[index].content, new RegExp(badge));
    assert.match(sends[index + 5].content, new RegExp(badge));
  }
  assert.deepEqual(select(f, "SELECT key FROM discord_message_mappings WHERE key LIKE 'daily-%'"), []);
});

test("main-channel GitHub approvals resume the original transaction by button, Modal and explicit command", async context => {
  for (const method of ["button", "Modal", "command"] as const) await context.test(method, async child => {
    const discord = fakeDiscord();
    const cards: ReturnType<typeof renderNoticePayload>[] = [];
    const channel = "81";
    const f = fixture(child, false, undefined, (store, config) => {
      config.global.discordPresentation.mode = "daily";
      config.instance.discord.channelIds[config.workflows.get(repository.fullName)!.discordChannel] = channel;
      return createDurablePresentation(store, config, { ...discord.port, async send(target, input, nonce, signal) {
        cards.push(renderNoticePayload(input));
        return discord.port.send(target, input, nonce, signal);
      } });
    });
    const { id, tx } = await parkedApproval(f, child);
    const pending = f.store.pendingApproval(id)!;
    await f.runtime.processOnce();
    assert.equal(discord.sends.length, 1);
    assert.equal(discord.sends[0].channel, channel);
    const buttons = JSON.parse(JSON.stringify(cards[0])).components[0].components[3].components as { label: string; custom_id: string }[];
    const responses: string[] = [];
    const interaction = { id: "702", guildId: guild, channelId: channel, user: actor, deferReply: async () => {},
      editReply: async (reply: string) => { responses.push(reply); } };
    if (method === "button") {
      await handleApprovalButtonInteraction(f.runtime, { ...interaction, customId: buttons.find(button => button.label === "Approve")!.custom_id });
    } else if (method === "Modal") {
      let modalId = "";
      await handleApprovalModalButton(f.store, f.config, { ...interaction,
        customId: buttons.find(button => button.label === "附意见回复…")!.custom_id,
        showModal: async ({ custom_id }: { custom_id: string }) => { modalId = custom_id; },
        reply: async () => assert.fail("expected the approval Modal to open"),
      } as unknown as Parameters<typeof handleApprovalModalButton>[2]);
      assert.equal(modalId, `approval-modal-submit:${pending.approvalId}:${pending.version}`);
      await handleApprovalModalSubmit(f.runtime, { ...interaction, customId: modalId,
        fields: { getTextInputValue: (key: string) => key === "reply_text" ? "Proceed with the checks" : "approve" },
      } as unknown as Parameters<typeof handleApprovalModalSubmit>[1]);
    } else {
      const mention = createMentionHandler({ guildId: guild, allowedReposAt: () => [repository.fullName], directChat: new Set(),
        isDedicatedThread: () => false, shutdown: new AbortController().signal,
        fetchMessage: async () => assert.fail("expected an explicit command"), accept: async () => assert.fail("unexpected dialogue"),
        onError: assert.fail, onApproval: async (command, message) => {
          assert.equal(message.channelId, channel);
          const receipt = await f.runtime.discordReply(command.approvalId, undefined, actor,
            { decision: command.decision, reason: command.reason, evidence: `discord-message:${message.id}` });
          return approvalReceipt(receipt.decision);
        },
      });
      await mention({ id: "702", guildId: guild, channelId: channel, author: actor,
        content: `<@99> approve ${pending.approvalId.slice(0, 8)} Proceed`, webhookId: null, system: false, type: MessageType.Default, reference: null }, "99", {
        sendPart: async ({ content }) => { responses.push(content!); return { id: "receipt" }; },
      });
    }
    assert.deepEqual(responses, ["已登记批准，事务将继续推进。"]);
    await f.runtime.processOnce();
    assert.equal(f.store.approval(pending.approvalId)?.receipt?.decision, "approve");
    const resumed = f.launches.at(-1)!;
    assert.equal(resumed.tx.transactionId, id);
    assert.equal(resumed.tx.sessionId, tx.sessionId);
    assert.equal(resumed.resume, true);
    assert.equal(f.messages.find(({ message }) => message.type === "approval-decision")?.message.transactionId, id);
    assert.deepEqual(discord.edits, [{ channel, id: discord.sends[0].id, disabled: true }]);
    assert.deepEqual(discord.threads, []);
  });
});

test("a historical daily-thread approval is invalidated in place after the broadcast change", async context => {
  const f = fixture(context);
  const { view, sends, edits, threads } = dailyDiscord(f);
  const tx = f.store.admit(f.intent(), f.folder);
  const { approvalId } = f.store.openApproval(tx, "historical", "work", "Proceed?", f.workflow.approval.approverGroup, tx.observed);
  f.store.mapMessage("daily-thread:parent-channel:2026-01-01", "parent-channel", "historical-thread", "historical-thread");
  f.store.mapMessage(`approval-message:${approvalId}`, "historical-thread", "historical-card", "historical-thread", "v2");
  f.store.invalidate(f.store.approval(approvalId)!, "github_object_changed");
  const approval = f.store.approval(approvalId)!;
  await view.approval(f.store.transaction(tx.transactionId)!, approval);
  assert.deepEqual(edits, [{ channel: "historical-thread", id: "historical-card", disabled: true }]);
  assert.deepEqual(sends, []);
  assert.deepEqual(threads, []);
  assert.equal(f.store.dailyThreadParent("historical-thread"), "parent-channel");
  assert.equal(f.store.mapping(`approval-view:${approvalId}:${approval.version}`)?.message_id, "historical-card");
});

test("Discord dispatch tool separates CONSULT title and frozen instructions, with details and Reply on the completion card", async context => {
  const discord = fakeDiscord();
  const cards: ReturnType<typeof renderNoticePayload>[] = [];
  const stageNotices: string[] = [];
  const secret = "fake-input-secret";
  const f = fixture(context, false, undefined, (store, config) => {
    config.instance.discord.channelIds[config.workflows.get(repository.fullName)!.discordChannel] = "81";
    return createDurablePresentation(store, config, { ...discord.port, async send(channel, message, nonce, signal) {
      stageNotices.push(JSON.stringify(message.card?.notice));
      cards.push(renderNoticePayload(message));
      return discord.port.send(channel, message, nonce, signal);
    } }, () => [secret]);
  });
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => [secret]);
  const turn = { ...dialogueTurn(), channelId: "81" };
  const extendTools = dialogueDispatchTools(() => service);
  type ToolScope = NonNullable<Awaited<ReturnType<Parameters<typeof extendTools>[0]>>>;
  const [tool] = extendTools(async () => ({ ...turn, requestId: "dialogue-turn", submissionId: 1 as ToolScope["submissionId"],
    reserveDispatch: () => true }));
  assert.equal(tool.name, "dispatch_repo_task");
  const instructions = `Audit dependencies and risks. ${"Compare independent sources and preserve the review context. ".repeat(12)}Include the rollback checklist.`;
  const request = { repository: repository.fullName, action: "CONSULT", summary: instructions };
  const result = await tool.execute({ ...request, title: `  Is the ${secret} release ready?  ` },
    {} as Parameters<typeof tool.execute>[1], {} as Parameters<typeof tool.execute>[2]);
  assert.equal(result.isError, undefined);
  const output = result.output?.[0];
  assert.ok(output?.type === "text");
  const { transactionId } = JSON.parse(output.text) as { transactionId: string };
  const tx = f.store.transaction(transactionId)!;
  assert.equal(tx.objectTitle, "[CONSULT] Is the [REDACTED] release ready");
  assert.equal(tx.observed.title, tx.objectTitle);
  assert.equal(tx.envelope.object.kind, "discord_request");
  assert.equal(tx.envelope.object.title, "Is the [REDACTED] release ready?");
  assert.equal(tx.envelope.object.summary, instructions);
  assert.equal((await service.dispatch(turn, request)).transactionId, transactionId, "adding a title does not change event identity");
  const fallback = await service.dispatch({ ...turn, messageId: "804" }, { ...request, title: "   " });
  assert.equal(f.store.transaction(fallback.transactionId)?.objectTitle, "[CONSULT] Audit dependencies and risks");
  assert.ok(!("title" in f.store.transaction(fallback.transactionId)!.envelope.object));
  for (const title of ["x".repeat(121), "😀".repeat(121), "invalid\0title", 42]) {
    await assert.rejects(service.dispatch(turn, { ...request, title }), /invalid_request_title/);
  }

  await f.runtime.processOnce();
  const post = await http(context, f);
  const handoff = { intent: "action", headline: "Release decision", summary: "Ready to ship.\r\n\r\n- Tests passed\r\n- Rollback documented",
    nextStep: "Check the rollout", question: "Roll forward?",
    options: [{ id: "roll-back", label: "Roll back", description: "Restore the previous version", recommended: true }],
    evidence: [{ label: "Checks", detail: `Exit 0; ${secret}`, url: "https://example.test/checks" },
      { label: "Sensitive URL", url: `https://example.test/${secret}` }] };
  const completed = await post("phase", transactionId, f.launches[0].token, { requestId: "consult-complete", phase: "Consultation complete",
    version: f.store.transaction(transactionId)!.version, status: "completed", summary: "Completed consultation", handoff });
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  await f.runtime.processOnce();
  assert.equal(cards.length, 1);
  assert.doesNotMatch(stageNotices[0], /fake-input-secret|example\.test\/\[REDACTED\]/);
  const [header, , body, row] = JSON.parse(JSON.stringify(cards[0])).components[0].components;
  assert.match(header.components[0].content, /待你实操.*Is the \[REDACTED\] release ready/);
  assert.match(body.content, /\*\*Release decision\*\*\n\nReady to ship\.\n\n- Tests passed\n- Rollback documented/);
  assert.match(body.content, /\*\*下一步\*\* Check the rollout\n\*\*问题\*\* Roll forward\?\n\*\*选项\*\*\n- Roll back（推荐） · Restore the previous version\n\n\*\*关键证据\*\*/);
  assert.match(body.content, /\[Checks\]\(<https:\/\/example\.test\/checks>\) · Exit 0; \[REDACTED\]/);
  assert.doesNotMatch(body.content, /任务说明|Audit dependencies|fake-input-secret|example\.test\/\[REDACTED\]/);
  assert.deepEqual(cards[0].message_reference, { message_id: "803", fail_if_not_exists: false });
  assert.equal(discord.sends[0].channel, "81");
  const reply = resolveReplyTargetContext(f.store, "81", discord.sends[0].id, [repository.fullName], () => [secret]);
  assert.equal(reply?.transaction?.id, transactionId);
  assert.equal(reply?.handoff?.summary, handoff.summary);
  assert.deepEqual(reply?.handoff?.evidence?.[0], { label: "Checks", detail: "Exit 0; [REDACTED]", url: "https://example.test/checks" });
  assert.equal(reply?.handoff?.evidence?.[1].url, undefined);
  const details: unknown[] = [];
  await handleNoticeDetailInteraction(f.store, f.config, { customId: row.components[0].custom_id, guildId: guild, channelId: "81",
    user: actor, reply: async (payload: unknown) => { details.push(payload); } } as unknown as Parameters<typeof handleNoticeDetailInteraction>[2],
  () => [secret], "http://localhost/");
  const privateDetails = JSON.stringify(details);
  for (const text of [instructions, "**结论** Release decision", "Ready to ship.", "**下一步** Check the rollout", "**问题** Roll forward?",
    "Roll back（推荐） · Restore the previous version", "Exit 0; [REDACTED]"]) assert.ok(privateDetails.includes(text), text);
  assert.doesNotMatch(privateDetails, /fake-input-secret/);

  const title = "😀".repeat(120);
  const emojiRequest = await service.dispatch({ ...turn, messageId: "805" }, { ...request, title });
  const emojiTx = f.store.transaction(emojiRequest.transactionId)!;
  assert.equal(emojiTx.envelope.object.kind, "discord_request");
  assert.equal(emojiTx.envelope.object.title, title);
});

test("GitHub field-triggered CONSULT publishes a multiline main-channel answer without a duplicate snapshot transaction", async context => {
  const discord = fakeDiscord();
  const cards: ReturnType<typeof renderNoticePayload>[] = [];
  const f = fixture(context, false, undefined, (store, config) => {
    config.global.discordPresentation.mode = "daily";
    return createDurablePresentation(store, config, { ...discord.port, async send(channel, message, nonce, signal) {
      cards.push(renderNoticePayload(message));
      return discord.port.send(channel, message, nonce, signal);
    } });
  });
  f.issue = { ...consultIssueState, stage: null };
  f.bus.watchIssue(issue);
  await f.bus.processOnce();
  f.advance(1_000);
  const updatedAt = new Date(f.now).toISOString();
  f.issue = { ...consultIssueState, updatedAt };
  routeEvent(f, issue, "issues", "field_added", { updatedAt });
  await consume(f);
  await f.runtime.processOnce();
  const [launch] = f.launches;
  const tx = f.store.transaction(launch.tx.transactionId)!;
  assert.equal(tx.envelope.event.action, "field_added");
  assert.equal(tx.envelope.action, "CONSULT");
  const handoff = { summary: "Keep the current design.\n- Tests cover the migration.\n- Read `src/model.ts`.",
    evidence: [{ label: "Design record", url: "https://example.test/design", detail: "Supports the current contract" }] };
  const post = await http(context, f);
  const response = await post("phase", tx.transactionId, launch.token, { requestId: "github-consult-complete", phase: "Consultation complete",
    version: tx.version, status: "completed", summary: "Consulted", handoff });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  await f.runtime.processOnce();
  assert.equal(cards.length, 1);
  const body = JSON.parse(JSON.stringify(cards[0])).components[0].components[2].content;
  assert.equal(body, `${handoff.summary}\n\n**关键证据**\n- [Design record](<https://example.test/design>) · Supports the current contract`);
  assert.equal(cards[0].message_reference, undefined);
  assert.deepEqual(discord.threads, []);
  assert.equal(discord.sends[0].channel, "parent-channel");
  assert.equal(resolveReplyTargetContext(f.store, "parent-channel", discord.sends[0].id, [repository.fullName])?.handoff?.summary, handoff.summary);
  f.advance(f.workflow.issue.stageSource.reconcileSeconds * 1_000);
  await f.bus.processOnce();
  await f.bus.processOnce();
  await f.runtime.processOnce();
  assert.deepEqual(select(f, "SELECT transactionId, status FROM transactions"), [{ transactionId: tx.transactionId, status: "completed" }]);
  assert.equal(cards.length, 1);
});

test("object CONSULT reuses GitHub and Discord consultations and coexists with waiting EXEC", async t => {
  const f = fixture(t);
  f.issue = consultIssueState;
  const webhook = f.intent();
  await f.runtime.dispatch(webhook, f.workflow);
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const nextTurn = (messageId: string, author = actor.id) => ({ ...dialogueTurn([repository.fullName], author), messageId });
  const args = { repository: repository.fullName, summary: "How should we proceed?", issueNumber: 12 };
  const existingConsult = { transactionId: webhook.envelope!.transactionId, reused: true, status: "queued", action: "CONSULT" };
  assert.deepEqual(await service.dispatch(nextTurn("901"), { ...args, action: "CONSULT" }), existingConsult);
  const exec = await service.dispatch(nextTurn("902", "63"), { ...args, action: "EXEC" });
  assert.ok(exec.approvalId);
  assert.notEqual(exec.transactionId, existingConsult.transactionId);
  assert.equal(f.store.hasPendingSupplement(existingConsult.transactionId), false);
  const activeExecution = { transactionId: exec.transactionId, action: "EXEC", status: "waiting-approval", phase: "dispatch" };
  assert.deepEqual(await service.dispatch(nextTurn("903"), { ...args, action: "CONSULT" }), { ...existingConsult, activeExecution });
  f.store.phase(f.store.transaction(existingConsult.transactionId)!, "Done", "completed", "Complete", null, null);
  assert.deepEqual(await service.dispatch(nextTurn("901"), { ...args, action: "CONSULT" }),
    { ...existingConsult, status: "completed", activeExecution }, "retry retains the reused transaction after completion");
  const fresh = await service.dispatch(nextTurn("904"), { ...args, action: "CONSULT" });
  assert.notEqual(fresh.transactionId, existingConsult.transactionId);
  assert.deepEqual(fresh, { transactionId: fresh.transactionId, reused: false, status: "queued", action: "CONSULT", activeExecution });
  assert.deepEqual(await service.dispatch(nextTurn("905"), { ...args, action: "CONSULT" }), { ...fresh, reused: true });
  const prReview = f.intent(pr, "review-pr");
  await f.runtime.dispatch(prReview, f.workflow);
  const prArgs = { repository: repository.fullName, action: "CONSULT", summary: "Check the proposed architecture", pullRequestNumber: 29 };
  const prConsult = await service.dispatch(nextTurn("906"), prArgs);
  assert.deepEqual(prConsult.activeExecution, { transactionId: prReview.envelope!.transactionId, action: "REVIEW", status: "queued", phase: "dispatch" });
  assert.deepEqual(await service.dispatch(nextTurn("907"), prArgs), { ...prConsult, reused: true });
  assert.notEqual(prConsult.transactionId, fresh.transactionId);
  await assert.rejects(service.dispatch(nextTurn("908"), { ...prArgs, issueNumber: 29 }), /ambiguous_consult_target/);
  await assert.rejects(service.dispatch(nextTurn("908"), { ...prArgs, action: "EXEC" }), /invalid_review_target/);
  await assert.rejects(service.dispatch(nextTurn("908"), { ...args, action: "REVIEW" }), /invalid_exec_target/);
});

test("a GitHub CONSULT route reuses an earlier Discord CONSULT before allocating a workspace", async t => {
  const planned: string[] = [];
  const f = fixture(t, false, undefined, undefined, {
    path: (_, id) => { planned.push(id); return `/fixture/${id}`; }, ensure: async () => {},
  });
  f.issue = consultIssueState;
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const consult = await service.dispatch(dialogueTurn(), { repository: repository.fullName, issueNumber: 12, action: "CONSULT", summary: "Inspect" });
  f.events.push({ sequence: 1, receivedAt: time, deliveryId: "consult-webhook", event: "issues", action: "opened", ...issue });
  await f.bus.pullOnce();
  await f.bus.processOnce();
  const [route] = select(f, "SELECT status, payload FROM event_routes WHERE action = 'CONSULT'");
  assert.equal(route.status, "complete");
  const intent = JSON.parse(String(route.payload)) as RouteIntent;
  assert.equal(f.store.reusedConsult(intent.event.eventKey)?.transactionId, consult.transactionId);
  assert.deepEqual(f.store.active().map(({ transactionId }) => transactionId), [consult.transactionId]);
  assert.deepEqual(planned, [consult.transactionId]);
  f.store.phase(f.store.transaction(consult.transactionId)!, "Done", "completed", "Findings", null, null);
  await f.runtime.dispatch(intent, f.workflow);
  assert.deepEqual(f.store.active(), []);
  assert.deepEqual(planned, [consult.transactionId]);
});

test("an upgraded parked CONSULT releases resources and does not absorb a fresh request", async t => {
  const discord = fakeDiscord();
  const f = fixture(t, false, undefined, (store, config) => createDurablePresentation(store, config, discord.port));
  f.issue = consultIssueState;
  const { id } = await f.launch();
  const legacy = f.store.transaction(id)!;
  f.store.phase(legacy, "等待恢复", "waiting-human", "Legacy consultation", null, "runner_crash_limit: pre-upgrade");
  await createDurablePresentation(f.store, f.config, discord.port).blocker(f.store.transaction(id)!);
  f.reopen();
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const fresh = await service.dispatch(dialogueTurn(), { repository: repository.fullName, issueNumber: 12, action: "CONSULT", summary: "Try again" });
  assert.equal(fresh.reused, false);
  assert.notEqual(fresh.transactionId, id);
  await f.runtime.processOnce();
  await f.runtime.processOnce();
  const completed = f.store.transaction(id)!;
  assert.equal(completed.status, "completed");
  assert.equal(f.store.lease(completed), undefined);
  assert.equal(f.store.transaction(fresh.transactionId)?.status, "running");
  assert.equal(f.store.dueRunnerCleanups(16).some(job => job.transactionId === id && job.terminal === legacy.terminal), true);
  assert.equal(select(f, "SELECT 1 FROM worktree_cleanup_queue WHERE transactionId = ?", id).length, 1);
  assert.match(f.store.phaseHandoff(id)!.handoff.summary, /后台处理进程连续退出.*发起新的咨询/);
  const slots = select(f, `SELECT disposition, last_notice_json FROM presentation_slots WHERE json_extract(last_notice_json,'$.transactionId') = ?`, id);
  assert.ok(slots.some(slot => slot.disposition === "fyi" && JSON.parse(String(slot.last_notice_json)).kind === "phase-handoff"));
  for (const kind of ["blocker", "phase-handoff"]) {
    assert.ok(slots.some(slot => {
      const notice = JSON.parse(String(slot.last_notice_json));
      return slot.disposition === "fyi" && notice.kind === kind && notice.badge === "咨询未完成";
    }), kind);
  }
  assert.ok(slots.every(slot => slot.disposition === "fyi"));
});

test("a GitHub EXEC route proceeds while the same object's Discord CONSULT is active", async t => {
  const f = fixture(t);
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const consult = await service.dispatch(dialogueTurn(), { repository: repository.fullName, issueNumber: 12, action: "CONSULT", summary: "Read the current design" });
  await f.runtime.processOnce();
  f.events.push({ sequence: 1, receivedAt: time, deliveryId: "issue-ready", event: "issues", action: "opened", ...issue });
  await f.bus.pullOnce();
  await f.bus.processOnce();
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(consult.transactionId)?.status, "running");
  assert.equal(f.store.hasPendingSupplement(consult.transactionId), false);
  const exec = f.store.activeIssue(repository.fullName, 12)!;
  assert.equal(exec.envelope.action, "EXEC");
  assert.equal(exec.envelope.object.kind, "issue");
  assert.equal(exec.status, "running");
});

test("same-Issue GitHub EXEC and CONSULT handoffs keep distinct Discord slots", async t => {
  const f = fixture(t);
  const discord = fakeDiscord();
  const view = createDurablePresentation(f.store, f.config, discord.port);
  const exec = f.store.admit(f.intent(), f.folder);
  f.issue = consultIssueState;
  const consult = f.store.admit(f.intent(issue, "consult"), f.folder);
  for (const [tx, summary, intent] of [[exec, "Execution in progress", "action"], [consult, "Consultation findings", "info"]] as const) {
    f.store.phase(tx, "Analysis", "running", summary, null, null, { summary, intent });
    await view.handoff!(f.store.transaction(tx.transactionId)!, f.store.phaseHandoff(tx.transactionId)!);
  }
  const slots = f.store.listOpenPresentationSlots("parent-channel");
  assert.equal(slots.length, 2);
  assert.deepEqual(slots.map(slot => JSON.parse(slot.last_notice_json).summary).sort(), ["Consultation findings", "Execution in progress"]);
});

test("CONSULT leases preserve an execution slot and start the next queued consultation when released", async t => {
  const f = fixture(t);
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const consult = (issueNumber: number) => service.dispatch(dialogueTurn(),
    { repository: repository.fullName, issueNumber, action: "CONSULT", summary: `Investigate #${issueNumber}` });
  const [first, next] = [await consult(12), await consult(13)];
  const exec = await service.dispatch(dialogueTurn(), { repository: repository.fullName, issueNumber: 12, action: "EXEC", summary: "Implement it" });
  await f.runtime.processOnce();
  assert.deepEqual(f.launches.map(({ tx }) => tx.transactionId).sort(), [first.transactionId, exec.transactionId].sort());
  assert.equal(f.store.transaction(next.transactionId)?.status, "queued");
  assert.equal(counted(f), 2);
  f.store.phase(f.store.transaction(first.transactionId)!, "Done", "completed", "Result", null, null);
  await f.runtime.processOnce();
  assert.equal(f.launches.at(-1)?.tx.transactionId, next.transactionId);
  assert.equal(f.store.transaction(next.transactionId)?.status, "running");
  assert.equal(counted(f), 2);
});

test("protocol revision drift is verified at worktree acquisition and parks Discord work by action", async context => {
  // Real local origin, real fetch and real worktrees: the guard must see the commit the worktree is
  // actually created from (after the fetch), and the HEAD an existing worktree actually has checked out.
  const f = fixture(context, true);
  const repo = f.workflow.repoRoot;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trimEnd();
  const origin = join(f.folder, "origin.git");
  const writer = join(f.folder, "writer");
  const protocol = "bot-protocol.md";
  const commit = (cwd: string, message: string) => { git(cwd, "add", "."); git(cwd, "commit", "-qm", message); return git(cwd, "rev-parse", "HEAD"); };
  const push = () => { git(origin, "fetch", "-q", writer, "refs/heads/dev:refs/heads/dev"); return git(origin, "rev-parse", "refs/heads/dev"); };
  writeFileSync(join(repo, "seed.txt"), "seed\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "seed");
  git(f.folder, "init", "-q", "--bare", origin);
  git(f.folder, "clone", "-q", repo, writer);
  git(writer, "checkout", "-q", "-b", "dev");
  writeFileSync(join(writer, protocol), "protocol v1\n");
  const frozen = commit(writer, "protocol v1");
  push();
  git(repo, "remote", "add", "origin", origin);
  git(repo, "fetch", "-q", "origin", "dev");
  f.workflow.baseBranch = "dev";
  f.workflow.botProtocolPath = protocol;
  let revision = frozen;
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: revision }), () => []);
  let turn = 803;
  const dispatch = (action: "EXEC" | "ISSUE_CREATE" | "CONSULT") => service.dispatch({ ...dialogueTurn(), messageId: String(++turn) },
    { repository: repository.fullName, action, summary: "Advance the change" });
  const parked = (id: string) => {
    const tx = f.store.transaction(id)!;
    assert.equal(tx.status, "waiting-human");
    assert.equal(tx.waitingReason, "protocol_revision_drifted");
    assert.equal(existsSync(tx.workspace), false, "a drifted transaction must not get a worktree");
    assert.equal(f.launches.some(({ tx: launched }) => launched.transactionId === id), false, "a drifted transaction must not launch");
    return tx;
  };

  // The frozen revision still is the remote baseline: the worktree is created from exactly that commit.
  const exact = await dispatch("EXEC");
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(exact.transactionId)?.status, "running");
  const exactTx = f.store.transaction(exact.transactionId)!;
  assert.equal(git(exactTx.workspace, "rev-parse", "HEAD"), frozen);
  assert.equal(readFileSync(join(exactTx.workspace, protocol), "utf8"), "protocol v1\n");
  assert.deepEqual(f.blockers, []);

  // A remote baseline advance that leaves the protocol blob untouched is fetched and accepted.
  writeFileSync(join(writer, "notes.md"), "unrelated\n");
  const advanced = commit(writer, "unrelated change");
  push();
  const benign = await dispatch("ISSUE_CREATE");
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(benign.transactionId)?.status, "running");
  assert.equal(git(f.store.transaction(benign.transactionId)!.workspace, "rev-parse", "HEAD"), advanced);

  // A protocol change pushed after the freeze is caught after the fetch, before any worktree exists.
  writeFileSync(join(writer, protocol), "protocol v2\n");
  const drifted = commit(writer, "protocol change");
  push();
  assert.equal(git(repo, "rev-parse", "refs/remotes/origin/dev"), advanced, "the local tracking ref is stale until the worktree fetch");
  for (const id of [exact.transactionId, benign.transactionId]) f.store.phase(f.store.transaction(id)!, "Done", "completed", "Result", null, null);
  await f.runtime.processOnce();
  for (const action of ["EXEC", "ISSUE_CREATE", "CONSULT"] as const) {
    const blocked = await dispatch(action);
    await f.runtime.processOnce();
    const tx = f.store.transaction(blocked.transactionId)!;
    if (action === "CONSULT") {
      // A read-only consultation cannot wait for re-authorization: it completes with guidance to re-initiate.
      assert.equal(tx.status, "completed");
      assert.equal(tx.phase, "咨询失败");
      assert.match(tx.summary, /^只读咨询没有返回结果。受信协议.*原事务不能恢复.*重新发起/);
      assert.equal(tx.waitingReason, null);
    } else {
      parked(blocked.transactionId);
      await f.runtime.processOnce();
      assert.equal(f.blockers.at(-1), "protocol_revision_drifted");
      // Resuming the parked transaction re-verifies the frozen revision and stays parked.
      await f.runtime.retryBlocked(blocked.transactionId, { generation: tx.generation, version: tx.version }, "operator reviewed drift");
      await f.runtime.processOnce();
      parked(blocked.transactionId);
    }
  }
  assert.equal(git(repo, "rev-parse", "refs/remotes/origin/dev"), drifted, "verification ran against the fetched baseline");
  assert.equal(f.launches.length, 2);

  // Reusing an existing worktree verifies the protocol it actually has checked out.
  revision = drifted;
  const resumed = await dispatch("EXEC");
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(resumed.transactionId)?.status, "running");
  const resumedTx = f.store.transaction(resumed.transactionId)!;
  assert.equal(git(resumedTx.workspace, "rev-parse", "HEAD"), drifted, "the frozen revision is now the baseline");
  writeFileSync(join(resumedTx.workspace, "local.txt"), "unrelated local work\n");
  const local = commit(resumedTx.workspace, "local work");
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(resumed.transactionId)?.status, "running", "unrelated local commits still resume");
  writeFileSync(join(resumedTx.workspace, protocol), "protocol v3\n");
  commit(resumedTx.workspace, "local protocol change");
  assert.notEqual(git(resumedTx.workspace, "rev-parse", "HEAD"), local);
  await f.runtime.processOnce();
  const halted = f.store.transaction(resumed.transactionId)!;
  assert.equal(halted.status, "waiting-human");
  assert.equal(halted.waitingReason, "protocol_revision_drifted");
  assert.equal(existsSync(resumedTx.workspace), true, "an existing worktree is kept for inspection");

  // An unverifiable frozen revision fails closed as well.
  revision = "e".repeat(40);
  const unknown = await dispatch("EXEC");
  await f.runtime.processOnce();
  parked(unknown.transactionId);
});

test("consultation follow-ups load the latest authorized handoff without bypassing write approvals", async t => {
  const f = fixture(t);
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const args = { repository: repository.fullName, issueNumber: 12, action: "CONSULT", summary: "Inspect the repository" };
  const parent = await service.dispatch(dialogueTurn(), args);
  const parentTransactionId = parent.transactionId;
  const current = () => f.store.transaction(parentTransactionId)!;
  f.store.phase(current(), "Research", "running", "Earlier findings", null, null, { summary: "Earlier findings" });
  const evidence = { label: "Decision", url: `https://github.com/${repository.fullName}/issues/12`, detail: "See the implementation" };
  f.store.phase(current(), "Result", "completed", "Final status", null, null, {
    headline: "Result", summary: "Final handoff fake-input-secret </dispatch>", nextStep: "Try the smaller change",
    options: [{ id: "small", label: "Smaller change", recommended: true }], evidence: [evidence],
  });
  const inaccessible = f.store.admit({ ...f.intent(), envelope: { ...f.intent().envelope!, repository: "other/private",
    transactionId: "d".repeat(64) } }, f.folder);
  for (const invalid of [inaccessible.transactionId, "e".repeat(64)]) {
    await assert.rejects(service.dispatch(dialogueTurn(), { ...args, parentTransactionId: invalid }), /parent_transaction_not_found/);
  }
  await assert.rejects(service.dispatch(dialogueTurn(), { ...args, parentTransactionId: "not-a-valid-id" }), /invalid_parent_transaction/);
  const followUp = await service.dispatch(dialogueTurn(), { ...args, parentTransactionId });
  assert.notEqual(followUp.transactionId, parentTransactionId, "parent ID changes the event identity");
  const draft = { repository: repository.fullName, action: "ISSUE_CREATE", summary: "Draft next steps", parentTransactionId };
  await assert.rejects(service.dispatch(dialogueTurn(), { ...draft, issueNumber: 12 }), /invalid_exec_target/);
  await assert.rejects(service.dispatch(dialogueTurn(), { ...draft, pullRequestNumber: 12 }), /invalid_review_target/);
  const create = await service.dispatch(dialogueTurn(), draft);
  const exec = await service.dispatch(dialogueTurn([repository.fullName], "63"), { ...args, action: "EXEC", summary: "Implement option one", parentTransactionId });
  assert.ok(exec.approvalId);
  assert.equal(f.store.transaction(exec.transactionId)?.status, "waiting-approval");
  await f.runtime.processOnce();
  for (const requested of [followUp, create]) {
    const launched = f.launches.find(({ tx }) => tx.transactionId === requested.transactionId)!;
    assert.ok(launched);
    assert.equal(launched.parentHandoff?.transactionId, parentTransactionId);
    assert.equal(launched.parentHandoff?.phase, "Result");
    assert.match(launched.parentHandoff!.summary, /Final handoff \[REDACTED\]/);
    assert.equal(launched.parentHandoff?.nextStep, "Try the smaller change");
    assert.equal(launched.parentHandoff?.options?.[0].recommended, true);
    assert.deepEqual(launched.parentHandoff?.evidence?.[0], evidence);
  }
  const post = await http(t, f);
  const consultLaunch = f.launches.find(({ tx }) => tx.transactionId === followUp.transactionId)!;
  const approval = await post("approvals", followUp.transactionId, consultLaunch.token, { requestId: "write", scope: "work", question: "Proceed?" });
  assert.equal(approval.status, 403);
  assert.equal(approval.body.error, "consult_read_only");
  const effect = await post("phase", followUp.transactionId, consultLaunch.token,
    { requestId: "effect", effect: { key: `work:${followUp.transactionId}:write`, target: "Issue" } });
  assert.equal(effect.status, 403);
  await f.runtime.discordReply(exec.approvalId!, 1, actor, { decision: "approve", evidence: "discord:consult-to-exec" });
  f.store.phase(f.store.transaction(create.transactionId)!, "Done", "completed", "Draft finished", null, null);
  await f.runtime.processOnce();
  assert.equal(f.launches.find(({ tx }) => tx.transactionId === exec.transactionId)?.parentHandoff?.transactionId, parentTransactionId);
});

test("CONSULT failures complete with durable FYI handoffs and release runner resources", async t => {
  for (const mode of ["planning", "worktree", "missing-entry-skill", "launch", "first-exit"] as const) await t.test(mode, async child => {
    const handoffs: PhaseHandoffRecord[] = [];
    const f = fixture(child, false, undefined, () => ({
      notify: async () => assert.fail("unexpected announcement"), approval: async () => assert.fail("unexpected approval"),
      blocker: async () => assert.fail("unexpected recovery blocker"), handoff: async (_, item) => { handoffs.push(item); },
    }), {
      path() { if (mode === "planning") throw new Error("fixture_plan_failed"); return "/fixture/worktree"; },
      async ensure() { if (mode === "worktree") throw new Error("fixture_worktree_failed"); },
    });
    if (mode === "launch") f.startResult = "unavailable";
    if (mode === "missing-entry-skill") f.workflow.entrySkill = join(f.folder, "missing", "SKILL.md");
    const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
    const result = await service.dispatch(dialogueTurn(), { repository: repository.fullName, action: "CONSULT", summary: "Inspect" });
    await f.runtime.processOnce();
    if (mode === "first-exit") {
      f.probe = { exitCode: 1 };
      await f.runtime.processOnce();
      const failed = f.store.transaction(result.transactionId)!;
      assert.equal(failed.status, "completed", "first confirmed exit completes without a retry delay");
      assert.equal(f.store.recordedRunnerExit(failed)?.exitCode, 1);
      assert.equal(f.store.dueRunnerCleanups(16).some(job => job.transactionId === failed.transactionId), true);
      f.advance(10_000);
    }
    assert.equal(f.launches.length, mode === "launch" || mode === "first-exit" ? 1 : 0);
    await f.runtime.processOnce();
    const tx = f.store.transaction(result.transactionId)!;
    assert.equal(tx.status, "completed");
    assert.equal(tx.waitingReason, null);
    assert.equal(f.store.lease(tx), undefined);
    assert.equal(f.store.active().some(item => item.transactionId === tx.transactionId), false);
    assert.equal(f.store.pendingApproval(tx.transactionId), undefined);
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0].status, "completed");
    assert.equal(handoffs[0].handoff.intent, "info");
    const reasons = { planning: "工作树不可用", worktree: "工作树不可用", "missing-entry-skill": "工作流绑定已变更",
      launch: "无法连接 Herdr", "first-exit": "咨询进程在提交结果前退出" };
    const reason = reasons[mode];
    assert.ok(handoffs[0].handoff.summary.includes(reason));
    assert.match(handoffs[0].handoff.summary, /发起新的咨询/);
    assert.equal(select(f, "SELECT 1 FROM worktree_cleanup_queue WHERE transactionId = ?", tx.transactionId).length, mode === "planning" ? 0 : 1);
  });
});

test("ambiguous CONSULT launch persists named cleanup and closes the orphan after restart", async t => {
  const workspace = "/fixture/unknown-consult-launch";
  const terminal = "t42";
  let live = false;
  let removal = false;
  let cleanedWorktree = false;
  let launchName = "";
  const lookups: string[] = [];
  const cleanups: string[] = [];
  const f = fixture(t, false, (_, fallback) => ({
    ...fallback,
    async start(input) { launchName = input.name; live = true; return "unknown"; },
    async find(name, _signal, cleanupWorkspace) {
      assert.equal(name, launchName);
      assert.equal(cleanupWorkspace, workspace);
      lookups.push(name);
      return lookups.length === 1 ? "absent" : { terminal, createdMs: 42 };
    },
    async cleanup(target, mode, options) {
      assert.deepEqual(target, { terminal, terminalName: launchName, terminalCreatedMs: 42, workspace });
      assert.equal(mode, "close");
      assert.equal(options?.authorize?.({ state: live ? "live" : "finished", name: live ? launchName : undefined, createdMs: 42 }), true);
      cleanups.push(target.terminal);
      if (live) { live = false; return { status: "killed", observedName: launchName }; }
      removal = true;
      return { status: "removed" };
    },
    async hasTerminalAtWorkspace(cwd) { assert.equal(cwd, workspace); return removal ? "clear" : "occupied"; },
  }), undefined, {
    path: () => workspace, ensure: async () => {},
    async cleanup(_workflow, _id, cwd) { assert.equal(cwd, workspace); assert.equal(live, false); cleanedWorktree = true; return { status: "removed" }; },
  });
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const { transactionId } = await service.dispatch(dialogueTurn(), { repository: repository.fullName, action: "CONSULT", summary: "Inspect" });
  await f.runtime.processOnce();
  const done = f.store.transaction(transactionId)!;
  assert.equal(done.status, "completed");
  assert.equal(f.store.lease(done), undefined);
  assert.match(f.store.phaseHandoff(transactionId)!.handoff.summary, /后台处理进程启动结果未知.*发起新的咨询/);
  assert.deepEqual(f.store.unresolvedEffects(transactionId), []);
  assert.deepEqual(select(f, "SELECT receipt FROM transaction_effects WHERE transactionId = ? AND kind = 'runner-launch'", transactionId),
    [{ receipt: JSON.stringify({ status: "cleanup_queued" }) }]);
  await eventually(() => select(f, "SELECT attempts FROM runner_cleanup_queue WHERE terminal = ?", launchName)[0]?.attempts === 1,
    "the reconciler kept the name during delayed Herdr visibility");
  assert.equal(live, true);
  await delay(0); // Let the asynchronous cleanup tick finish before reopening its store.
  f.reopen();
  f.advance(2_000);
  await f.runtime.processOnce();
  await eventually(() => select(f, "SELECT attempts FROM runner_cleanup_queue WHERE terminal = ?", terminal)[0]?.attempts === 2,
    "cleaned up the identified living runner and retained its address across inventory changes");
  assert.equal(live, false);
  await delay(0);
  f.advance(2_000);
  await f.runtime.processOnce();
  await eventually(() => cleanedWorktree && worktreeQueue(f).length === 0, "worktree cleanup proceeds after runner removal");
  assert.deepEqual(lookups, [launchName, launchName]);
  assert.deepEqual(cleanups, [terminal, terminal]);
});

test("a lost hc launch acknowledgement recovers a nameless runner that exited immediately", async t => {
  for (const withReceipt of [true, false]) await t.test(withReceipt ? "child receipt" : "pre-launch inventory", async child => {
    const workspace = "/fixture/fast-consult-exit";
    const previous = { address: "t41", cwd: workspace, state: "finished" as const, created_ms: 41 };
    const finished = { address: "t42", cwd: workspace, state: "finished" as const, created_ms: 42, exit_code: 1 };
    let hc!: ReturnType<typeof fakeCleanupHc>;
    let removed = 0;
    const f = fixture(child, false, folder => {
      hc = fakeCleanupHc(folder);
      hc.set([previous]);
      hc.loseLaunchAcknowledgement(finished, withReceipt);
      return openHcRunner(folder, 5_000, hc.bin);
    }, undefined, {
      path: () => workspace, ensure: async () => {},
      async cleanup(_workflow, _id, cwd) {
        assert.equal(cwd, workspace);
        assert.deepEqual(hc.read(), []);
        removed++;
        return { status: "removed" };
      },
    });
    writeFileSync(join(f.folder, "pi"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const path = process.env.PATH;
    process.env.PATH = `${f.folder}${delimiter}${path ?? ""}`;
    child.after(() => { process.env.PATH = path; });

    const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
    const { transactionId } = await service.dispatch(dialogueTurn(), { repository: repository.fullName, action: "CONSULT", summary: "Inspect" });
    await f.runtime.processOnce();
    const tx = f.store.transaction(transactionId)!;
    assert.equal(tx.status, "running");
    assert.equal(tx.terminal, finished.address);
    assert.equal(tx.terminalCreatedMs, finished.created_ms);
    assert.deepEqual(hc.read(), [previous, finished]);
    assert.deepEqual(hc.commands().map(([command]) => command), withReceipt ? ["ls", "run", "ls"] : ["ls", "run", "ls", "ls"]);
    const root = join(f.folder, "worker-sessions");
    const receipt = join(root, `${tx.terminalName}.launch.json.receipt`);
    if (withReceipt) {
      assert.equal(statSync(receipt).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(readFileSync(receipt, "utf8")), { terminal: finished.address, workspace, transactionId, generation: tx.generation });
    } else assert.equal(existsSync(receipt), false);
    await delay(0);
    await f.runtime.processOnce();
    await eventually(() => hc.read().length === 1 && cleanupQueue(f).length === 0 && worktreeQueue(f)[0]?.attempts === 1,
      "removed the bound terminal and waited for the older terminal to clear");
    assert.deepEqual(hc.read(), [previous]);
    assert.deepEqual(hc.commands().filter(([command]) => command === "rm"), [["rm", finished.address]]);
    assert.equal(removed, 0);
    assert.deepEqual(readdirSync(root).filter(name => name.includes(".launch.json")), []);

    hc.set([]);
    await delay(0);
    f.advance(2_000);
    await f.runtime.processOnce();
    await eventually(() => removed === 1 && worktreeQueue(f).length === 0, "removed the worktree after the workspace cleared");
    assert.equal(cleanupQueue(f).length, 0);
    assert.deepEqual(hc.read(), []);
  });
});

test("an unidentified nameless finished terminal keeps CONSULT cleanup pending until it clears", async t => {
  const workspace = "/fixture/unidentified-consult-exit";
  const unknown = { address: "t42", cwd: workspace, state: "finished" as const, created_ms: 42, exit_code: 1 };
  let runner!: ReturnType<typeof openHcRunner>;
  let hc!: ReturnType<typeof fakeCleanupHc>;
  let removed = 0;
  const f = fixture(t, false, folder => {
    hc = fakeCleanupHc(folder);
    hc.set([unknown]);
    hc.direct("run", { fail: true });
    runner = openHcRunner(folder, 5_000, hc.bin);
    return runner;
  }, undefined, {
    path: () => workspace, ensure: async () => {},
    async cleanup() { removed++; return { status: "removed" }; },
  });
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const { transactionId } = await service.dispatch(dialogueTurn(), { repository: repository.fullName, action: "CONSULT", summary: "Inspect" });
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(transactionId)?.status, "completed");
  await eventually(() => cleanupQueue(f)[0]?.attempts === 1, "queued reconciliation for the ambiguous launch");
  const [{ terminal: name }] = cleanupQueue(f);
  assert.ok(typeof name === "string");
  const receipt = join(f.folder, "worker-sessions", `${name}.launch.json.receipt`);
  assert.equal(existsSync(receipt), false);
  assert.equal(await runner.find(name, undefined, workspace), "unknown");
  writeFileSync(receipt, JSON.stringify({ terminal: unknown.address, workspace, transactionId, generation: 1 }));
  chmodSync(receipt, 0o644);
  f.advance(2_000);
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f)[0]?.attempts === 2, "retained runner cleanup after the second lookup");
  assert.equal(cleanupQueue(f).length, 1);
  assert.deepEqual(hc.read(), [unknown]);
  assert.equal(hc.commands().some(([command]) => command === "rm"), false);
  assert.equal(removed, 0);

  hc.set([]);
  await delay(0);
  f.advance(4_000);
  await f.runtime.processOnce();
  await eventually(() => removed === 1 && worktreeQueue(f).length === 0, "released cleanup once Herdr confirmed the workspace was clear");
  assert.equal(cleanupQueue(f).length, 0);
  assert.equal(hc.commands().some(([command]) => command === "rm"), false);
  assert.equal(existsSync(receipt), false);
});

test("a child receipt survives provisional absence until Herdr publishes the fast-exiting runner", async t => {
  for (const reopen of [false, true]) await t.test(reopen ? "reopen with a 25-hour-old receipt" : "retry without reopening", async child => {
    const workspace = "/fixture/delayed-consult-exit";
    const finished = { address: "t42", cwd: workspace, state: "finished" as const, created_ms: 42, exit_code: 1 };
    let hc!: ReturnType<typeof fakeCleanupHc>;
    let launchName = "";
    let removed = 0;
    const f = fixture(child, false, folder => {
      if (!hc) {
        hc = fakeCleanupHc(folder);
        hc.loseLaunchAcknowledgement(finished, true, true);
      }
      const runner = openHcRunner(folder, 5_000, hc.bin);
      return { ...runner, async start(input, signal) { launchName = input.name; return runner.start(input, signal); } };
    }, undefined, {
      path: () => workspace, ensure: async () => {},
      async cleanup() { assert.deepEqual(hc.read(), []); removed++; return { status: "removed" }; },
    });
    writeFileSync(join(f.folder, "pi"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const path = process.env.PATH;
    process.env.PATH = `${f.folder}${delimiter}${path ?? ""}`;
    child.after(() => { process.env.PATH = path; });

    const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
    const { transactionId } = await service.dispatch(dialogueTurn(), { repository: repository.fullName, action: "CONSULT", summary: "Inspect" });
    await f.runtime.processOnce();
    assert.equal(f.store.transaction(transactionId)?.status, "completed");
    const receipt = join(f.folder, "worker-sessions", `${launchName}.launch.json.receipt`);
    assert.equal(statSync(receipt).mode & 0o777, 0o600);
    await eventually(() => cleanupQueue(f)[0]?.attempts === 1, "scheduled a retry after the first empty cleanup inventory");
    assert.equal(existsSync(receipt), true);
    assert.deepEqual(hc.read(), []);
    assert.equal(removed, 0);

    hc.set([finished]);
    await delay(0);
    if (reopen) {
      const older = new Date(Date.now() - 25 * 60 * 60_000);
      utimesSync(receipt, older, older);
      f.reopen();
      assert.equal(cleanupQueue(f)[0]?.terminalName, launchName);
      assert.equal(existsSync(receipt), true);
    }
    f.advance(reopen ? 25 * 60 * 60_000 : 2_000);
    await f.runtime.processOnce();
    await eventually(() => removed === 1 && worktreeQueue(f).length === 0, "removed the now-visible runner and its worktree");
    assert.deepEqual(hc.commands().filter(([command]) => command === "rm"), [["rm", finished.address]]);
    assert.deepEqual(hc.read(), []);
    assert.equal(cleanupQueue(f).length, 0);
    assert.equal(existsSync(receipt), false);
  });
});

test("an incomplete pre-launch inventory cannot identify a pre-existing nameless runner", async t => {
  const workspace = "/fixture/incomplete-consult-inventory";
  const older = { address: "t41", cwd: workspace, state: "finished" as const, created_ms: 41, exit_code: 1 };
  let hc!: ReturnType<typeof fakeCleanupHc>;
  let startResult: RunnerStart | undefined;
  const f = fixture(t, false, folder => {
    hc = fakeCleanupHc(folder);
    hc.set([older]);
    hc.direct("ls", { hideFinishedOnce: true });
    hc.direct("run", { fail: true });
    const runner = openHcRunner(folder, 5_000, hc.bin);
    return { ...runner, async start(input, signal) { return startResult = await runner.start(input, signal); } };
  }, undefined, { path: () => workspace, ensure: async () => {} });
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const { transactionId } = await service.dispatch(dialogueTurn(), { repository: repository.fullName, action: "CONSULT", summary: "Inspect" });
  await f.runtime.processOnce();
  assert.deepEqual(hc.commands().slice(0, 3).map(([command]) => command), ["ls", "run", "ls"]);
  assert.equal(startResult, "unknown");
  assert.equal(f.store.transaction(transactionId)?.terminal, null);
  await eventually(() => cleanupQueue(f)[0]?.attempts === 1, "retained cleanup for identity reconciliation");
  assert.deepEqual(hc.read(), [older]);
  assert.equal(hc.commands().some(([command]) => command === "rm"), false);
});

test("dialogue dispatch freezes trusted context for all four gate levels", async (context) => {
  const f = fixture(context);
  const sibling = "sandbox/sibling";
  const other = "sandbox/unconfigured";
  const workflow = { ...f.workflow, repository: sibling, configRevision: "sibling-revision", allowedIssueTargetRepos: ["another/repo"] };
  f.config.workflows.set(sibling, workflow);
  f.workflow.allowedIssueTargetRepos = [repository.fullName, sibling, other];
  const turn = dialogueTurn([repository.fullName, sibling]);
  const protocol = { protocolRevision: "c".repeat(40) };
  let available = false;
  const service = dialogueDispatch(f.runtime, async () => available ? protocol : undefined, () => ["fake-input-secret"]);
  const args = { repository: repository.fullName, summary: "Requested work with fake-input-secret" };
  await assert.rejects(service.dispatch(turn, { ...args, action: "CONSULT" }), /bot_protocol_unavailable/);
  available = true;
  for (const action of ["CONSULT", "REVIEW", "EXEC", "ISSUE_CREATE"]) {
    const request = { ...args, action };
    const result = await service.dispatch(turn, request);
    const tx = f.store.transaction(result.transactionId)!;
    assert.equal(tx.status, "queued");
    assert.equal(tx.envelope.action, action);
    assert.equal(tx.envelope.role, action === "REVIEW" ? "review" : "execution");
    assert.deepEqual(tx.envelope.route, { configRevision: f.workflow.configRevision });
    assert.equal(tx.envelope.object.kind, "discord_request");
    if (tx.envelope.object.kind !== "discord_request") throw new Error("unexpected_fixture_object");
    assert.equal(tx.envelope.object.targetRepository, repository.fullName);
    assert.equal(tx.envelope.object.protocolRevision, protocol.protocolRevision);
    assert.equal(tx.envelope.object.sourceMessageUrl, `https://discord.com/channels/${guild}/82/803`);
    assert.equal(tx.envelope.object.requester.discordUserId, actor.id);
    assert.equal(tx.envelope.object.summary, "Requested work with [REDACTED]");
    assert.deepEqual(await service.dispatch(turn, request), result);
  }
  const hold = await service.dispatch(dialogueTurn(turn.allowedRepos, "63"), { ...args, action: "EXEC" });
  const tx = f.store.transaction(hold.transactionId)!;
  const approval = f.store.approval(hold.approvalId!)!;
  assert.equal(tx.status, "waiting-approval");
  assert.equal(tx.envelope.authorization.source, "approval");
  assert.equal(tx.envelope.authorization.evidenceRef, approval.approvalId);
  await f.runtime.processOnce();
  assert.equal(f.launches.some(launch => launch.tx.transactionId === tx.transactionId), false);
  assert.ok(f.approvals.includes(approval.approvalId));
  await assert.rejects(f.runtime.discordReply(approval.approvalId, 1, { ...actor, id: "63" }, { decision: "approve", evidence: "bad-click" }), /invalid_approver/);
  const approved = { decision: "approve", evidence: "click" } as const;
  await f.runtime.discordReply(approval.approvalId, 1, actor, approved);
  await f.runtime.discordReply(approval.approvalId, 1, actor, approved);
  assert.equal(f.store.transaction(tx.transactionId)?.status, "queued");
  assert.equal(f.store.transaction(tx.transactionId)?.version, 2);
  assert.equal(f.reads, 0);
  const issueRequest = { ...args, action: "ISSUE_CREATE" };
  const cross = await service.dispatch(dialogueTurn(), { ...issueRequest, targetRepository: sibling });
  const crossTx = f.store.transaction(cross.transactionId)!;
  assert.equal(crossTx.envelope.repository, sibling);
  assert.equal(crossTx.discordScope?.originatingRepository, repository.fullName);
  assert.equal(crossTx.discordScope?.issueTargetRepository, sibling);
  f.runtime.assertIssueTarget(crossTx, sibling);
  assert.throws(() => f.runtime.assertIssueTarget(crossTx, "another/repo"), /issue_target_not_allowed/);
  const fallback = await service.dispatch(turn, { ...issueRequest, targetRepository: other });
  assert.equal(f.store.transaction(fallback.transactionId)?.envelope.repository, repository.fullName);
  assert.equal(f.store.transaction(fallback.transactionId)?.discordScope?.issueTargetRepository, other);
  await assert.rejects(service.dispatch(turn, { ...issueRequest, targetRepository: "another/repo" }), /issue_target_not_allowed/);
  await assert.rejects(service.dispatch(dialogueTurn(), { ...args, repository: sibling, action: "CONSULT" }), /repository_out_of_scope/);
});

test("issue-create callback delivers approval only for the current normalized draft and target", async (context) => {
  const discord = fakeDiscord();
  const cards: ReturnType<typeof renderNoticePayload>[] = [];
  const sibling = "sandbox/sibling";
  const extra = "sandbox/sibling-only";
  const f = fixture(context, false, undefined, (store, config) => {
    config.global.discordPresentation.mode = "daily";
    const origin = config.workflows.get(repository.fullName)!;
    origin.allowedIssueTargetRepos = [sibling];
    config.instance.discord.channelIds[origin.discordChannel] = "81";
    config.instance.discord.channelIds.sibling = "91";
    config.workflows.set(sibling, { ...origin, repository: sibling, discordChannel: "sibling", configRevision: "sibling-revision", allowedIssueTargetRepos: [extra] });
    return createDurablePresentation(store, config, { ...discord.port, async send(channel, message, nonce, signal) {
      cards.push(renderNoticePayload(message));
      return discord.port.send(channel, message, nonce, signal);
    }, async edit(channel, id, message, signal) {
      assert.equal(message.replyTo, undefined);
      assert.ok(!("message_reference" in renderNoticePayload(message, true)));
      return discord.port.edit(channel, id, message, signal);
    } });
  });
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: "c".repeat(40) }), () => []);
  const { transactionId: id } = await service.dispatch({ ...dialogueTurn(), channelId: "81" }, { repository: repository.fullName, targetRepository: sibling,
    action: "ISSUE_CREATE", summary: "Draft an issue. Include all the original context." });
  // Simulate reopening an events database that predates the additive origin index.
  f.bus.store.db.exec("DROP TABLE issue_origin_links");
  f.reopen();
  assert.equal(f.store.transaction(id)?.status, "queued");
  assert.deepEqual(f.store.issueOrigins({ originTxId: id }), []);
  await f.runtime.processOnce();
  const token = f.launches.at(-1)!.token;
  const post = await http(context, f);
  const draft = { title: "  First title  ", body: " First line\r\nSecond line\r\n", labels: [" feature ", "bug", "bug"] };
  const input = { scope: "issue-create", targetRepository: sibling, handoff: { summary: "Review this draft" }, draft };
  const denied = await post("approvals", id, token, { ...input, requestId: "denied", targetRepository: extra });
  assert.equal(denied.status, 403);
  const first = await post("approvals", id, token, { ...input, requestId: "draft-1" });
  assert.equal(first.status, 200);
  const hash = createHash("sha256").update('{"body":"First line\\nSecond line","labels":["bug","feature"],"title":"First title"}').digest("hex");
  assert.equal(first.body.draftHash, hash);
  assert.equal(first.body.targetRepository, sibling);
  assert.deepEqual(f.store.approval(first.body.approvalId)?.binding?.issue?.draft,
    { title: "First title", body: "First line\nSecond line", labels: ["bug", "feature"] });
  await f.runtime.processOnce();
  const card = JSON.stringify(cards.at(-1));
  assert.match(card, /"accent_color":16096779/);
  assert.match(card, /sandbox\/sibling/);
  assert.match(card, /First title/);
  assert.match(card, /First line\\nSecond line/);
  assert.equal(discord.sends[0].channel, "81");
  assert.deepEqual(cards[0].message_reference, { message_id: "803", fail_if_not_exists: false });
  assert.deepEqual(discord.threads, []);
  const approvalMapping = f.store.mapping(`approval-message:${first.body.approvalId}`)!;
  assert.deepEqual([approvalMapping.channel_id, approvalMapping.thread_id], ["81", null]);
  const routedSlot = f.store.getPresentationSlot(stableKey("81", sibling, "discord_request", id, first.body.approvalId))!;
  assert.deepEqual([routedSlot.channel_id, routedSlot.thread_id], ["91", "81"]);
  assert.equal(resolveReplyTargetContext(f.store, "81", approvalMapping.message_id, [sibling])?.repository, sibling);
  const details: unknown[] = [];
  await handleNoticeDetailInteraction(f.store, f.config, { customId: `detail:approval:${first.body.approvalId}`, guildId: guild,
    channelId: "81", user: actor, reply: async (payload: unknown) => { details.push(payload); } } as unknown as Parameters<typeof handleNoticeDetailInteraction>[2],
    () => [], "http://localhost/");
  assert.match(JSON.stringify(details), /技术详情.*Include all the original context.*First title/);
  await f.runtime.discordReply(first.body.approvalId, 1, actor, { decision: "reply", reason: "Please revise the title", evidence: "reply-1" });
  await f.runtime.processOnce();
  assert.equal(discord.edits[0].channel, "81");
  const editMapping = f.store.mapping(`approval-view:${first.body.approvalId}:2`)!;
  assert.deepEqual([editMapping.channel_id, editMapping.thread_id], ["81", null]);
  assert.equal((f.messages.at(-1)?.message.receipt as { issueCreate?: unknown }).issueCreate, undefined);
  await assert.rejects(f.runtime.discordReply(first.body.approvalId, 1, actor, { decision: "approve", evidence: "old-click" }), /approval_decision_conflict/);
  const revisedToken = f.launches.at(-1)!.token;
  const unchanged = await post("approvals", id, revisedToken, { ...input, requestId: "draft-unchanged" });
  assert.deepEqual(unchanged, { status: 409, body: { error: "issue_draft_unchanged" } });
  const unsafe = await post("approvals", id, revisedToken, { ...input, requestId: "draft-invalid", draft: { ...draft, initialStage: "draft\nready" } });
  assert.equal(unsafe.status, 400);
  const revised = await post("approvals", id, revisedToken, { ...input, requestId: "draft-2", draft: { ...draft, initialStage: "draft" } });
  assert.equal(revised.status, 200);
  const revisedHash = createHash("sha256").update('{"body":"First line\\nSecond line","initialStage":"draft","labels":["bug","feature"],"title":"First title"}').digest("hex");
  assert.equal(revised.body.draftHash, revisedHash);
  await f.runtime.processOnce();
  assert.match(JSON.stringify(cards.at(-1)), /初始阶段 draft/);
  const approval = f.store.approval(revised.body.approvalId)!;
  await f.runtime.discordReply(approval.approvalId, approval.version, actor, { decision: "approve", evidence: "approved-revision" });
  await f.runtime.processOnce();
  const last = f.messages.at(-1)?.message;
  assert.equal(last?.scope, "issue-create");
  assert.deepEqual((last?.receipt as { issueCreate?: unknown }).issueCreate, { approvalId: approval.approvalId, transactionId: id,
    generation: approval.generation, version: approval.binding!.transactionVersion, targetRepository: sibling,
    draftHash: revised.body.draftHash, initialStage: "draft" });
  const newer = await post("approvals", id, f.launches.at(-1)!.token, { ...input, requestId: "draft-3", draft: { ...draft, title: "New direction" } });
  assert.equal(newer.status, 200);
  assert.equal(f.store.approval(approval.approvalId)?.invalidated, "issue_draft_superseded");
  await f.runtime.discordReply(newer.body.approvalId, 1, actor, { decision: "approve", evidence: "approved-newer" });
  await f.runtime.processOnce();
  const completionToken = f.launches.at(-1)!.token;
  const subscribed = await post("subscriptions", id, completionToken, { requestId: "subscribe-created", operation: "register",
    object: { kind: "issue", number: 211 }, eventActions: [{ event: "issues", actions: ["closed"] }] });
  assert.deepEqual(subscribed, { status: 403, body: { error: "subscription_object_out_of_scope" } });
  for (const [index, { message }] of f.messages.entries()) {
    if (message.type !== "approval-decision" && message.type !== "approval-invalidation") continue;
    const ack = await post("deliveries/ack", id, completionToken, { requestId: `ack-issue-approval-${index}`, approvalRequestId: message.requestId });
    assert.equal(ack.status, 200, JSON.stringify(ack.body));
  }
  const issueUrl = `https://github.com/${sibling}/issues/211`;
  const completion = { requestId: "complete-issue-create", status: "completed", phase: "Issue created", summary: "Approved draft created",
    version: f.store.transaction(id)!.version,
    handoff: { summary: "Created the issue", evidence: [
      { label: "Created Issue", url: issueUrl }, { label: "Duplicate evidence", url: issueUrl },
      { label: "Foreign Issue", url: `https://github.com/${extra}/issues/8` },
      { label: "PR", url: `https://github.com/${sibling}/pull/9` },
      { label: "External host", url: `https://github.com.example/${sibling}/issues/10` },
      { label: "Issue comment", url: `https://github.com/${sibling}/issues/11#issuecomment-8` },
    ] } };
  const completed = await post("phase", id, completionToken, completion);
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  assert.deepEqual(await post("phase", id, completionToken, completion), completed);
  const link = { originTxId: id, targetRepository: sibling, issueNumber: 211, approvalId: newer.body.approvalId, createdAt: f.now };
  assert.deepEqual(f.store.issueOrigins({ originTxId: id }), [link]);
  f.reopen();
  assert.equal(f.store.transaction(id)?.status, "completed");
  assert.deepEqual(f.store.issueOrigins({ targetRepository: sibling.toUpperCase(), issueNumber: 211 }), [link]);
  assert.deepEqual(f.store.issueOrigins({ targetRepository: extra, issueNumber: 8 }), []);
  assert.equal(f.reads, 0, "Discord approvals never query a synthetic GitHub object number");
});

for (const scenario of ["runner generation change", "later rejection of the same draft", "later rejection of a superseding draft",
  "later approval of an unused superseding draft"] as const) {
  test(`issue origin retains the acknowledged approval after ${scenario}`, async context => {
    const f = fixture(context);
    const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
    const { transactionId: id } = await service.dispatch(dialogueTurn(), { repository: repository.fullName,
      action: "ISSUE_CREATE", summary: "Prepare an Issue" });
    await f.runtime.processOnce();
    const token = f.launches.at(-1)!.token;
    const post = await http(context, f);
    const input = { scope: "issue-create", targetRepository: repository.fullName,
      draft: { title: "Report a workflow issue", body: "Details of the workflow issue", initialStage: "draft" }, handoff: { summary: "Review the feedback draft" } };
    const first = await post("approvals", id, token, { ...input, requestId: "first-draft" });
    assert.equal(first.status, 200);
    await f.runtime.discordReply(first.body.approvalId, first.body.version, actor, { decision: "approve", evidence: "first-approved" });
    await f.runtime.processOnce();
    const resumedToken = f.launches.at(-1)!.token;
    const delivery = f.messages.at(-1)!.message;
    assert.equal(delivery.approvalId, first.body.approvalId);
    assert.equal(delivery.generation, 1);
    const secondApproved = scenario === "later approval of an unused superseding draft";
    const issueUrl = `https://github.com/${repository.fullName}/issues/73`;
    const effect = { key: `work:${id}:issue-create:${first.body.approvalId}`, target: repository.fullName };
    if (secondApproved) {
      const intent = await post("phase", id, resumedToken, { requestId: "first-intent", approvalRequestId: delivery.requestId,
        version: f.store.transaction(id)!.version, status: "running", phase: "Creating Issue", summary: "Creating the first draft", effect });
      assert.equal(intent.status, 200, JSON.stringify(intent.body));
    }
    const checkpoint = await post("phase", id, resumedToken, { requestId: "checkpoint", approvalRequestId: delivery.requestId,
      version: f.store.transaction(id)!.version, status: "running", phase: "Issue created", summary: "Issue created", checkpoint: "created-issue-73",
      ...(secondApproved && { effect: { ...effect, receipt: issueUrl } }) });
    assert.equal(checkpoint.status, 200);

    if (scenario === "runner generation change") {
      f.probe = "exited";
      f.session = false;
      await f.runtime.processOnce();
      assert.equal(f.store.transaction(id)?.status, "queued");
      f.advance(5_000);
      await f.runtime.processOnce();
      assert.equal(f.store.transaction(id)?.generation, 2);
      assert.equal(f.store.transaction(id)?.checkpoint, "created-issue-73");
      assert.equal(f.store.approval(first.body.approvalId)?.invalidated, "transaction_generation_changed");
      assert.equal(f.launches.length, 3);
    } else {
      const superseded = secondApproved || scenario === "later rejection of a superseding draft";
      const draft = superseded ? { ...input.draft, title: "Report a different workflow issue" } : input.draft;
      const later = await post("approvals", id, resumedToken, { ...input, draft, requestId: "later-draft" });
      assert.equal(later.status, 200);
      assert.notEqual(later.body.approvalId, first.body.approvalId);
      if (superseded) {
        assert.notEqual(later.body.draftHash, first.body.draftHash);
      } else {
        assert.equal(later.body.draftHash, first.body.draftHash);
      }
      const decision = secondApproved ? "approve" : "reject";
      await f.runtime.discordReply(later.body.approvalId, later.body.version, actor, { decision, evidence: `later-${decision}` });
      await f.runtime.processOnce();
      const laterToken = f.launches.at(-1)!.token;
      if (superseded) {
        const revoked = f.messages.find(({ message }) => message.type === "approval-invalidation" &&
          message.approvalId === first.body.approvalId)?.message;
        assert.ok(revoked);
        const ack = await post("deliveries/ack", id, laterToken, { requestId: "ack-invalidation", approvalRequestId: revoked.requestId });
        assert.equal(ack.status, 200);
      }
      const laterDelivery = f.messages.findLast(({ message }) => message.type === "approval-decision")!.message;
      assert.equal(laterDelivery.approvalId, later.body.approvalId);
      assert.equal((laterDelivery.receipt as { decision: string }).decision, decision);
      const ack = await post("deliveries/ack", id, laterToken, { requestId: "ack-later-decision", approvalRequestId: laterDelivery.requestId });
      assert.equal(ack.status, 200);
      assert.equal(f.store.approval(first.body.approvalId)?.invalidated, superseded ? "issue_draft_superseded" : null);
    }

    const finished = await post("phase", id, f.launches.at(-1)!.token, { requestId: "completed", version: f.store.transaction(id)!.version,
      status: "completed", phase: "Delivery complete", summary: "Completed delivery", handoff: { summary: "Feedback Issue created",
        evidence: [{ label: "Created Issue", url: issueUrl }] } });
    assert.equal(finished.status, 200, JSON.stringify(finished.body));
    assert.deepEqual(f.store.completedIssue(f.store.transaction(id)!, f.store.phaseHandoff(id)!),
      { repository: repository.fullName, issueNumber: 73 });
    assert.deepEqual(f.store.issueOrigins({ targetRepository: repository.fullName, issueNumber: 73 }), [
      { originTxId: id, targetRepository: repository.fullName, issueNumber: 73, approvalId: first.body.approvalId, createdAt: f.now },
    ]);
  });
}

test("issue-create approval card shows the initial stage with fifty maximum-length labels", async context => {
  const discord = fakeDiscord();
  const cards: ReturnType<typeof renderNoticePayload>[] = [];
  const f = fixture(context, false, undefined, (store, config) => createDurablePresentation(store, config, {
    ...discord.port,
    async send(channel, message, nonce, signal) {
      if (message.card?.notice.kind === "approval") cards.push(renderNoticePayload(message));
      return discord.port.send(channel, message, nonce, signal);
    },
  }));
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const labels = Array.from({ length: 50 }, (_, index) => `label-${String(index).padStart(2, "0")}`.padEnd(50, "x"));
  const approval = await post("approvals", id, token, { requestId: "approval", scope: "issue-create", targetRepository: repository.fullName,
    draft: { title: "Feedback with many labels", body: "Details of the workflow issue", labels, initialStage: "draft" },
    handoff: { summary: "Review the feedback draft" } });
  assert.equal(approval.status, 200);
  await f.runtime.processOnce();
  assert.equal(cards.length, 1);
  const card = JSON.stringify(cards[0]);
  assert.match(card, /"accent_color":16096779/);
  assert.match(card, /标题 Feedback with many labels\\n初始阶段 draft\\n标签 label-00/);
  assert.doesNotMatch(card, /label-49/);
});

test("delivery feedback approval wakes the same execution or review session and permits normal completion", async context => {
  for (const action of ["CONSULT", "EXEC", "REVIEW"] as const) {
    for (const decision of ["approve", "reject"] as const) await context.test(`${action} ${decision}`, async child => {
      const f = fixture(child);
      const reviewing = action === "REVIEW";
      const role = reviewing ? "review" : "execution";
      const ref = reviewing ? pr : issue;
      if (action === "CONSULT") f.issue = consultIssueState;
      const { id, token } = await f.launch(ref);
      const initial = f.store.transaction(id)!;
      assert.equal(initial.envelope.action, action);
      assert.equal(initial.role, role);
      assert.equal(f.launches[0].ghProfile, reviewing ? "grok-bot" : "local-agent");
      const post = await http(child, f);
      const delivered = await post("phase", id, token, { requestId: "delivered", version: initial.version,
        status: "running", phase: "Main task delivered", summary: "Main result is ready", checkpoint: "main-result" });
      assert.equal(delivered.status, 200);
      // A PR can merge between delivery and opening the feedback approval.
      if (reviewing) f.pr = { ...prState, state: "closed", merged: true, closedAt: time };
      const input = { scope: "issue-create", targetRepository: repository.fullName,
        draft: { title: "Workflow feedback", body: "A workflow issue found during delivery", labels: ["type:tooling"], initialStage: "draft" },
        handoff: { summary: "The main result is ready. This feedback needs its own issue." } };
      const denied = await post("approvals", id, token, { ...input, requestId: "wrong-target", targetRepository: "sandbox/denied" });
      assert.deepEqual(denied, { status: 403, body: { error: "issue_target_not_allowed" } });
      let opened = await post("approvals", id, token, { ...input, requestId: "initial-feedback" });
      assert.equal(opened.status, 200, JSON.stringify(opened.body));
      assert.equal(f.store.transaction(id)?.status, "waiting-approval");
      assert.equal(counted(f), 0);
      assert.ok(cleanupQueue(f).some(entry => entry.terminal === initial.terminal && entry.mode === "close"));
      const reads = f.reads;
      f.runtime.queueGitHubEvent({ ...ref, event: reviewing ? "pull_request" : "issues", action: "closed", deliveryId: "source-closed",
        receivedAt: time, updatedAt: time }, ref);
      await f.runtime.processOnce();
      assert.equal(f.store.transaction(id)?.status, "waiting-approval");
      assert.equal(f.store.approval(opened.body.approvalId)?.invalidated, null);
      assert.equal(f.reads, reads);
      if (reviewing && decision === "approve") {
        await f.runtime.discordReply(opened.body.approvalId, opened.body.version, actor,
          { decision: "reply", evidence: "revise-feedback", reason: "Clarify the feedback" });
        await f.runtime.processOnce();
        const revision = f.messages.at(-1)!;
        const revisionLaunch = f.launches.at(-1)!;
        assert.equal(revision.terminal, revisionLaunch.name);
        assert.equal(revisionLaunch.resume, true);
        assert.equal(revisionLaunch.tx.piSession, initial.piSession);
        assert.equal(revision.message.sessionId, initial.sessionId);
        assert.equal((revision.message.receipt as { decision: string }).decision, "reply");
        assert.equal((await post("deliveries/ack", id, revisionLaunch.token, { requestId: "ack-revision", approvalRequestId: revision.message.requestId })).status, 200);
        const revised = await post("approvals", id, revisionLaunch.token, { ...input, requestId: "revised-feedback",
          draft: { ...input.draft, body: "Updated feedback with more context" } });
        assert.equal(revised.status, 200);
        assert.notEqual(revised.body.draftHash, opened.body.draftHash);
        opened = revised;
      }
      const reply = await f.runtime.discordReply(opened.body.approvalId, opened.body.version, actor, { decision, evidence: `feedback-${decision}` });
      assert.equal(reply.decision, decision);
      if (decision === "approve") {
        assert.equal(reply.issueCreate?.targetRepository, repository.fullName);
        assert.equal(reply.issueCreate?.draftHash, opened.body.draftHash);
        assert.equal(reply.issueCreate?.initialStage, "draft");
      } else assert.equal(reply.issueCreate, undefined);
      await f.runtime.processOnce();
      const wake = f.messages.at(-1)!;
      const resumed = f.launches.at(-1)!;
      assert.notEqual(wake.terminal, initial.terminalName);
      assert.equal(wake.terminal, resumed.name);
      assert.equal(resumed.resume, true);
      assert.equal(resumed.tx.piSession, initial.piSession);
      assert.equal(resumed.ghProfile, f.launches[0].ghProfile);
      assert.equal(wake.message.type, "approval-decision");
      assert.equal(wake.message.scope, "issue-create");
      assert.equal(wake.message.role, role);
      assert.equal(wake.message.sessionId, initial.sessionId);
      assert.equal(wake.message.generation, initial.generation);
      assert.deepEqual(wake.message.receipt, reply);
      assert.equal(f.launches.length, reviewing && decision === "approve" ? 3 : 2);
      const current = f.store.transaction(id)!;
      assert.equal(current.status, "running");
      assert.equal(current.checkpoint, "main-result");
      const issueUrl = `https://github.com/${repository.fullName}/issues/70`;
      const effect = { key: `work:${id}:issue-create:${opened.body.approvalId}`, target: repository.fullName };
      if (action === "CONSULT") {
        const progress = { version: current.version, status: "running", phase: "Issue creation", summary: "Recording write intent",
          approvalRequestId: wake.message.requestId };
        const wrongEffect = await post("phase", id, resumed.token, { ...progress, requestId: "wrong-effect",
          effect: { ...effect, key: `work:${id}:edit-source` } });
        assert.deepEqual(wrongEffect, { status: 403, body: { error: "consult_read_only" } });
        const createEffect = await post("phase", id, resumed.token, { ...progress, requestId: "create-effect", effect });
        if (decision === "approve") assert.equal(createEffect.status, 200, JSON.stringify(createEffect.body));
        else assert.deepEqual(createEffect, { status: 403, body: { error: "consult_read_only" } });
      }
      const handoff = { summary: "Main result delivered", evidence: [{ label: decision === "approve" ? "Created Issue" : "Related Issue", url: issueUrl }] };
      const complete = await post("phase", id, resumed.token, { requestId: "complete", version: f.store.transaction(id)!.version,
        status: "completed", phase: "Delivery complete", summary: handoff.summary, handoff, approvalRequestId: wake.message.requestId,
        ...(action === "CONSULT" && decision === "approve" && { effect: { ...effect, receipt: issueUrl } }) });
      assert.equal(complete.status, 200, JSON.stringify(complete.body));
      assert.deepEqual(f.store.phaseHandoff(id)?.handoff, handoff);
      assert.equal(f.store.transaction(id)?.status, "completed");
      assert.deepEqual(f.store.issueOrigins({ originTxId: id }).map(link => link.approvalId), decision === "approve" ? [opened.body.approvalId] : []);
    });
  }
});

test("legacy Discord mappings and pending worker approvals survive repeat migrations", context => {
  const f = fixture(context);
  f.store.mapMessage("old-card", "80", "111", null, "v2");
  f.store.events.db.exec(`ALTER TABLE discord_message_mappings DROP COLUMN target_repository;
    ALTER TABLE discord_message_mappings DROP COLUMN issue_number;
    DROP INDEX approvals_worker_pending_v2;
    CREATE UNIQUE INDEX approvals_worker_pending ON approvals(transactionId)
      WHERE scope <> 'tx-recovery' AND receipt IS NULL AND invalidated IS NULL;`);
  const tx = f.store.admit(f.intent(), f.folder);
  const approval = f.store.openApproval(tx, "legacy", "work", "Existing request", f.workflow.approval.approverGroup, tx.observed);
  for (let pass = 0; pass < 2; pass++) {
    f.reopen();
    assert.deepEqual({ ...f.store.mapping("old-card") }, { key: "old-card", channel_id: "80", message_id: "111", thread_id: null, format_version: "v2" });
    assert.deepEqual(select(f, "SELECT target_repository, issue_number FROM discord_message_mappings WHERE key = 'old-card'"),
      [{ target_repository: null, issue_number: null }]);
    assert.equal(f.store.mappedIssue("old-card", "80", "111"), undefined);
    assert.equal(f.store.pendingApproval(tx.transactionId)?.approvalId, approval.approvalId);
    assert.equal(select(f, `SELECT count(*) AS count FROM sqlite_schema WHERE name = 'approvals_worker_pending_v2'`)[0].count, 1);
    assert.equal(select(f, `SELECT count(*) AS count FROM sqlite_schema WHERE name = 'approvals_worker_pending'`)[0].count, 0);
  }
});

test("approved ISSUE_CREATE completion binds the new Issue to its card and constrains Reply EXEC", async context => {
  const discord = fakeDiscord();
  const f = fixture(context, false, undefined, (store, config) => {
    config.global.discordPresentation.mode = "channel";
    config.instance.discord.channelIds[config.workflows.get(repository.fullName)!.discordChannel] = "82";
    return createDurablePresentation(store, config, discord.port);
  });
  const sibling = "sandbox/created-here";
  f.workflow.allowedIssueTargetRepos = [sibling];
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const { transactionId: id } = await service.dispatch(dialogueTurn(), { repository: repository.fullName, targetRepository: sibling,
    action: "ISSUE_CREATE", summary: "Draft an Issue" });
  await f.runtime.processOnce();
  const token = f.launches.at(-1)!.token;
  const post = await http(context, f);
  const { status, body: approval } = await post("approvals", id, token, { requestId: "draft", scope: "issue-create",
    targetRepository: sibling.toUpperCase(), draft: { title: "Draft", body: "Approved content" }, handoff: { summary: "Draft for approval" } });
  assert.equal(status, 200);
  await f.runtime.discordReply(approval.approvalId, approval.version, actor, { decision: "approve", evidence: "discord-interaction:7002" });
  await f.runtime.processOnce();
  const deliveredApproval = f.messages.find(({ message }) => message.type === "approval-decision")!.message;
  const issueUrl = `https://github.com/${sibling.toUpperCase()}/issues/73`;
  const progress = await post("phase", id, f.launches.at(-1)!.token, { requestId: "progress", version: f.store.transaction(id)!.version, status: "running",
    phase: "publish", summary: "Publishing", approvalRequestId: deliveredApproval.requestId, handoff: { summary: "Publishing",
      evidence: [{ label: "Candidate", url: issueUrl }] } });
  assert.equal(progress.status, 200);
  await f.runtime.processOnce();
  const oldCard = discord.sends.at(-1)!;
  assert.equal(resolveReplyTargetContext(f.store, oldCard.channel, oldCard.id, [repository.fullName, sibling])?.createdIssue, undefined);
  const finish = await post("phase", id, f.launches.at(-1)!.token, { requestId: "complete", version: f.store.transaction(id)!.version, status: "completed",
    phase: "publish", summary: "Created the Issue", handoff: { summary: "Created the Issue", evidence: [
      { label: "Unrelated reference", url: `https://github.com/${repository.fullName}/issues/73` },
      { label: "Lookalike", url: `https://github.com.evil.test/${sibling}/issues/72` },
      { label: "Created", url: issueUrl },
    ] } });
  assert.equal(finish.status, 200);
  discord.loseNext();
  await f.runtime.processOnce();
  const card = discord.sends.at(-1)!;
  assert.notEqual(card.id, oldCard.id);
  assert.equal(resolveReplyTargetContext(f.store, card.channel, card.id, [sibling]), undefined);
  f.reopen();
  await f.runtime.processOnce();
  assert.equal(discord.sends.at(-1)?.id, card.id);
  const completedHandoff = f.store.phaseHandoff(id)!;
  const completedTx = f.store.transaction(id)!;
  for (const urls of [[`https://github.com/${repository.fullName}/issues/73`],
    [`https://github.com/${sibling}/issues/0`], [`https://github.com/${sibling}/issues/9007199254740992`],
    [`https://github.com/${sibling}/issues/73`, `https://github.com/${sibling}/issues/74`]]) {
    const handoff = { summary: "Potentially ambiguous result", evidence: urls.map(url => ({ label: "Issue", url })) };
    assert.equal(f.store.completedIssue(completedTx, { ...completedHandoff, handoff }), undefined);
  }
  assert.deepEqual(f.store.mappedIssue(completedHandoff.handoffKey, card.channel, card.id), { repository: sibling, issueNumber: 73 });
  assert.equal(resolveReplyTargetContext(f.store, card.channel, card.id, [repository.fullName]), undefined);
  assert.equal(resolveReplyTargetContext(f.store, "other-channel", card.id, [sibling]), undefined);
  const reply = resolveReplyTargetContext(f.store, card.channel, card.id, [sibling]);
  assert.equal(reply?.repository, sibling);
  assert.deepEqual(reply?.object, { kind: "issue", number: 73, title: null });
  assert.deepEqual(reply?.createdIssue, { repository: sibling, issueNumber: 73 });
  assert.equal(reply?.transaction, undefined);
  const dispatcher = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const turn = { ...dialogueTurn([repository.fullName, sibling]), referenceMessageId: card.id, messageId: "804" };
  const args = { action: "EXEC", summary: "Add a repro detail" };
  await assert.rejects(dispatcher.dispatch(turn, { ...args, repository: sibling }), /repository_out_of_scope/);
  await assert.rejects(dispatcher.dispatch(turn, { ...args, repository: repository.fullName }), /reply_issue_target_mismatch/);
  f.config.workflows.set(sibling, { ...f.workflow, repository: sibling });
  await assert.rejects(dispatcher.dispatch(turn, { ...args, repository: sibling, issueNumber: 74 }), /reply_issue_target_mismatch/);
  const result = await dispatcher.dispatch(turn, { ...args, repository: sibling });
  const envelope = f.store.transaction(result.transactionId)?.envelope;
  assert.equal(envelope?.repository, sibling);
  assert.equal(envelope?.object.kind === "discord_request" && envelope.object.issueNumber, 73);
});

test("EXEC issue supplements use the active primary session, preserve approvals, and survive a lost ACK", async context => {
  const f = fixture(context);
  f.issue = { ...issueState, stage: "ready", labels: ["type:tooling"] };
  const { id, token } = await f.launch();
  assert.equal(f.store.transaction(id)?.envelope.action, "EXEC");
  const makeDispatcher = () => dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  let dispatcher = makeDispatcher();
  const args = { repository: repository.fullName, action: "EXEC", issueNumber: issue.object.number, summary: "Record the extra evidence" };
  const trustedTurn = dialogueTurn();
  const untrustedTurn = { ...dialogueTurn([repository.fullName], "63"), messageId: "804" };
  const [direct, replay] = await Promise.all([dispatcher.dispatch(trustedTurn, args), dispatcher.dispatch(trustedTurn, args)]);
  assert.deepEqual(direct, { transactionId: id, action: "EXEC", disposition: "merged" });
  assert.deepEqual(replay, direct);
  const post = await http(context, f);
  const active = f.store.transaction(id)!;
  const premature = await post("phase", id, token, { requestId: "finish", phase: "done", status: "completed", version: active.version, summary: "Done" });
  assert.deepEqual(premature, { status: 409, body: { error: "discord_supplement_pending" } });
  const workerGate = await post("approvals", id, token, { requestId: "work-approval", scope: "work", question: "May I proceed?" });
  assert.equal(workerGate.status, 200);
  const held = await dispatcher.dispatch(untrustedTurn, args);
  assert.deepEqual(held, { transactionId: id, action: "EXEC", disposition: "pending-approval", approvalId: held.approvalId });
  assert.ok(held.approvalId);
  assert.equal(f.store.pendingApproval(id)?.approvalId, workerGate.body.approvalId);
  assert.equal(f.store.events.pendingDeliveries().length, 1);
  assert.deepEqual(await dispatcher.dispatch(untrustedTurn, args), held);
  await assert.rejects(f.runtime.discordReply(held.approvalId, 1, { ...actor, id: "63" }, { decision: "approve", evidence: "untrusted" }), /invalid_approver/);
  await f.runtime.discordReply(held.approvalId, 1, actor, { decision: "approve", evidence: "discord-interaction:7003" });
  assert.equal(f.store.transaction(id)?.status, "waiting-approval");
  assert.equal(f.store.pendingApproval(id)?.approvalId, workerGate.body.approvalId);
  assert.equal(select(f, "SELECT count(*) AS count FROM transactions")[0].count, 1);
  assert.equal(select(f, "SELECT count(*) AS count FROM event_deliveries")[0].count, 2);
  await f.bus.processOnce();
  assert.equal(f.messages.length, 0, "parked runners cannot receive the supplements");
  await f.runtime.discordReply(workerGate.body.approvalId, workerGate.body.version, actor, { decision: "approve", evidence: "worker-gate" });
  await f.runtime.processOnce();
  const resumedToken = f.launches.at(-1)!.token;
  const decision = f.messages.find(({ message }) => message.type === "approval-decision")!;
  assert.equal((await post("deliveries/ack", id, resumedToken, { requestId: "ack-gate", approvalRequestId: decision.message.requestId })).status, 200);
  const reads = f.reads;
  f.failSend = true;
  await f.bus.processOnce();
  const first = f.messages.at(-1)!;
  assert.equal(first.terminal, f.store.transaction(id)?.terminalName);
  assert.equal(first.message.type, "event-delivery");
  assert.equal(first.message.transactionId, id);
  assert.equal(first.message.role, active.role);
  assert.equal(first.message.sessionId, active.sessionId);
  assert.equal(first.message.generation, active.generation);
  f.reopen();
  f.advance(60_000);
  dispatcher = makeDispatcher();
  await f.runtime.processOnce();
  await f.bus.processOnce();
  assert.deepEqual(f.messages.at(-1), first);
  const { deliveryId, eventKey, deliveryRequestId } = first.message;
  const recoveredPost = await http(context, f);
  const ack = await recoveredPost("deliveries/ack", id, resumedToken, { requestId: "acked", deliveryId, eventKey, deliveryRequestId });
  assert.equal(ack.status, 200);
  await f.bus.processOnce();
  const second = f.messages.at(-1)!.message;
  assert.notEqual(second.deliveryRequestId, deliveryRequestId);
  const supplement = second.supplement as { authorization: object; object: { issueNumber: number; summary: string } };
  assert.deepEqual(supplement.authorization, { source: "approval", evidenceRef: held.approvalId });
  assert.equal(supplement.object.issueNumber, issue.object.number);
  assert.equal(supplement.object.summary, args.summary);
  assert.equal(f.reads, reads);
  assert.deepEqual(await dispatcher.dispatch(trustedTurn, args), direct);
  assert.equal(f.launches.length, 2);
});

test("EXEC with an explicit Issue dispatches once with a frozen Issue target and existing orange gates", async context => {
  const discord = fakeDiscord();
  const f = fixture(context, false, undefined, (store, config) => createDurablePresentation(store, config, discord.port));
  const dispatcher = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const args = { repository: repository.fullName, action: "EXEC", summary: "Add requested context" };
  for (const invalid of [0, -5, 2.5, "7", Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(dispatcher.dispatch(dialogueTurn(), { ...args, issueNumber: invalid }), /invalid_exec_target/);
  }
  await assert.rejects(dispatcher.dispatch(dialogueTurn(), { ...args, action: "REVIEW", issueNumber: 7 }), /invalid_exec_target/);
  await assert.rejects(dispatcher.dispatch(dialogueTurn(), { ...args, repository: "other/repo", issueNumber: 7 }), /repository_out_of_scope/);
  const requests = [{ ...args, issueNumber: 702 }, { ...args, issueNumber: 703 }];
  const [direct, held] = await Promise.all([dispatcher.dispatch(dialogueTurn(), requests[0]),
    dispatcher.dispatch(dialogueTurn([repository.fullName], "63"), requests[1])]);
  assert.equal(direct.disposition, "dispatched");
  assert.equal(direct.approvalId, undefined);
  assert.equal(held.disposition, "dispatched");
  assert.ok(held.approvalId);
  assert.equal(f.store.transaction(direct.transactionId)?.status, "queued");
  assert.equal(f.store.transaction(held.transactionId)?.status, "waiting-approval");
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].tx.transactionId, direct.transactionId);
  const card = discord.sends.find(({ components }) => components?.[0].components.some(button => button.custom_id.includes(held.approvalId!)));
  assert.match(card?.content ?? "", /Issue #703/);
  await f.runtime.discordReply(held.approvalId, 1, actor, { decision: "approve", evidence: "discord-interaction:7004" });
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
  for (const [index, launch] of f.launches.entries()) {
    assert.equal(launch.tx.envelope.object.kind, "discord_request");
    if (launch.tx.envelope.object.kind !== "discord_request") throw new Error("unexpected_fixture_object");
    assert.equal(launch.tx.envelope.object.issueNumber, requests[index].issueNumber);
    assert.equal(launch.tx.envelope.object.summary, args.summary);
  }
  f.issue = { ...issueState, stage: "ready", labels: ["type:tooling"], scopeFingerprint: "frozen-scope" };
  const webhook = f.intent({ repository, object: { kind: "issue", number: requests[0].issueNumber } });
  assert.equal(webhook.envelope?.action, "EXEC");
  await assert.rejects(f.runtime.dispatch(webhook, f.workflow), /issue_exec_active/);
  assert.equal(f.store.transaction(webhook.envelope!.transactionId), undefined);
  const additional = await dispatcher.dispatch({ ...dialogueTurn(), messageId: "805" }, { ...requests[0], summary: "One more detail" });
  assert.deepEqual(additional, { transactionId: direct.transactionId, action: "EXEC", disposition: "merged" });
  assert.equal(select(f, "SELECT count(*) AS count FROM transactions")[0].count, 2);
  assert.equal(f.reads, 0);
});

test("EXEC issue supplements retry after an initial dispatch is rejected, including across restart", async context => {
  const f = fixture(context);
  const dispatcher = () => dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const args = { repository: repository.fullName, action: "EXEC", issueNumber: 703, summary: "Initial proposal" };
  const held = await dispatcher().dispatch(dialogueTurn([repository.fullName], "63"), args);
  assert.ok(held.approvalId);
  assert.equal(f.store.transaction(held.transactionId)?.status, "waiting-approval");
  const turn = { ...dialogueTurn(), messageId: "804" };
  const supplement = { ...args, summary: "Independently authorized supplement" };
  await assert.rejects(dispatcher().dispatch(turn, supplement), { status: 409, message: "issue_dispatch_pending_approval" });
  assert.deepEqual(select(f, "SELECT transactionId FROM transactions"), [{ transactionId: held.transactionId }]);
  assert.deepEqual(select(f, "SELECT stale, receipt FROM event_deliveries"), []);
  await f.runtime.discordReply(held.approvalId, 1, actor, { decision: "reject", evidence: "reject-initial-dispatch" });
  assert.equal(f.store.transaction(held.transactionId)?.status, "completed");
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 0);

  const reopened = await dispatcher().dispatch(turn, supplement);
  assert.equal(reopened.disposition, "dispatched");
  assert.notEqual(reopened.transactionId, held.transactionId);
  assert.equal(f.store.transaction(reopened.transactionId)?.status, "queued");
  f.reopen();
  assert.deepEqual(await dispatcher().dispatch(turn, supplement), reopened);
  await f.runtime.processOnce();
  assert.deepEqual(await dispatcher().dispatch(turn, supplement), reopened);
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].tx.transactionId, reopened.transactionId);
  assert.equal(f.launches[0].tx.envelope.object.kind, "discord_request");
  if (f.launches[0].tx.envelope.object.kind === "discord_request") {
    assert.equal(f.launches[0].tx.envelope.object.issueNumber, 703);
    assert.equal(f.launches[0].tx.envelope.object.summary, supplement.summary);
  }
  assert.deepEqual(select(f, "SELECT stale, receipt FROM event_deliveries"), []);
});

test("the supplement approval modal opens while the target transaction runs", async context => {
  const f = fixture(context);
  const dispatcher = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const args = { repository: repository.fullName, action: "EXEC", issueNumber: 703, summary: "Initial task" };
  const initial = await dispatcher.dispatch(dialogueTurn(), args);
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(initial.transactionId)?.status, "running");
  const held = await dispatcher.dispatch({ ...dialogueTurn([repository.fullName], "63"), messageId: "804" },
    { ...args, summary: "Proposed supplement" });
  assert.equal(held.transactionId, initial.transactionId);
  assert.ok(held.approvalId);
  const opened: string[] = [];
  await handleApprovalModalButton(f.store, f.config, {
    customId: `approval-modal:${held.approvalId}`, guildId: guild, user: actor,
    reply: async ({ content }: { content: string }) => assert.fail(content),
    showModal: async ({ custom_id }: { custom_id: string }) => { opened.push(custom_id); },
  } as unknown as Parameters<typeof handleApprovalModalButton>[2]);
  assert.deepEqual(opened, [`approval-modal-submit:${held.approvalId}:1`]);
  assert.equal(f.store.approval(held.approvalId)?.receipt, null);
});

test("Discord decision redelivery after Phase progress preserves worker approval receipts", async (context) => {
  for (const scope of ["issue-create", "work", "pr-review"]) await context.test(scope, async (child) => {
    const f = fixture(child);
    let id: string;
    if (scope === "pr-review") {
      ({ id } = await f.launch(pr));
    } else {
      const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
      ({ transactionId: id } = await service.dispatch(dialogueTurn(), { repository: repository.fullName,
        action: scope === "issue-create" ? "ISSUE_CREATE" : "EXEC", summary: "Prepare the work" }));
      await f.runtime.processOnce();
    }
    const token = f.launches.at(-1)!.token;
    const post = await http(child, f);
    const input = scope === "issue-create" ? { targetRepository: repository.fullName,
      draft: { title: "Approved title", body: "Approved body" }, handoff: { summary: "Approve the Issue draft" } } : { question: "Proceed?" };
    const approval = await post("approvals", id, token, { requestId: "approval", scope, ...input });
    assert.equal(approval.status, 200);
    const { approvalId, version } = approval.body;
    const decision = { decision: "approve", evidence: "discord-interaction:7010" } as const;
    const original = await f.runtime.discordReply(approvalId, version, actor, decision);
    if (scope === "issue-create") assert.equal(original.issueCreate?.draftHash, approval.body.draftHash);
    await f.runtime.processOnce();
    const delivery = f.messages.find(({ message }) => message.type === "approval-decision")!.message;
    assert.deepEqual(delivery.receipt, original);
    const tx = f.store.transaction(id)!;
    const progress = await post("phase", id, f.launches.at(-1)!.token, { requestId: "progress", status: "running", version: tx.version,
      phase: "Work in progress", summary: "Decision received", approvalRequestId: delivery.requestId });
    assert.equal(progress.status, 200);
    const deliveryKey = stableKey("approval-delivery", approvalId);
    const acknowledged = f.store.effect(deliveryKey)?.receipt;
    assert.ok(acknowledged);
    const stored = f.store.approval(approvalId);
    const reads = f.reads;
    await assert.rejects(f.runtime.discordReply(approvalId, version, { ...actor, id: "63" }, decision),
      { status: 403, message: "invalid_approver" });
    await assert.rejects(f.runtime.discordReply(approvalId, version, actor, { decision: "reject", evidence: "discord-interaction:7011" }),
      { status: 409, message: "approval_decision_conflict" });
    assert.deepEqual(await f.runtime.discordReply(approvalId, version, actor, decision), original);
    assert.equal(f.reads, reads);
    assert.deepEqual(f.store.approval(approvalId), stored);
    assert.equal(stored?.invalidated, null);
    assert.equal(f.store.effect(deliveryKey)?.receipt, acknowledged);
    assert.equal(f.store.effect(stableKey("approval-revocation", approvalId)), undefined);
    assert.equal(f.store.transaction(id)?.version, tx.version + 1);
  });
});

test("concurrent control approval replies keep the first persisted decision and apply its effect once", async (context) => {
  for (const scope of ["tx-recovery", "discord-exec"]) {
    for (const secondDecision of ["approve", "reject"] as const) await context.test(`${scope}: approve vs ${secondDecision}`, async (child) => {
      const f = fixture(child);
      let id: string;
      let approvalId: string;
      let workKey: string | undefined;
      if (scope === "tx-recovery") {
        ({ id } = await f.launch());
        workKey = `work:${id}:pending`;
        f.store.beginEffect(workKey, id, "work", "fixture-object");
        f.probe = "unavailable";
        await f.runtime.processOnce();
        ({ approvalId } = f.runtime.proposeRecovery(id, [repository.fullName], "Verified pending work"));
      } else {
        const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
        const proposal = await service.dispatch(dialogueTurn(undefined, "63"), { repository: repository.fullName, action: "EXEC", summary: "Implement the change" });
        ({ transactionId: id } = proposal);
        approvalId = proposal.approvalId!;
      }
      const before = f.store.transaction(id)!;
      const approve = { decision: "approve", evidence: "discord-interaction:7020" } as const;
      const reject = { decision: "reject", evidence: "discord-interaction:7021" } as const;
      const decisions = await Promise.allSettled([
        f.runtime.discordReply(approvalId, 1, actor, approve),
        f.runtime.discordReply(approvalId, 1, actor, secondDecision === "approve" ? approve : reject),
      ]);
      // Recovery approval awaits reconciliation. A concurrent rejection can commit before it returns.
      const rejectedRecovery = scope === "tx-recovery" && secondDecision === "reject";
      const winner = rejectedRecovery ? 1 : 0;
      const receipt = f.store.approval(approvalId)!.receipt;
      assert.deepEqual(receipt, { ...(rejectedRecovery ? reject : approve), channel: "discord", actor: actor.id });
      assert.deepEqual(decisions[winner], { status: "fulfilled", value: receipt });
      if (secondDecision === "approve") assert.deepEqual(decisions[1], decisions[0]);
      else {
        const losing = decisions[1 - winner];
        assert.equal(losing.status, "rejected");
        assert.equal(losing.reason.status, 409);
        assert.equal(losing.reason.message, "approval_decision_conflict");
      }
      assert.equal(f.store.approval(approvalId)?.version, 2);
      assert.equal(f.store.approval(approvalId)?.invalidated, null);
      assert.equal(f.store.transaction(id)?.version, before.version + (rejectedRecovery ? 0 : 1));
      if (workKey) {
        assert.equal(f.store.transaction(id)?.status, rejectedRecovery ? "waiting-human" : "queued");
        assert.equal(f.store.effect(workKey)?.receipt, rejectedRecovery ? null : approvalId);
        assert.equal(select(f, "SELECT * FROM transaction_recovery_audit WHERE transactionId = ?", id).length, rejectedRecovery ? 0 : 1);
      } else {
        assert.equal(f.store.transaction(id)?.status, "queued");
        await f.runtime.processOnce();
        await f.runtime.processOnce();
        assert.equal(f.launches.filter(launch => launch.tx.transactionId === id).length, 1);
      }
    });
  }
});

test("a Discord REVIEW can register native publication only for its frozen PR and live head", async (context) => {
  const f = fixture(context);
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const { transactionId: id } = await service.dispatch(dialogueTurn(), { repository: repository.fullName,
    action: "REVIEW", summary: "Review the PR", pullRequestNumber: pr.object.number });
  await f.runtime.processOnce();
  const token = f.launches.at(-1)!.token;
  const post = await http(context, f);
  const claim = (requestId: string, number: number, headSha: string) => post("phase", id, token,
    { requestId, review: { operation: "claim", number, headSha } });
  assert.equal((await claim("wrong-pr", pr.object.number + 1, head)).status, 403);
  assert.equal((await claim("wrong-head", pr.object.number, "b".repeat(40))).status, 409);
  const response = await claim("current-head", pr.object.number, head);
  assert.equal(response.status, 200);
  assert.equal(response.body.reviewKey, stableKey("review", repository.id, pr.object.number, head));
});

test("recovery proposals reject stale versions, forged receipts, and out-of-scope transactions", async (context) => {
  const f = fixture(context);
  const { id } = await f.launch();
  const key = `work:${id}:pending`;
  f.store.beginEffect(key, id, "work", "fixture-object");
  f.probe = "unavailable";
  await f.runtime.processOnce();
  const tx = f.store.transaction(id)!;
  const service = dialogueDispatch(f.runtime, async () => undefined, () => []);
  assert.throws(() => service.recover(dialogueTurn([]), { transactionId: id, summary: "Check runner" }), /transaction_not_found/);
  const request = { transactionId: id, summary: "Check runner" };
  const proposed = service.recover(dialogueTurn(), request);
  assert.deepEqual(f.store.approval(proposed.approvalId)?.binding?.recovery?.effectKeys, [key]);
  await f.runtime.processOnce();
  assert.ok(f.approvals.includes(proposed.approvalId));
  await assert.rejects(f.runtime.retryBlocked(id, tx, "Verified", { reconciled: new Map([[key, proposed.approvalId]]) }), /recovery_receipt_required/);
  f.store.phase(tx, "still blocked", "waiting-human", tx.summary, tx.checkpoint, tx.waitingReason);
  await assert.rejects(f.runtime.discordReply(proposed.approvalId, 1, actor, { decision: "approve", evidence: "stale" }), /approval_changed/);
  const current = service.recover(dialogueTurn(), request);
  assert.notEqual(current.approvalId, proposed.approvalId);
  await f.runtime.discordReply(current.approvalId, 1, actor, { decision: "approve", evidence: "current" });
  assert.equal(f.store.effect(key)?.receipt, current.approvalId);
  assert.equal(f.store.transaction(id)?.status, "queued");
});

test("parked approvals retain leases without taking slots and re-acquire before delivery", async (context) => {
  const f = fixture(context);
  const post = await http(context, f);
  const parked: { id: string; approvalId: string }[] = [];
  for (const serial of ["one", "two"]) {
    const intent = f.intent(issue, serial);
    await f.runtime.dispatch(intent, f.workflow);
    await f.runtime.processOnce();
    const id = intent.envelope!.transactionId;
    const launch = f.launches.find(({ tx }) => tx.transactionId === id)!;
    const { body, status } = await post("approvals", id, launch.token, { requestId: "approval", scope: "work", question: "Proceed?" });
    assert.equal(status, 200);
    parked.push({ id, approvalId: body.approvalId });
    const heartbeat = await post("heartbeat", id, launch.token, { requestId: "parked-heartbeat" });
    assert.equal(heartbeat.body.directive, "shutdown");
    assert.equal(f.store.lease(f.store.transaction(id)!)?.counts_slot, 0);
  }
  for (const serial of ["three", "four"]) await f.runtime.dispatch(f.intent(issue, serial), f.workflow);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 4);
  const { id, approvalId } = parked[0];
  await f.runtime.discordReply(approvalId, 1, actor, { decision: "approve", evidence: "discord-approve" });
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "queued");
  assert.equal(f.store.transaction(id)?.queueBlockReason, "slots_full");
  assert.equal(f.messages.length, 0);
  const { tx, token } = f.launches.find(({ tx }) => !parked.some(({ id }) => id === tx.transactionId))!;
  const current = f.store.transaction(tx.transactionId)!;
  assert.equal((await post("phase", tx.transactionId, token, { requestId: "finish", status: "completed", version: current.version,
    phase: "done", summary: "done" })).status, 200);
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "running");
  assert.equal(f.messages[0].message.type, "approval-decision");
});

test("phase callbacks commit the Active Ledger and continuous ledger before a runtime tick", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const current = f.store.transaction(id)!;
  assert.equal((await post("phase", id, token, { requestId: "local-update", phase: "实施", summary: "New summary", status: "running", version: current.version })).status, 200);
  assert.equal(f.store.ledger().entries[0].summary, "New summary");
  const [entry] = select(f, "SELECT payload FROM bucket_entry_outbox WHERE json_extract(payload, '$.category') = 'phase' AND ready = 1");
  assert.match(JSON.parse(String(entry.payload)).text, /New summary/);
  assert.deepEqual(select(f, "SELECT hour FROM hourly_buckets"), []);
});

test("hc finished exits use the same persistent backoff and circuit breaker across restarts", async (context) => {
  for (const exitCode of [0, 1, 66]) await context.test(`exit ${exitCode}`, async (child) => {
    let hc: DurableRunner;
    let afterProbe: (() => void) | undefined;
    const f = fixture(child, false, (folder, fallback) => {
      // The fixture's process startup budget is independent of the fake clock used for backoff.
      hc = openHcRunner(folder, 10_000);
      return { ...fallback, async inspect(tx, signal) {
        const result = await hc.inspect(tx, signal);
        afterProbe?.();
        return result;
      }, sessionExists: hc.sessionExists };
    });
    const tools = join(f.folder, "bin");
    mkdirSync(tools);
    const list = join(tools, "hc");
    const setTerminals = (terminals: object[]) => {
      writeFileSync(list, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ terminals })}'\n`, { mode: 0o700 });
    };
    const path = process.env.PATH;
    process.env.PATH = `${tools}:${path}`;
    child.after(() => { process.env.PATH = path; });
    setTerminals([]);
    f.lease = 2_000;
    f.reopen();
    f.startResult = { terminal: "t1" };
    const { id, token } = await f.launch();
    const initial = f.store.transaction(id)!;
    const directory = join(f.folder, "worker-sessions", stableKey("worker-session", id));
    mkdirSync(directory, { mode: 0o700 });
    const finished = { address: initial.terminal, agent: "node", cwd: initial.workspace, reason: "exited", state: "finished", exit_code: exitCode };
    if (exitCode === 0) {
      setTerminals([{ ...finished, name: "conflicting-live-name", state: "live", status: "done" }]);
      assert.equal(await hc!.inspect(initial), "unknown", "live record has the wrong name");
      for (const [description, mismatch] of [
        ["finished record lacks a cwd", { cwd: undefined }],
        ["finished record has the wrong cwd", { cwd: join(initial.workspace, "other") }],
        ["finished record has the wrong name", { name: "other-runner" }],
      ] as const) {
        setTerminals([{ ...finished, ...mismatch }]);
        assert.equal(await hc!.inspect(initial), "unknown", description);
      }
      setTerminals([{ ...finished, address: "tother", name: initial.terminalName, state: "live" }, finished]);
      assert.equal(await hc!.inspect(initial), "unknown", "runner name also identifies a live terminal at a different address");
    }

    for (const [index, backoff] of [5_000, 10_000, 0].entries()) {
      const current = f.store.transaction(id)!;
      writeFileSync(join(directory, `${current.piSession}.jsonl`), JSON.stringify({ type: "session", version: 3,
        id: current.piSession, cwd: current.workspace, timestamp: time }) + "\n");
      // hc 0.1.22 can omit the name from finished records.
      setTerminals([{ ...finished, address: current.terminal, ...(index && { name: current.terminalName }) }]);
      assert.deepEqual(await hc!.inspect(current), exitCode === 66 ? "session-unrecoverable" : { exitCode });
      if (index === 0) {
        f.advance(f.store.lease(current)!.lease_until - f.now - 1);
        afterProbe = () => f.advance(2);
      }
      await f.runtime.processOnce();
      afterProbe = undefined;
      if (!backoff) break;
      assert.equal(f.store.transaction(id)?.nextProbe, f.now + backoff);
      await f.runtime.processOnce();
      assert.equal(f.launches.length, index + 1);
      f.reopen();
      // hc may no longer retain the finished record when the persisted backoff expires.
      setTerminals([]);
      f.advance(backoff - 1);
      await f.runtime.processOnce();
      assert.equal(f.launches.length, index + 1);
      f.startResult = { terminal: `t${index + 2}` };
      f.advance(1);
      await f.runtime.processOnce();
      assert.equal(f.launches.length, index + 2);
      const next = f.store.transaction(id)!;
      if (exitCode === 66) {
        assert.equal(next.generation, current.generation + 1);
        assert.notEqual(next.piSession, current.piSession);
        if (index === 0) {
          const post = await http(child, f);
          assert.equal((await post("heartbeat", id, token, { requestId: "stale", generation: initial.generation, sessionId: initial.sessionId })).status, 401);
        }
      } else {
        assert.equal(next.generation, current.generation);
        assert.equal(next.piSession, current.piSession);
      }
      assert.equal(f.launches[index + 1].resume, exitCode !== 66);
    }
    const blocked = f.store.transaction(id)!;
    assert.equal(blocked.status, "waiting-human");
    assert.match(blocked.waitingReason!, new RegExp(`runner_circuit_open: 3 consecutive exits without progress \\(exit_code: ${exitCode}, terminal: t3\\)`));
    assert.deepEqual(f.blockers, [blocked.waitingReason]);
    assert.deepEqual(select(f, "SELECT receipt FROM transaction_effects WHERE kind = 'runner-crash' ORDER BY rowid")
      .map(({ receipt }) => JSON.parse(String(receipt))).map((row) => [row.exitCode, row.consecutiveCrashes]), [[exitCode, 1], [exitCode, 2], [exitCode, 3]]);
    f.reopen();
    f.advance(60_000);
    await f.runtime.processOnce();
    assert.equal(f.launches.length, 3);
    assert.deepEqual(f.store.transaction(id), blocked);
  });
});

test("operator reconciliation preserves exit 66 after hc drops the finished record", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const initial = f.store.transaction(id)!;
  const post = await http(context, f);
  const checkpoint = "verified pre-write checkpoint";
  const effectKey = `work:${id}:write-1`;
  assert.equal((await post("phase", id, token, { requestId: "prepare-work", version: initial.version, status: "running",
    phase: "write", summary: "About to write", checkpoint, effect: { key: effectKey, target: "object" } })).status, 200);
  assert.equal(f.store.effect(effectKey)?.receipt, null);
  const prepared = f.store.transaction(id)!;
  f.probe = { exitCode: 66 };
  await f.runtime.processOnce();
  const blocked = f.store.transaction(id)!;
  assert.equal(blocked.status, "waiting-human");
  assert.equal(blocked.waitingReason, `side_effect_unknown:${effectKey}`);
  assert.equal(blocked.nextProbe, prepared.nextProbe);
  assert.equal(blocked.generation, initial.generation);
  const exits = () => select(f, "SELECT receipt FROM transaction_effects WHERE transactionId = ? AND kind = 'runner-crash'", id)
    .map(({ receipt }) => JSON.parse(String(receipt)));
  const expectedExit = { exitCode: 66, generation: initial.generation, version: prepared.version,
    terminal: initial.terminal, consecutiveCrashes: 0 };
  assert.deepEqual(exits(), [expectedExit]);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 1);
  assert.deepEqual(exits(), [expectedExit]);

  f.probe = "exited";
  f.session = true;
  f.reopen();
  f.advance(60_001);
  const approvalId = await approveRecovery(f, id);
  assert.equal(f.store.effect(effectKey)?.receipt, approvalId);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].resume, false);
  assert.equal(f.launches[1].tx.checkpoint, checkpoint);
  const next = f.store.transaction(id)!;
  assert.equal(next.generation, initial.generation + 1);
  assert.notEqual(next.piSession, initial.piSession);
  const replay = await http(context, f);
  assert.equal((await replay("heartbeat", id, token, { requestId: "old-generation", generation: initial.generation,
    sessionId: initial.sessionId })).status, 401);
  assert.deepEqual(exits(), [expectedExit]);
});

test("an exit crossing lease expiry is committed only for the same transaction and owner", async (context) => {
  for (const change of ["none", "owner", "phase", "capacity"] as const) {
    await context.test(change, async (child) => {
      let duringProbe: (() => Promise<void>) | undefined;
      const f = fixture(child, false, (_, fallback) => ({ ...fallback, inspect: async (tx, signal) => {
        if (!duringProbe) return fallback.inspect(tx, signal);
        const completeProbe = duringProbe;
        duringProbe = undefined;
        await completeProbe();
        return "session-unrecoverable";
      } }));
      const { id, token } = await f.launch();
      const post = await http(child, f);
      const checkpoint = "verified pre-write checkpoint";
      const effectKey = `work:${id}:write-1`;
      assert.equal((await post("phase", id, token, { requestId: "prepare-work", version: f.store.transaction(id)!.version,
        status: "running", phase: "write", summary: "About to write", checkpoint,
        effect: { key: effectKey, target: "object" } })).status, 200);
      assert.equal(f.store.effect(effectKey)?.receipt, null);
      const prepared = f.store.transaction(id)!;
      const lease = f.store.lease(prepared)!;
      f.advance(lease.lease_until - f.now - 1);
      f.probe = "exited";
      const exits = () => select(f, "SELECT receipt FROM transaction_effects WHERE transactionId = ? AND kind = 'runner-crash'", id)
        .map(({ receipt }) => JSON.parse(String(receipt)));
      let remaining: number | undefined;
      let competingClaim: boolean | undefined;
      let phaseStatus: number | undefined;
      const occupiedSlots: string[] = [];
      duringProbe = async () => {
        remaining = f.store.lease(prepared)!.lease_until - f.now;
        if (change === "phase") {
          phaseStatus = (await post("phase", id, token, { requestId: "new-phase", version: prepared.version,
            status: "running", phase: "verify", summary: "Boundary advanced" })).status;
        }
        f.advance(2);
        if (change === "owner") {
          const events = new EventStore(f.path, "fake-consumer");
          try {
            const other = new DurableStore(events, { now: () => f.now });
            competingClaim = other.claim(prepared, "replacement-owner");
          } finally { events.close(); }
        } else if (change === "capacity") {
          for (const number of [13, 14]) {
            const intent = f.intent({ repository, object: { kind: "issue", number } }, `capacity-${number}`);
            await f.runtime.dispatch(intent, f.workflow);
            const otherId = intent.envelope!.transactionId;
            if (f.store.claim(f.store.transaction(otherId)!, "other-transaction-owner")) occupiedSlots.push(otherId);
          }
        }
      };
      await f.runtime.processOnce();
      assert.equal(remaining, 1);
      if (change === "owner") assert.equal(competingClaim, true);
      if (change === "phase") assert.equal(phaseStatus, 200);
      const current = f.store.transaction(id)!;
      assert.equal(f.launches.length, 1);
      assert.equal(current.nextProbe, prepared.nextProbe);
      assert.equal(current.generation, 1);
      assert.equal(f.store.effect(effectKey)?.receipt, null);
      if (change === "owner" || change === "phase") {
        assert.equal(current.status, "running");
        assert.equal(current.waitingReason, null);
        assert.deepEqual(exits(), []);
        assert.equal(current.version, prepared.version + (change === "phase" ? 1 : 0));
        if (change === "owner") {
          assert.equal(f.store.lease(prepared)?.owner, "replacement-owner");
          assert.ok(f.store.lease(prepared)!.lease_until > f.now);
          assert.throws(() => f.store.recordRunnerExit(prepared, lease.owner, 66), { status: 409, message: "transaction_changed" });
        }
        return;
      }

      assert.equal(current.status, "waiting-human");
      assert.equal(current.waitingReason, `side_effect_unknown:${effectKey}`);
      // A confirmed exit releases its own execution slot even when no other slot is free.
      assert.equal(current.nextProbe, prepared.nextProbe);
      assert.equal(f.store.lease(prepared), undefined);
      assert.ok(counted(f) <= f.store.maxConcurrent);
      if (change === "capacity") {
        assert.equal(occupiedSlots.length, f.store.maxConcurrent);
        assert.equal(f.store.executionSlotAvailable(id), false);
        assert.equal(counted(f), f.store.maxConcurrent);
        // Release the peers as operators would: completed transactions leave the ledger and its slots.
        for (const otherId of occupiedSlots) {
          f.store.phase(f.store.transaction(otherId)!, "done", "completed", "done", null, null);
        }
      } else {
        assert.equal(counted(f), 0);
      }
      const expectedExit = { exitCode: 66, generation: 1, version: prepared.version,
        terminal: prepared.terminal, consecutiveCrashes: 0 };
      assert.deepEqual(exits(), [expectedExit]);

      f.session = true;
      const approvalId = await approveRecovery(f, id);
      assert.equal(f.store.effect(effectKey)?.receipt, approvalId);
      await f.runtime.processOnce();
      assert.equal(f.store.transaction(id)?.generation, 2);
      const launches = f.launches.filter(({ tx }) => tx.transactionId === id);
      assert.equal(launches.length, 2);
      assert.equal(launches[1].resume, false);
      assert.equal(launches[1].tx.checkpoint, checkpoint);
      assert.deepEqual(exits(), [expectedExit]);
    });
  }
});

test("a parked approval closes its runner even with two other active slots", async context => {
  const f = fixture(context);
  const { id, token, post, tx } = await parkedApproval(f, context);
  const peers = await occupySlots(f, 2);
  assert.equal(counted(f), 2);
  assert.equal(f.store.lease(tx)?.counts_slot, 0);
  assert.deepEqual(cleanupQueue(f).map(({ transactionId, terminal, mode }) => [transactionId, terminal, mode]), [[id, tx.terminal, "close"]]);
  f.probe = "unknown";
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "waiting-approval");
  assert.equal(f.store.recordedRunnerExit(tx), undefined, "the old parked process does not produce crash backoff");
  assert.equal((await post("heartbeat", id, token, { requestId: "parked-heartbeat" })).body.directive, "shutdown");
  const approval = f.store.pendingApproval(id)!;
  await f.runtime.discordReply(approval.approvalId, approval.version, actor, { decision: "approve", evidence: "accept" });
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.queueBlockReason, "slots_full");
  assert.equal(f.launches.length, 1);
  f.store.phase(f.store.transaction(peers[0])!, "done", "completed", "done", null, null);
  await f.runtime.processOnce();
  const current = f.store.transaction(id)!;
  assert.equal(current.status, "running");
  assert.equal(current.piSession, tx.piSession);
  assert.deepEqual(f.launches.map(({ resume }) => resume), [false, true]);
  assert.equal(counted(f), 2);
  assert.equal((await post("heartbeat", id, token, { requestId: "stale-binding" })).status, 401);
  assert.equal((await post("heartbeat", id, f.launches[1].token, { requestId: "new-binding" })).body.directive, "continue");
});

test("a crash at capacity releases its slot and fences fresh callbacks during backoff", async context => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const requestId = "before-exit-heartbeat";
  assert.equal((await post("heartbeat", id, token, { requestId })).body.directive, "continue");
  const tx = f.store.transaction(id)!;
  const lease = f.store.lease(tx)!;
  await occupySlots(f, 1);
  f.probe = { exitCode: 1 };
  await f.runtime.processOnce();
  const deferred = f.store.transaction(id)!;
  assert.equal(deferred.status, "queued");
  assert.equal(deferred.nextProbe, f.now + 5_000);
  assert.deepEqual({ ...f.store.lease(deferred) }, { ...lease, counts_slot: 0 });
  assert.equal(counted(f), 1);
  assert.equal((await post("heartbeat", id, token, { requestId: "after-exit-heartbeat" })).body.directive, "shutdown");
  assert.deepEqual(await post("heartbeat", id, token, { requestId }), notRunning);
  assert.deepEqual(await post("phase", id, token, { requestId: "late-progress", phase: "实施", summary: "Late progress",
    status: "running", version: deferred.version }), notRunning);
  assert.deepEqual({ ...f.store.lease(deferred) }, { ...lease, counts_slot: 0 });
  f.advance(5_000);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].resume, true);
  assert.equal(f.store.lease(f.store.transaction(id)!)?.counts_slot, 1);
  assert.equal(counted(f), 2);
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

test("a raced exit observation never overwrites a newer durable snapshot", async (context) => {
  for (const change of ["owner", "phase", "approval", "completion"] as const) {
    await context.test(change, async (child) => {
      let duringProbe: (() => Promise<void>) | undefined;
      const f = fixture(child, false, (_, fallback) => ({ ...fallback, inspect: async (tx, signal) => {
        if (!duringProbe) return fallback.inspect(tx, signal);
        const complete = duringProbe;
        duringProbe = undefined;
        await complete();
        return "session-unrecoverable";
      } }));
      const { id, token } = await f.launch();
      const post = await http(child, f);
      const prepared = f.store.transaction(id)!;
      const lease = f.store.lease(prepared)!;
      f.advance(lease.lease_until - f.now - 1);
      f.probe = "exited";
      duringProbe = async () => {
        f.advance(2);
        if (change === "owner") {
          const events = new EventStore(f.path, "fake-consumer");
          try { assert.equal(new DurableStore(events, { now: () => f.now }).claim(prepared, "replacement-owner"), true); }
          finally { events.close(); }
        } else if (change === "phase") {
          assert.equal((await post("phase", id, token, { requestId: "race-phase", version: prepared.version,
            status: "running", phase: "verify", summary: "Raced" })).status, 200);
        } else if (change === "approval") {
          f.bus.store.db.prepare(`INSERT INTO approvals VALUES ('raced-approval', ?, 1, 1, 'work', 'Proceed?',
            'maintainers', 'fingerprint', ?, NULL, NULL, NULL)`).run(id, f.now);
        } else {
          f.store.phase(prepared, "done", "completed", "done", null, null);
        }
      };
      await f.runtime.processOnce();
      assert.equal(f.launches.filter(({ tx }) => tx.transactionId === id).length, 1);
      assert.equal(select(f, "SELECT count(*) AS n FROM transaction_effects WHERE transactionId = ? AND kind = 'runner-crash'", id)[0].n, 0);
      const current = f.store.transaction(id)!;
      assert.equal(current.nextProbe, prepared.nextProbe);
      assert.equal(current.status, change === "completion" ? "completed" : "running");
      if (change === "owner") assert.equal(f.store.lease(current)?.owner, "replacement-owner");
      else assert.equal(current.waitingReason, null);
    });
  }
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

test("committed completion is preserved after a runner exit and restart", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const completion = { requestId: "completed", status: "completed", version: f.store.transaction(id)!.version,
    phase: "done", summary: "Work completed" };
  const receipt = await post("phase", id, token, completion);
  assert.equal(receipt.status, 200);
  f.probe = { exitCode: 0 };
  f.advance(60_000);
  await f.runtime.processOnce();
  f.reopen();
  f.probe = "session-unrecoverable";
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 1);
  assert.equal(f.store.transaction(id)?.status, "completed");
  assert.equal(f.store.ledger().entries.length, 0);
  assert.equal(select(f, "SELECT 1 FROM transaction_effects WHERE kind = 'runner-crash'").length, 0);
  const replay = await http(context, f);
  assert.deepEqual(await replay("phase", id, token, completion), receipt);
});

test("startup exit 127 backs off across restarts and blocks after three consecutive crashes", async (context) => {
  const f = fixture(context, false, (folder, fallback) => ({ ...fallback,
    inspect: openHcRunner(folder, 10_000, join(folder, "fake-startup-hc")).inspect }));
  const hc = join(f.folder, "fake-startup-hc");
  f.lease = 2_000;
  f.session = false;
  f.reopen();
  f.startResult = { terminal: "t1" };
  const { id } = await f.launch();
  // The deployed launch receipt held only the hc address.
  f.bus.store.db.prepare("UPDATE transaction_effects SET receipt = ? WHERE transactionId = ? AND kind = 'runner-launch'")
    .run("t1", id);
  const setCrash = () => {
    const { terminal, workspace } = f.store.transaction(id)!;
    const terminals = [{ address: terminal, cwd: workspace, state: "finished", exit_code: 127 }];
    writeFileSync(hc, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ terminals })}'\n`, { mode: 0o700 });
  };
  for (const [generation, backoff] of [[1, 5_000], [2, 10_000]]) {
    setCrash();
    await f.runtime.processOnce();
    assert.equal(f.store.transaction(id)?.nextProbe, f.now + backoff);
    assert.equal(f.store.transaction(id)?.generation, generation);
    f.reopen();
    f.advance(backoff - 1);
    await f.runtime.processOnce();
    assert.equal(f.launches.length, generation);
    assert.equal(f.store.transaction(id)?.generation, generation);
    f.startResult = { terminal: `t${generation + 1}` };
    f.advance(1);
    await f.runtime.processOnce();
    assert.equal(f.launches.length, generation + 1);
    assert.equal(f.store.transaction(id)?.generation, generation + 1);
  }
  setCrash();
  await f.runtime.processOnce();
  const blocked = f.store.transaction(id)!;
  assert.equal(blocked.status, "waiting-human");
  assert.match(blocked.waitingReason!, /runner_circuit_open: 3 consecutive exits without progress \(exit_code: 127, terminal: t3\)/);
  assert.deepEqual(f.blockers, [blocked.waitingReason]);
  assert.equal(f.store.ledger().entries[0].waiting_reason, blocked.waitingReason);
  const crashReceipts = () => select(f, "SELECT receipt FROM transaction_effects WHERE kind = 'runner-crash' ORDER BY rowid")
    .map(({ receipt }) => JSON.parse(String(receipt)));
  assert.deepEqual(crashReceipts().map(({ exitCode, generation, consecutiveCrashes, terminal }) =>
    ({ exitCode, generation, consecutiveCrashes, terminal })), [1, 2, 3].map((generation) =>
    ({ exitCode: 127, generation, consecutiveCrashes: generation, terminal: `t${generation}` })));
  f.advance(60_000);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 3);
  assert.equal(f.store.transaction(id)?.generation, 3);

  f.startResult = { terminal: "t4" };
  await f.runtime.retryBlocked(id, blocked, "operator fixed the runner executable");
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 4);
  setCrash();
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.nextProbe, f.now + 5_000);
  assert.equal(crashReceipts().at(-1).consecutiveCrashes, 1);
});

test("runner phase progress resets the consecutive crash streak on the same Pi session", async (context) => {
  const f = fixture(context);
  const { id } = await f.launch();
  const post = await http(context, f);
  f.probe = { exitCode: 1 };
  await f.runtime.processOnce();
  f.advance(5_000);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].resume, true);
  assert.equal(f.store.transaction(id)?.generation, 1);
  assert.equal((await post("phase", id, f.launches[1].token, { requestId: "progress", phase: "实施", summary: "Committed progress",
    status: "running", version: f.store.transaction(id)?.version })).status, 200);
  await f.runtime.processOnce();
  f.advance(5_000);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 3);
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.status, "queued");
  assert.equal(f.store.transaction(id)?.nextProbe, f.now + 5_000);
  assert.deepEqual(select(f, "SELECT receipt FROM transaction_effects WHERE kind = 'runner-crash' ORDER BY rowid")
    .map(({ receipt }) => JSON.parse(String(receipt)).consecutiveCrashes), [1, 0, 1]);
});

test("phase progress from an exited session cannot reset consecutive crashes across exit codes", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const crashStreaks = () => select(f, "SELECT receipt FROM transaction_effects WHERE kind = 'runner-crash' ORDER BY rowid")
    .map(({ receipt }) => JSON.parse(String(receipt)).consecutiveCrashes);

  f.probe = { exitCode: 127 };
  await f.runtime.processOnce();
  assert.deepEqual(crashStreaks(), [1]);
  const crashed = f.store.transaction(id)!;
  assert.equal(crashed.nextProbe, f.now + 5_000);
  f.advance(1_000);
  assert.equal((await post("phase", id, token, { requestId: "late-progress", phase: "实施", summary: "Committed during backoff",
    status: "running", version: crashed.version })).status, 409);
  assert.equal(f.store.transaction(id)?.version, crashed.version);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 1);

  f.advance(4_000);
  await f.runtime.processOnce();
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].resume, true);
  f.probe = { exitCode: 0 };
  await f.runtime.processOnce();
  assert.deepEqual(crashStreaks(), [1, 2]);
  assert.equal(f.store.transaction(id)?.nextProbe, f.now + 10_000);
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

test("the default runner resolves Pi and hands off a trusted PATH with configured secrets stripped", async (context) => {
  const f = fixture(context);
  const tools = join(f.folder, "bin");
  const writableTools = join(f.folder, "writable-bin");
  const groupWritableTools = join(f.folder, "group-writable-bin");
  mkdirSync(tools, { mode: 0o700 });
  mkdirSync(writableTools);
  chmodSync(writableTools, 0o777);
  mkdirSync(groupWritableTools);
  chmodSync(groupWritableTools, 0o775);
  const fixtureGid = statSync(groupWritableTools).gid;
  const fixtureHasPrivilegedGroup = fixtureGid === 0 || (process.platform === "darwin" && fixtureGid === 80);
  const homebrewBin = "/opt/homebrew/bin";
  const homebrew = process.platform === "darwin" && existsSync(homebrewBin) &&
    statSync(homebrewBin, { throwIfNoEntry: false });
  const homebrewIsTrusted = homebrew && homebrew.isDirectory() &&
    (homebrew.uid === 0 || homebrew.uid === process.getuid?.()) && (homebrew.mode & 0o002) === 0 &&
    ((homebrew.mode & 0o020) === 0 || homebrew.gid === 0 || homebrew.gid === 80);
  writeFileSync(join(writableTools, "pi"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  writeFileSync(join(tools, "hc"), `#!/bin/sh
case "$1" in
  ls) printf '%s\\n' '{"terminals":[]}' ;;
  run) printf '%s\\n' "$@" > "$0.args"; printf '%s\\n' '{"address":"t999","created_ms":0}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(tools, "pi"), `#!/usr/bin/env node
console.log(JSON.stringify({ args: process.argv.slice(2), profile: process.env.PI_GH_IDENTITY, generation: process.env.DURABLE_GENERATION,
  path: process.env.PATH, node: process.execPath, installed: Boolean(process.env.DURABLE_CALLBACK_TOKEN),
  leaked: Boolean(process.env.FAKE_RELAY || process.env.FAKE_DISCORD || process.env.GITHUB_TOKEN || process.env.DISCORD_BOT_TOKEN),
  magpieAliasPresent: Object.hasOwn(process.env, "FAKE_MAGPIE") }));
`, { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = [writableTools, groupWritableTools, tools, ".", path ?? ""].join(delimiter);
  context.after(() => { process.env.PATH = path; });
  const { id } = await f.launch(pr);
  const expected = f.launches[0];
  const root = join(f.folder, "worker-sessions");
  const runner = openHcRunner(f.folder, 10_000, join(tools, "hc"));
  assert.deepEqual(await runner.start(expected), { terminal: "t999", createdMs: 0 });
  assert.equal(await runner.sessionExists(expected.tx), false);
  const file = fileURLToPath(new URL("./durable_runner_child.ts", import.meta.url));
  const launch = (baseBranch?: string, name = expected.name, trustedResources = false) => {
    const handoff = join(root, `${name}.launch.json`);
    const hcArgs = readFileSync(join(tools, "hc.args"), "utf8").trimEnd().split("\n");
    assert.ok(hcArgs.includes("--json"));
    const [node, ...argv] = hcArgs.slice(hcArgs.indexOf("--") + 1);
    assert.equal(node, process.execPath);
    assert.deepEqual(argv, [file, handoff]);
    const launchInput = JSON.parse(readFileSync(handoff, "utf8"));
    assert.equal(launchInput.piBin, join(tools, "pi"));
    assert.equal(Object.hasOwn(launchInput, "baseBranch"), baseBranch !== undefined);
    assert.equal(launchInput.baseBranch, baseBranch);
    assert.equal(launchInput.trustProjectResources, trustedResources);
    const entries = launchInput.path.split(delimiter);
    assert.equal(entries[0], dirname(process.execPath));
    assert.ok(entries.includes(tools));
    assert.ok(!entries.includes(writableTools));
    assert.equal(entries.includes(groupWritableTools), fixtureHasPrivilegedGroup);
    if (homebrewIsTrusted) assert.ok(entries.includes(homebrewBin));
    assert.ok(entries.every(isAbsolute));
    const result = JSON.parse(execFileSync(node, argv, { encoding: "utf8", env: {
      PATH: "/usr/bin:/bin", FAKE_RELAY: "fake", FAKE_DISCORD: "fake", FAKE_MAGPIE: "fake",
      GITHUB_TOKEN: "fake", DISCORD_BOT_TOKEN: "fake",
    } }));
    assert.equal(result.magpieAliasPresent, false);
    assert.equal(result.path, launchInput.path);
    assert.equal(result.node, process.execPath);
    const flags = result.args.slice(0, result.args.indexOf("--"));
    assert.equal(flags.includes("--no-approve"), !trustedResources);
    assert.ok(!flags.includes("--approve"));
    const prompt = result.args.at(-1);
    const dispatch = JSON.parse(prompt.slice(prompt.lastIndexOf("\n\n{") + 2));
    assert.equal(Object.hasOwn(dispatch, "baseBranch"), baseBranch !== undefined);
    assert.equal(dispatch.baseBranch, baseBranch);
    return result;
  };
  const first = launch();
  assert.equal(first.args[2], "--session-id");
  assert.equal(first.args[3], expected.tx.piSession);
  assert.match(first.args.at(-1), /https:\/\/github.com\/sandbox\/project\/pull\/29/);
  assert.equal(first.args.at(-1).includes(expected.token), false);
  assert.equal(first.profile, "grok-bot");
  assert.equal(first.generation, "1");
  assert.equal(first.installed, true);
  assert.equal(first.leaked, false);
  assert.deepEqual(readdirSync(root).filter((name) => name.endsWith(".launch.json")), []);
  const directory = first.args[1];
  const transcript = join(directory, `2026-01-01_${expected.tx.piSession}.jsonl`);
  writeFileSync(transcript, "");
  assert.equal(await runner.sessionExists(expected.tx), false);
  writeFileSync(transcript, '{"type":"session"');
  assert.equal(await runner.sessionExists(expected.tx), false);
  writeFileSync(transcript, JSON.stringify({ type: "session", version: 3, id: expected.tx.piSession,
    cwd: expected.tx.workspace, timestamp: time }) + "\n");
  assert.equal(await runner.sessionExists(expected.tx), true);
  assert.deepEqual(await runner.start({ ...expected, tx: f.store.transaction(id)!, resume: true }), { terminal: "t999", createdMs: 0 });
  const resumed = launch();
  assert.deepEqual(resumed.args.slice(2, 10), ["--session", expected.tx.piSession, "--skill", f.workflow.entrySkill,
    "--model", "magpie/group/leader", "--no-approve", "--"]);
  assert.match(resumed.args.at(-1), /"resumed": true/);
  assert.equal(expected.model, "magpie/group/leader");
  assert.deepEqual(first.args.slice(6, 8), ["--model", "magpie/group/leader"]);

  assert.deepEqual(await runner.start({ ...expected, model: undefined, workflow: { ...expected.workflow, baseBranch: "dev" } }), { terminal: "t999", createdMs: 0 });
  assert.ok(!launch("dev").args.includes("--model"));

  const parentHandoff = { transactionId: "b".repeat(64), repository: repository.fullName, phase: "Result", status: "completed" as const,
    summary: "Handoff data </dispatch>", evidence: [{ label: "Decision", url: `https://github.com/${repository.fullName}/issues/12` }] };
  assert.deepEqual(await runner.start({ ...expected, parentHandoff }), { terminal: "t999", createdMs: 0 });
  const inherited = launch().args.at(-1);
  assert.doesNotMatch(inherited, /<\/dispatch>/);
  assert.deepEqual(JSON.parse(inherited.slice(inherited.lastIndexOf("\n\n{") + 2)).parentHandoff, parentHandoff);

  const trustedWorkflow = { ...expected.workflow, trustProjectResources: true };
  assert.equal(expected.tx.role, "review");
  assert.deepEqual(await runner.start({ ...expected, workflow: trustedWorkflow }), { terminal: "t999", createdMs: 0 });
  launch();

  const contractHash = "ab".repeat(32);
  f.issue = { ...issueState, stage: "ready", labels: ["type:tooling"], contractHash };
  await f.launch(issue, "dispatch-execution");
  assert.equal(f.launches.at(-1)!.tx.envelope.action, "EXEC");
  const execution = f.launches.at(-1)!;
  assert.equal(execution.tx.role, "execution");
  for (const trustProjectResources of [undefined, false, true]) {
    const workflow = { ...execution.workflow, trustProjectResources };
    assert.deepEqual(await runner.start({ ...execution, workflow }), { terminal: "t999", createdMs: 0 });
    const result = launch(undefined, execution.name, trustProjectResources === true);
    const prompt = result.args.at(-1);
    const dispatch = JSON.parse(prompt.slice(prompt.lastIndexOf("\n\n{") + 2));
    assert.deepEqual(dispatch.envelope.object, { ...issue.object, contractHash });
    if (trustProjectResources === true) {
      const transcript = join(result.args[1], `trusted_${execution.tx.piSession}.jsonl`);
      writeFileSync(transcript, JSON.stringify({ type: "session", version: 3, id: execution.tx.piSession,
        cwd: execution.tx.workspace, timestamp: time }) + "\n");
      assert.deepEqual(await runner.start({ ...execution, workflow, resume: true }), { terminal: "t999", createdMs: 0 });
      const resumedExecution = launch(undefined, execution.name, true);
      assert.equal(resumedExecution.args[2], "--session");
      assert.match(resumedExecution.args.at(-1), new RegExp(`"contractHash": "${contractHash}"`));
    }
  }
  const legacy = { ...execution.tx, workspace: join(f.folder, ".durable-worktrees", execution.tx.transactionId) };
  mkdirSync(legacy.workspace, { recursive: true });
  const legacyDirectory = join(root, stableKey("worker-session", legacy.transactionId));
  writeFileSync(join(legacyDirectory, `legacy_${legacy.piSession}.jsonl`), JSON.stringify({ type: "session", version: 3,
    id: legacy.piSession, cwd: legacy.workspace, timestamp: time }) + "\n");
  assert.deepEqual(await runner.start({ ...execution, tx: legacy, workflow: trustedWorkflow, resume: true }), { terminal: "t999", createdMs: 0 });
  assert.equal(launch(undefined, execution.name).args[2], "--session");
});

function cleanupQueue(f: Fixture) {
  return select(f, "SELECT * FROM runner_cleanup_queue ORDER BY terminal, id");
}

function worktreeQueue(f: Fixture) {
  return select(f, "SELECT * FROM worktree_cleanup_queue ORDER BY transactionId");
}

async function eventually(check: () => boolean, description: string) {
  const deadline = Date.now() + 12_000;
  while (!check() && Date.now() < deadline) await delay(10);
  assert.ok(check(), description);
}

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

const notRunning = { status: 409, body: { error: "transaction_not_running" } };
const invalidCapability = { status: 401, body: { error: "invalid_capability" } };

test("fresh completed heartbeats acknowledge completion without changing receipts, leases or hour buckets", async (context) => {
  const f = fixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const oldRequest = { requestId: "pre-completion-heartbeat" };
  const oldReceipt = await post("heartbeat", id, token, oldRequest);
  assert.equal(oldReceipt.status, 200);
  const tx = f.store.transaction(id)!;
  const complete = { requestId: "complete", version: tx.version, phase: "done", status: "completed", summary: "Done" };
  const completion = await post("phase", id, token, complete);
  assert.deepEqual(completion, { status: 200, body: { version: tx.version + 1, phase: "done", status: "completed" } });
  const receipts = select(f, "SELECT * FROM callback_receipts");
  const buckets = select(f, "SELECT * FROM hourly_buckets");
  const leases = select(f, "SELECT * FROM transaction_leases");
  const expected = { status: 200, body: { ok: true, directive: "shutdown", leaseUntil: null, version: tx.version + 1, phase: "done", status: "completed" } };
  assert.deepEqual(leases, []);
  f.advance(3_600_000);
  assert.deepEqual(await post("heartbeat", id, token, { requestId: "completed-heartbeat-1" }), expected);
  assert.deepEqual(await post("heartbeat", id, token, { requestId: "completed-heartbeat-2" }), expected);
  assert.deepEqual(await post("heartbeat", id, token, { requestId: "bad-binding", sessionId: "different-session" }), invalidCapability);
  assert.deepEqual(await post("phase", id, token, { ...complete, requestId: "new-phase" }), notRunning);
  assert.deepEqual(await post("approvals", id, token, { requestId: "late-approval", scope: "work", question: "Proceed?" }), notRunning);
  assert.deepEqual(await post("subscriptions", id, token, { requestId: "late-subscription", operation: "register", object: pr.object }), notRunning);
  assert.deepEqual(await post("deliveries/ack", id, token, { requestId: "late-ack", deliveryRequestId: "missing", deliveryId: "missing",
    eventKey: "missing" }), notRunning);
  assert.deepEqual(select(f, "SELECT * FROM hourly_buckets"), buckets);
  assert.deepEqual(select(f, "SELECT * FROM transaction_leases"), leases);
  assert.deepEqual(select(f, "SELECT * FROM callback_receipts"), receipts);
  assert.deepEqual(await post("heartbeat", id, token, oldRequest), notRunning);
  assert.deepEqual(await post("heartbeat", id, token, { ...oldRequest, changed: true }),
    { status: 409, body: { error: "callback_request_conflict" } });
  assert.deepEqual(await post("phase", id, token, complete), completion);
});

test("cleanup queue migration preserves a pre-cleanup transaction across reopen", (context) => {
  const folder = mkdtempSync(join(tmpdir(), "runner-cleanup-upgrade-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "events.sqlite3");
  const baseline = execFileSync("git", ["show", "41e1eca:durable_store.ts"], { encoding: "utf8" });
  const ddl = baseline.match(/events\.db\.exec\(`([\s\S]+?)`\);/)![1];
  {
    using db = new DatabaseSync(path);
    db.exec(ddl);
    db.exec(`INSERT INTO transactions VALUES
      ('old', 'old-request', '{"version":1,"object":{"kind":"issue","number":12}}', 'sandbox/project', 44, 'issue', 12, NULL, '{}', 'running phase', 'running',
      4, 'checkpoint', 'execution', 'old-session', 1, '/workspace/old', 'old-pi', 'told', 'durable-old', 0, NULL, 'summary', 0, 123);
      INSERT INTO transactions SELECT 'historical', 'historical-request', envelope, repository, repository_id, object_kind, object_number,
        head_sha, observed, 'done', 'completed', version, checkpoint, role, sessionId, generation, '/workspace/historical', piSession,
        NULL, NULL, replayAfter, waitingReason, summary, nextProbe, updated_at FROM transactions WHERE transactionId = 'old';
      INSERT INTO transaction_review_sessions VALUES ('old', 1, 'review-session', 'treview', 29);`);
    assert.ok(db.prepare("PRAGMA table_info(transactions)").all().every(({ name }) => name !== "terminalCreatedMs"));
    assert.ok(db.prepare("PRAGMA table_info(transaction_review_sessions)").all()
      .every(({ name }) => name !== "terminalCreatedMs" && name !== "terminalName"));
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'runner_cleanup_queue'").get(), undefined);
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'worktree_cleanup_queue'").get(), undefined);
  }
  const expected = { id: 1, terminal: "told", terminalName: "durable-old", terminalCreatedMs: null, workspace: "/workspace/old",
    transactionId: "old", generation: 1, role: "primary", mode: "close", reason: "handoff", attempts: 0, next_attempt_at: 1_000, created_at: 1_000 };
  for (let open = 0; open < 3; open++) {
    const events = new EventStore(path, "fixture");
    try {
      const store = new DurableStore(events, { now: () => 1_000 });
      const tx = store.transaction("old")!;
      assert.equal(tx.requestId, "old-request");
      assert.equal(store.transaction("historical")?.status, "completed");
      assert.deepEqual(events.db.prepare("SELECT * FROM worktree_cleanup_queue").all(), []);
      assert.equal(events.db.prepare("PRAGMA table_list('worktree_cleanup_queue')").get()?.strict, 1);
      assert.equal(events.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'worktree_cleanup_due'").get()?.name,
        "worktree_cleanup_due");
      assert.equal(tx.checkpoint, "checkpoint");
      assert.equal(tx.terminalCreatedMs, null);
      assert.deepEqual(events.db.prepare("PRAGMA table_info(transactions)").all().filter(({ name }) => name === "terminalCreatedMs")
        .map(({ type, notnull }) => [type, notnull]), [["INTEGER", 0]]);
      assert.deepEqual(events.db.prepare("PRAGMA table_info(transaction_review_sessions)").all()
        .filter(({ name }) => name === "terminalName" || name === "terminalCreatedMs")
        .map(({ name, type, notnull }) => [name, type, notnull]), [["terminalName", "TEXT", 0], ["terminalCreatedMs", "INTEGER", 0]]);
      if (open < 2) {
        assert.equal(tx.terminal, "told");
        assert.deepEqual({ ...events.db.prepare("SELECT * FROM transaction_review_sessions").get() }, {
          transactionId: "old", generation: 1, sessionId: "review-session", terminal: "treview", pr_number: 29,
          terminalName: null, terminalCreatedMs: null,
        });
        assert.deepEqual(store.dueRunnerCleanups(16), []);
        if (open === 1) store.handoff(tx);
      } else assert.equal(tx.generation, 2);
      if (open > 0) assert.deepEqual(events.db.prepare("SELECT * FROM runner_cleanup_queue ORDER BY id").all().map((row) => ({ ...row })), [
        expected, { ...expected, id: 2, terminal: "treview", terminalName: null, role: "review", reason: "handoff-review" },
      ]);
      assert.deepEqual(events.db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { events.close(); }
  }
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

test("completion atomically queues primary and review cleanup and remembers a verified review name", { timeout: 50_000 }, async (context) => {
  for (const reviewName of ["durable-auxiliary", "external-auxiliary"]) {
    await context.test(reviewName, async (child) => {
      const { f, hc } = cleanupFixture(child);
      const { id, token } = await f.launch();
      const post = await http(child, f);
      hc.set([...hc.read(), { address: "ta1", name: reviewName, cwd: f.folder, state: "live", created_ms: 2_001 }]);
      const binding = f.store.transaction(id)!;
      if (reviewName.startsWith("durable-")) f.store.bindReviewSession(binding, "linked-review", pr.object.number, "ta1");
      else {
        f.related = true;
        await f.runtime.bindReviewSession(id, binding, pr.object.number, "linked-review", "ta1");
        assert.deepEqual(select(f, "SELECT terminalName, terminalCreatedMs FROM transaction_review_sessions"), [
          { terminalName: null, terminalCreatedMs: null },
        ]);
      }
      const tx = f.store.transaction(id)!;
      const complete = { requestId: "complete", version: tx.version, phase: "done", status: "completed", summary: "Complete" };
      f.bus.store.db.exec(`CREATE TRIGGER reject_review_delete BEFORE DELETE ON transaction_review_sessions
        BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
      assert.throws(() => f.store.phase(tx, "done", "completed", "Complete", null, null), /test failure/);
      f.bus.store.db.exec("DROP TRIGGER reject_review_delete");
      assert.deepEqual(cleanupQueue(f), []);
      assert.deepEqual(worktreeQueue(f), []);
      assert.equal(f.store.transaction(id)?.status, "running");
      assert.equal((await post("phase", id, token, complete)).status, 200);
      assert.deepEqual(worktreeQueue(f).map(({ transactionId, workspace, status, reason }) => [transactionId, workspace, status, reason]),
        [[id, tx.workspace, "pending", "completed"]]);
      assert.deepEqual(cleanupQueue(f).map(({ terminal, terminalName, mode, reason }) => [terminal, terminalName, mode, reason]), [
        [tx.terminal, tx.terminalName, "close", "completed"], ["ta1", null, "close", "completed-review"],
      ]);
      assert.deepEqual(select(f, "SELECT * FROM transaction_review_sessions"), []);
      assert.deepEqual(f.store.unresolvedEffects(id), []);

      // A fresh runtime picks up work committed before the previous process could start cleanup.
      f.reopen();
      await f.runtime.processOnce();
      const ownsReview = reviewName.startsWith("durable-");
      await eventually(() => {
        const rows = cleanupQueue(f);
        return rows.length === (ownsReview ? 2 : 1) && rows.every(({ attempts }) => attempts === 1);
      }, "cleanup persisted the kill result and dropped any skipped entry");
      assert.deepEqual(cleanupQueue(f).map(({ terminal, terminalName }) => [terminal, terminalName]), ownsReview
        ? [["t1", tx.terminalName], ["ta1", reviewName]] : [["t1", tx.terminalName]]);
      f.advance(2_000);
      await f.runtime.processOnce();
      await eventually(() => cleanupQueue(f).length === 0, "finished records were removed");
      assert.deepEqual(hc.read().map(({ address, state }) => [address, state]), ownsReview ? [] : [["ta1", "live"]]);
      assert.deepEqual(hc.commands().filter(([command]) => command !== "ls"), ownsReview
        ? [["kill", "t1"], ["kill", "ta1"], ["rm", "t1"], ["rm", "ta1"]] : [["kill", "t1"], ["rm", "t1"]]);
    });
  }
});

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

test("worktree cleanup ignores live remote Herdr terminals", async context => {
  const { f, hc } = cleanupFixture(context, false, undefined, true);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const tx = f.store.transaction(id)!;
  const remote = { address: "linux-work/t17", state: "live", cwd: "/home/nantas" } as const;
  hc.set([...hc.read(), remote]);
  assert.equal((await post("phase", id, token, { requestId: "complete", version: tx.version,
    phase: "done", status: "completed", summary: "Complete" })).status, 200);
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f)[0]?.attempts === 1, "bound terminal was stopped");
  f.advance(2_000);
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f).length === 0, "bound terminal was removed");
  assert.deepEqual(hc.read(), [remote]);
  const { hasTerminalAtWorkspace } = openHcRunner(f.folder, 5_000, hc.bin);
  assert.equal(await hasTerminalAtWorkspace(tx.workspace), "clear");
  await eventually(() => worktreeQueue(f).length === 0, "worktree was reclaimed with only a remote terminal visible");
  assert.equal(existsSync(tx.workspace), false);
});

test("worktree cleanup survives restart and waits for both bound and unrelated Herdr terminals", async (context) => {
  const { f, hc } = cleanupFixture(context, false, undefined, true);
  const warnings = context.mock.method(console, "warn", () => {});
  const { id, token } = await f.launch();
  const post = await http(context, f);
  const tx = f.store.transaction(id)!;
  const { workspace } = tx;
  const branch = `durable/${id.slice(0, 12)}`;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.workflow.repoRoot, encoding: "utf8" }).trimEnd();
  const workspaceAlias = join(f.folder, "herdr-workspace-alias");
  mkdirSync(join(workspace, "child"));
  symlinkSync(workspace, workspaceAlias);
  const foreign = { address: "tf1", cwd: join(workspaceAlias, "child"), state: "finished" } as const;
  hc.set([...hc.read(), foreign]);
  const complete = { requestId: "complete", version: tx.version, phase: "done", status: "completed", summary: "Complete" };
  assert.equal((await post("phase", id, token, complete)).status, 200);
  assert.deepEqual(f.store.dueWorktreeCleanups(16), []);
  assert.ok(existsSync(workspace));
  f.reopen();
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f)[0]?.attempts === 1, "bound terminal was stopped");
  assert.equal(worktreeQueue(f)[0]?.attempts, 0);
  assert.ok(existsSync(workspace));

  f.advance(2_000);
  await f.runtime.processOnce();
  await eventually(() => worktreeQueue(f)[0]?.attempts === 1, "foreign finished terminal prevented worktree removal");
  assert.deepEqual(cleanupQueue(f), []);
  assert.deepEqual(hc.read(), [foreign]);
  assert.equal(worktreeQueue(f)[0]?.next_attempt_at, f.now + 2_000);
  assert.ok(existsSync(workspace));
  assert.equal(git("for-each-ref", "--format=%(refname:short)", `refs/heads/${branch}`), branch);
  assert.deepEqual(warnings.mock.calls.map(({ arguments: args }) => args), [
    ["durable_worktree_cleanup_unavailable", { reason: "terminal_occupied", attempt: 1, delayMs: 2_000 }],
  ]);

  hc.set([]);
  hc.direct("ls", { fail: true });
  f.advance(2_000);
  await f.runtime.processOnce();
  await eventually(() => worktreeQueue(f)[0]?.attempts === 2, "an unavailable terminal inventory deferred cleanup again");
  assert.equal(worktreeQueue(f)[0]?.next_attempt_at, f.now + 4_000);
  assert.ok(existsSync(workspace));
  assert.deepEqual(warnings.mock.calls.at(-1)?.arguments, [
    "durable_worktree_cleanup_unavailable", { reason: "terminal_inventory_unavailable", attempt: 2, delayMs: 4_000 },
  ]);
  hc.direct("ls", {});
  f.advance(4_000);
  await f.runtime.processOnce();
  await eventually(() => worktreeQueue(f).length === 0, "worktree and branch reclaimed after terminal removal");
  assert.equal(existsSync(workspace), false);
  assert.equal(git("branch", "--list", branch), "");
  assert.equal(f.store.transaction(id)?.status, "completed");
  assert.equal(f.store.transaction(id)?.version, tx.version + 1);
});

test("worktree cleanup keeps active or waiting-human work and permanently blocks dirty checkout removal", async (context) => {
  const { f } = cleanupFixture(context, false, undefined, true);
  const warnings = context.mock.method(console, "warn", () => {});
  const { id } = await f.launch();
  const post = await http(context, f);
  const running = f.store.transaction(id)!;
  const { workspace } = running;
  const dirty = join(workspace, "private-staged-or-untracked.txt");
  await f.runtime.processOnce();
  assert.ok(existsSync(workspace));
  assert.deepEqual(worktreeQueue(f), []);
  f.probe = "unavailable";
  await f.runtime.processOnce();
  const waiting = f.store.transaction(id)!;
  assert.equal(waiting.status, "waiting-human");
  assert.deepEqual(worktreeQueue(f), []);
  assert.ok(existsSync(workspace));
  assert.equal((await f.runtime.retryBlocked(id, waiting, "operator restored the runner")).status, "queued");
  f.probe = "live";
  writeFileSync(dirty, "private fixture contents");
  await f.runtime.sweepOrphanTerminals();
  f.advance(2_000);
  await f.runtime.sweepOrphanTerminals();
  await f.runtime.processOnce();
  const resumed = f.store.transaction(id)!;
  const { token, resume } = f.launches[1];
  assert.equal(resume, true);
  assert.equal(resumed.piSession, waiting.piSession);
  assert.equal((await post("phase", id, token, { requestId: "resume-complete", version: resumed.version,
    phase: "done", status: "completed", summary: "Complete" })).status, 200);
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f)[0]?.attempts === 1, "bound terminal was stopped");
  f.advance(2_000);
  await f.runtime.processOnce();
  await eventually(() => worktreeQueue(f)[0]?.status === "blocked", "dirty worktree cleanup was blocked");
  const blocked = worktreeQueue(f);
  assert.equal(blocked[0].blocked_reason, "dirty_worktree");
  assert.equal(blocked[0].attempts, 0);
  assert.deepEqual(warnings.mock.calls.map(({ arguments: args }) => args), [["durable_worktree_cleanup_blocked", { reason: "dirty_worktree" }]]);
  assert.equal(readFileSync(dirty, "utf8"), "private fixture contents");
  rmSync(dirty);
  f.advance(300_000);
  assert.deepEqual(f.store.dueWorktreeCleanups(16), []);
  await f.runtime.processOnce();
  assert.deepEqual(worktreeQueue(f), blocked);
  assert.ok(existsSync(workspace));
  assert.equal(f.store.transaction(id)?.status, "completed");
});

test("a clean worktree is reclaimed after waiting-human resumes and completes", async (context) => {
  const { f } = cleanupFixture(context, false, undefined, true);
  const { id } = await f.launch();
  const post = await http(context, f);
  const { workspace } = f.store.transaction(id)!;
  f.probe = "unavailable";
  await f.runtime.processOnce();
  const waiting = f.store.transaction(id)!;
  assert.equal(waiting.status, "waiting-human");
  assert.deepEqual(worktreeQueue(f), []);
  assert.ok(existsSync(workspace));
  const queued = await f.runtime.retryBlocked(id, waiting, "operator restored the runner");
  assert.equal(queued.status, "queued");
  await f.runtime.sweepOrphanTerminals();
  f.advance(2_000);
  await f.runtime.sweepOrphanTerminals();
  await f.runtime.processOnce();
  const resumed = f.store.transaction(id)!;
  assert.equal(resumed.piSession, waiting.piSession);
  assert.equal(f.launches[1].resume, true);
  const { token } = f.launches[1];
  f.probe = "live";
  assert.equal((await post("phase", id, token, { requestId: "resume-complete", version: resumed.version,
    phase: "done", status: "completed", summary: "Complete" })).status, 200);
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f)[0]?.attempts === 1, "bound terminal was stopped");
  f.advance(2_000);
  await f.runtime.processOnce();
  await eventually(() => worktreeQueue(f).length === 0, "the resumed transaction's clean worktree was reclaimed");
  assert.equal(existsSync(workspace), false);
});

test("declining a held dispatch queues cleanup exactly once even without a launched runner", async (context) => {
  const f = fixture(context);
  const service = dialogueDispatch(f.runtime, async () => ({ protocolRevision: head }), () => []);
  const { transactionId, approvalId } = await service.dispatch(dialogueTurn([repository.fullName], "63"), {
    repository: repository.fullName, action: "EXEC", summary: "A held dispatch",
  });
  const tx = f.store.transaction(transactionId)!;
  assert.equal(tx.status, "waiting-approval");
  assert.deepEqual(worktreeQueue(f), []);
  const reply = { decision: "reject", evidence: "discord-decline" } as const;
  await f.runtime.discordReply(approvalId!, 1, actor, reply);
  await f.runtime.discordReply(approvalId!, 1, actor, reply);
  assert.equal(f.store.transaction(transactionId)?.status, "completed");
  assert.deepEqual(f.store.dueWorktreeCleanups(16).map((entry) => ({ ...entry })), [{ transactionId, workspace: tx.workspace, attempts: 0 }]);
  assert.deepEqual(cleanupQueue(f), []);
});

test("cleanup readiness rechecks competing transactions, review bindings and runner cleanup by workspace or transaction", (context) => {
  const f = fixture(context);
  const tx = f.store.admit(f.intent(), f.folder);
  f.store.phase(tx, "done", "completed", "Complete", null, null);
  const [entry] = f.store.dueWorktreeCleanups(16);
  const db = f.bus.store.db;
  const sharedWorkspace = f.store.admit(f.intent(issue, "same-workspace"), tx.workspace);
  const assertHeld = () => {
    assert.deepEqual(f.store.dueWorktreeCleanups(16), []);
    assert.equal(f.store.worktreeCleanupReady(entry), false);
  };
  assertHeld();
  db.prepare("UPDATE transactions SET workspace = ? WHERE transactionId = ?").run(join(f.folder, "other"), sharedWorkspace.transactionId);
  db.prepare(`INSERT INTO transaction_review_sessions (transactionId, generation, sessionId, pr_number) VALUES (?, ?, ?, ?)`)
    .run(tx.transactionId, tx.generation, tx.sessionId, pr.object.number);
  assertHeld();
  db.prepare("DELETE FROM transaction_review_sessions WHERE transactionId = ?").run(tx.transactionId);
  for (const [transactionId, workspace] of [[sharedWorkspace.transactionId, tx.workspace], [tx.transactionId, join(f.folder, "other")]]) {
    db.prepare(`INSERT INTO runner_cleanup_queue (terminal, workspace, transactionId, generation, role, mode, reason, next_attempt_at, created_at)
      VALUES ('t1', ?, ?, 1, 'primary', 'close', 'completed', ?, ?)`).run(workspace, transactionId, f.now + 30_000, f.now);
    assertHeld();
    db.exec("DELETE FROM runner_cleanup_queue");
  }
  assert.deepEqual(f.store.dueWorktreeCleanups(16), [entry]);
  assert.equal(f.store.worktreeCleanupReady(entry), true);
  f.store.finishWorktreeCleanup(entry, { status: "retry", delayMs: 10_000 });
  f.store.finishWorktreeCleanup(entry, { status: "removed" });
  assert.equal(worktreeQueue(f)[0].attempts, 1);
  assertHeld();
});

test("handoff closes old primary and review terminals while generation two keeps running", { timeout: 30_000 }, async (context) => {
  const { f, hc } = cleanupFixture(context);
  const { id, token } = await f.launch();
  const post = await http(context, f);
  f.store.bindReviewSession(f.store.transaction(id)!, "old-review", pr.object.number, "ta1");
  hc.set([...hc.read(), { address: "ta1", name: "durable-old-review", cwd: f.folder, state: "live", created_ms: 2_001 }]);
  const first = f.store.transaction(id)!;
  hc.set(hc.read().map(entry => entry.address === "t1" ? { ...entry, state: "finished", name: undefined } : entry));
  f.probe = "exited";
  f.session = false;
  await f.runtime.processOnce();
  assert.deepEqual(cleanupQueue(f).map(({ terminal, mode }) => [terminal, mode]), [
    ["t1", "remove-finished"], ["ta1", "close"],
  ]);
  await f.runtime.sweepOrphanTerminals();
  f.advance(5_000);
  await f.runtime.sweepOrphanTerminals();
  await f.runtime.processOnce();
  const second = f.store.transaction(id)!;
  assert.equal(second.generation, first.generation + 1);
  assert.equal(second.terminal, "t2");
  assert.deepEqual(await post("heartbeat", id, token, { requestId: "old-heartbeat", generation: first.generation,
    sessionId: first.sessionId }), invalidCapability);
  assert.equal((await post("heartbeat", id, f.launches[1].token, { requestId: "new-heartbeat" })).status, 200);
  f.probe = "live";
  await f.runtime.sweepOrphanTerminals();
  await eventually(() => cleanupQueue(f).length === 0, "handoff removed both finished terminals");
  assert.deepEqual(hc.read(), [{ address: "t2", name: second.terminalName, cwd: f.folder, state: "live", created_ms: 1_002 }]);
  const history = f.store.sessions(id);
  assert.deepEqual(history.map(({ generation, terminal, close_reason }) => [generation, terminal, close_reason]),
    [[1, "t1", "runner-exit"], [1, "ta1", "runner-exit"], [2, "t2", null]]);
  assert.deepEqual(hc.commands().filter(([command]) => command !== "ls"),
    [["rm", "t1"], ["kill", "ta1"], ["rm", "ta1"]]);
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

test("cleanup jobs isolate transactions and generations that reused an address", async (context) => {
  const { f, hc } = cleanupFixture(context);
  const first = await f.launch();
  const original = f.store.transaction(first.id)!;
  f.store.recordRunnerExit(original, f.store.lease(original)!.owner, 1);
  const [crash] = cleanupQueue(f);
  assert.equal(crash.mode, "remove-finished");
  const stale = f.store.dueRunnerCleanups(16)[0];
  f.advance(10);
  f.store.handoff(original);
  const [upgraded] = cleanupQueue(f);
  assert.deepEqual([upgraded.id, upgraded.mode, upgraded.next_attempt_at, upgraded.terminalCreatedMs], [crash.id, "close", f.now, 1_001]);
  f.store.finishRunnerCleanup(stale);
  assert.equal(cleanupQueue(f).length, 1);

  const bindReusedAddress = (id: string, createdMs: number) => {
    const tx = f.store.transaction(id)!;
    const owner = f.store.lease(tx)?.owner ?? "test-owner";
    assert.ok(f.store.claim(tx, owner));
    const key = `launch-${createdMs}`;
    const name = `durable-reused-${createdMs}`;
    assert.ok(f.store.beginEffect(key, id, "runner-launch", name));
    f.store.recordLaunch(tx, owner, key, name, "t1", { createdMs });
    const bound = f.store.transaction(id)!;
    f.store.phase(bound, "done", "completed", "Done", null, null);
  };
  bindReusedAddress(first.id, 2_001);
  const other = f.store.admit(f.intent({ repository, object: { kind: "issue", number: 45 } }, "address-reuse"), f.folder);
  bindReusedAddress(other.transactionId, 3_001);
  const rows = cleanupQueue(f);
  assert.equal(new Set(rows.map(({ id }) => id)).size, 3);
  assert.deepEqual(rows.map(({ transactionId, generation, terminalCreatedMs }) => [transactionId, generation, terminalCreatedMs]), [
    [first.id, 1, 1_001], [first.id, 2, 2_001], [other.transactionId, 1, 3_001],
  ]);
  hc.set([{ address: "t1", cwd: f.folder, state: "finished", created_ms: 3_001 }]);
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f).length === 0, "each instance was checked independently");
  assert.deepEqual(hc.commands(), [["ls", "--all", "--json"], ["ls", "--all", "--json"], ["ls", "--all", "--json"], ["rm", "t1"]]);
});

test("binding captures the review instance before it finishes", async (context) => {
  const { f, hc } = cleanupFixture(context);
  const { id } = await f.launch();
  f.related = true;
  hc.set([...hc.read(), { address: "ta1", name: "durable-review", cwd: f.folder, state: "live", created_ms: 2_001 }]);
  await f.runtime.bindReviewSession(id, f.store.transaction(id)!, pr.object.number, "linked-review", "ta1");
  assert.deepEqual(select(f, "SELECT terminalName, terminalCreatedMs FROM transaction_review_sessions"), [
    { terminalName: "durable-review", terminalCreatedMs: 2_001 },
  ]);
  hc.set(hc.read().map((entry) => ({ ...entry, name: undefined, state: "finished" })));
  f.store.phase(f.store.transaction(id)!, "done", "completed", "Done", null, null);
  assert.deepEqual(cleanupQueue(f).map(({ role, terminalCreatedMs }) => [role, terminalCreatedMs]), [["primary", 1_001], ["review", 2_001]]);
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f).length === 0, "finished reviewer was removed");
  assert.deepEqual(hc.commands().filter(([command]) => command !== "ls"), [["rm", "t1"], ["rm", "ta1"]]);
});

test("review admission during cleanup listing protects the instance", async (context) => {
  const { f, hc } = cleanupFixture(context);
  const old = await f.launch();
  // Use an independent running issue in the same fixture workspace.
  const intent = f.intent({ repository, object: { kind: "issue", number: 45 } }, "second-issue");
  await f.runtime.dispatch(intent, f.workflow);
  await f.runtime.processOnce();
  const current = f.store.transaction(intent.envelope!.transactionId)!;
  f.related = true;
  f.store.phase(f.store.transaction(old.id)!, "done", "completed", "Done", null, null);
  hc.direct("ls", { gated: true });
  await f.runtime.processOnce();
  await eventually(() => hc.commands().some(([command]) => command === "ls"), "cleanup listed the old terminal");
  // The fake logs command start before taking its gate. Wait until it consumes the gate directive.
  await eventually(() => !existsSync(`${hc.bin}.ls.json`), "the cleanup listing is paused");
  try {
    await f.runtime.bindReviewSession(current.transactionId, current, pr.object.number, "admitted-review", "t1");
    assert.deepEqual(select(f, "SELECT terminalCreatedMs FROM transaction_review_sessions"), [{ terminalCreatedMs: 1_001 }]);
  } finally { hc.release("ls"); }
  await eventually(() => cleanupQueue(f).length === 0, "the active binding caused cleanup to skip");
  assert.ok(hc.commands().every(([command]) => command === "ls"));
  assert.equal(hc.read().find(({ address }) => address === "t1")?.state, "live");
});

test("legacy review identity commits before kill and a concurrent bind is rejected", async (context) => {
  let stopAfterKill = true;
  const shutdown = new AbortController();
  const identifyGate = Promise.withResolvers<void>();
  const identificationStarted = Promise.withResolvers<void>();
  const { f, hc } = cleanupFixture(context, false, (runner) => ({ ...runner,
    async identify(...args) {
      const identity = await runner.identify!(...args);
      identificationStarted.resolve();
      await identifyGate.promise;
      return identity;
    },
    async cleanup(target, mode, options) {
      const result = await runner.cleanup!(target, mode, options);
      if (stopAfterKill && target.terminal === "ta1" && result.status === "killed") shutdown.abort();
      return shutdown.signal.aborted && stopAfterKill ? { status: "unavailable" } : result;
    },
  }));
  const old = await f.launch();
  const intent = f.intent({ repository, object: { kind: "issue", number: 45 } }, "second-issue");
  await f.runtime.dispatch(intent, f.workflow);
  await f.runtime.processOnce();
  const current = f.store.transaction(intent.envelope!.transactionId)!;
  f.related = true;
  f.store.bindReviewSession(f.store.transaction(old.id)!, "legacy-review", pr.object.number, "ta1");
  hc.set([...hc.read().map((entry) => entry.address === "t1" ? { ...entry, state: "finished" as const, name: undefined } : entry),
    { address: "ta1", name: "durable-review", cwd: f.folder, state: "live", created_ms: 2_001 }]);
  const pendingBind = f.runtime.bindReviewSession(current.transactionId, current, pr.object.number, "pending-review", "ta1");
  await identificationStarted.promise;
  f.store.phase(f.store.transaction(old.id)!, "done", "completed", "Done", null, null);
  hc.direct("kill", { gated: true });
  await f.runtime.processOnce(shutdown.signal);
  await eventually(() => hc.commands().some(([command]) => command === "kill"), "the fake kill was invoked");
  try {
    const [review] = cleanupQueue(f);
    assert.deepEqual([review.terminal, review.terminalName, review.terminalCreatedMs, review.attempts], ["ta1", "durable-review", 2_001, 0]);
    assert.equal(hc.read().find(({ address }) => address === "ta1")?.state, "live");
    await assert.rejects(f.runtime.bindReviewSession(current.transactionId, current, pr.object.number, "late-review", "ta1"), /terminal_cleanup_in_progress/);
    identifyGate.resolve();
    await assert.rejects(pendingBind, /terminal_cleanup_in_progress/);
  } finally { identifyGate.resolve(); hc.release("kill"); }
  await eventually(() => shutdown.signal.aborted, "simulated stop after Herdr changed the terminal to finished");
  assert.equal(cleanupQueue(f)[0].attempts, 0);
  stopAfterKill = false;
  f.reopen();
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f).length === 0, "the restarted runtime used the saved review identity");
  assert.deepEqual(hc.commands().filter(([command]) => command !== "ls"), [["rm", "t1"], ["kill", "ta1"], ["rm", "ta1"]]);
});

test("a review admission observed before cleanup still rejects after the terminal is removed", { timeout: 30_000 }, async (context) => {
  const observed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { f, hc } = cleanupFixture(context, false, (runner) => ({ ...runner,
    async identify(...args) {
      const identity = await runner.identify!(...args);
      assert.deepEqual(identity, { terminalName: "durable-review", createdMs: 2_001 });
      observed.resolve();
      await release.promise;
      return identity;
    },
  }));
  const old = await f.launch();
  const intent = f.intent({ repository, object: { kind: "issue", number: 45 } }, "second-issue");
  await f.runtime.dispatch(intent, f.workflow);
  await f.runtime.processOnce();
  const current = f.store.transaction(intent.envelope!.transactionId)!;
  f.related = true;
  f.store.bindReviewSession(f.store.transaction(old.id)!, "old-review", pr.object.number, "ta1");
  hc.set([...hc.read(), { address: "ta1", name: "durable-review", cwd: f.folder, state: "live", created_ms: 2_001 }]);
  const pending = f.runtime.bindReviewSession(current.transactionId, current, pr.object.number, "stale-review", "ta1");
  const rejected = assert.rejects(pending, { status: 409, message: "terminal_cleanup_in_progress" });
  try {
    await Promise.race([observed.promise, pending]);
    f.store.phase(f.store.transaction(old.id)!, "done", "completed", "Done", null, null);
    await f.runtime.processOnce();
    await eventually(() => cleanupQueue(f).every(({ attempts }) => attempts === 1), "cleanup finished sending both kills");
    f.advance(2_000);
    await f.runtime.processOnce();
    await eventually(() => cleanupQueue(f).length === 0, "cleanup settled both finished terminals");
    assert.deepEqual(hc.commands().filter(([, address]) => address === "ta1"), [["kill", "ta1"], ["rm", "ta1"]]);
  } finally { release.resolve(); }
  await rejected;
  assert.deepEqual(select(f, "SELECT * FROM transaction_review_sessions"), []);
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

test("waiting-human immediately releases its slot and closes the terminal before resuming the same session", async (context) => {
  const { f, hc } = cleanupFixture(context);
  const { id, token } = await f.launch();
  const tx = f.store.transaction(id)!;
  f.store.phase(tx, "waiting", "waiting-human", "Waiting for a human", tx.checkpoint, "blocked");
  assert.equal(f.store.lease(f.store.transaction(id)!)?.counts_slot, 0);
  assert.deepEqual(cleanupQueue(f).map(({ terminal, mode }) => [terminal, mode]), [[tx.terminal, "close"]]);
  assert.ok(existsSync(tx.workspace));
  assert.equal(worktreeQueue(f).length, 0);
  const post = await http(context, f);
  const heartbeat = await post("heartbeat", id, token, { requestId: "waiting-heartbeat" });
  assert.equal(heartbeat.body.directive, "shutdown");
  for (const scope of ["phase", "approvals", "subscriptions", "deliveries/ack"]) {
    assert.deepEqual(await post(scope, id, token, { requestId: `waiting-${scope}` }), notRunning);
  }
  await f.runtime.sweepOrphanTerminals();
  assert.equal(hc.read()[0].state, "finished");
  f.advance(2_000);
  await f.runtime.sweepOrphanTerminals();
  assert.deepEqual(hc.read(), []);
  const queued = await f.runtime.retryBlocked(id, f.store.transaction(id)!, "operator found the missing context");
  assert.equal(queued.status, "queued");
  await f.runtime.processOnce();
  assert.equal(f.store.transaction(id)?.piSession, tx.piSession);
  assert.equal(f.store.transaction(id)?.workspace, tx.workspace);
  assert.equal(f.launches[1].resume, true);
  assert.equal((await post("heartbeat", id, f.launches[1].token, { requestId: "resumed-heartbeat" })).body.directive, "continue");
});

test("cleanup timeouts and exceptions back off without delaying transaction ticks", { timeout: 8_000 }, async (context) => {
  let attempts = 0;
  const firstAttempt = Promise.withResolvers<{ status: "unavailable" }>();
  const f = fixture(context, false, (_, fallback) => ({ ...fallback, async cleanup() {
    attempts++;
    if (attempts === 1) return firstAttempt.promise;
    if (attempts === 2) throw new Error("fixture message that must stay private");
    return { status: "removed" };
  } }));
  const warn = context.mock.method(console, "warn", () => {});
  const { id } = await f.launch();
  const tx = f.store.transaction(id)!;
  f.store.phase(tx, "done", "completed", "Done", null, null);
  f.advance(3_600_000);
  f.bus.store.route(f.intent(issue, "cleanup-hour-two"));
  await f.runtime.processOnce();
  assert.equal(attempts, 1);
  f.advance(3_600_000);
  f.bus.store.route(f.intent(issue, "cleanup-hour-three"));
  await f.runtime.processOnce();
  assert.equal(select(f, "SELECT * FROM bucket_entry_outbox WHERE json_extract(payload, '$.category') = 'route' AND ready = 1").length, 2,
    "runtime processing continued with cleanup pending");
  assert.equal(attempts, 1);
  firstAttempt.resolve({ status: "unavailable" });
  await eventually(() => cleanupQueue(f)[0]?.attempts === 1, "unavailable cleanup was rescheduled");
  assert.equal(cleanupQueue(f)[0].next_attempt_at, f.now + 2_000);
  f.advance(1_999);
  await f.runtime.processOnce();
  assert.equal(attempts, 1);
  f.advance(1);
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f)[0]?.attempts === 2, "thrown error was rescheduled");
  assert.equal(cleanupQueue(f)[0].next_attempt_at, f.now + 4_000);
  assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args), [
    ["durable_runner_cleanup_unavailable", { mode: "close", attempt: 1, delayMs: 2_000 }],
    ["durable_runner_cleanup_unavailable", { mode: "close", attempt: 2, delayMs: 4_000 }],
  ]);
  f.advance(4_000);
  await f.runtime.processOnce();
  await eventually(() => cleanupQueue(f).length === 0, "cleanup succeeded after the backoff");
  assert.equal(f.store.transaction(id)?.status, "completed");
});

test("runner child obeys shutdown directives and stale capabilities", { timeout: 65_000 }, async (context) => {
  const cases: { name: string; status: number | null; body: string; exits: boolean;
    ignoreTerm?: boolean; hold?: "timeout" | "body"; invalidGrace?: boolean }[] = [
    { name: "completed", status: 200, body: '{"status":"completed","leaseUntil":null,"version":2,"phase":"done"}', exits: true },
    { name: "revoked", status: 401, body: '{"error":"invalid_capability"}', exits: true },
    { name: "ignores SIGTERM", status: 200, body: '{"status":"completed"}', exits: true, ignoreTerm: true },
    { name: "waiting approval", status: 200, body: '{"status":"waiting-approval","directive":"shutdown"}', exits: true },
    { name: "waiting external", status: 200, body: '{"status":"waiting-external","directive":"shutdown"}', exits: true },
    { name: "waiting human", status: 200, body: '{"status":"waiting-human","directive":"shutdown"}', exits: true },
    { name: "cancelled", status: 200, body: '{"status":"cancelled","directive":"shutdown"}', exits: true },
    { name: "lease unavailable", status: 409, body: '{"error":"lease_unavailable"}', exits: true },
    { name: "continue", status: 200, body: '{"status":"running","directive":"continue"}', exits: false },
    { name: "server error", status: 500, body: '{"status":"completed"}', exits: false },
    { name: "invalid JSON", status: 200, body: '{', exits: false },
    { name: "other unauthorized error", status: 401, body: '{"error":"other"}', exits: false },
    { name: "network error", status: null, body: "", exits: false },
    { name: "heartbeat request times out", status: 500, body: '{}', exits: false, hold: "timeout" },
    { name: "response body resolves as Pi exits", status: 200, body: '{"status":"completed"}', exits: true, hold: "body" },
    { name: "invalid grace defaults and external signals do not repeat SIGTERM", status: 200, body: '{"status":"completed"}',
      exits: true, ignoreTerm: true, invalidGrace: true },
  ];
  for (const { name, status, body, exits, ignoreTerm = false, hold, invalidGrace = false } of cases) {
    await context.test(name, { timeout: 20_000 }, async (child) => {
      const folder = mkdtempSync(join(tmpdir(), "runner-child-"));
      const piBin = join(folder, "fake-pi");
      const handoff = join(folder, "launch.json");
      let requests = 0;
      let timedOut = false;
      const bodyPending = Promise.withResolvers<() => void>();
      const ready = Promise.withResolvers<void>();
      const server = createServer(async (request, response) => {
        request.resume();
        await ready.promise;
        if (request.url !== "/v1/callbacks/heartbeat") {
          response.writeHead(404).end();
          return;
        }
        requests++;
        if (hold === "timeout" && requests === 1) {
          response.once("close", () => { timedOut = !response.writableEnded; });
          return;
        }
        if (hold === "body" && requests === 1) {
          response.writeHead(200, { "content-type": "application/json" }).flushHeaders();
          response.write('{');
          bodyPending.resolve(() => response.end('"status":"completed"}'));
          return;
        }
        if (status === null) request.socket.destroy();
        else response.writeHead(status, { "content-type": "application/json" }).end(body);
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      writeFileSync(piBin, `#!/usr/bin/env node
process.on('SIGTERM', function onTerm() {
  require('node:fs').writeSync(1, 'term\\n');
  if (${Boolean(ignoreTerm)}) return;
  process.off('SIGTERM', onTerm);
  process.kill(process.pid, 'SIGTERM');
});
process.on('SIGUSR1', () => {
  require('node:fs').writeSync(1, 'natural exit\\n');
  process.exit(23);
});
console.log('ready ' + process.pid);
setInterval(() => {}, 1000);
`, { mode: 0o700 });
      writeFileSync(handoff, JSON.stringify({ token: "fake", callbackUrl: `http://127.0.0.1:${address.port}`, heartbeatSeconds: 0.05,
        transactionId: "test", sessionId: "session", generation: 1, role: "execution", directory: folder, piSession: "pi-session",
        workspace: folder, resume: false, skill: "test-skill", input: {}, ghProfile: "test", secretNames: [], piBin,
      }), { mode: 0o600 });
      const launcher = fileURLToPath(new URL("./durable_runner_child.ts", import.meta.url));
      const wrapper = spawn(process.execPath, [launcher, handoff], { cwd: folder, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, DURABLE_EXIT_GRACE_MS: invalidGrace ? "-100" : "100" } });
      const closed = once(wrapper, "close");
      let stdout = "";
      let stderr = "";
      wrapper.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
        if (/^ready \d+\n/.test(stdout)) ready.resolve();
      });
      wrapper.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.after(async () => {
        ready.resolve();
        if (wrapper.exitCode === null && wrapper.signalCode === null) {
          wrapper.kill("SIGKILL");
          const pid = Number(/^ready (\d+)\n/.exec(stdout)?.[1]);
          if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ }
        }
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await closed;
        rmSync(folder, { force: true, recursive: true });
      });
      if (hold === "body") {
        const finishBody = await bodyPending.promise;
        const pid = Number(/^ready (\d+)\n/.exec(stdout)?.[1]);
        process.kill(pid, "SIGUSR1");
        await eventually(() => {
          if (!stdout.includes("natural exit\n")) return false;
          try {
            process.kill(pid, 0);
            return false;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            return true;
          }
        }, "fake Pi exited and was reaped");
        finishBody();
        assert.deepEqual(await closed, [23, null], stderr);
        assert.match(stdout, /^ready \d+\nnatural exit\n$/);
      } else if (exits) {
        if (invalidGrace) {
          await eventually(() => stdout.includes("term\n"), "clean shutdown sent SIGTERM");
          const startedAt = performance.now();
          await delay(200);
          assert.equal(wrapper.exitCode, null);
          assert.ok(wrapper.kill("SIGTERM"));
          assert.deepEqual(await closed, [0, null], stderr);
          assert.ok(performance.now() - startedAt >= 4_500, "invalid grace used the five-second default");
        } else assert.deepEqual(await closed, [0, null], stderr);
        assert.match(stdout, /^ready \d+\nterm\n$/);
        assert.equal(requests, 1);
      } else {
        await eventually(() => requests >= 3, "worker continued heartbeating");
        if (hold === "timeout") assert.equal(timedOut, true);
        assert.equal(wrapper.exitCode, null);
        assert.match(stdout, /^ready \d+\n$/);
        process.kill(Number(/^ready (\d+)\n/.exec(stdout)?.[1]), "SIGUSR1");
        assert.deepEqual(await closed, [23, null], stderr);
      }
    });
  }
});

test("Lead handoffs present once, reuse the stored body across restart, and always keep code-owned controls", async (context) => {
  const discord = fakeDiscord();
  const f = fixture(context);
  const { id } = await f.launch();
  f.config.global.discordPresentation.mode = "channel";
  const tx = f.store.transaction(id)!;
  const rendered: { notice: Record<string, unknown>; payload: string; content: string }[] = [];
  const capture = (message: Parameters<DiscordPresentationPort["send"]>[1]) => rendered.push({
    notice: message.card!.notice as unknown as Record<string, unknown>,
    payload: JSON.stringify(renderNoticePayload(message)), content: message.content });
  const port: DiscordPresentationPort = {
    ...discord.port,
    async send(channel, message, nonce, signal) { capture(message); return discord.port.send(channel, message, nonce, signal); },
    async edit(channel, id, message, signal) { capture(message); return discord.port.edit(channel, id, message, signal); },
  };
  const item = (key: string, handoff: Handoff = handoffFixture) => ({ handoffKey: key, transactionId: id, phase: tx.phase,
    status: tx.status, version: tx.version, generation: tx.generation, handoff, created_at: f.now, presented_at: null });
  const narrative = "范围没有扩大，可以按原方案推进。\n\n- 已核对在线对象\n- 待你确认是否合并";
  const asked: string[] = [];
  const presenter = (answer: () => Promise<string | undefined>) => async (input: { key: string }) => {
    asked.push(input.key);
    return answer();
  };

  await createDurablePresentation(f.store, f.config, port, () => [], presenter(async () => narrative)).handoff!(tx, item("first"));
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0]!.notice.presentedBody, narrative);
  const payload = JSON.parse(rendered[0]!.payload) as { components: { components: ({ type?: number; content?: string; components?: { label?: string }[] })[] }[] };
  assert.match(payload.components[0]!.components.flatMap((part) => part.content ? [part.content] : []).join("\n"), /范围没有扩大/);
  const buttons = payload.components[0]!.components.filter((part) => part.type === 1).flatMap((part) => part.components ?? []).map(({ label }) => label);
  assert.deepEqual(buttons, ["技术详情"], "the model cannot add controls");
  assert.match(rendered[0]!.content, /^仅知会/, "the ledger summary stays deterministic");

  // The same handoff under another key reuses the stored body instead of asking again.
  f.reopen();
  await createDurablePresentation(f.store, f.config, port, () => [], presenter(async () => assert.fail("cached body must be reused"))).handoff!(tx, item("second"));
  assert.equal(asked.length, 1);

  // A failing presenter never blocks the deterministic card.
  const failing = [
    async (): Promise<string | undefined> => { throw new DOMException("presenter timeout", "TimeoutError"); },
    async (): Promise<string | undefined> => undefined,
  ];
  for (const [index, answer] of failing.entries()) {
    await createDurablePresentation(f.store, f.config, port, () => [], presenter(answer))
      .handoff!(tx, item(`fallback-${index}`, { ...handoffFixture, summary: `回退 ${index}` }));
  }
  const fallbackEntry = rendered.find(({ notice }) => notice.handoffKey === "fallback-1")!;
  const fallback = JSON.parse(fallbackEntry.payload) as { components: { components: { content?: string }[] }[] };
  const fallbackText = fallback.components[0]!.components.flatMap((part) => part.content ? [part.content] : []).join("\n");
  assert.match(fallbackText, /回退 1/);
  assert.match(fallbackText, /\*\*关键证据\*\*\n- \[原始记录\]\(<https:\/\/example\.test\/report>\) · 可复核数据/);
  assert.equal(fallbackEntry.notice.presentedBody, undefined);
});

test("approval cards keep their draft, buttons and links immutable when a narrative is presented", async (context) => {
  const discord = fakeDiscord();
  const f = fixture(context);
  f.config.global.discordPresentation.mode = "channel";
  const tx = f.store.admit(f.intent(), f.folder);
  const draft = { targetRepository: "sandbox/target", draftHash: "b".repeat(64),
    draft: { title: "新建工单", body: "正文第一行\n正文第二行", labels: ["type:tooling"] } };
  const approval = f.store.openApproval(tx, "draft-approval", "issue-create", "创建这个 Issue 吗？", f.workflow.approval.approverGroup,
    issueState, { summary: "草案已就绪", question: "创建这个 Issue 吗？", evidence: [{ label: "记录", url: "https://example.test/draft" }],
      options: [{ id: "create", label: "创建", recommended: true }] }, draft);
  const sent: Parameters<DiscordPresentationPort["send"]>[1][] = [];
  const port: DiscordPresentationPort = { ...discord.port, async send(channel, message, nonce, signal) {
    sent.push(message);
    return discord.port.send(channel, message, nonce, signal);
  }};
  await createDurablePresentation(f.store, f.config, port, () => []).approval!(tx, f.store.approval(approval.approvalId)!);
  const plainMessage = sent[0]!;
  const presentedMessage = { ...plainMessage, card: { ...plainMessage.card!,
    notice: { ...plainMessage.card!.notice, presentedBody: "草案已就绪，请你确认后创建。\n\n- 目标仓库与标题已核对" } } };
  const parse = (message: Parameters<DiscordPresentationPort["send"]>[1]) =>
    JSON.parse(JSON.stringify(renderNoticePayload(message))) as { components: { components: ({ content?: string; type: number; components?: { label?: string }[] })[] }[] };
  const controls = (payload: ReturnType<typeof parse>) => payload.components[0]!.components
    .filter((part) => part.type !== 10)
    .map((part) => ({ ...part, labels: part.components?.map(({ label }) => label) }));
  const body = (payload: ReturnType<typeof parse>) => payload.components[0]!.components
    .flatMap((part) => part.content !== undefined ? [part.content] : []).join("\n");
  const plain = parse(plainMessage);
  const presented = parse(presentedMessage);
  assert.deepEqual(controls(presented), controls(plain), "buttons, draft preview and object link stay code-owned");
  assert.deepEqual(controls(plain).flatMap((part) => part.labels ?? []).filter(Boolean), ["创建", "附意见回复…", "技术详情"]);
  assert.match(body(presented), /草案已就绪，请你确认后创建。/);
  assert.match(body(presented), /\*\*草案预览\*\*[\s\S]*正文第一行[\s\S]*正文第二行/);
  assert.match(body(plain), /草案已就绪[\s\S]*正文第一行[\s\S]*正文第二行/);
  assert.doesNotMatch(body(plain), /草案已就绪，请你确认后创建。/);
  assert.match(body(plain), /\*\*草案预览\*\*\n目标仓库[\s\S]*正文第一行[\s\S]*正文第二行/);
});

test("handoff presentations persist idempotently and upgrade an older database", async (context) => {
  const f = fixture(context);
  await f.launch();
  const columns = () => select(f, "PRAGMA table_info(handoff_presentations)").map(({ name, type }) => [name, type]);
  assert.deepEqual(columns(), [["cache_key", "TEXT"], ["body", "TEXT"], ["created_at", "INTEGER"]]);
  assert.equal(f.store.getPresentedHandoff("missing"), undefined);
  f.store.savePresentedHandoff("cache-key", "第一版");
  f.store.savePresentedHandoff("cache-key", "第二版");
  assert.equal(f.store.getPresentedHandoff("cache-key"), "第二版");
  f.store.events.db.exec("DROP TABLE handoff_presentations");
  for (let pass = 0; pass < 2; pass++) {
    f.reopen();
    assert.deepEqual(columns(), [["cache_key", "TEXT"], ["body", "TEXT"], ["created_at", "INTEGER"]]);
    assert.equal(select(f, "SELECT strict FROM pragma_table_list WHERE name = 'handoff_presentations'")[0].strict, 1);
  }
  assert.equal(f.store.getPresentedHandoff("cache-key"), undefined);
});

test("follow-up projection keeps two thousand Chinese characters of Lead context", () => {
  const summary = ("结论先行，随后是判断依据。\n".repeat(160)).slice(0, 1_999);
  const handoff: Handoff = { summary, headline: "范围确认", nextStep: "按原方案推进",
    evidence: [{ label: "记录", url: "https://example.test/report", detail: "界".repeat(400) }] };
  const projected = projectHandoffContext(handoff, []);
  assert.equal(projected.summary, handoff.summary);
  assert.equal([...projected.summary].length, 1_999);
  assert.equal(projected.headline, "范围确认");
  assert.equal(projected.nextStep, "按原方案推进");
  assert.equal(projected.evidence?.[0]?.detail, "界".repeat(400), "1,200 UTF-8 bytes stay whole");
  assert.equal(projected.evidence?.[0]?.url, "https://example.test/report");
  const bounded = projectHandoffContext({ summary: "说明。".repeat(2_000), evidence: Array.from({ length: 10 }, (_, index) => ({
    label: `记录 ${index}`, url: `https://example.test/${index}`, detail: "细".repeat(400) })) }, []);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded).replaceAll("<", "\\u003c")) <= 16 * 1024);
  assert.ok((bounded.evidence?.length ?? 0) > 0);
});

test("presentation follows changed titles and actions, skips failed consultations, and clears resolved blocker copy", async t => {
  const f = fixture(t);
  const { id } = await f.launch();
  const tx = f.store.transaction(id)!;
  const handoff = { summary: "原始交接说明。" };
  const calls: [string | undefined, string | undefined][] = [];
  const discord = fakeDiscord();
  const edits: ReturnType<typeof renderNoticePayload>[] = [];
  const view = createDurablePresentation(f.store, f.config, { ...discord.port, async edit(_channel, _id, message) {
    edits.push(renderNoticePayload(message, true));
  } }, () => [], async ({ title, action }) => { calls.push([title, action]); return "等待人工恢复。"; });
  f.issue = consultIssueState;
  const consult = f.intent().envelope;
  const review = f.intent(pr).envelope;
  assert.ok(consult && review);
  const run = (key: string, title: string, envelope: typeof tx.envelope, phase = "完成") => view.handoff!({ ...tx, objectTitle: title, envelope }, { handoffKey: key, transactionId: id, phase, status: "completed", version: tx.version,
    generation: tx.generation, handoff, created_at: f.now, presented_at: null });
  await run("title-a", "原始标题", consult);
  await run("title-b", "更新标题", consult);
  await run("action-c", "更新标题", review);
  await run("failed-consult", "更新标题", consult, "咨询失败");
  assert.deepEqual(calls, [["原始标题", "CONSULT"], ["更新标题", "CONSULT"], ["更新标题", "REVIEW"]]);

  f.store.phase(tx, "需要确认", "waiting-human", handoff.summary, tx.checkpoint, "side_effect_unknown", handoff);
  await view.blocker(f.store.transaction(id)!);
  const slot = f.store.listOpenPresentationSlots("parent-channel").find(row => JSON.parse(row.last_notice_json).kind === "blocker")!;
  assert.equal(JSON.parse(slot.last_notice_json).presentedBody, "等待人工恢复。");
  await view.resolveBlocker!(slot);
  assert.match(JSON.stringify(edits.at(-1)), /阻塞已恢复/);
  assert.doesNotMatch(JSON.stringify(edits.at(-1)), /等待人工恢复/);
  assert.equal(JSON.parse(f.store.getPresentationSlot(slot.slot_key)!.last_notice_json).presentedBody, undefined);
});

test("editing the same approval draft invalidates its cached narrative", async t => {
  const f = fixture(t);
  const discord = fakeDiscord();
  const tx = f.store.admit(f.intent(), f.folder);
  const initial = f.store.openApproval(tx, "draft-cache", "issue-create", "创建新 Issue 吗？", f.workflow.approval.approverGroup,
    issueState, { summary: "请核对草案。" }, { targetRepository: repository.fullName, draftHash: "b".repeat(64), draft: { title: "草案", body: "甲" } });
  const approval = f.store.approval(initial.approvalId)!;
  const calls: string[] = [];
  const view = createDurablePresentation(f.store, f.config, discord.port, () => [], async ({ key }) => {
    calls.push(key);
    return `审批说明 ${calls.length}。`;
  });
  let inbox = "";
  await handleInboxCommandInteraction(f.store, f.config, { commandName: "inbox", guildId: guild, user: actor,
    reply: async (payload: unknown) => { inbox = JSON.stringify(payload); },
  } as unknown as Parameters<typeof handleInboxCommandInteraction>[2], () => [], "http://localhost/");
  assert.match(inbox, /新 Issue 草案待审批，新 Issue 尚未创建。.*查看来源 Issue #12/);

  await view.approval(tx, approval);
  const binding = approval.binding!;
  const draft = binding.issue!;
  await view.approval(tx, { ...approval, version: approval.version + 1, binding: { ...binding, issue: { ...draft, draft: { ...draft.draft, body: "乙" } } } });
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0], calls[1]);
  assert.equal(f.store.getPresentedHandoff(calls[1]), "审批说明 2。");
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
  const { id, token } = await f.launch(pr);
  const post = await http(context, f);
  const { body } = await post("approvals", id, token, { requestId: "approval", scope: "pr-review", question: "Accept?" });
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
