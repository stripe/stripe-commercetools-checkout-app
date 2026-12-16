import {
  launchpadPurchaseOrderCustomType,
  productTypeSubscription,
  stripeCustomerIdCustomType,
  typeLineItem,
} from '../custom-types/custom-types';
import { log } from '../libs/logger';
import { errorLogFields } from '../libs/logger/error-log-fields';
import Stripe from 'stripe';
import { stripeApi } from '../clients/stripe.client';
import { addOrUpdateCustomType, deleteOrUpdateCustomType } from '../services/commerce-tools/customTypeHelper';
import {
  createProductType,
  deleteProductType,
  getProductsByProductTypeId,
  getProductTypeByKey,
} from '../services/commerce-tools/productTypeClient';
import { getTypeByKey } from '../services/commerce-tools/customTypeClient';

export async function handleRequest({
  loggerId,
  startMessage,
  throwError = true,
  fn,
}: {
  loggerId: string;
  startMessage: string;
  throwError?: boolean;
  fn: () => void;
}): Promise<void> {
  try {
    log.info(`${loggerId} ${startMessage}`);
    fn();
  } catch (error) {
    log.error(loggerId, errorLogFields(error));
    if (throwError) {
      throw error;
    }
  }
}

export async function createLaunchpadPurchaseOrderNumberCustomType(): Promise<void> {
  const getRes = await getTypeByKey(launchpadPurchaseOrderCustomType.key);
  if (getRes) {
    log.info('Launchpad purchase order number custom type already exists. Skipping creation.');
  }
}

export async function retrieveWebhookEndpoint(weId: string): Promise<Stripe.WebhookEndpoint | undefined> {
  log.info(`[RETRIEVE_WEBHOOK_ENDPOINT] Starting the process for retrieving webhook endpoint[${weId}].`);

  try {
    return await stripeApi().webhookEndpoints.retrieve(weId);
  } catch (error) {
    log.error('[RETRIEVE_WEBHOOK_ENDPOINT]', errorLogFields(error));
  }
}

export async function updateWebhookEndpoint(weId: string, weAppUrl: string): Promise<void> {
  log.info(
    `[UPDATE_WEBHOOK_ENDPOINT] Starting the process for updating webhook endpoint[${weId}] with url[${weAppUrl}].`,
  );

  try {
    await stripeApi().webhookEndpoints.update(weId, {
      enabled_events: [
        'charge.succeeded',
        'charge.updated',
        'payment_intent.succeeded',
        'charge.refunded',
        // Terminal outcome of a refund. `charge.refunded` only reports that a Refund was CREATED,
        // which on a delayed rail is not the same as succeeded — a bank transfer refund is created
        // `pending` and resolves minutes to days later. Without these two the connector recorded
        // every refund as successful at creation and could never correct one that failed.
        'refund.updated',
        'refund.failed',
        'payment_intent.canceled',
        'payment_intent.payment_failed',
        'payment_intent.requires_action',
        'payment_intent.processing',
        // A bank transfer funded in instalments. Writes no commercetools transaction; registered so
        // the partial funding leaves an interface interaction behind as an audit trail.
        'payment_intent.partially_funded',
        // Observability only, and the only signal that money was withdrawn from the customer's cash
        // balance after we credited the payment. Never routed to processStripeEvent.
        'customer_cash_balance_transaction.created',
      ],
      url: weAppUrl,
    });
  } catch (error) {
    log.error('[UPDATE_WEBHOOK_ENDPOINT]', errorLogFields(error));
  }
}

export async function createOrUpdateCustomerCustomType(): Promise<void> {
  await handleRequest({
    loggerId: '[CREATE_CUSTOMER_CUSTOM_TYPE]',
    startMessage: 'Starting the process for creating "Customer" Custom Type.',
    fn: async () => await addOrUpdateCustomType(stripeCustomerIdCustomType),
  });
}

export async function createLineItemCustomType(): Promise<void> {
  await handleRequest({
    loggerId: '[CREATE_LINE_ITEM_CUSTOM_TYPE]',
    startMessage: 'Starting the process for creating "Line Item" Custom Type.',
    fn: async () => await addOrUpdateCustomType(typeLineItem),
  });
}

export async function removeLineItemCustomType(): Promise<void> {
  await handleRequest({
    loggerId: '[REMOVE_LINE_ITEM_CUSTOM_TYPE]',
    startMessage: 'Starting the process for removing "Line Item" Custom Type.',
    fn: async () => await deleteOrUpdateCustomType(typeLineItem),
  });
}

export async function removeCustomerCustomType(): Promise<void> {
  await handleRequest({
    loggerId: '[REMOVE_CUSTOMER_CUSTOM_TYPE]',
    startMessage: 'Starting the process for removing "Customer" Custom Type.',
    fn: async () => {
      await deleteOrUpdateCustomType(stripeCustomerIdCustomType);
    },
  });
}

export async function createProductTypeSubscription(): Promise<void> {
  await handleRequest({
    loggerId: '[CREATE_PRODUCT_TYPE_SUBSCRIPTION]',
    startMessage: 'Starting the process for creating Product Type "Subscription".',
    fn: async () => {
      const productType = await getProductTypeByKey(productTypeSubscription.key!);
      if (productType) {
        log.info('Product type subscription already exists. Skipping creation.');
      } else {
        const newProductType = await createProductType(productTypeSubscription);
        log.info(`Product Type "${newProductType.key}" created successfully.`);
      }
    },
  });
}

export async function removeProductTypeSubscription(): Promise<void> {
  await handleRequest({
    loggerId: '[REMOVE_PRODUCT_TYPE_SUBSCRIPTION]',
    startMessage: 'Starting the process for removing Product Type "Subscription".',
    fn: async () => {
      const productTypeKey = productTypeSubscription.key!;
      const productType = await getProductTypeByKey(productTypeKey);
      if (!productType) {
        log.info(`Product Type "${productTypeKey}" is already deleted. Skipping deletion.`);
        return;
      }

      const products = await getProductsByProductTypeId(productType?.id);
      if (products.length) {
        log.warn(`Product Type "${productTypeKey}" is in use. Skipping deletion.`);
      } else {
        await deleteProductType({ key: productTypeKey, version: productType.version });
        log.info(`Product Type "${productTypeKey}" deleted successfully.`);
      }
    },
  });
}
