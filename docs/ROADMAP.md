# 多仓研发控制面路线图

[#125](https://github.com/nantas/discord-bot/issues/125) 将本机 Discord Bot 收敛到单装配入口、单工作账本和 Herdr 执行面。Discord 命令和只读 CLI 承担监管入口。GitHub Issues 保存审批、工作票和验收证据。[系统架构](architecture/system-architecture.md) · [后续演进与基线 #128](https://github.com/nantas/discord-bot/issues/128)

## 当前目标

| 能力 | 验收判据 |
| --- | --- |
| 单账本 | `ControlStore` 幂等升级 `events.sqlite3`。旧 v1 事务表清退，Relay 游标和有效 v2 工作保留。第二次打开结果一致，`PRAGMA foreign_key_check` 无结果。 |
| 隔离执行 | 已授权 Discord 操作能启动受信根下的非基线工作树。GitHub 评论按字符串 `workId` 送达原终端。回执驱动阻塞、裁决和完成。完成后停止活跃巡检，重启后迟到事件无法恢复已终结的工作。 |
| 声明式多仓 | 增加实例工作流、频道绑定和仓库注册，运行中的 Bot 通过 `/reload` 接入新仓。无效配置时保留上一次有效策略。[接入依赖 #6](https://github.com/nantas/discord-bot/issues/6) |
| 运行可观测性 | Watchdog 将超时和未知效应记成摩擦，同一异常在重报间隔内仅告警一次。GitHub REST 403/429 冷却及队列退避有回归覆盖。[限流依赖 #96](https://github.com/nantas/discord-bot/issues/96) |
| 独立发布 | 非部署开发环境合入的变更通过 Discord 命令触发独立 dist 发布，核对新 PID、实际发布 SHA、`/health` 和账本。业务流程重设计上线后，在 `dwbonk-design` 验证真实 Discord、GitHub 与 Herdr 闭环。 |

## 后续演进

[#125](https://github.com/nantas/discord-bot/issues/125) 已完成单运行时基础收敛和旧代码清理并关闭。`dwbonk-design` 实机测试表明 #125 当前业务流程无法满足运行要求，沿该流程继续修补的工作已停止。[#128](https://github.com/nantas/discord-bot/issues/128) 跟踪业务流程重设计，完成后再验证 `dwbonk-design` 真实闭环并扩展到其他仓库。

## 验收顺序

1. 在 Node.js 24 上执行 `npm run typecheck`、`npm run check` 和 `npm test`。`vertical_e2e.test.ts` 使用生产装配函数、真实 SQLite 与回执文件，并在外部系统边界注入测试替身。
2. 使用 `preflight` 确认目标仓和基线，再在获准的隔离实例中逐条实测真实 Herdr `pi` 派发。记录实际目标 SHA、模型、工作 ID 和脱敏结果。
3. 非部署开发主机上的代码合入后，授权操作员在绑定的 Discord 频道通过 `/deploy` 或合入后的确认提示触发生产部署。生产部署主机上的初次迁移或本机故障排查使用获批的 `rollout --expected-sha <sha>` 预览和发布，再运行 `health`、`audit`、`observe --strict` 核对同一实例。发布前后证据与未完成项记录在关联 Issue。 [启用 Discord 自部署](native-runtime.md#启用-discord-自部署) · [验证矩阵](../.agents/skills/discord-bot-domain/SKILL.md#按改动路由的验证矩阵) · [发布与接入验收](../.agents/skills/discord-bot-domain/playbooks/e2e-onboarding-verify.md)

[#93](https://github.com/nantas/discord-bot/issues/93) 和 [#119](https://github.com/nantas/discord-bot/issues/119) 记录之前的多会话设计与 Herdr 接入历史。Web 控制台及浏览器验证随 #125 退役。
