# 多仓研发控制面路线图

本路线图描述 [#128](https://github.com/nantas/discord-bot/issues/128) 定稿的目标状态，实施和验证由下列工作票跟踪。GitHub Issues 保存决策、工作票和验收证据。[系统架构](architecture/system-architecture.md)

## 当前目标

| 能力 | 验收判据 |
| --- | --- |
| 单业务账本与水位线同步 | `ControlStore` 幂等迁移 `events.sqlite3`，保留有效历史数据和外键。只追加的 `handoff_events` 单向供 `control-plane.sqlite3` 按事件逐条事务拉取，崩溃重试后零跨库双写丢失、零重复。 |
| 多频道隔离与全局运维 | 单仓绑定一个 `primary` 和多个 `topic`，另有无仓 `ops` 频道。获准操作员可免 `@bot` 直聊；仓库频道可按权限跨仓只读，写操作锁定本仓；`ops` 只读。无效配置热加载保留上次有效快照。 |
| 自然日分桶与零进程检视 | 本地时间 `04:00` 切桶，新桶带入前日脱敏摘要和未结租约。同仓跨频道 FTS5 历史检索无跨仓泄漏。查状态、查 Issue、基准分支 Git 只读和普通事件分流无需工作树及 Herdr 进程。 |
| 可休眠分步编码租约 | 每频道和子区各有一个 `coding` 槽位，`review` 和 `research` 默认共享两个独立辅助槽位。增量快照直投 `steps/step-<seq>-context.md`，从 `receipts/step-<seq>.json` 直出低噪音结构化结果卡。空闲 20 分钟回收进程转 `hibernated`，持久保留 `pi_session_id` 供校验冷唤醒；7 天后归档干净工作树，永久保留脏或领先工作树。迟到 GitHub 事件回流原频道当前活跃桶。 |
| 对象关系与 GitHub 动态 | `ObjectGraphStore` 统一展示 Work、PR 状态和 Issue 的关系。`GitHubDigestEngine` 合并评论编辑、静默期后分流、过滤空快照、在原卡刷新并按窗口交接摘要。`notification_digests` 与 `discord_deliveries` 在重启后保留消息和事件关联。 |
| Components v2 卡片与原生交互 | `discord_cards.ts` 渲染六类卡片：公开状态面板、私密分页列表与详情、人工门禁、步骤结果、GitHub 动态和发布卡。门禁卡与 Modal 展示问题、影响、建议和选项代价。新步骤或终态只禁用失效操作，保留私密分页阅读和主动展开子区的入口。休眠与关闭、移交原地更新结果卡。 |
| 独立发布与真机闭环 | 开发 checkout 与生产 dist 隔离；代码合入后，经获准 Discord `/deploy` 或合入确认卡发布，并在 `dwbonk-design` 完成多频道、分桶和休眠接续全链路验收。同机受控 rollout、回滚与真实环境操作须逐项取得 E 类授权。 |

## 执行拆分与工作项依赖

- [#128](https://github.com/nantas/discord-bot/issues/128)：总路线图与目标状态。
- [#131](https://github.com/nantas/discord-bot/issues/131)（已完成）：多频道与 `ops` 策略、免 `@` 接入，无前置依赖。
- [#132](https://github.com/nantas/discord-bot/issues/132)（已完成）：`ControlStore` 自然日分桶、FTS5、分步租约与 `handoff_events` 账本，无前置依赖，可与 #131 并行。
- [#133](https://github.com/nantas/discord-bot/issues/133)（已完成）：`HerdrExecutor` 分步回执、Node `PATH` 和 Pi `idle` 就绪门控、20 分钟休眠及凭 `pi_session_id` 冷唤醒、7 天干净归档。依赖 #132。
- [#134](https://github.com/nantas/discord-bot/issues/134)（已完成）：`ConversationMemory` 自然日 `04:00` 切桶和水位线同步、`ControlPlane` 免工作树只读、增量上下文直投、低噪音结果卡及 `vertical_e2e.test.ts`。依赖 #131、#132、#133。
- [#135](https://github.com/nantas/discord-bot/issues/135)（已完成）：Discord `/deploy` 生产发布及 `dwbonk-design` 多频道分桶休眠闭环真机验收。依赖 #134 合入 `main`。
- [#146](https://github.com/nantas/discord-bot/issues/146)（已完成，[PR #147](https://github.com/nantas/discord-bot/pull/147)）：六类 Components v2 卡片及原生交互。
- [#155](https://github.com/nantas/discord-bot/issues/155) 在 #132、#134、#146 上补全门禁决策上下文，移除 Discord Markdown 附件，提供跨重启的全文分页阅读和人类按需创建的持久子区。验收覆盖父频道策略重载、独立分桶与编码租约、门禁原卡裁决，客户端实测可与 #150 一同进行。
- [#148](https://github.com/nantas/discord-bot/issues/148)：修复执行器分步回执契约与安全恢复，无前置依赖。
- [#149](https://github.com/nantas/discord-bot/issues/149)：排查测试频道绑定与 `/reload` 生效来源，无前置依赖，可与 #148 并行。
- [#145](https://github.com/nantas/discord-bot/issues/145)：频道与仓库配置管理；架构参考 #149 的生效路径结论，L1 可并行开发。
- [#161](https://github.com/nantas/discord-bot/issues/161) 承接 #133、#134、#146 和 #148。工作树只受本地活终端影响，终端重建后凭已登记的 Pi 会话接续。人工裁决等待免除执行超时，重复日志退避。交付验收覆盖 v3 回执和旧库兼容、待办和领先提交阻止关闭、操作者二次确认与关闭审计。验证 `works.mode` 下并行审查和独立回收、`github_objects` 与 `object_links` 的跨对象展示，以及评论突发时单卡、收据和记忆过滤。[对象与投递协议](architecture/control-execution-protocol.md#github-对象关系与投递)
- [#150](https://github.com/nantas/discord-bot/issues/150)：真实客户端、派发与发布验收；依赖 #148、#149 合入并上线及逐项 E 类授权。

运行基线与验证记录见 [#128](https://github.com/nantas/discord-bot/issues/128)。

## 验收顺序

1. 在 Node.js 24 上执行 `npm run typecheck`、`npm run check` 和 `npm test`，包括生产装配、真实 SQLite 与合成外部端口的垂直测试。
2. 使用 `preflight` 确认目标仓和基线，再在获准实例逐条实测真实 Herdr Pi，记录目标 SHA、模型、工作 ID 和脱敏结果。
3. 代码合入后，获准操作员通过 Discord `/deploy` 或合入确认卡触发独立 dist 发布；同机受控 rollout 与回滚须逐项取得 E 类授权。核对发布 SHA、替换 PID、健康和账本，再完成 `dwbonk-design` 真机闭环。 [启用 Discord 自部署](native-runtime.md#启用-discord-自部署) · [验证矩阵](../.agents/skills/discord-bot-domain/SKILL.md#按改动路由的验证矩阵) · [发布与接入验收](../.agents/skills/discord-bot-domain/playbooks/e2e-onboarding-verify.md)
