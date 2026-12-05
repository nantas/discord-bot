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

function seedEvents(stateDir) {
  const events = new EventStore(join(stateDir, "events.sqlite3"), "verify-web-console", () => time);
  try {
    let now = time;
    const store = new DurableStore(events, { now: () => now });
    const ref = { repository: { id: 41, fullName: "fixture/console" },
      object: { kind: "pull_request", number: 42, headSha: "a".repeat(40) } };
    const triggers = [
      ["openpr01", "pull_request", "opened", "独立审查", "completed", "Initial review recorded."],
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
      VALUES ('verify-discord', ?, 'discord-send', ?, ?, ?, 'Discord review update')`).run(tx.transactionId, channel, message, now + 1);
    events.db.prepare("INSERT INTO discord_message_mappings (key, channel_id, message_id) VALUES ('verify-discord', ?, ?)").run(channel, message);
    events.db.prepare(`INSERT INTO callback_receipts VALUES (?, 'verify-callback', 'fixture-digest', 'review', ?, 2, ?, ?)`)
      .run(tx.transactionId, tx.sessionId, JSON.stringify({ phase: "等待确认", status: "waiting-human",
        summary: `Worker callback ${fakeSecret}`, output: "spreadsheet-column-".repeat(75) }), now + 2);
    const heartbeat = events.db.prepare("INSERT INTO callback_receipts VALUES (?, ?, 'fixture-digest', 'review', ?, 1, ?, ?)");
    for (let index = 1; index <= 40; index++) {
      heartbeat.run(initial.transactionId, `verify-heartbeat-${index}`, initial.sessionId,
        JSON.stringify({ leaseUntil: time + index + 60_000, version: 1, phase: "独立审查", status: "running" }), time + index);
    }
    events.db.prepare("INSERT INTO hourly_buckets VALUES (?, ?, ?, ?)").run(hour, 2, store.ledger().version, time);
    events.db.prepare("INSERT INTO hourly_buckets VALUES (?, 3, 0, ?)").run("2026-01-01T02:00:00Z", time - 3600_000);
    events.queueBucketEntry({ key: "verify-ledger-only", category: "route", transactionId: null,
      eventTime: "2026-01-01T01:40:00Z", text: "Ledger-only routing decision.", repository: ref.repository.fullName,
      objectKind: ref.object.kind, objectNumber: ref.object.number });
    return store.ledger();
  } finally {
    events.close();
  }
}

async function seedConversations(statePath, ledger) {
  const storage = await openNodeSqliteStorage(statePath);
  await storage.close(BACKGROUND_CONTEXT);
  const db = new DatabaseSync(statePath);
  try {
    db.exec("INSERT INTO conversations VALUES (2, NULL, NULL, '{}'), (3, NULL, NULL, '{}')");
    const entry = db.prepare("INSERT INTO entries VALUES (?, ?, NULL, ?, ?)");
    entry.run(1, 2, 1, JSON.stringify({ message: { role: "assistant", content: "Bucket review is ready for inspection." } }));
    entry.run(2, 2, 2, JSON.stringify({ message: { role: "user", content: "Check the active review." } }));
    entry.run(3, 3, 1, JSON.stringify({ message: { role: "assistant", content: "Historical bucket handoff." } }));
    const document = db.prepare("INSERT INTO documents VALUES (?, ?, 1, ?, ?, ?, 2, NULL, '{}')");
    const revision = db.prepare("INSERT INTO document_revisions VALUES (?, 1, 'base', 1, ?)");
    for (const [id, kind, key, scope, owner, body] of [
      [20, "fixture.startup", "startup-key", "conversation", 2, { mode: "observe", guide: "Inspect the persisted review." }],
      [21, "discord.session-conversation", `utc-hour:${hour}`, "session", 1, { id: 2 }],
      [22, "discord.bucket-ledger", `utc-hour:${hour}`, "session", 1, ledger],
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
await seedConversations(statePath, seedEvents(stateDir));
const server = await startWebConsole({ host: "127.0.0.1", port: 0, stateDir, statePath, now: () => time,
  requireViewerAuth: false, viewerSecret: fakeSecret, discordGuildId: guild, renderPage: renderWebConsolePage });
process.once("SIGTERM", () => { void server.close().then(() => process.exit(0)); });
const pendingReady = join(stateDir, "ready.json.tmp");
writeFileSync(pendingReady, JSON.stringify({ port: server.port }), { flag: "wx" });
renameSync(pendingReady, join(stateDir, "ready.json"));
