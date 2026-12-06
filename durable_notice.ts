import { redactBucketText, type BucketSecrets } from "./bucket_entries.ts";
import type { Handoff } from "./durable_handoff.ts";
import type { TransactionRef } from "./event_router.ts";
import type { RouteIntent } from "./event_store.ts";

export type ObjectMeta = { repository: string; kind: TransactionRef["object"]["kind"]; number: number; title: string | null; url: string };
export type NoticeDisposition = "decide" | "recover" | "action" | "fyi";
export type NoticeLifecycle = "open" | "resolved" | "invalidated" | "superseded";
export type HumanNotice = {
  kind: "approval" | "blocker" | "phase-handoff" | "notify"; object: ObjectMeta;
  disposition: NoticeDisposition; lifecycle: NoticeLifecycle; badge: string; summary: string; handoff?: Handoff;
  transactionId?: string; approvalId?: string; handoffKey?: string; phase?: string; waitingReason?: string; approvalPreview?: string; requestSummary?: string
};
export type PresentationSlot = {
  pending_sync?: number;
  slot_key: string; channel_id: string; thread_id: string; message_id: string; disposition: NoticeDisposition;
  digest: string; update_count: number; format_version: "legacy" | "v2"; last_notice_json: string; created_at: number; updated_at: number
};

export function discordRequestTitle(title: string | null | undefined, action?: string): string {
  const firstLine = title?.split(/\r\n|[\n\r\u2028\u2029]/).map(line => line.trim()).find(Boolean) ?? "";
  const prefix = /^\[(CONSULT|REVIEW|EXEC|ISSUE_CREATE)\](?:\s+|$)/.exec(firstLine);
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

export function noticeDisposition(kind: HumanNotice["kind"], handoff?: Handoff): Pick<HumanNotice, "badge" | "disposition"> {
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
  worktree_unavailable: "事务工作树不可用。请检查受信路径、远端分支和访问权限，再重试。",
  runner_circuit_open: "运行器已连续退出。请检查运行日志并修复退出原因，再恢复事务。",
  hc_unavailable: "无法连接 Herdr。请确认本机 Herdr 服务和登录会话可用，再恢复事务。",
  runner_launch_unknown: "运行器启动结果待核实。请核对原终端与启动收据，再决定是否重试。",
  runner_status_unknown: "运行器状态待核实。请检查原终端是否仍在执行，再恢复事务。",
  side_effect_unknown: "外部操作结果待核实。请查验目标和操作收据后再恢复，避免重复执行。",
  missing_checkpoint: "缺少恢复检查点。请核实已完成的操作并补齐恢复依据。",
  dispatch_object_changed: "派发依据已变化。请在 GitHub 核对当前对象与原事务范围。",
  dispatch_object_unavailable: "无法读取派发对象。请检查对象是否可访问及仓库权限。",
  dispatch_failed: "任务派发失败。请核对运行器状态和派发收据，再恢复事务。",
};
export function waitingReasonText(reason: string | null) {
  const code = reason?.split(":",1)[0] ?? "";
  return Object.hasOwn(reasons, code) ? reasons[code] : "事务需要人工恢复。请查看技术详情，核实最后一次操作的收据后重试。";
}

export const consultFailurePhase = "咨询失败";

export function consultFailureSummary(reason: string) {
  const code = reason.split(":", 1)[0];
  const failure: Record<string, string> = {
    worktree_unavailable: "事务工作树不可用。请检查受信路径、远端分支和访问权限。",
    runner_crash_limit: "运行器连续退出。请检查运行日志。",
  runner_circuit_open: "运行器连续退出，已停止自动重试。请检查运行日志。",
  runner_unclosed_turn: "运行器回合已结束，事务仍未提交完成或等待状态。",
  runner_blocked: "运行器持续阻塞，已暂停事务。",
  runner_progress_timeout: "运行器长时间没有提交进展，已暂停事务。",
  operator_cancelled: "操作员已取消事务。",
  "waiting-external": "等待外部事件",
  cancelled: "已取消",
    runner_exited: "运行器在提交结果前退出。请检查运行日志。",
    hc_unavailable: "无法连接 Herdr。请检查本机服务和登录会话。",
    runner_launch_unknown: "运行器启动结果未确认。请检查运行日志。",
    runner_status_unknown: "无法确认运行器状态。请检查运行日志。",
    dispatch_failed: "运行器启动失败。请检查运行日志。",
    workflow_binding_changed: "工作流绑定已变更。请检查仓库和工作流配置。",
    dispatch_object_changed: "GitHub 对象已变更。请核对最新状态。",
    dispatch_object_unavailable: "无法读取 GitHub 对象。请检查对象及仓库权限。",
  };
  return `只读咨询已结束。${Object.hasOwn(failure, code) ? failure[code] : "请检查事务详情及运行日志。"}处理后可在频道发起新的咨询。`;
}

export function plainText(value: string, max: number) {
  return Array.from(value.replace(/\s+/g, " ").trim()).slice(0, max).join("");
}

export function conciseText(value: string, max = 340) {
  const withoutHashes = value.replace(/\b[a-f\d]{40,64}\b/gi, "");
  const prose = withoutHashes.split(/\r?\n/).filter(line => !/^\s*(?:```|\$ |(?:git|gh|npm|node|uv|python3?|curl|hc)\s)/.test(line)).join(" ");
  return plainText(prose, max) || plainText(withoutHashes, max) || plainText(value, max);
}
export function sanitizeControlPlaneText(value: string, secrets: ReturnType<BucketSecrets>) {
  return redactBucketText(value, secrets);
}
export function noticeSummary(notice: HumanNotice) {
  const { repository, kind, number } = notice.object;
  const label = kind === "discord_request" ? `${repository} · Discord` : `${repository}#${number}`;
  const title = [label, kind === "discord_request" ? discordRequestTitle(notice.object.title) : plainText(notice.object.title ?? "", 140)].filter(Boolean).join(" ");
  return `${notice.badge} · ${title}\n${conciseText(notice.handoff?.headline ?? notice.summary)}`;
}
export function notifySummary(intent: RouteIntent): string | null {
  const { name, action } = intent.event;
  if (name === "issue_comment" && action === "edited") return null;
  if (name === "issues" && ["field_added", "field_removed", "field_updated", "edited"].includes(action)) return intent.changeSummary?.trim() || null;
  const actions: Record<string, string> = { opened: "已创建", closed: "已关闭", reopened: "已重新打开", labeled: "已添加标签", unlabeled: "已移除标签", synchronize: "已更新提交", changed: "状态已变更", status_changed: "状态已变更", created: "已新增", submitted: "已提交" };
  const object = name === "issue_comment" ? "评论" : name === "pull_request_review" ? "审查意见" : intent.state.kind === "issue" ? "议题" : "拉取请求";
  return `${object}${actions[action] ?? `有更新（${action}）`}`;
}
