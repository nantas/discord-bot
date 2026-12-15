# 多仓研发控制面架构

本文描述 [#128](https://github.com/nantas/discord-bot/issues/128) 的目标架构，实施依赖见[路线图](../ROADMAP.md)。Discord Bot 在 macOS Aqua 用户会话运行，`discord_bot.ts` 装配控制面及 Discord、GitHub、Relay、Herdr 端口。研发工作由目标仓隔离工作树中的原生 Pi 执行。

## 五个核心模块

| 模块 | 职责 |
| --- | --- |
| `ControlStore` | 独占 `stateDir/events.sqlite3` 业务账本写入，以 SQLite 事务和按 `workId` 分片的 `WorkLock` 保护分桶、租约、回执、副作用和交接事件。 |
| `PolicyProvider` | 合并实例配置、默认值、仓库注册表与工作流。单仓绑定一个 `primary` 和多个 `topic`，全局 `ops` 不绑定仓库；按操作员权限限制跨仓只读及本仓写入。`/reload` 全量校验后原子发布快照。 |
| `HerdrExecutor` | 在受信根下创建隔离工作树，向原生 Pi 投递增量步骤并消费分步回执；管理就绪门控、休眠、校验唤醒和安全归档。 |
| `ControlPlane` | 鉴权并处理免提及直聊、进程内只读工具、默认编码租约、命令和门禁；直接发送脱敏结果卡。`ConversationMemory` 以自然日桶保存对话并从账本单向同步交接事件。 |
| `Watchdog` | 对账连接、游标、租约和未知效应，记录 `frictions`；回收空闲进程及安全归档工作树。本地 `cli.ts` 提供只读监管。 |

`openControlRuntime()` 是生产和本地垂直验收共用的装配函数。`ConversationMemory` 使用独立 `stateDir/control-plane.sqlite3`，Pi Durable 在控制进程中承载对话，业务状态以 `ControlStore` 为准。

## 控制账本

| 表 | 内容 |
| --- | --- |
| `channel_buckets` | 频道自然日桶、状态、前日脱敏摘要和轮转关系，每频道至多一个活跃桶。 |
| `bucket_turns`、`bucket_turns_fts` | 脱敏回合及 FTS5 索引。检索优先使用 `MATCH` 排序，命中不足 `limit` 时回退到大小写不敏感的字面子串匹配 `instr(lower(...), lower(?)) > 0`，支持中日韩文字及其与 ASCII 的混合子串；频道和仓库边界在 `LIMIT` 前过滤，`ops` 严格限定 `scope: "channel"`、`repo IS NULL`。 |
| `works` | 租约身份、仓库、频道、执行模式 `mode`、部署标记 `is_deployment`、工作树、`pi_session_id`、步骤游标与生命周期，以及最近结果卡的 `last_card_message_id` 和 `last_card_step_seq`。 |
| `work_steps` | 分步投递状态、首次消费时固化的脱敏回执、产物、交付就绪度、待办及关联对象。 |
| `lease_audit_log` | 逐次记录关闭、移交、放弃、拒绝和自动归档的工作、仓库、频道、操作者、触发来源、处置方式、工作树状态和脱敏详情。 |
| `github_objects`、`object_links` | `ObjectGraphStore` 按仓库、对象类型和编号保存 Issue 与 PR 状态，用带来源和关系的有向边关联 Work、PR 和 Issue。 |
| `github_agent_queue` | 对象级静默期、待分流事件和重试时间。 |
| `notification_digests` | `GitHubDigestEngine` 按频道、仓库、对象类型、编号和窗口保存消息 ID、更新次数、近期条目和记忆同步时间。 |
| `discord_deliveries` | GitHub 动态的发送和编辑收据。用 `event_id` 关联 `event_inbox`，用 `channel_id` 与 `message_id` 定位原卡。 |
| `handoff_events` | 单调递增、只追加的单向交接事件，含 `github_digest` 摘要。 |
| `gates` | 待裁决项、脱敏载荷、结构化背景和建议（`details_json`）、含行动与代价的 `options_json`、哈希、消息引用和裁决。旧门禁保留原哈希。 |
| `channel_threads` | 以 `thread_id` 为主键，按 `source_message_id` 唯一登记，索引父频道。保存原仓库、来源类型、工作与步骤或门禁、标题、脱敏上下文、已发送块数、创建人和时间。 |
| `effects` | 外部调用意图、状态和可对账收据。 |
| `event_cursors` | Relay 游标及已处理 GitHub 事件键。 |
| `frictions` | 超时、终端退出、人工移交及巡检事实。 |
| `runtime_meta` | 启动及其他运行元数据。 |

打开账本时幂等迁移，保留兼容游标与有效工作，依据外键依赖处理旧表并验证外键。EventBus inbox、对象快照、对账队列及安装级冷却也共用该库。[控制与执行协议](control-execution-protocol.md)

`control-plane.sqlite3` 的 `BucketSyncDoc`（`kind = 'control-plane.bucket-sync'`）保存 `conversationId` 和 `syncedHandoffSeq`，`ChannelWatermarkDoc`（`kind = 'control-plane.channel-watermark'`）保存 `syncedHandoffSeq`、`activeBucketDate` 和 `activeBucketRevision`，保证交接事件单调消费，并防止重试或升级时已关闭的旧桶抢占活跃桶。每次对话前按序拉取更高序号的 `handoff_events`，每条事件在独立事务中推进水位线，符合当前绑定范围的事件同时写入对话记录。崩溃后从已提交水位线续传，避免丢失与重复，业务账本不反向保存确认列。本地时间 `04:00` 切桶时，同一仓库绑定的新桶继承前日脱敏摘要、未结租约和频道最新水位线。仓库绑定变化时切换到独立对话桶，清空前桶链接和继承摘要，同日桶 ID 依次追加 `_r2`、`_r3` 等后缀。因改绑而跳过的跨仓交接事件仍推进频道水位线，改绑回原仓时也不会补入对话，完整记录保留在 `events.sqlite3` 的 `handoff_events` 表。

## 子区身份与会话边界

[子区协议](control-execution-protocol.md#子区与独立租约)采用独立频道身份。`ControlPlane.resolveEffectiveBinding` 优先返回显式频道绑定。其余输入须在 `channel_threads` 命中，且 Discord 提供的父频道与登记值相符。每次按父频道的实时仓库策略派生 `topic` 绑定，保留子区自身的频道 ID。审批组、触发方式、日界和跨仓读开关随父频道生效，解绑、换仓或改为 `ops` 立即停止接收该子区输入。

`ConversationMemory` 以子区 ID 单独维护桶、回合、`BucketSyncDoc` 和 `ChannelWatermarkDoc`。初始桶首次写入脱敏来源，和已初始化标志同事务提交，再独立消费子区交接事件。父频道与各子区分别持有一个编码槽位，另有默认两个审查与调研共用的辅助槽位。每项工作使用独立的 Git 分支、工作树、终端、Pi 会话和回执目录。阅读器每次从账本按来源重新取数，无需保存交互令牌或单独的全文文件。

## 阿里云 Webhook 收件箱

`relay/` 验证 GitHub 签名并持久入队轻量指针。本机先提交 SQLite inbox 和消费游标，再确认 Relay；EventBus 以受信安装身份读取并校验正文，403/429 使用持久冷却与退避。[Relay HTTP 协议](../../relay/README.md#http-协议)

## GitHub 动态与工作反馈

[对象与投递协议](control-execution-protocol.md#github-对象关系与投递)中，EventBus 在路由前将校验后的对象交给 `ObjectGraphStore`。PR 标题与正文引用、Issue 时间线、租约分支以及 v3 回执在同一业务库建立关系。工作结果卡、GitHub 动态卡、租约摘要及 `inspect_fleet` 共用图谱读接口。图谱仅供展示，不能据此扩大操作权限。

仓库级事件路由至该仓 `primary` 频道当前活跃桶。引用工作 ID 或匹配租约分支的事件优先路由至仍绑定该仓的原发起频道，否则回退至该仓 `primary` 频道或全局 `ops` 频道。`GitHubDigestEngine` 对同一对象先合并待分流的评论编辑，再按频道滑动窗口刷新消息。原始指针、校验状态和脱敏评论留在 `event_inbox`。普通动态每窗口只交接一次紧凑摘要，关键转变和直接命中未结租约的动态可即时交接。需要工兵处理且租约可接收的评论按安全信封投递；普通通知及只读分流不启动 Herdr。投递失败按队列重试并以游标去重。

`discord_cards.ts` 统一渲染并校验 Components V2 卡片、表单和附件。`discord_port.ts` 复核频道绑定与权限，按 `ControlPlane.planInteraction()` 的结果立即打开门禁表单，或先确认交互再更新原卡、回复查询。门禁裁决、步骤更替、休眠和租约收尾使用账本中的消息引用。公开状态面板只展示全局运行指标，分页列表与详情按点击者权限私密返回。[交互与裁决协议](control-execution-protocol.md#discord-入口)

出站文本、卡片、附件及入账摘要通过 `text_redact.ts` 的 `redactOutbound()` 脱敏。状态目录和对话 SQLite 使用私有权限。

## 监管与发布

巡检只对执行停滞或裁决后未恢复的工作记录 `work_timeout`，等待开放门禁裁决时免除超时。运行时告警和错误采用单行 JSON，包含 ISO 时间、发布 SHA（可用时）、组件、错误键及可用的工作、仓库与频道标识。进程内按组件和错误键合并重复记录，首次立即输出，间隔从 1 分钟倍增到至多 1 小时，后续记录附抑制次数。

注册的 Discord 原生斜杠命令包括 `/status`、`/works`、`/gates`、`/frictions`、`/reload`、`/repos`、`/buckets`、`/close` 和可选 `/deploy`。文本命令 `/stop` 与 `/gate` 见[控制与执行协议](control-execution-protocol.md#discord-入口)。本地 `cli.ts` 提供只读状态及 Herdr 对账。`health_contract.ts` 定义回环健康快照。

独立 Deployer LaunchAgent 构建获批 SHA、切换 dist 并验证替换 PID，Bot 提供预检、确认和回执。[本机运行与独立发布](../native-runtime.md)
