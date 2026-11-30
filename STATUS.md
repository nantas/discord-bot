# 项目状态

## 当前状态

功能开发主线 Waves 1–4 已合入 `main`：#1 原生运行与配置（PR #7）、#2 云端 Webhook 收件箱（PR #9）、#3 事件总线与配置路由（PR #10）、#4 持久事务与双入口审批（PR #13）、#5 本机只读 Web 控制台（PR #16）。PR #17 修复了 `hc` 运行器的 Pi/PATH 解析与崩溃退避。PR #18 引入仓内 `bot-mode` 和运维 playbook，PR #19 要求在同一 PR 同步项目状态。 [路线图](docs/ROADMAP.md) · [控制与执行协议](docs/architecture/control-execution-protocol.md) · [PR #19](https://github.com/nantas/discord-bot/pull/19)

PR #20 交付面向人工监管的四视图 Web 控制台并关闭 #15。本 PR 将只读控制台改为默认在 `localhost` 直接打开，保留可选登录，修复浏览器交互和移动端布局，并加入真实浏览器验证流程。 [PR #20](https://github.com/nantas/discord-bot/pull/20) · [verify-web-console](.agents/skills/verify-web-console/SKILL.md)

并行运维与测试仓验证线 [#11](https://github.com/nantas/discord-bot/issues/11) 已建立运行基线，并在 `c9e2673` 干净升级：

- Ops-1：阿里云 ECS `webhook.myonantas.cn` 的 relay 运行中，使用 Caddy TLS 和 GitHub `hooks` 白名单。
- Ops-2：本机 macOS Aqua LaunchAgent `com.nantas.discord-bot` 运行中，`env:` 密钥保存在仓库外。
- Ops-3：已在私有测试仓 `nantas/durable-agent-e2e-sandbox` 验证 #1–#3 基线闭环：测试仓 → ECS → 本机 EventBus → Discord 通知及 `@bot` 问答。

## 已验证基线

| 项目 | 结果 |
| --- | --- |
| 仓库 | `nantas/discord-bot` |
| HEAD | `8e665c4`（PR #20 合入后的 `main`）。本 PR 的控制台和浏览器验证流程变更以此为基线，待合入。 |
| Node.js / npm | `v24.22.1` / `11.19.1` |
| Herdr / Pi | `hc 0.1.22` / `pi 1.7.0` |
| 核心依赖 | `@earendil-works/pi-durable` 1.6.1、`discord.js` 14.28.1 |

## 接手指南

1. 主线 Wave 5：#5 已合入，获得跨仓授权后开展 [#6 `dwbonk-design` 接入与端到端验收](https://github.com/nantas/discord-bot/issues/6)。仓内入口见 [bot-mode](.agents/skills/bot-mode/SKILL.md)。
2. 并行线继续在测试仓增量验证 #4 持久事务、loopback 回调、Discord 按钮与 GitHub 原生操作的审批收敛，以及 #5 只读控制台。获授权后重启本机 `com.nantas.discord-bot` LaunchAgent，再做真机端到端验收。 [#11](https://github.com/nantas/discord-bot/issues/11)
3. #15 已由 PR #20 关闭。后续控制台变更合入前，使用 `verify-web-console` 在真实 Chrome 中验证桌面和移动端流程并保留证据。 [#15](https://github.com/nantas/discord-bot/issues/15) · [浏览器验证入口](.agents/skills/verify-web-console/SKILL.md)
4. Ops-3 测试仓 PR #2 的实机检查发现两项待处理问题。Timeline 需对心跳回调去重，`durable_runtime.ts` 需为非崩溃退出（包括退出码 66）的重试退避设置上限。
5. #4 的可选加固仍包括检查 `hc` 已完成记录的 `cwd`、释放后使过期 `claim` 缓存失效，以及 HTTP 操作员重试时透传人工收据。 [#4](https://github.com/nantas/discord-bot/issues/4)

具体工作、讨论和验收证据记录在 GitHub Issues。真实环境操作须经明确授权。 [协作约定](AGENTS.md) · [GitHub Issues](https://github.com/nantas/discord-bot/issues)
