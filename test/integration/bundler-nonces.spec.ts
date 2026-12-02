import { randomUUID } from 'node:crypto';
import { Contract, Interface, solidityPacked, toQuantity } from 'ethers';
import { expect, it } from 'vitest';
import { evmStack, type EvmStack } from '../soak/evm-stack.js';
import { evmSoakFixture } from '../soak/fixture.js';
import { offlineBundlerAuthorization } from '../soak/installed-evm.js';
import { SoakFixtureError } from '../soak/errors.js';
import {
  auditFundingTransfers,
  auditPaymasterWithdrawals,
  verifyPaymasterRefills,
} from '../soak/funding-audit.js';
import { entryPointV07Interface } from '../../src/sponsorship/receipts.js';
import {
  safeOpPayloadV07,
  safeOpTypes,
} from '../../src/sponsorship/safe-op.js';
import type { PaymasterDataV07 } from '../../src/sponsorship/paymaster.js';
import { maximumUserOperationCostV07 } from '../../src/sponsorship/user-operation.js';
import {
  signedUserOperationHash,
  type SignedUserOperationV07,
} from '../../src/sponsorship/bundler.js';

const execute = new Interface([
  'function executeUserOp(address to, uint256 value, bytes data, uint8 operation)',
]);
const operationTopic =
  entryPointV07Interface.getEvent('UserOperationEvent')!.topicHash;

function nonceFixture(
  stack: EvmStack,
  timeout = 10000,
  authorization?: string,
) {
  const { domain, module } = stack.acceptance;
  const bundler = 'https://bundler.example.test/rpc';
  const until = String(Math.floor(Date.now() / 1000) + 90);
  // This test signs with isolated fixture keys to exercise the bundler boundary.
  stack.authorizeWith(async () => ({ validAfter: '0', validUntil: until }));

  async function rpc<T>(endpoint: string, method: string, params: unknown[]) {
    try {
      const id = randomUUID();
      const response = await stack.request(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(endpoint === bundler && authorization
            ? { authorization: 'Bearer ' + authorization }
            : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: AbortSignal.timeout(timeout),
      });
      const body = (await response.json()) as {
        id?: string;
        result?: T;
        error?: { code?: number };
      };
      if (
        !response.ok ||
        body.id !== id ||
        body.error ||
        body.result === undefined
      )
        throw new SoakFixtureError();
      return body.result;
    } catch {
      throw new SoakFixtureError('Offline nonce fixture RPC failed: ' + method);
    }
  }

  async function prepare(
    wallet: number,
    nonce: number | bigint,
    value: number,
    feeMultiplier = 1n,
  ) {
    const callData = execute.encodeFunctionData('executeUserOp', [
      stack.target.address,
      2,
      stack.counter.interface.encodeFunctionData('work', [value]),
      0,
    ]);
    const operation = {
      ...stack.gas,
      sender: stack.accounts[wallet].address,
      nonce: toQuantity(nonce),
      callData,
      maxFeePerGas: toQuantity(BigInt(stack.gas.maxFeePerGas) * feeMultiplier),
      maxPriorityFeePerGas: toQuantity(
        BigInt(stack.gas.maxPriorityFeePerGas) * feeMultiplier,
      ),
    };
    const quote = await rpc<PaymasterDataV07>(
      stack.paymasterUrl,
      'pm_getPaymasterData',
      [operation, domain.entryPoint, domain.chainId, {}],
    );
    const sponsored = { ...operation, ...quote };
    const payload = safeOpPayloadV07(
      sponsored,
      domain,
      module.address,
      '0',
      until,
    );
    const ownerSignature = await stack.owner.signTypedData(
      payload.domain,
      safeOpTypes,
      payload.message,
    );
    const signature = solidityPacked(
      ['uint48', 'uint48', 'bytes'],
      [0, until, ownerSignature],
    );
    return {
      operation: { ...sponsored, signature },
      maximumCost: BigInt(maximumUserOperationCostV07(sponsored)),
    };
  }

  async function send(operation: SignedUserOperationV07) {
    const accepted = await rpc<string>(bundler, 'eth_sendUserOperation', [
      operation,
      domain.entryPoint,
    ]);
    expect(/^0x[0-9a-f]{64}$/.test(accepted)).toBe(true);
  }

  async function submit(
    wallet: number,
    nonce: number,
    value: number,
    feeMultiplier = 1n,
  ) {
    const { operation, maximumCost } = await prepare(
      wallet,
      nonce,
      value,
      feeMultiplier,
    );
    await send(operation);
    return maximumCost;
  }

  return { rpc, prepare, send, submit, domain, bundler };
}

it('includes independent nonce keys for one Safe in the same launcher block', async () => {
  const stack = await evmStack(1, 7, 2, 'auto', { launcher: 2 });
  let fixture: Awaited<ReturnType<typeof evmSoakFixture>> | undefined;
  try {
    fixture = await evmSoakFixture(
      { wallets: 1, seed: 7, durationSeconds: 120, history: 0, faults: false },
      stack,
    );
    await fixture.stopExecution();
    const { prepare, send, domain } = nonceFixture(
      stack,
      15000,
      offlineBundlerAuthorization,
    );
    const secondNonceKey = 1n << 64n;
    const prepared = await Promise.all([
      prepare(0, 0n, 3, 2n),
      prepare(0, secondNonceKey, 4, 2n),
    ]);
    const operations = prepared.map(({ operation }) => operation);
    await stack.provider.send('evm_setIntervalMining', [0]);
    const fromBlock = await stack.provider.getBlockNumber();
    const depositBefore = (await stack.entry.balanceOf(
      stack.paymasterAddress,
    )) as bigint;
    await Promise.all(operations.map(send));
    const logs = () =>
      stack.provider.getLogs({
        address: domain.entryPoint,
        fromBlock,
        topics: [operationTopic],
      });
    expect(await logs()).toHaveLength(0);
    await expect
      .poll(
        async () => {
          const { pending } = (await stack.provider.send(
            'txpool_content',
            [],
          )) as {
            pending: Record<
              string,
              Record<string, { input: string; to: string | null }>
            >;
          };
          return Object.values(pending)
            .flatMap((nonces) => Object.values(nonces))
            .filter(
              ({ to }) => to?.toLowerCase() === domain.entryPoint.toLowerCase(),
            )
            .reduce((count, { input }) => {
              const bundle = entryPointV07Interface.parseTransaction({
                data: input,
              });
              return (
                count +
                (bundle?.name === 'handleOps' ? bundle.args.ops.length : 0)
              );
            }, 0);
        },
        { timeout: 15000 },
      )
      .toBe(2);
    await stack.provider.send('evm_mine', []);
    const included = await logs();
    expect(included).toHaveLength(2);
    expect(new Set(included.map(({ blockNumber }) => blockNumber)).size).toBe(
      1,
    );
    const events = included.map((log) => entryPointV07Interface.parseLog(log)!);
    expect(new Set(events.map(({ args }) => String(args.userOpHash)))).toEqual(
      new Set(
        operations.map((operation) =>
          signedUserOperationHash(operation, domain),
        ),
      ),
    );
    expect(new Set(events.map(({ args }) => BigInt(args.nonce)))).toEqual(
      new Set([0n, secondNonceKey]),
    );
    const sender = stack.accounts[0].address;
    expect(
      events.every(
        ({ args }) =>
          String(args.sender).toLowerCase() === sender.toLowerCase() &&
          args.success === true,
      ),
    ).toBe(true);
    expect(await stack.entry.getNonce(sender, 0)).toBe(1n);
    expect(await stack.entry.getNonce(sender, 1)).toBe(secondNonceKey + 1n);
    expect(await stack.counter.executions(sender, 2)).toBe(1n);
    expect(await stack.counter.executions(sender, 3)).toBe(1n);
    expect(await stack.counter.calls()).toBe(2n);
    expect(
      (depositBefore -
        (await stack.entry.balanceOf(stack.paymasterAddress))) as bigint,
    ).toBe(
      events.reduce((sum, { args }) => sum + BigInt(args.actualGasCost), 0n),
    );
  } finally {
    try {
      await fixture?.close();
    } finally {
      await stack.close();
    }
  }
});

it.each([2, 0.2])(
  'bounds Anvil state history and retains old receipts and events at %s-second blocks',
  async (blockSeconds) => {
    const stack = await evmStack(1, 7, blockSeconds, 'manual');
    try {
      if (blockSeconds === 2) {
        await stack.provider.send('evm_setIntervalMining', [0]);
        await stack.provider.send('evm_setAutomine', [true]);
      }
      const sent = await stack.counter.work(81);
      const receipt = await sent.wait();
      expect(receipt?.logs).toHaveLength(1);
      for (let batch = 0; batch < 11; batch++)
        await stack.provider.send('anvil_mine', ['0x100']);
      const storage = await stack.anvilStorage();
      expect(storage.snapshots).toBeLessThanOrEqual(storage.maximumSnapshots);
      if (blockSeconds === 0.2) {
        expect(storage.maximumSnapshots).toBe(0);
        expect(storage.memoryHistoryBlocks).toBe(64);
        expect(storage.allocatedBytes).toBe(0);
        const signer = await stack.provider.getSigner(0);
        const address = await signer.getAddress();
        const finalized = await stack.provider.getBlock('finalized');
        expect(
          await stack.provider.send('eth_getTransactionCount', [
            address,
            { blockHash: finalized!.hash, requireCanonical: true },
          ]),
        ).toBe('0x' + (await signer.getNonce()).toString(16));
        const tip = await stack.provider.getBlockNumber();
        await expect(
          stack.provider.getBalance(address, tip - 65),
        ).rejects.toThrow();
      } else {
        expect(storage.snapshots).toBeGreaterThan(0);
        expect(storage.allocatedBytes).toBeGreaterThan(0);
      }
      expect(
        await stack.provider.getTransactionReceipt(sent.hash),
      ).toMatchObject({
        blockHash: receipt!.blockHash,
      });
      const events = await stack.provider.getLogs({
        address: stack.target.address,
        fromBlock: receipt!.blockNumber,
        toBlock: receipt!.blockNumber,
      });
      expect(events).toHaveLength(1);
      expect(events[0].transactionHash).toBe(sent.hash);
    } finally {
      await stack.close();
    }
    await expect(stack.anvilStorage()).rejects.toMatchObject({
      code: 'ENOENT',
    });
  },
);

it.each([
  { count: 2, wallets: 1, legacy: false, maximumBundleGas: undefined },
  { count: 11, wallets: 1, legacy: false, maximumBundleGas: undefined },
  { count: 11, wallets: 1, legacy: true, maximumBundleGas: undefined },
  { count: 11, wallets: 1, legacy: false, maximumBundleGas: 3000000 },
  { count: 6, wallets: 2, legacy: false, maximumBundleGas: undefined },
  {
    count: 2,
    wallets: 1,
    legacy: false,
    maximumBundleGas: undefined,
    underfunded: true,
  },
  {
    count: 2,
    wallets: 1,
    legacy: false,
    maximumBundleGas: undefined,
    underfunded: true,
    requeueFault: true,
  },
  {
    count: 2,
    wallets: 1,
    legacy: false,
    maximumBundleGas: undefined,
    restartMode: 'pending',
  },
  {
    count: 2,
    wallets: 1,
    legacy: false,
    maximumBundleGas: undefined,
    restartMode: 'before broadcast',
  },
  {
    count: 2,
    wallets: 1,
    legacy: false,
    maximumBundleGas: undefined,
    restartMode: 'graceful',
  },
])(
  'executes $count consecutive nonces across $wallets wallets with legacy index loss $legacy, funding gap $underfunded, queue write fault $requeueFault, restart $restartMode and bundle gas $maximumBundleGas',
  async ({
    count,
    wallets,
    legacy,
    maximumBundleGas,
    underfunded,
    requeueFault,
    restartMode,
  }) => {
    const crashBeforeBroadcast = restartMode === 'before broadcast';
    const stack = await evmStack(wallets, 7, 2, 'manual', {
      maximumBundleGas,
    });
    const { rpc, submit, domain, bundler } = nonceFixture(
      stack,
      restartMode ? 60000 : 10000,
    );

    try {
      const fromBlock = await stack.provider.getBlockNumber();
      const topic = operationTopic;
      let successorPrefund = 0n;
      for (let wallet = 0; wallet < wallets; wallet++) {
        await submit(wallet, 0, 2);
        for (let nonce = 1; nonce < (restartMode ? 1 : count); nonce++)
          successorPrefund = await submit(wallet, nonce, 3);
        // Replace only nonce zero. With this seed, work(16) reverts.
        await submit(wallet, 0, 16, 2n);
      }
      if (legacy)
        expect(await stack.removeLegacyNonceIndexes()).toBeGreaterThan(0);
      if (underfunded) {
        await stack.setPaymasterDeposit(successorPrefund);
        expect(await stack.entry.balanceOf(stack.paymasterAddress)).toBe(
          successorPrefund,
        );
        const fault = requeueFault
          ? await stack.failNextRequeueWrite()
          : undefined;
        try {
          await expect(
            rpc(bundler, 'debug_bundler_sendBundleNow', []),
          ).rejects.toBeInstanceOf(SoakFixtureError);
          if (fault) expect(await fault.retained()).toBe(count);
        } finally {
          await fault?.repair();
        }
        expect(
          await stack.provider.getLogs({
            address: domain.entryPoint,
            fromBlock,
            topics: [topic],
          }),
        ).toHaveLength(0);
        await stack.setPaymasterDeposit(stack.initialDeposit);
      }
      if (restartMode) await stack.provider.send('evm_setIntervalMining', [0]);
      if (crashBeforeBroadcast) {
        const held = stack.holdNextBundleBroadcast();
        const interrupted = rpc(
          bundler,
          'debug_bundler_sendBundleNow',
          [],
        ).catch(() => null);
        try {
          await held.observed();
          const [pending, latest] = await Promise.all([
            stack.provider.getTransactionCount(
              stack.executor.address,
              'pending',
            ),
            stack.provider.getTransactionCount(
              stack.executor.address,
              'latest',
            ),
          ]);
          expect(pending).toBe(latest);
          await stack.restartBundler();
        } finally {
          held.release();
        }
        expect(await interrupted).toBeNull();
        await stack.provider.send('evm_setIntervalMining', [2]);
        await expect
          .poll(
            () =>
              rpc(bundler, 'debug_bundler_sendBundleNow', []).catch(() => null),
            { timeout: 55000, interval: 1000 },
          )
          .toBe('ok');
      } else if (requeueFault) {
        await expect
          .poll(
            () =>
              rpc(bundler, 'debug_bundler_sendBundleNow', []).catch(() => null),
            { timeout: 15000, interval: 500 },
          )
          .toBe('ok');
      } else {
        await expect(
          rpc(bundler, 'debug_bundler_sendBundleNow', []),
        ).resolves.toBe('ok');
      }
      if (restartMode && !crashBeforeBroadcast) {
        await expect
          .poll(async () => {
            const [pending, latest] = await Promise.all([
              stack.provider.getTransactionCount(
                stack.executor.address,
                'pending',
              ),
              stack.provider.getTransactionCount(
                stack.executor.address,
                'latest',
              ),
            ]);
            return pending - latest;
          })
          .toBe(1);
        await stack.restartBundler(
          restartMode === 'graceful' ? 'TERM' : 'KILL',
        );
        await stack.provider.send('evm_mine', []);
        await stack.provider.send('evm_setIntervalMining', [2]);
      }
      if (restartMode) {
        await expect
          .poll(
            async () =>
              (
                await stack.provider.getLogs({
                  address: domain.entryPoint,
                  fromBlock,
                  topics: [topic],
                })
              ).length,
            { timeout: 10000 },
          )
          .toBe(1);
        await submit(0, 1, 3);
        await rpc(bundler, 'debug_bundler_sendBundleNow', []);
      }
      await expect
        .poll(
          async () => {
            const logs = await stack.provider.getLogs({
              address: domain.entryPoint,
              fromBlock,
              topics: [topic],
            });
            if (maximumBundleGas && logs.length < count * wallets)
              await rpc(bundler, 'debug_bundler_sendBundleNow', []);
            return stack.accounts.map((account) =>
              logs
                .map((log) => entryPointV07Interface.parseLog(log)!)
                .filter(
                  (event) =>
                    String(event.args.sender).toLowerCase() ===
                    account.address.toLowerCase(),
                )
                .map((event) => ({
                  nonce: Number(event.args.nonce),
                  success: event.args.success,
                })),
            );
          },
          { timeout: 30000 },
        )
        .toEqual(
          stack.accounts.map(() =>
            Array.from({ length: count }, (_, nonce) => ({
              nonce,
              success: nonce !== 0,
            })),
          ),
        );
      const logs = await stack.provider.getLogs({
        address: domain.entryPoint,
        fromBlock,
        topics: [topic],
      });
      const transactions = new Set(logs.map((log) => log.transactionHash));
      if (maximumBundleGas || restartMode)
        expect(transactions.size).toBeGreaterThan(1);
      else expect(transactions.size).toBe(1);
      expect(await stack.counter.calls()).toBe(BigInt((count - 1) * wallets));
      const gas = logs.reduce(
        (total, log) =>
          total +
          BigInt(entryPointV07Interface.parseLog(log)!.args.actualGasCost),
        0n,
      );
      const deposit = (await stack.entry.balanceOf(
        stack.paymasterAddress,
      )) as bigint;
      expect(stack.initialDeposit - deposit).toBe(gas);
    } catch (error) {
      if (
        error instanceof SoakFixtureError ||
        (error instanceof Error && error.name === 'AssertionError')
      )
        throw error;
      throw new SoakFixtureError('Offline nonce bundle verification failed');
    } finally {
      await stack.close();
    }
  },
);

it('defers a second executor at the shared deposit boundary and recovers after refill', async () => {
  const stack = await evmStack(2, 7, 2, 'manual', { executorCount: 2 });
  const { rpc, submit, domain, bundler } = nonceFixture(stack);
  try {
    const fromBlock = await stack.provider.getBlockNumber();
    const prefund = await submit(0, 0, 2);
    await stack.setPaymasterDeposit(prefund);
    await stack.provider.send('evm_setIntervalMining', [0]);
    const before = stack.methods.eth_sendRawTransaction ?? 0;
    await expect(rpc(bundler, 'debug_bundler_sendBundleNow', [])).resolves.toBe(
      'ok',
    );
    expect(stack.methods.eth_sendRawTransaction - before).toBe(1);
    await submit(1, 0, 3);
    await rpc(bundler, 'debug_bundler_sendBundleNow', []).catch(() => null);
    expect(stack.methods.eth_sendRawTransaction - before).toBe(1);

    await stack.provider.send('evm_mine', []);
    const included = () =>
      stack.provider.getLogs({
        address: domain.entryPoint,
        fromBlock,
        topics: [operationTopic],
      });
    expect((await included()).length).toBe(1);
    await stack.provider.send('evm_setIntervalMining', [2]);
    await stack.restartBundler('TERM');
    await stack.setPaymasterDeposit(stack.initialDeposit);
    await expect
      .poll(
        () => rpc(bundler, 'debug_bundler_sendBundleNow', []).catch(() => null),
        { timeout: 15000, interval: 500 },
      )
      .toBe('ok');
    await expect
      .poll(async () => (await included()).length, { timeout: 10000 })
      .toBe(2);
    expect(await stack.counter.calls()).toBe(2n);
    expect(stack.methods.eth_sendRawTransaction - before).toBe(2);
  } finally {
    await stack.close();
  }
});

it('requeues an accepted operation when paymaster depletion reverts its bundle', async () => {
  const stack = await evmStack(1, 7, 2, 'auto', { executorCount: 2 });
  const { prepare, send, rpc, bundler, domain } = nonceFixture(stack);
  const held = stack.holdNextBundleBroadcast('forward');
  try {
    const fromBlock = await stack.provider.getBlockNumber();
    const { operation } = await prepare(0, 0, 3);
    const hash = signedUserOperationHash(operation, domain);
    await send(operation);
    const transactionHash = await held.observed();
    await stack.setPaymasterDeposit(0n);
    held.release();
    const reverted = await stack.provider.waitForTransaction(
      transactionHash,
      1,
      10000,
    );
    expect(reverted?.status).toBe(0);
    expect(await stack.counter.calls()).toBe(0n);
    await expect
      .poll(
        async () => {
          const status = await rpc<{
            status: string;
            transactionHash: string | null;
          }>(bundler, 'pimlico_getUserOperationStatus', [hash]);
          return {
            status: status.status,
            hasTransaction: status.transactionHash !== null,
          };
        },
        { timeout: 12000 },
      )
      .toEqual({ status: 'not_submitted', hasTransaction: false });

    await stack.setPaymasterDeposit(stack.initialDeposit);
    await expect.poll(() => stack.counter.calls(), { timeout: 15000 }).toBe(1n);
    const logs = await stack.provider.getLogs({
      address: domain.entryPoint,
      fromBlock,
      topics: [operationTopic, hash],
    });
    expect(logs).toHaveLength(1);
    expect(entryPointV07Interface.parseLog(logs[0])?.args.success).toBe(true);
    expect(await stack.entry.getNonce(operation.sender, 0)).toBe(1n);
  } finally {
    held.release();
    await stack.close();
  }
});

it('requeues an accepted operation when paymaster depletion rejects bundle simulation', async () => {
  const stack = await evmStack(1, 7, 2, 'auto', { executorCount: 2 });
  const { prepare, send, domain } = nonceFixture(stack);
  try {
    const fromBlock = await stack.provider.getBlockNumber();
    const { operation } = await prepare(0, 0, 3);
    const hash = signedUserOperationHash(operation, domain);
    const broadcastsBefore = stack.methods.eth_sendRawTransaction ?? 0;
    const simulation = stack.beforeNextBundleSimulation(() =>
      stack.setPaymasterDeposit(0n),
    );
    await send(operation);
    await simulation();
    expect(await stack.counter.calls()).toBe(0n);
    expect(stack.methods.eth_sendRawTransaction ?? 0).toBe(broadcastsBefore);
    await stack.setPaymasterDeposit(stack.initialDeposit);

    await expect.poll(() => stack.counter.calls(), { timeout: 15000 }).toBe(1n);
    const logs = await stack.provider.getLogs({
      address: domain.entryPoint,
      fromBlock,
      topics: [operationTopic, hash],
    });
    expect(logs).toHaveLength(1);
    expect(entryPointV07Interface.parseLog(logs[0])?.args.success).toBe(true);
    expect(await stack.entry.getNonce(operation.sender, 0)).toBe(1n);
    expect(stack.methods.eth_sendRawTransaction).toBe(broadcastsBefore + 1);
  } finally {
    await stack.close();
  }
});

it('audits a full paymaster withdrawal and refill in the same block', async () => {
  const stack = await evmStack(1, 7, 2, 'manual', { resilience: true });
  try {
    const funder = await stack.provider.getSigner(0);
    const address = await funder.getAddress();
    await stack.provider.send('evm_setIntervalMining', [0]);
    const pendingNonce = async () =>
      BigInt(
        await stack.provider.send('eth_getTransactionCount', [
          address,
          'pending',
        ]),
      );
    const before = await pendingNonce();
    const drain = stack.drainPaymasterDeposit();
    void drain.catch(() => undefined);
    await expect.poll(pendingNonce, { timeout: 5000 }).toBe(before + 1n);

    const paymaster = new Contract(
      stack.paymasterAddress,
      ['function deposit() payable'],
      funder,
    );
    const refill = await paymaster.deposit({ value: 1000000n });
    await stack.provider.send('evm_mine', []);
    const withdrawal = await drain;
    const receipt = await refill.wait();
    expect(receipt?.blockNumber).toBe(withdrawal.blockNumber);
    expect(receipt?.index).toBeGreaterThan(withdrawal.transactionIndex);
    expect(
      await stack.entry.balanceOf(stack.paymasterAddress, {
        blockTag: withdrawal.blockNumber,
      }),
    ).toBe(1000000n);

    const { withdrawnWei, positions } = await auditPaymasterWithdrawals(
      stack.provider,
      stack.acceptance.entryPoint.address,
      stack.paymasterAddress,
      [withdrawal],
      withdrawal.blockNumber,
      withdrawal.blockNumber,
    );
    const { paymasterRefills, paymasterRefillPositions } =
      await auditFundingTransfers(
        stack.provider,
        address,
        [{ hash: refill.hash, purpose: 'paymaster-deposit-refill' }],
        new Set(),
        stack.paymasterAddress,
        withdrawal.blockNumber,
        withdrawal.blockNumber,
      );
    expect(withdrawnWei).toBe(stack.initialDeposit);
    expect(paymasterRefills).toBe(1000000n);
    expect(verifyPaymasterRefills(positions, paymasterRefillPositions)).toBe(1);
    expect(() => verifyPaymasterRefills(positions, positions)).toThrow(
      'Depleted paymaster must be refilled before the next fault',
    );
  } finally {
    await stack.close();
  }
});

it('refuses an executor upgrade before legacy nonce consumption is finalized', async () => {
  const stack = await evmStack(2, 7, 2, 'manual', {
    executorCount: 2,
    initialExecutorCount: 1,
  });
  const { rpc, submit, bundler } = nonceFixture(stack);
  try {
    await submit(0, 0, 2);
    await expect(rpc(bundler, 'debug_bundler_sendBundleNow', [])).resolves.toBe(
      'ok',
    );
    await expect.poll(() => stack.counter.calls(), { timeout: 10000 }).toBe(1n);
    await expect
      .poll(() => stack.processingOperations(), { timeout: 10000 })
      .toBe(0);
    expect(
      await stack.provider.getTransactionCount(
        stack.executor.address,
        'finalized',
      ),
    ).toBe(0);
    await stack.restartBundler('TERM', {
      executorCount: 2,
      expectFailure: true,
    });
    await stack.provider.send('anvil_mine', ['0x80']);
    await expect
      .poll(() =>
        stack.provider.getTransactionCount(stack.executor.address, 'finalized'),
      )
      .toBe(1);
    await stack.restartBundler('TERM', { executorCount: 2 });
    await submit(1, 0, 3);
    await expect(rpc(bundler, 'debug_bundler_sendBundleNow', [])).resolves.toBe(
      'ok',
    );
    await expect.poll(() => stack.counter.calls(), { timeout: 10000 }).toBe(2n);
  } finally {
    await stack.close();
  }
});

it('keeps a bundle queued when an executor cannot afford the raw transaction', async () => {
  const stack = await evmStack(2, 7, 2, 'manual', { executorCount: 2 });
  const { rpc, submit, bundler } = nonceFixture(stack);
  try {
    for (const executor of stack.executors)
      await stack.provider.send('anvil_setBalance', [executor.address, '0x0']);
    await stack.provider.send('evm_mine', []);
    await submit(0, 0, 2);
    const before = stack.methods.eth_sendRawTransaction ?? 0;
    await expect(
      rpc(bundler, 'debug_bundler_sendBundleNow', []),
    ).rejects.toBeInstanceOf(SoakFixtureError);
    expect((stack.methods.eth_sendRawTransaction ?? 0) - before).toBe(0);
    expect(await stack.processingOperations()).toBe(0);
    await stack.provider.send('anvil_setBalance', [
      stack.executors[1].address,
      toQuantity(10n ** 18n),
    ]);
    await stack.provider.send('evm_mine', []);
    await expect
      .poll(
        () => rpc(bundler, 'debug_bundler_sendBundleNow', []).catch(() => null),
        { timeout: 10000 },
      )
      .toBe('ok');
    await expect.poll(() => stack.counter.calls(), { timeout: 10000 }).toBe(1n);
    expect(stack.methods.eth_sendRawTransaction - before).toBe(1);
  } finally {
    await stack.close();
  }
});
