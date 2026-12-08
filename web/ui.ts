import { createPageWindow } from "./ui_window.ts";

export function renderWebConsolePage(nonce: string, requireViewerAuth = false): string {
  const nonceAttribute = nonce.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Durable Agent Console</title>
<style nonce="${nonceAttribute}">
  /* Dark cards, pills, and phase rails inspired by IndyDevDan's MIT-licensed
     disler/pi-durable-news-agent and disler/durable-pi (© 2026 IndyDevDan). */
  :root {
    color-scheme: dark;
    --bg: #0a0d12; --panel: #10151d; --raised: #171e2a; --line: #2a3648;
    --text: #edf2fa; --muted: #a6b4c9; --accent: #8db6ff;
    --green: #7be0b0; --amber: #ffd181; --red: #ffa0ab;
    --s1: .375rem; --s2: .75rem; --s3: 1.125rem; --s4: 1.75rem;
    --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font: 15px/1.5 var(--sans);
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; color: var(--text); background: var(--bg); }
  header { border-bottom: 1px solid var(--line); background: var(--panel); }
  .shell { max-width: 96rem; margin: auto; padding: var(--s3) clamp(1rem, 4vw, 3rem); }
  h1, h2, h3, h4, p, dl, dd { margin: 0; }
  h1 { font-size: clamp(1.25rem, 3vw, 1.7rem); letter-spacing: -.025em; }
  h2 { font-size: 1.25rem; }
  h3 { font-size: 1rem; }
  h4 { font-size: .92rem; }
  a { color: var(--accent); }
  button, select { font: inherit; color: inherit; background: var(--raised); border: 1px solid var(--line); border-radius: .45rem; }
  button { padding: .3rem .65rem; cursor: pointer; }
  button:hover { border-color: var(--accent); }
  button:focus-visible, select:focus-visible, summary:focus-visible, [tabindex="0"]:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  button[aria-pressed="true"], button[aria-current="page"] { color: var(--accent); border-color: var(--accent); background: #182742; }
  .line, .actions, .badges { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s1) var(--s2); }
  .line { justify-content: space-between; }
  .actions button, .actions a { font-size: .82rem; }
  .scene-actions a { padding: .3rem .65rem; border: 1px solid #31415d; border-radius: .45rem; background: #172338; text-decoration: none; }
  .scene-actions a:hover, .scene-actions a:focus-visible { border-color: var(--accent); }
  .copy-choice { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--s1); max-width: 100%; }
  .copy-choice input { min-width: 0; max-width: 100%; font: inherit; }
  .waiting-reason { padding: var(--s2); border: 1px solid #634b2a; border-radius: .45rem; white-space: pre-wrap; }
  .reading-text { white-space: pre-wrap; }
  .bucket-content { display: grid; gap: var(--s3); align-items: start; }
  .bucket-content > section { min-width: 0; }
  .document-field { align-self: start; }
  .document-field > dl, .document-field > ul { margin: 0; }
  .document-field > ul { padding-inline-start: 1.15rem; }
  .muted { color: var(--muted); }
  .mono, time, pre { font-family: var(--mono); }
  .mono, time { font-size: .79rem; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14.5rem), 1fr)); gap: var(--s2); margin-top: var(--s3); }
  .stat, .card, .panel { min-width: 0; border: 1px solid var(--line); border-radius: .7rem; background: var(--panel); overflow-wrap: anywhere; }
  .stat, .card { padding: var(--s2); }
  .stat h2 { color: var(--muted); font-size: .76rem; font-weight: 600; }
  .stat p { margin-top: .2rem; font-size: .86rem; }
  nav { display: flex; flex-wrap: wrap; gap: var(--s1); }
  #view-nav { margin: 0 0 var(--s3); border-bottom: 1px solid var(--line); padding-bottom: var(--s2); }
  #view-nav button { padding: .5rem .8rem; }
  .panel { padding: var(--s3); }
  .stack { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--s2); align-content: start; min-width: 0; }
  .stack > * { min-width: 0; }
  .split { display: grid; grid-template-columns: minmax(16rem, 1fr) minmax(0, 2fr); gap: var(--s3); align-items: start; }
  .filters { display: flex; flex-wrap: wrap; gap: var(--s1); }
  .filters button { border-radius: 99rem; font-size: .82rem; }
  .pill { display: inline-block; max-width: 100%; color: var(--accent); background: #172338; border: 1px solid #31415d; border-radius: 99rem; padding: .05rem .5rem; font-size: .76rem; }
  .good { color: var(--green); background: #102922; border-color: #285547; }
  .warn { color: var(--amber); background: #312617; border-color: #634b2a; }
  .bad { color: var(--red); background: #352027; border-color: #65404b; }
  .neutral { color: var(--muted); background: var(--raised); border-color: var(--line); }
  .phase { border-inline-start: 3px solid var(--accent); }
  .summary { color: var(--muted); white-space: pre-wrap; }
  .window { min-height: 1px; max-height: clamp(12rem, calc(100dvh - 13rem), 48rem); overflow-y: auto; scrollbar-gutter: stable; overflow-anchor: none; }
  .compact .window { max-height: clamp(12rem, 55dvh, 36rem); }
  .window[data-fit-list] { max-height: none; }
  .row { padding-bottom: var(--s1); }
  .row > .card { background: var(--raised); }
  .row > .card[aria-current="true"] { border-color: var(--accent); }
  .row p + p { margin-top: .15rem; }
  .row .actions, .row details { margin-top: var(--s1); }
  .window-state:empty { display: none; }
  .skeleton { min-height: 3rem; border: 1px solid var(--line); border-radius: .5rem; padding: var(--s2); background: repeating-linear-gradient(105deg, var(--panel) 0 16%, var(--raised) 26%, var(--panel) 44%); }
  details { min-width: 0; }
  summary { cursor: pointer; color: var(--accent); }
  dl { display: grid; grid-template-columns: minmax(4rem, 30%) minmax(0, 1fr); gap: .2rem var(--s2); }
  .table-wrap { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border-bottom: 1px solid var(--line); padding: .35rem .5rem; text-align: start; vertical-align: top; }
  th { color: var(--muted); }
  dt { color: var(--muted); }
  pre { margin: 0; padding: var(--s2); color: var(--text); background: var(--bg); border-radius: .45rem; white-space: pre-wrap; overflow-wrap: anywhere; }
  dialog { width: min(45rem, calc(100vw - 1.5rem)); height: 100dvh; max-height: 100dvh; margin: 0 0 0 auto; padding: var(--s3); color: var(--text); background: var(--panel); border: 1px solid var(--line); }
  dialog::backdrop { background: rgb(0 0 0 / .65); }
  body:has(dialog[open]) { overflow: hidden; }
  .select-line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s2); min-width: 0; }
  .select-line select { min-width: 0; max-width: 100%; flex: 1 1 12rem; padding: .3rem; }
  @media (min-width: 75rem) {
    .bucket-content { grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); }
  }
  @media (max-width: 49rem) {
    .split { grid-template-columns: minmax(0, 1fr); }
  }
</style>
</head>
<body>
<header>
  <div class="shell">
    <div class="line">
      <h1>Durable Agent Console</h1>
      <div class="actions"><span class="pill neutral" id="connection" role="status">正在连接</span>${requireViewerAuth ? '<button id="logout" type="button">退出登录</button>' : ""}</div>
    </div>
    <div class="stats" id="stats" aria-label="运行状态">
      <section class="stat"><h2>Relay 游标</h2><p id="stat-relay">—</p></section>
      <section class="stat"><h2>收件箱</h2><p id="stat-inbox">—</p></section>
      <section class="stat"><h2>事务</h2><p id="stat-tx">—</p></section>
      <section class="stat" id="slots-overview" hidden><h2>执行槽位</h2><div id="stat-slots" class="badges"></div></section>
      <section class="stat"><h2>当前 Bucket（UTC）</h2><p id="stat-hour" class="mono">—</p></section>
    </div>
  </div>
</header>
<p class="shell" id="sign-in" hidden>查看会话已结束。<a href="/">重新登录</a></p>
<main class="shell" id="layout">
  <nav id="view-nav" aria-label="控制台视图"></nav>
  <div id="active-view"></div>
</main>
<dialog id="drawer" aria-labelledby="raw-title">
  <div class="stack">
    <div class="line"><h2 id="raw-title">Raw JSON</h2><button id="close-detail" type="button">Close details</button></div>
    <p id="raw-status" role="status" hidden></p>
    <pre id="raw-content" tabindex="0" hidden></pre>
  </div>
</dialog>
<script nonce="${nonceAttribute}">
"use strict";
${createPageWindow.toString()}
${clientScript}
</script>
</body>
</html>`;
}

const clientScript = String.raw`
const byId = (id) => document.getElementById(id);
const api = "/v1/view/";
const outlet = byId("active-view");
const drawer = byId("drawer");
const rawContent = byId("raw-content");
const rawStatus = byId("raw-status");
const connectionBadge = byId("connection");
const logout = byId("logout");
const nav = byId("view-nav");
const views = {
  timeline: "总览与全局时间线", inbox: "收件箱与投递", transactions: "事务中心", works: "Works 与 Effects",
  buckets: "Bucket 管理",
};
const labels = {
  inbox: "收件箱", delivery: "轮询投递", transaction: "事务", message: "发出消息", bucket: "Bucket", ledger: "控制面总账",
  subscribed: "已订阅", unsubscribed: "无人订阅", already_delivered: "已投递过", delivered: "已投递",
  untrusted: "不受信", stale: "已过期", duplicate: "重复", attention: "需关注", ignored: "已忽略",
  pending: "待处理", processed: "已处理", received: "已接收", acknowledged: "已确认",
  active: "活跃", historical: "历史", running: "运行中", queued: "排队中", completed: "已完成",
  waiting: "等待中", "waiting-approval": "等待审批", "waiting-external": "等待外部事件", "waiting-human": "等待人工", cancelled: "已取消",
  slots_full: "槽位已满", consult_slot_cap: "咨询并发上限", retry_backoff: "退避冷却中", unresolved_effects: "待收敛副作用",
  pending_terminal_close: "等待原终端关闭", runner_cleanup_pending: "等待原终端关闭", lease_held: "执行租约占用中", workflow_unavailable: "工作流不可用",
  runner_unclosed_turn: "回合结束后未提交状态", runner_blocked: "终端持续阻塞", runner_progress_timeout: "长时间没有进展",
  user: "用户", assistant: "Agent", system: "系统", toolResult: "工具结果", tool: "工具",
  session: "会话", document: "文档", entry: "记录",
  approval: "审批", approvalAudit: "审批审计", callback: "Worker 回调", effect: "执行记录",
  missing_type: "缺少主标签", conflicting_type: "主标签冲突", unknown_type: "未知主标签", unknown_stage: "未知阶段",
  eventCallback: "事件回执", recovery: "恢复记录", route: "路由决策", subscription: "订阅",
  dispatch: "事务派发", phase: "Phase", blocker: "阻塞", discord: "Discord 通知", "discord.bucket-entry": "控制面记录",
  "discord-send": "Discord 发送", "discord-edit": "Discord 编辑", "discord-thread": "Discord 线程",
  "waiting-gate": "等待门禁", "waiting-time": "等待时间", done: "已完成", stopped: "已停止", "handed_off": "已交接",
  sleeping: "驻留等待",
  open: "未收敛", unknown: "结果未知", receipt: "已收回执", ask_operator: "询问操作者", apply_change: "外部写入门禁",
  recorded: "已记录", "Subscription delivery": "订阅投递", "Worker callback": "Worker 回调", "Worker heartbeat": "Worker 心跳", "Hourly bucket": "小时 Bucket",
};
const statuses = {
  bad: ["stale", "untrusted", "attention", "unknown"],
  warn: ["pending", "queued", "waiting", "waiting-human", "waiting-approval", "waiting-external", "waiting-gate", "waiting-time", "open"],
  good: ["active", "running", "completed", "done", "receipt", "acknowledged", "delivered", "subscribed", "already_delivered"],
  neutral: ["unsubscribed", "ignored", "historical", "duplicate", "cancelled", "stopped", "handed_off"],
};
const utc = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" });
let active;
let stream;
let snapshotRequest;
let latestSnapshot;
let refreshTimer;
let reconnectTimer;
let refreshQueued = false;
let expired = false;
let rawRequest;
let rawOpener;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (typeof text === "string" || typeof text === "number" || typeof text === "boolean") node.textContent = String(text);
  if (className) node.className = className;
  return node;
}
function box(tag, className, ...children) {
  const node = el(tag, null, className);
  node.append(...children.filter(Boolean));
  return node;
}
function button(text, callback) {
  const node = el("button", text);
  node.type = "button";
  node.addEventListener("click", callback);
  return node;
}
function externalLink(href, text, kind) {
  const allowed = kind === "github" ? /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/([1-9]\d*)$/ :
    kind === "discord" ? /^https:\/\/discord\.com\/channels\/\d{15,22}\/\d{15,22}(?:\/\d{15,22})?$/ : null;
  const match = typeof href === "string" && allowed?.exec(href);
  if (!match || (kind === "github" && (!Number.isSafeInteger(Number(match[1])) || /\/\.{1,2}\//.test(href)))) return;
  const link = el("a", text);
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}
function copyButton(label, text) {
  if (typeof text !== "string" || !text) return;
  const manual = el("input", null, "mono");
  manual.hidden = true;
  manual.readOnly = true;
  manual.value = text;
  manual.setAttribute("aria-label", label);
  const state = el("span", null, "muted");
  state.setAttribute("role", "status");
  const control = button(label, async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        manual.hidden = true;
        state.textContent = "已复制";
        return;
      }
    } catch {
      // The browser may deny clipboard access. Offer selectable text instead.
    }
    manual.hidden = false;
    manual.focus();
    manual.select();
    state.textContent = "请手动复制";
  });
  return box("span", "copy-choice", control, manual, state);
}
function shellArgument(value) {
  if (typeof value !== "string" || !value || /[\p{Cc}\p{Cf}]/u.test(value) || value.startsWith("-")) return;
  return /^[\w./:@+-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}
function headingPanel(title, ...nodes) {
  return box("section", "panel stack", el("h2", title), ...nodes);
}
function group(title, ...nodes) {
  return box("section", "stack", el("h3", title), ...nodes);
}
function label(value, fallback = "—") {
  if (typeof value !== "string" || value === "") return fallback;
  return Object.hasOwn(labels, value) ? labels[value] : value;
}
function pill(value, name = label(value)) {
  const tone = Object.entries(statuses).find(([, values]) => values.includes(value))?.[0];
  return el("span", name, "pill" + (tone ? " " + tone : ""));
}
function timestamp(value) {
  if (value == null || !Number.isFinite(new Date(value).getTime())) return;
  const date = new Date(value);
  const node = el("time", utc.format(date) + " UTC", "muted");
  node.dateTime = date.toISOString();
  return node;
}
function dateText(value) { return timestamp(value)?.textContent; }
function summary(value) { return value ? el("p", label(value), "summary") : undefined; }
function objectName(repository, objectRef) {
  if (objectRef?.kind === "discord_request") return [repository, "Discord 请求"].filter(Boolean).join(" · ");
  if (!repository && !objectRef?.number) return;
  const kind = objectRef?.kind === "pull_request" ? "PR" : objectRef?.kind === "issue" ? "Issue" : objectRef?.kind;
  return [repository, objectRef?.number == null ? undefined : (kind || "#") + (kind ? " #" : "") + objectRef.number].filter(Boolean).join(" · ");
}
function txObject(item) {
  return objectName(item?.repository, { kind: item?.objectKind ?? item?.object_kind, number: item?.objectNumber ?? item?.object_number });
}
function fields(pairs) {
  const filled = pairs.filter(([, value]) => value != null && value !== "");
  return filled.length ? box("dl", null, ...filled.flatMap(([key, value]) => [el("dt", key), el("dd", value)])) : undefined;
}
function disclosure(title, ...children) {
  return box("details", null, el("summary", title), ...children);
}
function lazyDisclosure(title, render) {
  const content = el("div", null, "stack");
  const node = disclosure(title, content);
  node.addEventListener("toggle", () => {
    // Renderers may omit parts; only real nodes may reach replaceChildren.
    if (node.open) content.replaceChildren(...[].concat(render()).filter(Boolean));
    else content.replaceChildren();
  });
  return node;
}
function actions(...children) {
  return children.some(Boolean) ? box("div", "actions", ...children) : undefined;
}
function filters(entries, value, select, name) {
  const controls = entries.map(([key, text]) => {
    const control = button(text, () => {
      for (const candidate of controls) candidate.setAttribute("aria-pressed", String(candidate === control));
      select(key);
    });
    control.setAttribute("aria-pressed", String(key === value));
    return control;
  });
  const bar = box("div", "filters", ...controls);
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", name);
  return bar;
}
function feedback(text, loading = false) {
  const node = el("p", text, loading ? "skeleton muted" : "muted");
  node.setAttribute("role", "status");
  return node;
}

async function read(url, signal) {
  const response = await fetch(url, { signal });
  if (signal.aborted) throw signal.reason;
  if (response.status === 401 && !expired) endSession();
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}
function pageUrl(path, params, cursor, limit) {
  const query = new URLSearchParams({ ...params, limit: String(limit) });
  if (cursor !== null) query.set("cursor", cursor);
  return api + path + "?" + query;
}

// Each tab, selection, and detail subview owns its requests and mounted lists.
function scope() {
  const controller = new AbortController();
  const cleanups = [];
  const refreshers = new Set();
  return {
    signal: controller.signal,
    cleanups,
    refreshers,
    refresh() { for (const update of refreshers) update(); },
    dispose() {
      controller.abort();
      refreshers.clear();
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
  };
}

function mountList(owner, host, options) {
  const { render, fetchPage, onPage, itemKey, name, size = 30, rowHeight = 152, live = true, deferOffscreen = false,
    fitShortList = false } = options;
  const model = createPageWindow();
  const top = el("div");
  const bottom = el("div");
  top.setAttribute("aria-hidden", "true");
  bottom.setAttribute("aria-hidden", "true");
  const rows = el("div");
  rows.setAttribute("role", "list");
  const viewport = box("div", "window", top, rows, bottom);
  viewport.tabIndex = 0;
  viewport.setAttribute("role", "region");
  viewport.setAttribute("aria-label", name);
  const state = el("div", null, "window-state");
  state.setAttribute("role", "status");
  const mounted = new Map();
  let busy = false;
  let needsScan = false;
  let failed;
  let pendingRefresh = false;
  let frame;
  let notice = "";
  const resize = new ResizeObserver(schedule);
  resize.observe(viewport);
  host.replaceChildren(viewport, state);
  viewport.addEventListener("scroll", schedule, { passive: true });
  let visible = !deferOffscreen || typeof IntersectionObserver === "undefined";
  const intersection = visible ? undefined : new IntersectionObserver(([entry]) => {
    if (model.signal.aborted) return;
    visible = entry.isIntersecting;
    if (!visible) return;
    if (pendingRefresh) refresh();
    schedule();
  });
  intersection?.observe(viewport);

  if (live) owner.refreshers.add(refresh);
  owner.cleanups.push(() => {
    model.dispose();
    intersection?.disconnect();
    resize.disconnect();
    viewport.removeEventListener("scroll", schedule);
    cancelAnimationFrame(frame);
    mounted.clear();
    host.replaceChildren();
  });
  schedule();
  return { redraw() {
    for (const [item, row] of mounted) row.replaceChildren(render(item));
    schedule();
  }, viewport };

  function schedule() {
    if (frame != null || model.signal.aborted) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      paint();
    });
  }

  function paint(scrollTop = viewport.scrollTop) {
    if (!visible || !viewport.clientHeight) return;
    if (fitShortList && !model.hasNext && model.end <= 3) viewport.setAttribute("data-fit-list", "");
    else viewport.removeAttribute("data-fit-list");
    const range = model.range(scrollTop, viewport.clientHeight, rowHeight);
    if (range.firstVisible < model.first && range.firstVisible < model.end) {
      model.clear();
      viewport.scrollTop = 0;
      notice = "已返回列表开头。";
      failed = undefined;
      needsScan = false;
      // Let an already dispatched request settle before reading from the new head.
      pendingRefresh = busy;
      if (!busy) void request(null);
      return schedule();
    }
    model.trim(range.first, size);
    const first = Math.max(range.first, model.first);
    const items = model.items(first, range.past);
    const wanted = new Set(items);
    for (const [item, row] of mounted) {
      if (wanted.has(item)) continue;
      resize.unobserve(row);
      row.remove();
      mounted.delete(item);
    }
    let cursorNode = rows.firstChild;
    for (const item of items) {
      let row = mounted.get(item);
      if (!row) {
        row = box("div", "row", render(item));
        row.setAttribute("role", "listitem");
        mounted.set(item, row);
        resize.observe(row);
      }
      if (row !== cursorNode) rows.insertBefore(row, cursorNode);
      cursorNode = row.nextSibling;
    }
    const anchorOffset = model.offset(range.firstVisible, rowHeight);
    let measured = false;
    for (const [index, item] of items.entries()) {
      if (model.measure(first + index, mounted.get(item).getBoundingClientRect().height, rowHeight)) measured = true;
    }
    // CSSOM spacer heights keep offscreen rows in the scroll range under the nonce CSP.
    top.style.height = model.offset(first, rowHeight) + "px";
    bottom.style.height = (model.offset(model.end, rowHeight) - model.offset(range.past, rowHeight)) + "px";
    if (measured) {
      if (scrollTop > 0 && scrollTop === viewport.scrollTop) viewport.scrollTop += model.offset(range.firstVisible, rowHeight) - anchorOffset;
      schedule();
    }
    if (busy) return;
    if (failed) return;
    if (needsScan) {
      state.replaceChildren(button("继续扫描", () => void request(model.nextCursor)));
    } else if (model.hasNext && range.pastVisible + 4 >= model.end) {
      void request(model.nextCursor);
    } else {
      state.textContent = model.end === 0 ? "暂无记录。" : notice;
    }
  }

  function refresh() {
    if (model.signal.aborted) return;
    if (busy || !visible || !viewport.clientHeight) { pendingRefresh = true; return; }
    pendingRefresh = false;
    const anchor = model.refreshAnchor(model.indexAt(viewport.scrollTop, rowHeight));
    void request(anchor?.cursor ?? null, anchor?.first ?? 0);
  }

  async function request(cursor, replaceAt) {
    if (busy || !visible || model.signal.aborted) return;
    busy = true;
    const requestedEnd = model.end;
    failed = undefined;
    needsScan = false;
    if (!model.end) state.replaceChildren(feedback("正在加载…", true));
    else state.replaceChildren();
    try {
      const page = await fetchPage(cursor, model.signal);
      if (model.signal.aborted || model.end !== requestedEnd) return;
      const updates = [{ page, cursor }];
      let anchoredScroll;
      if (replaceAt != null) {
        // Refresh a continuation before repainting if the viewport crosses the
        // page boundary. The old DOM keeps the scroll position during the read.
        let through = replaceAt + page.items.length;
        let next = page.nextCursor;
        const { pastVisible: bottomVisible } = model.range(viewport.scrollTop, viewport.clientHeight, rowHeight);
        while (visible && next !== null && through < bottomVisible && updates.length < 3) {
          const continuation = await fetchPage(next, model.signal);
          if (model.signal.aborted || model.end !== requestedEnd) return;
          updates.push({ page: continuation, cursor: next });
          through += continuation.items.length;
          next = continuation.nextCursor;
          if (!continuation.items.length) break;
        }
        const scrollTop = viewport.scrollTop;
        const index = model.indexAt(scrollTop, rowHeight);
        const withinRow = scrollTop - model.offset(index, rowHeight);
        const [anchor] = model.items(index, index + 1);
        const key = scrollTop > 0 && anchor ? itemKey?.(anchor) : undefined;
        const nextIndex = key == null ? -1 : page.items.findIndex((item) => itemKey(item) === key);
        model.replaceFrom(replaceAt);
        if (nextIndex !== -1) anchoredScroll = { index: replaceAt + nextIndex, withinRow };
      }
      for (const update of updates) model.append(update.page, update.cursor);
      onPage?.(page, cursor === null);
      const last = updates.at(-1).page;
      needsScan = !last.items.length && last.nextCursor !== null;
      const maximum = Math.max(0, model.offset(model.end, rowHeight) - viewport.clientHeight);
      if (anchoredScroll) {
        const { index, withinRow } = anchoredScroll;
        const target = Math.min(model.offset(index, rowHeight) + withinRow, maximum);
        // Lay out the new range before placing the anchor in its measured row.
        paint(target);
        viewport.scrollTop = Math.min(model.offset(index, rowHeight) + withinRow,
          Math.max(0, model.offset(model.end, rowHeight) - viewport.clientHeight));
      } else if (viewport.scrollTop > maximum) viewport.scrollTop = maximum;
    } catch (error) {
      if (model.signal.aborted || model.end !== requestedEnd) return;
      failed = error;
      const reset = cursor !== null && error.message === "400";
      state.replaceChildren(feedback(reset ? "记录已变化，需重新读取。" : "读取失败。"), button(reset ? "返回开头" : "重试", () => {
        if (reset) {
          model.clear();
          viewport.scrollTop = 0;
        }
        void request(reset ? null : cursor, reset ? undefined : replaceAt);
      }));
    } finally {
      busy = false;
      if (!model.signal.aborted) {
        if (pendingRefresh) refresh();
        schedule();
      }
    }
  }
}

function remoteList(owner, host, path, params, options) {
  return mountList(owner, host, {
    ...options,
    fetchPage: (cursor, signal) => read(pageUrl(path, params, cursor, options.size ?? 30), signal),
  });
}

function rawButton(url) {
  if (typeof url !== "string" || !/^\/v1\/view\/raw\/[a-z0-9-]+\/[A-Za-z0-9_.~-]+$/.test(url)) return;
  return button("Raw JSON", (event) => void openRaw(url, event.currentTarget));
}
function clearRaw() {
  rawRequest?.abort();
  rawRequest = undefined;
  rawContent.textContent = "";
  rawContent.hidden = true;
  rawStatus.textContent = "";
  rawStatus.hidden = true;
}
function closeRaw(restoreFocus = true) {
  clearRaw();
  if (drawer.open) drawer.close();
  if (restoreFocus && rawOpener?.isConnected) rawOpener.focus();
  rawOpener = undefined;
}
async function openRaw(url, opener) {
  closeRaw(false);
  const controller = new AbortController();
  rawRequest = controller;
  rawOpener = opener;
  rawStatus.textContent = "正在加载脱敏记录…";
  rawStatus.hidden = false;
  drawer.showModal();
  try {
    const json = await read(url, controller.signal);
    if (rawRequest !== controller) return;
    rawContent.textContent = JSON.stringify(json, null, 2);
    rawContent.hidden = false;
    rawStatus.hidden = true;
  } catch {
    if (rawRequest === controller) rawStatus.textContent = "无法读取原始记录。";
  }
}

function jump(view, ref) {
  if (!ref) return;
  const title = view === "transactions" ? "查看事务" : "查看 Bucket";
  return button(title, () => showView(view, ref));
}
function timelineRow(item) {
  return box("article", "card",
    box("div", "line", box("div", "badges", pill(item.category), pill(item.status), item.role && pill(item.role)), timestamp(item.timestamp)),
    el("h3", label(item.title)),
    el("p", objectName(item.repository, item.objectRef) ?? item.bucketHour, "mono muted"), summary(item.summary),
    item.truncated && typeof item.originalBytes === "number" ? el("p", "正文已截断到 16 KiB，原文 " + item.originalBytes + " 字节。", "muted") : undefined,
    actions(externalLink(item.githubUrl, "前往 GitHub", "github"), jump("transactions", item.transactionRef ?? item.transactionId),
      jump("buckets", item.bucketRef ?? item.bucketHour), rawButton(item.rawUrl)));
}

function inboxRow(item) {
  const deliveries = item.deliveries ?? [];
  const routes = item.routes ?? [];
  const ack = (delivery) => delivery.stale ? "已过期" : delivery.ackedAt || delivery.acknowledged ? "已确认" : "待确认";
  const renderDeliveries = () => deliveries.map((delivery) => box("div", null,
    box("p", "badges", pill(delivery.stale ? "stale" : delivery.acknowledged || delivery.ackedAt ? "acknowledged" : "pending", "ACK " + ack(delivery)), timestamp(delivery.ackedAt)),
    actions(jump("transactions", delivery.transactionRef ?? delivery.transactionId), rawButton(delivery.rawUrl))));
  const renderRoutes = () => routes.map((route) => box("div", null,
    fields([["动作", route.action], ["状态", label(route.status)], ["决策", routeRationale(route.decision)]]), actions(rawButton(route.rawUrl))));
  const route = item.route;
  return box("article", "card",
    box("div", "line", box("div", "badges", pill(item.matchOutcome, label(item.matchOutcome, "待匹配")), pill(item.status)), timestamp(item.timestamp)),
    el("h3", objectName(item.repository, item.objectRef) ?? "Webhook 事件"),
    el("p", [item.event, item.action].filter(Boolean).join(" · "), "mono muted"),
    el("p", [item.updatedAt ? "处理更新 " + dateText(item.updatedAt) : undefined,
      deliveries[0] ? "投递 ACK " + ack(deliveries[0]) + (deliveries[0].ackedAt ? " · " + dateText(deliveries[0].ackedAt) : "") : "暂无投递",
      route ? "路由 " + [route.action, routeRationale(route.decision)].filter(Boolean).join(" · ") : undefined].filter(Boolean).join(" ／ "), "summary"),
    actions(externalLink(item.githubUrl, "前往 GitHub", "github"), jump("transactions", deliveries[0]?.transactionRef ?? deliveries[0]?.transactionId), rawButton(item.rawUrl)),
    deliveries.length ? lazyDisclosure("投递记录 · " + deliveries.length + (item.hasMoreDeliveries ? "+" : ""), renderDeliveries) : undefined,
    routes.length ? lazyDisclosure("路由决定 · " + routes.length + (item.hasMoreRoutes ? "+" : ""), renderRoutes) : undefined);
}

function routeRationale(decision) {
  const route = decision?.route ?? decision;
  const match = route?.matchKind === "matrix" ? "矩阵" : route?.matchKind === "fallback" ? "回退" : route?.matchKind;
  return [match, route?.issueType, route?.issueStage, label(route?.fallbackReason, ""), decision?.description]
    .filter(Boolean).join(" · ") || scalarSummary(decision);
}

function scalarSummary(value) {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (!value || typeof value !== "object") return;
  return Object.entries(value).filter(([, part]) => typeof part === "string" || typeof part === "number" || typeof part === "boolean")
    .slice(0, 6).map(([key, part]) => key + " " + String(part)).join(" · ") || undefined;
}

function makeFeed(owner, config) {
  const content = el("div");
  let list;
  function select(key) {
    if (list?.key === key) return;
    list?.dispose();
    closeRaw(false);
    list = { ...scope(), key };
    remoteList(list, content, config.path, key === "all" && config.omitAll ? {} : { [config.parameter]: key }, config);
  }
  owner.refreshers.add(() => list?.refresh());
  owner.cleanups.push(() => list?.dispose());
  select("all");
  return headingPanel(config.name, filters(config.filters, "all", select, config.filterName), content);
}

function transactionIdentity(item) {
  return box("p", "badges mono muted", el("span", item?.triggerEvent ?? "触发事件未记录"),
    item?.generation == null ? undefined : el("span", "gen " + item.generation),
    item?.shortId ? el("span", "#" + item.shortId) : undefined, timestamp(item?.updatedAt));
}
function queueStatus(item) {
  if (!item || !(item.status === "queued" || item.status?.startsWith("waiting-"))) return;
  const details = [item.queuePosition == null ? null : "排队第 " + item.queuePosition + " 位",
    item.queueBlockReason ? label(item.queueBlockReason) : null].filter(Boolean);
  if (details.length) return el("p", details.join(" · "), "warn");
}
function transactionRow(item, selected, select) {
  const card = box("article", "card phase",
    box("div", "badges", pill(item.status), pill("phase", item.phase || "未记录阶段"),
      pill(item.agentLaunched ? "running" : "historical", item.agentLaunched ? "Agent 已启动" : "Agent 未启动")),
    el("h3", txObject(item) ?? "事务"),
    transactionIdentity(item),
    el("p", [item.terminalName, "消息 " + (item.messageCount ?? 0)].filter(Boolean).join(" · "), "mono muted"),
    queueStatus(item),
    summary(item.waitingReason || item.summary),
    actions(button("查看详情", () => select(item.ref ?? item.transactionId)), externalLink(item.githubUrl, "前往 GitHub", "github"), rawButton(item.rawUrl)));
  if (selected === (item.ref ?? item.transactionId)) card.setAttribute("aria-current", "true");
  return card;
}
function bucketRow(item, selected, select) {
  const card = box("article", "card",
    box("div", "badges", pill(item.lifecycleState)),
    el("h3", item.hour, "mono"),
    el("p", item.ledgerEntryCount !== undefined ? "总账条目 " + item.ledgerEntryCount :
      "台账版本 " + (item.ledgerVersion ?? "—") + " · 已持久化事务 " + (item.persistedTransactionCount ?? 0), "muted"),
    actions(button("查看详情", () => select(item.ref ?? item.hour)), rawButton(item.rawUrl)));
  if (selected === (item.ref ?? item.hour)) card.setAttribute("aria-current", "true");
  return card;
}

function splitView(owner, initial, bucket) {
  const path = bucket ? "buckets" : "transactions";
  const name = views[path];
  const listHost = el("div");
  const detailHost = box("div", "panel stack", feedback(bucket ? "选择一个 Bucket 查看上下文。" : "选择一项事务查看详情。"));
  const listPanel = headingPanel(name);
  let selected;
  let detail;
  let list;
  let listView;
  let filter;
  let moveFocus = false;
  function select(ref, dialogue) {
    if (ref === selected) return;
    closeRaw(false);
    detail?.dispose();
    detail = scope();
    selected = ref;
    listView?.redraw();
    if (dialogue) {
      const chat = el("div", null, "compact");
      detailHost.replaceChildren(el("h2", "频道对话 · " + dialogue.hour),
        el("p", [dialogue.parentChannelId, ...(dialogue.allowedRepos ?? [])].join(" · "), "mono muted"), chat);
      remoteList(detail, chat, "dialogue-buckets/" + encodeURIComponent(ref) + "/transcript", {}, {
        name: "频道对话记录", render: transcriptRow,
      });
    } else if (bucket) showBucket(detail, detailHost, ref);
    else showTransaction(detail, detailHost, ref);
    if (moveFocus) {
      detailHost.tabIndex = -1;
      detailHost.focus({ preventScroll: true });
      if (detailHost.getBoundingClientRect().top >= window.innerHeight) detailHost.scrollIntoView({ block: "start" });
    }
  }
  function load(key) {
    if (key === filter) return;
    filter = key;
    list?.dispose();
    list = scope();
    if (key === "dialogue") {
      listView = remoteList(list, listHost, "dialogue-buckets", {}, { name: "频道对话 Bucket", size: 24, rowHeight: 126,
        render: item => {
          const card = box("article", "card", el("h3", item.hour, "mono"),
            el("p", [item.parentChannelId, ...(item.allowedRepos ?? [])].join(" · "), "mono muted"),
            actions(button("查看频道对话", () => select(item.ref, item))));
          if (selected === item.ref) card.setAttribute("aria-current", "true");
          return card;
        },
      });
    } else {
      listView = remoteList(list, listHost, path, bucket ? {} : { status: key }, {
        size: bucket ? 24 : 30, rowHeight: bucket ? 126 : 172, name, fitShortList: !bucket,
        render: item => (bucket ? bucketRow : transactionRow)(item, selected, select),
      });
    }
  }
  owner.refreshers.add(() => { list?.refresh(); detail?.refresh(); });
  owner.cleanups.push(() => { list?.dispose(); detail?.dispose(); });
  if (bucket) listPanel.append(filters([["all", "控制面总账与历史会话"], ["dialogue", "频道对话 Bucket"]], "all", load, "Bucket 类型"));
  else listPanel.append(filters([["all", "全部"], ...["active", "running", "queued", "waiting", "waiting-approval", "waiting-external", "waiting-human", "completed", "cancelled"].map((key) => [key, label(key)])], "all", load, "事务状态"));
  listPanel.append(listHost);
  load("all");
  if (initial) select(initial);
  moveFocus = true;
  return box("div", "split", listPanel, detailHost);
}

function messageRow(item) {
  const discord = externalLink(item.discordUrl, "前往 Discord 消息", "discord");
  return box("article", "card",
    box("div", "line", box("div", "badges", pill(item.kind), item.status ? pill(item.status) : undefined), timestamp(item.timestamp)),
    summary(item.messageSummary),
    fields([...(discord ? [] : [["频道", item.channelId], ["消息", item.messageId], ["线程", item.threadId]]), ["角色", item.role], ["阶段", item.phase]]),
    actions(discord, rawButton(item.rawUrl)));
}
function contextRow(item) {
  const data = item.content ?? {};
  const discord = item.kind === "effect" ? externalLink(item.discordUrl ?? data.discordUrl, "前往 Discord 消息", "discord") : undefined;
  const receipt = data.receipt ?? {};
  const event = item.kind === "delivery" ? data.payload : item.kind === "route" ? data : undefined;
  const info = {
    approval: [["审批号", data.approvalId], ["范围", data.scope], ["审批组", data.approverGroup],
      ["状态", data.invalidated ? "已失效" : data.consumedAt ? "已消费" : data.receipt ? "已答复" : "等待审批"]],
    approvalAudit: [["审批号", data.approvalId], ["结果", data.outcome],
      ["决定", typeof data.reply === "string" ? data.reply : data.reply?.decision], ["证据", scalarSummary(data.evidence)]],
    callback: [["角色", data.role], ["阶段", receipt.phase], ["状态", receipt.status && label(receipt.status)]],
    delivery: [["事件", event?.pointer?.event ?? event?.name], ["动作", event?.pointer?.action ?? event?.action],
      ["ACK", data.stale ? "已过期" : data.receipt ? "已确认" : "待确认"]],
    effect: [["操作", label(data.kind, "")], ["目标", data.target], ["状态", data.receipt ? "已有回执" : "等待回执"],
      ...(discord ? [] : [["频道", data.channelId], ["消息", data.messageId], ["线程", data.threadId]])],
    eventCallback: [["请求", data.requestId], ["回执", scalarSummary(data.receipt)]],
    recovery: [["事务版本", data.version], ["工作代次", data.generation], ["证据", scalarSummary(data.evidence)]],
    route: [["事件", data.pointer?.event], ["动作", data.decision?.action], ["决策", routeRationale(data.decision)]],
    subscription: [["对象", txObject(data)], ["状态", label(data.state)], ["事件", Array.isArray(data.eventActions) ?
      data.eventActions.map((filter) => filter?.event).filter(Boolean).join(" · ") : undefined]],
  };
  return box("article", "card", box("div", "line", pill(item.kind), timestamp(item.timestamp)),
    event ? el("p", objectName(event.ref?.repository?.fullName ?? event.pointer?.repository?.fullName, event.ref?.object ?? event.pointer?.object), "mono muted") : undefined,
    summary(data.question ?? receipt.summary ?? data.messageSummary ?? data.decision?.description ?? scalarSummary(data.history)),
    fields(Object.hasOwn(info, item.kind) ? info[item.kind] : []), actions(discord, rawButton(item.rawUrl)));
}

function readableEntryText(item) {
  if (item.entryKind === "discord.bucket-entry" && typeof item.content?.data?.text === "string") return item.content.data.text;
  const record = item.message ?? item.model?.[0] ?? item.content?.message ?? item.content?.model?.[0] ?? item.content ?? item;
  const text = record.text ?? record.stdout ?? record.toolResult ?? record.content;
  if (typeof text === "string") return text.slice(0, 6000);
  if (!Array.isArray(text)) return;
  return text.map((part) => {
    if (typeof part?.text === "string") return part.text.slice(0, 6000);
    if (part?.name) return [part.name, scalarSummary(part.arguments ?? part.input)].filter(Boolean).join(" · ");
    return part?.type;
  }).filter(Boolean).join("\n").slice(0, 6000);
}
function dataTable(headers, rows) {
  return box("div", "table-wrap", box("table", null,
    box("thead", null, box("tr", null, ...headers.map((text) => el("th", text)))),
    box("tbody", null, ...rows.map((cells) => box("tr", null, ...cells.map((value) =>
      box("td", null, value?.nodeType === 1 ? value : el("span", value ?? "—"))))))));
}
function bucketDocument(item) {
  const content = item.content;
  if (!content || typeof content !== "object" || Array.isArray(content) || content.truncated === true) return;
  if (Array.isArray(content.entries) && Object.hasOwn(content, "version")) {
    return lazyDisclosure("展开台账 · " + content.entries.length + " 项", () => [fields([["台账版本", content.version]]),
      content.entries.length ? dataTable(["对象", "Phase", "状态", "等待原因", "摘要"], content.entries.map((entry) => [
        txObject(entry ?? {}) ?? entry?.transactionId, entry?.phase, label(entry?.status), entry?.waitingReason ?? entry?.waiting_reason, entry?.summary,
      ])) : feedback("台账为空。")]);
  }
  const keys = { id: "会话 ID", mode: "模式" };
  const values = Object.entries(content).filter(([, value]) => value === null || ["string", "number", "boolean"].includes(typeof value));
  if (values.length) return lazyDisclosure("展开文档", () => [fields(values.map(([key, value]) =>
    [Object.hasOwn(keys, key) ? keys[key] : key, value === null ? "—" : String(value)]))]);
}
function transcriptRow(item) {
  const names = item.toolNames ?? [];
  const kind = item.entryKind ?? item.kind;
  const recordText = readableEntryText(item);
  const document = item.kind === "document";
  const structured = document ? bucketDocument(item) : undefined;
  const tool = names.length > 0 || item.role === "toolResult" || item.role === "tool" || kind === "toolResult";
  const longText = (recordText?.length ?? 0) > 600;
  const title = document ? (item.preview ?? "文档修订") : item.preview ?? (names.length ? names.join(" · ") : label(kind, "对话记录"));
  return box("article", "card",
    box("div", "line", box("div", "badges", pill(item.role ?? (document ? "document" : kind)), item.role && kind ? pill(kind) : undefined), timestamp(item.timestamp)),
    !tool && !document && recordText && !longText ? el("p", recordText, "reading-text") : summary(title),
    document ? fields([["提交序号", item.seq], ["版本", item.documentVersion], ["修订类型", item.revisionKind]]) : undefined,
    item.truncated && typeof item.originalBytes === "number" ? el("p", "正文已截断到 16 KiB，原文 " + item.originalBytes + " 字节。", "muted") : undefined,
    actions(rawButton(item.rawUrl)),
    structured ?? (tool || longText || (document && recordText && recordText !== item.preview) ? disclosure(tool ? "工具详情" : "展开正文",
      fields([["工具", names.length ? names.join(" · ") : undefined]]),
      recordText ? el("pre", recordText) : el("p", "完整记录可通过 Raw JSON 查看。", "muted")) : undefined));
}

function showTransaction(owner, host, ref) {
  const path = "transactions/" + encodeURIComponent(ref);
  const headline = el("div");
  const overviewStatus = el("div");
  const tabBar = el("div");
  const tabContent = el("div", null, "stack compact");
  const tabs = [["worker", "Worker 对话"], ["sent", "发出消息"], ["context", "Phase 与回执时间线"]];
  const controls = new Map(tabs.map(([key, text]) => [key, button(text, () => selectTab(key))]));
  const tabControls = box("div", "filters", ...controls.values());
  tabControls.setAttribute("role", "group");
  tabControls.setAttribute("aria-label", "事务详情视图");
  let subview;
  let sessionRef;
  let page;
  let currentTab;
  let messageBatch;
  let headlineBatch;
  let sentStatus;
  host.replaceChildren(headline, overviewStatus, tabBar, tabContent);

  function renderHeadline(overview) {
    const tx = overview.transaction;
    const agent = overview.agentStatus;
    const links = overview.links;
    const workspace = links?.workspace ?? tx?.workspace;
    const terminal = links?.terminal ?? agent?.terminal ?? tx?.terminal;
    const terminalName = links?.terminalName ?? agent?.terminalName ?? tx?.terminalName;
    const launched = agent?.launched ?? tx?.agentLaunched;
    const workspaceArg = typeof workspace === "string" && workspace.startsWith("/") ? shellArgument(workspace) : undefined;
    const attachCandidate = links && Object.hasOwn(links, "attachCommand") ? links.attachCommand : terminal ? "hc attach " + terminal : undefined;
    const attach = typeof attachCandidate === "string" && attachCandidate.length <= 138 &&
      /^hc attach [A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)?/.exec(attachCandidate)?.[0] === attachCandidate ? attachCandidate : undefined;
    const scene = actions(externalLink(links?.githubUrl ?? overview.githubUrl ?? tx?.githubUrl, "前往 GitHub", "github"),
      externalLink(links?.discordUrl, "前往 Discord", "discord"), copyButton("复制 hc attach", attach),
      copyButton("复制工作区路径", workspaceArg ? workspace : undefined),
      copyButton("复制 cd 命令", workspaceArg ? "cd " + workspaceArg : undefined), rawButton(overview.rawUrl));
    if (scene) scene.className += " scene-actions";
    const waiting = ["waiting", "waiting-human", "waiting-approval", "waiting-external"].includes(tx?.status);
    const sessions = overview.sessions ?? [];
    const sessionTable = sessions.length ? dataTable(["代次", "角色", "Pi 会话", "会话 ID", "终端", "启动时间", "关闭时间", "关闭原因"],
      sessions.map((session) => [session.generation, session.role, session.piSession, session.sessionId,
        [session.terminal, session.terminalName !== session.terminal && session.terminalName].filter(Boolean).join(" · "),
        dateText(session.startedAt), dateText(session.closedAt), session.closeReason])) : undefined;
    if (sessionTable) {
      sessionTable.tabIndex = 0;
      sessionTable.setAttribute("role", "region");
      sessionTable.setAttribute("aria-label", "会话历史");
    }
    headline.replaceChildren(box("article", "card phase stack",
      el("h2", txObject(tx) ?? "事务详情"),
      transactionIdentity(tx),
      box("div", "badges", pill(tx?.status), pill("phase", tx?.phase || "未记录阶段"),
        pill(launched ? "running" : "historical", launched ? "Agent 已启动" : "Agent 未启动")),
      waiting && tx?.waitingReason ? el("p", "等待原因 · " + tx.waitingReason, "warn waiting-reason") : undefined,
      queueStatus(tx),
      scene ? group("前往处理现场", scene) : undefined,
      fields([["工作区", workspace], ["终端", terminalName ?? terminal]]),
      (tx?.hcState != null || tx?.hcObservedAt != null || tx?.lastProgressAt != null || tx?.stalledSince != null) ? group("Herdr 状态",
        fields([["终端状态", tx.hcState], ["回合状态", tx.hcStatus], ["回合", tx.hcTurn], ["运行子终端", tx.hcActiveChildren],
          ["结束子终端", tx.hcFinishedChildren], ["观测时间", dateText(tx.hcObservedAt)], ["最近进展", dateText(tx.lastProgressAt)],
          ["停滞起点", dateText(tx.stalledSince)], ["停滞原因", tx.stallReason ? label(tx.stallReason) : null]])) : undefined,
      sessionTable ? group("会话历史", sessionTable) : undefined,
      tx?.summary ? el("p", tx.summary, "reading-text") : undefined,
      overview.latestWorkerSummary ? group("Agent 最新进展", el("p", overview.latestWorkerSummary, "reading-text")) : undefined));
  }
  function updateSentStatus() {
    sentStatus.textContent = page.sentMessagesHasMore ? "显示最近 100 条消息和回执。更早的记录在 Phase 与回执时间线中。" : "";
  }
  function mountWorker(tab) {
    const picker = el("div");
    const conversation = el("div");
    tabContent.replaceChildren(picker, conversation);
    let list;
    tab.refreshers.add(() => list?.refresh());
    tab.cleanups.push(() => list?.dispose());
    function selectSession(next) {
      list?.dispose();
      list = scope();
      sessionRef = next;
      mountList(list, conversation, {
        name: "Worker 对话", render: transcriptRow, deferOffscreen: true,
        async fetchPage(cursor, signal) {
          const result = await read(pageUrl(path + "/transcript", next ? { sessionId: next } : {}, cursor, 30), signal);
          return { ...result, items: result.items.filter((item) => item.type !== "session" && item.kind !== "session") };
        },
        onPage(result, head) {
          if (!head) return;
          const select = el("select");
          const current = el("option", "当前会话");
          current.value = "";
          select.append(current, ...(result.sessions ?? []).map((session) => {
            const option = el("option", (dateText(session.timestamp) ?? "历史会话") + " · " + session.id);
            option.value = session.ref;
            return option;
          }));
          select.value = sessionRef ?? "";
          select.addEventListener("change", () => { closeRaw(false); selectSession(select.value || undefined); });
          picker.replaceChildren(box("label", "select-line", el("span", "Worker 会话"), select));
        },
      });
    }
    selectSession(sessionRef);
  }
  function selectTab(key) {
    if (currentTab === key) return;
    currentTab = key;
    closeRaw(false);
    subview?.dispose();
    subview = scope();
    for (const [tab, control] of controls) control.setAttribute("aria-pressed", String(tab === key));
    if (key === "sent") {
      sentStatus = el("p", null, "muted");
      const sent = el("div");
      tabContent.replaceChildren(sentStatus, sent);
      updateSentStatus();
      // The overview already bounds the message batch. Replace it atomically on SSE
      // so prepended messages cannot shift just one fetched page out of sync.
      mountList(subview, sent, { name: "发出消息", rowHeight: 178, render: messageRow,
        itemKey: (item) => item.rawUrl ?? (item.id == null ? null : item.kind + "\0" + item.id),
        fetchPage: async () => ({ items: page.sentMessages ?? [], nextCursor: null }),
      });
    } else if (key === "worker") {
      mountWorker(subview);
    } else {
      remoteList(subview, tabContent, path + "/context", {}, {
        name: "Phase 与回执时间线", render: contextRow, rowHeight: 158, deferOffscreen: true,
      });
    }
  }
  mountOverview(owner, path + "/overview", overviewStatus, "无法读取事务详情。", (overview) => {
    page = overview;
    const { sentMessages, sentMessagesHasMore, ...header } = overview;
    const nextHeadline = JSON.stringify(header);
    if (headlineBatch !== nextHeadline) {
      renderHeadline(overview);
      headlineBatch = nextHeadline;
    }
    const count = "发出消息 (" + (sentMessages?.length ?? 0) + (sentMessagesHasMore ? "+" : "") + ")";
    if (controls.get("sent").textContent !== count) controls.get("sent").textContent = count;
    const nextBatch = JSON.stringify(sentMessages ?? []);
    if (currentTab === "sent") {
      updateSentStatus();
      if (messageBatch !== nextBatch) subview.refresh();
    }
    messageBatch = nextBatch;
    if (!currentTab) {
      tabBar.append(tabControls);
      selectTab((page.agentStatus?.launched ?? page.transaction?.agentLaunched) ? "worker" : "sent");
    }
  });
  owner.refreshers.add(() => { if (currentTab !== "sent") subview?.refresh(); });
  owner.cleanups.push(() => subview?.dispose());
}

function documentBody(content) {
  if (Array.isArray(content)) {
    if (!content.length) return el("span", "空列表", "muted");
    return box("ul", null, ...content.map((value) => box("li", null, documentBody(value))));
  }
  if (content && typeof content === "object") {
    const entries = Object.entries(content);
    if (!entries.length) return el("span", "空文档", "muted");
    const names = { id: "会话 ID", mode: "模式", version: "版本" };
    return box("dl", null, ...entries.flatMap(([key, value]) => [el("dt", Object.hasOwn(names, key) ? names[key] : key),
      box("dd", "document-field", documentBody(value))]));
  }
  return el("span", content ?? "—", "reading-text");
}
function ledgerTable(entries) {
  const table = dataTable(["对象", "Phase", "状态", "等待原因", "摘要", "事务详情"], entries.map((entry) => [
    box("div", "stack", el("span", txObject(entry) ?? "事务"), externalLink(entry?.githubUrl, "前往 GitHub", "github")),
    entry?.phase, pill(entry?.status), entry?.waitingReason ?? entry?.waiting_reason, entry?.summary,
    actions(jump("transactions", entry?.ref ?? entry?.transactionId), rawButton(entry?.rawUrl)),
  ]));
  table.className += " bucket-ledger";
  table.tabIndex = 0;
  table.setAttribute("role", "region");
  table.setAttribute("aria-label", "本周期台账");
  return table;
}
function docCard(doc) {
  const content = doc.content;
  const body = content == null ? undefined : box("div", "document-body",
    content.truncated === true && typeof content.bytes === "number" ? feedback("文档超过预览大小上限。") : documentBody(content));
  if (body) body.tabIndex = 0;
  return box("article", "card stack", el("h4", doc.kind ?? "持久化文档"),
    summary(doc.summary), body, fields([["作用域", doc.scope], ["键", doc.key], ["修订", doc.revision], ["更新时间", dateText(doc.updatedAt)]]),
    actions(rawButton(doc.rawUrl)));
}
function bucketOverview(page, header, ledger, docs) {
  const { bucket, persistedLedger, startupDocuments = [], contextStats } = page;
  const entries = persistedLedger?.entries ?? [];
  header.replaceChildren(box("article", "card stack", box("div", "line", el("h2", "Bucket · " + bucket?.hour), pill(bucket?.lifecycleState)),
    box("div", "line", el("p", ["总账条目 " + (bucket?.ledgerEntryCount ?? 0),
      ...(bucket?.conversationId !== null || persistedLedger ? ["台账版本 " + (persistedLedger?.version ?? bucket?.ledgerVersion ?? "—"),
        "台账条目 " + (persistedLedger?.entryCount ?? entries.length), "对话记录 " + (contextStats?.entryCount ?? "—"), "文档 " + (contextStats?.documentCount ?? startupDocuments.length)] : [])]
      .join(" · "), "muted"), actions(rawButton(bucket?.rawUrl)))));
  const priorTable = ledger.firstElementChild;
  const table = entries.length ? ledgerTable(entries) : undefined;
  ledger.replaceChildren(table ?? feedback(persistedLedger ? "台账为空。" : "暂无持久化台账。"),
    ...[persistedLedger?.hasMore ? feedback("界面显示前 100 项。") : undefined, actions(rawButton(persistedLedger?.rawUrl))].filter(Boolean));
  if (table && priorTable) {
    table.scrollTop = priorTable.scrollTop;
    table.scrollLeft = priorTable.scrollLeft;
  }
  docs.replaceChildren(...(startupDocuments.length ? startupDocuments.map(docCard) : [feedback("暂无启动文档。")]));
}
function mountOverview(owner, path, status, errorText, render) {
  let loading = false;
  let pendingRefresh = false;
  async function update() {
    if (owner.signal.aborted) return;
    if (loading) { pendingRefresh = true; return; }
    loading = true;
    try {
      const page = await read(api + path, owner.signal);
      if (owner.signal.aborted) return;
      status.replaceChildren();
      render(page);
    } catch {
      if (!owner.signal.aborted) status.replaceChildren(feedback(errorText), button("重试", update));
    } finally {
      loading = false;
      if (pendingRefresh) {
        pendingRefresh = false;
        void update();
      }
    }
  }
  owner.refreshers.add(update);
  status.replaceChildren(feedback("正在加载…", true));
  void update();
}
function showBucket(owner, host, ref) {
  const path = "buckets/" + encodeURIComponent(ref);
  const header = box("div", null, el("h2", "Bucket 详情"));
  const status = el("div");
  const ledger = el("div", null, "stack");
  const entries = el("div", null, "compact");
  const conversation = el("div", null, "compact");
  const docs = el("div", null, "stack");
  const chatName = "本周期 Agent 聊天记录";
  let batch;
  const legacy = box("div", "stack", group("本周期台账", ledger),
    box("div", "bucket-content", group(chatName, conversation), group("启动与持久化文档", docs)));
  const ledgerName = "本小时控制面总账";
  const hourly = group(ledgerName, entries);
  hourly.hidden = true;
  host.replaceChildren(header, status, legacy, hourly);
  let ledgerMounted = false;
  mountOverview(owner, path + "/overview", status, "无法读取 Bucket。", (page) => {
    const next = JSON.stringify(page);
    if (batch === next) return;
    bucketOverview(page, header, ledger, docs);
    legacy.hidden = page.bucket?.conversationId === null && !page.persistedLedger && !page.startupDocuments?.length;
    hourly.hidden = !page.bucket?.ledgerEntryCount;
    if (!hourly.hidden && !ledgerMounted) {
      ledgerMounted = true;
      remoteList(owner, entries, path + "/ledger", {}, { name: ledgerName, size: 20, render: timelineRow });
    }
    batch = next;
  });
  remoteList(owner, conversation, path + "/transcript", {}, { name: chatName, render: transcriptRow });
}

function workLabel(item) {
  return [item.repository, item.target].filter(Boolean).join(" · ") || "未命名工作";
}
function workShortId(item) {
  return typeof item.workId === "string" ? item.workId.slice(0, 12) : "—";
}
function workRow(item, selected, select) {
  const effects = item.effectCounts ?? { open: 0, unknown: 0, receipt: 0 };
  const card = box("article", "card phase",
    box("div", "badges", pill(item.lifecycle), item.disposition ? pill(item.disposition) : undefined,
      item.gateCount ? pill("attention", "门禁 " + item.gateCount) : undefined),
    el("h3", workLabel(item), "mono"),
    el("p", "work " + workShortId(item) + " · 任务 " + (item.taskCount ?? 0) + " · 子会话记录 " + (item.childEntries ?? 0), "mono muted"),
    el("p", "效果 未收敛 " + effects.open + " · 未知 " + effects.unknown + " · 回执 " + effects.receipt, "summary"),
    actions(button("查看详情", () => select(item.ref ?? item.workId))));
  if (selected === (item.ref ?? item.workId)) card.setAttribute("aria-current", "true");
  return card;
}
function gateTable(gates) {
  return dataTable(["门禁", "入口", "任务", "载荷哈希", "目标 SHA", "等待对象"], gates.map((gate) => [
    gate.gateId ? gate.gateId.slice(0, 12) : "task-" + gate.taskId,
    label(gate.entry, gate.taskKind) + " · " + gate.taskKind,
    gate.taskId,
    gate.payloadHash ? gate.payloadHash.slice(0, 12) : "—",
    gate.expectedSha ?? "—",
    (gate.waitingOn ?? []).join(", ") || "—",
  ]));
}
function taskTable(tasks) {
  return dataTable(["任务", "类型", "状态", "等待对象", "后台", "中止标记", "开始", "结束"], tasks.map((task) => [
    task.taskId, task.kind, pill(task.status), (task.waitingOn ?? []).join(", ") || "—",
    task.background ? "是" : "否", task.abortRequested ? "是" : "否",
    dateText(task.startedAt) ?? "—", dateText(task.endedAt) ?? "—",
  ]));
}
function effectTable(effects) {
  return dataTable(["效果", "结算", "意图", "载荷摘要", "回执"], effects.map((effect) => [
    effect.effectId, pill(effect.settlement), label(effect.intent), effect.payloadSummary ?? "—", effect.remoteReceipt ?? "未收回执",
  ]));
}
function v2Overview(snapshot) {
  const v2 = snapshot?.v2;
  if (!v2) return feedback("正在读取 WorkIndex 投影…", true);
  const counts = v2.counts;
  const header = el("p", "Works " + counts.works + " · 活跃 " + counts.active + " · 等待门禁 " + counts.waitingGate +
    " · 等待时间 " + counts.waitingTime + " · 完成 " + counts.done + " · 停止 " + counts.stopped + " · 交接 " + counts.handedOff +
    " · 效果 未收敛 " + counts.effects.open + " / 未知 " + counts.effects.unknown + " / 回执 " + counts.effects.receipt, "muted");
  const gates = v2.gates.length ? gateTable(v2.gates) : feedback("没有挂起的门禁。");
  const works = v2.works.length ? dataTable(["工作", "状态", "效果 未收敛/未知/回执", "子会话记录"], v2.works.map((work) => [
    button(workShortId(work), () => showView("works", work.ref)),
    pill(work.lifecycle), (work.effectCounts.open + " / " + work.effectCounts.unknown + " / " + work.effectCounts.receipt),
    String(work.childEntries ?? 0),
  ])) : feedback("没有已提交的工作。");
  return box("div", "stack", header, group("挂起门禁", gates), group("已提交工作", works));
}
function showWorkDetail(owner, host, ref) {
  const path = "works/" + encodeURIComponent(ref);
  const status = el("div");
  const gates = el("div", null, "stack");
  const tasks = el("div", null, "stack");
  const effects = el("div", null, "stack");
  const chat = el("div", null, "stack");
  host.replaceChildren(box("div", "stack", status, gates, tasks, effects, group("子会话记录", chat)));
  mountOverview(owner, path + "/overview", status, "无法读取工作投影。", (page) => {
    const work = page.work;
    status.replaceChildren(
      el("h2", workLabel(work), "mono"),
      box("div", "badges", pill(work.lifecycle), work.disposition ? pill(work.disposition) : undefined,
        el("span", "work " + workShortId(work), "mono muted")),
      fields([
        ["仓库", work.repository], ["目标", work.target], ["终态处置", work.disposition],
        ["Discord 范围", work.discordScopeId], ["Anchor 任务", work.anchorTaskId], ["子会话", work.childConversationId],
        ["子会话记录", work.childEntries + " 条" + (work.lastEntryId == null ? "" : " · 最新 " + work.lastEntryId)],
        ["在途提交", work.liveSubmissions], ["门禁", String(work.gateCount)], ["效果", String(work.effectCount)],
      ]),
    );
    gates.replaceChildren(group("挂起门禁", page.gates.length ? gateTable(page.gates) : feedback("该工作没有挂起的门禁。")));
    tasks.replaceChildren(group("Pi 任务图", page.tasks.length ? taskTable(page.tasks) : feedback("没有该工作的任务记录。")));
    effects.replaceChildren(group("Effects", page.effects.length ? effectTable(page.effects) : feedback("该工作没有外部写入效果。")));
  });
  remoteList(owner, chat, path + "/transcript", {}, { name: "子会话记录", size: 30, render: transcriptRow });
}
function showWorks(owner, initial) {
  const listHost = el("div");
  const effectsHost = el("div", null, "stack");
  const detailHost = box("div", "panel stack", feedback("选择一项工作查看已提交投影。"));
  const listPanel = headingPanel(views.works);
  let selected;
  let detail;
  let list;
  let filter;
  function select(ref) {
    if (ref === selected) return;
    closeRaw(false);
    detail?.dispose();
    detail = scope();
    selected = ref;
    showWorkDetail(detail, detailHost, ref);
  }
  function load(key) {
    if (key === filter) return;
    filter = key;
    list?.dispose();
    list = scope();
    remoteList(list, listHost, "works", { filter: key },
      { name: views.works, size: 24, rowHeight: 168, render: (item) => workRow(item, selected, select) });
  }
  function effectsPanel(snapshot) {
    const items = snapshot?.v2?.effects ?? [];
    effectsHost.replaceChildren(group("已提交 Effects · " + items.length + " 项",
      items.length ? effectTable(items) : feedback("没有已提交的外部写入效果。")));
  }
  effectsPanel(latestSnapshot);
  owner.refreshers.add(() => { list?.refresh(); detail?.refresh(); effectsPanel(latestSnapshot); });
  owner.cleanups.push(() => { list?.dispose(); detail?.dispose(); });
  listPanel.append(filters([["all", "全部"], ["active", "进行中"], ["waiting-gate", "等待门禁"], ["waiting-time", "等待时间"],
    ["done", "完成"], ["stopped", "已停止"], ["handed_off", "已交接"]], "all", load, "工作状态"));
  listPanel.append(listHost);
  listPanel.append(effectsHost);
  load("all");
  if (initial) select(initial);
  return box("div", "split", listPanel, detailHost);
}

const navigators = Object.entries(views).map(([key, name]) => [key, button(name, () => showView(key))]);
nav.append(...navigators.map(([, node]) => node));
function showView(key, ref) {
  if (expired || (active?.key === key && !ref)) return;
  closeRaw(false);
  active?.dispose();
  const owner = { ...scope(), key };
  active = owner;
  for (const [value, node] of navigators) {
    if (value === key) node.setAttribute("aria-current", "page");
    else node.removeAttribute("aria-current");
  }
  if (key === "timeline") {
    const ledger = box("div", "stack", activeLedger(latestSnapshot));
    const slots = box("div", null, slotHolders(latestSnapshot));
    owner.refreshers.add(() => {
      ledger.replaceChildren(activeLedger(latestSnapshot));
      slots.replaceChildren(...[slotHolders(latestSnapshot)].filter(Boolean));
    });
    const worksPanel = box("div", "stack", v2Overview(latestSnapshot));
    owner.refreshers.add(() => worksPanel.replaceChildren(v2Overview(latestSnapshot)));
    outlet.replaceChildren(box("div", "stack", slots, headingPanel("Active Ledger", ledger),
      headingPanel("WorkIndex 投影", worksPanel),
      makeFeed(owner, { path: key, parameter: "types", omitAll: true, name: views[key], render: timelineRow,
        filters: [["all", "全部"], ...["inbox", "delivery", "transaction", "message", "bucket", "ledger"].map((value) => [value, label(value)])], filterName: "时间线分类" })));
  } else if (key === "works") {
    outlet.replaceChildren(showWorks(owner, ref));
  } else if (key === "inbox") {
    outlet.replaceChildren(makeFeed(owner, { path: key, parameter: "filter", name: views[key], render: inboxRow, rowHeight: 198,
      filters: [["all", "全部"], ...["subscribed", "unsubscribed", "delivered", "attention"].map((value) => [value, label(value)])], filterName: "收件匹配状态" }));
  } else {
    outlet.replaceChildren(splitView(owner, ref, key === "buckets"));
  }
}

function slotHolders(snapshot) {
  const holders = snapshot?.slots?.holders ?? [];
  if (!holders.length) return;
  return headingPanel("槽位占用", dataTable(["事务", "Phase", "终端", "状态", "租约到期"], holders.map((holder) => [
    button(holder.transactionId?.slice(0, 12) ?? "查看事务", () => showView("transactions", holder.ref ?? holder.transactionId)),
    holder.phase, holder.terminal, box("div", "badges", pill(holder.status),
      holder.hcStatus ? el("span", holder.hcStatus) : undefined, holder.stalledSince != null ? pill("attention", "停滞") : undefined),
    dateText(holder.leaseUntil),
  ])));
}

function activeLedger(snapshot) {
  const ledger = snapshot?.ledger;
  if (!ledger) return feedback("正在读取实时台账…", true);
  const transactions = new Map((snapshot.transactions ?? []).filter((item) => item.ref).map((item) => [item.ref, item]));
  return box("div", "stack", el("p", "台账版本 " + ledger.version + " · " + ledger.entries.length + " 项", "muted"),
    ledger.entries.length ? dataTable(["对象", "Phase", "状态", "等待原因", "摘要"], ledger.entries.map((entry) => {
      const transaction = transactions.get(entry.ref);
      const name = txObject(entry) ?? txObject(transaction) ?? "事务详情";
      const object = entry.ref ? el("a", name) : name;
      if (entry.ref) {
        object.href = "#active-view";
        object.addEventListener("click", (event) => {
          event.preventDefault();
          showView("transactions", entry.ref);
        });
      }
      const objectCell = box("div", "stack", entry.ref ? object : el("span", object),
        externalLink(entry.githubUrl ?? transaction?.githubUrl, "前往 GitHub", "github"));
      return [objectCell, entry.phase, pill(entry.status), entry.waitingReason ?? entry.waiting_reason, entry.summary];
    })) : feedback("暂无活跃事务。"));
}

function connection(value, tone = "neutral") {
  connectionBadge.textContent = value;
  connectionBadge.className = "pill " + tone;
}
function updateCounters(snapshot) {
  const inbox = snapshot.inboxCounts;
  const tx = snapshot.transactionCounts;
  const cursor = snapshot.cursor;
  const count = (value) => value ?? "—";
  byId("stat-relay").textContent = "持久化 " + count(cursor.persisted) + " · 已确认 " + count(cursor.acknowledged);
  byId("stat-inbox").textContent = "已订阅 " + count(inbox.subscribed) + " · 无人订阅 " + count(inbox.unsubscribed) + " · 已投递 " + count(inbox.delivered) + " · 需关注 " + count(inbox.attention);
  byId("stat-tx").textContent = "运行 " + count(tx.running) + " · 排队 " + count(tx.queued) + " · 等待 " + count((tx.waitingApproval ?? 0) + (tx.waitingHuman ?? 0) + (tx.waitingExternal ?? 0)) + " · 完成 " + count(tx.completed) + " · 取消 " + count(tx.cancelled);
  const slots = snapshot.slots;
  byId("slots-overview").hidden = !slots;
  if (slots) byId("stat-slots").replaceChildren(el("span", slots.used + " / " + slots.limit),
    ...[slots.stalledCount > 0 ? pill("attention", "停滞 " + slots.stalledCount) : undefined].filter(Boolean));
  byId("stat-hour").textContent = snapshot.currentHour;
}
function connect(cursor) {
  const current = new EventSource(api + "events?cursor=" + encodeURIComponent(cursor));
  stream = current;
  current.onopen = () => { if (stream === current) connection("实时连接", "good"); };
  current.onerror = () => {
    if (stream !== current) return;
    connection("正在重连", "warn");
    if (current.readyState === EventSource.CLOSED) {
      current.close();
      stream = undefined;
      retrySnapshot();
    }
  };
  current.addEventListener("changed", () => { if (stream === current) scheduleRefresh(); });
  current.addEventListener("resync", () => {
    if (stream !== current) return;
    current.close();
    stream = undefined;
    connection("正在恢复游标", "warn");
    void refreshSnapshot();
  });
  current.addEventListener("auth_expired", () => { if (stream === current) endSession(); });
}
function scheduleRefresh() {
  if (refreshTimer != null) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void refreshSnapshot();
  }, 250);
}
function retrySnapshot() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(refreshSnapshot, 2000);
}
async function refreshSnapshot() {
  if (expired) return;
  if (snapshotRequest) { refreshQueued = true; return; }
  clearTimeout(reconnectTimer);
  const controller = new AbortController();
  snapshotRequest = controller;
  try {
    const snapshot = await read(api + "snapshot", controller.signal);
    if (controller.signal.aborted) return;
    latestSnapshot = snapshot;
    updateCounters(snapshot);
    if (!stream && !refreshQueued) connect(snapshot.streamCursor);
    if (stream?.readyState === EventSource.OPEN) connection("实时连接", "good");
    if (active) active.refresh();
    else showView("timeline");
  } catch {
    if (!expired) {
      connection("状态读取失败，正在重试", "bad");
      retrySnapshot();
      if (!active) showView("timeline");
    }
  } finally {
    snapshotRequest = undefined;
    if (refreshQueued) {
      refreshQueued = false;
      scheduleRefresh();
    }
  }
}
function endSession() {
  expired = true;
  stream?.close();
  stream = undefined;
  snapshotRequest?.abort();
  clearTimeout(refreshTimer);
  clearTimeout(reconnectTimer);
  refreshQueued = false;
  closeRaw(false);
  active?.dispose();
  active = undefined;
  latestSnapshot = undefined;
  outlet.replaceChildren();
  byId("layout").hidden = true;
  byId("stats").hidden = true;
  if (logout) logout.hidden = true;
  connection("会话已结束");
  const signIn = byId("sign-in");
  signIn.hidden = false;
  signIn.querySelector("a").focus();
}

byId("close-detail").addEventListener("click", () => closeRaw());
drawer.addEventListener("cancel", (event) => { event.preventDefault(); closeRaw(); });
logout?.addEventListener("click", async () => {
  logout.disabled = true;
  try {
    const response = await fetch("/v1/auth/logout", { method: "POST" });
    if (!response.ok && response.status !== 401) throw new Error("Sign out failed");
    endSession();
    location.replace("/");
  } catch {
    if (!expired) connection("退出失败", "bad");
  } finally {
    logout.disabled = false;
  }
});
void refreshSnapshot();`;
