#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { command, redact, rollout, VerificationError } from "../.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";
import { deployJobDeadline, deployJobTimedOut, deployRecoveryDeadline, deploySha, describeDeployRecovery, openSelfDeployState,
  timeoutDeployJob, validDeployRecovery } from "../self_deploy.ts";

async function withJobsLock(state, fn) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const unlock = state.lockJobs();
    if (unlock) {
      try { return fn(); }
      finally { unlock(); }
    }
    await sleep(25);
  }
  throw new Error("could not acquire deployment jobs lock");
}

export async function runSelfDeployHelper({ stateDir, runRollout, now = Date.now, pid = process.pid,
  env = process.env, exec = command, fetcher = fetch, onError = message => console.error(message) } = {}) {
  stateDir ??= env.DISCORD_BOT_STATE_DIR;
  if (typeof stateDir !== "string" || !isAbsolute(stateDir)) throw new Error("an absolute deployment state directory is required");
  const state = openSelfDeployState(stateDir);
  const release = state.acquireHelper(pid);
  if (!release) return;
  try {
    const job = await withJobsLock(state, () => {
      let corrupt = false;
      const jobs = state.jobs(message => { corrupt = true; onError(message); });
      // A damaged record could represent an active deployment. Preserve it for operator review.
      if (corrupt) return;
      for (const queued of jobs) {
        if (queued.status !== "queued") continue;
        const startedAt = now();
        if (deployJobTimedOut(queued, startedAt)) {
          state.writeJob(timeoutDeployJob(queued, startedAt));
          continue;
        }
        const running = { ...queued, status: "running", startedAt, helperPid: pid };
        state.writeJob(running);
        return running;
      }
    });
    if (!job) return;

    let outcome;
    let recovered = false;
    try {
      if (!deploySha.test(job.targetSha)) throw new VerificationError("invalid confirmed target SHA");
      const run = runRollout ?? (options => {
        if (realpathSync(options.repoRoot) !== options.repoRoot) throw new VerificationError("deployment checkout path changed");
        const keys = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR"];
        const runtimeEnv = Object.fromEntries(keys.filter(key => env[key] !== undefined).map(key => [key, env[key]]));
        const remaining = recovery => {
          const ms = (recovery ? deployRecoveryDeadline(job) : deployJobDeadline(job)) - now();
          if (ms <= 0) throw new VerificationError(recovery ? "deployment recovery deadline exceeded" : "deployment deadline exceeded");
          return ms;
        };
        return rollout({ ...options, fetcher,
          exec: (file, args, opts = {}) => exec(file, args, { ...opts, env: runtimeEnv,
            timeout: Math.min(opts.timeout ?? 10_000, remaining(opts.recovery === true)) }),
          wait: (ms, opts) => sleep(Math.min(ms, remaining(opts?.recovery === true))),
        });
      });
      const result = await run({ apply: true, baseUrl: job.baseUrl, label: job.launchAgentLabel,
        repoRoot: job.repoPath, deployRoot: job.deployRoot, stdoutLog: job.stdoutLog, stderrLog: job.stderrLog,
        verifyTypecheck: job.preRestartTypecheck, expectedTargetSha: job.targetSha, expectedCurrentSha: job.currentSha,
        async onRecoveryUpdate(update) {
          if (!validDeployRecovery(update)) return;
          await withJobsLock(state, () => {
            const current = state.readJob(job.id);
            if (current?.status !== "running" || current.helperPid !== pid) return;
            const recovery = { autoRolledBack: true, restoredRelease: update.restoredRelease, rollbackHealthy: update.rollbackHealthy };
            state.writeJob({ ...current, recovery });
          });
        } });
      const deployedSha = result.health?.deploy?.sha;
      const runtime = result.health?.runtime;
      if (result.applied !== true || result.health?.healthy !== true || deployedSha !== job.targetSha ||
        (runtime?.mode === "dist" && runtime.sha !== job.targetSha)) {
        throw new VerificationError("rollout did not verify the confirmed commit and service health");
      }
      outcome = { status: "succeeded", deployedSha, previousPid: result.previousPid,
        newPid: result.health.launchAgent.pid, ranNpmCi: result.ranNpmCi };
    } catch (error) {
      const diagnostic = error instanceof VerificationError ? error.diagnostic : undefined;
      recovered = validDeployRecovery(diagnostic);
      const recovery = recovered ? `${describeDeployRecovery(diagnostic)}。` : "";
      outcome = { status: "failed", error: error instanceof VerificationError
        ? redact(recovery + error.message).replace(/\s+/g, " ").slice(0, 300)
        : "部署执行失败，请人工核对 LaunchAgent 状态与日志" };
    }
    return await withJobsLock(state, () => {
      const current = state.readJob(job.id);
      if (current?.status !== "running" || current.helperPid !== pid) return current;
      const finishedAt = now();
      const result = !recovered && deployJobTimedOut(current, finishedAt) ? timeoutDeployJob(current, finishedAt)
        : { ...current, ...outcome, finishedAt, notified: false };
      state.writeJob(result);
      return result;
    });
  } finally { release(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== "--state-dir")) {
    console.error("usage: node scripts/self_deploy_helper.mjs [--state-dir <absolute-path>]");
    process.exitCode = 2;
  } else {
    try { await runSelfDeployHelper({ stateDir: args[1] }); }
    catch { console.error("Self-deploy helper could not process deployment state"); process.exitCode = 1; }
  }
}
