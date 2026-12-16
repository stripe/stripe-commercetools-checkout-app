import { describe, test, expect, afterEach, jest, beforeEach } from '@jest/globals';
import * as StripeClient from '../../src/clients/stripe.client';
import { mockCancelPaymentErrorResult } from '../utils/mock-payment-results';
import { StripeApiError } from '../../src/errors/stripe-api.error';
import * as Logger from '../../src/libs/logger';

jest.mock('../../src/libs/logger');

describe('stripeApi', () => {
  // The server-side API version is pinned in the connector, not inherited from the SDK. If a
  // stripe-node upgrade ever reaches the client without the pin, this fails instead of payments
  // silently moving to a new API version.
  test('sends every server-side call with the pinned API version, not the SDK default', () => {
    const client = StripeClient.stripeApi();
    expect(StripeClient.STRIPE_SERVER_API_VERSION).toBe('2026-02-25.clover');
    expect(client.getApiField('version')).toBe('2026-02-25.clover');
  });
});

describe('wrapStripeError', () => {
  beforeEach(() => {
    jest.setTimeout(10000);
    jest.resetAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('should return the original error due to a general error', async () => {
    const error = new Error('Error');

    const result = StripeClient.wrapStripeError(error);

    expect(result.message).toBe('Error');
    expect(Logger.log.error).toHaveBeenCalledTimes(1);
  });

  test('should return a StripeApiError', async () => {
    const result = StripeClient.wrapStripeError(JSON.parse(JSON.stringify(mockCancelPaymentErrorResult)));

    const resultStripeApiError = result as StripeApiError;

    expect(result).toBeInstanceOf(StripeApiError);
    expect(resultStripeApiError.message).toBe('No such payment_intent: 07bd2613-8daf-4760-a5c4-21d6cca91276');
    expect(resultStripeApiError.code).toBe('resource_missing');
  });

  // An error with no `raw` is logged here before it is returned; logging it whole wrote any
  // PaymentIntent or response headers it carried into the log.
  test('logs only the scalars of an error without raw, and still returns it unchanged', () => {
    const error = Object.assign(new Error('socket hang up'), {
      code: 'ECONNRESET',
      payment_intent: { id: 'pi_synthetic_11111', client_secret: 'pi_synthetic_11111_secret_PLACEHOLDER' },
      headers: { 'request-id': 'req_synthetic_11111' },
    });

    const result = StripeClient.wrapStripeError(error);

    expect(result).toBe(error);
    const text = JSON.stringify((Logger.log.error as jest.Mock).mock.calls);
    expect(text).not.toContain('pi_synthetic_11111_secret_PLACEHOLDER');
    expect(text).not.toContain('req_synthetic_11111');
    expect(text).toContain('socket hang up');
    expect(text).toContain('ECONNRESET');
  });

  test('logs the stack of an error without raw, so the log says where it was thrown', () => {
    const error = new TypeError("Cannot read properties of undefined (reading 'id')");

    StripeClient.wrapStripeError(error);

    expect(Logger.log.error).toHaveBeenCalledWith(
      'Unexpected error calling Stripe API:',
      expect.objectContaining({ errorType: 'TypeError', errorStack: error.stack }),
    );
    expect(error.stack).toContain('stripe.client.spec');
  });
});
