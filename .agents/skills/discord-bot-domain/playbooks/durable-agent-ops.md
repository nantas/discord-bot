# 本机 Durable Agent 运维

## 触发条件与输入

在 macOS Aqua 登录会话中启动、巡检、恢复或验证 `discord_bot.ts --instance` 时使用。验收时确认实例就绪，并用同一条 Delivery 或事务 ID 串起 relay、本地收件、路由与预期结果。 [临时交接入口](../../../../AGENTS.md#新会话阅读顺序) · [原生运行说明](../../../../docs/native-runtime.md)

## 业务步骤

1. **确认目标和授权。** 记录目标实例、症状、预期结果和相关 Issue。只读巡检可直接进行。真实实例启动、停止、重启、迁移、正式配置或凭据变更，以及触发真实测试事件，须取得明确授权。使用自造配置进行本地复现。 [运维验收 #11](https://github.com/nantas/discord-bot/issues/11)

2. **执行启动前检查。** 在仓库根目录、以 Aqua 登录用户检查 `node --version` 和 `command -v node hc gh`。确认 Node.js 为 24，用户 LaunchAgent 注入运行所需环境，并能访问登录 Keychain、Magpie、`hc`、`gh` 和受信 worktree。将操作者提供的实例文件和状态目录绝对路径分别设为 `instance_config` 和 `state_dir`，只检查文件元数据，例如 `stat -f '%Su %Lp %HT' "$instance_config" "$(dirname "$instance_config")" "$state_dir"`。实例文件须为当前用户拥有的 `0600` 普通文件，父目录须为该用户的私有目录。`stateDir` 须为当前用户拥有的绝对私有目录。用 `df -h "$state_dir"` 检查已存在的状态目录所在磁盘。密钥以 `env:<NAME>` 或 `keychain:<SERVICE>` 引用。禁止读取或输出任何 `settings*.json`、真实私有实例配置、环境变量中的秘密和私有 transcript。启动时由 `readNativeConfig` 校验原生配置。`check_settings.ts` 仅用于旧容器的 `/state/` 配置。

3. **检查 LaunchAgent 或按授权启动。** 从 Aqua 登录会话执行以下检查。按目标实例替换示例标签。仅查看状态、PID 和退出码，避免输出 LaunchAgent 环境。

   ```bash
   agent="gui/$(id -u)/com.nantas.discord-bot"
   (set -o pipefail
    launchctl print "$agent" | awk '/^\t(state|pid|last exit code) = /')
   ```

   在该服务的日志中核对 `discord-project-bot ready`、近期退出原因和错误时间。只记录脱敏摘要。启动已加载但停止的受管实例时使用 `launchctl kickstart "$agent"`。重启前以 `launchctl kill SIGTERM "$agent"` 请求干净退出，确认原 PID 已结束，再检查 LaunchAgent 是否已拉起实例。如果实例仍停止，再执行 `kickstart`。首次安装使用原生运行说明中的用户 LaunchAgent 模板。

   手动验证时，确认无其他实例占用目标目录，再执行 `npm start -- --instance "$instance_config"` 或 `node discord_bot.ts --instance "$instance_config"`。前台用 `SIGINT` 或 `SIGTERM` 干净停止。`runtime.lock` 保证同一 `stateDir` 只有一个进程写入，锁文件存在本身不能证明进程仍持锁。重启复用原目录，独立测试实例使用自己的 `stateDir` 和 Discord 配置。状态库包括 `events.sqlite3`、`discord-ask.messages.sqlite3` 和 `github-discord.<channelId>.sqlite3`。

4. **定位事件、事务或游标故障。** 检查 relay HTTPS 和 Magpie `127.0.0.1` HTTP 的可达性。生产 relay 用 `GET /healthz` 检查可达性。在隔离本地测试实例中，将 `relay_events_url` 设为该实例的 `/v1/events` 地址，运行 `curl -sS --max-time 5 -o /dev/null -w '%{http_code}\n' "$relay_events_url"` 检查无凭据请求。返回 `401` 表示端点可达并要求认证。对已知的 Magpie 回环地址同样检查 HTTP 响应，只验证连通性。遇到运行器无法启动时，核对 LaunchAgent 的 Node 路径和 `PATH` 是否覆盖 `hc`、`gh` 及其子进程依赖。

   按 Delivery 查 relay 接收、本地 `event_inbox`、落盘后 ACK 和路由收据。命中订阅时追踪原 `deliveryRequestId` 及接收确认。涉及事务时核对当前会话与 `generation`、Active Ledger 中的 Phase、checkpoint 和待确认投递或审批。外部动作结果未知时先核对实际收据，再决定能否沿用原请求继续。 [控制与执行协议](../../../../docs/architecture/control-execution-protocol.md)

   对 `cursor_expired` 或 `cursor_ahead`，先只读检查本地游标，并与 relay 上同一消费者的 ACK、已发范围和保留范围对账。对账后从本地最后已提交的游标续拉。若范围无法对齐，保留状态并升级处理。 [Relay HTTP 协议](../../../../relay/README.md)

   ```bash
   sqlite3 -readonly "$state_dir/events.sqlite3" 'SELECT persisted, acknowledged FROM event_cursor;'
   ```

   迁移旧 SQLite 时先获授权并停止旧进程。仍有 WAL 的库使用 SQLite `.backup` 取得一致副本，再按问答库和频道对应关系迁入。

5. **验证结果。** 在仓库根目录用 Node.js 24 运行定向回归。获准进行真机验收时，确认服务就绪，沿测试仓事件核对落盘、ACK、路由及预期的 Discord 通知或事务结果。验证恢复时确认已提交事件未重复推进，未完事务沿原绑定或持久 checkpoint 继续。记录命令、退出码和已脱敏的结果证据。

   ```bash
   node --test --test-timeout=10000 native_runtime.test.ts event_bus.test.ts durable_transactions.test.ts
   ```

6. **将代码缺陷交给隔离工作树流程。** 先在本地整理失败环节、脱敏证据和可复现条件。已获对应 GitHub Issue 的写入授权时，将证据发布到该 Issue。未获授权时在本地交付证据，待批准后再写入 Issue。在 `~/worktrees/discord/<名称>` 下的隔离工作树使用 `fix/<名称>` 或 `feat/<名称>` 分支实施。用自造配置复跑定向用例，并运行 `npm run typecheck` 与 `npm test`。真实部署、PR 创建与合并按仓库授权规则执行。 [仓库协作约定](../../../../AGENTS.md) · [领域包](../SKILL.md)

## 交付条件

- 记录目标实例、授权范围、实际命令、退出码和脱敏证据。定向回归通过。
- 实机验收时提供服务就绪证据，并用同一 Delivery 或事务 ID 关联落盘、ACK、路由和预期结果。涉及恢复时补充游标对账或 checkpoint 证据。
- 需要代码修复时，移交脱敏复现条件、预期结果与本地检查结果。
