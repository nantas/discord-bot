import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { MessageFlags, MessageType } from "discord.js";
import { createBotProtocolLoader } from "./bot_protocol.ts";
import { createDialogueBuckets } from "./dialogue_bucket.ts";
import { dialogueDispatch, dialogueDispatchTools } from "./dialogue_dispatch.ts";
import { createMentionHandler } from "./discord_mention.ts";
import { openDurableCallbacks } from "./durable_callbacks.ts";
import { createDurablePresentation, renderNoticePayload, resolveReplyTargetContext } from "./durable_discord.ts";
import type { DurableRunner, RunnerLaunch } from "./durable_runner.ts";
import { DurableRuntime } from "./durable_runtime.ts";
import { DurableStore } from "./durable_store.ts";
import { EventBus } from "./event_bus.ts";
import type { SequencedEvent } from "./event_relay.ts";
import type { ObjectRef, ObjectState, ReadObject, Workflow } from "./event_router.ts";
import type { RouteIntent } from "./event_store.ts";
import type { ReadPublishedReview } from "./event_github.ts";
import { stableKey } from "./event_router.ts";
import { parseWorkflowConfig, readNativeConfig, type NativeConfig } from "./native_config.ts";
import { openProjectAgent } from "./project_agent.ts";
import { loadProjectPrompts } from "./project_prompts.ts";
import { startWebConsole } from "./web/server.ts";

const globalFile = new URL("./config/control-plane.json", import.meta.url);
const guildId = "70";
const primaryChannel = "71";
const sandboxChannel = "72";
const primaryApprover = "51";
const sandboxApprover = "52";
const revision = (text: string) => createHash("sha256").update(text).digest("hex");

export function createOnboardingFixture(resources: AsyncDisposableStack, workflowText: string, checkout = false, tempRoot = tmpdir()) {
  const primary = parseWorkflowConfig(workflowText);
  const directory = realpathSync(mkdtempSync(join(tempRoot, "workflow-onboarding-")));
  resources.defer(() => {
    rmSync(directory, { force: true, recursive: true });
    assert.equal(existsSync(directory), false, "temporary onboarding directory was not removed");
  });
  const primaryRoot = checkout ? primary.repoRoot : join(directory, "primary");
  if (!checkout) mkdirSync(primaryRoot);
  const sandboxRoot = join(directory, "sandbox");
  const hostSkillsRoot = join(directory, "host-skills");
  const primarySkill = join(hostSkillsRoot, "nantas-mode/SKILL.md");
  const sandboxSkill = join(sandboxRoot, ".agents/skills/field-lab/SKILL.md");
  for (const entry of [primarySkill, sandboxSkill]) {
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, "synthetic entry skill");
  }

  const secondaryRepository = deniedRepository(primary);
  const sandbox = {
    version: 1,
    repository: secondaryRepository,
    repoRoot: sandboxRoot,
    entrySkill: sandboxSkill,
    identityProfiles: primary.identityProfiles,
    discordChannel: primary.discordChannel === "field-lab" ? "secondary-lab" : "field-lab",
    approval: { approverGroup: primary.approval.approverGroup === "lab-leads" ? "secondary-leads" : "lab-leads", discord: true, github: true },
    actions: { CONSULT: "Inspect the field report.", EXEC: "Reproduce the lab result.", REVIEW: "Check the lab evidence.",
      NOTIFY: "Report the verification outcome.", SILENT: "Record the lab receipt." },
    issue: {
      primaryLabelPattern: "^lab/",
      stageSource: { kind: "github-organization-issue-field", field: "verification", reconcileSeconds: 180 },
      stageKeys: ["untriaged", "draft", "verified"],
      emptyStageKey: "untriaged",
      matrix: { "lab/experiment": { untriaged: "SILENT", draft: "EXEC", verified: "NOTIFY" } },
      fallback: { untriaged: "SILENT", draft: "CONSULT", verified: "SILENT" },
      overrides: [],
    },
    pullRequest: { subscriptionFirst: true, unsubscribed: "REVIEW", includeDrafts: true, authors: "all" },
  } satisfies Omit<Workflow, "configRevision">;
  const primaryPath = join(directory, "primary.json");
  const sandboxPath = join(directory, "sandbox.json");
  const globalConfig = join(directory, "control-plane.json");
  const path = join(directory, "instance.json");
  const primaryText = checkout ? workflowText : workflowText
    .replace(JSON.stringify(primary.entrySkill), JSON.stringify(primarySkill))
    .replace(JSON.stringify(primary.repoRoot), JSON.stringify(primaryRoot));
  const sandboxText = JSON.stringify(sandbox);
  writeFileSync(primaryPath, primaryText);
  writeFileSync(sandboxPath, sandboxText);
  const global = JSON.parse(readFileSync(globalFile, "utf8")) as NativeConfig["global"];
  writeFileSync(globalConfig, JSON.stringify({ ...global, discordPresentation: { ...global.discordPresentation, mode: "channel" } }));
  const instance: NativeConfig["instance"] = {
    version: 1, stateDir: join(directory, "state"), globalConfig, workflowConfigs: [primaryPath, sandboxPath],
    trustedRoots: [primaryRoot, sandboxRoot, checkout ? dirname(primary.entrySkill) : hostSkillsRoot],
    githubApps: { [primary.identityProfiles.execution]: { ghProfile: "local-agent" },
      [primary.identityProfiles.review]: { ghProfile: "grok-bot" } },
    approverGroups: {
      [primary.approval.approverGroup]: { discordUserIds: [primaryApprover], githubUserIds: ["61"] },
      [sandbox.approval.approverGroup]: { discordUserIds: [sandboxApprover], githubUserIds: ["62"] },
    },
    discord: { guildId, channelIds: { [primary.discordChannel]: primaryChannel, [sandbox.discordChannel]: sandboxChannel }, secretRef: "env:TEST_DISCORD" },
    relay: { baseUrl: "https://relay.example.test/", consumerId: "workflow-onboarding", secretRef: "env:TEST_RELAY" },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "group/fake", secretRef: "env:TEST_MAGPIE" },
    web: {},
  };
  mkdirSync(instance.stateDir);
  writeFileSync(path, JSON.stringify(instance), { mode: 0o600 });
  const config = readNativeConfig(path);
  const primaryWorkflow = config.workflows.get(primary.repository);
  const sandboxWorkflow = config.workflows.get(secondaryRepository);
  assert.ok(primaryWorkflow && sandboxWorkflow);
  return { config, instance, path, primaryRoot, primarySkill, primaryWorkflow, primaryRevision: revision(primaryText), resources,
    sandbox, sandboxPath, sandboxWorkflow, sandboxRevision: revision(sandboxText) };
}

export function openedReview(repository: string, number: number, headSha: string, updatedAt: string): SequencedEvent {
  return { repository: { fullName: repository, id: 999001 }, object: { kind: "pull_request", number }, sequence: 1,
    deliveryId: "e2e-review-opened", receivedAt: updatedAt, updatedAt, event: "pull_request", action: "opened", headSha };
}

export function createControlPlane(f: ReturnType<typeof createOnboardingFixture>, { runner, secrets = () => [], now = Date.now,
  readPublishedReview = async () => assert.fail("unexpected published review lookup") }: {
  runner?: DurableRunner; secrets?: () => string[]; now?: () => number; readPublishedReview?: ReadPublishedReview;
} = {}) {
  const events: SequencedEvent[] = [];
  const states = new Map<string, ObjectState>();
  const key = ({ repository, object }: ObjectRef) => `${repository.id}/${object.kind}/${object.number}`;
  const readObject: ReadObject = async (ref, workflow) => {
    assert.equal(workflow, f.config.workflows.get(ref.repository.fullName));
    const state = states.get(key(ref));
    assert.ok(state, `missing live state for ${key(ref)}`);
    return state;
  };
  const routes: RouteIntent[] = [];
  const pending: string[] = [];
  const sends: { channel: string; content: string }[] = [];
  type Card = ReturnType<typeof renderNoticePayload>;
  const cards = new Map<string, Card>();
  const eventsPath = join(f.instance.stateDir, "events.sqlite3");
  let runtime: DurableRuntime;
  const bus = new EventBus(eventsPath, {
    consumerId: "workflow-onboarding", pull: async (after) => events.filter((item) => item.sequence > after), ack: async () => {},
  }, f.config.workflows, {
    readObject,
    dispatch: async (intent, workflow, signal) => {
      await runtime.dispatch(intent, workflow, signal);
      routes.push(intent);
    },
    onPending: (operation, id) => { pending.push(`${operation}/${id}`); },
  }, now);
  f.resources.defer(() => bus.close());
  const store = new DurableStore(bus.store, { now, leaseMs: f.config.global.transaction.leaseSeconds * 1000,
    maxConcurrent: f.config.global.transaction.maxConcurrentTransactions });
  const presentation = createDurablePresentation(store, f.config, {
    async send(channel, message) {
      const id = `message-${sends.push({ channel, content: message.content })}`;
      cards.set(id, renderNoticePayload(message));
      return id;
    },
    find: async () => assert.fail("unexpected message lookup"),
    async edit(_channel, id, message) {
      assert.ok(runner && cards.has(id), "unexpected message edit");
      cards.set(id, renderNoticePayload(message, true));
    },
  }, secrets);
  runtime = new DurableRuntime({ bus, store, config: f.config, readObject, readLifecycle: async () => true,
    readRelated: async () => assert.fail("unexpected related PR lookup"), readReview: async () => assert.fail("unexpected review lookup"),
    readPublishedReview,
    reconcileReviewPublication: async () => assert.fail("unexpected review reconciliation"), presentation,
    runner: runner ?? {
      start: async () => assert.fail("unexpected runner launch"), send: async () => assert.fail("unexpected runner message"),
      inspect: async () => assert.fail("unexpected runner inspection"), sessionExists: async () => assert.fail("unexpected session lookup"),
      find: async () => assert.fail("unexpected runner lookup"),
    },
    worktrees: runner ? { path: (_workflow, transactionId) => join(f.instance.stateDir, transactionId), ensure: async () => {} }
      : { path: (workflow, transactionId) => join(workflow.repoRoot, transactionId), ensure: async () => assert.fail("unexpected worktree creation") },
  });
  return { runtime, store, routes, sends, presentation, cards, eventsPath,
    add(pointer: SequencedEvent, state: ObjectState) {
      assert.ok(pointer.object.kind !== "repository");
      states.set(key({ repository: pointer.repository, object: { kind: pointer.object.kind, number: pointer.object.number } }), state);
      events.push(pointer);
    },
    async consume() {
      assert.equal(await bus.pullOnce(0), events.length);
      await bus.processOnce();
      assert.deepEqual(pending, []);
    },
  };
}

function deniedRepository(primary: Workflow) {
  let repository = "sandbox/field-lab";
  while (repository === primary.repository || primary.allowedIssueTargetRepos?.includes(repository)) repository += "-other";
  return repository;
}

export function readOnboardingWorkflow(workflowPath: string) {
  assert.ok(/^[a-z0-9._-]+\.json$/.test(basename(workflowPath)) && !/^settings.*\.json$/i.test(basename(workflowPath)),
    "onboarding requires a public workflow JSON file");
  const fd = openSync(workflowPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024, "expected a regular workflow JSON file");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

export async function resolveOnboardingProtocol(workflow: Workflow) {
  // This diagnostic only projects the public Bot protocol, never a private configuration blob.
  assert.ok(workflow.botProtocolPath && /\.md$/i.test(workflow.botProtocolPath),
    "onboarding requires a public Bot protocol path");
  const protocol = await createBotProtocolLoader(new Map([[workflow.repository, workflow]]), () => []).resolve(workflow.repository);
  assert.ok(protocol, "trusted Bot protocol is missing, unsafe, or exceeds 6144 bytes");
  return protocol;
}

function readRepoGit(repoRoot: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return execFileSync("git", ["--no-optional-locks", "--no-replace-objects", ...args], {
    cwd: repoRoot, encoding: "utf8", timeout: 10_000,
    env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  });
}

export async function runIsolatedWorkflowOnboarding({ workflowPath, repoRoot }: { workflowPath: string; repoRoot?: string }) {
  const text = readOnboardingWorkflow(workflowPath);
  const workflow = parseWorkflowConfig(text);
  const target = realpathSync(repoRoot ?? workflow.repoRoot);
  const status = () => readRepoGit(target, "status", "--porcelain", "-z");
  const before = status();
  const resources = new AsyncDisposableStack();
  try {
    const source = repoRoot === undefined ? text : JSON.stringify({ ...JSON.parse(text), repoRoot: target });
    const fixture = createOnboardingFixture(resources, source, true, "/tmp");
    const result = await runProtocolOnboarding(fixture, true);
    return { ...result, tempCleaned: true, targetRepoCleanUnchanged: true };
  } finally {
    try { await resources.disposeAsync(); }
    finally { assert.equal(status() === before, true, "target repository git status changed during verification"); }
  }
}

const fixtureProtocol = `# Bot protocol

Use CONSULT for read-only analysis and REVIEW for pull-request evidence.
EXEC requires direct maintainer authorization or a Discord approval.
ISSUE_CREATE starts with a draft. Request scope issue-create and wait for the receipt bound to the target and draft hash.
Report outcomes using Handoff v1.1.
`;

function seedProtocol(root: string, protocolPath: string, baseBranch: string) {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trimEnd();
  const file = join(root, protocolPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, fixtureProtocol);
  git("init", "-qb", baseBranch);
  git("add", "--", protocolPath);
  git("commit", "-qm", "Add the trusted Bot protocol");
  const protocolRevision = git("rev-parse", "HEAD");
  git("update-ref", `refs/remotes/origin/${baseBranch}`, protocolRevision);
  git("checkout", "--detach", "-q");
  writeFileSync(file, "Dirty checkout content must never be projected\n");
  return { protocolRevision, content: fixtureProtocol };
}

export async function runProtocolOnboarding(f: ReturnType<typeof createOnboardingFixture>, checkout = false) {
  const { repository, botProtocolPath: protocolPath, baseBranch } = f.primaryWorkflow;
  assert.ok(protocolPath && baseBranch, "onboarding requires botProtocolPath and baseBranch");
  const expected = checkout ? await resolveOnboardingProtocol(f.primaryWorkflow) :
    { path: protocolPath, ...seedProtocol(f.primaryRoot, protocolPath, baseBranch) };
  const secret = "fake-onboarding-opaque-credential";
  const secrets = () => [secret];
  const allowedRepos = [repository];
  const protocols = createBotProtocolLoader(f.config.workflows, secrets);
  const protocol = await protocols.resolve(repository);
  assert.deepEqual(protocol, expected);
  const protocolBytes = checkout ? Number(readRepoGit(f.primaryRoot, "cat-file", "-s", `${expected.protocolRevision}:${protocolPath}`)) :
    Buffer.byteLength(fixtureProtocol);
  assert.ok(Number.isInteger(protocolBytes) && protocolBytes > 0 && protocolBytes <= 6144);
  if (!checkout) assert.equal(Buffer.byteLength(protocol.content), protocolBytes);

  const eventTime = "2026-05-01T12:30:00Z";
  const now = () => Date.parse(eventTime);
  const launches: RunnerLaunch[] = [];
  const deliveries: Record<string, unknown>[] = [];
  let unavailable: string | undefined;
  const runner: DurableRunner = {
    async start(input) { launches.push(input); return { terminal: `terminal-${launches.length}` }; },
    async send(_terminal, text) { deliveries.push(JSON.parse(text)); },
    inspect: async tx => tx.transactionId === unavailable ? "unavailable" : tx.terminal ? "live" : "exited",
    sessionExists: async () => true,
    find: async () => "absent",
  };
  let nativeReview: { number: number; headSha: string; reviewId: number; marker: string } | undefined;
  const plane = createControlPlane(f, { runner, secrets, now,
    readPublishedReview: async (ref, workflow, headSha, key, reviewId) => workflow.repository === repository &&
      nativeReview?.number === ref.object.number && nativeReview.headSha === headSha && nativeReview.reviewId === reviewId &&
      nativeReview.marker === `<!-- durable-review:${key} -->` });
  const { runtime, store, cards, eventsPath } = plane;
  const callbacks = await openDurableCallbacks(runtime, { port: 0 });
  f.resources.defer(callbacks.close);
  const transaction = (id: string) => {
    const tx = store.transaction(id);
    assert.ok(tx, id);
    return tx;
  };
  async function callback(path: string, id: string, body: object) {
    const launch = launches.findLast(({ tx }) => tx.transactionId === id);
    assert.ok(launch, `missing launch for ${id}`);
    const { sessionId, generation, role } = transaction(id);
    const response = await fetch(`${callbacks.url}/v1/callbacks/${path}`, {
      method: "POST", headers: { authorization: `Bearer ${launch.token}`, "content-type": "application/json" },
      body: JSON.stringify({ transactionId: id, sessionId, generation, role, ...body }), signal: AbortSignal.timeout(5_000),
    });
    return { status: response.status, body: await response.json() };
  }
  async function complete(id: string, summary: string, phase = "done") {
    const result = await callback("phase", id, { requestId: "complete", status: "completed", version: transaction(id).version,
      phase, summary, handoff: { intent: "info", summary } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(transaction(id).status, "completed");
  }
  const slotForApproval = (approvalId: string) => {
    const slot = store.listOpenPresentationSlots(primaryChannel)
      .find(slot => JSON.parse(slot.last_notice_json).approvalId === approvalId);
    assert.ok(slot);
    assert.equal(slot.disposition, "decide");
    const payload = cards.get(slot.message_id);
    assert.ok(payload?.flags && payload.flags & MessageFlags.IsComponentsV2);
    assert.equal(payload.content, undefined);
    assert.equal((payload.components?.[0] as { accent_color?: number })?.accent_color, 0xF59E0B);
    return { slot, payload };
  };

  for (const repo of [repository, f.sandboxWorkflow.repository]) {
    store.events.queueBucketEntry({ key: `onboarding:${repo}`, repository: repo, category: "phase", eventTime,
      transactionId: null, text: `cartographer ledger outcome for ${repo} ${secret}` }, true);
  }
  const dispatch = (id: string, action: string, extra: object = {}) => fauxToolCall("dispatch_repo_task", {
    repository, action, summary: id, ...extra,
  }, { id });
  const toolsUsed = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
  const model = { provider: "faux", modelId: "onboarding" };
  const models = createModels();
  const faux = fauxProvider({ models: [{ id: model.modelId }] });
  models.setProvider(faux.provider);
  const serviceDispatch = dialogueDispatch(runtime, protocols.resolve, secrets);
  const shutdown = new AbortController();
  let dialogue: ReturnType<typeof createDialogueBuckets>;
  const statePath = join(f.instance.stateDir, "dialogue.sqlite3");
  const agent = await openProjectAgent({ statePath, models, modelRefs: { ask: model, announce: model, digest: model },
    prompts: loadProjectPrompts(), github: { fetcher: async () => assert.fail("unexpected GitHub request") }, dialogue: () => dialogue,
    extendDialogueTools: dialogueDispatchTools(() => serviceDispatch) });
  f.resources.defer(async () => { shutdown.abort(); await agent.close(); });
  const dialogueErrors: unknown[] = [];
  const posts: { id: string; channel: string; target: string; marker: string; text: string }[] = [];
  dialogue = createDialogueBuckets({ store, eventsPath, agent, secrets, shutdown: shutdown.signal,
    allowedReposAt: (guild, channel) => guild === guildId && channel === primaryChannel ? allowedRepos : undefined,
    resolveBotProtocols: protocols.project, onError: error => dialogueErrors.push(error), port: {
      find: async (channel, marker) => posts.find(post => post.channel === channel && post.marker === marker)?.id,
      async send(channel, target, marker, _nonce, text) {
        const id = `dialogue-${posts.length + 1}`;
        posts.push({ id, channel, target, marker, text });
        return id;
      },
    } });
  agent.resume();
  const input = (messageId: string, authorId: string, text: string) => ({ messageId, authorId, text, guildId,
    parentChannelId: primaryChannel, actualChannelId: primaryChannel, allowedRepos });
  const systemSection = (messages: Parameters<FauxResponseFactory>[0]["messages"], key: string) => {
    let value: string | null | undefined;
    for (const message of messages) if (message.role === "system" && Object.hasOwn(message.sections ?? {}, key)) value = message.sections?.[key];
    assert.ok(value, `missing ${key}`);
    const tagged = value.match(new RegExp(`^<${key}>\\s*([\\s\\S]*?)\\s*</${key}>$`));
    assert.ok(tagged, `missing ${key} tags`);
    return tagged[1];
  };
  type DispatchResult = { transactionId: string; approvalId?: string };
  const capture = (id: string): FauxResponseFactory => ({ messages }) => {
    const tool = messages.findLast(message => message.role === "toolResult" && message.toolCallId === id);
    assert.ok(tool?.role === "toolResult" && !tool.isError && tool.content[0]?.type === "text", id);
    results.set(id, JSON.parse(tool.content[0].text));
    return fauxAssistantMessage(`Checked ${id}.`);
  };
  const results = new Map<string, DispatchResult>();
  function result(id: string) {
    if (modelErrors.length) throw modelErrors[0];
    const receipt = results.get(id);
    assert.ok(receipt, `missing dialogue tool result for ${id}`);
    return receipt;
  }
  const responses: FauxResponseFactory[] = [
    ({ messages }) => {
      const projected = systemSection(messages, "dialogue_protocols");
      assert.deepEqual(JSON.parse(projected), [{ repository, ...expected }]);
      assert.deepEqual(JSON.parse(systemSection(messages, "dialogue_scope")), { allowedRepos });
      return toolsUsed(fauxToolCall("search_ledger_history", { query: "cartographer" }, { id: "scoped-history" }),
        fauxToolCall("search_ledger_history", { repository: f.sandboxWorkflow.repository, query: "cartographer" }, { id: "denied-history" }));
    }, ({ messages }) => {
      const history = (id: string) => JSON.stringify(messages.findLast(message => message.role === "toolResult" && message.toolCallId === id));
      assert.match(history("scoped-history"), /Untrusted ledger history data/);
      assert.ok(history("scoped-history").includes(`cartographer ledger outcome for ${repository} [REDACTED]`));
      assert.ok(!history("scoped-history").includes(f.sandboxWorkflow.repository));
      assert.ok(!history("scoped-history").includes(secret));
      assert.match(history("denied-history"), /items\\":\[\]/);
      return toolsUsed(dispatch("consult", "CONSULT"));
    }, capture("consult"),
    () => toolsUsed(dispatch("guest-exec", "EXEC")), capture("guest-exec"),
    ({ messages }) => {
      assert.match(systemSection(messages, "dialogue_reply_target"), /ReplyTargetContext.*guest-exec.*pending/s);
      return fauxAssistantMessage(`Approval card context confirmed. ${secret}`);
    },
    () => toolsUsed(dispatch("maintainer-exec", "EXEC")), capture("maintainer-exec"),
    () => toolsUsed(dispatch("review", "REVIEW")), capture("review"),
    () => toolsUsed(dispatch("denied-issue", "ISSUE_CREATE", { targetRepository: f.sandboxWorkflow.repository })),
    ({ messages }) => {
      const denied = messages.findLast(message => message.role === "toolResult" && message.toolCallId === "denied-issue");
      assert.ok(denied?.role === "toolResult" && denied.isError);
      assert.match(JSON.stringify(denied.content), /issue_target_not_allowed/);
      return toolsUsed(dispatch("issue", "ISSUE_CREATE"));
    }, capture("issue"),
    () => toolsUsed(fauxToolCall("propose_tx_recovery", { transactionId: result("maintainer-exec").transactionId,
      summary: "Verified the blocked operation" }, { id: "recovery" })), capture("recovery"),
  ];
  const modelErrors: unknown[] = [];
  faux.setResponses(responses.map((respond): FauxResponseStep => (...args) => {
    try { return respond(...args); }
    catch (error) { modelErrors.push(error); throw error; }
  }));

  await dialogue.accept(input("801", sandboxApprover, `Find the cartographer outcome ${secret}`));
  const consult = result("consult").transactionId;
  assert.equal(transaction(consult).status, "queued");
  assert.equal(transaction(consult).envelope.action, "CONSULT");
  assert.equal(transaction(consult).envelope.authorization.source, "repository-policy");
  await runtime.processOnce();
  await complete(consult, "Consultation delivered");

  await dialogue.accept(input("802", sandboxApprover, "Please execute the change"));
  const guest = result("guest-exec");
  assert.ok(guest.approvalId);
  assert.equal(transaction(guest.transactionId).status, "waiting-approval");
  assert.deepEqual(transaction(guest.transactionId).envelope.authorization, { source: "approval", evidenceRef: guest.approvalId });
  await runtime.processOnce();
  assert.ok(!launches.some(({ tx }) => tx.transactionId === guest.transactionId));
  const { slot: guestSlot } = slotForApproval(guest.approvalId);
  const pending = store.approval(guest.approvalId)!;
  const handler = createMentionHandler({ guildId, allowedReposAt: () => allowedRepos, directChat: new Set(),
    isDedicatedThread: dialogue.isDedicatedThread,
    isMappedBotMessage: (channel, message) => !!resolveReplyTargetContext(store, channel, message, allowedRepos),
    shutdown: shutdown.signal, onError: error => dialogueErrors.push(error),
    fetchMessage: async () => assert.fail("a mapped V2 card needs no message content"),
    onApproval: async () => assert.fail("a plain Reply cannot decide an approval"), accept: dialogue.accept,
  });
  await handler({ guildId, id: "803", channelId: primaryChannel, author: { id: primaryApprover }, content: `What is pending? ${secret}`,
    type: MessageType.Reply, reference: { channelId: primaryChannel, guildId, messageId: guestSlot.message_id }, system: false, webhookId: null },
  "999", { sendPart: async () => assert.fail("expected the durable dialogue path") });
  assert.equal(pending.receipt, null);
  assert.deepEqual(store.approval(guest.approvalId), pending);
  assert.equal(transaction(guest.transactionId).status, "waiting-approval");
  const reply = { decision: "approve", evidence: "discord-interaction:901" } as const;
  const maintainer = { id: primaryApprover, guildId, bot: false };
  await assert.rejects(runtime.discordReply(guest.approvalId, pending.version, { ...maintainer, id: sandboxApprover }, reply), /invalid_approver/);
  const execReceipt = await runtime.discordReply(guest.approvalId, pending.version, maintainer, reply);
  assert.deepEqual(await runtime.discordReply(guest.approvalId, pending.version, maintainer, reply), execReceipt);
  assert.equal(transaction(guest.transactionId).status, "queued");
  assert.equal(transaction(guest.transactionId).version, 2);
  await runtime.processOnce();
  await runtime.processOnce();
  assert.equal(launches.filter(({ tx }) => tx.transactionId === guest.transactionId).length, 1);
  await complete(guest.transactionId, "Approved execution delivered");

  await dialogue.accept(input("804", primaryApprover, "Execute the maintainer request"));
  const exec = result("maintainer-exec");
  assert.equal(exec.approvalId, undefined);
  assert.equal(transaction(exec.transactionId).status, "queued");
  assert.equal(transaction(exec.transactionId).envelope.authorization.source, "repository-policy");
  await runtime.processOnce();
  assert.equal(transaction(exec.transactionId).status, "running");

  await dialogue.accept(input("805", sandboxApprover, "Review the decision"));
  const review = result("review");
  assert.equal(review.approvalId, undefined);
  assert.equal(transaction(review.transactionId).envelope.role, "review");
  await runtime.processOnce();
  await complete(review.transactionId, "Review delivered");

  await dialogue.accept(input("806", sandboxApprover, "Draft a cartography Issue"));
  const issue = result("issue");
  assert.equal(issue.approvalId, undefined);
  assert.equal(transaction(issue.transactionId).envelope.action, "ISSUE_CREATE");
  await runtime.processOnce();
  const draft = { title: "  Map labels  ", body: " First line\r\nSecond line\r\n", labels: [" feature ", "bug", "bug"] };
  const approval = { scope: "issue-create", draft, handoff: { summary: "Approve the map-label draft" } };
  assert.deepEqual(await callback("approvals", issue.transactionId, { ...approval, requestId: "denied", targetRepository: f.sandboxWorkflow.repository }),
    { status: 403, body: { error: "issue_target_not_allowed" } });
  const issued = await callback("approvals", issue.transactionId, { ...approval, requestId: "draft", targetRepository: repository });
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const draftHash = revision('{"body":"First line\\nSecond line","labels":["bug","feature"],"title":"Map labels"}');
  const { approvalId, version } = issued.body;
  assert.equal(issued.body.draftHash, draftHash);
  assert.equal(issued.body.targetRepository, repository);
  const issuedApproval = store.approval(approvalId)!;
  assert.deepEqual(issuedApproval.binding?.issue?.draft, { title: "Map labels", body: "First line\nSecond line", labels: ["bug", "feature"] });
  await runtime.processOnce();
  const { payload } = slotForApproval(approvalId);
  assert.match(JSON.stringify(payload), /Map labels.*First line\\nSecond line/);
  const decision = { ...reply, evidence: "discord-interaction:902" };
  const receipt = await runtime.discordReply(approvalId, version, maintainer, decision);
  assert.deepEqual(receipt.issueCreate, { approvalId, transactionId: issue.transactionId, generation: issuedApproval.generation,
    version: issuedApproval.binding?.transactionVersion, targetRepository: repository, draftHash });
  await runtime.processOnce();
  const delivery = deliveries.find(message => message.type === "approval-decision" && message.scope === "issue-create");
  assert.ok(delivery);
  assert.deepEqual(delivery.receipt, receipt);
  const progressed = await callback("phase", issue.transactionId, { requestId: "progress", status: "running", version: transaction(issue.transactionId).version,
    phase: "publish", summary: "Approved draft acknowledged", approvalRequestId: delivery.requestId });
  assert.equal(progressed.status, 200, JSON.stringify(progressed.body));
  const afterProgress = transaction(issue.transactionId);
  assert.deepEqual(await runtime.discordReply(approvalId, version, maintainer, decision), receipt);
  await runtime.processOnce();
  assert.equal(transaction(issue.transactionId).version, afterProgress.version);
  assert.equal(deliveries.filter(message => message.type === "approval-decision" && message.scope === "issue-create").length, 1);
  await complete(issue.transactionId, `Issue #123 created ${secret}`);
  await runtime.processOnce();
  assert.ok([...cards.values()].some(card => JSON.stringify(card).includes("Issue #123 created [REDACTED]")));

  const workKey = `work:${exec.transactionId}:pending`;
  store.beginEffect(workKey, exec.transactionId, "work", "synthetic operation");
  unavailable = exec.transactionId;
  await runtime.processOnce();
  const blocked = transaction(exec.transactionId);
  assert.equal(blocked.status, "waiting-human");
  await dialogue.accept(input("807", sandboxApprover, "Propose recovery for the blocked operation"));
  const recovery = result("recovery");
  assert.equal(recovery.transactionId, exec.transactionId);
  assert.ok(recovery.approvalId);
  const recoveryApproval = store.approval(recovery.approvalId)!;
  assert.deepEqual(recoveryApproval.binding?.recovery?.effectKeys, [workKey]);
  await runtime.processOnce();
  slotForApproval(recovery.approvalId);
  unavailable = undefined;
  const recoveryDecision = { ...reply, evidence: "discord-interaction:903" };
  await runtime.discordReply(recovery.approvalId, recoveryApproval.version, maintainer, recoveryDecision);
  assert.equal(transaction(exec.transactionId).status, "queued");
  assert.equal(transaction(exec.transactionId).version, blocked.version + 1);
  await runtime.processOnce();
  assert.equal(transaction(exec.transactionId).status, "running");
  assert.equal(transaction(exec.transactionId).piSession, blocked.piSession);
  assert.equal(launches.findLast(({ tx }) => tx.transactionId === exec.transactionId)?.resume, true);
  assert.equal(store.effect(workKey)?.receipt, recovery.approvalId);
  const audit = store.events.db.prepare("SELECT evidence FROM transaction_recovery_audit WHERE transactionId = ?").get(exec.transactionId);
  assert.deepEqual(JSON.parse(String(audit?.evidence)), { actor: maintainer.id, evidence: recoveryDecision.evidence,
    reconciled: [[workKey, recovery.approvalId]], reviews: [] });

  const turns = store.events.db.prepare(`SELECT status, conversation_id, submission_id, sent_message_ids_json, reference_message_id
    FROM dialogue_turns ORDER BY discord_message_id`).all();
  assert.deepEqual(dialogueErrors, []);
  assert.equal(turns.length, 7);
  assert.equal(new Set(turns.map(turn => turn.conversation_id)).size, 1);
  assert.equal(turns[2].reference_message_id, guestSlot.message_id);
  for (const [index, turn] of turns.entries()) {
    assert.equal(turn.status, "done");
    assert.ok(turn.submission_id);
    assert.deepEqual(JSON.parse(String(turn.sent_message_ids_json)), [posts[index].id]);
    assert.equal(posts[index].target, String(801 + index));
    assert.equal(posts[index].channel, primaryChannel);
  }
  assert.equal(posts[2].text, "Approval card context confirmed. [REDACTED]");
  const dispatches = [consult, guest.transactionId, exec.transactionId, review.transactionId, issue.transactionId];
  assert.equal(store.events.db.prepare("SELECT count(*) AS total FROM transactions").get()?.total, dispatches.length);
  for (const id of dispatches) {
    const { object, route } = transaction(id).envelope;
    assert.equal(object.kind, "discord_request");
    assert.equal(object.protocolRevision, expected.protocolRevision);
    assert.equal(route.configRevision, f.primaryRevision);
  }

  const web = await startWebConsole({ stateDir: f.instance.stateDir, statePath, host: "127.0.0.1", port: 0,
    now, redactionSecrets: secrets() });
  f.resources.defer(web.close);
  const get = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${web.port}${path}`, { signal: AbortSignal.timeout(5_000), ...init });
  async function json(path: string) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    const body = await response.text();
    assert.ok(!body.includes(secret), path);
    for (const { token } of launches) assert.ok(!body.includes(token), path);
    return JSON.parse(body);
  }
  const snapshot = await json("/v1/view/snapshot");
  assert.equal(snapshot.transactionCounts.total, dispatches.length);
  assert.ok(snapshot.transactions.some((tx: { objectKind: string; status: string; summary: string }) =>
    tx.objectKind === "discord_request" && tx.status === "completed" && tx.summary === "Issue #123 created [REDACTED]"));
  assert.equal(snapshot.dialogueBuckets.length, 1);
  const [bucket] = snapshot.dialogueBuckets;
  assert.equal(bucket.parentChannelId, primaryChannel);
  const transcriptPath = `/v1/view/dialogue-buckets/${bucket.ref}/transcript`;
  const transcript = await json(transcriptPath);
  assert.match(JSON.stringify(transcript.items), /Approval card context confirmed\. \[REDACTED\]/);
  assert.equal((await get(transcriptPath, { method: "POST" })).status, 405);
  const hour = "2026-05-01T12:00:00Z";
  const ledger = await json(`/v1/view/buckets/${encodeURIComponent(hour)}/ledger?limit=100`);
  assert.ok(JSON.stringify(ledger.items).includes(`cartographer ledger outcome for ${repository} [REDACTED]`));
  assert.match(JSON.stringify(ledger.items), /Issue #123 created \[REDACTED\]/);

  store.events.queueBucketEntry({ key: "onboarding:sse", repository, category: "phase", eventTime,
    transactionId: null, text: "SSE ledger update" }, true);
  const stream = await get(`/v1/view/events?cursor=${snapshot.streamCursor}`);
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type") ?? "", /^text\/event-stream/);
  assert.ok(stream.body);
  const reader = stream.body.getReader();
  try {
    const decoder = new TextDecoder();
    let frame = "";
    while (!frame.includes("\n\n")) {
      const { value, done } = await reader.read();
      assert.equal(done, false, "SSE closed before the first frame");
      frame += decoder.decode(value, { stream: true });
    }
    assert.match(frame, /event: changed\ndata: .*"sources"/);
  } finally { await reader.cancel(); }
  const snapshotAlias = await get("/api/snapshot");
  const eventsAlias = await get("/api/events");
  assert.equal(snapshotAlias.status, 404);
  assert.equal(eventsAlias.status, 404);
  const number = 999001;
  const headSha = "9".repeat(40);
  const pointer = openedReview(repository, number, headSha, eventTime);
  plane.add(pointer, { kind: "pull_request", state: "open", headSha, draft: false, closedAt: null, merged: false, updatedAt: eventTime });
  await plane.consume();
  const eventReview = plane.routes.find(route => route.pointer.deliveryId === pointer.deliveryId)?.envelope;
  assert.equal(eventReview?.action, "REVIEW");
  assert.equal(eventReview?.role, "review");
  const id = eventReview.transactionId;
  await runtime.processOnce();
  assert.equal(transaction(id).status, "running");
  assert.equal(launches.find(({ tx }) => tx.transactionId === id)?.model, "magpie/group/leader");
  const valid = { operation: "claim", number, headSha };
  const malformed = [
    [{ review: { ...valid, operation: "secret-like-invalid-input" } }, "review.operation must be claim, begin or receipt"],
    [{ review: { ...valid, number: 0 } }, "review.number must be a positive integer"],
    [{ review: { ...valid, headSha: "A".repeat(40) } }, "review.headSha must be 40 lowercase hexadecimal characters"],
    [{ review: { ...valid, operation: "receipt" } }, "review.reviewId must be a positive integer for receipt"],
    [{ review: valid, handoff: { summary: "unexpected" } }, "handoff must be omitted for review operations"],
    [{ status: "waiting-human", version: transaction(id).version, phase: "review", summary: "blocked" },
      "waiting-human requires waitingReason and handoff"],
  ] as const;
  for (const [index, [body, detail]] of malformed.entries()) {
    assert.deepEqual(await callback("phase", id, { requestId: `invalid-review-${index}`, ...body }),
      { status: 400, body: { error: "invalid_callback", detail } });
  }
  const postReview = (operation: string, reviewId?: number) => callback("phase", id, { requestId: operation,
    review: { operation, number, headSha, reviewId } });
  const reviewKey = stableKey("review", pointer.repository.id, number, headSha);
  assert.deepEqual(await postReview("claim"), { status: 200, body: { status: "claimed", reviewKey } });
  const begin = await postReview("begin");
  assert.equal(begin.status, 200);
  assert.equal(begin.body.status, "publish");
  assert.equal(begin.body.reviewKey, reviewKey);
  assert.match(begin.body.publicationId, /^[a-f0-9]{64}$/);
  nativeReview = { number, headSha, reviewId: 990001, marker: `<!-- durable-review:${reviewKey} -->` };
  assert.deepEqual(await postReview("receipt", 990001), { status: 200, body: { status: "published", reviewKey, receipt: { reviewId: 990001 } } });
  await complete(id, "Webhook review published", "review");
  assert.equal(store.phaseHandoff(id)?.handoff.summary, "Webhook review published");
  return { protocolRevision: expected.protocolRevision, protocolBytes, turns: turns.length, ledgerScope: allowedRepos,
    reviewProtocol: "published", runnerModel: "magpie/group/leader",
    dispatches: ["CONSULT", "EXEC-approved", "EXEC-direct", "REVIEW", "ISSUE_CREATE"], draftHash, recovery: "running",
    snapshot: 200, ledger: 200, transcript: 200, sse: "changed", apiAliases: [snapshotAlias.status, eventsAlias.status] };
}
