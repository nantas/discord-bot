import { githubLogin, isSequence, jsonObject, validPushRef, validReleaseTag, type EventPointer } from "./relay/pointer.ts";

export type SequencedEvent = EventPointer & { sequence: number };

export class RelayCursorError extends Error {
  readonly code: "cursor_expired" | "cursor_ahead" | "sequence_gap";
  readonly boundary?: number;

  constructor(code: RelayCursorError["code"], boundary?: number) {
    super(code);
    this.code = code;
    this.boundary = boundary;
  }
}

function positive(value: unknown): value is number {
  return isSequence(value) && value > 0;
}

function time(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function parseEvent(value: unknown): SequencedEvent {
  const row = jsonObject(value);
  const repository = jsonObject(row?.repository);
  const object = jsonObject(row?.object);
  if (!row || !positive(row.sequence) || !matches(row.deliveryId, /^[A-Za-z0-9-]{1,128}$/) || !time(row.receivedAt) ||
    !positive(repository?.id) || !matches(repository?.fullName, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/) ||
    !matches(row.event, /^[a-z0-9_]{1,64}$/) ||
    (row.action !== undefined && !matches(row.action, /^[a-z0-9_]{1,64}$/)) ||
    (object?.kind !== "repository" && ((object?.kind !== "issue" && object?.kind !== "pull_request") || !positive(object.number))) ||
    (row.headSha !== undefined && !matches(row.headSha, /^[0-9a-f]{40}$/)) ||
    (row.updatedAt !== undefined && !time(row.updatedAt)) ||
    (row.commentId !== undefined && !positive(row.commentId)) || (row.reviewId !== undefined && !positive(row.reviewId)) ||
    (row.event === "pull_request" && row.action === "closed" && (!time(row.closed_at) || typeof row.merged !== "boolean"))) {
    throw new Error("invalid_relay_event");
  }
  // Copy only the relay pointer fields into persistent state.
  return {
    sequence: row.sequence, deliveryId: row.deliveryId, receivedAt: row.receivedAt,
    repository: { id: repository.id, fullName: repository.fullName.toLowerCase() }, event: row.event, action: row.action,
    object: object.kind === "repository" ? { kind: "repository" } : { kind: object.kind, number: object.number as number },
    headSha: row.headSha, commentId: row.commentId, reviewId: row.reviewId, updatedAt: row.updatedAt,
    actor: githubLogin(row.actor),
    ...(row.event === "release" && { releaseId: positive(row.releaseId) ? row.releaseId : undefined,
      releaseTag: validReleaseTag(row.releaseTag) ? row.releaseTag : undefined, publishedAt: time(row.publishedAt) ? row.publishedAt : undefined }),
    ...(row.event === "push" && { pushRef: validPushRef(row.pushRef) ? row.pushRef : undefined }),
    closed_at: time(row.closed_at) ? row.closed_at : undefined, merged: typeof row.merged === "boolean" ? row.merged : undefined,
  };
}

export type RelayTransport = ReturnType<typeof createRelayTransport>;

export function createRelayTransport(baseUrl: string, consumerId: string, token: string, fetcher = fetch) {
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(consumerId) || !/^[\x21-\x7e]+$/.test(token)) throw new Error("invalid_relay_credentials");
  const headers = { Authorization: `Bearer ${token}`, "X-Relay-Consumer": consumerId };
  async function request(path: string, signal: AbortSignal | undefined, sequence?: number) {
    const response = await fetcher(new URL(path, baseUrl), {
      method: sequence === undefined ? "GET" : "POST",
      headers: sequence === undefined ? headers : { ...headers, "Content-Type": "application/json" },
      body: sequence === undefined ? undefined : JSON.stringify({ sequence }),
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
    });
    if (response.status === 409 || response.status === 410) {
      const error = jsonObject(await response.json());
      const boundary = response.status === 410 ? error?.minAfter : error?.maxAfter ?? error?.maxSequence;
      throw new RelayCursorError(response.status === 410 ? "cursor_expired" : "cursor_ahead", isSequence(boundary) ? boundary : undefined);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`relay_http_${response.status}`);
    }
    return jsonObject(await response.json());
  }
  return {
    consumerId,
    async pull(after: number, wait: number, signal?: AbortSignal) {
      const page = await request(`/v1/events?after=${after}&limit=100&wait=${wait}`, signal);
      if (!Array.isArray(page?.events) || page.events.length > 100) throw new Error("invalid_relay_page");
      const events = page.events.map(parseEvent);
      let expected = after;
      for (const event of events) {
        if (event.sequence !== ++expected) throw new RelayCursorError("sequence_gap", expected);
      }
      if (page.nextAfter !== expected) throw new Error("invalid_relay_page_cursor");
      return events;
    },
    async ack(sequence: number, signal?: AbortSignal) {
      const receipt = await request("/v1/ack", signal, sequence);
      // An older ACK can return the relay's newer acknowledged position. The EventBus
      // records only the position it just persisted, then pulls the retained suffix.
      if (!isSequence(receipt?.acknowledged) || receipt.acknowledged < sequence) throw new Error("invalid_relay_ack");
    },
  };
}
