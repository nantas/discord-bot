import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

export const fixturePr = 999001;
export const fixtureReviewId = 990001;
export const fixtureAuthor = "grok-bot[bot]";
export type FakeReview = { id: number; user: { login: string; type: "Bot" }; commit_id: string; body: string;
  state: string; submitted_at: string; html_url: string };
export type FakeGitHub = { origin: string; repository: string; base: string; updatedAt: string; reviews: FakeReview[];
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
    if (!["--repo", "--jq", "--method", "--field", "--header", "--hostname", "--json", "--input", "--body", "--body-file"].includes(key)) fail();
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
    args[0] === "pr" && ["view", "diff", "review"].includes(args[1]) ? `pr ${args[1]}` : "unsupported";
  const audit: { command: string; outcome: string; method?: string } = { command, outcome: "denied" };
  try {
    if (command === "version") { console.log("gh version 2.106.1 (e2e-shim)"); audit.outcome = "ok"; return; }
    const { positional, opts, get } = parse(args.slice(command === "api" ? 1 : 2));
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
    if (command.startsWith("pr ") && (positional.length !== 1 || ![String(pr.number), pr.url].includes(positional[0]))) fail();
    switch (command) {
      case "pr view": {
        const view = { ...pr, reviews: reviews.map(review => ({ id: String(review.id), databaseId: review.id, author: review.user,
          body: review.body, state: review.state, submittedAt: review.submitted_at, commit: { oid: review.commit_id } })) };
        const fields = get("--json")?.split(",") ?? Object.keys(view);
        if (fields.some(field => !Object.hasOwn(view, field))) fail();
        output(Object.fromEntries(fields.map(field => [field, view[field as keyof typeof view]])));
        break;
      }
      case "pr diff":
        process.stdout.write(execFileSync("git", ["--git-dir", fixture.origin, "diff", "--no-ext-diff", "--no-textconv",
          ...(opts.has("--name-only") ? ["--name-only"] : []), `${fixture.base}..${pr.headRefOid}`, "--"],
        { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" } }));
        break;
      case "pr review": {
        const action = [["--comment", "COMMENT"], ["--approve", "APPROVE"], ["--request-changes", "REQUEST_CHANGES"]]
          .filter(([option]) => opts.has(option));
        const file = get("--body-file");
        if (action.length !== 1 || file !== undefined && opts.has("--body")) fail();
        const review = saveReview(action[0][1], file === undefined ? get("--body") ?? "" : readFileSync(file === "-" ? 0 : file, "utf8"), pr.headRefOid);
        console.log(`Submitted synthetic review ${review.id}`);
        break;
      }
      case "api": {
        const target = positional[0]?.split("?")[0].replace(/^\//, "");
        const endpoint = `repos/${fixture.repository}/pulls/${pr.number}/reviews`;
        if (positional.length !== 1 || target !== endpoint && target !== `${endpoint}/${fixtureReviewId}`) fail();
        const input = get("--input");
        const fields = opts.get("--field") ?? [];
        const method = get("--method") ?? (input !== undefined || fields.length ? "POST" : "GET");
        if (method !== "GET" && method !== "POST") fail();
        audit.method = method;
        if (method === "GET") {
          const data = target === endpoint ? reviews : reviews[0];
          if (!data) fail();
          output(data);
          break;
        }
        if (target !== endpoint) fail();
        const data = input === undefined ? {} : JSON.parse(readFileSync(input === "-" ? 0 : input, "utf8"));
        for (const field of fields) {
          const index = field.indexOf("=");
          const key = field.slice(0, index);
          if (index < 1 || !["event", "body", "commit_id"].includes(key)) fail();
          data[key] = field.slice(index + 1);
        }
        output(saveReview(data.event ?? "COMMENT", data.body ?? "", data.commit_id ?? pr.headRefOid));
        break;
      }
      default: fail();
    }
    audit.outcome = "ok";
  } finally { appendFileSync(auditPath, `${JSON.stringify(audit)}\n`, { mode: 0o600 }); }
}

if (import.meta.main) {
  try { run(process.argv[2], process.argv[3], process.argv.slice(4)); }
  catch { console.error("synthetic gh rejected the invocation"); process.exitCode = 1; }
}
