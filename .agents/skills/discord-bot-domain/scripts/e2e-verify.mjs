#!/usr/bin/env node
import { listLocalHerdrInventory } from "../../../../herdr_inventory.ts";
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { constants, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { defaultDeployRoot, parseReleaseMetadata, readRuntimeRelease, releaseIdPattern, sourceRefPattern } from '../../../../runtime_release.ts';
import { canonicalDeploymentPath, deploymentPathsOverlap } from '../../../../deployment_paths.ts';
import { redactLocalPaths } from '../../../../path_redaction.ts';
import { acquirePidLock } from '../../../../pid_lock.ts';
import { isValidHealthSnapshot } from '../../../../health_contract.ts';

export { defaultDeployRoot };

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const safeRemove = join(homedir(), '.pi/agent/skills/worktrunk-isolation/scripts/wt-safe-remove.sh');
const execute = promisify(execFile);
const shaPattern = /^[0-9a-f]{40}$/;
const healthPath = '/health';
const snapshotPath = '/v1/view/snapshot';
export const defaultRetain = 5;
const defaultStdoutLog = join(homedir(), '.config/discord-bot/logs/stdout.log');
const defaultStderrLog = join(homedir(), '.config/discord-bot/logs/stderr.log');
const logLimit = 256 * 1024;
const issueUrlPattern = /https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+\/issues\/[1-9]\d*(?![\w/%-])/gi;
const discordUrlPattern = /^https:\/\/discord\.com\/channels\/(?:\d+|@me)\/(\d+)\/\d+$/;
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const list = value => Array.isArray(value) ? value : [];
const scalar = value => ['string', 'number', 'boolean'].includes(typeof value) ? value : null;
const fields = (value, names) => Object.fromEntries(names.map(name => [name, scalar(value?.[name])]));

export class VerificationError extends Error {}
function requireThat(condition, message) {
  if (!condition) throw new VerificationError(message);
}

const credentialPatterns = [
  /\b(?:bearer|basic)[ \t]+[a-z0-9._~+\/=-]+|\bbot[ \t]+[a-z0-9._~+\/=-]{15,}/gi,
  /\b(?:gh[pousr]_|github_pat_|xox[a-z0-9]*-|AIza|sk-(?:proj-|live-|test-)?|AKIA|ASIA)[a-z0-9_-]+/gi,
  /\b(?:mfa\.[\w-]{20,}|[\w-]{23,28}\.[\w-]{6,8}\.[\w-]{20,})\b/g,
  /\b(?:password|passwd|api[-_ ]?key|(?:access|refresh|discord|bot)[-_ ]?token|secret|token)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;<>]+)/gi,
  /\bhttps?:\/\/[^\s/<>]+:[^\s/<>]+@/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

const sensitiveHeader = /\b(?:(?:set-)?cookie|authorization)\s*["'`\\]*\s*[:=]/i;

function redactText(value) {
  value = value.split(/\r?\n/).map(line => sensitiveHeader.test(line) ? '[REDACTED]' : line).join('\n');
  for (const pattern of credentialPatterns) value = value.replace(pattern, '[REDACTED]');
  return redactLocalPaths(value);
}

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

function numericCounts(value) {
  return Object.fromEntries(Object.entries(object(value)).filter(([, count]) => Number.isSafeInteger(count) && count >= 0));
}

function slotsSummary(value) {
  const { used, limit, consultUsed, consultLimit, stalledCount: reported, holders: records } = object(value);
  if (![used, limit].every(n => Number.isSafeInteger(n) && n >= 0)) return { slots: null, slotWarnings: [] };
  const holders = list(records).map(row => fields(row, [
    'transactionId', 'ref', 'objectKind', 'status', 'phase', 'terminal', 'hcState', 'hcStatus', 'stalledSince', 'stallReason', 'leaseUntil',
  ]));
  const stalled = holders.filter(holder => holder.stalledSince != null);
  const stalledCount = Math.max(Number.isSafeInteger(reported) ? reported : 0, stalled.length);
  const saturated = limit > 0 && used >= limit;
  const allSlotsStalled = saturated && stalledCount >= limit;
  const slotWarnings = stalled.map(holder => ({ type: 'stalledSlotHolder', transactionId: holder.transactionId,
    note: holder.stallReason ?? 'Execution slot holder is stalled.' }));
  if (stalledCount > stalled.length) slotWarnings.push({ type: 'stalledSlots', note: `${stalledCount} execution slot holders are stalled.` });
  if (saturated) slotWarnings.push({ type: allSlotsStalled ? 'allSlotsStalled' : 'slotsSaturated',
    note: allSlotsStalled ? 'Execution slots are saturated by stalled holders.' : 'All execution slots are in use.' });
  return { slots: { used, limit, consultUsed: scalar(consultUsed), consultLimit: scalar(consultLimit), stalledCount, allSlotsStalled, holders }, slotWarnings };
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
function issueUrls(value) {
  if (typeof value === 'string') return redact(value).match(issueUrlPattern) ?? [];
  if (Array.isArray(value)) return value.flatMap(issueUrls);
  if (value && typeof value === 'object') return Object.values(value).flatMap(issueUrls);
  return [];
}

function issueCreateBinding(reply) {
  return { ...fields(reply?.issueCreate, ['draftHash', 'targetRepository']), version: scalar(reply?.issueCreate?.version ?? reply?.version) };
}

function approvalEvidence(item) {
  const content = object(item.content);
  const reply = object(content.receipt);
  return { ...fields(content, ['approvalId', 'scope', 'status', 'generation', 'version', 'requestedAt', 'consumedAt', 'invalidated']),
    receipt: typeof content.receipt === 'object' && content.receipt ?
      { ...fields(reply, ['id', 'status', 'decision', 'choice', 'version', 'channel', 'actor', 'actorId']), ...issueCreateBinding(reply) } :
      typeof content.receipt === 'string' && /^(?:approved|rejected|pending|invalidated)$/.test(content.receipt) ? content.receipt : null };
}

function auditEvidence(item) {
  const content = object(item.content);
  const reply = object(content.reply);
  return { ...fields(content, ['approvalId', 'outcome', 'createdAt']),
    reply: { ...fields(reply, ['decision', 'choice', 'source', 'channel', 'actor', 'actorId']), ...issueCreateBinding(reply) } };
}

async function transactionEvidence(get, ref) {
  requireThat(typeof ref === 'string' && ref && ref !== '.' && ref !== '..', 'snapshot transaction has no valid view ref');
  const path = `/v1/view/transactions/${encodeURIComponent(ref)}/evidence`;
  const first = await get(path);
  if (first.status === 404) {
    await first.body?.cancel();
    return { evidenceEndpointStatus: 'unavailable_pre_rollout', items: [] };
  }
  const evidence = await responseJson(first, 'transaction evidence');
  requireThat(Array.isArray(evidence.items) && evidence.latestWorkerSummary === null, 'unexpected transaction evidence shape');
  const items = [...evidence.items];
  const cursors = new Set();
  let cursor = evidence.nextCursor;
  while (cursor) {
    requireThat(typeof cursor === 'string' && !cursors.has(cursor) && cursors.size < 200, 'invalid or excessive transaction evidence pagination');
    cursors.add(cursor);
    const page = await responseJson(await get(`${path}?cursor=${encodeURIComponent(cursor)}`), 'transaction evidence');
    requireThat(Array.isArray(page.items) && page.latestWorkerSummary === null, 'unexpected transaction evidence shape');
    items.push(...page.items);
    cursor = page.nextCursor;
  }
  return { ...evidence, items, evidenceEndpointStatus: 'available' };
}

function exactIssueUrl(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return issueUrls(text)[0] === text ? text : null;
}

function confirmedCompletionUrl(receipt) {
  const explicit = exactIssueUrl(receipt.createdIssueUrl ?? receipt.issueUrl);
  if (explicit) return explicit;
  const summary = typeof receipt.summary === 'string' ? redact(receipt.summary) : '';
  return exactIssueUrl(summary.match(
    /(?:^|\n)\s*(?:created\s+(?:the\s+)?(?:github\s+)?issue(?:\s+#\d+)?|(?:github\s+)?issue(?:\s+#\d+)?\s+(?:was\s+)?created|已创建\s*(?:GitHub\s*)?(?:Issue|工单))\s*[:：]?\s*<?(https:\/\/github\.com\/[^\s<>]+)>?(?:\s|$)/i)?.[1]?.replace(/[.,;]+$/, ''));
}

function summarizeIssues(items, action, links, summary) {
  const created = new Set();
  const mentioned = new Set(issueUrls([links.githubUrl, summary]));
  for (const item of items) {
    if (item.kind !== 'effect' && item.kind !== 'callback') continue;
    const { kind, key, receipt, target } = object(item.content);
    for (const url of issueUrls([receipt, target])) mentioned.add(url);
    const work = item.kind === 'effect' && kind === 'work' && typeof key === 'string' && /:issue-create$/i.test(key);
    const completed = item.kind === 'callback' && action === 'ISSUE_CREATE' && receipt?.status === 'completed';
    const url = work ? exactIssueUrl(receipt) : completed ? confirmedCompletionUrl(receipt) : null;
    if (url) created.add(url);
  }
  return { createdIssueUrls: [...created], mentionedIssueUrls: [...mentioned].filter(url => !created.has(url)) };
}

function summarizeRequest(row, detail) {
  const tx = { ...row, ...object(detail.transaction) };
  const envelope = object(tx.envelope ?? detail.envelope);
  const links = object(detail.links);
  const sourceMessageUrl = discordUrl(envelope.object?.sourceMessageUrl ?? tx.sourceMessageUrl ?? detail.sourceMessageUrl);
  const latestDiscordUrl = discordUrl(detail.latestDiscordUrl ?? detail.agentStatus?.latestDiscordUrl ?? tx.latestDiscordUrl ?? links.discordUrl);
  // A missing projection means the console served no crash evidence; it must not look like "no crashes".
  const runnerExits = Array.isArray(detail.runnerExits)
    ? detail.runnerExits.map(exit => fields(exit, ['exitCode', 'generation', 'version', 'consecutiveCrashes', 'recordedAt'])) : null;
  const runnerAbnormalExitCount = Number.isSafeInteger(detail.runnerAbnormalExitCount) ? detail.runnerAbnormalExitCount : null;
  const presentationReceiptCount = Number.isSafeInteger(detail.presentationReceiptCount) ? detail.presentationReceiptCount : null;
  const latestPresentationStatus = ['completed', 'pending'].includes(detail.latestPresentationStatus) ? detail.latestPresentationStatus : null;
  const sourceChannelId = channel(sourceMessageUrl);
  const latestChannelId = channel(latestDiscordUrl);
  const channelDrift = Boolean(sourceChannelId && latestChannelId && sourceChannelId !== latestChannelId);
  const historicalDriftedChannels = sourceChannelId ? [...new Set(list(detail.sentMessages)
    .map(sent => discordUrl(sent.discordUrl ?? sent.url)).filter(url => url !== latestDiscordUrl)
    .map(channel).filter(id => id && id !== sourceChannelId))] : [];
  const approvals = list(detail.items).filter(item => item.kind === 'approval').map(approvalEvidence);
  return { ...fields(tx, ['transactionId', 'shortId', 'repository', 'status', 'phase', 'version', 'updatedAt', 'summary']),
    action: scalar(envelope.action), protocolRevision: scalar(envelope.object?.protocolRevision),
    approvalCount: Number.isSafeInteger(row.approvalCount) ? row.approvalCount : approvals.length, approvals,
    approvalAudits: list(detail.items).filter(item => item.kind === 'approvalAudit').map(auditEvidence),
    ...summarizeIssues(list(detail.items), envelope.action, links, tx.summary), sourceMessageUrl, latestDiscordUrl,
    presentationReceiptCount, latestPresentationStatus, runnerExits, runnerAbnormalExitCount,
    evidenceEndpointStatus: detail.evidenceEndpointStatus, channelDrift, sourceChannelId, latestChannelId,
    driftedChannels: channelDrift ? [latestChannelId] : [], historicalDriftedChannels };
}

// Approval receipts record the business decision; approval audits only record whether a reply was accepted.
const decisionTokens = {
  approved: ['approved', 'approve', 'accepted', 'accept', 'allowed', 'allow'],
  rejected: ['rejected', 'reject', 'denied', 'deny'],
};
const strictWarningTypes = ['unavailable_pre_rollout', 'stalledSlotHolder', 'stalledSlots', 'slotsSaturated', 'allSlotsStalled'];

function canonicalDecision(value) {
  const token = String(value).trim().toLowerCase();
  for (const [decision, aliases] of Object.entries(decisionTokens)) if (aliases.includes(token)) return decision;
  return token;
}

function normalizedList(value, flag) {
  if (value === undefined || value === null) return [];
  const values = Array.isArray(value) ? value : [value];
  const tokens = values.flatMap(entry => String(entry).split(',')).map(entry => entry.trim());
  requireThat(tokens.length > 0 && tokens.every(Boolean), `${flag} requires a non-empty value`);
  return tokens;
}

function decisionStates(record) {
  const decision = typeof record.decision === 'string' && record.decision ? canonicalDecision(record.decision) : null;
  const choice = typeof record.choice === 'string' && record.choice ? canonicalDecision(record.choice) : null;
  // A multiple-choice reply records the decision "choice" plus the selected choice ID; both are valid outcomes.
  if (decision) return decision === 'choice' && choice ? [decision, choice] : [decision];
  return choice ? [choice] : [];
}

function approvalMatches(tx, { scope, outcome }) {
  const approvals = tx.approvals.filter(approval => approval.scope === scope);
  if (!outcome) return approvals.length > 0;
  const expected = canonicalDecision(outcome);
  // The audit disposition (accepted/denied) never substitutes for the recorded business decision.
  const auditStates = tx.approvalAudits.reduce((states, audit) => {
    const recorded = decisionStates(object(audit.reply));
    if (recorded.length) {
      const key = String(audit.approvalId ?? '');
      states.set(key, [...(states.get(key) ?? []), ...recorded]);
    }
    return states;
  }, new Map());
  return approvals.some(approval => approvalStates(approval, auditStates).includes(expected));
}

function approvalStates(approval, auditStates) {
  if (approval.invalidated) return ['invalidated'];
  const receipt = approval.receipt;
  if (typeof receipt === 'string') return [canonicalDecision(receipt)];
  const recorded = decisionStates(object(receipt));
  if (recorded.length) return recorded;
  const audited = auditStates.get(String(approval.approvalId ?? ''));
  if (audited?.length) return audited;
  return receipt == null && !approval.invalidated && approval.consumedAt == null ? ['pending'] : [];
}

function reconcileObserved(observation, expectations) {
  const { actions = [], minTx, sourceMessage, approvals = [], createdIssue = false, presentation = false,
    noDrift = false, noRunnerCrash = false, strict = false } = expectations;
  const requests = observation.discordRequests;
  // A supplied source binds every transaction-level expectation to that source's chain.
  const scoped = sourceMessage === undefined ? requests : requests.filter(tx => tx.sourceMessageUrl === sourceMessage);
  const scopedIds = new Set(scoped.map(tx => tx.transactionId).filter(id => typeof id === 'string'));
  const failures = [];
  let checked = 0;
  const expect = (condition, check, note) => {
    checked++;
    if (!condition) failures.push({ check, note });
  };
  const label = tx => String(tx.shortId ?? tx.transactionId ?? 'unknown');
  for (const action of actions) {
    expect(scoped.some(tx => String(tx.action ?? '').toUpperCase() === action), 'expectAction',
      `no matched transaction ran ${action} in the window.`);
  }
  if (minTx !== undefined) {
    expect(scoped.length >= minTx, 'expectMinTx', sourceMessage === undefined ?
      `matched ${scoped.length} transaction(s) but expected at least ${minTx}.` :
      `matched ${scoped.length} transaction(s) for the expected source message but expected at least ${minTx}.`);
  }
  if (sourceMessage !== undefined) {
    expect(scoped.length > 0, 'expectSourceMessage', 'no matched transaction used the expected source message.');
  }
  for (const approval of approvals) {
    expect(scoped.some(tx => approvalMatches(tx, approval)), 'expectApproval',
      `no matched transaction recorded approval ${approval.outcome ? `${approval.scope}:${approval.outcome}` : approval.scope}.`);
  }
  if (createdIssue) {
    expect(scoped.some(tx => tx.createdIssueUrls.length > 0), 'expectCreatedIssue',
      'no matched transaction has a confirmed created Issue URL.');
  }
  if (presentation) {
    const missing = scoped.filter(tx => !tx.latestDiscordUrl && tx.latestPresentationStatus !== 'completed');
    expect(scoped.length > 0 && !missing.length, 'expectPresentation', scoped.length ?
      `no Discord presentation receipt for ${missing.map(label).join(', ')}.` : 'no matched transaction carries a Discord presentation receipt.');
  }
  if (noDrift) {
    const drifted = scoped.filter(tx => tx.channelDrift).length;
    expect(drifted === 0, 'expectNoDrift', `${drifted} matched transaction(s) posted outside their source channel.`);
  }
  if (noRunnerCrash) {
    // This gate checks recorded process exits (durable runner-crash receipts); stalled or unclosed turns
    // stay separate slot warnings and are covered by --strict. A capped display window proves absence only
    // together with the authoritative aggregate; missing evidence never passes the gate.
    const unavailable = scoped.filter(tx => tx.runnerExits === null);
    const uncounted = scoped.filter(tx => tx.runnerExits !== null && typeof tx.runnerAbnormalExitCount !== 'number');
    const abnormal = [];
    for (const tx of scoped) {
      if (tx.runnerExits === null || typeof tx.runnerAbnormalExitCount !== 'number') continue;
      const codes = tx.runnerExits.filter(exit => exit.exitCode !== 0).map(exit => `exit ${exit.exitCode ?? 'unknown'}`);
      if (codes.length || tx.runnerAbnormalExitCount > 0) {
        const total = Math.max(tx.runnerAbnormalExitCount, codes.length);
        abnormal.push(`${label(tx)} (${total} abnormal exit(s)${codes.length ? `, latest ${codes.join(', ')}` : ', beyond the latest receipts'})`);
      }
    }
    const notes = [];
    if (unavailable.length) notes.push(`crash evidence is unavailable for ${unavailable.map(label).join(', ')}`);
    if (uncounted.length) notes.push(`authoritative crash count is unavailable for ${uncounted.map(label).join(', ')}`);
    if (abnormal.length) notes.push(`abnormal runner exits were recorded for ${abnormal.join(', ')}`);
    expect(!notes.length, 'expectNoRunnerCrash', `${notes.join('; ')}.`);
  }
  if (strict) {
    // Source scoping only narrows warnings when the caller names a source chain.
    const inScope = sourceMessage === undefined ? () => true
      : warning => warning.transactionId == null || scopedIds.has(warning.transactionId);
    const flagged = strictWarningTypes.filter(type => observation.warnings.some(warning => warning.type === type && inScope(warning)));
    expect(!flagged.length, 'strict', `strict mode rejected ${flagged.join(', ')} warnings.`);
  }
  return { checked, passed: !failures.length, failures };
}

export async function observe({ since, baseUrl, fetcher = fetch, expectAction, expectMinTx, expectSourceMessage, expectApproval,
  expectCreatedIssue = false, expectPresentation = false, expectNoDrift = false, expectNoRunnerCrash = false, strict = false } = {}) {
  const timestamp = since === undefined ? -Infinity : Date.parse(since);
  requireThat(since === undefined || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(since) &&
    Number.isFinite(timestamp), 'since must be an ISO timestamp with timezone');
  const actions = normalizedList(expectAction, '--expect-action').map(action => action.toUpperCase());
  requireThat(actions.every(action => /^[A-Z][A-Z0-9_]*$/.test(action)), 'expected actions must be protocol action names');
  requireThat(expectMinTx === undefined || /^\d+$/.test(String(expectMinTx)) && Number.isSafeInteger(Number(expectMinTx)),
    'expected transaction count must be a non-negative integer');
  requireThat(expectSourceMessage === undefined || discordUrl(expectSourceMessage) !== null,
    'expected source message must be a Discord message URL');
  const approvals = normalizedList(expectApproval, '--expect-approval').map(spec => {
    const separator = spec.indexOf(':');
    const scope = separator < 0 ? spec : spec.slice(0, separator);
    const outcome = separator < 0 ? undefined : spec.slice(separator + 1).toLowerCase();
    requireThat(/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(scope) && (outcome === undefined || /^[a-z][a-z_-]*$/.test(outcome)),
      'expected approval must be SCOPE or SCOPE:OUTCOME');
    return { scope, outcome };
  });
  requireThat([expectCreatedIssue, expectPresentation, expectNoDrift, expectNoRunnerCrash, strict]
    .every(value => typeof value === 'boolean'), 'observe expectation flags must be booleans');
  if (strict) {
    expectNoDrift = true;
    expectNoRunnerCrash = true;
  }
  const get = consoleClient(baseUrl, fetcher);
  const snapshot = await responseJson(await get(snapshotPath), 'snapshot');
  requireThat(Array.isArray(snapshot.transactions), 'unexpected snapshot shape');
  const after = value => since === undefined || (typeof value === 'number' ? value : Date.parse(value)) >= timestamp;
  const discordRequests = [];
  const { slots, slotWarnings } = slotsSummary(snapshot.slots);
  const warnings = [...slotWarnings];
  for (const row of snapshot.transactions) {
    if (row.objectKind !== 'discord_request' || !after(row.updatedAt)) continue;
    const detail = await transactionEvidence(get, row.ref);
    const tx = summarizeRequest(row, detail);
    discordRequests.push(tx);
    if (tx.channelDrift) warnings.push({ type: 'channelDrift', transactionId: tx.transactionId,
      sourceChannelId: tx.sourceChannelId, latestChannelId: tx.latestChannelId, driftedChannels: tx.driftedChannels });
    if (tx.evidenceEndpointStatus === 'unavailable_pre_rollout') {
      warnings.push({ type: 'unavailable_pre_rollout', transactionId: tx.transactionId,
        note: 'The console did not serve the evidence endpoint. Snapshot fields are available; transaction evidence is unavailable.' });
    }
  }
  const evidenceEndpointStatus = warnings.some(warning => warning.type === 'unavailable_pre_rollout') ? 'unavailable_pre_rollout' :
    discordRequests.length ? 'available' : 'not_requested';
  const channelDriftCount = discordRequests.filter(tx => tx.channelDrift).length;
  const reconciled = reconcileObserved({ discordRequests, warnings, channelDriftCount },
    { actions, minTx: expectMinTx === undefined ? undefined : Number(expectMinTx), sourceMessage: expectSourceMessage, approvals,
      createdIssue: expectCreatedIssue, presentation: expectPresentation, noDrift: expectNoDrift, noRunnerCrash: expectNoRunnerCrash, strict });
  return redact({ since: since ?? null, discordRequests, evidenceEndpointStatus, slots, channelDriftCount, warnings,
    reconciliation: reconciled });
}

const markdownCell = value => String(value ?? '—')
  .replace(/[\r\n\u0000-\u001f]/g, ' ').replace(/[\\`*_{}\[\]<>|@]/g, '\\$&');
export function observeMarkdown(observation) {
  const { since, discordRequests, evidenceEndpointStatus, channelDriftCount, warnings, slots, reconciliation } = redact(observation);
  const sections = ['## Discord Bot onboarding evidence', '', `Since: ${markdownCell(since ?? 'current snapshot')}`,
    `Discord requests: ${discordRequests.length} · Channel drift: ${channelDriftCount}`,
    `Evidence endpoint: ${evidenceEndpointStatus}`];
  if (slots) sections.push(`Execution slots: ${slots.used}/${slots.limit} · Stalled: ${slots.stalledCount}`);
  if (reconciliation?.checked) {
    sections.push(`Reconciliation: ${reconciliation.passed ? 'passed' : 'failed'} (${reconciliation.checked} checks)`);
    if (reconciliation.failures.length) {
      sections.push('', '### Reconciliation failures', '');
      for (const failure of reconciliation.failures) sections.push(`- ${markdownCell(failure.check)} · ${markdownCell(failure.note)}`);
    }
  }
  if (warnings.length) {
    sections.push('', '### Warnings', '');
    for (const warning of warnings) {
      const id = markdownCell(warning.transactionId);
      sections.push(warning.type === 'channelDrift' ?
        `- **channelDrift** for ${id}. Source channel ${warning.sourceChannelId}, latest channel ${warning.latestChannelId ?? 'unavailable'}, drifted channels ${warning.driftedChannels.join(', ')}.` :
        `- ${markdownCell(warning.type)}${warning.transactionId == null ? '' : ` for ${id}`}. ${markdownCell(warning.note)}`);
    }
  }
  for (const tx of discordRequests) {
    sections.push('', `### ${markdownCell(tx.action ?? 'Discord request')} · ${markdownCell(tx.shortId ?? tx.transactionId)}`, '',
      `- Repository ${markdownCell(tx.repository)}. Transaction ${markdownCell(tx.transactionId)}.`,
      `- Status ${markdownCell(tx.status)} · Phase ${markdownCell(tx.phase)} · Version ${markdownCell(tx.version)}.`,
      `- Bot protocol revision ${markdownCell(tx.protocolRevision)}.`, `- Approvals ${tx.approvalCount}.`);
    for (const approval of tx.approvals) sections.push(`  - ${[approval.approvalId, approval.scope,
      approval.status ?? approval.receipt?.decision ?? approval.receipt?.choice ?? (approval.invalidated ? 'invalidated' : approval.consumedAt ? 'consumed' : approval.receipt ? 'recorded' : 'pending')].map(markdownCell).join(' · ')}`);
    for (const audit of tx.approvalAudits) sections.push(`  - Audit ${[audit.approvalId, audit.outcome, audit.createdAt].map(markdownCell).join(' · ')}`);
    if (tx.summary) sections.push(`- Summary ${markdownCell(tx.summary)}.`);
    if (tx.presentationReceiptCount != null) sections.push(`- Presentation receipts ${markdownCell(tx.presentationReceiptCount)} · latest ${markdownCell(tx.latestPresentationStatus ?? 'unavailable')}.`);
    for (const exit of list(tx.runnerExits)) sections.push(`- Runner exit ${markdownCell(exit.exitCode ?? 'unknown')} at version ${markdownCell(exit.version)} (generation ${markdownCell(exit.generation)}).`);
    if (tx.runnerAbnormalExitCount > 0) sections.push(`- Abnormal runner exits ${markdownCell(tx.runnerAbnormalExitCount)} (all recorded exits, beyond the latest receipts too).`);
    if (tx.historicalDriftedChannels.length) sections.push(`- Historical Discord channels ${tx.historicalDriftedChannels.join(', ')}.`);
    if (tx.sourceMessageUrl) sections.push(`- Source message <${tx.sourceMessageUrl}>`);
    if (tx.latestDiscordUrl) sections.push(`- Latest Discord message <${tx.latestDiscordUrl}>`);
    for (const url of tx.createdIssueUrls) sections.push(`- Created Issue <${url}>`);
    for (const url of tx.mentionedIssueUrls) sections.push(`- Mentioned Issue <${url}>`);
  }
  const draft = redactText(sections.join('\n'));
  requireThat(draft === redactText(draft), 'Markdown contains unredacted evidence');
  return draft;
}

const unfinishedStatuses = {
  waitingHuman: 'waiting-human', waitingApproval: 'waiting-approval', waitingExternal: 'waiting-external', running: 'running', queued: 'queued',
};
const auditTransactionFields = ['shortId', 'repository', 'objectKind', 'objectNumber', 'status', 'phase', 'waitingReason',
  'queuePosition', 'queueBlockReason', 'stalledSince', 'stallReason', 'terminal'];

async function herdrInventory(exec) {
  try {
    return await listLocalHerdrInventory(async args => {
      const { code, stdout } = await exec('hc', args);
      if (code !== 0) throw new Error('Herdr list failed');
      return stdout;
    });
  } catch {
    // Do not expose command failures or inventory data through errors.
    return 'unknown';
  }
}

function terminalClassification({ state, status }, activeChildrenCount, transaction, hcComplete, ambiguous) {
  if (!hcComplete || ambiguous) return 'unknown';
  if (state === 'finished') return 'reclaimable_finished';
  if (state !== 'live') return 'unknown';
  if (status === 'working' || activeChildrenCount > 0) return 'active';
  if (transaction?.status === 'running') return 'stalled_running';
  if (!transaction || String(transaction.status).startsWith('waiting-') ||
    ['completed', 'cancelled'].includes(transaction.status)) return 'reclaimable_parked';
  return 'unknown';
}

export async function audit({ baseUrl, fetcher = fetch, exec = command } = {}) {
  const get = consoleClient(baseUrl, fetcher);
  const [snapshot, inventory] = await Promise.all([
    get(snapshotPath).then(response => responseJson(response, 'snapshot')), herdrInventory(exec),
  ]);
  const hcAvailable = inventory !== 'unknown';
  const hcComplete = hcAvailable && inventory.complete;
  const terminals = hcAvailable ? inventory.terminals : [];
  requireThat(Array.isArray(snapshot.transactions), 'unexpected snapshot shape');
  const { slots, slotWarnings } = slotsSummary(snapshot.slots);
  const warnings = [...slotWarnings];
  if (!hcAvailable) warnings.push({ type: 'hcUnavailable', note: '无法读取 Herdr 终端清单。' });
  else if (!hcComplete) warnings.push({ type: 'hcIncomplete', note: 'Herdr 终端清单不完整。' });
  const holders = list(slots?.holders);
  const slotById = new Map(holders.filter(row => row.transactionId != null).map(row => [row.transactionId, row]));
  const snapshotIds = new Set(snapshot.transactions.map(row => row?.transactionId).filter(id => id != null));
  const rows = [...snapshot.transactions, ...holders.filter(row => !snapshotIds.has(row.transactionId))
    .map(row => ({ ...row, status: row.status ?? 'running' }))];
  const transactions = rows.map(row => {
    const prefix = typeof row?.transactionId === 'string' ? row.transactionId.match(/^[0-9a-f]{12}/)?.[0] : null;
    const evidence = fields(row, auditTransactionFields);
    const slotTerminal = slotById.get(row?.transactionId)?.terminal;
    evidence.terminal ??= slotTerminal ?? null;
    evidence.shortId ??= prefix ?? null;
    evidence.lastRunnerObservation = { state: row?.hcState ?? null, status: row?.hcStatus ?? null };
    return { prefix, slotTerminal, terminalName: row?.terminalName, evidence, terminals: [], conflicted: false };
  });
  const activeChildCounts = new Map();
  for (const { parent, state } of terminals) {
    if (state === 'live') activeChildCounts.set(parent, (activeChildCounts.get(parent) ?? 0) + 1);
  }
  const durableTerminals = [];
  for (const terminal of terminals) {
    const { address, name, cwd, parent, state, status } = terminal;
    const durableName = typeof name === 'string' && name.startsWith('durable-');
    const workspaceId = typeof cwd === 'string' ? cwd.match(/\/durable-([0-9a-f]{12})/)?.[1] : null;
    const nameId = durableName ? name.match(/^durable-([0-9a-f]{12})(?![0-9a-f])/)?.[1] : null;
    const prefixes = [nameId, workspaceId].filter(Boolean);
    const matches = transactions.filter(tx => tx.evidence.terminal === address || tx.slotTerminal === address ||
      (durableName && (tx.evidence.terminal === name || tx.terminalName === name)) ||
      (!parent && prefixes.some(prefix => prefix === tx.evidence.shortId || prefix === tx.prefix)));
    // A child shares its parent's workspace without binding it to a transaction.
    if (!matches.length && (parent || !durableName && !workspaceId)) continue;
    const identityConflict = matches.some(tx => {
      const transactionId = tx.prefix ?? (/^[0-9a-f]{12}$/.test(tx.evidence.shortId) ? tx.evidence.shortId : null);
      return (name != null && tx.terminalName != null && name !== tx.terminalName) ||
        (workspaceId != null && transactionId != null && workspaceId !== transactionId);
    });
    const ambiguous = identityConflict || matches.length > 1 || Boolean(nameId && workspaceId && nameId !== workspaceId);
    const match = matches.length === 1 && !ambiguous ? matches[0] : null;
    const tx = match?.evidence;
    const activeChildrenCount = activeChildCounts.get(address) ?? 0;
    if (ambiguous) {
      warnings.push({ type: 'terminalBindingConflict', note: `终端 ${address} 的事务归属存在冲突。` });
      for (const candidate of matches) candidate.conflicted = true;
    }
    match?.terminals.push(terminal);
    durableTerminals.push({ ...fields(terminal, ['address', 'name', 'state', 'status']), activeChildrenCount,
      classification: terminalClassification({ state, status }, activeChildrenCount, tx, hcComplete, ambiguous),
      shortId: tx?.shortId ?? null, transactionStatus: tx?.status ?? null });
  }
  for (const { evidence, terminals: matched, conflicted } of transactions) {
    const live = matched.filter(terminal => terminal.state === 'live');
    const bound = matched.find(terminal => terminal.address === evidence.terminal);
    const current = bound ?? (live.length === 1 ? live[0] : matched.length === 1 ? matched[0] : undefined);
    evidence.terminal ??= current?.address ?? null;
    if (!hcComplete || conflicted) evidence.currentTerminal = { state: 'unknown' };
    else if (current) evidence.currentTerminal = fields(current, ['address', 'state', 'status']);
    else evidence.currentTerminal = { state: matched.length ? 'unknown' : 'absent' };
  }
  const unfinished = transactions.map(tx => tx.evidence);
  const unfinishedTransactions = Object.fromEntries(Object.entries(unfinishedStatuses).map(([group, status]) =>
    [group, unfinished.filter(row => row.status === status)]));
  return redact({ hcAvailable, hcComplete, slots, durableTerminals, unfinishedTransactions, warnings });
}

export function auditMarkdown(result) {
  const { hcAvailable, hcComplete, slots, durableTerminals, unfinishedTransactions, warnings } = redact(result);
  const sections = ['## Durable Agent 巡检', '', `Herdr 清单${hcAvailable ? (hcComplete ? '可用' : '不完整') : '不可用'}。`];
  sections.push(slots ? `执行槽 ${slots.used}/${slots.limit} · 咨询槽 ${markdownCell(slots.consultUsed)}/${markdownCell(slots.consultLimit)} · 停滞 ${slots.stalledCount}` : '执行槽数据不可用。');
  if (warnings.length) {
    sections.push('');
    for (const { type, note } of warnings) sections.push(`- ${markdownCell(type)} · ${markdownCell(note)}`);
  }
  const row = values => `| ${values.map(markdownCell).join(' | ')} |`;
  sections.push('', '### Herdr 终端', '');
  if (!hcAvailable) sections.push('终端分类待核实。');
  else if (!durableTerminals.length) sections.push('当前清单无 Durable Agent 终端。');
  else {
    sections.push('| 地址 | 名称 | 进程状态 | 回合状态 | 活跃子终端 | 分类 | 事务 | 账本状态 |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const t of durableTerminals) sections.push(row([t.address, t.name, t.state, t.status, t.activeChildrenCount, t.classification, t.shortId, t.transactionStatus]));
  }
  sections.push('', '### 未完事务');
  for (const [group, status] of Object.entries(unfinishedStatuses)) {
    const transactions = unfinishedTransactions[group];
    sections.push('', `#### ${status} (${transactions.length})`);
    if (!transactions.length) continue;
    sections.push('', '| 事务 | 仓库与对象 | Phase | 等待原因 | 排队位置与原因 | Herdr | 停滞时间与原因 |', '| --- | --- | --- | --- | --- | --- | --- |');
    const join = (...values) => values.filter(value => value != null).join(' · ') || null;
    for (const tx of transactions) {
      const current = tx.currentTerminal;
      const observed = join(tx.lastRunnerObservation.state, tx.lastRunnerObservation.status);
      const herdr = current.address ? join(current.address, current.state, current.status)
        : `${current.state}${observed ? `（上次观测: ${observed}）` : ''}`;
      sections.push(row([tx.shortId, join(tx.repository, tx.objectKind, tx.objectNumber), tx.phase,
        tx.waitingReason, join(tx.queuePosition, tx.queueBlockReason), herdr, join(tx.stalledSince, tx.stallReason)]));
    }
  }
  return sections.join('\n');
}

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
const repeatableFlags = new Set(['expect-action', 'expect-approval']);
const flags = {
  preflight: { workflow: 'value', offline: true, ...targetFlags }, isolated: { workflow: 'value', 'repo-root': 'value', model: 'value', timeout: 'value' },
  'live-review': liveFlags, 'live-consult': liveFlags, 'live-exec': liveFlags, 'live-issue-create': liveFlags,
  health: healthFlags, audit: { 'base-url': 'value', markdown: true }, rollout: { ...healthFlags, apply: true, rollback: true, 'allow-stopped': true, sha: 'value', 'expected-sha': 'value', 'verify-typecheck': true, release: 'value', retain: 'value' },
  observe: { since: 'value', 'base-url': 'value', 'expect-action': 'value', 'expect-min-tx': 'value', 'expect-source-message': 'value',
    'expect-approval': 'value', 'expect-created-issue': true, 'expect-presentation': true, 'expect-no-drift': true,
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
      const repeatable = repeatableFlags.has(key);
      requireThat(flag.startsWith('--') && (key === 'markdown' || Object.hasOwn(flags[name], key)) &&
        (repeatable || !Object.hasOwn(opts, option)), 'unknown or duplicate option');
      if (key === 'markdown' || flags[name][key] === true) opts[option] = true;
      else {
        const value = args[++i];
        requireThat(value && !value.startsWith('--'), `missing value for --${key}`);
        if (repeatable) opts[option] = [...(opts[option] ?? []), value];
        else opts[option] = value;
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
