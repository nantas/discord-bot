import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { isIP, SocketAddress } from "node:net";
import { fileURLToPath } from "node:url";
import { isSequence, normalizePointer, parseJson } from "./pointer.ts";
import { RelayStore } from "./store.ts";

export const defaults = {
  maxBodyBytes: 2 * 1024 * 1024,
  maxEvents: 20_000,
  maxReceipts: 100_000,
  eventRetentionMs: 24 * 60 * 60 * 1_000,
  receiptRetentionMs: 7 * 24 * 60 * 60 * 1_000,
  webhookRatePerSecond: 20,
  webhookSourceRatePerSecond: 20,
};

const maxWaitSeconds = 20;
const maxPageSize = 100;
const maxWaitingPulls = 32;
const maxWebhookBodies = 16;
const maxWebhookBodiesPerSource = 4;
const maxWebhookSources = 1024;
const maxForwardedForLength = 1024;

type TokenBucket = { tokens: number; refilledAt: number };
type WebhookSource = TokenBucket & { reading: number };

class RequestError extends Error {
  readonly status: number;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export type RelayOptions = {
  databasePath: string;
  webhookSecret: string;
  consumerId: string;
  consumerToken: string;
  limits?: Partial<typeof defaults>;
  trustProxy?: boolean;
  now?: () => number;
  log?: (record: Record<string, number | string>) => void;
  faults?: { beforeCommit?: () => void; afterCommit?: () => void };
};

function header(req: IncomingMessage, name: string): string | undefined {
  const values = req.headersDistinct[name];
  if (values?.length === 1) return values[0];
}

function webhookSourceAddress(req: IncomingMessage, trustProxy: boolean): string {
  const peer = (req.socket.remoteAddress ?? "unknown").replace(/^::ffff:/, "");
  const localProxy = peer === "127.0.0.1" || peer === "::1";
  if (!trustProxy || !localProxy) return peer;

  const forwarded = header(req, "x-forwarded-for");
  if (!forwarded || forwarded.length > maxForwardedForLength) return peer;
  // Trust one loopback proxy. Its immediate client is the rightmost forwarded hop.
  const client = forwarded.slice(forwarded.lastIndexOf(",") + 1).trim();
  const family = isIP(client);
  if (family === 4) return client;
  if (family === 6) {
    const address = new SocketAddress({ address: client.split("%", 1)[0], family: "ipv6" }).address;
    return address.startsWith("::ffff:") ? address.slice(7) : address;
  }
  return peer;
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  if (Number(req.headers["content-length"]) > limit) throw new RequestError(413, "body_too_large");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) throw new RequestError(413, "body_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function respond(res: ServerResponse, status: number, result: object): void {
  if (res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(result));
}

function integerParam(params: URLSearchParams, key: string, defaultValue?: number): number {
  const values = params.getAll(key);
  if (!values.length && defaultValue !== undefined) return defaultValue;
  const value = Number(values[0]);
  if (values.length !== 1 || !/^(0|[1-9]\d*)$/.test(values[0]) || !isSequence(value)) {
    throw new RequestError(400, `invalid_${key}`);
  }
  return value;
}

export function createRelay(options: RelayOptions): Server {
  const limits = { ...defaults, ...options.limits };
  for (const [key, value] of Object.entries(limits)) {
    if (!isSequence(value) || (value === 0 && key !== "eventRetentionMs")) throw new Error(`invalid_${key}`);
  }
  if (!options.webhookSecret || !/^[A-Za-z0-9_.-]{1,128}$/.test(options.consumerId) ||
    !/^[\x21-\x7e]+$/.test(options.consumerToken) || options.consumerToken === options.webhookSecret) {
    throw new Error("invalid_relay_credentials");
  }

  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const store = new RelayStore(options.databasePath, options.consumerId, limits);
  const tokenHash = createHash("sha256").update(options.consumerToken).digest();
  const waiting = new Set<() => void>();
  let capacityStatus: string | undefined;
  let webhookBodies = 0;
  const webhookSources = new Map<string, WebhookSource>();
  const verifiedBudget = { tokens: limits.webhookRatePerSecond, refilledAt: performance.now() };

  function observeCapacity(): void {
    const capacity = store.capacity();
    if (capacity.status !== capacityStatus) {
      capacityStatus = capacity.status;
      log({ event: "relay_capacity", ...capacity });
    }
  }

  function maintain(): void {
    try {
      store.maintain(now());
      observeCapacity();
    } catch {
      log({ event: "relay_maintenance_failed" });
    }
  }

  function authenticate(req: IncomingMessage): void {
    const authorization = header(req, "authorization");
    if (!authorization?.startsWith("Bearer ") || header(req, "x-relay-consumer") !== options.consumerId ||
      !timingSafeEqual(tokenHash, createHash("sha256").update(authorization.slice(7)).digest())) {
      throw new RequestError(401, "unauthorized");
    }
  }

  function chargeWebhook(res: ServerResponse, bucket: TokenBucket, rate: number): void {
    const refillTime = performance.now();
    bucket.tokens = Math.min(rate, bucket.tokens + (refillTime - bucket.refilledAt) * rate / 1_000);
    bucket.refilledAt = refillTime;
    if (bucket.tokens < 1) {
      res.setHeader("retry-after", "1");
      throw new RequestError(429, "rate_limited");
    }
    bucket.tokens--;
  }

  function sourceBudget(address: string): WebhookSource {
    const existing = webhookSources.get(address);
    if (existing) {
      webhookSources.delete(address);
      webhookSources.set(address, existing);
      return existing;
    }
    if (webhookSources.size >= maxWebhookSources) {
      for (const [key, source] of webhookSources) {
        if (source.reading === 0) {
          webhookSources.delete(key);
          break;
        }
      }
    }
    const source = { tokens: limits.webhookSourceRatePerSecond, refilledAt: performance.now(), reading: 0 };
    webhookSources.set(address, source);
    return source;
  }

  async function webhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const source = sourceBudget(webhookSourceAddress(req, options.trustProxy === true));
    chargeWebhook(res, source, limits.webhookSourceRatePerSecond);
    const signature = header(req, "x-hub-signature-256");
    if (!signature || !/^sha256=[a-fA-F0-9]{64}$/.test(signature)) throw new RequestError(401, "invalid_signature");
    if (source.reading >= maxWebhookBodiesPerSource) {
      res.setHeader("retry-after", "1");
      throw new RequestError(429, "too_many_source_webhooks");
    }
    if (webhookBodies >= maxWebhookBodies) {
      res.setHeader("retry-after", "1");
      throw new RequestError(503, "too_many_webhook_requests");
    }
    webhookBodies++;
    source.reading++;
    const body = await readBody(req, limits.maxBodyBytes).finally(() => {
      webhookBodies--;
      source.reading--;
    });
    const expected = createHmac("sha256", options.webhookSecret).update(body).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) throw new RequestError(401, "invalid_signature");
    chargeWebhook(res, verifiedBudget, limits.webhookRatePerSecond);

    const deliveryId = header(req, "x-github-delivery");
    const event = header(req, "x-github-event");
    if (!deliveryId || !/^[A-Za-z0-9-]{1,128}$/.test(deliveryId) || !event || !/^[a-z0-9_]{1,64}$/.test(event)) {
      throw new RequestError(400, "invalid_event_headers");
    }
    const received = now();
    const pointer = normalizePointer(body, deliveryId, event, new Date(received).toISOString());
    if (!pointer) throw new RequestError(400, "invalid_payload");

    const result = store.ingest(pointer, received, options.faults?.beforeCommit);
    if (result && !result.duplicate) {
      for (const wake of waiting) wake();
      options.faults?.afterCommit?.();
    }
    observeCapacity();
    if (!result) {
      res.setHeader("retry-after", "60");
      throw new RequestError(503, "queue_full");
    }
    respond(res, result.duplicate ? 200 : 202, result);
  }

  function waitForEvent(res: ServerResponse, seconds: number): Promise<void> {
    if (res.destroyed) return Promise.resolve();
    if (waiting.size >= maxWaitingPulls) throw new RequestError(503, "too_many_waiting_pulls");
    return new Promise((resolve) => {
      const timer = setTimeout(wake, seconds * 1_000);
      res.once("close", wake);
      waiting.add(wake);

      function wake(): void {
        clearTimeout(timer);
        res.off("close", wake);
        waiting.delete(wake);
        resolve();
      }
    });
  }

  async function pull(res: ServerResponse, params: URLSearchParams): Promise<void> {
    const after = integerParam(params, "after");
    const limit = integerParam(params, "limit", maxPageSize);
    const wait = integerParam(params, "wait", maxWaitSeconds);
    if (limit < 1 || limit > maxPageSize) throw new RequestError(400, "invalid_limit");
    if (wait > maxWaitSeconds) throw new RequestError(400, "invalid_wait");

    let result = store.pull(after, limit);
    if (result.kind === "ok" && result.events.length === 0 && wait > 0) {
      await waitForEvent(res, wait);
      if (res.destroyed) return;
      result = store.pull(after, limit);
    }
    if (result.kind === "expired") {
      respond(res, 410, { error: "cursor_expired", minAfter: result.minAfter });
    } else if (result.kind === "ahead") {
      respond(res, 409, { error: "cursor_not_delivered", maxAfter: result.maxAfter });
    } else {
      respond(res, 200, { events: result.events, nextAfter: result.events.at(-1)?.sequence ?? after });
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(`http://localhost${req.url ?? "/"}`);
    if (req.method === "GET" && url.pathname === "/healthz") {
      respond(res, 200, { status: "ok", capacity: store.capacity().status });
    } else if (req.method === "POST" && url.pathname === "/v1/github/webhook") {
      await webhook(req, res);
    } else if (req.method === "GET" && url.pathname === "/v1/events") {
      authenticate(req);
      await pull(res, url.searchParams);
    } else if (req.method === "POST" && url.pathname === "/v1/ack") {
      authenticate(req);
      const body = parseJson(await readBody(req, 1_024));
      if (!isSequence(body?.sequence)) throw new RequestError(400, "invalid_sequence");
      const result = store.ack(body.sequence, now());
      if ("maxSequence" in result) {
        respond(res, 409, { error: "ack_not_delivered", maxSequence: result.maxSequence });
      } else {
        respond(res, 200, result);
      }
    } else {
      throw new RequestError(404, "not_found");
    }
  }

  const server = createServer({
    requestTimeout: 15_000,
    headersTimeout: 10_000,
    connectionsCheckingInterval: 1_000,
  }, (req, res) => {
    void route(req, res).catch((error: unknown) => {
      if (res.destroyed) return;
      if (!req.readableEnded) res.setHeader("connection", "close");
      if (error instanceof RequestError) {
        respond(res, error.status, { error: error.message });
      } else {
        log({ event: "relay_request_failed" });
        respond(res, 503, { error: "relay_unavailable" });
      }
    });
  });
  server.maxConnections = 128;
  maintain();
  const maintenance = setInterval(maintain, 30_000).unref();
  server.once("close", () => {
    clearInterval(maintenance);
    store.close();
  });
  return server;
}

if (import.meta.main ?? (process.argv[1] === fileURLToPath(import.meta.url))) {
  const log: NonNullable<RelayOptions["log"]> = (record) => console.log(JSON.stringify(record));
  try {
    const {
      RELAY_DB_PATH, RELAY_WEBHOOK_SECRET, RELAY_CONSUMER_ID, RELAY_CONSUMER_TOKEN,
      RELAY_PORT = "8080", RELAY_TRUST_PROXY = "0",
    } = process.env;
    const port = Number(RELAY_PORT);
    if (!RELAY_DB_PATH || !RELAY_WEBHOOK_SECRET || !RELAY_CONSUMER_ID || !RELAY_CONSUMER_TOKEN ||
      !Number.isInteger(port) || port < 1 || port > 65_535 ||
      (RELAY_TRUST_PROXY !== "0" && RELAY_TRUST_PROXY !== "1")) throw new Error("invalid_relay_config");
    const limits: RelayOptions["limits"] = {};
    for (const [envKey, key] of [
      ["RELAY_MAX_BODY_BYTES", "maxBodyBytes"], ["RELAY_MAX_EVENTS", "maxEvents"],
      ["RELAY_MAX_RECEIPTS", "maxReceipts"], ["RELAY_EVENT_RETENTION_MS", "eventRetentionMs"],
      ["RELAY_RECEIPT_RETENTION_MS", "receiptRetentionMs"], ["RELAY_WEBHOOK_RATE", "webhookRatePerSecond"],
      ["RELAY_WEBHOOK_SOURCE_RATE", "webhookSourceRatePerSecond"],
    ] as const) {
      const value = process.env[envKey];
      if (value !== undefined) {
        if (!/^(0|[1-9]\d*)$/.test(value)) throw new Error("invalid_relay_limit");
        limits[key] = Number(value);
      }
    }
    process.umask(0o077);
    const server = createRelay({
      databasePath: RELAY_DB_PATH, webhookSecret: RELAY_WEBHOOK_SECRET,
      consumerId: RELAY_CONSUMER_ID, consumerToken: RELAY_CONSUMER_TOKEN,
      trustProxy: RELAY_TRUST_PROXY === "1", limits, log,
    });
    server.once("error", () => {
      log({ event: "relay_listen_failed" });
      server.close();
      process.exitCode = 1;
    });
    server.listen(port, "127.0.0.1", () => log({ event: "relay_listening", port }));
    process.once("SIGINT", () => server.close());
    process.once("SIGTERM", () => server.close());
  } catch {
    log({ event: "relay_startup_failed" });
    process.exitCode = 1;
  }
}
