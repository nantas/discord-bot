# 控制与执行协议

由 `ControlPlane` 校验 Discord 操作者、解析频道所属仓库，再通过同一个 `ControlStore` 和 `HerdrExecutor` 发派、续发或停止工作。GitHub 入口按当前策略过滤与路由。 [系统架构](system-architecture.md) · [工作流配置](workflow-config-schema.md)

## Discord 入口

控制面模型的工作工具为 `inspect`、`start_work`、`send_work` 和 `stop_work`，同时可使用受限 GitHub 只读查询。发派、补充、停止和门禁裁决使用目标仓库的审批组。发派还须符合频道绑定。未绑定审批组的仓库须先配置工作流。GitHub 评论以标有来源的 JSON 文本交给 Worker，未归属的 `agent` 事件由只读身份在独立分流对话中处理。

| 命令 | 行为 |
| --- | --- |
| `/status`、`/works [all]`、`/gates`、`/frictions` | 查询策略、工作、待裁决门禁及运行摩擦。 |
| `/reload`、`/repos` | 热加载有效配置或管理仓库注册表。 |
| `!start <目标>`、`!send <workId> <说明>`、`!stop <workId> [handoff]` | 通过已绑定频道发派、补充或停止。 |
| `/gate <gateId> <选项> [说明]` | 按卡片所列选项提交裁决，也可使用卡片按钮。 |
| `/deploy` | 预检并确认独立发布，仅在实例启用时注册。 |

## 隔离启动与回执

执行器只在受信根下的专用非基线分支启动原生 Pi。Bot 在启动前保存 `workId`、工作树、终端启动意图和固定会话路径。以字符串保存和传递工作 ID。首次清单不可用时保留待启动工作，巡检在清单恢复后重试。启动、跟进、恢复及停止都检查完整本机清单、确定性工作名和可用的工作目录。归属无法核实时保留资源并记录摩擦。

每项工作的 `stateDir/works/<workId>/task.md` 写明目标、工作树和回执路径。Worker 在同目录写临时文件，完成后原子改名为 `receipt.json`。下例展示一个等待人工裁决的回执。

```json
{
  "version": 1,
  "workId": "w_0123456789ab",
  "status": "blocked",
  "summary": "已准备变更，等待选择兼容策略。",
  "artifacts": ["docs/compatibility.md"],
  "gate": {
    "kind": "approval",
    "title": "是否继续使用兼容策略",
    "payload": "保留旧格式读取并新增新格式验证。",
    "options": ["Approve", "Reject"]
  },
  "updatedAt": "2026-06-02T12:00:00.000Z"
}
```

`version`、`workId`、`status` 和 `summary` 必填。`status` 允许 `completed`、`blocked` 或 `failed`。`blocked` 使用 `gate` 字段，字段缺失或无效时执行器生成诊断门禁。`artifacts` 和 `updatedAt` 可选。摘要及证据使用可共享内容，回执禁止含凭据。`task.md` 由 Bot 写入，Worker 在收到裁决回送后可写新的回执。

## 裁决与终态

1. 收到 `blocked` 回执后，执行器把载荷和选项脱敏写入 `gates`。校验哈希涵盖选项顺序。工作转为 `blocked` 后发送 Discord 卡片并写入 `[控制面观察]`。
2. 有权人使用卡片列出的选项或序号裁决。纯文本选项只有完整标签命中肯定词表才会批准。自定义标签可以用 `{"label": "采用备选方案", "decision": "approved"}` 声明裁决语义。账本在同一事务保存裁决与待回送意图。`hc send` 确认成功后，执行器按文件指纹消费旧回执，工作恢复 `running`。巡检重试未确认回送，回送文本保留同一个门禁 ID。Worker 原子替换回执文件后，新回执继续等待处理。如果巡检先发现了指纹不同的新回执，会消费旧裁决并处理新回执。
3. `completed` 回执写入 `done`，`failed` 回执写入 `failed`。摘要经过脱敏后发回原频道并写入其对话。终态退出活跃轮询，旧事件和重复启动请求无法将其重开。
4. 终端已结束，或完整清单确认终端缺席且无回执时，工作记为 `failed` 并写 `herdr_dead`。可用的 `session.jsonl` 仅用于提取脱敏诊断。清单未知时保留当前工作供下一轮核对。
5. `stopped` 先提交终态，再尝试回收确认由 Bot 创建的终端和工作树。`handed_off` 写 `forced_handoff`，保留终端及工作树，由人工接管。

## 发布确认

自身仓库的合入事件符合操作者白名单且部署预检通过时，Bot 可提供与 `/deploy` 共用的确认入口。确认锁定完整目标 SHA、发布配置和有效期。预检、发卡、合入者校验和旧卡确认均读取实时审批组及频道授权。独立 Deployer LaunchAgent 调用 `rollout --apply --expected-sha <sha>` 并验证实际发布，Bot 将结果发回原频道。 [启用 Discord 自部署](../native-runtime.md#启用-discord-自部署)
