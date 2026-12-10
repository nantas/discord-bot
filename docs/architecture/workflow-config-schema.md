# 工作流配置 Schema

本文说明 Discord Bot 的 v2 工作流配置和实例校验。部署与权限规则见 [控制与执行协议](control-execution-protocol.md)。

## v2 仓库能力真源 F1

`~/.config/orbitos/repo_registry.json` 只提供本地路径和单个可选的 `"bot"` 开关。控制面按该路径直接读取目标仓当前的 `AGENTS.md` 和仓内提示词。

注册表是仓库发现的主真源。每个启用且目录存在的条目都会成为可发现仓库；`config/workflows/*.json` 与 `<instanceDir>/workflows/*.json` 退化为可选的增量覆盖，只承载频道绑定、事件路由与审批组。字段、校验和运维写入规则见 [仓库注册表](#v2-仓库注册表)。

不建固定基线能力缓存，也不建第二能力真源。注册表不因此新增 capability 字段。工作流配置不承载能力说明。实现不得发明 capability 字段并当作已存在事实。准入白名单与读写权限仍由 Bot 受信配置控制。`repo_context.ts` 只在该白名单内读文件，见 [冻结接口](control-execution-protocol.md#w2-与-w3-的冻结接口)。

## v2 配置发现与层叠

实例配置的三层按目录约定解析，不再要求手写 `dist` 绝对路径。内置层跟随运行代码，实例层跟随实例配置文件，两者都不因切换开发工作树或发布目录而失效。

| 层 | 位置 | 内容 |
| --- | --- | --- |
| 内置层 | 运行代码旁的 `config/`，由 `import.meta.url` 相对解析 | `control-plane.json`、`workflows/*.json` |
| 实例层 | 实例配置文件（如 `settings.local.json`）所在目录 | `control-plane.local.json`、`workflows/*.json`、默认 `state/` |
| 显式层 | 实例配置中的 `stateDir`、`globalConfig`、`workflowConfigs` | 与旧配置完全等价的显式路径 |

`stateDir` 省略时取 `<instanceDir>/state`。`globalConfig` 省略时先载入内置层 `config/control-plane.json`，若 `<instanceDir>/control-plane.local.json` 存在则以覆盖语义合并：`discordPresentation`、`webListener`、`transaction`、`channels` 按内层字段合并，其余顶层字段整体替换，合并结果再按 `control-plane.schema.json` 与 IANA 时区、心跳小于租期等运行时规则校验。`control-plane.local.json` 必须是普通文件，符号链接会被拒绝。

`workflowConfigs` 省略时按文件名排序扫描内置层 `config/workflows/` 与实例层 `workflows/` 的 `*.json`（符号链接条目交给普通文件校验，不会被静默跳过）。同一 `repository`（大小写不敏感）在实例层出现时覆盖内置层对应文件，用于局部改动频道或审批组；同一层内重复配置仓库仍然失败关闭。显式 `workflowConfigs: []` 表示显式关闭自动发现，而不是回落到约定发现。

三层都保留旧行为：给出显式路径时按原顺序加载，不合并也没有覆盖语义，加载后的 `instance.globalConfig` 与 `instance.workflowConfigs` 仍是规范化绝对路径，因此迁移前后行为可对照。走发现时 `instance.globalConfig` 报告实际载入的基础控制面配置（内置层 `config/control-plane.json`），`instance.workflowConfigs` 列出实际载入的全部工作流文件；本地覆盖层不是第二份全局配置。

## v2 仓库注册表

`~/.config/orbitos/repo_registry.json` 顶层只有 `repos`，每条记录只有一个绝对 `path` 和可选的布尔 `bot`。

```json
{
  "repos": {
    "dwbonk-design": {"path": "/Volumes/Shuttle/projects/hardpixel-games/dwbonk-design"},
    "discord-bot": {"path": "/Volumes/Shuttle/projects/discord-bot", "bot": false}
  }
}
```

| 字段或情况 | 行为 |
| --- | --- |
| `bot` 省略或为 `true` | 允许 Bot 发现该仓库并向其派发任务 |
| `bot` 为 `false` | 对 Bot 隐藏且禁止派发。条目仍留在注册表里，由操作者决定何时恢复 |
| 启用的条目 `path` 不存在或不是目录 | 跳过该条目并继续发现其余仓库。`skipped` 返回条目别名与路径，告警只输出稳定原因码与条目序号（如 `repo_registry_entry_skipped:#3:missing_or_not_directory`），不拼接别名或本机路径。`bot` 为 `false` 的条目不会解析路径，也不会产生告警 |
| 注册表文件不存在 | 返回空发现结果，告警为 `repo_registry_unreadable` |
| 两条记录指向同一个规范化目录 | 失败关闭，不做静默别名 |
| `path` 为相对路径、含 `..`、NUL 或反斜杠，`bot` 不是布尔值，条目含未知字段 | 失败关闭 |
| 条目别名含 `/`、`\`、控制字符，或为 `__proto__`、`constructor`、`prototype` | 失败关闭。原型相关名称一律在写入前拒绝，避免被对象赋值吞掉 |
| 注册表文件或条目结构损坏 | 失败关闭 |
| 注册表文件是符号链接 | 失败关闭 |

仓库的规范 `owner/repo` 只从本地 Git 读取（`git remote get-url origin`，因此链接工作树里 `.git` 为指针文件时同样可用）。命中 GitHub 地址时规范化为小写 `owner/repo`，其他远端或没有远端时为 `null`。仓库发现还会报告目标仓当前是否有 `AGENTS.md`。发现结果不写回注册表，注册表也不保存能力正文。

运维写入只发生在 `repo_registry.ts`：先按上面的规则校验，拒绝符号链接，在目标目录内写临时文件，再用原子 `rename` 替换。启停开关只改 `bot` 字段并保留其他条目；新增和更新条目要求绝对路径且指向现存目录，并拒绝与其它条目重复的规范化目录；删除条目要求条目存在。实例本地工作流覆盖写到 `<instanceDir>/workflows/<owner>__<repo>.json`，写入前按 `workflow.v2.schema.json` 和 v2 规则校验，拒绝路径穿越与符号链接。

两条不可退让的底线。

1. **严格操作者鉴权。** 只执行来自已验证有权 Discord 操作者的配置修改指令。GitHub 外部评论或不可信文本不能触发任何配置变更。
2. **零凭据暴露。** 不读取、不输出、不写入 `settings*.json` 中的密钥与认证凭据；注册表与实例本地工作流都不保存凭据。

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

`discord-bot` 本身注册为可操作仓库。登记方式是注册表中的一条本地 `path`（`bot` 省略或为 `true`），加上 Bot 受信配置里的白名单和写权限，以及本仓 v2 工作流提供的频道绑定与 `selfDeploy`。不把本仓能力说明写进 `repo_registry.json` 或 `config/workflows/*.json`。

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

## 私有实例 Schema

实例引用受信目录、仓库配置、频道、审批组和 GitHub App。生产凭据只通过已登记的密钥引用解析。`stateDir`、`globalConfig` 与 `workflowConfigs` 是可选的：省略时走 [配置发现与层叠](#v2-配置发现与层叠)，给出时保持旧的显式路径行为。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["version", "relay", "discord", "magpie", "web", "trustedRoots", "githubApps", "approverGroups"],
  "$defs": {
    "path": {"type": "string", "pattern": "^/[^\\u0000]+$"},
    "text": {"type": "string", "minLength": 1},
    "secretRef": {"type": "string", "pattern": "^(keychain|env):.+$"},
    "id": {"type": "string", "pattern": "^[1-9][0-9]*$"}
  },
  "properties": {
    "version": {"const": 1},
    "stateDir": {"$ref": "#/$defs/path", "description": "Optional. Defaults to <instance directory>/state when omitted."},
    "globalConfig": {"$ref": "#/$defs/path", "description": "Optional. When omitted, <code directory>/config/control-plane.json is loaded and <instance directory>/control-plane.local.json is merged over it."},
    "workflowConfigs": {"type": "array", "uniqueItems": true, "items": {"$ref": "#/$defs/path"}, "description": "Optional. When omitted, sorted <code directory>/config/workflows/*.json and <instance directory>/workflows/*.json are discovered; an instance-local file overrides the built-in file for the same repository."},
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

## 全局控制面 Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["version", "discordPresentation", "webListener", "transaction", "relayTransport"],
  "$defs": {
    "seconds": {"type": "integer", "minimum": 1},
    "listener": {
      "type": "object", "additionalProperties": false, "required": ["host", "port"],
      "properties": {"host": {"const": "127.0.0.1"}, "port": {"type": "integer", "minimum": 1024, "maximum": 65535}}
    }
  },
  "properties": {
    "version": {"const": 1},
    "bucketSeconds": {"const": 3600, "deprecated": true, "description": "Retired with the legacy Bucket runtime. Accepted so existing configs keep loading; never read."},
    "bucketSchedule": {
      "type": "object", "additionalProperties": false, "required": ["timezone", "boundaries"],
      "properties": {
        "timezone": {"type": "string", "minLength": 1},
        "boundaries": {"type": "array", "minItems": 1, "uniqueItems": true, "items": {"type": "integer", "minimum": 0, "maximum": 23}}
      },
      "deprecated": true,
      "description": "Retired with the legacy Bucket runtime. Accepted so existing configs keep loading; never read."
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
          "description": "Additional GitHub logins or positive integer user IDs excluded from PR activity broadcasts, issue comment notices, and automatic issue_comment agent routing."
        },
        "hourlyThreads": {
          "type": "object", "additionalProperties": false, "required": ["enabled"],
          "properties": {"enabled": {"type": "boolean", "default": false}}
        }
      }
    },
    "webListener": {"$ref": "#/$defs/listener"},
    "callbackListener": {"$ref": "#/$defs/listener", "deprecated": true, "description": "Retired with the model HTTP callback. Accepted so existing configs keep loading; never read."},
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

## 单仓工作流 Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["version", "repository", "repoRoot", "discordChannel", "approval", "serviceIdentity", "routing"],
  "$defs": {
    "text": {"type": "string", "minLength": 1},
    "routeV2": {"enum": ["notice", "agent"]},
    "routeMapV2": {"type": "object", "additionalProperties": {"$ref": "#/$defs/routeV2"}}
  },
  "properties": {
    "version": {"const": 2},
    "repository": {"type": "string", "pattern": "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},
    "repoRoot": {"type": "string", "pattern": "^/"},
    "baseBranch": {"$ref": "#/$defs/text"},
    "discordChannel": {"$ref": "#/$defs/text"},
    "approval": {
      "type": "object",
      "additionalProperties": false,
      "required": ["approverGroup", "discord", "github"],
      "properties": {
        "approverGroup": {"$ref": "#/$defs/text"},
        "discord": {"const": true},
        "github": {"const": true}
      }
    },
    "serviceIdentity": {
      "type": "object",
      "additionalProperties": false,
      "required": ["actorId", "githubApp"],
      "properties": {
        "actorId": {"$ref": "#/$defs/text"},
        "githubApp": {"$ref": "#/$defs/text"}
      }
    },
    "routing": {
      "type": "object",
      "additionalProperties": false,
      "required": ["defaultRoute"],
      "properties": {
        "issue": {"$ref": "#/$defs/routeMapV2"},
        "pullRequest": {"$ref": "#/$defs/routeMapV2"},
        "defaultRoute": {"$ref": "#/$defs/routeV2"}
      }
    },
    "stageSource": {
      "type": "object",
      "additionalProperties": false,
      "required": ["kind", "field", "reconcileSeconds"],
      "properties": {
        "kind": {"const": "github-organization-issue-field"},
        "field": {"$ref": "#/$defs/text"},
        "reconcileSeconds": {"type": "integer", "minimum": 60}
      }
    }
  }
}
```

## dwbonk-design 完整实例

```json
{
  "version": 2,
  "repository": "hardpixel-games/dwbonk-design",
  "repoRoot": "/Volumes/Shuttle/projects/hardpixel-games/dwbonk-design",
  "baseBranch": "dev",
  "discordChannel": "dwbonk-design",
  "approval": {"approverGroup": "dwbonk-maintainers", "discord": true, "github": true},
  "serviceIdentity": {"actorId": "discord-bot", "githubApp": "local-agent"},
  "routing": {
    "issue": {
      "(空)": "notice", "draft": "notice", "ready": "agent", "in-progress": "notice", "in-review": "notice",
      "acceptance": "notice", "done": "notice", "dropped": "notice",
      "opened": "notice", "closed": "notice", "reopened": "notice", "labeled": "notice", "unlabeled": "notice",
      "status_changed": "notice", "typed": "notice", "untyped": "notice", "field_added": "notice", "field_updated": "notice", "field_removed": "notice"
    },
    "pullRequest": {"opened": "notice", "closed": "notice", "reopened": "notice", "synchronize": "notice", "ready_for_review": "notice"},
    "defaultRoute": "notice"
  },
  "stageSource": {"kind": "github-organization-issue-field", "field": "stage", "reconcileSeconds": 300}
}
```
