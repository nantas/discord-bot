# 项目状态

## 当前状态

功能开发主线 Waves 1–4 已合入 `main`：#1 原生运行与配置（PR #7）、#2 云端 Webhook 收件箱（PR #9）、#3 事件总线与配置路由（PR #10）、#4 持久事务与双入口审批（PR #13）、#5 本机只读 Web 控制台（PR #16）。PR #17 修复了 `hc` 运行器的 Pi/PATH 解析与崩溃退避。PR #18 引入仓内 `bot-mode` 和运维 playbook，PR #19 要求在同一 PR 同步项目状态。 [路线图](docs/ROADMAP.md) · [控制与执行协议](docs/architecture/control-execution-protocol.md) · [PR #19](https://github.com/nantas/discord-bot/pull/19)

PR #20 交付面向人工监管的四视图 Web 控制台并关闭 #15。PR #21 将只读控制台改为本机默认免登录、保留可选登录，修复浏览器交互和移动端布局，并加入真实浏览器验证流程。 [PR #20](https://github.com/nantas/discord-bot/pull/20) · [PR #21](https://github.com/nantas/discord-bot/pull/21) · [verify-web-console](.agents/skills/verify-web-console/SKILL.md)

本分支已完成未完成事务退出码 0 或 66 时的重试退避与熔断，并完成 #4 的三项加固。核对 `finished` 记录的 `cwd`，提供名称时也要求匹配，兼容 `hc 0.1.22` 省略名称。已释放 claim 的缓存重放返回 `409 review_claim_released`。HTTP 操作员 retry 透传 `reconciled` 人工收据。同一事务、角色、会话和代际内，Phase、状态及版本均相同的连续心跳在 Timeline 只保留最新一条，穿插普通回调会结束该段。底层 `callback_receipts` 逐条保留，可从事务上下文打开各条 Raw JSON。

并行运维与测试仓验证线 [#11](https://github.com/nantas/discord-bot/issues/11) 已建立运行基线，并在 `c9e2673` 干净升级：

- Ops-1：阿里云 ECS `webhook.myonantas.cn` 的 relay 运行中，使用 Caddy TLS 和 GitHub `hooks` 白名单。
- Ops-2：本机 macOS Aqua LaunchAgent `com.nantas.discord-bot` 运行中，`env:` 密钥保存在仓库外。
- Ops-3：已在私有测试仓 `nantas/durable-agent-e2e-sandbox` 验证 #1–#3 基线闭环：测试仓 → ECS → 本机 EventBus → Discord 通知及 `@bot` 问答。

## 已验证基线

| 项目 | 结果 |
| --- | --- |
| 仓库 | `nantas/discord-bot` |
| HEAD | `4b18db9`（PR #21 合入后的 `main`）；本分支的可靠性修复基于该主线。 |
| Node.js / npm | `v24.22.1` / `11.19.1` |
| Herdr / Pi | `hc 0.1.22` / `pi 1.7.0` |
| 核心依赖 | `@earendil-works/pi-durable` 1.6.1、`discord.js` 14.28.1 |

## 接手指南

1. [#6 `dwbonk-design` 接入与端到端验收](https://github.com/nantas/discord-bot/issues/6) 已完成基于 `44b1df3` 的只读差距审计，优先项为工作仓 v1 入口和执行、审查两角色硬门禁；实施与联调等待跨仓及真实环境授权。仓内入口见 [bot-mode](.agents/skills/bot-mode/SKILL.md)。
2. [#11 测试仓验证](https://github.com/nantas/discord-bot/issues/11) 需在获授权重启本机 `com.nantas.discord-bot` LaunchAgent 后，增量验证重启恢复、#4 双入口事务审批和 #5 只读控制台。
3. #15 已由 PR #20 关闭。后续控制台变更合入前，使用 `verify-web-console` 在真实 Chrome 中验证桌面和移动端流程并保留证据。 [#15](https://github.com/nantas/discord-bot/issues/15) · [浏览器验证入口](.agents/skills/verify-web-console/SKILL.md)
4. 小时 Bucket 对话 `entries` 缺少生产写入器，待单列工单跟踪。该缺口阻塞 #11/#5 中使用真实 Bucket 聊天的验收项。本轮修复和 #11 事务审批验收可独立进行。实现写入器前须明确入账消息映射。

具体工作、讨论和验收证据记录在 GitHub Issues。真实环境操作须经明确授权。 [协作约定](AGENTS.md) · [GitHub Issues](https://github.com/nantas/discord-bot/issues)
