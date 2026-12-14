# 多频道分桶与休眠租约运维

本手册覆盖多频道权限、自然日分桶、可休眠编码租约、工作树归档与零进程只读检视的日常运维。所有排查优先使用只读 CLI 与 Discord 命令，不直接写业务账本。 [领域门禁](../SKILL.md#domain-gates) · [系统架构](../../../../docs/architecture/system-architecture.md)

## 多频道与全局 `ops` 权限核查

每仓绑定一个 `primary` 和若干 `topic` 频道，另有无仓全局 `ops` 频道。权限由实例配置与单仓工作流合并而成，`/reload` 全量校验后原子发布快照；无效配置热加载时沿用上一份有效快照。 [频道绑定与权限](../../../../docs/architecture/workflow-config-schema.md#频道绑定与权限)

- `triggerMode` 默认 `all_authorized`：审批组成员可免 `@bot` 直接聊天，未授权账号的普通闲聊被静默忽略；`mention_only` 要求普通消息显式提及 Bot。两种模式均放行显式命令与提及，再经鉴权。
- 仓库频道可按 `allowCrossRepoRead` 跨仓只读；写操作锁死本仓，要求频道绑定该仓且发起人属于该仓审批组。`ops` 频道可跨仓只读，禁止任何仓库写入。
- 核查顺序：`/repos` 确认注册表条目，`/reload` 应用并确认新策略生效，再以获准身份和未授权账号各发一条消息验证直聊与静默行为。

## 自然日 `04:00` 分桶与水位线排查

对话按本地时间 `04:00` 切桶，同一仓库绑定的新桶继承前日脱敏摘要、未结租约和频道最新水位线。每频道至多一个活跃桶。频道改绑仓库或 `ops` 时切换到独立对话桶，同日新桶 ID 依次追加 `_r2`、`_r3` 等后缀。

- `/buckets [关键词]` 列出频道历史桶；关键词检索优先使用 `bucket_turns` 的 FTS5 索引（进程内工具 `search_past_buckets`），命中不足时自动回退大小写不敏感的字面子串匹配（`instr`），支持中日韩文字及混合词；频道和仓库过滤在 `LIMIT` 前执行。
- 交接事件按序追加到业务账本的 `handoff_events`；对话库 `control-plane.sqlite3` 每次对话前按序拉取更高序号事件，逐条在事务中推进水位线，并将符合当前绑定范围的事件写入对话；业务账本不反向保存确认列。因改绑而跳过的跨仓交接事件仍推进频道水位线，改绑回原仓时也不会补入对话，完整记录可在 `events.sqlite3` 的 `handoff_events` 表中查询。
- 水位线卡住或重复时，只读打开 `stateDir/control-plane.sqlite3`，检查 `documents` 表中 `kind = 'control-plane.bucket-sync'` 和 `kind = 'control-plane.channel-watermark'` 的 `syncedHandoffSeq` 及后者的 `activeBucketDate`、`activeBucketRevision`，并与 `handoff_events` 最大序号对照；崩溃续传从已提交水位线开始，不应出现丢失或重复。诊断只读，不手工改库。

## 可休眠分步编码租约运维

从步骤或门禁原卡点「展开到子区」后，以子区 ID 查询独立的桶、交接水位和未结租约。核对 `channel_threads` 的父频道、仓库、来源消息与 `seeded_chunk_count`。无法接入时先确认父频道仍绑定原仓库和操作员权限，再检查 Discord 子区权限。全文未发完时可回原卡私密阅读，或在恢复发文权限后再次点「展开到子区」。Bot 按已登记的分块数从原快照续发。全文已发完时，重复点击只返回已有子区。原门禁仍回原卡裁决。[子区与独立租约](../../../../docs/architecture/control-execution-protocol.md#子区与独立租约)

默认流转：在频道内用自然语言派发 -> 控制面绑定或续接该频道唯一未结编码租约并启动隔离工作树中的原生 Pi -> 工兵回执后直出脱敏结构化结果卡 -> 完成 `completed` 转入 `idle_warm` 热待命 -> 空闲满 20 分钟回收进程转 `hibernated` -> 后续对话凭不可变 `pi_session_id` 校验后冷唤醒。新开第二个编码租约前先结清原编码租约。独立审查和调研默认共享两个辅助槽位，可与编码并行。 [裁决与终态](../../../../docs/architecture/control-execution-protocol.md#裁决与终态)

排障用只读 CLI，注意 `--state-dir` 须为绝对路径：

```sh
node cli.ts works --state-dir "$state_dir" --json
node cli.ts audit --state-dir "$state_dir" --json
```

- `works` 输出各租约的 `status`、`consumed_step_seq`、`pi_session_id` 与目标；`idle_warm` 表示终端热待命，`hibernated` 表示进程已回收但会话与工作树保留。
- `cli.ts audit` 列出全部未结租约（`running`/`blocked`/`idle_warm`/`hibernated`）并对照本机 Herdr 清单。清单不完整且未找到终端时为 `unknown`；`hibernated` 租约无终端属于正常休眠；完整清单中未休眠租约缺失终端时为 `absent`。`e2e-verify.mjs audit` 只对 `running` 与 `blocked` 租约按地址核对名称与路径，不匹配时报告 `ownership_mismatch`。
- 冷唤醒失败常见于会话校验：确认 `session.jsonl` 首行 `type` 为 `session`、`id` 与 `pi_session_id` 一致且 `cwd` 与工作树真实路径一致；校验失败执行器拒绝启动并保留现场，不覆盖会话文件。

## 7 天干净工作树归档与显式回收

自 `hibernated_at` 起满 7 天未唤醒，且确认交付就绪、无待办、无终端占用、工作树干净且无领先提交时自动归档。脏、领先或清洁度无法确认的工作树永久保留；归属未知时保留资源并记录摩擦。

显式回收在 Discord 进行：

- `/close` 或 `mode=close`：仅在步骤结算、交付就绪且无待办时尝试安全回收。工作树干净且无领先提交、回收成功后才转 `done`。`/close` 可用 `work_id` 指定工作。省略时，频道或子区只有一条未结的编码、审查或调研租约才能自动选中。多条并存时按列表中的工作 ID 指定目标，或点击对应结果卡。
- `/close handoff`：租约转 `handed_off`，终端与工作树继续保留现场。
- 文本 `/stop` 无参遵循 `/close` 检查，`/stop <workId>` 请求停止，`/stop [workId] handoff` 移交人工。有本地改动、领先提交或无法核实工作树状态时，停止请求会返回 `confirmation_required`，请在 Discord 原生 `/close` 指定对应 `work_id` 后确认。确认放弃交付会停止工兵、记为 `stopped`，保留脏或领先工作树。核对 `lease_audit_log` 的来源、操作者、处置和工作树状态。

归档或回收前先跑 `node cli.ts audit --state-dir "$state_dir" --json`，核对全部未结租约的 `absent` 与 `unknown`；再用 `node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs audit --state-dir "$state_dir" --base-url "$base_url" --markdown` 复核 `running`/`blocked` 租约的 `absent` 和 `ownership_mismatch`（`$base_url` 按实例部署记录填写，见[本机 Durable Agent 运维](durable-agent-ops.md)；该命令不覆盖 `idle_warm`/`hibernated`）。休眠租约的回收前还须人工核实完整 Herdr 清单与工作树占用；保留类结果待核实归属后再决定是否回收。

## 迟到 GitHub 事件与零进程只读检视

查询状态（`/status`、`/works`、`/gates`、`/frictions`）、查 Issue、对受信仓库基准分支的 Git 只读检视（`read_repo_at_ref`、`github_ask_tools`）以及普通事件分流均不创建工作树、不启动 Herdr 进程。迟到 GitHub 事件写入 `handoff_events`；引用工作 ID 或匹配租约分支时优先路由至仍绑定该仓的原发起频道，否则回退至该仓 `primary` 频道或全局 `ops` 频道。检视耗 CPU 或磁盘属正常，不代表产生了执行面资源；确认"零进程"以 `node cli.ts works --state-dir "$state_dir" --json` 中无新增运行中租约为准。

## 验收证据

运维验证按改动路由至 L1 与适用的 L2/L4，记录命令、退出码与脱敏结果。 [验证矩阵](../SKILL.md#按改动路由的验证矩阵) · [本机巡检](durable-agent-ops.md#日常只读巡检)
