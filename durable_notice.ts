import { redactSecretText, type SecretRedactionConfig } from "./text_redact.ts";
import type { TransactionRef } from "./event_router.ts";
import type { DurableStore } from "./durable_store.ts";
import { cleanEmptySlotArtifacts, shortenHexHashesForProse, truncateStructuredMarkdown } from "./human_text_guard.ts";

export type ObjectMeta = { repository: string; kind: TransactionRef["object"]["kind"]; number: number; title: string | null; url: string };
export type NoticeDisposition = "decide" | "recover" | "action" | "fyi";
export type NoticeLifecycle = "open" | "resolved" | "invalidated" | "superseded";
export type HumanNotice = {
  kind: "approval" | "blocker" | "phase-handoff" | "notify"; object: ObjectMeta;
  disposition: NoticeDisposition; lifecycle: NoticeLifecycle; badge: string; summary: string;
  transactionId?: string; approvalId?: string; handoffKey?: string; phase?: string; waitingReason?: string; approvalPreview?: string; requestSummary?: string;
  richConsult?: boolean; presentedBody?: string; synthetic?: boolean;
};
export type PresentationSlot = {
  pending_sync?: number;
  slot_key: string; channel_id: string; thread_id: string; message_id: string; disposition: NoticeDisposition;
  digest: string; update_count: number; format_version: "legacy" | "v2"; last_notice_json: string; created_at: number; updated_at: number
};

export function objectMeta(ref: TransactionRef, title?: string | null): ObjectMeta {
  const { kind, number } = ref.object;
  const repository = ref.repository.fullName;
  const url = `https://github.com/${repository}/${kind === "issue" ? "issues" : "pull"}/${number}`;
  return { repository, kind, number, title: title ?? null, url };
}

export function objectLabel(object: ObjectMeta) {
  const repo = object.repository.split("/").at(-1);
  return `${repo}#${object.number}`;
}

export function noticeDisposition(kind: HumanNotice["kind"], phase?: string): Pick<HumanNotice, "badge" | "disposition"> {
  if (phase === consultFailurePhase) return { disposition: "fyi", badge: consultFailureBadge };
  if (kind === "approval") return { disposition: "decide", badge: "需你拍板" };
  if (kind === "blocker") return { disposition: "recover", badge: "阻塞待恢复" };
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
  legacy_runtime_retired: "旧版事务运行态已在 v2 切换时退役，本次事务已结束。需要继续时请在频道重新发起工作。",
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
export function sanitizeControlPlaneText(value: string, secrets: ReturnType<SecretRedactionConfig>) {
  return redactSecretText(value, secrets);
}
export function noticeSummary(notice: HumanNotice) {
  const { repository, kind, number } = notice.object;
  const label = `${repository}#${number}`;
  const title = [label, plainText(notice.object.title ?? "", 140)].filter(Boolean).join(" ");
  const body = conciseText(notice.summary);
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
  const display = (value: string, length: number) => plainText(redactSecretText(value, credentials), length);
  const human = rows.filter(needsHuman).sort((left, right) => left.status === right.status ? 0 : left.status === "waiting-human" ? -1 : 1);
  const lead = human.length ? `${human.length} 项事务需要人工处理。` : "当前无需人工处理。";
  const lines = [lead, `-# ${label} · 未完成事务 ${rows.length}`];
  for (const row of human.slice(0, 6)) {
    lines.push(`- ${row.status === "waiting-human" ? "等待人工" : "等待审批"} · ${display(row.repository, 65)}`);
    if (row.waitingReason) {
      const reason = waitingReasonLabel(row.waitingReason) ?? (/^[a-z_]+(?::|$)/.test(row.waitingReason)
        ? "请在待办中查看原因。" : row.waitingReason);
      lines.push(`  ${truncateStructuredMarkdown(redactSecretText(reason, credentials), 120, "…")}`);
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
