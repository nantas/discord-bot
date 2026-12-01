# Overview and global timeline

The opening view shows the live connection, relay cursor, Active Ledger, and global timeline. Operators can narrow the timeline and jump to the associated transaction.

## Sub-features

- `live-overview` shows the running connection, relay counts, and active waiting reason.
- `message-filter` shows outbound Discord and Worker callback events.
- `timeline-jump` opens the selected event's transaction.

## How to get to it (user POV)

- Open the console URL or choose `总览与全局时间线` from the console navigation.
- Choose `发出消息` under `时间线分类`, then `查看事务` on the `Worker 回调` card.

## Driving it with verify-web-console

Preconditions:

- Doctor reports `healthy` and the fixture has three acknowledged inbox records and one waiting ledger entry.

- **Open and filter.** Run `.agents/skills/verify-web-console/scripts/verify-web-console drive --feature overview-timeline`. The opening page shows `实时连接`, `持久化 3 · 已确认 3`, and `Confirm comment scope`. Choosing `发出消息` leaves the two outbound events.
- **Follow the callback.** The same command uses the callback's `查看事务` button and captures the `issue_comment.created` transaction header.

## Gotchas

- `发出消息` also appears as a transaction tab. In the overview, use the button in `时间线分类`.
- Timeline cards load asynchronously. Wait for the named heading and record the browser SSE status.
