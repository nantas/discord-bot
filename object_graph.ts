import type { ControlStore, LinkedObject } from "./control_store.ts";
import type { GitHubEvent } from "./github_templates.ts";
import type { ObjectState } from "./durable_v2_types.ts";
import { redactOutbound } from "./text_redact.ts";

type Kind = LinkedObject["kind"];
type GitHubObject = { repo: string; kind: Kind; number: number; title?: string | null; state: string;
  merged?: boolean; draft?: boolean; headRef?: string; updatedAt: string };
type Link = { fromKind: "work" | "pull_request"; fromId: string | number; source: string } & LinkedObject;

export function issueReferences(text: string) {
  const links: { kind: "issue"; number: number; relation: string }[] = [];
  for (const [, verb, id] of text.matchAll(/\b(refs|closes|fixes|resolves)\s+#([1-9]\d*)\b/gi)) {
    if (Number.isSafeInteger(Number(id))) links.push({ kind: "issue", number: Number(id), relation: verb!.toLowerCase() });
  }
  return links;
}

/** The two allowed edge shapes keep traversal bounded and confined to one repository. */
export class ObjectGraphStore {
  private readonly store: ControlStore;
  private readonly secrets: () => readonly string[];
  constructor(store: ControlStore, secrets: () => readonly string[]) {
    this.store = store;
    this.secrets = secrets;
  }

  migrate() {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS github_objects (
        repo TEXT NOT NULL, kind TEXT NOT NULL, number INTEGER NOT NULL, title TEXT, state TEXT NOT NULL,
        merged INTEGER NOT NULL, draft INTEGER NOT NULL, head_ref TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY (repo, kind, number)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS object_links (
        repo TEXT NOT NULL, from_kind TEXT NOT NULL, from_id TEXT NOT NULL, to_kind TEXT NOT NULL, to_id TEXT NOT NULL,
        relation TEXT NOT NULL, source TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (repo, from_kind, from_id, to_kind, to_id, relation)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS object_links_target ON object_links(repo, to_kind, to_id);
    `);
  }

  upsertGitHubObject(object: GitHubObject) {
    const clean = (value?: string | null) => value == null ? null : redactOutbound(value, this.secrets());
    return this.store.db.prepare(`INSERT INTO github_objects VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(repo,kind,number) DO UPDATE SET title=excluded.title, state=excluded.state, merged=excluded.merged,
        draft=excluded.draft, head_ref=coalesce(excluded.head_ref,github_objects.head_ref), updated_at=excluded.updated_at
      WHERE julianday(excluded.updated_at) >= julianday(github_objects.updated_at)`)
      .run(object.repo.toLowerCase(), object.kind, object.number, clean(object.title), object.state,
        Number(!!object.merged), Number(!!object.draft), clean(object.headRef), object.updatedAt).changes !== 0;
  }

  upsertObjectLinks(repo: string, links: readonly Link[]) {
    this.store.atomic(() => {
      const insert = this.store.db.prepare(`INSERT INTO object_links VALUES (?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
        ON CONFLICT(repo,from_kind,from_id,to_kind,to_id,relation) DO UPDATE SET source=excluded.source,updated_at=excluded.updated_at
        WHERE object_links.source <> 'timeline' OR excluded.source <> 'pr_text'`);
      for (const link of links) insert.run(repo.toLowerCase(), link.fromKind, String(link.fromId), link.kind,
        String(link.number), redactOutbound(link.relation, this.secrets()), link.source);
    });
  }

  linkWork(repo: string, workId: string, objects: readonly LinkedObject[], source: string) {
    this.upsertObjectLinks(repo, objects.map(object => ({ ...object, fromKind: "work", fromId: workId, source })));
  }

  observe(repo: string, number: number, state: ObjectState) {
    this.project({ repo, number, ...state }, state.kind === "pull_request" ? state.issueReferences ?? issueReferences(state.title ?? "") : []);
  }

  /** Normalized events from older producers may include a PR body without a separate object callback. */
  observePullRequest(event: GitHubEvent, now: number) {
    if (!event.number || event.type !== "PullRequestEvent" || event.pullRequestBody === undefined) return;
    const refs = issueReferences([event.title, event.pullRequestBody].join("\n"));
    this.project({ repo: event.repository, number: event.number, kind: "pull_request", title: event.title,
      state: event.action === "closed" || event.merged ? "closed" : "open", merged: event.merged, draft: event.draft,
      headRef: event.ref?.replace(/^refs\/heads\//, ""), updatedAt: event.at ?? new Date(now).toISOString() }, refs);
  }

  private project(object: GitHubObject, refs: readonly LinkedObject[]) {
    const { repo, number } = object;
    this.store.atomic(() => {
      if (!this.upsertGitHubObject(object) || object.kind !== "pull_request") return;
      this.store.db.prepare(`DELETE FROM object_links WHERE repo=? AND from_kind='pull_request' AND from_id=? AND source='pr_text'`)
        .run(repo.toLowerCase(), String(number));
      this.upsertObjectLinks(repo, refs.map(ref =>
        ({ ...ref, fromKind: "pull_request", fromId: number, source: "pr_text" })));
      if (object.headRef) for (const work of this.store.findWorksByBranch(repo, object.headRef)) {
        this.linkWork(repo, work.workId, [{ kind: "pull_request", number, relation: "branch" }], "branch");
      }
    });
  }

  describeWorkContext(repo: string, workId: string) { return this.describe(repo, "work", workId); }
  describeGitHubObject(repo: string, kind: Kind, number: number) { return this.describe(repo, kind, String(number)); }

  private describe(repository: string, kind: Kind | "work", id: string) {
    const repo = repository.toLowerCase();
    const db = this.store.db;
    const targets = kind === "work" ? db.prepare(`SELECT DISTINCT to_kind, to_id FROM object_links
      WHERE repo=? AND from_kind='work' AND from_id=?`).all(repo, id) : [{ to_kind: kind, to_id: id }];
    const lines = new Set<string>();
    const workIds = new Set<string>();
    const pullRequests = new Set<number>();
    const issues = new Set<number>();
    const related = db.prepare(`SELECT from_id, to_id, relation FROM object_links l WHERE repo=? AND from_kind='pull_request'
      AND to_kind='issue' AND ((?='issue' AND to_id=?) OR (?='pull_request' AND from_id=?))
      AND (source <> 'timeline' OR NOT EXISTS (SELECT 1 FROM object_links p WHERE p.repo=l.repo AND p.from_kind=l.from_kind
        AND p.from_id=l.from_id AND p.to_kind=l.to_kind AND p.to_id=l.to_id AND p.source='pr_text'))
      ORDER BY from_id, to_id, relation`);
    const owners = db.prepare(`SELECT DISTINCT from_id FROM object_links WHERE repo=? AND from_kind='work' AND to_kind=? AND to_id=?`);
    const status = db.prepare(`SELECT state,merged,draft FROM github_objects WHERE repo=? AND kind='pull_request' AND number=?`);
    for (const target of targets) {
      const k = String(target.to_kind), n = String(target.to_id);
      const edges = related.all(repo, k, n, k, n);
      if (!edges.length) edges.push({ from_id: k === "pull_request" ? n : null, to_id: k === "issue" ? n : null, relation: null });
      for (const edge of edges) {
        const pr = edge.from_id, issue = edge.to_id;
        if (pr) pullRequests.add(Number(pr));
        if (issue) issues.add(Number(issue));
        const row = pr ? status.get(repo, pr) : undefined;
        const phase = row && (row.merged ? "merged" : row.state === "closed" ? "closed" : row.draft ? "draft" : "open");
        const pull = pr ? `PR #${pr}${phase ? ` (${phase})` : ""}` : "";
        const ticket = issue ? `Issue #${issue}` : "";
        const chain = pull && ticket ? `${pull} → ${edge.relation} ${ticket}` : pull || ticket;
        const reverse = pull && ticket ? `${ticket} ← ${edge.relation} ${pull}` : chain;
        const addOwner = (work: string, path: string) => {
          workIds.add(work);
          lines.add(`Work ${work} ↔ ${path}`);
        };
        if (kind === "work") addOwner(id, k === "issue" ? reverse : chain);
        else {
          const byPull = pr ? owners.all(repo, "pull_request", pr) : [];
          const byIssue = issue ? owners.all(repo, "issue", issue) : [];
          for (const work of byPull) addOwner(String(work.from_id), chain);
          for (const work of byIssue) addOwner(String(work.from_id), reverse);
          if (!byPull.length && !byIssue.length && pull && (ticket || phase)) lines.add(kind === "issue" ? reverse : chain);
        }
      }
    }
    return { workIds: [...workIds], pullRequests: [...pullRequests], issues: [...issues], lines: [...lines] };
  }
}
