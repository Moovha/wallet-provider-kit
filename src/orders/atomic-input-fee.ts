import { ethers } from 'ethers';
import { WalletProviderError } from '../domain/signing.js';
import type { PinnedContract } from '../execution/approved-calls.js';
import {
  validSolverPricePolicy,
  type SolverPricePolicy,
} from './price-policy.js';
import {
  baseDutchV3Reactor,
  dutchV3OrderAbi,
  hashBaseUniswapXV3Order,
  type UniswapXV3Digests,
} from './uniswapx-v3.js';

export const atomicInputFeeRouteAbi =
  'tuple(address tokenIn,address tokenOut,address sourceVault,address destinationVault,uint256 amount,uint8 protocol,bytes path,tuple(uint256 assetsIn,uint256 assetsOut,uint256 amountOut,uint48 quotedAt,uint48 deadline,uint16 slippageBps) quote)';

/** Operator-selected protocol limits. Asset pricing and fee schedules belong to the application. */
export interface AtomicInputFeeOrderPolicy {
  profile: 'uniswapx-v3-atomic-input-fee-v1';
  reactorCodeHash: string;
  filler: PinnedContract;
  swapHelper: PinnedContract;
  feeRecipient: string;
  maximumValiditySeconds: number;
  maximumQuoteAgeSeconds: number;
  maximumSlippageBps: number;
  maximumFillCostWei: string;
  protocols: number[];
  pricePolicy: SolverPricePolicy;
  routes: {
    tokenIn: PinnedContract;
    tokenOut: PinnedContract;
    feeAmountUnits: string;
    maximumInputUnits: string;
    maximumLifetimeInputUnits: string;
  }[];
}

export interface AtomicInputFeeOrderReview extends UniswapXV3Digests {
  profile: 'uniswapx-v3-atomic-input-fee-v1';
  swapper: string;
  recipient?: never;
  nonce: string;
  tokenIn: string;
  tokenOut: string;
  amountInUnits: string;
  minimumAmountOutUnits: string;
  deadline: number;
  fee: {
    policy: 'uniswapx_fixed_input_fee_v1';
    token: string;
    recipient: string;
    amountUnits: string;
  };
  settlement: {
    filler: string;
    routeHash: string;
    encodedRoute: string;
  };
}

const same = (left: string, right: string) =>
  left.toLowerCase() === right.toLowerCase();
const address = (v: string) => ethers.isAddress(v) && BigInt(v) !== 0n;
const units = (v: string) =>
  /^[1-9][0-9]{0,38}$/.test(v) && BigInt(v) < 2n ** 128n;
const pin = (p: PinnedContract) =>
  address(p.address) &&
  /^0x[a-f0-9]{64}$/.test(p.codeHash) &&
  (!p.implementation ||
    (address(p.implementation.address) &&
      /^0x[a-f0-9]{64}$/.test(p.implementation.codeHash) &&
      (p.implementation.storageLayout === undefined ||
        ['eip1967', 'zeppelinos'].includes(p.implementation.storageLayout))));

export function validateAtomicInputFeeOrderPolicy(
  policy: AtomicInputFeeOrderPolicy,
): void {
  try {
    if (
      policy.profile !== 'uniswapx-v3-atomic-input-fee-v1' ||
      !/^0x[a-f0-9]{64}$/.test(policy.reactorCodeHash) ||
      !pin(policy.filler) ||
      !pin(policy.swapHelper) ||
      policy.filler.implementation ||
      policy.swapHelper.implementation ||
      !address(policy.feeRecipient) ||
      !Number.isInteger(policy.maximumValiditySeconds) ||
      policy.maximumValiditySeconds < 30 ||
      policy.maximumValiditySeconds > 600 ||
      !Number.isInteger(policy.maximumQuoteAgeSeconds) ||
      policy.maximumQuoteAgeSeconds < 1 ||
      policy.maximumQuoteAgeSeconds > 30 ||
      !Number.isInteger(policy.maximumSlippageBps) ||
      policy.maximumSlippageBps < 0 ||
      policy.maximumSlippageBps > 1000 ||
      !validSolverPricePolicy(policy.pricePolicy) ||
      !units(policy.maximumFillCostWei) ||
      !Array.isArray(policy.protocols) ||
      policy.protocols.length === 0 ||
      policy.protocols.length > 8 ||
      new Set(policy.protocols).size !== policy.protocols.length ||
      policy.protocols.some((p) => !Number.isInteger(p) || p < 1 || p > 255) ||
      !Array.isArray(policy.routes) ||
      policy.routes.length === 0 ||
      policy.routes.length > 4
    )
      throw new Error();
    const pairs = new Set<string>();
    for (const route of policy.routes) {
      const pair = (
        route.tokenIn.address + route.tokenOut.address
      ).toLowerCase();
      if (
        !pin(route.tokenIn) ||
        !pin(route.tokenOut) ||
        same(route.tokenIn.address, route.tokenOut.address) ||
        !units(route.feeAmountUnits) ||
        !units(route.maximumInputUnits) ||
        !units(route.maximumLifetimeInputUnits) ||
        BigInt(route.feeAmountUnits) >= BigInt(route.maximumInputUnits) ||
        BigInt(route.maximumInputUnits) >
          BigInt(route.maximumLifetimeInputUnits) ||
        pairs.has(pair) ||
        [
          policy.filler.address,
          policy.swapHelper.address,
          baseDutchV3Reactor,
          route.tokenIn.address,
          route.tokenOut.address,
        ].some((v) => same(v, policy.feeRecipient))
      )
        throw new Error();
      pairs.add(pair);
    }
  } catch {
    throw new WalletProviderError('wallet_provider_configuration');
  }
}

/** Decodes the complete fixed-fee order and route; no supplied digest or quote metadata is authority. */
export function reviewAtomicInputFeeOrder(
  encodedOrder: string,
  encodedRoute: string,
  safe: string,
  policy: AtomicInputFeeOrderPolicy,
  now = Math.floor(Date.now() / 1000),
): AtomicInputFeeOrderReview {
  try {
    validateAtomicInputFeeOrderPolicy(policy);
    if (
      !address(safe) ||
      same(safe, policy.feeRecipient) ||
      same(safe, policy.filler.address)
    )
      throw new Error();
    if (
      !/^0x(?:[0-9a-fA-F]{2})+$/.test(encodedRoute) ||
      encodedRoute.length > 16386
    )
      throw new Error();
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const digests = hashBaseUniswapXV3Order(encodedOrder, safe);
    const [order] = coder.decode([dutchV3OrderAbi], encodedOrder);
    const [route] = coder.decode([atomicInputFeeRouteAbi], encodedRoute);
    if (
      coder.encode([atomicInputFeeRouteAbi], [route]).toLowerCase() !==
      encodedRoute.toLowerCase()
    )
      throw new Error();
    const approved = policy.routes.find(
      (r) =>
        same(r.tokenIn.address, route.tokenIn) &&
        same(r.tokenOut.address, route.tokenOut),
    );
    if (!approved) throw new Error();
    const gross = order.baseInput.maxAmount as bigint;
    const fee = BigInt(approved.feeAmountUnits);
    const deadline = Number(order.info.deadline);
    const routeHash = ethers.keccak256(encodedRoute);
    if (
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(deadline) ||
      deadline <= now ||
      deadline > now + policy.maximumValiditySeconds ||
      !same(order.info.reactor, baseDutchV3Reactor) ||
      !same(order.info.swapper, safe) ||
      !same(order.info.additionalValidationContract, policy.filler.address) ||
      order.info.additionalValidationData !==
        coder.encode(['bytes32'], [routeHash]) ||
      !same(order.baseInput.token, approved.tokenIn.address) ||
      gross <= fee ||
      gross > BigInt(approved.maximumInputUnits) ||
      order.baseInput.startAmount !== gross ||
      order.baseInput.adjustmentPerGweiBaseFee !== 0n ||
      order.baseInput.curve.relativeBlocks !== 0n ||
      order.baseInput.curve.relativeAmounts.length !== 0 ||
      order.startingBaseFee !== 0n ||
      order.baseOutputs.length !== 2 ||
      order.cosignerData.inputAmount !== 0n ||
      order.cosignerData.exclusivityOverrideBps !== 0n ||
      !same(order.cosignerData.exclusiveFiller, policy.filler.address) ||
      order.cosignerData.outputAmounts.length !== 2 ||
      order.cosignerData.outputAmounts.some((n: bigint) => n !== 0n) ||
      !address(order.cosigner) ||
      !/^0x[0-9a-fA-F]{130}$/.test(order.cosignature) ||
      !same(
        ethers.recoverAddress(digests.cosignerDigest, order.cosignature),
        order.cosigner,
      )
    )
      throw new Error();
    const [feeOutput, userOutput] = order.baseOutputs;
    if (
      !same(feeOutput.token, approved.tokenIn.address) ||
      !same(feeOutput.recipient, policy.feeRecipient) ||
      feeOutput.startAmount !== fee ||
      feeOutput.minAmount !== fee ||
      !same(userOutput.token, approved.tokenOut.address) ||
      !same(userOutput.recipient, safe) ||
      userOutput.startAmount <= 0n ||
      userOutput.startAmount !== userOutput.minAmount ||
      order.baseOutputs.some(
        (o: {
          adjustmentPerGweiBaseFee: bigint;
          curve: { relativeBlocks: bigint; relativeAmounts: bigint[] };
        }) =>
          o.adjustmentPerGweiBaseFee !== 0n ||
          o.curve.relativeBlocks !== 0n ||
          o.curve.relativeAmounts.length !== 0,
      ) ||
      route.sourceVault !== ethers.ZeroAddress ||
      route.destinationVault !== ethers.ZeroAddress ||
      route.amount !== gross - fee ||
      route.quote.assetsIn !== route.amount ||
      route.quote.amountOut !== userOutput.minAmount ||
      route.quote.assetsOut < userOutput.minAmount ||
      route.quote.deadline !== order.info.deadline ||
      route.quote.quotedAt > BigInt(now) ||
      BigInt(now) - route.quote.quotedAt >
        BigInt(policy.maximumQuoteAgeSeconds) ||
      route.quote.slippageBps > BigInt(policy.maximumSlippageBps) ||
      !policy.protocols.includes(Number(route.protocol)) ||
      route.path.length > 8194 ||
      route.path === '0x'
    )
      throw new Error();
    return {
      ...digests,
      profile: 'uniswapx-v3-atomic-input-fee-v1',
      swapper: ethers.getAddress(safe),
      nonce: order.info.nonce.toString(),
      tokenIn: ethers.getAddress(approved.tokenIn.address),
      tokenOut: ethers.getAddress(approved.tokenOut.address),
      amountInUnits: gross.toString(),
      minimumAmountOutUnits: userOutput.minAmount.toString(),
      deadline,
      fee: {
        policy: 'uniswapx_fixed_input_fee_v1',
        token: ethers.getAddress(approved.tokenIn.address),
        recipient: ethers.getAddress(policy.feeRecipient),
        amountUnits: fee.toString(),
      },
      settlement: {
        filler: ethers.getAddress(policy.filler.address),
        routeHash,
        encodedRoute,
      },
    };
  } catch {
    throw new WalletProviderError('wallet_provider_input');
  }
}
