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

在仓库根目录执行检查。判据取自架构文档和关联 Issue。记录实际命令、退出码及脱敏关键输出。 [测试入口](../../../package.json)

| 改动范围 | 定向验收 |
| --- | --- |
| Durable Agent、Discord Bot、事件总线、事务与 SQLite | `node --test --test-timeout=10000 native_runtime.test.ts event_bus.test.ts durable_transactions.test.ts`。按变更核对路由、去重、恢复、审批或旧库升级 |
| Relay 入队与消费 | `node --test --test-timeout=10000 relay/relay.test.ts`。按变更核对验签、持久入队、去重、拉取或 ACK |
| Web 控制台 HTTP 与 UI | `node --test --test-timeout=10000 web/web_console.test.ts web/web_ui.test.ts`。按变更核对鉴权、只读边界、投影、SSE 与断线恢复。真实 Chrome 证据走下表对应入口 |
| 接入与运维 CLI | `node --test --test-timeout=10000 e2e_verify.test.ts`。实机只读操作见[日常巡检](playbooks/durable-agent-ops.md#日常只读巡检) |
| `prompts/*.md` | 用自造输入运行受影响的提示词，核对任务、风格和输出格式 |
| Discord 出站文案、`human_text_guard.ts` 或卡片渲染 | `node --test --test-timeout=10000 human_text_guard.test.ts durable_notice.test.ts durable_transactions.test.ts`，并按 [离线双轨评测](playbooks/human-copy-eval.md) 复测合成样本 |
| 文档与技能 | 核对 frontmatter、相对链接、标题锚点和任务路由 |

本机 dist 发布前用 `rollout --expected-sha <sha>` 核对计划，获得 E 类授权后用 `rollout --apply --expected-sha <sha>` 发布。用 `--rollback` 预览或执行回滚，用 `--deploy-root` 和 `--retain` 指定部署根和保留数。`health` 核对运行 PID 的 `runtime` 和 `deploy` 的发布 ID、SHA 及健康状态。 [发布与回滚](playbooks/durable-agent-ops.md#受控上线与服务重启)

全量检查按仓库约定执行。 [Node.js 与测试要求](../../../AGENTS.md#治理规则)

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
