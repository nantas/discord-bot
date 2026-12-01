# Web Console verification map

Use this index to select the user paths to verify. Each linked recipe identifies the controls, fixtures, and proof for its journey.

## Baseline preconditions

- Start the disposable loopback fixture with `.agents/skills/verify-web-console/scripts/verify-web-console launch`.
- Require `.agents/skills/verify-web-console/scripts/verify-web-console doctor` to report `healthy` for the same checkout and `VERIFY_DIR`.
- Use installed Google Chrome and Python Playwright from the same active Python environment as the CLI.
- The fixture contains PR #42 events, a confirmed delivery, two hourly Buckets, and worker and outbound records. The current fixture hour is `2026-01-01T03:00:00Z`.

## Driving conventions

- Run each recipe from the checkout root. The driver opens a fresh browser context per feature and viewport.
- Use accessible names, roles, and visible text for user actions. Inspect the DOM for geometry, link attributes, and drawer content disposal.
- Follow links and jumps inside the console. Check external links by inspecting the displayed destination.
- Keep the run's `VERIFY_DIR` consistent. Cleanup preserves proof written outside that directory.

## Proof and skip reporting

- Capture the UI before and after a significant action, including an ARIA snapshot and PNG.
- Record feature ID, viewport, browser responses, and checkpoint name with each proof. Use `report.json` to find the corresponding artifact files.
- Verify persisted values by their visible read-side behavior. The journeys cover seeded deliveries and receipts without sending real messages.
- Report any unreachable path with its command and unmet precondition. A run that failed or was skipped supplies no passing proof for that path.

## Feature entry contract

Each feature starts with an H1 and a short description, followed by these four H2 sections in order.

1. `Sub-features` identifies the visible behaviors.
2. `How to get to it (user POV)` describes the console entry points.
3. `Driving it with verify-web-console` starts with `Preconditions:` and pairs each action with a command and observable result.
4. `Gotchas` records constraints that affect the proof.

## Features

- [Overview and global timeline](overview-timeline.md) covers the live ledger, message filtering, and transaction jumps.
- [Inbox and deliveries](inbox-deliveries.md) covers route decisions, delivery acknowledgements, and transaction jumps.
- [Transaction scene](transactions-scene.md) covers same-PR identity, worker tools, message receipts, and scene controls.
- [Hourly Buckets](hourly-buckets.md) covers current and historical detail, the persisted ledger, startup documents, and chat.
- [Raw JSON and layout](raw-json-and-layout.md) covers redaction, drawer opening and closing, and responsive layout.
