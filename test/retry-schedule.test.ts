import { expect, it } from 'vitest';
import {
  batchRetryDelayMs,
  batchRetryNotBefore,
} from '../src/sponsorship/retry-schedule.js';

it('bounds unsigned preparation retries and keeps admitted recovery faster', () => {
  expect([1, 2, 3, 4, 5, 3095].map((n) => batchRetryDelayMs(n, false))).toEqual(
    [5000, 10000, 20000, 40000, 60000, 60000],
  );
  expect([1, 2, 3, 4, 5, 3095].map((n) => batchRetryDelayMs(n, true))).toEqual([
    1000, 2000, 4000, 8000, 15000, 15000,
  ]);
  for (const n of [0, -1, NaN, Infinity])
    expect(batchRetryDelayMs(n, false)).toBe(5000);
});

it('derives the restart deadline from existing failure evidence without delaying healthy or terminal batches', () => {
  const entry = {
    stage: 'blocked' as const,
    retryCount: 3095,
    lastFailure: {
      code: 'wallet_provider_unavailable',
      at: '2026-01-01T00:00:00.000Z',
    },
  };
  const before = structuredClone(entry);
  expect(batchRetryNotBefore(entry)).toBe(
    Date.parse(entry.lastFailure.at) + 60000,
  );
  expect(
    batchRetryNotBefore({ ...entry, operationId: 'retained-operation' }),
  ).toBe(Date.parse(entry.lastFailure.at) + 15000);
  for (const stage of [
    'queued',
    'processing',
    'included',
    'complete',
    'failed',
    'expired',
    'awaiting-signatures',
  ] as const)
    expect(batchRetryNotBefore({ ...entry, stage })).toBe(0);
  expect(batchRetryNotBefore({ ...entry, lastFailure: undefined })).toBe(0);
  expect(
    batchRetryNotBefore({
      ...entry,
      lastFailure: { ...entry.lastFailure, at: 'invalid' },
    }),
  ).toBe(0);
  expect(entry).toEqual(before);
});
