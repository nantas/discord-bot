# 本机 Durable Agent 运维

## 适用范围与授权边界

适用于 macOS Aqua 登录会话中的原生 Bot、用户 LaunchAgent、Herdr 和事件账本。记录实例、LaunchAgent 标签、症状和预期结果。A 类只读检查可直接执行。启停、回收活终端、账本变更和发版属于 E 类，按批准范围执行。 [领域门禁](../SKILL.md#domain-gates) · [密钥与证据红线](../SKILL.md#redlines)

## 日常只读巡检

1. 在 Aqua 登录用户的仓库根目录运行 `node --version` 和 `command -v node hc gh`。确认 Node.js 24。请操作者核对 LaunchAgent 的 Node 路径、PATH、登录 Keychain、Magpie 回环服务和工作区信任。用 `stat` 只查文件元数据，确认操作者提供的实例文件为当前用户拥有的 `0600` 普通文件，父目录与绝对 `stateDir` 均为私有目录。用 `df -h "$state_dir"` 查可用空间。
2. 运行下列两条命令。实例监听端口偏离默认值时为两条命令传入 `--base-url http://127.0.0.1:<端口>`。用 `health` 核对退出码、ready、日志可读性、快照和 SSE。核对 `deploy` 和 `runtime` 的发布 ID 与 SHA 是否一致，以及 `runtime.pid` 是否与 LaunchAgent 的 PID 一致。默认部署根可由 `--deploy-root` 或 `DISCORD_BOT_DEPLOY_ROOT` 覆盖。旧服务没有 `runtime` 时显示 `unavailable_pre_rollout`，迁入 dist 后重新核对。用 `audit` 核对槽位、Herdr 终端和未完事务。生产验收以实际日志窗口和控制台数据为准。

   ```bash
   node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs health
   node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs audit --markdown
   ```

3. 对照全局及咨询槽位用量、槽位持有者、`stalledSince` 和 `stallReason`。全部槽位被停滞事务占满时，`health` 判为不健康。排队时看 `queuePosition` 与 `queueBlockReason`。运行时对无活跃子终端的空闲或已结束回合给 60 秒宽限，`blocked` 为 30 秒，`error` 为 15 秒。确认退出另走退避和连续崩溃熔断。60 分钟无语义进展也会停滞并释槽。`audit` 的 `stalled_running` 是即时对账结果，结合运行时判据判断是否需要恢复。 [#69](https://github.com/nantas/discord-bot/pull/69) · [故障恢复协议](../../../../docs/architecture/control-execution-protocol.md#单事务串行与故障恢复)

## 受控上线与服务重启

- 从开发仓查看目标 SHA、当前发布和可回滚版本。默认分支是 `origin/main`，查看计划只查询远端，实际发布会抓取对应分支。可通过 `--sha <ref>` 指定本地提交、标签或远端跟踪分支，通过 `--repo-root` 选开发仓。CLI 对非回滚发布的计划预览和 `--apply` 都强制要求 `--expected-sha <40-hex>`，省略、格式错误或与解析结果不符均以非零退出。获得授权后用同一个完整 SHA 执行下列第二条命令。

  ```bash
  verify=.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs
  node "$verify" rollout --expected-sha "$approved_sha"
  node "$verify" rollout --apply --expected-sha "$approved_sha"
  ```

- 若不兼容的回滚导致已加载的 LaunchAgent 停止或反复崩溃，可在获准前向部署时加 `--allow-stopped`；仍须提供获批准的完整 `--expected-sha`。该选项不适用于回滚。
- 使用实际的 `--label`，必要时加 `--deploy-root`、`--stdout-log`、`--stderr-log` 和 `--base-url`。默认保留最新 5 个版本及当前、切换前版本，可用 `--retain` 调整至至少 2 个。核对新 PID、`deploy` 和 `runtime` 的 SHA 与发布 ID、`readySeen`、完整日志窗口内的零错误及快照、SSE。失败时检查 `autoRolledBack`、`restoredRelease` 和 `rollbackHealthy`。
- 用 `node "$verify" rollout --rollback` 查看回滚计划。`--rollback` 免除部署 SHA 要求，并拒绝 `--expected-sha`。默认选择当前版本以外最新的有效发布，可用 `--release <id>` 精确选择，或用 `--sha <40-hex>` 选择该 SHA 下最新的可用版本。获准后使用相同参数加 `--apply`，并核对恢复后的 PID、SHA 和健康。也可直接运行 `<deploy-root>/current/.agents/skills/discord-bot-domain/scripts/e2e-verify.mjs` 中的 `rollout --rollback`，省略 `--repo-root`。标签仍已加载但进程已停止时，回滚会切换版本并启动服务。
  [独立发布目录](../../../../docs/native-runtime.md#独立发布目录) · [首次迁移](../../../../docs/native-runtime.md#从开发-checkout-迁移)
- 只重启已加载服务时，用 `launchctl kill SIGTERM "$agent"` 请求退出，其中 `agent` 为 `gui/$(id -u)/<标签>`。确认原 PID 退出。仅当 launchd 未自动拉起时，执行 `launchctl kickstart "$agent"`。用 `health` 核对新 PID 和就绪。服务尚未加载时，按原生运行手册安装。离线维护走下方账本流程。 [用户 LaunchAgent 模板](../../../../docs/native-runtime.md#用户-launchagent-模板)
- 确认新 PID 就绪后观察 60 秒，再运行 `health` 和 `audit --markdown`。复核执行槽正常分配或释放。用账本只读检查对照待确认的 `runner-launch` 是否已结算、进入有理由的恢复状态或仍在协议宽限内。记录未收敛的事务 ID 和原因，先对账原启动意图。

## Herdr 终端对账与安全回收

| `audit` 分类 | 处置 |
| --- | --- |
| `active` | 保留。工作中的终端或有活跃子终端的活终端需要保护 |
| `stalled_running` | 保留。按宽限、槽位和启动意图核对调度结果，再走在线恢复 |
| `reclaimable_parked` | 确认事务处于等待或已终结，并对账未确认启动和子终端。核实后执行获授权的回收 |
| `reclaimable_finished` | 核实终端已退出且归属匹配后，执行获授权的 `hc rm <地址>` |
| `unknown` 或清单不可用 | 保留并补证据。看到 `terminalBindingConflict` 时先对账相互冲突的归属 |

快照有行数上限。事务缺席时先从账本确认归属和状态。优先让控制面完成已登记的回收。需人工回收时，先核对地址、名称、工作目录和实例创建时间，再立即复读清单确认没有新的工作或子终端。对获准回收的活终端执行 `hc kill <地址> && hc rm <地址>`。复跑 `audit` 确认终端已移除。保留磁盘上的 Pi session 与 worktree，恢复时优先用 `--session` 续接。 [Herdr 回收协议](../../../../docs/architecture/control-execution-protocol.md#herdr-终端回收)

## SQLite 账本巡检、在线恢复与授权离线清理

**只读。** 用 `lsof -p <pid>` 定位该进程打开的 `events.sqlite3`，只查看匹配项。通过 `sqlite3 -readonly` 检查。游标对账读取 `event_cursor` 的 `persisted` 和 `acknowledged`。事件沿同一 Delivery 核对 `event_inbox` 落盘、ACK 和路由收据。事务沿同一 ID 核对 Phase、代际、checkpoint 和待确认副作用。检查未结算启动时，筛选 `transaction_effects.kind = 'runner-launch' AND receipt IS NULL`，只取事务 ID 与创建时间。 [Relay 对账](relay-ops-and-verify.md#消费与游标对账)

**在线恢复或取消。** 由获授权的操作者自持操作员口令，在回调监听端口调用 `POST /v1/operator/transactions/retry` 或 `POST /v1/operator/cancel`。按协议提交当前事务 ID、`generation` 和 `version`，重试另带恢复证据，取消另带原因。副作用结果未知时先核对原收据，协议要求人工决定时先取得对应审批。事后核对原绑定或 checkpoint 是否继续推进，或取消收据和槽位释放是否落盘。 [操作员协议](../../../../docs/architecture/control-execution-protocol.md#单事务串行与故障恢复)

**授权离线清理。** 仅在在线接口无法处理时使用。

1. 列出每组的事务 ID、代际、版本、取消原因及预计影响，逐组取得授权。
2. 用 `launchctl bootout "$agent"` 卸载实例并等待原 PID 退出，确认账本无写入进程。记录同一 LaunchAgent 的 plist 路径供恢复。
3. 设 `umask 077`，在操作者控制的私有目录使用 SQLite `.backup` 取得一致副本，确认副本可读且完整，再开始写入。
4. 从原库只读查询取得 relay 游标：`SELECT consumer_id, cursor_value FROM event_cursors WHERE delivery_id = 'relay:cursor'`。停止或移交工作一律通过控制面：Discord `/stop <workId> [handoff]`，或代码中的 `HerdrExecutor.stop(workId, "handed_off" | "stopped")`。等待确认的事项用 `/gates` 核对后由授权人员决定。版本变化或调用失败时停止该组并报告已处理的项。禁止直接使用 SQL 更新或删除 `works`、`gates`、`effects` 行。 [ControlStore](../../../../control_store.ts) · [HerdrExecutor](../../../../herdr_executor.ts)
5. 用 `launchctl bootstrap "gui/$(id -u)" "$plist"` 加载原实例。复跑 `health` 和 `audit --markdown`，核对新 PID、已取消事务、其余事务和槽位。仅在私下向操作者交付备份完整路径。对外证据只写脱敏路径和核验结果。

## 审查运行器会话排障

用已确认的 `state_dir` 和事务 ID 查询会话代际。下面只读脚本通过 `transaction_sessions.piSession` 在 `worker-sessions/` 下匹配会话文件。只投影模型标识、工具名、回调路径和工具错误标记，不打印命令、请求头、结果正文或其他 transcript 内容。保留脱敏结果，原文件留在本机。

```bash
python3 - "$state_dir" "$transaction_id" <<'PY'
import json, re, sqlite3, sys
from pathlib import Path

state = Path(sys.argv[1]).resolve()
with sqlite3.connect((state / "events.sqlite3").as_uri() + "?mode=ro", uri=True) as db:
    sessions = db.execute(
        "SELECT generation, piSession FROM transaction_sessions "
        "WHERE transactionId = ? AND piSession IS NOT NULL ORDER BY generation, started_at",
        (sys.argv[2],),
    ).fetchall()

header = re.compile(r"(?i)\bBearer\s+[^\s\"']+")
token = re.compile(r"(?i)\b(?:gh[pousr]_[a-z0-9_]+|github_pat_[a-z0-9_]+|dcb_cap_[a-z0-9_-]+)")
callback = re.compile(r"/v1/callbacks/(phase|heartbeat|subscriptions|approvals|deliveries/ack)\b")

def emit(*parts):
    line = " ".join(map(str, parts))
    print(token.sub("[REDACTED]", header.sub("Bearer [REDACTED]", line)))

for generation, session in sessions:
    if not re.fullmatch(r"[a-f0-9-]{36}", session):
        continue
    for file in (state / "worker-sessions").glob("*/*.jsonl"):
        if file.is_symlink() or not file.is_file() or not (file.name == session + ".jsonl" or file.name.endswith("_" + session + ".jsonl")):
            continue
        with file.open(encoding="utf-8") as stream:
            for line in stream:
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if record.get("type") == "model_change":
                    model = f'{record.get("provider")}/{record.get("modelId")}'
                    if re.fullmatch(r"[\w./-]{1,120}", model):
                        emit(generation, "model", model)
                if record.get("type") != "message":
                    continue
                message = record.get("message", {})
                if message.get("role") == "toolResult":
                    emit(generation, "tool error" if message.get("isError") else "tool result")
                if message.get("role") == "assistant" and isinstance(message.get("content"), list):
                    for item in message["content"]:
                        name = item.get("name", "")
                        if item.get("type") == "toolCall" and re.fullmatch(r"[a-z_]{1,30}", name):
                            match = callback.search(str(item.get("arguments", {}).get("command", "")))
                            emit(generation, name, match[0] if match else "")
PY
```

用同一代际的终端和控制面回执区分模型选择、审查发布、回调校验与最终交接问题。Git、Issue、PR 和日志只能记录脱敏证据。

## REVIEW 实机隔离验收

在 bot 工作树运行下列命令。需要 macOS 本机 Pi、Herdr、Magpie、Git 和 jq。目标仓须有本机 `origin/<baseBranch>` 基线及带一级标题的 `README.md`。仓内有 `uv.lock` 时，先在目标仓准备匹配的 `.venv`。验收复制该环境到沙箱，再用冻结锁定文件离线核验。缺少依赖时返回离线准备失败。

```bash
node .agents/skills/discord-bot-domain/scripts/e2e-verify.mjs live-review --workflow dwbonk-design --timeout 240 --model magpie/group/workhorse
```

若还需运行其他 `live-*` 场景，等本条前台命令退出后再启动下一条。`--model` 覆盖本次测试的模型选择。

该命令为 PR #999001 生成仅修改 README 注释的小改动，运行真实 Lead、回调和审查结算。Pi 使用独立配置和沙箱，只能连接本机 Magpie 与本次回调端口。GitHub 查询及 review 由本地 `gh` 模拟器处理，Discord 和生产账本不接入。成功时检查模型、冻结提交、已发布收据和交接，失败时返回脱敏轨迹。退出前回收本次终端和临时目录。

## 本机环境与代码修复

- 隔离工作树位于 `~/projects/worktrees/<repo>/<branch-sanitized>`。Pi 提示未受信时，请操作者检查 `~/.pi/agent/trust.json` 中覆盖该工作树的父目录信任。 [仓库治理规则](../../../../AGENTS.md#治理规则)
- Homebrew 升级 `gh` 后，从新 Pi 会话检查 `command -v gh` 与 `gh --version`，使 `pi-gh-identity` 重新安装会话 shim。
- 转代码修复时记录失败环节、脱敏复现、预期结果和已确认的副作用。用自造配置复跑受影响的验收。 [领域验证矩阵](../SKILL.md#verification)
