import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createDurablePresentation } from "./durable_discord.ts";
import { DurableRuntime } from "./durable_runtime.ts";
import { DurableStore } from "./durable_store.ts";
import { EventBus } from "./event_bus.ts";
import type { SequencedEvent } from "./event_relay.ts";
import { routeIssue, type IssueState, type ObjectRef, type ObjectState, type PullRequestState, type ReadObject, type Workflow } from "./event_router.ts";
import type { RouteIntent } from "./event_store.ts";
import { readNativeConfig, type NativeConfig } from "./native_config.ts";
import { normalizePointer } from "./relay/pointer.ts";

const primaryRepo = { id: 44, fullName: "hardpixel-games/dwbonk-design" };
const sandboxRepo = { id: 83, fullName: "sandbox/field-lab" };
const repoRoot = "/Volumes/Shuttle/projects/hardpixel-games/dwbonk-design";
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

function fixture(context: TestContext) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "workflow-onboarding-")));
  context.after(() => rmSync(directory, { force: true, recursive: true }));
  const primaryRoot = join(directory, "primary");
  mkdirSync(primaryRoot);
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
  const primaryText = primaryFile
    .replace(JSON.stringify(hostSkill), JSON.stringify(primarySkill))
    .replace(JSON.stringify(repoRoot), JSON.stringify(primaryRoot));
  const sandboxText = JSON.stringify(sandbox);
  writeFileSync(primaryPath, primaryText);
  writeFileSync(sandboxPath, sandboxText);
  const global = JSON.parse(readFileSync(globalFile, "utf8")) as NativeConfig["global"];
  writeFileSync(globalConfig, JSON.stringify({ ...global, discordPresentation: { ...global.discordPresentation, mode: "channel" } }));
  const instance: NativeConfig["instance"] = {
    version: 1, stateDir: join(directory, "state"), globalConfig, workflowConfigs: [primaryPath, sandboxPath],
    trustedRoots: [primaryRoot, sandboxRoot, hostSkillsRoot],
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
  writeFileSync(path, JSON.stringify(instance), { mode: 0o600 });
  const config = readNativeConfig(path);
  const primaryWorkflow = config.workflows.get(primaryRepo.fullName);
  const sandboxWorkflow = config.workflows.get(sandboxRepo.fullName);
  assert.ok(primaryWorkflow && sandboxWorkflow);
  return { config, directory, instance, path, primaryRoot, primarySkill, primaryWorkflow, primaryRevision: revision(primaryText),
    sandbox, sandboxPath, sandboxWorkflow, sandboxRevision: revision(sandboxText) };
}

test("the checked-in deployment workflow matches the documented example and loads through the workflow schema", (context) => {
  const markdown = readFileSync(document, "utf8");
  const example = markdown.match(/^## dwbonk-design 完整实例\r?\n[\s\S]*?^```json\r?\n([\s\S]*?)\r?\n```/m);
  assert.ok(example, "documented workflow example is missing");
  const checkedIn = JSON.parse(primaryFile);
  assert.deepEqual(checkedIn, JSON.parse(example[1]));
  assert.equal(checkedIn.repository, primaryRepo.fullName);
  assert.equal(checkedIn.repoRoot, repoRoot);
  assert.equal(checkedIn.baseBranch, "dev");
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

function controlPlane(context: TestContext, f: ReturnType<typeof fixture>) {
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
  let runtime: DurableRuntime;
  const bus = new EventBus(join(f.directory, "events.sqlite3"), {
    consumerId: "workflow-onboarding", pull: async (after) => events.filter((item) => item.sequence > after), ack: async () => {},
  }, f.config.workflows, {
    readObject,
    dispatch: async (intent, workflow, signal) => {
      await runtime.dispatch(intent, workflow, signal);
      routes.push(intent);
    },
    onPending: (operation, id) => { pending.push(`${operation}/${id}`); },
  });
  context.after(() => bus.close());
  const store = new DurableStore(bus.store, { leaseMs: f.config.global.transaction.leaseSeconds * 1000 });
  const presentation = createDurablePresentation(store, f.config, {
    async send(channel, { content }) { return `message-${sends.push({ channel, content })}`; },
    find: async () => assert.fail("unexpected message lookup"),
    thread: async () => assert.fail("unexpected thread creation in channel mode"),
    edit: async () => assert.fail("unexpected message edit"),
  });
  runtime = new DurableRuntime({ bus, store, config: f.config, readObject, readLifecycle: async () => true,
    readRelated: async () => assert.fail("unexpected related PR lookup"), readReview: async () => assert.fail("unexpected review lookup"),
    readPublishedReview: async () => assert.fail("unexpected published review lookup"),
    reconcileReviewPublication: async () => assert.fail("unexpected review reconciliation"), presentation,
    runner: {
      start: async () => assert.fail("unexpected runner launch"), send: async () => assert.fail("unexpected runner message"),
      inspect: async () => assert.fail("unexpected runner inspection"), sessionExists: async () => assert.fail("unexpected session lookup"),
      find: async () => assert.fail("unexpected runner lookup"),
    },
    worktrees: { path: (workflow, transactionId) => join(workflow.repoRoot, transactionId), ensure: async () => assert.fail("unexpected worktree creation") },
  });
  return { runtime, store, routes, sends, presentation,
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
  const plane = controlPlane(context, f);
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
  const plane = controlPlane(context, f);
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
