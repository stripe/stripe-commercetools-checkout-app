import { describe, test, expect, jest, afterEach } from '@jest/globals';

const mockSetupFastify = jest.fn<() => Promise<unknown>>();
const mockLogError = jest.fn();

jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../src/server/server', () => ({ setupFastify: () => mockSetupFastify() }));
jest.mock('../src/libs/logger', () => ({ log: { error: mockLogError } }));

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('main', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    mockSetupFastify.mockReset();
    mockLogError.mockReset();
  });

  test('a failed startup is written through the logger with the error reduced to scalar fields and its stack, then exits 1', async () => {
    const startupError = Object.assign(new Error('STRIPE_WEBHOOK_SIGNING_SECRET is not set'), {
      raw: { client_secret: 'pi_123_secret_abc' },
    });
    mockSetupFastify.mockRejectedValue(startupError);
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    jest.isolateModules(() => {
      require('../src/main');
    });
    await flush();

    expect(mockLogError).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith('Processor failed to start', {
      errorType: 'Error',
      errorMessage: 'STRIPE_WEBHOOK_SIGNING_SECRET is not set',
      errorCode: undefined,
      errorStatus: undefined,
      errorStack: startupError.stack,
    });
    expect(JSON.stringify(mockLogError.mock.calls)).not.toContain('client_secret');
    expect(consoleError).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  test('a failed startup that throws something other than an Error is logged with no stack', async () => {
    mockSetupFastify.mockRejectedValue('listen EADDRINUSE');
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    jest.isolateModules(() => {
      require('../src/main');
    });
    await flush();

    expect(mockLogError).toHaveBeenCalledWith('Processor failed to start', {
      errorMessage: 'listen EADDRINUSE',
      errorStack: undefined,
    });
    expect(exit).toHaveBeenCalledWith(1);
  });
});
