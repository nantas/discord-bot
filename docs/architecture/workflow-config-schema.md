# 工作流配置 Schema

本文前半是 [Issue #93](https://github.com/nantas/discord-bot/issues/93) 的 v2 配置目标。F1 与 F4 已裁定，见 [评论 7513378925](https://github.com/nantas/discord-bot/issues/93#issuecomment-7513378925)。后半从 [v1 现行 Schema](#v1-现行-schema) 起仍是当前加载契约，直到 W2（[#101](https://github.com/nantas/discord-bot/issues/101)）改事件路由、W6（[#106](https://github.com/nantas/discord-bot/issues/106)）删除 `botProtocolPath` 与矩阵。Wave 子票为 [#100](https://github.com/nantas/discord-bot/issues/100) 至 [#106](https://github.com/nantas/discord-bot/issues/106)。现行 JSON Schema 块与文末样例保持不动，测试仍对照它们。 [控制与执行协议](control-execution-protocol.md) · [系统架构](system-architecture.md) · [路线图](../ROADMAP.md)

## v2 仓库能力真源 F1

`~/.config/orbitos/repo_registry.json` 只提供本地路径。当前文件只有顶层 `repos`，每条记录只有 `path`。控制面按该路径直接读取目标仓当前的 `AGENTS.md` 和仓内提示词。

不建固定基线能力缓存，也不建第二能力真源。注册表不因此新增 capability 字段。`config/workflows/*.json` 不承载能力说明。实现不得发明 capability 字段并当作已存在事实。准入白名单与读写权限仍由 Bot 受信配置控制。`repo_context.ts` 只在该白名单内读文件，见 [冻结接口](control-execution-protocol.md#w2-与-w3-的冻结接口)。

## v2 单仓路由

W2 独占 `config/workflows/*.json` 的事件路由改写，且不在该文件写入仓库能力字段。W3 不改这些文件。

目标形状只表达两类路由。

| 路由 | 行为 |
| --- | --- |
| `notice` | 进入通知 outbox，不唤醒模型 |
| `agent` | 以稳定事件键提交给 scope。已有工作的更新直达原 child |

`issue.matrix` 里的 `EXEC`、`CONSULT`、`REVIEW`，以及 `botProtocolPath`，都退出目标配置。删除完成于 W2 的路由切换和 W6 的模块清退。在此之前，下面的 v1 Schema 仍要求这些字段，当前代码仍加载它们。

自动触发使用配置里的服务身份，不借用最近一位 Discord 用户的权限。该身份留在 Bot 受信配置中，不写进 `repo_registry.json`，也不表现为 capability 字段。

## v2 本仓登记与部署确认卡

`discord-bot` 本身注册为可操作仓库。登记方式仍是注册表中的一条本地 `path`，加上 Bot 受信配置里的白名单和写权限。不把本仓能力说明写进 `repo_registry.json` 或 `config/workflows/*.json`。

## v2 部署确认卡与 deploy 等价

F4 选项 A 的合入后确认卡与手动 `/deploy` 严格等价，不另建一套过期时间、白名单或锁。它复用本节 v1 `selfDeploy` 已经定义的字段。

| 确认卡行为 | 与 `/deploy` 共用的配置 |
| --- | --- |
| 操作员白名单 | `selfDeploy.operatorGroup` 指向的 `approverGroups` |
| 允许发起的频道 | `selfDeploy.allowedChannelAliases`，省略时为配置 Guild 中的频道 |
| 五分钟过期与互斥锁 | 与 `/deploy` 同一套运行时规则，不在工作流 JSON 里另写 capability |
| 独立 Deployer | `selfDeploy.helperLabel` 指向的按需 LaunchAgent，执行 `scripts/self_deploy_helper.mjs` |
| 重启前类型检查 | `selfDeploy.preRestartTypecheck`，默认 `true` |
| 目标 SHA | 卡片预填 `rollout --expected-sha`。未合入的 SHA 不能进入 `--apply` |

Bot 进程与 Deployer 进程隔离。确认卡不授予 Bot 在自身进程内切换正在运行的 dist 的权限。流程见 [F4 选项 A 自主运维](control-execution-protocol.md#f4-选项-a-自主运维)。启用步骤见 [安装与启用](../native-runtime.md#启用-discord-自部署)。

## v1 现行 Schema

控制面从私有实例、全局参数、单仓工作流三层读取配置。各层使用 JSON Schema Draft 2020-12，加载后再验证跨文件引用、字段约束和本机信任边界。下面的 Schema 与样例描述当前 v1 加载契约，直到 W2/W6 切换。它们不是 v2 的能力缓存，也不新增 capability 字段。

| 层 | 目标位置 | 职责 |
| --- | --- | --- |
| 私有实例 | 本机 `settings.local.json`，由启动参数指定 | 连接地址、秘密引用、Discord 频道与审批组、受信路径和身份注册 |
| 全局参数 | `config/control-plane.json` | 所有仓共享的时间、并行度、Discord 呈现、频道对话及本机监听策略 |
| 单仓工作流 | `config/workflows/` 内每仓一个 JSON，实例显式加载 | 仓标识、入口 Skill、角色、审批组及声明式事件路由 |

配置按层解析，运行时将引用解析为本机可用资源。每个 workflow 的仓标识在实例内唯一，大小写按 GitHub 回源规范化。包含未知字段、解析失败、重复仓、越界路径或找不到角色时拒绝启动。外部事件无法动态装入配置或变更信任范围。

## 私有实例 Schema

实例文件仅由运行时和凭据管理员使用，权限 `0600`，位于受限目录并由 Git 忽略。仓内示例和测试只用假数据。密钥引用在本机 Keychain 或环境解析。原生入口 `discord_bot.ts` 固定传入 `requireViewerAuth: false`，本机只读控制台免登录。可选的 `web.secretRef` 用于凭据脱敏。程序以 `requireViewerAuth: true` 启动控制台时，该引用也用于 viewer 登录认证。实例和全局配置均无 `requireViewerAuth` 字段。配置 `web.operatorSecretRef` 后才启用操作员重试，同时配置两个引用时，其引用及解析值必须不同。`ghProfile` 对应本机已登记的 GitHub App 身份，启动校验 App 与安装范围。身份映射须相互独立，日志仅记录别名和非敏感状态。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["version", "stateDir", "globalConfig", "workflowConfigs", "relay", "discord", "magpie", "web", "trustedRoots", "githubApps", "approverGroups"],
  "$defs": {
    "path": {"type": "string", "pattern": "^/[^\\u0000]+$"},
    "text": {"type": "string", "minLength": 1},
    "secretRef": {"type": "string", "pattern": "^(keychain|env):.+$"},
    "id": {"type": "string", "pattern": "^[1-9][0-9]*$"}
  },
  "properties": {
    "version": {"const": 1},
    "stateDir": {"$ref": "#/$defs/path"},
    "globalConfig": {"$ref": "#/$defs/path"},
    "workflowConfigs": {"type": "array", "minItems": 1, "uniqueItems": true, "items": {"$ref": "#/$defs/path"}},
    "trustedRoots": {"type": "array", "minItems": 1, "uniqueItems": true, "items": {"$ref": "#/$defs/path"}},
    "githubApps": {
      "type": "object",
      "minProperties": 2,
      "additionalProperties": {
        "type": "object", "additionalProperties": false, "required": ["ghProfile"],
        "properties": {"ghProfile": {"$ref": "#/$defs/text"}}
      }
    },
    "approverGroups": {
      "type": "object",
      "minProperties": 1,
      "additionalProperties": {
        "type": "object", "additionalProperties": false, "required": ["discordUserIds", "githubUserIds"],
        "properties": {
          "discordUserIds": {"type": "array", "minItems": 1, "uniqueItems": true, "items": {"$ref": "#/$defs/id"}},
          "githubUserIds": {"type": "array", "minItems": 1, "uniqueItems": true, "items": {"$ref": "#/$defs/id"}}
        }
      }
    },
    "selfDeploy": {
      "type": "object", "additionalProperties": false,
      "required": ["operatorGroup", "repoPath", "launchAgentLabel", "helperLabel"],
      "properties": {
        "operatorGroup": {"$ref": "#/$defs/text"},
        "repoPath": {"$ref": "#/$defs/path"},
        "deployRoot": {"$ref": "#/$defs/path"},
        "launchAgentLabel": {"type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]*$(?![\\s\\S])"},
        "helperLabel": {"type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]*$(?![\\s\\S])"},
        "allowedChannelAliases": {"type": "array", "minItems": 1, "uniqueItems": true, "items": {"$ref": "#/$defs/text"}},
        "stdoutLog": {"$ref": "#/$defs/path"},
        "stderrLog": {"$ref": "#/$defs/path"},
        "preRestartTypecheck": {"type": "boolean", "default": true},
        "timeoutSec": {"type": "integer", "minimum": 30, "maximum": 1800, "default": 300}
      }
    },
    "relay": {
      "type": "object", "additionalProperties": false, "required": ["baseUrl", "consumerId", "secretRef"],
      "properties": {
        "baseUrl": {"type": "string", "format": "uri", "pattern": "^https://"},
        "consumerId": {"$ref": "#/$defs/text"},
        "secretRef": {"$ref": "#/$defs/secretRef"}
      }
    },
    "discord": {
      "type": "object", "additionalProperties": false, "required": ["guildId", "channelIds", "secretRef"],
      "properties": {
        "guildId": {"$ref": "#/$defs/id"},
        "channelIds": {"type": "object", "minProperties": 1, "additionalProperties": {"$ref": "#/$defs/id"}},
        "secretRef": {"$ref": "#/$defs/secretRef"}
      }
    },
    "magpie": {
      "type": "object", "additionalProperties": false, "required": ["baseUrl", "model", "secretRef"],
      "properties": {
        "baseUrl": {"type": "string", "format": "uri", "pattern": "^http://127[.]0[.]0[.]1(:[0-9]+)?/"},
        "model": {"$ref": "#/$defs/text"},
        "secretRef": {"$ref": "#/$defs/secretRef"}
      }
    },
    "web": {
      "type": "object", "additionalProperties": false,
      "properties": {
        "secretRef": {"$ref": "#/$defs/secretRef", "description": "Optional read-only viewer credential."},
        "operatorSecretRef": {"$ref": "#/$defs/secretRef", "description": "Optional operator retry credential. Its reference and resolved value must differ from the viewer credential."}
      }
    }
  }
}
```

### Discord 自部署配置

可选的 `selfDeploy` 在指定 Guild 启用 `/deploy`。`operatorGroup` 引用现有 `approverGroups` 的组名，其 `discordUserIds` 是部署操作员白名单。`allowedChannelAliases` 省略时允许配置 Guild 中的频道，填写时须为非空、去重且都能在 `discord.channelIds` 中解析的别名。命令和确认按钮使用同一权限校验。

`repoPath` 是 Git 源仓库根目录的绝对路径，解析符号链接后须处于 `trustedRoots` 内。发布从该仓库的 Git 对象构建，开发分支与未提交文件可继续使用。`deployRoot` 是独立发布目录的可选绝对路径，须与服务使用的路径一致。默认读取 `DISCORD_BOT_DEPLOY_ROOT`，未设置时使用 `/Volumes/Shuttle/projects/durable/discord-bot-dist`。`launchAgentLabel` 指定服务，`helperLabel` 指定独立的按需辅助进程。两者必须不同，以英文字母或数字开头，其余字符可用英文字母、数字、点、下划线和连字符。`stdoutLog` 与 `stderrLog` 是可选的绝对日志路径。`preRestartTypecheck` 默认为 `true`，在暂存目录安装完整依赖、检查类型，再移除开发依赖。`timeoutSec` 默认为 300，取值为 30 至 1800 秒，回执监控另加 60 秒宽限。

以下是私有实例配置片段。组名、频道别名与路径均为占位符。 [安装与启用](../native-runtime.md#启用-discord-自部署)

```json
{
  "selfDeploy": {
    "operatorGroup": "maintainers",
    "repoPath": "/Users/operator/projects/discord-bot",
    "deployRoot": "/Volumes/Shuttle/projects/durable/discord-bot-dist",
    "launchAgentLabel": "com.example.discord-bot",
    "helperLabel": "com.example.discord-bot-deployer",
    "allowedChannelAliases": ["project"],
    "stdoutLog": "/Users/operator/Library/Logs/Discord Bot/stdout.log",
    "stderrLog": "/Users/operator/Library/Logs/Discord Bot/stderr.log",
    "preRestartTypecheck": true,
    "timeoutSec": 300
  }
}
```

## 全局控制面 Schema

频道对话 Bucket 使用自然窗口的 UTC 起点作为键。SQLite 连续总账跨窗口保留。新工作流播报直发已配置的主频道。`discordPresentation.mode` 默认 `channel`，`daily` 为弃用别名，具有相同的投递行为。历史每日线程已有的卡片保留原消息映射及就地编辑。`discordPresentation.timezone` 为兼容旧配置保留，仍须是有效的 IANA 时区。`hourlyThreads.enabled` 为预留配置，默认为 `false`。`discordPresentation.excludeGithubAuthors` 默认 `[]`，可追加不重复的 GitHub 登录名或正整数用户 ID 字符串。登录名按大小写不敏感比较，用户 ID 精确匹配。原生模式合并已验证 App 的 `<slug>[bot]` 登录名及可选 `botUserId`，并纳入本机 `human` profile 的 `login`、合法登录名格式的 `authorName` 及可选用户 ID。此身份集合用于筛选主频道 PR 动态。回调默认监听 `127.0.0.1:5433`。两个本机端口须不同，心跳间隔须小于租期。`maxConcurrentTransactions` 在默认配置中为 2，限制不同事务同时推进的数量，单事务始终串行。`dispatchTimeoutSeconds` 限制运行器调用等待。审批无固定到期时间，也无定时催办。旧配置可保留 `approvalTimeoutSeconds`，运行时忽略该字段。

`objectReconcileSeconds` 控制原生模式扫描未知 Release 和开放 Issue/PR 的周期，省略时为 900 秒，范围为 60 至 2147483 秒。扫描使用工作流仓已配置的 GitHub App 只读权限。工作流的 `issue.stageSource.reconcileSeconds` 继续独立控制已知 Issue 的字段对账。 [对象对账](system-architecture.md#github-动态与对象对账)

`config/control-plane.json` 可通过 `channels` 按频道别名设置对话选项。别名须对应实例的 `discord.channelIds`，单仓工作流通过 `discordChannel` 引用该别名。映射中的 `directChat` 是可选布尔值，省略 `channels`、该频道条目或字段时均为 `false`。设为 `true` 后，该父频道允许免 `@bot` 发起对话，跳过显式 `@其他人类` 和 `//` 旁白。线程仍按各自的对话触发规则处理。`directChat` 仅影响对话触发，仓库范围始终由父频道关联的工作流决定。 [Discord 入口](system-architecture.md#discord-消息状态与入口)

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["version", "discordPresentation", "webListener", "callbackListener", "transaction", "relayTransport"],
  "$defs": {
    "seconds": {"type": "integer", "minimum": 1},
    "listener": {
      "type": "object", "additionalProperties": false, "required": ["host", "port"],
      "properties": {"host": {"const": "127.0.0.1"}, "port": {"type": "integer", "minimum": 1024, "maximum": 65535}}
    }
  },
  "properties": {
    "version": {"const": 1},
    "bucketSeconds": {"const": 3600},
    "bucketSchedule": {
      "type": "object", "additionalProperties": false, "required": ["timezone", "boundaries"],
      "properties": {
        "timezone": {"type": "string", "minLength": 1},
        "boundaries": {"type": "array", "minItems": 1, "uniqueItems": true, "items": {"type": "integer", "minimum": 0, "maximum": 23}}
      },
      "default": {"timezone": "Asia/Shanghai", "boundaries": [0, 8, 12, 14, 16, 18, 20, 22]}
    },
    "channels": {
      "type": "object",
      "additionalProperties": {
        "type": "object", "additionalProperties": false,
        "properties": {"directChat": {"type": "boolean", "default": false}}
      }
    },
    "discordPresentation": {
      "type": "object", "additionalProperties": false, "required": ["mode", "timezone", "hourlyThreads"],
      "properties": {
        "mode": {"enum": ["daily", "channel"], "default": "channel", "description": "Workflow broadcasts go to the main channel. daily is a deprecated alias for channel."},
        "timezone": {"type": "string", "minLength": 1},
        "mentionApprovers": {"type": "boolean", "default": false},
        "excludeGithubAuthors": {
          "type": "array", "uniqueItems": true, "default": [],
          "items": {"type": "string", "minLength": 1, "pattern": "^(?:[1-9][0-9]*|(?![0-9]+$)[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}(?:\\[bot\\])?)(?![\\s\\S])"},
          "description": "Additional GitHub logins or positive integer user IDs excluded from PR activity broadcasts."
        },
        "hourlyThreads": {
          "type": "object", "additionalProperties": false, "required": ["enabled"],
          "properties": {"enabled": {"type": "boolean", "default": false}}
        }
      }
    },
    "webListener": {"$ref": "#/$defs/listener"},
    "callbackListener": {"$ref": "#/$defs/listener"},
    "transaction": {
      "type": "object", "additionalProperties": false,
      "required": ["maxConcurrentTransactions", "leaseSeconds", "heartbeatSeconds", "dispatchTimeoutSeconds"],
      "properties": {
        "maxConcurrentTransactions": {"type": "integer", "minimum": 1},
        "leaseSeconds": {"$ref": "#/$defs/seconds"},
        "heartbeatSeconds": {"$ref": "#/$defs/seconds"},
        "dispatchTimeoutSeconds": {"$ref": "#/$defs/seconds"},
        "runnerModel": {"type": "string", "minLength": 1, "pattern": "^[^\\s\\u0000-\\u001f\\u007f-\\u009f]+(?![\\s\\S])"},
        "unclosedTurnGraceSeconds": {"$ref": "#/$defs/seconds", "default": 60},
        "blockedGraceSeconds": {"$ref": "#/$defs/seconds", "default": 30},
        "errorGraceSeconds": {"$ref": "#/$defs/seconds", "default": 15},
        "progressTimeoutSeconds": {"$ref": "#/$defs/seconds", "default": 3600},
        "queueAgingSeconds": {"$ref": "#/$defs/seconds", "default": 900},
        "approvalTimeoutSeconds": {"$ref": "#/$defs/seconds", "deprecated": true}
      }
    },
    "objectReconcileSeconds": {"type": "integer", "minimum": 60, "maximum": 2147483, "default": 900},
    "relayTransport": {"enum": ["sse", "long-poll"]}
  }
}
```

`transaction.runnerModel` 是可选的 Pi 模型标识，须非空且不含空白或控制字符。配置后，执行和审查 Lead 均使用 `pi --model <runnerModel>` 启动及恢复。省略时沿用 Pi 的模型选择。

`transaction` 的生命周期阈值以秒为单位，省略时使用 Schema 列出的默认值。`bucketSchedule.timezone` 使用 IANA 时区，`boundaries` 按每天窗口起始小时升序排列。显式 `bucketSchedule` 优先。仅保留 `bucketSeconds: 3600` 的旧配置继续按 UTC 小时分桶，两个字段均省略时使用北京八窗。

## 单仓工作流 Schema

`trustProjectResources` 是可选布尔值，默认为 `false`。`dwbonk-design` 显式配置为 `true`。仅 `execution` 角色可在非旧版事务工作树通过 `trustedRoots` 和工作区级 `~/.pi/agent/trust.json` 校验后省略 `--no-approve`，由 Pi 再独立复核信任并应用 `project_trust` 钩子。`review` 及其余情况始终传入 `--no-approve`。控制面从不传入 `--approve`。 [工作树隔离](control-execution-protocol.md#lead-启动领域挂载与-worktree-隔离)

`actions` 只提供通用路由动作标签，具体业务工作流、门禁和验证命令全部由目标仓领域包维护，控制面不复制工作仓规范。派发时固化配置内容摘要、路由结果、通用描述及受信 `repoRoot`。配置 `baseBranch` 时，宿主 Lead 从受信远端基线创建的事务工作树读取 `AGENTS.md` 并挂载领域包。省略时从 `repoRoot/AGENTS.md` 挂载。`issue.primaryLabelPattern` 用于发现主标签。主标签缺失、冲突或未知时使用 `fallback`，分别记录原因 `missing_type`、`conflicting_type`、`unknown_type`。主标签有效而 stage 未识别时也用 `fallback`，原因记 `unknown_stage`。stage 未识别时取 `fallback[emptyStageKey]`，字段成功回源且值为空时按 `emptyStageKey` 匹配。异常回执保留原因和值。

矩阵派发冻结 `matchKind: "matrix"`、命中行 `issueType` 和列 `issueStage`。回退行选出 `CONSULT` 或 `EXEC` 时冻结 `matchKind: "fallback"`、`issueType: null`、有效配置列 `issueStage` 和原因 `fallbackReason`，使用动作的默认描述。生成信封时确认配置摘要、动作及描述与实际选中的矩阵或回退单元一致。回退 `EXEC` 同样适用写入门。 [信封约定](control-execution-protocol.md#dispatch-envelope-v1)

可选的 `issue.contractNamespace` 是工单契约头的命名空间标识，须匹配 `^[a-z][a-z0-9-]*$`。配置后只接受 `<!-- <namespace>-contract:v1` 作为契约头，且只按 CommonMark 结构统计真实的 `<!-- <namespace>-contract:` HTML 注释判断重复头；其他命名空间的注释、代码、转义、已解析链接与图片的元数据、已解析图片的描述、标签属性与非注释 HTML 块都不参与校验，未解析的方括号文本仍是普通行内文本。可选的 `issue.contractKinds` 是非空且不重复的 `kind` 数组，元素须匹配同一模式，声明目标仓契约接受的工单类型（`dwbonk-design` 声明 `design-proposal`、`design-feedback`、`tooling`、`work-package`、`test`）；列表外的 `kind` 判为无有效契约头。错误命名空间、同命名空间重复头、字段格式错误、缺少必填字段或不受支持的 `kind` 一律不冻结 `contractHash`，读取规则与目标仓 `tools/ticket.py` 一致。省略 `contractNamespace` 时沿用通用契约头，接受任意小写短横线前缀且不做 CommonMark 识别，供既有工作流继续使用；`issue.contractKinds` 独立生效，省略它时 `kind` 只须是以小写字母开头的小写标识。 [契约头读取](control-execution-protocol.md#discord-工单查询)

GitHub 对话工具复用 `issue.stageSource.field` 作为仓库的组织阶段字段。`get_issue` 和 `list_issues` 在当前回合的授权仓库范围内读取该字段。调用 `list_issues` 时可传 `stage` 精确筛选当前页，也可将 `includeStage` 设为 `false` 跳过阶段读取。传入 `stage` 时须保留阶段读取。 [对话只读工具](system-architecture.md#只读历史检索与控制面工具)

回源失败进入待重试的收件记录。处理 GitHub 不发独立 webhook 的字段变更时，控制面通过配置指定的 `reconcileSeconds` 周期性回读已知开放 Issue，对已验证的状态变化产生本机事件，复用订阅优先和语义去重。首次建立基线与重启恢复使用持久 Issue 状态快照，重启时不重复派发既有状态。

审批配置引用实例中的 `approverGroup`。Discord 按钮及提及命令使用 `discordUserIds` 并核对服务器 ID。GitHub 正式 PR review 使用 `githubUserIds`，并回读 review 主体、提交 SHA 和生命周期。合并、关闭或 Stage 变化按当前状态收敛原授权依据。两个入口收到答复时均核验实时对象和事务。 [双入口审批](control-execution-protocol.md#discord-与-github-审批)

GitHub webhook 的 Issue 矩阵负责选择路由。执行端须独立回源确认 Issue 为 `open`、执行阶段合法、冻结范围完整，并查验有权人的 Discord 或 GitHub 批准证据覆盖本次工作，才可进入 `EXEC` 写路径。单凭巡检发现 `ready` 不能开工。证据缺失、关单或开闭与字段更新冲突时，阻断写入并等待或升级。

加载时检查正则可编译、所有矩阵行的列集合等于 `stageKeys`、`emptyStageKey` 在集合内、矩阵行匹配标签正则、所有选择的动作都有说明，以及 `overrides` 的每个标签和列均存在，且相同坐标只出现一次。`overrides` 只补充已经确定的动作描述。执行与审查角色必须映射到不同的 GitHub App 身份。`entrySkill`、`repoRoot` 及解析后的实际 worktree 路径必须处于受信根内，符号链接及 `..` 按真实文件路径检查。配置失效、仓读不到、字段缺口和权限不足产生可审计结果。

可选的 `baseBranch` 是受信 `repoRoot` 的 `origin` 上的 Git 短分支名，例如 `dev` 或 `release/2026.12`。配置载入与工作树准备时均校验分支名。创建事务工作树前，控制面对该分支执行非交互式 `git fetch --no-tags`，将其同步到对应的 `origin` 跟踪引用并解析为 40 位提交 SHA，再将该 SHA 传给 Worktrunk。同步保全 `repoRoot` 的当前分支、暂存区和工作区。抓取或 SHA 解析失败时，事务停靠于 `worktree_unavailable`。省略 `baseBranch` 时以本地 `HEAD` 创建事务工作树。恢复时继续使用既有工作树。 [工作树隔离](control-execution-protocol.md#lead-启动领域挂载与-worktree-隔离)

`botProtocolPath` 是可选的仓库相对路径，例如 `.agents/skills/example-domain/bot-protocol.md`。配置后须同时指定 `baseBranch`。拒绝绝对路径、空路径段、`.`、`..`、反斜线及控制字符，运行时仅从 `origin/<baseBranch>` 的常规 Git blob 加载。省略时继续支持该仓的既有事件工作流。受信协议是对话派发冻结 `protocolRevision` 的前提。新建事务工作树时，控制面先抓取 `origin/<baseBranch>` 并解析出精确的基线提交，再以该提交核验 `protocolRevision`（同一提交直接推进，否则比较两边 `<botProtocolPath>` 的 blob OID），通过后把同一提交传给 Worktrunk；复用现有工作树时核对其 `HEAD` 的协议 blob。协议已变或无法核实时抛出 `protocol_revision_drifted`：`EXEC`、`ISSUE_CREATE` 与 `REVIEW` 以 `waiting-human` 停靠并等待重新授权，`CONSULT` 以 `completed` 结束并提示重新发起咨询。 [仓内 Bot 协议](control-execution-protocol.md#仓内-bot-协议)

`allowedIssueTargetRepos` 是可选的 `owner/repo` 字符串数组。省略时运行时使用 `[workflow.repository]`。比较时使用 GitHub 规范仓标识，空数组表示该工作流没有可建单目标。取值用于校验 `scope: "issue-create"` 的目标仓，跨仓转派同样须满足原工作流白名单。 [对话派发与审批门禁](control-execution-protocol.md#对话派发与审批门禁)

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["version", "repository", "repoRoot", "entrySkill", "identityProfiles", "discordChannel", "approval", "actions", "issue", "pullRequest"],
  "dependentRequired": {"botProtocolPath": ["baseBranch"]},
  "$defs": {
    "text": {"type": "string", "minLength": 1},
    "issueAction": {"enum": ["CONSULT", "EXEC", "NOTIFY", "SILENT"]},
    "row": {"type": "object", "minProperties": 1, "additionalProperties": {"$ref": "#/$defs/issueAction"}}
  },
  "properties": {
    "version": {"const": 1},
    "repository": {"type": "string", "pattern": "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},
    "repoRoot": {"type": "string", "pattern": "^/"},
    "baseBranch": {"$ref": "#/$defs/text"},
    "botProtocolPath": {"$ref": "#/$defs/text"},
    "allowedIssueTargetRepos": {
      "type": "array", "uniqueItems": true,
      "items": {"type": "string", "pattern": "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"}
    },
    "trustProjectResources": {"type": "boolean"},
    "entrySkill": {"type": "string", "pattern": "^/.+/SKILL[.]md$"},
    "identityProfiles": {
      "type": "object", "additionalProperties": false, "required": ["execution", "review"],
      "properties": {"execution": {"$ref": "#/$defs/text"}, "review": {"$ref": "#/$defs/text"}}
    },
    "discordChannel": {"$ref": "#/$defs/text"},
    "approval": {
      "type": "object", "additionalProperties": false, "required": ["approverGroup", "discord", "github"],
      "properties": {"approverGroup": {"$ref": "#/$defs/text"}, "discord": {"const": true}, "github": {"const": true}}
    },
    "actions": {
      "type": "object", "additionalProperties": false, "required": ["CONSULT", "EXEC", "REVIEW", "NOTIFY", "SILENT"],
      "properties": {
        "CONSULT": {"$ref": "#/$defs/text"}, "EXEC": {"$ref": "#/$defs/text"}, "REVIEW": {"$ref": "#/$defs/text"},
        "NOTIFY": {"$ref": "#/$defs/text"}, "SILENT": {"$ref": "#/$defs/text"}
      }
    },
    "issue": {
      "type": "object", "additionalProperties": false,
      "required": ["primaryLabelPattern", "stageSource", "stageKeys", "emptyStageKey", "matrix", "fallback", "overrides"],
      "properties": {
        "primaryLabelPattern": {"$ref": "#/$defs/text"},
        "contractNamespace": {"type": "string", "pattern": "^[a-z][a-z0-9-]*$"},
        "contractKinds": {"type": "array", "minItems": 1, "uniqueItems": true, "items": {"type": "string", "pattern": "^[a-z][a-z0-9-]*$"}},
        "stageSource": {
          "type": "object", "additionalProperties": false, "required": ["kind", "field", "reconcileSeconds"],
          "properties": {
            "kind": {"const": "github-organization-issue-field"}, "field": {"$ref": "#/$defs/text"},
            "reconcileSeconds": {"type": "integer", "minimum": 60}
          }
        },
        "stageKeys": {"type": "array", "minItems": 1, "uniqueItems": true, "items": {"$ref": "#/$defs/text"}},
        "emptyStageKey": {"$ref": "#/$defs/text"},
        "matrix": {"type": "object", "minProperties": 1, "additionalProperties": {"$ref": "#/$defs/row"}},
        "fallback": {"$ref": "#/$defs/row"},
        "overrides": {
          "type": "array",
          "items": {
            "type": "object", "additionalProperties": false, "required": ["label", "stage", "description"],
            "properties": {"label": {"$ref": "#/$defs/text"}, "stage": {"$ref": "#/$defs/text"}, "description": {"$ref": "#/$defs/text"}}
          }
        }
      }
    },
    "pullRequest": {
      "type": "object", "additionalProperties": false, "required": ["subscriptionFirst", "unsubscribed", "includeDrafts", "authors"],
      "properties": {
        "subscriptionFirst": {"const": true}, "unsubscribed": {"const": "REVIEW"},
        "includeDrafts": {"const": true}, "authors": {"const": "all"}
      }
    }
  }
}
```

## dwbonk-design 完整实例

`(空)` 是成功回源后 stage 无值的配置键。下列完整单仓文件使用真实仓标识、全局宿主入口 `nantas-mode`、受信 `repoRoot` 与两个 App 角色别名。实例层将 `dwbonk-design` Discord 频道别名和 `dwbonk-maintainers` 审批组名绑定到本服频道和实际授权主体，并确保 `trustedRoots` 包含全局宿主技能目录、工作仓目录及 Worktrunk 父目录。`actions` 仅保留通用路由说明，`overrides` 留空，全部业务剧本映射、2A/2B 审查分流与门禁由 `dwbonk-design` 仓内领域包维护。

```json
{
  "version": 1,
  "repository": "hardpixel-games/dwbonk-design",
  "repoRoot": "/Volumes/Shuttle/projects/hardpixel-games/dwbonk-design",
  "baseBranch": "dev",
  "botProtocolPath": ".agents/skills/dwbonk-design-domain/bot-protocol.md",
  "trustProjectResources": true,
  "entrySkill": "/Users/nantas-agent/.agents/skills/nantas-mode/SKILL.md",
  "identityProfiles": {"execution": "local-agent", "review": "grok-bot"},
  "discordChannel": "dwbonk-design",
  "approval": {"approverGroup": "dwbonk-maintainers", "discord": true, "github": true},
  "actions": {
    "CONSULT": "按目标仓领域包执行只读分析并通过通用交接协议回报。",
    "EXEC": "按目标仓领域包核对授权、推进实施并通过通用交接协议回报。",
    "REVIEW": "按目标仓领域包对当前 PR head 执行审查并通过通用交接协议回报。",
    "NOTIFY": "向配置频道报告事件及状态。",
    "SILENT": "仅记录路由收据。"
  },
  "issue": {
    "primaryLabelPattern": "^type:",
    "contractNamespace": "dwbonk",
    "contractKinds": ["design-proposal", "design-feedback", "tooling", "work-package", "test"],
    "stageSource": {"kind": "github-organization-issue-field", "field": "stage", "reconcileSeconds": 300},
    "stageKeys": ["(空)", "draft", "ready", "in-progress", "in-review", "acceptance", "done", "dropped"],
    "emptyStageKey": "(空)",
    "matrix": {
      "type:design-feedback": {"(空)": "CONSULT", "draft": "NOTIFY", "ready": "EXEC", "in-progress": "NOTIFY", "in-review": "NOTIFY", "acceptance": "NOTIFY", "done": "NOTIFY", "dropped": "NOTIFY"},
      "type:design-proposal": {"(空)": "CONSULT", "draft": "NOTIFY", "ready": "EXEC", "in-progress": "NOTIFY", "in-review": "NOTIFY", "acceptance": "NOTIFY", "done": "NOTIFY", "dropped": "NOTIFY"},
      "type:requirement": {"(空)": "NOTIFY", "draft": "NOTIFY", "ready": "NOTIFY", "in-progress": "NOTIFY", "in-review": "NOTIFY", "acceptance": "CONSULT", "done": "NOTIFY", "dropped": "NOTIFY"},
      "type:tooling": {"(空)": "CONSULT", "draft": "NOTIFY", "ready": "EXEC", "in-progress": "NOTIFY", "in-review": "NOTIFY", "acceptance": "NOTIFY", "done": "NOTIFY", "dropped": "NOTIFY"},
      "type:test": {"(空)": "NOTIFY", "draft": "NOTIFY", "ready": "EXEC", "in-progress": "NOTIFY", "in-review": "NOTIFY", "acceptance": "NOTIFY", "done": "NOTIFY", "dropped": "NOTIFY"},
      "type:work-package": {"(空)": "CONSULT", "draft": "NOTIFY", "ready": "EXEC", "in-progress": "SILENT", "in-review": "SILENT", "acceptance": "SILENT", "done": "NOTIFY", "dropped": "NOTIFY"}
    },
    "fallback": {"(空)": "NOTIFY", "draft": "NOTIFY", "ready": "NOTIFY", "in-progress": "NOTIFY", "in-review": "NOTIFY", "acceptance": "NOTIFY", "done": "NOTIFY", "dropped": "NOTIFY"},
    "overrides": []
  },
  "pullRequest": {"subscriptionFirst": true, "unsubscribed": "REVIEW", "includeDrafts": true, "authors": "all"}
}
```
