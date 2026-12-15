import { EventEmitter } from "node:events";
import { Client, Events, Status } from "discord.js";
import { trackDiscordReadiness } from "./discord_bot.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ControlPolicy } from "./policy_provider.ts";
import { Watchdog, type Anomaly, type WatchedState } from "./watchdog.ts";
import { createRuntimeLog } from "./runtime_log.ts";
import { herdrTerminalName } from "./herdr_inventory.ts";

const base = { knownSecrets: ["watchdog-secret-value"] } as unknown as ControlPolicy;
const work = (workId: string, ageMs: number, now: number, extra: Partial<{ status: string; herdrAddress: string }> = {}) =>
  ({ workId, repo: "owner/project", status: "running", updatedAt: new Date(now - ageMs).toISOString(), ...extra });
const hour = 3_600_000;

function state(works: ReturnType<typeof work>[], effects: { effectId: string; workId: string; kind: string }[] = []) {
  const frictions: { kind: string; summary: string }[] = [];
  const watched: WatchedState = { listActiveWorks: () => works, listUnknownEffects: () => effects,
    recordFriction: input => { frictions.push({ kind: input.kind, summary: input.summary }); return undefined; } };
  return { watched, frictions };
}

test("a hibernated lease with an empty inventory and old updatedAt raises nothing and never calls hcExec", async () => {
  const now = Date.parse("2026-03-01T00:00:00.000Z");
  const calls: string[] = [];
  const watchdog = new Watchdog({ ...quiet, now: () => now, workStallMs: hour,
    hcExec: async args => { calls.push(args.join(" ")); return '{"terminals":[]}'; } });
  const found = await watchdog.checkOnce([work("w_hib", 8 * hour, now, { status: "hibernated", herdrAddress: "t1" })], []);
  assert.deepEqual(found, [], "hibernated leases expect zero live terminals and are never timed out");
  assert.deepEqual(calls, [], "the inventory is not even read when only hibernated leases exist");
});

function inventoryState(works: ReturnType<typeof work>[]) {
  const watched: WatchedState = { listActiveWorks: () => works, listUnknownEffects: () => [], recordFriction: () => undefined };
  const hcExec = async () => '{"terminals":[{"address":"t1","state":"live","name":"' + herdrTerminalName("w_live") + '"},{"address":"t3","state":"finished","name":"' + herdrTerminalName("w_finished") + '"}],"hidden_finished":0}';
  return { watched, hcExec };
}

test("terminal-backed works whose terminal is absent or finished raise herdr_dead, and idle_warm with a live terminal is quiet", async () => {
  const now = Date.parse("2026-03-01T00:00:00.000Z");
  const liveWork = work("w_live", 8 * hour, now, { status: "idle_warm", herdrAddress: "t1" });
  const absent = work("w_absent", 60_000, now, { status: "running", herdrAddress: "t2" });
  const finished = work("w_finished", 60_000, now, { status: "blocked", herdrAddress: "t3" });
  const unmatched = work("w_unmatched", 60_000, now, { status: "running", herdrAddress: "t1" }); // address live but name mismatch
  const s = inventoryState([liveWork, absent, finished, unmatched]);
  const watchdog = new Watchdog({ relayCursor: () => undefined, discordReady: () => true, hcExec: s.hcExec, now: () => now, workStallMs: hour });
  const found = await watchdog.checkOnce(s.watched.listActiveWorks(), []);
  assert.deepEqual(found.map(anomaly => anomaly.kind), ["herdr_dead", "herdr_dead", "herdr_dead"]);
  const absentAnomaly = found[0]!;
  assert.equal(absentAnomaly.key, "herdr_dead:w_absent");
  assert.deepEqual(absentAnomaly.details, { workId: "w_absent", repo: "owner/project", status: "running", herdrAddress: "t2", terminalState: "absent" });
  assert.equal(found[1]!.details?.terminalState, "finished");
  assert.equal(found[2]!.details?.terminalState, "ownership_mismatch", "a live terminal with a mismatched name is an ownership mismatch, not absence");
  assert.ok(!found.some(anomaly => anomaly.kind === "work_timeout"), "idle_warm is waiting for the reaper, not stalled");
  assert.ok(!found.some(anomaly => anomaly.kind === "herdr_dead" && anomaly.details?.workId === "w_live"));
});

test("reportOnce runs lease maintenance hooks; a throwing hook records an error without breaking the pass", async () => {
  const now = Date.parse("2026-03-01T00:00:00.000Z");
  const calls: string[] = [];
  const s = state([]);
  const watchdog = new Watchdog({ ...quiet, now: () => now, leaseMaintenance: {
    reapIdleLeases: async () => { calls.push("reap"); },
    archiveStaleHibernatedLeases: async () => { calls.push("archive"); } } });
  await watchdog.reportOnce(base, s.watched);
  assert.deepEqual(calls, ["reap", "archive"]);
  const failing = new Watchdog({ ...quiet, now: () => now, leaseMaintenance: {
    reapIdleLeases: async () => { throw new Error("reaper down"); },
    archiveStaleHibernatedLeases: async () => { calls.push("archive-after-reap-failure"); } } });
  const found = await failing.reportOnce(base, s.watched);
  assert.deepEqual(found, []);
  assert.deepEqual(calls, ["reap", "archive", "archive-after-reap-failure"],
    "the archive hook still runs when the reap hook throws");
  assert.deepEqual(await failing.checkOnce([], []).then(a => a.filter(anomaly => anomaly.kind === "repeated_errors").map(anomaly => anomaly.key)), [],
    "one failure is below the repeated_errors threshold");
});

const quiet = { relayCursor: () => undefined, discordReady: () => true, hcExec: async () => '{"terminals":[]}' };

test("runtime warnings include context, suppress retry storms and back off independently by component and key", () => {
  const lines: string[] = [];
  let now = 0;
  const log = createRuntimeLog("abc1234", () => now, line => lines.push(line));
  const context = { component: "herdr_executor", errorKey: "cleanup", workId: "w1", channelId: "12", repo: "owner/project" };
  for (let i = 0; i < 5000; i++) log("retry", new Error("sensitive"), context);
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]!), { ...context, ts: new Date(0).toISOString(), releaseSha: "abc1234", level: "error",
    message: "retry", error: "Error", suppressed: 0 });
  log("retry", undefined, { ...context, component: "event_bus" });
  log("retry", undefined, { ...context, errorKey: "snapshot" });
  assert.equal(lines.length, 3);
  now = 60_000;
  log("retry", undefined, context);
  assert.equal(JSON.parse(lines.at(-1)!).suppressed, 4999);
  now = 120_000;
  log("retry", undefined, context);
  assert.equal(lines.length, 4);
  now = 180_000;
  log("retry", undefined, context);
  assert.equal(lines.length, 5);
});

test("a recoverable idle lease no longer expects an ephemeral terminal between steps", async () => {
  const now = Date.now();
  const idle = { ...work("idle", hour, now, { status: "idle_warm", herdrAddress: "t1" }), piSessionId: "durable" };
  const watchdog = new Watchdog({ ...quiet, now: () => now });
  assert.deepEqual(await watchdog.checkOnce([idle], []), []);
  assert.deepEqual((await watchdog.checkOnce([{ ...idle, status: "running" }], [])).map(item => item.kind), ["herdr_dead"]);
});

test("only blocked work with an open gate is exempt from timeout friction", async () => {
  const now = Date.parse("2026-03-01T00:00:00.000Z");
  const s = state([work("waiting", 3 * hour, now, { status: "blocked" }), work("stalled", 3 * hour, now),
    work("resuming", 3 * hour, now, { status: "blocked" })]);
  const watchdog = new Watchdog({ ...quiet, now: () => now });
  const found = await watchdog.reportOnce(base, { ...s.watched, listOpenGates: () => [{ workId: "waiting" }] });
  assert.deepEqual(found.map(item => item.key), ["work_timeout:stalled", "work_timeout:resuming"]);
  assert.deepEqual(s.frictions.map(item => item.kind), ["work_timeout", "work_timeout"]);
  assert.deepEqual((await watchdog.reportOnce(base, s.watched)).map(item => item.key), ["work_timeout:waiting"]);
});

test("one pass reports each anomaly kind from read-only state", async () => {
  const now = Date.parse("2026-03-01T00:00:00.000Z");
  const checks: string[] = [];
  const watchdog = new Watchdog({ ...quiet, now: () => now, relayStallMs: 1_000, workStallMs: hour,
    relayCursor: () => ({ consumerId: "unit", receivedAt: new Date(now - 2_000).toISOString(), persisted: 5, acknowledged: 2 }), discordReady: () => false, discordStartupGraceMs: 0,
    hcExec: async args => { checks.push(args.join(" ")); return "not json"; } });
  const s = state([work("w_stalled", 2 * hour, now), work("w_fresh", 60_000, now)], [{ effectId: "e1", workId: "w_fresh", kind: "herdr_work_start" }]);
  const found = await watchdog.checkOnce(s.watched.listActiveWorks(), s.watched.listUnknownEffects());
  assert.deepEqual(found.map(anomaly => anomaly.kind).sort(), ["discord_not_ready", "herdr_inventory_unavailable", "relay_stalled", "unknown_effect", "work_timeout"]);
  assert.deepEqual(checks, ["ls --all --json"], "inventory is read only through herdr_inventory's command");
  assert.equal(found.find(anomaly => anomaly.kind === "work_timeout")!.details?.workId, "w_stalled");
  const clean = await new Watchdog({ ...quiet, now: () => now }).checkOnce([], []);
  assert.deepEqual(clean, []);
});

test("an idle relay with an acknowledged cursor and fresh contact never raises relay_stalled, even after hours", async () => {
  const now = Date.parse("2026-03-01T00:00:00.000Z");
  const watchdog = new Watchdog({ ...quiet, now: () => now, relayStallMs: 15 * 60_000,
    relayCursor: () => ({ consumerId: "unit", receivedAt: new Date(now - 6 * hour).toISOString(), persisted: 9, acknowledged: 9 }),
    relayLastContactAt: () => now });
  const found = await watchdog.checkOnce([], []);
  assert.deepEqual(found, [], "an idle repository with an acknowledged cursor is not a stall");
});

test("relay_stalled is raised for an unacknowledged backlog and for stalled relay contact", async () => {
  const now = Date.parse("2026-03-01T00:00:00.000Z");
  const backlog = await new Watchdog({ ...quiet, now: () => now, relayStallMs: 15 * 60_000,
    relayCursor: () => ({ consumerId: "unit", receivedAt: new Date(now - 30 * 60_000).toISOString(), persisted: 9, acknowledged: 7 }),
    relayLastContactAt: () => now }).checkOnce([], []);
  assert.deepEqual(backlog.map(anomaly => anomaly.summary), ["Relay 游标长时间未确认"]);
  assert.deepEqual(backlog[0]!.details, { consumerId: "unit", persisted: 9, acknowledged: 7, lastReceivedAt: new Date(now - 30 * 60_000).toISOString() });

  const contact = await new Watchdog({ ...quiet, now: () => now, relayStallMs: 15 * 60_000,
    relayCursor: () => ({ consumerId: "unit", receivedAt: new Date(now - 30 * 60_000).toISOString(), persisted: 9, acknowledged: 9 }),
    relayLastContactAt: () => now - 30 * 60_000 }).checkOnce([], []);
  assert.deepEqual(contact.map(anomaly => anomaly.summary), ["Relay 长时间无成功通信"]);
  assert.deepEqual(contact[0]!.details, { consumerId: "unit", lastContactAt: new Date(now - 30 * 60_000).toISOString() });

  const both = await new Watchdog({ ...quiet, now: () => now, relayStallMs: 15 * 60_000,
    relayCursor: () => ({ consumerId: "unit", receivedAt: new Date(now - 30 * 60_000).toISOString(), persisted: 9, acknowledged: 7 }),
    relayLastContactAt: () => now - 30 * 60_000 }).checkOnce([], []);
  assert.equal(both.length, 1, "one relay_stalled anomaly per pass, preferring the more specific unacked-backlog reason");
  assert.equal(both[0]!.summary, "Relay 游标长时间未确认");
});

test("gateway readiness tracks shard status and reconnect events", () => {
  const emitter = new EventEmitter();
  const shard = { status: Status.Ready };
  const client = Object.assign(emitter, { isReady: () => true, ws: { shards: new Map([[0, shard]]) } }) as unknown as Client;
  const shutdown = new AbortController();
  const calls: string[] = [];
  const ready = trackDiscordReadiness(client, shutdown.signal, { recordError: () => calls.push("error"), recordSuccess: () => calls.push("success"), markDiscordReady: () => calls.push("ready") });
  assert.equal(ready(), false);
  emitter.emit(Events.ClientReady);
  assert.equal(ready(), true);
  shard.status = Status.Connecting;
  assert.equal(ready(), false);
  shard.status = Status.Ready;
  emitter.emit(Events.ShardReconnecting);
  assert.equal(ready(), false);
  emitter.emit(Events.ShardResume);
  assert.equal(ready(), true);
  emitter.emit(Events.ShardDisconnect);
  assert.equal(ready(), false);
  emitter.emit(Events.ShardReady);
  assert.equal(ready(), true);
  assert.deepEqual(calls, ["success", "ready", "error", "success", "ready", "error", "success", "ready"]);
  shutdown.abort();
  assert.equal(ready(), false);
});

test("startup grace suppresses only Discord readiness, and ends after first ready", async () => {
  let now = Date.parse("2026-03-01T00:00:00.000Z");
  let ready = false;
  const watchdog = new Watchdog({ ...quiet, now: () => now, discordReady: () => ready, discordStartupGraceMs: 60_000, workStallMs: 1_000 });
  const works = [work("stalled", 2_000, now)];
  const effects = [{ effectId: "unknown", workId: "stalled", kind: "fixture" }];
  assert.deepEqual((await watchdog.checkOnce(works, effects)).map(a => a.kind).sort(), ["unknown_effect", "work_timeout"]);
  now += 60_000;
  assert.ok((await watchdog.checkOnce([], [])).some(a => a.kind === "discord_not_ready"));
  const immediate = new Watchdog({ ...quiet, now: () => now, discordReady: () => ready });
  ready = true;
  assert.deepEqual(await immediate.checkOnce([], []), []);
  ready = false;
  assert.equal((await immediate.checkOnce([], []))[0]?.kind, "discord_not_ready");
});

test("the grace clock starts when the watchdog starts, not when it is constructed", async () => {
  let now = Date.parse("2026-03-01T00:00:00.000Z");
  const shutdown = new AbortController();
  const watchdog = new Watchdog({ ...quiet, now: () => now, discordReady: () => false, discordStartupGraceMs: 60_000, intervalMs: 5 });
  now += 5 * 60_000; // a slow database migration before start() must not consume the grace window
  const ticks: Anomaly[][] = [];
  watchdog.start(shutdown.signal, async () => { ticks.push(await watchdog.checkOnce([], [])); });
  now += 1;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(ticks[0], [], "within the grace window from start(), discord_not_ready stays quiet");
  now += 60_000;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(ticks.some(t => t.some(a => a.kind === "discord_not_ready")), "after start() + grace, it fires");
  shutdown.abort();
  await watchdog.stop();
});

test("a ready-then-disconnected client inside the grace window raises discord_not_ready immediately", async () => {
  const now = Date.parse("2026-03-01T00:00:00.000Z");
  const watchdog = new Watchdog({ ...quiet, now: () => now, discordReady: () => false, discordStartupGraceMs: 60_000 });
  watchdog.markDiscordReady(); // ClientReady fired, then ShardDisconnect before the next tick
  assert.deepEqual((await watchdog.checkOnce([], [])).map(a => a.kind), ["discord_not_ready"]);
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
    relayCursor: () => ({ consumerId: "unit", receivedAt: new Date(now - 5_000).toISOString(), persisted: 3, acknowledged: 2 }),
    relayLastContactAt: () => now - 5_000 });
  const s = state([work("w_stalled", 2 * hour, now)]);
  const raised = await watchdog.reportOnce(base, s.watched, async content => { alerts.push(content); });
  assert.deepEqual(raised.map(anomaly => anomaly.kind), ["relay_stalled", "work_timeout"]);
  assert.deepEqual(s.frictions.map(friction => friction.kind), ["relay_stalled", "work_timeout"]);
  const repeatAlert = JSON.parse(alerts[0]!.split("\n")[1]!) as { consumerId: string; persisted: number; acknowledged: number; lastReceivedAt: string; lastContactAt: string };
  assert.equal(repeatAlert.consumerId, "unit");
  assert.equal(repeatAlert.persisted, 3);
  assert.equal(repeatAlert.acknowledged, 2);
  assert.ok(repeatAlert.lastReceivedAt);
  assert.ok(repeatAlert.lastContactAt);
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
  const watchdog = new Watchdog({ ...quiet, relayStallMs: 0, relayCursor: () => ({ consumerId: "unit", receivedAt: "2020-01-01T00:00:00.000Z", persisted: 1, acknowledged: 0 }) });
  const alerts: string[] = [];
  await watchdog.reportOnce(base, state([]).watched, async content => { alerts.push(content); throw new Error("discord down"); });
  assert.equal(alerts[0]!.split("\n")[0], "**控制面巡检**：Relay 游标长时间未确认");
  assert.deepEqual(JSON.parse(alerts[0]!.split("\n")[1]!), { consumerId: "unit", persisted: 1, acknowledged: 0, lastReceivedAt: "2020-01-01T00:00:00.000Z" });
  const leaked = await new Watchdog({ ...quiet, relayStallMs: 0, relayCursor: () => ({ consumerId: "watchdog-secret-value", receivedAt: "2020-01-01T00:00:00.000Z", persisted: 1, acknowledged: 0 }) })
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
