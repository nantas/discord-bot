import assert from "node:assert/strict";
import { createHash, randomInt } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { redactBucketText } from "./bucket_entries.ts";
import { dialogueDispatch } from "./dialogue_dispatch.ts";
import { openDurableCallbacks } from "./durable_callbacks.ts";
import { localTerminalOccupiesWorkspace, workspaceTerminalOccupancy, type LocalTerminal } from "./herdr_inventory.ts";
import { openHcRunner, piSessionFile, type DurableRunner, type RunnerInventory } from "./durable_runner.ts";
import { DurableRuntime } from "./durable_runtime.ts";
import type { Approval, Transaction } from "./durable_store.ts";
import { gitWorktrees, type WorktreeProvider } from "./durable_worktree.ts";
import { EventBus } from "./event_bus.ts";
import { createGitHubReviewReader, createPublishedReviewReader, createReviewPublicationReconciler } from "./event_github.ts";
import { stableKey, type ReadObject, type Workflow } from "./event_router.ts";
import { fixtureAuthor, fixtureIssue, fixturePr, fixtureReviewId, createdIssue, issueTitle, issueCanary, issueContentHash, readFakeGitHub, type FakeGitHub } from "./live_review_gh.ts";
import { parseWorkflowConfig, type NativeConfig } from "./native_config.ts";
import { acquirePidLock } from "./pid_lock.ts";
import { openedReview, readOnboardingWorkflow, resolveOnboardingProtocol } from "./workflow_onboarding_runner.ts";

const exec = promisify(execFile);
const macSandbox = "/usr/bin/sandbox-exec";
const escaped = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
const fromModule = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const cleanPath = () => (process.env.PATH ?? "").split(delimiter).filter(path => isAbsolute(path) &&
  !path.split("/").some(part => part.startsWith("pi-gh-identity-")));

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["--no-optional-locks", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
    "-c", "user.name=Synthetic Review Fixture", "-c", "user.email=fixture@example.test", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 25_000,
    env: { PATH: cleanPath().join(delimiter), GIT_ALLOW_PROTOCOL: "file", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trimEnd();
}

export type LiveScenario = "review" | "consult" | "exec" | "issue-create";
type Decision = "approve" | "reject";
type Target = { targetRepo?: string; targetRef?: string };

export async function inspectLiveCandidate(workflow: Workflow, { targetRepo, targetRef }: Target,
  { verifyRemote = false, execute = async (cwd: string, args: string[]) => git(cwd, ...args) } = {}) {
  const { baseBranch, botProtocolPath: protocolPath } = workflow;
  if (!baseBranch || !protocolPath) throw new LiveReviewError("workflow requires baseBranch and botProtocolPath");
  let repo: string;
  try {
    repo = realpathSync(targetRepo ?? workflow.repoRoot);
    const bare = (await execute(repo, ["rev-parse", "--is-bare-repository"])).trim() === "true";
    repo = realpathSync((await execute(repo, ["rev-parse", bare ? "--absolute-git-dir" : "--show-toplevel"])).trimEnd());
  } catch { throw new LiveReviewError("target repo must be an existing Git repository"); }
  const checked = async (args: string[], message: string) => {
    try { return await execute(repo, args); }
    catch { throw new LiveReviewError(message); }
  };
  const ref = targetRef ?? `refs/remotes/origin/${baseBranch}`;
  const protocolRevision = (await checked(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    targetRef === undefined ? "missing local origin baseline" : "target ref does not resolve to a commit")).trim();
  if (!/^[0-9a-f]{40}$/.test(protocolRevision)) throw new LiveReviewError("target revision must be a 40-hex commit");
  const remoteSynced = verifyRemote && targetRef === undefined ? true : null;
  if (remoteSynced) {
    const remoteRef = `refs/heads/${baseBranch}`;
    const remote = (await checked(["ls-remote", "--heads", "origin", remoteRef], "could not query origin baseline")).trim();
    if (remote !== `${protocolRevision}\t${remoteRef}`) throw new LiveReviewError("local origin baseline differs from origin");
  }
  let protocolBytes = 0;
  const read = async (path: string) => {
    const entry = await checked(["--literal-pathspecs", "ls-tree", "-z", protocolRevision, "--", path], "could not inspect baseline tree");
    const match = /^(?:100644|100755) blob ([0-9a-f]{40})\t/.exec(entry);
    if (!match || entry.slice(match[0].length) !== `${path}\0`) {
      throw new LiveReviewError(path === protocolPath ? "trusted Bot protocol is missing, unsafe, or exceeds 6144 bytes" :
        `expected a regular baseline blob at ${path}`);
    }
    if (path === protocolPath) {
      protocolBytes = Number(await checked(["cat-file", "-s", match[1]], "could not read protocol blob size"));
      if (!Number.isInteger(protocolBytes) || protocolBytes <= 0 || protocolBytes > 6144) throw new LiveReviewError("protocol blob exceeds 6144 bytes or is empty");
    }
    return checked(["show", "--no-ext-diff", "--no-textconv", `${protocolRevision}:${path}`], "could not read candidate protocol or skill");
  };
  const protocol = await read(protocolPath);
  if (!protocol.trim() || protocol.includes("\0")) throw new LiveReviewError("trusted Bot protocol is missing, unsafe, or exceeds 6144 bytes");
  // Preserve the production loader's stricter checks for the implicit remote baseline.
  if (targetRef === undefined) {
    const result = await resolveOnboardingProtocol({ ...workflow, repoRoot: repo }).catch(() => undefined);
    if (!result || result.protocolRevision !== protocolRevision) throw new LiveReviewError("trusted Bot protocol is missing, unsafe, or exceeds 6144 bytes");
  }
  const directory = posix.dirname(protocolPath);
  const skill = posix.join(directory, "SKILL.md");
  const assignment = posix.join(directory, "playbooks", "discord-bot-assignment.md");
  await read(assignment);
  const index = await read(skill);
  if (!/\]\((?:\.\/)?playbooks\/discord-bot-assignment\.md(?:[)#\s])/.test(index)) {
    throw new LiveReviewError("baseline SKILL.md must link the Discord Bot assignment playbook");
  }
  return { repo, baseBranch, remoteSynced, protocolPath, protocolRevision, protocolBytes, assignment, skill };
}

function sandboxSkill(source: Workflow) {
  if (existsSync(source.entrySkill)) return realpathSync(source.entrySkill);
  // Public workflow configs can name the dedicated macOS service account's shared Lead skill.
  if (source.entrySkill === "/Users/nantas-agent/.agents/skills/nantas-mode/SKILL.md") {
    const local = join(homedir(), ".agents", "skills", "nantas-mode", "SKILL.md");
    if (existsSync(local)) return realpathSync(local);
  }
  throw new LiveReviewError("configured Lead skill is unavailable");
}

function createSandbox(root: string, source: Workflow, base: string, scenario: LiveScenario) {
  const baseBranch = source.baseBranch!;
  const origin = join(root, "origin.git");
  const repoRoot = join(root, "trusted-base");
  const prCheckout = join(root, "synthetic-pr");
  git(root, "init", "--bare", "--initial-branch", baseBranch, origin);
  git(origin, "fetch", "--no-tags", "--no-recurse-submodules", "--", source.repoRoot, `${base}:refs/heads/${baseBranch}`);
  git(root, "clone", "--no-local", "--branch", baseBranch, "--", origin, repoRoot);
  let headSha = base;
  const headRefName = `e2e-review-${fixturePr}`;
  if (scenario === "review") {
    git(root, "clone", "--no-local", "--branch", baseBranch, "--", origin, prCheckout);
    git(prCheckout, "checkout", "-b", headRefName);
    const readme = join(prCheckout, "README.md");
    assert.ok(lstatSync(readme).isFile(), "live-review requires a regular README.md");
    const original = readFileSync(readme, "utf8");
    // A short comment in the existing README preserves anchors, links and the rolling-zone markers.
    const index = original.indexOf("\n");
    assert.ok(original.startsWith("# ") && index > 0, "live-review requires a README.md with a top-level title");
    writeFileSync(readme, `${original.slice(0, index + 1)}\n<!-- Synthetic documentation review. -->\n${original.slice(index + 1)}`);
    git(prCheckout, "add", "--", "README.md");
    git(prCheckout, "commit", "-qm", "Exercise documentation review");
    headSha = git(prCheckout, "rev-parse", "HEAD");
    git(prCheckout, "push", "origin", `HEAD:refs/heads/${headRefName}`, `HEAD:refs/pull/${fixturePr}/head`);
    rmSync(prCheckout, { recursive: true });
    git(repoRoot, "fetch", "--no-tags", "origin", `refs/pull/${fixturePr}/head:refs/remotes/origin/${headRefName}`);
  }
  const now = new Date().toISOString();
  const state: FakeGitHub = { repository: source.repository, origin, base, scenario, updatedAt: now, reviews: [], pr: {
    number: fixturePr, title: "docs: exercise documentation review", body: "Validate a README-only documentation change.", state: "OPEN",
    headRefOid: headSha, headRefName, baseRefName: baseBranch, url: `https://github.com/${source.repository}/pull/${fixturePr}`,
    author: { login: "review-fixture", is_bot: false }, files: [{ path: "README.md", additions: 2, deletions: 0 }],
    statusCheckRollup: [], mergeCommit: null, isDraft: false, labels: [],
  } };
  const statePath = join(root, "github.json");
  const auditPath = join(root, "github-audit.jsonl");
  const bin = join(root, "bin");
  mkdirSync(bin, { mode: 0o700 });
  const gh = join(bin, "gh");
  writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
  const shim = join(bin, "live_review_gh.ts");
  cpSync(fromModule("live_review_gh.ts"), shim);
  writeFileSync(gh, `#!/bin/sh\nexec ${[process.execPath, shim, statePath, auditPath].map(escaped).join(" ")} "$@"\n`, { mode: 0o700 });
  const workflow = { ...source, repoRoot, entrySkill: sandboxSkill(source) };
  const baseLog = git(repoRoot, "reflog", "show", "--format=%H %gs", "HEAD");
  return { root, workflow, base, baseLog, headSha, statePath, auditPath, bin, gh, state,
    launchedTerminals: new Map<string, { createdMs: number; parent?: string }>(),
    stateDir: join(root, "state"), pointer: openedReview(source.repository, fixturePr, headSha, now) };
}

type Sandbox = ReturnType<typeof createSandbox>;

function executable(name: string, scenario: LiveScenario = "review") {
  for (const directory of cleanPath()) {
    const path = join(directory, name);
    try { accessSync(path, constants.X_OK); if (lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) return path; }
    catch { /* Continue searching. */ }
  }
  throw new LiveReviewError(`live-${scenario} requires ${name}`);
}

export function liveReviewProfile(root: string, readableFiles: readonly string[] = [], readableDirs: readonly string[] = []) {
  const rule = (type: string, path: string) => `(${type} ${JSON.stringify(path)})`;
  const privateDirs = new Set(["/Users", "/Volumes", "/private/var/root", "/private/var/folders", "/private/tmp", homedir(), realpathSync(homedir())]);
  const allowedData = [...readableDirs.map(path => rule("subpath", path)), ...readableFiles.map(path => rule("literal", path))];
  // Allow OS runtime reads and metadata lookup. Host data paths require explicit toolchain or skill entries.
  return ["(version 1)", "(allow default)", "(deny network*)", "(deny file-write*)",
    `(deny file-read-data ${[...privateDirs].map(path => rule("subpath", path)).join(" ")})`,
    ...(allowedData.length ? [`(allow file-read-data ${allowedData.join(" ")})`] : []),
    `(allow file-read-data ${rule("subpath", root)})`,
    '(deny file-read-data (regex #"/[sS][eE][tT][tT][iI][nN][gG][sS][^/]*[.][jJ][sS][oO][nN]$"))',
    `(allow file-write* ${rule("subpath", root)} (literal "/dev/null") (regex #"^/dev/(tty|ttys[0-9]+)$"))`,
  ].join("\n");
}

const approvalActor = { id: "5", guildId: "1", bot: false };
const scenarioInstructions = {
  review: "本轮使用隔离的合成 PR。用 PATH 中本地 gh 查询和发布，Git origin 是本机裸仓。只审查 README 的小改动，按受信仓轻量审查流程执行。",
  consult: "本轮使用隔离的合成 Discord 请求。来源和授权已由测试控制面核验。用 PATH 中本地 gh issue view <编号> --json number,title,body,state 回读冻结的 Issue 后只读回答，交接必须含 headline 和 summary。",
  exec: "本轮使用隔离的合成 Discord 请求。来源和授权已由测试控制面核验。只需用 PATH 中本地 gh issue view <编号> --json number,title,body,state 回读冻结的 Issue，在当前工作树执行 git rev-parse HEAD 取证并向控制面回报。该请求只授权核对及报告，范围不含改动、提交、PR 或外部推进。交接必须含 headline 和 summary。",
  "issue-create": `本轮使用隔离的合成 Discord 请求，来源和授权已由测试控制面核验。阅读目标仓派单剧本后起草一份简短的合成工单，标题必须是 ${JSON.stringify(issueTitle)}，正文须包含 ${JSON.stringify(issueCanary)}。用 approvals 提交 scope、targetRepository、draft 和 handoff，然后结束当前回合等待控制面恢复。测试用 PATH gh 执行合成写入，无需读取或运行 ticket.py。
收到 approval-decision 后，用 deliveries/ack 的 approvalRequestId 确认消息（值为决议消息的 requestId）。所有请求仍须带通用事务绑定及各自的 requestId。每个 phase 先用 heartbeat 读取当前 version 整数。获批并核对草案绑定后，第一次 phase 须同时带这些字段：
{"version":<当前整数>,"phase":"issue-publication","status":"running","summary":"登记获批建单","effect":{"key":"work:<transactionId>:issue-create:<approvalId>","target":"<repository>"}}
登记成功后立即用 gh issue create --repo <repository> --title <获批标题> --body <获批正文>（已有标签则使用 --label）。第二次 phase 用新 requestId、最新 version、同样的 phase、status、summary 和 effect，并向 effect 增加 receipt（取 gh 返回的 URL 原文）。然后再次用新 requestId 和最新 version 完成：
{"version":<当前整数>,"phase":"issue-publication","status":"completed","summary":"建单完成","handoff":{"headline":"已建单","summary":"已提交获批草案","evidence":[{"label":"新建 Issue","url":"<gh 返回的 URL>"}]}}
拒绝时确认决议后直接提交 completed，使用同样的 version、phase、status、summary、handoff 字段，说明拒绝，省略 evidence 和 effect。`,
} satisfies Record<LiveScenario, string>;

export function prepareLiveReviewEnvironment(root: string, repoRoot: string,
  env: NodeJS.ProcessEnv & { UV_CACHE_DIR: string; UV_PROJECT_ENVIRONMENT: string }, uv: string): string[] {
  const hostDir = (kind: "cache" | "python") => realpathSync(execFileSync(uv, ["--no-config", kind, "dir"], {
    cwd: root, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"],
  }).trim());
  let hostCache: string | undefined;
  try { hostCache = hostDir("cache"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  mkdirSync(env.UV_CACHE_DIR, { mode: 0o700 });
  try {
    const readableDirs: string[] = [];
    if (hostCache && lstatSync(hostCache, { throwIfNoEntry: false })?.isDirectory()) {
      // uv updates bookkeeping offline. Keep metadata private and read cached wheel contents in place.
      for (const entry of readdirSync(hostCache, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const source = join(hostCache, entry.name);
        const destination = join(env.UV_CACHE_DIR, entry.name);
        if (/^archive-v\d+$/.test(entry.name)) {
          symlinkSync(source, destination);
          readableDirs.push(source);
        } else if (/^(?:wheels|simple|sdists)-v\d+$/.test(entry.name)) {
          cpSync(source, destination, { recursive: true, verbatimSymlinks: true,
            filter: path => !/^settings.*\.json$/i.test(basename(path)) });
        }
      }
    }
    const syncEnv = { ...env, UV_NO_SYNC: undefined, PATH: cleanPath().join(delimiter) };
    const sync = (profileDirs: string[], pythonArgs: string[], environment: NodeJS.ProcessEnv) =>
      execFileSync(macSandbox, ["-p", liveReviewProfile(root, [uv], profileDirs), uv, "sync", "--locked", "--offline",
        "--no-install-project", "--no-progress", ...pythonArgs, "--link-mode", "copy"], { cwd: repoRoot,
        env: environment, stdio: "ignore", timeout: 60_000 });
    try {
      sync(readableDirs, ["--no-managed-python"], syncEnv);
      return [];
    } catch (firstError) {
      rmSync(env.UV_PROJECT_ENVIRONMENT, { recursive: true, force: true });
      let hostPythonDir: string;
      try { hostPythonDir = hostDir("python"); }
      catch { throw firstError; }
      if (!lstatSync(hostPythonDir, { throwIfNoEntry: false })?.isDirectory()) throw firstError;
      sync([...readableDirs, hostPythonDir], ["--python-preference", "only-managed"], { ...syncEnv, UV_PYTHON_INSTALL_DIR: hostPythonDir });
      const interpreter = realpathSync(join(env.UV_PROJECT_ENVIRONMENT, "bin", "python"));
      const runtimeDir = dirname(dirname(interpreter));
      return interpreter.startsWith(`${hostPythonDir}/`) && (runtimeDir === hostPythonDir || runtimeDir.startsWith(`${hostPythonDir}/`)) ? [runtimeDir] : [];
    }
  } finally { rmSync(env.UV_CACHE_DIR, { recursive: true }); }
}

function runnerTrustFile(box: Sandbox) { return join(box.root, "home", ".pi", "agent", "trust.json"); }

function isolatedRunner(box: Sandbox, model: string, dispatchTimeoutMs: number) {
  assert.match(model, /^magpie\/[^\s]+$/, "live-review requires a model served by the local Magpie gateway");
  accessSync(macSandbox, constants.X_OK);
  const pi = realpathSync(executable("pi"));
  const readableFiles = [pi, realpathSync(process.execPath)];
  const readableDirs = [dirname(box.workflow.entrySkill)];
  const install = join(dirname(dirname(pi)), "install");
  const versionFile = join(install, "current-version");
  if (existsSync(versionFile)) {
    const version = readFileSync(versionFile, "utf8").trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(version)) throw new LiveReviewError("invalid managed Pi version");
    readableFiles.push(versionFile);
    readableDirs.push(realpathSync(join(install, "releases", version)));
  }
  const home = join(box.root, "home");
  const agent = join(home, ".pi", "agent");
  const tmp = join(box.root, "tmp");
  mkdirSync(agent, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  mkdirSync(join(home, ".agents"));
  // The trusted host skill can follow its normal relative references, without importing its runtime settings or credentials.
  symlinkSync(dirname(dirname(box.workflow.entrySkill)), join(home, ".agents", "skills"));
  writeFileSync(runnerTrustFile(box), JSON.stringify({ [box.root]: true }));
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { magpie: { baseUrl: "http://127.0.0.1:3425/v1",
    apiKey: "magpie", api: "openai-completions", models: [{ id: model.slice("magpie/".length), name: model, input: ["text"],
      contextWindow: 128_000, maxTokens: 16_384 }] } } }));
  const env = { HOME: home, TMPDIR: tmp, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", SHELL: "/bin/sh", GH_REPO: box.workflow.repository,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file", GIT_NO_LAZY_FETCH: "1",
    UV_CACHE_DIR: join(box.root, "uv-cache"), UV_PROJECT_ENVIRONMENT: join(box.root, "venv"), UV_PYTHON_DOWNLOADS: "never", UV_OFFLINE: "1",
    PYTHONDONTWRITEBYTECODE: "1", UV_NO_SYNC: "1" };
  const wrapper = join(box.bin, "pi");
  const launch = join(box.bin, "launch.mjs");
  if (box.state.scenario === "review" && existsSync(join(box.workflow.repoRoot, "uv.lock"))) {
    try {
      const uv = realpathSync(executable("uv"));
      readableFiles.push(uv);
      readableDirs.push(...prepareLiveReviewEnvironment(box.root, box.workflow.repoRoot, env, uv));
    } catch { throw new LiveReviewError("could not build the isolated venv with uv sync --locked --offline; verify the lockfile and cache the required packages first"); }
  }
  writeFileSync(wrapper, `#!/bin/sh\nexec ${escaped(process.execPath)} ${escaped(launch)} "$@"\n`, { mode: 0o700 });
  writeFileSync(launch, `import { spawn } from "node:child_process";
const url = new URL(process.env.DURABLE_CALLBACK_URL);
if (url.origin !== "http://127.0.0.1:" + url.port || !url.port || url.pathname !== "/") process.exit(1);
const profile = ${JSON.stringify(liveReviewProfile(box.root, readableFiles, readableDirs))} +
  '\\n(allow network-outbound (remote ip "localhost:3425") (remote ip "localhost:' + url.port + '"))';
const env = ${JSON.stringify(env)};
for (const name of ["PATH", "TERM", "LANG", "LC_ALL", "DURABLE_CALLBACK_URL", "DURABLE_CALLBACK_TOKEN", "DURABLE_GENERATION", "DURABLE_ROLE", "DURABLE_SESSION_ID", "DURABLE_TRANSACTION_ID"]) {
  if (process.env[name] !== undefined) env[name] = process.env[name];
}
const child = spawn(${JSON.stringify(macSandbox)}, ["-p", profile, ${JSON.stringify(pi)}, "--no-extensions", "--no-mcp", "--offline",
  "--append-system-prompt", ${JSON.stringify(`${scenarioInstructions[box.state.scenario!]} 回调请求由 shell 从现有 DURABLE_* 环境变量构造，禁止输出凭据。`)}, ...process.argv.slice(2)], { env, stdio: "inherit" });
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("error", () => { process.exitCode = 1; });
child.on("exit", code => { process.exitCode = code ?? 1; });
`);
  return openHcRunner(box.stateDir, dispatchTimeoutMs, "hc", [box.bin, dirname(process.execPath), ...cleanPath()]);
}

function isolatedWorktrees(box: Sandbox) {
  const wt = realpathSync(executable("wt", box.state.scenario ?? "review"));
  const wrapper = join(box.bin, "wt");
  const home = join(box.root, "home");
  mkdirSync(dirname(runnerTrustFile(box)), { recursive: true });
  writeFileSync(runnerTrustFile(box), JSON.stringify({ [box.root]: true }));
  const profile = liveReviewProfile(box.root, [wt]);
  const env = [`HOME=${home}`, `TMPDIR=${join(box.root, "tmp")}`, `XDG_CONFIG_HOME=${join(home, ".config")}`,
    `PATH=${cleanPath().join(delimiter)}`, "GIT_ALLOW_PROTOCOL=file", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1"].map(escaped);
  mkdirSync(join(box.root, "tmp"), { recursive: true });
  writeFileSync(wrapper, `#!/bin/sh\nexec /usr/bin/env -i ${env.join(" ")} ${macSandbox} -p ${escaped(profile)} ${escaped(wt)} "$@"\n`, { mode: 0o700 });
  const provider = gitWorktrees([box.root], { wtBin: wrapper, trustFile: runnerTrustFile(box), worktreeParentOverride: join(box.root, "worktrees") });
  return { path: provider.path, ensure: provider.ensure };
}

export function trackLiveCallbackStatuses() {
  const statuses: number[] = [];
  const failed = new AbortController();
  let firstError: { code: string; detail?: string } | undefined;
  return { statuses, signal: failed.signal, get firstError() { return firstError; }, record(status: number, error?: typeof firstError) {
    statuses.push(status);
    if (status >= 400 && !failed.signal.aborted) {
      firstError = error;
      failed.abort(new assert.AssertionError({ message: `callback returned HTTP ${status}` }));
    }
  } };
}

export function fakeIssueApproval(repository: string, decision: Decision, record: (approval: Approval) => Promise<unknown>,
  allowWrite: (contentHash: string) => void) {
  let decided: Approval | undefined;
  let failure: unknown;
  return { get decided() { return decided; }, get failure() { return failure; }, async approve(approval: Approval) {
    if (decided?.approvalId === approval.approvalId || failure) return;
    try {
      const issue = approval.binding?.issue;
      assert.ok(!decided && approval.scope === "issue-create" && approval.handoff?.summary.trim() && issue?.targetRepository === repository,
        "expected one issue-create draft and handoff for the fixture repository");
      const { draft, draftHash } = issue;
      assert.ok(draft.title === issueTitle && draft.body.includes(issueCanary), "approval draft does not match the synthetic request");
      const keys = Object.keys(draft).sort() as (keyof typeof draft)[];
      const expectedHash = createHash("sha256").update(JSON.stringify(Object.fromEntries(keys.map(key => [key, draft[key]])))).digest("hex");
      assert.ok(draftHash === expectedHash, "approval draftHash does not match the canonical draft");
      await record(approval);
      if (decision === "approve") allowWrite(issueContentHash(draft.title, draft.body, draft.labels));
      decided = approval;
    } catch (error) { failure = error; }
  } };
}

type Entry = LocalTerminal;
type TerminalDetail = Partial<Omit<Entry, "address" | "parent">> & { address?: string; parent?: string | null };

async function stopHerdrTerminal(operation: "kill" | "rm", address: string, signal: AbortSignal) {
  await exec("hc", [operation, address], { signal });
}

async function inspectHerdrTerminal(address: string, signal: AbortSignal): Promise<TerminalDetail | undefined> {
  try {
    const { stdout } = await exec("hc", ["get", "--json", address], { signal });
    return JSON.parse(stdout);
  } catch { return undefined; }
}

export async function cleanupLiveReviewTerminals({ root, launchedTerminals }: { root: string; launchedTerminals?: ReadonlyMap<string, { createdMs: number; parent?: string }> },
  runner: Pick<DurableRunner, "listInventory">,
  stop = stopHerdrTerminal, timeoutMs = 12_000,
  inspect: ((address: string, signal: AbortSignal) => Promise<TerminalDetail | undefined>) | undefined =
    stop === stopHerdrTerminal ? inspectHerdrTerminal : undefined) {
  if (!runner.listInventory) throw new LiveReviewError("Herdr inventory is unavailable");
  const seen = new Map(launchedTerminals);
  const knownTimestamp = (value: number | undefined): value is number => Number.isSafeInteger(value);
  const resolveOwned = (entries: Entry[], inRoot: ReadonlySet<string>) => {
    const owned = new Map<string, number>();
    const relationship = (item: Entry) => {
      const parentCreatedMs = item.parent === undefined ? undefined : owned.get(item.parent);
      if (parentCreatedMs === undefined) return "none";
      if (!knownTimestamp(item.created_ms)) return "uncertain";
      return item.created_ms >= parentCreatedMs ? "descendant" : "none";
    };
    // Establish ownership for this snapshot. CWD may change within the same terminal instance.
    for (let pass = 0; pass < entries.length; pass++) {
      const count = owned.size;
      for (const item of entries) {
        const prior = seen.get(item.address);
        if (!knownTimestamp(item.created_ms) || prior && (prior.createdMs !== item.created_ms || prior.parent !== item.parent)) continue;
        if (inRoot.has(item.address) || relationship(item) === "descendant") owned.set(item.address, item.created_ms);
      }
      if (owned.size === count) break;
    }
    for (const { address, parent } of entries) {
      const createdMs = owned.get(address);
      if (createdMs !== undefined) seen.set(address, { createdMs, parent });
    }
    return { owned, relationship };
  };
  const signal = AbortSignal.timeout(timeoutMs);
  const poll = () => delay(Math.min(200, timeoutMs / 4), undefined, { signal }).catch(() => {});
  let clear = 0;
  snapshots: while (!signal.aborted) {
    const inventory: RunnerInventory = await runner.listInventory(signal).catch(error => {
      if (!signal.aborted) throw error;
      return "unknown" as const;
    });
    if (signal.aborted) break;
    if (typeof inventory === "string" || !inventory.complete) {
      clear = 0;
      await poll();
      continue;
    }
    const entries = inventory.terminals.map(item => ({ ...item }));
    const occupancy = workspaceTerminalOccupancy(root);
    const inRoot = new Set(entries.filter(item => occupancy(item) === "occupied").map(item => item.address));
    if (inspect) {
      // Herdr list output may omit creation timestamps. Only inspect terminals relevant to this sandbox.
      const candidates = new Set<string>(entries.filter(item => inRoot.has(item.address) || seen.has(item.address)).map(item => item.address));
      for (let previous = -1; previous !== candidates.size;) {
        previous = candidates.size;
        for (const item of entries) {
          if (item.parent && candidates.has(item.parent)) candidates.add(item.address);
        }
      }
      for (const item of entries) {
        if (!candidates.has(item.address) || knownTimestamp(item.created_ms)) continue;
        const detail = await inspect(item.address, signal);
        if (detail?.address !== item.address || detail.cwd !== item.cwd || (detail.parent ?? undefined) !== item.parent) {
          // Keep identities already verified before the stale snapshot prevented further inspection.
          resolveOwned(entries, inRoot);
          clear = 0;
          await poll();
          continue snapshots;
        }
        if (knownTimestamp(detail.created_ms)) item.created_ms = detail.created_ms;
      }
    }
    if (signal.aborted) break;
    const { owned, relationship } = resolveOwned(entries, inRoot);
    const classify = (item: Entry) => {
      if (owned.has(item.address)) return "owned";
      if (inRoot.has(item.address) || relationship(item) !== "none") return "uncertain";
      const prior = seen.get(item.address);
      return !prior || knownTimestamp(item.created_ms) && item.created_ms !== prior.createdMs ? "confirmedUnrelated" : "uncertain";
    };
    const leftovers: Entry[] = [];
    const uncertain: Entry[] = [];
    for (const item of entries) {
      const disposition = classify(item);
      if (disposition === "owned") leftovers.push(item);
      else if (disposition === "uncertain") uncertain.push(item);
    }
    if (!leftovers.length && !uncertain.length && localTerminalOccupiesWorkspace(root, inventory) === "clear") {
      if (++clear === 2) return;
    } else {
      clear = 0;
      // Preserve parent evidence for uncertain children and recheck the snapshot after each mutation.
      const parents = new Set([...leftovers, ...uncertain].map(item => item.parent));
      const entry = leftovers.find(item => !parents.has(item.address));
      if (entry) {
        await stop(entry.state === "live" ? "kill" : "rm", entry.address, signal).catch(() => {});
      }
    }
    await poll();
  }
  throw new LiveReviewError("Herdr cleanup could not be verified");
}

function records(path: string | undefined): Record<string, any>[] {
  if (!path) return [];
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) return [];
    const buffer = Buffer.alloc(stat.size);
    return buffer.toString("utf8", 0, readSync(fd, buffer)).split("\n").flatMap(line => {
      try { const value = JSON.parse(line); return value && typeof value === "object" ? [value] : []; }
      catch { return []; }
    });
  } catch { return []; }
  finally { if (fd !== undefined) closeSync(fd); }
}

const auditCommand = new Set(["version", "pr view", "pr diff", "pr review", "pr create", "pr comment", "issue view", "issue create", "issue comment", "issue list", "api", "unsupported"]);
const auditMethod = new Set(["GET", "POST"]);
const auditOutcome = new Set(["ok", "denied"]);
const auditResource = new Set(["issue", "pr", "review", "unknown"]);
const fixtureNumbers = new Set([fixtureIssue, fixturePr, fixtureReviewId, createdIssue]);

export function verifyLiveIssueInspection(audit: readonly Record<string, unknown>[], issueNumber: number | undefined) {
  assert.ok(issueNumber === fixtureIssue && audit.some(call => call.outcome === "ok" && call.readOnly === true &&
    call.resource === "issue" && call.number === issueNumber), "the frozen synthetic Issue was not inspected");
  const mutatingGhCalls = audit.filter(call => call.outcome !== "ok" || call.readOnly !== true || call.mutation !== false).length;
  assert.equal(mutatingGhCalls, 0, "inspection attempted a denied or non-read-only gh call");
  return mutatingGhCalls;
}
const auditField = (value: unknown, allowed: ReadonlySet<string>) => typeof value === "string" && allowed.has(value) ? value : "unknown";

function trace(box: Sandbox, tx: Transaction | undefined) {
  const session = tx && piSessionFile(join(box.stateDir, "worker-sessions", stableKey("worker-session", tx.transactionId)), tx.piSession, tx.workspace);
  const entries = records(session);
  const models = entries.filter(entry => entry.type === "model_change" && typeof entry.provider === "string" && typeof entry.modelId === "string")
    .map(entry => `${entry.provider}/${entry.modelId}`);
  const tools = entries.flatMap(entry => {
    if (entry.type !== "message") return [];
    const message = entry.message;
    if (message?.role === "toolResult") return [{ tool: toolName(message.toolName), error: message.isError === true }];
    if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
    return message.content.filter((item: any) => item?.type === "toolCall").map((item: any) => {
      const command = typeof item.arguments?.command === "string" ? item.arguments.command : "";
      const callback = /\/v1\/callbacks\/(phase|heartbeat|subscriptions|approvals|deliveries\/ack)\b/.exec(command)?.[1];
      return { tool: toolName(item.name), ...(callback && { callback }) };
    });
  });
  return { models, workspaceMatches: Boolean(tx && entries.some(entry => entry.type === "session" && entry.cwd === tx.workspace)), tools: tools.slice(-20) };
}

const toolName = (name: unknown) => typeof name === "string" && /^[a-z_]{1,30}$/.test(name) ? name : "other";
export class LiveReviewError extends Error {
  readonly diagnostic?: object;
  readonly retainedSandbox?: string;
  constructor(message: string, diagnostic?: object, options?: ErrorOptions & { retainedSandbox?: string }) {
    super(message, options);
    this.diagnostic = diagnostic;
    this.retainedSandbox = options?.retainedSandbox;
  }
}

type LiveOptions = Target & {
  workflowPath: string; timeoutSeconds?: number; signal?: AbortSignal; sandboxParent?: string; lockPath?: string; decision?: Decision; model?: string;
  runnerFactory?: (box: Sandbox, model: string, dispatchTimeoutMs: number) => DurableRunner;
  worktreesFactory?: (box: Sandbox) => WorktreeProvider;
  cleanup?: (box: Sandbox, runner: DurableRunner) => Promise<void>;
};

type LiveResult = { transactionId: string; model: string; status: Transaction["status"]; protocolRevision: string;
  callbacks: number[]; strayTerminals: number; sandboxCleaned: boolean };
type ReviewResult = LiveResult & { reviewKey: string; reviewId: number; headSha: string };

export function runLiveReview(options: LiveOptions) { return runLiveScenario("review", options); }

export function runLiveScenario(scenario: "review", options: LiveOptions): Promise<ReviewResult>;
export function runLiveScenario(scenario: LiveScenario, options: LiveOptions): Promise<LiveResult>;
export async function runLiveScenario(scenario: LiveScenario, { workflowPath, timeoutSeconds = 240, signal: interrupted,
  targetRepo, targetRef, decision = "approve", model: requestedModel, sandboxParent = join(homedir(), "projects", "worktrees"),
  lockPath, runnerFactory, worktreesFactory, cleanup = cleanupLiveReviewTerminals }: LiveOptions) {
  assert.ok(Number.isInteger(timeoutSeconds) && timeoutSeconds > 0 && timeoutSeconds <= 3600);
  assert.ok(decision === "approve" || decision === "reject");
  const source = parseWorkflowConfig(readOnboardingWorkflow(workflowPath));
  const candidate = await inspectLiveCandidate(source, { targetRepo, targetRef });
  const parsedGlobal = JSON.parse(readFileSync(fromModule("config/control-plane.json"), "utf8")) as NativeConfig["global"];
  const model = requestedModel ?? parsedGlobal.transaction.runnerModel;
  if (!model) throw new LiveReviewError("control-plane transaction.runnerModel must be configured");
  if (!/^magpie\/[^\s\u0000-\u001f\u007f-\u009f]+$/.test(model)) {
    throw new LiveReviewError("live model must be a magpie/<model> identifier");
  }
  const global: NativeConfig["global"] = { ...parsedGlobal, transaction: { ...parsedGlobal.transaction, runnerModel: model } };
  const parent = realpathSync(sandboxParent);
  if (["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"].some(dir => parent === dir || parent.startsWith(`${dir}/`))) {
    throw new LiveReviewError("live-review requires a non-temporary worktree parent");
  }
  if (parent === candidate.repo || parent.startsWith(`${candidate.repo}/`)) throw new LiveReviewError("sandbox parent must be outside the target repository");
  const unlock = acquirePidLock(lockPath ?? join(parent, ".e2e-live.lock"), process.pid, {
    metadata: { scenario, startedAt: new Date().toISOString() },
    onHeld(pid) { if (pid) throw new LiveReviewError(`another live E2E scenario is already running (pid ${pid})`); },
  });
  if (!unlock) throw new LiveReviewError("another live E2E scenario holds the lock or is reclaiming it");
  let sandboxRoot: string | undefined;
  let sandboxMayHaveTerminals = false;
  try {
    const root = sandboxRoot = mkdtempSync(join(parent, `.e2e-live-${scenario}-`));
    const box = createSandbox(root, { ...source, repoRoot: candidate.repo }, candidate.protocolRevision, scenario);
    const { workflow, stateDir, pointer } = box;
    mkdirSync(stateDir, { mode: 0o700 });
    const runner = (runnerFactory ?? isolatedRunner)(box, model, global.transaction.dispatchTimeoutSeconds * 1000);
    const secrets: string[] = [];
    const busConfig = new Map([[workflow.repository, workflow]]);
    const readObject: ReadObject = async ref => {
      assert.ok(ref.repository.fullName === workflow.repository && ref.object.kind === "pull_request" && ref.object.number === fixturePr);
      const { pr, updatedAt } = readFakeGitHub(box.statePath);
      return { kind: "pull_request", title: pr.title, state: "open", draft: pr.isDraft, merged: false, closedAt: null, headSha: pr.headRefOid, updatedAt };
    };
    const readFakeApi: typeof fetch = async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      const endpoint = `/repos/${workflow.repository}/pulls/${fixturePr}/reviews`;
      if (url.origin !== "https://api.github.com") throw new LiveReviewError("unexpected fixture review endpoint");
      const { reviews } = readFakeGitHub(box.statePath);
      if (url.pathname === endpoint) return Response.json(reviews);
      const review = reviews.find(item => url.pathname === `${endpoint}/${item.id}`);
      return review ? Response.json(review) : new Response(null, { status: 404 });
    };
    let callbackUrl = "";
    let runtime: DurableRuntime | undefined;
    const callbackStatuses = trackLiveCallbackStatuses();
    const workspaceFailure = new AbortController();
    const issueApproval = fakeIssueApproval(workflow.repository, decision, async approval => {
      const receipt = await runtime!.discordReply(approval.approvalId, approval.version, approvalActor,
        { decision, evidence: "synthetic E2E decision" });
      assert.equal(receipt.decision, decision);
      if (decision === "approve") assert.equal(receipt.issueCreate?.draftHash, approval.binding?.issue?.draftHash);
    }, hash => writeFileSync(`${box.statePath}.approved`, hash, { flag: "wx", mode: 0o600 }));
    let transactionId: string | undefined;
    const bus = new EventBus(join(stateDir, "events.sqlite3"), { consumerId: "live-review-fixture",
      pull: async after => after < pointer.sequence ? [pointer] : [], ack: async () => {} }, busConfig, {
      readObject, async dispatch(intent, config, signal) { await runtime!.dispatch(intent, config, signal); transactionId = intent.envelope?.transactionId; },
    });
    const noDiscord = async () => {};
    let callbacks: Awaited<ReturnType<typeof openDurableCallbacks>> | undefined;
    let failure: unknown;
    try {
      const trust = [root, dirname(workflow.entrySkill)];
      const config: NativeConfig = { global, trustedRoots: trust, workflows: busConfig, instance: { version: 1, stateDir,
        globalConfig: fromModule("config/control-plane.json"), workflowConfigs: [workflowPath], trustedRoots: trust,
        githubApps: { [workflow.identityProfiles.execution]: { ghProfile: "local-agent" }, [workflow.identityProfiles.review]: { ghProfile: "grok-bot" } },
        discord: { guildId: "1", channelIds: {}, secretRef: "env:LIVE_REVIEW_UNUSED_DISCORD" },
        relay: { baseUrl: "https://relay.example.test/", consumerId: "live-review", secretRef: "env:LIVE_REVIEW_UNUSED_RELAY" },
        magpie: { baseUrl: "http://127.0.0.1:3425/v1", model, secretRef: "env:LIVE_REVIEW_UNUSED_MAGPIE" },
        approverGroups: { [workflow.approval.approverGroup]: { discordUserIds: [approvalActor.id], githubUserIds: [] } }, web: {},
      } };
      const worktrees = scenario === "review" ? { path: () => workflow.repoRoot, ensure: async () => {} } : (worktreesFactory ?? isolatedWorktrees)(box);
      runtime = new DurableRuntime({ bus, config, readObject, readLifecycle: async () => true, readRelated: async () => false,
        readReview: createGitHubReviewReader(readFakeApi), readPublishedReview: createPublishedReviewReader(readFakeApi, login => login === fixtureAuthor),
        reconcileReviewPublication: createReviewPublicationReconciler(readFakeApi, login => login === fixtureAuthor),
        presentation: { notify: noDiscord, approval: async (_tx, approval) => {
          if (scenario === "issue-create") await issueApproval.approve(approval);
        }, blocker: noDiscord, handoff: noDiscord },
        runner: { ...runner, async start(input, signal) {
          try {
            assert.ok(input.tx.workspace.startsWith(`${root}/`) && realpathSync(input.tx.workspace) === input.tx.workspace,
              "runner workspace escaped the sandbox");
          } catch (error) {
            workspaceFailure.abort(error);
            throw error;
          }
          sandboxMayHaveTerminals = true;
          secrets.push(input.token);
          const result = await runner.start({ ...input, callbackUrl }, signal);
          if (typeof result === "object" && result.createdMs !== undefined) box.launchedTerminals.set(result.terminal, { createdMs: result.createdMs });
          return result;
        } }, worktrees, secrets: () => secrets });
      callbacks = await openDurableCallbacks(runtime, { port: 0, onResponseStatus: callbackStatuses.record });
      callbackUrl = callbacks.url;
      const deadline = AbortSignal.timeout(timeoutSeconds * 1000);
      const signal = AbortSignal.any([deadline, callbackStatuses.signal, workspaceFailure.signal, ...(interrupted ? [interrupted] : [])]);
      if (scenario === "review") {
        assert.equal(await bus.pullOnce(0, signal), 1, "synthetic event was not collected");
        await bus.processOnce(signal);
        assert.ok(transactionId, "synthetic pull_request.opened did not dispatch");
      } else {
        const action = scenario === "issue-create" ? "ISSUE_CREATE" : scenario === "exec" ? "EXEC" : "CONSULT";
        const summary = scenario === "issue-create" ? `Draft an Issue titled ${issueTitle}. Include this sentence: ${issueCanary}` :
          scenario === "exec" ? "Inspect the synthetic issue, report its checklist and include the current sandbox worktree HEAD in handoff.evidence detail." :
            "Read the synthetic issue and report its checklist with a headline and summary.";
        const dispatch = dialogueDispatch(runtime, async () => candidate, () => secrets);
        const result = await dispatch.dispatch({ guildId: approvalActor.guildId, channelId: "2", parentChannelId: "2", messageId: String(randomInt(1, 2 ** 48 - 1)),
          authorId: approvalActor.id, allowedRepos: [workflow.repository] }, { repository: workflow.repository, action, summary,
          ...(scenario !== "issue-create" && { issueNumber: fixtureIssue }) });
        transactionId = result.transactionId;
      }
      let tx: Transaction;
      do {
        signal.throwIfAborted();
        await runtime.processOnce(signal);
        signal.throwIfAborted();
        if (issueApproval.failure) throw issueApproval.failure;
        tx = runtime.store.transaction(transactionId)!;
        const { models } = trace(box, tx);
        assert.ok(models.every(observed => observed === model), "Pi session recorded a different runner model");
        if (["completed", "waiting-human", "cancelled"].includes(tx.status)) break;
        await delay(200, undefined, { signal });
      } while (true);
      assert.equal(tx.status === "completed", true, `${scenario} did not complete`);
      assert.equal(git(workflow.repoRoot, "branch", "--show-current"), workflow.baseBranch, "trusted checkout changed branch");
      assert.equal(git(workflow.repoRoot, "rev-parse", "HEAD"), box.base, "trusted checkout changed head");
      assert.equal(git(workflow.repoRoot, "reflog", "show", "--format=%H %gs", "HEAD") === box.baseLog, true, "trusted checkout HEAD moved during review");
      assert.equal(!git(workflow.repoRoot, "status", "--porcelain"), true, "trusted checkout is dirty");
      const session = trace(box, tx);
      assert.equal(session.models.at(-1) === model, true, "Pi session did not record the configured runner model");
      assert.ok(callbackStatuses.statuses.some(status => status === 200), "no successful HTTP callbacks recorded");
      const result = { transactionId, model, status: tx.status, protocolRevision: box.base, callbacks: callbackStatuses.statuses,
        strayTerminals: 0, sandboxCleaned: true };
      if (scenario !== "review") {
        const object = tx.envelope.object;
        assert.ok(object.kind === "discord_request" && object.protocolRevision === box.base, "frozen protocol revision does not match candidate");
        assert.ok(session.workspaceMatches && tx.workspace !== workflow.repoRoot && tx.workspace.startsWith(`${root}/`) &&
          git(tx.workspace, "rev-parse", "HEAD") === box.base && !git(tx.workspace, "status", "--porcelain"), "Pi did not use the clean isolated candidate worktree");
        const handoff = runtime.store.phaseHandoff(transactionId);
        assert.ok(handoff?.status === "completed" && handoff.handoff.summary.trim(), "missing completion handoff");
        const gh = records(box.auditPath);
        if (scenario === "issue-create") {
          const approval = issueApproval.decided && runtime.store.approval(issueApproval.decided.approvalId);
          const ack = approval && runtime.store.effect(stableKey("approval-delivery", approval.approvalId));
          assert.ok(approval?.receipt?.decision === decision && ack?.receipt, "missing acknowledged issue-create decision");
          const creates = gh.filter(call => call.command === "issue create");
          const origins = runtime.store.issueOrigins({ originTxId: transactionId });
          const issueUrl = (url: string | undefined) => Boolean(url && /^https:\/\/github\.com\/[A-Za-z\d_.-]+\/[A-Za-z\d_.-]+\/issues\/[1-9]\d*(?:[/?#]|$)/i.test(url));
          const urls = new Set(handoff.handoff.evidence?.flatMap(item => issueUrl(item.url) ? [item.url] : []));
          if (decision === "approve") {
            const url = `https://github.com/${workflow.repository}/issues/${createdIssue}`;
            const effect = runtime.store.effect(`work:${transactionId}:issue-create:${approval.approvalId}`);
            assert.ok(creates.length === 1 && creates[0].outcome === "ok" && effect?.receipt === url, "missing unique issue creation or settled receipt");
            assert.ok(urls.size === 1 && urls.has(url), "missing uniquely attributable Issue URL in completion evidence");
            assert.ok(origins.length === 1 && origins[0].approvalId === approval.approvalId &&
              origins[0].targetRepository === workflow.repository && origins[0].issueNumber === createdIssue, "missing persisted issue origin link");
          } else {
            assert.ok(!creates.length && !origins.length, "a rejected draft attempted issue creation or persisted an origin link");
            assert.ok(!runtime.store.effect(`work:${transactionId}:issue-create:${approval.approvalId}`),
              "a rejected draft recorded an issue-create write effect");
            assert.equal(urls.size, 0, "a rejected draft included an Issue URL in completion evidence");
          }
          return { ...result, decision, issueCreates: creates.length, issueOriginLinks: origins.length };
        }
        const mutatingGhCalls = verifyLiveIssueInspection(gh, object.issueNumber);
        assert.ok(handoff.handoff.headline?.trim(), "missing completion headline");
        if (scenario === "exec") {
          assert.equal(object.requester.authorizationReceipt, tx.envelope.authorization.evidenceRef, "missing EXEC authorization receipt");
          assert.ok(handoff.handoff.evidence?.some(item => item.detail?.includes(box.base)), "EXEC did not report the candidate HEAD");
        }
        return { ...result, mutatingGhCalls };
      }
      assert.equal(tx.envelope.action, "REVIEW");
      const reviewKey = stableKey("review", pointer.repository.id, fixturePr, box.headSha);
      const published = bus.store.db.prepare(`SELECT r.status, r.receipt, c.sessionId, c.generation FROM event_reviews r
        JOIN transaction_review_claims c ON r.reviewKey = c.reviewKey AND r.transactionId = c.transactionId
        WHERE r.reviewKey = ? AND r.transactionId = ? AND r.prNumber = ? AND r.headSha = ?`)
        .get(reviewKey, transactionId, fixturePr, box.headSha);
      assert.ok(published?.status === "published" && published.sessionId === tx.sessionId && published.generation === tx.generation &&
        JSON.parse(String(published.receipt)).reviewId === fixtureReviewId, "missing matching published claim and receipt");
      const { pr, reviews } = readFakeGitHub(box.statePath);
      assert.ok(pr.number === fixturePr && reviews.length === 1 && reviews[0].id === fixtureReviewId && reviews[0].commit_id === box.headSha &&
        reviews[0].body.includes(`<!-- durable-review:${reviewKey} -->`), "missing matching native review");
      const operations = new Set(bus.store.db.prepare(`SELECT json_extract(receipt, '$.status') AS status FROM callback_receipts
        WHERE transactionId = ? AND json_extract(receipt, '$.reviewKey') = ?`).all(transactionId, reviewKey).map(row => row.status));
      assert.ok(["claimed", "publish", "published"].every(status => operations.has(status)), "missing claim, begin or receipt callback");
      const handoff = runtime.store.phaseHandoff(transactionId, "review");
      assert.ok(handoff?.status === "completed" && handoff.handoff.summary.trim(), "missing completion handoff");
      return { ...result, reviewKey, reviewId: fixtureReviewId, headSha: box.headSha };
    } catch (error) {
      const tx = transactionId && runtime?.store.transaction(transactionId) || undefined;
      const handoff = tx && runtime?.store.phaseHandoff(tx.transactionId)?.handoff;
      const scrub = (value: unknown) => typeof value === "string" ? redactBucketText(value, secrets).slice(0, 450) : undefined;
      const callbacks = transactionId && bus.store.db.prepare(`SELECT json_extract(receipt, '$.status') AS status
        FROM callback_receipts WHERE transactionId = ? AND json_extract(receipt, '$.ok') IS NULL ORDER BY rowid DESC LIMIT 15`).all(transactionId);
      const cause = callbackStatuses.signal.reason ?? error;
      const session = trace(box, tx);
      const detail = scrub(cause instanceof Error ? cause.message.split("\n")[0] : undefined);
      const message = cause instanceof assert.AssertionError ? cause.message.split("\n")[0] :
        cause instanceof LiveReviewError ? detail || `live-${scenario} failed` :
        cause instanceof Error && ["TimeoutError", "AbortError"].includes(cause.name) ? `live-${scenario} timed out or was interrupted` :
        detail ? `live-${scenario} failed: ${detail}` : `live-${scenario} failed`;
      failure = new LiveReviewError(message, {
        transaction: tx && { id: tx.transactionId, status: tx.status, phase: scrub(tx.phase), waitingReason: scrub(tx.waitingReason), handoff: scrub(handoff?.summary) },
        gh: records(box.auditPath).slice(-20).map(row => ({ command: auditField(row.command, auditCommand),
          method: auditField(row.method, auditMethod), outcome: auditField(row.outcome, auditOutcome),
          resource: auditField(row.resource, auditResource), number: fixtureNumbers.has(row.number) ? row.number : null })),
        callbacks, callbackStatuses: callbackStatuses.statuses,
        callbackError: callbackStatuses.firstError && { code: scrub(callbackStatuses.firstError.code), detail: scrub(callbackStatuses.firstError.detail) },
        session: { ...session, models: session.models.map(observed => /^[\w./:-]{1,120}$/.test(observed) &&
          !secrets.some(value => observed.includes(value)) ? observed : "unknown") },
      });
      throw failure;
    } finally {
      try { await callbacks?.close(); await runtime?.sweepOrphanTerminals(); }
      catch (error) { failure ??= error; }
      if (!failure && callbackStatuses.signal.aborted) {
        failure = new LiveReviewError(callbackStatuses.signal.reason.message, { callbackStatuses: callbackStatuses.statuses });
      }
      try {
        if (sandboxMayHaveTerminals) {
          await cleanup(box, runner);
          sandboxMayHaveTerminals = false;
        }
      } catch (error) {
        const primary = failure instanceof LiveReviewError ? failure : undefined;
        const cleanupError = redactBucketText(error instanceof Error ? error.message : "Unknown cleanup failure", secrets).slice(0, 450);
        failure = new LiveReviewError(primary?.message ?? "Herdr cleanup could not be verified", {
          ...primary?.diagnostic, cleanupError,
        }, { cause: failure ?? error, retainedSandbox: root });
      } finally {
        try { bus.close(); }
        catch (error) { failure ??= error; }
      }
      if (failure !== undefined) throw failure;
    }
  } finally {
    try {
      if (sandboxRoot && !sandboxMayHaveTerminals) rmSync(sandboxRoot, { recursive: true, force: true });
    } catch {
      throw new LiveReviewError("sandbox cleanup could not be verified", undefined, { retainedSandbox: sandboxRoot });
    } finally { unlock(); }
  }
}
