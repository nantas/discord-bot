# 工作流配置 Schema

本文说明 Discord Bot 的 v2 工作流配置和实例校验。部署与权限规则见 [控制与执行协议](control-execution-protocol.md)。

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

## 私有实例 Schema

实例引用受信目录、仓库配置、频道、审批组和 GitHub App。生产凭据只通过已登记的密钥引用解析。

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
