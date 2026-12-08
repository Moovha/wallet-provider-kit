import { afterEach, expect, it, vi } from 'vitest';
import { openSharedBundleFunding } from '../scripts/bundler-shared-funding.mjs';

const first = '0x' + '1'.repeat(40);
const second = '0x' + '2'.repeat(40);
const entryPoint = '0x' + '3'.repeat(40);
const paymaster = '0x' + '4'.repeat(40);
const block = (id: string, number: string) => ({
  hash: '0x' + id.repeat(64),
  number,
});
const original = block('a', '0x1');
const included = block('b', '0x2');
const reorganized = block('c', '0x2');
const operation = (callGasLimit: bigint) => ({
  paymaster,
  callGasLimit,
  verificationGasLimit: 1n,
  preVerificationGas: 1n,
  paymasterVerificationGasLimit: 1n,
  paymasterPostOpGasLimit: 1n,
  maxFeePerGas: 1n,
});

function fixture() {
  const reservations = new Map<string, string>();
  const locks = new Map([
    [first, 'first-token'],
    [second, 'second-token'],
  ]);
  const state = {
    head: original,
    finalized: original,
    balance: '0x3c',
    pendingNonce: '0x0',
  };
  const balances = new Map<string, string>();
  const options = {
    prefix: 'offline',
    executors: [first, second],
    checkQueue: vi.fn(async (_uncoordinated: boolean) => {}),
    redis: {
      async call(command: string, ...args: (string | number)[]) {
        if (command === 'HMGET')
          return args
            .slice(1)
            .map((field) => reservations.get(String(field)) ?? null);
        if (command === 'HGETALL') return [...reservations].flat();
        if (command !== 'EVAL') throw Error('Unexpected offline command');
        if (args[1] === 1) {
          const [, , , manifest, previous, version] = args.map(String);
          if (reservations.has('@executors'))
            return Number(reservations.get('@executors') === manifest);
          if ((reservations.get('@revision') ?? '') !== previous) return 0;
          if (!previous) reservations.set('@revision', version);
          reservations.set('@executors', manifest);
          return 1;
        }
        const [, , , lock, token, version, next, field, amount, expired] =
          args.map(String);
        if (
          locks.get(lock) !== token ||
          reservations.get('@revision') !== version
        )
          return 0;
        for (const id of JSON.parse(expired) as string[])
          reservations.delete(id);
        reservations.set('@revision', next);
        reservations.set(field, amount);
        return 1;
      },
    },
    async request(method: string, params: unknown[]) {
      if (method === 'eth_getBlockByNumber') {
        if (params[0] === 'finalized') return state.finalized;
        if (params[0] === 'latest' || params[0] === state.head.number)
          return state.head;
      }
      if (method === 'eth_getTransactionCount' && params[1] === 'pending')
        return params[0] === first ? state.pendingNonce : '0x0';
      const reference = params[1] as {
        blockHash: string;
        requireCanonical: boolean;
      };
      expect(reference.requireCanonical).toBe(true);
      expect([state.head.hash, state.finalized.hash]).toContain(
        reference.blockHash,
      );
      if (method === 'eth_call') return state.balance;
      if (method === 'eth_getBalance')
        return balances.get(String(params[0])) ?? '0xffff';
      if (method === 'eth_getTransactionCount')
        return params[0] === first && reference.blockHash === included.hash
          ? '0x1'
          : '0x0';
      throw Error('Unexpected offline RPC');
    },
  };
  return {
    options,
    state,
    balances,
    reservations,
    input(wallet: string, gas: bigint) {
      return {
        lockKey: wallet,
        token: locks.get(wallet)!,
        wallet,
        nonce: 0,
        entryPoint,
        maximumExecutorCost: 100n,
        operations: [operation(gas)],
      };
    },
  };
}

afterEach(() => vi.useRealTimers());

it('commits only one concurrent claim against the last available deposit', async () => {
  const f = fixture();
  const reserve = (await openSharedBundleFunding(f.options))!;
  const results = await Promise.all([
    reserve(f.input(first, 56n)),
    reserve(f.input(second, 56n)),
  ]);
  expect(results.filter(Boolean).length).toBe(1);
  expect(f.reservations.size).toBe(3);
  const winningWallet = results[0] ? first : second;
  expect(
    await reserve({ ...f.input(winningWallet, 56n), token: 'stale' }),
  ).toBe(false);
});

it('leaves the full deposit available when the executor cannot fund its bundle transaction', async () => {
  const f = fixture();
  const reserve = (await openSharedBundleFunding(f.options))!;
  f.balances.set(first, '0x63');
  expect(await reserve(f.input(first, 56n))).toBe(false);
  expect(f.reservations.size).toBe(2);
  expect(await reserve(f.input(second, 56n))).toBe(true);
});

it('restores a hold after a reorg and retires it after finalized nonce consumption', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const reserve = (await openSharedBundleFunding(f.options))!;
  const firstBundle = f.input(first, 36n);
  const secondBundle = f.input(second, 26n);
  expect(await reserve(firstBundle)).toBe(true);
  const restarted = (await openSharedBundleFunding(f.options))!;
  expect(await restarted(secondBundle)).toBe(false);

  f.state.head = included;
  f.state.balance = '0x1e';
  expect(await restarted(secondBundle)).toBe(true);
  expect(f.reservations.size).toBe(4);

  f.state.head = reorganized;
  f.state.balance = '0x3c';
  expect(await restarted(secondBundle)).toBe(false);

  f.state.head = f.state.finalized = included;
  f.state.balance = '0x1e';
  await vi.advanceTimersByTimeAsync(31000);
  expect(await restarted(secondBundle)).toBe(true);
  expect(f.reservations.size).toBe(3);
});

it('activates an additional executor only after legacy work drains and keeps the retained set', async () => {
  const f = fixture();
  await expect(
    openSharedBundleFunding({ ...f.options, executors: [first] }),
  ).resolves.toBeUndefined();
  f.options.checkQueue.mockRejectedValueOnce(Error('Retained offline work'));
  await expect(openSharedBundleFunding(f.options)).rejects.toThrow();
  expect(f.options.checkQueue).toHaveBeenCalledWith(true);
  expect(f.reservations.size).toBe(0);

  f.state.pendingNonce = '0x1';
  await expect(openSharedBundleFunding(f.options)).rejects.toThrow();
  f.state.head = included;
  await expect(openSharedBundleFunding(f.options)).rejects.toThrow();
  expect(f.reservations.size).toBe(0);

  f.state.finalized = included;
  await expect(openSharedBundleFunding(f.options)).resolves.toBeTypeOf(
    'function',
  );
  await expect(
    openSharedBundleFunding({ ...f.options, executors: [second, first] }),
  ).resolves.toBeTypeOf('function');
  await expect(
    openSharedBundleFunding({ ...f.options, executors: [first] }),
  ).rejects.toThrow('Private executor set mismatch');
});
