import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { DurableRuntime } from "./durable_runtime.ts";
import { DurableStore } from "./durable_store.ts";
import { EventBus } from "./event_bus.ts";
import { createGitHubObjectReader, createGitHubReviewReader } from "./event_github.ts";
import type { SequencedEvent } from "./event_relay.ts";
import type { Workflow } from "./event_router.ts";
import { EventStore, openPersistentCooldownStore } from "./event_store.ts";
import type { NativeConfig } from "./native_config.ts";
import { openNativeGitHub } from "./native_github.ts";

const repo = { id: 44, fullName: "sandbox/project" };
const repo2 = { id: 45, fullName: "sandbox/other" };
const time = "2026-01-01T00:00:00.000Z";

function makeWorkflow(repository: string): Workflow {
  return {
    repository,
    configRevision: "test-rev",
    discordChannel: "general",
    entrySkill: "nantas-mode",
    repoRoot: "/tmp/repo",
    issueTargets: [repository],
    allowProjectResourceTrust: false,
    approval: { mode: "discord", approvers: ["1"], githubApprovers: ["61"] },
    issue: {
      primaryLabelPattern: "^type:",
      stageSource: { kind: "github-issue-field", field: "Stage", reconcileSeconds: 300 },
      stageKeys: ["untriaged", "ready"],
      emptyStageKey: "untriaged",
      matrix: { "type:tooling": { untriaged: "SILENT", ready: "EXEC" } },
      fallback: { untriaged: "SILENT", ready: "SILENT" },
      overrides: [],
    },
    pullRequest: { subscriptionFirst: true, unsubscribed: "REVIEW", includeDrafts: true, authors: "all" },
    actions: { EXEC: "exec", CONSULT: "consult", REVIEW: "review", ISSUE_CREATE: "issue-create", NOTIFY: "notify", SILENT: "silent" },
  } as unknown as Workflow;
}

function setupFakeAppEnv(context: TestContext, workflows: Map<string, Workflow>) {
  const dir = mkdtempSync(join(tmpdir(), "gh-rate-limit-"));
  const prevHome = process.env.HOME;
  process.env.HOME = dir;
  context.after(() => {
    process.env.HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });

  const { privateKey: execKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { privateKey: revKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const execPem = join(dir, "exec.pem");
  const revPem = join(dir, "rev.pem");
  writeFileSync(execPem, execKey.export({ type: "pkcs8", format: "pem" }));
  writeFileSync(revPem, revKey.export({ type: "pkcs8", format: "pem" }));

  mkdirSync(join(dir, ".pi", "agent"), { recursive: true });
  writeFileSync(join(dir, ".pi", "agent", "gh-agent-identity.json"), JSON.stringify({
    profiles: {
      "local-agent": { appId: 101, slug: "local-agent", privateKeyPath: execPem, botUserId: 1001 },
      "grok-bot": { appId: 102, slug: "grok-bot", privateKeyPath: revPem, botUserId: 1002 },
    },
  }));

  const config = {
    instance: {
      stateDir: dir,
      githubApps: {
        execution: { ghProfile: "local-agent" },
        review: { ghProfile: "grok-bot" },
      },
      relay: { baseUrl: "http://127.0.0.1:0", consumerId: "test", secretRef: "env:RELAY" },
      discord: { channelIds: { general: "1" } },
    },
    global: {
      discordPresentation: { excludeGithubAuthors: [] },
      objectReconcileSeconds: 900,
    },
    workflows,
  } as unknown as NativeConfig;

  return { dir, config };
}

function createFakeFetcher(
  handler: (url: URL, init?: RequestInit) => Promise<Response> | Response,
  now: () => number,
) {
  const externalCalls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/app") {
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      const payload = JSON.parse(Buffer.from(auth.split(".")[1], "base64url").toString("utf8")) as { iss: string };
      return Response.json(payload.iss === "101" ? { id: 101, slug: "local-agent" } : { id: 102, slug: "grok-bot" });
    }
    if (/^\/repos\/[^/]+\/[^/]+\/installation$/.test(url.pathname)) {
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      const payload = JSON.parse(Buffer.from(auth.split(".")[1], "base64url").toString("utf8")) as { iss: string };
      return Response.json(
        payload.iss === "101"
          ? { id: 9001, app_id: 101, suspended_at: null }
          : { id: 9002, app_id: 102, suspended_at: null },
      );
    }
    if (url.pathname === "/app/installations/9001/access_tokens") {
      return Response.json({
        token: "ghs_test_read_token",
        expires_at: new Date(now() + 3_600_000).toISOString(),
      });
    }
    externalCalls.push(url.pathname);
    return await handler(url, init);
  };
  return { fetcher, externalCalls };
}

test("primary rate limit 403/429 enforces X-RateLimit-Reset across repos and dialogue, and non-rate-limit 403 is not misclassified", async (context) => {
  let now = 1_700_000_000_000;
  const workflows = new Map([
    [repo.fullName, makeWorkflow(repo.fullName)],
    [repo2.fullName, makeWorkflow(repo2.fullName)],
  ]);
  const { config } = setupFakeAppEnv(context, workflows);

  let mode: "primary403" | "nonRateLimit403" | "ok" = "primary403";
  const resetEpochSec = Math.floor(now / 1000) + 120;
  const { fetcher, externalCalls } = createFakeFetcher((url) => {
    if (mode === "primary403") {
      return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetEpochSec) },
      });
    }
    if (mode === "nonRateLimit403") {
      return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "4999" },
      });
    }
    return Response.json({ ok: true, path: url.pathname });
  }, () => now);

  const ghFetch = await openNativeGitHub(config, new AbortController().signal, fetcher, undefined, { now: () => now });
  assert.equal(externalCalls.length, 0);

  // 1st request triggers primary 403 cooldown until resetEpochSec * 1000 + 1000
  const r1 = await ghFetch(`https://api.github.com/repos/${repo.fullName}/issues/1`);
  assert.equal(r1.status, 403);
  assert.equal(externalCalls.length, 1);

  // During cooldown (including exact resetEpochSec * 1000): 0 external requests across another repo & dialogue path
  now = resetEpochSec * 1000;
  const r2 = await ghFetch(`https://api.github.com/repos/${repo2.fullName}/issues/2`);
  assert.equal(r2.status, 429);
  assert.ok(Number(r2.headers.get("retry-after")) >= 1);
  assert.equal(externalCalls.length, 1);

  // Strictly after X-RateLimit-Reset (+1s): allowed again
  now = resetEpochSec * 1000 + 1_000;
  mode = "nonRateLimit403";
  const r3 = await ghFetch(`https://api.github.com/repos/${repo.fullName}/issues/1`);
  assert.equal(r3.status, 403);
  assert.equal(externalCalls.length, 2);

  // Non-rate-limit 403 must NOT trigger cooldown: next request immediately goes through
  mode = "ok";
  const r4 = await ghFetch(`https://api.github.com/repos/${repo2.fullName}/issues/2`);
  assert.equal(r4.status, 200);
  assert.equal(externalCalls.length, 3);
});

test("secondary rate limit respects Retry-After, defaults to >=60s without Retry-After, and applies exponential backoff", async (context) => {
  let now = 1_700_000_000_000;
  const workflows = new Map([[repo.fullName, makeWorkflow(repo.fullName)]]);
  const { config } = setupFakeAppEnv(context, workflows);

  let mode: "retryAfter429" | "secondary403NoHeader" | "ok" = "retryAfter429";
  const { fetcher, externalCalls } = createFakeFetcher(() => {
    if (mode === "retryAfter429") {
      return new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit" }), {
        status: 429,
        headers: { "retry-after": "25" },
      });
    }
    if (mode === "secondary403NoHeader") {
      return new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "4500" },
      });
    }
    return Response.json({ ok: true });
  }, () => now);

  const ghFetch = await openNativeGitHub(config, new AbortController().signal, fetcher, undefined, { now: () => now });

  // Retry-After: 25s
  const r1 = await ghFetch(`https://api.github.com/repos/${repo.fullName}/issues/1`);
  assert.equal(r1.status, 429);
  assert.equal(externalCalls.length, 1);

  now += 24_000;
  const r2 = await ghFetch(`https://api.github.com/repos/${repo.fullName}/issues/1`);
  assert.equal(r2.status, 429);
  assert.equal(externalCalls.length, 1);

  // After 25s: next request hits secondary 403 without Retry-After -> streak=2, base=60s -> 120s backoff
  now += 1_000;
  mode = "secondary403NoHeader";
  const r3 = await ghFetch(`https://api.github.com/repos/${repo.fullName}/issues/1`);
  assert.equal(r3.status, 403);
  assert.equal(externalCalls.length, 2);

  now += 119_000;
  const r4 = await ghFetch(`https://api.github.com/repos/${repo.fullName}/issues/1`);
  assert.equal(r4.status, 429);
  assert.equal(externalCalls.length, 2);

  now += 1_000;
  mode = "ok";
  const r5 = await ghFetch(`https://api.github.com/repos/${repo.fullName}/issues/1`);
  assert.equal(r5.status, 200);
  assert.equal(externalCalls.length, 3);
});

test("backlogged issues, inbox events, and native actions do not multiply requests during cooldown, survive restart without storm, recover boundedly, and preserve 404/410", async (context) => {
  let now = 1_700_000_000_000;
  const workflows = new Map([[repo.fullName, makeWorkflow(repo.fullName)]]);
  const { dir, config } = setupFakeAppEnv(context, workflows);

  let serverMode: "primary403" | "timeout" | "ok" | "gone410" = "primary403";
  let resetEpochSec = Math.floor(now / 1000) + 60;
  const { fetcher, externalCalls } = createFakeFetcher((url) => {
    if (serverMode === "primary403") {
      return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetEpochSec) },
      });
    }
    if (serverMode === "timeout") {
      throw new DOMException("The operation timed out", "TimeoutError");
    }
    if (serverMode === "gone410" && url.pathname.endsWith("/issues/1")) {
      return new Response(null, { status: 410 });
    }
    if (url.pathname === `/repos/${repo.fullName}`) return Response.json({ id: repo.id });
    if (url.pathname.endsWith("/issue-field-values")) return Response.json([]);
    const match = /\/issues\/(\d+)$/.exec(url.pathname);
    if (match) {
      return Response.json({
        number: Number(match[1]),
        title: `Issue ${match[1]}`,
        body: "",
        state: "open",
        labels: [],
        type: null,
        closed_at: null,
        updated_at: time,
      });
    }
    return new Response(null, { status: 404 });
  }, () => now);

  const dbPath = join(dir, "events.sqlite3");
  const relayEvents: SequencedEvent[] = [];
  const relay = {
    consumerId: "test",
    pull: async (after: number) => relayEvents.filter((e) => e.sequence > after),
    ack: async () => {},
  };

  const openStack = async () => {
    const cooldownStore = openPersistentCooldownStore(dbPath);
    const ghFetch = await openNativeGitHub(config, new AbortController().signal, fetcher, undefined, {
      now: () => now,
      cooldownStore,
    });
    const readObject = createGitHubObjectReader(ghFetch, undefined, true);
    const bus = new EventBus(dbPath, relay, workflows, {
      readObject,
      dispatch: async () => {},
    }, () => now, 900);
    ghFetch.bindCooldownStore(bus.store.cooldownStore());
    cooldownStore.close();
    const dStore = new DurableStore(bus.store, { now: () => now });
    const runtime = new DurableRuntime({
      bus,
      store: dStore,
      config,
      runner: { find: async () => "absent" } as never,
      readObject,
      readRepositoryId: async () => repo.id,
      readReview: createGitHubReviewReader(ghFetch),
      readPublishedReview: async () => false,
      reconcileReviewPublication: async () => "absent",
      readLifecycle: async () => true,
      readRelated: async () => false,
      presentation: {
        create: async () => ({ messageId: "m1" }),
        update: async () => {},
      } as never,
      callbackUrl: "http://127.0.0.1:0",
      owner: "test",
      worktrees: {} as never,
    });
    return { bus, dStore, runtime };
  };

  let stack = await openStack();

  // Queue 5 due issues + 3 inbox events + 2 native actions (10 backlogged objects)
  for (let n = 1; n <= 5; n++) {
    stack.bus.watchIssue({ repository: repo, object: { kind: "issue", number: n } });
  }
  for (let seq = 1; seq <= 3; seq++) {
    relayEvents.push({
      sequence: seq,
      repository: repo,
      receivedAt: time,
      deliveryId: `del-${seq}`,
      object: { kind: "issue", number: 10 + seq },
      event: "issues",
      action: "opened",
      updatedAt: time,
    });
  }
  for (let n = 1; n <= 2; n++) {
    stack.dStore.queueNativeAction(`native-${n}`, {
      repository: repo,
      receivedAt: time,
      deliveryId: `native-${n}`,
      object: { kind: "issue", number: 20 + n },
      event: "issues",
      action: "edited",
      updatedAt: time,
    });
  }

  await stack.bus.pullOnce(0);
  await stack.bus.processOnce();
  await stack.runtime.processOnce();

  // Only 1-2 initial in-flight GETs from the very first object (Promise.all of issue + repo), never 10x objects!
  const beforeCooldownCalls = externalCalls.length;
  assert.ok(beforeCooldownCalls <= 2, `expected <=2 external calls before cooldown engaged, got ${beforeCooldownCalls}`);

  // Simulate ticks during cooldown: 0 external requests
  for (let s = 1; s <= 20; s++) {
    now += 1_000;
    await stack.bus.processOnce();
    await stack.runtime.processOnce();
  }
  assert.equal(externalCalls.length, beforeCooldownCalls, "zero external requests during cooldown");

  // Simulate process restart mid-cooldown: still 0 external requests!
  stack.bus.close();
  stack = await openStack();
  now += 5_000;
  await stack.bus.processOnce();
  await stack.runtime.processOnce();
  assert.equal(externalCalls.length, beforeCooldownCalls, "zero external requests after restart during cooldown");

  // Advance past cooldown into timeout period -> each due item attempts once, then backs off (not every 1s!)
  now = resetEpochSec * 1000 + 2_000;
  serverMode = "timeout";
  await stack.bus.processOnce();
  await stack.runtime.processOnce();
  const afterFirstTimeoutBurst = externalCalls.length;
  assert.ok(afterFirstTimeoutBurst > beforeCooldownCalls);

  // Next 4 seconds: backoff >= 5s keeps external requests at 0
  for (let s = 1; s <= 4; s++) {
    now += 1_000;
    await stack.bus.processOnce();
    await stack.runtime.processOnce();
  }
  assert.equal(externalCalls.length, afterFirstTimeoutBurst, "bounded backoff prevents 1s retry storm on timeouts");

  // Advance 10s and recover -> all backlogged objects process cleanly
  now += 10_000;
  serverMode = "ok";
  await stack.bus.processOnce();
  await stack.runtime.processOnce();
  assert.equal(
    stack.bus.store.db.prepare("SELECT count(*) AS count FROM event_inbox WHERE status = 'pending'").get()?.count,
    0,
  );
  assert.equal(
    stack.bus.store.db.prepare("SELECT count(*) AS count FROM native_action_events").get()?.count,
    0,
  );
  assert.equal(
    stack.bus.store.db.prepare("SELECT count(*) AS count FROM event_issue_snapshots WHERE dueAt <= ?").get(now)?.count,
    0,
  );
  assert.equal(stack.bus.store.db.prepare("SELECT count(*) AS count FROM event_routes").get()?.count, 3);

  // Verify 404/410 retirement semantics remain intact
  now += 300_000;
  serverMode = "gone410";
  await stack.bus.processOnce();
  const issue1 = stack.bus.store.db.prepare("SELECT dueAt FROM event_issue_snapshots WHERE repositoryId = ? AND number = 1").get(repo.id) as { dueAt: number | null };
  assert.equal(issue1.dueAt, null, "410 retires issue snapshot");
  stack.bus.close();
});

test("legacy native_action_events schema upgrades idempotently with existing rows intact", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "native-action-upgrade-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "events.sqlite3");
  const events = new EventStore(dbPath, "fixture");
  events.close();

  const raw = new DatabaseSync(dbPath);
  raw.exec("DROP TABLE IF EXISTS native_action_events;");
  raw.exec("CREATE TABLE native_action_events (delivery_id TEXT PRIMARY KEY, pointer TEXT NOT NULL) STRICT;");
  raw.prepare("INSERT INTO native_action_events VALUES (?, ?)").run("d1", JSON.stringify({ deliveryId: "d1", action: "opened" }));
  raw.close();

  for (let open = 0; open < 2; open++) {
    const es = new EventStore(dbPath, "fixture");
    try {
      const ds = new DurableStore(es);
      assert.deepEqual(ds.nativeActions<{ deliveryId: string; action: string }>(), [{ deliveryId: "d1", action: "opened" }]);
    } finally {
      es.close();
    }
  }
});

test("in-flight success does not clear newer cooldown, Retry-After >1800s is preserved, and restart during cooldown emits zero wire requests", async (context) => {
  let now = 1_700_000_000_000;
  const workflows = new Map([[repo.fullName, makeWorkflow(repo.fullName)]]);
  const { dir, config } = setupFakeAppEnv(context, workflows);
  const db = new EventStore(join(dir, "cooldown.sqlite3"), "test");
  context.after(() => db.close());
  const store = db.cooldownStore();

  const hold = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const fake = createFakeFetcher((url) => {
    if (url.pathname.endsWith("/1")) {
      started.resolve();
      return hold.promise;
    }
    if (url.pathname.endsWith("/2")) {
      return new Response(null, { status: 429, headers: { "retry-after": "3600" } });
    }
    return Response.json({ ok: true });
  }, () => now);

  const wirePaths: string[] = [];
  const wireFetch: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    wirePaths.push(url.pathname);
    return fake.fetcher(input, init);
  };

  const open = () => openNativeGitHub(config, new AbortController().signal, wireFetch, undefined, { now: () => now, cooldownStore: store });
  const gh = await open();
  const base = `https://api.github.com/repos/${repo.fullName}/issues/`;

  // Start slow request 1 before cooldown, then trigger 3600s Retry-After on request 2
  const slow = gh(`${base}1`);
  await started.promise;
  const r2 = await gh(`${base}2`);
  assert.equal(r2.status, 429);
  assert.equal((store.get(9001)!.cooldownUntil - now) / 1000, 3600);

  // Restart while cooldown is active: zero wire requests (no /app, /installation, or /access_tokens)
  const beforeRestartCount = wirePaths.length;
  const restartedGh = await open();
  assert.deepEqual(wirePaths.slice(beforeRestartCount), []);

  // Late success of in-flight request 1 must NOT clear the cooldown established by request 2
  hold.resolve(Response.json({ ok: true }));
  await slow;
  assert.ok(store.get(9001)!.cooldownUntil > now);

  const beforeCooldownCheck = wirePaths.length;
  const r3 = await gh(`${base}3`);
  const r3Restarted = await restartedGh(`${base}3`);
  assert.equal(r3.status, 429);
  assert.equal(r3Restarted.status, 429);
  assert.equal(wirePaths.length - beforeCooldownCheck, 0);

  // After 3600s cooldown expires, restarted client lazily initializes and recovers
  now += 3_600_000;
  const r4 = await restartedGh(`${base}4`);
  assert.equal(r4.status, 200);
  assert.ok(wirePaths.slice(beforeCooldownCheck).includes(`/repos/${repo.fullName}/issues/4`));
});

test("reconcileIssues computes transient failure backoff from failure-completion time rather than loop start", async (context) => {
  let now = 1_700_000_000_000;
  let calls = 0;
  const workflows = new Map([[repo.fullName, makeWorkflow(repo.fullName)]]);
  const bus = new EventBus(":memory:", { consumerId: "test", pull: async () => [], ack: async () => {} }, workflows, {
    async readObject() {
      calls++;
      now += 10_000;
      throw new Error("timeout");
    },
  }, () => now);
  context.after(() => bus.close());

  bus.watchIssue({ repository: repo, object: { kind: "issue", number: 1 } });
  await bus.processOnce();
  const row = bus.store.db.prepare("SELECT dueAt FROM event_issue_snapshots WHERE number = 1").get() as { dueAt: number };
  assert.equal(row.dueAt - now, 5_000);

  now += 1_000;
  await bus.processOnce();
  assert.equal(calls, 1);
});

test("concurrent token-await race, shorter concurrent 429, and startup mint 429 preserve monotonic cooldown", async (context) => {
  let now = 1_700_000_000_000;
  const workflows = new Map([
    [repo.fullName, makeWorkflow(repo.fullName)],
    [repo2.fullName, makeWorkflow(repo2.fullName)],
  ]);
  const { dir, config } = setupFakeAppEnv(context, workflows);
  const db = new EventStore(join(dir, "race.sqlite3"), "test");
  context.after(() => db.close());
  const store = db.cooldownStore();

  // 1) Token-await race: repoB starts minting (held), repoA triggers 120s 429, then repoB token resolves.
  // repoB must re-check cooldown after await pending and emit 0 GETs.
  const mintB = Promise.withResolvers<Response>();
  const mintBStarted = Promise.withResolvers<void>();
  let firstMintB = true;
  let repoBGetCalls = 0;
  const wirePaths: string[] = [];

  const raceFetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    wirePaths.push(url.pathname);
    if (url.pathname === "/app") {
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      const payload = JSON.parse(Buffer.from(auth.split(".")[1], "base64url").toString("utf8")) as { iss: string };
      return Response.json(payload.iss === "101" ? { id: 101, slug: "local-agent" } : { id: 102, slug: "grok-bot" });
    }
    if (/^\/repos\/[^/]+\/[^/]+\/installation$/.test(url.pathname)) {
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      const payload = JSON.parse(Buffer.from(auth.split(".")[1], "base64url").toString("utf8")) as { iss: string };
      return Response.json(
        payload.iss === "101"
          ? { id: 9001, app_id: 101, suspended_at: null }
          : { id: 9002, app_id: 102, suspended_at: null },
      );
    }
    if (url.pathname === "/app/installations/9001/access_tokens") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { repositories?: string[] };
      if (body.repositories?.[0] === "other" && !firstMintB) {
        mintBStarted.resolve();
        return mintB.promise;
      }
      if (body.repositories?.[0] === "other") firstMintB = false;
      return Response.json({ token: "ghs_tok", expires_at: new Date(now + 120_000).toISOString() });
    }
    if (url.pathname.startsWith(`/repos/${repo.fullName}/`)) {
      return new Response(null, { status: 429, headers: { "retry-after": "120" } });
    }
    if (url.pathname.startsWith(`/repos/${repo2.fullName}/`)) {
      repoBGetCalls++;
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 404 });
  };

  const gh = await openNativeGitHub(config, new AbortController().signal, raceFetcher, undefined, { now: () => now, cooldownStore: store });
  // Advance 70s so repoB token is within 60s expiry window and must re-mint
  now += 70_000;
  const reqB = gh(`https://api.github.com/repos/${repo2.fullName}/issues/1`);
  await mintBStarted.promise;

  // Meanwhile repoA triggers 120s cooldown
  const reqA = await gh(`https://api.github.com/repos/${repo.fullName}/issues/1`);
  assert.equal(reqA.status, 429);
  const expectedUntil = now + 120_000;

  // Release repoB token mint: repoB must return synthetic 429 with 0 wire GETs and preserve cooldown
  mintB.resolve(Response.json({ token: "ghs_tok_b2", expires_at: new Date(now + 3_600_000).toISOString() }));
  const resB = await reqB;
  assert.equal(resB.status, 429);
  assert.equal(repoBGetCalls, 0);
  assert.equal(store.get(9001)!.cooldownUntil, expectedUntil);

  // 2) Concurrent 429s: 300s arrives first, 30s arrives second -> cooldownUntil stays >= +300s
  // (previous secondary 429 had streak=1, so next secondary 429 has streak=2 -> 300s * 2 = 600s)
  now += 120_000;
  const holdShort = Promise.withResolvers<Response>();
  const shortStarted = Promise.withResolvers<void>();
  const concurrentFetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/app" || url.pathname.endsWith("/installation") || url.pathname.endsWith("/access_tokens")) {
      return raceFetcher(input, init);
    }
    if (url.pathname.endsWith("/short")) {
      shortStarted.resolve();
      return holdShort.promise;
    }
    return new Response(null, { status: 429, headers: { "retry-after": "300" } });
  };
  firstMintB = true;
  const gh2 = await openNativeGitHub(config, new AbortController().signal, concurrentFetcher, undefined, { now: () => now, cooldownStore: store });
  const pShort = gh2(`https://api.github.com/repos/${repo.fullName}/issues/short`);
  await shortStarted.promise;
  await gh2(`https://api.github.com/repos/${repo.fullName}/issues/long`);
  const longUntil = store.get(9001)!.cooldownUntil;
  assert.equal(longUntil, now + 600_000);
  holdShort.resolve(new Response(null, { status: 429, headers: { "retry-after": "30" } }));
  await pShort;
  assert.equal(store.get(9001)!.cooldownUntil, longUntil);

  // 3) Startup mint 429 persists cooldown before throwing; subsequent restart emits 0 wire requests
  const startupDb = new EventStore(join(dir, "startup429.sqlite3"), "test");
  context.after(() => startupDb.close());
  const startupStore = startupDb.cooldownStore();
  const startupWire: string[] = [];
  const startupMint429Fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    startupWire.push(url.pathname);
    if (url.pathname.endsWith("/access_tokens")) {
      return new Response(null, { status: 429, headers: { "retry-after": "90" } });
    }
    return raceFetcher(input, init);
  };
  await assert.rejects(
    openNativeGitHub(config, new AbortController().signal, startupMint429Fetcher, undefined, { now: () => now, cooldownStore: startupStore }),
    /无法取得 GitHub App 只读凭据/,
  );
  assert.equal(startupStore.get(9001)!.cooldownUntil, now + 90_000);
  const beforeRestart = startupWire.length;
  await openNativeGitHub(config, new AbortController().signal, startupMint429Fetcher, undefined, { now: () => now, cooldownStore: startupStore });
  assert.deepEqual(startupWire.slice(beforeRestart), []);
});

test("real EventBus with 10 due issues bounds lazy /app 503 to one round, survives restart without storm, and clears key-0 streak on recovery", async (context) => {
  let now = 1_700_000_000_000;
  const workflows = new Map([[repo.fullName, makeWorkflow(repo.fullName)]]);
  const { dir, config } = setupFakeAppEnv(context, workflows);
  const dbPath = join(dir, "bus-init-503.sqlite3");

  let appMode: "503" | "429" | "ok" = "ok";
  const appWireCalls: string[] = [];
  const baseFake = createFakeFetcher((url) => {
    if (url.pathname === `/repos/${repo.fullName}`) return Response.json({ id: repo.id });
    if (url.pathname.endsWith("/issue-field-values")) return Response.json([]);
    const match = /\/issues\/(\d+)$/.exec(url.pathname);
    if (match) {
      return Response.json({
        number: Number(match[1]),
        title: `Issue ${match[1]}`,
        body: "",
        state: "open",
        labels: [],
        type: null,
        closed_at: null,
        updated_at: time,
      });
    }
    return new Response(null, { status: 404 });
  }, () => now);

  const wireFetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/app") {
      appWireCalls.push(url.pathname);
      if (appMode === "503") return new Response(null, { status: 503 });
      if (appMode === "429") return new Response(null, { status: 429, headers: { "retry-after": "60" } });
    }
    return baseFake.fetcher(input, init);
  };

  // Seed persistent cooldown + 10 due issues before opening deferred client
  const seedStore = openPersistentCooldownStore(dbPath);
  seedStore.set(9001, { cooldownUntil: now + 60_000, secondaryStreak: 1 });
  seedStore.close();

  const openBus = async () => {
    const cs = openPersistentCooldownStore(dbPath);
    const ghFetch = await openNativeGitHub(config, new AbortController().signal, wireFetcher, undefined, {
      now: () => now,
      cooldownStore: cs,
    });
    const bus = new EventBus(
      dbPath,
      { consumerId: "test", pull: async () => [], ack: async () => {} },
      workflows,
      { readObject: createGitHubObjectReader(ghFetch, undefined, true) },
      () => now,
    );
    ghFetch.bindCooldownStore(bus.store.cooldownStore());
    cs.close();
    return { bus, ghFetch };
  };

  let { bus } = await openBus();
  for (let n = 1; n <= 10; n++) {
    bus.watchIssue({ repository: repo, object: { kind: "issue", number: n } });
  }

  // Cooldown expires; /app returns 503. All 10 due issues in one tick must emit at most 1 round (2 /app calls), not 20.
  now += 61_000;
  appMode = "503";
  const before503 = appWireCalls.length;
  await bus.processOnce();
  assert.equal(appWireCalls.length - before503, 2);

  // Restart during the 5s init backoff: 0 /app wire calls
  bus.close();
  now += 1_000;
  ({ bus } = await openBus());
  await bus.processOnce();
  assert.equal(appWireCalls.length - before503, 2);

  // Advance past 5s backoff and recover: all 10 issues succeed
  now += 5_000;
  appMode = "ok";
  await bus.processOnce();
  assert.equal(bus.store.dueIssues(now).length, 0);
  bus.close();

  // Part 2: startup /app 429 clears key-0 streak after successful init + GET, so next-day 429 stays 60s (not 120s)
  const dayDbPath = join(dir, "key0-reset.sqlite3");
  const dayStore = openPersistentCooldownStore(dayDbPath);
  context.after(() => dayStore.close());
  appMode = "429";
  await assert.rejects(
    openNativeGitHub(config, new AbortController().signal, wireFetcher, undefined, { now: () => now, cooldownStore: dayStore }),
    /GitHub App 身份验证失败/,
  );
  assert.deepEqual(dayStore.get(0), { cooldownUntil: now + 60_000, secondaryStreak: 1 });

  now += 60_000;
  appMode = "ok";
  const ghRecovered = await openNativeGitHub(config, new AbortController().signal, wireFetcher, undefined, { now: () => now, cooldownStore: dayStore });
  const okGet = await ghRecovered(`https://api.github.com/repos/${repo.fullName}/issues/1`);
  assert.equal(okGet.status, 200);
  assert.equal(dayStore.get(0), undefined);

  // Next day independent /app 429 Retry-After: 60 must be 60s (streak=1), not 120s
  now += 86_400_000;
  appMode = "429";
  await assert.rejects(
    openNativeGitHub(config, new AbortController().signal, wireFetcher, undefined, { now: () => now, cooldownStore: dayStore }),
    /GitHub App 身份验证失败/,
  );
  assert.deepEqual(dayStore.get(0), { cooldownUntil: now + 60_000, secondaryStreak: 1 });
});

test("permanent init failures (non-rate-limit 403 on access_tokens, 401/404 on /app or installation) never write cooldown, cache in-process without storm, fail on restart, and recover once permissions return", async (context) => {
  let now = 1_700_000_000_000;
  const workflows = new Map([[repo.fullName, makeWorkflow(repo.fullName)]]);
  const { dir, config } = setupFakeAppEnv(context, workflows);

  // 1) access_tokens returns non-rate-limit 403 during lazy init (after cooldown expires)
  const db1 = openPersistentCooldownStore(join(dir, "perm-mint.sqlite3"));
  context.after(() => db1.close());
  db1.set(9001, { cooldownUntil: now + 10_000, secondaryStreak: 1 });

  let mintDenied = true;
  const wire1: string[] = [];
  const base1 = createFakeFetcher(() => Response.json({ ok: true }), () => now);
  const fetch1: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    wire1.push(url.pathname);
    if (url.pathname.endsWith("/access_tokens") && mintDenied) {
      return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "4999" },
      });
    }
    return base1.fetcher(input, init);
  };

  const gh1 = await openNativeGitHub(config, new AbortController().signal, fetch1, undefined, { now: () => now, cooldownStore: db1 });
  now += 15_000;
  await assert.rejects(gh1(`https://api.github.com/repos/${repo.fullName}/issues/1`), /无法取得 GitHub App 只读凭据/);
  assert.equal(db1.get(0), undefined);
  assert.equal(db1.active?.(now), undefined);

  // Subsequent objects in same process fail with cached permanent error and 0 wire requests
  const afterFirstPerm = wire1.length;
  for (let i = 2; i <= 5; i++) {
    await assert.rejects(gh1(`https://api.github.com/repos/${repo.fullName}/issues/${i}`), /无法取得 GitHub App 只读凭据/);
  }
  assert.equal(wire1.length, afterFirstPerm);

  // Restart must NOT skip startup verification (re-runs wire checks and fails clearly)
  await assert.rejects(
    openNativeGitHub(config, new AbortController().signal, fetch1, undefined, { now: () => now, cooldownStore: db1 }),
    /无法取得 GitHub App 只读凭据/,
  );
  assert.ok(wire1.length > afterFirstPerm);

  // Once permissions are restored, restart succeeds
  mintDenied = false;
  const gh1Ok = await openNativeGitHub(config, new AbortController().signal, fetch1, undefined, { now: () => now, cooldownStore: db1 });
  assert.equal((await gh1Ok(`https://api.github.com/repos/${repo.fullName}/issues/1`)).status, 200);

  // 2) /app 401 and /installation 404 during lazy init do not write cooldown and fail on restart
  for (const [label, pathMatch, status, expectedErr] of [
    ["app401", "/app", 401, /GitHub App 身份验证失败/],
    ["install404", `/repos/${repo.fullName}/installation`, 404, /GitHub App 未在配置仓库中有效安装/],
  ] as const) {
    const db2 = openPersistentCooldownStore(join(dir, `perm-${label}.sqlite3`));
    context.after(() => db2.close());
    db2.set(9001, { cooldownUntil: now + 10_000, secondaryStreak: 1 });
    const wire2: string[] = [];
    const fetch2: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      wire2.push(url.pathname);
      if (url.pathname === pathMatch) return new Response(null, { status });
      return base1.fetcher(input, init);
    };
    const gh2 = await openNativeGitHub(config, new AbortController().signal, fetch2, undefined, { now: () => now, cooldownStore: db2 });
    now += 15_000;
    await assert.rejects(gh2(`https://api.github.com/repos/${repo.fullName}/issues/1`), expectedErr);
    assert.equal(db2.get(0), undefined);
    const count2 = wire2.length;
    await assert.rejects(gh2(`https://api.github.com/repos/${repo.fullName}/issues/2`), expectedErr);
    assert.equal(wire2.length, count2);
    await assert.rejects(
      openNativeGitHub(config, new AbortController().signal, fetch2, undefined, { now: () => now, cooldownStore: db2 }),
      expectedErr,
    );
    assert.ok(wire2.length > count2);
  }
});

test("real loopback truncated 200/401/403/404 body streams after headers are transient and recover on same client, while complete 401/403/404 stay permanent and cold 503 persists backoff", async (context) => {
  let now = 1_700_000_000_000;
  const workflows = new Map([[repo.fullName, makeWorkflow(repo.fullName)]]);
  const { dir, config } = setupFakeAppEnv(context, workflows);

  let truncateStatus: 200 | 401 | 403 | 404 | null = 200;
  const observedStatuses: number[] = [];
  const connSockets = new Map<string, { destroy(): void }>();
  let nextConnId = 0;
  let openedTruncated = 0;
  let destroyedTruncated = 0;

  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    const connId = String(req.headers["x-conn-id"] ?? "");
    if (url === "/app" && truncateStatus !== null) {
      openedTruncated++;
      if (req.socket) connSockets.set(connId, req.socket);
      res.writeHead(truncateStatus, { "Content-Type": "application/json", "Content-Length": "500" });
      res.write("{");
      return;
    }
    if (url === "/app") {
      const auth = req.headers.authorization ?? "";
      const payload = JSON.parse(Buffer.from(auth.split(".")[1], "base64url").toString("utf8")) as { iss: string };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload.iss === "101" ? { id: 101, slug: "local-agent" } : { id: 102, slug: "grok-bot" }));
      return;
    }
    if (url.endsWith("/installation")) {
      const auth = req.headers.authorization ?? "";
      const payload = JSON.parse(Buffer.from(auth.split(".")[1], "base64url").toString("utf8")) as { iss: string };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload.iss === "101"
        ? { id: 9001, app_id: 101, suspended_at: null }
        : { id: 9002, app_id: 102, suspended_at: null }));
      return;
    }
    if (url.endsWith("/access_tokens")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: "ghs_loopback", expires_at: new Date(now + 3_600_000).toISOString() }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const port = (server.address() as { port: number }).port;

  const loopbackFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const connId = String(++nextConnId);
    const headers = new Headers(init?.headers);
    headers.set("x-conn-id", connId);
    const response = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { ...init, headers });
    observedStatuses.push(response.status);
    const sock = connSockets.get(connId);
    if (sock) {
      connSockets.delete(connId);
      setTimeout(() => {
        destroyedTruncated++;
        sock.destroy();
      }, 10);
    }
    return response;
  };

  for (const status of [200, 401, 403, 404] as const) {
    observedStatuses.length = 0;
    truncateStatus = status;
    const db = openPersistentCooldownStore(join(dir, `loopback-trunc-${status}.sqlite3`));
    context.after(() => db.close());
    db.set(9001, { cooldownUntil: now + 10_000, secondaryStreak: 1 });

    const gh = await openNativeGitHub(config, new AbortController().signal, loopbackFetch, undefined, { now: () => now, cooldownStore: db });
    now += 15_000;
    await assert.rejects(gh(`https://api.github.com/repos/${repo.fullName}/issues/1`), /GitHub App 身份验证失败/);
    assert.ok(observedStatuses.includes(status), `expected headers ${status} before body truncation, got ${observedStatuses}`);
    assert.equal(db.get(0)?.cooldownUntil, now + 5_000);

    // Upstream recovers: after backoff, the SAME client re-initializes and succeeds
    truncateStatus = null;
    now += 10_000;
    const ok = await gh(`https://api.github.com/repos/${repo.fullName}/issues/1`);
    assert.equal(ok.status, 200);
    assert.equal(db.get(0), undefined);
  }
  assert.equal(openedTruncated, destroyedTruncated);
  assert.equal(openedTruncated, 8);

  // Contrast: cold 503 on initial startup persists key-0 backoff across 3 starts (2 wire calls total), then recovers
  let coldMode: "503" | "ok" = "503";
  let coldHits = 0;
  const baseFake = createFakeFetcher(() => Response.json({ ok: true }), () => now);
  const coldFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/app") {
      coldHits++;
      if (coldMode === "503") return new Response(null, { status: 503 });
    }
    return baseFake.fetcher(input, init);
  };
  const coldDbPath = join(dir, "cold-503.sqlite3");
  for (let i = 0; i < 3; i++) {
    const coldDb = openPersistentCooldownStore(coldDbPath);
    await openNativeGitHub(config, new AbortController().signal, coldFetch, undefined, { now: () => now, cooldownStore: coldDb }).catch(() => {});
    coldDb.close();
  }
  assert.equal(coldHits, 2);
  now += 5_000;
  coldMode = "ok";
  const coldDbRecovered = openPersistentCooldownStore(coldDbPath);
  context.after(() => coldDbRecovered.close());
  const ghColdOk = await openNativeGitHub(config, new AbortController().signal, coldFetch, undefined, { now: () => now, cooldownStore: coldDbRecovered });
  assert.equal((await ghColdOk(`https://api.github.com/repos/${repo.fullName}/issues/1`)).status, 200);
  assert.equal(coldDbRecovered.get(0), undefined);

  // Contrast: complete non-rate-limit 401/403/404 (empty and 65536B at-limit) are permanent (no key-0 cooldown, restart still fails)
  for (const status of [401, 403, 404] as const) {
    for (const body of ["", "x".repeat(65_536)]) {
      const dbP = openPersistentCooldownStore(join(dir, `contrast-perm-${status}-${body.length}.sqlite3`));
      context.after(() => dbP.close());
      const permFetch: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/app") {
          return new Response(body, { status, headers: { "x-ratelimit-remaining": "4999" } });
        }
        return baseFake.fetcher(input, init);
      };
      await assert.rejects(
        openNativeGitHub(config, new AbortController().signal, permFetch, undefined, { now: () => now, cooldownStore: dbP }),
        /GitHub App 身份验证失败/,
      );
      assert.equal(dbP.get(0), undefined);
      await assert.rejects(
        openNativeGitHub(config, new AbortController().signal, permFetch, undefined, { now: () => now, cooldownStore: dbP }),
        /GitHub App 身份验证失败/,
      );
    }
  }

  // Over-limit 65537B error body is size-limit cancelled -> complete=false -> transient (never permanent), recovers on same client
  let overLimit = true;
  const dbOver = openPersistentCooldownStore(join(dir, "over-limit.sqlite3"));
  context.after(() => dbOver.close());
  dbOver.set(9001, { cooldownUntil: now + 10_000, secondaryStreak: 1 });
  const overFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/app" && overLimit) {
      return new Response("x".repeat(65_537), { status: 403, headers: { "x-ratelimit-remaining": "4999" } });
    }
    return baseFake.fetcher(input, init);
  };
  const ghOver = await openNativeGitHub(config, new AbortController().signal, overFetch, undefined, { now: () => now, cooldownStore: dbOver });
  now += 15_000;
  await assert.rejects(ghOver(`https://api.github.com/repos/${repo.fullName}/issues/1`), /GitHub App 身份验证失败/);
  assert.equal(dbOver.get(0)?.cooldownUntil, now + 5_000);
  overLimit = false;
  now += 5_000;
  assert.equal((await ghOver(`https://api.github.com/repos/${repo.fullName}/issues/1`)).status, 200);
  assert.equal(dbOver.get(0), undefined);

  // 429 + Retry-After: 3600 with truncated/failing body stream preserves 3600s cooldown (not generic 5s)
  const dbRetryCut = openPersistentCooldownStore(join(dir, "retry-cut.sqlite3"));
  context.after(() => dbRetryCut.close());
  const retryCutFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/app") {
      const brokenBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
          controller.error(new TypeError("stream truncated"));
        },
      });
      return new Response(brokenBody, { status: 429, headers: { "retry-after": "3600" } });
    }
    return baseFake.fetcher(input, init);
  };
  await assert.rejects(
    openNativeGitHub(config, new AbortController().signal, retryCutFetch, undefined, { now: () => now, cooldownStore: dbRetryCut }),
    /GitHub App 身份验证失败/,
  );
  assert.equal(dbRetryCut.get(0)?.cooldownUntil, now + 3_600_000);

  // Complete body-type secondary 403 (no retry-after / remaining=0) triggers >=60s rate-limit cooldown
  const dbBodySec = openPersistentCooldownStore(join(dir, "body-secondary.sqlite3"));
  context.after(() => dbBodySec.close());
  const bodySecFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/app") {
      return new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "4999" },
      });
    }
    return baseFake.fetcher(input, init);
  };
  await assert.rejects(
    openNativeGitHub(config, new AbortController().signal, bodySecFetch, undefined, { now: () => now, cooldownStore: dbBodySec }),
    /GitHub App 身份验证失败/,
  );
  assert.equal(dbBodySec.get(0)?.cooldownUntil, now + 60_000);

  // 200 OK with empty body or invalid JSON is transient (recovers on same client)
  for (const bad200 of ["", "{invalid"]) {
    let sendBad200 = true;
    const dbBad = openPersistentCooldownStore(join(dir, `bad-200-${bad200.length}.sqlite3`));
    context.after(() => dbBad.close());
    dbBad.set(9001, { cooldownUntil: now + 10_000, secondaryStreak: 1 });
    const badFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/app" && sendBad200) {
        return new Response(bad200, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFake.fetcher(input, init);
    };
    const ghBad = await openNativeGitHub(config, new AbortController().signal, badFetch, undefined, { now: () => now, cooldownStore: dbBad });
    now += 15_000;
    await assert.rejects(ghBad(`https://api.github.com/repos/${repo.fullName}/issues/1`), /GitHub App 身份验证失败/);
    assert.equal(dbBad.get(0)?.cooldownUntil, now + 5_000);
    sendBad200 = false;
    now += 5_000;
    assert.equal((await ghBad(`https://api.github.com/repos/${repo.fullName}/issues/1`)).status, 200);
  }
});
