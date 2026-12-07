# Web Console verification map

Use this index to select the user paths to verify. Each linked recipe identifies the controls, fixtures, checkpoint names, and proof for its journey.

## Baseline preconditions

- Start the disposable loopback fixture with `.agents/skills/verify-web-console/scripts/verify-web-console launch`.
- Require `.agents/skills/verify-web-console/scripts/verify-web-console doctor` to report `healthy` for the same checkout and `VERIFY_DIR`.
- Use installed Google Chrome, `lsof`, and a Python interpreter with Playwright 1.49 or newer. When the interpreter lacks it, `drive` re-runs itself through `uv run --with 'playwright>=1.49' python3`; Doctor prints which resolution applies.
- The fixture contains:
  - PR #42 events `pull_request.opened`, `issue_comment.created`, and `pull_request.closed`, plus a queued `pull_request.synchronize` on `fixture/queue` PR #7 (`queue_position=2`, `queue_block_reason=slots_full`).
  - Two live `counts_slot=1` leases on `openpr01-fixture` (running) and `comment2-fixture` (waiting-approval, stalled), against the default limit of 2.
  - One subscribed delivery on `pull_request.opened` for `issue_comment.created`, and two extra ACK rows on that event: an expired delivery and an unconfirmed delivery.
  - A replied approval plus a pending `work` approval with one `approval_audit` row on `comment2-fixture`, which also carries `hc_*` Herdr fields, `stalled_since`, `stall_reason`, and two `transaction_sessions` generations.
  - Three UTC hours `03:00` (current, bound conversation plus persisted ledger), `02:00` (historical conversation), and `01:00` (ledger-only).
  - One `dialogue_buckets` row on the `bucket_schedule.ts` Beijing 8-window boundary `2026-01-01T00:00:00Z` (08:00 Asia/Shanghai) bound to a synthetic conversation.
  - 40 folded worker heartbeats and a redaction-bearing worker callback with a long unbroken value.
  - The current fixture hour is `2026-01-01T03:00:00Z`.

## Driving conventions

- Run each recipe from the checkout root. The driver opens a fresh browser context per feature and viewport.
- Use accessible names, roles, and visible text for user actions. Inspect the DOM for geometry, link attributes, and drawer content disposal.
- Follow links and jumps inside the console. Check external links by inspecting the displayed destination.
- Keep the run's `VERIFY_DIR` consistent. Cleanup preserves proof written outside that directory.

## Proof and skip reporting

- Capture the UI before and after a significant action, including an ARIA snapshot and PNG.
- Record feature ID, viewport, browser responses, and checkpoint name with each proof. Use `report.json` to find the corresponding artifact files.
- Verify persisted values by their visible read-side behavior. The journeys cover seeded deliveries, slots, approvals, receipts, and dialogue without sending real messages.
- Report any unreachable path with its command and unmet precondition. A run that failed or was skipped supplies no passing proof for that path.

## Feature entry contract

Each feature starts with an H1 and a short description, followed by these four H2 sections in order.

1. `Sub-features` identifies the visible behaviors and their checkpoint names.
2. `How to get to it (user POV)` describes the console entry points.
3. `Driving it with verify-web-console` starts with `Preconditions:` and pairs each action with a command and observable result.
4. `Gotchas` records constraints that affect the proof.

Checkpoint names are part of this contract. Every name in `report.json` matches exactly one sub-feature below; changing a journey means changing its document in the same commit.

## Features

- [Overview and global timeline](overview-timeline.md) covers the live connection, execution slots, the Active Ledger, message and ledger filters, and transaction jumps.
- [Inbox and deliveries](inbox-deliveries.md) covers match filters, route decisions, delivery ACK states, and transaction jumps.
- [Transaction scene](transactions-scene.md) covers same-PR identity, queued and waiting-approval filters, Herdr status, session history, approval context, worker tools, message receipts, and scene controls.
- [Hourly Buckets](hourly-buckets.md) covers current and historical detail, the persisted ledger, startup documents, chat, and one ledged channel dialogue bucket.
- [Raw JSON and layout](raw-json-and-layout.md) covers redaction, drawer opening, closing and Escape focus return, and responsive layout.
