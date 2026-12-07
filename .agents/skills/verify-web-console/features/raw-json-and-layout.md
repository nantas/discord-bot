# Raw JSON and responsive layout

The Raw JSON drawer displays a redacted committed record and clears the rendered payload when closed. Layout checks cover narrow and wide viewports.

## Sub-features

- `callback-before-open` — the Worker callback card is fully laid out at each viewport before the drawer opens; page width equals the viewport width and mounted result cards have no nested vertical scrolling.
- `raw-drawer-open` — valid redacted JSON with a long unbroken value and no horizontal overflow in the panel or the JSON body.
- `raw-drawer-closed` — `Close details` closes the drawer, clears the body, and returns focus to the opener.
- `raw-drawer-escape` — Escape closes the drawer, clears the body, and returns focus to the opener as well.

## How to get to it (user POV)

- Open `事务中心`, then `查看详情` for `issue_comment.created`, then `发出消息 (2)`.
- Choose the `Raw JSON` button inside the Worker callback card.
- Choose `Close details` or press Escape to dismiss the drawer.

## Driving it with verify-web-console

Preconditions:

- Doctor reports `healthy`. The worker callback fixture contains a synthetic redaction marker and a long unbroken value.

- **Read the record.** Run `.agents/skills/verify-web-console/scripts/verify-web-console drive --feature raw-json-and-layout`. The open drawer renders valid JSON with the redacted summary `Worker callback [REDACTED]`, the redacted long value, no synthetic secret, and no digest. Its panel and JSON body have no horizontal overflow.
- **Dismiss with the button.** `Close details` closes the drawer, clears the payload, and returns focus to the opener.
- **Dismiss with the keyboard.** Reopening and pressing Escape closes the drawer, clears the payload, and returns focus to the opener as well.
- **Compare widths.** Inspect the PNGs and `report.json` for 1440×900, 1024×768, and 390×844. Page width equals the viewport width and mounted result cards have no nested vertical scrolling at every checkpoint.

## Gotchas

- Many views expose `Raw JSON`. Use the callback card to exercise the fixture's redaction and long value.
- The dialog may scroll vertically when the value wraps. The recorded checks require zero horizontal overflow.
- Focus return is asserted for both dismissal paths. A close button that restores focus but an Escape handler that does not is a regression, not a documentation gap.
