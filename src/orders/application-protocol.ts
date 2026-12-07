import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve } from 'node:path';
import { AbiCoder, isAddress } from 'ethers';
import { WalletProviderError } from '../domain/signing.js';
import type { PinnedContract } from '../execution/approved-calls.js';
import {
  hashBaseUniswapXV3Order,
  dutchV3OrderAbi,
  type UniswapXOrderPolicy,
  type UniswapXOrderReview,
} from './uniswapx-v3.js';
import { validSolverPricePolicy } from './price-policy.js';
import type { OrderRpc } from './price-policy.js';
import type { OrderFillProof } from './recovery.js';

/** Host configuration for one reviewed application module, never selected by a request. */
export interface ApplicationOrderPolicy {
  profile: 'application-order-v1';
  adapter: { profile: string; sha256: string };
  reactorCodeHash: string;
  maximumValiditySeconds: number;
  pricePolicy: UniswapXOrderPolicy['pricePolicy'];
  routes: UniswapXOrderPolicy['routes'];
  rules: Record<string, unknown>;
  settlement: {
    target: PinnedContract;
    pins: PinnedContract[];
    maximumCostWei: string;
  };
}
export interface ApplicationOrderReview extends Omit<
  UniswapXOrderReview,
  'profile' | 'fee'
> {
  profile: 'application-order-v1';
  fee: Record<string, unknown>;
  details: Record<string, unknown>;
}
export type OrderPolicy = UniswapXOrderPolicy | ApplicationOrderPolicy;
export type OrderReview = UniswapXOrderReview | ApplicationOrderReview;
export interface ApplicationOrderReceipt {
  status: string;
  transactionHash: string;
  blockHash: string;
  blockNumber: string;
  logs: {
    address: string;
    topics: string[];
    data: string;
    removed?: boolean;
  }[];
}
/** Trusted validation code. The host supplies no signer, credentials, grants or submission interface. */
export interface ApplicationOrderProtocol {
  version: 1;
  profile: string;
  validate(policy: ApplicationOrderPolicy): boolean;
  review(input: {
    quote: Record<string, unknown>;
    safe: string;
    policy: ApplicationOrderPolicy;
    now: number;
    recipient?: string;
  }): ApplicationOrderReview;
  verifyState(input: {
    policy: ApplicationOrderPolicy;
    review: ApplicationOrderReview;
    rpc: OrderRpc;
    block: { blockHash: string; requireCanonical: true };
    pin: (contract: PinnedContract) => Promise<void>;
  }): Promise<void>;
  settlement(input: {
    policy: ApplicationOrderPolicy;
    quote: Record<string, unknown>;
    review: ApplicationOrderReview;
    signature: string;
  }): { data: string };
  verifyReceipt(input: {
    review: ApplicationOrderReview;
    receipt: ApplicationOrderReceipt;
  }): Omit<OrderFillProof, 'safeBlockHash'> | null;
}
export interface InstalledOrderProtocol {
  sha256: string;
  protocol: ApplicationOrderProtocol;
}
const hash = (v: string) => /^0x[a-f0-9]{64}$/.test(v);
const address = (v: string) => isAddress(v) && BigInt(v) !== 0n;
const units = (v: string) =>
  /^[1-9][0-9]{0,38}$/.test(v) && BigInt(v) < 2n ** 128n;
function validPin(p: PinnedContract): boolean {
  return Boolean(
    p &&
    address(p.address) &&
    hash(p.codeHash) &&
    (!p.implementation ||
      (address(p.implementation.address) &&
        hash(p.implementation.codeHash) &&
        (p.implementation.storageLayout === undefined ||
          ['eip1967', 'zeppelinos'].includes(p.implementation.storageLayout)))),
  );
}
export function validateApplicationOrderPolicy(
  policy: ApplicationOrderPolicy,
): void {
  try {
    if (
      policy.profile !== 'application-order-v1' ||
      !/^[a-z0-9-]{1,128}$/.test(policy.adapter.profile) ||
      !/^[a-f0-9]{64}$/.test(policy.adapter.sha256) ||
      !hash(policy.reactorCodeHash) ||
      !Number.isInteger(policy.maximumValiditySeconds) ||
      policy.maximumValiditySeconds < 30 ||
      policy.maximumValiditySeconds > 600 ||
      !validSolverPricePolicy(policy.pricePolicy) ||
      !validPin(policy.settlement.target) ||
      policy.settlement.target.implementation ||
      !units(policy.settlement.maximumCostWei) ||
      !Array.isArray(policy.settlement.pins) ||
      policy.settlement.pins.length > 16 ||
      policy.settlement.pins.some((p) => !validPin(p)) ||
      !policy.rules ||
      Array.isArray(policy.rules) ||
      JSON.stringify(policy.rules).length > 32768 ||
      !Array.isArray(policy.routes) ||
      !policy.routes.length ||
      policy.routes.length > 4
    )
      throw new Error();
    const pairs = new Set<string>();
    for (const r of policy.routes) {
      const pair = (r.tokenIn.address + r.tokenOut.address).toLowerCase();
      if (
        !validPin(r.tokenIn) ||
        !validPin(r.tokenOut) ||
        r.tokenIn.address.toLowerCase() === r.tokenOut.address.toLowerCase() ||
        !units(r.maximumInputUnits) ||
        !units(r.maximumLifetimeInputUnits) ||
        BigInt(r.maximumInputUnits) > BigInt(r.maximumLifetimeInputUnits) ||
        pairs.has(pair)
      )
        throw new Error();
      pairs.add(pair);
    }
  } catch {
    throw new WalletProviderError('wallet_provider_configuration');
  }
}
export function installedProtocol(
  policy: ApplicationOrderPolicy,
  installed: InstalledOrderProtocol | undefined,
): ApplicationOrderProtocol {
  if (
    !installed ||
    installed.sha256 !== policy.adapter.sha256 ||
    installed.protocol.profile !== policy.adapter.profile ||
    installed.protocol.version !== 1 ||
    installed.protocol.validate(structuredClone(policy)) !== true
  )
    throw new WalletProviderError('wallet_authorization_denied');
  return installed.protocol;
}
/** Historical module selection is read-only; it never selects code for a new submission. */
export function recoveryOrderProtocol(
  policy: ApplicationOrderPolicy,
  primary: InstalledOrderProtocol | undefined,
  retained: InstalledOrderProtocol[] = [],
): InstalledOrderProtocol {
  const selected = [primary, ...retained].find(
    (candidate) =>
      candidate?.sha256 === policy.adapter.sha256 &&
      candidate.protocol.profile === policy.adapter.profile,
  );
  installedProtocol(policy, selected);
  return selected!;
}
export function reviewApplicationOrder(
  quote: Record<string, unknown>,
  safe: string,
  policy: ApplicationOrderPolicy,
  installed: InstalledOrderProtocol | undefined,
  now = Math.floor(Date.now() / 1000),
  recipient?: string,
): ApplicationOrderReview {
  try {
    validateApplicationOrderPolicy(policy);
    const review = structuredClone(
      installedProtocol(policy, installed).review({
        quote: structuredClone(quote),
        safe,
        policy: structuredClone(policy),
        now,
        recipient,
      }),
    );
    const digests = hashBaseUniswapXV3Order(String(quote.encodedOrder), safe);
    const [order] = AbiCoder.defaultAbiCoder().decode(
      [dutchV3OrderAbi],
      String(quote.encodedOrder),
    );
    const destination = recipient ?? safe;
    const minimum = order.baseOutputs
      .filter(
        (o: { token: string; recipient: string }) =>
          o.token.toLowerCase() === review.tokenOut.toLowerCase() &&
          o.recipient.toLowerCase() === destination.toLowerCase(),
      )
      .reduce((sum: bigint, o: { minAmount: bigint }) => sum + o.minAmount, 0n);
    if (
      order.baseInput.token.toLowerCase() !== review.tokenIn.toLowerCase() ||
      order.baseInput.maxAmount !== BigInt(review.amountInUnits) ||
      order.info.nonce !== BigInt(review.nonce) ||
      order.info.deadline !== BigInt(review.deadline) ||
      (review.recipient ?? safe).toLowerCase() !== destination.toLowerCase() ||
      minimum < BigInt(review.minimumAmountOutUnits)
    )
      throw new Error();
    const route = policy.routes.find(
      (r) =>
        r.tokenIn.address.toLowerCase() === review.tokenIn.toLowerCase() &&
        r.tokenOut.address.toLowerCase() === review.tokenOut.toLowerCase(),
    );
    if (
      !Number.isSafeInteger(now) ||
      now < 0 ||
      review.profile !== 'application-order-v1' ||
      review.swapper.toLowerCase() !== safe.toLowerCase() ||
      !route ||
      !units(review.amountInUnits) ||
      BigInt(review.amountInUnits) > BigInt(route.maximumInputUnits) ||
      !units(review.minimumAmountOutUnits) ||
      !/^(0|[1-9][0-9]{0,77})$/.test(review.nonce) ||
      BigInt(review.nonce) >= 2n ** 256n ||
      !Number.isSafeInteger(review.deadline) ||
      review.deadline <= now ||
      review.deadline > now + policy.maximumValiditySeconds ||
      JSON.stringify(review).length > 32768 ||
      !review.fee ||
      typeof review.fee !== 'object' ||
      Array.isArray(review.fee) ||
      !review.details ||
      typeof review.details !== 'object' ||
      Array.isArray(review.details) ||
      !address(review.tokenIn) ||
      !address(review.tokenOut) ||
      Object.entries(digests).some(
        ([key, value]) => review[key as keyof typeof digests] !== value,
      )
    )
      throw new Error();
    if (
      recipient !== undefined &&
      (review.recipient ?? safe).toLowerCase() !== recipient.toLowerCase()
    )
      throw new Error();
    return review;
  } catch {
    throw new WalletProviderError('wallet_authorization_denied');
  }
}
/** Load a bounded module by its reviewed bytes. Installed modules run as trusted host code, not in a sandbox. */
export async function loadApplicationOrderProtocol(
  reference: { path: string; sha256: string } | undefined,
  directory: string,
): Promise<InstalledOrderProtocol | undefined> {
  if (!reference) return undefined;
  try {
    if (!/^[a-f0-9]{64}$/.test(reference.sha256)) throw new Error();
    const file = await open(
      resolve(directory, reference.path),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    let bytes: Buffer;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 2097152) throw new Error();
      bytes = await file.readFile();
      if (bytes.length > 2097152) throw new Error();
    } finally {
      await file.close();
    }
    if (createHash('sha256').update(bytes).digest('hex') !== reference.sha256)
      throw new Error();
    const module = await import(
      'data:text/javascript;base64,' + bytes.toString('base64')
    );
    const protocol = module.createOrderProtocolAdapter();
    if (
      protocol?.version !== 1 ||
      typeof protocol.profile !== 'string' ||
      ['validate', 'review', 'verifyState', 'settlement', 'verifyReceipt'].some(
        (name) => typeof protocol[name] !== 'function',
      )
    )
      throw new Error();
    return { sha256: reference.sha256, protocol };
  } catch {
    throw new WalletProviderError('wallet_provider_configuration');
  }
}
