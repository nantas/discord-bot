# Transaction scene

The transaction center distinguishes work created by separate events and displays its location, current Phase, Herdr status, runner generations, approvals, worker conversation, and sent receipts.

## Sub-features

- `transaction-list` (`transaction-list`) shows all four transactions with distinct trigger, generation, short ID, and machine-readable timestamp: `pull_request.synchronize` (`fixture/queue · PR #7`, gen 1, `#queue4-f`), `issue_comment.created` (gen 2, `#comment2`), `pull_request.closed` (gen 3, `#closepr3`), and `pull_request.opened` (gen 1, `#openpr01`).
- `queued-filter` (`filter-queued`) shows `排队中` with `排队第 2 位 · 槽位已满`.
- `waiting-approval-filter` (`filter-waiting-approval`) shows `等待审批` with its waiting reason.
- `herdr-status` (`herdr-status`) shows `Herdr 状态` with terminal state, turn state, turn, child terminals, observation time, last progress, stall start, and stall reason.
- `session-history` (`session-history`) shows `会话历史` with two runner generations: a closed generation with `runner_exited` and the active generation.
- `approval-context` (`approval-context`) shows the replied and pending approval plus the `审批审计` record in `Phase 与回执时间线`.
- `worker-dialogue` (`worker-tool-result`) displays actual worker turns and exposes the tool result in `工具详情`.
- `scene-actions` (`scene-actions`) shows navigation and copy controls in one action bar.
- `sent-and-phase` (`sent-messages`, `phase-and-receipts`) shows the Discord update, Worker callback, and Phase receipt timeline.

## How to get to it (user POV)

- Choose `事务中心` in the console navigation or follow a transaction jump from the timeline, inbox, a slot holder, or a Bucket ledger.
- Filter with `事务状态`, then find `issue_comment.created` under `fixture/console · PR #42` and choose `查看详情`.
- Inspect `Herdr 状态` and `会话历史` in the detail header, then switch between `Worker 对话`, `发出消息 (2)`, and `Phase 与回执时间线`.

## Driving it with verify-web-console

Preconditions:

- Doctor reports `healthy`. The disposable fixture has four transactions, a queued row with `queue_position=2` and `queue_block_reason=slots_full`, a waiting-approval comment transaction with a replied and a pending approval plus one audit row, Herdr fields, a stalled lease, and two runner generations. The comment transaction has a committed worker transcript and two sent records.

- **Compare the list.** Run `.agents/skills/verify-web-console/scripts/verify-web-console drive --feature transactions-scene`. All four cards are mounted in the sidebar window, which scrolls because four cards exceed its height. Each card stays inside the sidebar horizontally and shows the expected event, generation, short ID, and date.
- **Filter queue and approvals.** `排队中` leaves the queued transaction and renders `排队第 2 位 · 槽位已满`. `等待审批` leaves the comment transaction and its card shows the status and `Confirm comment scope`.
- **Read the header.** `查看详情` shows `Herdr 状态` with `live`, `done`, the turn, child-terminal counts, timestamps, `停滞起点`, and `回合结束后未提交状态`. `会话历史` lists two generations with `pi-session-old`, `durable-old`, `runner_exited`, and `durable-current`.
- **Read the approvals.** `Phase 与回执时间线` shows two `审批组` cards: the replied `pr-review` approval in `已消费` and the pending `work` approval in `等待审批` with `Confirm comment scope`. The `审批审计` card reports `accepted`, `reply`, and `fixture-evidence`.
- **Inspect work and receipts.** The same command expands the `Scope reviewed.` tool result, verifies four worker turns with no standalone `会话` card, measures all six scene controls, checks the GitHub and Discord links, and captures `发出消息 (2)` plus `Phase 与回执时间线`.

## Gotchas

- Duplicate PR titles are expected. Scope `查看详情` by the trigger badge.
- The queued transaction belongs to `fixture/queue` PR #7, so its card shows that object instead of `fixture/console · PR #42`.
- With four transactions the sidebar window scrolls by design; the proof asserts horizontal containment for every card plus the window's scroll range, and page-level capture still rejects nested scrolling inside the cards themselves.
- `等待审批` appears twice in the waiting card (status pill and Phase pill). Assert on the card text instead of a single exact match.
- The finished-child list is a JSON array, which the UI renders as an empty cell. Only the `结束子终端` label is asserted.
- Worker rows load when the region approaches the viewport. On narrow screens the page may need to scroll to load the transcript.
