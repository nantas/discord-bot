# 在 macOS Aqua 用户会话运行 Discord Bot

在登录用户下使用 Node.js 24。私有配置文件由启动命令指定，使用当前用户拥有的 `0600` 普通文件。其所在目录及 `stateDir` 仅对该用户开放，例如 `~/Library/Application Support/Discord Bot` 下的 `0700` 目录。JSON 中的路径引用均使用绝对路径；`stateDir`、`globalConfig` 与 `workflowConfigs` 可以省略，由目录约定自动发现。

## 准备配置

1. 将下面的示例填入私有目录下的 `settings.local.json`。示例地址、ID 和路径均为占位符。用 `chmod 600` 设置文件权限。
2. 省略 `stateDir`、`globalConfig` 和 `workflowConfigs`，让实例按目录约定自动发现：默认从运行代码旁的 `config/control-plane.json` 与 `config/workflows/*.json` 读取（开发工作树或任意 dist 发布目录都适用），再用私有配置所在目录的 `control-plane.local.json` 与 `workflows/*.json` 覆盖，状态目录默认为同目录下的 `state/`。需要固定到具体路径时才写这三个字段，行为与旧配置一致。启动时校验三层配置并解析配置文件、工作仓根与入口 Skill 的真实路径。当前进程在加载后继续使用启动时的配置。每份单仓配置必须引用本实例已登记的 Discord 频道和审批组。 [全局参数](../config/control-plane.json) · [配置发现与层叠](architecture/workflow-config-schema.md#v2-配置发现与层叠)
3. 在 Pi 的 `~/.pi/agent/gh-agent-identity.json` 登记 `local-agent` 和 `grok-bot`，各自提供 `appId`、`slug` 和 `privateKeyPath`。密钥路径使用绝对路径或 `~/`。两个 App 都须安装到每个配置仓库。GitHub 问答、播报及本机事件总线通过 `local-agent` 的短期仓库只读令牌访问 GitHub，需有 Contents、Issues 和 Pull requests 读取权限。Issue 路由还需能通过仓库的 issue-field-values API 读到配置的组织字段。
4. 为 Relay、Discord 和 Magpie 填写 `keychain:<服务名>` 或 `env:<环境变量名>`。Keychain 项须允许登录用户的 `/usr/bin/security` 读取。使用环境变量时由启动环境提供值。先验证手动启动，再配置用户 LaunchAgent。

```json
{
  "version": 1,
  "stateDir": "/Users/operator/Library/Application Support/Discord Bot/state",
  "globalConfig": "/Volumes/Shuttle/projects/durable/discord-bot-dist/current/config/control-plane.json",
  "workflowConfigs": ["/Volumes/Shuttle/projects/durable/discord-bot-dist/current/config/workflows/project.json"],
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

省略 `stateDir`、`globalConfig` 和 `workflowConfigs` 的等价写法见上面的目录约定；任一个字段给出时按该字段的显式路径加载。任何 `settings*.json` 都不保存凭据明文，只保存 `keychain:` 或 `env:` 引用。

## 独立发布目录

默认部署根是 `/Volumes/Shuttle/projects/durable/discord-bot-dist`。使用其他目录时，在验收 CLI 中设置 `--deploy-root` 或 `DISCORD_BOT_DEPLOY_ROOT`，并同步启动脚本和私有配置中的路径。发布目录与 Git 源仓库、工作树和 Git 公共目录须互相独立。

```text
<deploy-root>/
  releases/
    <short-sha>-<UTC-timestamp>/
      release.json
      discord_bot.ts
      durable_runner_child.ts
      config/
      prompts/
      web/
      node_modules/
  current -> releases/<short-sha>-<UTC-timestamp>
```

`rollout` 用 `git archive` 从核准的提交构建全新的发布目录，在同一部署根的 `.staging/` 安装生产依赖并检查运行入口，通过后原子切换 `current`。`release.json` 记录发布 ID、提交 SHA、构建时间、来源 ref、lockfile SHA-256 和 Node 版本。保留最新 5 个版本，并保护正在使用和切换前的版本。可用 `--retain` 调整，最小为 2。保持发布目录内容固定。Node 通过发布目录的真实路径加载源码、提示词和运行器，Web 快照在启动时记录该进程的版本。

## 启动和恢复

从现有发布目录手动启动时，用同一个登录用户执行下列命令。

```bash
node /Volumes/Shuttle/projects/durable/discord-bot-dist/current/discord_bot.ts \
  --instance "$HOME/Library/Application Support/Discord Bot/settings.local.json"
```

原生实例把目录锁、事件库 `events.sqlite3`、问答库和逐频道播报库保存在 `stateDir`。两个独立实例使用不同的 `stateDir`，测试实例还应使用自己的 Discord 配置。`SIGTERM` 和 `SIGINT` 停止接入，等待现有工作清理并关闭连接。重启时使用相同 `stateDir`，沿用已有 SQLite 状态及未确认播报的 nonce。需要迁移旧实例的状态目录时，先停止旧进程，再迁入现有问答库 `discord-ask.messages.sqlite3` 和逐频道播报库 `github-discord.<频道 ID>.sqlite3`。如果旧设置使用了自定义路径，按相应角色和频道匹配这两个文件名。仍有 WAL 的库请用 SQLite 的备份功能取得一致副本。

`--instance` 加载三层配置。既有位置参数及环境变量启动方式继续适用。原生进程持续从 relay 长轮询，按显式订阅和单仓配置处理事件，向配置频道发送 `NOTIFY`，并持久保留待启动的 `EXEC`、`CONSULT` 和 `REVIEW` 信封。GitHub Events 轮询仍提供兼容播报。收到 `cursor_expired` 或 `cursor_ahead` 时，先对账本地和云端状态。续拉始终使用本地最后提交的游标。 [Relay HTTP 协议](../relay/README.md#http-协议)

事务适配器用 `event_bus.ts` 的 `subscribe` 登记已认证的角色、会话和代际，并传入产生事件前已持久化的 `replayAfter` 游标。订阅 `object_snapshot/current` 可以接收注册时的当前对象快照。直投绑定原 `deliveryRequestId`，接收方持久化事件后用 `ackDelivery` 确认。独立新 PR 事务和已有执行事务通过同一个 `publishReview` 接口，以仓 ID、PR 编号和 SHA 共用审查收据。 [控制与执行协议](architecture/control-execution-protocol.md#订阅与投递)

## 从开发 checkout 迁移

1. 获得实机迁移和重启授权，记录现有标签、PID、日志位置、原启动路径和获准发布的完整 SHA。保留启动脚本及私有配置的恢复副本，继续使用现有 `stateDir`、日志和凭据引用。
2. 从开发仓运行 `rollout --expected-sha "$approved_sha"` 核对目标，确认该提交包含实例需要的全部逐仓配置。若需指定本地提交或标签，另加 `--sha "$approved_sha"`；该提交必须已合入 `origin/main`，未合入的提交在计划预览和 `--apply` 中均以非零退出。
3. 保持现有 LaunchAgent 和 PID 运行，将 `~/.config/discord-bot/start.sh` 中的工作目录及入口改为下节所示的 `current` 路径，并切换私有配置中的两类配置路径。随后使用相同参数执行 `rollout --apply --expected-sha "$approved_sha"`。构建通过后 CLI 会切换软链并重启。首次上线若失败且没有旧 dist 版本，恢复原启动脚本及私有配置，按运维手册恢复服务。
4. 使用 `health` 确认新 PID、`deploy` 与 `runtime` 的发布 ID 和 SHA、ready、日志、快照及 SSE。确认已脱离开发 checkout 后，开发工作区可随已验证的合入快进。以后实机更新和回滚均通过获得授权的发布流程。 [受控上线与服务重启](../.agents/skills/discord-bot-domain/playbooks/durable-agent-ops.md#受控上线与服务重启)

## 用户 LaunchAgent 模板

已有 wrapper 时保留 LaunchAgent 指向 `~/.config/discord-bot/start.sh`，更新脚本的工作目录和入口。使用实际的绝对 Node 路径，并沿用已有的运行环境。

```sh
#!/bin/sh
set -eu
cd /Volumes/Shuttle/projects/durable/discord-bot-dist/current
exec /absolute/path/to/node ./discord_bot.ts \
  --instance "$HOME/Library/Application Support/Discord Bot/settings.local.json"
```

也可以直接在 plist 配置入口。将模板保存在登录用户的 `~/Library/LaunchAgents`。替换 Node、发布目录、私有配置和日志文件的完整路径，并提前创建日志目录。确保运行身份可以访问登录 Keychain、Magpie 和受信目录。环境变量引用需要由该 Aqua 用户的 `launchd` 环境注入。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.example.discord-bot</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>WorkingDirectory</key>
  <string>/Volumes/Shuttle/projects/durable/discord-bot-dist/current</string>
  <key>StandardOutPath</key>
  <string>/Users/operator/.config/discord-bot/logs/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/operator/.config/discord-bot/logs/stderr.log</string>
  <key>ProgramArguments</key>
  <array>
    <string>/absolute/path/to/node</string>
    <string>/Volumes/Shuttle/projects/durable/discord-bot-dist/current/discord_bot.ts</string>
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

## 自运维：只读诊断、隔离修复与合入后部署确认

将 `discord-bot` 自身登记为可操作仓库后，Bot 可以诊断自身、在隔离工作树委派修复，并在人工合入后提供与 `/deploy` 等价的部署确认。登记方式是在私有实例的 `workflowConfigs` 中加入一份 `repository` 为本仓、`repoRoot` 与 `selfDeploy.repoPath` 相同的 v2 工作流配置；该工作流的 `discordChannel` 即确认卡的原频道。未登记时不发合入后确认卡，`/deploy` 不受影响。

- **只读诊断**（`self_ops.ts` 的 `collectSelfOpsDiagnostics`）：汇总 `health`、`audit`、脱敏日志、Pi 任务图与 Durable 运行记录、`WorkIndex`、`Effects` 与 relay 游标。全部输出来自只读端口，经已知密钥、凭据模式、`--token`/`api_key` 赋值与本地路径脱敏后才可离开进程，并按 `classifyDiscordInteractionFailure` 归入一类 Discord 交互失败：权限不足、回执过期、按钮投递失败、提及投递失败或未知。
- **隔离修复 PR 护栏**（`evaluateRepairPrGuard`）：修复代理只能在 `~/projects/worktrees/` 下与主 checkout 互不重叠的工作树和非基线分支上工作；按改动路径命中 L1–L3（脚本命中 L4）并附证据，且独立审查人与作者不同、结论为通过；`autoMerge` 与由 Bot 进程部署均被拒绝。通过后仅开 PR，合并始终由人完成，部署始终经独立 Deployer LaunchAgent。
- **合入后部署确认卡（F4 方案 A）**：`pull_request` 关闭且已合并且合并者在 `selfDeploy.operatorGroup` 的 GitHub 身份中时，Bot 预检 `origin/main`、确认 PR head 已包含于其中，再用 W3 的 `prepareHumanGate` 与 `renderHumanGatePayload` 在原频道发出 HumanGate 卡片。`payloadHash` 覆盖目标 SHA、`rollout --apply --expected-sha <sha>` 命令与风险范围，模型无法改写。确认走与 `/deploy` 相同的操作者白名单、5 分钟有效期、任务互斥锁与辅助进程；任何白名单内的操作者均可点击，重复投递的合入事件不会产生第二张卡。预检失败、未合入、合并者不在白名单或已知密钥不可用时静默不发卡，操作者改用 `/deploy`。

诊断与修复证据只记录脱敏结果。修复 PR、合入与真实部署分别遵守 C、D、E 类门禁。

## 启用 Discord 自部署

1. 先按迁移步骤让服务从 dist 运行。选择一个受信的 Git checkout 供发布工具读取并从 `origin/main` 解析提交。 [从开发 checkout 迁移](#从开发-checkout-迁移)
2. 在同一 Aqua 登录用户下，将下方模板保存为 `~/Library/LaunchAgents/com.example.discord-bot-deployer.plist`。替换 Node、dist、状态目录以及 `PATH`。辅助进程从同一个 `current` 发布目录启动，并与 Bot 使用同一个私有 `stateDir`。`PATH` 须能找到 Git 和 npm，Git 访问 `origin` 须能在 LaunchAgent 中非交互完成。
3. 用 `plutil -lint` 校验 plist 后，执行 `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.example.discord-bot-deployer.plist"`。配置私有实例中的 `selfDeploy`，填入源仓库 `repoPath`、两个不同的 LaunchAgent 标签，以及与服务一致的 `deployRoot`（使用默认值时可省略）。确认日志路径可读，并给 Bot 授予原频道的发送消息和读取消息历史权限。按正常流程重启 Bot 使配置生效。 [配置字段与示例](architecture/workflow-config-schema.md#discord-自部署配置)
4. 操作员在获准频道调用 `/deploy`，核对私密卡片内的目标 SHA、提交摘要与重启前检查，再在五分钟内点击确认。辅助进程复核 `origin/main` 的目标 SHA 与当前发布的来源 SHA，归档目标提交并构建发布，随后切换 `current`、重启和验证版本。启用 `preRestartTypecheck` 时，先安装完整依赖并检查类型，再移除开发依赖。部署结果会发送到原频道，即使 Bot 在执行期间重启。

如果安装依赖或 `typecheck` 失败，现有版本继续运行。发布切换后未通过健康检查时，辅助进程回切到上一个有效发布并重新验证。部署超时后，回切验证有额外 45 秒。超时回执使用已保存的回切状态，区分已回切但恢复健康尚未确认、已回切并通过健康核验，以及没有回切记录。排查后用获准的本机上线流程处理。收到超时回执后核对两个 LaunchAgent 与日志，辅助进程退出前，新请求仍会受到互斥保护。任务文件损坏或不可读取时，Bot 继续发送其他任务的回执，并暂停新部署，直到操作员核对状态目录和辅助进程并处理该文件。 [受控上线与服务重启](../.agents/skills/discord-bot-domain/playbooks/durable-agent-ops.md#受控上线与服务重启)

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
    <string>/Volumes/Shuttle/projects/durable/discord-bot-dist/current/scripts/self_deploy_helper.mjs</string>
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
