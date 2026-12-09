import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  checkAgentDocLinks, checkE2eVerifyGates, checkHerdrInventorySource, checkProductionDependencyGraph, checkRepository,
  checkTestRegistration, checkVerifyWebConsoleParity,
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
  assert.deepEqual(checkHerdrInventorySource("production.ts", `// hc ls --all --json\nawait hc(['get', '--json', 't7']);`), []);
});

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

test("historical deploy tests may live in test:legacy-deploy while active tests may not", () => {
  const manifest = (scripts: Record<string, string>) => JSON.stringify({ scripts });
  const legacy = "node --test deploy/deploy.test.ts";
  assert.deepEqual(checkTestRegistration(["deploy/deploy.test.ts"], manifest({ "test:legacy-deploy": legacy })), []);
  assert.deepEqual(checkTestRegistration(["deploy/deploy.test.ts"], manifest({ test: "node --test" })),
    ['deploy/deploy.test.ts: Register this file in package.json scripts.test or scripts["test:legacy-deploy"].']);
  assert.deepEqual(checkTestRegistration(["e2e_verify.test.ts"], manifest({ "test:legacy-deploy": "node --test e2e_verify.test.ts" })),
    ["e2e_verify.test.ts: Register this file in package.json scripts.test."]);
  for (const script of ["test", "test:legacy-deploy"] as const) {
    for (const command of [
      "node --test --test-name-pattern never-matches deploy/deploy.test.ts",
      "node --test > deploy/deploy.test.ts",
    ]) {
      assert.deepEqual(checkTestRegistration(["deploy/deploy.test.ts"], manifest({ [script]: command })),
        ['deploy/deploy.test.ts: Register this file in package.json scripts.test or scripts["test:legacy-deploy"].'], command);
    }
  }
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

const webSkill = ".agents/skills/verify-web-console";
const driverPath = `${webSkill}/scripts/verify-web-console`;
const overviewPath = `${webSkill}/features/overview-timeline.md`;
const doctorPath = `${webSkill}/SKILL.md`;
const doctor = "## Doctor\n\nFingerprint covers `discord_bot.ts`, `native_config.ts`, `event_store.ts`, " +
  "`durable_store.ts`, `event_router.ts`, `scripts/serve-fixture.mjs`, and `web/*.ts`.\n";
const overview = "## Sub-features\n\n- `first` — Open the overview.\n- `second` — Follow the link.\n";
const registeredFeatures = "('overview-timeline', 'inbox-deliveries', 'transactions-scene', 'works-and-effects', 'raw-json-and-layout')";
const registeredHandlers = "dict(zip(FEATURES, (overview, inbox, transactions, works_and_effects, raw_json)))";
const driver = `FEATURES = ${registeredFeatures}
FINGERPRINT_SOURCES = ('discord_bot.ts', 'native_config.ts', 'event_store.ts', 'durable_store.ts', 'event_router.ts')

def fingerprint_paths():
    paths = [REPO / name for name in FINGERPRINT_SOURCES]
    paths.append(SCRIPTS / 'serve-fixture.mjs')
    paths.extend((REPO / 'web').glob('*.ts'))
    return sorted(paths)

def overview(journey):
    # journey.capture('commented-out')
    return journey.capture('first'), journey.capture("second", full=True)

def inbox(journey):
    journey.capture('inbox')

def transactions(journey):
    journey.capture('transactions')

def works_and_effects(journey):
    journey.capture('works_and_effects')

def raw_json(journey):
    journey.capture('raw-json')

def drive(state, doctor_report, feature, artifacts):
    selected = ${registeredHandlers}
    for name in FEATURES if feature == 'all' else (feature,):
        selected[name](journey)
`;

function webFixture(t: TestContext) {
  const fixture = fixtureRepo(t);
  fixture.write(driverPath, driver);
  fixture.write(doctorPath, doctor);
  fixture.write(overviewPath, overview);
  for (const [doc, checkpoint] of [
    ["inbox-deliveries", "inbox"], ["transactions-scene", "transactions"],
    ["works-and-effects", "works_and_effects"], ["raw-json-and-layout", "raw-json"],
  ]) {
    fixture.write(`${webSkill}/features/${doc}.md`, `## Sub-features\n\n- \`${checkpoint}\` — Inspect the view.\n`);
  }
  return fixture;
}

test("the Web Console guard accepts ordered checkpoints and exact Doctor entries", t => {
  const { root } = webFixture(t);
  assert.deepEqual(checkVerifyWebConsoleParity(root), []);
});

test("the Web Console guard accepts an explicit ordered drive mapping", t => {
  const { root, write } = webFixture(t);
  write(driverPath, driver.replace(registeredHandlers, `{
        'overview-timeline': overview, 'inbox-deliveries': inbox, 'transactions-scene': transactions,
        'works-and-effects': works_and_effects, 'raw-json-and-layout': raw_json,
    }`));
  assert.deepEqual(checkVerifyWebConsoleParity(root), []);
});

test("the Web Console guard rejects unregistered and misrouted journeys", async t => {
  for (const [name, source, diagnostic] of [
    ["feature dropped from FEATURES", driver.replace(", 'raw-json-and-layout')", ")"), /FEATURES must register.*raw-json-and-layout/],
    ["handler dropped from drive", driver.replace(", raw_json)))", ")))"), /drive handler registration.*raw-json-and-layout/],
    ["handlers swapped in drive", driver.replace("overview, inbox, transactions", "inbox, overview, transactions"), /drive handler registration/],
    ["handler appended to drive", driver.replace("works_and_effects, raw_json)))", "works_and_effects, raw_json, overview)))"), /drive handler registration/],
  ] as const) {
    await t.test(name, subtest => {
      const { root, write } = webFixture(subtest);
      write(driverPath, source);
      assert.match(checkVerifyWebConsoleParity(root).join("\n"), diagnostic);
    });
  }
});

test("the Web Console guard rejects renamed, missing, extra, reordered and duplicate checkpoints", async t => {
  for (const [name, path, content, expected] of [
    ["renamed in the driver", driverPath, driver.replace('capture("second"', 'capture("renamed"'), /renamed/],
    ["missing in Markdown", overviewPath, "## Sub-features\n\n- `first`\n", /Driver: \["first","second"\]/],
    ["extra in the driver", driverPath, driver.replace("return journey.capture('first'),", "return journey.capture('first'), journey.capture('extra'),"), /extra/],
    ["reordered in Markdown", overviewPath, "## Sub-features\n\n- `second`\n- `first`\n", /Markdown: \["second","first"\]/],
    ["duplicated in Markdown", overviewPath, `${overview}- \`first\` — Repeated.\n`, /Markdown: \["first","second","first"\]/],
    ["dynamic in the driver", driverPath, driver.replace('capture("second"', "capture(checkpoint"), /expected a literal checkpoint name/],
  ] as const) {
    await t.test(name, subtest => {
      const { root, write } = webFixture(subtest);
      write(path, content);
      assert.match(checkVerifyWebConsoleParity(root).join("\n"), expected);
    });
  }
});

test("the Web Console guard checks Doctor scope and fails closed on source or file drift", async t => {
  for (const [name, path, content, expected] of [
    ["entry outside Doctor", doctorPath, doctor.replace("`event_router.ts`, ", "") + "\n## Elsewhere\n\n`event_router.ts`\n", /Doctor is missing fingerprint entry event_router\.ts/],
    ["glob marker replaced by a file", doctorPath, doctor.replace("web/*.ts", "web/ui.ts"), /Doctor is missing fingerprint entry web\/\*\.ts/],
    ["extra driver fingerprint", driverPath, driver.replace("'event_router.ts')", "'event_router.ts', 'new.ts')"), /Doctor is missing fingerprint entry new\.ts/],
    ["driver drops a required fingerprint", driverPath, driver.replace(", 'event_router.ts'", ""), /fingerprint_paths is missing event_router\.ts/],
    ["fingerprint glob drift", driverPath, driver.replace("glob('*.ts')", "glob('*.mjs')"), /fingerprint_paths has an unsupported shape/],
    ["invalid Python", driverPath, `${driver}\ndef broken(`, /Cannot parse checkpoint, feature registration, and fingerprint invariants/],
    ["missing feature file", overviewPath, undefined, /overview-timeline\.md: Cannot read invariant input/],
  ] as const) {
    await t.test(name, subtest => {
      const { root, write } = webFixture(subtest);
      if (content === undefined) unlinkSync(join(root, path));
      else write(path, content);
      assert.match(checkVerifyWebConsoleParity(root).join("\n"), expected);
    });
  }
});

const e2eCli = ".agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";

function productionFixture(t: TestContext) {
  const fixture = fixtureRepo(t);
  fixture.write("package.json", JSON.stringify({
    dependencies: { "discord.js": "1", "@earendil-works/pi-durable": "1" },
    devDependencies: { typescript: "1" },
  }));
  for (const path of ["discord_bot.ts", "web/server.ts", e2eCli]) fixture.write(path, "");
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
  write("web/server.ts", 'export * from "./reader.ts";\nimport "../helper.ts";');
  write("web/reader.ts", `
export async function read() { return await import("typescript/lib/package"); }
const require = createRequire("/checkout/web/reader.ts");
require("typescript");
createRequire(import.meta.url)("typescript");
`);
  assert.deepEqual(checkProductionDependencyGraph(root), [
    nonRuntimeTypeScript("helper.ts:2"),
    nonRuntimeTypeScript("web/reader.ts:2", "typescript/lib/package"),
    nonRuntimeTypeScript("web/reader.ts:4"),
    nonRuntimeTypeScript("web/reader.ts:5"),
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
  write("web/server.ts", 'import "../helper";');
  assert.deepEqual(checkProductionDependencyGraph(root), [
    'web/server.ts:1: Cannot resolve relative production import "../helper" to a file inside the repository.',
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

const liveRunner = "live_review_e2e.ts";
const shaAlias = "expectedSha ??= expectedTargetSha";
const rolloutGuard = "rollback || typeof expectedSha === 'string' && shaPattern.test(expectedSha)";
const cli = `import { isValidHealthSnapshot } from '../../../../web/snapshot_contract.ts';
async function health() {
  const snapshotOk = isValidHealthSnapshot(snapshot);
  const healthy = state === 'running' && (logs.readySeen && snapshotOk) && sse.ok;
  return { healthy, lastExitCode, dialogueBucketsCount: list(snapshot.dialogueBuckets).length };
}
const shaPattern = /^[0-9a-f]{40}$/;
const commands = { 'live-review': liveReview, 'live-consult': liveConsult,
  'live-exec': liveExec, 'live-issue-create': liveIssueCreate, rollout };
const targetFlags = { 'target-repo': 'value', 'target-ref': 'value' };
const liveFlags = { model: 'value', ...targetFlags };
const flags = { 'live-review': liveFlags, 'live-consult': liveFlags, 'live-exec': liveFlags,
  'live-issue-create': { ...liveFlags, decision: 'value' }, rollout: { 'expected-sha': 'value' } };
async function rollout({ rollback = false, sha, expectedSha, expectedTargetSha } = {}) {
  ${shaAlias};
  requireThat(${rolloutGuard}, 'missing --expected-sha');
  const targetCommit = rollback ? null : await resolveTarget(expectedSha);
}
`;
const runner = `import { acquirePidLock } from './pid_lock.ts';
export async function runLiveScenario() {
  const unlock = acquirePidLock(lockPath ?? join(parent, '.e2e-live.lock'), process.pid);
  if (!unlock) throw new Error('lock is held');
}
`;

function e2eFixture(t: TestContext) {
  const fixture = fixtureRepo(t);
  fixture.write(e2eCli, cli);
  fixture.write(liveRunner, runner);
  return fixture;
}

test("the E2E gate guard accepts command flags, a rollout guard and the shared PID lock", t => {
  const { root } = e2eFixture(t);
  assert.deepEqual(checkE2eVerifyGates(root), []);
});

test("the E2E gate guard accepts parenthesized checks, an equivalent alias fallback and a braced lock throw", t => {
  const { root, write } = e2eFixture(t);
  write(e2eCli, cli.replace(shaAlias, "expectedSha = (expectedSha ?? (expectedTargetSha))").replace(rolloutGuard,
    "((rollback) || ((typeof (expectedSha) === ('string')) && (shaPattern.test((expectedSha)))))"));
  write(liveRunner, runner.replace("if (!unlock) throw new Error('lock is held');", "if ((!(unlock))) { throw new Error('lock is held'); }"));
  assert.deepEqual(checkE2eVerifyGates(root), []);
});

test("the E2E gate guard rejects registration, flags, rollout and PID lock drift", async t => {
  for (const [name, path, content, expected] of [
    ["unregistered live command", e2eCli, cli.replace("'live-consult': liveConsult,", "/* 'live-consult': liveConsult, */"), /Missing live-consult registration/],
    ["wrong handler", e2eCli, cli.replace("'live-exec': liveExec", "'live-exec': liveReview"), /Missing live-exec registration for liveExec/],
    ["missing model flag", e2eCli, cli.replace("model: 'value', ", ""), /live-review must accept --model/],
    ["missing target repo flag", e2eCli, cli.replace("'target-repo': 'value', ", ""), /live-exec must accept --target-repo/],
    ["non-value flag on a single command", e2eCli, cli.replace("...liveFlags, decision", "...liveFlags, 'target-ref': true, decision"), /live-issue-create must accept --target-ref/],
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
    ["PID lock imported but not called", liveRunner, runner.replace("acquirePidLock(lockPath ?? join(parent, '.e2e-live.lock'), process.pid)", "() => {}"), /must import and call acquirePidLock/],
    ["PID lock no longer shared across scenarios", liveRunner, runner.replace("'.e2e-live.lock'", "scenario + '.lock'"), /shared \.e2e-live\.lock/],
    ["PID lock called without the import", liveRunner, runner.replace("import { acquirePidLock } from './pid_lock.ts';", ""), /must import and call acquirePidLock/],
    ["PID lock result ignored", liveRunner, runner.replace("if (!unlock) throw new Error('lock is held');", ""), /abort when the lock is held/],
    ["wrong snapshot contract source", e2eCli, cli.replace("web/snapshot_contract.ts", "web/reader.ts"), /isValidHealthSnapshot from web\/snapshot_contract\.ts/],
    ["snapshot contract imported but ignored", e2eCli, cli.replace("= isValidHealthSnapshot(snapshot)", "= true"), /must set snapshotOk using isValidHealthSnapshot/],
    ["healthy omits the snapshot check", e2eCli, cli.replace(" && snapshotOk", ""), /must include snapshotOk as a required condition/],
    ["healthy can bypass the snapshot check", e2eCli, cli.replace("logs.readySeen && snapshotOk", "logs.readySeen || snapshotOk"), /must include snapshotOk as a required condition/],
    ["inline legacy snapshot fallback", e2eCli, cli.replace("&& snapshotOk", "&& (snapshotOk || Array.isArray(snapshot['dialogueBuckets']))"), /must validate legacy dialogueBuckets through isValidHealthSnapshot/],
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
