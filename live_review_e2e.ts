import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { redactBucketText } from "./bucket_entries.ts";
import { openDurableCallbacks } from "./durable_callbacks.ts";
import { localTerminalOccupiesWorkspace, workspaceTerminalOccupancy, type LocalTerminal } from "./herdr_inventory.ts";
import { openHcRunner, piSessionFile, type DurableRunner, type RunnerInventory } from "./durable_runner.ts";
import { DurableRuntime } from "./durable_runtime.ts";
import type { Transaction } from "./durable_store.ts";
import { EventBus } from "./event_bus.ts";
import { createGitHubReviewReader, createPublishedReviewReader, createReviewPublicationReconciler } from "./event_github.ts";
import { stableKey, type ReadObject, type Workflow } from "./event_router.ts";
import { fixtureAuthor, fixturePr, fixtureReviewId, readFakeGitHub, type FakeGitHub } from "./live_review_gh.ts";
import { parseWorkflowConfig, type NativeConfig } from "./native_config.ts";
import { openedReview, readOnboardingWorkflow } from "./workflow_onboarding_runner.ts";

const exec = promisify(execFile);
const macSandbox = "/usr/bin/sandbox-exec";
const escaped = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
const fromModule = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const cleanPath = () => (process.env.PATH ?? "").split(delimiter).filter(path => isAbsolute(path) &&
  !path.split("/").some(part => part.startsWith("pi-gh-identity-")));

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
    "-c", "user.name=Synthetic Review Fixture", "-c", "user.email=fixture@example.test", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 25_000,
    env: { PATH: cleanPath().join(delimiter), GIT_ALLOW_PROTOCOL: "file", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trimEnd();
}

function createSandbox(root: string, source: Workflow) {
  assert.ok(source.baseBranch, "live-review requires baseBranch");
  const baseBranch = source.baseBranch;
  const base = git(source.repoRoot, "rev-parse", "--verify", `refs/remotes/origin/${baseBranch}^{commit}`);
  assert.match(base, /^[a-f0-9]{40}$/);
  const origin = join(root, "origin.git");
  const repoRoot = join(root, "trusted-base");
  const prCheckout = join(root, "synthetic-pr");
  git(root, "init", "--bare", "--initial-branch", baseBranch, origin);
  git(origin, "fetch", "--no-tags", "--no-recurse-submodules", "--", source.repoRoot, `${base}:refs/heads/${baseBranch}`);
  git(root, "clone", "--no-local", "--branch", baseBranch, "--", origin, repoRoot);
  git(root, "clone", "--no-local", "--branch", baseBranch, "--", origin, prCheckout);
  const headRefName = `e2e-review-${fixturePr}`;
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
  const headSha = git(prCheckout, "rev-parse", "HEAD");
  git(prCheckout, "push", "origin", `HEAD:refs/heads/${headRefName}`, `HEAD:refs/pull/${fixturePr}/head`);
  rmSync(prCheckout, { recursive: true });
  git(repoRoot, "fetch", "--no-tags", "origin", `refs/pull/${fixturePr}/head:refs/remotes/origin/${headRefName}`);
  const now = new Date().toISOString();
  const state: FakeGitHub = { repository: source.repository, origin, base, updatedAt: now, reviews: [], pr: {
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
  const workflow = { ...source, repoRoot, entrySkill: realpathSync(source.entrySkill) };
  const baseLog = git(repoRoot, "reflog", "show", "--format=%H %gs", "HEAD");
  return { root, workflow, base, baseLog, headSha, statePath, auditPath, bin, gh, state, sourceRoot: source.repoRoot,
    stateDir: join(root, "state"), pointer: openedReview(source.repository, fixturePr, headSha, now) };
}

type Sandbox = ReturnType<typeof createSandbox>;

function executable(name: string) {
  for (const directory of cleanPath()) {
    const path = join(directory, name);
    try { accessSync(path, constants.X_OK); if (lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) return path; }
    catch { /* Continue searching. */ }
  }
  throw new LiveReviewError(`live-review requires ${name}`);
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
  mkdirSync(tmp);
  mkdirSync(join(home, ".agents"));
  // The trusted host skill can follow its normal relative references, without importing its runtime settings or credentials.
  symlinkSync(dirname(dirname(box.workflow.entrySkill)), join(home, ".agents", "skills"));
  writeFileSync(join(agent, "trust.json"), JSON.stringify({ [box.root]: true }));
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { magpie: { baseUrl: "http://127.0.0.1:3425/v1",
    apiKey: "magpie", api: "openai-completions", models: [{ id: model.slice("magpie/".length), name: model, input: ["text"],
      contextWindow: 128_000, maxTokens: 16_384 }] } } }));
  const env = { HOME: home, TMPDIR: tmp, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", SHELL: "/bin/sh", GH_REPO: box.workflow.repository,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file", GIT_NO_LAZY_FETCH: "1",
    UV_CACHE_DIR: join(box.root, "uv-cache"), UV_PROJECT_ENVIRONMENT: join(box.root, "venv"), UV_PYTHON_DOWNLOADS: "never", UV_OFFLINE: "1" };
  const wrapper = join(box.bin, "pi");
  const launch = join(box.bin, "launch.mjs");
  if (existsSync(join(box.workflow.repoRoot, "uv.lock"))) {
    try {
      const sourceEnv = join(box.sourceRoot, ".venv");
      if (lstatSync(sourceEnv, { throwIfNoEntry: false })?.isDirectory()) {
        const interpreter = realpathSync(join(sourceEnv, "bin", "python"));
        const managedPython = realpathSync(homedir()) + "/.local/share/uv/python/";
        if (interpreter.startsWith(managedPython)) readableDirs.push(dirname(dirname(interpreter)));
        cpSync(sourceEnv, env.UV_PROJECT_ENVIRONMENT, { recursive: true, verbatimSymlinks: true,
          filter: path => !/^settings.*\.json$/i.test(basename(path)) });
      }
      const uv = realpathSync(executable("uv"));
      readableFiles.push(uv);
      execFileSync(macSandbox, ["-p", liveReviewProfile(box.root, readableFiles, readableDirs), uv, "sync", "--frozen", "--offline",
        "--no-install-project", "--no-progress"], { cwd: box.workflow.repoRoot,
        env: { ...env, PATH: cleanPath().join(delimiter) }, stdio: "ignore", timeout: 60_000 });
    } catch { throw new LiveReviewError("offline uv dependencies unavailable for the isolated lockfile; prepare the target repo .venv first"); }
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
  "--append-system-prompt", "本轮使用隔离的合成 PR。用 PATH 中本地 gh 查询和发布，Git origin 是本机裸仓。只审查 README 的小改动，按受信仓轻量审查流程执行。回调请求由 shell 从现有 DURABLE_* 环境变量构造，禁止输出凭据。", ...process.argv.slice(2)], { env, stdio: "inherit" });
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("error", () => { process.exitCode = 1; });
child.on("exit", code => { process.exitCode = code ?? 1; });
`);
  return openHcRunner(box.stateDir, dispatchTimeoutMs, "hc", [box.bin, dirname(process.execPath), ...cleanPath()]);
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

export async function cleanupLiveReviewTerminals({ root }: { root: string }, runner: Pick<DurableRunner, "listInventory">,
  stop = stopHerdrTerminal, timeoutMs = 12_000,
  inspect: ((address: string, signal: AbortSignal) => Promise<TerminalDetail | undefined>) | undefined =
    stop === stopHerdrTerminal ? inspectHerdrTerminal : undefined) {
  if (!runner.listInventory) throw new LiveReviewError("Herdr inventory is unavailable");
  const seen = new Map<string, { createdMs: number; parent?: string }>();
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

const auditCommand = new Set(["version", "pr view", "pr diff", "pr review", "api", "unsupported"]);
const auditMethod = new Set(["GET", "POST"]);
const auditOutcome = new Set(["ok", "denied"]);
const auditField = (value: unknown, allowed: ReadonlySet<string>) => typeof value === "string" && allowed.has(value) ? value : "unknown";

function trace(box: Sandbox, tx: Transaction | undefined, secret: string[]) {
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
  return { models: models.filter(model => /^[\w./-]{1,120}$/.test(model) && !secret.some(value => model.includes(value))), tools: tools.slice(-20) };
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

export async function runLiveReview({ workflowPath, timeoutSeconds = 240, signal: interrupted,
  sandboxParent = join(homedir(), "projects", "worktrees"), runnerFactory, cleanup = cleanupLiveReviewTerminals }: {
    workflowPath: string; timeoutSeconds?: number; signal?: AbortSignal; sandboxParent?: string;
    runnerFactory?: (box: Sandbox, model: string, dispatchTimeoutMs: number) => DurableRunner; cleanup?: (box: Sandbox, runner: DurableRunner) => Promise<void>;
  }) {
  assert.ok(Number.isInteger(timeoutSeconds) && timeoutSeconds > 0 && timeoutSeconds <= 3600);
  const source = parseWorkflowConfig(readOnboardingWorkflow(workflowPath));
  const global = JSON.parse(readFileSync(fromModule("config/control-plane.json"), "utf8")) as NativeConfig["global"];
  const model = global.transaction.runnerModel;
  if (!model) throw new LiveReviewError("control-plane transaction.runnerModel must be configured");
  const parent = realpathSync(sandboxParent);
  if (["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"].some(dir => parent === dir || parent.startsWith(`${dir}/`))) {
    throw new LiveReviewError("live-review requires a non-temporary worktree parent");
  }
  const root = mkdtempSync(join(parent, ".e2e-live-review-"));
  let sandboxMayHaveTerminals = false;
  try {
    const box = createSandbox(root, source);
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
    let runtime: DurableRuntime;
    let transactionId: string | undefined;
    const bus = new EventBus(join(stateDir, "events.sqlite3"), { consumerId: "live-review-fixture",
      pull: async after => after < pointer.sequence ? [pointer] : [], ack: async () => {} }, busConfig, {
      readObject, async dispatch(intent, config, signal) { await runtime.dispatch(intent, config, signal); transactionId = intent.envelope?.transactionId; },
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
        magpie: { baseUrl: "http://127.0.0.1:3425/v1", model, secretRef: "env:LIVE_REVIEW_UNUSED_MAGPIE" }, approverGroups: {}, web: {},
      } };
      runtime = new DurableRuntime({ bus, config, readObject, readLifecycle: async () => true, readRelated: async () => false,
        readReview: createGitHubReviewReader(readFakeApi), readPublishedReview: createPublishedReviewReader(readFakeApi, login => login === fixtureAuthor),
        reconcileReviewPublication: createReviewPublicationReconciler(readFakeApi, login => login === fixtureAuthor),
        presentation: { notify: noDiscord, approval: noDiscord, blocker: noDiscord, handoff: noDiscord },
        runner: { ...runner, start(input, signal) {
          sandboxMayHaveTerminals = true;
          secrets.push(input.token);
          return runner.start({ ...input, callbackUrl }, signal);
        } },
        // The dedicated clone is the transaction worktree. Its base ref is frozen before dispatch.
        worktrees: { path: () => workflow.repoRoot, ensure: async () => {} }, secrets: () => secrets });
      callbacks = await openDurableCallbacks(runtime, { port: 0 });
      callbackUrl = callbacks.url;
      const deadline = AbortSignal.timeout(timeoutSeconds * 1000);
      const signal = interrupted ? AbortSignal.any([deadline, interrupted]) : deadline;
      assert.equal(await bus.pullOnce(0, signal), 1, "synthetic event was not collected");
      await bus.processOnce(signal);
      assert.ok(transactionId, "synthetic pull_request.opened did not dispatch");
      let tx: Transaction;
      do {
        signal.throwIfAborted();
        await runtime.processOnce(signal);
        tx = runtime.store.transaction(transactionId)!;
        if (["completed", "waiting-human", "cancelled"].includes(tx.status)) break;
        await delay(200, undefined, { signal });
      } while (true);
      assert.equal(tx.status === "completed", true, "review did not complete");
      assert.equal(tx.envelope.action, "REVIEW");
      assert.equal(git(workflow.repoRoot, "branch", "--show-current"), workflow.baseBranch, "trusted checkout changed branch");
      assert.equal(git(workflow.repoRoot, "rev-parse", "HEAD"), box.base, "trusted checkout changed head");
      assert.equal(git(workflow.repoRoot, "reflog", "show", "--format=%H %gs", "HEAD") === box.baseLog, true, "trusted checkout HEAD moved during review");
      assert.equal(!git(workflow.repoRoot, "status", "--porcelain"), true, "trusted checkout is dirty");
      const { models } = trace(box, tx, secrets);
      assert.equal(models.at(-1) === model, true, "Pi session did not record the configured runner model");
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
      return { transactionId, model, status: tx.status, reviewKey, reviewId: fixtureReviewId, headSha: box.headSha, sandboxCleaned: true };
    } catch (error) {
      const tx = transactionId && runtime!.store.transaction(transactionId) || undefined;
      const handoff = tx && runtime!.store.phaseHandoff(tx.transactionId)?.handoff;
      const scrub = (value: unknown) => typeof value === "string" ? redactBucketText(value, secrets).slice(0, 450) : undefined;
      const callbacks = transactionId && bus.store.db.prepare(`SELECT json_extract(receipt, '$.status') AS status
        FROM callback_receipts WHERE transactionId = ? AND json_extract(receipt, '$.ok') IS NULL ORDER BY rowid DESC LIMIT 15`).all(transactionId);
      failure = new LiveReviewError(error instanceof assert.AssertionError ? error.message.split("\n")[0] :
        ["TimeoutError", "AbortError"].includes((error as Error).name) ? "live-review timed out or was interrupted" : "live-review failed", {
        transaction: tx && { id: tx.transactionId, status: tx.status, phase: scrub(tx.phase), waitingReason: scrub(tx.waitingReason), handoff: scrub(handoff?.summary) },
        gh: records(box.auditPath).slice(-20).map(row => ({ command: auditField(row.command, auditCommand),
          method: auditField(row.method, auditMethod), outcome: auditField(row.outcome, auditOutcome) })),
        callbacks, session: trace(box, tx, secrets),
      });
      throw failure;
    } finally {
      try { await callbacks?.close(); await runtime!?.sweepOrphanTerminals(); }
      catch (error) { failure ??= error; }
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
    if (!sandboxMayHaveTerminals) rmSync(root, { recursive: true, force: true });
  }
}
