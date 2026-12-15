import { Transaction, keccak256 } from 'ethers';
import { expect, it, vi } from 'vitest';
import { evmStack, type EvmStack } from '../soak/evm-stack.js';
import { evmSoakFixture } from '../soak/fixture.js';
import { runtimeApplicationId } from '../../src/runtime-configuration/service.js';
import { entryPointV07Interface } from '../../src/sponsorship/receipts.js';
import { recordCount } from '../../src/onboarding/records.js';
import { setTimeout as delay } from 'node:timers/promises';
import { workloadFor } from '../soak/workloads.mjs';

async function submitBatch(
  f: Awaited<ReturnType<typeof evmSoakFixture>>,
  stack: EvmStack,
  ordinal: number,
  accountId: string,
) {
  await f.stableCalls.request(
    f.f.context.principal,
    accountId,
    'wallet_sendCalls',
    [
      {
        id: 'soak-7-' + ordinal,
        version: '2.0.0',
        atomicRequired: true,
        capabilities: { applicationAction: f.f.input.application_action },
        chainId: f.f.config.acceptance.domain.chainId,
        calls: [
          {
            ...f.f.input.calls[0],
            value: '0x2',
            data: stack.counter.interface.encodeFunctionData('work', [
              ordinal + 1,
            ]),
          },
        ],
      },
    ],
  );
}

it('provisions a usable Safe through RPC failover on two-second blocks', async () => {
  const stack = await evmStack(1, 7, 2, 'auto', {
    launcher: 2,
    walletLimit: 2,
    resilience: true,
  });
  let fixture: Awaited<ReturnType<typeof evmSoakFixture>> | undefined;
  try {
    const f = (fixture = await evmSoakFixture(
      { wallets: 1, seed: 7, durationSeconds: 120, history: 0, faults: false },
      stack,
    ));
    if (f.ports.kind !== 'installed')
      throw Error('Expected installed launcher fixture');
    expect(stack.acceptance.rpcUrls.length).toBe(2);
    const grant = await f.f.requestFixtureWallet('rpc-failover');
    const factory = stack.provisioning?.factory.address.toLowerCase();
    if (!factory) throw Error('Expected fixture Safe factory');
    const writes: { endpoint: string; hash: string; nonce: number }[] = [];
    const respond = f.rpc.respond.bind(f.rpc);
    const intercepted = vi
      .spyOn(f.rpc, 'respond')
      .mockImplementation(async (endpoint, body, authorization) => {
        const raw = body.params[0];
        if (
          body.method === 'eth_sendRawTransaction' &&
          typeof raw === 'string'
        ) {
          const transaction = Transaction.from(raw);
          if (transaction.to?.toLowerCase() === factory) {
            writes.push({
              endpoint,
              hash: keccak256(raw),
              nonce: transaction.nonce,
            });
            if (writes.length === 1)
              return {
                statusCode: 429,
                headers: { 'retry-after': '1' },
                body: '',
              };
          }
        }
        return respond(endpoint, body, authorization);
      });
    const wallet = await f.ports.runtime
      .provision(f.f.context, grant.account_id!)
      .finally(() => intercepted.mockRestore());
    expect(writes.length).toBe(2);
    expect(new Set(writes.map(({ endpoint }) => endpoint)).size).toBe(2);
    expect(new Set(writes.map(({ hash }) => hash)).size).toBe(1);
    expect(new Set(writes.map(({ nonce }) => nonce)).size).toBe(1);
    expect(
      (await stack.provider.getTransactionReceipt(writes[0].hash))?.status,
    ).toBe(1);
    await stack.fundWallet(wallet.address);
    await submitBatch(f, stack, 41, wallet.account_id);
    await expect
      .poll(
        async () => (await f.record(41)).execution?.observation.receipt?.status,
        { timeout: 15000 },
      )
      .toBe('0x1');
  } finally {
    try {
      await fixture?.close();
    } finally {
      await stack.close();
    }
  }
});

it('funds and executes through the second executor published to the real launcher', async () => {
  const stack = await evmStack(2, 7, 2, 'auto', { launcher: 2 });
  let fixture: Awaited<ReturnType<typeof evmSoakFixture>> | undefined;
  try {
    const f = (fixture = await evmSoakFixture(
      {
        wallets: 2,
        seed: 7,
        durationSeconds: 120,
        history: 0,
        faults: false,
      },
      stack,
    ));
    const { principal } = f.f.context;
    const applicationId = runtimeApplicationId(
      principal.issuer,
      principal.clientId,
    );
    const infrastructure = () =>
      f.f.db.onboardingStore.read!((state) => {
        const record =
          state.deploymentBindings?.['service-v1']?.runtimeConfiguration
            ?.safeWalletInfrastructure?.[applicationId];
        return record?.additionalExecutor?.published
          ? {
              secondary: record.additionalExecutor.address,
              fundingAddress: record.fundingAddress,
            }
          : undefined;
      });
    const retained = await infrastructure();
    const secondary = retained?.secondary;
    expect(typeof secondary).toBe('string');
    expect(await stack.provider.getBalance(secondary!)).toBe(10n ** 17n);
    await stack.provider.send('anvil_setBalance', [
      stack.executor.address,
      '0x0',
    ]);
    await stack.provider.send('anvil_setBalance', [
      retained!.fundingAddress,
      '0x0',
    ]);
    await stack.provider.send('evm_mine', []);
    await f.restart();
    expect((await infrastructure())?.secondary === secondary).toBe(true);
    if (f.ports.kind !== 'installed')
      throw Error('Expected installed launcher fixture');
    const runtime = f.ports.runtime;
    await expect
      .poll(
        async () =>
          (await runtime.read(f.f.operatorContext.principal, applicationId))
            .execution_funding.status,
        { timeout: 10000 },
      )
      .toBe('needs-funding');

    const depositBefore = (await stack.entry.balanceOf(
      stack.paymasterAddress,
    )) as bigint;
    const fromBlock = await stack.provider.getBlockNumber();
    const topic =
      entryPointV07Interface.getEvent('UserOperationEvent')!.topicHash;
    const included = () =>
      stack.provider.getLogs({
        address: stack.acceptance.entryPoint.address,
        fromBlock,
        topics: [topic],
      });
    async function send(ordinal: number, index: number) {
      await submitBatch(
        f,
        stack,
        ordinal,
        f.f.config.basePolicy.accounts[index].accountId,
      );
      const progress = async () => {
        const record = await f.record(ordinal);
        return {
          included: !!record.execution?.observation.receipt,
          stage: record.batch?.stage,
          error: record.batch?.lastFailure?.code,
          origin: record.batch?.lastFailure?.origin,
        };
      };
      try {
        await expect
          .poll(progress, { timeout: 30000 })
          .toMatchObject({ included: true });
      } catch {
        throw Error(
          JSON.stringify({
            progress: await progress(),
            launcher: stack.launcherResponses,
            chain: stack.methods,
            rpc: f.rpc.responseErrors,
          }),
        );
      }
    }
    await send(41, 0);
    const [first] = await included();
    const receipt = await stack.provider.getTransactionReceipt(
      first.transactionHash,
    );
    expect(receipt?.from.toLowerCase() === secondary!.toLowerCase()).toBe(true);
    await send(42, 1);

    const logs = await included();
    expect(logs.length).toBe(2);
    expect(await stack.counter.calls()).toBe(2n);
    expect(
      await stack.provider.getBalance(await stack.counter.getAddress()),
    ).toBe(4n);
    const actualGasCost = logs.reduce(
      (sum, log) =>
        sum + BigInt(entryPointV07Interface.parseLog(log)!.args.actualGasCost),
      0n,
    );
    expect(actualGasCost).toBeGreaterThan(0n);
    expect(
      (depositBefore -
        (await stack.entry.balanceOf(stack.paymasterAddress))) as bigint,
    ).toBe(actualGasCost);
  } finally {
    try {
      await fixture?.close();
    } finally {
      await stack.close();
    }
  }
});

it('recovers an accepted operation after the launcher stops before broadcast', async () => {
  const stack = await evmStack(1, 7, 2, 'auto', { launcher: 2 });
  let fixture: Awaited<ReturnType<typeof evmSoakFixture>> | undefined;
  try {
    const f = (fixture = await evmSoakFixture(
      { wallets: 1, seed: 7, durationSeconds: 120, history: 0, faults: false },
      stack,
    ));
    const accountId = f.f.grant.account_id!;
    await stack.provider.send('evm_setIntervalMining', [0]);
    const fromBlock = await stack.provider.getBlockNumber();
    const depositBefore = (await stack.entry.balanceOf(
      stack.paymasterAddress,
    )) as bigint;
    const held = stack.holdNextBundleBroadcast();
    try {
      f.rpc.loseNextBundlerAcknowledgement();
      await submitBatch(f, stack, 41, accountId);
      await expect
        .poll(async () => (await f.record(41)).execution?.dispatch?.state, {
          timeout: 15000,
        })
        .toBe('unknown');
      await held.observed();
      for (const address of stack.executorAddresses()) {
        const [pending, latest] = await Promise.all([
          stack.provider.getTransactionCount(address, 'pending'),
          stack.provider.getTransactionCount(address, 'latest'),
        ]);
        expect(pending).toBe(latest);
      }
      await f.stopExecution();
      await stack.restartBundler();
    } finally {
      held.release();
    }
    await f.restart();
    await submitBatch(f, stack, 42, accountId);
    expect((await f.record(42)).batch?.stage).toBe('queued');
    expect(f.rpc.methods['bundler:eth_sendUserOperation']).toBe(1);
    await stack.provider.send('evm_setIntervalMining', [2]);
    await expect
      .poll(
        async () => {
          const records = await Promise.all([f.record(41), f.record(42)]);
          return records.map(
            ({ execution }) => !!execution?.observation.receipt,
          );
        },
        { timeout: 55000 },
      )
      .toEqual([true, true]);
    const logs = await stack.provider.getLogs({
      address: stack.acceptance.entryPoint.address,
      fromBlock,
      topics: [
        entryPointV07Interface.getEvent('UserOperationEvent')!.topicHash,
      ],
    });
    const events = logs.map((log) => entryPointV07Interface.parseLog(log)!);
    expect(events.map(({ args }) => [args.nonce, args.success])).toEqual([
      [0n, true],
      [1n, true],
    ]);
    expect(f.rpc.methods['bundler:eth_sendUserOperation']).toBe(2);
    expect(f.rpc.faults['lost-bundler-acknowledgement']).toBe(1);
    expect(f.rpc.faults['provider-restart']).toBe(1);
    expect(f.signingAttempts.size).toBe(2);
    expect(f.errors).toEqual([]);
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

it('provisions and executes new Safes alongside paced traffic at Base Denim cadence', async () => {
  const initialWallets = 16;
  const addedWallets = 4;
  const stack = await evmStack(initialWallets, 7, 0.2, 'auto', {
    launcher: 2,
    walletLimit: initialWallets + addedWallets,
  });
  let fixture: Awaited<ReturnType<typeof evmSoakFixture>> | undefined;
  try {
    const f = (fixture = await evmSoakFixture(
      {
        wallets: initialWallets,
        seed: 7,
        durationSeconds: 120,
        history: 5000,
        faults: false,
      },
      stack,
    ));
    if (f.ports.kind !== 'installed')
      throw Error('Expected installed growth fixture');
    const runtime = f.ports.runtime;
    const { issuer, clientId } = f.f.context.principal;
    const applicationId = runtimeApplicationId(issuer, clientId);
    const countWallets = () =>
      f.f.db.onboardingStore.read!((state) =>
        recordCount(
          state,
          'safeWalletAccounts',
          'applicationId',
          applicationId,
        ),
      );
    expect(await countWallets()).toBe(initialWallets);
    const ordinals = Array.from(
      { length: 40 },
      (_, index) => 200 + index,
    ).filter(
      (ordinal) =>
        !['revert', 'preflight-revert'].includes(workloadFor(ordinal, 7)),
    );
    const hot = ordinals.slice(0, 20);
    const cold = ordinals.slice(20, 20 + addedWallets);
    const accountId = f.f.grant.account_id!;
    const fromBlock = await stack.provider.getBlockNumber();
    const fromTime = performance.now();
    const depositBefore = (await stack.entry.balanceOf(
      stack.paymasterAddress,
    )) as bigint;
    const newSenders: string[] = [];
    const pace = async () => {
      for (const ordinal of hot) {
        await submitBatch(f, stack, ordinal, accountId);
        await delay(1500);
      }
    };
    const grow = async () => {
      for (const [index, ordinal] of cold.entries()) {
        await delay(4000);
        const grant = await f.f.requestFixtureWallet('growth-' + index);
        const wallet = await runtime.provision(f.f.context, grant.account_id!);
        await stack.fundWallet(wallet.address);
        newSenders.push(wallet.address.toLowerCase());
        expect(await countWallets()).toBe(initialWallets + index + 1);
        await submitBatch(f, stack, ordinal, wallet.account_id);
      }
      return stack.provider.getBlockNumber();
    };
    const [paced, grown] = await Promise.allSettled([pace(), grow()]);
    if (paced.status === 'rejected') throw paced.reason;
    if (grown.status === 'rejected') throw grown.reason;
    const throughBlock = await stack.provider.getBlockNumber();
    const elapsedSeconds = (performance.now() - fromTime) / 1000;
    expect((throughBlock - fromBlock) / elapsedSeconds).toBeGreaterThan(3);
    const recentBlocks = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        stack.provider.getBlock(throughBlock - index),
      ),
    );
    expect(recentBlocks.every((block) => block !== null)).toBe(true);
    expect(
      new Set(recentBlocks.map((block) => block?.timestamp)).size,
    ).toBeLessThan(5);
    await expect
      .poll(
        async () => {
          const records = await Promise.all(
            [...hot, ...cold].map((n) => f.record(n)),
          );
          return records.filter(
            ({ execution }) => !!execution?.observation.receipt,
          ).length;
        },
        { timeout: 30000 },
      )
      .toBe(hot.length + cold.length);
    const logs = await stack.provider.getLogs({
      address: stack.acceptance.entryPoint.address,
      fromBlock,
      topics: [
        entryPointV07Interface.getEvent('UserOperationEvent')!.topicHash,
      ],
    });
    const events = logs.map((log) => ({
      block: log.blockNumber,
      args: entryPointV07Interface.parseLog(log)!.args,
    }));
    const hotSender = stack.accounts[0].address.toLowerCase();
    const hotEvents = events.filter(
      ({ args }) => String(args.sender).toLowerCase() === hotSender,
    );
    expect(hotEvents.map(({ args }) => args.nonce)).toEqual(
      hot.map((_, index) => BigInt(index)),
    );
    expect(
      hotEvents.some(({ block }) => block > fromBlock && block <= grown.value),
    ).toBe(true);
    expect(new Set(newSenders).size).toBe(addedWallets);
    for (const sender of newSenders) {
      const included = events.filter(
        ({ args }) => String(args.sender).toLowerCase() === sender,
      );
      expect(included.map(({ args }) => args.nonce)).toEqual([0n]);
    }
    expect(events.length).toBe(hot.length + cold.length);
    expect(events.every(({ args }) => args.success === true)).toBe(true);
    expect(f.rpc.methods['bundler:eth_sendUserOperation']).toBe(events.length);
    expect(f.errors).toEqual([]);
    expect(await stack.counter.calls()).toBe(BigInt(events.length));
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
