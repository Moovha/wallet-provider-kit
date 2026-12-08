import { afterEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageConnection } from '../src/storage/connection.js';
import { sqliteFundingLedger } from '../src/storage/funding-ledger.js';
import { FundingInclusionReconciler } from '../src/sponsorship/funding-reconciliation.js';
import { requiredFundingCapacity } from '../src/storage/funding.js';
import type { FundingSnapshot } from '../src/sponsorship/funding.js';
const directories: string[] = [];
const connections: StorageConnection[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const c of connections.splice(0)) c.close();
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const hash = (value: string) =>
  '0x' + createHash('sha256').update(value).digest('hex');
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'wpk-funding-coverage-'));
  directories.push(directory);
  let connection = new StorageConnection({ directory, initialize: true });
  connections.push(connection);
  let ledger = sqliteFundingLedger(connection),
    reconciler = new FundingInclusionReconciler(ledger);
  let height = 100n,
    balance = 100n,
    unavailable = false;
  const blocks = new Map<bigint, string>();
  const blockHash = (number: bigint) =>
    blocks.get(number) ?? hash('canonical-' + number);
  const write = (collection: string, id: string, record: unknown) =>
    connection.transaction(() =>
      connection.run(
        'INSERT INTO onboarding_records VALUES(?,?,?) ON CONFLICT(collection,id) DO UPDATE SET record=excluded.record',
        collection,
        id,
        JSON.stringify(record),
      ),
    );
  const operation = (
    state = 'included',
    block = 90n,
    cost = '10',
    id = randomUUID(),
  ) => {
    write('sponsorships', id, {
      id,
      termsHash: hash('terms-' + id).slice(2),
      gasBudgetId: 'budget',
      maximumCostWei: cost,
    });
    const execution = {
      operationId: id,
      userOperationHash: hash('operation-' + id),
      observation: {
        state,
        receipt: {
          blockNumber: '0x' + block.toString(16),
          blockHash: blockHash(block),
          transactionHash: hash('transaction-' + id),
          status: '0x1',
        },
      },
    };
    write('userOperationExecutions', id, execution);
    return { id, execution };
  };
  const reader = {
    call: vi.fn(async (_method: string, params: unknown[]) => {
      if (unavailable) throw Error('Offline unavailable');
      const number = BigInt(String(params[0]));
      return { number: '0x' + number.toString(16), hash: blockHash(number) };
    }),
  };
  const deposit = vi.fn(async () => ({
    balanceWei: balance.toString(),
    blockNumber: '0x' + height.toString(16),
    blockHash: blockHash(height),
    checkedAt: new Date().toISOString(),
  }));
  const read = () => reconciler.read('budget', deposit, reader as never);
  const required = (snapshot: FundingSnapshot, cost = '1', count?: number) =>
    connection.transaction(() =>
      requiredFundingCapacity(
        connection,
        'budget',
        {
          ...snapshot,
          maximumPendingWei: '1000',
          ...(count === undefined ? {} : { maximumPendingOperations: count }),
          accountingOnly: false,
        },
        cost,
        'next',
      ),
    );
  return {
    directory,
    get connection() {
      return connection;
    },
    get ledger() {
      return ledger;
    },
    operation,
    write,
    reader,
    deposit,
    read,
    required,
    blockHash,
    head: (number: bigint) => {
      height = number;
    },
    balance: (value: bigint) => {
      balance = value;
    },
    reorg: (number: bigint) => {
      blocks.set(number, hash('replacement-' + number));
    },
    fail: () => {
      unavailable = true;
    },
    restart: () => {
      connection.close();
      connection = new StorageConnection({ directory });
      connections.push(connection);
      ledger = sqliteFundingLedger(connection);
      reconciler = new FundingInclusionReconciler(ledger);
    },
  };
}
it('uses verified inclusion covered by the balance view without waiting for finality', async () => {
  const f = fixture();
  const first = f.operation();
  f.operation('pending');
  f.balance(97n);
  const snapshot = await f.read();
  expect(f.required(snapshot, '20')).toBe(30n);
  expect(f.ledger.checkpoint('budget')?.invalid).toBe(false);
  expect(f.connection.all('SELECT * FROM funding_inclusions')).toHaveLength(1);
  expect(() => f.required({ ...snapshot, fundingEpoch: undefined })).toThrow(
    'wallet_authorization_denied',
  );
  expect(first.execution.observation.state).toBe('included');
});
it('retains future, mismatched, uncertain and failed-to-verify inclusion while admitting more than sixteen funded pending operations', async () => {
  const f = fixture();
  f.balance(1000n);
  for (let i = 0; i < 20; i++) f.operation('pending');
  f.operation('included', 101n);
  const mismatch = f.operation();
  f.reorg(90n);
  const snapshot = await f.read();
  expect(f.required(snapshot, '1')).toBe(221n);
  expect(f.connection.all('SELECT * FROM funding_inclusions')).toHaveLength(0);
  expect(() => f.required(snapshot, '1', 16)).toThrow(
    'wallet_authorization_denied',
  );
  expect(mismatch.execution.observation.receipt.blockHash).not.toBe(
    f.blockHash(90n),
  );
  f.fail();
  await expect(f.read()).rejects.toThrow();
});
it('invalidates old funding proofs and restores every affected hold on a same-height reorg', async () => {
  const f = fixture();
  f.operation();
  f.operation('included', 91n);
  const before = await f.read();
  expect(f.required(before)).toBe(1n);
  f.reorg(100n);
  f.reorg(90n);
  f.reorg(91n);
  const after = await f.read();
  expect(after.fundingEpoch).not.toBe(before.fundingEpoch);
  expect(() => f.required(before)).toThrow('wallet_authorization_denied');
  expect(f.required(after)).toBe(21n);
});
it.each([false, true])(
  'fences a sampled balance when receipt evidence changes with recursive triggers %s',
  async (recursive) => {
    const f = fixture();
    f.connection.run(`PRAGMA recursive_triggers=${recursive ? 'ON' : 'OFF'}`);
    const first = f.operation();
    const second = f.operation('included', 91n);
    const before = await f.read();
    expect(f.required(before)).toBe(1n);
    first.execution.observation.state = 'reorged';
    f.write('userOperationExecutions', first.id, first.execution);
    expect(f.ledger.checkpoint('budget')?.invalid).toBe(true);
    expect(f.connection.all('SELECT * FROM funding_inclusions')).toHaveLength(
      0,
    );
    expect(() => f.required(before)).toThrow('wallet_authorization_denied');
    const after = await f.read();
    expect(f.required(after)).toBe(11n);
    expect(
      f.connection
        .all('SELECT operation_id FROM funding_inclusions')
        .map((row) => row.operation_id),
    ).toEqual([second.id]);
  },
);
it('retains coverage across restart, coalesces concurrent checks, and avoids rescanning covered history', async () => {
  const f = fixture();
  for (let i = 0; i < 100; i++) f.operation();
  const snapshots = await Promise.all(
    Array.from({ length: 20 }, () => f.read()),
  );
  expect(f.deposit).toHaveBeenCalledTimes(1);
  expect(f.reader.call).toHaveBeenCalledTimes(2);
  snapshots[0].balanceWei = '0';
  expect(snapshots[1].balanceWei).toBe('100');
  f.restart();
  f.reader.call.mockClear();
  let rows = 0;
  const all = f.connection.all.bind(f.connection);
  vi.spyOn(f.connection, 'all').mockImplementation((sql, ...args) => {
    const value = all(sql, ...args);
    rows += value.length;
    return value;
  });
  const snapshot = await f.read();
  expect(f.required(snapshot)).toBe(1n);
  expect(rows).toBeLessThan(10);
  expect(f.reader.call).toHaveBeenCalledTimes(1);
});
it('checks the current balance block once for the checkpoint and new inclusion at that height', async () => {
  const f = fixture();
  f.operation('included', 100n);
  f.reorg(100n);
  const before = await f.read();
  const operation = f.operation('included', 100n);
  f.reader.call.mockClear();
  const after = await f.read();
  expect(f.reader.call.mock.calls).toEqual([
    ['eth_getBlockByNumber', ['0x64', false]],
  ]);
  expect(after.fundingEpoch).toBe(before.fundingEpoch);
  expect(f.required(after)).toBe(11n);
  expect(
    f.connection.all('SELECT operation_id FROM funding_inclusions'),
  ).toEqual([{ operation_id: operation.id }]);
});
it('invalidates retained funding when the shared balance block changes before commit', async () => {
  const f = fixture();
  f.operation();
  const before = await f.read();
  f.operation('included', 100n);
  const original = f.reader.call.getMockImplementation()!;
  f.reader.call.mockImplementationOnce(async (method, params) => {
    f.reorg(100n);
    return original(method, params);
  });
  await expect(f.read()).rejects.toMatchObject({
    code: 'wallet_provider_unavailable',
  });
  expect(f.ledger.checkpoint('budget')?.invalid).toBe(true);
  expect(() => f.required(before)).toThrow('wallet_authorization_denied');
});
it('accepts a newer compatible checkpoint without invalidating earlier same-branch balance proofs and prunes finalized credit', async () => {
  const f = fixture();
  const op = f.operation();
  const before = await f.read();
  f.head(101n);
  const after = await f.read();
  expect(after.fundingEpoch).toBe(before.fundingEpoch);
  expect(f.required(before)).toBe(1n);
  expect(f.required(after)).toBe(1n);
  op.execution.observation.state = 'finalized';
  f.write('userOperationExecutions', op.id, op.execution);
  expect(f.connection.all('SELECT * FROM funding_inclusions')).toHaveLength(0);
  expect(f.required(before)).toBe(1n);
});
it('rejects a lost checkpoint race and refuses coverage when the sampled balance block changes during verification', async () => {
  const f = fixture();
  f.operation();
  const before = await f.read();
  const old = f.ledger.checkpoint('budget')!;
  f.ledger.invalidate('budget', old.token);
  expect(f.ledger.commit('budget', old.token, before, [])).toBeUndefined();
  let calls = 0;
  const original = f.reader.call.getMockImplementation()!;
  f.reader.call.mockImplementation(async (method, params) => {
    if (++calls === 2) f.reorg(100n);
    return original(method, params);
  });
  await expect(f.read()).rejects.toMatchObject({
    code: 'wallet_provider_unavailable',
  });
});

it('does not settle or exclude a malformed sponsor by another retained operation identity', async () => {
  const f = fixture();
  const op = f.operation();
  f.write('sponsorships', randomUUID(), {
    id: op.id,
    termsHash: hash('terms-' + op.id).slice(2),
    gasBudgetId: 'budget',
    maximumCostWei: '10',
  });
  const snapshot = await f.read();
  expect(
    f.connection.all('SELECT operation_id FROM funding_inclusions'),
  ).toHaveLength(1);
  expect(f.required(snapshot)).toBe(11n);
});
