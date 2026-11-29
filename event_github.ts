import { jsonObject } from "./relay/pointer.ts";
import type { ObjectRef, ReadObject, Workflow } from "./event_router.ts";

export type ReadIssueFields = (ref: ObjectRef, source: Workflow["issue"]["stageSource"], signal?: AbortSignal) =>
  Promise<{ stage: string | null; issueType?: string | null }>;

// Use the repository-scoped fetch from openNativeGitHub.
export function createGitHubObjectReader(fetchRepository: typeof fetch, readIssueFields?: ReadIssueFields): ReadObject {
  async function request(path: string, signal?: AbortSignal) {
    const response = await fetchRepository(`https://api.github.com${path}`, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`github_event_read_${response.status}`);
    }
    return response;
  }

  async function get(path: string, signal?: AbortSignal) {
    return jsonObject(await (await request(path, signal)).json());
  }

  async function readStage(path: string, field: string, signal?: AbortSignal): Promise<string | null> {
    for (let page = 1; ; page++) {
      const response = await request(`${path}/issue-field-values?per_page=100&page=${page}`, signal);
      const values: unknown = await response.json();
      if (!Array.isArray(values)) throw new Error("invalid_github_issue_fields");
      for (const value of values) {
        const entry = jsonObject(value);
        if (!entry || typeof entry.issue_field_name !== "string") throw new Error("invalid_github_issue_field");
        if (entry.issue_field_name !== field) continue;
        if (entry.value === null) return null;
        const stage = entry.data_type === "single_select" ? jsonObject(entry.single_select_option)?.name : entry.value;
        if (typeof stage !== "string") throw new Error("invalid_github_issue_stage");
        return stage;
      }
      if (!/;\s*rel="next"/.test(response.headers.get("link") ?? "")) return null;
    }
  }

  return async (ref, workflow, signal) => {
    const repository = `/repos/${workflow.repository}`;
    const { kind, number } = ref.object;
    if (kind === "pull_request") {
      const pr = await get(`${repository}/pulls/${number}`, signal);
      const baseRepository = jsonObject(jsonObject(pr?.base)?.repo);
      const headSha = jsonObject(pr?.head)?.sha;
      if (baseRepository?.id !== ref.repository.id || pr?.number !== number ||
        (pr.state !== "open" && pr.state !== "closed") || typeof headSha !== "string" || typeof pr.updated_at !== "string" ||
        typeof pr.draft !== "boolean" || typeof pr.merged !== "boolean" || (pr.closed_at !== null && typeof pr.closed_at !== "string")) {
        throw new Error("invalid_github_pr_response");
      }
      return { kind, state: pr.state, headSha, draft: pr.draft, merged: pr.merged, closedAt: pr.closed_at, updatedAt: pr.updated_at };
    }
    const issuePath = `${repository}/issues/${number}`;
    const [issue, liveRepository] = await Promise.all([get(issuePath, signal), get(repository, signal)]);
    if (issue?.number !== number || issue.pull_request || (issue.state !== "open" && issue.state !== "closed") ||
      typeof issue.updated_at !== "string" || !Array.isArray(issue.labels) ||
      (issue.state === "closed" && typeof issue.closed_at !== "string")) throw new Error("invalid_github_issue_response");
    const labels = issue.labels.map((label) => {
      const name = jsonObject(label)?.name;
      if (typeof name !== "string") throw new Error("invalid_github_issue_label");
      return name;
    });
    if (liveRepository?.id !== ref.repository.id) throw new Error("github_issue_repository_mismatch");
    const type = jsonObject(issue.type)?.name;
    if (issue.type != null && typeof type !== "string") throw new Error("invalid_github_issue_type");
    const fields = readIssueFields ? await readIssueFields(ref, workflow.issue.stageSource, signal) :
      { stage: await readStage(issuePath, workflow.issue.stageSource.field, signal) };
    return { kind, state: issue.state, labels, closedAt: typeof issue.closed_at === "string" ? issue.closed_at : null,
      issueType: typeof type === "string" ? type : null, ...fields, updatedAt: issue.updated_at };
  };
}
