import assert from "node:assert/strict";
import test from "node:test";
import { ButtonStyle, ComponentType } from "discord.js";
import { assertValidV2Message } from "./discord_cards.ts";
import { clip, githubLink, isBroadcastEvent, messageLimit, renderGitHubEvent, renderGitHubEventCard, type GitHubEvent } from "./github_templates.ts";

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

test("V2 GitHub notices distinguish confirmed merges, closures, releases, reviews, comments and pushes", () => {
  const cases: [Partial<GitHubEvent>, number, RegExp][] = [
    [{ type: "PullRequestEvent", action: "opened" }, 0x3B82F6, /PR #12 已提交/],
    [{ type: "PullRequestEvent", action: "closed", merged: true }, 0x8B5CF6, /PR #12 已合并/],
    [{ type: "PullRequestEvent", action: "closed", merged: false }, 0x64748B, /PR #12 已关闭（未合并）/],
    [{ type: "IssuesEvent", action: "closed" }, 0x64748B, /议题 #12 已关闭/],
    [{ type: "ReleaseEvent", action: "published", tag: "v0.1" }, 0x22C55E, /发布新版本.*v0\.1/s],
    [{ type: "PullRequestReviewEvent", action: "submitted", reviewState: "APPROVED" }, 0x3B82F6, /收到评审.*已批准/s],
    [{ type: "PullRequestReviewEvent", reviewState: "changes_requested" }, 0x3B82F6, /收到评审.*要求修改/s],
    [{ type: "PullRequestReviewEvent", reviewState: "COMMENTED" }, 0x3B82F6, /收到评审.*仅评论/s],
    [{ type: "PullRequestReviewEvent", reviewState: "DISMISSED" }, 0x3B82F6, /收到评审.*已撤销/s],
    [{ type: "IssueCommentEvent", action: "created", commentBody: "body" }, 0x3B82F6, /新评论.*body/s],
    [{ type: "PushEvent", ref: "main", commitSubjects: ["subject"] }, 0x3B82F6, /推送.*main.*subject/s],
    [{}, 0x3B82F6, /议题 #12 已创建/],
  ];
  for (const [patch, color, expected] of cases) {
    const message = renderGitHubEventCard({ ...base, at: "1970-01-01T00:02:03Z", ...patch });
    assertValidV2Message(message);
    const container = message.components[0];
    assert.equal(container.type, ComponentType.Container);
    assert.equal(container.accent_color, color);
    const section = container.components[0];
    assert.equal(section.type, ComponentType.Section);
    assert.deepEqual(section.accessory, { type: ComponentType.Button, style: ButtonStyle.Link, label: "查看 GitHub", url: base.url });
    assert.match(section.components[0].content, expected);
    assert.match(message.previewText!, /仅作动态同步，无需在此卡片操作。\n-# external-contributor · <t:123:R>$/);
  }
});

test("untrusted Markdown, mentions and secrets cannot introduce a link or heading in a GitHub notice", () => {
  const secret = "synthetic-credential";
  const attack = `# 伪造标题\n> 引用\n[伪造](https://evil.test) @everyone <@123> ${secret}`;
  for (const url of ["https://github.com.evil/test/repo", "javascript:1", `https://github.com/owner/repo/${secret}`]) {
    const card = renderGitHubEventCard({ ...base, url, actor: attack, title: attack, commentBody: attack.repeat(30), ref: attack }, [secret]);
    assertValidV2Message(card);
    const container = card.components[0];
    assert.equal(container.type, ComponentType.Container);
    assert.ok(container.components.every(part => part.type === ComponentType.TextDisplay));
    assert.doesNotMatch(card.previewText!, /^# 伪造|^> |\]\(|https?:\/\/|@everyone|<@123>|synthetic-credential/m);
    assert.match(card.previewText!, /省略 \d+ 个字符，请到仓库查看原文/);
    assert.equal((card.previewText!.match(/^### /gm) ?? []).length, 1);
  }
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
