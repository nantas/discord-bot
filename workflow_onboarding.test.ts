import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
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
import { routeIssue, type IssueState, type ObjectRef, type ObjectState, type PullRequestState, type ReadObject, type Workflow } from "./event_router.ts";
import type { RouteIntent } from "./event_store.ts";
import { readNativeConfig, type NativeConfig } from "./native_config.ts";
import { openProjectAgent } from "./project_agent.ts";
import { loadProjectPrompts } from "./project_prompts.ts";
import { normalizePointer } from "./relay/pointer.ts";
import { startWebConsole } from "./web/server.ts";

const primaryRepo = { id: 44, fullName: "hardpixel-games/dwbonk-design" };
const sandboxRepo = { id: 83, fullName: "sandbox/field-lab" };
const repoRoot = "/Volumes/Shuttle/projects/hardpixel-games/dwbonk-design";
const protocolPath = ".agents/skills/dwbonk-design-domain/bot-protocol.md";
const hostSkill = "/Users/nantas-agent/.agents/skills/nantas-mode/SKILL.md";
const primaryFile = readFileSync(new URL("./config/workflows/dwbonk-design.json", import.meta.url), "utf8");
const globalFile = new URL("./config/control-plane.json", import.meta.url);
const document = new URL("./docs/architecture/workflow-config-schema.md", import.meta.url);
const updatedAt = "2026-05-01T00:00:00Z";
const guildId = "70";
const primaryChannel = "71";
const sandboxChannel = "72";
const primaryApprover = "51";
const sandboxApprover = "52";
const issueState: IssueState = { kind: "issue", state: "open", stage: null, labels: [], updatedAt };
const revision = (text: string) => createHash("sha256").update(text).digest("hex");

function fixture(context: TestContext, checkout?: { repoRoot: string; tempRoot: string }) {
  const directory = realpathSync(mkdtempSync(join(checkout?.tempRoot ?? tmpdir(), "workflow-onboarding-")));
  const resources = new AsyncDisposableStack();
  resources.defer(() => rmSync(directory, { force: true, recursive: true }));
  context.after(() => resources.disposeAsync());
  const primaryRoot = checkout?.repoRoot ?? join(directory, "primary");
  if (!checkout) mkdirSync(primaryRoot);
  const sandboxRoot = join(directory, "sandbox");
  const hostSkillsRoot = join(directory, "host-skills");
  const primarySkill = join(hostSkillsRoot, "nantas-mode/SKILL.md");
  const sandboxSkill = join(sandboxRoot, ".agents/skills/field-lab/SKILL.md");
  for (const entry of [primarySkill, sandboxSkill]) {
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, "synthetic entry skill");
  }

  const sandbox = {
    version: 1,
    repository: sandboxRepo.fullName,
    repoRoot: sandboxRoot,
    entrySkill: sandboxSkill,
    identityProfiles: { execution: "local-agent", review: "grok-bot" },
    discordChannel: "field-lab",
    approval: { approverGroup: "lab-leads", discord: true, github: true },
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
  const primaryText = checkout ? primaryFile : primaryFile
    .replace(JSON.stringify(hostSkill), JSON.stringify(primarySkill))
    .replace(JSON.stringify(repoRoot), JSON.stringify(primaryRoot));
  const sandboxText = JSON.stringify(sandbox);
  writeFileSync(primaryPath, primaryText);
  writeFileSync(sandboxPath, sandboxText);
  const global = JSON.parse(readFileSync(globalFile, "utf8")) as NativeConfig["global"];
  writeFileSync(globalConfig, JSON.stringify({ ...global, discordPresentation: { ...global.discordPresentation, mode: "channel" } }));
  const instance: NativeConfig["instance"] = {
    version: 1, stateDir: join(directory, "state"), globalConfig, workflowConfigs: [primaryPath, sandboxPath],
    trustedRoots: [primaryRoot, sandboxRoot, checkout ? dirname(hostSkill) : hostSkillsRoot],
    githubApps: { "local-agent": { ghProfile: "local-agent" }, "grok-bot": { ghProfile: "grok-bot" } },
    approverGroups: {
      "dwbonk-maintainers": { discordUserIds: [primaryApprover], githubUserIds: ["61"] },
      "lab-leads": { discordUserIds: [sandboxApprover], githubUserIds: ["62"] },
    },
    discord: { guildId, channelIds: { "dwbonk-design": primaryChannel, "field-lab": sandboxChannel }, secretRef: "env:TEST_DISCORD" },
    relay: { baseUrl: "https://relay.example.test/", consumerId: "workflow-onboarding", secretRef: "env:TEST_RELAY" },
    magpie: { baseUrl: "http://127.0.0.1:3425/v1", model: "group/fake", secretRef: "env:TEST_MAGPIE" },
    web: {},
  };
  mkdirSync(instance.stateDir);
  writeFileSync(path, JSON.stringify(instance), { mode: 0o600 });
  const config = readNativeConfig(path);
  const primaryWorkflow = config.workflows.get(primaryRepo.fullName);
  const sandboxWorkflow = config.workflows.get(sandboxRepo.fullName);
  assert.ok(primaryWorkflow && sandboxWorkflow);
  return { config, instance, path, primaryRoot, primarySkill, primaryWorkflow, primaryRevision: revision(primaryText), resources,
    sandbox, sandboxPath, sandboxWorkflow, sandboxRevision: revision(sandboxText) };
}

test("the checked-in deployment workflow matches the documented example and loads through the workflow schema", (context) => {
  const markdown = readFileSync(document, "utf8");
  const example = markdown.match(/^## dwbonk-design 完整实例\r?\n[\s\S]*?^```json\r?\n([\s\S]*?)\r?\n```/m);
  assert.ok(example, "documented workflow example is missing");
  const checkedIn = JSON.parse(primaryFile);
  assert.equal(example[1] + "\n", primaryFile);
  assert.equal(checkedIn.repository, primaryRepo.fullName);
  assert.equal(checkedIn.repoRoot, repoRoot);
  assert.equal(checkedIn.baseBranch, "dev");
  assert.equal(checkedIn.botProtocolPath, ".agents/skills/dwbonk-design-domain/bot-protocol.md");
  assert.equal(Object.hasOwn(checkedIn, "allowedIssueTargetRepos"), false);
  assert.equal(checkedIn.trustProjectResources, true);
  assert.equal(checkedIn.entrySkill, hostSkill);
  assert.deepEqual(checkedIn.issue.overrides, []);

  const f = fixture(context);
  assert.deepEqual(f.primaryWorkflow, { ...checkedIn, repoRoot: f.primaryRoot, entrySkill: f.primarySkill,
    allowedIssueTargetRepos: [primaryRepo.fullName], configRevision: f.primaryRevision });
  assert.equal(Object.hasOwn(f.sandboxWorkflow, "baseBranch"), false);
  assert.equal(f.sandboxWorkflow.trustProjectResources, undefined);
  writeFileSync(f.sandboxPath, JSON.stringify({ ...f.sandbox, trustProjectResources: false }));
  assert.equal(readNativeConfig(f.path).workflows.get(sandboxRepo.fullName)?.trustProjectResources, false);
  writeFileSync(f.sandboxPath, JSON.stringify({ ...f.sandbox, trustProjectResources: "true" }));
  assert.throws(() => readNativeConfig(f.path), /仓库配置\[1\]\.trustProjectResources/);

  writeFileSync(f.sandboxPath, JSON.stringify({ ...f.sandbox, baseBranch: "release.lock/dev" }));
  assert.throws(() => readNativeConfig(f.path), /仓库配置\[1\]\.baseBranch/);
});

test("all 48 checked-in Issue matrix cells return the documented action, route coordinates and description", (context) => {
  const { primaryWorkflow, primaryRevision } = fixture(context);
  const stages = [null, "draft", "ready", "in-progress", "in-review", "acceptance", "done", "dropped"];
  const expected = [
    ["type:design-feedback", "CONSULT CONSULT EXEC NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY"],
    ["type:design-proposal", "CONSULT CONSULT EXEC NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY"],
    ["type:requirement", "NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY CONSULT NOTIFY NOTIFY"],
    ["type:tooling", "CONSULT CONSULT EXEC NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY"],
    ["type:test", "NOTIFY NOTIFY EXEC NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY"],
    ["type:work-package", "SILENT SILENT SILENT SILENT SILENT SILENT NOTIFY NOTIFY"],
  ] as const;
  type IssueAction = Exclude<keyof Workflow["actions"], "REVIEW">;
  assert.deepEqual(primaryWorkflow.issue.stageKeys, stages.map((stage) => stage ?? "(空)"));
  assert.deepEqual(Object.keys(primaryWorkflow.issue.matrix).sort(), expected.map(([label]) => label).sort());
  for (const [label, row] of expected) {
    const actions = row.split(" ") as IssueAction[];
    for (const [index, stage] of stages.entries()) {
      const action = actions[index];
      const description = primaryWorkflow.actions[action];
      assert.deepEqual(routeIssue(primaryWorkflow, { ...issueState, labels: [label, "unrelated"], stage }), {
        action, description, route: { configRevision: primaryRevision, matchKind: "matrix", issueType: label, issueStage: stage ?? "(空)" },
      }, `${label} / ${stage ?? "(空)"}`);
    }
  }
});

test("the four Issue anomalies fall back to NOTIFY with the selected stage and exact reason", (context) => {
  const { primaryWorkflow, primaryRevision } = fixture(context);
  for (const [labels, stage, fallbackReason, issueStage] of [
    [[], "draft", "missing_type", "draft"],
    [["type:design-feedback", "type:tooling"], "ready", "conflicting_type", "ready"],
    [["type:unrecognized"], "acceptance", "unknown_type", "acceptance"],
    [["type:tooling"], "unrecognized", "unknown_stage", "(空)"],
  ] as const) {
    assert.deepEqual(routeIssue(primaryWorkflow, { ...issueState, labels: [...labels], stage }), {
      action: "NOTIFY", description: primaryWorkflow.actions.NOTIFY,
      route: { configRevision: primaryRevision, matchKind: "fallback", issueType: null, issueStage, fallbackReason },
    }, fallbackReason);
  }
});

function controlPlane(f: ReturnType<typeof fixture>, { runner, secrets = () => [], now = Date.now }: {
  runner?: DurableRunner; secrets?: () => string[]; now?: () => number;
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
    thread: async () => assert.fail("unexpected thread creation in channel mode"),
    async edit(_channel, id, message) {
      assert.ok(runner && cards.has(id), "unexpected message edit");
      cards.set(id, renderNoticePayload(message, true));
    },
  }, secrets);
  runtime = new DurableRuntime({ bus, store, config: f.config, readObject, readLifecycle: async () => true,
    readRelated: async () => assert.fail("unexpected related PR lookup"), readReview: async () => assert.fail("unexpected review lookup"),
    readPublishedReview: async () => assert.fail("unexpected published review lookup"),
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

test("ordinary, bot-authored, draft and closed unsubscribed PRs persist frozen REVIEW envelopes", async (context) => {
  const f = fixture(context);
  const plane = controlPlane(f);
  const cases = [
    { author: "User", draft: false, closed: false },
    { author: "Bot", draft: false, closed: false },
    { author: "User", draft: true, closed: false },
    { author: "User", draft: false, closed: true },
  ];
  for (const [index, { author, draft, closed }] of cases.entries()) {
    const number = index + 1;
    const headSha = `${number}`.repeat(40);
    const action = closed ? "closed" : "opened";
    const state: PullRequestState = { kind: "pull_request", state: closed ? "closed" : "open", headSha, draft, merged: false,
      closedAt: closed ? updatedAt : null, updatedAt };
    const body = Buffer.from(JSON.stringify({ action, repository: { id: primaryRepo.id, full_name: primaryRepo.fullName },
      pull_request: { number, user: { type: author, login: author === "Bot" ? "fixture[bot]" : "fixture-human" },
        draft, state: state.state, closed_at: state.closedAt, merged: state.merged, updated_at: updatedAt, head: { sha: headSha } },
    }));
    const pointer = normalizePointer(body, `pr-${number}`, "pull_request", updatedAt);
    assert.ok(pointer);
    plane.add({ ...pointer, sequence: number }, state);
  }
  await plane.consume();
  assert.equal(plane.routes.length, cases.length);
  for (const [index, intent] of plane.routes.entries()) {
    const number = index + 1;
    const { envelope } = intent;
    assert.ok(envelope, `PR #${number} has no frozen envelope`);
    const { eventKey } = envelope.event;
    assert.match(eventKey, /^[a-f0-9]{64}$/);
    assert.match(envelope.transactionId, /^[a-f0-9]{64}$/);
    assert.match(envelope.requestId, /^[a-f0-9]{64}$/);
    assert.deepEqual(envelope, {
      version: 1, transactionId: envelope.transactionId, requestId: intent.requestId, repository: primaryRepo.fullName,
      object: { kind: "pull_request", number, headSha: `${number}`.repeat(40) }, action: "REVIEW", role: "review",
      description: f.primaryWorkflow.actions.REVIEW, route: { configRevision: f.primaryRevision },
      event: { deliveryId: `pr-${number}`, eventKey, name: "pull_request", action: cases[index].closed ? "closed" : "opened" },
      authorization: { source: "repository-policy", evidenceRef: `event-bus:${eventKey}:${f.primaryRevision}` },
    });
    assert.deepEqual(plane.store.transaction(envelope.transactionId)?.envelope, envelope);
  }
});

test("two independent workflows share one control plane with distinct routing, Discord channels and approval groups", async (context) => {
  const f = fixture(context);
  assert.deepEqual([...f.config.workflows.keys()], [primaryRepo.fullName, sandboxRepo.fullName]);
  assert.notEqual(f.primaryRevision, f.sandboxRevision);
  assert.deepEqual(f.sandboxWorkflow, { ...f.sandbox, allowedIssueTargetRepos: [sandboxRepo.fullName], configRevision: f.sandboxRevision });
  const plane = controlPlane(f);
  // The exact same labels and stage select different matrix actions in the two repositories.
  const labeled = { ...issueState, labels: ["type:tooling", "lab/experiment"], stage: "draft" };
  const unlabeled = { ...issueState, stage: "draft" };
  const verified = { ...labeled, stage: "verified" };
  const cases = [
    { repository: primaryRepo, number: 1, state: labeled },
    { repository: sandboxRepo, number: 1, state: labeled },
    { repository: primaryRepo, number: 2, state: unlabeled },
    { repository: sandboxRepo, number: 2, state: unlabeled },
    { repository: sandboxRepo, number: 3, state: verified },
  ];
  for (const [index, { repository, number, state }] of cases.entries()) {
    plane.add({ sequence: index + 1, deliveryId: `issue-${index + 1}`, receivedAt: updatedAt, repository,
      object: { kind: "issue", number }, event: "issues", action: "opened" }, state);
  }
  await plane.consume();
  assert.deepEqual(plane.routes.map(({ ref, decision }) => [ref.repository.fullName, ref.object.number, decision.action]), [
    [primaryRepo.fullName, 1, "CONSULT"], [sandboxRepo.fullName, 1, "EXEC"], [primaryRepo.fullName, 2, "NOTIFY"],
    [sandboxRepo.fullName, 2, "CONSULT"], [sandboxRepo.fullName, 3, "NOTIFY"],
  ]);
  assert.deepEqual(routeIssue(f.sandboxWorkflow, { ...labeled, stage: null }), {
    action: "SILENT", description: f.sandbox.actions.SILENT,
    route: { configRevision: f.sandboxRevision, matchKind: "matrix", issueType: "lab/experiment", issueStage: "untriaged" },
  });
  assert.deepEqual(plane.sends.map(({ channel, content }) => [channel, content.split("\n")[0].trim()]), [
    [primaryChannel, `仅知会 · ${primaryRepo.fullName}#2`],
    [sandboxChannel, `仅知会 · ${sandboxRepo.fullName}#3`],
  ]);

  const [primary, sandbox, primaryFallback, sandboxFallback, sandboxNotify] = plane.routes;
  assert.equal(primaryFallback.envelope, undefined);
  assert.equal(sandboxNotify.envelope, undefined);
  for (const [intent, action, description, route] of [
    [primary, "CONSULT", f.primaryWorkflow.actions.CONSULT,
      { configRevision: f.primaryRevision, matchKind: "matrix", issueType: "type:tooling", issueStage: "draft" }],
    [sandbox, "EXEC", "Reproduce the lab result.",
      { configRevision: f.sandboxRevision, matchKind: "matrix", issueType: "lab/experiment", issueStage: "draft" }],
    [sandboxFallback, "CONSULT", "Inspect the field report.",
      { configRevision: f.sandboxRevision, matchKind: "fallback", issueType: null, issueStage: "draft", fallbackReason: "missing_type" }],
  ] as const) {
    const envelope = intent.envelope;
    assert.ok(envelope);
    assert.deepEqual({ repository: envelope.repository, object: envelope.object, action: envelope.action, role: envelope.role,
      description: envelope.description, route: envelope.route }, {
      repository: intent.ref.repository.fullName, object: intent.ref.object, action, role: "execution", description, route,
    });
    assert.deepEqual(plane.store.transaction(envelope.transactionId)?.envelope, envelope);
  }
  assert.notEqual(primary.envelope?.transactionId, sandbox.envelope?.transactionId);

  for (const [intent, group, allowed, denied, channel] of [
    [primary, "dwbonk-maintainers", primaryApprover, sandboxApprover, primaryChannel],
    [sandbox, "lab-leads", sandboxApprover, primaryApprover, sandboxChannel],
  ] as const) {
    const tx = plane.store.transaction(intent.envelope!.transactionId);
    assert.ok(tx);
    const workflow = plane.runtime.workflow(tx);
    assert.equal(workflow?.approval.approverGroup, group);
    const { approvalId, version } = plane.store.openApproval(tx, "work-approval", "work", "Proceed?", workflow!.approval.approverGroup, tx.observed);
    const approval = plane.store.approval(approvalId);
    assert.ok(approval);
    await plane.presentation.approval(plane.store.transaction(tx.transactionId)!, approval);
    assert.equal(plane.sends.at(-1)?.channel, channel);
    assert.equal(JSON.parse(plane.store.listOpenPresentationSlots(channel).find(slot => slot.disposition === "decide")!.last_notice_json).approvalId, approvalId);

    const reply = { decision: "approve", evidence: "synthetic Discord approval" } as const;
    await assert.rejects(plane.runtime.discordReply(approvalId, version, { id: denied, guildId, bot: false }, reply), /invalid_approver/);
    assert.equal(plane.store.approval(approvalId)?.receipt, null);
    const receipt = await plane.runtime.discordReply(approvalId, version, { id: allowed, guildId, bot: false }, reply);
    assert.equal(receipt.actor, allowed);
    assert.equal(receipt.decision, "approve");
    assert.equal(receipt.channel, "discord");
  }
});

test("an independent instance accepts custom identity aliases and rejects invalid role mappings", (context) => {
  const f = fixture(context);
  const identityProfiles = { execution: "lab-execution", review: "lab-review" };
  const githubApps = { "lab-execution": { ghProfile: "local-agent" }, "lab-review": { ghProfile: "grok-bot" } };
  const instance = { ...f.instance, workflowConfigs: [f.sandboxPath], trustedRoots: [f.sandbox.repoRoot], githubApps };
  writeFileSync(f.path, JSON.stringify(instance));
  const saveRoles = (profiles: Workflow["identityProfiles"]) => writeFileSync(f.sandboxPath, JSON.stringify({ ...f.sandbox, identityProfiles: profiles }));
  saveRoles(identityProfiles);
  assert.deepEqual(readNativeConfig(f.path).workflows.get(sandboxRepo.fullName)?.identityProfiles, identityProfiles);

  saveRoles({ execution: identityProfiles.review, review: identityProfiles.execution });
  assert.throws(() => readNativeConfig(f.path), /执行角色必须引用 local-agent/);
  saveRoles({ ...identityProfiles, review: "missing" });
  assert.throws(() => readNativeConfig(f.path), /审查角色必须引用 grok-bot/);
  saveRoles(identityProfiles);
  writeFileSync(f.path, JSON.stringify({ ...instance, githubApps: { ...githubApps, duplicate: { ghProfile: "local-agent" } } }));
  assert.throws(() => readNativeConfig(f.path), /GitHub App 配置必须相互独立/);
});

const fixtureProtocol = `# Bot protocol

Use CONSULT for read-only analysis and REVIEW for pull-request evidence.
EXEC requires direct maintainer authorization or a Discord approval.
ISSUE_CREATE starts with a draft. Request scope issue-create and wait for the receipt bound to the target and draft hash.
Report outcomes using Handoff v1.1.
`;

function seedProtocol(root: string) {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trimEnd();
  const file = join(root, protocolPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, fixtureProtocol);
  git("init", "-qb", "dev");
  git("add", "--", protocolPath);
  git("commit", "-qm", "Add the trusted Bot protocol");
  const protocolRevision = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/dev", protocolRevision);
  git("checkout", "--detach", "-q");
  writeFileSync(file, "Dirty checkout content must never be projected\n");
  return { protocolRevision, content: fixtureProtocol };
}

export async function runProtocolOnboarding(context: TestContext, checkout?: {
  repoRoot: string; tempRoot: string; protocolRevision: string; protocolBytes: number;
}) {
  const f = fixture(context, checkout);
  const expected = checkout ? {
    protocolRevision: checkout.protocolRevision,
    content: execFileSync("git", ["--no-replace-objects", "show", `${checkout.protocolRevision}:${protocolPath}`],
      { cwd: checkout.repoRoot, encoding: "utf8" }),
  } : seedProtocol(f.primaryRoot);
  const secret = "fake-onboarding-opaque-credential";
  const secrets = () => [secret];
  const repository = primaryRepo.fullName;
  const allowedRepos = [repository];
  const protocols = createBotProtocolLoader(f.config.workflows, secrets);
  const protocol = await protocols.resolve(repository);
  assert.deepEqual(protocol, { path: protocolPath, ...expected });
  const protocolBytes = Buffer.byteLength(expected.content);
  assert.equal(protocolBytes, checkout?.protocolBytes ?? Buffer.byteLength(fixtureProtocol));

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
  const { runtime, store, cards, eventsPath } = controlPlane(f, { runner, secrets, now });
  const callbacks = await openDurableCallbacks(runtime, { port: 0 });
  f.resources.defer(callbacks.close);
  const transaction = (id: string) => {
    const tx = store.transaction(id);
    assert.ok(tx, id);
    return tx;
  };
  async function callback(path: string, id: string, body: object) {
    const launch = launches.find(({ tx }) => tx.transactionId === id);
    assert.ok(launch, `missing launch for ${id}`);
    const { sessionId, generation, role } = transaction(id);
    const response = await fetch(`${callbacks.url}/v1/callbacks/${path}`, {
      method: "POST", headers: { authorization: `Bearer ${launch.token}`, "content-type": "application/json" },
      body: JSON.stringify({ transactionId: id, sessionId, generation, role, ...body }), signal: AbortSignal.timeout(5_000),
    });
    return { status: response.status, body: await response.json() };
  }
  async function complete(id: string, summary: string) {
    const result = await callback("phase", id, { requestId: "complete", status: "completed", version: transaction(id).version,
      phase: "done", summary, handoff: { intent: "info", summary } });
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

  for (const repo of [repository, sandboxRepo.fullName]) {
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
      assert.deepEqual(JSON.parse(projected), [{ repository, path: protocolPath, ...expected }]);
      assert.deepEqual(JSON.parse(systemSection(messages, "dialogue_scope")), { allowedRepos });
      return toolsUsed(fauxToolCall("search_ledger_history", { query: "cartographer" }, { id: "scoped-history" }),
        fauxToolCall("search_ledger_history", { repository: sandboxRepo.fullName, query: "cartographer" }, { id: "denied-history" }));
    }, ({ messages }) => {
      const history = (id: string) => JSON.stringify(messages.findLast(message => message.role === "toolResult" && message.toolCallId === id));
      assert.match(history("scoped-history"), /Untrusted ledger history data.*cartographer ledger outcome for hardpixel-games\/dwbonk-design.*\[REDACTED\]/);
      assert.ok(!history("scoped-history").includes(sandboxRepo.fullName));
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
    () => toolsUsed(dispatch("denied-issue", "ISSUE_CREATE", { targetRepository: sandboxRepo.fullName })),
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
  assert.deepEqual(await callback("approvals", issue.transactionId, { ...approval, requestId: "denied", targetRepository: sandboxRepo.fullName }),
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
  assert.equal(transaction(exec.transactionId).status, "running");
  assert.equal(transaction(exec.transactionId).version, blocked.version + 1);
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
  assert.match(JSON.stringify(ledger.items), /cartographer ledger outcome for hardpixel-games\/dwbonk-design \[REDACTED\]/);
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
  return { protocolRevision: expected.protocolRevision, protocolBytes, turns: turns.length, ledgerScope: allowedRepos,
    dispatches: ["CONSULT", "EXEC-approved", "EXEC-direct", "REVIEW", "ISSUE_CREATE"], draftHash, recovery: "running",
    snapshot: 200, ledger: 200, transcript: 200, sse: "changed", apiAliases: [snapshotAlias.status, eventsAlias.status] };
}

test("dwbonk-design protocol onboarding links Discord dialogue, dispatch, recovery and the loopback Web Console", { timeout: 20_000 }, async context => {
  await runProtocolOnboarding(context);
});

test("control-plane production TypeScript contains no dwbonk or hardpixel repository literals", () => {
  const root = fileURLToPath(new URL("./", import.meta.url));
  const files = globSync(["*.ts", "web/**/*.ts", "relay/**/*.ts"], { cwd: root, exclude: ["**/*.test.ts", "**/*.d.ts"] });
  for (const entry of ["native_config.ts", "event_router.ts", "event_bus.ts", "event_github.ts", "durable_runtime.ts",
    "durable_store.ts", "durable_discord.ts", "discord_bot.ts"]) assert.ok(files.includes(entry), `missing static scan target ${entry}`);
  for (const file of files) {
    const path = join(root, file);
    assert.doesNotMatch(readFileSync(path, "utf8"), /dwbonk|hardpixel/i, `${relative(root, path)} contains a repository-specific literal`);
  }
});
