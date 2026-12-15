import { readRuntimeRelease } from "./runtime_release.ts";
import { redactOutbound } from "./text_redact.ts";

export type LogContext = { component?: string; errorKey?: string; workId?: string; channelId?: string; repo?: string; level?: "warn" | "error" };

/** Log the first occurrence immediately. Coalesce retries, with a bounded number of active keys. */
export function createRuntimeLog(releaseSha: string | null, now = Date.now, write = (line: string) => console.error(line)) {
  const retries = new Map<string, { next: number; delay: number; suppressed: number }>();
  return (message: string, error?: unknown, context: LogContext = {}) => {
    const { component = "discord_bot", errorKey = message, level = "error", workId, channelId, repo } = context;
    const time = now();
    const key = JSON.stringify([component, errorKey]);
    const prior = retries.get(key);
    if (prior && time < prior.next) { prior.suppressed++; return; }
    const delay = prior && time - prior.next < 3_600_000 ? Math.min(prior.delay * 2, 3_600_000) : 60_000;
    if (!prior && retries.size >= 512) retries.delete(retries.keys().next().value!);
    retries.set(key, { next: time + delay, delay, suppressed: 0 });
    // Keep exception messages and stack traces out of logs, including during startup.
    write(JSON.stringify({ ts: new Date(time).toISOString(), releaseSha, component, level,
      errorKey: redactOutbound(errorKey), message: redactOutbound(message), workId, channelId, repo,
      error: error instanceof Error ? error.name : error === undefined ? undefined : typeof error,
      suppressed: prior?.suppressed ?? 0 }));
  };
}

export const runtimeLog = createRuntimeLog(readRuntimeRelease().sha);
