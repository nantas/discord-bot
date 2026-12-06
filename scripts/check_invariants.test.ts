import assert from "node:assert/strict";
import { test } from "node:test";
import { checkHerdrInventorySource, checkRepository, checkTestRegistration } from "./check_invariants.ts";

const command = `await exec('hc', ['ls', '--all', '--json']);`;

test("the inventory guard rejects raw argv, shell strings, and wire readers outside the owner", () => {
  const source = `${command}
const raw = hc([
  "ls", "--json", "--all",
]);
await shell(\`hc ls --all --json\`);
const response = JSON.parse(stdout);
console.log(response.hidden_finished);`;
  const errors = checkHerdrInventorySource("production.mjs", source);
  assert.deepEqual(errors.map(error => /^production\.mjs:(\d+):/.exec(error)?.[1]), ["1", "2", "5", "7"]);
  assert.ok(errors.every(error => /listLocalHerdrInventory or parseLocalHerdrInventory from herdr_inventory\.ts/.test(error)));
  assert.deepEqual(checkHerdrInventorySource("herdr_inventory.ts", source), []);
  assert.deepEqual(checkHerdrInventorySource("fixture.test.ts", source), []);
  assert.deepEqual(checkHerdrInventorySource("production.ts", `// hc ls --all --json\nawait hc(['get', '--json', 't7']);`), []);
});

test("the inventory exception requires a same-line reason, valid expiry and approver", () => {
  const check = (tail: string) => checkHerdrInventorySource("production.ts", `${command}${tail}`, "2026-06-01");
  assert.deepEqual(check(" // correct-exception: transitional fixture shim | expires: 2026-06-02 | approved: Fixture Reviewer"), []);
  assert.equal(check(" // correct-exception: transitional fixture shim | expires: 2026-05-31 | approved: Fixture Reviewer").length, 1);
  assert.equal(check(" // correct-exception: transitional fixture shim | expires: 2026-06-31 | approved: Fixture Reviewer").length, 1);
  assert.equal(check(" // correct-exception: transitional fixture shim | expires: 2026-06-02").length, 1);
  assert.equal(check("\n// correct-exception: transitional fixture shim | expires: 2026-06-02 | approved: Fixture Reviewer").length, 1);
});

test("the test registration guard names a missing path and accepts explicitly registered tests", () => {
  const paths = ["root.test.ts", "scripts/new.test.ts", "scripts/implementation.ts"];
  const manifest = (test: string) => JSON.stringify({ scripts: { test } });
  assert.deepEqual(checkTestRegistration(paths, manifest("node --test root.test.ts unrelated/scripts/new.test.ts")),
    ["scripts/new.test.ts: Register this file in package.json scripts.test."]);
  assert.deepEqual(checkTestRegistration(paths, manifest('node --test root.test.ts "./scripts/new.test.ts"')), []);
});

test("the checkout passes the invariant checks", () => {
  assert.deepEqual(checkRepository(), []);
});
