/**
 * SB3-232 — contract with the REAL connect-payments-sdk: a downgrade or a change of criterion fails here.
 *
 * Which cart is "recurring" is decided inside the SDK, and the rest of this suite stubs that method, so
 * this file is the only place a regression in the dependency can show. Up to 1.2.2 a cycle cart created
 * by a recurring order (`origin: 'RecurringOrder'`) counted as recurring, and storing its payment method
 * created another recurring payment job on every cycle. Since 1.5.0 only the cart that originates the
 * subscription does (1.5.0 `ct-cart.service.js:176-178`).
 *
 * Uses the real SDK classes, with the cart lookup and the HTTP call stubbed. Known fragility: it spies on
 * the SDK's internal `internalCreateRecurringPaymentJob` (1.5.0 `ct-recurring-payment-job.service.js:73`);
 * if a later SDK renames it, this test fails loudly rather than passing silently.
 */
import { DefaultCartService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-cart.service';
import { DefaultRecurringPaymentJobService } from '@commercetools/connect-payments-sdk/dist/commercetools/services/ct-recurring-payment-job.service';

const recurringLineItem = {
  id: 'li-1',
  recurrenceInfo: { recurrencePolicy: { typeId: 'recurrence-policy', id: 'rp-1' }, priceSelectionMode: 'Fixed' },
};

const cartWithOrigin = (origin: 'Customer' | 'RecurringOrder') =>
  ({
    id: `cart-${origin}`,
    customerId: 'customer-1',
    origin,
    lineItems: [recurringLineItem],
    customLineItems: [],
  }) as any;

const silentLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

const buildJobService = (cart: unknown) => {
  const realIsRecurringCart = DefaultCartService.prototype.isRecurringCart;
  const ctCartService = {
    getCartByPaymentId: jest.fn().mockResolvedValue(cart),
    isRecurringCart: (c: any) => realIsRecurringCart.call({}, c),
  };
  const service = new DefaultRecurringPaymentJobService({
    authorizationService: {} as any,
    ctCartService: ctCartService as any,
    checkoutUrl: 'https://checkout.example',
    projectKey: 'project-key',
    logger: silentLogger as any,
  } as any);
  const post = jest
    .spyOn(service as any, 'internalCreateRecurringPaymentJob')
    .mockResolvedValue({ id: 'job-1' } as any);
  return { service, post };
};

const draft = {
  originPayment: { id: 'payment-1', typeId: 'payment' as const },
  paymentMethod: { id: 'pm-1', typeId: 'payment-method' as const },
};

describe('SB3-232 repro — recurring-order cycle cart', () => {
  it('isRecurringCart: the cart that originates the subscription is recurring', () => {
    expect(DefaultCartService.prototype.isRecurringCart.call({}, cartWithOrigin('Customer'))).toBe(true);
  });

  it('isRecurringCart: a cycle cart created by a recurring order is NOT recurring', () => {
    expect(DefaultCartService.prototype.isRecurringCart.call({}, cartWithOrigin('RecurringOrder'))).toBe(false);
  });

  it('createRecurringPaymentJobIfApplicable: a cycle cart creates no new recurring payment job', async () => {
    const { service, post } = buildJobService(cartWithOrigin('RecurringOrder'));
    const job = await service.createRecurringPaymentJobIfApplicable(draft as any);
    expect(post).not.toHaveBeenCalled();
    expect(job).toBeNull();
  });

  it('createRecurringPaymentJobIfApplicable: the originating cart still creates one job', async () => {
    const { service, post } = buildJobService(cartWithOrigin('Customer'));
    const job = await service.createRecurringPaymentJobIfApplicable(draft as any);
    expect(post).toHaveBeenCalledTimes(1);
    expect(job).toEqual({ id: 'job-1' });
  });
});
