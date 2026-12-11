# 多仓研发控制面架构

Discord Bot 在一个 macOS Aqua 用户会话运行。`discord_bot.ts` 装配控制面和 Discord、GitHub、Relay、Herdr 端口。研发工作由目标仓隔离工作树中的原生 Pi 执行。GitHub 继续保存工作票与审查证据。 [Issue #125](https://github.com/nantas/discord-bot/issues/125)

## 五个核心模块

| 模块 | 职责 |
| --- | --- |
| `ControlStore` | 独占 `stateDir/events.sqlite3` 的工作状态写入。SQLite 事务和按 `workId` 分片的 `WorkLock` 保护工作状态、副作用与执行器操作。 |
| `PolicyProvider` | 合并私有实例设置、内置默认值、仓库注册表和工作流覆盖。`/reload` 完成全量校验后原子发布新快照。EventBus 的两代工作流查询、ControlPlane 的仓库与审批组查询按需读当前快照。 |
| `HerdrExecutor` | 经 Worktrunk 在受信根下创建独立工作树，启动原生 Pi，写 `task.md`，并依据 `receipt.json` 和本机 Herdr 清单更新工作。 |
| `ControlPlane` | 处理 Discord 入站鉴权、四个工作语义工具、确定性命令、GitHub 模板和门禁裁决。完成与阻塞意见写入逐频道 `ConversationMemory`。 |
| `Watchdog` | 定时读取连接状态、游标、活跃工作和未知效应，写入 `frictions` 并向运维频道告警。本地 `cli.ts` 提供只读监管命令。 |

`openControlRuntime()` 是生产和本地垂直验收共用的装配函数。`ConversationMemory` 使用独立的 `stateDir/control-plane.sqlite3` 保存频道对话。Pi Durable 在控制进程中只承载对话，研发工作状态由 `ControlStore` 保存。

## 控制账本

| 表 | 内容 |
| --- | --- |
| `works` | 工作身份、仓库、来源频道、目标、Herdr 与 worktree 绑定及生命周期。 |
| `gates` | 待裁决项、脱敏载荷、载荷哈希、按钮消息引用和裁决。 |
| `effects` | 外部调用意图、状态和可对账收据。 |
| `event_cursors` | Relay 的持久化和已确认序号，以及控制面处理过的 GitHub 事件键。 |
| `frictions` | 超时、终端退出、人工移交、拒绝和运维巡检等事实。 |
| `runtime_meta` | 启动过程和其他运行元数据。 |

EventBus 的 inbox、对象快照、对账队列和 GitHub 安装级冷却记录共用该 SQLite 文件。升级在打开账本时保存兼容的游标及有效的 v2 工作与效果，按外键依赖移除退役表。旧运行器的未完成工作交给人工核对。历史待决门禁以 `superseded` 归档，保留脱敏来源标识与效果的审批关联。 [控制与执行协议](control-execution-protocol.md)

## 阿里云 Webhook 收件箱

`relay/` 在云端按 GitHub 签名验证 webhook，提取轻量指针并持久入队。本机凭独立消费身份长轮询 `/v1/events`，先提交 SQLite inbox 和消费游标，再向 `/v1/ack` 确认。指针不保存评论正文。EventBus 在需要时以受信安装身份从 GitHub 读取并校验仓库、对象和评论。403/429 使用安装级持久冷却，事件处理的重试按退避调度。 [Relay HTTP 协议](../../relay/README.md#http-协议)

## GitHub 动态与工作反馈

`notice` 事件通过确定性的 Issue、PR、评论与 Release 模板呈现。可路由的评论携带经 GitHub 校验的正文。文中出现本仓活跃工作 ID 时，以原字符串 ID 向对应 Herdr 终端追加消息。`agent` 路由对未命中工作的事件启动独立只读分流，结果发回绑定频道。各接收端确认投递后分别落盘。投递失败从原队列重试，最终事件去重游标在投递结算后写入。Bot 自身身份及配置排除的作者由规则过滤。

出站文本、卡片和附件使用 `text_redact.ts` 的 `redactOutbound()` 安全边界。门禁先脱敏入账再发送，摘要与观察也经过脱敏。生产配置只保存凭据引用，状态目录与对话 SQLite 使用私有权限。

## 监管与发布

Discord 提供 `/status`、`/works`、`/gates`、`/frictions`、`/reload`、`/repos` 和可选的 `/deploy`。本地 `cli.ts` 提供只读状态和 Herdr 对账。Web 控制台、浏览器验证和 SSE 投影随 #125 退役。`health_contract.ts` 提供回环 `GET /health` 和 `GET /api/status`，两条路径返回同一健康快照。

发布由独立 Deployer LaunchAgent 构建已批准 SHA、切换 dist 并验证替换 PID。Bot 负责预检、确认入口与结果回执。 [本机运行与独立发布](../native-runtime.md)
