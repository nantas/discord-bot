# Durable Agent 控制面路线图

目标是在一台 macOS Aqua 主机上完成 `dwbonk-design` 的真实端到端事务闭环，再以同一协议和声明式配置接入其他工作仓。阿里云边缘负责接收 GitHub 事件，Discord 提供交互和审批，本机 Web 提供完整观察，受信工作仓负责实际执行、独立审查与收尾。 [系统架构](architecture/system-architecture.md)

非目标包括复建旧 Grok Bot 外环、容器或 Tailscale 运行链路、托管仓库工作区、在云端执行业务决策，以及替人合并、发布或作体验验收。初始 Discord 呈现采用按天或主频道模式。

GitHub Issues 是具体任务票的唯一真源。工作项分为**功能开发主线（Waves 1–5）**和**独立并行的运维部署与测试仓验证线（[#11](https://github.com/nantas/discord-bot/issues/11)）**，下文记录目标、依赖、路径和验收判据；工作记录、分派和证据写入 Issue。 [GitHub Issues](https://github.com/nantas/discord-bot/issues) · [当前状态](../STATUS.md)

Discord 通知呈现由对象标题、通用 Handoff v1.1 和持久审批收据驱动。验收覆盖旧库升级、分级静音、卡片合并、原生 Modal 与按优先级展示的 `/inbox`。 [#37](https://github.com/nantas/discord-bot/issues/37)

## 工作项依赖

```mermaid
flowchart TD
  A[原生运行] --> C[事件路由]
  B[云端收件箱] --> C
  C --> D[持久事务]
  D --> E[本机控制台]
  D --> F[首仓闭环]
  E --> F
  A --> G[部署与测试仓验证线 #11]
  B --> G
  C --> G
  G -->|基线运行环境| F
```

## 执行顺序

每个里程碑在独立功能分支交付，通过 PR 合入 `main`。功能开发主线的前置工作项通过验收并合入 `main` 后，才能启动对应的后续工作项。向后兼容与 SQLite 升级要求仅适用于已随 `main` 发布的 schema。

### 功能开发主线（Waves 1–5）

1. **Wave 1（已完成并合入 `main`）**交付 #1 原生运行与配置和 #2 云端 Webhook 收件箱（`relay/`）。
2. **Wave 2（已完成并合入 `main`，依赖 #1、#2）**交付 #3 事件总线与配置路由。
3. **Wave 3（已完成并合入 `main`）**交付 #4 持久事务与双入口审批（PR #13 已合并），提供 loopback 回调、事务锁与租约及换代、小时 Bucket、Active Ledger 和 Discord、GitHub 双渠道审批。
4. **Wave 4（已完成并合入 `main`，依赖 #4）**交付 #5 本机只读 Web 控制台（`web/`）及 #15 四视图。原生入口仅监听 `127.0.0.1` 并免登录读取。 [PR #16](https://github.com/nantas/discord-bot/pull/16) · [PR #20](https://github.com/nantas/discord-bot/pull/20) · [PR #21](https://github.com/nantas/discord-bot/pull/21)
5. **Wave 5（依赖 #4、#5 和 #11 的基线运行环境）**交付 #6 `dwbonk-design` 接入与端到端验收，接入跨仓 Skill 与 playbooks，在真实授权环境验收闭环，并使用第二个测试仓验证纯配置接入。

### 运维部署与测试仓验证线（独立并行，[#11](https://github.com/nantas/discord-bot/issues/11)）

本线依托 #1–#3 基线，与 #4、#5 并行推进，不阻塞功能开发；真实环境操作须经人类明确授权。

1. **Ops-1（已完成，阿里云 ECS `webhook.myonantas.cn` 运行中）**：`relay/` 使用 TLS 反向代理和 GitHub `hooks` 白名单，已验证健康检查及测试仓 Webhook。
2. **Ops-2（已完成，本机 Aqua LaunchAgent 运行中）**：本机 macOS Aqua Durable Agent 已部署，凭据保存在仓库外。
3. **Ops-3（已完成，[#11](https://github.com/nantas/discord-bot/issues/11) 已关闭）**：已在私有测试仓 `nantas/durable-agent-e2e-sandbox` 完成 #1–#5 全链路实机端到端验收，覆盖测试仓 Webhook → ECS → 本机 EventBus → Discord 通知及 `@bot` 问答、#4 双入口审批收敛（Discord 按钮与 GitHub 原生 PR Review）和 #5 本机只读 Web 控制台实时观察。 [实机验收证据](https://github.com/nantas/discord-bot/issues/11#issuecomment-7318507703)

### 原生运行与配置 ([#1](https://github.com/nantas/discord-bot/issues/1))

- 目标是在 Aqua 登录会话内稳定启动 Bot，直连本机 `hc`、`gh`、Magpie 和授信 worktree。此项无前置工作票。
- 涉及 `discord_bot.ts`、`bot_settings.ts`、`project_agent.ts` 和本机私有 `settings.local.json`，以及全局、单仓配置入口。 [配置约定](architecture/workflow-config-schema.md)
- 验收要求独立测试实例可启动、退出和恢复，Schema 拒绝未知字段与不可信路径，私有配置和状态目录不入库，日志无凭据，并回归现有问答、播报和旧 SQLite 升级。

### 云端 Webhook 收件箱 ([#2](https://github.com/nantas/discord-bot/issues/2))

- 目标是在阿里云域名及 ECS 上提供验签、持久轻量指针、出站拉取和 ACK。此项无前置工作票。
- 涉及 `relay/` 和其独立状态、健康检查与部署说明。 [收件箱设计](architecture/system-architecture.md#阿里云-webhook-收件箱)
- 验收覆盖原始请求体验签、重复 Delivery、持久写入前后故障、无授权拉取、续游标、重复 ACK 和暂时离线后补收。ECS 无模型、工作仓或执行凭据。

### 事件总线与配置路由 ([#3](https://github.com/nantas/discord-bot/issues/3))

- 目标是消费全部收件箱事件，优先匹配工作仓显式订阅，再按单仓配置路由未命中新事件。依赖原生运行和收件箱。
- 涉及本地收件处理、事件与订阅 SQLite、`project_channels.ts` 及单仓工作流配置。 [控制与执行协议](architecture/control-execution-protocol.md) · [配置约定](architecture/workflow-config-schema.md)
- 验收覆盖 48 个 Issue 矩阵单元、异常行、未订阅新 PR 与已订阅 PR、重复和乱序事件，以及两个仓仅靠配置区别路由。无主标签且该仓配置 `fallback.draft=CONSULT` 时，生成合法的冻结回退信封。命中订阅时用模型调用计数验证零唤醒，目标暂不可达或接收回执丢失时按原请求 ID 恢复。首次收到旧关闭 Delivery 时若 PR 已重开再关，核验原元组并跳过旧轮次。PR 新建触发未订阅审查与执行会话补订阅竞争时，同仓、同 PR、同 SHA 的独立审查跨事务只发布一次。

### GitHub 动态与 Release 播报 ([#54](https://github.com/nantas/discord-bot/issues/54))

- 依赖 Relay、EventBus 与上游播报能力移植 [#52](https://github.com/nantas/discord-bot/issues/52)。原生模式由 EventBus 分流事务卡片与只读公告。
- 验收覆盖 Issue/PR 无双路径播报、发布公告采用中文版本范围摘要及 `SuppressEmbeds`，以及首包丢失后对账补收新 Release、Issue 和 PR。重复扫描及迟到的相同 Webhook 复用本地收据。 [系统架构](architecture/system-architecture.md#github-动态与对象对账)

### 持久事务与双入口审批 ([#4](https://github.com/nantas/discord-bot/issues/4))

- 目标是实现信封、工作仓回调、每小时 Bucket、Active Ledger、Discord 呈现和审批收敛。依赖事件总线。
- 涉及 `discord_bot.ts`、`project_agent.ts`、`discord_mention.ts`、`discord_publish.ts`，以及事务、回调与审批 SQLite。
- 验收覆盖有输入才创建 UTC 小时 Bucket、晚到回调更新当前台账、完成项移出台账，以及重启仅恢复未完事务。Discord 采用按天线程或主频道，审批提供带 ID 与版本的 Approve/Reject 按钮和提及命令，校验服务器与配置用户。GitHub 使用原生 review、合并及 Issue 状态或 Stage 变更，经 relay 与 EventBus 收敛。任意等待后收到答复均复核实时对象及事务。同一审批跨入口竞争只提交一次，决定落盘后崩溃只消费一次，无固定到期或催办。
- 验收覆盖临时离线保留绑定、永久退出后以新 `hc` 终端续接原 Pi session、原 session 丢失后以冻结对象和 checkpoint 换代续接，以及 `hc` 不可用时停止恢复并向 Discord 报告。旧代令牌失效，订阅和未确认投递原子更新，未经对账的旧回报无法覆盖当前 Phase 或跨角色确认投递。重复的合法回调返回原收据。

### 本机只读 Web 控制台 ([#5](https://github.com/nantas/discord-bot/issues/5))

- 目标是使操作者可观察确定性路由与模型工作全过程。依赖持久事务。
- 涉及 `web/`、本机认证及运行状态只读接口。 [Web 设计](architecture/system-architecture.md#本机只读-web-控制台)
- 原生入口 `discord_bot.ts` 固定传入 `requireViewerAuth: false`，仅绑定 `127.0.0.1`，免登录读取。启用 viewer 登录和 Cookie 会话由程序启动选项 `requireViewerAuth: true` 决定，实例和全局配置均无此字段。独立本地测试入口显式调用 `startWebConsole({ ..., requireViewerAuth: true })`，验证登录、会话到期时关闭 SSE 和重新登录后恢复读取。
- 原生模式下，配置了 `web.secretRef` 且解析失败时，页面壳仍返回 `200`，快照、Raw JSON 和 SSE 返回 `503 viewer_unavailable`。操作员凭据或 relay 凭据刷新值解析失败时，只略过该次无法解析的值，数据读取继续使用已解析的值脱敏。
- 可查看当前 Bucket、Active Ledger、订阅、命名 Phase、完整上下文和 transcript。SSE 断开后工作持续，重连恢复到最新已提交状态。外部正文按纯文本渲染，页面无写入与中止接口。

### `dwbonk-design` 接入与端到端验收 ([#6](https://github.com/nantas/discord-bot/issues/6))

- 目标是用仓内入口 Skill 和 playbooks 完成首个真实闭环。依赖持久事务、本机控制台及部署验证线的基线运行环境。
- 涉及本仓单仓配置及 `dwbonk-design` 的 `.agents/skills/dwbonk-mode/SKILL.md`、`playbooks/`、现有治理文档及回归。 [工作仓改造清单](architecture/control-execution-protocol.md#dwbonk-design-接入清单)
- 验收在授权测试仓与服务器验证冷启动路由、验收态需求 audit、任意来源 PR 独立双轴审查、真实 review 自动返工和新 SHA 复审、双渠道审批，以及人合并后工作仓自动收尾退订。回归覆盖仅巡检发现 `ready` 且缺授权、关闭 Issue 与 stage 更新间中断均无写入，以及 `ready` 重试期间标签变化时保留原剧本并复核授权。运行记录可由 Discord 与 Web 追溯。另用第二份测试仓配置证明控制面无逐仓条件分支。

### 运维部署与测试仓端到端验证线 ([#11](https://github.com/nantas/discord-bot/issues/11))

- 目标是并行建立 ECS relay、本机 Aqua Durable Agent 运行环境，并基于 #1–#3 的基线渐进验证测试仓事件链路；与 #4、#5 并行，不阻塞功能开发。
- 涉及 `relay/`、TLS 反向代理、GitHub `hooks` 白名单、本机私有配置及 Aqua LaunchAgent；真实环境操作须经人类明确授权。
- 验收覆盖健康检查、真实 Webhook 验签入队、本机启动和重启恢复、无凭据泄漏，以及声明式路由和 Discord NOTIFY；#4、#5 合入后分别增量验证事务审批和只读控制台。
