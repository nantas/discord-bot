# 控制与执行协议

本文描述 [#128](https://github.com/nantas/discord-bot/issues/128) 的目标协议，实施依赖见[路线图](../ROADMAP.md)。`ControlPlane` 校验操作者和频道策略，通过 `ControlStore` 与 `HerdrExecutor` 管理编码租约。[系统架构](system-architecture.md) · [工作流配置](workflow-config-schema.md)

## Discord 入口

每仓至多一个 `primary` 和任意数量的 `topic` 频道，另有无仓 `ops` 频道。启用免提及模式时，获准操作员可直接聊天，未授权普通闲聊静默忽略；显式命令和提及仍经鉴权。仓库频道可按策略和目标仓权限跨仓只读，写操作只允许本频道所绑定仓库的获准操作员。`ops` 可跨仓只读，禁止仓库写入。

频道绑定与工作流独立。登记且受信的仓库无须工作流即可绑定、对话、读取基准分支和派发租约。读取目标仓可由其工作流或任一仓库频道审批组授权，写入仍须当前频道审批组授权。无主频道的工作流将仓库通知回退至可用的 `ops`。

`/channel` 管理绑定，`/repo` 查看目录和管理注册表，`/workflow show|create|edit|delete` 管理单仓工作流。查看卡及基础配置、事件路由表单按账号和原频道鉴权；变更仅全局运维组可预检，5 分钟内确认时复查权限、租约、文件指纹与安装权限，重载失败恢复原文件。见[管理命令](workflow-config-schema.md#discord-管理命令)。

进程内只读工具包括 `inspect_fleet`、`search_past_buckets`、`read_repo_at_ref` 和 `github_ask_tools`。历史检索限定频道或同仓，Git 检视只读取受信仓库基准分支对象。查询状态、Issue、代码及普通事件分流无需工作树或 Herdr 进程。

`dispatch_work_step` 的 `mode` 默认为 `coding`，续接频道或子区唯一未结编码租约，缺席时创建。显式新开第二条编码租约前须结束原编码租约。`review` 和 `research` 每次派发都申请独立辅助槽，可以与编码并行。`ControlStore` 在写事务中检查辅助租约总数，`maxAuxiliaryPerChannel` 默认 2，等待裁决、热待命和休眠都占用原槽位。部署记录由 `is_deployment` 独立标记，旧 `deploy-*` 记录在升级时识别。`close_work_lease` 默认按 `done` 检查交付，另支持停止或人工移交。`inspect_fleet` 和对话的未结租约摘要展示最近已结算步骤的摘要、交付就绪度和待办。`inspect_fleet` 提供 `works[].mode`、`works[].links`、`currentChannel`、指向编码租约的 `currentChannelLeaseWorkId`、冲突时的 `currentChannelLeaseBlockedByOtherRepo` 和 `works[].inCurrentChannel`。频道换绑后若仍有旧仓未结租约，派发会被阻止且不暴露旧租约的 `workId`；须由具备原仓权限的操作者关闭旧租约，或使用其他话题频道。

| 命令 | 行为 |
| --- | --- |
| `/status`、`/works [all]`、`/gates`、`/frictions` | 查询状态、工作、门禁及摩擦。 |
| `/reload`、`/repos` | 热加载配置或管理仓库注册表。 |
| `/buckets [关键词]`、`/close [mode] [work_id]` | 查询历史桶，或按 `work_id` 关闭、移交当前频道的工作。`mode` 可选 `close` 或 `handoff`。 |
| `/stop [workId] [handoff]` | 文本命令：无参按 `/close` 检查交付条件，`handoff` 记为 `handed_off`，指定 `workId` 默认记为 `stopped`。 |
| `/gate <gateId> <选项> [说明]` | 文本命令，保留给无障碍和自动化调用。门禁卡也可直接裁决或打开「附说明裁决…」表单。 |
| `/deploy` | 在启用时预检并确认独立发布。 |

`/close` 和 `close_work_lease` 省略 `work_id` 时，在当前频道或子区查找所有未结的编码、审查和调研租约，排除部署记录。仅有一项时处理该项。多项并存时只列出工作 ID、模式和状态，须指定 `work_id` 或点击对应工作卡，不能隐式选择编码租约。换绑后隐藏旧仓工作标识。

`/status` 公开展示全局健康、发布版本、进程和策略信息，并分别统计运行中、阻塞、热待命、已休眠、待确认事项、待核查操作和累计摩擦。仅在服务健康且没有待确认事项、阻塞工作和待核查操作时提示无需操作。「刷新」原地更新面板，三个列表快捷入口只向点击者显示可见记录。文本 `/status` 返回短摘要。

`/works`、`/gates`、`/frictions`、`/buckets` 和 `/repos` 的斜杠查询在权限过滤后计数，每页 8 条，翻页和切换范围原地更新私密卡片。工作与门禁的「详情」重新鉴权。`/works` 默认列活跃租约，可切换到最近 30 条。`/buckets` 默认列当前频道与绑定的自然日桶，可切换到最近对话。关键词沿用同仓检索和 `ops` 单频道边界。关键词列表翻页只携带随机标识，进程内最多保留 256 条查询，15 分钟失效，按频道、绑定仓库和账号复核。失效、重启或不匹配时须重新查询。`/repos` 空参数等同 `list`，读取注册表不会重载策略。注册表修改和参数错误的斜杠回执同样只对发起人可见。

## 隔离启动与回执

执行器按 `workId` 分别创建专用非基线分支，在受信根下的独立工作树启动 Pi。审查和调研的 `task.md` 要求只读检视指定 ref，结果写入本工作回执。隔离依赖独立工作树和分支，只读要求由任务说明约束。每步按回合游标导出脱敏增量和此前回执，写入 `stateDir/works/<workId>/steps/step-<seq>-context.md`。首次派发、热续接、冷唤醒和重启后补发都使用同一份步骤说明。`hc send` 消息、`task.md` 和步骤上下文首部均写明 `workId`、当前 `stepSeq`、`contextPath` 和唯一的 `receiptPath`。门禁裁决续接也使用这个首部，正文保留脱敏后的决定和说明。

工兵每次都要重读 `task.md` 和当前步骤上下文。历史回执只读，禁止覆盖或复用此前的序号和路径。只向当前 `receipts/step-<seq>.json` 发布含相同 `stepSeq` 的 v3 JSON，先在同目录写完临时文件，再原子 `rename`，目标已存在时停止。执行器在创建工作树和步骤目录前、首次发送前分别检查目标冲突，保留意外文件。`pending` 步骤仅在有 `step_send:<workId>:<seq>` 发送意图且结果未知时可凭合法回执恢复。每步按序消费，首次结算固化到 `work_steps`。

```json
{
  "version": 3,
  "workId": "w_0123456789ab",
  "deliveryReadiness": "local_unpushed",
  "pendingActions": ["待裁决后补齐兼容性测试"],
  "linkedObjects": [{ "kind": "issue", "number": 17, "relation": "refs" }],
  "stepSeq": 1,
  "status": "blocked",
  "summary": "已准备变更，等待选择兼容策略。",
  "artifacts": ["docs/compatibility.md"],
  "gate": {
    "kind": "approval",
    "title": "是否继续使用兼容策略",
    "payload": "保留旧格式读取并新增新格式验证。",
    "background": "仍有调用方使用旧格式。",
    "impact": "立即切换会使这些调用方读取失败。",
    "recommendation": "建议先保留双读，等待调用方迁移。",
    "refs": ["docs/compatibility.md"],
    "options": [
      { "label": "保留双读", "decision": "approved", "description": "两个版本均可读取", "action": "加入兼容解析器", "tradeoff": "需要维护两套用例" },
      { "label": "暂停切换", "decision": "rejected", "action": "保留旧版", "tradeoff": "推迟新格式上线" }
    ]
  }
}
```

`version`、`workId`、`stepSeq`、`status` 和 `summary` 必填；状态为 `completed`、`blocked` 或 `failed`。回执内容必须可共享且不含凭据，摘要与门禁载荷在入账和出站前脱敏。

v3 另需 `deliveryReadiness`（`local_unpushed`、`pushed_no_pr`、`pr_open` 或 `ready_to_close`）和 `pendingActions`（至多 50 个非空字符串，每项 500 字以内）。可选 `linkedObjects` 至多 50 项，每项含 `kind`（`issue` 或 `pull_request`）、正整数 `number` 和非空 `relation`（100 字以内）。仍接受旧 v2 回执。完成步骤时实查 Git，只有干净且无领先提交才允许就绪，其他情况按本地未交付保留。已入账的旧步骤在关闭时重新检查。

门禁仍接受字符串选项和原有的 `label`、`decision` 对象。v2 可选 `background`、`impact`、`recommendation` 上限依次为 4,000、1,500、600 个 UTF-16 单元。`refs` 最多 10 条，每条 300。每个对象选项可增加 `description`（100）、`action`（300）、`tradeoff`（300）。非法门禁沿用告警回退。入账前脱敏，结构化内容写入 `gates.details_json`，选项写入 `options_json`。`payload_hash` 对类型、标题、载荷、完整选项和结构化详情的规范 JSON 求 SHA-256。新结构化门禁按钮和表单 ID 携带完整哈希的 base64url 编码，交互时校验版本，裁决事务内再核对持久快照。旧门禁 `details_json IS NULL` 沿用原哈希、按钮 ID 和回放语义。

`buildHerdrPiCommand` 按顺序合并当前 Node 可执行文件目录、绝对路径 `piBin` 的目录（如适用）、`~/.pi/agent/bin`、`~/.local/bin`、`/opt/homebrew/bin`、`/opt/homebrew/sbin`、继承的 `PATH` 和系统路径 `/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`，过滤非绝对路径并去重。投递前须确认终端名称、规范化工作目录及 `live` 状态；首次启动、冷唤醒、启动前恢复和重绑或替换终端（`terminal_rebound`）严格要求 Pi `idle`，已完成此前步骤的同地址热续接接受 `idle` 或 `done`。未就绪时保留待投递状态供对账。冷唤醒前须确认会话文件为普通文件，`session.jsonl` 首行的 `type` 为 `session`、`id === pi_session_id` 且 `cwd` 的真实路径与工作树一致；校验失败拒绝启动并保留现场。

Herdr 地址仅用于定位当前终端。地址被不同名称且工作目录明确在本工作树以外的终端复用时，回退到唯一的同名终端。重名、同名目录错误、未知占用或不完整清单均阻止重启。休眠、热待命和门禁裁决后续接共用冷唤醒校验。先验证会话、工作树占用与未决启动副作用，拒绝唤醒时保留已退出终端的记录。通过后才能移除本工作的已退出终端，再读取清单并重复校验，防止移除期间有其他进程进入工作树。仅 `live` 终端占用工作树。遇到已删除目录，按逻辑路径和最近存在祖先的真实路径检查占用。`realpath` 返回 `ENOENT` 时，只有 `lstat` 也确认路径不存在才向上查找。残留的悬空符号链接视为占用无法核实。`running` 已投递且缺失回执的步骤仍按异常退出处理。

### 当前步骤缺少有效回执

执行器在工作锁内仅结算 `consumedStepSeq + 1` 对应的合法回执。读取要求目录和普通文件无符号链接，文件不超过 1 MiB。结算事务在 `runtime_meta` 的 `receipt_fp:<workId>` 保存最近一步序号和 SHA-256 指纹，指纹使用文件身份、修改时间和本次解析的同一份字节。有指纹时，上一步文件被删除、变得无效或不安全、指纹不再匹配，都视为发生变化。旧账本缺少指纹时，无效或不安全的文件也视为变化，合法文件则对照已结算行的状态和脱敏摘要。仅检查紧邻的上一步。执行器不会用旧文件结算新步骤，也不会改写或修复历史文件。

只有运行中的当前步骤已发送且未结算、完整本机清单确认终端归属和工作目录时，才观察 Pi 的 `done` 或 `idle`。这两种状态都不能证明步骤已完成。连续等待默认 60 秒（`missingReceiptGraceMs`），工作中或状态未知时重新计时。上一步文件已改变时可提前诊断。执行器在清单查询后和记录诊断前复读当前回执，合法回执优先结算。仍缺失、内容无效或路径不安全时，`/frictions` 显示 `manual_correction`，含工作、步号、相对路径、探查结果、前一步是否变化和处置，不含原文或主机绝对路径。

`receipt_watch:<workId>:<seq>` 持久保存投递地址、等待起点和去重标记。仅在当前文件缺失或内容无效、当前与上一步回执均无安全风险、地址与投递时相同且未重绑、会话 ID 和真实工作目录匹配时，执行器先持久登记提醒，再向该终端发送至多一次纠错。只允许在已有完成证据时补交当前回执，文件已存在即停止，禁止重做任务或外部操作。发送失败或结果不明均不重试。

无法安全提醒时，首次诊断立即在同一条 `manual_correction` 中说明原因并提示获准操作员检查后使用 `/close handoff`，同时持久记录 `reported` 和 `handoffAdvised`。此后即使文件或会话恢复正常、执行器重启，该步也不会再自动提醒。若已尝试提醒，再连续等满一个宽限期仍无有效回执时，单独记录一次移交指引。指引本身不会关闭租约，迟到的合法回执仍可正常结算。人工移交保留终端和工作树。步骤结算或失败时清除观察记录，租约关闭或归档时一并清除指纹。

## 裁决与终态

1. `blocked` 回执的脱敏载荷和选项写入 `gates`，发送人工裁决卡。获准人员裁决后记录结果，恢复同一租约的下一步；终端已回收时先校验并冷唤醒。
2. `completed` 固化步骤回执并将租约转为 `idle_warm`，不终结租约。`failed` 固化回执并记录失败。控制面直接向原频道发送脱敏结构化结果卡，包括工作、步骤、状态、摘要及产物，不再唤醒对话模型复述。
3. 交接事件按序追加到 `handoff_events`，下一次对话前按单事件事务同步水位线。迟到 GitHub 事件回到原频道当前活跃桶。
4. 进入 `idle_warm` 时记录 `idle_since_at`，从该时刻起空闲满 20 分钟后，确认终端归属并回收进程，租约转 `hibernated`，记录实际进入休眠的 `hibernated_at`，保留 `pi_session_id`、会话和工作树以供唤醒。休眠期间无终端属于正常状态。
5. 从 `hibernated_at` 起满 7 天未唤醒，且确认交付就绪、无待办、无终端占用、工作树干净且无领先提交时自动归档；脏、领先或清洁度无法确认的工作树永久保留。归属未知时保留资源并记录摩擦。显式关闭或移交也遵循资源安全检查。

门禁卡标出仓库、分支、工作与步号、校验值，按问题、目标、本步背景与进展、影响、工兵建议、各选项行动和代价、引用与产物组织正文（约 3,200 字）。缺少背景时使用本步脱敏摘要。打开说明表单前同步检查频道绑定、工作写权限、门禁状态和选项。Modal 顶层 `TextDisplay` 复述问题、影响、建议和方案，两个 `Label` 分别包裹单选框和说明输入框。选项描述依次取说明、行动、代价并限制为 100 字。顶层组件 1–5 项，卡片与 Modal 各自的 `TextDisplay` 合计上限为 4,000 字。新旧按钮、表单提交和文本命令共享工作锁内的裁决逻辑。提交后原卡显示裁决人、选项、说明和时间，禁用裁决按钮并保留阅读入口。编辑失败保留已提交的裁决，重复裁决不会再次派发。

结果卡记录分支、步骤、摘要与产物，正文最多 2,800 字，超限时给出约 1,900 字预览与关键产物。后续结果卡发出后禁用旧卡的关闭与移交按钮。休眠时复查工作树并编辑原卡。步骤交付尚未就绪、仍有待办或 Git 未确认干净时，显示待继续交付和待办，只保留移交、阅读与展开入口。按钮在工作锁内核对当前步骤、结算进度、待命或休眠状态和操作权限。关闭或移交后原卡显示终态并禁用操作，命令回执独立返回。

关闭在工作锁内核对步骤结算、交付状态和 Git。未确认的 `stopped` 请求遇到脏、领先或无法核实的工作树时保留工兵与工作树，记录 `blocked` 审计并返回 `confirmation_required`。`complete_clean` 通过检查、停止终端并确认工作树回收后才记为 `done`。Discord 原生 `/close` 或旧卡按钮遇到阻塞时私密提示选择，`handoff_preserve` 保留终端、会话和工作树并记为 `handed_off`，`discard_unpushed` 需要明确点击确认，停止工兵并记为 `stopped`，保留脏或领先的工作树。工具或文本命令返回 `confirmation_required` 时由操作员在 Discord 完成选择。每次处置记录到 `lease_audit_log`，重启后沿用持久关闭意图和操作者信息。

## 私密全文阅读

步骤卡、门禁卡和 `/works` 详情上的「查看完整摘要」或「查看完整背景」使用 `cpr:` 持久按钮。每次点击重新按实时账号、频道与仓库权限查询 SQLite，公开卡先私密确认，私密分页原地更新。页码与来源 ID 不含正文或令牌。换步、关单、裁决、重启或旧交互令牌到期后，可从仍可访问的原卡重新打开。每页正文约 3,300 字，按标题、段落和行切分，保护代理对并续接代码围栏。正文脱敏，清理控制字符、屏蔽提及并禁用 Discord 提及解析，保留安全 Markdown 和受信 GitHub 链接。

Discord 全文不再生成 `.md` 附件。通用 HumanGate 从持久脱敏快照重算 `payloadHash` 并核对呈现收据，已有附件证据仍逐字校验。含差异的溢出内容继续使用 `.diff` 并核对全文。配置差异继续使用 `config-diff.txt`。

## 子区与独立租约

仅在获准人员点击公开原卡「展开到子区」（`cpt:`）时向 Discord 创建子区，自动归档时间 4,320 分钟。同一来源消息串行处理，创建成功后登记 `channel_threads`，按每条至多 1,900 字发送完整脱敏资料。首条附原卡链接，每次成功累加 `seeded_chunk_count`。缺少创建权限时不登记，提示改用阅读器。发文中断后再次点击，按持久进度从原始脱敏快照补发剩余分块，每块重试使用相同的消息 nonce。全部发送成功后，重复点击只私密返回已有子区的跳转入口。子区可见范围取决于 Discord 父频道权限，Bot 需要 Create Public Threads 与 Send Messages in Threads。

未登记子区静默忽略。已登记子区要求父频道仍绑定原仓库，沿用其当前策略并独立分桶、同步水位和接收交接事件。`/workflow` 和 `/channel` 等管理命令在子区使用父频道的实时授权。修改配置仍需全局运维权限，确认时复核发起者和原子区。首次对话注入原卡脱敏资料与工作、分支信息，不读取父频道对话历史。子区内历史检索限定本子区。编码工作使用 `works.channel_id = works.thread_id = thread_id`，按子区续接租约，结果卡和新门禁只发送到本子区，不显示嵌套展开入口。原门禁只能在原频道裁决。

## GitHub 对象关系与投递

- `ObjectGraphStore` 在 `github_objects` 按仓库、类型和编号更新对象，忽略较旧状态。`object_links` 保存 v3 回执、工作 ID 提及、分支匹配、PR 标题与正文中的 `Refs`、`Closes`、`Fixes` 和 `Resolves #N`，以及 Issue 时间线中经校验的同仓 PR 引用。首次升级回填已有回执。结果卡和动态卡均可显示 `Work w_123 ↔ PR #247 (draft) → refs Issue #243`，已知 PR 状态使用 draft、open、merged 或 closed。
- `issues/*` 的状态、标签、类型和阶段变化随通知推进快照基线。离线对账只为有具体差异的字段生成 `issue_snapshot/changed`，投递时再次校验最新状态和在途 webhook。时间戳变化、标签重排和空差异静默处理。
- `agent` 路由在 `github_agent_queue` 中按同仓同对象等待最后一项事件后 25 秒。EventBus 轮询到期对象，将相同 `commentId` 的最后版本交给一次只读分流或原工兵。进程重启后继续等待，失败保留队列供重试。PR 开启、合并和提交评审立即处理。
- `GitHubDigestEngine` 按频道、仓库、类型和对象编号复用 `notification_digests` 中最近一次更新未满 5 分钟的窗口。第一条发卡，后续条目原地编辑；相同评论 ID 替换旧内容，账本保留最近 50 项，卡片显示最近 6 项。Discord 返回未知消息 10008 时重发并更新消息 ID，其他失败重试原操作。`discord_deliveries` 为每个参与发送或编辑的事件记录投递键、消息 ID、动作和时间，以 `event_id` 对应 `event_inbox`。只交给工兵的事件无需发卡。
- `handoff_events` 对普通通知每窗口只写一次 `github_digest`，保留来源桶、目标仓库、简短动态和关系。PR 开启、合并、提交评审和直接匹配未结租约时追加关键摘要。对话水位线继续识别旧 `late_github_event`，缺少对象编号的旧事件沿用原投递协议。

## 发布确认

`/deploy` 和部署卡按钮要求频道仍绑定同一租户，由部署模块独立校验 `selfDeploy.operatorGroup`、允许的频道和目标仓库。部署操作员无需同时属于仓库审批组。

自身仓库合入事件符合操作者白名单且预检通过时，可提供与 `/deploy` 共用的确认入口。确认锁定完整目标 SHA、发布配置和有效期；独立 Deployer LaunchAgent 执行获批发布并验证结果。[启用 Discord 自部署](../native-runtime.md#启用-discord-自部署)
