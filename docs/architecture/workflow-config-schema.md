# 工作流配置

`PolicyProvider` 用 `native_config.ts` 校验实例和工作流，再把它们与仓库注册表聚合成供运行组件读取的快照。通过 `/reload` 重读文件。文件无效时命令返回脱敏错误，运行中的读者继续使用上一份有效快照。频道绑定、审批组、GitHub 只读仓库范围、作者过滤和事件路由可随快照更新。首次读取新增工作流的仓库时，GitHub 客户端验证已登记 App 的安装，再获取范围限定到该仓的只读令牌。部署预检和确认读取当前发布路径、频道和操作者组。监听地址、Discord 登录、Relay 连接、模型连接与独立发布进程的启动配置通过正常重启应用。 [本机配置示例](../native-runtime.md#准备配置)

## 配置发现与层叠

| 配置 | 默认来源 | 显式设置 |
| --- | --- | --- |
| 控制面默认值 | 运行代码旁的 `config/control-plane.json`，可由实例目录的 `control-plane.local.json` 覆盖 | `globalConfig` 指向一个完整配置 |
| 仓库工作流 | 依文件名扫描代码旁及实例目录的 `workflows/*.json`。实例文件可覆盖同仓内置文件 | `workflowConfigs` 指向明确的文件列表，空数组关闭自动发现 |
| 状态目录 | 实例文件旁的 `state/` | `stateDir` 指向私有绝对目录 |

同一层的仓库名不区分大小写且须唯一。实例文件和配置使用普通文件，目标仓必须在受信目录内。`webListener` 是回环健康监听的兼容字段。`web`、旧 `transaction` 控制项和部分 `discordPresentation` 字段为加载现有配置而保留。`excludeGithubAuthors` 仍用于过滤 GitHub 作者。 [默认配置](../../config/control-plane.json)

## 仓库注册表

`~/.config/orbitos/repo_registry.json` 提供仓库别名与本地路径。用绝对路径指向现存目录。Bot 从仓库 `origin` 解析可用的 `owner/repo`，使用 Git 工作树与常规 checkout 的共享配置。注册表条目可通过 `/repos list|add|update|enable|disable|remove` 维护，写入在同目录原子替换。`bot: false` 停用该条目的注册发现。显式工作流绑定由工作流文件控制。

```json
{
  "repos": {
    "design": { "path": "/Users/operator/projects/design" },
    "archive": { "path": "/Users/operator/projects/archive", "bot": false }
  }
}
```

注册表只保存路径与开关。GitHub 路由、审批和 Discord 绑定来自单仓工作流。目标架构中，每仓配置一个 `primary` 和多个 `topic` 频道，全局 `ops` 频道不绑定仓库。启用 `all_authorized` 时获准操作员无需 `@bot` 即可直聊；`mention_only` 仍需提及。仓库频道跨仓只读受权限约束，写操作锁定本仓，`ops` 禁止仓库写入。对应 JSON Schema 文件随 [#131](https://github.com/nantas/discord-bot/issues/131) 与 `config/schema/*.schema.json` 同步演进；下方示例和 Schema 描述当前加载器。仓库的 `AGENTS.md`、skills 和工作约定供隔离工作树中的原生 Pi 使用。

## 单仓工作流

以下为 v2 工作流示例。`repository` 对应 GitHub 仓库，`repoRoot` 指受信 checkout，`baseBranch` 决定隔离任务基线。`discordChannel` 与 `approval.approverGroup` 须引用实例中已有的别名。`serviceIdentity.githubApp` 引用实例登记的 GitHub App。

```json
{
  "version": 2,
  "repository": "example/design",
  "repoRoot": "/Users/operator/projects/design",
  "baseBranch": "dev",
  "discordChannel": "design",
  "approval": { "approverGroup": "maintainers", "discord": true, "github": true },
  "serviceIdentity": { "actorId": "example-bot", "githubApp": "local-agent" },
  "routing": {
    "issue": { "ready": "agent" },
    "pullRequest": { "opened": "notice" },
    "defaultRoute": "notice"
  },
  "stageSource": { "kind": "github-organization-issue-field", "field": "stage", "reconcileSeconds": 300 }
}
```

`routing.issue` 可按 Issue 状态字段或 webhook action 指定规则，`routing.pullRequest` 可按 PR 动作指定规则。未命中时走 `defaultRoute`。`notice` 生成确定性通知，`agent` 将相关事件交给控制面；明确引用活跃工作 ID 的评论可按两种路由送到原 Worker。`stageSource` 由需要组织 Issue 字段对账的仓库配置。旧 v1 工作流仅用于兼容对象读取与播报，旧动作矩阵已退役。 [已登记工作流](../../config/workflows/dwbonk-design.json) · [多仓接入验收](../../.agents/skills/discord-bot-domain/playbooks/e2e-onboarding-verify.md)

## Discord 自部署配置

实例可选的 `selfDeploy` 要求 `operatorGroup`、`repoPath`、`launchAgentLabel` 和 `helperLabel`。`deployRoot`、`allowedChannelAliases`、`stdoutLog`、`stderrLog`、`preRestartTypecheck` 和 `timeoutSec` 可按现场覆盖。`preRestartTypecheck` 默认启用。`repoPath` 使用已经登记的目标仓根，两个 LaunchAgent 标签须分别指向 Bot 和独立 Deployer。合入后自动确认还要求该仓有 Discord 工作流绑定。 [启用与验证](../native-runtime.md#启用-discord-自部署)

## JSON Schema 参考

以下 Schema 描述当前加载器接受的配置。上文与运行手册说明哪些兼容字段仍用于当前控制面。

### 私有实例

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

### 控制面默认值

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

### v2 单仓工作流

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
