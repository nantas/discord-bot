import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { redactSecretText } from "./text_redact.ts";
import { deploymentPathsOverlap } from "./deployment_paths.ts";
import { splitDiscordReply } from "./discord_reply.ts";
import type { DurableStore } from "./durable_store.ts";
import type { EffectRecord, WorkIndexRecord } from "./durable_v2_types.ts";
import { listLocalHerdrInventory, type LocalInventoryResult } from "./herdr_inventory.ts";
import { redactInlineLocalPaths, redactLocalPaths } from "./path_redaction.ts";
import { readRuntimeRelease, type RuntimeReleaseInfo } from "./runtime_release.ts";
import type { ReconcileResult } from "./work_control.ts";

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

const hidden = "[REDACTED]";
const secretKey = /token|secret|authorization|cookie|password|apikey|credential|privatekey|capability|webhook/i;
const maxString = 400;
const maxItems = 50;
const maxDepth = 8;

// Whole-scheme credentials are removed before bucket redaction, which would otherwise strip only `Basic`.
const schemeCredential = /\b(?:Basic|Bearer)[ \t]+[A-Za-z0-9._~+/=-]+/gi;
const escapedPath = /\\\/(?:Users|Volumes|private\\\/var|home)\\\/[^\s"']*/gi;
const plainPath = /(?:file:\/\/)?\/(?:Users|Volumes|private\/var|home)\/[^\s"'`<>]*/g;
const cliFlag = /^--[a-z0-9_-]*(?:token|secret|key|password|auth|cookie)[a-z0-9_-]*$/i;
const cliFlagAssignment = /(^|\s)(--[a-z0-9_-]*(?:token|secret|key|password|auth|cookie)[a-z0-9_-]*?(?:\s+|=))(?:"[^"]*"|'[^']*'|[^\s]+)/gi;

/** Redacts known secrets, credential patterns and local paths in free text. */
export function redactSelfOpsText(value: string, secrets: readonly string[]): string {
  const seeded = value
    .replace(schemeCredential, hidden)
    .replace(escapedPath, "[LOCAL PATH]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, hidden);
  // Bucket redaction covers credentials and assignments; home/volume paths are narrowed
  // beforehand so only the path token is replaced and neighbouring fields stay readable.
  return redactLocalPaths(redactSecretText(seeded, secrets)
    .replace(plainPath, "[LOCAL PATH]")
    .replace(cliFlagAssignment, `$1$2${hidden}`)
    // Assignment rules re-match an already redacted value; collapse the doubled marker.
    .replaceAll(`${hidden}]`, hidden));
}

/** Returns a JSON-safe, redacted and size-bounded copy of a diagnostic value. */
export function redactSelfOpsValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth >= maxDepth) return "[TRUNCATED]";
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string") return truncate(redactSelfOpsText(value, secrets));
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "boolean" || typeof value === "bigint") return typeof value === "bigint" ? value.toString() : value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    let flag = false;
    const items = value.slice(0, maxItems).map(item => {
      const safe = flag && typeof item === "string" ? hidden : redactSelfOpsValue(item, secrets, depth + 1);
      flag = typeof item === "string" && cliFlag.test(item.trim());
      return safe;
    });
    if (value.length > maxItems) items.push(`[+${value.length - maxItems} more]`);
    return items;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).slice(0, maxItems);
    const result: Record<string, unknown> = {};
    for (const [key, child] of entries) {
      const safeKey = truncate(redactSelfOpsText(key, secrets)) as string;
      if (Object.hasOwn(result, safeKey)) continue;
      result[safeKey] = secretKey.test(key) ? hidden : redactSelfOpsValue(child, secrets, depth + 1);
    }
    return result;
  }
  return hidden;
}

function truncate(value: string) {
  return value.length > maxString ? `${value.slice(0, maxString)}…` : value;
}

/** True when any secret, credential pattern or local path survives redaction. */
export function selfOpsLeak(value: unknown, secrets: readonly string[]): string | undefined {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (secrets.some(secret => secret && text.includes(secret))) return "known secret";
  if (/(?:^|[^\w\\])\/(?:Users|Volumes|private\/var|home)\//.test(text) || /\\\/(?:Users|Volumes|private\\\/var|home)\\\//i.test(text)) return "local path";
  if (/\b(?:Basic|Bearer)[ \t]+[A-Za-z0-9._~+/=-]+/i.test(text)) return "scheme credential";
  if (/(?:^|\s)--[a-z0-9_-]*(?:token|secret|key|password|auth|cookie)[a-z0-9_-]*(?:\s+|=)(?!\[REDACTED\])\S+/i.test(text)) return "cli flag value";
  if (/\b(?:gh[pousr]_|github_pat_|sk-|Bot[ \t]+[A-Za-z0-9._~+/=-]{20,})/.test(text)) return "credential pattern";
  return undefined;
}

// ---------------------------------------------------------------------------
// Discord interaction failure classification
// ---------------------------------------------------------------------------

export type DiscordInteractionFailureClass =
  | "permission_denied"
  | "expired_receipt"
  | "button_delivery_failed"
  | "mention_delivery_failed"
  | "unknown";

const failureRules: readonly [DiscordInteractionFailureClass, RegExp][] = [
  ["permission_denied", /无权|权限|Missing Permissions|Missing Access|Forbidden|\b403\b|\b50013\b|\b10008\b|invalid_approver|not_allowed|unauthorized/i],
  ["expired_receipt", /已过期|已使用|确认无效|stale_receipt|already_settled|expired|cursor_expired|cursor_ahead/i],
  ["button_delivery_failed", /交互回复失败|审批回复失败|部署回执发送失败|interaction|button|Unknown interaction|\b10062\b|10008/i],
  ["mention_delivery_failed", /对话处理失败|问答|mention|@|频道 .* 的 .* 播报暂未完成|discord_message_unknown|discord_not_ready/i],
];

/** Pinpoints one failure class from redacted log lines; rules are evaluated by priority. */
export function classifyDiscordInteractionFailure(lines: readonly string[]): DiscordInteractionFailureClass {
  for (const [kind, pattern] of failureRules) {
    if (lines.some(line => pattern.test(line))) return kind;
  }
  return "unknown";
}

// ---------------------------------------------------------------------------
// Read-only diagnostics snapshot
// ---------------------------------------------------------------------------

export type VerificationLevel = "L1" | "L2" | "L3" | "L4";

/** Ports are read-only. Each returns raw data; the collector redacts before anything leaves. */
export type SelfOpsPorts = {
  health: () => unknown | Promise<unknown>;
  audit: () => unknown | Promise<unknown>;
  logs?: (lines: number) => readonly string[] | Promise<readonly string[]>;
  /** Pi task graph and durable run records. */
  durableRuns?: () => unknown | Promise<unknown>;
  workIndex?: () => unknown | Promise<unknown>;
  effects?: () => unknown | Promise<unknown>;
  relay?: () => unknown | Promise<unknown>;
};

export type SelfOpsDiagnosticSnapshot = {
  generatedAt: string;
  repository: string;
  health: unknown;
  audit: unknown;
  logs: { requested: number; returned: number; redacted: readonly string[] };
  durableRuns: unknown;
  workIndex: unknown;
  effects: unknown;
  relay: unknown;
  discordInteractions: { failureClass: DiscordInteractionFailureClass; evidence: readonly string[] };
  redaction: { applied: true };
};

export async function collectSelfOpsDiagnostics(ports: SelfOpsPorts, options: {
  repository: string; secrets?: readonly string[]; logLines?: number; now?: () => Date;
}): Promise<SelfOpsDiagnosticSnapshot> {
  const secrets = options.secrets ?? [];
  const now = options.now ?? (() => new Date());
  const read = async (port: (() => unknown | Promise<unknown>) | undefined, fallback: unknown) => {
    if (!port) return fallback;
    try { return await port(); }
    catch { return { unavailable: true }; }
  };
  const logLines = Math.max(0, Math.min(options.logLines ?? 200, 2000));
  const rawLogs = await read(ports.logs ? () => ports.logs!(logLines) : undefined, []) as readonly string[];
  const redacted = rawLogs.map(line => truncate(redactSelfOpsText(line, secrets)));
  const evidence = redacted.filter(line => failureRules.some(([, pattern]) => pattern.test(line))).slice(-20);
  return {
    generatedAt: now().toISOString(),
    repository: options.repository,
    health: redactSelfOpsValue(await read(ports.health, { unavailable: true }), secrets),
    audit: redactSelfOpsValue(await read(ports.audit, { unavailable: true }), secrets),
    logs: { requested: logLines, returned: redacted.length, redacted },
    durableRuns: redactSelfOpsValue(await read(ports.durableRuns, { unavailable: true }), secrets),
    workIndex: redactSelfOpsValue(await read(ports.workIndex, { unavailable: true }), secrets),
    effects: redactSelfOpsValue(await read(ports.effects, { unavailable: true }), secrets),
    relay: redactSelfOpsValue(await read(ports.relay, { unavailable: true }), secrets),
    discordInteractions: { failureClass: classifyDiscordInteractionFailure(redacted), evidence },
    redaction: { applied: true },
  };
}

// ---------------------------------------------------------------------------
// Isolated worktree repair PR guardrails
// ---------------------------------------------------------------------------

const l2Sources = /^(prompts\/.*\.md|durable_runner[^/]*\.ts|durable_runtime\.ts|native_config\.ts|issue_contract\.ts|event_(?:router|bus)\.ts|discord_dialogue\.ts|project_agent\.ts|semantic_tool_host\.ts|workflow_onboarding_runner\.ts|live_review_e2e\.ts|config\/workflows\/.*\.json)$/;
const l3Sources = /^(web\/.*|durable_store\.ts|event_store\.ts|discord_dialogue\.ts|\.agents\/skills\/verify-web-console\/.*)$/;
const l4Sources = /^(scripts\/self_deploy_helper\.mjs|\.agents\/skills\/discord-bot-domain\/scripts\/e2e-verify\.mjs|self_deploy\.ts|runtime_release\.ts|deployment_paths\.ts|self_ops\.ts)$/;

/** Verification levels matched by the changed paths, per the repository routing matrix. */
export function requiredVerificationLevels(changedPaths: readonly string[]): VerificationLevel[] {
  const levels = new Set<VerificationLevel>(["L1"]);
  for (const path of changedPaths) {
    if (l2Sources.test(path)) levels.add("L2");
    if (l3Sources.test(path)) levels.add("L3");
    if (l4Sources.test(path)) levels.add("L4");
  }
  return (["L1", "L2", "L3", "L4"] as const).filter(level => levels.has(level));
}

export const selfOpsDeployer = "self_deploy_helper";

/** Real path of a path or of its deepest existing ancestor, so symlinks cannot hide an overlap. */
export function canonicalSelfOpsPath(path: string): string {
  const absolute = isAbsolute(path) ? path : join(homedir(), path);
  const trailing: string[] = [];
  let current = absolute;
  while (!existsSync(current)) {
    const parent = current.slice(0, current.lastIndexOf(sep));
    if (!parent || parent === current) return absolute;
    trailing.unshift(current.slice(parent.length + 1));
    current = parent;
  }
  return join(realpathSync.native(current), ...trailing);
}

export type RepairEvidence = {
  worktreePath: string;
  mainCheckoutPath: string;
  branch: string;
  baseBranch: string;
  changedPaths: readonly string[];
  headSha: string;
  verification: Partial<Record<VerificationLevel, { passed: boolean; evidence?: string }>>;
  review?: { reviewer: string; author: string; verdict: "pass" | "fail" | "pending"; evidence?: string };
  /** Both are rejected when they claim automation the Bot process must never perform. */
  autoMerge?: boolean;
  deployer?: string;
};

export type RepairGuardDecision = {
  ok: boolean;
  openPr: boolean;
  merge: "human";
  deployer: typeof selfOpsDeployer;
  requiredLevels: VerificationLevel[];
  violations: string[];
};

const defaultWorktreeRoot = join(homedir(), "projects", "worktrees");

/**
 * Decides whether a repair agent may open a PR. Repair agents only work in an isolated
 * worktree, must attach matched L1–L3 (and L4 when scripts change) evidence plus an
 * independent review, and never merge or deploy from the Bot process.
 */
export function evaluateRepairPrGuard(evidence: RepairEvidence, options: { worktreeRoot?: string } = {}): RepairGuardDecision {
  const violations: string[] = [];
  const root = canonicalSelfOpsPath(options.worktreeRoot ?? defaultWorktreeRoot);
  const worktreeValid = isAbsolute(evidence.worktreePath) && !evidence.worktreePath.split(sep).includes("..");
  const mainValid = isAbsolute(evidence.mainCheckoutPath) && !evidence.mainCheckoutPath.split(sep).includes("..");
  if (!worktreeValid) violations.push("worktree_path_invalid");
  if (!mainValid) violations.push("main_checkout_path_invalid");
  if (worktreeValid && mainValid) {
    // Compare real paths: a symlinked worktree pointing at the main checkout is not isolation.
    const worktree = canonicalSelfOpsPath(evidence.worktreePath);
    const main = canonicalSelfOpsPath(evidence.mainCheckoutPath);
    if (worktree === main || deploymentPathsOverlap(worktree, main)) violations.push("repair_must_use_isolated_worktree");
    if (worktree !== root && !worktree.startsWith(root.endsWith(sep) ? root : root + sep)) violations.push("worktree_outside_trusted_root");
  }
  if (!evidence.branch || evidence.branch === evidence.baseBranch || evidence.branch === "main" || evidence.branch === "master") {
    violations.push("repair_branch_must_not_be_base");
  }
  if (evidence.changedPaths.length === 0) violations.push("no_changes");
  if (evidence.changedPaths.some(path => !path || isAbsolute(path) || path.split("/").includes(".."))) violations.push("changed_path_invalid");
  if (!/^[a-f0-9]{40}$/.test(evidence.headSha)) violations.push("head_sha_invalid");
  const requiredLevels = requiredVerificationLevels(evidence.changedPaths);
  for (const level of requiredLevels) {
    const result = evidence.verification[level];
    if (!result || result.passed !== true || !result.evidence?.trim()) violations.push(`${level.toLowerCase()}_evidence_missing`);
  }
  if (!evidence.review) violations.push("independent_review_missing");
  else {
    if (!evidence.review.reviewer.trim() || evidence.review.reviewer === evidence.review.author) violations.push("review_not_independent");
    if (evidence.review.verdict !== "pass") violations.push("review_not_passed");
    if (!evidence.review.evidence?.trim()) violations.push("review_evidence_missing");
  }
  if (evidence.autoMerge === true) violations.push("auto_merge_forbidden");
  if (evidence.deployer !== undefined && evidence.deployer !== selfOpsDeployer) violations.push("bot_process_must_not_deploy");
  const ok = violations.length === 0;
  return { ok, openPr: ok, merge: "human", deployer: selfOpsDeployer, requiredLevels, violations };
}

export type RolloutTargetCheck = { expectedSha: string; mainSha: string; mergedHeadContained?: boolean };

/**
 * Rejects any target that is not the fetched `origin/main` tip, or whose merged PR head is
 * not contained in it. Used before a deployment confirmation can even be offered.
 */
export function validateRolloutTarget(input: RolloutTargetCheck): { ok: true; targetSha: string } | { ok: false; reason: string } {
  if (!/^[a-f0-9]{40}$/.test(input.expectedSha)) return { ok: false, reason: "expected_sha_invalid" };
  if (!/^[a-f0-9]{40}$/.test(input.mainSha)) return { ok: false, reason: "main_sha_invalid" };
  if (input.expectedSha !== input.mainSha) return { ok: false, reason: "expected_sha_not_merged" };
  if (input.mergedHeadContained === false) return { ok: false, reason: "pr_head_not_merged" };
  return { ok: true, targetSha: input.mainSha };
}

/** Deterministic HumanGate id for a post-merge deployment confirmation. */
/** Read-only workflow view that admits both v1 and v2 repositories to `readRepoInstructionContext`. */
export function instructionWorkflows(config: {
  workflows: ReadonlyMap<string, { repoRoot: string }>;
  v2Workflows?: ReadonlyMap<string, { repository: string; repoRoot: string }>;
}): ReadonlyMap<string, { repoRoot: string }> {
  return new Map([...config.workflows,
    ...[...(config.v2Workflows?.values() ?? [])].map(workflow => [workflow.repository.toLowerCase(), { repoRoot: workflow.repoRoot }] as const)]);
}

export type HumanGateHostPort = {
  getPendingGate(gateId: string): { workId: string; payloadHash: string; expectedSha: string | null; kind?: string; entry?: string } | undefined;
  deliverGateReply(reply: { gateId: string; payloadHash: string; actorId: string; sha: string | null; optionId: string | null;
    inputText: string | null }, actorAuthorised: boolean): Promise<string>;
};
export type HumanGateButton = {
  customId: string;
  user: { id: string; bot: boolean };
  guildId?: string | null;
  showModal?: (modal: {
    custom_id: string;
    title: string;
    components: { type: number; components: { type: number; custom_id: string; label: string; style: number; required: boolean; max_length?: number }[] }[];
  }) => Promise<unknown>;
};
export type HumanGateModalSubmit = {
  customId: string;
  user: { id: string; bot: boolean };
  guildId?: string | null;
  fields: { getTextInputValue(customId: string): string };
};

export type DiscordGateConfig = {
  workflows: ReadonlyMap<string, { approval: { approverGroup: string } }>;
  v2Workflows?: ReadonlyMap<string, { approval: { approverGroup: string } }>;
  instance: { discord: { guildId: string }; approverGroups: Record<string, { discordUserIds: readonly string[] }> };
};

/**
 * Discord buttons and mention commands use `discordUserIds` and check the guild id
 * (workflow-config-schema.md). GitHub identities and the v2 service identity never apply here.
 */
export function isDiscordHumanGateActorAuthorized(config: DiscordGateConfig, work: { repository: string }, interaction: HumanGateButton): boolean {
  if (interaction.user.bot) return false;
  if (!interaction.guildId || interaction.guildId !== config.instance.discord.guildId) return false;
  const workflow = config.v2Workflows?.get(work.repository.toLowerCase()) ?? config.workflows.get(work.repository.toLowerCase());
  if (!workflow) return false;
  const group = config.instance.approverGroups[workflow.approval.approverGroup];
  return group?.discordUserIds.includes(interaction.user.id) ?? false;
}

const humanGateButtonPattern = /^hg:([^:\s]+):([^\s]+)$/;
const humanGateInputButtonPattern = /^hg-input:([^:\s]+)$/;
const humanGateModalPattern = /^hg-modal:([^:\s]+)$/;

/** Human replies for the semantic host's gate outcomes; unknown outcomes stay generic. */
export const humanGateOutcomeText: Record<string, string> = {
  delivered: "已提交，事务将继续推进。",
  unauthorized: "你没有该确认卡的权限。",
  ignored_terminal: "该工作已结束，确认不再生效。",
  not_found: "确认卡无效或已过期。",
  invalid: "确认与卡片不一致，请核对后重试。",
  stale: "确认已失效，请查看最新卡片。",
};

/**
 * Routes one `hg:` button: self-deploy cards first, then the semantic host's pending gates.
 * Returns `false` without replying when neither side recognises the gate.
 */
export async function dispatchHumanGateButton(interaction: HumanGateButton, deps: {
  deployButton: (interaction: HumanGateButton) => Promise<boolean>;
  host?: HumanGateHostPort;
  isActorAuthorized: (interaction: HumanGateButton, pending: { workId: string }) => boolean | Promise<boolean>;
  reply: (content: string) => Promise<unknown>;
}): Promise<boolean> {
  if (await deps.deployButton(interaction)) return true;
  if (!deps.host) return false;
  const inputMatch = humanGateInputButtonPattern.exec(interaction.customId);
  if (inputMatch) {
    const [, gateId] = inputMatch;
    const pending = deps.host.getPendingGate(gateId);
    if (!pending) return false;
    const authorized = await deps.isActorAuthorized(interaction, pending);
    if (!authorized) {
      await deps.reply(humanGateOutcomeText.unauthorized);
      return true;
    }
    if (pending.kind !== "input" && !(pending.kind === undefined && pending.entry === "ask_operator")) {
      await deps.reply(humanGateOutcomeText.invalid);
      return true;
    }
    if (!interaction.showModal) {
      await deps.reply("确认卡暂时无法打开输入框，请稍后重试。");
      return true;
    }
    await interaction.showModal({
      custom_id: `hg-modal:${gateId}`,
      title: "输入回复",
      components: [{
        type: 1,
        components: [{
          type: 4,
          custom_id: "reply",
          label: "回复内容",
          style: 2,
          required: true,
          max_length: 1500,
        }],
      }],
    });
    return true;
  }
  const match = humanGateButtonPattern.exec(interaction.customId);
  if (!match) return false;
  const [, gateId, optionId] = match;
  const pending = deps.host.getPendingGate(gateId);
  if (!pending) return false;
  const authorized = await deps.isActorAuthorized(interaction, pending);
  const outcome = await deps.host.deliverGateReply({ gateId, payloadHash: pending.payloadHash, actorId: interaction.user.id,
    sha: pending.expectedSha, optionId, inputText: null }, authorized);
  await deps.reply(humanGateOutcomeText[outcome] ?? "确认卡暂时无法处理，请稍后重试。");
  return true;
}

/**
 * Routes one `hg-modal:` submission to `deliverGateReply` with `inputText`.
 * Returns `false` when the modal customId does not belong to HumanGate.
 */
export async function dispatchHumanGateModal(interaction: HumanGateModalSubmit, deps: {
  host?: HumanGateHostPort;
  isActorAuthorized: (interaction: HumanGateModalSubmit, pending: { workId: string }) => boolean | Promise<boolean>;
  reply: (content: string) => Promise<unknown>;
}): Promise<boolean> {
  const match = humanGateModalPattern.exec(interaction.customId);
  if (!match || !deps.host) return false;
  const [, gateId] = match;
  const pending = deps.host.getPendingGate(gateId);
  if (!pending) {
    await deps.reply(humanGateOutcomeText.not_found);
    return true;
  }
  const authorized = await deps.isActorAuthorized(interaction, pending);
  if (!authorized) {
    await deps.reply(humanGateOutcomeText.unauthorized);
    return true;
  }
  if (pending.kind !== "input" && !(pending.kind === undefined && pending.entry === "ask_operator")) {
    await deps.reply(humanGateOutcomeText.invalid);
    return true;
  }
  const inputText = interaction.fields.getTextInputValue("reply").trim();
  if (!inputText) {
    await deps.reply("请输入有效的回复内容。");
    return true;
  }
  const outcome = await deps.host.deliverGateReply({
    gateId,
    payloadHash: pending.payloadHash,
    actorId: interaction.user.id,
    sha: null,
    optionId: null,
    inputText,
  }, authorized);
  await deps.reply(humanGateOutcomeText[outcome] ?? "确认卡暂时无法处理，请稍后重试。");
  return true;
}

export function mergeGateId(pendingId: string) {
  return createHash("sha256").update(`self-deploy-merge:${pendingId}`).digest("hex");
}

// ---------------------------------------------------------------------------
// V2 production ports (inspect & result push)
// ---------------------------------------------------------------------------

export function createV2HealthCheckPort(deps: {
  store: DurableStore;
  startedAt: number;
  readRelease?: () => RuntimeReleaseInfo;
  now?: () => number;
  pid?: number;
}): () => Record<string, unknown> {
  const readRelease = deps.readRelease ?? (() => readRuntimeRelease(new URL("./release.json", import.meta.url)));
  const now = deps.now ?? Date.now;
  const pid = deps.pid ?? process.pid;
  return () => {
    const runtime = readRelease();
    const row = deps.store.events.db.prepare(
      "SELECT COUNT(*) AS count FROM work_index WHERE disposition IS NULL",
    ).get() as { count: number } | undefined;
    return {
      status: "ok",
      timestamp: now(),
      pid,
      startedAt: deps.startedAt,
      runtime: {
        mode: runtime.mode,
        releaseId: runtime.releaseId,
        sha: runtime.sha,
        shortSha: runtime.shortSha,
        builtAt: runtime.builtAt,
        sourceRef: runtime.sourceRef,
      },
      activeWorks: Number(row?.count ?? 0),
    };
  };
}

export function createV2WorktreeLister(deps: {
  store: DurableStore;
  worktreeFor: (repository: string) => { path: string };
}): () => Promise<readonly { repository: string; path: string; workId: string }[]> {
  return async () => {
    const rows = deps.store.events.db.prepare(
      "SELECT work_id, repository FROM work_index WHERE disposition IS NULL ORDER BY rowid ASC",
    ).all() as Array<{ work_id: string; repository: string }>;
    const items: { repository: string; path: string; workId: string }[] = [];
    for (const row of rows) {
      try {
        const wt = deps.worktreeFor(row.repository);
        items.push({ repository: row.repository, path: wt.path, workId: row.work_id });
      } catch {
        // Skip works whose workflow is no longer configured.
      }
    }
    return items;
  };
}

export function createV2HerdrInventoryPort(
  hcExec: (args: string[]) => Promise<string>,
): () => Promise<LocalInventoryResult> {
  return async () => {
    try {
      return await listLocalHerdrInventory(hcExec);
    } catch {
      return "unknown";
    }
  };
}

export function createDiscordWorkResultPort(deps: {
  store: DurableStore;
  postMessage: (channelId: string, body: { content: string; nonce: string; enforce_nonce: true; allowed_mentions: { parse: [] } }) => Promise<string>;
  findMessage: (channelId: string, marker: string, since: number) => Promise<string | undefined>;
  secrets: () => readonly string[] | undefined;
  now?: () => number;
}): {
  onReportWorkResult: (input: { work: WorkIndexRecord; effectId: string; summary: string }) => Promise<string>;
  reconcileWorkResult: (effect: EffectRecord) => Promise<ReconcileResult>;
} {
  const now = deps.now ?? Date.now;
  const resolveSince = (effectId: string) =>
    deps.store.getEffectCreatedAt(effectId) ?? (now() - 86_400_000);
  return {
    async onReportWorkResult({ work, effectId, summary }) {
      const channelId = work.discordScopeId.match(/^channel:([1-9][0-9]*)$/)?.[1];
      if (!channelId) throw new Error("v2_result_channel_unavailable");
      const knownSecrets = deps.secrets();
      const cleaned = redactSecretText(redactInlineLocalPaths(summary), knownSecrets).trim();
      const segments = splitDiscordReply(cleaned || "任务已完成。");
      const endMarker = `r:${effectId.slice(0, 16)}:end`;
      const since = resolveSince(effectId);
      let lastMessageId = "";
      for (let i = 0; i < segments.length; i += 1) {
        const marker = i === segments.length - 1 ? endMarker : `r:${effectId.slice(0, 16)}:${i}`;
        let existing: string | undefined;
        try {
          existing = await deps.findMessage(channelId, marker, since);
        } catch (error) {
          throw new Error("result_history_unavailable", { cause: error });
        }
        const messageId = existing ?? await deps.postMessage(channelId, {
          content: `${segments[i]}\n-# ${marker}`,
          nonce: marker,
          enforce_nonce: true,
          allowed_mentions: { parse: [] },
        });
        lastMessageId = messageId;
      }
      return lastMessageId;
    },
    async reconcileWorkResult(effect) {
      const work = deps.store.getWorkIndex(effect.workId);
      const channelId = work?.discordScopeId.match(/^channel:([1-9][0-9]*)$/)?.[1];
      if (!channelId) return { status: "unknown" };
      const endMarker = `r:${effect.effectId.slice(0, 16)}:end`;
      const since = resolveSince(effect.effectId);
      try {
        const found = await deps.findMessage(channelId, endMarker, since);
        return found ? { status: "found", remoteReceipt: found } : { status: "absent" };
      } catch {
        return { status: "unknown" };
      }
    },
  };
}
