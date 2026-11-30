# Hourly Buckets

Bucket Manager lists current and historical UTC hours and shows the selected hour's persisted ledger, dialogue, and startup documents.

## Sub-features

- `current-bucket` shows the persisted review row and current conversation.
- `startup-document` shows the readable `fixture.startup` body.
- `historical-bucket` shows the preceding hour's own conversation.
- `ledger-jump` opens the transaction from the persisted ledger.

## How to get to it (user POV)

- Choose `Bucket 管理` and then `查看详情` on the `2026-01-01T03:00:00Z` or `2026-01-01T02:00:00Z` card.
- Use `查看事务` inside the current hour's `本周期台账` table to follow the review.

## Driving it with verify-web-console

Preconditions:

- Doctor reports `healthy`. The current fixture Bucket has a bound conversation, a persisted ledger entry, and startup documents. The previous hour has a separate conversation.

- **Read the current hour.** Run `.agents/skills/verify-web-console/scripts/verify-web-console drive --feature hourly-buckets`. Opening the current hour shows `Confirm comment scope`, the startup body `Inspect the persisted review.`, and the chat line `Bucket review is ready for inspection.` All three fit vertically in the first 1440×900 viewport with the page at its top.
- **Read history and return.** The same command opens the previous hour and checks `Historical bucket handoff.` It reopens the current hour and uses the ledger's transaction button to display the review.

## Gotchas

- The current hour is fixed in the fixture. Use the seeded UTC label rather than wall time.
- At 1024×768 and 390×844 the document or detail sections can continue below the fold. First-screen metrics are recorded at every size and the initial wide desktop screen is the above-fold assertion.
