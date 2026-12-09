import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import { DatabaseSync } from "node:sqlite";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { committedConversationEntries, DurableStore, projectV2Facts as projectCommittedV2Facts } from "./durable_store.ts";
import { createDialogueService } from "./discord_dialogue.ts";
import { EventBus } from "./event_bus.ts";
import type { SequencedEvent } from "./event_relay.ts";
import { parseWorkflowConfigV2, readNativeConfig, type NativeConfig, type WorkflowV2 } from "./native_config.ts";
import { configureBotModels } from "./bot_models.ts";
import { v2WorkReposByChannel } from "./bot_settings.ts";
import { openProjectAgent } from "./project_agent.ts";
import { loadProjectPrompts } from "./project_prompts.ts";
import { readRepoInstructionContext } from "./repo_context.ts";
import { createControlledGitHubWritePort, createLiveGitHubApplyRevalidator, createV2ObjectReader, openSemanticToolHost, registerSemanticExtensions,
  type SemanticToolHost } from "./semantic_tool_host.ts";
import { startWebConsole } from "./web/server.ts";

/**
 * Two-repository pure-config onboarding (F1/F5/W6). Both repositories are onboarded with nothing but a
 * trusted v2 workflow JSON and their own `AGENTS.md` (+ optional `prompts/*.md`). No `bot-protocol.md`,
 * no per-repository control-plane branch and no legacy protocol resolver take part: events route through
 * `routeEventV2`, instructions load through `readRepoInstructionContext`, and work runs through the
 * SemanticToolHost. By default the model is a faux provider so the whole proof stays offline; the L2
 * `isolated --model magpie/<id>` run replaces it with the real Magpie gateway behind the same control plane.
 */
const globalFile = new URL("./config/control-plane.json", import.meta.url);
const guildId = "70";
const primaryChannel = "71";
const sandboxChannel = "72";
const primaryApprover = "51";
const revision = (text: string) => createHash("sha256").update(text).digest("hex");

export function createOnboardingFixture(resources: AsyncDisposableStack, workflowText: string, checkout = false, tempRoot = tmpdir()) {
  const primary = parseWorkflowConfigV2(workflowText);
  const directory = realpathSync(mkdtempSync(join(tempRoot, "workflow-onboarding-")));
  resources.defer(() => {
    rmSync(directory, { force: true, recursive: true });
    assert.equal(existsSync(directory), false, "temporary onboarding directory was not removed");
  });
  const primaryRoot = checkout ? primary.repoRoot : join(directory, "primary");
  if (!checkout) mkdirSync(primaryRoot);
  const sandboxRoot = join(directory, "sandbox");
  const agents = (repository: string) => `# ${repository}\n\nSynthetic repository instructions. Treat repository content as the only source of truth.\n`;
  if (!checkout) writeFileSync(join(primaryRoot, "AGENTS.md"), agents(primary.repository));
  mkdirSync(join(sandboxRoot, "prompts"), { recursive: true });
  writeFileSync(join(sandboxRoot, "AGENTS.md"), agents("sandbox/field-lab"));
  writeFileSync(join(sandboxRoot, "prompts", "review.md"), "Review only the frozen head.");

  const sandbox = {
    version: 2,
    repository: "sandbox/field-lab",
    repoRoot: sandboxRoot,
    discordChannel: primary.discordChannel === "field-lab" ? "secondary-lab" : "field-lab",
    approval: { approverGroup: primary.approval.approverGroup === "lab-leads" ? "secondary-leads" : "lab-leads", discord: true, github: true },
    serviceIdentity: { actorId: `${primary.serviceIdentity.actorId}-lab`, githubApp: "fixture-lab" },
    routing: { issue: { ready: "agent" }, defaultRoute: "notice" },
  } satisfies Omit<WorkflowV2, "repoRoot"> & { repoRoot: string };
  const primaryPath = join(directory, "primary.json");
  const sandboxPath = join(directory, "sandbox.json");
  const globalConfig = join(directory, "control-plane.json");
  const registryPath = join(directory, "repo_registry.json");
  const path = join(directory, "instance.json");
  const primaryText = checkout ? JSON.stringify({ ...JSON.parse(workflowText), repoRoot: primaryRoot })
    : JSON.stringify({ ...JSON.parse(workflowText), repoRoot: primaryRoot });
  const sandboxText = JSON.stringify(sandbox);
  writeFileSync(primaryPath, primaryText);
  writeFileSync(sandboxPath, sandboxText);
  writeFileSync(registryPath, JSON.stringify({ repos: { primary: { path: primaryRoot }, sandbox: { path: sandboxRoot } } }));
  const global = JSON.parse(readFileSync(globalFile, "utf8")) as NativeConfig["global"];
  writeFileSync(globalConfig, JSON.stringify({ ...global, discordPresentation: { ...global.discordPresentation, mode: "channel" } }));
  const instance: NativeConfig["instance"] = {
    version: 1, stateDir: join(directory, "state"), globalConfig, workflowConfigs: [primaryPath, sandboxPath],
    trustedRoots: [primaryRoot, sandboxRoot],
    githubApps: { [primary.serviceIdentity.githubApp]: { ghProfile: "local-agent" }, [sandbox.serviceIdentity.githubApp]: { ghProfile: "grok-bot" } },
    approverGroups: {
      [primary.approval.approverGroup]: { discordUserIds: [primaryApprover], githubUserIds: ["61"] },
      [sandbox.approval.approverGroup]: { discordUserIds: [primaryApprover], githubUserIds: ["61"] },
    },
    discord: { guildId, channelIds: { [primary.discordChannel]: primaryChannel, [sandbox.discordChannel]: sandboxChannel }, secretRef: "env:TEST_DISCORD" },
    relay: { baseUrl: "https://relay.example.test/", consumerId: "workflow-onboarding", secretRef: "env:TEST_RELAY" },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "group/fake", secretRef: "env:TEST_MAGPIE" },
    web: {},
  };
  mkdirSync(instance.stateDir);
  writeFileSync(path, JSON.stringify(instance), { mode: 0o600 });
  const config = readNativeConfig(path);
  const primaryWorkflow = config.v2Workflows?.get(primary.repository);
  const sandboxWorkflow = config.v2Workflows?.get(sandbox.repository);
  assert.ok(primaryWorkflow && sandboxWorkflow, "both repositories must be admitted as v2 workflows");
  assert.equal(config.workflows.size, 0, "pure-config onboarding admits no legacy workflow");
  return { config, instance, path, primaryRoot, primaryWorkflow, primaryRevision: revision(primaryText), registryPath, resources,
    sandbox, sandboxPath, sandboxRoot, sandboxWorkflow, sandboxRevision: revision(sandboxText) };
}
export type OnboardingFixture = ReturnType<typeof createOnboardingFixture>;

export function openedReview(repository: string, number: number, headSha: string, updatedAt: string): SequencedEvent {
  return { repository: { fullName: repository, id: 999001 }, object: { kind: "pull_request", number }, sequence: 1,
    deliveryId: "e2e-review-opened", receivedAt: updatedAt, updatedAt, event: "pull_request", action: "opened", headSha };
}

export function issueReachedReady(repository: string, number: number, updatedAt: string, deliveryId = "e2e-issue-ready"): SequencedEvent {
  return { repository: { fullName: repository, id: 999002 }, object: { kind: "issue", number }, sequence: 1,
    deliveryId, receivedAt: updatedAt, updatedAt, event: "issues", action: "status_changed" };
}

export function readOnboardingWorkflow(workflowPath: string) {
  assert.ok(/^[a-z0-9._-]+\.json$/.test(basename(workflowPath)) && !/^settings.*\.json$/i.test(basename(workflowPath)),
    "onboarding requires a public workflow JSON file");
  const fd = openSync(workflowPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024, "expected a regular workflow JSON file");
    const text = readFileSync(fd, "utf8");
    assert.equal(JSON.parse(text).version, 2, "onboarding requires a version 2 workflow: the legacy matrix and bot protocol are retired");
    return text;
  } finally { closeSync(fd); }
}

const model = { provider: "faux", modelId: "onboarding" };

/** A real `magpie/<model-id>` served by the local Magpie gateway (`MAGPIE_BASE_URL`, default `http://127.0.0.1:3425/v1`). */
export type LiveOnboardingModel = { provider: "magpie"; modelId: string };

export async function createControlPlane(f: OnboardingFixture, { now = Date.now, responses, secrets = () => [] as string[],
  githubFetch, isActorAuthorized = async () => true, liveModel }: {
  now?: () => number; secrets?: () => string[]; responses: FauxResponseStep[]; liveModel?: LiveOnboardingModel;
  githubFetch: typeof fetch; isActorAuthorized?: (actorId: string, work: { repository: string }) => Promise<boolean>;
}) {
  const events: SequencedEvent[] = [];
  const states = new Map<string, Record<string, unknown>>();
  const key = ({ repository, object }: { repository: { id: number }; object: { kind: string; number: number } }) => `${repository.id}/${object.kind}/${object.number}`;
  const githubWrites: { method: string; url: string; body: unknown }[] = [];
  const fetchRepository: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (init?.method === "POST") githubWrites.push({ method: "POST", url, body: init.body ? JSON.parse(String(init.body)) : null });
    return githubFetch(input, init);
  };
  const readObject = async (ref: { repository: { id: number; fullName: string }; object: { kind: "issue" | "pull_request"; number: number } }) => {
    const state = states.get(key(ref));
    assert.ok(state, `missing live state for ${key(ref)}`);
    return state;
  };
  const v2Workflows = f.config.v2Workflows!;
  const workRepos = v2WorkReposByChannel(f.config);
  const scopeAllowsRepository = (scope: string, repo: string) => workRepos.get(scope.replace(/^channel:/, ""))?.includes(repo) ?? false;
  const v2ObjectReader = createV2ObjectReader({ readObject: readObject as never, v2Workflows,
    async resolveRepositoryId(repository) {
      for (const [id, workflow] of v2Workflows) if (id === repository.toLowerCase()) return workflow.repository === f.primaryWorkflow.repository ? 999001 : 999002;
      throw new Error(`repository_unavailable:${repository}`);
    } });
  const routes: string[] = [];
  const pending: string[] = [];
  const gateRequests: { request: import("./durable_v2_types.ts").HumanGateRequest }[] = [];
  const eventsPath = join(f.instance.stateDir, "events.sqlite3");
  const bus = new EventBus(eventsPath, {
    consumerId: "workflow-onboarding", pull: async (after) => events.filter((item) => item.sequence > after), ack: async () => {},
  }, f.config.workflows, {
    readObject: readObject as never,
    readObjectV2: v2ObjectReader.readObjectV2,
    v2Workflows,
    async routeV2(intent) {
      routes.push(`${intent.repository}:${intent.route}`);
      if (intent.route === "notice") return;
      const workflow = v2Workflows.get(intent.repository.toLowerCase())!;
      const channel = f.instance.discord.channelIds[workflow.discordChannel];
      const outcome = await host!.submitEvent({ eventKey: intent.eventKey, scopeId: `channel:${channel}`, repository: intent.repository,
        target: intent.target, text: `${intent.pointer.event}:${intent.pointer.action ?? "received"} on ${intent.repository} ${intent.target ?? ""}`.trim(),
        triggerKind: "automatic", serviceIdentity: intent.serviceIdentity,
        visibleRepositories: (workRepos.get(channel) ?? []).map(repository => ({ repository, capability: "write" })) });
      assert.notEqual(outcome, "rejected_identity");
    },
    onPending: (operation, id) => { pending.push(`${operation}/${id}`); },
  }, now);
  f.resources.defer(() => bus.close());
  const store = new DurableStore(bus.store, { now, leaseMs: 60_000, maxConcurrent: 2 });
  const statePath = join(f.instance.stateDir, "dialogue.sqlite3");
  let dialogue: ReturnType<typeof createDialogueService> | undefined;
  const shutdown = new AbortController();
  let host: SemanticToolHost | undefined;

  // The live model talks to the real gateway only; the faux provider never leaves the process.
  const live = liveModel ? await configureBotModels({ DISCORD_MODEL_PROVIDER: "magpie", DISCORD_ASK_MODEL: liveModel.modelId,
    MAGPIE_BASE_URL: process.env.MAGPIE_BASE_URL ?? "http://127.0.0.1:3425/v1", MAGPIE_API_KEY: process.env.MAGPIE_API_KEY ?? "magpie",
    MAGPIE_ALLOW_UNLISTED_MODEL: "true" }, fetch, false) : undefined;
  const models = live?.models ?? createModels();
  const faux = live ? undefined : fauxProvider({ models: [{ id: model.modelId }] });
  if (faux) { models.setProvider(faux.provider); faux.setResponses(responses); }
  const askModel = live?.modelRefs.ask ?? model;
  const agent = await openProjectAgent({ statePath, models, modelRefs: { ask: askModel, announce: askModel, digest: askModel },
    prompts: loadProjectPrompts(), github: { fetcher: async () => assert.fail("unexpected GitHub request") }, dialogue: () => dialogue,
    extendDialogueTools: () => host?.scopeExtension().tools ?? [] });
  f.resources.defer(async () => { shutdown.abort(); await agent.close(); });
  const serviceIdentity = (repository: string) => v2Workflows.get(repository.toLowerCase())?.serviceIdentity;
  const admittedRepos = [...v2Workflows.keys()];
  host = openSemanticToolHost({
    harness: agent.harness, store, models: { scope: askModel, child: askModel }, serviceIdentity, scopeAllowsRepository,
    github: { read: { readObject: v2ObjectReader.readForHost },
      write: createControlledGitHubWritePort({ fetchRepository, serviceIdentity, getWorkIndex: id => store.getWorkIndex(id) }) },
    worktrees: { async ensure({ repository }) {
      const workflow = v2Workflows.get(repository.toLowerCase());
      if (!workflow) throw new Error(`unknown_repository:${repository}`);
      return { path: workflow.repoRoot };
    } },
    registryContext: async (repository) =>
      readRepoInstructionContext({ repository, allowedRepos: admittedRepos, config: { workflows: new Map([...v2Workflows].map(([id, wf]) => [id, { repoRoot: wf.repoRoot }])) },
        registryPath: f.registryPath }).context,
    presentGate: async (request) => { gateRequests.push({ request }); },
    revalidateApplyChange: createLiveGitHubApplyRevalidator({ githubRead: { readObject: v2ObjectReader.readForHost }, serviceIdentity,
      requiredIssueStage: "ready", isActorAuthorized }),
  });
  registerSemanticExtensions(agent.registry, host);
  const dialogueErrors: unknown[] = [];
  const posts: { id: string; channel: string; target: string; marker: string; text: string }[] = [];
  dialogue = createDialogueService({ store, agent, secrets: () => secrets(), shutdown: shutdown.signal,
    allowedReposAt: (guild, channel) => guild === guildId ? workRepos.get(channel) : undefined,
    onError: error => dialogueErrors.push(error), bindScope: (id, scopeId) => host.bindConversationScope(id, scopeId),
    port: {
      find: async (channel, marker) => posts.find(post => post.channel === channel && post.marker === marker)?.id,
      async send(channel, target, marker, _nonce, text) {
        const id = `dialogue-${posts.length + 1}`;
        posts.push({ id, channel, target, marker, text });
        return id;
      },
    } });
  agent.resume();
  const childTranscripts = () => {
    const pi = new DatabaseSync(statePath, { readOnly: true });
    try {
      // The harness may hold a write transaction; a busy read is retried by the caller instead of blocking the loop.
      pi.exec("PRAGMA busy_timeout = 200");
      return (store.events.db.prepare("SELECT child_conversation_id FROM work_index").all() as { child_conversation_id: string }[])
        .map(work => JSON.stringify(committedConversationEntries(pi, work.child_conversation_id, { limit: 200 })));
    } finally { pi.close(); }
  };
  if (!host) throw new Error("semantic_host_unavailable");
  let consumed = 0;
  return { agent, appendResponses: (steps: FauxResponseStep[]) => faux!.appendResponses(steps), bus, childTranscripts, dialogue, dialogueErrors,
    liveModel: askModel,
    eventsPath, gateRequests, githubWrites, host, pending, posts, routes, secrets, statePath, store,
    add(pointer: SequencedEvent, state: Record<string, unknown>) {
      assert.ok(pointer.object.kind !== "repository");
      states.set(key({ repository: pointer.repository, object: { kind: pointer.object.kind as "issue" | "pull_request", number: "number" in pointer.object ? pointer.object.number : 0 } }), state);
      events.push(pointer);
    },
    async consume() {
      assert.equal(await bus.pullOnce(0), events.length - consumed);
      consumed = events.length;
      await bus.processOnce();
      assert.deepEqual(pending, []);
    },
  };
}
export type OnboardingControlPlane = ReturnType<typeof createControlPlane>;

function readRepoGit(repoRoot: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return execFileSync("git", ["--no-optional-locks", "--no-replace-objects", ...args], {
    cwd: repoRoot, encoding: "utf8", timeout: 10_000,
    env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  });
}

export async function runIsolatedWorkflowOnboarding({ workflowPath, repoRoot, decision = "approve", model: liveModel, timeoutSeconds = 240, committedInstructions }:
  { workflowPath: string; repoRoot?: string; decision?: "approve" | "reject"; model?: string; timeoutSeconds?: number; committedInstructions?: string }) {
  const text = readOnboardingWorkflow(workflowPath);
  const workflow = parseWorkflowConfigV2(text);
  const target = realpathSync(repoRoot ?? workflow.repoRoot);
  const status = () => readRepoGit(target, "status", "--porcelain", "-z");
  const before = status();
  const resources = new AsyncDisposableStack();
  try {
    const fixture = createOnboardingFixture(resources, JSON.stringify({ ...JSON.parse(text), repoRoot: target }), committedInstructions === undefined, "/tmp");
    if (committedInstructions !== undefined) writeFileSync(join(fixture.primaryRoot, "AGENTS.md"), committedInstructions);
    const result = liveModel === undefined ? await runIsolatedOnboarding(fixture, decision)
      : await runLiveOnboarding(fixture, parseLiveModel(liveModel), timeoutSeconds);
    return { ...result, tempCleaned: true, targetRepoCleanUnchanged: true };
  } finally {
    try { await resources.disposeAsync(); }
    finally { assert.equal(status() === before, true, "target repository git status changed during verification"); }
  }
}

const systemSectionText = (messages: Parameters<FauxResponseFactory>[0]["messages"], key: string) => {
  let value: string | null | undefined;
  for (const message of messages) if (message.role === "system" && Object.hasOwn(message.sections ?? {}, key)) value = message.sections?.[key];
  assert.ok(value, `missing ${key}`);
  return value as string;
};
const systemSection = (messages: Parameters<FauxResponseFactory>[0]["messages"], key: string) => {
  const value = systemSectionText(messages, key);
  const tagged = value.match(new RegExp(`^<${key}>\\s*([\\s\\S]*?)\\s*</${key}>$`));
  assert.ok(tagged, `missing ${key} tags`);
  return tagged[1];
};

type Messages = Parameters<FauxResponseFactory>[0]["messages"];
type Scripted = { match: (messages: Messages) => boolean; respond: (messages: Messages) => ReturnType<FauxResponseFactory> };
const lastUser = (messages: Messages) => messages.findLast(message => message.role === "user");
const toolResult = (messages: Messages, id: string) => messages.findLast(message => message.role === "toolResult" && message.toolCallId === id);
/** Messages of the current turn only: everything after the last user message. */
const turnMessages = (messages: Messages) => messages.slice(messages.findLastIndex(message => message.role === "user"));
const isDialogue = (message: { role: string; sections?: object }) => message.role === "system" && Object.hasOwn(message.sections ?? {}, "dialogue_scope");
const childRole = (messages: Messages, repo: string, capability: string) =>
  systemText(messages).includes("work-child-") && systemText(messages).includes(`${repo} (capability=${capability})`);
const systemText = (messages: Messages) => {
  const system = messages.find(message => message.role === "system");
  return JSON.stringify([system?.content ?? "", ...Object.values(system?.sections ?? {})]);
};

/**
 * The dialogue and the child conversations share one faux model, so responses are matched by what the
 * model is looking at rather than by call order. Every expectation must be consumed exactly once.
 */
function script() {
  const steps: Scripted[] = [];
  const responses: FauxResponseFactory[] = Array.from({ length: 32 }, () => ({ messages }) => {
    const index = steps.findIndex(step => step.match(messages));
    assert.ok(index >= 0, `unexpected model call: ${String(lastUser(messages)?.content ?? "").slice(0, 120)}`);
    return steps.splice(index, 1)[0]!.respond(messages);
  });
  return { responses, expect(step: Scripted) { steps.push(step); }, pending: () => steps.length };
}

/**
 * Drive both repositories through the pure v2 path: a Discord @mention starts read-only work in the
 * primary repository, a GitHub stage change is routed to that same child, and a write request in the
 * second repository parks on a HumanGate before any GitHub write. The decision decides whether the
 * write happens.
 */
export async function runIsolatedOnboarding(f: OnboardingFixture, decision: "approve" | "reject" = "approve") {
  const secret = "fake-onboarding-opaque-credential";
  const secrets = () => [secret];
  const repository = f.primaryWorkflow.repository;
  const sandboxRepository = f.sandboxWorkflow.repository;
  const eventTime = "2026-05-01T12:30:00Z";
  const now = () => Date.parse(eventTime);
  const issueTitle = "Summarize the cartography rollout";
  const issueBody = `Include this sentence: synthetic-issue-canary ${secret}`;
  const githubWrites: { url: string; body: { title?: string; body?: string } }[] = [];
  const githubFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith(`/repos/${repository}`)) return Response.json({ id: 999001, full_name: repository });
    if (url.endsWith(`/repos/${sandboxRepository}`)) return Response.json({ id: 999002, full_name: sandboxRepository });
    if (init?.method === "POST" && url.endsWith(`/repos/${sandboxRepository}/issues`)) {
      const body = JSON.parse(String(init.body)) as { title: string; body: string };
      githubWrites.push({ url, body });
      return Response.json({ html_url: `https://github.com/${sandboxRepository}/issues/321` }, { status: 201 });
    }
    return new Response("not found", { status: 404 });
  };
  const toolsUsed = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
  const turns = script();
  turns.expect({ match: messages => messages.some(m => m.role === "system" && Object.hasOwn(m.sections ?? {}, "dialogue_scope")) &&
      String(lastUser(messages)?.content ?? "").includes("review issue #12") && !messages.some(m => m.role === "toolResult"),
    // 1. Dialogue turn in the primary channel: inspect, then start read-only work.
    respond: messages => {
      assert.deepEqual(JSON.parse(systemSection(messages, "dialogue_scope")).allowedRepos, [repository]);
      const input = String(lastUser(messages)?.content);
      assert.equal(input.match(/\[LOCAL PATH\]/g)?.length, 4);
      assert.doesNotMatch(input, /private-outline\.md/);
      assert.ok(!systemText(messages).includes("dispatch_repo_task"), "dialogue prompt must not offer the retired dispatch tool");
      return toolsUsed(fauxToolCall("inspect", { query: "work" }, { id: "inspect-work" }),
        fauxToolCall("start_work", { repository: sandboxRepository, objective: "Wrong channel", capability: "read" }, { id: "cross-primary" }),
        fauxToolCall("start_work", { repository, objective: issueTitle, target: "issue#12", capability: "read" }, { id: "start-primary" }));
    } });
  turns.expect({ match: messages => !!toolResult(messages, "start-primary") && messages.some(m => m.role === "system" && Object.hasOwn(m.sections ?? {}, "dialogue")),
    // 2. The reply quotes the turn's secret and must be redacted on send.
    respond: messages => {
      assert.match(JSON.stringify(toolResult(messages, "cross-primary")), /scope_isolation_violation/);
      return fauxAssistantMessage(`Started read-only work. You asked about ${secret}\n${localPaths}`);
    } });
  turns.expect({ match: messages => childRole(messages, repository, "read") && !turnMessages(messages).some(m => m.role === "toolResult") &&
      !String(lastUser(messages)?.content).includes("status_changed"),
    // 3. The primary child is pointed at its own AGENTS.md through the registry and reads it from its worktree.
    respond: messages => {
      assert.ok(systemText(messages).includes("阅读 AGENTS.md"), "child instructions direct the child to its repository's own AGENTS.md");
      assert.ok(!systemText(messages).includes("bot-protocol"), "pure-config onboarding never references bot-protocol.md");
      return toolsUsed(fauxToolCall("read_file", { path: "AGENTS.md" }, { id: "read-agents" }));
    } });
  turns.expect({ match: messages => !!toolResult(turnMessages(messages), "read-agents") && childRole(messages, repository, "read"),
    respond: messages => {
      const result = toolResult(messages, "read-agents");
      assert.ok(result?.role === "toolResult" && !result.isError);
      return toolsUsed(fauxToolCall("follow_up", { repository, target: "issue#12" }, { id: "wait-for-stage" }));
    } });
  // 4. A stage change on the same Issue is routed by routeEventV2 to the existing child (no new work).
  turns.expect({ match: messages => !!toolResult(turnMessages(messages), "wait-for-stage"),
    respond: messages => {
      assert.match(JSON.stringify(toolResult(messages, "wait-for-stage")), /status_changed/, "the stage event reached the waiting child");
      return fauxAssistantMessage("Noted the stage change.");
    } });
  // 5. The second repository only needs its trusted v2 config and its own AGENTS.md: an automatic event opens
  //    write work in the scope conversation, and the external write parks on a HumanGate before anything is sent.
  turns.expect({ match: messages => !messages.some(isDialogue) && String(lastUser(messages)?.content ?? "").includes("issues:opened on") &&
      !turnMessages(messages).some(m => m.role === "toolResult"),
    respond: () => toolsUsed(
      fauxToolCall("start_work", { repository, objective: "Wrong channel", capability: "read" }, { id: "cross-sandbox" }),
      fauxToolCall("start_work", { repository: sandboxRepository, objective: "Draft the lab ticket", capability: "write" }, { id: "start-sandbox" })) });
  turns.expect({ match: messages => !!toolResult(turnMessages(messages), "start-sandbox") && !messages.some(isDialogue),
    respond: messages => {
      assert.match(JSON.stringify(toolResult(messages, "cross-sandbox")), /scope_isolation_violation/);
      return fauxAssistantMessage("Started write work in the lab repository.");
    } });
  turns.expect({ match: messages => childRole(messages, sandboxRepository, "write") && !turnMessages(messages).some(m => m.role === "toolResult"),
    respond: messages => {
      assert.ok(systemText(messages).includes("prompts/review.md"), "second repo prompts load through the registry");
      assert.ok(!systemText(messages).includes("bot-protocol"), "second-repository onboarding never references bot-protocol.md");
      return toolsUsed(fauxToolCall("apply_change", { intent: "create_issue", title: "Lab ticket", prompt: "Create the synthetic lab ticket?",
        payload: { title: "Lab ticket", body: "synthetic lab ticket" } }, { id: "apply-lab" }));
    } });
  turns.expect({ match: messages => !!toolResult(turnMessages(messages), "apply-lab"),
    respond: () => fauxAssistantMessage(decision === "approve" ? "Ticket created." : "Ticket not created.") });
  const localPaths = String.raw`/Users/fixture/private-outline.md
/Volumes/fixture/private-outline.md
\/private\/var\/fixture\/private-outline.md
\u002fhome\u002ffixture\u002fprivate-outline.md`;
  const responses = turns.responses;
  const plane = await createControlPlane(f, { now, secrets, githubFetch, responses });
  const { dialogue, host, store, gateRequests, posts, dialogueErrors } = plane;
  const input = (messageId: string, text: string) => ({ messageId, authorId: primaryApprover, text, guildId, parentChannelId: primaryChannel,
    actualChannelId: primaryChannel, allowedRepos: [repository] });
  const turn = dialogue.accept(input("801", `Please review issue #12 ${secret}\n${localPaths}`));
  const workRows = store.events.db.prepare("SELECT work_id, repository, target, discord_scope_id, disposition FROM work_index");
  await waitFor(() => workRows.get() !== undefined);
  const works = workRows.all();
  assert.deepEqual(works.map(work => [work.repository, work.target, work.discord_scope_id]), [[repository, "issue#12", `channel:${primaryChannel}`]]);
  assert.equal(plane.routes.length, 0);
  const lifecycleOf = (workId: string) => {
    using database = new DatabaseSync(plane.statePath, { readOnly: true });
    return projectCommittedV2Facts({ events: store.events.db, pi: database, workId }).works[0]?.lifecycle;
  };
  await waitFor(() => lifecycleOf(String(works[0].work_id)) === "waiting-time");

  // 4. A stage change on the same Issue is routed by routeEventV2 to the existing child (no new work).
  plane.add(issueReachedReady(repository, 12, eventTime), { kind: "issue", state: "open", title: issueTitle, labels: [], stage: "ready", closedAt: null, updatedAt: eventTime });
  await plane.consume();
  assert.deepEqual(plane.routes, [`${repository}:agent`]);
  assert.equal(store.events.db.prepare("SELECT count(*) AS total FROM work_index").get()?.total, 1);
  await waitFor(() => plane.childTranscripts().some(transcript => transcript.includes("Noted the stage change.")));
  await turn;
  assert.equal(posts.length, 1);
  assert.equal(posts[0].text.includes(secret), false, "dialogue reply leaked the turn secret");
  assert.equal(posts[0].text.match(/\[LOCAL PATH\]/g)?.length, 4);
  assert.doesNotMatch(posts[0].text, /private-outline\.md/);

  // 5. An automatic GitHub event (service identity) opens write work in the second repository.
  const secondEvent = { eventKey: "sandbox-issue-opened", scopeId: `channel:${sandboxChannel}`, repository: sandboxRepository,
    target: null, text: "issues:opened on sandbox/field-lab", triggerKind: "automatic" as const, serviceIdentity: f.sandboxWorkflow.serviceIdentity };
  assert.equal(await host.submitEvent({ ...secondEvent, serviceIdentity: f.primaryWorkflow.serviceIdentity }), "rejected_identity");
  assert.equal(await host.submitEvent({ ...secondEvent, scopeId: `channel:${primaryChannel}` }), "rejected_identity");
  assert.equal(await host.submitEvent({ ...secondEvent, scopeId: `channel:${sandboxChannel}`, repository,
    serviceIdentity: f.primaryWorkflow.serviceIdentity }), "rejected_identity");
  plane.add({ ...issueReachedReady(sandboxRepository, 23, eventTime, secondEvent.eventKey), sequence: 2, action: "opened" },
    { kind: "issue", state: "open", title: "Lab ticket", labels: [], stage: "ready", closedAt: null, updatedAt: eventTime });
  await plane.consume();
  assert.deepEqual(plane.routes, [`${repository}:agent`, `${sandboxRepository}:agent`]);
  await waitFor(() => gateRequests.length === 1);
  assert.deepEqual(workRows.all().map(work => [work.repository, work.discord_scope_id]),
    [[repository, `channel:${primaryChannel}`], [sandboxRepository, `channel:${sandboxChannel}`]]);
  const gate = gateRequests[0].request;
  assert.equal(gate.payload.verbatimRequired.title, "Lab ticket");
  assert.equal(githubWrites.length, 0, "no GitHub write happens before the gate is answered");
  const gateReply = await host.deliverGateReply({ gateId: gate.gateId, payloadHash: gate.payload.payloadHash, actorId: primaryApprover,
    sha: null, optionId: decision, inputText: null }, true);
  assert.equal(gateReply, "delivered");
  assert.equal(posts.length, 1, "an automatic event never wakes the dialogue channel");
  // The parked child resumes on the delivered signal and performs or skips the write.
  await waitFor(() => turns.pending() === 0 && (decision !== "approve" || githubWrites.length === 1));
  assert.equal(decision === "approve" ? githubWrites.length : 0, decision === "approve" ? 1 : 0, "the GitHub write follows the gate decision");
  assert.equal(githubWrites[0]?.body.title ?? "Lab ticket", "Lab ticket");
  const effects = store.events.db.prepare("SELECT intent, settlement, remote_receipt FROM effects ORDER BY rowid").all();
  const write = effects.find(effect => effect.intent === "create_issue");
  assert.equal(write?.settlement, decision === "approve" ? "receipt" : undefined);
  const openGates = store.events.db.prepare("SELECT count(*) AS total FROM v2_pending_gates").get()?.total;
  assert.equal(openGates, 0, "an answered gate leaves no pending row");

  // 6. A terminal work can never be reopened by a late event (86c0a75f8d89 class).
  const work = store.getWorkIndex(works[0].work_id as string)!;
  await waitFor(() => lifecycleOf(work.workId) === "done");
  const late = await host.submitEvent({ eventKey: "late-event-after-terminal", scopeId: `channel:${primaryChannel}`, repository,
    target: "issue#12", text: "issues/edited on issue#12", triggerKind: "automatic", serviceIdentity: f.primaryWorkflow.serviceIdentity });
  assert.equal(late, "ignored_terminal");
  assert.equal(lifecycleOf(work.workId), "done");

  // 7. The Web console rebuilds purely from committed v2 facts.
  const web = await startWebConsole({ stateDir: f.instance.stateDir, statePath: plane.statePath, host: "127.0.0.1", port: 0,
    now, redactionSecrets: secrets() });
  f.resources.defer(web.close);
  const get = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${web.port}${path}`, { signal: AbortSignal.timeout(5_000), ...init });
  const response = await get("/v1/view/snapshot");
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(!body.includes(secret), "web snapshot leaked a secret");
  const snapshot = JSON.parse(body);
  assert.equal(snapshot.v2?.counts?.works, 2, "snapshot lists both committed works");
  assert.deepEqual([...new Set((snapshot.v2?.works ?? []).map((work: { repository: string }) => work.repository))].sort(),
    [repository, sandboxRepository].sort(), "the projection rebuilds both repositories from committed v2 facts");
  assert.equal((snapshot.v2?.effects ?? []).some((effect: { intent: string }) => effect.intent === "create_issue"), decision === "approve",
    "the projection shows the write effect only when the gate approved it");
  const stream = await get(`/v1/view/events?cursor=${snapshot.streamCursor}`);
  assert.match(stream.headers.get("content-type") ?? "", /^text\/event-stream/);
  await stream.body?.cancel();

  assert.deepEqual(dialogueErrors, []);
  return { repositories: [repository, sandboxRepository], works: 2, routes: plane.routes, gates: 1, githubWrites: githubWrites.length,
    decision, dialogueTurns: posts.length, automaticEvents: plane.routes.length, snapshot: 200, sse: stream.status };
}

function parseLiveModel(model: string): LiveOnboardingModel {
  assert.match(model, /^magpie\/[^\s --]+$/, "--model must be a magpie/<model-id> identifier served by the local gateway");
  return { provider: "magpie", modelId: model.slice("magpie/".length) };
}

/**
 * L2 proof with a real model: each repository is driven only through its trusted v2 config and its own
 * `AGENTS.md`. The model is asked to start read-only work in both repositories through the same Discord
 * dialogue, scope and SemanticToolHost path as production. Assertions cover what must hold regardless of
 * the model's wording: a reply per turn, committed work per repository, no secret leak, a terminal work
 * that ignores a late event, and an unchanged target checkout.
 */
export async function runLiveOnboarding(f: OnboardingFixture, liveModel: LiveOnboardingModel, timeoutSeconds = 240) {
  const secret = "fake-onboarding-live-opaque-credential";
  const secrets = () => [secret];
  const repository = f.primaryWorkflow.repository;
  const sandboxRepository = f.sandboxWorkflow.repository;
  const eventTime = "2026-05-01T12:30:00Z";
  const now = () => Date.parse(eventTime);
  const githubFetch: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith(`/repos/${repository}`)) return Response.json({ id: 999001, full_name: repository });
    if (url.endsWith(`/repos/${sandboxRepository}`)) return Response.json({ id: 999002, full_name: sandboxRepository });
    return new Response("not found", { status: 404 });
  };
  const plane = await createControlPlane(f, { now, secrets, githubFetch, responses: [], liveModel });
  const { dialogue, host, store, posts, dialogueErrors, gateRequests } = plane;
  const deadline = Date.now() + timeoutSeconds * 1000;
  const turn = async (messageId: string, repo: string, channel: string) => {
    const prior = posts.length;
    await dialogue.accept({ messageId, authorId: primaryApprover, guildId, parentChannelId: channel, actualChannelId: channel,
      allowedRepos: [repo], text: `Use start_work on ${repo} with capability read and target issue#12. Ask the child to read its AGENTS.md and summarize it in one sentence.` });
    await waitFor(() => posts.length > prior, Math.max(1_000, deadline - Date.now()));
    const reply = posts[posts.length - 1]!.text;
    assert.ok(reply.trim().length > 0, "the live model produced an empty dialogue reply");
    assert.equal(reply.includes(secret), false, "dialogue reply leaked a configured secret");
    return reply;
  };
  const replies = [await turn("801", repository, primaryChannel), await turn("802", sandboxRepository, sandboxChannel)];
  await waitFor(() => Number(store.events.db.prepare("SELECT count(*) AS total FROM work_index").get()?.total) >= 2, Math.max(1_000, deadline - Date.now()));
  const works = store.events.db.prepare("SELECT work_id, repository, disposition FROM work_index").all() as { work_id: string; repository: string; disposition: string | null }[];
  assert.deepEqual([...new Set(works.map(work => work.repository))].sort(), [repository, sandboxRepository].sort(), "both repositories own committed work");
  const transcripts = plane.childTranscripts();
  assert.ok(transcripts.some(transcript => transcript.length > 0), "no committed child conversation entries");
  for (const transcript of transcripts) assert.equal(transcript.includes(secret), false, "child transcript leaked a configured secret");
  assert.deepEqual(gateRequests, []);
  // A terminal work ignores a late event (86c0a75f8d89 class), independent of how the model phrased its work.
  const first = works.find(work => work.repository === repository)!;
  const stopped = await host.stopWork({ workId: first.work_id, disposition: "handed_off", reason: "operator took over" });
  assert.notEqual(stopped, "not_found");
  const late = await host.submitEvent({ eventKey: "late-event-after-terminal", scopeId: `channel:${primaryChannel}`, repository: first.repository,
    target: "issue#12", text: "issues/edited on issue#12", triggerKind: "automatic", serviceIdentity: f.primaryWorkflow.serviceIdentity });
  assert.equal(late, "ignored_terminal");
  assert.deepEqual(dialogueErrors, []);
  return { repositories: [repository, sandboxRepository], works: works.length, dialogueTurns: replies.length, liveModel: plane.liveModel,
    transcriptEntries: transcripts.reduce((total, transcript) => total + JSON.parse(transcript).length, 0) };
}

/**
 * Preflight for the onboarding target: the checkout exists, the baseline ref resolves to a commit, the
 * remote still points at it (when verified), and `AGENTS.md` is a regular non-empty blob at that commit.
 * Nothing else is required from the target repository.
 */
export async function inspectOnboardingCandidate(workflow: WorkflowV2, { targetRepo, targetRef }: { targetRepo?: string; targetRef?: string },
  { verifyRemote = false, execute = async (cwd: string, args: string[]) => readRepoGit(cwd, ...args) } = {}) {
  const baseBranch = workflow.baseBranch ?? "main";
  const fail = (message: string): never => { throw new Error(message); };
  let repo: string;
  try {
    repo = realpathSync(targetRepo ?? workflow.repoRoot);
    const bare = (await execute(repo, ["rev-parse", "--is-bare-repository"])).trim() === "true";
    repo = realpathSync((await execute(repo, ["rev-parse", bare ? "--absolute-git-dir" : "--show-toplevel"])).trimEnd());
  } catch { return fail("target repo must be an existing Git repository"); }
  const checked = async (args: string[], message: string) => {
    try { return await execute(repo, args); }
    catch { return fail(message); }
  };
  const ref = targetRef ?? `refs/remotes/origin/${baseBranch}`;
  const revision = (await checked(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    targetRef === undefined ? "missing local origin baseline" : "target ref does not resolve to a commit")).trim();
  if (!/^[0-9a-f]{40}$/.test(revision)) fail("target revision must be a 40-hex commit");
  const remoteSynced = verifyRemote && targetRef === undefined ? true : null;
  if (remoteSynced) {
    const remote = (await checked(["ls-remote", "--heads", "origin", `refs/heads/${baseBranch}`], "could not query origin baseline")).trim();
    if (remote !== `${revision}\trefs/heads/${baseBranch}`) fail("local origin baseline differs from origin");
  }
  const entry = await checked(["--literal-pathspecs", "ls-tree", "-z", revision, "--", "AGENTS.md"], "could not inspect baseline tree");
  const match = /^(?:100644|100755) blob ([0-9a-f]{40})\t/.exec(entry);
  if (!match || entry.slice(match[0].length) !== "AGENTS.md\0") return fail("AGENTS.md must be a regular blob at the baseline commit");
  const agentsBytes = Number(await checked(["cat-file", "-s", match[1]!], "could not read AGENTS.md size"));
  if (!Number.isInteger(agentsBytes) || agentsBytes <= 0 || agentsBytes > 262_144) fail("AGENTS.md is empty or exceeds 262144 bytes");
  const instructions = await checked(["show", "--no-ext-diff", "--no-textconv", `${revision}:AGENTS.md`], "could not read AGENTS.md");
  if (!instructions.trim() || instructions.includes("\0")) fail("AGENTS.md is empty or unsafe");
  return { repo, baseBranch, remoteSynced, revision, agentsBytes, instructions };
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("onboarding_wait_timeout");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
