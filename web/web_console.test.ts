import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import fs, { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest, ServerResponse } from "node:http";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, Script } from "node:vm";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openDurableCallbacks } from "../durable_callbacks.ts";
import type { DurableRuntime } from "../durable_runtime.ts";
import { DurableStore } from "../durable_store.ts";
import { stableKey } from "../event_router.ts";
import { EventStore, type RouteIntent } from "../event_store.ts";
import { readNativeConfig, resolveOperatorSecret, resolveSecret } from "../native_config.ts";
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
  export const queryPlans = [];
  export const inspectedPaths = new Set();
  export class DatabaseSync extends NativeDatabaseSync {
    constructor(path, options) {
      super(path, options);
      opened.set(path, options?.readOnly);
      this.path = path;
    }
    prepare(sql) {
      const statement = super.prepare(sql);
      const inspect = inspectedPaths.has(this.path) && /^(SELECT t[.]rowid|SELECT .* AS stamp, s[.]rowid)/.test(sql.trim());
      if (!inspect && !sql.includes('s.rowid')) return statement;
      for (const method of ['all', 'get']) {
        const read = statement[method].bind(statement);
        statement[method] = (...args) => {
          if (inspect) queryPlans.push(super.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(({ detail }) => detail));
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
const { opened, payloadReads, queryPlans, inspectedPaths } = await import(sqliteProbe) as {
  opened: Map<string, boolean | undefined>; payloadReads: number[]; queryPlans: string[][]; inspectedPaths: Set<string>;
};

function temporaryDirectory(t: TestContext) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "discord-web-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function consoleFixture(t: TestContext, stateDir: string, options: Partial<WebConsoleOptions> = {}, start = startWebConsole) {
  const server = await start({ stateDir, statePath: join(stateDir, "discord-ask.sqlite3"),
    requireViewerAuth: true, viewerSecret: viewer, operatorSecret: operator, now: () => time, pollIntervalMs: 60_000,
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

function storeFixture(t: TestContext, now = () => time) {
  const stateDir = temporaryDirectory(t);
  const events = new EventStore(join(stateDir, "events.sqlite3"), "test-console");
  t.after(() => events.close());
  const store = new DurableStore(events, { now });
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
  function legacyBucket(conversationId: number | null = null, version = 0) {
    events.db.prepare("INSERT INTO hourly_buckets VALUES (?, ?, ?, ?)").run(hour, conversationId, version, now());
  }
  return { stateDir, events, store, admit, worker, legacyBucket };
}

test("console binds only to IPv4 loopback and enforces viewer HTTP boundaries", async (t) => {
  const stateDir = temporaryDirectory(t);
  for (const host of ["0.0.0.0", "::", "::1", "127.0.0.2", "localhost"]) {
    await assert.rejects(startWebConsole({ host, port: 0, stateDir, statePath: ":memory:", viewerSecret: viewer }), /invalid_web_console_host/);
  }
  await assert.rejects(startWebConsole({ host: "127.0.0.1", port: 0, stateDir, statePath: ":memory:", requireViewerAuth: true }),
    /invalid_web_console_options/);
  const web = await consoleFixture(t, stateDir);
  const paths = ["/", snapshotPath, eventsPath, bucketPath, contextPath, transcriptPath, "/v1/view/timeline",
    "/v1/view/inbox", "/v1/view/transactions", "/v1/view/buckets", `/v1/view/buckets/${hour}/overview`, "/v1/view/raw/inbox/1"];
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
  function save(web: { secretRef?: string; operatorSecretRef?: string }) {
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
  save({});
  assert.deepEqual(readNativeConfig(instancePath).instance.web, {});
  save({ operatorSecretRef });
  assert.deepEqual(readNativeConfig(instancePath).instance.web, { operatorSecretRef });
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

test("snapshot reports checkout or the release pinned at Web console startup", async t => {
  const stateDir = temporaryDirectory(t);
  const checkout = await consoleFixture(t, stateDir, { requireViewerAuth: false });
  const checkoutSnapshot = await readJson<{ runtime: unknown }>(checkout, snapshotPath, {});
  assert.deepEqual(checkoutSnapshot.runtime, { mode: "checkout", releaseId: null, sha: null, shortSha: null,
    builtAt: null, sourceRef: null, lockfileSha256: null, pid: process.pid });

  const dist = temporaryDirectory(t);
  const releases = ["a", "b"].map(character => {
    const releaseId = `${character.repeat(12)}-20261209T102030000Z`;
    const root = join(dist, "releases", releaseId);
    mkdirSync(join(root, "web"), { recursive: true });
    const metadata = { releaseId, sha: character.repeat(40), shortSha: character.repeat(12),
      builtAt: "2026-12-09T10:20:30.000Z", sourceRef: "origin/main", lockfileSha256: "f".repeat(64) };
    writeFileSync(join(root, "release.json"), JSON.stringify({ version: 1, ...metadata, nodeVersion: "v24.0.0" }));
    copyFileSync(new URL("./server.ts", import.meta.url), join(root, "web", "server.ts"));
    for (const name of ["web/reader.ts", "web/stream.ts", "web/redact.ts", "runtime_release.ts", "path_redaction.ts"]) {
      symlinkSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), join(root, name));
    }
    return { root, metadata };
  });
  const [first, second] = releases;
  const current = join(dist, "current");
  symlinkSync(`releases/${first.metadata.releaseId}`, current);
  const imported: typeof import("./server.ts") = await import(pathToFileURL(join(current, "web", "server.ts")).href);
  const web = await consoleFixture(t, stateDir, { requireViewerAuth: false }, imported.startWebConsole);
  const snapshot = () => readJson<{ runtime: unknown }>(web, snapshotPath, {});
  assert.deepEqual((await snapshot()).runtime, { mode: "dist", ...first.metadata, pid: process.pid });
  const next = join(dist, "next");
  symlinkSync(`releases/${second.metadata.releaseId}`, next);
  renameSync(next, current);
  assert.deepEqual((await snapshot()).runtime, { mode: "dist", ...first.metadata, pid: process.pid });
  const restarted: typeof import("./server.ts") = await import(pathToFileURL(join(second.root, "web", "server.ts")).href);
  const replacement = await consoleFixture(t, stateDir, { requireViewerAuth: false }, restarted.startWebConsole);
  assert.deepEqual((await readJson<{ runtime: unknown }>(replacement, snapshotPath, {})).runtime, { mode: "dist", ...second.metadata, pid: process.pid });
});

test("snapshot scrubs path segments and credentials from a release ref while keeping its identity", async t => {
  const stateDir = temporaryDirectory(t);
  const sha = "a".repeat(40);
  const release = { mode: "dist" as const, sha, shortSha: sha.slice(0, 12), releaseId: "aaaaaaaaaaaa-fixture",
    builtAt: "2026-12-09T10:20:30.000Z", sourceRef: "feature/ghp_fakeCredential/Users/fixture/private-project", lockfileSha256: "c".repeat(64) };
  const web = await consoleFixture(t, stateDir, { requireViewerAuth: false, runtime: release });
  const { runtime } = await readJson<{ runtime: unknown }>(web, snapshotPath, {});
  assert.deepEqual(runtime, { ...release, sourceRef: "feature/[REDACTED][LOCAL PATH]", pid: process.pid });
  assert.equal(release.sourceRef, "feature/ghp_fakeCredential/Users/fixture/private-project");
});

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
  const eventTime = new Date(time).toISOString();
  f.events.db.prepare("UPDATE event_routes SET created_at = ? WHERE requestId = ?").run(eventTime, tx.requestId);
  f.events.db.prepare("UPDATE event_deliveries SET created_at = ? WHERE transactionId = ?").run(eventTime, tx.transactionId);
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
  f.legacyBucket(2, 4);
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();

  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  assert.equal(opened.get(statePath), true);
  assert.equal(opened.get(join(f.stateDir, "events.sqlite3")), true);
  assert.equal(snapshot.currentHour, hour);
  assert.ok(snapshot.bucket);
  assert.match(snapshot.bucket.ref, /^~1\.[A-Za-z0-9_-]+$/);
  const { ref: bucketRef, ...bucketFields } = snapshot.bucket;
  assert.deepEqual(bucketFields, { hour, conversationId: 2, ledgerVersion: 4, createdAt: time, ledgerEntryCount: 6 });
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
    ["callback", "approval", "delivery", "route", "eventCallback", "eventCallback", "eventCallback", "subscription", "subscription"]);
  assert.equal(context.items[1].content.approvalId, approval.approvalId);
  assert.equal(context.items[1].content.question, "Review the planned change?");
  assert.equal(context.items[0].content.requestId, "callback-record");
  assert.ok(!Object.hasOwn(context.items[0].content, "digest"));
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
  cursor: { persisted: number; acknowledged: number };
  streamCursor: number;
  currentHour: string;
  bucket: { hour: string; ref: string } | null;
  buckets: { hour: string; ref: string }[];
  ledger: { version: number; entries: { transactionId: string; phase: string; summary: string; ref: string;
    repository: string; objectKind: string; objectNumber: number; githubUrl: string | null; terminalName: string | null }[] };
  transactions: { transactionId: string; ref: string; phase: string; status: string; approvalCount: number; summary: string }[];
  subscriptions: { subscriptionId: string }[];
  historicalSubscriptions: { subscriptionId: string }[];
  recentRoutes: { requestId: string; action: string; status: string }[];
  recentDeliveries: { eventKey: string; receipt: { eventKey: string } }[];
};

test("inbox separates match outcome, successful delivery ACK, routing, and ignored pointers", async (t) => {
  const f = storeFixture(t);
  const { tx, intent } = f.admit("inbox-target");
  f.events.db.exec("UPDATE event_cursor SET persisted = 9, acknowledged = 7");
  const insert = f.events.db.prepare(`INSERT INTO event_inbox
    (position, sequence, deliveryId, repositoryId, objectKind, objectNumber, pointer, status, event, match_outcome, created_at)
    VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`);
  const pointer = { ...intent.pointer, diagnostic: `Bearer ${"a".repeat(28)} ${viewer}`, nested: { token: "private-record" } };
  const fixtures = [
    [1, "processed", "subscribed", "acked"], [2, "processed", "unsubscribed", "routed"],
    [3, "processed", "already_delivered", "unacked"], [4, "processed", "already_delivered", "stale-ack"],
    [5, "untrusted", null, null], [6, "pending", null, null], [7, "ignored", null, null],
    [8, "processed", null, "legacy-sub"], [9, "processed", null, "legacy-route"],
    [10, "duplicate", null, null], [11, "object_gone", null, null],
  ] as const;
  for (const [position, status, outcome, eventKey] of fixtures) {
    const object = status === "ignored" ? { kind: "repository" } : pointer.object;
    insert.run(position, position, `delivery-${position}`, object.kind, "number" in object ? object.number : null,
      JSON.stringify({ ...pointer, object, deliveryId: `delivery-${position}` }), status,
      eventKey ? JSON.stringify({ ...intent.event, eventKey }) : null, outcome, position === 1 ? new Date(time).toISOString() : null);
  }
  const delivery = f.events.db.prepare(`INSERT INTO event_deliveries
    (deliveryRequestId, transactionId, eventKey, payload, ordering, receipt, stale, acked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const [index, eventKey, acknowledged, stale] of [[1, "acked", true, 0], [3, "unacked", false, 0],
    [4, "stale-ack", true, 1], [8, "legacy-sub", false, 0]] as const) {
    delivery.run(`request-${index}`, tx.transactionId, eventKey, JSON.stringify({ ...intent, pointer }), index,
      acknowledged ? JSON.stringify({ eventKey }) : null, stale, index === 1 ? hour : null);
  }
  const route = f.events.db.prepare(`INSERT INTO event_routes (routeKey, eventKey, requestId, payload, action, status)
    VALUES (?, ?, ?, ?, 'CONSULT', 'complete')`);
  route.run("route-2", "routed", "route-request-2", JSON.stringify(intent));
  route.run("route-9", "legacy-route", "route-request-9", JSON.stringify(intent));
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  type Inbox = { position: number; timestamp: string; status: string; matchOutcome: string | null; rawUrl: string;
    deliveries: { transactionId: string; transactionRef: string; acknowledged: boolean; stale: boolean; ackedAt: string | null;
      rawUrl: string }[];
    route: { action: string; decision: { route: { matchKind: string } }; rawUrl: string } | null };
  const path = "/v1/view/inbox";
  const all = await collectPages<Inbox>(web, path, headers, 2);
  assert.deepEqual(all.items.map(({ position }) => position), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  const page = await readJson<Page<Inbox> & { hasMore: boolean; cursor: Snapshot["cursor"] }>(web, `${path}?limit=1`, headers);
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.cursor, { persisted: 9, acknowledged: 7 });
  assert.deepEqual(Object.fromEntries(all.items.map((item) => [item.position, item.matchOutcome])), {
    1: "subscribed", 2: "unsubscribed", 3: "already_delivered", 4: "already_delivered", 5: "untrusted", 6: null,
    7: null, 8: "subscribed", 9: "unsubscribed", 10: "duplicate", 11: "stale",
  });
  const byPosition = new Map(all.items.map((item) => [item.position, item]));
  assert.equal(byPosition.get(7)?.status, "ignored");
  assert.equal(byPosition.get(6)?.status, "pending");
  assert.equal(byPosition.get(2)?.timestamp, "2026-01-01T03:00:00.000Z");
  const ack = byPosition.get(1)!.deliveries[0];
  assert.deepEqual({ ...ack, rawUrl: undefined, deliveryRequestId: undefined, transactionRef: undefined }, {
    transactionId: tx.transactionId, acknowledged: true, stale: false, ackedAt: hour, rawUrl: undefined, deliveryRequestId: undefined,
    transactionRef: undefined,
  });
  assert.match(ack.transactionRef!, /^~1\.[A-Za-z0-9_-]+$/);
  assert.equal(byPosition.get(3)!.deliveries[0].acknowledged, false);
  assert.equal(byPosition.get(4)!.deliveries[0].stale, true);
  const decision = byPosition.get(2)!.route!;
  assert.equal(decision.action, "CONSULT");
  assert.equal(decision.decision.route.matchKind, "matrix");
  for (const [filter, positions] of Object.entries({ subscribed: [8, 1], unsubscribed: [9, 2], delivered: [1], attention: [11, 5, 4] })) {
    const result = await collectPages<Inbox>(web, `${path}?filter=${filter}`, headers);
    assert.deepEqual(result.items.map(({ position }) => position), positions, filter);
  }
  const summary = await readJson<Snapshot & { inboxCounts: unknown }>(web, snapshotPath, headers);
  assert.deepEqual(summary.cursor, page.cursor);
  assert.deepEqual(summary.inboxCounts, { total: 11, subscribed: 2, unsubscribed: 2, pending: 1, delivered: 1, attention: 3 });
  assert.equal(byPosition.get(1)!.rawUrl, "/v1/view/raw/inbox/1");
  const raw = await readJson<{ pointer: Record<string, unknown> }>(web, byPosition.get(1)!.rawUrl, headers);
  assert.equal(raw.pointer.diagnostic, "[REDACTED] [REDACTED]");
  assert.deepEqual(raw.pointer.nested, {});
  const rawDelivery = await readJson<{ deliveryRequestId: string }>(web, ack.rawUrl, headers);
  assert.equal(rawDelivery.deliveryRequestId, "request-1");
  const rawRoute = await readJson<{ routeKey: string }>(web, decision.rawUrl, headers);
  assert.equal(rawRoute.routeKey, "route-2");
  for (const invalid of [`${path}?filter=unknown`, `${path}?filter=all&filter=all`, pagePath(`${path}?filter=subscribed`, page.nextCursor),
    "/v1/view/raw/inbox/01", "/v1/view/raw/inbox/a%2Fb", "/v1/view/raw/unknown/1", "/v1/view/raw/inbox/1?token=ignored"]) {
    assert.equal((await web.request(invalid, { headers })).status, 400, invalid);
  }
  assert.equal((await web.request("/v1/view/raw/inbox/999", { headers })).status, 404);
  const rawResponse = await web.request(byPosition.get(1)!.rawUrl, { headers });
  assert.match(rawResponse.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  for (const endpoint of [path, byPosition.get(1)!.rawUrl]) {
    assert.equal((await web.request(endpoint, { headers, method: "POST" })).status, 405);
    assert.equal((await web.request(endpoint, { headers: { ...headers, origin: "https://example.test" } })).status, 403);
  }
});

test("timeline and list pages clamp limits, keep tied timestamps stable, and reject cross-view cursors", async (t) => {
  const f = storeFixture(t);
  const { tx, intent } = f.admit("active");
  f.admit("queued");
  f.store.phase(tx, "Running", "running", "Working on the issue", null, null);
  const waiting = f.admit("waiting").tx;
  f.store.phase(waiting, "Review", "waiting-approval", "Needs approval", null, "Check scope");
  const blocked = f.admit("blocked").tx;
  f.store.phase(blocked, "Recovery", "waiting-human", "Needs help", null, "Runner unavailable");
  const done = f.admit("done").tx;
  f.store.phase(done, "Finish", "completed", "Concluded", null, null);
  f.legacyBucket();
  f.events.db.exec(`INSERT INTO hourly_buckets VALUES ('2026-01-01T02:00:00Z', NULL, 0, ${time - 3600_000})`);
  const pointer = JSON.stringify({ ...intent.pointer, receivedAt: new Date(time).toISOString() });
  f.events.db.prepare(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 116)
    INSERT INTO event_inbox (position, sequence, deliveryId, repositoryId, objectKind, objectNumber, pointer, status, created_at)
    SELECT i, i, 'delivery-' || i, 1, 'issue', 42, ?, 'pending', CASE WHEN i % 2 = 0 THEN ? END FROM ids`)
    .run(pointer, new Date(time).toISOString());
  f.events.db.prepare(`INSERT INTO event_deliveries (deliveryRequestId, transactionId, eventKey, payload, ordering)
    VALUES ('delivery-one', 'active', 'event-one', ?, 1)`).run(JSON.stringify({ ...intent, pointer: JSON.parse(pointer) }));
  f.events.db.prepare(`INSERT INTO transaction_effects (key, transactionId, kind, target, receipt, created_at)
    VALUES ('discord-one', 'active', 'discord-send', 'channel', 'complete', ?)`).run(time);
  f.events.db.prepare(`INSERT INTO callback_receipts (transactionId, requestId, digest, role, sessionId, generation, receipt, created_at)
    VALUES ('active', 'callback-one', 'secret-digest', 'execution', ?, 1, '{}', ?)`).run(tx.sessionId, time);
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  type Entry = { id: string; category: string; timestamp: string; rawUrl: string; title: string };
  const timelinePath = "/v1/view/timeline";
  for (const path of [timelinePath, "/v1/view/inbox"]) {
    assert.equal((await readJson<Page<Entry>>(web, path, headers)).items.length, 30);
    const max = await readJson<Page<Entry> & { hasMore: boolean }>(web, `${path}?limit=1000`, headers);
    assert.equal(max.items.length, 100);
    assert.equal(max.hasMore, true);
    const last = await readJson<Page<Entry> & { hasMore: boolean }>(web, pagePath(path, max.nextCursor, 100), headers);
    assert.equal(last.items.length, path === timelinePath ? 35 : 16);
    assert.equal(last.nextCursor, null);
    assert.equal(last.hasMore, false);
  }
  const result = await collectPages<Entry>(web, timelinePath, headers, 9);
  assert.equal(new Set(result.items.map(({ id }) => id)).size, 135);
  assert.deepEqual(result.items.slice(0, 9).map(({ category }) => category), Array(9).fill("ledger"));
  assert.deepEqual(result.items.slice(9, 18).map(({ category }) => category),
    ["bucket", "message", "message", "transaction", "transaction", "transaction", "transaction", "transaction", "delivery"]);
  assert.ok(result.items.slice(0, -1).every(({ timestamp, title }) => timestamp === "2026-01-01T03:45:00.000Z" && !!title));
  assert.equal(result.items.at(-1)?.timestamp, "2026-01-01T02:45:00.000Z");
  assert.deepEqual(result.items.filter(({ category }) => category === "inbox").map(({ rawUrl }) => Number(rawUrl.split("/").at(-1))),
    Array.from({ length: 116 }, (_, index) => 116 - index));
  for (const entry of result.items.slice(0, 9)) await readJson(web, entry.rawUrl, headers);
  const selection = await collectPages<Entry>(web, `${timelinePath}?types=delivery,message`, headers);
  assert.deepEqual(selection.items.map(({ category }) => category), ["message", "message", "delivery"]);
  const firstCursor = result.pages[0].nextCursor!;
  assert.equal((await web.request(pagePath(`${timelinePath}?types=inbox`, firstCursor), { headers })).status, 400);
  const base64url = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const alternate = firstCursor.slice(0, -1) + base64url[base64url.indexOf(firstCursor.at(-1)!) + 1];
  assert.equal((await web.request(pagePath(timelinePath, alternate), { headers })).status, 400);
  for (const query of ["types=", "types=inbox,inbox", "types=invalid", "limit=1.5", "limit=0", "limit=01", "cursor="]) {
    assert.equal((await web.request(`${timelinePath}?${query}`, { headers })).status, 400, query);
  }
  const list = "/v1/view/transactions";
  type TxItem = { transactionId: string; waitingReason: string | null };
  for (const [status, ids] of Object.entries({ all: ["done", "blocked", "waiting", "queued", "active"],
    active: ["blocked", "waiting", "queued", "active"], running: ["active"], queued: ["queued"], waiting: ["blocked", "waiting"], completed: ["done"] })) {
    const transactions = await collectPages<TxItem>(web, `${list}?status=${status}`, headers);
    assert.deepEqual(transactions.items.map(({ transactionId }) => transactionId), ids, status);
  }
  const snapshot = await readJson<Snapshot & { transactionCounts: unknown }>(web, snapshotPath, headers);
  assert.deepEqual(snapshot.transactionCounts, { total: 5, running: 1, queued: 1, waitingApproval: 1, waitingHuman: 1,
    waitingExternal: 0, completed: 1, cancelled: 0 });
});

test("timeline folds heartbeat runs before pagination while transaction audit retains every receipt", async (t) => {
  let now = time;
  const f = storeFixture(t, () => now);
  const { tx } = f.admit("active");
  f.admit("other");
  assert.ok(f.store.claim(tx, "fixture-runner"));
  const bus = { subscribe: f.events.subscribe.bind(f.events) };
  const service = await openDurableCallbacks({ bus, store: f.store } as DurableRuntime, { port: 0 });
  t.after(service.close);
  const token = f.store.issueToken(tx);
  async function callback(scope: "phase" | "heartbeat" | "subscriptions", requestId: string, data = {}) {
    const response = await fetch(`${service.url}/v1/callbacks/${scope}`, {
      method: "POST", headers: { ...jsonHeaders, authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({ transactionId: tx.transactionId, sessionId: tx.sessionId, role: tx.role,
        generation: tx.generation, requestId, ...data }),
    });
    assert.equal(response.status, 200, requestId);
    return response.json();
  }
  const phase = { phase: "Validate", status: "running", summary: "Work progressed", heartbeat: true };
  await callback("phase", "phase-start", { ...phase, version: tx.version });
  const heartbeatIds = Array.from({ length: 36 }, (_, index) => `heartbeat-${index + 1}`);
  for (const requestId of heartbeatIds) {
    now++;
    await callback("heartbeat", requestId);
  }
  const firstRunLatest = now;
  // The version change matters even though the status and phase name remain the same.
  await callback("phase", "phase-progress", { ...phase, version: tx.version + 1 });
  const heartbeatBeforeSubscription = await callback("heartbeat", "heartbeat-before-subscription");
  const subscription = await callback("subscriptions", "subscribe", {
    operation: "register", eventActions: [{ event: "issues", actions: ["closed"] }],
  });
  assert.ok(subscription.subscriptionId);
  assert.equal(subscription.activationSequence, 0);
  await callback("heartbeat", "heartbeat-final");
  const latestReceipt = await callback("heartbeat", "heartbeat-latest");
  assert.deepEqual(latestReceipt, heartbeatBeforeSubscription);
  assert.deepEqual(await callback("heartbeat", "heartbeat-latest"), latestReceipt);

  const db = f.events.db;
  const legacy = db.prepare("INSERT INTO callback_receipts VALUES (?, ?, 'fixture-digest', ?, ?, ?, ?, ?)");
  const oldHeartbeat = { leaseUntil: time + 60_000, version: tx.version + 1, phase: "Validate", status: "running" };
  legacy.run("other", "other-tx", tx.role, tx.sessionId, tx.generation, JSON.stringify(oldHeartbeat), time - 1);
  legacy.run("active", "other-role", "review", tx.sessionId, tx.generation, JSON.stringify(oldHeartbeat), time - 1);
  legacy.run("active", "other-session", tx.role, "old-session", tx.generation, JSON.stringify(oldHeartbeat), time - 1);
  legacy.run("active", "other-generation", tx.role, tx.sessionId, tx.generation + 1, JSON.stringify(oldHeartbeat), time - 1);
  legacy.run("active", "status-change", tx.role, tx.sessionId, tx.generation,
    JSON.stringify({ ...oldHeartbeat, status: "waiting-approval" }), time - 2);
  legacy.run("active", "before-status-change", tx.role, tx.sessionId, tx.generation, JSON.stringify(oldHeartbeat), time - 3);
  legacy.run("active", "legacy-malformed", tx.role, tx.sessionId, tx.generation, "{", time - 4);
  db.prepare(`INSERT INTO transaction_effects (key, transactionId, kind, target, receipt, created_at)
    VALUES ('discord-update', 'active', 'discord-send', 'channel', 'complete', ?)`).run(time);

  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  type Item = { id: string; title: string; rawUrl: string; transactionId: string; status: string; summary: string; role: string; timestamp: string };
  const path = "/v1/view/timeline?types=message";
  const firstPage = await readJson<Page<Item>>(web, pagePath(path, null, 7), headers);
  assert.deepEqual(firstPage.items.map(({ title }) => title), [
    "Worker heartbeat", "Worker callback", "Worker heartbeat", "Worker callback", "Worker heartbeat", "Worker callback", "discord-send",
  ]);
  assert.equal(firstPage.items[4].timestamp, new Date(firstRunLatest).toISOString());
  const { items } = await collectPages<Item>(web, path, headers, 2);
  assert.deepEqual(items.slice(0, firstPage.items.length), firstPage.items);
  assert.equal(new Set(items.map(({ id }) => id)).size, 14);
  const records = await Promise.all(items.map((item) => readJson<{ requestId?: string; key?: string; receipt?: unknown }>(web, item.rawUrl, headers)));
  assert.deepEqual(records.map(({ requestId, key }) => requestId ?? key), [
    "heartbeat-latest", "subscribe", "heartbeat-before-subscription", "phase-progress", "heartbeat-36", "phase-start", "discord-update",
    "other-generation", "other-session", "other-role", "other-tx", "status-change", "before-status-change", "legacy-malformed",
  ]);
  assert.deepEqual(records[0].receipt, latestReceipt);
  assert.deepEqual(records[1].receipt, subscription);
  assert.deepEqual(records[2].receipt, heartbeatBeforeSubscription);
  assert.equal(items[9].role, "review");
  assert.equal(items[10].transactionId, "other");
  assert.deepEqual([items[11].status, items[11].summary], ["waiting-approval", "Validate"]);

  const audit = await collectPages<{ kind: string; content: { requestId: string }; rawUrl: string }>(web, contextPath, headers, 10);
  const heartbeats = audit.items.filter(({ kind, content }) => kind === "callback" && content.requestId.startsWith("heartbeat-"));
  assert.deepEqual(heartbeats.map(({ content }) => content.requestId),
    [...heartbeatIds, "heartbeat-before-subscription", "heartbeat-final", "heartbeat-latest"]);
  const oldest = await readJson<{ requestId: string; receipt: typeof oldHeartbeat }>(web, heartbeats[0].rawUrl, headers);
  assert.equal(oldest.requestId, "heartbeat-1");
  assert.deepEqual({ ...oldest.receipt, leaseUntil: null }, { ...oldHeartbeat, leaseUntil: null, ok: true, directive: "continue" });
  assert.ok(oldest.receipt.leaseUntil > time);
});

test("transaction and legacy timeline continuations seek indexed timestamps and tied rowids", async (t) => {
  const f = storeFixture(t);
  f.admit("original");
  const { db } = f.events;
  // Build old rows before reopening the stores, then verify the upgrade can be repeated.
  db.exec(`DROP INDEX transactions_updated; DROP INDEX event_inbox_timeline; DROP INDEX event_deliveries_timeline;
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 6000)
    INSERT INTO event_inbox (position, deliveryId, repositoryId, objectKind, pointer, status)
    SELECT i, 'legacy-' || i, 1, 'issue', '{"receivedAt":"2026-01-01T03:45:00Z"}', 'processed' FROM ids;
    INSERT INTO event_deliveries (deliveryRequestId, transactionId, eventKey, payload, ordering)
    SELECT 'legacy-' || position, 'original', 'legacy-' || position, '{"pointer":{"receivedAt":"2026-01-01T03:45:00.000Z"}}',
      position FROM event_inbox;
    INSERT INTO event_deliveries (deliveryRequestId, transactionId, eventKey, payload, ordering)
      VALUES ('legacy-broken', 'original', 'legacy-broken', 'malformed pointer', 7000);`);
  f.admit("first-tie");
  f.admit("second-tie");
  db.exec("UPDATE transactions SET updated_at = updated_at - 1 WHERE transactionId = 'original'");
  new DurableStore(f.events);
  new DurableStore(f.events);
  // A malformed legacy payload sorts to the unbounded tail instead of failing the index build.
  assert.deepEqual(db.prepare(`SELECT coalesce(CAST(round(unixepoch(created_at, 'subsec') * 1000) AS INTEGER),
    CAST(round(unixepoch(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.pointer.receivedAt') END, 'subsec') * 1000) AS INTEGER),
    -8640000000000000) AS stamp FROM event_deliveries WHERE deliveryRequestId = 'legacy-broken'`).get()?.stamp,
    -8640000000000000);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN ('event_deliveries_timeline', 'event_inbox_timeline', 'transactions_updated') ORDER BY name")
    .all().map(({ name }) => name), ["event_deliveries_timeline", "event_inbox_timeline", "transactions_updated"]);
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  const path = join(f.stateDir, "events.sqlite3");
  inspectedPaths.add(path);
  t.after(() => inspectedPaths.delete(path));
  const verifyPlans = (index: string, continuation: boolean) => {
    const plans = queryPlans.splice(0).flat();
    assert.ok(plans.length, "expected captured query plans");
    assert.ok(plans.some((plan) => plan.includes(`USING INDEX ${index}`)), JSON.stringify(plans));
    assert.ok(plans.every((plan) => !plan.includes("TEMP B-TREE")), JSON.stringify(plans));
    if (continuation) assert.ok(plans.some((plan) => plan.includes(`USING INDEX ${index}`) && plan.includes("rowid<?")), JSON.stringify(plans));
  };
  for (const [category, index] of [["inbox", "event_inbox_timeline"], ["delivery", "event_deliveries_timeline"]]) {
    const timeline = `/v1/view/timeline?types=${category}`;
    const first = await readJson<Page<{ id: string }>>(web, pagePath(timeline, null, 1), headers);
    verifyPlans(index, false);
    const next = await readJson<Page<{ id: string }>>(web, pagePath(timeline, first.nextCursor, 1), headers);
    verifyPlans(index, true);
    assert.equal(first.items[0].id, `${category}:${category === "inbox" ? 1 : 2}:6000`);
    assert.equal(next.items[0].id, `${category}:${category === "inbox" ? 1 : 2}:5999`);
  }
  const transactions = "/v1/view/transactions";
  const first = await readJson<Page<{ transactionId: string }>>(web, pagePath(transactions, null, 1), headers);
  verifyPlans("transactions_updated", false);
  const next = await readJson<Page<{ transactionId: string }>>(web, pagePath(transactions, first.nextCursor, 2), headers);
  verifyPlans("transactions_updated", true);
  assert.equal(first.items[0].transactionId, "second-tie");
  assert.deepEqual(next.items.map((row) => row.transactionId), ["first-tie", "original"]);
});

test("transaction context pages across Phase callbacks and receipts in chronological keyset order", async (t) => {
  const f = storeFixture(t);
  const { tx, intent } = f.admit("active");
  const { db } = f.events;
  const launchKey = stableKey("launch", tx.transactionId, tx.generation, null, tx.version);
  const launchReceipt = { terminal: "worker-launch", boundVersion: tx.version + 1 };
  db.prepare(`INSERT INTO transaction_effects (key, transactionId, kind, target, receipt, created_at)
    VALUES (?, ?, 'runner-launch', ?, ?, ?)`).run(launchKey, tx.transactionId, launchReceipt.terminal, JSON.stringify(launchReceipt), time - 1);
  const approval = f.store.openApproval(tx, "ask-approval", "work", "Review the planned change?", "maintainers", intent.state);
  const addCallback = db.prepare(`INSERT INTO callback_receipts VALUES (?, ?, 'fixture-digest', 'execution', ?, ?, ?, ?)`);
  for (let i = 0; i < 30; i++) {
    const offset = i < 2 ? 2 - i : Math.min(i + 1, 27);
    addCallback.run(tx.transactionId, `phase-${i}`, tx.sessionId, tx.generation,
      JSON.stringify({ phase: `Phase ${i}`, status: "running", summary: `Completed step ${i}`, version: i + 1 }), time + offset);
  }
  const tiedTime = time + 27;
  db.prepare(`INSERT INTO event_deliveries (deliveryRequestId, transactionId, eventKey, payload, ordering)
    VALUES ('follow-up', ?, 'follow-up', ?, 1)`).run(tx.transactionId,
    JSON.stringify({ pointer: { ...intent.pointer, receivedAt: new Date(tiedTime).toISOString() } }));
  db.prepare(`INSERT INTO approval_audit (approvalId, evidence, reply, outcome, created_at, transactionId)
    VALUES (?, 'discord-interaction:fixture', 'Plain approval reply', 'recorded', ?, ?)`).run(approval.approvalId, tiedTime + 1, tx.transactionId);
  db.prepare("INSERT INTO transaction_recovery_audit VALUES (?, 1, 1, '{}', 'Manual recovery evidence', ?)").run(tx.transactionId, tiedTime + 2);
  f.events.route(intent);
  db.prepare("UPDATE event_routes SET created_at = ? WHERE requestId = ?").run(new Date(tiedTime + 3).toISOString(), tx.requestId);
  f.events.subscribe({ ...tx, ...intent.ref, replayAfter: 0, requestId: "subscribe", eventActions: [{ event: "issues", actions: ["edited"] }] });

  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  type Entry = { kind: string; position: number; timestamp: number | null; rawUrl?: string; content: Record<string, unknown> };
  type ContextPage = Page<Entry> & { hasMore: boolean };
  const first = await readJson<ContextPage>(web, pagePath(contextPath, null, 30), headers);
  assert.equal(first.items.length, 30);
  assert.equal(first.hasMore, true);
  assert.ok(first.nextCursor);
  const second = await readJson<ContextPage>(web, pagePath(contextPath, first.nextCursor, 30), headers);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextCursor, null);
  const entries = [...first.items, ...second.items];
  assert.deepEqual(entries.map(({ kind, position, timestamp }) => [kind, position, timestamp]), [
    ["effect", 1, time - 1], ["approval", 1, time], ["callback", 2, time + 1], ["callback", 1, time + 2],
    ...Array.from({ length: 28 }, (_, i) => ["callback", i + 3, time + Math.min(i + 3, 27)]),
    ["delivery", 1, tiedTime], ["approvalAudit", 1, tiedTime + 1], ["recovery", 1, tiedTime + 2], ["route", 1, tiedTime + 3],
    ["eventCallback", 1, null], ["subscription", 1, null],
  ]);
  assert.deepEqual(first.items[0].content.receipt, JSON.stringify(launchReceipt));
  assert.ok(first.items[0].rawUrl);
  await readJson(web, first.items[0].rawUrl, headers);
  assert.equal(second.items[0].content.requestId, "phase-28");
  const approvalAudit = entries.find(({ kind }) => kind === "approvalAudit")!.content;
  assert.deepEqual([approvalAudit.reply, approvalAudit.evidence], ["Plain approval reply", "discord-interaction:fixture"]);
  assert.equal(entries.find(({ kind }) => kind === "recovery")!.content.evidence, "Manual recovery evidence");
  const crossSourceTie = await readJson<ContextPage>(web, pagePath(contextPath, null, 32), headers);
  assert.ok(crossSourceTie.nextCursor);
  assert.deepEqual(crossSourceTie.items, entries.slice(0, 32));
  const afterTie = await readJson<ContextPage>(web, pagePath(contextPath, crossSourceTie.nextCursor, 32), headers);
  assert.deepEqual(afterTie.items, entries.slice(32));
  const untimed = await readJson<ContextPage>(web, pagePath(contextPath, null, 37), headers);
  assert.ok(untimed.nextCursor);
  assert.deepEqual((await readJson<ContextPage>(web, pagePath(contextPath, untimed.nextCursor, 37), headers)).items, entries.slice(37));
  const tampered = `9${first.nextCursor.slice(1)}`;
  assert.equal((await web.request(pagePath(contextPath, tampered, 30), { headers })).status, 400);
});

test("the overview backfills legacy Discord approval views and reports pending edits with their original message link", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("active");
  f.admit("unrelated");
  const approvalId = stableKey("legacy approval");
  const approvalSend = `approval-message:${approvalId}`;
  const presentedView = `approval-view:${approvalId}:1`;
  const approvalEdit = `approval-view:${approvalId}:2`;
  const pendingEdit = `approval-view:${approvalId}:3`;
  const mappedEdit = `approval-view:${approvalId}:4`;
  const blockerSend = `blocker:${tx.transactionId}:3`;
  const guild = "100000000000000001";
  const channel = "100000000000000002";
  const thread = "100000000000000003";
  const message = "100000000000000004";
  const { db } = f.events;
  db.prepare(`INSERT INTO approvals (approvalId, transactionId, generation, version, scope, question, approverGroup, fingerprint, requestedAt)
    VALUES (?, ?, 1, 2, 'work', 'Approve work?', 'group', 'fingerprint', ?)`).run(approvalId, tx.transactionId, time);
  const add = db.prepare(`INSERT INTO transaction_effects (key, transactionId, kind, target, receipt, created_at)
    VALUES (?, NULL, ?, ?, ?, ?)`);
  add.run(approvalSend, "discord-send", channel, message, time);
  add.run(presentedView, "discord-approval-view", approvalSend, "presented", time + 1);
  add.run(approvalEdit, "discord-edit", message, "presented", time + 2);
  add.run(pendingEdit, "discord-edit", message, null, time + 3);
  add.run(mappedEdit, "discord-edit", message, null, time + 4);
  add.run(blockerSend, "discord-send", channel, "blocker-message", time + 5);
  add.run("blocker:unrelated:5", "discord-send", channel, "other-message", time + 5);
  add.run("daily-thread:channel:2026-01-01", "discord-thread", channel, thread, time);
  const map = db.prepare("INSERT INTO discord_message_mappings (key,channel_id,message_id,thread_id) VALUES (?, ?, ?, ?)");
  map.run(approvalSend, channel, message, thread);
  map.run(mappedEdit, channel, message, thread);
  map.run(blockerSend, channel, "blocker-message", thread);
  db.prepare(`INSERT INTO callback_receipts VALUES (?, 'worker-phase', 'fixture-digest', 'execution', ?, 1, ?, ?)`).run(
    tx.transactionId, tx.sessionId, JSON.stringify({ version: 2, phase: "Independent review", status: "running" }), time + 6);
  new DurableStore(f.events);
  new DurableStore(f.events);
  const web = await consoleFixture(t, f.stateDir, { discordGuildId: guild });
  const headers = await web.signIn();
  const { transactions } = await readJson<Snapshot>(web, snapshotPath, headers);
  const detail = `/v1/view/transactions/${transactions.find((row) => row.transactionId === tx.transactionId)!.ref}`;
  const overviewPath = `${detail}/overview`;
  assert.equal((await web.request(overviewPath)).status, 401);
  assert.equal((await web.request(`${overviewPath}?limit=1`, { headers })).status, 400);
  type Message = { id: string; kind: string; channelId: string | null; messageId: string | null; threadId: string | null;
    discordUrl: string | null; messageSummary: string; phase?: string; status?: string };
  type Overview = { transaction: unknown; agentStatus: unknown; sentMessages: Message[]; sentMessagesHasMore: boolean; rawUrl: string };
  payloadReads.length = 0;
  const overview = await readJson<Overview>(web, overviewPath, headers);
  assert.deepEqual(payloadReads, []);
  const { items, nextCursor: _next, hasMore: _more, ...fields } = await readJson<Overview & Page<{ kind: string }> & { hasMore: boolean }>(web, `${detail}/context`, headers);
  assert.ok(items.some((row) => row.kind === "approval"));
  assert.deepEqual(overview, fields);
  assert.deepEqual(overview.sentMessages.map(({ id, kind, messageId, status }) => [id, kind, messageId, status]), [
    ["worker-phase", "callback", null, "running"], [blockerSend, "discord-send", "blocker-message", "completed"],
    [mappedEdit, "discord-edit", message, "completed"], [pendingEdit, "discord-edit", message, "pending"],
    [approvalEdit, "discord-edit", message, "completed"], [presentedView, "discord-approval-view", message, "completed"],
    [approvalSend, "discord-send", message, "completed"],
  ]);
  const pending = overview.sentMessages.find(({ id }) => id === pendingEdit)!;
  assert.deepEqual([pending.channelId, pending.threadId, pending.discordUrl],
    [channel, thread, `https://discord.com/channels/${guild}/${thread}/${message}`]);
  const callback = overview.sentMessages[0];
  assert.deepEqual([callback.phase, callback.status, callback.messageSummary], ["Independent review", "running", "Independent review"]);
  assert.equal(overview.sentMessagesHasMore, false);
});

test("transaction evidence and observe detail fetches open zero worker transcript files", async t => {
  const f = storeFixture(t);
  const { tx } = f.admit("evidence-active");
  f.events.db.prepare(`UPDATE transactions SET object_kind = 'discord_request',
    envelope = json_set(envelope, '$.object.kind', 'discord_request') WHERE transactionId = ?`).run(tx.transactionId);
  f.events.db.prepare(`INSERT INTO callback_receipts VALUES (?, 'phase-done', 'fixture-digest', 'execution', ?, 1, ?, ?)`).run(
    tx.transactionId, tx.sessionId, JSON.stringify({ status: "completed", summary: "Fixture completion" }), time);
  f.store.beginEffect(`work:${tx.transactionId}:evidence`, tx.transactionId, "work", "fixture target");
  const { path: transcript } = f.worker(tx.transactionId, tx.piSession,
    { type: "message", message: { role: "assistant", content: "Synthetic private worker summary" } });
  const web = await consoleFixture(t, f.stateDir, { requireViewerAuth: false });
  const { transactions } = await readJson<Snapshot>(web, snapshotPath, {});
  const ref = transactions.find(row => row.transactionId === tx.transactionId)!.ref;
  const detail = `/v1/view/transactions/${ref}`;
  const open = fs.openSync;
  let transcriptOpens = 0;
  const probe = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (args[0] === transcript) transcriptOpens++;
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    const { openWebReader } = await import("./reader.ts");
    const reader = openWebReader({ stateDir: f.stateDir, statePath: join(f.stateDir, "discord-ask.sqlite3") });
    try {
      assert.equal(reader.transactionEvidence(tx.transactionId, { limit: 10 })?.latestWorkerSummary, null);
      assert.equal(transcriptOpens, 0);
    } finally { reader.close(); }
    type EvidencePage = Page<{ kind: string }> & { latestWorkerSummary: string | null };
    const first = await readJson<EvidencePage>(web, `${detail}/evidence?limit=1`, {});
    assert.equal(first.latestWorkerSummary, null);
    assert.ok(first.nextCursor);
    const second = await readJson<EvidencePage>(web, `${detail}/evidence?cursor=${first.nextCursor}`, {});
    assert.equal(second.latestWorkerSummary, null);
    assert.deepEqual([...first.items, ...second.items].map(item => item.kind).sort(), ["callback", "effect"]);
    assert.equal((await web.request(`${detail}/context?cursor=${first.nextCursor}`)).status, 400);
    assert.equal((await web.request(`${detail}/evidence`, { method: "POST" })).status, 405);
    assert.equal(transcriptOpens, 0);
    // @ts-expect-error The standalone CLI uses native ESM JavaScript.
    const { observe } = await import("../.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs");
    const visited: string[] = [];
    const report = await observe({ baseUrl: web.origin, fetcher: async (url: URL, init: RequestInit) => {
      visited.push(url.pathname);
      const before = transcriptOpens;
      const response = await fetch(url, init);
      if (url.pathname.endsWith("/evidence")) assert.equal(transcriptOpens, before);
      return response;
    } });
    assert.equal(report.evidenceEndpointStatus, "available");
    assert.deepEqual(visited, [snapshotPath, `${detail}/evidence`]);
    const overview = await readJson<{ latestWorkerSummary: string | null }>(web, `${detail}/overview`, {});
    assert.equal(overview.latestWorkerSummary, "Synthetic private worker summary");
    assert.ok(transcriptOpens > 0, "positive control must observe a real overview opening the transcript");
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test("transaction evidence projects runner exits and presentation receipts without private payloads", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("evidence-crash");
  const guild = "100000000000000001";
  const channelId = "100000000000000002";
  const messageId = "100000000000000004";
  const privateDiagnostic = "runner diagnostic ghp_fixtureOnly012345678901234567890xyz";
  const { db } = f.events;
  const effect = db.prepare(`INSERT INTO transaction_effects (key, transactionId, kind, target, receipt, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`);
  effect.run(`runner-crash:${tx.transactionId}:t1`, tx.transactionId, "runner-crash", "t1",
    JSON.stringify({ exitCode: 66, generation: 1, version: 3, terminal: "terminal-fixture", consecutiveCrashes: 2,
      diagnostic: privateDiagnostic }), time + 10);
  effect.run("discord-send:evidence-crash:1", tx.transactionId, "discord-send", channelId,
    JSON.stringify({ channelId, messageId }), time + 20);
  effect.run("discord-send:evidence-crash:2", tx.transactionId, "discord-send", channelId, null, time + 30);
  const web = await consoleFixture(t, f.stateDir, { discordGuildId: guild, requireViewerAuth: false });
  const { transactions } = await readJson<Snapshot>(web, snapshotPath, {});
  const ref = transactions.find((row) => row.transactionId === tx.transactionId)!.ref;
  const detail = `/v1/view/transactions/${ref}`;
  type RunnerExit = { exitCode: number | null; generation: number | null; version: number | null;
    consecutiveCrashes: number | null; recordedAt: number | null };
  type Evidence = Page<{ kind: string }> & { latestWorkerSummary: string | null; presentationReceiptCount: number;
    latestPresentationStatus: string | null; runnerExits: RunnerExit[]; runnerAbnormalExitCount: number };
  const evidence = await readJson<Evidence>(web, `${detail}/evidence`, {});
  assert.equal(evidence.latestWorkerSummary, null);
  assert.deepEqual(evidence.runnerExits,
    [{ exitCode: 66, generation: 1, version: 3, consecutiveCrashes: 2, recordedAt: time + 10 }]);
  assert.deepEqual(Object.keys(evidence.runnerExits[0]), ["exitCode", "generation", "version", "consecutiveCrashes", "recordedAt"]);
  assert.equal(evidence.runnerAbnormalExitCount, 1);
  // The whole evidence payload must stay free of terminal addresses and diagnostics, including effect items.
  for (const output of [JSON.stringify(evidence), JSON.stringify(evidence.items)]) {
    for (const marker of ["terminal-fixture", privateDiagnostic, "diagnostic"]) assert.ok(!output.includes(marker));
  }
  assert.equal(evidence.presentationReceiptCount, 1);
  assert.equal(evidence.latestPresentationStatus, "pending");
  const overview = await readJson<{ latestWorkerSummary: string | null; runnerExits: RunnerExit[]; presentationReceiptCount: number;
    latestPresentationStatus: string | null }>(web, `${detail}/overview`, {});
  assert.equal(overview.latestWorkerSummary, null);
  assert.deepEqual(overview.runnerExits, evidence.runnerExits);
  assert.deepEqual([overview.presentationReceiptCount, overview.latestPresentationStatus], [1, "pending"]);
  const quiet = f.admit("evidence-quiet");
  const quietRef = (await readJson<Snapshot>(web, snapshotPath, {})).transactions
    .find((row) => row.transactionId === quiet.tx.transactionId)!.ref;
  const quietEvidence = await readJson<Evidence>(web, `/v1/view/transactions/${quietRef}/evidence`, {});
  assert.deepEqual([quietEvidence.runnerExits, quietEvidence.runnerAbnormalExitCount, quietEvidence.presentationReceiptCount,
    quietEvidence.latestPresentationStatus], [[], 0, 0, null]);
  assert.equal(quietEvidence.latestWorkerSummary, null);
});

test("transaction evidence counts abnormal runner exits beyond the display window and observe fails the no-crash gate", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("evidence-many-crashes");
  const terminal = "latest-20-terminal-marker";
  const diagnostic = "latest-20-diagnostic-marker";
  const { db } = f.events;
  db.prepare(`UPDATE transactions SET object_kind = 'discord_request',
    envelope = json_set(envelope, '$.object.kind', 'discord_request') WHERE transactionId = ?`).run(tx.transactionId);
  const effect = db.prepare(`INSERT INTO transaction_effects (key, transactionId, kind, target, receipt, created_at)
    VALUES (?, ?, 'runner-crash', ?, ?, ?)`);
  for (let index = 0; index < 21; index++) {
    effect.run(`runner-crash:${tx.transactionId}:${index}`, tx.transactionId, terminal,
      JSON.stringify({ exitCode: index === 0 ? 66 : 0, generation: 1, version: index, consecutiveCrashes: 1,
        terminal, diagnostic }), time + index);
  }
  const web = await consoleFixture(t, f.stateDir, { requireViewerAuth: false });
  const { openWebReader } = await import("./reader.ts");
  const reader = openWebReader({ stateDir: f.stateDir, statePath: join(f.stateDir, "discord-ask.sqlite3") });
  try {
    const evidence = reader.transactionEvidence(tx.transactionId, { limit: 100 })!;
    assert.equal(evidence.runnerExits.length, 20);
    assert.ok(evidence.runnerExits.every((exit) => exit.exitCode === 0));
    assert.equal(evidence.runnerAbnormalExitCount, 1);
    assert.ok(!JSON.stringify(evidence).includes(terminal));
    assert.ok(!JSON.stringify(evidence).includes(diagnostic));
    const context = reader.transactionContext(tx.transactionId, { limit: 100 })!;
    assert.ok(JSON.stringify(context).includes(diagnostic), "the authorized context view keeps the full receipt");
  } finally { reader.close(); }
  // @ts-expect-error The standalone CLI uses native ESM JavaScript.
  const { main } = await import("../.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs");
  const gate = await main(["observe", "--base-url", web.origin, "--expect-no-runner-crash"]);
  assert.equal(gate.code, 1, gate.output);
  const failures = JSON.parse(gate.output).reconciliation.failures;
  assert.deepEqual(failures.map((failure: { check: string }) => failure.check), ["expectNoRunnerCrash"]);
  assert.match(failures[0].note, /1 abnormal exit\(s\), beyond the latest receipts/);
  const staleWindow = JSON.parse(gate.output).discordRequests[0];
  assert.equal(staleWindow.runnerAbnormalExitCount, 1);
  assert.ok(staleWindow.runnerExits.every((exit: { exitCode: number }) => exit.exitCode === 0));
  // Version skew: the same capped window without the aggregate (the previous reader shape) must fail closed.
  const legacyFetcher = async (url: URL, init: RequestInit) => {
    const response = await fetch(url, init);
    if (!url.pathname.endsWith("/evidence")) return response;
    const page = await response.json() as Record<string, unknown>;
    delete page.runnerAbnormalExitCount;
    return Response.json(page);
  };
  const legacyGate = await main(["observe", "--base-url", web.origin, "--expect-no-runner-crash"], { fetcher: legacyFetcher });
  assert.equal(legacyGate.code, 1, legacyGate.output);
  const legacyFailures = JSON.parse(legacyGate.output).reconciliation.failures;
  assert.deepEqual(legacyFailures.map((failure: { check: string }) => failure.check), ["expectNoRunnerCrash"]);
  assert.match(legacyFailures[0].note, /authoritative crash count is unavailable/);
  assert.equal(JSON.parse(legacyGate.output).discordRequests[0].runnerExits.length, 20);
});

test("worker summaries find late directory entries and skip scans on direct and cached reads", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("active");
  const message = (content: string) => ({ type: "message", message: { role: "assistant", content } });
  for (let i = 0; i < 4096; i++) f.worker(tx.transactionId, `old-${i}`, message(`Historical summary ${i}`));
  const { directory, path } = f.worker(tx.transactionId, tx.piSession, message("Current worker summary"));
  const prefixed = join(directory, `2026-01-01_${tx.piSession}.jsonl`);
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  const summary = async () => (await readJson<{ latestWorkerSummary: string | null }>(
    web, "/v1/view/transactions/active/overview", headers)).latestWorkerSummary;
  const openDirectory = fs.opendirSync;
  const opendir = t.mock.method(fs, "opendirSync", (...args: Parameters<typeof openDirectory>) => {
    const entries = openDirectory(...args);
    if (args[0] === directory) {
      const readEntry = entries.readSync.bind(entries);
      let current: ReturnType<typeof readEntry> = null;
      t.mock.method(entries, "readSync", () => {
        // Put the real current entry last, independently of filesystem iteration order.
        let entry = readEntry();
        if (entry && join(directory, entry.name) === prefixed) {
          current = entry;
          entry = readEntry();
        }
        if (entry || !current) return entry;
        const last = current;
        current = null;
        return last;
      });
    }
    return entries;
  });
  const readdir = t.mock.method(fs, "readdirSync");
  syncBuiltinESMExports();
  t.after(() => { opendir.mock.restore(); readdir.mock.restore(); syncBuiltinESMExports(); });
  const scans = () => [opendir, readdir].map((mock) => mock.mock.calls.filter(({ arguments: args }) => args[0] === directory).length);

  assert.equal(await summary(), "Current worker summary");
  assert.deepEqual(scans(), [0, 0]);
  renameSync(path, prefixed);
  assert.equal(await summary(), "Current worker summary");
  assert.deepEqual(scans(), [1, 0]);
  const wholeWords = "progress ".repeat(46).trimEnd();
  appendFileSync(prefixed, JSON.stringify(message(`${wholeWords} unfinished`)) + "\n");
  for (let i = 0; i < 3; i++) assert.equal(await summary(), `${wholeWords}…`);
  assert.deepEqual(scans(), [1, 0]);

  const outside = join(f.stateDir, "outside.jsonl");
  renameSync(prefixed, outside);
  symlinkSync(outside, prefixed);
  assert.equal(await summary(), null);
  assert.deepEqual(scans(), [2, 0]);

  f.events.db.prepare("UPDATE transactions SET piSession = ? WHERE transactionId = ?").run("new-session", tx.transactionId);
  f.worker(tx.transactionId, "new-session", message("New generation summary"));
  assert.equal(await summary(), "New generation summary");
  assert.deepEqual(scans(), [2, 0]);
});

test("transaction views link Discord effects and callbacks and summarize the worker transcript", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("active");
  f.admit("failed-launch");
  f.admit("terminal-only");
  f.events.db.exec("UPDATE transactions SET terminal = 'hc-live', terminalName = 'live' WHERE transactionId = 'terminal-only'");
  const addEffect = f.events.db.prepare(`INSERT INTO transaction_effects
    (key, transactionId, kind, target, receipt, created_at, message_summary) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  addEffect.run("launch", "active", "runner-launch", "hc-worker", '{"terminal":"worker-1","boundVersion":2}', time, null);
  addEffect.run("upcoming", "active", "runner-launch", "hc-unconfirmed", null, time + 10, null);
  addEffect.run("failed", "failed-launch", "runner-launch", "hc-failed", '{"started":false}', time, null);
  addEffect.run("send", "active", "discord-send", "channel", "message-1", time + 1, `Sent update ${viewer}`);
  addEffect.run("edit", "active", "discord-edit", "channel", "message-1", time + 2, "Edited update");
  addEffect.run("thread", "active", "discord-thread", "channel", "thread-1", time + 3, "Opened thread");
  addEffect.run("unresolved", "active", "discord-send", "channel", null, time + 4, "Unconfirmed send");
  addEffect.run("other", "active", "work", "channel", "receipt", time + 4, "Different effect");
  f.events.db.exec(`INSERT INTO discord_message_mappings (key, channel_id, message_id, thread_id) VALUES
    ('send', 'channel', 'message-1', 'thread-1'), ('edit', 'channel', 'message-1', 'thread-1'), ('thread', 'channel', 'anchor', 'thread-1');`);
  f.events.db.prepare(`INSERT INTO callback_receipts (transactionId, requestId, digest, role, sessionId, generation, receipt, created_at)
    VALUES (?, 'worker-phase', 'fixture-digest', 'execution', ?, 1, ?, ?)`).run(tx.transactionId, tx.sessionId,
    JSON.stringify({ phase: "Independent review", status: "running", summary: `Worker reported ${operator}`, cookie: "private-cookie" }), time + 4);
  f.worker(tx.transactionId, tx.piSession, ...Array.from({ length: 110 }, (_, i) => ({ type: "message", message: {
    role: "assistant", timestamp: time + i, content: [{ type: "text", text: `Result ${i} ${viewer}` }, { type: "toolCall", name: "inspect" }],
  }, callbackToken: "hidden-token" })));
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  type Tx = { transactionId: string; agentLaunched: boolean; messageCount: number; rawUrl: string };
  const list = await readJson<Page<Tx>>(web, "/v1/view/transactions", headers);
  assert.deepEqual(list.items.map(({ transactionId, agentLaunched, messageCount }) => [transactionId, agentLaunched, messageCount]),
    [["terminal-only", true, 0], ["failed-launch", false, 0], ["active", true, 5]]);
  type Sent = { id: string; kind: string; status: string; channelId: string | null; messageId: string | null; threadId: string | null;
    messageSummary: string; rawUrl: string };
  const context = await readJson<{ agentStatus: unknown; sentMessages: Sent[]; rawUrl: string }>(web, contextPath, headers);
  assert.deepEqual(context.agentStatus, { launched: true, terminal: "worker-1", terminalName: "hc-worker", launchReceiptAt: time,
    latestDiscordUrl: null });
  assert.deepEqual(context.sentMessages.map(({ id, kind, channelId, messageId, threadId, messageSummary }) =>
    [id, kind, channelId, messageId, threadId, messageSummary]), [
    ["worker-phase", "callback", null, null, null, "Worker reported [REDACTED]"],
    ["unresolved", "discord-send", null, null, null, "Unconfirmed send"],
    ["thread", "discord-thread", "channel", "anchor", "thread-1", "Opened thread"],
    ["edit", "discord-edit", "channel", "message-1", "thread-1", "Edited update"],
    ["send", "discord-send", "channel", "message-1", "thread-1", "Sent update [REDACTED]"],
  ]);
  const callback = await readJson<{ receipt: Record<string, unknown> }>(web, context.sentMessages[0].rawUrl, headers);
  assert.equal(callback.receipt.summary, "Worker reported [REDACTED]");
  assert.ok(!Object.hasOwn(callback, "digest") && !Object.hasOwn(callback.receipt, "cookie"));
  assert.equal(context.sentMessages[1].status, "pending");
  const effect = await readJson<{ key: string; message_summary: string }>(web, context.sentMessages[4].rawUrl, headers);
  assert.deepEqual([effect.key, effect.message_summary], ["send", "Sent update [REDACTED]"]);
  assert.equal(context.rawUrl, list.items[2].rawUrl);
  assert.equal((await readJson<{ transactionId: string }>(web, context.rawUrl, headers)).transactionId, "active");
  type WorkerMessage = { role: string; kind: string; timestamp: number; preview: string; toolNames: string[]; rawUrl: string };
  const first = await readJson<Page<WorkerMessage>>(web, transcriptPath, headers);
  assert.equal(first.items.length, 30);
  const message = first.items[1];
  const { role, kind, timestamp, preview: text, toolNames } = message;
  assert.deepEqual({ role, kind, timestamp, text, toolNames }, {
    role: "assistant", kind: "message", timestamp: time, text: "Result 0 [REDACTED]", toolNames: ["inspect"],
  });
  const raw = await readJson<{ record: Record<string, unknown> }>(web, message.rawUrl, headers);
  assert.ok(JSON.stringify(raw.record).includes("Result 0 [REDACTED]"));
  assert.ok(!Object.hasOwn(raw.record, "callbackToken"));
  const max = await readJson<Page<WorkerMessage>>(web, `${transcriptPath}?limit=1000`, headers);
  assert.equal(max.items.length, 100);
  const tail = await readJson<Page<WorkerMessage>>(web, pagePath(transcriptPath, max.nextCursor, 100), headers);
  assert.equal(tail.items.length, 11);
  assert.equal(tail.items[0].preview, "Result 99 [REDACTED]");
  assert.equal(tail.nextCursor, null);
});

test("transaction navigation exposes validated action targets and the current worker's latest text", async (t) => {
  const f = storeFixture(t);
  const { tx, intent } = f.admit("active");
  f.admit("unsafe");
  const { db } = f.events;
  db.exec(`UPDATE transactions SET terminal = 'lab/t17', terminalName = 'Worker 17' WHERE transactionId = 'active';
    UPDATE transactions SET terminal = '-n; touch unsafe', repository = 'owner/..' WHERE transactionId = 'unsafe';`);
  const guild = "100000000000000001";
  const channel = "100000000000000002";
  const thread = "100000000000000003";
  const message = "100000000000000004";
  const add = db.prepare(`INSERT INTO transaction_effects (key, transactionId, kind, target, receipt, created_at)
    VALUES (?, 'active', ?, 'scene', ?, ?)`);
  add.run("approval", "discord-approval", "sent", time);
  add.run("progress", "discord-progress", JSON.stringify({ channelId: channel, threadId: thread, messageId: message }), time + 4);
  add.run("mapped", "presentation", null, time + 1);
  add.run("receipt", "notification", JSON.stringify({ channelId: channel }), time + 2);
  add.run("unsafe-link", "discord-progress", JSON.stringify({ channelId: channel, messageId: "../bad" }), time + 5);
  add.run("number-id", "discord-progress", `{"channelId":"${channel}","messageId":100000000000000005}`, time + 6);
  db.prepare("INSERT INTO discord_message_mappings (key,channel_id,message_id) VALUES (?, ?, ?)").run("approval", channel, message);
  db.prepare("INSERT INTO discord_message_mappings (key,channel_id,message_id) VALUES (?, ?, ?)").run("mapped", channel, message);
  db.prepare(`INSERT INTO event_inbox (position, deliveryId, repositoryId, objectKind, pointer, status)
    VALUES (1, ?, 1, 'pull_request', ?, 'pending')`).run(intent.pointer.deliveryId,
    JSON.stringify({ ...intent.pointer, object: { kind: "pull_request", number: 23 } }));
  const worker = f.worker(tx.transactionId, tx.piSession, { type: "message", message: { role: "assistant", content: "a".repeat(400_000) } },
    { type: "message", message: { role: "user", content: `Verify next step ${viewer}` } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "status" }] } },
    { type: "message", message: { role: "toolResult", content: "Cannot be the latest message summary" } });
  appendFileSync(worker.path, '{"type":"message"');
  f.worker(tx.transactionId, "old-session", { type: "message", message: { role: "assistant", content: "Old session" } });
  const web = await consoleFixture(t, f.stateDir, { discordGuildId: guild });
  const headers = await web.signIn();
  type Message = { id: string; kind: string; discordUrl: string | null };
  type Overview = { links: { githubUrl: string | null; discordUrl: string | null; workspace: string;
    terminal: string; terminalName: string; attachCommand: string | null }; latestWorkerSummary: string | null;
    transaction: { githubUrl: string | null }; agentStatus: { latestDiscordUrl: string | null }; sentMessages: Message[] };
  const issueUrl = "https://github.com/owner/project/issues/42";
  const pullUrl = "https://github.com/owner/project/pull/23";
  const discordBase = `https://discord.com/channels/${guild}`;
  const messageUrl = `${discordBase}/${thread}/${message}`;
  const overviewPath = "/v1/view/transactions/active/overview";
  const overview = await readJson<Overview>(web, overviewPath, headers);
  assert.deepEqual(overview.links, { githubUrl: issueUrl, discordUrl: messageUrl, workspace: f.stateDir,
    terminal: "lab/t17", terminalName: "Worker 17", attachCommand: "hc attach lab/t17" });
  assert.equal(overview.transaction.githubUrl, issueUrl);
  assert.equal(overview.agentStatus.latestDiscordUrl, messageUrl);
  assert.equal(overview.latestWorkerSummary, "Verify next step [REDACTED]");
  assert.deepEqual(overview.sentMessages.map(({ id, kind, discordUrl }) => [id, kind, discordUrl]), [
    ["number-id", "discord-progress", null], ["unsafe-link", "discord-progress", null], ["progress", "discord-progress", messageUrl],
    ["receipt", "notification", `${discordBase}/${channel}`], ["mapped", "presentation", `${discordBase}/${channel}/${message}`],
    ["approval", "discord-approval", `${discordBase}/${channel}/${message}`],
  ]);
  const context = await readJson<Page<{ kind: string; discordUrl: string | null; content: { key: string } }>>(web, contextPath, headers);
  assert.equal(context.items.find(({ kind, content }) => kind === "effect" && content.key === "progress")?.discordUrl, messageUrl);
  const unsafe = await readJson<Overview>(web, "/v1/view/transactions/unsafe/overview", headers);
  assert.equal(unsafe.links.githubUrl, null);
  assert.equal(unsafe.links.attachCommand, null);
  assert.equal(unsafe.latestWorkerSummary, null);
  const list = await readJson<Page<{ transactionId: string; githubUrl: string | null }>>(web, "/v1/view/transactions", headers);
  assert.deepEqual(list.items.map(({ transactionId, githubUrl }) => [transactionId, githubUrl]), [["unsafe", null], ["active", issueUrl]]);
  const inbox = await readJson<Page<{ githubUrl: string | null }>>(web, "/v1/view/inbox", headers);
  assert.equal(inbox.items[0].githubUrl, pullUrl);
  const timeline = await readJson<Page<{ category: string; transactionId: string; githubUrl: string | null }>>(web, "/v1/view/timeline", headers);
  assert.equal(timeline.items.find(({ category }) => category === "inbox")?.githubUrl, pullUrl);
  assert.equal(timeline.items.find(({ category, transactionId }) => category === "transaction" && transactionId === "active")?.githubUrl, issueUrl);
  const invalidGuild = await consoleFixture(t, f.stateDir, { discordGuildId: "not-a-guild" });
  const noDiscord = await readJson<Overview>(invalidGuild, overviewPath, await invalidGuild.signIn());
  assert.equal(noDiscord.links.discordUrl, null);
  assert.ok(noDiscord.sentMessages.every(({ discordUrl }) => discordUrl === null));
});

test("bucket overview counts persisted ledger entries, startup documents, and owned transcript records", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("persisted");
  const statePath = join(f.stateDir, "discord-ask.sqlite3");
  const pi = await openNodeSqliteStorage(statePath);
  await pi.close(BACKGROUND_CONTEXT);
  const writer = new DatabaseSync(statePath);
  t.after(() => writer.close());
  writer.exec(`INSERT INTO conversations VALUES (2, NULL, NULL, '{}'), (3, 2, NULL, '{}'), (4, NULL, NULL, '{}');
    INSERT INTO entries VALUES (11, 4, NULL, 1, '{"text":"Unrelated conversation"}');
    INSERT INTO documents VALUES
      (20, '"discord.session-conversation"', 1, '"utc-hour:${hour}"', 'session', 1, 2, NULL, '{}'),
      (21, 'discord.bucket-ledger', 1, 'utc-hour:${hour}', 'session', 1, 2, NULL, '{}'),
      (22, '"fixture.startup"', 0, '"startup-key"', 'conversation', 3, 3, NULL, '{}'),
      (23, '"unrelated"', 0, '"private-key"', 'conversation', 4, 3, NULL, '{}');
    INSERT INTO document_revisions VALUES (20, 2, 'base', 1, '{"id":2}'), (21, 3, 'base', 1, '{"version":1,"entries":[]}'),
      (22, 3, 'base', 1, '{"mode":"observe"}'), (23, 3, 'base', 1, '{}');`);
  const commit = writer.prepare("INSERT INTO document_revisions VALUES (21, 4, 'base', 1, ?)");
  commit.run(JSON.stringify({ version: 2, entries: [{ transactionId: tx.transactionId, phase: "Review", status: "waiting-human",
    waiting_reason: "Confirm scope", summary: `Ledger summary ${viewer}`, version: 3, updated_at: time, session_binding: "{}" }] }));
  const addEntry = writer.prepare("INSERT INTO entries VALUES (?, 3, NULL, ?, ?)");
  addEntry.run(10, 5, JSON.stringify({ model: [{ role: "assistant", timestamp: time, content: [{ type: "toolCall", name: "status" },
    { type: "text", text: `Bucket reply ${operator}` }] }], secret: "private-entry" }));
  addEntry.run(12, 6, JSON.stringify({ stdout: "界".repeat(100_000) }));
  f.legacyBucket(2, 2);
  f.events.db.exec(`INSERT INTO hourly_buckets VALUES ('2026-01-01T02:00:00Z', NULL, 0, ${time - 3600_000});
    CREATE TEMP TABLE old_outbox AS SELECT key, payload, ready FROM bucket_entry_outbox;
    DROP TABLE bucket_entry_outbox;
    DROP TABLE bucket_entry_fts;
    CREATE TABLE bucket_entry_outbox (key TEXT PRIMARY KEY, payload TEXT NOT NULL, ready INTEGER NOT NULL) STRICT;
    INSERT INTO bucket_entry_outbox SELECT * FROM old_outbox;
    DROP TABLE old_outbox;`);
  const migrated = new EventStore(join(f.stateDir, "events.sqlite3"), "test-console");
  migrated.close();
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  type Bucket = { hour: string; isCurrent: boolean; lifecycleState: string; persistedTransactionCount: number; rawUrl: string; ref: string };
  const list = await collectPages<Bucket & { ledgerEntryCount: number }>(web, "/v1/view/buckets", headers);
  assert.deepEqual(list.items.map(({ ledgerEntryCount }) => ledgerEntryCount), [1, 0]);
  const migratedLedger = await collectPages<{ repository: string; transactionId: string }>(web, `/v1/view/buckets/${hour}/ledger`, headers);
  assert.deepEqual(migratedLedger.items.map(({ repository, transactionId }) => [repository, transactionId]), [["owner/project", "persisted"]]);
  assert.deepEqual(list.items.map(({ hour: key, isCurrent, lifecycleState, persistedTransactionCount }) =>
    [key, isCurrent, lifecycleState, persistedTransactionCount]), [[hour, true, "active", 1], ["2026-01-01T02:00:00Z", false, "historical", 0]]);
  const overviewPath = `/v1/view/buckets/${list.items[0].ref}/overview`;
  type Ledger = { version: number; entryCount: number; entries: (Snapshot["ledger"]["entries"][number] & { waitingReason: string; rawUrl: string })[] };
  type Doc = { scope: string; kind: string; key: string; revision: number; rawUrl: string; summary: string; content: unknown };
  const overview = await readJson<{ bucket: Bucket; persistedLedger: Ledger; startupDocuments: Doc[]; contextStats: unknown }>(web, overviewPath, headers);
  assert.deepEqual(overview.bucket, list.items[0]);
  assert.equal(overview.persistedLedger.version, 2);
  assert.equal(overview.persistedLedger.entryCount, 1);
  const { ledger } = await readJson<Snapshot>(web, snapshotPath, headers);
  const { repository, objectKind, objectNumber, githubUrl, terminalName, ref } = ledger.entries[0];
  assert.deepEqual([repository, objectKind, objectNumber, githubUrl, terminalName],
    ["owner/project", "issue", 42, "https://github.com/owner/project/issues/42", null]);
  const { rawUrl: entryRawUrl, ...entry } = overview.persistedLedger.entries[0];
  assert.deepEqual(entry, {
    transactionId: "persisted", repository: "owner/project", objectKind: "issue", objectNumber: 42,
    githubUrl: "https://github.com/owner/project/issues/42", ref, phase: "Review", status: "waiting-human",
    waitingReason: "Confirm scope", summary: "Ledger summary [REDACTED]", version: 3, updatedAt: time,
  });
  assert.equal((await readJson<{ transactionId: string }>(web, entryRawUrl, headers)).transactionId, tx.transactionId);
  assert.deepEqual(overview.startupDocuments.map(({ scope, kind, key, revision }) => [scope, kind, key, revision]), [
    ["session", "discord.session-conversation", `utc-hour:${hour}`, 2], ["session", "discord.bucket-ledger", `utc-hour:${hour}`, 4],
    ["conversation", "fixture.startup", "startup-key", 3],
  ]);
  assert.deepEqual(overview.contextStats, { entryCount: 2, documentCount: 3, documentRevisionCount: 4, persistedTransactionCount: 1 });
  assert.equal(overview.startupDocuments[1].summary, "Ledger revision 2 · 1 transactions");
  assert.deepEqual(overview.startupDocuments.map((doc) => doc.content), [{ id: 2 }, { version: 2, entries: [{ transactionId: tx.transactionId,
    phase: "Review", status: "waiting-human", waiting_reason: "Confirm scope", summary: "Ledger summary [REDACTED]", version: 3,
    updated_at: time, session_binding: "{}" }] }, { mode: "observe" }]);
  const raw = await readJson<{ revision: { content: { version: number } } }>(web, list.items[0].rawUrl, headers);
  assert.equal(raw.revision.content.version, 2);
  const revise = writer.prepare("UPDATE document_revisions SET content = ? WHERE document_id = ? AND seq = ?");
  revise.run(JSON.stringify(JSON.stringify(raw.revision.content)), 21, 4);
  revise.run(JSON.stringify('{"id":2}'), 20, 2);
  const wrapped = await readJson<typeof overview>(web, overviewPath, headers);
  assert.deepEqual(wrapped.persistedLedger, overview.persistedLedger);
  assert.deepEqual(wrapped.startupDocuments.map((doc) => doc.content), overview.startupDocuments.map((doc) => doc.content));
  const oversizedBody = JSON.stringify({ log: "x".repeat(256 * 1024) });
  revise.run(oversizedBody, 22, 3);
  const bounded = await readJson<typeof overview>(web, overviewPath, headers);
  assert.deepEqual(bounded.startupDocuments[2].content, { truncated: true, bytes: oversizedBody.length });
  const first = await readJson<Page<{ role: string; kind: string; preview: string; toolNames: string[]; rawUrl: string }>>(web, `${bucketPath}?limit=1`, headers);
  const item = first.items[0];
  assert.deepEqual([item.role, item.kind, item.preview, item.toolNames], ["assistant", "entry", "Bucket reply [REDACTED]", ["status"]]);
  const rawEntry = await readJson<{ record: Record<string, unknown> }>(web, item.rawUrl, headers);
  assert.ok(!Object.hasOwn(rawEntry.record, "secret"));
  const transcript = await collectPages<typeof item>(web, bucketPath, headers, 1);
  const oversized = await readJson<{ truncated: boolean; bytes: number }>(web, transcript.items[1].rawUrl, headers);
  assert.equal(oversized.truncated, true);
  assert.ok(oversized.bytes > 256 * 1024);
  assert.equal((await readJson<{ seq: number }>(web, transcript.items[2].rawUrl, headers)).seq, 2);
  assert.equal((await web.request("/v1/view/raw/bucket-entry/11", { headers })).status, 400);
  assert.equal((await web.request("/v1/view/buckets/2026-02-30T02:00:00Z/overview", { headers })).status, 400);
  assert.equal((await web.request("/v1/view/buckets/2026-02-28T02:00:00Z/overview", { headers })).status, 404);
});

test("snapshot, list and detail expose lifecycle state and stream queue, session and lease-expiry changes", async t => {
  let now = time;
  const f = storeFixture(t, () => now);
  const { tx } = f.admit("active");
  f.admit("queued");
  f.admit("external");
  f.admit("cancelled");
  f.events.db.exec(`UPDATE transactions SET status = 'running', terminal = 't1' WHERE transactionId = 'active';
    UPDATE transactions SET status = 'waiting-external', terminal = 't2g9', terminalName = 'durable-parked' WHERE transactionId = 'external';
    UPDATE transactions SET status = 'cancelled' WHERE transactionId = 'cancelled'`);
  const web = await consoleFixture(t, f.stateDir, { now: () => now, maxConcurrentTransactions: 3 });
  const headers = await web.signIn();
  type Row = { transactionId: string; ref: string; countsSlot: boolean; queuePosition: number; readyAt: number; queueBlockReason: string;
    hcState: string; hcStatus: string; hcTurn: string; hcActiveChildren: number; hcFinishedChildren: string[]; hcObservedAt: number;
    stalledSince: number; stallReason: string; lastProgressAt: number; terminal: string | null; terminalName: string | null };
  type Slots = { used: number; limit: number; consultUsed: number; consultLimit: number; stalledCount: number; holders: { ref: string }[] };
  type Readout = { streamCursor: number; transactions: Row[]; slots: Slots };
  const before = await readJson<Readout>(web, snapshotPath, headers);
  const stream = await openEvents(t, web, headers, before.streamCursor);
  assert.equal(await stream.next(), "comment");
  const db = f.events.db;
  const lease = db.prepare("INSERT INTO transaction_leases (transactionId, owner, generation, lease_until, heartbeat_at, counts_slot) VALUES (?, ?, 1, ?, ?, ?)");
  lease.run("active", "owner", time + 10_000, time, 1);
  lease.run("queued", "owner", time, time - 1000, 1);
  lease.run("external", "owner", time + 20_000, time, 0);
  web.notify();
  assert.deepEqual(await stream.next(), { event: "changed", id: before.streamCursor + 1, data: { sources: ["events", "slots"] } });
  db.exec(`UPDATE transactions SET queue_position = 2, queue_block_reason = 'consult_slot_cap' WHERE transactionId = 'queued';
    UPDATE transactions SET hc_state = 'live', hc_status = 'done', hc_turn = '12', hc_active_children = 0, hc_finished_children = '["child-1"]',
      hc_observed_at = ${time}, stalled_since = ${time - 1000}, stall_reason = 'runner_unclosed_turn' WHERE transactionId = 'active'`);
  web.notify();
  assert.deepEqual(await stream.next(), { event: "changed", id: before.streamCursor + 2, data: { sources: ["events"] } });
  const session = db.prepare(`INSERT INTO transaction_sessions (launch_key, transactionId, generation, role, sessionId, piSession, terminal,
    terminalName, started_at, closed_at, close_reason) VALUES (?, 'active', ?, 'execution', ?, ?, ?, ?, ?, ?, ?)`);
  session.run("first-launch", 1, "session-old", "pi-old", "t0", "durable-old", time - 20_000, time - 15_000, "runner_exited");
  session.run("second-launch", 2, tx.sessionId, tx.piSession, "t1", "durable-current", time - 10_000, null, null);
  web.notify();
  assert.deepEqual(await stream.next(), { event: "changed", id: before.streamCursor + 3, data: { sources: ["events"] } });

  const snapshot = await readJson<Readout>(web, snapshotPath, headers);
  const current = snapshot.transactions.find(row => row.transactionId === "active")!;
  const queued = snapshot.transactions.find(row => row.transactionId === "queued")!;
  const parked = snapshot.transactions.find(row => row.transactionId === "external")!;
  assert.deepEqual([parked.countsSlot, parked.terminal, parked.terminalName], [false, "t2g9", "durable-parked"]);
  assert.deepEqual(snapshot.slots, { used: 1, limit: 3, consultUsed: 1, consultLimit: 2, stalledCount: 1,
    holders: [{ transactionId: "active", ref: current.ref, objectKind: "issue", status: "running", phase: "dispatch", terminal: "t1",
      hcState: "live", hcStatus: "done", stalledSince: time - 1000, stallReason: "runner_unclosed_turn", leaseUntil: time + 10_000 }] });
  assert.deepEqual([queued.countsSlot, queued.queuePosition, queued.queueBlockReason, queued.readyAt], [false, 2, "consult_slot_cap", time]);
  for (const status of ["queued", "cancelled", "waiting-external"]) {
    const list = await readJson<Page<Row>>(web, `/v1/view/transactions?status=${status}`, headers);
    assert.equal(list.items.length, 1);
    if (status === "queued") assert.equal(list.items[0].queuePosition, 2);
  }
  for (const view of ["overview", "context", "evidence"]) {
    const { transaction, sessions } = await readJson<{ transaction: Row; sessions: unknown[] }>(web, `/v1/view/transactions/${current.ref}/${view}`, headers);
    assert.deepEqual([transaction.countsSlot, transaction.hcState, transaction.hcStatus, transaction.hcTurn, transaction.hcActiveChildren,
      transaction.hcFinishedChildren, transaction.hcObservedAt, transaction.lastProgressAt], [true, "live", "done", "12", 0, ["child-1"], time, time]);
    assert.deepEqual(sessions, [
      { generation: 1, role: "execution", sessionId: "session-old", piSession: "pi-old", terminal: "t0", terminalName: "durable-old",
        startedAt: time - 20_000, closedAt: time - 15_000, closeReason: "runner_exited" },
      { generation: 2, role: "execution", sessionId: tx.sessionId, piSession: tx.piSession, terminal: "t1", terminalName: "durable-current",
        startedAt: time - 10_000, closedAt: null, closeReason: null },
    ]);
  }
  now += 10_000;
  web.notify();
  assert.deepEqual(await stream.next(), { event: "changed", id: before.streamCursor + 4, data: { sources: ["slots"] } });
  assert.equal((await readJson<Readout>(web, snapshotPath, headers)).slots.used, 0);
  await stream.disconnect();
});

test("continuous ledger drives timeline, UTC hours, redacted raw details and SSE without Pi storage", async (t) => {
  const f = storeFixture(t);
  const earlier = "2026-01-01T02:59:59.987Z";
  f.events.queueBucketEntry({ key: "ledger:earlier", category: "route", transactionId: null, repository: "owner/project",
    objectKind: "issue", objectNumber: 42, eventTime: earlier, text: "Late route" });
  f.events.queueBucketEntry({ key: "ledger:current", category: "phase", transactionId: null, eventTime: hour, text: "Phase finished" });
  const split = operator.slice(0, 1) + "\u200b`" + operator.slice(1);
  f.events.queueBucketEntry({ key: "ledger:discord", category: "discord", transactionId: null, eventTime: hour,
    repository: "owner/project", text: `<script>record</script> ${split}` }, false);
  const web = await consoleFixture(t, f.stateDir, { pollIntervalMs: 20 });
  const headers = await web.signIn();
  const initial = await readJson<Snapshot>(web, snapshotPath, headers);
  const before = await collectPages<{ hour: string; conversationId: number | null; ledgerEntryCount: number }>(web, "/v1/view/buckets", headers);
  assert.deepEqual(before.items.map(({ hour, conversationId, ledgerEntryCount }) => [hour, conversationId, ledgerEntryCount]),
    [[hour, null, 1], ["2026-01-01T02:00:00Z", null, 1]]);
  type Item = { title: string; summary: string; timestamp: string; channelId: string | null; rawUrl: string; githubUrl: string | null };
  const url = "/v1/view/timeline?types=ledger";
  assert.deepEqual((await collectPages<Item>(web, url, headers)).items.map(({ title }) => title), ["phase", "route"]);
  const stream = await openEvents(t, web, headers, initial.streamCursor);
  assert.equal(await stream.next(), "comment");
  f.events.completeBucketEntry("ledger:discord", "12345");
  assert.deepEqual(await stream.next(), { id: initial.streamCursor + 1, event: "changed", data: { sources: ["events"] } });
  await stream.disconnect();
  const timeline = (await collectPages<Item>(web, url, headers)).items;
  assert.deepEqual(timeline.map(({ title, timestamp }) => [title, timestamp]), [["discord", new Date(hour).toISOString()],
    ["phase", new Date(hour).toISOString()], ["route", earlier]]);
  assert.equal(timeline[2].githubUrl, "https://github.com/owner/project/issues/42");
  assert.equal(timeline[0].summary, "<script>record</script> [REDACTED]");
  const ledger = await collectPages<Item>(web, `/v1/view/buckets/${hour}/ledger`, headers);
  assert.deepEqual(ledger.items.map(({ rawUrl, channelId }) => [rawUrl, channelId]), [[timeline[0].rawUrl, "12345"], [timeline[1].rawUrl, null]]);
  const raw = await readJson<{ payload: { text: string } }>(web, ledger.items[0].rawUrl, headers);
  assert.equal(raw.payload.text, "<script>record</script> [REDACTED]");
  assert.equal((await web.request(`/v1/view/buckets/${hour}/ledger`, { headers, method: "POST" })).status, 405);
  assert.equal(f.events.db.prepare("SELECT count(*) AS count FROM hourly_buckets").get()?.count, 0);
});

test("short viewer secrets can overlap display IDs without breaking detail navigation", async (t) => {
  const f = storeFixture(t);
  const secret = "2026";
  const id = `transaction-${secret}`;
  const { tx, intent } = f.admit(id);
  f.legacyBucket();
  f.events.db.prepare(`INSERT INTO event_inbox (position, deliveryId, repositoryId, objectKind, pointer, status, event)
    VALUES (1, ?, 1, 'issue', ?, 'processed', ?)`).run(intent.event.deliveryId, JSON.stringify(intent.pointer), JSON.stringify(intent.event));
  f.events.db.prepare(`INSERT INTO event_deliveries (deliveryRequestId, transactionId, eventKey, payload, ordering)
    VALUES ('delivery-one', ?, ?, ?, 1)`).run(id, intent.event.eventKey, JSON.stringify(intent));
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
  const context = await readJson<{ transaction: { transactionId: string; shortId: string; ref: string } }>(web, `${base}/context`, headers);
  assert.equal(context.transaction.transactionId, transaction.transactionId);
  assert.equal(context.transaction.ref, transaction.ref);
  assert.equal(context.transaction.shortId, "[REDACTED]");
  const list = await readJson<Page<{ shortId: string; ref: string }>>(web, "/v1/view/transactions", headers);
  assert.equal(list.items.find((item) => item.ref === transaction.ref)?.shortId, "[REDACTED]");
  const timeline = await readJson<Page<{ category: string; transactionId: string; transactionRef: string;
    bucketHour: string; bucketRef: string }>>(web, "/v1/view/timeline", headers);
  const openTransaction = async (ref: string) => {
    assert.equal(ref, transaction.ref);
    const detail = await readJson<typeof context>(web, `/v1/view/transactions/${encodeURIComponent(ref)}/context`, headers);
    assert.equal(detail.transaction.transactionId, transaction.transactionId);
  };
  for (const category of ["transaction", "delivery"]) {
    const item = timeline.items.find((row) => row.category === category)!;
    assert.equal(item.transactionId, `transaction-[REDACTED]`);
    await openTransaction(item.transactionRef);
  }
  const bucket = timeline.items.find((row) => row.category === "bucket")!;
  assert.equal(bucket.bucketHour, "[REDACTED]-01-01T03:00:00Z");
  assert.match(bucket.bucketRef, /^~1\.[A-Za-z0-9_-]+$/);
  const overview = await readJson<{ bucket: { hour: string } }>(web, `/v1/view/buckets/${bucket.bucketRef}/overview`, headers);
  assert.equal(overview.bucket.hour, bucket.bucketHour);
  type Delivery = { transactionId: string; transactionRef: string };
  const inbox = await readJson<Page<{ deliveries: Delivery[] }>>(web, "/v1/view/inbox", headers);
  assert.equal(inbox.items[0].deliveries[0].transactionId, `transaction-[REDACTED]`);
  await openTransaction(inbox.items[0].deliveries[0].transactionRef);
  type Item = { stdout?: string };
  const page = await readJson<Page<Item> & { sessions: { id: string; ref: string }[] }>(web, `${base}/transcript`, headers);
  assert.equal(page.items.at(-1)?.stdout, "Current result");
  const session = page.sessions.find(({ id }) => id === "previous-[REDACTED]-session");
  assert.ok(session);
  const history = await collectPages<Item>(web, `${base}/transcript?sessionId=${encodeURIComponent(session.ref)}`, headers);
  assert.equal(history.items.at(-1)?.stdout, "Previous result");
  assert.equal((await web.request(`/v1/view/buckets/${transaction.ref}/transcript`, { headers })).status, 404);
});

test("successful viewer login remembers a rotated Keychain relay secret", { skip: process.platform !== "darwin" }, async (t) => {
  const f = storeFixture(t);
  const initial = "relay-fixture-before";
  const rotated = "relay-fixture-after";
  f.admit("active", `Relay output ${initial} / ${rotated}`);
  let keychainValue = initial;
  const keychain = t.mock.method(childProcess, "execFileSync", (file: string, args: string[]) => {
    assert.equal(file, "/usr/bin/security");
    assert.deepEqual(args, ["find-generic-password", "-w", "-s", "fixture-relay"]);
    return `${keychainValue}\n`;
  });
  syncBuiltinESMExports();
  t.after(() => { keychain.mock.restore(); syncBuiltinESMExports(); });
  const sharedSecrets = new Set([initial]);
  // A synchronous provider can still share the observed value with Discord redaction.
  const refresh = () => {
    const secret = resolveSecret("keychain:fixture-relay");
    sharedSecrets.add(secret);
    return secret;
  };
  const web = await consoleFixture(t, f.stateDir, { relayRedaction: { startupSecret: initial, refresh } });
  assert.equal(keychain.mock.callCount(), 0);
  const first = await web.signIn();
  assert.equal((await readJson<Snapshot>(web, snapshotPath, first)).transactions[0].summary, `Relay output [REDACTED] / ${rotated}`);
  keychainValue = rotated;
  assert.equal((await web.login("wrong-viewer")).status, 401);
  assert.equal(keychain.mock.callCount(), 1);
  const second = await web.signIn();
  assert.equal((await readJson<Snapshot>(web, snapshotPath, second)).transactions[0].summary, "Relay output [REDACTED] / [REDACTED]");
  assert.deepEqual([...sharedSecrets], [initial, rotated]);
  assert.equal(keychain.mock.callCount(), 2);
});

test("snapshot, details and SSE use cached redaction values without consulting lazy providers", async (t) => {
  const f = storeFixture(t);
  const lazySecret = "f!lazy";
  const registered = "f!registered";
  const unfiltered = `before${viewer}${operator}${lazySecret}${registered}after`;
  const { tx } = f.admit("active", unfiltered);
  f.worker(tx.transactionId, tx.piSession, { stdout: unfiltered });
  f.legacyBucket();
  const providers = [viewer, operator, lazySecret].map((secret) => t.mock.fn(() => secret));
  const web = await consoleFixture(t, f.stateDir, { viewerSecret: providers[0], operatorSecret: providers[1], redactionSecrets: [providers[2]] });
  assert.deepEqual(providers.map((provider) => provider.mock.callCount()), [0, 0, 0]);
  const headers = await web.signIn();
  assert.deepEqual(providers.map((provider) => provider.mock.callCount()), [1, 1, 1]);
  for (const provider of providers) provider.mock.resetCalls();
  web.registerRedactionSecret(registered);
  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  const stream = await openEvents(t, web, headers, snapshot.streamCursor);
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
  f.legacyBucket(2, 4);
  const receipt = f.events.db.prepare("INSERT INTO callback_receipts VALUES (?, ?, 'fixture-digest', 'execution', ?, 1, ?, 0)");
  for (let i = 1; i <= 3; i++) receipt.run(tx.transactionId, `oversized-${i}`, tx.sessionId, oversized);
  f.events.db.prepare(`INSERT INTO event_deliveries (deliveryRequestId, transactionId, eventKey, payload, ordering, receipt, stale)
    VALUES ('delivery', ?, 'event', ?, 1, '{}', 0)`).run(tx.transactionId, oversized);
  f.events.db.prepare(`INSERT INTO event_routes (routeKey, eventKey, requestId, payload, action, status)
    VALUES ('route', 'event', ?, ?, 'CONSULT', 'complete')`).run(tx.requestId, oversized);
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

test("SQLite context pagination seeks sparse transaction rows without empty continuation pages", async (t) => {
  const f = storeFixture(t);
  f.admit("active");
  f.admit("unrelated");
  f.events.db.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<9000)
    INSERT INTO callback_receipts SELECT CASE WHEN i IN (1, 8999, 9000) THEN 'active' ELSE 'unrelated' END,
      'request-' || i, 'hidden-storage-digest', 'execution', 'sparse-fixture', 1, '{}', i FROM ids;`);
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  type Item = { kind: string; content: { requestId: string } };
  const path = join(f.stateDir, "events.sqlite3");
  inspectedPaths.add(path);
  t.after(() => inspectedPaths.delete(path));
  queryPlans.length = 0;
  const result = await collectPages<Item>(web, contextPath, headers);
  const callbackPlans = queryPlans.splice(0).flat().filter((step) => step.includes("callback_receipts_context") && !step.includes("event_callback"));
  assert.ok(callbackPlans.some((step) => step.includes("created_at=? AND rowid>?")), JSON.stringify(callbackPlans));
  assert.ok(callbackPlans.some((step) => step.includes("created_at>?")), JSON.stringify(callbackPlans));
  assert.deepEqual(result.pages.map(({ items }) => items.length), [1, 1, 1]);
  assert.deepEqual(result.items.map(({ kind, content }) => [kind, content.requestId]),
    [["callback", "request-1"], ["callback", "request-8999"], ["callback", "request-9000"]]);
  assert.ok(!JSON.stringify(result.pages).includes("hidden-storage-digest"));
});

test("approval audit context seeks by transaction, timestamp, and tied rowid", async (t) => {
  const f = storeFixture(t);
  const active = f.admit("active");
  const unrelated = f.admit("unrelated");
  const reply = (approvalId: string, evidence: string) => f.store.recordDecision(f.store.approval(approvalId)!,
    { decision: "approve", channel: "discord", actor: "fixture-reviewer", evidence });
  const firstApproval = f.store.openApproval(active.tx, "first", "work", "Approve first?", "maintainers", active.intent.state);
  reply(firstApproval.approvalId, "first-decision");
  const otherApproval = f.store.openApproval(unrelated.tx, "other", "work", "Approve other?", "maintainers", unrelated.intent.state);
  reply(otherApproval.approvalId, "other-decision");
  reply(firstApproval.approvalId, "first-duplicate");
  f.store.consume(f.store.transaction("active")!, f.store.approval(firstApproval.approvalId)!);
  const secondApproval = f.store.openApproval(f.store.transaction("active")!, "second", "work", "Approve second?", "maintainers", active.intent.state);
  reply(secondApproval.approvalId, "second-decision");
  f.events.db.prepare("UPDATE approval_audit SET created_at = ? WHERE approvalId = ?").run(time + 1, secondApproval.approvalId);

  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  const path = join(f.stateDir, "events.sqlite3");
  inspectedPaths.add(path);
  t.after(() => inspectedPaths.delete(path));
  queryPlans.length = 0;
  const verifyPlans = (constraints: string[]) => {
    const plans = queryPlans.splice(0).flat();
    const seeks = plans.filter((step) => step.includes("approval_audit_tx_time"));
    assert.equal(seeks.length, constraints.length, JSON.stringify(plans));
    for (const constraint of constraints) {
      assert.ok(seeks.some((step) => step.startsWith("SEARCH ") && step.endsWith(`(${constraint})`)), JSON.stringify(seeks));
    }
    assert.ok(plans.every((step) => !step.includes("TEMP B-TREE FOR ORDER BY")), JSON.stringify(plans));
  };
  type Item = { kind: string; timestamp: number; content: { approvalId: string; evidence: string } };
  const first = await readJson<Page<Item>>(web, pagePath(contextPath, null, 3), headers);
  verifyPlans(["transactionId=?"]);
  assert.ok(first.nextCursor);
  assert.equal(first.items.at(-1)?.content.evidence, "first-decision");
  const next = await readJson<Page<Item>>(web, pagePath(contextPath, first.nextCursor, 3), headers);
  verifyPlans(["transactionId=? AND created_at=? AND rowid>?", "transactionId=? AND created_at>?"]);
  assert.equal(next.nextCursor, null);
  assert.deepEqual([...first.items, ...next.items].filter(({ kind }) => kind === "approvalAudit")
    .map(({ timestamp, content }) => [timestamp, content.approvalId, content.evidence]), [
    [time, firstApproval.approvalId, "first-decision"],
    [time, firstApproval.approvalId, "first-duplicate"],
    [time + 1, secondApproval.approvalId, "second-decision"],
  ]);
});

test("worker pagination bounds reads and resumes across an oversized unfinished JSONL line", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("active");
  const { path } = f.worker(tx.transactionId, tx.piSession, { stdout: "Before the oversized line" });
  appendFileSync(path, Buffer.alloc(3 * 1024 * 1024, "z"));
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  type Item = { type?: string; stdout?: string; preview?: string; rawUrl?: string };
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
    assert.deepEqual(partial.items.map(({ stdout }) => stdout), ["Before the oversized line"]);
    assert.equal(partial.items[0].preview, "Before the oversized line");
    assert.match(partial.items[0].rawUrl ?? "", /^\/v1\/view\/raw\/worker-entry\/~1\./);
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

test("closed worker transcripts survive cleaned worktrees and still validate paths, session IDs and files", async t => {
  const f = storeFixture(t);
  const { tx } = f.admit("active");
  const { path, directory, header } = f.worker(tx.transactionId, tx.piSession);
  const workspace = join(f.stateDir, "worktree");
  mkdirSync(workspace);
  const record = { type: "message", message: { role: "assistant", content: "Preserved worker result" } };
  const write = (overrides: Partial<typeof header> = {}) => writeFileSync(path,
    [JSON.stringify({ ...header, cwd: workspace, ...overrides }), JSON.stringify(record), ""].join("\n"));
  const update = f.events.db.prepare("UPDATE transactions SET workspace = ?, status = ? WHERE transactionId = 'active'");
  update.run(workspace, "running");
  write();
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  const transcript = () => readJson<Page<{ rawUrl: string }> & { sessions: unknown[] }>(web, transcriptPath, headers);
  assert.equal((await transcript()).items.length, 2);
  rmSync(workspace, { recursive: true });
  for (const status of ["completed", "cancelled"]) {
    update.run(workspace, status);
    const result = await transcript();
    assert.equal(result.items.length, 2);
    assert.equal(result.sessions.length, 1);
    assert.deepEqual((await readJson<{ record: unknown }>(web, result.items[1].rawUrl, headers)).record, record);
    assert.equal((await readJson<{ latestWorkerSummary: string }>(web, "/v1/view/transactions/active/overview", headers)).latestWorkerSummary,
      "Preserved worker result");
  }
  for (const forged of [{ cwd: join(f.stateDir, "other-missing-tree") }, { cwd: "worktree" }, { id: "wrong-session" }, { type: "toolResult" }]) {
    write(forged);
    assert.deepEqual((await transcript()).items, []);
  }
  write();
  update.run("worktree", "cancelled");
  assert.deepEqual((await transcript()).items, []);
  update.run(workspace, "cancelled");
  const outside = join(f.stateDir, "outside.jsonl");
  renameSync(path, outside);
  symlinkSync(outside, path);
  assert.deepEqual((await transcript()).items, []);
  const alternate = join(f.stateDir, "linked-directory");
  renameSync(directory, alternate);
  renameSync(outside, join(alternate, "fixture_" + tx.piSession + ".jsonl"));
  symlinkSync(alternate, directory);
  assert.deepEqual((await transcript()).items, []);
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

test("the default loopback console serves the page, views and an SSE stream without cookies", async (t) => {
  const f = storeFixture(t);
  f.admit("active", `Read-only fixture ${viewer}`);
  const web = await consoleFixture(t, f.stateDir, { requireViewerAuth: undefined, viewerSecret: () => viewer });
  const root = await web.request("/");
  assert.equal(root.status, 200);
  assert.equal(root.headers.get("set-cookie"), null);
  assert.equal(root.headers.get("cache-control"), "no-store");
  assert.match(root.headers.get("content-security-policy") ?? "", /^default-src 'none'; script-src 'nonce-[^']+';/);
  const markup = await root.text();
  assert.match(markup, /Durable Agent Console/);
  assert.doesNotMatch(markup, /<form\b|id="logout"/);
  const snapshot = await readJson<Snapshot>(web, snapshotPath, {});
  const stream = await openEvents(t, web, {}, snapshot.streamCursor);
  assert.equal(await stream.next(), "comment");
  const raw = await readJson<{ envelope: { description: string } }>(web, "/v1/view/raw/transaction/active", {});
  assert.equal(raw.envelope.description, "Read-only fixture [REDACTED]");
  assert.equal((await web.request(snapshotPath, { method: "POST" })).status, 405);
  assert.equal((await web.request(eventsPath, { headers: { origin: "https://elsewhere.example" } })).status, 403);
  assert.equal((await web.login()).status, 404);
  await web.close();
  assert.equal(await stream.next(), null);

  const withoutReference = await consoleFixture(t, f.stateDir, { requireViewerAuth: false, viewerSecret: undefined });
  assert.equal((await withoutReference.request("/")).status, 200);
  await readJson<Snapshot>(withoutReference, snapshotPath, {});
});

test("default viewing fails closed while the configured viewer secret is unavailable and recovers", async (t) => {
  const f = storeFixture(t);
  f.admit("active", `Read-only fixture ${viewer}`);
  let secret: string | undefined;
  let throws = true;
  const web = await consoleFixture(t, f.stateDir, { requireViewerAuth: undefined, viewerSecret: () => {
    if (throws) throw new Error("fixture secret unavailable");
    return secret;
  } });

  async function assertUnavailable(path: string) {
    const response = await web.request(path);
    assert.equal(response.status, 503, path);
    assert.deepEqual(await response.json(), { error: "viewer_unavailable" });
  }
  assert.equal((await web.request("/")).status, 200);
  await assertUnavailable(snapshotPath);
  await assertUnavailable("/v1/view/raw/transaction/active");
  await assertUnavailable(eventsPath);
  throws = false;
  await assertUnavailable(snapshotPath);

  secret = viewer;
  const snapshot = await readJson<Snapshot>(web, snapshotPath, {});
  assert.equal(snapshot.transactions[0].summary, "Read-only fixture [REDACTED]");
  const events = await openEvents(t, web, {}, snapshot.streamCursor);
  assert.equal(await events.next(), "comment");
  await events.disconnect();

  secret = undefined;
  await assertUnavailable(snapshotPath);
  await assertUnavailable(eventsPath);
});

test("default viewing redacts previous and rotated viewer and redaction provider values without login", async (t) => {
  const f = storeFixture(t);
  const initialViewer = "viewer-fixture-before";
  const rotatedViewer = "viewer-fixture-after";
  const initialExtra = "redaction-fixture-before";
  const rotatedExtra = "redaction-fixture-after";
  let currentViewer = initialViewer;
  let currentExtra = initialExtra;
  f.admit("active", `Original values ${initialViewer} / ${initialExtra}`);
  const web = await consoleFixture(t, f.stateDir, { requireViewerAuth: undefined, viewerSecret: () => currentViewer,
    redactionSecrets: [() => currentExtra] });
  const first = await readJson<Snapshot>(web, snapshotPath, {});
  assert.equal(first.transactions[0].summary, "Original values [REDACTED] / [REDACTED]");

  currentViewer = rotatedViewer;
  currentExtra = rotatedExtra;
  f.admit("rotated", `Rotated values ${initialViewer} / ${rotatedViewer} / ${initialExtra} / ${rotatedExtra}`);
  const raw = await readJson<{ envelope: { description: string } }>(web, "/v1/view/raw/transaction/rotated", {});
  assert.equal(raw.envelope.description, "Rotated values [REDACTED] / [REDACTED] / [REDACTED] / [REDACTED]");
});

test("authenticated Raw and SSE requests wait for a concurrent login to refresh redaction", async (t) => {
  const f = storeFixture(t);
  const initial = "login-redaction-before";
  const rotated = "login-redaction-after";
  f.admit("rotated", `Rotated ${initial} / ${rotated}`);
  let lookup = async () => initial;
  const viewerProvider = t.mock.fn(() => viewer);
  const extraProvider = t.mock.fn(() => lookup());
  const web = await consoleFixture(t, f.stateDir, { viewerSecret: viewerProvider, redactionSecrets: [extraProvider] });
  const headers = await web.signIn();
  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  const started = Promise.withResolvers<void>();
  const refreshed = Promise.withResolvers<string>();
  lookup = () => {
    started.resolve();
    return refreshed.promise;
  };
  viewerProvider.mock.resetCalls();
  extraProvider.mock.resetCalls();

  const rawPath = "/v1/view/raw/transaction/rotated";
  const ssePath = `${eventsPath}?cursor=${snapshot.streamCursor}`;
  const rawStarted = Promise.withResolvers<ServerResponse>();
  const sseStarted = Promise.withResolvers<ServerResponse>();
  const requestStart = channel("http.server.request.start");
  function onRequest(message: unknown) {
    const { request, response } = message as { request: { url: string }; response: ServerResponse };
    if (request.url === rawPath) rawStarted.resolve(response);
    if (request.url === ssePath) sseStarted.resolve(response);
  }
  requestStart.subscribe(onRequest);
  const login = web.login();
  void login.catch(() => {});
  type Raw = { envelope: { description: string } };
  try {
    await started.promise;
    const reads = Promise.all([readJson<Raw>(web, rawPath, headers), openEvents(t, web, headers, snapshot.streamCursor)]);
    void reads.catch(() => {});
    const [rawResponse, sseResponse] = await Promise.all([rawStarted.promise, sseStarted.promise]);
    assert.equal(rawResponse.headersSent, false, "Raw must wait for the pending login refresh");
    assert.equal(sseResponse.headersSent, false, "SSE must wait for the pending login refresh");
    refreshed.resolve(rotated);

    const [raw, stream] = await reads;
    assert.equal(await stream.next(), "comment");
    await stream.disconnect();
    assert.equal(raw.envelope.description, "Rotated [REDACTED] / [REDACTED]");
    assert.equal((await login).status, 204);
    assert.deepEqual([viewerProvider.mock.callCount(), extraProvider.mock.callCount()], [1, 1]);
  } finally {
    requestStart.unsubscribe(onRequest);
    refreshed.resolve(rotated);
  }

  viewerProvider.mock.resetCalls();
  extraProvider.mock.resetCalls();
  const cached = await readJson<Raw>(web, rawPath, headers);
  assert.equal(cached.envelope.description, "Rotated [REDACTED] / [REDACTED]");
  assert.deepEqual([viewerProvider.mock.callCount(), extraProvider.mock.callCount()], [0, 0]);
});

test("async secret refresh coalesces view requests and fails closed before calling other providers", async (t) => {
  const f = storeFixture(t);
  const initialViewer = "async-viewer-before";
  const rotatedViewer = "async-viewer-after";
  const initialExtra = "async-redaction-before";
  const rotatedExtra = "async-redaction-after";
  const initialSummary = `Initial ${initialViewer} / ${initialExtra}`;
  f.admit("active", initialSummary);
  let viewerLookup = async () => initialViewer;
  let extraLookup = async () => initialExtra;
  const viewerProvider = t.mock.fn(() => viewerLookup());
  const extraProvider = t.mock.fn(() => extraLookup());
  const web = await consoleFixture(t, f.stateDir, { requireViewerAuth: false, viewerSecret: viewerProvider,
    redactionSecrets: [extraProvider] });
  const snapshot = await readJson<Snapshot>(web, snapshotPath, {});
  assert.equal(snapshot.transactions[0].summary, "Initial [REDACTED] / [REDACTED]");
  viewerProvider.mock.resetCalls();
  extraProvider.mock.resetCalls();

  f.admit("rotated", `Rotated ${initialViewer} / ${rotatedViewer} / ${initialExtra} / ${rotatedExtra}`);
  const viewerStarted = Promise.withResolvers<void>();
  const extraStarted = Promise.withResolvers<void>();
  const viewerResult = Promise.withResolvers<string>();
  const extraResult = Promise.withResolvers<string>();
  viewerLookup = () => {
    viewerStarted.resolve();
    return viewerResult.promise;
  };
  extraLookup = () => {
    extraStarted.resolve();
    return extraResult.promise;
  };

  const eventRequest = Promise.withResolvers<void>();
  const requestStart = channel("http.server.request.start");
  function onRequest(message: unknown) {
    const { request } = message as { request: { url: string } };
    if (request.url.startsWith(`${eventsPath}?`)) eventRequest.resolve();
  }
  requestStart.subscribe(onRequest);
  const rawPath = "/v1/view/raw/transaction/rotated";
  const raw = readJson<{ envelope: { description: string } }>(web, rawPath, {});
  const events = openEvents(t, web, {}, snapshot.streamCursor);
  const responses = Promise.all([raw, events]);
  void responses.catch(() => {});
  try {
    // Both requests have reached the server while the viewer provider is still pending.
    await Promise.all([viewerStarted.promise, eventRequest.promise]);
    assert.equal((await web.request("/")).status, 200);
    assert.equal(viewerProvider.mock.callCount(), 1);
    assert.equal(extraProvider.mock.callCount(), 0);
    viewerResult.resolve(rotatedViewer);
    await extraStarted.promise;
    assert.equal((await web.request("/")).status, 200);
    assert.equal(extraProvider.mock.callCount(), 1);
  } finally {
    requestStart.unsubscribe(onRequest);
    viewerResult.resolve(rotatedViewer);
    extraResult.resolve(rotatedExtra);
  }
  const [result, stream] = await responses;
  await stream.disconnect();
  assert.equal(result.envelope.description, "Rotated [REDACTED] / [REDACTED] / [REDACTED] / [REDACTED]");
  assert.equal(viewerProvider.mock.callCount(), 1);
  assert.equal(extraProvider.mock.callCount(), 1);

  viewerLookup = async () => { throw new Error("fixture viewer unavailable"); };
  const blockedExtra = Promise.withResolvers<string>();
  extraLookup = () => blockedExtra.promise;
  try {
    for (const path of [snapshotPath, rawPath, eventsPath]) {
      const response = await web.request(path);
      assert.equal(response.status, 503, path);
      assert.deepEqual(await response.json(), { error: "viewer_unavailable" });
    }
    assert.equal(extraProvider.mock.callCount(), 1);
  } finally {
    blockedExtra.resolve(rotatedExtra);
  }
});

test("transaction list and detail identify separate events for the same PR, including a legacy route receipt", async (t) => {
  const f = storeFixture(t);
  const cases = [
    { id: "11111111-opened", event: "pull_request", action: "opened", generation: 1 },
    { id: "22222222-comment", event: "issue_comment", action: "created", generation: 4 },
    { id: "33333333-closed", event: "pull_request", action: "closed", generation: 2 },
  ];
  const update = f.events.db.prepare(`UPDATE transactions SET object_kind = 'pull_request', object_number = 2,
    envelope = ?, generation = ?, updated_at = ? WHERE transactionId = ?`);
  for (const [index, fixture] of cases.entries()) {
    const { intent } = f.admit(fixture.id);
    const envelope = { ...intent.envelope, event: index === 1 ? undefined : { ...intent.event, name: fixture.event, action: fixture.action } };
    update.run(JSON.stringify(envelope), fixture.generation, time + index, fixture.id);
    if (index === 1) f.events.route({ ...intent, pointer: { ...intent.pointer, event: fixture.event, action: fixture.action } });
  }
  const web = await consoleFixture(t, f.stateDir, { requireViewerAuth: false });
  type Identity = { triggerEvent: string; generation: number; shortId: string; updatedAt: number };
  const list = await readJson<Page<Identity & { ref: string; objectNumber: number }>>(web, "/v1/view/transactions", {});
  assert.equal(list.items.length, 3);
  for (const [index, fixture] of cases.entries()) {
    const { ref, objectNumber, ...item } = list.items[2 - index];
    assert.equal(objectNumber, 2);
    const expected = { triggerEvent: `${fixture.event}.${fixture.action}`, generation: fixture.generation,
      shortId: fixture.id.slice(0, 8), updatedAt: time + index };
    for (const key of Object.keys(expected) as (keyof Identity)[]) assert.equal(item[key], expected[key]);
    const { transaction } = await readJson<{ transaction: Identity }>(web, `/v1/view/transactions/${ref}/overview`, {});
    for (const key of Object.keys(expected) as (keyof Identity)[]) assert.equal(transaction[key], expected[key]);
  }
});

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
  const stream = await openEvents(t, web, headers, initial.streamCursor);
  const firstId = initial.streamCursor + 1;
  assert.deepEqual(await stream.next(), { id: firstId, event: "changed", data: { sources: ["events"] } });
  advance("实施");
  web.notify();
  assert.deepEqual(await stream.next(), { id: firstId + 1, event: "changed", data: { sources: ["events"] } });
  await stream.disconnect();

  // The stale query cursor would replay the first change as well. The header skips it.
  const resumed = await openEvents(t, web, { ...headers, "Last-Event-ID": String(firstId) }, initial.streamCursor);
  assert.deepEqual(await resumed.next(), { id: firstId + 1, event: "changed", data: { sources: ["events"] } });
  await resumed.disconnect();
  advance("独立审查");
  web.notify();
  assert.equal(f.store.transaction(tx.transactionId)?.phase, "独立审查");
  assert.equal(f.store.ledger().entries[0].summary, "Committed 独立审查");

  const stale = await openEvents(t, web, headers, initial.streamCursor);
  assert.deepEqual(await stale.next(), { event: "resync", data: { cursor: firstId + 2 } });
  assert.equal(await stale.next(), null);
  const refreshed = await readJson<Snapshot>(web, snapshotPath, headers);
  assert.equal(refreshed.streamCursor, firstId + 2);
  assert.equal(refreshed.transactions[0].phase, "独立审查");
  const live = await openEvents(t, web, headers, refreshed.streamCursor);
  assert.equal(await live.next(), "comment");
  advance("收尾");
  web.notify();
  assert.deepEqual(await live.next(), { id: refreshed.streamCursor + 1, event: "changed", data: { sources: ["events"] } });
  await live.disconnect();
});

test("SSE observes newline-terminated transcript appends after a transaction completes", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("finished");
  const { path } = f.worker(tx.transactionId, tx.piSession, { stdout: "Earlier result" });
  const web = await consoleFixture(t, f.stateDir, { pollIntervalMs: 20 });
  const headers = await web.signIn();
  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  const stream = await openEvents(t, web, headers, snapshot.streamCursor);
  assert.equal(await stream.next(), "comment");
  f.events.atomic(() => f.store.phase(tx, "收尾", "completed", "Finished", null, null));
  assert.deepEqual(await stream.next(), { event: "changed", id: snapshot.streamCursor + 1, data: { sources: ["events"] } });
  const complete = await readJson<Snapshot>(web, snapshotPath, headers);
  assert.equal(complete.transactions[0].status, "completed");
  appendFileSync(path, '{"stdout":"Late result"}');
  web.notify();
  const beforeNewline = await readJson<Snapshot>(web, snapshotPath, headers);
  assert.equal(beforeNewline.streamCursor, complete.streamCursor);
  appendFileSync(path, "\n");
  assert.deepEqual(await stream.next(), { event: "changed", id: complete.streamCursor + 1, data: { sources: ["transcripts"] } });
  const page = await readJson<Page<{ stdout?: string }>>(web, "/v1/view/transactions/finished/transcript", headers);
  assert.equal(page.items.at(-1)?.stdout, "Late result");
  await stream.disconnect();
});

test("SSE watches transcript appends for an incomplete transaction behind 101 newer incomplete transactions", async (t) => {
  const f = storeFixture(t);
  const { tx } = f.admit("oldest-active");
  f.events.atomic(() => {
    f.events.db.prepare("UPDATE transactions SET updated_at = ? WHERE transactionId = ?").run(time - 1, tx.transactionId);
    for (let i = 0; i < 101; i++) f.admit(`newer-${i}`);
  });
  const { path } = f.worker(tx.transactionId, tx.piSession, { stdout: "Earlier result" });
  const web = await consoleFixture(t, f.stateDir, { pollIntervalMs: 20 });
  const headers = await web.signIn();
  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  assert.equal(snapshot.transactions.length, 100);
  assert.ok(snapshot.transactions.every((row) => row.transactionId !== tx.transactionId));
  const stream = await openEvents(t, web, headers, snapshot.streamCursor);
  assert.equal(await stream.next(), "comment");
  appendFileSync(path, '{"stdout":"Old transaction latest result"}\n');
  assert.deepEqual(await stream.next(), { event: "changed", id: snapshot.streamCursor + 1, data: { sources: ["transcripts"] } });
  const page = await readJson<Page<{ stdout?: string }>>(web, `/v1/view/transactions/${tx.transactionId}/transcript`, headers);
  assert.equal(page.items.at(-1)?.stdout, "Old transaction latest result");
  await stream.disconnect();
});

test("an idle SSE stream ends when the session TTL expires and requires fresh login", async (t) => {
  const web = await consoleFixture(t, temporaryDirectory(t), { sessionTtlMs: 750 });
  const headers = await web.signIn();
  const snapshot = await readJson<Snapshot>(web, snapshotPath, headers);
  const stream = await openEvents(t, web, headers, snapshot.streamCursor);
  assert.equal(await stream.next(), "comment");
  assert.deepEqual(await stream.next(), { event: "auth_expired", data: {} });
  assert.equal(await stream.next(), null);
  assert.equal((await web.request(snapshotPath, { headers })).status, 401);
  assert.equal((await web.request(`${eventsPath}?cursor=${snapshot.streamCursor}`, { headers })).status, 401);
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
  assert.equal(latest.streamCursor, snapshot.streamCursor + 4);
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
    const stream = await openEvents(t, web, headers, snapshot.streamCursor);
    assert.deepEqual(await stream.next(), { id: snapshot.streamCursor + 1, event: "changed", data: { sources: ["events"] } });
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
  f.legacyBucket();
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
  // Pagination is driven by the nonce script, so the shell ships no static load-more control.
  assert.ok(!/<form\b|\son\w+\s*=|javascript:/i.test(html));
  assert.deepEqual([...html.matchAll(/<button\b[^>]*>([^<]+)<\/button>/g)].map((match) => match[1]),
    ["退出登录", "Close details"]);
  assert.match(html, /<div id="active-view"[^>]*><\/div>/);
  const source = /<script\b[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(source);
  assert.doesNotMatch(source, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|DOMParser)\b/);
  const script = new Script(source, { filename: "web-console-inline.js" });
  // The shell carries no markup sink or write control; web/web_ui.test.ts executes the same
  // script against a DOM fixture and proves external text reaches only textContent.
  assert.doesNotMatch(source, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|DOMParser|document\.write|eval|new Function)\b/);
  assert.doesNotMatch(html, /<form\b|<button\b[^>]*(?:method|action)=|<a\b[^>]*href="\/v1\/(?:operator|callbacks)/i);
  assert.doesNotMatch(source, /\/v1\/(?:operator|callbacks)\//);
  const snapshot = await readJson<{ transactions: { summary: string }[] }>(web, snapshotPath, headers);
  assert.equal(snapshot.transactions[0].summary, hostileText);
  const raw = await web.request("/v1/view/raw/transaction/active", { headers });
  assert.equal(raw.status, 200);
  assert.match(raw.headers.get("content-type") ?? "", /^application\/json/);
  assert.match(JSON.stringify(await raw.json()), /<img src=x onerror=alert\(1\)>/);
});

// ---------------------------------------------------------------------------
// Committed v2 projection over read-only HTTP
// ---------------------------------------------------------------------------

type V2Counts = { works: number; active: number; waitingGate: number; waitingTime: number; done: number; stopped: number;
  handedOff: number; gates: number; effects: { open: number; unknown: number; receipt: number } };
type V2Work = { workId: string; ref: string; repository: string; target: string | null; lifecycle: string;
  disposition: string | null; effectCounts: { open: number; unknown: number; receipt: number }; gateCount: number;
  childEntries: number; taskCount: number };
type V2Effect = { effectId: string; workId: string; settlement: string; intent: string; payloadSummary: string | null;
  remoteReceipt: string | null; workRef: string };
type V2Page<T> = { items: T[]; nextCursor: string | null; total: number; counts: T extends V2Work ? V2Counts : unknown };
type V2Snapshot = Snapshot & { v2: { counts: V2Counts; works: V2Work[]; gates: { gateId: string | null; entry: string | null;
  payloadHash: string | null; expectedSha: string | null; taskId: string }[]; effects: V2Effect[] } };

async function v2Fixture(t: TestContext) {
  const stateDir = temporaryDirectory(t);
  const events = new EventStore(join(stateDir, "events.sqlite3"), "test-console-v2", () => time);
  t.after(() => events.close());
  const store = new DurableStore(events, { now: () => time });
  const statePath = join(stateDir, "discord-ask.sqlite3");
  const storage = await openNodeSqliteStorage(statePath);
  await storage.close(BACKGROUND_CONTEXT);
  const db = new DatabaseSync(statePath);
  try {
    db.exec("INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES " +
      "(7, NULL, NULL, '{}'), (8, NULL, NULL, '{}'), (9, NULL, NULL, '{}')");
    const task = db.prepare(`INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record)
      VALUES (?, ?, ?, ?, 0, 0, ?)`);
    task.run(10, 7, "pi.generation", "running", JSON.stringify({ id: 10, conversationId: 7, kind: "pi.generation",
      background: false, state: { status: "running" }, startedAt: time - 5_000, input: { objective: "review" } }));
    task.run(11, 8, "pi.generation", "terminal", JSON.stringify({ id: 11, conversationId: 8, kind: "pi.generation",
      background: false, state: { status: "terminal" }, endedAt: time - 1_000 }));
    task.run(12, 9, "pi.generation", "waiting", JSON.stringify({ id: 12, conversationId: 9, kind: "pi.generation",
      background: false, state: { status: "waiting", on: [14], policy: "all" }, startedAt: time - 3_000 }));
    task.run(14, 9, "pi.tool", "sleeping", JSON.stringify({ id: 14, conversationId: 9, kind: "pi.tool",
      background: false, state: { status: "sleeping", until: time + 600_000,
        signals: [{ signal: "human_gate", key: "gate-1" }] }, startedAt: time - 2_500,
      input: { tool: "ask_operator", prompt: hostileText } }));
    const entry = db.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, ?, ?)");
    entry.run(1, 7, 1, JSON.stringify({ kind: "pi.user", model: [{ role: "user", content: "检查评论范围" }] }));
    entry.run(2, 7, 2, JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", content: [
      { type: "text", text: "读取 review.md" }, { type: "toolCall", id: "call-1", name: "read", arguments: { path: "review.md" } },
    ] }] }));
    entry.run(3, 9, 3, JSON.stringify({ kind: "pi.tool-result", model: [{ role: "toolResult", toolName: "ask_operator",
      content: "等待操作者" }] }));
  } finally { db.close(); }
  store.registerWorkIndex({ workId: "w-active", repository: "fixture/console", target: "pull_request:42",
    anchorTaskId: "10", childConversationId: "7", discordScopeId: "scope-1" });
  store.registerWorkIndex({ workId: "w-done", repository: "fixture/console", target: "pull_request:43",
    anchorTaskId: "11", childConversationId: "8", discordScopeId: "scope-1", disposition: "stopped" });
  store.registerWorkIndex({ workId: "w-gate", repository: "fixture/hands", target: null,
    anchorTaskId: "12", childConversationId: "9", discordScopeId: "scope-2" });
  // A legacy Active Ledger transaction must stay out of every v2 projection.
  const legacyRef = { repository: { id: 7, fullName: "fixture/legacy" }, object: { kind: "issue" as const, number: 5 } };
  const legacyEvent = { deliveryId: "delivery-legacy", eventKey: "event-legacy", name: "issues", action: "opened" };
  const legacyDecision = { action: "CONSULT" as const, description: "Legacy consult",
    route: { configRevision: "fixture-revision", matchKind: "matrix" as const, issueType: "type:task", issueStage: "draft" } };
  const legacyIntent: RouteIntent = { requestId: "dispatch-legacy", ref: legacyRef, event: legacyEvent, decision: legacyDecision,
    state: { kind: "issue", state: "open", labels: ["type:task"], stage: "draft", updatedAt: hour },
    pointer: { ...legacyRef, deliveryId: legacyEvent.deliveryId, event: legacyEvent.name, action: "opened", receivedAt: hour },
    envelope: { ...legacyDecision, version: 1, transactionId: "legacy-ledger-tx", requestId: "dispatch-legacy",
      repository: legacyRef.repository.fullName, object: legacyRef.object, event: legacyEvent, role: "execution",
      authorization: { source: "repository-policy", evidenceRef: "fixture-policy" } } };
  store.admit(legacyIntent, join(stateDir, "worktree-legacy"));
  store.beginWorkEffect({ effectId: "e-open", workId: "w-active", intent: "issue.create",
    canonicalPayloadSummary: `draft for ${viewer} payload` });
  store.beginWorkEffect({ effectId: "e-unknown", workId: "w-gate", intent: "review.publish",
    canonicalPayloadSummary: "review sha 2" });
  store.markWorkEffectUnknown("e-unknown");
  events.db.exec(`CREATE TABLE IF NOT EXISTS v2_pending_gates (
    gate_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, task_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
    expected_sha TEXT, entry TEXT NOT NULL) STRICT;`);
  events.db.prepare(`INSERT INTO v2_pending_gates (gate_id, work_id, task_id, payload_hash, expected_sha, entry)
    VALUES ('gate-1', 'w-gate', '14', ?, ?, 'ask_operator')`).run("a".repeat(64), "b".repeat(40));
  return { stateDir, statePath, events, store };
}

const navigationKeys = new Set(["ref", "workRef", "transactionRef", "bucketRef"]);

/** Opaque navigation refs come from a per-process key, so compare the projection without them. */
function stripRefs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripRefs);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !navigationKeys.has(key))
    .map(([key, child]) => [key, stripRefs(child)]));
}

test("works, effects, and work details project committed v2 facts over read-only HTTP", async (t) => {
  const f = await v2Fixture(t);
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();

  const works = await readJson<V2Page<V2Work>>(web, "/v1/view/works?filter=all&limit=10", headers);
  assert.equal(works.total, 3);
  assert.deepEqual(works.items.map((item) => [item.workId, item.lifecycle]),
    [["w-active", "active"], ["w-done", "stopped"], ["w-gate", "waiting-gate"]]);
  assert.deepEqual(works.counts, { works: 3, active: 1, waitingGate: 1, waitingTime: 0, done: 0, stopped: 1,
    handedOff: 0, gates: 1, effects: { open: 1, unknown: 1, receipt: 0 } });
  for (const item of works.items) assert.match(item.ref, /^~1\.[A-Za-z0-9_-]+$/);
  assert.deepEqual((await readJson<V2Page<V2Work>>(web, "/v1/view/works?filter=waiting-gate", headers)).items
    .map((item) => item.workId), ["w-gate"]);
  assert.equal((await readJson<V2Page<V2Work>>(web, "/v1/view/works?filter=done", headers)).items.length, 0);

  const active = works.items.find((item) => item.workId === "w-active")!;
  assert.deepEqual(active.effectCounts, { open: 1, unknown: 0, receipt: 0 });
  assert.equal(active.childEntries, 2);

  const gateWork = works.items.find((item) => item.workId === "w-gate")!;
  const detail = await readJson<{ work: V2Work; tasks: { taskId: string; kind: string; status: string; waitingOn: string[] }[];
    gates: { gateId: string; entry: string; payloadHash: string; expectedSha: string }[];
    effects: V2Effect[] }>(web, `/v1/view/works/${encodeURIComponent(gateWork.ref)}/overview`, headers);
  assert.deepEqual(detail.tasks.map((task) => [task.taskId, task.kind, task.status]),
    [["12", "pi.generation", "waiting"], ["14", "pi.tool", "sleeping"]]);
  assert.deepEqual(detail.tasks[1].waitingOn, ["human_gate"], "Pi object-shaped signals must project by name");
  assert.deepEqual(detail.gates.map((gate) => [gate.gateId, gate.entry, gate.expectedSha]), [["gate-1", "ask_operator", "b".repeat(40)]]);
  assert.equal(detail.gates[0].payloadHash, "a".repeat(64));
  assert.deepEqual(detail.effects.map((effect) => [effect.effectId, effect.settlement]), [["e-unknown", "unknown"]]);

  const transcript = await readJson<{ items: { entryId: number; role: string; preview: string; toolNames: string[] }[]; work: V2Work }>(
    web, `/v1/view/works/${encodeURIComponent(gateWork.ref)}/transcript?limit=10`, headers);
  assert.deepEqual(transcript.items.map((item) => [item.entryId, item.role, item.preview]), [[3, "toolResult", "等待操作者"]]);
  const activeTranscript = await readJson<{ items: { entryId: number; role: string; preview: string; toolNames: string[] }[];
    nextCursor: string | null }>(web, `/v1/view/works/${encodeURIComponent(active.ref)}/transcript?limit=1`, headers);
  assert.deepEqual(activeTranscript.items.map((item) => [item.entryId, item.toolNames]), [[2, ["read"]]]);
  assert.equal(activeTranscript.nextCursor !== null, true);

  const openEffects = await readJson<{ items: V2Effect[]; counts: { open: number; unknown: number; receipt: number } }>(
    web, "/v1/view/effects?settlement=all&limit=10", headers);
  assert.deepEqual(openEffects.items.map((effect) => [effect.effectId, effect.settlement]),
    [["e-unknown", "unknown"], ["e-open", "open"]]);
  assert.equal(openEffects.items[1].payloadSummary, `draft for [REDACTED] payload`);
  assert.doesNotMatch(JSON.stringify(openEffects), new RegExp(`draft for ${viewer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} payload`));

  const snapshot = await readJson<V2Snapshot>(web, snapshotPath, headers);
  assert.deepEqual(snapshot.v2.counts, works.counts);
  assert.equal(snapshot.v2.works.length, 3);
  assert.deepEqual(snapshot.v2.gates.map((gate) => gate.gateId), ["gate-1"]);
  assert.equal(snapshot.v2.effects[0].payloadSummary, "review sha 2");

  const post = await web.request("/v1/view/works", { method: "POST", headers });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET");
  await post.text();
  for (const [path, status] of [
    ["/v1/view/works?filter=bogus", 400], ["/v1/view/effects?settlement=bogus", 400],
    ["/v1/view/works?limit=0", 400], ["/v1/view/works/missing-work/overview", 404],
    ["/v1/view/works/missing-work/transcript?limit=4", 404], ["/v1/view/effects?cursor=stale", 400],
  ] as const) {
    const response = await web.request(path, { headers });
    assert.equal(response.status, status, path);
    await response.text();
  }
  const timeline = await readJson<{ nextCursor: string | null }>(web, "/v1/view/timeline?limit=1", headers);
  assert.ok(timeline.nextCursor);
  const crossed = await web.request(`/v1/view/works?limit=1&cursor=${encodeURIComponent(timeline.nextCursor)}`, { headers });
  assert.equal(crossed.status, 400);
  await crossed.text();
});

test("deleting derived indexes and views rebuilds the same HTTP projection without the Active Ledger runtime", async (t) => {
  const f = await v2Fixture(t);
  const read = async (web: ConsoleFixture, headers: HeadersInit) => ({
    snapshot: (await readJson<V2Snapshot>(web, snapshotPath, headers)).v2,
    works: await readJson<V2Page<V2Work>>(web, "/v1/view/works?filter=all&limit=10", headers),
    effects: await readJson<{ items: V2Effect[] }>(web, "/v1/view/effects?settlement=all&limit=10", headers),
    detail: await readJson(web, `/v1/view/works/${encodeURIComponent((await readJson<V2Page<V2Work>>(web,
      "/v1/view/works?filter=all&limit=10", headers)).items[2].ref)}/overview`, headers),
  });
  const web = await consoleFixture(t, f.stateDir);
  const headers = await web.signIn();
  const before = stripRefs(await read(web, headers)) as Awaited<ReturnType<typeof read>>;
  const liveBefore = await readJson<Snapshot>(web, snapshotPath, headers);
  assert.equal(liveBefore.ledger.entries.length, 1, "the legacy Active Ledger runtime keeps its own row");
  assert.deepEqual(liveBefore.ledger.entries.map((entry) => entry.transactionId), ["legacy-ledger-tx"]);
  assert.ok(before.snapshot.works.every((work) => work.workId !== "legacy-ledger-tx"));
  assert.ok(before.effects.items.every((effect) => effect.workId !== "legacy-ledger-tx"));
  await web.close();

  const eventsDb = new DatabaseSync(join(f.stateDir, "events.sqlite3"));
  try {
    eventsDb.exec("CREATE VIEW IF NOT EXISTS derived_v2_works AS SELECT work_id, disposition FROM work_index");
    eventsDb.exec("CREATE INDEX IF NOT EXISTS derived_effect_work ON effects(work_id)");
  } finally { eventsDb.close(); }
  const piDb = new DatabaseSync(f.statePath);
  try { piDb.exec("CREATE INDEX IF NOT EXISTS derived_entry_seq ON entries(commit_seq)"); } finally { piDb.close(); }
  for (const path of [join(f.stateDir, "events.sqlite3"), f.statePath]) {
    const db = new DatabaseSync(path);
    try {
      const derived = db.prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('index', 'view') AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string; type: string }[];
      assert.ok(derived.length > 0, "the fixture must expose derived indexes to delete");
      for (const { name, type } of derived) db.exec(`DROP ${type === "view" ? "VIEW" : "INDEX"} "${name.replaceAll('"', '""')}"`);
    } finally { db.close(); }
  }
  // Rewriting the runtime ledger version must not reach the v2 projection either.
  f.events.db.prepare("UPDATE ledger_revision SET version = 99").run();

  const rebuilt = await consoleFixture(t, f.stateDir);
  const rebuiltHeaders = await rebuilt.signIn();
  assert.deepEqual(stripRefs(await read(rebuilt, rebuiltHeaders)), before);
});

test("SSE raises v2 changes only after the commit lands", async (t) => {
  const f = await v2Fixture(t);
  const web = await consoleFixture(t, f.stateDir, { pollIntervalMs: 60_000 });
  const headers = await web.signIn();
  const initial = await readJson<V2Snapshot>(web, snapshotPath, headers);
  assert.equal(initial.v2.counts.works, 3);
  const stream = await openEvents(t, web, headers, initial.streamCursor);
  assert.equal(await stream.next(), "comment");

  // An uncommitted work row must not appear and must not advance the stream.
  f.events.db.exec("BEGIN");
  f.events.db.prepare(`INSERT INTO work_index (work_id, repository, target, anchor_task_id, child_conversation_id, discord_scope_id, disposition)
    VALUES ('w-uncommitted', 'fixture/console', NULL, '11', '8', 'scope-1', NULL)`).run();
  f.events.db.exec("ROLLBACK");
  web.notify();
  const unchanged = await readJson<V2Snapshot>(web, snapshotPath, headers);
  assert.equal(unchanged.v2.counts.works, 3);
  assert.equal(unchanged.streamCursor, initial.streamCursor);

  f.store.registerWorkIndex({ workId: "w-late", repository: "fixture/console", target: "issue:9",
    anchorTaskId: "11", childConversationId: "8", discordScopeId: "scope-1" });
  web.notify();
  assert.deepEqual(await stream.next(), { id: initial.streamCursor + 1, event: "changed", data: { sources: ["events"] } });
  const committed = await readJson<V2Snapshot>(web, snapshotPath, headers);
  assert.equal(committed.v2.counts.works, 4);
  assert.deepEqual(committed.v2.works.map((work) => work.workId), ["w-active", "w-done", "w-gate", "w-late"]);

  const writer = new DatabaseSync(f.statePath);
  try {
    writer.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (100, 7, NULL, 4, ?)")
      .run(JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", content: "已提交的结论" }] }));
  } finally { writer.close(); }
  web.notify();
  assert.deepEqual(await stream.next(), { id: initial.streamCursor + 2, event: "changed", data: { sources: ["pi"] } });
  const transcript = await readJson<{ items: { entryId: number; preview: string }[] }>(
    web, `/v1/view/works/${encodeURIComponent((await readJson<V2Page<V2Work>>(web, "/v1/view/works?filter=active",
      headers)).items[0].ref)}/transcript?limit=1`, headers);
  assert.deepEqual(transcript.items.map((item) => [item.entryId, item.preview]), [[100, "已提交的结论"]]);
  await stream.disconnect();
});

test("v2 projection redacts secrets and local paths and keeps external text literal", async (t) => {
  const f = await v2Fixture(t);
  const secret = "synthetic-v2-path-secret";
  const markup = "<b>demo</b>";
  const db = new DatabaseSync(f.statePath);
  try {
    db.prepare("UPDATE tasks SET record = ? WHERE id = 14").run(JSON.stringify({ id: 14, conversationId: 9,
      kind: "pi.tool", background: false, state: { status: "sleeping", until: time + 600_000,
        signals: [{ signal: "human_gate", key: "gate-1" }] },
      startedAt: time - 3_000, input: { tool: "ask_operator", prompt: `${markup} ${secret} /Users/example/demo.txt` } }));
    db.prepare("UPDATE entries SET record = ? WHERE id = 3").run(JSON.stringify({ kind: "pi.user",
      model: [{ role: "user", content: `${markup} ${secret} /Volumes/team/demo.md` }] }));
  } finally { db.close(); }
  f.events.db.prepare("UPDATE effects SET canonical_payload_summary = ? WHERE effect_id = 'e-open'")
    .run(`${markup} ${secret} /Users/example/demo.txt`);
  f.store.beginWorkEffect({ effectId: "e-receipt-path", workId: "w-active", intent: "discord.send",
    canonicalPayloadSummary: "receipt effect" });
  f.store.markWorkEffectUnknown("e-receipt-path");
  f.store.recordWorkEffectReceipt("e-receipt-path", `/private/var/demo/${secret}.txt`);

  const web = await consoleFixture(t, f.stateDir, { redactionSecrets: [secret] });
  const headers = await web.signIn();
  const works = await readJson<V2Page<V2Work>>(web, "/v1/view/works?filter=all&limit=10", headers);
  const gate = works.items.find((item) => item.workId === "w-gate")!;
  const detail = await readJson<{ tasks: { kind: string; input: string | null; waitingOn: string[] }[];
    gates: { payloadHash: string }[] }>(web, `/v1/view/works/${encodeURIComponent(gate.ref)}/overview`, headers);
  const transcript = await readJson<{ items: { preview: string }[] }>(
    web, `/v1/view/works/${encodeURIComponent(gate.ref)}/transcript?limit=10`, headers);
  const effects = await readJson<{ items: V2Effect[] }>(web, "/v1/view/effects?settlement=all&limit=10", headers);
  const snapshot = await readJson<V2Snapshot>(web, snapshotPath, headers);
  const open = effects.items.find((effect) => effect.effectId === "e-open")!;
  const receipt = effects.items.find((effect) => effect.effectId === "e-receipt-path")!;
  assert.deepEqual(detail.tasks.find((task) => task.kind === "pi.tool")!.waitingOn, ["human_gate"]);
  const markupTexts = [detail.tasks.find((task) => task.kind === "pi.tool")!.input, transcript.items[0].preview, open.payloadSummary,
    snapshot.v2.effects.find((effect) => effect.effectId === "e-open")!.payloadSummary];
  for (const value of [...markupTexts, receipt.remoteReceipt]) {
    assert.ok(typeof value === "string", "every v2 text field must stay a string");
    assert.ok(!value.includes(secret), `known secrets must be redacted: ${value}`);
    assert.ok(!value.includes("/Users/example/demo.txt") && !value.includes("/Volumes/team/demo.md")
      && !value.includes("/private/var/demo"), `local absolute paths must be redacted: ${value}`);
    assert.ok(value.includes("[LOCAL PATH]"), `redacted text must keep the path marker: ${value}`);
  }
  for (const value of markupTexts) assert.ok(value!.includes(markup), `external markup must stay literal text: ${value}`);
  assert.match(detail.gates[0].payloadHash, /^[a-f0-9]{64}$/, "non-text gate fields stay unchanged");
});
