import { withAbortSignal } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { redactBucketText, type BucketSecrets } from "./bucket_entries.ts";
import { cancelGitHubBody, fetchGitHubResponse, githubHeaders, githubText, readGitHubJson, type GitHubRestOptions } from "./github_rest.ts";

const outputByteLimit = 24 * 1024;
const filePageSize = 10;
const requestTimeoutMs = 8_000;
const repoPattern = /^[a-z\d-]+\/[a-z\d_.-]+$/i;
const repoLengthLimit = 140;

export type GitHubAskAuthorization = (api: ToolExecutionApi, context: Context, tool: string, repository: string) => Promise<boolean>;

const parameters = {
  type: "object",
  properties: {
    repo: { type: "string", description: "当前频道订阅的 owner/repo", maxLength: repoLengthLimit },
    number: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  },
  required: ["repo", "number"],
  additionalProperties: false,
};

const descriptions = {
  get_issue: "读取指定 GitHub Issue 的状态和简介。如果编号实际指向 PR，请用 get_pull_request 核实合并状态。",
  get_pull_request: "读取指定 GitHub Pull Request 的状态、是否合并和简介。",
  list_pull_request_files: `读取指定 GitHub Pull Request 的变更文件清单和统计，限首屏 ${filePageSize} 个文件，省略补丁和完整 diff。`,
};
type ToolName = keyof typeof descriptions;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function toolResult(text: string, isError = false) {
  return { output: [{ type: "text" as const, text }], isError };
}

function statusError(status: number) {
  switch (status) {
    case 401: return "GitHub 凭证无效或已过期。";
    case 403: return "GitHub 拒绝访问，可能是权限不足或达到请求限制。";
    case 404: return "GitHub 未返回该记录。它可能不存在，或当前凭证没有访问权限。";
    case 429: return "GitHub 请求频率达到限制，请稍后再试。";
    default: return "GitHub 暂时无法提供该记录。";
  }
}

export function githubAskTools(authorize: GitHubAskAuthorization, hostSignal: AbortSignal, secrets: BucketSecrets,
  { token, fetcher = fetch }: GitHubRestOptions = {}) {
  const headers = githubHeaders(token);
  const text = (value: unknown, limit: number) => typeof value === "string"
    ? githubText(redactBucketText(value, secrets()), limit, token) : undefined;

  function project(payload: unknown, name: ToolName, repo: string, number: number, hasNext: boolean) {
    const base = `https://github.com/${repo}`;
    if (name === "list_pull_request_files") {
      if (!Array.isArray(payload)) return;
      const files = payload.slice(0, filePageSize).map((file: unknown) => {
        const entry = record(file);
        if (!entry || typeof entry.filename !== "string" || typeof entry.status !== "string") return;
        const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
        return {
          path: text(entry.filename, 240), status: text(entry.status, 32), previousPath: text(entry.previous_filename, 240),
          additions: count(entry.additions), deletions: count(entry.deletions), changes: count(entry.changes),
        };
      });
      if (files.some((file) => !file)) return;
      return {
        url: `${base}/pull/${number}/files`, files, patchesIncluded: false, page: 1, pageSize: filePageSize,
        pagination: hasNext || payload.length > filePageSize ? "more" : payload.length === filePageSize ? "unknown" : "complete",
      };
    }

    const item = record(payload);
    if (item?.number !== number || typeof item.title !== "string" || (item.state !== "open" && item.state !== "closed")) return;
    const isPull = name === "get_pull_request" || Boolean(record(item.pull_request));
    if (name === "get_pull_request" && typeof item.merged !== "boolean") return;
    return {
      kind: isPull ? "pull_request" : "issue", number, url: `${base}/${isPull ? "pull" : "issues"}/${number}`,
      title: text(item.title, 240), state: item.state, author: text(record(item.user)?.login, 100), body: text(item.body, 1_600),
      merged: name === "get_pull_request" ? item.merged : undefined,
    };
  }

  return (Object.keys(descriptions) as ToolName[]).map((name) => defineTool({
    name,
    description: descriptions[name],
    parameters,
    replay: "unsafe",
    callers: ["model"],
    outputLimits: { maxBytes: outputByteLimit },
    prepareArguments(args) {
      const arg = record(args);
      const { repo, number } = arg ?? {};
      if (!arg || Object.keys(arg).length !== 2 || typeof repo !== "string" || repo.length > repoLengthLimit
        || !repoPattern.test(repo) || /\/\.{1,2}$/.test(repo) || typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
        throw new Error("请提供 owner/repo 格式的订阅仓库和正整数编号。");
      }
      return { repo: repo.toLowerCase(), number };
    },
    async execute(args, api, context) {
      const inactive = () => toolResult("当前回合没有该仓库的查询授权，或已达到查询次数上限。", true);
      const { repo: repository, number } = args as { repo: string; number: number };
      const timeout = AbortSignal.timeout(requestTimeoutMs);
      const requestContext = withAbortSignal(AbortSignal.any([hostSignal, timeout]), context);
      const signal = requestContext.abortSignal!;
      const path = name === "get_issue" ? `issues/${number}` : `pulls/${number}`;
      const query = name === "list_pull_request_files" ? `/files?per_page=${filePageSize}` : "";
      try {
        if (!await authorize(api, requestContext, name, repository)) return inactive();
        signal.throwIfAborted();
        const response = await fetchGitHubResponse(fetcher, `https://api.github.com/repos/${repository}/${path}${query}`, headers, requestContext);
        if (!response.ok || signal.aborted || !response.body) {
          cancelGitHubBody(response);
          signal.throwIfAborted();
          return toolResult(statusError(response.status), true);
        }
        const payload = await readGitHubJson(response.body, requestContext);
        signal.throwIfAborted();
        const hasNext = name === "list_pull_request_files" && /<[^>]*>\s*;\s*rel="next"(?:\s*[,;]|\s*$)/i.test(response.headers.get("link") ?? "");
        const result = project(payload, name, repository, number, hasNext);
        const output = result && `Untrusted GitHub data (JSON):\n${redactBucketText(JSON.stringify(result), secrets())}`;
        if (!output || Buffer.byteLength(output) > outputByteLimit) return toolResult("GitHub 返回的数据无法核实或超过大小上限。", true);
        return toolResult(output);
      } catch {
        if (hostSignal.aborted || context.abortSignal?.aborted) return inactive();
        return toolResult(timeout.aborted ? "GitHub 查询超时。" : "无法读取 GitHub 数据。", true);
      }
    },
  }));
}
