export function renderWebConsolePage(nonce: string): string {
  const nonceAttribute = nonce.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Durable Agent Console</title>
<style nonce="${nonceAttribute}">
  :root { color-scheme: light dark; font: 15px/1.5 system-ui, sans-serif; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { max-width: 100rem; margin: auto; padding: clamp(1rem, 3vw, 2.5rem); color: CanvasText; background: Canvas; }
  header, .drawer-header, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: .75rem; }
  header, .drawer-header { justify-content: space-between; }
  h1, h2, h3, p { margin: 0; }
  h1 { font-size: clamp(1.6rem, 3vw, 2.3rem); }
  h2 { font-size: 1.2rem; }
  h3 { font-size: 1rem; }
  #connection, .muted { color: GrayText; }
  #layout { display: grid; grid-template-columns: minmax(0, 1fr); align-items: start; gap: 1rem; margin-top: 1.25rem; }
  #overview { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 24rem), 1fr)); gap: 1rem; align-items: start; }
  @media (min-width: 70rem) {
    #layout:has(#drawer:not([hidden])) { grid-template-columns: minmax(0, 1fr) minmax(26rem, 1fr); }
    #drawer { position: sticky; top: 1rem; max-height: calc(100vh - 2rem); }
  }
  section, aside { border: 1px solid GrayText; border-radius: .6rem; padding: 1rem; min-width: 0; }
  aside { overflow: auto; overflow-wrap: anywhere; }
  section > :not(:first-child), aside > :not(:first-child) { margin-top: .75rem; }
  .wide { grid-column: 1 / -1; }
  ul { margin: 0; padding: 0; list-style: none; }
  li { padding: .55rem 0; overflow-wrap: anywhere; }
  li + li { border-top: 1px solid color-mix(in srgb, GrayText 35%, transparent); }
  .actions { margin-top: .4rem; }
  button, select { font: inherit; }
  button { padding: .2rem .55rem; cursor: pointer; }
  button:disabled { cursor: default; }
  summary { cursor: pointer; }
  pre { margin: .4rem 0 0; padding: .65rem; border-radius: .35rem; background: color-mix(in srgb, CanvasText 6%, Canvas); white-space: pre-wrap; overflow-wrap: anywhere; }
  .plain { white-space: pre-wrap; }
  select { max-width: 100%; margin-left: .4rem; }
</style>
</head>
<body>
<header>
  <h1>Durable Agent Console</h1>
  <div class="actions">
    <p id="connection" role="status">Connecting…</p>
    <button id="logout" type="button">Sign out</button>
  </div>
</header>
<p id="sign-in" hidden>Your session has ended. <a href="/">Sign in again</a></p>
<main id="layout">
  <div id="overview" aria-label="Overview"></div>
  <aside id="drawer" aria-labelledby="detail-title" hidden>
    <div class="drawer-header">
      <h2 id="detail-title" tabindex="-1"></h2>
      <button id="close-detail" type="button">Close details</button>
    </div>
    <label id="session-picker" hidden>Worker session <select id="sessions"></select></label>
    <div id="detail-metadata"></div>
    <p id="detail-status" role="status" hidden></p>
    <ul id="detail-items"></ul>
    <button id="load-more" type="button" hidden>Load more</button>
  </aside>
</main>
<script nonce="${nonceAttribute}">
${String.raw`"use strict";
const byId = (id) => document.getElementById(id);
const overview = byId("overview");
const drawer = byId("drawer");
const status = byId("connection");
const sessionPicker = byId("session-picker");
const sessionSelect = byId("sessions");
const detailStatus = byId("detail-status");
const loadMore = byId("load-more");
const logout = byId("logout");
const pageSize = 50;
let source;
let expired = false;
let retry;
let refreshing = false;
let refreshPending = false;
let overviewContent;
let detail;
let detailOpener;

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function paragraph(text, className) {
  const p = element("p", text);
  p.className = className;
  return p;
}

function record(title, value) {
  const block = element("details");
  block.append(element("summary", title), element("pre", typeof value === "string" ? value : JSON.stringify(value, null, 2)));
  return block;
}

function button(label, activate) {
  const control = element("button", label);
  control.type = "button";
  control.addEventListener("click", activate);
  return control;
}

function action(label, kind, ref, id) {
  return button(label, (event) => openDetail(kind, ref, id, event.currentTarget));
}

function list(items, empty, render) {
  if (!items.length) return paragraph(empty, "muted");
  const output = element("ul");
  for (const item of items) {
    const row = element("li");
    row.append(...render(item));
    output.append(row);
  }
  return output;
}

function section(title, ...contents) {
  const output = element("section");
  output.append(element("h2", title), ...contents);
  return output;
}

function phaseAndStatus(item, waitingReason) {
  const text = "Phase: " + item.phase + " · Status: " + item.status;
  return paragraph(waitingReason ? text + " · Waiting: " + waitingReason : text, "plain");
}

function renderSnapshot(snapshot) {
  const { cursor, ...content } = snapshot;
  const serialized = JSON.stringify(content);
  if (serialized === overviewContent) return;
  overviewContent = serialized;
  const bucket = section("Current UTC hour", element("h3", snapshot.currentHour),
    snapshot.bucket ? action("View Bucket transcript", "bucket", snapshot.bucket.ref, snapshot.bucket.hour) : paragraph("No Bucket for this hour.", "muted"));
  const older = snapshot.buckets.filter((row) => row.ref !== snapshot.bucket?.ref);
  if (older.length) {
    const history = element("details");
    history.append(element("summary", "Earlier Buckets"), list(older, "", (row) => [action(row.hour, "bucket", row.ref, row.hour)]));
    bucket.append(history);
  }
  const ledger = section("Active Ledger", paragraph("Revision " + snapshot.ledger.version, "muted"),
    list(snapshot.ledger.entries, "No active entries.", ({ ref, ...item }) => [
      phaseAndStatus(item, item.waiting_reason), paragraph(item.summary, "plain"), record(item.transactionId, item),
    ]));
  const transactions = section("Transactions", list(snapshot.transactions, "No transactions.", (item) => {
    const actions = element("div");
    actions.className = "actions";
    actions.append(action("Context", "context", item.ref, item.transactionId), action("Worker transcript", "transcript", item.ref, item.transactionId));
    return [element("h3", item.repository + " · " + item.objectKind + " #" + item.objectNumber),
      phaseAndStatus(item, item.waitingReason), paragraph(item.summary, "plain"),
      paragraph("Approvals: " + item.approvalCount, "muted"), actions];
  }));
  transactions.className = "wide";
  const subscription = (item) => [record(item.repository + " · " + item.objectKind + " #" + item.objectNumber + " · " + item.state, item)];
  overview.replaceChildren(bucket, ledger, transactions,
    section("Active subscriptions", list(snapshot.subscriptions, "No active subscriptions.", subscription)),
    section("Historical subscriptions", list(snapshot.historicalSubscriptions, "No historical subscriptions.", subscription)),
    section("Recent routes", list(snapshot.recentRoutes, "No routes.", (item) => [record(item.action + " · " + item.status + " · " + item.eventKey, item)])),
    section("Recent deliveries", list(snapshot.recentDeliveries, "No deliveries.", (item) => [record(item.deliveryRequestId, item)])));
}

function endSession() {
  expired = true;
  source?.close();
  source = undefined;
  clearTimeout(retry);
  closeDetail(false);
  overview.replaceChildren();
  overviewContent = undefined;
  byId("layout").hidden = true;
  logout.hidden = true;
  status.textContent = "Session ended";
  byId("sign-in").hidden = false;
  byId("sign-in").querySelector("a").focus();
}

async function read(url, signal) {
  const response = await fetch(url, { signal });
  if (response.status === 401 && !expired) endSession();
  if (!response.ok) throw new Error("Read failed");
  return response.json();
}

function connect(cursor) {
  const connection = new EventSource("/v1/view/events?cursor=" + encodeURIComponent(cursor));
  source = connection;
  connection.onopen = () => {
    if (source === connection) status.textContent = "Live";
  };
  connection.onerror = () => {
    if (source !== connection) return;
    status.textContent = "Reconnecting…";
    // Native EventSource retries transient breaks with Last-Event-ID. A terminal error
    // requires a snapshot request to distinguish an expired session from a restart.
    if (connection.readyState === EventSource.CLOSED) {
      connection.close();
      source = undefined;
      scheduleRefresh();
    }
  };
  connection.addEventListener("changed", () => {
    if (source === connection) void refresh();
  });
  connection.addEventListener("resync", () => {
    if (source !== connection) return;
    connection.close();
    source = undefined;
    status.textContent = "Refreshing…";
    void refresh();
  });
  connection.addEventListener("auth_expired", () => {
    if (source === connection) endSession();
  });
}

function scheduleRefresh() {
  clearTimeout(retry);
  retry = setTimeout(refresh, 2_000);
}

async function refresh() {
  if (expired) return;
  refreshPending = true;
  if (refreshing) return;
  refreshing = true;
  try {
    while (refreshPending && !expired) {
      refreshPending = false;
      clearTimeout(retry);
      const snapshot = await read("/v1/view/snapshot");
      if (expired) return;
      renderSnapshot(snapshot);
      // Resync may arrive while a snapshot is in flight. Finish the queued read
      // before opening a stream on that snapshot's cursor.
      if (!source && !refreshPending) connect(snapshot.cursor);
      if (source?.readyState === EventSource.OPEN) status.textContent = "Live";
      if (detail) requestDetail(detail);
    }
  } catch {
    if (expired) return;
    status.textContent = "Snapshot unavailable. Reconnecting…";
    scheduleRefresh();
  } finally {
    refreshing = false;
  }
}

function detailPath(kind, ref) {
  const key = encodeURIComponent(ref);
  if (kind === "bucket") return "/v1/view/buckets/" + key + "/transcript";
  return "/v1/view/transactions/" + key + "/" + kind;
}

function openDetail(kind, ref, id, opener) {
  closeDetail(false);
  detailOpener = opener;
  const name = { bucket: "Bucket transcript", context: "Transaction context", transcript: "Worker transcript" }[kind];
  byId("detail-title").textContent = name + " · " + id;
  drawer.hidden = false;
  drawer.scrollTop = 0;
  byId("detail-title").focus();
  startDetail(kind, detailPath(kind, ref));
}

function startDetail(kind, path, sessionRef) {
  detail?.controller.abort();
  detail = { kind, path, sessionRef, controller: new AbortController(), nextCursor: null, pages: 0, busy: false, pending: false };
  byId("detail-items").replaceChildren();
  byId("detail-metadata").replaceChildren();
  showDetailStatus("Loading…");
  loadMore.hidden = true;
  requestDetail(detail);
}

function closeDetail(restoreFocus) {
  detail?.controller.abort();
  detail = undefined;
  drawer.hidden = true;
  sessionPicker.hidden = true;
  sessionSelect.replaceChildren();
  byId("detail-title").textContent = "";
  byId("detail-items").replaceChildren();
  byId("detail-metadata").replaceChildren();
  if (restoreFocus) detailOpener?.focus();
  detailOpener = undefined;
}

function showDetailStatus(text) {
  detailStatus.textContent = text;
  detailStatus.hidden = !text;
}

function updateDetailMetadata(view, page) {
  const metadata = byId("detail-metadata");
  if (view.kind === "bucket") {
    const { ref, ...bucket } = page.bucket;
    metadata.replaceChildren(record("Bucket and conversation", { bucket, conversation: page.conversation }));
  } else if (view.kind === "context") {
    const { ref, ...transaction } = page.transaction;
    metadata.replaceChildren(record("Transaction", transaction));
  } else {
    const current = element("option", "Current session");
    current.value = "";
    const sessions = page.sessions.map((session) => {
      const option = element("option", session.id);
      option.value = session.ref;
      return option;
    });
    sessionSelect.replaceChildren(current, ...sessions);
    sessionSelect.value = view.sessionRef ?? "";
    sessionPicker.hidden = false;
    metadata.replaceChildren(paragraph("Showing " + (page.sessionId || "no recorded session"), "muted"));
  }
}

function appendDetailItems(items) {
  const fragment = document.createDocumentFragment();
  for (const item of items) {
    const row = element("li");
    const label = item?.kind ?? item?.message?.role ?? item?.type;
    const content = record(typeof label === "string" ? label : "Entry", item);
    content.open = true;
    row.append(content);
    fragment.append(row);
  }
  byId("detail-items").append(fragment);
}

async function readPage(view, cursor) {
  const params = new URLSearchParams({ limit: pageSize });
  if (cursor !== null) params.set("cursor", cursor);
  if (view.sessionRef) params.set("sessionId", view.sessionRef);
  return read(view.path + "?" + params, view.controller.signal);
}

async function requestDetail(view, append = false) {
  if (view.busy) {
    if (!append) view.pending = true;
    return;
  }
  view.busy = true;
  loadMore.disabled = true;
  try {
    if (append) {
      const page = await readPage(view, view.nextCursor);
      if (detail !== view) return;
      appendDetailItems(page.items);
      view.pages++;
      view.nextCursor = page.nextCursor;
    } else {
      const first = await readPage(view, null);
      const items = [...first.items];
      let nextCursor = first.nextCursor;
      let pages = 1;
      while (nextCursor !== null && pages < view.pages && detail === view) {
        const page = await readPage(view, nextCursor);
        items.push(...page.items);
        nextCursor = page.nextCursor;
        pages++;
      }
      if (detail !== view) return;
      updateDetailMetadata(view, first);
      byId("detail-items").replaceChildren();
      appendDetailItems(items);
      view.pages = pages;
      view.nextCursor = nextCursor;
    }
    loadMore.hidden = view.nextCursor === null;
    const empty = view.nextCursor === null ? "No entries yet." : "No entries on the pages loaded so far.";
    showDetailStatus(byId("detail-items").childElementCount ? "" : empty);
  } catch {
    if (detail === view) showDetailStatus("Unable to read this detail.");
  } finally {
    view.busy = false;
    if (detail === view) {
      loadMore.disabled = false;
      if (view.pending) {
        view.pending = false;
        void requestDetail(view);
      }
    }
  }
}

byId("close-detail").addEventListener("click", () => closeDetail(true));
loadMore.addEventListener("click", () => {
  if (detail?.nextCursor != null) void requestDetail(detail, true);
});
sessionSelect.addEventListener("change", () => {
  if (detail?.kind === "transcript") startDetail(detail.kind, detail.path, sessionSelect.value || undefined);
});
logout.addEventListener("click", async () => {
  logout.disabled = true;
  try {
    const response = await fetch("/v1/auth/logout", { method: "POST" });
    if (!response.ok && response.status !== 401) throw new Error("Sign out failed");
    location.replace("/");
  } catch {
    if (!expired) status.textContent = "Unable to sign out.";
  } finally {
    logout.disabled = false;
  }
});
void refresh();`}
</script>
</body>
</html>`;
}
