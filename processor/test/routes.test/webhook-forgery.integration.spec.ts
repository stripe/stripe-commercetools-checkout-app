import crypto from 'node:crypto';
import fastify, { FastifyInstance } from 'fastify';
import Stripe from 'stripe';
import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import * as Config from '../../src/config/config';
import { classifyWebhookVerificationFailure, stripeWebhooksRoutes } from '../../src/routes/stripe-payment.route';
import { StripeHeaderAuthHook } from '../../src/libs/fastify/hooks/stripe-header-auth.hook';
import { log } from '../../src/libs/logger';

// require (not dynamic import) so jest loads it without --experimental-vm-modules, same plugin as server.ts.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const rawBody = require('fastify-raw-body');

/**
 * Proof against the REAL stripe-node (no constructEvent mock):
 *   (A) the installed SDK itself rejects a signature forged over a blank key (defense in depth);
 *   (B) the webhook route rejects a forged request BEFORE verifying or processing it, for a blank
 *       secret and — the case that proves the route guard on its own — for a non-blank placeholder
 *       the SDK does NOT reject;
 *   (C) a failed verification never echoes anything derived from the real secret back to the caller
 *       or into the log.
 *
 * (B) is built so BOTH assertions fail if the route guard is removed: fastify-raw-body is registered
 * exactly as in server.ts (so request.rawBody is the raw payload constructEvent needs), the signature
 * carries a fresh timestamp inside tolerance, and the paymentService mock stubs every method the
 * success branch calls. For the placeholder case, without the guard constructEvent accepts the forgery
 * (the placeholder is known, so the HMAC matches) and the handler runs the whole success
 * branch → 200 and processStripeEvent IS called; with the guard it is 400 and processStripeEvent is
 * never reached. For the blank case the SDK alone would already throw since 22.6.2, so that row only
 * shows the guard answers first.
 */
describe('forged webhook under an empty or placeholder secret is blocked end-to-end', () => {
  const FORGED_PAYLOAD = JSON.stringify({
    id: 'evt_forged_001',
    type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_forged', amount_received: 50000, status: 'succeeded' } },
  });

  // Fresh timestamp so constructEvent's default 300s tolerance never rejects on time alone — the
  // test must turn on key acceptance, not clock skew.
  const ts = Math.floor(Date.now() / 1000);
  const forgeSignature = (key: string) =>
    `t=${ts},v1=${crypto.createHmac('sha256', key).update(`${ts}.${FORGED_PAYLOAD}`, 'utf8').digest('hex')}`;

  const buildApp = async (signingSecret: string, processStripeEvent: jest.Mock) => {
    // stripeSecretKey lets stripeApi() build a real Stripe client, so constructEvent is the REAL SDK
    // call — not a construction error that would mask whether the guard did the rejecting.
    jest
      .spyOn(Config, 'getConfig')
      .mockReturnValue({ stripeSecretKey: 'sk_test_dummy', stripeWebhookSigningSecret: signingSecret } as any);
    const app = fastify({ logger: false });
    // Register raw-body exactly as server.ts does, so request.rawBody is the payload the signature was
    // computed over — without this, constructEvent throws on undefined rawBody and the test would pass
    // even with the guard removed (it would prove nothing).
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
      // processStripeEvent. They are stubbed so that WITHOUT the guard the forged event flows all the
      // way to a 200 and processStripeEvent is actually called — so both assertions in (B) discriminate
      // (a 500 from a missing stub would let "not called" pass whether or not the guard is present).
      paymentService: {
        reflectOrderPaymentStateBestEffort: jest.fn(() => Promise.resolve()),
        processStripeEvent,
        storePaymentMethod: jest.fn(() => Promise.resolve()),
      } as any,
    });
    await app.ready();
    return app;
  };

  const post = (app: FastifyInstance, signature: string) =>
    app.inject({
      method: 'POST',
      url: '/stripe/webhooks',
      headers: { 'stripe-signature': signature, 'content-type': 'application/json' },
      payload: FORGED_PAYLOAD,
    });

  // (A) The SDK layer on its own — no route, no connector guard. Since 22.6.2 (PR2841) an empty secret
  // throws, and since 23.0.1 (PR2885) a whitespace-only one does too; older releases computed the HMAC
  // with the blank key and accepted these forgeries. The connector pins a release with both,
  // so if the route guard were ever removed the SDK still refuses. This fails on any
  // stripe-node that would verify a signature under a blank key, and the message assertion pins the
  // reason: it must be the blank-secret check, not an incidental mismatch.
  test.each([
    ['', 'empty'],
    ['   ', 'whitespace-only'],
  ])('(A) the installed stripe-node REJECTS a signature forged over a %s secret (%s)', (secret) => {
    const stripe = new Stripe('sk_test_dummy');
    const v1 = crypto.createHmac('sha256', secret).update(`${ts}.${FORGED_PAYLOAD}`, 'utf8').digest('hex');
    const verify = () => stripe.webhooks.constructEvent(FORGED_PAYLOAD, `t=${ts},v1=${v1}`, secret);
    expect(verify).toThrow(Stripe.errors.StripeSignatureVerificationError);
    expect(verify).toThrow(/^No webhook secret value was provided/);
  });

  describe('(B) the route rejects a forged request before verifying it', () => {
    let app: FastifyInstance;
    const processStripeEvent = jest.fn(() => Promise.resolve());

    afterEach(async () => {
      jest.restoreAllMocks();
      processStripeEvent.mockClear();
      await app.close();
    });

    // 'whsec_test' is in the guard's placeholder list and stripe-node does NOT reject it: anyone
    // who knows it can sign a valid HMAC, so only the route guard stands between that request and a 200.
    // This row fails if the guard is removed; the blank row would not (the SDK rejects '' by itself).
    test.each([
      ['whsec_test', 'a non-blank placeholder the SDK accepts'],
      ['', 'an empty secret'],
    ])('returns 400 and never processes the event when the secret is %j (%s)', async (secret) => {
      app = await buildApp(secret, processStripeEvent);

      const response = await post(app, forgeSignature(secret));

      expect(response.statusCode).toBe(400);
      expect(response.body).toBe('Webhook Error: signing secret is not configured');
      expect(processStripeEvent).not.toHaveBeenCalled();
    });
  });

  // (C) Since 23.2.0 (absent through 23.1.0), when the Stripe-Signature header carries a `secret=` field
  // with an asterisk mask, stripe-node builds its error message from the REAL secret: its length and its
  // last four characters (getMismatchedSecretErrorMessage, stripe/cjs/Webhooks.js:221-235). The header
  // is caller-controlled and the route is unauthenticated, so anything that echoes err.message turns
  // the endpoint into an oracle for the signing secret. Neither the 400 body nor the log may carry it.
  describe('(C) a failed verification never discloses anything derived from the signing secret', () => {
    let app: FastifyInstance;
    const processStripeEvent = jest.fn(() => Promise.resolve());
    const REAL_SECRET = 'whsec_configuredSigningSecretValueQ7zK';
    const SUFFIX = REAL_SECRET.slice(-4);

    afterEach(async () => {
      jest.restoreAllMocks();
      processStripeEvent.mockClear();
      await app.close();
    });

    test('secret=* in the header: neither the 400 body nor the log contains the length or suffix', async () => {
      const logError = jest.spyOn(log, 'error').mockImplementation(() => log);
      app = await buildApp(REAL_SECRET, processStripeEvent);

      // Precondition: the installed SDK really does build the disclosing message for this header, so
      // the assertions below test the route's handling and not an SDK that no longer leaks.
      const probe = `${forgeSignature('wrong-guess')},secret=whsec_****`;
      expect(() => new Stripe('sk_test_dummy').webhooks.constructEvent(FORGED_PAYLOAD, probe, REAL_SECRET)).toThrow(
        `ends in \`${SUFFIX}\``,
      );

      const response = await post(app, probe);

      expect(response.statusCode).toBe(400);
      expect(response.body).toBe('Webhook Error: signature verification failed');
      expect(response.body).not.toContain(SUFFIX);
      expect(processStripeEvent).not.toHaveBeenCalled();

      expect(logError).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(logError.mock.calls);
      expect(logged).not.toContain(SUFFIX);
      expect(logged).not.toContain(`${REAL_SECRET.length} characters`);
      // Still diagnosable: a fixed reason code says the header's secret hint did not match ours.
      expect(logged).toContain('signing_secret_mismatch');
      expect(logged).toContain('StripeSignatureVerificationError');
    });
  });

  // (D) The reason codes the route logs instead of the SDK message, fed with messages the REAL SDK
  // throws (not hand-written strings), so an SDK that rewords a message turns this red instead of
  // silently degrading the log to `unrecognized`. Every code the classifier knows is produced here by the
  // real SDK; the payload column defaults to the forged JSON string.
  test.each<[string, string, string, unknown?]>([
    ['blank_signing_secret', forgeSignature(''), ''],
    ['missing_signature_header', '', 'whsec_realSecret'],
    ['malformed_signature_header', 'garbage', 'whsec_realSecret'],
    ['no_v1_signature', `t=${ts},v0=abc`, 'whsec_realSecret'],
    [
      'timestamp_outside_tolerance',
      // A valid signature under the right key, an hour old: the SDK checks the match before the age.
      `t=${ts - 3600},v1=${crypto
        .createHmac('sha256', 'whsec_realSecret')
        .update(`${ts - 3600}.${FORGED_PAYLOAD}`, 'utf8')
        .digest('hex')}`,
      'whsec_realSecret',
    ],
    ['signature_mismatch', forgeSignature('wrong-key'), 'whsec_realSecret'],
    ['signing_secret_mismatch', `${forgeSignature('wrong-key')},secret=whsec_****`, 'whsec_realSecret'],
    ['raw_body_mismatch', `${forgeSignature('wrong-key')},payload=deadbeef`, 'whsec_realSecret'],
    // An empty raw body (e.g. a rawBody misconfiguration that yields '').
    ['missing_payload', forgeSignature('wrong-key'), 'whsec_realSecret', ''],
    // A body already parsed into an object (raw body lost) and a signature that does not match it.
    ['invalid_payload_type', forgeSignature('wrong-key'), 'whsec_realSecret', JSON.parse(FORGED_PAYLOAD)],
  ])('(D) classifies the SDK failure as %s', (expected, header, secret, payload = FORGED_PAYLOAD) => {
    let thrown: unknown;
    try {
      new Stripe('sk_test_dummy').webhooks.constructEvent(payload as string, header, secret);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Stripe.errors.StripeSignatureVerificationError);
    expect(classifyWebhookVerificationFailure(thrown as Error)).toBe(expected);
  });

  test('(D) anything else is unrecognized, never a guess', () => {
    expect(classifyWebhookVerificationFailure(new Error('something new'))).toBe('unrecognized');
    expect(classifyWebhookVerificationFailure({})).toBe('unrecognized');
  });
});
