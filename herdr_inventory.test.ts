import assert from "node:assert/strict";
import { test } from "node:test";
import { listLocalHerdrInventory, localTerminalOccupiesWorkspace, parseLocalHerdrInventory } from "./herdr_inventory.ts";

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

test("occupancy fails closed for incomplete inventories and unverifiable local CWDs", () => {
  for (const response of [{ terminals: [], hidden_finished: 1 }, { terminals: [local] },
    { terminals: [{ ...local, cwd: undefined }] }, { terminals: [{ ...local, cwd: "relative", state: "finished" }] }]) {
    const snapshot = parseLocalHerdrInventory(JSON.stringify(response));
    assert.ok(typeof snapshot !== "string");
    assert.equal(localTerminalOccupiesWorkspace("/fixture/workspace", snapshot, () => undefined), "unavailable");
  }
});
