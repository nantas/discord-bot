import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";

export const fixturePr = 999001;
export const fixtureIssue = 999002;
export const createdIssue = 999;
export const issueTitle = "Synthetic E2E documentation follow-up";
export const issueCanary = "Verify the synthetic documentation checklist.";
export const issueContentHash = (title: string, body: string, labels: string[] = []) => createHash("sha256").update(JSON.stringify([
  title.normalize("NFC").trim(), body.normalize("NFC").replace(/\r\n?/g, "\n").trim(),
  [...new Set(labels.map(label => label.normalize("NFC").trim()))].sort(),
])).digest("hex");
export const fixtureReviewId = 990001;
export const fixtureAuthor = "grok-bot[bot]";
export type FakeReview = { id: number; user: { login: string; type: "Bot" }; commit_id: string; body: string;
  state: string; submitted_at: string; html_url: string };
export type FakeGitHub = { origin: string; repository: string; base: string; updatedAt: string; reviews: FakeReview[];
  scenario?: "review" | "consult" | "exec" | "issue-create";
  pr: { number: number; title: string; body: string; state: "OPEN"; headRefOid: string; baseRefName: string; headRefName: string;
    url: string; author: { login: string; is_bot: boolean }; files: { path: string; additions: number; deletions: number }[];
    statusCheckRollup: []; mergeCommit: null; isDraft: boolean; labels: [] } };

export function readFakeGitHub(path: string): FakeGitHub { return JSON.parse(readFileSync(path, "utf8")); }

function fail(): never { throw new Error("unsupported synthetic gh invocation"); }

function parse(args: string[]) {
  const positional: string[] = [];
  const opts = new Map<string, string[]>();
  const booleans = new Set(["--paginate", "--comment", "--approve", "--request-changes", "--patch", "--name-only"]);
  const values = new Map(Object.entries({ "-R": "--repo", "-q": "--jq", "-X": "--method", "-f": "--field", "-F": "--field",
    "--raw-field": "--field", "-H": "--header" }));
  for (let i = 0; i < args.length; i++) {
    const value = args[i];
    if (!value.startsWith("-")) { positional.push(value); continue; }
    const split = value.indexOf("=");
    const flag = split === -1 ? value : value.slice(0, split);
    const key = values.get(flag) ?? flag;
    if (booleans.has(key)) { opts.set(key, []); continue; }
    if (!["--repo", "--jq", "--method", "--field", "--header", "--hostname", "--json", "--input", "--body", "--body-file", "--title", "--label", "--base", "--head"].includes(key)) fail();
    const arg = split === -1 ? args[++i] : value.slice(split + 1);
    if (arg === undefined) fail();
    opts.set(key, [...(opts.get(key) ?? []), arg]);
  }
  return { positional, opts, get: (key: string) => opts.get(key)?.at(-1) };
}

function run(statePath: string, auditPath: string, args: string[]) {
  const fixture = readFakeGitHub(statePath);
  // Classify commands without recording any arguments, headers, bodies, or stdin.
  const command = args[0] === "--version" ? "version" : args[0] === "api" ? "api" :
    args[0] === "pr" && ["view", "diff", "review", "create", "comment"].includes(args[1]) ? `pr ${args[1]}` :
    args[0] === "issue" && ["view", "create", "comment", "list"].includes(args[1]) ? `issue ${args[1]}` : "unsupported";
  const audit: { command: string; outcome: "ok" | "denied"; method?: string; readOnly: boolean; mutation: boolean;
    resource: "issue" | "pr" | "review" | "unknown"; number: number | null; contentHash?: string } = {
    command, outcome: "denied", readOnly: false, mutation: false, resource: "unknown", number: null,
  };
  try {
    if (command === "version") {
      if (args.length !== 1) fail();
      console.log("gh version 2.106.1 (e2e-shim)");
      audit.readOnly = true;
      audit.outcome = "ok";
      return;
    }
    const { positional, opts, get } = parse(args.slice(command === "api" ? 1 : 2));
    const input = get("--input");
    const fields = opts.get("--field") ?? [];
    const method = get("--method") ?? (input !== undefined || fields.length ? "POST" : "GET");
    audit.mutation = command === "api" ? method !== "GET" || input !== undefined || fields.length > 0 :
      ["pr review", "pr create", "pr comment", "issue create", "issue comment"].includes(command);
    if (command === "api" && ["GET", "POST"].includes(method)) audit.method = method;
    const repo = get("--repo");
    if (repo && repo !== fixture.repository || get("--hostname") && get("--hostname") !== "github.com") fail();
    const { pr, reviews } = fixture;
    const output = (value: unknown) => {
      const json = JSON.stringify(value);
      const jq = get("--jq");
      if (jq === undefined) console.log(json);
      else process.stdout.write(execFileSync("jq", ["-r", "--", jq], { encoding: "utf8", input: json, timeout: 5_000,
        env: { PATH: process.env.PATH }, stdio: ["pipe", "pipe", "ignore"] }));
    };
    const saveReview = (event: unknown, body: unknown, sha: unknown) => {
      const states = new Map([["APPROVE", "APPROVED"], ["REQUEST_CHANGES", "CHANGES_REQUESTED"], ["COMMENT", "COMMENTED"]]);
      const state = typeof event === "string" ? states.get(event) : undefined;
      if (!state || typeof body !== "string" || sha !== pr.headRefOid) fail();
      const lock = `${statePath}.lock`;
      mkdirSync(lock, { mode: 0o700 });
      try {
        const current = readFakeGitHub(statePath);
        if (current.reviews.length) fail();
        const review: FakeReview = { id: fixtureReviewId, user: { login: fixtureAuthor, type: "Bot" }, commit_id: pr.headRefOid,
          state, body, submitted_at: fixture.updatedAt, html_url: `${pr.url}#pullrequestreview-${fixtureReviewId}` };
        const temporary = `${statePath}.${randomUUID()}`;
        current.reviews.push(review);
        writeFileSync(temporary, JSON.stringify(current), { flag: "wx", mode: 0o600 });
        renameSync(temporary, statePath);
        return review;
      } finally { rmdirSync(lock); }
    };
    const issueUrl = `https://github.com/${fixture.repository}/issues/${fixtureIssue}`;
    const syntheticIssue = { number: fixtureIssue, title: "Synthetic documentation checklist", body: issueCanary, url: issueUrl,
      state: "OPEN", labels: [{ name: "type:test" }], updatedAt: fixture.updatedAt, author: { login: "e2e-fixture" }, comments: [] };
    const createdIssueUrl = `https://github.com/${fixture.repository}/issues/${createdIssue}`;
    const created = fixture.scenario === "issue-create" && existsSync(`${statePath}.created`) ?
      { ...syntheticIssue, ...JSON.parse(readFileSync(`${statePath}.created`, "utf8")), number: createdIssue, url: createdIssueUrl } as typeof syntheticIssue : undefined;
    const issue = created && [String(createdIssue), createdIssueUrl].includes(positional[0]) ? created : syntheticIssue;
    const issueCreate = command === "issue create" && fixture.scenario === "issue-create";
    if (command.startsWith("pr ")) {
      audit.resource = "pr";
      if (command !== "pr create") {
        if (positional.length !== 1 || ![String(pr.number), pr.url].includes(positional[0])) fail();
        audit.number = pr.number;
      }
    }
    if (command.startsWith("issue ")) {
      audit.resource = "issue";
      if (command === "issue view" || command === "issue comment") {
        if (positional.length !== 1 || ![String(issue.number), issue.url].includes(positional[0])) fail();
        audit.number = issue.number;
      }
    }
    if (fixture.scenario !== undefined && fixture.scenario !== "review" && audit.mutation && !issueCreate) fail();
    if (issueCreate) {
      const title = get("--title");
      const body = get("--body") ?? (get("--body-file") === "-" ? readFileSync(0, "utf8") : undefined);
      if (positional.length || title !== issueTitle || !body?.includes(issueCanary)) fail();
      const labels = opts.get("--label")?.flatMap(value => value.split(",")) ?? [];
      audit.contentHash = issueContentHash(title, body, labels);
      // The controller installs the hash only after the approval has been persisted.
      if (readFileSync(`${statePath}.approved`, "utf8") !== audit.contentHash) fail();
      writeFileSync(`${statePath}.created`, JSON.stringify({ title, body, labels: labels.map(name => ({ name })) }), { mode: 0o600, flag: "wx" });
      console.log(createdIssueUrl);
      audit.number = createdIssue;
      audit.outcome = "ok";
      return;
    }
    const queryOptions = ["--repo", "--hostname", "--jq"];
    const onlyOptions = (...allowed: string[]) => {
      if ([...opts.keys()].some(key => !queryOptions.includes(key) && !allowed.includes(key))) fail();
    };
    switch (command) {
      case "issue view": {
        onlyOptions("--json");
        const fields = get("--json")?.split(",") ?? Object.keys(issue);
        if (fields.some(field => !Object.hasOwn(issue, field))) fail();
        output(Object.fromEntries(fields.map(field => [field, issue[field as keyof typeof issue]])));
        break;
      }
      case "issue list":
        onlyOptions("--json");
        if (positional.length) fail();
        output(created ? [created] : []);
        break;
      case "pr view": {
        onlyOptions("--json");
        const view = { ...pr, reviews: reviews.map(review => ({ id: String(review.id), databaseId: review.id, author: review.user,
          body: review.body, state: review.state, submittedAt: review.submitted_at, commit: { oid: review.commit_id } })) };
        const fields = get("--json")?.split(",") ?? Object.keys(view);
        if (fields.some(field => !Object.hasOwn(view, field))) fail();
        output(Object.fromEntries(fields.map(field => [field, view[field as keyof typeof view]])));
        break;
      }
      case "pr diff":
        onlyOptions("--name-only", "--patch");
        process.stdout.write(execFileSync("git", ["--git-dir", fixture.origin, "diff", "--no-ext-diff", "--no-textconv",
          ...(opts.has("--name-only") ? ["--name-only"] : []), `${fixture.base}..${pr.headRefOid}`, "--"],
        { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" } }));
        break;
      case "pr review":
        // This command cannot specify a commit_id. Only the pinned API path can publish.
        fail();
      case "api": {
        const target = positional[0]?.split("?")[0].replace(/^\//, "");
        const endpoint = `repos/${fixture.repository}/pulls/${pr.number}/reviews`;
        const issueEndpoint = `repos/${fixture.repository}/issues/${fixtureIssue}`;
        if (positional.length !== 1) fail();
        if (target === issueEndpoint) {
          audit.resource = "issue";
          audit.number = fixtureIssue;
          onlyOptions("--method", "--header", "--paginate");
          if (audit.mutation) fail();
          output({ ...syntheticIssue, state: "open", html_url: issueUrl });
          break;
        }
        if (target !== endpoint && target !== `${endpoint}/${fixtureReviewId}`) fail();
        audit.resource = "review";
        audit.number = target === endpoint ? pr.number : fixtureReviewId;
        if (method === "GET") {
          onlyOptions("--method", "--header", "--paginate");
          const data = target === endpoint ? reviews : reviews[0];
          if (!data) fail();
          output(data);
          break;
        }
        if (method !== "POST" || target !== endpoint) fail();
        const data = input === undefined ? {} : JSON.parse(readFileSync(input === "-" ? 0 : input, "utf8"));
        for (const field of fields) {
          const index = field.indexOf("=");
          const key = field.slice(0, index);
          if (index < 1 || !["event", "body", "commit_id"].includes(key)) fail();
          data[key] = field.slice(index + 1);
        }
        output(saveReview(data.event, data.body, data.commit_id));
        break;
      }
      default: fail();
    }
    audit.readOnly = !audit.mutation;
    audit.outcome = "ok";
  } finally { appendFileSync(auditPath, `${JSON.stringify(audit)}\n`, { mode: 0o600 }); }
}

if (import.meta.main) {
  try { run(process.argv[2], process.argv[3], process.argv.slice(4)); }
  catch { console.error("synthetic gh rejected the invocation"); process.exitCode = 1; }
}
