# 本机只读 Web 控制台运维

记录目标 Bot 实例、操作者确认的端口和相关 Issue。控制台随原生 Bot 启动。无监听时走本机运维的就绪检查。 [本机 Durable Agent 运维](durable-agent-ops.md#日常只读巡检) · [领域红线](../SKILL.md#redlines)

## 监听与读取鉴权

1. 将 `web_port` 设为操作者确认的端口。运行 `lsof -nP -a -iTCP:"$web_port" -sTCP:LISTEN`，核对 PID 属于目标 Bot，监听地址为 `127.0.0.1`。
2. 访问 `http://127.0.0.1:<端口>/`。原生实例免 viewer 登录，快照、Raw JSON 和 SSE 可直接读取。`web.secretRef` 已配置但解析失败时，页面壳返回 `200`，数据端点返回 `503 viewer_unavailable`。请操作者核对凭据引用及运行时访问权限。核对 `Cache-Control: no-store`、严格 `Host` 校验和同源检查。
3. 用自造数据启动 `requireViewerAuth: true` 测试实例，确认未登录读取返回 `401`。验证 `POST /v1/auth/session` 和 `POST /v1/auth/logout` 要求同源。登录 Cookie 带 `HttpOnly` 与 `SameSite=Strict`，退出或会话过期后 SSE 断开并要求重新登录。原生免登录实例的这两个端点返回 `404`。 [HTTP 测试](../../../../web/web_console.test.ts)

## 快照与事务详情

- 用 `GET /v1/view/snapshot` 核对 Bucket、Active Ledger、活跃订阅及 Phase。检查 `slots` 的全局和咨询用量、持有者与停滞数，再核对排队事务的 `queuePosition` 和 `queueBlockReason`，以及事务的 Herdr 状态、活跃子终端、观测时间和停滞原因。按本机运维剧本解释这些字段。 [槽位与停滞巡检](durable-agent-ops.md#日常只读巡检)
- 在真实实例上，代理只核对获准查看的脱敏 `sessions` 元数据，包括 `generation`、`terminal`、时间戳与计数。禁止读取私有 transcript。 [领域红线](../SKILL.md#redlines)
- 用本地测试确认 `/v1/view/*` 对非 `GET` 请求返回 `405`。核对外部内容以纯文本渲染，Raw JSON 和详情经过脱敏。操作员恢复入口位于回调监听端口，在控制台端口应返回 `404`。 [操作员恢复](durable-agent-ops.md#sqlite-账本巡检在线恢复与授权离线清理)

## Bucket 与频道对话的时区显示

`dialogue_buckets.utc_hour` 保存的是 `bucket_schedule.ts` 按北京 8 窗口算出的窗口起点（`2026-01-01T00:00:00Z` 对应 `08:00 至 12:00（UTC+8）`）。当前控制台只显示这条 UTC 窗口键字符串，不渲染北京时区的窗口标签。核对时以 UTC 键为准，不要按本地时间或窗口标签判断；展示本地标签属于产品改动，需要单独立项。 [verify-web-console 功能图](../../verify-web-console/features/hourly-buckets.md)

## SSE 与重新连接

1. 在浏览器网络面板观察 `GET /v1/view/events`，核对 `text/event-stream` 和已提交变更的事件 ID。
2. 关闭观察页再打开，核对新快照反映后台事务已经推进。无在途事务时用隔离测试数据复现。
3. 用本地测试核对 `Last-Event-ID` 优先于查询参数 `cursor`。过期游标收到 `resync` 后重取快照，用新快照游标续连。

## 验收证据

分两层取证，两层都要跑；任一层缺失只算部分验证：

- **HTTP 与协议层**（`web/web_console.test.ts`，`node --test`）：`requireViewerAuth: true` 的未登录 `401`、同源登录与退出、`HttpOnly` 与 `SameSite=Strict` Cookie、SSE 的 `Last-Event-ID` 优先于查询参数 `cursor`、过期游标 `resync` 后重取快照、`/v1/view/*` 非 `GET` 的 `405`、`web.secretRef` 解析失败时的 `503 viewer_unavailable`、分页边界与脱敏。只在隔离实例选择旧代会话、查看 transcript 并核对分页也在这里做。用合成数据的 HTTP 测试覆盖浏览器夹具缺少的代际与清理后场景，核对 worktree 回收后留存的 Pi session 仍可读，旧代和现任会话的内容各归其代。逐条收据及从事务上下文打开早期收据同样由 Node 测试验证。这些属于鉴权与协议约束，浏览器旅程无法替代。
- **真实 Chrome 旅程**（`.agents/skills/verify-web-console/scripts/verify-web-console drive --feature all`）：用 `launch` 启动合成数据隔离实例，在 1440×900、1024×768、390×844 三档核对页面宽度、SSE 连接、执行槽位用量与停滞徽标、槽位表的跳转、控制面总账筛选、收件筛选与三种 ACK、排队与等待审批、Herdr 状态、多代会话历史、审批与审计上下文、频道对话 Bucket，以及关闭按钮与 Escape 两条 Raw JSON 路径的载荷释放和焦点回归。
- 启动后先跑 `doctor`：需输出 `healthy`，并报告 Python 与 Playwright 的解析方式（本机 `python3` 缺 Playwright 时，驱动自动以 `uv run --with 'playwright>=1.49' python3` 接管）、Google Chrome 路径、`lsof` 路径与指纹文件清单。记录实例 URL、监听地址与 PID、指纹、功能与视口覆盖率及 `report.json` 路径。
- 每次尝试都跑 `cleanup`，并确认没有残留 fixture 服务或 headless Chrome 进程。 [领域验证矩阵](../SKILL.md#verification) · [verify-web-console](../../verify-web-console/SKILL.md)
