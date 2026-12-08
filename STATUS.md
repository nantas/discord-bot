# 项目状态

## 当前状态

[#96](https://github.com/nantas/discord-bot/issues/96) 的 GitHub REST 限流与重试风暴修复已实现在分支 `fix/github-rest-cooldown`（最终代码 SHA `aa448e7c6119277ce3551d7365a8c9ce907c8d10`）：在 `native_github.ts`、`discord_bot.ts` 与 `event_store.ts`（`github_rate_limits` 表）实现按 installation 共享且跨重启持久化的 403/429 冷却（包含启动期鉴权/铸 token 冷却拦截与持久化、单调延长与并发/在途请求保护、遵守主限流 `X-RateLimit-Reset` 与次级限流 `Retry-After` / `>=60s` 指数退避且不截短服务端长 `Retry-After`、非限流 403 不误判；`appRequest()` 统一先判限流头、有界读取正文并仅在完整 EOF 后判定永久身份/权限失败，网络/超时/超限/断流统一走键 `0` 共享有界退避），并在 `event_bus.ts`、`event_store.ts`、`durable_store.ts` 与 `durable_runtime.ts` 为全部原生队列及审批对账增加持久有界退避与顺序屏障。冷上下文审查（`rate-init-cold-r3`）已 PASS（0 Blockers）；`npm run typecheck && npm run check && npm test` 已通过（1194/1194 通过）。在 `aa448e7` 上使用临时 `entrySkill` 覆盖（目标仓 `dwbonk-design` `origin/dev` `3bb0e7da6fae3b3257715ca922a0bcd4f1dbac97`，模型 `magpie/group/workhorse`）串行运行 L2：`isolated`、`preflight --offline`、`live-review`（`16x200`、`strayTerminals: 0`、`sandboxCleaned: true`）与 `live-consult`（`3x200`、`strayTerminals: 0`、`sandboxCleaned: true`）均通过，但 `live-exec` 因被测模型回调缺少正整数 `generation` 返回 `HTTP 400 (invalid_callback)` 失败，按串行门禁已停止后续 `live-issue-create`（approve/reject）；另无临时覆盖时 `isolated --workflow dwbonk-design` 在 `origin/main`（`77ba2c2`）与本分支均因宿主机缺少 `/Users/nantas-agent/.agents/skills/nantas-mode/SKILL.md` 失败。修复尚未部署到本机 LaunchAgent。

[#93](https://github.com/nantas/discord-bot/issues/93) 的 v2 多会话路线图已写入 [路线图](docs/ROADMAP.md)。范围包含 Leader 驱动的跨仓 `HumanGate` 透传协议，以及 `discord-bot` 自主运维与自愈 CI/CD。这两根支柱和 Wave 0 裁决尚未写入 #93。#93 当前正文只有支柱 1，评论数为 0。更新、评论 #93 以及创建 Wave 子票都需要明确的 D 类授权。其中，两根新增支柱、Wave 0 五项裁决和三项探针证据必须在 W1 开始前记入 #93（且失败探针须经修订并复验通过）；Wave 子票可在获授权后另行创建并回填。 [#92](https://github.com/nantas/discord-bot/issues/92) 是待 W0 F5 正式冻结的遗留协议债务。F5 写入 #93 前，不新增自定义回调协议功能，只做只读观察或经明确授权的紧急热修复。F5 生效后，自定义回调补丁正式冻结，直到 W2 替换该路径并由 W6 关闭 #92。

[#77](https://github.com/nantas/discord-bot/issues/77) 的本仓验证改动由五个 PR 组成。PR #86 对齐 `verify-web-console` 的真实 Chrome 驱动、夹具与特征地图。PR #87 为发布锁定批准 SHA，并为 `observe` 增加强对账。PR #88 使用 `markdown-it` 收口工单契约并加入双仓差分测试。PR #89 提供真实 `pi` 隔离 E2E。本 PR 增加 L1–L4 按改动路由的门禁、`npm run check` 的结构检查及串行实跑剧本。`dwbonk-design` 的配套文档同步（U6）等待明确的 D 类跨仓写入授权。 [PR #86](https://github.com/nantas/discord-bot/pull/86) · [PR #87](https://github.com/nantas/discord-bot/pull/87) · [PR #88](https://github.com/nantas/discord-bot/pull/88) · [PR #89](https://github.com/nantas/discord-bot/pull/89) · [验证矩阵](.agents/skills/discord-bot-domain/SKILL.md#按改动路由的验证矩阵)

[#81](https://github.com/nantas/discord-bot/issues/81) 的实现分支已提供 dist 发布、自检和回滚 CLI，控制台快照可核对运行进程的发布版本。等待获准将本机 LaunchAgent 迁移至 `/Volumes/Shuttle/projects/durable/discord-bot-dist`，并核对新 PID、发布 SHA、日志、快照和 SSE。 [迁移步骤](docs/native-runtime.md#从开发-checkout-迁移)

[#79](https://github.com/nantas/discord-bot/issues/79) 的 Discord `/deploy` 已随 PR #82 合入，#81 分支将其接入 dist 发布。经过白名单预检和五分钟一次性确认后，独立按需 LaunchAgent 构建并验证目标发布，再由 Bot 向原频道回执。迁入 dist 后，由操作员按模板加载辅助 LaunchAgent、配置 `selfDeploy` 并重启实例。实机验收核对确认 SHA、发布 SHA、服务新 PID 和原频道回执。 [自部署运行手册](docs/native-runtime.md#启用-discord-自部署)

[#75](https://github.com/nantas/discord-bot/issues/75) 的工作分支重建了 Discord 面向人类的撰写、呈现与校验机制。共享短消息规范集中在 `prompts/human-style.md`（D1–D6），`human_text_guard.ts` 提供无 I/O 的硬门禁与软检查，带 Lead `handoff` 的卡片改为「代码锁定骨架 + 可选受控叙述段」，叙述按交接摘要幂等缓存在 `handoff_presentations` 表，任何失败都回退到升级后的确定性模板。播报、汇总与对话回复同样经过门禁与出站脱敏。离线双轨评测剧本见 [面向人类文案的离线双轨评测](.agents/skills/discord-bot-domain/playbooks/human-copy-eval.md)，协议细节见 [面向人类的撰写与呈现](docs/architecture/control-execution-protocol.md#面向人类的撰写与呈现)。

[#64](https://github.com/nantas/discord-bot/issues/64) 的修复分支将持久事务与 Herdr 终端生命周期解耦，仅运行事务占用执行槽位。控制台显示槽位与停滞明细，`e2e-verify.mjs health` 在全部执行槽位被停滞事务占满时返回不健康。上线后核对槽位占用和停滞持有者，检查未结算启动回执能否恢复绑定，再复核上线前遗留终端（如 #64 记录的 `t25y` 等）的归属与状态，按回收流程清理仍滞留的终端。 [Herdr 终端回收](docs/architecture/control-execution-protocol.md#herdr-终端回收)

[#42](https://github.com/nantas/discord-bot/issues/42) 的修复分支已支持 Discord 对话派单卡片返回原主频道或可用的原线程，首次发送可引用原消息，标题显示动作和短句。来源失效时按工作流播报配置投递，GitHub Webhook 通知继续使用该配置。 [通知投影协议](docs/architecture/control-execution-protocol.md#discord-通知投影与交互)

[#45](https://github.com/nantas/discord-bot/issues/45) 已随 PR #47 合入 `main`（`73ec5b2`）。Durable Agent 创建和校验工作树、启动 Pi Lead 时统一剥离继承的 Git 路由环境变量，避免操作误指向其他工作区。 [PR #47](https://github.com/nantas/discord-bot/pull/47)

[#46](https://github.com/nantas/discord-bot/issues/46) 已随 PR #48 合入 `main`（`3ac76b6`）。`completed` 事务持久排队回收 Git 工作树和对应本地分支。回收在关联终端退出且工作树通过占用、清洁度及提交可达性检查后执行。升级前已完成的事务不会自动补入队列。 [PR #48](https://github.com/nantas/discord-bot/pull/48) · [事务工作树回收](docs/architecture/control-execution-protocol.md#事务工作树回收)

PR #38 与 PR #39 已合入 `main`（`a6ea651`）。PR #38 交付 Discord Components V2 动态卡片、交接分级、原生审批 Modal、审批短 ID 和个人 `/inbox`。PR #39 交付连续总账全文检索、按频道划分的对话 Bucket、受信 Bot 协议加载、四级对话派发与 `issue-create` 草案审批。 [#37](https://github.com/nantas/discord-bot/issues/37) · [PR #38](https://github.com/nantas/discord-bot/pull/38) · [#30](https://github.com/nantas/discord-bot/issues/30) · [#34](https://github.com/nantas/discord-bot/issues/34) · [PR #39](https://github.com/nantas/discord-bot/pull/39)

`hardpixel-games/dwbonk-design` 的 `dev` 已合入 Bot 协议与配套派发剧本（`41070db`）。本次配置变更将协议接入 `dwbonk-design` 工作流。配置合入后，本机 LaunchAgent 等待操作员重启生效。 [接入工单 #6](https://github.com/nantas/discord-bot/issues/6) · [伴随工单 #205](https://github.com/hardpixel-games/dwbonk-design/issues/205) · [PR #206](https://github.com/hardpixel-games/dwbonk-design/pull/206)

功能开发主线 Waves 1–4 已合入 `main`：#1 原生运行与配置（PR #7）、#2 云端 Webhook 收件箱（PR #9）、#3 事件总线与配置路由（PR #10）、#4 持久事务与双入口审批（PR #13）、#5 本机只读 Web 控制台（PR #16）。PR #17 修复了 `hc` 运行器的 Pi/PATH 解析与崩溃退避。PR #18 引入仓内 `bot-mode` 和运维 playbook，PR #19 要求在同一 PR 同步项目状态。 [路线图](docs/ROADMAP.md) · [控制与执行协议](docs/architecture/control-execution-protocol.md) · [PR #19](https://github.com/nantas/discord-bot/pull/19)

PR #20 交付面向人工监管的四视图 Web 控制台并关闭 #15。PR #21 将只读控制台改为本机默认免登录、保留可选登录，修复浏览器交互和移动端布局，并加入真实浏览器验证流程。 [PR #20](https://github.com/nantas/discord-bot/pull/20) · [PR #21](https://github.com/nantas/discord-bot/pull/21) · [verify-web-console](.agents/skills/verify-web-console/SKILL.md)

PR #22 已合入 `main`（`044f6fb`），完成未完成事务退出码 0 或 66 的重试退避与熔断、`transaction_leases.counts_slot` 幂等迁移与租约排他/执行名额解耦、#4 三项加固（核对 `finished` 记录的 `cwd` 与可选名称、已释放 claim 缓存重放返回 `409 review_claim_released`、HTTP 操作员 retry 透传 `reconciled` 人工收据）、Timeline 连续心跳折叠及文档契约对齐。 [PR #22](https://github.com/nantas/discord-bot/pull/22)

并行运维与测试仓验证线 [#11](https://github.com/nantas/discord-bot/issues/11) 已完成验收并关闭。 [实机验收证据](https://github.com/nantas/discord-bot/issues/11#issuecomment-7318507703)

- Ops-1：阿里云 ECS `webhook.myonantas.cn` 的 relay 运行中，使用 Caddy TLS 和 GitHub `hooks` 白名单。
- Ops-2：本机 macOS Aqua LaunchAgent `com.nantas.discord-bot` 已平滑升级至 `044f6fb`，并原地完成真实 SQLite `counts_slot` 迁移，`env:` 密钥保存在仓库外。
- Ops-3：已在私有测试仓 `nantas/durable-agent-e2e-sandbox` 完成 #1–#5 全链路实机验收，涵盖 Discord 按钮与 GitHub 原生 PR Review 双入口审批收敛、按钮自动置灰、跨 UTC 小时与跨日线程轮转、租约释放、12,378+ 条真实心跳折叠与 SSE 观察。

[#23 自动回收 `durable-*` Herdr 终端](https://github.com/nantas/discord-bot/issues/23) 已通过 [PR #25](https://github.com/nantas/discord-bot/pull/25) 合入 `main`（`14f999f`），本机 macOS Aqua LaunchAgent `com.nantas.discord-bot` 已平滑升级至 `14f999f` 并原地完成 `runner_cleanup_queue` 表迁移；PID 38632 启动于 `2026-12-03 00:42:35`，SQLite 实测存在该表。 [控制与执行协议](docs/architecture/control-execution-protocol.md#herdr-终端回收)

[PR #28](https://github.com/nantas/discord-bot/pull/28) 已合入 `main`（`c84c37a`），包含 `config/workflows/dwbonk-design.json`，并以第二份测试仓配置验证纯配置多仓路由及无逐仓条件分支，推进 [#6](https://github.com/nantas/discord-bot/issues/6) 的本仓部分；Discord 审批按钮回复已加固，显式使用 `MessageFlags.Ephemeral`、重试瞬时回执并仅记录白名单字段的无敏诊断。针对跨海 Webhook 超时丢投递，待决审批复用单仓 `reconcileSeconds` 周期对账，无固定到期或定时催办。

[PR #29](https://github.com/nantas/discord-bot/pull/29) 已合入 `main`（`c2fde7d`），完成 [#26](https://github.com/nantas/discord-bot/issues/26) 小时 Bucket 控制面生命周期条目写入与只读控制台对齐。

[#6 `dwbonk-design` 接入与端到端验收](https://github.com/nantas/discord-bot/issues/6) 的通用 `Handoff` 人机交接协议、`nantas-mode` Lead 派发、受信 `repoRoot` 挂载和 Worktrunk 事务隔离已随本仓 PR #31 合入 `main`。`dwbonk-design` 仓侧适配已随伴随 PR #200 合入。最小受控实机端到端闭环已通过。PR #32 已修复 `runnerPath()` 对受信 macOS Homebrew 目录 `/opt/homebrew/bin` 的识别。 [本仓 PR #31](https://github.com/nantas/discord-bot/pull/31) · [伴随 PR #200](https://github.com/hardpixel-games/dwbonk-design/pull/200) · [PR #32](https://github.com/nantas/discord-bot/pull/32)

PR #33 已合入 `main`（`3fbc642`），启动 Lead 前自动同步已配置的远端基线。`dwbonk-design` 从 `origin/dev` 抓取提交并按 SHA 创建受信事务工作树，Lead 从该工作树挂载领域包。同步失败时事务停靠于 `worktree_unavailable`。远端基线自动同步已在实机生效，`dwbonk-design#202` 已通过真实端到端事务闭环。 [PR #33](https://github.com/nantas/discord-bot/pull/33) · [工作树隔离](docs/architecture/control-execution-protocol.md#lead-启动领域挂载与-worktree-隔离) · [实机工单 #202](https://github.com/hardpixel-games/dwbonk-design/issues/202)

PR #36 修复新建 Issue 连续收到 `issues/status_changed`、`opened` 和 `labeled` 时重复启动事务的问题。回源状态相同时三种投递共用一个路由，`status_changed` 确认 Stage 变化后立即匹配原始 webhook 和 `issue_snapshot/changed` 订阅。命中订阅时每个事务只接收一次，未命中的新变化按配置路由。审批依据变化时，待决审批失效。 [#6](https://github.com/nantas/discord-bot/issues/6) · [PR #36](https://github.com/nantas/discord-bot/pull/36)

仓内 Bot 工作流已迁入领域包，`AGENTS.md` 已挂载新入口，并将合入门禁调整至 PR 创建后。 [Discord Bot 领域包](.agents/skills/discord-bot-domain/SKILL.md) · [协作约定](AGENTS.md)

## 已验证基线

| 项目 | 结果 |
| --- | --- |
| 仓库 | `nantas/discord-bot` |
| `main` 源码基线 | `3ac76b6`（[PR #48](https://github.com/nantas/discord-bot/pull/48) 合入后，包含 [PR #47](https://github.com/nantas/discord-bot/pull/47)）。 |
| `dwbonk-design` `origin/dev` | `41070db`（[PR #206](https://github.com/hardpixel-games/dwbonk-design/pull/206) 合入后）。 |
| 本机 LaunchAgent（最近巡检） | [#43](https://github.com/nantas/discord-bot/issues/43) 只读巡检时源码 `main` 基线为 `83ef8a2`，服务就绪、快照和 SSE 正常、持久游标与 ACK 一致。最近记录的已验证部署 SHA 为 `3fbc642`，已验证远端基线自动同步，并完成 `approvals.handoff` 列与 `phase_handoffs` 表的幂等迁移。PR #47 和 #48 的上线状态尚待实机核对。 |
| Node.js / npm | `v24.22.1` / `11.19.1` |
| Herdr / Pi | `hc 0.1.23` / `pi 1.8.0` |
| 核心依赖 | `@earendil-works/pi-durable` 1.6.1、`discord.js` 14.28.1 |

## 接手指南

- [#93](https://github.com/nantas/discord-bot/issues/93) 的 v2 多会话路线图已记入 [路线图](docs/ROADMAP.md)，包含 Leader 跨仓 `HumanGate` 协议和自主运维 CI/CD。新会话从 Wave 0 的 `F-Arbitration` 与实证探针接手。支柱 2、支柱 3 和 W0 裁决还没有写入 #93，写入前要明确的 D 类授权。 [#92](https://github.com/nantas/discord-bot/issues/92) 在 F5 写入 #93 前只做只读观察或经明确授权的紧急热修复，F5 生效后才正式冻结自定义回调补丁。

1. #6 已验证启动前远端基线自动同步，并通过 `dwbonk-design#202` 真实端到端事务闭环。新建 Issue 重复触发修复的本地回归覆盖两种投递顺序、Stage 迁移和待决审批失效。 [实机工单 #202](https://github.com/hardpixel-games/dwbonk-design/issues/202) · [#6 `dwbonk-design` 接入与端到端验收](https://github.com/nantas/discord-bot/issues/6) · [伴随工单 #198](https://github.com/hardpixel-games/dwbonk-design/issues/198) · [仓内入口](.agents/skills/discord-bot-domain/SKILL.md)
2. [#11 测试仓验证](https://github.com/nantas/discord-bot/issues/11) 已关闭；实机观察到的两项非阻塞备注——跨海 Webhook 超时兜底，以及 `Discord 审批回复失败` 的处理和无敏诊断——已随 PR #28 合入 `main`。 [实机验收证据](https://github.com/nantas/discord-bot/issues/11#issuecomment-7318507703)
3. #15 已由 PR #20 关闭。后续控制台变更合入前，使用 `verify-web-console` 在真实 Chrome 中验证桌面和移动端流程并保留证据。 [#15](https://github.com/nantas/discord-bot/issues/15) · [浏览器验证入口](.agents/skills/verify-web-console/SKILL.md)
4. [#26](https://github.com/nantas/discord-bot/issues/26) 已随 PR #29 合入 `main`；连续总账只读检索和频道对话已随 PR #39 合入 `main`。 [#30](https://github.com/nantas/discord-bot/issues/30) · [#34](https://github.com/nantas/discord-bot/issues/34) · [PR #39](https://github.com/nantas/discord-bot/pull/39) · [Bucket 入账契约](docs/architecture/system-architecture.md#bucket-conversation-与-active-ledger)

5. 发版或接入新仓时使用端到端验收剧本。合并前核对受信目标仓基线，完成隔离验证和对应的真实 `pi` 场景。上线后用带 `--expect-*` 和 `--strict` 的 `observe --markdown` 生成按源消息对账的脱敏证据。旧服务标记 `unavailable_pre_rollout` 时，待上线后重新采集。#42 修复分支覆盖从主频道与专属线程发起的回执、审批及阻塞卡，以及 GitHub 每日播报回归。合入后随发版核对 Discord 投递。 [验收剧本](.agents/skills/discord-bot-domain/playbooks/e2e-onboarding-verify.md) · [#43](https://github.com/nantas/discord-bot/issues/43) · [#42](https://github.com/nantas/discord-bot/issues/42)

具体工作、讨论和验收证据记录在 GitHub Issues。真实环境操作须经明确授权。 [协作约定](AGENTS.md) · [GitHub Issues](https://github.com/nantas/discord-bot/issues)
