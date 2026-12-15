import { WalletProviderError } from '../domain/signing.js';
import { hashBaseUniswapXV3Order } from './uniswapx-v3.js';
export const submissionRequestIdPattern =
  '^(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})$';
export const submissionFailureReasons = [
  'credentials',
  'timeout',
  'transport',
  'http_error',
  'response_invalid',
  'signature_invalid',
  'cosignature_invalid',
  'insufficient_allowance',
  'insufficient_funds',
  'nonce_used',
  'expired',
  'not_fillable',
  'request_invalid',
  'rate_limited',
  'compliance',
  'upstream_unavailable',
  'no_firm_quote',
] as const;
export interface OrderSubmissionError {
  reason: (typeof submissionFailureReasons)[number];
  http_status?: number;
  upstream_code?: string;
  request_id?: string;
  revert_selector?: string;
}
export class UniswapXTransportError extends WalletProviderError {
  constructor(readonly diagnostic: OrderSubmissionError) {
    super('wallet_provider_unavailable', 'unknown');
  }
}
const upstreamCodes = new Set([
  'InputValidationError',
  'ValidationError',
  'RequestValidationError',
  'OrderValidationError',
  'OrderValidationFailedError',
  'ServiceUnavailable',
  'InternalServerError',
  'TooManyRequests',
  'UnauthorizedError',
  'AccountBlockedError',
  'TokenBlockedError',
  'RestrictedSecuritiesError',
  'PermissionedTokenNotAllowlistedError',
  'ResourceNotFound',
]);
/** Keep bounded protocol facts, never free-form upstream text or request bodies. */
function submissionDiagnostic(
  status: number,
  body: unknown,
): OrderSubmissionError {
  const value = object(body) ? body : {};
  const detail = typeof value.detail === 'string' ? value.detail : '';
  let reason: OrderSubmissionError['reason'] =
    status === 429
      ? 'rate_limited'
      : status >= 500
        ? 'upstream_unavailable'
        : status === 400
          ? 'request_invalid'
          : status === 403
            ? 'compliance'
            : 'http_error';
  for (const [name, pattern] of [
    ['cosignature_invalid', /InvalidCosignature/],
    ['signature_invalid', /InvalidSignature/],
    ['insufficient_allowance', /InsufficientAllowance|Insufficient allowance/],
    [
      'insufficient_funds',
      /InsufficientFunds|InsufficientBalance|Insufficient balance/,
    ],
    ['nonce_used', /NonceUsed|InvalidNonce/],
    ['expired', /Expired|deadline is too close|Deadline must be in the future/],
    ['not_fillable', /OrderNotFillableYet/],
    ['no_firm_quote', /^No quotes available$/],
  ] as const)
    if (pattern.test(detail)) {
      reason = name;
      break;
    }
  const selector = /\(revert (0x[a-fA-F0-9]{8})\)$/.exec(detail)?.[1];
  return {
    reason,
    http_status: status,
    ...(typeof value.errorCode === 'string' &&
    upstreamCodes.has(value.errorCode)
      ? { upstream_code: value.errorCode }
      : {}),
    ...(typeof value.requestId === 'string' &&
    new RegExp(submissionRequestIdPattern).test(value.requestId)
      ? { request_id: value.requestId }
      : {}),
    ...(selector ? { revert_selector: selector.toLowerCase() } : {}),
  };
}
export type OrderApiStatus =
  | 'open'
  | 'unverified'
  | 'filled'
  | 'expired'
  | 'error'
  | 'cancelled'
  | 'insufficient-funds';
export interface OrderObservation {
  status: OrderApiStatus;
  transactionHash?: string;
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function status(value: unknown): value is OrderApiStatus {
  return (
    typeof value === 'string' &&
    [
      'open',
      'unverified',
      'filled',
      'expired',
      'error',
      'cancelled',
      'insufficient-funds',
    ].includes(value)
  );
}
/** The service records dispatch before calling this fixed, non-retrying transport. */
export class UniswapXTransport {
  constructor(
    private readonly key: () => string,
    private readonly send: typeof fetch = fetch,
  ) {}
  private async request(path: string, body?: string, timeoutMs = 8000) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const run = async () => {
      const key = this.key();
      if (!/^[\x21-\x7e]{16,512}$/.test(key))
        throw new UniswapXTransportError({ reason: 'credentials' });
      const r = await this.send(
        'https://trade-api.gateway.uniswap.org/v1' + path,
        {
          method: body ? 'POST' : 'GET',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'x-api-key': key,
          },
          ...(body ? { body } : {}),
        },
      );
      const reader = r.body?.getReader();
      if (!reader)
        throw new UniswapXTransportError({
          reason: 'response_invalid',
          http_status: r.status,
        });
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 131072) {
            await reader.cancel();
            throw new UniswapXTransportError({
              reason: 'response_invalid',
              http_status: r.status,
            });
          }
          chunks.push(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw new UniswapXTransportError(
          r.ok
            ? { reason: 'response_invalid', http_status: r.status }
            : submissionDiagnostic(r.status, undefined),
        );
      }
      if (!r.ok)
        throw new UniswapXTransportError(
          submissionDiagnostic(r.status, parsed),
        );
      return { status: r.status, body: parsed };
    };
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new Error());
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      if (error instanceof UniswapXTransportError) throw error;
      throw new UniswapXTransportError({
        reason: timedOut ? 'timeout' : 'transport',
      });
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  async post(
    quote: Record<string, unknown>,
    signature: string,
    orderHash: string,
  ): Promise<OrderObservation> {
    const r = await this.request(
      '/order',
      JSON.stringify({ routing: 'DUTCH_V3', quote, signature }),
    );
    if (
      ![200, 201].includes(r.status) ||
      !object(r.body) ||
      r.body.orderId !== orderHash ||
      !status(r.body.orderStatus)
    )
      throw new UniswapXTransportError({
        reason: 'response_invalid',
        http_status: r.status,
      });
    return { status: r.body.orderStatus };
  }
  async lookup(
    orderHash: string,
    swapper: string,
  ): Promise<OrderObservation | null> {
    const r = await this.request(
      '/orders?' +
        new URLSearchParams({ orderId: orderHash, orderType: 'Dutch_V3' }),
      undefined,
      2000,
    );
    if (
      !object(r.body) ||
      !Array.isArray(r.body.orders) ||
      r.body.orders.length > 1
    )
      throw new WalletProviderError('wallet_provider_response');
    if (!r.body.orders.length) return null;
    const order = r.body.orders[0];
    if (
      !object(order) ||
      order.orderId !== orderHash ||
      order.chainId !== 8453 ||
      order.type !== 'Dutch_V3' ||
      !status(order.orderStatus) ||
      typeof order.encodedOrder !== 'string' ||
      hashBaseUniswapXV3Order(order.encodedOrder, swapper).witnessHash !==
        orderHash ||
      (order.txHash !== undefined &&
        (typeof order.txHash !== 'string' ||
          !/^0x[a-fA-F0-9]{64}$/.test(order.txHash)))
    )
      throw new WalletProviderError('wallet_provider_response');
    return {
      status: order.orderStatus,
      ...(typeof order.txHash === 'string'
        ? { transactionHash: order.txHash }
        : {}),
    };
  }
}
