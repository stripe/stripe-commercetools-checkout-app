import crypto from 'node:crypto';
import fastify, { FastifyInstance } from 'fastify';
import Stripe from 'stripe';
import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import * as Config from '../../src/config/config';
import { stripeWebhooksRoutes } from '../../src/routes/stripe-payment.route';
import { StripeHeaderAuthHook } from '../../src/libs/fastify/hooks/stripe-header-auth.hook';

// require (not dynamic import) so jest loads it without --experimental-vm-modules, same plugin as server.ts.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const rawBody = require('fastify-raw-body');

/**
 * SB3-255 — airtight, double-sided proof against the REAL stripe-node (no constructEvent mock):
 *   (A) the installed SDK WOULD accept a signature forged over the empty key (the vulnerability), and
 *   (B) the webhook route rejects that exact forged request BEFORE verifying or processing it.
 *
 * (B) is built so BOTH assertions fail if the route guard is removed: fastify-raw-body is registered
 * exactly as in server.ts (so request.rawBody is the raw payload constructEvent needs), the signature
 * carries a fresh timestamp inside tolerance, and the paymentService mock stubs every method the
 * success branch calls. Without the guard, constructEvent accepts the forgery over the empty key and
 * the handler runs the whole success branch → 200 and processStripeEvent IS called; with the guard it
 * is 400 and processStripeEvent is never reached.
 */
describe('SB3-255 — forged webhook under an empty secret is blocked end-to-end', () => {
  const FORGED_PAYLOAD = JSON.stringify({
    id: 'evt_forged_001',
    type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_forged', amount_received: 50000, status: 'succeeded' } },
  });

  // Fresh timestamp so constructEvent's default 300s tolerance never rejects on time alone — the
  // test must turn on key acceptance, not clock skew.
  const ts = Math.floor(Date.now() / 1000);
  const forgedV1 = crypto.createHmac('sha256', '').update(`${ts}.${FORGED_PAYLOAD}`, 'utf8').digest('hex');
  const forgedSignature = `t=${ts},v1=${forgedV1}`;

  test('(A) the installed stripe-node ACCEPTS the forgery when the secret is empty (the vuln is real)', () => {
    const stripe = new Stripe('sk_test_dummy');
    const event = stripe.webhooks.constructEvent(FORGED_PAYLOAD, forgedSignature, '', 86400 * 3650);
    expect(event.type).toBe('payment_intent.succeeded');
  });

  describe('(B) the route rejects that same forged request', () => {
    let app: FastifyInstance;
    const processStripeEvent = jest.fn(() => Promise.resolve());

    beforeEach(async () => {
      // stripeSecretKey lets stripeApi() build a real Stripe client, so constructEvent is the REAL
      // SDK call (which accepts a forgery over the empty key) — not a construction error that would
      // mask whether the guard did the rejecting.
      jest
        .spyOn(Config, 'getConfig')
        .mockReturnValue({ stripeSecretKey: 'sk_test_dummy', stripeWebhookSigningSecret: '' } as any);
      app = fastify({ logger: false });
      // Register raw-body exactly as server.ts does, so request.rawBody is the payload the signature
      // was computed over — without this, constructEvent throws on undefined rawBody and the test
      // would pass even with the guard removed (it would prove nothing).
      await app.register(rawBody, {
        field: 'rawBody',
        global: false,
        encoding: false,
        runFirst: true,
        routes: ['/stripe/webhooks'],
      });
      await app.register(stripeWebhooksRoutes, {
        stripeHeaderAuthHook: new StripeHeaderAuthHook(),
        // The success branch calls reflectOrderPaymentStateBestEffort and storePaymentMethod around
        // processStripeEvent (stripe-payment.route.ts:280-283). They are stubbed so that WITHOUT the
        // guard the forged event flows all the way to a 200 and processStripeEvent is actually
        // called — so both assertions below discriminate (a 500 from a missing stub would let the
        // "not called" assertion pass whether or not the guard is present).
        paymentService: {
          reflectOrderPaymentStateBestEffort: jest.fn(() => Promise.resolve()),
          processStripeEvent,
          storePaymentMethod: jest.fn(() => Promise.resolve()),
        } as any,
      });
      await app.ready();
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      processStripeEvent.mockClear();
      await app.close();
    });

    test('returns 400 and never processes the forged event (fails if the guard is removed)', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/stripe/webhooks',
        headers: { 'stripe-signature': forgedSignature, 'content-type': 'application/json' },
        payload: FORGED_PAYLOAD,
      });

      expect(response.statusCode).toBe(400);
      expect(processStripeEvent).not.toHaveBeenCalled();
    });
  });
});
