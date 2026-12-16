import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import Fastify, { type FastifyInstance, FastifyError } from 'fastify';
import Stripe from 'stripe';
import { errorHandler } from '../../../src/libs/fastify/error-handler';
import { ErrorAuthErrorResponse, Errorx, ErrorxAdditionalOpts } from '@commercetools/connect-payments-sdk';
import { requestContextPlugin } from '../../../src/libs/fastify/context/context';
import { FastifySchemaValidationError } from 'fastify/types/schema';
import { log } from '../../../src/libs/logger';
import { wrapStripeError } from '../../../src/clients/stripe.client';

const SECRET = 'pi_synthetic_11111_secret_PLACEHOLDER';

// A real Stripe SDK error, as a failed call on a confirmed PaymentIntent raises it: the PaymentIntent
// (client_secret included) and the response headers are own enumerable properties.
const makeStripeCardError = () =>
  new Stripe.errors.StripeCardError({
    type: 'card_error',
    message: 'Your card was declined.',
    code: 'card_declined',
    statusCode: 402,
    headers: { 'request-id': 'req_synthetic_11111' },
    payment_intent: { id: 'pi_synthetic_11111', client_secret: SECRET },
  } as unknown as Stripe.StripeRawError);

describe('error-handler', () => {
  let fastify: FastifyInstance;
  beforeEach(async () => {
    fastify = Fastify();
    fastify.setErrorHandler(errorHandler);
    await fastify.register(requestContextPlugin);
  });

  afterEach(async () => {
    await fastify.close();
  });

  test('errox error', async () => {
    fastify.get('/', () => {
      throw new Errorx({
        code: 'ErrorCode',
        message: 'someMessage',
        httpErrorStatus: 404,
      });
    });

    const response = await fastify.inject({
      method: 'GET',
      url: '/',
    });

    expect(response.json()).toStrictEqual({
      message: 'someMessage',
      statusCode: 404,
      errors: [
        {
          code: 'ErrorCode',
          message: 'someMessage',
        },
      ],
    });
  });

  test('errox with fields', async () => {
    fastify.get('/', () => {
      throw new Errorx({
        code: 'ErrorCode',
        message: 'someMessage',
        httpErrorStatus: 404,
        fields: {
          test: 'field1',
        },
      });
    });

    const response = await fastify.inject({
      method: 'GET',
      url: '/',
    });

    expect(response.json()).toStrictEqual({
      message: 'someMessage',
      statusCode: 404,
      errors: [
        {
          code: 'ErrorCode',
          message: 'someMessage',
          test: 'field1',
        },
      ],
    });
  });

  test('general error', async () => {
    fastify.get('/', () => {
      throw new Error('some message goes here');
    });

    const response = await fastify.inject({
      method: 'GET',
      url: '/',
    });

    expect(response.json()).toStrictEqual({
      message: 'Internal server error.',
      statusCode: 500,
      errors: [
        {
          code: 'General',
          message: 'Internal server error.',
        },
      ],
    });
  });

  test('Fastify error with missing required field', async () => {
    const validationError: FastifySchemaValidationError = {
      keyword: 'required',
      instancePath: 'instancePath/domain/value',
      schemaPath: 'schemaPath/domain/value',
      params: {
        missingProperty: 'dummy-field',
      },
      message: 'fastify-error-message',
    };
    const fastifyError: FastifyError = {
      code: 'ErrorCode',
      name: 'fastify-error',
      message: 'fastify-error-message',
      validation: [validationError],
    };
    fastify.get('/', () => {
      throw fastifyError;
    });

    const response = await fastify.inject({
      method: 'GET',
      url: '/',
    });
    expect(response.json()).toStrictEqual({
      message: 'A value is required for field dummy-field.',
      statusCode: 400,
      errors: [
        {
          code: 'RequiredField',
          field: 'dummy-field',
          message: 'A value is required for field dummy-field.',
        },
      ],
    });
  });

  test('ErrorAuthErrorResponse', async () => {
    const opts: ErrorxAdditionalOpts = {
      privateFields: {},
      privateMessage: '',
      fields: {},
      skipLog: true,
      cause: undefined,
    };
    const authErrorResponse: ErrorAuthErrorResponse = new ErrorAuthErrorResponse('someMessage', opts, '401');

    fastify.get('/', () => {
      throw authErrorResponse;
    });

    const response = await fastify.inject({
      method: 'GET',
      url: '/',
    });
    expect(response.json()).toStrictEqual({
      message: 'someMessage',
      statusCode: 401,
      errors: [
        {
          code: '401',
          message: 'someMessage',
        },
      ],
      error: '401',
      error_description: 'someMessage',
    });
  });

  // The handler logged each Errorx whole, and an Errorx carries the original error in `cause`
  // — for a Stripe failure, the Stripe error with the full PaymentIntent and its client_secret.
  describe('logging never carries the original error whole', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const spyOnLog = (level: 'error' | 'debug') => jest.spyOn(log, level).mockImplementation((() => log) as never);

    test('a StripeApiError logs its cause reduced to scalars, and answers as before', async () => {
      const logError = spyOnLog('error');
      fastify.get('/', () => {
        throw wrapStripeError(makeStripeCardError());
      });

      const response = await fastify.inject({ method: 'GET', url: '/' });

      expect(response.statusCode).toBe(402);
      expect(response.json()).toStrictEqual({
        message: 'Your card was declined.',
        statusCode: 402,
        errors: [{ code: 'card_declined', message: 'Your card was declined.' }],
      });
      const text = JSON.stringify(logError.mock.calls);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain('req_synthetic_11111');
      expect(text).toContain('card_declined');
      expect(text).toContain('StripeCardError');
    });

    test('an Errorx keeps its own stack in the log, while its cause stays reduced to four scalars', async () => {
      const logError = spyOnLog('error');
      let thrown: Error | undefined;
      fastify.get('/', () => {
        thrown = wrapStripeError(makeStripeCardError());
        throw thrown;
      });

      await fastify.inject({ method: 'GET', url: '/' });

      expect(logError).toHaveBeenCalledTimes(1);
      const meta = logError.mock.calls[0][1] as Record<string, unknown>;
      expect(meta.errorStack).toBe(thrown?.stack);
      expect(meta.errorStack).toContain('error-handler.spec');
      expect(Object.keys(meta.cause as object).sort()).toStrictEqual([
        'errorCode',
        'errorMessage',
        'errorStatus',
        'errorType',
      ]);
      expect(JSON.stringify(logError.mock.calls)).not.toContain(SECRET);
    });

    test('a raw Stripe error reaching the 500 fallback logs its message, never the error', async () => {
      const logError = spyOnLog('error');
      fastify.get('/', () => {
        throw makeStripeCardError();
      });

      const response = await fastify.inject({ method: 'GET', url: '/' });

      expect(response.json()).toStrictEqual({
        message: 'Internal server error.',
        statusCode: 500,
        errors: [{ code: 'General', message: 'Internal server error.' }],
      });
      const text = JSON.stringify(logError.mock.calls);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain('req_synthetic_11111');
      expect(text).toContain('Your card was declined.');
      const meta = logError.mock.calls[0][1] as Record<string, unknown>;
      expect(meta.cause).not.toHaveProperty('errorStack');
    });

    test('a plain error reaching the 500 fallback logs the stack of the error thrown, not only the wrapper', async () => {
      const logError = spyOnLog('error');
      const thrown = new TypeError("Cannot read properties of undefined (reading 'id')");
      fastify.get('/', () => {
        throw thrown;
      });

      await fastify.inject({ method: 'GET', url: '/' });

      expect(logError).toHaveBeenCalledTimes(1);
      const meta = logError.mock.calls[0][1] as Record<string, unknown>;
      expect(meta.cause).toStrictEqual({
        errorType: 'TypeError',
        errorMessage: "Cannot read properties of undefined (reading 'id')",
        errorCode: undefined,
        errorStatus: undefined,
        errorStack: thrown.stack,
      });
      expect((meta.cause as Record<string, string>).errorStack).toContain('error-handler.spec');
      expect(meta.errorStack).toContain('error-handler.ts');
    });

    test('an Errorx with skipLog keeps its privateMessage in the debug line', async () => {
      const logDebug = spyOnLog('debug');
      fastify.get('/', () => {
        throw new Errorx({
          code: 'ErrorCode',
          message: 'someMessage',
          httpErrorStatus: 404,
          privateMessage: 'payment 11111 was not found for this cart',
          skipLog: true,
        });
      });

      await fastify.inject({ method: 'GET', url: '/' });

      expect(logDebug).toHaveBeenCalledWith(
        'someMessage',
        expect.objectContaining({ privateMessage: 'payment 11111 was not found for this cart' }),
      );
    });
  });
});
