#!/usr/bin/env node
import { herdrTerminalName, listLocalHerdrInventory } from "../../../../herdr_inventory.ts";
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { constants, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { defaultDeployRoot, parseReleaseMetadata, readRuntimeRelease, releaseIdPattern, sourceRefPattern } from '../../../../runtime_release.ts';
import { canonicalDeploymentPath, deploymentPathsOverlap } from '../../../../deployment_paths.ts';
import { DatabaseSync } from 'node:sqlite';
import { redactLocalPaths } from '../../../../path_redaction.ts';
import { redactOutbound } from '../../../../text_redact.ts';
import { acquirePidLock } from '../../../../pid_lock.ts';
import { isValidHealthSnapshot } from '../../../../health_contract.ts';

export { defaultDeployRoot };

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const safeRemove = join(homedir(), '.pi/agent/skills/worktrunk-isolation/scripts/wt-safe-remove.sh');
const execute = promisify(execFile);
const shaPattern = /^[0-9a-f]{40}$/;
const healthPath = '/health';
const defaultStateDir = join(homedir(), '.config/discord-bot/state');
export const defaultRetain = 5;
const defaultStdoutLog = join(homedir(), '.config/discord-bot/logs/stdout.log');
const defaultStderrLog = join(homedir(), '.config/discord-bot/logs/stderr.log');
const logLimit = 256 * 1024;
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const scalar = value => ['string', 'number', 'boolean'].includes(typeof value) ? value : null;
const fields = (value, names) => Object.fromEntries(names.map(name => [name, scalar(value?.[name])]));

export class VerificationError extends Error {}
function requireThat(condition, message) {
  if (!condition) throw new VerificationError(message);
}

const sensitiveHeader = /\b(?:(?:set-)?cookie|authorization)\s*["'`\\]*\s*[:=]/i;

const redactText = value => sensitiveHeader.test(value) ? '[REDACTED]' : redactOutbound(redactLocalPaths(value));

export function redact(value) {
  if (typeof value === 'string') return sensitiveHeader.test(value) ? '[REDACTED]' : redactText(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redactText(key),
      /^(?:set-cookie|cookie|authorization)$/i.test(key) ? '[REDACTED]' : redact(entry)]));
  }
  return value;
}

export async function command(file, args, { cwd, timeout = 10_000, env: inherited = process.env } = {}) {
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) => !name.startsWith('GIT_')));
  if (file === 'git') Object.assign(env, { GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' });
  try {
    const { stdout } = await execute(file, args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024,
      env });
    return { stdout, code: 0 };
  } catch (error) {
    // Child stderr can contain remote URLs, environment values, or paths.
    return { stdout: '', code: typeof error.code === 'number' ? error.code : -1 };
  }
}

async function checked(exec, file, args, options, message) {
  const result = await exec(file, args, options);
  requireThat(result.code === 0, message);
  return result.stdout;
}

function gitAt(exec, cwd) {
  return (args, message, timeout) => checked(exec, 'git', ['--no-optional-locks', '--no-replace-objects', ...args], { cwd, timeout }, message);
}

async function publicWorkflowPath(alias, repoRoot) {
  requireThat(typeof alias === 'string' && /^[a-z0-9._-]+$/.test(alias) && !/^\.{1,2}$|^settings/i.test(alias), 'invalid workflow alias');
  const root = await realpath(repoRoot);
  const directory = join(root, 'config', 'workflows');
  requireThat(await realpath(directory) === directory, 'workflow directory must be inside the checkout');
  return join(directory, `${alias}.json`);
}

function readOnboardingWorkflow(workflowPath) {
  requireThat(/^[a-z0-9._-]+\.json$/.test(basename(workflowPath)) && !/^settings.*\.json$/i.test(basename(workflowPath)),
    'onboarding requires a public workflow JSON file');
  const fd = openSync(workflowPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireThat(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024, 'expected a regular workflow JSON file');
    const text = readFileSync(fd, 'utf8');
    requireThat(JSON.parse(text).version === 2, 'onboarding requires a version 2 workflow: the legacy matrix and bot protocol are retired');
    return text;
  } finally { closeSync(fd); }
}

async function inspectOnboardingCandidate(workflow, { targetRepo, targetRef }, { verifyRemote = false, execute }) {
  const baseBranch = workflow.baseBranch ?? 'main';
  const fail = (message) => { throw new Error(message); };
  let repo;
  try {
    repo = realpathSync(targetRepo ?? workflow.repoRoot);
    const bare = (await execute(repo, ['rev-parse', '--is-bare-repository'])).trim() === 'true';
    repo = realpathSync((await execute(repo, ['rev-parse', bare ? '--absolute-git-dir' : '--show-toplevel'])).trimEnd());
  } catch { return fail('target repo must be an existing Git repository'); }
  const checked = async (args, message) => {
    try { return await execute(repo, args); }
    catch { return fail(message); }
  };
  const ref = targetRef ?? `refs/remotes/origin/${baseBranch}`;
  const revision = (await checked(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
    targetRef === undefined ? 'missing local origin baseline' : 'target ref does not resolve to a commit')).trim();
  if (!/^[0-9a-f]{40}$/.test(revision)) fail('target revision must be a 40-hex commit');
  const remoteSynced = verifyRemote && targetRef === undefined ? true : null;
  if (remoteSynced) {
    const remote = (await checked(['ls-remote', '--heads', 'origin', `refs/heads/${baseBranch}`], 'could not query origin baseline')).trim();
    if (remote !== `${revision}\trefs/heads/${baseBranch}`) fail('local origin baseline differs from origin');
  }
  const entry = await checked(['--literal-pathspecs', 'ls-tree', '-z', revision, '--', 'AGENTS.md'], 'could not inspect baseline tree');
  const match = /^(?:100644|100755) blob ([0-9a-f]{40})\t/.exec(entry);
  if (!match || entry.slice(match[0].length) !== 'AGENTS.md\0') return fail('AGENTS.md must be a regular blob at the baseline commit');
  const agentsBytes = Number(await checked(['cat-file', '-s', match[1]], 'could not read AGENTS.md size'));
  if (!Number.isInteger(agentsBytes) || agentsBytes <= 0 || agentsBytes > 262_144) fail('AGENTS.md is empty or exceeds 262144 bytes');
  const instructions = await checked(['show', '--no-ext-diff', '--no-textconv', `${revision}:AGENTS.md`], 'could not read AGENTS.md');
  if (!instructions.trim() || instructions.includes('\0')) fail('AGENTS.md is empty or unsafe');
  return { repo, baseBranch, remoteSynced, revision, agentsBytes, instructions };
}

export async function preflight({ workflow: alias, offline = false, targetRepo, targetRef, repoRoot = checkout, exec = command } = {}) {
  const workflowPath = await publicWorkflowPath(alias, repoRoot);
  const { parseWorkflowConfigV2 } = await import('../../../../native_config.ts');
  try {
    const workflow = parseWorkflowConfigV2(readOnboardingWorkflow(workflowPath));
    const { instructions, repo, ...candidate } = await inspectOnboardingCandidate(workflow, { targetRepo, targetRef }, {
      verifyRemote: !offline, execute: (cwd, args) => gitAt(exec, cwd)(args, 'could not inspect candidate revision', 25_000),
    });
    return { workflow: alias, repository: workflow.repository, ...candidate };
  } catch (error) {
    // Configuration and Git inspection failures are safe to show; they never carry credentials or transcripts.
    if (error instanceof VerificationError || error instanceof Error && typeof error.code === "string") throw error;
    throw new Error(error instanceof Error ? error.message : String(error));
  }
}

/**
 * L2: the two-repository pure-config proof. Without `--model` it runs offline against a faux model and
 * asserts every deterministic step. With `--model magpie/<id>` the same control plane drives a real model
 * through the local Magpie gateway; live runs are serialised by `<sandbox parent>/.e2e-live.lock`.
 */
export async function isolated({ workflow, repoRoot = checkout, run, model, timeout = '240', runLive } = {}) {
  const workflowPath = await publicWorkflowPath(workflow, repoRoot);
  requireThat(model === undefined || /^magpie\/[^\s\u0000-\u001f\u007f-\u009f]+$/.test(model), '--model must be a magpie/<model-id> identifier');
  requireThat(/^[1-9]\d*$/.test(timeout) && Number(timeout) <= 3600, '--timeout must be an integer between 1 and 3600 seconds');
  const { parseWorkflowConfigV2 } = await import('../../../../native_config.ts');
  parseWorkflowConfigV2(await readFile(workflowPath, 'utf8'));
  let unlock;
  if (model !== undefined) {
    const { acquirePidLock } = await import('../../../../pid_lock.ts');
    unlock = acquirePidLock(join(tmpdir(), '.e2e-live.lock'), process.pid, { metadata: { command: 'isolated', model, startedAt: new Date().toISOString() },
      onHeld(pid) { if (pid) throw new VerificationError(`another live E2E scenario is already running (pid ${pid})`); } });
    requireThat(unlock, 'another live E2E scenario holds the lock or is reclaiming it');
  }
  try {
    const onboarding = run ?? runLive;
    requireThat(typeof onboarding === 'function', 'isolated onboarding runner has been retired');
    return { workflow, ...await onboarding({ workflowPath, ...(model !== undefined && { model, timeoutSeconds: Number(timeout) }) }) };
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    // Runtime assertions can include protocol text or private checkout paths.
    throw new VerificationError('isolated onboarding did not pass', { cause: error });
  } finally { unlock?.(); }
}

export const liveReview = options => live('review', options);
export const liveConsult = options => live('consult', options);
export const liveExec = options => live('exec', options);
export const liveIssueCreate = options => live('issue-create', options);

async function live(scenario, { workflow, timeout = '240', targetRepo, targetRef, model = 'magpie/group/workhorse', repoRoot = checkout, runLive } = {}) {
  requireThat(/^[1-9]\d*$/.test(timeout) && Number(timeout) <= 3600, '--timeout must be an integer between 1 and 3600 seconds');
  requireThat(/^magpie\/[^\s\u0000-\u001f\u007f-\u009f]+$/.test(model), '--model must be a magpie/<model-id> identifier');
  const workflowPath = await publicWorkflowPath(workflow, repoRoot);
  if (typeof runLive !== 'function') {
    throw new VerificationError(`live-${scenario} runner has been retired`);
  }
  return { workflow, ...await runLive(scenario, { workflowPath, targetRepo, targetRef, model, timeoutSeconds: Number(timeout) }) };
}

function consoleOrigin(baseUrl) {
  const origin = new URL(baseUrl ?? 'http://127.0.0.1:5432');
  requireThat(origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && !origin.username && !origin.password &&
    origin.pathname === '/' && !origin.search && !origin.hash, 'base URL must be a bare HTTP 127.0.0.1 origin');
  return origin;
}

function consoleClient(baseUrl, fetcher, deadline) {
  const origin = consoleOrigin(baseUrl);
  return async (path, signal = AbortSignal.timeout(5000)) => fetcher(new URL(path, origin),
    { redirect: 'error', signal: deadline ? AbortSignal.any([signal, deadline]) : signal });
}

async function responseJson(response, name) {
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new VerificationError(`${name} returned HTTP ${response.status}`);
  }
  return object(await response.json());
}

function worktrees(porcelain) {
  return porcelain.split('\0\0').filter(Boolean).map(record => {
    const entries = record.split('\0');
    const value = prefix => entries.find(entry => entry.startsWith(prefix))?.slice(prefix.length);
    return { path: value('worktree '), branch: value('branch refs/heads/'), head: value('HEAD '),
      unavailable: entries.some(entry => /^(?:locked|prunable)(?: |$)/.test(entry)) };
  });
}

async function primaryCheckout(exec, root) {
  const git = gitAt(exec, root ?? checkout);
  const [primary] = worktrees(await git(['worktree', 'list', '--porcelain', '-z'], 'could not list Git worktrees'));
  requireThat(primary?.path, 'primary Git checkout is unavailable');
  if (root) requireThat(await realpath(root) === await realpath(primary.path), 'repo-root must be the primary checkout');
  return primary.path;
}

async function repoHealth(exec, root) {
  const git = gitAt(exec, root);
  const sha = (await git(['rev-parse', '--verify', 'HEAD'], 'could not inspect primary checkout HEAD')).trim();
  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], 'could not inspect primary checkout branch')).trim();
  const clean = !(await git(['status', '--porcelain', '--untracked-files=all', '-z'], 'could not inspect primary checkout status'));
  return { sha, branch, clean };
}

export function isLaunchAgentLabel(label) {
  return typeof label === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$(?![\s\S])/.test(label);
}

function launchTarget(label) {
  requireThat(isLaunchAgentLabel(label), 'invalid LaunchAgent label');
  return `gui/${process.getuid()}/${label}`;
}

async function launchInfo(exec, label) {
  const result = await exec('/bin/launchctl', ['list']);
  for (const line of result.stdout.split('\n')) {
    const [pidField, exitField, candidate] = line.trim().split(/\s+/);
    if (result.code !== 0 || candidate !== label) continue;
    const pid = /^[1-9]\d*$/.test(pidField) ? Number(pidField) : null;
    return { state: pid ? 'running' : 'stopped', pid, lastExitCode: /^-?\d+$/.test(exitField) ? Number(exitField) : null };
  }
  return { state: null, pid: null, lastExitCode: null };
}

async function logTail(path, since) {
  const unreadable = { text: null, marker: null, complete: false };
  if (!/^[\w.-]+\.log$/.test(basename(path))) return unreadable;
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const metadata = await file.stat();
    const { size, dev, ino, nlink } = metadata;
    if (!metadata.isFile() || nlink !== 1) return unreadable;
    const continued = since?.dev === dev && since?.ino === ino && since.size <= size;
    const windowStart = continued ? since.size : 0;
    const start = Math.max(windowStart, size - logLimit);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), marker: { size, dev, ino },
      complete: start === windowStart && bytesRead === buffer.length && (!since || continued) };
  } catch (error) {
    if (['ENOENT', 'ELOOP', 'EACCES', 'EPERM', 'ENOTDIR'].includes(error.code)) return unreadable;
    throw error;
  } finally { await file?.close(); }
}

async function logSummary(stdoutLog, stderrLog, readLog, logSince) {
  const [stdout, stderr] = await Promise.all([readLog(stdoutLog, logSince?.stdout), readLog(stderrLog, logSince?.stderr)]);
  const logReadable = { stdout: typeof stdout.text === 'string', stderr: typeof stderr.text === 'string' };
  return { logReadable, measurementWindow: { mode: logSince ? 'since_restart' : 'retained_tail', maxBytesPerLog: logLimit,
    complete: stdout.complete === true && stderr.complete === true },
    readySeen: logReadable.stdout ? stdout.text.includes('discord-project-bot ready') : null,
    stderrErrorCount: logReadable.stderr ? stderr.text.split(/\r?\n/).filter(line => /\b(?:[a-z]*error|fatal|exception|uncaught|unhandled)\b/i.test(line)).length : null };
}

async function pathType(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function currentDeployment(root) {
  const current = join(root, 'current');
  const invalid = error => ({ valid: false, releaseId: null, sha: null, shortSha: null, builtAt: null,
    sourceRef: null, lockfileSha256: null, error });
  try {
    const link = await pathType(current);
    if (!link) return invalid('current is missing');
    if (!link.isSymbolicLink()) return invalid('current is not a symlink');
    const directory = await realpath(current);
    const rootPath = await realpath(root);
    const id = basename(directory);
    if (!releaseIdPattern.test(id) || directory !== join(rootPath, 'releases', id)) {
      return invalid('current does not point to a managed release');
    }
    const { mode, ...release } = readRuntimeRelease(pathToFileURL(join(directory, 'release.json')));
    return mode === 'dist' ? { valid: true, ...release } : invalid('current release metadata is missing or invalid');
  } catch {
    return invalid('current could not be resolved');
  }
}

export async function health({ baseUrl, label = 'com.nantas.discord-bot', deployRoot = defaultDeployRoot, exec = command, fetcher = fetch,
  stdoutLog = defaultStdoutLog, stderrLog = defaultStderrLog, readLog = logTail, logSince, signal } = {}) {
  const get = consoleClient(baseUrl, fetcher, signal);
  launchTarget(label);
  const [deploy, info, snapshot, logs] = await Promise.all([
    currentDeployment(deployRoot), launchInfo(exec, label), get(healthPath).then(response => responseJson(response, 'health')),
    logSummary(stdoutLog, stderrLog, readLog, logSince),
  ]);
  const { state, pid, lastExitCode } = info;
  const snapshotOk = isValidHealthSnapshot(snapshot);
  const runtime = Object.hasOwn(snapshot, 'release') ? {
    ...fields(snapshot.release, ['mode', 'releaseId', 'sha', 'shortSha', 'builtAt', 'sourceRef', 'lockfileSha256']),
    pid: scalar(snapshot.pid),
  } : { mode: 'unavailable_pre_rollout', releaseId: null, sha: null, pid: null };
  const runtimeMatchesDeploy = deploy.valid && runtime.mode === 'dist' && runtime.sha === deploy.sha &&
    runtime.releaseId === deploy.releaseId && pid > 0 && runtime.pid === pid;
  // launchctl list retains the PREVIOUS run's exit status while a replacement PID is running,
  // so lastExitCode is reported for observability but must not gate health.
  const healthy = deploy.valid && runtimeMatchesDeploy && state === 'running' && pid > 0 &&
    logs.readySeen === true && logs.logReadable.stderr && snapshotOk && snapshot.ok === true && snapshot.ready === true;
  return redact({ healthy, deploy, runtime, runtimeMatchesDeploy, launchAgent: { state, pid, lastExitCode }, logs,
    snapshot: { status: 200, ok: snapshotOk, ready: scalar(snapshot.ready), worksCount: scalar(snapshot.worksCount),
      gatesCount: scalar(snapshot.gatesCount), frictionsCount: scalar(snapshot.frictionsCount),
      runtimeVersion: scalar(snapshot.runtimeVersion) } });
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function localReleases(root) {
  const directory = join(root, 'releases');
  const entry = await pathType(directory);
  if (!entry) return [];
  requireThat(entry.isDirectory(), 'releases must be a directory inside the deployment root');
  const entries = await readdir(directory, { withFileTypes: true });
  return entries.flatMap(entry => {
    if (!entry.isDirectory() || !releaseIdPattern.test(entry.name)) return [];
    const { mode, ...release } = readRuntimeRelease(pathToFileURL(join(directory, entry.name, 'release.json')));
    return mode === 'dist' ? [release] : [];
  }).sort((a, b) => Date.parse(b.builtAt) - Date.parse(a.builtAt) || b.releaseId.localeCompare(a.releaseId));
}

async function independentDeploymentRoot(exec, deployRoot, repoRoot, rollback) {
  const root = canonicalDeploymentPath(deployRoot);
  const verify = path => requireThat(!deploymentPathsOverlap(root, path), 'deploy-root must be disjoint from the source repository');
  const probe = (cwd, flag) => exec('git', ['--no-optional-locks', '--no-replace-objects', 'rev-parse', '--path-format=absolute', flag], { cwd });
  if (repoRoot !== undefined) {
    verify(repoRoot);
    const common = await probe(repoRoot, '--git-common-dir');
    if (common.code === 0) {
      verify(canonicalDeploymentPath(common.stdout.trim()));
      const tree = await probe(repoRoot, '--show-toplevel');
      if (tree.code === 0) verify(canonicalDeploymentPath(tree.stdout.trim()));
      else requireThat(rollback, 'could not resolve the source worktree root');
    } else {
      requireThat(rollback, 'could not resolve the source Git directory');
      requireThat(common.code === 128, 'could not verify whether the source path is a Git repository');
    }
  }
  if (rollback && (await pathType(root))?.isDirectory()) {
    for (let directory = root; ; directory = dirname(directory)) {
      requireThat(!await pathType(join(directory, '.git')), 'deploy-root must be disjoint from the source repository');
      if (dirname(directory) === directory) break;
    }
    const existing = await probe(root, '--git-dir');
    requireThat(existing.code !== 0, 'deploy-root must be disjoint from the source repository');
    requireThat(existing.code === 128, 'could not verify whether deploy-root is inside a Git repository');
  }
  return root;
}

async function resolveTarget(exec, repoRoot, sourceRef, expectedSha, apply) {
  requireThat(sourceRefPattern.test(sourceRef) && !sourceRef.includes('..') && !sourceRef.includes('//'), 'invalid source ref');
  requireThat(expectedSha === undefined || shaPattern.test(expectedSha), '--expected-sha must be a 40-hex commit');
  const git = gitAt(exec, repoRoot);
  const remoteBranch = sourceRef.match(/^(?:refs\/remotes\/)?origin\/([^~^]+)$/)?.[1];
  let sha;
  if (remoteBranch && !apply) {
    // Look up the branch without updating local refs during a dry run.
    const ref = 'refs/heads/' + remoteBranch;
    const advertised = (await git(['ls-remote', '--exit-code', '--heads', 'origin', ref], 'could not look up origin branch', 120_000)).trim();
    const [oid, advertisedRef] = advertised.split('\t');
    requireThat(advertisedRef === ref, 'origin did not return the requested branch');
    sha = oid;
  } else {
    const ref = remoteBranch ? 'refs/remotes/origin/' + remoteBranch : sourceRef;
    if (remoteBranch) await git(['fetch', '--no-auto-maintenance', '--no-write-fetch-head', 'origin',
      '+refs/heads/' + remoteBranch + ':' + ref], 'could not fetch origin branch', 120_000);
    sha = (await git(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], 'could not resolve target commit')).trim();
  }
  requireThat(shaPattern.test(sha), 'target must be a 40-hex commit');
  requireThat(expectedSha === undefined || sha === expectedSha, 'target commit does not match --expected-sha');
  // A deploy target must be merged into origin/main; an explicit --sha cannot ship an unmerged commit.
  const mainTip = (await git(['ls-remote', '--exit-code', '--heads', 'origin', 'refs/heads/main'], 'could not look up origin/main', 120_000)).trim().split('\t')[0];
  requireThat(shaPattern.test(mainTip), 'origin did not return the main branch');
  if (mainTip !== sha) {
    const ancestor = await exec('git', ['--no-optional-locks', '--no-replace-objects', 'merge-base', '--is-ancestor', sha, mainTip], { cwd: repoRoot });
    requireThat(ancestor.code === 0, 'target commit is not merged into origin/main');
  }
  return { sha, shortSha: sha.slice(0, 12), sourceRef, expectedSha: expectedSha ?? null };
}

async function prepareRelease({ root, repoRoot, exec, target, now, verifyTypecheck }) {
  const directories = [join(root, 'releases'), join(root, '.staging')];
  for (const directory of directories) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    requireThat((await lstat(directory)).isDirectory(), 'deployment storage must use real directories');
  }
  const builtAt = new Date(now()).toISOString();
  const id = target.shortSha + '-' + builtAt.replace(/[-:.]/g, '');
  const [releases, stagingRoot] = directories;
  let releaseId = id;
  while (await pathType(join(releases, releaseId))) releaseId = id + '-' + randomUUID().slice(0, 8);
  const staging = await mkdtemp(join(stagingRoot, releaseId + '-'));
  const archive = staging + '.tar';
  try {
    await gitAt(exec, repoRoot)(['archive', '--format=tar', '--output=' + archive, target.sha], 'could not export target commit', 120_000);
    await checked(exec, 'tar', ['-xf', archive, '-C', staging], {}, 'could not extract target commit');
    const lockfile = join(staging, 'package-lock.json');
    requireThat((await pathType(lockfile))?.isFile(), 'release is missing package-lock.json');
    const lockfileSha256 = createHash('sha256').update(await readFile(lockfile)).digest('hex');
    if (verifyTypecheck) {
      await checked(exec, 'npm', ['ci'], { cwd: staging, timeout: 180_000 }, 'npm ci failed');
      await checked(exec, 'npm', ['run', 'typecheck'], { cwd: staging, timeout: 120_000 }, 'npm run typecheck failed');
      await checked(exec, 'npm', ['prune', '--omit=dev'], { cwd: staging, timeout: 180_000 }, 'npm prune --omit=dev failed');
    } else {
      await checked(exec, 'npm', ['ci', '--omit=dev'], { cwd: staging, timeout: 180_000 }, 'npm ci --omit=dev failed');
    }
    requireThat((await pathType(join(staging, 'node_modules', '.package-lock.json')))?.isFile(),
      'npm ci did not produce the installed package lockfile');
    const scripts = ['discord_bot.ts'];
    for (const file of [...scripts, 'config/control-plane.json', 'config/schema/instance.schema.json']) {
      requireThat((await pathType(join(staging, file)))?.isFile(), 'release is missing required runtime file: ' + file);
    }
    for (const directory of ['prompts']) {
      requireThat((await pathType(join(staging, directory)))?.isDirectory(), 'release is missing runtime directory: ' + directory);
    }
    for (const script of scripts) {
      await checked(exec, process.execPath, ['--check', script], { cwd: staging }, 'release script failed syntax check: ' + script);
    }
    const manifest = join(staging, 'release.json');
    await writeFile(manifest, JSON.stringify({ version: 1, releaseId, sha: target.sha, shortSha: target.shortSha, builtAt,
      sourceRef: target.sourceRef, lockfileSha256, nodeVersion: process.version }, null, 2) + '\n', { flag: 'wx', mode: 0o444 });
    const release = parseReleaseMetadata(JSON.parse(await readFile(manifest, 'utf8')), releaseId);
    requireThat(release, 'release metadata failed validation');
    await rename(staging, join(releases, releaseId));
    return release;
  } finally {
    await Promise.all([rm(staging, { recursive: true, force: true }), rm(archive, { force: true })]);
  }
}

async function switchCurrent(root, releaseId) {
  const current = join(root, 'current');
  const entry = await pathType(current);
  requireThat(!entry || entry.isSymbolicLink(), 'refusing to replace current because it is not a symlink');
  const temporary = join(root, '.current-' + randomUUID());
  await symlink('releases/' + releaseId, temporary);
  try { await rename(temporary, current); }
  finally { await rm(temporary, { force: true }); }
}

async function restartLaunchAgent({ exec, label, service, pid, alive, wait, tolerateExited = false, captureLogSince, commitLogSince }) {
  const stop = async (oldPid, tolerate) => {
    try {
      await checked(exec, '/bin/launchctl', ['kill', 'SIGTERM', service], {}, 'could not request LaunchAgent shutdown');
    } catch (error) {
      if (!tolerate || alive(oldPid)) throw error;
    }
    for (let attempt = 0; attempt < 30 && alive(oldPid); attempt++) await wait(1000);
    requireThat(!alive(oldPid), 'old LaunchAgent PID did not exit');
  };
  const pollReplacement = async () => {
    let replacement = await launchInfo(exec, label);
    for (let attempt = 0; attempt < 3 && !replacement.pid; attempt++) {
      await wait(1000);
      replacement = await launchInfo(exec, label);
    }
    return replacement;
  };
  if (!captureLogSince) {
    if (pid) {
      await stop(pid, tolerateExited);
      if ((await pollReplacement()).pid) return pid;
    }
    await checked(exec, '/bin/launchctl', ['kickstart', service], {}, 'could not kickstart LaunchAgent');
    return pid;
  }
  let excludedPid = pid;
  if (pid) await stop(pid, tolerateExited);
  for (let attempt = 0; attempt < 3; attempt++) {
    let current = await launchInfo(exec, label);
    if (!current.pid) {
      const candidate = await captureLogSince();
      current = await launchInfo(exec, label);
      if (!current.pid) {
        commitLogSince(candidate);
        await checked(exec, '/bin/launchctl', ['kickstart', service], {}, 'could not kickstart LaunchAgent');
        return excludedPid;
      }
    }
    await stop(current.pid, true);
    excludedPid = current.pid;
  }
  throw new VerificationError('LaunchAgent restarted before a clean log window could be captured');
}

async function waitForRelease(options, release, previousPid, wait) {
  const deadline = AbortSignal.timeout(30_000);
  for (let attempt = 0; attempt < 30 && !deadline.aborted; attempt++) {
    try {
      const status = await health({ ...options, signal: deadline });
      if (status.healthy && status.deploy.releaseId === release.releaseId && status.deploy.sha === release.sha &&
        status.launchAgent.pid !== previousPid && status.logs.measurementWindow.complete && status.logs.stderrErrorCount === 0) return status;
    } catch (error) {
      if (!(error instanceof VerificationError || error instanceof TypeError || ['TimeoutError', 'AbortError'].includes(error.name))) throw error;
    }
    if (attempt < 29 && !deadline.aborted) await wait(1000);
  }
  throw new VerificationError('replacement LaunchAgent did not become healthy');
}

async function logMarkers(readLog, stdoutLog, stderrLog) {
  const [stdout, stderr] = await Promise.all([readLog(stdoutLog), readLog(stderrLog)]);
  requireThat(stdout.marker && stderr.marker && typeof stdout.text === 'string' && typeof stderr.text === 'string',
    'LaunchAgent logs must be readable before restart');
  return { stdout: stdout.marker, stderr: stderr.marker };
}

export async function rollout({ apply = false, rollback = false, allowStopped = false, sha, expectedSha, expectedTargetSha, expectedCurrentSha,
  verifyTypecheck = false, release: requestedId, retain = defaultRetain,
  baseUrl, label = 'com.nantas.discord-bot', repoRoot, deployRoot = defaultDeployRoot,
  stdoutLog = defaultStdoutLog, stderrLog = defaultStderrLog, exec = command, fetcher = fetch, readLog = logTail,
  alive = processAlive, wait = delay, now = Date.now, onRecoveryUpdate } = {}) {
  const service = launchTarget(label);
  consoleOrigin(baseUrl);
  requireThat(/^\d+$/.test(String(retain)) && Number.isSafeInteger(Number(retain)) && Number(retain) >= 2, '--retain must be an integer of at least 2');
  retain = Number(retain);
  requireThat(!requestedId || rollback, '--release requires --rollback');
  requireThat(expectedSha === undefined || expectedTargetSha === undefined || expectedSha === expectedTargetSha,
    'conflicting expected target SHAs');
  expectedSha ??= expectedTargetSha;
  requireThat(typeof allowStopped === 'boolean', 'allowStopped must be a boolean');
  requireThat(!rollback || !allowStopped, '--allow-stopped is for deploy');
  requireThat(typeof verifyTypecheck === 'boolean', 'verifyTypecheck must be a boolean');
  requireThat(!rollback || (expectedSha === undefined && expectedCurrentSha === undefined && !verifyTypecheck),
    'expected SHA and typecheck options are for deploy');
  // A deploy must name the reviewed commit so a moved origin cannot silently ship something else.
  requireThat(rollback || typeof expectedSha === 'string' && shaPattern.test(expectedSha),
    '--expected-sha is required for deploy rollout and must be a 40-hex commit');
  requireThat(expectedCurrentSha === undefined || shaPattern.test(expectedCurrentSha), 'invalid confirmed current SHA');
  requireThat(!rollback || !(requestedId && sha), 'use either --release or --sha to select a rollback');
  requireThat(!rollback || sha === undefined || shaPattern.test(sha), 'rollback --sha must be a 40-hex commit');
  const action = rollback ? 'rollback' : 'deploy';
  if (!rollback) repoRoot ??= checkout;
  if (repoRoot !== undefined) repoRoot = canonicalDeploymentPath(repoRoot);
  const root = await independentDeploymentRoot(exec, deployRoot, repoRoot, rollback);
  const targetCommit = rollback ? null : await resolveTarget(exec, repoRoot, sha ?? 'origin/main', expectedSha, apply);
  const buildPlan = verifyTypecheck ? ['export target commit into staging', 'install dependencies, typecheck, and prune dev dependencies',
    'validate and publish release'] : ['export target commit into staging and install production dependencies', 'validate and publish release'];
  const plan = [...(rollback ? [] : buildPlan),
    'atomically switch current', 'request SIGTERM and wait for old PID to exit', 'kickstart if stopped', 'verify new PID, release, and health'];
  const current = await currentDeployment(root);
  const availableRollback = (await localReleases(root)).filter(release => release.releaseId !== current.releaseId);
  const target = rollback ? availableRollback.find(release => requestedId ? release.releaseId === requestedId : !sha || release.sha === sha) : targetCommit;
  requireThat(target, 'no matching rollback release other than current');
  if (!apply) return redact({ applied: false, action, current, target, plan, ...(rollback ? {} : { retain, availableRollback }) });

  const before = await launchInfo(exec, label);
  requireThat(rollback || allowStopped ? before.state !== null : before.state === 'running' && before.pid > 0,
    rollback ? 'rollback requires a loaded LaunchAgent' : allowStopped ? 'rollout requires a loaded LaunchAgent' : 'rollout requires a running LaunchAgent');
  let logSince = await logMarkers(readLog, stdoutLog, stderrLog);
  const currentEntry = await pathType(join(root, 'current'));
  requireThat(!currentEntry || (currentEntry.isSymbolicLink() && (current.valid || rollback)),
    'current exists but is not a valid release');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const unlock = acquirePidLock(join(root, '.rollout.lock'));
  requireThat(unlock, 'another rollout holds the deployment lock');
  try {
    const previous = await currentDeployment(root);
    requireThat(previous.releaseId === current.releaseId && previous.sha === current.sha, 'current changed during rollout preparation');
    if (expectedCurrentSha !== undefined) {
      const git = gitAt(exec, repoRoot);
      const currentSha = previous.valid ? previous.sha : (await git(['rev-parse', '--verify', 'HEAD'], 'could not resolve checkout HEAD')).trim();
      requireThat(currentSha === expectedCurrentSha, 'current commit changed since confirmation');
      await git(['merge-base', '--is-ancestor', currentSha, target.sha], 'confirmed target is not a fast-forward from the current commit');
    }
    const release = rollback ? (await localReleases(root)).find(release => release.releaseId === target.releaseId && release.sha === target.sha) :
      await prepareRelease({ root, repoRoot, exec, target, now, verifyTypecheck });
    requireThat(release, 'selected rollback release changed during preparation');
    const unchanged = await launchInfo(exec, label);
    // An explicit --allow-stopped opts into crash-loop recovery semantics: any loaded state is accepted,
    // the PID is re-read after preparation, and an already exited transient PID is tolerated at restart.
    const recoveringStopped = allowStopped;
    if (!recoveringStopped) requireThat(unchanged.pid === before.pid && unchanged.state === before.state, 'LaunchAgent changed during rollout preparation');
    else requireThat(unchanged.state !== null, 'LaunchAgent unloaded during rollout preparation');
    const activePid = unchanged.pid;
    logSince = await logMarkers(readLog, stdoutLog, stderrLog);
    const options = { baseUrl, label, deployRoot: root, exec, fetcher, stdoutLog, stderrLog, readLog, logSince };
    const restart = pid => restartLaunchAgent({ exec, label, service, pid, alive, wait, tolerateExited: recoveringStopped,
      captureLogSince: recoveringStopped ? () => logMarkers(readLog, stdoutLog, stderrLog) : undefined,
      commitLogSince: marker => { options.logSince = marker; } });
    await switchCurrent(root, release.releaseId);
    let status;
    try {
      const excludedPid = await restart(activePid);
      status = await waitForRelease(options, release, excludedPid, wait);
    } catch (error) {
      const failure = new VerificationError(error instanceof VerificationError ? error.message : 'replacement verification failed', { cause: error });
      failure.diagnostic = { autoRolledBack: false, restoredRelease: null, rollbackHealthy: false };
      if (previous.valid) {
        const publishRecovery = async () => {
          try { await onRecoveryUpdate?.({ ...failure.diagnostic }); }
          catch { /* receipt storage must not interrupt service recovery */ }
        };
        try {
          await switchCurrent(root, previous.releaseId);
          failure.diagnostic.autoRolledBack = true;
          failure.diagnostic.restoredRelease = previous.releaseId;
          await publishRecovery();
          const recoveryExec = (file, args, opts) => exec(file, args, { ...opts, recovery: true });
          const recoveryWait = ms => wait(ms, { recovery: true });
          const replacement = await launchInfo(recoveryExec, label);
          // Restore service even if capturing a clean recovery log window fails.
          let rollbackSince;
          try { rollbackSince = await logMarkers(readLog, stdoutLog, stderrLog); } catch { /* recovery still needs a restart */ }
          const rollbackExcludedPid = await restartLaunchAgent({ exec: recoveryExec, label, service, pid: replacement.pid, alive, wait: recoveryWait, tolerateExited: true });
          const restored = await waitForRelease({ ...options, exec: recoveryExec, logSince: rollbackSince }, previous, rollbackExcludedPid, recoveryWait);
          failure.diagnostic.rollbackHealthy = Boolean(rollbackSince && restored.healthy);
        } catch { /* keep the original rollout failure and recovery status */ }
        finally { if (failure.diagnostic.autoRolledBack) await publishRecovery(); }
      }
      throw failure;
    }
    const prunedReleases = [];
    if (!rollback) {
      for (const candidate of (await localReleases(root)).slice(retain)) {
        if ([release.releaseId, previous.releaseId].includes(candidate.releaseId)) continue;
        await rm(join(root, 'releases', candidate.releaseId), { recursive: true });
        prunedReleases.push(candidate.releaseId);
      }
    }
    return redact({ applied: true, action, release, previousRelease: previous.releaseId, prunedReleases, previousPid: activePid,
      ranNpmCi: !rollback, health: status });
  } finally { unlock(); }
}

const discordUrl = value => typeof value === 'string' && discordUrlPattern.test(value) ? value : null;
const channel = value => discordUrl(value)?.match(discordUrlPattern)[1] ?? null;
const activeStatuses = ['running', 'blocked'];
const workStatuses = [...activeStatuses, 'done', 'stopped', 'handed_off', 'failed'];
const gateStatuses = ['open', 'approved', 'rejected', 'expired', 'superseded'];
const effectStatuses = ['pending', 'committed', 'unknown', 'failed', 'reconciled'];

function readLedger(stateDir, since = '', workId = null) {
  requireThat(isAbsolute(stateDir), '--state-dir must be an absolute path');
  const db = new DatabaseSync(join(stateDir, 'events.sqlite3'), { readOnly: true });
  try {
    db.exec('BEGIN');
    const all = (sql, ...args) => db.prepare(sql).all(...args);
    return {
      works: all(`SELECT work_id, repo, channel_id, status, herdr_address, worktree_path, objective, summary, error_reason,
        created_at, updated_at, finished_at FROM works WHERE updated_at >= ? AND (? IS NULL OR work_id = ?)
        ORDER BY updated_at DESC, work_id`, since, workId, workId),
      gates: all(`SELECT g.gate_id, g.work_id, g.channel_id, w.channel_id AS work_channel_id, g.message_id, g.kind,
        g.title, g.payload_hash, g.status, g.created_at, g.decided_at, g.expires_at
        FROM gates g JOIN works w ON w.work_id = g.work_id
        WHERE coalesce(g.decided_at, g.created_at) >= ? AND (? IS NULL OR g.work_id = ?)
        ORDER BY g.created_at DESC, g.gate_id`, since, workId, workId),
      effects: all(`SELECT effect_id, work_id, kind, status, payload_hash, approval_ref, created_at, updated_at
        FROM effects WHERE updated_at >= ? AND (? IS NULL OR work_id = ?) ORDER BY updated_at DESC, effect_id`, since, workId, workId),
      frictions: all(`SELECT friction_id, kind, work_id, repo, summary, created_at FROM frictions
        WHERE created_at >= ? AND (? IS NULL OR work_id = ?) ORDER BY created_at DESC, friction_id`, since, workId, workId),
      // A delivery cursor does not attest that a delivery was sent to a worker.
      deliveries: all(`SELECT consumer_id, delivery_id, source, event_type, repo, cursor_value, received_at
        FROM event_cursors WHERE received_at >= ? ORDER BY received_at DESC, consumer_id, delivery_id`, since),
    };
  } finally { db.close(); }
}

async function readProbe(baseUrl, fetcher, path) {
  const snapshot = await responseJson(await consoleClient(baseUrl, fetcher)(path), path);
  requireThat(isValidHealthSnapshot(snapshot), `invalid ${path} snapshot`);
  return { ...fields(snapshot, ['ok', 'ready', 'pid', 'startedAt', 'worksCount', 'gatesCount', 'frictionsCount', 'runtimeVersion']),
    release: fields(snapshot.release, ['mode', 'releaseId', 'sha', 'shortSha', 'builtAt', 'sourceRef', 'lockfileSha256']) };
}

function auditWork(work, inventory) {
  const { worktree_path, ...record } = work;
  const terminals = inventory === 'unknown' ? [] : inventory.terminals;
  const bound = terminals.find(terminal => work.herdr_address === terminal.address);
  let herdr = 'unknown';
  if (inventory !== 'unknown' && inventory.complete) {
    if (!bound) herdr = work.herdr_address ? 'absent' : 'unbound';
    else if (bound.name !== herdrTerminalName(work.work_id) || bound.cwd !== worktree_path) herdr = 'ownership_mismatch';
    else herdr = bound.state;
  }
  return { ...record, herdr };
}

export async function audit({ baseUrl, stateDir = defaultStateDir, fetcher = fetch, exec = command } = {}) {
  const [snapshot, inventory] = await Promise.all([readProbe(baseUrl, fetcher, '/api/status'),
    listLocalHerdrInventory(args => checked(exec, 'hc', args, { timeout: 10_000 }, 'Herdr inventory unavailable')).catch(() => 'unknown')]);
  const ledger = readLedger(stateDir);
  const now = new Date().toISOString();
  return redact({ snapshot, hcAvailable: inventory !== 'unknown', hcComplete: inventory !== 'unknown' && inventory.complete,
    works: ledger.works.filter(work => activeStatuses.includes(work.status)).map(work => auditWork(work, inventory)),
    gates: ledger.gates.filter(gate => gate.status === 'open' && (gate.expires_at === null || gate.expires_at > now)),
    effects: ledger.effects.filter(effect => effect.status === 'unknown'), frictions: ledger.frictions.slice(0, 100),
    deliveries: ledger.deliveries.slice(0, 20) });
}

function checkedSince(since) {
  if (since === undefined) return '';
  const time = Date.parse(since);
  requireThat(/^\d{4}-\d{2}-\d{2}T/.test(since) && Number.isFinite(time), '--since must be an ISO timestamp');
  return new Date(time).toISOString();
}

export async function observe({ since, baseUrl, stateDir = defaultStateDir, fetcher = fetch, expectWork, expectStatus,
  expectGate, expectEffect, expectDelivery, expectMinWorks, expectNoRunnerCrash = false, strict = false } = {}) {
  const from = checkedSince(since);
  requireThat(expectStatus === undefined || expectWork && workStatuses.includes(expectStatus), '--expect-status requires --expect-work and a valid work status');
  requireThat(expectGate === undefined || expectWork && gateStatuses.includes(expectGate), '--expect-gate requires --expect-work and a valid gate status');
  requireThat(expectEffect === undefined || expectWork && effectStatuses.includes(expectEffect), '--expect-effect requires --expect-work and a valid effect status');
  requireThat(expectMinWorks === undefined || /^\d+$/.test(String(expectMinWorks)) && Number.isSafeInteger(Number(expectMinWorks)),
    '--expect-min-works must be a non-negative integer');
  const snapshot = await readProbe(baseUrl, fetcher, healthPath);
  const { works: records, ...ledger } = readLedger(stateDir, from, expectWork ?? null);
  const works = records.map(({ worktree_path, ...work }) => work);
  const failures = [];
  const check = (condition, name) => { if (!condition) failures.push(name); };
  if (expectWork) check(works.some(work => work.work_id === expectWork), 'work');
  if (expectStatus) check(works.some(work => work.status === expectStatus), 'work_status');
  if (expectGate) check(ledger.gates.some(gate => gate.status === expectGate), 'gate_status');
  if (expectEffect) check(ledger.effects.some(effect => effect.status === expectEffect), 'effect_status');
  if (expectDelivery) check(ledger.deliveries.some(delivery => delivery.delivery_id === expectDelivery), 'delivery');
  if (expectMinWorks !== undefined) check(works.length >= Number(expectMinWorks), 'work_count');
  if (strict || expectNoRunnerCrash) check(!ledger.frictions.some(item => item.kind === 'herdr_dead'), 'runner_crash');
  if (strict) {
    check(snapshot.ok && snapshot.ready, 'health');
    check(ledger.gates.every(gate => gate.channel_id === gate.work_channel_id), 'gate_channel');
  }
  return redact({ since: from || null, snapshot, works, ...ledger, reconciliation: { passed: failures.length === 0, failures } });
}

function evidenceMarkdown(title, result) {
  const json = JSON.stringify(redact(result), null, 2);
  return `## ${title}\n\n${json.split('\n').map(line => `    ${line}`).join('\n')}`;
}

export const auditMarkdown = result => evidenceMarkdown('Control plane audit', result);
export const observeMarkdown = result => evidenceMarkdown('Control plane observation', result);

export async function cleanup({ apply = false, target = 'origin/main', repoRoot, exec = command, removalScript = safeRemove } = {}) {
  requireThat(target === 'origin/main' || target === 'main', 'cleanup target must be origin/main or main');
  const targetRef = target === 'origin/main' ? 'refs/remotes/origin/main' : 'refs/heads/main';
  const cleanupRemote = '__e2e_verify_cleanup_target__';
  const root = apply ? await primaryCheckout(exec, repoRoot) : repoRoot ?? checkout;
  const git = gitAt(exec, root);
  const gitOptions = { cwd: root };
  await git(['rev-parse', '--verify', targetRef], `could not resolve ${target}`);
  if (apply) {
    const repo = await repoHealth(exec, root);
    requireThat(repo.branch === 'main' && repo.clean, 'cleanup requires a clean primary main checkout');
  }
  const temporaryBranch = branch => /^(?:feat|fix)\//.test(branch);
  const readTrees = async () => worktrees(await git(['worktree', 'list', '--porcelain', '-z'], 'could not list worktrees'));
  const readTip = async ref => {
    const { code, stdout } = await exec('git', ['rev-parse', '--verify', '--quiet', ref], gitOptions);
    if (code === 1) return null;
    const tip = stdout.trim();
    requireThat(code === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tip), 'could not resolve cleanup branch tip');
    return tip;
  };
  const mergedIntoTarget = async tip => {
    const { code } = await exec('git', ['--no-optional-locks', '--no-replace-objects', 'merge-base', '--is-ancestor', tip, targetRef], gitOptions);
    requireThat(code === 0 || code === 1, 'could not prove cleanup ancestry');
    return code === 0;
  };
  const upstreamConfig = async branch => {
    const { code, stdout } = await exec('git', ['config', '--get-all', '--', `branch.${branch}.merge`], gitOptions);
    if (code !== 0 && code !== 1) return null;
    const [firstMerge] = code === 0 ? stdout.split(/\r?\n/).filter(Boolean) : [];
    const mergeRef = firstMerge ?? 'refs/heads/main';
    if (!mergeRef.startsWith('refs/')) return null;
    // Git uses the first merge entry. Map it directly to the selected target without using origin's fetch rules.
    const config = ['-c', `remote.${cleanupRemote}.fetch=+${mergeRef}:${targetRef}`,
      '-c', `branch.${branch}.remote=${cleanupRemote}`];
    if (!firstMerge) config.push('-c', `branch.${branch}.merge=${mergeRef}`);
    return config;
  };
  const upstreamMatchesTarget = async (branch, config) => {
    config ??= await upstreamConfig(branch);
    if (!config) return false;
    const upstream = await exec('git', [...config, 'rev-parse', '--symbolic-full-name', `${branch}@{upstream}`], gitOptions);
    return upstream.code === 0 && upstream.stdout.trim() === targetRef;
  };
  const deleteMergedBranch = async branch => {
    const config = await upstreamConfig(branch);
    if (!config || !await upstreamMatchesTarget(branch, config)) return false;
    return (await exec('git', [...config, 'branch', '-d', '--', branch], gitOptions)).code === 0;
  };
  const unsupportedBranchName = 'branch name contains an equals sign';
  const conflictingUpstream = 'existing branch or fetch configuration conflicts with cleanup target';
  const trees = await readTrees();
  const worktreeResults = [];
  for (const tree of trees.slice(1)) {
    if (!temporaryBranch(tree.branch)) continue;
    const branch = tree.branch;
    if (branch.includes('=')) { worktreeResults.push({ branch, status: 'blocked', reason: unsupportedBranchName }); continue; }
    const ref = `refs/heads/${branch}`;
    const tip = await readTip(ref);
    if (tip !== tree.head) { worktreeResults.push({ branch, status: 'blocked', reason: 'worktree branch tip changed' }); continue; }
    if (!await mergedIntoTarget(tip)) { worktreeResults.push({ branch, status: 'unmerged' }); continue; }
    if (tree.unavailable) { worktreeResults.push({ branch, status: 'blocked', reason: 'locked or prunable' }); continue; }
    const inventory = await git(['-C', tree.path, 'status', '--porcelain', '-z', '--ignored', '--untracked-files=all',
      '--ignore-submodules=none', '--no-renames'], 'could not inventory worktree');
    const blockedEntries = inventory.split('\0').filter(entry => entry && !/^(?:!!|\?\?) node_modules\//.test(entry)).length;
    if (blockedEntries) { worktreeResults.push({ branch, status: 'blocked', reason: 'files outside node_modules or tracked changes', blockedEntries }); continue; }
    if (!await upstreamMatchesTarget(branch)) {
      worktreeResults.push({ branch, status: 'blocked', reason: conflictingUpstream });
      continue;
    }
    const result = await exec(removalScript, [apply ? '--apply' : '--check', branch, '--target', targetRef], gitOptions);
    if (result.code === 0) { worktreeResults.push({ branch, status: apply ? 'removed' : 'ready' }); continue; }
    if (!apply) { worktreeResults.push({ branch, status: 'blocked', reason: 'safe removal rejected worktree' }); continue; }

    const remainingTrees = await readTrees();
    const worktreeRemoved = !remainingTrees.some(entry => entry.path === tree.path) &&
      await lstat(tree.path).then(() => false, error => error.code === 'ENOENT');
    const remainingTip = await readTip(ref);
    let reason = 'safe removal rejected worktree';
    if (worktreeRemoved && remainingTip) {
      if (remainingTrees.some(entry => entry.branch === branch)) reason = 'branch is checked out in another worktree';
      else if (remainingTip !== tip) reason = 'branch tip changed after worktree removal';
      else if (await deleteMergedBranch(branch)) { worktreeResults.push({ branch, status: 'removed' }); continue; }
      else reason = 'git refused branch deletion after worktree removal';
    }
    worktreeResults.push({ branch, status: 'blocked', worktreeRemoved, branchRemaining: Boolean(await readTip(ref)), reason });
  }
  // Branch-only cleanup must not retry a failed worktree operation.
  const attached = new Set([...(apply ? await readTrees() : []), ...trees].map(tree => tree.branch));
  const branches = (await git(['for-each-ref', '--format=%(refname)', 'refs/heads'], 'could not list local branches')).trim().split('\n').filter(Boolean);
  const branchResults = [];
  for (const ref of branches) {
    const branch = ref.slice('refs/heads/'.length);
    if (!temporaryBranch(branch) || attached.has(branch)) continue;
    if (branch.includes('=')) { branchResults.push({ branch, status: 'blocked', reason: unsupportedBranchName }); continue; }
    const tip = await readTip(ref);
    if (!tip || !await mergedIntoTarget(tip)) continue;
    if (!await upstreamMatchesTarget(branch)) { branchResults.push({ branch, status: 'blocked', reason: conflictingUpstream }); continue; }
    if (!apply) { branchResults.push({ branch, status: 'ready' }); continue; }
    if ((await readTrees()).some(entry => entry.branch === branch)) {
      branchResults.push({ branch, status: 'blocked', reason: 'branch became attached to a worktree' });
      continue;
    }
    const removed = await deleteMergedBranch(branch);
    branchResults.push(removed ? { branch, status: 'removed' } :
      { branch, status: 'blocked', reason: 'git refused branch deletion against the verified target' });
  }
  return { applied: apply, target: targetRef, worktrees: worktreeResults, branches: branchResults };
}

const commands = { preflight, isolated, 'live-review': liveReview, 'live-consult': liveConsult,
  'live-exec': liveExec, 'live-issue-create': liveIssueCreate, health, audit, rollout, observe, cleanup };
const targetFlags = { 'target-repo': 'value', 'target-ref': 'value' };
const liveFlags = { workflow: 'value', timeout: 'value', model: 'value', ...targetFlags };
const healthFlags = { 'base-url': 'value', label: 'value', 'repo-root': 'value', 'deploy-root': 'value', 'stdout-log': 'value', 'stderr-log': 'value' };
const flags = {
  preflight: { workflow: 'value', offline: true, ...targetFlags }, isolated: { workflow: 'value', 'repo-root': 'value', model: 'value', timeout: 'value' },
  'live-review': liveFlags, 'live-consult': liveFlags, 'live-exec': liveFlags, 'live-issue-create': liveFlags,
  health: healthFlags, audit: { 'base-url': 'value', 'state-dir': 'value' }, rollout: { ...healthFlags, apply: true, rollback: true, 'allow-stopped': true, sha: 'value', 'expected-sha': 'value', 'verify-typecheck': true, release: 'value', retain: 'value' },
  observe: { since: 'value', 'base-url': 'value', 'state-dir': 'value', 'expect-work': 'value', 'expect-status': 'value',
    'expect-min-works': 'value', 'expect-gate': 'value', 'expect-effect': 'value', 'expect-delivery': 'value',
    'expect-no-runner-crash': true, strict: true },
  cleanup: { apply: true, check: true, target: 'value', 'repo-root': 'value' },
};

export async function main(argv = process.argv.slice(2), dependencies = {}) {
  const [name, ...args] = argv;
  try {
    requireThat(Object.hasOwn(commands, name), `usage: e2e-verify.mjs <${Object.keys(commands).join('|')}> [options]`);
    const opts = {};
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      const key = flag.slice(2);
      const option = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      requireThat(flag.startsWith('--') && (key === 'markdown' || Object.hasOwn(flags[name], key)) &&
        !Object.hasOwn(opts, option), 'unknown or duplicate option');
      if (key === 'markdown' || flags[name][key] === true) opts[option] = true;
      else {
        const value = args[++i];
        requireThat(value && !value.startsWith('--'), `missing value for --${key}`);
        opts[option] = value;
      }
    }
    requireThat(!(opts.apply && opts.check), '--apply and --check are mutually exclusive');
    const result = await commands[name]({ ...dependencies, ...opts });
    const failed = name === 'health' && !result.healthy || name === 'cleanup' && opts.apply &&
      [...result.worktrees, ...result.branches].some(item => item.status === 'blocked') ||
      name === 'observe' && result.reconciliation?.passed === false;
    const json = JSON.stringify(redact({ ok: !failed, command: name, ...result }), null, 2);
    const output = !opts.markdown ? json : name === 'observe' ? observeMarkdown(result) : name === 'audit' ? auditMarkdown(result) :
      `## E2E ${name}\n\n${json.split('\n').map(line => `    ${line}`).join('\n')}`;
    return { output, code: failed ? 1 : 0 };
  } catch (error) {
    // Preflight reports configuration and Git inspection failures verbatim; they carry no credentials or transcripts.
    const message = error instanceof VerificationError || name === 'preflight' && error instanceof Error && !('retainedSandbox' in error) ? error.message :
      error.name === 'TimeoutError' ? 'local verification timed out' : 'verification failed';
    const report = redact({ ok: false, error: message, diagnostic: error instanceof VerificationError ? error.diagnostic : undefined });
    return { output: JSON.stringify(report, null, 2), code: 1 };
  }
}

if (import.meta.main) {
  const { output, code } = await main();
  process.stdout.write(`${output}\n`);
  process.exitCode = code;
}
