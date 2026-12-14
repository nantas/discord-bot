import { redactOutbound } from "./text_redact.ts";
import { parseSafeGitHubUrl } from "./discord_cards.ts";
export { renderGitHubEventCard } from "./discord_cards.ts";

export type GitHubEventType = "PushEvent" | "PullRequestEvent" | "IssuesEvent" | "ReleaseEvent" | "IssueCommentEvent"
  | "PullRequestReviewEvent" | "PullRequestReviewCommentEvent" | "CommitCommentEvent";

/** One GitHub occurrence, normalized by the event bus. Every field is untrusted external text. */
export type GitHubEvent = {
  id: string;
  repository: string;
  type: GitHubEventType;
  url: string;
  at?: string;
  actor?: string;
  action?: string;
  ref?: string;
  number?: number;
  title?: string;
  merged?: boolean;
  draft?: boolean;
  mergedById?: string | number | null;
  headSha?: string;
  baseBranch?: string | null;
  tag?: string;
  releaseId?: number;
  releasePrerelease?: boolean;
  releaseBody?: string;
  pullRequestBody?: string;
  relatedIssueNumbers?: number[];
  changeSummary?: string;
  commentId?: number;
  commentBody?: string;
  reviewState?: string;
  commentTarget?: "issue" | "pull_request" | "commit";
  filePath?: string;
  /** Commit subjects of a push, newest knowledge first, already bounded by the event bus. */
  commitSubjects?: readonly string[];
  /** Status of the workflow run a push triggered. */
  workflow?: { name: string; status: string; conclusion: string };
  /** Workflow routing for events the bus forwards instead of broadcasting. */
  route?: "notice" | "agent";
};

/** What producers hand over before the control plane fills in the repository. */
export type GitHubEventInput = Omit<GitHubEvent, "repository"> & { repository?: string };

/** Discord rejects messages past 2000 characters; the footer of a broadcast reserves the rest. */
export const messageLimit = 2_000;
const bodyLimit = 600;
export function isReleaseAnnouncement(action?: string): boolean {
  return action === "published" || action === "released" || action === "prereleased";
}

function line(value: unknown, limit: number): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "";
}

function excerpt(value: unknown, limit = bodyLimit): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

/** Links only to GitHub itself; any other URL stays plain text so external text cannot mint a card link. */
export function githubLink(url: string | undefined, label: string): string {
  return parseSafeGitHubUrl(url) ? `[${label}](<${url}>)` : label;
}

/** Cuts text without splitting a surrogate pair. */
export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = Math.max(0, limit - 1);
  const tail = text.charCodeAt(end);
  if (tail >= 0xDC00 && tail <= 0xDFFF) end -= 1;
  return `${text.slice(0, end).trimEnd()}…`;
}

const targetLabel = { issue: "议题", pull_request: "PR", commit: "提交" } as const;

function lines(event: GitHubEvent): { head: string; details: string[] } {
  const tag = `[${event.repository}]`;
  const n = event.number === undefined ? "" : ` #${event.number}`;
  const title = line(event.title, 200);
  const link = githubLink(event.url, "查看");
  switch (event.type) {
    case "IssuesEvent": {
      const head = event.action === "opened" ? `${tag} 议题${n} 已创建`
        : event.action === "closed" ? `${tag} 议题${n} 已关闭`
        : event.action === "reopened" ? `${tag} 议题${n} 已重新打开`
        : `${tag} 议题${n} 更新（${line(event.action, 40) || "unknown"}）`;
      return { head: title ? `**${head}**：${title}` : `**${head}**`, details: [line(event.changeSummary, 500)] };
    }
    case "PullRequestEvent": {
      const head = event.action === "opened" ? `${tag} PR${n} 已提交`
        : event.action === "ready_for_review" ? `${tag} PR${n} 已就绪待评审`
        : event.action === "reopened" ? `${tag} PR${n} 已重新打开`
        : event.action === "closed" ? (event.merged ? `${tag} PR${n} 已合并` : `${tag} PR${n} 已关闭`)
        : `${tag} PR${n} 更新（${line(event.action, 40) || "unknown"}）`;
      return { head: title ? `**${head}**：${title}` : `**${head}**`, details: [] };
    }
    case "PullRequestReviewEvent":
      return { head: `${tag} PR${n} 收到评审：${line(event.reviewState, 40) || "submitted"}`, details: [title] };
    case "PullRequestReviewCommentEvent":
      return { head: `${tag} PR${n} 有新的评审评论${event.filePath ? `（${line(event.filePath, 120)}）` : ""}`, details: [excerpt(event.commentBody)] };
    case "IssueCommentEvent":
      return { head: `${tag} ${targetLabel[event.commentTarget ?? "issue"]}${n} 有新评论`, details: [excerpt(event.commentBody)] };
    case "CommitCommentEvent":
      return { head: `${tag} 提交有新评论`, details: [excerpt(event.commentBody)] };
    case "ReleaseEvent": {
      const name = line(event.tag, 120) || "新版本";
      return { head: `**${tag} 发布 ${name}${event.releasePrerelease ? "（预发布）" : ""}**`, details: [excerpt(event.releaseBody)] };
    }
    case "PushEvent": {
      const subjects = (event.commitSubjects ?? []).slice(0, 5).map(subject => `- ${line(subject, 140)}`);
      const more = (event.commitSubjects?.length ?? 0) > 5 ? [`…另有 ${event.commitSubjects!.length - 5} 条提交`] : [];
      return { head: `${tag} 推送到 \`${line(event.ref, 120) || "unknown"}\``, details: [...subjects, ...more] };
    }
  }
}

/**
 * Deterministic Markdown for one GitHub event. Nothing here calls a model: the same event always
 * renders the same text, and the result is redacted before it can leave the process.
 */
export function renderGitHubEvent(event: GitHubEvent, knownSecrets: readonly string[] = []): string {
  const { head, details } = lines(event);
  const meta = [event.actor, event.at ? event.at.slice(0, 16).replace("T", " ") : "", githubLink(event.url, "链接")]
    .filter(Boolean).join(" · ");
  const workflow = event.workflow ? [`工作流 \`${line(event.workflow.name, 80)}\`：${line(event.workflow.status, 20)}${event.workflow.conclusion ? ` / ${line(event.workflow.conclusion, 20)}` : ""}`] : [];
  return clip(redactOutbound([head, ...details.filter(Boolean), ...workflow, meta].join("\n"), knownSecrets), messageLimit);
}

/** True when the event is routine operator news rather than something a conversation must reason about. */
export function isBroadcastEvent(event: GitHubEvent): boolean {
  switch (event.type) {
    case "ReleaseEvent":
      return isReleaseAnnouncement(event.action);
    case "PushEvent":
    case "CommitCommentEvent":
      return true;
    case "IssuesEvent":
      return event.action === "opened" || event.action === "closed" || event.action === "reopened";
    case "PullRequestEvent":
      return event.action === "opened" || event.action === "closed" || event.action === "reopened" || event.action === "ready_for_review";
    case "PullRequestReviewEvent":
      return event.action === "submitted";
    case "PullRequestReviewCommentEvent":
    case "IssueCommentEvent":
      return event.action === "created";
  }
}
