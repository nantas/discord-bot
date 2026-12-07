# Overview and global timeline

The opening view shows the live connection, relay cursor, inbox and transaction counters, execution slots, Active Ledger, and the global timeline. Operators can narrow the timeline and jump to the associated transaction from either the ledger or a slot holder row.

## Sub-features

- `live-overview` (`overview-live-ledger`) shows `实时连接`, `持久化 3 · 已确认 3`, the inbox and transaction counters, the Active Ledger row for `Confirm comment scope`, and `Worker 回调` in the timeline.
- `execution-slots` (`overview-live-ledger`) shows `执行槽位` as `2 / 2` with the `停滞 1` badge, and the `槽位占用` table with both live lease holders: `comment2-fix` in `等待审批` with `done` and `停滞`, and `openpr01-fix` in `运行中`.
- `slot-jump` (`slots-to-transaction`) follows the stalled holder's transaction button into the `issue_comment.created` detail.
- `message-filter` (`timeline-message-filter`, `timeline-latest-heartbeat-receipt`) shows outbound Discord messages, regular Worker callbacks, and the latest receipt for each run of repeated heartbeats.
- `timeline-jump` (`timeline-to-transaction`) opens the selected event's transaction.
- `ledger-filter` (`timeline-ledger-filter`) narrows the timeline to `控制面总账` entries and shows the ledger-only `01:00` routing record with no transaction.

## How to get to it (user POV)

- Open the console URL or choose `总览与全局时间线` from the console navigation.
- Read the `执行槽位` stat and the `槽位占用` table above `Active Ledger`, then use the holder's transaction button or the ledger's object link to jump into a transaction.
- Choose `发出消息` under `时间线分类`, then `查看事务` on the `Worker 回调` card. Choose `控制面总账` to read recorded ledger entries.

## Driving it with verify-web-console

Preconditions:

- Doctor reports `healthy` and the fixture has three acknowledged inbox records, four transactions, two live leases against a limit of two, and one stalled lease.

- **Open the overview.** Run `.agents/skills/verify-web-console/scripts/verify-web-console drive --feature overview-timeline`. The opening page shows `实时连接`, `持久化 3 · 已确认 3`, and the Active Ledger cell `Confirm comment scope`. The `执行槽位` stat reads `2 / 2` and `停滞 1`; the `槽位占用` table has a header row and exactly two holder rows. Record `sseConnected` from the banner and the SSE status from `report.json`.
- **Follow a slot holder.** Click `comment2-fix` in `槽位占用`. The console switches to the transaction center and shows the `fixture/console · PR #42` detail with `issue_comment.created`.
- **Filter the timeline.** Choosing `发出消息` shows a Discord message, a regular `Worker 回调`, and one `Worker 心跳` for 40 persisted heartbeats; the heartbeat shows `独立审查`, `运行中`, `review`. Open its `Raw JSON` drawer to confirm the latest receipt is `verify-heartbeat-40`, then use the callback's `查看事务` button to open the `issue_comment.created` transaction.
- **Read the ledger.** Choosing `控制面总账` lists phase, approval, dispatch, and route records. The driver scrolls the timeline window until the ledger-only `Ledger-only routing decision.` card appears and checks its `控制面总账` badge.

## Gotchas

- `发出消息` also appears as a transaction tab. In the overview, use the button in `时间线分类`.
- Timeline cards load asynchronously and the window is virtualized. The ledger-only record is the oldest entry, so the driver scrolls the timeline window by one client height per attempt instead of jumping to the end, which would reset the window to the top.
- The slot usage comes from `counts_slot = 1 AND lease_until > now`. The fixture clock is fixed, so the leases stay live for the whole run.
- Two tables render above the timeline. Scope assertions to the `Active Ledger` or `槽位占用` section rather than the first table on the page.
