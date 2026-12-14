import type { ControlDiscordPort } from "./control_plane.ts";
import type { ControlStore } from "./control_store.ts";
import { renderGitHubEventCard, type GitHubEvent } from "./github_templates.ts";
import { githubActivitySummary } from "./discord_cards.ts";
import { redactObject } from "./text_redact.ts";
import { stableKey } from "./durable_v2_types.ts";

export function objectKind(event: GitHubEvent) {
  if (!Number.isSafeInteger(event.number) || !event.number || event.number < 1) return;
  if (event.type === "IssuesEvent") return "issue";
  if (event.type === "IssueCommentEvent") return event.commentTarget === "pull_request" ? "pull_request" : "issue";
  if (event.type.startsWith("PullRequest")) return "pull_request";
}

function priority(event: GitHubEvent) {
  return event.type === "PullRequestEvent" && (event.action === "opened" || event.merged) ||
    event.type === "PullRequestReviewEvent" && event.action === "submitted";
}

type Entry = { commentId?: number; text: string };
type Digest = { discord_message_id: string | null; event_count: number; entries_json: string; latest_comment_id: number | null;
  window_id: string; window_started_at: number; last_event_at: number; memory_synced_at: number | null };
export type DigestOptions = { windowMs?: number; quietMs?: number };

/** Keep all occurrences for audit. Only the most recent version of each comment reaches triage and presentation. */
export function latestComments(events: GitHubEvent[]) {
  const latest = new Map<number | string, GitHubEvent>();
  for (const event of events) {
    const key = event.commentId ?? event.id;
    latest.delete(key);
    latest.set(key, event);
  }
  return [...latest.values()];
}

export class GitHubDigestEngine {
  private readonly store: ControlStore;
  private readonly discord: ControlDiscordPort;
  private readonly now: () => number;
  private readonly secrets: () => readonly string[];
  private readonly windowMs: number;
  private readonly quietMs: number;

  constructor(store: ControlStore, discord: ControlDiscordPort, now: () => number, secrets: () => readonly string[], options: DigestOptions = {}) {
    this.store = store;
    this.discord = discord;
    this.now = now;
    this.secrets = secrets;
    this.windowMs = options.windowMs ?? 300_000;
    this.quietMs = options.quietMs ?? 25_000;
  }

  defer(event: GitHubEvent) {
    const kind = objectKind(event);
    if (!kind || event.route !== "agent" || priority(event) || !this.quietMs) return false;
    const objectKey = stableKey(event.repository.toLowerCase(), kind, event.number!);
    this.store.db.prepare(`INSERT OR IGNORE INTO github_agent_queue VALUES (?,?,?,?)`)
      .run(event.id, objectKey, this.now() + this.quietMs, JSON.stringify(redactObject(event, this.secrets())));
    return true;
  }

  async flush(deliver: (events: GitHubEvent[]) => Promise<void>, onError: (error: unknown) => void) {
    const db = this.store.db;
    const due = db.prepare(`SELECT object_key FROM github_agent_queue GROUP BY object_key HAVING max(due_at)<=?`).all(this.now());
    for (const { object_key } of due) {
      await this.store.withWorkLock(`agent:${object_key}`, async () => {
        const rows = db.prepare("SELECT * FROM github_agent_queue WHERE object_key=? ORDER BY rowid").all(object_key);
        if (!rows.length || rows.some(r => Number(r.due_at) > this.now())) return;
        try {
          await deliver(rows.map(r => JSON.parse(String(r.event_json))));
          this.store.atomic(() => {
            const remove = db.prepare("DELETE FROM github_agent_queue WHERE event_id=?");
            for (const row of rows) remove.run(row.event_id);
          });
        } catch (error) {
          db.prepare("UPDATE github_agent_queue SET due_at=max(due_at,?) WHERE object_key=?").run(this.now() + this.quietMs, object_key);
          onError(error);
        }
      });
    }
  }

  async project(events: GitHubEvent[], target: { channelId: string; targetRepo: string | null; bucketId: string; workId?: string;
    active: boolean; workerOnly: boolean; triage?: string; checkRoute: () => void; nonce: string; markDelivered: () => void }) {
    const { channelId, bucketId, targetRepo, workId, workerOnly } = target;
    const event = events.at(-1)!;
    const repo = event.repository.toLowerCase();
    const kind = objectKind(event)!;
    const number = event.number!;
    const key = [channelId, repo, kind, number] as const;
    const db = this.store.db;
    const now = this.now();
    const active = db.prepare(`SELECT * FROM notification_digests WHERE channel_id=? AND repo=? AND object_kind=? AND object_number=?
      AND status='active'`).get(...key) as Digest | undefined;
    const previous = active && now - active.last_event_at < this.windowMs ? active : undefined;
    const windowId = previous?.window_id ?? event.id;
    const entries: Entry[] = JSON.parse(previous?.entries_json ?? "[]");
    let latestComment = previous?.latest_comment_id ?? null;
    for (const item of latestComments(events)) {
      if (item.commentId) {
        latestComment = item.commentId;
        const prior = entries.findIndex(entry => entry.commentId === item.commentId);
        if (prior >= 0) entries.splice(prior, 1);
      }
      entries.push({ commentId: item.commentId, text: githubActivitySummary(item, this.secrets()) });
    }
    const count = (previous?.event_count ?? 0) + events.length;
    const links = this.store.graph.describeGitHubObject(repo, kind, number).lines;
    const recent = entries.slice(-6).map(entry => entry.text);
    let messageId = previous?.discord_message_id ?? null;
    let action: "send" | "edit" = "edit";
    if (!workerOnly) {
      const card = renderGitHubEventCard(event, this.secrets(), { links, entries: recent, triage: target.triage });
      target.checkRoute();
      if (messageId) {
        try { await this.discord.edit(channelId, messageId, card); }
        catch (error) {
          if (Number((error as { code?: number })?.code) !== 10008) throw error;
          messageId = null;
        }
      }
      if (!messageId) {
        target.checkRoute();
        action = "send";
        messageId = await this.discord.send(channelId, card, { nonce: target.nonce });
      }
    }
    this.store.atomic(() => {
      if (active && !previous) db.prepare(`UPDATE notification_digests SET status='closed'
        WHERE channel_id=? AND repo=? AND object_kind=? AND object_number=? AND status='active'`).run(...key);
      const sync = previous?.memory_synced_at == null || priority(event) || target.active;
      db.prepare(`INSERT INTO notification_digests VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'active')
        ON CONFLICT(channel_id,repo,object_kind,object_number,window_id) DO UPDATE SET
        discord_message_id=excluded.discord_message_id,event_count=excluded.event_count,entries_json=excluded.entries_json,
        latest_comment_id=excluded.latest_comment_id,last_event_at=excluded.last_event_at,memory_synced_at=excluded.memory_synced_at`)
        .run(...key, windowId, messageId, count, JSON.stringify(entries.slice(-50)), latestComment,
          previous?.window_started_at ?? now, now, sync ? now : previous.memory_synced_at);
      if (!workerOnly && messageId) for (const item of events) this.receipt(item, channelId, messageId, action);
      target.markDelivered();
      if (sync) this.store.appendHandoffEvent({ kind: "github_digest", channelId, repo, workId,
        payload: { bucketId, targetRepo, deliveryId: event.id, notice: `${kind === "issue" ? "Issue" : "PR"} #${number} · ${count} 条动态 · ${recent.at(-1)}`, links: links.slice(0, 3) } });
    });
  }

  receipt(event: GitHubEvent, channel: string, message: string, action: "send" | "edit") {
    const now = this.now();
    this.store.db.prepare(`INSERT OR IGNORE INTO discord_deliveries VALUES (?,?,?,?,?,?,?,?)`)
      .run(stableKey(channel, event.repository, event.type, event.id), event.id, channel, message, event.type, action, now, now);
  }
}
