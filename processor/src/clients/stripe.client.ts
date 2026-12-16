import Stripe from 'stripe';
import { getConfig } from '../config/config';
import { StripeApiError, StripeApiErrorData } from '../errors/stripe-api.error';
import { log } from '../libs/logger';
import { errorLogFields, errorStack } from '../libs/logger/error-log-fields';

/**
 * The Stripe API version every server-side call is made with.
 *
 * Pinned explicitly so that upgrading stripe-node never silently changes how payments behave: without
 * it, the client inherits the version the installed SDK pins, and every major moves it. This is the
 * version the connector ran with before the stripe-node 20 → 23 upgrade (the version stripe-node 20.4.1
 * pinned). Changing it is a Stripe API migration, not a dependency bump: review Stripe's API changelog
 * for every version in between and run the full payment regression.
 *
 * Distinct from `STRIPE_API_VERSION` (`config.stripeApiVersion`), which only sets the version of the
 * ephemeral keys handed to the client-side SDK.
 */
export const STRIPE_SERVER_API_VERSION = '2026-02-25.clover';

export const stripeApi = (): Stripe => {
  const properties = new Map(Object.entries(process.env));
  const appInfoUrl = properties.get('CONNECT_SERVICE_URL') ?? 'https://example.com';
  return new Stripe(getConfig().stripeSecretKey, {
    // stripe-node types accept only the version the SDK itself pins; an older version is supported at
    // runtime and is the documented way to stay on one (node_modules/stripe/cjs/lib.d.ts, `apiVersion`).
    // @ts-expect-error pinning an API version older than the SDK's own
    apiVersion: STRIPE_SERVER_API_VERSION,
    appInfo: {
      name: 'Stripe app for Commercetools Connect',
      version: '1.0.00',
      url: appInfoUrl, //need to be updated
      partner_id: 'pp_partner_c0mmercet00lsc0NNect', // Used by Stripe to identify your connector
    },
  });
};

export const wrapStripeError = (e: any): Error => {
  if (e?.raw) {
    const errorData = JSON.parse(JSON.stringify(e.raw)) as StripeApiErrorData;
    return new StripeApiError(errorData, { cause: e });
  }

  log.error('Unexpected error calling Stripe API:', { ...errorLogFields(e), errorStack: errorStack(e) });
  return e;
};
