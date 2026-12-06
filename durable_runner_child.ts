import { spawn } from "node:child_process";
import { piSessionFile, piSessionUnrecoverableExit } from "./durable_runner.ts";
import { randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { stripGitRoutingEnv } from "./durable_worktree.ts";

// This local handoff keeps the capability out of hc command arguments and terminal metadata.
const file = process.argv[2];
const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
const stat = fstatSync(fd);
let input;
try {
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.() || stat.nlink !== 1) {
    throw new Error("unsafe_runner_handoff");
  }
  input = JSON.parse(readFileSync(fd, "utf8")) as {
    token: string; callbackUrl: string; heartbeatSeconds: number; transactionId: string; sessionId: string;
    generation: number; role: string; directory: string; piSession: string; workspace: string; resume: boolean; skill: string;
    repoRoot: string; baseBranch?: string; trustProjectResources?: boolean; input: object;
    ghProfile: string; secretNames: string[]; model?: string; piBin?: string; path?: string;
  };
  unlinkSync(file);
} finally { closeSync(fd); }

const terminal = process.env.HC_TERMINAL_ID;
if (terminal && /^[a-z0-9][a-z0-9_-]*$/i.test(terminal)) {
  const receipt = `${file}.receipt`;
  const temporary = `${receipt}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ terminal, workspace: input.workspace,
      transactionId: input.transactionId, generation: input.generation }), { mode: 0o600, flag: "wx" });
    renameSync(temporary, receipt);
  } catch {
    try { unlinkSync(temporary); } catch { /* Receipt publication is best effort. */ }
  }
}

const { token, callbackUrl, heartbeatSeconds, transactionId, sessionId, generation, role, directory, piSession, resume, skill } = input;
const env: NodeJS.ProcessEnv = { ...process.env, DURABLE_CALLBACK_TOKEN: token, DURABLE_CALLBACK_URL: callbackUrl,
  DURABLE_TRANSACTION_ID: transactionId, DURABLE_SESSION_ID: sessionId, DURABLE_GENERATION: String(generation),
  DURABLE_ROLE: role, PI_GH_IDENTITY: input.ghProfile, PATH: input.path ?? process.env.PATH };
stripGitRoutingEnv(env);
// Pi selects its Git identity from the transaction profile after spawn.
for (const name of ["DISCORD_BOT_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN",
  "GH_CONFIG_DIR", "PI_GH_AUTH_EVIDENCE", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE",
  "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_DATE", ...input.secretNames]) delete env[name];
if (resume && !piSessionFile(directory, piSession, input.workspace)) {
  console.error("durable_pi_session_unrecoverable");
  process.exit(piSessionUnrecoverableExit);
}
const args = ["--session-dir", directory, resume ? "--session" : "--session-id", piSession, "--skill", skill];
if (input.model !== undefined) args.push("--model", input.model);
const trustProjectResources = input.trustProjectResources === true && role === "execution" &&
  basename(dirname(input.workspace)) !== ".durable-worktrees";
if (!trustProjectResources) args.push("--no-approve");
const prompt = readFileSync(new URL("./prompts/durable-dispatch.md", import.meta.url), "utf8").trim();
function readSkillName() {
  let markdown;
  try { markdown = readFileSync(skill, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const header = /^---\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(markdown);
  if (!header || header.index !== 0) return;
  const names = header[1].split(/\r?\n/).filter((line) => /^name[ \t]*:/.test(line));
  if (names.length === 1) return /^name:[ \t]*([a-z0-9][a-z0-9-]{0,63})[ \t]*$/.exec(names[0])?.[1];
}
const skillName = resume ? undefined : readSkillName();
const dispatch = { ...input.input, entrySkill: skill, repoRoot: input.repoRoot, baseBranch: input.baseBranch, resumed: resume };
args.push("--", `${skillName ? `/skill:${skillName} ` : ""}${prompt}\n\n${JSON.stringify(dispatch, null, 2).replaceAll("<", "\\u003c")}`);
const worker = spawn(input.piBin ?? "pi", args, { stdio: "inherit", env });
const stop = new AbortController();
const configuredGrace = Number(process.env.DURABLE_EXIT_GRACE_MS);
const graceMs = Number.isInteger(configuredGrace) && configuredGrace > 0 && configuredGrace <= 2_147_483_647 ? configuredGrace : 5_000;
let inFlight = false;
let cleanShutdown = false;
let graceTimer: NodeJS.Timeout | undefined;

function stopHeartbeat() {
  clearInterval(timer);
  stop.abort();
}

function shutdown() {
  if (stop.signal.aborted || worker.exitCode !== null || worker.signalCode !== null) return;
  cleanShutdown = true;
  stopHeartbeat();
  worker.kill("SIGTERM");
  graceTimer = setTimeout(() => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
  }, graceMs).unref();
}

async function heartbeat() {
  if (inFlight) return;
  inFlight = true;
  try {
    const response = await fetch(`${callbackUrl}/v1/callbacks/heartbeat`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ transactionId, sessionId, generation, role, requestId: randomUUID() }),
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5_000)]),
    });
    if (response.status === 409) {
      shutdown();
      await response.body?.cancel();
      return;
    }
    if (response.status !== 200 && response.status !== 401) {
      await response.body?.cancel();
      return;
    }
    const body = await response.json();
    if (response.status === 200 ? body?.directive === "shutdown" || body?.status === "completed" : body?.error === "invalid_capability") shutdown();
  } catch { /* A failed or malformed heartbeat does not end a worker session. */ }
  finally { inFlight = false; }
}

const timer = setInterval(() => { void heartbeat(); }, heartbeatSeconds * 1000);
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
  process.on(signal, shutdown);
}
worker.once("error", (error: NodeJS.ErrnoException) => {
  console.error("durable_pi_spawn_failed", error.code);
  process.exitCode = error.code === "ENOENT" ? 127 : 1;
  stopHeartbeat();
});
worker.once("exit", (code) => {
  clearTimeout(graceTimer);
  process.exitCode = cleanShutdown ? 0 : code ?? 1;
  stopHeartbeat();
});
