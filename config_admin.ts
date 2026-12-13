import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ControlStore } from "./control_store.ts";
import { isGitBranchName, isReservedConfigKey, parseChannelsOverride, parseWorkflowConfigV2, readOptionalLayerFile, trustedPath,
  type ChannelsOverride, type WorkflowV2, type WorkflowV2Route } from "./native_config.ts";
import type { ChannelBindingPolicy, ChannelTriggerMode, ControlPolicy, PolicyProvider } from "./policy_provider.ts";
import { discoverRegistryRepos, isRegistryId, isRegistryPath, parseRegistryText, readRepositoryIdentity,
  workflowSlug, writeConfigAtomic } from "./repo_registry.ts";
import { redactOutbound } from "./text_redact.ts";

type ChannelOptions = { triggerMode?: ChannelTriggerMode; dailyCutoffHourLocal?: number; allowCrossRepoRead?: boolean };
type ChannelAction = { channelId: string } & (
  | ({ kind: "channel_bind_repo"; repo: string; role: "primary" | "topic" } & ChannelOptions)
  | ({ kind: "channel_bind_ops"; operatorGroup: string } & ChannelOptions)
  | ({ kind: "channel_update" } & ChannelOptions)
  | { kind: "channel_unbind" });
export type RoutingFields = { defaultRoute: string; issue: string; pullRequest: string; stageField: string };
export type ConfigAdminAction = ChannelAction
  | { kind: "repo_onboard"; id: string; path?: string; primaryChannelId: string; approverGroup: string;
      baseBranch?: string; githubApp?: string; defaultRoute?: WorkflowV2Route }
  | { kind: "repo_config"; repo: string; baseBranch?: string; approverGroup?: string; defaultRoute?: WorkflowV2Route;
      issueStageField?: string; issue?: WorkflowV2["routing"]["issue"]; pullRequest?: WorkflowV2["routing"]["pullRequest"] }
  | { kind: "repo_toggle"; id: string; enabled: boolean }
  | { kind: "repo_remove"; id: string };
export type ConfigActor = { userId: string; channelId: string; stillCurrent: () => boolean };
export interface ConfigAdminDeps {
  policy: PolicyProvider;
  resolveBinding?: (channelId: string) => ChannelBindingPolicy | undefined;
  store: ControlStore;
  githubAppCheck?: (repo: string, app: string, signal: AbortSignal) => Promise<{ ok: true; actorId?: string } | { ok: false; reason: string }>;
  now?: () => number;
  audit?: (message: string) => void;
}
export type ConfigPreview = { id?: string; title: string; detail: string; editable?: boolean; changed: boolean };
type Pending = { action: ConfigAdminAction; userId: string; channelId: string; expires: number; fingerprint: string;
  channels: ControlPolicy["channels"]; routing?: RoutingFields };
const explicitWarning = "当前实例显式设置了 workflowConfigs。请先移除显式列表或在宿主机登记实例工作流并 /reload。";
const stale = "配置预览已过期、绑定或权限已变化，请重新预检。";
const primaryWarning = "不能解除唯一 primary，请先指定新的 primary 或在宿主机移除工作流。";
const ttl = 5 * 60_000;
export class ConfigError extends Error {}
function reject(message: string): never { throw new ConfigError(message); }
const serialize = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const read = (path: string) => readOptionalLayerFile(path, "受管配置");

export function isConfigOperator(policy: PolicyProvider, userId: string) {
  const group = policy.current().selfDeploy?.operatorGroup;
  return !!group && policy.isDiscordApprover(userId, group);
}

function assertPathNotSensitive(path: string, secrets: readonly string[]) {
  const text = path.split("/").join(" ");
  if (redactOutbound(text, secrets) !== text) reject("参数含敏感信息，请移除后重试。");
}

function isOnboardRegistryId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(id) && !/^settings/i.test(id);
}

/** Pure-FS registry id lookup for autocomplete; never invokes git. */
export function listRegistryIds(snapshot: ControlPolicy, options?: { excludeActiveWorkflows?: boolean }): string[] {
  try {
    const text = readOptionalLayerFile(snapshot.registryPath, "注册表");
    if (!text) return [];
    const registry = parseRegistryText(text);
    if (!options?.excludeActiveWorkflows) return Object.keys(registry.repos);
    const activeIds = new Set<string>();
    const activeRoots = new Set<string>();
    for (const repo of snapshot.repos.values()) {
      if (repo.channelId === null) continue;
      if (repo.registryId !== null) activeIds.add(repo.registryId);
      activeRoots.add(repo.repoRoot);
    }
    return Object.entries(registry.repos).filter(([id, entry]) => {
      if (!isOnboardRegistryId(id) || activeIds.has(id)) return false;
      let canonical: string | undefined;
      try { canonical = realpathSync.native(entry.path); } catch { /* Missing paths remain candidates. */ }
      return canonical === undefined || !activeRoots.has(canonical);
    }).map(([id]) => id);
  } catch { return []; }
}

/** Resolve disabled entries too. Both native and compatibility commands must respect active work. */
export function registryTarget(snapshot: ControlPolicy, store: ControlStore, id: string, removing: boolean) {
  const { repos, skipped } = discoverRegistryRepos({ registryPath: snapshot.registryPath, includeDisabled: true });
  const match = repos.find(r => r.id === id);
  const path = match?.path ?? skipped.find(r => r.id === id)?.path;
  const associated = [...snapshot.repos.values()].filter(r => r.registryId === id || r.repoRoot === match?.canonicalPath
    || r.repository === match?.repository || r.repoRoot === path);
  const repo = associated[0]?.repository ?? match?.repository ?? id.toLowerCase();
  if (removing) {
    if (associated.some(r => r.channelId)) reject("存在生效工作流，请先在宿主机移除工作流。");
    const names = new Set([id.toLowerCase(), match?.repository, ...associated.map(r => r.repository)]);
    if (store.listUnsettledWorks().some(w => names.has(w.repo.toLowerCase()))) reject("仓库有未结租约。");
  }
  return repo;
}

function bindingSummary(binding?: ChannelBindingPolicy) {
  if (!binding) return "未绑定";
  const target = binding.kind === "ops" ? `ops · ${binding.operatorGroup}`
    : `${binding.repo} · ${binding.role} · ${binding.approverGroup} · 跨仓读 ${binding.allowCrossRepoRead ? "开" : "关"}`;
  return `${target} · ${binding.triggerMode} · ${binding.dailyCutoffHourLocal}:00`;
}

function routeFields(workflow: WorkflowV2): RoutingFields {
  return { defaultRoute: workflow.routing.defaultRoute, stageField: workflow.stageSource?.field ?? "",
    issue: JSON.stringify(workflow.routing.issue ?? {}), pullRequest: JSON.stringify(workflow.routing.pullRequest ?? {}) };
}
function workflowFields(workflow: WorkflowV2) {
  return { baseBranch: workflow.baseBranch ?? "（默认）", approverGroup: workflow.approval.approverGroup,
    githubApp: workflow.serviceIdentity.githubApp, actorId: workflow.serviceIdentity.actorId, ...routeFields(workflow) };
}
function routingMap(input: string | Record<string, WorkflowV2Route>) {
  const invalid = "路由必须是 JSON 对象，值仅限 notice 或 agent。";
  let map: unknown = input;
  if (typeof input === "string") {
    try { map = JSON.parse(input.trim() || "{}"); } catch { reject(invalid); }
  }
  if (!map || typeof map !== "object" || Array.isArray(map)) reject(invalid);
  const routes: Record<string, WorkflowV2Route> = Object.create(null);
  for (const [key, route] of Object.entries(map)) {
    if (!key.trim() || /[\p{Cc}]/u.test(key) || isReservedConfigKey(key)) reject("路由键不能为空、包含控制字符或使用保留名称。");
    if (route !== "agent" && route !== "notice") reject(invalid);
    routes[key] = route;
  }
  return routes;
}

/** A binding replacement always masks the host declaration, including a previously masked workflow channel. */
function replaceBinding(layer: ChannelsOverride, policy: ControlPolicy, id: string) {
  if (!/^[1-9]\d*$/.test(id)) reject("请选择有效的文字频道。");
  const existing = policy.channels.get(id);
  let alias = existing?.alias ?? [...policy.discord.channelIds].find(([, value]) => value === id)?.[0];
  if (!alias) {
    alias = `channel-${id}`;
    if (policy.discord.channelIds.has(alias)) reject("频道别名已占用，请检查频道映射。");
    (layer.channelIds ??= {})[alias] = id;
  }
  if (layer.opsChannels) delete layer.opsChannels[alias];
  if (layer.repoChannels) delete layer.repoChannels[id];
  if (layer.channelOverrides) delete layer.channelOverrides[id];
  if (!(layer.unboundChannelIds ??= []).includes(id)) layer.unboundChannelIds.push(id);
  return alias;
}

function changeChannel(action: ChannelAction, layer: ChannelsOverride, policy: ControlPolicy, leases: Set<string>, notes: string[]) {
  const id = action.channelId;
  const old = policy.channels.get(id);
  if (action.kind === "channel_unbind" || action.kind === "channel_update") {
    if (!old) reject("目标频道尚未绑定。");
  }
  const options: ChannelOptions = {};
  if (action.kind !== "channel_unbind") {
    if (action.triggerMode !== undefined) options.triggerMode = action.triggerMode;
    if (action.dailyCutoffHourLocal !== undefined) {
      if (!Number.isInteger(action.dailyCutoffHourLocal) || action.dailyCutoffHourLocal < 0 || action.dailyCutoffHourLocal > 23) reject("切桶小时须为 0 至 23 的整数。");
      options.dailyCutoffHourLocal = action.dailyCutoffHourLocal;
    }
    if (action.allowCrossRepoRead !== undefined) {
      if (action.kind === "channel_bind_ops" || (action.kind === "channel_update" && old?.kind === "ops")) notes.push("ops 忽略跨仓读选项。");
      else options.allowCrossRepoRead = action.allowCrossRepoRead;
    }
  }
  if (action.kind === "channel_update") {
    if (!Object.keys(options).length && !notes.length) reject("请至少选择一项频道设置。");
    const overrides = layer.channelOverrides ??= {};
    overrides[id] = { ...overrides[id], ...options };
    return;
  }
  const sameRepo = action.kind === "channel_bind_repo" && old?.kind === "repo" && old.repo === action.repo;
  if (!sameRepo && leases.has(id)) reject("频道有未结租约，请先关闭或移交。");
  if (old?.kind === "repo" && old.role === "primary" && !(sameRepo && action.role === "primary")) reject(primaryWarning);
  const alias = replaceBinding(layer, policy, id);
  if (action.kind === "channel_unbind") return;
  if (old && !sameRepo && !(action.kind === "channel_bind_ops" && old.kind === "ops")) notes.push("同日换绑会在下次对话时开启独立的 _r2 等新桶，旧仓历史不会带入。");
  if (action.kind === "channel_bind_ops") {
    if (!policy.approverGroups.has(action.operatorGroup)) reject("operator_group 未登记。");
    layer.opsChannels = { ...layer.opsChannels, [alias]: { operatorGroup: action.operatorGroup, ...options } };
    return;
  }
  const target = policy.repos.get(action.repo);
  if (!target?.channelId) reject("目标仓库没有生效的工作流，请先使用 /repo onboard 接入。");
  const bindings = layer.repoChannels ??= {};
  const prior = policy.channels.get(target.channelId);
  if (action.role === "primary" && prior?.kind === "repo" && prior.channelId !== id) {
    replaceBinding(layer, policy, prior.channelId);
    bindings[prior.channelId] = { repo: prior.repo, alias: prior.alias, role: "topic", triggerMode: prior.triggerMode,
      dailyCutoffHourLocal: prior.dailyCutoffHourLocal, allowCrossRepoRead: prior.allowCrossRepoRead };
    notes.push(`频道 ${prior.channelId} 同步从 primary 降为 topic。`);
  }
  bindings[id] = { repo: action.repo, alias, role: action.role,
    ...(sameRepo && { triggerMode: old.triggerMode, dailyCutoffHourLocal: old.dailyCutoffHourLocal, allowCrossRepoRead: old.allowCrossRepoRead }), ...options };
}

function assertSafeTarget(path: string) {
  const dir = lstatSync(dirname(path), { throwIfNoEntry: false });
  const file = lstatSync(path, { throwIfNoEntry: false });
  if ((dir && !dir.isDirectory()) || (file && (!file.isFile() || file.nlink !== 1)) || /^settings.*\.json$/i.test(basename(path))) {
    reject("受管文件路径不安全，请检查普通文件和目录。");
  }
}

/** Serializes confirmations. No I/O is performed by a pending card until the operator confirms. */
export class ConfigAdmin {
  private readonly deps: ConfigAdminDeps;
  private readonly pending = new Map<string, Pending>();
  private readonly now: () => number;
  private applying = false;

  constructor(deps: ConfigAdminDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  private authorize(actor: ConfigActor, write = true) {
    const { policy } = this.deps;
    const binding = this.deps.resolveBinding ? this.deps.resolveBinding(actor.channelId) : policy.resolveChannelBinding(actor.channelId);
    if (!actor.stillCurrent() || !policy.isAuthorizedForBinding(actor.userId, binding)) reject(stale);
    if (!write) return binding;
    if (!policy.current().selfDeploy?.operatorGroup) reject("实例未配置 selfDeploy.operatorGroup，禁止通过 Discord 修改配置。");
    if (!isConfigOperator(policy, actor.userId)) reject("仅全局运维组成员可修改配置。");
  }

  private get(id: string, actor: ConfigActor) {
    this.authorize(actor);
    const item = this.pending.get(id);
    if (!item || item.userId !== actor.userId || item.channelId !== actor.channelId || item.expires <= this.now()
      || item.channels !== this.deps.policy.current().channels) reject(stale);
    return item;
  }

  routing(id: string, actor: ConfigActor) {
    return this.get(id, actor).routing ?? reject(stale);
  }

  cancel(id: string, actor: ConfigActor) {
    this.get(id, actor);
    this.pending.delete(id);
  }

  async submit(id: string, actor: ConfigActor, fields: RoutingFields) {
    const { action } = this.get(id, actor);
    if (action.kind !== "repo_config") reject(stale);
    const defaultRoute = fields.defaultRoute.trim();
    if (defaultRoute !== "notice" && defaultRoute !== "agent") reject("默认路由仅限 notice 或 agent。");
    const view = await this.preview({ ...action, defaultRoute, issue: routingMap(fields.issue),
      pullRequest: routingMap(fields.pullRequest), issueStageField: fields.stageField }, actor);
    this.pending.delete(id);
    return view;
  }

  async preview(action: ConfigAdminAction, actor: ConfigActor): Promise<ConfigPreview> {
    const { policy } = this.deps;
    const snapshot = policy.current();
    const show = action.kind === "repo_config" && Object.entries(action).every(([key, value]) => key === "kind" || key === "repo" || value === undefined);
    const binding = this.authorize(actor, !show);
    if (show && action.kind === "repo_config") {
      const operator = isConfigOperator(policy, actor.userId);
      if (!operator && !policy.canReadRepoForBinding(actor.userId, binding, action.repo)) reject("无权查看该仓库。");
      const workflow = snapshot.workflows.find(w => w.repository === action.repo);
      if (!workflow) reject("未找到 v2 工作流。");
      const file = snapshot.workflowFiles.get(action.repo)!;
      if (!operator || (snapshot.workflowDiscoveryMode === "explicit" && dirname(file) !== join(realpathSync.native(dirname(snapshot.instancePath)), "workflows"))) {
        return { title: action.repo, detail: Object.entries(workflowFields(workflow)).map(([key, value]) => `${key} = ${value}`).join("\n"), changed: false };
      }
    }
    this.authorize(actor);
    if (action.kind === "repo_config" && action.issueStageField !== undefined
      && (action.issueStageField.length > 100 || /[\p{Cc}]/u.test(action.issueStageField))) {
      reject("issue_stage_field 最多 100 个字符，不能包含控制字符。");
    }
    for (const [field, value] of Object.entries(action)) {
      if (value === undefined) continue;
      // A repository path is an expected input. Check its segments without treating the absolute path itself as a secret.
      if (field === "path") { assertPathNotSensitive(String(value), policy.knownSecrets()); continue; }
      const text = typeof value === "string" ? value : JSON.stringify(value);
      if (redactOutbound(text, policy.knownSecrets()) !== text) reject("参数含敏感信息，请移除后重试。");
    }
    const staged = await this.stage(action, snapshot);
    this.authorize(actor);
    if (policy.current() !== snapshot) reject(stale);
    const { view, routing, fingerprint } = staged;
    if (!view.changed && !routing) return view;
    const now = this.now();
    for (const [key, pending] of this.pending) if (pending.expires <= now) this.pending.delete(key);
    if (this.pending.size >= 64) this.pending.delete(this.pending.keys().next().value!);
    const id = randomBytes(6).toString("hex");
    this.pending.set(id, { action: structuredClone(action), userId: actor.userId, channelId: actor.channelId, expires: now + ttl,
      channels: snapshot.channels, fingerprint, routing });
    return { ...view, id, editable: !!routing };
  }

  private async stage(action: ConfigAdminAction, snapshot: ControlPolicy) {
    const { policy, store } = this.deps;
    if (action.kind === "repo_onboard" && snapshot.workflowDiscoveryMode === "explicit") reject(explicitWarning);
    const root = realpathSync.native(dirname(snapshot.instancePath));
    const workflows = join(root, "workflows");
    const channelPath = join(root, "channels.override.json");
    const files = new Map<string, string>();
    const before = new Map<string, string | undefined>();
    const notes: string[] = [];
    let routing: RoutingFields | undefined;
    let title: string;
    let targetRepo: string | undefined;
    const capture = (path: string) => {
      assertSafeTarget(path);
      const text = read(path);
      before.set(path, text);
      return text;
    };
    const channels = () => parseChannelsOverride(capture(channelPath) ?? '{"version":1}');
    const workflowFile = (path: string, workflow: unknown) => {
      const text = serialize(workflow);
      const parsed = parseWorkflowConfigV2(text);
      files.set(path, text);
      return parsed;
    };
    const validateFields = (group?: string, branch?: string) => {
      if (group !== undefined && !snapshot.approverGroups.has(group)) reject("approver_group 未登记。");
      if (branch !== undefined && !isGitBranchName(branch)) reject("base_branch 必须是合法的 Git 分支名。");
    };
    if ("channelId" in action) {
      title = `频道 ${action.channelId}`;
      const layer = channels();
      changeChannel(action, layer, snapshot, new Set(store.listUnsettledWorks().map(w => w.channelId)), notes);
      files.set(channelPath, serialize(layer));
    } else if (action.kind === "repo_config") {
      title = targetRepo = action.repo;
      const source = snapshot.workflowFiles.get(action.repo);
      const current = snapshot.workflows.find(w => w.repository === action.repo);
      if (!source || !current) reject(snapshot.workflowDiscoveryMode === "explicit" ? explicitWarning : "只可修改已接入的 v2 工作流。");
      const local = dirname(source) === workflows && source.endsWith(".json");
      if (!local && snapshot.workflowDiscoveryMode === "explicit") reject(explicitWarning);
      const path = local ? source : join(workflows, `${workflowSlug(action.repo)}.json`);
      const prior = capture(path);
      if (!local && prior !== undefined) reject("工作流文件名冲突。");
      assertSafeTarget(source);
      const original = read(source);
      if (!original || parseWorkflowConfigV2(original).configRevision !== current.configRevision) reject(stale);
      const workflow: WorkflowV2 = JSON.parse(original);
      validateFields(action.approverGroup, action.baseBranch);
      if (action.baseBranch !== undefined) workflow.baseBranch = action.baseBranch;
      if (action.approverGroup !== undefined) workflow.approval.approverGroup = action.approverGroup;
      if (action.defaultRoute !== undefined) workflow.routing.defaultRoute = action.defaultRoute;
      if (action.issue !== undefined) workflow.routing.issue = action.issue;
      if (action.pullRequest !== undefined) workflow.routing.pullRequest = action.pullRequest;
      if (action.issueStageField !== undefined) {
        if (!action.issueStageField.trim()) delete workflow.stageSource;
        else workflow.stageSource = { kind: "github-organization-issue-field", field: action.issueStageField.trim(), reconcileSeconds: workflow.stageSource?.reconcileSeconds ?? 300 };
      }
      routing = routeFields(workflow);
      const previous = workflowFields(current);
      for (const [key, value] of Object.entries(workflowFields(workflow))) {
        const old = previous[key as keyof typeof previous];
        notes.push(`${key} = ${old}${value === old ? "" : ` → ${value || "（清除）"}`}`);
      }
      if (!isDeepStrictEqual(previous, workflowFields(workflow))) {
        // Validate both maps again at the write boundary, including preserved host-side entries.
        for (const key of ["issue", "pullRequest"] as const) {
          const routes = workflow.routing[key];
          if (routes !== undefined) workflow.routing[key] = routingMap(routes);
        }
        workflowFile(path, workflow);
      }
    } else {
      const { id } = action;
      if (!isRegistryId(id)) reject("仓库 ID 无效。");
      const registryPath = snapshot.registryPath;
      const registry = parseRegistryText(capture(registryPath) ?? '{"repos":{}}');
      const entry = registry.repos[id];
      title = `注册表 ${id}`;
      if (action.kind === "repo_onboard") {
        if (!isOnboardRegistryId(id)) reject("请选择安全的仓库短名。");
        validateFields(action.approverGroup, action.baseBranch);
        const rawPath = action.path ?? entry?.path;
        if (!rawPath) reject("注册表中没有此 ID，请提供受信仓库绝对路径。");
        assertPathNotSensitive(rawPath, policy.knownSecrets());
        if (!isRegistryPath(rawPath)) reject("请指定受信根目录内的绝对路径。");
        let repoRoot: string;
        try { repoRoot = trustedPath(rawPath, snapshot.trustedRoots, "repoRoot"); }
        catch { return reject("路径必须位于 trustedRoots 内且可用。"); }
        assertPathNotSensitive(repoRoot, policy.knownSecrets());
        const repo = readRepositoryIdentity(repoRoot);
        if (!repo) reject("路径必须是带 GitHub origin 的 Git 仓库根目录。");
        if (snapshot.repos.get(repo)?.channelId) reject("仓库已有工作流，请使用 /repo config。");
        if (entry) {
          let registeredRoot: string | undefined;
          try { registeredRoot = realpathSync.native(entry.path); } catch { /* Unresolvable entries still reserve their ID. */ }
          if (registeredRoot !== repoRoot) reject("注册表 ID 已被其他目录占用。");
        }
        const app = action.githubApp ?? [...snapshot.github].find(([, app]) => app.ghProfile === "local-agent")?.[0]
          ?? (snapshot.github.size === 1 ? snapshot.github.keys().next().value : undefined);
        if (!app || !snapshot.github.has(app)) reject("请选择已登记的 github_app。");
        const path = join(workflows, `${id}.json`);
        if (capture(path) !== undefined) reject("工作流文件已存在。");
        const primary = action.primaryChannelId;
        const layer = channels();
        if (snapshot.channels.has(primary)) reject("主频道已绑定，请先解除原绑定。");
        if (store.listUnsettledWorks().some(w => w.channelId === primary)) reject("频道有未结租约。");
        const alias = replaceBinding(layer, snapshot, primary);
        (layer.repoChannels ??= {})[primary] = { repo, alias, role: "primary" };
        files.set(channelPath, serialize(layer));
        registry.repos[id] = { path: repoRoot };
        targetRepo = repo;
        const check = await this.deps.githubAppCheck?.(repo, app, AbortSignal.timeout(15_000)).catch(() => undefined);
        if (!check?.ok) reject("GitHub App 安装或权限检查失败，请核对安装状态和读取权限。");
        if (store.listUnsettledWorks().some(w => w.channelId === primary) || readRepositoryIdentity(repoRoot) !== repo) reject(stale);
        const workflow = workflowFile(path, { version: 2, repository: repo, repoRoot, baseBranch: action.baseBranch ?? "main",
          discordChannels: [{ alias, role: "primary" }], approval: { approverGroup: action.approverGroup, discord: true, github: true },
          serviceIdentity: { actorId: check.actorId ?? app, githubApp: app }, routing: { defaultRoute: action.defaultRoute ?? "notice" } });
        notes.push(`接入 ${repo}，注册表 → 启用`, ...Object.entries(workflowFields(workflow)).map(([key, value]) => `${key} → ${value}`));
      } else {
        if (!entry) reject("注册表中没有此 ID。");
        targetRepo = registryTarget(snapshot, store, id, action.kind === "repo_remove");
        const old = entry.bot === false ? "停用" : "启用";
        if (action.kind === "repo_toggle") {
          if (typeof action.enabled !== "boolean") reject("请选择启用或停用。");
          registry.repos[id] = action.enabled ? { path: entry.path } : { path: entry.path, bot: false };
          notes.push(`${targetRepo} 注册表 ${old} → ${action.enabled ? "启用" : "停用"}。此开关不改变工作流。`);
        } else {
          delete registry.repos[id];
          notes.push(`${targetRepo} 注册表 ${old} → 移除`);
        }
      }
      files.set(registryPath, serialize(registry));
    }

    // Keep unrelated host-side workflow edits out of the managed transaction.
    const baseline = policy.preview(new Map());
    if (!isDeepStrictEqual(baseline.channels, snapshot.channels) || !isDeepStrictEqual(baseline.discord.channelIds, snapshot.discord.channelIds)
      || !isDeepStrictEqual(baseline.workflowFiles, snapshot.workflowFiles)
      || [...baseline.workflowFiles.keys()].some(repo => baseline.repos.get(repo)?.configRevision !== snapshot.repos.get(repo)?.configRevision)) {
      reject("磁盘工作流或频道已变化，请先执行 /reload 再重试。");
    }
    const next = policy.preview(files);
    const affected = new Set<string>();
    for (const id of new Set([...snapshot.channels.keys(), ...next.channels.keys()])) {
      const old = snapshot.channels.get(id);
      const fresh = next.channels.get(id);
      if (!isDeepStrictEqual(old, fresh)) {
        notes.push(`频道 ${id} · ${bindingSummary(old)} → ${bindingSummary(fresh)}`);
        affected.add(id);
      } else if (targetRepo && old?.kind === "repo" && old.repo === targetRepo) affected.add(id);
    }
    if ("channelId" in action && !affected.size) {
      files.clear();
      notes.push("频道设置没有变化。");
    }
    const affectedLeases = () => store.listUnsettledWorks().filter(w => affected.has(w.channelId) || w.repo === targetRepo
      || (action.kind === "repo_remove" && w.repo === action.id.toLowerCase())).map(w => w.workId);
    const leases = affectedLeases();
    notes.push(`受影响频道 ${[...affected].join("、") || "无"} · 未结租约 ${leases.join("、") || "无"}`);
    const detail = notes.join("\n");
    const changed = files.size > 0 && [...files].some(([path, text]) => before.get(path) !== text);
    const view = { title, detail, changed };
    const fingerprint = createHash("sha256").update(JSON.stringify([[...files], [...before], view])).digest("hex");
    return { view, routing, fingerprint, files, before, leasesCurrent: () => isDeepStrictEqual(leases, affectedLeases()) };
  }

  async confirm(id: string, actor: ConfigActor) {
    const pending = this.get(id, actor);
    if (this.applying) reject("正在应用另一项配置，请稍后重试。");
    this.applying = true;
    try {
      const { policy } = this.deps;
      const { view, fingerprint, files, before, leasesCurrent } = await this.stage(pending.action, policy.current());
      if (this.get(id, actor) !== pending || !view.changed || fingerprint !== pending.fingerprint) reject(stale);
      this.pending.delete(id);
      for (const [path, text] of before) {
        assertSafeTarget(path);
        if (read(path) !== text) reject(stale);
      }
      if (!leasesCurrent()) reject("未结租约已变化，请重新预检。");
      const written: string[] = [];
      try {
        for (const [path, text] of files) {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          writeConfigAtomic(path, text);
          written.push(path);
        }
        if (!(await policy.reload("managed")).ok) reject("重载失败。");
      } catch {
        let restored = true;
        for (const path of written.reverse()) {
          try {
            const original = before.get(path);
            if (original === undefined) unlinkSync(path);
            else writeConfigAtomic(path, original);
          } catch { restored = false; }
        }
        const reloaded = await policy.reload("managed").catch(() => undefined);
        return reject(restored && reloaded?.ok ? "应用失败，已回滚并重新加载原配置。" : "配置恢复未完成，请立即检查宿主机文件和生效策略。");
      }
      const audit = JSON.stringify({ event: "config_applied", at: new Date(this.now()).toISOString(), userId: actor.userId,
        channelId: actor.channelId, action: pending.action.kind, target: view.title, summary: view.detail });
      this.deps.audit?.(redactOutbound(audit, policy.knownSecrets()));
      return view.title;
    } finally { this.applying = false; }
  }
}
