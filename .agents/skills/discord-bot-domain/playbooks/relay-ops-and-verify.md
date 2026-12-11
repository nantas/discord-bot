# Relay 运维与验证

适用于阿里云 ECS 上的 `relay/` 收件箱和前置 Caddy。记录实例、域名和实际操作，按领域门禁处理生产变更。 [领域门禁](../SKILL.md#domain-gates) · [Relay README](../../../../relay/README.md)

## 健康与代理

1. 请求 `GET /healthz`，记录 HTTP 状态、`status` 和 `capacity`。队列满时仍可返回 `200`，用 `capacity` 判断余量。检查数据库磁盘空间和 `relay_capacity`、`relay_request_failed`、`relay_maintenance_failed` 日志。
2. 核对 Caddy TLS 转发到 `127.0.0.1`。读取超时大于 20 秒，请求体上限与 `RELAY_MAX_BODY_BYTES` 一致。按 GitHub Meta API 的 `hooks` 网段核对 `POST /v1/github/webhook` 的来源白名单。该路由按来源限制连接与请求速率。代理保留原始请求字节和签名及鉴权所需的头，覆盖 `X-Forwarded-For`，关闭正文、请求头和查询串采集。
3. 获准部署或重启时，核对服务管理器使用专用非 root 用户，数据库位于持久本地磁盘上的私有目录，且由单进程使用。单个回环 Caddy 前置时启用 `RELAY_TRUST_PROXY=1`。请操作者在私有服务环境核对签名密钥、独立消费令牌和数据库绑定的消费者 ID。部署后复查 `/healthz` 与 Caddy 代理。 [服务启动参数](../../../../relay/README.md#启动) · [领域红线](../SKILL.md#redlines)

## 消费与游标对账

通过脱敏日志、持久收据、`/healthz` 和 GitHub Recent Deliveries，沿同一 Delivery 核对验签入队、本地落盘及 ACK。`GET /v1/events` 推进 relay 的 `delivered`，ACK 推进 `acknowledged`，使事件进入保留窗口。额外诊断消费者可能提前确认尚未落盘的事件，导致本机续拉时漏收。手工拉取和 ACK 只用自造凭据在隔离 relay 演练。 [生产访问边界](../SKILL.md#redlines) · [HTTP 协议](../../../../relay/README.md#http-协议)

| 现象 | 对账方法 |
| --- | --- |
| 任一容量达到 80% 或投递返回 `503 queue_full` | 观察现有消费者的拉取和 ACK，从 Recent Deliveries 列出失败投递。容量恢复后由获授权的操作者按对账结果补投，并核对入队及本地落盘 |
| Relay 返回 `410 cursor_expired` | HTTP 响应的 `minAfter` 为保留边界。本机记录 `cursor_expired (<序号>)` 后自动调用 `resumeRelayAt(boundary)` 并重试。只有本机 `persisted` 与 `acknowledged` 相同且落后于边界时才更新两者。续拉后用边界、本机持久收件和 Recent Deliveries 核对遗漏，经授权按缺口补投 |
| Relay 返回 `409 cursor_not_delivered` 或 `409 ack_not_delivered` | HTTP 响应分别用 `maxAfter`、`maxSequence` 报告边界，本机将其记录为 `cursor_ahead (<序号>)`。消费循环重试并保留原游标。用记录的序号核对本机游标、消费者身份、目标实例和已发范围，确认差异后再由获授权的操作者处理 |

本地 `node cli.ts status --state-dir "$state_dir" --json` 读取 `event_cursors`。消费记录 `relay:cursor` 的 `cursor_value` 保存 `persisted` 和 `acknowledged`。GitHub 去重键记录在同表，由 `source` 区分。记录已确认的入队、落盘和 ACK，列出剩余缺口。修复后运行 `node --test --test-timeout=15000 relay/relay.test.ts event_bus.test.ts vertical_e2e.test.ts`。 [本机账本](durable-agent-ops.md#sqlite-账本与恢复) · [本机工作树路径](durable-agent-ops.md#本机环境与代码修复) · [领域验证矩阵](../SKILL.md#按改动路由的验证矩阵)
