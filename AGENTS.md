# 项目协作约定

本仓在 macOS Aqua 用户会话中运行原生 Durable Agent 与 Discord Bot，负责接收事件、调度和跟踪工作仓事务。`relay/` 是阿里云上的薄收件箱，`web/` 是本机只读控制台。`deploy/`、容器文件和 README 中的容器运行说明保留作为上游历史参考。

## Domain Pack

规划前读取[本仓领域包](.agents/skills/discord-bot-domain/SKILL.md)。

## 新会话阅读顺序

1. [STATUS.md](STATUS.md) 是临时交接记录。在用期间按需查阅基线、阻塞和接手步骤。停用后跳过，从相关 Issue、PR 和路线图接手。
2. 读 [路线图](docs/ROADMAP.md)，确认目标、工作项依赖与验收判据。
3. 通读 `docs/architecture/` 的 [系统架构](docs/architecture/system-architecture.md)、[控制与执行协议](docs/architecture/control-execution-protocol.md) 和 [配置约定](docs/architecture/workflow-config-schema.md)。
4. 最后查阅 [GitHub Issues](https://github.com/nantas/discord-bot/issues)，确认工作票、负责人、依赖及最新验收证据，再开始实现。

## 治理规则

- 具体工作票、拆分、分派、讨论和验收证据统一记录于 GitHub Issues。路线图记录目标与依赖，建票后在相应工作项处链接真实 Issue，仓内禁止维护本地 Issue 文件。
- `STATUS.md` 在用期间，Lead 在定范围和派发时判断任务是否会改变接手所需的基线、阻塞或接手步骤。适用的更新纳入同一个功能或修复 PR，附关联 Issue 链接。审查者在创建 PR 前按实际交付核对适用的更新。并行 PR 冲突时保留双方相关条目。交接更新随相关工作交付，无需单开状态 PR。
- 目标或依赖变化时同步更新路线图。协议、权限或架构变化先在相关 Issue 记录决策，再同步更新架构文档和受影响的验收判据。
- 通过 Worktrunk（`wt`）创建 `~/projects/worktrees/<repo>/<branch-sanitized>` 下的工作树，使用 `feat/<名称>` 或 `fix/<名称>` 分支。禁止改动主工作区中他人的未提交文件。按实现、独立审查、修复、复审顺序协作。完成本地验证与独立复审后，可推送工作分支并创建 PR 供人工审阅；门禁设在 PR 创建之后，未经明确授权禁止合并到 `main` 或向 `main` 直接推送。
- 任何 `settings*.json` 都可能含密钥，禁止代理读取或输出其内容。测试、示例和联调记录使用自造假配置。凭据、个人访问令牌、认证文件及私有 transcript 均不得写入 Git、Issue 或日志。
- 使用 Node.js 24、TypeScript 与 ESM。运行 `npm run typecheck` 和 `npm test`。新增活跃 `*.test.ts` 须加入 `package.json` 的 `scripts.test`；历史 `deploy/*.test.ts` 可登记在 `scripts.test` 或 `scripts["test:legacy-deploy"]`。SQLite schema 变更须向后兼容、迁移幂等，并补旧库升级测试。
- 提示词只在 `prompts/*.md` 更新任务、风格和格式。固定护栏变更须通过代码审查。真实环境部署、迁移及正式凭据或配置变更须经明确授权。
- 用户目标涉及将来可能重复执行的工作流时，完成任务后向用户确认是否添加 playbook，例如放在 `.agents/skills/discord-bot-domain/playbooks/`。

## 合入后本地收尾

Lead 核实任务 PR 已合入后，以刚抓取的实际合入目标（如 `origin/main`）为基准，直接按 Worktrunk `worktrunk-isolation` 的「合入后目录与分支回收」处理本次任务所属的干净本地工作树和已验证合入分支。按流程检查保留要求、关闭关联 worker、盘点并保全证据，从其他 checkout 运行 `wt-safe-remove.sh --check`，通过后用同一参数运行 `--apply`。合入授权或操作者已完成且经核实的合入即覆盖这些收尾动作。

确认 LaunchAgent 已从独立 dist 发布目录运行后，可在每次核实 PR 合入后将干净的主开发 checkout 快进到 `origin/main`。同步前先核实运行中的 LaunchAgent 已解除对该 checkout 的依赖。尚未迁移或 checkout 用途不明时，直接用抓取后的远端引用完成收尾。生产服务仅通过明确授权的 dist 发布流程更新。真实合并、部署、强制移除脏目录和删除未验证合入的分支各自沿用其明确授权门禁。 [本机发布与迁移](docs/native-runtime.md#从开发-checkout-迁移)

## 规则与执行检查

| 规则 | 执行检查 |
| --- | --- |
| 通过 `herdr_inventory.ts` 读取本机 Herdr 清单。 | `listLocalHerdrInventory` 和 `parseLocalHerdrInventory` 校验清单并排除跨机器地址。`npm run check` 检查其他源码中的直接调用和解析。 |
| 活跃 `*.test.ts` 登记在 `package.json` 的 `scripts.test`；历史 `deploy/*.test.ts` 可登记在 `scripts.test` 或 `scripts["test:legacy-deploy"]`。 | `npm run check` 同时核对两组测试命令与 Git 中的测试文件。 |
| 用当前清单判定终端状态。 | 巡检回归测试覆盖 `absent`、`unknown` 及真实终端状态，账本状态标为上次观测。 |
| Web 控制台的检查点与 Doctor 指纹跟随验证脚本同步。 | `npm run check` 逐项、有序比对 `verify-web-console` 五个旅程与 `features/*.md`，并核对 Doctor 记录的指纹文件。用户可见 UI 或投影改动同时更新夹具、地图和指纹。 |
| Web 快照的健康判据由 `web/snapshot_contract.ts` 维护。 | `npm run check` 检查 CLI 调用共享验证器。Web 和 CLI 测试使用真实 HTTP 快照与 SSE。 |
| SQLite 按数据库声明的外键依赖清退旧表。 | `resetRetiredRuntime` 依据 `PRAGMA foreign_key_list` 决定删除顺序。`w6_cutover.test.ts` 用所有表均有行的历史库验证两次打开、零外键违例及 v2 记录保留。 |
| 合并前彩排覆盖 launchd 崩溃恢复和旧库升级。 | `e2e_verify.test.ts` 模拟替换 PID 保留上次退出码，使用真实 SQLite、文件日志、HTTP 和 SSE 验证 `health`、`audit` 与 `observe`。 |
| 仓库指令及技能文档的相对链接指向现有文件。 | `npm run check` 报告来源文件、行号和失效目标。 |
| 真实 `pi` 场景逐条前台串行，非回滚发布锁定批准的 SHA。 | `npm run check` 核对 `e2e-verify.mjs` 的四个 L2 命令及目标仓、ref、模型选项，以及 L4 `--expected-sha` 入口与守卫和共享运行器的排他 PID 锁。 |
| 按改动路径执行 L1–L4 验证门禁。交付真人测试前须有命中层级的真实端到端证据。 | PR 描述记录命中的层级、实际命令、目标仓基线 SHA 和实测结果。多处改动取各项门禁的并集。 [按改动路由的验证矩阵](.agents/skills/discord-bot-domain/SKILL.md#按改动路由的验证矩阵) |
| 本地和 CI 执行同一套 Node.js 24 检查。 | [Verify 工作流](.github/workflows/verify.yml) 执行 `npm ci`、`npm run typecheck`、`npm run check` 和 `npm test`。 `npm run check` 用 `python3` 解析浏览器驱动源码。 |
| 生产入口的传递运行时依赖须声明在 `package.json` 的 `dependencies` 中，`e2e-verify.mjs` 须能在没有 `node_modules` 的归档中启动。 | 本地和 CI Verify 的 `npm run check` 检查完整运行时依赖图和 E2E CLI 的静态加载链。`npm test` 从无 `node_modules` 的 Git 归档导入 CLI，并验证发布参数守卫。 |
| 已验证合入的任务直接完成本地收尾。 [收尾入口](#合入后本地收尾) | Worktrunk verified-merge 流程及其 `scripts/wt-safe-remove.sh --check` / `--apply` 检查目标、分支 tip、工作树清洁度和证据清单。 |
| 归属为 `unknown` 时保留资源，待核实后再判断是否回收。 | 工作树占用检查拒绝不完整清单，实机审查验证脚本在终端回收无法确认时保留沙盒。人工核实资源归属。 |

## 指导思想与实战参考

- 持久身份、checkpoint、单写入者和副作用恢复。 [Durable Agent 运行时模型](repo://my-wiki/20-synthesis/design-docs/durable-agents/architecture/runtime-model.md)
- 控制面与执行面职责、反馈闭环及隔离工作区。 [Durable Agents 协作模型](repo://my-wiki/20-synthesis/design-docs/durable-agents/architecture/collaboration-model.md)
- 客户端只读观察、断线独立于执行与历史上下文。 [Durable Pi 实战](repo://my-wiki/20-synthesis/digest/讲座/IndyDevDan/near-the-loop/durable-pi.md)
- 命名 Phase、持久收据、可恢复外部调用及上下文整理。 [IndyDevDan 的 Durable Agent 模式](repo://my-wiki/20-synthesis/design-docs/durable-agents/stacks/indiedevdan-patterns.md)
- 委托编排、可观测面先行、确定性代码门禁与自主权翻转边界。 [委托编排与跨业务验证设计原则](repo://my-wiki/10-wiki/工程/委托编排与跨业务验证设计原则.md)
- Herdr Core 终端启动、`<hc from>` 信封、`hc keys` 暂扣与跨会话发现实测参考。 [Herdr Core 终端协作机制](repo://my-wiki/20-synthesis/design-docs/durable-agents/stacks/herdr-core.md)
