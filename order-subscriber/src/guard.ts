import { PAYMENT_INTERFACE } from './constants';

/**
 * The one guard this module needs, and the reason it is one condition rather than a matrix.
 *
 * The processor owns a full transition lattice (`shouldTransitionOrderPaymentState` in
 * `processor/src/utils.ts`): `Paid` is authoritative and never downgraded, `Failed → Paid` is allowed
 * because a wire already in flight beats an expiry prediction, `Pending` only lands on unset.
 *
 * **This module only ever writes the weakest state**, so it needs exactly that last row. That is not
 * a duplicated matrix — it is the subscriber's own single rule, and it agrees with the processor's by
 * construction rather than by copying.
 *
 * The two apps genuinely cannot share code: commercetools Connect builds each `deployAs` entry as an
 * independent unit, and the processor's `tsconfig` pins `rootDir: ./src`, so a relative import across
 * app boundaries does not compile. Sharing would need a published package. For one condition, that
 * trade is not worth it.
 *
 * ⚠️ IF THIS MODULE EVER WRITES A TERMINAL STATE, this function is no longer sufficient and the full
 * lattice has to come with it — by extraction into a shared package, not by copy-paste. Two copies of
 * a transition matrix drift, and the drift is invisible until money is involved.
 *
 * @param currentPaymentState The order's paymentState as read **fresh from commercetools**, never the
 *   value carried in the Pub/Sub payload. The caller enforces this; see `resolveOrderForWrite`.
 */
export const shouldWritePending = (currentPaymentState: string | undefined | null): boolean => !currentPaymentState;

/**
 * The subset of a commercetools Payment this module reads.
 *
 * `amount` carries the PER-TRANSACTION money (`centAmount` + `currencyCode`), which the coverage
 * invariant below needs. It is already present on an expanded payment — the caller expands
 * `paymentInfo.payments[*]`, so no extra expand is required to read it.
 */
export type PaymentLike = {
  /** Set by commercetools, never by the caller — the provenance half of the binding. */
  createdBy?: { customer?: unknown; anonymousId?: string; associate?: unknown };
  /** The PSP reference; only a client holding `manage_payments` can set it (`MyPaymentDraft` has none). */
  interfaceId?: string;
  paymentMethodInfo?: { paymentInterface?: string };
  transactions?: Array<{
    type?: string;
    state?: string;
    amount?: { centAmount?: number; currencyCode?: string };
  }>;
};

/** The states this module writes. `BalanceDue` and `CreditOwed` are deliberately not among them. */
export type TargetPaymentState = 'Paid' | 'Pending';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// THE COVERAGE INVARIANT — a settled payment counts only toward an order it covers.
//
// WHY IT EXISTS. A shopper can create a Stripe PaymentIntent + commercetools Payment on a cheap
// cart, re-point that Payment at a more expensive cart via `/me/carts` before settlement, then pay
// the cheap amount. Without comparing the settled amount against the order's gross total, the small
// settlement is enough to stamp the big order `Paid`.
//
// TWO PARTS, ONE SHARED AND ONE CONTEXT-SPECIFIC:
//
//  1. `amountCoversOrderTotal` — the PURE comparison rule. DUPLICATED BYTE-IDENTICAL in
//     `processor/src/utils.ts`. The two Connect apps genuinely cannot share code: commercetools
//     Connect builds each `deployAs` entry as an independent unit and the processor's tsconfig pins
//     `rootDir: ./src`, so a relative import across the app boundary does not compile (a shared
//     package would be the only way, and it is not worth it for one small pure function). The
//     duplication is intentional; if you change one, change the other identically.
//
//  2. The SOURCE of the settled amount, which is context-specific and therefore NOT shared:
//       • This module (the synchronous card path) runs on `OrderCreated`, AFTER the settling
//         `Charge/Success` is already persisted on the payment — so it sums those charges
//         (`sumSuccessfulCharges` → `chargesCoverOrderTotal`).
//       • The processor's async-rail guard runs on the settlement webhook, BEFORE
//         `processStripeEvent` writes the `Charge/Success` — so summing the persisted transactions
//         would read a stale (empty) set. It sources the settled amount from the settling
//         PaymentIntent's `amount_received` instead. See `processor/src/utils.ts`.
//     Both then feed the SAME pure rule below, so the accept/reject decision is identical.
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The pure coverage rule — a settled amount covers the order's TAX-INCLUSIVE gross only when it is in
 * the SAME currency (checked FIRST — a cross-currency comparison is meaningless) AND is at least the
 * gross (`>=`, so legitimate overpayment still covers). Currency is compared case-insensitively so a
 * Stripe lowercase code (`usd`) and a commercetools uppercase code (`USD`) match.
 *
 * DUPLICATED BYTE-IDENTICAL in `processor/src/utils.ts`. Only the SOURCE of `settledCentAmount` /
 * `settledCurrencyCode` differs by context (see the block comment above); this rule does not.
 */
export const amountCoversOrderTotal = (
  settledCentAmount: number,
  settledCurrencyCode: string,
  orderGrossTotal: { centAmount: number; currencyCode: string },
): boolean =>
  settledCurrencyCode.toLowerCase() === orderGrossTotal.currencyCode.toLowerCase() &&
  settledCentAmount >= orderGrossTotal.centAmount;

/**
 * Does this payment carry the connector binding — is it a payment whose `Charge/Success` can be taken
 * as proof that money settled?
 *
 * A `Charge/Success` is only as trustworthy as whoever wrote it, and the transaction itself does not
 * say: its `state`, `interactionId`, `interfaceId` and custom fields are all reachable from a shopper
 * token through the My Payments API (`MyPaymentAddTransactionAction` takes a full `TransactionDraft`).
 * What the shopper cannot write is decided by commercetools itself:
 *
 *  1. `createdBy` — stamped by the server. A payment created through `/me` always records the shopper
 *     (`customer`, or `anonymousId` for a guest token); a B2B associate token records `associate`. A
 *     payment created by a backend API client records the client only. No `createdBy` = no provenance
 *     = not trusted.
 *  2. `Payment.interfaceId` — `MyPaymentDraft` has no `interfaceId` and `MyPaymentUpdateAction` has no
 *     `setInterfaceId` (a draft that sends one is created with it null, verified live 2026-12-09). For
 *     OUR interface it must also be a PaymentIntent (`pi_`), which is what the connector stamps through
 *     `pspReference`. A sibling connector's reference is its own PSP's, so only presence is required.
 *
 * Deliberately NOT part of the binding: the transaction's `interactionId` (multi-capture rewrites it to
 * the balance transaction `txn_…`, so comparing it with `interfaceId` would reject a legitimate charge)
 * and `Payment.key` (already unreachable from `/me`, and its format differs between the session and
 * the recurring path — it would add fragility, not protection).
 *
 * DUPLICATED BYTE-IDENTICAL in `processor/src/utils.ts`, for the same reason as
 * `amountCoversOrderTotal` below: the two Connect apps cannot share code.
 */
export const paymentCarriesConnectorBinding = (
  payment: {
    createdBy?: { customer?: unknown; anonymousId?: string; associate?: unknown };
    interfaceId?: string;
    paymentMethodInfo?: { paymentInterface?: string };
  },
  ourPaymentInterface: string,
): boolean => {
  const createdBy = payment.createdBy;
  if (!createdBy || createdBy.customer || createdBy.anonymousId || createdBy.associate) return false;
  const interfaceId = payment.interfaceId ?? '';
  if (!interfaceId) return false;
  return payment.paymentMethodInfo?.paymentInterface !== ourPaymentInterface || interfaceId.startsWith('pi_');
};

/**
 * Was this payment's money given back or released?
 *
 * A `Charge/Success` stays on the payment after a refund, so it says the money arrived, not that it is
 * still held. A payment with a `Refund` or a `CancelAuthorization` in `Success` or `Pending` therefore
 * counts for nothing when deciding `Paid`: the same types and states `reversePayment` and the payments
 * SDK (`wasPaymentReverted`) use. The WHOLE payment is left out, partial refunds included, instead of
 * subtracting the refunded amount: with `STRIPE_ENABLE_MULTI_OPERATIONS` off a later partial refund is
 * not recorded, so a subtraction could still count money that is gone.
 *
 * It reads the transactions recorded on the commercetools payment; it does not
 * call Stripe.
 *
 * DUPLICATED BYTE-IDENTICAL in `processor/src/utils.ts`, for the same reason as
 * `amountCoversOrderTotal` below: the two Connect apps cannot share code.
 */
export const paymentWasReverted = (payment: {
  transactions?: ReadonlyArray<{ type?: string; state?: string }>;
}): boolean =>
  (payment.transactions ?? []).some(
    (t) =>
      (t.type === 'Refund' || t.type === 'CancelAuthorization') && (t.state === 'Success' || t.state === 'Pending'),
  );

/**
 * The sum, in cents, of every `Charge/Success` transaction denominated in `currencyCode`.
 *
 * NEVER sums across currencies: a transaction whose `amount.currencyCode` differs is skipped
 * entirely rather than coerced or rate-converted, because adding centAmounts across currencies is
 * meaningless. A transaction with no amount contributes 0.
 */
export const sumSuccessfulCharges = (payments: readonly PaymentLike[], currencyCode: string): number =>
  payments
    .flatMap((payment) => payment.transactions ?? [])
    .filter((t) => t.type === 'Charge' && t.state === 'Success' && t.amount?.currencyCode === currencyCode)
    .reduce((sum, t) => sum + (t.amount?.centAmount ?? 0), 0);

/**
 * Do the order's settled charges cover its TAX-INCLUSIVE gross total?
 *
 * This is the SYNCHRONOUS-PATH sourcing: it sums the already-persisted `Charge/Success` transactions
 * (in the order's own currency) and feeds the total to the shared `amountCoversOrderTotal` rule. The
 * processor sources its settled amount differently — see the block comment above.
 *
 * COVERAGE IS MEASURED OVER ALL THE ORDER'S PAYMENTS, not only this connector's. A legitimately
 * split-tendered order — e.g. a gift card charged through another connector plus a `checkout-stripe`
 * card — is fully paid even though our card alone does not reach the gross. Whether we WRITE at all is
 * still gated on OUR involvement (see `resolveTargetPaymentState`); this function only answers "is the
 * order, in total, covered". Pass the order's full expanded payment set.
 *
 * ONLY PAYMENTS CARRYING THE CONNECTOR BINDING, AND NOT REFUNDED OR CANCELED, MAY BE PASSED HERE
 * (`paymentCarriesConnectorBinding`, `paymentWasReverted`; `resolveTargetPaymentState` filters before
 * calling). This used to say a shopper cannot forge a
 * `Charge/Success` because `MyTransactionDraft` has no `state` — that was wrong: the My
 * Payments API takes a full `TransactionDraft`, `state` included. Live, commercetools persisted such a
 * transaction as `Initial` anyway, but that is observed platform behaviour, not a documented contract,
 * so the coverage sum no longer rests on it: it rests on fields the server sets. The
 * coverage rule still holds for a small real charge re-pointed onto a big order, because that small
 * charge still does not sum to the gross.
 */
export const chargesCoverOrderTotal = (
  payments: readonly PaymentLike[],
  orderGrossTotal: { centAmount: number; currencyCode: string },
): boolean =>
  amountCoversOrderTotal(
    sumSuccessfulCharges(payments, orderGrossTotal.currencyCode),
    orderGrossTotal.currencyCode,
    orderGrossTotal,
  );

/**
 * What is true about this order's money at the moment the order comes into existence?
 *
 * WHY THE SUBSCRIBER ANSWERS THIS AND NOT THE PROCESSOR, which is the whole reason this module
 * exists. For a card, commercetools Checkout creates the order AFTER the money has settled —
 * measured three times on 2026-08-20 at 333 ms, 701 ms and 877 ms after `Charge/Success`. So
 * `payment_intent.succeeded` reaches the processor while no order exists to write, terminal targets
 * get a single lookup attempt with no retry, and the write is skipped. No later event ever arrives.
 * The order is therefore born already final and with nobody left to record it — except this module,
 * which runs on `OrderCreated` and reads the payment fresh.
 *
 * `Paid` OUTRANKS `Pending` rather than being checked after it, and the precedence is load-bearing
 * for a retried checkout: an abandoned bank transfer leaves an `Authorization/Pending` on the order
 * forever, and if the shopper then pays by card the truthful answer is `Paid`. Ranking the other way
 * would freeze such an order as pending while the money sat in the account.
 *
 * AN AUTHORIZATION WITHOUT A CHARGE RETURNS undefined, and that is a decision rather than an
 * oversight. Under `STRIPE_CAPTURE_METHOD=manual` a card arrives here authorized but not captured:
 * `Paid` would be false, and `Pending` misdescribes it too — nothing is being awaited from the
 * shopper, the merchant simply has not captured yet. This is the one case where "the merchant
 * process decides" is the honest answer, because the merchant is the actor. `BalanceDue` is the
 * commercetools state that fits best and is deliberately out of this connector's scope; adding it
 * is a product decision, not a fix. This deployment runs `automatic`, but the value is configurable,
 * so the case is reachable in the field.
 *
 * A SETTLED CHARGE THAT DOES NOT COVER THE GROSS TOTAL ALSO RETURNS undefined — this module is the
 * single financial judge of the `Paid` write, so the coverage decision is consolidated here rather
 * than split between the guard and the caller. A shopper can create a Payment on a cheap cart,
 * re-point it at a more expensive order before settlement, and pay the small amount; the resulting
 * `Charge/Success` is real but does not cover the order. `Paid` would be a lie, and `Pending` is
 * NOT the fallback — the money has settled, so `Pending` ("awaiting the shopper") misdescribes it
 * exactly as it does the manual-capture case. Leaving it unset routes it to manual review, which is
 * the honest owner of a settled-but-short payment. See `chargesCoverOrderTotal`. The comparison is
 * against the caller-supplied gross, which MUST be the tax-inclusive
 * `order.taxedPrice?.totalGross ?? order.totalPrice` — Stripe charges tax-inclusive, so comparing
 * against a pre-tax total would accept a charge that covers the net but not the tax.
 *
 * NEVER USED TO CHANGE AN EXISTING STATE. The caller only reaches this after `shouldWritePending`
 * has established that `paymentState` is unset, so this function reflects onto an empty field and
 * never transitions. That is why the processor's full transition lattice
 * (`shouldTransitionOrderPaymentState`) does not need to be duplicated here, and the warning above
 * about terminal states does not bite: there is no matrix to drift, only "what is true right now".
 * If this module ever gains the ability to overwrite a state, that changes and the lattice has to
 * come with it — by extraction into a shared package, not by copy-paste.
 *
 * INVOLVEMENT IS DECIDED ON OURS, COVERAGE ON ALL. We only ever write a state for an order WE settled
 * a charge on (`ourPayments`), but whether that order is *paid* is judged across ALL its payments
 * (`allPayments`), so a split-tendered order — our card plus, say, a gift card charged through another
 * connector — correctly reaches `Paid` even though our charge alone does not cover the gross. The
 * Pending and manual-capture branches stay on OURS: those describe the state of our own rail, which a
 * sibling connector's transactions must not influence.
 *
 * ONLY BOUND PAYMENTS SETTLE. A `Charge/Success` counts — for involvement and for
 * coverage alike — only on a payment that carries the connector binding (`paymentCarriesConnectorBinding`).
 * A payment the shopper made through `/me`, of our interface or any other, is outside both: it can
 * neither make us write nor complete a split tender. A split tender whose other leg is unbound
 * therefore stays unwritten (manual review) rather than `Paid` — the reversible default.
 * The `Pending` branch reads only bound payments too: every `Authorization/Pending` the connector writes
 * stamps `interfaceId` in the same update, so a legitimate pending rail is always bound.
 *
 * REFUNDED OR CANCELED MONEY IS NOT SETTLED. A bound payment that was reverted
 * (`paymentWasReverted`) is outside all three questions: it gives no involvement, no coverage, and no
 * `Pending`. So a cart paid, refunded and then ordered without paying again gets no state. Another
 * payment of ours on the same order is still judged on its own.
 *
 * @param ourPayments The order's payments **belonging to this connector**, expanded. See the caller.
 * @param orderGrossTotal The order's TAX-INCLUSIVE gross, `order.taxedPrice?.totalGross ?? order.totalPrice`.
 * @param allPayments EVERY expanded payment on the order (ours and siblings'), for the coverage sum.
 *   Defaults to `ourPayments` for the single-connector case where the two sets are identical.
 * @param ourPaymentInterface This connector's `paymentInterface`, which holds a payment to the `pi_`
 *   rule of the binding.
 */
export const resolveTargetPaymentState = (
  ourPayments: readonly PaymentLike[],
  orderGrossTotal: { centAmount: number; currencyCode: string },
  allPayments: readonly PaymentLike[] = ourPayments,
  ourPaymentInterface: string = PAYMENT_INTERFACE,
): TargetPaymentState | undefined => {
  const mayHoldMoney = (payment: PaymentLike) =>
    paymentCarriesConnectorBinding(payment, ourPaymentInterface) && !paymentWasReverted(payment);
  const ourTransactions = ourPayments.filter(mayHoldMoney).flatMap((payment) => payment.transactions ?? []);

  // Involvement: we only consider `Paid` once WE have a settled charge on the order, on a payment that
  // carries the binding and was not reverted. Coverage is then judged across ALL such payments (split tender). An
  // our-charge that, together with any bound sibling charges, still does NOT cover the gross — the
  // undercovered case — returns undefined (manual review), never `Pending`: the money settled,
  // so `Pending` would misdescribe it. This branch does not fall through to the pending authorization
  // below, by design.
  if (ourTransactions.some((t) => t.type === 'Charge' && t.state === 'Success')) {
    return chargesCoverOrderTotal(allPayments.filter(mayHoldMoney), orderGrossTotal) ? 'Paid' : undefined;
  }
  // Pending, like Paid, only from a bound payment that was not reverted: an unbound authorization says
  // nothing about our rail, and a canceled one awaits nothing.
  if (ourTransactions.some((t) => t.type === 'Authorization' && t.state === 'Pending')) return 'Pending';
  return undefined;
};
