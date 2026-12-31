import { describe, expect, test } from '@jest/globals';
import { amountCoversOrderTotal, paymentCarriesConnectorBinding, paymentWasReverted } from '../../src/utils';
import { BINDING_CASES, COVERAGE_CASES, GROSS, OURS, REVERTED_CASES } from '../fixtures/duplicated-rules.cases';

// This app's copy of the rules duplicated with the order-subscriber, over the shared table (see the fixture's docblock).
describe('duplicated pure rules — this copy answers the shared table', () => {
  test.each(BINDING_CASES)('binding — %s', (_label, payment, expected) => {
    expect(paymentCarriesConnectorBinding(payment as Parameters<typeof paymentCarriesConnectorBinding>[0], OURS)).toBe(
      expected,
    );
  });

  test.each(REVERTED_CASES)('reverted — %s', (_label, payment, expected) => {
    expect(paymentWasReverted(payment as Parameters<typeof paymentWasReverted>[0])).toBe(expected);
  });

  test.each(COVERAGE_CASES)('coverage — %s', (_label, settled, currency, expected) => {
    expect(amountCoversOrderTotal(settled, currency, GROSS)).toBe(expected);
  });
});
