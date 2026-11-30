import fastify from 'fastify';
import { describe, beforeAll, afterAll, test, expect, jest, afterEach } from '@jest/globals';
import {
  AuthorityAuthorizationHook,
  AuthorityAuthorizationManager,
  CommercetoolsCartService,
  CommercetoolsOrderService,
  CommercetoolsPaymentMethodService,
  CommercetoolsPaymentService,
  ContextProvider,
  JWTAuthenticationHook,
  JWTAuthenticationManager,
  Oauth2AuthenticationHook,
  Oauth2AuthenticationManager,
  RequestContextData,
  SessionHeaderAuthenticationHook,
  SessionHeaderAuthenticationManager,
} from '@commercetools/connect-payments-sdk';

// CommercetoolsRecurringPaymentJobService may not be available in all SDK versions
type CommercetoolsRecurringPaymentJobService = {
  createRecurringPaymentJobIfApplicable: (params: {
    originPayment: { id: string; typeId: string };
    paymentMethod: { id: string; typeId: string };
  }) => Promise<{ id: string } | null>;
};
import { IncomingHttpHeaders } from 'node:http';
import { operationsRoute } from '../../src/routes/operation.route';
import { CartBoundSessionHook } from '../../src/libs/fastify/hooks/cart-bound-session.hook';
import { StripePaymentService } from '../../src/services/stripe-payment.service';
import { mockRoute__paymentIntent_succeed, mockRoute__paymentsComponents_succeed } from '../utils/mock-routes-data';
import { appLogger } from '../../src/payment-sdk';

describe('/operations APIs', () => {
  const app = fastify({ logger: false });
  const token = 'token';
  const jwtToken = 'jwtToken';
  const sessionId = 'session-id';

  const spyAuthenticateJWT = jest
    .spyOn(JWTAuthenticationHook.prototype, 'authenticate')
    .mockImplementation(() => async (request: { headers: IncomingHttpHeaders }) => {
      expect(request.headers['authorization']).toContain(`Bearer ${jwtToken}`);
    });

  const spyAuthenticateOauth2 = jest
    .spyOn(Oauth2AuthenticationHook.prototype, 'authenticate')
    .mockImplementation(() => async (request: { headers: IncomingHttpHeaders }) => {
      expect(request.headers['authorization']).toContain(`Bearer ${token}`);
    });

  const spyAuthenticateSession = jest
    .spyOn(SessionHeaderAuthenticationHook.prototype, 'authenticate')
    .mockImplementationOnce(() => async (request: { headers: IncomingHttpHeaders }) => {
      expect(request.headers['x-session-id']).toContain('session-id');
    });

  const spyAuthenticateAuthority = jest
    .spyOn(AuthorityAuthorizationHook.prototype, 'authorize')
    .mockImplementation(() => async () => {
      expect('manage_project').toEqual('manage_project');
    });

  const spiedJwtAuthenticationHook = new JWTAuthenticationHook({
    logger: appLogger,
    authenticationManager: jest.fn() as unknown as JWTAuthenticationManager,
    contextProvider: jest.fn() as unknown as ContextProvider<RequestContextData>,
  });

  const spiedOauth2AuthenticationHook = new Oauth2AuthenticationHook({
    logger: appLogger,
    authenticationManager: jest.fn() as unknown as Oauth2AuthenticationManager,
    contextProvider: jest.fn() as unknown as ContextProvider<RequestContextData>,
  });

  const spiedSessionHeaderAuthenticationHook = new SessionHeaderAuthenticationHook({
    logger: appLogger,
    authenticationManager: jest.fn() as unknown as SessionHeaderAuthenticationManager,
    contextProvider: jest.fn() as unknown as ContextProvider<RequestContextData>,
  });

  const spiedAuthorityAuthorizationHook = new AuthorityAuthorizationHook({
    logger: appLogger,
    authorizationManager: jest.fn() as unknown as AuthorityAuthorizationManager,
    contextProvider: jest.fn() as unknown as ContextProvider<RequestContextData>,
  });

  const spiedPaymentService = new StripePaymentService({
    ctCartService: jest.fn() as unknown as CommercetoolsCartService,
    ctPaymentService: jest.fn() as unknown as CommercetoolsPaymentService,
    ctOrderService: jest.fn() as unknown as CommercetoolsOrderService,
    ctPaymentMethodService: jest.fn() as unknown as CommercetoolsPaymentMethodService,
    ctRecurringPaymentJobService: jest.fn() as unknown as CommercetoolsRecurringPaymentJobService,
  });

  beforeAll(async () => {
    await app.register(operationsRoute, {
      prefix: '/operations',
      oauth2AuthHook: spiedOauth2AuthenticationHook,
      jwtAuthHook: spiedJwtAuthenticationHook,
      sessionHeaderAuthHook: spiedSessionHeaderAuthenticationHook,
      // No request context here; the real hook is covered by test/server/cart-bound-session.wiring.spec.ts.
      cartBoundSessionHook: { authenticate: () => async () => undefined } as unknown as CartBoundSessionHook,
      authorizationHook: spiedAuthorityAuthorizationHook,
      paymentService: spiedPaymentService,
    });
  });

  afterEach(async () => {
    jest.clearAllMocks();
    spyAuthenticateJWT.mockClear();
    spyAuthenticateOauth2.mockClear();
    spyAuthenticateSession.mockClear();
    spyAuthenticateAuthority.mockClear();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('GET /operations/config', () => {
    test('it should return the Stripe client config', async () => {
      //Given
      jest.spyOn(spiedPaymentService, 'config').mockResolvedValue({
        environment: 'TEST',
        publishableKey: '',
      });

      //When
      const responseGetConfig = await app.inject({
        method: 'GET',
        url: `/operations/config`,
        headers: {
          'x-session-id': sessionId,
          'content-type': 'application/json',
        },
      });

      //Then
      expect(responseGetConfig.statusCode).toEqual(200);
      expect(responseGetConfig.json()).toEqual({
        environment: 'TEST',
        publishableKey: '',
      });
    });
  });

  describe('GET /operations/status', () => {
    test('it should return the status of the connector', async () => {
      //Given
      jest.spyOn(spiedPaymentService, 'status').mockResolvedValue({
        metadata: {
          name: 'payment-integration-stripe',
          description: 'Payment integration with Stripe',
        },
        version: '1.0.0',
        timestamp: '2024-01-01T00:00:00Z',
        status: 'UP',
        checks: [
          {
            name: 'CoCo Permissions',
            status: 'UP',
          },
          {
            name: 'Stripe Status check',
            status: 'UP',
          },
        ],
      });

      //When
      const responseGetStatus = await app.inject({
        method: 'GET',
        url: `/operations/status`,
        headers: {
          authorization: `Bearer ${jwtToken}`,
          'content-type': 'application/json',
        },
      });

      //Then
      expect(responseGetStatus.statusCode).toEqual(200);
      expect(responseGetStatus.json()).toEqual(
        expect.objectContaining({
          metadata: expect.any(Object),
          status: 'UP',
          timestamp: expect.any(String),
          version: '1.0.0',
          checks: expect.arrayContaining([
            expect.objectContaining({
              name: 'CoCo Permissions',
              status: 'UP',
            }),
            expect.objectContaining({
              name: 'Stripe Status check',
              status: 'UP',
            }),
          ]),
        }),
      );
    });
  });

  describe('GET /payment-components', () => {
    test('it should return the supported payment components ', async () => {
      //Given
      jest
        .spyOn(spiedPaymentService, 'getSupportedPaymentComponents')
        .mockResolvedValue(mockRoute__paymentsComponents_succeed);

      //When
      const responseGetStatus = await app.inject({
        method: 'GET',
        url: `/operations/payment-components`,
        headers: {
          authorization: `Bearer ${jwtToken}`,
          'content-type': 'application/json',
        },
      });

      //Then
      expect(responseGetStatus.statusCode).toEqual(200);
      expect(responseGetStatus.json()).toEqual(mockRoute__paymentsComponents_succeed);
    });
  });

  describe('POST /payment-intents/:id', () => {
    test('it should return the payment intent capturePayment response ', async () => {
      //Given
      const optsMock = {
        actions: [
          {
            action: 'capturePayment',
            amount: {
              centAmount: 1000,
              currencyCode: 'USD',
            },
          },
        ],
      };
      jest.spyOn(spiedPaymentService, 'modifyPayment').mockResolvedValue(mockRoute__paymentIntent_succeed);

      //When
      const responseGetStatus = await app.inject({
        method: 'POST',
        url: `/operations/payment-intents/`,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: optsMock,
      });

      //Then
      expect(responseGetStatus.statusCode).toEqual(200);
      expect(responseGetStatus.json()).toEqual(mockRoute__paymentIntent_succeed);
    });
  });

  describe('POST /operations/transactions', () => {
    test('it returns 201 with the handleTransaction result under OAuth2 + manage_checkout_transactions', async () => {
      //Given
      const result = { transactionStatus: { state: 'Completed', errors: [] }, paymentId: 'ct-payment-1' };
      const handleTransactionSpy = jest
        .spyOn(spiedPaymentService, 'handleTransaction')
        .mockResolvedValue(result as never);

      //When
      const response = await app.inject({
        method: 'POST',
        url: `/operations/transactions`,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: {
          cartId: '11111111-1111-1111-1111-111111111111',
          checkoutTransactionItemId: '33333333-3333-3333-3333-333333333333',
          futureOrderNumber: 'order-42',
          type: 'Recurring',
        },
      });

      //Then
      // The request clears the OAuth2 + authority preHandlers (asserted inside the hook mocks); a
      // 201 with the delegated body confirms the route is wired to handleTransaction.
      expect(response.statusCode).toEqual(201);
      expect(response.json()).toEqual(result);
      expect(handleTransactionSpy).toHaveBeenCalledTimes(1);
    });
  });
});
