import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseWorkflowConfigV2, readNativeConfig } from "./native_config.ts";
import {
  createOnboardingFixture, inspectOnboardingCandidate, readOnboardingWorkflow, runIsolatedOnboarding, runIsolatedWorkflowOnboarding,
} from "./workflow_onboarding_runner.ts";

const primaryRepo = { id: 44, fullName: "hardpixel-games/dwbonk-design" };
const sandboxRepo = { id: 83, fullName: "sandbox/field-lab" };
const repoRoot = "/Volumes/Shuttle/projects/hardpixel-games/dwbonk-design";
const primaryFile = readFileSync(new URL("./config/workflows/dwbonk-design.json", import.meta.url), "utf8");
const document = new URL("./docs/architecture/workflow-config-schema.md", import.meta.url);

function fixture(context: TestContext) {
  const resources = new AsyncDisposableStack();
  context.after(() => resources.disposeAsync());
  return createOnboardingFixture(resources, primaryFile);
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Onboarding Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

/** A disposable second repository that only carries its own AGENTS.md. */
function disposableRepository(context: TestContext, name = "w6-second-repo") {
  const root = realpathSync(mkdtempSync(join("/tmp", `${name}-`)));
  context.after(() => rmSync(root, { force: true, recursive: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "AGENTS.md"), "# Disposable repository\n\nOnly committed configuration onboards this repository.\n");
  git(repo, "init", "-qb", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Add repository instructions");
  return { root, repo, revision: git(repo, "rev-parse", "HEAD") };
}

test("the checked-in deployment workflow matches the documented example and loads as a pure v2 config", (context) => {
  const markdown = readFileSync(document, "utf8");
  const example = markdown.match(/^## dwbonk-design 完整实例\r?\n[\s\S]*?^```json\r?\n([\s\S]*?)\r?\n```/m);
  assert.ok(example, "documented workflow example is missing");
  const checkedIn = JSON.parse(primaryFile);
  assert.equal(example[1] + "\n", primaryFile);
  assert.equal(checkedIn.version, 2);
  assert.equal(checkedIn.repository, primaryRepo.fullName);
  assert.equal(checkedIn.repoRoot, repoRoot);
  assert.equal(checkedIn.baseBranch, "dev");
  for (const retired of ["botProtocolPath", "entrySkill", "identityProfiles", "actions", "issue", "pullRequest", "allowedIssueTargetRepos", "trustProjectResources"]) {
    assert.equal(Object.hasOwn(checkedIn, retired), false, `${retired} is retired and must not appear in a workflow file`);
  }
  assert.deepEqual(Object.keys(checkedIn.routing.issue).sort(), [...Object.keys(checkedIn.routing.issue)].sort());
  assert.equal(checkedIn.routing.issue.ready, "agent");
  assert.equal(checkedIn.routing.defaultRoute, "notice");

  const f = fixture(context);
  assert.deepEqual(f.primaryWorkflow, { ...checkedIn, repoRoot: f.primaryRoot, configRevision: f.primaryRevision });
  assert.equal(f.sandboxWorkflow.version, 2);
  assert.equal(f.config.workflows.size, 0, "no legacy workflow is admitted");
  assert.deepEqual([...f.config.v2Workflows!.keys()].sort(), [primaryRepo.fullName, sandboxRepo.fullName].sort());
  for (const [override, pattern] of [
    [{ baseBranch: "release.lock/dev" }, /仓库配置\[1\]\.baseBranch/],
    [{ routing: { ...f.sandbox.routing, issue: { ready: "EXEC" } } }, /仓库配置\[1\]\.routing/],
    [{ routing: { issue: { ready: "agent" } } }, /仓库配置\[1\]\.routing/],
    [{ serviceIdentity: { actorId: "x", githubApp: "unknown-app" } }, /GitHub App/],
  ] as const) {
    writeFileSync(f.sandboxPath, JSON.stringify({ ...f.sandbox, ...override }));
    assert.throws(() => readNativeConfig(f.path), pattern);
  }
  writeFileSync(f.sandboxPath, JSON.stringify(f.sandbox));
  assert.equal(readNativeConfig(f.path).v2Workflows?.get(sandboxRepo.fullName)?.repository, sandboxRepo.fullName);
});

test("readOnboardingWorkflow requires a version 2 public workflow JSON and refuses the legacy matrix format", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "onboarding-workflow-"));
  context.after(() => rmSync(directory, { force: true, recursive: true }));
  const path = join(directory, "fixture.json");
  writeFileSync(path, primaryFile);
  assert.equal(readOnboardingWorkflow(path), primaryFile);
  assert.throws(() => readOnboardingWorkflow(join(directory, "settings.local.json")), /public workflow JSON/);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(primaryFile), version: 1, entrySkill: "/x/SKILL.md" }));
  assert.throws(() => readOnboardingWorkflow(path), /version 2.*retired/);
  assert.equal(parseWorkflowConfigV2(primaryFile).routing.defaultRoute, "notice");
});

test("inspectOnboardingCandidate reads the target's AGENTS.md at the baseline and fails closed on divergence or unsafe files", async (context) => {
  const f = fixture(context);
  const workflow = parseWorkflowConfigV2(JSON.stringify({ ...JSON.parse(primaryFile), repoRoot: f.primaryRoot, baseBranch: "main" }));
  git(f.primaryRoot, "init", "-qb", "main");
  git(f.primaryRoot, "add", ".");
  git(f.primaryRoot, "commit", "-qm", "Add instructions");
  const revision = git(f.primaryRoot, "rev-parse", "HEAD");
  const candidate = await inspectOnboardingCandidate(workflow, { targetRef: "main" }, { execute: async (_cwd, args) => git(f.primaryRoot, ...args) });
  assert.equal(candidate.revision, revision);
  assert.equal(candidate.remoteSynced, null);
  assert.match(candidate.instructions, /# hardpixel-games\/dwbonk-design/);
  writeFileSync(join(f.primaryRoot, "AGENTS.md"), "changed\n");
  git(f.primaryRoot, "commit", "-qam", "Move the ref");
  const moved = await inspectOnboardingCandidate(workflow, { targetRef: "main" }, { execute: async (_cwd, args) => git(f.primaryRoot, ...args) });
  assert.equal(moved.revision, git(f.primaryRoot, "rev-parse", "HEAD"), "the candidate follows the requested ref");
  assert.equal(moved.instructions, "changed");
  await assert.rejects(inspectOnboardingCandidate(workflow, { targetRef: "nope" }, { execute: async (_cwd, args) => git(f.primaryRoot, ...args) }),
    /does not resolve/);
  await assert.rejects(inspectOnboardingCandidate(workflow, {}, { execute: async (_cwd, args) => git(f.primaryRoot, ...args) }), /missing local origin baseline/);
  await assert.rejects(inspectOnboardingCandidate({ ...workflow, repoRoot: join(f.primaryRoot, "missing") }, {}), /existing Git repository/);
});

for (const decision of ["approve", "reject"] as const) {
  test(`isolated onboarding drives both repositories through the pure v2 path and ${decision}s the gated write`, { timeout: 60_000 }, async (context) => {
    // The fixture materialises the primary repository in a temporary directory; the real checkout is never read or written.
    const resources = new AsyncDisposableStack();
    context.after(() => resources.disposeAsync());
    const result = await runIsolatedOnboarding(createOnboardingFixture(resources, primaryFile), decision);
    assert.deepEqual({ ...result, repositories: [...result.repositories].sort() }, { repositories: [sandboxRepo.fullName, primaryRepo.fullName].sort(),
      works: 2, routes: [`${primaryRepo.fullName}:agent`, `${sandboxRepo.fullName}:agent`], gates: 1,
      githubWrites: decision === "approve" ? 1 : 0, decision, dialogueTurns: 1,
      automaticEvents: 2, snapshot: 200, sse: 200 });
  });
}

test("runIsolatedWorkflowOnboarding leaves the configured checkout untouched and removes its temporary state", { timeout: 60_000 }, async (context) => {
  const second = disposableRepository(context);
  const directory = mkdtempSync(join("/tmp", "w6-workflow-"));
  context.after(() => rmSync(directory, { force: true, recursive: true }));
  const workflowPath = join(directory, "second.json");
  writeFileSync(workflowPath, JSON.stringify({ version: 2, repository: "sandbox/disposable", repoRoot: second.repo, discordChannel: "dwbonk-design",
    approval: { approverGroup: "dwbonk-maintainers", discord: true, github: true },
    serviceIdentity: { actorId: "discord-bot", githubApp: "local-agent" }, routing: { issue: { ready: "agent" }, defaultRoute: "notice" } }));
  const before = git(second.repo, "status", "--porcelain");
  const result = await runIsolatedWorkflowOnboarding({ workflowPath, decision: "approve" });
  assert.deepEqual({ works: result.works, githubWrites: (result as { githubWrites?: number }).githubWrites, tempCleaned: result.tempCleaned,
    targetRepoCleanUnchanged: result.targetRepoCleanUnchanged }, { works: 2, githubWrites: 1, tempCleaned: true, targetRepoCleanUnchanged: true });
  assert.equal(git(second.repo, "status", "--porcelain"), before);
  assert.equal(git(second.repo, "rev-parse", "HEAD"), second.revision);
});

test("control-plane production TypeScript contains no dwbonk or hardpixel repository literals", () => {
  const root = fileURLToPath(new URL("./", import.meta.url));
  const files = globSync(["*.ts", "web/**/*.ts", "relay/**/*.ts"], { cwd: root, exclude: ["**/*.test.ts", "**/*.d.ts"] });
  for (const entry of ["native_config.ts", "event_router.ts", "event_bus.ts", "event_github.ts", "durable_runtime.ts",
    "durable_store.ts", "durable_discord.ts", "discord_bot.ts"]) assert.ok(files.includes(entry), `missing static scan target ${entry}`);
  for (const file of files) {
    const path = join(root, file);
    const source = readFileSync(path, "utf8");
    assert.doesNotMatch(source, /dwbonk|hardpixel/i, `${relative(root, path)} contains a repository-specific literal`);
  }
});
