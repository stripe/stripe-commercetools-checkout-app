import { FastifyInstance } from 'fastify';
import { paymentSDK } from '../../payment-sdk';
import {
  configElementRoutes,
  customerRoutes,
  expressConfigRoutes,
  paymentRoutes,
  stripeWebhooksRoutes,
} from '../../routes/stripe-payment.route';
import { corsAuthHook } from '../../libs/fastify/cors/cors';
import { StripePaymentService } from '../../services/stripe-payment.service';
import { StripeHeaderAuthHook } from '../../libs/fastify/hooks/stripe-header-auth.hook';
import { CartBoundSessionHook } from '../../libs/fastify/hooks/cart-bound-session.hook';

export default async function (server: FastifyInstance) {
  const stripePaymentService = new StripePaymentService({
    ctCartService: paymentSDK.ctCartService,
    ctPaymentService: paymentSDK.ctPaymentService,
    ctOrderService: paymentSDK.ctOrderService,
    ctPaymentMethodService: paymentSDK.ctPaymentMethodService,
    ctRecurringPaymentJobService: paymentSDK.ctRecurringPaymentJobService,
  });

  const cartBoundSessionHook = new CartBoundSessionHook();

  await server.register(customerRoutes, {
    paymentService: stripePaymentService,
    sessionHeaderAuthHook: paymentSDK.sessionHeaderAuthHookFn,
    cartBoundSessionHook,
  });

  await server.register(paymentRoutes, {
    paymentService: stripePaymentService,
    sessionHeaderAuthHook: paymentSDK.sessionHeaderAuthHookFn,
    cartBoundSessionHook,
  });

  const stripeHeaderAuthHook = new StripeHeaderAuthHook();
  await server.register(stripeWebhooksRoutes, {
    paymentService: stripePaymentService,
    stripeHeaderAuthHook: stripeHeaderAuthHook,
  });

  await server.register(configElementRoutes, {
    paymentService: stripePaymentService,
    sessionHeaderAuthHook: paymentSDK.sessionHeaderAuthHookFn,
    cartBoundSessionHook,
  });

  await server.register(expressConfigRoutes, {
    paymentService: stripePaymentService,
    corsAuthHook,
  });
}
