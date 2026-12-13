import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { lifecycleDefaults, type LifecyclePolicy } from "./durable_v2_types.ts";
import { defaultDeployRoot } from "./runtime_release.ts";
import { canonicalDeploymentPath, deploymentPathsOverlap } from "./deployment_paths.ts";
import type { ChannelBindingPolicy, ChannelTriggerMode } from "./policy_provider.ts";

const draft = "https://json-schema.org/draft/2020-12/schema";

type Schema = {
  type?: "object" | "array" | "string" | "boolean" | "integer";
  $ref?: string;
  $defs?: Record<string, Schema>;
  const?: unknown;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: false | Schema;
  items?: Schema;
  minItems?: number;
  uniqueItems?: boolean;
  minProperties?: number;
  minLength?: number;
  pattern?: string;
  format?: "uri";
  minimum?: number;
  maximum?: number;
};

type SelfDeployConfig = {
  operatorGroup: string;
  repoPath: string;
  deployRoot?: string;
  launchAgentLabel: string;
  helperLabel: string;
  allowedChannelAliases?: string[];
  stdoutLog?: string;
  stderrLog?: string;
  preRestartTypecheck?: boolean;
  timeoutSec?: number;
};

// stateDir, globalConfig and workflowConfigs are optional in the instance schema. Omitting them
// selects directory-convention discovery; supplying them keeps the pre-existing explicit behavior.
type InstanceInput = {
  selfDeploy?: SelfDeployConfig;
  version: 1;
  stateDir?: string;
  globalConfig?: string;
  workflowConfigs?: string[];
  trustedRoots: string[];
  githubApps: Record<string, { ghProfile: string }>;
  approverGroups: Record<string, { discordUserIds: string[]; githubUserIds: string[] }>;
  relay: { baseUrl: string; consumerId: string; secretRef: string };
  discord: {
    guildId: string;
    channelIds: Record<string, string>;
    opsChannels?: Record<string, ChannelOptions & { operatorGroup: string }>;
    secretRef: string;
  };
  magpie: { baseUrl: string; model: string; secretRef: string };
  web: { secretRef?: string; operatorSecretRef?: string };
};

type PrivateInstance = InstanceInput & { stateDir: string; globalConfig: string; workflowConfigs: string[] };

type Listener = { host: "127.0.0.1"; port: number };
type ChannelOptions = { triggerMode?: ChannelTriggerMode; dailyCutoffHourLocal?: number };
type RepoChannelOptions = ChannelOptions & { allowCrossRepoRead?: boolean };
type WorkflowChannel = RepoChannelOptions & { alias: string; role: "primary" | "topic" };
export type ChannelsOverride = {
  version: 1;
  channelIds?: Record<string, string>;
  opsChannels?: InstanceInput["discord"]["opsChannels"];
  repoChannels?: Record<string, WorkflowChannel & { repo: string }>;
  channelOverrides?: Record<string, RepoChannelOptions>;
  unboundChannelIds?: string[];
};

type ControlPlane = {
  version: 1;
  channels?: Record<string, RepoChannelOptions & { directChat?: boolean }>;
  discordPresentation: { mode: "daily" | "channel"; timezone: string; mentionApprovers?: boolean; excludeGithubAuthors?: string[] };
  webListener: Listener;
  /** @deprecated Retired with the model HTTP callback. Accepted so existing configs keep loading; never read. */
  callbackListener?: Listener;
  transaction: LifecyclePolicy & {
    maxConcurrentTransactions: number;
    leaseSeconds: number;
    heartbeatSeconds: number;
    dispatchTimeoutSeconds: number;
    runnerModel?: string;
    /** @deprecated Accepted for existing configs. Approval has no fixed expiry. */
    approvalTimeoutSeconds?: number;
  };
  relayTransport: "sse" | "long-poll";
  objectReconcileSeconds?: number;
};

type IssueAction = "CONSULT" | "EXEC" | "NOTIFY" | "SILENT";
export type WorkflowV2Route = "notice" | "agent";
export type ServiceIdentity = {
  actorId: string;
  githubApp: string;
};
export type WorkflowV2 = {
  version: 2;
  repository: string;
  repoRoot: string;
  baseBranch?: string;
  /** Primary alias, also populated when the file specifies discordChannels. */
  discordChannel: string;
  discordChannels?: WorkflowChannel[];
  approval: { approverGroup: string; discord: true; github: true };
  serviceIdentity: ServiceIdentity;
  routing: {
    issue?: Record<string, WorkflowV2Route>;
    pullRequest?: Record<string, WorkflowV2Route>;
    defaultRoute: WorkflowV2Route;
  };
  stageSource?: { kind: "github-organization-issue-field"; field: string; reconcileSeconds: number };
};
type Workflow = {
  version: 1;
  repository: string;
  repoRoot: string;
  baseBranch?: string;
  allowedIssueTargetRepos?: string[];
  trustProjectResources?: boolean;
  entrySkill: string;
  identityProfiles: { execution: string; review: string };
  discordChannel: string;
  approval: { approverGroup: string; discord: true; github: true };
  actions: Record<IssueAction | "REVIEW", string>;
  issue: {
    primaryLabelPattern: string;
    contractNamespace?: string;
    contractKinds?: string[];
    stageSource: { kind: "github-organization-issue-field"; field: string; reconcileSeconds: number };
    stageKeys: string[];
    emptyStageKey: string;
    /** @deprecated Retired with the legacy issue matrix. Accepted so existing configs keep loading; never read. */
    matrix?: Record<string, Record<string, IssueAction>>;
    /** @deprecated Retired with the legacy issue matrix. Accepted so existing configs keep loading; never read. */
    fallback?: Record<string, IssueAction>;
    overrides?: { label: string; stage: string; description: string }[];
  };
  pullRequest: { subscriptionFirst: true; unsubscribed: "REVIEW"; includeDrafts: true; authors: "all" };
};
export type AnyWorkflow = Workflow | WorkflowV2;
export function isWorkflowV2(workflow: AnyWorkflow): workflow is WorkflowV2 {
  return workflow.version === 2;
}

function invalid(location: string, problem: string): never {
  throw new Error(`${location} ${problem}`);
}

function readJson(text: string, location: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    invalid(location, "必须是有效的 JSON");
  }
}

// The URI schemas describe HTTP(S) service addresses. Check the original RFC 3986
// authority, path, query and fragment before WHATWG parsing can normalize them.
function isServiceUri(value: string) {
  const parts = /^[a-z][a-z\d+.-]*:\/\/([^/?#]+)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/i.exec(value);
  if (!parts || /[^\x21-\x7e]|%(?![a-f\d]{2})/i.test(value)) return false;
  const [, authority, path, query = "", fragment = ""] = parts;
  return /^(?:[a-z\d._~!$&'()*+,;=:%-]*@)?(?:\[[a-f\d:.]+\]|[a-z\d._~!$&'()*+,;=%-]+)(?::\d*)?$/i.test(authority)
    && /^(?:\/[a-z\d._~!$&'()*+,;=:@/%-]*)?$/i.test(path)
    && [query, fragment].every((part) => /^[a-z\d._~!$&'()*+,;=:@/?%-]*$/i.test(part))
    && URL.canParse(value);
}

// These schemas use a fixed subset of Draft 2020-12. Only static schema fields and array indices
// appear in diagnostics, because an unrecognized field name can itself contain a secret.
function validate(value: unknown, schema: Schema, root: Schema, location: string): void {
  const reject = (problem = "不符合配置 Schema") => invalid(location, problem);
  if (schema.$ref) {
    const target = root.$defs?.[schema.$ref.slice("#/$defs/".length)];
    if (!target || !schema.$ref.startsWith("#/$defs/")) reject();
    validate(value, target!, root, location);
  }
  if (Object.hasOwn(schema, "const") && value !== schema.const) reject();
  if (schema.enum && !schema.enum.includes(value)) reject();
  switch (schema.type) {
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return reject();
      const entries = Object.entries(value);
      if (entries.length < (schema.minProperties ?? 0)) reject();
      for (const key of schema.required ?? []) {
        if (!Object.hasOwn(value, key)) invalid(`${location}.${key}`, "缺少必填字段");
      }
      for (const [key, child] of entries) {
        if (schema.properties && Object.hasOwn(schema.properties, key)) {
          validate(child, schema.properties[key], root, `${location}.${key}`);
        } else if (schema.additionalProperties === false) {
          reject("包含未知的配置字段");
        } else if (schema.additionalProperties) {
          validate(child, schema.additionalProperties, root, `${location}.*`);
        }
      }
      break;
    }
    case "array":
      if (!Array.isArray(value) || value.length < (schema.minItems ?? 0)) return reject();
      // All uniqueItems schemas used here contain only strings.
      if (schema.uniqueItems && new Set(value).size !== value.length) reject();
      if (schema.items) value.forEach((item, index) => validate(item, schema.items!, root, `${location}[${index}]`));
      break;
    case "string":
      if (typeof value !== "string" || [...value].length < (schema.minLength ?? 0)) return reject();
      if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) reject();
      if (schema.format === "uri" && !isServiceUri(value)) reject();
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (schema.minimum ?? -Infinity)
        || value > (schema.maximum ?? Infinity)) reject();
      break;
    case "boolean":
      if (typeof value !== "boolean") reject();
      break;
  }
}

type Layer = "instance" | "control-plane" | "workflow" | "channels.override";
function parseLayer<T>(text: string, layer: Layer, location: string): T {
  const schema = layerSchema(layer);
  const value = readJson(text, location);
  validate(value, schema, schema, location);
  return value as T;
}

export function isReservedConfigKey(key: string) {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

export function parseChannelsOverride(text: string) {
  const layer = parseLayer<ChannelsOverride>(text, "channels.override", "频道覆盖配置");
  const aliases = [...Object.keys(layer.channelIds ?? {}), ...Object.keys(layer.opsChannels ?? {}),
    ...Object.values(layer.repoChannels ?? {}).map(channel => channel.alias)];
  if (aliases.some(isReservedConfigKey)) invalid("频道覆盖配置", "频道别名不能使用保留名称");
  return layer;
}

function layerSchema(layer: Layer) {
  const schema = JSON.parse(readFileSync(new URL(`./config/schema/${layer}.schema.json`, import.meta.url), "utf8")) as Schema & { $schema: string };
  if (schema.$schema !== draft) invalid(layer, "使用了不支持的 Schema 方言");
  return schema;
}

function absolutePath(path: string, location: string) {
  if (!isAbsolute(path) || path.includes("\0") || path.split(sep).includes("..")) invalid(location, "必须是无上级目录跳转的绝对路径");
}

function realPath(path: string, location: string, directory: boolean) {
  absolutePath(path, location);
  try {
    const canonical = realpathSync.native(path);
    const stat = statSync(canonical);
    if (directory ? stat.isDirectory() : stat.isFile()) return canonical;
  } catch {
    // System errors may include the input path.
  }
  return invalid(location, directory ? "必须指向可用目录" : "必须指向可用文件");
}

export function trustedPath(path: string, roots: readonly string[], kind: "repoRoot" | "entrySkill" | "worktree" | "selfDeploy.repoPath") {
  const canonical = realPath(path, kind, kind !== "entrySkill");
  if (roots.some((root) => {
    const child = relative(root, canonical);
    return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
  })) return canonical;
  return invalid(kind, "超出受信路径");
}

function owned(stat: Stats) {
  return process.getuid === undefined || stat.uid === process.getuid();
}

function readPrivateInstance(path: string) {
  const location = "私有实例";
  // The CLI path may be relative, but the referenced file must sit in a private directory.
  if (path.split(sep).includes("..")) invalid(location, "路径不能包含上级目录跳转");
  let fd: number | undefined;
  try {
    const directory = statSync(dirname(path));
    if (!directory.isDirectory() || !owned(directory) || (directory.mode & 0o077) !== 0) {
      return invalid(location, "必须位于当前用户的私有目录");
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || !owned(stat) || (stat.mode & 0o7777) !== 0o600) {
      return invalid(location, "必须是当前用户拥有的 0600 普通文件");
    }
    return readFileSync(fd, "utf8");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(location)) throw error;
    return invalid(location, "无法读取配置文件");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readLayerFile(path: string, location: string, candidates?: ReadonlyMap<string, string>) {
  const canonical = candidates?.has(path) ? path : realPath(path, location, false);
  try {
    return { canonical, text: candidates?.get(canonical) ?? readFileSync(canonical, "utf8") };
  } catch {
    return invalid(location, "无法读取配置文件");
  }
}

function validateEndpoint(value: string, location: string, local: boolean) {
  const endpoint = new URL(value);
  const authority = value.slice(value.indexOf("://") + 3).split("/", 1)[0];
  if (authority.includes("@") || /[?#]/.test(value)
    || (local ? endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" : endpoint.protocol !== "https:")) {
    invalid(location, "必须是无凭据、参数和片段的服务地址");
  }
}

function validateInstance(instance: PrivateInstance) {
  validateEndpoint(instance.relay.baseUrl, "实例 relay.baseUrl", false);
  validateEndpoint(instance.magpie.baseUrl, "实例 magpie.baseUrl", true);
  absolutePath(instance.stateDir, "实例 stateDir");
  const { secretRef: viewerSecretRef, operatorSecretRef } = instance.web;
  if (operatorSecretRef && operatorSecretRef === viewerSecretRef) invalid("实例 web.operatorSecretRef", "必须与 web.secretRef 不同");
  const refs = [instance.discord.secretRef, instance.magpie.secretRef, instance.relay.secretRef, viewerSecretRef, operatorSecretRef];
  for (const ref of refs) {
    if (ref !== undefined && !/^(?:env:[a-zA-Z_][a-zA-Z0-9_]*|keychain:[^\p{Cc}]+)$/u.test(ref)) {
      invalid("实例 secretRef", "必须引用环境变量或 Keychain 服务");
    }
  }
  const profiles = Object.values(instance.githubApps).map(({ ghProfile }) => ghProfile);
  if (new Set(profiles).size !== profiles.length) invalid("实例 githubApps", "GitHub App 配置必须相互独立");
}

function validateControlPlane(global: ControlPlane) {
  const timezone = global.discordPresentation.timezone;
  try {
    // Intl also accepts numeric UTC offsets, which are not IANA zone names.
    if (/^[+-]/.test(timezone)) throw new RangeError();
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    invalid("全局 discordPresentation.timezone", "必须是 IANA 时区");
  }
  delete global.callbackListener;
  if (global.transaction.heartbeatSeconds >= global.transaction.leaseSeconds) invalid("全局 transaction", "心跳间隔必须小于租期");
}

export function isGitBranchName(value: unknown): value is string {
  if (typeof value !== "string" || !value || value === "HEAD" || /^[-/]|[/.]$/.test(value) ||
    /\.\.|\/\/|@\{|[\s\p{Cc}~^:?*\[\\]/u.test(value)) return false;
  return value.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

export function isRepositoryName(value: string) {
  return /^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(value) && !/\/\.{1,2}$/.test(value) && !/\p{Cc}/u.test(value);
}

export function isContractNamespace(value: string) {
  return /^[a-z][a-z0-9-]*$/.test(value);
}

// Instance bindings are checked separately. Standalone workflow validation never reads private configuration.
export function parseWorkflowConfig(text: string, location = "仓库配置"): Workflow & { configRevision: string } {
  const workflow = parseLayer<Workflow>(text, "workflow", location);
  const repository = workflow.repository.toLowerCase();
  if (!isRepositoryName(repository)) invalid(location, "仓库标识无效");
  const allowedIssueTargetRepos = (workflow.allowedIssueTargetRepos ?? [repository]).map(repo => repo.toLowerCase());
  if (allowedIssueTargetRepos.some(repo => !isRepositoryName(repo)) || new Set(allowedIssueTargetRepos).size !== allowedIssueTargetRepos.length) {
    invalid(`${location}.allowedIssueTargetRepos`, "必须包含唯一的规范仓库标识");
  }
  absolutePath(workflow.repoRoot, "repoRoot");
  absolutePath(workflow.entrySkill, "entrySkill");
  validateWorkflow(workflow, location);
  return { ...workflow, repository, allowedIssueTargetRepos, configRevision: createHash("sha256").update(text).digest("hex") };
}

export function parseWorkflowConfigV2(text: string, location = "仓库配置"): WorkflowV2 & { configRevision: string } {
  const schema = JSON.parse(readFileSync(new URL("./config/schema/workflow.v2.schema.json", import.meta.url), "utf8")) as Schema & { $schema: string };
  if (schema.$schema !== draft) invalid("workflow.v2", "使用了不支持的 Schema 方言");
  const parsed = readJson(text, location);
  validate(parsed, schema, schema, location);
  const workflow = parsed as Omit<WorkflowV2, "discordChannel"> & { discordChannel?: string };
  if ((workflow.discordChannel === undefined) === (workflow.discordChannels === undefined)) {
    invalid(location, "必须且只能配置 discordChannel 或 discordChannels");
  }
  const discordChannels: WorkflowChannel[] = workflow.discordChannels ?? [{ alias: workflow.discordChannel!, role: "primary" }];
  const primary = discordChannels.filter(channel => channel.role === "primary");
  if (primary.length !== 1) invalid(`${location}.discordChannels`, "必须恰好声明一个 primary 频道");
  if (new Set(discordChannels.map(channel => channel.alias)).size !== discordChannels.length) {
    invalid(`${location}.discordChannels`, "包含重复的 Discord 频道别名");
  }
  const repository = workflow.repository.toLowerCase();
  if (!isRepositoryName(repository)) invalid(location, "仓库标识无效");
  absolutePath(workflow.repoRoot, "repoRoot");
  if (workflow.baseBranch !== undefined && !isGitBranchName(workflow.baseBranch)) {
    invalid(`${location}.baseBranch`, "必须是合法的 Git 短分支名");
  }
  return { ...workflow, repository, discordChannels, discordChannel: primary[0]!.alias,
    configRevision: createHash("sha256").update(text).digest("hex") };
}

export function isWorkflowConfigV2(text: string): boolean {
  try {
    const raw = JSON.parse(text);
    return !!raw && typeof raw === "object" && !Array.isArray(raw) && (raw as { version?: unknown }).version === 2;
  } catch { return false; }
}

function validateWorkflow(workflow: Workflow, location: string) {
  if (workflow.baseBranch !== undefined && !isGitBranchName(workflow.baseBranch)) {
    invalid(`${location}.baseBranch`, "必须是合法的 Git 短分支名");
  }
  if (workflow.identityProfiles.execution === workflow.identityProfiles.review) {
    invalid(location, "执行角色必须引用 local-agent，审查角色必须引用 grok-bot");
  }
  const { issue } = workflow;
  if (issue.contractNamespace !== undefined && !isContractNamespace(issue.contractNamespace)) {
    invalid(`${location}.issue.contractNamespace`, "必须是以小写字母开头的命名空间标识");
  }
  // Schema validation guarantees the element pattern; the runtime check keeps standalone parsers honest.
  if (issue.contractKinds !== undefined && (!issue.contractKinds.length || !issue.contractKinds.every(isContractNamespace))) {
    invalid(`${location}.issue.contractKinds`, "必须是非空的命名空间标识列表");
  }
  const stages = new Set(issue.stageKeys);
  if (!stages.has(issue.emptyStageKey)) invalid(location, "emptyStageKey 必须存在于 stageKeys");
  let labelPattern: RegExp;
  try {
    labelPattern = new RegExp(issue.primaryLabelPattern);
  } catch {
    return invalid(location, "主标签正则无效");
  }
  const coordinates = new Set<string>();
  for (const { label, stage } of issue.overrides ?? []) {
    const coordinate = JSON.stringify([label, stage]);
    if (!labelPattern.test(label) || !stages.has(stage) || coordinates.has(coordinate)) {
      invalid(location, "动作说明覆盖必须引用唯一的有效标签与阶段");
    }
    coordinates.add(coordinate);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Only these control-plane layers merge with an instance-local override. Every other top-level key
// replaces the built-in value so a local file cannot accidentally keep a retired or stale field.
const mergeableControlPlaneKeys = new Set(["discordPresentation", "webListener", "transaction", "channels"]);

function mergeControlPlaneLayer(base: Record<string, unknown>, overrides: Record<string, unknown>) {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    const current = merged[key];
    merged[key] = mergeableControlPlaneKeys.has(key) && isPlainObject(current) && isPlainObject(value)
      ? mergeControlPlaneLayer(current, value) : value;
  }
  return merged;
}

// The instance file itself is already validated as a private 0600 regular file. Its directory is the
// anchor for directory-convention discovery, so resolve it through the same canonical path.
function instanceDirectory(path: string) {
  try {
    return dirname(realpathSync.native(resolve(path)));
  } catch {
    return invalid("私有实例", "无法解析配置文件的所在目录");
  }
}

// Optional instance-local layers must be plain, non-symlinked regular files.
export function readOptionalLayerFile(path: string, location: string) {
  let fd: number | undefined;
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return invalid(location, "必须是普通文件");
    return readFileSync(fd, "utf8");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(location)) throw error;
    return invalid(location, "无法读取普通文件");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

type ControlPlaneSource = { canonical: string; global: ControlPlane };

function readControlPlaneLayer(text: string, location: string) {
  const value = readJson(text, location);
  if (!isPlainObject(value)) return invalid(location, "必须是 JSON 对象");
  // The retired bucket settings are accepted for existing instances and discarded at the file boundary.
  delete value.bucketSeconds;
  delete value.bucketSchedule;
  if (isPlainObject(value.discordPresentation)) delete value.discordPresentation.hourlyThreads;
  return value;
}

function checkedControlPlane(value: Record<string, unknown>) {
  const schema = layerSchema("control-plane");
  validate(value, schema, schema, "全局配置");
  return value as unknown as ControlPlane;
}

function finalizeControlPlane(global: ControlPlane) {
  global.discordPresentation.excludeGithubAuthors ??= [];
  global.objectReconcileSeconds ??= 900;
  global.transaction = { ...lifecycleDefaults, ...global.transaction };
  validateControlPlane(global);
  return global;
}

function loadControlPlane(explicit: string | undefined, instanceDir: string, builtinConfigDir: string): ControlPlaneSource {
  if (explicit !== undefined) {
    const file = readLayerFile(explicit, "全局配置");
    const value = readControlPlaneLayer(file.text, "全局配置");
    return { canonical: file.canonical, global: finalizeControlPlane(checkedControlPlane(value)) };
  }
  const base = readLayerFile(join(builtinConfigDir, "control-plane.json"), "全局配置");
  const baseValue = readControlPlaneLayer(base.text, "全局配置");
  const baseConfig = checkedControlPlane(baseValue);
  const localText = readOptionalLayerFile(join(instanceDir, "control-plane.local.json"), "全局配置本地覆盖");
  if (localText === undefined) return { canonical: base.canonical, global: finalizeControlPlane(baseConfig) };
  const overrides = readControlPlaneLayer(localText, "全局配置本地覆盖");
  const merged = mergeControlPlaneLayer(baseValue, overrides);
  return { canonical: base.canonical, global: finalizeControlPlane(checkedControlPlane(merged)) };
}

type WorkflowLayer = "builtin" | "instance" | "explicit";
type WorkflowSource = { path: string; location: string; layer: WorkflowLayer };

// Built-in and instance-local workflow layers are declared by directory convention: sorted *.json
// files under <config>/workflows. A missing directory simply contributes no workflow.
function workflowLayerFiles(directory: string, layer: Exclude<WorkflowLayer, "explicit">): WorkflowSource[] {
  const label = layer === "builtin" ? "内置仓库配置" : "实例仓库配置";
  const stat = (() => {
    try {
      return statSync(directory, { throwIfNoEntry: false });
    } catch {
      return invalid(label, "无法读取目录");
    }
  })();
  if (!stat) return [];
  if (!stat.isDirectory()) invalid(label, "必须是目录");
  let names: string[];
  try {
    // Symlinked entries stay visible so a link is validated by readLayerFile instead of being
    // silently dropped; directories and non-file specials are refused there.
    names = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.name.endsWith(".json") && !entry.isDirectory())
      .map((entry) => entry.name).sort();
  } catch {
    return invalid(label, "无法读取目录");
  }
  return names.map((name, index) => ({ path: join(directory, name), location: `${label}[${index}]`, layer }));
}

// Diagnostics must never make an explicit configuration depend on an unused directory.
function ignoredWorkflowFiles(directory: string, loaded: ReadonlySet<string>): readonly string[] {
  let names: string[];
  try { names = readdirSync(directory); }
  catch { return []; }
  return names.filter(name => {
    if (!name.endsWith(".json")) return false;
    const path = join(directory, name);
    try { return statSync(path).isFile() && !loaded.has(realpathSync(path)); }
    catch { return false; } // An entry may disappear or be an unresolved link.
  }).sort();
}

export function readNativeConfig(path: string, options: { builtinConfigDir?: string } = {}) {
  return nativeConfigReader(path, options)();
}

/** Retain the validated host input privately. Managed previews/reloads never reopen the instance or resolve credentials. */
export function nativeConfigReader(path: string, options: { builtinConfigDir?: string } = {}) {
  const host = parseLayer<InstanceInput>(readPrivateInstance(path), "instance", "私有实例");
  const instanceDir = instanceDirectory(path);
  const builtinConfigDir = resolve(options.builtinConfigDir ?? fileURLToPath(new URL("./config", import.meta.url)));
  return (files: ReadonlyMap<string, string> = new Map()) =>
    assembleConfig(structuredClone(host), instanceDir, builtinConfigDir, files);
}

function assembleConfig(parsed: InstanceInput, instanceDir: string, builtinConfigDir: string, candidates: ReadonlyMap<string, string>) {
  const overridePath = join(instanceDir, "channels.override.json");
  const overrideText = candidates.get(overridePath) ?? readOptionalLayerFile(overridePath, "频道覆盖配置");
  const override: ChannelsOverride = overrideText === undefined ? { version: 1 } : parseChannelsOverride(overrideText);
  const ids = new Map(Object.entries(parsed.discord.channelIds));
  for (const [alias, id] of Object.entries(override.channelIds ?? {})) {
    if (!alias.trim() || (ids.has(alias) ? ids.get(alias) !== id : [...ids.values()].includes(id))) {
      invalid("频道覆盖配置", "Discord 频道 ID 或别名存在重复绑定");
    }
    ids.set(alias, id);
  }
  parsed.discord.channelIds = Object.fromEntries(ids);
  const unbound = new Set(override.unboundChannelIds);
  const instance: PrivateInstance = {
    ...parsed,
    stateDir: parsed.stateDir ?? join(instanceDir, "state"),
    globalConfig: parsed.globalConfig ?? join(builtinConfigDir, "control-plane.json"),
    workflowConfigs: [],
  };
  validateInstance(instance);
  const trustedRoots = instance.trustedRoots.map((root) => realPath(root, "实例 trustedRoots", true));
  if (new Set(trustedRoots).size !== trustedRoots.length) invalid("实例 trustedRoots", "包含重复的真实路径");
  const deploy = instance.selfDeploy;
  if (deploy) {
    if (!Object.hasOwn(instance.approverGroups, deploy.operatorGroup)) invalid("selfDeploy.operatorGroup", "引用了未登记的审批组");
    if (deploy.helperLabel === deploy.launchAgentLabel) invalid("selfDeploy.helperLabel", "必须和服务标签不同");
    if (deploy.allowedChannelAliases?.some(alias => !Object.hasOwn(instance.discord.channelIds, alias))) {
      invalid("selfDeploy.allowedChannelAliases", "引用了未登记的 Discord 频道");
    }
    deploy.repoPath = trustedPath(deploy.repoPath, trustedRoots, "selfDeploy.repoPath");
    deploy.deployRoot ??= defaultDeployRoot;
    absolutePath(deploy.deployRoot, "selfDeploy.deployRoot");
    try { deploy.deployRoot = canonicalDeploymentPath(deploy.deployRoot); }
    catch { invalid("selfDeploy.deployRoot", "无法解析部署路径"); }
    if (deploymentPathsOverlap(deploy.deployRoot, deploy.repoPath)) invalid("selfDeploy.deployRoot", "部署目录必须与源仓库相互独立");
    if (deploy.stdoutLog !== undefined) absolutePath(deploy.stdoutLog, "selfDeploy.stdoutLog");
    if (deploy.stderrLog !== undefined) absolutePath(deploy.stderrLog, "selfDeploy.stderrLog");
    deploy.preRestartTypecheck ??= true;
    deploy.timeoutSec ??= 300;
  }
  const controlPlane = loadControlPlane(parsed.globalConfig, instanceDir, builtinConfigDir);
  instance.globalConfig = controlPlane.canonical;
  const global = controlPlane.global;
  for (const alias of Object.keys(global.channels ?? {})) {
    if (!Object.hasOwn(instance.discord.channelIds, alias)) invalid("全局配置 channels", "引用未知 Discord 频道别名");
  }
  const channelBindings = new Map<string, ChannelBindingPolicy>();
  const channelIdFor = (alias: string, location: string) => {
    if (!Object.hasOwn(instance.discord.channelIds, alias)) invalid(location, "引用了未登记的 Discord 频道");
    const id = instance.discord.channelIds[alias]!;
    if (channelBindings.has(id)) invalid(location, "Discord 频道 ID 或别名存在重复绑定");
    return id;
  };
  const channelOptions = (alias: string, options: ChannelOptions) => {
    const defaults = Object.hasOwn(global.channels ?? {}, alias) ? global.channels![alias] : undefined;
    return {
      triggerMode: options.triggerMode ?? defaults?.triggerMode ?? "all_authorized" as const,
      dailyCutoffHourLocal: options.dailyCutoffHourLocal ?? defaults?.dailyCutoffHourLocal ?? 4,
    };
  };
  function bindOps(channels: ChannelsOverride["opsChannels"], base: boolean) {
    for (const [alias, options] of Object.entries(channels ?? {})) {
      const location = base ? "实例 discord.opsChannels" : "频道覆盖配置 opsChannels";
      const channelId = channelIdFor(alias, location);
      if (base && unbound.has(channelId)) continue;
      if (!Object.hasOwn(instance.approverGroups, options.operatorGroup)) invalid(location, "引用了未登记的运维组");
      channelBindings.set(channelId, { kind: "ops", alias, channelId, operatorGroup: options.operatorGroup, ...channelOptions(alias, options) });
    }
  }
  bindOps(instance.discord.opsChannels, true);
  const localDir = join(instanceDir, "workflows");
  const workflowDiscoveryMode: "directory" | "explicit" = parsed.workflowConfigs === undefined ? "directory" : "explicit";
  const sources: WorkflowSource[] = parsed.workflowConfigs === undefined
    ? [...workflowLayerFiles(join(builtinConfigDir, "workflows"), "builtin"), ...workflowLayerFiles(localDir, "instance")]
    : parsed.workflowConfigs.map((file, index) => ({ path: file, location: `仓库配置[${index}]`, layer: "explicit" }));
  if (workflowDiscoveryMode === "directory") {
    for (const path of candidates.keys()) {
      if (dirname(path) === localDir && path.endsWith(".json") && !sources.some(source => source.path === path)) {
        sources.push({ path, layer: "instance", location: "实例仓库配置" });
      }
    }
  }
  const files = new Set([controlPlane.canonical]);
  const loaded: { file: string; location: string; layer: WorkflowLayer; workflow: AnyWorkflow & { configRevision: string } }[] = [];
  for (const source of sources) {
    const { canonical, text } = readLayerFile(source.path, source.location, candidates);
    if (files.has(canonical)) invalid(source.location, "重复载入配置文件");
    files.add(canonical);
    loaded.push({ file: canonical, location: source.location, layer: source.layer,
      workflow: isWorkflowConfigV2(text) ? parseWorkflowConfigV2(text, source.location) : parseWorkflowConfig(text, source.location) });
  }
  // An instance-local file for the same repository overrides the built-in file. Duplicates inside
  // one layer, or between explicit paths, still fail as conflicting repository configurations.
  const effective = new Map<string, (typeof loaded)[number]>();
  for (const item of loaded) {
    const existing = effective.get(item.workflow.repository);
    if (!existing) effective.set(item.workflow.repository, item);
    else if (existing.layer === "builtin" && item.layer === "instance") effective.set(item.workflow.repository, item);
    else invalid(item.location, "重复配置仓库");
  }
  const workflows = new Map<string, Workflow & { configRevision: string }>();
  const v2Workflows = new Map<string, WorkflowV2 & { configRevision: string }>();
  for (const { location, workflow } of effective.values()) {
    const { repository } = workflow;
    const { approverGroup } = workflow.approval;
    if (!Object.hasOwn(instance.approverGroups, approverGroup)) invalid(location, "引用了未登记的审批组");
    const channels: WorkflowChannel[] = (workflow.version === 2 ? workflow.discordChannels : undefined)
      ?? [{ alias: workflow.discordChannel, role: "primary" }];
    for (const channel of channels) {
      const channelId = channelIdFor(channel.alias, location);
      if (!unbound.has(channelId)) bindRepo(channelId, repository, approverGroup, channel);
    }
    if (workflow.version === 2) {
      if (!Object.hasOwn(instance.githubApps, workflow.serviceIdentity.githubApp)) {
        invalid(location, "v2 服务身份引用了未登记的 GitHub App");
      }
      v2Workflows.set(repository, { ...workflow, repoRoot: trustedPath(workflow.repoRoot, trustedRoots, "repoRoot") });
    } else {
      // Older files can still supply repository and feed settings. They cannot start legacy work.
      const { execution, review } = workflow.identityProfiles;
      if (instance.githubApps[execution]?.ghProfile !== "local-agent" || instance.githubApps[review]?.ghProfile !== "grok-bot") {
        invalid(location, "执行角色必须引用 local-agent，审查角色必须引用 grok-bot");
      }
      workflows.set(repository, { ...workflow, repoRoot: trustedPath(workflow.repoRoot, trustedRoots, "repoRoot"),
        entrySkill: trustedPath(workflow.entrySkill, trustedRoots, "entrySkill") });
    }
  }
  function bindRepo(channelId: string, repo: string, approverGroup: string, channel: WorkflowChannel) {
    const { alias, role } = channel;
    const defaults = Object.hasOwn(global.channels ?? {}, alias) ? global.channels![alias] : undefined;
    channelBindings.set(channelId, { kind: "repo", alias, channelId, repo, role, approverGroup,
      ...channelOptions(alias, channel), allowCrossRepoRead: channel.allowCrossRepoRead ?? defaults?.allowCrossRepoRead ?? true });
  }
  bindOps(override.opsChannels, false);
  for (const [id, channel] of Object.entries(override.repoChannels ?? {})) {
    const repo = channel.repo.toLowerCase();
    const workflow = effective.get(repo)?.workflow;
    if (!workflow || channelIdFor(channel.alias, "频道覆盖配置") !== id) invalid("频道覆盖配置", "仓库工作流或频道 ID 不匹配");
    bindRepo(id, repo, workflow.approval.approverGroup, channel);
  }
  for (const [id, options] of Object.entries(override.channelOverrides ?? {})) {
    const binding = channelBindings.get(id);
    if (!binding) invalid("频道覆盖配置", "引用了未绑定的频道");
    const { allowCrossRepoRead, ...common } = options;
    Object.assign(binding, common);
    if (binding.kind === "repo" && allowCrossRepoRead !== undefined) binding.allowCrossRepoRead = allowCrossRepoRead;
  }
  const workflowFiles = new Map<string, string>();
  for (const [repo, { file, location }] of effective) {
    const channels = [...channelBindings.values()].filter((c): c is Extract<ChannelBindingPolicy, { kind: "repo" }> => c.kind === "repo" && c.repo === repo);
    const primary = channels.filter(c => c.role === "primary");
    if (primary.length !== 1) invalid(location, "必须恰好保留一个 primary 频道");
    const workflow = v2Workflows.get(repo) ?? workflows.get(repo)!;
    workflow.discordChannel = primary[0].alias;
    if (workflow.version === 2 && overrideText !== undefined) {
      workflow.discordChannels = channels.map(({ alias, role, triggerMode, dailyCutoffHourLocal, allowCrossRepoRead }) =>
        ({ alias, role, triggerMode, dailyCutoffHourLocal, allowCrossRepoRead }));
    }
    workflowFiles.set(repo, file);
  }
  instance.workflowConfigs = loaded.map((item) => item.file);
  const ignoredInstanceWorkflowFiles = workflowDiscoveryMode === "explicit" ? ignoredWorkflowFiles(localDir, files) : [];
  return { instance, global, trustedRoots, workflows, v2Workflows, channelBindings, workflowFiles, workflowDiscoveryMode, ignoredInstanceWorkflowFiles };
}

type LoadedConfig = ReturnType<typeof readNativeConfig>;
type OptionalFields = "v2Workflows" | "workflowFiles" | "workflowDiscoveryMode" | "ignoredInstanceWorkflowFiles";
export type NativeConfig = Omit<LoadedConfig, OptionalFields> & Partial<Pick<LoadedConfig, OptionalFields>>;

const execFileAsync = promisify(execFile);
const keychainCommand = "/usr/bin/security";
const keychainTimeout = 5_000;

type SecretLocation = { source: "env"; name: string } | { source: "keychain"; args: string[] };

function secretLocation(ref: string): SecretLocation | undefined {
  const separator = ref.indexOf(":");
  const source = ref.slice(0, separator);
  const name = ref.slice(separator + 1);
  if (source === "env" && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) return { source, name };
  if (source === "keychain" && name && !/[\p{Cc}]/u.test(name) && process.platform === "darwin") {
    return { source, args: ["find-generic-password", "-w", "-s", name] };
  }
  return undefined;
}

function requiredSecret(value: string | undefined) {
  if (!value?.trim()) return invalid("secretRef", "无法解析所引用的凭据");
  return value;
}

export function resolveSecret(ref: string, env = process.env) {
  const location = secretLocation(ref);
  let value: string | undefined;
  try {
    if (location?.source === "env") value = env[location.name];
    if (location?.source === "keychain") {
      value = execFileSync(keychainCommand, location.args, {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: keychainTimeout,
      }).replace(/\r?\n$/, "");
    }
  } catch {
    // Keychain output and exception details are private.
  }
  return requiredSecret(value);
}

export async function resolveSecretRefAsync(ref: string, env = process.env) {
  const location = secretLocation(ref);
  let value: string | undefined;
  try {
    if (location?.source === "env") value = env[location.name];
    if (location?.source === "keychain") {
      const lookup = execFileAsync(keychainCommand, location.args, { encoding: "utf8", timeout: keychainTimeout });
      lookup.child.stdin?.end();
      value = (await lookup).stdout.replace(/\r?\n$/, "");
    }
  } catch {
    // Keychain output and exception details are private.
  }
  return requiredSecret(value);
}

export function resolveOperatorSecret(operatorRef: string, viewerRef: string | undefined, resolveCredential = resolveSecret): string | undefined {
  try {
    const operator = resolveCredential(operatorRef);
    return viewerRef === undefined || operator !== resolveCredential(viewerRef) ? operator : undefined;
  } catch {
    // An unavailable viewer credential prevents checking whether the operator credential is distinct.
    return undefined;
  }
}

export function createPreviewSecretCache({ web, relay }: Pick<PrivateInstance, "web" | "relay">,
  runtimeSecrets: readonly (string | undefined)[]) {
  const { secretRef: viewerRef, operatorSecretRef: operatorRef } = web;
  const knownSecrets = new Set(runtimeSecrets.filter((value): value is string => !!value));
  const unresolvedSecrets = new Set([viewerRef, operatorRef].filter((ref): ref is string => ref !== undefined));
  function remember(ref: string, secret: string) {
    knownSecrets.add(secret);
    unresolvedSecrets.delete(ref);
    return secret;
  }
  const resolveAndRemember = (ref: string) => remember(ref, resolveSecret(ref));
  const refreshAndRemember = async (ref: string) => remember(ref, await resolveSecretRefAsync(ref));

  // Retain old values for redaction and register new values as authentication observes them.
  for (const ref of unresolvedSecrets) {
    try { resolveAndRemember(ref); } catch { /* Suppress previews until every configured secret is known. */ }
  }
  return {
    relaySecret: resolveAndRemember(relay.secretRef),
    viewerSecret: viewerRef ? () => refreshAndRemember(viewerRef) : undefined,
    operatorSecret: operatorRef ? () => refreshAndRemember(operatorRef) : undefined,
    resolveOperatorCredential: operatorRef ? () => resolveOperatorSecret(operatorRef, viewerRef, resolveAndRemember) : undefined,
    presentationSecrets: () => unresolvedSecrets.size ? undefined : [...knownSecrets],
  };
}

export function openNativeState(path: string) {
  const location = "实例 stateDir";
  let lock: DatabaseSync | undefined;
  absolutePath(path, location);
  const statePath = resolve(path);
  try {
    mkdirSync(statePath, { recursive: true, mode: 0o700 });
    const stat = lstatSync(statePath);
    if (!stat.isDirectory() || !owned(stat) || (stat.mode & 0o077) !== 0) return invalid(location, "必须是当前用户拥有的私有目录");
    const directory = realpathSync.native(statePath);
    // SQLite opens databases and sidecars by name. Reject links before it opens any native state.
    for (const name of readdirSync(directory)) {
      if (!/^(?:runtime\.lock|events\.sqlite3|control-plane\.sqlite3|discord-ask\.messages\.sqlite3|github-discord(?:\.\d+)?\.sqlite3)(?:-(?:journal|wal|shm))?$/.test(name)) continue;
      const file = lstatSync(join(directory, name), { throwIfNoEntry: false });
      if (file && (!file.isFile() || !owned(file) || file.nlink !== 1)) return invalid(location, "包含不安全的状态文件");
    }
    // A separate SQLite lock releases on both clean exit and process death without a stale PID file.
    lock = new DatabaseSync(join(directory, "runtime.lock"));
    lock.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;");
    return { directory, close() {
      const active = lock;
      lock = undefined;
      active?.close();
    } };
  } catch (error) {
    lock?.close();
    if (error instanceof Error && error.message.startsWith(location)) throw error;
    return invalid(location, "无法打开状态或已有实例正在使用该目录");
  }
}
