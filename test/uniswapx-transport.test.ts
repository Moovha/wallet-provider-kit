import { afterEach, expect, it, vi } from 'vitest';
import { UniswapXTransport } from '../src/orders/transport.js';
const hash = '0x' + 'aa'.repeat(32),
  signature = '0x' + '11'.repeat(65);
afterEach(() => vi.useRealTimers());
it('bounds discovery separately so an unavailable status API does not stall chain recovery', async () => {
  vi.useFakeTimers();
  const send = vi.fn<typeof fetch>(() => new Promise(() => {}));
  const pending = new UniswapXTransport(
    () => 'offline-placeholder-key',
    send,
  ).lookup(hash, '0x' + '22'.repeat(20));
  const check = expect(pending).rejects.toMatchObject({
    diagnostic: { reason: 'timeout' },
  });
  await vi.advanceTimersByTimeAsync(2001);
  await check;
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]?.method).toBe('GET');
});
it.each([200, 201])(
  'accepts a validated fixed-endpoint %s response and makes no retry on ambiguity',
  async (responseStatus) => {
    const send = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ orderId: hash, orderStatus: 'filled' }), {
          status: responseStatus,
        }),
    );
    const transport = new UniswapXTransport(
      () => 'offline-placeholder-key',
      send,
    );
    expect(await transport.post({}, signature, hash)).toEqual({
      status: 'filled',
    });
    expect(send.mock.calls[0][0]).toBe(
      'https://trade-api.gateway.uniswap.org/v1/order',
    );
    expect(send.mock.calls[0][1]?.redirect).toBe('error');
    send.mockRejectedValue(new Error('response lost'));
    await expect(transport.post({}, signature, hash)).rejects.toMatchObject({
      outcome: 'unknown',
    });
    expect(send).toHaveBeenCalledTimes(2);
  },
);
it('bounds a transport that ignores abort', async () => {
  vi.useFakeTimers();
  const send = vi.fn<typeof fetch>(() => new Promise(() => {}));
  const promise = new UniswapXTransport(
    () => 'offline-placeholder-key',
    send,
  ).post({}, signature, hash);
  const check = expect(promise).rejects.toMatchObject({ outcome: 'unknown' });
  await vi.advanceTimersByTimeAsync(8001);
  await check;
  expect(send).toHaveBeenCalledTimes(1);
});
it('fails missing credentials without sending or exposing credential errors', async () => {
  const send = vi.fn<typeof fetch>();
  await expect(
    new UniswapXTransport(() => '', send).post({}, signature, hash),
  ).rejects.toThrow('wallet_provider_unavailable');
  expect(send).not.toHaveBeenCalled();
});
it.each([
  'c5550f58-9b9a-41b0-8dbd-9dbc94d33f55',
  'c2b20e52808e5cf16f14e39c3f8fcc1a',
])(
  'retains bounded upstream failure facts and request ID %s without private text',
  async (requestId) => {
    const send = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            errorCode: 'OrderValidationError',
            requestId,
            detail:
              'Onchain validation failed: InvalidSignature secret-url-and-signature',
            signature,
            apiKey: 'never-retain-this',
          }),
          { status: 400 },
        ),
    );
    const error = await new UniswapXTransport(
      () => 'offline-placeholder-key',
      send,
    )
      .post({}, signature, hash)
      .catch((error) => error);
    expect(error.diagnostic).toEqual({
      reason: 'signature_invalid',
      http_status: 400,
      upstream_code: 'OrderValidationError',
      request_id: requestId,
    });
    expect(JSON.stringify(error)).not.toMatch(
      /never-retain|secret-url|1111111111/,
    );
    expect(send).toHaveBeenCalledTimes(1);
  },
);
it('retains HTTP status for non-JSON errors and distinguishes lost responses from timeouts', async () => {
  const send = vi.fn<typeof fetch>(
    async () => new Response('private proxy response', { status: 503 }),
  );
  await expect(
    new UniswapXTransport(() => 'offline-placeholder-key', send).post(
      {},
      signature,
      hash,
    ),
  ).rejects.toMatchObject({
    diagnostic: { reason: 'upstream_unavailable', http_status: 503 },
    outcome: 'unknown',
  });
  send.mockRejectedValue(new Error('credential-bearing network message'));
  await expect(
    new UniswapXTransport(() => 'offline-placeholder-key', send).post(
      {},
      signature,
      hash,
    ),
  ).rejects.toMatchObject({ diagnostic: { reason: 'transport' } });
});

it.each([200, 201, 202, 204])(
  'never accepts an unbound or malformed %s response as submission',
  async (httpStatus) => {
    const send = vi.fn<typeof fetch>(
      async () =>
        new Response(
          httpStatus === 204
            ? null
            : JSON.stringify({
                orderId: '0x' + 'bb'.repeat(32),
                orderStatus: 'open',
              }),
          { status: httpStatus },
        ),
    );
    await expect(
      new UniswapXTransport(() => 'offline-placeholder-key', send).post(
        {},
        signature,
        hash,
      ),
    ).rejects.toMatchObject({ outcome: 'unknown' });
    expect(send).toHaveBeenCalledTimes(1);
  },
);
