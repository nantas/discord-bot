import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getLocalHerdrTerminal, isPiIdleTerminal, listLocalHerdrInventory, localTerminalOccupiesWorkspace,
  parseLocalHerdrInventory, parseLocalHerdrTerminal, workspaceTerminalOccupancy, type LocalTerminal, type LocalTerminalAddress } from "./herdr_inventory.ts";

const local = { address: "t17", state: "live", cwd: "/fixture/other", parent: null };
const remote = { address: "linux-work/t17", state: "live", cwd: "/home/nantas" };

test("inventory keeps local terminal addresses and counts remote rows separately", async () => {
  const snapshot = await listLocalHerdrInventory(async args => {
    assert.deepEqual(args, ["ls", "--all", "--json"]);
    return JSON.stringify({ terminals: [remote, local] });
  });
  assert.notEqual(typeof snapshot, "string");
  if (typeof snapshot === "string") return;
  assert.deepEqual(snapshot.terminals.map(row => row.address), ["t17"]);
  assert.equal(snapshot.complete, true);
  assert.equal(snapshot.remoteCount, 1);
  assert.equal(localTerminalOccupiesWorkspace("/fixture/workspace", snapshot, path => path), "clear");
});

test("inventory rejects malformed rows, duplicate local addresses, and invalid hidden counts", () => {
  for (const response of [null, { terminals: {} }, { terminals: [null] }, { terminals: [local, local] },
    ...[null, 17, "linux-work/unknown", "linux/work/t17", "linux work/t17", "t17\n"].map(address => ({ terminals: [{ ...local, address }] })),
    { terminals: [{ ...local, parent: 17 }] }, { terminals: [{ ...local, name: 17 }] },
    { terminals: [{ ...remote, state: "weird" }] },
    ...[-1, 0.5, "1", null].map(hidden_finished => ({ terminals: [], hidden_finished }))]) {
    assert.equal(parseLocalHerdrInventory(JSON.stringify(response)), "unknown", JSON.stringify(response));
  }
  assert.equal(parseLocalHerdrInventory("invalid JSON"), "unknown");
});

test("inventory normalizes hc ls string statuses and hc get object statuses with agent fields", () => {
  const snapshot = parseLocalHerdrInventory(JSON.stringify({ terminals: [
    { address: "t1", state: "live", status: "idle", agent: "pi" },
    { address: "t2", state: "live", status: "working" },
    { address: "t3", state: "live", status: { app: "pi", state: "idle", msg: "waiting" } },
    { address: "t4", state: "live", status: null },
  ] }));
  assert.ok(typeof snapshot !== "string");
  assert.deepEqual(snapshot.terminals.map(row => [row.address, row.status, row.agent]), [
    ["t1", "idle", "pi"], ["t2", "working", undefined], ["t3", "idle", "pi"], ["t4", undefined, undefined],
  ]);
  // Malformed non-string/non-object status and agent values fail closed.
  for (const malformed of [17, true, ["idle"], { app: "pi", state: 17 }, { app: "pi" }]) {
    assert.equal(parseLocalHerdrInventory(JSON.stringify({ terminals: [{ address: "t1", state: "live", status: malformed }] })),
      "unknown", JSON.stringify(malformed));
  }
  assert.equal(parseLocalHerdrInventory(JSON.stringify({ terminals: [{ address: "t1", state: "live", agent: 17 }] })), "unknown");
});

const idleAddress = "t1" as LocalTerminalAddress;
const idlePi: LocalTerminal = { address: idleAddress, state: "live", status: "idle", agent: "pi" };
const idleDefaults = { parent: undefined, cwd: undefined, name: undefined, exit_code: undefined, created_ms: undefined, turn: undefined };

test("parseLocalHerdrTerminal and getLocalHerdrTerminal parse single hc get responses", async () => {
  const direct = parseLocalHerdrTerminal(JSON.stringify(idlePi));
  assert.ok(direct !== "unknown");
  assert.deepEqual(direct, { ...idlePi, ...idleDefaults });
  assert.deepEqual(parseLocalHerdrTerminal(JSON.stringify({ address: "t1", state: "live", status: { app: "pi", state: "idle" } })),
    { ...idlePi, ...idleDefaults });
  assert.deepEqual(parseLocalHerdrTerminal(JSON.stringify({ address: "t1", state: "live", name: null, parent: null,
    exit_code: null, cwd: "/fixture/workspace", status: { app: "pi", state: "idle" } })),
    { ...idlePi, ...idleDefaults, cwd: "/fixture/workspace" });
  assert.equal(parseLocalHerdrTerminal(JSON.stringify({ address: "t1", state: "live", name: 123 })), "unknown");
  for (const raw of ["invalid JSON", "null", JSON.stringify({ address: "linux-work/t1", state: "live" }),
    JSON.stringify({ address: "t2", state: "weird", status: "idle" })]) {
    assert.equal(parseLocalHerdrTerminal(raw), "unknown", raw);
  }
  const parsed = await getLocalHerdrTerminal(async args => {
    assert.deepEqual(args, ["get", idleAddress, "--json"]);
    return JSON.stringify(idlePi);
  }, idleAddress);
  assert.deepEqual(parsed, { ...idlePi, ...idleDefaults });
  assert.equal(await getLocalHerdrTerminal(async () => JSON.stringify({ ...idlePi, address: "t9" }), idleAddress), "unknown");
  assert.equal(await getLocalHerdrTerminal(async () => "broken", idleAddress), "unknown");
});

test("isPiIdleTerminal accepts only live idle pi unless follow-up readiness is enabled", () => {
  assert.equal(isPiIdleTerminal({ state: "live", status: "idle", agent: "pi" }), true);
  assert.equal(isPiIdleTerminal({ state: "live", status: "idle" }), true);
  assert.equal(isPiIdleTerminal({ state: "live", status: "idle", agent: "zsh" }), false);
  assert.equal(isPiIdleTerminal({ state: "live", status: "idle", agent: "" }), false);
  assert.equal(isPiIdleTerminal({ state: "live", status: "working", agent: "pi" }), false);
  assert.equal(isPiIdleTerminal({ state: "finished", status: "idle", agent: "pi" }), false);
  assert.equal(isPiIdleTerminal({ state: "live", status: undefined, agent: "pi" }), false);
  assert.equal(isPiIdleTerminal({ state: "live", status: "done", agent: "zsh" }), false);
  assert.equal(isPiIdleTerminal({ state: "finished", status: "done", agent: "pi" }), false);
  assert.equal(isPiIdleTerminal({ state: "live", status: "blocked", agent: "pi" }), false);
  assert.equal(isPiIdleTerminal({ state: "live", status: "error", agent: "pi" }), false);
  assert.equal(isPiIdleTerminal({ state: "live", status: "done", agent: "zsh" }, { allowDone: true }), false);
  assert.equal(isPiIdleTerminal({ state: "finished", status: "done", agent: "pi" }, { allowDone: true }), false);

  const missingApp = parseLocalHerdrTerminal(JSON.stringify({ address: "t1", state: "live", status: { state: "idle" } }));
  assert.ok(missingApp !== "unknown");
  assert.equal(missingApp.agent, "");
  assert.equal(isPiIdleTerminal(missingApp), false);

  const withPiApp = parseLocalHerdrTerminal(JSON.stringify({ address: "t1", state: "live", status: { app: "pi", state: "idle" } }));
  assert.ok(withPiApp !== "unknown");
  assert.equal(withPiApp.agent, "pi");
  assert.equal(isPiIdleTerminal(withPiApp), true);
});

test("isPiIdleTerminal rejects live Pi done for fresh launch and cold wake", () => {
  assert.equal(isPiIdleTerminal({ state: "live", status: "done", agent: "pi" }), false);
  assert.equal(isPiIdleTerminal({ state: "live", status: "done" }), false);
});

test("hc get object status requires app even with a top-level pi agent", () => {
  const terminal = parseLocalHerdrTerminal(JSON.stringify({ address: "t1", state: "live", agent: "pi", status: { state: "idle" } }));
  assert.ok(terminal !== "unknown");
  assert.equal(terminal.status, "idle");
  assert.equal(terminal.agent, "");
  assert.equal(isPiIdleTerminal(terminal), false);
});

test("hc ls string idle status accepts a pi agent or an omitted agent", () => {
  const snapshot = parseLocalHerdrInventory(JSON.stringify({ terminals: [
    { address: "t1", state: "live", status: "idle" },
    { address: "t2", state: "live", status: "idle", agent: "pi" },
  ] }));
  assert.ok(snapshot !== "unknown");
  assert.deepEqual(snapshot.terminals.map(terminal => terminal.agent), [undefined, "pi"]);
  assert.deepEqual(snapshot.terminals.map(terminal => isPiIdleTerminal(terminal)), [true, true]);
});

test("hc ls flat done status accepts a pi agent or an omitted agent", () => {
  const snapshot = parseLocalHerdrInventory(JSON.stringify({ terminals: [
    { address: "t1", state: "live", status: "done", agent: "pi" },
    { address: "t2", state: "live", status: "done" },
  ] }));
  assert.ok(snapshot !== "unknown");
  assert.deepEqual(snapshot.terminals.map(terminal => isPiIdleTerminal(terminal)), [false, false]);
  assert.deepEqual(snapshot.terminals.map(terminal => isPiIdleTerminal(terminal, { allowDone: true })), [true, true]);
});

test("hc get object done status accepts a live Pi terminal after its turn", async () => {
  const terminal = await getLocalHerdrTerminal(async args => {
    assert.deepEqual(args, ["get", idleAddress, "--json"]);
    return JSON.stringify({ address: idleAddress, state: "live", status: { app: "pi", state: "done", msg: "Turn complete" } });
  }, idleAddress);
  assert.ok(terminal !== "unknown");
  assert.equal(isPiIdleTerminal(terminal), false);
  assert.equal(isPiIdleTerminal(terminal, { allowDone: true }), true);
});

test("workspace occupancy is local to live terminals, including deleted descendants through aliases", context => {
  const root = mkdtempSync(join(tmpdir(), "workspace-guard-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  symlinkSync(workspace, join(root, "alias"));
  const check = (cwd?: string, state = "live", complete = true, path = workspace) => {
    const snapshot = parseLocalHerdrInventory(JSON.stringify({ terminals: [{ ...local, state, cwd }], hidden_finished: complete ? 0 : 1 }));
    assert.ok(snapshot !== "unknown");
    return localTerminalOccupiesWorkspace(path, snapshot);
  };
  assert.equal(check(workspace, "finished"), "clear");
  assert.equal(check(undefined, "finished"), "clear");
  assert.equal(check(join(root, "repo-other", "gone")), "clear");
  assert.equal(check(workspace), "occupied");
  assert.notEqual(check(join(workspace, "gone")), "clear");
  assert.notEqual(check(join(root, "alias", "gone", "nested")), "clear");
  assert.equal(check(undefined), "unavailable");
  assert.equal(check(root, "live", false), "unavailable");
  assert.equal(check(root, "live", true, join(root, "deleted")), "unavailable");
  assert.equal(localTerminalOccupiesWorkspace(join(root, "deleted"), { terminals: [], complete: true, remoteCount: 0 }), "unavailable");
});

test("a surviving dangling symlink cannot clear a live terminal at or below the link", context => {
  const root = mkdtempSync(join(tmpdir(), "dangling-workspace-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "tree");
  const sub = join(workspace, "gone");
  const link = join(root, "surviving-link");
  mkdirSync(sub, { recursive: true });
  symlinkSync(sub, link);
  rmSync(sub, { recursive: true });
  for (const cwd of [link, link + "/", join(link, "child", "nested")]) {
    const terminal = { ...idlePi, cwd };
    assert.equal(workspaceTerminalOccupancy(workspace)(terminal), "unavailable", cwd);
    assert.equal(localTerminalOccupiesWorkspace(workspace, { complete: true, remoteCount: 0, terminals: [terminal] }), "unavailable", cwd);
    assert.equal(workspaceTerminalOccupancy(workspace)({ state: "finished", cwd }), "clear");
  }
  rmSync(link);
  assert.equal(workspaceTerminalOccupancy(workspace)({ state: "live", cwd: join(link, "child") }), "clear");
});

test("occupancy fails closed for incomplete inventories and unverifiable local CWDs", () => {
  for (const response of [{ terminals: [], hidden_finished: 1 }, { terminals: [local] },
    { terminals: [{ ...local, cwd: undefined }] }, { terminals: [{ ...local, cwd: "relative", state: "finished" }] }]) {
    const snapshot = parseLocalHerdrInventory(JSON.stringify(response));
    assert.ok(typeof snapshot !== "string");
    assert.equal(localTerminalOccupiesWorkspace("/fixture/workspace", snapshot, () => undefined), "unavailable");
  }
});
