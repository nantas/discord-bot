# 控制面与执行面通信协议

控制面使用 Pi Durable 会话、八个语义工具和 HumanGate 编排工作。工作与外部效果通过本机只读 Web 和 CLI 投影。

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

`stop_work` 把 `stopped` 和 `handed_off` 分成两种处置。`handed_off` 只产生一次终态，不创建恢复审批，不回收本地终端和 worktree。迟到审批和后续 GitHub 事件只能返回原终态。`stopped` 才进入 Bot 自有资源的异步清理。停止、中止、外部效果对账和 worktree 回收是不同提交。同一 `work_key` 上，`stop_work` 与出站发送串行裁决。执行面是本机 Herdr 里的原生全能力 `pi` 终端，生命周期见 [Herdr 全能力派发](#herdr-全能力派发与-work-anchor-生命周期issue-119)。控制面不为 Durable child 增加文件编辑、shell 或研发工具。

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

## Herdr 全能力派发与 Work Anchor 生命周期（Issue #119）

标准派发不再在 Durable 进程内运行只带受限工具集的 `Work Child Conversation`。控制面仍由 Pi Durable `Work Anchor` 持有每项工作的持久状态，执行面改为本机 Herdr 中的原生全能力 `pi` 终端，它完整继承目标仓自己的 `AGENTS.md`、skills、工具链与模型。控制面职责收窄为 Discord 与 GitHub 入口、会话上下文、权限与人审门禁、Work Anchor 生命周期编排，以及现有的少量只读查询（GitHub API 与 `inspect`）。

生命周期是确定性的，不引入自定义 HTTP 回调或 generation 协议。

| 阶段 | 行为 |
| --- | --- |
| 幂等启动与崩溃重连 | 启动前把确定性终端名（如 `bot-<workId>`）和固定会话路径 `--session <stateDir>/work-sessions/<workId>.jsonl` 写入 `WorkIndex` 与 `Effects`。重启恢复先用 `herdr_inventory.ts` 对账，同名终端存在则直接重绑，不启动第二个终端 |
| 会话级断点续跑 | 原生 Pi 历史落在固定 `--session` JSONL。终端异常退出后可用同一 `--session` 在原 worktree 续跑 |
| 运行态监测 | `herdr_inventory.ts` 读取 Herdr 原生 `state`（`live`/`finished`）、`status`（`idle`/`working`/`done`/`blocked`/`error`）与 `turn`，由 Work Anchor 定期或按事件对账 |
| 结果回传 | 终端进入 `done`/`idle` 后，从固定会话 JSONL 提取最新交付摘要，经 `Effects` 幂等推回原 Discord 频道或线程 |
| 追问 | 操作者在 Discord 追问时用 `hc send` 投递原终端；终端已退出则用原 `--session` 拉起续跑 |
| 阻塞人工裁决 | 终端进入 `blocked` 时，Anchor 在 Discord 渲染 HumanGate 卡片并挂起 signal；有权人回复后用 `hc send` 回送继续执行 |
| 停止与人工接管 | 沿用 `WorkIndex` 单写者终态守卫。`handed_off` 只解除 Bot 所有权，保留终端与 worktree 供操作者在 Herdr 直接接管；`stopped` 才由控制面显式 `hc kill && hc rm` 回收 Bot 自建终端 |

不承诺外部本地进程具备 Pi Durable 内核级单步 tool replay。同一工作只认一个 owner，控制面不并行启动第二个执行面。回送通道只有 `hc send` 与已提交的 `Effects`，不新增自定义回调。

## 操作者配置维护（Issue #119）

控制面可以在有权操作者的指令下维护仓库注册开关、频道绑定和实例本地 `workflows/*.json` 覆盖配置。写入前按 [仓库注册表](workflow-config-schema.md#v2-仓库注册表) 的规则校验，拒绝符号链接，在目标目录内写临时文件后原子 `rename`，成功后刷新运行时视图。

两条不可退让的底线仍然成立。

1. **严格操作者鉴权。** 只执行来自已验证有权 Discord 操作者的配置修改指令。GitHub 外部评论或不可信文本不能触发任何配置变更。
2. **零凭据暴露。** 不读取、不输出、不写入 `settings*.json` 中的密钥与认证凭据。注册表与实例本地工作流都不保存凭据。
