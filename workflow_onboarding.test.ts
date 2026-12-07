import assert from "node:assert/strict";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { dialogueDispatch } from "./dialogue_dispatch.ts";
import { routeIssue, type IssueState, type PullRequestState, type Workflow } from "./event_router.ts";
import { readNativeConfig } from "./native_config.ts";
import { normalizePointer } from "./relay/pointer.ts";

const primaryRepo = { id: 44, fullName: "hardpixel-games/dwbonk-design" };
const sandboxRepo = { id: 83, fullName: "sandbox/field-lab" };
const repoRoot = "/Volumes/Shuttle/projects/hardpixel-games/dwbonk-design";
const protocolPath = ".agents/skills/dwbonk-design-domain/bot-protocol.md";
const hostSkill = "/Users/nantas-agent/.agents/skills/nantas-mode/SKILL.md";
const primaryFile = readFileSync(new URL("./config/workflows/dwbonk-design.json", import.meta.url), "utf8");
const document = new URL("./docs/architecture/workflow-config-schema.md", import.meta.url);
const updatedAt = "2026-05-01T00:00:00Z";
const guildId = "70";
const primaryChannel = "71";
const sandboxChannel = "72";
const primaryApprover = "51";
const sandboxApprover = "52";
const issueState: IssueState = { kind: "issue", state: "open", stage: null, labels: [], updatedAt };

import { createOnboardingFixture, createControlPlane as controlPlane, runProtocolOnboarding } from "./workflow_onboarding_runner.ts";

function fixture(context: TestContext) {
  const resources = new AsyncDisposableStack();
  context.after(() => resources.disposeAsync());
  return createOnboardingFixture(resources, primaryFile);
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

  writeFileSync(f.sandboxPath, JSON.stringify(f.sandbox));
  assert.equal(readNativeConfig(f.path).workflows.get(primaryRepo.fullName)?.issue.contractNamespace, "dwbonk");
  writeFileSync(f.sandboxPath, JSON.stringify({ ...f.sandbox, issue: { ...f.sandbox.issue, contractNamespace: "Sandbox" } }));
  assert.throws(() => readNativeConfig(f.path), /仓库配置\[1\]\.issue\.contractNamespace/);
  for (const contractNamespace of ["", "sandbox contract", "sandbox_contract", "-sandbox"]) {
    writeFileSync(f.sandboxPath, JSON.stringify({ ...f.sandbox, issue: { ...f.sandbox.issue, contractNamespace } }));
    assert.throws(() => readNativeConfig(f.path), /仓库配置\[1\]\.issue\.contractNamespace/);
  }
  writeFileSync(f.sandboxPath, JSON.stringify({ ...f.sandbox, issue: { ...f.sandbox.issue, contractNamespace: "sandbox-team" } }));
  assert.equal(readNativeConfig(f.path).workflows.get(sandboxRepo.fullName)?.issue.contractNamespace, "sandbox-team");
  assert.deepEqual(readNativeConfig(f.path).workflows.get(primaryRepo.fullName)?.issue.contractKinds,
    ["design-proposal", "design-feedback", "tooling", "work-package", "test"]);
  for (const contractKinds of [[], ["Tooling"], ["tooling", "tooling"], ["work package"], "tooling"]) {
    writeFileSync(f.sandboxPath, JSON.stringify({ ...f.sandbox, issue: { ...f.sandbox.issue, contractKinds } }));
    assert.throws(() => readNativeConfig(f.path), /仓库配置\[1\]\.issue\.contractKinds/, JSON.stringify(contractKinds));
  }
  writeFileSync(f.sandboxPath, JSON.stringify({ ...f.sandbox, issue: { ...f.sandbox.issue, contractKinds: ["experiment", "lab-report"] } }));
  assert.deepEqual(readNativeConfig(f.path).workflows.get(sandboxRepo.fullName)?.issue.contractKinds, ["experiment", "lab-report"]);
});

test("all 48 checked-in Issue matrix cells return the documented action, route coordinates and description", (context) => {
  const { primaryWorkflow, primaryRevision } = fixture(context);
  const stages = [null, "draft", "ready", "in-progress", "in-review", "acceptance", "done", "dropped"];
  const expected = [
    ["type:design-feedback", "CONSULT NOTIFY EXEC NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY"],
    ["type:design-proposal", "CONSULT NOTIFY EXEC NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY"],
    ["type:requirement", "NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY CONSULT NOTIFY NOTIFY"],
    ["type:tooling", "CONSULT NOTIFY EXEC NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY"],
    ["type:test", "NOTIFY NOTIFY EXEC NOTIFY NOTIFY NOTIFY NOTIFY NOTIFY"],
    ["type:work-package", "CONSULT NOTIFY EXEC SILENT SILENT SILENT NOTIFY NOTIFY"],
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
  const labeled = { ...issueState, labels: ["type:tooling", "lab/experiment"], stage: "draft" };
  const unlabeled = { ...issueState, stage: "draft" };
  const verified = { ...labeled, stage: "verified" };
  const cases = [
    { repository: primaryRepo, number: 1, state: labeled },
    { repository: sandboxRepo, number: 1, state: labeled },
    { repository: primaryRepo, number: 2, state: unlabeled },
    { repository: sandboxRepo, number: 2, state: unlabeled },
    { repository: sandboxRepo, number: 3, state: verified },
    { repository: primaryRepo, number: 3, state: { ...labeled, stage: null } },
  ];
  for (const [index, { repository, number, state }] of cases.entries()) {
    plane.add({ sequence: index + 1, deliveryId: `issue-${index + 1}`, receivedAt: updatedAt, repository,
      object: { kind: "issue", number }, event: "issues", action: "opened" }, state);
  }
  await plane.consume();
  assert.deepEqual(plane.routes.map(({ ref, decision }) => [ref.repository.fullName, ref.object.number, decision.action]), [
    [primaryRepo.fullName, 1, "NOTIFY"], [sandboxRepo.fullName, 1, "EXEC"], [primaryRepo.fullName, 2, "NOTIFY"],
    [sandboxRepo.fullName, 2, "CONSULT"], [sandboxRepo.fullName, 3, "NOTIFY"], [primaryRepo.fullName, 3, "CONSULT"],
  ]);
  assert.deepEqual(routeIssue(f.sandboxWorkflow, { ...labeled, stage: null }), {
    action: "SILENT", description: f.sandbox.actions.SILENT,
    route: { configRevision: f.sandboxRevision, matchKind: "matrix", issueType: "lab/experiment", issueStage: "untriaged" },
  });
  assert.deepEqual(plane.sends.map(({ channel, content }) => [channel, content.split("\n")[0].trim()]), [
    [primaryChannel, `仅知会 · ${primaryRepo.fullName}#1`],
    [primaryChannel, `仅知会 · ${primaryRepo.fullName}#2`],
    [sandboxChannel, `仅知会 · ${sandboxRepo.fullName}#3`],
  ]);

  const [primaryNotify, sandbox, primaryFallback, sandboxFallback, sandboxNotify, primary] = plane.routes;
  assert.deepEqual(primaryNotify.decision.route, { configRevision: f.primaryRevision, matchKind: "matrix",
    issueType: "type:tooling", issueStage: "draft" });
  assert.equal(primaryNotify.envelope, undefined);
  assert.equal(primaryFallback.envelope, undefined);
  assert.equal(sandboxNotify.envelope, undefined);
  for (const [intent, action, description, route] of [
    [primary, "CONSULT", f.primaryWorkflow.actions.CONSULT,
      { configRevision: f.primaryRevision, matchKind: "matrix", issueType: "type:tooling", issueStage: "(空)" }],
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

test("legacy daily onboarding routes Discord replies to their source and GitHub NOTIFY to the main channel", async context => {
  const f = fixture(context);
  f.config.global.discordPresentation.mode = "daily";
  const plane = controlPlane(f, { now: () => Date.parse(updatedAt) });
  const service = dialogueDispatch(plane.runtime, async () => ({ protocolRevision: "c".repeat(40) }), () => []);
  const { transactionId } = await service.dispatch({ guildId, parentChannelId: primaryChannel, channelId: primaryChannel,
    messageId: "803", authorId: primaryApprover, allowedRepos: [primaryRepo.fullName] },
    { action: "CONSULT", repository: primaryRepo.fullName, summary: "Review readiness. With follow-up context." });
  const handoff = { summary: "Reviewed and ready" };
  plane.store.phase(plane.store.transaction(transactionId)!, "Consult", "running", handoff.summary, null, null, handoff);
  await plane.presentation.handoff!(plane.store.transaction(transactionId)!, plane.store.phaseHandoff(transactionId)!);
  plane.add({ sequence: 1, deliveryId: "issue-notify", receivedAt: updatedAt, repository: primaryRepo,
    object: { kind: "issue", number: 12 }, event: "issues", action: "opened" }, { ...issueState, stage: "draft" });
  await plane.consume();
  assert.equal(plane.routes[0].decision.action, "NOTIFY");
  assert.deepEqual(plane.sends.map(send => send.channel), [primaryChannel, primaryChannel]);
  assert.deepEqual(plane.cards.get("message-1")?.message_reference, { message_id: "803", fail_if_not_exists: false });
  assert.match(JSON.stringify(plane.cards.get("message-1")), /\[CONSULT\] Review readiness/);
  assert.match(plane.sends[1].content, /仅知会.*#12/);
  assert.ok(!("message_reference" in plane.cards.get("message-2")!));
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

test("dwbonk-design protocol onboarding links Discord dialogue, dispatch, recovery and the loopback Web Console", { timeout: 20_000 }, async context => {
  await runProtocolOnboarding(fixture(context));
});

test("control-plane production TypeScript contains no dwbonk or hardpixel repository literals", () => {
  const root = fileURLToPath(new URL("./", import.meta.url));
  const files = globSync(["*.ts", "web/**/*.ts", "relay/**/*.ts"], { cwd: root, exclude: ["**/*.test.ts", "**/*.d.ts"] });
  for (const entry of ["native_config.ts", "event_router.ts", "event_bus.ts", "event_github.ts", "durable_runtime.ts",
    "durable_store.ts", "durable_discord.ts", "discord_bot.ts"]) assert.ok(files.includes(entry), `missing static scan target ${entry}`);
  for (const file of files) {
    const path = join(root, file);
    const source = readFileSync(path, "utf8");
    assert.doesNotMatch(source, /dwbonk|hardpixel/i, `${relative(root, path)} contains a repository-specific literal`);
  }
});
