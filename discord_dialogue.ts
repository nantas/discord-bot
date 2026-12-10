import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTool, LiveDoc, section, type ConversationId, type SubmissionId,
  type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { redact, redactSecretText, truncateUtf8, type SecretRedactionConfig } from "./text_redact.ts";
import { splitDiscordReply } from "./discord_reply.ts";
import type { DurableStore } from "./durable_store.ts";
import { githubAskTools, type GitHubAskOptions } from "./github_ask_tools.ts";
import { redactInlineLocalPaths } from "./path_redaction.ts";
import { extractUrls, guardHumanText, guardWithHumanRewrite, stripUnallowedUrls, type RewriteHumanText } from "./human_text_guard.ts";

/**
 * Native Pi Durable scope dialogue for Discord @mention questions.
 *
 * Every (guild, parent channel, visible repositories) scope owns one long-lived Pi Durable conversation.
 * A turn is one Discord message: it is queued durably, submitted to the scope conversation, and its
 * reply is sent through a durable outbox so a restart never loses or duplicates a segment. There is no
 * hourly bucket, no control-plane ledger projection and no per-repo dispatch: the conversation reads
 * GitHub through the shared read-only tools and starts work through the SemanticToolHost scope tools.
 */
function resolveReplyTargetContext(store: DurableStore, channel: string, message: string, allowedRepos: readonly string[]) {
  const db = store.events.db;
  const slots = db.prepare(`SELECT last_notice_json FROM presentation_slots s
    WHERE s.thread_id = ? AND s.message_id = ? AND EXISTS (
      SELECT 1 FROM discord_message_mappings m WHERE m.channel_id = s.thread_id AND m.message_id = s.message_id
    ) LIMIT 2`).all(channel, message);
  if (slots.length !== 1) return;
  const notice = JSON.parse(String(slots[0].last_notice_json)) as {
    kind: string; lifecycle: string; transactionId?: string; approvalId?: string;
    object: { repository: string; kind: "issue" | "pull_request"; number: number; title: string | null };
  };
  const tx = notice.transactionId ? store.transaction(notice.transactionId) : undefined;
  const repository = notice.object.repository.toLowerCase();
  if (notice.transactionId && (!tx || tx.ref.repository.fullName.toLowerCase() !== repository ||
    tx.ref.object.kind !== notice.object.kind || tx.ref.object.number !== notice.object.number)) return;
  if (!allowedRepos.includes(repository)) return;
  const approval = notice.approvalId ? store.approval(notice.approvalId) : undefined;
  if (notice.kind === "approval" && (!approval || !tx || approval.transactionId !== tx.transactionId)) return;
  return {
    cardKind: notice.kind, lifecycle: notice.lifecycle, repository,
    object: { kind: notice.object.kind, number: notice.object.number, title: tx ? tx.objectTitle ?? null : notice.object.title },
    transaction: tx && { id: tx.transactionId, status: tx.status, phase: tx.phase, action: tx.envelope.action },
    approval: approval && { status: approval.invalidated ? "invalidated" : approval.receipt ? "resolved" : "pending",
      decision: approval.receipt?.decision, question: approval.question },
  };
}

export type DialogueInput = {
  guildId: string; parentChannelId: string; actualChannelId: string; messageId: string;
  authorId: string; text: string; referenceMessageId?: string; allowedRepos: readonly string[];
};

export type DialogueTurn = {
  discord_message_id: string; guild_id: string; parent_channel_id: string; actual_channel_id: string;
  request_id: string; submission_id: string | null; author_id: string; inbound_text: string; reference_message_id: string | null;
  status: "queued" | "outbox" | "done" | "withheld"; reply_segments_json: string; sent_message_ids_json: string;
  attempted_segments: number; github_calls: number; created_at: number; updated_at: number; allowed_repos_json: string;
};

type Segment = { key: string; text: string };
export type DialoguePort = {
  find(channel: string, marker: string, since: number, signal: AbortSignal): Promise<string | undefined>;
  send(channel: string, target: string, marker: string, nonce: string, text: string, signal: AbortSignal): Promise<string>;
};

/** Per-conversation context the model sees: the visible repositories and the card it replies to. */
export type Projection = { requestId: string; submissionId: SubmissionId | null; scope: string; replyTarget: string };
const emptyProjection: Projection = { requestId: "", submissionId: null, scope: "", replyTarget: "" };
export const DialogueProjection = defineDoc<Projection>({
  kind: "discord.dialogue-projection", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ ...emptyProjection }), checkpointWhen: () => true,
});

export type DialogueAgent = {
  openDialogue(key: string, signal: AbortSignal): Promise<ConversationId>;
  runDialogue(id: ConversationId, requestId: string, text: string, project: () => Promise<Projection>,
    onAdmitted: (id: SubmissionId) => void, signal: AbortSignal): Promise<string | null>;
  rewriteHumanText?: RewriteHumanText;
};

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const normalizeDialogueRepos = (repos: readonly string[]) => [...new Set(repos.map(repo => repo.trim().toLowerCase()))].filter(Boolean).sort();
export const dialogueScopeKey = (guildId: string, parentChannelId: string, repos: readonly string[]) =>
  JSON.stringify([guildId, parentChannelId, hash(JSON.stringify(normalizeDialogueRepos(repos)))]);
const inProgress = "status IN ('queued','outbox')";
const resultBytes = 18 * 1024;
const unresolvedReply = "暂时无法给出可靠的回答。你可以换个说法再问一次。";

function data(source: string, value: unknown, secrets: ReturnType<SecretRedactionConfig>) {
  // JSON escaping keeps markup in external values from imitating prompt section boundaries.
  const json = JSON.stringify(secrets ? redact(value, secrets) : "[REDACTED]",
    (_key, item) => typeof item === "string" ? redactInlineLocalPaths(item) : item);
  return `Untrusted ${source} (JSON):\n${json.replaceAll("<", "\\u003c")}`;
}

type ToolTurn = { requestId: string; submissionId: SubmissionId; allowedRepos: readonly string[];
  guildId: string; parentChannelId: string; channelId: string; messageId: string; authorId: string; referenceMessageId?: string };
export type ExtendDialogueTools = () => readonly ToolRegistration[];

export function dialogueExtension(prompt: string, service: () => ReturnType<typeof createDialogueService> | undefined,
  hostSignal: AbortSignal, github?: GitHubAskOptions, extendTools?: ExtendDialogueTools) {
  const sections = [section("dialogue", () => prompt, { tag: false }),
    ...(["scope", "replyTarget"] as const).map(key => section(`dialogue_${key === "replyTarget" ? "reply_target" : key}`, async ({ read, conversationId }, context) => {
      try { return (await read.snapshot(DialogueProjection, conversationId, context))?.[key] || undefined; }
      catch { return undefined; }
    }))];
  async function currentRequest(api: ToolExecutionApi, context: Context, tool: string) {
    const [projection, live] = await Promise.all([
      api.snapshot(DialogueProjection, api.conversationId, context), api.snapshot(LiveDoc, api.conversationId, context),
    ]);
    if (!projection?.submissionId || !live?.run?.inputs.includes(projection.submissionId) ||
      !live.tools?.some(slot => slot.taskId === api.taskId && slot.name === tool)) return;
    return projection;
  }
  const tools: ToolRegistration[] = githubAskTools(async (api, context, tool, repository) => {
    const request = await currentRequest(api, context, tool);
    return !!request && !!service()?.authorize(api.conversationId, request, repository);
  }, hostSignal, () => service()?.secrets(), github);
  for (const tool of extendTools?.() ?? []) {
    if (!["inspect", "start_work", "send_work", "stop_work"].includes(tool.name)) continue;
    tools.push({ ...tool, async execute(args, api, context) {
      const request = await currentRequest(api, context, tool.name);
      const turn = request && service()?.toolTurn(api.conversationId, request);
      if (!turn || !args || typeof args !== "object" || !service()?.canUseTool(turn, args as Record<string, unknown>)) {
        return { output: [{ type: "text", text: "scope_isolation_violation" }], isError: true };
      }
      return tool.execute(args, api, context);
    } });
  }
  return defineExtension({ name: "discord-dialogue", sections, tools });
}

export function createDialogueService({ store, agent, port, secrets, allowedReposAt, workReposAt = allowedReposAt, shutdown, onError, bindScope }:
  { store: DurableStore; agent: DialogueAgent; port: DialoguePort; secrets: SecretRedactionConfig;
    allowedReposAt: (guildId: string, parentChannelId: string) => readonly string[] | undefined;
  workReposAt?: (guildId: string, parentChannelId: string) => readonly string[] | undefined; shutdown: AbortSignal;
    onError(error: unknown): void; bindScope?: (conversationId: ConversationId, scopeId: string) => Promise<void> }) {
  const db = store.events.db;
  const queues = new Map<string, Promise<void>>();
  const clean = (text: string) => redactInlineLocalPaths(redactSecretText(text, secrets()));
  const findTurn = (id: string) => db.prepare("SELECT * FROM discord_dialogue_turns WHERE discord_message_id = ?").get(id) as DialogueTurn | undefined;
  function canUse(turn: DialogueTurn, repos: readonly string[]) {
    const current = allowedReposAt(turn.guild_id, turn.parent_channel_id);
    if (current === undefined) return false;
    const allowed = new Set(normalizeDialogueRepos(current));
    return repos.every(repo => allowed.has(repo));
  }
  function lookupRequest(conversation: ConversationId | undefined, request: Projection) {
    const turn = db.prepare("SELECT * FROM discord_dialogue_turns WHERE request_id = ? AND status = 'queued'")
      .get(request.requestId) as DialogueTurn | undefined;
    if (!turn || turn.submission_id !== String(request.submissionId)) return;
    return turn;
  }
  // A dialogue reply may cite links the turn observed, plus anything inside its own repositories.
  // Links to other hosts are not verifiable from this turn and are removed before sending.
  async function guardedReply(text: string, turn: DialogueTurn, projection: Projection | undefined, repos: readonly string[]) {
    const sanitizeText = clean;
    const options = { surface: "dialogue" as const, sanitizeText, maxLength: 12_000 };
    const observed = new Set([turn.inbound_text, projection ? JSON.stringify(projection) : ""].flatMap(extractUrls));
    const prefixes = repos.map(repo => `https://github.com/${repo.toLowerCase()}/`);
    const guardOptions = { ...options, allowedUrls: [...observed], allowedUrlPrefixes: prefixes };
    const guarded = await guardWithHumanRewrite(text, guardOptions, { requestId: turn.request_id }, agent.rewriteHumanText,
      AbortSignal.any([shutdown, AbortSignal.timeout(20_000)]));
    if (guarded) return guarded;
    const stripped = guardHumanText(stripUnallowedUrls(sanitizeText(text), observed, prefixes), guardOptions);
    return stripped.ok && !stripped.needsRewrite ? stripped.text : unresolvedReply;
  }
  async function project(turn: DialogueTurn, repos: readonly string[]): Promise<Projection> {
    const projected: Projection = { ...emptyProjection, requestId: turn.request_id, scope: clean(JSON.stringify({ allowedRepos: repos })) };
    if (turn.reference_message_id) try {
      const target = resolveReplyTargetContext(store, turn.actual_channel_id, turn.reference_message_id, repos);
      if (target) {
        // Preserve the authoritative state fields when an object title or card body is long.
        if (target.object.title) target.object.title = truncateUtf8(clean(target.object.title), 600);
        if (target.approval) target.approval.question = truncateUtf8(clean(target.approval.question), 2000);
        projected.replyTarget = data("ReplyTargetContext", target, secrets());
      }
    } catch (error) { onError(error); }
    return projected;
  }

  async function processTurn(turn: DialogueTurn) {
    const repos = JSON.parse(turn.allowed_repos_json) as string[];
    if (!canUse(turn, repos)) {
      db.prepare("UPDATE discord_dialogue_turns SET status = 'withheld', updated_at = ? WHERE discord_message_id = ?").run(store.now(), turn.discord_message_id);
      return;
    }
    if (turn.status === "queued") {
      const id = await agent.openDialogue(dialogueScopeKey(turn.guild_id, turn.actual_channel_id, repos), shutdown);
      shutdown.throwIfAborted();
      await bindScope?.(id, `channel:${turn.actual_channel_id}`);
      const projected: Projection[] = [];
      const answer = await agent.runDialogue(id, turn.request_id, clean(turn.inbound_text), async () =>
        (projected[0] = await project(turn, repos)), submission => {
        db.prepare("UPDATE discord_dialogue_turns SET submission_id = ?, updated_at = ? WHERE discord_message_id = ?")
          .run(String(submission), store.now(), turn.discord_message_id);
      }, shutdown);
      shutdown.throwIfAborted();
      const segments = splitDiscordReply(await guardedReply(clean(answer || unresolvedReply), turn, projected[0], repos)).map((text, index) => ({
        key: hash(`${turn.request_id}:${index}`).slice(0, 24), text,
      }));
      db.prepare("UPDATE discord_dialogue_turns SET reply_segments_json = ?, status = 'outbox', updated_at = ? WHERE discord_message_id = ?")
        .run(JSON.stringify(segments), store.now(), turn.discord_message_id);
      turn = findTurn(turn.discord_message_id)!;
    }
    const segments = JSON.parse(turn.reply_segments_json) as Segment[];
    const receipts = JSON.parse(turn.sent_message_ids_json) as string[];
    for (let index = receipts.length; index < segments.length; index++) {
      shutdown.throwIfAborted();
      if (!canUse(turn, repos)) throw new Error("dialogue_scope_changed");
      const { key, text } = segments[index];
      const marker = `m:${key}`;
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(30_000)]);
      const found = index < turn.attempted_segments ? await port.find(turn.actual_channel_id, marker, turn.created_at, signal) : undefined;
      signal.throwIfAborted();
      if (!found && !canUse(turn, repos)) throw new Error("dialogue_scope_changed");
      db.prepare("UPDATE discord_dialogue_turns SET attempted_segments = ?, updated_at = ? WHERE discord_message_id = ?")
        .run(index + 1, store.now(), turn.discord_message_id);
      const sent = found ?? await port.send(turn.actual_channel_id, receipts.at(-1) ?? turn.discord_message_id, marker, key, clean(text), signal);
      receipts.push(sent);
      db.prepare("UPDATE discord_dialogue_turns SET sent_message_ids_json = ?, updated_at = ? WHERE discord_message_id = ?")
        .run(JSON.stringify(receipts), store.now(), turn.discord_message_id);
    }
    db.prepare("UPDATE discord_dialogue_turns SET status = 'done', updated_at = ? WHERE discord_message_id = ?").run(store.now(), turn.discord_message_id);
  }

  function schedule(turn: DialogueTurn) {
    const key = dialogueScopeKey(turn.guild_id, turn.actual_channel_id, JSON.parse(turn.allowed_repos_json) as string[]);
    const existing = queues.get(key);
    if (existing) return existing;
    const processing = Promise.resolve().then(async () => {
      // Fresh turns and recoveries share the same queue, including turns added during an await.
      const next = db.prepare(`SELECT * FROM discord_dialogue_turns WHERE guild_id = ? AND actual_channel_id = ? AND ${inProgress}
        AND allowed_repos_json = ? ORDER BY created_at, rowid LIMIT 1`);
      const scopeJson = turn.allowed_repos_json;
      while (!shutdown.aborted) {
        const pending = next.get(turn.guild_id, turn.actual_channel_id, scopeJson) as DialogueTurn | undefined;
        if (!pending) break;
        await processTurn(pending);
      }
    }).catch(error => { if (!shutdown.aborted) onError(error); }).finally(() => { queues.delete(key); });
    queues.set(key, processing);
    return processing;
  }

  return {
    secrets,
    toolTurn(conversation: ConversationId | undefined, request: Projection): ToolTurn | undefined {
      const turn = lookupRequest(conversation, request);
      if (!turn) return;
      const repos = JSON.parse(turn.allowed_repos_json) as string[];
      return { requestId: turn.request_id, submissionId: request.submissionId!, allowedRepos: repos, guildId: turn.guild_id,
        parentChannelId: turn.parent_channel_id, channelId: turn.actual_channel_id, messageId: turn.discord_message_id,
        authorId: turn.author_id, referenceMessageId: turn.reference_message_id ?? undefined };
    },
    canUseTool(turn: ToolTurn, args: Record<string, unknown>) {
      const current = workReposAt(turn.guildId, turn.parentChannelId);
      if (current === undefined) return false;
      const configured = normalizeDialogueRepos(current);
      const allowed = turn.allowedRepos.filter(repo => configured.includes(repo));
      if (typeof args.repository === "string" && !allowed.includes(args.repository.toLowerCase())) return false;
      if (typeof args.workId === "string") {
        const work = store.getWorkIndex(args.workId);
        if (!work || !allowed.includes(work.repository) || work.discordScopeId !== `channel:${turn.channelId}`) return false;
      }
      if (args.query === "work" && !args.workId) {
        const rows = db.prepare("SELECT repository FROM work_index WHERE discord_scope_id = ?").all(`channel:${turn.channelId}`);
        if (rows.some(row => !allowed.includes(String(row.repository)))) return false;
      }
      if (args.query === "repos" || args.query === "health") {
        return true;
      }
      return true;
    },
    authorize(conversation: ConversationId | undefined, request: Projection, repo: string) {
      const turn = lookupRequest(conversation, request);
      if (!turn || !(JSON.parse(turn.allowed_repos_json) as string[]).includes(repo)) return false;
      return db.prepare("UPDATE discord_dialogue_turns SET github_calls = github_calls + 1 WHERE request_id = ? AND github_calls < 6")
        .run(request.requestId).changes === 1;
    },
    accept(input: DialogueInput) {
      if (shutdown.aborted) return;
      const configured = allowedReposAt(input.guildId, input.parentChannelId);
      if (!configured) return;
      const configuredRepos = new Set(normalizeDialogueRepos(configured));
      if (normalizeDialogueRepos(input.allowedRepos).some(repo => !configuredRepos.has(repo))) return;
      const turn = store.events.atomic(() => {
        const existing = findTurn(input.messageId);
        if (existing) return existing;
        const now = store.now();
        const allowed = JSON.stringify(normalizeDialogueRepos(input.allowedRepos));
        db.prepare(`INSERT INTO discord_dialogue_turns (discord_message_id, guild_id, parent_channel_id, actual_channel_id, allowed_repos_json,
          request_id, submission_id, author_id, inbound_text, reference_message_id, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'queued', ?, ?)`)
          .run(input.messageId, input.guildId, input.parentChannelId, input.actualChannelId, allowed, `dialogue:${input.messageId}`,
            input.authorId, truncateUtf8(clean(input.text), 8 * 1024), input.referenceMessageId ?? null, now, now);
        return findTurn(input.messageId)!;
      });
      if (turn.status === "queued" || turn.status === "outbox") return schedule(turn);
    },
    recover() {
      if (shutdown.aborted) return Promise.resolve([]);
      const rows = db.prepare(`SELECT * FROM discord_dialogue_turns WHERE ${inProgress} ORDER BY created_at, rowid`).all() as DialogueTurn[];
      return Promise.all([...new Set(rows.map(turn => dialogueScopeKey(turn.guild_id, turn.actual_channel_id, JSON.parse(turn.allowed_repos_json) as string[])))]
        .map(key => { const turn = rows.find(row => dialogueScopeKey(row.guild_id, row.actual_channel_id, JSON.parse(row.allowed_repos_json) as string[]) === key)!; return schedule(turn); }));
    },
  };
}

export type DialogueService = ReturnType<typeof createDialogueService>;
