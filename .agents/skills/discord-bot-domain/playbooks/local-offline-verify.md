# 本地离线验证

## 适用范围与边界

本手册适用于未部署 `discord-bot` LaunchAgent 服务、没有 Discord Token 或 Relay 凭据的开发主机，用于 Node.js 24 下的离线确定性验证（L1）。它不能替代获准实例上的真实 Pi 接入验收（L2）或受控发版验收（L4）。 [领域门禁](../SKILL.md#domain-gates) · [工作仓接入与发版验收](e2e-onboarding-verify.md)

以下命令均在仓库根目录执行，测试配置与数据须自造且脱敏。

## 四层本地离线验证法

### 配置、Schema 同步与权限矩阵

```sh
node --test --test-timeout=15000 policy_provider.test.ts bot_configuration.test.ts native_config.test.ts native_runtime.test.ts
```

用自造临时配置核查多频道单仓的 `primary`/`topic` 和全局 `ops` 绑定、单字段旧配置兼容、冲突与主频道基数拒绝、`/reload` 原子回退，以及 `canReadRepoInChannel`/`canWriteRepoInChannel` 全权限矩阵。核对 `config/schema/*.schema.json` 与[配置约定](../../../../docs/architecture/workflow-config-schema.md)逐字一致。

### 进程内合成 Discord 网关入站与控制面权限测试桩

```sh
node --test --test-timeout=15000 discord_cards.test.ts discord_port.test.ts control_plane.test.ts
```

用合成 `EventEmitter` 模拟 `discord.js` 的 `Client`、`Message` 和 `Interaction`，直接驱动 `listenDiscord` 与 `ControlPlane`，无需 Token。核查 `all_authorized` 获准直聊、未授权静默丢弃、显式 `@bot`、`!`、`/` 拒绝、`/repos` 跨组权限与先过滤后限量，以及 `/reload` 实时切换触发模式。

### 真实 SQLite 升级、分桶、隔离与并发租约

```sh
node --test --test-timeout=15000 control_store.test.ts
```

使用 Node.js 24 内置 `node:sqlite`，对空白库、`fixtures/pre-v2-events.sql` 历史库与现行库连续打开两次，核查 `PRAGMA foreign_key_check` 零违例。覆盖 `04:00` 单调切桶与真实日历校验；跨频道同仓 FTS5 互查、跨仓及 `ops` 零泄漏；特殊字符与 `\u0000` 转义；双连接并发终态保护；`settled_at` 连续回执游标及 `redactOutbound()` 全字段脱敏。

### 临时目录只读 CLI 冒烟与全量 L1 门禁

离线初始化并再次打开临时状态目录，然后运行只读监管命令；退出时清理目录：

```sh
(
set -e
state_dir=$(mktemp -d)
trap 'rm -rf "$state_dir"' EXIT
node --input-type=module -e 'import { ControlStore } from "./control_store.ts"; for (let i = 0; i < 2; i++) { const store = new ControlStore(process.argv[1]); store.close(); }' "$state_dir"
node cli.ts status --state-dir "$state_dir" --json
node cli.ts works --state-dir "$state_dir" --json
node cli.ts frictions --state-dir "$state_dir" --json
rm -rf "$state_dir"
trap - EXIT
)
```

提交前执行完整 L1 门禁，其中包括生产装配的 `vertical_e2e.test.ts` 与 `e2e_verify.test.ts`：

```sh
npm ci --prefer-offline && npm run typecheck && npm run check && npm test
git diff --check
```

高并发 CPU 负载下若 `native_runtime.test.ts` 子进程夹具偶发超时，严禁修改或放宽超时；应在低负载下以原参数复跑全量 `npm test`，确认零失败。

## 红线与证据记录

严禁读取或输出任何 `settings*.json`、真实凭据、Token、Cookie 或 LaunchAgent 环境值；严禁在本机启动或修改生产 LaunchAgent，或访问生产 Relay。

在 PR 中记录命中层级（L1）、Node.js 版本、基线与 HEAD SHA、每条命令及退出码和实测通过数。 [仓库协作约定](../../../../AGENTS.md)
