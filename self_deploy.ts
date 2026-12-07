import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ButtonInteraction, ChatInputCommandInteraction, RESTPostAPIChannelMessageJSONBody } from "discord.js";
import type { readNativeConfig } from "./native_config.ts";
import { guardHumanText, truncateStructuredMarkdown } from "./human_text_guard.ts";
import { readRuntimeRelease, releaseIdPattern } from "./runtime_release.ts";
import { acquirePidLock, isPidLockHeld } from "./pid_lock.ts";
// @ts-expect-error The standalone rollout CLI uses native ESM JavaScript.
import { command, isLaunchAgentLabel, redact } from "./.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";

const jobIdPattern = /^[a-f0-9]{12}$/;
export const deploySha = /^[a-f0-9]{40}$/;
const buttonPattern = /^self-deploy:(confirm|cancel):([a-f0-9]{12})$/;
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

type Pending = Pick<DeployJob, "id" | "currentSha" | "targetSha" | "requestedBy" | "channelId" | "createdAt"> & { scope: string };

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
type SendReceipt = (channel: string, body: RESTPostAPIChannelMessageJSONBody, signal: AbortSignal) => Promise<unknown>;
type FindReceipt = (channel: string, marker: string, since: number, signal: AbortSignal) => Promise<unknown>;
type Redact = (text: string) => string;
const redactText: Redact = value => redact(value) as string;

function safeDeployDetail(text: string, sanitizeText: Redact, maxLength: number) {
  const result = guardHumanText(text, {
    surface: "deployment", allowedUrls: [], sanitizeText: value => redactText(sanitizeText(value)), maxLength,
  });
  return result.ok ? result.text : undefined;
}

export function createSelfDeployMonitor({ state, signal, send, find, now = Date.now, redactSecrets = redactText,
  intervalMs = 3_000, onError = () => {} }: {
  state: DeployState; signal: AbortSignal; send: SendReceipt; find?: FindReceipt; now?: () => number;
  redactSecrets?: Redact; intervalMs?: number; onError?: DeployDiagnostic;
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
          const existing = attempted && await find?.(job.channelId, marker, job.finishedAt ?? job.createdAt, signal);
          if (!existing) {
            const outcome = job.status === "succeeded"
              ? `部署成功，提交 ${job.deployedSha}，PID ${job.previousPid} → ${job.newPid}，${job.ranNpmCi ? "已运行" : "跳过"} npm ci。`
              : `部署失败，${safeDeployDetail(job.error ?? "", redactSecrets, 300) ??
                (job.recovery && safeDeployDetail(`${describeDeployRecovery(job.recovery)}。`, redactSecrets, 300)) ??
                "请检查 LaunchAgent 与本机日志。"}`;
            await send(job.channelId, { content: `${outcome}\n-# ${marker}`, allowed_mentions: { parse: [] },
              nonce: marker, enforce_nonce: true }, signal);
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

export function createSelfDeploy({ instance, stateDir, baseUrl, signal, send, find, now = Date.now,
  gitRun = git, readRelease = readRuntimeRelease, startHelper = kickstart, randomId = () => randomBytes(6).toString("hex"),
  redactSecrets = redactText, onError }: {
  instance: Instance; stateDir: string; baseUrl: string; signal: AbortSignal;
  send: SendReceipt; find?: FindReceipt; now?: () => number; gitRun?: Git;
  readRelease?: typeof readRuntimeRelease; startHelper?: (label: string) => Promise<void>;
  randomId?: () => string; redactSecrets?: Redact; onError?: DeployDiagnostic;
}) {
  const config = instance.selfDeploy;
  if (!config) return;
  const runtime = readRelease();
  if (!isLaunchAgentLabel(config.launchAgentLabel) || !isLaunchAgentLabel(config.helperLabel)) {
    throw new Error("部署 LaunchAgent 标签无效");
  }
  const operators = new Set(instance.approverGroups[config.operatorGroup]?.discordUserIds);
  const channels = config.allowedChannelAliases?.map(alias => instance.discord.channelIds[alias]);
  const scope = createHash("sha256").update(JSON.stringify([instance.discord.guildId, baseUrl, config])).digest("hex");
  const state = openSelfDeployState(stateDir);
  const monitor = createSelfDeployMonitor({ state, signal, send, find, now, redactSecrets, onError });
  const allowed = (i: ChatInputCommandInteraction | ButtonInteraction) => i.guildId === instance.discord.guildId
    && !i.user.bot && operators.has(i.user.id) && (!channels || channels.includes(i.channelId));
  const busy = () => {
    let corrupt = false;
    const jobs = state.jobs(message => { corrupt = true; onError?.(message); });
    if (corrupt) return corruptJobMessage;
    const job = jobs.find(entry => deployJobActive(entry) && !deployJobTimedOut(entry, now()));
    if (job) return `部署正在进行（${job.id}）。`;
    if (state.helperLive()) return `部署辅助进程仍在运行${jobs.length ? `（${jobs.at(-1)!.id}）` : ""}。`;
  };

  const slash = async (i: ChatInputCommandInteraction) => {
    const { MessageFlags, ComponentType, ButtonStyle, escapeMarkdown } = await import("discord.js");
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    if (!allowed(i)) { await i.editReply("此账号或频道无权部署。"); return; }
    const existing = busy();
    if (existing) { await i.editReply(existing); return; }
    const run = (argv: string[], timeout?: number) => gitRun(config.repoPath, argv, timeout);
    try {
      if (await run(["rev-parse", "--show-toplevel"]) !== config.repoPath) {
        await i.editReply("部署路径必须是仓库根目录。"); return;
      }
      if (runtime.mode === "invalid") {
        await i.editReply("运行中的发布清单无效，请人工核对服务版本。"); return;
      }
      const remoteMain = "refs/remotes/origin/main";
      await run(["fetch", "--no-auto-maintenance", "--no-write-fetch-head", "origin", `+refs/heads/main:${remoteMain}`], 120_000);
      const currentSha = runtime.mode === "dist" ? runtime.sha : await run(["rev-parse", "--verify", "HEAD"]);
      const targetSha = await run(["rev-parse", "--verify", `${remoteMain}^{commit}`]);
      if (!deploySha.test(currentSha) || !deploySha.test(targetSha)) throw new Error("无法解析部署提交");
      const range = `${currentSha}...${targetSha}`;
      const counts = /^(\d+)\s+(\d+)$/.exec(await run(["rev-list", "--left-right", "--count", range]));
      if (!counts) throw new Error("无法解析提交数量");
      const ahead = Number(counts[1]);
      const behind = Number(counts[2]);
      if (ahead) { await i.editReply("运行中的提交无法快进到 origin/main。"); return; }
      if (!behind) { await i.editReply(`当前已是最新提交 ${currentSha}，无需部署。`); return; }
      const subjects = (await run(["log", "-10", "--format=%h %s", `${currentSha}..${targetSha}`])).split("\n")
        .slice(0, 10).map(line => truncateStructuredMarkdown(escapeMarkdown(safeDeployDetail(line, redactSecrets, 140) ?? "提交说明已省略。"), 140, "…"));
      signal.throwIfAborted();
      const id = randomId();
      if (!jobIdPattern.test(id) || state.readPending(id) || state.readJob(id)) throw new Error("无法分配部署编号");
      state.writePending({ id, currentSha, targetSha, channelId: i.channelId, requestedBy: i.user.id, createdAt: now(), scope });
      await i.editReply({
        content: `当前提交 ${currentSha}\n目标提交 ${targetSha}\n待更新 ${behind} 条提交${behind > 10 ? "，列出最近 10 条" : ""}\n${subjects.join("\n")}\n重启前 typecheck ${config.preRestartTypecheck === false ? "关闭" : "开启"}。确认有效期 5 分钟。`,
        allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds,
        components: [{ type: ComponentType.ActionRow, components: [
          { type: ComponentType.Button, custom_id: `self-deploy:confirm:${id}`, style: ButtonStyle.Danger, label: "确认部署" },
          { type: ComponentType.Button, custom_id: `self-deploy:cancel:${id}`, style: ButtonStyle.Secondary, label: "取消" },
        ] }],
      });
    } catch {
      await i.editReply("部署预检失败，请核对本机仓库、origin/main 和日志。");
    }
  };

  const button = async (i: ButtonInteraction) => {
    const { MessageFlags } = await import("discord.js");
    const match = buttonPattern.exec(i.customId);
    const respond = (content: string) => i.reply({ content, flags: MessageFlags.Ephemeral });
    if (!allowed(i)) { await respond("此账号或频道无权部署。"); return; }
    if (!match || match[0] !== i.customId) { await respond("部署确认无效。"); return; }
    const [, action, id] = match;
    const record = state.readPending(id);
    if (!record || record.scope !== scope || record.channelId !== i.channelId || record.requestedBy !== i.user.id) {
      await respond("部署确认无效或已使用。"); return;
    }
    state.removePending(id);
    const { scope: _scope, ...pending } = record;
    if (now() >= pending.createdAt + confirmationMs) { await respond("部署确认已过期，请重新预检。"); return; }
    if (action === "cancel") { await i.update({ content: "已取消部署。", components: [] }); return; }
    signal.throwIfAborted();
    const unlock = state.lockJobs();
    if (!unlock) { await respond("部署状态正在更新，请重新预检。"); return; }
    let job: DeployJob | undefined;
    let existing: string | undefined;
    try {
      existing = busy();
      if (!existing) {
        job = { ...pending, status: "queued", notified: false, baseUrl, repoPath: config.repoPath, deployRoot: config.deployRoot,
          launchAgentLabel: config.launchAgentLabel, stdoutLog: config.stdoutLog, stderrLog: config.stderrLog,
          preRestartTypecheck: config.preRestartTypecheck ?? true, confirmedBy: i.user.id, createdAt: now(),
          timeoutSec: config.timeoutSec ?? 300 };
        state.writeJob(job);
      }
    } finally { unlock(); }
    if (!job) { await respond(existing!); return; }
    // Once the job is durable, trigger the helper even if Discord fails to acknowledge the button.
    const acknowledged = i.deferUpdate().then(() => true, () => false);
    let content = `部署 ${id} 已入队执行。`;
    try { await startHelper(config.helperLabel); }
    catch {
      const error = "无法启动部署 LaunchAgent，请核对加载状态。";
      const release = state.lockJobs();
      if (release) {
        try {
          if (state.readJob(id)?.status === "queued") {
            state.writeJob({ ...job, status: "failed", error, finishedAt: now(), notified: false });
            content = error;
          }
        } finally { release(); }
      }
    }
    void monitor.scan();
    if (await acknowledged) await i.editReply({ content, components: [] });
    else await respond(content);
  };

  return { slash, button, monitor };
}
