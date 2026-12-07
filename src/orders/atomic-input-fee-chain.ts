import { Interface } from 'ethers';
import { WalletProviderError } from '../domain/signing.js';
import type { PinnedContract } from '../execution/approved-calls.js';
import type { OrderRpc } from './price-policy.js';
import { baseDutchV3Reactor } from './uniswapx-v3.js';
import {
  atomicInputFeeRouteAbi,
  type AtomicInputFeeOrderPolicy,
  type AtomicInputFeeOrderReview,
} from './atomic-input-fee.js';

export const atomicInputFeeFillerInterface = new Interface([
  `function fill((bytes order,bytes sig) signedOrder,bytes32 orderHash,${atomicInputFeeRouteAbi} route)`,
  'function reactor() view returns(address)',
  'function reactorCodeHash() view returns(bytes32)',
  'function swapHelper() view returns(address)',
  'function swapHelperCodeHash() view returns(bytes32)',
  'function inputToken() view returns(address)',
  'function outputToken() view returns(address)',
  'function swapper() view returns(address)',
  'function feeRecipient() view returns(address)',
  'function deploymentChainId() view returns(uint256)',
  'function spentInput() view returns(uint256)',
  'function maximumInputUnits() view returns(uint256)',
  'function maximumLifetimeInputUnits() view returns(uint256)',
  'function feeFor(uint256) view returns(uint256)',
]);

/** Reads one canonical snapshot. A decoded draft is insufficient to establish settlement permission. */
export async function verifyAtomicInputFeeState(options: {
  rpc: OrderRpc;
  policy: AtomicInputFeeOrderPolicy;
  review: AtomicInputFeeOrderReview;
  block: { blockHash: string; requireCanonical: true };
  pin: (contract: PinnedContract) => Promise<void>;
}): Promise<void> {
  try {
    const { policy, review, rpc, block } = options;
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const route = policy.routes.find(
      (r) =>
        same(r.tokenIn.address, review.tokenIn) &&
        same(r.tokenOut.address, review.tokenOut),
    );
    if (!route || !same(review.settlement.filler, policy.filler.address))
      throw new Error();
    await Promise.all([
      options.pin(policy.filler),
      options.pin(policy.swapHelper),
    ]);
    const names = [
      'reactor',
      'reactorCodeHash',
      'swapHelper',
      'swapHelperCodeHash',
      'inputToken',
      'outputToken',
      'swapper',
      'feeRecipient',
      'deploymentChainId',
      'spentInput',
      'maximumInputUnits',
      'maximumLifetimeInputUnits',
      'feeFor',
    ];
    const results = await Promise.all(
      names.map(async (name) => {
        const result = await rpc.call('eth_call', [
          {
            to: policy.filler.address,
            data: atomicInputFeeFillerInterface.encodeFunctionData(
              name,
              name === 'feeFor' ? [review.amountInUnits] : [],
            ),
          },
          block,
        ]);
        return atomicInputFeeFillerInterface.decodeFunctionResult(
          name,
          String(result),
        )[0];
      }),
    );
    const [
      reactor,
      reactorHash,
      helper,
      helperHash,
      tokenIn,
      tokenOut,
      swapper,
      recipient,
      chainId,
      spent,
      maximum,
      lifetime,
      fee,
    ] = results;
    if (
      !same(reactor, baseDutchV3Reactor) ||
      reactorHash !== policy.reactorCodeHash ||
      !same(helper, policy.swapHelper.address) ||
      helperHash !== policy.swapHelper.codeHash ||
      !same(tokenIn, review.tokenIn) ||
      !same(tokenOut, review.tokenOut) ||
      !same(swapper, review.swapper) ||
      !same(recipient, policy.feeRecipient) ||
      chainId !== 8453n ||
      fee !== BigInt(route.feeAmountUnits) ||
      fee !== BigInt(review.fee.amountUnits) ||
      maximum < BigInt(route.maximumInputUnits) ||
      lifetime < BigInt(route.maximumLifetimeInputUnits) ||
      spent + BigInt(review.amountInUnits) > lifetime
    )
      throw new Error();
  } catch {
    throw new WalletProviderError('wallet_authorization_denied');
  }
}
