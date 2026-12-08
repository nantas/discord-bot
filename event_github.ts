import type { ReviewReceipt } from "./event_store.ts";
import { githubLogin, isSequence, jsonObject, validReleaseTag, type EventPointer } from "./relay/pointer.ts";
import { isGitHubAuthorLogin, stableKey, type GitHubAuthor, type ObjectRef, type ReadObject, type Workflow } from "./event_router.ts";
import { readIssueContractHash } from "./issue_contract.ts";

export type ReadRecentGitHubObjects = (workflow: Workflow, source: "releases" | "issues", now: number,
  signal?: AbortSignal) => AsyncIterable<EventPointer>;

const recentObjectWindowMs = 24 * 60 * 60 * 1_000;

export function createRecentGitHubObjectsReader(fetchRepository: typeof fetch): ReadRecentGitHubObjects {
  return async function* (workflow, source, now, signal) {
    const repo = workflow.repository;
    const base = `https://api.github.com/repos/${repo}`;
    const since = now - recentObjectWindowMs;
    const receivedAt = new Date(now).toISOString();
    const request = async (url: string) => {
      const response = await fetchRepository(url, { headers: { Accept: "application/vnd.github+json" },
        signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]) });
      if (!response.ok) {
        await response.body?.cancel();
        throw githubHttpError(`github_object_list_${response.status}`, response);
      }
      return response;
    };
    const identity = jsonObject(await (await request(base)).json());
    if (!isSequence(identity?.id) || !identity.id || typeof identity.full_name !== "string" ||
      identity.full_name.toLowerCase() !== repo) throw new Error("invalid_github_repository_identity");
    const repository = { id: identity.id, fullName: repo };
    const path = source === "releases" ? `${base}/releases?per_page=10` :
      `${base}/issues?state=open&sort=updated&direction=desc&since=${encodeURIComponent(new Date(since).toISOString())}&per_page=100`;
    for (let page = 1; ; page++) {
      const response = await request(page === 1 ? path : `${path}&page=${page}`);
      const entries: unknown = await response.json();
      if (!Array.isArray(entries)) throw new Error("invalid_github_object_list");
      for (const value of entries) {
        const item = jsonObject(value);
        if (!item) continue;
        if (source === "releases") {
          const { id, tag_name: tag, published_at: publishedAt } = item;
          if (!isSequence(id) || !id || !validReleaseTag(tag) || typeof publishedAt !== "string" ||
            !(Date.parse(publishedAt) >= since) || item.draft !== false || typeof item.prerelease !== "boolean" ||
            typeof item.url !== "string" || item.url.toLowerCase() !== `${base}/releases/${id}`) continue;
          yield { repository, receivedAt, object: { kind: "repository" }, event: "release", action: "published",
            releaseId: id, releaseTag: tag, publishedAt, actor: githubLogin(jsonObject(item.author)?.login),
            deliveryId: stableKey("object-reconcile", repository.id, "release", id) };
        } else {
          const { number, created_at: createdAt, updated_at: updatedAt } = item;
          if (!isSequence(number) || !number || item.state !== "open" ||
            typeof updatedAt !== "string" || !(Date.parse(updatedAt) >= since) ||
            typeof createdAt !== "string" || !(Date.parse(createdAt) >= since) ||
            typeof item.repository_url !== "string" || item.repository_url.toLowerCase() !== base) continue;
          // GitHub's repository issues endpoint includes pull requests.
          const kind = jsonObject(item.pull_request) ? "pull_request" : "issue";
          yield { repository, receivedAt, object: { kind, number }, event: kind === "issue" ? "issues" : "pull_request",
            action: "opened", updatedAt, actor: githubLogin(jsonObject(item.user)?.login),
            deliveryId: stableKey("object-reconcile", repository.id, kind, number) };
        }
      }
      if (source === "releases" || !/;\s*rel="next"/.test(response.headers.get("link") ?? "")) return;
    }
  };
}

function readAuthor(value: unknown): GitHubAuthor | undefined {
  const user = jsonObject(value);
  if (isGitHubAuthorLogin(user?.login) && isSequence(user.id) && user.id > 0) return { id: user.id, login: user.login };
}

type PullRequestReview = { reviewId: number; state: string; author: GitHubAuthor; body?: string; url: string; submittedAt?: string };
type PullRequestComment = { commentId: number; author: GitHubAuthor; body?: string; url: string };
type PullRequestReviewComment = PullRequestComment & { pullRequestReviewId?: number; path?: string };

export class InvalidGitHubActivity extends Error {
  constructor() { super("invalid_github_pr_activity"); }
}

export class GitHubHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  readonly resetAtMs?: number;
  constructor(message: string, status: number, retryAfterMs?: number, resetAtMs?: number) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.resetAtMs = resetAtMs;
  }
}

export function readGitHubRetryAfterMs(response: Response, now = Date.now()): number | undefined {
  if (response.status !== 403 && response.status !== 429) return undefined;
  const retryAfter = response.headers.get("retry-after")?.trim();
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) return Math.max(1_000, Number(retryAfter) * 1_000);
    const parsed = Date.parse(retryAfter);
    if (Number.isFinite(parsed)) return Math.max(1_000, parsed - now);
  }
  if (response.headers.get("x-ratelimit-remaining")?.trim() === "0") {
    const reset = response.headers.get("x-ratelimit-reset")?.trim();
    if (reset && /^\d+$/.test(reset)) return Math.max(1_000, Number(reset) * 1_000 + 1_000 - now);
    return 60_000;
  }
  return response.status === 429 ? 60_000 : undefined;
}

function readGitHubResetAtMs(response: Response): number | undefined {
  if (response.status !== 403 && response.status !== 429) return undefined;
  if (response.headers.get("x-ratelimit-remaining")?.trim() !== "0") return undefined;
  const reset = response.headers.get("x-ratelimit-reset")?.trim();
  return reset && /^\d+$/.test(reset) ? Number(reset) * 1_000 + 1_000 : undefined;
}

export function retryDelayMs(retryCount: number, error?: unknown, now = Date.now()): number {
  const exponential = Math.min(300_000, 5_000 * 2 ** Math.min(retryCount, 6));
  const retryAfter = error instanceof GitHubHttpError && error.retryAfterMs !== undefined ? error.retryAfterMs : 0;
  const resetWait = error instanceof GitHubHttpError && error.resetAtMs !== undefined ? Math.max(1_000, error.resetAtMs - now) : 0;
  return Math.max(exponential, retryAfter, resetWait);
}

function githubHttpError(message: string, response: Response) {
  return new GitHubHttpError(message, response.status, readGitHubRetryAfterMs(response), readGitHubResetAtMs(response));
}

export function createGitHubPullRequestActivityReaders(fetchRepository: typeof fetch) {
  async function readActivity(ref: ObjectRef, workflow: Workflow, id: number, kind: "review" | "inline" | "conversation", signal?: AbortSignal) {
    const { number } = ref.object;
    const repo = workflow.repository;
    if (ref.object.kind !== "pull_request" || repo.toLowerCase() !== ref.repository.fullName.toLowerCase() ||
      !isSequence(ref.repository.id) || !ref.repository.id || !isSequence(number) || !number || !isSequence(id) || !id) {
      throw new InvalidGitHubActivity();
    }
    const base = `https://api.github.com/repos/${repo}`;
    const path = kind === "review" ? `/pulls/${number}/reviews/${id}` :
      kind === "inline" ? `/pulls/comments/${id}` : `/issues/comments/${id}`;
    const response = await fetchRepository(base + path, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404 || response.status === 410) return;
      throw githubHttpError(`github_pr_activity_read_${response.status}`, response);
    }
    const item = jsonObject(await response.json());
    const author = readAuthor(item?.user);
    const parentUrl = kind === "conversation" ? item?.issue_url : item?.pull_request_url;
    const expectedParent = kind === "conversation" ? `${base}/issues/${number}` : `${base}/pulls/${number}`;
    if (item?.id !== id || !author || typeof parentUrl !== "string" || parentUrl.toLowerCase() !== expectedParent.toLowerCase()) {
      throw new InvalidGitHubActivity();
    }
    return { item, author, body: typeof item.body === "string" ? item.body : undefined, url: `https://github.com/${repo}/pull/${number}` };
  }

  return {
    async readPullRequestReview(ref: ObjectRef, workflow: Workflow, reviewId: number, signal?: AbortSignal): Promise<PullRequestReview | undefined> {
      const activity = await readActivity(ref, workflow, reviewId, "review", signal);
      if (!activity) return;
      const { item, author, body, url } = activity;
      if (typeof item.state !== "string") throw new InvalidGitHubActivity();
      return { reviewId, state: item.state, author, body, url: `${url}#pullrequestreview-${reviewId}`,
        submittedAt: typeof item.submitted_at === "string" ? item.submitted_at : undefined };
    },
    async readPullRequestReviewComment(ref: ObjectRef, workflow: Workflow, commentId: number, signal?: AbortSignal): Promise<PullRequestReviewComment | undefined> {
      const activity = await readActivity(ref, workflow, commentId, "inline", signal);
      if (!activity) return;
      const { item, author, body, url } = activity;
      const reviewId = item.pull_request_review_id;
      if (reviewId != null && (!isSequence(reviewId) || !reviewId)) throw new InvalidGitHubActivity();
      return { commentId, author, body, url: `${url}#discussion_r${commentId}`, pullRequestReviewId: reviewId ?? undefined,
        path: typeof item.path === "string" ? item.path : undefined };
    },
    async readIssueComment(ref: ObjectRef, workflow: Workflow, commentId: number, signal?: AbortSignal): Promise<PullRequestComment | undefined> {
      const activity = await readActivity(ref, workflow, commentId, "conversation", signal);
      if (!activity) return;
      const { author, body, url } = activity;
      return { commentId, author, body, url: `${url}#issuecomment-${commentId}` };
    },
  };
}

export type PullRequestActivityReaders = ReturnType<typeof createGitHubPullRequestActivityReaders>;

type HumanApprovalReview = { actor: string; headSha: string; submittedAt: number; decision: "approve" | "reject" };
type ListedApprovalReview = HumanApprovalReview & { reviewId: number };

export type ReadGitHubReview = (ref: ObjectRef, workflow: Workflow, reviewId: number, signal?: AbortSignal) =>
  Promise<HumanApprovalReview | undefined>;

export type ReadApprovalReviews = (ref: ObjectRef, workflow: Workflow, signal?: AbortSignal) =>
  Promise<ListedApprovalReview[] | undefined>;

function parseHumanApprovalReview(value: unknown): ListedApprovalReview | undefined {
  const review = jsonObject(value);
  const reviewId = review?.id;
  const user = jsonObject(review?.user);
  const headSha = review?.commit_id;
  const submittedAt = typeof review?.submitted_at === "string" ? Date.parse(review.submitted_at) : NaN;
  if (!review || typeof reviewId !== "number" || !Number.isSafeInteger(reviewId) || reviewId < 1 ||
    user?.type !== "User" || typeof user.login !== "string" || /\[bot\]$/i.test(user.login) ||
    typeof user.id !== "number" || !Number.isSafeInteger(user.id) || user.id < 1 ||
    typeof headSha !== "string" || !/^[a-f0-9]{40}$/.test(headSha) || !Number.isFinite(submittedAt)) return;
  if (review.state !== "APPROVED" && review.state !== "CHANGES_REQUESTED") return;
  return { reviewId, actor: String(user.id), headSha, submittedAt, decision: review.state === "APPROVED" ? "approve" : "reject" };
}

export function createGitHubReviewReader(fetchRepository: typeof fetch): ReadGitHubReview {
  return async (ref, workflow, reviewId, signal) => {
    const response = await fetchRepository(`https://api.github.com/repos/${workflow.repository}/pulls/${ref.object.number}/reviews/${reviewId}`, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404 || response.status === 410) return;
      throw githubHttpError(`github_review_read_${response.status}`, response);
    }
    const review = parseHumanApprovalReview(await response.json());
    if (!review || review.reviewId !== reviewId) return;
    const { actor, headSha, submittedAt, decision } = review;
    return { actor, headSha, submittedAt, decision };
  };
}

export function createGitHubApprovalReviewsReader(fetchRepository: typeof fetch): ReadApprovalReviews {
  return async (ref, workflow, signal) => {
    const path = `https://api.github.com/repos/${workflow.repository}/pulls/${ref.object.number}/reviews?per_page=100`;
    const requestSignal = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
    const reviews: ListedApprovalReview[] = [];
    for (let page = 1; ; page++) {
      const response = await fetchRepository(page === 1 ? path : `${path}&page=${page}`, {
        headers: { Accept: "application/vnd.github+json" }, signal: requestSignal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 || response.status === 410) return;
        throw githubHttpError(`github_review_read_${response.status}`, response);
      }
      const entries: unknown = await response.json();
      if (!Array.isArray(entries)) throw new Error("invalid_github_reviews");
      for (const value of entries) {
        const review = parseHumanApprovalReview(value);
        if (review) reviews.push(review);
      }
      if (!/;\s*rel="next"/.test(response.headers.get("link") ?? "")) return reviews;
    }
  };
}

export type ReadPublishedReview = (ref: ObjectRef, workflow: Workflow, headSha: string, reviewKey: string,
  reviewId: number, signal?: AbortSignal) => Promise<boolean>;

function isPublicationAuthor(review: Record<string, unknown>, headSha: string, isReviewAuthor: (login: string) => boolean) {
  const user = jsonObject(review.user);
  return review.commit_id === headSha && user?.type === "Bot" && typeof user.login === "string" && isReviewAuthor(user.login);
}

function hasReviewMarker(review: Record<string, unknown>, key: string) {
  return typeof review.body === "string" && review.body.includes(`<!-- durable-review:${key} -->`);
}

export function createPublishedReviewReader(fetchRepository: typeof fetch, isReviewAuthor: (login: string) => boolean): ReadPublishedReview {
  return async (ref, workflow, headSha, reviewKey, reviewId, signal) => {
    const response = await fetchRepository(`https://api.github.com/repos/${workflow.repository}/pulls/${ref.object.number}/reviews/${reviewId}`, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404 || response.status === 410) return false;
      throw githubHttpError(`github_review_read_${response.status}`, response);
    }
    const review = jsonObject(await response.json());
    return review?.id === reviewId && ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"].includes(String(review.state)) &&
      isPublicationAuthor(review, headSha, isReviewAuthor) && hasReviewMarker(review, reviewKey);
  };
}

export type ReconcileReviewPublication = (ref: ObjectRef, workflow: Workflow, headSha: string, reviewKey: string,
  signal?: AbortSignal) => Promise<ReviewReceipt | "absent" | "unknown">;

export function createReviewPublicationReconciler(fetchRepository: typeof fetch, isReviewAuthor: (login: string) => boolean): ReconcileReviewPublication {
  return async (ref, workflow, headSha, reviewKey, signal) => {
    const path = `https://api.github.com/repos/${workflow.repository}/pulls/${ref.object.number}/reviews`;
    const timeout = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
    let ambiguous = false;
    for (let page = 1; ; page++) {
      const response = await fetchRepository(`${path}?per_page=100&page=${page}`, {
        headers: { Accept: "application/vnd.github+json" }, signal: timeout,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return "unknown";
      }
      const items: unknown = await response.json();
      if (!Array.isArray(items)) return "unknown";
      for (const value of items) {
        const review = jsonObject(value);
        if (!review || !jsonObject(review.user) || typeof review.commit_id !== "string") {
          ambiguous = true;
          continue;
        }
        if (!isPublicationAuthor(review, headSha, isReviewAuthor)) continue;
        const id = review.id;
        if (hasReviewMarker(review, reviewKey) && ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"].includes(String(review.state)) &&
          typeof id === "number" && Number.isSafeInteger(id) && id > 0 && typeof review.submitted_at === "string" &&
          Number.isFinite(Date.parse(review.submitted_at))) return { reviewId: id };
        ambiguous = true;
      }
      const link = response.headers.get("link");
      if (!link || !/;\s*rel="next"/.test(link)) return ambiguous ? "unknown" : "absent";
    }
  };
}

async function timelineIncludes(fetchRepository: typeof fetch, path: string, matches: (event: Record<string, unknown>) => boolean,
  signal?: AbortSignal): Promise<boolean | undefined> {
  const requestSignal = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
  for (let page = 1; ; page++) {
    const response = await fetchRepository(`${path}?per_page=100&page=${page}`, {
      headers: { Accept: "application/vnd.github+json" }, signal: requestSignal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404 || response.status === 410) return;
      throw githubHttpError(`github_timeline_read_${response.status}`, response);
    }
    const entries: unknown = await response.json();
    if (!Array.isArray(entries)) throw new Error("invalid_github_timeline");
    for (const value of entries) {
      const event = jsonObject(value);
      if (event && matches(event)) return true;
    }
    if (!/;\s*rel="next"/.test(response.headers.get("link") ?? "")) return false;
  }
}

export type ReadApprovalLifecycle = (ref: ObjectRef, workflow: Workflow, since: number, signal?: AbortSignal) => Promise<boolean | undefined>;

export function createGitHubApprovalLifecycleReader(fetchRepository: typeof fetch): ReadApprovalLifecycle {
  return async (ref, workflow, since, signal) => {
    const path = `https://api.github.com/repos/${workflow.repository}/issues/${ref.object.number}/timeline`;
    const changed = await timelineIncludes(fetchRepository, path, (event) => {
      if (event.event !== "closed" && event.event !== "reopened" && event.event !== "merged") return false;
      const timestamp = typeof event.created_at === "string" ? Date.parse(event.created_at) : NaN;
      if (!Number.isFinite(timestamp)) throw new Error("invalid_github_lifecycle_event");
      return timestamp >= Math.floor(since / 1000) * 1000;
    }, signal);
    return changed === undefined ? undefined : !changed;
  };
}

export type ReadRelatedPullRequest = (issue: ObjectRef, number: number, workflow: Workflow, signal?: AbortSignal) => Promise<boolean>;

export function createGitHubRelatedPullRequestReader(fetchRepository: typeof fetch): ReadRelatedPullRequest {
  return async (issue, number, workflow, signal) => {
    const repository = `https://api.github.com/repos/${workflow.repository}`;
    const path = `${repository}/issues/${issue.object.number}/timeline`;
    const related = await timelineIncludes(fetchRepository, path, (event) => {
      const source = jsonObject(jsonObject(event.source)?.issue);
      return event.event === "cross-referenced" && source?.number === number && jsonObject(source.pull_request) !== undefined &&
        typeof source.repository_url === "string" && source.repository_url.toLowerCase() === repository;
    }, signal);
    return related === true;
  };
}

export type ReadIssueFields = (ref: ObjectRef, source: Workflow["issue"]["stageSource"], signal?: AbortSignal) =>
  Promise<{ stage: string | null; issueType?: string | null }>;

export class GitHubObjectUnavailable extends Error {
  readonly disposition: "object_not_found" | "object_gone";

  constructor(status: 404 | 410) {
    super(`github_event_read_${status}`);
    this.disposition = status === 404 ? "object_not_found" : "object_gone";
  }
}

function textOrNull(value: unknown) { return typeof value === "string" ? value : null; }

// Use the repository-scoped fetch from openNativeGitHub.
export function createGitHubObjectReader(fetchRepository: typeof fetch, readIssueFields?: ReadIssueFields, includeApprovalScope = false): ReadObject {
  async function request(path: string, signal?: AbortSignal, verifyRepository?: () => Promise<void>) {
    const response = await fetchRepository(`https://api.github.com${path}`, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (verifyRepository && (response.status === 404 || response.status === 410)) {
        await verifyRepository();
        throw new GitHubObjectUnavailable(response.status);
      }
      throw githubHttpError(`github_event_read_${response.status}`, response);
    }
    return response;
  }

  async function get(path: string, signal?: AbortSignal, verifyRepository?: () => Promise<void>) {
    return jsonObject(await (await request(path, signal, verifyRepository)).json());
  }

  async function readStage(path: string, field: string, signal?: AbortSignal): Promise<string | null> {
    for (let page = 1; ; page++) {
      const response = await request(`${path}/issue-field-values?per_page=100&page=${page}`, signal);
      const values: unknown = await response.json();
      if (!Array.isArray(values)) throw new Error("invalid_github_issue_fields");
      for (const value of values) {
        const entry = jsonObject(value);
        if (!entry || typeof entry.issue_field_name !== "string") throw new Error("invalid_github_issue_field");
        if (entry.issue_field_name !== field) continue;
        if (entry.value === null) return null;
        const stage = entry.data_type === "single_select" ? jsonObject(entry.single_select_option)?.name : entry.value;
        if (typeof stage !== "string") throw new Error("invalid_github_issue_stage");
        return stage;
      }
      if (!/;\s*rel="next"/.test(response.headers.get("link") ?? "")) return null;
    }
  }

  return async (ref, workflow, signal) => {
    const repository = `/repos/${workflow.repository}`;
    let repositoryCheck: Promise<void> | undefined;
    function verifyRepository() {
      return repositoryCheck ??= get(repository, signal).then((current) => {
        if (current?.id !== ref.repository.id) throw new Error("github_object_repository_mismatch");
      });
    }
    const { kind, number } = ref.object;
    if (kind === "pull_request") {
      const pr = await get(`${repository}/pulls/${number}`, signal, verifyRepository);
      const baseRepository = jsonObject(jsonObject(pr?.base)?.repo);
      const headSha = jsonObject(pr?.head)?.sha;
      if (baseRepository?.id !== ref.repository.id || pr?.number !== number ||
        (pr.state !== "open" && pr.state !== "closed") || typeof headSha !== "string" || typeof pr.updated_at !== "string" ||
        typeof pr.draft !== "boolean" || typeof pr.merged !== "boolean" || (pr.closed_at !== null && typeof pr.closed_at !== "string")) {
        throw new Error("invalid_github_pr_response");
      }
      const baseRef = jsonObject(pr.base)?.ref;
      const scopeFingerprint = stableKey(textOrNull(pr.title), textOrNull(pr.body), textOrNull(baseRef));
      const author = readAuthor(pr.user);
      const mergedBy = pr.merged_by == null ? undefined : readAuthor(pr.merged_by) ?? null;
      return { kind, title: textOrNull(pr.title), state: pr.state, headSha, ...(typeof baseRef === "string" && { baseRef }), draft: pr.draft, merged: pr.merged,
        closedAt: pr.closed_at, updatedAt: pr.updated_at,
        ...(author && { author }), ...(mergedBy !== undefined && { mergedBy }), ...(includeApprovalScope && { scopeFingerprint }) };
    }
    const issuePath = `${repository}/issues/${number}`;
    const [issue] = await Promise.all([get(issuePath, signal, verifyRepository), verifyRepository()]);
    if (issue?.number !== number || issue.pull_request || (issue.state !== "open" && issue.state !== "closed") ||
      typeof issue.updated_at !== "string" || !Array.isArray(issue.labels) ||
      (issue.state === "closed" && typeof issue.closed_at !== "string")) throw new Error("invalid_github_issue_response");
    const labels = issue.labels.map((label) => {
      const name = jsonObject(label)?.name;
      if (typeof name !== "string") throw new Error("invalid_github_issue_label");
      return name;
    });
    const type = jsonObject(issue.type)?.name;
    if (issue.type != null && typeof type !== "string") throw new Error("invalid_github_issue_type");
    const fields = readIssueFields ? await readIssueFields(ref, workflow.issue.stageSource, signal) :
      { stage: await readStage(issuePath, workflow.issue.stageSource.field, signal) };
    const { contractNamespace, contractKinds } = workflow.issue;
    const contractHash = readIssueContractHash(issue.body, { namespace: contractNamespace, kinds: contractKinds });
    return { kind, title: textOrNull(issue.title), state: issue.state, labels, closedAt: typeof issue.closed_at === "string" ? issue.closed_at : null,
      issueType: typeof type === "string" ? type : null, ...fields, updatedAt: issue.updated_at,
      ...(contractHash !== undefined && { contractHash }),
      ...(includeApprovalScope && { scopeFingerprint: stableKey(textOrNull(issue.title), textOrNull(issue.body)) }) };
  };
}
