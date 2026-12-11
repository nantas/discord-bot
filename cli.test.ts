import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { collect, main, parseArgs, readState, render, type CliIo } from "./cli.ts";
import { ControlStore } from "./control_store.ts";
import { startHealthServer } from "./health_contract.ts";

const secret = "cli-secret-ghp_abcdefghijklmnopqrstuvwxyz0123456789";
/** Tables pad every cell; assertions compare the trimmed lines. */
const lines = (text: string) => text.split("\n").map(line => line.trimEnd()).join("\n");

async function seeded(context: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), "cli-state-"));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = new ControlStore(stateDir, { knownSecrets: () => [] });
  const work = store.createWork({ workId: "w_one", repo: "owner/project", channelId: "900", requesterId: "42", objective: `Fix ${secret}` });
  store.updateWork(work.workId, { herdrAddress: "t1" });
  store.openGate({ workId: work.workId, channelId: "900", kind: "approval", title: "Ship?", payload: { note: `token=${secret}` } });
  store.recordFriction({ kind: "work_timeout", workId: work.workId, summary: `stalled at /Users/fixture/private ${secret}` });
  const done = store.createWork({ workId: "w_two", repo: "owner/project", channelId: "900", objective: "second" });
  store.transitionWork(done.workId, "done", { summary: "ok" });
  store.close();
  return stateDir;
}

async function seededLeases(context: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), "cli-leases-"));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = new ControlStore(stateDir, { knownSecrets: () => [] });
  const idle = store.createWork({ workId: "w_idle", repo: "owner/project", channelId: "900", objective: "warm lease", piSessionId: "sess-idle-123" });
  store.updateWork(idle.workId, { herdrAddress: "t9", consumedStepSeq: 3 });
  store.transitionWork(idle.workId, "idle_warm");
  const hib = store.createWork({ workId: "w_hib", repo: "owner/project", channelId: "901", objective: "hibernated lease", piSessionId: "sess-hib-456" });
  store.updateWork(hib.workId, { herdrAddress: "t8", consumedStepSeq: 7 });
  store.transitionWork(hib.workId, "hibernated");
  store.close();
  return stateDir;
}

test("works and audit surface idle_warm and hibernated leases with session and step columns", async context => {
  const stateDir = await seededLeases(context);
  const out: string[] = [];
  assert.equal(await main(["works", "--state-dir", stateDir], { out: text => out.push(text), err: text => out.push(text) }), 0);
  assert.match(lines(out[0]!), /w_idle +owner\/project +热待命 +3 +sess-idle-123 +\S+ +warm lease/);
  assert.match(lines(out[0]!), /w_hib +owner\/project +已休眠 +7 +sess-hib-456 +\S+ +hibernated lease/);
  const audit = await collect(parseArgs(["audit", "--state-dir", stateDir]), async () =>
    '{"terminals":[{"address":"t9","state":"live","name":"bot-x"}],"hidden_finished":0}');
  const rows = audit.works as { work_id: string; status: string; herdr: string }[];
  const hibOrder = (rows: { work_id: string; herdr: string }[]) => Object.fromEntries(rows.map(row => [row.work_id, row.herdr]));
  assert.deepEqual(hibOrder(rows), { w_idle: "live", w_hib: "hibernated" },
    "a hibernated lease with an empty inventory reports hibernated, not absent");
  const emptyInventory = await collect(parseArgs(["audit", "--state-dir", stateDir]), async () => '{"terminals":[],"hidden_finished":0}');
  const emptyRows = emptyInventory.works as { work_id: string; herdr: string }[];
  assert.deepEqual(hibOrder(emptyRows), { w_idle: "absent", w_hib: "hibernated" },
    "idle_warm without its terminal is absent while hibernated without one stays hibernated");
});

test("arguments are strict: a known command, an absolute state directory and a loopback base URL", () => {
  assert.deepEqual(parseArgs(["works", "--state-dir", "/tmp/x", "--json"]), { command: "works", stateDir: "/tmp/x", json: true });
  assert.throws(() => parseArgs([]), /用法：node cli\.ts/);
  assert.throws(() => parseArgs(["bogus"]), /用法：node cli\.ts/);
  assert.throws(() => parseArgs(["works"]), /--state-dir/);
  assert.throws(() => parseArgs(["works", "--state-dir", "relative"]), /绝对路径/);
  assert.throws(() => parseArgs(["works", "--state-dir"]), /未知参数或缺少数值/);
  assert.throws(() => parseArgs(["health"]), /--base-url/);
  assert.throws(() => parseArgs(["health", "--base-url", "https://example.test/"]), /http 回环地址/);
  assert.deepEqual(parseArgs(["health", "--base-url", "http://127.0.0.1:4180/"]), { command: "health", baseUrl: "http://127.0.0.1:4180/", json: false });
});

test("the CLI reads the control store's tables read-only and redacts every cell", async context => {
  const stateDir = await seeded(context);
  const reader = readState(stateDir);
  assert.deepEqual(reader.works.map(work => work.work_id), ["w_two", "w_one"]);
  assert.equal(reader.openGates.length, 1);
  const out: string[] = [];
  assert.equal(await main(["works", "--state-dir", stateDir], { out: text => out.push(text), err: text => out.push(text) }), 0);
  assert.match(lines(out[0]!), /^work_id +repo +status +consumed_step_seq +pi_session_id +updated_at +objective\n-+\nw_two +owner\/project +已完成 +0 +- +\S+ +second\nw_one +owner\/project +运行中 +0 +- +\S+ +Fix \S*\[REDACTED\]$/);
  assert.ok(!out[0]!.includes(secret));
  out.length = 0;
  await main(["frictions", "--state-dir", stateDir, "--json"], { out: text => out.push(text), err: text => out.push(text) });
  const frictions = JSON.parse(out[0]!) as { frictions: { summary: string }[] };
  assert.equal(frictions.frictions[0]!.summary, "stalled at [LOCAL PATH] cli-secret-[REDACTED]");
  out.length = 0;
  await main(["gates", "--state-dir", stateDir], { out: text => out.push(text), err: text => out.push(text) });
  assert.match(lines(out[0]!), /^gate_id +work_id +kind +created_at +title\n-+\ng_[a-f0-9]{32} +w_one +approval +\S+ +Ship\?$/);
  out.length = 0;
  await main(["status", "--state-dir", stateDir], { out: text => out.push(text), err: text => out.push(text) });
  assert.match(lines(out[0]!), /^活跃工作 1 · 待确认 1 · 未决效应 0\nfriction_id +kind +created_at +summary\n-+\nf_[a-f0-9]{32} +work_timeout +\S+ +stalled at \[LOCAL PATH\] cli-secret-\[REDACTED\]$/);
});

test("audit lists active works beside the live Herdr inventory and reports unknown effects", async context => {
  const stateDir = await seeded(context);
  const incomplete = await collect(parseArgs(["audit", "--state-dir", stateDir]), async () => '{"terminals":[{"address":"t9","state":"live"}],"hidden_finished":1}');
  assert.equal(incomplete.complete, false);
  assert.deepEqual((incomplete.works as { work_id: string; herdr: string }[]).map(work => [work.work_id, work.herdr]), [["w_one", "unknown"]]);
  assert.match(lines(render(parseArgs(["audit", "--state-dir", stateDir]), incomplete)),
    /^Herdr 清单：不完整或不可用\nwork_id +repo +status +updated_at +herdr\n-+\nw_one +owner\/project +运行中 +\S+ +unknown$/);
  const complete = await collect(parseArgs(["audit", "--state-dir", stateDir]), async () => '{"terminals":[{"address":"t1","state":"finished"}]}');
  assert.equal((complete.works as { herdr: string }[])[0]!.herdr, "finished");
  const unavailable = await collect(parseArgs(["audit", "--state-dir", stateDir]), async () => { throw new Error("hc unavailable"); });
  assert.equal((unavailable.works as { herdr: string }[])[0]!.herdr, "unknown");
  const out: string[] = [];
  assert.equal(await main(["audit", "--state-dir", stateDir, "--json"], { out: text => out.push(text), err: text => out.push(text) }), 0);
  assert.deepEqual(Object.keys(JSON.parse(out[0]!) as object).sort(), ["complete", "unknownEffects", "works"]);
  assert.equal(typeof render, "function");
});

test("health probes the loopback /health endpoint, validates the snapshot contract and sets the exit code", async context => {
  const server = await startHealthServer({ host: "127.0.0.1", port: 0, getSnapshot: () => ({ ok: true, ready: true, pid: process.pid, startedAt: 1,
    release: { mode: "checkout", releaseId: null, sha: null, shortSha: null, builtAt: null, sourceRef: null, lockfileSha256: null },
    worksCount: 1, gatesCount: 2, frictionsCount: 3, runtimeVersion: 3 }) });
  context.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.port}/`;
  const out: string[] = [];
  const io: CliIo = { out: text => out.push(text), err: text => out.push(text) };
  assert.equal(await main(["health", "--base-url", baseUrl], io), 0);
  assert.equal(lines(out[0]!).replace(/启动于 \S+/, "启动于 <time>"),
    `健康：PID ${process.pid} · 启动于 <time> · 发布 checkout\nmetric +value`.replace(" +", "           ") + "\n---------------------------\nworksCount       1\ngatesCount       2\nfrictionsCount   3");
  out.length = 0;
  assert.equal(await main(["health", "--base-url", "http://127.0.0.1:1/", "--json"], io), 1);
  assert.deepEqual(JSON.parse(out[0]!), { ok: false, error: "TypeError" });
});

test("an unknown state directory and an unknown command report a redacted error with exit code 2", async () => {
  const out: string[] = [];
  const io: CliIo = { out: text => out.push(text), err: text => out.push(text) };
  assert.equal(await main(["status", "--state-dir", "/nonexistent/ghp_abcdefghijklmnopqrstuvwxyz0123456789"], io), 2);
  assert.match(out[0]!, /^找不到 \/nonexistent\/\[REDACTED\]\/events\.sqlite3；请确认 --state-dir 指向实例的 stateDir。$/);
  assert.equal(await main(["deploy"], io), 2);
  assert.match(out[1]!, /用法：node cli\.ts/);
});


test("status and audit use the complete active set and never need config to redact an opaque objective secret", async context => {
  const stateDir = mkdtempSync(join(tmpdir(), "cli-active-history-"));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const opaque = "ArbitraryInstanceValue6851";
  let clock = Date.parse("2026-01-02T00:00:00Z");
  const store = new ControlStore(stateDir, { now: () => clock++, knownSecrets: () => [opaque] });
  try {
    store.createWork({ workId: "w_old", repo: "owner/project", channelId: "900", objective: `Investigate ${opaque}` });
    store.atomic(() => {
      for (let i = 0; i < 510; i++) store.createWork({ workId: `w_active_${i}`, repo: "owner/project", channelId: "900", objective: "fixture" });
      for (let i = 0; i < 220; i++) {
        const { workId } = store.createWork({ workId: `w_done_${i}`, repo: "owner/project", channelId: "900", objective: "fixture" });
        store.transitionWork(workId, "done");
      }
    });
    assert.equal(store.listActiveWorks().length, 511);
    assert.equal(store.db.prepare("SELECT objective FROM works WHERE work_id = 'w_old'").get()?.objective, "Investigate [REDACTED]");
  } finally { store.close(); }
  assert.ok(readState(stateDir).works.every(row => row.status === "done"));
  const status = await collect(parseArgs(["status", "--state-dir", stateDir]));
  assert.equal(status.activeWorks, 511);
  const audit = await collect(parseArgs(["audit", "--state-dir", stateDir]), async () => '{"terminals":[]}');
  const old = (audit.works as { work_id: string; objective: string }[]).find(row => row.work_id === "w_old");
  assert.equal(old?.objective, "Investigate [REDACTED]");
  assert.ok(!JSON.stringify(audit).includes(opaque));
});
