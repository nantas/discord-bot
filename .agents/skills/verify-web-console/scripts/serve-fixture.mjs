#!/usr/bin/env node
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DurableStore } from "../../../../durable_store.ts";
import { stableKey } from "../../../../event_router.ts";
import { EventStore } from "../../../../event_store.ts";
import { startWebConsole } from "../../../../web/server.ts";
import { renderWebConsolePage } from "../../../../web/ui.ts";

const hour = "2026-01-01T03:00:00Z";
const time = Date.parse("2026-01-01T03:45:00Z");
const fakeSecret = "verify-web-console-synthetic-secret";
const guild = "100000000000000001";
const channel = "100000000000000002";
const message = "100000000000000003";
// Beijing 8-window boundary from bucket_schedule.ts: 08:00 Asia/Shanghai on 2026-01-01.
// The console lists this UTC window key as-is and does not render the Beijing label.
const dialogueHour = "2026-01-01T00:00:00Z";
const dialogueChannel = "100000000000000010";
const dialogueScope = "fixture-dialogue-scope";
const iso = (ms) => new Date(ms).toISOString();
// Committed v2 projection fixtures: three work identities, three effect settlements, one parked gate.
const v2Works = {
  active: { workId: "work-active", repository: "fixture/console", target: "pull_request:42",
    anchorTaskId: "100", childConversationId: "5" },
  gate: { workId: "work-gate", repository: "fixture/hands", target: null,
    anchorTaskId: "101", childConversationId: "6" },
  handoff: { workId: "work-handoff", repository: "fixture/console", target: "issue:31",
    anchorTaskId: "102", childConversationId: "7" },
};
const v2Gate = { gateId: "f".repeat(64), taskId: "103", entry: "ask_operator",
  payloadHash: "d".repeat(64), expectedSha: "e".repeat(40) };
const v2Hostile = "<img src=x onerror=alert(1)>";
const v2LocalPath = "/Users/example/fixture/demo.txt";
const v2SleepUntil = time + 600_000;

function seedEvents(stateDir) {
  const events = new EventStore(join(stateDir, "events.sqlite3"), "verify-web-console", () => time);
  try {
    let now = time;
    const store = new DurableStore(events, { now: () => now });
    const ref = { repository: { id: 41, fullName: "fixture/console" },
      object: { kind: "pull_request", number: 42, headSha: "a".repeat(40) } };
    const triggers = [
      ["openpr01", "pull_request", "opened", "独立审查", "running", "Initial review recorded."],
      ["comment2", "issue_comment", "created", "等待确认", "waiting-human", "Review comment needs a scope decision."],
      ["closepr3", "pull_request", "closed", "收尾", "completed", "Closed PR reconciled."],
    ];
    const entries = triggers.map(([id, name, action, phase, status, summary], index) => {
      now = time + index * 1000;
      const event = { deliveryId: `delivery-${id}`, eventKey: `event-${id}`, name, action };
      const pointer = { ...ref, deliveryId: event.deliveryId, event: name, action, receivedAt: new Date(now).toISOString(),
        ...(name === "issue_comment" ? { commentId: 77 } : {}),
        ...(action === "closed" ? { closedAt: new Date(now).toISOString(), merged: false } : {}) };
      const requestId = `dispatch-${id}`;
      const decision = { action: "REVIEW", description: `Verify ${name}.${action}`, route: { configRevision: "fixture-v1" } };
      const state = { kind: "pull_request", state: action === "closed" ? "closed" : "open", draft: false,
        merged: false, headSha: ref.object.headSha, updatedAt: pointer.receivedAt };
      const transactionId = `${id}-fixture`;
      const intent = { requestId, ref, event, decision, state, pointer,
        envelope: { ...decision, version: 1, transactionId, requestId, repository: ref.repository.fullName, object: ref.object,
          event, role: "review", authorization: { source: "repository-policy", evidenceRef: "fixture-policy" } } };
      const workspace = join(stateDir, "worktree");
      mkdirSync(workspace, { recursive: true });
      const tx = store.admit(intent, workspace);
      store.phase(tx, phase, status, summary, null, index === 1 ? "Confirm comment scope" : null);
      events.db.prepare("UPDATE transactions SET generation = ?, terminal = ?, terminalName = ? WHERE transactionId = ?")
        .run(index + 1, `verify/web-${id}`, `Worker ${index + 1}`, transactionId);
      events.route(intent);
      events.finishRoute(requestId, "complete");
      events.commitPage(index, [{ ...pointer, sequence: index + 1 }]);
      return { tx, event, pointer, state };
    });
    const [{ tx: initial }, { tx, event, pointer, state }] = entries;
    events.subscribe({ ...initial, ...ref, requestId: "subscribe-comment", replayAfter: 1,
      eventActions: [{ event: "issue_comment", actions: ["created"] }] });
    const subscription = events.pendingReplays()[0];
    events.finishReplay(subscription);
    events.deliver(subscription, ref, state, event, pointer, 2);
    events.ackDelivery(events.pendingDeliveries()[0]);
    for (const [index, row] of events.pendingEvents(0, 3).entries()) {
      events.finish(row, "processed", index === 1 ? "subscribed" : "unsubscribed", entries[index].event, entries[index].state);
    }
    events.acknowledge(3);

    // A replied approval followed by a pending one gives the Phase timeline approval and audit context.
    now = time + 3000;
    let comment = store.transaction(tx.transactionId);
    const replied = store.openApproval(comment, "approval-comment-1", "pr-review", "Confirm the review scope", "maintainers",
      comment.observed);
    store.recordDecision(store.approval(replied.approvalId), { decision: "reply", actor: "fixture-approver", channel: "discord",
      evidence: "fixture-evidence", reason: "Scope confirmed for the review." }, iso(time + 3000));
    comment = store.transaction(tx.transactionId);
    store.consume(comment, store.approval(replied.approvalId));
    comment = store.transaction(tx.transactionId);
    const pending = store.openApproval(comment, "approval-comment-2", "work", "Confirm comment scope", "maintainers", comment.observed);

    // The hour's persisted ledger checkpoint is taken before the queued admission: two entries on the first screen.
    const persistedLedger = store.ledger();

    // A fourth transaction waits for a slot so the queue filter and queue metadata render.
    const queueRef = { repository: { id: 43, fullName: "fixture/queue" },
      object: { kind: "pull_request", number: 7, headSha: "b".repeat(40) } };
    const queuePointer = { ...queueRef, deliveryId: "delivery-queue4", event: "pull_request", action: "synchronize",
      receivedAt: iso(time) };
    const queueIntent = { requestId: "dispatch-queue4", ref: queueRef,
      event: { deliveryId: "delivery-queue4", eventKey: "event-queue4", name: "pull_request", action: "synchronize" },
      decision: { action: "REVIEW", description: "Verify pull_request.synchronize.", route: { configRevision: "fixture-v1" } },
      state: { kind: "pull_request", state: "open", draft: false, merged: false, headSha: queueRef.object.headSha, updatedAt: iso(time) },
      pointer: queuePointer,
      envelope: { action: "REVIEW", description: "Verify pull_request.synchronize.", version: 1, transactionId: "queue4-fixture", requestId: "dispatch-queue4",
        repository: queueRef.repository.fullName, object: queueRef.object,
        event: { deliveryId: "delivery-queue4", eventKey: "event-queue4", name: "pull_request", action: "synchronize" },
        role: "review", authorization: { source: "repository-policy", evidenceRef: "fixture-policy" } } };
    now = time + 5000;
    store.admit(queueIntent, join(stateDir, "worktree-queue"));
    events.db.prepare("UPDATE transactions SET queue_position = 2, queue_block_reason = 'slots_full' WHERE transactionId = ?")
      .run("queue4-fixture");
    const liveLedger = store.ledger();

    // Live leases drive the execution slot stat, the stalled badge and the slot holder table.
    const lease = events.db.prepare(`INSERT INTO transaction_leases (transactionId, owner, generation, lease_until, heartbeat_at, counts_slot)
      VALUES (?, 'fixture-runner', ?, ?, ?, 1)`);
    lease.run(tx.transactionId, 2, time + 300_000, time);
    lease.run(initial.transactionId, 1, time + 300_000, time);
    const herdr = { hcState: "live", hcStatus: "done", hcTurn: "3", hcActiveChildren: 0, hcFinishedChildren: ["fixture-child"],
      hcObservedAt: time, lastProgressAt: time - 60_000, stalledSince: time - 120_000, stallReason: "runner_unclosed_turn" };
    events.db.prepare(`UPDATE transactions SET hc_state = ?, hc_status = ?, hc_turn = ?, hc_active_children = ?,
      hc_finished_children = ?, hc_observed_at = ?, last_progress_at = ?, stalled_since = ?, stall_reason = ? WHERE transactionId = ?`)
      .run(herdr.hcState, herdr.hcStatus, herdr.hcTurn, herdr.hcActiveChildren, JSON.stringify(herdr.hcFinishedChildren),
        herdr.hcObservedAt, herdr.lastProgressAt, herdr.stalledSince, herdr.stallReason, tx.transactionId);

    // Two runner generations for one transaction so the session history table renders.
    const session = events.db.prepare(`INSERT INTO transaction_sessions (launch_key, transactionId, generation, role, sessionId, piSession,
      terminal, terminalName, started_at, closed_at, close_reason) VALUES (?, ?, ?, 'execution', ?, ?, ?, ?, ?, ?, ?)`);
    session.run("verify-generation-1", tx.transactionId, 1, "session-old", "pi-session-old", "verify/web-old", "durable-old",
      time - 30_000, time - 20_000, "runner_exited");
    session.run("verify-generation-2", tx.transactionId, 2, tx.sessionId, tx.piSession, "verify/web-comment2", "durable-current",
      time - 10_000, null, null);

    // The acknowledged delivery keeps the recorded ACK; a stale and a pending delivery show the other ACK states.
    const deliveryPayload = events.db.prepare("SELECT payload FROM event_deliveries WHERE receipt IS NOT NULL LIMIT 1").get().payload;
    const delivery = events.db.prepare(`INSERT INTO event_deliveries (deliveryRequestId, transactionId, eventKey, payload, ordering,
      receipt, stale, created_at, updated_at, acked_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)`);
    delivery.run("delivery-stale-comment", "closepr3-fixture", event.eventKey, deliveryPayload, 1, 1, iso(time), iso(time));
    delivery.run("delivery-pending-comment", "queue4-fixture", event.eventKey, deliveryPayload, 0, 0, iso(time), iso(time));

    const sessionDir = join(stateDir, "worker-sessions", stableKey("worker-session", tx.transactionId));
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const transcript = [
      { type: "session", id: tx.piSession, cwd: tx.workspace, timestamp: hour },
      { type: "message", message: { role: "user", content: "Check the comment scope." } },
      { type: "message", message: { role: "assistant", content: [
        { type: "toolCall", id: "fixture-tool", name: "read", arguments: { path: "review.md" } },
      ] } },
      { type: "message", message: { role: "toolResult", toolCallId: "fixture-tool", toolName: "read", content: "Scope reviewed." } },
      { type: "message", message: { role: "assistant", content: "Worker found one scope question." } },
    ];
    writeFileSync(join(sessionDir, `${tx.piSession}.jsonl`), transcript.map((record) => JSON.stringify(record) + "\n").join(""));
    events.db.prepare(`INSERT INTO transaction_effects (key, transactionId, kind, target, receipt, created_at, message_summary)
      VALUES ('verify-discord', ?, 'discord-send', ?, ?, ?, 'Discord review update')`).run(tx.transactionId, channel, message, time + 6000);
    events.db.prepare("INSERT INTO discord_message_mappings (key, channel_id, message_id) VALUES ('verify-discord', ?, ?)").run(channel, message);
    events.db.prepare(`INSERT INTO callback_receipts VALUES (?, 'verify-callback', 'fixture-digest', 'review', ?, 2, ?, ?)`)
      .run(tx.transactionId, tx.sessionId, JSON.stringify({ phase: "等待确认", status: "waiting-human",
        summary: `Worker callback ${fakeSecret}`, output: "spreadsheet-column-".repeat(75) }), time + 6001);
    const heartbeat = events.db.prepare("INSERT INTO callback_receipts VALUES (?, ?, 'fixture-digest', 'review', ?, 1, ?, ?)");
    for (let index = 1; index <= 40; index++) {
      heartbeat.run(initial.transactionId, `verify-heartbeat-${index}`, initial.sessionId,
        JSON.stringify({ leaseUntil: time + index + 60_000, version: 1, phase: "独立审查", status: "running" }), time + index);
    }
    events.db.prepare("INSERT INTO hourly_buckets VALUES (?, ?, ?, ?)").run(hour, 2, persistedLedger.version, time);
    events.db.prepare("INSERT INTO hourly_buckets VALUES (?, 3, 0, ?)").run("2026-01-01T02:00:00Z", time - 3600_000);
    events.db.prepare(`INSERT INTO dialogue_buckets (guild_id, parent_channel_id, scope_hash, utc_hour, conversation_id,
      allowed_repos_json, created_at, updated_at) VALUES (?, ?, ?, ?, 4, ?, ?, ?)`)
      .run(guild, dialogueChannel, dialogueScope, dialogueHour, '["fixture/console"]', time, time);
    events.queueBucketEntry({ key: "verify-ledger-only", category: "route", transactionId: null,
      eventTime: "2026-01-01T01:40:00Z", text: "Ledger-only routing decision.", repository: ref.repository.fullName,
      objectKind: ref.object.kind, objectNumber: ref.object.number });

    // Committed v2 facts. The console rebuilds works, waits, and effects from these base rows only.
    store.registerWorkIndex({ workId: v2Works.active.workId, repository: v2Works.active.repository,
      target: v2Works.active.target, anchorTaskId: v2Works.active.anchorTaskId,
      childConversationId: v2Works.active.childConversationId, discordScopeId: "scope-fixture" });
    store.registerWorkIndex({ workId: v2Works.gate.workId, repository: v2Works.gate.repository,
      target: v2Works.gate.target, anchorTaskId: v2Works.gate.anchorTaskId,
      childConversationId: v2Works.gate.childConversationId, discordScopeId: "scope-fixture" });
    store.registerWorkIndex({ workId: v2Works.handoff.workId, repository: v2Works.handoff.repository,
      target: v2Works.handoff.target, anchorTaskId: v2Works.handoff.anchorTaskId,
      childConversationId: v2Works.handoff.childConversationId, discordScopeId: "scope-fixture",
      disposition: "handed_off" });
    store.beginWorkEffect({ effectId: "effect-open", workId: v2Works.active.workId, intent: "issue.create",
      canonicalPayloadSummary: `Draft issue for ${v2Works.active.repository}` });
    store.beginWorkEffect({ effectId: "effect-unknown", workId: v2Works.gate.workId, intent: "review.publish",
      canonicalPayloadSummary: `Review body ${v2Hostile} ${v2LocalPath}`, approvalRef: v2Gate.payloadHash });
    store.markWorkEffectUnknown("effect-unknown");
    store.beginWorkEffect({ effectId: "effect-receipt", workId: v2Works.handoff.workId, intent: "discord.send",
      canonicalPayloadSummary: "Handoff message" });
    store.markWorkEffectUnknown("effect-receipt");
    store.recordWorkEffectReceipt("effect-receipt", `discord:${guild}/${channel}/${message}`);
    events.db.exec(`CREATE TABLE IF NOT EXISTS v2_pending_gates (
      gate_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, task_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
      expected_sha TEXT, entry TEXT NOT NULL) STRICT;`);
    events.db.prepare(`INSERT INTO v2_pending_gates (gate_id, work_id, task_id, payload_hash, expected_sha, entry)
      VALUES (?, ?, ?, ?, ?, ?)`).run(v2Gate.gateId, v2Works.gate.workId, v2Gate.taskId,
        v2Gate.payloadHash, v2Gate.expectedSha, v2Gate.entry);
    // The manifest is the oracle for values the product derives, such as hashed approval IDs and ledger versions.
    return { persistedLedger, manifest: {
      approvals: {
        replied: { approvalId: replied.approvalId, scope: "pr-review", approverGroup: "maintainers" },
        pending: { approvalId: pending.approvalId, scope: "work", approverGroup: "maintainers", question: "Confirm comment scope" },
        audit: { approvalId: replied.approvalId, outcome: "accepted", decision: "reply", evidence: "fixture-evidence" },
      },
      herdr,
      v2: {
        works: [
          { workId: v2Works.active.workId, lifecycle: "active", repository: v2Works.active.repository, target: v2Works.active.target },
          { workId: v2Works.gate.workId, lifecycle: "waiting-gate", repository: v2Works.gate.repository, target: v2Works.gate.target },
          { workId: v2Works.handoff.workId, lifecycle: "handed_off", repository: v2Works.handoff.repository, target: v2Works.handoff.target },
        ],
        counts: { works: 3, active: 1, waitingGate: 1, waitingTime: 0, done: 0, stopped: 0, handedOff: 1, gates: 1,
          effects: { open: 1, unknown: 1, receipt: 1 } },
        gate: v2Gate,
        effects: [
          { effectId: "effect-open", settlement: "open", intent: "issue.create" },
          { effectId: "effect-unknown", settlement: "unknown", intent: "review.publish" },
          { effectId: "effect-receipt", settlement: "receipt", intent: "discord.send" },
        ],
        hostile: v2Hostile,
        localPath: v2LocalPath,
      },
      ledger: {
        persisted: { version: persistedLedger.version, transactions: persistedLedger.entries.map((entry) => entry.transactionId) },
        live: { version: liveLedger.version, transactions: liveLedger.entries.map((entry) => entry.transactionId) },
      },
    } };
  } finally {
    events.close();
  }
}

async function seedConversations(statePath, persistedLedger) {
  const storage = await openNodeSqliteStorage(statePath);
  await storage.close(BACKGROUND_CONTEXT);
  const db = new DatabaseSync(statePath);
  try {
    db.exec("INSERT INTO conversations VALUES (2, NULL, NULL, '{}'), (3, NULL, NULL, '{}'), (4, NULL, NULL, '{}')");
    db.exec("INSERT INTO conversations VALUES (5, NULL, NULL, '{}'), (6, NULL, NULL, '{}'), (7, NULL, NULL, '{}')");
    const task = db.prepare(`INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record)
      VALUES (?, ?, ?, ?, 0, 0, ?)`);
    task.run(100, 5, "pi.generation", "running", JSON.stringify({ id: 100, conversationId: 5, kind: "pi.generation",
      background: false, state: { status: "running" }, startedAt: time - 5_000, input: { objective: "Review PR #42" } }));
    task.run(101, 6, "pi.generation", "waiting", JSON.stringify({ id: 101, conversationId: 6, kind: "pi.generation",
      background: false, state: { status: "waiting", on: [103], policy: "all" }, startedAt: time - 3_000 }));
    // Pi parks the ask_operator tool task on the HumanGate signal while its generation waits on it.
    task.run(103, 6, "pi.tool", "sleeping", JSON.stringify({ id: 103, conversationId: 6, kind: "pi.tool",
      background: false, state: { status: "sleeping", until: v2SleepUntil,
        signals: [{ signal: "human_gate", key: v2Gate.gateId }] },
      startedAt: time - 2_500, input: { tool: "ask_operator" } }));
    task.run(102, 7, "pi.generation", "terminal", JSON.stringify({ id: 102, conversationId: 7, kind: "pi.generation",
      background: false, state: { status: "terminal" }, endedAt: time - 1_000 }));
    const entry = db.prepare("INSERT INTO entries VALUES (?, ?, NULL, ?, ?)");
    entry.run(1, 2, 1, JSON.stringify({ message: { role: "assistant", content: "Bucket review is ready for inspection." } }));
    entry.run(2, 2, 2, JSON.stringify({ message: { role: "user", content: "Check the active review." } }));
    entry.run(3, 3, 1, JSON.stringify({ message: { role: "assistant", content: "Historical bucket handoff." } }));
    entry.run(4, 4, 1, JSON.stringify({ message: { role: "user", content: "Summarize the channel discussion." } }));
    entry.run(5, 4, 2, JSON.stringify({ message: { role: "assistant", content: "Channel discussion is ready for review." } }));
    entry.run(10, 5, 1, JSON.stringify({ kind: "pi.user", model: [{ role: "user", content: "检查 PR #42" }] }));
    entry.run(11, 5, 2, JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", content: [
      { type: "text", text: "正在读取 diff" }, { type: "toolCall", id: "fixture-v2-tool", name: "read", arguments: { path: "review.md" } },
    ] }] }));
    entry.run(12, 6, 3, JSON.stringify({ kind: "pi.tool-result", model: [{ role: "toolResult", toolName: "ask_operator",
      content: "等待操作者批准" }] }));
    entry.run(13, 7, 4, JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", content: "工作已交接给本地 Agent" }] }));
    const document = db.prepare("INSERT INTO documents VALUES (?, ?, 1, ?, ?, ?, 2, NULL, '{}')");
    const revision = db.prepare("INSERT INTO document_revisions VALUES (?, 1, 'base', 1, ?)");
    for (const [id, kind, key, scope, owner, body] of [
      [20, "fixture.startup", "startup-key", "conversation", 2, { mode: "observe", guide: "Inspect the persisted review." }],
      [21, "discord.session-conversation", `utc-hour:${hour}`, "session", 1, { id: 2 }],
      [22, "discord.bucket-ledger", `utc-hour:${hour}`, "session", 1, persistedLedger],
      [23, "discord.session-conversation", `utc-hour:${dialogueHour}`, "session", 1, { id: 4 }],
    ]) {
      document.run(id, JSON.stringify(kind), JSON.stringify(key), scope, owner);
      revision.run(id, JSON.stringify(body));
    }
  } finally {
    db.close();
  }
}

const [stateDir] = process.argv.slice(2);
if (!stateDir || process.argv.length !== 3) throw new Error("serve-fixture requires the managed state directory");
const statePath = join(stateDir, "discord-ask.sqlite3");
const seeded = seedEvents(stateDir);
await seedConversations(statePath, seeded.persistedLedger);
const server = await startWebConsole({ host: "127.0.0.1", port: 0, stateDir, statePath, now: () => time,
  requireViewerAuth: false, viewerSecret: fakeSecret, discordGuildId: guild, renderPage: renderWebConsolePage });
process.once("SIGTERM", () => { void server.close().then(() => process.exit(0)); });
function publish(name, value) {
  const pending = join(stateDir, `${name}.tmp`);
  writeFileSync(pending, JSON.stringify(value), { flag: "wx" });
  renameSync(pending, join(stateDir, name));
}
publish("fixture.json", seeded.manifest);
publish("ready.json", { port: server.port });
