import { createServer } from "node:http";
import type { RuntimeReleaseInfo } from "./runtime_release.ts";

export interface HealthSnapshot {
  ok: boolean;
  ready: boolean;
  pid: number;
  startedAt: number;
  release: RuntimeReleaseInfo;
  worksCount: number;
  gatesCount: number;
  frictionsCount: number;
  runtimeVersion: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidHealthSnapshot(snapshot: unknown): snapshot is HealthSnapshot {
  if (!record(snapshot)) return false;
  const { ok, ready, pid, startedAt, release, worksCount, gatesCount, frictionsCount, runtimeVersion } = snapshot;
  return typeof ok === "boolean" &&
    typeof ready === "boolean" &&
    Number.isSafeInteger(pid) && (pid as number) > 0 &&
    Number.isSafeInteger(startedAt) && (startedAt as number) >= 0 &&
    record(release) && typeof release.mode === "string" &&
    Number.isSafeInteger(worksCount) && (worksCount as number) >= 0 &&
    Number.isSafeInteger(gatesCount) && (gatesCount as number) >= 0 &&
    Number.isSafeInteger(frictionsCount) && (frictionsCount as number) >= 0 &&
    Number.isSafeInteger(runtimeVersion) && (runtimeVersion as number) >= 1;
}

export interface HealthServerOptions {
  host?: string;
  port?: number;
  getSnapshot: () => HealthSnapshot | Promise<HealthSnapshot>;
}

export async function startHealthServer({ host = "127.0.0.1", port = 0, getSnapshot }: HealthServerOptions) {
  if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
    throw new Error("health_server_loopback_only");
  }
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && (pathname === "/health" || pathname === "/api/status")) {
      try {
        const body = JSON.stringify(await getSnapshot());
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(body);
      } catch {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end('{"ok":false,"error":"health_snapshot_failed"}');
      }
      return;
    }
    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end('{"error":"not_found"}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("health_server_address_unavailable");
  }
  return {
    host,
    port: address.port,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
