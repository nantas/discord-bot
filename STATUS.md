# 项目状态

## 持久事务

工作项 #4 在 `feat/durable-transactions` 将事件总线派发接入持久事务、回环回调、UTC 小时 Bucket、Active Ledger 和双入口审批。控制面可通过 `hc` 与 Pi 接管未完事务。正式环境的跨仓闭环在首仓接入时验收。 [工作项 #4](https://github.com/nantas/discord-bot/issues/4) · [控制与执行协议](docs/architecture/control-execution-protocol.md)

## 事件总线

工作项 #3 在 `feat/event-bus` 实现了原生 relay 消费、显式订阅直投、配置路由、Issue 字段快照和 PR 审查认领。事件总线持久保存路由意图。工作项 #4 从 `event_bus.ts` 接入经认证的订阅回调、直投和事务启动。 [工作项 #3](https://github.com/nantas/discord-bot/issues/3) · [原生运行与恢复](docs/native-runtime.md#启动和恢复)

## 2026-11-28

当前处于设计与治理基线落盘后的实施准备。现有 Bot 提供 GitHub 轮询、Discord 播报和 Pi Durable 问答。原生控制面、云端收件箱、执行回调、Bucket 台账及本机观察界面由路线图中的工作项交付。 [上游功能与运行说明](README.md)

### 已验证基线

| 项目 | 结果 |
| --- | --- |
| 仓库 | `nantas/discord-bot` |
| HEAD | `42d8458`，`main` 跟踪 `origin/main` |
| Node.js / npm | `v24.22.1` / `11.19.1` |
| Herdr / Pi | `hc 0.1.22` / `pi 1.7.0` |
| 核心依赖 | `@earendil-works/pi-durable` 1.6.1、`discord.js` 14.28.1 |
| `npm ci` | 安装 115 包，audit 报 0 个漏洞，npm 提示 protobufjs 的 postinstall 未被 allowScripts 覆盖 |
| `npm run typecheck` | 退出码 0，`tsc --noEmit` 通过 |
| `npm test` | 完整基线运行约 479 秒，228/228 通过，0 失败、0 跳过 |

### 已锁定的设计

- 本地运行于 macOS Aqua 用户会话，直连 `hc`、`gh`、Magpie 与授信 worktree。阿里云域名和 ECS 承载验签、轻量队列与鉴权拉取的 `relay/`。上游容器部署仅供历史参考，运行链路无需 Tailscale。
- 本地接收所有事件并先匹配显式活跃订阅。命中即确定性直投，无模型回合。未命中新事件由单仓配置路由。首仓 `dwbonk-design` 使用六类 Issue × 八态矩阵及未订阅 PR 的独立双轴审查入口。
- Pi Durable 每小时切换 Bucket `conversation`，以 Active Ledger 续接未完结事务。Discord 初始按天或主频道呈现。`web/` 通过本机认证 HTTP/SSE 提供只读观察。
- 工作仓入口 Skill 统一接收信封，自行决定执行剧本。`local-agent` 执行，`grok-bot` 独立审查。工作仓自动续接 review 返工、在新 SHA 上复审并在 PR 合并后自主收尾退订。合并、直推 `main`/`dev`、打 tag 受硬门禁约束。
- Discord 和 GitHub 审批写入同一持久状态机并按审批 ID 幂等收敛。 [系统架构](docs/architecture/system-architecture.md) · [控制与执行协议](docs/architecture/control-execution-protocol.md) · [配置约定](docs/architecture/workflow-config-schema.md)

### 接手指南

1. 按路线图核对现有 GitHub Issues，补齐六个工作项，回填真实链接并记录依赖。具体工作、讨论和验收证据在 Issue 更新。 [路线图](docs/ROADMAP.md) · [GitHub Issues](https://github.com/nantas/discord-bot/issues)
2. 在独立 worktree 接手「原生运行与配置」或「云端 Webhook 收件箱」。协议和配置以架构文档为准。先用假凭据验证启动、状态隔离和重启，再在获得授权的环境进行真实联调。 [协作约定](AGENTS.md)
3. `origin` 指向 `nantas/discord-bot`，`upstream` 指向 `https://github.com/jwu/discord.git` 用于跟踪上游。如后续需由 `nantas-local-agent` 自主推送代码或查询/创建 GitHub Issues，须先在 GitHub App 安装范围中纳入 `nantas/discord-bot`。
4. 独立历史安全事项。旧 `auth.json` 中使用过的凭据应由持有人轮换并撤销旧凭据。此项单独跟踪，记录完成状态时避免附带任何凭据或认证文件内容。
