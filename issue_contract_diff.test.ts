import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readIssueContractHash } from "./issue_contract.ts";

// The reference implementation lives in the target repo. It is only available on a machine that
// has that sibling checkout; deterministic expectations below stay authoritative everywhere.
const siblingRepo = "/Volumes/Shuttle/projects/hardpixel-games/dwbonk-design";
const ticketPy = join(siblingRepo, "tools", "ticket.py");
const oracleUnavailable = existsSync(ticketPy) ? undefined : `${ticketPy} is not on this machine`;
// The kinds `tools/ticket.py` accepts; the dwbonk-design workflow declares the same list.
const kinds = ["design-proposal", "design-feedback", "tooling", "work-package", "test"];

const hash = "ab".repeat(32);
const baseSha = "cd".repeat(20);
const header = (marker = "dwbonk-contract:v1", kind = "work-package") =>
  `<!-- ${marker}\nkind: ${kind}\nbase_sha: ${baseSha}\ncontract_hash: ${hash}\n-->`;
const otherNamespace = header("another-contract:v1", "tooling");
const second = "<!-- dwbonk-contract:v2 -->";
const provenance = `<!-- pi-agent-turn -->
<!-- pi-provenance: {"actor":"local-agent","mode":"human-authorized","trigger":"draft -> ready","auth_evidence":"test grant","tx":"test-session"} -->`;
const banner = "> 🛡️ **[Human-Authorized Agent Action]** `local-agent` · Trigger `draft -> ready` · Session `test-session` · Authorization `test grant`";

// Expected values come from the target repo rules (`tools/ticket.py` `read_header` over a CommonMark
// AST): only `<!-- dwbonk-contract:v1` opens a contract, only real `<!-- dwbonk-contract:` HTML
// comments count as duplicates, any malformed or unsupported field fails closed. `generic` records
// the historical regex behaviour when no namespace is configured, which stays unchanged: it only
// recognises `...contract:v1` markers and treats any prose mention as a duplicate.
type Vector = { name: string; body: string; dwbonk: string | undefined; generic: string | undefined };
const vectors: Vector[] = [
  { name: "a valid dwbonk-contract:v1 header", body: header(), dwbonk: hash, generic: hash },
  {
    name: "a valid header with an unrelated namespace comment in the body",
    body: `${header()}\n\n## 关联\n\n- 兼容同名契约头。\n\n${otherNamespace}`,
    dwbonk: hash, generic: undefined,
  },
  { name: "a wrong-namespace header", body: otherNamespace, dwbonk: undefined, generic: hash },
  { name: "a duplicate dwbonk-contract:v1 header", body: `${header()}\n\n${header()}`, dwbonk: undefined, generic: undefined },
  { name: "a duplicate dwbonk-contract:v2 header", body: `${header()}\n\n${header("dwbonk-contract:v2", "tooling")}`, dwbonk: undefined, generic: hash },
  {
    name: "a header after pi provenance and its authorization banner",
    body: `\n${provenance}\n\n${banner}\n\n${header()}\n\n## 问题与调研依据`,
    dwbonk: hash, generic: hash,
  },
  { name: "a fenced example after the valid header", body: `${header()}\n\n~~~html\n${header()}\n~~~`, dwbonk: hash, generic: hash },
  { name: "only a fenced header", body: `\`\`\`html\n${header()}\n\`\`\``, dwbonk: undefined, generic: undefined },
  { name: "only a plain generic contract:v1 header", body: header("contract:v1"), dwbonk: undefined, generic: hash },
  { name: "a header with a malformed field", body: header().replace("-->", "unexpected: value\n-->"), dwbonk: undefined, generic: undefined },
  { name: "a header without contract_hash", body: header().replace(/^contract_hash:.*\n/m, ""), dwbonk: undefined, generic: undefined },
  { name: "an inline code-span example after the valid header", body: `${header()}\n\n用 \`<!-- dwbonk-contract:v1\` 作为首行。`, dwbonk: hash, generic: hash },
  { name: "a header declaring an unsupported kind", body: header("dwbonk-contract:v1", "unknown"), dwbonk: undefined, generic: hash },
  { name: "a header declaring an uppercase kind", body: header("dwbonk-contract:v1", "TOOLING"), dwbonk: undefined, generic: undefined },
  { name: "a backslash-escaped marker in prose", body: `${header()}\n\nExample: \\<!-- dwbonk-contract:v2 -->`, dwbonk: hash, generic: hash },
  { name: "a marker inside a link reference definition title", body: `${header()}\n\n[example]: https://example.test "${second}"`, dwbonk: hash, generic: hash },
  { name: "a marker inside a single-quoted reference title", body: `${header()}\n\n[example]: https://example.test '${second}'`, dwbonk: hash, generic: hash },
  { name: "a marker inside a parenthesized reference title", body: `${header()}\n\n[example]: https://example.test (${second})`, dwbonk: hash, generic: hash },
  { name: "a marker inside a reference title on the next line", body: `${header()}\n\n[example]: https://example.test\n"${second}"`, dwbonk: hash, generic: hash },
  { name: "a marker in text that follows an invalid reference definition", body: `${header()}\n\n[example]: https://example.test "${second}" extra`, dwbonk: undefined, generic: hash },
  { name: "a marker inside an inline link title", body: `${header()}\n\n[label](https://example.test "${second}")`, dwbonk: hash, generic: hash },
  { name: "a marker inside an image description", body: `${header()}\n\n![alt ${second}](https://example.test/x.png)`, dwbonk: hash, generic: hash },
  { name: "a marker inside a link label", body: `${header()}\n\n[${second}](https://example.test)`, dwbonk: undefined, generic: hash },
  { name: "a marker inside an HTML tag attribute", body: `${header()}\n\n<a href="${second}">x</a>`, dwbonk: hash, generic: hash },
  { name: "a marker inside a non-comment HTML block", body: `${header()}\n\n<div>\n${second}\n</div>`, dwbonk: hash, generic: hash },
  { name: "a closed marker on its own line", body: `${header()}\n\n${second}`, dwbonk: undefined, generic: hash },
  { name: "an unclosed marker after text", body: `${header()}\n\nSee <!-- dwbonk-contract:v1`, dwbonk: hash, generic: undefined },
  { name: "an unclosed marker on its own line", body: `${header()}\n\n<!-- dwbonk-contract:v1`, dwbonk: undefined, generic: undefined },
  { name: "a closed marker in a block quote", body: `${header()}\n\n> ${second}`, dwbonk: undefined, generic: hash },
  { name: "a closed marker in a list item", body: `${header()}\n\n- ${second}`, dwbonk: undefined, generic: hash },
  { name: "a closed marker in a heading", body: `${header()}\n\n## ${second}`, dwbonk: undefined, generic: hash },
  { name: "a marker that is not an autolink", body: `${header()}\n\n<https://example.test/a ${second}`, dwbonk: undefined, generic: hash },
  { name: "a marker in code after an earlier comment", body: `${header()}\n\nBefore <!-- ok --> then \`${second}\``, dwbonk: hash, generic: hash },
  { name: "an escaped marker after an earlier comment", body: `${header()}\n\nBefore <!-- ok --> \\${second}`, dwbonk: hash, generic: hash },
  { name: "a marker in an unresolved image description", body: `${header()}\n\n![alt ${second}]`, dwbonk: undefined, generic: hash },
  { name: "a marker in a resolved image description", body: `${header()}\n\n![alt ${second}](/url)`, dwbonk: hash, generic: hash },
  { name: "a marker in resolved link text", body: `${header()}\n\n[text ${second}](/url)`, dwbonk: undefined, generic: hash },
  { name: "a marker in an image with an invalid destination", body: `${header()}\n\n![alt ${second}](/url "title" extra)`, dwbonk: undefined, generic: hash },
  { name: "a marker in an image whose reference is defined", body: `${header()}\n\n[ref]: /url\n\n![alt ${second}][ref]`, dwbonk: hash, generic: hash },
  { name: "a marker in an image whose reference is undefined", body: `${header()}\n\n[ref]: /url\n\n![alt ${second}][nope]`, dwbonk: undefined, generic: hash },
  { name: "a marker inside a resolved link title after an earlier comment", body: `${header()}\n\nBefore <!-- ok --> [b](/url "${second}")`, dwbonk: hash, generic: hash },
  { name: "a marker in a resolved link text after an earlier comment", body: `${header()}\n\nBefore <!-- ok --> [b ${second}](/url)`, dwbonk: undefined, generic: hash },
  { name: "a backticked marker in the raw tail of a comment block", body: `${header()}\n\n<!-- ok --> \`${second}\``, dwbonk: undefined, generic: hash },
  { name: "a marker after short comments in the raw tail of a comment block", body: `${header()}\n\n<!-- ok --> <!----> <!---> ${second}`, dwbonk: undefined, generic: hash },
  { name: "a marker in an empty-destination image description", body: `${header()}\n\n![alt ${second}]()`, dwbonk: hash, generic: hash },
  { name: "a marker after a plain-text less-than in the raw tail of a comment block", body: `${header()}\n\n<!-- ok --> if 1 < 2 ${second}`, dwbonk: undefined, generic: hash },
  { name: "a marker inside an HTML tag attribute in the raw tail of a comment block", body: `${header()}\n\n<!-- ok --> <span title="${second}">`, dwbonk: hash, generic: hash },
  { name: "a marker inside a nested image within a link", body: `${header()}\n\n[![alt ${second}]()](/url)`, dwbonk: hash, generic: hash },
  { name: "a marker inside an unclosed comment opener in text", body: `${header()}\n\nSee <!-- dwbonk-contract:v2`, dwbonk: hash, generic: hash },
  { name: "a marker inside a script element in the raw tail of a comment block", body: `${header()}\n\n<!-- ok --> <script>${second}</script>`, dwbonk: hash, generic: hash },
  { name: "a marker after a script tag with an unquoted slash attribute in the raw tail", body: `${header()}\n\n<!-- ok --> <script src=x/>${second}`, dwbonk: hash, generic: hash },
  { name: "a marker after a self-closing script tag with a quoted attribute in the raw tail", body: `${header()}\n\n<!-- ok --> <script src="x"/>${second}`, dwbonk: undefined, generic: hash },
  { name: "a marker inside an unfinished start tag in the raw tail of a comment block", body: `${header()}\n\n<!-- ok --> <span title="unfinished ${second}`, dwbonk: hash, generic: hash },
  { name: "a marker inside a 99-level nested blockquote", body: `${header()}\n\n${"> ".repeat(99)}${second}`, dwbonk: undefined, generic: hash },
];

for (const { name, body, dwbonk, generic } of vectors) {
  test(`configured contract namespace reads ${name}`, () => {
    assert.equal(readIssueContractHash(body, { namespace: "dwbonk", kinds }), dwbonk);
    // Omitting the namespace keeps the historical generic behaviour for existing workflows.
    assert.equal(readIssueContractHash(body), generic);
  });
}

test("an unusable contract namespace fails closed instead of falling back to the generic header", () => {
  const body = `${header()}\n\n${otherNamespace}`;
  for (const namespace of ["", "Dwbonk", "dw bonk", "dw_bonk", "dwbonk\n", "1dwbonk", "dwbonk--"]) {
    assert.equal(readIssueContractHash(body, { namespace }), undefined, namespace);
  }
  assert.equal(readIssueContractHash(body, { namespace: "dwbonk-design" }), undefined);
  assert.equal(readIssueContractHash(header(), { namespace: "dwbonk-design" }), undefined);
  assert.equal(readIssueContractHash(header("dwbonk-design-contract:v1"), { namespace: "dwbonk-design" }), hash);
});

test("declared contract kinds restrict the header in both modes", () => {
  const tooling = header("dwbonk-contract:v1", "tooling");
  assert.equal(readIssueContractHash(tooling, { namespace: "dwbonk", kinds }), hash);
  assert.equal(readIssueContractHash(tooling, { namespace: "dwbonk", kinds: ["work-package"] }), undefined);
  assert.equal(readIssueContractHash(tooling, { kinds: ["work-package"] }), undefined, "kinds apply without a namespace too");
  assert.equal(readIssueContractHash(tooling), hash);
});

// The oracle never writes into the target repository: it runs the existing project interpreter with
// bytecode writing disabled, or isolates `uv`'s environment inside the temporary directory.
function oracle(directory: string) {
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", UV_PROJECT_ENVIRONMENT: join(directory, "venv") };
  const interpreter = join(siblingRepo, ".venv", "bin", "python");
  const python = existsSync(interpreter) ? { command: interpreter, prefix: ["-B"] } : { command: "uv", prefix: ["run", "--locked", "--project", siblingRepo, "python", "-B"] };
  return (args: string[]) => {
    const run = spawnSync(python.command, [...python.prefix, ...args], { cwd: directory, env, encoding: "utf8", timeout: 120_000 });
    assert.equal(run.error, undefined, String(run.error));
    return run;
  };
}

test("ticket.py and readIssueContractHash agree on every shared vector", oracleUnavailable ? { skip: oracleUnavailable } : {}, (context) => {
  const directory = mkdtempSync(join(tmpdir(), "issue-contract-diff-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const harness = join(directory, "read_header_oracle.py");
  // Only the tool's own contract rejection means "no header"; any other failure must fail loudly.
  writeFileSync(harness, `import json, sys
sys.path.insert(0, sys.argv[1])
import md_ast, ticket
results = []
for body in json.load(open(sys.argv[2], encoding="utf-8")):
    try:
        doc = md_ast.parse(body)
        fields, header = ticket.read_header(doc, optional=True)
        results.append({"ok": True, "header": header is not None, "contract_hash": fields.get("contract_hash")})
    except ticket.TicketError as error:
        results.append({"ok": True, "header": False, "contract_hash": None, "error": str(error)})
print(json.dumps(results))
`);
  const bodies = join(directory, "vectors.json");
  writeFileSync(bodies, JSON.stringify(vectors.map(({ body }) => body)));
  const run = oracle(directory)([harness, join(siblingRepo, "tools"), bodies]);
  assert.equal(run.status, 0, run.stderr);
  const declared = JSON.parse(run.stdout) as { ok: boolean; header: boolean; contract_hash: string | null; error?: string }[];
  assert.deepEqual(declared.map(({ ok }) => ok), vectors.map(() => true));
  for (const [index, { name, body, dwbonk }] of vectors.entries()) {
    const { header, contract_hash: expected, error } = declared[index];
    const actual = readIssueContractHash(body, { namespace: "dwbonk", kinds });
    assert.equal(actual, header ? expected ?? undefined : undefined, `${name}${error ? ` (${error})` : ""}`);
    assert.equal(header ? expected : undefined, dwbonk, name);
    context.diagnostic(`${name}: ticket.py=${header ? expected : "none"}${error ? ` (${error})` : ""} readIssueContractHash=${actual ?? "none"}`);
  }
});

test("nesting overflow at 100 levels fails closed and matches md_ast.MarkdownNestingError", (context) => {
  const overflowBodies = [
    `${header()}\n\n${"> ".repeat(100)}${second}`,
    `${header()}\n\n${"> ".repeat(100)}text`,
  ];
  for (const body of overflowBodies) {
    assert.equal(readIssueContractHash(body, { namespace: "dwbonk", kinds }), undefined);
  }
  if (oracleUnavailable) return;
  const directory = mkdtempSync(join(tmpdir(), "issue-contract-nesting-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const harness = join(directory, "check_nesting_oracle.py");
  writeFileSync(harness, `import json, sys
sys.path.insert(0, sys.argv[1])
import md_ast
results = []
for body in json.load(open(sys.argv[2], encoding="utf-8")):
    try:
        md_ast.parse(body)
        results.append("ok")
    except md_ast.MarkdownNestingError:
        results.append("nesting_error")
print(json.dumps(results))
`);
  const bodiesFile = join(directory, "bodies.json");
  writeFileSync(bodiesFile, JSON.stringify(overflowBodies));
  const run = oracle(directory)([harness, join(siblingRepo, "tools"), bodiesFile]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), ["nesting_error", "nesting_error"]);
});

const draft = `## 问题与调研依据

跨仓契约头读取规则缺少与目标仓工具的一致性检查。

## 设计方案与待裁定项

按命名空间收紧契约头读取，并比对目标仓工具的结果。

## 执行规划与边界

只改读取逻辑与配置，不改动目标仓。

## 当前状态与下一步

⚠️ 待调研

## 工作单元

- [ ] 实现按命名空间的契约头读取

## 验证方式与验收标准

### 机械不变量轨

\`node --test issue_contract_diff.test.ts\` 通过。

### 语义与人类体验轨

人工核对交接文案与证据引用。

## 关联

- 原主类：\`type:tooling\`
`;

test("ticket.py create --dry-run drafts read back as the same frozen contract", oracleUnavailable ? { skip: oracleUnavailable } : {}, (context) => {
  const directory = mkdtempSync(join(tmpdir(), "issue-contract-draft-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const draftFile = join(directory, "draft.md");
  writeFileSync(draftFile, draft);
  const run = oracle(directory);
  const create = run([join(siblingRepo, "tools", "ticket.py"), "create",
    "--repo", "hardpixel-games/dwbonk-design", "--kind", "work-package", "--title", "契约头一致性草案",
    "--base-sha", baseSha, "--body-file", draftFile, "--dry-run"]);
  assert.equal(create.status, 0, create.stderr);
  const [status, title, ...rest] = create.stdout.split("\n");
  assert.equal(status, "hardpixel-games/dwbonk-design · type:work-package · stage=draft");
  assert.equal(title, "契约头一致性草案");
  const body = rest.join("\n").replace(/^\n/, "").replace(/\n$/, "");
  const contractHash = /^contract_hash: ([a-f0-9]{64})$/m.exec(body)?.[1];
  assert.ok(contractHash, "create --dry-run must render a contract header");
  assert.equal(readIssueContractHash(body, { namespace: "dwbonk", kinds }), contractHash);
  assert.equal(readIssueContractHash(body), contractHash);
  assert.match(body, /^<!-- dwbonk-contract:v1\nkind: work-package\nbase_sha: (?:cd){20}\ncontract_hash: [a-f0-9]{64}\n-->\n\n## 问题与调研依据/);
  // The same rendered body must satisfy the target repo's own validator, so the draft a human
  // approves is the exact text the target repo tool will create.
  const bodyFile = join(directory, "rendered.md");
  writeFileSync(bodyFile, `${body}\n`);
  const rehash = run([join(siblingRepo, "tools", "ticket.py"), "hash", bodyFile]);
  assert.equal(rehash.status, 0, rehash.stderr);
  assert.equal(rehash.stdout.trim(), contractHash);
});
