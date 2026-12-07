# Hourly Buckets

Bucket Manager lists current and historical UTC hours and shows the selected hour's persisted ledger, dialogue, and startup documents. The `Bucket 类型` switch adds a `频道对话 Bucket` view that opens one four-hour dialogue window with its scoped Pi conversation.

## Sub-features

- `bucket-list` — three hours: current `2026-01-01T03:00:00Z`, historical `2026-01-01T02:00:00Z`, and ledger-only `2026-01-01T01:00:00Z`.
- `bucket-initial-detail` — the current hour's header, its persisted ledger checkpoint, the startup document, and the current conversation all fit the first 1440×900 screen with the page at its top.
- `startup-document-body` — the readable `fixture.startup` body `Inspect the persisted review.`.
- `historical-bucket` — the preceding hour's own conversation.
- `sqlite-ledger-hour` — `本小时控制面总账` records for an hour without a bound conversation.
- `ledger-to-transaction` — the persisted ledger's `查看事务` opens the `issue_comment.created` review transaction.
- `dialogue-bucket-list` — the `频道对话 Bucket` card with the window start, parent channel, and allowed repositories.
- `channel-dialogue` — the channel dialogue transcript with its user and assistant entries.

## How to get to it (user POV)

- Choose `Bucket 管理` and then `查看详情` on the `2026-01-01T03:00:00Z`, `2026-01-01T02:00:00Z`, or `2026-01-01T01:00:00Z` card.
- Use `查看事务` inside the current hour's `本周期台账` table to follow the review.
- Switch `Bucket 类型` to `频道对话 Bucket` and choose `查看频道对话` on the `2026-01-01T00:00:00Z` card.

## Driving it with verify-web-console

Preconditions:

- Doctor reports `healthy`. The current fixture Bucket has a bound conversation, a persisted ledger checkpoint of two entries taken before the queued admission, 15 recorded ledger entries in the hour, and startup documents. The live Active Ledger shown in the Overview is one revision ahead with three entries. The previous hour has a separate conversation. The ledger-only hour has one recorded routing entry. One dialogue bucket is bound on a `bucket_schedule.ts` window boundary with two Pi entries.

- **Read the current hour.** Run `.agents/skills/verify-web-console/scripts/verify-web-console drive --feature hourly-buckets`. The list shows exactly three hour cards. Opening the current hour shows `Confirm comment scope`, the startup body `Inspect the persisted review.`, and the chat line `Bucket review is ready for inspection.` The header reads `总账条目 15 · 台账版本 <persisted version> · 台账条目 2 · 对话记录 2 · 文档 3`, and `本周期台账` holds exactly those two rows; the review row pairs `等待审批`, `等待审批`, and `Confirm comment scope`.
- **Measure the first screen.** At 1440×900 the driver requires the persisted ledger table, the startup document body, and the chat line to fit the first screen with the page at its top (`startupDocumentFullyInViewport` is `true`). At 1024×768 and 390×844 the same metrics are recorded and the sections may continue below the fold.
- **Read history and return.** The same command opens the previous hour and checks `Historical bucket handoff.`, opens the ledger-only hour and checks `Ledger-only routing decision.` without the legacy session UI, then reopens the current hour.
- **Follow the ledger.** Inside `本周期台账`, the row containing `Confirm comment scope` offers `查看事务`, which opens the `issue_comment.created` transaction.
- **Open the channel dialogue.** `频道对话 Bucket` shows one card for `2026-01-01T00:00:00Z` with `100000000000000010 · fixture/console`. `查看频道对话` opens `频道对话 · 2026-01-01T00:00:00Z` and `频道对话记录` lists `Summarize the channel discussion.` and `Channel discussion is ready for review.`

## Gotchas

- The current hour is fixed in the fixture. Use the seeded UTC label rather than wall time.
- The persisted ledger is a checkpoint, not the live ledger. The fixture checkpoints the hour before admitting the queued transaction so the bucket's first screen stays compact, and the Overview journey separately asserts the three-entry live ledger. `fixture.json` records both versions; `hourly_buckets.ledger_version` carries the persisted one.
- Two ledger rows each offer `查看事务`. Scope the click to the row that contains `Confirm comment scope`, and prove the destination by its trigger badge because all persisted rows share the PR #42 title.
- **Timezone display.** `dialogue_buckets.utc_hour` stores the boundary that `bucket_schedule.ts` computes for the Beijing 8-window schedule. The fixture row `2026-01-01T00:00:00Z` is the four-hour `08:00 至 12:00（UTC+8）` window, but the console renders only the raw UTC window key. It does not show the Beijing window label, so the journey asserts the UTC string and never a local-time label. Product UI changes for local labels are out of scope for this verification skill.
