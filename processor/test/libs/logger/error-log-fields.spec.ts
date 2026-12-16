import { describe, expect, test } from '@jest/globals';
import Stripe from 'stripe';
import { ErrorGeneral } from '@commercetools/connect-payments-sdk';
import { errorLogFields, errorStack, isStripeError } from '../../../src/libs/logger/error-log-fields';

const SECRET = 'pi_synthetic_11111_secret_PLACEHOLDER';

describe('errorLogFields', () => {
  test('keeps the type, message, code and status of a real Stripe error, and nothing else', () => {
    const error = new Stripe.errors.StripeCardError({
      type: 'card_error',
      message: 'Your card was declined.',
      code: 'card_declined',
      statusCode: 402,
      headers: { 'request-id': 'req_synthetic_11111' },
      payment_intent: { id: 'pi_synthetic_11111', client_secret: SECRET },
    } as unknown as Stripe.StripeRawError);

    const fields = errorLogFields(error);

    expect(fields).toStrictEqual({
      errorType: 'StripeCardError',
      errorMessage: 'Your card was declined.',
      errorCode: 'card_declined',
      errorStatus: 402,
    });
    const text = JSON.stringify(fields);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('req_synthetic_11111');
  });

  test.each([
    [undefined, 'undefined'],
    [null, 'null'],
    ['Failed to create stripe customer.', 'Failed to create stripe customer.'],
  ])('a thrown %p is logged as its text, never dereferenced', (thrown, message) => {
    expect(errorLogFields(thrown)).toStrictEqual({ errorMessage: message });
  });

  test('drops a value that is not a primitive, whatever field it sits in', () => {
    const fields = errorLogFields({
      message: 'Unexpected shape',
      code: { payment_intent: { client_secret: SECRET } },
      statusCode: { nested: SECRET },
    });

    expect(fields.errorCode).toBeUndefined();
    expect(fields.errorStatus).toBeUndefined();
    expect(fields.errorMessage).toBe('Unexpected shape');
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  test('takes the status of an Errorx from httpErrorStatus and its type from its name', () => {
    const fields = errorLogFields(new ErrorGeneral('Internal server error.'));

    expect(fields.errorStatus).toBe(500);
    expect(fields.errorMessage).toBe('Internal server error.');
    expect(fields.errorCode).toBe('General');
    expect(fields.errorType).toBe('Errorx');
  });
});

describe('errorStack', () => {
  test('returns the stack of an Error: its type, message and call frames', () => {
    const error = new ErrorGeneral('Internal server error.');

    const stack = errorStack(error);

    expect(stack).toBe(error.stack);
    expect(stack).toContain('Internal server error.');
    expect(stack).toContain('error-log-fields.spec');
  });

  test('the stack of a real Stripe error carries none of its own enumerable properties', () => {
    const error = new Stripe.errors.StripeCardError({
      type: 'card_error',
      message: 'Your card was declined.',
      headers: { 'request-id': 'req_synthetic_11111' },
      payment_intent: { id: 'pi_synthetic_11111', client_secret: SECRET },
    } as unknown as Stripe.StripeRawError);

    const stack = errorStack(error);

    expect(stack).toContain('Your card was declined.');
    expect(stack).not.toContain(SECRET);
    expect(stack).not.toContain('req_synthetic_11111');
  });

  test.each([[undefined], [null], ['Failed to create stripe customer.'], [{ message: 'not an Error', stack: SECRET }]])(
    'returns nothing for %p, which is not an Error',
    (thrown) => {
      expect(errorStack(thrown)).toBeUndefined();
    },
  );
});

describe('isStripeError', () => {
  test('is true for a real Stripe SDK error and for an object carrying the raw Stripe response', () => {
    const stripeError = new Stripe.errors.StripeInvalidRequestError({
      type: 'invalid_request_error',
      message: 'No such payment_intent',
    } as unknown as Stripe.StripeRawError);

    expect(isStripeError(stripeError)).toBe(true);
    expect(isStripeError({ raw: { type: 'card_error' } })).toBe(true);
  });

  test.each([[new TypeError('boom')], [new ErrorGeneral('Internal server error.')], [undefined], [null], ['boom']])(
    'is false for %p',
    (thrown) => {
      expect(isStripeError(thrown)).toBe(false);
    },
  );
});
