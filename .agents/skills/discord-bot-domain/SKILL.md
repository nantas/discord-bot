---
name: discord-bot-domain
description: Discord Bot 多仓控制面的任务绑定、权限门禁、本机运行、Relay 运维和工作仓接入验收。
---

# Discord Bot 领域包

## Task Binding

Lead 在工作单元记录关联 Issue、分支、工作树、基线 SHA、依赖与验收证据。只读调查、独立审查及无需单独跟踪的文档整理可记录未建单原因。 [仓库协作约定](../../../AGENTS.md)

## Domain Gates

| 类别 | 操作 |
| --- | --- |
| A | 只读巡检、对账和调查。记录目标、读取方式和脱敏结果。 |
| C | 在本地验证与独立审查后推送工作分支、创建 PR。附目标分支、提交 SHA、验证与审查记录。 |
| D | 合并 PR、跨仓写入、创建或回写 Issue。记录明确授权、目标和拟写入内容。 |
| E | 真实环境部署、启停、重启、迁移、资源回收、正式凭据或配置变更、真实测试事件。记录逐项授权、目标实例、范围与结果。 |
| F | 协议、权限、架构、固定护栏或缺少权威验收依据。记录待裁定问题与证据，并按仓库约定同步裁决。 |

[治理规则](../../../AGENTS.md#治理规则) · [已合入任务的本地收尾](../../../AGENTS.md#合入后本地收尾)

## Verification

| 层级 | 执行与证据 |
| --- | --- |
| L1 本地门禁 | Node.js 24 下运行 `npm run typecheck && npm run check && npm test`。验证登记、Herdr 清单来源、生产依赖与发布入口。`vertical_e2e.test.ts` 运行生产装配和真实 SQLite，使用合成网络、进程端口。 |
| L2 真实 Pi 接入 | `e2e-verify.mjs preflight --workflow <alias> --target-repo <path> --target-ref <ref>`，然后在获准的实例上逐条用真实 Herdr Pi 派发和对账，记录目标 SHA、模型、`workId` 及脱敏结果。旧 `live-*` CLI 运行器已退役。 |
| L4 受控发布 | 非回滚发布须先运行 `rollout --expected-sha <sha>`，获得 E 类授权后以同一完整 SHA 加 `--apply`。执行 `health`、`audit --state-dir <dir>` 及带预期的 `observe --state-dir <dir> --strict`。核对新 PID、发布 SHA 和工作证据。 |

### 按改动路由的验证矩阵

| 改动范围 | 证据 |
| --- | --- |
| 所有 PR | L1。 |
| 提示词、模型工具、`PolicyProvider`、`ControlPlane`、`HerdrExecutor`、EventBus 或工作流 | L1 与受影响工作流的 L2。执行真实场景前确认目标仓基线。 |
| SQLite 迁移、健康协议和 LaunchAgent 恢复 | L1 覆盖历史库升级、真实回环健康和替换 PID。 |
| 生产发布、运维脚本的实机验证或准备交付真人测试 | 按改动完成适用的 L2 和 L4，先取得目标实例授权。 |

PR 记录命中层级、实际命令、被测目标 SHA、退出码和结果。真实场景逐条前台执行，在上一条结束后启动下一条。真人验收前应取得适用的真实端到端证据。 [接入与发版验收](playbooks/e2e-onboarding-verify.md)

## 门禁、阅读与子区验收

- [#155](https://github.com/nantas/discord-bot/issues/155) 的 L1 验收覆盖 `gates.details_json` 与 `channel_threads` 双开迁移、旧门禁哈希、结构化裁决卡及弹窗、零 Markdown 附件和跨重启私密全文分页。
- [子区与独立租约](../../../docs/architecture/control-execution-protocol.md#子区与独立租约) 只由获准人员点击原卡创建。验证父频道改绑后拒绝接入、父子对话与租约隔离、原门禁只在原频道裁决。真机检查需要测试实例授权及 Discord 创建公开子区和在子区发消息的权限。

## Playbook routing

| 任务 | 入口 |
| --- | --- |
| 运行状态、Herdr、SQLite、受控发布 | [本机 Durable Agent 运维](playbooks/durable-agent-ops.md) |
| 多频道分桶、休眠租约与历史检索 | [多频道分桶与休眠租约运维](playbooks/bucket-lease-ops.md) |
| ECS Relay、Caddy、容量和消费游标 | [Relay 运维与验证](playbooks/relay-ops-and-verify.md) |
| 新工作仓接入、发布或工作流验收 | [工作仓接入与发版验收](playbooks/e2e-onboarding-verify.md) |
| 无服务或凭据的本地离线验证 | [本地离线验证](playbooks/local-offline-verify.md) |
| Discord 消息、门禁及摘要的可读性验证 | [面向人类文案的离线评测](playbooks/human-copy-eval.md) |

## Redlines

- 测试与联调用自造数据。禁止代理读取或输出 `settings*.json`、真实凭据、令牌、会话 Cookie 和 LaunchAgent 环境值。诊断工单只提交脱敏事实。Worker 会话文件由执行器在无回执且异常退出时用于故障兜底。
- 生产 Relay 的 `GET /v1/events` 和 `POST /v1/ack` 仅由配置好的消费者调用。 [消费与游标对账](playbooks/relay-ops-and-verify.md#消费与游标对账)
