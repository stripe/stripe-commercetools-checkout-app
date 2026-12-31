/**
 * CASES FOR THE PURE RULES DUPLICATED BETWEEN THE TWO CONNECT APPS.
 *
 * `paymentCarriesConnectorBinding`, `paymentWasReverted` and `amountCoversOrderTotal` live once in `order-subscriber/src/guard.ts`
 * and once in `processor/src/utils.ts`: the apps cannot share code (separate `deployAs` units,
 * `rootDir: ./src`). This file exists BYTE-IDENTICAL in `order-subscriber/test/fixtures/` and
 * `processor/test/fixtures/`, and each app's `duplicated-rules.spec.ts` runs its OWN copy of the rules over
 * it. A copy that drifts from this table therefore fails its own app's suite, including under
 * `commercetools connect validate`, which builds and tests each app with only its own folder.
 *
 * `scripts/check-duplicated-rules.mjs` (repository root, outside both apps) checks that the two copies of
 * this file and of the three rules are still the same. Change a rule: change both copies and both copies of
 * this table, then run that script.
 */
export const OURS = 'checkout-stripe';

const connector = { clientId: 'connector-api-client', isPlatformClient: false };

/** [label, payment as commercetools returns it, carries the connector binding?] */
export const BINDING_CASES: Array<[string, unknown, boolean]> = [
  [
    'ours, connector-created, pi_',
    { createdBy: connector, interfaceId: 'pi_1', paymentMethodInfo: { paymentInterface: OURS } },
    true,
  ],
  [
    'ours, seti_',
    { createdBy: connector, interfaceId: 'seti_1', paymentMethodInfo: { paymentInterface: OURS } },
    false,
  ],
  ['ours, no interfaceId', { createdBy: connector, paymentMethodInfo: { paymentInterface: OURS } }, false],
  [
    'ours, null interfaceId',
    { createdBy: connector, interfaceId: null, paymentMethodInfo: { paymentInterface: OURS } },
    false,
  ],
  [
    'sibling, any reference',
    { createdBy: connector, interfaceId: 'gc_1', paymentMethodInfo: { paymentInterface: 'gift' } },
    true,
  ],
  ['sibling, no paymentMethodInfo', { createdBy: connector, interfaceId: 'gc_1' }, true],
  [
    'sibling, null interfaceId',
    { createdBy: connector, interfaceId: null, paymentMethodInfo: { paymentInterface: 'gift' } },
    false,
  ],
  [
    'sibling, /me customer token',
    {
      createdBy: { ...connector, customer: { typeId: 'customer', id: 'c' } },
      interfaceId: 'gc_1',
      paymentMethodInfo: { paymentInterface: 'gift' },
    },
    false,
  ],
  [
    '/me customer token',
    {
      createdBy: { ...connector, customer: { typeId: 'customer', id: 'c' } },
      interfaceId: 'pi_1',
      paymentMethodInfo: { paymentInterface: OURS },
    },
    false,
  ],
  ['/me anonymous token', { createdBy: { ...connector, anonymousId: 'a' }, interfaceId: 'pi_1' }, false],
  [
    'associate',
    { createdBy: { ...connector, associate: { typeId: 'customer', id: 'c' } }, interfaceId: 'gc_1' },
    false,
  ],
  ['no createdBy', { interfaceId: 'pi_1', paymentMethodInfo: { paymentInterface: OURS } }, false],
  ['empty payment', {}, false],
];

export const GROSS = { centAmount: 50000, currencyCode: 'USD' };

/** [label, settled cent amount, settled currency, covers GROSS?] */
export const COVERAGE_CASES: Array<[string, number, string, boolean]> = [
  ['exact cover', 50000, 'USD', true],
  ['overpayment', 50001, 'USD', true],
  ['one cent short', 49999, 'USD', false],
  ['lowercase Stripe currency', 50000, 'usd', true],
  ['other currency, larger number', 999999, 'JPY', false],
  ['zero', 0, 'USD', false],
];

const transactions = (...pairs: Array<[string, string]>) => ({
  transactions: pairs.map(([type, state]) => ({ type, state })),
});

/** [label, payment, was its money given back or released?] */
export const REVERTED_CASES: Array<[string, unknown, boolean]> = [
  ['charge and Refund/Success', transactions(['Charge', 'Success'], ['Refund', 'Success']), true],
  ['charge and Refund/Pending', transactions(['Charge', 'Success'], ['Refund', 'Pending']), true],
  ['charge and Refund/Failure', transactions(['Charge', 'Success'], ['Refund', 'Failure']), false],
  ['charge and Refund/Initial', transactions(['Charge', 'Success'], ['Refund', 'Initial']), false],
  ['CancelAuthorization/Success', transactions(['CancelAuthorization', 'Success']), true],
  ['CancelAuthorization/Pending', transactions(['CancelAuthorization', 'Pending']), true],
  ['CancelAuthorization/Failure', transactions(['CancelAuthorization', 'Failure']), false],
  ['CancelAuthorization/Initial', transactions(['CancelAuthorization', 'Initial']), false],
  [
    'a failed refund and a later successful one',
    transactions(['Charge', 'Success'], ['Refund', 'Failure'], ['Refund', 'Success']),
    true,
  ],
  ['charge only', transactions(['Charge', 'Success']), false],
  ['Chargeback without a Refund', transactions(['Charge', 'Success'], ['Chargeback', 'Success']), false],
  ['no transactions', {}, false],
  ['empty transactions', { transactions: [] }, false],
];
