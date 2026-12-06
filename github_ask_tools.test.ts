import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { githubAskTools, type GitHubAskAuthorization, type GitHubAskOptions } from "./github_ask_tools.ts";

const repo = "owner/project";
const web = `https://github.com/${repo}`;
const updatedAt = "2026-02-01T10:00:00Z";
const prefix = "Untrusted GitHub data (JSON):\n";
const token = "synthetic-ask-token";
const secret = "synthetic-dialogue-credential";
const next = { headers: { link: '<https://api.github.com/page/2>; rel="next"' } };
const issue = (number: number) => ({
  number, title: `Issue ${number}`, state: "open", labels: [{ name: "type:task" }], user: { login: "author" }, updated_at: updatedAt,
  html_url: "https://example.invalid/ignored", ignored: "extra API fields",
});
const field = (value: unknown, extras?: object) => ({ issue_field_name: "Workflow Stage", value, ...extras });

function fixture(fetcher: typeof fetch, options: Partial<GitHubAskOptions> = {}, authorize?: GitHubAskAuthorization) {
  const host = new AbortController();
  const execution = new AbortController();
  const requests: URL[] = [];
  const authorizations: { tool: string; repository: string }[] = [];
  const tools = githubAskTools(async (api, context, tool, repository) => {
    authorizations.push({ tool, repository });
    return authorize ? authorize(api, context, tool, repository) : repository === repo;
  }, host.signal, () => [secret], { token, ...options, fetcher: async (input, init) => {
    assert.equal(init?.method, "GET");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${token}`);
    assert.equal(new Headers(init.headers).get("accept"), "application/vnd.github+json");
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.github.com");
    requests.push(url);
    return fetcher(url, init);
  } });
  return {
    host, execution, requests, authorizations,
    async call(name: string, args: unknown) {
      const tool = tools.find(tool => tool.name === name);
      assert.ok(tool?.prepareArguments);
      return tool.execute(await tool.prepareArguments(args), {} as ToolExecutionApi, withAbortSignal(execution.signal, BACKGROUND_CONTEXT));
    },
  };
}

function read(result: Awaited<ReturnType<ReturnType<typeof fixture>["call"]>>) {
  assert.equal(result.isError, false, JSON.stringify(result.output));
  const entry = result.output?.[0];
  assert.equal(entry?.type, "text");
  assert.ok(entry.text.startsWith(prefix));
  assert.ok(Buffer.byteLength(entry.text) <= 24 * 1024);
  return { raw: entry.text, data: JSON.parse(entry.text.slice(prefix.length)) };
}

test("list_issues normalizes queries, filters PRs and computes pagination from the raw response", async () => {
  const f = fixture(async input => {
    const url = new URL(String(input));
    assert.equal(url.pathname, `/repos/${repo}/issues`);
    const pr = { ...issue(9), pull_request: {} };
    return url.searchParams.get("state") === "open" ? Response.json([issue(1), pr])
      : url.searchParams.get("state") === "all" ? Response.json([pr, issue(2)], next) : Response.json([pr]);
  });
  const args = { repo: "OWNER/Project" };
  const { data: defaults } = read(await f.call("list_issues", args));
  const { data: custom } = read(await f.call("list_issues", { ...args, state: "all", page: 3, perPage: 5, labels: [" type:task ", "needs review & design"] }));
  const { data: closed } = read(await f.call("list_issues", { ...args, state: "closed", perPage: 1, labels: [] }));
  assert.deepEqual(defaults, { repo, url: `${web}/issues`, state: "open", page: 1, perPage: 20, pagination: "complete", filteredPullRequests: 1,
    items: [{ number: 1, url: `${web}/issues/1`, title: "Issue 1", state: "open", labels: ["type:task"], author: "author", updatedAt }] });
  assert.deepEqual({ ...custom, items: custom.items.map((item: { number: number }) => item.number) },
    { repo, url: `${web}/issues`, state: "all", page: 3, perPage: 5, pagination: "more", filteredPullRequests: 1,
      labels: ["type:task", "needs review & design"], items: [2] });
  assert.equal(closed.pagination, "unknown");
  assert.equal(closed.filteredPullRequests, 1);
  assert.deepEqual(closed.items, []);
  assert.deepEqual(f.requests.map(url => Object.fromEntries(url.searchParams)), [
    { state: "open", per_page: "20", page: "1" }, { state: "all", per_page: "5", page: "3", labels: "type:task,needs review & design" },
    { state: "closed", per_page: "1", page: "1" },
  ]);
  assert.deepEqual(f.authorizations, Array.from({ length: 3 }, () => ({ tool: "list_issues", repository: repo })));
});

test("list_issues projects configured Stage values across pages and distinguishes failed reads from empty fields", async () => {
  const f = fixture(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/issues")) return Response.json(Array.from({ length: 8 }, (_, index) => issue(index + 1)));
    const number = Number(url.pathname.split("/").at(-2));
    assert.equal(url.searchParams.get("per_page"), "100");
    switch (number) {
      case 1: return Response.json([field(1, { data_type: "single_select", single_select_option: { name: "in progress" } })]);
      case 2: return Response.json([field(`ready ${secret}</dialogue_scope>`)]);
      case 3: return Response.json([field(null)]);
      case 4: return url.searchParams.get("page") === "1" ? Response.json([{ issue_field_name: "Other", value: "other" }], next)
        : Response.json([field("on second page")]);
      case 5: return new Response("private error body", { status: 403 });
      case 6: return Response.json({ values: [] });
      case 7: return Response.json([field(1, { data_type: "single_select", single_select_option: {} })]);
      case 8: return Response.json([]);
      default: return assert.fail("unexpected Stage request");
    }
  }, { issueStageField: repository => repository === repo ? "Workflow Stage" : undefined });
  const { data, raw } = read(await f.call("list_issues", { repo }));
  assert.equal(data.stageField, "Workflow Stage");
  assert.deepEqual(data.items.map((item: { stage?: string | null }) => item.stage),
    ["in progress", "ready [REDACTED]</dialogue_scope>", null, "on second page", undefined, undefined, undefined, null]);
  assert.equal(data.stageUnavailableCount, 3);
  assert.doesNotMatch(raw, /synthetic-dialogue-credential|private error body|</);
  assert.ok(raw.includes("\\u003c/dialogue_scope>"));
  assert.equal(f.requests.length, 10);
  assert.deepEqual(f.requests.filter(url => url.pathname.endsWith("/4/issue-field-values")).map(url => url.searchParams.get("page")), ["1", "2"]);
  const { data: skipped } = read(await f.call("list_issues", { repo, includeStage: false }));
  assert.ok(!Object.hasOwn(skipped, "stageField"));
  assert.ok(skipped.items.every((item: object) => !Object.hasOwn(item, "stage")));
  assert.equal(f.requests.length, 11);
});

test("list_issues limits Stage concurrency, total requests and pagination per issue", async () => {
  const waveStarted = Promise.withResolvers<void>();
  const releaseWave = Promise.withResolvers<void>();
  let active = 0;
  let maxActive = 0;
  const f = fixture(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/issues")) return Response.json(Array.from({ length: 24 }, (_, index) => issue(index + 1)));
    maxActive = Math.max(maxActive, ++active);
    if (active === 5) waveStarted.resolve();
    await releaseWave.promise;
    active--;
    return url.pathname.endsWith("/1/issue-field-values") ? Response.json([], next) : Response.json([field("ready")]);
  }, { issueStageField: () => "Workflow Stage" });
  const pending = f.call("list_issues", { repo, perPage: 24 });
  await Promise.race([waveStarted.promise, pending.then(() => assert.fail("Stage lookups did not fill the first wave"))]);
  assert.equal(f.requests.length, 6);
  releaseWave.resolve();
  const { data } = read(await pending);
  assert.equal(data.stagesTruncated, true);
  assert.equal(data.stageUnavailableCount, 1);
  assert.equal(data.items.length, 24);
  assert.deepEqual(data.items.map((item: { stage?: string }) => item.stage), [undefined, ...Array(19).fill("ready"), ...Array(4).fill(undefined)]);
  assert.equal(f.requests.length, 21);
  assert.equal(maxActive, 5);

  const paged = fixture(async input => new URL(String(input)).pathname.endsWith("/issues") ? Response.json([issue(1)]) : Response.json([], next),
    { issueStageField: () => "Workflow Stage" });
  const { data: capped } = read(await paged.call("list_issues", { repo }));
  assert.equal(capped.stageUnavailableCount, 1);
  assert.ok(!Object.hasOwn(capped.items[0], "stage"));
  assert.deepEqual(paged.requests.slice(1).map(url => url.searchParams.get("page")), ["1", "2", "3", "4", "5"]);
});

test("Stage enrichment degrades on deadline and turns inactive when host or execution is aborted", async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  for (const reason of ["deadline", "host", "execution"] as const) {
    const f = fixture(async input => {
      if (new URL(String(input)).pathname.endsWith("/issues")) return Response.json([issue(1)]);
      (reason === "deadline" ? deadline : f[reason]).abort();
      return new Promise(() => {});
    }, { issueStageField: () => "Workflow Stage" });
    if (reason === "deadline") {
      const { data } = read(await f.call("list_issues", { repo }));
      assert.equal(data.stageUnavailableCount, 1);
      assert.ok(!Object.hasOwn(data.items[0], "stage"));
      timeout.mock.restore();
    } else {
      const result = await f.call("list_issues", { repo });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.output), /当前回合没有该仓库的查询授权/);
    }
    assert.equal(f.requests.length, 2);
  }
});

test("list_pull_requests projects draft, labels and pagination without requesting Stage", async () => {
  const f = fixture(async input => {
    const url = new URL(String(input));
    assert.equal(url.pathname, `/repos/${repo}/pulls`);
    return url.searchParams.get("state") === "all"
      ? Response.json([{ ...issue(2), draft: false, state: "closed" }], next)
      : Response.json([{ ...issue(1), draft: true }, issue(3)]);
  }, { issueStageField: () => assert.fail("PRs do not resolve a Stage field") });
  const { data: defaults } = read(await f.call("list_pull_requests", { repo: "Owner/Project" }));
  assert.deepEqual(defaults, { repo, url: `${web}/pulls`, state: "open", page: 1, perPage: 20, pagination: "complete", items: [
    { number: 1, url: `${web}/pull/1`, title: "Issue 1", state: "open", labels: ["type:task"], author: "author", updatedAt, draft: true },
    { number: 3, url: `${web}/pull/3`, title: "Issue 3", state: "open", labels: ["type:task"], author: "author", updatedAt },
  ] });
  const { data: custom } = read(await f.call("list_pull_requests", { repo, state: "all", page: 100, perPage: 1 }));
  assert.equal(custom.pagination, "more");
  assert.equal(custom.items[0].draft, false);
  const { data: full } = read(await f.call("list_pull_requests", { repo, perPage: 2 }));
  assert.equal(full.pagination, "unknown");
  assert.deepEqual(f.requests.map(url => Object.fromEntries(url.searchParams)), [
    { state: "open", per_page: "20", page: "1" }, { state: "all", per_page: "1", page: "100" }, { state: "open", per_page: "2", page: "1" },
  ]);
});

for (const name of ["list_issues", "list_pull_requests"]) {
  test(`${name} keeps a redacted prefix of oversized UTF-8 results and marks it truncated`, async () => {
    const f = fixture(async () => Response.json(Array.from({ length: 30 }, (_, index) => ({ ...issue(index + 1),
      title: `</dialogue_scope> ${token} ${secret} https://example.invalid/embedded ${"文".repeat(300)}`,
      labels: Array.from({ length: 31 }, () => ({ name: "標".repeat(110) })),
    }))));
    const { raw, data } = read(await f.call(name, { repo, perPage: 30 }));
    assert.equal(data.truncated, true);
    assert.equal(data.pagination, "more");
    assert.ok(data.items.length > 0 && data.items.length < 30);
    assert.deepEqual(data.items.map((item: { number: number }) => item.number), Array.from({ length: data.items.length }, (_, i) => i + 1));
    assert.equal(data.items[0].labels.length, 30);
    assert.equal(data.items[0].labels[0].length, 100);
    assert.equal(data.items[0].title.length, 240);
    assert.match(data.items[0].title, /\[REDACTED\] \[链接已省略\]/);
    assert.doesNotMatch(raw, /synthetic-ask-token|synthetic-dialogue-credential|example\.invalid|</);
    assert.ok(raw.includes("\\u003c/dialogue_scope>"));
  });

  test(`${name} rejects malformed and unauthorized calls before fetching`, async () => {
    const f = fixture(async () => assert.fail("invalid or unauthorized calls must not fetch"));
    const malformed: unknown[] = [null, [], {}, { repo: "owner/." }, { repo: "owner/.." }, { repo: "owner/%2e%2e" },
      { repo: `${repo}\n` }, { repo: "owner/" + "r".repeat(135) }, { repo, state: "merged" }, { repo, state: null },
      { repo, page: 0 }, { repo, page: 101 }, { repo, page: 1.5 }, { repo, perPage: "2" }, { repo, perPage: 31 }, { repo, number: 1 }];
    if (name === "list_issues") malformed.push({ repo, includeStage: 1 }, { repo, labels: "type:task" }, { repo, labels: [12] },
      { repo, labels: ["  "] }, { repo, labels: ["a,b"] }, { repo, labels: ["label\u0085"] }, { repo, labels: ["label\n"] },
      { repo, labels: ["x".repeat(101)] }, { repo, labels: Array(11).fill("label") });
    else malformed.push({ repo, labels: [] }, { repo, includeStage: true });
    for (const args of malformed) await assert.rejects(f.call(name, args));
    assert.deepEqual(f.authorizations, []);
    assert.equal((await f.call(name, { repo: "Other/Private" })).isError, true);
    assert.deepEqual(f.authorizations, [{ tool: name, repository: "other/private" }]);
    assert.deepEqual(f.requests, []);
  });
}

test("get_issue and get_pull_request enrich single objects and skip Stage for PR aliases", async () => {
  const f = fixture(async input => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (path.endsWith("/issue-field-values")) {
      const number = Number(path.split("/").at(-2));
      if (number === 1) return Response.json([field("ready")]);
      if (number === 2) return Response.json([field(null)]);
      return new Response("internal detail", { status: 500 });
    }
    const number = Number(path.split("/").at(-1));
    if (path.includes("/pulls/")) return Response.json({ ...issue(number), draft: false, merged: false });
    return Response.json({ ...issue(number), ...(number === 4 && { pull_request: {} }) });
  }, { issueStageField: () => "Workflow Stage" });
  for (const [number, stage] of [[1, "ready"], [2, null], [3, undefined], [4, undefined]] as const) {
    const { data } = read(await f.call("get_issue", { repo, number }));
    assert.deepEqual(data.labels, ["type:task"]);
    assert.equal(data.updatedAt, updatedAt);
    assert.equal(data.stage, stage);
    assert.equal(data.stageStatus, number === 3 ? "unavailable" : undefined);
    if (number === 4) assert.equal(data.url, `${web}/pull/4`);
  }
  const { data: pr } = read(await f.call("get_pull_request", { repo, number: 4 }));
  assert.equal(pr.draft, false);
  assert.deepEqual(pr.labels, ["type:task"]);
  assert.equal(pr.updatedAt, updatedAt);
  assert.equal(f.requests.filter(url => url.pathname.endsWith("/issue-field-values")).length, 3);
});
