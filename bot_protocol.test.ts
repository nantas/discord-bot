import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBotProtocolLoader } from "./bot_protocol.ts";
import type { Workflow } from "./event_router.ts";

test("protocol loader reads only regular files from the current origin baseline", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bot-protocol-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], {
    cwd: root, encoding: "utf8",
  }).trimEnd();
  const ref = "refs/remotes/origin/main";
  const file = join(root, "bot-protocol.md");
  git("init", "-qb", "main");
  git("remote", "add", "origin", root);
  function commit() {
    git("add", "--", "bot-protocol.md");
    git("commit", "-qm", "Fixture protocol");
    return git("rev-parse", "HEAD");
  }
  writeFileSync(file, "Trusted content fake-fixture-private-value\n");
  const first = commit();
  git("update-ref", ref, first);
  const workflow = { repository: "fixture/repo", repoRoot: root, botProtocolPath: "bot-protocol.md", baseBranch: "main" } as Workflow;
  const loader = createBotProtocolLoader(new Map([[workflow.repository, workflow]]), () => ["fake-fixture-private-value"]);
  writeFileSync(file, "Ignored dirty file");
  const initial = await loader.resolve(workflow.repository);
  assert.equal(initial?.protocolRevision, first);
  assert.equal(initial?.path, "bot-protocol.md");
  assert.equal(initial?.content, "Trusted content [REDACTED]\n");
  assert.deepEqual(JSON.parse(await loader.project(["other/repo"])), []);
  writeFileSync(file, "Updated protocol\n");
  const second = commit();
  assert.equal((await loader.resolve(workflow.repository))?.protocolRevision, first);
  git("update-ref", ref, second);
  assert.equal((await loader.resolve(workflow.repository))?.protocolRevision, second);
  assert.equal((await loader.resolve(workflow.repository))?.content, "Updated protocol\n");
  workflow.botProtocolPath = "../bot-protocol.md";
  assert.equal(await loader.resolve(workflow.repository), undefined);
  workflow.botProtocolPath = "bot-protocol.md";
  writeFileSync(file, "x".repeat(6 * 1024 + 1));
  git("update-ref", ref, commit());
  assert.equal(await loader.resolve(workflow.repository), undefined);
  unlinkSync(file);
  symlinkSync("other-file", file);
  git("update-ref", ref, commit());
  assert.equal(await loader.resolve(workflow.repository), undefined);
  git("symbolic-ref", ref, "refs/heads/main");
  assert.equal(await loader.resolve(workflow.repository), undefined);
});
