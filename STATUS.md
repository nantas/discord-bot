# 项目状态

## 当前状态

功能开发主线 Waves 1–3 已合入 `main`：#1 原生运行与配置（PR #7）、#2 云端 Webhook 收件箱（PR #9）、#3 事件总线与配置路由（PR #10）、#4 持久事务与双入口审批（PR #13）。路线图文档 PR #8 和 PR #12 也已合入。 [路线图](docs/ROADMAP.md) · [控制与执行协议](docs/architecture/control-execution-protocol.md)

并行运维与测试仓验证线 [#11](https://github.com/nantas/discord-bot/issues/11) 已建立运行基线，并在 `c9e2673` 干净升级：

- Ops-1：阿里云 ECS `webhook.myonantas.cn` 的 relay 运行中，使用 Caddy TLS 和 GitHub `hooks` 白名单。
- Ops-2：本机 macOS Aqua LaunchAgent `com.nantas.discord-bot` 运行中，`env:` 密钥保存在仓库外。
- Ops-3：已在私有测试仓 `nantas/durable-agent-e2e-sandbox` 验证 #1–#3 基线闭环：测试仓 → ECS → 本机 EventBus → Discord 通知及 `@bot` 问答。

## 已验证基线

| 项目 | 结果 |
| --- | --- |
| 仓库 | `nantas/discord-bot` |
| HEAD | `c9e2673`，`main` 跟踪 `origin/main` |
| Node.js / npm | `v24.22.1` / `11.19.1` |
| Herdr / Pi | `hc 0.1.22` / `pi 1.7.0` |
| 核心依赖 | `@earendil-works/pi-durable` 1.6.1、`discord.js` 14.28.1 |

## 接手指南

1. 主线 Wave 4：在独立 worktree 实现 [#5 本机只读 Web 控制台](https://github.com/nantas/discord-bot/issues/5)，通过 `web/` 在 `127.0.0.1:5432` 提供鉴权只读快照与 SSE。
2. 并行线 [#11](https://github.com/nantas/discord-bot/issues/11)：在 `nantas/durable-agent-e2e-sandbox` 增量验证 #4 持久事务、loopback 回调、Discord 按钮与 GitHub 原生操作的审批收敛；Wave 4 合入后验证 #5 Web 控制台。
3. 可选加固事项记录于 [#4](https://github.com/nantas/discord-bot/issues/4)：检查 `hc` 已完成记录的 `cwd`、释放后使过期 `claim` 缓存失效、HTTP 操作员重试时透传人工收据。
4. 主线 Wave 5：#5 合入且获得跨仓授权后，开展 [#6 `dwbonk-design` 接入与端到端验收](https://github.com/nantas/discord-bot/issues/6)。

具体工作、讨论和验收证据记录在 GitHub Issues。真实环境操作须经明确授权。 [协作约定](AGENTS.md) · [GitHub Issues](https://github.com/nantas/discord-bot/issues)
