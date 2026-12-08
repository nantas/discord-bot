# Overview and global timeline

The opening view shows the live connection, relay cursor, inbox and transaction counters, execution slots, the v2 committed projection (works, parked HumanGate waits, and external effects), the live Active Ledger, and the global timeline. Operators can narrow the timeline to outbound messages or recorded ledger entries, jump to the associated transaction from a slot holder row or a timeline card, and open a work's committed projection from the `WorkIndex 投影` table.

## Sub-features

- `overview-live-ledger` — `实时连接` in the banner, `持久化 3 · 已确认 3`, the inbox and transaction counters, `执行槽位` as `2 / 2` with the `停滞 1` badge, the `槽位占用` table with both live lease holders (`comment2-fix` in `等待审批` with `done` and `停滞`, `openpr01-fix` in `运行中`), and the live Active Ledger at the manifest version with three entries including the queued `fixture/queue · PR #7` row.
- `slots-to-transaction` — follows the stalled holder's transaction button into the `issue_comment.created` detail.
- `timeline-message-filter` — `发出消息` shows one Discord message, one regular `Worker 回调`, and one `Worker 心跳` for 40 persisted heartbeats that share a partition.
- `timeline-latest-heartbeat-receipt` — the folded heartbeat card's `Raw JSON` drawer carries `requestId` `verify-heartbeat-40`, the last beat of the run.
- `timeline-to-transaction` — the callback card's `查看事务` button opens the `issue_comment.created` transaction.
- `timeline-ledger-filter` — `控制面总账` leaves only ledger-category cards, and scrolling the window reaches the ledger-only `Ledger-only routing decision.` record from `01:00`.
- `overview-v2-projection` — `WorkIndex 投影` reads its counts from `fixture.json`, lists the parked gate with `询问操作者`, `pi.tool`, its payload hash prefix, and its target SHA, and lists every committed work identity.
- `works-gate-detail` — the gate work's button opens `Works 与 Effects` with the work detail: the parked gate row paired with its target SHA, the `pi.tool` task in `驻留等待` waiting on `human_gate`, the `结果未知` effect, the committed `等待操作者批准` transcript entry, the hostile effect body rendered as text with no image element anywhere on the page, and its fixture local path replaced by `[LOCAL PATH]`.
- `works-handoff-filter` — `已交接` narrows the work list to the handed-off work, drops the parked work, and the effects panel keeps the reconciled `effect-receipt` row in `已收回执`.

## How to get to it (user POV)

- Open the console URL or choose `总览与全局时间线` from the console navigation.
- Read the `执行槽位` stat and the `槽位占用` table above `Active Ledger`, then use the holder's transaction button or the ledger's object link to jump into a transaction.
- Choose `发出消息` or `控制面总账` under `时间线分类`, then `查看事务` on a card or `Raw JSON` on the heartbeat.
- Read `WorkIndex 投影` above `Active Ledger`, then open a work from its identity button. `Works 与 Effects` pairs the work list with the selected work's committed tasks, gates, effects, and child transcript.

## Driving it with verify-web-console

Preconditions:

- Doctor reports `healthy`. The fixture has three acknowledged inbox records, four transactions, two live leases against a limit of two with one stalled, a live ledger one revision ahead of the persisted checkpoint, and three committed v2 works (one running, one parked on a HumanGate, one handed off) with open, unknown, and receipt effects recorded in `fixture.json`. The parked work models the real Pi shape: a `waiting` generation that depends on a `sleeping` `pi.tool` task, and a committed gate row that points at that tool task. The unknown effect carries a synthetic local absolute path.

- **Open the overview.** Run `.agents/skills/verify-web-console/scripts/verify-web-console drive --feature overview-timeline`. The opening page shows `实时连接`, `持久化 3 · 已确认 3`, and the Active Ledger cell `Confirm comment scope`. The ledger header reads `台账版本 <live version> · 3 项` with the queued row in `排队中`. The `执行槽位` stat reads `2 / 2` and `停滞 1`; the `槽位占用` table has a header row and exactly two holder rows. Record `sseConnected` from the banner and the SSE status from `report.json`.
- **Follow a slot holder.** Click `comment2-fix` in `槽位占用`. The console switches to the transaction center and shows the `fixture/console · PR #42` detail with `issue_comment.created`.
- **Filter the timeline.** Choosing `发出消息` shows a Discord message, a regular `Worker 回调`, and one `Worker 心跳`; the heartbeat shows `独立审查`, `运行中`, `review`. Open its `Raw JSON` drawer to confirm the latest receipt is `verify-heartbeat-40`, then use the callback's `查看事务` button to open the `issue_comment.created` transaction.
- **Read the ledger.** Choosing `控制面总账` lists phase, approval, dispatch, and route records. Every mounted card carries the `控制面总账` badge, before and after the driver scrolls the timeline window by one client height per attempt until the ledger-only `Ledger-only routing decision.` card appears.
- **Read the committed projection.** `WorkIndex 投影` shows the `Works 3 · 活跃 1 · 等待门禁 1 · …` header, the parked gate row, and the three work identities. Clicking the parked work opens `Works 与 Effects` on its detail: the gate row with target SHA and the parked `pi.tool` task in `驻留等待` on `human_gate`, the unknown effect with its local path replaced by `[LOCAL PATH]`, the committed transcript, and the hostile effect body as text with no page image. Choosing `已交接` drops the parked work and keeps the reconciled receipt effect.

## Gotchas

- `发出消息` also appears as a transaction tab. In the overview, use the button in `时间线分类`.
- Heartbeat folding partitions `callback_receipts` by `transactionId`, `role`, `sessionId`, and `generation`, ordered by `created_at` then `rowid`. A beat is a heartbeat only when its receipt holds integer `leaseUntil` and `version` plus text `phase` and `status`; within one partition, consecutive beats whose `phase`, `status`, and `version` are equal collapse to the last of the run, so the card links `verify-heartbeat-40`. A beat whose state differs from its successor stays visible.
- The timeline window is virtualized. The ledger-only record is the oldest entry, so the driver scrolls by one client height per attempt instead of jumping to the end, which would reset the window to the top.
- The slot usage comes from `counts_slot = 1 AND lease_until > now`. The fixture clock is fixed, so the leases stay live for the whole run.
- Three panels render above the timeline. Scope assertions to `WorkIndex 投影`, `Active Ledger`, or `槽位占用` rather than the first table on the page.
- The v2 projection is derived on every read from committed `work_index`, `effects`, the optional committed gate table, and Pi Durable tasks and entries. It never reads the Active Ledger runtime, so the ledger revision and its queued admission cannot change it.
- A parked HumanGate is the committed gate row joined to its own `task_id`, never a guess from the parent's wait: Pi keeps the owning generation `waiting` on its child while the `ask_operator`/`apply_change` tool task `sleeping` on the gate signal. A `waiting` task without a committed gate is ordinary dependency progress (`active`), a `sleeping` task without a gate is `waiting-time`, and only a committed gate row yields `waiting-gate`.
- New v2 text (task inputs, effect summaries and receipts, gate and transcript previews) hides known secrets and local absolute paths (`[LOCAL PATH]`) and is always rendered as text.
