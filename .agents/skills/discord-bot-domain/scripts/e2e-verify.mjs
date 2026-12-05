#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, open, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, posix, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseWorkflowConfig } from '../../../../native_config.ts';
import { readOnboardingWorkflow, resolveOnboardingProtocol, runIsolatedWorkflowOnboarding } from '../../../../workflow_onboarding_runner.ts';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const safeRemove = join(homedir(), '.pi/agent/skills/worktrunk-isolation/scripts/wt-safe-remove.sh');
const execute = promisify(execFile);
const shaPattern = /^[0-9a-f]{40}$/;
const snapshotPath = '/v1/view/snapshot';
const eventsPath = '/v1/view/events';
const issueUrlPattern = /https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+\/issues\/[1-9]\d*(?![\w/%-])/gi;
const discordUrlPattern = /^https:\/\/discord\.com\/channels\/(?:\d+|@me)\/(\d+)\/\d+$/;
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const list = value => Array.isArray(value) ? value : [];
const scalar = value => ['string', 'number', 'boolean'].includes(typeof value) ? value : null;
const fields = (value, names) => Object.fromEntries(names.map(name => [name, scalar(value?.[name])]));

class VerificationError extends Error {}
function requireThat(condition, message) {
  if (!condition) throw new VerificationError(message);
}

const credentialPatterns = [
  /\b(?:bearer|basic)[ \t]+[a-z0-9._~+\/=-]+|\bbot[ \t]+[a-z0-9._~+\/=-]{15,}/gi,
  /\b(?:gh[pousr]_|github_pat_|xox[a-z0-9]*-|AIza|sk-(?:proj-|live-|test-)?|AKIA|ASIA)[a-z0-9_-]+/gi,
  /\b(?:mfa\.[\w-]{20,}|[\w-]{23,28}\.[\w-]{6,8}\.[\w-]{20,})\b/g,
  /\b(?:authorization|password|passwd|api[-_ ]?key|(?:access|refresh|discord|bot)[-_ ]?token|secret|token|set-cookie|cookie)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;<>]+)/gi,
  /\bhttps?:\/\/[^\s/<>]+:[^\s/<>]+@/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

function scrubText(value) {
  for (const pattern of credentialPatterns) value = value.replace(pattern, '[REDACTED]');
  return value.replace(/(?:file:\/\/)?(?:\/|%2f)(?:Users|Volumes)(?:\/|%2f)[^\r\n"'`<>\]),;]*/gi, '[LOCAL PATH]');
}

export function redact(value) {
  if (typeof value === 'string') return scrubText(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [scrubText(key), redact(entry)]));
  }
  return value;
}

async function command(file, args, { cwd, timeout = 10_000 } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  try {
    const { stdout } = await execute(file, args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024,
      env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' } });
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

export async function isolated({ workflow, repoRoot = checkout, run = runIsolatedWorkflowOnboarding } = {}) {
  const workflowPath = await publicWorkflowPath(workflow, repoRoot);
  try {
    return { workflow, ...await run({ workflowPath }) };
  } catch (error) {
    // Runtime assertions can include protocol text or private checkout paths.
    throw new VerificationError('isolated onboarding did not pass', { cause: error });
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
  const clean = !(await git(['status', '--porcelain', '-z'], 'could not inspect primary checkout status'));
  return { sha, branch, clean };
}

function launchTarget(label) {
  requireThat(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(label), 'invalid LaunchAgent label');
  return `gui/${process.getuid()}/${label}`;
}

async function launchInfo(exec, target) {
  // Filter in the subprocess so LaunchAgent environment and arguments never reach Node.
  const script = 'set -o pipefail; /bin/launchctl print "$1" | /usr/bin/awk \'/^\\t(state|pid|last exit code|stdout path|stderr path) = /\'';
  const result = await exec('/bin/bash', ['-c', script, 'launch-agent-info', target]);
  const values = Object.fromEntries(result.stdout.split('\n').filter(line => /^\t(?:state|pid|last exit code|stdout path|stderr path) = /.test(line))
    .map(line => { const split = line.indexOf(' = '); return [line.slice(1, split), line.slice(split + 3)]; }));
  return { state: values.state ?? null, pid: /^\d+$/.test(values.pid) ? Number(values.pid) : null,
    lastExitCode: /^-?\d+$/.test(values['last exit code']) ? Number(values['last exit code']) : null,
    stdoutPath: values['stdout path'], stderrPath: values['stderr path'] };
}

async function logTail(path, since) {
  if (!path || !/^[\w.-]+\.log$/.test(basename(path))) return { text: '', marker: null };
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    const { size, dev, ino, nlink } = stat;
    if (!stat.isFile() || nlink !== 1) return { text: '', marker: null };
    const continued = since?.dev === dev && since?.ino === ino && since.size <= size;
    const start = Math.max(0, size - 256 * 1024, continued ? since.size : 0);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), marker: { size, dev, ino } };
  } catch (error) {
    if (['ENOENT', 'ELOOP', 'EACCES'].includes(error.code)) return { text: '', marker: null };
    throw error;
  } finally { await file?.close(); }
}

async function logSummary(info, readLog, logSince = {}) {
  const [stdout, stderr] = await Promise.all([readLog(info.stdoutPath, logSince.stdout), readLog(info.stderrPath, logSince.stderr)]);
  return { readySeen: stdout.text.includes('discord-project-bot ready'),
    stderrErrorCount: stderr.text.split(/\r?\n/).filter(line => /\b(?:error|fatal|exception|uncaught|unhandled)\b/i.test(line)).length };
}

function numericCounts(value) {
  return Object.fromEntries(Object.entries(object(value)).filter(([, count]) => Number.isSafeInteger(count) && count >= 0));
}

export async function health({ baseUrl, label = 'com.nantas.discord-bot', repoRoot, exec = command, fetcher = fetch, readLog = logTail, logSince } = {}) {
  const get = consoleClient(baseUrl, fetcher);
  const target = launchTarget(label);
  const root = await primaryCheckout(exec, repoRoot);
  const [repo, info, snapshot, sse] = await Promise.all([
    repoHealth(exec, root), launchInfo(exec, target), get(snapshotPath).then(response => responseJson(response, 'snapshot')), sseProbe(get),
  ]);
  const { state, pid, lastExitCode } = info;
  const logs = await logSummary(info, readLog, logSince);
  const { persisted, acknowledged } = object(snapshot.cursor);
  const snapshotOk = Number.isSafeInteger(persisted) && Number.isSafeInteger(acknowledged) &&
    Array.isArray(snapshot.dialogueBuckets) && Number.isSafeInteger(snapshot.transactionCounts?.total) &&
    Number.isSafeInteger(snapshot.inboxCounts?.total) && Number.isSafeInteger(snapshot.streamCursor);
  const healthy = shaPattern.test(repo.sha) && repo.branch === 'main' && repo.clean && state === 'running' && pid > 0 &&
    lastExitCode === 0 && logs.readySeen && snapshotOk && sse.ok;
  return { healthy, repo, launchAgent: { state, pid, lastExitCode }, logs, snapshot: { status: 200, ok: snapshotOk,
    transactionCounts: numericCounts(snapshot.transactionCounts), inboxCounts: numericCounts(snapshot.inboxCounts),
    dialogueBucketsCount: list(snapshot.dialogueBuckets).length, cursor: { persisted: scalar(persisted), acknowledged: scalar(acknowledged),
      lag: Number.isSafeInteger(persisted) && Number.isSafeInteger(acknowledged) ? persisted - acknowledged : null },
    streamCursor: scalar(snapshot.streamCursor) }, sse };
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

export async function rollout({ apply = false, baseUrl, label = 'com.nantas.discord-bot', repoRoot,
  exec = command, fetcher = fetch, readLog = logTail, read = readFile, alive = processAlive, wait = delay } = {}) {
  const target = launchTarget(label);
  consoleOrigin(baseUrl);
  const plan = ['verify clean primary main', 'git pull --ff-only origin main', 'npm ci if lockfile changed',
    'request SIGTERM and wait for old PID to exit', 'kickstart if stopped', 'verify new PID and health'];
  if (!apply) return { applied: false, label, plan };
  const cwd = await primaryCheckout(exec, repoRoot);
  const repo = await repoHealth(exec, cwd);
  requireThat(repo.branch === 'main' && repo.clean, 'rollout requires a clean primary main checkout');
  const before = await launchInfo(exec, target);
  requireThat(before.state === 'running' && before.pid > 0, 'rollout requires a running LaunchAgent');
  const git = gitAt(exec, cwd);
  const lockHash = async () => createHash('sha256').update(await read(join(cwd, 'package-lock.json'))).digest('hex');
  const beforeHash = await lockHash();
  await git(['pull', '--ff-only', 'origin', 'main'], 'fast-forward pull failed', 120_000);
  const fetched = (await git(['rev-parse', '--verify', 'FETCH_HEAD'], 'could not inspect fetched main')).trim();
  const lockfileChanged = beforeHash !== await lockHash();
  if (lockfileChanged) await checked(exec, 'npm', ['ci'], { cwd, timeout: 180_000 }, 'npm ci failed');
  const prepared = await repoHealth(exec, cwd);
  requireThat(prepared.branch === 'main' && prepared.clean && prepared.sha === fetched, 'primary checkout does not match fetched main');
  const current = await launchInfo(exec, target);
  requireThat(current.pid === before.pid && current.state === 'running', 'LaunchAgent changed during rollout preparation');
  const [stdout, stderr] = await Promise.all([readLog(current.stdoutPath), readLog(current.stderrPath)]);
  const logSince = { stdout: stdout.marker, stderr: stderr.marker };
  await checked(exec, '/bin/launchctl', ['kill', 'SIGTERM', target], {}, 'could not request LaunchAgent shutdown');
  for (let attempt = 0; attempt < 30 && alive(before.pid); attempt++) await wait(1000);
  requireThat(!alive(before.pid), 'old LaunchAgent PID did not exit');
  let replacement = await launchInfo(exec, target);
  for (let attempt = 0; attempt < 3 && !replacement.pid; attempt++) {
    await wait(1000);
    replacement = await launchInfo(exec, target);
  }
  if (!replacement.pid) await checked(exec, '/bin/launchctl', ['kickstart', target], {}, 'could not kickstart LaunchAgent');
  for (let attempt = 0; attempt < 30; attempt++) {
    let status;
    try { status = await health({ baseUrl, label, repoRoot: cwd, exec, fetcher, readLog, logSince }); }
    catch (error) {
      if (!(error instanceof VerificationError || error instanceof TypeError || error.name === 'TimeoutError')) throw error;
    }
    if (status?.healthy && status.repo.sha === fetched && status.launchAgent.pid !== before.pid && status.logs.stderrErrorCount === 0) {
      return { applied: true, lockfileChanged, previousPid: before.pid, health: status };
    }
    await wait(1000);
  }
  throw new VerificationError('replacement LaunchAgent did not become healthy');
}

const discordUrl = value => typeof value === 'string' && discordUrlPattern.test(value) ? value : null;
const channel = value => discordUrl(value)?.match(discordUrlPattern)[1] ?? null;
function issueUrls(value) {
  if (typeof value === 'string') return value.match(issueUrlPattern) ?? [];
  if (Array.isArray(value)) return value.flatMap(issueUrls);
  if (value && typeof value === 'object') return Object.values(value).flatMap(issueUrls);
  return [];
}

function approvalEvidence(item) {
  const content = object(item.content);
  const receipt = object(content.receipt);
  return { ...fields(content, ['approvalId', 'scope', 'status', 'generation', 'version', 'requestedAt', 'consumedAt', 'invalidated']),
    receipt: typeof content.receipt === 'object' && content.receipt ?
      fields(receipt, ['id', 'status', 'decision', 'choice', 'version', 'channel', 'actor', 'actorId', 'draftHash', 'targetRepository']) :
      typeof content.receipt === 'string' && /^(?:approved|rejected|pending|invalidated)$/.test(content.receipt) ? content.receipt : null };
}

function auditEvidence(item) {
  const content = object(item.content);
  return { ...fields(content, ['approvalId', 'outcome', 'createdAt']),
    reply: fields(object(content.reply), ['decision', 'choice', 'source', 'channel', 'actor', 'actorId']) };
}

async function transactionContext(get, ref) {
  requireThat(typeof ref === 'string' && ref && ref !== '.' && ref !== '..', 'snapshot transaction has no valid view ref');
  const path = `/v1/view/transactions/${encodeURIComponent(ref)}`;
  const first = await get(`${path}/context`);
  if (first.status === 404) {
    await first.body?.cancel();
    const overview = await get(`${path}/overview`);
    if (overview.status === 404) { await overview.body?.cancel(); return { contextAvailable: false, missing: true, items: [] }; }
    return { ...await responseJson(overview, 'transaction overview'), contextAvailable: false };
  }
  const context = await responseJson(first, 'transaction context');
  const items = [...list(context.items)];
  const cursors = new Set();
  let cursor = context.nextCursor;
  while (cursor) {
    requireThat(typeof cursor === 'string' && !cursors.has(cursor) && cursors.size < 200, 'invalid or excessive transaction context pagination');
    cursors.add(cursor);
    const page = await responseJson(await get(`${path}/context?cursor=${encodeURIComponent(cursor)}`), 'transaction context');
    items.push(...list(page.items));
    cursor = page.nextCursor;
  }
  return { ...context, items, contextAvailable: true };
}

function summarizeRequest(row, detail) {
  const tx = { ...row, ...object(detail.transaction) };
  const envelope = object(tx.envelope ?? detail.envelope);
  const links = object(detail.links);
  const effects = list(detail.items).filter(item => item.kind === 'effect');
  const sourceMessageUrl = discordUrl(envelope.object?.sourceMessageUrl ?? tx.sourceMessageUrl ?? detail.sourceMessageUrl);
  const sentUrls = list(detail.sentMessages).map(sent => discordUrl(sent.discordUrl ?? sent.url));
  const linkedUrls = [detail.latestDiscordUrl, detail.agentStatus?.latestDiscordUrl, tx.latestDiscordUrl, links.discordUrl,
    ...sentUrls, ...effects.map(effect => effect.discordUrl)].map(discordUrl).filter(Boolean);
  const latestDiscordUrl = linkedUrls[0] ?? null;
  const sourceChannelId = channel(sourceMessageUrl);
  const latestChannelId = channel(latestDiscordUrl);
  const driftedChannels = sourceChannelId ? [...new Set(linkedUrls.map(channel).filter(id => id !== sourceChannelId))] : [];
  const approvals = list(detail.items).filter(item => item.kind === 'approval').map(approvalEvidence);
  return { ...fields(tx, ['transactionId', 'shortId', 'repository', 'status', 'phase', 'version', 'updatedAt']),
    action: scalar(envelope.action), protocolRevision: scalar(envelope.object?.protocolRevision),
    approvalCount: Number.isSafeInteger(row.approvalCount) ? row.approvalCount : approvals.length, approvals,
    approvalAudits: list(detail.items).filter(item => item.kind === 'approvalAudit').map(auditEvidence),
    createdIssueUrls: [...new Set([...issueUrls(links.githubUrl), ...effects.flatMap(({ content, receipt }) => {
      const effect = object(content);
      return [...issueUrls(effect.receipt ?? receipt), ...(effect.kind === 'work' ? issueUrls(effect.target) : [])];
    })])], sourceMessageUrl, latestDiscordUrl, contextAvailable: detail.contextAvailable,
    channelDrift: driftedChannels.length > 0, sourceChannelId, latestChannelId, driftedChannels };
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
  const warnings = [];
  for (const row of snapshot.transactions) {
    if (row.objectKind !== 'discord_request' || !after(row.updatedAt)) continue;
    const detail = await transactionContext(get, row.ref);
    const tx = summarizeRequest(row, detail);
    discordRequests.push(tx);
    if (tx.channelDrift) warnings.push({ type: 'channelDrift', transactionId: tx.transactionId,
      sourceChannelId: tx.sourceChannelId, latestChannelId: tx.latestChannelId, driftedChannels: tx.driftedChannels });
    if (!tx.contextAvailable) warnings.push({ type: detail.missing ? 'transactionUnavailable' : 'contextUnavailable', transactionId: tx.transactionId });
  }
  return redact({ since: since ?? null, dialogueBuckets, discordRequests,
    channelDriftCount: discordRequests.filter(tx => tx.channelDrift).length, warnings });
}

const markdownCell = value => String(value ?? '—').replace(/[\r\n\u0000-\u001f]/g, ' ').replace(/[\\`*_{}\[\]<>|@]/g, '\\$&');
export function observeMarkdown(observation) {
  const { since, dialogueBuckets, discordRequests, channelDriftCount, warnings } = redact(observation);
  const sections = ['## Discord Bot onboarding evidence', '', `Since: ${markdownCell(since ?? 'current snapshot')}`,
    `Dialogue buckets: ${dialogueBuckets.length} · Discord requests: ${discordRequests.length} · Channel drift: ${channelDriftCount}`];
  if (warnings.length) {
    sections.push('', '### Warnings', '');
    for (const warning of warnings) {
      const id = markdownCell(warning.transactionId);
      sections.push(warning.type === 'channelDrift' ?
        `- **channelDrift** for ${id}. Source channel ${warning.sourceChannelId}, latest channel ${warning.latestChannelId ?? 'unavailable'}, drifted channels ${warning.driftedChannels.join(', ')}.` :
        `- ${markdownCell(warning.type)} for ${id}. Approval and effect evidence may be incomplete.`);
    }
  }
  if (dialogueBuckets.length) {
    sections.push('', '### Dialogue buckets', '', '| UTC hour | Parent channel | Allowed repos | Created | Updated |', '| --- | --- | --- | --- | --- |');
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
    if (tx.sourceMessageUrl) sections.push(`- Source message <${tx.sourceMessageUrl}>`);
    if (tx.latestDiscordUrl) sections.push(`- Latest Discord message <${tx.latestDiscordUrl}>`);
    for (const url of tx.createdIssueUrls) sections.push(`- Created Issue <${url}>`);
  }
  const draft = scrubText(sections.join('\n'));
  requireThat(draft === scrubText(draft), 'Markdown contains unredacted evidence');
  return draft;
}

export async function cleanup({ apply = false, target = 'main', repoRoot, exec = command, removalScript = safeRemove } = {}) {
  requireThat(typeof target === 'string' && target && !target.startsWith('-'), 'invalid cleanup target');
  const root = apply ? await primaryCheckout(exec, repoRoot) : repoRoot ?? checkout;
  const git = gitAt(exec, root);
  const gitOptions = { cwd: root };
  const targetSha = (await git(['rev-parse', '--verify', '--end-of-options', `${target}^{commit}`], 'could not resolve cleanup target')).trim();
  const targetRef = (await git(['rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', target], 'could not identify cleanup target ref')).trim();
  requireThat(/^refs\/(?:heads|remotes)\//.test(targetRef), 'cleanup target must resolve to a branch');
  const readTrees = async () => worktrees(await git(['worktree', 'list', '--porcelain', '-z'], 'could not list worktrees'));
  const merged = async ref => {
    const { code } = await exec('git', ['--no-optional-locks', '--no-replace-objects', 'merge-base', '--is-ancestor', ref, targetSha], gitOptions);
    requireThat(code === 0 || code === 1, 'could not prove cleanup ancestry');
    return code === 0;
  };
  const trees = await readTrees();
  const worktreeResults = [];
  for (const tree of trees.slice(1)) {
    if (!tree.branch || `refs/heads/${tree.branch}` === targetRef) continue;
    const branch = tree.branch;
    if (!await merged(`refs/heads/${branch}`)) { worktreeResults.push({ branch, status: 'unmerged' }); continue; }
    if (tree.unavailable) { worktreeResults.push({ branch, status: 'blocked', reason: 'locked or prunable' }); continue; }
    const inventory = await git(['-C', tree.path, 'status', '--porcelain', '-z', '--ignored', '--untracked-files=all',
      '--ignore-submodules=none', '--no-renames'], 'could not inventory worktree');
    const blockedEntries = inventory.split('\0').filter(entry => entry && !/^(?:!!|\?\?) node_modules\//.test(entry)).length;
    if (blockedEntries) { worktreeResults.push({ branch, status: 'blocked', reason: 'files outside node_modules or tracked changes', blockedEntries }); continue; }
    const result = await exec(removalScript, [apply ? '--apply' : '--check', branch, '--target', target], gitOptions);
    const status = apply ? 'removed' : 'ready';
    worktreeResults.push(result.code === 0 ? { branch, status } : { branch, status: 'blocked', reason: 'safe removal rejected worktree' });
  }
  // A partially failed worktree removal must not be retried as branch-only cleanup.
  const attached = new Set([...(apply ? await readTrees() : []), ...trees].map(tree => tree.branch));
  const branches = (await git(['for-each-ref', '--format=%(refname)', 'refs/heads'], 'could not list local branches')).trim().split('\n').filter(Boolean);
  const branchResults = [];
  for (const ref of branches) {
    const branch = ref.slice('refs/heads/'.length);
    if (ref === targetRef || attached.has(branch) || !await merged(ref)) continue;
    if (!apply) { branchResults.push({ branch, status: 'ready' }); continue; }
    const result = await exec('git', ['branch', '-d', '--', branch], gitOptions);
    branchResults.push(result.code === 0 ? { branch, status: 'removed' } : { branch, status: 'blocked', reason: 'git rejected branch deletion' });
  }
  return { applied: apply, target, worktrees: worktreeResults, branches: branchResults };
}

const commands = { preflight, isolated, health, rollout, observe, cleanup };
const flags = {
  preflight: { workflow: 'value', offline: true }, isolated: { workflow: 'value' },
  health: { 'base-url': 'value', label: 'value', 'repo-root': 'value' }, rollout: { apply: true, 'base-url': 'value', label: 'value', 'repo-root': 'value' },
  observe: { since: 'value', markdown: true, 'base-url': 'value' }, cleanup: { apply: true, check: true, target: 'value', 'repo-root': 'value' },
};

export async function main(argv = process.argv.slice(2)) {
  const [name, ...args] = argv;
  try {
    requireThat(Object.hasOwn(commands, name), 'usage: e2e-verify.mjs <preflight|isolated|health|rollout|observe|cleanup> [options]');
    const opts = {};
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      const key = flag.slice(2);
      const option = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      requireThat(flag.startsWith('--') && Object.hasOwn(flags[name], key) && !Object.hasOwn(opts, option), 'unknown or duplicate option');
      if (flags[name][key] === true) opts[option] = true;
      else {
        const value = args[++i];
        requireThat(value && !value.startsWith('--'), `missing value for --${key}`);
        opts[option] = value;
      }
    }
    requireThat(!(opts.apply && opts.check), '--apply and --check are mutually exclusive');
    const result = await commands[name](opts);
    const failed = name === 'health' && !result.healthy || name === 'cleanup' && opts.apply &&
      [...result.worktrees, ...result.branches].some(item => item.status === 'blocked');
    const output = opts.markdown ? observeMarkdown(result) : JSON.stringify(redact({ ok: !failed, command: name, ...result }), null, 2);
    return { output, code: failed ? 1 : 0 };
  } catch (error) {
    const message = error instanceof VerificationError || name === 'preflight' && error.constructor === Error ? error.message :
      error.name === 'TimeoutError' ? 'local verification timed out' : 'verification failed';
    return { output: JSON.stringify(redact({ ok: false, error: message }), null, 2), code: 1 };
  }
}

if (import.meta.main) {
  const { output, code } = await main();
  process.stdout.write(`${output}\n`);
  process.exitCode = code;
}
