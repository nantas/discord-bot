# 系统架构

控制面在 macOS Aqua 用户登录会话中原生运行，使用本机 `hc`、`gh`、Magpie 网关和授信 worktree。以用户 LaunchAgent 启动并恢复本地状态，登录会话不可用时由云端缓冲 GitHub 事件。`deploy/` 及容器链路仅供上游历史参考，生产链路无需容器和 Tailscale。 [路线图](../ROADMAP.md)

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
| 本机控制面 | Node 24 与 Pi Durable，接收全部事件，确定性订阅匹配、配置路由、审批与通用 `Handoff` 状态机、确定性 `HumanNotice` 投影、定时推进、跟踪事务 | 本机控制 SQLite 与 Durable transcript，各自单一逻辑写入者 |
| 工作仓执行 | 通过 `hc` 在 `$worktrunk-isolation` 创建的事务专用受信 Git worktree 以 Lead 身份调起全局宿主 Skill（如 `nantas-mode`），从受信 `repoRoot` 挂载工作仓领域包并沿专属剧本执行、审查与收尾 | 工作仓会话、worktree 和 GitHub 上的证据 |
| 人机界面 | Discord Components V2 呈现（`HumanNotice` 确定性投影、持久槽位更新及按钮鉴权）、按钮/提及多选项及自由文本回应、GitHub 原生审批来源、本机 `web/` 展示过程 | 审批、交接与可观察状态由控制面持久化，界面可随时断开 |

## 目标目录与基线接口

| 位置 | `42d8458` 基线与演进 |
| --- | --- |
| `relay/` | 目标新增目录。独立部署薄 HTTP 服务和队列，凭据及 SQLite 与 Mac 隔离。 |
| `web/` | 目标新增目录。只读 UI、HTTP 读模型及 SSE 展示。 |
| `discord_bot.ts`、`bot_settings.ts` | `discord_bot.ts` 为进程入口，无直接导出。沿用进程生命周期接入收件、定时器及控制面，按配置 Schema 演进 `readBotSettings`。 |
| `project_agent.ts` | 沿用 `openProjectAgent` 的 Durable 初始化经验、`summaryRequestId` 的稳定请求身份与 `fetchProjectActivity` 的问答快照职责，增设控制面的 Bucket 会话入口。Discord 发送热路径由 `durable_discord.ts` 直接生成卡片，省去模型调用及其五秒等待。上游播报尝试使用各自一次性会话，既有问答按 Discord 回复链提供上下文。 |
| `project_channels.ts`、`project_poll.ts`、`project_feed.ts` | 沿用 `projectChannels` 的频道解析、`planProjectPoll`、`runProjectPoll` 与 `openProjectFeed` 的周期性播报和状态恢复接口。既有 GitHub Events 轮询继续服务兼容播报，控制面派发只使用已收件的规范化事件。 |
| `discord_mention.ts`、`discord_reply.ts`、`discord_publish.ts` | 复用 `listenForQuestions`、`discordReplyParts`、`sendDiscordReply`、`createAnnouncementPublisher` 对应的 Discord 事件接入、消息格式和发送经验。审批使用 Discord 按钮、提及命令及持久审批记录。GitHub 走原生动作，经收件箱进入同一审批状态机。 |
| `config/`、`settings.local.json` | 目标全局和单仓配置及本机私有实例输入，启动时统一校验。 |
| `prompts/`、`deploy/` | 前者保留上游问答、播报提示词，以及通用 Lead 派发协议（`durable-dispatch.md`）与 Durable Agent 人机呈现提示词（`durable-handoff.md`）。后者及镜像文件作为上游历史参考。 |

路由和工作面回调由稳定协议连接。新仓仅声明仓名、入口 Skill、受信工作区、角色、路由和审批配置。 [控制与执行协议](control-execution-protocol.md) · [配置约定](workflow-config-schema.md)

## 阿里云 Webhook 收件箱

1. GitHub 对用户域名的 HTTPS `POST /v1/github/webhook` 发起投递。服务校验体积上限、事件字段以及原始字节串的 `X-Hub-Signature-256`，使用 HMAC-SHA256 并以恒定时间比较摘要，验证先于解析与入队。HTTPS 证书与 HMAC 密钥在 ECS 私有配置管理。
2. 成功验签后分配单调 `sequence`，按 `X-GitHub-Delivery` 去重并事务写入。轻量指针保留 Delivery、时间、仓 ID 与 `owner/repo`、事件及 action、对象类型与编号、观察到的 head SHA、评论或 review ID、变更版本或必要的最小事件标记。对 `pull_request.closed`，签名载荷原有的 `closed_at` 与 `merged` 是必存字段，用于绑定关闭轮次，本机再与实时状态对账。原文和凭据不落队列。审批正文、actor 权限、当前标签、Project 字段及 PR 状态由本机通过 GitHub 回源。仅在持久提交后返回 2xx，失败返回非 2xx，运维按 GitHub 交付记录补投失败请求。
3. Mac 主动发起鉴权 TLS 请求。`GET /v1/events?after=<sequence>` 支持长轮询或 `Accept: text/event-stream` 的 SSE，事件 ID 为 `sequence`。本机先把每条指针纳入持久本地收件箱，再以 `POST /v1/ack` 提交已连续落盘的最高 `sequence`。ACK 按同一消费者单调推进，重复 ACK 返回同一状态。断开后以最后持久化位置重拉，重复入站由本机 Delivery 唯一键吸收。
4. 每个实例使用独立消费者凭据，拉取及 ACK 核对消费者身份与已发范围。服务保留未 ACK 的队列，按容量告警和背压，已 ACK 指针按保留窗口回收并保留去重收据覆盖重投窗口。游标落在已回收范围时返回明确错误，由操作者对账，避免静默跳过。公共入口做请求速率控制，日志排除密钥、签名、正文及仓库私有上下文。

ECS 的业务边界止于验签、持久排队和交付确认。Mac 本地先匹配活跃订阅，命中则确定性直投并禁止唤醒外环模型。未命中的新事件交由配置路由，需代理的路由再生成已校验的信封。 [订阅与投递](control-execution-protocol.md#订阅与投递)

## Bucket conversation 与 Active Ledger

- **Bucket** 是本机控制面按 UTC 小时登记的 Pi Durable `conversation`。第一条控制面记录入账时，以 `YYYY-MM-DDTHH:00:00Z` 关联当前小时的会话，并保存当前 Active Ledger 快照，包含未完事务的摘要、Phase、等待条件和工作会话。重启复用同小时的会话，空小时不补建。
- **入账范围**包括 `EXEC`、`CONSULT`、`REVIEW`、`NOTIFY`、`SILENT` 路由决定，事务创建和派发，命名 Phase、通用 `Handoff` 交接、完成、阻塞、换代与恢复，审批请求、接受的决定（含多选项与文本回复）和失效，以及已有回执的 Discord 控制面通知、交接呈现、审批呈现和阻塞消息。心跳和独立 `@bot` 问答不入账。
- **写入与恢复**在同一笔 `events.sqlite3` 业务提交中保存待写条目。条目正文先按控制面已知凭据集合脱敏，包括清理经 Unicode 规范化或被空白、反引号与控制字符分隔的凭据。凭据集合未就绪时用脱敏占位符代替正文。脱敏后的正文以完整 UTF-8 码点截断至 16 KiB，超限时记录 `truncated` 和截断前的 `originalBytes`。Pi Durable 在同一笔提交中追加 `discord.bucket-entry` 和跨小时语义键收据，全程无需模型。控制面仅在 Pi 提交后确认待写记录，跨库中断后重放原收据。Web 控制台读取时继续脱敏。 [#26](https://github.com/nantas/discord-bot/issues/26)
- **Active Ledger** 以事务 ID 为主键，记录命名 Phase、状态、等待条件、摘要、会话绑定、版本和更新时间。回调和控制面状态变更提交时更新账项。事务终结后移出 Active Ledger，事务、回调和审批的历史收据保留于 `events.sqlite3`。启动时从台账恢复未完事务。
- **边界切换**以 Pi Durable 接纳条目时的当前 UTC 小时为准。迟到的回调、审批和通知保留原事务 ID 与事件时间，追加到当前会话，历史会话及其快照保持原样。跨小时重放已入账条目时，补齐原会话的记录指针并确认待写记录。控制面在已有的当前 Bucket 中按版本刷新 Pi 快照，并在 Pi 提交后更新 `hourly_buckets.ledger_version`。实时读取以 SQLite Active Ledger 为准。`hc`、GitHub 和 Discord 副作用另按协议对账。
- **Discord Thread** 仅是 Discord 消息的呈现位置。初始 Discord 呈现支持 `daily` 按配置时区在有内容时复用当天线程，或 `channel` 直发主频道。`hourlyThreads.enabled` 预留且默认关闭，常态无每小时空 Thread。审批始终按持久审批 ID 查找，Thread 和 Bucket 可以各自轮换。Discord 与 GitHub 入口均回读当前对象及事务，审批没有固定到期时间或定时催办。 [双入口审批](control-execution-protocol.md#discord-与-github-审批)

### Discord 消息状态与入口

`transactions.object_title` 保存 GitHub 对象标题。`presentation_slots` 记录线程内卡片、摘要和更新次数，`presentation_pending` 在 Discord 回复丢失时保留待对账投影。消息映射记录 `legacy` 或 `v2` 格式。可操作审批经按钮、原生 Modal 或提及命令汇入同一版本校验和持久收据。`/inbox` 从 SQLite 读取当前待办并私下回复，技术详情按需展示证据。

## 本机只读 Web 控制台

`web/` 使用本机 HTTP，仅监听 IPv4 `127.0.0.1`。原生入口 `discord_bot.ts` 固定传入 `requireViewerAuth: false`，页面和数据接口免登录，`POST /v1/auth/session` 和 `POST /v1/auth/logout` 返回 `404`。viewer 登录由程序启动选项 `requireViewerAuth: true` 启用，实例和全局配置均无此字段。独立本地测试入口显式调用 `startWebConsole({ ..., requireViewerAuth: true })`，验证以 viewer 凭据换取短期会话 Cookie，以及会话到期时关闭 SSE 并要求重新登录。

原生模式下，配置了 `web.secretRef` 且解析失败时，页面壳仍返回 `200`，快照、Raw JSON 和 SSE 返回 `503 viewer_unavailable`。操作员凭据或 relay 凭据刷新值解析失败时，只略过该次无法解析的值，数据读取继续使用已解析的值脱敏。服务严格校验 Host 与请求来源，禁用跨域和共享缓存，viewer 登录凭据通过请求体提交。viewer 能看到已提交上下文和 transcript，包括可追溯的工具输出。外部正文按纯文本数据渲染。回调令牌与 viewer 凭据隔离。

页面从 `GET /v1/view/snapshot` 获取当前 Bucket、Active Ledger、活跃订阅和命名 Phase，按需分页查看上下文、消息、工具结果及历史 transcript。`GET /v1/view/events` 以单调序号推送已提交状态变化，使用 `Last-Event-ID` 恢复。游标过期时重取快照并从其版本继续，避免快照和实时流之间漏更新。断开只释放 viewer 连接，不中止任何任务。接口只提供读取，审批始终由 Discord 或 GitHub 进入持久审批逻辑。

只读 viewer 与关闭连接不影响工作借鉴 `disler/durable-pi`，命名 Phase、checkpoint 收据与结构化交接取自相同实践。认证、仅绑定回环地址和跨工作仓通信由本设计约定。 [Durable Pi 实战](repo://my-wiki/20-synthesis/digest/讲座/IndyDevDan/near-the-loop/durable-pi.md) · [IndyDevDan 模式整理](repo://my-wiki/20-synthesis/design-docs/durable-agents/stacks/indiedevdan-patterns.md)
