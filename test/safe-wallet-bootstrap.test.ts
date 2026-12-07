import { atomicOrderFixture } from './helpers/atomic-input-fee.js';
import { reviewAtomicInputFeeOrder } from '../src/orders/atomic-input-fee.js';
import { atomicInputFeeFillerInterface } from '../src/orders/atomic-input-fee-chain.js';
import { currentRuntimePolicy } from '../src/runtime-configuration/authority.js';
import { fingerprint } from '../src/onboarding/policy.js';
import { getRecord, removeRecord } from '../src/onboarding/records.js';
import { Safe4337Verifier } from '../src/sponsorship/verifier.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Transaction, Wallet, keccak256, toQuantity } from 'ethers';
import { expect, it, vi, afterEach } from 'vitest';
import { fixture } from './helpers/safe-4337.js';
import { SafeWalletRuntime } from '../src/sponsorship/safe-wallet.js';
import { ApplicationCredentialCipher } from '../src/runtime-configuration/credentials.js';
import { runtimeApplicationId } from '../src/runtime-configuration/service.js';
import { applicationGasBudgetId } from '../src/sponsorship/budget.js';
import type { ProviderConfiguration } from '../src/deployment/config.js';
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
async function bootstrap(
  maximum: string,
  invisibleBlocks = 0,
  observationErrors = 0,
  receiptStatus = '0x1',
  acknowledge = false,
  pendingLookup = false,
  fundingBalance = '0xde0b6b3a7640000',
) {
  const f = await fixture();
  const applicationId = runtimeApplicationId(
    f.context.principal.issuer,
    f.context.principal.clientId,
  );
  const genesis = '0x' + '12'.repeat(32),
    code = '0x6001600055';
  await f.db.onboardingStore.transaction((s) => {
    const r = s.deploymentBindings!['service-v1'].runtimeConfiguration!;
    (r.obligations ??= { records: {}, receipts: {} }).records[
      applicationId + ':services'
    ] = {
      application_id: applicationId,
      kind: 'services',
      revision: '1',
      value: [],
      submitted_at: new Date().toISOString(),
      decision: 'accepted',
      decision_revision: '1',
    };
    (r.obligations ??= { records: {}, receipts: {} }).records[
      applicationId + ':sponsorship'
    ] = {
      application_id: applicationId,
      kind: 'sponsorship',
      revision: '1',
      decision: 'accepted',
      decision_revision: '1',
      submitted_at: new Date().toISOString(),
      value: {
        chain_id: 'eip155:84532',
        funding_agreement: 'offline-bootstrap',
        maximum_gas_budget_wei: maximum,
        account_model: 'provider-controlled-user-safe',
        maximum_execution_accounts: 10,
        asset_model: 'individual-user-wallets',
        gas_limits: {
          gas_limit: '500000',
          max_fee_per_gas: '100',
          max_priority_fee_per_gas: '10',
          l1_fee_reserve_wei: '10',
        },
      },
    };
  });
  f.runtime.rpcEndpoints = async (_id, kind) =>
    kind === 'rpc-observation' ? [] : ['https://rpc.example.test'];
  f.runtime.withRpc = async (_id, work) => work(['https://rpc.example.test']);
  const config = JSON.parse(
    await readFile(
      new URL('../docs/provider.config.safe.example.json', import.meta.url),
      'utf8',
    ),
  ) as ProviderConfiguration;
  config.network = 'base-sepolia';
  config.policy = f.onboarding.policy;
  config.activation.enabled = true;
  config.executionScheduling = { bundlerExecutors: 1 };
  config.safeWallet = {
    profile: 'safe-only-4337-v1',
    genesisHash: genesis,
    entryPoint: {
      address: Wallet.createRandom().address,
      codeHash: keccak256(code),
    },
    module: {
      address: Wallet.createRandom().address,
      codeHash: keccak256(code),
    },
    bundlerAuthorization: { env: 'OFFLINE_BUNDLER' },
    runtimeDirectory: '.provider-data/bundler',
    maximumSetupCostWei: '10000000000',
    executorBalanceWei: '10',
    paymasterDepositWei: '10',
  };
  const submitted: Transaction[] = [];
  const balances = new Map<string, bigint>();
  let broadcasts = 0,
    included = false;
  let dispatched!: () => void;
  const didDispatch = new Promise<void>((r) => {
    dispatched = r;
  });
  const request = (async (_url, init) => {
    const b = JSON.parse(String(init?.body));
    let result: unknown;
    switch (b.method) {
      case 'eth_chainId':
        result = '0x14a34';
        break;
      case 'eth_getBlockByNumber':
        if (included && b.params[0] !== '0x0' && observationErrors > 0) {
          observationErrors--;
          return Response.json({
            jsonrpc: '2.0',
            id: b.id,
            error: { code: -32603, message: 'Offline observation failure' },
          });
        }
        if (included && b.params[0] !== '0x0' && invisibleBlocks > 0) {
          invisibleBlocks--;
          result = null;
          break;
        }
        result = {
          hash: b.params[0] === '0x0' ? genesis : '0x' + '34'.repeat(32),
          number: '0x1',
        };
        break;
      case 'eth_call':
        result = '0x' + 100n.toString(16).padStart(64, '0');
        break;
      case 'eth_getCode':
        result = code;
        break;
      case 'eth_feeHistory':
        result = {
          baseFeePerGas: Array(6).fill('0xa'),
          reward: Array(5).fill(['0x1']),
        };
        break;
      case 'eth_estimateGas':
        result = '0x186a0';
        break;
      case 'eth_getBalance':
        if (balances.size) {
          const address = String(b.params[0]).toLowerCase();
          const transfers = included
            ? submitted.filter(
                (transaction) => transaction.to?.toLowerCase() === address,
              )
            : [];
          result = toQuantity(
            transfers.reduce(
              (balance, transaction) => balance + transaction.value,
              balances.get(address) ?? 0n,
            ),
          );
        } else result = fundingBalance;
        break;
      case 'eth_getTransactionCount':
        result = '0x0';
        break;
      case 'eth_getTransactionReceipt':
        result = included
          ? {
              status: receiptStatus,
              blockNumber: '0x1',
              blockHash: '0x' + '34'.repeat(32),
            }
          : null;
        break;
      case 'eth_getTransactionByHash': {
        const tx = submitted.find((tx) => tx.hash === b.params[0]);
        result =
          pendingLookup && tx
            ? {
                hash: tx.hash,
                from: tx.from,
                nonce: '0x' + tx.nonce.toString(16),
              }
            : null;
        break;
      }
      case 'eth_sendRawTransaction':
        submitted.push(Transaction.from(b.params[0]));
        broadcasts++;
        dispatched();
        if (acknowledge)
          return Response.json({
            jsonrpc: '2.0',
            id: b.id,
            result: submitted.at(-1)!.hash,
          });
        return Response.json({
          jsonrpc: '2.0',
          id: b.id,
          error: { code: -32603, message: 'Offline lost response' },
        });
      default:
        throw Error('Unexpected offline method');
    }
    return Response.json({ jsonrpc: '2.0', id: b.id, result });
  }) as typeof fetch;
  const createRuntime = (transport: typeof fetch = request) =>
    new SafeWalletRuntime(
      config,
      f.db,
      f.runtime,
      f.onboarding,
      f.actions,
      f.backend,
      new ApplicationCredentialCipher(Buffer.alloc(32, 7).toString('base64')),
      f.directory,
      'offline-bundler-authorization-with-32-characters',
      transport,
    );
  const runtime = createRuntime();
  const stored = () =>
    f.db.onboardingStore.transaction((s) => {
      const infrastructure =
        s.deploymentBindings!['service-v1'].runtimeConfiguration!
          .safeWalletInfrastructure?.[applicationId];
      if (infrastructure)
        return {
          ...infrastructure,
          transactions: getRecord(s, 'safeWalletSetupJournals', applicationId)
            .transactions,
        };
    });
  const budget = () =>
    f.db.budget(
      applicationGasBudgetId(
        f.onboarding.policy.provider.origin,
        f.context.principal.issuer,
        f.context.principal.clientId,
      ),
    );
  return {
    f,
    config,
    runtime,
    createRuntime,
    request,
    applicationId,
    stored,
    budget,
    balances,
    didDispatch,
    submitted,
    get broadcasts() {
      return broadcasts;
    },
    include() {
      included = true;
    },
  };
}
it('funds a retained second executor under the existing setup allowance before publishing it', async () => {
  const t = await bootstrap('10000000', 0, 0, '0x1', true);
  await t.runtime.prepareFundingAddress(t.f.operatorContext, t.applicationId);
  await t.f.db.onboardingStore.transaction((state) => {
    const infrastructure =
      state.deploymentBindings!['service-v1'].runtimeConfiguration!
        .safeWalletInfrastructure![t.applicationId];
    infrastructure.paymaster = {
      address: Wallet.createRandom().address,
      codeHash: t.config.safeWallet!.module.codeHash,
    };
  });
  const legacy = (await t.stored())!;
  t.balances.set(legacy.fundingAddress.toLowerCase(), 1000000000n);
  t.balances.set(legacy.executor.address.toLowerCase(), 20n);
  const publication = async () =>
    JSON.parse(
      await readFile(
        resolve(
          t.f.directory,
          t.config.safeWallet!.runtimeDirectory,
          t.applicationId + '.json',
        ),
        'utf8',
      ),
    ) as { executorKey: string; additionalExecutorKey?: string };
  await t.runtime.ensure(t.f.operatorContext, t.applicationId);
  const original = await publication();
  expect(original.additionalExecutorKey === undefined).toBe(true);

  delete t.config.executionScheduling;
  t.config.safeWallet!.maximumSetupCostWei = '1';
  await expect(
    t.runtime.ensure(t.f.operatorContext, t.applicationId),
  ).rejects.toMatchObject({ reason: 'limit-reached' });
  const retained = (await t.stored())!.additionalExecutor!;
  expect(retained.published).toBeUndefined();
  expect((await publication()).additionalExecutorKey === undefined).toBe(true);
  expect(t.broadcasts).toBe(0);

  t.config.safeWallet!.maximumSetupCostWei = '10000000000';
  const setup = t.createRuntime().ensure(t.f.operatorContext, t.applicationId);
  await Promise.race([t.didDispatch, setup]);
  t.include();
  await setup;
  expect(t.broadcasts).toBe(1);
  expect(t.submitted[0].value).toBe(10n);
  expect(t.submitted[0].to === retained.address).toBe(true);
  const active = await publication();
  expect(active.executorKey === original.executorKey).toBe(true);
  expect(
    new Wallet(active.additionalExecutorKey!).address === retained.address,
  ).toBe(true);
  expect((await t.stored())?.additionalExecutor?.published).toBe(true);

  t.config.executionScheduling = { bundlerExecutors: 1 };
  await t.createRuntime().ensure(t.f.operatorContext, t.applicationId);
  expect(
    (await publication()).additionalExecutorKey ===
      active.additionalExecutorKey,
  ).toBe(true);
  expect(t.broadcasts).toBe(1);
});
it('prepares a stable encrypted fee address while execution is disabled without chain access or spending', async () => {
  const t = await bootstrap('10000000');
  t.config.activation.enabled = false;
  const rpc = vi
    .spyOn(t.f.runtime, 'rpcEndpoints')
    .mockRejectedValue(new Error('No chain access permitted'));
  const first = await t.runtime.prepareFundingAddress(
    t.f.operatorContext,
    t.applicationId,
  );
  const retry = await t
    .createRuntime()
    .prepareFundingAddress(
      { ...t.f.operatorContext, idempotencyKey: randomUUID() },
      t.applicationId,
    );
  expect(first.status).toBe('needs-funding');
  expect(first.funding_address).toMatch(/^0x[0-9a-fA-F]{40}$/);
  expect(retry.funding_address).toBe(first.funding_address);
  const saved = (await t.stored())!;
  expect(saved.transactions).toEqual([]);
  expect(saved.fundingKey).not.toContain('privateKey');
  expect(JSON.stringify(first)).not.toContain(saved.fundingKey);
  expect(rpc).not.toHaveBeenCalled();
  expect(t.broadcasts).toBe(0);
  expect(t.config.activation.enabled).toBe(false);
});
it('denies fee-address creation for an application caller or without accepted sponsorship', async () => {
  const t = await bootstrap('10000000');
  await expect(
    t.runtime.prepareFundingAddress(t.f.context, t.applicationId),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  await t.f.db.onboardingStore.transaction((s) => {
    s.deploymentBindings![
      'service-v1'
    ].runtimeConfiguration!.obligations!.records[
      t.applicationId + ':sponsorship'
    ].decision = 'pending';
  });
  await expect(
    t.runtime.prepareFundingAddress(t.f.operatorContext, t.applicationId),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  expect(await t.stored()).toBeUndefined();
  expect(t.broadcasts).toBe(0);
});
it('prepares provider-offered funding before application acceptance but blocks setup and spending', async () => {
  const t = await bootstrap('10000000');
  await t.f.db.onboardingStore.transaction((s) => {
    const terms =
      s.deploymentBindings!['service-v1'].runtimeConfiguration!.obligations!
        .records[t.applicationId + ':sponsorship'];
    terms.proposed_by = 'provider';
    terms.decision = 'pending';
  });
  const rpc = vi
    .spyOn(t.f.runtime, 'rpcEndpoints')
    .mockRejectedValue(new Error('No chain access permitted'));
  const first = await t.runtime.prepareFundingAddress(
    t.f.operatorContext,
    t.applicationId,
  );
  expect(first.funding_address).toMatch(/^0x[0-9a-fA-F]{40}$/);
  await expect(
    t.runtime.ensure(t.f.operatorContext, t.applicationId),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  expect(rpc).not.toHaveBeenCalled();
  expect(t.broadcasts).toBe(0);
  expect((await t.stored())!.transactions).toEqual([]);
});
it('enforces the operator-confirmed preparation ceiling before any broadcast', async () => {
  const t = await bootstrap('10000000');
  t.config.activation.enabled = false;
  await expect(
    t.runtime.ensure(t.f.operatorContext, t.applicationId, '1'),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  expect(t.broadcasts).toBe(0);
  expect((await t.stored())?.transactions[0]?.raw).toBeUndefined();
  expect((await t.stored())?.setup?.phase).toBe('attention');
});
it('rechecks operator authority after asynchronous connection reads before setup effects', async () => {
  const t = await bootstrap('10000000');
  t.config.activation.enabled = false;
  let revoked = false,
    reads = 0;
  const original = t.f.runtime.assertOperator.bind(t.f.runtime);
  vi.spyOn(t.f.runtime, 'assertOperator').mockImplementation((principal) => {
    if (revoked)
      throw Object.assign(new Error('Offline revoked operator'), {
        code: 'wallet_authorization_denied',
      });
    original(principal);
  });
  vi.spyOn(t.f.runtime, 'rpcEndpoints').mockImplementation(async () => {
    if (++reads === 2) revoked = true;
    return ['https://rpc.example.test'];
  });
  await expect(
    t.runtime.ensure(t.f.operatorContext, t.applicationId),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  expect(t.broadcasts).toBe(0);
  expect(t.config.activation.enabled).toBe(false);
  expect((await t.stored())?.setup?.phase).toBe('attention');
});
it('finishes preparation while execution stays disabled and invalidates success when connections change', async () => {
  const t = await bootstrap('10000000');
  t.config.activation.enabled = false;
  await t.runtime.prepareFundingAddress(t.f.operatorContext, t.applicationId);
  await t.f.db.onboardingStore.transaction((s) => {
    s.deploymentBindings![
      'service-v1'
    ].runtimeConfiguration!.safeWalletInfrastructure![
      t.applicationId
    ].paymaster = {
      address: Wallet.createRandom().address,
      codeHash: t.config.safeWallet!.module.codeHash,
    };
  });
  const result = await t.runtime.ensure(t.f.operatorContext, t.applicationId);
  expect(result.setup).toMatchObject({
    phase: 'ready',
    running: false,
    execution_enabled: false,
  });
  expect(t.config.activation.enabled).toBe(false);
  await expect(
    t.runtime.driver(t.applicationId, randomUUID()),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  await t.f.db.onboardingStore.transaction((s) => {
    s.deploymentBindings![
      'service-v1'
    ].runtimeConfiguration!.obligations!.records[
      t.applicationId + ':services'
    ].revision = '2';
  });
  expect(
    (await t.runtime.read(t.f.operatorContext.principal, t.applicationId)).setup
      .phase,
  ).toBe('attention');
  expect(t.broadcasts).toBe(0);
});
it('denies preparation without a current operator or accepted connections while leaving user execution disabled', async () => {
  const t = await bootstrap('10000000');
  t.config.activation.enabled = false;
  await expect(
    t.runtime.ensure(t.f.context, t.applicationId),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  await t.f.db.onboardingStore.transaction((s) => {
    s.deploymentBindings![
      'service-v1'
    ].runtimeConfiguration!.obligations!.records[
      t.applicationId + ':services'
    ].decision = 'pending';
  });
  await expect(
    t.runtime.ensure(t.f.operatorContext, t.applicationId),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  expect(t.broadcasts).toBe(0);
  expect(t.config.activation.enabled).toBe(false);
});
it('retains an unsigned setup plan and stable infrastructure identities when the shared allowance cannot cover setup', async () => {
  const t = await bootstrap('1');
  await expect(
    t.runtime.ensure(t.f.operatorContext, t.applicationId),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  const first = (await t.stored())!;
  expect(first.transactions).toHaveLength(1);
  expect(first.transactions[0].raw).toBeUndefined();
  expect(first.transactions[0].unsigned.sealed).toBeTruthy();
  expect(t.broadcasts).toBe(0);
  expect((await t.budget())?.reserved).toBe('0');
  await expect(
    t.runtime.ensure(
      { ...t.f.operatorContext, idempotencyKey: randomUUID() },
      t.applicationId,
    ),
  ).rejects.toThrow();
  const again = (await t.stored())!;
  expect(again.fundingAddress).toBe(first.fundingAddress);
  expect(again.paymasterSigner).toEqual(first.paymasterSigner);
  expect(again.transactions[0].id).toBe(first.transactions[0].id);
  expect(t.broadcasts).toBe(0);
});
it.each([429, 503])(
  'rechecks authority and retries the identical funding transaction on another RPC after HTTP %s',
  async (status) => {
    const t = await bootstrap('10000000', 0, 0, '0x1', true);
    const endpoints = [
      'https://rpc.example.test',
      'https://alternate.example.test',
    ];
    t.f.runtime.rpcEndpoints = async (_id, kind) =>
      kind === 'rpc-observation' ? [] : endpoints;
    t.f.runtime.withRpc = async (_id, work) => work(endpoints);
    const writes: { endpoint: string; raw: string }[] = [];
    const transport = (async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'eth_sendRawTransaction') {
        writes.push({ endpoint: String(url), raw: body.params[0] });
        if (writes.length === 1) return new Response('{}', { status });
      }
      return t.request(url, init);
    }) as typeof fetch;
    const runtime = t.createRuntime(transport);
    await runtime.prepareFundingAddress(t.f.operatorContext, t.applicationId);
    const sender = runtime as unknown as {
      send(
        applicationId: string,
        purpose: string,
        transaction: { to: string; value: string },
        beforeEffect: () => Promise<void>,
      ): Promise<unknown>;
    };
    const authorize = vi.fn(async () => {});
    const sending = sender.send(
      t.applicationId,
      'paymaster-deposit-0',
      { to: Wallet.createRandom().address, value: '10' },
      authorize,
    );
    void sending.catch(() => undefined);
    await vi.waitFor(() => expect(t.broadcasts).toBe(1), { timeout: 3000 });
    t.include();
    await sending;

    expect(writes).toHaveLength(2);
    expect(new Set(writes.map(({ endpoint }) => endpoint)).size).toBe(2);
    expect(new Set(writes.map(({ raw }) => raw)).size).toBe(1);
    expect(authorize).toHaveBeenCalledTimes(3);
    expect(t.submitted.map(({ nonce }) => nonce)).toEqual([0]);
    const retained = (await t.stored())!.transactions;
    expect(retained).toHaveLength(1);
    expect(retained[0].submitted).toBe(true);
    expect(retained[0].settled).toBe(true);
    expect((await t.budget())?.reserved).toBe(retained[0].feeReserveWei);
  },
);

it('recovers an inline setup attempt after a lost broadcast response without another nonce or reservation', async () => {
  const t = await bootstrap('10000000');
  t.config.activation.enabled = false;
  vi.useFakeTimers();
  const running = t.runtime.ensure(t.f.operatorContext, t.applicationId);
  const rejected = running.then(
    () => ({ code: 'unexpected-success' }),
    (error) => error,
  );
  await Promise.race([
    t.didDispatch,
    rejected.then((error) => {
      throw error;
    }),
  ]);
  const first = (await t.stored())!;
  const before = await t.budget();
  expect(BigInt(before!.reserved)).toBeGreaterThan(0n);
  expect(first.transactions[0].raw?.sealed).toBeTruthy();
  await vi.advanceTimersByTimeAsync(31000);
  expect(await rejected).toMatchObject({ code: 'wallet_attempt_pending' });
  vi.useRealTimers();
  await t.f.db.onboardingStore.transaction((s) => {
    const legacy =
      s.deploymentBindings!['service-v1'].runtimeConfiguration!
        .safeWalletInfrastructure![t.applicationId];
    legacy.transactions = first.transactions;
    removeRecord(s, 'safeWalletSetupJournals', t.applicationId);
  });
  await t.f.runtime.initialize();
  await t.f.runtime.initialize();
  await t.f.db.onboardingStore.read!((s) => {
    const legacy =
      s.deploymentBindings!['service-v1'].runtimeConfiguration!
        .safeWalletInfrastructure![t.applicationId];
    expect(legacy).not.toHaveProperty('transactions');
    expect(
      getRecord(s, 'safeWalletSetupJournals', t.applicationId).transactions,
    ).toEqual(first.transactions);
  });
  t.include();
  // The offline receipt is found, then intentionally mismatched paymaster bytecode prevents activation.
  await expect(
    t.createRuntime().ensure(t.f.operatorContext, t.applicationId),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  const after = (await t.stored())!;
  expect(after.transactions).toHaveLength(1);
  expect(after.transactions[0].hash).toBe(first.transactions[0].hash);
  expect(after.transactions[0].nonce).toBe(first.transactions[0].nonce);
  expect(after.transactions[0].included).toBe(true);
  // Returning to the real clock leaves the original lease active; observation does not steal its fence.
  expect(
    await t.f.db.journal.read(after.transactions[0].request),
  ).toMatchObject({ state: 'pending' });
  expect(t.broadcasts).toBe(1);
  expect((await t.budget())!.reserved).toBe(before!.reserved);
});

it('rolls back every inline setup migration when a retained copy conflicts', async () => {
  const t = await bootstrap('1');
  await t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch(() => undefined);
  const before = (await t.stored())!;
  expect(before.transactions).toHaveLength(1);
  const otherApplication = 'a'.repeat(64);
  await t.f.db.onboardingStore.transaction((s) => {
    const registry = s.deploymentBindings!['service-v1'].runtimeConfiguration!;
    const infrastructure = registry.safeWalletInfrastructure![t.applicationId];
    registry.safeWalletInfrastructure = {
      [otherApplication]: {
        ...infrastructure,
        applicationId: otherApplication,
        transactions: [],
      },
      [t.applicationId]: { ...infrastructure, transactions: [] },
    };
  });
  await expect(t.f.runtime.initialize()).rejects.toMatchObject({
    code: 'wallet_provider_configuration',
  });
  await t.f.db.onboardingStore.read!((s) => {
    const registry = s.deploymentBindings!['service-v1'].runtimeConfiguration!;
    expect(
      registry.safeWalletInfrastructure![otherApplication].transactions,
    ).toEqual([]);
    expect(
      registry.safeWalletInfrastructure![t.applicationId].transactions,
    ).toEqual([]);
    expect(
      getRecord(s, 'safeWalletSetupJournals', otherApplication),
    ).toBeUndefined();
    expect(
      getRecord(s, 'safeWalletSetupJournals', t.applicationId).transactions,
    ).toEqual(before.transactions);
  });
  expect(t.broadcasts).toBe(0);
});

it('rejects an application attempting provider bootstrap before creating infrastructure keys or financial effects', async () => {
  const t = await bootstrap('10000000');
  await expect(
    t.runtime.ensure(t.f.context, t.applicationId),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  expect(await t.stored()).toBeUndefined();
  expect(t.broadcasts).toBe(0);
  expect((await t.budget())?.reserved ?? '0').toBe('0');
});

it('waits through a transient canonical lookup failure and receipt-before-block visibility without another setup transaction', async () => {
  const t = await bootstrap('10000000', 2, 1);
  vi.useFakeTimers();
  const running = t.runtime.ensure(t.f.operatorContext, t.applicationId);
  const result = running.then(
    () => ({ code: 'unexpected-success' }),
    (error) => error,
  );
  await Promise.race([
    t.didDispatch,
    result.then((error) => {
      throw error;
    }),
  ]);
  t.include();
  await vi.advanceTimersByTimeAsync(3000);
  // The canonical receipt is reconciled, then the fixture's deliberately wrong runtime pin denies activation.
  expect(await result).toMatchObject({ code: 'wallet_authorization_denied' });
  expect((await t.stored())!.transactions[0].included).toBe(true);
  expect(t.broadcasts).toBe(1);
});

it('shares one batch snapshot while a stalled account leaves other account workers free to progress', async () => {
  const t = await bootstrap('10000000000');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = {
    runOnce: vi.fn(() => gate),
    settleOnce: vi.fn(async () => false),
    stop: async () => {},
  };
  const fast = {
    runOnce: vi.fn(async () => {}),
    settleOnce: vi.fn(async () => false),
    stop: async () => {},
  };
  const worker = t.runtime as unknown as {
    drivers: Map<string, unknown>;
    runWallets(): Promise<void>;
  };
  worker.drivers.set('slow', slow);
  worker.drivers.set('fast', fast);
  t.runtime['activeDrivers'].set(slow as never, () => true);
  t.runtime['activeDrivers'].set(fast as never, () => true);
  try {
    await worker.runWallets();
    expect(slow.runOnce).toHaveBeenCalledOnce();
    expect(fast.runOnce).toHaveBeenCalledOnce();
    expect(slow.runOnce.mock.calls[0]).toEqual(fast.runOnce.mock.calls[0]);
    await t.runtime['walletRuns'].get(fast as never);
    await worker.runWallets();
    expect(slow.runOnce).toHaveBeenCalledOnce();
    expect(fast.runOnce).toHaveBeenCalledTimes(2);
  } finally {
    release();
    await t.runtime.close();
  }
});

it('lets a queued account recover the included transaction after the preceding setup times out without signing or rebroadcasting', async () => {
  const t = await bootstrap('10000000');
  vi.useFakeTimers();
  const running = t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch((error) => error);
  await t.didDispatch;
  const original = (await t.stored())!.transactions[0];
  const reserved = (await t.budget())!.reserved;
  const observer = t.runtime as unknown as {
    recoverSetup(applicationId: string): Promise<void>;
    exclusive<T>(
      applicationId: string,
      operation: () => Promise<T>,
    ): Promise<T>;
  };
  const queued = observer.exclusive(t.applicationId, async () => {
    t.include();
    await observer.recoverSetup(t.applicationId);
  });
  await vi.advanceTimersByTimeAsync(31000);
  expect(await running).toMatchObject({ code: 'wallet_attempt_pending' });
  await queued;
  const current = (await t.stored())!.transactions[0];
  expect(current.hash).toBe(original.hash);
  expect(current.nonce).toBe(original.nonce);
  expect(current.included).toBe(true);
  expect(current.settled).toBe(true);
  expect(await t.f.db.journal.read(current.request)).toMatchObject({
    state: 'succeeded',
  });
  expect((await t.budget())!.reserved).toBe(reserved);
  expect(t.broadcasts).toBe(1);
  expect(t.f.state.signs).toBe(0);
});

it('denies Safe provisioning under read-only consent before signing or broadcast', async () => {
  const t = await bootstrap('1');
  await t.f.db.onboardingStore.transaction((s) => {
    s.grants[t.f.grant.grant_id!].permissions = ['account:read'];
  });
  await expect(
    t.runtime.provision(t.f.context, t.f.grant.account_id!),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  expect(t.broadcasts).toBe(0);
  expect(t.f.state.signs).toBe(0);
});

it('revalidates a ready legacy Safe without repeating setup reads or signing, and checks authority after its proof', async () => {
  const t = await bootstrap('1');
  await t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch(() => undefined);
  await t.f.db.onboardingStore.transaction((s) => {
    const infra =
      s.deploymentBindings!['service-v1'].runtimeConfiguration!
        .safeWalletInfrastructure![t.applicationId];
    s.safeWalletSetupJournals![t.applicationId].transactions = [];
    infra.paymaster = t.f.config.acceptance.paymaster;
    const snapshot = currentRuntimePolicy(s, t.f.context.principal);
    const revision = fingerprint(['financial-terms', snapshot]);
    for (const grant of Object.values(s.grants)) {
      grant.actionPolicyRevision = revision;
      const request = s.requests[grant.requestId];
      request.actionPolicyRevision = revision;
      request.runtimePolicy = snapshot;
    }
  });
  const internal = t.runtime as unknown as {
    configureAccount(...args: unknown[]): Promise<void>;
    publishBundler(applicationId: string): Promise<void>;
  };
  const configure = vi.spyOn(internal, 'configureAccount');
  vi.spyOn(internal, 'publishBundler').mockResolvedValue();
  const verify = vi
    .spyOn(Safe4337Verifier.prototype, 'verify')
    .mockResolvedValue('0');
  const result = await t.runtime.provision(t.f.context, t.f.grant.account_id!);
  expect(result.address).toBe(t.f.operation.sender);
  expect(configure).not.toHaveBeenCalled();
  expect(verify).toHaveBeenCalledOnce();
  expect(t.broadcasts).toBe(0);
  verify.mockImplementationOnce(async () => {
    await t.f.db.onboardingStore.transaction((s) => {
      s.grants[t.f.grant.grant_id!].state = 'revoked';
    });
    return '0';
  });
  await expect(
    t.runtime.provision(t.f.context, t.f.grant.account_id!),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  expect(t.broadcasts).toBe(0);
});

it('preserves completed historical setup records without admitting their retired attempt kind', async () => {
  const t = await bootstrap('1');
  await t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch(() => undefined);
  await t.f.db.onboardingStore.transaction((s) => {
    const tx = s.safeWalletSetupJournals![t.applicationId].transactions[0];
    tx.included = true;
    tx.hash = '0x' + '11'.repeat(32);
    (tx.request as unknown as { kind: string }).kind = 'relay_transaction';
  });
  const before = await t.stored();
  const observer = t.runtime as unknown as {
    recoverSetup(applicationId: string): Promise<void>;
  };
  await observer.recoverSetup(t.applicationId);
  expect(await t.stored()).toEqual(before);
  expect(t.broadcasts).toBe(0);
  await t.f.db.onboardingStore.transaction((s) => {
    s.safeWalletSetupJournals![t.applicationId].transactions[0].included =
      false;
  });
  await expect(observer.recoverSetup(t.applicationId)).rejects.toMatchObject({
    code: 'wallet_attempt_pending',
  });
});

it('does not advance the funding queue or release gas reservations for a reverted setup receipt', async () => {
  const t = await bootstrap('10000000', 0, 0, '0x0');
  vi.useFakeTimers();
  const running = t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch((error) => error);
  await t.didDispatch;
  const reserved = (await t.budget())!.reserved;
  t.include();
  await vi.advanceTimersByTimeAsync(1000);
  expect(await running).toMatchObject({ code: 'wallet_authorization_denied' });
  const tx = (await t.stored())!.transactions[0];
  expect(tx.included).not.toBe(true);
  expect(tx.settled).not.toBe(true);
  expect((await t.budget())!.reserved).toBe(reserved);
  expect(t.broadcasts).toBe(1);
});

it('broadcasts consecutive durable nonces before either receipt arrives, even when the RPC pending nonce is stale', async () => {
  const t = await bootstrap('1000000000', 0, 0, '0x1', true);
  vi.useFakeTimers();
  const first = t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch((error) => error);
  await t.didDispatch;
  const internal = t.runtime as unknown as {
    send(
      applicationId: string,
      purpose: string,
      tx: { to: string; value: string },
      authorize: () => Promise<void>,
    ): Promise<unknown>;
  };
  const authority = vi.fn(async () => {});
  const second = internal.send(
    t.applicationId,
    'safe-deployment-' + randomUUID(),
    { to: Wallet.createRandom().address, value: '0' },
    authority,
  );
  await vi.waitFor(() => expect(t.broadcasts).toBe(2));
  const rows = (await t.stored())!.transactions;
  expect(rows.map((t) => t.nonce)).toEqual([0, 1]);
  expect(t.submitted.map((t) => t.nonce)).toEqual([0, 1]);
  expect(rows.every((t) => t.submitted && !t.included)).toBe(true);
  expect(authority).toHaveBeenCalledTimes(2);
  expect((await t.budget())!.reserved).toBe(
    rows.reduce((n, t) => n + BigInt(t.feeReserveWei), 0n).toString(),
  );
  t.include();
  await vi.advanceTimersByTimeAsync(1000);
  expect(await first).toMatchObject({ code: 'wallet_authorization_denied' });
  await second;
  expect(
    (await t.stored())!.transactions.every((t) => t.included && t.settled),
  ).toBe(true);
  expect(t.broadcasts).toBe(2);
});

it.each([false, true])(
  'requires exact pending-hash observation to advance after a lost acknowledgement (visible=%s)',
  async (visible) => {
    const t = await bootstrap('1000000000', 0, 0, '0x1', false, visible);
    vi.useFakeTimers();
    const first = t.runtime
      .ensure(t.f.operatorContext, t.applicationId)
      .catch((error) => error);
    await t.didDispatch;
    const internal = t.runtime as unknown as {
      send(
        applicationId: string,
        purpose: string,
        tx: { to: string; value: string },
        authorize: () => Promise<void>,
      ): Promise<unknown>;
    };
    const authority = vi.fn(async () => {});
    const next = internal
      .send(
        t.applicationId,
        'safe-deployment-' + randomUUID(),
        { to: Wallet.createRandom().address, value: '0' },
        authority,
      )
      .catch((error) => error);
    if (visible) {
      await vi.waitFor(() => expect(t.broadcasts).toBe(2));
      t.include();
      await vi.advanceTimersByTimeAsync(1000);
      await first;
      await next;
      expect((await t.stored())!.transactions).toHaveLength(2);
    } else {
      expect(await next).toMatchObject({ code: 'wallet_attempt_pending' });
      expect(authority).not.toHaveBeenCalled();
      expect((await t.stored())!.transactions).toHaveLength(1);
      t.include();
      await vi.advanceTimersByTimeAsync(1000);
      await first;
      expect(t.broadcasts).toBe(1);
    }
  },
);

it.each([
  { limit: 1, balance: '0xde0b6b3a7640000', code: 'wallet_attempt_pending' },
  { limit: 10, balance: '0x2dc6c0', code: 'wallet_provider_unavailable' },
])(
  'bounds pending setup by accepted capacity and aggregate funding ($code)',
  async ({ limit, balance, code }) => {
    const t = await bootstrap('1000000000', 0, 0, '0x1', true, false, balance);
    await t.f.db.onboardingStore.transaction((s) => {
      const terms = s.deploymentBindings!['service-v1'].runtimeConfiguration!
        .obligations!.records[t.applicationId + ':sponsorship'].value as {
        maximum_in_flight_per_sponsor?: number;
      };
      terms.maximum_in_flight_per_sponsor = limit;
    });
    vi.useFakeTimers();
    const first = t.runtime
      .ensure(t.f.operatorContext, t.applicationId)
      .catch((error) => error);
    await t.didDispatch;
    await vi.waitFor(() => expect(t.submitted).toHaveLength(1));
    const internal = t.runtime as unknown as {
      send(
        applicationId: string,
        purpose: string,
        tx: { to: string; value: string },
      ): Promise<unknown>;
    };
    const reservation = (await t.budget())!.reserved;
    await expect(
      internal.send(t.applicationId, 'safe-deployment-' + randomUUID(), {
        to: Wallet.createRandom().address,
        value: '0',
      }),
    ).rejects.toMatchObject({ code });
    expect((await t.stored())!.transactions).toHaveLength(1);
    expect((await t.budget())!.reserved).toBe(reservation);
    expect(t.broadcasts).toBe(1);
    t.include();
    await vi.advanceTimersByTimeAsync(1000);
    await first;
  },
);

it('uses an application refill limit only for ready balance-funded services', async () => {
  const t = await bootstrap('1000000000000000000');
  t.config.safeWallet!.maximumSetupCostWei = '2000000';
  t.config.walletServiceRefillLimits = [
    {
      network: 'base-sepolia',
      applicationId: t.applicationId,
      maximumCostWei: '3000000',
      executorBalanceWei: '2000000',
    },
  ];
  await t.runtime.prepareFundingAddress(t.f.operatorContext, t.applicationId);
  const internal = t.runtime as unknown as {
    infrastructureCostLimit(
      infrastructure: NonNullable<Awaited<ReturnType<typeof t.stored>>>,
      balanceFunded: boolean,
      refill: boolean,
    ): bigint;
  };
  const infrastructure = (await t.stored())!;
  expect(internal.infrastructureCostLimit(infrastructure, true, true)).toBe(
    2000000n,
  );
  const ready = {
    ...infrastructure,
    setup: { phase: 'ready' as const, updated_at: new Date().toISOString() },
  };
  expect(internal.infrastructureCostLimit(ready, true, true)).toBe(3000000n);
  expect(internal.infrastructureCostLimit(ready, false, true)).toBe(2000000n);
  expect(internal.infrastructureCostLimit(ready, true, false)).toBe(2000000n);
  expect(
    internal.infrastructureCostLimit(
      { ...ready, applicationId: 'b'.repeat(64) },
      true,
      true,
    ),
  ).toBe(2000000n);
});

it('estimates composed calls up to accepted gas terms and uses the buffered estimate for execution', async () => {
  const t = await bootstrap('1');
  await t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch(() => undefined);
  await t.f.db.onboardingStore.transaction((state) => {
    const runtime =
      state.deploymentBindings!['service-v1'].runtimeConfiguration!;
    runtime.safeWalletInfrastructure![t.applicationId].paymaster =
      t.f.config.acceptance.paymaster;
    const terms = runtime.obligations!.records[t.applicationId + ':sponsorship']
      .value as {
      gas_limits: { gas_limit: string };
      maximum_gas_budget_wei: string;
    };
    terms.gas_limits.gas_limit = '1000000';
    terms.maximum_gas_budget_wei = '1000000000';
  });
  const requests: Record<string, string>[] = [];
  const transport = t.runtime as unknown as {
    transport(applicationId: string): typeof fetch;
  };
  vi.spyOn(transport, 'transport').mockReturnValue((async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body.params[0]);
    return Response.json({
      jsonrpc: '2.0',
      id: body.id,
      result: {
        callGasLimit: '0x61a80',
        verificationGasLimit: '0xc350',
        preVerificationGas: '0xc350',
      },
    });
  }) as typeof fetch);
  try {
    const driver = await t.runtime.driver(
      t.applicationId,
      t.f.grant.account_id!,
    );
    const estimator = driver as unknown as {
      estimateOperation(
        operation: import('../src/sponsorship/user-operation.js').UserOperationV07,
      ): Promise<
        import('../src/sponsorship/user-operation.js').UserOperationV07
      >;
    };
    const operation = {
      sender: t.f.operation.sender,
      nonce: '0x0',
      callData: '0x1234',
      callGasLimit: '0x493e0',
      verificationGasLimit: '0x493e0',
      preVerificationGas: '0x493e0',
      maxFeePerGas: '0x64',
      maxPriorityFeePerGas: '0xa',
    };
    const before = structuredClone(operation);
    const estimated = await estimator.estimateOperation(operation);
    expect(BigInt(requests[0].callGasLimit)).toBe(1000000n);
    expect(BigInt(estimated.callGasLimit)).toBe(480000n);
    expect(estimated.callData).toBe(operation.callData);
    expect(operation).toEqual(before);
    expect(t.broadcasts).toBe(0);
    expect(t.f.state.signs).toBe(0);
  } finally {
    await t.runtime.close();
  }
});

it('refreshes cached wallet drivers after accepted fee terms change and serializes replacement', async () => {
  const t = await bootstrap('1');
  await t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch(() => undefined);
  await t.f.db.onboardingStore.transaction((state) => {
    state.deploymentBindings![
      'service-v1'
    ].runtimeConfiguration!.safeWalletInfrastructure![
      t.applicationId
    ].paymaster = t.f.config.acceptance.paymaster;
  });
  const store = t.f.db.onboardingStore;
  const transaction = store.transaction.bind(store);
  let setupJournalSnapshots = 0;
  const reads = vi.spyOn(store, 'transaction').mockImplementation((work) =>
    transaction((state) => {
      const result = work(state);
      if (result && typeof result === 'object' && 'transactions' in result)
        setupJournalSnapshots++;
      return result;
    }),
  );
  try {
    const first = await t.runtime.driver(
      t.applicationId,
      t.f.grant.account_id!,
    );
    expect(await t.runtime.driver(t.applicationId, t.f.grant.account_id!)).toBe(
      first,
    );
    const stop = vi.spyOn(first, 'stop');
    await t.f.db.onboardingStore.transaction((state) => {
      const terms =
        state.deploymentBindings!['service-v1'].runtimeConfiguration!
          .obligations!.records[t.applicationId + ':sponsorship'];
      terms.revision = '2';
      const value = terms.value as {
        gas_limits: { gas_limit: string };
      };
      value.gas_limits.gas_limit = '900000';
    });
    const replacements = await Promise.all(
      Array.from({ length: 3 }, () =>
        t.runtime.driver(t.applicationId, t.f.grant.account_id!),
      ),
    );
    expect(replacements[0]).not.toBe(first);
    expect(replacements.every((driver) => driver === replacements[0])).toBe(
      true,
    );
    expect(stop).toHaveBeenCalledOnce();
    await t.f.db.onboardingStore.transaction((state) => {
      state.deploymentBindings![
        'service-v1'
      ].runtimeConfiguration!.obligations!.records[
        t.applicationId + ':sponsorship'
      ].decision = 'pending';
    });
    await expect(
      t.runtime.driver(t.applicationId, t.f.grant.account_id!),
    ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
    expect(t.broadcasts).toBe(0);
    expect(t.f.state.signs).toBe(0);
    expect(setupJournalSnapshots).toBe(0);
  } finally {
    await t.runtime.close();
    reads.mockRestore();
  }
});

it('publishes concurrent readiness updates atomically without temporary-file collisions or missing ready accounts', async () => {
  const t = await bootstrap('1');
  await t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch(() => undefined);
  const secondId = randomUUID(),
    secondAddress = Wallet.createRandom().address;
  await t.f.db.onboardingStore.transaction((s) => {
    const r = s.deploymentBindings!['service-v1'].runtimeConfiguration!;
    r.safeWalletInfrastructure![t.applicationId].paymaster =
      t.f.config.acceptance.paymaster;
    const first = Object.values(s.safeWalletAccounts!)[0];
    s.safeWalletAccounts![secondId] = {
      ...first,
      accountId: secondId,
      binding: {
        ...first.binding,
        accountId: secondId,
        address: secondAddress,
      },
    };
  });
  const internal = t.runtime as unknown as {
    publishBundler(applicationId: string): Promise<void>;
  };
  await Promise.all(
    Array.from({ length: 10 }, () => internal.publishBundler(t.applicationId)),
  );
  const config = JSON.parse(
    await readFile(
      resolve(
        t.f.directory,
        '.provider-data/bundler',
        t.applicationId + '.json',
      ),
      'utf8',
    ),
  );
  expect(config.accounts).toHaveLength(2);
  expect(config.accounts).toContain(t.f.operation.sender);
  expect(config.accounts).toContain(secondAddress);
  expect(t.broadcasts).toBe(0);
});

it('publishes the complete allowlist and restores only wallets with retained work', async () => {
  const t = await bootstrap('1');
  await t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch(() => undefined);
  const extra = Array.from({ length: 6 }, () => ({
    accountId: randomUUID(),
    address: Wallet.createRandom().address,
  }));
  const addWallets = async (wallets: typeof extra) =>
    t.f.db.onboardingStore.transaction((state) => {
      state.deploymentBindings![
        'service-v1'
      ].runtimeConfiguration!.safeWalletInfrastructure![
        t.applicationId
      ].paymaster = t.f.config.acceptance.paymaster;
      const first = Object.values(state.safeWalletAccounts!)[0];
      for (const { accountId, address } of wallets) {
        state.safeWalletAccounts![accountId] = {
          ...first,
          accountId,
          binding: { ...first.binding, accountId, address },
        };
      }
    });
  const [queued, included, expired, released, completed, addedLater] = extra;
  const restored = extra.slice(0, 3);
  const ready = extra.slice(0, 5);
  await addWallets(ready);
  await t.f.db.onboardingStore.transaction((state) => {
    for (const [wallet, stage] of [
      [queued, 'queued'],
      [included, 'included'],
      [expired, 'expired'],
      [released, 'expired'],
      [completed, 'complete'],
    ] as const) {
      const id = randomUUID();
      (state.userOperationBatches ??= {})[id] = {
        id,
        input: { account_id: wallet.accountId },
        metadata: { sender: wallet.address },
        operationId: id,
        stage,
      } as never;
      if (stage === 'expired') {
        (state.userOperationExecutions ??= {})[id] = {
          observation: { state: 'expired', expiry: { finalizedBlock: '16' } },
        } as never;
        (state.supportedActions ??= {})[id] = {
          nonceReleased: wallet === released,
        } as never;
      }
    }
  });
  const runtime = t.createRuntime();
  const publication = vi.spyOn(
    runtime as unknown as {
      writeBundler(applicationId: string): Promise<unknown>;
    },
    'writeBundler',
  );
  const drivers = (runtime as unknown as { drivers: Map<string, unknown> })
    .drivers;
  const driverKey = (id: string) => t.applicationId + ':' + id;
  const publishedAccounts = async () =>
    (
      JSON.parse(
        await readFile(
          resolve(
            t.f.directory,
            '.provider-data/bundler',
            t.applicationId + '.json',
          ),
          'utf8',
        ),
      ) as { accounts: string[] }
    ).accounts.sort();
  try {
    await runtime.start();
    expect(publication).toHaveBeenCalledOnce();
    expect(drivers.size).toBe(restored.length);
    for (const { accountId } of restored)
      expect(drivers.has(driverKey(accountId))).toBe(true);
    expect(await publishedAccounts()).toEqual(
      [t.f.operation.sender, ...ready.map(({ address }) => address)].sort(),
    );

    const idleId = t.f.grant.account_id!;
    const activated = await runtime.driver(t.applicationId, idleId);
    expect(drivers.get(driverKey(idleId))).toBe(activated);
    expect(publication).toHaveBeenCalledTimes(2);

    await addWallets([addedLater]);
    await runtime.driver(t.applicationId, addedLater.accountId);
    expect(publication).toHaveBeenCalledTimes(3);
    expect(await publishedAccounts()).toEqual(
      [t.f.operation.sender, ...extra.map(({ address }) => address)].sort(),
    );
    expect(t.broadcasts).toBe(0);
    expect(t.f.state.signs).toBe(0);
  } finally {
    await runtime.close();
    await t.runtime.close();
  }
});

it('retains the acknowledged nonce tail across a database and service restart', async () => {
  const t = await bootstrap('1000000000', 0, 0, '0x1', true);
  vi.useFakeTimers();
  const first = t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch((error) => error);
  await t.didDispatch;
  await vi.advanceTimersByTimeAsync(31000);
  expect(await first).toMatchObject({ code: 'wallet_attempt_pending' });
  const before = (await t.stored())!.transactions[0];
  expect(before.submitted).toBe(true);
  await t.f.restart();
  t.f.runtime.rpcEndpoints = async (_id, kind) =>
    kind === 'rpc-observation' ? [] : ['https://rpc.example.test'];
  t.f.runtime.withRpc = async (_id, work) => work(['https://rpc.example.test']);
  const restored = t.createRuntime() as unknown as {
    send(
      applicationId: string,
      purpose: string,
      tx: { to: string; value: string },
    ): Promise<unknown>;
  };
  const second = restored.send(
    t.applicationId,
    'safe-deployment-' + randomUUID(),
    { to: Wallet.createRandom().address, value: '0' },
  );
  await vi.waitFor(() => expect(t.broadcasts).toBe(2));
  expect(t.submitted.map((t) => t.nonce)).toEqual([0, 1]);
  expect((await t.stored())!.transactions[0].hash).toBe(before.hash);
  t.include();
  await vi.advanceTimersByTimeAsync(1000);
  await second;
  expect(t.broadcasts).toBe(2);
});

it('retains the complete original deployment recipe before attempting its transaction and fences later configuration changes', async () => {
  const t = await bootstrap('1');
  await t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch(() => undefined);
  const historicalSetup = structuredClone((await t.stored())!.transactions[0]);
  await t.f.db.onboardingStore.transaction((s) => {
    const r = s.deploymentBindings!['service-v1'].runtimeConfiguration!;
    s.safeWalletSetupJournals![t.applicationId].transactions = [];
    r.safeWalletInfrastructure![t.applicationId].paymaster =
      t.f.config.acceptance.paymaster;
    delete s.safeWalletAccounts![t.f.grant.account_id!];
    const snapshot = currentRuntimePolicy(s, t.f.context.principal);
    const revision = fingerprint(['financial-terms', snapshot]);
    for (const grant of Object.values(s.grants)) {
      grant.actionPolicyRevision = revision;
      s.requests[grant.requestId].actionPolicyRevision = revision;
      s.requests[grant.requestId].runtimePolicy = snapshot;
    }
  });
  const { safeFactoryInterface } = await import('../src/provisioning/safe.js');
  const { predictSafeAddress } =
    await import('../src/provisioning/recovery.js');
  const internal = t.runtime as unknown as {
    pin(...args: unknown[]): Promise<void>;
    reader(
      ...args: unknown[]
    ): Promise<{ call(...args: unknown[]): Promise<unknown> }>;
    send(...args: unknown[]): Promise<void>;
  };
  vi.spyOn(internal, 'pin').mockResolvedValue();
  vi.spyOn(internal, 'reader').mockResolvedValue({
    call: async () =>
      safeFactoryInterface.encodeFunctionResult('proxyCreationCode', [
        '0x6001',
      ]),
  });
  vi.spyOn(internal, 'send').mockRejectedValue(
    new Error('Offline pre-broadcast stop'),
  );
  await expect(
    t.runtime.provision(t.f.context, t.f.grant.account_id!),
  ).rejects.toThrow('Offline pre-broadcast stop');
  const manifest = await t.runtime.recoveryManifest(
    t.f.context,
    t.f.grant.account_id!,
  );
  expect(predictSafeAddress(manifest)).toBe(manifest.address);
  expect(manifest.saltNonce).toBe(
    BigInt(
      '0x' +
        fingerprint(['safe-wallet', t.applicationId, t.f.grant.account_id!]),
    ).toString(),
  );
  const { sealed: _sealed, ...metadata } = historicalSetup.unsigned;
  historicalSetup.purpose = 'safe-deployment-' + t.f.grant.account_id!;
  historicalSetup.unsigned = new ApplicationCredentialCipher(
    Buffer.alloc(32, 7).toString('base64'),
  ).seal(
    metadata,
    JSON.stringify({
      to: manifest.factory.address,
      data: safeFactoryInterface.encodeFunctionData('createProxyWithNonce', [
        manifest.singleton.address,
        manifest.initializer,
        manifest.saltNonce,
      ]),
    }),
  );
  await t.f.db.onboardingStore.transaction((s) => {
    delete s.safeWalletAccounts![t.f.grant.account_id!].recovery;
    s.safeWalletSetupJournals![t.applicationId].transactions = [];
  });
  await expect(
    t.runtime.recoveryManifest(t.f.context, t.f.grant.account_id!),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  await t.f.db.onboardingStore.transaction((s) => {
    s.safeWalletSetupJournals![t.applicationId].transactions.push(
      historicalSetup,
    );
  });
  expect(
    await t.runtime.recoveryManifest(t.f.context, t.f.grant.account_id!),
  ).toEqual(manifest);
  const originalOwner = manifest.owner;
  manifest.owner = Wallet.createRandom().address;
  expect(
    (await t.runtime.recoveryManifest(t.f.context, t.f.grant.account_id!))
      .owner,
  ).toBe(originalOwner);
  await t.f.db.onboardingStore.transaction((s) => {
    s.safeWalletAccounts![t.f.grant.account_id!].recovery!.proxyCodeHash =
      '0x' + '00'.repeat(32);
  });
  await expect(
    t.runtime.provision(t.f.context, t.f.grant.account_id!),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  await t.f.db.onboardingStore.transaction((s) => {
    s.grants[t.f.grant.grant_id!].state = 'revoked';
  });
  await expect(
    t.runtime.recoveryManifest(t.f.context, t.f.grant.account_id!),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  expect(t.broadcasts).toBe(0);
});

it('bounds historical observation batches without blocking admission and rotates to the remaining wallets', async () => {
  const t = await bootstrap('10000000000');
  vi.useFakeTimers({ toFake: ['performance'] });
  let release!: () => void;
  const gate = new Promise<boolean>((resolve) => {
    release = () => resolve(true);
  });
  const drivers = Array.from({ length: 12 }, (_, index) => ({
    runOnce: vi.fn(async () => {}),
    settleOnce: vi.fn(() => (index === 0 ? gate : Promise.resolve(true))),
    stop: async () => {},
  }));
  const worker = t.runtime as unknown as {
    drivers: Map<string, unknown>;
    runWallets(): Promise<void>;
    settlement?: Promise<void>;
  };
  drivers.forEach((driver, index) => {
    worker.drivers.set(String(index), driver);
    t.runtime['activeDrivers'].set(driver as never, () => true);
  });
  try {
    await worker.runWallets();
    expect(
      drivers.reduce(
        (sum, driver) => sum + driver.runOnce.mock.calls.length,
        0,
      ),
    ).toBe(10);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await worker.runWallets();
    for (const driver of drivers) expect(driver.runOnce).toHaveBeenCalled();
    expect(
      drivers.reduce(
        (sum, driver) => sum + driver.runOnce.mock.calls.length,
        0,
      ),
    ).toBe(20);
    for (const driver of drivers.slice(0, 10))
      expect(driver.settleOnce).toHaveBeenCalledOnce();
    for (const driver of drivers.slice(10))
      expect(driver.settleOnce).not.toHaveBeenCalled();
    release();
    await worker.settlement;
    await vi.advanceTimersByTimeAsync(1000);
    await worker.runWallets();
    await worker.settlement;
    for (const driver of drivers.slice(10))
      expect(driver.settleOnce).toHaveBeenCalledOnce();
    expect(drivers[0].runOnce.mock.calls[0]).toEqual([undefined, false]);
  } finally {
    release();
    await t.runtime.close();
  }
});

it.each([undefined, 0.25])(
  'keeps historical observation on its own cadence while new execution wakes continue (%s seconds)',
  async (interval) => {
    const t = await bootstrap('10000000000');
    if (interval !== undefined)
      t.config.executionScheduling = { pollIntervalSeconds: interval };
    vi.useFakeTimers({ toFake: ['performance'] });
    const driver = {
      runOnce: vi.fn(async () => {}),
      settleOnce: vi.fn(async () => false),
      stop: async () => {},
    };
    const worker = t.runtime as unknown as {
      drivers: Map<string, unknown>;
      runWallets(): Promise<void>;
      settlement?: Promise<void>;
    };
    worker.drivers.set('active', driver);
    t.runtime['activeDrivers'].set(driver as never, () => true);
    const milliseconds = (interval ?? 1) * 1000;
    try {
      for (let i = 0; i < 10; i++) {
        await worker.runWallets();
        await t.runtime['walletRuns'].get(driver as never);
        await worker.settlement;
        await vi.advanceTimersByTimeAsync(milliseconds / 10);
      }
      expect(driver.runOnce).toHaveBeenCalledTimes(10);
      expect(driver.settleOnce).toHaveBeenCalledOnce();
      await worker.runWallets();
      await worker.settlement;
      expect(driver.runOnce).toHaveBeenCalledTimes(11);
      expect(driver.settleOnce).toHaveBeenCalledTimes(2);
    } finally {
      await t.runtime.close();
    }
  },
);

it('admits creator-only Safe setup before KYC and rechecks suspension before returning an address', async () => {
  const t = await bootstrap('1');
  await t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch(() => undefined);
  const accountId = t.f.grant.account_id!;
  const context = {
    ...t.f.context,
    principal: {
      ...t.f.context.principal,
      scopes: [...t.f.context.principal.scopes, 'wallet:provision'],
    },
  };
  await t.f.db.onboardingStore.transaction((s) => {
    const account = s.accounts[accountId];
    account.creatorApplication = {
      issuer: t.f.context.principal.issuer,
      clientId: t.f.context.principal.clientId,
    };
    account.deferredCreation = { revision: t.f.onboarding.policy.revision };
    account.acceptedUntil = 0;
    for (const grant of Object.values(s.grants)) grant.state = 'revoked';
    const infrastructure =
      s.deploymentBindings!['service-v1'].runtimeConfiguration!
        .safeWalletInfrastructure![t.applicationId];
    s.safeWalletSetupJournals![t.applicationId].transactions = [];
    infrastructure.paymaster = t.f.config.acceptance.paymaster;
  });
  const internal = t.runtime as unknown as {
    publishBundler(applicationId: string): Promise<void>;
  };
  vi.spyOn(internal, 'publishBundler').mockResolvedValue();
  const verify = vi
    .spyOn(Safe4337Verifier.prototype, 'verify')
    .mockResolvedValue('0');
  const result = await t.runtime.provision(context, accountId);
  expect(result).toEqual({
    account_id: accountId,
    address: t.f.operation.sender,
  });
  await expect(
    t.f.onboarding.authorizeCurrent(t.f.context.principal, accountId),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  verify.mockImplementationOnce(async () => {
    await t.f.db.onboardingStore.transaction((s) => {
      s.accounts[accountId].status = 'suspended';
    });
    return '0';
  });
  await expect(t.runtime.provision(context, accountId)).rejects.toMatchObject({
    code: 'wallet_authorization_denied',
  });
  expect(t.broadcasts).toBe(0);
});

it('prioritizes newly queued drivers over idle wallets while bounding the scheduled cohort', async () => {
  const t = await bootstrap('10000000');
  t.config.executionScheduling = {
    driverCohortSize: 2,
    maximumConcurrentPreparations: 2,
    maximumQueuedPreparations: 0,
    rpc: {
      maximumConcurrentReads: 3,
      maximumBackgroundReads: 1,
      maximumQueuedReads: 5,
    },
  };
  const runtime = t.createRuntime();
  const drivers = Array.from({ length: 100 }, () => ({
    runOnce: vi.fn(async () => {}),
    settleOnce: vi.fn(async () => false),
    stop: vi.fn(async () => {}),
  }));
  for (const [i, driver] of drivers.entries())
    runtime['drivers'].set('offline-' + i, driver as never);
  for (const driver of [drivers[0], drivers[1], drivers[99]])
    runtime['activeDrivers'].set(driver as never, () => true);
  runtime['priorityDrivers'].add(drivers[99] as never);
  try {
    await runtime['runWallets']();
    expect(drivers[99].runOnce).toHaveBeenCalledOnce();
    expect(
      drivers.filter((driver) => driver.runOnce.mock.calls.length),
    ).toHaveLength(2);
    expect(runtime.schedulingStatus()).toMatchObject({
      active: 0,
      waiting: 0,
      maximumActive: 2,
      maximumWaiting: 0,
      rpc: {
        maximumConcurrentReads: 3,
        maximumBackgroundReads: 1,
        maximumQueuedReads: 5,
        maximumQueuedBackgroundReads: 5,
        active: 0,
        waiting: 0,
      },
    });
  } finally {
    await runtime.close();
  }
});

it('parks a cached wallet after it drains and wakes it after durable admission', async () => {
  const t = await bootstrap('1');
  await t.runtime
    .ensure(t.f.operatorContext, t.applicationId)
    .catch(() => undefined);
  const publication = await t.f.db.onboardingStore.transaction((state) => {
    state.deploymentBindings![
      'service-v1'
    ].runtimeConfiguration!.safeWalletInfrastructure![
      t.applicationId
    ].paymaster = t.f.config.acceptance.paymaster;
    const grant = state.grants[t.f.grant.grant_id!];
    const snapshot = currentRuntimePolicy(state, t.f.context.principal);
    const revision = fingerprint(['financial-terms', snapshot]);
    grant.actionPolicyRevision = revision;
    state.requests[grant.requestId].actionPolicyRevision = revision;
    state.requests[grant.requestId].runtimePolicy = snapshot;
    return snapshot;
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const runtime = t.createRuntime();
  try {
    const accountId = t.f.grant.account_id!;
    const driver = await runtime.driver(t.applicationId, accountId);
    const work = vi.spyOn(driver, 'runOnce').mockResolvedValue();
    const tick = async () => {
      await runtime['runWallets']();
      await runtime['walletRuns'].get(driver);
      await runtime['settlement'];
    };
    await tick();
    expect(work).toHaveBeenCalledOnce();
    await tick();
    expect(work).toHaveBeenCalledOnce();

    const enqueue = () =>
      driver.enqueue(
        {
          ...t.f.context,
          principal: {
            ...t.f.context.principal,
            scopes: [...t.f.context.principal.scopes, 'wallet:execute'],
          },
        },
        t.f.input,
        {
          version: '2.0.0',
          id: randomUUID(),
          sender: t.f.operation.sender,
          policyHash: publication.policy_hash,
          policyRevision: publication.revision,
        },
      );
    await enqueue();
    await tick();
    expect(work).toHaveBeenCalledTimes(2);
    await tick();
    expect(work).toHaveBeenCalledTimes(3);
    await t.f.db.onboardingStore.transaction((state) => {
      for (const batch of Object.values(state.userOperationBatches!))
        batch.stage = 'complete';
    });

    const store = t.f.onboarding.store;
    const read = store.read!.bind(store);
    let sampled!: () => void;
    const idleRead = new Promise<void>((resolve) => {
      sampled = resolve;
    });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(store, 'read').mockImplementationOnce(async (operation) => {
      const result = await read(operation);
      sampled();
      await pending;
      return result;
    });
    const checking = tick();
    try {
      await idleRead;
      await enqueue();
    } finally {
      release();
      await checking;
    }
    await tick();
    expect(work).toHaveBeenCalledTimes(5);
    await tick();
    expect(work).toHaveBeenCalledTimes(6);
    expect(t.broadcasts).toBe(0);
    expect(t.f.state.signs).toBe(0);
  } finally {
    await runtime.close();
    await t.runtime.close();
  }
});

async function atomicFillFixture(receiptStatus = '0x1', maximum = '100000000') {
  const t = await bootstrap('100000000', 0, 0, receiptStatus, true);
  await t.runtime.prepareFundingAddress(t.f.operatorContext, t.applicationId);
  const order = atomicOrderFixture(Math.floor(Date.now() / 1000));
  order.policy.maximumFillCostWei = maximum;
  t.config.uniswapXOrders = {
    enabled: true,
    policy: order.policy,
    apiKey: { env: 'OFFLINE_UNISWAP' },
  };
  const beforeEffect = vi.fn(async () => {});
  const input = {
    applicationId: t.applicationId,
    orderId: randomUUID(),
    encodedOrder: order.encode(),
    signature: '0x' + '12'.repeat(65),
    review: reviewAtomicInputFeeOrder(
      order.encode(),
      order.encodedRoute(),
      order.safe,
      order.policy,
    ),
    beforeEffect,
  };
  return { t, order, input };
}
it('bounds and journals the fixed atomic fill transaction under the shared funding nonce', async () => {
  const { t, order, input } = await atomicFillFixture();
  const sending = t.runtime.fillAtomicOrder(input);
  void sending.catch(() => undefined);
  await t.didDispatch;
  t.include();
  await sending;
  expect(t.submitted).toHaveLength(1);
  const transaction = t.submitted[0];
  expect(transaction.to?.toLowerCase()).toBe(
    order.policy.filler.address.toLowerCase(),
  );
  expect(transaction.value).toBe(0n);
  const decoded = atomicInputFeeFillerInterface.decodeFunctionData(
    'fill',
    transaction.data,
  );
  expect(decoded.signedOrder.order).toBe(input.encodedOrder);
  expect(decoded.signedOrder.sig).toBe(input.signature);
  expect(decoded.orderHash).toBe(input.review.witnessHash);
  expect(input.beforeEffect.mock.calls.length).toBeGreaterThanOrEqual(3);
  const retained = (await t.stored())!.transactions;
  expect(retained[0]).toMatchObject({
    purpose: 'atomic-order-fill-' + input.orderId,
    nonce: 0,
    included: true,
    settled: true,
  });
  expect(retained[0].raw).not.toBe(transaction.serialized);
  await t.createRuntime().fillAtomicOrder(input);
  expect(t.broadcasts).toBe(1);
  expect((await t.stored())!.transactions).toHaveLength(1);
});
it('denies an atomic fill above its native cost ceiling before gas signing', async () => {
  const { t, input } = await atomicFillFixture('0x1', '1');
  await expect(t.runtime.fillAtomicOrder(input)).rejects.toMatchObject({
    code: 'wallet_authorization_denied',
  });
  expect(t.broadcasts).toBe(0);
  expect((await t.stored())!.transactions).toHaveLength(0);
});
it('settles a canonically reverted atomic gas nonce without reporting a successful fill', async () => {
  const { t, input } = await atomicFillFixture('0x0');
  const sending = t.runtime.fillAtomicOrder(input);
  void sending.catch(() => undefined);
  await t.didDispatch;
  t.include();
  await expect(sending).rejects.toMatchObject({
    code: 'wallet_provider_rejected',
  });
  expect((await t.stored())!.transactions[0]).toMatchObject({
    included: true,
    settled: true,
    reverted: true,
  });
  await expect(t.createRuntime().fillAtomicOrder(input)).rejects.toMatchObject({
    code: 'wallet_provider_rejected',
  });
  expect(t.broadcasts).toBe(1);
});
it('denies altered atomic review and revoked authority before any gas transaction', async () => {
  const { t, input } = await atomicFillFixture();
  const changed = structuredClone({ ...input, beforeEffect: undefined });
  changed.review.fee.amountUnits = '101';
  await expect(
    t.runtime.fillAtomicOrder({ ...changed, beforeEffect: input.beforeEffect }),
  ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
  input.beforeEffect.mockRejectedValue(new Error('offline authority revoked'));
  await expect(t.runtime.fillAtomicOrder(input)).rejects.toThrow(
    'offline authority revoked',
  );
  expect(t.broadcasts).toBe(0);
  expect((await t.stored())!.transactions).toHaveLength(0);
});
