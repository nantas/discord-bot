# 云端 GitHub Webhook 收件箱

阿里云 ECS 运行此目录的 TypeScript 源码和 Node.js 24。ECS 不放模型、工作仓代码或 GitHub 执行凭据。收件箱只做验签、事件指针排队和消费确认。本机 Mac 通过 HTTPS 主动拉取，负责回源、路由和执行。

## 启动

将 `server.ts`、`store.ts`、`pointer.ts` 放在同一目录。进程只使用 Node.js 内置模块，无需安装 npm 包。由服务管理器以专用非 root 用户运行 `node /opt/relay/server.ts`。在私有服务环境中注入以下配置。

| 变量 | 用途 |
| --- | --- |
| `RELAY_DB_PATH` | 持久本地磁盘上的绝对路径，例如 `/var/lib/github-relay/inbox.sqlite3`。预建父目录并限制到运行用户。SQLite 使用 WAL 和 `synchronous=FULL`，同一数据库运行一个 relay 进程。 |
| `RELAY_WEBHOOK_SECRET` | 与 GitHub webhook 配置一致的签名密钥。 |
| `RELAY_CONSUMER_ID` | 每个实例的单一消费者身份，限 1–128 位字母、数字、点、下划线和连字符。与数据库永久绑定。 |
| `RELAY_CONSUMER_TOKEN` | 本机持有的高熵 Bearer 令牌，独立于 webhook 密钥。轮换令牌时保留消费者 ID 和数据库。 |
| `RELAY_PORT` | 回环监听端口，默认 `8080`。 |
| `RELAY_TRUST_PROXY` | 默认 `0`，按 TCP 对端地址限流。生产 ECS 使用 `1`，信任单个回环代理传入的 `X-Forwarded-For` 最右侧客户 IP。 |

在 ECS 上用反向代理终止 TLS 并转发到 `127.0.0.1`。将 GitHub 仓库 webhook 的目标设置为 `https://<域名>/v1/github/webhook`，内容格式选 `application/json`。代理保持原始请求字节，转发 GitHub 签名头和消费鉴权头，将请求体上限与 relay 对齐，将读取超时设为超过 20 秒。生产 ECS 的反向代理必须在转发 webhook 前按 GitHub Meta API（`GET https://api.github.com/meta`）的 `hooks` 网段执行来源 IP 允许列表，并定期更新。对 webhook 按来源设置连接与请求速率上限。代理必须用自己看到的客户 IP 覆写 `X-Forwarded-For`，并开启 `RELAY_TRUST_PROXY=1`，让 relay 使用该地址做独立限流。上述来源限制只作用于 webhook 路径，消费者继续通过自己的令牌鉴权。关闭正文、请求头与 URL 查询串的日志采集。监控 `GET /healthz` 的 `capacity`，同时监控磁盘空间和 `relay_capacity`、`relay_request_failed`、`relay_maintenance_failed` 等结构化日志。健康检查在队列满时仍返回 200，让消费者继续拉取并 ACK。

| 可选环境变量 | 默认值 |
| --- | --- |
| `RELAY_MAX_BODY_BYTES` | `2097152`（2 MiB） |
| `RELAY_MAX_EVENTS` | `20000` 条存留指针 |
| `RELAY_MAX_RECEIPTS` | `100000` 条 Delivery 收据 |
| `RELAY_EVENT_RETENTION_MS` | `86400000`（ACK 后 24 小时） |
| `RELAY_RECEIPT_RETENTION_MS` | `604800000`（指针回收后 7 天） |
| `RELAY_WEBHOOK_SOURCE_RATE` | 每个来源在读取请求体前每秒 `20` 个请求，突发容量同值 |
| `RELAY_WEBHOOK_RATE` | 验签成功后，全实例每秒 `20` 个请求，突发容量同值 |

容量达到任一上限的 80% 时产生告警。达到上限后，新投递返回 `503 queue_full`。收取 webhook 请求体前先检查每个来源的速率和并发。每个来源最多同时收取 4 个请求体，超出返回 `429 too_many_source_webhooks`。全实例同时收取最多 16 个，超出返回 `503 too_many_webhook_requests`。超过任一速率额度返回 `429 rate_limited`。验签成功后才消耗全实例的已验签额度。每个来源的限流记录最多保留 1024 个，超出时淘汰最久未用且无在途请求体的记录。运维在 GitHub 的 Recent Deliveries 中检查失败并补投。未 ACK 的指针和相应收据始终保留。已 ACK 指针和过期收据在启动时、入队时及每 30 秒回收。收据过期后同一 Delivery 可重新入队，本机可按 Delivery 去重。

## HTTP 协议

- `POST /v1/github/webhook` 需要 `X-GitHub-Delivery`、`X-GitHub-Event` 和 `X-Hub-Signature-256`。成功返回 `{ "sequence": 1, "duplicate": false }`（202），保留窗口内重投返回原序号及 `"duplicate": true`（200）。成功响应前队列与去重收据已提交。
- `GET /v1/events?after=0` 按 `sequence` 升序返回 `{ "events": [...], "nextAfter": 1 }`。`after` 从 0 开始，后续使用本机已连续落盘的序号。可选 `limit` 范围 1–100，默认 100。`wait` 单位为秒，范围 0–20，默认 20，0 表示立即返回。一批为空时 `nextAfter` 等于请求的 `after`。游标高于此消费者曾获发的序号时返回 `409 cursor_not_delivered` 和 `maxAfter`。游标低于已回收的最高序号时返回 `410 cursor_expired` 和 `minAfter`，操作者先对账，再决定是否从该边界续拉。
- `POST /v1/ack` 接收 JSON `{ "sequence": 1 }`，返回当前 `{ "acknowledged": 1 }`。本机在连续持久化到该序号后提交 ACK。重复或晚到的较旧 ACK 返回当前值。超出已获发范围返回 `409 ack_not_delivered` 和 `maxSequence`。

拉取和 ACK 都带 `Authorization: Bearer <token>` 和 `X-Relay-Consumer: <consumer-id>`。relay 在发送每批响应前持久记录其最高序号。连接断开时，以本机最后持久化的游标重拉。

每条指针含 `sequence`、`deliveryId`、`receivedAt`（UTC）、`repository: { id, fullName }`、`event` 及可选 `action`。`object.kind` 为 `issue`、`pull_request` 或 `repository`，仅 Issue 和 PR 带 `object.number`。适用时附带 `headSha`、`commentId`、`reviewId`、`updatedAt`。`pull_request.closed` 附带签名原文中的 `closed_at`（保留字符串表示）和 `merged`（布尔值），由本机对账关闭轮次。队列只含这些字段及消费和去重所需的标识与时间。正文、签名和密钥均留在内存中的请求处理路径。
