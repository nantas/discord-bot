import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ControlStore } from "./control_store.ts";
import { isGitBranchName, isReservedConfigKey, parseChannelsOverride, parseWorkflowConfigV2, readOptionalLayerFile, trustedPath,
  type ChannelsOverride, type WorkflowV2, type WorkflowV2Route } from "./native_config.ts";
import type { ChannelBindingPolicy, ChannelTriggerMode, ControlPolicy, PolicyProvider } from "./policy_provider.ts";
import { discoverRegistryRepos, isRegistryId, parseRegistryText, readRepositoryIdentity,
  workflowSlug, writeConfigAtomic } from "./repo_registry.ts";
import { redactOutbound } from "./text_redact.ts";

type ChannelOptions = { triggerMode?: ChannelTriggerMode; dailyCutoffHourLocal?: number; allowCrossRepoRead?: boolean };
type ChannelAction = { channelId: string } & (
  | ({ kind: "channel_bind_repo"; repo: string; role?: "primary" | "topic"; approverGroup?: string } & ChannelOptions)
  | ({ kind: "channel_bind_ops"; operatorGroup: string } & ChannelOptions)
  | ({ kind: "channel_update"; approverGroup?: string } & ChannelOptions)
  | { kind: "channel_unbind" });
export type RoutingFields = { defaultRoute: string; issue: string; pullRequest: string; stageField: string };
export type BasicWorkflowFields = { baseBranch: string; approverGroup: string; githubApp: string; stageReconcileSeconds: string };
type WorkflowOptions = { repo: string; baseBranch?: string; approverGroup?: string; githubApp?: string; defaultRoute?: WorkflowV2Route };
export type ConfigAdminAction = ChannelAction
  | ({ kind: "workflow_create" } & WorkflowOptions)
  | ({ kind: "workflow_edit"; issueStageField?: string; stageReconcileSeconds?: number;
      issueRouting?: WorkflowV2["routing"]["issue"]; pullRequestRouting?: WorkflowV2["routing"]["pullRequest"] } & WorkflowOptions)
  | { kind: "workflow_delete"; repo: string }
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
export type ConfigPreview = { id?: string; title: string; detail: string; editable?: boolean; deletable?: boolean; changed: boolean };
type Pending = { action: ConfigAdminAction; userId: string; channelId: string; expires: number; fingerprint: string;
  channels: ControlPolicy["channels"]; basic?: BasicWorkflowFields; routing?: RoutingFields };
const explicitWarning = "当前实例显式设置了 workflowConfigs。新建或删除工作流前，请在宿主机移除显式列表并 /reload。";
const stale = "配置预览已过期、绑定或权限已变化，请重新预检。";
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

/** Autocomplete never invokes Git, even for disabled or missing registry entries. */
export function listRegistryIds(snapshot: ControlPolicy): string[] {
  const text = readOptionalLayerFile(snapshot.registryPath, "注册表");
  return text ? Object.keys(parseRegistryText(text).repos) : [];
}

function repoChannels(snapshot: ControlPolicy, repo: string) {
  return [...snapshot.channels.values()].filter((c): c is Extract<ChannelBindingPolicy, { kind: "repo" }> => c.kind === "repo" && c.repo === repo);
}

/** Match channels.override.schema.json for both GitHub names and local registry keys. */
export function isChannelRepoKey(name: string) {
  return /^(?:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+|[A-Za-z0-9][A-Za-z0-9_.-]{0,99})$/.test(name);
}

function resolveTarget(snapshot: ControlPolicy, name: string) {
  if (!isChannelRepoKey(name)) return;
  return snapshot.repos.get(name.toLowerCase()) ?? [...snapshot.repos.values()].find(repo => repo.registryId === name);
}

function trustedRegistryRoot(snapshot: ControlPolicy, path: string) {
  try { return trustedPath(path, snapshot.trustedRoots, "repoRoot"); }
  catch { return reject("路径必须位于 trustedRoots 内且可用。"); }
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
    if (associated.some(r => r.configRevision !== null)) reject("存在生效工作流，请先 /workflow delete 或由宿主机移除。");
    if (associated.some(r => repoChannels(snapshot, r.repository).length)) reject("仓库仍绑定频道，请先 /channel unbind。");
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
function basicFields(workflow: WorkflowV2): BasicWorkflowFields {
  return { baseBranch: workflow.baseBranch ?? "", approverGroup: workflow.approval.approverGroup,
    githubApp: workflow.serviceIdentity.githubApp, stageReconcileSeconds: workflow.stageSource?.reconcileSeconds.toString() ?? "" };
}
function workflowFields(workflow: WorkflowV2) {
  return { ...basicFields(workflow), actorId: workflow.serviceIdentity.actorId, ...routeFields(workflow) };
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

/** Keep alias defaults live: only persisted options survive a managed role change. */
function explicitChannelOptions(layer: ChannelsOverride, policy: ControlPolicy, channelId: string, repo: string, alias: string): ChannelOptions {
  const row = layer.repoChannels?.[channelId];
  let inline: ChannelOptions | undefined;
  if (!row && !layer.unboundChannelIds?.includes(channelId)) {
    // The snapshot has already merged alias defaults. Recover only declarations from the loaded revision.
    const current = policy.workflows.find(workflow => workflow.repository === repo);
    if (current) {
      const file = policy.workflowFiles.get(repo);
      const text = file && readOptionalLayerFile(file, "实例工作流");
      const raw = text && parseWorkflowConfigV2(text);
      if (!raw || raw.configRevision !== current.configRevision) reject("磁盘工作流已变化，请先执行 /reload 再重试。");
      inline = raw.discordChannels?.find(channel => channel.alias === alias) ?? reject(stale);
    }
  }
  const { triggerMode, dailyCutoffHourLocal, allowCrossRepoRead } = { ...inline, ...row, ...layer.channelOverrides?.[channelId] };
  return { ...(triggerMode !== undefined && { triggerMode }), ...(dailyCutoffHourLocal !== undefined && { dailyCutoffHourLocal }),
    ...(allowCrossRepoRead !== undefined && { allowCrossRepoRead }) };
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
  const options: ChannelOptions & { approverGroup?: string } = {};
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
    if (action.approverGroup !== undefined) {
      if (old?.kind !== "repo") reject("ops 频道不可设置 approver_group。");
      if (!policy.approverGroups.has(action.approverGroup)) reject("approver_group 未登记。");
      options.approverGroup = action.approverGroup;
    }
    if (!Object.keys(options).length) {
      if (!notes.length) reject("请至少选择一项频道设置。");
      return;
    }
    const overrides = layer.channelOverrides ??= {};
    overrides[id] = { ...overrides[id], ...options };
    return;
  }
  const sameRepo = action.kind === "channel_bind_repo" && old?.kind === "repo" && old.repo === action.repo;
  if (!sameRepo && leases.has(id)) reject("频道有未结租约，请先关闭或移交。");
  if (old?.kind === "repo" && old.role === "primary" && policy.workflowFiles.has(old.repo) && !(sameRepo && action.role === "primary")) {
    notes.push("解除主频道后，仓库事件将回退至 ops 频道（若有）。");
  }
  if (action.kind === "channel_unbind") {
    replaceBinding(layer, policy, id);
    return;
  }
  if (old && !sameRepo && !(action.kind === "channel_bind_ops" && old.kind === "ops")) notes.push("同日换绑会在下次对话时开启独立的 _r2 等新桶，旧仓历史不会带入。");
  if (action.kind === "channel_bind_ops") {
    if (!policy.approverGroups.has(action.operatorGroup)) reject("operator_group 未登记。");
    const alias = replaceBinding(layer, policy, id);
    layer.opsChannels = { ...layer.opsChannels, [alias]: { operatorGroup: action.operatorGroup, ...options } };
    return;
  }
  const target = policy.repos.get(action.repo);
  if (!target) reject("目标仓库无工作流且未登记或已停用。");
  const group = action.approverGroup ?? (sameRepo ? old.approverGroup : target.approverGroup) ?? (policy.approverGroups.size === 1 ? policy.approverGroups.keys().next().value : undefined);
  if (!group || !policy.approverGroups.has(group)) reject("请选择已登记的 approver_group。");
  const prior = target.channelId ? policy.channels.get(target.channelId) : undefined;
  const role = action.role ?? (prior ? "topic" : "primary");
  const hasRepoRow = layer.repoChannels?.[id] !== undefined;
  if (sameRepo && old.role === role && !hasRepoRow) {
    // Keep legacy inline bindings in place unless the role actually changes.
    if (action.approverGroup !== undefined) options.approverGroup = group;
    if (Object.keys(options).length) {
      const overrides = layer.channelOverrides ??= {};
      overrides[id] = { ...overrides[id], ...options };
    }
    return;
  }
  const priorExplicitOptions = sameRepo ? explicitChannelOptions(layer, policy, id, old.repo, old.alias) : {};
  const pinned = sameRepo && (layer.channelOverrides?.[id]?.approverGroup ?? layer.repoChannels?.[id]?.approverGroup) !== undefined;
  const alias = replaceBinding(layer, policy, id);
  const bindings = layer.repoChannels ??= {};
  if (role === "primary" && prior?.kind === "repo" && prior.channelId !== id) {
    const explicitGroup = layer.channelOverrides?.[prior.channelId]?.approverGroup ?? bindings[prior.channelId]?.approverGroup;
    const priorOptions = explicitChannelOptions(layer, policy, prior.channelId, prior.repo, prior.alias);
    replaceBinding(layer, policy, prior.channelId);
    bindings[prior.channelId] = { repo: prior.repo, alias: prior.alias, role: "topic", ...priorOptions,
      ...(target.configRevision === null || explicitGroup !== undefined ? { approverGroup: prior.approverGroup } : {}) };
    notes.push(`频道 ${prior.channelId} 同步从 primary 降为 topic。`);
  }
  bindings[id] = { repo: action.repo, alias, role,
    ...(target.configRevision === null || action.approverGroup !== undefined || pinned ? { approverGroup: group } : {}),
    ...priorExplicitOptions, ...options };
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

  basic(id: string, actor: ConfigActor) {
    return this.get(id, actor).basic ?? reject(stale);
  }

  async submitBasic(id: string, actor: ConfigActor, fields: BasicWorkflowFields) {
    const { action } = this.get(id, actor);
    if (action.kind !== "workflow_edit") reject(stale);
    const seconds = fields.stageReconcileSeconds.trim();
    if (seconds && (!/^\d+$/.test(seconds) || !Number.isSafeInteger(Number(seconds)) || Number(seconds) < 60)) reject("阶段同步间隔须为至少 60 的整数。");
    const view = await this.preview({ ...action, baseBranch: fields.baseBranch.trim() || undefined,
      approverGroup: fields.approverGroup.trim(), githubApp: fields.githubApp.trim(), stageReconcileSeconds: seconds ? Number(seconds) : undefined }, actor);
    this.pending.delete(id);
    return view;
  }

  async stageDelete(id: string, actor: ConfigActor) {
    const { action } = this.get(id, actor);
    if (action.kind !== "workflow_edit") reject(stale);
    const view = await this.preview({ kind: "workflow_delete", repo: action.repo }, actor);
    this.pending.delete(id);
    return view;
  }

  async submitRouting(id: string, actor: ConfigActor, fields: RoutingFields) {
    const { action } = this.get(id, actor);
    if (action.kind !== "workflow_edit") reject(stale);
    const defaultRoute = fields.defaultRoute.trim();
    if (defaultRoute !== "notice" && defaultRoute !== "agent") reject("默认路由仅限 notice 或 agent。");
    const view = await this.preview({ ...action, defaultRoute, issueRouting: routingMap(fields.issue),
      pullRequestRouting: routingMap(fields.pullRequest), issueStageField: fields.stageField }, actor);
    this.pending.delete(id);
    return view;
  }

  async preview(action: ConfigAdminAction, actor: ConfigActor): Promise<ConfigPreview> {
    const { policy } = this.deps;
    const snapshot = policy.current();
    const show = action.kind === "workflow_edit" && Object.entries(action).every(([key, value]) => key === "kind" || key === "repo" || value === undefined);
    const binding = this.authorize(actor, !show);
    if ("repo" in action) {
      if (action.kind === "workflow_create" && !action.repo.includes("/") && /^settings/i.test(action.repo)) reject("请选择安全的仓库标识。");
      const target = resolveTarget(snapshot, action.repo);
      if (show && !isConfigOperator(policy, actor.userId) && (!target || !policy.canReadRepoForBinding(actor.userId, binding, target.repository))) reject("无权查看该仓库。");
      if (!target) reject("仓库无工作流且未登记或已停用。");
      action = { ...action, repo: target.repository };
      if (show) {
        const workflow = snapshot.workflows.find(w => w.repository === target.repository);
        const file = snapshot.workflowFiles.get(target.repository);
        const local = file && dirname(file) === join(realpathSync.native(dirname(snapshot.instancePath)), "workflows") && file.endsWith(".json");
        const channels = repoChannels(snapshot, target.repository).map(c => c.channelId + " · " + c.role + " · " + c.approverGroup);
        const detail = ["【来源】" + (file ? (local ? "实例 workflows/" : "宿主机清单 · ") + basename(file) : "仅注册表 · 无工作流"),
          "\n【关联频道】", ...(channels.length ? channels : ["无"]), "\n【基础配置】", "baseBranch = " + (target.baseBranch ?? "默认分支"),
          "approverGroup = " + (target.approverGroup ?? "未设置")];
        if (workflow) {
          detail.push("githubApp = " + workflow.serviceIdentity.githubApp, "actorId = " + workflow.serviceIdentity.actorId,
            "阶段字段 = " + (workflow.stageSource ? workflow.stageSource.field + " · " + workflow.stageSource.reconcileSeconds + " 秒" : "未配置"),
            "\n【事件路由】", "defaultRoute = " + workflow.routing.defaultRoute);
          for (const route of ["agent", "notice"]) {
            const labels = (["issue", "pullRequest"] as const).flatMap(kind => Object.entries(workflow.routing[kind] ?? {})
              .filter(([, value]) => value === route).map(([key]) => kind + ": " + key));
            detail.push(route + " · " + (labels.join("、") || "无"));
          }
        } else if (file) detail.push("旧版 v1 工作流 · 只读");
        const view = { title: target.repository, detail: detail.join("\n"), changed: false };
        if (!workflow || !local || !isConfigOperator(policy, actor.userId)) return view;
        return this.remember(action, actor, snapshot, view, "", routeFields(workflow), basicFields(workflow));
      }
    }
    if (action.kind === "workflow_edit" && action.issueStageField !== undefined
      && (action.issueStageField.length > 100 || /[\p{Cc}]/u.test(action.issueStageField))) {
      reject("issue_stage_field 最多 100 个字符，不能包含控制字符。");
    }
    for (const value of Object.values(action)) {
      if (value === undefined) continue;
      const text = typeof value === "string" ? value : JSON.stringify(value);
      if (redactOutbound(text, policy.knownSecrets()) !== text) reject("参数含敏感信息，请移除后重试。");
    }
    const staged = await this.stage(action, snapshot);
    this.authorize(actor);
    if (policy.current() !== snapshot) reject(stale);
    const { view, routing, fingerprint } = staged;
    if (!view.changed && !routing) return view;
    return this.remember(action, actor, snapshot, view, fingerprint, routing, staged.basic);
  }

  private remember(action: ConfigAdminAction, actor: ConfigActor, snapshot: ControlPolicy, view: ConfigPreview,
    fingerprint: string, routing?: RoutingFields, basic?: BasicWorkflowFields) {
    const now = this.now();
    for (const [key, pending] of this.pending) if (pending.expires <= now) this.pending.delete(key);
    if (this.pending.size >= 64) this.pending.delete(this.pending.keys().next().value!);
    const id = randomBytes(6).toString("hex");
    this.pending.set(id, { action: structuredClone(action), userId: actor.userId, channelId: actor.channelId, expires: now + ttl,
      channels: snapshot.channels, fingerprint, routing, basic });
    return { ...view, id, editable: !!routing, deletable: !!routing && snapshot.workflowDiscoveryMode === "directory" };
  }

  private async stage(action: ConfigAdminAction, snapshot: ControlPolicy) {
    const { policy, store } = this.deps;
    if ((action.kind === "workflow_create" || action.kind === "workflow_delete") && snapshot.workflowDiscoveryMode === "explicit") reject(explicitWarning);
    const root = realpathSync.native(dirname(snapshot.instancePath));
    const workflows = join(root, "workflows");
    const channelPath = join(root, "channels.override.json");
    const files = new Map<string, string | null>();
    const before = new Map<string, string | undefined>();
    const notes: string[] = [];
    let routing: RoutingFields | undefined;
    let basic: BasicWorkflowFields | undefined;
    let title: string;
    let targetRepo: string | undefined;
    let postDeleteRepo: string | undefined;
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
    const registryRoot = (repo: string) => {
      const target = snapshot.repos.get(repo);
      if (!target?.registryId) reject("请先登记并启用仓库。");
      const registry = parseRegistryText(capture(snapshot.registryPath) ?? '{"repos":{}}');
      const entry = registry.repos[target.registryId];
      if (!entry || entry.bot === false) reject(stale);
      assertPathNotSensitive(entry.path, policy.knownSecrets());
      const path = trustedRegistryRoot(snapshot, entry.path);
      assertPathNotSensitive(path, policy.knownSecrets());
      if (path !== target.repoRoot) reject(stale);
      return path;
    };
    const checkApp = async (repo: string, app?: string) => {
      if (!app || !snapshot.github.has(app)) reject("请选择已登记的 github_app。");
      const check = await this.deps.githubAppCheck?.(repo, app, AbortSignal.timeout(15_000)).catch(() => undefined);
      if (!check?.ok) reject("GitHub App 安装或权限检查失败，请核对安装状态和读取权限。");
      return { actorId: check.actorId ?? app, githubApp: app };
    };
    if ("channelId" in action) {
      title = `频道 ${action.channelId}`;
      if (action.kind === "channel_bind_repo" && snapshot.repos.get(action.repo)?.configRevision === null) registryRoot(action.repo);
      const layer = channels();
      const previous = structuredClone(layer);
      changeChannel(action, layer, snapshot, new Set(store.listUnsettledWorks().map(w => w.channelId)), notes);
      if (!isDeepStrictEqual(layer, previous)) files.set(channelPath, serialize(layer));
    } else if (action.kind === "workflow_create") {
      const repo = targetRepo = action.repo;
      title = "创建工作流 · " + repo;
      const target = snapshot.repos.get(repo)!;
      if (target.configRevision !== null) reject("仓库已有工作流，请使用 /workflow edit。");
      const repoRoot = registryRoot(repo);
      if (readRepositoryIdentity(repoRoot) !== repo) reject("路径必须是带匹配 GitHub origin 的 Git 仓库根目录。");
      const group = action.approverGroup ?? target.approverGroup ?? (snapshot.approverGroups.size === 1 ? snapshot.approverGroups.keys().next().value : undefined);
      if (!group) reject("请选择已登记的 approver_group。");
      validateFields(group, action.baseBranch);
      if (action.defaultRoute !== undefined && action.defaultRoute !== "notice" && action.defaultRoute !== "agent") reject("默认路由仅限 notice 或 agent。");
      const app = action.githubApp ?? (snapshot.github.size === 1 ? snapshot.github.keys().next().value : undefined);
      const path = join(workflows, workflowSlug(repo) + ".json");
      if (capture(path) !== undefined) reject("工作流文件已存在。");
      const serviceIdentity = await checkApp(repo, app);
      if (readRepositoryIdentity(repoRoot) !== repo) reject(stale);
      const workflow = workflowFile(path, { version: 2, repository: repo, repoRoot, baseBranch: action.baseBranch ?? "main",
        approval: { approverGroup: group, discord: true, github: true }, serviceIdentity, routing: { defaultRoute: action.defaultRoute ?? "notice" } });
      notes.push(...Object.entries(workflowFields(workflow)).map(([key, value]) => key + " → " + value));
    } else if (action.kind === "workflow_edit" || action.kind === "workflow_delete") {
      title = targetRepo = action.repo;
      const path = snapshot.workflowFiles.get(action.repo);
      const current = snapshot.workflows.find(w => w.repository === action.repo);
      if (!path || !current) reject("只可修改或删除已接入的 v2 工作流。");
      if (dirname(path) !== workflows || !path.endsWith(".json")) reject("仅可原地修改实例 workflows/ 下的工作流，请在宿主机检查 workflowConfigs。");
      const original = capture(path);
      if (!original || parseWorkflowConfigV2(original).configRevision !== current.configRevision) reject(stale);
      if (action.kind === "workflow_delete") {
        title = "删除工作流 · " + action.repo;
        const bound = repoChannels(snapshot, action.repo);
        if (bound.length) {
          const target = snapshot.repos.get(action.repo);
          if (target?.source !== "workflow+registry" || !target.registryId) reject("请先在注册表登记并启用该仓库，或 /channel unbind 解除所有绑定。");
          const root = registryRoot(action.repo);
          postDeleteRepo = readRepositoryIdentity(root) ?? target.registryId.toLowerCase();
          if (!isChannelRepoKey(postDeleteRepo)) reject("删除工作流后的仓库标识无效，请先调整注册表 ID 或解绑频道。");
          if (postDeleteRepo !== target.repository) {
            if (store.listUnsettledWorks().some(w => w.repo.toLowerCase() === target.repository)) {
              reject("存在未结租约且删除工作流后仓库标识将变更，请先关闭未结租约。");
            }
            notes.push(`仓库标识 ${target.repository} → ${postDeleteRepo}`);
          }
          const layer = channels();
          for (const { channelId, alias, role, approverGroup, triggerMode, dailyCutoffHourLocal, allowCrossRepoRead } of bound) {
            replaceBinding(layer, snapshot, channelId);
            (layer.channelIds ??= {})[alias] = channelId;
            (layer.repoChannels ??= {})[channelId] = { repo: postDeleteRepo, alias, role, approverGroup, triggerMode, dailyCutoffHourLocal, allowCrossRepoRead };
          }
          files.set(channelPath, serialize(layer));
          notes.push("保留频道及审批组，退回无工作流仓库。");
        }
        files.set(path, null);
      } else {
        const workflow: WorkflowV2 = JSON.parse(original);
        validateFields(action.approverGroup, action.baseBranch);
        if (action.baseBranch !== undefined) workflow.baseBranch = action.baseBranch;
        if (action.approverGroup !== undefined) workflow.approval.approverGroup = action.approverGroup;
        if (action.defaultRoute !== undefined) workflow.routing.defaultRoute = action.defaultRoute;
        if (action.githubApp !== undefined && action.githubApp !== workflow.serviceIdentity.githubApp) workflow.serviceIdentity = await checkApp(action.repo, action.githubApp);
        if (action.issueRouting !== undefined) workflow.routing.issue = action.issueRouting;
        if (action.pullRequestRouting !== undefined) workflow.routing.pullRequest = action.pullRequestRouting;
        if (action.issueStageField !== undefined) {
          if (!action.issueStageField.trim()) delete workflow.stageSource;
          else workflow.stageSource = { kind: "github-organization-issue-field", field: action.issueStageField.trim(), reconcileSeconds: workflow.stageSource?.reconcileSeconds ?? 300 };
        }
        if (action.stageReconcileSeconds !== undefined && action.issueStageField?.trim() !== "") {
          if (!workflow.stageSource) reject("请先在事件路由中设置阶段字段。");
          workflow.stageSource.reconcileSeconds = action.stageReconcileSeconds;
        }
        basic = basicFields(workflow);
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
      }
    } else {
      const { id } = action;
      if (!isRegistryId(id)) reject("仓库 ID 无效。");
      const registryPath = snapshot.registryPath;
      const registry = parseRegistryText(capture(registryPath) ?? '{"repos":{}}');
      const entry = registry.repos[id];
      title = `注册表 ${id.trim() === id ? id : JSON.stringify(id)}`;
      if (!entry) reject("注册表中没有此 ID。");
      targetRepo = registryTarget(snapshot, store, id, action.kind === "repo_remove" || !action.enabled);
      const old = entry.bot === false ? "停用" : "启用";
      if (action.kind === "repo_toggle") {
        if (typeof action.enabled !== "boolean") reject("请选择启用或停用。");
        registry.repos[id] = action.enabled ? { path: entry.path } : { path: entry.path, bot: false };
        notes.push(targetRepo + " 注册表 " + old + " → " + (action.enabled ? "启用" : "停用"));
      } else {
        delete registry.repos[id];
        notes.push(targetRepo + " 注册表 " + old + " → 移除");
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
    if ("repo" in action && !isDeepStrictEqual(baseline.repos.get(action.repo), snapshot.repos.get(action.repo))) reject(stale);
    const next = policy.preview(files);
    if (postDeleteRepo && targetRepo) {
      const original = snapshot.repos.get(targetRepo)!;
      const retained = next.repos.get(postDeleteRepo);
      if (retained?.repoRoot !== original.repoRoot || retained.registryId !== original.registryId) reject(stale);
    }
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
      if (files.has(channelPath)) {
        affected.add(action.channelId);
        notes.push(`频道 ${action.channelId} · 持久化频道设置，当前生效值不变。`);
      } else notes.push("频道设置没有变化。");
    }
    const affectedLeases = () => store.listUnsettledWorks().filter(w => affected.has(w.channelId) || w.repo === targetRepo
      || (action.kind === "repo_remove" && w.repo === action.id.toLowerCase())).map(w => w.workId);
    const leases = affectedLeases();
    notes.push(`受影响频道 ${[...affected].join("、") || "无"} · 未结租约 ${leases.join("、") || "无"}`);
    const detail = notes.join("\n");
    const changed = files.size > 0 && [...files].some(([path, text]) => before.get(path) !== text);
    const view = { title, detail, changed };
    const fingerprint = createHash("sha256").update(JSON.stringify([[...files], [...before], view])).digest("hex");
    return { view, basic, routing, fingerprint, files, before, leasesCurrent: () => isDeepStrictEqual(leases, affectedLeases()) };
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
          if (text === null) unlinkSync(path);
          else writeConfigAtomic(path, text);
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
