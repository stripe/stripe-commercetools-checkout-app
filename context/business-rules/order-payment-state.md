# Order Payment State

How a Stripe event becomes a commercetools state, on both of the two axes that exist — and which of
them this connector owns. `Order.paymentState` has two writers: the processor (on Stripe webhooks) and
the order-subscriber (on order creation); the rules below include the guards that keep them from
overwriting each other.

---

## The two axes

Confusing these is the single most common mistake in this area, so they are named before any rule.

| | `Payment.transactions[].state` | `Order.paymentState` |
| --- | --- | --- |
| Values | `Initial \| Pending \| Success \| Failure` | `BalanceDue \| Pending \| Paid \| CreditOwed \| Failed` |
| Written by | `StripeEventConverter.populateTransactions()` | `reflectOrderPaymentStateBestEffort()` (processor) and `writeOrderPaymentState()` (order-subscriber) |
| Mapping lives in | `stripeEventConverter.ts` (see `webhook-handling.md` Rule 3) | `ORDER_PAYMENT_STATE_BY_EVENT` in `utils.ts` (processor); `resolveTargetPaymentState()` in `order-subscriber/src/guard.ts` |
| Source of truth? | **Yes** | No. A projection of the Payment. |
| `requires_action` reaches it for | **bank transfer only** | **every payment method** |

They are separate objects with separate gates. See Rule 3 below for why that asymmetry is deliberate.

---

## Rule 1: commercetools never derives `Order.paymentState` — someone must write it

**What:** `Order.paymentState` changes only through the `changePaymentState` update action.
commercetools does **not** derive it from the linked Payment's transactions, and commercetools
Checkout creates the order **without** setting it. There is no Checkout Application setting or
platform toggle that finalizes it.

**Why:** commercetools assigns this to the merchant explicitly — *"The process to capture funds after
an Order is created is a business decision and your responsibility, as a merchant"*, and *"it's your
responsibility to use Subscriptions to monitor payment outcomes and react accordingly"*
(commercetools Checkout → Payments lifecycle).

**Invariant:** if neither a merchant process nor this connector writes it, `paymentState` stays
unset (`null`) forever, regardless of what the Payment's transactions say.

**Implementation:** `processor/src/services/stripe-payment.service.ts:2315-2424` →
`reflectOrderPaymentStateBestEffort()`; the write itself is `postOrderPaymentState()` (`:2711-2726`,
action at `:2722`). The write uses raw `paymentSDK.ctAPI.client.orders()`.
The order-subscriber writes the same action (`order-subscriber/src/clients/order.client.ts:287-298`).

---

## Rule 2: The connector owns the order state only for asynchronous rails

**What:** the processor writes a **terminal** `paymentState` (`Paid`/`Failed`) only when it owns that
order. Ownership requires either:

1. `order.paymentState === 'Pending'` — only this connector writes that, so it is our mark; **or**
2. the CT Payment carries an `Authorization/Pending` — written only by async rails (the converter's
   `processing`/`requires_action` cases, and the confirm gate's `PENDING` outcome).

A synchronous card payment satisfies neither, so **the processor** deliberately writes nothing for it.
That no longer means the order stays unset, because the `order-subscriber` records `Paid` for it at
`OrderCreated` instead (Rule 6). The processor declining and the order being unwritten are two
different statements.

**Why:** for an async rail the money lands **days** later with no session in existence — nothing but
the webhook can close the loop.

**Invariant:** a payment that never produced an `Authorization/Pending` never gets its order's
`paymentState` written to a terminal state by the processor — `writeOrderPaymentState` is reached with a
non-`Pending` target only after `connectorOwnsOrderPaymentState()` returns `true`.

**Implementation:** `processor/src/services/stripe-payment.service.ts:2509-2520` →
`connectorOwnsOrderPaymentState()`; applied at `:2356-2371`. Signal 2 depends on the call order in
Rule 8.

---

## Rule 3: `requires_action` reflects the order for every method, but books a transaction for bank transfer only

**What:** the two axes are gated differently, on purpose.

- `reflectOrderPaymentStateBestEffort()` is called for **all** `payment_intent.requires_action`
  events — card 3DS, Boleto, Blik, redirect methods, bank transfer, and **ACH microdeposits
  (`verify_with_microdeposits`)**. The ACH-microdeposits case confirms this rule's design: its
  `next_action.type` is **not** matched by `isBankTransferNextAction()`, so it books **no**
  payment-axis authorization (the Payment stays `Authorization/Initial`), yet the **order** axis still
  reflects it generically to `Pending` — exactly the asymmetry this rule describes.
- `processStripeEvent()` still receives `requires_action` **only** when
  `isBankTransferNextAction()` holds.

**Why:** a `requires_action` means the shopper committed to pay and an intermediate step stands in
the way. That makes the **order** pending for every method. Whether a pending **authorization** should
also be booked is the narrower question, and there the answer is still bank-transfer-only.

**Invariant:** widening `isBankTransferNextAction()` to serve the order axis is forbidden. The order
axis must never be routed through that predicate, and the transaction axis must never skip it. In
the `requires_action` case the reflection call is unconditional and precedes the predicate.

**Implementation:** `processor/src/routes/stripe-payment.route.ts` — the
`reflectOrderPaymentStateBestEffort()` call sits **above** the
`if (!isBankTransferNextAction(...))` guard in the merged
`requires_action`/`partially_funded` case. Predicate: `processor/src/utils.ts:84-87`.

---

## Rule 5: `Paid` is authoritative; the transition is monotonic

**What:** `shouldTransitionOrderPaymentState(current, target)` is the only place the processor's
decision is made.

| current ↓ / target → | `Pending` | `Paid` | `Failed` |
| --- | --- | --- | --- |
| unset | ✅ | ✅ | ✅ |
| `Pending` | ❌ no-op | ✅ | ✅ |
| `Failed` | ❌ | ✅ allowed here; on the webhook route Rule 2 normally refuses it first | ❌ no-op |
| `Paid` | ❌ | ❌ no-op | ❌ **never downgraded** |

**Why:** Stripe guarantees neither ordering nor exactly-once delivery, and redelivers for up to three
days. Three cells carry the weight:

- **`Paid` → `Failed` is refused.** Stripe emits `payment_intent.payment_failed` when a shopper's
  first card attempt is declined and a later attempt succeeds on the *same* PaymentIntent.
- **`Failed` → `Paid` is allowed, but the webhook route normally does not reach it.** A bank transfer
  whose instructions expired can still be funded if the wire was already in flight. Money is the fact;
  the timeout was a prediction. This function only allows the move. On the webhook route the ownership
  check of Rule 2 normally refuses it first, after a `payment_failed` as well as after a `canceled`:
  both turn the `Authorization/Pending` into `Failure`, so neither ownership signal is left. The order
  stays `Failed`, with an info log (`Order paymentState not owned by the connector`), and **needs a
  manual `Paid`**.
- **`Pending` only onto an unset order** — it is the weakest state and must never overwrite a
  resolved one. This is also why `Pending` needs no ownership check. A `requires_action` redelivered
  after settlement therefore cannot move a resolved order back to pending.

The diagonal (`current === target`) is a no-op so a redelivered event issues no redundant
`changePaymentState`, avoiding a version bump and a pointless 409 window against a concurrent writer.

**Invariant:** pure and total — no I/O, no clock, no `Stripe.Event`. `shouldTransitionOrderPaymentState('Paid', t)`
is `false` for every `t`; `(current, 'Pending')` is `true` only when `current` is falsy; `(x, x)` is
`false`. A write that loses a 409 is re-decided from a fresh read of the order, **never** a replay of
the original body.

**Implementation:** `processor/src/utils.ts:155-160` → `shouldTransitionOrderPaymentState()` (diagonal
`:156`, `Paid` row `:157`, `Pending` column `:158`); applied at
`processor/src/services/stripe-payment.service.ts:2346-2354`.

---

## Rule 6: The subscriber records what is true at `OrderCreated`, onto an empty field only

**What:** on every `OrderCreated` (and `OrderCreatedFromRecurringOrder`) for an order paid through this
connector, the `order-subscriber` reads the order **fresh**, resolves the payment's own transactions to
a state, and writes it — but only when `paymentState` is unset.

| At the moment the order is created | → `paymentState` |
| --- | --- |
| any of our payments **carrying the connector binding and not refunded or canceled** has a `Charge/Success` **and the charges of the order's payments of that kind cover its gross total** (Rules 7, 9) | `Paid` |
| any of our payments of that kind has a `Charge/Success` but those charges do **not** cover the gross | **nothing written** — manual review (Rule 9) |
| else, any of our **bound** payments that was not refunded or canceled has an `Authorization/Pending` | `Pending` |
| else, a payment of ours was refunded, or canceled after its charge | **nothing written** — warn, manual review; info when another payment of ours is authorized and awaits capture (Rule 9) |
| else (`Authorization/Success` with no charge — manual capture) | **nothing written** |
| else (only failures, no transactions, unexpanded, or only unbound payments) | **nothing written**; an ignored unbound `Charge/Success` is logged at warn |

`Paid` outranks `Pending` rather than being checked after it; for a retried checkout the precedence
is load-bearing.

**Why:** this is the only writer that can see a card. The order is created **after** a card settles
(measured 333/701/877 ms), so the processor's `succeeded` handler finds no order, gets a single
lookup attempt for a terminal target, and skips — and nothing else ever fires. The subscriber runs
on `OrderCreated`, by which point the order provably exists and the payment is readable.

**The read must be fresh, never the message payload.** The Pub/Sub snapshot's `paymentState` is always
empty on `OrderCreated`, but between the message and now the webhook path may already have written
`Paid`; guarding against the payload would see empty and overwrite a real state
(`order-subscriber/src/clients/order.client.ts:24-39`). The decoded message type carries no
`paymentState` at all (`order-subscriber/src/validators/message.validator.ts:4-8`) and `classify()`
returns only an order id (`:37-40`).

**Manual capture is deliberately unwritten.** Under `STRIPE_CAPTURE_METHOD=manual` a card arrives
authorized but not captured. `Paid` would be false and `Pending` misdescribes it — nothing is awaited
from the shopper; the merchant simply has not captured. This is the one case where "the merchant
process decides" is honest, because the merchant is the actor. `BalanceDue` is the commercetools
state that fits and stays out of scope (see *What this deliberately does not do*). Adding it is a
product decision. Deployments observed so far run `automatic`, but the value is
configurable, so the case is reachable in the field.

**Invariant:** the subscriber **never changes an existing `paymentState`** — it reflects onto an
empty field and never transitions: a write is attempted only when `shouldWritePending(order.paymentState)`
is `true` on the **freshly read** order. This is why Rule 5's lattice is not duplicated in that module:
there is no matrix to drift, only "what is true right now". Both race directions resolve without it —
if the processor writes first the subscriber finds the field occupied and skips; if the subscriber
writes `Paid` and `succeeded` arrives later, Rule 5 sees `Paid → Paid` and no-ops.

**Implementation:** `order-subscriber/src/guard.ts:279-302` → `resolveTargetPaymentState()` (what is
true: `Paid` first, then `Pending`, then nothing) and `:26` →
`shouldWritePending()` (is the field free); applied in `order-subscriber/src/clients/order.client.ts:44-106`
→ `resolveOrderForWrite()` — fresh read with payments expanded `:47-51`, guard `:65-71`, then the
`paymentInterface` filter `:73-80` (Rule 7), so a sibling connector's rail can never decide our write.

At `OrderCreated`, by rail:

| Rail | Transactions at `OrderCreated` | `paymentState` |
| --- | --- | --- |
| card, no 3DS | `Authorization/Success` + `Charge/Success` | `Paid` |
| card, 3DS challenge authenticated | same, behind a dead `Authorization/Initial` | `Paid` |
| Amazon Pay (redirect, shopper returned) | same | `Paid` |
| bank transfer | `Authorization/Pending` | `Pending` → `Paid` on funding |
| declined then retried on the same cart | `Authorization/Failure` + settled attempt | `Paid` |
| manual capture (synthetic) | `Authorization/Success`, no charge | not written |
| redirect abandoned | — | **no order exists at all** |

A **completed** redirect rail behaves exactly like a card — not a third category; only an *abandoned*
one is, and it produces no order. A **declined** attempt produces no order either, which is intended,
so `Failed` is not a state a **synchronously-declined** checkout order reaches — no order exists to
mark. It **is** reached by **async** rails whose order was already created before the debit resolved:
an ACH debit returning `insufficient_funds`/`no_account` after the pending window leaves an order the
processor marks `Failed` via `payment_intent.payment_failed`, consistent with the Axis-1 table above.

**`paymentMethodInfo.method` is filled for asynchronous rails too:** the service resolves the type
from the PaymentIntent's `payment_method` and passes it in, generically for every rail rather than for
bank transfer alone (`processor/src/services/stripe-payment.service.ts:2023-2047`). An unresolved
method stays `undefined` rather than `''`.

---

## Rule 7: The subscriber decides involvement from this connector's payments only

**What:** only payments whose `paymentMethodInfo.paymentInterface` equals `'checkout-stripe'` decide
**whether** the subscriber writes and whether the state is `Pending` — and among them only those that
carry the connector binding; an order with none of them is skipped. Coverage for `Paid` is the one
exception — it is summed over **every** expanded payment of the order that carries the connector
binding, whatever its interface (Rule 9); a payment without the binding counts neither for
involvement, nor for coverage, nor for `Pending`. The same holds for a bound payment that was refunded
or canceled (`paymentWasReverted`): our refunded payment gives no involvement even when a sibling
connector's charge covers the order.

**Why:** `OrderCreated` is delivered for every order in the project, including other connectors' and
hand-made ones (`order-subscriber/src/constants.ts:25-38`). Returning all matches rather than the first
is deliberate: a retried checkout leaves several payments on one order, and `payments[0]` would judge
the order by whichever attempt happens to be first (`order.client.ts:217-228`).

**Invariant:** `resolveTargetPaymentState` receives the interface-filtered set as `ourPayments`, an empty
filtered set returns without writing, and a sibling connector's charge with no charge of ours writes
nothing.

**Implementation:** `order-subscriber/src/clients/order.client.ts:73-80` (filter and skip), `:229-232`
(`ourPayments`), `:243-244` (`allExpandedPayments`, coverage only, filtered by the binding in
`order-subscriber/src/guard.ts:279-302`); constant
`order-subscriber/src/constants.ts:39`.

---

## Rule 8: Order reflection runs before the payment update on every event that has both

**What:** in every webhook case block that calls both, `reflectOrderPaymentStateBestEffort()` is called
**before** `processStripeEvent()`.

**Why:** ownership signal 2 (Rule 2) reads the `Authorization/Pending` that `processStripeEvent()` →
`transitionPendingAuthorizationToSuccess()` flips to `Success` on `payment_intent.succeeded`
(`processor/src/routes/stripe-payment.route.ts`; `stripe-payment.service.ts:2504-2507`).

**Invariant:** in each case block of the webhook route, the reflection call precedes `processStripeEvent`.

**Implementation:** `processor/src/routes/stripe-payment.route.ts` (`succeeded`/`charge.succeeded`),
(`processing`/`canceled`/`payment_failed`), (`requires_action`/`partially_funded`).

---

## Rule 9: `Paid` is written only when settled money covers the order's gross total

**What:** neither writer stamps `Paid` unless the settled amount, in the order's currency, is at least
the order's tax-inclusive gross (`order.taxedPrice?.totalGross ?? order.totalPrice`). Coverage counts
the `Charge/Success` of **every** payment on the order (split tender), not only ours — **but only on
payments that carry the connector binding**. A `Charge/Success` on an unbound payment counts neither
for involvement nor for coverage, and is logged (`Charge/Success ignored: its payment does not carry
the connector binding`) after the decision — at warn only when nothing is written (manual review), at
info when `Paid` or `Pending` is written anyway. A split tender whose other leg is unbound is left
unwritten (manual review).

**Refunded or canceled payments do not count.** A bound payment with a `Refund` or a
`CancelAuthorization` in `Success` or `Pending` (`paymentWasReverted`) is left out whole, partial
refunds included; nothing is subtracted.

The settled amount is sourced differently per writer:

- **Processor (async rails, settlement webhook):** our leg is the settling PaymentIntent's
  `amount_received` (the route reflects **before** our `Charge/Success` is persisted, Rule 8), plus the
  persisted `Charge/Success` of the order's **other** payments that carry the binding and were not
  refunded or canceled. `amount_received` does not drop after a refund, so the processor first reads our
  own payment: if it was refunded or canceled, or the read fails three times, `Paid` is not written.
- **Order-subscriber (`OrderCreated`):** the sum of persisted `Charge/Success` across all expanded
  payments that carry the binding and were not refunded or canceled, since the charge is already written
  by then.

On undercoverage, nothing is written; the result is left for manual review. The processor warns and
returns; the subscriber logs at **warn** — distinct from the manual-capture case, which logs at info.
The warning does not always mean money is missing: part of it may be on an unbound payment of the
order, which the `Charge/Success ignored` line above names.

When the reason is a refund or a cancellation, the warning says so and carries `revertedPaymentIds`: the
subscriber logs `Order paymentState not written: its payment was refunded or canceled` when a payment
of ours was refunded, or canceled after its charge, and no other of ours holds a charge or awaits
capture, and the processor `Order paymentState not written to Paid: the settling payment was refunded or
canceled`. An undercoverage warning also lists the ids of the payments it left out because they were
refunded, or canceled after their charge; one with only a canceled authorization is not listed.
`Pending` is never gated by coverage.

**Why:** the comparison is tax-inclusive because Stripe charges tax-inclusive.

**Invariant:** `amountCoversOrderTotal(settled, settledCurrency, gross)` — same currency **and**
`settled >= gross` — gates every `Paid` write.

**Implementation:** pure rule `processor/src/utils.ts:266-272` and `order-subscriber/src/guard.ts:88-94`;
binding `processor/src/utils.ts:218-231` and `order-subscriber/src/guard.ts:122-135`;
`paymentWasReverted` in the same two files.
Processor sourcing and gate: `processor/src/services/stripe-payment.service.ts:2373-2406`, other
payments `:2625-2657` (`sumOtherPaymentsCharges`, bound payments that were not refunded or canceled).
Subscriber sourcing: `order-subscriber/src/guard.ts:168-206` (`sumSuccessfulCharges`,
`chargesCoverOrderTotal`), gate `:279-302`; gross and logging
`order-subscriber/src/clients/order.client.ts:84-106`, binding warning `:186-215`.

---

## Rule 10: Order reflection never fails the webhook

**What:** any error while reflecting the order state is caught and logged (scalars only); the method
returns normally.

**Why:** best-effort is a contract, not a caveat.

**Invariant:** `reflectOrderPaymentStateBestEffort` has no code path that throws: the pre-`try` lines
only read a constant map and return, and the body is a single `try` whose `catch` neither throws nor
rethrows.

**Implementation:** `processor/src/services/stripe-payment.service.ts:2315-2424` (`try` `:2321`, `catch`
`:2409-2423`). For the read of our own payment before `Paid`, `readOwnPaymentForPaidWrite` catches a
failure, tries three times, logs its own warning with the order and payment ids, and returns without a
payment.

---

## The reference table

### Axis 1 — `Order.paymentState` (this connector)

**Two writers, two triggers.** The table below is the **processor's**, driven by Stripe events. The
`order-subscriber` is the second writer and is not event-driven at all — it fires once per
`OrderCreated` and is governed by Rule 6, not by this table. For a card the processor writes nothing
(no order exists yet) and the subscriber writes everything; for a bank transfer the subscriber writes
`Pending` and the processor writes the settlement.

| Trigger | Writer | Governed by |
| --- | --- | --- |
| Stripe webhook event | `processor` | this table + Rule 2 + Rule 5 + Rule 9 |
| commercetools `OrderCreated` / `OrderCreatedFromRecurringOrder` | `order-subscriber` | Rules 6, 7, 9 |

Processor path, by event:

| Stripe event | → `Order.paymentState` | Gate |
| --- | --- | --- |
| `payment_intent.requires_action` | `Pending` | all methods; retry on order-not-yet-created |
| `payment_intent.processing` | `Pending` | all methods |
| `payment_intent.succeeded` | `Paid` | ownership required (Rule 2), **our payment not refunded or canceled, and coverage (Rule 9)** |
| `payment_intent.payment_failed` | `Failed` | ownership required |
| `payment_intent.canceled` | `Failed` | ownership required |
| `payment_intent.partially_funded` | — *(no write)* | still pending; order already says so |
| `charge.succeeded` / `charge.updated` | — *(no write)* | `payment_intent.succeeded` already covers settlement |
| `charge.refunded`, `refund.updated`, `refund.failed` | — *(no write)* | `CreditOwed` is a merchant decision — **deferred**, see Open questions |
| `customer_cash_balance_transaction.created` | — *(no write)* | customer-scoped; carries no `ct_payment_id` |

### Axis 2 — `Payment.transactions[].state`

Owned by the converter and **documented in `webhook-handling.md` Rule 3**. Read it there.

### Per-method behaviour

This connector does **not** enumerate payment methods in code —
`getSupportedPaymentComponents()` returns a single generic Payment Element plus Express, and Stripe
decides at runtime which methods render from account/currency/country. So this table is indexed by
the event sequence a method produces, not by a registry. Only bank transfer, crypto, Blik and 3DS
have method-specific code at all.

| Method | Settlement | Event sequence | Resulting order states |
| --- | --- | --- | --- |
| Card (no 3DS) | sync | `succeeded` | **`Paid`, written by the order-subscriber at `OrderCreated`** (Rule 6) |
| Card + 3DS | sync, client action | `requires_action` → `succeeded` | **`Paid`** (subscriber) — the processor finds no order to write (Rule 2) and 3DS books no `Authorization/Pending`, so it would not own one anyway |
| Bank transfer (`customer_balance`) | async, **days** | `requires_action` → *(`partially_funded`)* → `succeeded` | `Pending` → `Paid` |
| Crypto / stablecoin | async, minutes | `processing` → `succeeded` | `Pending` → `Paid` |
| Boleto | async, days | `requires_action` → `succeeded` | `Pending` → `Paid` |
| Blik | sync, 60 s window | `requires_action` (`blik_authorize`) → `succeeded` | `Pending` → `Paid` |
| ACH (`us_bank_account`) | async, days | success→`succeeded`; indefinite→`processing`; microdeposits→`requires_action`(`verify_with_microdeposits`)→verify→`processing`→`succeeded`; async fail (`insufficient_funds`/`no_account`)→`payment_failed`; sync reject (`charge_exceeds_source_limit`)→confirm rejected | `Pending`→`Paid`; async fail→**`Failed`** (order exists); sync reject→**no order** (cart Active) |
| Wallets (Apple/Google Pay, Express) | sync | `succeeded` | **`Paid` via the order-subscriber** (same path as a card) |
| Pix / voucher / QR rails | async | `requires_action` → `succeeded`/expiry | `Pending` → `Paid`/`Failed` |

---

## What this deliberately does not do

- **No `BalanceDue`, no `CreditOwed`.** `OrderPaymentState` in `stripe-payment.type.ts` (`:89-93`)
  carries three members, and the narrowness is the contract: every member is derivable from a Stripe
  event with no merchant policy input. `BalanceDue` is indistinguishable from the unset state Rule 2
  preserves. The subscriber writes only `Paid` and `Pending` (`order-subscriber/src/guard.ts:49`).
- **Refunds and disputes do not change a state already written.** A refund after `Paid` changes nothing;
  it remains a Payment-transaction concern (`refunds-reversals.md`). A refund recorded **before** the
  `Paid` decision keeps its payment from counting (Rule 9).
- **`orderState` is never written** — only `paymentState`. Order lifecycle (`Open`/`Complete`) and
  `shipmentState` stay entirely the merchant's.
- **The order is never created.** See Rule 1.
- **A settled-but-short order is not marked anything.** Undercoverage (Rule 9) is left unset for
  manual review, never `Pending`.

## Open questions

1. **Refund → `CreditOwed`?** Does a partially refunded order stop being `Paid`? Raised and
   explicitly deferred as a merchant business decision.
2. **Which transaction wins for the order?** With `Authorization` + `Charge` + `Refund` +
   `Chargeback` on one Payment, the "general" order state is a policy, not a derivation. Currently
   settled by mapping from the **event**, not by reducing transactions.
