# Reflect the Payment State When an Order Is Created

**Trigger:** commercetools publishes `OrderCreated` or `OrderCreatedFromRecurringOrder`; Pub/Sub pushes it to `POST /orderSubscriber/`.
**Modules involved:** order-subscriber (reads data the processor wrote).
**Outcome:** `Order.paymentState` set to `Paid` or `Pending` on an order paid through this connector whose state was unset; otherwise nothing.

## Happy Path

1. Decode the base64 body and classify (creation test message, message type, order id) — `order-subscriber/src/controllers/order.controller.ts:20-47`; `order-subscriber/src/validators/message.validator.ts:20-47`
2. Fresh `GET` of the order with `paymentInfo.payments[*]` expanded — never the payload's stale snapshot — `order-subscriber/src/clients/order.client.ts:44-52`
3. Guard: state must be unset — `order-subscriber/src/clients/order.client.ts:64-71`
4. Keep the connector's payments by `paymentInterface` — `order-subscriber/src/clients/order.client.ts:73-80,229-232`
5. Resolve the target, reading only payments that carry the connector binding and have no `Refund` or `CancelAuthorization` in `Success` or `Pending` (below, *bound*): if any of **our** bound payments has `Charge/Success`, `Paid` only when the order's bound `Charge/Success` (any connector, order currency) cover `taxedPrice.totalGross ?? totalPrice`, else nothing; otherwise `Pending` if any of our bound payments has `Authorization/Pending`; a `Charge/Success` on an unbound payment is ignored and logged (warn when nothing is written, info otherwise) — `order-subscriber/src/clients/order.client.ts:84-93`; `order-subscriber/src/guard.ts:279-302`
6. `changePaymentState` with the read version — `order-subscriber/src/clients/order.client.ts:263-298`
7. 204 — `order-subscriber/src/controllers/order.controller.ts:49-52`

## Error Paths

| Condition | Behavior | File |
| --- | --- | --- |
| No data / undecodable / ignored type | 204 (a retry cannot help) | `order-subscriber/src/controllers/order.controller.ts:24-47` |
| Already set, or not ours | 204, logged with reason | `order-subscriber/src/clients/order.client.ts:64-80` |
| Settled charges do not cover the gross | Nothing written; 204, warn for manual review, with the ids of any payment left out because it was refunded, or canceled after its charge | `resolveOrderForWrite`, `order-subscriber/src/clients/order.client.ts` |
| A payment of ours was refunded, or canceled after its charge, and no other payment of ours holds a charge, awaits capture or awaits funds | Nothing written; 204, warn ("its payment was refunded or canceled") with `revertedPaymentIds` | `resolveOrderForWrite`, `order-subscriber/src/clients/order.client.ts` |
| Authorization without a charge (manual capture), a canceled authorization, or a pending authorization only on unbound payments | 204, info, with the reason | `order-subscriber/src/clients/order.client.ts:154-160`, reason text in `unwrittenReason` |
| 409 on write | re-resolve from a fresh read and post once more | `order-subscriber/src/clients/order.client.ts:267-279` |
| Any other write failure | 500 → Pub/Sub redelivers | `order-subscriber/src/controllers/order.controller.ts:53-64` |

## Notes

- Exists because for a card the order is created after the money settles, so the webhook path has no order to write to (`order-subscriber/src/guard.ts:210-216`).
- Rules: `business-rules/order-payment-state.md` Rule 6 "The subscriber records what is true at `OrderCreated`, onto an empty field only" (it also holds the fresh read, `Paid` outranking `Pending`, and an authorization without a charge leaving the order unset), Rule 7 "The subscriber decides involvement from this connector's payments only", Rule 9, and `business-rules/order-subscription.md` Rule 4 "Only order-creation messages are acted on", Rule 5 "Ignored and undecodable messages are acknowledged".
