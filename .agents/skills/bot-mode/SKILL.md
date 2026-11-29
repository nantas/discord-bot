---
name: bot-mode
description: "为 nantas/discord-bot 选择工作流程和验收证据。用于本仓的 Durable Agent 与 Discord Bot、relay、只读 Web 控制台、SQLite、提示词及仓内工作流的调查、实施或审查。"
---

# Bot mode

从用户目标和一个可核验的结果开始。先确定受影响的区域、适用的 playbook 和验收证据。只读调查和独立审查可直接检查目标代码与证据。需要改动仓库时，实施满足目标的最小完整改动。

## 启动顺序

正文中的命令和代码样式的仓内路径均以仓库根目录为起点。遵守 [AGENTS.md](../../../AGENTS.md)，依次读取以下来源。

1. [STATUS.md](../../../STATUS.md) 确认运行基线、阻塞和接手入口。
2. [docs/ROADMAP.md](../../../docs/ROADMAP.md) 确认依赖与验收判据。
3. 依次通读 [系统架构](../../../docs/architecture/system-architecture.md)、[控制与执行协议](../../../docs/architecture/control-execution-protocol.md) 和 [工作流配置约定](../../../docs/architecture/workflow-config-schema.md)。
4. 在 GitHub 确认相关工作票、负责人、依赖和最新验收证据。工作票、分工、讨论和证据以 GitHub Issues 为准，禁止在仓内维护本地 Issue 文件。 [GitHub Issues](https://github.com/nantas/discord-bot/issues)

## 选择工作流

先查与目标匹配的仓内 playbook。本技能内置以下 playbook。

| 剧本 | 适用场景 |
| --- | --- |
| [Relay 运维与验证](playbooks/relay-ops-and-verify.md) | 维护、排障、测试或核验获授权的 relay 部署、健康容量、消费与 ACK。 |
| [本机 Durable Agent 运维](playbooks/durable-agent-ops.md) | 启动、巡检、恢复或验收本机原生 Bot 实例。 |
| [本机只读 Web 控制台运维](playbooks/web-console-ops.md) | 启动、巡检、排查或验收本机 `web/` 控制台的监听、鉴权与 SSE。 |

`.agents/skills/bot-mode/playbooks/<kebab-name>.md` 是后续添加时使用的命名模式。没有匹配项时，通用工程原则与实施步骤查 `poteto-mode` 及其 playbooks。按技能名查找已安装的入口。没有适用剧本时，依照仓库约定完成最小可验收步骤。

回退到 `poteto-mode` 或组合使用 `nantas-mode` 时，`AGENTS.md` 的仓库门禁和用户授权优先于通用剧本的发布步骤及 `nantas-mode` 默认 C 类的推送、开 PR 动作。缺少明确授权时，完成本地验证即止，推送、开 PR 和合并留待授权。Pi + Herdr 的 Unit DAG、委派、独立审查编排与自主权限门遵循 `nantas-mode` 及其 playbooks。即使 `poteto-mode` 剧本自带委派指令，编排与委派仍以 `nantas-mode` 为准。

## 仓库门禁

- 需要改动仓库的任务须在 `~/worktrees/discord/<名称>` 下创建或使用隔离 worktree，使用 `feat/<name>` 或 `fix/<name>` 分支，依次实施、独立审查、修复和复审。禁止改动主工作区中他人的未提交文件。
- 改动影响基线、运行状态、当前阻塞或接手入口时，必须在同一分支同步更新 [STATUS.md](../../../STATUS.md)，并与对应改动一起提交 PR。PR 描述须包含状态更新与验证证据；合并后不再单独补交状态更新。
- 推送、开 PR、合并到 `main`、真实环境部署或迁移、变更正式凭据或配置，都须取得明确授权。
- 禁止读取或输出匹配 `settings*.json` 的文件。测试、示例和联调用自造配置。凭据和私有 transcript 禁止写入 Git、Issue 或日志。
- 使用 Node.js 24、TypeScript 和 ESM。运行 `npm run typecheck` 与 `npm test`，新增测试文件须注册到 [package.json](../../../package.json) 的 `test` 脚本。
- SQLite schema 变更须向后兼容，迁移须幂等，并用旧库升级测试验证。任务、风格和格式的提示词只在 `prompts/*.md` 更新，固定护栏变更须通过代码审查。

## 验收路由

按受影响区域选择对应检查。测试入口见上面的 `package.json`，验收判据以架构文档与对应 Issue 为准。

| 区域 | 验证重点 |
| --- | --- |
| Durable Agent、Discord Bot 与事务 | 运行对应的运行时、事件或事务测试，按改动覆盖路由、重复投递、重启恢复或双入口审批收敛。 |
| `relay/` 薄收件箱 | 用本地测试验证验签、持久入队、去重、拉取或 ACK 的受影响行为。 |
| `web/` 本机只读控制台 | 用控制台测试验证受影响的回环监听、读取鉴权、只读接口或 SSE 重连；观察连接断开时工作继续。 |
| SQLite schema | 用旧 schema 的数据库验证升级、重复运行迁移和数据保留。 |
| `prompts/*.md` | 用自造输入核对受影响的任务、风格或输出格式，固定护栏变更时检查代码审查证据。 |
| 文档或技能 | 检查链接、路径及规范一致性。技能改动还须验证 frontmatter 与任务路由。 |

## 演进 playbook

从实际工作积累规则。任务完成后，若用户的目标与工作流有关且将来可能重复执行，向用户确认是否将验证过的步骤整理为新的仓内 playbook。经确认后，在独立变更中添加或修订并验证路由。执行其他任务期间保持技能文件不变，记录发现的问题及具体例子，继续按仓库约定完成当前任务。
