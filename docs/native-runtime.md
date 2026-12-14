# 在 macOS Aqua 用户会话运行 Discord Bot

在登录用户下使用 Node.js 24。私有配置文件由启动命令指定，使用当前用户拥有的 `0600` 普通文件。其所在目录及 `stateDir` 仅对该用户开放，例如 `~/Library/Application Support/Discord Bot` 下的 `0700` 目录。JSON 中的路径引用均使用绝对路径；`stateDir`、`globalConfig` 与 `workflowConfigs` 可以省略，由目录约定自动发现。

## 准备配置

1. 将下面的示例填入私有目录下的 `settings.local.json`。示例地址、ID 和路径均为占位符。用 `chmod 600` 设置文件权限。
2. 登记受信仓库、审批组及 `selfDeploy.operatorGroup`，预先配置一个 `ops` 或仓库频道。运维组成员从已有权使用的绑定频道发起 `/channel bind-repo`。需要 GitHub 自动化时可使用 `/workflow create`，或在私有实例目录放置 `workflows/*.json`。通过 Discord 创建或删除工作流要求目录发现模式（省略示例中的 `workflowConfigs`）。在运行中执行 `/reload` 更新路由和授权。监听、连接与模型的启动配置通过重启更新。 [配置发现与层叠](architecture/workflow-config-schema.md#配置发现与层叠)
3. 在 Pi 的 `~/.pi/agent/gh-agent-identity.json` 登记 `local-agent` 和 `grok-bot`，各自提供 `appId`、`slug` 和 `privateKeyPath`。密钥路径使用绝对路径或 `~/`。两个 App 都须安装到每个配置仓库。GitHub 问答、播报及本机事件总线通过 `local-agent` 的短期仓库只读令牌访问 GitHub，需有 Contents、Issues 和 Pull requests 读取权限。Issue 路由还需能通过仓库的 issue-field-values API 读到配置的组织字段。
4. 为 Relay、Discord 和 Magpie 填写 `keychain:<服务名>` 或 `env:<环境变量名>`。Keychain 项须允许登录用户的 `/usr/bin/security` 读取。使用环境变量时由启动环境提供值。先验证手动启动，再配置用户 LaunchAgent。

```json
{
  "version": 1,
  "stateDir": "/Users/operator/Library/Application Support/Discord Bot/state",
  "globalConfig": "/Volumes/Shuttle/projects/durable/discord-bot-dist/current/config/control-plane.json",
  "workflowConfigs": ["/Users/operator/Library/Application Support/Discord Bot/workflows/project.json"],
  "trustedRoots": ["/Users/operator/projects"],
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
  "web": {}
}
```

省略 `workflowConfigs` 时只扫描实例目录的 `workflows/*.json`。代码旁的 `config/workflows` 仅是公开示例与预检模板。升级前若曾依赖内置工作流，请先按实例实际路径、App 和审批组在实例目录准备对应文件。显式列表（含 `[]`）精确限定工作流；不影响频道管理或 `/workflow show` 和实例目录内清单文件的 `/workflow edit`，但新建和删除须由宿主机先移除列表并重载。任何 `settings*.json` 都不保存凭据明文，只保存 `keychain:` 或 `env:` 引用。

## 独立发布目录

默认部署根是 `/Volumes/Shuttle/projects/durable/discord-bot-dist`。使用其他目录时，在验收 CLI 中设置 `--deploy-root` 或 `DISCORD_BOT_DEPLOY_ROOT`，并同步启动脚本和私有配置中的路径。发布目录与 Git 源仓库、工作树和 Git 公共目录须互相独立。

```text
<deploy-root>/
  releases/
    <short-sha>-<UTC-timestamp>/
      release.json
      discord_bot.ts
      cli.ts
      config/
      prompts/
      node_modules/
  current -> releases/<short-sha>-<UTC-timestamp>
```

`rollout` 用 `git archive` 从核准的提交构建全新的发布目录，在同一部署根的 `.staging/` 安装生产依赖并检查运行入口，通过后原子切换 `current`。`release.json` 记录发布 ID、提交 SHA、构建时间、来源 ref、lockfile SHA-256 和 Node 版本。保留最新 5 个版本，并保护正在使用和切换前的版本。可用 `--retain` 调整，最小为 2。保持发布目录内容固定。Node 通过发布目录的真实路径加载源码和提示词。回环 `/health` 提供正在运行的进程版本。

## 启动和恢复

从现有发布目录手动启动时，用同一个登录用户执行下列命令。

```bash
node /Volumes/Shuttle/projects/durable/discord-bot-dist/current/discord_bot.ts \
  --instance "$HOME/Library/Application Support/Discord Bot/settings.local.json"
```

实例在 `stateDir` 下保存 `events.sqlite3`、`control-plane.sqlite3` 和每项工作的 `works/<workId>/` 文件。不同实例使用独立的私有目录、Discord 和 Relay 消费配置。重启用同一目录续读 SQLite 与回执。`SIGTERM` 和 `SIGINT` 停止接入并关闭连接。需要跨版本迁移时，先按授权取一致 SQLite 备份。打开新账本时会保留有效 v2 记录和 Relay 游标并清退旧 v1 事务表。

在运行主机使用以下只读命令。`--state-dir` 指向实例约定或显式设置的目录，`--base-url` 指向配置的健康监听地址。

```sh
node cli.ts status --state-dir "$state_dir" --json
node cli.ts audit --state-dir "$state_dir" --json
node cli.ts health --base-url http://127.0.0.1:5432 --json
```

`works`、`gates` 和 `frictions` 分别读取工作、待裁决项和运行摩擦。`/api/status` 与 `/health` 提供同一回环快照。 [日常只读巡检](../.agents/skills/discord-bot-domain/playbooks/durable-agent-ops.md#日常只读巡检)

## 从开发 checkout 迁移

1. 获得实机迁移和重启授权，记录现有标签、PID、日志位置、原启动路径和获准发布的完整 SHA。保留启动脚本及私有配置的恢复副本，继续使用现有 `stateDir`、日志和凭据引用。
2. 从开发仓运行 `rollout --expected-sha "$approved_sha"` 核对目标，确认该提交包含实例需要的全部逐仓配置。若需指定本地提交或标签，另加 `--sha "$approved_sha"`；该提交必须已合入 `origin/main`，未合入的提交在计划预览和 `--apply` 中均以非零退出。
3. 保持现有 LaunchAgent 和 PID 运行，将 `~/.config/discord-bot/start.sh` 中的工作目录及入口改为下节所示的 `current` 路径，并切换私有配置中的两类配置路径。随后使用相同参数执行 `rollout --apply --expected-sha "$approved_sha"`。构建通过后 CLI 会切换软链并重启。首次上线若失败且没有旧 dist 版本，恢复原启动脚本及私有配置，按运维手册恢复服务。
4. 使用 `health` 确认新 PID、`deploy` 与 `runtime` 的发布 ID 和 SHA、ready、日志和两条回环探针。确认已脱离开发 checkout 后，开发工作区可随已验证的合入快进。以后实机更新和回滚均通过获得授权的发布流程。 [受控上线与服务重启](../.agents/skills/discord-bot-domain/playbooks/durable-agent-ops.md#受控上线与服务重启)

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

## 自运维

将 `discord-bot` 作为一个普通 v2 工作流绑定到 Discord 频道，令 `repoRoot` 与 `selfDeploy.repoPath` 一致。授权人用 `/works`、`/gates`、`/frictions` 与本地只读 CLI 核对运行事实。修复从受信隔离工作树发派并按改动验证，PR 由人工审查和合入。命中自身仓库合入事件时，Bot 可向绑定频道提供与 `/deploy` 共用的确认入口。 [发布确认协议](architecture/control-execution-protocol.md#发布确认)

## 启用 Discord 自部署

1. 先按迁移步骤让服务从 dist 运行。选择一个受信的 Git checkout 供发布工具读取并从 `origin/main` 解析提交。 [从开发 checkout 迁移](#从开发-checkout-迁移)
2. 在同一 Aqua 登录用户下，将下方模板保存为 `~/Library/LaunchAgents/com.example.discord-bot-deployer.plist`。替换 Node、dist、状态目录以及 `PATH`。辅助进程从同一个 `current` 发布目录启动，并与 Bot 使用同一个私有 `stateDir`。`PATH` 须能找到 Git 和 npm，Git 访问 `origin` 须能在 LaunchAgent 中非交互完成。
3. 用 `plutil -lint` 校验 plist 后，执行 `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.example.discord-bot-deployer.plist"`。配置私有实例中的 `selfDeploy`，填入源仓库 `repoPath`、两个不同的 LaunchAgent 标签，以及与服务一致的 `deployRoot`（使用默认值时可省略）。确认日志路径可读，并给 Bot 授予原频道的发送消息和读取消息历史权限。按正常流程重启 Bot 使配置生效。 [配置字段与示例](architecture/workflow-config-schema.md#discord-自部署配置)
4. 操作员在获准频道调用 `/deploy`，核对私密卡片内的目标 SHA、提交摘要与重启前检查，再在五分钟内点击确认。发起频道须已绑定为仓库频道或 `ops` 频道；Discord 交互入口会忽略未绑定频道。辅助进程复核 `origin/main` 的目标 SHA 与当前发布的来源 SHA，归档目标提交并构建发布，随后切换 `current`、重启和验证版本。启用 `preRestartTypecheck` 时，先安装完整依赖并检查类型，再移除开发依赖。部署结果会发送到原频道，即使 Bot 在执行期间重启。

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
