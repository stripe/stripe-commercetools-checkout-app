type Scalar = string | number | boolean | undefined;

export type ErrorLogFields = {
  errorType?: Scalar;
  errorMessage?: Scalar;
  errorCode?: Scalar;
  errorStatus?: Scalar;
};

const scalar = (value: unknown): Scalar =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : undefined;

/**
 * The fields of a caught error that are safe to write to the log: its type, message, code and HTTP
 * status, and nothing else.
 *
 * Never hand a caught error to the logger whole. The logger writes every own enumerable property, and
 * a Stripe error carries `raw`, `payment_intent`, `charge`, `payment_method` and `headers` as own
 * enumerable properties: a failed cancel on a confirmed PaymentIntent wrote that PaymentIntent into
 * the log twice, its `client_secret` and the shopper's name and shipping address included. An Errorx
 * (StripeApiError among them) holds the original error in `cause`, to the same effect.
 *
 * Only primitive values are kept, and a thrown value that is not an object (`undefined`, `null`, a
 * string) or an object whose fields are not primitives (a `code` that is an object) is handled without
 * throwing, so a catch that calls this still returns what it returned before. An object whose property
 * getters themselves throw is not guarded against. `message` is read explicitly because it is not
 * enumerable on an Error.
 */
export const errorLogFields = (e: unknown): ErrorLogFields => {
  if (typeof e !== 'object' || e === null) {
    return { errorMessage: String(e) };
  }
  const err = e as Record<string, unknown>;
  return {
    errorType: scalar(err.type) ?? scalar(err.name),
    errorMessage: scalar(err.message),
    errorCode: scalar(err.code),
    errorStatus: scalar(err.statusCode) ?? scalar(err.httpErrorStatus),
  };
};

/**
 * The stack of an error, when it is an `Error` with one: its type and message followed by the call
 * frames, so the log says where it was thrown. A stack never carries the error's own enumerable
 * properties (`raw`, `payment_intent`), and its message is already in `errorMessage`.
 *
 * Log it for the error the code threw or caught, and for an Errorx's `cause` unless the cause is a
 * Stripe error (`isStripeError`): when the global handler wraps a plain error in a 500, the cause is the
 * error actually thrown, and its stack is the only one that says where.
 */
export const errorStack = (e: unknown): string | undefined =>
  e instanceof Error && typeof e.stack === 'string' ? e.stack : undefined;

/**
 * Whether an error is Stripe's: it carries the raw Stripe response in `raw`. Every Stripe SDK error sets
 * `raw` as an own property. `wrapStripeError` reads the same property but wraps only when it has a value,
 * so this test is the broader of the two: it never lets a Stripe error through. A Stripe error stays reduced to
 * `errorLogFields`, its stack included: what it carries comes from Stripe, not from this code.
 */
export const isStripeError = (e: unknown): boolean => typeof e === 'object' && e !== null && 'raw' in e;
