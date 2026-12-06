export type EventPointer = {
  deliveryId: string;
  receivedAt: string;
  repository: { id: number; fullName: string };
  event: string;
  action?: string;
  object: { kind: "repository" } | { kind: "issue" | "pull_request"; number: number };
  headSha?: string;
  commentId?: number;
  reviewId?: number;
  updatedAt?: string;
  closed_at?: string;
  merged?: boolean;
  actor?: string;
  releaseId?: number;
  releaseTag?: string;
  publishedAt?: string;
  pushRef?: string;
};

export function validReleaseTag(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 255 &&
    value.isWellFormed() && !/[\s\p{Cc}]|^\.{1,2}$/u.test(value);
}

export function githubLogin(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z\d-]{1,39}(?:\[bot\])?$/i.test(value) ? value : undefined;
}

export function validPushRef(value: unknown): value is string {
  return typeof value === "string" && value.length <= 255 &&
    value.isWellFormed() && /^refs\/heads\/[^\s\p{Cc}]+$/u.test(value);
}

export function jsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function parseJson(body: Buffer): Record<string, unknown> | undefined {
  try {
    return jsonObject(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
  } catch {
    return undefined;
  }
}

export function isSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function positiveId(value: unknown): number | undefined {
  return isSequence(value) && value > 0 ? value : undefined;
}

function timestamp(value: unknown): string | undefined {
  if (typeof value === "string" && value.length <= 40 &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))) {
    return value;
  }
}

export function normalizePointer(
  body: Buffer, deliveryId: string, event: string, receivedAt: string,
): EventPointer | undefined {
  const payload = parseJson(body);
  const repository = jsonObject(payload?.repository);
  const repositoryId = positiveId(repository?.id);
  const fullName = repository?.full_name;
  if (!payload || !repositoryId || typeof fullName !== "string" || fullName.length > 140 ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) return;

  const action = payload.action;
  if (action !== undefined && (typeof action !== "string" || !/^[a-z0-9_]{1,64}$/.test(action))) return;
  const pullRequest = jsonObject(payload.pull_request);
  const issue = jsonObject(payload.issue);
  const comment = jsonObject(payload.comment);
  const review = jsonObject(payload.review);
  const isPullRequestEvent = event === "pull_request" || event.startsWith("pull_request_");
  const isIssueEvent = event === "issues" || event === "issue_comment";
  if ((isPullRequestEvent && (!pullRequest || !action)) || (isIssueEvent && (!issue || !action))) return;
  const objectNumber = positiveId(pullRequest?.number ?? issue?.number ?? payload.number);
  let object: EventPointer["object"] = { kind: "repository" };
  if (pullRequest || issue) {
    if (!objectNumber) return;
    object = { kind: pullRequest || issue?.pull_request || isPullRequestEvent ? "pull_request" : "issue", number: objectNumber };
  }

  const pointer: EventPointer = { deliveryId, receivedAt, repository: { id: repositoryId, fullName }, event, object };
  if (action !== undefined) pointer.action = action;
  const actor = githubLogin(jsonObject(payload.sender)?.login);
  if (actor) pointer.actor = actor;
  if (event === "release") {
    const release = jsonObject(payload.release);
    const id = positiveId(release?.id);
    if (id !== undefined) pointer.releaseId = id;
    if (validReleaseTag(release?.tag_name)) pointer.releaseTag = release.tag_name;
    const publishedAt = timestamp(release?.published_at);
    if (publishedAt) pointer.publishedAt = publishedAt;
  }
  if (event === "push" && validPushRef(payload.ref)) pointer.pushRef = payload.ref;
  const headSha = jsonObject(pullRequest?.head)?.sha ?? (event === "push" ? payload.after : undefined);
  if (typeof headSha === "string" && /^[0-9a-f]{40}$/.test(headSha)) pointer.headSha = headSha;
  const commentId = positiveId(comment?.id);
  if (commentId !== undefined) pointer.commentId = commentId;
  const reviewId = positiveId(review?.id);
  if (reviewId !== undefined) pointer.reviewId = reviewId;
  const updatedAt = timestamp(comment?.updated_at ?? review?.submitted_at ?? pullRequest?.updated_at ?? issue?.updated_at);
  if (updatedAt !== undefined) pointer.updatedAt = updatedAt;

  if (event === "pull_request" && action === "closed") {
    const closedAt = timestamp(pullRequest?.closed_at);
    const merged = pullRequest?.merged;
    if (closedAt === undefined || typeof merged !== "boolean") return;
    pointer.closed_at = closedAt;
    pointer.merged = merged;
  }
  return pointer;
}
