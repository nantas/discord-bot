# Relay 运维与验证

## 触发条件与输入

维护、排障、测试或核验获授权的阿里云 ECS 部署时使用本剧本。`relay/` 是 GitHub Webhook 薄收件箱，负责验签、持久化事件指针和消费确认。本机经 HTTPS 主动拉取。输入包括目标实例、域名、相关 Issue 与所需操作。 [Relay README](../../../../relay/README.md)

## 业务步骤

1. **确认目标和操作模式。** 记录目标实例及域名，选择本地验证、只读健康检查或生产 ECS 变更。实际部署、重启、迁移或变更正式凭据及配置前，停在当前步骤并取得用户明确授权。
2. **建立本地基线。** 在仓库根目录用 Node.js 24 运行 `node --test --test-timeout=10000 relay/relay.test.ts`。如改动了 TypeScript 文件，再运行 `npm run typecheck`。记录退出码和失败测试。
3. **检查健康、容量和代理。** 向目标实例发出 `GET /healthz`，记录 HTTP 状态及响应中的 `status` 和 `capacity`。队列满时仍返回 200，按 `capacity` 判断余量。检查数据库所在磁盘的可用空间和 `relay_capacity`、`relay_request_failed`、`relay_maintenance_failed` 等结构化日志。核对单个 Caddy TLS 代理转发至 `127.0.0.1`，读取超时大于 20 秒，请求体上限与 relay 的 `RELAY_MAX_BODY_BYTES` 一致。按 `GET https://api.github.com/meta` 的 `hooks` 网段核对来源 IP 白名单，范围仅为 `POST /v1/github/webhook`。核对该路由按来源设置了连接数和请求速率上限。确认代理保留原始请求字节和签名及鉴权所需的头，覆写 `X-Forwarded-For`，关闭正文、请求头和 URL 查询串采集。记录证据时排除密钥和令牌。
4. **观察生产消费并对账。** 生产消费验证仅观察现有已配置的 Bot 消费者，通过脱敏日志、持久收据、`/healthz` 和 GitHub Recent Deliveries 核对验签后入队、`event_inbox` 落盘及 ACK。禁止代理获取、打印或使用真实 relay 令牌或 Webhook 密钥。
   - `GET /v1/events` 有持久副作用。发出新一页会推进服务端的 `delivered`，成功 ACK 会推进 `acknowledged`，使已确认事件进入保留窗口。诊断客户端即使另存副本，也可能在生产 Bot 写入 `event_inbox` 前确认事件。事件回收后，Bot 续拉可能遇到 `410 cursor_expired` 并漏收事件。
   - 手工拉取和 ACK 只在使用自造凭据的隔离本地 relay 实例演练。用 `GET /v1/events?after=<cursor>` 长轮询，`wait` 为 0–20 秒，`limit` 为 1–100。断开后从最后连续落盘的游标重拉，连续落盘后用 `POST /v1/ack` 提交 `{ "sequence": N }`。两种请求均带 `Authorization: Bearer <token>` 和 `X-Relay-Consumer: <consumer-id>`。
   - 任一容量达到 80% 时，从 `/healthz`、脱敏日志和持久收据观察现有 Bot 的拉取与 ACK。新投递遇到 `503 queue_full` 时继续观察现有 Bot 消费，从 Recent Deliveries 核对失败投递。需变更生产状态时，由明确获授权的操作者按对账结果处理。容量恢复后，由该操作者按对账结果补投，并核对入队和本机落盘。
   - 观察到 `410 cursor_expired` 时，以已记录的 `minAfter` 为回收边界，与本机持久收件记录及 Recent Deliveries 对账。由明确获授权的操作者确认缺口后决定是否修复游标或补投。
   - 观察到 `409 cursor_not_delivered` 或 `409 ack_not_delivered` 时，将已记录的 `maxAfter` 或 `maxSequence` 与本机持久记录对账，核对消费者身份、目标实例和已发范围。由明确获授权的操作者按对账结果恢复现有 Bot 消费。
5. **核验获授权的生产部署或重启。** 确认服务管理器用专用非 root 用户运行 `node /opt/relay/server.ts`。使用 Node.js 24，零 npm 依赖，`store.ts`、`pointer.ts` 与入口文件同目录。服务固定绑定 `127.0.0.1`，`RELAY_PORT` 默认 `8080`。
   - 由明确获授权的操作者在私有服务环境注入 `RELAY_DB_PATH`、`RELAY_WEBHOOK_SECRET`、`RELAY_CONSUMER_ID`、`RELAY_CONSUMER_TOKEN`。数据库路径使用持久本地磁盘的绝对路径，父目录预先创建且仅授权运行用户，同一数据库只运行一个 relay 进程。Webhook 密钥与 GitHub 配置一致，消费令牌独立于签名密钥，消费者 ID 与数据库永久绑定。
   - 单个回环 Caddy TLS 代理前置时设 `RELAY_TRUST_PROXY=1`。复核第 3 步的代理配置。部署或重启完成后复查 `/healthz` 的状态与容量，确认日志和 Git 中无密钥及令牌。
6. **转入代码改动。** 根因需要修改 `relay/` 时，在 `~/worktrees/discord/<名称>` 下的隔离工作树使用 `fix/<名称>` 或 `feat/<名称>` 分支实施。记录脱敏复现条件，按原验收判据复测。完成后运行 `node --test --test-timeout=10000 relay/relay.test.ts`、`npm run typecheck` 和 `npm test`。 [领域包](../SKILL.md)

## 交付条件

- 记录目标、实际命令、退出码和脱敏结果。生产巡检记录 `/healthz` 的 HTTP 状态、`status` 和 `capacity`，及适用的代理与磁盘检查结果。
- 消费或游标故障附已确认的入队、落盘、ACK 对账结果及待处理缺口。获准处理生产状态时附授权与处理后证据。
- 需要代码修复时，附脱敏复现条件和本地检查结果。
