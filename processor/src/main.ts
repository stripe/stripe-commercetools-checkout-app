import * as dotenv from 'dotenv';
dotenv.config();

import { setupFastify } from './server/server';
import { log } from './libs/logger';
import { errorLogFields, errorStack } from './libs/logger/error-log-fields';

(async () => {
  const HOST = '0.0.0.0';
  try {
    // setupFastify fails closed (throws) when the webhook signing secret is missing or a
    // placeholder — so keep it inside the try to exit cleanly instead of crashing.
    const server = await setupFastify();
    await server.listen({
      port: 8080,
      host: HOST,
    });
  } catch (err) {
    log.error('Processor failed to start', { ...errorLogFields(err), errorStack: errorStack(err) });
    process.exit(1);
  }
})();
