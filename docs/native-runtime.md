# 在 macOS Aqua 用户会话运行 Discord Bot

在登录用户下使用 Node.js 24。私有配置文件由启动命令指定，使用当前用户拥有的 `0600` 普通文件。其所在目录及 `stateDir` 仅对该用户开放，例如 `~/Library/Application Support/Discord Bot` 下的 `0700` 目录。JSON 中的所有文件和目录引用均使用绝对路径。

## 准备配置

1. 将下面的示例填入私有目录下的 `settings.local.json`。示例地址、ID 和路径均为占位符。用 `chmod 600` 设置文件权限。
2. `globalConfig` 可以指向仓库的 [全局参数](../config/control-plane.json)。`workflowConfigs` 指向逐仓 JSON。参考 [工作流配置约定及完整实例](architecture/workflow-config-schema.md)。启动时校验三层配置，解析仓库根与入口 Skill 的真实路径。每份单仓配置必须引用本实例已登记的 Discord 频道和审批组。
3. 在 Pi 的 `~/.pi/agent/gh-agent-identity.json` 登记 `local-agent` 和 `grok-bot`，各自提供 `appId`、`slug` 和 `privateKeyPath`。密钥路径使用绝对路径或 `~/`。两个 App 都须安装到每个配置仓库。GitHub 问答、播报及本机事件总线通过 `local-agent` 的短期仓库只读令牌访问 GitHub，需有 Contents、Issues 和 Pull requests 读取权限。Issue 路由还需能通过仓库的 issue-field-values API 读到配置的组织字段。
4. 为 Relay、Discord 和 Magpie 填写 `keychain:<服务名>` 或 `env:<环境变量名>`。Keychain 项须允许登录用户的 `/usr/bin/security` 读取。使用环境变量时由启动环境提供值。先验证手动启动，再配置用户 LaunchAgent。

```json
{
  "version": 1,
  "stateDir": "/Users/operator/Library/Application Support/Discord Bot/state",
  "globalConfig": "/Users/operator/projects/discord-bot/config/control-plane.json",
  "workflowConfigs": ["/Users/operator/projects/discord-bot/config/workflows/project.json"],
  "trustedRoots": ["/Users/operator/worktrees"],
  "githubApps": {
    "local-agent": { "ghProfile": "local-agent" },
    "grok-bot": { "ghProfile": "grok-bot" }
  },
  "approverGroups": {
    "maintainers": { "discordUserIds": ["123456789012345670"], "githubUserIds": ["42"] }
  },
  "relay": {
    "baseUrl": "https://relay.example.test/",
    "consumerId": "machine-example",
    "secretRef": "keychain:Discord Bot Relay"
  },
  "discord": {
    "guildId": "123456789012345671",
    "channelIds": { "project": "123456789012345672" },
    "secretRef": "keychain:Discord Bot Discord"
  },
  "magpie": {
    "baseUrl": "http://127.0.0.1:3425/v1",
    "model": "group/workhorse",
    "secretRef": "keychain:Discord Bot Magpie"
  },
  "web": { "secretRef": "keychain:Discord Bot Viewer" }
}
```

## 启动和恢复

```bash
node discord_bot.ts --instance "$HOME/Library/Application Support/Discord Bot/settings.local.json"
```

原生实例把目录锁、事件库 `events.sqlite3`、问答库和逐频道播报库保存在 `stateDir`。两个独立实例使用不同的 `stateDir`，测试实例还应使用自己的 Discord 配置。`SIGTERM` 和 `SIGINT` 停止接入，等待现有工作清理并关闭连接。重启时使用相同 `stateDir`，沿用已有 SQLite 状态及未确认播报的 nonce。将旧实例切换到此布局时，先停止旧进程，再迁入现有问答库 `discord-ask.messages.sqlite3` 和逐频道播报库 `github-discord.<频道 ID>.sqlite3`。如果旧设置使用了自定义路径，按相应角色和频道匹配这两个文件名。仍有 WAL 的库请用 SQLite 的备份功能取得一致副本。

`--instance` 加载三层配置。既有位置参数及环境变量启动方式继续适用。原生进程持续从 relay 长轮询，按显式订阅和单仓配置处理事件，向配置频道发送 `NOTIFY`，并持久保留待启动的 `EXEC`、`CONSULT` 和 `REVIEW` 信封。GitHub Events 轮询仍提供兼容播报。收到 `cursor_expired` 或 `cursor_ahead` 时，先对账本地和云端状态。续拉始终使用本地最后提交的游标。 [Relay HTTP 协议](../relay/README.md#http-协议)

事务适配器用 `event_bus.ts` 的 `subscribe` 登记已认证的角色、会话和代际，并传入产生事件前已持久化的 `replayAfter` 游标。订阅 `object_snapshot/current` 可以接收注册时的当前对象快照。直投绑定原 `deliveryRequestId`，接收方持久化事件后用 `ackDelivery` 确认。独立新 PR 事务和已有执行事务通过同一个 `publishReview` 接口，以仓 ID、PR 编号和 SHA 共用审查收据。 [控制与执行协议](architecture/control-execution-protocol.md#订阅与投递)

## 用户 LaunchAgent 模板

将模板保存在登录用户的 `~/Library/LaunchAgents`。替换 Node、仓库和私有配置文件的完整路径。确保运行身份可以访问登录 Keychain、Magpie 和受信目录。环境变量引用需要由该 Aqua 用户的 `launchd` 环境注入。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.example.discord-bot</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProgramArguments</key>
  <array>
    <string>/absolute/path/to/node</string>
    <string>/Users/operator/projects/discord-bot/discord_bot.ts</string>
    <string>--instance</string>
    <string>/Users/operator/Library/Application Support/Discord Bot/settings.local.json</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>15</integer>
</dict>
</plist>
```

## 启用 Discord 自部署

1. 先在服务实际使用的主 checkout 安装包含部署入口的版本。保持该 checkout 位于干净的 `main`，并让 `origin/main` 指向受信的发布源。
2. 在同一 Aqua 登录用户下，将下方模板保存为 `~/Library/LaunchAgents/com.example.discord-bot-deployer.plist`。替换 Node、仓库、状态目录以及 `PATH`。辅助进程和 Bot 使用同一个私有 `stateDir`。`PATH` 须能找到 Git 和 npm，Git 访问 `origin` 须能在 LaunchAgent 中非交互完成。
3. 用 `plutil -lint` 校验 plist 后，执行 `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.example.discord-bot-deployer.plist"`。配置私有实例中的 `selfDeploy`，使命令指向服务使用的 checkout 与两个不同的 LaunchAgent 标签。确认日志路径可读，并给 Bot 授予原频道的发送消息和读取消息历史权限。按正常流程重启 Bot 使配置生效。 [配置字段与示例](architecture/workflow-config-schema.md#discord-自部署配置)
4. 操作员在获准频道调用 `/deploy`，核对私密卡片内的目标 SHA、提交摘要与重启前检查，再在五分钟内点击确认。辅助进程验证 `origin/main` 仍是确认的提交，快进仓库并按需安装依赖。部署结果会发送到原频道，即使 Bot 在执行期间重启。

如果安装依赖或 `typecheck` 失败，现有服务继续运行，checkout 可能已快进。排查后用获准的本机上线流程完成检查和重启。收到超时回执后核对两个 LaunchAgent 与日志，辅助进程退出前，新请求仍会受到互斥保护。任务文件损坏或不可读取时，Bot 继续发送其他任务的回执，并暂停新部署，直到操作员核对状态目录和辅助进程并处理该文件。 [受控上线与服务重启](../.agents/skills/discord-bot-domain/playbooks/durable-agent-ops.md#受控上线与服务重启)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.example.discord-bot-deployer</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProgramArguments</key>
  <array>
    <string>/absolute/path/to/node</string>
    <string>/Users/operator/projects/discord-bot/scripts/self_deploy_helper.mjs</string>
    <string>--state-dir</string>
    <string>/Users/operator/Library/Application Support/Discord Bot/state</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/absolute/path/to/node-bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <false/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
```
