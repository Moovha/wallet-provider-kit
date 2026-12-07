import { WalletProviderError } from '../domain/signing.js';
import {
  reviewUniswapXV3Order,
  validateUniswapXOrderPolicy,
  type UniswapXOrderPolicy,
  type UniswapXOrderReview,
} from './uniswapx-v3.js';
import {
  reviewAtomicInputFeeOrder,
  validateAtomicInputFeeOrderPolicy,
  type AtomicInputFeeOrderPolicy,
  type AtomicInputFeeOrderReview,
} from './atomic-input-fee.js';

export type OrderPolicy = UniswapXOrderPolicy | AtomicInputFeeOrderPolicy;
export type OrderReview = UniswapXOrderReview | AtomicInputFeeOrderReview;

export function validateOrderPolicy(policy: OrderPolicy): void {
  if (policy.profile === 'uniswapx-v3-atomic-input-fee-v1')
    validateAtomicInputFeeOrderPolicy(policy);
  else validateUniswapXOrderPolicy(policy);
}

export function reviewOrder(
  quote: Record<string, unknown>,
  safe: string,
  policy: OrderPolicy,
  now?: number,
  recipient?: string,
): OrderReview {
  if (policy.profile === 'uniswapx-v3-atomic-input-fee-v1') {
    const info = quote.orderInfo as { atomicRoute?: unknown } | undefined;
    if (
      (recipient !== undefined &&
        recipient.toLowerCase() !== safe.toLowerCase()) ||
      typeof info?.atomicRoute !== 'string'
    ) {
      throw new WalletProviderError('wallet_provider_input');
    }
    return reviewAtomicInputFeeOrder(
      String(quote.encodedOrder),
      info.atomicRoute,
      safe,
      policy,
      now,
    );
  }
  return reviewUniswapXV3Order(
    String(quote.encodedOrder),
    safe,
    policy,
    now,
    recipient,
  );
}
