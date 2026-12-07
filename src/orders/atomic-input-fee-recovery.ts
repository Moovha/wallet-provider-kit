import { Interface } from 'ethers';
import { baseDutchV3Reactor } from './uniswapx-v3.js';
import type { AtomicInputFeeOrderReview } from './atomic-input-fee.js';
import type { OrderFillProof } from './recovery.js';

const reactor = new Interface([
  'event Fill(bytes32 indexed orderHash,address indexed filler,address indexed swapper,uint256 nonce)',
]);
const filler = new Interface([
  'event AtomicFeeFill(bytes32 indexed orderHash,address indexed swapper,uint256 grossInput,uint256 fee,uint256 output)',
]);
const token = new Interface([
  'event Transfer(address indexed from,address indexed to,uint256 value)',
]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const hash = (value: string) => /^0x[0-9a-fA-F]{64}$/.test(value);

export interface AtomicFillReceipt {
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

/** Token effects only. The recovery caller must independently prove canonical Base-safe inclusion. */
export function verifyAtomicInputFeeReceipt(
  review: AtomicInputFeeOrderReview,
  receipt: AtomicFillReceipt,
): Omit<OrderFillProof, 'safeBlockHash'> | null {
  try {
    if (
      receipt.status !== '0x1' ||
      !hash(receipt.transactionHash) ||
      !hash(receipt.blockHash) ||
      !/^0x[0-9a-fA-F]+$/.test(receipt.blockNumber) ||
      BigInt(receipt.blockNumber) > BigInt(Number.MAX_SAFE_INTEGER) ||
      !Array.isArray(receipt.logs) ||
      receipt.logs.length > 4096
    )
      throw new Error();
    const fills = receipt.logs.flatMap((log, index) => {
      if (log.removed) throw new Error();
      if (
        !same(log.address, baseDutchV3Reactor) ||
        log.topics[0] !== reactor.getEvent('Fill')!.topicHash
      )
        return [];
      const parsed = reactor.parseLog(log);
      if (!parsed) throw new Error();
      return same(parsed.args.swapper, review.swapper)
        ? [{ index, args: parsed.args }]
        : [];
    });
    const settlements = receipt.logs.flatMap((log, index) => {
      if (
        !same(log.address, review.settlement.filler) ||
        log.topics[0] !== filler.getEvent('AtomicFeeFill')!.topicHash
      )
        return [];
      const parsed = filler.parseLog(log);
      if (!parsed || !same(parsed.args.swapper, review.swapper))
        throw new Error();
      return [{ index, args: parsed.args }];
    });
    if (fills.length !== 1 || settlements.length !== 1) throw new Error();
    const fill = fills[0],
      settled = settlements[0];
    if (
      fill.args.orderHash !== review.witnessHash ||
      settled.args.orderHash !== review.witnessHash ||
      fill.args.nonce !== BigInt(review.nonce) ||
      !same(fill.args.filler, review.settlement.filler) ||
      settled.index <= fill.index ||
      settled.args.grossInput !== BigInt(review.amountInUnits) ||
      settled.args.fee !== BigInt(review.fee.amountUnits) ||
      settled.args.output < BigInt(review.minimumAmountOutUnits)
    )
      throw new Error();
    let debit = 0n,
      refund = 0n,
      fee = 0n,
      output = 0n;
    for (const [index, log] of receipt.logs.entries()) {
      if (
        log.topics[0] !== token.getEvent('Transfer')!.topicHash ||
        (!same(log.address, review.tokenIn) &&
          !same(log.address, review.tokenOut))
      )
        continue;
      const parsed = token.parseLog(log);
      if (!parsed) throw new Error();
      const { from, to, value } = parsed.args;
      if (same(log.address, review.tokenIn)) {
        if (same(from, review.swapper)) {
          if (!same(to, review.settlement.filler) || index >= fill.index)
            throw new Error();
          debit += value;
        }
        if (same(to, review.swapper)) refund += value;
        if (same(to, review.fee.recipient)) {
          if (!same(from, review.settlement.filler) || index >= fill.index)
            throw new Error();
          fee += value;
        }
        if (same(from, review.fee.recipient) && value !== 0n) throw new Error();
      } else {
        if (same(from, review.swapper) && value !== 0n) throw new Error();
        if (same(to, review.fee.recipient) && value !== 0n) throw new Error();
        if (same(to, review.swapper)) {
          if (!same(from, review.settlement.filler) || index >= settled.index)
            throw new Error();
          output += value;
        }
      }
    }
    if (
      debit !== BigInt(review.amountInUnits) ||
      refund !== 0n ||
      fee !== BigInt(review.fee.amountUnits) ||
      output !== settled.args.output ||
      output < BigInt(review.minimumAmountOutUnits)
    )
      throw new Error();
    return {
      transactionHash: receipt.transactionHash,
      blockHash: receipt.blockHash,
      blockNumber: Number(BigInt(receipt.blockNumber)),
      finality: 'base-safe',
      inputAmountUnits: debit.toString(),
      outputAmountUnits: output.toString(),
      feeAmountUnits: fee.toString(),
    };
  } catch {
    return null;
  }
}
