import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  pendingFunding,
  requiredPendingFunding,
  type FundingReservation,
} from '../src/sponsorship/funding.js';
import { normalizeObligation } from '../src/runtime-configuration/obligations.js';
import { Safe4337SigningService } from '../src/sponsorship/signing.js';
import { fingerprint } from '../src/onboarding/policy.js';
import { fixture } from './helpers/safe-4337.js';
import type {
  UserOperationExecution,
  UserOperationObservation,
} from '../src/sponsorship/execution-types.js';

const denied = { code: 'wallet_authorization_denied' };
const proof = (): FundingReservation => ({
  balanceWei: '100',
  blockNumber: '0x10',
  checkedAt: new Date().toISOString(),
  maximumPendingWei: '100',
  maximumPendingOperations: 2,
  accountingOnly: true,
});
const observation = (
  state: UserOperationObservation['state'],
  blockNumber = '0x10',
) =>
  ({
    state,
    receipt: { blockNumber },
    observedAt: new Date().toISOString(),
    scanNextBlock: '0x11',
  }) as UserOperationObservation;
it('holds unknown and unfinalized fee costs and only releases outcomes covered by the funding snapshot', () => {
  expect(() =>
    pendingFunding(
      [
        { costWei: '60' },
        { costWei: '60', observation: observation('included') },
      ],
      proof(),
    ),
  ).toThrow();
  expect(
    pendingFunding(
      [
        { costWei: '60', observation: observation('finalized') },
        { costWei: '60' },
      ],
      proof(),
    ),
  ).toBe(60n);
  expect(() =>
    pendingFunding(
      [
        { costWei: '60', observation: observation('finalized', '0x11') },
        { costWei: '60' },
      ],
      proof(),
    ),
  ).toThrow();
  expect(() =>
    pendingFunding(
      [
        { costWei: '60', observation: observation('expired') },
        { costWei: '60' },
      ],
      proof(),
    ),
  ).toThrow();
  const expired = {
    ...observation('expired'),
    expiry: {
      validUntil: '1',
      finalizedBlock: '0x10',
      blockHash: '0x' + '1'.repeat(64),
      blockTimestamp: '2',
    },
  };
  expect(
    pendingFunding(
      [{ costWei: '60', observation: expired }, { costWei: '60' }],
      proof(),
    ),
  ).toBe(60n);
});
it('enforces current balances, pending-cost and operation ceilings with fresh observations', () => {
  for (const change of [
    { balanceWei: '50' },
    { maximumPendingWei: '50' },
    { checkedAt: new Date(Date.now() - 16000).toISOString() },
    { maximumPendingOperations: 0 },
    { blockNumber: 'bad' },
  ])
    expect(() =>
      pendingFunding([{ costWei: '60' }], { ...proof(), ...change }),
    ).toThrow();
  expect(() =>
    pendingFunding([{ costWei: '1' }, { costWei: '1' }], proof(), '1'),
  ).toThrow();
});
it('accepts balance-funded terms without a total budget only with explicit fee ceilings', () => {
  const value = {
    chain_id: 'eip155:84532' as const,
    funding_agreement: 'Offline fee agreement',
    funding_mode: 'balance' as const,
    maximum_transaction_fee_wei: '10',
    maximum_pending_fees_wei: '20',
    maximum_execution_accounts: 10,
    account_model: 'provider-controlled-user-safe' as const,
    asset_model: 'individual-user-wallets' as const,
  };
  expect(normalizeObligation('sponsorship', value)).toEqual(value);
  for (const change of [
    { funding_mode: undefined },
    { maximum_transaction_fee_wei: undefined },
    { maximum_pending_fees_wei: '9' },
    { maximum_gas_budget_wei: '9' },
  ])
    expect(() =>
      normalizeObligation('sponsorship', { ...value, ...change }),
    ).toThrow();
  expect(
    normalizeObligation('sponsorship', {
      ...value,
      maximum_gas_budget_wei: '100',
    }).maximum_gas_budget_wei,
  ).toBe('100');
});
async function funded(lifetime?: string, pendingOperations = 2) {
  const f = await fixture((config) => {
    config.sponsors = [
      {
        clientId: 'application',
        ...(lifetime ? { lifetimeBudgetWei: lifetime } : {}),
        funding: {
          maximumOperationCostWei: '5000000',
          maximumPendingWei: '10000000',
          maximumPendingOperations: pendingOperations,
        },
      },
    ];
  });
  let balance = '5000000';
  const service = new Safe4337SigningService(
    f.actions,
    f.db,
    f.config,
    {
      backend: f.backend,
      authorization: async () => 'Bearer offline-fixture',
      authorizeSponsorship: async (_context, terms) => ({
        termsHash: fingerprint(terms),
        consentReference: 'safe4337-consent',
        funding: {
          balanceWei: balance,
          blockNumber: '0x10',
          checkedAt: new Date().toISOString(),
        },
      }),
    },
    f.request,
  );
  const second = () =>
    f.actions.requestCalls(
      { ...f.context, idempotencyKey: randomUUID() },
      f.input,
      async () => '1',
    );
  const expire = async (id: string) =>
    f.db.onboardingStore.transaction((state) => {
      (state.userOperationExecutions ??= {})[id] = {
        observation: {
          state: 'expired',
          expiry: {
            validUntil: '1',
            finalizedBlock: '0x10',
            blockHash: '0x' + '1'.repeat(64),
            blockTimestamp: '2',
          },
          observedAt: new Date().toISOString(),
          scanNextBlock: '0x11',
        },
      } as UserOperationExecution;
    });
  return {
    f,
    service,
    second,
    expire,
    setBalance: (value: string) => {
      balance = value;
    },
  };
}
it('uses durable pending reservations rather than a mandatory lifetime stop and rechecks funding before sponsorship', async () => {
  const t = await funded();
  const first = await t.f.source();
  await t.service.admit(t.f.context, first.action_id, t.f.operation);
  t.setBalance('0');
  await expect(
    t.service.sponsor(t.f.context, first.action_id),
  ).rejects.toMatchObject(denied);
  expect(t.f.state.posts).toBe(0);
  t.setBalance('5000000');
  const next = await t.second();
  t.f.state.nonce = 1;
  const operation = { ...t.f.operation, nonce: '0x1' };
  await expect(
    t.service.admit(t.f.context, next.action_id, operation),
  ).rejects.toMatchObject(denied);
  await t.expire(first.action_id);
  await t.service.admit(t.f.context, next.action_id, operation);
  const record = t.f.db.sponsorship.load(next.action_id)!;
  expect((await t.f.db.budget(record.gasBudgetId))?.reserved).toBe('9640020');
});
it('retains an explicitly chosen cumulative budget after pending costs settle', async () => {
  const t = await funded('5000000');
  const first = await t.f.source();
  await t.service.admit(t.f.context, first.action_id, t.f.operation);
  await t.expire(first.action_id);
  const next = await t.second();
  t.f.state.nonce = 1;
  await expect(
    t.service.admit(t.f.context, next.action_id, {
      ...t.f.operation,
      nonce: '0x1',
    }),
  ).rejects.toMatchObject(denied);
});
it('enforces the durable pending-operation limit even with enough ETH for another operation', async () => {
  const t = await funded(undefined, 1);
  t.setBalance('10000000');
  const first = await t.f.source();
  await t.service.admit(t.f.context, first.action_id, t.f.operation);
  const next = await t.second();
  t.f.state.nonce = 1;
  await expect(
    t.service.admit(t.f.context, next.action_id, {
      ...t.f.operation,
      nonce: '0x1',
    }),
  ).rejects.toMatchObject(denied);
  expect(t.f.db.sponsorship.load(next.action_id)).toBeNull();
});

it('preserves retained signing bindings while removing an implicit count limit without removing monetary limits', async () => {
  const t = await funded(undefined, 1);
  t.setBalance('10000000');
  const first = await t.f.source();
  await t.service.admit(t.f.context, first.action_id, t.f.operation);
  const config = structuredClone(t.f.config);
  config.sponsors[0].funding = {
    maximumOperationCostWei: '5000000',
    maximumPendingWei: '10000000',
    legacyPendingOperationLimit: 1,
  };
  const service = new Safe4337SigningService(
    t.f.actions,
    t.f.db,
    config,
    {
      backend: t.f.backend,
      authorization: async () => 'Bearer offline-fixture',
      authorizeSponsorship: async (_context, terms) => ({
        termsHash: fingerprint(terms),
        consentReference: 'safe4337-consent',
        funding: {
          balanceWei: '10000000',
          blockNumber: '0x10',
          checkedAt: new Date().toISOString(),
        },
      }),
    },
    t.f.request,
  );
  expect(service.executionBinding().configurationHash).toBe(
    t.service.executionBinding().configurationHash,
  );
  const next = await t.second();
  t.f.state.nonce = 1;
  await service.admit(t.f.context, next.action_id, {
    ...t.f.operation,
    nonce: '0x1',
  });
  expect(t.f.db.sponsorship.load(next.action_id)).not.toBeNull();
  const third = await t.f.actions.requestCalls(
    { ...t.f.context, idempotencyKey: randomUUID() },
    t.f.input,
    async () => '2',
  );
  t.f.state.nonce = 2;
  await expect(
    service.admit(t.f.context, third.action_id, {
      ...t.f.operation,
      nonce: '0x2',
    }),
  ).rejects.toMatchObject(denied);
  expect(t.f.db.sponsorship.load(third.action_id)).toBeNull();
});

it('plans a refill for unfinalized reservations plus the next operation without granting spending authority', () => {
  const funding = {
    ...proof(),
    balanceWei: '60000000000000',
    maximumPendingWei: '1000000000000000',
  };
  const held = [
    { costWei: '40252132000000', observation: observation('included') },
  ];
  const next = '40000000000000';
  expect(requiredPendingFunding(held, funding, next)).toBe(80252132000000n);
  expect(() => pendingFunding(held, funding, next)).toThrow();
  expect(
    pendingFunding(held, { ...funding, balanceWei: '80252132000000' }, next),
  ).toBe(80252132000000n);
  expect(() =>
    requiredPendingFunding(
      held,
      { ...funding, maximumPendingWei: '70000000000000' },
      next,
    ),
  ).toThrow();
  expect(
    requiredPendingFunding(
      [{ ...held[0], observation: observation('finalized') }],
      funding,
      next,
    ),
  ).toBe(40000000000000n);
});

it('calculates durable refill requirements in the admission transaction and counts the current action once', async () => {
  const t = await funded();
  const first = await t.f.source();
  await t.service.admit(t.f.context, first.action_id, t.f.operation);
  const saved = t.f.db.sponsorship.load(first.action_id)!;
  const cost = BigInt(saved.maximumCostWei);
  const funding = {
    ...proof(),
    balanceWei: cost.toString(),
    maximumPendingWei: (cost * 3n).toString(),
    maximumPendingOperations: 3,
  };
  await t.f.db.onboardingStore.transaction(() => {
    expect(
      t.f.db.sponsorship.requiredFunding(
        randomUUID(),
        saved.gasBudgetId,
        funding,
        cost.toString(),
      ),
    ).toBe(cost * 2n);
    expect(
      t.f.db.sponsorship.requiredFunding(
        first.action_id,
        saved.gasBudgetId,
        funding,
        cost.toString(),
      ),
    ).toBe(cost);
    expect(() =>
      t.f.db.sponsorship.requiredFunding(
        first.action_id,
        'another-budget',
        funding,
        cost.toString(),
      ),
    ).toThrow();
  });
});

it('admits a second operation before first-operation finality by refilling, without releasing the first reservation', async () => {
  const { FundingMonitor } =
    await import('../src/sponsorship/funding-monitor.js');
  const { infrastructureFundingPlan } =
    await import('../src/sponsorship/infrastructure-funding.js');
  const t = await funded();
  const first = await t.f.source();
  await t.service.admit(t.f.context, first.action_id, t.f.operation);
  const firstRecord = t.f.db.sponsorship.load(first.action_id)!;
  const cost = BigInt(firstRecord.maximumCostWei);
  let balance = cost;
  const refills: bigint[] = [];
  await t.f.db.onboardingStore.transaction((s) => {
    (s.userOperationExecutions ??= {})[first.action_id] = {
      observation: observation('included'),
    } as UserOperationExecution;
  });
  const monitor = new FundingMonitor(
    async () => [],
    async (_app, _force, required) => {
      const plan = infrastructureFundingPlan({
        deposit: balance,
        depositTarget: required!,
        executor: 30n,
        executorTarget: 30n,
        funding: cost * 4n,
        allowance: cost * 4n,
      });
      expect(plan.status).toBe('replenishing');
      refills.push(plan.deposit);
      balance += plan.deposit;
    },
  );
  const service = new Safe4337SigningService(
    t.f.actions,
    t.f.db,
    t.f.config,
    {
      backend: t.f.backend,
      authorization: async () => 'Bearer offline-fixture',
      authorizeSponsorship: async (context, terms) => {
        const funding = {
          ...proof(),
          balanceWei: balance.toString(),
          maximumPendingWei: (cost * 3n).toString(),
          maximumPendingOperations: 3,
        };
        const required = await t.f.actions.withAuthorizedCalls(
          context.principal,
          terms.operationId,
          () =>
            t.f.db.sponsorship.requiredFunding(
              terms.operationId,
              firstRecord.gasBudgetId,
              funding,
              terms.maximumCostWei,
            ),
        );
        await monitor.beforeAdmission('application', balance, required, cost);
        return {
          termsHash: fingerprint(terms),
          consentReference: 'safe4337-consent',
          funding: {
            balanceWei: balance.toString(),
            blockNumber: '0x10',
            checkedAt: new Date().toISOString(),
          },
        };
      },
    },
    t.f.request,
  );
  const next = await t.second();
  t.f.state.nonce = 1;
  try {
    await service.admit(t.f.context, next.action_id, {
      ...t.f.operation,
      nonce: '0x1',
    });
    expect(refills).toEqual([cost]);
    expect(balance).toBe(cost * 2n);
    expect(t.f.db.sponsorship.load(next.action_id)).not.toBeNull();
    expect(t.f.db.sponsorship.load(first.action_id)!.maximumCostWei).toBe(
      firstRecord.maximumCostWei,
    );
    await t.f.db.onboardingStore.transaction((s) => {
      expect(
        s.userOperationExecutions![first.action_id].observation.state,
      ).toBe('included');
    });
    expect(t.f.state.posts + t.f.state.signs).toBe(0);
  } finally {
    await monitor.close();
  }
});

it('releases an expired unpublished quote atomically while retaining lifetime charges and fencing clock rollback', async () => {
  const t = await funded();
  const source = await t.f.source();
  await t.service.admit(t.f.context, source.action_id, t.f.operation);
  t.f.state.lostPaymaster = true;
  await expect(
    t.service.sponsor(t.f.context, source.action_id),
  ).rejects.toBeDefined();
  const record = t.f.db.sponsorship.load(source.action_id)!;
  const before = t.f.db.budget(record.gasBudgetId);
  expect(await t.service.releaseUnsigned(source.action_id)).toBe(false);
  const now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Number(record.validUntil) * 1000 + 1000);
    expect(await t.service.releaseUnsigned(source.action_id)).toBe(true);
    expect(t.f.db.budget(record.gasBudgetId)).toEqual(before);
    const held = await t.f.db.onboardingStore.transaction(() =>
      t.f.db.sponsorship.requiredFunding(
        randomUUID(),
        record.gasBudgetId,
        { ...record.funding!, checkedAt: new Date().toISOString() },
        '0',
      ),
    );
    expect(held).toBe(0n);
    expect(t.f.state.signs).toBe(0);
    expect(t.f.state.posts).toBe(1);
    await t.f.restart();
    vi.setSystemTime(now);
    const recovered = new Safe4337SigningService(
      t.f.actions,
      t.f.db,
      t.f.config,
      {
        backend: t.f.backend,
        authorization: async () => 'Bearer offline-fixture',
        authorizeSponsorship: async (_context, terms) => ({
          termsHash: fingerprint(terms),
          consentReference: 'safe4337-consent',
          funding: {
            balanceWei: '5000000',
            blockNumber: '0x10',
            checkedAt: new Date().toISOString(),
          },
        }),
      },
      t.f.request,
    );
    await expect(
      recovered.sponsor(t.f.context, source.action_id),
    ).rejects.toMatchObject(denied);
    expect(t.f.state.posts).toBe(1);
    expect(
      await t.f.db.onboardingStore.transaction(
        (s) => s.supportedActions![source.action_id],
      ),
    ).toMatchObject({ status: 'denied', nonceReleased: true });
  } finally {
    vi.useRealTimers();
  }
});

it('recovers retained unsigned holds during a later funding admission without replaying the old quote', async () => {
  const t = await funded();
  const source = await t.f.source();
  await t.service.admit(t.f.context, source.action_id, t.f.operation);
  t.f.state.lostPaymaster = true;
  await expect(
    t.service.sponsor(t.f.context, source.action_id),
  ).rejects.toBeDefined();
  const record = t.f.db.sponsorship.load(source.action_id)!;
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Number(record.validUntil) * 1000 + 1000);
    t.f.state.nonce = 1;
    const next = await t.second();
    await expect(
      t.service.admit(
        { ...t.f.context, idempotencyKey: randomUUID() },
        next.action_id,
        { ...t.f.operation, nonce: '0x1' },
      ),
    ).resolves.toMatchObject({ operation_id: next.action_id });
    expect(
      await t.f.db.onboardingStore.transaction(
        (s) => s.supportedActions![source.action_id],
      ),
    ).toMatchObject({ status: 'denied', nonceReleased: true });
    expect(t.f.state.posts).toBe(1);
    expect(t.f.state.signs).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])(
  'retains published payload and possible private-signing exposure after wall-clock expiry (private attempt: %s)',
  async (privateAttempt) => {
    const t = await funded();
    const source = await t.f.source();
    await t.service.admit(t.f.context, source.action_id, t.f.operation);
    await t.service.sponsor(t.f.context, source.action_id);
    await t.service.prepareSignatureRequest(
      t.f.context,
      source.action_id,
      '100',
    );
    if (privateAttempt) {
      t.f.state.lostSign = true;
      await expect(
        t.service.sign(t.f.context, source.action_id),
      ).rejects.toBeDefined();
    }
    const record = t.f.db.sponsorship.load(source.action_id)!;
    expect(t.f.db.hasActionAttempts(record.signingActionId)).toBe(
      privateAttempt,
    );
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Number(record.validUntil) * 1000 + 1000);
      expect(await t.service.releaseUnsigned(source.action_id)).toBe(false);
      await expect(
        t.f.actions.requestCalls(
          { ...t.f.context, idempotencyKey: randomUUID() },
          t.f.input,
          async () => '0',
        ),
      ).rejects.toMatchObject({ code: 'wallet_attempt_conflict' });
      expect(
        await t.f.db.onboardingStore.transaction(
          (s) => s.supportedActions![source.action_id].nonceReleased,
        ),
      ).not.toBe(true);
      const held = await t.f.db.onboardingStore.transaction(() =>
        t.f.db.sponsorship.requiredFunding(
          randomUUID(),
          record.gasBudgetId,
          { ...record.funding!, checkedAt: new Date().toISOString() },
          '0',
        ),
      );
      expect(held).toBe(BigInt(record.maximumCostWei));
    } finally {
      vi.useRealTimers();
    }
  },
);

it('retains a possible private signing effect even when retained publication metadata is missing', async () => {
  const t = await funded();
  const source = await t.f.source();
  await t.service.admit(t.f.context, source.action_id, t.f.operation);
  await t.service.sponsor(t.f.context, source.action_id);
  t.f.state.lostSign = true;
  await expect(
    t.service.sign(t.f.context, source.action_id),
  ).rejects.toBeDefined();
  const record = t.f.db.sponsorship.load(source.action_id)!;
  expect(t.f.db.hasActionAttempts(record.signingActionId)).toBe(true);
  await t.f.db.onboardingStore.transaction((state) => {
    delete state.sponsorships![source.action_id].signatureCollection;
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Number(record.validUntil) * 1000 + 1000);
    expect(await t.service.releaseUnsigned(source.action_id)).toBe(false);
    await expect(
      t.f.actions.requestCalls(
        { ...t.f.context, idempotencyKey: randomUUID() },
        t.f.input,
        async () => '0',
      ),
    ).rejects.toMatchObject({ code: 'wallet_attempt_conflict' });
    const held = await t.f.db.onboardingStore.transaction(() =>
      t.f.db.sponsorship.requiredFunding(
        randomUUID(),
        record.gasBudgetId,
        { ...record.funding!, checkedAt: new Date().toISOString() },
        '0',
      ),
    );
    expect(held).toBe(BigInt(record.maximumCostWei));
  } finally {
    vi.useRealTimers();
  }
});
