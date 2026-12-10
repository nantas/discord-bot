import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ControlPolicy } from "./policy_provider.ts";
import { Watchdog, type Anomaly, type WatchedState } from "./watchdog.ts";

const base = { knownSecrets: ["watchdog-secret-value"] } as unknown as ControlPolicy;
const work = (workId: string, ageMs: number, now: number) => ({ workId, repo: "owner/project", status: "running", updatedAt: new Date(now - ageMs).toISOString() });
const hour = 3_600_000;

function state(works: ReturnType<typeof work>[], effects: { effectId: string; workId: string; kind: string }[] = []) {
  const frictions: { kind: string; summary: string }[] = [];
  const watched: WatchedState = { listActiveWorks: () => works, listUnknownEffects: () => effects,
    recordFriction: input => { frictions.push({ kind: input.kind, summary: input.summary }); return undefined; } };
  return { watched, frictions };
}

const quiet = { relayCursor: () => undefined, discordReady: () => true, hcExec: async () => '{"terminals":[]}' };

test("one pass reports each anomaly kind from read-only state", async () => {
  const now = Date.parse("2026-03-01T00:00:00.000Z");
  const checks: string[] = [];
  const watchdog = new Watchdog({ ...quiet, now: () => now, relayStallMs: 1_000, workStallMs: hour,
    relayCursor: () => ({ consumerId: "unit", receivedAt: new Date(now - 2_000).toISOString() }), discordReady: () => false,
    hcExec: async args => { checks.push(args.join(" ")); return "not json"; } });
  const s = state([work("w_stalled", 2 * hour, now), work("w_fresh", 60_000, now)], [{ effectId: "e1", workId: "w_fresh", kind: "herdr_work_start" }]);
  const found = await watchdog.checkOnce(s.watched.listActiveWorks(), s.watched.listUnknownEffects());
  assert.deepEqual(found.map(anomaly => anomaly.kind).sort(), ["discord_not_ready", "herdr_inventory_unavailable", "relay_stalled", "unknown_effect", "work_timeout"]);
  assert.deepEqual(checks, ["ls --all --json"], "inventory is read only through herdr_inventory's command");
  assert.equal(found.find(anomaly => anomaly.kind === "work_timeout")!.details?.workId, "w_stalled");
  const clean = await new Watchdog({ ...quiet, now: () => now }).checkOnce([], []);
  assert.deepEqual(clean, []);
});

test("consecutive errors are flagged only at the threshold and reset by a success", async () => {
  const watchdog = new Watchdog({ ...quiet, errorThreshold: 3 });
  watchdog.recordError("relay");
  watchdog.recordError("relay");
  assert.deepEqual(await watchdog.checkOnce([], []), []);
  watchdog.recordError("relay");
  watchdog.recordError("discord");
  const found = await watchdog.checkOnce([], []);
  assert.deepEqual(found.map(anomaly => (anomaly as Anomaly).key), ["repeated_errors:relay"]);
  watchdog.recordSuccess("relay");
  assert.deepEqual(await watchdog.checkOnce([], []), []);
});

test("frictions and alerts are recorded once per anomaly and repeat interval, and a cleared anomaly can return", async () => {
  let now = Date.parse("2026-03-01T00:00:00.000Z");
  const alerts: string[] = [];
  const watchdog = new Watchdog({ ...quiet, now: () => now, repeatMs: 1_000, relayStallMs: 0,
    relayCursor: () => ({ consumerId: "unit", receivedAt: new Date(now - 5_000).toISOString() }) });
  const s = state([work("w_stalled", 2 * hour, now)]);
  const raised = await watchdog.reportOnce(base, s.watched, async content => { alerts.push(content); });
  assert.deepEqual(raised.map(anomaly => anomaly.kind), ["relay_stalled", "work_timeout"]);
  assert.deepEqual(s.frictions.map(friction => friction.kind), ["relay_stalled", "work_timeout"]);
  assert.match(alerts[0]!, /^\*\*控制面巡检\*\*：Relay 游标长时间未前进\n\{"consumerId":"unit","lastReceivedAt":".*"\}$/);
  assert.deepEqual(await watchdog.reportOnce(base, s.watched, async content => { alerts.push(content); }), [], "nothing new inside the repeat interval");
  now += 999;
  assert.deepEqual(await watchdog.reportOnce(base, s.watched), [], "still inside the repeat interval");
  now += 2;
  assert.deepEqual((await watchdog.reportOnce(base, s.watched)).map(anomaly => anomaly.kind), ["relay_stalled", "work_timeout"], "a persisting anomaly is re-raised once the interval has passed");
  assert.deepEqual(await watchdog.reportOnce(base, state([]).watched, async () => assert.fail("no alert")), [], "a cleared anomaly raises nothing");
  now += 60_000;
  const again = await watchdog.reportOnce(base, state([]).watched);
  assert.deepEqual(again.map(anomaly => anomaly.kind), ["relay_stalled"], "a returning anomaly is raised again");
});

test("alerts are redacted and a failing alert sink never breaks the pass", async () => {
  const watchdog = new Watchdog({ ...quiet, relayStallMs: 0, relayCursor: () => ({ consumerId: "unit", receivedAt: "2020-01-01T00:00:00.000Z" }) });
  const alerts: string[] = [];
  await watchdog.reportOnce(base, state([]).watched, async content => { alerts.push(content); throw new Error("discord down"); });
  assert.deepEqual(alerts, ["**控制面巡检**：Relay 游标长时间未前进\n{\"consumerId\":\"unit\",\"lastReceivedAt\":\"2020-01-01T00:00:00.000Z\"}"]);
  const leaked = await new Watchdog({ ...quiet, relayStallMs: 0, relayCursor: () => ({ consumerId: "watchdog-secret-value", receivedAt: "2020-01-01T00:00:00.000Z" }) })
    .reportOnce(base, state([]).watched, async content => { alerts.push(content); });
  assert.equal(leaked.length, 1);
  assert.ok(!alerts.at(-1)!.includes("watchdog-secret-value"));
});

test("the independent timer keeps ticking through failing checks until the signal aborts", async context => {
  const shutdown = new AbortController();
  context.after(() => shutdown.abort());
  let ticks = 0;
  const watchdog = new Watchdog({ ...quiet, intervalMs: 5 });
  watchdog.start(shutdown.signal, async () => { ticks++; if (ticks === 1) throw new Error("transient"); });
  await new Promise(resolve => setTimeout(resolve, 120));
  shutdown.abort();
  await watchdog.stop();
  assert.ok(ticks >= 3, `expected repeated ticks, got ${ticks}`);
});
