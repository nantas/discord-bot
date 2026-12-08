import { createHash } from "node:crypto";
import type { NativeConfig, ServiceIdentity, WorkflowV2, WorkflowV2Route } from "./native_config.ts";
import type { EventPointer } from "./relay/pointer.ts";

export type Workflow = NativeConfig["workflows"] extends ReadonlyMap<string, infer W> ? W : never;
export type Role = "execution" | "review";
/** JSON persisted in the legacy `transactions.envelope` column. The v2 control plane never creates rows. */
export type StoredDispatch = {
  transactionId: string; requestId: string; repository: string; event: EventIdentity; description: string;
  route: { configRevision: string };
} & (
    | { action: "REVIEW"; role: "review"; object: { kind: "pull_request"; number: number; headSha: string } }
    | { action: "EXEC" | "CONSULT"; role: "execution"; object: { kind: "issue"; number: number; contractHash?: string } }
    | { action: "CONSULT" | "REVIEW" | "EXEC" | "ISSUE_CREATE"; role: "execution" | "review";
        object: { kind: "discord_request"; number: 0; sourceMessageUrl: string } }
  );
export type EventObject = Exclude<EventPointer["object"], { kind: "repository" }>;
export type ObjectRef = { repository: EventPointer["repository"]; object: EventObject };
export type IssueState = {
  title?: string | null;
  kind: "issue";
  state: "open" | "closed";
  labels: string[];
  closedAt?: string | null;
  issueType?: string | null;
  stage: string | null;
  contractHash?: string;
  scopeFingerprint?: string;
  updatedAt: string;
};
export function isGitHubAuthorLogin(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}(?:\[bot\])?(?![\s\S])/i.test(value);
}

export type GitHubAuthor = { id: number; login: string };
export type PullRequestState = {
  title?: string | null;
  author?: GitHubAuthor;
  // Undefined means GitHub omitted the merge actor; null means it supplied an unverifiable one.
  mergedBy?: GitHubAuthor | null;
  kind: "pull_request";
  state: "open" | "closed";
  headSha: string;
  /** Base branch of the pull request, when GitHub supplied it. */
  baseRef?: string | null;
  draft: boolean;
  closedAt: string | null;
  merged: boolean;
  scopeFingerprint?: string;
  updatedAt: string;
};
export type ObjectState = IssueState | PullRequestState;
export type ReadObject = (ref: ObjectRef, workflow: Workflow, signal?: AbortSignal) => Promise<ObjectState>;

export type EventIdentity = { deliveryId: string; eventKey: string; name: string; action: string };
export type TransactionRef = ObjectRef;

export function stableKey(...parts: (string | number | boolean | null)[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function issueFingerprint(state: IssueState): string {
  return stableKey(state.state, state.closedAt ?? null, state.stage, state.issueType ?? null, ...[...new Set(state.labels)].sort());
}

export function isIssueTransition(pointer: EventPointer): boolean {
  return pointer.event === "issue_snapshot" || (pointer.event === "issues" &&
    ["opened", "closed", "reopened", "labeled", "unlabeled", "typed", "untyped", "status_changed",
      "field_added", "field_updated", "field_removed"].includes(pointer.action ?? ""));
}

export function eventIdentity(pointer: EventPointer, state: ObjectState, issueRevision: number, isCloseRevision = true): EventIdentity {
  const { repository, object, event, action = "received", deliveryId } = pointer;
  let identity: (string | number | boolean | null)[];
  if (pointer.commentId) {
    identity = [event, action, pointer.commentId, action === "edited" ? pointer.updatedAt ?? deliveryId : null];
  } else if (pointer.reviewId) {
    identity = [event, action, pointer.reviewId, action === "edited" ? pointer.updatedAt ?? deliveryId : null];
  } else if (state.kind === "pull_request" && event === "pull_request") {
    if (action === "closed") identity = [event, action, pointer.closed_at!, pointer.merged!];
    else if (action === "opened" || action === "synchronize") identity = [event, action, pointer.headSha ?? state.headSha];
    else identity = [event, action, state.headSha, pointer.updatedAt ?? state.updatedAt];
  } else if (state.kind === "issue" && action === "closed" && event === "issues") {
    identity = ["issue-close", state.closedAt ?? pointer.updatedAt ?? deliveryId];
  } else if (state.kind === "issue" && event === "issues" && action === "reopened") {
    identity = ["issue-reopen", pointer.updatedAt ?? state.updatedAt];
  } else if (isIssueTransition(pointer)) {
    identity = state.kind === "issue" && state.state === "closed" && state.closedAt && isCloseRevision
      ? ["issue-close", state.closedAt] : ["issue-state", issueRevision];
  } else {
    identity = [event, action, pointer.updatedAt ?? deliveryId];
  }
  return { deliveryId, eventKey: stableKey(repository.id, object.kind, "number" in object ? object.number : 0, ...identity), name: event, action };
}

export function isStale(pointer: EventPointer, state: ObjectState): boolean {
  if (state.kind === "issue") {
    if (pointer.event !== "issues") return false;
    if (pointer.action === "closed") {
      return state.state !== "closed" || (!!pointer.updatedAt && !!state.closedAt &&
        Date.parse(pointer.updatedAt) < Date.parse(state.closedAt));
    }
    return pointer.action === "reopened" && state.state !== "open";
  }
  if (pointer.event !== "pull_request") return false;
  if (pointer.action === "closed") {
    return state.state !== "closed" || !state.closedAt ||
      pointer.closed_at !== state.closedAt || pointer.merged !== state.merged;
  }
  if (pointer.action === "reopened" && state.state !== "open") return true;
  return (pointer.action === "opened" || pointer.action === "synchronize") && !!pointer.headSha && pointer.headSha !== state.headSha;
}

export type EventRouteV2 = WorkflowV2Route;

export interface V2RouteDecision {
  route: EventRouteV2;
  eventKey: string;
  repository: string;
  target: string | null;
  serviceIdentity: ServiceIdentity;
}

export function routeEventV2(
  workflow: WorkflowV2,
  pointer: EventPointer,
  state?: ObjectState,
): V2RouteDecision {
  const repository = workflow.repository.toLowerCase();
  const action = pointer.action ?? "received";
  let route: EventRouteV2 = workflow.routing.defaultRoute;
  let target: string | null = null;
  if (pointer.object.kind === "issue") {
    target = `issue#${pointer.object.number}`;
    const stageKey = state?.kind === "issue" && state.stage ? state.stage : undefined;
    route = (stageKey ? workflow.routing.issue?.[stageKey] : undefined)
      ?? workflow.routing.issue?.[action]
      ?? workflow.routing.issue?.[pointer.event]
      ?? workflow.routing.defaultRoute;
  } else if (pointer.object.kind === "pull_request") {
    target = `pr#${pointer.object.number}`;
    route = workflow.routing.pullRequest?.[action]
      ?? workflow.routing.pullRequest?.[pointer.event]
      ?? workflow.routing.defaultRoute;
  }
  let semanticPart: string | null = null;
  if (pointer.commentId) {
    semanticPart = `comment:${pointer.commentId}:${action === "edited" ? pointer.updatedAt ?? "" : ""}`;
  } else if (pointer.reviewId) {
    semanticPart = `review:${pointer.reviewId}:${action === "edited" ? pointer.updatedAt ?? "" : ""}`;
  } else if (state?.kind === "issue") {
    semanticPart = `issue:${issueFingerprint(state)}:${pointer.updatedAt ?? state.updatedAt}`;
  } else if (state?.kind === "pull_request") {
    semanticPart = `pr:${stableKey(state.headSha, state.state, state.draft, state.merged, state.closedAt)}:${pointer.updatedAt ?? state.updatedAt}`;
  } else {
    semanticPart = `raw:${pointer.updatedAt ?? pointer.deliveryId}`;
  }
  const eventKey = stableKey("v2", repository, target, pointer.event, action, semanticPart);
  return {
    route,
    eventKey,
    repository,
    target,
    serviceIdentity: workflow.serviceIdentity,
  };
}
