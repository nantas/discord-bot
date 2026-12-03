# 本机只读 Web 控制台运维

## 触发条件与输入

启动、巡检、排查或验收本机 `web/` 时使用。记录目标 Bot 实例、运维人员确认的监听端口和相关 Issue。验收结果须覆盖回环监听、访问控制、只读边界和 SSE 恢复。 [当前基线](../../../../STATUS.md) · [服务实现](../../../../web/server.ts)

## 业务步骤

1. **确认范围与授权。** 只读巡检可直接检查已运行实例。真实环境启动、重启、部署、迁移及正式凭据或配置变更须先取得明确授权。联调用自造配置和凭据。禁止读取或输出 `settings*.json`。真实凭据仅由获授权的操作者在本机表单输入，代理不得读取或输出。凭据、会话 cookie 和私有 transcript 禁止写入 Git、Issue 或日志。 [仓库约定](../../../../AGENTS.md)
2. **检查宿主进程和监听。** 在 macOS Aqua 登录会话中检查本机 Bot。使用 LaunchAgent 的实例可用下列命令查看 PID 和退出状态。`startWebConsole` 随原生 Bot 启动，无独立 CLI。获准手动启动时，在仓库根目录用 Node.js 24 运行 `node discord_bot.ts --instance "$instance_config"`，其中 `instance_config` 为运维人员提供的私有实例文件路径。已有实例运行时沿用其进程。将 `web_port` 设为运维人员确认的 `config.global.webListener.port`。`5432` 是基线目标，验收采用实际配置。核对 `lsof` 中 LISTEN 的 PID 属于目标 Bot，且地址仅为 IPv4 `127.0.0.1`。无监听时检查原生启动路径、脱敏启动错误和端口占用。 [原生运行手册](../../../../docs/native-runtime.md)

   ```bash
   launchctl list | awk '$3 == "com.nantas.discord-bot" {print $1, $2, $3}'
   lsof -nP -a -iTCP:"$web_port" -sTCP:LISTEN
   ```

3. **验证访问与可选会话。** 用浏览器访问 `http://127.0.0.1:<实际端口>/`。原生 `node discord_bot.ts --instance` 固定传入 `requireViewerAuth: false`，页面、快照、Raw JSON 和 SSE 免登录，`POST /v1/auth/session` 和 `POST /v1/auth/logout` 返回 `404`。配置了 `web.secretRef` 且解析失败时，页面壳仍返回 `200`，快照、Raw JSON 和 SSE 返回 `503 viewer_unavailable`。此时请运维人员检查 viewer 凭据引用及运行时访问权限。操作员凭据或 relay 凭据刷新值解析失败时，只略过该次无法解析的值，数据读取继续使用已解析的值脱敏。检查响应使用 `Cache-Control: no-store`，请求须通过严格 `Host` 校验及同源检查。

   可选登录由程序启动选项决定。用第 6 步的本地测试入口显式调用 `startWebConsole({ ..., requireViewerAuth: true })`，核对未登录读取返回 `401`。通过 `POST /v1/auth/session` 提交测试凭据，核对返回的短期 `durable_web_viewer` Cookie 带 `HttpOnly` 和 `SameSite=Strict` 属性。核对登录与退出均要求匹配的 `Origin` 以防 CSRF，凭据只通过请求体提交。再确认 `POST /v1/auth/logout` 撤销会话，会话到期关闭 SSE，继续读取须重新登录。
4. **验证只读边界。** 用 `GET /v1/view/snapshot` 核对 Bucket、Active Ledger、活跃订阅和 Phase，再通过详情查看分页上下文与 transcript。用本地测试确认 `/v1/view/*` 仅允许 `GET`。其他方法应返回 `405`。核对外部内容按纯文本显示，认证材料已脱敏。审批通过 Discord 或 GitHub 处理。配置 `web.operatorSecretRef` 后，`POST /v1/operator/transactions/retry` 在 `callbackListener` 端口接受独立操作员 Bearer 凭据。在 Web 控制台端口调用该路径返回 `404`。操作员凭据引用及其解析值均须与只读 viewer 对应项不同。
5. **验证 SSE 和断线恢复。** 在浏览器网络面板观察 `GET /v1/view/events`，核对 `text/event-stream` 和已提交变更的事件 ID。关闭观察页面，再打开页面，核对重新读取的快照反映后台事务继续推进。没有在途事务时，用下一步的测试数据验证。用本地测试核对重连时 `Last-Event-ID` 优先于查询参数 `cursor`，过期游标收到 `resync` 后重取快照并从新快照的游标续连。客户端断开只释放订阅，后台工作继续。
6. **运行本地验收。** 从仓库根目录运行以下命令。记录通过数和失败项，存留脱敏证据。使用 [verify-web-console](../../verify-web-console/SKILL.md) 在真实浏览器核验 Timeline 连续心跳折叠结果及最新代表收据的 Raw JSON；逐条保留及从事务上下文打开早期收据的 Raw JSON 由本步本地 Node 测试核验。 [控制台测试](../../../../web/web_console.test.ts)

   ```bash
   node --test --test-timeout=10000 web/web_console.test.ts
   ```

7. **移交代码修复。** 若需改代码，按仓库约定在 `~/worktrees/discord/<名称>` 或当前由 `wt` 管理的隔离工作树使用 `fix/<名称>` 或 `feat/<名称>` 分支处理。附上脱敏复现、预期结果和测试结果。重跑控制台测试、`npm run typecheck` 和 `npm test`。 [领域包](../SKILL.md#domain-gates)

## 交付条件

- 记录目标实例、监听地址和 PID、鉴权与只读检查、SSE 重连结果。证据包含实际命令、退出码和脱敏结果。
- 需要真实 Chrome 验收时，附实际执行的功能、视口和 `report.json` 路径。
- 需要代码修复时，移交脱敏复现、预期结果和本地检查结果。
