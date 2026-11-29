import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest, ServerResponse } from "node:http";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { createContext, Script } from "node:vm";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openDurableCallbacks } from "../durable_callbacks.ts";
import type { DurableRuntime } from "../durable_runtime.ts";
import { DurableStore } from "../durable_store.ts";
import { stableKey } from "../event_router.ts";
import { EventStore, type RouteIntent } from "../event_store.ts";
import { readNativeConfig, resolveOperatorSecret } from "../native_config.ts";
import type { WebConsoleOptions } from "./server.ts";
import { renderWebConsolePage } from "./ui.ts";

const viewer = "v!";
const operator = "o?";
const hour = "2026-01-01T03:00:00Z";
const time = Date.parse("2026-01-01T03:45:00Z");
const hostileText = "<img src=x onerror=alert(1)>";
const snapshotPath = "/v1/view/snapshot";
const eventsPath = "/v1/view/events";
const bucketPath = `/v1/view/buckets/${encodeURIComponent(hour)}/transcript`;
const contextPath = "/v1/view/transactions/active/context";
const transcriptPath = "/v1/view/transactions/active/transcript";
const jsonHeaders = { "content-type": "application/json" };

// Unlike node:fs, node:sqlite does not synchronize its named exports. Wrap only the reader's
// import and keep the real constructor and connection options, including on the writable fixtures.
const sqliteProbe = `data:text/javascript,${encodeURIComponent(`
  import { DatabaseSync as NativeDatabaseSync } from "node:sqlite";
  export const opened = new Map();
  export const payloadReads = [];
  export class DatabaseSync extends NativeDatabaseSync {
    constructor(path, options) {
      super(path, options);
      opened.set(path, options?.readOnly);
    }
    prepare(sql) {
      const statement = super.prepare(sql);
      if (!sql.includes('s.rowid')) return statement;
      for (const method of ['all', 'get']) {
        const read = statement[method].bind(statement);
        statement[method] = (...args) => {
          const result = read(...args);
          for (const row of Array.isArray(result) ? result : [result]) {
            for (const field of ['content', 'document']) {
              if (typeof row?.[field] === 'string') payloadReads.push(Buffer.byteLength(row[field]));
            }
          }
          return result;
        };
      }
      return statement;
    }
  }
`)}`;
const readerUrl = new URL("./reader.ts", import.meta.url).href;
const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "node:sqlite" && context.parentURL === readerUrl) return nextResolve(sqliteProbe, context);
  return nextResolve(specifier, context);
} });
const { startWebConsole } = await import("./server.ts").finally(() => hooks.deregister());
const { opened, payloadReads } = await import(sqliteProbe) as { opened: Map<string, boolean | undefined>; payloadReads: number[] };

function temporaryDirectory(t: TestContext) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "discord-web-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function consoleFixture(t: TestContext, stateDir: string, options: Partial<WebConsoleOptions> = {}) {
  const server = await startWebConsole({ stateDir, statePath: join(stateDir, "discord-ask.sqlite3"),
    viewerSecret: viewer, operatorSecret: operator, now: () => time, pollIntervalMs: 60_000,
    renderPage: renderWebConsolePage, ...options, host: "127.0.0.1", port: 0 });
  t.after(server.close);
  const origin = `http://127.0.0.1:${server.port}`;
  const request = (path: string, init?: RequestInit) => fetch(origin + path, { signal: AbortSignal.timeout(5_000), ...init });
  const login = (secret = viewer, path = "/v1/auth/session") => request(path, {
    method: "POST", headers: { ...jsonHeaders, origin }, body: JSON.stringify({ secret }),
  });
  async function signIn() {
    const response = await login();
    assert.equal(response.status, 204);
    const cookie = response.headers.get("set-cookie");
    assert.ok(cookie);
    return { cookie: cookie.split(";")[0] };
  }
  return { ...server, origin, request, login, signIn };
}

type ConsoleFixture = Awaited<ReturnType<typeof consoleFixture>>;

async function readJson<T>(web: ConsoleFixture, path: string, headers: HeadersInit): Promise<T> {
  const response = await web.request(path, { headers });
  assert.equal(response.status, 200, path);
  return response.json() as Promise<T>;
}

function storeFixture(t: TestContext) {
  const stateDir = temporaryDirectory(t);
  const events = new EventStore(join(stateDir, "events.sqlite3"), "test-console");
  t.after(() => events.close());
  const store = new DurableStore(events, { now: () => time });
  function admit(id: string, description = "Review the issue") {
    const ref = { repository: { id: 1, fullName: "owner/project" }, object: { kind: "issue" as const, number: 42 } };
    const event = { deliveryId: `delivery-${id}`, eventKey: `event-${id}`, name: "issues", action: "opened" };
    const requestId = `dispatch-${id}`;
    const decision = { action: "CONSULT" as const, description,
      route: { configRevision: "fixture-revision", matchKind: "matrix" as const, issueType: "type:task", issueStage: "draft" } };
    const intent: RouteIntent = { requestId, ref, event, decision,
      state: { kind: "issue", state: "open", labels: ["type:task"], stage: "draft", updatedAt: hour },
      pointer: { ...ref, deliveryId: event.deliveryId, event: event.name, action: event.action, receivedAt: hour },
      envelope: { ...decision, version: 1, transactionId: id, requestId, repository: ref.repository.fullName, object: ref.object,
        event, role: "execution", authorization: { source: "repository-policy", evidenceRef: "fixture-policy" } },
    };
    return { tx: store.admit(intent, stateDir), intent };
  }
  function worker(id: string, sessionId: string, ...items: object[]) {
    const directory = join(stateDir, "worker-sessions", stableKey("worker-session", id));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${sessionId}.jsonl`);
    const header = { type: "session", id: sessionId, cwd: stateDir, timestamp: hour };
    writeFileSync(path, [header, ...items].map((item) => JSON.stringify(item) + "\n").join(""));
    return { path, directory, header };
  }
  return { stateDir, events, store, admit, worker };
}

test("console binds only to IPv4 loopback and enforces viewer HTTP boundaries", async (t) => {
  const stateDir = temporaryDirectory(t);
  for (const host of ["0.0.0.0", "::", "::1", "127.0.0.2", "localhost"]) {
    await assert.rejects(startWebConsole({ host, port: 0, stateDir, statePath: ":memory:", viewerSecret: viewer }), /invalid_web_console_host/);
  }
  const web = await consoleFixture(t, stateDir);
  const paths = ["/", snapshotPath, eventsPath, bucketPath, contextPath, transcriptPath];
  for (const path of paths) {
    const response = await web.request(path);
    assert.equal(response.status, 401, path);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.ok([...response.headers.keys()].every((key) => !key.startsWith("access-control-")));
    await response.text();
  }
  assert.equal((await web.request(`${snapshotPath}?secret=${encodeURIComponent(viewer)}`)).status, 401);
  assert.equal((await web.login(viewer, `/v1/auth/session?secret=${encodeURIComponent(viewer)}`)).status, 400);
  assert.equal((await web.login(operator)).status, 401);

  const login = await web.login();
  assert.equal(login.status, 204);
  const cookie = login.headers.get("set-cookie");
  assert.ok(cookie);
  assert.match(cookie, /(?:^|; )HttpOnly(?:;|$)/);
  assert.match(cookie, /(?:^|; )SameSite=Strict(?:;|$)/);
  const headers = { cookie: cookie.split(";")[0] };
  const host = new URL(web.origin).host;
  function statusWithHost(...values: string[]) {
    return new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(web.origin + snapshotPath, { headers: ["Cookie", headers.cookie,
        ...values.flatMap((value) => ["Host", value])], signal: AbortSignal.timeout(5_000) }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      req.on("error", reject).end();
    });
  }
  assert.equal(await statusWithHost(host), 200);
  assert.equal(await statusWithHost(`localhost:${web.port}`), 200);
  for (const values of [[], ["127.0.0.1"], ["example.test"], [host, host]]) {
    assert.equal(await statusWithHost(...values), 400);
  }
  for (const [name, value] of [["origin", "https://example.test"], ["origin", `http://localhost:${web.port}`],
    ["sec-fetch-site", "cross-site"]]) {
    const response = await web.request(snapshotPath, { headers: { ...headers, [name]: value } });
    assert.equal(response.status, 403);
    assert.ok([...response.headers.keys()].every((key) => !key.startsWith("access-control-")));
  }
  const sameOrigin = await web.request(snapshotPath, { headers: { ...headers, origin: web.origin } });
  assert.equal(sameOrigin.status, 200);
  assert.ok([...sameOrigin.headers.keys()].every((key) => !key.startsWith("access-control-")));
  for (const path of paths.slice(1)) {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
      const response = await web.request(path, { method, headers });
      assert.equal(response.status, 405, `${method} ${path}`);
      assert.equal(response.headers.get("allow"), "GET");
    }
  }
  for (const path of ["/v1/view/transactions/active/approve", "/v1/view/transactions/active/abort",
    "/v1/operator/transactions/retry", "/v1/callbacks/approvals", "/v1/callbacks/phase"]) {
    assert.equal((await web.request(path, { headers })).status, 404, path);
    const response = await web.request(path, { method: "POST", headers });
    assert.equal(response.status, path.startsWith("/v1/view/") ? 405 : 404, path);
  }
  const logout = await web.request("/v1/auth/logout", { method: "POST", headers: { ...headers, origin: web.origin } });
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get("set-cookie") ?? "", /(?:^|; )Max-Age=0(?:;|$)/);
  assert.equal((await web.request(snapshotPath, { headers })).status, 401);
});

test("viewer credential can be unavailable at startup and resolve later at login", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("active");
  f.worker(tx.transactionId, tx.piSession, { stdout: `before${viewer}after` });
  let current: string | undefined;
  let resolutions = 0;
  const web = await consoleFixture(t, f.stateDir, { viewerSecret: () => {
    resolutions++;
    if (!current) throw new Error("fixture credential unavailable");
    return current;
  } });
  assert.equal(resolutions, 0);
  assert.equal((await web.login()).status, 503);
  current = viewer;
  const headers = await web.signIn();
  current = undefined;
  assert.equal((await web.login()).status, 503);
  const page = await readJson<{ items: { stdout?: string }[] }>(web, transcriptPath, headers);
  assert.equal(page.items[1].stdout, "before[REDACTED]after");
});

test("instance configuration supports legacy viewers and requires distinct operator references", (t) => {
  const directory = temporaryDirectory(t);
  const instancePath = join(directory, "instance-fixture.json");
  const globalConfig = join(directory, "control-plane.json");
  const workflow = join(directory, "workflow.json");
  const entrySkill = join(directory, "SKILL.md");
  copyFileSync(new URL("../config/control-plane.json", import.meta.url), globalConfig);
  writeFileSync(entrySkill, "Synthetic test skill");
  writeFileSync(workflow, JSON.stringify({ version: 1, repository: "owner/project", repoRoot: directory, entrySkill,
    identityProfiles: { execution: "executor", review: "reviewer" }, discordChannel: "project",
    approval: { approverGroup: "maintainers", discord: true, github: true },
    actions: { CONSULT: "read", EXEC: "execute", REVIEW: "review", NOTIFY: "notify", SILENT: "record" },
    issue: { primaryLabelPattern: "^type:", stageSource: { kind: "github-organization-issue-field", field: "stage", reconcileSeconds: 60 },
      stageKeys: ["draft"], emptyStageKey: "draft", matrix: { "type:task": { draft: "CONSULT" } }, fallback: { draft: "NOTIFY" }, overrides: [] },
    pullRequest: { subscriptionFirst: true, includeDrafts: true, authors: "all", unsubscribed: "REVIEW" },
  }));
  function save(web: { secretRef: string; operatorSecretRef?: string }) {
    writeFileSync(instancePath, JSON.stringify({ version: 1, stateDir: join(directory, "state"), globalConfig, workflowConfigs: [workflow],
      trustedRoots: [directory], githubApps: { executor: { ghProfile: "local-agent" }, reviewer: { ghProfile: "grok-bot" } },
      approverGroups: { maintainers: { discordUserIds: ["1"], githubUserIds: ["2"] } },
      relay: { baseUrl: "https://relay.example.test/", consumerId: "fixture", secretRef: "env:FAKE_RELAY" },
      discord: { guildId: "1", channelIds: { project: "2" }, secretRef: "env:FAKE_DISCORD" },
      magpie: { baseUrl: "http://127.0.0.1:1/", model: "fixture", secretRef: "env:FAKE_MAGPIE" }, web,
    }), { mode: 0o600 });
  }
  const secretRef = "env:DISCORD_WEB_TEST_VIEWER";
  const operatorSecretRef = "env:DISCORD_WEB_TEST_OPERATOR";
  save({ secretRef });
  assert.deepEqual(readNativeConfig(instancePath).instance.web, { secretRef });
  save({ secretRef, operatorSecretRef });
  assert.deepEqual(readNativeConfig(instancePath).instance.web, { secretRef, operatorSecretRef });
  save({ secretRef, operatorSecretRef: secretRef });
  assert.throws(() => readNativeConfig(instancePath), /web\.operatorSecretRef.*web\.secretRef/);
});

test("operator retry rejects the viewer and fails closed if distinct references resolve to the same value", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("active");
  const viewerEnv = "DISCORD_WEB_TEST_VIEWER";
  const operatorEnv = "DISCORD_WEB_TEST_OPERATOR";
  for (const [name, value] of [[viewerEnv, viewer], [operatorEnv, operator]]) {
    const previous = process.env[name];
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    process.env[name] = value;
  }
  // Run the real callback HTTP authentication and stop before any recovery side effects.
  const retryBlocked = t.mock.fn(async () => tx);
  const runtime = { store: f.store, retryBlocked } as unknown as DurableRuntime;
  const service = await openDurableCallbacks(runtime, { port: 0,
    operatorSecret: () => resolveOperatorSecret(`env:${operatorEnv}`, `env:${viewerEnv}`) });
  t.after(service.close);
  const disabled = await openDurableCallbacks(runtime, { port: 0 });
  t.after(disabled.close);
  const retry = (url: string, credential: string) => fetch(`${url}/v1/operator/transactions/retry`, {
    method: "POST", headers: { ...jsonHeaders, authorization: `Bearer ${credential}` }, signal: AbortSignal.timeout(5_000),
    body: JSON.stringify({ transactionId: tx.transactionId, generation: 1, version: 1, evidence: "fixture audit" }),
  });
  assert.equal((await retry(disabled.url, operator)).status, 404);
  assert.equal((await retry(service.url, viewer)).status, 401);
  assert.equal(retryBlocked.mock.callCount(), 0);
  assert.equal((await retry(service.url, operator)).status, 200);
  process.env[operatorEnv] = viewer;
  assert.equal((await retry(service.url, viewer)).status, 401);
  delete process.env[viewerEnv];
  process.env[operatorEnv] = operator;
  assert.equal((await retry(service.url, operator)).status, 401);
  assert.equal(retryBlocked.mock.callCount(), 1);
});

type Page<Item> = { items: Item[]; nextCursor: string | null };
function pagePath(path: string, cursor: string | null, limit = 1) {
  const url = new URL(path, "http://fixture.test");
  url.searchParams.set("limit", String(limit));
  if (cursor !== null) url.searchParams.set("cursor", cursor);
  return url.pathname + url.search;
}

async function collectPages<Item>(web: ConsoleFixture, path: string, headers: HeadersInit, limit = 1, start: string | null = null) {
  const pages: Page<Item>[] = [];
  const visited = new Set<string>();
  let cursor = start;
  do {
    const page = await readJson<Page<Item>>(web, pagePath(path, cursor, limit), headers);
    assert.ok(Array.isArray(page.items));
    assert.ok(page.items.length <= limit);
    pages.push(page);
    cursor = page.nextCursor;
    if (cursor !== null) {
      assert.equal(typeof cursor, "string");
      assert.ok(cursor.length > 0 && !visited.has(cursor), "detail cursor must advance");
      visited.add(cursor);
    }
    assert.ok(pages.length < 32, "fixture pagination did not terminate");
  } while (cursor !== null);
  return { pages, items: pages.flatMap((page) => page.items) };
}

test("snapshot and paginated views expose committed SQLite and worker records with credentials redacted", async (t) => {
  const f = storeFixture(t);
  const capability = "A".repeat(43);
  const digest = "b".repeat(64);
  const launchName = "private-worker.launch.json";
  const stdout = `before${viewer}after before${operator}after ${hostileText}`;
  const output = `${stdout}\n${capability}\ntransaction_capabilities (${digest})\ncallback_receipts.digest=${digest}\n./${launchName}`;
  const { tx, intent } = f.admit("active", output);
  const other = f.admit("finished").tx;
  f.store.phase(other, "收尾", "completed", "Complete", null, null);
  const approval = f.store.openApproval(tx, "ask-approval", "work", "Review the planned change?", "maintainers", intent.state);
  f.events.route(intent);
  f.events.finishRoute(intent.requestId, "complete");
  const subscription = { ...tx, ...intent.ref, replayAfter: 0, eventActions: [{ event: "issues", actions: ["edited"] }] };
  const active = f.events.subscribe({ ...subscription, requestId: "subscribe-current" });
  const historical = f.events.subscribe({ ...subscription, requestId: "subscribe-previous" });
  f.events.unsubscribe({ ...tx, ...historical, requestId: "unsubscribe-previous", reason: "fixture ended", evidenceRef: "fixture" });
  const binding = f.events.pendingReplays()[0];
  assert.equal(binding.subscriptionId, active.subscriptionId);
  f.events.finishReplay(binding);
  const delivered = { ...intent.event, eventKey: "follow-up-edit", action: "edited" };
  f.events.deliver(binding, intent.ref, intent.state, delivered, { ...intent.pointer, action: "edited" }, 1);
  f.events.ackDelivery(f.events.pendingDeliveries()[0]);
  f.events.db.prepare("INSERT INTO transaction_capabilities VALUES (?, 1, 'execution', ?, ?, '[]')")
    .run(tx.transactionId, tx.sessionId, Buffer.from(digest, "hex"));
  f.events.db.prepare("INSERT INTO callback_receipts VALUES (?, 'callback-record', ?, 'execution', ?, 1, ?, 0)")
    .run(tx.transactionId, digest, tx.sessionId, JSON.stringify({ toolResult: output, transaction_capabilities: [capability] }));
  const current = f.worker(tx.transactionId, tx.piSession, { type: "toolResult", stdout: output, callbackToken: capability }, { type: "message", text: "Latest worker message" });
  f.worker(tx.transactionId, "previous-session", { type: "message", text: "Old worker message" });
  writeFileSync(join(current.directory, "fixture.launch.jsonl"), JSON.stringify({ ...current.header, id: "fixture.launch" }) + "\n{}");

  const statePath = join(f.stateDir, "discord-ask.sqlite3");
  const pi = await openNodeSqliteStorage(statePath);
  await pi.close(BACKGROUND_CONTEXT);
  const writer = new DatabaseSync(statePath);
  t.after(() => writer.close());
  writer.exec(`INSERT INTO conversations VALUES (2, NULL, NULL, '{"title":"Control conversation"}'), (3, 2, NULL, '{}'), (4, NULL, NULL, '{}');
    INSERT INTO tasks VALUES (5, 3, '"test-task"', 'running', 0, 0, '{}');
    INSERT INTO conversations VALUES (6, NULL, 5, '{}');
    INSERT INTO entries VALUES (10, 6, NULL, 1, '{"text":"Nested task message"}'), (11, 4, NULL, 2, '{"text":"Unrelated conversation"}');
    INSERT INTO documents VALUES (20, '"test-document"', 0, '"test-key"', 'task', 5, 2, NULL, '{}');`);
  writer.prepare("INSERT INTO document_revisions VALUES (20, 2, 'base', 0, ?)").run(JSON.stringify({ toolResult: output }));
  f.store.bindBucket(f.store.touchBucket(), 2, 4);
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();

  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  assert.equal(opened.get(statePath), true);
  assert.equal(opened.get(join(f.stateDir, "events.sqlite3")), true);
  assert.equal(snapshot.currentHour, hour);
  assert.ok(snapshot.bucket);
  assert.match(snapshot.bucket.ref, /^~1\.[A-Za-z0-9_-]+$/);
  const { ref: bucketRef, ...bucketFields } = snapshot.bucket;
  assert.deepEqual(bucketFields, { hour, conversationId: 2, ledgerVersion: 4, createdAt: time });
  assert.deepEqual(snapshot.buckets, [snapshot.bucket]);
  assert.equal(snapshot.ledger.version, 4);
  assert.deepEqual(snapshot.ledger.entries.map(({ transactionId, phase }) => ({ transactionId, phase })),
    [{ transactionId: "active", phase: "等待审批" }]);
  assert.deepEqual(snapshot.transactions.map(({ transactionId, phase, status, approvalCount }) => ({ transactionId, phase, status, approvalCount })), [
    { transactionId: "active", phase: "等待审批", status: "waiting-approval", approvalCount: 1 },
    { transactionId: "finished", phase: "收尾", status: "completed", approvalCount: 0 },
  ]);
  assert.deepEqual(snapshot.subscriptions.map((sub) => sub.subscriptionId), [active.subscriptionId]);
  assert.deepEqual(snapshot.historicalSubscriptions.map((sub) => sub.subscriptionId), [historical.subscriptionId]);
  assert.deepEqual(snapshot.recentRoutes.map(({ requestId, action, status }) => ({ requestId, action, status })),
    [{ requestId: "dispatch-active", action: "CONSULT", status: "complete" }]);
  assert.deepEqual(snapshot.recentDeliveries.map(({ eventKey, receipt }) => ({ eventKey, ack: receipt.eventKey })),
    [{ eventKey: "follow-up-edit", ack: "follow-up-edit" }]);

  const firstBucket = await readJson<Page<unknown> & { conversation: unknown }>(web, pagePath(bucketPath, null), headers);
  assert.deepEqual(firstBucket.conversation, { title: "Control conversation" });
  assert.deepEqual(await readJson(web, `/v1/view/buckets/${bucketRef}/transcript?limit=100`, headers),
    await readJson(web, `${bucketPath}?limit=100`, headers));
  const bucket = await collectPages<{ kind: string; content: { text?: string; toolResult?: string } }>(web, bucketPath, headers);
  assert.deepEqual(bucket.items.map(({ kind }) => kind), ["entry", "document"]);
  assert.deepEqual(bucket.items[0].content, { text: "Nested task message" });
  const context = await collectPages<{ kind: string; content: Record<string, unknown> }>(web, contextPath, headers);
  assert.deepEqual(context.items.map(({ kind }) => kind),
    ["approval", "callback", "delivery", "eventCallback", "eventCallback", "eventCallback", "route", "subscription", "subscription"]);
  assert.equal(context.items[0].content.approvalId, approval.approvalId);
  assert.equal(context.items[0].content.question, "Review the planned change?");
  assert.equal(context.items[1].content.requestId, "callback-record");
  assert.ok(!Object.hasOwn(context.items[1].content, "digest"));
  const contextMetadata = await readJson<{ transaction: { envelope: { event: { eventKey: string } }; observed: { labels: string[] } } }>(web, contextPath, headers);
  assert.equal(contextMetadata.transaction.envelope.event.eventKey, "event-active");
  assert.deepEqual(contextMetadata.transaction.observed.labels, ["type:task"]);
  const worker = await collectPages<{ type: string; text?: string; stdout?: string }>(web, transcriptPath, headers);
  assert.deepEqual(worker.items.map(({ type }) => type), ["session", "toolResult", "message"]);
  assert.equal(worker.items[2].text, "Latest worker message");
  assert.ok(!Object.hasOwn(worker.items[1], "callbackToken"));
  const previous = await readJson<Page<{ text?: string }> & { sessions: { id: string }[]; sessionId: string }>(web,
    `${transcriptPath}?sessionId=previous-session`, headers);
  assert.equal(previous.sessionId, "previous-session");
  assert.deepEqual(previous.sessions.map((session) => session.id).sort(), ["previous-session", tx.piSession].sort());
  assert.equal(previous.items[1].text, "Old worker message");
  assert.equal((await web.request(`${transcriptPath}?sessionId=unknown`, { headers })).status, 404);

  for (const view of [snapshot, bucket.pages, context.pages, worker.pages]) {
    const serialized = JSON.stringify(view);
    for (const credential of [viewer, operator, capability, digest, launchName]) {
      assert.ok(!serialized.includes(credential), `response leaked fixture credential ${credential}`);
    }
    assert.ok(serialized.includes(`before[REDACTED]after before[REDACTED]after ${hostileText}`));
  }
  const cursor = worker.pages[0].nextCursor;
  assert.ok(cursor);
  for (const invalid of [pagePath(contextPath, cursor), pagePath(`${transcriptPath}?sessionId=previous-session`, cursor),
    pagePath(transcriptPath, cursor.slice(1)), `${transcriptPath}?offset=1`, `${transcriptPath}?limit=0`]) {
    assert.equal((await web.request(invalid, { headers })).status, 400, invalid);
  }
});

type Snapshot = {
  cursor: number;
  currentHour: string;
  bucket: { hour: string; ref: string } | null;
  buckets: { hour: string; ref: string }[];
  ledger: { version: number; entries: { transactionId: string; phase: string; summary: string }[] };
  transactions: { transactionId: string; ref: string; phase: string; status: string; approvalCount: number; summary: string }[];
  subscriptions: { subscriptionId: string }[];
  historicalSubscriptions: { subscriptionId: string }[];
  recentRoutes: { requestId: string; action: string; status: string }[];
  recentDeliveries: { eventKey: string; receipt: { eventKey: string } }[];
};

test("short viewer secrets can overlap display IDs without breaking detail navigation", async (t) => {
  const f = storeFixture(t);
  const id = stableKey("test transaction");
  const secret = id.slice(10, 14);
  const { tx } = f.admit(id);
  const previous = `previous-${secret}-session`;
  f.worker(id, tx.piSession, { stdout: "Current result" });
  f.worker(id, previous, { stdout: "Previous result" });
  const web = await consoleFixture(t, f.stateDir, { viewerSecret: secret });
  const login = await web.login(secret);
  assert.equal(login.status, 204);
  const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0] };
  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  const transaction = snapshot.transactions[0];
  assert.ok(transaction.transactionId.includes("[REDACTED]"));
  assert.ok(!transaction.transactionId.includes(secret));
  assert.match(transaction.ref, /^~1\.[A-Za-z0-9_-]+$/);
  const base = `/v1/view/transactions/${encodeURIComponent(transaction.ref)}`;
  const context = await readJson<{ transaction: { transactionId: string; ref: string } }>(web, `${base}/context`, headers);
  assert.equal(context.transaction.transactionId, transaction.transactionId);
  assert.equal(context.transaction.ref, transaction.ref);
  type Item = { stdout?: string };
  const page = await readJson<Page<Item> & { sessions: { id: string; ref: string }[] }>(web, `${base}/transcript`, headers);
  assert.equal(page.items.at(-1)?.stdout, "Current result");
  const session = page.sessions.find(({ id }) => id === "previous-[REDACTED]-session");
  assert.ok(session);
  const history = await collectPages<Item>(web, `${base}/transcript?sessionId=${encodeURIComponent(session.ref)}`, headers);
  assert.equal(history.items.at(-1)?.stdout, "Previous result");
  assert.equal((await web.request(`/v1/view/buckets/${transaction.ref}/transcript`, { headers })).status, 404);
});

test("snapshot, details and SSE use cached redaction values without consulting lazy providers", async (t) => {
  const f = storeFixture(t);
  const lazySecret = "f!lazy";
  const registered = "f!registered";
  const unfiltered = `before${viewer}${operator}${lazySecret}${registered}after`;
  const { tx } = f.admit("active", unfiltered);
  f.worker(tx.transactionId, tx.piSession, { stdout: unfiltered });
  f.store.touchBucket();
  const providers = [viewer, operator, lazySecret].map((secret) => t.mock.fn(() => secret));
  const web = await consoleFixture(t, f.stateDir, { viewerSecret: providers[0], operatorSecret: providers[1], redactionSecrets: [providers[2]] });
  assert.deepEqual(providers.map((provider) => provider.mock.callCount()), [0, 0, 0]);
  const headers = await web.signIn();
  assert.deepEqual(providers.map((provider) => provider.mock.callCount()), [1, 1, 1]);
  for (const provider of providers) provider.mock.resetCalls();
  web.registerRedactionSecret(registered);
  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  const stream = await openEvents(t, web, headers, snapshot.cursor);
  assert.equal(await stream.next(), "comment");
  web.notify();
  await stream.disconnect();
  const context = await readJson<{ transaction: { summary: string } }>(web, contextPath, headers);
  const worker = await readJson<Page<{ stdout?: string }>>(web, transcriptPath, headers);
  await readJson(web, bucketPath, headers);
  const expected = `before${"[REDACTED]".repeat(4)}after`;
  assert.equal(snapshot.transactions[0].summary, expected);
  assert.equal(context.transaction.summary, expected);
  assert.equal(worker.items[1].stdout, expected);
  assert.deepEqual(providers.map((provider) => provider.mock.callCount()), [0, 0, 0]);
});

test("SQLite detail pages budget UTF-8 payloads and advance past oversized records", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("active");
  const statePath = join(f.stateDir, "discord-ask.sqlite3");
  const pi = await openNodeSqliteStorage(statePath);
  await pi.close(BACKGROUND_CONTEXT);
  const writer = new DatabaseSync(statePath);
  t.after(() => writer.close());
  writer.exec(`INSERT INTO conversations VALUES (2, NULL, NULL, '{}');
    INSERT INTO documents VALUES (20, '"test-document"', 0, '"test-key"', 'conversation', 2, 8, NULL, '{}');`);
  const entry = writer.prepare("INSERT INTO entries VALUES (?, 2, NULL, ?, ?)");
  const normal = JSON.stringify({ output: "界".repeat(70 * 1024) });
  const oversized = JSON.stringify({ output: "x".repeat(2 * 1024 * 1024) });
  for (let i = 1; i <= 3; i++) entry.run(i, i, normal);
  for (let i = 4; i <= 6; i++) entry.run(i, i, oversized);
  writer.prepare("INSERT INTO document_revisions VALUES (20, 8, 'base', 0, ?)").run(oversized);
  f.store.bindBucket(f.store.touchBucket(), 2, 4);
  const receipt = f.events.db.prepare("INSERT INTO callback_receipts VALUES (?, ?, 'fixture-digest', 'execution', ?, 1, ?, 0)");
  for (let i = 1; i <= 3; i++) receipt.run(tx.transactionId, `oversized-${i}`, tx.sessionId, oversized);
  f.events.db.prepare("INSERT INTO event_deliveries VALUES ('delivery', ?, 'event', ?, 1, '{}', 0)").run(tx.transactionId, oversized);
  f.events.db.prepare("INSERT INTO event_routes VALUES ('route', 'event', ?, ?, 'CONSULT', 'complete')").run(tx.requestId, oversized);
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  type Item = { kind: string; content: unknown };
  payloadReads.length = 0;
  const bucket = await collectPages<Item>(web, bucketPath, headers, 100);
  assert.deepEqual(bucket.pages.map(({ items }) => items.length), [2, 1, 1, 1, 1, 1]);
  assert.deepEqual(bucket.items.slice(3).map(({ content }) => content), Array(4).fill({ truncated: true, bytes: Buffer.byteLength(oversized) }));
  assert.equal(bucket.items.at(-1)?.kind, "document");
  assert.ok(bucket.pages.every((page) => Buffer.byteLength(JSON.stringify(page)) < 512 * 1024));
  const context = await collectPages<Item>(web, contextPath, headers, 100);
  assert.deepEqual(context.pages.map(({ items }) => items.length), [1, 1, 1, 1, 1]);
  assert.deepEqual(context.items.map(({ kind }) => kind), ["callback", "callback", "callback", "delivery", "route"]);
  for (const { content } of context.items) {
    assert.match(JSON.stringify(content), /^\{"truncated":true,"bytes":\d+\}$/);
    assert.ok((content as { bytes: number }).bytes > 2 * 1024 * 1024);
  }
  assert.ok(context.pages.every((page) => Buffer.byteLength(JSON.stringify(page)) < 8 * 1024));
  assert.deepEqual(payloadReads, Array(3).fill(Buffer.byteLength(normal)), "SQLite should transfer only the payloads included in the page");
});

test("SQLite detail pagination makes progress across sparse and empty continuation pages", async (t) => {
  const f = storeFixture(t);
  f.admit("active");
  f.admit("unrelated");
  f.events.db.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<9000)
    INSERT INTO callback_receipts SELECT CASE WHEN i IN (1, 8999, 9000) THEN 'active' ELSE 'unrelated' END,
      'request-' || i, 'hidden-storage-digest', 'execution', 'sparse-fixture', 1, '{}', i FROM ids;`);
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  type Item = { kind: string; content: { requestId: string } };
  const result = await collectPages<Item>(web, contextPath, headers);
  assert.ok(result.pages.some((page) => page.items.length === 0 && page.nextCursor !== null));
  assert.deepEqual(result.items.map(({ kind, content }) => [kind, content.requestId]),
    [["callback", "request-1"], ["callback", "request-8999"], ["callback", "request-9000"]]);
  assert.ok(!JSON.stringify(result.pages).includes("hidden-storage-digest"));
});

test("worker pagination bounds reads and resumes across an oversized unfinished JSONL line", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("active");
  const { path } = f.worker(tx.transactionId, tx.piSession, { stdout: "Before the oversized line" });
  appendFileSync(path, Buffer.alloc(3 * 1024 * 1024, "z"));
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  type Item = { type?: string; stdout?: string };
  const first = await readJson<Page<Item>>(web, pagePath(transcriptPath, null), headers);
  assert.equal(first.items[0].type, "session");
  assert.ok(first.nextCursor);
  const reads: { offset: number | null; length: number }[] = [];
  const originalRead = fs.readSync;
  fs.readSync = ((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
    reads.push({ offset: position, length });
    return originalRead(fd, buffer, offset, length, position);
  }) as typeof fs.readSync;
  syncBuiltinESMExports();
  try {
    const partial = await collectPages<Item>(web, transcriptPath, headers, 100, first.nextCursor);
    assert.deepEqual(partial.items, [{ stdout: "Before the oversized line" }]);
    assert.ok(partial.pages.some((page) => !page.items.length && page.nextCursor !== null));
    assert.ok(reads.every(({ length }) => length <= 1024 * 1024));
    assert.ok(reads.some(({ offset }) => offset !== null && offset >= 1024 * 1024));
  } finally {
    fs.readSync = originalRead;
    syncBuiltinESMExports();
  }
  appendFileSync(path, '\nmalformed line\n{"stdout":"After the oversized line"}\n{"stdout":"pending"}');
  const finished = await collectPages<Item>(web, transcriptPath, headers, 1, first.nextCursor);
  assert.deepEqual(finished.items.map((item) => item.stdout ?? item.type),
    ["Before the oversized line", "oversized_record", "After the oversized line"]);
});

test("callbacks require a prefixed capability and Web redaction preserves adjacent text", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("active");
  assert.ok(f.store.claim(tx, "fixture-runner"));
  const service = await openDurableCallbacks({ store: f.store } as DurableRuntime, { port: 0 });
  t.after(service.close);
  const phase = (token: string, summary: string) => fetch(`${service.url}/v1/callbacks/phase`, {
    method: "POST", headers: { ...jsonHeaders, authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000),
    body: JSON.stringify({ transactionId: tx.transactionId, sessionId: tx.sessionId, role: tx.role, generation: tx.generation,
      requestId: "report-phase", version: tx.version, phase: "实施", status: "running", summary }),
  });
  const legacy = "a".repeat(43);
  f.store.issueToken(tx);
  f.events.db.prepare("UPDATE transaction_capabilities SET digest = ? WHERE transactionId = ?")
    .run(createHash("sha256").update(legacy).digest(), tx.transactionId);
  assert.doesNotThrow(() => f.store.authenticate(tx, legacy, "phase"));
  const rejected = await phase(legacy, "Legacy callback must be rejected");
  assert.equal(rejected.status, 401);
  assert.deepEqual(await rejected.json(), { error: "invalid_capability" });

  const capability = f.store.issueToken(tx);
  const stdout = `before${capability}after`;
  const accepted = await phase(capability, stdout);
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { version: tx.version + 1, phase: "实施", status: "running" });
  f.worker(tx.transactionId, tx.piSession, { type: "toolResult", stdout });
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  const worker = await collectPages<{ stdout?: string }>(web, transcriptPath, headers);
  const context = await readJson<{ transaction: { summary: string } }>(web, contextPath, headers);
  assert.equal(snapshot.transactions[0].summary, "before[REDACTED]after");
  assert.equal(worker.items[1].stdout, "before[REDACTED]after");
  assert.equal(context.transaction.summary, "before[REDACTED]after");
});

test("worker transcripts require private directories and a matching workspace", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("active");
  const { path, directory, header } = f.worker(tx.transactionId, tx.piSession, { stdout: "Workspace output" });
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  type WorkerPage = Page<unknown> & { sessions: unknown[] };
  assert.equal((await readJson<WorkerPage>(web, transcriptPath, headers)).items.length, 2);
  for (const target of [directory, dirname(directory)]) {
    for (const mode of [0o770, 0o755]) {
      fs.chmodSync(target, mode);
      const page = await readJson<WorkerPage>(web, transcriptPath, headers);
      assert.deepEqual(page.items, []);
      assert.deepEqual(page.sessions, []);
    }
    fs.chmodSync(target, 0o700);
  }
  writeFileSync(path, JSON.stringify({ ...header, cwd: dirname(f.stateDir) }) + "\n");
  const mismatched = await readJson<WorkerPage>(web, transcriptPath, headers);
  assert.deepEqual(mismatched.items, []);
  assert.deepEqual(mismatched.sessions, []);
});

test("worker transcript rejects an alternate directory restored during the read", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("active");
  const { path, directory, header } = f.worker(tx.transactionId, tx.piSession, { stdout: "Original worker transcript" });
  const alternate = join(f.stateDir, "alternate-fixture");
  mkdirSync(alternate, { mode: 0o700 });
  writeFileSync(join(alternate, `${tx.piSession}.jsonl`), JSON.stringify(header) + '\n{"stdout":"Replacement result"}\n');
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  const originalStat = fs.lstatSync;
  let restoredDuringRead = false;
  const statMock = t.mock.method(fs, "lstatSync", (name: Parameters<typeof originalStat>[0], options?: Parameters<typeof originalStat>[1]) => {
    if (name !== path || restoredDuringRead) return originalStat(name, options);
    renameSync(directory, directory + ".original");
    renameSync(alternate, directory);
    try {
      return originalStat(name, options);
    } finally {
      renameSync(directory, alternate);
      renameSync(directory + ".original", directory);
      restoredDuringRead = true;
    }
  });
  syncBuiltinESMExports();
  try {
    const page = await readJson<Page<unknown> & { sessions: unknown[] }>(web, transcriptPath, headers);
    assert.ok(restoredDuringRead, "the original directory must be restored inside the read");
    assert.deepEqual(page.items, []);
    assert.deepEqual(page.sessions, []);
  } finally {
    statMock.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const replacement of ["directory", "symlink", "root directory"] as const) {
  test(`worker transcript rejects a concurrent ${replacement} replacement`, async (t) => {
    const f = storeFixture(t);
    const { tx } = f.admit("active");
    const { path, directory, header } = f.worker(tx.transactionId, tx.piSession, { stdout: "Original worker transcript" });
    const web = await consoleFixture(t, f.stateDir);
    const headers = await web.signIn();
    const first = await readJson<Page<{ type: string }>>(web, pagePath(transcriptPath, null), headers);
    assert.equal(first.items[0].type, "session");
    assert.ok(first.nextCursor);
    const alternate = join(f.stateDir, "outside-sessions");
    mkdirSync(alternate);
    const unpublished = JSON.stringify(header) + '\n{"stdout":"Unpublished replacement transcript"}\n';
    writeFileSync(join(alternate, `${tx.piSession}.jsonl`), unpublished);
    const originalOpen = fs.openSync;
    let swapped = false;
    // Interleave the filesystem mutation after the reader checks the directory and file path.
    fs.openSync = (name, flags, mode) => {
      if (name === path && !swapped) {
        swapped = true;
        const replaced = replacement === "root directory" ? dirname(directory) : directory;
        renameSync(replaced, replaced + ".original");
        if (replacement === "symlink") symlinkSync(alternate, directory, "dir");
        else {
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          writeFileSync(path, unpublished);
        }
      }
      return originalOpen(name, flags, mode);
    };
    syncBuiltinESMExports();
    try {
      const page = await readJson<Page<unknown> & { sessions: unknown[] }>(web, transcriptPath, headers);
      assert.ok(swapped, "replacement must run inside the open call");
      assert.deepEqual(page.items, []);
      assert.deepEqual(page.sessions, []);
    } finally {
      fs.openSync = originalOpen;
      syncBuiltinESMExports();
    }
    assert.equal((await web.request(pagePath(transcriptPath, first.nextCursor), { headers })).status, 400);
  });
}

type SseFrame = { event: string; id?: number; data: { sources?: string[]; cursor?: number } };

async function openEvents(t: TestContext, web: ConsoleFixture, headers: Record<string, string>, cursor: number) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await web.request(`${eventsPath}?cursor=${cursor}`, {
    headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream\b/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  async function next(): Promise<SseFrame | "comment" | null> {
    while (!buffer.includes("\n\n")) {
      const { done, value } = await reader.read();
      if (done) {
        assert.equal(buffer, "", "stream ended mid-frame");
        return null;
      }
      buffer += decoder.decode(value, { stream: true });
    }
    const end = buffer.indexOf("\n\n");
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    if (frame.startsWith(":")) return "comment";
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = /^data: (.+)$/m.exec(frame)?.[1];
    const id = /^id: (\d+)$/m.exec(frame)?.[1];
    assert.ok(event && data, `malformed SSE frame ${frame}`);
    return { event, ...(id === undefined ? {} : { id: Number(id) }), data: JSON.parse(data) };
  }
  return { next, disconnect: () => reader.cancel() };
}

test("SSE hands off snapshot commits, prefers Last-Event-ID, resyncs, and leaves durable writes running", async (t) => {
  const f = storeFixture(t);
  let tx = f.admit("active").tx;
  const web = await consoleFixture(t, f.stateDir, { ringCapacity: 2 });
  const headers = await web.signIn();
  const initial = await readJson<Snapshot>(web, snapshotPath, headers);
  const advance = (phase: string) => {
    f.events.atomic(() => f.store.phase(tx, phase, "running", `Committed ${phase}`, null, null));
    tx = f.store.transaction(tx.transactionId)!;
  };
  advance("回源");
  // No explicit notification: the connection must sample commits made since the snapshot.
  const stream = await openEvents(t, web, headers, initial.cursor);
  const firstId = initial.cursor + 1;
  assert.deepEqual(await stream.next(), { id: firstId, event: "changed", data: { sources: ["events"] } });
  advance("实施");
  web.notify();
  assert.deepEqual(await stream.next(), { id: firstId + 1, event: "changed", data: { sources: ["events"] } });
  await stream.disconnect();

  // The stale query cursor would replay the first change as well. The header skips it.
  const resumed = await openEvents(t, web, { ...headers, "Last-Event-ID": String(firstId) }, initial.cursor);
  assert.deepEqual(await resumed.next(), { id: firstId + 1, event: "changed", data: { sources: ["events"] } });
  await resumed.disconnect();
  advance("独立审查");
  web.notify();
  assert.equal(f.store.transaction(tx.transactionId)?.phase, "独立审查");
  assert.equal(f.store.ledger().entries[0].summary, "Committed 独立审查");

  const stale = await openEvents(t, web, headers, initial.cursor);
  assert.deepEqual(await stale.next(), { event: "resync", data: { cursor: firstId + 2 } });
  assert.equal(await stale.next(), null);
  const refreshed = await readJson<Snapshot>(web, snapshotPath, headers);
  assert.equal(refreshed.cursor, firstId + 2);
  assert.equal(refreshed.transactions[0].phase, "独立审查");
  const live = await openEvents(t, web, headers, refreshed.cursor);
  assert.equal(await live.next(), "comment");
  advance("收尾");
  web.notify();
  assert.deepEqual(await live.next(), { id: refreshed.cursor + 1, event: "changed", data: { sources: ["events"] } });
  await live.disconnect();
});

test("SSE observes newline-terminated transcript appends after a transaction completes", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("finished");
  const { path } = f.worker(tx.transactionId, tx.piSession, { stdout: "Earlier result" });
  const web = await consoleFixture(t, f.stateDir, { pollIntervalMs: 20 });
  const headers = await web.signIn();
  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  const stream = await openEvents(t, web, headers, snapshot.cursor);
  assert.equal(await stream.next(), "comment");
  f.events.atomic(() => f.store.phase(tx, "收尾", "completed", "Finished", null, null));
  assert.deepEqual(await stream.next(), { event: "changed", id: snapshot.cursor + 1, data: { sources: ["events"] } });
  const complete = await readJson<Snapshot>(web, snapshotPath, headers);
  assert.equal(complete.transactions[0].status, "completed");
  appendFileSync(path, '{"stdout":"Late result"}');
  web.notify();
  const beforeNewline = await readJson<Snapshot>(web, snapshotPath, headers);
  assert.equal(beforeNewline.cursor, complete.cursor);
  appendFileSync(path, "\n");
  assert.deepEqual(await stream.next(), { event: "changed", id: complete.cursor + 1, data: { sources: ["transcripts"] } });
  const page = await readJson<Page<{ stdout?: string }>>(web, "/v1/view/transactions/finished/transcript", headers);
  assert.equal(page.items.at(-1)?.stdout, "Late result");
  await stream.disconnect();
});

test("an idle SSE stream ends when the session TTL expires and requires fresh login", async (t) => {
  const web = await consoleFixture(t, temporaryDirectory(t), { sessionTtlMs: 750 });
  const headers = await web.signIn();
  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  const stream = await openEvents(t, web, headers, snapshot.cursor);
  assert.equal(await stream.next(), "comment");
  assert.deepEqual(await stream.next(), { event: "auth_expired", data: {} });
  assert.equal(await stream.next(), null);
  assert.equal((await web.request(snapshotPath, { headers })).status, 401);
  assert.equal((await web.request(`${eventsPath}?cursor=${snapshot.cursor}`, { headers })).status, 401);
  const fresh = await web.signIn();
  assert.notEqual(fresh.cookie, headers.cookie);
  assert.equal((await web.request(snapshotPath, { headers: fresh })).status, 200);
});

test("SSE stops replay immediately if the session expires between queued events", async (t) => {
  const f = storeFixture(t);
  let tx = f.admit("active").tx;
  const ttl = 60_000;
  const web = await consoleFixture(t, f.stateDir, { sessionTtlMs: ttl });
  const headers = await web.signIn();
  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  for (let index = 0; index < 4; index++) {
    f.events.atomic(() => f.store.phase(tx, `Phase ${index}`, "running", "In progress", null, null));
    tx = f.store.transaction(tx.transactionId)!;
    web.notify();
  }
  const latest = await readJson<Snapshot>(web, snapshotPath, headers);
  assert.equal(latest.cursor, snapshot.cursor + 4);
  const started = Date.now();
  let expired = false;
  const clock = t.mock.method(Date, "now", () => started + (expired ? ttl + 1 : 0));
  const write = ServerResponse.prototype.write;
  const writes = t.mock.method(ServerResponse.prototype, "write", function (this: ServerResponse, ...args: Parameters<typeof write>) {
    const result = write.apply(this, args);
    if (typeof args[0] === "string" && args[0].includes("event: changed\n")) expired = true;
    return result;
  });
  try {
    const stream = await openEvents(t, web, headers, snapshot.cursor);
    assert.deepEqual(await stream.next(), { id: snapshot.cursor + 1, event: "changed", data: { sources: ["events"] } });
    assert.deepEqual(await stream.next(), { event: "auth_expired", data: {} });
    assert.equal(await stream.next(), null);
    assert.equal((await web.request(snapshotPath, { headers })).status, 401);
  } finally {
    writes.mock.restore();
    clock.mock.restore();
  }
  assert.equal((await web.request(snapshotPath, { headers })).status, 401);
  assert.equal((await web.request(snapshotPath, { headers: await web.signIn() })).status, 200);
});

test("the authenticated UI uses matching nonces and renders external text without write controls", async (t) => {
  const f = storeFixture(t);
  f.admit("active", hostileText);
  f.store.touchBucket();
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  const response = await web.request("/", { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.ok([...response.headers.keys()].every((key) => !key.startsWith("access-control-")));
  const html = await response.text();
  const policy = response.headers.get("content-security-policy") ?? "";
  const nonce = /script-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(policy)?.[1];
  assert.ok(nonce);
  assert.equal(policy, `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
    "connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  assert.deepEqual([...html.matchAll(/<(script|style)\b([^>]*)>/g)].map((match) => [match[1], match[2]]),
    [["style", ` nonce="${nonce}"`], ["script", ` nonce="${nonce}"`]]);
  assert.ok(!/<form\b|\son\w+\s*=|javascript:/i.test(html));
  assert.deepEqual([...html.matchAll(/<button\b[^>]*>([^<]+)<\/button>/g)].map((match) => match[1]),
    ["Sign out", "Close details", "Load more"]);
  const source = /<script\b[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(source);
  assert.doesNotMatch(source, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|DOMParser)\b/);
  const script = new Script(source, { filename: "web-console-inline.js" });
  const created: Element[] = [];
  class Element {
    textContent = "";
    children: Element[] = [];
    readonly tag: string;
    constructor(tag: string) { this.tag = tag; created.push(this); }
    append(...children: Element[]) { this.children.push(...children); }
    replaceChildren(...children: Element[]) { this.children = children; }
    addEventListener() {}
  }
  const elements = new Map<string, Element>();
  const ready = Promise.withResolvers<void>();
  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  const sandbox = createContext({ document: {
    createElement: (tag: string) => new Element(tag),
    createDocumentFragment: () => new Element("fragment"),
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, new Element("fixture"));
      return elements.get(id);
    },
  }, clearTimeout, setTimeout: () => ready.reject(new Error("UI rendering failed")),
  fetch: async (path: string, request: RequestInit) => {
    assert.equal(path, snapshotPath);
    assert.equal(request.method, undefined);
    return { ok: true, json: async () => snapshot };
  }, EventSource: class {
    constructor() { ready.resolve(); }
    addEventListener() {}
  }, external: hostileText });
  script.runInContext(sandbox);
  await ready.promise;
  new Script('appendDetailItems([{ type: "toolResult", stdout: external }])').runInContext(sandbox);
  assert.ok(created.some((element) => element.tag === "p" && element.textContent === hostileText));
  assert.ok(created.some((element) => element.tag === "pre" && element.textContent.includes(hostileText)));
  assert.ok(!created.some((element) => ["img", "form", "script", "iframe"].includes(element.tag)));
  assert.deepEqual(created.filter((element) => element.tag === "button").map((element) => element.textContent),
    ["View Bucket transcript", "Context", "Worker transcript"]);
});
