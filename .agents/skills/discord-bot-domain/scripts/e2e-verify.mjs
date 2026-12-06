#!/usr/bin/env node
import { listLocalHerdrInventory } from "../../../../herdr_inventory.ts";
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, lstat, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, posix, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const safeRemove = join(homedir(), '.pi/agent/skills/worktrunk-isolation/scripts/wt-safe-remove.sh');
const execute = promisify(execFile);
const shaPattern = /^[0-9a-f]{40}$/;
const snapshotPath = '/v1/view/snapshot';
const eventsPath = '/v1/view/events';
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
  return value.replace(/(?:file:\/\/)?(?:\/|%2f)(?:Users|Volumes)(?:\/|%2f)[^\r\n"'`<>]*/gi, '[LOCAL PATH]')
    .replace(/(?:file:\/\/\/|(?<![\w./%-])(?:~\/|(?:\/|%2f)(?:private|tmp|var|opt|home|etc|Library|Applications|System|dev|usr)(?:\/|%2f)))[^\r\n"'`<>]*/gi, '[LOCAL PATH]');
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

export async function preflight({ workflow: alias, offline = false, repoRoot = checkout, exec = command } = {}) {
  const workflowPath = await publicWorkflowPath(alias, repoRoot);
  const [{ parseWorkflowConfig }, { readOnboardingWorkflow, resolveOnboardingProtocol }] = await Promise.all([
    import('../../../../native_config.ts'), import('../../../../workflow_onboarding_runner.ts'),
  ]);
  const workflow = parseWorkflowConfig(readOnboardingWorkflow(workflowPath));
  requireThat(workflow.baseBranch && workflow.botProtocolPath, 'workflow requires baseBranch and botProtocolPath');
  const git = gitAt(exec, workflow.repoRoot);
  const ref = `refs/remotes/origin/${workflow.baseBranch}`;
  const remoteRef = `refs/heads/${workflow.baseBranch}`;
  const revision = (await git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], 'missing local origin baseline')).trim();
  requireThat(shaPattern.test(revision), 'local origin baseline must be a 40-hex commit');
  if (!offline) {
    const remote = (await git(['ls-remote', '--heads', 'origin', remoteRef], 'could not query origin baseline', 25_000)).trim();
    requireThat(remote === `${revision}\t${remoteRef}`, 'local origin baseline differs from origin');
  }
  const protocol = await resolveOnboardingProtocol(workflow);
  requireThat(protocol.protocolRevision === revision, 'local origin baseline changed during preflight');
  async function blob(path) {
    const entry = await git(['--literal-pathspecs', 'ls-tree', '-z', revision, '--', path], 'could not inspect baseline tree');
    const match = /^(?:100644|100755) blob ([0-9a-f]{40})\t/.exec(entry);
    requireThat(match && entry.slice(match[0].length) === `${path}\0`, `expected a regular baseline blob at ${path}`);
    return match[1];
  }
  const protocolBlob = await blob(workflow.botProtocolPath);
  const bytes = Number((await git(['cat-file', '-s', protocolBlob], 'could not read protocol blob size')).trim());
  requireThat(Number.isInteger(bytes) && bytes > 0 && bytes <= 6144, 'protocol blob exceeds the 6144-byte limit or is empty');
  const directory = posix.dirname(workflow.botProtocolPath);
  const assignment = posix.join(directory, 'playbooks', 'discord-bot-assignment.md');
  const skill = posix.join(directory, 'SKILL.md');
  await blob(assignment);
  await blob(skill);
  const index = await git(['show', '--no-ext-diff', '--no-textconv', `${revision}:${skill}`], 'could not read baseline SKILL index');
  requireThat(/\]\((?:\.\/)?playbooks\/discord-bot-assignment\.md(?:[)#\s])/.test(index), 'baseline SKILL.md must link the Discord Bot assignment playbook');
  return { workflow: alias, repository: workflow.repository, baseBranch: workflow.baseBranch, remoteSynced: offline ? null : true,
    protocolPath: workflow.botProtocolPath, protocolRevision: revision, protocolBytes: bytes, assignment, skill };
}

export async function isolated({ workflow, repoRoot = checkout, run } = {}) {
  const workflowPath = await publicWorkflowPath(workflow, repoRoot);
  try {
    const onboarding = run ?? (await import('../../../../workflow_onboarding_runner.ts')).runIsolatedWorkflowOnboarding;
    return { workflow, ...await onboarding({ workflowPath }) };
  } catch (error) {
    // Runtime assertions can include protocol text or private checkout paths.
    throw new VerificationError('isolated onboarding did not pass', { cause: error });
  }
}

export async function liveReview({ workflow, timeout = '240', repoRoot = checkout, runLive } = {}) {
  requireThat(/^[1-9]\d*$/.test(timeout) && Number(timeout) <= 3600, '--timeout must be an integer between 1 and 3600 seconds');
  const workflowPath = await publicWorkflowPath(workflow, repoRoot);
  const { runLiveReview, LiveReviewError } = await import('../../../../live_review_e2e.ts');
  const signals = new AbortController();
  const interrupt = () => signals.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    return { workflow, ...await (runLive ?? runLiveReview)({ workflowPath, timeoutSeconds: Number(timeout), signal: signals.signal }) };
  } catch (error) {
    if (!(error instanceof LiveReviewError)) throw new VerificationError('live-review sandbox setup or cleanup failed');
    const failure = new VerificationError(error.message);
    failure.diagnostic = error.diagnostic;
    failure.retainedSandbox = error.retainedSandbox;
    throw failure;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

function consoleOrigin(baseUrl) {
  const origin = new URL(baseUrl ?? 'http://127.0.0.1:5432');
  requireThat(origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && !origin.username && !origin.password &&
    origin.pathname === '/' && !origin.search && !origin.hash, 'base URL must be a bare HTTP 127.0.0.1 origin');
  return origin;
}

function consoleClient(baseUrl, fetcher) {
  const origin = consoleOrigin(baseUrl);
  return async (path, signal = AbortSignal.timeout(5000)) => fetcher(new URL(path, origin), { redirect: 'error', signal });
}

async function responseJson(response, name) {
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new VerificationError(`${name} returned HTTP ${response.status}`);
  }
  return object(await response.json());
}

async function sseProbe(get) {
  const controller = new AbortController();
  try {
    const response = await get(eventsPath, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]));
    const contentType = response.headers.get('content-type')?.split(';', 1)[0] ?? null;
    return { status: response.status, contentType, ok: response.status === 200 && contentType === 'text/event-stream' };
  } finally { controller.abort(); }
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

export async function health({ baseUrl, label = 'com.nantas.discord-bot', repoRoot, exec = command, fetcher = fetch,
  stdoutLog = defaultStdoutLog, stderrLog = defaultStderrLog, readLog = logTail, logSince } = {}) {
  const get = consoleClient(baseUrl, fetcher);
  launchTarget(label);
  const root = await primaryCheckout(exec, repoRoot);
  const [repo, info, snapshot, sse] = await Promise.all([
    repoHealth(exec, root), launchInfo(exec, label), get(snapshotPath).then(response => responseJson(response, 'snapshot')), sseProbe(get),
  ]);
  const { state, pid, lastExitCode } = info;
  const logs = await logSummary(stdoutLog, stderrLog, readLog, logSince);
  const { persisted, acknowledged } = object(snapshot.cursor);
  const snapshotOk = Number.isSafeInteger(persisted) && Number.isSafeInteger(acknowledged) &&
    Array.isArray(snapshot.dialogueBuckets) && Number.isSafeInteger(snapshot.transactionCounts?.total) &&
    Number.isSafeInteger(snapshot.inboxCounts?.total) && Number.isSafeInteger(snapshot.streamCursor);
  const { slots, slotWarnings } = slotsSummary(snapshot.slots);
  const healthy = !slots?.allSlotsStalled && shaPattern.test(repo.sha) && repo.branch === 'main' && repo.clean && state === 'running' && pid > 0 &&
    lastExitCode === 0 && logs.readySeen === true && logs.logReadable.stderr && snapshotOk && sse.ok;
  return { healthy, ...redact({ slots, slotWarnings }), repo, launchAgent: { state, pid, lastExitCode }, logs, snapshot: { status: 200, ok: snapshotOk,
    transactionCounts: numericCounts(snapshot.transactionCounts), inboxCounts: numericCounts(snapshot.inboxCounts),
    dialogueBucketsCount: list(snapshot.dialogueBuckets).length, cursor: { persisted: scalar(persisted), acknowledged: scalar(acknowledged),
      lag: Number.isSafeInteger(persisted) && Number.isSafeInteger(acknowledged) ? persisted - acknowledged : null },
    streamCursor: scalar(snapshot.streamCursor) }, sse };
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function readInstallStamp(path) {
  try { return (await readFile(path, 'utf8')).trim(); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function installedLockfileExists(path) {
  try { return (await stat(path)).isFile(); }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false; throw error; }
}

export async function rollout({ apply = false, baseUrl, label = 'com.nantas.discord-bot', repoRoot,
  verifyTypecheck = false, expectedTargetSha,
  stdoutLog = defaultStdoutLog, stderrLog = defaultStderrLog, exec = command, fetcher = fetch, readLog = logTail,
  read = readFile, readStamp = readInstallStamp, hasInstalledLockfile = installedLockfileExists,
  removeStamp = rm, writeStamp = writeFile, alive = processAlive, wait = delay } = {}) {
  const target = launchTarget(label);
  consoleOrigin(baseUrl);
  const update = expectedTargetSha === undefined ? 'git pull --ff-only origin main' : 'fetch and fast-forward to confirmed origin/main SHA';
  const plan = ['verify clean primary main', update, 'validate installed dependencies or run npm ci',
    ...(verifyTypecheck ? ['npm run typecheck'] : []),
    'request SIGTERM and wait for old PID to exit', 'kickstart if stopped', 'verify new PID and health'];
  if (!apply) return { applied: false, label, plan };
  const cwd = await primaryCheckout(exec, repoRoot);
  const repo = await repoHealth(exec, cwd);
  requireThat(repo.branch === 'main' && repo.clean, 'rollout requires a clean primary main checkout');
  const before = await launchInfo(exec, label);
  requireThat(before.state === 'running' && before.pid > 0, 'rollout requires a running LaunchAgent');
  const git = gitAt(exec, cwd);
  const lockHash = async () => createHash('sha256').update(await read(join(cwd, 'package-lock.json'))).digest('hex');
  const beforeHash = await lockHash();
  if (expectedTargetSha === undefined) {
    await git(['pull', '--ff-only', 'origin', 'main'], 'fast-forward pull failed', 120_000);
  } else {
    requireThat(typeof expectedTargetSha === 'string' && shaPattern.test(expectedTargetSha), 'invalid confirmed target SHA');
    await git(['fetch', 'origin', 'main'], 'could not fetch origin/main', 120_000);
  }
  const fetched = (await git(['rev-parse', '--verify', 'FETCH_HEAD'], 'could not inspect fetched main')).trim();
  if (expectedTargetSha !== undefined) {
    requireThat(fetched === expectedTargetSha, 'origin/main changed since confirmation');
    const fresh = await repoHealth(exec, cwd);
    requireThat(fresh.branch === 'main' && fresh.clean && fresh.sha === repo.sha, 'checkout changed during fetch');
    await git(['merge-base', '--is-ancestor', fresh.sha, expectedTargetSha], 'confirmed target is not a fast-forward');
    // A second network pull could select a different commit than the one just verified.
    await git(['merge', '--ff-only', '--no-autostash', expectedTargetSha], 'fast-forward merge failed', 120_000);
  }
  const currentHash = await lockHash();
  const lockfileChanged = beforeHash !== currentHash;
  const stamp = (await git(['rev-parse', '--path-format=absolute', '--git-path', 'e2e-verify-npm-ci.sha256'],
    'could not locate dependency installation stamp')).trim();
  const installedLockfile = join(cwd, 'node_modules', '.package-lock.json');
  const dependenciesInstalled = await readStamp(stamp) === currentHash && await hasInstalledLockfile(installedLockfile);
  if (!dependenciesInstalled) {
    await removeStamp(stamp, { force: true });
    await checked(exec, 'npm', ['ci'], { cwd, timeout: 180_000 }, 'npm ci failed');
    requireThat(await hasInstalledLockfile(installedLockfile), 'npm ci did not produce the installed package lockfile');
    await writeStamp(stamp, currentHash + '\n', { flag: 'wx', mode: 0o600 });
  }
  const prepared = await repoHealth(exec, cwd);
  requireThat(prepared.branch === 'main' && prepared.clean && prepared.sha === fetched, 'primary checkout does not match fetched main');
  if (verifyTypecheck) {
    await checked(exec, 'npm', ['run', 'typecheck'], { cwd, timeout: 120_000 }, 'npm run typecheck failed');
    const checkedRepo = await repoHealth(exec, cwd);
    requireThat(checkedRepo.branch === 'main' && checkedRepo.clean && checkedRepo.sha === fetched, 'checkout changed during typecheck');
  }
  const current = await launchInfo(exec, label);
  requireThat(current.pid === before.pid && current.state === 'running', 'LaunchAgent changed during rollout preparation');
  const [stdout, stderr] = await Promise.all([readLog(stdoutLog), readLog(stderrLog)]);
  requireThat(stdout.marker && stderr.marker && typeof stdout.text === 'string' && typeof stderr.text === 'string',
    'LaunchAgent logs must be readable before restart');
  const logSince = { stdout: stdout.marker, stderr: stderr.marker };
  await checked(exec, '/bin/launchctl', ['kill', 'SIGTERM', target], {}, 'could not request LaunchAgent shutdown');
  for (let attempt = 0; attempt < 30 && alive(before.pid); attempt++) await wait(1000);
  requireThat(!alive(before.pid), 'old LaunchAgent PID did not exit');
  let replacement = await launchInfo(exec, label);
  for (let attempt = 0; attempt < 3 && !replacement.pid; attempt++) {
    await wait(1000);
    replacement = await launchInfo(exec, label);
  }
  if (!replacement.pid) await checked(exec, '/bin/launchctl', ['kickstart', target], {}, 'could not kickstart LaunchAgent');
  for (let attempt = 0; attempt < 30; attempt++) {
    let status;
    try { status = await health({ baseUrl, label, repoRoot: cwd, exec, fetcher, stdoutLog, stderrLog, readLog, logSince }); }
    catch (error) {
      if (!(error instanceof VerificationError || error instanceof TypeError || error.name === 'TimeoutError')) throw error;
    }
    if (status?.healthy && status.repo.sha === fetched && status.launchAgent.pid !== before.pid &&
      status.logs.measurementWindow.complete && status.logs.stderrErrorCount === 0) {
      return { applied: true, lockfileChanged, ranNpmCi: !dependenciesInstalled, previousPid: before.pid, health: status };
    }
    await wait(1000);
  }
  throw new VerificationError('replacement LaunchAgent did not become healthy');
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
    evidenceEndpointStatus: detail.evidenceEndpointStatus, channelDrift, sourceChannelId, latestChannelId,
    driftedChannels: channelDrift ? [latestChannelId] : [], historicalDriftedChannels };
}

export async function observe({ since, baseUrl, fetcher = fetch } = {}) {
  const timestamp = since === undefined ? -Infinity : Date.parse(since);
  requireThat(since === undefined || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(since) &&
    Number.isFinite(timestamp), 'since must be an ISO timestamp with timezone');
  const get = consoleClient(baseUrl, fetcher);
  const snapshot = await responseJson(await get(snapshotPath), 'snapshot');
  requireThat(Array.isArray(snapshot.transactions) && Array.isArray(snapshot.dialogueBuckets), 'unexpected snapshot shape');
  const after = value => since === undefined || (typeof value === 'number' ? value : Date.parse(value)) >= timestamp;
  const dialogueBuckets = snapshot.dialogueBuckets.filter(bucket => after(bucket.updatedAt ?? bucket.createdAt)).map(bucket => ({
    ...fields(bucket, ['hour', 'parentChannelId', 'createdAt', 'updatedAt']), allowedRepos: list(bucket.allowedRepos).map(scalar),
  }));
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
  return redact({ since: since ?? null, dialogueBuckets, discordRequests, evidenceEndpointStatus, slots,
    channelDriftCount: discordRequests.filter(tx => tx.channelDrift).length, warnings });
}

const markdownCell = value => String(value ?? '—')
  .replace(/[\r\n\u0000-\u001f]/g, ' ').replace(/[\\`*_{}\[\]<>|@]/g, '\\$&');
export function observeMarkdown(observation) {
  const { since, dialogueBuckets, discordRequests, evidenceEndpointStatus, channelDriftCount, warnings, slots } = redact(observation);
  const sections = ['## Discord Bot onboarding evidence', '', `Since: ${markdownCell(since ?? 'current snapshot')}`,
    `Dialogue buckets: ${dialogueBuckets.length} · Discord requests: ${discordRequests.length} · Channel drift: ${channelDriftCount}`,
    `Evidence endpoint: ${evidenceEndpointStatus}`];
  if (slots) sections.push(`Execution slots: ${slots.used}/${slots.limit} · Stalled: ${slots.stalledCount}`);
  if (warnings.length) {
    sections.push('', '### Warnings', '');
    for (const warning of warnings) {
      const id = markdownCell(warning.transactionId);
      sections.push(warning.type === 'channelDrift' ?
        `- **channelDrift** for ${id}. Source channel ${warning.sourceChannelId}, latest channel ${warning.latestChannelId ?? 'unavailable'}, drifted channels ${warning.driftedChannels.join(', ')}.` :
        `- ${markdownCell(warning.type)}${warning.transactionId == null ? '' : ` for ${id}`}. ${markdownCell(warning.note)}`);
    }
  }
  if (dialogueBuckets.length) {
    sections.push('', '### Dialogue buckets', '', '| Window start (UTC) | Parent channel | Allowed repos | Created | Updated |', '| --- | --- | --- | --- | --- |');
    for (const bucket of dialogueBuckets) sections.push(`| ${[bucket.hour, bucket.parentChannelId, bucket.allowedRepos.join(', '),
      bucket.createdAt, bucket.updatedAt].map(markdownCell).join(' | ')} |`);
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

const commands = { preflight, isolated, "live-review": liveReview, health, audit, rollout, observe, cleanup };
const healthFlags = { 'base-url': 'value', label: 'value', 'repo-root': 'value', 'stdout-log': 'value', 'stderr-log': 'value' };
const flags = {
  preflight: { workflow: 'value', offline: true }, isolated: { workflow: 'value' }, 'live-review': { workflow: 'value', timeout: 'value' },
  health: healthFlags, audit: { 'base-url': 'value', markdown: true }, rollout: { ...healthFlags, apply: true },
  observe: { since: 'value', 'base-url': 'value' }, cleanup: { apply: true, check: true, target: 'value', 'repo-root': 'value' },
};

export async function main(argv = process.argv.slice(2), dependencies = {}) {
  const [name, ...args] = argv;
  try {
    requireThat(Object.hasOwn(commands, name), 'usage: e2e-verify.mjs <preflight|isolated|live-review|health|audit|rollout|observe|cleanup> [options]');
    const opts = {};
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      const key = flag.slice(2);
      const option = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      requireThat(flag.startsWith('--') && (key === 'markdown' || Object.hasOwn(flags[name], key)) && !Object.hasOwn(opts, option), 'unknown or duplicate option');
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
      [...result.worktrees, ...result.branches].some(item => item.status === 'blocked');
    const json = JSON.stringify(redact({ ok: !failed, command: name, ...result }), null, 2);
    const output = !opts.markdown ? json : name === 'observe' ? observeMarkdown(result) : name === 'audit' ? auditMarkdown(result) :
      `## E2E ${name}\n\n${json.split('\n').map(line => `    ${line}`).join('\n')}`;
    return { output, code: failed ? 1 : 0 };
  } catch (error) {
    const message = error instanceof VerificationError || name === 'preflight' && error.constructor === Error ? error.message :
      error.name === 'TimeoutError' ? 'local verification timed out' : 'verification failed';
    const report = redact({ ok: false, error: message, diagnostic: error instanceof VerificationError ? error.diagnostic : undefined });
    // The sandbox path is generated by live-review and is required for local reconciliation.
    if (name === 'live-review' && error instanceof VerificationError && error.retainedSandbox) report.retainedSandbox = error.retainedSandbox;
    return { output: JSON.stringify(report, null, 2), code: 1 };
  }
}

if (import.meta.main) {
  const { output, code } = await main();
  process.stdout.write(`${output}\n`);
  process.exitCode = code;
}
