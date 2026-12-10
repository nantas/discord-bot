import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  configure,
  defineDoc,
  defineDocFamily,
  defineExtension,
  defineSignal,
  defineTool,
  GenerationTask,
  hook,
  InboxDoc,
  LiveDoc,
  ToolTask,
  type Cursor,
  type Tx,
  type ConversationId,
  type Extension,
  type Harness,
  type ModelRef,
  type Registry,
  type TaskId,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { arr, bool, int, lit, map, nullable, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import type { DurableStore } from "./durable_store.ts";
import type {
  EffectRecord,
  HumanGateEntry,
  HumanGateKind,
  HumanGatePayload,
  HumanGateReply,
  HumanGateRequest,
  HumanGateVerbatim,
  RepoInstructionContext,
  SemanticToolHostContract,
  WorkIndexRecord,
  WorkTerminalDisposition,
} from "./durable_v2_types.ts";
import { stableKey, type ObjectRef, type ObjectState, type ReadObject, type Workflow } from "./event_router.ts";
import { listLocalHerdrInventory, type LocalInventoryResult } from "./herdr_inventory.ts";
import { herdrWorkTerminalName, type HerdrWorkAdapter, type StopWorkResult } from "./herdr_work_adapter.ts";
import {
  createLocalCollaborator,
  type LocalCollaborationTarget,
  type LocalCollaboratorPort,
} from "./local_collaborator.ts";
import type { ServiceIdentity, WorkflowV2 } from "./native_config.ts";
import type { ControlPlaneRepoInfo } from "./operator_self_ops.ts";
import { redactInlineLocalPaths } from "./path_redaction.ts";
import { configureReadOnlyChildTools } from "./project_agent.ts";
import { loadRolePrompt, renderRoleInstructions } from "./project_prompts.ts";
import type { SkippedRegistryEntry } from "./repo_registry.ts";
import { redactSecretText, type SecretRedactionConfig } from "./text_redact.ts";
import {
  canonicalPayloadSummary,
  createWorkLockManager,
  findWorkIndexByTarget,
  gatePayloadHash,
  getWorkIndexByChild,
  listActiveWorksForScope,
  listOpenOrUnknownEffects,
  listWorkspaceDir,
  listWorksForScope,
  readWorkspaceFile,
  reconcileWorkEffects,
  searchWorkspaceText,
  stopWorkControl,
  workKey,
  type GateOutcome,
  type ReconcileResult,
  type StopOutcome,
  type WorkLockManager,
} from "./work_control.ts";

export const SEMANTIC_TOOL_NAMES: SemanticToolHostContract["tools"] = [
  "inspect",
  "start_work",
  "send_work",
  "follow_up",
  "stop_work",
  "apply_change",
  "ask_operator",
  "collaborate_local",
];

export type SemanticToolName = SemanticToolHostContract["tools"][number];

export const HumanGateSignal = defineSignal({
  name: "human_gate",
  version: 1,
  schema: obj({
    gateId: str(),
    payloadHash: str(),
    actorId: str(),
    sha: nullable(str()),
    optionId: nullable(str()),
    inputText: nullable(str()),
  }),
});

export const FollowUpEventSignal = defineSignal({
  name: "follow_up_event",
  version: 1,
  schema: obj({
    eventKey: str(),
    repository: str(),
    target: nullable(str()),
    text: str(),
    actorId: str(),
  }),
});

const ScopeSessionDoc = defineDocFamily<{ id: ConversationId | null }, null>({
  kind: "v2.scope-conversation",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ id: null }),
  checkpointWhen: () => true,
});

const ConversationScopeDoc = defineDocFamily<{ scopeId: string | null }, null>({
  kind: "v2.conversation-scope",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ scopeId: null }),
  checkpointWhen: () => true,
});

export interface GitHubReadPort {
  readObject(input: { repository: string; kind: "issue" | "pull_request"; number: number }): Promise<unknown>;
  listObjects?(input: { repository: string; kind: "issue" | "pull_request" }): Promise<unknown[]>;
}

export interface GitHubWriteInput {
  work: WorkIndexRecord;
  intent: string;
  payload: Record<string, unknown>;
  actorId: string;
  serviceIdentity: ServiceIdentity;
  sha: string | null;
  draftHash: string | null;
  expectedVersion: string | null;
}

export interface GitHubWritePort {
  write(input: GitHubWriteInput): Promise<string>;
  reconcile?(effect: EffectRecord, work?: WorkIndexRecord): Promise<ReconcileResult>;
}

export interface WorktreeProviderPort {
  ensure(input: {
    repository: string;
    workId: string;
    target: string | null;
    capability: "read" | "write";
  }): Promise<{ path: string }>;
  list?(): Promise<readonly { repository: string; path: string; workId?: string }[]>;
}

export interface RevalidationInput {
  work: WorkIndexRecord;
  intent: string;
  actorId: string;
  targetRef: string | null;
  expectedVersion: string | null;
  expectedSha: string | null;
  draftHash: string | null;
  payload: Record<string, unknown>;
}

export type RevalidationResult = { ok: true } | { ok: false; reason: string };

type RepositoryServiceIdentity = ServiceIdentity | ((repository: string) => ServiceIdentity | undefined);

function repositoryIdentity(source: RepositoryServiceIdentity, repository: string): ServiceIdentity | undefined {
  return typeof source === "function" ? source(repository.toLowerCase()) : source;
}

function sameIdentity(left: ServiceIdentity, right: ServiceIdentity): boolean {
  return left.actorId === right.actorId && left.githubApp === right.githubApp;
}

export interface SemanticToolHostDeps {
  harness: Harness;
  store: DurableStore;
  models: {
    scope: ModelRef;
    child: ModelRef;
  };
  serviceIdentity: RepositoryServiceIdentity;
  scopeAllowsRepository?: (scopeId: string, repository: string) => boolean;
  github: {
    read: GitHubReadPort;
    write: GitHubWritePort;
  };
  worktrees: WorktreeProviderPort;
  registryContext: (repository: string) => Promise<RepoInstructionContext>;
  presentGate: (request: HumanGateRequest) => Promise<void>;
  revalidateApplyChange: (input: RevalidationInput) => Promise<RevalidationResult>;
  onReportWorkResult?: (input: { work: WorkIndexRecord; effectId: string; summary: string }) => Promise<string>;
  reconcileWorkResult?: (effect: EffectRecord) => Promise<ReconcileResult>;
  onSendDiscordMessage?: (input: { work: WorkIndexRecord; effectId: string; channelId: string; text: string }) => Promise<string>;
  reconcileDiscordMessage?: (effect: EffectRecord) => Promise<ReconcileResult>;
  herdrInventory?: () => Promise<LocalInventoryResult> | LocalInventoryResult;
  herdrWorkAdapter?: HerdrWorkAdapter;
  listRepos?: (options?: { includeDisabled?: boolean }) => {
    repos: ControlPlaneRepoInfo[];
    skipped: SkippedRegistryEntry[];
  };
  secrets?: SecretRedactionConfig;
  hcExec?: (args: string[]) => Promise<string>;
  localCollaborator?: LocalCollaboratorPort;
  localCollaborationTargets?:
    | readonly LocalCollaborationTarget[]
    | (() => Promise<readonly LocalCollaborationTarget[]> | readonly LocalCollaborationTarget[]);
  healthCheck?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  onQueueCleanup?: (work: WorkIndexRecord, reason: string) => void | Promise<void>;
  onGateCancel?: (gateId: string) => void | Promise<void>;
  roleTemplate?: string;
  humanStyle?: string;
  locks?: WorkLockManager;
  now?: () => number;
}

interface PendingGateEntry {
  gateId: string;
  workId: string;
  taskId: TaskId;
  payloadHash: string;
  expectedSha: string | null;
  entry: HumanGateEntry;
  kind?: HumanGateKind;
}

export function createLiveGitHubApplyRevalidator(deps: {
  githubRead: GitHubReadPort;
  serviceIdentity: RepositoryServiceIdentity;
  isActorAuthorized: (actorId: string, work: WorkIndexRecord) => Promise<boolean> | boolean;
  requiredIssueStage?: string;
}): (input: RevalidationInput) => Promise<RevalidationResult> {
  const requiredIssueStage = deps.requiredIssueStage ?? "ready";
  return async (input: RevalidationInput): Promise<RevalidationResult> => {
    if (!input.actorId || !input.actorId.trim()) {
      return { ok: false, reason: "missing_actor_identity" };
    }
    if (typeof deps.isActorAuthorized !== "function") {
      return { ok: false, reason: "actor_authorizer_unavailable" };
    }
    if (!repositoryIdentity(deps.serviceIdentity, input.work.repository)) {
      return { ok: false, reason: "repository_identity_unavailable" };
    }
    const authorized = await deps.isActorAuthorized(input.actorId, input.work);
    if (!authorized) return { ok: false, reason: "actor_authorization_revoked" };
    const target = input.targetRef ?? input.work.target;
    if (input.work.target && target && target !== input.work.target) {
      return { ok: false, reason: "target_mismatch" };
    }
    if (input.draftHash) {
      const draftRaw = typeof input.payload.draft === "string"
        ? input.payload.draft
        : typeof input.payload.body === "string"
          ? input.payload.body
          : JSON.stringify(input.payload);
      const actualDraftHash = canonicalPayloadSummary("draft", draftRaw);
      if (input.draftHash !== actualDraftHash && input.draftHash !== String(input.payload.draftHash ?? "")) {
        return { ok: false, reason: "draft_hash_mismatch" };
      }
    }
    if (!target) {
      if (input.expectedSha || input.expectedVersion) {
        return { ok: false, reason: "missing_target_for_version_check" };
      }
      return { ok: true };
    }
    const issueMatch = /^issue#(\d+)$/i.exec(target);
    const prMatch = /^pr#(\d+)$/i.exec(target);
    if (!issueMatch && !prMatch) {
      return { ok: false, reason: "invalid_target_ref" };
    }
    const kind = issueMatch ? "issue" : "pull_request";
    const number = Number((issueMatch ?? prMatch)![1]);
    let live: Record<string, unknown> | null | undefined;
    try {
      live = (await deps.githubRead.readObject({
        repository: input.work.repository,
        kind,
        number,
      })) as Record<string, unknown> | null | undefined;
    } catch {
      return { ok: false, reason: "live_github_read_failed" };
    }
    if (!live || typeof live !== "object") {
      return { ok: false, reason: "live_target_not_found" };
    }
    if (live.state === "closed" && input.intent !== "reopen_issue") {
      return { ok: false, reason: "live_target_closed" };
    }
    if (input.expectedSha && live.headSha !== input.expectedSha) {
      return { ok: false, reason: "sha_mismatch" };
    }
    if (input.expectedVersion && live.updatedAt !== input.expectedVersion && live.version !== input.expectedVersion) {
      return { ok: false, reason: "version_mismatch" };
    }
    if (kind === "issue" && requiredIssueStage) {
      const stage = typeof live.stage === "string" ? live.stage : null;
      if (stage !== requiredIssueStage) {
        return { ok: false, reason: "stage_authorization_revoked" };
      }
    }
    return { ok: true };
  };
}

function toCompatibleWorkflowForObjectRead(workflow: Workflow | WorkflowV2): Workflow {
  if (workflow.version === 1) return workflow;
  const stageSource = workflow.stageSource ?? {
    kind: "github-organization-issue-field" as const,
    field: "stage",
    reconcileSeconds: 300,
  };
  return {
    version: 1,
    configRevision: "v2",
    repository: workflow.repository,
    repoRoot: workflow.repoRoot,
    baseBranch: workflow.baseBranch,
    entrySkill: "/dev/null/SKILL.md",
    identityProfiles: { execution: workflow.serviceIdentity.githubApp, review: workflow.serviceIdentity.githubApp },
    discordChannel: workflow.discordChannel,
    approval: workflow.approval,
    actions: { CONSULT: "", EXEC: "", REVIEW: "", NOTIFY: "", SILENT: "" },
    issue: {
      primaryLabelPattern: "^type:",
      stageSource,
      stageKeys: ["(空)", "draft", "ready", "in-progress", "in-review", "acceptance", "done", "dropped"],
      emptyStageKey: "(空)",
      matrix: {},
      fallback: {},
      overrides: [],
    },
    pullRequest: { subscriptionFirst: true, unsubscribed: "REVIEW", includeDrafts: true, authors: "all" },
  };
}

type WorkflowMapOrGetter<T> = ReadonlyMap<string, T> | (() => ReadonlyMap<string, T> | undefined);

function resolveWorkflowMap<T>(source: WorkflowMapOrGetter<T> | undefined): ReadonlyMap<string, T> | undefined {
  return typeof source === "function" ? source() : source;
}

export function createV2ObjectReader(deps: {
  readObject: ReadObject;
  resolveRepositoryId: (repository: string, signal?: AbortSignal) => Promise<number>;
  workflows?: WorkflowMapOrGetter<Workflow>;
  v2Workflows?: WorkflowMapOrGetter<WorkflowV2>;
}): {
  readObjectV2: (ref: ObjectRef, workflow: WorkflowV2, signal?: AbortSignal) => Promise<ObjectState>;
  readForHost: (input: { repository: string; kind: "issue" | "pull_request"; number: number }, signal?: AbortSignal) => Promise<ObjectState>;
} {
  const repoIds = new Map<string, number>();

  async function resolveRepoId(repository: string, signal?: AbortSignal): Promise<number> {
    const key = repository.toLowerCase();
    const cached = repoIds.get(key);
    if (cached && cached > 0) return cached;
    const id = await deps.resolveRepositoryId(key, signal);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new Error(`invalid_repository_id:${repository}`);
    }
    repoIds.set(key, id);
    return id;
  }

  return {
    async readObjectV2(ref: ObjectRef, workflow: WorkflowV2, signal?: AbortSignal): Promise<ObjectState> {
      const repoId = ref.repository.id > 0 ? ref.repository.id : await resolveRepoId(ref.repository.fullName, signal);
      return deps.readObject(
        { repository: { id: repoId, fullName: ref.repository.fullName.toLowerCase() }, object: ref.object },
        toCompatibleWorkflowForObjectRead(workflow),
        signal,
      );
    },
    async readForHost(input: { repository: string; kind: "issue" | "pull_request"; number: number }, signal?: AbortSignal): Promise<ObjectState> {
      const repo = input.repository.toLowerCase();
      const wf = resolveWorkflowMap(deps.v2Workflows)?.get(repo) ?? resolveWorkflowMap(deps.workflows)?.get(repo);
      if (!wf) throw new Error(`unknown_repository:${repo}`);
      const repoId = await resolveRepoId(repo, signal);
      return deps.readObject(
        { repository: { id: repoId, fullName: repo }, object: { kind: input.kind, number: input.number } },
        toCompatibleWorkflowForObjectRead(wf),
        signal,
      );
    },
  };
}

export function createControlledGitHubWritePort(deps: {
  fetchRepository: typeof fetch;
  readRepository?: typeof fetch;
  serviceIdentity: RepositoryServiceIdentity;
  getWorkIndex?: (workId: string) => WorkIndexRecord | undefined;
}): GitHubWritePort {
  const headers = {
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
  };

  const readRepository = deps.readRepository ?? deps.fetchRepository;

  function parseTargetNumber(target: string | null): number | undefined {
    const match = /^(?:issue|pr)#(\d+)$/i.exec(target ?? "");
    return match ? Number(match[1]) : undefined;
  }

  return {
    async write(input: GitHubWriteInput): Promise<string> {
      const repo = input.work.repository.toLowerCase();
      const identity = repositoryIdentity(deps.serviceIdentity, repo);
      if (!identity || !sameIdentity(identity, input.serviceIdentity)) throw new Error("repository_identity_rejected");
      const base = `https://api.github.com/repos/${repo}`;
      const targetNum = parseTargetNumber(input.work.target)
        ?? (typeof input.payload.number === "number" ? input.payload.number : undefined);

      let url = "";
      let method = "POST";
      let body: Record<string, unknown> = {};

      if (input.intent === "create_issue") {
        url = `${base}/issues`;
        body = {
          title: String(input.payload.title ?? "Issue"),
          body: String(input.payload.body ?? ""),
          ...(Array.isArray(input.payload.labels) && { labels: input.payload.labels }),
        };
      } else if (input.intent === "issue_comment" || input.intent === "comment") {
        if (!targetNum) throw new Error("missing_issue_or_pr_number");
        url = `${base}/issues/${targetNum}/comments`;
        body = { body: String(input.payload.body ?? "") };
      } else if (input.intent === "submit_review" || input.intent === "create_review") {
        if (!targetNum) throw new Error("missing_pr_number");
        url = `${base}/pulls/${targetNum}/reviews`;
        body = {
          event: String(input.payload.event ?? "COMMENT"),
          body: String(input.payload.body ?? ""),
          ...(input.sha && { commit_id: input.sha }),
        };
      } else if (input.intent === "update_labels" || input.intent === "add_labels") {
        if (!targetNum) throw new Error("missing_issue_number");
        url = `${base}/issues/${targetNum}/labels`;
        body = { labels: Array.isArray(input.payload.labels) ? input.payload.labels : [] };
      } else if (input.intent === "create_pr") {
        url = `${base}/pulls`;
        body = {
          title: String(input.payload.title ?? "Pull Request"),
          body: String(input.payload.body ?? ""),
          head: String(input.payload.head ?? ""),
          base: String(input.payload.base ?? "main"),
        };
      } else {
        throw new Error(`unsupported_github_write_intent:${input.intent}`);
      }

      const response = await deps.fetchRepository(url, {
        method,
        headers,
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`github_write_failed_${response.status}`);
      }
      if (input.intent === "update_labels" || input.intent === "add_labels") {
        await response.body?.cancel();
        return `https://github.com/${repo}/issues/${targetNum}`;
      }
      const data = (await response.json()) as { html_url?: string; url?: string } | null;
      const receipt = data?.html_url ?? data?.url;
      if (typeof receipt !== "string" || !receipt.trim()) {
        throw new Error("github_write_missing_receipt");
      }
      return receipt;
    },

    async reconcile(effect: EffectRecord, workArg?: WorkIndexRecord): Promise<ReconcileResult> {
      try {
        const parsed = JSON.parse(effect.canonicalPayloadSummary) as {
          payload?: Record<string, unknown>;
          repository?: string;
          target?: string | null;
        };
        const payload = parsed?.payload ?? {};
        const work = workArg ?? deps.getWorkIndex?.(effect.workId);
        const repoRaw = (typeof payload.repository === "string" ? payload.repository : undefined)
          ?? (typeof parsed?.repository === "string" ? parsed.repository : undefined)
          ?? work?.repository;
        const repo = repoRaw?.toLowerCase();
        if (!repo || (work && work.repository.toLowerCase() !== repo) || !repositoryIdentity(deps.serviceIdentity, repo)) return { status: "unknown" };

        const targetRef = (typeof parsed?.target === "string" ? parsed.target : undefined) ?? work?.target ?? null;
        const targetNum = parseTargetNumber(targetRef)
          ?? (typeof payload.number === "number" ? payload.number : undefined);
        const resolveMatches = (
          matches: Array<{ html_url?: string }>,
          res: Response,
          itemCount: number,
        ): ReconcileResult => {
          if (matches.length > 1) return { status: "unknown" };
          if (/;\s*rel="next"/.test(res.headers.get("link") ?? "") || itemCount >= 100) {
            return { status: "unknown" };
          }
          if (matches.length === 1) return { status: "found", remoteReceipt: matches[0].html_url! };
          return { status: "absent" };
        };

        if (effect.intent === "create_issue") {
          const expectedTitle = typeof payload.title === "string" ? payload.title : undefined;
          if (!expectedTitle) return { status: "unknown" };
          const expectedBody = typeof payload.body === "string" ? payload.body : "";
          const res = await readRepository(`https://api.github.com/repos/${repo}/issues?state=all&per_page=100`, {
            headers: { Accept: "application/vnd.github+json" },
          });
          if (!res.ok) {
            await res.body?.cancel();
            return { status: "unknown" };
          }
          const items = (await res.json()) as Array<{ title?: string; body?: string | null; html_url?: string; pull_request?: unknown }>;
          const matches = items.filter((item) =>
            !item.pull_request
            && item.title === expectedTitle
            && (item.body ?? "") === expectedBody
            && typeof item.html_url === "string"
            && item.html_url.trim().length > 0);
          return resolveMatches(matches, res, items.length);
        }

        if (effect.intent === "issue_comment" || effect.intent === "comment") {
          if (!targetNum || typeof payload.body !== "string") return { status: "unknown" };
          const expectedBody = payload.body;
          const res = await readRepository(`https://api.github.com/repos/${repo}/issues/${targetNum}/comments?per_page=100`, {
            headers: { Accept: "application/vnd.github+json" },
          });
          if (!res.ok) {
            await res.body?.cancel();
            return { status: "unknown" };
          }
          const items = (await res.json()) as Array<{ body?: string | null; html_url?: string }>;
          const matches = items.filter((item) =>
            (item.body ?? "") === expectedBody
            && typeof item.html_url === "string"
            && item.html_url.trim().length > 0);
          return resolveMatches(matches, res, items.length);
        }

        if (effect.intent === "submit_review" || effect.intent === "create_review") {
          if (!targetNum || typeof payload.body !== "string") return { status: "unknown" };
          const expectedBody = payload.body;
          const rawEvent = String(payload.event ?? "COMMENT").toUpperCase();
          const acceptedStates = new Set<string>([rawEvent]);
          if (rawEvent === "COMMENT") acceptedStates.add("COMMENTED");
          if (rawEvent === "APPROVE") acceptedStates.add("APPROVED");
          if (rawEvent === "REQUEST_CHANGES") acceptedStates.add("CHANGES_REQUESTED");

          const res = await readRepository(`https://api.github.com/repos/${repo}/pulls/${targetNum}/reviews?per_page=100`, {
            headers: { Accept: "application/vnd.github+json" },
          });
          if (!res.ok) {
            await res.body?.cancel();
            return { status: "unknown" };
          }
          const items = (await res.json()) as Array<{ body?: string | null; state?: string; html_url?: string }>;
          const matches = items.filter((item) =>
            (item.body ?? "") === expectedBody
            && typeof item.state === "string"
            && acceptedStates.has(item.state.toUpperCase())
            && typeof item.html_url === "string"
            && item.html_url.trim().length > 0);
          return resolveMatches(matches, res, items.length);
        }

        if (effect.intent === "create_pr") {
          const expectedTitle = typeof payload.title === "string" ? payload.title : undefined;
          const expectedHead = typeof payload.head === "string" ? payload.head : undefined;
          const expectedBase = typeof payload.base === "string" ? payload.base : "main";
          if (!expectedTitle || !expectedHead) return { status: "unknown" };
          const expectedBody = typeof payload.body === "string" ? payload.body : "";
          const res = await readRepository(`https://api.github.com/repos/${repo}/pulls?state=all&per_page=100`, {
            headers: { Accept: "application/vnd.github+json" },
          });
          if (!res.ok) {
            await res.body?.cancel();
            return { status: "unknown" };
          }
          const items = (await res.json()) as Array<{
            title?: string;
            body?: string | null;
            html_url?: string;
            head?: { ref?: string };
            base?: { ref?: string };
          }>;
          const matches = items.filter((item) =>
            item.title === expectedTitle
            && (item.body ?? "") === expectedBody
            && item.head?.ref === expectedHead
            && item.base?.ref === expectedBase
            && typeof item.html_url === "string"
            && item.html_url.trim().length > 0);
          return resolveMatches(matches, res, items.length);
        }

        return { status: "unknown" };
      } catch {
        return { status: "unknown" };
      }
    },
  };
}

export function registerSemanticExtensions(registry: Registry, host: SemanticToolHost): void {
  registry.install(host.scopeExtension());
  registry.install(host.childExtension("read"));
  registry.install(host.childExtension("write"));
}

interface FollowUpWaiter {
  workId: string;
  taskId: TaskId;
  signalKey: string;
}

export interface SubmitEventInput {
  eventKey: string;
  scopeId: string;
  repository: string;
  target: string | null;
  text: string;
  triggerKind: "automatic" | "operator";
  actorId?: string;
  serviceIdentity?: ServiceIdentity;
  visibleRepositories?: readonly { repository: string; capability: "read" | "write" | "none" }[];
}

export type SubmitEventOutcome =
  | "submitted"
  | "duplicate"
  | "ignored_terminal"
  | "routed_to_child"
  | "rejected_identity";

export interface SemanticToolHost {
  scopeTools(scopeId?: string): ToolRegistration[];
  childTools(capability: "read" | "write"): ToolRegistration[];
  scopeExtension(scopeId?: string): Extension;
  childExtension(capability: "read" | "write"): Extension;
  openScopeConversation(
    scopeId: string,
    visibleRepositories?: readonly { repository: string; capability: "read" | "write" | "none" }[],
    ctx?: Context,
  ): Promise<ConversationId>;
  /** Bind an existing conversation (for example a channel's dialogue conversation) to a Discord scope. */
  bindConversationScope(conversationId: ConversationId, scopeId: string, ctx?: Context): Promise<void>;
  submitEvent(input: SubmitEventInput, ctx?: Context): Promise<SubmitEventOutcome>;
  deliverGateReply(reply: HumanGateReply, actorAuthorised: boolean, ctx?: Context): Promise<GateOutcome>;
  presentExternalBlockedGate(input: {
    workId: string;
    question: string;
    gateKey: string;
  }): Promise<{ gateId: string; status: "presented" | "already_pending" | "ignored_terminal" }>;
  clearExternalBlockedGates(workId: string): void;
  resolveGate(reply: HumanGateReply, ctx?: Context): Promise<{ ok: true } | { ok: false; reason: string }>;
  stopWork(input: { workId: string; disposition: WorkTerminalDisposition; reason: string }, ctx?: Context): Promise<StopOutcome | StopWorkResult>;
  reportWorkResult(input: { workId: string; summary: string; reportKey?: string }): Promise<{ status: "receipt" | "unknown"; effectId: string; remoteReceipt?: string }>;
  sendDiscordMessage(input: { workId: string; channelId: string; text: string; messageKey?: string }): Promise<{ status: "receipt" | "unknown"; effectId: string; remoteReceipt?: string }>;
  listOpenEffects(workId?: string): EffectRecord[];
  reconcileEffects(workId?: string): Promise<{ checked: number; reconciled: number; stillUnknown: number; open: number }>;
  getPendingGate(gateId: string): PendingGateEntry | undefined;
}

function toolJson(value: unknown, isError = false) {
  return {
    ...(isError && { isError: true }),
    output: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

function buildVerbatim(args: Record<string, unknown>): HumanGateVerbatim {
  const optionsRaw = Array.isArray(args.options) ? args.options : [];
  const options = optionsRaw
    .filter((item): item is { id: string; label: string } =>
      Boolean(item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string" && typeof (item as { label?: unknown }).label === "string"))
    .map((item) => ({ id: item.id, label: item.label }));
  const strOrNull = (val: unknown) => (typeof val === "string" ? val : null);
  return {
    title: typeof args.title === "string" ? args.title : "Operator Gate",
    prompt: typeof args.prompt === "string" ? args.prompt : "",
    options,
    diff: strOrNull(args.diff),
    draft: strOrNull(args.draft),
    pullRequest: strOrNull(args.pullRequest),
    sha: strOrNull(args.sha ?? args.expectedSha),
    command: strOrNull(args.command),
    blastRadius: strOrNull(args.blastRadius),
    rawExternalKind: null,
    rawRedactedPayload: null,
  };
}

export function openSemanticToolHost(deps: SemanticToolHostDeps): SemanticToolHost {
  const locks = deps.locks ?? createWorkLockManager();
  const now = deps.now ?? Date.now;
  const localCollaborator = deps.localCollaborator ?? createLocalCollaborator({
    store: deps.store,
    locks,
    registeredTargets: deps.localCollaborationTargets ?? [],
    inventory: deps.herdrInventory,
    hcExec: deps.hcExec,
    now,
  });
  const roleTemplate = deps.roleTemplate ?? loadRolePrompt();
  const humanStyle = deps.humanStyle ?? "## 共享短消息规范\n用短句，结论先行。";
  const pendingGates = new Map<string, PendingGateEntry>();
  deps.store.events.db.exec(`
    CREATE TABLE IF NOT EXISTS v2_pending_gates (
      gate_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      expected_sha TEXT,
      entry TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS herdr_pending_gates (
      gate_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      gate_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      request_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
  `);
  const v2GateCols = deps.store.events.db.prepare(`PRAGMA table_info(v2_pending_gates)`).all() as { name?: unknown }[];
  if (!v2GateCols.some((c) => c.name === "kind")) {
    deps.store.events.db.exec(`ALTER TABLE v2_pending_gates ADD COLUMN kind TEXT`);
  }

  function savePendingGate(entry: PendingGateEntry): void {
    pendingGates.set(entry.gateId, entry);
    deps.store.events.db.prepare(
      `INSERT OR REPLACE INTO v2_pending_gates (gate_id, work_id, task_id, payload_hash, expected_sha, entry, kind)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(entry.gateId, entry.workId, String(entry.taskId), entry.payloadHash, entry.expectedSha, entry.entry, entry.kind ?? null);
  }

  function loadPendingGate(gateId: string): PendingGateEntry | undefined {
    const cached = pendingGates.get(gateId);
    if (cached) return cached;
    const row = deps.store.events.db.prepare(
      `SELECT gate_id, work_id, task_id, payload_hash, expected_sha, entry, kind
       FROM v2_pending_gates WHERE gate_id = ?`,
    ).get(gateId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const rawKind = row.kind;
    const entry = String(row.entry) as HumanGateEntry;
    const kind: HumanGateKind | undefined = rawKind === "approval" || rawKind === "decision" || rawKind === "input"
      ? rawKind
      : entry === "apply_change"
        ? "approval"
        : undefined;
    const loaded: PendingGateEntry = {
      gateId: String(row.gate_id),
      workId: String(row.work_id),
      taskId: (Number.isFinite(Number(row.task_id)) ? Number(row.task_id) : String(row.task_id)) as TaskId,
      payloadHash: String(row.payload_hash),
      expectedSha: row.expected_sha === null ? null : String(row.expected_sha),
      entry,
      kind,
    };
    pendingGates.set(gateId, loaded);
    return loaded;
  }

  async function naturallyDone(tx: Tx, work: WorkIndexRecord, conversationId: ConversationId): Promise<boolean> {
    if (deps.store.events.db.prepare("SELECT 1 FROM v2_pending_gates WHERE work_id = ? LIMIT 1").get(work.workId)) return false;
    if ((await tx.doc(LiveDoc, conversationId)).run || (await tx.doc(InboxDoc, conversationId)).items.length > 0) return false;
    const anchorId = Number(work.anchorTaskId);
    const anchor = Number.isSafeInteger(anchorId) ? await tx.task(anchorId as TaskId) : undefined;
    if (anchor && anchor.state.status !== "terminal") return false;
    let found = !!anchor;
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks({ conversationId }, 100, cursor);
      if (page.items.some(task => task.state.status !== "terminal")) return false;
      found ||= page.items.length > 0;
      cursor = page.next;
    } while (cursor);
    return found;
  }

  function deletePendingGate(gateId: string): void {
    pendingGates.delete(gateId);
    deps.store.events.db.prepare(`DELETE FROM v2_pending_gates WHERE gate_id = ?`).run(gateId);
  }
  const followUpWaiters = new Map<string, FollowUpWaiter>();
  const externalBlockedGates = new Map<string, { workId: string; payloadHash: string; gateKey: string }>();
  const gateLocks = createWorkLockManager();
  const scopeByConversation = new Map<ConversationId, string>();
  const worktreeRootsByChild = new Map<string, string>();
  const submittedEventKeys = new Set<string>();

  async function resolveChildWorktreeRoot(childConversationId: string): Promise<string | undefined> {
    const cached = worktreeRootsByChild.get(childConversationId);
    if (cached) return cached;
    const work = getWorkIndexByChild(deps.store, childConversationId);
    if (!work) return undefined;
    const ensured = await deps.worktrees.ensure({
      repository: work.repository,
      workId: work.workId,
      target: work.target,
      capability: "read",
    });
    worktreeRootsByChild.set(childConversationId, ensured.path);
    return ensured.path;
  }

  function buildScopeInstructions(
    scopeId: string,
    visibleRepositories: readonly { repository: string; capability: "read" | "write" | "none" }[] = [],
  ): string {
    const activeWorks = listActiveWorksForScope(deps.store, scopeId).map((w) => ({
      workId: w.workId,
      repository: w.repository,
      target: w.target,
    }));
    return renderRoleInstructions(roleTemplate, humanStyle, {
      role: "scope-coordinator",
      repositories: visibleRepositories,
      activeWorks,
    });
  }

  function buildChildInstructions(
    repository: string,
    capability: "read" | "write",
    repoCtx: RepoInstructionContext,
    workId: string,
    target: string | null,
  ): string {
    return renderRoleInstructions(roleTemplate, humanStyle, {
      role: capability === "read" ? "work-child-read" : "work-child-write",
      repositories: [{ repository, capability }],
      responsibilities: `阅读 ${repoCtx.agentsPath} 与仓内提示词（${repoCtx.promptPaths.join(", ") || "无"}）。`,
      activeWorks: [{ workId, repository, target }],
    });
  }

  const workspaceReadTools: ToolRegistration[] = [
    defineTool({
      name: "read_file",
      description: "Read a file inside the assigned worktree using pure in-process Node I/O.",
      parameters: obj({
        path: str(),
        offset: opt(int({ minimum: 1 })),
        limit: opt(int({ minimum: 1, maximum: 500 })),
      }),
      replay: "safe",
      callers: ["model", "tools"],
      async execute(args, api) {
        const root = await resolveChildWorktreeRoot(String(api.conversationId));
        if (!root) return toolJson({ error: "worktree_root_not_bound" }, true);
        try {
          return toolJson(readWorkspaceFile(root, args.path, { offset: args.offset, limit: args.limit }));
        } catch (error) {
          return toolJson({ error: error instanceof Error ? error.message : "read_failed" }, true);
        }
      },
    }),
    defineTool({
      name: "list_dir",
      description: "List directory entries inside the assigned worktree.",
      parameters: obj({
        path: opt(str()),
      }),
      replay: "safe",
      callers: ["model", "tools"],
      async execute(args, api) {
        const root = await resolveChildWorktreeRoot(String(api.conversationId));
        if (!root) return toolJson({ error: "worktree_root_not_bound" }, true);
        try {
          return toolJson(listWorkspaceDir(root, args.path ?? "."));
        } catch (error) {
          return toolJson({ error: error instanceof Error ? error.message : "list_failed" }, true);
        }
      },
    }),
    defineTool({
      name: "search_text",
      description: "Search UTF-8 text inside the assigned worktree.",
      parameters: obj({
        pattern: str(),
        path: opt(str()),
        maxMatches: opt(int({ minimum: 1, maximum: 200 })),
      }),
      replay: "safe",
      callers: ["model", "tools"],
      async execute(args, api) {
        const root = await resolveChildWorktreeRoot(String(api.conversationId));
        if (!root) return toolJson({ error: "worktree_root_not_bound" }, true);
        try {
          return toolJson(searchWorkspaceText(root, args.pattern, { path: args.path, maxMatches: args.maxMatches }));
        } catch (error) {
          return toolJson({ error: error instanceof Error ? error.message : "search_failed" }, true);
        }
      },
    }),
  ];

  async function resolveCallerScopeId(
    api: { conversationId: ConversationId; commit<T>(fn: (tx: import("@earendil-works/pi-durable").Tx) => Promise<T> | T, ctx: Context): Promise<T> },
    context: Context,
    defaultScopeId?: string,
  ): Promise<string | undefined> {
    const cached = scopeByConversation.get(api.conversationId);
    if (cached) return cached;
    if (defaultScopeId) return defaultScopeId;
    const persisted = await api.commit(async (tx) => (await tx.doc(ConversationScopeDoc, `conv:${api.conversationId}`, null)).scopeId, context);
    if (persisted) {
      scopeByConversation.set(api.conversationId, persisted);
      return persisted;
    }
    return undefined;
  }

  async function scopeAllowsRepository(scopeId: string | undefined, repository: string,
    api: { conversationId: ConversationId; commit<T>(fn: (tx: Tx) => Promise<T>, ctx: Context): Promise<T> }, ctx: Context) {
    if (!scopeId || deps.scopeAllowsRepository?.(scopeId, repository) !== false) return true;
    // Dialogue tools enforce the parent channel's allowlist, including replies inside threads.
    // The automatic-event conversation has its own persisted binding to the configured channel.
    return api.commit(async tx => (await tx.doc(ScopeSessionDoc, `scope:${scopeId}`, null)).id !== api.conversationId, ctx);
  }

  function buildHerdrObjective(input: {
    repository: string;
    target: string | null;
    capability: "read" | "write";
    repoCtx: RepoInstructionContext;
    objective: string;
  }): string {
    const promptRefs = input.repoCtx.promptPaths.length > 0
      ? input.repoCtx.promptPaths.join(", ")
      : "none";
    const capabilityNote = input.capability === "read"
      ? "read-only investigation and analysis; do not modify files or perform external writes."
      : "implementation/write allowed locally; external writes or destructive actions require operator confirmation.";
    return [
      `Repository: ${input.repository}`,
      `Target: ${input.target ?? "none"}`,
      `Capability: ${input.capability} (${capabilityNote})`,
      `Instructions: ${input.repoCtx.agentsPath}; Prompts: ${promptRefs}`,
      "",
      "Objective:",
      input.objective,
    ].join("\n");
  }

  function saveExternalBlockedGate(entry: {
    gateId: string;
    workId: string;
    gateKey: string;
    payloadHash: string;
    request: HumanGateRequest;
  }): void {
    externalBlockedGates.set(entry.gateId, {
      workId: entry.workId,
      payloadHash: entry.payloadHash,
      gateKey: entry.gateKey,
    });
    deps.store.events.db.prepare(
      `INSERT OR REPLACE INTO herdr_pending_gates (gate_id, work_id, gate_key, payload_hash, request_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(entry.gateId, entry.workId, entry.gateKey, entry.payloadHash, JSON.stringify(entry.request), now());
  }

  function loadExternalBlockedGate(gateId: string): { workId: string; payloadHash: string; gateKey: string } | undefined {
    const cached = externalBlockedGates.get(gateId);
    if (cached) return cached;
    const row = deps.store.events.db.prepare(
      `SELECT work_id, gate_key, payload_hash FROM herdr_pending_gates WHERE gate_id = ?`,
    ).get(gateId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const loaded = {
      workId: String(row.work_id),
      gateKey: String(row.gate_key),
      payloadHash: String(row.payload_hash),
    };
    externalBlockedGates.set(gateId, loaded);
    return loaded;
  }

  function deleteExternalBlockedGate(gateId: string): void {
    externalBlockedGates.delete(gateId);
    deps.store.events.db.prepare(`DELETE FROM herdr_pending_gates WHERE gate_id = ?`).run(gateId);
  }

  function clearExternalGatesForWork(workId: string): void {
    for (const [gateId, gate] of externalBlockedGates) {
      if (gate.workId === workId) externalBlockedGates.delete(gateId);
    }
    deps.store.events.db.prepare(`DELETE FROM herdr_pending_gates WHERE work_id = ?`).run(workId);
  }

  function hasExternalPendingGate(workId: string): boolean {
    for (const gate of externalBlockedGates.values()) {
      if (gate.workId === workId) return true;
    }
    return !!deps.store.events.db.prepare(
      `SELECT 1 FROM herdr_pending_gates WHERE work_id = ? LIMIT 1`,
    ).get(workId);
  }

  function makeInspectTool(defaultScopeId?: string): ToolRegistration {
    return defineTool({
      name: "inspect",
      description: "Inspect work history, GitHub objects, local Herdr terminals, worktrees, repositories, or service health.",
      parameters: obj({
        query: union([
          lit("work"),
          lit("terminals"),
          lit("worktrees"),
          lit("health"),
          lit("github"),
          lit("repos"),
        ]),
        workId: opt(str()),
        repository: opt(str()),
        includeDisabled: opt(bool()),
        objectKind: opt(union([lit("issue"), lit("pull_request")])),
        objectNumber: opt(int({ minimum: 1 })),
      }),
      replay: "safe",
      callers: ["model"],
      async execute(args, api, context) {
        const callerScopeId = await resolveCallerScopeId(api, context, defaultScopeId);
        const childWork = getWorkIndexByChild(deps.store, String(api.conversationId));
        switch (args.query) {
          case "work": {
            if (args.workId) {
              const work = deps.store.getWorkIndex(args.workId);
              if (!work) return toolJson({ error: "work_not_found" }, true);
              if (callerScopeId && work.discordScopeId !== callerScopeId) {
                return toolJson({ error: "scope_isolation_violation" }, true);
              }
              if (childWork && work.workId !== childWork.workId) {
                return toolJson({ error: "scope_isolation_violation" }, true);
              }
              return toolJson({
                work,
                effects: deps.store.listWorkEffects(work.workId),
              });
            }
            if (childWork) {
              return toolJson({
                works: [childWork],
                effects: deps.store.listWorkEffects(childWork.workId),
              });
            }
            const works = callerScopeId ? listWorksForScope(deps.store, callerScopeId) : [];
            return toolJson({ works });
          }
          case "terminals": {
            const inventory = (deps.herdrInventory
              ? await deps.herdrInventory()
              : listLocalHerdrInventory(() => { throw new Error("herdr_runner_unavailable"); })) as LocalInventoryResult;
            const effectiveScope = callerScopeId ?? childWork?.discordScopeId;
            if (inventory !== "unknown" && effectiveScope) {
              const scopeWorks = listWorksForScope(deps.store, effectiveScope);
              const visibleWorkIds = new Set(scopeWorks.map((w) => w.workId));
              const visibleTerminalNames = new Set(scopeWorks.map((w) => herdrWorkTerminalName(w.workId)));
              const visibleAddresses = new Set<string>();
              for (const w of scopeWorks) {
                const handle = deps.herdrWorkAdapter?.getHandle(w.workId);
                if (handle) {
                  visibleTerminalNames.add(handle.terminalName);
                  if (handle.address) visibleAddresses.add(handle.address);
                }
              }
              await Promise.all(
                scopeWorks
                  .filter((w) => w.disposition === null && !w.childConversationId.startsWith("herdr:") && !worktreeRootsByChild.has(w.childConversationId))
                  .map((w) => resolveChildWorktreeRoot(w.childConversationId).catch(() => undefined)),
              );
              const visibleRoots = new Set(
                [...worktreeRootsByChild.entries()]
                  .filter(([cid]) => {
                    const w = getWorkIndexByChild(deps.store, cid);
                    return w && w.discordScopeId === effectiveScope;
                  })
                  .map(([, path]) => path),
              );
              const filteredTerminals = inventory.terminals.filter((term) => {
                if (term.cwd && visibleRoots.has(term.cwd)) return true;
                if (term.name && (visibleWorkIds.has(term.name) || visibleTerminalNames.has(term.name))) return true;
                if (visibleAddresses.has(term.address)) return true;
                return false;
              });
              return toolJson({ ...inventory, terminals: filteredTerminals });
            }
            return toolJson(inventory);
          }
          case "worktrees": {
            const list = (await deps.worktrees.list?.()) ?? [];
            const effectiveScope = callerScopeId ?? childWork?.discordScopeId;
            if (effectiveScope) {
              const visibleWorkIds = new Set(listWorksForScope(deps.store, effectiveScope).map((w) => w.workId));
              const filtered = list.filter((wt) => wt.workId && visibleWorkIds.has(wt.workId));
              return toolJson({ worktrees: filtered });
            }
            return toolJson({ worktrees: list });
          }
          case "health": {
            const health = (await deps.healthCheck?.()) ?? { status: "ok", timestamp: now() };
            return toolJson(health);
          }
          case "github": {
            if (!args.repository) return toolJson({ error: "missing_repository" }, true);
            const repository = args.repository.toLowerCase();
            if ((childWork && childWork.repository !== repository) ||
              !await scopeAllowsRepository(callerScopeId, repository, api, context)) {
              return toolJson({ error: "scope_isolation_violation" }, true);
            }
            if (args.objectKind && args.objectNumber) {
              const objResult = await deps.github.read.readObject({
                repository: args.repository,
                kind: args.objectKind,
                number: args.objectNumber,
              });
              return toolJson({ object: objResult });
            }
            if (deps.github.read.listObjects && args.objectKind) {
              const items = await deps.github.read.listObjects({
                repository: args.repository,
                kind: args.objectKind,
              });
              return toolJson({ objects: items });
            }
            return toolJson({ error: "missing_object_selector" }, true);
          }
          case "repos": {
            if (!deps.listRepos) {
              return toolJson({ repos: [], skippedCount: 0, skippedReasons: [] });
            }
            const knownSecrets = deps.secrets ? deps.secrets() : [];
            if (knownSecrets === undefined) {
              return toolJson({ error: "redaction_unavailable" }, true);
            }
            let result: { repos: ControlPlaneRepoInfo[]; skipped: SkippedRegistryEntry[] };
            try {
              result = deps.listRepos({ includeDisabled: args.includeDisabled });
            } catch (error) {
              const msg = error instanceof Error ? error.message : "";
              const code = msg.startsWith("registry_invalid")
                ? "registry_invalid"
                : msg === "registry_unsafe" || msg === "registry_unreadable"
                  ? "repo_registry_unreadable"
                  : "repo_registry_unavailable";
              return toolJson({ error: code }, true);
            }
            const sanitize = (value: string | null) =>
              value === null ? null : redactInlineLocalPaths(redactSecretText(value, knownSecrets));
            return toolJson({
              repos: result.repos.map(({ id, repository, botEnabled, hasAgentsMd, configuredWorkflow, discordChannel, channelId }) => ({
                id: sanitize(id),
                repository: sanitize(repository),
                botEnabled,
                hasAgentsMd,
                configuredWorkflow,
                discordChannel: sanitize(discordChannel),
                channelId,
              })),
              skippedCount: result.skipped.length,
              skippedReasons: result.skipped.map((s) => s.reason),
            });
          }
          default:
            return toolJson({ error: "unsupported_inspect_query" }, true);
        }
      },
    });
  }

  function makeStartWorkTool(defaultScopeId?: string): ToolRegistration {
    return defineTool({
      name: "start_work",
      description: "Start isolated background work in a Work Child Conversation.",
      parameters: obj({
        repository: str(),
        objective: str(),
        target: opt(str()),
        capability: union([lit("read"), lit("write")]),
      }),
      replay: "safe",
      callers: ["model"],
      async execute(args, api, context) {
        const repository = args.repository.toLowerCase();
        const scopeId = await resolveCallerScopeId(api, context, defaultScopeId);
        if (!repositoryIdentity(deps.serviceIdentity, repository) || !await scopeAllowsRepository(scopeId, repository, api, context)) {
          return toolJson({ error: "scope_isolation_violation" }, true);
        }
        const target = args.target ?? null;
        const wKey = workKey(repository, target, args.objective);
        const discordScopeId = scopeId ?? String(api.conversationId);

        if (deps.herdrWorkAdapter) {
          const existing = deps.store.getWorkIndex(wKey);
          if (existing) {
            if (existing.discordScopeId !== discordScopeId) {
              return toolJson({ error: "scope_isolation_violation" }, true);
            }
            if (existing.disposition !== null) {
              return toolJson({ outcome: "ignored_terminal", workId: existing.workId, disposition: existing.disposition });
            }
            const isHerdrOwned =
              deps.herdrWorkAdapter.getHandle(existing.workId) !== null
              || existing.childConversationId.startsWith("herdr:");
            if (!isHerdrOwned) {
              return toolJson({
                workId: existing.workId,
                repository: existing.repository,
                target: existing.target,
                status: "already_active",
              });
            }
          }
          const worktree = await deps.worktrees.ensure({
            repository,
            workId: wKey,
            target,
            capability: args.capability,
          });
          const repoCtx = await deps.registryContext(repository);
          const builtObjective = buildHerdrObjective({
            repository,
            target,
            capability: args.capability,
            repoCtx,
            objective: args.objective,
          });
          const result = await deps.herdrWorkAdapter.startWork({
            workId: wKey,
            repository,
            target,
            repoPath: worktree.path,
            objective: builtObjective,
            discordScopeId: String(discordScopeId),
            anchorTaskId: String(api.taskId),
          });
          if ("outcome" in result) {
            return toolJson({ outcome: "ignored_terminal", workId: wKey, disposition: result.disposition });
          }
          if (result.status === "unknown") {
            return toolJson({ error: "herdr_inventory_unavailable" }, true);
          }
          return toolJson({
            workId: wKey,
            repository,
            target,
            capability: args.capability,
            status: result.status,
            terminalName: result.terminalName,
            address: result.address,
          });
        }

        return locks.withWorkLock(wKey, async () => {
          const existing = deps.store.getWorkIndex(wKey);
          if (existing) {
            if (existing.discordScopeId !== discordScopeId) {
              return toolJson({ error: "scope_isolation_violation" }, true);
            }
            if (existing.disposition !== null) {
              return toolJson({ outcome: "ignored_terminal", workId: existing.workId, disposition: existing.disposition });
            }
            return toolJson({ workId: existing.workId, repository: existing.repository, target: existing.target, status: "already_active" });
          }

          const worktree = await deps.worktrees.ensure({
            repository,
            workId: wKey,
            target,
            capability: args.capability,
          });
          const repoCtx = await deps.registryContext(repository);
          const childInstructions = buildChildInstructions(repository, args.capability, repoCtx, wKey, target);
          const childExt = childExtension(args.capability);
          const allChildTools = childTools("write");

          const childId = await api.commit(async (tx) => {
            const created = await tx.createConversation({
              ownership: { kind: "task", taskId: api.taskId },
            });
            if (args.capability === "read") {
              await configureReadOnlyChildTools(tx, created.id, {
                model: deps.models.child,
                instructions: childInstructions,
                extensions: [childExt],
                candidateTools: allChildTools,
                disallowedTools: ["apply_change", "write_file", "edit_file", "bash"],
              });
            } else {
              await configure(tx, created.id, {
                model: deps.models.child,
                instructions: childInstructions,
                extensions: [childExt],
                tools: allChildTools,
              });
            }
            return created.id;
          }, context);

          worktreeRootsByChild.set(String(childId), worktree.path);
          deps.store.registerWorkIndex({
            workId: wKey,
            repository,
            target,
            anchorTaskId: String(api.taskId),
            childConversationId: String(childId),
            discordScopeId: String(discordScopeId),
          });

          const childConv = await api.conversation(childId, context);
          if (childConv) {
            await childConv.submit({
              type: "input",
              requestId: stableKey("start", wKey, args.objective),
              content: args.objective,
              whenBusy: "followUp",
            }, context);
          }

          return toolJson({
            workId: wKey,
            repository,
            target,
            capability: args.capability,
            status: "started",
          });
        });
      },
    });
  }

  function makeSendWorkTool(defaultScopeId?: string): ToolRegistration {
    return defineTool({
      name: "send_work",
      description: "Send follow-up instructions or review feedback to an active work child.",
      parameters: obj({
        workId: str(),
        text: str(),
      }),
      replay: "safe",
      callers: ["model"],
      async execute(args, api, context) {
        const callerScopeId = await resolveCallerScopeId(api, context, defaultScopeId);
        const existingWork = deps.store.getWorkIndex(args.workId);
        if (!existingWork) return toolJson({ error: "work_not_found" }, true);
        if (callerScopeId && existingWork.discordScopeId !== callerScopeId) {
          return toolJson({ error: "scope_isolation_violation" }, true);
        }
        if (existingWork.disposition !== null) {
          return toolJson({ outcome: "ignored_terminal", workId: existingWork.workId, disposition: existingWork.disposition });
        }
        if (deps.herdrWorkAdapter?.getHandle(existingWork.workId)) {
          const sent = await deps.herdrWorkAdapter.sendWork({ workId: existingWork.workId, text: args.text });
          if ("outcome" in sent) {
            return toolJson({ outcome: "ignored_terminal", workId: existingWork.workId, disposition: sent.disposition });
          }
          if (sent.status === "unknown") {
            return toolJson({ error: "herdr_inventory_unavailable" }, true);
          }
          if (sent.status === "not_found") {
            return toolJson({ error: "work_not_found" }, true);
          }
          return toolJson({
            outcome: "sent",
            workId: existingWork.workId,
            address: sent.address,
            respawned: sent.respawned,
          });
        }
        return locks.withWorkLock(args.workId, async () => {
          const work = deps.store.getWorkIndex(args.workId);
          if (!work) return toolJson({ error: "work_not_found" }, true);
          if (callerScopeId && work.discordScopeId !== callerScopeId) {
            return toolJson({ error: "scope_isolation_violation" }, true);
          }
          if (work.disposition !== null) {
            return toolJson({ outcome: "ignored_terminal", workId: work.workId, disposition: work.disposition });
          }
          const conv = await deps.harness.conversation(Number(work.childConversationId) as ConversationId, context);
          if (!conv) return toolJson({ error: "child_conversation_missing" }, true);
          await conv.submit({
            type: "input",
            requestId: stableKey("send", work.workId, args.text),
            content: args.text,
            whenBusy: "followUp",
          }, context);
          return toolJson({ outcome: "sent", workId: work.workId });
        });
      },
    });
  }

  const followUpTool: ToolRegistration = defineTool({
    name: "follow_up",
    description: "Wait durably until a deadline or an object event signal.",
    parameters: obj({
      until: opt(int({ minimum: 0 })),
      repository: opt(str()),
      target: opt(str()),
    }),
    replay: "safe",
    callers: ["model"],
    async execute(args, api, context) {
      const work = getWorkIndexByChild(deps.store, String(api.conversationId));
      const signalKey = args.repository
        ? stableKey("follow_up", work?.workId ?? String(api.conversationId), args.repository.toLowerCase(), args.target ?? null)
        : undefined;
      if (api.wake) {
        if (signalKey) {
          followUpWaiters.delete(signalKey);
          const sig = await api.readSignal(FollowUpEventSignal, signalKey, context);
          if (sig?.kind === "value") {
            return toolJson({ outcome: "event_received", event: sig.value });
          }
        }
        return toolJson({ outcome: "woke", reason: api.wake });
      }
      if (signalKey) {
        followUpWaiters.set(signalKey, {
          workId: work?.workId ?? String(api.conversationId),
          taskId: api.taskId,
          signalKey,
        });
      }
      return {
        kind: "sleep",
        ...(args.until !== undefined && { until: args.until }),
        ...(signalKey && { signals: [FollowUpEventSignal.key(signalKey)] }),
        checkpoint: { phase: "following_up", signalKey: signalKey ?? null },
      };
    },
    async cancel(_args, api) {
      const work = getWorkIndexByChild(deps.store, String(api.conversationId));
      for (const [key, waiter] of followUpWaiters) {
        if (waiter.taskId === api.taskId || (work && waiter.workId === work.workId)) {
          followUpWaiters.delete(key);
        }
      }
    },
  });

  function makeStopWorkTool(defaultScopeId?: string): ToolRegistration {
    return defineTool({
      name: "stop_work",
      description: "End Bot ownership of a work item as stopped or handed_off.",
      parameters: obj({
        workId: str(),
        disposition: union([lit("stopped"), lit("handed_off")]),
        reason: str(),
      }),
      replay: "safe",
      callers: ["model"],
      async execute(args, api, context) {
        const callerScopeId = await resolveCallerScopeId(api, context, defaultScopeId);
        const work = deps.store.getWorkIndex(args.workId);
        if (work && callerScopeId && work.discordScopeId !== callerScopeId) {
          return toolJson({ error: "scope_isolation_violation" }, true);
        }
        if (deps.herdrWorkAdapter?.getHandle(args.workId)) {
          const outcome = await deps.herdrWorkAdapter.stopWork({
            workId: args.workId,
            disposition: args.disposition,
            reason: args.reason,
          });
          if (outcome.outcome === "committed_terminal" || outcome.outcome === "already_terminal") {
            clearExternalGatesForWork(args.workId);
          }
          return toolJson(outcome, outcome.outcome === "not_found" || outcome.outcome === "disposition_conflict");
        }
        const outcome = await stopWorkControl({
          store: deps.store,
          locks,
          abortConversation: async (convId, ctx) => {
            const conv = await deps.harness.conversation(Number(convId) as ConversationId, ctx);
            await conv?.abort(ctx);
          },
          onQueueCleanup: deps.onQueueCleanup,
        }, {
          workId: args.workId,
          disposition: args.disposition,
          reason: args.reason,
          ctx: context,
        });
        return toolJson(outcome, outcome.outcome === "not_found" || outcome.outcome === "disposition_conflict");
      },
    });
  }

  function makeCollaborateLocalTool(defaultScopeId?: string): ToolRegistration {
    return defineTool({
      name: "collaborate_local",
      description: "Explicitly collaborate with registered external local Pi or Herdr sessions (non-Durable local process boundary).",
      parameters: obj({
        action: union([lit("list"), lit("start"), lit("notify"), lit("stop")]),
        targetId: opt(str()),
        repository: opt(str()),
        workId: opt(str()),
        sessionKey: opt(str()),
        objective: opt(str()),
        message: opt(str()),
        address: opt(str()),
        reason: opt(str()),
      }),
      replay: "safe",
      callers: ["model"],
      async execute(args, api, context) {
        const callerScopeId = await resolveCallerScopeId(api, context, defaultScopeId);
        const effectiveScopeId = callerScopeId ?? String(api.conversationId);
        switch (args.action) {
          case "list": {
            const result = await localCollaborator.list({
              discordScopeId: effectiveScopeId,
              targetId: args.targetId,
              repository: args.repository,
            });
            return toolJson(result, !result.ok);
          }
          case "start": {
            if (!args.targetId) {
              return toolJson({ error: "missing_target_id" }, true);
            }
            const result = await localCollaborator.start({
              discordScopeId: effectiveScopeId,
              targetId: args.targetId,
              repository: args.repository,
              workId: args.workId,
              sessionKey: args.sessionKey,
              objective: args.objective,
              anchorTaskId: String(api.taskId),
            });
            return toolJson(result, !result.ok);
          }
          case "notify": {
            if (!args.targetId) {
              return toolJson({ error: "missing_target_id" }, true);
            }
            if (!args.message) {
              return toolJson({ error: "missing_message" }, true);
            }
            const result = await localCollaborator.notify({
              discordScopeId: effectiveScopeId,
              targetId: args.targetId,
              repository: args.repository,
              workId: args.workId,
              address: args.address,
              message: args.message,
            });
            return toolJson(result, !result.ok);
          }
          case "stop": {
            if (!args.targetId) {
              return toolJson({ error: "missing_target_id" }, true);
            }
            const result = await localCollaborator.stop({
              discordScopeId: effectiveScopeId,
              targetId: args.targetId,
              repository: args.repository,
              workId: args.workId,
              address: args.address,
              reason: args.reason,
            });
            return toolJson(result, !result.ok);
          }
        }
      },
    });
  }

  const askOperatorTool: ToolRegistration = defineTool({
    name: "ask_operator",
    description: "Park on a typed HumanGate signal waiting for an authorized operator reply.",
    parameters: obj({
      kind: union([lit("decision"), lit("approval"), lit("input")]),
      title: str(),
      prompt: str(),
      options: opt(arr(obj({ id: str(), label: str() }))),
      targetRef: opt(str()),
      background: opt(str()),
      rationale: opt(str()),
    }),
    replay: "safe",
    callers: ["model"],
    async execute(args, api, context) {
      const work = getWorkIndexByChild(deps.store, String(api.conversationId));
      const workId = work?.workId ?? String(api.conversationId);
      const gateId = stableKey("ask_operator", workId, api.callId);
      const verbatim = buildVerbatim(args as unknown as Record<string, unknown>);
      const payloadHash = gatePayloadHash(verbatim);

      const sig = await api.readSignal(HumanGateSignal, gateId, context);
      if (sig?.kind === "value") {
        deletePendingGate(gateId);
        if (sig.value.payloadHash !== payloadHash) {
          return toolJson({ error: "gate_payload_hash_mismatch" }, true);
        }
        return toolJson({
          gateId,
          actorId: sig.value.actorId,
          optionId: sig.value.optionId,
          inputText: sig.value.inputText,
          sha: sig.value.sha,
        });
      }
      if (sig?.kind === "expired") {
        deletePendingGate(gateId);
        return toolJson({ error: "gate_expired" }, true);
      }

      const alreadyPresented = loadPendingGate(gateId);
      if (!alreadyPresented) {
        const payload: HumanGatePayload = {
          gateId,
          kind: args.kind as HumanGateKind,
          recognized: true,
          verbatimRequired: verbatim,
          botProcessable: {
            background: args.background ?? null,
            rationale: args.rationale ?? null,
          },
          payloadHash,
          targetRef: args.targetRef ?? work?.target ?? null,
        };
        savePendingGate({
          gateId,
          workId,
          taskId: api.taskId,
          payloadHash,
          expectedSha: null,
          entry: "ask_operator",
          kind: args.kind as HumanGateKind,
        });
        await deps.presentGate({
          gateId,
          workId,
          entry: "ask_operator",
          payload,
        });
      }
      return {
        kind: "sleep",
        signals: [HumanGateSignal.key(gateId)],
        checkpoint: { phase: "parked", gateId, payloadHash },
      };
    },
    async cancel(_args, api) {
      const work = getWorkIndexByChild(deps.store, String(api.conversationId));
      const workId = work?.workId ?? String(api.conversationId);
      const gateId = stableKey("ask_operator", workId, api.callId);
      deletePendingGate(gateId);
      // Never reap local terminal/worktree handles and never create recovery approvals.
      await deps.onGateCancel?.(gateId);
    },
  });

  const applyChangeTool: ToolRegistration = defineTool({
    name: "apply_change",
    description: "Request an external write (issue, PR, review, or deploy) after HumanGate approval and pre-write revalidation.",
    parameters: obj({
      intent: str(),
      title: str(),
      prompt: str(),
      targetRef: opt(str()),
      expectedVersion: opt(str()),
      expectedSha: opt(str()),
      draftHash: opt(str()),
      diff: opt(str()),
      draft: opt(str()),
      pullRequest: opt(str()),
      command: opt(str()),
      blastRadius: opt(str()),
      background: opt(str()),
      rationale: opt(str()),
      payload: map(unknown()),
    }),
    replay: "safe",
    callers: ["model"],
    async execute(args, api, context) {
      const work = getWorkIndexByChild(deps.store, String(api.conversationId));
      if (!work) return toolJson({ error: "work_index_not_found" }, true);
      if (work.disposition !== null) {
        return toolJson({ outcome: "ignored_terminal", disposition: work.disposition }, true);
      }

      const gateId = stableKey("apply_change", work.workId, api.callId);
      const sig = await api.readSignal(HumanGateSignal, gateId, context);
      if (sig?.kind !== "value") {
        return toolJson({ error: "gate_approval_missing" }, true);
      }
      if (sig.value.optionId !== "approve") {
        return toolJson({ error: "gate_rejected", optionId: sig.value.optionId }, true);
      }
      if (args.expectedSha && sig.value.sha !== args.expectedSha) {
        return toolJson({ error: "gate_sha_mismatch" }, true);
      }
      if (typeof deps.revalidateApplyChange !== "function") {
        return toolJson({ error: "revalidation_unavailable" }, true);
      }

      const actorId = sig.value.actorId;
      const targetRef = args.targetRef ?? work.target;
      const effectId = stableKey("effect", work.workId, api.callId);

      // B5: Serialize outbound write critical section under the SAME per-work lock as stop_work.
      return locks.withWorkLock(work.workId, async () => {
        const freshWork = deps.store.getWorkIndex(work.workId);
        if (!freshWork) return toolJson({ error: "work_index_not_found" }, true);
        if (freshWork.disposition !== null) {
          return toolJson({ outcome: "ignored_terminal", disposition: freshWork.disposition }, true);
        }

        const serviceIdentity = repositoryIdentity(deps.serviceIdentity, freshWork.repository);
        if (!serviceIdentity) return toolJson({ error: "repository_identity_unavailable" }, true);
        const reval = await deps.revalidateApplyChange({
          work: freshWork,
          intent: args.intent,
          actorId,
          targetRef,
          expectedVersion: args.expectedVersion ?? null,
          expectedSha: args.expectedSha ?? null,
          draftHash: args.draftHash ?? null,
          payload: args.payload as Record<string, unknown>,
        });
        if (!reval.ok) {
          return toolJson({ error: "revalidation_failed", reason: reval.reason }, true);
        }

        deps.store.beginWorkEffect({
          effectId,
          workId: freshWork.workId,
          intent: args.intent,
          canonicalPayloadSummary: canonicalPayloadSummary(args.intent, {
            ...(args.payload as Record<string, unknown>),
            repository: freshWork.repository,
            target: freshWork.target,
          }),
          approvalRef: gateId,
        });

        const { claimed, effect } = deps.store.markWorkEffectUnknown(effectId);
        if (effect.settlement === "receipt") {
          return toolJson({ status: "receipt", effectId, remoteReceipt: effect.remoteReceipt });
        }
        if (!claimed && effect.settlement === "unknown") {
          if (deps.github.write.reconcile) {
            const reconciled = await deps.github.write.reconcile(effect, freshWork);
            if (reconciled.status === "found") {
              const saved = deps.store.recordWorkEffectReceipt(effectId, reconciled.remoteReceipt);
              return toolJson({ status: "receipt", effectId, remoteReceipt: saved.remoteReceipt });
            }
          }
          return toolJson({
            status: "unknown",
            effectId,
            message: "External write status is unknown; reconciliation required without resending.",
          }, true);
        }

        const remoteReceipt = await deps.github.write.write({
          work: freshWork,
          intent: args.intent,
          payload: args.payload as Record<string, unknown>,
          actorId,
          serviceIdentity,
          sha: args.expectedSha ?? null,
          draftHash: args.draftHash ?? null,
          expectedVersion: args.expectedVersion ?? null,
        });
        const saved = deps.store.recordWorkEffectReceipt(effectId, remoteReceipt);
        return toolJson({ status: "receipt", effectId, remoteReceipt: saved.remoteReceipt });
      });
    },
    async cancel(_args, api) {
      const work = getWorkIndexByChild(deps.store, String(api.conversationId));
      if (!work) return;
      const gateId = stableKey("apply_change", work.workId, api.callId);
      deletePendingGate(gateId);
      await deps.onGateCancel?.(gateId);
    },
  });

  const applyChangeBeforeToolHook = hook(ToolTask, {
    async beforeTool(call, api, context) {
      if (call.name !== "apply_change") return {};
      const work = getWorkIndexByChild(deps.store, String(api.conversationId));
      if (!work) return { block: "work_index_not_found" };
      if (work.disposition !== null) return { block: "work_already_terminal" };

      const args = (call.arguments ?? {}) as Record<string, unknown>;
      const gateId = stableKey("apply_change", work.workId, call.id);
      const expectedSha = typeof args.expectedSha === "string" ? args.expectedSha : null;
      const verbatim = buildVerbatim({
        ...args,
        options: [
          { id: "approve", label: "Approve" },
          { id: "reject", label: "Reject" },
        ],
      });
      const payloadHash = gatePayloadHash(verbatim);

      const sig = await api.readSignal(HumanGateSignal, gateId, context);
      if (!sig) {
        const alreadyPresented = loadPendingGate(gateId);
        if (!alreadyPresented) {
          savePendingGate({
            gateId,
            workId: work.workId,
            taskId: api.taskId,
            payloadHash,
            expectedSha,
            entry: "apply_change",
            kind: "approval",
          });
          await deps.presentGate({
            gateId,
            workId: work.workId,
            entry: "apply_change",
            payload: {
              gateId,
              kind: "approval",
              recognized: true,
              verbatimRequired: verbatim,
              botProcessable: {
                background: typeof args.background === "string" ? args.background : null,
                rationale: typeof args.rationale === "string" ? args.rationale : null,
              },
              payloadHash,
              targetRef: typeof args.targetRef === "string" ? args.targetRef : work.target,
            },
          });
        }
        return { sleep: { signals: [HumanGateSignal.key(gateId)] } };
      }
      if (sig.kind === "expired") {
        deletePendingGate(gateId);
        return { block: "gate_expired" };
      }
      deletePendingGate(gateId);
      if (sig.value.payloadHash !== payloadHash) {
        return { block: "gate_payload_hash_mismatch" };
      }
      if (sig.value.optionId !== "approve") {
        return { block: `gate_rejected:${sig.value.optionId ?? "missing_option"}` };
      }
      if (expectedSha !== null && sig.value.sha !== expectedSha) {
        return { block: "gate_sha_mismatch" };
      }
      if (typeof deps.revalidateApplyChange !== "function") {
        return { block: "revalidation_unavailable" };
      }
      const reval = await deps.revalidateApplyChange({
        work,
        intent: typeof args.intent === "string" ? args.intent : "",
        actorId: sig.value.actorId,
        targetRef: typeof args.targetRef === "string" ? args.targetRef : work.target,
        expectedVersion: typeof args.expectedVersion === "string" ? args.expectedVersion : null,
        expectedSha,
        draftHash: typeof args.draftHash === "string" ? args.draftHash : null,
        payload: (args.payload && typeof args.payload === "object" ? args.payload : {}) as Record<string, unknown>,
      });
      if (!reval.ok) {
        return { block: `revalidation_failed:${reval.reason}` };
      }
      return {};
    },
  });

  function scopeTools(scopeId?: string): ToolRegistration[] {
    return [
      makeInspectTool(scopeId),
      makeStartWorkTool(scopeId),
      makeSendWorkTool(scopeId),
      followUpTool,
      makeStopWorkTool(scopeId),
      makeCollaborateLocalTool(scopeId),
    ];
  }

  function childTools(capability: "read" | "write"): ToolRegistration[] {
    const base: ToolRegistration[] = [
      makeInspectTool(),
      followUpTool,
      askOperatorTool,
      ...workspaceReadTools,
    ];
    if (capability === "write") base.push(applyChangeTool);
    return base;
  }

  function reportWorkResult(input: { workId: string; summary: string; reportKey?: string }) {
    const effectId = stableKey("result_report", input.workId, input.reportKey ?? input.summary);
    const payloadSummary = canonicalPayloadSummary("result_report", { workId: input.workId, summary: input.summary });
    return locks.withWorkLock(input.workId, async () => {
      if (!deps.onReportWorkResult) throw new Error("report_work_result_port_unavailable");
      const existingEffect = deps.store.getEffect(effectId);
      if (existingEffect) {
        if (
          existingEffect.workId !== input.workId
          || existingEffect.intent !== "result_report"
          || existingEffect.canonicalPayloadSummary !== payloadSummary
        ) {
          throw new Error(`work_effect_conflict: ${effectId}`);
        }
        if (existingEffect.settlement === "receipt") {
          return { status: "receipt" as const, effectId, remoteReceipt: existingEffect.remoteReceipt! };
        }
      }
      const currentWork = deps.store.getWorkIndex(input.workId);
      const hasPendingGate = hasExternalPendingGate(input.workId) || !!deps.store.events.db.prepare(
        "SELECT 1 FROM v2_pending_gates WHERE work_id = ? LIMIT 1",
      ).get(input.workId);
      if (!currentWork || currentWork.disposition !== null || hasPendingGate) {
        return { status: "unknown" as const, effectId };
      }
      deps.store.beginWorkEffect({
        effectId,
        workId: input.workId,
        intent: "result_report",
        canonicalPayloadSummary: payloadSummary,
      });
      const { claimed, effect } = deps.store.markWorkEffectUnknown(effectId);
      if (effect.settlement === "receipt") {
        return { status: "receipt" as const, effectId, remoteReceipt: effect.remoteReceipt! };
      }
      if (!claimed && effect.settlement === "unknown") {
        if (deps.reconcileWorkResult) {
          const rec = await deps.reconcileWorkResult(effect);
          if (rec.status === "found") {
            const saved = deps.store.recordWorkEffectReceipt(effectId, rec.remoteReceipt);
            return { status: "receipt" as const, effectId, remoteReceipt: saved.remoteReceipt! };
          }
          if (rec.status !== "absent") {
            return { status: "unknown" as const, effectId };
          }
        } else {
          return { status: "unknown" as const, effectId };
        }
      }
      try {
        const remoteReceipt = await deps.onReportWorkResult({ work: currentWork, effectId, summary: input.summary });
        const saved = deps.store.recordWorkEffectReceipt(effectId, remoteReceipt);
        return { status: "receipt" as const, effectId, remoteReceipt: saved.remoteReceipt! };
      } catch (error) {
        if (error instanceof Error && error.message === "result_history_unavailable") {
          return { status: "unknown" as const, effectId };
        }
        throw error;
      }
    });
  }

  const childCompletionAfterRunHook = hook(GenerationTask, {
    async afterRun(run, api, context) {
      if (!deps.onReportWorkResult) return undefined;
      const work = getWorkIndexByChild(deps.store, String(api.conversationId));
      if (!work || work.disposition !== null) return undefined;
      if (deps.store.events.db.prepare("SELECT 1 FROM v2_pending_gates WHERE work_id = ? LIMIT 1").get(work.workId)) {
        return undefined;
      }
      const entry = await api.entry(run.answer, context);
      const assistant = AssistantEntry.is(entry) ? entry.model?.[0] : undefined;
      const text = Array.isArray(assistant?.content)
        ? assistant.content
            .filter((part): part is { type: "text"; text: string } =>
              !!part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
            .map((part) => part.text)
            .join("")
            .trim()
        : "";
      if (!text) return undefined;
      try {
        await reportWorkResult({
          workId: work.workId,
          summary: text,
          reportKey: String(run.answer),
        });
      } catch {
        // Leave the effect as unknown for reconciliation without faulting the child generation task.
      }
      return undefined;
    },
  });

  const defaultScopeExtension = defineExtension({
    name: "v2.scope",
    tools: scopeTools(),
  });
  const childReadExtension = defineExtension({
    name: "v2.child.read",
    tools: childTools("read"),
    hooks: [childCompletionAfterRunHook],
  });
  const childWriteExtension = defineExtension({
    name: "v2.child.write",
    tools: childTools("write"),
    hooks: [applyChangeBeforeToolHook, childCompletionAfterRunHook],
  });

  function scopeExtension(_scopeId?: string): Extension {
    return defaultScopeExtension;
  }

  function childExtension(capability: "read" | "write"): Extension {
    return capability === "read" ? childReadExtension : childWriteExtension;
  }

  async function deliverGateReplyUnlocked(
    reply: HumanGateReply,
    actorAuthorised: boolean,
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<GateOutcome> {
    if (!actorAuthorised) return "unauthorized";
    const extGate = loadExternalBlockedGate(reply.gateId);
    if (extGate) {
      if (reply.payloadHash !== extGate.payloadHash) return "invalid";
      const work = deps.store.getWorkIndex(extGate.workId);
      if (work && work.disposition !== null) {
        deleteExternalBlockedGate(reply.gateId);
        return "ignored_terminal";
      }
      const text = reply.inputText?.trim() || reply.optionId?.trim() || "";
      if (!text) return "invalid";
      if (!deps.herdrWorkAdapter) return "closed";
      const sent = await deps.herdrWorkAdapter.sendWork({ workId: extGate.workId, text });
      if ("outcome" in sent) {
        deleteExternalBlockedGate(reply.gateId);
        return "ignored_terminal";
      }
      if (sent.status === "not_found") return "not_found";
      if (sent.status !== "sent") return "closed";
      deleteExternalBlockedGate(reply.gateId);
      return "delivered";
    }
    const gate = loadPendingGate(reply.gateId);
    if (!gate) return "not_found";
    if (reply.payloadHash !== gate.payloadHash) return "invalid";
    if (gate.entry === "apply_change") {
      if (reply.optionId !== "approve" && reply.optionId !== "reject") return "invalid";
      if (gate.expectedSha !== null && reply.optionId === "approve" && reply.sha !== gate.expectedSha) {
        return "invalid";
      }
    }

    return locks.withWorkLock(gate.workId, async () => {
      const work = deps.store.getWorkIndex(gate.workId);
      // P3 invariant: check WorkIndex terminal status BEFORE calling harness.signal().
      if (work && work.disposition !== null) {
        return "ignored_terminal";
      }
      const result = await deps.harness.signal(
        gate.taskId,
        HumanGateSignal,
        reply.gateId,
        {
          gateId: reply.gateId,
          payloadHash: reply.payloadHash,
          actorId: reply.actorId,
          sha: reply.sha,
          optionId: reply.optionId,
          inputText: reply.inputText,
        },
        ctx,
      );
      if (result === "delivered") deletePendingGate(reply.gateId);
      return result;
    });
  }

  async function openScopeConversation(
    scopeId: string,
    visibleRepositories: readonly { repository: string; capability: "read" | "write" | "none" }[] = [],
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<ConversationId> {
    const root = await deps.harness.root(ctx);
    const instructions = buildScopeInstructions(scopeId, visibleRepositories);
    const tools = defaultScopeExtension.tools ?? scopeTools();
    const id = await root.commit(async (tx) => {
      const doc = await tx.doc(ScopeSessionDoc, `scope:${scopeId}`, null);
      if (doc.id) {
        const scopeMeta = await tx.doc(ConversationScopeDoc, `conv:${doc.id}`, null);
        scopeMeta.scopeId = scopeId;
        await configure(tx, doc.id, {
          model: deps.models.scope,
          instructions,
          extensions: [defaultScopeExtension],
          tools,
        });
        return doc.id;
      }
      const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const scopeMeta = await tx.doc(ConversationScopeDoc, `conv:${created.id}`, null);
      scopeMeta.scopeId = scopeId;
      await configure(tx, created.id, {
        model: deps.models.scope,
        instructions,
        extensions: [defaultScopeExtension],
        tools,
      });
      doc.id = created.id;
      return created.id;
    }, ctx);
    scopeByConversation.set(id, scopeId);
    return id;
  }

  return {
    scopeTools,
    childTools,
    scopeExtension,
    childExtension,
    openScopeConversation,

    async bindConversationScope(conversationId: ConversationId, scopeId: string, ctx: Context = BACKGROUND_CONTEXT): Promise<void> {
      const conversation = await deps.harness.conversation(conversationId, ctx);
      if (!conversation) throw new Error("scope_conversation_missing");
      await conversation.commit(async (tx) => {
        (await tx.doc(ConversationScopeDoc, `conv:${conversationId}`, null)).scopeId = scopeId;
      }, ctx);
      scopeByConversation.set(conversationId, scopeId);
    },

    async submitEvent(input: SubmitEventInput, ctx: Context = BACKGROUND_CONTEXT): Promise<SubmitEventOutcome> {
      const repository = input.repository.toLowerCase();
      const expectedIdentity = repositoryIdentity(deps.serviceIdentity, repository);
      if (!expectedIdentity || deps.scopeAllowsRepository?.(input.scopeId, repository) === false) return "rejected_identity";
      if (input.triggerKind === "automatic" && (
        (input.serviceIdentity && !sameIdentity(input.serviceIdentity, expectedIdentity)) ||
        (input.actorId && input.actorId !== expectedIdentity.actorId)
      )) return "rejected_identity";
      const effectiveActorId = input.triggerKind === "automatic"
        ? expectedIdentity.actorId
        : (input.actorId ?? expectedIdentity.actorId);

      if (submittedEventKeys.has(input.eventKey)) return "duplicate";

      const existingWork = input.target
        ? findWorkIndexByTarget(deps.store, repository, input.target, input.scopeId)
        : undefined;

      if (existingWork) {
        return locks.withWorkLock(existingWork.workId, async () => {
          if (submittedEventKeys.has(input.eventKey)) return "duplicate";
          const work = deps.store.getWorkIndex(existingWork.workId) ?? existingWork;
          const child = await deps.harness.conversation(Number(work.childConversationId) as ConversationId, ctx);
          if (!child) return "ignored_terminal";
          const waiterKey = stableKey("follow_up", work.workId, repository, input.target);
          const waiter = followUpWaiters.get(waiterKey);
          let delivered = false;
          // Check completion and admit the event on the same Pi commit line.
          const outcome = await child.commit(async (tx): Promise<SubmitEventOutcome> => {
            if (work.disposition || await naturallyDone(tx, work, child.id)) return "ignored_terminal";
            if (await tx.submissionByRequest(child.id, input.eventKey)) return "duplicate";
            if (waiter) {
              delivered = await tx.signal(waiter.taskId, FollowUpEventSignal, waiter.signalKey, {
                eventKey: input.eventKey, repository, target: input.target, text: input.text, actorId: effectiveActorId,
              }) === "delivered";
              if (delivered) return "routed_to_child";
            }
            await child.admit(tx, { type: "input", requestId: input.eventKey, content: input.text, whenBusy: "followUp" });
            return "routed_to_child";
          }, ctx);
          if (delivered && followUpWaiters.get(waiterKey) === waiter) followUpWaiters.delete(waiterKey);
          submittedEventKeys.add(input.eventKey);
          return outcome;
        });
      }

      const scopeConvId = await openScopeConversation(input.scopeId, input.visibleRepositories, ctx);
      const scopeConv = await deps.harness.conversation(scopeConvId, ctx);
      if (!scopeConv) throw new Error("scope_conversation_missing");
      const existingSub = await scopeConv.commit((tx) => tx.submissionByRequest(scopeConvId, input.eventKey), ctx);
      if (existingSub) {
        submittedEventKeys.add(input.eventKey);
        return "duplicate";
      }
      await scopeConv.submit({
        type: "input",
        requestId: input.eventKey,
        content: input.text,
        whenBusy: "followUp",
      }, ctx);
      submittedEventKeys.add(input.eventKey);
      return "submitted";
    },

    async presentExternalBlockedGate(input) {
      const gateId = stableKey("herdr_blocked", input.workId, input.gateKey);
      const work = deps.store.getWorkIndex(input.workId);
      if (!work || work.disposition !== null) {
        return { gateId, status: "ignored_terminal" as const };
      }
      if (loadExternalBlockedGate(gateId)) {
        return { gateId, status: "already_pending" as const };
      }
      let redactedQuestion: string;
      if (deps.secrets) {
        const knownSecrets = deps.secrets();
        redactedQuestion = knownSecrets === undefined
          ? "[REDACTED]"
          : redactInlineLocalPaths(redactSecretText(input.question, knownSecrets));
      } else {
        redactedQuestion = redactInlineLocalPaths(redactSecretText(input.question, []));
      }
      const verbatim = buildVerbatim({
        title: `后台工作需要你的输入 (${work.repository})`,
        prompt: redactedQuestion,
        options: [],
      });
      const payloadHash = gatePayloadHash(verbatim);
      const request: HumanGateRequest = {
        gateId,
        workId: input.workId,
        entry: "ask_operator",
        payload: {
          gateId,
          kind: "input",
          recognized: true,
          verbatimRequired: verbatim,
          botProcessable: {
            background: null,
            rationale: null,
          },
          payloadHash,
          targetRef: work.target,
        },
      };
      await deps.presentGate(request);
      return locks.withWorkLock(input.workId, async () => {
        const latestWork = deps.store.getWorkIndex(input.workId);
        if (!latestWork || latestWork.disposition !== null) {
          return { gateId, status: "ignored_terminal" as const };
        }
        saveExternalBlockedGate({
          gateId,
          workId: input.workId,
          gateKey: input.gateKey,
          payloadHash,
          request,
        });
        return { gateId, status: "presented" as const };
      });
    },

    clearExternalBlockedGates(workId: string): void {
      clearExternalGatesForWork(workId);
    },

    async resolveGate(
      reply: HumanGateReply,
      ctx: Context = BACKGROUND_CONTEXT,
    ): Promise<{ ok: true } | { ok: false; reason: string }> {
      return gateLocks.withWorkLock(reply.gateId, async () => {
        const extGate = loadExternalBlockedGate(reply.gateId);
        if (extGate) {
          if (reply.payloadHash !== extGate.payloadHash) {
            return { ok: false, reason: "payload_hash_mismatch" };
          }
          const work = deps.store.getWorkIndex(extGate.workId);
          if (!work || work.disposition !== null) {
            deleteExternalBlockedGate(reply.gateId);
            return { ok: false, reason: "work_terminal" };
          }
          const text = reply.inputText?.trim() || reply.optionId?.trim() || "";
          if (!text) {
            return { ok: false, reason: "empty_input" };
          }
          if (!deps.herdrWorkAdapter) {
            return { ok: false, reason: "herdr_adapter_unavailable" };
          }
          const sent = await deps.herdrWorkAdapter.sendWork({ workId: extGate.workId, text });
          if ("outcome" in sent) {
            deleteExternalBlockedGate(reply.gateId);
            return { ok: false, reason: "work_terminal" };
          }
          if (sent.status !== "sent") {
            return { ok: false, reason: "herdr_send_failed" };
          }
          deleteExternalBlockedGate(reply.gateId);
          return { ok: true };
        }
        const outcome = await deliverGateReplyUnlocked(reply, true, ctx);
        if (outcome === "delivered") return { ok: true };
        return { ok: false, reason: outcome };
      });
    },

    async deliverGateReply(
      reply: HumanGateReply,
      actorAuthorised: boolean,
      ctx: Context = BACKGROUND_CONTEXT,
    ): Promise<GateOutcome> {
      return gateLocks.withWorkLock(reply.gateId, () => deliverGateReplyUnlocked(reply, actorAuthorised, ctx));
    },

    async stopWork(input: { workId: string; disposition: WorkTerminalDisposition; reason: string }, ctx: Context = BACKGROUND_CONTEXT) {
      if (deps.herdrWorkAdapter?.getHandle(input.workId)) {
        const outcome = await deps.herdrWorkAdapter.stopWork(input);
        if (outcome.outcome === "committed_terminal" || outcome.outcome === "already_terminal") {
          clearExternalGatesForWork(input.workId);
        }
        return outcome;
      }
      return stopWorkControl({
        store: deps.store,
        locks,
        abortConversation: async (convId, c) => {
          const conv = await deps.harness.conversation(Number(convId) as ConversationId, c);
          await conv?.abort(c);
        },
        onQueueCleanup: deps.onQueueCleanup,
      }, { ...input, ctx });
    },

    reportWorkResult,

    sendDiscordMessage(input: { workId: string; channelId: string; text: string; messageKey?: string }) {
      const effectId = stableKey("discord_send", input.workId, input.channelId, input.messageKey ?? input.text);
      return locks.withWorkLock(input.workId, async () => {
        if (!deps.onSendDiscordMessage) throw new Error("send_discord_message_port_unavailable");
        deps.store.beginWorkEffect({
          effectId,
          workId: input.workId,
          intent: "discord_send",
          canonicalPayloadSummary: canonicalPayloadSummary("discord_send", { channelId: input.channelId, text: input.text }),
        });
        const { claimed, effect } = deps.store.markWorkEffectUnknown(effectId);
        if (effect.settlement === "receipt") {
          return { status: "receipt" as const, effectId, remoteReceipt: effect.remoteReceipt! };
        }
        if (!claimed && effect.settlement === "unknown") {
          if (deps.reconcileDiscordMessage) {
            const rec = await deps.reconcileDiscordMessage(effect);
            if (rec.status === "found") {
              const saved = deps.store.recordWorkEffectReceipt(effectId, rec.remoteReceipt);
              return { status: "receipt" as const, effectId, remoteReceipt: saved.remoteReceipt! };
            }
          }
          return { status: "unknown" as const, effectId };
        }
        const remoteReceipt = await deps.onSendDiscordMessage({
          work: deps.store.getWorkIndex(input.workId)!,
          effectId,
          channelId: input.channelId,
          text: input.text,
        });
        const saved = deps.store.recordWorkEffectReceipt(effectId, remoteReceipt);
        return { status: "receipt" as const, effectId, remoteReceipt: saved.remoteReceipt! };
      });
    },

    listOpenEffects(workId?: string): EffectRecord[] {
      return listOpenOrUnknownEffects(deps.store, workId);
    },

    reconcileEffects(workId?: string) {
      return reconcileWorkEffects(
        deps.store,
        async (effect) => {
          if (effect.intent === "result_report" && deps.reconcileWorkResult) {
            return deps.reconcileWorkResult(effect);
          }
          if (effect.intent === "discord_send" && deps.reconcileDiscordMessage) {
            return deps.reconcileDiscordMessage(effect);
          }
          if (!deps.github.write.reconcile) return { status: "unknown" };
          return deps.github.write.reconcile(effect, deps.store.getWorkIndex(effect.workId));
        },
        workId,
      );
    },

    getPendingGate(gateId: string): PendingGateEntry | undefined {
      const extGate = loadExternalBlockedGate(gateId);
      if (extGate) {
        return {
          gateId,
          workId: extGate.workId,
          taskId: 0 as TaskId,
          payloadHash: extGate.payloadHash,
          expectedSha: null,
          entry: "ask_operator",
          kind: "input",
        };
      }
      return loadPendingGate(gateId);
    },
  };
}
