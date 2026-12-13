# 工作仓接入与发版验收

以目标仓基线的 `AGENTS.md`、单仓工作流、测试许可和可验证回执为准。准备一个获准的测试实例，使用独立状态目录、频道和 Relay 消费身份。 [领域门禁](../SKILL.md#domain-gates)

## L1 本地验证

```sh
npm run typecheck && npm run check && npm test
node --test --test-timeout=15000 vertical_e2e.test.ts
```

垂直测试用生产装配函数验证 Discord 工具鉴权、隔离工作树、GitHub 评论直投、门禁裁决、完成反馈、终态恢复、零底座改动热接入和 Watchdog。外部服务使用合成端口。

## L2 真实 Pi 接入

在本仓根目录运行 `preflight`。`workflow` 是本仓 `config/workflows/` 内的文件名，不带 `.json`。`target_repo` 指目标仓 checkout，`target_ref` 指准备验证的提交或 ref。提前核对 `origin` 与测试许可。 [配置发现](../../../../docs/architecture/workflow-config-schema.md#配置发现与层叠)

```sh
verify=.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs
node "$verify" preflight --workflow "$workflow" --target-repo "$target_repo" --target-ref "$target_ref"
```

1. 在获准实例登记目标仓和频道，安装受信 GitHub App，写入 v2 工作流。用 `/reload` 确认新的策略生效。
2. 用获准 Discord 身份在目标频道用自然语言派发一个真实改动需求，控制面默认续接或创建该频道唯一未结租约并启动隔离工作树中的原生 Pi。在本机清单核对原生 Pi、隔离工作树和目标分支基线；用 `node cli.ts works --state-dir "$state_dir" --json` 核对租约状态与 `pi_session_id`，用 `/buckets [关键词]` 确认对话已入当日桶。
3. 在获准测试仓提交一条引用该租约 `workId` 的 GitHub 评论，确认原 worker 收到。让 Worker 写一个 `blocked` 回执，在 Discord 核对脱敏门禁，裁决后确认回送，最后检查 `completed` 回执、结构化结果卡与本地终态。核对 Modal 的问题、建议和各方案代价，验证长摘要与背景可私密翻页且无 Markdown 附件。在获准的父频道点击「展开到子区」，复点应跳转原子区。检查子区首轮对话、独立租约、原卡链接与原频道裁决，并确认子区内没有嵌套展开按钮。再验证回收链路：等待空闲 20 分钟后租约转 `hibernated`（无终端属正常），`cli.ts audit` 核对 Herdr 清单状态；随后用 `/close` 或 `/close handoff` 显式关闭或移交，确认干净工作树回收或现场保留。

旧 `live-review`、`live-consult`、`live-exec`、`live-issue-create` 的进程内运行器已退役。以上步骤使用当前 Herdr 执行路径。记录实际模型、目标仓 SHA、工作 ID、观察窗口和结果。

## 验收证据

L4 发布由独立 dist 流程执行。使用同一 `stateDir` 和同一回环服务对照 `health`、`audit` 与 `observe`。`since` 是 UTC ISO 时间戳，`work_id` 是 Discord 或 `cli.ts works` 返回的完整工作 ID。仅在场景预期有门禁、效果或游标证据时加入对应期望。

```sh
verify=.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs
node "$verify" observe --state-dir "$state_dir" --base-url "$base_url" --since "$since" \
  --expect-work "$work_id" --expect-status done --expect-gate approved --strict --markdown
```

可用的额外检查包括 `--expect-effect <status>`、`--expect-delivery <cursor-delivery-id>`、`--expect-min-works <n>` 与 `--expect-no-runner-crash`。`--expect-delivery` 检查事件去重游标中的存储键。工作、门禁、效果和摩擦可按工作 ID 过滤，游标反映同一实例内的观察窗口。严格模式对不健康、门禁频道漂移或窗口内 `herdr_dead` 返回非零。实际评论送达和 Discord 呈现需用同一工作与频道的脱敏证据核对。 [发布与巡检步骤](durable-agent-ops.md#受控上线与服务重启)

在关联 Issue 或 PR 记录命中层级、目标仓 SHA、命令、退出码、脱敏证据及未完成项。目标基线变化后重跑受影响的真实场景。合入核实后按仓库约定完成本地收尾。 [收尾规则](../../../../AGENTS.md#合入后本地收尾)
