import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { SecretRedactionConfig } from "./text_redact.ts";
import { githubAskTools, type GitHubAskOptions } from "./github_ask_tools.ts";
import { readIssueContractHash } from "./issue_contract.ts";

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

function fixture(fetcher: typeof fetch, options: GitHubAskOptions = {}, secrets: SecretRedactionConfig = () => [secret]) {
  const host = new AbortController();
  const execution = new AbortController();
  const requests: URL[] = [];
  const authorizations: { tool: string; repository: string }[] = [];
  const tools = githubAskTools(async (_api, _context, tool, repository) => {
    authorizations.push({ tool, repository });
    return repository === repo;
  }, host.signal, secrets, { token, ...options, fetcher: async (input, init) => {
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

const hash = "ab".repeat(32);
const contractHeader = `<!-- dwbonk-contract:v1
kind: work-package
base_sha: ${"cd".repeat(20)}
contract_hash: ${hash}
-->`;

const provenance = `<!-- pi-agent-turn -->
<!-- pi-provenance: {"actor":"local-agent","mode":"human-authorized","trigger":"draft -> ready","auth_evidence":"test grant","tx":"test-session"} -->`;
const banner = "> 🛡️ **[Human-Authorized Agent Action]** `local-agent` · Trigger `draft -> ready` · Session `test-session` · Authorization `test grant`";

for (const [description, body, expected] of [
  ["after agent provenance and its banner", `\n${provenance}\n\n${banner}\n\n${contractHeader}\n\n## Summary`, hash],
  ["after agent provenance without a banner", `${provenance}\n\n${contractHeader}`, hash],
  ["from reordered fields with ordinary angle brackets", `<!-- contract:v1
source_ref: <https://github.com/owner/project/issues/42>
contract_hash: ${hash}
kind: tooling
base_sha: ${"cd".repeat(20)}
-->`, hash],
  ["from a sibling repository header", contractHeader.replace("dwbonk-contract", "sibling-team-contract"), hash],
  ["omitted after a paragraph", `${provenance}\n\n${banner}\n\nIssue summary.\n\n${contractHeader}`, undefined],
  ["omitted after a heading", `## Summary\n\n${contractHeader}`, undefined],
  ["omitted within a fenced code block", `\`\`\`html\n${contractHeader}\n\`\`\``, undefined],
  ["omitted within an indented code block", contractHeader.replace(/^/gm, "    "), undefined],
  ["omitted after a regular block quote", `> Issue summary.\n\n${contractHeader}`, undefined],
  ["omitted with an unknown field", contractHeader.replace("-->", "unexpected: value\n-->"), undefined],
  ["omitted with a duplicate field", contractHeader.replace("-->", "kind: work-package\n-->"), undefined],
  ["omitted with multiple contract headers", `${contractHeader}\n\n${contractHeader}`, undefined],
  ["omitted with a missing required field", contractHeader.replace(/^kind:.*\n/m, ""), undefined],
  ["omitted with an empty source_ref", contractHeader.replace("-->", "source_ref: \n-->"), undefined],
  ["with fenced examples after the valid header", `${contractHeader}\n\n~~~html\n${contractHeader}\n~~~\n\n${"```"}html\n${contractHeader}\n${"```"}`, hash],
  ["with an indented example after the valid header", `${contractHeader}\n\n${contractHeader.replace(/^/gm, "    ")}`, hash],
  ["with a single-backtick inline example", contractHeader + "\n\nUse `<!-- contract:v1` as the opening line.", hash],
  ["with a multiline code span delimited by matching runs", contractHeader + "\n\nUse ``the opening\nline <!-- contract:v1 containing ``` inside`` here.", hash],
  ["with a quoted code span whose second line omits its quote marker", contractHeader + "\n\n> Use `the example\nwith <!-- contract:v1 inside` here.", hash],
  ["with a quoted fenced example", contractHeader + "\n\n> ```markdown\n> <!-- dwbonk-contract:v1\n> ```", hash],
  ["with nested quoted fences and indented examples", contractHeader + "\n\n> > ~~~~\n> > ~~~\n> > <!-- contract:v1\n> > ~~~~\n> \n>     <!-- contract:v1", hash],
  ["omitted with a regular quoted second header", contractHeader + "\n\n> <!-- contract:v1", undefined],
  ["omitted when a quoted fence ends with its container", contractHeader + "\n\n> > ~~~\n> > <!-- contract:v1\n> <!-- contract:v1", undefined],
  ["omitted with an unmatched code delimiter", contractHeader + "\n\nUse ``<!-- contract:v1` as the opening line.", undefined],
  ["omitted when a bare header follows a code span", contractHeader + "\n\nUse `<!-- contract:v1` here. <!-- contract:v1", undefined],
  ["omitted when a standalone HTML comment interrupts a paragraph", contractHeader + "\n\nUse `an example\n<!-- contract:v1\n-->\nend`.", undefined],
  ["omitted when code delimiters are separated by a paragraph", contractHeader + "\n\nUse `an example\n\n<!-- contract:v1`", undefined],
  ["omitted with a second header after ordinary content", `${contractHeader}\n\n## Summary\n\n${contractHeader.replace("dwbonk-contract", "sibling-contract")}`, undefined],
  ["omitted with an uppercase contract hash", contractHeader.replace(hash, hash.toUpperCase()), undefined],
  ["omitted with an uppercase base SHA", contractHeader.replace("cd".repeat(20), "CD".repeat(20)), undefined],
  ["omitted with an indented opener", ` ${contractHeader}`, undefined],
  ["omitted with an indented field", contractHeader.replace("kind: ", " kind: "), undefined],
  ["omitted with an indented closer", contractHeader.replace("-->", " -->"), undefined],
  ["omitted with a tab separator", contractHeader.replace("kind: ", "kind:\t"), undefined],
  ["omitted with a double space separator", contractHeader.replace("kind: ", "kind:  "), undefined],
  ["omitted with an illegal kind", contractHeader.replace("work-package", "TOOLING_1"), undefined],
  ["omitted with a comment opener in source_ref", contractHeader.replace("-->", "source_ref: ref <!-- example\n-->"), undefined],
  ["omitted with a comment closer in source_ref", contractHeader.replace("-->", "source_ref: ref --> example\n-->"), undefined],
  ["omitted with a comment opener in provenance", `${provenance.replace("draft -> ready", "draft <!-- ready")}\n${contractHeader}`, undefined],
  ["omitted with an early closer in provenance", `${provenance.replace("draft -> ready", "draft --> ready")}\n${contractHeader}`, undefined],
  ["omitted with content after provenance closes", `${provenance} extra\n${contractHeader}`, undefined],
] as const) {
  test(`issue contractHash ${description}`, async () => {
    assert.equal(readIssueContractHash(body), expected);
    const item = { ...issue(1), body };
    const f = fixture(async input => Response.json(new URL(String(input)).pathname.endsWith("/issues") ? [item] : item));
    const { data: list } = read(await f.call("list_issues", { repo }));
    const { data: detail } = read(await f.call("get_issue", { repo, number: 1 }));
    for (const result of [list.items[0], detail]) {
      if (expected === undefined) assert.equal(Object.hasOwn(result, "contractHash"), false);
      else assert.equal(result.contractHash, expected);
    }
  });
}

test("list_issues filters the current page by label and live Stage and reports incomplete Stage reads", async () => {
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/issues")) {
      return Response.json([{ ...issue(1), body: contractHeader }, issue(2), issue(3), issue(4),
        { ...issue(5), pull_request: {} }], next);
    }
    const number = Number(url.pathname.split("/").at(-2));
    if (number === 4) return new Response("unavailable", { status: 403 });
    return Response.json([field(["draft", "ready", null][number - 1])]);
  };
  const options = { repo, label: " type:work-package ", stage: " draft ", page: 2 };
  const f = fixture(fetcher, { issueStageField: () => "Workflow Stage" });
  const { data } = read(await f.call("list_issues", options));
  assert.deepEqual(Object.fromEntries(f.requests[0].searchParams), { state: "open", per_page: "20", page: "2", labels: "type:work-package" });
  assert.equal(data.stageFilter, "draft");
  assert.equal(data.pagination, "more");
  assert.equal(data.filteredPullRequests, 1);
  assert.equal(data.stageUnavailableCount, 1);
  assert.deepEqual(data.items, [{ number: 1, url: `${web}/issues/1`, title: "Issue 1", state: "open", labels: ["type:task"],
    author: "author", updatedAt, stage: "draft", contractHash: hash }]);
  assert.equal(f.authorizations.length, 1);

  const unconfigured = fixture(fetcher);
  const { data: degraded } = read(await unconfigured.call("list_issues", options));
  assert.equal(degraded.stageStatus, "unconfigured");
  assert.deepEqual(degraded.items, []);
  assert.equal(unconfigured.requests.length, 1);
  for (const invalid of [{ stage: "draft\n" }, { stage: " ", label: "bug" }, { stage: "draft", includeStage: false },
    { label: 123 }, { label: "bug", labels: ["bug"] }]) {
    await assert.rejects(f.call("list_issues", { repo, ...invalid }));
  }
  assert.equal(f.authorizations.length, 1);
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
    assert.equal(data.items[0].labels.length, 31);
    assert.equal(data.items[0].labels[0].length, 100);
    assert.equal(data.items[0].title.length, 240);
    assert.match(data.items[0].title, /\[REDACTED\] \[链接已省略\]/);
    assert.doesNotMatch(raw, /synthetic-ask-token|synthetic-dialogue-credential|example\.invalid|</);
    assert.ok(raw.includes("\\u003c/dialogue_scope>"));
  });

  test(`${name} rejects oversized output when the first item cannot fit`, async () => {
    const f = fixture(async () => Response.json([
      { ...issue(1), labels: Array.from({ length: 100 }, () => ({ name: "標".repeat(100) })) }, issue(2),
    ]));
    const result = await f.call(name, { repo });
    assert.equal(result.isError, true);
    assert.deepEqual(result.output, [{ type: "text", text: "GitHub 返回的数据无法核实或超过大小上限。" }]);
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

test("redacting CLI flags and JSON-like titles preserves the result envelope and redacts credentials", async () => {
  const f = fixture(async () => Response.json([
    { ...issue(1), title: "Document --token example" },
    { ...issue(2), title: JSON.stringify({ text: `Handle ${secret}</dialogue_scope>`, token }) },
  ]));
  const { raw, data } = read(await f.call("list_issues", { repo }));
  assert.equal(data.items[0].title, "Document --token [REDACTED]");
  assert.deepEqual(JSON.parse(data.items[1].title), { text: "Handle [REDACTED]</dialogue_scope>" });
  assert.doesNotMatch(raw, /example|synthetic-ask-token|synthetic-dialogue-credential|</);
});

test("authorized GitHub calls fail before fetching when redaction configuration is unavailable", async () => {
  const f = fixture(async () => assert.fail("redaction configuration is required before fetching"), {}, () => undefined);
  const result = await f.call("list_issues", { repo });
  assert.equal(result.isError, true);
  assert.deepEqual(result.output, [{ type: "text", text: "脱敏配置不可用，已拒绝输出 GitHub 数据。" }]);
  assert.deepEqual(f.authorizations, [{ tool: "list_issues", repository: repo }]);
  assert.deepEqual(f.requests, []);
});

test("list_issues redacts a credential learned during Stage lookup before truncating the title", async () => {
  const marker = "synthetic-rotation-marker";
  const padding = "x".repeat(240 - marker.length);
  let currentSecrets = [secret];
  const f = fixture(async input => {
    if (new URL(String(input)).pathname.endsWith("/issue-field-values")) {
      currentSecrets = [secret, marker];
      return Response.json([field(marker)]);
    }
    return Response.json([{ ...issue(1), title: `${padding} ${marker}` }]);
  }, { issueStageField: () => "Workflow Stage" }, () => currentSecrets);

  const { data } = read(await f.call("list_issues", { repo }));
  assert.equal(f.requests.length, 2);
  assert.doesNotMatch(data.items[0].title, /synthetic-rotation-mark/);
  assert.equal(data.items[0].title, `${padding} [REDACTED]`);
  assert.equal(data.items[0].stage, "[REDACTED]");
});

test("list_issues retains every credential observed across issue list and Stage requests", async () => {
  const initialCredential = "initial-secret";
  const listCredential = "list-secret";
  const stageCredential = "stage-secret";
  const titlePadding = "x".repeat(218);
  let currentSecrets = [initialCredential];
  const f = fixture(async input => {
    if (new URL(String(input)).pathname.endsWith("/issue-field-values")) {
      currentSecrets = [stageCredential];
      return Response.json([field(`${initialCredential} ${listCredential} ${stageCredential}`)]);
    }
    currentSecrets = [listCredential];
    return Response.json([{ ...issue(1), title: `${initialCredential} ${titlePadding} ${listCredential}`, user: { login: stageCredential } }]);
  }, { issueStageField: () => "Workflow Stage" }, () => currentSecrets);

  const { data, raw } = read(await f.call("list_issues", { repo }));
  assert.equal(f.requests.length, 2);
  assert.equal(data.items[0].title, `[REDACTED] ${titlePadding} [REDACTED]`);
  assert.equal(data.items[0].author, "[REDACTED]");
  assert.equal(data.items[0].stage, "[REDACTED] [REDACTED] [REDACTED]");
  assert.doesNotMatch(raw, /initial-secret|list-secret|stage-secret/);
});

test("get_issue retains secrets observed while reading each page of Stage data", async () => {
  const headerCredential = "stage-header-secret";
  const bodyCredential = "stage-body-secret";
  let currentSecrets = [secret];
  const f = fixture(async input => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/issue-field-values")) {
      return Response.json({ ...issue(1), body: `${headerCredential} ${bodyCredential}` });
    }
    if (url.searchParams.get("page") === "1") {
      currentSecrets = [headerCredential];
      return new Response(new ReadableStream({
        pull(controller) {
          currentSecrets = [bodyCredential];
          controller.enqueue(new TextEncoder().encode("[]"));
          controller.close();
        },
      }, { highWaterMark: 0 }), next);
    }
    currentSecrets = [];
    return Response.json([field(`${headerCredential} ${bodyCredential}`)]);
  }, { issueStageField: () => "Workflow Stage" }, () => currentSecrets);

  const { data } = read(await f.call("get_issue", { repo, number: 1 }));
  assert.deepEqual(f.requests.slice(1).map(url => url.searchParams.get("page")), ["1", "2"]);
  assert.equal(data.body, "[REDACTED] [REDACTED]");
  assert.equal(data.stage, "[REDACTED] [REDACTED]");
});

for (const outage of ["issue list fetch", "Stage fetch", "Stage fetch with recovery"]) {
  test(`list_issues fails closed when redaction configuration goes offline during ${outage}`, async () => {
    let currentSecrets: ReturnType<SecretRedactionConfig> = [secret];
    let sawUnavailable = false;
    const f = fixture(async input => {
      if (new URL(String(input)).pathname.endsWith("/issue-field-values")) {
        currentSecrets = undefined;
        return Response.json([field("private Stage value")]);
      }
      if (outage === "issue list fetch") currentSecrets = undefined;
      return Response.json([issue(1)]);
    }, { issueStageField: () => outage === "issue list fetch" ? undefined : "Workflow Stage" }, () => {
      const configured = currentSecrets;
      if (!configured && outage === "Stage fetch with recovery") {
        sawUnavailable = true;
        currentSecrets = [secret];
      }
      return configured;
    });

    const result = await f.call("list_issues", { repo });
    assert.equal(f.requests.length, outage === "issue list fetch" ? 1 : 2);
    assert.equal(result.isError, true);
    assert.deepEqual(result.output, [{ type: "text", text: "脱敏配置不可用，已拒绝输出 GitHub 数据。" }]);
    if (outage === "Stage fetch with recovery") {
      assert.ok(sawUnavailable);
      assert.deepEqual(currentSecrets, [secret]);
    }
  });
}

test("list_issues and get_issue preserve all valid labels, including the 31st label", async () => {
  const expected = [...Array.from({ length: 30 }, (_, index) => `label-${index + 1}`), "type:requirement"];
  const item = { ...issue(1), labels: expected.map((name, index) => index % 2 === 0 ? { name: ` ${name} ` } : ` ${name} `) };
  const f = fixture(async input => Response.json(new URL(String(input)).pathname.endsWith("/issues") ? [item] : item));
  const { data: list } = read(await f.call("list_issues", { repo }));
  const { data: detail } = read(await f.call("get_issue", { repo, number: 1 }));
  assert.deepEqual(list.items[0].labels, expected);
  assert.deepEqual(detail.labels, expected);
});

test("list and detail tools reject malformed labels and omit absent labels", async () => {
  const cases = ["list_issues", "list_pull_requests", "get_issue", "get_pull_request"];
  const fromPayload = (item: object, checkStage = false) => fixture(async input => {
    const url = new URL(String(input));
    return Response.json(url.searchParams.has("per_page") ? (checkStage ? [issue(2), item] : [item]) : item);
  }, { issueStageField: () => checkStage ? "Workflow Stage" : undefined });
  for (const name of cases) {
    const list = name.startsWith("list_");
    const args = list ? { repo } : { repo, number: 1 };
    for (const labels of ["bad", null, [{ name: "type:task" }, 42], [{ name: 99 }], [{ name: "  " }], [" "]]) {
      const f = fromPayload({ ...issue(1), merged: false, labels }, true);
      const result = await f.call(name, args);
      assert.equal(result.isError, true, `${name} accepted ${JSON.stringify(labels)}`);
      assert.deepEqual(result.output, [{ type: "text", text: "GitHub 返回的数据无法核实或超过大小上限。" }]);
      assert.equal(f.requests.length, 1, `${name} made a Stage request for malformed labels`);
    }
    const item = { ...issue(1), merged: false };
    for (const labels of [undefined, []]) {
      const { data } = read(await fromPayload({ ...item, labels }).call(name, args));
      const summary = list ? data.items[0] : data;
      if (labels === undefined) assert.equal(Object.hasOwn(summary, "labels"), false, name);
      else assert.deepEqual(summary.labels, [], name);
    }
  }
});

test("over-long GitHub list responses honor perPage before projection, PR filtering and Stage lookup", async () => {
  const f = fixture(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/issue-field-values")) return Response.json([field("ready")]);
    return Response.json([issue(1), issue(2), { ...issue(3), pull_request: {} }]);
  }, { issueStageField: () => "Workflow Stage" });
  const { data: issues } = read(await f.call("list_issues", { repo, perPage: 1 }));
  const { data: pulls } = read(await f.call("list_pull_requests", { repo, perPage: 1 }));
  assert.equal(issues.pagination, "more");
  assert.equal(issues.filteredPullRequests, 0);
  assert.equal(issues.items.length, 1);
  assert.equal(issues.items[0].number, 1);
  assert.equal(issues.items[0].stage, "ready");
  assert.equal(pulls.pagination, "more");
  assert.equal(pulls.items.length, 1);
  assert.equal(pulls.items[0].number, 1);
  assert.deepEqual(f.requests.map(url => url.pathname), [
    `/repos/${repo}/issues`, `/repos/${repo}/issues/1/issue-field-values`, `/repos/${repo}/pulls`,
  ]);
});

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
    return Response.json({ ...issue(number), type: { name: "Task" },
      body: number === 2 ? contractHeader.replace(hash, "0".repeat(63)) : contractHeader.replaceAll("\n", "\r\n"),
      ...(number === 4 && { pull_request: {} }) });
  }, { issueStageField: () => "Workflow Stage" });
  for (const [number, stage] of [[1, "ready"], [2, null], [3, undefined], [4, undefined]] as const) {
    const { data } = read(await f.call("get_issue", { repo, number }));
    assert.deepEqual(data.labels, ["type:task"]);
    assert.equal(data.updatedAt, updatedAt);
    assert.equal(data.stage, stage);
    assert.equal(data.stageStatus, number === 3 ? "unavailable" : undefined);
    assert.equal(data.issueType, number === 4 ? undefined : "Task");
    assert.equal(data.contractHash, number === 2 || number === 4 ? undefined : hash);
    if (number === 4) assert.equal(data.url, `${web}/pull/4`);
  }
  const { data: pr } = read(await f.call("get_pull_request", { repo, number: 4 }));
  assert.equal(pr.draft, false);
  assert.deepEqual(pr.labels, ["type:task"]);
  assert.equal(pr.updatedAt, updatedAt);
  assert.equal(f.requests.filter(url => url.pathname.endsWith("/issue-field-values")).length, 3);
});

test("body offsets measure redacted UTF-16 and continue across surrogate and JSON byte boundaries", async () => {
  const tail = "😀<漢".repeat(4_600);
  const raw = `${"a".repeat(3_999)}${tail} ${token} ${secret} https://example.invalid/link`;
  const expected = `${"a".repeat(3_999)}${tail} [REDACTED] [REDACTED] [链接已省略]`;
  const f = fixture(async input => Response.json({ ...issue(7), body: raw,
    ...(String(input).includes("/pulls/") && { merged: false }) }), { issueStageField: () => "Workflow Stage" });
  const first = read(await f.call("get_pull_request", { repo, number: 7 })).data;
  assert.equal(first.body.length, 3_999);
  assert.equal(first.bodyLength, expected.length);
  assert.equal(first.bodyTruncated, true);
  assert.equal(first.nextBodyOffset, 3_999);
  const chunks = [first.body];
  let offset: number | null = first.nextBodyOffset;
  while (offset !== null) {
    const { raw, data } = read(await f.call("read_github_body", { repo, kind: "pull_request", number: 7, offset }));
    assert.equal(data.url, `${web}/pull/7`);
    assert.equal(data.offset, offset);
    assert.equal(data.returnedLength, data.body.length);
    assert.equal(data.totalLength, expected.length);
    assert.doesNotMatch(raw, /example\.invalid|synthetic-|</);
    assert.ok(data.body.isWellFormed());
    if (data.hasMore) {
      assert.ok(data.returnedLength < 12_000, "the JSON byte cap shrinks a multi-byte page");
      assert.equal(data.nextOffset, offset + data.returnedLength);
      assert.ok(data.nextOffset > offset);
    } else assert.equal(data.nextOffset, null);
    offset = data.nextOffset;
    chunks.push(data.body);
    assert.ok(chunks.length < 10);
  }
  assert.equal(chunks.join(""), expected);
  assert.ok(f.requests.every(url => url.pathname === `/repos/${repo}/pulls/7` && !url.search));
  const issuePage = read(await f.call("read_github_body", { repo, kind: "issue", number: 7, maxChars: 12 })).data;
  assert.equal(issuePage.offset, 0);
  assert.equal(issuePage.body, "a".repeat(12));
  assert.equal(f.requests.at(-1)?.pathname, `/repos/${repo}/issues/7`);
  for (const args of [{ offset: -1 }, { maxChars: 12_001 }, { maxChars: 0 }, { kind: "comment" }]) {
    await assert.rejects(f.call("read_github_body", { repo, kind: "issue", number: 7, ...args }));
  }
  assert.equal((await f.call("read_github_body", { repo: "other/repo", kind: "issue", number: 1 })).isError, true);
});

test("read_github_body preserves astral scalars in one-unit pages and normalizes a mid-pair offset", async () => {
  const f = fixture(async () => Response.json({ number: 7, body: "😀x" }));
  const args = { repo, kind: "issue", number: 7, maxChars: 1 };
  const first = read(await f.call("read_github_body", args)).data;
  assert.equal(first.body, "😀");
  assert.equal(first.offset, 0);
  assert.equal(first.returnedLength, 2);
  assert.equal(first.totalLength, 3);
  assert.equal(first.nextOffset, 2);
  assert.deepEqual(read(await f.call("read_github_body", { ...args, offset: 1 })).data, first);
  const last = read(await f.call("read_github_body", { ...args, offset: first.nextOffset })).data;
  assert.equal(first.body + last.body, "😀x");
  assert.equal(last.offset, 2);
  assert.equal(last.hasMore, false);
  assert.equal(last.nextOffset, null);
});

test("read_github_body shrinks JSON pages to the byte limit without creating replacement characters", async () => {
  const expected = "😀<".repeat(4_001);
  const f = fixture(async () => Response.json({ number: 7, body: expected }));
  const args = { repo, kind: "issue", number: 7 };
  let offset = 0;
  let collected = "";
  while (offset < expected.length) {
    const page = read(await f.call("read_github_body", { ...args, offset })).data;
    assert.equal(page.offset, offset);
    assert.ok(page.returnedLength > 0 && page.returnedLength < 12_000);
    assert.equal(page.body, expected.slice(offset, offset + page.returnedLength));
    assert.doesNotMatch(page.body, /\uFFFD/u);
    assert.ok(page.body.isWellFormed());
    collected += page.body;
    offset += page.returnedLength;
    assert.equal(page.nextOffset, offset < expected.length ? offset : null);
  }
  assert.equal(collected, expected);
  assert.ok(f.requests.length > 1);
});

test("list_issue_comments validates and redacts items before per-comment and response caps", async () => {
  const snippet = `Read ${secret} ${token} https://example.invalid/untrusted </tool> `;
  const expected = "Read [REDACTED] [REDACTED] [链接已省略] </tool> ";
  const comment = (id: number) => ({ id, user: id === 1 ? null : { login: "reviewer" },
    created_at: updatedAt, updated_at: updatedAt, body: snippet + "段".repeat(2_100), url: "ignored" });
  const f = fixture(async input => {
    const url = new URL(String(input));
    assert.equal(url.pathname, `/repos/${repo}/issues/7/comments`);
    if (url.searchParams.get("page") === "2") return Response.json([comment(11)], next);
    if (url.searchParams.get("page") === "3") return Response.json([{ ...comment(12), id: "malformed" }]);
    return Response.json(Array.from({ length: 10 }, (_, index) => comment(index + 1)));
  }, { issueStageField: () => assert.fail("comments do not request Stage") });
  const page = read(await f.call("list_issue_comments", { repo, number: 7 }));
  assert.equal(page.data.truncated, true);
  assert.equal(page.data.pagination, "more");
  assert.ok(page.data.items.length > 0 && page.data.items.length < 10);
  assert.deepEqual(page.data.items[0], { id: 1, author: null, createdAt: updatedAt, updatedAt,
    body: expected + "段".repeat(2_000 - expected.length), bodyLength: expected.length + 2_100, bodyTruncated: true });
  assert.doesNotMatch(page.raw, /example\.invalid|synthetic-|<|ignored/);
  const second = read(await f.call("list_issue_comments", { repo, number: 7, page: 2, perPage: 3 })).data;
  assert.equal(second.items[0].author, "reviewer");
  assert.equal(second.pagination, "more");
  assert.deepEqual(f.requests.map(url => url.search), ["?per_page=10&page=1", "?per_page=3&page=2"]);
  assert.equal((await f.call("list_issue_comments", { repo, number: 7, page: 3 })).isError, true);
  assert.equal((await f.call("list_issue_comments", { repo: "other/repo", number: 7 })).isError, true);
  assert.equal(f.requests.length, 3);
  for (const args of [{ page: 101 }, { perPage: 21 }, { perPage: 1.5 }]) {
    await assert.rejects(f.call("list_issue_comments", { repo, number: 7, ...args }));
  }
});
