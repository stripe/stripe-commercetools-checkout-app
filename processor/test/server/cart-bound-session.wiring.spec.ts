/**
 * SB3-232 / ADR-020 — the cart-bound session guard, through the REAL plugins.
 *
 * Since connect-payments-sdk 1.5.0 the SDK session hook accepts a commercetools session that is not bound
 * to a cart. The connector rejects it itself, with a route-level preHandler that must run after the SDK hook
 * on every session route. The route specs inject a no-op in its place (they have no request context), so
 * this file is what proves the production wiring: the real plugins, the real hook, the real error handler.
 * The route option types only force each route PLUGIN to receive the hook; a route inside it that lists the
 * SDK hook alone still type-checks. So the session routes are discovered here, not trusted to a list: every
 * route whose preHandler holds the SDK session hook must also hold the cart-bound hook after it, and must be
 * in the table below (which carries what driving it needs). A route registered without the hook fails the
 * discovery and cart-less cases here; a hook added at plugin level (which would run before the SDK hook has
 * set the session) fails the cart-bound ones. The stubbed SDK hook always
 * sets an authentication, so a guard that lets a request with NO authentication through is not caught here:
 * test/libs/fastify/context/context.spec.ts covers that case.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import Fastify, { FastifyInstance, RouteOptions } from 'fastify';
import {
  SessionAuthentication,
  SessionHeaderAuthenticationHook,
  SessionPrincipal,
} from '@commercetools/connect-payments-sdk';
import { requestContextPlugin, updateRequestContext } from '../../src/libs/fastify/context/context';
import { errorHandler } from '../../src/libs/fastify/error-handler';
import stripePaymentPlugin from '../../src/server/plugins/stripe-payment.plugin';
import operationPlugin from '../../src/server/plugins/operation.plugin';
import { StripePaymentService } from '../../src/services/stripe-payment.service';
import { CartBoundSessionHook } from '../../src/libs/fastify/hooks/cart-bound-session.hook';

jest.mock('../../src/libs/logger/index');

type ServiceMethod =
  | 'getCustomerSession'
  | 'createPaymentIntentStripe'
  | 'updatePaymentIntentStripeSuccessful'
  | 'getExpressPaymentData'
  | 'initializeCartPayment'
  | 'config';

const sessionRoutes: Array<{
  name: string;
  method: 'GET' | 'POST';
  url: string;
  payload?: object;
  service: ServiceMethod;
}> = [
  { name: 'GET /customer/session', method: 'GET', url: '/customer/session', service: 'getCustomerSession' },
  { name: 'GET /payments', method: 'GET', url: '/payments', service: 'createPaymentIntentStripe' },
  {
    name: 'POST /confirmPayments/:id',
    method: 'POST',
    url: '/confirmPayments/payment-ref-1',
    // A valid body: fastify validates it BEFORE preHandler, so an invalid one would be a 400 that never reaches the guard.
    payload: { paymentIntent: 'pi_test' },
    service: 'updatePaymentIntentStripeSuccessful',
  },
  { name: 'GET /express-payment-data', method: 'GET', url: '/express-payment-data', service: 'getExpressPaymentData' },
  {
    name: 'GET /config-element/:paymentComponent',
    method: 'GET',
    url: '/config-element/payment',
    service: 'initializeCartPayment',
  },
  { name: 'GET /operations/config', method: 'GET', url: '/operations/config', service: 'config' },
];

const basePrincipal: SessionPrincipal = {
  allowedPaymentMethods: [],
  processorUrl: 'http://127.0.0.1',
};

describe('cart-bound session guard — real plugin wiring', () => {
  let app: FastifyInstance;
  let principal: SessionPrincipal = basePrincipal;
  const serviceSpies = {} as Record<ServiceMethod, ReturnType<typeof jest.spyOn>>;
  // The functions each hook's authenticate() handed to a route, to recognise them in its preHandler.
  const sdkSessionHooks = new Set<unknown>();
  const cartBoundHooks = new Set<unknown>();
  // Every registered route whose preHandler holds the SDK session hook: `{METHOD} {url}` → its preHandler.
  const discoveredSessionRoutes = new Map<string, unknown[]>();

  beforeAll(async () => {
    // Stands in for the SDK session hook: it puts the session into the request context, as the real one does.
    // Installed BEFORE the plugins register, because they call authenticate() when they define the routes.
    jest.spyOn(SessionHeaderAuthenticationHook.prototype, 'authenticate').mockImplementation(() => {
      const hook = async () => {
        updateRequestContext({ authentication: new SessionAuthentication('session-id', principal) });
      };
      sdkSessionHooks.add(hook);
      return hook;
    });
    // The real cart-bound hook, only recorded.
    const realCartBoundAuthenticate = CartBoundSessionHook.prototype.authenticate;
    jest.spyOn(CartBoundSessionHook.prototype, 'authenticate').mockImplementation(function (
      this: CartBoundSessionHook,
    ) {
      const hook = realCartBoundAuthenticate.call(this);
      cartBoundHooks.add(hook);
      return hook;
    });

    app = Fastify();
    // On the root instance before the plugins, so it sees the routes they register (with their prefix).
    app.addHook('onRoute', (route: RouteOptions) => {
      const preHandler = route.preHandler === undefined ? [] : [route.preHandler].flat();
      if (!preHandler.some((hook) => sdkSessionHooks.has(hook))) {
        return;
      }
      // HEAD routes fastify derives from a GET share its preHandler; the GET is what the table names.
      [route.method]
        .flat()
        .filter((method) => method !== 'HEAD')
        .forEach((method) => discoveredSessionRoutes.set(`${method} ${route.url}`, preHandler));
    });
    app.setErrorHandler(errorHandler);
    await app.register(requestContextPlugin);
    await app.register(stripePaymentPlugin);
    await app.register(operationPlugin);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    // On the prototype: operation.plugin uses the instance built in app.ts, stripe-payment.plugin builds its own.
    (
      [
        'getCustomerSession',
        'createPaymentIntentStripe',
        'updatePaymentIntentStripeSuccessful',
        'getExpressPaymentData',
        'initializeCartPayment',
        'config',
      ] as ServiceMethod[]
    ).forEach((method) => {
      serviceSpies[method]?.mockRestore();
      serviceSpies[method] = jest
        .spyOn(StripePaymentService.prototype, method)
        .mockRejectedValue(new Error('handler reached') as never);
    });
  });

  test('the table below lists exactly the routes that run the SDK session hook', () => {
    expect([...discoveredSessionRoutes.keys()].sort()).toEqual(sessionRoutes.map((route) => route.name).sort());
  });

  test('every route that runs the SDK session hook runs the cart-bound hook after it', () => {
    expect(discoveredSessionRoutes.size).toBeGreaterThan(0);
    discoveredSessionRoutes.forEach((preHandler, route) => {
      const sdkIndex = preHandler.findIndex((hook) => sdkSessionHooks.has(hook));
      const cartBoundIndex = preHandler.findIndex((hook) => cartBoundHooks.has(hook));
      expect({ route, cartBoundAfterSdk: cartBoundIndex > sdkIndex }).toEqual({ route, cartBoundAfterSdk: true });
    });
  });

  test.each(sessionRoutes)('$name rejects a session with no cart: 401, handler never runs', async (route) => {
    principal = { ...basePrincipal, paymentId: 'payment-1' };

    const response = await app.inject({
      method: route.method,
      url: route.url,
      headers: { 'x-session-id': 'session-id' },
      payload: route.payload,
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().message).toBe('Session is not active');
    expect(serviceSpies[route.service]).not.toHaveBeenCalled();
  });

  test.each(sessionRoutes)('$name lets a cart-bound session through to its handler', async (route) => {
    principal = { ...basePrincipal, cartId: 'cart-1' };

    const response = await app.inject({
      method: route.method,
      url: route.url,
      headers: { 'x-session-id': 'session-id' },
      payload: route.payload,
    });

    expect(response.statusCode).not.toBe(401);
    expect(serviceSpies[route.service]).toHaveBeenCalledTimes(1);
  });
});
