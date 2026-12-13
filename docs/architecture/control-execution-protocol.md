# 控制与执行协议

本文描述 [#128](https://github.com/nantas/discord-bot/issues/128) 的目标协议，实施依赖见[路线图](../ROADMAP.md)。`ControlPlane` 校验操作者和频道策略，通过 `ControlStore` 与 `HerdrExecutor` 管理编码租约。[系统架构](system-architecture.md) · [工作流配置](workflow-config-schema.md)

## Discord 入口

每仓一个 `primary` 和多个 `topic` 频道，另有无仓 `ops` 频道。启用免提及模式时，获准操作员可直接聊天，未授权普通闲聊静默忽略；显式命令和提及仍经鉴权。仓库频道可按策略和目标仓权限跨仓只读，写操作只允许本频道所绑定仓库的获准操作员。`ops` 可跨仓只读，禁止仓库写入。

进程内只读工具包括 `inspect_fleet`、`search_past_buckets`、`read_repo_at_ref` 和 `github_ask_tools`。历史检索限定频道或同仓，Git 检视只读取受信仓库基准分支对象。查询状态、Issue、代码及普通事件分流无需工作树或 Herdr 进程。

编码工具 `dispatch_work_step` 默认续接频道唯一未结租约，无租约时创建；已有未结租约时请求新租约须先关闭或移交原租约。`close_work_lease` 支持完成、停止或人工移交。`inspect_fleet` 提供 `currentChannel`、`currentChannelLeaseWorkId`、冲突时的 `currentChannelLeaseBlockedByOtherRepo` 和 `works[].inCurrentChannel`。频道换绑后若仍有旧仓未结租约，派发会被阻止且不暴露旧租约的 `workId`；须由具备原仓权限的操作者关闭旧租约，或使用其他话题频道。

| 命令 | 行为 |
| --- | --- |
| `/status`、`/works [all]`、`/gates`、`/frictions` | 查询状态、工作、门禁及摩擦。 |
| `/reload`、`/repos` | 热加载配置或管理仓库注册表。 |
| `/buckets [关键词]`、`/close [handoff]` | 斜杠命令：查询历史桶或关闭、移交当前租约；`/close` 不接受 `workId`。 |
| `/stop [workId] [handoff]` | 文本命令：无参记为 `done`，`handoff` 记为 `handed_off`，指定 `workId` 默认记为 `stopped`。 |
| `/gate <gateId> <选项> [说明]` | 文本命令，保留给无障碍和自动化调用。门禁卡也可直接裁决或打开「附说明裁决…」表单。 |
| `/deploy` | 在启用时预检并确认独立发布。 |

`/status` 公开展示全局健康、发布版本、进程和策略信息，并分别统计运行中、阻塞、热待命、已休眠、待确认事项、待核查操作和累计摩擦。仅在服务健康且没有待确认事项、阻塞工作和待核查操作时提示无需操作。「刷新」原地更新面板，三个列表快捷入口只向点击者显示可见记录。文本 `/status` 返回短摘要。

`/works`、`/gates`、`/frictions`、`/buckets` 和 `/repos` 的斜杠查询在权限过滤后计数，每页 8 条，翻页和切换范围原地更新私密卡片。工作与门禁的「详情」重新鉴权。`/works` 默认列活跃租约，可切换到最近 30 条。`/buckets` 默认列当前频道与绑定的自然日桶，可切换到最近对话。关键词沿用同仓检索和 `ops` 单频道边界。翻页只携带随机标识，进程内最多保留 256 条查询，15 分钟失效，按频道、绑定仓库和账号复核。失效、重启或不匹配时须重新查询。`/repos` 空参数等同 `list`，读取注册表不会重载策略。注册表修改和参数错误的斜杠回执同样只对发起人可见。

## 隔离启动与回执

执行器在受信根下的专用非基线分支启动 Pi。每步按回合游标导出脱敏增量和此前回执，写入 `stateDir/works/<workId>/steps/step-<seq>-context.md`。首次派发、热续接、冷唤醒和重启后补发都使用同一份步骤说明。`hc send` 消息、`task.md` 和步骤上下文首部均写明 `workId`、当前 `stepSeq`、`contextPath` 和唯一的 `receiptPath`。门禁裁决续接也使用这个首部，正文保留脱敏后的决定和说明。

工兵每次都要重读 `task.md` 和当前步骤上下文。历史回执只读，禁止覆盖或复用此前的序号和路径。只向当前 `receipts/step-<seq>.json` 发布含相同 `stepSeq` 的 v2 JSON，先在同目录写完临时文件，再原子 `rename`，目标已存在时停止。执行器在建步和发送前检查目标冲突，保留意外文件。`pending` 步骤仅在有 `step_send:<workId>:<seq>` 发送意图且结果未知时可凭合法回执恢复。每步按序消费，首次结算固化到 `work_steps`。

```json
{
  "version": 2,
  "workId": "w_0123456789ab",
  "stepSeq": 1,
  "status": "blocked",
  "summary": "已准备变更，等待选择兼容策略。",
  "artifacts": ["docs/compatibility.md"],
  "gate": {
    "kind": "approval",
    "title": "是否继续使用兼容策略",
    "payload": "保留旧格式读取并新增新格式验证。",
    "options": ["Approve", "Reject"]
  }
}
```

`version`、`workId`、`stepSeq`、`status` 和 `summary` 必填；状态为 `completed`、`blocked` 或 `failed`。回执内容必须可共享且不含凭据，摘要与门禁载荷在入账和出站前脱敏。

`buildHerdrPiCommand` 按顺序合并当前 Node 可执行文件目录、绝对路径 `piBin` 的目录（如适用）、`~/.pi/agent/bin`、`~/.local/bin`、`/opt/homebrew/bin`、`/opt/homebrew/sbin`、继承的 `PATH` 和系统路径 `/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`，过滤非绝对路径并去重。投递前须确认终端名称、规范化工作目录及 `live` 状态；首次启动、冷唤醒、启动前恢复和重绑或替换终端（`terminal_rebound`）严格要求 Pi `idle`，已完成此前步骤的同地址热续接接受 `idle` 或 `done`。未就绪时保留待投递状态供对账。冷唤醒前须确认会话文件为普通文件，`session.jsonl` 首行的 `type` 为 `session`、`id === pi_session_id` 且 `cwd` 的真实路径与工作树一致；校验失败拒绝启动并保留现场。

### 当前步骤缺少有效回执

执行器在工作锁内仅结算 `consumedStepSeq + 1` 对应的合法回执。读取要求目录和普通文件无符号链接，文件不超过 1 MiB。结算事务在 `runtime_meta` 的 `receipt_fp:<workId>` 保存最近一步序号和 SHA-256 指纹，指纹使用文件身份、修改时间和本次解析的同一份字节。旧账本缺少指纹时，对照已结算行的状态和脱敏摘要。检查仅涉及紧邻的上一步，变化可作为诊断依据。执行器不会用旧文件结算新步骤，也不会改写或修复历史文件。

只有运行中的当前步骤已发送且未结算、完整本机清单确认终端归属和工作目录时，才观察 Pi 的 `done` 或 `idle`。这两种状态都不能证明步骤已完成。连续等待默认 60 秒（`missingReceiptGraceMs`），工作中或状态未知时重新计时。上一步文件已改变时可提前诊断。执行器在清单查询后和记录诊断前复读当前回执，合法回执优先结算。仍缺失、内容无效或路径不安全时，`/frictions` 显示 `manual_correction`，含工作、步号、相对路径、探查结果、前一步是否变化和处置，不含原文或主机绝对路径。

`receipt_watch:<workId>:<seq>` 持久保存投递地址、等待起点和去重标记。仅在当前文件缺失或内容无效、地址与投递时相同且未重绑、会话 ID 和真实工作目录匹配时，执行器先持久登记提醒，再向该终端发送至多一次纠错。只允许在已有完成证据时补交当前回执，文件已存在即停止，禁止重做任务或外部操作。发送失败或结果不明均不重试。无法安全提醒时，或提醒后又等满一个宽限期仍无有效回执时，记录一次人工检查和 `/close handoff` 指引。移交保留终端和工作树。迟到的合法回执仍可正常结算。步骤结算或失败时清除观察记录，租约关闭或归档时一并清除指纹。

## 裁决与终态

1. `blocked` 回执的脱敏载荷和选项写入 `gates`，发送人工裁决卡。获准人员裁决后记录结果，恢复同一租约的下一步；终端已回收时先校验并冷唤醒。
2. `completed` 固化步骤回执并将租约转为 `idle_warm`，不终结租约。`failed` 固化回执并记录失败。控制面直接向原频道发送脱敏结构化结果卡，包括工作、步骤、状态、摘要及产物，不再唤醒对话模型复述。
3. 交接事件按序追加到 `handoff_events`，下一次对话前按单事件事务同步水位线。迟到 GitHub 事件回到原频道当前活跃桶。
4. 进入 `idle_warm` 时记录 `idle_since_at`，从该时刻起空闲满 20 分钟后，确认终端归属并回收进程，租约转 `hibernated`，记录实际进入休眠的 `hibernated_at`，保留 `pi_session_id`、会话和工作树以供唤醒。休眠期间无终端属于正常状态。
5. 从 `hibernated_at` 起满 7 天未唤醒，且确认无终端占用、工作树干净且无领先提交时自动归档；脏、领先或清洁度无法确认的工作树永久保留。归属未知时保留资源并记录摩擦。显式关闭或移交也遵循资源安全检查。

门禁卡按裁决含义区分批准和拒绝。打开说明表单前同步检查频道绑定、工作写权限、门禁状态和选项，直接展示由 `Label` 包裹的单选框和说明输入框。新旧按钮、表单提交和文本命令共享工作锁内的裁决逻辑。提交后原卡显示裁决人、选项、说明和时间，禁用全部按钮。编辑失败保留已提交的裁决，重复裁决不会再次派发。

结果卡记录分支、步骤、摘要与产物，合计超过 1,600 个字符的摘要和产物随卡附上脱敏全文。后续结果卡发出后禁用旧卡操作。休眠只编辑原卡并保留关闭和移交入口。按钮在工作锁内核对当前步骤、结算进度、待命或休眠状态和操作权限。关闭或移交后原卡显示终态并禁用操作，命令回执独立返回。

## 发布确认

`/deploy` 和部署卡按钮要求频道仍绑定同一租户，由部署模块独立校验 `selfDeploy.operatorGroup`、允许的频道和目标仓库。部署操作员无需同时属于仓库审批组。

自身仓库合入事件符合操作者白名单且预检通过时，可提供与 `/deploy` 共用的确认入口。确认锁定完整目标 SHA、发布配置和有效期；独立 Deployer LaunchAgent 执行获批发布并验证结果。[启用 Discord 自部署](../native-runtime.md#启用-discord-自部署)
