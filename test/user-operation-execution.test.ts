import { canonicalHash } from '../src/domain/canonical.js';
import { randomUUID } from 'node:crypto';
import { StorageConnection } from '../src/storage/connection.js';
import { rpcCapacity } from '../src/execution/rpc-capacity.js';
import { WalletProviderError } from '../src/domain/signing.js';
import type { UserOperationV07 } from '../src/sponsorship/user-operation.js';
import { NetworkFeeLimitError } from '../src/execution/network-fees.js';
import { pendingFunding } from '../src/sponsorship/funding.js';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { Wallet, toQuantity, ZeroAddress } from 'ethers';
import { fixture } from './helpers/safe-4337.js';
import { WalletCallsService } from '../src/wallet-calls/service.js';
import {
  UserOperationExecutionCoordinator,
  UserOperationWalletCallsDriver,
  userOperationExecutionBinding,
  packedUserOperation,
  signedUserOperationHash,
  type SignedUserOperationV07,
  type BundlerConfigurationV07,
} from '../src/sponsorship/index.js';
import {
  UserOperationReceiptObserver,
  entryPointV07Interface as ep,
} from '../src/sponsorship/receipts.js';
import { Safe4337Verifier } from '../src/sponsorship/verifier.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const bundler: BundlerConfigurationV07 = {
  profile: 'safe4337-bundler-v07',
  url: 'https://bundler.example.test/rpc',
  maxLogRange: 100,
};
const txHash = '0x' + 'c'.repeat(64),
  blockHash = '0x' + 'b'.repeat(64);
async function setup(
  lifetimeBudgetWei = '10000000',
  native = false,
  single = false,
  networkFees?: () => Promise<{
    maxFeePerGas: string;
    maxPriorityFeePerGas: string;
  }>,
  estimate?: (operation: UserOperationV07) => Promise<UserOperationV07>,
  options: {
    durable?: boolean;
    preparation?: (work: () => Promise<void>) => Promise<void | boolean>;
    aggregateReads?: boolean;
  } = {},
) {
  const nativeRecipient = native ? Wallet.createRandom().address : undefined;
  const f = await fixture((c) => {
    c.submissionBinding = userOperationExecutionBinding(bundler);
    if (single) {
      c.acceptance.rpcVerification = 'single';
      c.acceptance.rpcUrls = [c.acceptance.rpcUrls[0]];
    }
    if (options.aggregateReads) c.acceptance.aggregateReads = true;
    c.sponsors[0].lifetimeBudgetWei = lifetimeBudgetWei;
  }, nativeRecipient);
  (f.context.principal.scopes as string[]).push(
    'wallet:execute',
    'wallet:execute:read',
  );
  const s = {
    sends: 0,
    lost: false,
    paymasterFundingRejected: false,
    included: false,
    includedNonce: undefined as string | undefined,
    success: true,
    finalized: false,
    confidenceUnavailable: false,
    confidenceContradictory: false,
    reorg: false,
    badPayload: false,
    badCost: false,
    mismatch: false,
    hint: false,
    aggregated: false,
    noEvent: false,
    recoveryRequest: undefined as typeof fetch | undefined,
    operation: undefined as SignedUserOperationV07 | undefined,
  };
  const from = Wallet.createRandom().address,
    other = Wallet.createRandom().address;
  function evidence() {
    const op = s.operation!,
      hash = signedUserOperationHash(op, f.config.acceptance.domain);
    const common = {
      transactionHash: txHash,
      blockHash,
      blockNumber: '0x64',
      removed: false,
    };
    const event = (h: string, sender: string, nonce = op.nonce) => ({
      address: f.config.acceptance.entryPoint.address,
      ...ep.encodeEventLog(ep.getEvent('UserOperationEvent')!, [
        h,
        sender,
        op.paymaster,
        nonce,
        s.success,
        s.badCost ? 1000000000 : 1000,
        100,
      ]),
    });
    const previous = { ...op, sender: other },
      next = { ...op, sender: other, nonce: '0x1' };
    const logs = [
      {
        address: f.config.acceptance.entryPoint.address,
        ...ep.encodeEventLog(ep.getEvent('BeforeExecution')!, []),
      },
      { address: other, topics: [], data: '0x1111' },
      event(
        signedUserOperationHash(previous, f.config.acceptance.domain),
        other,
      ),
      { address: f.input.calls[0].to, topics: [], data: '0x2222' },
      event(s.noEvent ? '0x' + 'f'.repeat(64) : hash, op.sender),
      { address: other, topics: [], data: '0x3333' },
      event(
        signedUserOperationHash(next, f.config.acceptance.domain),
        other,
        next.nonce,
      ),
    ].map((l, i) => ({ ...l, ...common, logIndex: toQuantity(i) }));
    const packed = packedUserOperation(op);
    if (s.badPayload) packed.signature = '0x' + '00'.repeat(77);
    const operations = [
      packedUserOperation(previous),
      packed,
      packedUserOperation(next),
    ];
    return {
      logs,
      receipt: {
        ...common,
        to: f.config.acceptance.entryPoint.address,
        from,
        status: '0x1',
        gasUsed: '0xffff',
        logs,
      },
      tx: {
        hash: txHash,
        blockHash,
        blockNumber: '0x64',
        to: f.config.acceptance.entryPoint.address,
        from,
        chainId: '0x14a34',
        value: '0x0',
        input: s.aggregated
          ? ep.encodeFunctionData('handleAggregatedOps', [
              [
                {
                  userOps: operations,
                  aggregator: ZeroAddress,
                  signature: '0x',
                },
              ],
              from,
            ])
          : ep.encodeFunctionData('handleOps', [operations, from]),
      },
    };
  }
  const request = (async (url, options) => {
    const body = JSON.parse(String(options?.body)),
      { method, params } = body;
    const origin = new URL(String(url)).origin;
    const included =
      s.included &&
      (!s.includedNonce || s.includedNonce === s.operation?.nonce);
    let result: unknown;
    if (origin === 'https://bundler.example.test') {
      if (method === 'eth_chainId') result = '0x14a34';
      else if (method === 'eth_supportedEntryPoints')
        result = [f.config.acceptance.domain.entryPoint];
      else if (method === 'eth_sendUserOperation') {
        s.sends++;
        s.operation = params[0];
        if (s.lost) throw new Error('Lost reply');
        if (s.paymasterFundingRejected)
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32508, message: 'Paymaster deposit too low' },
          });
        result = signedUserOperationHash(
          s.operation!,
          f.config.acceptance.domain,
        );
      } else if (method === 'eth_getUserOperationReceipt')
        result = s.hint
          ? { userOpHash: params[0], receipt: { transactionHash: txHash } }
          : null;
      else throw new Error('Unexpected bundler method');
    } else if (s.recoveryRequest) return s.recoveryRequest(url, options);
    else if (
      method === 'eth_getBlockByNumber' &&
      ['safe', 'finalized'].includes(params[0])
    ) {
      if (s.confidenceUnavailable) result = null;
      else
        result = {
          number: s.confidenceContradictory
            ? '0x65'
            : s.finalized
              ? '0x64'
              : '0x63',
          hash: blockHash,
        };
    } else if (
      method === 'eth_getBlockByNumber' &&
      params[0] === '0x64' &&
      s.reorg
    )
      result = { number: '0x64', hash: '0x' + 'f'.repeat(64) };
    else if (method === 'eth_getLogs')
      result = included
        ? [
            {
              transactionHash: txHash,
              address: f.config.acceptance.entryPoint.address,
              topics: [
                ep.getEvent('UserOperationEvent')!.topicHash,
                signedUserOperationHash(
                  s.operation!,
                  f.config.acceptance.domain,
                ),
              ],
            },
          ]
        : [];
    else if (method === 'eth_getTransactionReceipt')
      result = included ? evidence().receipt : null;
    else if (method === 'eth_getTransactionByHash')
      result = included ? evidence().tx : null;
    else return f.request(url, options);
    if (
      s.mismatch &&
      origin === 'https://secondary.example.test' &&
      method === 'eth_getTransactionReceipt'
    )
      (result as { logs: { data: string }[] }).logs[3].data = '0x4444';
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: body.id, result }),
    );
  }) as typeof fetch;
  const compose = () => {
    const execution = new UserOperationExecutionCoordinator(
      f.actions,
      f.db,
      f.service,
      bundler,
      async () => 'Bearer offline',
      request,
    );
    const {
      callGasLimit,
      verificationGasLimit,
      preVerificationGas,
      maxFeePerGas,
      maxPriorityFeePerGas,
    } = f.operation;
    const driver = new UserOperationWalletCallsDriver(
      f.actions,
      f.db,
      execution,
      {
        gas: {
          callGasLimit,
          verificationGasLimit,
          preVerificationGas,
          maxFeePerGas,
          maxPriorityFeePerGas,
        },
        ...(options.durable ? {} : { maxDepthPerSafe: 3, maxWaitSeconds: 60 }),
        pollIntervalSeconds: 5,
      },
      networkFees,
      options.preparation,
      estimate,
    );
    return {
      execution,
      driver,
      calls: new WalletCallsService(f.actions, driver),
    };
  };
  let ports = compose();
  const submit = (id = 'batch') =>
    ports.calls.request(
      f.context.principal,
      f.input.account_id,
      'wallet_sendCalls',
      [
        {
          id,
          version: '2.0.0',
          atomicRequired: true,
          capabilities: { applicationAction: f.input.application_action },
          chainId: '0x14a34',
          calls: (nativeRecipient
            ? [{ to: nativeRecipient, value: '4', data: '0x' }]
            : f.input.calls
          ).map((c) => ({
            ...c,
            value: toQuantity(c.value),
          })),
        },
      ],
    );
  const status = () =>
    ports.calls.request(
      f.context.principal,
      f.input.account_id,
      'wallet_getCallsStatus',
      ['batch'],
    );
  return {
    f,
    s,
    request,
    get ports() {
      return ports;
    },
    submit,
    status,
    nextHead(nonce: number) {
      f.state.nonce = nonce;
      f.state.mutate = (method, result, params) =>
        method === 'eth_getBlockByNumber' &&
        (params[0] === 'latest' || params[0] === '0x65')
          ? { number: '0x65', hash: '0x' + 'd'.repeat(64) }
          : result;
    },
    async restart() {
      await f.restart();
      ports = compose();
    },
  };
}

describe('ERC-4337 wallet calls durable submission and independent receipt recovery', () => {
  it.each(['unavailable', 'contradictory'] as const)(
    'keeps verified inclusion available when confidence tags are %s',
    async (confidence) => {
      const t = await setup();
      await t.submit();
      await t.ports.driver.runOnce();
      t.s.included = true;
      t.s.confidenceUnavailable = confidence === 'unavailable';
      t.s.confidenceContradictory = confidence === 'contradictory';
      await t.ports.driver.runOnce();
      expect(await t.status()).toMatchObject({ status: 200 });
      const plan = await t.f.onboarding.store.transaction(
        (state) => Object.values(state.userOperationExecutions!)[0],
      );
      expect(plan.observation.state).toBe('included');
      expect(await t.ports.execution.finalityHint()).toBe(0n);
      expect(t.s.sends).toBe(1);
      expect(t.f.state.signs).toBe(1);
    },
  );

  it('reads terminal receipt evidence after a signing-profile change without redispatch and denies pending or foreign history', async () => {
    const t = await setup();
    await t.submit();
    await t.ports.driver.runOnce();
    t.s.included = true;
    t.s.finalized = true;
    await t.ports.driver.runOnce();
    const plan = await t.f.onboarding.store.transaction(
      (state) => Object.values(state.userOperationExecutions!)[0],
    );
    expect(plan.observation.state).toBe('finalized');
    t.f.config.acceptance.domain.entryPointVersion = '0.9';
    await t.restart();
    await expect(t.ports.execution.load(plan.operationId)).rejects.toThrow();
    const retained = await t.ports.execution.readRetained(
      t.f.context.principal,
      plan.operationId,
    );
    expect(retained.observation.receipt?.status).toBe('0x1');
    expect(((await t.status()) as { status: number }).status).toBe(200);
    await expect(
      t.ports.execution.readRetained(
        { ...t.f.context.principal, subject: 'another-user' },
        plan.operationId,
      ),
    ).rejects.toThrow();
    await t.f.onboarding.store.transaction((state) => {
      state.userOperationExecutions![plan.operationId].observation.state =
        'pending';
    });
    await expect(
      t.ports.execution.readRetained(t.f.context.principal, plan.operationId),
    ).rejects.toThrow();
    expect(t.s.sends).toBe(1);
    expect(t.f.state.signs).toBe(1);
  });
  it('settles bounded historical pages without the four-per-minute ceiling', async () => {
    const t = await setup();
    await t.submit();
    await t.ports.driver.runOnce();
    t.s.included = true;
    await t.ports.driver.runOnce();
    const plan = await t.f.onboarding.store.transaction((state) => {
      const batch = Object.values(state.userOperationBatches!)[0];
      const plan = state.userOperationExecutions![batch.operationId!];
      for (let i = 0; i < 100; i++) {
        const id = 'historical-' + i.toString().padStart(3, '0');
        state.userOperationBatches![id] = { ...batch, id, operationId: id };
        state.userOperationExecutions![id] = { ...plan, operationId: id };
      }
      return plan;
    });
    t.s.finalized = true;
    const refresh = vi
      .spyOn(t.ports.execution, 'refreshSettlement')
      .mockImplementation(async (operationId) => ({
        ...plan,
        operationId,
        observation: { ...plan.observation, state: 'finalized' },
      }));
    expect(await t.ports.driver.settleOnce()).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(100);
    expect(await t.ports.driver.settleOnce()).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(101);
    expect(await t.ports.driver.settleOnce()).toBe(false);
    expect(t.s.sends).toBe(1);
    expect(t.f.state.signs).toBe(1);
  });

  it('reports successful inclusion after a refresh slower than 250 ms, including after a five-second polling gap', async () => {
    const t = await setup();
    await t.submit();
    await t.ports.driver.runOnce();
    t.s.included = true;
    const refresh = t.ports.execution.refresh.bind(t.ports.execution);
    vi.spyOn(t.ports.execution, 'refresh').mockImplementation(async (id) => {
      await new Promise((resolve) => setTimeout(resolve, 350));
      return refresh(id);
    });
    expect(await t.status()).toMatchObject({ status: 200 });
    await t.f.onboarding.store.transaction((state) => {
      const plan = Object.values(state.userOperationExecutions!)[0];
      plan.observation.observedAt = new Date(Date.now() - 5000).toISOString();
    });
    expect(await t.status()).toMatchObject({ status: 200 });
    expect(t.s.sends).toBe(1);
  });
  it('bounds a stalled status refresh and does not expose an old successful receipt', async () => {
    const t = await setup();
    await t.submit();
    await t.ports.driver.runOnce();
    t.s.included = true;
    expect(await t.status()).toMatchObject({ status: 200 });
    await t.f.onboarding.store.transaction((state) => {
      Object.values(state.userOperationExecutions!)[0].observation.observedAt =
        new Date(Date.now() - 5000).toISOString();
    });
    let started!: () => void;
    const refreshing = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(t.ports.execution, 'refresh').mockImplementation(() => {
      started();
      return new Promise(() => undefined);
    });
    vi.useFakeTimers();
    try {
      const status = t.status();
      await refreshing;
      await vi.advanceTimersByTimeAsync(3000);
      expect(await status).toMatchObject({ status: 100 });
      expect(t.s.sends).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('settles historical inclusion after fee terms change and access is revoked without new financial effects', async () => {
    const t = await setup();
    await t.submit();
    await t.ports.driver.runOnce();
    t.s.included = true;
    await t.ports.driver.runOnce();
    const before = await t.f.onboarding.store.transaction(
      (s) => Object.values(s.userOperationExecutions!)[0],
    );
    const reservation = () => ({
      balanceWei: '10000000',
      blockNumber: '0x64',
      checkedAt: new Date().toISOString(),
      maximumPendingWei: '10000000',
      maximumPendingOperations: 1,
      accountingOnly: true,
    });
    const costWei = t.f.db.sponsorship.load(before.operationId)!.maximumCostWei;
    expect(() =>
      pendingFunding(
        [{ costWei, observation: before.observation }],
        reservation(),
        '1',
      ),
    ).toThrow();
    t.f.config.sponsors[0].lifetimeBudgetWei = '20000000';
    await t.restart();
    await t.f.onboarding.store.transaction((s) => {
      s.grants[t.f.grant.grant_id!].state = 'revoked';
    });
    await expect(
      t.ports.execution.load(before.operationId),
    ).rejects.toBeDefined();
    await expect(
      t.ports.execution.execute(t.f.context, before.operationId),
    ).rejects.toBeDefined();
    t.s.finalized = true;
    expect(await t.ports.driver.settleOnce()).toBe(true);
    const after = await t.f.onboarding.store.transaction((s) => ({
      plan: s.userOperationExecutions![before.operationId],
      batch: Object.values(s.userOperationBatches!)[0],
    }));
    expect(after.plan.observation.state).toBe('finalized');
    expect(after.batch.stage).toBe('complete');
    expect(
      pendingFunding(
        [{ costWei, observation: after.plan.observation }],
        reservation(),
        '1',
      ),
    ).toBe(1n);
    expect(t.s.sends).toBe(1);
    expect(t.f.state.signs).toBe(1);
    expect(t.f.state.posts).toBe(2);
    await expect(t.status()).rejects.toBeDefined();
  });
  it.each([
    'mismatch',
    'reorg',
    'badPayload',
    'badCost',
    'tampered-plan',
    'no-dispatch',
    'retired-worker',
    'not-finalized',
    'other-account',
  ] as const)(
    'retains historical funding reservations when settlement is unsafe: %s',
    async (failure) => {
      const t = await setup();
      await t.submit();
      await t.ports.driver.runOnce();
      t.s.included = true;
      await t.ports.driver.runOnce();
      t.f.config.sponsors[0].lifetimeBudgetWei = '20000000';
      if (failure === 'other-account')
        t.f.config.basePolicy.accounts[0].accountId = 'another-account';
      await t.restart();
      t.s.finalized = failure !== 'not-finalized';
      if (['mismatch', 'reorg', 'badPayload', 'badCost'].includes(failure))
        t.s[failure as 'mismatch' | 'reorg' | 'badPayload' | 'badCost'] = true;
      else
        await t.f.onboarding.store.transaction((s) => {
          const plan = Object.values(s.userOperationExecutions!)[0];
          if (failure === 'tampered-plan') plan.operation.callData = '0x1234';
          if (failure === 'no-dispatch') delete plan.dispatch;
          if (failure === 'retired-worker')
            s.deploymentBindings!['service-v1'].activeRevision = 'retired';
        });
      await t.ports.driver.settleOnce();
      const plan = await t.f.onboarding.store.transaction(
        (s) => Object.values(s.userOperationExecutions!)[0],
      );
      expect(plan.observation.state).not.toBe('finalized');
      expect(() =>
        pendingFunding(
          [{ costWei: '1', observation: plan.observation }],
          {
            balanceWei: '100',
            blockNumber: '0x64',
            checkedAt: new Date().toISOString(),
            maximumPendingWei: '100',
            maximumPendingOperations: 1,
            accountingOnly: true,
          },
          '1',
        ),
      ).toThrow();
      expect(t.s.sends).toBe(1);
      expect(t.f.state.signs).toBe(1);
      expect(t.f.state.posts).toBe(2);
    },
  );
  it('verifies the complete operation with one explicitly configured RPC source', async () => {
    const t = await setup('10000000', false, true);
    t.s.mismatch = true;
    await t.submit();
    await t.ports.driver.runOnce();
    t.s.included = true;
    expect(await t.status()).toMatchObject({ status: 200 });
    t.s.badCost = true;
    expect(await t.status()).toMatchObject({ status: 100 });
    expect(t.s.sends).toBe(1);
  });
  it('advertises the accepted server paymaster and queues without financial effects', async () => {
    const t = await setup();
    expect(
      await t.ports.calls.request(
        t.f.context.principal,
        t.f.input.account_id,
        'wallet_getCapabilities',
        [t.f.config.basePolicy.accounts[0].address],
      ),
    ).toMatchObject({ '0x14a34': { paymasterService: { supported: true } } });
    await t.submit();
    expect(await t.status()).toMatchObject({ status: 100 });
    expect(t.s.sends + t.f.state.posts + t.f.state.signs).toBe(0);
    await expect(t.submit()).rejects.toMatchObject({ code: 5720 });
    expect(() =>
      t.ports.driver.acceptPaymaster({ url: 'https://attacker.example.test' }),
    ).toThrow();
    expect(() =>
      t.ports.driver.acceptPaymaster({
        url: t.f.config.paymaster.url,
        context: { owner: 'private' },
      }),
    ).toThrow();
    expect(() =>
      t.ports.driver.acceptPaymaster({
        url: t.f.config.paymaster.url,
        context: {},
      }),
    ).not.toThrow();
  });
  it('dispatches once, recovers a lost reply across restart and isolates per-operation logs', async () => {
    const t = await setup();
    t.s.lost = true;
    await t.submit();
    await t.ports.driver.runOnce();
    expect(t.s.sends).toBe(1);
    expect(t.f.state.posts).toBe(2);
    expect(t.f.state.signs).toBe(1);
    expect(await t.status()).toMatchObject({ status: 100 });
    await t.restart();
    await t.ports.driver.runOnce();
    expect(t.s.sends).toBe(1);
    t.s.included = true;
    expect(await t.status()).toMatchObject({
      status: 200,
      receipts: [{ gasUsed: '0x64', logs: [{ data: '0x2222' }] }],
    });
    const result = (await t.status()) as { receipts: { logs: unknown[] }[] };
    expect(result.receipts[0].logs).toHaveLength(1);
    t.s.finalized = true;
    await t.ports.driver.runOnce();
    const plans = await t.f.onboarding.store.transaction((s) =>
      Object.values(s.userOperationExecutions ?? {}),
    );
    expect(plans[0].observation.state).toBe('finalized');
    expect(plans[0].dispatch?.state).toBe('unknown');
    expect(plans[0].observation.actualGasCost).toBe('1000');
    expect(t.s.sends).toBe(1);
  });
  it('retries the same signed operation after an explicit paymaster funding rejection', async () => {
    const t = await setup();
    t.s.paymasterFundingRejected = true;
    await t.submit();
    await t.ports.driver.runOnce();
    const { batch, plan } = await t.f.onboarding.store.transaction((state) => {
      const batch = Object.values(state.userOperationBatches!)[0];
      return {
        batch,
        plan: state.userOperationExecutions![batch.operationId!],
      };
    });
    expect(batch.stage).toBe('blocked');
    expect(plan.dispatch).toBeUndefined();
    expect(t.s.sends).toBe(1);
    const budgetId = t.f.db.sponsorship.load(plan.operationId)!.gasBudgetId;
    const budget = await t.f.db.budget(budgetId);

    await t.restart();
    t.s.paymasterFundingRejected = false;
    t.f.state.consent = false;
    await expect(
      t.ports.execution.execute(batch.context, plan.operationId),
    ).rejects.toThrow('wallet_authorization_denied');
    expect(t.s.sends).toBe(1);
    t.f.state.consent = true;
    await t.ports.driver.runOnce();
    expect(t.s.sends).toBe(2);
    expect(t.s.operation).toEqual(plan.operation);
    expect(t.f.state.posts).toBe(2);
    expect(t.f.state.signs).toBe(1);
    expect(await t.f.db.budget(budgetId)).toEqual(budget);
    t.s.included = true;
    expect(await t.status()).toMatchObject({ status: 200 });
    expect(t.s.sends).toBe(2);
  });
  it('uses UserOperationEvent failure even when the outer bundle succeeded', async () => {
    const t = await setup();
    await t.submit();
    await t.ports.driver.runOnce();
    t.s.included = true;
    t.s.success = false;
    expect(await t.status()).toMatchObject({
      status: 500,
      receipts: [{ status: '0x0' }],
    });
  });
  it.each(['badPayload', 'badCost', 'mismatch'] as const)(
    'does not confirm invalid independent evidence: %s',
    async (key) => {
      const t = await setup();
      await t.submit();
      await t.ports.driver.runOnce();
      t.s.included = true;
      t.s[key] = true;
      expect(await t.status()).toMatchObject({ status: 100 });
      expect(t.s.sends).toBe(1);
      t.s[key] = false;
      expect(await t.status()).toMatchObject({ status: 200 });
    },
  );
  it.each([
    { advances: true, cached: false },
    { advances: false, cached: false },
    { advances: true, cached: true },
    { advances: false, cached: true },
  ])(
    'confirms a hinted receipt above the sampled head (head advances $advances, cached proof $cached)',
    async ({ advances, cached }) => {
      vi.useFakeTimers({ toFake: ['Date', 'performance'] });
      const t = await setup('10000000', false, true, undefined, undefined, {
        aggregateReads: cached,
      });
      await t.submit();
      await t.ports.driver.runOnce();
      const plan = await t.f.onboarding.store.transaction(
        (state) => Object.values(state.userOperationExecutions!)[0],
      );
      t.s.included = true;
      const observer = new UserOperationReceiptObserver(
        t.f.config.acceptance,
        bundler.maxLogRange,
        t.request,
      );
      if (cached) {
        await expect(
          observer.observe(plan, '10000000', txHash),
        ).resolves.toMatchObject({ state: 'included' });
        await vi.advanceTimersByTimeAsync(251);
      }
      let headReads = 0;
      t.f.state.mutate = (method, result, params) => {
        if (method !== 'eth_getBlockByNumber' || params[0] !== 'latest')
          return result;
        headReads++;
        return advances && headReads > 1
          ? result
          : { number: '0x63', hash: '0x' + 'a'.repeat(64) };
      };
      const observed = observer.observe(plan, '10000000', txHash);
      if (advances)
        await expect(observed).resolves.toMatchObject({
          state: 'included',
          receipt: { blockHash, blockNumber: '0x64', transactionHash: txHash },
        });
      else
        await expect(observed).rejects.toMatchObject({
          code: 'wallet_attempt_unavailable',
        });
      expect(headReads).toBe(2);
      expect(t.s.sends).toBe(1);
    },
  );
  it('verifies the successor nonce against the head refreshed during inclusion', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    const t = await setup('10000000', false, true, undefined, undefined, {
      aggregateReads: true,
    });
    await t.submit();
    await t.ports.driver.runOnce();
    const plan = await t.f.onboarding.store.transaction(
      (state) => Object.values(state.userOperationExecutions!)[0],
    );
    await vi.advanceTimersByTimeAsync(251);
    t.s.included = true;
    t.f.state.nonce = 1;
    let headReads = 0;
    t.f.state.mutate = (method, result, params) => {
      if (method === 'eth_getBlockByNumber' && params[0] === 'latest')
        return ++headReads === 1
          ? { number: '0x63', hash: '0x' + 'a'.repeat(64) }
          : result;
      if (method === 'eth_call' && params[1] === '0x63' && params.length === 3)
        return '0x' + '0'.repeat(64);
      return result;
    };
    const observer = new UserOperationReceiptObserver(
      t.f.config.acceptance,
      bundler.maxLogRange,
      t.request,
    );
    await expect(
      observer.observe(plan, '10000000', txHash),
    ).resolves.toMatchObject({ state: 'included' });
    const verifier = new Safe4337Verifier(t.f.config.acceptance, t.request);
    await expect(
      verifier.verify(plan.intent, t.f.wallet.address, '0x1'),
    ).resolves.toBe('1');
    await expect(
      verifier.verify(plan.intent, t.f.wallet.address, '0x2'),
    ).rejects.toMatchObject({ code: 'wallet_authorization_denied' });
    expect(headReads).toBe(2);
    expect(t.s.sends).toBe(1);
  });
  it('demotes a reorged receipt and recovers without another submission', async () => {
    const t = await setup();
    await t.submit();
    await t.ports.driver.runOnce();
    t.s.included = true;
    expect(await t.status()).toMatchObject({ status: 200 });
    t.s.reorg = true;
    expect(await t.status()).toMatchObject({ status: 100 });
    t.s.reorg = false;
    expect(await t.status()).toMatchObject({ status: 200 });
    expect(t.s.sends).toBe(1);
  });
  it('does not sign, sponsor or submit again when workers overlap', async () => {
    const t = await setup();
    await t.submit();
    await Promise.all([t.ports.driver.runOnce(), t.ports.driver.runOnce()]);
    await t.ports.driver.runOnce();
    expect(t.s.sends).toBe(1);
    expect(t.f.state.signs).toBe(1);
    expect(t.f.state.posts).toBe(2);
  });
  it('releases FIFO at canonical inclusion and blocks status access from a different subject', async () => {
    const t = await setup('10000000', false, true, undefined, undefined, {
      aggregateReads: true,
    });
    await t.submit();
    await t.submit('second');
    await t.ports.driver.runOnce();
    await t.ports.driver.runOnce();
    expect(t.s.sends).toBe(1);
    await expect(
      t.ports.calls.request(
        { ...t.f.context.principal, subject: 'stranger' },
        t.f.input.account_id,
        'wallet_getCallsStatus',
        ['batch'],
      ),
    ).rejects.toBeDefined();
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    await vi.advanceTimersByTimeAsync(250);
    t.s.included = true;
    await t.ports.driver.runOnce();
    const first = await t.f.onboarding.store.transaction((s) =>
      Object.values(s.userOperationBatches ?? {}).find(
        (e) => e.metadata.id === 'batch',
      ),
    );
    expect(first?.stage).toBe('included');
    const executionTimings = [
      first?.timings?.sponsorship_started_at,
      first?.timings?.paymaster_signed_at,
      first?.timings?.signing_started_at,
      first?.timings?.signed_at,
      first?.timings?.submission_started_at,
      first?.timings?.accepted_at,
      first?.timings?.included_at,
    ];
    const parsedTimings = executionTimings.map((value) =>
      Date.parse(value ?? ''),
    );
    expect(parsedTimings.every(Number.isFinite)).toBe(true);
    expect(parsedTimings).toEqual(
      [...parsedTimings].sort((left, right) => left - right),
    );
    expect(t.s.finalized).toBe(false);
    expect(await t.status()).toMatchObject({ status: 200 });
    // Removing the predecessor's canonical receipt prevents the next account nonce from dispatching.
    t.s.reorg = true;
    await t.ports.driver.runOnce();
    expect(t.s.sends).toBe(1);
    const duringReorg = await t.f.onboarding.store.transaction((s) =>
      Object.values(s.userOperationBatches!),
    );
    expect(
      duringReorg.find((batch) => batch.metadata.id === 'batch')?.stage,
    ).toBe('processing');
    expect(
      duringReorg.find((batch) => batch.metadata.id === 'second')?.stage,
    ).toBe('queued');
    expect(
      duringReorg.find((batch) => batch.metadata.id === 'second')?.retryCount,
    ).toBeUndefined();
    await t.restart();
    await t.ports.driver.runOnce();
    expect(t.s.sends).toBe(1);
    t.s.reorg = false;
    t.nextHead(1);
    await vi.advanceTimersByTimeAsync(250);
    await t.ports.driver.runOnce();
    await t.ports.driver.runOnce();
    expect(t.s.sends).toBe(2);
    expect(t.s.operation?.nonce).toBe('0x1');
  });
  it('tracks a dispatched successor without writing a duplicate predecessor observation', async () => {
    const t = await setup('10000000', false, true, undefined, undefined, {
      aggregateReads: true,
    });
    await t.submit();
    await t.submit('second');
    await t.ports.driver.runOnce(undefined, false);
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    t.nextHead(1);
    await vi.advanceTimersByTimeAsync(250);
    t.s.included = true;
    t.s.includedNonce = '0x0';
    await t.ports.driver.runOnce(undefined, false);
    await t.ports.driver.runOnce(undefined, false);
    expect(t.s.sends).toBe(2);
    t.s.included = false;
    const observations = () =>
      t.f.onboarding.store.transaction((state) =>
        Object.values(state.userOperationExecutions!)
          .sort((a, b) => Number(a.operation.nonce) - Number(b.operation.nonce))
          .map(({ observation, observationRevision }) => ({
            state: observation.state,
            revision: observationRevision,
          })),
      );
    const before = await observations();
    await t.ports.driver.runOnce(undefined, false);
    expect(await observations()).toEqual([
      before[0],
      { state: 'pending', revision: before[1].revision + 1 },
    ]);
    t.s.reorg = true;
    await vi.advanceTimersByTimeAsync(250);
    await t.ports.driver.runOnce(undefined, false);
    expect(await observations()).toEqual([
      { state: 'reorged', revision: before[0].revision + 1 },
      { state: 'pending', revision: before[1].revision + 1 },
    ]);
    expect(t.s.sends).toBe(2);
  });
  it('accepts the exact operation inside handleAggregatedOps with no aggregator', async () => {
    const t = await setup();
    await t.submit();
    await t.ports.driver.runOnce();
    t.s.included = true;
    t.s.aggregated = true;
    expect(await t.status()).toMatchObject({ status: 200 });
  });
  it('does not trust a bundler receipt hint without the exact on-chain operation event', async () => {
    const t = await setup();
    await t.submit();
    await t.ports.driver.runOnce();
    t.s.hint = true;
    expect(await t.status()).toMatchObject({ status: 100 });
    t.s.included = true;
    t.s.noEvent = true;
    expect(await t.status()).toMatchObject({ status: 100 });
    expect(t.s.sends).toBe(1);
  });
  it('keeps shared reservations and the mechanism lock after uncertain dispatch and reversion', async () => {
    const t = await setup();
    t.s.lost = true;
    await t.submit();
    await t.ports.driver.runOnce();
    const before = await t.f.onboarding.store.transaction((s) => s.budgets);
    t.s.included = true;
    t.s.success = false;
    t.s.finalized = true;
    expect(await t.status()).toMatchObject({ status: 500 });
    expect(await t.f.onboarding.store.transaction((s) => s.budgets)).toEqual(
      before,
    );
    expect(t.s.sends).toBe(1);
  });
  it('recovers existing evidence after financial consent is withdrawn, but denies a revoked read grant', async () => {
    const t = await setup();
    await t.submit();
    await t.ports.driver.runOnce();
    t.f.state.consent = false;
    t.s.included = true;
    expect(await t.status()).toMatchObject({ status: 200 });
    await t.ports.driver.runOnce();
    expect(t.s.sends).toBe(1);
    await t.f.onboarding.store.transaction((s) => {
      s.grants[t.f.grant.grant_id!].state = 'revoked';
    });
    await expect(t.status()).rejects.toBeDefined();
  });
  it('denies missing current sponsorship consent before financial effects', async () => {
    const t = await setup();
    await t.submit();
    t.f.state.consent = false;
    await t.ports.driver.runOnce();
    expect(t.s.sends + t.f.state.signs + t.f.state.posts).toBe(0);
    expect(await t.status()).toMatchObject({ status: 100 });
  });
  it.each([false, true])(
    'expires a lost paymaster quote only when no user-signing attempt exists (signing exposure: %s)',
    async (signingExposure) => {
      const t = await setup();
      await t.submit();
      t.f.state.lostPaymaster = !signingExposure;
      t.f.state.lostSign = signingExposure;
      await t.ports.driver.runOnce();
      const entry = await t.f.onboarding.store.transaction(
        (s) => Object.values(s.userOperationBatches!)[0],
      );
      const record = t.f.db.sponsorship.load(entry.operationId!)!;
      const before = t.f.db.budget(record.gasBudgetId);
      expect(t.f.db.hasActionAttempts(record.signingActionId)).toBe(
        signingExposure,
      );
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(Number(record.validUntil) * 1000 + 5000));
        await t.ports.driver.runOnce();
        expect(
          await t.f.onboarding.store.transaction(
            (s) => Object.values(s.userOperationBatches!)[0].stage,
          ),
        ).toBe(signingExposure ? 'blocked' : 'expired');
        expect(t.f.db.budget(record.gasBudgetId)).toEqual(before);
        expect(t.s.sends).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it('does not reclaim an expired dispatch after a crash or lose the source operation link', async () => {
    const t = await setup();
    await t.submit();
    await t.ports.driver.runOnce();
    await t.f.onboarding.store.transaction((s) => {
      const plan = Object.values(s.userOperationExecutions!)[0];
      plan.dispatch!.state = 'dispatch';
      plan.dispatch!.expiresAt = Date.now() - 1;
      delete Object.values(s.userOperationBatches!)[0].operationId;
    });
    await t.restart();
    await t.ports.driver.runOnce();
    t.s.included = true;
    expect(await t.status()).toMatchObject({ status: 200 });
    expect(t.s.sends).toBe(1);
    expect(t.f.state.posts).toBe(2);
    expect(t.f.state.signs).toBe(1);
  });
  it('keeps a budget-denied source operation readable as a blocked batch', async () => {
    const t = await setup('1');
    await t.submit();
    await t.ports.driver.runOnce();
    await t.ports.driver.runOnce();
    expect(await t.status()).toMatchObject({ status: 100 });
    expect(t.s.sends + t.f.state.posts + t.f.state.signs).toBe(0);
  });
  it('submits a native transfer through wallet calls with shared runtime authority and durable SafeOp signing', async () => {
    const t = await setup('10000000', true);
    await t.submit();
    await t.ports.driver.runOnce();
    expect(t.s.sends).toBe(1);
    expect(t.f.state.posts).toBe(2);
    expect(t.f.state.signs).toBe(1);
    const plans = await t.f.onboarding.store.transaction((s) =>
      Object.values(s.userOperationExecutions!),
    );
    expect(plans[0].intent.calls[0]).toMatchObject({ value: '4', data: '0x' });
    expect(plans[0].intent.nativeRecipients).toHaveLength(1);
    t.s.included = true;
    expect(await t.status()).toMatchObject({ status: 200 });
  });
  it('denies a native recipient whose accepted empty-code pin changed before sponsorship', async () => {
    const t = await setup('10000000', true),
      recipient = t.f.config.basePolicy.nativeTransfers!.recipients[0].address;
    t.f.state.mutate = (method, result, params) =>
      method === 'eth_getCode' &&
      String(params[0]).toLowerCase() === recipient.toLowerCase()
        ? '0x6001'
        : result;
    await t.submit();
    await t.ports.driver.runOnce();
    expect(t.s.sends + t.f.state.posts + t.f.state.signs).toBe(0);
  });
});

it('reuses an exact receipt proof while checking canonicality and isolating changed budgets', async () => {
  const t = await setup('10000000', false, true);
  await t.submit();
  await t.ports.driver.runOnce();
  t.s.included = true;
  const plans = await t.f.onboarding.store.transaction((s) =>
    Object.values(s.userOperationExecutions ?? {}),
  );
  const plan = plans[0];
  const methods: string[] = [];
  const request: typeof fetch = async (input, init) => {
    methods.push(JSON.parse(String(init?.body)).method);
    return t.request(input, init);
  };
  const observer = new UserOperationReceiptObserver(
    { ...t.f.config.acceptance, aggregateReads: true },
    100,
    request,
  );
  const first = await observer.observe(plan, '10000000', txHash);
  expect(first.receipt).toBeDefined();
  methods.length = 0;
  expect((await observer.observe(plan, '10000000', txHash)).receipt).toEqual(
    first.receipt,
  );
  expect(methods).not.toContain('eth_getTransactionReceipt');
  expect(methods).not.toContain('eth_getTransactionByHash');
  expect(methods).toContain('eth_getBlockByNumber');
  const afterRestart = new UserOperationReceiptObserver(
    { ...t.f.config.acceptance, aggregateReads: true },
    100,
    async (input, init) => {
      if (JSON.parse(String(init?.body)).method === 'eth_getCode')
        throw new Error('Offline historical state pruned');
      return request(input, init);
    },
  );
  const retained = { ...plan, observation: first };
  methods.length = 0;
  expect((await afterRestart.observe(retained, '10000000')).receipt).toEqual(
    first.receipt,
  );
  expect(methods).not.toContain('eth_getTransactionReceipt');
  expect(methods).toContain('eth_getBlockByNumber');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121000);
  try {
    methods.length = 0;
    expect((await observer.observe(plan, '10000000', txHash)).receipt).toEqual(
      first.receipt,
    );
    expect(methods).not.toContain('eth_getTransactionReceipt');
    expect(methods).not.toContain('eth_getTransactionByHash');
    expect(methods).toContain('eth_getBlockByNumber');
  } finally {
    clock.mockRestore();
  }
  await expect(observer.observe(plan, '1', txHash)).rejects.toThrow();
  t.s.reorg = true;
  expect(
    (await observer.observe(plan, '10000000', txHash)).receipt,
  ).toBeUndefined();
  methods.length = 0;
  expect(
    (await afterRestart.observe(retained, '10000000')).receipt,
  ).toBeUndefined();
  expect(methods).toContain('eth_getTransactionReceipt');
  t.s.reorg = false;
  await expect(afterRestart.observe(retained, '1')).rejects.toThrow();
});

it('reuses pending polling only within one head sample, retries indexing on the next sample and checks included canonicality immediately', async () => {
  const t = await setup('10000000', false, true);
  await t.submit();
  await t.ports.driver.runOnce();
  const plan = await t.f.onboarding.store.transaction(
    (s) => Object.values(s.userOperationExecutions!)[0],
  );
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  const methods: Record<string, number> = {};
  const request: typeof fetch = (input, init) => {
    const method = JSON.parse(String(init?.body)).method;
    methods[method] = (methods[method] ?? 0) + 1;
    return t.request(input, init);
  };
  const observer = new UserOperationReceiptObserver(
    { ...t.f.config.acceptance, aggregateReads: true },
    100,
    request,
  );
  const lookup = vi.fn(async () => undefined);
  for (let i = 0; i < 20; i++)
    expect(
      await observer.observe(plan, '10000000', undefined, lookup),
    ).toMatchObject({ state: 'pending' });
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(methods.eth_getLogs).toBe(1);
  t.s.included = true;
  const pending = await observer.observe(plan, '10000000', undefined, lookup);
  expect(pending.receipt).toBeUndefined();
  expect(pending.expiry).toBeUndefined();
  await vi.advanceTimersByTimeAsync(100);
  const included = await observer.observe(plan, '10000000', undefined, lookup);
  expect(included).toMatchObject({ state: 'included', actualGasCost: '1000' });
  expect(lookup).toHaveBeenCalledTimes(2);
  t.s.reorg = true;
  expect(
    (
      await observer.observe(
        { ...plan, observation: included },
        '10000000',
        undefined,
        lookup,
      )
    ).state,
  ).toBe('reorged');
  expect(t.s.sends).toBe(1);
});

it('does not reuse an expired head sample while network identity is being rechecked', async () => {
  const t = await setup('10000000', false, true);
  await t.submit();
  await t.ports.driver.runOnce();
  const plan = await t.f.onboarding.store.transaction(
    (s) => Object.values(s.userOperationExecutions!)[0],
  );
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  let hold = false,
    release!: () => void,
    entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const identity = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const request: typeof fetch = async (input, init) => {
    const { method, params } = JSON.parse(String(init?.body));
    if (hold && method === 'eth_getBlockByNumber' && params[0] === '0x0') {
      entered();
      await gate;
    }
    return t.request(input, init);
  };
  const observer = new UserOperationReceiptObserver(
    { ...t.f.config.acceptance, aggregateReads: true },
    100,
    request,
  );
  const lookup = vi.fn(async () => undefined);
  await observer.observe(plan, '10000000', undefined, lookup);
  hold = true;
  rpcCapacity(request, t.f.config.acceptance.rpcUrls[0]).invalidateGenesis();
  const waiting = observer.observe(plan, '10000000', undefined, lookup);
  try {
    await identity;
    t.s.included = true;
    await vi.advanceTimersByTimeAsync(250);
    release();
    expect((await waiting).state).toBe('included');
    expect(lookup).toHaveBeenCalledTimes(2);
  } finally {
    release();
    await waiting.catch(() => undefined);
  }
});

it('keeps pending polling independent across sources, changed budgets and observers', async () => {
  const t = await setup();
  await t.submit();
  await t.ports.driver.runOnce();
  const plan = await t.f.onboarding.store.transaction(
    (s) => Object.values(s.userOperationExecutions!)[0],
  );
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  const lookup = vi.fn(async () => undefined);
  const observer = new UserOperationReceiptObserver(
    { ...t.f.config.acceptance, aggregateReads: true },
    100,
    t.request,
  );
  await observer.observe(plan, '10000000', undefined, lookup);
  await observer.observe(plan, '10000000', undefined, lookup);
  expect(lookup).toHaveBeenCalledTimes(2);
  const single = {
    ...t.f.config.acceptance,
    rpcVerification: 'single' as const,
    aggregateReads: true,
  };
  const a = new UserOperationReceiptObserver(single, 100, t.request);
  const b = new UserOperationReceiptObserver(single, 100, t.request);
  await a.observe(plan, '10000000', undefined, lookup);
  await a.observe(plan, '10000000', undefined, lookup);
  expect(lookup).toHaveBeenCalledTimes(4);
  await a.observe(plan, '10000000', undefined, lookup);
  expect(lookup).toHaveBeenCalledTimes(4);
  await a.observe(plan, '9999999', undefined, lookup);
  expect(lookup).toHaveBeenCalledTimes(5);
  await b.observe(plan, '10000000', undefined, lookup);
  expect(lookup).toHaveBeenCalledTimes(6);
});

it('bypasses a pending sample at signed expiry without releasing an obligation from unproven absence', async () => {
  const t = await setup('10000000', false, true);
  await t.submit();
  await t.ports.driver.runOnce();
  const plan = await t.f.onboarding.store.transaction(
    (s) => Object.values(s.userOperationExecutions!)[0],
  );
  const until = Number(BigInt('0x' + plan.operation.signature.slice(14, 26)));
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  vi.setSystemTime(until * 1000 - 1);
  const observer = new UserOperationReceiptObserver(
    { ...t.f.config.acceptance, aggregateReads: true },
    100,
    t.request,
  );
  const lookup = vi.fn(async () => undefined);
  await observer.observe(plan, '10000000', undefined, lookup);
  vi.setSystemTime(until * 1000 + 1);
  const expired = await observer.observe(plan, '10000000', undefined, lookup);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(expired.expiry).toBeUndefined();
  expect(expired.state).toBe('pending');
  const source = await t.f.onboarding.store.transaction(
    (s) => s.supportedActions![plan.operationId],
  );
  expect(source.nonceReleased).not.toBe(true);
  expect(t.s.sends).toBe(1);
});

it('evicts pending samples under sustained distinct work instead of retaining operation history in memory', async () => {
  const t = await setup('10000000', false, true);
  await t.submit();
  await t.ports.driver.runOnce();
  const plan = await t.f.onboarding.store.transaction(
    (s) => Object.values(s.userOperationExecutions!)[0],
  );
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  const observer = new UserOperationReceiptObserver(
    { ...t.f.config.acceptance, aggregateReads: true },
    100,
    t.request,
  );
  const lookup = vi.fn(async () => undefined);
  const first = { ...plan, userOperationHash: '0x' + canonicalHash(0) };
  for (let start = 0; start < 1040; start += 40)
    await Promise.all(
      Array.from({ length: 40 }, (_, offset) =>
        observer.observe(
          { ...plan, userOperationHash: '0x' + canonicalHash(start + offset) },
          '10000000',
          undefined,
          lookup,
        ),
      ),
    );
  expect(lookup).toHaveBeenCalledTimes(1040);
  await observer.observe(
    { ...plan, userOperationHash: '0x' + canonicalHash(1039) },
    '10000000',
    undefined,
    lookup,
  );
  expect(lookup).toHaveBeenCalledTimes(1040);
  await observer.observe(first, '10000000', undefined, lookup);
  expect(lookup).toHaveBeenCalledTimes(1041);
});

it('retries a failed final preflight without recording a dispatch or sending twice', async () => {
  const t = await setup();
  const original = t.f.service.authorizeSubmission.bind(t.f.service);
  let unavailable = true;
  vi.spyOn(t.f.service, 'authorizeSubmission').mockImplementation(
    async (context, id, verifyChain = true) => {
      if (verifyChain && unavailable) {
        unavailable = false;
        throw new Error('Offline preflight unavailable');
      }
      return original(context, id, verifyChain);
    },
  );
  await t.submit();
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(0);
  const plans = await t.f.onboarding.store.transaction((s) =>
    Object.values(s.userOperationExecutions ?? {}),
  );
  expect(plans).toHaveLength(1);
  expect(plans[0].dispatch).toBeUndefined();
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(1);
});

it('keeps aggregate receipt proofs independent across quorum sources', async () => {
  const t = await setup();
  await t.submit();
  await t.ports.driver.runOnce();
  t.s.included = true;
  t.s.mismatch = true;
  const plans = await t.f.onboarding.store.transaction((s) =>
    Object.values(s.userOperationExecutions ?? {}),
  );
  const observer = new UserOperationReceiptObserver(
    { ...t.f.config.acceptance, aggregateReads: true },
    100,
    t.request,
  );
  await expect(
    observer.observe(plans[0], '10000000', txHash),
  ).rejects.toThrow();
});

it.each([
  'complete',
  'not-finalized',
  'event-in-later-page',
  'reorg',
  'outage',
])(
  'retains uncertain dispatch and reservations while expiry recovery is %s',
  async (outcome) => {
    const t = await setup();
    t.s.lost = true;
    await t.submit();
    await t.ports.driver.runOnce();
    const plans = await t.f.onboarding.store.transaction((s) =>
      Object.values(s.userOperationExecutions!),
    );
    const plan = plans[0];
    expect(plan.dispatch?.state).toBe('unknown');
    const sponsorship = t.f.db.sponsorship.load(plan.operationId)!;
    const budget = await t.f.db.budget(sponsorship.gasBudgetId);
    const until = BigInt('0x' + plan.operation.signature.slice(14, 26));
    const ranges: [bigint, bigint][] = [];
    let expiryAnchorReads = 0;
    t.s.recoveryRequest = async (url, options) => {
      const body = JSON.parse(String(options?.body));
      const { method, params } = body;
      let result: unknown;
      if (method === 'eth_getBlockByNumber' && params[0] !== '0x0') {
        const number =
          params[0] === 'latest' || params[0] === 'safe'
            ? '0x164'
            : params[0] === 'finalized'
              ? '0x163'
              : params[0];
        if (params[0] === '0x163') expiryAnchorReads++;
        result = {
          number,
          hash:
            outcome === 'reorg' && expiryAnchorReads > 1
              ? '0x' + 'f'.repeat(64)
              : blockHash,
          timestamp: toQuantity(
            until + (outcome === 'not-finalized' ? 0n : 1n),
          ),
        };
      } else if (method === 'eth_getLogs') {
        const from = BigInt(params[0].fromBlock),
          to = BigInt(params[0].toBlock);
        ranges.push([from, to]);
        if (outcome === 'outage') throw Error('Offline recovery outage');
        result =
          outcome === 'event-in-later-page' && from >= 300n
            ? [{ transactionHash: txHash }]
            : [];
      } else return t.f.request(url, options);
      return Response.json({ jsonrpc: '2.0', id: body.id, result });
    };
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Number(until + 10n) * 1000);
    try {
      await t.ports.driver.runOnce();
      const latest = await t.ports.execution.load(plan.operationId);
      expect(latest?.dispatch).toEqual(plan.dispatch);
      expect(await t.f.db.budget(sponsorship.gasBudgetId)).toEqual(budget);
      expect(t.s.sends).toBe(1);
      expect(t.f.state.signs).toBe(1);
      if (outcome === 'complete') {
        expect(latest?.observation).toMatchObject({
          state: 'expired',
          expiry: {
            validUntil: until.toString(),
            finalizedBlock: '355',
            blockHash,
          },
        });
        expect(ranges).toContainEqual([100n, 199n]);
        expect(ranges).toContainEqual([200n, 299n]);
        expect(ranges).toContainEqual([300n, 355n]);
        ranges.length = 0;
        expect(await t.status()).toMatchObject({ status: 400 });
        expect(ranges).toEqual([]);
        expect(await t.ports.execution.load(plan.operationId)).toEqual(latest);
        const source = await t.f.onboarding.store.transaction(
          (state) => state.supportedActions![plan.operationId],
        );
        expect(source).toMatchObject({ status: 'denied', nonceReleased: true });
        await t.f.onboarding.store.transaction((state) => {
          state.supportedActions![plan.operationId].nonceReleased = false;
        });
        t.f.config.acceptance.rpcUrls = ['https://replacement.example.test'];
        t.f.config.acceptance.rpcVerification = 'single';
        await t.restart();
        const spy = vi.spyOn(t.ports.execution, 'refreshSettlement');
        expect(await t.ports.driver.settleOnce()).toBe(true);
        expect(spy).toHaveBeenCalledWith(plan.operationId);
        expect(
          await t.f.onboarding.store.transaction(
            (state) => state.supportedActions![plan.operationId].nonceReleased,
          ),
        ).toBe(true);
        expect(t.s.sends).toBe(1);
        expect(t.f.state.signs).toBe(1);
        now.mockReturnValue(Number(until + 30n) * 1000);
        expect(await t.ports.driver.settleOnce()).toBe(false);
      } else {
        expect(latest?.observation.state).not.toBe('expired');
        const source = await t.f.onboarding.store.transaction(
          (state) => state.supportedActions![plan.operationId],
        );
        expect(source.nonceReleased).not.toBe(true);
      }
    } finally {
      now.mockRestore();
    }
  },
);

async function longOutage() {
  const t = await setup();
  t.s.lost = true;
  await t.submit();
  await t.ports.driver.runOnce();
  const plan = await t.f.onboarding.store.transaction(
    (state) => Object.values(state.userOperationExecutions!)[0],
  );
  const until = BigInt('0x' + plan.operation.signature.slice(14, 26));
  vi.spyOn(Date, 'now').mockReturnValue(Number(until + 10n) * 1000);
  let height = 10101n,
    branch = blockHash;
  const ranges: [bigint, bigint][] = [];
  let logs: (start: bigint, origin: string) => unknown = () => [];
  t.s.recoveryRequest = async (url, options) => {
    const body = JSON.parse(String(options?.body));
    const { method, params } = body;
    let result: unknown;
    if (method === 'eth_getBlockByNumber' && params[0] !== '0x0') {
      const number = ['latest', 'safe'].includes(params[0])
        ? height
        : params[0] === 'finalized'
          ? height - 1n
          : BigInt(params[0]);
      result = {
        number: toQuantity(number),
        hash: branch,
        timestamp: toQuantity(until + 1n),
      };
    } else if (method === 'eth_getLogs') {
      const start = BigInt(params[0].fromBlock),
        end = BigInt(params[0].toBlock);
      const origin = new URL(String(url)).origin;
      if (origin === new URL(t.f.config.acceptance.rpcUrls[0]).origin)
        ranges.push([start, end]);
      result = logs(start, origin);
    } else return t.f.request(url, options);
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  };
  return {
    t,
    plan,
    ranges,
    recover: () => t.ports.execution.refreshSettlement(plan.operationId),
    head: (value: bigint) => {
      height = value;
    },
    reorg: () => {
      branch = '0x' + 'f'.repeat(64);
    },
    logs: (read: typeof logs) => {
      logs = read;
    },
    source: () =>
      t.f.onboarding.store.transaction(
        (state) => state.supportedActions![plan.operationId],
      ),
  };
}

it('resumes bounded expiry scans across restart beyond the former 32-page horizon while heads advance', async () => {
  const f = await longOutage();
  const first = await f.recover();
  expect(first?.observation).toMatchObject({
    state: 'pending',
    expiryScan: { finalizedBlock: '10100', nextBlock: '3300' },
  });
  expect(f.ranges).toHaveLength(33);
  expect((await f.source()).nonceReleased).not.toBe(true);
  await f.t.restart();
  f.head(20101n);
  for (const next of ['6500', '9700']) {
    f.ranges.length = 0;
    expect((await f.recover())?.observation.expiryScan).toMatchObject({
      finalizedBlock: '10100',
      nextBlock: next,
    });
    expect(f.ranges).toHaveLength(33);
    expect(f.ranges.some(([start]) => start === 100n)).toBe(false);
    expect((await f.source()).nonceReleased).not.toBe(true);
  }
  const complete = await f.recover();
  expect(complete?.observation).toMatchObject({
    state: 'expired',
    expiry: { finalizedBlock: '10100' },
    scanNextBlock: '10101',
  });
  expect(complete?.observation.expiryScan).toBeUndefined();
  expect((await f.source()).nonceReleased).toBe(true);
  expect(complete?.dispatch).toEqual(f.plan.dispatch);
  expect(f.t.s.sends).toBe(1);
  expect(f.t.f.state.signs).toBe(1);
});

it.each(['reorg', 'sources'] as const)(
  'restarts historical absence evidence after %s changes without releasing a nonce',
  async (change) => {
    const f = await longOutage();
    const before = (await f.recover())!.observation.expiryScan!;
    if (change === 'reorg') f.reorg();
    else {
      f.t.f.config.acceptance.rpcUrls = ['https://replacement.example.test'];
      f.t.f.config.acceptance.rpcVerification = 'single';
      await f.t.restart();
    }
    f.ranges.length = 0;
    const after = (await f.recover())!.observation.expiryScan!;
    expect(after.nextBlock).toBe('3300');
    expect(f.ranges).toContainEqual([100n, 199n]);
    expect(
      change === 'reorg' ? after.blockHash : after.verificationHash,
    ).not.toBe(change === 'reorg' ? before.blockHash : before.verificationHash);
    expect((await f.source()).nonceReleased).not.toBe(true);
    expect(f.t.s.sends).toBe(1);
  },
);

it.each(['event', 'outage'] as const)(
  'retains exposure when a later absence page contains an %s',
  async (failure) => {
    const f = await longOutage();
    const before = await f.recover();
    f.logs((start, origin) => {
      if (start < 3400n || origin !== 'https://secondary.example.test')
        return [];
      if (failure === 'outage') throw Error('Offline recovery outage');
      return [{ transactionHash: txHash }];
    });
    if (failure === 'outage') {
      await expect(f.recover()).rejects.toBeDefined();
      expect(
        (await f.t.ports.execution.load(f.plan.operationId))?.observation,
      ).toEqual(before!.observation);
    } else {
      const after = await f.recover();
      expect(after?.observation).toMatchObject({
        state: 'pending',
        scanNextBlock: '3400',
      });
      expect(after?.observation.expiryScan).toBeUndefined();
    }
    expect((await f.source()).nonceReleased).not.toBe(true);
    expect(f.t.s.sends).toBe(1);
    expect(f.t.f.state.signs).toBe(1);
  },
);

it('does not persist resumed absence progress if its canonical anchor changes mid-pass', async () => {
  const f = await longOutage();
  const before = await f.recover();
  f.logs((start) => {
    if (start >= 3400n) f.reorg();
    return [];
  });
  await expect(f.recover()).rejects.toBeDefined();
  expect(
    (await f.t.ports.execution.load(f.plan.operationId))?.observation,
  ).toEqual(before!.observation);
  expect((await f.source()).nonceReleased).not.toBe(true);
  f.logs(() => []);
  expect((await f.recover())?.observation.expiryScan?.nextBlock).toBe('3300');
  expect(f.t.s.sends).toBe(1);
});

it('retries a known fee-ceiling wait before account reads and retains only a stable failure code', async () => {
  const fees = vi
    .fn<() => Promise<{ maxFeePerGas: string; maxPriorityFeePerGas: string }>>()
    .mockRejectedValue(new NetworkFeeLimitError());
  const t = await setup('10000000', false, false, fees);
  let nonceReads = 0;
  t.f.state.mutate = (method, result) => {
    if (method === 'eth_call') nonceReads++;
    return result;
  };
  await t.submit();
  await t.ports.driver.runOnce();
  const first = nonceReads;
  expect(first).toBeGreaterThan(0);
  await t.ports.driver.runOnce();
  expect(nonceReads).toBe(first);
  const batches = await t.f.onboarding.store.transaction((s) =>
    Object.values(s.userOperationBatches!),
  );
  expect(batches[0]).toMatchObject({
    stage: 'blocked',
    retryCount: 2,
    firstFailure: { code: 'network_fee_limit' },
    lastFailure: { code: 'network_fee_limit' },
  });
  expect(t.s.sends + t.f.state.posts + t.f.state.signs).toBe(0);
  fees.mockResolvedValue({
    maxFeePerGas: t.f.operation.maxFeePerGas,
    maxPriorityFeePerGas: t.f.operation.maxPriorityFeePerGas,
  });
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(1);
});

it('makes a known pre-admission execution revert terminal without reserving a nonce or blocking the next batch', async () => {
  let rejected = false;
  const t = await setup(
    '10000000',
    false,
    false,
    undefined,
    async (operation) => {
      if (!rejected) {
        rejected = true;
        throw new WalletProviderError(
          'wallet_provider_rejected',
          'not_dispatched',
        );
      }
      return operation;
    },
  );
  await t.submit();
  await t.ports.driver.runOnce();
  expect(await t.status()).toMatchObject({ status: 500 });
  expect(t.s.sends + t.f.state.posts + t.f.state.signs).toBe(0);
  await t.submit('next');
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(1);
});
it('retains uncertain estimator failures as retryable without signing', async () => {
  const t = await setup('10000000', false, false, undefined, async () => {
    throw new WalletProviderError(
      'wallet_provider_unavailable',
      'not_dispatched',
    );
  });
  await t.submit();
  await t.ports.driver.runOnce();
  expect(await t.status()).toMatchObject({ status: 100 });
  expect(t.s.sends + t.f.state.posts + t.f.state.signs).toBe(0);
});

it('checks full submission authority once at the final dispatch boundary', async () => {
  const t = await setup();
  const authorize = vi.spyOn(t.f.service, 'authorizeSubmission');
  await t.submit();
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(1);
  expect(authorize).toHaveBeenCalledOnce();
  expect(authorize.mock.calls[0][2]).not.toBe(false);
});

it('rejects revocation after retaining the signed plan and before dispatch', async () => {
  const t = await setup();
  const original = t.f.service.authorizeSubmission.bind(t.f.service);
  vi.spyOn(t.f.service, 'authorizeSubmission').mockImplementation(
    async (context, id, verifyChain = true) => {
      const retained = await t.f.onboarding.store.transaction((s) =>
        Object.values(s.userOperationExecutions ?? {}),
      );
      expect(retained).toHaveLength(1);
      await t.f.onboarding.store.transaction((s) => {
        s.grants[t.f.grant.grant_id!].state = 'revoked';
      });
      return original(context, id, verifyChain);
    },
  );
  await t.submit();
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(0);
  const plans = await t.f.onboarding.store.transaction((s) =>
    Object.values(s.userOperationExecutions ?? {}),
  );
  expect(plans).toHaveLength(1);
  expect(plans[0].dispatch).toBeUndefined();
});

it('pages batch reports across retained history without returning another caller’s entries', async () => {
  const t = await setup();
  await t.submit();
  await t.f.onboarding.store.transaction((state) => {
    const template = structuredClone(
      Object.values(state.userOperationBatches!)[0],
    );
    for (let i = 0; i < 205; i++) {
      const id = '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
      state.userOperationBatches![id] = {
        ...structuredClone(template),
        id,
        stage: 'complete',
        context: {
          ...template.context,
          principal: {
            ...template.context.principal,
            subject: 'other-offline-caller',
          },
        },
      };
    }
  });
  const summaries = [];
  let after: string | undefined;
  let pages = 0;
  do {
    const page = await t.ports.driver.list(t.f.context.principal, undefined, {
      after,
      limit: 7,
    });
    expect(page.batches.length).toBeLessThanOrEqual(7);
    expect(page.truncated).toBe(page.next_cursor !== null);
    summaries.push(...page.batches);
    after = page.next_cursor ?? undefined;
    pages++;
  } while (after);
  expect(pages).toBe(30);
  expect(summaries).toHaveLength(1);
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(1);
  expect(t.f.state.signs).toBe(1);
});

it('admits, executes and recovers against completed history using bounded candidate reads', async () => {
  const t = await setup();
  await t.submit('retained-batch');
  await t.f.onboarding.store.transaction((state) => {
    const template = structuredClone(
      Object.values(state.userOperationBatches!)[0],
    );
    state.userOperationBatches![template.id].stage = 'complete';
    for (let i = 1; i <= 400; i++) {
      const id = randomUUID();
      state.userOperationBatches![id] = {
        ...structuredClone(template),
        id,
        sequence: i,
        stage: 'complete',
        metadata: { ...template.metadata, id: 'retained-' + i },
      };
      state.userOperationExecutions ??= {};
      state.userOperationExecutions[id] = {
        operationId: id,
        observation: { state: 'finalized' },
      } as never;
    }
  });
  let batchRows = 0;
  const all = StorageConnection.prototype.all;
  vi.spyOn(StorageConnection.prototype, 'all').mockImplementation(function (
    this: StorageConnection,
    sql,
    ...args
  ) {
    const rows = all.call(this, sql, ...args);
    if (args.includes('userOperationBatches')) batchRows += rows.length;
    if (
      args.includes('userOperationExecutions') &&
      sql.includes('SELECT id FROM onboarding_records')
    )
      throw Error('Execution history must not be enumerated');
    return rows;
  });
  await expect(t.submit('retained-batch')).rejects.toMatchObject({
    code: 5720,
  });
  await t.submit('next-batch');
  expect(batchRows).toBeLessThan(50);
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(1);
  expect(t.f.state.signs).toBe(1);
  await t.restart();
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(1);
});

it('retains deep unsigned queues beyond the former wait limit and starts signing validity only at admission', async () => {
  const t = await setup(undefined, false, false, undefined, undefined, {
    durable: true,
  });
  for (let i = 0; i < 150; i++) await t.submit('queued-' + i);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 125000);
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(1);
  expect(t.f.state.signs).toBe(1);
  const batches = await t.f.onboarding.store.transaction((state) =>
    Object.values(state.userOperationBatches!),
  );
  expect(batches).toHaveLength(150);
  const admitted = batches.find((entry) => entry.operationId)!;
  expect(admitted.unsignedQueue).toBe(true);
  expect(Date.parse(admitted.signingExpiresAt!)).toBeGreaterThan(Date.now());
  expect(
    Date.parse(admitted.signingExpiresAt!) - Date.now(),
  ).toBeLessThanOrEqual(120000);
  expect(Date.parse(admitted.expiresAt)).toBeGreaterThan(
    Date.parse(admitted.signingExpiresAt!),
  );
  await t.f.onboarding.store.transaction((state) => {
    delete state.userOperationBatches![admitted.id].operationId;
    delete state.userOperationBatches![admitted.id].signingExpiresAt;
    state.userOperationBatches![admitted.id].stage = 'queued';
  });
  await t.restart();
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(1);
  expect(t.f.state.signs).toBe(1);
  const recovered = await t.f.onboarding.store.transaction(
    (state) => state.userOperationBatches![admitted.id],
  );
  expect(recovered.operationId).toBe(admitted.operationId);
  expect(recovered.signingExpiresAt).toBe(admitted.signingExpiresAt);
});
it('preserves explicit queue deadlines and expires unsigned work without signing', async () => {
  const t = await setup();
  await t.submit();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 61000);
  await t.ports.driver.runOnce();
  expect(t.s.sends + t.f.state.signs).toBe(0);
  expect(await t.status()).toMatchObject({ status: 400 });
});
it('keeps a saturated worker job durable without inventing a financial failure or dispatch', async () => {
  let available = false;
  const t = await setup(undefined, false, false, undefined, undefined, {
    durable: true,
    preparation: async (work) => {
      if (!available) return false;
      await work();
      return true;
    },
  });
  await t.submit();
  await t.ports.driver.runOnce();
  const before = await t.f.onboarding.store.transaction(
    (state) => Object.values(state.userOperationBatches!)[0],
  );
  expect(before.stage).toBe('queued');
  expect(before.lastFailure).toBeUndefined();
  expect(t.s.sends + t.f.state.signs).toBe(0);
  available = true;
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(1);
  expect(t.f.state.signs).toBe(1);
});
it('recovers and lists the prior standard queue binding without extending its retained deadline', async () => {
  const t = await setup(undefined, false, false, undefined, undefined, {
    durable: true,
  });
  await t.submit('legacy');
  const driver = t.ports.driver;
  const binding = [
    t.ports.execution.configurationHash,
    t.ports.execution.signing.executionBinding().configurationHash,
  ];
  const expiry = new Date(Date.now() + 60000).toISOString();
  await t.f.onboarding.store.transaction((state) => {
    const entry = Object.values(state.userOperationBatches!)[0];
    entry.configurationHash = canonicalHash([
      {
        gas: driver['config'].gas,
        maxDepthPerSafe: 10,
        maxWaitSeconds: 120,
        pollIntervalSeconds: 1,
        maxConcurrentAccounts: 10,
        maxDepthTotal: 100,
      },
      ...binding,
    ]);
    delete entry.unsignedQueue;
    entry.expiresAt = expiry;
  });
  await t.restart();
  expect(
    (await t.ports.driver.list(t.f.context.principal)).batches,
  ).toHaveLength(1);
  await t.ports.driver.runOnce();
  expect(t.s.sends).toBe(1);
  const entry = await t.f.onboarding.store.transaction(
    (state) => Object.values(state.userOperationBatches!)[0],
  );
  expect(entry.expiresAt).toBe(expiry);
  expect(entry.signingExpiresAt).toBeUndefined();
});

it('rechecks revoked delegation after an unsigned queue wait without signing or dispatching', async () => {
  const t = await setup(undefined, false, false, undefined, undefined, {
    durable: true,
  });
  await t.submit();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 125000);
  await t.f.onboarding.store.transaction((state) => {
    state.grants[t.f.grant.grant_id!].state = 'revoked';
  });
  await t.ports.driver.runOnce();
  expect(t.s.sends + t.f.state.signs).toBe(0);
  const entry = await t.f.onboarding.store.transaction(
    (state) => Object.values(state.userOperationBatches!)[0],
  );
  expect(entry.stage).toBe('failed');
  expect(entry.operationId).toBeUndefined();
});

it('paces automatic failed preparation across restarts and resumes the same batch once without another request', async () => {
  const estimate = vi
    .fn<(operation: UserOperationV07) => Promise<UserOperationV07>>()
    .mockRejectedValue(
      new WalletProviderError('wallet_provider_unavailable', 'not_dispatched'),
    );
  const t = await setup('10000000', false, false, undefined, estimate);
  await t.submit();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    t.ports.driver.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(estimate).toHaveBeenCalledTimes(1);
    const before = await t.f.onboarding.store.transaction((s) =>
      structuredClone(Object.values(s.userOperationBatches!)[0]),
    );
    await vi.advanceTimersByTimeAsync(4999);
    expect(estimate).toHaveBeenCalledTimes(1);
    await t.ports.driver.stop();
    await t.restart();
    t.ports.driver.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(estimate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(estimate).toHaveBeenCalledTimes(2);
    expect(t.s.sends + t.f.state.signs).toBe(0);
    estimate.mockImplementation(async (operation) => operation);
    await vi.advanceTimersByTimeAsync(9999);
    expect(estimate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(estimate).toHaveBeenCalledTimes(3);
    expect(t.s.sends).toBe(1);
    expect(t.f.state.signs).toBe(1);
    const after = await t.f.onboarding.store.transaction(
      (s) => Object.values(s.userOperationBatches!)[0],
    );
    expect(after.id).toBe(before.id);
    expect(after.metadata).toEqual(before.metadata);
    expect(after.input).toEqual(before.input);
    expect(after.context).toEqual(before.context);
  } finally {
    await t.ports.driver.stop();
    vi.useRealTimers();
  }
});
