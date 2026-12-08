import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readRuntimeRelease, type RuntimeReleaseInfo } from "../runtime_release.ts";
import { redactLocalPaths } from "../path_redaction.ts";
import { redact } from "./redact.ts";
import { effectSettlements, inboxFilters, InvalidPageCursor, maxPageSize, openWebReader, rawKinds, timelineTypes, transactionFilters, validBucketHour, workFilters } from "./reader.ts";
import type { ReaderOptions } from "./reader.ts";
import { createWebStream } from "./stream.ts";
import type { StreamOptions } from "./stream.ts";

const sessionCookie = "durable_web_viewer";
const maxBodySize = 16 * 1024;
const maxSessions = 256;
const maxTimeout = 2_147_483_647;
const hash = (value: string) => createHash("sha256").update(value).digest();
const loginPage = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Viewer sign-in</title>
<form action="/v1/auth/session" method="post"><label>Viewer secret <input name="secret" type="password" required autofocus></label>
<button type="submit">Sign in</button></form></html>`;
const defaultPage = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Web Console</title>
<a href="/v1/view/snapshot">Snapshot</a></html>`;

type Secret = string | (() => string | undefined | Promise<string | undefined>);

export type WebConsoleOptions = Omit<ReaderOptions, "viewerSecret" | "redactionSecrets"> & StreamOptions & {
  host: string;
  port: number;
  runtime?: RuntimeReleaseInfo & { pid?: number };
  viewerSecret?: Secret;
  requireViewerAuth?: boolean;
  operatorSecret?: Secret;
  redactionSecrets?: readonly (Secret | undefined)[];
  relayRedaction?: { startupSecret: string; refresh?: () => string | undefined | Promise<string | undefined> };
  sessionTtlMs?: number;
  renderPage?: (nonce: string, requireViewerAuth: boolean) => string;
};

type Session = { expires: number; timer: NodeJS.Timeout; streams: Set<(event: "auth_expired" | "closed") => void> };

function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(data));
}

function error(response: ServerResponse, status: number, code: string) { json(response, status, { error: code }); }

function html(response: ServerResponse, status: number, page: string) {
  response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(page);
}

function onlyMethod(response: ServerResponse, method: string) {
  response.setHeader("Allow", method);
  error(response, 405, "method_not_allowed");
}

function integer(value: string): number | undefined {
  return /^(?:0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
}

function queryAllowed(params: URLSearchParams, allowed: string[]) {
  return [...params.keys()].every((key) => allowed.includes(key) && params.getAll(key).length === 1);
}

function member<T extends string>(values: readonly T[], input: string): input is T {
  return (values as readonly string[]).includes(input);
}

function decodedId(raw: string) {
  try {
    const id = decodeURIComponent(raw);
    if (id && id.length <= 1500 && !/[/\\\u0000-\u001f\u007f]/.test(id)) return id;
  } catch { /* invalid percent encoding */ }
}

async function availableSecret(secret: Secret | undefined) {
  try { return typeof secret === "function" ? await secret() : secret; }
  catch { return undefined; }
}

async function readSecret(request: IncomingMessage) {
  const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  const form = contentType === "application/x-www-form-urlencoded";
  if (!form && contentType !== "application/json") return { status: 415, form };
  if (Number(request.headers["content-length"]) > maxBodySize) return { status: 413, form };
  const chunks: Buffer[] = [];
  let size = 0;
  // The iterator leaves the connection open long enough to return 413 if a chunked body exceeds the bound.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodySize) return { status: 413, form };
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString("utf8");
  try {
    if (form) {
      const values = new URLSearchParams(body).getAll("secret");
      return { status: 400, form, secret: values.length === 1 ? values[0] : undefined };
    }
    const payload = JSON.parse(body) as { secret?: unknown } | null;
    return { status: 400, form, secret: typeof payload?.secret === "string" ? payload.secret : undefined };
  } catch {
    return { status: 400, form };
  }
}

export async function startWebConsole(options: WebConsoleOptions) {
  const { host, port, viewerSecret, requireViewerAuth = false, sessionTtlMs = 15 * 60_000, renderPage = () => defaultPage } = options;
  if (host !== "127.0.0.1") throw new Error("invalid_web_console_host");
  if (!Number.isInteger(port) || port < 0 || port > 65_535 || (requireViewerAuth && !viewerSecret) ||
    !Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 1 || sessionTtlMs > maxTimeout) {
    throw new Error("invalid_web_console_options");
  }
  const runtime = options.runtime ?? readRuntimeRelease(new URL("../release.json", import.meta.url));
  const runtimePid = options.runtime?.pid ?? process.pid;
  const sources = [options.operatorSecret, options.relayRedaction?.startupSecret, options.relayRedaction?.refresh,
    ...(options.redactionSecrets ?? [])];
  const resolvedSecrets = new Set<string>();
  function registerRedactionSecret(secret: string | undefined) {
    if (secret) resolvedSecrets.add(secret);
  }
  async function refreshRedactionSecrets() {
    await Promise.all(sources.map(async (source) => {
      if (typeof source === "function") registerRedactionSecret(await availableSecret(source));
    }));
  }
  const loginRefreshes = new Set<Promise<void>>();
  let refreshInFlight: Promise<boolean> | undefined;
  function refreshSecrets() {
    return refreshInFlight ??= (async () => {
      const configured = await availableSecret(viewerSecret);
      if (viewerSecret !== undefined && !configured) return false;
      registerRedactionSecret(configured);
      await refreshRedactionSecrets();
      return true;
    })().finally(() => { refreshInFlight = undefined; });
  }
  for (const source of [viewerSecret, ...sources]) {
    if (typeof source === "string") registerRedactionSecret(source);
  }
  if (!requireViewerAuth) await refreshSecrets();
  const { stateDir, statePath, eventsPath, now, discordGuildId, maxConcurrentTransactions } = options;
  const reader = openWebReader({ stateDir, statePath, eventsPath, now, discordGuildId, maxConcurrentTransactions,
    redactionSecrets: () => [...resolvedSecrets] });
  const cursorKey = randomBytes(32);
  function cursorSignature(scope: string, payload: string) {
    return createHmac("sha256", cursorKey).update(scope).update("\0").update(payload).digest();
  }
  function pageCursor(raw: string | null, scope: string, size: number) {
    if (raw === null) return;
    const match = /^([0-9.-]{1,90})\.([A-Za-z0-9_-]{43})$/.exec(raw);
    if (!match) throw new InvalidPageCursor();
    const signature = Buffer.from(match[2], "base64url");
    if (signature.toString("base64url") !== match[2] || !timingSafeEqual(cursorSignature(scope, match[1]), signature)) throw new InvalidPageCursor();
    const cursor = match[1].split(".").map((part) => part.startsWith("-") ? -(integer(part.slice(1)) ?? NaN) : integer(part));
    if (cursor.length !== size || !cursor.every((part): part is number => Number.isSafeInteger(part))) throw new InvalidPageCursor();
    return cursor;
  }
  function sendPage<T extends { nextCursor: number[] | null }>(response: ServerResponse, params: URLSearchParams,
    scope: string, size: number, read: (page: { cursor?: number[]; limit: number }) => T | undefined, defaultLimit = 30) {
    const limit = integer(params.get("limit") ?? String(defaultLimit));
    if (!limit) return error(response, 400, "invalid_view_parameters");
    try {
      const result = read({ cursor: pageCursor(params.get("cursor"), scope, size), limit: Math.min(limit, maxPageSize) });
      if (result === undefined) return error(response, 404, "not_found");
      const { nextCursor, ...data } = result;
      const payload = nextCursor?.join(".");
      return json(response, 200, { ...data, nextCursor: payload ? `${payload}.${cursorSignature(scope, payload).toString("base64url")}` : null });
    } catch (cause) {
      if (cause instanceof InvalidPageCursor) return error(response, 400, "invalid_view_cursor");
      throw cause;
    }
  }
  const stream = createWebStream(reader, options);
  const sessions = new Map<string, Session>();
  const directStreams = new Set<(event: "closed") => void>();
  let actualPort = port;
  let didClose = false;

  function revoke(token: string, event: "auth_expired" | "closed") {
    const session = sessions.get(token);
    if (!session) return;
    sessions.delete(token);
    clearTimeout(session.timer);
    for (const disconnect of session.streams) disconnect(event);
  }

  function newSession() {
    const oldest = sessions.keys().next().value;
    if (oldest && sessions.size >= maxSessions) revoke(oldest, "auth_expired");
    const token = randomBytes(32).toString("base64url");
    const timer = setTimeout(() => revoke(token, "auth_expired"), sessionTtlMs);
    timer.unref();
    sessions.set(token, { expires: Date.now() + sessionTtlMs, timer, streams: new Set() });
    return token;
  }

  const cookie = (value: string, age: number) => `${sessionCookie}=${value}; Max-Age=${age}; HttpOnly; SameSite=Strict; Path=/`;

  function events(response: ServerResponse, session: Session | undefined, token: string, rawId: string | null) {
    const expired = () => session !== undefined && session.expires <= Date.now();
    const lastId = rawId === null ? undefined : integer(rawId) ?? -1;
    const subscription = stream.subscribe(lastId, (change) => {
      if (expired()) return revoke(token, "auth_expired");
      if (response.writableLength > 256 * 1024) return response.destroy();
      send("changed", { sources: change.sources }, change.id);
    });
    function send(event: string, data: object, id?: number) {
      response.write(`${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
    if (expired()) {
      subscription.unsubscribe?.();
      revoke(token, "auth_expired");
      return error(response, 401, "unauthorized");
    }
    response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive" });
    response.flushHeaders();
    if ("resync" in subscription) {
      send("resync", { cursor: subscription.cursor });
      return response.end();
    }
    function disconnect(reason: "auth_expired" | "closed") {
      cleanup();
      if (reason === "auth_expired") {
        if (response.writableNeedDrain) return response.destroy();
        send(reason, {});
      }
      response.end();
    }
    function cleanup() {
      subscription.unsubscribe?.();
      clearInterval(heartbeat);
      if (session) session.streams.delete(disconnect);
      else directStreams.delete(disconnect);
    }
    const heartbeat = setInterval(() => {
      if (expired()) return revoke(token, "auth_expired");
      if (response.writableLength > 256 * 1024) return response.destroy();
      response.write(": keepalive\n\n");
    }, 15_000);
    heartbeat.unref();
    if (session) session.streams.add(disconnect);
    else directStreams.add(disconnect);
    response.once("close", cleanup);
    if (expired()) return revoke(token, "auth_expired");
    for (const change of subscription.replay) {
      if (expired()) return revoke(token, "auth_expired");
      if (response.writableLength > 256 * 1024) return response.destroy();
      send("changed", { sources: change.sources }, change.id);
    }
    if (subscription.replay.length === 0) response.write(": connected\n\n");
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const nonce = randomBytes(18).toString("base64");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Pragma", "no-cache");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "same-origin");
    response.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
      "connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");

    const targetHost = request.headers.host;
    if (request.headersDistinct.host?.length !== 1 || (targetHost !== `127.0.0.1:${actualPort}` && targetHost !== `localhost:${actualPort}`)) {
      return error(response, 400, "invalid_host");
    }
    const targetOrigin = `http://${targetHost}`;
    const origin = request.headers.origin;
    const fetchSite = request.headers["sec-fetch-site"];
    if ((origin !== undefined && origin !== targetOrigin) || (request.headersDistinct.origin?.length ?? 0) > 1 ||
      (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none")) {
      return error(response, 403, "invalid_origin");
    }
    const target = request.url;
    if (!target?.startsWith("/") || target.startsWith("//") || /[\\#]/.test(target)) return error(response, 400, "invalid_url");
    const url = new URL(target, targetOrigin);
    const path = url.pathname;
    const token = request.headers.cookie?.match(/(?:^|;\s*)durable_web_viewer=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1] ?? "";
    const session = sessions.get(token);
    const loggedIn = session !== undefined && session.expires > Date.now();
    if (session && !loggedIn) revoke(token, "auth_expired");

    if (requireViewerAuth && (path === "/v1/auth/session" || path === "/v1/auth/logout")) {
      if (request.method !== "POST") return onlyMethod(response, "POST");
      if (origin !== targetOrigin) return error(response, 403, "invalid_origin");
      if (url.search) return error(response, 400, "invalid_query");
      if (path === "/v1/auth/logout") {
        if (!loggedIn) return error(response, 401, "unauthorized");
        revoke(token, "auth_expired");
        response.setHeader("Set-Cookie", cookie("", 0));
        return response.writeHead(204).end();
      }
      const { status, form, secret } = await readSecret(request);
      if (secret === undefined) {
        if (status === 413) response.setHeader("Connection", "close");
        return error(response, status, "invalid_credentials_body");
      }
      const configured = await availableSecret(viewerSecret);
      if (!configured) return error(response, 503, "viewer_unavailable");
      registerRedactionSecret(configured);
      if (!timingSafeEqual(hash(configured), hash(secret))) {
        return form ? html(response, 401, loginPage) : error(response, 401, "unauthorized");
      }
      if (didClose) return error(response, 503, "viewer_unavailable");
      const refresh = refreshRedactionSecrets();
      loginRefreshes.add(refresh);
      try { await refresh; }
      finally { loginRefreshes.delete(refresh); }
      if (response.destroyed) return;
      if (didClose) return error(response, 503, "viewer_unavailable");
      revoke(token, "auth_expired");
      response.setHeader("Set-Cookie", cookie(newSession(), Math.ceil(sessionTtlMs / 1_000)));
      return form ? response.writeHead(303, { Location: "/" }).end() : response.writeHead(204).end();
    }

    if (path === "/" || path.startsWith("/v1/view/")) {
      if (request.method !== "GET") return onlyMethod(response, "GET");
      if (requireViewerAuth && !loggedIn) return path === "/" ? html(response, 401, loginPage) : error(response, 401, "unauthorized");
      if (path === "/") return html(response, 200, renderPage(nonce, requireViewerAuth));
      if (!requireViewerAuth) {
        const available = await refreshSecrets();
        if (response.destroyed) return;
        if (!available || didClose) return error(response, 503, "viewer_unavailable");
      } else {
        while (loginRefreshes.size) {
          await Promise.all(loginRefreshes);
          if (response.destroyed) return;
          if (didClose) return error(response, 503, "viewer_unavailable");
          if (!session || sessions.get(token) !== session || session.expires <= Date.now()) return error(response, 401, "unauthorized");
        }
      }
      if (path === "/v1/view/snapshot") {
        const sourceRef = runtime.sourceRef === null ? null : redact(redactLocalPaths(runtime.sourceRef, true), [...resolvedSecrets]);
        return json(response, 200, { ...stream.snapshot(), runtime: { ...runtime, sourceRef, pid: runtimePid } });
      }
      if (path === "/v1/view/events") {
        const ids = request.headersDistinct["last-event-id"];
        return events(response, session, token, ids ? (ids.length === 1 ? ids[0] : "invalid") : url.searchParams.get("cursor"));
      }
      const params = url.searchParams;
      const pageKeys = ["cursor", "limit"];
      if (path === "/v1/view/timeline") {
        const requested = params.get("types")?.split(",") ?? timelineTypes;
        const types = timelineTypes.filter((type) => requested.includes(type));
        if (!queryAllowed(params, [...pageKeys, "types"]) || types.length !== requested.length) return error(response, 400, "invalid_view_parameters");
        return sendPage(response, params, JSON.stringify(["timeline", ...types]), 3, (page) => reader.timeline(types, page));
      }
      if (path === "/v1/view/inbox") {
        const filter = params.get("filter") ?? "all";
        if (!queryAllowed(params, [...pageKeys, "filter"]) || !member(inboxFilters, filter)) return error(response, 400, "invalid_view_parameters");
        return sendPage(response, params, `inbox:${filter}`, 1, (page) => reader.inbox(filter, page));
      }
      if (path === "/v1/view/transactions") {
        const status = params.get("status") ?? "all";
        if (!queryAllowed(params, [...pageKeys, "status"]) || !member(transactionFilters, status)) return error(response, 400, "invalid_view_parameters");
        return sendPage(response, params, `transactions:${status}`, 2, (page) => reader.transactions(status, page));
      }
      if (path === "/v1/view/buckets") {
        if (!queryAllowed(params, pageKeys)) return error(response, 400, "invalid_view_parameters");
        return sendPage(response, params, "buckets", 1, reader.buckets);
      }
      if (path === "/v1/view/dialogue-buckets") {
        if (!queryAllowed(params, pageKeys)) return error(response, 400, "invalid_view_parameters");
        return sendPage(response, params, "dialogue-buckets", 1, reader.dialogueBuckets);
      }
      if (path === "/v1/view/works") {
        const filter = params.get("filter") ?? "all";
        if (!queryAllowed(params, [...pageKeys, "filter"]) || !member(workFilters, filter)) return error(response, 400, "invalid_view_parameters");
        return sendPage(response, params, `works:${filter}`, 1, (page) => reader.works(filter, page));
      }
      if (path === "/v1/view/effects") {
        const settlement = params.get("settlement") ?? "all";
        if (!queryAllowed(params, [...pageKeys, "settlement"]) || !member(effectSettlements, settlement)) {
          return error(response, 400, "invalid_view_parameters");
        }
        return sendPage(response, params, `effects:${settlement}`, 1, (page) => reader.effects(settlement, page));
      }
      const workView = /^\/v1\/view\/works\/([^/]+)\/(overview|transcript)$/.exec(path);
      if (workView) {
        const [, rawWorkId, kind] = workView;
        const lookup = decodedId(rawWorkId);
        const allowed = kind === "transcript" ? pageKeys : [];
        if (!lookup || !queryAllowed(params, allowed)) return error(response, 400, "invalid_view_parameters");
        const id = reader.resolveRef("works", lookup);
        if (!id || id.length > 256 || /[/\\\u0000-\u001f\u007f]/.test(id)) return error(response, 400, "invalid_view_parameters");
        if (kind === "overview") {
          const overview = reader.workOverview(id);
          return overview ? json(response, 200, overview) : error(response, 404, "not_found");
        }
        return sendPage(response, params, `works:${id}:transcript`, 1, (page) => reader.workTranscript(id, page));
      }
      const dialogueView = /^\/v1\/view\/dialogue-buckets\/([^/]+)\/transcript$/.exec(path);
      if (dialogueView) {
        const ref = decodedId(dialogueView[1]);
        if (!ref || !queryAllowed(params, pageKeys)) return error(response, 400, "invalid_view_parameters");
        const id = reader.resolveRef("dialogue-buckets", ref);
        if (!id || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return error(response, 404, "not_found");
        return sendPage(response, params, `dialogue-buckets:${id}`, 2, page => reader.dialogueTranscript(Number(id), page));
      }
      if (path.startsWith("/v1/view/raw/")) {
        const match = /^\/v1\/view\/raw\/([^/]+)\/([^/]+)$/.exec(path);
        const kind = match?.[1] ?? "";
        const lookup = match && decodedId(match[2]);
        if (!lookup || !member(rawKinds, kind) || !queryAllowed(params, [])) return error(response, 400, "invalid_view_parameters");
        const id = reader.resolveRef("raw", lookup, kind);
        if (id === undefined) return error(response, 404, "not_found");
        const result = reader.raw(kind, lookup, id);
        if (result?.invalid) return error(response, 400, "invalid_view_parameters");
        return result ? json(response, 200, result.data) : error(response, 404, "not_found");
      }
      const view = /^\/v1\/view\/(buckets|transactions)\/([^/]+)\/(context|evidence|transcript|overview|ledger)$/.exec(path);
      if (view) {
        const [, family, rawId, kind] = view;
        const bucket = family === "buckets";
        const contextItems = kind === "context" || kind === "evidence";
        if (bucket && contextItems || !bucket && kind === "ledger") return error(response, 404, "not_found");
        const lookup = decodedId(rawId);
        const workerTranscript = !bucket && kind === "transcript";
        const allowed = kind === "overview" ? [] : workerTranscript ? [...pageKeys, "sessionId"] : pageKeys;
        if (!lookup || !queryAllowed(params, allowed)) return error(response, 400, "invalid_view_parameters");
        const id = reader.resolveRef(bucket ? "buckets" : "transactions", lookup);
        if (id === undefined) return error(response, 404, "not_found");
        if (bucket ? !validBucketHour(id) : !id || id.length > 256 || /[/\\\u0000-\u001f\u007f]/.test(id)) {
          return error(response, 400, "invalid_view_parameters");
        }
        if (kind === "overview") {
          const overview = bucket ? reader.bucketOverview(id) : reader.transactionOverview(id);
          return overview ? json(response, 200, overview) : error(response, 404, "not_found");
        }
        const rawSession = params.get("sessionId");
        const sessionId = rawSession === null ? undefined : reader.resolveRef("worker-sessions", rawSession, id);
        if (rawSession !== null && sessionId === undefined) return error(response, 404, "not_found");
        if (sessionId !== undefined && (!sessionId || sessionId.length > 256 || /[/\\\u0000-\u001f\u007f]/.test(sessionId))) {
          return error(response, 400, "invalid_view_parameters");
        }
        const scope = JSON.stringify([family, id, kind, sessionId]);
        const cursorSize = workerTranscript ? 4 : contextItems ? 3 : 2;
        return sendPage(response, params, scope, cursorSize, (page) => {
          if (bucket) return kind === "ledger" ? reader.hourlyLedger(id, page) : reader.bucketTranscript(id, page);
          if (kind === "evidence") return reader.transactionEvidence(id, page);
          return kind === "context" ? reader.transactionContext(id, page) : reader.transactionTranscript(id, page, sessionId);
        }, contextItems ? 50 : kind === "ledger" ? 20 : 30);
      }
    }
    return error(response, 404, "not_found");
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else error(response, 503, "viewer_unavailable");
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host, port }, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
  } catch (cause) {
    stream.close();
    reader.close();
    throw cause;
  }
  const address = server.address();
  if (address && typeof address === "object") actualPort = address.port;

  let closing: Promise<void> | undefined;
  function close() {
    if (closing) return closing;
    didClose = true;
    stream.close();
    for (const token of sessions.keys()) revoke(token, "closed");
    for (const disconnect of directStreams) disconnect("closed");
    reader.close();
    closing = new Promise<void>((resolve, reject) => {
      const forceClose = setTimeout(() => server.closeAllConnections(), 1_000);
      forceClose.unref();
      server.close((cause) => {
        clearTimeout(forceClose);
        if (cause) reject(cause);
        else resolve();
      });
    });
    return closing;
  }
  return { port: actualPort, notify: stream.notify, registerRedactionSecret, close };
}
