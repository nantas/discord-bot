# 工作仓接入与发版验收

适用于新增工作仓、更新受信 Bot 协议，以及发版后复验 Discord 对话和派发。记录关联 Issue、工作流别名、目标仓及远端基线、待上线 PR、目标实例和授权人。 [#43](https://github.com/nantas/discord-bot/issues/43) · [领域门禁](../SKILL.md#domain-gates)

## 合并前验收与上线

1. 按领域验证矩阵完成本地检查。在隔离工作树根目录设置 `workflow` 为 `config/workflows/` 下省略 `.json` 的文件名。依次执行以下命令，记录退出码、远端协议 SHA、隔离链路结果、临时目录清理和目标仓状态。 [领域验证矩阵](../SKILL.md#verification)

   ```bash
   node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs preflight --workflow "$workflow"
   node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs isolated --workflow "$workflow"
   ```

2. 通过 D 类合并门禁。独立复审通过后，将 PR、待合入 SHA 和脱敏证据交有权人审阅。核实实际合入 SHA 并记录。
3. 取得 E 类上线授权后，按本机运维剧本执行 `rollout` 并完成上线后核验。 [受控上线](durable-agent-ops.md#受控上线与服务重启)

## 真人 Discord 验收

触发事件前确认 E 类授权、测试频道与起始 UTC 时间。真人查看卡片、按钮、回复归属和可读性，并亲自审批。每步记录消息或事务 ID。

1. 在目标频道 `@bot` 发起对话。核对首次创建频道 Bucket，Bot 能识别目标仓协议，并能查到授权仓中的已知总账记录。 [#30](https://github.com/nantas/discord-bot/issues/30)
2. 用 Discord Reply 续聊。对 Components V2 审批卡发普通 Reply，核对回复归属和卡片语境，确认审批仍为 `pending`。
3. 发起 `CONSULT`，核对只读任务启动、完成、原频道结果回复和控制台事务。
4. 发起 `ISSUE_CREATE`，核对橙色草案卡及标题、正文、标签。验证修订、批准、拒绝路径，确认批准前和拒绝后均无实单。获准创建测试工单后，由真人批准当前版本，核对只建一单并记录 Issue URL。

## 验收证据与合入后收尾

1. 将 `verification_started_at` 设为真人验收的起始 UTC 时间，再运行 `observe` 生成脱敏 Issue 草稿。核对 Bucket、事务、`protocolRevision`、审批跃迁、已确认的建单 URL 和消息频道。旧服务的 evidence 端点返回 `404` 时，草稿以 `unavailable_pre_rollout` 标记并保留快照字段。出现 `channelDrift` 或其他异常时，先与原消息及收据对账。获 D 类授权后回写证据并按范围关单。 [验收 CLI](../scripts/e2e-verify.mjs) · [#42](https://github.com/nantas/discord-bot/issues/42)

   ```bash
   node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs observe --since "$verification_started_at" --markdown
   ```

2. 核实合入后，以刚抓取的 `origin/main` 为基准，从其他 checkout 预览候选。对照本次任务的范围和证据清单后，按仓库入口执行获准回收。`cleanup` 可用远端跟踪引用验证已合入的分支，本地 `main` 可以继续落后。 [合入后本地收尾](../../../../AGENTS.md#合入后本地收尾)

   清理助手移除目录后若未能删除分支，`cleanup` 复查分支是否仍指向已验证的提交，并核对 upstream 配置是否与清理目标一致。检查通过后，使用 Git 原生的 `branch -d` 对照已验证的目标引用删除分支。Git 会拒绝删除含未合入提交或被其他 worktree 检出的分支。若复查时分支已推进、upstream 冲突或 Git 拒绝删除，`cleanup` 保留分支并报告 `worktreeRemoved`、`branchRemaining` 和 `reason`。

   ```bash
   node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs cleanup --target origin/main
   ```
