import { Order, Payment } from '@commercetools/platform-sdk';
import { apiRoot } from './ct.client';
import { PAYMENT_INTERFACE } from '../constants';
import {
  paymentCarriesConnectorBinding,
  paymentWasReverted,
  resolveTargetPaymentState,
  shouldWritePending,
  TargetPaymentState,
} from '../guard';
import { log } from '../logger';

export type OrderForWrite = {
  id: string;
  version: number;
  paymentState?: string;
  /** What to write, resolved from the payment's own transactions. See `resolveTargetPaymentState`. */
  targetPaymentState: TargetPaymentState;
};

/**
 * Reads the order FRESH, with its payments expanded, and decides whether we own it.
 *
 * TWO READS ARE HAPPENING HERE FOR TWO DIFFERENT REASONS, and collapsing them is the bug this
 * function exists to prevent.
 *
 * 1. **Freshness.** The Pub/Sub payload carries a full order snapshot, `paymentState` included, and on
 *    an `OrderCreated` message that value is always empty — which makes it look like a free
 *    idempotency check. It is not. The payload is a snapshot of when the message was CREATED. Between
 *    then and now, the Stripe webhook for a synchronous card payment can already have written `Paid`
 *    (`payment_intent.succeeded` arrives within seconds for a card). Guarding against the payload
 *    would see empty, write `Pending`, and **overwrite a real `Paid`** — the exact race the guard
 *    exists to prevent, reintroduced by reading the convenient field. The payload is good for the
 *    order id and for cheap rejection. Never for deciding the write.
 *
 * 2. **Expansion.** The payload's `paymentInfo.payments[]` are references only — `{typeId, id}`, no
 *    object — so `paymentInterface` is not in the message. Filtering needs the expanded payment. The
 *    tax connector's order-syncer resolves the same way, for the same reason.
 *
 * Returns `undefined` when the order is not ours, already has a state, or cannot be read. Every
 * `undefined` is logged with its reason, because "did nothing" and "did nothing for a good reason"
 * must not look the same in a log.
 */
export const resolveOrderForWrite = async (orderId: string): Promise<OrderForWrite | undefined> => {
  let order: Order;
  try {
    const res = await apiRoot
      .orders()
      .withId({ ID: orderId })
      .get({ queryArgs: { expand: ['paymentInfo.payments[*]'] } })
      .execute();
    order = res.body;
  } catch (err) {
    const e = err as Error & { statusCode?: number };
    log.warn('Could not read the order — skipping', {
      orderId,
      errorType: e.name,
      errorMessage: e.message,
      errorStatus: e.statusCode,
    });
    return undefined;
  }

  // The guard, against the FRESH value. See guard.ts.
  if (!shouldWritePending(order.paymentState)) {
    log.info('Order already has a paymentState — leaving it alone', {
      orderId,
      currentPaymentState: order.paymentState,
    });
    return undefined;
  }

  const ours = ourPayments(order);
  if (ours.length === 0) {
    log.info('Order is not paid through this connector — skipping', {
      orderId,
      interfaces: paymentInterfacesOf(order),
    });
    return undefined;
  }

  // The tax-INCLUSIVE gross the settled charges must cover before we write Paid. Stripe charges
  // tax-inclusive, so `totalPrice` (pre-tax) would leave a tax-sized hole; prefer `taxedPrice.totalGross`.
  const orderGrossTotal = order.taxedPrice?.totalGross ?? order.totalPrice;

  // INVOLVEMENT is decided on OUR payments (we only write for an order we settled a charge on), but
  // COVERAGE is measured across ALL the order's payments — a split-tendered order (our card plus, say,
  // a gift card via another connector) is fully paid even though our charge alone does not reach the
  // gross. See resolveTargetPaymentState / chargesCoverOrderTotal.
  const all = allExpandedPayments(order);
  const targetPaymentState = resolveTargetPaymentState(ours, orderGrossTotal, all, PAYMENT_INTERFACE);

  const unboundSettledPaymentIds = logUnboundSettlements(orderId, all, targetPaymentState);

  if (!targetPaymentState) {
    logNothingWritten(orderId, ours, all, orderGrossTotal, unboundSettledPaymentIds);
    return undefined;
  }

  return {
    id: order.id,
    version: order.version,
    paymentState: order.paymentState,
    targetPaymentState,
  };
};

/**
 * Logs why no `paymentState` follows from the order's payments. Extracted from `resolveOrderForWrite` to
 * keep that function under the cognitive complexity ceiling `connect validate` enforces.
 */
const logNothingWritten = (
  orderId: string,
  ours: readonly Payment[],
  all: readonly Payment[],
  orderGrossTotal: Order['totalPrice'],
  unboundSettledPaymentIds: readonly string[],
): void => {
  const transactionStates = ours.flatMap((p) => (p.transactions ?? []).map((t) => `${t.type}/${t.state}`));

  // Three distinct ways to land here, and a log that conflated them would hide the security-relevant
  // ones. A settled charge that does NOT cover the gross is undercoverage — the payment does not
  // pay for this order — and needs manual review. A payment of ours refunded, even in part, or canceled after its
  // charge is not undercoverage, but somebody has to look at that order too. An authorization
  // with no charge is ordinary manual capture, where the merchant is the actor — also when an earlier
  // attempt was refunded. They are logged at DIFFERENT LEVELS on purpose: the first two must be alertable
  // (WARN, matching the processor's async-rail half), manual capture is routine (INFO).
  const bound = (p: Payment) => paymentCarriesConnectorBinding(p, PAYMENT_INTERFACE);
  const gaveMoneyBack = (p: Payment) =>
    bound(p) && paymentWasReverted(p) && (hasSettledCharge(p) || hasTransaction(p, 'Refund'));
  const held = ours.filter((p) => bound(p) && !paymentWasReverted(p));
  const revertedPaymentIds = all.filter(gaveMoneyBack).map((p) => p.id);
  if (
    ours.some(gaveMoneyBack) &&
    !held.some((p) => hasSettledCharge(p) || hasTransaction(p, 'Authorization', 'Success'))
  ) {
    log.warn('Order paymentState not written: its payment was refunded or canceled', {
      orderId,
      revertedPaymentIds,
      transactionStates,
      reason: 'refunded, at least in part, or canceled before the order was evaluated, needs manual review',
      orderGrossCentAmount: orderGrossTotal.centAmount,
      orderCurrency: orderGrossTotal.currencyCode,
    });
  } else if (held.some(hasSettledCharge)) {
    log.warn('Order paymentState not written: settled charges do not cover the order gross total', {
      orderId,
      transactionStates,
      reason: 'possible cross-cart binding, needs manual review',
      ...(revertedPaymentIds.length > 0 ? { revertedPaymentIds } : {}),
      orderGrossCentAmount: orderGrossTotal.centAmount,
      orderCurrency: orderGrossTotal.currencyCode,
    });
  } else if (unboundSettledPaymentIds.length === 0) {
    log.info('No payment state follows from these transactions — leaving it to the merchant process', {
      orderId,
      transactionStates,
      reason: unwrittenReason(ours),
    });
  }
};

/**
 * Why nothing was written when no settled charge is involved. Usually manual capture (an authorization
 * the merchant has not captured); but an `Authorization/Pending` on a payment WITHOUT the connector
 * binding is not ignored as "manual capture" — it was ignored because its provenance is not the
 * connector's, and the log says so. A canceled authorization holds and awaits nothing, so it
 * is not "manual capture" either.
 */
const unwrittenReason = (ours: readonly Payment[]): string =>
  ours.some(
    (p) =>
      !paymentCarriesConnectorBinding(p, PAYMENT_INTERFACE) &&
      (p.transactions ?? []).some((t) => t.type === 'Authorization' && t.state === 'Pending'),
  )
    ? 'pending authorization on a payment without the connector binding (createdBy/interfaceId) — ignored, nothing written'
    : ours.length > 0 && ours.every(paymentWasReverted)
      ? 'authorization canceled — no money is held or awaited'
      : 'authorization without a charge — manual capture, owned by the merchant process';

const hasTransaction = (payment: Payment, type: string, state?: string): boolean =>
  (payment.transactions ?? []).some((t) => t.type === type && (!state || t.state === state));

const hasSettledCharge = (payment: Payment): boolean => hasTransaction(payment, 'Charge', 'Success');

/**
 * Logs every `Charge/Success` that `resolveTargetPaymentState` IGNORED because its payment does not carry
 * the connector binding — a shopper-made payment claiming a settlement, or a sibling
 * connector this deployment cannot attribute — and returns those payments' ids. Ids only, never amounts
 * the shopper wrote as if they were money. WARN only when nothing is written and the order is left for
 * manual review; INFO when a state was written anyway (`Paid` from bound charges, or `Pending` from a
 * bound authorization) — nothing to act on, so it must not page.
 */
const logUnboundSettlements = (
  orderId: string,
  payments: readonly Payment[],
  targetPaymentState: TargetPaymentState | undefined,
): string[] => {
  const unboundSettledPaymentIds = payments
    .filter((p) => !paymentCarriesConnectorBinding(p, PAYMENT_INTERFACE) && hasSettledCharge(p))
    .map((p) => p.id);
  if (unboundSettledPaymentIds.length === 0) return unboundSettledPaymentIds;
  const outcome = {
    Paid: 'bound charges cover the order, Paid written',
    Pending: 'a bound authorization is pending, Pending written',
  } as const;
  (targetPaymentState ? log.info : log.warn)('Charge/Success ignored: its payment does not carry the connector binding', {
    orderId,
    unboundSettledPaymentIds,
    reason: `settlement without server-set provenance (createdBy/interfaceId); ${
      targetPaymentState ? outcome[targetPaymentState] : 'nothing written, needs manual review'
    }`,
  });
  return unboundSettledPaymentIds;
};

/**
 * The order's payments that belong to THIS connector.
 *
 * `OrderCreated` is delivered for every order in the project, so this filter is not optional.
 * Returning *all* matches rather than the first is deliberate: a retried checkout leaves several
 * payments on one order, and picking `payments[0]` would judge the order by whichever attempt happens
 * to be first — which for a retry is the failed one.
 *
 * An empty result means "not ours, or not classifiable yet" (an unexpanded payment lands here too).
 * Both are the conservative answer — better to skip an order we cannot classify than to stamp a state
 * onto someone else's.
 */
const ourPayments = (order: Order): Payment[] =>
  (order.paymentInfo?.payments ?? [])
    .map((ref) => ref.obj)
    .filter((p): p is Payment => p?.paymentMethodInfo?.paymentInterface === PAYMENT_INTERFACE);

/**
 * EVERY expanded payment on the order, ours and siblings' alike — the set coverage is summed over.
 *
 * Unlike `ourPayments` this does NOT filter by interface: a split-tendered order's other leg (e.g. a
 * gift card charged through another connector) must count toward coverage. It does not filter by
 * provenance either — `resolveTargetPaymentState` does, keeping only payments that carry the connector
 * binding (`paymentCarriesConnectorBinding`), because a shopper CAN send a
 * `Charge/Success` through the My Payments API. Unexpanded refs (no `obj`) are dropped, same as above.
 */
const allExpandedPayments = (order: Order): Payment[] =>
  (order.paymentInfo?.payments ?? []).map((ref) => ref.obj).filter((p): p is Payment => !!p);

const paymentInterfacesOf = (order: Order): string[] =>
  (order.paymentInfo?.payments ?? [])
    .map((ref) => ref.obj?.paymentMethodInfo?.paymentInterface ?? 'unexpanded')
    .filter((v, i, a) => a.indexOf(v) === i);

/**
 * Writes the resolved `paymentState`, retrying once on a concurrent modification.
 *
 * commercetools needs the current `version` on every update and does not retry optimistic locking for
 * us. On a 409 the order must be **re-resolved**, not replayed: whoever won the race may have set a
 * real state, and `resolveOrderForWrite` re-applies the guard against that. Replaying the original
 * body with a fresh version would skip the guard.
 *
 * The retry re-resolves the TARGET too, not just the version. Between the two attempts the payment
 * may have moved on — a bank transfer funding turns `Pending` into `Paid` — so reusing the original
 * target would write a state that was true when we started and is stale by the time it lands.
 */
export const writeOrderPaymentState = async (order: OrderForWrite): Promise<void> => {
  let written = order.targetPaymentState;
  try {
    await post(order.id, order.version, order.targetPaymentState);
  } catch (err) {
    if (!isConcurrentModification(err)) throw err;

    const fresh = await resolveOrderForWrite(order.id);
    if (!fresh) {
      log.info('Concurrent write resolved the order first — nothing to do', {
        orderId: order.id,
      });
      return;
    }
    written = fresh.targetPaymentState;
    await post(fresh.id, fresh.version, fresh.targetPaymentState);
  }

  log.info('Order paymentState written', {
    orderId: order.id,
    paymentState: written,
  });
};

const post = async (orderId: string, version: number, paymentState: TargetPaymentState): Promise<void> => {
  await apiRoot
    .orders()
    .withId({ ID: orderId })
    .post({
      body: {
        version,
        actions: [{ action: 'changePaymentState', paymentState }],
      },
    })
    .execute();
};

/**
 * Detects a commercetools optimistic-locking conflict across the shapes it arrives in. The raw
 * platform client surfaces the status on `statusCode` or only on `body.statusCode`, and the code
 * inside `body.errors[]`; checking both means neither a shape change nor a status-only response turns
 * a retryable conflict into a swallowed warning.
 */
const isConcurrentModification = (error: unknown): boolean => {
  const err = error as {
    statusCode?: number;
    code?: string;
    body?: { statusCode?: number; errors?: Array<{ code?: string }> };
  };
  if ((err?.statusCode ?? err?.body?.statusCode) === 409) return true;
  return (
    err?.code === 'ConcurrentModification' ||
    (err?.body?.errors ?? []).some((e) => e?.code === 'ConcurrentModification')
  );
};
