import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { EventStore } from "./event_store.ts";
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
      stageSource: { kind: "github-issue-field", field: "Stage", reconcileSeconds: 300 },
      routes: [{ when: { labels: ["type:tooling"], stage: "ready" }, action: "EXEC", description: "run" }],
      defaultAction: "SILENT",
    },
    pullRequest: { unsubscribed: "REVIEW" },
    actions: { EXEC: "exec", CONSULT: "consult", REVIEW: "review", ISSUE_CREATE: "issue-create", NOTIFY: "notify" },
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
    const storeTemp = new EventStore(dbPath, "test", () => now);
    const cooldownStore = storeTemp.cooldownStore();
    storeTemp.close();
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
  assert.equal(stack.bus.store.pendingEvents(0, 100, now).length, 0);
  assert.equal(stack.dStore.nativeActions(now).length, 0);
  assert.equal(stack.bus.store.dueIssues(now).length, 0);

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
