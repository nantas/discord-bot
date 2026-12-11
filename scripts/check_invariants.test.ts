import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  checkAgentDocLinks, checkE2eVerifyGates, checkHerdrInventorySource, checkProductionDependencyGraph, checkRepository,
  checkTestRegistration,
} from "./check_invariants.ts";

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
  assert.equal(checkHerdrInventorySource("production.ts", `// hc ls --all --json\nawait hc(['get', '--json', 't7']);`).length, 1);});

test("the inventory guard distinguishes Herdr argv from package-manager argv", () => {
  for (const source of [
    `execFileSync('npm', ['ls', '--all', '--json'])`,
    `execFile('pnpm', (['ls', '--all', '--json'] as const))`,
    `npm(['ls', '--all', '--json'])`,
  ]) assert.deepEqual(checkHerdrInventorySource("dependencies.ts", source), []);
  for (const source of [
    `execFileSync('/opt/homebrew/bin/hc', ['ls', '--all', '--json'])`,
    `execFile(hcBin, (['ls', '--all', '--json'] as const))`,
    `hc(['ls', '--all', '--json'])`,
    `herdr(['ls', '--all', '--json'])`,
    `shell('hc ls --all --json')`,
  ]) assert.equal(checkHerdrInventorySource("production.ts", source).length, 1, source);
});

test("the inventory guard resolves local argv arrays at their Herdr call sites", () => {
  const direct = `execFileSync('hc', ['ls', '--all', '--json']);`;
  const declaration = `const args = ['ls', '--all', '--json'];`;
  assert.equal(checkHerdrInventorySource("runtime.ts", direct).length, 1);
  assert.equal(checkHerdrInventorySource("runtime.ts", `${declaration}\nexecFileSync('hc', args);`).length, 1);
  assert.deepEqual(checkHerdrInventorySource("runtime.ts", `${declaration}\nexecFileSync('npm', args);`), []);
  assert.deepEqual(checkHerdrInventorySource("runtime.ts", `${declaration}\nfunction invoke(args) { hc(args); }`), []);
});

test("the inventory guard does not treat a reassigned let initializer as current argv", () => {
  const literal = `['ls', '--all', '--json']`;
  const invoke = `execFileSync('hc', args);`;
  assert.equal(checkHerdrInventorySource("runtime.ts", `const args = ${literal}; ${invoke}`).length, 1);
  assert.deepEqual(checkHerdrInventorySource("runtime.ts", `let args = ${literal}; args = ['get', '--json', 't1']; ${invoke}`), []);
});

test("the inventory guard resolves local string variables used as Herdr argv elements", () => {
  const declaration = `const command = 'ls'; const all = '--all'; const json = '--json';`;
  assert.equal(checkHerdrInventorySource("runtime.ts", `${declaration}\nawait hc([command, all, json]);`).length, 1);
  assert.deepEqual(checkHerdrInventorySource("runtime.ts", `${declaration}\nawait execFile('npm', [command, all, json]);`), []);
});

test("the inventory guard rejects direct hc get --json outside the owner", () => {
  const direct = 'await hcExec(["get", address, "--json"]);';
  const wrappedGet = "const runHerdr = (args: string[]) => hcExec(args);\nawait runHerdr(['get', address, '--json']);";
  const wrappedLs = "await runHerdr(['ls', '--all', '--json']);";
  const shellString = 'await shell("hc get t1 --json");';
  const singleQuoted = 'await shell("hc get \'t7\' --json");';
  assert.equal(checkHerdrInventorySource("production.ts", direct).length, 1);
  assert.equal(checkHerdrInventorySource("discord_bot.ts", wrappedGet).length, 1);
  assert.match(checkHerdrInventorySource("discord_bot.ts", wrappedGet)[0] ?? "", /^discord_bot\.ts:2:/);
  assert.equal(checkHerdrInventorySource("discord_bot.ts", wrappedLs).length, 1);
  assert.equal(checkHerdrInventorySource("production.ts", shellString).length, 1);
  assert.equal(checkHerdrInventorySource("production.ts", singleQuoted).length, 1);
  assert.deepEqual(checkHerdrInventorySource("herdr_inventory.ts", `${direct}\n${shellString}`), []);
  assert.deepEqual(checkHerdrInventorySource("fixture.test.ts", `${direct}\n${shellString}`), []);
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

test("the test registration guard requires an unfiltered default test command", () => {
  const paths = ["vertical_e2e.test.ts"];
  const expected = ["vertical_e2e.test.ts: Register this file in package.json scripts.test."];
  for (const test of ["node --test", "node --test --test-name-pattern never-matches vertical_e2e.test.ts", "node --test > vertical_e2e.test.ts"]) {
    assert.deepEqual(checkTestRegistration(paths, JSON.stringify({ scripts: { test } })), expected, test);
  }
  assert.deepEqual(checkTestRegistration(paths, JSON.stringify({ scripts: { other: "node --test vertical_e2e.test.ts" } })), expected);
});

test("the test registration guard ignores script comments and rejects shell control operators", () => {
  const paths = ["scripts/check_invariants.test.ts", "herdr_inventory.test.ts"];
  const manifest = (test: string) => JSON.stringify({ scripts: { test } });
  assert.deepEqual(checkTestRegistration(paths, manifest("node --test scripts/check_invariants.test.ts # herdr_inventory.test.ts")),
    ["herdr_inventory.test.ts: Register this file in package.json scripts.test."]);
  assert.deepEqual(checkTestRegistration(["fixtures/#hash.test.ts"], manifest(`node --test 'fixtures/#hash.test.ts'`)), []);
  for (const operator of ["&&", ";", "|"]) {
    assert.equal(checkTestRegistration(paths, manifest(`node --test ${paths[0]} ${operator} echo ${paths[1]}`)).length, 2);
  }
});

function fixtureRepo(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "check-invariants-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(path: string, content: string) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    },
  };
}

const e2eCli = ".agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";

function productionFixture(t: TestContext) {
  const fixture = fixtureRepo(t);
  fixture.write("package.json", JSON.stringify({
    dependencies: { "discord.js": "1", "@earendil-works/pi-durable": "1" },
    devDependencies: { typescript: "1" },
  }));
  for (const path of ["discord_bot.ts", "cli.ts", e2eCli]) fixture.write(path, "");
  return fixture;
}

const nonRuntimeTypeScript = (location: string, specifier = "typescript") =>
  `${location}: Production module imports non-runtime package "typescript" via "${specifier}" (not in package.json dependencies). Remove the import or declare the package in dependencies.`;

test("production dependency graph rejects direct side-effect imports of dev packages", t => {
  const { root, write } = productionFixture(t);
  write("discord_bot.ts", '\nimport "typescript";');
  assert.deepEqual(checkProductionDependencyGraph(root), [nonRuntimeTypeScript("discord_bot.ts:2")]);
});

test("production dependency graph follows static, dynamic, and CommonJS imports through cycles", t => {
  const { root, write } = productionFixture(t);
  write("discord_bot.ts", 'import "./helper.ts";');
  write("helper.ts", 'export * from "./discord_bot.ts";\nimport ts from "typescript";');
  write("discord_bot.ts", 'import "./helper.ts";\nimport "./reader.ts";');
  write("reader.ts", `
export async function read() { return await import("typescript/lib/package"); }
const require = createRequire("/checkout/reader.ts");
require("typescript");
createRequire(import.meta.url)("typescript");
`);
  assert.deepEqual(checkProductionDependencyGraph(root), [
    nonRuntimeTypeScript("helper.ts:2"),
    nonRuntimeTypeScript("reader.ts:2", "typescript/lib/package"),
    nonRuntimeTypeScript("reader.ts:4"),
    nonRuntimeTypeScript("reader.ts:5"),
  ]);
});

test("production dependency graph rejects computed and missing runtime specifiers", t => {
  const { root, write } = productionFixture(t);
  write("discord_bot.ts", 'import "./loader.cjs";\nconst pkg = "typescript";\nawait import(pkg);');
  write("loader.cjs", 'const mod = "typescript";\nrequire(mod);\nrequire();');
  assert.deepEqual(checkProductionDependencyGraph(root), ["discord_bot.ts:3", "loader.cjs:2", "loader.cjs:3"].map(location =>
    `${location}: Production dynamic import/require must use a static string literal specifier so the production dependency graph can be verified.`));
});

test("production dependency graph uses Node extension resolution for CommonJS relative imports", t => {
  const { root, write } = productionFixture(t);
  const external = fixtureRepo(t);
  external.write("outside.js", "");
  symlinkSync(join(external.root, "outside.js"), join(root, "outside.js"));
  write("discord_bot.ts", 'import "./loader.cjs";');
  write("loader.cjs", 'require("./helper");');
  write("helper.js", 'require("node:fs");');
  assert.deepEqual(checkProductionDependencyGraph(root), []);

  write("helper.js", 'require("discord.js");\nrequire("typescript");');
  write("loader.cjs", 'require("./helper");\nrequire("./missing");\nrequire("./outside");');
  write("discord_bot.ts", 'import "./loader.cjs";\nimport "./absent";');
  assert.deepEqual(checkProductionDependencyGraph(root), [
    'discord_bot.ts:2: Cannot resolve relative production import "./absent" to a file inside the repository.',
    'loader.cjs:2: Cannot resolve relative production import "./missing" to a file inside the repository.',
    'loader.cjs:3: Cannot resolve relative production import "./outside" to a file inside the repository.',
    nonRuntimeTypeScript("helper.js:2"),
  ]);
});

test("production dependency graph rejects missing files and symlinks outside the checkout", t => {
  const { root, write } = productionFixture(t);
  const external = fixtureRepo(t);
  external.write("outside.ts", "");
  symlinkSync(join(external.root, "outside.ts"), join(root, "outside.ts"));
  write("discord_bot.ts", 'import "./local.ts";');
  write("local.ts", 'import "./missing.ts";\nimport "./outside.ts";\nimport "./web";');
  assert.deepEqual(checkProductionDependencyGraph(root), [
    'local.ts:1: Cannot resolve relative production import "./missing.ts" to a file inside the repository.',
    'local.ts:2: Cannot resolve relative production import "./outside.ts" to a file inside the repository.',
    'local.ts:3: Cannot resolve relative production import "./web" to a file inside the repository.',
  ]);
});

test("production dependency graph skips type-only declarations and accepts declared dependencies and built-ins", t => {
  const { root, write } = productionFixture(t);
  write("discord_bot.ts", `
import type { Node } from "typescript";
export type { TypeChecker } from "typescript";
export type * from "typescript";
import type { Absent } from "./missing.ts";
import "node:fs/promises";
import "fs";
import "discord.js";
import "@earendil-works/pi-durable/storage/sqlite/node";
// import "undeclared";
const sample = 'require("undeclared")';
`);
  write("unreachable.ts", 'import "typescript";');
  assert.deepEqual(checkProductionDependencyGraph(root), []);
});

test("production dependency graph retains empty, inline-type, and mixed imports and re-exports", t => {
  const { root, write } = productionFixture(t);
  write("discord_bot.ts", `import {} from "typescript";
import ts, { type Node } from "typescript";
import { type SourceFile, createSourceFile } from "typescript";
export {} from "typescript";
export { type Program, createProgram } from "typescript";
import { type Node } from "typescript";
export { type TypeChecker } from "typescript";
`);
  assert.deepEqual(checkProductionDependencyGraph(root),
    [1, 2, 3, 4, 5, 6, 7].map(line => nonRuntimeTypeScript(`discord_bot.ts:${line}`)));
});

test("E2E CLI graph excludes npm packages throughout startup and allows declared dependencies in lazy modules", t => {
  const { root, write } = productionFixture(t);
  write(e2eCli, `import "discord.js";
export * from "../../../../startup.ts";
export function load() { return import("../../../../lazy.ts"); }
`);
  write("startup.ts", 'import "@earendil-works/pi-durable/storage/sqlite/node";');
  write("lazy.ts", 'import "discord.js";');
  assert.deepEqual(checkProductionDependencyGraph(root), [
    `${e2eCli}:1: E2E CLI startup imports external package "discord.js" via "discord.js". Use a built-in or local module, or defer the import until the command runs.`,
    'startup.ts:1: E2E CLI startup imports external package "@earendil-works/pi-durable" via "@earendil-works/pi-durable/storage/sqlite/node". Use a built-in or local module, or defer the import until the command runs.',
  ]);
  write("lazy.ts", 'import "typescript";');
  assert.equal(checkProductionDependencyGraph(root)[0], nonRuntimeTypeScript("lazy.ts:1"));
});

const shaAlias = "expectedSha ??= expectedTargetSha";
const rolloutGuard = "rollback || typeof expectedSha === 'string' && shaPattern.test(expectedSha)";
const cli = `import { isValidHealthSnapshot } from '../../../../health_contract.ts';
async function health() {
  const snapshotOk = isValidHealthSnapshot(snapshot);
  const healthy = state === 'running' && (logs.readySeen && snapshotOk);
  return { healthy, lastExitCode };
}
const shaPattern = /^[0-9a-f]{40}$/;
const commands = { 'live-review': liveReview, 'live-consult': liveConsult,
  'live-exec': liveExec, 'live-issue-create': liveIssueCreate, audit, observe, rollout };
const targetFlags = { 'target-repo': 'value', 'target-ref': 'value' };
const liveFlags = { model: 'value', ...targetFlags };
const flags = { 'live-review': liveFlags, 'live-consult': liveFlags, 'live-exec': liveFlags,
  'live-issue-create': { ...liveFlags, decision: 'value' }, audit: { 'state-dir': 'value' }, observe: { 'state-dir': 'value' },
  rollout: { 'expected-sha': 'value' } };
async function rollout({ rollback = false, sha, expectedSha, expectedTargetSha } = {}) {
  ${shaAlias};
  requireThat(${rolloutGuard}, 'missing --expected-sha');
  const targetCommit = rollback ? null : await resolveTarget(expectedSha);
}
`;

function e2eFixture(t: TestContext) {
  const fixture = fixtureRepo(t);
  fixture.write(e2eCli, cli);
  return fixture;
}

test("the E2E gate guard accepts command flags and a rollout guard", t => {
  const { root } = e2eFixture(t);
  assert.deepEqual(checkE2eVerifyGates(root), []);
});

test("the E2E gate guard accepts parenthesized checks and an equivalent alias fallback", t => {
  const { root, write } = e2eFixture(t);
  write(e2eCli, cli.replace(shaAlias, "expectedSha = (expectedSha ?? (expectedTargetSha))").replace(rolloutGuard,
    "((rollback) || ((typeof (expectedSha) === ('string')) && (shaPattern.test((expectedSha)))))"));
  assert.deepEqual(checkE2eVerifyGates(root), []);
});

test("the E2E gate guard rejects registration, flags, rollout and health contract drift", async t => {
  for (const [name, path, content, expected] of [
    ["unregistered live command", e2eCli, cli.replace("'live-consult': liveConsult,", "/* 'live-consult': liveConsult, */"), /Missing live-consult registration/],
    ["wrong handler", e2eCli, cli.replace("'live-exec': liveExec", "'live-exec': liveReview"), /Missing live-exec registration for liveExec/],
    ["missing model flag", e2eCli, cli.replace("model: 'value', ", ""), /live-review must accept --model/],
    ["missing target repo flag", e2eCli, cli.replace("'target-repo': 'value', ", ""), /live-exec must accept --target-repo/],
    ["non-value flag on a single command", e2eCli, cli.replace("...liveFlags, decision", "...liveFlags, 'target-ref': true, decision"), /live-issue-create must accept --target-ref/],
    ["missing audit ledger flag", e2eCli, cli.replace("audit: { 'state-dir': 'value' }", "audit: {}"), /audit must accept --state-dir/],
    ["missing observe handler", e2eCli, cli.replace("audit, observe, rollout", "audit, rollout"), /observe must accept --state-dir/],
    ["missing rollout flag", e2eCli, cli.replace("{ 'expected-sha': 'value' }", "{}"), /rollout must require a 40-hex --expected-sha/],
    ["rollout guard weakened", e2eCli, cli.replace("rollback || typeof expectedSha", "rollback || !expectedSha || typeof expectedSha"), /rollout must require a 40-hex --expected-sha/],
    ["rollout guard skips previews", e2eCli, cli.replace("  requireThat(", "  if (apply) requireThat("), /rollout must require a 40-hex --expected-sha/],
    ["rollout SHA pattern weakened", e2eCli, cli.replace("[0-9a-f]{40}", ".+"), /rollout must require a 40-hex --expected-sha/],
    ["rollout checks the target SHA instead of the expected SHA", e2eCli, cli.replace("shaPattern.test(expectedSha)", "shaPattern.test(sha)"), /rollout must require a 40-hex --expected-sha/],
    ["rollout fills approval from --sha", e2eCli, cli.replace(shaAlias, `${shaAlias} ?? sha`), /may only fill an absent expectedSha/],
    ["rollout overwrites approval with sourceRef", e2eCli, cli.replace("  const targetCommit", "  (expectedSha = (sourceRef));\n  const targetCommit"), /may only fill an absent expectedSha/],
    ["rollout mutates the alias before fallback", e2eCli, cli.replace(shaAlias, `expectedTargetSha ??= sha;\n  ${shaAlias}`), /may only fill an absent expectedSha/],
    ["rollout fills approval from a shadowed alias", e2eCli, cli.replace(shaAlias, `((expectedTargetSha) => { ${shaAlias}; })(sha)`), /may only fill an absent expectedSha/],
    ["rollout defaults the expected SHA to --sha", e2eCli, cli.replace("sha, expectedSha,", "sha, expectedSha = sha,"), /may only fill an absent expectedSha/],
    ["rollout destructures an unapproved SHA after the guard", e2eCli, cli.replace("  const targetCommit", "  ([expectedSha] = [sha]);\n  const targetCommit"), /may only fill an absent expectedSha/],
    ["wrong snapshot contract source", e2eCli, cli.replace("health_contract.ts", "other.ts"), /isValidHealthSnapshot from health_contract\.ts/],
    ["snapshot contract imported but ignored", e2eCli, cli.replace("= isValidHealthSnapshot(snapshot)", "= true"), /must set snapshotOk using isValidHealthSnapshot/],
    ["healthy omits the snapshot check", e2eCli, cli.replace(" && snapshotOk", ""), /must include snapshotOk as a required condition/],
    ["healthy can bypass the snapshot check", e2eCli, cli.replace("logs.readySeen && snapshotOk", "logs.readySeen || snapshotOk"), /must include snapshotOk as a required condition/],
    ["running PID gated on prior exit", e2eCli, cli.replace("&& snapshotOk", "&& snapshotOk && lastExitCode === 0"), /must not gate healthy on launchctl lastExitCode/],
    ["invalid JavaScript", e2eCli, `${cli}\nconst unfinished =`, /e2e-verify\.mjs:\d+: Expression expected/],
  ] as const) {
    await t.test(name, subtest => {
      const { root, write } = e2eFixture(subtest);
      write(path, content);
      assert.match(checkE2eVerifyGates(root).join("\n"), expected);
    });
  }
});

test("agent doc links report the exact line and relative target in an archive or checkout", t => {
  const { root, write } = fixtureRepo(t);
  const skill = ".agents/skills/example/playbooks/ops.md";
  const untracked = ".agents/skills/example/scratch.md";
  write("AGENTS.md", ["# Rules", "", "See [the guide](.agents/skills/example/playbooks/ops.md#intro).",
    "See [external](http://example.com) [HTTPS](https://example.com) [wiki](repo://wiki/example.md)",
    "and [contact](mailto:fixture@example.com) or [this heading](#rules).", "", "```md", "[example](placeholder.md)", "```"].join("\n"));
  write(skill, ["# Intro", "", "Read the", "[retired feature](../missing.md#details) or [reference](<../with spaces.md>).", "",
    "| topic |", "| --- |", "| [second](broken.md) |"].join("\n"));
  write(".agents/skills/example/with spaces.md", "# Reference");
  write(untracked, "[scratch](absent.md)");
  const expected = [`${skill}:4: Broken relative link -> ../missing.md#details`, `${skill}:8: Broken relative link -> broken.md`];
  assert.deepEqual(checkAgentDocLinks(root), [...expected, `${untracked}:1: Broken relative link -> absent.md`]);
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "--", "AGENTS.md", skill], { cwd: root });
  assert.deepEqual(checkAgentDocLinks(root), expected);
});

test("the checkout passes the invariant checks", () => {
  assert.deepEqual(checkRepository(), []);
});
