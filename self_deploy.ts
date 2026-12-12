import { assertDiscordNonce } from "./discord_reply.ts";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { MessageFlags, type ButtonInteraction, type ChatInputCommandInteraction } from "discord.js";
import { interactionV2Options, renderDeployPreflightCard, renderDeployReceiptCard, renderDeployUpdateCard, type RenderedV2Message } from "./discord_cards.ts";
import type { readNativeConfig } from "./native_config.ts";
import { prepareHumanGate, renderHumanGatePayload, validateHumanGateReply } from "./human_gate.ts";
import { readRuntimeRelease, releaseIdPattern } from "./runtime_release.ts";
import { redactOutbound } from "./text_redact.ts";
import { acquirePidLock, isPidLockHeld } from "./pid_lock.ts";
// @ts-expect-error The standalone rollout CLI uses native ESM JavaScript.
import { command, isLaunchAgentLabel, redact } from "./.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";

const jobIdPattern = /^[a-f0-9]{12}$/;
export const deploySha = /^[a-f0-9]{40}$/;
const buttonPattern = /^self-deploy:(confirm|cancel):([a-f0-9]{12})$/;
// Post-merge confirmation cards are HumanGate payloads; their buttons use the W3 id format.
const mergeButtonPattern = /^hg:([a-f0-9]{64}):(confirm|cancel)$/;
const confirmationMs = 5 * 60 * 1000;
const timeoutMessage = "部署等待超时，请人工核对 LaunchAgent 状态与日志";
const corruptJobMessage = "部署任务文件损坏或无法读取，请人工核对状态目录。";
type DeployDiagnostic = (message: string) => void;

type DeployRecovery = { autoRolledBack: true; restoredRelease: string; rollbackHealthy: boolean };

export function validDeployRecovery(value: unknown): value is DeployRecovery {
  if (!value || typeof value !== "object") return false;
  const { autoRolledBack, restoredRelease, rollbackHealthy } = value as Partial<DeployRecovery>;
  return autoRolledBack === true && typeof rollbackHealthy === "boolean" && typeof restoredRelease === "string" &&
    restoredRelease.length <= 255 && releaseIdPattern.exec(restoredRelease)?.[0] === restoredRelease;
}

export function describeDeployRecovery(recovery: DeployRecovery) {
  return `已自动回切至 ${recovery.restoredRelease}${recovery.rollbackHealthy ? " 并通过健康核验" : "（恢复健康尚未确认）"}`;
}

export type DeployJob = {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed";
  notified: boolean;
  baseUrl: string;
  repoPath: string;
  deployRoot?: string;
  launchAgentLabel: string;
  stdoutLog?: string;
  stderrLog?: string;
  preRestartTypecheck: boolean;
  currentSha: string;
  targetSha: string;
  requestedBy: string;
  confirmedBy: string;
  channelId: string;
  createdAt: number;
  timeoutSec: number;
  startedAt?: number;
  finishedAt?: number;
  helperPid?: number;
  deployedSha?: string;
  previousPid?: number;
  newPid?: number;
  ranNpmCi?: boolean;
  recovery?: DeployRecovery;
  error?: string;
  notificationAttempted?: boolean;
};

/** Deterministic HumanGate card for a merged `discord-bot` PR; the hash pins SHA, command and risk scope. */
export type MergeGate = { gateId: string; payloadHash: string; behind: number; subjects: readonly string[]; pullRequest: string; deliveryPending?: true; nonce?: string; messageId?: string };

export type MergeOfferJournal = (offer: { gateId: string; targetSha: string; channelId: string; nonce: string; sent: boolean; messageId?: string }) => void;

type Pending = Pick<DeployJob, "id" | "currentSha" | "targetSha" | "requestedBy" | "channelId" | "createdAt"> & {
  scope: string;
  origin?: "merge";
  gate?: MergeGate;
};

export type RolloutTargetCheck = { expectedSha: string; mainSha: string; mergedHeadContained?: boolean };

/** Rejects any target that is not the fetched `origin/main` tip, or whose merged PR head is not contained in it. */
export function validateRolloutTarget(input: RolloutTargetCheck): { ok: true; targetSha: string } | { ok: false; reason: string } {
  if (!/^[a-f0-9]{40}$/.test(input.expectedSha)) return { ok: false, reason: "expected_sha_invalid" };
  if (!/^[a-f0-9]{40}$/.test(input.mainSha)) return { ok: false, reason: "main_sha_invalid" };
  if (input.expectedSha !== input.mainSha) return { ok: false, reason: "expected_sha_not_merged" };
  if (input.mergedHeadContained === false) return { ok: false, reason: "pr_head_not_merged" };
  return { ok: true, targetSha: input.mainSha };
}

/** Deterministic HumanGate id for a post-merge deployment confirmation. */
export function mergeGateId(pendingId: string) {
  return createHash("sha256").update(`self-deploy-merge:${pendingId}`).digest("hex");
}

/**
 * One redacted line for a deployment card. Credentials are replaced in place; a link or a local path
 * withholds the whole line, because an operator must never follow or open unverified diagnostic text.
 */
function deployLine(text: string, maxLength: number): string | undefined {
  const redacted = redactOutbound(text);
  if (/https?:\/\/|\[LOCAL PATH\]/i.test(redacted)) return undefined;
  const line = redacted.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  return (line.length > maxLength ? `${line.slice(0, maxLength - 1).trimEnd()}…` : line) || undefined;
}

/** Input for the F4 Option A post-merge deployment confirmation card. */
export type MergedPullRequest = {
  repository: string;
  number: number;
  headSha: string;
  /** GitHub base branch of the merged pull request; only `main` may deploy. */
  baseBranch?: string | null;
  /** GitHub database id of the merge actor; omitted when GitHub did not supply one. */
  mergedById?: number | string | null;
};

export type MergeCardResult =
  | { offered: true; id: string; gateId: string; targetSha: string }
  | { offered: false; reason: string };

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validPid(value: unknown): value is number {
  return validTimestamp(value) && value > 0;
}

function validSha(value: unknown): value is string {
  return typeof value === "string" && deploySha.test(value);
}

function validDiscordId(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]*$/.test(value);
}

function validPath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && !value.includes("\0") && !value.split("/").includes("..");
}

function validJob(job: DeployJob, id: string) {
  if (job?.id !== id || !validDiscordId(job.channelId) || typeof job.notified !== "boolean" ||
    (job.notificationAttempted !== undefined && typeof job.notificationAttempted !== "boolean") ||
    (job.error !== undefined && typeof job.error !== "string") || !validTimestamp(job.createdAt) ||
    (job.deployRoot !== undefined && !validPath(job.deployRoot)) ||
    (job.recovery !== undefined && !validDeployRecovery(job.recovery)) ||
    !Number.isSafeInteger(job.timeoutSec) || job.timeoutSec < 30 || job.timeoutSec > 1800) return false;

  switch (job.status) {
    case "succeeded":
      return validTimestamp(job.finishedAt) && validSha(job.deployedSha) && job.deployedSha === job.targetSha &&
        validPid(job.previousPid) && validPid(job.newPid) && typeof job.ranNpmCi === "boolean";
    case "failed":
      return validTimestamp(job.finishedAt);
    case "running":
      if (!validTimestamp(job.startedAt) || !validPid(job.helperPid)) return false;
      // Running jobs still require the same rollout inputs as queued jobs.
    case "queued": {
      const url = typeof job.baseUrl === "string" ? URL.parse(job.baseUrl) : null;
      return url?.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username && !url.password &&
        url.pathname === "/" && !url.search && !url.hash && validPath(job.repoPath) && isLaunchAgentLabel(job.launchAgentLabel) &&
        (job.stdoutLog === undefined || validPath(job.stdoutLog)) && (job.stderrLog === undefined || validPath(job.stderrLog)) &&
        typeof job.preRestartTypecheck === "boolean" && validSha(job.currentSha) && validSha(job.targetSha) &&
        validDiscordId(job.requestedBy) && validDiscordId(job.confirmedBy);
    }
    default:
      return false;
  }
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function privateDirectory(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const info = lstatSync(path);
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.()) {
    throw new Error("部署状态目录必须由当前用户独占");
  }
  return path;
}

function readRecord<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; }
  catch (error) { if (!isMissing(error)) throw error; }
}

function writeRecord(path: string, value: unknown) {
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(temp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
  try { renameSync(temp, path); }
  finally { rmSync(temp, { force: true }); }
}

export function openSelfDeployState(stateDir: string) {
  const root = privateDirectory(join(stateDir, "self-deploy"));
  const jobs = privateDirectory(join(root, "jobs"));
  const pending = privateDirectory(join(root, "pending"));
  const helperLock = join(root, "helper.lock");
  const jobPath = (id: string) => join(jobs, `${id}.json`);
  const pendingPath = (id: string) => join(pending, `${id}.json`);
  const pendingRecords = (): Pending[] => {
    let names: string[];
    try { names = readdirSync(pending); }
    catch (error) { if (isMissing(error)) return []; throw error; }
    return names.sort().filter(name => /^[a-f0-9]{12}\.json$/.test(name))
      .map(name => readRecord<Pending>(pendingPath(name.slice(0, -5))))
      .filter((entry): entry is Pending => entry !== undefined && typeof entry.id === "string" && validSha(entry.targetSha));
  };
  function readJob(id: string, onInvalid?: DeployDiagnostic): DeployJob | undefined {
    try {
      const path = jobPath(id);
      if (lstatSync(path).isFile()) {
        const job = readRecord<DeployJob>(path);
        if (job === undefined) return;
        if (validJob(job, id)) return job;
      }
    } catch (error) {
      if (isMissing(error)) return;
      // Never include file contents, local paths or system error messages in diagnostics.
    }
    const diagnostic = `${corruptJobMessage} 任务 ${id}`;
    if (!onInvalid) throw new Error(diagnostic);
    onInvalid(diagnostic);
  }
  return {
    jobs(onInvalid: DeployDiagnostic = () => {}) {
      const records: DeployJob[] = [];
      for (const name of readdirSync(jobs)) {
        if (!name.endsWith(".json")) continue;
        const id = name.slice(0, -5);
        if (!jobIdPattern.test(id)) { onInvalid(corruptJobMessage); continue; }
        const job = readJob(id, onInvalid);
        if (job) records.push(job);
      }
      return records.sort((a, b) => a.createdAt - b.createdAt);
    },
    readJob,
    writeJob: (job: DeployJob) => writeRecord(jobPath(job.id), job),
    readPending: (id: string) => readRecord<Pending>(pendingPath(id)),
    readPendingByGate(gateId: string): Pending | undefined {
      return pendingRecords().find(entry => entry.origin === "merge" && entry.gate?.gateId === gateId);
    },
    pending(): Pending[] {
      return pendingRecords();
    },
    removePending(id: string) {
      try { unlinkSync(pendingPath(id)); }
      catch (error) { if (!isMissing(error)) throw error; }
    },
    writePending: (entry: Pending) => writeRecord(pendingPath(entry.id), entry),
    acquireHelper: (pid: number) => acquirePidLock(helperLock, pid),
    helperLive: () => isPidLockHeld(helperLock),
    lockJobs: () => acquirePidLock(join(root, "jobs.lock")),
  };
}

export function deployJobActive(job: DeployJob) {
  return job.status === "queued" || job.status === "running";
}

export function deployJobDeadline(job: DeployJob) {
  return job.createdAt + (job.timeoutSec + 60) * 1000;
}

export function deployRecoveryDeadline(job: DeployJob) {
  return deployJobDeadline(job) + 45_000;
}

export function deployJobTimedOut(job: DeployJob, now: number) {
  return now >= deployJobDeadline(job);
}

export function timeoutDeployJob(job: DeployJob, now: number): DeployJob {
  const error = job.recovery ? `部署等待超时，${describeDeployRecovery(job.recovery)}` : timeoutMessage;
  return { ...job, status: "failed", finishedAt: now, error, notified: false };
}

type DeployState = ReturnType<typeof openSelfDeployState>;
type SendReceipt = (channel: string, message: RenderedV2Message, options: { nonce: string }) => Promise<unknown>;
type FindReceipt = (channel: string, marker: string, since: number, signal: AbortSignal) => Promise<unknown>;
type Redact = (text: string) => string;
const redactText: Redact = value => redact(value) as string;

function safeDeployDetail(text: string, sanitizeText: Redact, maxLength: number) {
  return deployLine(redactText(sanitizeText(text)), maxLength);
}

export function createSelfDeployMonitor({ state, signal, send, find, now = Date.now, redactSecrets = redactText, knownSecrets,
  intervalMs = 3_000, onError = () => {} }: {
  state: DeployState; signal: AbortSignal; send: SendReceipt; find?: FindReceipt; now?: () => number;
  redactSecrets?: Redact; knownSecrets?: () => readonly string[] | undefined; intervalMs?: number; onError?: DeployDiagnostic;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let rerun = false;
  const clear = () => { clearTimeout(timer); timer = undefined; };
  signal.addEventListener("abort", clear, { once: true });
  const awaitingResult = (job: DeployJob, time: number) => deployJobActive(job) && (!deployJobTimedOut(job, time) ||
    (job.status === "running" && time < deployRecoveryDeadline(job) && state.helperLive()));

  const scan = async () => {
    clear();
    if (signal.aborted) return;
    if (running) { rerun = true; return; }
    running = true;
    let retry = false;
    try {
      for (let job of state.jobs(onError)) {
        if (signal.aborted) break;
        if (awaitingResult(job, now())) { retry = true; continue; }
        if (job.notified) continue;
        const unlock = state.lockJobs();
        if (!unlock) { retry = true; continue; }
        let attempted: boolean;
        try {
          const current = state.readJob(job.id, onError);
          if (!current || current.notified) continue;
          if (awaitingResult(current, now())) { retry = true; continue; }
          job = current;
          if (deployJobActive(job)) job = timeoutDeployJob(job, now());
          attempted = job.notificationAttempted === true;
          state.writeJob({ ...job, notificationAttempted: true });
        } finally { unlock(); }
        try {
          const marker = `self-deploy:${job.id}`;
          assertDiscordNonce(marker);
          const existing = attempted && await find?.(job.channelId, marker, job.finishedAt ?? job.createdAt, signal);
          if (!existing) {
            const detail = safeDeployDetail(job.error ?? "", redactSecrets, 300) ??
              (job.recovery && safeDeployDetail(`${describeDeployRecovery(job.recovery)}。`, redactSecrets, 300));
            await send(job.channelId, renderDeployReceiptCard({ id: job.id, success: job.status === "succeeded", targetSha: job.targetSha,
              previousPid: job.previousPid, newPid: job.newPid, ranNpmCi: job.ranNpmCi, detail }, knownSecrets?.()), { nonce: marker });
          }
          state.writeJob({ ...job, notificationAttempted: true, notified: true });
        } catch {
          retry = true;
          if (!signal.aborted) onError("Discord 部署回执发送失败");
        }
      }
    } catch {
      retry = true;
      if (!signal.aborted) onError("部署回执状态扫描失败");
    } finally {
      running = false;
      if (!signal.aborted && (retry || rerun)) {
        timer = setTimeout(() => void scan(), rerun ? 0 : intervalMs);
        timer.unref();
      }
      rerun = false;
    }
  };
  return { scan };
}

type Instance = ReturnType<typeof readNativeConfig>["instance"];
type Git = (cwd: string, args: string[], timeout?: number) => Promise<string>;
const git: Git = async (cwd, args, timeout) => {
  const result = await command("git", ["--no-optional-locks", "--no-replace-objects", ...args], { cwd, timeout });
  if (result.code !== 0) throw new Error("Git 预检失败，请核对本机仓库及 origin/main。");
  return result.stdout.trim();
};

async function kickstart(label: string) {
  const result = await command("/bin/launchctl", ["kickstart", `gui/${process.getuid!()}/${label}`]);
  if (result.code !== 0) throw new Error("无法启动部署 LaunchAgent，请核对加载状态。");
}

type DeployConfig = NonNullable<Instance["selfDeploy"]>;
type SelfRepository = { repository: string; channelId: string };
export type SelfDeployPolicy = {
  deploy: DeployConfig;
  guildId: string;
  channelIds: ReadonlyMap<string, string>;
  discordOperators: readonly string[];
  githubOperators: readonly string[];
  selfRepository?: SelfRepository;
};

export function createSelfDeploy({ instance, stateDir, baseUrl, signal, send, find, now = Date.now,
  gitRun = git, readRelease = readRuntimeRelease, startHelper = kickstart, randomId = () => randomBytes(6).toString("hex"),
  redactSecrets = redactText, knownSecrets, selfRepository, getPolicy, onError }: {
  instance: Instance; stateDir: string; baseUrl: string; signal: AbortSignal;
  send: SendReceipt; find?: FindReceipt; now?: () => number; gitRun?: Git;
  readRelease?: typeof readRuntimeRelease; startHelper?: (label: string) => Promise<void>;
  randomId?: () => string; redactSecrets?: Redact; knownSecrets?: () => readonly string[] | undefined;
  /** The Bot's own registered workflow; its presence enables the post-merge deployment card. */
  selfRepository?: SelfRepository; onError?: DeployDiagnostic;
  getPolicy?: () => SelfDeployPolicy | undefined;
}) {
  const current = getPolicy ?? (() => {
    const deploy = instance?.selfDeploy;
    if (!deploy) return;
    const group = instance.approverGroups[deploy.operatorGroup];
    return { deploy, guildId: instance.discord.guildId, channelIds: new Map(Object.entries(instance.discord.channelIds)),
      discordOperators: group?.discordUserIds ?? [], githubOperators: group?.githubUserIds ?? [], selfRepository };
  });
  const initial = current();
  if (!initial) return;
  if (!isLaunchAgentLabel(initial.deploy.launchAgentLabel) || !isLaunchAgentLabel(initial.deploy.helperLabel)) {
    throw new Error("部署 LaunchAgent 标签无效");
  }
  const runtime = readRelease();
  const state = openSelfDeployState(stateDir);
  const monitor = createSelfDeployMonitor({ state, signal, send, find, now, redactSecrets, knownSecrets, onError });
  const scopeOf = ({ guildId, deploy }: SelfDeployPolicy) => {
    const { allowedChannelAliases: _channels, operatorGroup: _group, ...target } = deploy;
    return createHash("sha256").update(JSON.stringify([guildId, baseUrl, target])).digest("hex");
  };
  const channelAllowed = (policy: SelfDeployPolicy, channelId: string) => !policy.deploy.allowedChannelAliases ||
    policy.deploy.allowedChannelAliases.some(alias => policy.channelIds.get(alias) === channelId);
  const allowed = (policy: SelfDeployPolicy | undefined, i: ChatInputCommandInteraction | ButtonInteraction): policy is SelfDeployPolicy =>
    !!policy && i.guildId === policy.guildId && !i.user.bot && policy.discordOperators.includes(i.user.id) && channelAllowed(policy, i.channelId);
  const webPort = Number(URL.parse(baseUrl)?.port) || 80;
  const inFlightMergeKeys = new Set<string>();
  const busy = () => {
    let corrupt = false;
    const jobs = state.jobs(message => { corrupt = true; onError?.(message); });
    if (corrupt) return corruptJobMessage;
    const job = jobs.find(entry => deployJobActive(entry) && !deployJobTimedOut(entry, now()));
    if (job) return `部署正在进行（${job.id}）。`;
    if (state.helperLive()) return `部署辅助进程仍在运行${jobs.length ? `（${jobs.at(-1)!.id}）` : ""}。`;
  };

  type Plan = { currentSha: string; targetSha: string; ahead: number; behind: number; subjects: string[] };
  // Shared by `/deploy` and the post-merge card so both resolve the same pinned target.
  async function preflight(deploy: DeployConfig): Promise<Plan | { message: string }> {
    const run = (argv: string[], timeout?: number) => gitRun(deploy.repoPath, argv, timeout);
    try {
      if (await run(["rev-parse", "--show-toplevel"]) !== deploy.repoPath) return { message: "部署路径必须是仓库根目录。" };
      if (runtime.mode === "invalid") return { message: "运行中的发布清单无效，请人工核对服务版本。" };
      const remoteMain = "refs/remotes/origin/main";
      await run(["fetch", "--no-auto-maintenance", "--no-write-fetch-head", "origin", `+refs/heads/main:${remoteMain}`], 120_000);
      const currentSha = runtime.mode === "dist" ? runtime.sha : await run(["rev-parse", "--verify", "HEAD"]);
      const targetSha = await run(["rev-parse", "--verify", `${remoteMain}^{commit}`]);
      if (!deploySha.test(currentSha) || !deploySha.test(targetSha)) throw new Error("无法解析部署提交");
      const counts = /^(\d+)\s+(\d+)$/.exec(await run(["rev-list", "--left-right", "--count", `${currentSha}...${targetSha}`]));
      if (!counts) throw new Error("无法解析提交数量");
      const ahead = Number(counts[1]);
      const behind = Number(counts[2]);
      if (ahead) return { message: "运行中的提交无法快进到 origin/main。" };
      if (!behind) return { message: `当前已是最新提交 \`${currentSha.slice(0, 7)}\`，无需部署。` };
      const subjects = (await run(["log", "-10", "--format=%h %s", `${currentSha}..${targetSha}`])).split("\n")
        .slice(0, 10).map(line => safeDeployDetail(line, redactSecrets, 140) ?? "提交说明已省略。");
      return { currentSha, targetSha, ahead, behind, subjects };
    } catch {
      return { message: "部署预检失败，请核对本机仓库、origin/main 和日志。" };
    }
  }

  function cardText(plan: Plan, deploy: DeployConfig) {
    return `当前提交 ${plan.currentSha}\n目标提交 ${plan.targetSha}\n待更新 ${plan.behind} 条提交${plan.behind > 10 ? "，列出最近 10 条" : ""}\n${plan.subjects.join("\n")}\n重启前 typecheck ${deploy.preRestartTypecheck === false ? "关闭" : "开启"}。确认有效期 5 分钟。`;
  }

  const slash = async (i: ChatInputCommandInteraction, stillCurrent = () => true) => {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const policy = current();
    if (!stillCurrent() || !allowed(policy, i)) { await i.editReply("此账号或频道无权部署。"); return; }
    const existing = busy();
    if (existing) { await i.editReply(existing); return; }
    const plan = await preflight(policy.deploy);
    if (!stillCurrent()) { await i.editReply("频道绑定或操作权限已变更。"); return; }
    if (!("behind" in plan)) { await i.editReply(plan.message); return; }
    const { currentSha, targetSha } = plan;
    const latest = current();
    const scope = scopeOf(policy);
    if (!allowed(latest, i) || scopeOf(latest) !== scope) { await i.editReply("部署权限或配置已变更，请重新预检。"); return; }
    let preview: RenderedV2Message;
    try {
      signal.throwIfAborted();
      const id = randomId();
      if (!jobIdPattern.test(id) || state.readPending(id) || state.readJob(id)) throw new Error("无法分配部署编号");
      const createdAt = now();
      preview = renderDeployPreflightCard({ ...plan, id, typecheck: latest.deploy.preRestartTypecheck !== false,
        expireUnix: (createdAt + confirmationMs) / 1000 }, knownSecrets?.());
      state.writePending({ id, currentSha, targetSha, channelId: i.channelId, requestedBy: i.user.id, createdAt, scope });
    } catch {
      await i.editReply("部署预检失败，请核对本机仓库、origin/main 和日志。");
      return;
    }
    // A lost edit response may already have made the message V2. Never retry it with content.
    await i.editReply(interactionV2Options(preview));
  };

  function mergeGateRequest(pending: Pending, policy: SelfDeployPolicy) {
    const gate = pending.gate!;
    return prepareHumanGate({
      gateId: gate.gateId, workId: `self-deploy:${pending.id}`, entry: "apply_change", kind: "approval", recognized: true,
      title: `合入 #${gate.pullRequest} 后部署确认`,
      prompt: cardText({ currentSha: pending.currentSha, targetSha: pending.targetSha, ahead: 0, behind: gate.behind, subjects: [...gate.subjects] }, policy.deploy),
      options: [{ id: "confirm", label: "确认部署" }, { id: "cancel", label: "取消" }],
      pullRequest: `https://github.com/${policy.selfRepository!.repository}/${gate.pullRequest}`,
      sha: pending.targetSha, targetRef: pending.targetSha,
      command: `rollout --apply --expected-sha ${pending.targetSha}`,
      blastRadius: `重启 LaunchAgent ${policy.deploy.launchAgentLabel}；失败自动回切并 45 秒核验。`,
      knownSecrets: knownSecrets?.() ?? [], webPort,
    });
  }

  // F4 Option A: a human merged a PR into `main`; offer the same confirmation as `/deploy`.
  async function postMerge(pr: MergedPullRequest, journal?: MergeOfferJournal): Promise<MergeCardResult> {
    const policy = current();
    if (!policy?.selfRepository || pr.repository.toLowerCase() !== policy.selfRepository.repository.toLowerCase()) {
      return { offered: false, reason: "repository_not_self" };
    }
    // Fail closed: the gate hash must cover every runtime secret before any card leaves.
    if (!knownSecrets?.()) return { offered: false, reason: "secrets_unavailable" };
    const channelId = policy.selfRepository.channelId;
    if (!channelAllowed(policy, channelId)) return { offered: false, reason: "channel_not_allowed" };
    if (pr.mergedById == null || !policy.githubOperators.includes(String(pr.mergedById))) return { offered: false, reason: "merge_actor_not_operator" };
    if (pr.baseBranch !== "main") return { offered: false, reason: "base_branch_not_main" };
    if (!deploySha.test(pr.headSha)) return { offered: false, reason: "head_sha_invalid" };
    // Claim synchronously: concurrent deliveries of the same merge must yield one card.
    const key = `${pr.repository.toLowerCase()}#${pr.number}`;
    if (inFlightMergeKeys.has(key)) return { offered: false, reason: "already_pending" };
    inFlightMergeKeys.add(key);
    try { return await offerMerged(pr, policy, journal); } finally { inFlightMergeKeys.delete(key); }
  }

  async function offerMerged(pr: MergedPullRequest, policy: SelfDeployPolicy, journal?: MergeOfferJournal): Promise<MergeCardResult> {
    const channelId = policy.selfRepository!.channelId;
    const scope = scopeOf(policy);
    const existing = busy();
    if (existing) return { offered: false, reason: "busy" };
    const previous = state.pending().find(entry => entry.origin === "merge" && entry.gate?.pullRequest === String(pr.number) && entry.scope === scope);
    if (previous?.gate) {
      if (!previous.gate.deliveryPending) {
        journalMergeOffer(previous, journal);
        return { offered: false, reason: "already_offered" };
      }
      if (previous.channelId === channelId && now() < previous.createdAt + confirmationMs) return sendMergeCard(previous, policy, journal);
      state.removePending(previous.id);
    }
    const plan = await preflight(policy.deploy);
    if (!("behind" in plan)) return { offered: false, reason: "not_deployable" };
    let contained: boolean;
    try { contained = await gitRun(policy.deploy.repoPath, ["rev-list", "--count", `${plan.targetSha}..${pr.headSha}`]) === "0"; }
    catch { return { offered: false, reason: "not_deployable" }; }
    const target = validateRolloutTarget({ expectedSha: plan.targetSha, mainSha: plan.targetSha, mergedHeadContained: contained });
    if (!target.ok) return { offered: false, reason: target.reason };
    const latest = current();
    if (!latest || scopeOf(latest) !== scope || latest.selfRepository?.channelId !== channelId ||
      latest.selfRepository.repository !== policy.selfRepository!.repository || !channelAllowed(latest, channelId) ||
      !latest.githubOperators.includes(String(pr.mergedById))) return { offered: false, reason: "policy_changed" };
    signal.throwIfAborted();
    const id = randomId();
    if (!jobIdPattern.test(id) || state.readPending(id) || state.readJob(id)) throw new Error("无法分配部署编号");
    const gateId = mergeGateId(id);
    const pending: Pending = { id, currentSha: plan.currentSha, targetSha: plan.targetSha, channelId, requestedBy: `github:${pr.mergedById}`,
      createdAt: now(), scope, origin: "merge", gate: { gateId, payloadHash: "", behind: plan.behind, subjects: plan.subjects,
        pullRequest: String(pr.number), deliveryPending: true } };
    return sendMergeCard(pending, latest, journal);
  }

  function mergeNonce(id: string) {
    const nonce = createHash("sha256").update(`self-deploy-merge:${id}`).digest("hex").slice(0, 24);
    assertDiscordNonce(nonce);
    return nonce;
  }

  function journalMergeOffer(pending: Pending, journal?: MergeOfferJournal) {
    const gate = pending.gate!;
    journal?.({ gateId: gate.gateId, targetSha: pending.targetSha, channelId: pending.channelId,
      nonce: gate.nonce ?? mergeNonce(pending.id), sent: !gate.deliveryPending, messageId: gate.messageId });
  }

  async function sendMergeCard(pending: Pending, policy: SelfDeployPolicy, journal?: MergeOfferJournal): Promise<MergeCardResult> {
    const { id, channelId } = pending;
    const gate = pending.gate!;
    const prepared = mergeGateRequest(pending, policy);
    gate.payloadHash = prepared.request.payload.payloadHash;
    const nonce = gate.nonce ??= mergeNonce(id);
    assertDiscordNonce(nonce);
    state.writePending(pending);
    journalMergeOffer(pending, journal);
    try {
      const posted = await send(channelId, renderHumanGatePayload(prepared), { nonce });
      if (typeof posted === "string") gate.messageId = posted;
      else if (posted && typeof posted === "object" && "id" in posted && typeof posted.id === "string") gate.messageId = posted.id;
      delete gate.deliveryPending;
      state.writePending(pending);
    } catch (error) {
      if (!signal.aborted) onError?.("合入后部署确认卡发送失败");
      throw error;
    }
    journalMergeOffer(pending, journal);
    return { offered: true, id, gateId: gate.gateId, targetSha: pending.targetSha };
  }

  // Merge gates this process settled, so a repeated click on its own card is answered, not passed through.
  const settledMergeGates = new Map<string, "expired" | "cancelled" | "confirmed">();
  const settleMergeGate = (record: Pending, outcome: "expired" | "cancelled" | "confirmed") => {
    if (!record.gate) return;
    settledMergeGates.delete(record.gate.gateId);
    settledMergeGates.set(record.gate.gateId, outcome);
    if (settledMergeGates.size > 256) settledMergeGates.delete(settledMergeGates.keys().next().value!);
  };
  const inFlightGateClaims = new Set<string>();
  const ephemeral = async (i: ButtonInteraction, content: string) => {
    await i.reply({ content, flags: MessageFlags.Ephemeral });
  };

  const button = async (i: ButtonInteraction, stillCurrent = () => true): Promise<boolean> => {
    // Only self-deploy cards are handled here; other HumanGate buttons pass through untouched.
    const customId = typeof i.customId === "string" ? i.customId : "";
    const merge = mergeButtonPattern.exec(customId);
    const own = buttonPattern.exec(customId);
    const gateId = merge?.[0] === customId ? merge[1] : undefined;
    const claimKey = gateId ?? (own?.[0] === customId ? own[2] : undefined);
    if (!claimKey) {
      if (!customId.startsWith("self-deploy:")) return false;
      await ephemeral(i, "部署确认无效。");
      return true;
    }
    // A concurrent click can arrive after the atomic claim has consumed the pending record.
    if (inFlightGateClaims.has(claimKey)) { await ephemeral(i, "部署确认正在处理，请稍候。"); return true; }
    const found = gateId ? state.readPendingByGate(gateId) : undefined;
    if (gateId && !found) {
      const settled = settledMergeGates.get(gateId);
      if (settled === "expired") { await ephemeral(i, "部署确认已过期，请重新预检。"); return true; }
      if (settled) { await ephemeral(i, "部署确认已使用或已取消。"); return true; }
      return false;
    }
    // Claim synchronously: two clicks on one card must never both settle it.
    inFlightGateClaims.add(claimKey);
    try {
      const respond = (content: string) => i.reply({ content, flags: MessageFlags.Ephemeral });
      const policy = current();
      if (!stillCurrent() || !allowed(policy, i)) { await respond("此账号或频道无权部署。"); return true; }
      const scope = scopeOf(policy);
      if (gateId && found) {
        if (found.gate!.deliveryPending) { await respond("部署确认卡仍待送达确认，请稍后重试。"); return true; }
        if (found.scope !== scope || found.channelId !== i.channelId || policy.selfRepository?.channelId !== i.channelId ||
          !policy.githubOperators.includes(found.requestedBy.replace(/^github:/, ""))) {
          await respond("部署确认无效或权限已变更。"); return true;
        }
        const prepared = mergeGateRequest(found, policy);
        let reply;
        try {
          reply = validateHumanGateReply(prepared.request, { gateId: found.gate!.gateId, payloadHash: found.gate!.payloadHash, actorId: i.user.id,
            sha: found.targetSha, optionId: merge![2], inputText: null }, [...policy.discordOperators], { bot: i.user.bot });
        } catch { await respond("部署确认无效或已使用。"); return true; }
        state.removePending(found.id);
        await confirm({ ...found, requestedBy: i.user.id }, reply.optionId === "cancel" ? "cancel" : "confirm", i, policy.deploy, stillCurrent, found.requestedBy.slice("github:".length));
        return true;
      }
      const [, action, id] = own!;
      const record = state.readPending(id);
      if (!record || record.origin === "merge" || record.scope !== scope || record.channelId !== i.channelId || record.requestedBy !== i.user.id) {
        await respond("部署确认无效或已使用。"); return true;
      }
      state.removePending(id);
      await confirm(record, action as "confirm" | "cancel", i, policy.deploy, stillCurrent);
      return true;
    } finally { inFlightGateClaims.delete(claimKey); }
  };

  async function confirm(record: Pending, action: "confirm" | "cancel", i: ButtonInteraction, deploy: DeployConfig, stillCurrent: () => boolean, mergedBy?: string) {
    const respond = (content: string) => i.reply({ content, flags: MessageFlags.Ephemeral });
    const latest = current();
    if (!stillCurrent() || !allowed(latest, i) || record.scope !== scopeOf(latest) || (mergedBy !== undefined && !latest.githubOperators.includes(mergedBy))) {
      await respond("部署权限或配置已变更，请重新预检。"); return;
    }
    const id = record.id;
    const { scope: _scope, gate: _gate, origin: _origin, ...pending } = record;
    if (now() >= pending.createdAt + confirmationMs) {
      settleMergeGate(record, "expired");
      await respond("部署确认已过期，请重新预检。"); return;
    }
    const update = (status: "queued" | "failed" | "cancelled", error?: string) => interactionV2Options(renderDeployUpdateCard({
      id, status, targetSha: record.targetSha, gateId: record.gate?.gateId, error }, knownSecrets?.()));
    if (action === "cancel") { settleMergeGate(record, "cancelled"); await i.update(update("cancelled")); return; }
    settleMergeGate(record, "confirmed");
    signal.throwIfAborted();
    const unlock = state.lockJobs();
    if (!unlock) { await respond("部署状态正在更新，请重新预检。"); return; }
    let job: DeployJob | undefined;
    let existing: string | undefined;
    try {
      existing = busy();
      if (!existing) {
        job = { ...pending, status: "queued", notified: false, baseUrl, repoPath: deploy.repoPath, deployRoot: deploy.deployRoot,
          launchAgentLabel: deploy.launchAgentLabel, stdoutLog: deploy.stdoutLog, stderrLog: deploy.stderrLog,
          preRestartTypecheck: deploy.preRestartTypecheck ?? true, confirmedBy: i.user.id, createdAt: now(),
          timeoutSec: deploy.timeoutSec ?? 300 };
        state.writeJob(job);
      }
    } finally { unlock(); }
    if (!job) { await respond(existing!); return; }
    // Once the job is durable, trigger the helper even if Discord fails to acknowledge the button.
    const acknowledged = i.deferUpdate().then(() => true, () => false);
    let failure: string | undefined;
    try { await startHelper(deploy.helperLabel); }
    catch {
      const error = "无法启动部署 LaunchAgent，请核对加载状态。";
      const release = state.lockJobs();
      if (release) {
        try {
          if (state.readJob(id)?.status === "queued") {
            state.writeJob({ ...job, status: "failed", error, finishedAt: now(), notified: false });
            failure = error;
          }
        } finally { release(); }
      }
    }
    void monitor.scan();
    const deferred = await acknowledged;
    if (!stillCurrent()) return;
    if (deferred) await i.editReply(update(failure ? "failed" : "queued", failure));
    else await respond(failure ?? `部署 ${id} 已入队执行。`);
  }

  return { slash, button, postMerge, monitor };
}
