import { withAbortSignal, type Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { redactSecretText, type SecretRedactionConfig } from "./text_redact.ts";
import { cancelGitHubBody, fetchGitHubResponse, githubHeaders, githubText, readGitHubJson, type GitHubRestOptions } from "./github_rest.ts";
import { readIssueContractHash } from "./issue_contract.ts";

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
const bodyParameters = {
  ...objectParameters, required: ["repo", "kind", "number"], properties: {
    ...objectParameters.properties, kind: { enum: ["issue", "pull_request"] },
    offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0 },
    maxChars: { type: "integer", minimum: 1, maximum: 12_000, default: 12_000 },
  },
};
const commentParameters = {
  ...objectParameters, properties: {
    ...objectParameters.properties,
    page: { type: "integer", minimum: 1, maximum: 100, default: 1 },
    perPage: { type: "integer", minimum: 1, maximum: 20, default: 10 },
  },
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
    label: { type: "string", minLength: 1, maxLength: 100 },
    labels: { type: "array", maxItems: 10, items: { type: "string", minLength: 1, maxLength: 100 } },
    stage: { type: "string", minLength: 1, maxLength: 100, description: "筛选当前页中组织 Stage 字段精确匹配的 Issue。" },
    includeStage: { type: "boolean", description: "默认读取工作流配置的组织 Stage 字段，可设为 false 跳过。" },
  },
};

const descriptions = {
  get_issue: "读取指定 GitHub Issue 的状态、简介、标签和已配置的组织 Stage 字段。如果编号实际指向 PR，请用 get_pull_request 核实合并状态。",
  get_pull_request: "读取指定 GitHub Pull Request 的状态、是否为草稿、是否合并、标签和简介。",
  read_github_body: "分段读取 Issue 或 PR 脱敏后的正文，不查询 Stage。使用返回的 nextOffset 继续读取。",
  list_issue_comments: "分页读取 Issue 或 PR 的讨论评论（不含行内审查评论）。如有输出裁剪，可减小 perPage 重新分页。",
  list_pull_request_files: `读取指定 GitHub Pull Request 的变更文件清单和统计，限首屏 ${filePageSize} 个文件，省略补丁和完整 diff。`,
  list_issues: "分页查询 GitHub Issue，支持按状态、标签和已配置的组织 Stage 筛选，返回可用的工作流契约哈希。",
  list_pull_requests: "分页查询 GitHub Pull Request，支持按状态筛选，返回草稿状态和标签。",
};
type ToolName = keyof typeof descriptions;
type ListArgs = { repo: string; state: "open" | "closed" | "all"; page: number; perPage: number; labels?: string[]; includeStage?: boolean; stage?: string };
type ObjectArgs = { repo: string; number: number };

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function boundedInteger(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= maximum;
}

type BodyArgs = ObjectArgs & { kind: "issue" | "pull_request"; offset: number; maxChars: number };
type CommentArgs = ObjectArgs & { page: number; perPage: number };

function parseArguments(args: unknown, parameters: typeof objectParameters | typeof listParameters, name: ToolName): ObjectArgs | ListArgs | BodyArgs | CommentArgs {
  const arg = record(args);
  const repo = arg?.repo;
  if (!arg || typeof repo !== "string" || repo.length > repoLengthLimit || !repoPattern.test(repo) || /\/\.{1,2}$/.test(repo)
    || repo.trim() !== repo || Object.keys(arg).some(key => !Object.hasOwn(parameters.properties, key))) {
    throw new Error("请提供 owner/repo 格式的订阅仓库和有效查询参数。");
  }
  if (name !== "list_issues" && name !== "list_pull_requests") {
    if (!boundedInteger(arg.number, Number.MAX_SAFE_INTEGER)) throw new Error("请提供正整数编号。");
    const object = { repo: repo.toLowerCase(), number: arg.number };
    if (name === "read_github_body") {
      const { kind, offset = 0, maxChars = 12_000 } = arg;
      if ((kind !== "issue" && kind !== "pull_request") || (offset !== 0 && !boundedInteger(offset, Number.MAX_SAFE_INTEGER)) ||
        !boundedInteger(maxChars, 12_000)) throw new Error("请提供有效的对象类型、正文偏移量和长度。");
      return { ...object, kind, offset, maxChars };
    }
    if (name === "list_issue_comments") {
      const { page = 1, perPage = 10 } = arg;
      if (!boundedInteger(page, 100) || !boundedInteger(perPage, 20)) throw new Error("请提供有效的评论分页参数。");
      return { ...object, page, perPage };
    }
    return object;
  }
  const { state = "open", page = 1, perPage = 20, label, labels = label === undefined ? undefined : [label], includeStage, stage } = arg;
  if ((state !== "open" && state !== "closed" && state !== "all") || !boundedInteger(page, 100) || !boundedInteger(perPage, 30)
    || (includeStage !== undefined && typeof includeStage !== "boolean") || (label !== undefined && arg.labels !== undefined)
    || (stage !== undefined && (typeof stage !== "string" || !stage.trim() || stage.length > 100 || /\p{Cc}/u.test(stage) || includeStage === false))) {
    throw new Error("请提供有效的状态、标签、分页参数或 Stage 查询选项。");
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
    ...(parsedLabels !== undefined && { labels: parsedLabels }), ...(includeStage !== undefined && { includeStage }),
    ...(stage !== undefined && { stage: stage.trim() }) };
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

function validateItem(raw: Record<string, unknown> | undefined) {
  if (!raw || typeof raw.title !== "string" || (raw.state !== "open" && raw.state !== "closed")
    || !boundedInteger(raw.number, Number.MAX_SAFE_INTEGER)) return;
  let labels: string[] | undefined;
  if (raw.labels !== undefined) {
    if (!Array.isArray(raw.labels)) return;
    labels = [];
    for (const label of raw.labels) {
      const value = typeof label === "string" ? label : record(label)?.name;
      if (typeof value !== "string" || !value.trim()) return;
      labels.push(value);
    }
  }
  return { raw, number: raw.number, labels };
}
type ValidatedItem = NonNullable<ReturnType<typeof validateItem>>;

function validateList(payload: unknown, perPage: number, isIssue: boolean) {
  if (!Array.isArray(payload)) return;
  const items: ValidatedItem[] = [];
  let filteredPullRequests = 0;
  for (const value of payload.slice(0, perPage)) {
    const raw = record(value);
    if (isIssue && record(raw?.pull_request)) {
      filteredPullRequests++;
      continue;
    }
    const item = validateItem(raw);
    if (!item) return;
    items.push(item);
  }
  return { items, filteredPullRequests, length: payload.length };
}

function insideSurrogatePair(body: string, offset: number) {
  // githubText has already made the entire body well-formed.
  const unit = body.charCodeAt(offset);
  return unit >= 0xdc00 && unit <= 0xdfff;
}

function bodySlice(body: string, offset: number, length: number) {
  let end = offset + length;
  if (length > 0 && insideSurrogatePair(body, end)) end += length === 1 ? 1 : -1;
  return body.slice(offset, end).toWellFormed();
}

function projectBody(fullBody: string, limit: number) {
  const body = bodySlice(fullBody, 0, limit);
  return { body, bodyLength: fullBody.length, bodyTruncated: body.length < fullBody.length };
}

export function githubAskTools(authorize: GitHubAskAuthorization, hostSignal: AbortSignal, secrets: SecretRedactionConfig,
  { token, fetcher = fetch, issueStageField }: GitHubAskOptions = {}) {
  const headers = githubHeaders(token);
  type ProjectText = (value: unknown, limit: number) => string | undefined;
  const encode = (value: object, activeSecrets: readonly string[]) => {
    // Redact individual values before JSON escaping so redaction cannot change the JSON structure.
    const serialized = JSON.stringify(value, (key, entry: unknown) => {
      // Body slices are already redacted in full. Keep the emitted lengths and offsets stable.
      if (key === "body" || typeof entry !== "string") return entry;
      const redacted = redactSecretText(entry, activeSecrets);
      return token ? redacted.replaceAll(token, "[已隐藏]") : redacted;
    });
    return `Untrusted GitHub data (JSON):\n${serialized.replaceAll("<", "\\u003c")}`;
  };

  function itemSummary({ raw, number, labels }: ValidatedItem, base: string, isPull: boolean, text: ProjectText) {
    const projectedLabels = labels?.map(label => text(label.trim(), 100));
    if (projectedLabels?.some(label => !label?.trim())) return;
    return {
      url: `${base}/${isPull ? "pull" : "issues"}/${number}`, number, title: text(raw.title, 240), state: raw.state,
      labels: projectedLabels, author: text(record(raw.user)?.login, 100), updatedAt: text(raw.updated_at, 40),
      ...(isPull && typeof raw.draft === "boolean" && { draft: raw.draft }),
    };
  }

  async function fetchResponse(url: string, context: Context, captureSecrets: () => boolean) {
    try {
      return await fetchGitHubResponse(fetcher, url, headers, context);
    } finally {
      captureSecrets();
    }
  }

  async function readStage(url: string, field: string, context: Context, captureSecrets: () => boolean,
    allowAnotherPage = () => true): Promise<string | null | undefined> {
    try {
      for (let page = 1; page <= stagePageLimit; page++) {
        if (page > 1 && !allowAnotherPage()) return;
        const response = await fetchResponse(`${url}/issue-field-values?per_page=100&page=${page}`, context, captureSecrets);
        if (!response.ok || !response.body) {
          cancelGitHubBody(response);
          return;
        }
        const values = await readGitHubJson(response.body, context).finally(captureSecrets);
        context.abortSignal?.throwIfAborted();
        if (!Array.isArray(values)) return;
        for (const value of values) {
          const entry = record(value);
          if (typeof entry?.issue_field_name !== "string") return;
          if (entry.issue_field_name !== field) continue;
          if (entry.value === null) return null;
          const stage = entry.data_type === "single_select" ? record(entry.single_select_option)?.name : entry.value;
          return typeof stage === "string" ? stage : undefined;
        }
        if (!hasNextPage(response)) return null;
      }
    } catch {
      // Keep the verified issue when its field data could not be read within this call's deadline.
    }
  }

  async function readStages(items: ValidatedItem[], url: string, stageField: string, context: Context, captureSecrets: () => boolean) {
    const count = Math.min(items.length, stageBatchLimit);
    // Reserve one request for each selected issue before spending any on later pages.
    let extraRequests = stageBatchLimit - count;
    const allowAnotherPage = () => {
      if (extraRequests === 0) return false;
      extraRequests--;
      return true;
    };
    const values: (string | null | undefined)[] = [];
    let next = 0;
    let stageUnavailableCount = 0;
    await Promise.all(Array.from({ length: Math.min(count, stageConcurrency) }, async () => {
      while (next < count) {
        const index = next++;
        const stage = await readStage(`${url}/${items[index].number}`, stageField, context, captureSecrets, allowAnotherPage);
        values[index] = stage;
        if (stage === undefined) stageUnavailableCount++;
      }
    }));
    return { field: stageField, values, ...(items.length > count && { stagesTruncated: true }),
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

  function projectList(list: NonNullable<ReturnType<typeof validateList>>, args: ListArgs, isIssue: boolean, response: Response,
    base: string, stages: Awaited<ReturnType<typeof readStages>> | undefined, text: ProjectText) {
    const { repo, state, page, perPage, labels, stage: stageFilter } = args;
    const { length, filteredPullRequests } = list;
    const items = [];
    for (const [index, item] of list.items.entries()) {
      const stage = stages?.values[index];
      if (stageFilter !== undefined && stage !== stageFilter) continue;
      const summary = itemSummary(item, base, !isIssue, text);
      if (!summary) return;
      items.push({ ...summary, stage: stage === null ? null : text(stage, 100),
        ...(isIssue && { contractHash: text(readIssueContractHash(item.raw.body), 64) }) });
    }
    return {
      repo, url: `${base}/${isIssue ? "issues" : "pulls"}`, state, page, perPage,
      pagination: pagination(hasNextPage(response) || length > perPage, length, perPage),
      ...(isIssue && { filteredPullRequests }), ...(labels?.length && { labels: labels.map(label => text(label, 100)) }),
      ...(stageFilter !== undefined && { stageFilter: text(stageFilter, 100), ...(!stages && { stageStatus: "unconfigured" }) }),
      ...(stages && { stageField: text(stages.field, stages.field.length), stagesTruncated: stages.stagesTruncated,
        stageUnavailableCount: stages.stageUnavailableCount }), items,
    };
  }

  function encodeObject(item: ValidatedItem, name: ToolName, base: string, isPull: boolean, hasStage: boolean,
    stage: string | null | undefined, text: ProjectText, activeSecrets: readonly string[]) {
    const summary = itemSummary(item, base, isPull, text);
    if (!summary) return;
    const full = text(item.raw.body, Infinity) ?? "";
    return encodePrefix(Math.min(full.length, 4_000), length => {
      const body = projectBody(full, length);
      return { kind: isPull ? "pull_request" : "issue", ...summary, ...body,
        ...(body.bodyTruncated && { nextBodyOffset: body.body.length }),
        merged: name === "get_pull_request" ? item.raw.merged : undefined,
        ...(!isPull && { issueType: text(record(item.raw.type)?.name, 100), contractHash: text(readIssueContractHash(item.raw.body), 64) }),
        ...(hasStage && (stage === undefined ? { stageStatus: "unavailable" } : { stage: stage === null ? null : text(stage, 100) })),
      };
    }, activeSecrets);
  }

  function encodePrefix(total: number, project: (length: number) => object, activeSecrets: readonly string[]) {
    const full = encode(project(total), activeSecrets);
    if (Buffer.byteLength(full) <= outputByteLimit) return full;
    let low = 0;
    let high = total - 1;
    while (low < high) {
      const length = Math.ceil((low + high) / 2);
      if (Buffer.byteLength(encode(project(length), activeSecrets)) <= outputByteLimit) low = length;
      else high = length - 1;
    }
    if (low > 0) return encode(project(low), activeSecrets);
  }

  function encodeList<T>(result: { items: T[]; pagination: Pagination }, activeSecrets: readonly string[]) {
    return encodePrefix(result.items.length, length => length === result.items.length ? result :
      { ...result, pagination: "more", truncated: true, items: result.items.slice(0, length) }, activeSecrets);
  }

  function encodeBody(args: BodyArgs, full: string, url: string, activeSecrets: readonly string[]) {
    const { offset: requestedOffset, maxChars, kind, number } = args;
    const offset = insideSurrogatePair(full, requestedOffset) ? requestedOffset - 1 : requestedOffset;
    return encodePrefix(Math.max(0, Math.min(maxChars, full.length - offset)), length => {
      const body = bodySlice(full, offset, length);
      const next = offset + body.length;
      const hasMore = next < full.length;
      return { url, kind, number, offset, returnedLength: body.length, totalLength: full.length,
        hasMore, nextOffset: hasMore ? next : null, body };
    }, activeSecrets);
  }

  function projectComments(payload: unknown, { number, page, perPage }: CommentArgs, response: Response, base: string, text: ProjectText) {
    if (!Array.isArray(payload)) return;
    const items = [];
    for (const raw of payload.slice(0, perPage)) {
      const item = record(raw);
      const user = record(item?.user);
      if (!item || !boundedInteger(item.id, Number.MAX_SAFE_INTEGER) || typeof item.body !== "string" ||
        typeof item.created_at !== "string" || typeof item.updated_at !== "string" ||
        (item.user !== null && typeof user?.login !== "string")) return;
      items.push({ id: item.id, author: text(user?.login, 100) ?? null, createdAt: text(item.created_at, 40),
        updatedAt: text(item.updated_at, 40), ...projectBody(text(item.body, Infinity)!, 2_000) });
    }
    return { url: `${base}/issues/${number}`, number, page, perPage, items,
      pagination: pagination(hasNextPage(response) || payload.length > perPage, payload.length, perPage) };
  }

  return (Object.keys(descriptions) as ToolName[]).map((name) => {
    const isList = name === "list_issues" || name === "list_pull_requests";
    const parameters = name === "list_issues" ? issueListParameters : isList ? listParameters : name === "read_github_body" ? bodyParameters
      : name === "list_issue_comments" ? commentParameters : objectParameters;
    return defineTool({
      name,
      description: descriptions[name],
      parameters,
      replay: "unsafe",
      callers: ["model"],
      outputLimits: { maxBytes: outputByteLimit },
      prepareArguments: args => parseArguments(args, parameters, name),
      async execute(args, api, context) {
        const inactive = () => toolResult("当前回合没有该仓库的查询授权，或已达到查询次数上限。", true);
        const toolArgs = args as ListArgs | ObjectArgs | BodyArgs | CommentArgs;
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
          const redactionUnavailable = () => toolResult("脱敏配置不可用，已拒绝输出 GitHub 数据。", true);
          const observedSecrets = new Set<string>(token ? [token] : []);
          let secretsUnavailable = false;
          const captureSecrets = () => {
            try {
              const current = secrets();
              if (current) {
                for (const value of current) observedSecrets.add(value);
                return true;
              }
            } catch {
              // An exception during secret lookup also makes the snapshot unavailable.
            }
            secretsUnavailable = true;
            return false;
          };
          if (!captureSecrets()) return redactionUnavailable();
          const object = "number" in toolArgs ? toolArgs : undefined;
          const body = "kind" in toolArgs ? toolArgs : undefined;
          const comments = name === "list_issue_comments" ? toolArgs as CommentArgs : undefined;
          const base = `https://github.com/${repository}`;
          const collection = isIssue || comments || body?.kind === "issue" ? "issues" : "pulls";
          const files = name === "list_pull_request_files";
          const suffix = files ? "/files" : comments ? "/comments" : "";
          const url = `https://api.github.com/repos/${repository}/${collection}${object ? `/${object.number}${suffix}` : ""}`;
          const query = new URLSearchParams();
          const page = list ?? comments;
          if (list) query.set("state", list.state);
          if (page) {
            query.set("per_page", String(page.perPage));
            query.set("page", String(page.page));
            if (list?.labels?.length) query.set("labels", list.labels.join(","));
          } else if (files) query.set("per_page", String(filePageSize));
          const response = await fetchResponse(query.size ? `${url}?${query}` : url, requestContext, captureSecrets);
          if (!response.ok || signal.aborted || !response.body) {
            cancelGitHubBody(response);
            signal.throwIfAborted();
            return toolResult(statusError(response.status), true);
          }
          const payload = await readGitHubJson(response.body, requestContext).finally(captureSecrets);
          signal.throwIfAborted();
          const listData = list ? validateList(payload, list.perPage, isIssue) : undefined;
          const item = object && !files ? validateItem(record(payload)) : undefined;
          const itemData = item && item.number === object?.number
            && (name !== "get_pull_request" || typeof item.raw.merged === "boolean") ? item : undefined;
          const isPull = name === "get_pull_request" || Boolean(record(itemData?.raw.pull_request));
          const stages = listData && stageField !== undefined
            ? await readStages(listData.items, url, stageField, requestContext, captureSecrets) : undefined;
          const itemStageField = itemData && !isPull ? stageField : undefined;
          const stage = itemStageField !== undefined ? await readStage(url, itemStageField, requestContext, captureSecrets) : undefined;
          turnContext.abortSignal?.throwIfAborted();
          // Keep complete field values until every request has contributed its secret snapshots.
          captureSecrets();
          if (secretsUnavailable) return redactionUnavailable();
          const finalSecrets = [...observedSecrets];
          const text: ProjectText = (value, limit) => typeof value === "string"
            ? githubText(redactSecretText(value, finalSecrets), limit, token) : undefined;
          let output;
          if (body) {
            const raw = record(payload);
            const isPullBody = body.kind === "pull_request";
            if (raw?.number === body.number && (isPullBody || !record(raw.pull_request)) &&
              (raw.body === null || typeof raw.body === "string")) {
              output = encodeBody(body, text(raw.body, Infinity) ?? "", `${base}/${isPullBody ? "pull" : "issues"}/${body.number}`, finalSecrets);
            }
          } else if (comments) {
            const result = projectComments(payload, comments, response, base, text);
            if (result) output = encodeList(result, finalSecrets);
          } else if (list && listData) {
            const result = projectList(listData, list, isIssue, response, base, stages, text);
            if (result) output = encodeList(result, finalSecrets);
          } else if (object && files) {
            const result = projectFiles(payload, `${base}/pull/${object.number}/files`, response, text);
            if (result) output = encode(result, finalSecrets);
          } else if (itemData) {
            output = encodeObject(itemData, name, base, isPull, itemStageField !== undefined, stage, text, finalSecrets);
          }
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
