import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createRelay } from "./server.ts";
import type { RelayOptions } from "./server.ts";

const webhookSecret = "test-webhook-signing-secret";
const consumerId = "test-mac";
const consumerToken = "test-pull-and-ack-token";
const auth = { authorization: `Bearer ${consumerToken}`, "x-relay-consumer": consumerId };
const repository = { id: 42, full_name: "test-owner/private-project" };
const pushBody = JSON.stringify({ repository, after: "a".repeat(40) });

function deliveryHeaders(id: string, body: string | Buffer, event = "push") {
  const signature = createHmac("sha256", webhookSecret).update(body).digest("hex");
  return {
    "content-type": "application/json",
    "x-github-delivery": id,
    "x-github-event": event,
    "x-hub-signature-256": `sha256=${signature}`,
  };
}

async function fixture(t: TestContext, overrides: Partial<RelayOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "relay-test-"));
  const databasePath = join(dir, "inbox.sqlite3");
  const options: RelayOptions = { databasePath, webhookSecret, consumerId, consumerToken, ...overrides };
  let server: Server | undefined;
  let base: string;

  async function start() {
    server = createRelay(options);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    base = `http://127.0.0.1:${address.port}`;
    return server;
  }

  async function stop() {
    if (!server) return;
    const current = server;
    server = undefined;
    const closed = once(current, "close");
    current.close();
    current.closeAllConnections();
    await closed;
  }

  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  await start();
  return {
    databasePath,
    restart: async () => { await stop(); return start(); },
    get server() { assert.ok(server); return server; },
    get base() { return base; },
    ingest: (id: string, body = pushBody, event = "push", headers?: Record<string, string>) =>
      fetch(`${base}/v1/github/webhook`, { method: "POST", headers: { ...deliveryHeaders(id, body, event), ...headers }, body }),
    pull: (after: number, headers = auth, query = "wait=0") =>
      fetch(`${base}/v1/events?after=${after}&${query}`, { headers }),
    ack: (sequence: number, headers = auth) => fetch(`${base}/v1/ack`, {
      method: "POST", headers, body: JSON.stringify({ sequence }),
    }),
  };
}

async function expectResponse(response: Response, status: number, body?: object) {
  const value = await response.json();
  assert.equal(response.status, status, JSON.stringify(value));
  if (body !== undefined) assert.deepEqual(value, body);
  return value;
}

test("verifies exact request bytes before parsing and enforces both body limits", async (t) => {
  const relay = await fixture(t, { limits: { maxBodyBytes: 256 } });
  const url = `${relay.base}/v1/github/webhook`;
  const body = `\n { "repository": ${JSON.stringify(repository)}, "ignored": "你好" }\r\n`;
  await expectResponse(await relay.ingest("raw", body), 202, { sequence: 1, duplicate: false });
  const originalHeaders = deliveryHeaders("tampered", body);
  await expectResponse(await fetch(url, { method: "POST", headers: originalHeaders, body: body.trim() }), 401,
    { error: "invalid_signature" });
  await expectResponse(await fetch(url, { method: "POST", headers: originalHeaders, body: "{" }), 401,
    { error: "invalid_signature" });
  await expectResponse(await fetch(url, { method: "POST", body }), 401, { error: "invalid_signature" });
  await expectResponse(await relay.ingest("malformed", "{"), 400, { error: "invalid_payload" });

  const exactLimit = pushBody.padEnd(256);
  await expectResponse(await relay.ingest("exact-limit", exactLimit), 202, { sequence: 2, duplicate: false });
  const oversized = Buffer.from(pushBody.padEnd(257));
  await expectResponse(await relay.ingest("length", oversized.toString()), 413, { error: "body_too_large" });
  const chunked = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const req = request(url, { method: "POST", headers: deliveryHeaders("chunked", oversized) }, (res) => {
      res.setEncoding("utf8");
      let result = "";
      res.on("data", (chunk) => { result += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: result }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.write(oversized.subarray(0, 256));
    req.end(oversized.subarray(256));
  });
  assert.equal(chunked.status, 413);
  assert.deepEqual(JSON.parse(chunked.body), { error: "body_too_large" });
  const pulled = await expectResponse(await relay.pull(0), 200);
  assert.deepEqual(pulled.events.map((event: { deliveryId: string }) => event.deliveryId), ["raw", "exact-limit"]);
});

test("precommit failure rolls back, and redelivery after a postcommit 503 recovers the original sequence", async (t) => {
  let fault: "before" | "after" | undefined = "before";
  const relay = await fixture(t, {
    faults: {
      beforeCommit() { if (fault === "before") throw new Error("injected precommit fault"); },
      afterCommit() { if (fault === "after") throw new Error("injected postcommit fault"); },
    },
  });
  await expectResponse(await relay.ingest("same-id"), 503, { error: "relay_unavailable" });
  await expectResponse(await relay.pull(0), 200, { events: [], nextAfter: 0 });
  await relay.restart();
  fault = "after";
  await expectResponse(await relay.ingest("same-id"), 503, { error: "relay_unavailable" });
  await relay.restart();
  fault = undefined;
  await expectResponse(await relay.ingest("same-id"), 200, { sequence: 1, duplicate: true });
  await expectResponse(await relay.ingest("next-id"), 202, { sequence: 2, duplicate: false });
  const result = await expectResponse(await relay.pull(0), 200);
  assert.deepEqual(result.events.map((event: { deliveryId: string }) => event.deliveryId), ["same-id", "next-id"]);
});

test("a deferred SQLite commit rejection never returns success or leaves a receipt", async (t) => {
  const relay = await fixture(t);
  const db = new DatabaseSync(relay.databasePath);
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE test_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE test_child (id INTEGER REFERENCES test_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER test_fail_commit AFTER INSERT ON events BEGIN
      INSERT INTO test_child VALUES (1);
    END;
  `);
  await expectResponse(await relay.ingest("failed-commit"), 503, { error: "relay_unavailable" });
  assert.equal(db.prepare("SELECT count(*) AS size FROM delivery_receipts").get()?.size, 0);
  await expectResponse(await relay.pull(0), 200, { events: [], nextAfter: 0 });
  db.exec("DROP TRIGGER test_fail_commit;");
  await expectResponse(await relay.ingest("failed-commit"), 202, { sequence: 1, duplicate: false });
});

test("concurrent deliveries with the same ID share one sequence", async (t) => {
  const relay = await fixture(t);
  const replies = await Promise.all([relay.ingest("repeat"), relay.ingest("repeat")]);
  replies.sort((a, b) => a.status - b.status);
  await expectResponse(replies[0], 200, { sequence: 1, duplicate: true });
  await expectResponse(replies[1], 202, { sequence: 1, duplicate: false });
  const result = await expectResponse(await relay.pull(0), 200);
  assert.equal(result.events.length, 1);
  assert.equal(result.nextAfter, 1);
});

test("requires matching credentials and enforces delivered bounds across restarts", async (t) => {
  const relay = await fixture(t);
  await expectResponse(await relay.ingest("first"), 202);
  await expectResponse(await relay.ingest("second"), 202);
  for (const credentials of [
    { authorization: "", "x-relay-consumer": "" },
    { ...auth, authorization: "Bearer wrong" },
    { ...auth, "x-relay-consumer": "different-mac" },
  ]) {
    await expectResponse(await relay.pull(0, credentials), 401, { error: "unauthorized" });
    await expectResponse(await relay.ack(1, credentials), 401, { error: "unauthorized" });
  }
  await expectResponse(await relay.pull(1), 409, { error: "cursor_not_delivered", maxAfter: 0 });
  await expectResponse(await relay.ack(1), 409, { error: "ack_not_delivered", maxSequence: 0 });
  await expectResponse(await relay.pull(-1), 400, { error: "invalid_after" });
  await expectResponse(await relay.pull(0, auth, "after=0&wait=0"), 400, { error: "invalid_after" });
  await expectResponse(await relay.ack(1.5), 400, { error: "invalid_sequence" });

  const first = await expectResponse(await relay.pull(0, auth, "wait=0&limit=1"), 200);
  assert.equal(first.nextAfter, 1);
  await expectResponse(await relay.ack(2), 409, { error: "ack_not_delivered", maxSequence: 1 });
  await relay.restart();
  await expectResponse(await relay.ack(1), 200, { acknowledged: 1 });
  const second = await expectResponse(await relay.pull(1), 200);
  assert.equal(second.events[0].deliveryId, "second");
  assert.equal(second.nextAfter, 2);
  await expectResponse(await relay.ack(2), 200, { acknowledged: 2 });
  await expectResponse(await relay.ack(2), 200, { acknowledged: 2 });
  await expectResponse(await relay.ack(1), 200, { acknowledged: 2 });
  assert.throws(() => createRelay({ databasePath: relay.databasePath, webhookSecret, consumerId: "different-mac", consumerToken }),
    { message: "consumer_identity_mismatch" });
});

test("long poll remains open until an event is committed", { timeout: 5_000 }, async (t) => {
  const relay = await fixture(t);
  const requested = once(relay.server, "request");
  const poll = relay.pull(0, auth, "wait=20");
  const [, response] = await requested;
  assert.equal(response.headersSent, false);
  const started = performance.now();
  await expectResponse(await relay.ingest("wake"), 202);
  const result = await expectResponse(await poll, 200);
  assert.ok(performance.now() - started < 2_000, "expected commit to wake the pull well before the 20-second timeout");
  assert.equal(result.events[0].deliveryId, "wake");
  assert.equal(result.nextAfter, 1);
});

test("offline backlog is protected under pressure and expired cursors are explicit", async (t) => {
  let now = Date.parse("2026-11-28T00:00:00Z");
  const logs: Record<string, number | string>[] = [];
  const relay = await fixture(t, {
    now: () => now,
    limits: { maxEvents: 2, maxReceipts: 10, eventRetentionMs: 50, receiptRetentionMs: 100 },
    log: (record) => logs.push(record),
  });
  await expectResponse(await relay.ingest("one"), 202);
  await expectResponse(await relay.ingest("two"), 202);
  await expectResponse(await relay.ingest("three"), 503, { error: "queue_full" });
  await expectResponse(await fetch(`${relay.base}/healthz`), 200, { status: "ok", capacity: "full" });
  assert.ok(logs.some((record) => record.event === "relay_capacity" && record.status === "full"));

  now += 10_000;
  await relay.restart();
  await expectResponse(await relay.ingest("three"), 503, { error: "queue_full" });
  const catchUp = await expectResponse(await relay.pull(0), 200);
  assert.deepEqual(catchUp.events.map((event: { deliveryId: string }) => event.deliveryId), ["one", "two"]);
  await expectResponse(await relay.ack(1), 200, { acknowledged: 1 });
  now += 49;
  await expectResponse(await relay.ingest("three"), 503, { error: "queue_full" });
  now += 1;
  await expectResponse(await relay.ingest("three"), 202, { sequence: 3, duplicate: false });
  await expectResponse(await relay.ingest("one"), 200, { sequence: 1, duplicate: true });
  await relay.restart();
  await expectResponse(await relay.pull(0), 410, { error: "cursor_expired", minAfter: 1 });
  const resumed = await expectResponse(await relay.pull(1), 200);
  assert.deepEqual(resumed.events.map((event: { deliveryId: string }) => event.deliveryId), ["two", "three"]);
  await expectResponse(await relay.ack(0), 200, { acknowledged: 1 });
  now += 99;
  await expectResponse(await relay.ingest("one"), 200, { sequence: 1, duplicate: true });
  now += 1;
  await expectResponse(await relay.ingest("one"), 503, { error: "queue_full" });
  await expectResponse(await relay.ack(3), 200, { acknowledged: 3 });
  now += 50;
  await expectResponse(await relay.ingest("one"), 202, { sequence: 4, duplicate: false });
});

test("receipt capacity backpressures new deliveries while a retained replay still succeeds", async (t) => {
  let now = Date.parse("2026-11-28T00:00:00Z");
  const logs: Record<string, number | string>[] = [];
  const relay = await fixture(t, {
    now: () => now,
    limits: { maxEvents: 5, maxReceipts: 2, eventRetentionMs: 0, receiptRetentionMs: 100 },
    log: (record) => logs.push(record),
  });
  await expectResponse(await relay.ingest("one"), 202);
  await expectResponse(await relay.ingest("two"), 202);
  await expectResponse(await relay.pull(0), 200);
  await expectResponse(await relay.ack(2), 200);
  await expectResponse(await relay.ingest("three"), 503, { error: "queue_full" });
  await expectResponse(await relay.ingest("two"), 200, { sequence: 2, duplicate: true });
  now += 100;
  await expectResponse(await relay.ingest("three"), 202, { sequence: 3, duplicate: false });
  assert.ok(logs.some((record) => record.event === "relay_capacity" && record.status === "full" && record.receipts === 2));
});

test("the verified webhook rate limit preserves consumer access", async (t) => {
  const relay = await fixture(t, { limits: { webhookRatePerSecond: 1 } });
  const replies = await Promise.all([relay.ingest("one"), relay.ingest("two"), relay.ingest("three")]);
  assert.ok(replies.some((reply) => reply.status === 202));
  const limited = replies.filter((reply) => reply.status === 429);
  assert.ok(limited.length > 0);
  for (const reply of limited) {
    assert.equal(reply.headers.get("retry-after"), "1");
    await expectResponse(reply, 429, { error: "rate_limited" });
  }
  await expectResponse(await relay.pull(0), 200);
});

test("a source over its limit receives 429 before sending a body while another source can ingest", async (t) => {
  const relay = await fixture(t, { trustProxy: true, limits: { webhookRatePerSecond: 1, webhookSourceRatePerSecond: 1 } });
  const url = `${relay.base}/v1/github/webhook`;
  const invalid = deliveryHeaders("bad-signature", "different bytes");
  await expectResponse(await fetch(url, {
    method: "POST", headers: { ...invalid, "x-forwarded-for": "203.0.113.1, 192.0.2.1" }, body: pushBody,
  }), 401, { error: "invalid_signature" });

  const rejected = new Promise<{ status?: number; retryAfter?: string; body: string }>((resolve, reject) => {
    const req = request(url, { method: "POST", headers: {
      ...invalid, "x-forwarded-for": "203.0.113.2, ::ffff:192.0.2.1", "content-length": Buffer.byteLength(pushBody),
    } }, (res) => {
      res.setEncoding("utf8");
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        resolve({ status: res.statusCode, retryAfter: res.headers["retry-after"], body });
        req.destroy();
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.setTimeout(2_000, () => req.destroy(new Error("the server waited for an over-limit request body")));
    req.flushHeaders();
  });
  const [limited, verified] = await Promise.all([
    rejected,
    relay.ingest("verified-from-another-source", pushBody, "push", { "x-forwarded-for": "192.0.2.2" }),
  ]);
  assert.equal(limited.status, 429);
  assert.equal(limited.retryAfter, "1");
  assert.deepEqual(JSON.parse(limited.body), { error: "rate_limited" });
  await expectResponse(verified, 202, { sequence: 1, duplicate: false });
});

test("one source cannot occupy all concurrent webhook body reads", async (t) => {
  const relay = await fixture(t, { trustProxy: true });
  const url = `${relay.base}/v1/github/webhook`;
  const stalledSource = { "x-forwarded-for": "192.0.2.1" };
  for (let i = 0; i < 4; i++) {
    const received = once(relay.server, "request");
    const req = request(url, { method: "POST", headers: {
      ...deliveryHeaders(`stalled-${i}`, pushBody), ...stalledSource, "content-length": Buffer.byteLength(pushBody),
    } });
    req.on("error", () => {});
    t.after(() => req.destroy());
    req.flushHeaders();
    const [, response] = await received;
    assert.equal(response.headersSent, false);
  }
  const [limited, verified] = await Promise.all([
    relay.ingest("fifth-from-same-source", pushBody, "push", stalledSource),
    relay.ingest("concurrent-other-source", pushBody, "push", { "x-forwarded-for": "192.0.2.2" }),
  ]);
  await expectResponse(limited, 429, { error: "too_many_source_webhooks" });
  await expectResponse(verified, 202, { sequence: 1, duplicate: false });
});

test("forwarded headers cannot change the source budget without proxy trust", async (t) => {
  const relay = await fixture(t, { limits: { webhookSourceRatePerSecond: 1 } });
  const url = `${relay.base}/v1/github/webhook`;
  await expectResponse(await fetch(url, {
    method: "POST", headers: { "x-forwarded-for": "192.0.2.1" }, body: pushBody,
  }), 401, { error: "invalid_signature" });
  await expectResponse(await relay.ingest("ignored-forwarded-ip", pushBody, "push", {
    "x-forwarded-for": "192.0.2.2",
  }), 429, { error: "rate_limited" });
});

test("persists the raw close tuple and projects signed context into minimal pointers", async (t) => {
  const logs: Record<string, number | string>[] = [];
  const receivedAt = "2026-11-28T08:00:00.000Z";
  const relay = await fixture(t, { now: () => Date.parse(receivedAt), log: (record) => logs.push(record) });
  const closed_at = "2026-11-28T07:34:56.123+02:00";
  const privateContext = "private-body-and-pretend-credential";
  const payload = {
    repository: { ...repository, description: privateContext },
    action: "closed",
    pull_request: { number: 15, closed_at, merged: false, head: { sha: "b".repeat(40) }, body: privateContext },
    sender: { login: privateContext },
  };
  await expectResponse(await relay.ingest("close-round", JSON.stringify(payload), "pull_request"), 202);
  await expectResponse(await relay.ingest("bad-close", JSON.stringify({
    ...payload, pull_request: { ...payload.pull_request, merged: "false" },
  }), "pull_request"), 400, { error: "invalid_payload" });
  await expectResponse(await relay.ingest("comment", JSON.stringify({
    repository, action: "created", issue: { number: 15, pull_request: {} },
    comment: { id: 123, body: privateContext },
  }), "issue_comment"), 202);
  await expectResponse(await relay.ingest("review", JSON.stringify({
    repository, action: "submitted", pull_request: { number: 15, head: { sha: "c".repeat(40) } },
    review: { id: 567, body: privateContext },
  }), "pull_request_review"), 202);
  const db = new DatabaseSync(relay.databasePath, { readOnly: true });
  try {
    const row = db.prepare("SELECT pointer FROM events WHERE sequence = 1").get();
    assert.deepEqual(JSON.parse(row?.pointer as string), {
      deliveryId: "close-round", receivedAt,
      repository: { id: repository.id, fullName: repository.full_name }, event: "pull_request", action: "closed",
      object: { kind: "pull_request", number: 15 }, headSha: "b".repeat(40), closed_at, merged: false,
    });
  } finally { db.close(); }
  await relay.restart();
  const result = await expectResponse(await relay.pull(0), 200);
  assert.deepEqual(result.events.map(({ object, closed_at, merged, commentId, reviewId }: Record<string, unknown>) =>
    ({ object, closed_at, merged, commentId, reviewId })), [
    { object: { kind: "pull_request", number: 15 }, closed_at, merged: false, commentId: undefined, reviewId: undefined },
    { object: { kind: "pull_request", number: 15 }, closed_at: undefined, merged: undefined, commentId: 123, reviewId: undefined },
    { object: { kind: "pull_request", number: 15 }, closed_at: undefined, merged: undefined, commentId: undefined, reviewId: 567 },
  ]);
  const serialized = JSON.stringify(logs);
  assert.ok(logs.length > 0);
  const disk = Buffer.concat(await Promise.all([readFile(relay.databasePath), readFile(`${relay.databasePath}-wal`)]));
  for (const value of [webhookSecret, consumerToken, privateContext,
    deliveryHeaders("close-round", JSON.stringify(payload))["x-hub-signature-256"]]) {
    assert.ok(!disk.includes(value));
    assert.ok(!serialized.includes(value));
  }
  assert.ok(!serialized.includes(repository.full_name));
  assert.ok(!serialized.includes("close-round"));
});
