# Inbox and deliveries

The inbox shows how webhook events were routed and whether their delivery was confirmed. The operator can narrow the list by match state, inspect a decision, read every delivery ACK, and open the receiving transaction.

## Sub-features

- `inbox-counters` (`inbox-processed`) shows `已订阅 1 · 无人订阅 2 · 已投递 1 · 需关注 1` and the three webhook events.
- `subscribed-filter` (`filter-subscribed`) narrows to the one subscribed `issue_comment · created` record.
- `attention-filter` (`filter-attention`) narrows to the record whose delivery expired.
- `route-decision` (`route-decision`) opens the route rationale on an unsubscribed event.
- `delivery-ack` (`delivery-ack`) opens the confirmed subscribed delivery and shows the `ACK 已确认`, `ACK 已过期`, and `ACK 待确认` badges.
- `delivery-jump` (`delivery-to-transaction`) reaches the transaction that received the event.

## How to get to it (user POV)

- Choose `收件箱与投递` in the console navigation.
- Under `收件匹配状态`, choose `全部`, `已订阅`, `需关注`, `无人订阅`, or `已投递`.
- Expand `路由决定 · 1` or `投递记录 · 3` within the matching card. Use `查看事务` inside the expanded delivery record.

## Driving it with verify-web-console

Preconditions:

- Doctor reports `healthy`. The fixture includes a REVIEW route for the open PR, an acknowledged delivery for `issue_comment · created`, and an expired plus an unconfirmed delivery on the same event.

- **Read the list.** Run `.agents/skills/verify-web-console/scripts/verify-web-console drive --feature inbox-deliveries`. The counters read `已订阅 1 · 无人订阅 2 · 已投递 1 · 需关注 1`. The delivered comment card shows `投递 ACK 已确认` and the unsubscribed open-PR card shows `路由 REVIEW`.
- **Apply the match filters.** `已订阅` leaves one record; `需关注` also leaves one record because its second delivery carries `stale = 1`.
- **Inspect the decision and ACKs.** `无人订阅` plus `路由决定 · 1` shows `Verify pull_request.opened`. `已投递` leaves one comment card whose `投递记录 · 3` disclosure shows `ACK 已确认`, `ACK 已过期`, and `ACK 待确认`.
- **Open the receiver.** The same command follows the first delivery's `查看事务` button and captures the receiving `pull_request.opened` transaction.

## Gotchas

- The triggering comment and receiving transaction have distinct identities. The confirmed delivery targets the open-PR transaction.
- The disclosure now holds three `查看事务` buttons in delivery order. Use the first one, which belongs to the acknowledged delivery.
- Select the disclosure by its exact `投递记录 · 3` name because cards can contain more than one transaction button.
- The list reloads asynchronously on every filter change. Wait for the expected card before counting records.
