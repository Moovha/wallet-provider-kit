import { randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { serviceFixture, codeHash } from './helpers/uniswapx.js';
import { reviewUniswapXV3Order } from '../src/orders/uniswapx-v3.js';
import {
  reviewApplicationOrder,
  type InstalledOrderProtocol,
  type ApplicationOrderPolicy,
} from '../src/orders/application-protocol.js';
import { createServer } from '../src/service/server.js';
const fixtures: Awaited<ReturnType<typeof serviceFixture>>[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});
async function fixture(permission = true) {
  const observed = {
    dispatches: 0,
    fail: false,
    revoke: async () => {},
    stateDenied: false,
  };
  let baseline: Parameters<typeof reviewUniswapXV3Order>[2];
  const sha256 = randomBytes(32).toString('hex');
  const installed: InstalledOrderProtocol = {
    sha256,
    protocol: {
      version: 1,
      profile: 'fixture-order-protocol-v1',
      validate: () => true,
      review: ({ quote, safe, now, recipient }) => {
        const decoded = reviewUniswapXV3Order(
          String(quote.encodedOrder),
          safe,
          baseline,
          now,
          recipient,
        );
        return {
          ...decoded,
          profile: 'application-order-v1',
          fee: { ...decoded.fee },
          details: { reference: 'offline-fixture' },
        };
      },
      verifyState: async ({ rpc }) => {
        if (observed.stateDenied) throw new Error('offline state denied');
        await rpc.call('eth_chainId', []);
      },
      settlement: () => ({ data: '0x1234' }),
      verifyReceipt: () => null,
    },
  };
  const f = await serviceFixture(permission, false, false, undefined, {
    configure: (f) => {
      baseline = structuredClone(f.policy);
      const policy: ApplicationOrderPolicy = {
        profile: 'application-order-v1',
        adapter: { profile: installed.protocol.profile, sha256 },
        reactorCodeHash: f.policy.reactorCodeHash,
        maximumValiditySeconds: f.policy.maximumValiditySeconds,
        pricePolicy: f.policy.pricePolicy,
        routes: f.policy.routes,
        rules: { fixture: 'offline' },
        settlement: {
          target: {
            address: '0x7777777777777777777777777777777777777777',
            codeHash,
          },
          pins: [],
          maximumCostWei: '100000000',
        },
      };
      return policy;
    },
    installed,
    rpcValues: () => ({}),
    dispatch: async (input) => {
      await observed.revoke();
      await input.beforeEffect();
      observed.dispatches++;
      if (observed.fail) throw new Error('offline outcome unknown');
    },
  });
  fixtures.push(f);
  return { f, observed, installed };
}
it('uses an installed application module while keeping signing and durable dispatch in the host', async () => {
  const { f, observed } = await fixture();
  const result = await f.service.submit(f.context, f.accountId, f.quote());
  expect(result.review.profile).toBe('application-order-v1');
  expect(f.state.signs).toBe(1);
  expect(f.state.posts).toBe(0);
  expect(observed.dispatches).toBe(1);
  await f.restart();
  await f.service.submit(f.context, f.accountId, f.quote());
  expect(f.state.signs).toBe(1);
  expect(observed.dispatches).toBe(1);
});
it('keeps a lost settlement response without replacement signing or dispatch', async () => {
  const { f, observed } = await fixture();
  observed.fail = true;
  expect(
    (await f.service.submit(f.context, f.accountId, f.quote())).status,
  ).toBe('unknown');
  await f.restart();
  await f.service.runOnce();
  await f.service.submit(f.context, f.accountId, f.quote());
  expect(observed.dispatches).toBe(1);
  expect(f.state.signs).toBe(1);
});
it('requires current owner permission before any protocol RPC or signing', async () => {
  const { f, observed } = await fixture(false);
  await expect(
    f.service.submit(f.context, f.accountId, f.quote()),
  ).rejects.toThrow('wallet_authorization_denied');
  expect(f.state.rpc).toBe(0);
  expect(f.state.signs).toBe(0);
  expect(observed.dispatches).toBe(0);
});
it('rechecks identity before application settlement', async () => {
  const { f, observed } = await fixture();
  observed.revoke = async () => {
    await f.db.onboardingStore.transaction((s) => {
      s.accounts[f.accountId].acceptedUntil = Date.now() - 1;
    });
  };
  await expect(
    f.service.submit(f.context, f.accountId, f.quote()),
  ).rejects.toThrow('wallet_authorization_denied');
  expect(observed.dispatches).toBe(0);
});
it('denies failed application state verification before maker signing', async () => {
  const { f, observed } = await fixture();
  observed.stateDenied = true;
  await expect(
    f.service.submit(f.context, f.accountId, f.quote()),
  ).rejects.toThrow();
  expect(f.state.signs).toBe(0);
  expect(observed.dispatches).toBe(0);
});
it('enforces canonical input and digests independently of the installed review', async () => {
  const { f, installed } = await fixture();
  const policy = f.orderPolicy as ApplicationOrderPolicy;
  const original = installed.protocol.review;
  for (const field of [
    'amountInUnits',
    'nonce',
    'deadline',
    'permit2Digest',
  ] as const) {
    installed.protocol.review = (input) => ({
      ...original(input),
      [field]:
        field === 'deadline'
          ? Math.floor(Date.now() / 1000) + 200
          : field === 'permit2Digest'
            ? '0x' + '12'.repeat(32)
            : '999',
    });
    expect(() =>
      reviewApplicationOrder(f.quote(), f.safe, policy, installed),
    ).toThrow('wallet_authorization_denied');
  }
  installed.protocol.review = original;
  expect(() =>
    reviewApplicationOrder(f.quote(), f.safe, policy, {
      ...installed,
      sha256: 'a'.repeat(64),
    }),
  ).toThrow('wallet_authorization_denied');
});
it('serializes only the generic application review contract and keeps the private signature out of responses', async () => {
  const { f } = await fixture();
  const app = await createServer({
    uniswapXOrders: f.service,
    authenticate: async () => f.context.principal,
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${f.accountId}/uniswapx-orders`,
      headers: { 'idempotency-key': f.context.idempotencyKey },
      payload: { quote: f.quote() },
    });
    expect(response.statusCode).toBe(202);
    expect(response.json().review).toMatchObject({
      profile: 'application-order-v1',
      details: { reference: 'offline-fixture' },
    });
    expect(response.json()).not.toHaveProperty('signature');
  } finally {
    await app.close();
  }
});

it('loads only bounded, hash-pinned operator modules with the complete generic contract', async () => {
  const { mkdtemp, writeFile, rm, symlink } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const { loadApplicationOrderProtocol } =
    await import('../src/orders/application-protocol.js');
  const directory = await mkdtemp(join(tmpdir(), 'order-protocol-'));
  try {
    const source =
      "export function createOrderProtocolAdapter(...args){if(args.length)throw new Error('unexpected capability');return {version:1,profile:'fixture-order-protocol-v1',validate(){return true},review(){},async verifyState(){},settlement(){return {data:'0x1234'}},verifyReceipt(){return null}}}";
    await writeFile(join(directory, 'protocol.mjs'), source);
    const sha256 = createHash('sha256').update(source).digest('hex');
    expect(
      await loadApplicationOrderProtocol(undefined, directory),
    ).toBeUndefined();
    expect(
      (
        await loadApplicationOrderProtocol(
          { path: 'protocol.mjs', sha256 },
          directory,
        )
      )?.sha256,
    ).toBe(sha256);
    await expect(
      loadApplicationOrderProtocol(
        { path: 'protocol.mjs', sha256: '00'.repeat(32) },
        directory,
      ),
    ).rejects.toThrow('wallet_provider_configuration');
    await symlink(
      join(directory, 'protocol.mjs'),
      join(directory, 'alias.mjs'),
    );
    await expect(
      loadApplicationOrderProtocol({ path: 'alias.mjs', sha256 }, directory),
    ).rejects.toThrow('wallet_provider_configuration');
    const malformed =
      'export function createOrderProtocolAdapter(){return {version:1}}';
    await writeFile(join(directory, 'invalid.mjs'), malformed);
    await expect(
      loadApplicationOrderProtocol(
        {
          path: 'invalid.mjs',
          sha256: createHash('sha256').update(malformed).digest('hex'),
        },
        directory,
      ),
    ).rejects.toThrow('wallet_provider_configuration');
    const oversized = ' '.repeat(2097153);
    await writeFile(join(directory, 'large.mjs'), oversized);
    await expect(
      loadApplicationOrderProtocol(
        {
          path: 'large.mjs',
          sha256: createHash('sha256').update(oversized).digest('hex'),
        },
        directory,
      ),
    ).rejects.toThrow('wallet_provider_configuration');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
it('keeps receipt inclusion and decoded gross/net bounds in the host', async () => {
  const { verifyOrderFillReceipt } = await import('../src/orders/recovery.js');
  const { f, installed } = await fixture();
  const review = reviewApplicationOrder(
    f.quote(),
    f.safe,
    f.orderPolicy as ApplicationOrderPolicy,
    installed,
  );
  const receipt = {
    status: '0x1',
    transactionHash: '0x' + 'ab'.repeat(32),
    blockHash: '0x' + 'cd'.repeat(32),
    blockNumber: '0x1',
    logs: [],
  };
  const proof = {
    transactionHash: receipt.transactionHash,
    blockHash: receipt.blockHash,
    blockNumber: 1,
    finality: 'base-safe' as const,
    inputAmountUnits: review.amountInUnits,
    outputAmountUnits: review.minimumAmountOutUnits,
    feeAmountUnits: '0',
  };
  installed.protocol.verifyReceipt = () => proof;
  expect(verifyOrderFillReceipt(review, receipt, installed)).toEqual(proof);
  expect(
    verifyOrderFillReceipt(review, { ...receipt, status: '0x0' }, installed),
  ).toBeNull();
  for (const change of [
    { transactionHash: '0x' + '12'.repeat(32) },
    { blockNumber: 2 },
    { inputAmountUnits: '1' },
    { outputAmountUnits: '1' },
    { feeAmountUnits: '-1' },
  ]) {
    installed.protocol.verifyReceipt = () => ({ ...proof, ...change });
    expect(verifyOrderFillReceipt(review, receipt, installed)).toBeNull();
  }
});

it('selects retained module bytes only for historical recovery', async () => {
  const { recoveryOrderProtocol } =
    await import('../src/orders/application-protocol.js');
  const { f, installed } = await fixture();
  const policy = f.orderPolicy as ApplicationOrderPolicy;
  const replacement = { ...installed, sha256: 'aa'.repeat(32) };
  expect(recoveryOrderProtocol(policy, replacement, [installed])).toBe(
    installed,
  );
  expect(() => recoveryOrderProtocol(policy, replacement, [])).toThrow(
    'wallet_authorization_denied',
  );
  expect(() =>
    reviewApplicationOrder(f.quote(), f.safe, policy, replacement),
  ).toThrow('wallet_authorization_denied');
});
