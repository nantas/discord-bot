# 工作仓接入与发版验收

## 触发条件与输入

新增或更新工作仓配置、受信 Bot 协议，或发版后需要回归 Discord 对话与派发闭环时使用。记录关联 Issue、工作流别名、目标仓和远端基线、待上线 PR、LaunchAgent 标签及授权人。日常巡检和故障恢复沿用本机运维剧本。 [本机 Durable Agent 运维](durable-agent-ops.md) · [#43](https://github.com/nantas/discord-bot/issues/43)

## 业务步骤

1. **合并前执行本地门禁。** 在隔离工作树中，使用 Node.js 24 检查类型、测试、工作流配置、远端协议和隔离对话链路。将 `workflow` 设为 `config/workflows/` 下的工作流文件名，省略 `.json`。记录退出码、协议 SHA、临时目录清理和目标仓状态核对结果。涉及 `web/` 时同时执行真实浏览器验证。 [控制台浏览器验证](../../verify-web-console/SKILL.md)

   ```bash
   workflow=dwbonk-design
   npm run typecheck && npm test &&
     node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs preflight --workflow "$workflow" &&
     node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs isolated --workflow "$workflow"
   ```

2. **通过 D 类合并门禁。** 本地门禁和独立复审通过后，将 PR、待合入 SHA 和脱敏证据交给有权人审阅。获得明确授权后合并，或由有权人亲自合并。记录实际合入 SHA。正式上线另需 E 类授权。 [仓库协作约定](../../../../AGENTS.md) · [领域门禁](../SKILL.md#domain-gates)

3. **通过 E 类门禁并受控上线。** 在主 checkout 核对目标实例、合入 SHA、授权范围及预计重启影响。`rollout` 默认显示计划。获得针对该 LaunchAgent 的上线授权后，再运行 `rollout --apply`，核对主仓 SHA、重启后的新 PID、`readySeen`、错误数及 snapshot/SSE 健康结果。巡检使用 `launchctl list` 的 PID、退出码和标签列，日志默认读取 `~/.config/discord-bot/logs/stdout.log` 和 `~/.config/discord-bot/logs/stderr.log`，可通过 `--stdout-log` 和 `--stderr-log` 指定实例日志。日志不可读时对应指标为 `null`。上线验收使用重启后的日志窗口。 [本机运行状态](../../../../STATUS.md)

   ```bash
   node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs rollout
   node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs rollout --apply
   ```

4. **由真人完成四步 Discord 验收。** 触发真实测试事件前确认 E 类授权及测试频道。记录起始 UTC 时间以及各步骤的消息或事务 ID。由真人确认 Discord 客户端的卡片、按钮、回复归属及可读性，并亲自做审批决定。

   1. 在目标频道 `@bot` 发起对话，核对首次对话创建频道 Bucket，Bot 能识别目标仓协议，并用 #30 总账检索返回授权仓中的已知记录。 [#30](https://github.com/nantas/discord-bot/issues/30)
   2. 用 Discord Reply 续聊，省去 `@bot`。对 Components V2 审批卡发普通 Reply，核对回复归属与卡片语境，并确认审批仍为 `pending`。
   3. 发起 `CONSULT`，核对动作、只读任务的启动和完成、原频道的结果回复以及控制台里的事务记录。
   4. 发起 `ISSUE_CREATE`，核对橙色草案卡及标题、正文、标签。验证修订、批准、拒绝路径，核对批准前无实单且拒绝后无实单。获准创建测试工单后，由真人批准当前版本，核对只建一单并记录 Issue URL。

5. **观测、回写并收尾。** 用 `observe --since "$verification_started_at" --markdown` 生成脱敏 Issue 草稿，其中 `verification_started_at` 为真人验收起始时间。核对 Bucket、各事务及 `protocolRevision`、审批跃迁、已确认的建单 URL 和消息频道。CLI 用 `/v1/view/transactions/<ref>/evidence` 读取事务证据。旧服务返回 404 时，草稿标记 `unavailable_pre_rollout` 并保留快照字段。各子命令支持 `--markdown`。遇到 `channelDrift` 或其他异常，由代理结合源码归因并准备修复或拆票材料。获得 D 类授权后，将确认过的脱敏证据回写关联 Issue、按授权关单，并执行获准范围内的清理。先运行 `cleanup --check` 审阅已合入 `refs/heads/main` 的 `feat/`、`fix/` 工作树和分支清单，确认清单与授权范围一致后再运行 `cleanup --apply`。运行基线变动时同步 `STATUS.md`。 [验收 CLI](../scripts/e2e-verify.mjs) · [#42](https://github.com/nantas/discord-bot/issues/42)

   ```bash
   node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs observe --since "$verification_started_at" --markdown
   node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs cleanup --check
   ```

## 领域红线

- 禁止读取或输出 `settings*.json`、私有实例配置、LaunchAgent 环境值、凭据、会话 Cookie 和私有 transcript。对外证据只使用脱敏摘要。
- 诊断只读本机控制台 `/v1/view/snapshot`、`/v1/view/events` 和 `/v1/view/transactions/<ref>/evidence`。禁止调用生产 relay 的 `GET /v1/events` 或 `POST /v1/ack`。
- 合并、Issue 回写和清理须有 D 类授权。重启、触发真实测试事件及正式配置操作须有 E 类授权。交付记录应包含授权、命令、退出码和脱敏证据，并由真人确认 Discord 体验和审批决定。
