# 本机只读 Web 控制台运维

启动、巡检、排查或验收本机 `web/` 时使用。验收结果须覆盖回环监听、鉴权只读和 SSE 恢复。 [当前基线](../../../../STATUS.md) · [服务实现](../../../../web/server.ts)

## 执行步骤

1. **确认范围与授权。** 只读巡检可直接检查已运行实例。真实环境启动、重启、部署、迁移及正式凭据或配置变更须先取得明确授权。联调用自造配置和凭据。禁止读取或输出 `settings*.json`。真实凭据仅由获授权的操作者在本机表单输入，代理不得读取或输出。凭据、会话 cookie 和私有 transcript 禁止写入 Git、Issue 或日志。 [仓库约定](../../../../AGENTS.md)
2. **检查宿主进程和监听。** 在 macOS Aqua 登录会话中检查本机 Bot。使用 LaunchAgent 的实例可用下列命令查看 PID 和退出状态。`startWebConsole` 随原生 Bot 启动，无独立 CLI。获准手动启动时，在仓库根目录用 Node.js 24 运行 `node discord_bot.ts --instance "$instance_config"`，其中 `instance_config` 为运维人员提供的私有实例文件路径。已有实例运行时沿用其进程。将 `web_port` 设为运维人员确认的 `config.global.webListener.port`。`5432` 是基线目标，验收采用实际配置。核对 `lsof` 中 LISTEN 的 PID 属于目标 Bot，且地址仅为 IPv4 `127.0.0.1`。无监听时检查原生启动路径、脱敏启动错误和端口占用。 [原生运行手册](../../../../docs/native-runtime.md)

   ```bash
   launchctl list | awk '$3 == "com.nantas.discord-bot" {print $1, $2, $3}'
   lsof -nP -a -iTCP:"$web_port" -sTCP:LISTEN
   ```

3. **验证鉴权和会话。** 用浏览器访问 `http://127.0.0.1:<实际端口>/`。未登录时 `GET /` 显示登录页并返回 `401`。快照和 SSE 请求也返回 `401`。由获授权的操作者在登录表单输入 `web.secretRef` 对应的 viewer 凭据。`POST /v1/auth/session` 换取带 `HttpOnly` 和 `SameSite=Strict` 属性的短期 `durable_web_viewer` cookie。`POST /v1/auth/logout` 撤销会话。退出后再次读取应返回 `401`。凭据仅通过请求体提交，禁止放入 URL。检查响应使用 `Cache-Control: no-store`。请求须通过严格 `Host` 校验及同源检查。登录和退出须携带匹配的 `Origin`。登录返回 `503 viewer_unavailable` 时，请运维人员检查 viewer 凭据引用及运行时访问权限。
4. **验证只读边界。** 登录后用 `GET /v1/view/snapshot` 核对 Bucket、Active Ledger、活跃订阅和 Phase，再通过详情查看分页上下文与 transcript。用本地测试确认 `/v1/view/*` 仅允许 `GET`。其他方法应返回 `405`。核对外部内容按纯文本显示，认证材料已脱敏。审批通过 Discord 或 GitHub 处理。可选 `web.operatorSecretRef` 为独立操作员重试回调端点 `POST /v1/operator/transactions/retry` 提供凭据。该引用及其解析值均须与只读 viewer 对应项不同。
5. **验证 SSE 和断线恢复。** 登录后在浏览器网络面板观察 `GET /v1/view/events`，核对 `text/event-stream` 和已提交变更的事件 ID。关闭观察页面，再登录或用仍有效的会话打开页面，核对重新读取的快照反映后台事务继续推进。没有在途事务时，用下一步的测试数据验证。用本地测试核对重连时 `Last-Event-ID` 优先于查询参数 `cursor`，过期游标收到 `resync` 后重取快照并从新快照的游标续连。会话到期时流关闭，重新登录后才能继续读取。客户端断开只释放订阅，后台工作继续。
6. **运行本地验收。** 从仓库根目录运行以下命令。记录通过数和失败项，存留脱敏证据。 [控制台测试](../../../../web/web_console.test.ts)

   ```bash
   node --test --test-timeout=10000 web/web_console.test.ts
   ```

7. **移交代码修复。** 若需改代码，按仓库约定在 `~/worktrees/discord/<名称>` 下的 `fix/<名称>` 或 `feat/<名称>` 隔离工作树处理。附上脱敏复现、预期结果和测试结果。依次实施、独立审查、修复和复审。重跑控制台测试、`npm run typecheck` 和 `npm test`。 [Bot mode 仓库门禁](../SKILL.md#仓库门禁)
