import { redactSecretText, type SecretRedactionConfig } from "./text_redact.ts";
import { setTimeout as delay } from "node:timers/promises";
import type { WorkflowV2 } from "./native_config.ts";
import { isReleaseAnnouncement, type GitHubEvent, type GitHubEventInput } from "./github_templates.ts";
import type { ControlStore } from "./control_store.ts";
import { GitHubObjectUnavailable, InvalidGitHubActivity, retryDelayMs, type PullRequestActivityReaders, type ReadRecentGitHubObjects } from "./event_github.ts";
import { createRelayTransport, RelayCursorError, type RelayTransport } from "./event_relay.ts";
import { eventIdentity, isIssueTransition, isStale, routeEventV2, stableKey,
  type GitHubAuthor, type ObjectRef, type ObjectState, type PullRequestState, type ReadObject, type V2RouteDecision, type Workflow } from "./durable_v2_types.ts";
import { EventStore, type InboxRow, type StoredInboxEvent } from "./event_store.ts";
import type { EventPointer } from "./relay/pointer.ts";

export type EventBusPorts = {
  readObject: ReadObject;
  /** Live configuration: a getter is read on every use; a fixed map is accepted for fixtures. */
  v2Workflows?: ReadonlyMap<string, WorkflowV2 & { configRevision: string }> | (() => ReadonlyMap<string, WorkflowV2 & { configRevision: string }>);
  readObjectV2?: (ref: ObjectRef, workflow: WorkflowV2, signal?: AbortSignal) => Promise<ObjectState>;
  routeV2?: (intent: V2RouteDecision & { pointer: EventPointer; workflow: WorkflowV2; state?: ObjectState; commentBody?: string; changeSummary?: string }, signal?: AbortSignal) => Promise<void>;
  readRecentObjects?: ReadRecentGitHubObjects;
  pullRequestActivity?: PullRequestActivityReaders & { isSelfAuthor: (author: GitHubAuthor) => boolean };
  /** Routine news for the control plane to broadcast; it adds the repository and applies its own redaction gate. */
  enqueueAnnouncement?: (workflow: Pick<WorkflowV2, "repository" | "discordChannel">, event: GitHubEventInput) => void | Promise<void>;
  secrets?: SecretRedactionConfig;
  // Project the verified object before routing so the first outbound card can read its graph.
  onObjectEvent?: (pointer: EventPointer, ref: ObjectRef, state: ObjectState, signal?: AbortSignal) => void | Promise<void>;
  flushDigests?: () => Promise<void>;
  onPending?: (operation: "relay" | "event" | "snapshot" | "discovery" | "pr_broadcast", id: string) => void;
};

function liveWorkflows(source: EventBusPorts["v2Workflows"]): ReadonlyMap<string, WorkflowV2 & { configRevision: string }> {
  return source === undefined ? new Map() : typeof source === "function" ? source() : source;
}

const prOpeningActions = ["opened", "ready_for_review", "reopened"];
const broadcastReviewStates = ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"];

function isPullRequestBroadcast({ event, action, reviewId, commentId }: EventPointer, state: PullRequestState) {
  switch (event) {
    case "pull_request":
      return action === "closed" ? state.merged : state.state === "open" && state.draft === false && prOpeningActions.includes(action ?? "");
    case "pull_request_review":
      return action === "submitted" && !!reviewId;
    case "pull_request_review_comment":
    case "issue_comment":
      return action === "created" && !!commentId;
    default:
      return false;
  }
}

export class EventBus {
  readonly store: EventStore;
  private readonly relay: RelayTransport;
  private readonly workflows: () => ReadonlyMap<string, Workflow>;
  private readonly ports: EventBusPorts;
  private readonly now: () => number;
  private readonly objectReconcileSeconds: number;
  private pulling?: Promise<number>;
  private processing?: Promise<void>;
  private broadcasting?: Promise<void>;
  private discovering?: Promise<void>;

  /** `location` is the state directory's control database or the owner's `ControlStore`. Workflows are read through a getter on every use. */
  constructor(location: string | ControlStore, relay: RelayTransport, workflows: ReadonlyMap<string, Workflow> | (() => ReadonlyMap<string, Workflow>),
    ports: EventBusPorts, now = Date.now, objectReconcileSeconds = 900) {
    this.store = new EventStore(location, relay.consumerId, now);
    this.relay = relay;
    this.workflows = typeof workflows === "function" ? workflows : () => workflows;
    this.ports = ports;
    this.now = now;
    this.objectReconcileSeconds = objectReconcileSeconds;
  }

  close(): void { this.store.close(); }

  // Every object event routes through the v2 decision. The legacy type/stage matrix and Dispatch Envelope are retired.
  static route(workflow: WorkflowV2, pointer: EventPointer, state?: ObjectState): V2RouteDecision {
    return routeEventV2(workflow, pointer, state);
  }

  // A failed commit never calls ACK. An interrupted ACK is retried from the durable cursor.
  pullOnce(wait = 20, signal?: AbortSignal): Promise<number> {
    this.pulling ??= this.pull(wait, signal).finally(() => { this.pulling = undefined; });
    return this.pulling;
  }

  private async pull(wait: number, signal?: AbortSignal): Promise<number> {
    const cursor = this.store.cursor();
    if (cursor.persisted > cursor.acknowledged) await this.ack(cursor.persisted, signal);
    const events = await this.relay.pull(cursor.persisted, wait, signal);
    if (events.length) {
      const sequence = this.store.commitPage(cursor.persisted, events);
      await this.ack(sequence, signal);
    }
    return events.length;
  }

  private async ack(sequence: number, signal?: AbortSignal): Promise<void> {
    await this.relay.ack(sequence, signal);
    this.store.acknowledge(sequence);
  }

  private workflow(ref: ObjectRef): Workflow | undefined {
    return this.workflows().get(ref.repository.fullName.toLowerCase());
  }

  private v2Workflow(ref: ObjectRef): (WorkflowV2 & { configRevision: string }) | undefined {
    return liveWorkflows(this.ports.v2Workflows).get(ref.repository.fullName.toLowerCase());
  }

  private async current(ref: ObjectRef, workflow: Workflow | WorkflowV2, signal?: AbortSignal): Promise<ObjectState> {
    const state = workflow.version === 2 ? await this.ports.readObjectV2?.(ref, workflow, signal) :
      await this.ports.readObject(ref, workflow, signal);
    if (!state) throw new Error("v2_read_object_unavailable");
    if (state.kind !== ref.object.kind || !Number.isFinite(Date.parse(state.updatedAt)) ||
      (state.state !== "open" && state.state !== "closed") ||
      (state.kind === "issue" && ((state.stage !== null && typeof state.stage !== "string") ||
        (state.closedAt != null && !Number.isFinite(Date.parse(state.closedAt))))) ||
      (state.kind === "pull_request" && (!/^[0-9a-f]{40}$/.test(state.headSha) || typeof state.merged !== "boolean" ||
        (state.state === "closed" && (!state.closedAt || !Number.isFinite(Date.parse(state.closedAt))))))) {
      throw new Error("invalid_github_object_state");
    }
    return state;
  }

  watchIssue(ref: ObjectRef): void {
    if (ref.object.kind !== "issue" || !this.workflow(ref) && !this.v2Workflow(ref)) throw new Error("invalid_issue_watch");
    this.store.watchIssue(ref, this.now());
  }

  async run(signal: AbortSignal): Promise<void> {
    const lifetime = new AbortController();
    const stopping = AbortSignal.any([signal, lifetime.signal]);
    const lanes = [this.runRelay(stopping), this.runProcessing(stopping)];
    if (this.ports.readRecentObjects) lanes.push(this.runDiscovery(stopping));
    try {
      await Promise.all(lanes);
    } finally {
      lifetime.abort();
      await Promise.allSettled(lanes);
      await this.broadcasting;
    }
  }

  private async runRelay(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        if (!await this.pullOnce(20, signal)) await delay(250, undefined, { signal });
      } catch (error) {
        if (signal.aborted) break;
        const reason = error instanceof RelayCursorError ? `${error.code}${error.boundary === undefined ? "" : ` (${error.boundary})`}` : "transport";
        this.ports.onPending?.("relay", reason);
        if (error instanceof RelayCursorError && error.code === "cursor_expired" && error.boundary !== undefined) {
          this.store.resumeRelayAt(error.boundary);
        }
        await delay(1_000, undefined, { signal }).catch(() => {});
      }
    }
  }

  private async runDiscovery(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.reconcileObjectsOnce(signal);
      await delay(this.objectReconcileSeconds * 1000, undefined, { signal }).catch(() => {});
    }
  }

  reconcileObjectsOnce(signal?: AbortSignal): Promise<void> {
    this.discovering ??= this.discoverObjects(signal).finally(() => { this.discovering = undefined; });
    return this.discovering;
  }

  private async discoverObjects(signal?: AbortSignal): Promise<void> {
    const read = this.ports.readRecentObjects;
    if (!read) return;
    const now = this.now();
    for (const workflow of [...this.workflows().values(), ...(liveWorkflows(this.ports.v2Workflows).values() ?? [])]) {
      for (const source of ["releases", "issues"] as const) {
        if (signal?.aborted) return;
        try {
          for await (const pointer of read(workflow, source, now, signal)) {
            if (signal?.aborted) return;
            this.store.queueDiscovery(pointer);
          }
        } catch {
          if (!signal?.aborted) this.ports.onPending?.("discovery", `${workflow.repository}/${source}`);
        }
      }
    }
  }

  private async runProcessing(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.processRoutingOnce(signal);
      await delay(1_000, undefined, { signal }).catch(() => {});
    }
  }

  async processOnce(signal?: AbortSignal): Promise<void> {
    await this.processRoutingOnce(signal);
    await this.broadcasting;
  }

  private processRoutingOnce(signal?: AbortSignal): Promise<void> {
    this.processing ??= this.process(signal).finally(() => { this.processing = undefined; });
    return this.processing;
  }

  private async processInbox(signal?: AbortSignal): Promise<void> {
    const blocked = new Map<string, number>();
    const throughPosition = this.store.inboxPosition();
    let afterPosition = 0;
    while (!signal?.aborted) {
      const now = this.now();
      const page = this.store.pendingEvents(afterPosition, throughPosition);
      if (!page.length) return;
      for (const row of page) {
        if (signal?.aborted) return;
        const pointer = JSON.parse(row.pointer) as EventPointer;
        if (pointer.object.kind === "repository") {
          const key = `${pointer.repository.id}/${pointer.event}`;
          if (blocked.has(key)) {
            if (row.next_attempt_at <= now) this.store.deferEvent(row.position, blocked.get(key)!);
            continue;
          }
          if (row.next_attempt_at > now) {
            blocked.set(key, row.next_attempt_at);
            continue;
          }
          try {
            await this.processRepositoryEvent(row, pointer);
          } catch (error) {
            const failedAt = this.now();
            const nextAt = failedAt + retryDelayMs(row.retry_count, error, failedAt);
            blocked.set(key, nextAt);
            this.store.deferEvent(row.position, nextAt);
            this.ports.onPending?.("event", String(row.position));
          }
          continue;
        }
        const ref: ObjectRef = { repository: pointer.repository, object: pointer.object };
        const key = `${ref.repository.id}/${ref.object.kind}/${ref.object.number}`;
        if (blocked.has(key)) {
          if (row.next_attempt_at <= now) this.store.deferEvent(row.position, blocked.get(key)!);
          continue;
        }
        if (row.next_attempt_at > now) {
          blocked.set(key, row.next_attempt_at);
          continue;
        }
        try {
          await this.processEvent(row, pointer, ref, signal);
        } catch (error) {
          if (signal?.aborted) return;
          if (error instanceof GitHubObjectUnavailable) {
            this.store.atomic(() => {
              if (ref.object.kind === "issue") this.store.retireIssue(ref);
              this.store.finish(row, error.disposition, "stale");
            });
          } else {
            const failedAt = this.now();
            const nextAt = failedAt + retryDelayMs(row.retry_count, error, failedAt);
            blocked.set(key, nextAt);
            this.store.deferEvent(row.position, nextAt);
            this.ports.onPending?.("event", String(row.position));
          }
        }
      }
      afterPosition = page[page.length - 1].position;
    }
  }

  private async process(signal?: AbortSignal): Promise<void> {
    await this.processInbox(signal);
    await this.reconcileIssues(signal);
    if (!signal?.aborted) await this.ports.flushDigests?.();
    if (signal?.aborted || !this.ports.enqueueAnnouncement || !this.ports.pullRequestActivity) return;
    // Start after inbox processing settles, then let later ticks run even during a slow GitHub detail read.
    this.broadcasting ??= this.processPullRequestBroadcasts(signal)
      .catch(() => this.ports.onPending?.("pr_broadcast", "queue"))
      .finally(() => { this.broadcasting = undefined; });
  }

  private async processPullRequestBroadcasts(signal?: AbortSignal) {
    const enqueue = this.ports.enqueueAnnouncement;
    if (!enqueue || !this.ports.pullRequestActivity) return;
    for (const { position, retryCount, pointer, event, state } of this.store.pendingPullRequestBroadcasts(this.now())) {
      if (signal?.aborted) return;
      if (pointer.object.kind !== "pull_request") throw new Error("invalid_pr_broadcast_candidate");
      const ref: ObjectRef = { repository: pointer.repository, object: pointer.object };
      const workflow = this.workflow(ref) ?? this.v2Workflow(ref);
      if (!workflow) {
        this.store.finishPullRequestBroadcast(position, "skipped");
        continue;
      }
      try {
        const announcement = await this.pullRequestAnnouncement(pointer, ref, workflow, state, signal);
        if (signal?.aborted) return;
        if (announcement) {
          this.store.recordAnnouncement(position, announcement.id, announcement.commentBody);
          await enqueue(workflow, announcement);
        }
        this.store.finishPullRequestBroadcast(position, announcement ? "sent" : "skipped");
      } catch (error) {
        if (signal?.aborted) return;
        if (error instanceof InvalidGitHubActivity) this.store.finishPullRequestBroadcast(position, "skipped");
        else {
          const failedAt = this.now();
          this.store.deferPullRequestBroadcast(position, failedAt + retryDelayMs(retryCount, error, failedAt));
          this.ports.onPending?.("pr_broadcast", String(position));
        }
      }
    }
  }

  private async processRepositoryEvent(row: InboxRow, pointer: EventPointer): Promise<void> {
    const workflow = this.workflows().get(pointer.repository.fullName.toLowerCase()) ?? liveWorkflows(this.ports.v2Workflows).get(pointer.repository.fullName.toLowerCase());
    if (!workflow) return this.store.finish(row, "untrusted", "untrusted");
    const enqueue = this.ports.enqueueAnnouncement;
    if (!enqueue) return this.store.finish(row, "ignored", null);
    const base = `https://github.com/${workflow.repository}`;
    const { releaseTag, releaseId, publishedAt, action, actor } = pointer;
    const common = { actor, at: pointer.receivedAt, action };
    if (pointer.event === "release" && releaseTag && isReleaseAnnouncement(action)) {
      if (this.store.releaseSeen(pointer, row.position)) return this.store.finish(row, "duplicate", "duplicate");
      const id = stableKey("release-feed", pointer.repository.id, releaseId ?? releaseTag);
      await enqueue(workflow, { ...common, id,
        type: "ReleaseEvent", url: `${base}/releases/tag/${encodeURIComponent(releaseTag)}`, tag: releaseTag,
        releaseId, at: publishedAt ?? pointer.receivedAt });
      return this.store.finish(row, "processed", "unsubscribed", { eventKey: id, deliveryId: pointer.deliveryId, name: pointer.event, action: action! });
    } else return this.store.finish(row, "ignored", null);
  }

  private async pullRequestAnnouncement(pointer: EventPointer, ref: ObjectRef, workflow: Pick<Workflow, "repository">, state: PullRequestState,
    signal?: AbortSignal): Promise<GitHubEventInput | undefined> {
    const readers = this.ports.pullRequestActivity;
    if (!readers || !this.ports.enqueueAnnouncement) return;
    const { event, action, reviewId, commentId } = pointer;
    const { number } = ref.object;
    const base = `https://github.com/${workflow.repository}/pull/${number}`;
    const secrets = this.ports.secrets;
    const text = (value?: string | null) => value ? redactSecretText(value, secrets?.() ?? []) : undefined;
    const common = { at: pointer.receivedAt, number, title: text(state.title), ref: state.headRef };
    const external = (author?: GitHubAuthor) => author && !readers.isSelfAuthor(author);
    const key = (kind: string, id: number) => stableKey(kind, ref.repository.id, number, id);
    const reviewAnnouncement = (review: NonNullable<Awaited<ReturnType<typeof readers.readPullRequestReview>>>): GitHubEventInput | undefined => {
      if (broadcastReviewStates.includes(review.state) && external(review.author)) {
        return { ...common, id: key("pr-review-feed", review.reviewId), type: "PullRequestReviewEvent", action: "submitted",
          actor: review.author.login, reviewState: review.state, commentBody: text(review.body), url: review.url };
      }
    };
    if (event === "pull_request") {
      const merged = action === "closed" && state.merged;
      const actor = merged && state.mergedBy !== undefined ? state.mergedBy : state.author;
      if (actor && external(actor)) {
        return { ...common, id: stableKey("pr-feed", eventIdentity(pointer, state, 0).eventKey), type: "PullRequestEvent", action,
          actor: actor.login, merged, url: base,
          ...(merged ? { mergedById: String(state.mergedBy?.id), headSha: state.headSha, baseBranch: state.baseRef ?? null } : {}) };
      }
    } else if (event === "pull_request_review" && action === "submitted" && reviewId) {
      const review = await readers.readPullRequestReview(ref, workflow, reviewId, signal);
      if (review) return reviewAnnouncement(review);
    } else if (event === "pull_request_review_comment" && action === "created" && commentId) {
      const comment = await readers.readPullRequestReviewComment(ref, workflow, commentId, signal);
      if (!comment || !external(comment.author)) return;
      if (comment.pullRequestReviewId !== undefined) {
        const review = await readers.readPullRequestReview(ref, workflow, comment.pullRequestReviewId, signal);
        if (review) return reviewAnnouncement(review);
      }
      return { ...common, id: key("pr-review-comment-feed", commentId), type: "PullRequestReviewCommentEvent", action,
        actor: comment.author.login, filePath: text(comment.path), commentBody: text(comment.body), url: comment.url };
    } else if (event === "issue_comment" && action === "created" && commentId) {
      const comment = await readers.readIssueComment(ref, workflow, commentId, signal);
      if (!comment || !external(comment.author)) return;
      return { ...common, id: key("pr-issue-comment-feed", commentId), commentId, type: "IssueCommentEvent", action, commentTarget: "pull_request",
        actor: comment.author.login, commentBody: text(comment.body), url: comment.url };
    }
  }

  private async readExternalIssueComment(pointer: EventPointer, ref: ObjectRef, workflow: WorkflowV2, signal?: AbortSignal) {
    const readers = this.ports.pullRequestActivity;
    const readableAction = pointer.action === "created" || pointer.action === "edited";
    if (!readableAction || !pointer.commentId || !readers) return;
    try {
      const comment = await readers.readIssueComment(ref, workflow, pointer.commentId, signal);
      if (comment && !readers.isSelfAuthor(comment.author)) return comment;
    } catch (error) {
      if (!(error instanceof InvalidGitHubActivity)) throw error;
    }
  }

  private issueCommentAnnouncement(pointer: EventPointer, ref: ObjectRef, state: ObjectState,
    comment: NonNullable<Awaited<ReturnType<PullRequestActivityReaders["readIssueComment"]>>>): GitHubEventInput {
    const { number } = ref.object;
    const commentTarget = state.kind === "pull_request" ? "pull_request" : "issue";
    const text = (value?: string | null) => value ? redactSecretText(value, this.ports.secrets?.() ?? []) : undefined;
    const id = stableKey(commentTarget === "pull_request" ? "pr-issue-comment-feed" : "issue-comment-feed", ref.repository.id, number, comment.commentId);
    return { id: pointer.action === "edited" ? stableKey(id, "edited", pointer.deliveryId) : id,
      at: pointer.receivedAt, type: "IssueCommentEvent", action: pointer.action, commentId: comment.commentId, commentTarget, actor: comment.author.login,
      number, title: text(state.title), commentBody: text(comment.body), url: comment.url,
      ...(state.kind === "pull_request" && state.headRef ? { ref: state.headRef } : {}) };
  }

  private async processEvent(row: InboxRow, pointer: EventPointer, ref: ObjectRef, signal?: AbortSignal): Promise<void> {
    const workflow = this.workflow(ref);
    if (!workflow) {
      const v2Workflow = this.v2Workflow(ref);
      if (v2Workflow) {
        if (!this.ports.readObjectV2) throw new Error("v2_read_object_unavailable");
        if (!this.ports.routeV2) throw new Error("v2_route_unavailable");
        if (pointer.action === "opened" && this.store.discoveredOpening(row, ref)) return this.store.finish(row, "duplicate", "duplicate");
        const state = await this.current(ref, v2Workflow, signal);
        if (isStale(pointer, state)) return this.store.finish(row, "stale", "stale");
        const changeSummary = pointer.event === "issue_snapshot" && state.kind === "issue" ? this.store.snapshotSummary(row, ref, state) : undefined;
        if (pointer.event === "issue_snapshot" && !changeSummary) return this.store.finish(row, "stale", "stale");
        await this.ports.onObjectEvent?.(pointer, ref, state, signal);
        if (signal?.aborted) return;
        const decision = EventBus.route(v2Workflow, pointer, state);
        let eventId = decision.eventKey;
        let commentBody: string | undefined;
        const broadcast = decision.route === "notice" && state.kind === "pull_request" && pointer.event !== "issue_comment" &&
          !!this.ports.pullRequestActivity && !!this.ports.enqueueAnnouncement && isPullRequestBroadcast(pointer, state);
        if (!broadcast) {
          if (pointer.event === "issue_comment") {
            const comment = await this.readExternalIssueComment(pointer, ref, v2Workflow, signal);
            if (signal?.aborted) return;
            if (comment) {
              const announcement = this.issueCommentAnnouncement(pointer, ref, state, comment);
              commentBody = announcement.commentBody;
              if (decision.route === "notice" && this.ports.enqueueAnnouncement) {
                eventId = announcement.id;
                await this.ports.enqueueAnnouncement(v2Workflow, announcement);
              } else {
                await this.ports.routeV2({ ...decision, pointer: { ...pointer, actor: comment.author.login }, workflow: v2Workflow, state,
                  commentBody }, signal);
              }
            }
          } else {
            await this.ports.routeV2({ ...decision, pointer, workflow: v2Workflow, state, changeSummary }, signal);
          }
        }
        const storedEvent: StoredInboxEvent = {
          deliveryId: pointer.deliveryId,
          eventKey: decision.eventKey, eventId, changeSummary, commentBody,
          name: pointer.event,
          action: pointer.action ?? "received",
        };
        this.store.atomic(() => {
          if (broadcast) this.store.queuePullRequestBroadcast(row.position);
          if (state.kind === "issue" && v2Workflow.stageSource && isIssueTransition(pointer)) {
            this.watchIssue(ref);
            this.store.snapshot(ref, state, this.now() + v2Workflow.stageSource.reconcileSeconds * 1_000);
          }
          this.store.finish(row, "processed", "unsubscribed", storedEvent, state);
        });
        return;
      }
      return this.store.finish(row, "untrusted", "untrusted");
    }
    if (pointer.action === "opened" && this.store.discoveredOpening(row, ref)) return this.store.finish(row, "duplicate", "duplicate");
    if (ref.object.kind === "issue") this.watchIssue(ref);
    const state = await this.current(ref, workflow, signal);
    if (isStale(pointer, state)) return this.store.finish(row, "stale", "stale");
    await this.ports.onObjectEvent?.(pointer, ref, state, signal);
    // A legacy workflow config only keeps object reconciliation and broadcasts alive. It no longer
    // dispatches transactions: the type/stage matrix, Dispatch Envelope and worker subscriptions are retired.
    this.store.atomic(() => {
      if (state.kind === "issue" && isIssueTransition(pointer)) {
        this.store.snapshot(ref, state, this.now() + workflow.issue.stageSource.reconcileSeconds * 1_000);
      }
      if (state.kind === "pull_request" && this.ports.pullRequestActivity && this.ports.enqueueAnnouncement && isPullRequestBroadcast(pointer, state)) {
        this.store.queuePullRequestBroadcast(row.position);
      }
      this.store.finish(row, "processed", "unsubscribed", { deliveryId: pointer.deliveryId,
        eventKey: eventIdentity(pointer, state, 0).eventKey, name: pointer.event, action: pointer.action ?? "received" }, state);
    });
  }

  private async reconcileIssues(signal?: AbortSignal): Promise<void> {
    const now = this.now();
    for (const issue of this.store.dueIssues(now)) {
      if (signal?.aborted) return;
      const ref: ObjectRef = { repository: { id: issue.repositoryId, fullName: issue.repository }, object: { kind: "issue", number: issue.number } };
      const workflow = this.workflow(ref);
      const v2 = this.v2Workflow(ref);
      const field = v2 ? v2.stageSource : workflow?.issue.stageSource;
      if (!field || this.store.hasPendingIssueTransition(ref)) continue;
      try {
        const current = await this.current(ref, (v2 ?? workflow)!, signal);
        if (current.kind !== "issue") throw new Error("invalid_issue_snapshot");
        const settledAt = this.now();
        this.store.atomic(() => {
          if (this.store.hasPendingIssueTransition(ref)) return;
          const snapshot = this.store.snapshot(ref, current, settledAt + field.reconcileSeconds * 1_000);
          if (snapshot.changeSummary) this.store.queueSnapshot(ref, current, snapshot.revision, settledAt, snapshot.changeSummary);
        });
      } catch (error) {
        if (signal?.aborted) return;
        if (error instanceof GitHubObjectUnavailable) this.store.retireIssue(ref);
        else {
          const failedAt = this.now();
          this.store.deferIssue(ref, failedAt + retryDelayMs(issue.retry_count, error, failedAt));
          this.ports.onPending?.("snapshot", `${issue.repositoryId}/${issue.number}`);
        }
      }
    }
  }
}

/** Wires the relay transport for the live policy's consumer; the secret is resolved once because credentials do not hot-reload. */
export function openNativeEventBus(location: string | ControlStore, relay: { baseUrl: string; consumerId: string; token: string },
  workflows: ReadonlyMap<string, Workflow> | (() => ReadonlyMap<string, Workflow>), ports: EventBusPorts, options: { now?: () => number; objectReconcileSeconds?: number } = {}): EventBus {
  const transport = createRelayTransport(relay.baseUrl, relay.consumerId, relay.token);
  return new EventBus(location, transport, workflows, ports, options.now ?? Date.now, options.objectReconcileSeconds);
}

const eventTypes: Record<string, GitHubEvent["type"]> = { issues: "IssuesEvent", issue_comment: "IssueCommentEvent", pull_request: "PullRequestEvent",
  pull_request_review: "PullRequestReviewEvent", pull_request_review_comment: "PullRequestReviewCommentEvent", push: "PushEvent", release: "ReleaseEvent",
  commit_comment: "CommitCommentEvent" };

/** A routed (non-broadcast) GitHub occurrence as the control plane sees it: untrusted text plus its workflow routing. */
export function routedEvent(pointer: EventPointer, workflow: Pick<Workflow, "repository">, state: ObjectState | undefined, eventKey: string,
  route: V2RouteDecision["route"], commentBody?: string, changeSummary?: string): GitHubEvent & { route: V2RouteDecision["route"] } {
  const number = "number" in pointer.object ? pointer.object.number : undefined;
  const repository = workflow.repository.toLowerCase();
  return {
    id: eventKey, type: eventTypes[pointer.event] ?? "IssuesEvent", repository, route,
    url: number === undefined ? `https://github.com/${repository}` : `https://github.com/${repository}/${pointer.object.kind === "pull_request" ? "pull" : "issues"}/${number}`,
    at: pointer.receivedAt, actor: pointer.actor, action: pointer.action ?? "received", number, title: state?.title ?? undefined,
    commentBody, commentId: pointer.commentId, changeSummary, commentTarget: pointer.event === "issue_comment" && (pointer.object.kind === "issue" || pointer.object.kind === "pull_request")
      ? pointer.object.kind : undefined,
    merged: state?.kind === "pull_request" ? state.merged : undefined,
    ref: state?.kind === "pull_request" ? state.headRef : undefined,
  };
}
