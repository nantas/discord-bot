import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { InvalidPageCursor, maxPageSize, openWebReader } from "./reader.ts";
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

type Secret = string | (() => string | undefined);

export type WebConsoleOptions = Omit<ReaderOptions, "viewerSecret" | "redactionSecrets"> & StreamOptions & {
  host: string;
  port: number;
  viewerSecret: string | (() => string);
  operatorSecret?: Secret;
  redactionSecrets?: readonly (Secret | undefined)[];
  sessionTtlMs?: number;
  renderPage?: (nonce: string) => string;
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

function availableSecret(secret: Secret | undefined) {
  try { return typeof secret === "function" ? secret() : secret; }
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
  const { host, port, viewerSecret, sessionTtlMs = 15 * 60_000, renderPage = () => defaultPage } = options;
  if (host !== "127.0.0.1") throw new Error("invalid_web_console_host");
  if (!Number.isInteger(port) || port < 0 || port > 65_535 || !viewerSecret ||
    !Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 1 || sessionTtlMs > maxTimeout) {
    throw new Error("invalid_web_console_options");
  }
  const sources = [options.operatorSecret, ...(options.redactionSecrets ?? [])];
  const resolvedSecrets = new Set<string>();
  function registerRedactionSecret(secret: string | undefined) {
    if (secret) resolvedSecrets.add(secret);
  }
  for (const source of [viewerSecret, ...sources]) {
    if (typeof source === "string") registerRedactionSecret(source);
  }
  const reader = openWebReader({ ...options, viewerSecret: undefined, redactionSecrets: () => [...resolvedSecrets] });
  const cursorKey = randomBytes(32);
  function cursorSignature(scope: string, payload: string) {
    return createHmac("sha256", cursorKey).update(scope).update("\0").update(payload).digest();
  }
  function pageCursor(raw: string | null, scope: string, size: number) {
    if (raw === null) return;
    const match = /^([0-9.]{1,70})\.([A-Za-z0-9_-]{43})$/.exec(raw);
    if (!match || !timingSafeEqual(cursorSignature(scope, match[1]), Buffer.from(match[2], "base64url"))) throw new InvalidPageCursor();
    const cursor = match[1].split(".").map(integer);
    if (cursor.length !== size || !cursor.every((part) => part !== undefined)) throw new InvalidPageCursor();
    return cursor;
  }
  const stream = createWebStream(reader, options);
  const sessions = new Map<string, Session>();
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

  function events(response: ServerResponse, session: Session, token: string, rawId: string | null) {
    const lastId = rawId === null ? undefined : integer(rawId) ?? -1;
    const subscription = stream.subscribe(lastId, (change) => {
      if (session.expires <= Date.now()) return revoke(token, "auth_expired");
      if (response.writableLength > 256 * 1024) return response.destroy();
      send("changed", { sources: change.sources }, change.id);
    });
    function send(event: string, data: object, id?: number) {
      response.write(`${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
    if (session.expires <= Date.now()) {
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
      session.streams.delete(disconnect);
    }
    const heartbeat = setInterval(() => {
      if (session.expires <= Date.now()) return revoke(token, "auth_expired");
      if (response.writableLength > 256 * 1024) return response.destroy();
      response.write(": keepalive\n\n");
    }, 15_000);
    heartbeat.unref();
    session.streams.add(disconnect);
    response.once("close", cleanup);
    if (session.expires <= Date.now()) return revoke(token, "auth_expired");
    for (const change of subscription.replay) {
      if (session.expires <= Date.now()) return revoke(token, "auth_expired");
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

    if (path === "/v1/auth/session" || path === "/v1/auth/logout") {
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
      const configured = availableSecret(viewerSecret);
      if (!configured) return error(response, 503, "viewer_unavailable");
      registerRedactionSecret(configured);
      if (!timingSafeEqual(hash(configured), hash(secret))) {
        return form ? html(response, 401, loginPage) : error(response, 401, "unauthorized");
      }
      if (didClose) return error(response, 503, "viewer_unavailable");
      for (const source of sources) {
        if (typeof source === "function") registerRedactionSecret(availableSecret(source));
      }
      revoke(token, "auth_expired");
      response.setHeader("Set-Cookie", cookie(newSession(), Math.ceil(sessionTtlMs / 1_000)));
      return form ? response.writeHead(303, { Location: "/" }).end() : response.writeHead(204).end();
    }

    if (path === "/" || path.startsWith("/v1/view/")) {
      if (request.method !== "GET") return onlyMethod(response, "GET");
      if (!loggedIn || !session) return path === "/" ? html(response, 401, loginPage) : error(response, 401, "unauthorized");
      if (path === "/") return html(response, 200, renderPage(nonce));
      if (path === "/v1/view/snapshot") return json(response, 200, stream.snapshot());
      if (path === "/v1/view/events") {
        const ids = request.headersDistinct["last-event-id"];
        return events(response, session, token, ids ? (ids.length === 1 ? ids[0] : "invalid") : url.searchParams.get("cursor"));
      }
      const view = /^\/v1\/view\/(buckets|transactions)\/([^/]+)\/(context|transcript)$/.exec(path);
      if (view) {
        const [, family, rawId, kind] = view;
        const params = url.searchParams;
        const limit = integer(params.get("limit") ?? "50");
        const rawSession = params.get("sessionId") ?? undefined;
        let lookup: string;
        try { lookup = decodeURIComponent(rawId); } catch { return error(response, 400, "invalid_view_id"); }
        if (!limit || params.has("offset") || !lookup || lookup.length > 1500 || /[/\\\u0000]/.test(lookup)) {
          return error(response, 400, "invalid_view_parameters");
        }
        const id = reader.resolveRef(family === "buckets" ? "buckets" : "transactions", lookup);
        if (id === undefined) return error(response, 404, "not_found");
        if (!id || id.length > 256 || /[/\\\u0000]/.test(id)) return error(response, 400, "invalid_view_parameters");
        const workerTranscript = family === "transactions" && kind === "transcript";
        const sessionId = workerTranscript && rawSession !== undefined ? reader.resolveRef("worker-sessions", rawSession, id) : rawSession;
        if (rawSession !== undefined && sessionId === undefined) return error(response, 404, "not_found");
        const scope = JSON.stringify([family, id, kind, sessionId]);
        try {
          const page = { cursor: pageCursor(params.get("cursor"), scope, workerTranscript ? 4 : 2), limit: Math.min(limit, maxPageSize) };
          const result = family === "buckets" ? (kind === "transcript" ? reader.bucketTranscript(id, page) : undefined) :
            kind === "context" ? reader.transactionContext(id, page) : reader.transactionTranscript(id, page, sessionId);
          if (result !== undefined) {
            const { nextCursor, ...data } = result;
            const payload = nextCursor?.join(".");
            return json(response, 200, { ...data, nextCursor: payload ? `${payload}.${cursorSignature(scope, payload).toString("base64url")}` : null });
          }
        } catch (cause) {
          if (cause instanceof InvalidPageCursor) return error(response, 400, "invalid_view_cursor");
          throw cause;
        }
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
