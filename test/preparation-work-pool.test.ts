import { expect, it, vi } from 'vitest';
import { PreparationWorkPool } from '../src/sponsorship/work-pool.js';
it('bounds durable prefetch and leaves excess work on disk when preparation is saturated', async () => {
  const pool = new PreparationWorkPool(2, 1);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const running = [pool.tryRun(() => gate), pool.tryRun(() => gate)];
  const work = vi.fn(async () => {});
  const prefetched = [pool.tryRun(work), pool.tryRun(work)];
  expect(
    await Promise.all(Array.from({ length: 150 }, () => pool.tryRun(work))),
  ).toEqual(Array(150).fill(false));
  expect(pool.status).toEqual({
    active: 2,
    waiting: 0,
    durableWaiting: 2,
    maximumActive: 2,
    maximumWaiting: 1,
  });
  expect(work).not.toHaveBeenCalled();
  release();
  await Promise.all([...running, ...prefetched]);
  expect(work).toHaveBeenCalledTimes(2);
  expect(await pool.tryRun(work)).toBe(true);
  expect(work).toHaveBeenCalledTimes(3);
  expect(pool.status.active).toBe(0);
});
it('bounds HTTP waiters, preserves FIFO priority and restores slots after failure', async () => {
  const pool = new PreparationWorkPool(1, 1);
  let release!: () => void;
  const order: string[] = [];
  const first = pool.run(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const second = pool.run(async () => {
    order.push('http');
    throw Error('Offline failure');
  });
  const rejected = expect(second).rejects.toThrow('Offline failure');
  expect(pool.status.waiting).toBe(1);
  await expect(pool.run(async () => {})).rejects.toMatchObject({
    code: 'wallet_provider_unavailable',
  });
  const wallet = pool.tryRun(async () => {
    order.push('wallet');
  });
  release();
  await first;
  await wallet;
  await rejected;
  expect(
    await pool.tryRun(async () => {
      order.push('wallet');
    }),
  ).toBe(true);
  expect(order).toEqual(['wallet', 'http', 'wallet']);
  expect(pool.status.active).toBe(0);
});
it('rejects invalid resource settings and releases a failed durable worker', async () => {
  for (const [active, waiting] of [
    [0, 1],
    [1, -1],
    [1.5, 1],
    [1, NaN],
    [Number.MAX_SAFE_INTEGER + 1, 1],
  ])
    expect(() => new PreparationWorkPool(active, waiting)).toThrow(
      'wallet_provider_configuration',
    );
  const pool = new PreparationWorkPool(1, 0);
  await expect(
    pool.tryRun(async () => {
      throw Error('Offline failure');
    }),
  ).rejects.toThrow('Offline failure');
  expect(await pool.tryRun(async () => {})).toBe(true);
});
