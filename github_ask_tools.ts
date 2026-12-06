import { withAbortSignal, type Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { redactBucketText, type BucketSecrets } from "./bucket_entries.ts";
import { cancelGitHubBody, fetchGitHubResponse, githubHeaders, githubText, readGitHubJson, type GitHubRestOptions } from "./github_rest.ts";

const outputByteLimit = 24 * 1024;
const filePageSize = 10;
const requestTimeoutMs = 8_000;
const stageTimeoutMs = 15_000;
const stageBatchLimit = 20;
const stageConcurrency = 5;
const stagePageLimit = 5;
const repoPattern = /^[a-z\d-]+\/[a-z\d_.-]+$/i;
const repoLengthLimit = 140;

export type GitHubAskAuthorization = (api: ToolExecutionApi, context: Context, tool: string, repository: string) => Promise<boolean>;
export type GitHubAskOptions = GitHubRestOptions & { issueStageField?: (repository: string) => string | undefined };

const repoParameter = { type: "string", description: "当前频道订阅的 owner/repo", maxLength: repoLengthLimit };
const objectParameters = {
  type: "object", additionalProperties: false, required: ["repo", "number"],
  properties: { repo: repoParameter, number: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } },
};
const listProperties = {
  repo: repoParameter,
  state: { type: "string", enum: ["open", "closed", "all"], default: "open" },
  page: { type: "integer", minimum: 1, maximum: 100, default: 1 },
  perPage: { type: "integer", minimum: 1, maximum: 30, default: 20 },
};
const listParameters = { type: "object", additionalProperties: false, required: ["repo"], properties: listProperties };
const issueListParameters = {
  ...listParameters,
  properties: {
    ...listProperties,
    labels: { type: "array", maxItems: 10, items: { type: "string", minLength: 1, maxLength: 100 } },
    includeStage: { type: "boolean", description: "默认读取工作流配置的组织 Stage 字段，可设为 false 跳过。" },
  },
};

const descriptions = {
  get_issue: "读取指定 GitHub Issue 的状态、简介、标签和已配置的组织 Stage 字段。如果编号实际指向 PR，请用 get_pull_request 核实合并状态。",
  get_pull_request: "读取指定 GitHub Pull Request 的状态、是否为草稿、是否合并、标签和简介。",
  list_pull_request_files: `读取指定 GitHub Pull Request 的变更文件清单和统计，限首屏 ${filePageSize} 个文件，省略补丁和完整 diff。`,
  list_issues: "分页查询 GitHub Issue，支持按状态和标签筛选，返回已配置的组织 Stage 字段。",
  list_pull_requests: "分页查询 GitHub Pull Request，支持按状态筛选，返回草稿状态和标签。",
};
type ToolName = keyof typeof descriptions;
type ListArgs = { repo: string; state: "open" | "closed" | "all"; page: number; perPage: number; labels?: string[]; includeStage?: boolean };
type ObjectArgs = { repo: string; number: number };

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function boundedInteger(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= maximum;
}

function parseArguments(args: unknown, parameters: typeof objectParameters | typeof listParameters, isList: boolean): ObjectArgs | ListArgs {
  const arg = record(args);
  const repo = arg?.repo;
  if (!arg || typeof repo !== "string" || repo.length > repoLengthLimit || !repoPattern.test(repo) || /\/\.{1,2}$/.test(repo)
    || repo.trim() !== repo || Object.keys(arg).some(key => !Object.hasOwn(parameters.properties, key))) {
    throw new Error("请提供 owner/repo 格式的订阅仓库和有效查询参数。");
  }
  if (!isList) {
    if (!boundedInteger(arg.number, Number.MAX_SAFE_INTEGER)) throw new Error("请提供正整数编号。");
    return { repo: repo.toLowerCase(), number: arg.number };
  }
  const { state = "open", page = 1, perPage = 20, labels, includeStage } = arg;
  if ((state !== "open" && state !== "closed" && state !== "all") || !boundedInteger(page, 100) || !boundedInteger(perPage, 30)
    || (includeStage !== undefined && typeof includeStage !== "boolean")) {
    throw new Error("请提供有效的状态、分页参数或 Stage 查询选项。");
  }
  let parsedLabels: string[] | undefined;
  if (labels !== undefined) {
    if (!Array.isArray(labels) || labels.length > 10) throw new Error("标签必须是至多 10 项的数组。");
    parsedLabels = [];
    for (const label of labels) {
      if (typeof label !== "string" || /[,\p{Cc}]/u.test(label)) throw new Error("标签不能含逗号或控制字符。");
      const trimmed = label.trim();
      if (!trimmed || trimmed.length > 100) throw new Error("每个标签须含 1 至 100 个字符。");
      parsedLabels.push(trimmed);
    }
  }
  return { repo: repo.toLowerCase(), state, page, perPage,
    ...(parsedLabels !== undefined && { labels: parsedLabels }), ...(includeStage !== undefined && { includeStage }) };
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

const hasNextPage = (response: Response) => /<[^>]*>\s*;\s*rel="next"(?:\s*[,;]|\s*$)/i.test(response.headers.get("link") ?? "");
type Pagination = "more" | "unknown" | "complete";
function pagination(hasNext: boolean, length: number, pageSize: number): Pagination {
  return hasNext ? "more" : length === pageSize ? "unknown" : "complete";
}

const validItem = (item: Record<string, unknown> | undefined) => item && typeof item.title === "string"
  && (item.state === "open" || item.state === "closed");

export function githubAskTools(authorize: GitHubAskAuthorization, hostSignal: AbortSignal, secrets: BucketSecrets,
  { token, fetcher = fetch, issueStageField }: GitHubAskOptions = {}) {
  const headers = githubHeaders(token);
  type ProjectText = (value: unknown, limit: number) => string | undefined;
  const encode = (value: object, activeSecrets: readonly string[]) => {
    // Redact individual values before JSON escaping so redaction cannot change the JSON structure.
    const serialized = JSON.stringify(value, (_key, entry: unknown) => {
      if (typeof entry !== "string") return entry;
      const redacted = redactBucketText(entry, activeSecrets);
      return token ? redacted.replaceAll(token, "[已隐藏]") : redacted;
    });
    return `Untrusted GitHub data (JSON):\n${serialized.replaceAll("<", "\\u003c")}`;
  };

  function itemSummary(item: Record<string, unknown>, base: string, number: number, isPull: boolean, text: ProjectText) {
    let labels: string[] | undefined;
    if (item.labels !== undefined) {
      if (!Array.isArray(item.labels)) return;
      labels = [];
      for (const label of item.labels) {
        const value = typeof label === "string" ? label : record(label)?.name;
        if (typeof value !== "string") return;
        const name = text(value.trim(), 100);
        if (!name?.trim()) return;
        labels.push(name);
      }
    }
    return {
      url: `${base}/${isPull ? "pull" : "issues"}/${number}`, number, title: text(item.title, 240), state: item.state,
      labels, author: text(record(item.user)?.login, 100), updatedAt: text(item.updated_at, 40),
      ...(isPull && typeof item.draft === "boolean" && { draft: item.draft }),
    };
  }
  type IssueSummary = NonNullable<ReturnType<typeof itemSummary>> & { stage?: string | null };

  async function readStage(url: string, field: string, context: Context, text: ProjectText,
    allowAnotherPage = () => true): Promise<string | null | undefined> {
    try {
      for (let page = 1; page <= stagePageLimit; page++) {
        if (page > 1 && !allowAnotherPage()) return;
        const response = await fetchGitHubResponse(fetcher, `${url}/issue-field-values?per_page=100&page=${page}`, headers, context);
        if (!response.ok || !response.body) {
          cancelGitHubBody(response);
          return;
        }
        const values = await readGitHubJson(response.body, context);
        context.abortSignal?.throwIfAborted();
        if (!Array.isArray(values)) return;
        for (const value of values) {
          const entry = record(value);
          if (typeof entry?.issue_field_name !== "string") return;
          if (entry.issue_field_name !== field) continue;
          if (entry.value === null) return null;
          return text(entry.data_type === "single_select" ? record(entry.single_select_option)?.name : entry.value, 100);
        }
        if (!hasNextPage(response)) return null;
      }
    } catch {
      // Keep the verified issue when its field data could not be read within this call's deadline.
    }
  }

  async function addStages(items: IssueSummary[], url: string, stageField: string, context: Context, text: ProjectText) {
    const count = Math.min(items.length, stageBatchLimit);
    // Reserve one request for each selected issue before spending any on later pages.
    let extraRequests = stageBatchLimit - count;
    const allowAnotherPage = () => {
      if (extraRequests === 0) return false;
      extraRequests--;
      return true;
    };
    let next = 0;
    let stageUnavailableCount = 0;
    await Promise.all(Array.from({ length: Math.min(count, stageConcurrency) }, async () => {
      while (next < count) {
        const item = items[next++];
        const stage = await readStage(`${url}/${item.number}`, stageField, context, text, allowAnotherPage);
        if (stage === undefined) stageUnavailableCount++;
        else item.stage = stage;
      }
    }));
    return { stageField: text(stageField, stageField.length), ...(items.length > count && { stagesTruncated: true }),
      ...(stageUnavailableCount > 0 && { stageUnavailableCount }) };
  }

  function projectFiles(payload: unknown, url: string, response: Response, text: ProjectText) {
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
    return { url, files, patchesIncluded: false, page: 1, pageSize: filePageSize,
      pagination: pagination(hasNextPage(response) || payload.length > filePageSize, payload.length, filePageSize) };
  }

  async function projectList(payload: unknown, args: ListArgs, isIssue: boolean, response: Response, url: string,
    base: string, stageField: string | undefined, context: Context, text: ProjectText) {
    if (!Array.isArray(payload)) return;
    const { repo, state, page, perPage, labels } = args;
    const pageEntries = payload.slice(0, perPage);
    const items: IssueSummary[] = [];
    let filteredPullRequests = 0;
    for (const value of pageEntries) {
      const item = record(value);
      if (isIssue && Boolean(record(item?.pull_request))) {
        filteredPullRequests++;
        continue;
      }
      if (!validItem(item) || !boundedInteger(item?.number, Number.MAX_SAFE_INTEGER)) return;
      const summary = itemSummary(item, base, item.number, !isIssue, text);
      if (!summary) return;
      items.push(summary);
    }
    const stages = stageField === undefined ? undefined : await addStages(items, url, stageField, context, text);
    return {
      repo, url: `${base}/${isIssue ? "issues" : "pulls"}`, state, page, perPage,
      pagination: pagination(hasNextPage(response) || payload.length > perPage, payload.length, perPage),
      ...(isIssue && { filteredPullRequests }), ...(labels?.length && { labels: labels.map(label => text(label, 100)) }),
      ...stages, items,
    };
  }

  async function projectObject(payload: unknown, name: ToolName, number: number, url: string, base: string,
    stageField: string | undefined, context: Context, text: ProjectText) {
    const item = record(payload);
    if (item?.number !== number || !validItem(item)) return;
    const isPull = name === "get_pull_request" || Boolean(record(item.pull_request));
    if (name === "get_pull_request" && typeof item.merged !== "boolean") return;
    const summary = itemSummary(item, base, number, isPull, text);
    if (!summary) return;
    const stage = !isPull && stageField !== undefined ? await readStage(url, stageField, context, text) : undefined;
    return {
      kind: isPull ? "pull_request" : "issue", ...summary, body: text(item.body, 1_600),
      merged: name === "get_pull_request" ? item.merged : undefined,
      ...(!isPull && stageField !== undefined && (stage === undefined ? { stageStatus: "unavailable" } : { stage })),
    };
  }

  function encodeList(result: NonNullable<Awaited<ReturnType<typeof projectList>>>, activeSecrets: readonly string[]) {
    let output = encode(result, activeSecrets);
    if (Buffer.byteLength(output) <= outputByteLimit) return output;
    const truncated = { ...result, pagination: "more", truncated: true };
    // Find the longest fitting prefix without repeatedly serializing a large response.
    let low = 0;
    let high = result.items.length;
    while (low < high) {
      const length = Math.ceil((low + high) / 2);
      output = encode({ ...truncated, items: result.items.slice(0, length) }, activeSecrets);
      if (Buffer.byteLength(output) <= outputByteLimit) low = length;
      else high = length - 1;
    }
    if (result.items.length > 0 && low === 0) return;
    return encode({ ...truncated, items: result.items.slice(0, low) }, activeSecrets);
  }

  return (Object.keys(descriptions) as ToolName[]).map((name) => {
    const isList = name === "list_issues" || name === "list_pull_requests";
    const parameters = name === "list_issues" ? issueListParameters : isList ? listParameters : objectParameters;
    return defineTool({
      name,
      description: descriptions[name],
      parameters,
      replay: "unsafe",
      callers: ["model"],
      outputLimits: { maxBytes: outputByteLimit },
      prepareArguments: args => parseArguments(args, parameters, isList),
      async execute(args, api, context) {
        const inactive = () => toolResult("当前回合没有该仓库的查询授权，或已达到查询次数上限。", true);
        const toolArgs = args as ListArgs | ObjectArgs;
        const { repo: repository } = toolArgs;
        let timeout: AbortSignal | undefined;
        try {
          const turnContext = withAbortSignal(hostSignal, context);
          turnContext.abortSignal?.throwIfAborted();
          const list = "state" in toolArgs ? toolArgs : undefined;
          const isIssue = name === "list_issues" || name === "get_issue";
          const stageField = isIssue && list?.includeStage !== false ? issueStageField?.(repository) : undefined;
          timeout = AbortSignal.timeout(stageField === undefined ? requestTimeoutMs : stageTimeoutMs);
          const requestContext = withAbortSignal(timeout, turnContext);
          const signal = requestContext.abortSignal!;
          if (!await authorize(api, requestContext, name, repository)) return inactive();
          signal.throwIfAborted();
          const initialSecrets = secrets();
          if (!initialSecrets) return toolResult("脱敏配置不可用，已拒绝输出 GitHub 数据。", true);
          let secretsUnavailable = false;
          const resolveSecrets = () => {
            const current = secrets();
            if (!current) {
              secretsUnavailable = true;
              return;
            }
            return token ? [...initialSecrets, ...current, token] : [...initialSecrets, ...current];
          };
          const text: ProjectText = (value, limit) => typeof value === "string"
            ? githubText(redactBucketText(value, resolveSecrets()), limit, token) : undefined;
          const object = "number" in toolArgs ? toolArgs : undefined;
          const base = `https://github.com/${repository}`;
          const collection = isIssue ? "issues" : "pulls";
          const files = name === "list_pull_request_files";
          const url = `https://api.github.com/repos/${repository}/${collection}${object ? `/${object.number}${files ? "/files" : ""}` : ""}`;
          const query = new URLSearchParams();
          if (list) {
            query.set("state", list.state);
            query.set("per_page", String(list.perPage));
            query.set("page", String(list.page));
            if (list.labels?.length) query.set("labels", list.labels.join(","));
          } else if (files) query.set("per_page", String(filePageSize));
          const response = await fetchGitHubResponse(fetcher, query.size ? `${url}?${query}` : url, headers, requestContext);
          if (!response.ok || signal.aborted || !response.body) {
            cancelGitHubBody(response);
            signal.throwIfAborted();
            return toolResult(statusError(response.status), true);
          }
          const payload = await readGitHubJson(response.body, requestContext);
          signal.throwIfAborted();
          const listResult = list ? await projectList(payload, list, isIssue, response, url, base, stageField, requestContext, text) : undefined;
          let objectResult;
          if (object) {
            objectResult = files ? projectFiles(payload, `${base}/pull/${object.number}/files`, response, text)
              : await projectObject(payload, name, object.number, url, base, stageField, requestContext, text);
          }
          turnContext.abortSignal?.throwIfAborted();
          const finalSecrets = resolveSecrets();
          if (secretsUnavailable || !finalSecrets) return toolResult("脱敏配置不可用，已拒绝输出 GitHub 数据。", true);
          const output = listResult ? encodeList(listResult, finalSecrets) : objectResult && encode(objectResult, finalSecrets);
          if (!output || Buffer.byteLength(output) > outputByteLimit) return toolResult("GitHub 返回的数据无法核实或超过大小上限。", true);
          return toolResult(output);
        } catch {
          if (hostSignal.aborted || context.abortSignal?.aborted) return inactive();
          return toolResult(timeout?.aborted ? "GitHub 查询超时。" : "无法读取 GitHub 数据。", true);
        }
      },
    });
  });
}
