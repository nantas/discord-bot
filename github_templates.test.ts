import assert from "node:assert/strict";
import test from "node:test";
import { clip, githubLink, isBroadcastEvent, messageLimit, renderGitHubEvent, type GitHubEvent } from "./github_templates.ts";

const base: GitHubEvent = { id: "delivery-1", repository: "owner/project", type: "IssuesEvent", url: "https://github.com/owner/project/issues/12",
  actor: "external-contributor", action: "opened", number: 12, title: "A new issue" };

test("templates are deterministic, carry the repository tag, actor, title and a GitHub link", () => {
  const text = renderGitHubEvent(base);
  assert.equal(text, renderGitHubEvent(structuredClone(base)));
  assert.equal(text.split("\n").at(-1), "external-contributor · [链接](<https://github.com/owner/project/issues/12>)");
  assert.match(text, /^\*\*\[owner\/project\] 议题 #12 已创建\*\*：A new issue\n/);
});

test("every event kind renders its own headline and stays inside the Discord message limit", () => {
  const events: GitHubEvent[] = [
    { ...base, action: "closed" }, { ...base, action: "reopened" }, { ...base, action: "labeled" },
    { ...base, type: "PullRequestEvent", action: "opened" }, { ...base, type: "PullRequestEvent", action: "ready_for_review" },
    { ...base, type: "PullRequestEvent", action: "closed", merged: true }, { ...base, type: "PullRequestEvent", action: "closed" },
    { ...base, type: "PullRequestReviewEvent", action: "submitted", reviewState: "CHANGES_REQUESTED" },
    { ...base, type: "PullRequestReviewCommentEvent", action: "created", filePath: "src/a.ts", commentBody: "Nit:\n```ts\nx()\n```" },
    { ...base, type: "IssueCommentEvent", action: "created", commentTarget: "pull_request", commentBody: "b".repeat(5_000) },
    { ...base, type: "CommitCommentEvent", commentBody: "line comment" },
    { ...base, type: "ReleaseEvent", action: "published", tag: "v1.2.3", releasePrerelease: true, releaseBody: "## Notes\n- one" },
    { ...base, type: "PushEvent", action: undefined, number: undefined, ref: "refs/heads/main", commitSubjects: ["a", "b", "c", "d", "e", "f", "g"],
      workflow: { name: "ci", status: "completed", conclusion: "success" } },
  ];
  const texts = events.map(event => renderGitHubEvent(event));
  for (const [index, text] of texts.entries()) {
    assert.ok(text.length <= messageLimit, `${index}: ${text.length}`);
    assert.ok(text.includes("owner/project"), `${index}: repository tag`);
  }
  assert.match(texts[0]!, /议题 #12 已关闭/);
  assert.match(texts[1]!, /已重新打开/);
  assert.match(texts[2]!, /更新（labeled）/);
  assert.match(texts[3]!, /PR #12 已提交/);
  assert.match(texts[4]!, /已就绪待评审/);
  assert.match(texts[5]!, /PR #12 已合并/);
  assert.match(texts[6]!, /PR #12 已关闭\*\*：A new issue/);
  assert.match(texts[7]!, /收到评审：CHANGES_REQUESTED/);
  assert.match(texts[8]!, /评审评论（src\/a\.ts）\nNit:\n```ts\nx\(\)\n```/);
  assert.match(texts[9]!, /有新评论\nb+…\nexternal-contributor/, "a long comment is cut with an ellipsis before the meta line");
  assert.match(texts[10]!, /提交有新评论\nline comment/);
  assert.match(texts[11]!, /发布 v1\.2\.3（预发布）\*\*\n## Notes\n- one/);
  assert.match(texts[12]!, /推送到 `refs\/heads\/main`\n- a\n- b\n- c\n- d\n- e\n…另有 2 条提交\n工作流 `ci`：completed \/ success/);
});

test("rendered text is redacted: known secrets, token patterns and non-GitHub links never leave", () => {
  const secret = "correct-horse-battery-staple";
  const text = renderGitHubEvent({ ...base, title: `login ${secret} ghp_abcdefghijklmnopqrstuvwxyz0123456789`,
    commentBody: "see https://evil.example.test/x?a=1", url: "https://evil.example.test/owner/project/issues/12" }, [secret]);
  assert.doesNotMatch(text, /correct-horse|ghp_abcdef/);
  assert.match(text, /\[REDACTED\]/);
  assert.ok(!text.includes("[链接]"), "a non-GitHub URL is not turned into a link");
  assert.equal(githubLink("javascript:alert(1)", "x"), "x");
  assert.equal(githubLink("https://github.com/owner/project/pull/1", "PR"), "[PR](<https://github.com/owner/project/pull/1>)");
});

test("clip keeps surrogate pairs and marks every cut", () => {
  assert.equal(clip("ab😀cd", 5), "ab😀…");
  assert.equal(clip("abc", 3), "abc");
  assert.equal(clip("x".repeat(2_050), messageLimit).length, messageLimit);
});

test("routine news is broadcast; everything else needs the control plane", () => {
  assert.equal(isBroadcastEvent({ ...base, action: "opened" }), true);
  assert.equal(isBroadcastEvent({ ...base, action: "labeled" }), false);
  assert.equal(isBroadcastEvent({ ...base, type: "IssueCommentEvent", action: "deleted" }), false);
  assert.equal(isBroadcastEvent({ ...base, type: "IssueCommentEvent", action: "created" }), true);
  assert.equal(isBroadcastEvent({ ...base, type: "ReleaseEvent", action: "published" }), true);
  assert.equal(isBroadcastEvent({ ...base, type: "ReleaseEvent", action: "edited" }), false);
  assert.equal(isBroadcastEvent({ ...base, type: "PushEvent" }), true);
});
