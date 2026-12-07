import {
  reviewUniswapXV3Order,
  validateUniswapXOrderPolicy,
} from './uniswapx-v3.js';
import {
  validateApplicationOrderPolicy,
  reviewApplicationOrder,
  type OrderPolicy,
  type OrderReview,
  type InstalledOrderProtocol,
} from './application-protocol.js';
export type { OrderPolicy, OrderReview } from './application-protocol.js';
export function validateOrderPolicy(policy: OrderPolicy): void {
  if (policy.profile === 'application-order-v1')
    validateApplicationOrderPolicy(policy);
  else validateUniswapXOrderPolicy(policy);
}
export function reviewOrder(
  quote: Record<string, unknown>,
  safe: string,
  policy: OrderPolicy,
  now?: number,
  recipient?: string,
  installed?: InstalledOrderProtocol,
): OrderReview {
  if (policy.profile === 'application-order-v1')
    return reviewApplicationOrder(
      quote,
      safe,
      policy,
      installed,
      now,
      recipient,
    );
  return reviewUniswapXV3Order(
    String(quote.encodedOrder),
    safe,
    policy,
    now,
    recipient,
  );
}
