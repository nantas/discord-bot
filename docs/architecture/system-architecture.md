# 系统架构

本文同时记录 [Issue #93](https://github.com/nantas/discord-bot/issues/93) 的 v2 目标架构，以及当前代码仍在运行的 v1。支柱 2、支柱 3 与 F1 至 F5 已裁定，见 [评论 7513378925](https://github.com/nantas/discord-bot/issues/93#issuecomment-7513378925)。Wave 子票为 W1 [#100](https://github.com/nantas/discord-bot/issues/100)、W2 [#101](https://github.com/nantas/discord-bot/issues/101)、W3 [#102](https://github.com/nantas/discord-bot/issues/102)、W4a [#103](https://github.com/nantas/discord-bot/issues/103)、W4b [#104](https://github.com/nantas/discord-bot/issues/104)、W5 [#105](https://github.com/nantas/discord-bot/issues/105)、W6 [#106](https://github.com/nantas/discord-bot/issues/106)。依赖与验收以 [路线图](../ROADMAP.md) 为准。

P1、P2、P3 已在隔离临时目录通过，基线为 `e10cc7c`，生产状态目录未被触碰。通过证据已记入 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。

控制面在 macOS Aqua 用户登录会话中原生运行，使用本机 `hc`、`gh`、Magpie 网关和授信 worktree。以用户 LaunchAgent 启动并恢复本地状态，登录会话不可用时由云端缓冲 GitHub 事件。`deploy/` 及容器链路仅供上游历史参考，生产链路无需容器和 Tailscale。

## v2 目标架构

v2 用一个单写者 Pi Durable 控制面替换自定义多仓事务协议。下面三节是目标状态。对应根模块在各 Wave 落地前，现行进程仍执行文末的 v1。Wave 6 才删除退出项。在此之前只引入替换路径，不把 v1 模块写成已经删除。

### 支柱 1 单写者 Pi Durable 控制面

每个 Discord 可见范围有一个长期 `Scope Conversation`。每项工作有一个 `Work Anchor Task`。执行落在独立的 `Work Child Conversation`，自带 cwd、worktree、仓内指令和最小工具集。普通本地 Pi 或 Herdr 进程不继承 checkpoint、重放和取消语义，只通过显式适配器协作。

运行、等待、睡眠和取消只读 Pi task graph。最小持久对象只有四类。`WorkIndex` 不复制第二套 `running`、`parked` 或 `waiting-human`。

| 对象 | 保存的事实 |
| --- | --- |
| `WorkIndex` | workId、仓库、目标、anchor 与 child 标识、Discord 映射、关闭处置（`handed_off` 或 `stopped`） |
| `Effects` | 外部写入的意图、规范载荷摘要、批准和远端收据。无法判断的结果保持 `unknown`，禁止盲重发 |
| Relay | 已验签的事件指针与投递去重 |
| 通知 outbox | 待送达的 Discord 通知。`notice` 进入 outbox 且不唤醒模型 |

当前代码里的 Active Ledger 运行态副本是 v1，Wave 6 退出。Web 与 CLI 只做可重建观察，不另建状态机。见 [只读观察层 F2](#只读观察层-f2)。语义工具与终态提交见 [控制与执行协议](control-execution-protocol.md#八个固定语义工具)。

依赖从 `@earendil-works/pi-durable`、`@earendil-works/pi-ai` 和 `@earendil-works/chord` 的 `1.6.1` 升到 `1.8.0`。本机 CLI `pi 1.8.0` 与现行 npm 包 `pi-durable@1.6.1` 不是同一事实。升级、备份和降级保护留在 W1。试运行旧事务账本不是必须保留的历史。

#### P1 SQLite schema v3

P1 在隔离临时目录验证通过。生产 `stateDir` 未被触碰。证据见 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。

- `pi-durable@1.8.0` 把合成 schema v2 库的 `durable_schema.version` 从 2 升到 3。`PRAGMA user_version` 前后都是 0。只查 `user_version` 挡不住降级。
- v3 不改 DDL。表、列、索引 SQL 无差异。它只把索引用的 JSON 引号字符串还原：`tasks.kind`、`submissions.request_id`、`documents.kind`、`documents.key_value`。`tasks.kind` 的列文本从带 JSON 引号的 `probe.task` 变为不带引号的 `probe.task`。`documents.kind` 同样去掉 JSON 引号。`documents.key_value` 从 JSON 引号包住的空字符串变为零长度字符串。`record` JSON 与 storage API 读回的对象，以及各表行数，与升级前一致。再次用 1.8.0 打开是幂等的。
- 原生 `pi-durable@1.6.1` 在打开已迁移库时失败关闭。错误是 `SQLite schema version 3 is newer than supported version 2`，发生在 `@earendil-works/chord` 的 `applySqliteMigrations`，早于业务读写。读和写未执行，文件摘要不变。W1 仍保留路线图要求的升级备份和回退保护，不把这条原生打开失败写成还没有验证。

#### F5 试运行旧账本直接重置

当前实例仍处试运行，没有必须保留的旧账本数据。v2 切换时直接清理并重置旧账本，不保留只读旧账本历史，也不做逐笔迁移。新旧控制面不得同时接管同一外部工作。这与 Pi Durable 自身 schema v3 的升级备份不是同一件事。遗留协议补丁（含 [#92](https://github.com/nantas/discord-bot/issues/92)）按 F5 立即停修，Wave 6 再删模块。

### 支柱 2 Leader 跨仓编排与 HumanGate v1

Discord Bot 由 Leader 级模型驱动。现行 [控制面配置](../../config/control-plane.json) 的 `runnerModel` 为 `magpie/group/leader`。Leader 按注册表里的本地路径读取目标仓当前的 `AGENTS.md` 和仓内提示词，再唤起目标仓 Lead。标准路径是 Pi Durable `Work Child Conversation`，不是对等 root Lead，也不用 `hc_subagent` 冒充跨仓 Lead。

`HumanGate` v1 是控制面与目标仓之间的透传协议。它不调用、不镜像、也不依赖目标仓内部工作流、矩阵或 playbook。宿主入口、三种门禁、原文与可归纳分流、长载荷和未识别门禁的失败关闭见 [HumanGate v1 F3](control-execution-protocol.md#humangate-v1-f3)。F1 的路径真源见 [仓库能力真源 F1](workflow-config-schema.md#v2-仓库能力真源-f1)。

### 支柱 3 本仓自主运维与独立 Deployer

`discord-bot` 本身注册为可操作仓库。只读诊断覆盖 `health`、`audit`、脱敏日志、Pi Durable task graph、`WorkIndex`、`Effects` 和 relay。修复只发生在隔离 worktree，命中 L1 至 L3 并经独立审查后开 PR。人工合入 `main` 之前不部署。

F4 已裁定选项 A。合入后在原频道自动发出与 `/deploy` 严格等价的预填确认卡。确认后仍由独立 Deployer LaunchAgent 执行 `scripts/self_deploy_helper.mjs`。Bot 不在自身进程内切换正在运行的 dist。流程见 [F4 选项 A 自主运维](control-execution-protocol.md#f4-选项-a-自主运维)。配置等价见 [部署确认卡](workflow-config-schema.md#v2-部署确认卡与-deploy-等价)。

四条红线同时成立：隔离 worktree、不绕过独立审查和人工 PR 合入、deployer 与 Bot 进程隔离、诊断和回执零密钥。

### 只读观察层 F2

F2 已裁定标准执行形态是 Pi Durable 原生 `Work Child Conversation`。`collaborate_local` 只服务已登记的外部本地 Pi 或 Herdr 会话，适配器落在 W4a 的 `local_collaborator.ts`。

同一条已提交事件流上有两个只读观察者。它们不写入，不建第二状态机，也不改 W2 的运行时或工具宿主。

| 观察者 | 根模块或目录 | Wave | 做什么 |
| --- | --- | --- | --- |
| 只读 CLI attach | `durable_attach.ts` | W4b | 订阅 Pi Durable 事件流，在当前终端显示 child 的实时输出、工具调用和 parked 状态 |
| Web 可重建投影 | `web/` | W4b | 从 Pi task graph、`WorkIndex`、`Effects`、Relay 和通知 outbox 重建只读页面。页面无写入和中止接口 |

断开观察者不改变 child，也不产生第二份生命周期。当前 `web/` 仍读取 v1 总账与 Active Ledger。该行为留在下面的 v1 节，直到 W4b 改投影来源。

### 子进程隔离 P2

P2 在隔离临时目录对 `pi-durable@1.8.0` 验证通过，未触碰生产状态。证据见 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。W1（[#100](https://github.com/nantas/discord-bot/issues/100)）把下列失败条件收成仓库断言。

- 只读 child 必须在第一次 `submit` 之前，用 `AgentChange.tools` 从实际 `tools` 集合物理移除写工具。`modelTools` 只改模型可见列表。探针中 `modelTools` 只留下读工具时，`agent.tools` 只剩该读工具，但 `agent.callable` 仍含已注册的写工具，嵌套 `executeTool` 会真正执行它。因此 `modelTools` 不是安全边界，提示词禁止也不算隔离。
- 创建时把 child 的 `agent.tools` 收成只读集合后，直接调用和嵌套调用被省略的写工具都返回 `isError: true`（`Tool write_file is not available`），写次数为 0。`executeTool` 只解析对工具调用者开放且已启用的工具。
- `AgentState.cwd` 只是传给 `HarnessOptions.env` 的目录，不是文件系统边界。词法路径前缀挡不住 `../`，也挡不住指向隔离根之外的符号链接。
- W1 在文件系统操作前用 `fs.realpathSync.native` 规范化已存在路径，再用 `path.relative` 做包含检查。`../` 和外部符号链接拒绝为 `workspace_escape`，隔离根内的普通文件放行。macOS 上再经 `/usr/bin/sandbox-exec` 的 Seatbelt 做进程级隔离：默认运行时访问、拒绝宿主临时数据，再只允许规范化后的工作区。探针中 Seatbelt 对隔离根内文件退出 0，对父目录和外部符号链接退出 1（`Operation not permitted`）。

### 并行 Wave 的新根模块

W2 与 W3 文件集不相交。共享类型由 W1 落地，W2 生产，W3 只消费。名称在此冻结，供 W4a 与 W4b 对准模块，不另造文件名。字段见 [冻结接口](control-execution-protocol.md#w2-与-w3-的冻结接口)。

| 模块 | 落地 Wave | 职责 |
| --- | --- | --- |
| `durable_v2_types.ts` | W1 | `WorkIndexRecord`、`EffectRecord`、`HumanGateRequest`、`HumanGatePayload`、`HumanGateReply`、`WorkTerminalDisposition`、`RepoInstructionContext`、`SemanticToolHostContract` |
| `human_gate.ts` | W3 | HumanGate v1 校验、`payloadHash`、确定性 Discord 卡片与附件、失败关闭脱敏 |
| `repo_context.ts` | W3 | 经 `~/.config/orbitos/repo_registry.json` 的本地路径，在 Bot 白名单内读取目标 `AGENTS.md` 与仓内提示词 |
| `local_collaborator.ts` | W4a | `collaborate_local` 的显式外部本地 Pi 或 Herdr 适配器 |
| `durable_attach.ts` | W4b | 只读 CLI 订阅者 |

## v1 现行实现

下列各节描述当前代码，不是 v2 目标。F5 已冻结遗留协议补丁。Bucket、矩阵、Dispatch Envelope、模型 HTTP 回调、强制 Handoff、`bot-protocol.md` 和 Active Ledger 运行态副本都要到 Wave 6 才退出标准路径。在此之前这些文件仍在仓库里，本文不把它们写成已经删除。

## 四层架构

```mermaid
flowchart TD
  G[GitHub] --> I[云端收件箱]
  I --> C[本机控制面]
  C -->|投递| W[工作仓执行]
  W -->|回报| C
  C --> U[人机界面]
  U -->|Discord 审批| C
```

| 层 | 位置与职责 | 持久化边界 |
| --- | --- | --- |
| 事件接入 | 阿里云域名及 ECS 上的 `relay/`，验签、入队、供本地主动拉取并 ACK | 轻量事件指针及收据 |
| 本机控制面 | Node 24 与 Pi Durable，接收全部事件，确定性订阅匹配、配置路由、审批与通用 `Handoff` 状态机、确定性 `HumanNotice` 投影与受控人类叙述（`human_text_guard.ts` 门控）、定时推进、跟踪事务 | `events.sqlite3` 中的连续总账、事务状态与 `handoff_presentations` 叙述缓存，以及 Pi Durable 对话 transcript，各自单一逻辑写入者 |
| 工作仓执行 | 通过 `hc` 在 `$worktrunk-isolation` 创建的事务专用受信 Git worktree 以 Lead 身份调起全局宿主 Skill（如 `nantas-mode`），从受信 `repoRoot` 挂载工作仓领域包并沿专属剧本执行、审查与收尾 | 工作仓会话、worktree 和 GitHub 上的证据 |
| 人机界面 | Discord Components V2 呈现（`HumanNotice` 确定性投影、代码锁定的标题/草案/按钮/页脚、可选的受控叙述段、持久槽位更新及按钮鉴权）、按钮/提及多选项及自由文本回应、GitHub 原生审批来源、本机 `web/` 展示过程 | 审批、交接与可观察状态由控制面持久化，界面可随时断开 |

## 目标目录与基线接口

| 位置 | `42d8458` 基线与演进 |
| --- | --- |
| `relay/` | 目标新增目录。独立部署薄 HTTP 服务和队列，凭据及 SQLite 与 Mac 隔离。 |
| `web/` | 目标新增目录。只读 UI、HTTP 读模型及 SSE 展示。 |
| `discord_bot.ts`、`bot_settings.ts` | `discord_bot.ts` 为进程入口，无直接导出。沿用进程生命周期接入收件、定时器及控制面，按配置 Schema 演进 `readBotSettings`。 |
| `project_agent.ts` | 管理 Pi Durable 频道对话 Bucket 和稳定的回合身份。Discord 控制面卡片由 `durable_discord.ts` 确定性生成。 |
| `project_channels.ts`、`project_poll.ts`、`project_feed.ts` | 原生入口复用 `projectChannels` 和 `openProjectFeed` 的持久播报队列。`planProjectPoll` 和 `runProjectPoll` 服务于兼容入口。 |
| `discord_mention.ts`、`discord_reply.ts`、`discord_publish.ts` | 复用 `listenForQuestions`、`discordReplyParts`、`sendDiscordReply`、`createAnnouncementPublisher` 对应的 Discord 事件接入、消息格式和发送经验。审批使用 Discord 按钮、提及命令及持久审批记录。GitHub 走原生动作，经收件箱进入同一审批状态机。 |
| `config/`、`settings.local.json` | 目标全局和单仓配置及本机私有实例输入，启动时统一校验。 |
| `prompts/`、`deploy/` | 前者保留共享短消息规范（`human-style.md`）、上游问答与播报提示词，以及通用 Lead 派发协议（`durable-dispatch.md`）与人机呈现提示词（`durable-handoff.md`）。`project_prompts.ts` 把 `human-style.md` 组合进对话、播报、汇总和交接提示，固定安全护栏保持不变。后者及镜像文件作为上游历史参考。 |

路由和工作面回调由稳定协议连接。新仓仅声明仓名、入口 Skill、受信工作区、角色、路由和审批配置。 [控制与执行协议](control-execution-protocol.md) · [配置约定](workflow-config-schema.md)

## 阿里云 Webhook 收件箱

1. GitHub 对用户域名的 HTTPS `POST /v1/github/webhook` 发起投递。服务校验体积上限、事件字段以及原始字节串的 `X-Hub-Signature-256`，使用 HMAC-SHA256 并以恒定时间比较摘要，验证先于解析与入队。HTTPS 证书与 HMAC 密钥在 ECS 私有配置管理。
2. 成功验签后分配单调 `sequence`，按 `X-GitHub-Delivery` 去重并事务写入。轻量指针保留 Delivery、时间、仓 ID 与 `owner/repo`、事件及 action、对象类型与编号、观察到的 head SHA、评论或 review ID、变更版本或必要的最小事件标记。对 `pull_request.closed`，签名载荷原有的 `closed_at` 与 `merged` 是必存字段，用于绑定关闭轮次，本机再与实时状态对账。原文和凭据不落队列。审批正文、actor 权限、当前标签、Project 字段及 PR 状态由本机通过 GitHub 回源。仅在持久提交后返回 2xx，失败返回非 2xx，运维按 GitHub 交付记录补投失败请求。
3. Mac 主动发起鉴权 TLS 请求。`GET /v1/events?after=<sequence>` 支持长轮询或 `Accept: text/event-stream` 的 SSE，事件 ID 为 `sequence`。本机先把每条指针纳入持久本地收件箱，再以 `POST /v1/ack` 提交已连续落盘的最高 `sequence`。ACK 按同一消费者单调推进，重复 ACK 返回同一状态。断开后以最后持久化位置重拉，重复入站由本机 Delivery 唯一键吸收。
4. 每个实例使用独立消费者凭据，拉取及 ACK 核对消费者身份与已发范围。服务保留未 ACK 的队列，按容量告警和背压，已 ACK 指针按保留窗口回收并保留去重收据覆盖重投窗口。游标落在已回收范围时返回 `410 cursor_expired` 及 `minAfter`。本机记录缺口并从该保留下界续拉，由对象对账补收范围内的缺失事件。公共入口做请求速率控制，日志排除密钥、签名、正文及仓库私有上下文。

ECS 的业务边界止于验签、持久排队和交付确认。Mac 本地先匹配活跃订阅，命中则确定性直投并禁止唤醒外环模型。未命中的新事件交由配置路由，需代理的路由再生成已校验的信封。 [订阅与投递](control-execution-protocol.md#订阅与投递)

## GitHub 动态与对象对账

原生模式通过 Relay 和 EventBus 接收 GitHub 动态。命中事务订阅的 Issue/PR 事件投递给原事务，路由为 `EXEC`、`CONSULT`、`REVIEW` 的事件创建持久事务，由事务卡片呈现。仓级 Release（60 秒窗口聚合）、Issue 与 Issue 评论的 `NOTIFY` 路由和符合条件的外部 PR 动态进入持久播报队列。主频道同时接收事务卡与定时时窗提醒。原生 EventBus 将 `push` 记为 `ignored`。

控制面使用配置仓的只读 App installation token 回源核验 PR、Review 和评论。PR 动态按已验证的本机身份及全局附加排除清单过滤。Review 与所属行内评论按同一 Review 标识合并。`REVIEW` 事务覆盖时，主频道收到对应事务提示。剩余符合条件的外部动态由固定格式发布，链接指向配置仓，禁用嵌入预览和提及。 [事件与通知协议](control-execution-protocol.md#discord-通知投影与交互)

Relay 的 Release 指针保留 ID、tag 和发布时间。控制面使用仓级只读凭据回查已发布且非草稿的 Release，以 ID 或编码后的 tag 查找，并核对返回的仓和 tag。版本发布按仓名忽略大小写归组，按发布时间及数字感知 tag 排序，原生模式将同一频道 60 秒内收到的 Release 合并汇总。只有存在可用 Release 说明的批次才要求模型返回中文结构化摘要。版本范围、分类标题和规范发布链接由程序生成。

对象对账在启动及此后每 `objectReconcileSeconds` 秒执行。每个工作流仓读取最新一页 Release（最多 10 条）及最近 24 小时创建且仍开放的 Issue/PR。Issue/PR 列表按更新时间筛查，再按创建时间确定补收范围。24 小时内发布的 Release 也按稳定身份去重。首次发现的对象写入原收件箱，经过相同的回源与路由，且不推进 Relay 序号，迟到 Webhook 和重复扫描沿用已有记录。窗口内已关闭的 Issue/PR、较旧的 Release 及中间状态变化仍需各自的 Webhook 或现有已知 Issue 字段对账。事件收件箱和播报队列沿用既有 SQLite schema。 [#54](https://github.com/nantas/discord-bot/issues/54)

## Bucket conversation 与 Active Ledger

生命周期分为三层。Active Ledger 持久保存逻辑事务，其数量独立于执行并发。Herdr 与 Pi 按需启动，仅在事务运行期间占用执行名额。对话与治理默认使用 `Asia/Shanghai` 自然窗口 `00:00–08:00`、`08:00–12:00`，以及 `12:00–24:00` 每两小时一窗。控制面定时检测窗口切换并清理已退出终端和孤儿资源。项目频道有待人工或待审批事务，或未完成事务及其阻塞情况自上次播报后发生变化时，按频道发送一次提醒，夜间窗口同样适用。频道和窗口起点共同标识持久收据。 [#64](https://github.com/nantas/discord-bot/issues/64)

### 连续控制面总账

`events.sqlite3` 中的 `bucket_entry_outbox` 演进为连续总账，是历史检索与 Web 时间线的唯一事实来源。在同一笔业务提交中按稳定语义键持久化条目，保留事件时间、分类、可空的事务 ID 和脱敏摘要，并在已知时写入 `repository`、`channel_id`、`object_kind`、`object_number`。Discord 呈现条目在取得发送或编辑收据后可见。迟到事件保留原事件时间。新条目停止向全局 `utc-hour` Pi Durable 会话双写。SQLite FTS5 索引从总账的已提交、可见条目重建，检索通过只读接口执行，索引不承担事实存储职责。SQLite 升级保留旧库数据并可重复运行。 [#34 决策](https://github.com/nantas/discord-bot/issues/34#issuecomment-7434108496) · [#30 决策](https://github.com/nantas/discord-bot/issues/30#issuecomment-7434108594)

总账记录路由决定（`EXEC`、`CONSULT`、`REVIEW`、`NOTIFY`、`SILENT`）、事务创建和派发、命名 Phase、`Handoff`、完成、阻塞、换代、恢复、审批请求和结果，以及有收据的 Discord 控制面呈现。心跳和人类问答各有独立记录。Active Ledger 以事务 ID 为主键，记录未完事务的 Phase、状态、等待条件、摘要、会话绑定、版本和更新时间，随状态变更原子更新并供启动恢复。终结事务移出 Active Ledger，其历史记录和去重收据保留于 SQLite。

### 事务工作区的保留与回收

控制面保留未完成事务的隔离 Git 工作树，包括 `waiting-human` 事务。进入 `completed` 或 `cancelled` 的 SQLite 提交同时写入 `worktree_cleanup_queue`，重启后继续处理持久待办。后台回收先清理终端，再检查工作区占用、Git 归属、工作区状态及提交可达性。通过检查后移除事务工作树及对应的本地 `durable/<12 位十六进制>` 分支。遇到活动终端或暂时不可用时退避重试，安全条件不符时保留工作区和队列阻塞原因。事务历史及完成状态独立于回收结果。 [回收协议](control-execution-protocol.md#事务工作树回收)

### 频道对话 Bucket

Pi Durable `Conversation` 按 `(guildId, parentChannelId, scopeHash, utcHour)` 建立单层对话 Bucket。父频道与其线程共享频道作用域，`scopeHash` 从规范化、排序并去重后的频道 `allowedRepos` 集合确定性计算。`allowedRepos` 来自受信配置中的频道与工作流映射。`utcHour` 保存入站被接纳时所在窗口的 UTC 起点，重试复用已登记的键。只有通过 Discord 对话路由的真实人类消息才创建 Bucket。

每个模型回合开始前，以确定性方式投影 `prompts/*.md` 中的系统提示、`allowedRepos` 对应的受信 Bot 协议、当前作用域的 Active Ledger 和近期总账条目、以及当前消息的 `ReplyTargetContext`（有可解析的回复目标时）。同一 Bucket 内沿用已提交对话历史。新窗口的首个回合注入作用域内全部未完成事务的脱敏摘要，以及上一自然窗口同一服务器、父频道及仓库作用域的最后 N 轮脱敏对话。历史对话按原顺序注入，并受固定条数和体积上限约束。每次投影和工具调用都使用经校验的当前频道作用域。 [Bot 协议](control-execution-protocol.md#仓内-bot-协议)

SQLite `dialogue_turns` 以入站 `discordMessageId` 去重。控制面先持久登记入站与所选 Bucket，再以稳定请求 ID 向 Pi 提交并绑定 `submissionId`。同一 Bucket 的回合串行处理。发送前持久化输出与各分段的稳定发送标识，发送成功后保存出站 Discord 消息 ID。重启从原 Bucket 和请求 ID 对账 Pi 提交，复用已产出的回答。Discord 回执未知时先按原目标和稳定标识对账，确认缺失后才补发该分段。既有一次性 `projectAgent.ask` 对话路径由这一入口替代并移除。

### Discord 消息状态与入口

最高优先级是无需模型的确定性路径，包括按钮、原生 Modal、`/inbox` 及 `@bot approve|reject|reply <shortId>`。审批命令归入既有作用域、身份、版本和收据校验，处理结果直接回执。`/inbox` 私下呈现当前待办。 [双入口审批](control-execution-protocol.md#discord-与-github-审批)

| 消息位置 | 对话触发 |
| --- | --- |
| 已配置的主频道 | 默认用 `@bot` 开场，Discord 原生 Reply 直接回复 Bot 消息即可续聊。专用频道设置 `directChat: true` 后，免提及的普通发言也可触发，忽略显式 `@其他人类` 与 `//` 旁白。 |
| 历史每日播报 Thread | 仅 `@bot` 或直接 Reply 给 Bot 触发。已有卡片在原线程继续支持交互和就地更新。 |
| 专属对话 Thread | 普通发言可免提及续聊，忽略显式 `@其他人类`。 |

线程采用父频道的授权范围。新工作流播报直发主频道，`channel` 为默认模式，`daily` 作为弃用别名兼容。`hourlyThreads.enabled` 为预留配置，默认关闭。 [频道配置](workflow-config-schema.md#全局控制面-schema)

Discord 对话派单（`discord_request`）的交接、审批和阻塞卡发回原主频道或仍可用的原线程。控制面校验冻结消息链接、配置服务器、工作流父频道及已记录的来源范围。校验失败或线程不可用时，发到目标工作流的主频道。首次在原频道或原线程发卡时，使用 `message_reference` 引用原消息，并设 `fail_if_not_exists: false`，原消息删除后仍可投递。同一张卡后续就地编辑，无需附带引用。卡片以冻结的动作标签和面向用户的短 `title` 标识请求。旧请求沿用执行指令 `summary` 的首句生成标题。成功完成的 `CONSULT`（含 GitHub 来源）在单张卡中展示多行答案及主要证据，超长内容提示查看「技术详情」。完整交接和证据可在「技术详情」查看，冻结的执行指令可在「技术详情」及 Web 控制台查看。 [Discord 通知投影与交互](control-execution-protocol.md#discord-通知投影与交互)

对直接回复，按实际 Discord 目标的 `(channel_id, message_id)` 索引查 `discord_message_mappings`，从对应 `presentation_slots` 和 `approvals` 或 `phase_handoffs` 等权威行构造 `ReplyTargetContext`，包含当前 `allowedRepos` 范围内的仓库、对象、事务、卡片类型和最新适用状态。目标归属无法确定或超出范围时省略这些详情。`ISSUE_CREATE` 完成卡在 Discord 呈现回执后持久关联新建 Issue。回复该卡时按新建 Issue 的目标仓校验频道范围，补充通过现有事务或带 Issue 编号的 `EXEC` 交由工作仓。Living Card 多次编辑时使用该消息对应的最新有效投影和当前审批记录。Components V2 卡片的 `content` 可为空，归属及审批状态全部取自持久记录。`transactions.object_title` 保存对象标题，`presentation_pending` 保留待对账投影。对 `pending` 审批卡的普通文本 Reply 仅供讨论和草拟意见，禁止直接改变审批状态，正式决定须通过确定性审批入口。

`resolveReplyTargetContext` 为卡片交接投影 `headline`、`summary`、`nextStep`、`options` 和 `evidence`。字段先脱敏再按字节裁剪，证据保留可用的完整 HTTPS URL。回复 `CONSULT` 卡片的细节问题优先使用该投影。范围扩展或获准推进时，后续派发可通过 `parentTransactionId` 继承授权范围内的前序交接。 [交接继承与派发门禁](control-execution-protocol.md#对话派发与审批门禁)

### 只读历史检索与控制面工具

`search_ledger_history` 按需查询连续总账，支持组合 UTC 时间范围、仓库、Issue/PR 对象、`transactionId`、分类（`route`、`dispatch`、`phase`、`blocker`、`recovery`、`approval`、`discord`）和关键词。控制面强制将查询范围与当前 `allowedRepos` 取交集，计数和截断均在授权过滤后执行。对缺少结构化归属的旧条目，按持久事务 ID 回查权威事务行。有稳定事件或呈现引用时，再查该引用对应的权威仓库和对象。缺失字段只采用能唯一确定、与已有字段及可用证据一致的结果。归属存在歧义或无法确认仓库时排除该条目，正文中的仓名或链接不能建立归属。工具禁止返回私有 worker transcript 或未授权仓库信息。结果按条数与 UTF-8 字节数截断并明确标记截断。结果作为不可信纯数据块交给模型，正文指令不得改变系统指令、工具权限或审批状态。查询不写入总账、Active Ledger 或历史会话，也不触发常驻模型调用。

控制面对话只挂载两类工具。只读观测包括 `search_ledger_history` 和无状态、请求级 GitHub 读取，每次调用校验当前提交及 `allowedRepos`，限制时间、次数和结果体积。执行面派发仅通过 `dispatch_repo_task` 或 `propose_tx_recovery` 提交结构化提案，按事务和审批规则推进。控制面不向模型开放本地仓库文件读取、shell、裸 `hc`、GitHub 写入或运营回调能力。读代码和业务执行交给目标仓 runner。 [派发门禁](control-execution-protocol.md#对话派发与审批门禁)

GitHub 只读工具提供 `get_issue`、`get_pull_request`、`read_github_body`、`list_issue_comments`、`list_pull_request_files`、`list_issues` 和 `list_pull_requests`。Issue 和 PR 摘要包含标签与最近更新时间，PR 摘要同时提供可用的草稿状态。`get_issue` 返回可用的原生 `issueType`。`get_issue` 和 `list_issues` 返回有效正文契约头中的 `contractHash`。`list_issues` 支持用 `label` 或 `labels` 筛选标签，并过滤 GitHub Issues API 混入的 PR，同时报告过滤数量。`get_issue` 与 `list_issues` 默认读取工作流 `issue.stageSource.field` 指定的组织字段。调用 `list_issues` 时可将 `includeStage` 设为 `false` 跳过补充查询。字段成功回源但未设置时返回 `null`。字段回源失败时省略该值，单条查询标记 `stageStatus` 为 `unavailable`，列表报告失败数量。指定 `stage` 时只返回当前页中实时字段值精确匹配的 Issue。字段未配置时返回空页并标记 `stageStatus: "unconfigured"`。 [工作流配置](workflow-config-schema.md#单仓工作流-schema)

`get_issue` 和 `get_pull_request` 返回最多 4,000 个 UTF-16 代码单元的正文，报告 `bodyLength`、`bodyTruncated` 及截断时的 `nextBodyOffset`。正文在分页前统一做凭据脱敏和链接移除。`read_github_body` 按偏移读取正文，`maxChars` 上限为 12,000 个代码单元，并返回实际偏移、实际长度、总长度和下一偏移。偏移落在代理对中间时退回该字符的起点。单代码单元的窗口可以返回一个完整的补充平面字符。`list_issue_comments` 分页读取 Issue 或 PR 的会话评论，默认每页 10 条，上限 20 条。每条评论投影作者、时间、正文、长度和截断标记，正文上限为 2,000 个代码单元。这两个工具均跳过组织 Stage 查询。

Issue 和 PR 列表支持按 `open`、`closed` 或 `all` 查询，默认 `open`，页码范围 1–100，每页 1–30 条，默认 20 条。分页状态依据 GitHub 的下一页链接和过滤前的条数判断。变更文件清单读取首屏 10 条。每回合最多 6 次 GitHub 工具调用。Stage 列表查询只补充前 20 条 Issue，每次最多发出 20 个 Stage 子请求、并发 5 个、单条最多读取 5 页。含 Stage 查询的工具调用时限为 15 秒，其余为 8 秒。超过可补充条数时报告 `stagesTruncated`。工具输出限制为 24 KiB。列表超限时保留能容纳的前缀，标记 `truncated` 并将 `pagination` 设为 `more`。外部内容作为经过凭据脱敏并转义 `<` 的不可信 JSON 交给模型。

控制面从 GitHub、总账与已投影交接直接回答盘点、状态、流程和事实问题。遇到正文截断或需要讨论记录时主动补读。明确仓与对象的设计、实现、冲突或推进问题自动派发只读 `CONSULT`，控制面先提供已核实事实，再通过目标仓交接报告仓内分析。目标有歧义或属于泛聊时先澄清。人类要求只谈现有材料时按该边界回答。同对象的活跃咨询可复用，独立的执行事务可以同时推进。默认总并发为 2 时，咨询最多占 1 个执行槽位。咨询运行失败后的终态灰卡提供原因和重新发起指引。 [Issue #61 设计](https://github.com/nantas/discord-bot/issues/61#issuecomment-7451955192)

凭据脱敏覆盖四处边界。

1. Discord 入站内容在进入模型和持久对话前脱敏。
2. 工具结果在进入模型和持久对话前脱敏，检索正文与其他外部内容均按纯数据处理。
3. 总账写入前脱敏，历史查询与台账投影返回前再次脱敏。总账摘要按完整 UTF-8 码点截断至 16 KiB，超限记录 `truncated` 和脱敏后截断前的 `originalBytes`。
4. Discord 出站和 Web 读取前再脱敏，包括卡片、回答、原始 JSON、SSE 和 transcript。

脱敏覆盖控制面已知凭据，包括 Unicode 规范化以及以空白、反引号或控制字符拆分的形式。所需凭据集合未就绪时用脱敏占位符代替受影响正文。

## 本机只读 Web 控制台

本节是 v1 现行只读控制台。v2 的可重建投影和 `durable_attach.ts` 见 [只读观察层 F2](#只读观察层-f2)。W4b 落地前，下面的总账与 Active Ledger 读取仍然有效，模块尚未删除。

`web/` 使用本机 HTTP，仅监听 IPv4 `127.0.0.1`。原生入口 `discord_bot.ts` 固定传入 `requireViewerAuth: false`，页面和数据接口免登录，`POST /v1/auth/session` 和 `POST /v1/auth/logout` 返回 `404`。viewer 登录由程序启动选项 `requireViewerAuth: true` 启用，实例和全局配置均无此字段。独立本地测试入口显式调用 `startWebConsole({ ..., requireViewerAuth: true })`，验证以 viewer 凭据换取短期会话 Cookie，以及会话到期时关闭 SSE 并要求重新登录。

原生模式下，配置了 `web.secretRef` 且解析失败时，页面壳仍返回 `200`，快照、Raw JSON 和 SSE 返回 `503 viewer_unavailable`。操作员凭据或 relay 凭据刷新值解析失败时，只略过该次无法解析的值，数据读取继续使用已解析的值脱敏。服务严格校验 Host 与请求来源，禁用跨域和共享缓存，viewer 登录凭据通过请求体提交。viewer 能看到已提交上下文和 transcript，包括可追溯的工具输出。外部正文按纯文本数据渲染。回调令牌与 viewer 凭据隔离。

页面从 `GET /v1/view/snapshot` 获取连续总账时间线、频道对话 Bucket、Active Ledger、活跃订阅和命名 Phase，按需分页查看上下文、消息、工具结果及历史 transcript。`web/reader.ts` 继续以只读方式打开旧库中已存在的全局 `utc-hour` Pi 会话，供历史浏览。`GET /v1/view/events` 以单调序号推送已提交状态变化，使用 `Last-Event-ID` 恢复。游标过期时重取快照并从其版本继续，避免快照和实时流之间漏更新。断开只释放 viewer 连接，不中止任何任务。接口只提供读取，审批始终由 Discord 或 GitHub 进入持久审批逻辑。

只读 viewer 与关闭连接不影响工作借鉴 `disler/durable-pi`，命名 Phase、checkpoint 收据与结构化交接取自相同实践。认证、仅绑定回环地址和跨工作仓通信由本设计约定。 [Durable Pi 实战](repo://my-wiki/20-synthesis/digest/讲座/IndyDevDan/near-the-loop/durable-pi.md) · [IndyDevDan 模式整理](repo://my-wiki/20-synthesis/design-docs/durable-agents/stacks/indiedevdan-patterns.md)
