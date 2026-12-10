# Durable Agent 控制面路线图

本文是 [Issue #93](https://github.com/nantas/discord-bot/issues/93) 的仓内多会话实施路线图，基线为 `origin/main` `ae00674`。v2 用一个单写者 Pi Durable 控制面替换自定义多仓事务协议，并加上 Leader 驱动的跨仓人审门禁和本仓自主运维。GitHub Issues 仍是工作票真源。本文记录目标、依赖、路径和可证伪验收判据。支柱 2、支柱 3 与 F1 至 F5 已裁定，记录在 [Issue #93 评论 7513378925](https://github.com/nantas/discord-bot/issues/93#issuecomment-7513378925)。W0 探针 P1–P3 已在隔离临时目录通过，证据在 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。Wave 子票已创建：W1 [#100](https://github.com/nantas/discord-bot/issues/100)、W2 [#101](https://github.com/nantas/discord-bot/issues/101)、W3 [#102](https://github.com/nantas/discord-bot/issues/102)、W4a [#103](https://github.com/nantas/discord-bot/issues/103)、W4b [#104](https://github.com/nantas/discord-bot/issues/104)、W5 [#105](https://github.com/nantas/discord-bot/issues/105)、W6 [#106](https://github.com/nantas/discord-bot/issues/106)。 [GitHub Issues](https://github.com/nantas/discord-bot/issues) · [当前状态](../STATUS.md)

本仓 TypeScript 模块位于仓库根目录。不存在 `src/`。

## 目标与三大支柱（Issue #93）

### 支柱 1（Pi Durable 原生控制面）

控制面是单写者 Pi Durable 架构。每个 Discord 可见范围有一个长期 `Scope Conversation`。每项工作有一个 `Work Anchor Task`。控制面持有持久状态与生命周期，执行由本机 Herdr 中的原生全能力 `pi` 承担，见 [Issue #119 架构修订](#issue-119-架构修订与实施切片)。普通本地 Pi 或 Herdr 进程不继承 checkpoint、重放和取消语义，只通过显式适配器协作。

提示只有一套角色渲染模板。模板按固定护栏、可见仓库与能力、仓内职责、活跃工作引用和回答风格渲染。Discord 操作者、消息 ID、回复目标和权限证据放在入站记录，不写入会击穿缓存的系统提示。目标仓不再维护 `bot-protocol.md`。基线 SHA 即仓内指令版本，不再做 `protocolRevision` 握手。

语义工具固定为 8 个。

| 工具 | 用途 |
| --- | --- |
| `inspect` | 查询 GitHub、工作历史、本机终端、worktree 和服务健康 |
| `start_work` | 用 repo、objective、可选 target 与 capability 创建后台工作 |
| `send_work` | 把补充、纠偏和审查反馈送入原 child |
| `follow_up` | 用持久 task 等待时间或对象事件 |
| `stop_work` | 以 `stopped` 或 `handed_off` 结束 Bot 所有权 |
| `apply_change` | 由 child 请求建 Issue、建 PR、发审查或部署等外部写入 |
| `ask_operator` | child 驻留在有类型的 signal 上，等待有权人回答 |
| `collaborate_local` | 列举、启动、通知或停止已登记的本地 Agent |

模型不再看见 generation、version、callback token、HTTP URL、ACK 或 requestId。宿主从真实 task 和提交上下文维护这些值。Scope 不开放裸 shell 或裸 `hc`。child 在第一次 submit 前从实际 `tools` 集合物理移除越权工具。`modelTools` 隐藏不算隔离。

最小持久对象只有 `WorkIndex`、`Effects`、Relay 和通知 outbox。`WorkIndex` 保存 workId、仓库、目标、anchor 与 child 标识、Discord 映射和关闭处置。`Effects` 保存外部写入的意图、规范载荷摘要、批准和远端收据。运行、等待、睡眠和取消只读 Pi task graph。`WorkIndex` 不复制第二套 `running`、`parked` 或 `waiting-human` 生命周期。

`stop_work` 把 `stopped` 和 `handed_off` 分成两种处置，并根治事务 `86c0a75f8d89`。`handed_off` 只产生一次终态，不创建恢复审批，不回收本地终端和 worktree。迟到审批和后续 GitHub 事件只能返回原终态。`stopped` 才进入 Bot 自有资源的异步清理。停止、中止、外部效果对账和 worktree 回收是不同提交。

依赖从 `@earendil-works/pi-durable`、`@earendil-works/pi-ai` 和 `@earendil-works/chord` 的 `1.6.1` 升到 `1.8.0`。核心原语在 `1.6.1` 已存在。升级取 observer 泄漏和 SQLite `BOUND_LIMIT` 修复。SQLite schema v3 索引迁移是单向的。实施前备份，并验证旧库升级与回退保护。未发布 `main` 上的 codemode `api()` 和 `discoveryCatalog()` 不是本方案依赖。本机 CLI `pi 1.8.0` 与 npm 包 `pi-durable@1.6.1` 不是同一事实。

cwd 不是文件系统沙箱。不可信执行必须有超出路径前缀的隔离。外部调用发出后、收据提交前若崩溃，先对账。无法判断的结果保持 `unknown`，禁止盲重发。模型回答、远端写入和 Discord 送达分别验收。Web 只读控制台只展示可从已提交记录重建的投影。当前实例仍处试运行，没有必须保留的旧账本数据。v2 切换时直接清理并重置旧账本，不保留只读旧账本历史，也不做逐笔迁移。新旧控制面不得同时接管同一外部工作。Pi Durable 自身的 SQLite schema v3 升级、备份和降级保护仍由 W1 作为工程护栏保留。

### 支柱 2（Leader 驱动的跨仓编排与人审门禁）

Discord Bot 控制面由 Leader 级模型驱动。现有 [控制面配置](../config/control-plane.json) 的 `runnerModel` 为 `magpie/group/leader`。Leader 读取仓库注册数据，了解可操作仓库，并唤起目标仓 Lead Agent 执行人类需求。

`~/.config/orbitos/repo_registry.json` 只有顶层 `repos`。每条记录只有一个本地 `path` 和可选的布尔 `bot`，后者是 Issue #119 裁定的发现与派发开关。F1 已裁定，能力说明不写入该文件，也不另建第二真源或固定基线缓存。控制面按注册表里的本地路径直接读取目标仓当前的 `AGENTS.md` 和仓内提示词；注册表因此是仓库发现的主真源，`config/workflows/*.json` 退化为可选的增量覆盖。准入白名单与读写权限仍由 Bot 受信配置控制。

`HumanGate` v1 是控制面与目标仓之间的透传协议。它不调用、不镜像、也不依赖目标仓内部工作流、矩阵或 playbook。目标仓继续使用自己的 `AGENTS.md` 和领域包。

宿主入口只有两个。`ask_operator` 在 park 上等待。`apply_change` 在 `beforeTool` park 上等待。门禁种类与工作流无关，只有 `decision`、`approval` 和 `input`。

信息分两类。

| 类别 | 控制面可以做的事 | 例子 |
| --- | --- | --- |
| `bot_processable` | Leader 模型只做归纳衔接，不改变待决事实 | 背景摘要、推荐理由 |
| `verbatim_required` | 原样呈现，并由确定性代码绑定回送 | 标题、提示、结构化选项、精确 diff、草案、PR、SHA、命令、影响面 |

进度汇报、跨仓综合和状态查询不是 `HumanGate` 载荷。它们仍是普通的非门禁对话输出。

`verbatim_required` 的标题、提示、结构化选项、精确 diff、草案、PR、SHA、命令和影响面进入 `payloadHash`。渲染是确定的。回送时核对哈希、操作者和 SHA。短的 `verbatim_required` 载荷在卡片中原样呈现。确定性代码负责 Discord 交互卡片、附件和 Web 深链。每个门禁绑定 `gateId`、`payloadHash` 和 `targetRef` 或 SHA。操作者回送的是驻留信号，不是模型自由改写后的文本。

未识别的外部门禁先脱敏，再整段作为 `verbatim_required` 的卡片或附件交付。不得把未脱敏的密钥或路径原文交给人，也不得降级成 `bot_processable`。

长载荷拆成截断预览、`payloadHash`、脱敏后的完整 `.md` 或 `.diff` 附件，以及本机 Web 深链。门禁渲染不读取 `settings*.json`，日志不记录凭据、令牌或未脱敏正文。

### 支柱 3（discord-bot 自主运维与自愈 CI/CD）

`discord-bot` 本身注册为可操作仓库。控制面可以基于本仓上下文做运行态只读诊断，定位 Discord 交互问题。诊断面包括 `health`、`audit`、脱敏日志、Pi Durable task graph、`WorkIndex`、`Effects` 和 relay 状态。

修复委派给隔离 worktree 内的 Leader 级代理。该代理执行改动命中的 L1 至 L3 验证和独立审查，然后开 PR。人工审阅并合入之前，不部署。

F4 已裁定采用选项 A。人工审阅 PR 并合入 `main` 之后，Bot 在原频道自动发出一张预填目标 `expected-sha` 与部署或变更摘要的确认卡。该卡与手动 `/deploy` 严格等价。它使用同一套白名单校验、五分钟过期和互斥锁。确认后仍由独立 Deployer LaunchAgent 执行 `scripts/self_deploy_helper.mjs`，并遵守 `preRestartTypecheck`。流程是归档构建、切换重启、部署后 `health`、`audit` 和 `observe --strict`。失败自动回滚。部署超时后的回切验证有额外 45 秒。回执区分已回切但健康未确认、已回切且通过核验，以及没有回切记录。跨重启后向原频道回执。

四条红线同时成立。

1. 修复只发生在隔离 worktree。
2. 不绕过独立审查和人工 PR 合入。
3. deployer 与 Bot 进程隔离，Bot 不在自身进程内切换正在运行的 dist。
4. 零密钥泄漏。诊断、日志、PR 和回执不写入凭据或私有 transcript。

## 非目标与保留边界

非目标如下。

- 不把系统提示当作权限或安全边界。
- 不假设普通 Pi 或 Herdr 进程自动继承 Pi Durable 的 checkpoint、重放或取消语义。
- 不承诺 GitHub、Discord 或本地外部进程具有天然 exactly-once 副作用。
- 不用一个大会话直接操作所有仓库。每项工作保持独立上下文、工具和停止边界。
- 不复建旧 Grok Bot 外环、容器或 Tailscale 运行链路，也不在云端执行业务决策。
- 不替人合并、发布或作体验验收。真实发布、启停和账本写入仍要 E 类授权。
- 不在目标仓实现 Bot 协议镜像，也不为每个仓写控制面条件分支。

删除或退出标准路径的根模块如下。删除完成于 Wave 6。此前只引入替换路径，避免半删除。

| 退出项 | 根目录落点 |
| --- | --- |
| 小时和自然窗口 Bucket | `bucket_schedule.ts`、`dialogue_bucket.ts`、`bucket_entries.ts` 及对应测试 |
| type 与 stage 矩阵 | `event_router.ts`，以及 `config/workflows/*.json` 的 `issue.matrix` |
| Dispatch Envelope | `dialogue_dispatch.ts` |
| 模型手写 HTTP 回调 | `durable_callbacks.ts`、`durable_runner.ts`、`durable_runner_child.ts` |
| generation、version 和租约心跳副本 | `durable_lifecycle.ts`、`durable_store.ts`、`event_store.ts` |
| `runner_unclosed_turn` 作为内部 child 完成判断 | `live_review_e2e.ts` 及 runner 完成判断 |
| 强制 `Handoff` 信封 | `durable_handoff.ts`、`durable_notice.ts` 和 `prompts/` 交接模板 |
| 目标仓 `bot-protocol.md` 镜像 | `bot_protocol.ts`，以及工作流字段 `botProtocolPath` |
| 第二套 Active Ledger 运行态 | `durable_store.ts` 中的运行态副本。Web 改为可重建投影 |

保留项不因简化而删除。

| 保留能力 | 根目录或子目录 |
| --- | --- |
| Relay、验签和去重 | `event_relay.ts`、`relay/` |
| 审批双入口 | `discord_mention.ts` 及相关审批路径 |
| 脱敏 | `path_redaction.ts`、`human_text_guard.ts` |
| 受信 worktree | `durable_worktree.ts` |
| 独立 dist 与自部署 | `self_deploy.ts`、`deployment_paths.ts`、`runtime_release.ts`、`scripts/self_deploy_helper.mjs` |
| 外部效果收据、执行与审查身份隔离 | `Effects` 及现有身份配置。两套 App 身份保持不同 |
| 独立复审 | 可改成原生子会话，但不能取消复审本身 |
| 只读 GitHub 与入口 | `discord_bot.ts`、`github_rest.ts`、`github_ask_tools.ts`、`native_github.ts` |
| 配置加载 | `bot_settings.ts`、`native_config.ts`、`check_settings.ts` |
| 收件与播报兼容 | `event_bus.ts`、`event_github.ts`、`project_agent.ts`、`project_channels.ts`、`project_feed.ts`、`project_poll.ts` |
| 本机清单和锁 | `herdr_inventory.ts`、`pid_lock.ts` |
| 只读控制台 | `web/` |
| 契约头 | `issue_contract.ts`。目标仓协议解析器退出后，只保留仍然需要的工单契约 |

## 多 Session 工作项依赖

风险前置，先裁定再改持久化和权限边界。Wave 1 完成后，Wave 2 与 Wave 3 并行。二者都完成后，Wave 4a、Wave 4b 和 Wave 5 并行。Wave 6 最后清退旧协议。

```mermaid
flowchart TD
  W0[W0 架构裁定与探针] --> W1[W1 升级与隔离底座]
  W1 --> W2[W2 单写者控制面]
  W1 --> W3[W3 跨仓编排与 HumanGate]
  W2 --> W4a[W4a 本地协作适配器]
  W3 --> W4a
  W2 --> W4b[W4b Web 可重建投影]
  W3 --> W4b
  W2 --> W5[W5 自主运维 CI/CD]
  W3 --> W5
  W4a --> W6[W6 遗留清退与双仓验收]
  W4b --> W6
  W5 --> W6
```

### 总览

| Wave | 目标 | 前置依赖 | 并行策略 | 涉及根目录文件或子目录 | 必跑门禁 | 关联 Issue |
| --- | --- | --- | --- | --- | --- | --- |
| W0 | 五项架构裁决已记录。P1–P3 已通过并记入 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。`docs/architecture/` 已与该裁决对齐 | 本路线图 PR 已合入 `main`，或经操作者指定为基线分支。#93 保持 OPEN。F1 至 F5 已记入 [评论 7513378925](https://github.com/nantas/discord-bot/issues/93#issuecomment-7513378925) | 串行。P1–P3 已通过，证据已记入 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)，架构文档已同步。本更新合入后开始 W1（[#100](https://github.com/nantas/discord-bot/issues/100)） | 同步 `docs/architecture/`。不改生产状态目录，不改运行时代码 | 文档 PR 跑 L1。探针在临时目录留下退出码、包版本和是否触碰生产库。探针不替代 L1 | [#93](https://github.com/nantas/discord-bot/issues/93)。探针证据 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。子票 [#100](https://github.com/nantas/discord-bot/issues/100) 至 [#106](https://github.com/nantas/discord-bot/issues/106) |
| W1 | 升级 Pi Durable `1.8.0`，落地 `WorkIndex` 与 `Effects`，并完成物理裁剪和沙箱隔离原语 | P1–P3 已通过，证据已记入 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)，并且 `docs/architecture/` 已与该裁决对齐。本更新合入后开工 | 串行。其后的 W2 与 W3 才可并行，且两者文件集不相交 | `package.json`、`package-lock.json`、`durable_store.ts`、`event_store.ts`、`durable_lifecycle.ts`、`durable_runtime.ts`、`durable_worktree.ts`、`pid_lock.ts`、`path_redaction.ts` 及对应测试 | L1。含备份、迁移、原生 SQL 字段预期和回退保护。改 runner 或 runtime 时加对应 L2 | [#93](https://github.com/nantas/discord-bot/issues/93)、[#100](https://github.com/nantas/discord-bot/issues/100) |
| W2 | 单写者语义工具、事件过滤触发和 `stop_work` 终态 | W1 | 与 W3 并行且文件不重叠。W2 独占 `config/workflows/*.json`。该配置不承载仓库能力字段。不删除后续 Wave 仍可能读取的旧投影文件。不实现只读 CLI attach | `discord_bot.ts`、`project_agent.ts`、`event_router.ts`、`event_bus.ts`、`dialogue_dispatch.ts`、`durable_runner.ts`、`durable_runner_child.ts`、`durable_callbacks.ts`、`durable_handoff.ts`、`prompts/`、`config/workflows/*.json` | L1 加受影响的 L2。L2 覆盖四个崩溃窗口。`live-*` 前台串行 | [#93](https://github.com/nantas/discord-bot/issues/93)、[#92](https://github.com/nantas/discord-bot/issues/92)、[#101](https://github.com/nantas/discord-bot/issues/101) |
| W3 | Leader 跨仓唤起、按注册表路径读取仓内指令，以及 `HumanGate` v1 | W1。F1、F2、F3 已记入 #93 | 与 W2 并行且文件不重叠。W3 独占 `durable_discord.ts`。只消费 W0 冻结的类型接口，不改 W2 文件。不改 `config/workflows/*.json` | `discord_mention.ts`、`discord_publish.ts`、`discord_reply.ts`、`durable_discord.ts`、`durable_notice.ts`、`human_text_guard.ts`，以及 W0 命名的新根模块 | L1 加受影响工作流的 L2。卡片与哈希用确定性夹具断言 | [#93](https://github.com/nantas/discord-bot/issues/93)、[#49](https://github.com/nantas/discord-bot/issues/49)、[#76](https://github.com/nantas/discord-bot/issues/76)、[#102](https://github.com/nantas/discord-bot/issues/102) |
| W4a | `collaborate_local` 只服务显式的外部本地 Pi 或 Herdr 协作 | W2 与 W3 | 与 W4b、W5 并行。不把该工具当作目标仓 Lead 的标准路径 | `herdr_inventory.ts`、`project_agent.ts`、`durable_runner.ts`，以及 W0 命名的适配模块 | L1 加对应 L2 | [#93](https://github.com/nantas/discord-bot/issues/93)、[#76](https://github.com/nantas/discord-bot/issues/76)、[#103](https://github.com/nantas/discord-bot/issues/103) |
| W4b | Web 只读可重建投影，以及只读 CLI attach 观察层 | W2 与 W3 | 与 W4a、W5 并行。不删除旧 Bucket 文件。观察层不建第二状态机，不改 W2 文件 | `web/`、`durable_store.ts`、`durable_attach.ts`，以及仍被控制台读取的投影路径 | L1 加 L3。同步夹具、特征地图和 Doctor 指纹 | [#93](https://github.com/nantas/discord-bot/issues/93)、[#5](https://github.com/nantas/discord-bot/issues/5)、[#104](https://github.com/nantas/discord-bot/issues/104) |
| W5 | 本仓自主运维诊断、隔离修复、人审 PR，以及与 `/deploy` 等价的合入后确认卡 | W2 与 W3。F4 选项 A 已记入 #93 | 与 W4a、W4b 并行。无 E 类授权时只做发布计划，不 `--apply` | `self_deploy.ts`、`deployment_paths.ts`、`runtime_release.ts`、`native_config.ts`、`scripts/self_deploy_helper.mjs`、`docs/native-runtime.md`，以及验证脚本中的 rollout 入口 | 代码 PR 跑 L1。部署脚本或真人测试准备跑 L4 计划与强对账。修复委托本身按命中路径跑 L1 至 L3 | [#93](https://github.com/nantas/discord-bot/issues/93)、[#105](https://github.com/nantas/discord-bot/issues/105) |
| W6 | 清退遗留协议、双仓纯配置接入，并在切换时直接清理试运行旧账本 | W4a、W4b、W5 | 串行收口 | 删除 Bucket 三文件及测试，退出 `bot_protocol.ts` 与 `botProtocolPath`，收掉强制 Handoff 和运行态 Active Ledger。按需保留 `issue_contract.ts` | L1、L2 和 L3 的并集。准备真人测试前加 L4 | [#93](https://github.com/nantas/discord-bot/issues/93)、[#6](https://github.com/nantas/discord-bot/issues/6)、[#77](https://github.com/nantas/discord-bot/issues/77)、[#92](https://github.com/nantas/discord-bot/issues/92)、[#106](https://github.com/nantas/discord-bot/issues/106) |

## 分 Wave 详细规格

### W0（架构裁定与高风险探针）

**进入条件。** 本路线图 PR 已合入 `main`，或经操作者指定为基线分支。#93 保持 OPEN。没有未记录的第二套路线图。

**交付边界。** F1 至 F5 已裁定，并记录在 [Issue #93 评论 7513378925](https://github.com/nantas/discord-bot/issues/93#issuecomment-7513378925)。P1–P3 已在隔离临时目录通过，含失败探针复验通过，证据已记入 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。裁决已同步进 `docs/architecture/`。这三步完成前不开始 W1。Wave 子票已创建为 [#100](https://github.com/nantas/discord-bot/issues/100) 至 [#106](https://github.com/nantas/discord-bot/issues/106)。本更新合入后开始 W1。W0 不改运行时代码，不读 `settings*.json`，不触碰生产 `stateDir`。

五项裁决如下。

1. **F1 仓库能力元数据真源。已裁定。** 控制面按 `~/.config/orbitos/repo_registry.json` 里的本地路径直接读取目标仓当前的 `AGENTS.md` 和仓内提示词。不建固定基线能力缓存，也不建第二能力真源。注册表不因此新增 capability 字段。`config/workflows/*.json` 不承载能力说明。准入白名单与读写权限仍由 Bot 受信配置控制。实现不得发明 capability 字段并当作已存在事实。
2. **F2 目标仓 Lead 运行形态。已裁定。** 标准路径是 Pi Durable 原生 `Work Child Conversation`，即形态 A。`collaborate_local` 只用于和外部本地 Pi 或 Herdr 会话的显式协作。#76 的对等联调不是默认运行时形态。`hc_subagent` 不能用来冒充对等 root Lead。另加只读 CLI attach 观察者，订阅同一条 Pi Durable 事件流，在当前终端显示 child 的实时输出、工具调用和 parked 状态，供早期调参和核验。该观察层放在 W4b，与 Web 投影并列，不建第二状态机，不改 W2 文件。
3. **F3 `HumanGate` v1 透传与分流契约。已裁定。** 宿主入口是 `ask_operator` 的 park，以及 `apply_change` 的 `beforeTool` park。种类只有 `decision`、`approval` 和 `input`。`verbatim_required` 覆盖标题、提示、结构化选项、精确 diff、草案、PR、SHA、命令和影响面。这些字段进入 `payloadHash`，由确定性代码渲染，回送时核对哈希、操作者和 SHA。`bot_processable` 只覆盖背景摘要和推荐理由，允许 Leader 模型做归纳衔接。进度汇报、跨仓综合和状态查询不是门禁载荷。短的 `verbatim_required` 载荷在卡片中原样呈现。长载荷拆成截断预览、`payloadHash`、脱敏后的完整 `.md` 或 `.diff` 附件，以及本机 Web 深链。未识别的外部门禁先脱敏，再整段作为 `verbatim_required` 的卡片或附件交付，不得降级成 `bot_processable`，也不得交出未脱敏的密钥或路径。
4. **F4 自主运维合入后的部署触发策略。已裁定，选项 A。** 人工审阅并合入 `main` 之后，Bot 在原频道自动发出预填目标 `expected-sha` 与部署或变更摘要的确认卡。该卡与手动 `/deploy` 严格等价，共用白名单校验、五分钟过期、互斥锁，以及独立 Deployer LaunchAgent 的 `scripts/self_deploy_helper.mjs`。仍遵守 `preRestartTypecheck`、失败自动回滚、额外 45 秒回切核验和重启后回执。不得绕过独立审查、人工 PR 合入和进程隔离。
5. **F5 遗留事务退役与旧问题停修边界。已裁定。** 立即停止修复全部遗留协议问题，包括 #92。不再新增自定义回调补丁。#95 的 CI Verify macOS `wt` 缺陷已由 PR #98 修复并关闭，合入提交为 `ae00674`。没有其他遗留问题阻塞 v2 重构。当前实例仍处试运行，没有必须保留的旧账本数据。v2 切换时直接清理并重置旧账本，不保留只读旧账本历史，也不做逐笔迁移。新旧控制面不得同时接管同一外部工作。Pi Durable 1.8.0 自身的 SQLite schema v3 升级、备份和降级保护仍留在 W1。

三项一次性探针都在临时目录运行。探针不是生产迁移，也不是 `live-*`。P1–P3 已通过，证据已记入 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)，生产状态目录未被触碰。任一探针若在复验中失败，W1 保持阻塞，直到根因消除，或 #93 上的裁决被修订并由同一探针复验通过。进入 W1 的探针、证据和架构文档条件现已满足。本更新合入后开始 [#100](https://github.com/nantas/discord-bot/issues/100)。

1. **SQLite v3 升级回退探针。** 用合成旧库或生产库副本验证 `pi-durable@1.8.0` 能完成 schema v3 升级。回退路径必须拒绝把已迁移库写回旧格式，或拒绝用旧二进制打开已迁移库。失败条件是升级后数据丢失、可静默降级，或探针写到了生产状态目录。
2. **嵌套 `executeTool` 与 `../` 沙箱探针。** 只读 child 在第一次 submit 前物理移除写工具。嵌套 `executeTool` 不能调用已移除工具。`../` 不能读出隔离根。失败条件是任一路径读到隔离根之外，或调用到已移除工具。提示词禁止不算通过。
3. **`HumanGate` park 与 `handed_off` 竞态探针。** 构造 parked `ask_operator`，同时提交 `stop_work` 的 `handed_off`。park 不得被当成 `SubmissionSettled`。终态提交后，迟到信号不能复活工作，也不能创建恢复审批。失败条件是账本回到 `waiting-human`，或本地终端被控制面回收。

**验收判据。** F1 至 F5 已可在 [评论 7513378925](https://github.com/nantas/discord-bot/issues/93#issuecomment-7513378925) 引用。P1–P3 已通过，证据已记入 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)，并且 `docs/architecture/` 已与该裁决对齐。Wave 子票为 [#100](https://github.com/nantas/discord-bot/issues/100) 至 [#106](https://github.com/nantas/discord-bot/issues/106)。本更新合入后开始 W1。架构文档与 #93 冲突时，以 #93 的最新裁决为准，并在同一 PR 改正文档。

**验证命令。** 文档 PR 在仓库根执行 `npm run typecheck && npm run check && npm test`。探针命令在获得 D 类授权后写入 #93 时必须包含临时目录、包版本、退出码和是否触碰生产库。禁止并发 `live-*`。

### W1（Pi Durable 1.8.0、持久化底座与隔离原语）

**进入条件。** P1–P3 已通过，证据已记入 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)，并且 `docs/architecture/` 已与 #93 的 F1 至 F5 对齐。跟踪票为 [#100](https://github.com/nantas/discord-bot/issues/100)。本更新合入后开工。Pi Durable schema v3 的升级备份方案已备好。该备份保护的是 Pi Durable 1.8.0 自身，不是试运行旧事务账本。升级 PR 不与 W2 或 W3 的行为改动混在同一分支。

**交付边界。** 升级三份 `@earendil-works` 依赖到 `1.8.0`。加入 schema v3 单向迁移保护、`WorkIndex` 和 `Effects` 的最小读写。提供 child 工具物理裁剪和超出 cwd 的隔离原语。不在本 Wave 切换 Discord 入口，不删除 Bucket 和回调。

**验收判据。** 旧库升级测试从升级前备份出发，迁移后可读，再次启动不重复迁移。同一套测试核对原生 SQL 字段预期，包括迁移后的表、列和索引与 `1.8.0` schema v3 一致，且回退保护仍拒绝旧格式写回。已迁移库被旧格式写入时失败关闭。只读 child 的嵌套工具调用和 `../` 探针在仓库测试中复现 W0 的失败条件并转为断言。持久化崩溃窗口测试覆盖外部调用已发出但收据未提交的情况，结果保持 `unknown` 而不是第二条外部对象。

**验证命令。** `npm run typecheck && npm run check && npm test`。若改动命中 `durable_runtime.ts` 或 runner，再按领域包前台串行运行对应 `live-*`。记录目标仓 SHA、模型和沙箱清理结果。

### W2（单写者控制面、语义工具与事件触发）

**进入条件。** W1 的 `WorkIndex`、`Effects` 和隔离原语已合入。F5 已经 D 类授权写入 #93，自定义回调补丁已正式冻结。

**交付边界。** 实现 8 个语义工具里除 `collaborate_local` 以外的宿主路径，并向外暴露 W0 冻结的类型接口。W3 只消费该接口，不改本 Wave 的文件。`collaborate_local` 的工具名可以占位，但行为留到 W4a。事件配置只由本 Wave 改 `config/workflows/*.json`，只表达 `notice` 或 `agent`，不再表达 EXEC、CONSULT 或 REVIEW 矩阵。`notice` 进入 outbox 且不唤醒模型。`agent` 以稳定事件键提交给 scope。已有工作的更新直达原 child。自动触发使用配置里的服务身份，不借用最近一位 Discord 用户的权限。

`apply_change` 和 `beforeTool` 在实际外部写入前复核操作者、目标、对象版本、草案或 SHA，以及目标仓当前授权，例如 `stage=ready`。授权已撤销时拒绝写入。`stop_work` 实现 `stopped` 与 `handed_off`。同一工作键上，`stop_work` 与出站发送串行裁决。已经越过发送边界的操作只回查，不得声称已经取消。回执只引用已提交事实。标准路径上模型不可见 generation、version、callback token 和 ACK。本 Wave 不改 `durable_discord.ts`。

**验收判据。** 同一 scope 可以查询、委托、追问和停止。重复、乱序和迟到事件不重复派工，也不复活已关闭工作。自动事件的外部写入使用服务身份。用上一位 Discord 用户权限发出的写入算失败。撤销授权、错误的对象版本、草案或 SHA 后，`apply_change` 被拒绝。复测 `86c0a75f8d89` 的语义时只有一次 `handed_off`，没有恢复审批，本地终端和 worktree 仍归操作者。内部 child 不再产生 `runner_unclosed_turn` 或 `generation must be a positive integer`。parked child 不被记成已结算。私有线程按实际可见范围隔离。私有线程历史不进入更宽可见范围的频道上下文。在审批、GitHub 写入、结果回报和 Discord 发送这四个边界的前后分别终止进程后，恢复结果没有重复的外部对象，无法判断的结果保持为明确的 `unknown`。同一工作键上并发的停止和发送只产生一次裁决。已越过发送边界时，回执是对账结果，不是已取消。

**验证命令。** L1 全量命令。L2 前台串行覆盖查询、咨询、实施、审查、建单批准与拒绝、自动跟进、停止和本地接管。L2 还要在审批、GitHub 写入、结果回报和 Discord 发送每个边界的前后终止进程，并核对零重复外部对象和明确保留的 `unknown`。每条 `live-*` 退出后才能启动下一条。排他 PID 锁阻断并发。

### W3（Leader 跨仓编排、仓库能力发现与 HumanGate v1）

**进入条件。** F1、F2 和 F3 已写入 #93。W1 已提供可引用的 workId 和 effect 标识。不依赖 W2 的全部工具落地，但不得私自定义第二套工具名。

**交付边界。** Leader 按注册表本地路径读取目标仓当前的 `AGENTS.md` 和仓内提示词来选择仓库，不建能力缓存。标准唤起路径是 Pi Durable `Work Child Conversation`。确定性的 `HumanGate` v1 卡片、附件和回送只写在 `durable_discord.ts` 以及 W0 命名的新根模块。W3 不改 W2 的运行时、工具宿主或 `config/workflows/*.json`。`bot_processable` 只综合背景摘要和推荐理由。进度汇报、跨仓综合和状态查询留在非门禁对话里。短的 `verbatim_required` 载荷在卡片中原样呈现，并把标题、提示、结构化选项、精确 diff、草案、PR、SHA、命令和影响面绑定进 `payloadHash`。回送核对哈希、操作者和 SHA。未识别的外部门禁先脱敏，再整段作为 `verbatim_required` 的卡片或附件交付，不得降级。长载荷使用截断预览、脱敏附件和本机 Web 深链。协议不读取目标仓 playbook，也不要求目标仓新增 `bot-protocol.md`。

**验收判据。** 固定夹具覆盖待决选项、精确 diff、SHA、风险句和命令载荷。这些字段在渲染前后字节级一致，`payloadHash` 不匹配时拒绝回送。未识别门禁不能被模型改写成进度摘要。第二个仓库的样本只通过配置和该仓已有 `AGENTS.md` 完成一次门禁往返。目标仓内部工作流名称不出现在控制面分支里。

**验证命令。** `npm run typecheck && npm run check && npm test`。受影响工作流追加对应 L2，仍前台串行。门禁测试使用自造载荷和沙箱身份。

### W4a（collaborate_local 本地代理适配器）

**进入条件。** W2 已有语义工具宿主。W3 已冻结跨仓身份，本地适配器不再解释 `HumanGate` 载荷。

**交付边界。** 实现 `collaborate_local` 的列举、启动、通知和停止。该工具只服务与已登记外部本地 Pi 或 Herdr 会话的显式协作，不是目标仓 Lead 的标准路径。`handed_off` 之后，适配器不得停止或回收操作者留下的终端和 worktree。对等 root Lead 的发现走现有清单，不把 `hc_subagent` 当作跨仓 Lead 通道。

**验收判据。** 未登记目标启动失败。`handed_off` 后的停止调用返回原终态且外部终端仍在。适配器崩溃后重放不产生第二次启动。本地进程不继承 Durable checkpoint 的说法在测试里被固定成显式边界，而不是隐含成功。

**验证命令。** L1。涉及 runner 或提示词时追加一条前台 `live-*`。不与其他 `live-*` 并行。

### W4b（Web 可重建投影与只读 CLI attach）

**进入条件。** W2 的提交事实足以重建工作、等待、效果和终态。W3 的门禁回送已经有稳定标识。

**交付边界。** `web/` 改为只读投影。投影可从 Pi task graph、`WorkIndex`、`Effects`、Relay 和 outbox 重建。页面仍无写入和中止接口。旧 Bucket 文件可以仍被旧路径引用，但新投影不得把 Active Ledger 运行态当作第二真源。用户可见变化同步 `verify-web-console` 的夹具、特征地图和 Doctor 指纹。

同一 Wave 增加只读 CLI attach。它由 `durable_attach.ts` 订阅同一条 Pi Durable 事件流，在当前终端显示 child 的实时输出、工具调用和 parked 状态。它不写入，不建第二状态机，不改 W2 的运行时或工具宿主。

**验收判据。** 删除派生索引后，控制台能从已提交记录重建同一组工作、等待、效果和终态。SSE 断线不影响执行，重连只看到已提交状态。外部正文按纯文本渲染。指纹或地图与脚本不一致时 `npm run check` 失败。CLI attach 只反映已提交事件流里的输出、工具调用和 parked 状态。断开观察者不改变 child，也不产生第二份生命周期。

**验证命令。** L1。然后依次运行 `.agents/skills/verify-web-console/scripts/verify-web-console` 的 `launch`、`doctor`、`drive --feature all` 和 `cleanup`。失败后仍执行 `cleanup`。

### W5（discord-bot 自主运维与自愈 CI/CD）

**进入条件。** F4 已写入 #93。W2 提供本仓工作的停止和效果边界。W3 提供人审门禁，使部署确认不会被模型改写。

**交付边界。** 把本仓登记为可操作仓库。只读诊断覆盖 `health`、`audit`、脱敏日志、task graph、`WorkIndex`、`Effects` 和 relay。修复代理只在隔离 worktree 工作，跑命中的 L1 至 L3 和独立审查并开 PR。人工合入 `main` 后，Bot 在原频道自动发出预填目标 `expected-sha` 与部署或变更摘要的确认卡。该卡与手动 `/deploy` 严格等价，共用白名单、五分钟过期和互斥锁。确认后的切换仍由独立 deployer LaunchAgent 执行 `scripts/self_deploy_helper.mjs`。发布使用 `rollout --expected-sha`，并遵守 `preRestartTypecheck`。失败回滚包含 45 秒回滚核验和原频道回执。

本 Wave 不实现自动合并，不把 Bot 进程变成 deployer，不在日志中打印密钥。

**验收判据。** 诊断输出可定位一类 Discord 交互失败且不含密钥。修复 PR 来自隔离 worktree，并带独立审查证据。未合入的 SHA 不能进入 `rollout --apply`。计划预览省略或写错 `--expected-sha` 时非零退出。模拟切换失败时出现自动回滚。超时回执能区分健康已确认、健康未确认和没有回切记录。重启后原频道能看到同一部署回执。

**验证命令。** 代码改动跑 L1。部署脚本改动至少跑不含 `--apply` 的 `rollout --expected-sha <sha>` 计划预览，以及 `health` 和 `audit`。准备真人测试前，在 E 类授权下用同一完整 SHA 执行 `rollout --apply --expected-sha <sha>`，再跑 `observe --expect-* --strict`。无授权时把 L4 `--apply` 记为未运行，不把它写成通过。

### W6（遗留协议清退、双仓纯配置接入与旧账本退役）

**进入条件。** W4a、W4b 和 W5 已合入。F5 已生效。遗留协议补丁保持冻结，#92 没有新的回调补丁待合入。

**交付边界。** 删除 Bucket 三模块和标准路径上的矩阵、Dispatch Envelope、模型 HTTP 回调、强制 Handoff、`bot_protocol.ts` 与 `botProtocolPath`。运行态 Active Ledger 退出。试运行旧账本在切换时直接清理并重置，不保留只读历史，也不做逐笔迁移。新旧控制面交接期间，同一外部工作只有一个 owner。

用 `dwbonk-design` 和第二个测试仓证明纯配置接入。第二个仓不需要 `bot-protocol.md`、控制面逐仓分支或双仓协议解析器。

**验收判据。** 仓库搜索在标准路径上找不到模型可见的 generation、version、callback token 或 ACK 合同。`86c0a75f8d89` 类迟到事件不能打开旧工作。第二个仓的接入 diff 只有受信配置和该仓已有指令。Web 投影在旧文件删除后仍可重建。切换后的控制面不再读取试运行旧账本。对已清理旧运行态的写入失败关闭。Pi Durable schema v3 的升级与降级保护仍按 W1 的工程护栏验收，不把旧事务账本当作必须保留的历史。

**验证命令。** L1 核对编译、静态门禁和测试。L2 对真实仓及只有 `AGENTS.md` 的临时 Git 仓前台串行解析候选 SHA 和运行 `pi`。L3 用真实 Chrome 跑五个旅程，包括 Works 与 Effects，并回收夹具。L4 使用批准的 `--expected-sha` 预览发布计划。记录每项结果与实际 SHA。

## Issue #119 架构修订与实施切片

[Issue #119](https://github.com/nantas/discord-bot/issues/119) 记录了 W6 之后真实 Discord 实测暴露的三类根因及其裁定。这些裁定修正本文早前关于配置必须手写绝对路径、注册表只是准入校验表、执行落在受限 Durable child 的表述；支柱 1 至支柱 3 的其余约束不变。协议细节见 [控制与执行协议](architecture/control-execution-protocol.md)、[系统架构](architecture/system-architecture.md) 和 [配置 Schema](architecture/workflow-config-schema.md)。

1. **目录约定配置发现。** 默认配置按运行入口相对解析：`config/control-plane.json` 与 `config/workflows/*.json` 由 `import.meta.url` 定位，开发工作树与任意 `dist` 发布目录都不失效。实例配置文件所在目录自动提供 `control-plane.local.json`、`workflows/*.json` 和默认 `state/`。`config/schema/instance.schema.json` 中 `stateDir`、`globalConfig`、`workflowConfigs` 改为可选，省略时走发现，给出时保持旧的显式路径行为。层叠规则见 [配置发现与层叠](architecture/workflow-config-schema.md#v2-配置发现与层叠)。
2. **`repo_registry.json` 单字段 `"bot"` 开关与运维自管理。** 省略或 `true` 允许发现与派发，显式 `false` 对 Bot 隐藏且禁止派发。注册表成为仓库发现的主真源，工作流配置退化为可选的增量覆盖。移除「Bot 不能修改注册仓库或运维配置」的旧红线：有权操作者可以指令 Bot 维护注册开关、频道绑定和实例本地工作流覆盖，写入经 schema 校验、拒绝符号链接并原子替换。保留两条不可退让的底线：严格操作者鉴权，以及零凭据暴露。字段与校验见 [仓库注册表](architecture/workflow-config-schema.md#v2-仓库注册表)。
3. **Herdr 全能力派发。** 控制面保留 Discord 与 GitHub 入口、会话上下文、人审门禁、Work Anchor 生命周期编排和少量只读查询，不再为 Durable child 扩展文件编辑、shell 或研发工具。派发通过本机 Herdr 启动原生全能力 `pi`，由确定性终端名与固定 `--session` JSONL、`herdr_inventory.ts` 对账、摘要幂等回推、`hc send` 追问与阻塞回送，以及 `stopped`/`handed_off` 终态守卫管理。生命周期见 [Herdr 全能力派发](architecture/control-execution-protocol.md#herdr-全能力派发与-work-anchor-生命周期issue-119)。

实施切片如下。`fix/v2-production-wiring` 提供前置止血：注册表死路径容错、worktree 懒恢复、`inspect` 生产只读端口和 child 结果回传接线。

| 切片 | 内容 | 涉及根模块 | 必跑门禁 |
| --- | --- | --- | --- |
| A | 文档同步、目录约定配置发现、注册表 `"bot"` 开关发现与原子运维写入 | `docs/`、`config/schema/instance.schema.json`、`native_config.ts`、`repo_registry.ts` 及对应测试 | L1 |
| B | 控制面接入已启用注册仓库发现，以及受操作者鉴权保护的注册表开关与实例本地工作流原子写入与刷新 | `repo_context.ts`、`semantic_tool_host.ts`、`self_ops.ts`、`discord_bot.ts` | L1 加受影响工作流的 L2 |
| C | Herdr 全能力 Pi 派发与 Work Anchor 生命周期适配器 | `local_collaborator.ts`、`herdr_inventory.ts`、`semantic_tool_host.ts`、`durable_*` | L1 加 L2 |

验收判据以 Issue 为准。L1 需覆盖：省略 `stateDir`、`globalConfig`、`workflowConfigs` 时的自动发现与迁移目录后的配置稳定性；注册表 `"bot"` 默认开启、显式 `false` 隐藏、死路径跳过；操作者鉴权下的注册表与本地工作流原子修改，以及不可信来源拒绝；Herdr 生命周期适配器（幂等启动、重启重绑、JSONL 摘要幂等回推、`hc send` 追问、`handed_off` 不杀终端、`stopped` 回收终端）。实机验收在真实 Discord 频道完成已启用注册仓发现、对话指令修改仓库开关与配置，以及向目标仓派发原生 Herdr Pi 终端并自动回传结果与支持 `handed_off` 接管。

非目标：不在 Pi Durable 进程内扩展代码编辑、shell 或研发工具集；不承诺外部本地进程具备 Durable 内核级单步 tool replay；不放开未经操作者鉴权的外部事件修改任何配置，也不读取或输出任何凭据。

## 多 Session 协作与交接规范

新会话按这个顺序接手。先读 [AGENTS.md](../AGENTS.md) 和 [领域包](../.agents/skills/discord-bot-domain/SKILL.md)，再读 [STATUS.md](../STATUS.md)、本文、`docs/architecture/` 和该 Wave 关联的 GitHub Issue。不要从记忆或旧评论恢复范围。

每个实现使用 Worktrunk 隔离。在目标分支上执行 `wt switch --create`，工作树位于 `~/projects/worktrees/<repo>/<branch-sanitized>`。分支使用 `feat/<名称>` 或 `fix/<名称>`。禁止在主工作区改他人未提交文件。禁止并行会话用 `git worktree add` 或 `git worktree remove` 代替上述入口。

并行 Wave 的写入路径互不相交。W2 独占 Pi Durable 运行时、工具宿主和 `config/workflows/*.json`，并暴露已冻结的类型接口。该配置不承载仓库能力字段。W3 独占 `durable_discord.ts` 的确定性 `HumanGate` v1 渲染，只消费该接口，不编辑 W2 文件。W4b 独占 `durable_attach.ts` 的只读观察层，不改 W2 文件，不建第二状态机。W2 不删除 W4b 仍可能引用的旧投影文件。W5 不改 W4b 的页面结构。后续 Wave 只在前置 Wave 合入后再改同一文件。

`live-review`、`live-consult`、`live-exec` 和 `live-issue-create` 禁止并发。每条命令前台运行并退出后，才启动下一条。共享运行器的排他 PID 锁会阻断并发。测试模型可以用 `magpie/group/workhorse`。生产 `runnerModel` 仍由控制面配置决定。

仓内禁止创建本地 Issue 文件。创建、编辑或评论 GitHub Issue，包括更新或评论 #93 和创建 Wave 子票，都要明确的 D 类授权。未获授权时，裁决、探针证据和子票只能留在本文的待办里，不能写成已经进入 #93。路线图只在目标或依赖变化时更新，并在对应工作项旁链接真实 Issue。子票未创建时保持「待建票（D类授权后回填）」，不发明编号。

PR 描述写明命中的 L1 至 L4、实际命令、目标仓基线 SHA 和实测结果。交付真人测试前必须已有命中层级的真实端到端证据。`isolated` 只算 mock 链路。凭据、令牌和私有 transcript 不得进入 Git、Issue 或日志。未经明确授权，不合并到 `main`，也不对 `main` 直接推送。

## 既有开放 Issue 处置

| Issue | 与本路线图的关系 |
| --- | --- |
| [#93](https://github.com/nantas/discord-bot/issues/93) | 主追踪票。支柱 2、支柱 3 与 F1 至 F5 已裁定，记录在 [评论 7513378925](https://github.com/nantas/discord-bot/issues/93#issuecomment-7513378925)。P1–P3 已通过，证据在 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。`docs/architecture/` 已同步。子票为 W1 [#100](https://github.com/nantas/discord-bot/issues/100)、W2 [#101](https://github.com/nantas/discord-bot/issues/101)、W3 [#102](https://github.com/nantas/discord-bot/issues/102)、W4a [#103](https://github.com/nantas/discord-bot/issues/103)、W4b [#104](https://github.com/nantas/discord-bot/issues/104)、W5 [#105](https://github.com/nantas/discord-bot/issues/105)、W6 [#106](https://github.com/nantas/discord-bot/issues/106)。本更新合入后下一 Wave 是 W1。 |
| [#95](https://github.com/nantas/discord-bot/issues/95) | CI Verify 的 macOS `wt` 缺陷已由 [PR #98](https://github.com/nantas/discord-bot/pull/98) 修复并关闭，合入 `origin/main` `ae00674`。它不阻塞 v2。 |
| [#92](https://github.com/nantas/discord-bot/issues/92) | 遗留协议债务。`generation` HTTP 400 和 `runner_unclosed_turn` 是待删除机制的存量故障。F5 已裁定立即停修。不再新增自定义回调补丁。W2 替换该路径后由 W6 关闭本票。 |
| [#77](https://github.com/nantas/discord-bot/issues/77) | 验证门禁继续有效。协议核对改为按注册表本地路径读取目标仓当前 `AGENTS.md`，不建固定基线能力缓存。L1 至 L4 路由不因架构替换而取消。 |
| [#6](https://github.com/nantas/discord-bot/issues/6) | 首个真实仓和第二个测试仓的纯配置接入目标保留。现行矩阵和 Dispatch Envelope 不是目标架构。端到端验收改到 W6，不把旧接入清单原样当作完成标准。 |
| [#49](https://github.com/nantas/discord-bot/issues/49) | 跨仓人工双往返的研究样本。Leader 人审门禁是产品化候选，不是 #49 的已验收范围。W3 不把该研究样本写成回归神谕。 |
| [#76](https://github.com/nantas/discord-bot/issues/76) | 使用非 worker 的对等 root Lead 做联调，不能用 `hc_subagent`。它与运行时单写者 Lead 分开记录。F2 已裁定标准路径是 Pi Durable `Work Child Conversation`；Issue #119 已把执行面改为本机 Herdr 全能力原生 Pi，控制面仍由 `Work Anchor` 持有。对等会话只走显式的 `collaborate_local`。 |
| [#119](https://github.com/nantas/discord-bot/issues/119) | 配置目录约定发现、注册表 `"bot"` 开关与 Herdr 全能力派发的架构修订。已裁定，实施切片见 [Issue #119 架构修订与实施切片](#issue-119-架构修订与实施切片)。 |

## v1 已完成基线（历史归档）

下列 v1 条目已经完成，只作历史锚点。它们不是 v2 的实施顺序。v1 的自定义事务协议由上文 Wave 替换。

v1 目标是在一台 macOS Aqua 主机上完成 `dwbonk-design` 的真实端到端事务闭环，再以同一协议和声明式配置接入其他工作仓。阿里云边缘负责接收 GitHub 事件，Discord 提供交互和审批，本机 Web 提供观察，受信工作仓负责执行、独立审查和收尾。 [系统架构](architecture/system-architecture.md)

v1 非目标包括复建旧 Grok Bot 外环、容器或 Tailscale 运行链路、托管仓库工作区、在云端执行业务决策，以及替人合并、发布或作体验验收。

Discord 通知曾由对象标题、通用 Handoff v1.1 和持久审批收据驱动。验收覆盖旧库升级、分级静音、卡片合并、原生 Modal 和按优先级展示的 `/inbox`。 [#37](https://github.com/nantas/discord-bot/issues/37)

### v1 依赖

```mermaid
flowchart TD
  A[原生运行] --> C[事件路由]
  B[云端收件箱] --> C
  C --> D[持久事务]
  D --> E[本机控制台]
  D --> F[首仓闭环]
  E --> F
  A --> G[部署与测试仓验证线]
  B --> G
  C --> G
  G -->|基线运行环境| F
```

### v1 完成记录

1. **Wave 1 已合入 `main`。** [#1](https://github.com/nantas/discord-bot/issues/1) 原生运行与配置，[#2](https://github.com/nantas/discord-bot/issues/2) 云端 Webhook 收件箱 `relay/`。
2. **Wave 2 已合入 `main`，依赖 #1 和 #2。** [#3](https://github.com/nantas/discord-bot/issues/3) 事件总线与配置路由。
3. **Wave 3 已合入 `main`。** [#4](https://github.com/nantas/discord-bot/issues/4) 持久事务与双入口审批，[PR #13](https://github.com/nantas/discord-bot/pull/13)。范围包含 loopback 回调、事务锁与租约及换代、小时 Bucket、Active Ledger，以及 Discord 和 GitHub 双渠道审批。
4. **Wave 4 已合入 `main`，依赖 #4。** [#5](https://github.com/nantas/discord-bot/issues/5) 本机只读 Web 控制台 `web/`，以及 #15 四视图。[PR #16](https://github.com/nantas/discord-bot/pull/16)、[PR #20](https://github.com/nantas/discord-bot/pull/20)、[PR #21](https://github.com/nantas/discord-bot/pull/21)。原生入口只监听 `127.0.0.1`，免登录读取。
5. **Wave 5 未作为 v2 前置保留。** [#6](https://github.com/nantas/discord-bot/issues/6) 的真实仓接入目标改由 v2 Wave 6 重新验收。见上文处置表。
6. **Ops-1 已完成。** 阿里云 ECS `webhook.myonantas.cn` 的 `relay/` 使用 TLS 反向代理和 GitHub `hooks` 白名单，已验证健康检查和测试仓 Webhook。
7. **Ops-2 已完成。** 本机 macOS Aqua Durable Agent 已部署，凭据保存在仓库外。
8. **Ops-3 已完成，[#11](https://github.com/nantas/discord-bot/issues/11) 已关闭。** 私有测试仓 `nantas/durable-agent-e2e-sandbox` 完成 #1 至 #5 全链路实机验收，覆盖测试仓 Webhook、ECS、本机 EventBus、Discord 通知和 `@bot` 问答，以及 #4 双入口审批和 #5 只读控制台。 [实机验收证据](https://github.com/nantas/discord-bot/issues/11#issuecomment-7318507703)

### v1 历史工作项锚点

[#1](https://github.com/nantas/discord-bot/issues/1) 在 Aqua 登录会话内启动 Bot，直连本机 `hc`、`gh`、Magpie 和授信 worktree。涉及 `discord_bot.ts`、`bot_settings.ts`、`project_agent.ts` 和仓库外私有配置。 [配置约定](architecture/workflow-config-schema.md)

[#2](https://github.com/nantas/discord-bot/issues/2) 在阿里云提供验签、轻量指针、出站拉取和 ACK。涉及 `relay/`。ECS 无模型、工作仓或执行凭据。 [收件箱设计](architecture/system-architecture.md#阿里云-webhook-收件箱)

[#3](https://github.com/nantas/discord-bot/issues/3) 消费收件箱事件，并按单仓配置路由。涉及事件与订阅 SQLite、`project_channels.ts` 和工作流配置。验收曾覆盖 48 个 Issue 矩阵单元。该矩阵在 v2 退出标准路径。 [控制与执行协议](architecture/control-execution-protocol.md)

[#54](https://github.com/nantas/discord-bot/issues/54) 依赖 Relay、EventBus 和播报移植 [#52](https://github.com/nantas/discord-bot/issues/52)。原生模式由 EventBus 分流事务卡片与只读公告。 [系统架构](architecture/system-architecture.md#github-动态与对象对账)

[#4](https://github.com/nantas/discord-bot/issues/4) 实现当时的信封、工作仓回调、每小时 Bucket、Active Ledger、Discord 呈现和审批收敛。这些内部副本在 v2 由 task graph、`WorkIndex` 和 `Effects` 替换。审批双入口本身保留。

[#5](https://github.com/nantas/discord-bot/issues/5) 提供本机只读 Web 控制台。`requireViewerAuth: false` 只绑定 `127.0.0.1`。配置了 `web.secretRef` 且解析失败时，页面壳返回 200，快照、Raw JSON 和 SSE 返回 `503 viewer_unavailable`。v2 Wave 4b 保留只读边界，并改为可重建投影。 [Web 设计](architecture/system-architecture.md#本机只读-web-控制台)

[#11](https://github.com/nantas/discord-bot/issues/11) 并行建立 ECS relay 和本机 Aqua 运行环境，并完成测试仓事件链路验收。真实环境操作仍须人类明确授权。
