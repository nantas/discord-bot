# 工作流配置

`PolicyProvider` 用 `native_config.ts` 校验实例和工作流，再把它们与仓库注册表聚合成供运行组件读取的快照。通过 `/reload` 重读文件。文件无效时命令返回脱敏错误，运行中的读者继续使用上一份有效快照。频道绑定、审批组、GitHub 只读仓库范围、作者过滤和事件路由可随快照更新。首次读取新增工作流的仓库时，GitHub 客户端验证已登记 App 的安装，再获取范围限定到该仓的只读令牌。部署预检和确认读取当前发布路径、频道和操作者组。监听地址、Discord 登录、Relay 连接、模型连接与独立发布进程的启动配置通过正常重启应用。 [本机配置示例](../native-runtime.md#准备配置)

## 配置发现与层叠

| 配置 | 默认来源 | 显式设置 |
| --- | --- | --- |
| 控制面默认值 | 运行代码旁的 `config/control-plane.json`，可由实例目录的 `control-plane.local.json` 覆盖 | `globalConfig` 指向一个完整配置 |
| 仓库工作流 | 依文件名扫描代码旁及实例目录的 `workflows/*.json`。实例文件可覆盖同仓内置文件 | `workflowConfigs` 指向明确的文件列表，空数组关闭自动发现 |
| 非密频道覆盖 | 实例目录的可选 `channels.override.json` | 仅接受普通文件，显式工作流列表也会加载频道覆盖 |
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

注册表只保存路径与开关。GitHub 路由、审批和 Discord 仓库频道绑定来自单仓工作流。仓库的 `AGENTS.md`、skills 和工作约定供隔离工作树中的原生 Pi 使用。

## 频道绑定与权限

实例的 `discord.channelIds` 将频道别名映射为 Discord ID。可在 `discord.opsChannels` 按别名声明全局运维频道，例如 `"opsChannels": {"operations": {"operatorGroup": "operators"}}`。`operatorGroup` 引用实例的 `approverGroups`。每个频道 ID 或别名只能由一个仓库或一个运维绑定持有。`/reload` 遇到冲突时沿用上一份有效快照。

每条频道绑定可设置 `triggerMode` 和 `dailyCutoffHourLocal`。控制面 `channels.<alias>` 提供该别名的默认值，绑定上的字段优先。`triggerMode` 默认 `all_authorized`，绑定组成员可直接聊天，其他账号的普通闲聊会被忽略。`mention_only` 要求普通消息显式提及 Bot。两种模式均转发显式调用以便鉴权。`dailyCutoffHourLocal` 为 0 到 23 的整数，默认 4。

仓库绑定可用 `allowCrossRepoRead` 控制读取范围，默认 `true`。获准读取者须属于目标仓审批组或全局运维组。设为 `false` 时只允许读取当前频道的仓库。仓库写操作要求当前频道绑定目标仓且发起人属于该仓审批组。运维频道可跨仓只读，仓库变更需从对应仓库频道发起。

旧控制面文件中的 `bucketSeconds`、`bucketSchedule` 和 `discordPresentation.hourlyThreads` 会在加载时丢弃。频道触发模式由 `triggerMode` 决定。

### 非密频道覆盖

实例文件仍是审批组及成员、GitHub App 身份、受信根、Discord 服务器与私密引用的唯一来源。管理命令复用上次成功加载的实例信息和脱敏规则。宿主机改动须通过 `/reload` 重新载入。未提供 `channels.override.json` 时沿用原有绑定和默认值。覆盖文件的示例如下，原主频道改为话题频道，并以另一个频道接收仓库通知。

```json
{
  "version": 1,
  "channelIds": { "design-main": "102", "ops": "103" },
  "unboundChannelIds": ["101"],
  "repoChannels": {
    "101": { "alias": "design", "repo": "example/design", "role": "topic" },
    "102": { "alias": "design-main", "repo": "example/design", "role": "primary" }
  },
  "opsChannels": { "ops": { "operatorGroup": "operators" } },
  "channelOverrides": { "101": { "allowCrossRepoRead": false, "dailyCutoffHourLocal": 4 } }
}
```

1. 将 `channelIds` 增补到实例别名表。新映射不得改变已有别名的 ID，也不得把已登记的 ID 另配给新别名。
2. 按实例运维频道和工作流构造基础绑定，跳过 `unboundChannelIds` 中的 ID。该数组只屏蔽基础绑定，允许同一个 ID 在覆盖层重新绑定。
3. 叠加按别名索引的 `opsChannels` 和按 ID 索引的 `repoChannels`。仓库必须有生效的工作流并继承其审批组。频道别名、ID 和归属须一致，每仓最终必须恰有一个 `primary`。
4. 最后以 `channelOverrides` 按 ID 覆盖生效频道选项。未绑定的 ID 无效，运维频道忽略 `allowCrossRepoRead`。文件无效时保留上一份有效策略。

### Discord 管理命令

从已绑定且有权使用的频道发起命令，使用文字频道选择器指定目标。未绑定频道的命令、自动补全、按钮和表单均静默忽略。列表和补全按实时权限过滤，补全最多返回 25 项。普通审批人可查看权限范围内的列表和工作流参数。所有新命令的变更都要求发起人同时属于 `selfDeploy.operatorGroup`。未配置该组时拒绝变更。

| 命令 | 行为 |
| --- | --- |
| `/channel list` | 查看生效的频道、角色、仓库、审批组、触发方式、日界和跨仓读开关。 |
| `/channel bind-repo`、`/channel bind-ops` | 为已接入的仓库绑定主频道或话题频道，或指定已登记的运维组。更换主频道会在同一次确认中把原主频道降为话题频道。跨仓或转运维前须结清租约，同日换绑后的新桶使用 `_r2` 等后缀。 |
| `/channel update`、`/channel unbind` | 更新触发方式、0 至 23 的切桶小时、跨仓读开关，或解绑。解绑前须结清租约，唯一主频道须先迁移或由宿主机移除工作流。 |
| `/repo list` | 合并查看仓库、工作流和注册表，可用 `all`、`workflow`、`registry` 筛选。旧命令 `/repos` 和 `!repos` 继续管理注册表，空参数等同 `list`。 |
| `/repo onboard` | 核对受信 Git 根、GitHub origin、审批组、分支和已登记 App 的安装与读取权限，默认分支为 `main`，默认采用执行 App。启用注册表条目，创建 `workflows/<id>.json` 和主频道绑定。`id` 自动补全未接入的注册表条目；当 `id` 已登记在 `repo_registry.json` 时 `path` 可省略，仅为未登记的仓库必填。 |
| `/repo config` | 仅给仓库名时查看 v2 工作流。可变更基准分支、审批组、默认路由和 Issue 阶段字段。用「编辑高级路由」提交 Issue 和 PR 的 JSON 映射，值仅限 `notice` 或 `agent`，提交后重新预览。目录发现下修改内置工作流会创建实例覆盖。 |
| `/repo toggle`、`/repo remove` | 启停注册表发现或移除条目。开关不影响显式工作流，存在工作流或未结租约时禁止移除。 |

`workflowDiscoveryMode` 为 `directory` 时扫描目录。设置 `workflowConfigs` 后变为 `explicit`，`ignoredInstanceWorkflowFiles` 仅记录被忽略的实例工作流文件名。显式模式下禁止新接入，只可编辑已列出的实例目录 v2 工作流。需要自动发现时，由宿主机移除显式列表并重载。

变更预检在内存中验证完整候选策略，私密卡展示字段差异、受影响频道和未结租约。仅发起人在原频道可于 5 分钟内确认或取消。待确认项最多 64 条，重启失效。确认时重新鉴权并核对预览、租约和文件内容。宿主机工作流或频道绑定有未加载的修改时，须先执行 `/reload`。通过预检后，逐文件用同目录 `0600` 临时文件原子替换。重载失败时恢复原内容、移除本次新文件并再次重载。成功后输出含时间、操作者、目标和差异的脱敏审计记录。命令不会改写私有实例文件。

## 单仓工作流

以下为 v2 工作流示例。`repository` 对应 GitHub 仓库，`repoRoot` 指受信 checkout，`baseBranch` 决定隔离任务基线。`discordChannels` 须有一个 `primary` 和零个或多个 `topic`，各条 `alias` 引用实例登记的频道。未关联具体工作的 GitHub 事件发往 `primary`。旧文件可用单个 `discordChannel` 声明主频道，沿用该别名的频道默认值。`approval.approverGroup` 引用实例审批组，`serviceIdentity.githubApp` 引用实例登记的 GitHub App。

```json
{
  "version": 2,
  "repository": "example/design",
  "repoRoot": "/Users/operator/projects/design",
  "baseBranch": "dev",
  "discordChannels": [
    { "alias": "design", "role": "primary" },
    { "alias": "design-review", "role": "topic", "triggerMode": "mention_only", "allowCrossRepoRead": false }
  ],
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

实例可选的 `selfDeploy` 要求 `operatorGroup`、`repoPath`、`launchAgentLabel` 和 `helperLabel`。`deployRoot`、`allowedChannelAliases`、`stdoutLog`、`stderrLog`、`preRestartTypecheck` 和 `timeoutSec` 可按现场覆盖。`preRestartTypecheck` 默认启用。`repoPath` 使用已经登记的目标仓根，两个 LaunchAgent 标签须分别指向 Bot 和独立 Deployer。`/deploy` 及所有 Discord 斜杠命令和按钮交互均要求发起频道已绑定为仓库频道或 `ops` 频道；即使省略 `allowedChannelAliases`，未绑定频道的交互也会被静默忽略。合入后自动确认还要求该仓有 Discord 工作流绑定。 [启用与验证](../native-runtime.md#启用-discord-自部署)

## JSON Schema 参考

以下 Schema 描述当前配置字段。上文与运行手册说明现有实例的兼容行为。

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
        "opsChannels": {
          "type": "object",
          "additionalProperties": {
            "type": "object", "additionalProperties": false, "required": ["operatorGroup"],
            "properties": {
              "operatorGroup": {"$ref": "#/$defs/text"},
              "triggerMode": {"enum": ["all_authorized", "mention_only"]},
              "dailyCutoffHourLocal": {"type": "integer", "minimum": 0, "maximum": 23}
            }
          }
        },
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
    "channels": {
      "type": "object",
      "additionalProperties": {
        "type": "object", "additionalProperties": false,
        "properties": {
          "triggerMode": {"enum": ["all_authorized", "mention_only"]},
          "dailyCutoffHourLocal": {"type": "integer", "minimum": 0, "maximum": 23},
          "allowCrossRepoRead": {"type": "boolean"},
          "directChat": {"type": "boolean", "deprecated": true, "description": "Legacy field. Use triggerMode to select how messages are admitted."}
        }
      }
    },
    "discordPresentation": {
      "type": "object", "additionalProperties": false, "required": ["mode", "timezone"],
      "properties": {
        "mode": {"enum": ["daily", "channel"], "default": "channel", "description": "Workflow broadcasts go to the main channel. daily is a deprecated alias for channel."},
        "timezone": {"type": "string", "minLength": 1},
        "mentionApprovers": {"type": "boolean", "default": false},
        "excludeGithubAuthors": {
          "type": "array", "uniqueItems": true, "default": [],
          "items": {"type": "string", "minLength": 1, "pattern": "^(?:[1-9][0-9]*|(?![0-9]+$)[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}(?:\\[bot\\])?)(?![\\s\\S])"},
          "description": "Additional GitHub logins or positive integer user IDs excluded from PR activity broadcasts, issue comment notices, and automatic issue_comment agent routing."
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
  "required": ["version", "repository", "repoRoot", "approval", "serviceIdentity", "routing"],
  "oneOf": [{"required": ["discordChannel"]}, {"required": ["discordChannels"]}],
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
    "discordChannel": {"$ref": "#/$defs/text", "deprecated": true},
    "discordChannels": {
      "type": "array",
      "contains": {"required": ["role"], "properties": {"role": {"const": "primary"}}},
      "maxContains": 1,
      "items": {
        "type": "object", "additionalProperties": false, "required": ["alias", "role"],
        "properties": {
          "alias": {"$ref": "#/$defs/text"},
          "role": {"enum": ["primary", "topic"]},
          "triggerMode": {"enum": ["all_authorized", "mention_only"]},
          "dailyCutoffHourLocal": {"type": "integer", "minimum": 0, "maximum": 23},
          "allowCrossRepoRead": {"type": "boolean"}
        }
      }
    },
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

### 非密频道覆盖层

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["version"],
  "properties": {
    "version": { "const": 1 },
    "channelIds": {
      "type": "object",
      "additionalProperties": { "type": "string", "pattern": "^[1-9][0-9]*$" }
    },
    "opsChannels": {
      "type": "object",
      "additionalProperties": {
        "type": "object",
        "additionalProperties": false,
        "required": ["operatorGroup"],
        "properties": {
          "operatorGroup": { "type": "string", "minLength": 1 },
          "triggerMode": { "enum": ["all_authorized", "mention_only"] },
          "dailyCutoffHourLocal": { "type": "integer", "minimum": 0, "maximum": 23 }
        }
      }
    },
    "repoChannels": {
      "type": "object",
      "additionalProperties": {
        "type": "object",
        "additionalProperties": false,
        "required": ["repo", "alias", "role"],
        "properties": {
          "repo": { "type": "string", "pattern": "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$" },
          "alias": { "type": "string", "minLength": 1 },
          "role": { "enum": ["primary", "topic"] },
          "triggerMode": { "type": "string", "enum": ["all_authorized", "mention_only"] },
          "dailyCutoffHourLocal": { "type": "integer", "minimum": 0, "maximum": 23 },
          "allowCrossRepoRead": { "type": "boolean" }
        }
      }
    },
    "channelOverrides": {
      "type": "object",
      "additionalProperties": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "triggerMode": { "enum": ["all_authorized", "mention_only"] },
          "dailyCutoffHourLocal": { "type": "integer", "minimum": 0, "maximum": 23 },
          "allowCrossRepoRead": { "type": "boolean" }
        }
      }
    },
    "unboundChannelIds": {
      "type": "array",
      "uniqueItems": true,
      "items": { "type": "string", "pattern": "^[1-9][0-9]*$" }
    }
  }
}
```
