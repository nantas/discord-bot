import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { EventBus, openNativeEventBus, routedEvent, type EventBusPorts } from "./event_bus.ts";
import { createGitHubObjectReader, createGitHubPullRequestActivityReaders, createRecentGitHubObjectsReader, InvalidGitHubActivity } from "./event_github.ts";
import { createRelayTransport, type SequencedEvent } from "./event_relay.ts";
import { stableKey, type IssueState, type ObjectRef, type PullRequestState, type Workflow } from "./durable_v2_types.ts";
import { openNativeState, type NativeConfig, type WorkflowV2 } from "./native_config.ts";
import { createSelfAuthorMatcher } from "./native_github.ts";
import type { GitHubEventInput } from "./github_templates.ts";
import { normalizePointer } from "./relay/pointer.ts";
import { createRelay } from "./relay/server.ts";

const repo = { id: 44, fullName: "hardpixel-games/dwbonk-design" };
const otherRepo = { id: 45, fullName: "sandbox/another" };
const issue: ObjectRef = { repository: repo, object: { kind: "issue", number: 12 } };
const pr: ObjectRef = { repository: repo, object: { kind: "pull_request", number: 29 } };
const head = "a".repeat(40);
const nextHead = "b".repeat(40);
const time = "2026-01-01T00:00:00Z";
const later = "2026-01-02T00:00:00Z";
const issueState: IssueState = { kind: "issue", state: "open", stage: null, labels: [], updatedAt: time };
const prState: PullRequestState = { kind: "pull_request", state: "open", headSha: head, draft: false, updatedAt: time, merged: false, closedAt: null };

function workflow(): Workflow {
  const document = readFileSync(new URL("./fixtures/legacy-workflow.json", import.meta.url), "utf8");
  return { ...JSON.parse(document), repository: repo.fullName, configRevision: "revision-1" } as Workflow;
}

function event(sequence: number, ref: ObjectRef, extra: Partial<SequencedEvent> = {}): SequencedEvent {
  return { ...ref, sequence, deliveryId: `delivery-${sequence}`, receivedAt: time, updatedAt: time,
    event: ref.object.kind === "issue" ? "issues" : "pull_request", action: "opened", ...extra };
}

function fixture(context: TestContext, ports: Partial<EventBusPorts> = {}, workflows = new Map([[repo.fullName, workflow()]])) {
  const directory = mkdtempSync(join(tmpdir(), "native-event-bus-"));
  const database = join(directory, "inbox.sqlite3");
  const events: SequencedEvent[] = [];
  const acks: number[] = [];
  const pulls: number[] = [];
  const pending: string[] = [];
  let state = { issue: structuredClone(issueState), pull_request: structuredClone(prState) };
  let now = Date.parse(time);
  let fault: "pull" | "ack" | "expired" | "ahead" | undefined;
  let beforeAck: (() => void) | undefined;
  let remoteAcknowledged = 0;
  let bus: EventBus;
  const transport = createRelayTransport("https://relay.example.test/", "test-consumer", "fake-token", async (input, options) => {
    const url = new URL(String(input));
    const headers = new Headers(options?.headers);
    assert.equal(headers.get("authorization"), "Bearer fake-token");
    assert.equal(headers.get("x-relay-consumer"), "test-consumer");
    assert.equal(options?.redirect, "error");
    if (url.pathname === "/v1/ack") {
      assert.equal(options?.method, "POST");
      const { sequence } = JSON.parse(String(options?.body));
      acks.push(sequence);
      beforeAck?.();
      if (fault === "ack") throw new Error("lost ack");
      return Response.json({ acknowledged: Math.max(sequence, remoteAcknowledged) });
    }
    assert.equal(url.pathname, "/v1/events");
    assert.equal(url.searchParams.get("limit"), "100");
    const after = Number(url.searchParams.get("after"));
    pulls.push(after);
    if (fault === "pull") throw new Error("lost pull");
    if (fault === "expired") return Response.json({ minAfter: 10 }, { status: 410 });
    if (fault === "ahead") return Response.json({ maxAfter: 0 }, { status: 409 });
    const page = events.filter((item) => item.sequence > after);
    return Response.json({ events: page, nextAfter: page.at(-1)?.sequence ?? after });
  });
  function reopen() {
    bus?.close();
    bus = new EventBus(database, transport, workflows, {
      readObject: async (ref) => structuredClone(state[ref.object.kind]),
      onPending: (operation) => { pending.push(operation); }, ...ports,
    }, () => now);
    return bus;
  }
  reopen();
  context.after(() => { bus.close(); rmSync(directory, { recursive: true, force: true }); });
  return { get bus() { return bus; }, database, directory, events, acks, pulls, pending, workflows, reopen,
    set fault(value: typeof fault) { fault = value; }, set beforeAck(value: typeof beforeAck) { beforeAck = value; },
    set remoteAcknowledged(value: number) { remoteAcknowledged = value; },
    set state(value: IssueState | PullRequestState) { if (value.kind === "issue") state.issue = value; else state.pull_request = value; },
    advance() { now += 300_000; },
    async consume() { await bus.pullOnce(0); await bus.processOnce(); },
  };
}

function readRows(database: string, sql: string) {
  const reader = new DatabaseSync(database);
  try { return reader.prepare(sql).all().map((row) => ({ ...row })); } finally { reader.close(); }
}

test("an expired relay cursor resumes at the retained boundary and ignores pushes while forwarding releases", async (context) => {
  const controller = new AbortController();
  const received: GitHubEventInput[] = [];
  const push = normalizePointer(Buffer.from(JSON.stringify({ repository: { id: repo.id, full_name: repo.fullName },
    ref: "refs/heads/main", after: head, sender: { login: "contributor" } })), "push-delivery", "push", time)!;
  const f = fixture(context, {
    enqueueAnnouncement(_workflow, item) {
      received.push(item);
      controller.abort();
    },
    onPending(operation, reason) {
      assert.equal(operation, "relay");
      assert.equal(reason, "cursor_expired (10)");
      f.fault = undefined;
    },
  });
  f.fault = "expired";
  f.remoteAcknowledged = 20;
  f.events.push({ ...push, sequence: 11 }, { sequence: 12, repository: repo, object: { kind: "repository" },
    event: "release", action: "published", releaseTag: "v1.2.3", deliveryId: "release-delivery", receivedAt: time });
  await f.bus.run(AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]));
  assert.deepEqual(f.pulls.slice(0, 2), [0, 10]);
  assert.deepEqual(f.acks, [12]);
  assert.deepEqual({ ...f.bus.store.cursor() }, { consumerId: "test-consumer", persisted: 12, acknowledged: 12 });
  assert.deepEqual(received.map(({ type, tag, url }) => ({ type, tag, url })),
    [{ type: "ReleaseEvent", tag: "v1.2.3", url: `https://github.com/${repo.fullName}/releases/tag/v1.2.3` }]);
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_inbox WHERE sequence = 11"), [{ status: "ignored" }]);
});

const outside = { id: 23, login: "contributor" };
const local = { id: 24, login: "local-actor" };
const apiPR = `https://api.github.com/repos/${repo.fullName}/pulls/${pr.object.number}`;
const apiIssue = `https://api.github.com/repos/${repo.fullName}/issues/${pr.object.number}`;
const publicPR = `https://github.com/${repo.fullName}/pull/${pr.object.number}`;

function activityReaders(fetcher: typeof fetch = async () => { throw new Error("unexpected activity read"); }) {
  return { ...createGitHubPullRequestActivityReaders(fetcher), isSelfAuthor: ({ id }: { id: number }) => id === local.id };
}

test("PR activity readers reject mismatched object IDs and cross-repository or cross-PR resources", async () => {
  const wrongRepo = "https://api.github.com/repos/sandbox/another";
  for (const [read, response] of [
    ["readPullRequestReview", { id: 1, pull_request_url: `${apiPR}0`, user: outside, state: "APPROVED" }],
    ["readPullRequestReview", { id: 2, pull_request_url: apiPR, user: outside, state: "APPROVED" }],
    ["readPullRequestReviewComment", { id: 1, pull_request_url: `${wrongRepo}/pulls/${pr.object.number}`, user: outside }],
    ["readIssueComment", { id: 1, issue_url: `${apiIssue}/../${pr.object.number}`, user: outside }],
  ] as const) {
    const readers = createGitHubPullRequestActivityReaders(async () => Response.json(response));
    await assert.rejects(readers[read](pr, workflow(), 1), InvalidGitHubActivity);
  }
});

const issueApiUrl = `https://api.github.com/repos/${repo.fullName}/issues/${issue.object.number}`;
const issueUrl = `https://github.com/${repo.fullName}/issues/${issue.object.number}`;

function issueComment(sequence: number, ref = issue, action = "created") {
  return event(sequence, ref, { event: "issue_comment", action, commentId: sequence, actor: "webhook-sender" });
}

function issueCommentFixture(context: TestContext, readers?: EventBusPorts["pullRequestActivity"], stage: string | null = null) {
  const announcements: GitHubEventInput[] = [];
  const routes: Parameters<NonNullable<EventBusPorts["routeV2"]>>[0][] = [];
  const workflow: WorkflowV2 & { configRevision: string } = {
    version: 2, repository: repo.fullName, repoRoot: "/fake/repo", discordChannel: "test-channel", configRevision: "revision-1",
    approval: { approverGroup: "maintainers", discord: true, github: true },
    serviceIdentity: { actorId: "discord-bot", githubApp: "local-agent" },
    routing: { issue: { ready: "agent" }, defaultRoute: "notice", ...(stage === "ready" ? { pullRequest: { issue_comment: "agent" } } : {}) },
  };
  const fakeSecret = "fake-comment-fixture-value";
  const f = fixture(context, {
    v2Workflows: new Map([[repo.fullName, workflow]]),
    readObjectV2: async (ref) => ref.object.kind === "issue" ? { ...issueState, stage, title: `Title ${fakeSecret}` } : prState,
    pullRequestActivity: readers,
    secrets: () => [fakeSecret],
    routeV2: async (intent) => { routes.push(intent); },
    enqueueAnnouncement: (_workflow, item) => { announcements.push(item); },
  }, new Map());
  return { ...f, announcements, routes, fakeSecret, statuses: () => readRows(f.database, "SELECT status FROM event_inbox ORDER BY position") };
}

test("conversation readers bind issue comments to the issue and PR review readers reject issues", async () => {
  const comment = { id: 1, issue_url: issueApiUrl, user: outside, body: "Useful comment" };
  let item = comment;
  const requests: string[] = [];
  const readers = createGitHubPullRequestActivityReaders(async (input) => {
    requests.push(String(input));
    return Response.json(item);
  });
  assert.deepEqual(await readers.readIssueComment(issue, workflow(), 1), {
    commentId: 1, author: outside, body: comment.body, url: `${issueUrl}#issuecomment-1`,
  });
  for (item of [{ ...comment, issue_url: `${issueApiUrl}0` },
    { ...comment, issue_url: issueApiUrl.replace(repo.fullName, otherRepo.fullName) },
    { ...comment, id: 2 }, { ...comment, user: { ...outside, id: 0 } }]) {
    await assert.rejects(readers.readIssueComment(issue, workflow(), 1), InvalidGitHubActivity);
  }
  assert.deepEqual(requests, Array(5).fill(`https://api.github.com/repos/${repo.fullName}/issues/comments/1`));
  await assert.rejects(readers.readIssueComment(issue, { repository: otherRepo.fullName }, 1), InvalidGitHubActivity);
  await assert.rejects(readers.readPullRequestReview(issue, workflow(), 1), InvalidGitHubActivity);
  await assert.rejects(readers.readPullRequestReviewComment(issue, workflow(), 1), InvalidGitHubActivity);
  assert.equal(requests.length, 5);
});

const selfCommentAuthors = [
  { login: "Human-Login", id: 101 }, { login: "local-app[bot]", id: 102 },
  { login: "grok-app[bot]", id: 103 }, { login: "extra-login", id: 104 },
  { login: "renamed-local-app[bot]", id: 105 }, { login: "renamed-grok-app[bot]", id: 106 },
  { login: "verified-app[bot]", id: 107 }, { login: "renamed-verified-app[bot]", id: 108 }, { login: "extra-account", id: 109 },
];
const isSelfCommentAuthor = createSelfAuthorMatcher({
  human: { login: "human-login" }, "local-agent": { botUserId: 105 }, "grok-bot": { botUserId: 106 }, verified: { botUserId: 108 },
}, new Map([["local-agent", { slug: "local-app" }], ["grok-bot", { slug: "grok-app" }], ["verified", { slug: "verified-app" }]]),
["extra-login", "109"]);

for (const stage of [null, "ready"] as const) {
  test(`v2 issue comment ${stage === "ready" ? "agent" : "notice"} route filters every configured self author`, async (context) => {
    const requests: number[] = [];
    const authors = [...selfCommentAuthors.slice(0, 4), outside, ...selfCommentAuthors.slice(4)];
    const f = issueCommentFixture(context, {
      ...createGitHubPullRequestActivityReaders(async (input) => {
        const id = Number(new URL(String(input)).pathname.split("/").at(-1));
        requests.push(id);
        return Response.json({ id, issue_url: issueApiUrl, user: authors[id - 1], body: `Comment ${f.fakeSecret}` });
      }), isSelfAuthor: isSelfCommentAuthor,
    }, stage);
    // The first relay page contains four self-authored comments and one external comment on the same issue.
    const firstPage = [1, 2, 3, 4, 5];
    f.events.push(...firstPage.map((id) => issueComment(id)));
    await f.consume();
    assert.deepEqual(requests, firstPage);
    assert.deepEqual(f.statuses(), firstPage.map(() => ({ status: "processed" })));
    const remaining = authors.slice(5).map((_, index) => index + 6);
    f.events.push(...remaining.map((id) => issueComment(id)));
    await f.consume();
    assert.deepEqual(requests, [...firstPage, ...remaining]);
    assert.deepEqual(f.statuses(), authors.map(() => ({ status: "processed" })));
    if (stage === "ready") {
      assert.deepEqual(f.announcements, []);
      assert.equal(f.routes.length, 1);
      assert.equal(f.routes[0].route, "agent");
      const { sequence: _sequence, ...pointer } = issueComment(5);
      assert.deepEqual(f.routes[0].pointer, { ...pointer, actor: outside.login });
    } else {
      assert.deepEqual(f.routes, []);
      assert.deepEqual(f.announcements, [{ id: stableKey("issue-comment-feed", repo.id, issue.object.number, 5), at: time,
        type: "IssueCommentEvent", action: "created", commentId: 5, commentTarget: "issue", actor: outside.login, number: issue.object.number,
        title: "Title [REDACTED]", commentBody: "Comment [REDACTED]", url: `${issueUrl}#issuecomment-5` }]);
    }
  });
}

test("notice verifies issue and PR edits, skips deletions, self edits and comments without IDs or readers", async (context) => {
  const readActivity = context.mock.fn(async (input: RequestInfo | URL) => {
    const id = Number(new URL(String(input)).pathname.split("/").at(-1));
    return Response.json({ id, issue_url: id === 3 ? apiIssue : issueApiUrl, user: id === 6 ? selfCommentAuthors[0] : outside, body: "edited" });
  });
  const f = issueCommentFixture(context, { ...activityReaders(readActivity), isSelfAuthor: isSelfCommentAuthor });
  f.events.push(issueComment(1, issue, "edited"), issueComment(2, issue, "deleted"),
    issueComment(3, pr, "edited"), issueComment(4, pr, "deleted"), { ...issueComment(5), commentId: undefined }, issueComment(6, issue, "edited"));
  await f.consume();
  assert.equal(readActivity.mock.callCount(), 3);
  assert.deepEqual(f.announcements.map(a => [a.commentTarget, a.commentId, a.action, a.commentBody]),
    [["issue", 1, "edited", "edited"], ["pull_request", 3, "edited", "edited"]]);
  assert.deepEqual(f.routes, []);
  assert.deepEqual(f.statuses(), f.events.map(() => ({ status: "processed" })));

  const withoutReaders = issueCommentFixture(context);
  withoutReaders.events.push(issueComment(1), issueComment(2, pr));
  await withoutReaders.consume();
  assert.deepEqual(withoutReaders.announcements, []);
  assert.deepEqual(withoutReaders.routes, []);
  assert.deepEqual(withoutReaders.statuses(), [{ status: "processed" }, { status: "processed" }]);
});

test("v2 issue comment agent route verifies edited comments and skips self-authored edits and every deletion", async (context) => {
  const requests: number[] = [];
  const f = issueCommentFixture(context, {
    ...createGitHubPullRequestActivityReaders(async (input) => {
      const id = Number(new URL(String(input)).pathname.split("/").at(-1));
      requests.push(id);
      const prComment = id === 4 || id === 5;
      return Response.json({ id, issue_url: prComment ? apiIssue : issueApiUrl, user: id === 1 ? selfCommentAuthors[0] : outside, body: "Edited" });
    }), isSelfAuthor: isSelfCommentAuthor,
  }, "ready");
  // Self-authored and external edits on the issue, a deleted issue comment, then an external edit and a deletion on the PR.
  f.events.push(issueComment(1, issue, "edited"), issueComment(2, issue, "edited"), issueComment(3, issue, "deleted"),
    issueComment(4, pr, "edited"), issueComment(5, pr, "deleted"));
  await f.consume();
  assert.deepEqual(requests, [1, 2, 4]);
  assert.deepEqual(f.statuses(), f.events.map(() => ({ status: "processed" })));
  assert.deepEqual(f.announcements, []);
  assert.deepEqual(f.routes.map((route) => [route.route, route.pointer.action, route.pointer.actor]),
    [["agent", "edited", outside.login], ["agent", "edited", outside.login]]);
  const { sequence: _issueSequence, ...issuePointer } = issueComment(2, issue, "edited");
  assert.deepEqual(f.routes[0].pointer, { ...issuePointer, actor: outside.login });
  assert.equal(f.routes[0]?.state?.kind, "issue");
  const { sequence: _prSequence, ...prPointer } = issueComment(4, pr, "edited");
  assert.deepEqual(f.routes[1].pointer, { ...prPointer, actor: outside.login });
  assert.equal(f.routes[1]?.state?.kind, "pull_request");
});

test("an external issue comment read that finishes after abort is neither announced nor routed and stays pending", async (context) => {
  let abort!: () => void;
  let release!: () => void;
  const readers = { ...activityReaders(), readIssueComment: async () => {
    abort();
    await new Promise<void>((resolve) => { release = resolve; });
    return { commentId: 1, author: outside, body: "Late comment", url: `${issueUrl}#issuecomment-1` };
  } };
  for (const stage of [null, "ready"] as const) {
    const controller = new AbortController();
    abort = () => controller.abort();
    const f = issueCommentFixture(context, readers, stage);
    f.events.push(issueComment(1));
    await f.bus.pullOnce(0);
    const processing = f.bus.processOnce(controller.signal);
    while (!release) await new Promise((resolve) => setTimeout(resolve, 1));
    release();
    await processing;
    assert.deepEqual(f.announcements, []);
    assert.deepEqual(f.routes, []);
    assert.deepEqual(f.statuses(), [{ status: "pending" }]);
    release = undefined!;
  }
});

test("v2 issue comments skip missing or invalid activity and retry transient GitHub errors after backoff", async (context) => {
  let transient = true;
  const requests: number[] = [];
  const f = issueCommentFixture(context, activityReaders(async (input) => {
    const id = Number(new URL(String(input)).pathname.split("/").at(-1));
    requests.push(id);
    if (id === 1) return new Response(null, { status: 404 });
    if (id === 3 && transient) return new Response(null, { status: 503 });
    return Response.json({ id, issue_url: id === 2 ? `${issueApiUrl}0` : issueApiUrl, user: outside });
  }));
  f.events.push(...[1, 2, 3].map((id) => issueComment(id)));
  await f.consume();
  assert.deepEqual(requests, [1, 2, 3]);
  assert.deepEqual(f.statuses(), [{ status: "processed" }, { status: "processed" }, { status: "pending" }]);
  assert.equal(f.announcements.length, 0);
  assert.deepEqual(f.pending, ["event"]);
  transient = false;
  await f.bus.processOnce();
  assert.deepEqual(requests, [1, 2, 3]);
  f.advance();
  await f.bus.processOnce();
  assert.deepEqual(requests, [1, 2, 3, 3]);
  assert.deepEqual(f.statuses(), f.events.map(() => ({ status: "processed" })));
  assert.deepEqual(f.routes, []);
  assert.equal(f.announcements.length, 1);
  assert.equal(f.announcements[0].url, `${issueUrl}#issuecomment-3`);
});

test("GitHub reader binds numeric repository identity and handles organization field values and failed reads", async () => {
  let stage: string | null = "acceptance";
  let status = 200;
  let repositoryId = repo.id;
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("issue-field-values")) {
      return Response.json(stage ? [{ issue_field_name: "stage", data_type: "single_select", value: 81, single_select_option: { name: stage } }] : [], { status });
    }
    if (url.pathname.endsWith(`/issues/${issue.object.number}`)) {
      return Response.json({ number: issue.object.number, title: "测试标题", state: "open", labels: [{ name: "type:requirement" }], type: { name: "Task" }, updated_at: time });
    }
    return Response.json({ id: repositoryId });
  };
  const read = createGitHubObjectReader(fetcher);
  assert.deepEqual(await read(issue, workflow()), { kind: "issue", title: "测试标题", state: "open", labels: ["type:requirement"], closedAt: null, issueType: "Task", stage: "acceptance", updatedAt: time });
  stage = null;
  assert.equal((await read(issue, workflow()) as IssueState).stage, null);
  status = 403;
  await assert.rejects(read(issue, workflow()), /github_event_read_403/);
  status = 404; // The field endpoint can be inaccessible while the Issue still exists.
  await assert.rejects(read(issue, workflow()), { name: "Error", message: "github_event_read_404" });
  repositoryId = 666;
  await assert.rejects(read(issue, workflow()), /github_object_repository_mismatch/);
});

test("object discovery restores new Release, Issue and PR after restart, announces releases and ignores subsequent real openings", async (context) => {
  const base = `https://api.github.com/repos/${repo.fullName}`;
  const announcements: GitHubEventInput[] = [];
  const requests: URL[] = [];
  const release = { id: 50, tag_name: "release/v2", published_at: time, draft: false, prerelease: false,
    url: `${base}/releases/50`, author: { login: "release-author" } };
  const issueEntry = { number: issue.object.number, created_at: time, updated_at: time,
    state: "open", repository_url: base, user: { login: "issue-author" } };
  const historical = { ...issueEntry, number: 42, created_at: "2020-01-01T00:00:00Z" };
  const f = fixture(context, {
    readRecentObjects: createRecentGitHubObjectsReader(async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.href === base) return Response.json({ id: repo.id, full_name: repo.fullName.toUpperCase() });
      if (url.pathname.endsWith("/releases")) {
        assert.equal(url.search, "?per_page=10");
        return Response.json([release, { ...release, id: 51, url: `${base}/releases/51`, draft: true },
          { ...release, id: 52, url: `${base}/releases/52`, published_at: "2025-11-01T00:00:00Z" }]);
      }
      assert.equal(url.pathname, `/repos/${repo.fullName}/issues`);
      assert.equal(url.searchParams.get("state"), "open");
      assert.equal(url.searchParams.get("sort"), "updated");
      if (url.searchParams.get("page") === "2") return Response.json([
        { ...issueEntry, number: pr.object.number, pull_request: {} }, { ...historical, number: 43, pull_request: {} },
      ]);
      return Response.json([historical, issueEntry], { headers: { Link: `<${url}&page=2>; rel="next"` } });
    }),
    enqueueAnnouncement: (_workflow, item) => { announcements.push(item); },
  });
  await Promise.all([f.bus.reconcileObjectsOnce(), f.bus.reconcileObjectsOnce()]);
  assert.equal(requests.length, 5);
  f.reopen();
  await f.bus.processOnce();
  // A legacy workflow config no longer routes Issues to notifications; only Release feed items are announced.
  assert.deepEqual(announcements.map(({ type, actor, url }) => ({ type, actor, url })), [
    { type: "ReleaseEvent", actor: "release-author", url: `https://github.com/${repo.fullName}/releases/tag/release%2Fv2` },
  ]);
    assert.deepEqual({ ...f.bus.store.cursor() }, { consumerId: "test-consumer", persisted: 0, acknowledged: 0 });

  const published = normalizePointer(Buffer.from(JSON.stringify({ repository: { id: repo.id, full_name: repo.fullName },
    action: "released", release, sender: { login: "release-author" } })), "real-release", "release", time)!;
  assert.equal(published.releaseId, 50);
  assert.equal(published.releaseTag, "release/v2");
  assert.equal(published.publishedAt, time);
  f.state = { ...issueState, stage: "acceptance", updatedAt: later };
  f.events.push({ ...published, sequence: 1 }, event(2, issue), event(3, pr));
  await f.consume();
  await f.bus.reconcileObjectsOnce();
  await f.bus.processOnce();
  assert.equal(announcements.length, 1);
  assert.deepEqual(readRows(f.database, "SELECT status, count(*) AS count FROM event_inbox GROUP BY status ORDER BY status"),
    [{ status: "duplicate", count: 3 }, { status: "processed", count: 3 }]);
});

test("native event bus signs relay pulls with the supplied consumer credential and never re-resolves it", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "native-event-bus-relay-"));
  const state = openNativeState(directory);
  context.after(() => { state.close(); rmSync(directory, { recursive: true, force: true }); });
  const relaySecret = "registered-relay-fixture";
  const config = {
    instance: { relay: { baseUrl: "https://relay.example.test/", consumerId: "test-consumer", secretRef: "env:invalid-ref-name" } },
    workflows: new Map(),
  } as NativeConfig;
  const relayFetch = context.mock.method(globalThis, "fetch", async (_input: Parameters<typeof fetch>[0], options?: RequestInit) => {
    assert.equal(new Headers(options?.headers).get("authorization"), `Bearer ${relaySecret}`);
    assert.equal(new Headers(options?.headers).get("x-relay-consumer"), "test-consumer");
    return Response.json({ events: [], nextAfter: 0 });
  });
  const bus = openNativeEventBus(join(state.directory, "events.sqlite3"), { baseUrl: config.instance.relay.baseUrl, consumerId: config.instance.relay.consumerId, token: relaySecret },
    () => config.workflows, { readObject: async () => assert.fail("unexpected object lookup") });
  try {
    await bus.pullOnce(0);
    assert.equal(relayFetch.mock.callCount(), 1);
    assert.deepEqual({ ...bus.store.cursor() }, { consumerId: "test-consumer", persisted: 0, acknowledged: 0 });
    assert.equal(bus.store.store.getEventCursor("test-consumer", "relay:cursor"), undefined);
  } finally {
    bus.close();
  }
});

test("pull and commit failures leave ACK untouched; lost ACK, restarts, duplicate deliveries and cursor errors retain progress", async (context) => {
  const f = fixture(context);
  f.events.push(event(1, issue), event(2, issue, { deliveryId: "delivery-1" }), event(3, issue, { action: "labeled" }));
  f.fault = "pull";
  await assert.rejects(f.bus.pullOnce(0), /lost pull/);
  assert.equal(f.bus.store.cursor().persisted, 0);
  assert.deepEqual(f.acks, []);
  f.fault = undefined;
  const db = new DatabaseSync(f.database);
  db.exec("CREATE TRIGGER fail_commit BEFORE INSERT ON event_cursors WHEN NEW.delivery_id = 'relay:cursor' BEGIN SELECT RAISE(ABORT, 'write interrupted'); END");
  await assert.rejects(f.bus.pullOnce(0), /write interrupted/);
  assert.deepEqual(readRows(f.database, "SELECT sequence FROM event_inbox"), []);
  assert.deepEqual(f.acks, []);
  db.exec("DROP TRIGGER fail_commit");
  db.close();
  f.fault = "ack";
  f.beforeAck = () => assert.deepEqual(readRows(f.database, "SELECT sequence FROM event_inbox ORDER BY sequence"), [{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }]);
  await assert.rejects(f.bus.pullOnce(0), /lost ack/);
  assert.deepEqual({ ...f.bus.store.cursor() }, { consumerId: "test-consumer", persisted: 3, acknowledged: 0 });
  f.reopen();
  f.fault = undefined;
  await f.consume();
  assert.deepEqual(f.acks, [3, 3]);
  assert.deepEqual(f.pulls, [0, 0, 0, 3]);
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_inbox ORDER BY position"), [{ status: "processed" }, { status: "duplicate" }, { status: "processed" }]);
  f.events.push(event(5, issue), event(4, issue));
  await assert.rejects(f.bus.pullOnce(0), { code: "sequence_gap", boundary: 4 });
  f.fault = "expired";
  await assert.rejects(f.bus.pullOnce(0), { code: "cursor_expired", boundary: 10 });
  f.fault = "ahead";
  await assert.rejects(f.bus.pullOnce(0), { code: "cursor_ahead", boundary: 0 });
  assert.deepEqual({ ...f.bus.store.cursor() }, { consumerId: "test-consumer", persisted: 3, acknowledged: 3 });
  assert.deepEqual(f.acks, [3, 3]);
});


test("verified 404 and 410 are terminal and a retryable object cannot block another repository across pages", async (context) => {
  const second = { ...workflow(), repository: otherRepo.fullName };
  const prInOtherRepo = { ...pr, repository: otherRepo };
  let transient = true;
  let retryableReads = 0;
  const reader = createGitHubObjectReader(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === `/repos/${repo.fullName}`) return Response.json({ id: repo.id });
    if (path.endsWith("/issues/12")) return new Response(null, { status: 410 });
    if (path.endsWith("/issues/13")) return new Response(null, { status: 404 });
    if (path === `/repos/${repo.fullName}/pulls/${pr.object.number}`) {
      retryableReads++;
      if (transient) return new Response(null, { status: 503 });
    }
    const id = path.startsWith(`/repos/${otherRepo.fullName}/`) ? otherRepo.id : repo.id;
    return Response.json({ number: pr.object.number, base: { repo: { id } }, head: { sha: head },
      state: "open", draft: false, merged: false, closed_at: null, updated_at: time });
  });
  const f = fixture(context, { readObject: reader }, new Map([[repo.fullName, workflow()], [otherRepo.fullName, second]]));
  f.events.push(event(1, issue, { action: "deleted" }), event(2, { ...issue, object: { kind: "issue", number: 13 } }));
  for (let sequence = 3; sequence <= 100; sequence++) {
    f.events.push(event(sequence, pr, { event: "issue_comment", action: "created", commentId: sequence }));
  }
  await f.bus.pullOnce(0);
  f.events.push(event(101, prInOtherRepo, { event: "issue_comment", action: "created", commentId: 101 }));
  await f.consume();
  assert.equal(retryableReads, 1);
  assert.deepEqual(readRows(f.database, "SELECT status, count(*) AS count FROM event_inbox GROUP BY status ORDER BY status"), [
    { status: "object_gone", count: 1 }, { status: "object_not_found", count: 1 }, { status: "pending", count: 98 },
    { status: "processed", count: 1 },
  ]);
  assert.deepEqual(readRows(f.database, "SELECT dueAt FROM event_issue_snapshots ORDER BY number"), [{ dueAt: null }, { dueAt: null }]);
  assert.deepEqual(f.acks, [100, 101]);
  transient = false;
  f.advance();
  await f.bus.processOnce();
  assert.deepEqual(readRows(f.database, "SELECT count(*) AS count FROM event_inbox WHERE status = 'pending'"), [{ count: 0 }]);
});


test("consumes a real signed relay delivery and normalizes PR issue comments", async (context) => {
  const f = fixture(context);
  const server = createRelay({ databasePath: join(f.directory, "relay.sqlite3"), webhookSecret: "hmac-token", consumerId: "unit", consumerToken: "pull-token" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const payload = JSON.stringify({ repository: { id: repo.id, full_name: repo.fullName }, action: "created",
    issue: { number: pr.object.number, pull_request: {} }, comment: { id: 91, updated_at: time } });
  assert.equal((await fetch(`${baseUrl}/v1/github/webhook`, { method: "POST", body: payload, headers: {
    "x-hub-signature-256": `sha256=${createHmac("sha256", "hmac-token").update(payload).digest("hex")}`,
    "x-github-delivery": "comment-webhook", "x-github-event": "issue_comment",
  } })).status, 202);
  const database = join(f.directory, "live.sqlite3");
  const bus = new EventBus(database, createRelayTransport(baseUrl, "unit", "pull-token"), f.workflows, {
    readObject: async () => prState,
  });
  try {
    assert.equal(await bus.pullOnce(0), 1);
    await bus.processOnce();
    assert.equal(bus.store.cursor().acknowledged, 1);
    // The legacy matrix no longer dispatches: the verified comment is recorded and finished without a route.
    assert.deepEqual(readRows(database, "SELECT status, match_outcome FROM event_inbox"), [{ status: "processed", match_outcome: "unsubscribed" }]);
  } finally { bus.close(); }
});


function fieldWorkflows(): EventBusPorts["v2Workflows"] {
  return new Map([[repo.fullName, { version: 2, repository: repo.fullName, repoRoot: "/fake/repo", configRevision: "revision-1",
    approval: { approverGroup: "maintainers", discord: true, github: true },
    serviceIdentity: { actorId: "discord-bot", githubApp: "local-agent" }, routing: { defaultRoute: "notice" },
    stageSource: { kind: "github-organization-issue-field", field: "stage", reconcileSeconds: 60 } }]]);
}

test("a failed field webhook cannot also escape as an offline snapshot while awaiting retry", async context => {
  let state = issueState;
  let fail = true;
  const routes: string[] = [];
  const f = fixture(context, {
    v2Workflows: fieldWorkflows(), readObjectV2: async () => state,
    routeV2: async intent => {
      if (fail && intent.pointer.action === "field_added") throw new Error("temporary Discord error");
      routes.push(intent.pointer.event);
    },
  }, new Map());
  f.events.push(event(1, issue));
  await f.consume();
  f.advance();
  state = { ...issueState, stage: "ready", updatedAt: later };
  f.events.push(event(2, issue, { action: "field_added", updatedAt: later }));
  await f.consume();
  fail = false;
  f.advance();
  await f.bus.processOnce();
  await f.bus.processOnce();
  assert.deepEqual(routes, ["issues", "issues"]);
});

test("only offline substantive changes emit one nonempty v2 snapshot, including after a restart", async context => {
  const routes: { event: string; summary?: string }[] = [];
  let state: IssueState = { ...issueState, labels: ["a", "b"] };
  const f = fixture(context, {
    v2Workflows: fieldWorkflows(), readObjectV2: async () => state,
    routeV2: async intent => { routes.push({ event: intent.pointer.event, summary: intent.changeSummary }); },
  }, new Map());
  f.events.push(event(1, issue));
  await f.consume();
  state = { ...state, stage: "ready", updatedAt: later };
  f.events.push(event(2, issue, { action: "field_added", updatedAt: later }));
  await f.consume();
  f.advance();
  state = { ...state, updatedAt: "2026-01-03T00:00:00Z", labels: ["b", "a", "a"] };
  await f.bus.processOnce();
  assert.equal(readRows(f.database, "SELECT status FROM event_inbox").length, 2);
  state = { ...state, stage: "done", labels: ["b"] };
  f.advance();
  await f.bus.processOnce();
  f.reopen();
  await f.bus.processOnce();
  assert.deepEqual(routes.map(route => route.event), ["issues", "issues", "issue_snapshot"]);
  assert.match(routes.at(-1)!.summary!, /ready.*done.*标签变为 b/);
  state = { ...state, stage: "review" };
  f.advance();
  await f.bus.processOnce();
  f.events.push(event(3, issue, { action: "field_updated" }));
  await f.consume();
  assert.deepEqual(routes.map(route => route.event), ["issues", "issues", "issue_snapshot", "issues"]);
});

test("field_added advances the baseline without queuing an empty snapshot", async context => {
  const f = fixture(context);
  f.events.push(event(1, issue));
  await f.consume();
  f.state = { ...issueState, stage: "ready", updatedAt: later };
  f.events.push(event(2, issue, { action: "field_added", updatedAt: later }));
  await f.consume();
  f.advance();
  await f.bus.processOnce();
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_inbox"), [{ status: "processed" }, { status: "processed" }]);
});

test("snapshot polling persists a baseline, retries stage failure and sends verified transitions via the inbox across restarts", async (context) => {
  let failed = false;
  let stage: string | null = null;
  let type: string | null = null;
  let reads = 0;
  const f = fixture(context, { readObject: async () => {
    reads++;
    if (failed) throw new Error("field service unavailable");
    return { ...issueState, stage, issueType: type, labels: ["type:tooling"] };
  } });
  f.bus.watchIssue(issue);
  await f.bus.processOnce();
  assert.equal(reads, 1);
  f.reopen();
  await f.bus.processOnce();
  assert.equal(reads, 1);
  f.advance();
  failed = true;
  stage = "ready";
  await f.bus.processOnce();
  assert.deepEqual(f.pending, ["snapshot"]);
  assert.deepEqual(readRows(f.database, "SELECT revision FROM event_issue_snapshots"), [{ revision: 1 }]);
  failed = false;
  f.advance();
  await f.bus.processOnce();
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_inbox"), [{ status: "pending" }]);
  f.reopen();
  await f.bus.processOnce();
  f.advance();
  type = "Task"; // Organization Issue type changed independently of the stage and webhook delivery.
  await f.bus.processOnce();
  await f.bus.processOnce();
  f.reopen();
  f.advance();
  await f.bus.processOnce();
  await f.bus.processOnce();
});


test("deferred inbox head blocks newer events for the same object while allowing other objects to proceed", async (context) => {
  let failPr = true;
  const f = fixture(context, {
    readObject: async (ref) => {
      if (ref.object.kind === "pull_request" && failPr) throw new Error("503");
      return ref.object.kind === "issue" ? { ...issueState, labels: ["type:tooling"], stage: "ready" } : prState;
    },
  });
  await f.bus.processOnce();

  const comment = (n: number) => event(n, pr, { event: "issue_comment", action: "created", commentId: n });
  f.events.push(comment(1));
  await f.consume();

  // While event 1 (PR) is deferred, event 2 (same PR) must stay pending; event 3 (different issue) still proceeds.
  failPr = false;
  f.events.push(comment(2), event(3, issue));
  await f.consume();
  assert.deepEqual(readRows(f.database, "SELECT position, status FROM event_inbox ORDER BY position"), [
    { position: 1, status: "pending" },
    { position: 2, status: "pending" },
    { position: 3, status: "processed" },
  ]);

  f.advance();
  await f.bus.processOnce();
  assert.deepEqual(readRows(f.database, "SELECT position, status FROM event_inbox ORDER BY position"), [
    { position: 1, status: "processed" },
    { position: 2, status: "processed" },
    { position: 3, status: "processed" },
  ]);
  await f.bus.processOnce();
});


test("PR and PR comment events retain the head branch", async context => {
  const received: GitHubEventInput[] = [];
  const f = fixture(context, { pullRequestActivity: activityReaders(), enqueueAnnouncement(_workflow, item) { received.push(item); } });
  const state = { ...prState, author: outside, headRef: "feature/example" };
  f.state = state;
  const pointer = normalizePointer(Buffer.from(JSON.stringify({ repository: { id: repo.id, full_name: repo.fullName },
    action: "opened", number: pr.object.number, pull_request: { number: pr.object.number } })), "head-ref", "pull_request", time)!;
  assert.equal(routedEvent(pointer, workflow(), state, "key", "notice").ref, "feature/example");
  f.events.push(event(1, pr, { action: "opened" }));
  await f.consume();
  assert.equal(received[0]?.ref, "feature/example");
  assert.equal(routedEvent({ ...pointer, event: "issue_comment", action: "created" }, workflow(), state, "comment", "notice").ref, "feature/example");
});

test("PR broadcast stays pending until Discord accepts it and retries after reopening the inbox", async context => {
  let available = false;
  const attempts: string[] = [];
  const f = fixture(context, {
    pullRequestActivity: activityReaders(),
    async enqueueAnnouncement(_workflow, item) {
      attempts.push(item.id);
      if (!available) throw new Error("Discord is temporarily unavailable");
    },
  });
  f.state = { ...prState, author: outside };
  f.events.push(event(1, pr, { action: "opened" }));
  await f.consume();
  assert.equal(attempts.length, 1);
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_pr_broadcasts"), [{ status: "pending" }]);
  available = true;
  f.reopen();
  await f.bus.processOnce();
  assert.equal(attempts.length, 1, "the persisted retry delay is respected after restart");
  f.advance();
  await f.bus.processOnce();
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_pr_broadcasts"), [{ status: "sent" }]);
});

test("notice-routed PR issue_comment retains headRef on the emitted announcement", async context => {
  const f = issueCommentFixture(context, activityReaders(async () => Response.json({
    id: 1, issue_url: apiIssue, user: outside, body: "PR comment",
  })));
  const state = { ...prState, author: outside, headRef: "durable/original-topic" };
  const busPorts = (f.bus as unknown as { ports: EventBusPorts }).ports;
  busPorts.readObjectV2 = async () => state;
  f.events.push(issueComment(1, pr));
  await f.consume();
  assert.equal(f.announcements.length, 1);
  assert.equal(f.announcements[0]?.type, "IssueCommentEvent");
  assert.equal(f.announcements[0]?.ref, "durable/original-topic");
});
