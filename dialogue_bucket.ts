import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTool, LiveDoc, section, type ConversationId, type SubmissionId,
  type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { redactBucketText, truncateUtf8, type BucketSecrets } from "./bucket_entries.ts";
import { createBucketClock, type BucketSchedule } from "./bucket_schedule.ts";
import { unfinishedTransactions } from "./durable_notice.ts";
import { splitDiscordReply } from "./discord_reply.ts";
import { resolveReplyTargetContext } from "./durable_discord.ts";
import type { DurableStore } from "./durable_store.ts";
import { githubAskTools, type GitHubAskOptions } from "./github_ask_tools.ts";
import { redact } from "./web/redact.ts";
import { searchLedgerHistory, type LedgerSearchQuery } from "./ledger_search.ts";
import { extractUrls, guardHumanText, guardWithHumanRewrite, stripUnallowedUrls, type RewriteHumanText } from "./human_text_guard.ts";

export type DialogueInput = {
  guildId: string; parentChannelId: string; actualChannelId: string; messageId: string;
  authorId: string; text: string; referenceMessageId?: string; allowedRepos: readonly string[];
};

type Bucket = { guild_id: string; parent_channel_id: string; scope_hash: string; utc_hour: string;
  conversation_id: ConversationId | null; allowed_repos_json: string };
type Turn = Omit<Bucket, "allowed_repos_json"> & {
  discord_message_id: string; actual_channel_id: string; author_id: string; request_id: string; submission_id: SubmissionId | null;
  inbound_text: string; reference_message_id: string | null; status: "queued" | "outbox" | "done" | "withheld";
  reply_segments_json: string; sent_message_ids_json: string; attempted_segments: number; created_at: number;
};
type Segment = { key: string; text: string };
export type DialoguePort = {
  find(channel: string, marker: string, since: number, signal: AbortSignal): Promise<string | undefined>;
  send(channel: string, target: string, marker: string, nonce: string, text: string, signal: AbortSignal): Promise<string>;
};

type Projection = { requestId: string; submissionId: SubmissionId | null; scope: string; protocols: string;
  ledger: string; rollover: string; unfinished?: string; replyTarget: string };
const emptyProjection = { requestId: "", submissionId: null, scope: "", protocols: "", ledger: "", rollover: "", unfinished: "", replyTarget: "" };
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
const coordinates = ({ guild_id, parent_channel_id, scope_hash, utc_hour }: Bucket | Turn) => [guild_id, parent_channel_id, scope_hash, utc_hour] as const;
const bucketWhere = "guild_id = ? AND parent_channel_id = ? AND scope_hash = ? AND utc_hour = ?";
const inProgress = "status IN ('queued','outbox')";
const tailTurns = 6;
const tailBytes = 8 * 1024;
const resultBytes = 18 * 1024;
const unresolvedReply = "暂时无法给出可靠的回答。你可以换个说法再问一次。";

function data(source: string, value: unknown) {
  // JSON escaping keeps markup in external values from imitating prompt section boundaries.
  return `Untrusted ${source} (JSON):\n${JSON.stringify(value).replaceAll("<", "\\u003c")}`;
}

const filters = {
  fromUtc: { type: "string" }, toUtc: { type: "string" }, repository: { type: "string" },
  objectKind: { enum: ["issue", "pull_request"] }, objectNumber: { type: "integer", minimum: 1 },
  transactionId: { type: "string" }, category: { enum: ["route", "dispatch", "phase", "blocker", "recovery", "approval", "discord"] },
  query: { type: "string", maxLength: 1024 }, limit: { type: "integer", minimum: 1, maximum: 25 },
};

type ResolveToolScope = (api: ToolExecutionApi, context: Context, tool: string) => Promise<{
  requestId: string; submissionId: SubmissionId; allowedRepos: readonly string[];
  guildId: string; parentChannelId: string; channelId: string; messageId: string; authorId: string; referenceMessageId?: string;
  reserveDispatch(): boolean;
} | undefined>;
export type ExtendDialogueTools = (resolveScope: ResolveToolScope) => readonly ToolRegistration[];

export function dialogueExtension(prompt: string, service: () => ReturnType<typeof createDialogueBuckets> | undefined,
  hostSignal: AbortSignal, github?: GitHubAskOptions, extendTools?: ExtendDialogueTools) {
  const sections = [section("dialogue", () => prompt, { tag: false }),
    ...(["scope", "protocols", "ledger", "rollover", "unfinished", "replyTarget"] as const).map(key => section(`dialogue_${key === "replyTarget" ? "reply_target" : key}`, async ({ read, conversationId }, context) => {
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
  tools.push(defineTool({
    name: "search_ledger_history", description: "按时间、仓库、对象、事务、分类和关键词查询当前频道范围内的连续控制面总账。",
    parameters: { type: "object", properties: filters, additionalProperties: false }, replay: "safe", callers: ["model"],
    outputLimits: { maxBytes: 24 * 1024 },
    async execute(args, api, context) {
      try {
        const request = await currentRequest(api, context, "search_ledger_history");
        const result = request && service()?.search(api.conversationId, request, args as LedgerSearchQuery);
        if (result) return { output: [{ type: "text", text: result }] };
      } catch { /* Do not surface SQLite errors or raw filters. */ }
      return { isError: true, output: [{ type: "text", text: "无法查询当前频道的历史总账。" }] };
    },
  }));
  if (extendTools) tools.push(...extendTools(async (api, context, tool) => {
    const request = await currentRequest(api, context, tool);
    if (!request?.submissionId) return;
    const buckets = service();
    const scope = buckets?.toolTurn(api.conversationId, request);
    if (buckets && scope) return { requestId: request.requestId, submissionId: request.submissionId, ...scope,
      reserveDispatch: () => buckets.reserveDispatch(api.conversationId, request, JSON.stringify(api.taskId)) };
  }));
  return defineExtension({ name: "discord-dialogue", sections, tools });
}

export function createDialogueBuckets({ store, eventsPath, agent, port, secrets, allowedReposAt, shutdown, onError, resolveBotProtocols, bucketSchedule }:
  { store: DurableStore; eventsPath: string; agent: DialogueAgent; port: DialoguePort; secrets: BucketSecrets;
    allowedReposAt: (guildId: string, parentChannelId: string) => readonly string[] | undefined; shutdown: AbortSignal;
    onError(error: unknown): void; bucketSchedule?: BucketSchedule; resolveBotProtocols?: (repos: readonly string[]) => Promise<string> | string }) {
  const db = store.events.db;
  const clock = createBucketClock(bucketSchedule);
  const queues = new Map<string, Promise<void>>();
  const clean = (text: string) => redactBucketText(text, secrets());
  const cleanData = (source: string, value: unknown) => {
    const credentials = secrets();
    return data(source, credentials ? redact(value, credentials) : "[REDACTED]");
  };
  // A dialogue reply may cite links the turn observed, plus anything inside its own repositories.
  // Links to other hosts are not verifiable from this turn and are removed before sending.
  async function guardedReply(text: string, turn: Turn, projection: Projection | undefined, repos: readonly string[]) {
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
  const findTurn = (id: string) => db.prepare("SELECT * FROM dialogue_turns WHERE discord_message_id = ?").get(id) as Turn | undefined;
  const findBucket = (turn: Turn) => db.prepare(`SELECT * FROM dialogue_buckets WHERE ${bucketWhere}`).get(...coordinates(turn)) as Bucket;
  const reposFor = (bucket: Bucket) => JSON.parse(bucket.allowed_repos_json) as string[];
  function canUse(bucket: Bucket) {
    const current = allowedReposAt(bucket.guild_id, bucket.parent_channel_id);
    if (current === undefined) return false;
    const allowed = new Set(normalizeDialogueRepos(current));
    return reposFor(bucket).every(repo => allowed.has(repo));
  }
  function lookupRequest(id: ConversationId, request: Projection) {
    const turn = db.prepare("SELECT * FROM dialogue_turns WHERE request_id = ? AND conversation_id = ? AND status = 'queued'")
      .get(request.requestId, id) as Turn | undefined;
    if (!turn || (turn.submission_id !== null && turn.submission_id !== request.submissionId)) return;
    const bucket = findBucket(turn);
    if (canUse(bucket)) return { turn, repos: reposFor(bucket) };
  }
  function ledger(allowedRepos: string[], query: LedgerSearchQuery, maxBytes: number) {
    const { repository, ...rest } = query;
    return searchLedgerHistory(eventsPath, { allowedRepos, secrets }, {
      ...rest, repository: repository?.trim().toLowerCase(), limit: Math.min(query.limit ?? 18, 25), maxBytes,
    });
  }
  async function project(turn: Turn, repos: string[]): Promise<Projection> {
    const projected = { ...emptyProjection, requestId: turn.request_id, scope: clean(JSON.stringify({ allowedRepos: repos })) };
    try {
      if (resolveBotProtocols) projected.protocols = truncateUtf8(clean(await resolveBotProtocols(repos)), 12 * 1024);
    } catch (error) { onError(error); }
    try {
      const active = db.prepare(`SELECT a.transactionId, t.repository, a.phase, a.status, a.summary, a.waiting_reason AS waitingReason
        FROM active_ledger a JOIN transactions t ON t.transactionId = a.transactionId
        WHERE t.repository IN (SELECT value FROM json_each(?)) ORDER BY a.updated_at DESC, a.transactionId LIMIT 12`)
        .all(JSON.stringify(repos)).map(row => ({ ...row, summary: truncateUtf8(clean(String(row.summary)), 600),
          waitingReason: row.waitingReason === null ? null : truncateUtf8(clean(String(row.waitingReason)), 300) }));
      const recent = ledger(repos, { limit: 12 }, 8 * 1024);
      projected.ledger = cleanData("control plane ledger data", { active, recent });
      while (Buffer.byteLength(projected.ledger) > 20 * 1024 && recent.items.length) {
        recent.items.pop();
        recent.truncated = true;
        projected.ledger = cleanData("control plane ledger data", { active, recent });
      }
    } catch (error) { onError(error); }
    if (turn.reference_message_id) try {
      const target = resolveReplyTargetContext(store, turn.actual_channel_id, turn.reference_message_id, repos, secrets);
      if (target) {
        // Preserve the authoritative state fields when an object title or card body is long.
        if (target.object.title) target.object.title = truncateUtf8(clean(target.object.title), 600);
        if (target.approval) target.approval.question = truncateUtf8(clean(target.approval.question), 2000);
        projected.replyTarget = cleanData("ReplyTargetContext", target);
      }
    } catch (error) { onError(error); }
    const first = !db.prepare(`SELECT 1 FROM dialogue_turns WHERE ${bucketWhere} AND submission_id IS NOT NULL LIMIT 1`).get(...coordinates(turn));
    if (first) {
      projected.unfinished = cleanData("unfinished transactions", unfinishedTransactions(store, repos).map(row => ({ ...row,
        summary: truncateUtf8(clean(row.summary), 600), waitingReason: row.waitingReason && truncateUtf8(clean(row.waitingReason), 300),
      })));
      const previous = { ...turn, utc_hour: clock.previousBucketWindowStart(Date.parse(turn.utc_hour)) };
      const rows = db.prepare(`SELECT inbound_text, reply_segments_json FROM dialogue_turns WHERE ${bucketWhere}
        AND status IN ('outbox','done') ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...coordinates(previous), tailTurns);
      const tail: { user: string; assistant: string }[] = [];
      for (const row of rows) {
        const segments = JSON.parse(String(row.reply_segments_json)) as Segment[];
        const entry = { user: truncateUtf8(clean(String(row.inbound_text)), 1200),
          assistant: truncateUtf8(clean(segments.map(segment => segment.text).join("\n")), 2400) };
        const candidate = [entry, ...tail];
        const projection = cleanData("previous bucket dialogue", candidate);
        if (Buffer.byteLength(projection) > tailBytes) break;
        tail.unshift(entry);
        projected.rollover = projection;
      }
    }
    return projected;
  }

  async function processTurn(turn: Turn) {
    const bucket = findBucket(turn);
    if (!canUse(bucket)) {
      db.prepare("UPDATE dialogue_turns SET status = 'withheld', updated_at = ? WHERE discord_message_id = ?").run(store.now(), turn.discord_message_id);
      return;
    }
    if (turn.status === "queued") {
      const id = bucket.conversation_id ?? await agent.openDialogue(JSON.stringify(coordinates(bucket)), shutdown);
      shutdown.throwIfAborted();
      store.events.atomic(() => {
        db.prepare(`UPDATE dialogue_buckets SET conversation_id = ?, updated_at = ? WHERE ${bucketWhere}`).run(id, store.now(), ...coordinates(bucket));
        db.prepare("UPDATE dialogue_turns SET conversation_id = ?, updated_at = ? WHERE discord_message_id = ?").run(id, store.now(), turn.discord_message_id);
      });
      const projection = { current: undefined as Projection | undefined };
      const answer = await agent.runDialogue(id, turn.request_id, clean(turn.inbound_text), async () =>
        (projection.current = await project(turn, reposFor(bucket))), submission => {
        db.prepare("UPDATE dialogue_turns SET submission_id = ?, updated_at = ? WHERE discord_message_id = ?")
          .run(submission, store.now(), turn.discord_message_id);
      }, shutdown);
      shutdown.throwIfAborted();
      const segments = splitDiscordReply(await guardedReply(clean(answer || unresolvedReply), turn, projection.current, reposFor(bucket))).map((text, index) => ({
        key: hash(`${turn.request_id}:${index}`).slice(0, 24), text,
      }));
      store.events.atomic(() => {
        db.prepare("UPDATE dialogue_turns SET reply_segments_json = ?, status = 'outbox', updated_at = ? WHERE discord_message_id = ?")
          .run(JSON.stringify(segments), store.now(), turn.discord_message_id);
        db.prepare(`UPDATE dialogue_buckets SET updated_at = ? WHERE ${bucketWhere}`).run(store.now(), ...coordinates(bucket));
      });
      turn = findTurn(turn.discord_message_id)!;
    }
    const segments = JSON.parse(turn.reply_segments_json) as Segment[];
    const receipts = JSON.parse(turn.sent_message_ids_json) as string[];
    for (let index = receipts.length; index < segments.length; index++) {
      shutdown.throwIfAborted();
      if (!canUse(bucket)) throw new Error("dialogue_scope_changed");
      const { key, text } = segments[index];
      const marker = `m:${key}`;
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(30_000)]);
      const found = index < turn.attempted_segments ? await port.find(turn.actual_channel_id, marker, turn.created_at, signal) : undefined;
      signal.throwIfAborted();
      if (!found && !canUse(bucket)) throw new Error("dialogue_scope_changed");
      db.prepare("UPDATE dialogue_turns SET attempted_segments = ?, updated_at = ? WHERE discord_message_id = ?")
        .run(index + 1, store.now(), turn.discord_message_id);
      const sent = found ?? await port.send(turn.actual_channel_id, receipts.at(-1) ?? turn.discord_message_id, marker, key, clean(text), signal);
      receipts.push(sent);
      db.prepare("UPDATE dialogue_turns SET sent_message_ids_json = ?, updated_at = ? WHERE discord_message_id = ?")
        .run(JSON.stringify(receipts), store.now(), turn.discord_message_id);
    }
    db.prepare("UPDATE dialogue_turns SET status = 'done', updated_at = ? WHERE discord_message_id = ?").run(store.now(), turn.discord_message_id);
  }

  function schedule(turn: Turn) {
    const key = JSON.stringify(coordinates(turn));
    const existing = queues.get(key);
    if (existing) return existing;
    const previous = queues.get(JSON.stringify(coordinates({ ...turn, utc_hour: clock.previousBucketWindowStart(Date.parse(turn.utc_hour)) })));
    const processing = Promise.resolve(previous).then(async () => {
      // Fresh turns and recoveries share the same queue, including turns added during an await.
      const next = db.prepare(`SELECT * FROM dialogue_turns WHERE ${bucketWhere} AND ${inProgress} ORDER BY created_at, rowid LIMIT 1`);
      while (!shutdown.aborted) {
        const pending = next.get(...coordinates(turn)) as Turn | undefined;
        if (!pending) break;
        await processTurn(pending);
      }
    }).catch(error => { if (!shutdown.aborted) onError(error); }).finally(() => { queues.delete(key); });
    queues.set(key, processing);
    return processing;
  }

  return {
    secrets,
    toolScope: (conversation: ConversationId, request: Projection) => lookupRequest(conversation, request)?.repos,
    toolTurn(conversation: ConversationId, request: Projection) {
      const scope = lookupRequest(conversation, request);
      if (!scope) return;
      const { turn, repos } = scope;
      return { allowedRepos: repos, guildId: turn.guild_id, parentChannelId: turn.parent_channel_id,
        channelId: turn.actual_channel_id, messageId: turn.discord_message_id, authorId: turn.author_id,
        referenceMessageId: turn.reference_message_id ?? undefined };
    },
    reserveDispatch(conversation: ConversationId, request: Projection, taskId: string) {
      // Namespace tool receipts away from the 64-hex transaction IDs used by worker callbacks.
      return store.events.atomic(() => {
        if (!lookupRequest(conversation, request)) return false;
        const owner = `dispatch-limit:${request.requestId}`;
        const receipts = db.prepare("SELECT requestId FROM event_callback_receipts WHERE transactionId = ?").all(owner);
        if (receipts.some(row => row.requestId === taskId)) return true;
        if (receipts.length >= 2) return false;
        db.prepare("INSERT INTO event_callback_receipts VALUES (?, ?, '{}', 'true')").run(owner, taskId);
        return true;
      });
    },
    authorize(conversation: ConversationId, request: Projection, repo: string) {
      const match = lookupRequest(conversation, request);
      return !!match?.repos.includes(repo) && db.prepare("UPDATE dialogue_turns SET github_calls = github_calls + 1 WHERE request_id = ? AND github_calls < 6")
        .run(request.requestId).changes === 1;
    },
    search(conversation: ConversationId, request: Projection, query: LedgerSearchQuery) {
      const match = lookupRequest(conversation, request);
      if (!match) return;
      const result = ledger(match.repos, query, resultBytes);
      let output = cleanData("ledger history data", result);
      while (Buffer.byteLength(output) > 24 * 1024 && result.items.length) {
        result.items.pop();
        result.truncated = true;
        output = cleanData("ledger history data", result);
      }
      return output;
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
        const hour = clock.bucketWindowStart(now);
        const scope = hash(allowed);
        db.prepare(`INSERT INTO dialogue_buckets (guild_id, parent_channel_id, scope_hash, utc_hour, allowed_repos_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(input.guildId, input.parentChannelId, scope, hour, allowed, now, now);
        db.prepare(`INSERT INTO dialogue_turns (discord_message_id, guild_id, parent_channel_id, actual_channel_id, scope_hash, utc_hour,
          request_id, author_id, inbound_text, reference_message_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`)
          .run(input.messageId, input.guildId, input.parentChannelId, input.actualChannelId, scope, hour, `dialogue:${input.messageId}`,
            input.authorId, truncateUtf8(clean(input.text), 8 * 1024), input.referenceMessageId ?? null, now, now);
        return findTurn(input.messageId)!;
      });
      if (turn.status === "queued" || turn.status === "outbox") return schedule(turn);
    },
    recover() {
      if (shutdown.aborted) return Promise.resolve([]);
      const rows = db.prepare(`SELECT * FROM dialogue_turns WHERE ${inProgress} ORDER BY utc_hour, created_at, rowid`).all() as Turn[];
      return Promise.all([...new Set(rows.map(schedule))]);
    },
    isDedicatedThread: (thread: string, guild: string, parent: string) => store.isDedicatedDialogueThread(thread, guild, parent),
  };
}
