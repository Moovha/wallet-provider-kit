import { afterEach, expect, it, vi } from 'vitest';
import {
  RpcCapacity,
  runWithBackgroundRpcReads,
} from '../src/execution/rpc-capacity.js';
import { RpcReader } from '../src/execution/chain.js';
afterEach(() => vi.useRealTimers());

it('bounds requests waiting inside an application reader before endpoint admission', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = vi.fn(async () => {
    await gate;
    return Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' });
  });
  const reader = new RpcReader('https://offline.example.test', request, 4);
  const calls = Array.from({ length: 64 }, () =>
    reader.call('eth_chainId', []),
  );
  await expect(reader.call('eth_chainId', [])).rejects.toMatchObject({
    code: 'wallet_provider_unavailable',
  });
  release();
  await expect(Promise.all(calls)).resolves.toHaveLength(64);
  await expect(reader.call('eth_chainId', [])).resolves.toBe('0x1');
});

it('shares the endpoint concurrency ceiling across independent application readers', async () => {
  let active = 0,
    maximum = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = vi.fn(async () => {
    active++;
    maximum = Math.max(maximum, active);
    await gate;
    active--;
    return Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' });
  });
  const readers = Array.from(
    { length: 3 },
    () => new RpcReader('https://offline.example.test', request, 4),
  );
  const reads = readers.flatMap((reader) =>
    Array.from({ length: 4 }, () => reader.call('eth_chainId', [])),
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(request).toHaveBeenCalledTimes(8);
  release();
  await expect(Promise.all(reads)).resolves.toHaveLength(12);
  expect(maximum).toBe(8);
});

it('bounds queued work, expires waiting requests and restores capacity after a stalled burst', async () => {
  vi.useFakeTimers();
  const capacity = new RpcCapacity();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const active = Array.from({ length: 8 }, () => capacity.run(() => gate));
  const waiting = Promise.allSettled(
    Array.from({ length: 64 }, () => capacity.run(() => Promise.resolve())),
  );
  await expect(capacity.run(() => Promise.resolve())).rejects.toMatchObject({
    code: 'wallet_provider_unavailable',
  });
  await vi.advanceTimersByTimeAsync(3000);
  expect((await waiting).every((r) => r.status === 'rejected')).toBe(true);
  release();
  await Promise.all(active);
  await expect(capacity.run(() => Promise.resolve('recovered'))).resolves.toBe(
    'recovered',
  );
});

it('applies a shared server backoff to requests already waiting for endpoint capacity', async () => {
  const releases: ((response: Response) => void)[] = [];
  const request = vi.fn(
    () => new Promise<Response>((resolve) => releases.push(resolve)),
  );
  const readers = Array.from(
    { length: 3 },
    () => new RpcReader('https://offline.example.test', request, 4),
  );
  const calls = readers.flatMap((reader) =>
    Array.from({ length: 4 }, () => reader.call('eth_chainId', [])),
  );
  const completed = Promise.allSettled(calls);
  await Promise.resolve();
  await Promise.resolve();
  expect(request).toHaveBeenCalledTimes(8);
  releases[0](
    new Response('', { status: 429, headers: { 'retry-after': '60' } }),
  );
  await expect(calls[0]).rejects.toMatchObject({
    code: 'wallet_provider_unavailable',
  });
  for (const release of releases.slice(1))
    release(Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' }));
  const results = await completed;
  expect(request).toHaveBeenCalledTimes(8);
  expect(results.filter((r) => r.status === 'rejected')).toHaveLength(5);
});

it('backs off a persistently failing endpoint and resets the failure window after recovery time', () => {
  vi.useFakeTimers();
  vi.setSystemTime(100000);
  const capacity = new RpcCapacity();
  const delays = [];
  for (let i = 0; i < 7; i++) {
    capacity.recordReadFailure();
    delays.push(capacity.retryAfter - Date.now());
  }
  expect(delays).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000]);
  vi.setSystemTime(131000);
  capacity.recordReadFailure();
  expect(capacity.retryAfter - Date.now()).toBe(1000);
});
it('bounds immutable genesis reuse by endpoint, expected pin, expiry and availability failure', async () => {
  vi.useFakeTimers();
  const capacity = new RpcCapacity(),
    check = vi.fn(async () => {});
  await Promise.all([
    capacity.verifyGenesis('base', check),
    capacity.verifyGenesis('base', check),
  ]);
  expect(check).toHaveBeenCalledTimes(1);
  await capacity.verifyGenesis('base', check);
  expect(check).toHaveBeenCalledTimes(1);
  await capacity.verifyGenesis('other-network', check);
  expect(check).toHaveBeenCalledTimes(2);
  await capacity.verifyGenesis('base', check);
  expect(check).toHaveBeenCalledTimes(3);
  capacity.recordReadFailure();
  await capacity.verifyGenesis('base', check);
  expect(check).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(60001);
  await capacity.verifyGenesis('base', check);
  expect(check).toHaveBeenCalledTimes(5);
  capacity.invalidateGenesis();
  const failed = vi.fn(async () => {
    throw new Error('offline');
  });
  await expect(capacity.verifyGenesis('base', failed)).rejects.toThrow();
  await expect(capacity.verifyGenesis('base', failed)).rejects.toThrow();
  expect(failed).toHaveBeenCalledTimes(2);
});

it('shares head feed and capacity through independently bound user transport wrappers', async () => {
  const { bindRpcTransport, rpcCapacity } =
    await import('../src/execution/rpc-capacity.js');
  const request = vi.fn(async () =>
    Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: { number: '0x64', hash: '0x' + 'b'.repeat(64) },
    }),
  );
  const wrappers = Array.from({ length: 10 }, () => {
    const wrapper: typeof fetch = (...args) => request();
    bindRpcTransport(wrapper, request);
    return wrapper;
  });
  const readers = wrappers.map(
    (w) =>
      new RpcReader(
        'https://offline.example.test',
        w,
        4,
        true,
        'endpoint-failover',
      ),
  );
  const heads = await Promise.all(
    readers.map((r) => r.feed('eth_getBlockByNumber', ['latest', false])),
  );
  expect(request).toHaveBeenCalledTimes(1);
  expect(heads).toHaveLength(10);
  for (const wrapper of wrappers)
    expect(rpcCapacity(wrapper, 'https://offline.example.test')).toBe(
      rpcCapacity(request, 'https://offline.example.test'),
    );
  await readers[0].feed('eth_getBlockByNumber', ['latest', false]);
  expect(request).toHaveBeenCalledTimes(1);
});

it('shares overlapping head and canonical-block reads across observers, while separated observations each require a fresh read', async () => {
  vi.useFakeTimers();
  const measure = async (together: boolean) => {
    const request = vi.fn(async () =>
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: { number: '0x10', hash: '0x' + '11'.repeat(32) },
      }),
    );
    const readers = Array.from(
      { length: 10 },
      () => new RpcReader('https://offline.example.test', request, 4, true),
    );
    const observe = (reader: RpcReader) =>
      Promise.all([
        reader.feed('eth_getBlockByNumber', ['latest', false]),
        reader.call('eth_getBlockByNumber', ['0x10', false]),
      ]);
    if (together)
      await runWithBackgroundRpcReads(() => Promise.all(readers.map(observe)));
    else
      for (const reader of readers) {
        await observe(reader);
        vi.setSystemTime(Date.now() + 1000);
      }
    return request.mock.calls.length;
  };
  expect(await measure(false)).toBe(20);
  expect(await measure(true)).toBe(2);
});

it('identifies shared feed samples without caching their canonical block checks or extending freshness', async () => {
  vi.useFakeTimers();
  const request = vi.fn(async () =>
    Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: { number: '0x10', hash: '0x' + '11'.repeat(32) },
    }),
  );
  const a = new RpcReader('https://offline.example.test', request, 4, true),
    b = new RpcReader('https://offline.example.test', request, 4, true);
  const [first, shared, value] = await Promise.all([
    a.feedSample('eth_getBlockByNumber', ['latest', false]),
    b.feedSample('eth_getBlockByNumber', ['latest', false]),
    b.feed('eth_getBlockByNumber', ['latest', false]),
  ]);
  expect(shared.version).toBe(first.version);
  expect(a.isLatestHeadSample(first.version)).toBe(true);
  expect(value).toEqual(first.value);
  (shared.value as { number: string }).number = '0x0';
  expect(await a.feed('eth_getBlockByNumber', ['latest', false])).toEqual(
    value,
  );
  expect(request).toHaveBeenCalledTimes(1);
  await a.call('eth_getBlockByNumber', ['0x10', false]);
  await b.call('eth_getBlockByNumber', ['0x10', false]);
  expect(request).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(250);
  expect(a.isLatestHeadSample(first.version)).toBe(false);
  const next = await b.feedSample('eth_getBlockByNumber', ['latest', false]);
  expect(next.version).not.toBe(first.version);
  expect(a.isLatestHeadSample(first.version)).toBe(false);
  expect(a.isLatestHeadSample(next.version)).toBe(true);
  expect(request).toHaveBeenCalledTimes(4);
  expect(await a.refreshLatestHead(first.version)).toEqual(value);
  expect(request).toHaveBeenCalledTimes(4);
  expect(
    await Promise.all([
      a.refreshLatestHead(next.version),
      b.refreshLatestHead(next.version),
    ]),
  ).toEqual([value, value]);
  expect(a.isLatestHeadSample(next.version)).toBe(false);
  expect(request).toHaveBeenCalledTimes(5);
});

it('expires head samples after a wall-clock rollback or monotonic expiry with a stationary wall clock', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  const capacity = new RpcCapacity();
  const read = vi.fn(async () => '0x1');
  const now = Date.now();
  const first = await capacity.feedSample('head', 250, read);
  vi.setSystemTime(now - 1000);
  const rolledBack = await capacity.feedSample('head', 250, read);
  expect(rolledBack.version).not.toBe(first.version);
  await vi.advanceTimersByTimeAsync(250);
  vi.setSystemTime(now - 1000);
  const monotonicExpiry = await capacity.feedSample('head', 250, read);
  expect(monotonicExpiry.version).not.toBe(rolledBack.version);
  expect(read).toHaveBeenCalledTimes(3);
});

it('refreshes the shared head when a caller requires a younger sample', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  const request = vi.fn<typeof fetch>(async (_url, init) =>
    Response.json({
      jsonrpc: '2.0',
      id: JSON.parse(String(init?.body)).id,
      result: { number: '0x10', hash: '0x' + '11'.repeat(32) },
    }),
  );
  const reader = new RpcReader(
    'https://offline.example.test',
    request,
    4,
    true,
  );
  const fast = new RpcReader(
    'https://offline.example.test',
    request,
    4,
    true,
    'bounded',
    100,
  );
  const head = ['latest', false];
  const first = await reader.feedSample('eth_getBlockByNumber', head);
  await vi.advanceTimersByTimeAsync(99);
  expect((await fast.feedSample('eth_getBlockByNumber', head)).version).toBe(
    first.version,
  );
  await vi.advanceTimersByTimeAsync(1);
  expect(reader.isLatestHeadSample(first.version)).toBe(true);
  expect(fast.isLatestHeadSample(first.version)).toBe(false);
  const fresh = await fast.feedSample('eth_getBlockByNumber', head);
  expect(fresh.version).not.toBe(first.version);
  expect((await reader.feedSample('eth_getBlockByNumber', head)).version).toBe(
    fresh.version,
  );
  expect(request).toHaveBeenCalledTimes(2);
});

it('limits historical reads to two while allowing current work to bypass their backlog', async () => {
  const capacity = new RpcCapacity();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered: string[] = [];
  let active = 0,
    maximum = 0;
  const historical = runWithBackgroundRpcReads(() =>
    Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        capacity.run(async () => {
          entered.push('history-' + index);
          active++;
          maximum = Math.max(maximum, active);
          await gate;
          active--;
        }),
      ),
    ),
  );
  expect(entered).toEqual(['history-0', 'history-1']);
  await expect(
    capacity.run(async () => {
      entered.push('current');
      return 'admitted';
    }),
  ).resolves.toBe('admitted');
  expect(entered).toEqual(['history-0', 'history-1', 'current']);
  release();
  await historical;
  expect(maximum).toBe(2);
  expect(entered).toHaveLength(11);
});

it('gives a freed endpoint slot to queued current work before historical work without exceeding the shared ceiling', async () => {
  const capacity = new RpcCapacity();
  const releases: (() => void)[] = [];
  const foreground = Array.from({ length: 8 }, () =>
    capacity.run(
      () =>
        new Promise<void>((resolve) => {
          releases.push(resolve);
        }),
    ),
  );
  const order: string[] = [];
  const background = runWithBackgroundRpcReads(() =>
    capacity.run(async () => {
      order.push('history');
    }),
  );
  const current = capacity.run(async () => {
    order.push('current');
  });
  expect(order).toEqual([]);
  releases[0]();
  await current;
  expect(order[0]).toBe('current');
  releases.slice(1).forEach((release) => release());
  await Promise.all([...foreground, background]);
  expect(order).toEqual(['current', 'history']);
});

it('expires queued historical reads without executing them or retaining capacity', async () => {
  vi.useFakeTimers();
  const capacity = new RpcCapacity();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const work = vi.fn(async () => {});
  const active = runWithBackgroundRpcReads(() =>
    Promise.all([capacity.run(() => gate), capacity.run(() => gate)]),
  );
  const waiting = runWithBackgroundRpcReads(() =>
    Promise.allSettled([capacity.run(work)]),
  );
  await vi.advanceTimersByTimeAsync(3000);
  expect((await waiting)[0].status).toBe('rejected');
  expect(work).not.toHaveBeenCalled();
  release();
  await active;
  await expect(capacity.run(async () => 'recovered')).resolves.toBe(
    'recovered',
  );
});

it('reserves waiting capacity for current reads when historical work fills its queue', async () => {
  const capacity = new RpcCapacity();
  let releaseCurrent!: () => void, releaseHistory!: () => void;
  const currentGate = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const historyGate = new Promise<void>((resolve) => {
    releaseHistory = resolve;
  });
  const current = Promise.all(
    Array.from({ length: 6 }, () => capacity.run(() => currentGate)),
  );
  const historical = runWithBackgroundRpcReads(() =>
    Promise.allSettled(
      Array.from({ length: 66 }, () => capacity.run(() => historyGate)),
    ),
  );
  const next = capacity.run(async () => 'current');
  releaseCurrent();
  await expect(next).resolves.toBe('current');
  releaseHistory();
  await current;
  const outcomes = await historical;
  expect(
    outcomes.filter((result) => result.status === 'fulfilled'),
  ).toHaveLength(34);
  expect(
    outcomes.filter((result) => result.status === 'rejected'),
  ).toHaveLength(32);
});

it('applies configured endpoint and reader bounds across bound transports and exposes aggregate pressure', async () => {
  const { configureRpcScheduling, rpcSchedulingStatus, bindRpcTransport } =
    await import('../src/execution/rpc-capacity.js');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = vi.fn(async () => {
    await gate;
    return Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' });
  });
  const wrapper: typeof fetch = async () => request();
  bindRpcTransport(wrapper, request);
  configureRpcScheduling(request, {
    maximumConcurrentReads: 2,
    maximumBackgroundReads: 1,
    maximumQueuedReads: 3,
    maximumQueuedBackgroundReads: 1,
    maximumPendingReadsPerReader: 3,
    queueWaitMilliseconds: 50,
  });
  const readers = [request, wrapper].map(
    (transport) => new RpcReader('https://offline.example.test', transport, 4),
  );
  const calls = Array.from({ length: 3 }, () =>
    readers[0].call('eth_chainId', []),
  );
  await expect(readers[0].call('eth_chainId', [])).rejects.toMatchObject({
    code: 'wallet_provider_unavailable',
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(rpcSchedulingStatus(wrapper)).toMatchObject({
    endpoints: 1,
    active: 2,
    waiting: 1,
    maximumConcurrentReads: 2,
    maximumPendingReadsPerReader: 3,
    queueWaitMilliseconds: 50,
  });
  configureRpcScheduling(request, {
    maximumConcurrentReads: 3,
    maximumPendingReadsPerReader: 3,
  });
  await Promise.resolve();
  expect(rpcSchedulingStatus(request).active).toBe(3);
  release();
  await Promise.all(calls);
  expect(rpcSchedulingStatus(wrapper)).toMatchObject({ active: 0, waiting: 0 });
  expect(JSON.stringify(rpcSchedulingStatus(request))).not.toContain(
    'offline.example',
  );
});

it('honors custom background reservations and timeout while preserving current-read priority', async () => {
  vi.useFakeTimers();
  const capacity = new RpcCapacity({
    maximumConcurrentReads: 3,
    maximumBackgroundReads: 1,
    maximumQueuedReads: 2,
    maximumQueuedBackgroundReads: 1,
    queueWaitMilliseconds: 50,
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const running = runWithBackgroundRpcReads(() => capacity.run(() => gate));
  const waiting = runWithBackgroundRpcReads(() =>
    capacity.run(async () => 'historical'),
  );
  const expired = expect(waiting).rejects.toMatchObject({
    code: 'wallet_provider_unavailable',
  });
  await expect(
    runWithBackgroundRpcReads(() => capacity.run(async () => 'extra')),
  ).rejects.toMatchObject({ code: 'wallet_provider_unavailable' });
  expect(await capacity.run(async () => 'current')).toBe('current');
  expect(capacity.status).toMatchObject({
    active: 1,
    backgroundActive: 1,
    waiting: 1,
    rejected: 1,
  });
  await vi.advanceTimersByTimeAsync(50);
  await expired;
  expect(capacity.status).toMatchObject({ waiting: 0, expired: 1 });
  release();
  await running;
  expect(capacity.status.active).toBe(0);
});

it('rejects invalid resource tuning and retains active work while a ceiling shrinks', async () => {
  const { configureRpcScheduling } =
    await import('../src/execution/rpc-capacity.js');
  for (const options of [
    { maximumConcurrentReads: 0 },
    { maximumBackgroundReads: -1 },
    { maximumQueuedReads: -1 },
    { maximumQueuedBackgroundReads: 65 },
    { maximumConcurrentReads: 1, maximumBackgroundReads: 2 },
    { maximumPendingReadsPerReader: 0 },
    { queueWaitMilliseconds: 0x80000000 },
    { maximumConcurrentReads: 1.5 },
  ])
    expect(() => configureRpcScheduling(vi.fn(), options)).toThrow(
      'wallet_provider_configuration',
    );
  const capacity = new RpcCapacity({ maximumConcurrentReads: 2 });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const work = [capacity.run(() => gate), capacity.run(() => gate)];
  capacity.configure({ maximumConcurrentReads: 1 });
  expect(capacity.status.active).toBe(2);
  const next = capacity.run(async () => 'after decrease');
  expect(capacity.status.waiting).toBe(1);
  release();
  await Promise.all(work);
  expect(await next).toBe('after decrease');
  expect(capacity.status.active).toBe(0);
});
