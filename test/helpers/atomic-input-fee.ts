import { AbiCoder, Wallet, ZeroAddress, keccak256 } from 'ethers';
import golden from '../fixtures/uniswapx-v3-digests.json' with { type: 'json' };
import {
  atomicInputFeeRouteAbi,
  type AtomicInputFeeOrderPolicy,
} from '../../src/orders/atomic-input-fee.js';
import {
  dutchV3OrderAbi,
  hashBaseUniswapXV3Order,
} from '../../src/orders/uniswapx-v3.js';
const coder = AbiCoder.defaultAbiCoder();
const a = (digit: string) => '0x' + digit.repeat(40);
export function atomicOrderFixture(now = 1_800_000_000) {
  const order = structuredClone(golden.order);
  const signer = Wallet.createRandom();
  const inputToken = order.baseInput.token;
  const outputToken = order.baseOutputs[0].token;
  const safe = order.info.swapper;
  const policy: AtomicInputFeeOrderPolicy = {
    profile: 'uniswapx-v3-atomic-input-fee-v1',
    reactorCodeHash: '0x' + 'ab'.repeat(32),
    filler: { address: a('7'), codeHash: '0x' + 'ab'.repeat(32) },
    swapHelper: { address: a('8'), codeHash: '0x' + 'cd'.repeat(32) },
    feeRecipient: a('5'),
    maximumValiditySeconds: 120,
    maximumQuoteAgeSeconds: 30,
    maximumSlippageBps: 100,
    maximumFillCostWei: '100000000000000',
    protocols: [3],
    pricePolicy: { profile: 'fixture-price-v1' },
    routes: [
      {
        tokenIn: { address: inputToken, codeHash: '0x' + '12'.repeat(32) },
        tokenOut: { address: outputToken, codeHash: '0x' + '34'.repeat(32) },
        feeAmountUnits: '100',
        maximumInputUnits: '10000',
        maximumLifetimeInputUnits: '20000',
      },
    ],
  };
  const route = {
    tokenIn: inputToken,
    tokenOut: outputToken,
    sourceVault: ZeroAddress,
    destinationVault: ZeroAddress,
    amount: '9900',
    protocol: 3,
    path: '0x010203',
    quote: {
      assetsIn: '9900',
      assetsOut: '6000',
      amountOut: '5900',
      quotedAt: now,
      deadline: now + 60,
      slippageBps: 100,
    },
  };
  const curve = { relativeBlocks: 0, relativeAmounts: [] as number[] };
  order.info.deadline = now + 60;
  order.info.additionalValidationContract = policy.filler.address;
  order.info.additionalValidationData = coder.encode(
    ['bytes32'],
    [keccak256(coder.encode([atomicInputFeeRouteAbi], [route]))],
  );
  order.cosigner = signer.address;
  order.startingBaseFee = 0;
  order.baseInput = {
    ...order.baseInput,
    startAmount: 10000,
    maxAmount: 10000,
    curve: { relativeBlocks: 0, relativeAmounts: [] },
    adjustmentPerGweiBaseFee: 0,
  };
  order.baseOutputs = [
    {
      ...order.baseOutputs[0],
      token: inputToken,
      recipient: policy.feeRecipient,
      startAmount: '100',
      minAmount: '100',
      curve,
      adjustmentPerGweiBaseFee: 0,
    },
    {
      ...order.baseOutputs[0],
      token: outputToken,
      recipient: safe,
      startAmount: '5900',
      minAmount: '5900',
      curve,
      adjustmentPerGweiBaseFee: 0,
    },
  ];
  order.cosignerData = {
    decayStartBlock: 0,
    exclusiveFiller: policy.filler.address,
    exclusivityOverrideBps: 0,
    inputAmount: 0,
    outputAmounts: [0, 0],
  };
  const encode = () => coder.encode([dutchV3OrderAbi], [order]);
  const encodedRoute = () => coder.encode([atomicInputFeeRouteAbi], [route]);
  const sign = () => {
    order.cosignature = signer.signingKey.sign(
      hashBaseUniswapXV3Order(encode(), safe).cosignerDigest,
    ).serialized;
  };
  sign();
  return { order, route, safe, policy, encode, encodedRoute, sign };
}
