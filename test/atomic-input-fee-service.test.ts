import { createServer } from '../src/service/server.js';
import { afterEach, expect, it } from 'vitest';
import { AbiCoder, Wallet, ZeroAddress, keccak256 } from 'ethers';
import { serviceFixture, codeHash, feeRecipient } from './helpers/uniswapx.js';
import {
  atomicInputFeeRouteAbi,
  type AtomicInputFeeOrderPolicy,
} from '../src/orders/atomic-input-fee.js';
import {
  baseDutchV3Reactor,
  hashBaseUniswapXV3Order,
} from '../src/orders/uniswapx-v3.js';

const fixtures: Awaited<ReturnType<typeof serviceFixture>>[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});
async function fixture(permission = true) {
  const coder = AbiCoder.defaultAbiCoder();
  const cosigner = Wallet.createRandom();
  const values: Record<string, unknown[]> = {};
  const effects = {
    fills: 0,
    fail: false,
    signatures: [] as string[],
    before: async () => {},
  };
  const f = await serviceFixture(
    permission,
    false,
    false,
    {
      policy: { profile: 'fixture-atomic-price-v1' },
      createAdapter: () => ({
        version: 1,
        validate: () => true,
        assess: async () => ({
          minimumRequiredOutUnits: '1',
          validUntil: Math.floor(Date.now() / 1000) + 60,
          proof: { profile: 'fixture-atomic-price-v1' },
        }),
      }),
    },
    {
      configure(f) {
        const policy: AtomicInputFeeOrderPolicy = {
          profile: 'uniswapx-v3-atomic-input-fee-v1',
          reactorCodeHash: codeHash,
          filler: {
            address: '0x7777777777777777777777777777777777777777',
            codeHash,
          },
          swapHelper: {
            address: '0x8888888888888888888888888888888888888888',
            codeHash,
          },
          feeRecipient,
          maximumValiditySeconds: 120,
          maximumQuoteAgeSeconds: 30,
          maximumSlippageBps: 100,
          maximumFillCostWei: '100000000000000',
          protocols: [3],
          pricePolicy: { profile: 'fixture-atomic-price-v1' },
          routes: [
            {
              ...f.policy.routes[0],
              feeAmountUnits: '10000',
              maximumLifetimeInputUnits: '2000000',
            },
          ],
        };
        const now = Math.floor(Date.now() / 1000);
        const encodedRoute = coder.encode(
          [atomicInputFeeRouteAbi],
          [
            {
              tokenIn: policy.routes[0].tokenIn.address,
              tokenOut: policy.routes[0].tokenOut.address,
              sourceVault: ZeroAddress,
              destinationVault: ZeroAddress,
              amount: '990000',
              protocol: 3,
              path: '0x010203',
              quote: {
                assetsIn: '990000',
                assetsOut: '990000',
                amountOut: '980100',
                quotedAt: now,
                deadline: now + 120,
                slippageBps: 100,
              },
            },
          ],
        );
        f.order.info.deadline = now + 120;
        f.order.info.additionalValidationContract = policy.filler.address;
        f.order.info.additionalValidationData = coder.encode(
          ['bytes32'],
          [keccak256(encodedRoute)],
        );
        f.order.cosigner = cosigner.address;
        f.order.startingBaseFee = 0;
        f.order.baseInput.curve = { relativeBlocks: 0, relativeAmounts: [] };
        f.order.baseInput.adjustmentPerGweiBaseFee = 0;
        const output = f.order.baseOutputs[0];
        f.order.baseOutputs = [
          {
            ...output,
            token: policy.routes[0].tokenIn.address,
            recipient: feeRecipient,
            startAmount: '10000',
            minAmount: '10000',
            curve: { relativeBlocks: 0, relativeAmounts: [] },
            adjustmentPerGweiBaseFee: 0,
          },
          {
            ...output,
            recipient: f.safe,
            startAmount: '980100',
            minAmount: '980100',
            curve: { relativeBlocks: 0, relativeAmounts: [] },
            adjustmentPerGweiBaseFee: 0,
          },
        ];
        f.order.cosignerData = {
          decayStartBlock: 0,
          exclusiveFiller: policy.filler.address,
          exclusivityOverrideBps: 0,
          inputAmount: 0,
          outputAmounts: [0, 0],
        };
        f.quote = () => {
          f.order.cosignature = cosigner.signingKey.sign(
            hashBaseUniswapXV3Order(f.encode(), f.safe).cosignerDigest,
          ).serialized;
          return {
            encodedOrder: f.encode(),
            orderId: hashBaseUniswapXV3Order(f.encode(), f.safe).witnessHash,
            orderInfo: { chainId: 8453, atomicRoute: encodedRoute },
          };
        };
        Object.assign(values, {
          reactor: [baseDutchV3Reactor],
          reactorCodeHash: [codeHash],
          swapHelper: [policy.swapHelper.address],
          swapHelperCodeHash: [codeHash],
          inputToken: [policy.routes[0].tokenIn.address],
          outputToken: [policy.routes[0].tokenOut.address],
          swapper: [f.safe],
          feeRecipient: [feeRecipient],
          deploymentChainId: [8453],
          spentInput: [0],
          maximumInputUnits: [1000000],
          maximumLifetimeInputUnits: [2000000],
          feeFor: [10000],
        });
        return policy;
      },
      rpcValues: () => values,
      dispatch: async (input) => {
        await effects.before();
        await input.beforeEffect();
        effects.fills++;
        effects.signatures.push(input.signature);
        if (effects.fail) throw new Error('offline outcome lost');
      },
    },
  );
  fixtures.push(f);
  return { f, effects, values };
}
it('retains private maker signing and one atomic dispatch across restart', async () => {
  const { f, effects } = await fixture();
  const result = await f.service.submit(f.context, f.accountId, f.quote());
  expect(effects.fills).toBe(1);
  expect(f.state.posts).toBe(0);
  expect(f.state.signs).toBe(1);
  expect(result.review?.fee).toMatchObject({
    policy: 'uniswapx_fixed_input_fee_v1',
    amountUnits: '10000',
  });
  expect(JSON.stringify(result)).not.toContain(effects.signatures[0]);
  await f.restart();
  const repeated = await f.service.submit(f.context, f.accountId, f.quote());
  expect(repeated.order_id).toBe(result.order_id);
  expect(effects.fills).toBe(1);
  expect(f.state.signs).toBe(1);
});
it('keeps an uncertain atomic outcome without a second dispatch', async () => {
  const { f, effects } = await fixture();
  effects.fail = true;
  expect(
    (await f.service.submit(f.context, f.accountId, f.quote())).status,
  ).toBe('unknown');
  await f.restart();
  await f.service.runOnce();
  await f.service.submit(f.context, f.accountId, f.quote());
  expect(effects.fills).toBe(1);
  expect(f.state.signs).toBe(1);
  expect(f.state.posts).toBe(0);
});
it('requires current order permission before chain reads or signing', async () => {
  const { f, effects } = await fixture(false);
  await expect(
    f.service.submit(f.context, f.accountId, f.quote()),
  ).rejects.toThrow('wallet_authorization_denied');
  expect(f.state.rpc).toBe(0);
  expect(f.state.signs).toBe(0);
  expect(effects.fills).toBe(0);
});
it('does not sign or fill before bounded Permit2 approval', async () => {
  const { f, effects } = await fixture();
  f.state.allowance = 0n;
  expect(
    (await f.service.submit(f.context, f.accountId, f.quote())).status,
  ).toBe('requires_approval');
  expect(f.state.signs).toBe(0);
  expect(effects.fills).toBe(0);
  f.state.allowance = 1000000n;
  await f.service.submit(f.context, f.accountId, f.quote());
  expect(effects.fills).toBe(1);
});
it.each(['feeFor', 'swapper', 'spentInput'])(
  'denies incompatible canonical %s before maker signing',
  async (name) => {
    const { f, effects, values } = await fixture();
    values[name] =
      name === 'swapper'
        ? [feeRecipient]
        : name === 'feeFor'
          ? [10001]
          : [2000000];
    await expect(
      f.service.submit(f.context, f.accountId, f.quote()),
    ).rejects.toThrow('wallet_authorization_denied');
    expect(f.state.signs).toBe(0);
    expect(effects.fills).toBe(0);
  },
);
it('checks current identity again immediately before atomic dispatch', async () => {
  const { f, effects } = await fixture();
  effects.before = async () => {
    await f.db.onboardingStore.transaction((s) => {
      s.accounts[f.accountId].acceptedUntil = Date.now() - 1;
    });
  };
  await expect(
    f.service.submit(f.context, f.accountId, f.quote()),
  ).rejects.toThrow('wallet_authorization_denied');
  expect(effects.fills).toBe(0);
  expect(f.state.posts).toBe(0);
});

it('serializes the atomic receipt profile without dropping the exact fee or route commitment', async () => {
  const { f, effects } = await fixture();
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
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json().review).toMatchObject({
      profile: 'uniswapx-v3-atomic-input-fee-v1',
      fee: { policy: 'uniswapx_fixed_input_fee_v1', amountUnits: '10000' },
      settlement: { filler: '0x7777777777777777777777777777777777777777' },
    });
    expect(response.body).not.toContain(effects.signatures[0]);
    expect(response.json()).not.toHaveProperty('batch_id');
  } finally {
    await app.close();
  }
});
