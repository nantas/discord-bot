---
name: discord-bot-domain
description: 为宿主（如 $nantas-mode）提供 Discord Bot 仓库的领域约定，覆盖 Durable Agent、Discord Bot、relay、本机只读 Web 控制台、SQLite、提示词和仓库运维。
---

# Discord Bot 领域包

`nantas/discord-bot` 在 macOS Aqua 登录会话中运行原生 Durable Agent 与 Discord Bot，接收事件、调度并跟踪工作仓事务。`relay/` 是阿里云 ECS 上的薄收件箱，`web/` 是本机只读控制台。`deploy/`、容器文件和容器运行说明供查阅上游历史。

按顺序读取仓库约定、状态、路线图、三份架构文档，再到 GitHub 核对工作票、负责人、依赖和验收证据。 [AGENTS.md](../../../AGENTS.md) · [STATUS.md](../../../STATUS.md) · [路线图](../../../docs/ROADMAP.md) · [系统架构](../../../docs/architecture/system-architecture.md) · [控制与执行协议](../../../docs/architecture/control-execution-protocol.md) · [配置约定](../../../docs/architecture/workflow-config-schema.md) · [GitHub Issues](https://github.com/nantas/discord-bot/issues)

## Task Binding

- GitHub Issues 是工作票、分工、讨论和验收证据的唯一任务系统。功能开发、缺陷修复、运维验收和协议、权限或架构变更须绑定相关 Issue。复用已有 Issue，缺少时获准后建单，并在路线图对应工作项链接真实 Issue。只读调查、独立审查和无需单独跟踪的仓内文档整理可标为 `未建单`。仓内禁止维护本地 Issue 文件。
- Lead 用 `gh issue list --repo nantas/discord-bot --state open --limit 20` 查看开放工单，用 `gh issue list --repo nantas/discord-bot --state open --search "<关键词>"` 搜索可复用工单，再用 `gh issue view <N> --repo nantas/discord-bot --comments` 核对范围、负责人、依赖及验收判据。缺少可复用工单时，获明确授权后运行 `gh issue create --repo nantas/discord-bot --title "<标题>" --body-file "<脱敏草稿路径>"`。就绪时记录 Issue 编号与核对结果，或记录免绑定理由。
- Lead 在目标仓用 `git status -sb` 和 `git worktree list` 确认分支、工作树归属和工作区状态。写入在通过 Worktrunk（`wt`）创建的 `~/projects/worktrees/<repo>/<branch-sanitized>` 隔离工作树中进行，使用 `feat/<名称>` 或 `fix/<名称>` 分支。
- 写入任务的 D7 `Scope` 带 `Task Anchor`，记录 Issue 编号或 `未建单`、分支与工作树路径、基线 SHA、权威文档路径和就绪证据。基线、运行状态、阻塞或接手入口变化时，在同一分支同步 `STATUS.md`，有关联 Issue 则附链接。创建 PR 时，状态更新纳入同一 PR，描述中写明状态更新和验证证据。目标或依赖变化时同步路线图。

## Domain Gates

| 触发 | 裁定或审批人 | 证据与动作 |
| --- | --- | --- |
| 合并 PR 到 `main` | 有权人审阅 PR 后明确授权，记入 `D-Gate Queue` | 完成本地验证与独立复审后，可推送个人 `feat/` 或 `fix/` 分支并创建 PR 供人工审阅（遵循宿主 C 类许可）；门禁设在 PR 创建之后。PR 描述附目标分支、提交 SHA、验证与审查记录。未经明确授权，禁止合并到 `main` 或直接向 `main` 推送。 |
| 真实环境部署、启动、停止、重启、迁移、正式凭据或配置变更、触发真实测试事件 | 有权人逐项明确授权，E 类 | 记录授权依据、目标实例、操作范围、预期结果与脱敏验证证据。授权后执行批准范围内的操作。 |
| 跨仓写入、创建 GitHub Issue，或将证据与决策写入 GitHub Issues | 有权人明确授权，记入 `D-Gate Queue` | 记录授权依据、目标仓或 Issue、拟写内容和脱敏证据。未获授权时在本地交付脱敏草稿。 |
| 协议、权限、架构或固定护栏变更，或缺少权威验收判据 | 有权人裁定，记入 `F-Arbitration` | 提交待裁定项及现有证据。先在相关 Issue 记录协议、权限或架构决定，再同步架构文档和受影响的验收判据。Issue 写入仍须授权。固定护栏变更须有代码审查证据。 |

核实任务 PR 已合入后，按仓库收尾入口处理本地资源。 [合入后本地收尾](../../../AGENTS.md#合入后本地收尾)

## Verification

验收判据来自上列架构文档和关联 Issue。记录实际命令、退出码和脱敏关键输出。 [测试入口](../../../package.json)

| 适用范围 | 执行目录 | 命令 | 预期结果与证据 |
| --- | --- | --- | --- |
| TypeScript 和全量测试 | 仓库根目录 | `npm run typecheck && npm test` | 使用 Node.js 24。退出 0，记录测试结果。新增测试文件须注册到 `package.json` 的 `test` 脚本。 |
| Durable Agent、Discord Bot、事件总线与事务 | 仓库根目录 | `node --test --test-timeout=10000 native_runtime.test.ts event_bus.test.ts durable_transactions.test.ts` | 退出 0。按变更核对路由、重复投递、重启恢复或双入口审批收敛。 |
| `relay/` 薄收件箱 | 仓库根目录 | `node --test --test-timeout=10000 relay/relay.test.ts` | 退出 0。按变更核对验签、持久入队、去重、拉取或 ACK。 |
| `web/` 控制台 HTTP 和 UI | 仓库根目录 | `node --test --test-timeout=10000 web/web_console.test.ts web/web_ui.test.ts` | 退出 0。按变更核对回环监听、读取鉴权、只读接口、SSE 重连及观察端断开后工作继续。 |
| `web/` 控制台真实 Chrome | 仓库根目录 | `.agents/skills/verify-web-console/scripts/verify-web-console launch && .agents/skills/verify-web-console/scripts/verify-web-console doctor && .agents/skills/verify-web-console/scripts/verify-web-console drive --feature all && .agents/skills/verify-web-console/scripts/verify-web-console cleanup` | 用一次性数据在无头 Chrome 验证。记录 `healthy`、退出码和 `report.json` 路径。链中途失败时单独执行 Cleanup。 [浏览器验收](../verify-web-console/SKILL.md) |
| 新工作仓接入与发版端到端验收 | 仓库根目录 | `node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs preflight --workflow <alias>`，再运行 `isolated --workflow <alias>` | 退出 0，记录远端协议 SHA、隔离验证结果及清理确认。生产巡检和证据归档见接入剧本。 [CLI 助手](scripts/e2e-verify.mjs) |
| SQLite schema 和迁移 | 仓库根目录 | 按变更运行对应定向测试，再运行 `npm test`。 | 退出 0。旧库升级保留数据，重复迁移结果一致。 |
| `prompts/*.md` | 仓库根目录 | 用自造输入运行受影响的提示词。 | 核对任务、风格和输出格式。固定护栏改动附代码审查证据。 |
| 文档、技能和领域包 | 仓库根目录 | 检查相对链接、frontmatter 和任务路由。运行 `git ls-files -- ':(glob)**/worker.md'` 与 `git grep -n -E -e 'hc_[[:alnum:]_]+' -e 'worker\.md' -- .agents/skills/discord-bot-domain/playbooks`。 | 相对链接均有效，入口可按任务选中流程。前一个 Git 命令退出 0 且输出为空，后一个退出 1 且无匹配。 |

## Domain Playbooks & Redlines

| 任务信号 | 流程 |
| --- | --- |
| relay 部署、健康与容量、消费或 ACK 对账 | [Relay 运维与验证](playbooks/relay-ops-and-verify.md) |
| 发版上线或新工作仓接入的端到端验收 | [工作仓接入与发版验收](playbooks/e2e-onboarding-verify.md) |
| 本机 Bot 启动、巡检、恢复或事务验收 | [本机 Durable Agent 运维](playbooks/durable-agent-ops.md) |
| 本机只读控制台的监听、读取鉴权或 SSE | [本机只读 Web 控制台运维](playbooks/web-console-ops.md) |
| 控制台 UI、无障碍、响应式布局、SSE 或读取 API 的真实 Chrome 证据 | [verify-web-console](../verify-web-console/SKILL.md) |

执行其他任务时保持技能文件不变，只记录 playbook 的问题和具体例子。任务完成并经用户确认后，在独立变更中将可重复且已验证的业务步骤整理为新增或修订的 `.agents/skills/discord-bot-domain/playbooks/<kebab-name>.md`，并验证入口路由。

1. 禁止读取或输出 `settings*.json`、真实凭据、会话 Cookie 和私有 transcript。测试、示例与联调用自造配置。Git、Issue 和日志只记录脱敏证据。
2. 完成本地验证与独立复审后可推送个人分支并创建 PR 供人工审阅；未经有权人明确授权，禁止合并到 `main` 或直接向 `main` 推送。
3. 真实环境部署、启停、重启、迁移、正式凭据或配置变更及触发真实测试事件须经有权人明确授权。
4. 只在 `feat/` 或 `fix/` 分支的隔离工作树写入。禁止改动主工作区中他人的未提交文件。
5. 诊断客户端禁止对生产 relay 发出 `GET /v1/events` 或 `POST /v1/ack`。两条接口可能推进持久游标，导致 Bot 遇到 `410 cursor_expired` 并漏收事件。
6. 基线、运行状态、阻塞或接手入口变化时，在同一分支同步 `STATUS.md`。禁止维护本地 Issue 文件。
7. 使用 Node.js 24、TypeScript 与 ESM。新增测试文件注册到 `package.json` 的 `test` 脚本。禁止放宽检查来通过验收。
8. SQLite 迁移须向后兼容、幂等，并补旧库升级测试。获准迁移真实旧库后，先停旧进程，再用 SQLite `.backup` 取得一致副本。
9. 任务、风格和格式的提示词只在 `prompts/*.md` 修改。固定护栏变更须通过代码审查。
