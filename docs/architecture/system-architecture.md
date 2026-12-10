# 系统架构

本文描述单写者 Pi Durable 控制面的架构。目标、依赖和验收条件见 [路线图](../ROADMAP.md)。

P1、P2、P3 已在隔离临时目录通过，基线为 `e10cc7c`，生产状态目录未被触碰。通过证据已记入 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。

控制面在 macOS Aqua 用户登录会话中原生运行，使用本机 `hc`、`gh`、Magpie 网关和授信 worktree。以用户 LaunchAgent 启动并恢复本地状态，登录会话不可用时由云端缓冲 GitHub 事件。`deploy/` 及容器链路仅供上游历史参考，生产链路无需容器和 Tailscale。

## v2 目标架构

Discord Bot 在本机编排 Pi Durable 会话，共用持久工作与效果记录。

### 支柱 1 单写者 Pi Durable 控制面

每个 Discord 可见范围有一个长期 `Scope Conversation`。每项工作有一个 `Work Anchor Task`。控制面持有持久状态与生命周期；实际执行由本机 Herdr 里的原生全能力 `pi` 终端承担，不再在 Durable 进程内运行只带受限工具集的 child，见 [Herdr 全能力派发](control-execution-protocol.md#herdr-全能力派发与-work-anchor-生命周期issue-119)。普通本地 Pi 或 Herdr 进程不继承 checkpoint、重放和取消语义，只通过显式适配器协作。

运行、等待、睡眠和取消只读 Pi task graph。最小持久对象只有四类。`WorkIndex` 不复制第二套 `running`、`parked` 或 `waiting-human`。

| 对象 | 保存的事实 |
| --- | --- |
| `WorkIndex` | workId、仓库、目标、anchor 与 child 标识、Discord 映射、关闭处置（`handed_off` 或 `stopped`） |
| `Effects` | 外部写入的意图、规范载荷摘要、批准和远端收据。无法判断的结果保持 `unknown`，禁止盲重发 |
| Relay | 已验签的事件指针与投递去重 |
| 通知 outbox | 待送达的 Discord 通知。`notice` 进入 outbox 且不唤醒模型 |

Web 与 CLI 只做可重建观察，不另建状态机。见 [只读观察层 F2](#只读观察层-f2)。语义工具与终态提交见 [控制与执行协议](control-execution-protocol.md#八个固定语义工具)。

依赖从 `@earendil-works/pi-durable`、`@earendil-works/pi-ai` 和 `@earendil-works/chord` 的 `1.6.1` 升到 `1.8.0`。本机 CLI `pi 1.8.0` 与现行 npm 包 `pi-durable@1.6.1` 不是同一事实。升级、备份和降级保护留在 W1。试运行旧事务账本不是必须保留的历史。

#### P1 SQLite schema v3

P1 在隔离临时目录验证通过。生产 `stateDir` 未被触碰。证据见 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。

- `pi-durable@1.8.0` 把合成 schema v2 库的 `durable_schema.version` 从 2 升到 3。`PRAGMA user_version` 前后都是 0。只查 `user_version` 挡不住降级。
- v3 不改 DDL。表、列、索引 SQL 无差异。它只把索引用的 JSON 引号字符串还原：`tasks.kind`、`submissions.request_id`、`documents.kind`、`documents.key_value`。`tasks.kind` 的列文本从带 JSON 引号的 `probe.task` 变为不带引号的 `probe.task`。`documents.kind` 同样去掉 JSON 引号。`documents.key_value` 从 JSON 引号包住的空字符串变为零长度字符串。`record` JSON 与 storage API 读回的对象，以及各表行数，与升级前一致。再次用 1.8.0 打开是幂等的。
- 原生 `pi-durable@1.6.1` 在打开已迁移库时失败关闭。错误是 `SQLite schema version 3 is newer than supported version 2`，发生在 `@earendil-works/chord` 的 `applySqliteMigrations`，早于业务读写。读和写未执行，文件摘要不变。W1 仍保留路线图要求的升级备份和回退保护，不把这条原生打开失败写成还没有验证。

#### F5 试运行旧账本直接重置

当前实例仍处试运行，没有必须保留的旧账本数据。v2 切换时直接清理并重置旧账本，不保留只读旧账本历史，也不做逐笔迁移。新旧控制面不得同时接管同一外部工作。这与 Pi Durable 自身 schema v3 的升级备份不是同一件事。退役依据见 [#92](https://github.com/nantas/discord-bot/issues/92) 和 [#106](https://github.com/nantas/discord-bot/issues/106)。

### 支柱 2 Leader 跨仓编排与 HumanGate v1

Discord Bot 由 Leader 级模型驱动。现行 [控制面配置](../../config/control-plane.json) 的 `runnerModel` 为 `magpie/group/leader`。Leader 按注册表里的本地路径读取目标仓当前的 `AGENTS.md` 和仓内提示词，再在目标仓或其隔离 worktree 中唤起全能力原生 Pi。

仓库发现以 `~/.config/orbitos/repo_registry.json` 为主真源，每条记录只有一个绝对 `path` 和可选的布尔 `bot`（省略或 `true` 为启用，显式 `false` 对 Bot 隐藏且禁止派发）。工作流配置退化为可选的增量覆盖，只承载频道绑定、事件路由与审批组。规则见 [配置发现、仓库注册表与全能力派发](#配置发现仓库注册表与全能力派发issue-119)，字段与校验见 [仓库注册表](workflow-config-schema.md#v2-仓库注册表)。

`HumanGate` v1 是控制面与目标仓之间的透传协议。它不调用、不镜像、也不依赖目标仓内部工作流、矩阵或 playbook。宿主入口、三种门禁、原文与可归纳分流、长载荷和未识别门禁的失败关闭见 [HumanGate v1 F3](control-execution-protocol.md#humangate-v1-f3)。F1 的路径真源见 [仓库能力真源 F1](workflow-config-schema.md#v2-仓库能力真源-f1)。

### 支柱 3 本仓自主运维与独立 Deployer

`discord-bot` 本身注册为可操作仓库。只读诊断覆盖 `health`、`audit`、脱敏日志、Pi Durable task graph、`WorkIndex`、`Effects` 和 relay。修复只发生在隔离 worktree，命中 L1 至 L3 并经独立审查后开 PR。人工合入 `main` 之前不部署。

F4 已裁定选项 A。合入后在原频道自动发出与 `/deploy` 严格等价的预填确认卡。确认后仍由独立 Deployer LaunchAgent 执行 `scripts/self_deploy_helper.mjs`。Bot 不在自身进程内切换正在运行的 dist。流程见 [F4 选项 A 自主运维](control-execution-protocol.md#f4-选项-a-自主运维)。配置等价见 [部署确认卡](workflow-config-schema.md#v2-部署确认卡与-deploy-等价)。

四条红线同时成立：隔离 worktree、不绕过独立审查和人工 PR 合入、deployer 与 Bot 进程隔离、诊断和回执零密钥。

### 只读观察层 F2

F2 已裁定标准执行形态是 Pi Durable 原生 `Work Child Conversation`。`collaborate_local` 只服务已登记的外部本地 Pi 或 Herdr 会话，适配器落在 W4a 的 `local_collaborator.ts`。

同一条已提交事件流上有两个只读观察者。它们不写入，不建第二状态机，也不改 W2 的运行时或工具宿主。

| 观察者 | 根模块或目录 | Wave | 做什么 |
| --- | --- | --- | --- |
| 只读 CLI attach | `durable_attach.ts` | W4b | 订阅 Pi Durable 事件流，在当前终端显示 child 的实时输出、工具调用和 parked 状态 |
| Web 可重建投影 | `web/` | W4b | 从 Pi task graph、`WorkIndex`、`Effects`、Relay 和通知 outbox 重建只读页面。页面无写入和中止接口 |

断开观察者不改变 child，也不产生第二份生命周期。当前 `web/` 仍读取 v1 总账与 Active Ledger。该行为留在下面的 v1 节，直到 W4b 改投影来源。

### 子进程隔离 P2

P2 在隔离临时目录对 `pi-durable@1.8.0` 验证通过，未触碰生产状态。证据见 [评论 7515104537](https://github.com/nantas/discord-bot/issues/93#issuecomment-7515104537)。W1（[#100](https://github.com/nantas/discord-bot/issues/100)）把下列失败条件收成仓库断言。

- 只读 child 必须在第一次 `submit` 之前，用 `AgentChange.tools` 从实际 `tools` 集合物理移除写工具。`modelTools` 只改模型可见列表。探针中 `modelTools` 只留下读工具时，`agent.tools` 只剩该读工具，但 `agent.callable` 仍含已注册的写工具，嵌套 `executeTool` 会真正执行它。因此 `modelTools` 不是安全边界，提示词禁止也不算隔离。
- 创建时把 child 的 `agent.tools` 收成只读集合后，直接调用和嵌套调用被省略的写工具都返回 `isError: true`（`Tool write_file is not available`），写次数为 0。`executeTool` 只解析对工具调用者开放且已启用的工具。
- `AgentState.cwd` 只是传给 `HarnessOptions.env` 的目录，不是文件系统边界。词法路径前缀挡不住 `../`，也挡不住指向隔离根之外的符号链接。
- W1 在文件系统操作前用 `fs.realpathSync.native` 规范化已存在路径，再用 `path.relative` 做包含检查。`../` 和外部符号链接拒绝为 `workspace_escape`，隔离根内的普通文件放行。macOS 上再经 `/usr/bin/sandbox-exec` 的 Seatbelt 做进程级隔离：默认运行时访问、拒绝宿主临时数据，再只允许规范化后的工作区。探针中 Seatbelt 对隔离根内文件退出 0，对父目录和外部符号链接退出 1（`Operation not permitted`）。

### 并行 Wave 的新根模块

W2 与 W3 文件集不相交。共享类型由 W1 落地，W2 生产，W3 只消费。名称在此冻结，供 W4a 与 W4b 对准模块，不另造文件名。字段见 [冻结接口](control-execution-protocol.md#w2-与-w3-的冻结接口)。

| 模块 | 落地 Wave | 职责 |
| --- | --- | --- |
| `durable_v2_types.ts` | W1 | `WorkIndexRecord`、`EffectRecord`、`HumanGateRequest`、`HumanGatePayload`、`HumanGateReply`、`WorkTerminalDisposition`、`RepoInstructionContext`、`SemanticToolHostContract` |
| `human_gate.ts` | W3 | HumanGate v1 校验、`payloadHash`、确定性 Discord 卡片与附件、失败关闭脱敏 |
| `repo_context.ts` | W3 | 经 `~/.config/orbitos/repo_registry.json` 的本地路径，在 Bot 白名单内读取目标 `AGENTS.md` 与仓内提示词 |
| `repo_registry.ts` | 切片 A（Issue #119） | 注册表校验、`"bot"` 开关发现、死路径跳过、规范化 `owner/repo` 读取，以及注册表与实例本地工作流的原子运维写入 |
| `local_collaborator.ts` | W4a | `collaborate_local` 的显式外部本地 Pi 或 Herdr 适配器 |
| `durable_attach.ts` | W4b | 只读 CLI 订阅者 |

### 配置发现、仓库注册表与全能力派发（Issue #119）

Issue #119 修正了三处真实实测暴露的根因。三项决策的记录以 [Issue #119](https://github.com/nantas/discord-bot/issues/119) 为准。

**目录约定配置发现。** 实例配置不再要求手写 `dist` 绝对路径。内置层按运行代码相对解析（`import.meta.url` → `config/control-plane.json`、`config/workflows/*.json`），实例层按实例配置文件所在目录发现（`control-plane.local.json`、`workflows/*.json`、默认 `state/`）。`stateDir`、`globalConfig`、`workflowConfigs` 在实例 Schema 中改为可选；省略时走发现，给出时保持旧的显式路径行为。本地控制面覆盖按层合并，实例本地工作流按仓库覆盖内置工作流。层叠、合并与覆盖规则见 [配置发现与层叠](workflow-config-schema.md#v2-配置发现与层叠)。

**仓库注册表的单字段开关与运维自管理。** 注册表从「已配置 `repoRoot` 的准入校验表」改为仓库发现的主真源。单字段 `bot` 开关控制发现与派发；死路径只跳过该条目并以稳定告警码报告，其余仓库照常发现；重复的规范化目录失败关闭。移除「Bot 不能修改注册仓库或本地运维配置」的旧红线：有权操作者可以指令 Bot 维护注册开关、频道绑定和实例本地工作流覆盖，写入经 schema 校验、拒绝符号链接、同目录临时文件加原子 `rename`。保留两条底线：严格操作者鉴权（GitHub 外部评论与不可信文本不能触发配置变更）与零凭据暴露（不读写不输出 `settings*.json` 中的密钥）。

**Herdr 全能力派发。** 控制面职责收窄，不为 Durable child 增加文件编辑、shell 或研发工具。派发通过本机 Herdr 在目标仓或其隔离 worktree 启动原生全能力 `pi`，完整继承目标仓自己的 `AGENTS.md`、skills、工具链和模型。生命周期由 Pi Durable `Work Anchor` 持有：确定性终端名与固定 `--session` JSONL、`herdr_inventory.ts` 状态对账、JSONL 摘要提取与幂等回推、`hc send` 追问与阻塞回送，以及 `stopped`/`handed_off` 终态守卫。细节见 [Herdr 全能力派发](control-execution-protocol.md#herdr-全能力派发与-work-anchor-生命周期issue-119)。

## 事件收件与只读控制台

Relay 验签并保存 GitHub 投递指针。控制面持久化收件后推进 Relay 游标，重新读取对象事实，并按仓库配置发送通知或向 Pi Durable 提交事件。控制台从收件、已提交的工作、门禁、效果和会话记录重建页面。
