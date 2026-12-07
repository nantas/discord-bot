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

const hash = "ab".repeat(32);
const baseSha = "cd".repeat(20);
const header = (marker = "dwbonk-contract:v1", kind = "work-package") =>
  `<!-- ${marker}\nkind: ${kind}\nbase_sha: ${baseSha}\ncontract_hash: ${hash}\n-->`;
const otherNamespace = header("another-contract:v1", "tooling");
const provenance = `<!-- pi-agent-turn -->
<!-- pi-provenance: {"actor":"local-agent","mode":"human-authorized","trigger":"draft -> ready","auth_evidence":"test grant","tx":"test-session"} -->`;
const banner = "> 🛡️ **[Human-Authorized Agent Action]** `local-agent` · Trigger `draft -> ready` · Session `test-session` · Authorization `test grant`";

// Expected values come from the target repo rules: only `<!-- dwbonk-contract:v1` opens a contract,
// only `<!-- dwbonk-contract:` comments count as duplicates, and any malformed field fails closed.
// `generic` records the backwards-compatible behaviour when no namespace is configured.
const vectors: { name: string; body: string; dwbonk: string | undefined; generic: string | undefined }[] = [
  { name: "a valid dwbonk-contract:v1 header", body: header(), dwbonk: hash, generic: hash },
  {
    name: "a valid header with an unrelated namespace comment in the body",
    body: `${header()}\n\n## 关联\n\n- 兼容同名契约头。\n\n${otherNamespace}`,
    dwbonk: hash, generic: undefined,
  },
  { name: "a wrong-namespace header", body: otherNamespace, dwbonk: undefined, generic: hash },
  { name: "a duplicate dwbonk-contract:v1 header", body: `${header()}\n\n${header()}`, dwbonk: undefined, generic: undefined },
  {
    name: "a duplicate dwbonk-contract:v2 header",
    body: `${header()}\n\n${header("dwbonk-contract:v2", "tooling")}`,
    dwbonk: undefined, generic: hash,
  },
  {
    name: "a header after pi provenance and its authorization banner",
    body: `\n${provenance}\n\n${banner}\n\n${header()}\n\n## 问题与调研依据`,
    dwbonk: hash, generic: hash,
  },
  {
    name: "a fenced example after the valid header",
    body: `${header()}\n\n~~~html\n${header()}\n~~~`,
    dwbonk: hash, generic: hash,
  },
  { name: "only a fenced header", body: `\`\`\`html\n${header()}\n\`\`\``, dwbonk: undefined, generic: undefined },
  { name: "only a plain generic contract:v1 header", body: header("contract:v1"), dwbonk: undefined, generic: hash },
  {
    name: "a header with a malformed field",
    body: header().replace("-->", "unexpected: value\n-->"),
    dwbonk: undefined, generic: undefined,
  },
  {
    name: "a header without contract_hash",
    body: header().replace(/^contract_hash:.*\n/m, ""),
    dwbonk: undefined, generic: undefined,
  },
  {
    name: "an inline code-span example after the valid header",
    body: `${header()}\n\n用 \`<!-- dwbonk-contract:v1\` 作为首行。`,
    dwbonk: hash, generic: hash,
  },
];

for (const { name, body, dwbonk, generic } of vectors) {
  test(`configured contract namespace reads ${name}`, () => {
    assert.equal(readIssueContractHash(body, { namespace: "dwbonk" }), dwbonk);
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
  assert.equal(readIssueContractHash(`${header("dwbonk-design-contract:v1")}`, { namespace: "dwbonk-design" }), hash);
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

test("ticket.py and readIssueContractHash agree on every shared vector", { skip: oracleUnavailable }, (context) => {
  const directory = mkdtempSync(join(tmpdir(), "issue-contract-diff-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const harness = join(directory, "read_header_oracle.py");
  writeFileSync(harness, `import json, sys
sys.path.insert(0, sys.argv[1])
import md_ast, ticket
try:
    doc = md_ast.parse(open(sys.argv[2], encoding="utf-8").read())
    fields, header = ticket.read_header(doc, optional=True)
    print(json.dumps({"ok": True, "header": header is not None, "contract_hash": fields.get("contract_hash")}))
except Exception as error:
    print(json.dumps({"ok": False, "header": False, "error": str(error)}))
`);
  const declared = (body: string, index: number) => {
    const file = join(directory, `vector-${index}.md`);
    writeFileSync(file, body);
    const run = spawnSync("uv", ["run", "--locked", "python", harness, join(siblingRepo, "tools"), file], {
      cwd: siblingRepo, encoding: "utf8", timeout: 120_000,
    });
    assert.equal(run.error, undefined, String(run.error));
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout) as { header: boolean; contract_hash: string | null };
    return result.header ? result.contract_hash ?? undefined : undefined;
  };
  for (const [index, { name, body, dwbonk }] of vectors.entries()) {
    const expected = declared(body, index);
    const actual = readIssueContractHash(body, { namespace: "dwbonk" });
    assert.equal(actual, expected, name);
    assert.equal(expected, dwbonk, name);
    context.diagnostic(`${name}: ticket.py=${expected ?? "none"} readIssueContractHash=${actual ?? "none"}`);
  }
});

test("ticket.py create --dry-run drafts read back as the same frozen contract", { skip: oracleUnavailable }, (context) => {
  const directory = mkdtempSync(join(tmpdir(), "issue-contract-draft-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const draftFile = join(directory, "draft.md");
  writeFileSync(draftFile, draft);
  const run = spawnSync("uv", ["run", "--locked", "python", join("tools", "ticket.py"), "create",
    "--repo", "hardpixel-games/dwbonk-design", "--kind", "work-package", "--title", "契约头一致性草案",
    "--base-sha", baseSha, "--body-file", draftFile, "--dry-run"], { cwd: siblingRepo, encoding: "utf8", timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr);
  const [status, title, ...rest] = run.stdout.split("\n");
  assert.equal(status, "hardpixel-games/dwbonk-design · type:work-package · stage=draft");
  assert.equal(title, "契约头一致性草案");
  const body = rest.join("\n").replace(/^\n/, "").replace(/\n$/, "");
  const contractHash = /^contract_hash: ([a-f0-9]{64})$/m.exec(body)?.[1];
  assert.ok(contractHash, "create --dry-run must render a contract header");
  assert.equal(readIssueContractHash(body, { namespace: "dwbonk" }), contractHash);
  assert.equal(readIssueContractHash(body), contractHash);
  assert.match(body, /^<!-- dwbonk-contract:v1\nkind: work-package\nbase_sha: (?:cd){20}\ncontract_hash: [a-f0-9]{64}\n-->\n\n## 问题与调研依据/);
  // The same rendered body must satisfy the target repo's own validator, so the draft a human
  // approves is the exact text the target repo tool will create.
  const bodyFile = join(directory, "rendered.md");
  writeFileSync(bodyFile, `${body}\n`);
  const rehash = spawnSync("uv", ["run", "--locked", "python", join("tools", "ticket.py"), "hash", bodyFile],
    { cwd: siblingRepo, encoding: "utf8", timeout: 120_000 });
  assert.equal(rehash.status, 0, rehash.stderr);
  assert.equal(rehash.stdout.trim(), contractHash);
});
