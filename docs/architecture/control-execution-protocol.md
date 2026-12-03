# 控制面与执行面通信协议 v1

控制面负责收件、路由、授权记录、事务跟踪与恢复。`EXEC`、`CONSULT`、`REVIEW` 统一通过仓库配置的入口 Skill 启动。工作仓按冻结的路由证据与事务描述选择 playbook、执行自己的门禁并回报证据。`NOTIFY` 由控制面发送状态消息，`SILENT` 仅记内部路由收据。旧 CI-1 至 CI-6、外环 Stage A/B 和 Lead-Outbox 文本信箱退出目标流程。 [配置约定](workflow-config-schema.md) · [控制面与执行面协作](repo://my-wiki/20-synthesis/design-docs/durable-agents/architecture/collaboration-model.md) · [委托编排与跨业务验证设计原则](repo://my-wiki/10-wiki/工程/委托编排与跨业务验证设计原则.md)

## Dispatch Envelope v1

控制面在派发前保存信封，以短期事务能力凭据启动配置指定的受信入口。事件原文、仓库内容和人类评论均作为数据。工作目录、Skill 和可用角色来自校验后的本地配置，事件无法覆盖它们。身份和授权以本机持久记录及 GitHub 回读为准。信封无凭据，回调身份通过受控进程环境交付。

以下为 JSON Schema Draft 2020-12。`deliveryId` 是来源指针的标识，`eventKey` 是语义去重键，`requestId` 是本次逻辑投递的幂等键。`headSha` 为派发所依据的已确认 PR head。角色校验和工作区检查仍由执行端执行。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["version", "transactionId", "requestId", "repository", "object", "action", "role", "description", "route", "event", "authorization"],
  "properties": {
    "version": {"const": 1},
    "transactionId": {"type": "string", "minLength": 1},
    "requestId": {"type": "string", "minLength": 1},
    "repository": {"type": "string", "pattern": "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},
    "object": {
      "type": "object",
      "additionalProperties": false,
      "required": ["kind", "number"],
      "properties": {
        "kind": {"enum": ["issue", "pull_request"]},
        "number": {"type": "integer", "minimum": 1},
        "headSha": {"type": "string", "pattern": "^[0-9a-f]{40}$"}
      },
      "if": {"properties": {"kind": {"const": "pull_request"}}},
      "then": {"required": ["headSha"]},
      "else": {"not": {"required": ["headSha"]}}
    },
    "action": {"enum": ["EXEC", "CONSULT", "REVIEW"]},
    "role": {"enum": ["execution", "review"]},
    "description": {"type": "string", "minLength": 1},
    "route": {
      "type": "object",
      "additionalProperties": false,
      "required": ["configRevision"],
      "properties": {
        "configRevision": {"type": "string", "minLength": 1},
        "matchKind": {"enum": ["matrix", "fallback"]},
        "issueType": {"type": ["string", "null"]},
        "issueStage": {"type": "string", "minLength": 1},
        "fallbackReason": {"enum": ["missing_type", "conflicting_type", "unknown_type", "unknown_stage"]}
      }
    },
    "event": {
      "type": "object",
      "additionalProperties": false,
      "required": ["deliveryId", "eventKey", "name", "action"],
      "properties": {
        "deliveryId": {"type": "string", "minLength": 1},
        "eventKey": {"type": "string", "minLength": 1},
        "name": {"type": "string", "minLength": 1},
        "action": {"type": "string", "minLength": 1}
      }
    },
    "authorization": {
      "type": "object",
      "additionalProperties": false,
      "required": ["source", "evidenceRef"],
      "properties": {
        "source": {"enum": ["repository-policy", "approval"]},
        "evidenceRef": {"type": "string", "minLength": 1}
      }
    }
  },
  "allOf": [
    {
      "if": {"properties": {"action": {"const": "REVIEW"}}},
      "then": {"properties": {"role": {"const": "review"}, "object": {"properties": {"kind": {"const": "pull_request"}}}}},
      "else": {"properties": {"role": {"const": "execution"}}}
    },
    {
      "if": {"properties": {"object": {"properties": {"kind": {"const": "issue"}}}}},
      "then": {
        "properties": {
          "route": {
            "required": ["matchKind", "issueType", "issueStage"],
            "oneOf": [
              {
                "properties": {"matchKind": {"const": "matrix"}, "issueType": {"type": "string", "minLength": 1}},
                "not": {"required": ["fallbackReason"]}
              },
              {
                "properties": {"matchKind": {"const": "fallback"}, "issueType": {"type": "null"}},
                "required": ["fallbackReason"]
              }
            ]
          }
        }
      },
      "else": {
        "properties": {
          "route": {"not": {"anyOf": [{"required": ["matchKind"]}, {"required": ["issueType"]}, {"required": ["issueStage"]}, {"required": ["fallbackReason"]}]}}
        }
      }
    }
  ]
}
```

首次派发固化 `route.configRevision`（单仓配置内容摘要）与 `description`。Issue 的 `route.issueStage` 记录实际选用的配置列。`matchKind: "matrix"` 记录命中行的非空 `issueType`，省略 `fallbackReason`。`matchKind: "fallback"` 则写 `issueType: null`，并用 `fallbackReason` 固化缺失主标签、冲突主标签、未知主标签或未知阶段。动作须与冻结配置的所选单元一致。PR 路由只记录配置摘要。重试复用同一信封。实时标签、状态及冻结范围变化用于复核资格。原依据失效时暂停并升级，新工作须重新授权和派发，已选剧本保持绑定。

`repository-policy` 的证据指向配置版本与已回源事实，可授权既定范围内的只读核查或独立审查。Issue 的 `EXEC` 只选定写路径。实际写入前执行端独立回源核验 Issue 仍为 `open`、执行阶段合法、冻结范围完整，以及存在有权人对该 Issue 与范围的 Discord 或 GitHub 批准收据。首次领工还须核对 `ready` 和审批绑定的冻结范围版本。证据缺失、失效、关单或开闭与字段冲突均阻断写入并等待或升级。需要补批时使用 `escalate`，持久记录 `approval` 证据后从原事务继续。`CONSULT` 只读，不修改工作树、Issue 或 PR，由控制面呈现分析结果。`REVIEW` 可用审查身份发布绑定审查 SHA 的原生 review。

## 本机回调

本机回调 HTTP 独立监听 `127.0.0.1`，默认端口 `5433`。JSON 请求携带 `transactionId`、稳定 `requestId`、`role`、`sessionId` 与 `generation`，并使用 `Authorization: Bearer …`。控制面核对当前绑定和端点权限，能力令牌只以摘要保存。经授权重送同一请求和载荷时返回原持久收据，载荷冲突返回 409。回调来源须是原会话，或持有显式对账接管授权的恢复会话。工作进程通过 `DURABLE_CALLBACK_URL`、`DURABLE_CALLBACK_TOKEN`、`DURABLE_TRANSACTION_ID`、`DURABLE_ROLE`、`DURABLE_SESSION_ID` 和 `DURABLE_GENERATION` 取得回调地址和绑定。凭据不进入命令参数、信封或日志。

| POST 端点 | 入参与约束 | 持久结果 |
| --- | --- | --- |
| `/v1/callbacks/subscriptions` | `operation=register` 提供 `eventActions`，可明确指定由事务覆盖的 `object`。执行会话可登记 GitHub 时间线证实与其 Issue 关联的同仓 PR。`operation=unregister` 提供自己的 `subscriptionId`、`reason` 与 `evidenceRef`。 | 登记订阅及激活序号，或冻结匹配窗口并返回撤销收据。 |
| `/v1/callbacks/phase` | `version`、`phase`、`status`、`summary`，可带 `checkpoint`、`heartbeat`、`effect` 和已持久接收的 `approvalRequestId`。审查会话可单独提交 `review`，含 `operation`（`claim`、`begin` 或 `receipt`）、PR `number`、`headSha`，确认时带 `reviewId`。 | 比较当前版本后更新事务与台账，或访问按仓 ID、PR 与 SHA 共享的审查登记。终结前须处理待确认的副作用及审批。 |
| `/v1/callbacks/deliveries/ack` | `deliveryId`、`eventKey` 及原投递 `deliveryRequestId` 均须匹配发往该角色、会话与代际的投递。主会话可单独提供 `approvalRequestId` 确认审批决定或撤销通知，包括等待另一项审批期间。 | 仅确认指定投递并返回接收收据。 |
| `/v1/callbacks/approvals` | `question` 和 `scope`。`work` 适用于事务工作范围，`pr-review` 允许正式 GitHub review 参与当前 PR 决定。 | 返回持久 `approvalId` 和版本。 |
| `/v1/callbacks/heartbeat` | 当前事务、角色、会话与代际。 | 运行中的事务续租并返回 `200`，响应为 `{ leaseUntil, version, phase, status }`。 |

事务进入 `completed` 后，鉴权通过且 `requestId` 没有历史收据的心跳返回 `200`，响应为 `{ leaseUntil: null, version, phase, status: "completed" }`。该请求不续租、不写入 `callback_receipts`，也不更新小时 Bucket。已有收据的 `requestId` 仍按原规则重放，载荷冲突返回 `409 callback_request_conflict`。`waiting-human` 的新心跳返回 `409 transaction_not_running`，但已有退出收据的主 runner 仍适用原宽限规则。`handoff` 撤销的旧代能力返回 `401 invalid_capability`。在 `completed` 或 `waiting-human` 状态，鉴权通过的新写入回调返回 `409 transaction_not_running`。

命名 Phase 以可恢复边界为准，例如「回源」「实施」「独立审查」「等待审批」「返工」「收尾」。状态与 Phase 和证据同时提交。Web 与 Discord 在提交后读取。网络故障时，工作仓保留未确认回调的请求 ID 并重送原载荷。

## 订阅与投递

1. 顺序消费本机已持久记录的全部收件箱指针，按 Delivery 去重后，规范化仓、对象、事件和 action，检查受信仓。优先匹配工作仓通过 `subscribe` 持久注册的活跃订阅。启动、Issue 与 PR 关联、配置路由或旧锚点本身均不会创建订阅。
2. 命中后在本地事务固化匹配结果和待投递记录，按匹配事务去重，使用 `hc send` 等适配器直投已注册的会话。每个事务只处理同一语义事件一次。工作端持久接收后单独调用 `ack-delivery`。接收回执丢失时按原投递请求 ID 查询或重送，由工作端返回原接收结果。该路径及恢复全程无外环 LLM 回合，禁止改走新事件路由。 [Herdr Core 终端协作机制](repo://my-wiki/20-synthesis/design-docs/durable-agents/stacks/herdr-core.md)
3. 未命中的新事件由已注册仓配置确定性路由。Issue 读取当前 type 与 stage。属于 PR 的事件归一为 PR 目标，所有未订阅的新 PR 走 `REVIEW`，包括人类、Bot 与 draft。PR 处于关闭态时仍进入审查入口核对生命周期并回执，原生 review 只对可审查的当前 head 提交。未订阅派发与工作仓自循环共用按规范仓 ID、PR 编号及 head SHA 唯一的持久审查登记。竞争方原子认领，复用原运行和原生 review 收据。结果未知时按固定 SHA、审查身份及稳定审查键对账后才续跑，跨事务只发布一次。重开或 head 变化经回源区分。非事务事件无需创建模型回合。
4. 首次分派后，工作仓在执行外部副作用之前订阅已有对象。受信控制面可用 `DurableRuntime.bindReviewSession` 在 Issue 事务旁绑定已验证归属的 PR 审查会话，向该会话单独交付能力。审查会话先 `claim`，取得 `begin` 的 `publish` 许可后按当前 SHA 发布，正文带 `<!-- durable-review:<reviewKey> -->`。重试先查该标识和审查身份。提交 `receipt` 时控制面回读审查 ID、身份、SHA 和标识。新建 PR 一经获得编号立即订阅，随后按激活序号对账本地收件与 GitHub 当前状态，补齐创建和注册之间的空窗。补齐仅向已显式注册者投递，复用同一去重键。已订阅 PR 的工作仓对首个 head 自主发起独立审查，按仓、PR 与 SHA 同可能已开始的审查对账。执行角色与审查角色可以同时存在于同一事务，回调关联各自会话。规则明确事件所有者，每次变更只由持有事务锁的角色推进。
5. 使用 GitHub 评论和 review 的不变 ID，PR head 与状态或关闭轮次，Issue 的已回源变更或有效路由状态转换构成语义键。晚到旧状态不覆盖更新事实。`pull_request.closed` 指针必须持久保留签名载荷原有的 `closed_at` 与 `merged`，连同 PR 身份绑定原关闭轮次。派发或收尾时回源比较当前状态与元组，只有当前关闭态与原轮次一致才可推进。PR 已重开或后来再次关闭时，旧轮次只记过期收据，即使这是其 Delivery 首次到达。晚到重投以已决记录吸收。新重开与历史订阅有明确代际，退订和完结后的合法新事件按配置重新路由。

## Discord 与 GitHub 审批

审批绑定事务、请求范围、对象或 head、审批组和版本。Discord 消息提供原生 Approve/Reject 按钮，`customId` 包含审批 ID 与版本，决定生效或依据失效后禁用按钮。可通过 `@bot approve <approvalId>` 或 `@bot reject <approvalId> [reason]` 回复。两个 Discord 入口均核对配置服务器和 `approverGroup.discordUserIds`。

GitHub 原生动作经 Webhook、`relay/` 和 EventBus 进入本机。正式 PR review 对 `pr-review` 范围表达批准或拒绝，控制面回读 review ID、当前 SHA、提交时间、`githubUserIds` 和人类身份。PR 合并、关闭以及 Issue Stage 或生命周期变化用于收敛已失效的审批依据。GitHub 评论继续按订阅规则投递，正文没有审批指令语义。审批回读与订阅直投独立推进。

为兜底 Webhook 偶发超时丢投递，控制面对待决审批按所属仓库的 `reconcileSeconds` 周期回读实时对象与生命周期。对象消失、关闭、合并或冻结依据变化时原子记录失效，已合并 PR 记为 `pr_merged`。`pr-review` 范围在对象仍开放且非 draft 时分页回读当前 `headSha` 的有权人类正式 review，按 `(submittedAt, reviewId)` 升序逐条复核，使用与 Webhook 相同的证据。轮询仅在事务仍为 `waiting-approval`、审批无收据且未失效、审批版本及审批和事务代际均与本轮快照一致时原子写入。任一条件失效后，本轮在远端读取返回时立即停止，不再读取后续候选，也不追加 `duplicate` 或 `conflict` 审计。实际迟到的 GitHub Webhook 仍按下述实时答复规则处理和审计。

两个入口在同一事务中对同一 `approvalId` 比较待决状态及版本后写入批准或拒绝，保存渠道、原始证据和已校验主体。第一个有效决定生效，重复同结论返回原收据，冲突返回已生效结果并留审计记录。审批没有固定到期时间或定时催办。收到任何授权答复时回读活跃事务和当前 GitHub 对象，核验 SHA、生命周期轮次、Stage 及冻结范围。绑定依据变化后须取得新审批。审批消费收据、业务状态推进和后续投递意图一次持久提交。若决定已提交而推进前崩溃，重启重读未消费决定并推进原事务一次。每次发送未确认的审批决定前，控制面复核当前代际、授权主体、实时对象和 GitHub review 状态。GitHub 撤销 review 或对象变化时保留原决定收据，以另一稳定请求 ID 发送 `approval-invalidation`，由 `supersedesRequestId` 指向原投递。工作仓持久接收后使用 Phase 回调确认。审批不授予工作仓执行合并、直推 `main`/`dev` 或打 tag 的能力。

## 单事务串行与故障恢复

- 每个事务有持久队列和一个带租约、心跳、`generation` 的锁。持锁应用回调时，再核验排队记录的来源角色、已认证的会话代际、当前绑定和操作权限。旧代待应用记录隔离留审计，由受信恢复方逐项显式对账后才可继承。未经对账的旧进度不能覆盖当前 Phase，接收确认不能跨角色。外部写入前核对代际、身份和对象状态。不同事务使用独立受信 worktree。
- 订阅命中后按本机运行记录、会话探测和 checkpoint 判定去向。临时离线保留绑定并退避。确认原终端退出时，新建 `hc` 终端，优先以 `pi --session <id>` 续接原 Pi session，保留事务、代际和请求 ID。原 session 丢失时，以冻结信封、Issue 或 PR 链接和已提交 checkpoint 启动新 Pi session，在同一 SQLite 事务内递增 `generation`、撤销旧能力并更新会话、订阅和未确认投递绑定。`hc` 连接不可用时立即停止恢复并向 Discord 报告阻塞。
- 缺少可用 checkpoint、旧 runner 状态不明或无法安全接管时，保留事件与原匹配，显示「等待恢复」。本机操作者通过回调监听端口的 `POST /v1/operator/transactions/retry` 提交 `transactionId`、当前 `generation`、`version` 和 `evidence`。配置 `web.operatorSecretRef` 后，该端点接受其对应的 Bearer 凭据。操作员凭据必须与 `web.secretRef` 对应的只读 viewer 凭据不同。请求可带 `reconciled` JSON 对象，键为当前事务未结算的副作用 `key`，值为核实收据字符串。键和值均须包含非空白字符且不得含 NUL，长度上限分别为 256 和 8,000 个 UTF-16 代码单元，不符合时返回 `400 invalid_callback`。此映射只接受 `work` 和 `runner-launch` 类型的副作用。任何一项校验失败时整批回滚。审计记录保留操作身份、原阻塞状态及已对账收据。审查发布结果未知时，先按配置 App、仓、PR、SHA 和标识查询 GitHub。已发布则落盘实际 review ID，确认未发布且旧发布会话已停止才释放认领。等待审批的会话保留租约和投递绑定，审批决议在重新取得执行并发名额后推进。
- 调用 `hc`、GitHub 或 Discord 前持久化副作用意图、稳定请求 ID 和对账线索。超时先查原会话、对象、head、review 记录或发送回执，再从已提交 checkpoint 继续。新 owner 接手前确认旧 runner 已失效，防止并发重复写入。已证明安全或有幂等保证的动作才重放。无法判明结果时保留原事务并 `escalate`，禁止盲重发。
- 重启恢复本地收件、未确认投递、待决审批和未完事务。已接收事件即使 ACK 丢失也由 Delivery 吸收。已结束事务移出 Active Ledger，历史收据仍服务去重。Pi Durable 会话恢复和外部执行工具恢复各自通过持久证据关联。 [运行时与恢复边界](repo://my-wiki/20-synthesis/design-docs/durable-agents/architecture/runtime-model.md)

### Herdr 终端回收

runner 包装器（`durable_runner_child.ts`）收到心跳 `200` 且 `status` 为 `completed`，或 `401 invalid_capability` 时，向 Pi 进程发送 `SIGTERM`，并在有限宽限期后对仍未退出的进程发送 `SIGKILL`。`409`、`5xx`、超时或网络错误均保留运行中的进程。

控制面在提交 `completed`、`handoff` 或 `runner-crash` 退出收据的同一 SQLite 事务中，将相关终端登记到独立于 `transaction_effects` 的 `runner_cleanup_queue`，按 `(transactionId, generation, role, terminal)` 去重。完成和换代可以关闭存活终端再移除退出记录，崩溃收据只登记 `remove-finished`，仅移除已退出的终端。`waiting-human` 保留仍存活的终端供操作者检查。

回收只操作已确认归属的 `durable-*` 终端，要求 `cwd` 精确匹配，并核对已持久化的 Herdr `created_ms`。旧记录缺少实例时间时，须能从 Herdr 名称确认归属。对 Herdr 返回的无名已退出终端，须同时具备持久化的 `durable-*` 名称和匹配的 `created_ms`，否则跳过。回收与审查会话绑定协调，保护已绑定的实例，并在回收开始时阻止同一终端的新绑定。 [#23](https://github.com/nantas/discord-bot/issues/23)

## dwbonk-design 接入清单

以下改造属于工作仓 `dwbonk-design`。现行基线为 `f34e3ab`。入口在 `/Volumes/Shuttle/projects/hardpixel-games/dwbonk-design/.agents/skills/dwbonk-mode/SKILL.md`，表内 playbook 文件均相对 `.agents/skills/dwbonk-mode/playbooks/`。当前 Skill 用自然语言信号选剧本，事务剧本使用旧 CI、固定 JSONL 与外环回收规则。以下验收针对目标接入。

| 落点及当前接缝 | 要求 | 验收 |
| --- | --- | --- |
| `.agents/skills/dwbonk-mode/SKILL.md` 与 `worker.md`，当前入口和 worker 指南要求识别工作包、分支及人控门 | 所有派发使用 v1。校验仓、对象、证据、幂等键和角色，按冻结路由和描述选仓内剧本。对于 `ready`，`type:design-feedback` 走 `tx-design-feedback.md` 的修正分支，`type:design-proposal`、`type:tooling` 和 `type:test` 走 `tx-issue-exec.md` 内各自的建议实施、工具治理和测试执行分支。`CONSULT` 选只读分析或审计，`REVIEW` 走独立审查。未识别或越权的事务有结构化升级回执。校验授信工作区，强制阻断 merge、直推 `main`/`dev`、打 tag。 | 合法三类信封走正确剧本，四种 `ready` 可区分。重试遇实时标签变化时保留原剧本并复核授权。错误仓、授权、角色或目录被拒绝，硬门禁测试证明执行与审查均受约束。 |
| `tx-design-feedback.md`、`tx-issue-exec.md` 当前绑定 CI 编号、锚点与外环结案 | 保留回源授权、设计判读、修正验证、工作包与 draft PR。反馈或建议修改设计真源时，在同一 PR 登记 `release/发布准备.md`。用显式订阅和事务回执取代固定 JSONL、旧 PR 锚点与外环交接。PR 获编号即订阅 PR 状态、review 及相关评论，等待关闭时保留执行会话。 | 只有开放态且冻结范围和人授证据均有效的 `ready` 派发才能写入，重复派发只创建一份 PR。验证设计变更和发布登记同 PR，普通反馈咨询保持只读。PR 注册前后事件能对账。 |
| `tx-pr-review.md` 当前已固定 SHA、两轴独立审查和 `grok-bot` 身份，禁止 Bot REQUEST_CHANGES 自动返工 | 用专用 detached worktree 冻结审查 head 和规格，启用 Standards 与 Spec 两轴，发布绑定 `commit_id` 的原生 review，并回读。按需为同一事务注册审查订阅。允许真实、生效且匹配当前 head 的 review 意见自动续接执行角色。 | 从任意作者的未订阅 PR 启动双轴审查。审查工作树与 `local-agent` 实施 worktree 不同。重复或旧 SHA review 不重复返工。 |
| `tx-issue-exec.md`、`tx-pr-review.md` 当前关闭处理与 Stage A/B 耦合 | 已订阅事务内用 `local-agent` 串行返工，新 head 唤回 `grok-bot` 独立复审。对无人属执行事务的 PR 保留审查权限，修改需要先满足执行授权。关闭时将源关闭元组与实时状态对账。人合并后工作仓自主回写合入证据与交接信息、安全清理、退订并报事务终态。反馈及建议由人或逐单获权者关单，需求须经真人验收签字及归档后关单。合入本身不授予关单权。未合并关闭记录结局，未知状态保留工作区并升级。 | 有效 REQUEST_CHANGES 自动返工、新 SHA 自动复审、重复事件及重启不重复写入。人合并后可核对回写、工作树清理及退订。无逐单授权的反馈或建议保持开放，无签字归档的需求保持等待。首次晚到的旧关闭轮次不能推进收尾。 |
| `playtest-closeout.md`、`requirement-to-dev.md`、`design-to-lab.md` 与 `cross-repo-verify.md` 目前分别提供试玩审计、需求推进、机制落地与三仓核对 | 保留各自证据及人控门，通过入口映射事务目标。验收态 `type:requirement` 用 `python3 tools/playtest_issues.py audit --issues <Issue 编号>` 初筛，禁止使用 `--post`。保留真人实机验签、资产与版本锁点、发布及跨仓授权证据。 | 初筛输出可追溯缺失项，Issue 与 PR 无写入。无真人签字时结案停在等待，跨仓读写仍服从各仓权限。 |
| 工作仓根目录下 `docs/workflows/Grok-Bot外环事务工作流规范.md`，以及 `grok-bot-governance.md`、`tooling-governance.md` 与 `project-governance.md` 含旧外环术语或鉴权假设 | 同步更新规范、关联制度、决策、事务剧本和回归。移除写死的 CI 路由、禁自动返工规则、Stage A/B 与 Lead-Outbox。保留 tooling 独立审校、受授权的 Project 管理及 human 身份边界，运维说明改为 v1 的订阅、回调、收据和双入口审批。 | 全仓当前规范与 playbook 统一引用新流程。测试覆盖 `local-agent` 执行、`grok-bot` 审查、人类管理权限及权限不足升级。 |

`tools/issue_fields.py` 可读回 stage 和验证字段。`tools/workpkg.py` 可用于工作包状态与验收证据。现有命令可由工作仓 playbook 复用，控制面对这些脚本不作逐仓硬编码。 [首仓路由配置](workflow-config-schema.md#dwbonk-design-完整实例)
