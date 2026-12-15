# 本机 Durable Agent 运维

从仓库根目录运行 Node.js 24。巡检使用运行实例的真实 `stateDir`、回环地址和 LaunchAgent 标签。以下变量由操作者依据实例部署记录填写。 [本机运行配置](../../../../docs/native-runtime.md) · [生产操作门禁](../SKILL.md#domain-gates)

## 日常只读巡检

```sh
verify=.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs
base_url=http://127.0.0.1:5432
node cli.ts status --state-dir "$state_dir" --json
node cli.ts works --state-dir "$state_dir" --json
node cli.ts gates --state-dir "$state_dir" --json
node cli.ts frictions --state-dir "$state_dir" --json
node cli.ts audit --state-dir "$state_dir" --json
node "$verify" health --base-url "$base_url" --label "$service_label" --deploy-root "$deploy_root"
node "$verify" audit --state-dir "$state_dir" --base-url "$base_url" --markdown
```

`health` 核对当前 PID、dist 元数据、日志、就绪状态与健康 JSON。`launchctl list` 的上次退出码属于前一个进程。`audit` 用 `/api/status` 和同一实例的 SQLite 对照活跃工作、门禁、未知效应、近期摩擦及游标，并从本机 Herdr 清单核对活跃工作的终端。清单缺失或不完整时报告 `unknown`，完整清单中缺失已绑定地址时报告 `absent`，地址对应到其他名称或路径时报告 `ownership_mismatch`。保留归属未确定的资源。

## SQLite 账本与恢复

`events.sqlite3` 保存租约的当前状态与 Relay inbox。使用只读 CLI 观察，以 `workId`、门禁 ID、仓库和游标标识关联结果。检查活跃工作时，比对 `task.md`、回执文件、当前终端和摩擦条目；`idle_warm` 为热待命，`hibernated` 为进程已回收但保留 `pi_session_id`、会话和工作树，属正常状态。执行器用分步回执结算工作，完成后控制面直出脱敏结构化结果卡。终端缺席或退出且无回执时，查看脱敏 `herdr_dead` 记录。租约流转与唤醒校验详见 [多频道分桶与休眠租约运维](bucket-lease-ops.md#可休眠分步编码租约运维)。

`/close` 或 `mode=close` 仅在已交付、无待办且通过 Git 和回收检查时记为 `done`。`/close handoff` 记为 `handed_off` 并保留终端与工作树。`/close` 可用 `work_id` 指定目标。省略时只处理当前频道唯一未结的编码、审查或调研租约。多条并存时按列表中的工作 ID 指定目标，或点击对应工作卡片。文本 `/stop` 无参遵循关闭检查，指定工作时请求停止，带 `handoff` 时移交。未交付或 Git 状态无法核实时保留工兵，用 Discord 原生 `/close` 确认处置方式，放弃交付会记为 `stopped` 并保留脏或领先工作树。按 `work_id` 查 `lease_audit_log` 核对操作者、来源和结果。SQLite 迁移前取得一致备份，获准切换后核对 `PRAGMA foreign_key_check`、游标和已有工作。Pi Durable 对话库 `control-plane.sqlite3` 旧库升级使用 `.pre-v3.bak` 私有备份。 [回执与终态](../../../../docs/architecture/control-execution-protocol.md#裁决与终态)

## 本机环境与代码修复

在受信 Worktrunk 工作树中修复代码。调度和回复验证优先运行 `node --test --test-timeout=15000 vertical_e2e.test.ts`，再跑完整 L1。自然语言派发、分桶检索与租约休眠排障见 [多频道分桶与休眠租约运维](bucket-lease-ops.md)。已合入任务按仓库约定核对工作树用途、终端归属和合入证据后回收。 [协作约定](../../../../AGENTS.md#合入后本地收尾)

## 受控上线与服务重启

在主开发 checkout 预览已获批完整 SHA。服务原本停止且明确获准恢复时，在预览和应用均加 `--allow-stopped`。

```sh
verify=.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs
node "$verify" rollout --expected-sha "$approved_sha" --deploy-root "$deploy_root" --label "$service_label"
node "$verify" rollout --expected-sha "$approved_sha" --deploy-root "$deploy_root" --label "$service_label" --apply
```

发布工具归档目标版本，构建独立 dist，按相同 SHA 核对替换进程和发布元数据。失败时按工具输出核对回切及健康。需要选择历史版本时，使用 `rollout --rollback` 预览并按授权对同一目标加 `--apply`。发布后执行日常只读巡检与带预期的 `observe --strict`。 [从开发 checkout 迁移](../../../../docs/native-runtime.md#从开发-checkout-迁移) · [验收证据](e2e-onboarding-verify.md#验收证据)
