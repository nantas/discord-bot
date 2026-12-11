# 项目交接

## Issue #125

工作分支为 `feat/thin-control-plane`，开始本轮验收时的干净基线为 `0f128e0`。当前候选交付包含生产装配垂直回归和新版 `audit` 与 `observe`。验收运行真实 SQLite、真实回执文件与只读 HTTP，通过合成端口提供 Discord、GitHub、Relay 和 Herdr 输入。独立审查后的回归覆盖生产工作树创建、终端归属、门禁和 GitHub 回送恢复、旧库审批留证及实时部署授权。 [Issue #125](https://github.com/nantas/discord-bot/issues/125) · [目标与验收](docs/ROADMAP.md)

## 本机服务状态

本机 Bot 仍停止。本轮 `launchctl list` 中无 `com.nantas.discord-bot` 条目，`com.nantas.discord-bot-deployer` 有登记且无 PID。本轮未启停服务、变更生产配置、发布 dist 或向外投递测试事件。后续有授权时锁定已合入的完整目标 SHA，按手册预览并发布，再核对新 PID、`/health` 与账本，完成真实 `dwbonk-design` 接入验收。 [本机上线步骤](.agents/skills/discord-bot-domain/playbooks/durable-agent-ops.md#受控上线与服务重启) · [接入验收](.agents/skills/discord-bot-domain/playbooks/e2e-onboarding-verify.md)

## 接手入口

- 源码与账本职责见系统架构，回执和门禁规则见控制与执行协议。 [系统架构](docs/architecture/system-architecture.md) · [执行协议](docs/architecture/control-execution-protocol.md)
- 本地复核使用 Node.js 24 的 `npm run typecheck`、`npm run check` 和 `npm test`。运行实例使用 `cli.ts` 或验收工具读取状态。 [验证矩阵](.agents/skills/discord-bot-domain/SKILL.md#按改动路由的验证矩阵)
- GitHub Issue 记录实现和授权验收证据。接手时确认当前提交与干净工作树，再关联获准发布的 SHA。 [仓库协作约定](AGENTS.md)
