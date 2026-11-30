# Inbox and deliveries

The inbox shows how webhook events were routed and whether their delivery was confirmed. The operator can inspect a decision or open the receiving transaction.

## Sub-features

- `route-decision` opens the route rationale on an unsubscribed event.
- `delivery-ack` opens a confirmed subscribed delivery.
- `delivery-jump` reaches the transaction that received the event.

## How to get to it (user POV)

- Choose `收件箱与投递` in the console navigation.
- Under `收件匹配状态`, choose `无人订阅` for route decisions or `已投递` for delivery acknowledgements.
- Expand `路由决定 · 1` or `投递记录 · 1` within the matching card. Use `查看事务` inside the expanded delivery record.

## Driving it with verify-web-console

Preconditions:

- Doctor reports `healthy`. The fixture includes a REVIEW route for the open PR and an acknowledged delivery for `issue_comment · created`.

- **Inspect the decision and ACK.** Run `.agents/skills/verify-web-console/scripts/verify-web-console drive --feature inbox-deliveries`. The unsubscribed open event shows `Verify pull_request.opened` in the expanded route. The delivered filter leaves one comment card and its disclosure shows `ACK 已确认`.
- **Open the receiver.** The same command follows the disclosure's `查看事务` button and captures the receiving `pull_request.opened` transaction.

## Gotchas

- The triggering comment and receiving transaction have distinct identities. The confirmed delivery targets the open-PR transaction.
- Select the disclosure by name because cards can contain more than one transaction button.
