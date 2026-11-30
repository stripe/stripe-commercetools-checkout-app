import { describe, test, expect, afterEach, jest, beforeEach } from '@jest/globals';
import { ErrorAuthErrorResponse, SessionAuthentication, SessionPrincipal } from '@commercetools/connect-payments-sdk';
import * as Context from '../../../../src/libs/fastify/context/context';

describe('context', () => {
  const sessionId: string = '123456-123456-123456-123456';
  const principal: SessionPrincipal = {
    cartId: '123456',
    allowedPaymentMethods: [],
    processorUrl: 'http://127.0.0.1',
    paymentInterface: 'dummyPaymentInterface',
    merchantReturnUrl: 'https://merchant.return.url',
  };

  const mockSessionAuthentication: SessionAuthentication = new SessionAuthentication(sessionId, principal);

  beforeEach(() => {
    jest.setTimeout(10000);
    jest.resetAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('getCtSessionIdFromContext', async () => {
    const mockRequestContext = {
      authentication: mockSessionAuthentication,
    };
    jest.spyOn(Context, 'getRequestContext').mockReturnValue(mockRequestContext);
    const result = Context.getCtSessionIdFromContext();
    expect(result).toStrictEqual(sessionId);
  });

  test('getAllowedPaymentMethodsFromContext', async () => {
    const mockRequestContext = {
      authentication: mockSessionAuthentication,
    };
    jest.spyOn(Context, 'getRequestContext').mockReturnValue(mockRequestContext);
    const result = Context.getAllowedPaymentMethodsFromContext();
    expect(result).toHaveLength(0);
  });

  test('getCartIdFromContext', async () => {
    const mockRequestContext = {
      authentication: mockSessionAuthentication,
    };
    jest.spyOn(Context, 'getRequestContext').mockReturnValue(mockRequestContext);
    const result = Context.getCartIdFromContext();
    expect(result).toStrictEqual('123456');
  });

  // Since connect-payments-sdk 1.5.0 the SDK session hook accepts sessions with no cart,
  // so the getter is what keeps rejecting them with the 401 the SDK returned up to 1.2.2.
  describe('getCartIdFromContext — cart-bound session guard', () => {
    test('returns the cartId of a principal that also carries a paymentId (1.5.0 shape)', () => {
      const authentication = new SessionAuthentication(sessionId, { ...principal, paymentId: 'payment-1' });
      jest.spyOn(Context, 'getRequestContext').mockReturnValue({ authentication });
      expect(Context.getCartIdFromContext()).toStrictEqual('123456');
    });

    test('throws a 401 "Session is not active" when the principal has no cartId', () => {
      const cartless: SessionPrincipal = { ...principal, cartId: undefined, paymentId: 'payment-1' };
      const authentication = new SessionAuthentication(sessionId, cartless);
      jest.spyOn(Context, 'getRequestContext').mockReturnValue({ authentication });
      expect.assertions(3);
      expect(() => Context.getCartIdFromContext()).toThrow(ErrorAuthErrorResponse);
      try {
        Context.getCartIdFromContext();
      } catch (e) {
        expect((e as ErrorAuthErrorResponse).httpErrorStatus).toBe(401);
        expect((e as ErrorAuthErrorResponse).message).toBe('Session is not active');
      }
    });

    test('throws the same 401 when the request context carries no authentication', () => {
      jest.spyOn(Context, 'getRequestContext').mockReturnValue({});
      expect(() => Context.getCartIdFromContext()).toThrow(ErrorAuthErrorResponse);
    });
  });

  test('getMerchantReturnUrlFromContext', async () => {
    const mockRequestContext = {
      authentication: mockSessionAuthentication,
    };
    jest.spyOn(Context, 'getRequestContext').mockReturnValue(mockRequestContext);
    const result = Context.getMerchantReturnUrlFromContext();
    expect(result).toStrictEqual('https://merchant.return.url');
  });

  test('getProcessorUrlFromContext', async () => {
    const mockRequestContext = {
      authentication: mockSessionAuthentication,
    };
    jest.spyOn(Context, 'getRequestContext').mockReturnValue(mockRequestContext);
    const result = Context.getProcessorUrlFromContext();
    expect(result).toStrictEqual('http://127.0.0.1');
  });
});
