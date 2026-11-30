# Raw JSON and responsive layout

The Raw JSON drawer displays a redacted committed record and clears the rendered payload when closed. Layout checks cover narrow and wide viewports.

## Sub-features

- `raw-open` renders valid redacted JSON with a long unbroken value.
- `raw-close` restores focus, closes the drawer, and clears the body.
- `raw-escape` closes the drawer with the keyboard and clears the body again.
- `responsive-layout` checks horizontal overflow and extra scrollbars in result cards.

## How to get to it (user POV)

- Open `事务中心`, then `查看详情` for `issue_comment.created`, then `发出消息 (2)`.
- Choose the `Raw JSON` button inside the Worker callback card.
- Choose `Close details` or press Escape to dismiss the drawer.

## Driving it with verify-web-console

Preconditions:

- Doctor reports `healthy`. The worker callback fixture contains a synthetic redaction marker and a long unbroken value.

- **Read the record.** Run `.agents/skills/verify-web-console/scripts/verify-web-console drive --feature raw-json-and-layout`. The open drawer renders valid JSON with a redacted summary. Its panel and JSON body have no horizontal overflow.
- **Dismiss and repeat.** The same command captures close and Escape separately. The drawer has no retained payload and the close button returns focus to its opener.
- **Compare widths.** Inspect the PNGs and `report.json` for 1440×900, 1024×768, and 390×844. Page width equals the viewport width and mounted result cards have no nested vertical scrolling.

## Gotchas

- Many views expose `Raw JSON`. Use the callback card to exercise the fixture's redaction and long value.
- The dialog may scroll vertically when the value wraps. The recorded checks require zero horizontal overflow.
