# Transaction scene

The transaction center distinguishes work created by separate events and displays its location, current Phase, Herdr status, runner generations, approvals, worker conversation, and sent receipts.

## Sub-features

- `transaction-list` — all four transactions with distinct trigger, generation, short ID, and machine-readable timestamp: `pull_request.synchronize` (`fixture/queue · PR #7`, gen 1, `#queue4-f`, `03:45:05`), `issue_comment.created` (gen 2, `#comment2`, `03:45:03`), `pull_request.closed` (gen 3, `#closepr3`, `03:45:02`), and `pull_request.opened` (gen 1, `#openpr01`, `03:45:00`).
- `filter-queued` — `排队中` leaves the queued transaction with `排队第 2 位 · 槽位已满`.
- `filter-waiting-approval` — `等待审批` leaves the comment transaction whose card shows the status and `Confirm comment scope`, and opens its detail.
- `herdr-status` — `Herdr 状态` pairs `终端状态 live`, `回合状态 done`, `回合 3`, `运行子终端 0`, the three distinct timestamps `观测时间 03:45:00`, `最近进展 03:44:00`, `停滞起点 03:43:00`, and `停滞原因 回合结束后未提交状态`.
- `session-history` — `会话历史` lists two runner generations: gen 1 with `pi-session-old`, `durable-old`, `runner_exited`, and gen 2 with `durable-current` still open.
- `approval-context` — `Phase 与回执时间线` shows the replied `pr-review` approval in `已消费` and the pending `work` approval in `等待审批`, both for `maintainers` with the IDs recorded in `fixture.json`, plus one `审批审计` card linked to the replied approval's ID with `accepted`, `reply`, and `fixture-evidence`.
- `worker-tool-result` — four worker turns, with the tool result exposed under `工具详情`.
- `scene-actions` — navigation and copy controls in one action bar with safe external links.
- `sent-messages` — `发出消息 (2)` shows the Discord update and the redacted Worker callback.
- `phase-and-receipts` — the Phase receipt timeline shows the redacted Worker callback alongside the approval context.

## How to get to it (user POV)

- Choose `事务中心` in the console navigation or follow a transaction jump from the timeline, inbox, a slot holder, or a Bucket ledger.
- Filter with `事务状态`, then find `issue_comment.created` under `fixture/console · PR #42` and choose `查看详情`.
- Inspect `Herdr 状态` and `会话历史` in the detail header, then switch between `Worker 对话`, `发出消息 (2)`, and `Phase 与回执时间线`.

## Driving it with verify-web-console

Preconditions:

- Doctor reports `healthy`. The disposable fixture has four transactions, a queued row with `queue_position=2` and `queue_block_reason=slots_full`, a waiting-approval comment transaction with a replied and a pending approval plus one audit row, Herdr fields, a stalled lease, and two runner generations. The comment transaction has a committed worker transcript and two sent records. Launch records the fixture's own expectations (hashed approval IDs, Herdr values, ledger versions) in `fixture.json`; the journey reads them from the launch receipt instead of trusting the page.

- **Compare the list.** Run `.agents/skills/verify-web-console/scripts/verify-web-console drive --feature transactions-scene`. All four cards are mounted in the sidebar window, which scrolls because four cards exceed its height. Each card stays inside the sidebar horizontally and shows the expected event, generation, short ID, and date.
- **Filter queue and approvals.** `排队中` leaves the queued transaction and renders `排队第 2 位 · 槽位已满`. `等待审批` leaves the comment transaction and its card shows the status and `Confirm comment scope`.
- **Read the header.** Each `Herdr 状态` label is read together with its value and compared with the manifest: `live`, `done`, turn `3`, `0` active children, the observation, progress, and stall clocks in `HH:MM:SS` UTC, and the stall reason. `会话历史` lists two generations with `pi-session-old`, `durable-old`, `runner_exited`, and `durable-current`.
- **Read the approvals.** `Phase 与回执时间线` shows two `审批组` cards. Their `审批号` values must equal the manifest's replied and pending IDs, their `范围`, `审批组`, and `状态` must match the seeded scopes, group, and lifecycle, and the pending card carries `Confirm comment scope`. The single `审批审计` card must reference the replied approval's ID with `accepted`, `reply`, and `fixture-evidence`.
- **Inspect work and receipts.** The same command expands the `Scope reviewed.` tool result, verifies four worker turns with no standalone `会话` card, measures all six scene controls, checks the GitHub and Discord links, and captures `发出消息 (2)` plus `Phase 与回执时间线`.

## Gotchas

- Duplicate PR titles are expected. Scope `查看详情` by the trigger badge.
- The queued transaction belongs to `fixture/queue` PR #7, so its card shows that object instead of `fixture/console · PR #42`.
- With four transactions the sidebar window scrolls by design; the proof asserts horizontal containment for every card plus the window's scroll range, and page-level capture still rejects nested scrolling inside the cards themselves.
- `等待审批` appears twice in the waiting card and twice in a ledger row (Phase and status). Assert on card text or on individual cells instead of a single exact match.
- The product renders the finished-child array as an empty `结束子终端` cell. The journey asserts only that the label is present; `运行子终端` is the asserted child count.
- Approval IDs are hashes computed by the store, so the journey reads them from `fixture.json` instead of hardcoding them or trusting the page.
- Worker rows load when the region approaches the viewport. On narrow screens the page may need to scroll to load the transcript.
