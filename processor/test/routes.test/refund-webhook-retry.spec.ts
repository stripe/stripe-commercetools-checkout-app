import Stripe from 'stripe';
import fastify, { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
  CommercetoolsCartService,
  CommercetoolsOrderService,
  CommercetoolsPaymentMethodService,
  Payment,
  Transaction,
} from '@commercetools/connect-payments-sdk';
import { DefaultPaymentService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-payment.service';
import { stripeWebhooksRoutes } from '../../src/routes/stripe-payment.route';
import { StripePaymentService } from '../../src/services/stripe-payment.service';
import { StripeHeaderAuthHook } from '../../src/libs/fastify/hooks/stripe-header-auth.hook';
import { errorHandler } from '../../src/libs/fastify/error-handler';
import { appLogger } from '../../src/payment-sdk';
import { paymentWasReverted } from '../../src/utils';
import * as Config from '../../src/config/config';
import * as StripeClient from '../../src/clients/stripe.client';
import * as Logger from '../../src/libs/logger/index';
import {
  mockEvent__charge_refund_captured,
  mockEvent__charge_updated_multicapture,
  mockEvent__refund_failed,
} from '../utils/mock-routes-data';

jest.mock('../../src/libs/logger/index');

/**
 * A `charge.refunded` whose commercetools write failed must be answered non-2xx, or Stripe never
 * sends it again and the refunded payment keeps counting toward `Paid`.
 *
 * Nothing of ours is mocked below the route: the real handlers and the SDK's real transaction matching
 * (`DefaultPaymentService`) run over an in-memory commercetools payment, because what makes a retry safe
 * is that matching. Only Stripe and the commercetools HTTP client are replaced.
 */
const CT_PAYMENT_ID = 'ct-payment-1';
const PAYMENT_INTENT_ID = 'pi_11111';
const REFUND_ID = 're_11111';

type UpdateAction = {
  action: string;
  transaction?: Omit<Transaction, 'id'>;
  transactionId?: string;
  state?: Transaction['state'];
};

const chargeRefundedEvent = (metadata: Record<string, string> = { ct_payment_id: CT_PAYMENT_ID }): Stripe.Event =>
  ({
    ...mockEvent__charge_refund_captured,
    data: {
      ...mockEvent__charge_refund_captured.data,
      object: { ...mockEvent__charge_refund_captured.data.object, payment_intent: PAYMENT_INTENT_ID, metadata },
    },
  }) as unknown as Stripe.Event;

const refund = (over: Partial<Stripe.Refund> = {}) =>
  ({ id: REFUND_ID, amount: 34500, currency: 'mxn', status: 'succeeded', ...over }) as Stripe.Refund;

describe('charge.refunded through POST /stripe/webhooks', () => {
  let app: FastifyInstance;
  let payment: Payment;
  let failNextWrites: number;
  const getPaymentById = jest.fn<(id: string) => Promise<Payment>>();
  const updatePayment = jest.fn<(opts: { actions: UpdateAction[] }) => Promise<Payment>>();
  const listRefunds = jest.fn<() => Promise<{ data: Stripe.Refund[] }>>();
  const constructEvent = jest.fn<() => Stripe.Event>();

  const deliver = async (event: Stripe.Event) => {
    constructEvent.mockReturnValue(event);
    const response = await app.inject({
      method: 'POST',
      url: '/stripe/webhooks',
      headers: { 'stripe-signature': 't=1,v1=x' },
    });
    return response.statusCode;
  };
  const refunds = () => payment.transactions.filter((t) => t.type === 'Refund');
  const useMode = (stripeEnableMultiOperations: boolean) =>
    jest.spyOn(Config, 'getConfig').mockReturnValue({
      stripeWebhookSigningSecret: 'whsec_test_not_a_placeholder_1234567890',
      stripeEnableMultiOperations,
    } as unknown as ReturnType<typeof Config.getConfig>);

  beforeEach(async () => {
    failNextWrites = 0;
    payment = {
      id: CT_PAYMENT_ID,
      version: 1,
      interfaceId: PAYMENT_INTENT_ID,
      paymentMethodInfo: { method: 'card' },
      transactions: [
        {
          id: 'tx-charge',
          type: 'Charge',
          state: 'Success',
          interactionId: PAYMENT_INTENT_ID,
          amount: { type: 'centPrecision', centAmount: 34500, currencyCode: 'MXN', fractionDigits: 2 },
        },
      ],
    } as unknown as Payment;

    getPaymentById.mockImplementation(async (id) => {
      if (id !== CT_PAYMENT_ID) throw new Error(`payment ${id} not found`);
      return structuredClone(payment);
    });
    updatePayment.mockImplementation(async ({ actions }) => {
      if (failNextWrites > 0) {
        failNextWrites--;
        throw new Error('commercetools unavailable');
      }
      const transactions = [...payment.transactions];
      for (const a of actions) {
        if (a.action === 'addTransaction') {
          transactions.push({ ...a.transaction, id: `tx-${transactions.length}` } as Transaction);
        } else if (a.action === 'changeTransactionState') {
          const i = transactions.findIndex((t) => t.id === a.transactionId);
          transactions[i] = { ...transactions[i], state: a.state! };
        }
      }
      payment = { ...payment, version: payment.version + 1, transactions };
      return structuredClone(payment);
    });
    listRefunds.mockResolvedValue({ data: [refund()] });
    jest.spyOn(StripeClient, 'stripeApi').mockReturnValue({
      webhooks: { constructEvent },
      refunds: { list: listRefunds },
    } as unknown as Stripe);
    jest.spyOn(StripeHeaderAuthHook.prototype, 'authenticate').mockReturnValue(async () => undefined);

    app = fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(stripeWebhooksRoutes, {
      stripeHeaderAuthHook: new StripeHeaderAuthHook(),
      paymentService: new StripePaymentService({
        ctCartService: {} as CommercetoolsCartService,
        ctOrderService: {} as CommercetoolsOrderService,
        ctPaymentMethodService: {} as CommercetoolsPaymentMethodService,
        ctRecurringPaymentJobService: {},
        ctPaymentService: new DefaultPaymentService({
          ctAPI: { payment: { getPaymentById, updatePayment } },
          logger: appLogger,
        } as unknown as ConstructorParameters<typeof DefaultPaymentService>[0]),
      } as unknown as ConstructorParameters<typeof StripePaymentService>[0]),
    });
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  describe.each([
    ['multi-operations off', false],
    ['multi-operations on', true],
  ])('%s', (_name, multiOperations) => {
    beforeEach(() => {
      useMode(multiOperations);
    });

    test('a failed write answers 500, and the retry records the refund once', async () => {
      failNextWrites = 1;

      expect(await deliver(chargeRefundedEvent())).toBe(500);
      expect(paymentWasReverted(payment)).toBe(false);

      expect(await deliver(chargeRefundedEvent())).toBe(200);
      expect(refunds()).toHaveLength(1);
      expect(refunds()[0]).toMatchObject({ state: 'Success', amount: { centAmount: 34500, currencyCode: 'MXN' } });
      expect(paymentWasReverted(payment)).toBe(true);

      const recorded = structuredClone(payment);
      expect(await deliver(chargeRefundedEvent())).toBe(200);
      expect(payment).toEqual(recorded);
    });

    test('a retry after only the first of the two transactions was written adds just the missing one', async () => {
      const write = updatePayment.getMockImplementation()!;
      updatePayment.mockImplementationOnce(write).mockRejectedValueOnce(new Error('commercetools unavailable'));

      expect(await deliver(chargeRefundedEvent())).toBe(500);
      expect(payment.transactions.map((t) => t.type)).toEqual(['Charge', 'Refund']);

      expect(await deliver(chargeRefundedEvent())).toBe(200);
      expect(payment.transactions.map((t) => t.type)).toEqual(['Charge', 'Refund', 'Chargeback']);
    });

    test('a charge without ct_payment_id is skipped with a 200 and no Stripe or commercetools call', async () => {
      expect(await deliver(chargeRefundedEvent({}))).toBe(200);

      expect(listRefunds).not.toHaveBeenCalled();
      expect(getPaymentById).not.toHaveBeenCalled();
      expect(Logger.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('carries no commercetools payment id'),
        expect.objectContaining({ eventType: 'charge.refunded' }),
      );
    });
  });

  describe('multi-operations on: the refund as Stripe reports it now', () => {
    beforeEach(() => {
      useMode(true);
    });

    test('a failed refunds.list answers 500, so the refund is not lost', async () => {
      listRefunds.mockRejectedValueOnce(new Error('Stripe unavailable'));

      expect(await deliver(chargeRefundedEvent())).toBe(500);
      expect(await deliver(chargeRefundedEvent())).toBe(200);
      expect(refunds()).toHaveLength(1);
    });

    test('an event delivered after refund.failed does not turn the Failure back into Success', async () => {
      const failed = {
        ...mockEvent__refund_failed,
        data: { object: refund({ status: 'failed', metadata: { ct_payment_id: CT_PAYMENT_ID } }) },
      } as unknown as Stripe.Event;
      expect(await deliver(failed)).toBe(200);
      expect(refunds()).toEqual([expect.objectContaining({ state: 'Failure', interactionId: REFUND_ID })]);

      listRefunds.mockResolvedValue({ data: [refund({ status: 'failed' })] });
      expect(await deliver(chargeRefundedEvent())).toBe(200);

      expect(refunds()).toEqual([expect.objectContaining({ state: 'Failure', interactionId: REFUND_ID })]);
      expect(paymentWasReverted(payment)).toBe(false);
    });

    test.each(['failed', 'canceled'])('a %s refund is never recorded as Success', async (status) => {
      listRefunds.mockResolvedValue({ data: [refund({ status })] });

      expect(await deliver(chargeRefundedEvent())).toBe(200);
      expect(updatePayment).not.toHaveBeenCalled();
    });

    test('a newer failed refund does not hide the older one that went out', async () => {
      listRefunds.mockResolvedValue({ data: [refund({ id: 're_newer', status: 'failed' }), refund()] });

      expect(await deliver(chargeRefundedEvent())).toBe(200);
      expect(refunds()).toEqual([expect.objectContaining({ state: 'Success', interactionId: REFUND_ID })]);
    });

    test('a pending refund is recorded, as before', async () => {
      listRefunds.mockResolvedValue({ data: [refund({ status: 'pending' })] });

      expect(await deliver(chargeRefundedEvent())).toBe(200);
      expect(refunds()).toEqual([expect.objectContaining({ state: 'Success', interactionId: REFUND_ID })]);
    });

    test('a failed charge.updated write still answers 200', async () => {
      const event = {
        ...mockEvent__charge_updated_multicapture,
        data: {
          ...mockEvent__charge_updated_multicapture.data,
          object: { ...mockEvent__charge_updated_multicapture.data.object, metadata: { ct_payment_id: CT_PAYMENT_ID } },
        },
      } as unknown as Stripe.Event;
      failNextWrites = 1;

      expect(await deliver(event)).toBe(200);
      expect(updatePayment).toHaveBeenCalledTimes(1);
    });
  });
});
