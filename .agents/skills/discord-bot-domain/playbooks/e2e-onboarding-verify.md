# 工作仓接入与发版验收

适用于新增工作仓、更新受信 Bot 协议，以及发版后复验 Discord 对话和派发。记录关联 Issue、工作流别名、目标仓及远端基线、待上线 PR、目标实例和授权人。 [#43](https://github.com/nantas/discord-bot/issues/43) · [领域门禁](../SKILL.md#domain-gates)

## 合并前验收与上线

1. 在隔离工作树根目录完成 L1，设置 `workflow` 为 `config/workflows/` 下省略 `.json` 的文件名。核对默认远端基线，或用 `preflight --workflow "$workflow" --target-repo <path> --target-ref <ref>` 验证候选组合。本地 `isolated` 使用工作流配置生成 mock 链路。所有真实场景沿用 `preflight` 的目标仓和 ref，记录解析出的完整 SHA、实际命令、退出码、回调与清理证据。 [领域验证矩阵](../SKILL.md#按改动路由的验证矩阵)

   **禁止并发执行多个 `live-*` 场景。** 本机排他 PID 锁会阻断并发。逐条前台串行执行，每条退出后再启动下一条，失败时停止并检查证据。测试可通过 `--model magpie/group/workhorse` 避免占满 `group/leader` 并发。该覆盖只用于本次测试，生产默认仍来自 `config/control-plane.json`。

   ```bash
   verify=.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs
   target_args=()
   # 验证候选组合时，设置 target_repo 和 target_ref 后启用下一行。
   # target_args=(--target-repo "$target_repo" --target-ref "$target_ref")
   live_args=(--workflow "$workflow" "${target_args[@]}" --model magpie/group/workhorse)
   node "$verify" preflight --workflow "$workflow" "${target_args[@]}" &&
     node "$verify" isolated --workflow "$workflow" &&
     node "$verify" live-review "${live_args[@]}" &&
     node "$verify" live-consult "${live_args[@]}" &&
     node "$verify" live-exec "${live_args[@]}" &&
     node "$verify" live-issue-create "${live_args[@]}" --decision approve &&
     node "$verify" live-issue-create "${live_args[@]}" --decision reject
   ```

2. 通过 D 类合并门禁。独立复审通过后，将 PR、待合入 SHA 和脱敏证据交有权人审阅。PR 描述列明命中的层级、实际命令、目标仓基线 SHA 和实测结果。核实实际合入 SHA 并记录。
3. 取得 E 类上线授权后，按本机运维剧本用批准的 `--expected-sha` 执行 `rollout`，再跑 `health` 和 `audit`。准备交付真人测试时，使用获准的验证事件及下述 `observe` 强对账取得 L4 证据。 [受控上线](durable-agent-ops.md#受控上线与服务重启)

## 真人 Discord 验收

触发事件前确认 E 类授权、测试频道与起始 UTC 时间。真人查看卡片、按钮、回复归属和可读性，并亲自审批。每步记录消息或事务 ID。

1. 在目标频道 `@bot` 发起对话。核对首次创建频道 Bucket，Bot 能识别目标仓协议，并能查到授权仓中的已知总账记录。 [#30](https://github.com/nantas/discord-bot/issues/30)
2. 用 Discord Reply 续聊。检查 Components V2 状态、审批及完成卡上的标题、正文、按钮和页脚。对待审卡发普通 Reply，核对回复归属和卡片语境，确认审批仍为 `pending`。通过按钮或 `/inbox` 打开原生审批 Modal，核对请求与当前版本。
3. 发起 `CONSULT`，核对只读任务启动、完成、原频道结果回复和控制台事务。
4. 单独发起一个获准的 `EXEC`，核对派发动作、工作仓基线、执行收据和原频道完成卡。
5. 对一个获准的测试 PR 单独发起 `REVIEW`，核对独立审查与该 PR 的 head SHA 对应，审查结果和原频道回执可追溯。
6. 发起 `ISSUE_CREATE`，核对橙色草案卡及标题、正文、标签。验证修订、批准、拒绝路径，确认批准前和拒绝后均无实单。获准创建测试工单后，由真人批准当前版本，核对只建一单并记录 Issue URL。
7. 对 `ISSUE_CREATE` 完成卡使用 Discord Reply，补充刚建工单的需求。核对 Bot 保留原工单 URL、来源频道或线程，并将补充请求续派为关联的 `EXEC`，记录续派回执。

## 验收证据与合入后收尾

1. 将 `verification_started_at` 设为验收起始 UTC 时间，`source_message_url` 设为该场景的 Discord 源消息 URL。按场景分别执行强对账，从源消息核对事务、审批、已确认的 Issue URL 和呈现回执。下例用于批准建单。`CONSULT`、`EXEC`、`REVIEW` 和完成卡 Reply 续派使用各自的动作和源消息。仅在预期出现审批或建单时添加对应标志。拒绝场景核对 `issue-create:rejected` 和证据中的无建单结果。 [验收 CLI](../scripts/e2e-verify.mjs) · [#42](https://github.com/nantas/discord-bot/issues/42)

   ```bash
   node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs observe \
     --since "$verification_started_at" --expect-action ISSUE_CREATE \
     --expect-source-message "$source_message_url" --expect-approval issue-create:approved \
     --expect-created-issue --expect-presentation --strict --markdown
   ```

   期望未满足、频道漂移、运行器异常退出或缺少对应对账证据时，命令返回非零。`unavailable_pre_rollout` 时输出可用的快照字段，升级后重新采集证据。核对 Bucket 和 `protocolRevision`，保留退出码、对账结果及脱敏草稿。获 D 类授权后回写证据并按范围关单。

2. 核实合入后，以刚抓取的 `origin/main` 为基准，从其他 checkout 预览候选。对照本次任务的范围和证据清单后，按仓库入口执行获准回收。`cleanup` 可用远端跟踪引用验证已合入的分支，本地 `main` 可以继续落后。 [合入后本地收尾](../../../../AGENTS.md#合入后本地收尾)

   清理助手移除目录后若未能删除分支，`cleanup` 复查分支是否仍指向已验证的提交，并核对 upstream 配置是否与清理目标一致。检查通过后，使用 Git 原生的 `branch -d` 对照已验证的目标引用删除分支。Git 会拒绝删除含未合入提交或被其他 worktree 检出的分支。若复查时分支已推进、upstream 冲突或 Git 拒绝删除，`cleanup` 保留分支并报告 `worktreeRemoved`、`branchRemaining` 和 `reason`。

   ```bash
   node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs cleanup --target origin/main
   ```
