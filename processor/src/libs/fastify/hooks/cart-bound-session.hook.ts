import { getCartIdFromContext } from '../context/context';

/**
 * Rejects (401) a commercetools session that is not bound to a cart, before the route handler runs.
 * Register it in the route's `preHandler` array AFTER the SDK session hook, which is what puts the
 * session into the request context — never with a plugin-level addHook, which would run first. ADR-020.
 */
export class CartBoundSessionHook {
  public authenticate() {
    return async (): Promise<void> => {
      getCartIdFromContext();
    };
  }
}
