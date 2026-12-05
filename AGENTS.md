# 项目协作约定

本仓在 macOS Aqua 用户会话中运行原生 Durable Agent 与 Discord Bot，负责接收事件、调度和跟踪工作仓事务。`relay/` 是阿里云上的薄收件箱，`web/` 是本机只读控制台。`deploy/`、容器文件和 README 中的容器运行说明保留作为上游历史参考。

## Domain Pack

规划前读取[本仓领域包](.agents/skills/discord-bot-domain/SKILL.md)。

## 新会话必读顺序

1. 先读 [STATUS.md](STATUS.md)，确认当前基线、阻塞和接手入口。
2. 再读 [路线图](docs/ROADMAP.md)，确认目标、工作项依赖与验收判据。
3. 通读 `docs/architecture/` 的 [系统架构](docs/architecture/system-architecture.md)、[控制与执行协议](docs/architecture/control-execution-protocol.md) 和 [配置约定](docs/architecture/workflow-config-schema.md)。
4. 最后查阅 [GitHub Issues](https://github.com/nantas/discord-bot/issues)，确认工作票、负责人、依赖及最新验收证据，再开始实现。

## 治理规则

- 具体工作票、拆分、分派、讨论和验收证据统一记录于 GitHub Issues。路线图记录目标与依赖，建票后在相应工作项处链接真实 Issue，仓内禁止维护本地 Issue 文件。
- 基线、运行状态、当前阻塞或接手步骤变化时更新 `STATUS.md`，链接关联 Issue。目标或依赖变化时同步更新路线图。协议、权限或架构变化先在相关 Issue 记录决策，再同步更新架构文档和受影响的验收判据。
- 通过 Worktrunk（`wt`）创建 `~/projects/worktrees/<repo>/<branch-sanitized>` 下的工作树，使用 `feat/<名称>` 或 `fix/<名称>` 分支。禁止改动主工作区中他人的未提交文件。按实现、独立审查、修复、复审顺序协作。完成本地验证与独立复审后，可推送工作分支并创建 PR 供人工审阅；门禁设在 PR 创建之后，未经明确授权禁止合并到 `main` 或向 `main` 直接推送。
- 任何 `settings*.json` 都可能含密钥，禁止代理读取或输出其内容。测试、示例和联调记录使用自造假配置。凭据、个人访问令牌、认证文件及私有 transcript 均不得写入 Git、Issue 或日志。
- 使用 Node.js 24、TypeScript 与 ESM。运行 `npm run typecheck` 和 `npm test`。新增测试文件须加入 `package.json` 的 `test` 脚本。SQLite schema 变更须向后兼容、迁移幂等，并补旧库升级测试。
- 提示词只在 `prompts/*.md` 更新任务、风格和格式。固定护栏变更须通过代码审查。真实环境部署、迁移及正式凭据或配置变更须经明确授权。
- 用户目标涉及将来可能重复执行的工作流时，完成任务后向用户确认是否添加 playbook，例如放在 `.agents/skills/discord-bot-domain/playbooks/`。

## 指导思想与实战参考

- 持久身份、checkpoint、单写入者和副作用恢复。 [Durable Agent 运行时模型](repo://my-wiki/20-synthesis/design-docs/durable-agents/architecture/runtime-model.md)
- 控制面与执行面职责、反馈闭环及隔离工作区。 [Durable Agents 协作模型](repo://my-wiki/20-synthesis/design-docs/durable-agents/architecture/collaboration-model.md)
- 客户端只读观察、断线独立于执行与历史上下文。 [Durable Pi 实战](repo://my-wiki/20-synthesis/digest/讲座/IndyDevDan/near-the-loop/durable-pi.md)
- 命名 Phase、持久收据、可恢复外部调用及上下文整理。 [IndyDevDan 的 Durable Agent 模式](repo://my-wiki/20-synthesis/design-docs/durable-agents/stacks/indiedevdan-patterns.md)
- 委托编排、可观测面先行、确定性代码门禁与自主权翻转边界。 [委托编排与跨业务验证设计原则](repo://my-wiki/10-wiki/工程/委托编排与跨业务验证设计原则.md)
- Herdr Core 终端启动、`<hc from>` 信封、`hc keys` 暂扣与跨会话发现实测参考。 [Herdr Core 终端协作机制](repo://my-wiki/20-synthesis/design-docs/durable-agents/stacks/herdr-core.md)
