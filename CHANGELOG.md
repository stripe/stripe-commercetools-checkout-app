# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.5.6] - 2026-12-30

### Security

- A payment that was refunded, even partially, or canceled no longer counts toward marking an order `Paid`, once commercetools has recorded the refund or cancellation. Orders already marked `Paid` are not changed.
- Behaviour change: when the refund of a `charge.refunded` webhook cannot be recorded, the connector answers with an error so that Stripe sends the event again; a repeated delivery does not record the refund twice. Failed and retried deliveries can appear in the Stripe Dashboard, and an event for a payment of another commercetools project fails on every retry.
- **Enabler test dependency**: `parse5` is forced to `^8.1.1` through `overrides` (GHSA-wp8c-jm64-5g84, denial of service). It reaches the enabler only through `jsdom`, in the test environment, so the published bundle does not change.
- **Processor dependency**: `minimatch` is forced to `^11.0.25` through `overrides` (GHSA-p9q2-3w37-w9wr, denial of service). It reaches the processor through `@fastify/static`; the connector's own code does not import it. No configuration or API change.
- **Dependency updates**: `glob` is forced to `^15.0.5` under `@fastify/static` in the processor, through `overrides` (GHSA-ph72-6qx5-m2gq, GHSA-c2rc-mfgr-7g6v, GHSA-hp5p-9wvv-f553); the connector's own code does not import either package. In the enabler, `js-yaml` goes from 3.15.2 to 3.15.3 (GHSA-2xrw-5p2q-h55j), used only by the test tooling. No configuration or API change.
- **Dependency updates**: `ws` goes to 8.23.4 in the processor and the enabler (GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525), and `js-yaml` to 4.3.3 in the processor and 3.15.3 in the order-subscriber (GHSA-2xrw-5p2q-h55j). No configuration or API change.

## [1.5.5] - 2026-12-16

### Security

- The Stripe Node SDK is upgraded to `23.2.0` and pinned to that exact version; it rejects an empty or whitespace-only webhook signing secret, the processor's Stripe API version stays at `2026-02-25.clover` (now set explicitly), and a failed webhook signature check now answers `Webhook Error: signature verification failed` and logs `errorType`, `requestId` and `reason` instead of `errorMessage`, so update any alert that matched on `errorMessage`.
- **Enabler dependency updates**: `serve` goes to 14.2.8, which replaces `clipboardy` with `tinyclip` and so removes `cross-spawn` (Windows command injection through `cmd.exe` argument handling) from the enabler's runtime dependencies; its runtime `minimatch` goes to 10.2.6. No configuration or API change.
- A `Charge/Success` transaction now counts toward an order's `Paid` state, and a pending authorization yields `Pending`, only when its payment was created by an API client (not a customer, anonymous id or associate) and has `interfaceId` set; in split tender, a sibling payment created with a shopper token or without `interfaceId` no longer counts toward coverage, so such an order is left without `paymentState` instead of `Paid`, with no configuration change.
- Error log lines now carry `errorType`, `errorMessage`, `errorCode` and `errorStatus` (with `errorStack` where the stack is kept, and `paymentId` and `paymentIntentId` on capture, cancel and refund lines) instead of the whole Stripe or commercetools error object, and a processor that fails to start logs the reason through the application logger; a log alert or query that reads a field of the old error object, such as `error.code` or `error.raw`, must move to these fields.
- Dependency overrides now force `cross-spawn` to `^7.1.2` and `ws` to `^8.23.2` and move the processor's `minimatch` override to `^11.0.10`, so `commercetools connect validate` passes its composition analysis, with no source changes.
- `semver` is updated to `7.8.6` and `6.3.2` in the processor, order-subscriber and enabler lockfiles.

## [1.5.4] - 2026-11-30

### Changed

- **`@commercetools/connect-payments-sdk` 1.2.2 → 1.5.0 (exact pin, processor)**, with its transitive `@commercetools/platform-sdk` 9.5.0 and `@commercetools/ts-client` 5.0.3. `@commercetools-backend/loggers` is aligned to the SDK's exact `27.11.4` (was `27.9.3`) so a single copy is installed.

### Fixed

- A cart that commercetools creates for each cycle of an existing Recurring Order (`origin: RecurringOrder`) is no longer treated as recurring when paid through the session flow, so it no longer creates a second recurring payment job or forces `setup_future_usage: off_session` / `payment_method_save`; this requires `@commercetools/connect-payments-sdk` 1.5.0 or later. The off-session cycle charge (`POST /operations/transactions`) is unchanged.

### Security

- The connector now requires a configured Stripe webhook signing secret: when `STRIPE_WEBHOOK_SIGNING_SECRET` is empty or a known placeholder value, `setupFastify` refuses to boot and the webhook route returns 400, so an event is only processed once its signature is confirmed. A real secret is never rejected.
- All six session routes (`GET /customer/session`, `GET /payments`, `POST /confirmPayments/:id`, `GET /express-payment-data`, `GET /config-element/:paymentComponent`, `GET /operations/config`) require a commercetools session bound to a cart and return `401 Session is not active` when the session has no cart.
- The processor's production dependencies are updated: the `minimatch` override moves to `^11.0.5`, and the lockfile takes `@fastify/static` 10.1.11 and `glob` 14.0.6.

## [1.5.3] - 2026-10-27

### Changed

- Documentation and maintenance updates.

### Fixed

- Bump vite to 7.3.7 for CVE-2026-112942

## [Unreleased]

### Fixed

- **Express Checkout duplicate confirm reuses the existing PaymentIntent**: `createPaymentIntentStripe` **reuses** an existing active Payment/PaymentIntent already on the cart (same amount, currency, capture method, and the `setup_future_usage` the create path would actually apply, with the PaymentIntent still in an open/confirmable status) instead of creating a second one; a repeated `GET /payments` returns the same PaymentIntent. If the cart already has a PaymentIntent that is settled/in-progress (`succeeded`/`requires_capture`/`processing`) while its commercetools `Authorization` is still `Initial`, the request is **rejected** rather than creating a second PI. The reuse match also covers the customer binding and shipping presence the create path would apply, so an express-without-customer PI is never handed back to a drop-in call. The express `handlePaymentConfirm` guards against a re-entrant or duplicate confirm (an in-flight flag cleared in `finally` so a genuine failure can still be retried) and signals failures to the wallet via `event.paymentFailed`. Concurrent creates are bounded by a **unique commercetools `Payment.key`** (`pi-create-{cartId}-{cart.version}`): the unique-key constraint lets only one `createPayment` win and the loser reuses the winner — the `addPayment` 409 is not relied on (the SDK retries it). The `DuplicateField` check recognizes the connect-payments-sdk's wrapped `CommercetoolsAPIError` as well as the raw ts-client shape. Both reuse paths self-heal a missing `ct_payment_id` stamp before reuse — failing closed to a fresh PI if it cannot be set — so a charged PI is never left without a commercetools record. The winner path attaches the winner when the cart doesn't reference it yet, re-reads the cart and continues only if the cart now references the winner, otherwise it rethrows so the caller errors without handing out a payable PI the cart doesn't reference; it applies the same configuration match (`capture_method`, applied `setup_future_usage`, customer binding, shipping presence) as the primary reuse path. Regression tests cover a duplicate confirm, reuse, no-reuse on config drift, a settled PI rejected, a concurrent DuplicateField reusing the winner, and an express-without-customer cart with a configured `setup_future_usage`.

### Added

- **`Order.paymentState` is now written (new `order-subscriber` application)**: commercetools never derives `Order.paymentState` from a Payment's transactions, and commercetools Checkout creates the order without it. A third `deployAs` application (`applicationType: event`) subscribes to the commercetools `OrderCreated` message, reads the order's payments **fresh**, and records what is true at that moment: `Paid` when a `Charge/Success` is present, `Pending` when an `Authorization/Pending` is present with no charge, and **nothing** otherwise (a card authorized but not captured under `STRIPE_CAPTURE_METHOD=manual` is deliberately left to the merchant process). `Paid` outranks `Pending`. The subscriber only ever writes onto an **unset** field, so it never overwrites a state another writer produced. The webhook path also reflects terminal outcomes onto the order when the connector owns it. Requires the `manage_orders` scope, already present. More information in [`context/business-rules/order-payment-state.md`](./context/business-rules/order-payment-state.md).
- **Bank transfer (`customer_balance`) support**: EU bank transfer through the Payment Element. `payment_intent.requires_action` with `display_bank_transfer_instructions` books an `Authorization: Pending` transaction — a bank transfer awaiting a wire is not a failure — and settles to `Success` on `payment_intent.succeeded`. `payment_intent.partially_funded` is deliberately a no-op: the order already says pending and a partial deposit adds no transaction. **Requires** a customer on the PaymentIntent and `setup_future_usage` **absent** — Stripe removes `customer_balance` from `payment_method_types` when the method cannot be saved. Subscription carts set `setup_future_usage`, so those markets need `flowType: pi_first` in `STRIPE_PAYMENT_BEHAVIOR_RULES` to strip it. Adds `euBankTransferCountry` (`DE`|`FR`|`IE`|`NL`) as a fifth behaviour-rule field, validated at startup so an invalid value aborts the deploy rather than reaching Stripe — it chooses **which** of the merchant's IBANs a EUR shopper sees, and is not an enable flag: unset, Stripe derives the variant from the currency and defaults to an Irish IBAN. The `pspInteraction` payload is redacted before it is persisted (live `client_secret`, the merchant's IBAN, and unauthenticated hosted links are kept out of the append-only commercetools record) — see [`webhook-handling.md`](./context/business-rules/webhook-handling.md) Rule 9.

- **Stablecoin / Crypto Payments (async settlement)**: Support for Stripe crypto/stablecoin (e.g. USDC) through the Payment Element. Adds handling for the `payment_intent.processing` status — modeled as an `Authorization: Pending` transaction and finalized to `Success` on `payment_intent.succeeded`. The synchronous `/confirmPayments` gate now returns a `PaymentModificationStatus` (`PENDING` → HTTP 202) for in-flight settlement without creating an order, and the enabler branches on the outcome to avoid premature fulfillment. `payment_intent.requires_action` was made an explicit no-op here — **superseded by the bank transfer entry above**, which routes it to an `Authorization: Pending` when it carries `display_bank_transfer_instructions`. **Prerequisite:** crypto must be enabled on the Stripe account, with automatic capture and saved payment methods **not** forced to `off_session` (`STRIPE_SAVED_PAYMENT_METHODS_CONFIG`) — otherwise Stripe filters non-savable methods and crypto does not appear in the Payment Element. More information in [Crypto / Stablecoin Payments](./processor/README.md#crypto--stablecoin-payments-async-settlement).
- **Express Checkout `_Setup` path — customer binding**: When Express Checkout is initialized with a CT session at render time (`_Setup` path), the enabler now sends `x-express-customer-session: true` on `GET /payments`. The processor uses this header to bind `customer` and `setup_future_usage` on the PaymentIntent, matching the Stripe Elements instance created with `customerOptions` and `setupFutureUsage`. The `_SetupExpress` (deferred) path is unaffected — PaymentIntents on that path remain one-shot with no customer binding.
- Enhanced refund processing with support for multiple refunded events
- New `processStripeEventRefunded` method in StripePaymentService for dedicated refund event handling
- Improved refund data accuracy by retrieving latest refund information from Stripe API
- Comprehensive test coverage for refund processing scenarios
- New `populateAmountCanceled` method in StripeEventConverter for improved amount handling in canceled payment events
- **Multicapture Support**: Comprehensive support for multiple partial captures on the same payment intent
- New `processStripeEventMultipleCaptured` method for handling `charge.updated` webhook events
- Enhanced `capturePayment` method with partial capture logic and `final_capture` parameter support
- Balance transaction tracking for accurate multicapture amount calculations
- New `STRIPE_PAYMENT_INTENT_SETUP_FUTURE_USAGE` environment variable to override setup_future_usage independently from Customer Session configuration
- **Stripe Tax Calculation Integration**: Support for automatic tax calculations on payment intents via cart custom field `connectorStripeTax_calculationReferences`
- **Configurable Custom Type Keys**: New environment variables for customizing commercetools type keys:
  - `CT_CUSTOM_TYPE_LAUNCHPAD_PURCHASE_ORDER_KEY`: Custom type key for launchpad purchase order number
  - `CT_CUSTOM_TYPE_STRIPE_CUSTOMER_KEY`: Custom type key for Stripe customer ID storage
  - `CT_CUSTOM_TYPE_SUBSCRIPTION_LINE_ITEM_KEY`: Custom type key for subscription line items
  - `CT_PRODUCT_TYPE_SUBSCRIPTION_KEY`: Product type key for subscription information
- **ALLOWED_ORIGINS** environment variable for CORS validation on POST /express-config; must not be left empty or unset
- **Stripe Express Checkout**: Enabler exposes Express Checkout API (`PaymentExpressBuilder`, `ExpressComponent`, `ExpressOptions`), `DefaultExpressComponent` and `StripeExpressComponent` (Stripe ExpressCheckoutElement), shipping address/method callbacks and `onPayButtonClick` session flow (session obtained when user opens an Express wallet; mount only renders the button). Processor supports `x-express-checkout` header on `GET /payments` (called when user confirms) to create PaymentIntent without shipping for Express Checkout Element; `SupportedExpressPaymentData` and `express` array in payment components schema; `createPaymentIntentStripe(expressCheckout)` omits shipping when true.
- **Express Checkout `initialAmount` validation**: `StripeExpressBuilder.build()` now validates that `initialAmount.centAmount` (number) and `initialAmount.currencyCode` (string) are present and throws a descriptive error if either is missing, aligning with the commercetools Checkout Express SDK contract.
- **`STRIPE_EXPRESS_ELEMENT_OPTIONS`**: New optional environment variable to configure the Express Checkout Element. Accepts a stringified JSON with any of the following Stripe-supported fields: `buttonHeight`, `buttonTheme`, `buttonType`, `emailRequired`, `layout`, `paymentMethodOrder`, `phoneNumberRequired`. Fields not included are left to Stripe's defaults. Other fields are silently discarded to prevent unintended overrides of connector-managed options (`shippingAddressRequired`, `billingAddressRequired`).

### Fixed

- **Delayed refund outcomes are recorded**: `charge.refunded` reports only that a Refund was **created**, which on a delayed rail is not the same as succeeded — a bank transfer refund is created `pending` and resolves minutes to days later. `refund.updated` and `refund.failed` are now registered and write a `Refund: Failure` transaction, but **only** when the refund's status is `failed` or `canceled`; a success produces no second write, because acting on it too would book the same refund twice. The handler reads `ct_payment_id` from the refund's own metadata. Also registers `customer_cash_balance_transaction.created` for observability: `funding_reversed` and `adjusted_for_overdraft` log at **error** level. More information in [`context/business-rules/refunds-reversals.md`](./context/business-rules/refunds-reversals.md) Rule 6 and [`webhook-handling.md`](./context/business-rules/webhook-handling.md) Rule 7.
- **Payment method is populated while an asynchronous payment is pending**: the processor resolves the payment method type from the PaymentIntent's `payment_method` and passes it to the converter, generically for every rail rather than for bank transfer alone. The lookup lives in the service so the converter stays a pure function of the payload; it never throws (a cosmetic lookup must not fail a webhook handler that returns non-2xx on error) and leaves the field **unset** rather than empty when unresolved, so a failed lookup cannot erase a method the Charge branch already wrote.
- **Dismissing a bank transfer instruction sheet continues the pending payment**: the enabler re-reads the PaymentIntent on the `confirmPayment` error path and, **only** when it is a bank transfer awaiting funds, continues instead of throwing. Every other `requires_action` — card 3DS, Boleto, redirect-based methods — still raises an error.

### Changed
- **Express Checkout (enabler)**: `onPayButtonClick` runs on **every** Express wallet `click` so `x-session-id` matches the current commercetools checkout session for the cart; cancel resets internal session state for the next open. **`clearExpressSession` removed** from `ExpressComponent` so the contract stays limited to **`mount`**, consistent with commercetools Checkout express expectations (session via callbacks, not extra enabler-only APIs).
- **Breaking — Express Checkout cancel contract**: `onCancel` has been removed from `ExpressOptions`. Cancellation is now signalled via the enabler-level `onError` callback with an error whose `name` is `'CANCEL'`, aligning with the commercetools Connect standard. Integrators that relied on `onCancel` must handle `onError` and check `error.name === 'CANCEL'` to revert shipping changes or reset checkout state.
- **Express Checkout — deferred Stripe Elements creation**: Stripe Elements is no longer created during the setup phase with a placeholder amount. Instead, `init()` creates (cart-only flow) or updates (session flow) the Elements instance using the integrator's real `initialAmount`. This removes the need for any default amount or environment variable and ensures the correct currency and amount are used from the start.
- **Documentation**: Express Checkout docs (enabler README—including session/cancel flow, `initialAmount` requirement, deferred Elements creation, and `ExpressComponent` surface—processor `GET /payments` session note, JSDoc, changelog) updated for **commercetools Checkout Express** integration (`GET /express-payment-data`, `POST /express-config`). Framing uses commercetools Checkout / Connect only.
- Updated webhook handling to use dedicated method for `charge.refunded` events
- Improved refund transaction updates with correct refund IDs and amounts
- Enhanced error handling and logging for refund processing
- **Updated dependencies** to latest versions:
  - `stripe` to ^20.1.0 (with default API version `2025-12-15.clover`)
  - `@commercetools/connect-payments-sdk` to 0.24.0
  - `fastify` to 5.6.1
  - `@stripe/stripe-js` to ^5.6.0
  - `typescript` to 5.9.2
  - `jest` to 30.x
- **Simplified payment cancellation logic** - Removed redundant `updatePayment` call during payment cancellation in StripePaymentService
- **Enhanced event amount handling** - Updated canceled payment events to use proper amount values instead of zero
- **Improved API response handling** - Payment cancellation now returns Stripe API response ID instead of payment intent ID
- **Webhook Event Migration** - Replaced `charge.captured` with `charge.updated` webhook event for better multicapture support
- **Payment Intent Configuration** - Added `request_multicapture: 'if_available'` to payment method options for multicapture enablement
- **Event Processing Logic** - Enhanced `processStripeEvent` method with multicapture detection and balance transaction tracking

### Technical Details
- Modified `stripe-payment.route.ts` to route `charge.refunded` events to dedicated processing method
- Updated `stripe-payment.service.ts` with new `processStripeEventRefunded` method
- Enhanced test coverage in `stripe-payment.service.spec.ts` and `stripe-payment.spec.ts`
- Updated `.gitignore` to include context documentation and generated files
- Refactored `createPaymentIntentStripe()` into smaller private helpers (`resolveTaxCalculationContext`, `buildCreatePaymentParams`, `buildPaymentIntentResponse`) to bring its Cognitive Complexity back under the linter threshold; no behavior change
- **Refactored payment cancellation flow** - Streamlined the cancellation process by removing unnecessary payment updates
- **Updated test expectations** - Adjusted test cases to reflect simplified cancellation logic and proper amount handling
- **Webhook Configuration Updates** - Modified `actions.ts` to listen for `charge.updated` instead of `charge.captured`
- **Event Converter Enhancements** - Added `CHARGE__UPDATED` case in `StripeEventConverter` for partial capture transactions
- **Service Method Additions** - Implemented `processStripeEventMultipleCaptured` method for handling multicapture webhook events
- **Payment Intent Enhancements** - Added multicapture configuration to payment intent creation in `createPaymentIntentStripe` method
- **Async settlement (crypto/stablecoin)** - Added `PAYMENT_INTENT__PROCESSING` to the `StripeEvent` enum and a `StripeEventConverter` case emitting `Authorization: Pending` (amount from `data.amount`); mapped `payment_intent.requires_action` to a no-op (`[]`) — **since superseded by bank transfer, which gives that event an explicit converter case gated at the route**. Subscribed `payment_intent.processing` in `actions.ts` and routed it in `stripe-payment.route.ts`. In `processStripeEvent`, added a `hasTransactionInState` dedup guard, scoped the error-swallow so `processing` re-throws (Stripe retries), and added the `Authorization: Pending → Success` transition on `payment_intent.succeeded`. `updatePaymentIntentStripeSuccessful` now returns a `PaymentModificationStatus` (`PENDING` → HTTP 202 for `processing`, writing only `Authorization: Pending`, never an order); `PENDING` added to the enum and the `/confirmPayments` response schema; internal error detail is not surfaced to the browser. Enabler `dropin-embedded.ts` `confirmPaymentIntent` branches on the response outcome to avoid premature fulfillment.

### Security

- Resolved all high-severity npm advisories reported by `npm audit` in both `processor` and `enabler`:
  - `@fastify/static` bumped `^9.1.3` → `^10.1.2` (unused direct dependency, compatible with Fastify 5).
  - Transitive advisory fixes via lockfile: `fast-uri`, `find-my-way` (processor); `brace-expansion`, `fast-uri`, `immutable`, `postcss` (enabler).
  - No source changes; `npm audit` reports no remaining advisories in both modules after the update.

## [Previous Versions]

*Previous changelog entries would be documented here as the project evolves.*
