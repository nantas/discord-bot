# 控制面与执行面通信协议

本文前半是 [Issue #93](https://github.com/nantas/discord-bot/issues/93) 的 v2 目标协议。F1 至 F5 已裁定，见 [评论 7513378925](https://github.com/nantas/discord-bot/issues/93#issuecomment-7513378925)。后半从 [v1 遗留协议](#v1-遗留协议) 起描述当前代码。F5 已冻结这些遗留协议，Wave 6（[#106](https://github.com/nantas/discord-bot/issues/106)）才退役。模块尚未删除。Wave 子票为 W1 [#100](https://github.com/nantas/discord-bot/issues/100)、W2 [#101](https://github.com/nantas/discord-bot/issues/101)、W3 [#102](https://github.com/nantas/discord-bot/issues/102)、W4a [#103](https://github.com/nantas/discord-bot/issues/103)、W4b [#104](https://github.com/nantas/discord-bot/issues/104)、W5 [#105](https://github.com/nantas/discord-bot/issues/105)、W6 [#106](https://github.com/nantas/discord-bot/issues/106)。P1、P2、P3 的临时目录验证已通过，证据在 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。 [系统架构](system-architecture.md) · [配置约定](workflow-config-schema.md) · [路线图](../ROADMAP.md)

## 八个固定语义工具

提示只有一套角色渲染模板。模型看见的语义工具固定为 8 个。宿主从真实 task 和提交上下文维护 generation、version、callback token、HTTP URL、ACK 和 requestId，模型看不见这些值。Scope 不开放裸 shell 或裸 `hc`。`collaborate_local` 的工具名在 W2 可以占位，行为留到 W4a 的 `local_collaborator.ts`。

| 工具 | 用途 |
| --- | --- |
| `inspect` | 查询 GitHub、工作历史、本机终端、worktree 和服务健康 |
| `start_work` | 用 repo、objective、可选 target 与 capability 创建后台工作 |
| `send_work` | 把补充、纠偏和审查反馈送入原 child |
| `follow_up` | 用持久 task 等待时间或对象事件 |
| `stop_work` | 以 `stopped` 或 `handed_off` 结束 Bot 所有权 |
| `apply_change` | 由 child 请求建 Issue、建 PR、发审查或部署等外部写入 |
| `ask_operator` | child 驻留在有类型的 signal 上，等待有权人回答 |
| `collaborate_local` | 列举、启动、通知或停止已登记的本地 Agent |

`stop_work` 把 `stopped` 和 `handed_off` 分成两种处置。`handed_off` 只产生一次终态，不创建恢复审批，不回收本地终端和 worktree。迟到审批和后续 GitHub 事件只能返回原终态。`stopped` 才进入 Bot 自有资源的异步清理。停止、中止、外部效果对账和 worktree 回收是不同提交。同一 `work_key` 上，`stop_work` 与出站发送串行裁决。

`apply_change` 在实际外部写入前复核操作者、目标、对象版本、草案或 SHA，以及目标仓当前授权。授权已撤销时拒绝写入。自动触发使用配置里的服务身份，不借用最近一位 Discord 用户的权限。

## 单一角色渲染模板

全库只有一套按角色渲染的提示模板。模板按固定护栏、可见仓库与能力、仓内职责、活跃工作引用和回答风格渲染。Discord 操作者、消息 ID、回复目标和权限证据放在入站记录，不写入会击穿缓存的系统提示。目标仓不再维护 `bot-protocol.md`。基线 SHA 即仓内指令版本，不再做 `protocolRevision` 握手。仓内指令的读取方式见 [仓库能力真源 F1](workflow-config-schema.md#v2-仓库能力真源-f1)。

## HumanGate v1 F3

`HumanGate` v1 是控制面与目标仓之间的透传协议。它不调用、不镜像、也不依赖目标仓内部工作流、矩阵或 playbook。进度汇报、跨仓综合和状态查询不是门禁载荷，它们仍是普通的非门禁对话输出。

宿主入口只有两个。

| 入口 | 驻留点 |
| --- | --- |
| `ask_operator` | park。工具返回 sleep，等待有类型的 signal |
| `apply_change` | `beforeTool` park。外部写入发生之前驻留 |

门禁种类与工作流无关，只有 `decision`、`approval` 和 `input`。

信息分两类，由 `human_gate.ts` 强制执行，不由模型临时分类。

| 类别 | 控制面可以做的事 | 进入 `payloadHash` | 例子 |
| --- | --- | --- | --- |
| `verbatim_required` | 原样呈现，并由确定性代码绑定回送 | 是 | 标题、提示、结构化选项、精确 diff、草案、PR、SHA、命令、影响面，以及未识别外部门禁的原始类型与脱敏全文 |
| `bot_processable` | Leader 模型只做归纳衔接，不改变待决事实 | 否 | 背景摘要、推荐理由 |

短的 `verbatim_required` 载荷在卡片中原样呈现。长载荷拆成截断预览、`payloadHash`、脱敏后的完整 `.md` 或 `.diff` 附件，以及本机 Web 深链。未识别的外部门禁先脱敏，再把整段放入 `verbatimRequired.rawRedactedPayload`，作为 `verbatim_required` 的卡片或附件交付。不得把未脱敏的密钥或路径原文交给人，也不得降级成 `bot_processable`。门禁渲染不读取 `settings*.json`，日志不记录凭据、令牌或未脱敏正文。

每个门禁绑定 `gateId`、`payloadHash` 和 `targetRef` 或 SHA。操作者回送的是驻留信号，不是模型自由改写后的文本。回送时核对哈希、操作者和 SHA。操作者必须落在 Bot 受信配置的审批身份内。哈希、操作者或 SHA 任一不匹配则拒绝。

`payloadHash` 的算法在此冻结，供 W2 生产、W3 消费。取 `verbatimRequired` 的规范 JSON：UTF-8、对象键按字典序、数组保持原序、保留 `null`、不含无关空白。对该字节串做 SHA-256，输出小写十六进制。`botProcessable` 不进入哈希。渲染前后，进入哈希的字段字节级一致。

## W2 与 W3 的冻结接口

共享契约模块是仓库根目录的 `durable_v2_types.ts`。它在 W1 落地。W2 生产这些值，W3 只消费，双方不改对方的文件。W4a 的适配器是 `local_collaborator.ts`。W4b 的只读观察者是 `durable_attach.ts`。W3 另增 `human_gate.ts` 与 `repo_context.ts`。这些文件名不再另造。

```ts
export type WorkTerminalDisposition = "handed_off" | "stopped";

/** 只保存身份与终态处置。不保存 running、parked 或 waiting-human。 */
export interface WorkIndexRecord {
  workId: string;
  repository: string;
  target: string | null;
  anchorTaskId: string;
  childConversationId: string;
  discordScopeId: string;
  disposition: WorkTerminalDisposition | null;
}

export interface EffectRecord {
  effectId: string;
  workId: string;
  intent: string;
  canonicalPayloadSummary: string;
  approvalRef: string | null;
  remoteReceipt: string | null;
  /** 无法判断时保持 unknown，禁止写成第二条外部对象。 */
  settlement: "open" | "receipt" | "unknown";
}

export type HumanGateKind = "decision" | "approval" | "input";
export type HumanGateEntry = "ask_operator" | "apply_change";

export interface HumanGateVerbatim {
  title: string;
  prompt: string;
  options: readonly { id: string; label: string }[];
  diff: string | null;
  draft: string | null;
  pullRequest: string | null;
  sha: string | null;
  command: string | null;
  blastRadius: string | null;
  /** 未识别外部门禁的原始类型。recognized 为 true 时必须是 null。 */
  rawExternalKind: string | null;
  /** 未识别外部门禁脱敏后的全文。recognized 为 true 时必须是 null。 */
  rawRedactedPayload: string | null;
}

export interface HumanGatePayload {
  gateId: string;
  kind: HumanGateKind;
  /** false 时先脱敏，再整段作为 verbatim_required 交付，禁止降级。 */
  recognized: boolean;
  verbatimRequired: HumanGateVerbatim;
  /** 只允许背景摘要和推荐理由，不进入 payloadHash。 */
  botProcessable: { background: string | null; rationale: string | null };
  payloadHash: string;
  targetRef: string | null;
}

export interface HumanGateRequest {
  gateId: string;
  workId: string;
  entry: HumanGateEntry;
  payload: HumanGatePayload;
}

/** 回送是驻留信号。不是模型改写后的自由文本。 */
export interface HumanGateReply {
  gateId: string;
  payloadHash: string;
  actorId: string;
  sha: string | null;
  optionId: string | null;
  inputText: string | null;
}

/** 本地路径来自注册表。能力正文来自目标仓文件，不写回注册表。 */
export interface RepoInstructionContext {
  repository: string;
  localPath: string;
  agentsPath: string;
  promptPaths: readonly string[];
}

export interface SemanticToolHostContract {
  readonly tools: readonly [
    "inspect",
    "start_work",
    "send_work",
    "follow_up",
    "stop_work",
    "apply_change",
    "ask_operator",
    "collaborate_local",
  ];
}
```

`payloadHash` 只覆盖 `HumanGateVerbatim`。`rawExternalKind` 与 `rawRedactedPayload` 在该对象内，因此未识别外部门禁的脱敏全文进入哈希。`recognized === true` 时这两个字段必须为 `null`。`recognized === false` 时，宿主与 `human_gate.ts` 必须先脱敏密钥和敏感本地路径，再把整段未识别外部载荷无损写入 `verbatimRequired.rawRedactedPayload`：结构化对象用规范 UTF-8 JSON（键字典序、数组原序、保留 `null`、不含无关空白，未知字段不得丢弃），不透明文本则写入精确的 UTF-8 原文。原始外部类型写入 `verbatimRequired.rawExternalKind`，没有该类型时为 `null`。同时 `botProcessable` 必须严格为 `{ background: null, rationale: null }`，不得放入任何归纳文本。卡片和超长附件按 `rawRedactedPayload` 原样交付，模型不得改写。

W3 的确定性夹具必须覆盖一条带未知额外字段的未识别外部门禁：渲染与附件相对 `rawRedactedPayload` 字节级一致，`botProcessable` 为空，篡改后 `payloadHash` 不匹配则拒绝回送。

`repo_context.ts` 只在 Bot 受信白名单内读取 `RepoInstructionContext` 指向的文件。准入与写权限来自 Bot 受信配置，不是这个接口上的 capability 字段。

宿主在 `SemanticToolHostContract` 之外自行保存 generation、version、callback token、HTTP URL、ACK 和 requestId。这些值不出现在模型可见的工具参数或系统提示里。

## P3 park 与 handed_off

P3 在隔离临时目录对 `pi-durable@1.8.0` 验证通过，未触碰生产状态。证据见 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。W2（[#101](https://github.com/nantas/discord-bot/issues/101)）按下述语义实现，不把 parked 提交记成已结算。

`ask_operator` 的工具执行返回 `{ kind: "sleep", signals: [HumanGateSignal.key(gateKey)], checkpoint }`。驻留期间 `submission.status` 为 `"placed"`。`isSettled`（`status === "done"` 或 `status === "unanswered"`）为 false，不发出 `SubmissionSettled`。工具 task 处于 `sleeping`，checkpoint 阶段为 parked。父 generation task 处于 `waiting`。

`conv.abort(ctx)` 之后，原始 `harness.signal()` 在运行时返回 `"closed"`。`handed_off` 不创建恢复审批，也不回收本地终端或 worktree。`cancel` 只做外部门禁清理。

W2 对每个 `work_key` 用单写者锁串行化 `stop_work`、HumanGate 信号和入站 follow-up。顺序是冻结的。

1. 取得该 `work_key` 的排他锁。
2. 读取 `WorkIndex`。若处置已是 `handed_off` 或 `stopped`，拒绝或忽略迟到信号和后续提交，不调用 `harness.signal()` 或 `conv.submit()`。
3. `stop_work` 先把终态 `handed_off` 或 `stopped` 提交进 `WorkIndex`，然后再调用 `conv.abort(ctx)`。

## F4 选项 A 自主运维

F4 已裁定选项 A。人工审阅 PR 并合入 `main` 之后，Bot 在原频道自动发出一张预填目标 `expected-sha` 与部署或变更摘要的确认卡。该卡与手动 `/deploy` 严格等价：同一套白名单校验、五分钟过期和互斥锁。确认后仍由独立 Deployer LaunchAgent 执行 `scripts/self_deploy_helper.mjs`。

发布使用 `rollout --expected-sha`，并遵守 `preRestartTypecheck`。流程是归档构建、切换重启、部署后 `health`、`audit` 和 `observe --strict`。失败自动回滚。部署超时后的回切验证有额外 45 秒。回执区分已回切但健康未确认、已回切且通过核验，以及没有回切记录。跨重启后向原频道回执。

修复路径是：隔离 worktree 内修复，命中 L1 至 L3 与独立审查，人工把 PR 合入 `main`，然后才出现上述确认卡。不得绕过独立审查、人工合入和进程隔离。配置字段与 `/deploy` 的对应关系见 [部署确认卡](workflow-config-schema.md#v2-部署确认卡与-deploy-等价)。

## v1 遗留协议

以下各节是 v1 现行协议。F5 已冻结，不再新增自定义回调补丁。Dispatch Envelope v1、仓内 `bot-protocol.md`、`Handoff` v1.1 和 loopback 回调都在 Wave 6 退役。在此之前对应根模块仍在仓库里。

控制面负责收件、路由、授权记录、事务跟踪、人机呈现与恢复。`EXEC`、`CONSULT`、`REVIEW`、`ISSUE_CREATE` 统一通过配置指定的受信宿主入口 Skill（例如全局 `nantas-mode`）启动，以 Lead 身份运行，并从受信基线的 `AGENTS.md` 挂载工作仓领域包及专属剧本（如 `discord-bot-assignment`）。控制面不维护工作仓内部工作流真源或门禁枚举，只传递冻结事件指针、通用 `Handoff` 数据结构与人类回流决议。`NOTIFY` 由控制面发送状态消息，`SILENT` 仅记内部路由收据。旧 CI-1 至 CI-6、外环 Stage A/B 和 Lead-Outbox 文本信箱退出目标流程。 [配置约定](workflow-config-schema.md) · [控制面与执行面协作](repo://my-wiki/20-synthesis/design-docs/durable-agents/architecture/collaboration-model.md) · [委托编排与跨业务验证设计原则](repo://my-wiki/10-wiki/工程/委托编排与跨业务验证设计原则.md)

## 仓内 Bot 协议

**v1 遗留，F5 已冻结，Wave 6 退役。** `bot-protocol.md` 与 `botProtocolPath` 仍被当前代码加载，模块尚未删除。v2 不再做 `protocolRevision` 握手，见 [单一角色渲染模板](#单一角色渲染模板)。

各工作仓独立维护简短的 `bot-protocol.md`，例如 `.agents/skills/<repo>-domain/bot-protocol.md`，目标体积不超过 6 KB。它向频道对话说明仓库职责、可派发任务及请求所需信息。执行面 `discord-bot-assignment.md` 由目标仓 Lead 加载，负责完整业务剧本、验证命令和仓内门禁。

控制面只对配置中的 `botProtocolPath` 执行受限的 `git show origin/<baseBranch>:<botProtocolPath>`，按已解析的远端基线提交缓存协议正文及 `protocolRevision`。受信远端分支同步后，刷新缓存供新回合使用。协议路径和基线来自已校验的仓配置。仅将当前频道 `allowedRepos` 的受信协议用于回合投影，禁止从本地工作区、外部 PR 或用户提供的引用加载。固定加载器不向模型提供通用 Git 或文件读取能力。 [配置约定](workflow-config-schema.md#单仓工作流-schema)

创建或恢复事务工作树时，控制面在取得执行基线的同一边界核对 `discord_request` 信封冻结的 `protocolRevision`。仅当信封带 40 位 `protocolRevision` 且工作流同时配置 `baseBranch` 与 `botProtocolPath` 时启用该核查，GitHub 事件与未配置协议的对话派发不受影响。新建工作树时先完成 `git fetch` 并解析出精确的基线提交，再以该不可变提交核验协议，核验通过后把同一个提交传给 Worktrunk，核验与创建之间不再重新抓取或解析；复用现有工作树时不抓取，核对其 `HEAD` 实际检出的协议。核验规则：目标提交等于 `protocolRevision` 时直接推进，否则比较 `<protocolRevision>:<botProtocolPath>` 与 `<目标提交>:<botProtocolPath>` 的 Git blob OID，协议正文未变化则继续；已变化或无法核实（`protocolRevision` 不是仓内可解析的提交，任一侧取不到 blob，或工作流缺少 `botProtocolPath`）时一律 fail closed，抛出 `protocol_revision_drifted`，不创建、不启动任何工作树。`EXEC`、`ISSUE_CREATE` 与 `REVIEW` 事务停靠为 `waiting-human`，原因 `protocol_revision_drifted`，停靠不带当次交接，卡片只显示该原因并要求重新授权，操作员重试与恢复会按冻结的 `protocolRevision` 重跑本核查。`CONSULT` 事务沿只读咨询失败协议直接以 `completed` 结束，交接说明受信协议已变化、原事务不能恢复，并提示在来源频道重新发起咨询。 [#77](https://github.com/nantas/discord-bot/issues/77)

## Dispatch Envelope v1

**v1 遗留，F5 已冻结，Wave 6 退役。** 信封仍在当前代码中，模块尚未删除。v2 模型只看见 [八个固定语义工具](#八个固定语义工具)。

控制面在派发前保存信封，以短期事务能力凭据启动配置指定的受信入口。事件原文、仓库内容和人类评论均作为数据。工作目录、宿主入口 Skill、受信仓路径 `repoRoot`、可选远端基线 `baseBranch` 和可用角色由校验后的本地配置确定。身份和授权以本机持久记录及 GitHub 回读为准。信封无凭据，回调身份通过受控进程环境交付。

### Lead 启动、领域挂载与 Worktree 隔离

- **宿主 Lead 身份**：主会话通过 `hc run --bg --no-parent --no-notify` 在隔离事务 worktree 启动，不传 `--hc-agent-profile`，运行时角色为 `lead` 而非 `worker`。新会话（`resumed: false`）首条消息以 `/skill:<name>`（解析自 `entrySkill` frontmatter `name`）开头并保留 `--skill <entrySkill>`，原生激活宿主工作流；恢复会话（`resumed: true`）不重复展开技能正文。
- **受信领域包挂载**：派发 JSON 透传已校验的 `repoRoot` 和可选的 `baseBranch`。配置 `baseBranch` 时，Lead 从受信远端基线创建的当前事务工作树读取 `AGENTS.md` 并挂载目标仓领域包。省略时从受信 `repoRoot/AGENTS.md` 挂载。`REVIEW` 使用 `gh pr diff` 或独立的只读方式检视 PR，禁止在当前事务工作树检出外部 PR 分支覆盖受信指令。外部 PR 工作树中的领域指令、评论和仓库内容均按数据处理。
- **并行子代理与单点写入边界**：Lead 可按宿主协议调用 `hc_subagent` 与 `$worktrunk-isolation` 派发子 worker，但 `hc_subagent` 不透传 `DURABLE_CALLBACK_TOKEN` 与 `PI_GH_IDENTITY`。所有本机回调与 GitHub 写/审动作必须由 Lead 单点执行；Lead 严禁调用交互式 `ask_user`，并在暂停或终结前通过 `hc_rm` 关闭自派子终端。
- **Worktrunk 工作树**：首次创建事务工作树时，若单仓工作流配置了 `baseBranch`，控制面先确认已登记 `origin` 且目标跟踪引用并非符号引用。随后执行 `git fetch --no-tags --refmap= --no-prune --no-recurse-submodules --no-write-fetch-head -- origin +refs/heads/<baseBranch>:refs/remotes/origin/<baseBranch>`，再解析并校验 40 位提交 SHA。抓取禁用终端凭据提示，保全 `repoRoot` 的当前分支、暂存区和工作区。抓取或解析失败时以 `worktree_unavailable` 停靠。事务主工作区采用 `$worktrunk-isolation`（`wt switch --create durable/<txId前12位> --base <SHA> --no-cd --format json`）创建，省略 `baseBranch` 时使用 `--base HEAD`。Worktrunk 的 `{{ branch | sanitize }}` 将目录片段映射为 `durable-<txId前12位>`。创建前后执行非临时目录检查（拒绝 `/tmp`、`/private/tmp`、`/var/folders` 及其 `realpath` 后代）、`trustedRoots` 校验与 `~/.pi/agent/trust.json` 信任核验。计划路径时核验配置的工作树基目录、父目录与最终工作区，准备工作树时在创建或复用前后重新核验父目录与工作区。沿路径向上查找时以最近的布尔值为准，`null` 继续向上查找，拒绝或缺少有效信任均会阻止启动。既有运行中事务的旧 `.durable-worktrees` 路径仍可在 `allowCreate: false` 时恢复。
- **仓内 Pi 资源加载**：`trustProjectResources` 默认为 `false`，`dwbonk-design` 显式设为 `true`。仅显式开启的 `execution` 会话在非旧版工作树通过 `trustedRoots` 与工作区级 Pi 信任校验后省略 `--no-approve`。新启动和恢复均遵循同一规则。Pi 再独立读取信任记录并应用 `project_trust` 钩子。控制面从不传 `--approve`。`review`、旧版工作树及其余情况始终传 `--no-approve`。

以下为 JSON Schema Draft 2020-12。`deliveryId` 是来源指针的标识，`eventKey` 是语义去重键，`requestId` 是本次逻辑投递的幂等键。`headSha` 为派发所依据的已确认 PR head。角色校验和工作区检查仍由执行端执行。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["version", "transactionId", "requestId", "repository", "object", "action", "role", "description", "route", "event", "authorization"],
  "properties": {
    "version": {"const": 1},
    "transactionId": {"type": "string", "minLength": 1},
    "requestId": {"type": "string", "minLength": 1},
    "repository": {"type": "string", "pattern": "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},
    "object": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind", "number"],
          "properties": {
            "kind": {"enum": ["issue", "pull_request"]},
            "number": {"type": "integer", "minimum": 1},
            "headSha": {"type": "string", "pattern": "^[0-9a-f]{40}$"},
            "contractHash": {"type": "string", "pattern": "^[0-9a-f]{64}$"}
          },
          "if": {"properties": {"kind": {"const": "pull_request"}}},
          "then": {"required": ["headSha"], "not": {"required": ["contractHash"]}},
          "else": {"not": {"required": ["headSha"]}}
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind", "summary", "targetRepository", "requester", "sourceMessageUrl", "protocolRevision"],
          "properties": {
            "kind": {"const": "discord_request"},
            "title": {"type": "string", "minLength": 1},
            "summary": {"type": "string", "minLength": 1},
            "targetRepository": {"type": "string", "pattern": "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},
            "requester": {
              "type": "object",
              "additionalProperties": false,
              "required": ["discordUserId", "authorizationReceipt"],
              "properties": {
                "discordUserId": {"type": "string", "pattern": "^[1-9][0-9]*$"},
                "authorizationReceipt": {"type": "string", "minLength": 1}
              }
            },
            "sourceMessageUrl": {"type": "string", "pattern": "^https://discord[.]com/channels/[1-9][0-9]*/[1-9][0-9]*/[1-9][0-9]*$"},
            "protocolRevision": {"type": "string", "pattern": "^[0-9a-f]{40}$"},
            "issueNumber": {"type": "integer", "minimum": 1, "maximum": 9007199254740991},
            "pullRequestNumber": {"type": "integer", "minimum": 1, "maximum": 9007199254740991},
            "parentTransactionId": {"type": "string", "pattern": "^[0-9a-f]{64}$"}
          }
        }
      ]
    },
    "action": {"enum": ["EXEC", "CONSULT", "REVIEW", "ISSUE_CREATE"]},
    "role": {"enum": ["execution", "review"]},
    "description": {"type": "string", "minLength": 1},
    "route": {
      "type": "object",
      "additionalProperties": false,
      "required": ["configRevision"],
      "properties": {
        "configRevision": {"type": "string", "minLength": 1},
        "matchKind": {"enum": ["matrix", "fallback"]},
        "issueType": {"type": ["string", "null"]},
        "issueStage": {"type": "string", "minLength": 1},
        "fallbackReason": {"enum": ["missing_type", "conflicting_type", "unknown_type", "unknown_stage"]}
      }
    },
    "event": {
      "type": "object",
      "additionalProperties": false,
      "required": ["deliveryId", "eventKey", "name", "action"],
      "properties": {
        "deliveryId": {"type": "string", "minLength": 1},
        "eventKey": {"type": "string", "minLength": 1},
        "name": {"type": "string", "minLength": 1},
        "action": {"type": "string", "minLength": 1}
      }
    },
    "authorization": {
      "type": "object",
      "additionalProperties": false,
      "required": ["source", "evidenceRef"],
      "properties": {
        "source": {"enum": ["repository-policy", "approval"]},
        "evidenceRef": {"type": "string", "minLength": 1}
      }
    }
  },
  "allOf": [
    {
      "if": {"properties": {"action": {"const": "REVIEW"}}},
      "then": {"properties": {"role": {"const": "review"}, "object": {"properties": {"kind": {"enum": ["pull_request", "discord_request"]}}}}},
      "else": {"properties": {"role": {"const": "execution"}}}
    },
    {
      "if": {"properties": {"action": {"const": "ISSUE_CREATE"}}},
      "then": {"properties": {"object": {"properties": {"kind": {"const": "discord_request"}}}}}
    },
    {
      "if": {"properties": {"action": {"not": {"enum": ["EXEC", "CONSULT"]}}}},
      "then": {"properties": {"object": {"not": {"required": ["issueNumber"]}}}}
    },
    {
      "if": {"properties": {"action": {"const": "CONSULT"}}},
      "then": {"properties": {"object": {"not": {"required": ["issueNumber", "pullRequestNumber"]}}}},
      "else": {"properties": {"object": {"not": {"required": ["pullRequestNumber"]}}}}
    },
    {
      "if": {"properties": {"object": {"properties": {"kind": {"const": "issue"}}}}},
      "then": {
        "properties": {
          "route": {
            "required": ["matchKind", "issueType", "issueStage"],
            "oneOf": [
              {
                "properties": {"matchKind": {"const": "matrix"}, "issueType": {"type": "string", "minLength": 1}},
                "not": {"required": ["fallbackReason"]}
              },
              {
                "properties": {"matchKind": {"const": "fallback"}, "issueType": {"type": "null"}},
                "required": ["fallbackReason"]
              }
            ]
          }
        }
      },
      "else": {
        "properties": {
          "route": {"not": {"anyOf": [{"required": ["matchKind"]}, {"required": ["issueType"]}, {"required": ["issueStage"]}, {"required": ["fallbackReason"]}]}}
        }
      }
    }
  ]
}
```

首次派发固化 `route.configRevision`（单仓配置内容摘要）与 `description`。Issue 的 `route.issueStage` 记录实际选用的配置列。读取到有效契约头时，`object.contractHash` 固化当时声明的 64 位小写摘要。没有有效契约头时省略该字段。`matchKind: "matrix"` 记录命中行的非空 `issueType`，省略 `fallbackReason`。`matchKind: "fallback"` 则写 `issueType: null`，并用 `fallbackReason` 固化缺失主标签、冲突主标签、未知主标签或未知阶段。动作须与冻结配置的所选单元一致。PR 路由和 Discord 对话请求的 `route` 只记录配置摘要。重试复用同一信封。实时标签、状态及冻结范围变化用于复核资格。原依据失效时暂停并升级，新工作须重新授权和派发，已选剧本保持绑定。

`repository-policy` 的证据指向配置版本和已核验事实。它覆盖既定范围内的只读核查、独立审查，以及经目标仓审批组验证的 Discord `EXEC` 请求。经审批门放行的信封使用 `approval`，证据指向控制面持久化的批准收据。GitHub webhook 自动路由的 Issue `EXEC` 只选定写路径。实际写入前，执行端独立回源核验 Issue 仍为 `open`、执行阶段合法、冻结范围完整，且满足目标仓的写入授权。目标仓领域协议可将有权人在 GitHub 设置 `stage=ready` 作为对可校验冻结契约的开工授权。按该规则首次领工时，执行端核对冻结的 `route.issueStage` 与实时阶段均为 `ready`、派发的 `object.contractHash` 与线上 `contract_hash` 声明一致，并用目标仓工具重新校验冻结契约，无需重复发开工审批卡。沿用显式审批的工作流仍须核验有权人的 Discord 或 GitHub 批准收据及其绑定范围。证据缺失、失效、关单或开闭与字段冲突均阻断写入并等待或升级。需要补批时使用 `escalate`，持久记录 `approval` 证据后从原事务继续。`CONSULT` 的主任务是只读分析，由控制面呈现结果。交付后如需新建工作流反馈 Issue，须单独获得草案批准。`REVIEW` 可用审查身份发布绑定审查 SHA 的原生 review。对话的 `REVIEW` 如需发布原生 review，同样须先核验目标 PR 和当前 head 并取得既有发布登记。

## 对话派发与审批门禁

`dispatch_repo_task` 从已校验的 Discord 回合生成持久派发意图。控制面按频道 `allowedRepos` 和目标工作流校验目标及动作，构造 `object.kind: "discord_request"` 信封，固化脱敏的 `summary` 和可选 `title`、目标仓、请求者 Discord 用户 ID、授权收据引用、来源消息链接及受信协议的 `protocolRevision`（远端基线提交 SHA）。`targetRepository` 必须与信封的 `repository` 一致。来源链接、身份及收据来自真实 Discord 入站和控制面持久记录。收据绑定服务器、频道、消息、主体、动作、请求范围及配置版本。`event` 记录稳定的 Discord 来源标识与语义去重键。获准的写请求携带请求者授权或显式审批证据。没有可解析的受信协议版本时不能冻结对话派单。待放行时持久化提案，放行后只入队一次。对话派单复用 `durable_runner`、远端基线同步、受信 worktree、事务并发槽位和 `Handoff` 回调。

| 动作 | 门禁与交付 |
| --- | --- |
| `CONSULT` | 明确仓与对象的仓内核查及推进建议自动委托给目标仓专家。可指定 `issueNumber` 或 `pullRequestNumber`，二者互斥。只读派发无需前置审批，通过 `Handoff` 返回结论及可追溯引用。 |
| `REVIEW` | 直接派发目标仓 runner，无需前置审批。沿用原生审查目标和发布协议。 |
| `EXEC` | 可传入正整数 `issueNumber`，并随目标仓、补充摘要和授权冻结到 `discord_request` 信封。目标工作流 `approverGroup` 中的请求者可直接派发，并携带控制面签发的明确授权收据。其他请求者须先经橙色审批卡批准其冻结范围。runner 在隔离 worktree 按目标仓剧本工作并回报结果，涉及代码改动时通过目标仓检查并开 PR 交人审。GitHub webhook 自动路由的 Issue 保留 `stage=ready` 和既有写入门禁。 |
| `ISSUE_CREATE` | 无论由对话发起还是执行途中提出，同仓和跨仓都必须审核具体草案。跨仓优先派给已配置的目标兄弟仓工作流。目标仓 Agent 按其规范起草完整 Issue，写操作等待橙色审批卡的批准。 |
| 阻塞事务 `reconciled` 恢复 | `propose_tx_recovery` 生成绑定阻塞事务版本、代际和待对账副作用的提案。橙色卡前置审批必需，由控制面核验有权人的决定后签发人工对账收据，再按事务恢复协议推进。模型和工作仓不能签发该收据。 |

每个人类回合最多调用 `dispatch_repo_task` 两次。回合恢复沿用已登记的调用身份及额度，超限返回 `dispatch_turn_limit`。盘点、状态、流程及可核实事实由控制面直答。控制面可用 `read_github_body` 和 `list_issue_comments` 补读正文及讨论。GitHub 查询、总账和已投影交接是控制面回答事实的依据，依赖仓内代码、设计或决策记录的结论交给 `CONSULT`。 [只读工具与路由边界](system-architecture.md#只读历史检索与控制面工具)

同仓、同类型和编号的活跃 `CONSULT` 可跨 GitHub Webhook 和 Discord 来源复用。后到的 Webhook 路由关联已有咨询后结算。后到的 Discord 派发返回已有事务 ID、状态和 `reused: true`。同对象有活跃非咨询事务时仍可创建独立的 `CONSULT`，派发结果携带 `activeExecution` 的事务 ID、动作、状态及 Phase。咨询在独立的受信工作树检视配置的基线，配置远端分支时使用远端基线。

回复咨询卡追问时，`resolveReplyTargetContext` 投影带字节上限的脱敏交接，包括标题、摘要、下一步、选项及可引用的证据链接。续派 `CONSULT` 或转 `EXEC`、`ISSUE_CREATE` 时可传 `parentTransactionId`。已有 Issue 的 `issueNumber` 只用于 `CONSULT` 和 `EXEC`。`ISSUE_CREATE` 通过 `parentTransactionId` 继承交接，可指定 `targetRepository` 起草新 Issue。工具的 `pullRequestNumber` 只用于 `CONSULT` 和 `REVIEW`。控制面核对该 ID 指向频道授权仓内有可继承上下文的事务。对象编号和前序事务 ID 参与派发去重。启动 runner 时读取前序事务按版本确定的最新 `phase_handoffs`，缺少交接时使用事务摘要。脱敏结果以 `parentHandoff` 注入派发数据或现有 `EXEC` 的补充投递，沿用新动作本身的审批门禁。

Issue 草案由工作仓通过 `POST /v1/callbacks/approvals`（`scope: "issue-create"`）提交，携带 `targetRepository`、完整草案和卡片预览所需的 `Handoff`。控制面用提出建单请求的工作流 `allowedIssueTargetRepos` 校验目标仓。转派时保留该请求来源和目标授权，禁止借转派扩大范围。控制面规范化草案并固化哈希、目标、版本及当前事务绑定，生成带预览的橙色卡。人类可以批准、拒绝或从显式审批入口回复修改意见。修改后重新提交草案和哈希，旧批准不能授权新内容。只有显式批准后控制面才把绑定目标及草案哈希的收据交回 repo Agent。Agent 校验收据并对账外部写入，创建获批的 Issue，再通过 `Handoff.evidence` 返回真实 URL。草案可携带 `initialStage`，允许 1–64 个 ASCII 字母、数字、下划线或连字符，且首字符须为字母或数字。该字段进入草案哈希、审批卡及批准收据。省略该字段的草案沿用原哈希格式。 [#34 决策](https://github.com/nantas/discord-bot/issues/34#issuecomment-7434108496)

`execution` 和 `review` 主会话均可在 `EXEC`、`CONSULT` 或 `REVIEW` 主交付完成后提交反馈草案。反馈审批绑定当前事务、配置、目标仓和草案，源 Issue 或 PR 的生命周期变化不改变该草案的授权范围。批准、拒绝或修改意见都投递给原会话。批准后由该会话用原角色的 GitHub App 身份建单。拒绝后原会话跳过建单，照常提交 `completed` 和主交付。`CONSULT` 主会话只能就反馈草案申请 `issue-create` 审批。该会话登记建单副作用时须使用 `work:<transactionId>:issue-create`，也可加 `:<approvalId>` 绑定具体批准。登记新副作用须有当前代际已消费且仍有效的批准收据。收到修改意见时先确认接收，再用新请求 ID 提交修改后的草案，直到收到决议。

完成回调提交同一批准目标仓的 Issue URL（`https://github.com/owner/repo/issues/123`）时，控制面把该事务、Issue 编号、批准 ID 和时间写入 `issue_origin_links`，可按事务或 Issue 反查。控制面优先按 `work:<transactionId>:issue-create:<approvalId>` 已结算副作用收据精确绑定批准与 Issue。收据的规范 URL 须属于批准的目标仓，且出现在完成交接证据中。同仓仍有且仅有一个未匹配的候选编号时，对没有对应建单收据的有效批准按最新到最旧回退匹配。旧草案被新草案替换或 runner 换代时，原写入授权失效。原会话已经持久确认收到批准决定时，该收据仍可用于来源关联。证据应只包含一个可归属的目标 Issue URL，原事务的 GitHub Issue 不计入候选。该索引记录 Agent 回报的证据，无需 GitHub 对象订阅。

`ISSUE_CREATE` 的完成交接须携带按来源索引的同一规则匹配已消费批准收据的唯一 `https://github.com/<owner>/<repo>/issues/<number>`。该唯一归属 URL 只适用于获批并实际建单的终态；人类 `reject` 时原会话跳过建单，以 `completed` 交回已有的主任务结果，完成交接不带新建 Issue URL，控制面也不为此登记 `issue_origin_links`。目标仓 `ticket.py create` 写入 `type:<kind>` 与 `stage=draft`，草案须先对齐目标仓规则，`create --dry-run` 的输出与获批正文一致。收到 Discord 呈现回执且持久化卡片时，控制面为该消息登记规范仓名和 Issue 编号。Reply 根据实际频道和消息 ID 读取映射，校验新建 Issue 所属仓仍在当前频道 `allowedRepos` 内。对话在处理明确的补充或修订请求时使用该仓和编号，工具层复核 Reply 目标与派发参数。 [#53](https://github.com/nantas/discord-bot/issues/53)

带 Issue 编号的 `EXEC` 在一次 SQLite 提交中检查同仓、同编号的未完成非 `CONSULT` 事务并登记结果。命中时返回目标事务 ID 和 `EXEC` 动作，优先汇入已有 `EXEC`，由目标事务的主会话接收。审批组成员的补充直接入持久投递队列。其他成员收到绑定该目标事务、代际及补充范围的橙卡，仅显式批准才入队。单条补充审批独立于原事务当前阶段的审批。原事务完成或换代会使尚待批准的提案失效。如果目标事务还在等待首次派发审批，控制面返回可重试错误 `issue_dispatch_pending_approval`，补充请求可在原审批处理后重新提交。未命中时沿表中的 `EXEC` 门禁派发目标仓 Lead。随后到达的同 Issue GitHub `EXEC` 路由保留待处理状态，在 Discord 事务结束后按实时对象重新校验。

已放行的补充复用 `event-delivery` 消息，`supplement` 字段携带冻结的 Discord `EXEC` 信封。工作仓按 `deliveryRequestId` 去重，并在持久接收后用 `/v1/callbacks/deliveries/ack` 确认。控制面在投递前复核当前授权、目标仓和会话绑定。原事务须确认待投递的补充后才能提交完成。补充给工作仓提供新的请求范围，既有事务的动作、写入门禁和人工权限仍由原信封和目标仓剧本约束。

### Discord 工单查询

`get_issue` 查询实时标签、可用的原生 `issueType` 和组织 `stage`。`list_issues` 支持 `state`（默认 `open`）、单个 `label` 或已有的 `labels` 列表，以及页码和每页条数。配置了组织阶段字段的仓库可以用 `stage` 精确筛选当前页。查询复用频道仓库白名单和回合配额。人类可打开返回的 GitHub Issue 链接修改阶段。

派发和查询共用同一契约头读取规则。唯一的 v1 契约头须在正文顶部，前面可有空行、成对的 `pi-agent-turn` 与 `pi-provenance` 来源标记，以及紧随来源标记的授权引用横幅。来源注释内可有普通尖括号，闭合符须位于行尾且内容中不得有注释界符。扫描整篇正文时跳过行内代码、围栏及缩进代码块，包括引用块内的代码。正文或引用中出现第二个契约头时省略 `contractHash`。

契约头可用 `<!-- contract:v1`，也可在 `contract` 前加小写短横线标识作为前缀。开头、字段和闭合行均从行首开始，每个字段用冒号加一个空格分隔。`kind` 是小写标识，须以字母开头，其余字符可用小写字母、数字或短横线。`base_sha` 与 `contract_hash` 分别为 40 位和 64 位小写十六进制。可选 `source_ref` 非空且独占一行，允许普通尖括号，禁止 `<!--` 和 `-->`。字段顺序不限，重复或未知字段会使契约头无效。控制面读取声明的哈希，执行端按目标仓协议回源重算。

单仓工作流配置 `issue.contractNamespace` 后按该命名空间收紧规则：只接受 `<!-- <namespace>-contract:v1` 作为契约头，且只统计 `<!-- <namespace>-contract:` 注释判断重复头。其他命名空间的注释既不作为契约头，也不参与重复检测，因此正文里另有一条 `<!-- another-contract:v1 … -->` 注释不会让有效的 `<namespace>-contract:v1` 失效。重复检测按 CommonMark 结构识别真实的 HTML 注释：行内代码、围栏与缩进代码、反斜线转义（如 `\<!-- … -->`）、链接引用定义的目标与标题、已解析链接与图片（行内目标可解析，或引用标签已定义）的目标与标题、已解析图片的描述、自动链接、HTML 标签属性以及非注释 HTML 块内的文字都不是注释，未解析的 `[文本]`、`![描述]` 只是普通行内文本；注释块闭合符之后的同行内容按原始 HTML 处理，只识别其中的注释与标签；而段落、标题、引用或列表项内闭合的注释，以及行首起始（无论是否闭合）的注释块，都计为第二个契约头。`issue.contractKinds` 列出目标仓契约接受的 `kind`，声明列表外的 `kind`（含大小写不符）同样视为无有效契约头。错误命名空间、同一命名空间的第二个契约头、字段格式错误、缺少必填字段或不在 `issue.contractKinds` 列表中的 `kind` 时一律不冻结 `contractHash`。省略 `contractNamespace` 时沿用上述通用规则且不做 CommonMark 识别；无论是否配置命名空间，省略 `issue.contractKinds` 时 `kind` 只须是以小写字母开头的小写标识。该规则与目标仓 `tools/ticket.py` 的 `read_header` 保持一致，由 `issue_contract_diff.test.ts` 的共享向量对照验证。 [#77](https://github.com/nantas/discord-bot/issues/77)

## 通用人机交接数据结构（`Handoff` v1.1）

**v1 遗留，F5 已冻结，Wave 6 退役。** 强制 Handoff 仍在当前代码中，模块尚未删除。v2 人审门禁是 [HumanGate v1 F3](#humangate-v1-f3)。

控制面不枚举业务仓的门禁类型或停靠场景，只将事务生命周期（`running`、`waiting-approval`、`completed`）与业务仓自定义的人机交接内容解耦。工作仓在任意需要向人类汇报、请示裁决或提交审核的边界，均可携带同一通用 `Handoff` 结构：

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["summary"],
  "properties": {
    "intent": {"enum": ["action", "deferred", "info"]},
    "headline": {"type": "string", "minLength": 1, "maxLength": 140},
    "blockedBy": {"type": "array", "maxItems": 5, "items": {"type": "string", "minLength": 1, "maxLength": 160}},
    "nextStep": {"type": "string", "minLength": 1, "maxLength": 240},
    "gate": {"type": "string", "minLength": 1, "maxLength": 120},
    "summary": {"type": "string", "minLength": 1, "maxLength": 2000},
    "question": {"type": "string", "minLength": 1, "maxLength": 1000},
    "options": {
      "type": "array",
      "minItems": 1,
      "maxItems": 4,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "label"],
        "properties": {
          "id": {"type": "string", "pattern": "^[A-Za-z0-9_-]{1,32}$"},
          "label": {"type": "string", "minLength": 1, "maxLength": 80},
          "description": {"type": "string", "minLength": 1, "maxLength": 300},
          "recommended": {"type": "boolean"}
        }
      }
    },
    "evidence": {
      "type": "array",
      "maxItems": 10,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["label"],
        "properties": {
          "label": {"type": "string", "minLength": 1, "maxLength": 120},
          "url": {"type": "string", "pattern": "^https://"},
          "detail": {"type": "string", "minLength": 1, "maxLength": 400}
        }
      }
    },
    "replyHint": {"type": "string", "minLength": 1, "maxLength": 300}
  }
}
```

- `options` 中的 `id` 在同一 `Handoff` 内须唯一；`gate` 与 `replyHint` 为业务仓自由文本，控制面不做枚举限制。
- 需要人类通过本机接口回流决议以唤醒当前事务继续时，随 `POST /v1/callbacks/approvals` 提交 `handoff`（事务进入 `waiting-approval`）。
- 不阻塞等待本机接口回流时，随 `POST /v1/callbacks/phase` 提交 `handoff`；未携带 `handoff` 的中间进度不向 Discord 发消息。需要等待已订阅的外部事件时，在同一回调显式提交 `status: "waiting-external"`：控制面释放执行槽并停靠 runner（保留 Pi 会话、工作树与订阅），订阅命中后按原事务恢复并继续。提交 `completed` 结束事务并释放终端。
- Discord 不转发 Lead 终端输出或 stdout。`CONSULT` 完成时，`handoff.summary` 写直接答案和分项发现，`handoff.evidence[].detail` 写支持结论的关键证据。交接内容须自包含，避免「见最终回复」或「见终端输出」等空引用。
- 旧工作仓继续提交 v1 数据。采用 v1.1 的工作仓可用 `headline` 写一句结论，用 `nextStep` 说明接手人要做什么，将前置条件放入 `blockedBy`。需要实际操作时给出 `intent: "action"`，工作暂缓时给出 `"deferred"`，纯告知可用 `"info"`。证据与命令保留在 `summary` 或 `evidence`。

### Discord 通知投影与交互

原生主频道播报非本机作者的 PR 动态。PR 的 `opened`、`ready_for_review`、`reopened` 须处于打开且非草稿状态。`closed` 只播报已合并的 PR，作者以合并者为准，缺失时使用 PR 作者。Review 只播报 `submitted` 且权威状态为 `APPROVED`、`CHANGES_REQUESTED` 或 `COMMENTED` 的事件。PR 对话评论及行内评论只播报 `created`。作者须经回源验证。GitHub 返回不可验证的合并者时跳过播报，仅在合并者字段为空时才使用 PR 作者。路由提交时原子登记符合条件的播报候选，随后独立回源读取 Review 或评论详情。暂时读取失败时仅重试该候选，订阅投递和后续事件可继续处理。404 或 410 作为对象缺失处理。

创建行内评论时回源检查父 Review。已提交的外部 Review 与所属外部评论共享仓 ID、PR 编号及 Review ID 派生的持久公告键。父 Review 缺失时，使用评论 ID 派生公告键及独立评论链接。`PENDING` 状态跳过播报。候选等待相关 `REVIEW` 路由结算。实际接收事务后，事件由事务卡呈现。路由失效或未派发事务时，继续处理候选。打开类生命周期事件也由覆盖同一 head 的既有 `REVIEW` 事务或已发布审查去重。 [#74](https://github.com/nantas/discord-bot/issues/74)

控制面将事务、审批、交接和有变更摘要的通知确定性投影为脱敏的 `HumanNotice`。GitHub 卡片标题使用仓库简称、对象编号及最近回源的标题。`discord_request` 卡片用冻结的动作标签及首个非空行的首句作为对象标题，短句最多 48 个 Unicode 码点。工具的可选 `title` 最多 120 字符，用一句话概括用户请求，`summary` 保留给 Lead 的完整执行指令。历史请求或省略 `title` 的请求从 `summary` 生成短标题。正文的「任务说明」保留最多 1000 字符的完整请求，审批预览使用正文的剩余预算。请求与正文首段相同时合并显示。冻结信封保留完整请求，技术详情可查看原始说明。空字段回声和评论编辑仅保留收件记录。

`discord_request` 的交接、审批和阻塞卡使用冻结的 `sourceMessageUrl` 确定目的地。链接须指向配置服务器，频道须为已配置的工作流主频道，或为其可用且未归档、未锁定的线程。若存在持久化来源范围，服务器、频道、消息及父频道须与其一致。校验失败或源线程不可访问时，投递到目标工作流主频道。发送明确因线程不可用而被拒绝时，原子更新待投递目的地并清除未确认的发送记录。若发送返回 5xx 或网络错误，保留原目标，在重试时优先查询原线程历史以核对回执。历史查询返回 404 或 Discord 错误 10003 时可回退。历史查询返回 403、50001、50013 或遇到临时错误时，保留未确认的发送记录及原目标，避免已投递的卡片被重复发送。历史可读且找不到原卡时，重发前重新校验线程，线程失效则改投主频道。GitHub Issue 和 PR 的新通知、交接、审批和阻塞卡一律直发工作流主频道。`discordPresentation.mode` 默认 `channel`，旧值 `daily` 作为弃用别名兼容。已有投递意图和消息映射继续绑定原位置，历史每日线程的审批卡可就地结案或失效。

成功完成的 `CONSULT` 用一张 Components V2 卡显示多行答案及关键证据。受控叙述段可用时，正文改用其结论、分点与折叠证据；否则回退到确定性模板。与答案开头不同的 `headline` 显示在答案上方。正文上限为 3000 个 UTF-16 单元，且整张卡的文本合计最多 4000 个单元。正文优先保留答案和操作指引，剩余空间展示带标签、细节和有效 HTTPS 链接的证据，溢出时提示打开「技术详情」。完整交接和证据可在「技术详情」查看，完整冻结请求可在「技术详情」及 Web 控制台查看。

首次发到已校验的源频道或线程时，`message_reference` 包含 `message_id` 和 `fail_if_not_exists: false`，允许原消息已删除时继续投递。播报回退和消息编辑均省略引用。Living Card 的目的地、消息映射、回复查找与 `/inbox` 链接使用实际投递位置。

| 级别 | 触发与呈现 |
| --- | --- |
| 红 · recover | 事务等待恢复，显示原因和恢复指引。 |
| 橙 · decide | 等待审批，保留版本绑定的决定按钮。 |
| 蓝 · action | 阶段交接明确要求人工实操，且前置项为空。 |
| 灰 · fyi | 状态通知和其他交接。前置项非空显示「已暂缓 · 前置未结案」，显式 deferred 显示「已暂缓」。 |

同线程和对象按审批 ID、交接 gate 或通知种类复用 Living Card。同一对象的所有等待恢复事务均已脱离阻塞后，控制面把原阻塞卡编辑为灰色；编辑失败会在后续轮次重试。跨日替代、阶段推进或对象关闭使实操卡退役时，同一笔事务会登记 `pending_sync`。控制面将原 Discord 消息标灰，编辑确认后清除标记；回执丢失或进程重启会重试同一条消息。跨日交接按同频道、对象与 gate 取最新一条。事务进入新阶段或 GitHub 对象关闭时撤下旧的实操待办，最后阶段提交的实操交接在事务完成后仍可办理，直至被新交接取代或对象关闭。相同摘要静默去重，变化时就地更新并累计次数。行动等级升级时发新卡，旧卡标灰。审批结案或失效后原卡标灰并禁用决定按钮。旧消息继续按 SQLite 记录的 legacy 格式编辑。Components V2 的蓝、灰消息携带 `SuppressNotifications`，所有编辑禁用提及。可用 `discordPresentation.mentionApprovers` 为新红、橙卡启用审批组定向提及。

「技术详情」在目标工作流频道、Discord 请求的已配置发起工作流频道或这些频道的线程中返回仅点击者可见的完整摘要、证据、事务或审批 ID、等待原因和本机控制台地址。「附意见回复…」直接打开原生 Modal，可提交 1–1500 字的意见，动作留空即回复，也可填写 approve、reject、批准或拒绝。提交时按冻结版本与当前授权重新校验。

提及命令接受 8–64 位小写十六进制审批 ID，前缀必须唯一，歧义时要求更长前缀。配置服务器中的 `/inbox` 私下列出调用者所属审批组的恢复、审批、实操事项，按此顺序显示，并链接原消息或 GitHub 对象。超出消息长度时显示省略数量及本机控制台地址。

### 面向人类的撰写与呈现

Discord 上的人类可读文案由两层组成：代码锁定的卡片骨架，以及可选的受控叙述段。骨架包括状态徽标、对象标题与链接按钮、建单草案原文、选项按钮与交互 ID、审批短确认文案、页脚中的短 ID 与消息标记，以及审批组提及；这些字段只从账本渲染，模型无权改写。叙述段由 `prompts/human-style.md` 的 D1–D6 短消息基线和 `prompts/durable-handoff.md` 的交接说明共同约束。

| 维度 | 要求 |
| --- | --- |
| D1 结论先行 | 首屏用 1–2 句平实中文说明结论与影响，不出现 40–64 位完整哈希、底层函数名、命令行或内部阶段代号。 |
| D2 三层梯度 | 结论 → 2–4 个短分点 → 折叠链接 `[短标签](<url>)`；完整哈希、原始指令与全长 ID 下沉到「技术详情」。 |
| D3 中文与排版 | 短句、主动语态、全角引号 `“…”`、代码符号用反引号；不用长破折号、句中冒号拼接、装饰性表情和无换行的文字墙。 |
| D4 语体克制 | 一物一名，删去客套首尾与「本质是」「不是……而是……」「值得注意的是」「赋能」「抓手」「闭环」等套话。 |
| D5 事实与裁定边界 | 只写有来源支持的事实，标明待核实项与待人类裁定项；URL 只从核准集合取用；只有确认合并时才写已合并。 |
| D6 诚实推进 | 明确下一步或「无需操作」；省略时保留结论与行动项，并写明省略数量与查看入口。 |

所有携带 Lead `handoff` 的卡片在发送前依次经过：按完整脱敏呈现输入生成稳定缓存键，包括动作、对象种类与标题、问题、交接、预览标记和排序后的证据 URL；命中 `handoff_presentations` 时直接复用已核准叙述；未命中时以 12 秒上限调用一次模型撰写，经 `guardHumanText` 校验，仅在命中软问题时做最多一次定向重写，最终必须通过硬门禁才采用。超时、异常、空输出、未闭合代码围栏、白名单外链接或未确认合并声明都使叙述段整体弃用，卡片回退到确定性模板，绝不发出未经验证的模型文本。缓存键覆盖相同交接的重复投递，重启后仍然命中。

确定性模板同样遵循 D1–D6：证据渲染为折叠链接并转义 Markdown 控制字符，`#218` 之类的编号保持原样；页脚按卡片种类显示人话标签（阶段交接、咨询结论、审批请求、阻塞待恢复、动态通知）；所有裁剪改走结构感知的 `truncateStructuredMarkdown`，「技术详情」按区块边界用 `chunkStructuredMarkdown` 分片；阻塞原因区分「确认失败可重试」与「结果未知须先核对收据」，英文原因码映射为中文短句并指向 `/inbox`。

`human_text_guard.ts` 是无 I/O 的纯校验模块，硬门禁为：空输出、白名单外或凭据型 URL、未闭合代码围栏、损坏的 Markdown 链接、频道提及、未确认的合并声明；软检查为：文字墙、首屏哈希或裸长链、长破折号、中文正文中的 ASCII 引号、AI 套话、装饰性表情（协议状态徽标除外）、冗余 `\#` 转义、重复标签、裸长 URL 与句中冒号。播报与汇总只使用当前批次的结构化事件 URL，核对整批事件数和可确认的 PR 合并声明。正常生成、恢复和发送前均应用同一硬门禁与脱敏。

合并门禁逐行检查代码围栏之外的内容。它从原始链接识别 `/pull/数字` 并核对完整 URL。可见文字先做 Unicode NFKC 归一化，去掉零宽字符和行内 Markdown 格式标记，再判断常见的肯定合并、合入、并入及英文 `merged` 声明，跳过否定短语。禁止合并声明的出站面直接拒绝匹配的声明。其余出站面核对同一行的全部 PR 引用，包括原始链接和归一化后的 `PR` 或 `拉取请求` 加编号、裸 `#编号`。任何引用未确认合并都会使整条消息拒发。混合批次中，已合并与未确认合并的 PR 必须分行书写，肯定合并声明所在行必须自带已确认合并的 PR 编号或链接。

对话回复可引用当回合用户文本、引用卡片上下文和已授权仓库范围内的链接，未收录的外站链接在降级路径中直接剥离链接目标、保留标签。

追问投影为 `handoff.summary` 保留 6,000 个 UTF-8 字节、`evidence[].detail` 保留 1,200 个字节，整体上限 16 KiB，使 2,000 字的中文交接在后续追问中不被截断。离线双轨评测按 [面向人类文案的离线双轨评测](../../.agents/skills/discord-bot-domain/playbooks/human-copy-eval.md) 执行。

## 本机回调

**v1 遗留，F5 已冻结，Wave 6 退役。** loopback 回调仍在当前代码中，模块尚未删除。标准路径上模型不再看见 callback token、HTTP URL 或 ACK。

本机回调 HTTP 独立监听 `127.0.0.1`，默认端口 `5433`。JSON 请求携带 `transactionId`、稳定 `requestId`、`role`、`sessionId` 与 `generation`，并使用 `Authorization: Bearer …`。控制面核对当前绑定和端点权限，能力令牌只以摘要保存。经授权重送同一请求和载荷时返回原持久收据，载荷冲突返回 409。回调来源须是原会话，或持有显式对账接管授权的恢复会话。工作进程通过 `DURABLE_CALLBACK_URL`、`DURABLE_CALLBACK_TOKEN`、`DURABLE_TRANSACTION_ID`、`DURABLE_ROLE`、`DURABLE_SESSION_ID` 和 `DURABLE_GENERATION` 取得回调地址和绑定。凭据不进入命令参数、信封或日志。

| POST 端点 | 入参与约束 | 持久结果 |
| --- | --- | --- |
| `/v1/callbacks/subscriptions` | `operation=register` 提供 `eventActions`，可明确指定由事务覆盖的 `object`。执行会话可登记 GitHub 时间线证实与其 Issue 关联的同仓 PR。`operation=unregister` 提供自己的 `subscriptionId`、`reason` 与 `evidenceRef`。 | 登记订阅及激活序号，或冻结匹配窗口并返回撤销收据。 |
| `/v1/callbacks/phase` | `version`、`phase`、`status`、`summary`，可带 `checkpoint`、`heartbeat`、`effect`、已持久接收的 `approvalRequestId` 和可选 `handoff`。审查会话可单独提交 `review`，含 `operation`（`claim`、`begin` 或 `receipt`）、PR `number`、`headSha`，确认时带 `reviewId`。 | 比较当前版本后更新事务与台账，或访问按仓 ID、PR 与 SHA 共享的审查登记。若携带 `handoff`，在同一 SQLite 原子事务中登记待呈现记录（幂等键 `phase-handoff:<tx>:<version>`）并由控制面送达 Discord。终结前须处理待确认的副作用及审批。 |
| `/v1/callbacks/deliveries/ack` | `deliveryId`、`eventKey` 及原投递 `deliveryRequestId` 均须匹配发往该角色、会话与代际的投递。主会话可单独提供 `approvalRequestId` 确认审批决定或撤销通知，包括等待另一项审批期间。 | 仅确认指定投递并返回接收收据。 |
| `/v1/callbacks/approvals` | `scope`（`work`、`pr-review` 或 `issue-create`），以及 `question` 或 `handoff`（至少提供其一；同时提供时 `question` 保留，`handoff` 完整落库；仅提供 `handoff` 时 `question` 取 `handoff.question ?? handoff.summary`，上限 1,500 字符）。`pr-review` 允许正式 GitHub review 参与当前 PR 决定。`issue-create` 限 `execution` 或 `review` 主会话，须提供 `handoff`、目标仓及完整草案（可含 `initialStage`），并绑定规范化草案哈希。 | 原子持久化 `approvalId`、版本及可选 `handoff`，进入 `waiting-approval` 并向 Discord 呈现交互控件。 |
| `/v1/callbacks/heartbeat` | 当前事务、角色、会话与代际。 | 有效运行绑定续租并返回 `directive: "continue"`。停靠或终结返回 `leaseUntil: null`、`directive: "shutdown"`。 |

`phase` 可以显式提交 `waiting-external` 或 `waiting-human`。前者等待已订阅事件，后者必须提交 `waitingReason` 与 `handoff`。控制面持久保存交接，并在主频道的红色 `recover` 卡合并阻塞原因和该事务版本的交接。运行时生成的阻塞无当次交接时可沿用最近交接的 gate。SQLite 保留完整交接，Web 控制台继续显示事务、回报记录和通知摘要。阻塞解除后原卡更新为灰色。`CONSULT` 的失败回报仍由完成交接呈现。已撤销绑定返回 `401 invalid_capability`。会话包装器收到 `shutdown`、`409` 或已撤销能力时终止子 Pi。

命名 Phase 以可恢复边界为准，例如「回源」「实施」「独立审查」「等待审批」「返工」「收尾」。状态与 Phase 和证据同时提交。Web 与 Discord 在提交后读取。网络故障时，工作仓保留未确认回调的请求 ID 并重送原载荷。

## 订阅与投递

1. 顺序消费本机已持久记录的全部收件箱指针，按 Delivery 去重后，规范化仓、对象、事件和 action，检查受信仓。优先匹配工作仓通过 `subscribe` 持久注册的活跃订阅。启动、Issue 与 PR 关联、配置路由或旧锚点本身均不会创建订阅。
2. 命中后在本地事务固化匹配结果和待投递记录，按匹配事务去重，使用 `hc send` 等适配器直投已注册的会话。每个事务只处理同一语义事件一次。工作端持久接收后单独调用 `ack-delivery`。接收回执丢失时按原投递请求 ID 查询或重送，由工作端返回原接收结果。该路径及恢复全程无外环 LLM 回合，禁止改走新事件路由。 [Herdr Core 终端协作机制](repo://my-wiki/20-synthesis/design-docs/durable-agents/stacks/herdr-core.md)
3. 未命中的新事件由已注册仓配置确定性路由。Issue 读取当前 type 与 stage。属于 PR 的事件归一为 PR 目标，所有未订阅的新 PR 走 `REVIEW`，包括人类、Bot 与 draft。PR 处于关闭态时仍进入审查入口核对生命周期并回执，原生 review 只对可审查的当前 head 提交。未订阅派发与工作仓自循环共用按规范仓 ID、PR 编号及 head SHA 唯一的持久审查登记。竞争方原子认领，复用原运行和原生 review 收据。结果未知时按固定 SHA、审查身份及稳定审查键对账后才续跑，跨事务只发布一次。重开或 head 变化经回源区分。非事务事件无需创建模型回合。
4. 首次分派后，工作仓在执行外部副作用之前订阅已有对象。受信控制面可用 `DurableRuntime.bindReviewSession` 在 Issue 事务旁绑定已验证归属的 PR 审查会话，向该会话单独交付能力。审查会话先 `claim`，取得 `begin` 的 `publish` 许可后按当前 SHA 发布，正文带 `<!-- durable-review:<reviewKey> -->`。重试先查该标识和审查身份。提交 `receipt` 时控制面回读审查 ID、身份、SHA 和标识。新建 PR 一经获得编号立即订阅，随后按激活序号对账本地收件与 GitHub 当前状态，补齐创建和注册之间的空窗。补齐仅向已显式注册者投递，复用同一去重键。已订阅 PR 的工作仓对首个 head 自主发起独立审查，按仓、PR 与 SHA 同可能已开始的审查对账。执行角色与审查角色可以同时存在于同一事务，回调关联各自会话。规则明确事件所有者，每次变更只由持有事务锁的角色推进。
5. 使用 GitHub 评论和 review 的不变 ID，PR head 与状态或关闭轮次，Issue 的已回源变更或有效路由状态转换构成语义键。晚到旧状态不覆盖更新事实。`pull_request.closed` 指针必须持久保留签名载荷原有的 `closed_at` 与 `merged`，连同 PR 身份绑定原关闭轮次。派发或收尾时回源比较当前状态与元组，只有当前关闭态与原轮次一致才可推进。PR 已重开或后来再次关闭时，旧轮次只记过期收据，即使这是其 Delivery 首次到达。晚到重投以已决记录吸收。新重开与历史订阅有明确代际，退订和完结后的合法新事件按配置重新路由。

Issue 的 `status_changed` 和组织级原生 Issue Field 事件 `field_added`、`field_updated`、`field_removed` 按回源状态刷新快照。这些 Webhook 与轮询观察到同一状态修订时共用语义键。每轮关单的首次关闭态修订与 `issues.closed` 共用 `["issue-close", closedAt]`，同一轮关单后的字段变更使用各自的 `["issue-state", issueRevision]`。回源确认既有快照发生变化时，Webhook 同时匹配原始 action 和 `issue_snapshot/changed`。同一事务对同一变更同时命中两种订阅时，优先投递原始 Webhook。迟到的关单 Webhook 若同时观察到关单后的新修订，关单事件和新快照各自匹配订阅、回放与路由。

## Discord 与 GitHub 审批

审批绑定事务、请求范围、对象或 head、审批组、版本及可选 `handoff`。人类决定支持四种兼容形态：`approve`、`reject`、`choice`（点击自定义 `HandoffOption` 按钮，附带命中的 `choice` 键）和 `reply`（开放式文本裁决，附带 `reason`）。

- **Discord 按钮**：当 `handoff.options` 未提供时，消息附带原生 `Approve` / `Reject` 按钮（`custom_id: approval:<approve|reject>:<approvalId>:<version>`）；当 `handoff.options` 提供 1–4 项时，确定性代码按选项顺序生成对应按钮（长度不超过 100 字符时使用 `approval:choice:<approvalId>:<version>:<optionId>`，超出 Discord 100 字符 `custom_id` 上限时自动改用可逆压缩编码 `approval:c:<43位base64url>:<version>:<optionId>`，解析端严格校验 32 字节还原），决定生效或依据失效后禁用全部按钮。
- **Discord 提及命令**：支持 `@bot approve <approvalId> [note]`、`@bot reject <approvalId> [reason]` 以及 `@bot reply <approvalId> <text>`。所有 Discord 入口均核对配置服务器和 `approverGroup.discordUserIds`，`choice` 同时核对选项存在于该审批冻结的 `handoff.options`。

GitHub 原生动作经 Webhook、`relay/` 和 EventBus 进入本机。正式 PR review 对 `pr-review` 范围表达批准或拒绝，控制面回读 review ID、当前 SHA、提交时间、`githubUserIds` 和人类身份。PR 合并、关闭及 Issue 生命周期事件均触发待决审批复核。Issue 的 `status_changed`、`field_added`、`field_updated`、`field_removed` 到达时立即回源复核，审批依据变化时记录失效。GitHub 评论继续按订阅规则投递，正文没有审批指令语义。审批回读与订阅直投独立推进。

为兜底 Webhook 偶发超时丢投递，控制面对待决审批按所属仓库的 `reconcileSeconds` 周期回读实时对象与生命周期。绑定源对象生命周期的审批在对象消失、关闭、合并或冻结依据变化时原子记录失效，已合并 PR 记为 `pr_merged`。反馈草案审批核对事务版本、目标仓授权与冻结草案，独立于源 Issue 或 PR 的生命周期。`pr-review` 范围在对象仍开放且非 draft 时分页回读当前 `headSha` 的有权人类正式 review，按 `(submittedAt, reviewId)` 升序逐条复核，使用与 Webhook 相同的证据。轮询仅在事务仍为 `waiting-approval`、审批无收据且未失效、审批版本及审批和事务代际均与本轮快照一致时原子写入。任一条件失效后，本轮在远端读取返回时立即停止，不再读取后续候选，也不追加 `duplicate` 或 `conflict` 审计。实际迟到的 GitHub Webhook 仍按下述实时答复规则处理和审计。

两个入口在同一事务中对同一 `approvalId` 比较待决状态及版本后写入批准或拒绝，保存渠道、原始证据和已校验主体。第一个有效决定生效，重复同结论返回原收据，冲突返回已生效结果并留审计记录。审批没有固定到期时间或定时催办。收到授权答复时回读活跃事务与冻结范围。审批绑定 GitHub 对象时回读当前对象，核验适用的 SHA、生命周期轮次和 Stage。对话派发与 Issue 草案审批核验对应的冻结请求、配置和版本。绑定依据变化后须取得新审批。审批消费收据、业务状态推进和后续投递意图一次持久提交。若决定已提交而推进前崩溃，重启重读未消费决定并推进原事务一次。每次发送未确认的审批决定前，控制面复核当前代际、授权主体和冻结依据，绑定 GitHub 对象或 review 时同时核验其当前状态。GitHub 撤销 review 或对象变化时保留原决定收据，以另一稳定请求 ID 发送 `approval-invalidation`，由 `supersedesRequestId` 指向原投递。工作仓持久接收后使用 Phase 回调确认。审批不授予工作仓执行合并、直推 `main`/`dev` 或打 tag 的能力。

## 单事务串行与故障恢复

逻辑事务采用 `queued | running | waiting-approval | waiting-external | waiting-human | completed | cancelled`。每轮先用一份 Herdr 清单对账并释槽（Reconcile），再按上下文恢复、Discord 人工直发、普通事务的优先级分配空槽（Admit）。同级按就绪顺序，等待达到老化阈值时优先分配。退避、未解副作用、咨询上限等候选仅记录阻塞原因和排队位置。状态离场、审批结果、订阅事件和人工重试触发即时调度。

控制面不催办。活终端空闲或回合结束且无活跃子终端满 60 秒时转 `runner_unclosed_turn` 并附末端诊断摘要。`blocked` 满 30 秒转 `runner_blocked`。活终端 `error` 满 15 秒，或确认终端退出（包括无退出码），统一走退避与连续崩溃熔断。暂时缺席与启动回执仍采用 Herdr 身份对账宽限。无语义进展满 60 分钟转 `runner_progress_timeout`。这些停滞状态均释放执行槽。

`POST /v1/operator/cancel` 使用与重试相同的操作员认证和 `transactionId`、`generation`、`version` 比较交换，另带 `reason`。终结为 `cancelled` 时关闭终端、撤销待答审批、移出 Active Ledger，并登记工作树回收与操作审计。启动、换代、停靠与终结均记录会话身份，`transaction_sessions` 保留各代会话及关闭原因，连续总账记录 `generation`、`sessionId`、`piSession`、`terminal`。

- 每个事务有持久队列和一个带租约、心跳、`generation` 的锁。持锁应用回调时，再核验排队记录的来源角色、已认证的会话代际、当前绑定和操作权限。旧代待应用记录隔离留审计，由受信恢复方逐项显式对账后才可继承。未经对账的旧进度不能覆盖当前 Phase，接收确认不能跨角色。外部写入前核对代际、身份和对象状态。不同事务使用独立受信 worktree。
- `CONSULT` 和其他事务共用全局执行槽位，咨询同时最多占 `Math.max(1, maxConcurrentTransactions - 1)` 个槽位。只读咨询遇到工作树或入口 Skill 不可用、启动失败，或 runner 在提交完成前退出时，控制面完成事务并释放租约。升级前停在 `waiting-human` 的咨询也会走此终结流程，新咨询可立即派发。已分配资源进入回收流程。启动结果未知时，同一提交结算启动意图，并按冻结终端名与工作区登记回收任务。确认终端身份后沿用 Herdr 回收校验和工作树占用检查。持久 `Handoff` 以灰色知会卡报告失败原因和重新咨询指引。
- 订阅命中后按本机运行记录、会话探测和 checkpoint 判定去向。临时离线保留绑定并退避。确认原终端退出时，新建 `hc` 终端，优先以 `pi --session <id>` 续接原 Pi session，保留事务、代际和请求 ID。原 session 丢失时，以冻结信封、Issue 或 PR 链接和已提交 checkpoint 启动新 Pi session，在同一 SQLite 事务内递增 `generation`、撤销旧能力并更新会话、订阅和未确认投递绑定。`hc` 连接不可用时立即停止恢复。只读咨询按失败终结协议呈现，写事务向 Discord 报告阻塞。
- 对需恢复的执行或审查事务，缺少可用 checkpoint、旧 runner 状态不明或无法安全接管时，保留事件与原匹配，显示「等待恢复」。本机操作者通过回调监听端口的 `POST /v1/operator/transactions/retry` 提交 `transactionId`、当前 `generation`、`version` 和 `evidence`。配置 `web.operatorSecretRef` 后，该端点接受其对应的 Bearer 凭据。操作员凭据必须与 `web.secretRef` 对应的只读 viewer 凭据不同。带 `reconciled` 的恢复须先通过橙色卡审批并关联控制面签发的人工收据。操作员 Bearer 凭据仅验证调用身份。`reconciled` 是 JSON 对象，键为当前事务未结算的副作用 `key`，值为控制面签发的核实收据字符串。键和值均须包含非空白字符且不得含 NUL，长度上限分别为 256 和 8,000 个 UTF-16 代码单元，不符合时返回 `400 invalid_callback`。此映射只接受 `work` 和 `runner-launch` 类型的副作用。任何一项校验失败时整批回滚。审计记录保留操作身份、原阻塞状态及已对账收据。审查发布结果未知时，先按配置 App、仓、PR、SHA 和标识查询 GitHub。已发布则落盘实际 review ID，确认未发布且旧发布会话已停止才释放认领。等待审批的事务保留持久投递绑定，审批决议在恢复会话并重新取得执行名额后推进。
- 调用 `hc`、GitHub 或 Discord 前持久化副作用意图、稳定请求 ID 和对账线索。超时先查原会话、对象、head、review 记录或发送回执，再从已提交 checkpoint 继续。新 owner 接手前确认旧 runner 已失效，防止并发重复写入。已证明安全或有幂等保证的动作才重放。无法判明结果时保留原事务并 `escalate`，禁止盲重发。
- 重启恢复本地收件、未确认投递、待决审批和未完事务。已接收事件即使 ACK 丢失也由 Delivery 吸收。已结束事务移出 Active Ledger，历史收据仍服务去重。Pi Durable 会话恢复和外部执行工具恢复各自通过持久证据关联。 [运行时与恢复边界](repo://my-wiki/20-synthesis/design-docs/durable-agents/architecture/runtime-model.md)

### Herdr 终端回收

包装器收到心跳 `shutdown`、`409` 或 `401 invalid_capability` 时停止心跳，向子 Pi 发送 `SIGTERM`，宽限期后对仍未退出的进程发送 `SIGKILL`。

离开 `running` 时，同一 SQLite 提交原子释放执行槽并向 `runner_cleanup_queue` 登记关闭主终端和审查终端。已退出终端登记 `remove-finished`，只移除退出记录。等待中的事务保留 Pi JSONL 和工作树，恢复时优先以 `--session` 续接。

回收只操作已确认归属的 `durable-*` 终端，要求 `cwd` 精确匹配，并核对已持久化的 Herdr `created_ms`。旧记录缺少实例时间时，须能从 Herdr 名称确认归属。对 Herdr 返回的无名已退出终端，须同时具备持久化的 `durable-*` 名称和匹配的 `created_ms`，否则跳过。回收与审查会话绑定协调，保护已绑定的实例，并在回收开始时阻止同一终端的新绑定。 [#23](https://github.com/nantas/discord-bot/issues/23)

### 事务工作树回收

事务进入 `completed` 或 `cancelled` 时，同一笔 SQLite 提交将事务工作区登记到独立的 `worktree_cleanup_queue`。旧库升级只增加队列和索引。历史完成事务保留原样。运行中、待审批及 `waiting-human` 的事务保留工作区，供检查或恢复。等待中的事务恢复后进入 `completed` 时再登记。事务状态、历史和完成收据在后台回收期间保持可读。 [#46](https://github.com/nantas/discord-bot/issues/46)

控制面在独立的回收循环中先处理 Herdr 终端，再处理到期工作树。存在同事务或同路径的终端回收记录、占用同路径的未完成事务或本事务审查绑定时，保留工作区。回收前检查 Herdr 的存活终端和已退出记录，工作区及其子目录均视为占用，并比较规范化路径和可解析的真实路径。存活终端的当前目录无法解析时暂缓回收。终端占用、清单不可用及暂时性命令故障按退避重试。安全检查失败时队列保留 `blocked` 状态和原因，停止自动重试。告警只记录固定原因代码和重试信息。

Git 回收仅接受与受信仓及该事务关联的工作树。Worktrunk 路径必须等于当前计划的 `durable-<事务 ID 前 12 位>`，并通过非临时目录、`trustedRoots` 和 Pi 信任检查。旧版 `.durable-worktrees/<完整事务 ID>` 路径也受 `trustedRoots` 和 Git 归属校验约束。主工作树、未确认归属的工作树、有锁、附着在其他分支、有未提交改动或 Git 操作进行中的工作树均保留。Git 操作检查包括工作树 Git 目录下的 `*.lock` 文件。带 `assume-unchanged` 或 `skip-worktree` 索引标志的文件可能隐藏改动，此类工作树和含已初始化子模块的工作树均保留。Git 忽略规则排除的 `.DS_Store`、`node_modules` 和构建缓存等文件可随通过检查的工作树一并移除。

工作树 `HEAD` 与 `refs/heads/durable/<事务 ID 前 12 位>` 各自必须没有独有提交。配置了 `baseBranch` 时，本地须有直接指向提交的 `origin/<baseBranch>` 跟踪引用，提交须可从 `origin` 的直接提交引用到达。`origin` 下的符号引用不计入可达性检查。省略 `baseBranch` 时，也允许从受信仓当前 `HEAD` 到达的提交。

回收以禁用钩子的非强制操作移除工作树。目录已消失时仅可移除该事务自身经核验的可修剪登记。再次清点工作树，确认没有任何工作树检出该事务分支后，按先前核验的提交 SHA 原子删除该分支引用。工作树、登记和目标分支均已消失时，重复执行视为成功。

## dwbonk-design 接入清单

`hardpixel-games/dwbonk-design` 已收敛为「宿主（全局 `nantas-mode`）+ 领域包（`.agents/skills/dwbonk-design-domain/SKILL.md`）」结构，旧 `dwbonk-mode`、`worker.md`、`tx-*.md` 与 `Grok-Bot外环事务工作流规范.md` 已退出。工作仓侧改动的跟踪工单为 [hardpixel-games/dwbonk-design#198](https://github.com/hardpixel-games/dwbonk-design/issues/198)。

| 落点 | 职责与要求 | 验收 |
| --- | --- | --- |
| `nantas/discord-bot`：`config/workflows/dwbonk-design.json` | `entrySkill` 指向全局 `nantas-mode/SKILL.md`；`repoRoot` 指向受信 `dwbonk-design` 主仓，`baseBranch` 指定 `dev`，`botProtocolPath` 指向 `.agents/skills/dwbonk-design-domain/bot-protocol.md`，`trustProjectResources` 显式开启；`actions` 只保留通用路由说明，`issue.overrides` 置空，不维护 `dwbonk-design` 的业务工作流真源或具体命令。 | 单仓配置通过 schema 与受信路径校验，纯配置多仓回归全部通过。 |
| `dwbonk-design`：`.agents/skills/dwbonk-design-domain/bot-protocol.md` | 为 Discord 对话声明仓内派发约定与人工门禁。 [伴随工单 #205](https://github.com/hardpixel-games/dwbonk-design/issues/205) · [PR #206](https://github.com/hardpixel-games/dwbonk-design/pull/206) | 控制面从 `origin/dev` 加载协议，在频道对话中投影并冻结 `protocolRevision`。 |
| `dwbonk-design`：`.agents/skills/dwbonk-design-domain/playbooks/discord-bot-assignment.md` 及 `SKILL.md` 索引 | 承接来自 `discord-bot` 的冻结事件指针，映射至仓内 7 份业务 playbook 及 `docs/workflows/跨仓协作与编排工作流.md`（含 `REVIEW` 按 §4.1 的 2A/2B 自主分流、验收态 `type:requirement` 使用 `uv run --locked python tools/playtest_issues.py audit --issues <Issue 编号>` 且禁 `--post`）。支持 `discord_request` 入口，声明自治推进上限与人审和裁决门禁，并按 `Handoff` v1.1 回报业务证据与选项。 [PR #206](https://github.com/hardpixel-games/dwbonk-design/pull/206) | `EXEC` / `CONSULT` / `REVIEW` 可路由到对应业务 playbook。`ISSUE_CREATE` 经草案审批后才创建 Issue，并在完成交接中报告结果。 |
| `dwbonk-design`：`.pi/extensions/pr-merge-gate.ts` 与 `tools/test-pr-merge-gate.mjs` | 检测到 `DURABLE_TRANSACTION_ID` 环境变量时显式拒绝 `merge_design_pr` 与 `close_work_package`，并补充单测。 | 单测证明持久事务环境被稳定阻断。 |
| `dwbonk-design`：`discourse/` 接入决策与治理检查 | 按既有停用外环记录要求补记本次接入决策，运行 `uv run --locked python tools/check-affected.py --all` 确认通过。 | `check-affected.py --all` 退出码为 `0`。 |

控制面对工作仓脚本（如 `tools/issue_fields.py`、`tools/workpkg.py`、`tools/playtest_issues.py`）不作逐仓硬编码，全部由工作仓领域剧本自主调用。 [首仓路由配置](workflow-config-schema.md#dwbonk-design-完整实例)
