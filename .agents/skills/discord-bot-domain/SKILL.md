---
name: discord-bot-domain
description: Discord Bot 仓库的任务绑定、权限门禁和验收入口。按任务查阅本机 Durable Agent 运维、Web 控制台、ECS relay 或工作仓接入验收。
---

# Discord Bot 领域包

## Task Binding

按仓库阅读顺序核对关联 Issue、负责人、依赖和验收判据。只读调查、独立审查和无需单独跟踪的仓内文档整理可标为 `未建单`，记录理由。Lead 在写入任务的 D7 `Scope` 中记录 `Task Anchor`，包含 Issue 或免绑定理由、分支、工作树、基线 SHA、权威文档和就绪证据。 [新会话阅读顺序](../../../AGENTS.md#新会话阅读顺序) · [治理规则](../../../AGENTS.md#治理规则)

## Domain Gates

| 类别 | 触发 | 记录 |
| --- | --- | --- |
| A 类 | 只读巡检、对账和调查 | 目标实例或对象、实际读操作和脱敏证据 |
| C 类 | 本地验证与独立复审通过后的工作分支推送和 PR 创建 | 按宿主许可执行。PR 附目标分支、提交 SHA、验证和审查证据 |
| D 类 | 合并 PR、跨仓写入、创建或回写 Issue | 在 `D-Gate Queue` 记录有权人的明确授权、目标和拟写入内容 |
| E 类 | 真实环境部署、启停、重启、迁移、运行资源回收、正式凭据或配置变更、触发真实测试事件 | 记录有权人的逐项授权、目标实例、范围、预期结果和脱敏证据。已验证合入的任务按仓库本地收尾规则执行 |
| F 类 | 协议、权限、架构、固定护栏变更或缺少权威验收判据 | 在 `F-Arbitration` 记录待裁定项和证据。按仓库治理规则同步决策 |

[仓库治理规则](../../../AGENTS.md#治理规则) · [合入后本地收尾](../../../AGENTS.md#合入后本地收尾)

## Verification

### L1–L4 验证金字塔

在仓库根目录执行检查。判据取自架构文档和关联 Issue。记录实际命令、退出码及脱敏关键输出。各层通过各自的验收判据。 [测试入口](../../../package.json) · [Issue #77](https://github.com/nantas/discord-bot/issues/77)

| 层级 | 必须取得的证据 |
| --- | --- |
| L1 确定性本地门禁 | `npm run typecheck && npm run check && npm test`。`issue_contract_diff.test.ts` 将同一组工单与建单草案交给本仓契约实现和目标仓 `ticket.py` 比对。缺少目标仓 oracle 时，涉及双仓契约的门禁证据仍待完成。`npm run check` 通过 `python3` 解析浏览器驱动源码。 |
| L2 真实 `pi` 接入验证 | 运行 `e2e-verify.mjs preflight`，再按改动运行 `live-review`、`live-consult`、`live-exec` 或 `live-issue-create`。用 `--target-repo <path>` 和 `--target-ref <ref>` 选仓与提交。记录目标 SHA、模型、Pi CLI 探针和 Pi Durable 工作证据。审批与写入分支由 `isolated` 的合成门禁测试覆盖。 [执行命令](playbooks/e2e-onboarding-verify.md) |
| L3 真实 Chrome Web 控制台门禁 | 依次运行 `.agents/skills/verify-web-console/scripts/verify-web-console` 的 `launch`、`doctor`、`drive --feature all`、`cleanup`。驱动自动通过 `uv` 补齐 Playwright 环境。保存全量旅程的浏览器证据，失败后也执行 `cleanup`。 [浏览器验证](../verify-web-console/SKILL.md) |
| L4 受控上线与强对账 | 非回滚发布必须传 `rollout --expected-sha <sha>`，获 E 类授权后以同一完整 SHA 加 `--apply`。运行 `health` 与 `audit`，核对新 PID 和实际发布 SHA。用 `observe --expect-* --strict` 按源消息对账审批、副作用和呈现，期望链缺失、频道漂移或运行器异常退出均返回非零。 [受控上线](playbooks/durable-agent-ops.md#受控上线与服务重启) · [强对账命令](playbooks/e2e-onboarding-verify.md#验收证据与合入后收尾) |

**禁止并发执行多个 `live-*` 场景。** 每条命令须在前台执行并退出后再启动下一条，本机排他 PID 锁会阻断并发。测试可传 `--model magpie/group/workhorse`，覆盖本次测试的模型选择，避免占满 `group/leader` 并发。生产默认模型仍由 `config/control-plane.json` 配置。

### 按改动路由的验证矩阵

改动命中多行时，执行各行要求的全部层级。仓库的 L1 检查适用于每个 PR。

| 改动路径或交付动作 | 必跑门禁 |
| --- | --- |
| `prompts/*.md`、`durable_runner*.ts`、`durable_runtime.ts`、`native_config.ts`、`discord_dialogue.ts`、`project_agent.ts`、`semantic_tool_host.ts`、`workflow_onboarding_runner.ts`、`live_review_e2e.ts` | L1 + 对应的 L2 真实 `pi` 场景。 |
| `issue_contract.ts`、`event_router.ts`、`event_bus.ts`、`config/workflows/*.json` | L1（含 `issue_contract_diff.test.ts`）+ 受影响工作流的 L2 场景。 |
| `web/` 或 Web 读模型及投影文件 `durable_store.ts`、`event_store.ts`、`discord_dialogue.ts` | 同步 `verify-web-console` 夹具、特征图和 Doctor 指纹，完成 L3 真实 Chrome 全量验收。`npm run check` 核对地图与指纹清单。 |
| SQLite 迁移、Web 健康快照、LaunchAgent 恢复或发布验证 | L1 合并前升级彩排由 `npm test` 运行。在临时目录升级旧版事件库和 Pi Durable 库，核对 `0600` 备份、外键完整性，以及替换 PID 保留上次退出码时真实 HTTP 和 SSE 上的 `health`、`audit` 和 `observe`。该场景通过模拟 launchd 复现恢复时序。 |
| 部署、运维脚本变更或准备交付真人测试 | L4 `rollout --expected-sha <sha>`、`health`、`audit` 和带预期的强对账 `observe`。 |

### PR 门禁与验证技能维护

PR 描述列明命中的层级、实际执行的命令、目标仓基线 SHA 和实测结果。上线与审查按下列条件验收，并定期抽检已合入 PR 的实跑证据。

- `NoHumanTestWithoutRealE2E`。交付真人测试前，取得改动命中的真实端到端证据。`isolated` 提供 mock 链路证据，L2、L3、L4 各自要求实跑。
- `NoCrossRepoDriftAtHumanTest`。核对待验收的目标仓 SHA 与 L2 记录一致。目标仓基线推进后，重新运行受影响的契约及真实 `pi` 场景。
- `NoStaleWebMapAtHumanTest`。Web 变更的夹具、特征地图、Doctor 指纹和真实 Chrome 全量结果与待验收提交对应。
- `RolloutPinnedToApprovedSha`。计划、发布和上线健康证据使用同一个获批完整 SHA。

改动 `web/` 用户可见行为或 Web API 投影时，用 `/maintain-verification-skill` 同步更新 `verify-web-console` 的 `features/*.md`、`scripts/serve-fixture.mjs` 与 Doctor 指纹覆盖，并确保变更后的行为进入实际旅程断言。新增验证命令时在同一 PR 更新技能及相应剧本的入口和判据。审查时核对夹具、断言、地图、指纹及浏览器证据，再用 `npm run check` 验证结构一致性。 [技能与指纹说明](../verify-web-console/SKILL.md#doctor) · [特征地图](../verify-web-console/features/README.md)

### 定向回归

| 改动范围 | 定向验收 |
| --- | --- |
| Durable Agent、Discord Bot、事件总线、事务与 SQLite | `node --test --test-timeout=10000 native_runtime.test.ts event_bus.test.ts durable_transactions.test.ts`。按变更核对路由、去重、恢复、审批或旧库升级 |
| Relay 入队与消费 | `node --test --test-timeout=10000 relay/relay.test.ts`。按变更核对验签、持久入队、去重、拉取或 ACK |
| Web 控制台 HTTP 与 UI | `node --test --test-timeout=10000 web/web_console.test.ts web/web_ui.test.ts`。按变更核对鉴权、只读边界、投影、SSE 与断线恢复。 |
| 接入与运维 CLI | `node --test --test-timeout=10000 e2e_verify.test.ts`。实机只读操作见[日常巡检](playbooks/durable-agent-ops.md#日常只读巡检) |
| `prompts/*.md` | 用自造输入运行受影响的提示词，核对任务、风格和输出格式 |
| Discord 出站文案、`human_text_guard.ts` 或卡片渲染 | `node --test --test-timeout=10000 human_text_guard.test.ts durable_notice.test.ts durable_transactions.test.ts`，并按 [离线双轨评测](playbooks/human-copy-eval.md) 复测合成样本 |
| 文档与技能 | `npm run check` 检查相对链接的目标文件。核对 frontmatter、标题锚点和任务路由。 |

[Node.js 与测试要求](../../../AGENTS.md#治理规则)

## Playbook routing

| 任务触发 | 入口 |
| --- | --- |
| 本机 LaunchAgent 上线或重启、日常巡检、Herdr 对账、SQLite 账本或恢复 | [本机 Durable Agent 运维](playbooks/durable-agent-ops.md) |
| 本机 Web 控制台的 HTTP、SSE 或 UI 排障 | [本机只读 Web 控制台运维](playbooks/web-console-ops.md) |
| ECS relay 部署、Caddy、健康容量或消费游标 | [Relay 运维与验证](playbooks/relay-ops-and-verify.md) |
| 新工作仓接入、协议更新或发版后的 Discord 派发验收 | [工作仓接入与发版验收](playbooks/e2e-onboarding-verify.md) |
| 真实 Chrome 的 UI、无障碍、响应式、SSE 或读取 API 证据 | [verify-web-console](../verify-web-console/SKILL.md) |
| Discord 出站文案的人类可读性验收（零上下文读者测试 + D1–D6 评分） | [面向人类文案的离线双轨评测](playbooks/human-copy-eval.md) |

## Redlines

- 测试、示例和联调用自造数据。禁止代理读取或输出 `settings*.json`、私有实例配置、LaunchAgent 环境值、真实凭据、令牌（含 PAT）和会话 Cookie。事故诊断可在本机只读检查 `worker-sessions/` 下的 JSONL，仅提取脱敏后的模型、工具和回调轨迹。禁止把原始 transcript 或密钥写入 Git、Issue、PR 或日志。 [会话排障](playbooks/durable-agent-ops.md#审查运行器会话排障)
- 生产 relay 的 `GET /v1/events` 和 `POST /v1/ack` 只由配置好的消费者调用。 [消费与游标对账](playbooks/relay-ops-and-verify.md#消费与游标对账)
