import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Wallet, Interface, toQuantity } from 'ethers';
import { afterEach, expect, it, vi } from 'vitest';
import { fixture } from './helpers/safe-4337.js';
import { canonicalHash } from '../src/domain/canonical.js';
import { getRecord, matchingRecords } from '../src/onboarding/records.js';
import { StorageConnection } from '../src/storage/connection.js';
import { WalletCallsService } from '../src/wallet-calls/service.js';
import { PreparationWorkPool } from '../src/sponsorship/work-pool.js';
import {
  UserOperationExecutionCoordinator,
  UserOperationWalletCallsDriver,
  packedUserOperation,
  signedUserOperationHash,
  userOperationExecutionBinding,
  type SignedUserOperationV07,
} from '../src/sponsorship/index.js';
import { entryPointV07Interface as ep } from '../src/sponsorship/receipts.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const bundler = {
  profile: 'safe4337-bundler-v07' as const,
  url: 'https://bundler.example.test/rpc',
  maxLogRange: 100,
};
const nonceAbi = new Interface([
  'function getNonce(address,uint192) view returns(uint256)',
]);

it.each([1, 40])(
  'measures forty retained operations across %i wallet lanes with independent inclusion and a lost acknowledgement',
  async (wallets) => {
    const f = await fixture((config) => {
      config.submissionBinding = userOperationExecutionBinding(bundler);
      config.basePolicy.lifetimeOperations = '100';
      config.sponsors[0].lifetimeBudgetWei = '1000000000';
      for (let i = 1; i < wallets; i++)
        config.basePolicy.accounts.push({
          ...config.basePolicy.accounts[0],
          accountId: randomUUID(),
          address: Wallet.createRandom().address,
        });
    });
    (f.context.principal.scopes as string[]).push(
      'wallet:execute',
      'wallet:execute:read',
    );
    await f.db.onboardingStore.transaction((state) => {
      const account = state.accounts[f.grant.account_id!],
        grant = state.grants[f.grant.grant_id!],
        request = state.requests[grant.requestId],
        wallet = state.safeWalletAccounts![account.id];
      for (const binding of f.config.basePolicy.accounts.slice(1)) {
        const requestId = randomUUID(),
          grantId = randomUUID(),
          id = binding.accountId;
        state.accounts[id] = { ...account, id };
        state.requests[requestId] = {
          ...request,
          id: requestId,
          accountId: id,
          grantId,
        };
        state.grants[grantId] = {
          ...grant,
          id: grantId,
          accountId: id,
          requestId,
        };
        state.safeWalletAccounts![id] = {
          ...wallet,
          accountId: id,
          binding,
          signer: { ...wallet.signer, accountId: id },
        };
      }
      for (let i = 0; i < 5000; i++) {
        const id = 'retained-' + i;
        (state.userOperationBatches ??= {})[id] = {
          id,
          stage: 'complete',
          sequence: i,
          configurationHash: 'historical-configuration',
          metadata: { sender: f.config.basePolicy.accounts[0].address },
        } as never;
        (state.userOperationExecutions ??= {})[id] = {
          operationId: id,
          observation: { state: 'finalized' },
        } as never;
      }
    });
    let head = 100n,
      rpcReads = 0,
      sends = 0,
      lost = false;
    const nonces = new Map<string, bigint>();
    const operations = new Map<
      string,
      {
        operation: SignedUserOperationV07;
        transactionHash: string;
        height?: bigint;
      }
    >();
    const hash = (value: unknown) => '0x' + canonicalHash(value);
    f.state.mutate = (method, result, params) => {
      if (method === 'eth_getBlockByNumber' && params[0] !== '0x0') {
        const height =
          params[0] === 'latest' ? head : BigInt(String(params[0]));
        return {
          number: toQuantity(height),
          hash: hash(['block', height.toString()]),
        };
      }
      if (
        method === 'eth_call' &&
        (params[0] as { data: string }).data.startsWith(
          nonceAbi.getFunction('getNonce')!.selector,
        )
      ) {
        const [sender] = nonceAbi.decodeFunctionData(
          'getNonce',
          (params[0] as { data: string }).data,
        );
        return nonceAbi.encodeFunctionResult('getNonce', [
          nonces.get(String(sender).toLowerCase()) ?? 0n,
        ]);
      }
      return result;
    };
    const beneficiary = Wallet.createRandom().address;
    const evidence = (
      entry: NonNullable<ReturnType<typeof operations.get>>,
    ) => {
      const op = entry.operation,
        operationHash = signedUserOperationHash(op, f.config.acceptance.domain);
      const common = {
        transactionHash: entry.transactionHash,
        blockHash: hash(['block', entry.height!.toString()]),
        blockNumber: toQuantity(entry.height!),
        removed: false,
      };
      const logs = [
        ep.encodeEventLog(ep.getEvent('BeforeExecution')!, []),
        ep.encodeEventLog(ep.getEvent('UserOperationEvent')!, [
          operationHash,
          op.sender,
          op.paymaster,
          op.nonce,
          true,
          1000,
          100,
        ]),
      ].map((log, index) => ({
        ...log,
        ...common,
        address: f.config.acceptance.entryPoint.address,
        logIndex: toQuantity(index),
      }));
      return {
        logs,
        receipt: {
          ...common,
          to: f.config.acceptance.entryPoint.address,
          from: beneficiary,
          status: '0x1',
          gasUsed: '0xff',
          logs,
        },
        transaction: {
          ...common,
          hash: entry.transactionHash,
          to: f.config.acceptance.entryPoint.address,
          from: beneficiary,
          chainId: f.config.acceptance.domain.chainId,
          value: '0x0',
          input: ep.encodeFunctionData('handleOps', [
            [packedUserOperation(op)],
            beneficiary,
          ]),
        },
      };
    };
    const transport = (async (url, init) => {
      const body = JSON.parse(String(init?.body)),
        { method, params } = body;
      let result: unknown;
      if (String(url) === bundler.url) {
        if (method === 'eth_chainId')
          result = f.config.acceptance.domain.chainId;
        else if (method === 'eth_supportedEntryPoints')
          result = [f.config.acceptance.entryPoint.address];
        else if (method === 'eth_getUserOperationReceipt') result = null;
        else if (method === 'eth_sendUserOperation') {
          const operation = params[0] as SignedUserOperationV07;
          const id = signedUserOperationHash(
            operation,
            f.config.acceptance.domain,
          );
          expect(operations.has(id)).toBe(false);
          operations.set(id, {
            operation,
            transactionHash: hash(['transaction', id]),
          });
          sends++;
          if (!lost) {
            lost = true;
            throw Error('Offline acknowledgement lost');
          }
          result = id;
        } else throw Error('Unexpected fixture bundler method');
      } else {
        rpcReads++;
        if (method === 'eth_getBlockByNumber' && params[0] !== '0x0') {
          const height =
            params[0] === 'latest'
              ? head
              : ['safe', 'finalized'].includes(params[0])
                ? 0n
                : BigInt(params[0]);
          result = {
            number: toQuantity(height),
            hash:
              height === 0n
                ? f.config.acceptance.genesisHash
                : hash(['block', height.toString()]),
          };
        } else if (
          method === 'eth_call' &&
          params[0].data.startsWith(nonceAbi.getFunction('getNonce')!.selector)
        ) {
          const [sender] = nonceAbi.decodeFunctionData(
            'getNonce',
            params[0].data,
          );
          result = nonceAbi.encodeFunctionResult('getNonce', [
            nonces.get(String(sender).toLowerCase()) ?? 0n,
          ]);
        } else if (method === 'eth_getLogs') {
          const entry = operations.get(params[0].topics[1]);
          result =
            entry?.height !== undefined &&
            entry.height >= BigInt(params[0].fromBlock) &&
            entry.height <= BigInt(params[0].toBlock)
              ? evidence(entry).logs.slice(1)
              : [];
        } else if (
          ['eth_getTransactionReceipt', 'eth_getTransactionByHash'].includes(
            method,
          )
        ) {
          const entry = [...operations.values()].find(
            (value) => value.transactionHash === params[0],
          );
          result =
            entry?.height === undefined
              ? null
              : method === 'eth_getTransactionReceipt'
                ? evidence(entry).receipt
                : evidence(entry).transaction;
        } else return f.request(url, init);
      }
      return Response.json({ jsonrpc: '2.0', id: body.id, result });
    }) as typeof fetch;
    const pool = new PreparationWorkPool(10, 100);
    let maximumPreparing = 0;
    const compose = () => {
      const execution = new UserOperationExecutionCoordinator(
        f.actions,
        f.db,
        f.service,
        bundler,
        async () => 'Bearer offline',
        transport,
      );
      const driver = new UserOperationWalletCallsDriver(
        f.actions,
        f.db,
        execution,
        {
          gas: f.operation,
          pollIntervalSeconds: 1,
          maxConcurrentAccounts: 10,
        },
        undefined,
        (work) =>
          pool.tryRun(async () => {
            maximumPreparing = Math.max(maximumPreparing, pool.status.active);
            await work();
          }),
      );
      return { driver, calls: new WalletCallsService(f.actions, driver) };
    };
    let ports = compose();
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      const binding = f.config.basePolicy.accounts[i % wallets];
      const id = 'pattern-' + i;
      await ports.calls.request(
        f.context.principal,
        binding.accountId,
        'wallet_sendCalls',
        [
          {
            id,
            version: '2.0.0',
            atomicRequired: true,
            chainId: f.config.acceptance.domain.chainId,
            capabilities: { applicationAction: f.input.application_action },
            calls: f.input.calls.map((call) => ({
              ...call,
              value: toQuantity(call.value),
            })),
          },
        ],
      );
      ids.push(
        await f.db.onboardingStore.read!(
          (state) =>
            matchingRecords(state, 'userOperationBatches', 'metadata.id', id)[0]
              .id,
        ),
      );
    }
    const read = StorageConnection.prototype.all;
    let maximumRows = 0;
    vi.spyOn(StorageConnection.prototype, 'all').mockImplementation(function (
      this: StorageConnection,
      sql,
      ...args
    ) {
      const rows = read.call(this, sql, ...args);
      maximumRows = Math.max(maximumRows, rows.length);
      return rows;
    });
    const stages = () =>
      f.db.onboardingStore.read!((state) =>
        ids.map((id) => getRecord(state, 'userOperationBatches', id).stage),
      );
    const start = performance.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date());
    let passes = 0;
    for (; passes < 200; passes++) {
      await ports.driver.runOnce(undefined, false);
      if (passes === 0) {
        expect(sends).toBeGreaterThanOrEqual(1);
        expect(sends).toBeLessThanOrEqual(wallets === 1 ? 1 : 10);
        const dispatched = await f.db.onboardingStore.read!((state) =>
          ids
            .map((id) => getRecord(state, 'userOperationBatches', id))
            .flatMap((batch) =>
              batch.operationId
                ? [
                    getRecord(
                      state,
                      'userOperationExecutions',
                      batch.operationId,
                    )?.dispatch?.state,
                  ]
                : [],
            ),
        );
        expect(dispatched.filter((state) => state === 'unknown')).toHaveLength(
          1,
        );
      }
      if ((await stages()).every((stage) => stage === 'included')) break;
      head++;
      vi.setSystemTime(Date.now() + 1000);
      for (const entry of operations.values())
        if (entry.height === undefined) {
          entry.height = head;
          nonces.set(
            entry.operation.sender.toLowerCase(),
            BigInt(entry.operation.nonce) + 1n,
          );
        }
      if (passes === 1) {
        await f.restart();
        ports = compose();
      }
    }
    expect(await stages()).toEqual(Array(40).fill('included'));
    expect(sends).toBe(40);
    expect(f.state.signs).toBe(40);
    expect(pool.status.active).toBe(0);
    expect(maximumPreparing).toBe(wallets === 1 ? 1 : 10);
    expect(maximumRows).toBeLessThanOrEqual(101);
    if (wallets === 1) {
      expect(
        [...operations.values()].map((value) => BigInt(value.operation.nonce)),
      ).toEqual(Array.from({ length: 40 }, (_, i) => BigInt(i)));
      expect(passes).toBeGreaterThanOrEqual(79);
    } else expect(passes).toBeLessThan(79);
    console.info(
      JSON.stringify({
        experiment: 'offline-execution-pattern',
        wallets,
        operations: sends,
        schedulerPasses: passes + 1,
        maximumPreparing,
        rpcReads,
        elapsedMilliseconds: Math.round(performance.now() - start),
        historicalBatches: 5000,
        historicalExecutions: 5000,
        maximumReadRows: maximumRows,
      }),
    );
  },
  120000,
);
