import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, Script } from "node:vm";
import { renderWebConsolePage } from "./ui.ts";
import { createPageWindow } from "./ui_window.ts";

const nonce = "a+/b=";
const html = renderWebConsolePage(nonce);
const source = /<script\b[^>]*>([\s\S]*?)<\/script>/.exec(html)![1];
const hostile = '<img src=x> & </pre><script>throw 1</script>';
const hour = "2026-01-01T03:00:00Z";
const snapshot = { cursor: { persisted: 7, acknowledged: 6 }, streamCursor: 33, currentHour: hour,
  inboxCounts: { subscribed: 2, unsubscribed: 3, delivered: 1, attention: 1 },
  transactionCounts: { running: 1, queued: 2, waitingApproval: 3, waitingHuman: 4, completed: 5 } };
const rawUrl = "/v1/view/raw/inbox/9";
const githubUrl = "https://github.com/org/repo/pull/12";
const discordUrl = "https://discord.com/channels/100000000000000001/100000000000000002/100000000000000003";
const tx = { ref: "tx1", repository: "org/repo", objectKind: "pull_request", objectNumber: 12, githubUrl,
  status: "waiting-human", phase: "独立审查", terminalName: "terminal-12", agentLaunched: true, messageCount: 3 };
const bucket = { ref: "hour", hour, lifecycleState: "active", ledgerVersion: 5, persistedTransactionCount: 2 };
const bucketDetails = { bucket, persistedLedger: null, contextStats: { documentCount: 0 }, startupDocuments: [] };
const transactionDetails = { transaction: tx, agentStatus: { launched: true, terminalName: "fixture" }, sentMessages: [] };
const page = <T>(items: T[] = [], nextCursor: string | null = null) => ({ items, nextCursor });

// This small DOM fixture executes the actual nonce script. The authenticated HTTP
// suite separately checks the response policy and cookie, origin, and host controls.
type Event = { currentTarget: Element; preventDefault(): void };
class Element {
  children: Element[] = [];
  parent?: Element;
  value = "";
  href = "";
  target = "";
  rel = "";
  readOnly = false;
  selected = false;
  hidden = false;
  open = false;
  scrollTop = 0;
  clientHeight = 608;
  className = "";
  attributes = new Map<string, string>();
  listeners = new Map<string, (event: Event) => void>();
  style = { height: "", setProperty() {} };
  #text = "";
  readonly nodeType = 1;
  readonly tag: string;
  constructor(tag: string) { this.tag = tag; }
  get textContent(): string { return this.#text + this.children.map((node) => node.textContent).join(""); }
  set textContent(value: string) { this.replaceChildren(); this.#text = value; }
  get firstChild() { return this.children[0] ?? null; }
  get firstElementChild() { return this.firstChild; }
  get nextSibling(): Element | null { return this.parent?.children[this.parent.children.indexOf(this) + 1] ?? null; }
  get isConnected() { return this.parent !== undefined; }
  append(...children: Element[]) { for (const child of children) this.insertBefore(child, null); }
  replaceChildren(...children: Element[]) {
    for (const child of this.children) child.parent = undefined;
    this.children = [];
    this.#text = "";
    this.append(...children);
  }
  insertBefore(node: Element, sibling: Element | null) {
    node.remove();
    const index = sibling ? this.children.indexOf(sibling) : this.children.length;
    this.children.splice(index, 0, node);
    node.parent = this;
  }
  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }
  all(predicate: (element: Element) => boolean): Element[] {
    return [...(predicate(this) ? [this] : []), ...this.children.flatMap((child) => child.all(predicate))];
  }
  querySelector(tag: string) { return this.all((node) => node.tag === tag)[0]; }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  removeAttribute(key: string) { this.attributes.delete(key); }
  addEventListener(name: string, listener: (event: Event) => void) { this.listeners.set(name, listener); }
  removeEventListener(name: string) { this.listeners.delete(name); }
  emit(name: string) { this.listeners.get(name)?.({ currentTarget: this, preventDefault() {} }); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  focus() {}
  select() { this.selected = true; }
  getBoundingClientRect() { return { top: 0, height: 0 }; }
}

type Request = { path: string; signal: AbortSignal; resolve: (value: unknown) => void; fail: (status?: number) => void };
function uiFixture(detailVisible = true, clipboard?: (text: string) => Promise<void>) {
  const nodes = new Map<string, Element>();
  const requests: Request[] = [];
  const frames = new Map<number, () => void>();
  const timers = new Map<number, () => void>();
  const streams: TestStream[] = [];
  type Intersection = (entries: { isIntersecting: boolean }[]) => void;
  const intersections = new Map<Element, Intersection>();
  const pendingIntersections = new Map<Element, boolean>();
  let id = 0;
  class TestStream {
    static OPEN = 1;
    static CLOSED = 2;
    readyState = TestStream.OPEN;
    handlers = new Map<string, () => void>();
    readonly path: string;
    constructor(path: string) { this.path = path; streams.push(this); }
    addEventListener(type: string, callback: () => void) { this.handlers.set(type, callback); }
    send(type: string) { this.handlers.get(type)!(); }
    close() { this.readyState = TestStream.CLOSED; }
  }
  function get(id: string) {
    if (!nodes.has(id)) nodes.set(id, new Element(id));
    return nodes.get(id)!;
  }
  get("sign-in").append(new Element("a"));
  const context = createContext({
    document: { createElement: (tag: string) => new Element(tag), getElementById: get },
    EventSource: TestStream, AbortController, URLSearchParams, window: { innerHeight: 1024 },
    navigator: { clipboard: clipboard && { writeText: clipboard } },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IntersectionObserver: class {
      target?: Element;
      readonly notify: Intersection;
      constructor(notify: Intersection) { this.notify = notify; }
      observe(target: Element) {
        this.target = target;
        intersections.set(target, this.notify);
        pendingIntersections.set(target, detailVisible);
      }
      disconnect() {
        intersections.delete(this.target!);
        pendingIntersections.delete(this.target!);
      }
    },
    fetch(path: string, { signal }: RequestInit) {
      const pending = Promise.withResolvers<{ status: number; ok: boolean; json?: () => Promise<unknown> }>();
      requests.push({ path, signal: signal!, resolve: (value) => pending.resolve({ status: 200, ok: true, json: async () => value }),
        fail: (status = 500) => pending.resolve({ status, ok: false }) });
      return pending.promise;
    },
    requestAnimationFrame(callback: () => void) { frames.set(++id, callback); return id; },
    cancelAnimationFrame(frame: number) { frames.delete(frame); },
    setTimeout(callback: () => void) { timers.set(++id, callback); return id; },
    clearTimeout(timer: number) { timers.delete(timer); },
  });
  new Script(source).runInContext(context);
  async function paint() {
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const [target, visible] of pendingIntersections) intersections.get(target)?.([{ isIntersecting: visible }]);
    pendingIntersections.clear();
    for (const [key, frame] of [...frames]) if (frames.delete(key)) frame();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  function click(text: string, root = get("active-view"), occurrence = 0) {
    const control = root.all((node) => node.tag === "button" && node.textContent === text)[occurrence];
    assert.ok(control, `Missing button ${text}`);
    control.emit("click");
    return control;
  }
  function take(path: string) {
    const request = requests.shift();
    assert.equal(request?.path, "/v1/view/" + path);
    return request!;
  }
  function fireTimers() { for (const [key, call] of [...timers]) if (timers.delete(key)) call(); }
  function viewport(name: string) {
    const target = get("active-view").all((node) => node.attributes.get("aria-label") === name && node.attributes.get("role") === "region")[0];
    assert.ok(target, `Missing viewport ${name}`);
    return target;
  }
  function intersect(name: string, visible: boolean) {
    const target = viewport(name);
    assert.ok(intersections.has(target), `No visibility observer for ${name}`);
    pendingIntersections.set(target, visible);
  }
  async function refresh(next: typeof snapshot & { ledger?: unknown; transactions?: unknown } = snapshot) {
    streams[0].send("changed");
    fireTimers();
    take("snapshot").resolve(next);
    await paint();
  }
  return { get, click, take, paint, streams, fireTimers, requests, viewport, intersect, refresh };
}

test("the self-contained console shell preserves the nonce and avoids markup sinks", () => {
  assert.deepEqual([...html.matchAll(/<(script|style)\b([^>]*)>/g)].map((match) => [match[1], match[2]]),
    [["style", ` nonce="${nonce}"`], ["script", ` nonce="${nonce}"`]]);
  const markup = html.replace(source, "");
  assert.doesNotMatch(markup, /https?:\/\/|@import|@font-face|\sstyle\s*=|\son\w+\s*=|javascript:|<form\b/i);
  assert.doesNotMatch(source, /https?:\/\//);
  assert.doesNotMatch(source, /\sstyle\s*=|\son\w+\s*=|javascript:/i);
  assert.doesNotMatch(source, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|DOMParser|document\.write|eval|new Function)\b/);
  assert.match(html, /<dialog id="drawer"[\s\S]+<pre id="raw-content"/);
  assert.doesNotMatch(markup, /id="logout"/);
  assert.match(renderWebConsolePage(nonce, true), /id="logout"/);
  assert.doesNotMatch(markup, /\.row(?:\s*>\s*\.card)?\s*\{[^}]*(?:\boverflow\s*:|\bheight\s*:)/);
  for (const name of ["总览与全局时间线", "收件箱与投递", "事务中心", "Bucket 管理", "Raw JSON"]) assert.ok(html.includes(name));
});

test("GitHub scene links accept only issue and pull request paths", async () => {
  const f = uiFixture();
  f.take("snapshot").resolve(snapshot);
  await f.paint();
  const issueUrl = "https://github.com/org/repo/issues/5";
  const rejected = ["javascript:alert(1)", "https://evil.example/", "https://github.com.evil.example/org/repo/issues/5",
    "https://github.com@evil.example/org/repo/issues/5", "https://github.com/settings", "https://github.com/org/../issues/5",
    "https://github.com/org/repo/issues/0", "https://github.com/org/repo/issues/5?x=1", ` ${githubUrl}`, `${githubUrl}\n`,
    "https://github.com/org\u0085/repo/issues/5", "https://github.com/owner/repo/issues/9007199254740992", discordUrl, null];
  const fixtures = [githubUrl, issueUrl, ...rejected].map((url, id) => ({ id, title: `Scene ${id}`, githubUrl: url, category: "inbox" }));
  const viewport = f.viewport("总览与全局时间线");
  viewport.clientHeight = 2400;
  f.take("timeline?limit=30").resolve(page(fixtures));
  await f.paint();
  const cards = viewport.all((node) => node.tag === "article");
  assert.equal(cards.length, fixtures.length);
  const anchors = cards.flatMap((node) => node.all((item) => item.tag === "a"));
  assert.deepEqual(anchors.map((link) => [link.href, link.target, link.rel]), [
    [githubUrl, "_blank", "noopener noreferrer"], [issueUrl, "_blank", "noopener noreferrer"],
  ]);
});

test("Discord scene links require snowflake channels and optional snowflake messages", async () => {
  const f = uiFixture();
  const channelUrl = discordUrl.slice(0, discordUrl.lastIndexOf("/"));
  const rejected = ["https://discord.com/channels/abc/def", "https://discord.com/api/channels/123",
    `${channelUrl}/short`, `${discordUrl}/extra`, `${discordUrl}#message`, `${discordUrl}\n`, githubUrl, null];
  const sentMessages = [discordUrl, channelUrl, ...rejected].map((url, id) => ({ id, kind: "discord-send", discordUrl: url }));
  await openView(f, "事务中心", "transactions?status=all&limit=30", page([tx]));
  f.click("查看详情");
  f.take("transactions/tx1/overview").resolve({ ...transactionDetails, agentStatus: { launched: false }, sentMessages });
  await f.paint();
  await f.paint();
  const rows = f.viewport("发出消息").all((node) => node.attributes.get("role") === "listitem");
  assert.equal(rows.length, sentMessages.length);
  const anchors = rows.flatMap((row) => row.all((node) => node.tag === "a"));
  assert.deepEqual(anchors.map((link) => [link.href, link.target, link.rel]), [
    [discordUrl, "_blank", "noopener noreferrer"], [channelUrl, "_blank", "noopener noreferrer"],
  ]);
});

test("copy controls expose selected command text when the clipboard is unavailable", async () => {
  const f = uiFixture(false);
  await openView(f, "事务中心", "transactions?status=all&limit=30", page([tx]));
  f.click("查看详情");
  f.take("transactions/tx1/overview").resolve({ ...transactionDetails, links: { terminal: "space/term-12" } });
  await f.paint();
  const outlet = f.get("active-view");
  const fallback = outlet.querySelector("input");
  assert.equal(fallback.hidden, true);
  f.click("复制 hc attach");
  assert.equal(fallback.hidden, false);
  assert.equal(fallback.readOnly, true);
  assert.equal(fallback.selected, true);
  assert.equal(fallback.value, "hc attach space/term-12");
  assert.match(outlet.textContent, /请手动复制/);
});

test("the window uses measured row heights for visibility and spacers and forgets replaced measurements", () => {
  const window = createPageWindow<number>(0);
  window.append(page([1, 2, 3]), null);
  assert.equal(window.measure(0, 145, 100), true);
  assert.equal(window.measure(1, 40, 100), true);
  assert.equal(window.measure(2, 185, 100), true);
  assert.equal(window.offset(3, 100), 370);
  assert.deepEqual(window.range(144, 41, 100), { first: 0, past: 2, firstVisible: 0, pastVisible: 2 });
  assert.equal(window.indexAt(185, 100), 2);
  window.replaceFrom(1);
  window.append(page([4, 5]), null);
  assert.equal(window.offset(3, 100), 345);
});

test("transactions show identity in the listing and header with all scene actions together", async () => {
  const f = uiFixture();
  const cases = ["pull_request.opened", "issue_comment.created", "pull_request.closed"].map((triggerEvent, index) =>
    ({ ...tx, ref: `tx${index}`, triggerEvent, generation: index + 1, shortId: `test000${index}`, updatedAt: hour }));
  await openView(f, "事务中心", "transactions?status=all&limit=30", page(cases));
  const sidebar = f.viewport("事务中心");
  assert.ok(sidebar.attributes.has("data-fit-list"));
  const cards = sidebar.all((node) => node.tag === "article");
  for (const [index, entry] of cases.entries()) {
    assert.ok(cards[index].textContent.includes(entry.triggerEvent));
    assert.ok(cards[index].textContent.includes(`gen ${entry.generation}#${entry.shortId}`));
    assert.match(cards[index].querySelector("time").textContent, /03:00:00 UTC$/);
  }
  f.click("查看详情", cards[1]);
  f.take("transactions/tx1/overview").resolve({ ...transactionDetails, transaction: cases[1], rawUrl,
    links: { githubUrl, discordUrl, terminal: "space/worker", workspace: "/work tree" } });
  await f.paint();
  const header = f.get("active-view").all((node) => node.tag === "article").find((node) => node.querySelector("h2"))!;
  assert.match(header.textContent, /issue_comment\.createdgen 2#test0001.*03:00:00 UTC/);
  const bar = header.all((node) => node.className?.includes("scene-actions"))[0];
  assert.deepEqual(bar.all((node) => ["a", "button"].includes(node.tag)).map((node) => node.textContent),
    ["前往 GitHub", "前往 Discord", "复制 hc attach", "复制工作区路径", "复制 cd 命令", "Raw JSON"]);
  f.take("transactions/tx1/transcript?limit=30").resolve({ ...page([{ type: "session", kind: "session" },
    { type: "message", role: "assistant", message: { content: "Worker reply" } }]), sessions: [] });
  await f.paint();
  const chat = f.viewport("Worker 对话");
  assert.equal(chat.all((node) => node.tag === "article").length, 1);
  assert.match(chat.textContent, /Worker reply/);
});

test("the active window evicts payloads while scrolling through 1,500 items and clears on disposal", () => {
  const window = createPageWindow<number>();
  for (let offset = 0; offset < 1500; offset += 30) {
    window.append(page(Array.from({ length: 30 }, (_, n) => offset + n), offset < 1470 ? String(offset + 30) : null), offset ? String(offset) : null);
    for (let first = Math.max(0, offset - 5); first < offset + 30; first++) {
      const { first: begin, past } = window.range(first * 100, 600, 100);
      window.trim(begin, 30);
      const items = window.items(begin, past);
      assert.ok(items.length <= 6 + 16);
      assert.ok(window.loaded <= 90);
      assert.deepEqual(items, Array.from({ length: past - begin }, (_, index) => begin + index));
    }
  }
  assert.equal(window.end, 1500);
  assert.ok(window.first >= 1410);
  assert.deepEqual(window.items(0, 30), []);
  assert.equal(window.hasNext, false);
  window.dispose();
  assert.equal(window.signal.aborted, true);
  assert.equal(window.loaded, 0);
  window.append({ items: [1], nextCursor: "later" }, null);
  assert.equal(window.loaded, 0);
});

function timelineItems(first: number) {
  return Array.from({ length: 30 }, (_, n) => ({ id: first + n, title: "事件 " + (first + n), summary: n === 0 ? hostile : "收到事件",
    category: "inbox", status: "pending", timestamp: hour, repository: "org/repo", objectRef: { kind: "issue", number: 5 },
    githubUrl: "https://github.com/org/repo/issues/5", rawUrl }));
}

test("default timeline pages by viewport, removes offscreen DOM, and resets on a backward jump past eviction", async () => {
  const f = uiFixture();
  f.take("snapshot").resolve(snapshot);
  await f.paint();
  assert.equal(f.streams[0].path, "/v1/view/events?cursor=33");
  assert.match(f.get("stat-relay").textContent, /持久化 7 · 已确认 6/);
  assert.match(f.get("stat-tx").textContent, /等待 7/);
  const nav = f.get("view-nav");
  assert.equal(nav.children[0].attributes.get("aria-current"), "page");
  const outlet = f.get("active-view");
  f.take("timeline?limit=30").resolve(page(timelineItems(0), "30"));
  await f.paint();
  const viewport = outlet.all((node) => node.attributes.get("role") === "region")[0];
  const getRows = () => viewport.all((node) => node.attributes.get("role") === "listitem");
  const scroll = async (index: number) => {
    viewport.scrollTop = index * 152;
    viewport.emit("scroll");
    await f.paint();
  };
  assert.equal(getRows().length, 12);
  assert.ok(getRows()[0].all((node) => node.tag === "p" && node.textContent === hostile).length);
  assert.equal(getRows()[0].querySelector("a").href, "https://github.com/org/repo/issues/5");
  assert.equal(outlet.all((node) => ["img", "script", "iframe"].includes(node.tag)).length, 0);
  assert.deepEqual(f.requests, []);
  for (const next of [30, 60, 90, 120]) {
    await scroll(next - 6);
    f.take("timeline?limit=30&cursor=" + next).resolve(page(timelineItems(next), String(next + 30)));
    await f.paint();
    assert.ok(getRows().length <= 20);
  }
  assert.ok(!getRows().some((row) => row.all((node) => node.textContent === "事件 0").length));
  await scroll(118);
  f.streams[0].send("changed");
  f.fireTimers();
  f.take("snapshot").resolve(snapshot);
  await f.paint();
  f.take("timeline?limit=30&cursor=90").resolve(page(timelineItems(90), "120"));
  await f.paint();
  // A live update across a page boundary keeps the next visible page and scroll position.
  assert.equal(viewport.scrollTop, 118 * 152);
  f.take("timeline?limit=30&cursor=120").resolve(page(timelineItems(120), "150"));
  await f.paint();
  assert.equal(viewport.scrollTop, 118 * 152);
  assert.deepEqual(f.requests, []);
  await scroll(0);
  f.take("timeline?limit=30");
});

test("the active tab aborts old pages, refreshes from SSE, and fetches and clears raw JSON on demand", async () => {
  const f = uiFixture();
  f.take("snapshot").resolve(snapshot);
  await f.paint();
  const pendingTimeline = f.take("timeline?limit=30");
  f.click("收件箱与投递", f.get("view-nav"));
  assert.equal(pendingTimeline.signal.aborted, true);
  pendingTimeline.resolve(page(timelineItems(0)));
  await f.paint();
  const matrix = { action: "EXEC", decision: { action: "EXEC", description: "按仓库规则执行",
    route: { configRevision: "fixture-revision", matchKind: "matrix", issueType: "type:task", issueStage: "ready" } } };
  const fallback = { action: "CONSULT", decision: { action: "CONSULT", description: "请求澄清",
    route: { configRevision: "fixture-revision", matchKind: "fallback", issueType: null, issueStage: "draft", fallbackReason: "missing_type" } } };
  const inbox = { ...timelineItems(0)[0], deliveries: [{ stale: true, ackedAt: hour, transactionId: "tx", rawUrl: "/v1/view/raw/delivery/demo" }],
    matchOutcome: "subscribed", updatedAt: hour, route: matrix, routes: [matrix, fallback] };
  f.take("inbox?filter=all&limit=30").resolve(page([inbox, { ...inbox, rawUrl: undefined, matchOutcome: "unsubscribed", route: fallback, routes: [] }]));
  await f.paint();
  const view = f.get("active-view");
  assert.equal(view.querySelector("a").href, "https://github.com/org/repo/issues/5");
  assert.match(view.textContent, /已订阅.*ACK 已过期.*EXEC · 矩阵 · type:task · ready · 按仓库规则执行/);
  assert.match(view.textContent, /CONSULT · 回退 · draft · 缺少主标签 · 请求澄清/);
  const routeDisclosure = view.all((node) => node.tag === "details" && node.firstChild?.textContent === "路由决定 · 2")[0];
  routeDisclosure.open = true;
  routeDisclosure.emit("toggle");
  assert.match(routeDisclosure.textContent, /矩阵 · type:task · ready.*回退 · draft · 缺少主标签/);
  assert.doesNotMatch(f.get("active-view").textContent, /事件 0/);
  assert.deepEqual(f.requests, []);
  f.click("Raw JSON");
  const pendingRaw = f.take("raw/inbox/9");
  assert.equal(f.get("drawer").open, true);
  f.get("drawer").emit("cancel");
  assert.equal(pendingRaw.signal.aborted, true);
  pendingRaw.resolve({ body: hostile });
  await f.paint();
  assert.equal(f.get("raw-content").textContent, "");
  f.click("Raw JSON");
  f.take("raw/inbox/9").resolve({ body: hostile });
  await f.paint();
  assert.equal(f.get("raw-content").textContent, JSON.stringify({ body: hostile }, null, 2));
  f.get("close-detail").emit("click");
  assert.equal(f.get("raw-content").textContent, "");
  assert.equal(f.get("drawer").open, false);

  const stream = f.streams[0];
  stream.send("changed");
  stream.send("changed");
  f.fireTimers();
  f.take("snapshot").resolve({ ...snapshot, cursor: { persisted: 8, acknowledged: 7 } });
  await f.paint();
  f.take("inbox?filter=all&limit=30").resolve(page([inbox]));
  await f.paint();
  assert.match(f.get("stat-relay").textContent, /持久化 8 · 已确认 7/);
  assert.deepEqual(f.requests, []);
  stream.send("resync");
  f.take("snapshot").resolve({ ...snapshot, streamCursor: 37 });
  await f.paint();
  assert.equal(f.streams[1].path, "/v1/view/events?cursor=37");
  const refresh = f.take("inbox?filter=all&limit=30");
  f.streams[1].send("auth_expired");
  assert.equal(refresh.signal.aborted, true);
  assert.equal(f.get("layout").hidden, true);
  assert.equal(f.get("sign-in").hidden, false);
  assert.equal(f.get("active-view").firstChild, null);
});

test("transaction details lead with scene actions and keep failures and requests scoped to the selected tab", async () => {
  const copied: string[] = [];
  const f = uiFixture(true, async (text) => { copied.push(text); });
  await openView(f, "事务中心", "transactions?status=all&limit=30", page([tx, { ...tx, ref: "tx2", objectNumber: 13 }]));
  const outlet = f.get("active-view");
  assert.equal(outlet.querySelector("a").href, githubUrl);
  f.click("查看详情", outlet, 1);
  const staleOverview = f.take("transactions/tx2/overview");
  await f.paint();
  f.click("查看详情");
  assert.equal(staleOverview.signal.aborted, true);
  const workspace = "/work/agent's repo";
  f.take("transactions/tx1/overview").resolve({ ...transactionDetails,
    transaction: { ...tx, status: "waiting", waitingReason: "等待验收", summary: "已完成实施" }, rawUrl: "/v1/view/raw/transaction/tx1",
    links: { githubUrl, discordUrl, workspace, terminal: "term-12", terminalName: "审查会话", attachCommand: "hc attach term-12" },
    latestWorkerSummary: hostile,
    sentMessages: [{ kind: "discord-send", messageSummary: "Discord 内容", messageId: "100000000000000003", discordUrl }] });
  await f.paint();
  const pendingWorker = f.take("transactions/tx1/transcript?limit=30");
  assert.deepEqual(f.requests, []);
  const headline = outlet.all((node) => node.tag === "article" && node.textContent.includes("前往处理现场"))[0];
  assert.match(headline.textContent, /org\/repo · PR #12.*等待中.*独立审查.*Agent 已启动.*等待验收.*已完成实施.*Agent 最新进展/s);
  assert.ok(headline.all((node) => node.tag === "p" && node.textContent === hostile).length);
  assert.ok(headline.textContent.includes(workspace) && headline.textContent.includes("审查会话"));
  assert.deepEqual(headline.all((node) => node.tag === "a").map((link) => link.href), [githubUrl, discordUrl]);
  f.click("复制 hc attach", headline);
  f.click("复制工作区路径", headline);
  f.click("复制 cd 命令", headline);
  await f.paint();
  assert.deepEqual(copied, ["hc attach term-12", workspace, "cd '/work/agent'\\''s repo'"]);
  assert.equal(headline.all((node) => node.textContent === "已复制" && node.attributes.get("role") === "status").length, 3);
  f.click("Raw JSON", headline);
  const raw = f.take("raw/transaction/tx1");

  assert.equal(f.click("Worker 对话").attributes.get("aria-pressed"), "true");
  assert.equal(f.click("发出消息 (1)").attributes.get("aria-pressed"), "true");
  assert.equal(pendingWorker.signal.aborted, true);
  assert.equal(raw.signal.aborted, true);
  await f.paint();
  await f.paint();
  const sent = f.viewport("发出消息");
  assert.match(sent.textContent, /Discord 内容/);
  assert.doesNotMatch(sent.textContent, /100000000000000003/);
  assert.equal(sent.querySelector("a").href, discordUrl);
  assert.equal(f.click("Phase 与回执时间线").attributes.get("aria-pressed"), "true");
  await f.paint();
  f.take("transactions/tx1/context?limit=30").fail();
  await f.paint();
  assert.match(outlet.textContent, /读取失败。/);
  assert.ok(outlet.all((node) => node === headline).length);
  f.click("重试");
  f.take("transactions/tx1/context?limit=30").resolve(page([{ kind: "approval", content: { question: "请批准" } }]));
  await f.paint();
  assert.match(outlet.textContent, /请批准/);
  assert.doesNotMatch(outlet.textContent, /读取失败。|Discord 内容/);
  f.click("Worker 对话");
  await f.paint();
  f.take("transactions/tx1/transcript?limit=30").resolve({ ...page([{ kind: "toolResult", role: "toolResult", stdout: hostile, toolNames: ["fixture-tool"] }]), sessions: [] });
  await f.paint();
  assert.doesNotMatch(outlet.textContent, /请批准/);
  assert.equal(outlet.all((node) => node.tag === "pre" && node.textContent === hostile).length, 1);
});

test("Bucket detail shows the persisted ledger, readable startup documents, and paginated chat together", async () => {
  const f = uiFixture();
  await openView(f, "Bucket 管理", "buckets?limit=24", page([bucket]));
  f.click("查看详情");
  const ledgerEntry = { ...tx, waitingReason: "等待独立审查", summary: "历史检查点" };
  f.take("buckets/hour/overview").resolve({ bucket: { ...bucket, rawUrl: "/v1/view/raw/bucket/hour" },
    persistedLedger: { version: 5, entries: [ledgerEntry], entryCount: 1 }, contextStats: { entryCount: 2, documentCount: 2 },
    startupDocuments: [{ kind: "启动配置", content: { mode: "observe", scope: { task: hostile, enabled: false } } },
      { kind: "启动说明", content: "检查新事件" }] });
  await f.paint();
  f.take("buckets/hour/transcript?limit=30").resolve(page([{ kind: "entry", entryKind: "message", role: "assistant",
    timestamp: hour, preview: "短预览", content: { message: { content: [{ text: "启动工作并复核回执" }] } } }], "next"));
  await f.paint();
  const outlet = f.get("active-view");
  const table = outlet.querySelector("table");
  assert.match(outlet.textContent, /活跃.*台账版本 5.*台账条目 1.*对话记录 2.*文档 2/s);
  assert.match(table.textContent, /org\/repo · PR #12.*独立审查.*等待人工.*等待独立审查.*历史检查点.*查看事务/s);
  assert.equal(table.querySelector("a").href, githubUrl);
  assert.match(f.viewport("本周期 Agent 聊天记录").textContent, /启动工作并复核回执/);
  assert.match(outlet.textContent, /启动与持久化文档.*模式observe.*enabledfalse.*检查新事件/s);
  assert.ok(outlet.all((node) => node.tag === "span" && node.textContent === hostile).length);
  assert.equal(outlet.all((node) => ["details", "img", "script"].includes(node.tag)).length, 0);
  f.take("buckets/hour/transcript?limit=30&cursor=next").resolve(page());
  await f.paint();
  f.click("查看事务", table);
  f.take("transactions/tx1/overview");
});

test("Bucket management switches to channel dialogue and renders the scoped transcript as plain text", async () => {
  const f = uiFixture();
  await openView(f, "Bucket 管理", "buckets?limit=24", page([bucket]));
  f.click("频道对话 Bucket");
  await f.paint();
  f.take("dialogue-buckets?limit=24").resolve(page([{ ref: "dialogue-ref", hour, parentChannelId: "123456789012345678",
    allowedRepos: ["org/repo"], conversationId: 4 }]));
  await f.paint();
  f.click("查看频道对话");
  await f.paint();
  f.take("dialogue-buckets/dialogue-ref/transcript?limit=30").resolve(page([{ kind: "entry", role: "assistant", preview: hostile,
    rawUrl: "/v1/view/raw/bucket-entry/item" }]));
  await f.paint();
  const outlet = f.get("active-view");
  assert.match(outlet.textContent, /频道对话 · .*123456789012345678.*org\/repo/s);
  const transcript = f.viewport("频道对话记录");
  assert.ok(transcript.textContent.includes(hostile));
  assert.equal(transcript.all(node => ["img", "script"].includes(node.tag)).length, 0);
  f.click("Raw JSON", transcript);
  f.take("raw/bucket-entry/item").resolve({ message: hostile });
  await f.paint();
  assert.match(f.get("raw-content").textContent, /"message"/);
});

test("an SQLite-only hour displays ledger records as plain text and opens their raw payload", async () => {
  const f = uiFixture();
  const current = { ...bucket, ledgerEntryCount: 2, conversationId: null, ledgerVersion: null };
  await openView(f, "Bucket 管理", "buckets?limit=24", page([current]));
  f.click("查看详情");
  f.take("buckets/hour/overview").resolve({ bucket: current, persistedLedger: null, startupDocuments: [] });
  await f.paint();
  f.take("buckets/hour/transcript?limit=30").resolve(page());
  await f.paint();
  const entry = { category: "ledger", status: "recorded", title: "phase", timestamp: hour, summary: hostile,
    truncated: true, originalBytes: 17000, rawUrl: "/v1/view/raw/ledger-entry/test-ref" };
  f.take("buckets/hour/ledger?limit=20").resolve(page([entry]));
  await f.paint();
  const view = f.viewport("本小时控制面总账");
  assert.match(view.textContent, /控制面总账.*Phase.*17000/s);
  assert.ok(view.textContent.includes(hostile));
  assert.equal(view.all((node) => ["img", "script"].includes(node.tag)).length, 0);
  f.click("Raw JSON", view);
  f.take("raw/ledger-entry/test-ref").resolve({ payload: { text: hostile } });
  await f.paint();
  assert.match(f.get("raw-content").textContent, /"payload"/);
});

async function openView(f: ReturnType<typeof uiFixture>, name: string, path: string, data: unknown) {
  f.take("snapshot").resolve(snapshot);
  await f.paint();
  f.take("timeline?limit=30").resolve(page());
  f.click(name, f.get("view-nav"));
  await f.paint();
  f.take(path).resolve(data);
  await f.paint();
}

test("the Overview displays and updates the live Active Ledger and opens detail using its opaque ref", async () => {
  const f = uiFixture(false);
  const ref = "tx.dG9rZW4.signature";
  const current = { ...tx, ref, transactionId: "internal-transaction-id" };
  const entry = { ref, transactionId: current.transactionId, repository: "org/repo", objectKind: "pull_request", objectNumber: 12,
    githubUrl, phase: "Review started", status: "running", waiting_reason: null as string | null, summary: "Initial review" };
  const live = { ...snapshot, transactions: [current], ledger: { version: 17, entries: [entry] } };
  f.take("snapshot").resolve(live);
  await f.paint();
  f.take("timeline?limit=30").resolve(page());
  await f.paint();
  const outlet = f.get("active-view");
  assert.match(outlet.textContent, /Active Ledger.*台账版本 17.*org\/repo · PR #12.*Review started.*运行中.*Initial review/s);

  await f.refresh({ ...live, ledger: { version: 18, entries: [{ ...entry, phase: "Review pending", status: "waiting-human", waiting_reason: hostile }] } });
  f.take("timeline?limit=30").resolve(page());
  assert.match(outlet.textContent, /台账版本 18.*Review pending.*等待人工/s);
  assert.doesNotMatch(outlet.textContent, /Review started|internal-transaction-id/);
  assert.ok(outlet.all((node) => node.tag === "span" && node.textContent === hostile).length);
  assert.equal(outlet.all((node) => ["img", "script"].includes(node.tag)).length, 0);
  const link = outlet.querySelector("a");
  assert.equal(link.textContent, "org/repo · PR #12");
  assert.equal(outlet.all((node) => node.tag === "a" && node.textContent === "前往 GitHub")[0].href, githubUrl);
  link.emit("click");
  f.take(`transactions/${ref}/overview`).resolve({ ...transactionDetails, transaction: current });
  await f.paint();
  f.take("transactions?status=all&limit=30").resolve(page([current]));
  assert.match(outlet.textContent, /org\/repo · PR #12.*等待人工/s);
});

test("the Overview and Works view project committed v2 facts as plain text", async () => {
  const f = uiFixture(false);
  const ref = "work-ref-1";
  const gate = { gateId: "a".repeat(64), taskId: "12", entry: "ask_operator", taskKind: "pi.tool",
    payloadHash: "b".repeat(64), expectedSha: "c".repeat(40), waitingOn: ["13"], since: hour, workRef: ref };
  const work = { ref, workId: "work-active-fixture", repository: "fixture/console", target: "pull_request:42",
    lifecycle: "waiting-gate", disposition: null, anchorTaskId: "10", childConversationId: "7", discordScopeId: "scope-1",
    effectCounts: { open: 1, unknown: 1, receipt: 0 }, gateCount: 1, effectCount: 1, taskCount: 1,
    childEntries: 2, lastEntryId: 2, liveSubmissions: 0 };
  const effect = { effectId: "e-open", workId: work.workId, settlement: "open", intent: "issue.create",
    payloadSummary: hostile, approvalRef: null, remoteReceipt: null, workRef: ref };
  const v2 = { counts: { works: 1, active: 0, waitingGate: 1, waitingTime: 0, done: 0, stopped: 1, handedOff: 1,
    gates: 1, effects: { open: 1, unknown: 1, receipt: 0 } }, works: [work], gates: [gate], effects: [effect] };
  f.take("snapshot").resolve({ ...snapshot, v2 });
  await f.paint();
  f.take("timeline?limit=30").resolve(page());
  await f.paint();
  const outlet = f.get("active-view");
  assert.match(outlet.textContent, /WorkIndex 投影.*Works 1.*挂起门禁.*询问操作者.*已提交工作/s);
  assert.equal(outlet.all((node) => ["img", "script"].includes(node.tag)).length, 0);

  f.click("Works 与 Effects", f.get("view-nav"));
  await f.paint();
  f.take("works?filter=all&limit=24").resolve({ ...page([work]), counts: v2.counts });
  await f.paint();
  assert.match(outlet.textContent, /等待门禁门禁 1.*fixture\/console · pull_request:42.*work-active-.*任务 1.*子会话记录 2/s);
  f.click("等待门禁", outlet);
  await f.paint();
  f.take("works?filter=waiting-gate&limit=24").resolve({ ...page([work]), counts: v2.counts });
  await f.paint();
  f.click("查看详情", outlet);
  await f.paint();
  f.take(`works/${ref}/overview`).resolve({ work, tasks: [{ taskId: "12", kind: "pi.tool", status: "waiting",
    background: false, abortRequested: false, owner: "10", startedAt: hour, endedAt: null, waitingOn: ["13"],
    sleepingUntil: null, input: hostile }], gates: [gate], effects: [effect] });
  await f.paint();
  f.take(`works/${ref}/transcript?limit=30`).resolve({ ...page([{ entryId: 2, kind: "pi.assistant",
    entryKind: "pi.assistant", role: "assistant", preview: hostile, toolNames: ["read"] }]), work });
  await f.paint();
  assert.match(outlet.textContent, /work-active-.*挂起门禁.*载荷哈希.*目标 SHA.*Pi 任务图.*pi\.tool.*等待中.*Effects.*未收敛.*issue\.create/s);
  assert.ok(outlet.all((node) => node.textContent === hostile).length >= 2);
  assert.equal(outlet.all((node) => ["img", "script"].includes(node.tag)).length, 0);
});

test("slots, queue reasons and generation history are visible and keep telemetry as text", async () => {
  const f = uiFixture(false);
  const queued = { ...tx, status: "queued", queuePosition: 2, queueBlockReason: "slots_full" };
  const live = { ...snapshot, slots: { used: 2, limit: 2, stalledCount: 1, holders: [
    { transactionId: "some-worker-id", ref: tx.ref, phase: "review", status: "running", terminal: hostile, hcStatus: "done", stalledSince: hour },
  ] } };
  f.take("snapshot").resolve(live);
  await f.paint();
  f.take("timeline?limit=30").resolve(page());
  assert.match(f.get("stat-slots").textContent, /2 \/ 2.*停滞 1/s);
  const outlet = f.get("active-view");
  assert.match(outlet.textContent, /槽位占用.*some-worker-.*运行中.*done.*停滞/s);
  f.click("some-worker-", outlet);
  f.take("transactions/tx1/overview").resolve({ ...transactionDetails,
    transaction: { ...queued, hcState: "live", hcStatus: "done", hcTurn: 3, hcActiveChildren: 0, stalledSince: hour,
      stallReason: "runner_unclosed_turn", lastProgressAt: hour }, sessions: [{ generation: 2, role: "execution", piSession: "pi-session",
      sessionId: "lease-session", terminal: "old-terminal", startedAt: hour, closedAt: hour, closeReason: hostile }] });
  await f.paint();
  f.take("transactions?status=all&limit=30").resolve(page([queued]));
  await f.paint();
  assert.match(outlet.textContent, /排队第 2 位.*槽位已满/s);
  assert.match(outlet.textContent, /Herdr 状态.*live.*done.*回合3.*运行子终端0.*最近进展.*停滞起点.*回合结束后未提交状态/s);
  assert.match(outlet.textContent, /会话历史.*pi-session.*lease-session.*old-terminal/s);
  assert.ok(outlet.textContent.includes(hostile));
  assert.equal(outlet.all(node => ["img", "script"].includes(node.tag)).length, 0);
  for (const [label, status] of [["等待人工", "waiting-human"], ["等待外部事件", "waiting-external"], ["等待审批", "waiting-approval"], ["已取消", "cancelled"]]) {
    f.click(label, outlet);
    await f.paint();
    f.take(`transactions?status=${status}&limit=30`).resolve(page());
    await f.paint();
  }
});

test("transaction sub-lists pause offscreen and SSE preserves the sent-message anchor with duplicate display IDs", async () => {
  const f = uiFixture(false);
  const context = "Phase 与回执时间线";
  const worker = "Worker 对话";
  const messages = Array.from({ length: 61 }, (_, i) => ({ id: `sent-${i}`, kind: "discord-send", messageSummary: `Sent message ${i}`, timestamp: hour }));
  const duplicateCallbacks = [21, 22].map((index) => ({ ...messages[index], kind: "callback", id: "[redacted]",
    rawUrl: `/v1/view/raw/callback/opaque-${index}` }));
  messages.splice(21, duplicateCallbacks.length, ...duplicateCallbacks);
  const overview = { ...transactionDetails, agentStatus: { launched: false }, sentMessages: messages };
  await openView(f, "事务中心", "transactions?status=all&limit=30", page([tx]));
  f.click("查看详情");
  f.take("transactions/tx1/overview").resolve(overview);
  await f.paint();
  await f.paint();
  assert.deepEqual(f.requests, []);
  const sent = f.viewport("发出消息");
  assert.match(f.get("active-view").textContent, /org\/repo · PR #12.*Sent message 0/s);
  const rowHeight = 178;
  const offset = 31;
  sent.scrollTop = 22 * rowHeight + offset;
  sent.emit("scroll");
  await f.paint();
  await f.paint();
  assert.ok(sent.all((node) => node.tag === "p" && node.textContent === "Sent message 22").length);
  const anchored = sent.all((node) => node.tag === "p" && node.textContent === "Sent message 22")[0];

  for (let i = 0; i < 2; i++) {
    await f.refresh();
    f.take("transactions?status=all&limit=30").resolve(page([tx]));
    f.take("transactions/tx1/overview").resolve(structuredClone(overview));
    await f.paint();
    assert.deepEqual(f.requests, []);
  }
  assert.equal(f.viewport("发出消息"), sent);
  assert.equal(sent.scrollTop, 22 * rowHeight + offset);
  assert.ok(sent.all((node) => node === anchored).length);
  await f.refresh();
  f.take("transactions?status=all&limit=30").resolve(page([tx]));
  f.take("transactions/tx1/overview").resolve({ ...overview, sentMessages: messages.map((item, index) => index === 22 ?
    { ...item, messageSummary: "Updated message 22" } : item) });
  await f.paint();
  await f.paint();
  assert.equal(sent.scrollTop, 22 * rowHeight + offset);
  assert.match(sent.textContent, /Updated message 22/);

  await f.refresh();
  f.take("transactions?status=all&limit=30").resolve(page([tx]));
  const prepended = [{ id: "new", kind: "discord-send", messageSummary: "Newest message", timestamp: hour }, ...messages];
  f.take("transactions/tx1/overview").resolve({ ...overview, sentMessages: prepended });
  await f.paint();
  await f.paint();
  assert.equal(f.viewport("发出消息"), sent);
  assert.equal(sent.scrollTop, 23 * rowHeight + offset);
  const topSpacer = Number.parseInt(sent.children[0].style.height, 10);
  const visibleRow = Math.floor((sent.scrollTop - topSpacer) / rowHeight);
  assert.equal(sent.children[1].children[visibleRow].querySelector("p").textContent, "Sent message 22");

  f.click(context);
  await f.paint();
  assert.deepEqual(f.requests, []);
  f.intersect(context, true);
  await f.paint();
  const pending = f.take("transactions/tx1/context?limit=30");
  f.click(worker);
  assert.equal(pending.signal.aborted, true);
  await f.paint();
  f.intersect(worker, true);
  await f.paint();
  f.take("transactions/tx1/transcript?limit=30").resolve({ ...page(), sessions: [] });
  await f.paint();
  f.intersect(worker, false);
  await f.paint();
  await f.refresh();
  f.take("transactions?status=all&limit=30").resolve(page([tx]));
  f.take("transactions/tx1/overview").resolve(overview);
  await f.paint();
  assert.deepEqual(f.requests, []);
  f.intersect(worker, true);
  await f.paint();
  f.take("transactions/tx1/transcript?limit=30").resolve({ ...page(), sessions: [] });
  await f.paint();
  assert.deepEqual(f.requests, []);
});

test("Bucket overview and transcript coalesce SSE refreshes and abort when leaving the detail", async () => {
  const f = uiFixture();
  await openView(f, "Bucket 管理", "buckets?limit=24", page([bucket]));
  f.click("查看详情");
  const initial = f.take("buckets/hour/overview");
  await f.paint();
  const chat = f.take("buckets/hour/transcript?limit=30");
  for (let i = 0; i < 2; i++) {
    await f.refresh();
    f.take("buckets?limit=24").resolve(page([bucket]));
    await f.paint();
    assert.deepEqual(f.requests, []);
  }
  initial.resolve(bucketDetails);
  await f.paint();
  f.take("buckets/hour/overview").resolve({ ...bucketDetails, bucket: { ...bucket, ledgerVersion: 6 } });
  await f.paint();
  assert.match(f.get("active-view").textContent, /台账版本 6/);
  assert.deepEqual(f.requests, []);

  await f.refresh();
  f.take("buckets?limit=24").resolve(page([bucket]));
  const obsolete = f.take("buckets/hour/overview");
  await f.paint();
  await f.refresh();
  f.take("buckets?limit=24").resolve(page([bucket]));
  f.click("收件箱与投递", f.get("view-nav"));
  assert.equal(obsolete.signal.aborted, true);
  assert.equal(chat.signal.aborted, true);
  obsolete.resolve(bucketDetails);
  chat.resolve(page());
  await f.paint();
  f.take("inbox?filter=all&limit=30").resolve(page());
  await f.paint();
  assert.deepEqual(f.requests, []);
});

test("Bucket transcript renders expandable structured document revisions as text and retains Raw JSON", async () => {
  const f = uiFixture();
  await openView(f, "Bucket 管理", "buckets?limit=24", page([bucket]));
  f.click("查看详情");
  f.take("buckets/hour/overview").resolve(bucketDetails);
  await f.paint();
  const revision = { kind: "document", entryKind: "document", revisionKind: "base", documentVersion: 1, role: null, timestamp: null, toolNames: [] };
  const ledger = { ...revision, itemId: "21", seq: 4, preview: "discord.bucket-ledger", document: {}, rawUrl: "/v1/view/raw/bucket-doc/ledger",
    content: { version: 2, entries: [{ transactionId: "persisted", phase: "Review", status: "waiting-human", waiting_reason: hostile, summary: "Confirm scope", version: 3 }] } };
  const session = { ...revision, itemId: "20", seq: 2, preview: "discord.session-conversation", content: { id: 2 }, rawUrl: "/v1/view/raw/bucket-doc/session" };
  const startup = { ...revision, itemId: "22", seq: 3, preview: "fixture.startup", content: { mode: "observe" }, rawUrl: "/v1/view/raw/bucket-doc/startup" };
  f.take("buckets/hour/transcript?limit=30").resolve({ ...page([session, startup, ledger]), bucket });
  await f.paint();
  const outlet = f.get("active-view");
  assert.doesNotMatch(outlet.textContent, /observe|Confirm scope/);
  const sections = outlet.all((node) => node.tag === "details");
  assert.equal(sections.length, 3);
  for (const section of sections) { section.open = true; section.emit("toggle"); }
  assert.match(sections[0].textContent, /会话 ID2/);
  assert.match(sections[1].textContent, /模式observe/);
  assert.match(sections[2].textContent, /台账版本2.*对象Phase状态等待原因摘要.*persistedReview等待人工.*Confirm scope/s);
  assert.equal(sections[2].all((node) => node.tag === "span" && node.textContent === hostile).length, 1);
  assert.equal(outlet.all((node) => ["img", "script", "iframe"].includes(node.tag)).length, 0);
  assert.deepEqual(f.requests, []);
  f.click("Raw JSON", outlet, 2);
  f.take("raw/bucket-doc/ledger").resolve({ revision: { content: ledger.content } });
  await f.paint();
  assert.match(f.get("raw-content").textContent, /"waiting_reason"/);
});

test("Bucket lifecycle entries show category, time, truncation, plain text and Raw JSON", async () => {
  const f = uiFixture();
  await openView(f, "Bucket 管理", "buckets?limit=24", page([bucket]));
  f.click("查看详情");
  f.take("buckets/hour/overview").resolve(bucketDetails);
  await f.paint();
  const text = hostile + "🙂".repeat(4_000);
  const record = { kind: "discord.bucket-entry", data: { text, category: "discord", eventTime: hour, truncated: true, originalBytes: 17000 } };
  f.take("buckets/hour/transcript?limit=30").resolve({ ...page([{ kind: "entry", entryKind: record.kind, role: "discord", timestamp: hour,
    preview: hostile, content: record, truncated: true, originalBytes: 17000, rawUrl: "/v1/view/raw/bucket-entry/test-ref" }]), bucket });
  await f.paint();
  const outlet = f.get("active-view");
  assert.match(outlet.textContent, /Discord 通知.*控制面记录.*正文已截断到 16 KiB，原文 17000 字节。/s);
  const card = outlet.all((node) => node.tag === "article" && node.textContent.includes("Discord 通知"))[0];
  assert.equal((card.querySelector("time") as Element & { dateTime: string }).dateTime, "2026-01-01T03:00:00.000Z");
  assert.equal(card.querySelector("pre").textContent, text);
  assert.equal(card.all((node) => ["img", "script", "iframe"].includes(node.tag)).length, 0);
  f.click("Raw JSON", card);
  f.take("raw/bucket-entry/test-ref").resolve({ record });
  await f.paint();
  assert.match(f.get("raw-content").textContent, /discord\.bucket-entry/);
});

test("transaction Phase and receipt timeline appends items in server order", async () => {
  const f = uiFixture(false);
  await openView(f, "事务中心", "transactions?status=all&limit=30", page([tx]));
  f.click("查看详情");
  f.take("transactions/tx1/overview").resolve(transactionDetails);
  const timeline = "Phase 与回执时间线";
  await f.paint();
  f.click(timeline);
  f.intersect(timeline, true);
  await f.paint();
  const first = Date.parse(hour);
  f.take("transactions/tx1/context?limit=30").resolve(page([
    { kind: "callback", timestamp: first + 1000, content: { receipt: { phase: "Review", summary: "Review started" } } },
    { kind: "delivery", timestamp: first + 2000, content: { payload: { pointer: { event: "issues", action: "opened" } }, receipt: {} } },
    { kind: "approval", timestamp: first + 3000, content: { question: "Confirm scope" } },
  ], "more"));
  await f.paint();
  f.take("transactions/tx1/context?limit=30&cursor=more").resolve(page([
    { kind: "approvalAudit", timestamp: first + 4000, content: { outcome: "recorded", reply: { decision: "approve" } } },
    { kind: "recovery", timestamp: first + 5000, content: { evidence: { reason: "runner exited" } } },
    { kind: "effect", timestamp: first + 6000, discordUrl, content: { kind: "discord-send", messageSummary: "Discord receipt" } },
    { kind: "approvalAudit", timestamp: first + 7000, content: { outcome: "recorded", reply: "Plain approval reply" } },
  ]));
  await f.paint();
  const rows = f.viewport(timeline).all((node) => node.attributes.get("role") === "listitem");
  assert.deepEqual(rows.map((row) => row.querySelector("span").textContent),
    ["Worker 回调", "轮询投递", "审批", "审批审计", "恢复记录", "执行记录", "审批审计"]);
  assert.equal(rows[5].querySelector("a").href, discordUrl);
  assert.deepEqual(rows.map((row) => (row.querySelector("time") as Element & { dateTime: string }).dateTime),
    [1, 2, 3, 4, 5, 6, 7].map((second) => `2026-01-01T03:00:0${second}.000Z`));
  for (const [index, summary] of ["Review started", "issues", "Confirm scope", "approve", "runner exited", "Discord receipt", "Plain approval reply"].entries()) {
    assert.ok(rows[index].textContent.includes(summary));
  }
});
