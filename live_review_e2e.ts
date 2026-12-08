import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseWorkflowConfigV2 } from "./native_config.ts";
import { acquirePidLock } from "./pid_lock.ts";
import { inspectOnboardingCandidate, readOnboardingWorkflow, runIsolatedWorkflowOnboarding } from "./workflow_onboarding_runner.ts";

const exec = promisify(execFile);
const prompts = {
  review: "Identify the repository's review criteria from AGENTS.md.",
  consult: "Identify the repository's source of truth for project instructions from AGENTS.md.",
  exec: "Identify the prerequisite for beginning implementation from AGENTS.md.",
  "issue-create": "Identify the instructions for drafting an issue from AGENTS.md.",
};
export class LiveVerificationError extends Error {}

type Scenario = keyof typeof prompts;

type Options = {
  workflowPath: string;
  targetRepo?: string;
  targetRef?: string;
  model: string;
  timeoutSeconds: number;
  signal?: AbortSignal;
  lockPath?: string;
};

/** Run Pi on the committed repository instructions with an isolated configuration and all tools disabled. */
export async function runLiveScenario(scenario: Scenario, options: Options) {
  const { workflowPath, targetRepo, targetRef, model, timeoutSeconds, signal, lockPath } = options;
  const parent = tmpdir();
  const unlock = acquirePidLock(lockPath ?? join(parent, ".e2e-live.lock"), process.pid);
  if (!unlock) throw new Error("another live E2E scenario holds the lock");
  try {
    const workflowText = readOnboardingWorkflow(workflowPath);
    const workflow = parseWorkflowConfigV2(workflowText);
    const candidate = await inspectOnboardingCandidate(workflow, { targetRepo, targetRef });
    const root = mkdtempSync(join(parent, "w6-live-"));
    try {
      const repository = join(root, "repository");
      const agent = join(root, "agent");
      mkdirSync(repository);
      mkdirSync(agent);
      writeFileSync(join(repository, "AGENTS.md"), candidate.instructions, { mode: 0o600 });
      const modelId = model.slice("magpie/".length);
      const baseUrl = "http://127.0.0.1:3425/v1";
      writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { magpie: {
        baseUrl, apiKey: "magpie", api: "openai-completions", models: [{ id: modelId, name: modelId, input: ["text"],
          contextWindow: 128_000, maxTokens: 4096 }],
      } } }), { mode: 0o600 });
      const probe = "W6_ONBOARDING_CHECK";
      const running = exec("pi", ["--model", model, "--print", "--offline", "--no-tools", "--no-extensions", "--no-mcp",
        "--no-session", `${prompts[scenario]} Respond with ${probe} and one short sentence.`], {
        cwd: repository, timeout: timeoutSeconds * 1000, maxBuffer: 64 * 1024, signal,
        env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, PI_CODING_AGENT_DIR: agent, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      });
      running.child.stdin?.end();
      const { stdout } = await running.catch(error => { throw new LiveVerificationError(`Pi CLI probe failed (${typeof error.code === "number" ? error.code : error.killed ? "timeout" : "start error"})`); });
      if (!stdout.includes(probe)) throw new LiveVerificationError("Pi did not return the onboarding check marker");
      const proof = await runIsolatedWorkflowOnboarding({ workflowPath, repoRoot: candidate.repo, committedInstructions: candidate.instructions, model, timeoutSeconds }).catch(error => {
        const reason = error instanceof Error && error.message === "onboarding_wait_timeout" ? "timed out" : "did not satisfy the work assertions";
        throw new LiveVerificationError(`Pi Durable onboarding ${reason}`);
      });
      return { scenario, model, revision: candidate.revision, agentsBytes: candidate.agentsBytes, pi: true, ...proof };
    } finally { rmSync(root, { recursive: true, force: true }); }
  } finally { unlock(); }
}
