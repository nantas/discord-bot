# Transaction scene

The transaction center distinguishes work created by separate events for the same PR and displays its location, current Phase, worker conversation, and sent receipts.

## Sub-features

- `same-pr-identity` shows distinct trigger, generation, short ID, and machine-readable timestamp on all three cards.
- `scene-actions` shows navigation and copy controls in one action bar.
- `worker-dialogue` displays actual worker turns and exposes the tool result in `工具详情`.
- `sent-and-phase` shows the Discord update, Worker callback, and Phase receipt timeline.

## How to get to it (user POV)

- Choose `事务中心` in the console navigation or follow a transaction jump from the timeline, inbox, or a Bucket ledger.
- Find `issue_comment.created` under `fixture/console · PR #42` and choose `查看详情`.
- Inspect `前往处理现场`, expand the worker tool result, and switch between `发出消息 (2)` and `Phase 与回执时间线`.

## Driving it with verify-web-console

Preconditions:

- Doctor reports `healthy`. The disposable fixture has three PR #42 transactions and the comment transaction has a committed worker transcript and two sent records.

- **Compare and open.** Run `.agents/skills/verify-web-console/scripts/verify-web-console drive --feature transactions-scene`. All three cards fit in the sidebar and show the expected event, generation, short ID, and date.
- **Inspect work.** The same command opens the comment transaction, expands the `Scope reviewed.` tool result, and verifies four worker turns with no standalone `会话` card. It measures all six scene controls and checks the GitHub and Discord links.
- **Check receipts.** The same command opens `发出消息 (2)` and `Phase 与回执时间线` and captures the Discord update and redacted callback where applicable.

## Gotchas

- Duplicate PR titles are expected. Scope `查看详情` by the trigger badge.
- Worker rows load when the region approaches the viewport. On narrow screens the page may need to scroll to load the transcript.
- The sidebar proof checks all three card bounds against the sidebar bounds. The page can extend below the viewport.
