import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { EventBus, openNativeEventBus, type EventBusPorts, type ReviewPort } from "./event_bus.ts";
import { createGitHubObjectReader, createGitHubPullRequestActivityReaders, createRecentGitHubObjectsReader, InvalidGitHubActivity } from "./event_github.ts";
import { createRelayTransport, type SequencedEvent } from "./event_relay.ts";
import { routeIssue, stableKey, type IssueState, type ObjectRef, type PullRequestState, type Workflow } from "./event_router.ts";
import type { Delivery, DeliveryAck, GitHubDelivery, RouteIntent, Subscribe } from "./event_store.ts";
import { openNativeState, type NativeConfig } from "./native_config.ts";
import type { ProjectEvent } from "./project_agent.ts";
import { openProjectFeed } from "./project_feed.ts";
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
  const document = readFileSync(new URL("./docs/architecture/workflow-config-schema.md", import.meta.url), "utf8");
  const instance = [...document.matchAll(/```json\n([\s\S]+?)\n```/g)].at(-1)![1];
  return { ...JSON.parse(instance), configRevision: "revision-1" } as Workflow;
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
  const routes: RouteIntent[] = [];
  const deliveries: GitHubDelivery[] = [];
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
      dispatch: async (intent) => { routes.push(intent); },
      sendDelivery: async (delivery) => { assert.ok("pointer" in delivery); deliveries.push(delivery); },
      onPending: (operation) => { pending.push(operation); }, ...ports,
    }, () => now);
    return bus;
  }
  reopen();
  context.after(() => { bus.close(); rmSync(directory, { recursive: true, force: true }); });
  return { get bus() { return bus; }, database, directory, events, acks, pulls, routes, deliveries, pending, workflows, reopen,
    set fault(value: typeof fault) { fault = value; }, set beforeAck(value: typeof beforeAck) { beforeAck = value; },
    set remoteAcknowledged(value: number) { remoteAcknowledged = value; },
    set state(value: IssueState | PullRequestState) { if (value.kind === "issue") state.issue = value; else state.pull_request = value; },
    advance() { now += 300_000; },
    async consume() { await bus.pullOnce(0); await bus.processOnce(); },
  };
}

function sub(ref: ObjectRef, changes: Partial<Subscribe> = {}): Subscribe {
  return { ...ref, transactionId: "execution-transaction", requestId: "subscribe-request", role: "execution", sessionId: "execution-session",
    generation: 2, replayAfter: 0, eventActions: [{ event: "issue_comment", actions: ["created", "edited"] }], ...changes };
}

function readRows(database: string, sql: string) {
  const reader = new DatabaseSync(database);
  try { return reader.prepare(sql).all().map((row) => ({ ...row })); } finally { reader.close(); }
}

test("object discovery restores new Release, Issue and PR after restart and ignores subsequent real openings", async (context) => {
  const base = `https://api.github.com/repos/${repo.fullName}`;
  const announcements: ProjectEvent[] = [];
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
    enqueueAnnouncement: (_workflow, item) => announcements.push(item),
  });
  await Promise.all([f.bus.reconcileObjectsOnce(), f.bus.reconcileObjectsOnce()]);
  assert.equal(requests.length, 5);
  f.reopen();
  await f.bus.processOnce();
  assert.deepEqual(announcements.map(({ type, actor, url }) => ({ type, actor, url })), [
    { type: "ReleaseEvent", actor: "release-author", url: `https://github.com/${repo.fullName}/releases/tag/release%2Fv2` },
    { type: "IssuesEvent", actor: "issue-author", url: `https://github.com/${repo.fullName}/issues/12` },
  ]);
  assert.deepEqual(f.routes.map(({ decision, ref }) => ({ action: decision.action, number: ref.object.number })),
    [{ action: "REVIEW", number: pr.object.number }]);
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
  assert.equal(announcements.length, 2);
  assert.equal(f.routes.length, 1);
  assert.deepEqual(readRows(f.database, "SELECT status, count(*) AS count FROM event_inbox GROUP BY status ORDER BY status"),
    [{ status: "duplicate", count: 3 }, { status: "processed", count: 3 }]);
});

test("an expired relay cursor resumes at the retained boundary and ignores pushes while forwarding releases", async (context) => {
  const controller = new AbortController();
  const received: ProjectEvent[] = [];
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

test("native PR lifecycle announcements require external actors and respect recorded REVIEW coverage", async context => {
  const announcements: ProjectEvent[] = [];
  const f = fixture(context, { pullRequestActivity: activityReaders(), enqueueAnnouncement: (_workflow, item) => announcements.push(item) });
  const post = async (state: PullRequestState, action: string) => {
    f.state = state;
    f.events.push(event(f.events.length + 1, pr, { action, updatedAt: state.updatedAt,
      ...(action === "closed" && { closed_at: state.closedAt!, merged: state.merged }) }));
    await f.consume();
  };
  f.bus.subscribe(sub(pr, { eventActions: [{ event: "pull_request", actions: ["opened", "ready_for_review", "reopened", "closed", "synchronize", "edited", "labeled", "unlabeled", "converted_to_draft"] }] }));
  const external = { ...prState, author: outside };
  await post({ ...external, draft: true }, "opened");
  await post({ ...external, updatedAt: later }, "ready_for_review");
  await post({ ...external, updatedAt: later }, "reopened");
  for (const action of ["synchronize", "edited", "labeled", "unlabeled", "converted_to_draft"]) await post(external, action);
  const closed = { ...external, state: "closed", closedAt: later, updatedAt: later } as const;
  await post(closed, "closed");
  await post({ ...closed, merged: true, mergedBy: local }, "closed");
  await post({ ...closed, merged: true, mergedBy: outside, author: local, closedAt: time }, "closed");
  await post({ ...closed, merged: true, closedAt: "2026-01-03T00:00:00Z" }, "closed");
  await post({ ...external, author: local }, "reopened");
  await post(prState, "reopened");
  assert.deepEqual(announcements.map(({ action, actor, url }) => [action, actor, url]),
    ["ready_for_review", "reopened", "closed", "closed"].map(action => [action, outside.login, publicPR]));
  assert.equal(f.routes.length, 0);

  const routed = fixture(context, { pullRequestActivity: activityReaders(), enqueueAnnouncement: (_workflow, item) => announcements.push(item) });
  routed.state = external;
  routed.events.push(event(1, pr));
  await routed.consume();
  routed.bus.subscribe(sub(pr, { eventActions: [{ event: "pull_request", actions: ["ready_for_review", "reopened"] }] }));
  routed.events.push(event(2, pr, { action: "ready_for_review" }), event(3, pr, { action: "reopened" }));
  await routed.consume();
  assert.deepEqual(routed.routes.map(({ event, decision }) => [event.action, decision.action]), [["opened", "REVIEW"]]);
  assert.equal(announcements.length, 4);

  routed.state = { ...closed, merged: true };
  routed.events.push(event(4, pr, { action: "closed", closed_at: later, merged: true }));
  await routed.consume();
  assert.deepEqual(routed.routes.map(({ event }) => event.action), ["opened", "closed"]);
  assert.equal(announcements.length, 4);

  const withoutDispatch = fixture(context, { dispatch: undefined, pullRequestActivity: activityReaders(),
    enqueueAnnouncement: (_workflow, item) => announcements.push(item) });
  withoutDispatch.state = external;
  withoutDispatch.events.push(event(1, pr));
  await withoutDispatch.consume();
  assert.deepEqual(announcements.slice(4).map(({ action, url }) => [action, url]), [["opened", publicPR]]);
});

test("published REVIEW coverage suppresses open lifecycle text but permits external activity on that head", async context => {
  const announcements: ProjectEvent[] = [];
  const commentRead = async () => Response.json({ id: 50, user: outside, issue_url: apiIssue, body: "A comment" });
  const f = fixture(context, { pullRequestActivity: activityReaders(commentRead), enqueueAnnouncement: (_workflow, item) => announcements.push(item) });
  f.state = { ...prState, author: outside };
  await f.bus.publishReview(pr, head, "prior-review", { reconcile: async () => "absent", publish: async () => ({ reviewId: 99 }) });
  f.events.push(event(1, pr), event(2, pr, { event: "issue_comment", action: "created", commentId: 50 }));
  await f.consume();
  assert.deepEqual(f.routes, []);
  assert.deepEqual(announcements.map(({ type, url, commentTarget }) => [type, url, commentTarget]),
    [["IssueCommentEvent", `${publicPR}#issuecomment-50`, "pull_request"]]);
});

test("native feed merges external inline comments and submitted reviews in either order across restart", async context => {
  for (const inlineFirst of [false, true]) {
    const credential = "synthetic-queued-review-credential";
    const review = { id: 66, user: outside, state: "CHANGES_REQUESTED", pull_request_url: apiPR, body: `Check ${credential} @everyone https://untrusted.test` };
    const f = fixture(context, { dispatchActions: [], pullRequestActivity: activityReaders(async input => {
      const url = String(input);
      if (url === `${apiPR}/reviews/66`) return Response.json(review);
      const id = Number(url.split("/").at(-1));
      assert.equal(url, `https://api.github.com/repos/${repo.fullName}/pulls/comments/${id}`);
      return Response.json({ id, user: outside, pull_request_url: apiPR, pull_request_review_id: 66, body: "inline only" });
    }), enqueueAnnouncement: (workflow, item) => feed.enqueue(workflow.repository, item) });
    f.state = { ...prState, author: outside, title: "PR [title](https://example.test)" };
    const published: string[] = [];
    const feedPath = join(f.directory, "feed.sqlite3");
    const open = () => openProjectFeed({ statePath: feedPath, channelId: "main", repos: [repo.fullName],
      routedEvents: true, now: () => Date.parse(time), announcementTypes: ["PullRequestReviewEvent"], secrets: () => [credential],
      async summarize() { assert.fail("native PR activity should be rendered directly"); },
      async publish({ content }) { published.push(content); }, onError: (_source, reason) => assert.fail(reason) });
    let feed = open();
    const tick = () => feed.tick({ fetchedAt: time, repositories: [] }, new AbortController().signal);
    const reviewEvent = { event: "pull_request_review", action: "submitted", reviewId: 66 };
    const inlineEvent = { event: "pull_request_review_comment", action: "created", commentId: 67 };
    f.events.push(event(1, pr, inlineFirst ? inlineEvent : reviewEvent));
    await f.consume();
    const db = new DatabaseSync(feedPath, { readOnly: true });
    try {
      const staged = db.prepare("SELECT content FROM pending_announcements").get()?.content;
      assert.equal(typeof staged, "string");
      assert.match(String(staged), /\[REDACTED\]/);
      assert.ok(!String(staged).includes(credential));
    } finally { db.close(); }
    await tick();
    feed.close();
    f.reopen();
    feed = open();
    f.events.push(event(2, pr, inlineFirst ? reviewEvent : inlineEvent), event(3, pr, { ...inlineEvent, commentId: 68 }));
    await f.consume();
    await tick();
    feed.close();
    assert.equal(published.length, 1);
    assert.ok(published[0].includes(`${publicPR}#pullrequestreview-66`));
    assert.match(published[0], /请求修改 PR/);
    assert.match(published[0], /Check/);
    assert.doesNotMatch(published[0], /untrusted\.test|example\.test|inline only/);
  }
});

test("PR activity retries transient reads, skips unverified and self-authored activity, and falls back only for absent reviews", async context => {
  const announcements: ProjectEvent[] = [];
  let attempts = 0;
  const f = fixture(context, { dispatchActions: [], enqueueAnnouncement: (_workflow, item) => announcements.push(item),
    pullRequestActivity: activityReaders(async input => {
      const url = String(input);
      const id = Number(url.split("/").at(-1));
      if (url.includes("/reviews/")) {
        if (id === 80) return new Response(null, { status: 410 });
        if (id === 81 && ++attempts === 1) return new Response(null, { status: 503 });
        if (id === 81 && attempts === 2) throw new TypeError("network unavailable");
        return Response.json({ id, user: id === 83 ? local : id === 84 ? undefined : outside, pull_request_url: apiPR,
          state: id === 82 ? "PENDING" : id === 85 ? "DISMISSED" : id === 86 ? "COMMENTED" : "APPROVED" });
      }
      if (id === 91) return new Response(null, { status: 404 });
      return Response.json({ id, user: id === 92 ? local : outside, issue_url: id === 93 ? `${apiIssue}0` : apiIssue,
        pull_request_url: apiPR, pull_request_review_id: id < 90 && id !== 79 ? id : undefined, path: "file.ts" });
    }) });
  const inline = (sequence: number, commentId: number) => event(sequence, pr, { event: "pull_request_review_comment", action: "created", commentId });
  const comment = (sequence: number, commentId: number) => event(sequence, pr, { event: "issue_comment", action: "created", commentId });
  f.events.push(inline(1, 79), inline(2, 80), inline(3, 81), inline(4, 82), inline(5, 83), inline(6, 84), inline(7, 85),
    event(8, pr, { event: "pull_request_review", action: "submitted", reviewId: 86 }),
    comment(9, 90), comment(10, 91), comment(11, 92), comment(12, 93),
    event(13, pr, { event: "pull_request_review", action: "edited", reviewId: 86 }),
    event(14, pr, { event: "pull_request_review", action: "dismissed", reviewId: 86 }),
    event(15, pr, { event: "pull_request_review_thread", action: "resolved" }),
    { ...inline(16, 89), action: "deleted" }, { ...comment(17, 94), action: "edited" });
  await f.consume();
  assert.equal(announcements.length, 4);
  assert.deepEqual(f.pending, ["pr_broadcast"]);
  assert.deepEqual(readRows(f.database, "SELECT position FROM event_pr_broadcasts WHERE status = 'pending'"), [{ position: 3 }]);
  f.reopen();
  f.advance();
  await f.bus.processOnce();
  f.advance();
  await f.bus.processOnce();
  assert.equal(attempts, 3);
  assert.deepEqual(announcements.map(({ id, url }) => [id, url]), [
    [stableKey("pr-review-comment-feed", repo.id, pr.object.number, 79), `${publicPR}#discussion_r79`],
    [stableKey("pr-review-comment-feed", repo.id, pr.object.number, 80), `${publicPR}#discussion_r80`],
    [stableKey("pr-review-feed", repo.id, pr.object.number, 86), `${publicPR}#pullrequestreview-86`],
    [stableKey("pr-issue-comment-feed", repo.id, pr.object.number, 90), `${publicPR}#issuecomment-90`],
    [stableKey("pr-review-feed", repo.id, pr.object.number, 81), `${publicPR}#pullrequestreview-81`],
  ]);
  assert.deepEqual(f.pending, ["pr_broadcast", "pr_broadcast"]);
  assert.deepEqual(readRows(f.database, "SELECT status, count(*) AS count FROM event_pr_broadcasts GROUP BY status ORDER BY status"),
    [{ status: "sent", count: 5 }, { status: "skipped", count: 7 }]);
});

test("a stale REVIEW route releases the external comment broadcast even when the PR head changed before dispatch", async context => {
  const announcements: ProjectEvent[] = [];
  let reads = 0;
  let detailReads = 0;
  const fetcher: typeof fetch = async input => {
    if (String(input).endsWith("/issues/comments/7")) {
      detailReads++;
      assert.ok(reads >= 2, "comment detail follows REVIEW validation");
      return Response.json({ id: 7, issue_url: apiIssue, user: outside, body: "Still belongs to the PR" });
    }
    assert.equal(String(input), apiPR);
    return Response.json({ number: pr.object.number, base: { repo: { id: repo.id } }, head: { sha: ++reads === 1 ? head : nextHead },
      state: "open", draft: false, merged: false, closed_at: null, updated_at: time, user: outside });
  };
  const f = fixture(context, { readObject: createGitHubObjectReader(fetcher), pullRequestActivity: activityReaders(fetcher),
    enqueueAnnouncement: (_workflow, announcement) => announcements.push(announcement) });
  f.events.push(event(1, pr, { event: "issue_comment", action: "created", commentId: 7 }));
  await f.consume();
  assert.equal(detailReads, 1);
  assert.equal(f.routes.length, 0);
  assert.deepEqual(readRows(f.database, "SELECT status, review_dispatched FROM event_routes"), [{ status: "stale", review_dispatched: 0 }]);
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_pr_broadcasts"), [{ status: "sent" }]);
  assert.deepEqual(announcements.map(({ url, actor }) => [url, actor]), [[`${publicPR}#issuecomment-7`, outside.login]]);
});

test("PR activity waits for its own pending REVIEW across restart and suppresses it only after dispatch", async context => {
  const announcements: ProjectEvent[] = [];
  let detailReads = 0;
  let unavailable = true;
  let dispatched = 0;
  const ports: Partial<EventBusPorts> = {
    async dispatch() { if (unavailable) throw new Error("admission temporarily unavailable"); dispatched++; },
    pullRequestActivity: activityReaders(async () => {
      detailReads++;
      return Response.json({ id: 7, issue_url: apiIssue, user: outside });
    }), enqueueAnnouncement: (_workflow, announcement) => announcements.push(announcement),
  };
  const f = fixture(context, ports);
  f.events.push(event(1, pr, { event: "issue_comment", action: "created", commentId: 7 }));
  await f.consume();
  assert.equal(detailReads, 0);
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_pr_broadcasts"), [{ status: "pending" }]);
  f.reopen();
  unavailable = false;
  await f.bus.processOnce();
  assert.equal(dispatched, 1);
  assert.equal(detailReads, 0);
  assert.deepEqual(announcements, []);
  assert.deepEqual(readRows(f.database, "SELECT status, review_dispatched FROM event_routes"), [{ status: "complete", review_dispatched: 1 }]);
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_pr_broadcasts"), [{ status: "skipped" }]);
});

test("comment details returning HTTP 503 leave subscription delivery and a later PR close free to proceed", async context => {
  let unavailable = true;
  let attempt = 0;
  const f = fixture(context, { pullRequestActivity: activityReaders(async input => {
    assert.ok(String(input).endsWith("/issues/comments/7"));
    attempt++;
    return unavailable ? new Response(null, { status: 503 }) : Response.json({ id: 7, issue_url: apiIssue, user: outside });
  }), enqueueAnnouncement: (_workflow, announcement) => announcements.push(announcement) });
  const announcements: ProjectEvent[] = [];
  f.state = { ...prState, state: "closed", merged: true, closedAt: time };
  f.bus.subscribe(sub(pr, { eventActions: [{ event: "issue_comment", actions: ["created"] }, { event: "pull_request", actions: ["closed"] }] }));
  f.events.push(event(1, pr, { event: "issue_comment", action: "created", commentId: 7 }),
    event(2, pr, { action: "closed", closed_at: time, merged: true }));
  await f.consume();
  assert.deepEqual(readRows(f.database, "SELECT sequence, status FROM event_inbox ORDER BY sequence"),
    [{ sequence: 1, status: "processed" }, { sequence: 2, status: "processed" }]);
  assert.deepEqual(f.deliveries.map(({ action }) => action), ["created"]);
  f.bus.ackDelivery(f.deliveries[0]);
  await f.bus.processOnce();
  assert.deepEqual(f.deliveries.map(({ action }) => action), ["created", "closed"]);
  assert.deepEqual(f.pending, ["pr_broadcast"]);
  assert.deepEqual(readRows(f.database, "SELECT position, status FROM event_pr_broadcasts ORDER BY position"),
    [{ position: 1, status: "pending" }, { position: 2, status: "skipped" }]);
  f.reopen();
  unavailable = false;
  f.advance();
  await f.bus.processOnce();
  assert.equal(attempt, 2);
  assert.deepEqual(announcements.map(({ url }) => url), [`${publicPR}#issuecomment-7`]);
});

test("a later routing pass can deliver an event while a PR broadcast detail request is outstanding", { timeout: 3_000 }, async context => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const closedDelivered = Promise.withResolvers<void>();
  context.signal.addEventListener("abort", () => release.resolve(), { once: true });
  const f = fixture(context, {
    async sendDelivery(delivery) { if ("action" in delivery && delivery.action === "closed") closedDelivered.resolve(); },
    enqueueAnnouncement: () => assert.fail("unavailable detail should stay pending"),
    pullRequestActivity: activityReaders(async () => {
      started.resolve();
      await release.promise;
      return new Response(null, { status: 503 });
    }),
  });
  f.bus.subscribe(sub(pr, { eventActions: [{ event: "pull_request", actions: ["closed"] }, { event: "issue_comment", actions: ["created"] }] }));
  f.events.push(event(1, pr, { event: "issue_comment", action: "created", commentId: 7 }));
  await f.bus.pullOnce(0);
  const firstPass = f.bus.processOnce();
  await started.promise;
  const [delivered] = f.bus.store.pendingDeliveries();
  assert.ok("action" in delivered && delivered.action === "created");
  f.bus.ackDelivery(delivered);
  f.state = { ...prState, state: "closed", closedAt: later, updatedAt: later };
  f.events.push(event(2, pr, { action: "closed", closed_at: later, merged: false }));
  await f.bus.pullOnce(0);
  const secondPass = f.bus.processOnce();
  await closedDelivered.promise;
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_inbox ORDER BY sequence"), [{ status: "processed" }, { status: "processed" }]);
  release.resolve();
  await Promise.all([firstPass, secondPass]);
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_pr_broadcasts"), [{ status: "pending" }]);
});

test("merge broadcasts fall back to the PR author only when GitHub supplies no merger", async context => {
  for (const [mergedBy, expected] of [[{ id: local.id, login: null }, undefined], [{ id: outside.id, login: null }, undefined],
    ["invalid merger", undefined], [undefined, outside.login], [null, outside.login]] as const) {
    const announcements: ProjectEvent[] = [];
    const fetcher = async () => Response.json({ number: pr.object.number, base: { repo: { id: repo.id } },
      head: { sha: head }, state: "closed", draft: false, merged: true, closed_at: time, updated_at: time, user: outside, merged_by: mergedBy });
    const f = fixture(context, { readObject: createGitHubObjectReader(fetcher), pullRequestActivity: activityReaders(),
      enqueueAnnouncement: (_workflow, announcement) => announcements.push(announcement) });
    f.bus.subscribe(sub(pr, { eventActions: [{ event: "pull_request", actions: ["closed"] }] }));
    f.events.push(event(1, pr, { action: "closed", closed_at: time, merged: true }));
    await f.consume();
    assert.deepEqual(announcements.map(({ actor }) => actor), expected ? [expected] : []);
    assert.deepEqual(f.deliveries.map(({ action }) => action), ["closed"]);
  }
});

test("legacy REVIEW routes upgrade once with indexed head coverage backed by actual transaction receipts", async context => {
  const f = fixture(context);
  f.events.push(event(1, pr, { action: "reopened" }));
  await f.consume();
  const [launched] = f.routes;
  const other = { ...pr, object: { kind: "pull_request", number: pr.object.number + 1 } } as const;
  await f.bus.publishReview(other, head, "existing-review", { reconcile: async () => "absent", publish: async () => ({ reviewId: 100 }) });
  f.events.push(event(2, other));
  await f.consume();
  assert.equal(f.routes.length, 1);
  const db = f.bus.store.db;
  db.exec(`DROP TABLE event_pr_broadcasts;
    DROP INDEX event_routes_review_head;
    ALTER TABLE event_routes DROP COLUMN review_dispatched;
    ALTER TABLE event_routes DROP COLUMN review_repository_id;
    ALTER TABLE event_routes DROP COLUMN review_pr_number;
    ALTER TABLE event_routes DROP COLUMN review_head_sha;
    CREATE TABLE transactions (requestId TEXT PRIMARY KEY);`);
  db.prepare("INSERT INTO transactions VALUES (?)").run(launched.requestId);
  for (let pass = 0; pass < 2; pass++) {
    f.reopen();
    assert.ok(f.bus.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'event_pr_broadcasts'").get());
    assert.deepEqual(readRows(f.database, "SELECT status, review_dispatched FROM event_routes ORDER BY rowid"),
      [{ status: "complete", review_dispatched: 1 }, { status: "complete", review_dispatched: 0 }]);
    const coverage = (prNumber: number) => f.bus.store.reviewRouteCoverage("another-event", null, { repositoryId: repo.id, prNumber, headSha: head });
    assert.equal(coverage(pr.object.number), "dispatched");
    assert.equal(coverage(other.object.number), undefined);
  }
});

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

test("notification projection redacts an Issue title and summary when credentials are unavailable", async (context) => {
  const announcements: ProjectEvent[] = [];
  const f = fixture(context, { bucketSecrets: () => undefined, enqueueAnnouncement: (_workflow, item) => announcements.push(item) });
  f.state = { ...issueState, title: "synthetic secret in title" };
  f.events.push(event(1, issue));
  await f.consume();
  assert.deepEqual(announcements.map(({ title, changeSummary }) => ({ title, changeSummary })),
    [{ title: "[REDACTED]", changeSummary: "[REDACTED]" }]);
});

test("notification routing keeps edited comments and no-change field echoes silent", async (context) => {
  const announcements: ProjectEvent[] = [];
  const f = fixture(context, { enqueueAnnouncement: (_workflow, item) => announcements.push(item) });
  f.events.push(event(1, issue));
  await f.consume();
  f.events.push(event(2, issue, { event: "issue_comment", action: "edited", commentId: 90 }),
    event(3, issue, { action: "field_updated" }));
  await f.consume();
  assert.deepEqual(announcements.map(({ action }) => action), ["opened"]);
  const creationKey = stableKey(repo.id, "issue", issue.object.number, "issue-state", 1);
  const commentKey = stableKey(repo.id, "issue", issue.object.number, "issue_comment", "edited", 90, time);
  assert.deepEqual(readRows(f.database, `SELECT status, json_extract(event, '$.eventKey') AS eventKey
    FROM event_inbox ORDER BY sequence`), [creationKey, commentKey, creationKey].map((eventKey) => ({ status: "processed", eventKey })));
  assert.deepEqual(readRows(f.database, "SELECT action, status, eventKey FROM event_routes ORDER BY rowid"),
    [creationKey, commentKey].map((eventKey) => ({ action: "NOTIFY", status: "complete", eventKey })));
});

test("a transaction subscription owns the Issue event before notification routing", async (context) => {
  const f = fixture(context, { enqueueAnnouncement: () => assert.fail("a subscribed event must not reach the feed") });
  f.bus.subscribe(sub(issue, { eventActions: [{ event: "issues", actions: ["opened"] }] }));
  f.events.push(event(1, issue));
  await f.consume();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].action, "opened");
  assert.deepEqual(f.routes, []);
});

test("native event bus uses the registered relay credential without re-resolving it", async (context) => {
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
    return Response.json({ events: [], nextAfter: 0 });
  });
  const bus = openNativeEventBus(config, state, {
    readObject: async () => assert.fail("unexpected object lookup"),
    dispatch: async () => assert.fail("unexpected dispatch"),
    sendDelivery: async () => assert.fail("unexpected delivery"),
  }, relaySecret);
  try {
    await bus.pullOnce(0);
    assert.equal(relayFetch.mock.callCount(), 1);
  } finally {
    bus.close();
  }
});

test("all 48 documented issue cells and the requirement acceptance description", () => {
  const w = workflow();
  const stages = [null, "draft", "ready", "in-progress", "in-review", "acceptance", "done", "dropped"];
  const expected = [
    ["design-feedback", "CONSULT NOTIFY EXEC NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY"],
    ["design-proposal", "CONSULT NOTIFY EXEC NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY"],
    ["requirement", "NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY CONSULT NOTIFY NOTIFY"],
    ["tooling", "CONSULT NOTIFY EXEC NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY"],
    ["test", "NOTIFY NOTIFY EXEC NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY"],
    ["work-package", "CONSULT NOTIFY EXEC SILENT SILENT SILENT NOTIFY NOTIFY"],
  ];
  for (const [name, actions] of expected) {
    for (const [index, stage] of stages.entries()) {
      const label = `type:${name}`;
      const result = routeIssue(w, { ...issueState, labels: [label, "unrelated"], stage });
      assert.equal(result.action, actions.split(" ")[index], `${label}/${stage}`);
      assert.deepEqual(result.route, { configRevision: "revision-1", matchKind: "matrix", issueType: label, issueStage: stage ?? "(空)" });
      assert.equal(result.description, w.actions[result.action]);
    }
  }
  const overridden = routeIssue({ ...w, issue: { ...w.issue, overrides: [{ label: "type:requirement", stage: "acceptance", description: "custom override" }] } },
    { ...issueState, labels: ["type:requirement"], stage: "acceptance" });
  assert.equal(overridden.action, "CONSULT");
  assert.equal(overridden.description, "custom override");
});

test("the four abnormal reasons use fallback and unknown differs from fetched empty stage", () => {
  const w = workflow();
  for (const [labels, stage, fallbackReason, issueStage] of [
    [[], "draft", "missing_type", "draft"],
    [["type:design-feedback", "type:tooling"], "ready", "conflicting_type", "ready"],
    [["type:wrong"], "acceptance", "unknown_type", "acceptance"],
    [["type:tooling"], "unsupported", "unknown_stage", "(空)"],
  ] as const) {
    const result = routeIssue(w, { ...issueState, labels: [...labels], stage });
    assert.equal(result.action, "NOTIFY");
    assert.deepEqual(result.route, { configRevision: "revision-1", matchKind: "fallback", issueType: null, issueStage, fallbackReason });
  }
  assert.equal(routeIssue(w, { ...issueState, labels: ["type:tooling"] }).action, "CONSULT");
});

test("two configured repos, untrusted repo, and fallback v1 envelope frozen through a failed dispatch and restart", async (context) => {
  const one = workflow();
  one.issue.fallback.draft = "CONSULT";
  const two = { ...workflow(), repository: otherRepo.fullName };
  const calls: RouteIntent[] = [];
  const f = fixture(context, { dispatch: async (intent) => {
    calls.push(intent);
    if (calls.length === 1) throw new Error("lost dispatch receipt");
  } }, new Map([[repo.fullName, one], [otherRepo.fullName, two]]));
  f.state = { ...issueState, stage: "draft" };
  f.events.push(event(1, { ...issue, repository: { ...repo, fullName: repo.fullName.toUpperCase() } }),
    event(2, { ...issue, repository: otherRepo }), event(3, { ...issue, repository: { id: 100, fullName: "unknown/repo" } }));
  await f.consume();
  assert.deepEqual(calls.map((invocation) => invocation.decision.action), ["CONSULT", "NOTIFY"]);
  const envelope = calls[0].envelope!;
  assert.deepEqual(envelope, { version: 1, transactionId: envelope.transactionId, requestId: calls[0].requestId,
    repository: repo.fullName, object: issue.object, action: "CONSULT", role: "execution", description: one.actions.CONSULT,
    route: { configRevision: "revision-1", matchKind: "fallback", issueType: null, issueStage: "draft", fallbackReason: "missing_type" },
    event: { deliveryId: "delivery-1", eventKey: envelope.event.eventKey, name: "issues", action: "opened" },
    authorization: { source: "repository-policy", evidenceRef: `event-bus:${envelope.event.eventKey}:revision-1` },
  });
  for (const id of [envelope.transactionId, envelope.requestId, envelope.event.eventKey]) assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(calls[1].envelope, undefined);
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_inbox ORDER BY position"), [{ status: "processed" }, { status: "processed" }, { status: "untrusted" }]);
  one.actions.CONSULT = "changed description";
  one.issue.fallback.draft = "SILENT";
  one.configRevision = "revision-2";
  f.reopen();
  await f.bus.processOnce();
  assert.deepEqual(calls[2], calls[0]);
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
  db.exec("CREATE TRIGGER fail_commit BEFORE UPDATE OF persisted ON event_cursor BEGIN SELECT RAISE(ABORT, 'write interrupted'); END");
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
  assert.equal(f.routes.length, 1);
  f.events.push(event(5, issue), event(4, issue));
  await assert.rejects(f.bus.pullOnce(0), { code: "sequence_gap", boundary: 4 });
  f.fault = "expired";
  await assert.rejects(f.bus.pullOnce(0), { code: "cursor_expired", boundary: 10 });
  f.fault = "ahead";
  await assert.rejects(f.bus.pullOnce(0), { code: "cursor_ahead", boundary: 0 });
  assert.deepEqual({ ...f.bus.store.cursor() }, { consumerId: "test-consumer", persisted: 3, acknowledged: 3 });
  assert.deepEqual(f.acks, [3, 3]);
});

test("inbox match telemetry and delivery and route timestamps survive retries and ACK", async (context) => {
  let dispatchUnavailable = true;
  const f = fixture(context, { dispatch: async () => { if (dispatchUnavailable) throw new Error("dispatch unavailable"); } });
  f.bus.subscribe(sub(pr));
  const comment = { event: "issue_comment", action: "created", commentId: 41 };
  f.events.push(event(1, pr, comment), event(2, pr, { deliveryId: "delivery-1", ...comment }), event(3, pr, comment),
    event(4, issue), event(5, { ...issue, repository: otherRepo }), event(6, pr, { headSha: nextHead }));
  await f.bus.pullOnce(0);
  const inbox = () => readRows(f.database, "SELECT match_outcome, created_at, updated_at FROM event_inbox ORDER BY position");
  const createdAt = "2026-01-01T00:00:00.000Z";
  assert.deepEqual(inbox(), [null, "duplicate", null, null, null, null].map((match_outcome) =>
    ({ match_outcome, created_at: createdAt, updated_at: createdAt })));
  f.advance();
  await f.bus.processOnce();
  const matchedAt = "2026-01-01T00:05:00.000Z";
  assert.deepEqual(inbox(), ["subscribed", "duplicate", "already_delivered", "unsubscribed", "untrusted", "stale"]
    .map((match_outcome) => ({ match_outcome, created_at: createdAt, updated_at: match_outcome === "duplicate" ? createdAt : matchedAt })));
  const deliveryTimes = () => readRows(f.database, "SELECT created_at, updated_at, acked_at FROM event_deliveries");
  const routeTimes = () => readRows(f.database, "SELECT status, created_at, updated_at FROM event_routes");
  assert.deepEqual(deliveryTimes(), [{ created_at: matchedAt, updated_at: matchedAt, acked_at: null }]);
  assert.deepEqual(routeTimes(), [{ status: "pending", created_at: matchedAt, updated_at: matchedAt }]);
  assert.equal(f.deliveries.length, 1);
  f.advance();
  dispatchUnavailable = false;
  await f.bus.processOnce();
  f.bus.ackDelivery(f.deliveries[0]);
  const ackedAt = "2026-01-01T00:10:00.000Z";
  f.reopen();
  f.advance();
  f.bus.ackDelivery(f.deliveries[0]);
  assert.deepEqual(deliveryTimes(), [{ created_at: matchedAt, updated_at: ackedAt, acked_at: ackedAt }]);
  assert.deepEqual(routeTimes(), [{ status: "complete", created_at: matchedAt, updated_at: ackedAt }]);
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
  f.bus.subscribe(sub(prInOtherRepo));
  f.events.push(event(1, issue, { action: "deleted" }), event(2, { ...issue, object: { kind: "issue", number: 13 } }));
  for (let sequence = 3; sequence <= 100; sequence++) {
    f.events.push(event(sequence, pr, { event: "issue_comment", action: "created", commentId: sequence }));
  }
  await f.bus.pullOnce(0);
  f.events.push(event(101, prInOtherRepo, { event: "issue_comment", action: "created", commentId: 101 }));
  await f.consume();
  assert.equal(retryableReads, 1);
  assert.deepEqual(f.deliveries.map(({ deliveryId, ref }) => [deliveryId, ref.repository.id]), [["delivery-101", otherRepo.id]]);
  assert.equal(f.routes.length, 0);
  assert.deepEqual(readRows(f.database, "SELECT status, count(*) AS count FROM event_inbox GROUP BY status ORDER BY status"), [
    { status: "object_gone", count: 1 }, { status: "object_not_found", count: 1 }, { status: "pending", count: 98 },
    { status: "processed", count: 1 },
  ]);
  assert.deepEqual(readRows(f.database, "SELECT dueAt FROM event_issue_snapshots ORDER BY number"), [{ dueAt: null }, { dueAt: null }]);
  assert.deepEqual(f.acks, [100, 101]);
  transient = false;
  f.bus.ackDelivery(f.deliveries[0]);
  f.advance();
  await f.bus.processOnce();
  assert.equal(f.routes.length, 1);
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
  const delivered: GitHubDelivery[] = [];
  let dispatchCalls = 0;
  const database = join(f.directory, "live.sqlite3");
  const bus = new EventBus(database, createRelayTransport(baseUrl, "unit", "pull-token"), f.workflows, {
    readObject: async () => prState,
    sendDelivery: async (item) => { assert.ok("pointer" in item); delivered.push(item); },
    dispatch: async () => { dispatchCalls++; },
  });
  try {
    bus.subscribe(sub(pr));
    assert.equal(await bus.pullOnce(0), 1);
    await bus.processOnce();
    assert.equal(bus.store.cursor().acknowledged, 1);
    assert.equal(delivered.length, 1);
    assert.deepEqual(delivered[0].ref.object, pr.object);
    assert.equal(delivered[0].name, "issue_comment");
    assert.equal(dispatchCalls, 0);
    assert.deepEqual(readRows(database, "SELECT eventKey FROM event_routes"), []);
  } finally { bus.close(); }
});

test("active subscription routing and recovery make zero model calls, reject mismatched receipts and dedupe per transaction", async (context) => {
  let modelCalls = 0;
  let unavailable = true;
  const deliveryAttempts: Delivery[] = [];
  const f = fixture(context, {
    dispatch: async () => { modelCalls++; },
    sendDelivery: async (delivery) => { deliveryAttempts.push(delivery); if (unavailable) throw new Error("target unavailable"); },
  });
  const registration = sub(pr);
  const receipt = f.bus.subscribe(registration);
  assert.deepEqual(f.bus.subscribe(registration), receipt);
  assert.throws(() => f.bus.subscribe({ ...registration, generation: 3 }), /callback_request_conflict/);
  f.bus.subscribe(sub(pr, { requestId: "review-sub", role: "review", sessionId: "review" }));
  f.bus.subscribe(sub(pr, { transactionId: "second-transaction", sessionId: "second" }));
  f.events.push(event(1, pr, { event: "issue_comment", action: "created", commentId: 41 }),
    event(2, pr, { event: "issue_comment", action: "created", commentId: 41 }));
  await f.consume();
  assert.equal(modelCalls, 0);
  assert.equal(deliveryAttempts.length, 2);
  assert.deepEqual(new Set(deliveryAttempts.map(({ sessionId }) => sessionId)), new Set(["execution-session", "second"]));
  unavailable = false;
  f.reopen();
  await f.bus.processOnce();
  await f.bus.processOnce(); // Target accepted but its ACK was lost.
  assert.deepEqual(deliveryAttempts.slice(2, 4), deliveryAttempts.slice(0, 2));
  assert.deepEqual(deliveryAttempts.slice(4), deliveryAttempts.slice(0, 2));
  for (const delivery of deliveryAttempts.slice(0, 2)) {
    const ack: DeliveryAck = { ...delivery };
    for (const mismatch of [{ deliveryRequestId: "wrong" }, { deliveryId: "wrong" }, { eventKey: "wrong" },
      { role: "review" as const }, { sessionId: "wrong" }, { generation: 8 }, { transactionId: "wrong" }]) {
      assert.throws(() => f.bus.ackDelivery({ ...ack, ...mismatch }), /delivery_receipt_mismatch/);
    }
    const response = f.bus.ackDelivery(ack);
    assert.deepEqual(f.bus.ackDelivery(ack), response);
  }
  await f.bus.processOnce();
  assert.equal(deliveryAttempts.length, 6);
  assert.equal(modelCalls, 0);
});

test("gap replay uses persisted windows and live head; unsubscribe receipts freeze the cutoff", async (context) => {
  const f = fixture(context);
  f.events.push(event(1, pr, { headSha: head }));
  await f.consume();
  assert.equal(f.routes.length, 1);
  f.state = { ...prState, headSha: nextHead, updatedAt: later };
  const registration = sub(pr, { eventActions: [{ event: "pull_request", actions: ["opened", "synchronize"] },
    { event: "object_snapshot", actions: ["current"] }] });
  const receipt = f.bus.subscribe(registration);
  assert.equal(receipt.activationSequence, 1);
  await f.bus.processOnce();
  assert.deepEqual(f.deliveries.map((item) => [item.name, item.state.kind === "pull_request" && item.state.headSha]), [["object_snapshot", nextHead]]);
  f.bus.ackDelivery(f.deliveries[0]);
  f.events.push(event(2, pr, { action: "synchronize", headSha: nextHead, updatedAt: later }));
  await f.consume();
  assert.deepEqual(f.deliveries.map(({ name, action }) => [name, action]), [["object_snapshot", "current"], ["pull_request", "synchronize"]]);
  f.bus.ackDelivery(f.deliveries[1]);
  const leave = { ...registration, requestId: "unsub", subscriptionId: receipt.subscriptionId, reason: "finished", evidenceRef: "receipt:done" };
  assert.throws(() => f.bus.unsubscribe({ ...leave, sessionId: "foreign" }), /subscription_binding_mismatch/);
  assert.deepEqual(f.bus.unsubscribe(leave), { subscriptionId: receipt.subscriptionId, deactivationSequence: 2 });
  assert.deepEqual(f.bus.unsubscribe(leave), { subscriptionId: receipt.subscriptionId, deactivationSequence: 2 });
  assert.throws(() => f.bus.unsubscribe({ ...leave, reason: "changed" }), /callback_request_conflict/);
  f.state = { ...prState, headSha: "c".repeat(40), updatedAt: later };
  f.events.push(event(3, pr, { action: "synchronize", headSha: "c".repeat(40), updatedAt: later }));
  await f.consume();
  assert.equal(f.routes.length, 2);
  assert.equal(new Set(f.deliveries.map((item) => item.deliveryRequestId)).size, 2);
});

test("subscription registration replays already-persisted comments and keeps successive deliveries in transaction order", async (context) => {
  let failRead = false;
  const f = fixture(context, { readObject: async () => {
    if (failRead) throw new Error("temporary GitHub outage");
    return prState;
  } });
  f.events.push(event(1, pr, { event: "issue_comment", action: "created", commentId: 51 }));
  await f.bus.pullOnce(0);
  assert.throws(() => f.bus.subscribe({ ...sub(pr), replayAfter: 2 }), /subscription_replay_cursor_ahead/);
  assert.equal(f.bus.subscribe(sub(pr)).activationSequence, 1);
  f.events.push(event(2, pr, { event: "issue_comment", action: "created", commentId: 52 }));
  failRead = true;
  await f.consume();
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual(readRows(f.database, "SELECT position, status FROM event_inbox ORDER BY position"), [
    { position: 1, status: "pending" }, { position: 2, status: "pending" },
  ]);
  failRead = false;
  f.advance();
  await f.bus.processOnce();
  assert.deepEqual(f.deliveries.map(({ deliveryId }) => deliveryId), ["delivery-1"]);
  f.bus.ackDelivery(f.deliveries[0]);
  await f.bus.processOnce();
  assert.deepEqual(f.deliveries.map(({ deliveryId }) => deliveryId), ["delivery-1", "delivery-2"]);
  assert.equal(f.routes.length, 0);
});

test("a failed gap reconciliation holds live intents until earlier comments and the registration snapshot are delivered", async (context) => {
  let reads = 0;
  let failAt = -1;
  const f = fixture(context, { readObject: async () => {
    if (++reads === failAt) throw new Error("gap read unavailable");
    return prState;
  } });
  f.events.push(event(1, pr, { event: "issue_comment", action: "created", commentId: 81 }));
  await f.consume();
  f.bus.subscribe(sub(pr, { eventActions: [{ event: "issue_comment", actions: ["created"] },
    { event: "object_snapshot", actions: ["current"] }] }));
  f.events.push(event(2, pr, { event: "issue_comment", action: "created", commentId: 82 }));
  failAt = reads + 2;
  await f.consume();
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual(f.pending, ["replay"]);
  f.advance();
  for (let i = 0; i < 3; i++) {
    await f.bus.processOnce();
    assert.equal(f.deliveries.length, i + 1);
    f.bus.ackDelivery(f.deliveries[i]);
  }
  assert.deepEqual(f.deliveries.map(({ pointer }) => [pointer.event, pointer.commentId]),
    [["issue_comment", 81], ["object_snapshot", undefined], ["issue_comment", 82]]);
});

test("a reopened issue retires its unacknowledged old close delivery", async (context) => {
  const f = fixture(context);
  f.state = { ...issueState, state: "closed" };
  f.bus.subscribe(sub(issue, { eventActions: [{ event: "issues", actions: ["closed", "reopened"] }] }));
  f.events.push(event(1, issue, { action: "closed" }));
  await f.consume();
  f.state = { ...issueState, updatedAt: later };
  f.events.push(event(2, issue, { action: "reopened", updatedAt: later }));
  f.advance();
  await f.consume();
  f.advance();
  f.bus.store.staleDelivery(f.deliveries[0].deliveryRequestId);
  await f.bus.processOnce();
  assert.deepEqual(f.deliveries.map(({ action }) => action), ["closed", "reopened"]);
  assert.deepEqual(readRows(f.database, "SELECT stale, created_at, updated_at, acked_at FROM event_deliveries ORDER BY ordering"), [
    { stale: 1, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:05:00.000Z", acked_at: null },
    { stale: 0, created_at: "2026-01-01T00:05:00.000Z", updated_at: "2026-01-01T00:05:00.000Z", acked_at: null },
  ]);
});

test("an issue that reopens and closes again delivers the newer close even when the reopen is stale", async (context) => {
  const f = fixture(context);
  f.state = { ...issueState, state: "closed", closedAt: time };
  f.bus.subscribe(sub(issue, { eventActions: [{ event: "issues", actions: ["closed", "reopened"] }] }));
  f.events.push(event(1, issue, { action: "closed" }));
  await f.consume();
  f.state = { ...issueState, state: "closed", closedAt: later, updatedAt: later };
  f.events.push(event(2, issue, { action: "reopened", updatedAt: "2026-01-01T12:00:00Z" }),
    event(3, issue, { action: "closed", updatedAt: later }), event(4, issue, { action: "closed", updatedAt: time }));
  await f.consume();
  await f.bus.processOnce();
  assert.deepEqual(f.deliveries.map(({ deliveryId }) => deliveryId), ["delivery-1", "delivery-3"]);
  assert.notEqual(f.deliveries[0].eventKey, f.deliveries[1].eventKey);
  assert.deepEqual(readRows(f.database, "SELECT sequence FROM event_inbox WHERE status = 'stale' ORDER BY sequence"), [{ sequence: 2 }, { sequence: 4 }]);
});

test("a superseded direct PR intent is retired, while an invalidated frozen EXEC stays pending", async (context) => {
  const attempts: RouteIntent[] = [];
  const f = fixture(context, { dispatch: async (intent) => { attempts.push(intent); throw new Error("unavailable"); } });
  f.bus.subscribe(sub(pr, { eventActions: [{ event: "pull_request", actions: ["synchronize"] }] }));
  f.events.push(event(1, pr, { action: "synchronize", headSha: head }), event(2, issue));
  f.state = { ...issueState, labels: ["type:tooling"], stage: "ready" };
  await f.consume();
  assert.equal(attempts[0].envelope?.action, "EXEC");
  assert.equal(f.deliveries.length, 1);
  f.state = { ...prState, headSha: nextHead, updatedAt: later };
  f.state = { ...issueState, labels: ["type:tooling"], stage: "ready", state: "closed", updatedAt: later };
  await f.bus.processOnce();
  assert.equal(attempts.length, 1);
  assert.equal(f.deliveries.length, 1);
  assert.deepEqual(readRows(f.database, "SELECT stale FROM event_deliveries"), [{ stale: 1 }]);
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_routes"), [{ status: "pending" }]);
});

test("an open head has one unmatched review intent, and a previously superseded head can return with its original request", async (context) => {
  const attempts: RouteIntent[] = [];
  const f = fixture(context, { dispatch: async (intent) => {
    attempts.push(intent);
    if (attempts.length === 1) throw new Error("launcher unavailable");
  } });
  f.events.push(event(1, pr, { headSha: head }), event(2, pr, { event: "issue_comment", action: "created", commentId: 54 }));
  await f.consume();
  assert.equal(attempts.length, 1);
  f.state = { ...prState, headSha: nextHead, updatedAt: later };
  f.events.push(event(3, pr, { action: "synchronize", headSha: nextHead, updatedAt: later }));
  await f.consume();
  assert.equal(attempts.length, 2);
  f.state = { ...prState, updatedAt: later };
  f.events.push(event(4, pr, { action: "synchronize", headSha: head, updatedAt: later }));
  await f.consume();
  assert.equal(attempts.length, 3);
  assert.deepEqual(attempts[2], attempts[0]);
});

test("same-head reopen has a separate lifecycle route after an opened launch without a published review", async (context) => {
  const f = fixture(context);
  f.events.push(event(1, pr, { headSha: head }));
  await f.consume();
  f.state = { ...prState, state: "closed", closedAt: later, updatedAt: later };
  f.events.push(event(2, pr, { action: "closed", headSha: head, closed_at: later, merged: false, updatedAt: later }));
  await f.consume();
  const reopenedAt = "2026-01-03T00:00:00Z";
  f.state = { ...prState, updatedAt: reopenedAt };
  f.events.push(event(3, pr, { action: "reopened", headSha: head, updatedAt: reopenedAt }),
    event(4, pr, { action: "reopened", headSha: head, updatedAt: reopenedAt }));
  await f.consume();
  assert.deepEqual(f.routes.map(({ event }) => event.action), ["opened", "closed", "reopened"]);
  assert.equal(new Set(f.routes.map(({ requestId }) => requestId)).size, 3);
  assert.deepEqual(readRows(f.database, "SELECT reviewKey FROM event_reviews"), []);
});

test("a pending open lifecycle route goes stale when its PR closes on the same head", async (context) => {
  for (const action of ["opened", "reopened"] as const) {
    const attempts: string[] = [];
    const f = fixture(context, { dispatch: async (intent) => {
      attempts.push(intent.event.action);
      if (attempts.length === 1) throw new Error("initial launch unavailable");
    } });
    f.events.push(event(1, pr, { action, headSha: head }));
    await f.consume();
    assert.deepEqual(attempts, [action]);
    f.state = { ...prState, state: "closed", closedAt: later, updatedAt: later };
    f.events.push(event(2, pr, { action: "closed", headSha: head, closed_at: later, merged: false, updatedAt: later }));
    f.reopen();
    await f.consume();
    assert.deepEqual(attempts, [action, "closed"]);
    assert.deepEqual(readRows(f.database, "SELECT status FROM event_routes ORDER BY rowid"), [{ status: "stale" }, { status: "complete" }]);
  }
});

test("a delayed opened pointer on the old head leaves the current synchronize available for direct delivery", async (context) => {
  const f = fixture(context);
  f.bus.subscribe(sub(pr, { eventActions: [{ event: "pull_request", actions: ["opened", "synchronize"] }] }));
  f.state = { ...prState, headSha: nextHead, updatedAt: later };
  f.events.push(event(1, pr, { headSha: head }), event(2, pr, { action: "synchronize", headSha: nextHead, updatedAt: later }));
  await f.consume();
  assert.deepEqual(f.deliveries.map(({ action, pointer }) => [action, pointer.headSha]), [["synchronize", nextHead]]);
  assert.deepEqual(f.routes, []);
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_inbox ORDER BY position"), [{ status: "stale" }, { status: "processed" }]);
});

test("unmatched human, bot, draft and closed PRs use REVIEW; first arrival of original old close and old SHA is stale", async (context) => {
  const f = fixture(context, { readObject: async (ref) => ({ ...prState, draft: ref.object.number === 3,
    state: ref.object.number >= 4 ? "closed" : "open", closedAt: ref.object.number >= 4 ? later : null,
    merged: ref.object.number >= 4, updatedAt: later }) });
  const p = (number: number): ObjectRef => ({ repository: repo, object: { kind: "pull_request", number } });
  const opened = (sequence: number, authorType: "User" | "Bot", draft: boolean): SequencedEvent => {
    const payload = Buffer.from(JSON.stringify({ repository: { id: repo.id, full_name: repo.fullName }, action: "opened",
      pull_request: { number: sequence, user: { type: authorType }, draft, head: { sha: head } } }));
    const pointer = normalizePointer(payload, `delivery-${sequence}`, "pull_request", time);
    assert.ok(pointer);
    return { ...pointer, sequence };
  };
  f.events.push(opened(1, "User", false), opened(2, "Bot", false), opened(3, "Bot", true),
    event(4, p(4), { action: "closed", headSha: head, closed_at: time, merged: false }),
    event(5, p(4), { action: "closed", headSha: head, closed_at: later, merged: true }),
    event(6, p(5), { headSha: head }), event(7, p(1), { action: "synchronize", headSha: nextHead }));
  await f.consume();
  assert.deepEqual(f.routes.map((intent) => [intent.envelope?.action, intent.envelope?.role, intent.ref.object.number]),
    [1, 2, 3, 4, 5].map((number) => ["REVIEW", "review", number]));
  assert.equal(f.routes[0].decision.description, workflow().actions.REVIEW);
  assert.deepEqual(readRows(f.database, "SELECT sequence FROM event_inbox WHERE status = 'stale' ORDER BY position"), [{ sequence: 4 }, { sequence: 7 }]);
});

test("review claims coalesce competing routes and subscriptions, reconcile a lost result and permit a new SHA", async (context) => {
  const f = fixture(context);
  const published: { key: string; id: number }[] = [];
  const reconciled: string[] = [];
  let loseResult = true;
  let unknown = true;
  const port: ReviewPort = {
    publish: async (claim) => {
      published.push({ key: claim.reviewKey, id: published.length + 10 });
      if (loseResult) throw new Error("remote result lost");
      return { reviewId: published.at(-1)!.id };
    },
    reconcile: async ({ reviewKey }) => {
      reconciled.push(reviewKey);
      if (unknown) return "unknown";
      const match = published.find(({ key }) => key === reviewKey);
      return match ? { reviewId: match.id } : "absent";
    },
  };
  f.events.push(event(1, pr, { headSha: head }));
  await f.consume();
  const transactionId = f.routes[0].envelope!.transactionId;
  const one = f.bus.publishReview(pr, head, transactionId, port);
  const registration = sub(pr, { replayAfter: 0, eventActions: [{ event: "pull_request", actions: ["opened"] }] });
  f.bus.subscribe(registration);
  const two = f.bus.publishReview(pr, head, registration.transactionId, port);
  assert.equal(one, two);
  assert.deepEqual((await Promise.allSettled([one, two])).map(({ status }) => status), ["rejected", "rejected"]);
  assert.equal(published.length, 1);
  f.reopen();
  assert.deepEqual(await f.bus.publishReview(pr, head, registration.transactionId, port), { status: "pending" });
  unknown = false;
  assert.deepEqual(await f.bus.publishReview(pr, head, registration.transactionId, port), { status: "published", receipt: { reviewId: 10 } });
  assert.deepEqual(reconciled, [published[0].key, published[0].key]);
  assert.equal(published.length, 1);
  f.state = { ...prState, headSha: nextHead, state: "closed", closedAt: later };
  assert.deepEqual(await f.bus.publishReview(pr, nextHead, transactionId, port), { status: "stale" });
  f.state = { ...prState, headSha: nextHead };
  loseResult = false;
  assert.deepEqual(await f.bus.publishReview(pr, nextHead, registration.transactionId, port), { status: "published", receipt: { reviewId: 11 } });
  assert.notEqual(published[0].key, published[1].key);
});

test("execution can publish first and satisfies the later unmatched review while only proven absence permits retry", async (context) => {
  const f = fixture(context);
  let attempts = 0;
  let originalKey: string | undefined;
  const port: ReviewPort = {
    async reconcile(claim) {
      assert.equal(claim.reviewKey, originalKey);
      return "absent";
    },
    async publish(claim) {
      assert.equal(claim.transactionId, "execution-transaction");
      if (++attempts === 1) {
        originalKey = claim.reviewKey;
        throw new Error("failed before publication");
      }
      assert.equal(claim.reviewKey, originalKey);
      return { reviewId: 42 };
    },
  };
  await assert.rejects(f.bus.publishReview(pr, head, "execution-transaction", port), /before publication/);
  assert.deepEqual(await f.bus.publishReview(pr, head, "other-transaction", port), { status: "published", receipt: { reviewId: 42 } });
  f.events.push(event(1, pr, { headSha: head }));
  await f.consume();
  assert.equal(f.routes.length, 0);
  assert.equal(attempts, 2);
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_routes"), [{ status: "complete" }]);
});

test("issue status webhooks share the creation revision and route only when the live stage changes", async (context) => {
  for (const [first, second] of [["status_changed", "opened"], ["opened", "status_changed"]]) {
    await context.test(`${first} before ${second}`, async (child) => {
      const f = fixture(child);
      f.state = { ...issueState, labels: ["type:tooling"], stage: "draft" };
      const deliver = async (action: string, updatedAt = time) => {
        const sequence = f.events.length + 1;
        const payload = Buffer.from(JSON.stringify({ action, repository: { id: repo.id, full_name: repo.fullName },
          issue: { number: issue.object.number, updated_at: updatedAt } }));
        const pointer = normalizePointer(payload, `delivery-${sequence}`, "issues", updatedAt);
        assert.ok(pointer);
        f.events.push({ ...pointer, sequence });
        await f.consume();
      };
      const readRevision = () => readRows(f.database, "SELECT revision FROM event_issue_snapshots");
      const readRoutes = () => readRows(f.database, "SELECT eventKey FROM event_routes ORDER BY rowid");
      const readInbox = () => readRows(f.database, "SELECT json_extract(event, '$.eventKey') AS eventKey FROM event_inbox ORDER BY sequence");
      const creationKey = stableKey(repo.id, "issue", issue.object.number, "issue-state", 1);
      for (const [index, action] of [first, second, "labeled"].entries()) {
        await deliver(action);
        assert.deepEqual(readRevision(), [{ revision: 1 }]);
        assert.deepEqual(readRoutes(), [{ eventKey: creationKey }]);
        assert.deepEqual(readInbox(), Array.from({ length: index + 1 }, () => ({ eventKey: creationKey })));
      }
      assert.deepEqual(f.routes.map(({ event }) => event.action), [first]);

      f.state = { ...issueState, labels: ["type:tooling"], stage: "ready", updatedAt: later };
      await deliver("status_changed", later);
      const stageKey = stableKey(repo.id, "issue", issue.object.number, "issue-state", 2);
      const expectedRoutes = [{ eventKey: creationKey }, { eventKey: stageKey }];
      assert.deepEqual(readRevision(), [{ revision: 2 }]);
      assert.deepEqual(readRoutes(), expectedRoutes);
      assert.deepEqual(f.routes.map(({ event, decision, envelope }) => [event.action, decision.action, envelope?.action]),
        [[first, "NOTIFY", undefined], ["status_changed", "EXEC", "EXEC"]]);

      const repeatedAt = "2026-01-03T00:00:00Z";
      f.state = { ...issueState, labels: ["type:tooling"], stage: "ready", updatedAt: repeatedAt };
      await deliver("status_changed", repeatedAt);
      assert.deepEqual(readRevision(), [{ revision: 2 }]);
      assert.deepEqual(readRoutes(), expectedRoutes);
      assert.deepEqual(readInbox().map(({ eventKey }) => eventKey), [creationKey, creationKey, creationKey, stageKey, stageKey]);
      assert.equal(f.routes.length, 2);
    });
  }
});

test("a status webhook gives snapshot subscribers first chance to receive a verified stage change", async (context) => {
  const snapshotFilter = { event: "issue_snapshot", actions: ["changed"] };
  const webhookFilter = { event: "issues", actions: ["status_changed"] };
  const cases = [
    { name: "snapshot only", filters: [snapshotFilter], expectedDelivery: snapshotFilter },
    { name: "both filters", filters: [snapshotFilter, webhookFilter], expectedDelivery: webhookFilter },
    { name: "no subscription", filters: [], expectedDelivery: null },
  ];
  for (const { name, filters, expectedDelivery } of cases) {
    await context.test(name, async (child) => {
      const f = fixture(child);
      f.state = { ...issueState, stage: "draft", labels: ["type:tooling"] };
      f.bus.watchIssue(issue);
      await f.bus.processOnce();
      if (filters.length) f.bus.subscribe(sub(issue, { eventActions: filters }));
      await f.bus.processOnce();
      assert.equal(f.deliveries.length, 0);
      assert.equal(f.routes.length, 0);

      f.state = { ...issueState, stage: "ready", labels: ["type:tooling"], updatedAt: later };
      f.events.push(event(1, issue, { action: "status_changed", updatedAt: later }));
      await f.consume();
      const assertStageChange = () => {
        assert.deepEqual(f.deliveries.map(({ name, action, pointer }) => [name, action, pointer.event, pointer.action]),
          expectedDelivery ? [[expectedDelivery.event, expectedDelivery.actions[0], expectedDelivery.event, expectedDelivery.actions[0]]] : []);
        assert.deepEqual(f.routes.map(({ envelope }) => envelope?.action), expectedDelivery ? [] : ["EXEC"]);
      };
      assertStageChange();
      for (const delivery of f.deliveries) f.bus.ackDelivery(delivery);
      f.advance();
      await f.bus.processOnce();
      await f.bus.processOnce();
      assertStageChange();
      assert.equal(readRows(f.database, "SELECT eventKey FROM event_deliveries").length, expectedDelivery ? 1 : 0);
      assert.equal(readRows(f.database, "SELECT eventKey FROM event_routes").length, expectedDelivery ? 0 : 1);
    });
  }
});

test("issue field webhooks and polling share one stage revision", async (context) => {
  const changes = [
    { action: "field_added", before: null, after: "ready", route: "EXEC" },
    { action: "field_updated", before: "draft", after: "ready", route: "EXEC" },
    { action: "field_removed", before: "ready", after: null, route: "CONSULT" },
  ];
  const snapshotFilter = { event: "issue_snapshot", actions: ["changed"] };
  const updatedAt = new Date(Date.parse(time) + 1_000).toISOString();
  const eventKey = stableKey(repo.id, "issue", issue.object.number, "issue-state", 2);
  for (const { action, before, after, route } of changes) {
    const webhookFilter = { event: "issues", actions: [action] };
    const subscriptions = [
      { name: "unsubscribed", filters: [] },
      { name: "snapshot only", filters: [snapshotFilter] },
      { name: "both filters", filters: [snapshotFilter, webhookFilter] },
    ];
    for (const order of ["webhook-first", "poll-first"]) {
      for (const { name, filters } of subscriptions) {
        await context.test(`${action}, ${order}, ${name}`, async (child) => {
          const f = fixture(child);
          const readSnapshot = () => readRows(f.database,
            "SELECT revision, json_extract(value, '$.stage') AS stage FROM event_issue_snapshots");
          f.state = { ...issueState, stage: before, labels: ["type:tooling"] };
          f.bus.watchIssue(issue);
          await f.bus.processOnce();
          assert.deepEqual(readSnapshot(), [{ revision: 1, stage: before }]);
          if (filters.length) f.bus.subscribe(sub(issue, { eventActions: filters }));
          await f.bus.processOnce();
          assert.deepEqual(f.routes, []);
          assert.deepEqual(f.deliveries, []);

          f.state = { ...issueState, stage: after, labels: ["type:tooling"], updatedAt };
          const poll = async () => {
            f.advance();
            await f.bus.processOnce();
            await f.bus.processOnce();
          };
          const webhook = async () => {
            const payload = Buffer.from(JSON.stringify({ action, repository: { id: repo.id, full_name: repo.fullName },
              issue: { number: issue.object.number, updated_at: updatedAt } }));
            const pointer = normalizePointer(payload, "delivery-1", "issues", updatedAt);
            assert.ok(pointer);
            f.events.push({ ...pointer, sequence: 1 });
            await f.consume();
          };
          const first = order === "webhook-first" ? webhookFilter : snapshotFilter;
          const delivery = order === "webhook-first" && filters.includes(webhookFilter) ? webhookFilter : snapshotFilter;
          const stageKey = after ?? f.workflows.get(repo.fullName)!.issue.emptyStageKey;
          const assertOutcome = () => {
            assert.deepEqual(readSnapshot(), [{ revision: 2, stage: after }]);
            assert.deepEqual(f.routes.map(({ event, envelope }) => {
              assert.ok(envelope && "issueStage" in envelope.route);
              return [event.name, event.action, event.eventKey, envelope.action, envelope.route.issueStage];
            }), filters.length ? [] : [[first.event, first.actions[0], eventKey, route, stageKey]]);
            assert.deepEqual(f.deliveries.map(({ name, action, pointer, eventKey }) => [name, action, pointer.event, pointer.action, eventKey]),
              filters.length ? [[delivery.event, delivery.actions[0], delivery.event, delivery.actions[0], eventKey]] : []);
          };
          await (order === "webhook-first" ? webhook() : poll());
          assertOutcome();
          for (const delivery of f.deliveries) f.bus.ackDelivery(delivery);
          await (order === "webhook-first" ? poll() : webhook());
          assertOutcome();
          assert.deepEqual(readRows(f.database, "SELECT eventKey, status FROM event_routes"),
            filters.length ? [] : [{ eventKey, status: "complete" }]);
          assert.deepEqual(readRows(f.database, "SELECT eventKey FROM event_deliveries"), filters.length ? [{ eventKey }] : []);
          assert.deepEqual(readRows(f.database, `SELECT sequence, status, json_extract(event, '$.eventKey') AS eventKey
            FROM event_inbox ORDER BY position`), (order === "webhook-first" ? [1] : [null, 1])
            .map((sequence) => ({ sequence, status: "processed", eventKey })));
        });
      }
    }
  }
});

test("a field webhook and a close observation share one dispatch for the close revision", async (context) => {
  const orders = [
    ["poll", "field_removed", "closed"],
    ["field_removed", "closed", "poll"],
    ["closed", "field_removed", "poll"],
  ];
  for (const order of orders) {
    await context.test(order.join(" then "), async (child) => {
      const f = fixture(child);
      const open: IssueState = { ...issueState, stage: "ready", labels: ["type:tooling"] };
      f.state = open;
      f.bus.watchIssue(issue);
      await f.bus.processOnce();
      const closedAt = later;
      const closeKey = stableKey(repo.id, "issue", issue.object.number, "issue-close", closedAt);
      f.state = { ...open, state: "closed", closedAt, stage: null, updatedAt: closedAt };
      for (const action of order) {
        if (action === "poll") {
          f.advance();
          await f.bus.processOnce();
          f.reopen();
          await f.bus.processOnce();
        } else {
          f.events.push(event(f.events.length + 1, issue, { action, updatedAt: closedAt }));
          await f.consume();
        }
        assert.deepEqual(f.routes.map(({ envelope, event }) => [envelope?.action, event.eventKey]), [["CONSULT", closeKey]]);
        assert.deepEqual(readRows(f.database, "SELECT revision, close_revision FROM event_issue_snapshots"),
          [{ revision: 2, close_revision: 2 }]);
      }
      assert.deepEqual(readRows(f.database, "SELECT eventKey, status FROM event_routes"), [{ eventKey: closeKey, status: "complete" }]);
      const inbox = readRows(f.database, "SELECT json_extract(event, '$.eventKey') AS eventKey FROM event_inbox");
      assert.deepEqual(inbox, Array.from({ length: order[0] === "poll" ? 3 : 2 }, () => ({ eventKey: closeKey })));
    });
  }
});

test("snapshot subscribers receive post-close field revisions and the next close cycle", async (context) => {
  const f = fixture(context);
  const open: IssueState = { ...issueState, stage: "ready", labels: ["type:tooling"] };
  f.state = open;
  f.bus.watchIssue(issue);
  await f.bus.processOnce();
  f.bus.subscribe(sub(issue, { eventActions: [{ event: "issue_snapshot", actions: ["changed"] }] }));
  const closedAt = later;
  const reopenedAt = "2026-01-04T00:00:00Z";
  const closedAgainAt = "2026-01-05T00:00:00Z";
  const issueKey = (kind: string, value: string | number) => stableKey(repo.id, "issue", issue.object.number, kind, value);
  const transitions = [
    { action: "closed", state: { ...open, state: "closed", closedAt, updatedAt: closedAt },
      closeRevision: 2, key: issueKey("issue-close", closedAt) },
    { action: "field_removed", state: { ...open, state: "closed", closedAt, stage: null, updatedAt: "2026-01-03T00:00:00Z" },
      closeRevision: 2, key: issueKey("issue-state", 3) },
    { action: "reopened", state: { ...open, closedAt: null, updatedAt: reopenedAt },
      closeRevision: null, key: issueKey("issue-state", 4) },
    { action: "closed", state: { ...open, state: "closed", closedAt: closedAgainAt, updatedAt: closedAgainAt },
      closeRevision: 5, key: issueKey("issue-close", closedAgainAt) },
  ] as const;
  for (const [index, { action, state, closeRevision, key }] of transitions.entries()) {
    f.state = state;
    f.events.push(event(index + 1, issue, { action, updatedAt: state.updatedAt }));
    await f.consume();
    assert.equal(f.deliveries.length, index + 1);
    const delivery = f.deliveries[index];
    assert.deepEqual([delivery.name, delivery.action, delivery.eventKey, delivery.state], ["issue_snapshot", "changed", key, state]);
    assert.deepEqual(readRows(f.database, "SELECT revision, close_revision FROM event_issue_snapshots"),
      [{ revision: index + 2, close_revision: closeRevision }]);
    f.bus.ackDelivery(delivery);
    if (action === "closed") f.reopen();
  }
  assert.deepEqual(f.routes, []);
  assert.deepEqual(readRows(f.database, "SELECT eventKey FROM event_deliveries ORDER BY ordering"),
    transitions.map(({ key }) => ({ eventKey: key })));
});

test("a delayed close keeps the original close and the newly observed field revision independent", async (context) => {
  const snapshotFilter = { event: "issue_snapshot", actions: ["changed"] };
  const webhookFilter = { event: "issues", actions: ["closed"] };
  const closedAt = later;
  const updatedAt = "2026-01-03T00:00:00Z";
  const closeKey = stableKey(repo.id, "issue", issue.object.number, "issue-close", closedAt);
  const fieldKey = stableKey(repo.id, "issue", issue.object.number, "issue-state", 3);
  const closedDelivery = ["issue_snapshot", "changed", closeKey, "ready"];
  const fieldDelivery = ["issue_snapshot", "changed", fieldKey, null];
  for (const mode of ["snapshot subscriber", "dual subscriber", "replay", "unsubscribed"]) {
    await context.test(mode, async (child) => {
      const f = fixture(child);
      const open: IssueState = { ...issueState, stage: "ready", labels: ["type:tooling"] };
      const closed: IssueState = { ...open, state: "closed", closedAt, updatedAt: closedAt };
      const subscription = sub(issue, { eventActions: mode === "dual subscriber" ? [snapshotFilter, webhookFilter] : [snapshotFilter] });
      const readDeliveries = () => f.deliveries.map(({ name, action, eventKey, state }) => {
        assert.equal(state.kind, "issue");
        return [name, action, eventKey, state.stage];
      });
      f.state = open;
      f.bus.watchIssue(issue);
      await f.bus.processOnce();
      const receipt = mode === "unsubscribed" ? null : f.bus.subscribe(subscription);
      f.state = closed;
      f.advance();
      await f.bus.processOnce();
      await f.bus.processOnce();
      assert.deepEqual(readDeliveries(), receipt ? [closedDelivery] : []);
      if (receipt) f.bus.ackDelivery(f.deliveries[0]);
      else assert.deepEqual(readRows(f.database, "SELECT eventKey, action FROM event_routes"), [{ eventKey: closeKey, action: "EXEC" }]);
      if (mode === "replay" && receipt) {
        f.bus.unsubscribe({ ...subscription, ...receipt, requestId: "stop", reason: "finished", evidenceRef: "close receipt" });
      }

      f.state = { ...closed, stage: null, updatedAt };
      f.events.push(event(1, issue, { action: "closed", updatedAt: closedAt }));
      await f.consume();
      const liveSubscribed = mode === "snapshot subscriber" || mode === "dual subscriber";
      assert.deepEqual(readDeliveries(), liveSubscribed ? [closedDelivery, fieldDelivery] : receipt ? [closedDelivery] : []);
      if (liveSubscribed) f.bus.ackDelivery(f.deliveries[1]);
      assert.deepEqual(readRows(f.database, `SELECT json_extract(event, '$.eventKey') AS webhookKey,
        json_extract(event, '$.snapshotEvent.eventKey') AS snapshotKey, json_extract(event, '$.snapshotIndependent') AS independent
        FROM event_inbox WHERE sequence = 1`), [{ webhookKey: closeKey, snapshotKey: fieldKey, independent: 1 }]);

      if (mode === "replay") {
        f.reopen();
        assert.equal(f.bus.subscribe({ ...subscription, requestId: "resume" }).activationSequence, 1);
        await f.bus.processOnce();
        assert.deepEqual(readDeliveries(), [closedDelivery, fieldDelivery]);
        f.bus.ackDelivery(f.deliveries[1]);
      }
      f.events.push(event(2, issue, { action: "field_removed", updatedAt }));
      await f.consume();
      assert.deepEqual(readDeliveries(), receipt ? [closedDelivery, fieldDelivery] : []);
      assert.deepEqual(readRows(f.database, "SELECT revision, close_revision FROM event_issue_snapshots"), [{ revision: 3, close_revision: 2 }]);
      const routes = readRows(f.database, "SELECT eventKey, action FROM event_routes ORDER BY rowid");
      assert.deepEqual(routes, liveSubscribed ? [] : [
        ...(!receipt ? [{ eventKey: closeKey, action: "EXEC" }] : []), { eventKey: fieldKey, action: "CONSULT" },
      ]);
      assert.deepEqual(f.routes.map(({ event, pointer, envelope }) => [event.eventKey, pointer.event, envelope?.action]),
        liveSubscribed ? [] : [[fieldKey, "issue_snapshot", "CONSULT"]]);

      if (mode === "unsubscribed") {
        const closeOwner = stableKey("transaction", closeKey);
        const fieldOwner = stableKey("transaction", fieldKey);
        f.bus.subscribe(sub(issue, { transactionId: closeOwner, eventActions: [snapshotFilter] }));
        f.bus.subscribe(sub(issue, { transactionId: fieldOwner, eventActions: [snapshotFilter] }));
        await f.bus.processOnce();
        assert.deepEqual(readDeliveries(), [fieldDelivery]);
        assert.equal(f.deliveries[0].transactionId, closeOwner);
        f.bus.ackDelivery(f.deliveries[0]);
        assert.equal(f.bus.store.wasDelivered(closeKey), false);

        f.bus.subscribe(sub(issue, { eventActions: [webhookFilter, snapshotFilter] }));
        await f.bus.processOnce();
        assert.deepEqual(readDeliveries(), [fieldDelivery, ["issues", "closed", closeKey, null]]);
        f.bus.ackDelivery(f.deliveries[1]);
        await f.bus.processOnce();
        assert.deepEqual(readDeliveries(), [fieldDelivery, ["issues", "closed", closeKey, null], fieldDelivery]);
      }
    });
  }
});

test("a delayed close with an unrouted baseline records both independent routes", async (context) => {
  const f = fixture(context);
  const closed: IssueState = { ...issueState, state: "closed", closedAt: time, stage: "ready", labels: ["type:tooling"] };
  f.state = closed;
  f.bus.watchIssue(issue);
  await f.bus.processOnce();
  f.state = { ...closed, stage: null, updatedAt: later };
  f.events.push(event(1, issue, { action: "closed", updatedAt: time }));
  await f.consume();

  const closeKey = stableKey(repo.id, "issue", issue.object.number, "issue-close", time);
  const fieldKey = stableKey(repo.id, "issue", issue.object.number, "issue-state", 2);
  const snapshotDeliveryId = stableKey("snapshot", repo.id, issue.object.number, 2);
  assert.deepEqual(f.routes.map(({ event, pointer }) => [event.eventKey, event.deliveryId, pointer.deliveryId]), [
    [closeKey, "delivery-1", "delivery-1"], [fieldKey, snapshotDeliveryId, snapshotDeliveryId],
  ]);
  assert.deepEqual(readRows(f.database, "SELECT key FROM bucket_entry_outbox ORDER BY rowid"),
    ["delivery-1", snapshotDeliveryId].map((deliveryId) => ({ key: stableKey("bucket-entry", `route:${deliveryId}`) })));
});

test("legacy issue snapshots backfill close revisions and preserve them across later field updates", async (context) => {
  const f = fixture(context);
  const otherIssue = { ...issue, object: { kind: "issue", number: 13 } } as const;
  const open: IssueState = { ...issueState, stage: "ready", labels: ["type:tooling"] };
  f.state = open;
  f.bus.watchIssue(otherIssue);
  await f.bus.processOnce();
  const closed: IssueState = { ...open, state: "closed", closedAt: time };
  f.state = closed;
  f.bus.watchIssue(issue);
  await f.bus.processOnce();
  f.bus.store.db.exec("ALTER TABLE event_issue_snapshots DROP COLUMN close_revision");
  const readSnapshots = () => readRows(f.database, "SELECT * FROM event_issue_snapshots ORDER BY number");
  const [legacyClosed, legacyOpen] = readSnapshots();
  assert.equal(Object.hasOwn(legacyClosed, "close_revision"), false);

  const migrated = [{ ...legacyClosed, close_revision: 1 }, { ...legacyOpen, close_revision: null }];
  f.reopen();
  assert.deepEqual(readSnapshots(), migrated);
  f.reopen();
  assert.deepEqual(readSnapshots(), migrated);

  f.bus.subscribe(sub(issue, { eventActions: [{ event: "issue_snapshot", actions: ["changed"] }] }));
  f.state = { ...closed, stage: null, updatedAt: later };
  f.events.push(event(1, issue, { action: "field_removed", updatedAt: later }));
  await f.consume();
  const key = stableKey(repo.id, "issue", issue.object.number, "issue-state", 2);
  assert.deepEqual(f.deliveries.map(({ name, eventKey, state }) => [name, eventKey, state]),
    [["issue_snapshot", key, { ...closed, stage: null, updatedAt: later }]]);
  f.bus.ackDelivery(f.deliveries[0]);
  const changed = readSnapshots();
  assert.deepEqual(changed.map(({ revision, close_revision }) => [revision, close_revision]), [[2, 1], [1, null]]);
  f.reopen();
  assert.deepEqual(readSnapshots(), changed);
  assert.deepEqual(f.routes, []);
});

test("a reopen reaches snapshot-only subscribers and keeps the webhook identity for a dual subscriber", async (context) => {
  const f = fixture(context);
  f.state = { ...issueState, state: "closed", closedAt: time, stage: "ready", labels: ["type:tooling"] };
  f.bus.watchIssue(issue);
  await f.bus.processOnce();
  const snapshotFilter = { event: "issue_snapshot", actions: ["changed"] };
  f.bus.subscribe(sub(issue, { eventActions: [snapshotFilter, { event: "issues", actions: ["reopened"] }] }));
  f.bus.subscribe(sub(issue, { transactionId: "snapshot-transaction", eventActions: [snapshotFilter] }));
  await f.bus.processOnce();

  f.state = { ...issueState, closedAt: null, stage: "ready", labels: ["type:tooling"], updatedAt: later };
  f.events.push(event(1, issue, { action: "reopened", updatedAt: later }));
  await f.consume();
  assert.deepEqual(f.deliveries.map(({ transactionId, name, action, eventKey }) => [transactionId, name, action, eventKey]), [
    ["execution-transaction", "issues", "reopened", stableKey(repo.id, "issue", issue.object.number, "issue-reopen", later)],
    ["snapshot-transaction", "issue_snapshot", "changed", stableKey(repo.id, "issue", issue.object.number, "issue-state", 2)],
  ]);
  assert.equal(readRows(f.database, "SELECT eventKey FROM event_deliveries").length, 2);
  assert.equal(f.routes.length, 0);
});

test("acknowledged issue snapshots absorb webhook redeliveries across restart", async (context) => {
  for (const action of ["status_changed", "closed", "reopened"]) {
    await context.test(action, async (child) => {
      const f = fixture(child);
      const open: IssueState = { ...issueState, stage: "draft", labels: ["type:tooling"], closedAt: null };
      f.state = action === "reopened" ? { ...open, state: "closed", closedAt: time } : open;
      f.bus.watchIssue(issue);
      await f.bus.processOnce();
      f.bus.subscribe(sub(issue, { eventActions: [{ event: "issue_snapshot", actions: ["changed"] }] }));
      f.state = { ...open, stage: "ready", updatedAt: later,
        ...(action === "closed" ? { state: "closed", closedAt: later } : {}) };
      f.events.push(event(1, issue, { action, updatedAt: later }));
      await f.consume();
      assert.deepEqual(f.deliveries.map(({ name, action }) => [name, action]), [["issue_snapshot", "changed"]]);
      f.bus.ackDelivery(f.deliveries[0]);
      f.reopen();

      f.events.push(event(2, issue, { action, updatedAt: later }));
      await f.consume();
      f.advance();
      await f.bus.processOnce();
      await f.bus.processOnce();
      assert.equal(f.deliveries.length, 1);
      assert.equal(readRows(f.database, "SELECT eventKey FROM event_deliveries").length, 1);
      assert.deepEqual(readRows(f.database, "SELECT eventKey FROM event_routes"), []);
      assert.deepEqual(f.routes, []);
      assert.deepEqual(readRows(f.database, `SELECT match_outcome, json_type(event, '$.snapshotEvent') AS snapshot
        FROM event_inbox ORDER BY sequence`), [
        { match_outcome: "subscribed", snapshot: "object" }, { match_outcome: "already_delivered", snapshot: null },
      ]);

      if (action === "reopened") {
        const closedAt = "2026-01-03T00:00:00Z";
        const reopenedAt = "2026-01-04T00:00:00Z";
        f.state = { ...open, stage: "ready", state: "closed", closedAt, updatedAt: closedAt };
        f.events.push(event(3, issue, { action: "closed", updatedAt: closedAt }));
        await f.consume();
        assert.equal(f.deliveries.length, 2);
        f.bus.ackDelivery(f.deliveries[1]);
        f.state = { ...open, stage: "ready", updatedAt: reopenedAt };
        f.events.push(event(4, issue, { action: "reopened", updatedAt: reopenedAt }));
        await f.consume();
        assert.deepEqual(f.deliveries.map(({ name, action, eventKey }) => [name, action, eventKey]), [
          ["issue_snapshot", "changed", stableKey(repo.id, "issue", issue.object.number, "issue-state", 2)],
          ["issue_snapshot", "changed", stableKey(repo.id, "issue", issue.object.number, "issue-close", closedAt)],
          ["issue_snapshot", "changed", stableKey(repo.id, "issue", issue.object.number, "issue-state", 4)],
        ]);
        assert.deepEqual(readRows(f.database, "SELECT revision FROM event_issue_snapshots"), [{ revision: 4 }]);
        assert.deepEqual(readRows(f.database, "SELECT eventKey FROM event_routes"), []);
        assert.deepEqual(f.routes, []);
      }
    });
  }
});

test("explicit replay matches a verified stage change before and after processing", async (context) => {
  const snapshotFilter = { event: "issue_snapshot", actions: ["changed"] };
  const webhookFilter = { event: "issues", actions: ["status_changed"] };
  for (const timing of ["before", "after"]) {
    for (const dual of [false, true]) {
      await context.test(`${timing} processing, ${dual ? "both filters" : "snapshot filter"}`, async (child) => {
        const f = fixture(child);
        f.state = { ...issueState, stage: "draft", labels: ["type:tooling"] };
        f.bus.watchIssue(issue);
        await f.bus.processOnce();
        f.state = { ...issueState, stage: "ready", labels: ["type:tooling"], updatedAt: later };
        f.events.push(event(1, issue, { action: "status_changed", updatedAt: later }));
        await f.bus.pullOnce(0);
        if (timing === "after") {
          await f.bus.processOnce();
          f.reopen();
        }
        const receipt = f.bus.subscribe(sub(issue, { replayAfter: 0, eventActions: dual ? [snapshotFilter, webhookFilter] : [snapshotFilter] }));
        assert.equal(receipt.activationSequence, 1);
        await f.bus.processOnce();
        assert.deepEqual(readRows(f.database, "SELECT activationSequence, replayAfter, replayPending FROM event_subscriptions"),
          [{ activationSequence: 1, replayAfter: 0, replayPending: 0 }]);
        const expected = dual ? ["issues", "status_changed"] : ["issue_snapshot", "changed"];
        assert.deepEqual(f.deliveries.map(({ name, action, pointer }) => [name, action, pointer.event, pointer.action]),
          [[...expected, ...expected]]);
        const rows = readRows(f.database, "SELECT payload FROM event_deliveries");
        assert.equal(rows.length, 1);
        assert.equal(Object.hasOwn(f.deliveries[0], "snapshotEvent"), false);
        assert.equal(Object.hasOwn(JSON.parse(rows[0].payload as string), "snapshotEvent"), false);
      });
    }
  }
});

test("a routed reopen never replays its own snapshot and dual subscribers prefer the distinct webhook key", async (context) => {
  const f = fixture(context);
  const ready: IssueState = { ...issueState, stage: "ready", labels: ["type:tooling"], closedAt: null };
  f.state = { ...ready, state: "closed", closedAt: time };
  f.bus.watchIssue(issue);
  await f.bus.processOnce();
  f.state = { ...ready, updatedAt: later };
  f.events.push(event(1, issue, { action: "reopened", updatedAt: later }));
  await f.consume();
  assert.deepEqual(f.routes.map(({ envelope }) => envelope?.action), ["EXEC"]);
  const origin = f.routes[0].envelope!.transactionId;
  const snapshotFilter = { event: "issue_snapshot", actions: ["changed"] };
  f.bus.subscribe(sub(issue, { transactionId: origin, eventActions: [snapshotFilter] }));
  f.bus.subscribe(sub(issue, { transactionId: "snapshot-transaction", eventActions: [snapshotFilter] }));
  f.bus.subscribe(sub(issue, { eventActions: [snapshotFilter, { event: "issues", actions: ["reopened"] }] }));
  await f.bus.processOnce();
  const byTransaction = new Map(f.deliveries.map(({ transactionId, name, action, eventKey }) => [transactionId, [name, action, eventKey]]));
  assert.deepEqual(byTransaction, new Map([
    ["snapshot-transaction", ["issue_snapshot", "changed", stableKey(repo.id, "issue", issue.object.number, "issue-state", 2)]],
    ["execution-transaction", ["issues", "reopened", stableKey(repo.id, "issue", issue.object.number, "issue-reopen", later)]],
  ]));
  assert.equal(f.deliveries.length, 2);
  assert.equal(readRows(f.database, "SELECT eventKey FROM event_deliveries").length, 2);
});

test("reopen routing uses the receipt for the exact webhook across restart", async (context) => {
  for (const scenario of ["delayed duplicate", "second reopen"]) {
    await context.test(scenario, async (child) => {
      const f = fixture(child);
      const open: IssueState = { ...issueState, stage: "ready", labels: ["type:tooling"], closedAt: null };
      f.state = { ...open, state: "closed", closedAt: time };
      f.bus.watchIssue(issue);
      await f.bus.processOnce();
      const subscription = sub(issue, { eventActions: [{ event: "issue_snapshot", actions: ["changed"] }] });
      const receipt = f.bus.subscribe(subscription);
      await f.bus.processOnce();
      f.state = { ...open, ...(scenario === "delayed duplicate" ? { stage: "draft" } : {}), updatedAt: later };
      f.events.push(event(1, issue, { action: "reopened", updatedAt: later }));
      await f.consume();
      const snapshotKey = stableKey(repo.id, "issue", issue.object.number, "issue-state", 2);
      assert.deepEqual(f.deliveries.map(({ name, eventKey }) => [name, eventKey]), [["issue_snapshot", snapshotKey]]);
      assert.equal(f.routes.length, 0);
      f.bus.ackDelivery(f.deliveries[0]);
      f.bus.unsubscribe({ ...subscription, ...receipt, requestId: "stop", reason: "done", evidenceRef: "receipt" });
      f.reopen();

      const at = "2026-01-03T00:00:00Z";
      const next = "2026-01-04T00:00:00Z";
      if (scenario === "delayed duplicate") {
        f.state = { ...open, updatedAt: at };
        f.events.push(event(2, issue, { action: "status_changed", updatedAt: at }));
        await f.consume();
        assert.deepEqual(readRows(f.database, "SELECT revision FROM event_issue_snapshots"), [{ revision: 3 }]);
        assert.deepEqual(f.routes.map(({ event, decision }) => [event.action, decision.action]), [["status_changed", "EXEC"]]);
        f.events.push(event(3, issue, { action: "reopened", updatedAt: later }));
      } else {
        f.state = { ...open, updatedAt: next };
        f.events.push(event(2, issue, { action: "closed", updatedAt: at }),
          event(3, issue, { action: "reopened", updatedAt: next }));
      }
      await f.consume();
      assert.deepEqual(f.routes.map(({ event, decision }) => [event.action, decision.action]),
        [[scenario === "delayed duplicate" ? "status_changed" : "reopened", "EXEC"]]);
      assert.deepEqual(readRows(f.database, "SELECT status, match_outcome FROM event_inbox ORDER BY sequence"), [
        { status: "processed", match_outcome: "subscribed" },
        scenario === "delayed duplicate" ? { status: "processed", match_outcome: "unsubscribed" } : { status: "stale", match_outcome: "stale" },
        { status: "processed", match_outcome: scenario === "delayed duplicate" ? "already_delivered" : "unsubscribed" },
      ]);
      assert.deepEqual(readRows(f.database, "SELECT eventKey FROM event_deliveries"), [{ eventKey: snapshotKey }]);
      assert.equal(readRows(f.database, "SELECT eventKey FROM event_routes").length, 1);
    });
  }
});

test("separate replay filters share one reopen delivery per transaction and support legacy inbox rows", async (context) => {
  const snapshotFilter = { event: "issue_snapshot", actions: ["changed"] };
  const webhookFilter = { event: "issues", actions: ["reopened"] };
  for (const [scenario, filters] of [
    ["snapshot filter first", [snapshotFilter, webhookFilter]],
    ["webhook filter first", [webhookFilter, snapshotFilter]],
    ["legacy inbox row", [webhookFilter]],
  ] as const) {
    await context.test(scenario, async (child) => {
      const f = fixture(child);
      const open: IssueState = { ...issueState, stage: "ready", labels: ["type:tooling"], closedAt: null };
      f.state = { ...open, state: "closed", closedAt: time };
      f.bus.watchIssue(issue);
      await f.bus.processOnce();
      f.state = { ...open, updatedAt: later };
      f.events.push(event(1, issue, { action: "reopened", updatedAt: later }));
      await f.consume();
      const snapshotField = "SELECT json_type(event, '$.snapshotEvent') AS snapshot FROM event_inbox WHERE sequence = 1";
      assert.deepEqual(readRows(f.database, snapshotField), [{ snapshot: "object" }]);
      if (scenario === "legacy inbox row") {
        const writer = new DatabaseSync(f.database);
        try { writer.exec("UPDATE event_inbox SET event = json_remove(event, '$.snapshotEvent') WHERE sequence = 1"); }
        finally { writer.close(); }
        assert.deepEqual(readRows(f.database, snapshotField), [{ snapshot: null }]);
        f.reopen();
      }
      for (const filter of filters) {
        f.bus.subscribe(sub(issue, { requestId: `replay-${filter.event}`, eventActions: [filter] }));
      }
      await f.bus.processOnce();
      const [{ event: name, actions: [action] }] = filters;
      const expectedKey = name === "issue_snapshot" ? stableKey(repo.id, "issue", issue.object.number, "issue-state", 2) :
        stableKey(repo.id, "issue", issue.object.number, "issue-reopen", later);
      assert.deepEqual(f.deliveries.map((delivery) => [delivery.name, delivery.action, delivery.eventKey]), [[name, action, expectedKey]]);
      const rows = readRows(f.database, "SELECT transactionId, eventKey, payload FROM event_deliveries");
      assert.deepEqual(rows.map(({ transactionId, eventKey }) => ({ transactionId, eventKey })),
        [{ transactionId: "execution-transaction", eventKey: expectedKey }]);
      assert.equal(Object.hasOwn(JSON.parse(rows[0].payload as string), "snapshotEvent"), false);
      assert.equal(Object.hasOwn(f.deliveries[0], "snapshotEvent"), false);
      assert.deepEqual(f.pending, []);
    });
  }
});

test("a transaction that acknowledged a reopen snapshot skips a webhook redelivered in a later row", async (context) => {
  for (const mode of ["live", "replay"] as const) {
    await context.test(mode, async (child) => {
      const f = fixture(child);
      const open: IssueState = { ...issueState, stage: "ready", labels: ["type:tooling"], closedAt: null };
      f.state = { ...open, state: "closed", closedAt: time };
      f.bus.watchIssue(issue);
      await f.bus.processOnce();
      f.bus.subscribe(sub(issue, { eventActions: [{ event: "issue_snapshot", actions: ["changed"] }] }));
      await f.bus.processOnce();
      f.state = { ...open, updatedAt: later };
      f.events.push(event(1, issue, { action: "reopened", updatedAt: later }));
      await f.consume();
      const snapshotKey = stableKey(repo.id, "issue", issue.object.number, "issue-state", 2);
      assert.deepEqual(f.deliveries.map(({ name, eventKey }) => ({ name, eventKey })),
        [{ name: "issue_snapshot", eventKey: snapshotKey }]);
      f.bus.ackDelivery(f.deliveries[0]);
      f.reopen();

      const webhook = sub(issue, { requestId: "webhook-filter", replayAfter: 1,
        eventActions: [{ event: "issues", actions: ["reopened"] }] });
      if (mode === "live") f.bus.subscribe(webhook);
      f.events.push(event(2, issue, { action: "reopened", updatedAt: later }));
      await f.consume();
      if (mode === "replay") {
        assert.equal(f.bus.subscribe(webhook).activationSequence, 2);
        await f.bus.processOnce();
      }

      assert.deepEqual(readRows(f.database, `SELECT sequence, match_outcome, json_type(event, '$.snapshotEvent') AS snapshot
        FROM event_inbox ORDER BY sequence`), [
        { sequence: 1, match_outcome: "subscribed", snapshot: "object" },
        { sequence: 2, match_outcome: "already_delivered", snapshot: null },
      ]);
      assert.deepEqual(readRows(f.database, `SELECT transactionId, eventKey, receipt IS NOT NULL AS acknowledged FROM event_deliveries`),
        [{ transactionId: webhook.transactionId, eventKey: snapshotKey, acknowledged: 1 }]);
      assert.equal(f.deliveries.length, 1);
      assert.deepEqual(f.bus.store.pendingReplays(), []);
      assert.deepEqual(f.pending, []);
      assert.deepEqual(f.routes, []);
    });
  }
});

test("replaying a reopen revives an unacknowledged stale delivery with the same key", async (context) => {
  const f = fixture(context);
  f.state = { ...issueState, state: "closed", closedAt: time };
  f.bus.watchIssue(issue);
  await f.bus.processOnce();
  const webhook = sub(issue, { eventActions: [{ event: "issues", actions: ["reopened"] }] });
  f.bus.subscribe(webhook);
  await f.bus.processOnce();
  f.state = { ...issueState, updatedAt: later };
  f.events.push(event(1, issue, { action: "reopened", updatedAt: later }));
  await f.consume();
  assert.equal(f.deliveries.length, 1);
  const { deliveryRequestId } = f.deliveries[0];
  f.bus.store.staleDelivery(deliveryRequestId);
  const deliveryRows = "SELECT deliveryRequestId, stale, receipt FROM event_deliveries";
  assert.deepEqual(readRows(f.database, deliveryRows), [{ deliveryRequestId, stale: 1, receipt: null }]);

  f.reopen();
  f.bus.subscribe({ ...webhook, requestId: "replay-reopen" });
  await f.bus.processOnce();
  assert.deepEqual(readRows(f.database, deliveryRows), [{ deliveryRequestId, stale: 0, receipt: null }]);
  assert.deepEqual(f.deliveries.map((delivery) => delivery.deliveryRequestId), [deliveryRequestId, deliveryRequestId]);
  assert.deepEqual(f.pending, []);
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
  assert.equal(f.routes.length, 0);
  f.reopen();
  await f.bus.processOnce();
  assert.equal(reads, 1);
  f.advance();
  failed = true;
  stage = "ready";
  await f.bus.processOnce();
  assert.deepEqual(f.pending, ["snapshot"]);
  assert.equal(f.routes.length, 0);
  assert.deepEqual(readRows(f.database, "SELECT revision FROM event_issue_snapshots"), [{ revision: 1 }]);
  failed = false;
  f.advance();
  await f.bus.processOnce();
  assert.deepEqual(readRows(f.database, "SELECT status FROM event_inbox"), [{ status: "pending" }]);
  f.reopen();
  await f.bus.processOnce();
  assert.deepEqual(f.routes.map((intent) => intent.decision.action), ["EXEC"]);
  assert.equal(f.routes[0].event.name, "issue_snapshot");
  f.bus.subscribe(sub(issue, { eventActions: [{ event: "issue_snapshot", actions: ["changed"] }] }));
  f.advance();
  type = "Task"; // Organization Issue type changed independently of the stage and webhook delivery.
  await f.bus.processOnce();
  await f.bus.processOnce();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.routes.length, 1);
  f.bus.ackDelivery(f.deliveries[0]);
  f.reopen();
  f.advance();
  await f.bus.processOnce();
  await f.bus.processOnce();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.routes.length, 1);
});

test("an issue comment cannot consume a non-webhook change before its snapshot subscriber receives it", async (context) => {
  const f = fixture(context);
  f.bus.watchIssue(issue);
  await f.bus.processOnce();
  f.bus.subscribe(sub(issue, { eventActions: [{ event: "issue_comment", actions: ["created"] },
    { event: "issue_snapshot", actions: ["changed"] }] }));
  f.state = { ...issueState, stage: "ready" };
  f.advance();
  f.events.push(event(1, issue, { event: "issue_comment", action: "created", commentId: 81 }));
  await f.consume();
  assert.deepEqual(f.deliveries.map(({ name }) => name), ["issue_comment"]);
  f.bus.ackDelivery(f.deliveries[0]);
  await f.bus.processOnce();
  assert.deepEqual(f.deliveries.map(({ name }) => name), ["issue_comment", "issue_snapshot"]);
  assert.equal(f.routes.length, 0);
});

test("Issue EXEC freezes the live contract hash when Markdown contains examples and omits invalid or absent headers", async context => {
  const hash = "ab".repeat(32);
  const header = `<!-- contract:v1\nkind: tooling\nbase_sha: ${head}\ncontract_hash: ${hash}\n-->`;
  const cases = [
    { body: header, contractHash: hash },
    { body: header + "\n\nUse `<!-- contract:v1` as the opening line.", contractHash: hash },
    { body: header + "\n\n> ```markdown\n> <!-- dwbonk-contract:v1\n> ```", contractHash: hash },
    { body: header + "\n\nA second header follows.\n\n<!-- contract:v1" },
    { body: header + "\n\n> <!-- contract:v1" },
    { body: "Legacy Issue without a contract" },
  ].map((candidate, index) => ({ ...candidate, ref: { ...issue, object: { kind: "issue" as const, number: issue.object.number + index } } }));
  const readObject = createGitHubObjectReader(async input => {
    const { pathname } = new URL(String(input));
    if (pathname === `/repos/${repo.fullName}`) return Response.json({ id: repo.id });
    const number = Number(pathname.split("/").at(-1));
    return Response.json({ number, state: "open", labels: [{ name: "type:tooling" }], updated_at: time,
      body: cases.find(({ ref }) => ref.object.number === number)?.body });
  }, async () => ({ stage: "ready" }));
  // A workflow without a contract namespace keeps the historical generic header rules.
  const namespaceFree = { ...workflow(), issue: { ...workflow().issue, contractNamespace: undefined } };
  const f = fixture(context, { readObject }, new Map([[repo.fullName, namespaceFree]]));
  f.events.push(...cases.map(({ ref }, index) => event(index + 1, ref)));
  await f.consume();
  assert.deepEqual(f.routes.map(({ envelope }) => [envelope?.action, envelope?.object]),
    cases.map(({ ref, contractHash }) => ["EXEC", { ...ref.object, ...(contractHash && { contractHash }) }]));
});

test("a configured contract namespace freezes only its own contract header", async context => {
  const hash = "ab".repeat(32);
  const dwbonk = `<!-- dwbonk-contract:v1\nkind: work-package\nbase_sha: ${head}\ncontract_hash: ${hash}\n-->`;
  const foreign = `<!-- another-contract:v1\nkind: tooling\nbase_sha: ${head}\ncontract_hash: ${hash}\n-->`;
  const cases = [
    { body: dwbonk, contractHash: hash },
    { body: `${dwbonk}\n\n## 关联\n\n- 引用兄弟仓的契约头。\n\n${foreign}`, contractHash: hash },
    { body: foreign },
    { body: `${dwbonk}\n\n${dwbonk}` },
    { body: `${dwbonk}\n\n${dwbonk.replace("dwbonk-contract:v1", "dwbonk-contract:v2")}` },
    { body: `<!-- contract:v1\nkind: tooling\nbase_sha: ${head}\ncontract_hash: ${hash}\n-->` },
  ].map((candidate, index) => ({ ...candidate, ref: { ...issue, object: { kind: "issue" as const, number: issue.object.number + index } } }));
  const readObject = createGitHubObjectReader(async input => {
    const { pathname } = new URL(String(input));
    if (pathname === `/repos/${repo.fullName}`) return Response.json({ id: repo.id });
    const number = Number(pathname.split("/").at(-1));
    return Response.json({ number, state: "open", labels: [{ name: "type:tooling" }], updated_at: time,
      body: cases.find(({ ref }) => ref.object.number === number)?.body });
  }, async () => ({ stage: "ready" }));
  const namespaced = { ...workflow(), issue: { ...workflow().issue, contractNamespace: "dwbonk" } };
  const f = fixture(context, { readObject }, new Map([[repo.fullName, namespaced]]));
  f.events.push(...cases.map(({ ref }, index) => event(index + 1, ref)));
  await f.consume();
  assert.deepEqual(f.routes.map(({ envelope }) => [envelope?.action, envelope?.object]),
    cases.map(({ ref, contractHash }) => ["EXEC", { ...ref.object, ...(contractHash && { contractHash }) }]));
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

test("deferred inbox head blocks newer events for the same object while allowing other objects to proceed", async (context) => {
  let failPr = true;
  const f = fixture(context, {
    readObject: async (ref) => {
      if (ref.object.kind === "pull_request" && failPr) throw new Error("503");
      return ref.object.kind === "issue" ? { ...issueState, labels: ["type:tooling"], stage: "ready" } : prState;
    },
  });
  f.bus.subscribe(sub(pr));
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
  assert.deepEqual(f.deliveries.map((d) => d.deliveryId), []);
  assert.equal(f.routes.length, 1);

  f.advance();
  await f.bus.processOnce();
  assert.deepEqual(readRows(f.database, "SELECT position, status FROM event_inbox ORDER BY position"), [
    { position: 1, status: "processed" },
    { position: 2, status: "processed" },
    { position: 3, status: "processed" },
  ]);
  assert.deepEqual(f.deliveries.map((d) => d.deliveryId), ["delivery-1"]);
  f.bus.ackDelivery(f.deliveries[0]);
  await f.bus.processOnce();
  assert.deepEqual(f.deliveries.map((d) => d.deliveryId), ["delivery-1", "delivery-2"]);
});

test("deferred head-of-line delivery blocks later deliveries for the same transaction until ACKed", async (context) => {
  let failRead = false;
  const f = fixture(context, {
    readObject: async () => {
      if (failRead) throw new Error("503");
      return prState;
    },
  });
  f.bus.subscribe(sub(pr, {
    eventActions: [{ event: "pull_request", actions: ["opened"] }, { event: "issue_comment", actions: ["created"] }],
  }));
  f.events.push(event(1, pr), event(2, pr, { event: "issue_comment", action: "created", commentId: 2 }));
  await f.consume();
  assert.deepEqual(f.deliveries.map((d) => d.deliveryId), ["delivery-1"]);

  // Re-validation fails for delivery-1: delivery-2 must NOT jump ahead before delivery-1 is ACKed.
  failRead = true;
  await f.bus.processOnce();
  failRead = false;
  await f.bus.processOnce();
  assert.deepEqual(f.deliveries.map((d) => d.deliveryId), ["delivery-1"]);

  f.advance();
  await f.bus.processOnce();
  assert.deepEqual(f.deliveries.map((d) => d.deliveryId), ["delivery-1", "delivery-1"]);
  f.bus.ackDelivery(f.deliveries[0]);
  await f.bus.processOnce();
  assert.deepEqual(f.deliveries.map((d) => d.deliveryId), ["delivery-1", "delivery-1", "delivery-2"]);
});
