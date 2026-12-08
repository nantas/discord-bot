import { join } from "node:path";
import type { BucketSecrets } from "./bucket_entries.ts";
import { setTimeout as delay } from "node:timers/promises";
import { resolveSecret, type NativeConfig, type openNativeState, type WorkflowV2 } from "./native_config.ts";
import { isReleaseAnnouncement, type ProjectEvent } from "./project_agent.ts";
import { notifySummary, sanitizeControlPlaneText } from "./durable_notice.ts";
import { GitHubObjectUnavailable, InvalidGitHubActivity, retryDelayMs, type PullRequestActivityReaders, type ReadRecentGitHubObjects } from "./event_github.ts";
import { createRelayTransport, RelayCursorError, type RelayTransport } from "./event_relay.ts";
import { eventIdentity, freezeEnvelope, isIssueTransition, isStale, issueFingerprint, routeEventV2, routeIssue, stableKey,
  type Decision, type EventIdentity, type GitHubAuthor, type ObjectRef, type ObjectState, type PullRequestState, type ReadObject, type V2RouteDecision, type Workflow } from "./event_router.ts";
import { accepts, EventStore, type Delivery, type DeliveryAck, type GitHubDelivery, type InboxRow, type MatchOutcome, type ReviewClaim, type ReviewReceipt,
  type RouteIntent, type StoredInboxEvent, type Subscribe, type Unsubscribe } from "./event_store.ts";
import { isSequence, type EventPointer } from "./relay/pointer.ts";

export type EventBusPorts = {
  readObject: ReadObject;
  v2Workflows?: ReadonlyMap<string, WorkflowV2 & { configRevision: string }>;
  readObjectV2?: (ref: ObjectRef, workflow: WorkflowV2, signal?: AbortSignal) => Promise<ObjectState>;
  routeV2?: (intent: V2RouteDecision & { pointer: EventPointer; workflow: WorkflowV2; state?: ObjectState }, signal?: AbortSignal) => Promise<void>;
  readRecentObjects?: ReadRecentGitHubObjects;
  pullRequestActivity?: PullRequestActivityReaders & { isSelfAuthor: (author: GitHubAuthor) => boolean };
  enqueueAnnouncement?: (workflow: Workflow, event: ProjectEvent) => void;
  bucketSecrets?: BucketSecrets;
  ledgerChannel?: (repository: string) => string | undefined;
  // Synchronous durable observers commit with routing and can reconcile independently.
  onObjectEvent?: (pointer: EventPointer, ref: ObjectRef, title?: string | null, state?: ObjectState["state"]) => void;
  // Transport success is separate from the recipient's durable acceptance.
  sendDelivery?: (delivery: Delivery, signal?: AbortSignal) => Promise<void>;
  // Destinations persist this request ID before starting work and return the same result on retry.
  dispatch?: (intent: RouteIntent, workflow: Workflow, signal?: AbortSignal) => Promise<void>;
  dispatchActions?: readonly Decision["action"][];
  onPending?: (operation: "relay" | "event" | "replay" | "delivery" | "dispatch" | "snapshot" | "discovery" | "pr_broadcast", id: string) => void;
};

export type ReviewPort = {
  // Bind both operations to the configured independent review identity, head SHA and stable review key.
  reconcile: (claim: ReviewClaim) => Promise<ReviewReceipt | "absent" | "unknown">;
  publish: (claim: ReviewClaim) => Promise<ReviewReceipt>;
};

type ReviewResult = { status: "published"; receipt: ReviewReceipt } | { status: "pending" | "stale" };
const dispatchActions = ["EXEC", "CONSULT", "REVIEW", "NOTIFY"] as const;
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
  private readonly workflows: ReadonlyMap<string, Workflow>;
  private readonly ports: EventBusPorts;
  private readonly now: () => number;
  private readonly objectReconcileSeconds: number;
  private readonly activeReviews = new Map<string, Promise<ReviewResult>>();
  private pulling?: Promise<number>;
  private processing?: Promise<void>;
  private broadcasting?: Promise<void>;
  private discovering?: Promise<void>;

  constructor(path: string, relay: RelayTransport, workflows: ReadonlyMap<string, Workflow>, ports: EventBusPorts, now = Date.now, objectReconcileSeconds = 900) {
    this.store = new EventStore(path, relay.consumerId, now, ports.bucketSecrets, ports.ledgerChannel);
    this.relay = relay;
    this.workflows = workflows;
    this.ports = ports;
    this.now = now;
    this.objectReconcileSeconds = objectReconcileSeconds;
  }

  close(): void { this.store.close(); }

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
    return this.workflows.get(ref.repository.fullName.toLowerCase());
  }

  private v2Workflow(ref: ObjectRef): (WorkflowV2 & { configRevision: string }) | undefined {
    return this.ports.v2Workflows?.get(ref.repository.fullName.toLowerCase());
  }

  private async current(ref: ObjectRef, workflow: Workflow, signal?: AbortSignal): Promise<ObjectState> {
    const state = await this.ports.readObject(ref, workflow, signal);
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

  // Callbacks supply these bindings from authenticated transaction state and authorize the object scope.
  subscribe(input: Subscribe) {
    if (!this.workflow(input) || !isSequence(input.repository.id) || !input.repository.id ||
      !isSequence(input.object.number) || !input.object.number || (input.object.kind !== "issue" && input.object.kind !== "pull_request") ||
      !input.transactionId || !input.sessionId || !input.requestId ||
      !isSequence(input.generation) || (input.role !== "review" && input.role !== "execution") ||
      !isSequence(input.replayAfter) || !input.eventActions.length ||
      input.eventActions.some(({ event, actions }) => !/^[a-z0-9_]+$/.test(event) || !actions.length || actions.some((action) => !/^[a-z0-9_]+$/.test(action)))) {
      throw new Error("invalid_event_subscription");
    }
    const repository = { ...input.repository, fullName: input.repository.fullName.toLowerCase() };
    return this.store.subscribe({ ...input, repository });
  }

  unsubscribe(input: Unsubscribe) {
    if (!input.requestId || !input.reason || !input.evidenceRef) throw new Error("invalid_event_unsubscription");
    return this.store.unsubscribe(input);
  }

  ackDelivery(input: DeliveryAck) { return this.store.ackDelivery(input); }

  watchIssue(ref: ObjectRef): void {
    if (ref.object.kind !== "issue" || !this.workflow(ref)) throw new Error("invalid_issue_watch");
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
    for (const workflow of this.workflows.values()) {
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

  private async validDelivery(work: GitHubDelivery, workflow: Workflow, signal?: AbortSignal) {
    const prLifecycle = work.name === "pull_request" && ["opened", "closed", "reopened", "synchronize"].includes(work.action);
    const issueLifecycle = work.name === "issues" && ["opened", "closed", "reopened"].includes(work.action);
    const snapshot = work.name === "object_snapshot" || work.name === "issue_snapshot";
    if (!prLifecycle && !issueLifecycle && !snapshot) return true;
    const current = await this.current(work.ref, workflow, signal);
    if (current.kind === "issue" && work.state.kind === "issue") {
      if (snapshot) return issueFingerprint(current) === issueFingerprint(work.state);
      return current.state === work.state.state && current.closedAt === work.state.closedAt && !isStale(work.pointer, current);
    }
    if (current.kind !== "pull_request" || work.state.kind !== "pull_request") return false;
    if (work.action === "closed" || (snapshot && work.state.state === "closed")) {
      return current.state === "closed" && current.merged === work.state.merged && current.closedAt === work.state.closedAt;
    }
    return current.headSha === work.state.headSha && current.state === work.state.state;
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
            this.processRepositoryEvent(row, pointer);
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
    for (const sub of this.store.pendingReplays(this.now())) {
      if (signal?.aborted) return;
      try {
        const ref: ObjectRef = { repository: { id: sub.repositoryId, fullName: sub.repository },
          object: { kind: sub.objectKind, number: sub.objectNumber } };
        const workflow = this.workflow(ref);
        if (!workflow || !this.store.replayReady(sub)) continue;
        const state = await this.current(ref, workflow, signal);
        this.store.atomic(() => {
          if (!this.store.finishReplay(sub)) return;
          for (const row of this.store.replayEvents(sub)) {
            const pointer = JSON.parse(row.pointer) as EventPointer;
            const stored = JSON.parse(row.event!) as StoredInboxEvent;
            const { deliveryId, eventKey, name, action, snapshotEvent, snapshotIndependent } = stored;
            const event: EventIdentity = { deliveryId, eventKey, name, action };
            const observed = JSON.parse(row.state!) as ObjectState;
            const oldHead = state.kind === "pull_request" && observed.kind === "pull_request" &&
              pointer.event === "pull_request" && (pointer.action === "opened" || pointer.action === "synchronize") &&
              observed.headSha !== state.headSha;
            if (oldHead || isStale(pointer, state)) continue;
            const acceptsWebhook = accepts(sub, event);
            if (acceptsWebhook) {
              this.store.deliver(sub, ref, observed, event, pointer, row.position, snapshotIndependent ? undefined : snapshotEvent?.eventKey);
            }
            if (snapshotEvent && (snapshotIndependent || !acceptsWebhook) && accepts(sub, snapshotEvent) &&
              !this.store.isRouteTrigger(sub.transactionId, snapshotIndependent ? snapshotEvent.eventKey : eventKey)) {
              const snapshotPointer: EventPointer = { ...pointer, deliveryId: snapshotEvent.deliveryId, event: "issue_snapshot", action: "changed" };
              this.store.deliver(sub, ref, observed, snapshotEvent, snapshotPointer, row.position, snapshotIndependent ? undefined : eventKey);
            }
          }
          const pointer = this.replayPointer(ref, state, sub.subscriptionId);
          const event = eventIdentity(pointer, state, 0);
          if (accepts(sub, event)) this.store.deliver(sub, ref, state, event, pointer, sub.activationPosition);
        });
      } catch (error) {
        if (signal?.aborted) return;
        if (error instanceof GitHubObjectUnavailable) this.store.finishReplay(sub);
        else {
          const failedAt = this.now();
          this.store.deferReplay(sub.subscriptionId, failedAt + retryDelayMs(sub.replay_retry_count, error, failedAt));
          this.ports.onPending?.("replay", sub.subscriptionId);
        }
      }
    }
    for (const delivery of this.ports.sendDelivery ? this.store.pendingDeliveries(this.now()) : []) {
      if (signal?.aborted) return;
      let valid = true;
      if (!("supplement" in delivery)) {
        const workflow = this.workflow(delivery.ref);
        if (!workflow) continue;
        try {
          valid = await this.validDelivery(delivery, workflow, signal);
        } catch (error) {
          if (signal?.aborted) return;
          if (error instanceof GitHubObjectUnavailable) this.store.staleDelivery(delivery.deliveryRequestId);
          else {
            const failedAt = this.now();
            this.store.deferDelivery(delivery.deliveryRequestId, failedAt + retryDelayMs(delivery.retryCount ?? 0, error, failedAt));
            this.ports.onPending?.("delivery", delivery.deliveryRequestId);
          }
          continue;
        }
      }
      try {
        if (valid) await this.ports.sendDelivery!(delivery, signal);
        else this.store.staleDelivery(delivery.deliveryRequestId);
      } catch (error) {
        if (error instanceof GitHubObjectUnavailable) this.store.staleDelivery(delivery.deliveryRequestId);
        else this.ports.onPending?.("delivery", delivery.deliveryRequestId);
      }
    }
    const actions = this.ports.dispatchActions ?? dispatchActions;
    const pendingActions = this.ports.dispatch ? actions : this.ports.enqueueAnnouncement && actions.includes("NOTIFY") ? ["NOTIFY"] as const : [];
    for (const intent of this.store.pendingRoutes(pendingActions, this.now())) {
      if (signal?.aborted) return;
      let readingGitHub = false;
      try {
        const workflow = this.workflow(intent.ref);
        if (!workflow) continue;
        if (intent.envelope?.object.kind === "pull_request") {
          readingGitHub = true;
          const current = await this.current(intent.ref, workflow, signal);
          readingGitHub = false;
          // A delayed opened webhook may first be observed while closed and enter lifecycle review.
          // An opened route frozen while open expires if its live lifecycle changes before launch.
          const closedAfterOpening = intent.event.name === "pull_request" && intent.event.action === "opened" &&
            intent.state.state === "open" && current.state === "closed";
          if (current.kind !== "pull_request" || current.headSha !== intent.envelope.object.headSha ||
            closedAfterOpening || isStale(intent.pointer, current)) {
            this.store.finishRoute(intent.requestId, "stale");
            continue;
          }
          const reviewed = current.state === "open" && this.store.hasPublishedReview({ repositoryId: intent.ref.repository.id,
            prNumber: intent.ref.object.number, headSha: current.headSha });
          if (reviewed) {
            this.store.finishRoute(intent.requestId, "complete");
            continue;
          }
        }
        if (intent.envelope?.action === "EXEC") {
          readingGitHub = true;
          const live = await this.current(intent.ref, workflow, signal);
          readingGitHub = false;
          if (live.kind !== "issue" || intent.state.kind !== "issue" || live.state !== "open" ||
            issueFingerprint(live) !== issueFingerprint(intent.state)) {
            this.ports.onPending?.("dispatch", intent.requestId);
            continue;
          }
        }
        if (intent.decision.action === "NOTIFY" && this.ports.enqueueAnnouncement) this.enqueueNotification(intent, workflow);
        else await this.ports.dispatch!(intent, workflow, signal);
        this.store.finishRoute(intent.requestId, "complete", intent.decision.action === "REVIEW");
      } catch (error) {
        if (signal?.aborted) return;
        if (error instanceof GitHubObjectUnavailable) this.store.finishRoute(intent.requestId, "stale");
        else {
          if (readingGitHub) {
            const failedAt = this.now();
            this.store.deferRoute(intent.requestId, failedAt + retryDelayMs(intent.retryCount ?? 0, error, failedAt));
          }
          this.ports.onPending?.("dispatch", intent.requestId);
        }
      }
    }
    await this.reconcileIssues(signal);
    if (signal?.aborted || !this.ports.enqueueAnnouncement || !this.ports.pullRequestActivity) return;
    // Start after routing settles, then let later routing ticks run even during a slow GitHub detail read.
    this.broadcasting ??= this.processPullRequestBroadcasts(pendingActions.includes("REVIEW"), signal)
      .catch(() => this.ports.onPending?.("pr_broadcast", "queue"))
      .finally(() => { this.broadcasting = undefined; });
  }

  private async processPullRequestBroadcasts(dispatchesReview: boolean, signal?: AbortSignal) {
    const enqueue = this.ports.enqueueAnnouncement;
    if (!enqueue || !this.ports.pullRequestActivity) return;
    for (const { position, reviewRequestId, retryCount, pointer, event, state } of this.store.pendingPullRequestBroadcasts(this.now())) {
      if (signal?.aborted) return;
      if (pointer.object.kind !== "pull_request") throw new Error("invalid_pr_broadcast_candidate");
      const ref: ObjectRef = { repository: pointer.repository, object: pointer.object };
      const workflow = this.workflow(ref);
      const opening = event.name === "pull_request" && prOpeningActions.includes(event.action);
      const openHead = opening ? { repositoryId: ref.repository.id, prNumber: ref.object.number, headSha: state.headSha } : undefined;
      const route = this.store.reviewRouteCoverage(event.eventKey, reviewRequestId, openHead);
      const eligible = (coverage: typeof route) => {
        if (coverage === "pending" && dispatchesReview) return false;
        if (workflow && coverage !== "dispatched" && !(openHead && this.store.hasPublishedReview(openHead))) return true;
        this.store.finishPullRequestBroadcast(position, "skipped");
        return false;
      };
      if (!eligible(route) || !workflow) continue;
      try {
        const announcement = await this.pullRequestAnnouncement(pointer, ref, workflow, state, signal);
        if (signal?.aborted) return;
        // An overlapping routing tick may have accepted a REVIEW while the detail request was in flight.
        if (!eligible(this.store.reviewRouteCoverage(event.eventKey, reviewRequestId, openHead))) continue;
        if (announcement) enqueue(workflow, announcement);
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

  private processRepositoryEvent(row: InboxRow, pointer: EventPointer): void {
    const workflow = this.workflows.get(pointer.repository.fullName.toLowerCase());
    if (!workflow) return this.store.finish(row, "untrusted", "untrusted");
    const enqueue = this.ports.enqueueAnnouncement;
    if (!enqueue) return this.store.finish(row, "ignored", null);
    const base = `https://github.com/${workflow.repository}`;
    const { releaseTag, releaseId, publishedAt, action, actor } = pointer;
    const common = { actor, at: pointer.receivedAt, action };
    if (pointer.event === "release" && releaseTag && isReleaseAnnouncement(action)) {
      if (this.store.releaseSeen(pointer, row.position)) return this.store.finish(row, "duplicate", "duplicate");
      enqueue(workflow, { ...common, id: stableKey("release-feed", pointer.repository.id, releaseId ?? releaseTag),
        type: "ReleaseEvent", url: `${base}/releases/tag/${encodeURIComponent(releaseTag)}`, tag: releaseTag,
        releaseId, at: publishedAt ?? pointer.receivedAt });
    } else return this.store.finish(row, "ignored", null);
    this.store.finish(row, "processed", "unsubscribed");
  }

  private enqueueNotification(intent: RouteIntent, workflow: Workflow): void {
    const summary = notifySummary(intent);
    if (!summary) return;
    const { pointer, state, event, ref } = intent;
    const { number, kind } = ref.object;
    const secrets = this.ports.bucketSecrets ? this.ports.bucketSecrets() : [];
    const pull = kind === "pull_request";
    const base = `https://github.com/${workflow.repository}/${pull ? "pull" : "issues"}/${number}`;
    this.ports.enqueueAnnouncement!(workflow, { id: event.eventKey,
      type: pointer.commentId ? "IssueCommentEvent" : pull ? "PullRequestEvent" : "IssuesEvent",
      at: pointer.receivedAt, action: event.action, actor: pointer.actor, number,
      title: state.title ? sanitizeControlPlaneText(state.title, secrets) : undefined,
      ...(pointer.commentId && { commentTarget: kind }),
      url: pointer.commentId ? `${base}#issuecomment-${pointer.commentId}` : base,
      changeSummary: sanitizeControlPlaneText(summary, secrets),
      merged: state.kind === "pull_request" && event.action === "closed" ? state.merged : undefined });
  }

  private async pullRequestAnnouncement(pointer: EventPointer, ref: ObjectRef, workflow: Workflow, state: PullRequestState,
    signal?: AbortSignal): Promise<ProjectEvent | undefined> {
    const readers = this.ports.pullRequestActivity;
    if (!readers || !this.ports.enqueueAnnouncement) return;
    const { event, action, reviewId, commentId } = pointer;
    const { number } = ref.object;
    const base = `https://github.com/${workflow.repository}/pull/${number}`;
    const secrets = this.ports.bucketSecrets ? this.ports.bucketSecrets() : [];
    const text = (value?: string | null) => value ? sanitizeControlPlaneText(value, secrets) : undefined;
    const common = { at: pointer.receivedAt, number, title: text(state.title) };
    const external = (author?: GitHubAuthor) => author && !readers.isSelfAuthor(author);
    const key = (kind: string, id: number) => stableKey(kind, ref.repository.id, number, id);
    const reviewAnnouncement = (review: NonNullable<Awaited<ReturnType<typeof readers.readPullRequestReview>>>): ProjectEvent | undefined => {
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
          actor: actor.login, merged, url: base };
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
      return { ...common, id: key("pr-issue-comment-feed", commentId), type: "IssueCommentEvent", action, commentTarget: "pull_request",
        actor: comment.author.login, commentBody: text(comment.body), url: comment.url };
    }
  }

  private replayPointer(ref: ObjectRef, state: ObjectState, subscriptionId: string): EventPointer {
    const version = state.kind === "issue" ? issueFingerprint(state) : stableKey(state.headSha, state.state, state.closedAt, state.merged);
    return { ...ref, receivedAt: new Date(this.now()).toISOString(),
      deliveryId: stableKey("registration", subscriptionId, version), event: "object_snapshot", action: "current" };
  }

  private async processEvent(row: InboxRow, pointer: EventPointer, ref: ObjectRef, signal?: AbortSignal): Promise<void> {
    const workflow = this.workflow(ref);
    if (!workflow) {
      const v2Workflow = this.v2Workflow(ref);
      if (v2Workflow) {
        if (!this.ports.readObjectV2) throw new Error("v2_read_object_unavailable");
        if (!this.ports.routeV2) throw new Error("v2_route_unavailable");
        const state = await this.ports.readObjectV2(ref, v2Workflow, signal);
        if (isStale(pointer, state)) return this.store.finish(row, "stale", "stale");
        const decision = routeEventV2(v2Workflow, pointer, state);
        await this.ports.routeV2({ ...decision, pointer, workflow: v2Workflow, state }, signal);
        const storedEvent: StoredInboxEvent = {
          deliveryId: pointer.deliveryId,
          eventKey: decision.eventKey,
          name: pointer.event,
          action: pointer.action ?? "received",
        };
        this.store.atomic(() => {
          this.ports.onObjectEvent?.(pointer, ref, state.title, state.state);
          this.store.finish(row, "processed", "unsubscribed", storedEvent, state);
        });
        return;
      }
      return this.store.finish(row, "untrusted", "untrusted");
    }
    if (pointer.action === "opened" && this.store.discoveredOpening(row, ref)) return this.store.finish(row, "duplicate", "duplicate");
    if (ref.object.kind === "issue") this.watchIssue(ref);
    const state = await this.current(ref, workflow, signal);
    const closedAfterDiscovery = row.sequence === null && pointer.action === "opened" && state.state !== "open";
    if (closedAfterDiscovery || isStale(pointer, state)) return this.store.finish(row, "stale", "stale");
    this.store.atomic(() => {
      let revision = 0;
      let isCloseRevision = false;
      let snapshotIndependent = false;
      let snapshotEvent: EventIdentity | undefined;
      let snapshotPointer: EventPointer | undefined;
      if (state.kind === "issue") {
        if (pointer.event === "issue_snapshot" && row.sequence === null) {
          const observed = JSON.parse(row.state!) as typeof state;
          if (issueFingerprint(observed) !== issueFingerprint(state)) return this.store.finish(row, "stale", "stale");
          revision = Number(row.event);
          isCloseRevision = state.state === "closed" && revision === this.store.issueCloseRevision(ref);
        } else if (isIssueTransition(pointer)) {
          const snapshot = this.store.snapshot(ref, state, this.now() + workflow.issue.stageSource.reconcileSeconds * 1_000);
          revision = snapshot.revision;
          isCloseRevision = snapshot.isCloseRevision;
          if (!snapshot.baseline && snapshot.changed) {
            // A late close webhook can observe a field change that has its own revision.
            snapshotIndependent = pointer.event === "issues" && pointer.action === "closed" && !isCloseRevision;
            const deliveryId = snapshotIndependent ? stableKey("snapshot", ref.repository.id, ref.object.number, revision) : pointer.deliveryId;
            snapshotPointer = { ...pointer, deliveryId, event: "issue_snapshot", action: "changed" };
            snapshotEvent = eventIdentity(snapshotPointer, state, revision, isCloseRevision);
          }
        }
      }
      const event = eventIdentity(pointer, state, revision, isCloseRevision);
      const webhookSubs = this.store.matching(row, ref, event);
      const snapshotSubs = snapshotEvent ? this.store.matching(row, ref, snapshotEvent) : [];
      const counterpartKey = !snapshotIndependent && snapshotEvent?.eventKey !== event.eventKey ? snapshotEvent?.eventKey : undefined;
      let queued = false;
      for (const sub of webhookSubs) {
        if (this.store.deliver(sub, ref, state, event, pointer, row.position, counterpartKey)) queued = true;
      }
      if (snapshotEvent && snapshotPointer) {
        // Transactions matching both forms of one transition prefer the webhook.
        const webhookTransactions = new Set(webhookSubs.map((sub) => sub.transactionId));
        for (const sub of snapshotSubs) {
          if ((snapshotIndependent || !webhookTransactions.has(sub.transactionId)) &&
            this.store.deliver(sub, ref, state, snapshotEvent, snapshotPointer, row.position, snapshotIndependent ? undefined : event.eventKey)) queued = true;
        }
      }
      const routeWebhook = !webhookSubs.length && (snapshotIndependent || !snapshotSubs.length);
      const delivered = (!queued || routeWebhook) && (this.store.wasDelivered(event.eventKey) ||
        (counterpartKey !== undefined && this.store.wasDelivered(counterpartKey)));
      const requestId = routeWebhook && !delivered ? this.routeEvent(workflow, ref, state, event, pointer, row.position) : undefined;
      if (snapshotIndependent && snapshotEvent && snapshotPointer && !snapshotSubs.length && !this.store.wasDelivered(snapshotEvent.eventKey)) {
        this.routeEvent(workflow, ref, state, snapshotEvent, snapshotPointer, row.position);
      }
      const outcome: MatchOutcome = queued ? "subscribed" : delivered ? "already_delivered"
        : webhookSubs.length || snapshotSubs.length ? "subscribed" : "unsubscribed";
      if (state.kind === "pull_request" && this.ports.pullRequestActivity && this.ports.enqueueAnnouncement && isPullRequestBroadcast(pointer, state)) {
        this.store.queuePullRequestBroadcast(row.position, requestId);
      }
      this.ports.onObjectEvent?.(pointer, ref, state.title, state.state);
      const storedEvent: StoredInboxEvent = { ...event, ...(snapshotEvent && { snapshotEvent }), ...(snapshotIndependent && { snapshotIndependent }) };
      this.store.finish(row, "processed", outcome, storedEvent, state);
    });
  }

  private routeEvent(workflow: Workflow, ref: ObjectRef, state: ObjectState, event: EventIdentity, pointer: EventPointer, position: number) {
    const decision: Decision = state.kind === "issue" ? routeIssue(workflow, state) : {
      action: workflow.pullRequest.unsubscribed, description: workflow.actions.REVIEW, route: { configRevision: workflow.configRevision },
    };
    const envelope = freezeEnvelope(workflow, ref, state, event, decision);
    const changeSummary = decision.action === "NOTIFY" && pointer.event === "issues" && ["edited", "field_added", "field_removed", "field_updated"].includes(pointer.action ?? "")
      ? this.store.issueChangeSummary(ref, state, position) : undefined;
    return this.store.route({ ...(changeSummary && {changeSummary}), requestId: envelope?.requestId ?? stableKey("dispatch", event.eventKey), ref, state, event, decision, pointer, envelope });
  }

  private async reconcileIssues(signal?: AbortSignal): Promise<void> {
    const now = this.now();
    for (const issue of this.store.dueIssues(now)) {
      if (signal?.aborted) return;
      const ref: ObjectRef = { repository: { id: issue.repositoryId, fullName: issue.repository }, object: { kind: "issue", number: issue.number } };
      const workflow = this.workflow(ref);
      if (!workflow) continue;
      try {
        const current = await this.current(ref, workflow, signal);
        if (current.kind !== "issue") throw new Error("invalid_issue_snapshot");
        const settledAt = this.now();
        this.store.atomic(() => {
          const snapshot = this.store.snapshot(ref, current, settledAt + workflow.issue.stageSource.reconcileSeconds * 1_000);
          if (!snapshot.baseline && snapshot.changed) this.store.queueSnapshot(ref, current, snapshot.revision, settledAt);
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

  publishReview(ref: ObjectRef, headSha: string, transactionId: string, port: ReviewPort, signal?: AbortSignal): Promise<ReviewResult> {
    const workflow = this.workflow(ref);
    if (!workflow || ref.object.kind !== "pull_request" || !/^[0-9a-f]{40}$/.test(headSha) || !transactionId) {
      throw new Error("invalid_review_target");
    }
    const review = { repositoryId: ref.repository.id, prNumber: ref.object.number, headSha };
    const claim = this.store.claimReview(review, transactionId);
    let active = this.activeReviews.get(claim.reviewKey);
    if (!active) {
      const run = () => this.completeReview(ref, workflow, { ...review, reviewKey: claim.reviewKey, transactionId: claim.transactionId },
        claim, port, signal);
      active = Promise.resolve().then(run).finally(() => { this.activeReviews.delete(claim.reviewKey); });
      this.activeReviews.set(claim.reviewKey, active);
    }
    return active;
  }

  private async completeReview(ref: ObjectRef, workflow: Workflow, claim: ReviewClaim,
    row: ReturnType<EventStore["claimReview"]>, port: ReviewPort, signal?: AbortSignal): Promise<ReviewResult> {
    if (row.status === "published") return { status: "published", receipt: JSON.parse(row.receipt!) as ReviewReceipt };
    if (this.store.hasWorkerReviewClaim(claim.reviewKey)) return { status: "pending" };
    if (row.status === "publishing") {
      const reconciled = await port.reconcile(claim);
      if (reconciled === "unknown") return { status: "pending" };
      if (reconciled !== "absent") return this.recordReview(claim, reconciled);
      this.store.retryReview(claim.reviewKey);
    }
    const current = await this.current(ref, workflow, signal);
    if (current.kind !== "pull_request" || current.state !== "open" || current.headSha !== claim.headSha) return { status: "stale" };
    if (this.store.hasWorkerReviewClaim(claim.reviewKey)) return { status: "pending" };
    this.store.markPublishing(claim.reviewKey);
    return this.recordReview(claim, await port.publish(claim));
  }

  private recordReview(claim: ReviewClaim, receipt: ReviewReceipt): ReviewResult {
    if (!isSequence(receipt.reviewId) || !receipt.reviewId) throw new Error("invalid_review_receipt");
    this.store.finishReview(claim.reviewKey, receipt);
    return { status: "published", receipt };
  }
}

export function openNativeEventBus(config: NativeConfig, state: ReturnType<typeof openNativeState>, ports: EventBusPorts,
  relaySecret = resolveSecret(config.instance.relay.secretRef)): EventBus {
  const { baseUrl, consumerId } = config.instance.relay;
  return new EventBus(join(state.directory, "events.sqlite3"), createRelayTransport(baseUrl, consumerId, relaySecret),
    config.workflows, { ...ports, v2Workflows: ports.v2Workflows ?? config.v2Workflows }, Date.now, config.global?.objectReconcileSeconds);
}
