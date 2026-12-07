import { redactBucketText, type BucketSecrets } from "./bucket_entries.ts";
import { createBucketClock, type BucketSchedule } from "./bucket_schedule.ts";
import { stableKey, type TransactionRef } from "./event_router.ts";
import type { DurableStore } from "./durable_store.ts";
import type { Handoff } from "./durable_handoff.ts";
import type { RouteIntent } from "./event_store.ts";
import { cleanEmptySlotArtifacts, shortenHexHashesForProse, truncateStructuredMarkdown } from "./human_text_guard.ts";

export type ObjectMeta = { repository: string; kind: TransactionRef["object"]["kind"]; number: number; title: string | null; url: string };
export type NoticeDisposition = "decide" | "recover" | "action" | "fyi";
export type NoticeLifecycle = "open" | "resolved" | "invalidated" | "superseded";
export type HumanNotice = {
  kind: "approval" | "blocker" | "phase-handoff" | "notify"; object: ObjectMeta;
  disposition: NoticeDisposition; lifecycle: NoticeLifecycle; badge: string; summary: string; handoff?: Handoff;
  transactionId?: string; approvalId?: string; handoffKey?: string; phase?: string; waitingReason?: string; approvalPreview?: string; requestSummary?: string;
  richConsult?: boolean; presentedBody?: string; synthetic?: boolean;
};
export type PresentationSlot = {
  pending_sync?: number;
  slot_key: string; channel_id: string; thread_id: string; message_id: string; disposition: NoticeDisposition;
  digest: string; update_count: number; format_version: "legacy" | "v2"; last_notice_json: string; created_at: number; updated_at: number
};

export function discordRequestTitle(title: string | null | undefined, action?: string): string {
  const firstLine = title?.split(/\r\n|[\n\r\u2028\u2029]/).map(line => line.trim()).find(Boolean) ?? "";
  const prefix = /^\[(CONSULT|REVIEW|EXEC|ISSUE_CREATE)\]\s*/.exec(firstLine);
  const knownAction = action && /^(?:CONSULT|REVIEW|EXEC|ISSUE_CREATE)$/.test(action) ? action : undefined;
  const label = knownAction ?? prefix?.[1];
  const start = prefix?.[1] === label ? prefix?.[0].length ?? 0 : 0;
  const normalized = firstLine.slice(start).replace(/\s+/g, " ").trim();
  const sentence = /^(?:\d+\.\s+)?[^\r\n]*?(?=[。！？!?]|\.(?=\s|$)|$)/u.exec(normalized)?.[0].trimEnd() ?? "";
  const points = Array.from(sentence);
  const short = points.length > 48 ? `${points.slice(0, 47).join("")}…` : points.join("");
  return [label && `[${label}]`, short].filter(Boolean).join(" ");
}

export function objectMeta(ref: TransactionRef, title?: string | null, action?: string): ObjectMeta {
  const { kind, number } = ref.object;
  const repository = ref.repository.fullName;
  const url = ref.object.kind === "discord_request" ? ref.object.sourceMessageUrl
    : `https://github.com/${repository}/${kind === "issue" ? "issues" : "pull"}/${number}`;
  return { repository, kind, number, title: kind === "discord_request" ? discordRequestTitle(title, action) || null : title ?? null, url };
}

export function objectLabel(object: ObjectMeta) {
  const repo = object.repository.split("/").at(-1);
  return object.kind === "discord_request" ? `${repo} · Discord` : `${repo}#${object.number}`;
}

export function noticeDisposition(kind: HumanNotice["kind"], handoff?: Handoff, phase?: string): Pick<HumanNotice, "badge" | "disposition"> {
  if (phase === consultFailurePhase) return { disposition: "fyi", badge: consultFailureBadge };
  if (kind === "approval") return { disposition: "decide", badge: "需你拍板" };
  if (kind === "blocker") return { disposition: "recover", badge: "阻塞待恢复" };
  if (kind === "phase-handoff") {
    if (handoff?.blockedBy?.length) return { disposition: "fyi", badge: "已暂缓 · 前置未结案" };
    if (handoff?.intent === "deferred") return { disposition: "fyi", badge: "已暂缓" };
    if (handoff?.intent === "action") return { disposition: "action", badge: "待你实操" };
  }
  return { disposition: "fyi", badge: "仅知会" };
}

const reasons: Record<string, string> = {
  workflow_binding_changed: "工作流绑定已变更。请核对事务对应的仓库和工作流配置，再重试。",
  worktree_unavailable: "事务的工作目录无法打开。请检查该目录是否在允许的位置，并核对远端分支和访问权限，然后重试。",
  protocol_revision_drifted: "受信协议在冻结后已随远端基线变化，事务已停。请核对目标仓协议变更，重新授权后再继续。",
  runner_circuit_open: "后台处理进程已连续退出。请检查日志并修复退出原因，再恢复事务。",
  hc_unavailable: "无法连接 Herdr。请确认本机 Herdr 服务和登录会话可用，再恢复事务。",
  runner_launch_unknown: "后台处理进程启动结果待核实。请核对原终端与启动记录，再决定是否重试。",
  runner_status_unknown: "后台处理进程状态待核实。请检查原终端是否仍在执行，再恢复事务。",
  side_effect_unknown: "操作结果未知。目标仓库可能已经更新。先核对目标仓库与操作记录，再决定是否重试。",
  runner_crash_limit: "后台处理进程连续异常退出，已停止自动重试。查看日志处理退出原因，再手动恢复。",
  runner_unclosed_turn: "后台处理进程回合已结束，但事务没有提交结果或等待状态。核对最后一次操作，再提交结果或恢复。",
  runner_blocked: "后台处理进程持续阻塞，事务已暂停。查看技术详情确认卡住的位置，再恢复。",
  runner_progress_timeout: "后台处理进程长时间没有新进展，事务已暂停。确认它是否仍在工作，再恢复或取消。",
  operator_cancelled: "操作员已取消本次事务。",
  missing_checkpoint: "缺少恢复检查点。请核实已完成的操作并补齐恢复依据。",
  dispatch_object_changed: "派发依据已变化。请在 GitHub 核对当前对象与原事务范围。",
  dispatch_object_unavailable: "无法读取派发对象。请检查对象是否可访问及仓库权限。",
  dispatch_failed: "任务派发失败，尚未确认后台处理进程是否启动。先核对后台处理进程状态和任务记录，再恢复事务。",
};
export function waitingReasonText(reason: string | null) {
  const code = reason?.split(":",1)[0] ?? "";
  return Object.hasOwn(reasons, code) ? reasons[code] : `事务已暂停。请通过“技术详情”核对目标仓库与操作记录，再决定是否重试。`;
}

/** Known English codes get a Chinese label. Other reasons are already written for humans. */
export function waitingReasonLabel(reason: string | null) {
  const code = reason?.split(":", 1)[0] ?? "";
  return Object.hasOwn(reasons, code) ? reasons[code] : undefined;
}

export const consultFailurePhase = "咨询失败";
export const consultFailureBadge = "咨询未完成";

export function consultFailureSummary(reason: string) {
  const code = reason.split(":", 1)[0];
  // Confirmed failures are safe to retry. Unknown outcomes require receipts first.
  const confirmed: Record<string, string> = {
    worktree_unavailable: "事务工作树不可用。检查允许的工作目录、远端分支和访问权限后可以重试。",
    protocol_revision_drifted: "受信协议已随远端基线变化，本次咨询未执行，原事务不能恢复。核对目标仓协议变更后可以重新发起。",
    runner_crash_limit: "后台处理进程连续退出。检查日志处理退出原因后可以重试。",
    runner_circuit_open: "后台处理进程连续退出，已停止自动重试。检查日志后可以重试。",
    runner_exited: "咨询进程在提交结果前退出。请检查日志。",
    hc_unavailable: "无法连接 Herdr。确认本机服务和登录会话可用后可以重试。",
    workflow_binding_changed: "工作流绑定已变更。核对仓库和工作流配置后可以重试。",
    dispatch_object_changed: "GitHub 对象已变更。核对最新状态后可以重试。",
    dispatch_object_unavailable: "无法读取 GitHub 对象。确认对象和仓库权限后可以重试。",
    runner_blocked: "后台处理进程持续阻塞，已暂停事务。处理阻塞后可以重试。",
    runner_progress_timeout: "后台处理进程长时间没有提交进展，已暂停事务。确认它是否仍在工作，再决定重试或取消。",
    runner_unclosed_turn: "后台处理进程回合已结束，但事务没有提交结果或等待状态。核对最后一次操作后可以重试。",
  };
  const unknown: Record<string, string> = {
    dispatch_failed: "任务是否已启动仍待确认。先核对原会话和任务记录，再决定是否重新发起。",
    runner_launch_unknown: "后台处理进程启动结果未知。先核对原终端和启动记录，确认没有执行过写入再重试。",
    runner_status_unknown: "无法确认后台处理进程状态。先查看原终端是否仍在执行，再决定是否重试。",
    side_effect_unknown: "外部操作结果未知。先核对目标仓库与操作记录，避免重复执行。",
  };
  const text = Object.hasOwn(confirmed, code) ? confirmed[code]
    : Object.hasOwn(unknown, code) ? unknown[code] : "请查看技术详情，核对最后一次操作的收据后再决定是否重试。";
  return `只读咨询没有返回结果。${text}处理后可在频道发起新的咨询。`;
}

export function plainText(value: string, max: number) {
  return Array.from(value.replace(/\s+/g, " ").trim()).slice(0, max).join("");
}

export function conciseText(value: string, max = 340) {
  const withoutHashes = shortenHexHashesForProse(value);
  const prose = cleanEmptySlotArtifacts(withoutHashes.split(/\r?\n/)
    .filter(line => line.trim() && !/^\s*(?:```|\$ |(?:git|gh|npm|node|uv|python3?|curl|hc)\s)/.test(line)).join(" "));
  return truncateStructuredMarkdown(prose, max, "…") || plainText(withoutHashes, max) || plainText(value, max);
}
export function sanitizeControlPlaneText(value: string, secrets: ReturnType<BucketSecrets>) {
  return redactBucketText(value, secrets);
}
export function noticeSummary(notice: HumanNotice) {
  const { repository, kind, number } = notice.object;
  const label = kind === "discord_request" ? `${repository} · Discord` : `${repository}#${number}`;
  const title = [label, kind === "discord_request" ? discordRequestTitle(notice.object.title) : plainText(notice.object.title ?? "", 140)].filter(Boolean).join(" ");
  const body = notice.kind === "blocker" && notice.handoffKey
    ? [...new Set([notice.summary, notice.handoff?.headline, notice.handoff?.summary])].filter((line): line is string => !!line).map(line => conciseText(line)).join("\n")
    : conciseText(notice.handoff?.headline ?? notice.summary);
  return `${notice.badge} · ${title}\n${body}`;
}
type UnfinishedTransaction = {
  transactionId: string; repository: string; phase: string; status: string; summary: string; waitingReason: string | null;
  queueBlockReason: string | null; stalledSince: number | null; stallReason: string | null;
};

export function unfinishedTransactions(store: DurableStore, repos: readonly string[]) {
  return store.events.db.prepare(`SELECT transactionId, repository, phase, status, summary, waitingReason,
    queue_block_reason AS queueBlockReason, stalled_since AS stalledSince, stall_reason AS stallReason FROM transactions
    WHERE status NOT IN ('completed', 'cancelled') AND lower(repository) IN (SELECT value FROM json_each(?))
    ORDER BY transactionId`).all(JSON.stringify(repos)) as UnfinishedTransaction[];
}

const needsHuman = ({ status }: UnfinishedTransaction) => status === "waiting-human" || status === "waiting-approval";

function rolloverMessage(label: string, rows: UnfinishedTransaction[], credentials: readonly string[]) {
  const display = (value: string, length: number) => plainText(redactBucketText(value, credentials), length);
  const human = rows.filter(needsHuman).sort((left, right) => left.status === right.status ? 0 : left.status === "waiting-human" ? -1 : 1);
  const lead = human.length ? `${human.length} 项事务需要人工处理。` : "当前无需人工处理。";
  const lines = [lead, `-# ${label} · 未完成事务 ${rows.length}`];
  for (const row of human.slice(0, 6)) {
    lines.push(`- ${row.status === "waiting-human" ? "等待人工" : "等待审批"} · ${display(row.repository, 65)}`);
    if (row.waitingReason) {
      const reason = waitingReasonLabel(row.waitingReason) ?? (/^[a-z_]+(?::|$)/.test(row.waitingReason)
        ? "请在待办中查看原因。" : row.waitingReason);
      lines.push(`  ${truncateStructuredMarkdown(redactBucketText(reason, credentials), 120, "…")}`);
    }
  }
  if (human.length > 6) lines.push(`另有 ${human.length - 6} 项等待人工或审批。`);
  if (human.length) lines.push("用 `/inbox` 查看并处理待办。");
  const overview = [["running", "运行中"], ["queued", "排队中"], ["waiting-external", "等待外部事件"]].flatMap(([status, title]) => {
    const group = rows.filter(row => row.status === status);
    const stalled = group.filter(row => row.stalledSince !== null).length;
    return group.length ? [`${title} ${group.length} 项${stalled ? `（${stalled} 项停滞）` : ""}`] : [];
  });
  if (overview.length) lines.push("", "**运行概况**", overview.join(" · "));
  return lines.join("\n");
}

type RolloverPort = {
  find(channel: string, marker: string, since: number, signal: AbortSignal): Promise<string | undefined>;
  send(channel: string, content: string, nonce: string, signal: AbortSignal): Promise<string>;
};

export function createBucketRollover({ store, schedule, channels, sweep, port, secrets, onError }: {
  store: DurableStore; schedule?: BucketSchedule; channels: ReadonlyMap<string, { repos: readonly string[] }>;
  sweep(signal: AbortSignal): Promise<void>; port: RolloverPort; secrets: BucketSecrets; onError(error: unknown): void;
}) {
  const clock = createBucketClock(schedule);
  const db = store.events.db;
  let sweptWindow: string | undefined;
  let inFlight: Promise<void> | undefined;

  async function remind(channel: string, repos: readonly string[], window: string, label: string, signal: AbortSignal) {
    const credentials = secrets();
    if (!credentials) return;
    const scope = stableKey("bucket-reminder-scope", JSON.stringify([...repos].sort()));
    const receipt = store.events.atomic(() => {
      const read = db.prepare("SELECT scope, body, attempted_at, message_id FROM bucket_channel_reminders WHERE channel_id = ? AND window_start = ?");
      const existing = read.get(channel, window);
      if (existing) return existing;
      const rows = unfinishedTransactions(store, repos);
      const fingerprint = stableKey("unfinished-transactions", JSON.stringify(rows.map(row => [row.transactionId, row.stalledSince,
        row.stallReason, row.queueBlockReason, row.status.startsWith("waiting-") ? [row.status, row.waitingReason] : null])));
      const prior = db.prepare(`SELECT fingerprint FROM bucket_channel_reminders WHERE channel_id = ? AND window_start < ?
        AND message_id IS NOT NULL ORDER BY window_start DESC LIMIT 1`).get(channel, window);
      const shouldSend = rows.length > 0 && (rows.some(needsHuman) || !prior || prior.fingerprint !== fingerprint);
      const body = shouldSend ? redactBucketText(rolloverMessage(label, rows, credentials), credentials) : null;
      db.prepare("INSERT INTO bucket_channel_reminders (channel_id, window_start, scope, fingerprint, body) VALUES (?, ?, ?, ?, ?)")
        .run(channel, window, scope, fingerprint, body);
      return read.get(channel, window)!;
    });
    if (receipt.scope !== scope || typeof receipt.body !== "string" || receipt.message_id !== null) return;
    const nonce = stableKey("bucket-channel-reminder", channel, window).slice(0, 24);
    const marker = `b:${nonce}`;
    const found = typeof receipt.attempted_at === "number" ? await port.find(channel, marker, receipt.attempted_at, signal) : undefined;
    signal.throwIfAborted();
    if (!found) db.prepare("UPDATE bucket_channel_reminders SET attempted_at = coalesce(attempted_at, ?) WHERE channel_id = ? AND window_start = ?")
      .run(store.now(), channel, window);
    const body = redactBucketText(receipt.body, credentials);
    const messageId = found ?? await port.send(channel, `${truncateStructuredMarkdown(body, 1900, "\n……（其余事务已省略，用 `/inbox` 查看全部）")}\n-# ${marker}`, nonce, signal);
    db.prepare("UPDATE bucket_channel_reminders SET message_id = ?, body = NULL WHERE channel_id = ? AND window_start = ?")
      .run(messageId, channel, window);
  }

  async function run(signal: AbortSignal) {
    if (signal.aborted) return;
    const now = store.now();
    const window = clock.bucketWindowStart(now);
    if (sweptWindow !== window) {
      await sweep(signal);
      if (signal.aborted) return;
      sweptWindow = window;
    }
    const label = clock.label(now);
    for (const [channel, { repos }] of channels) {
      if (signal.aborted) return;
      try { await remind(channel, repos, window, label, AbortSignal.any([signal, AbortSignal.timeout(30_000)])); }
      catch (error) { if (!signal.aborted) onError(error); }
    }
  }

  return (signal: AbortSignal) => inFlight ??= run(signal).finally(() => { inFlight = undefined; });
}

export function notifySummary(intent: RouteIntent): string | null {
  const { name, action } = intent.event;
  if (name === "issue_comment" && action === "edited") return null;
  if (name === "issues" && ["field_added", "field_removed", "field_updated", "edited"].includes(action)) return intent.changeSummary?.trim() || null;
  const actions: Record<string, string> = { opened: "已创建", closed: "已关闭", reopened: "已重新打开", labeled: "已添加标签", unlabeled: "已移除标签", synchronize: "已更新提交", changed: "状态已变更", status_changed: "状态已变更", created: "已新增", submitted: "已提交" };
  const object = name === "issue_comment" ? "评论" : name === "pull_request_review" ? "审查意见" : intent.state.kind === "issue" ? "议题" : "拉取请求";
  return `${object}${actions[action] ?? `有更新（${action}）`}`;
}
