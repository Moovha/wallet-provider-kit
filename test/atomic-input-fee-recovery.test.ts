import { describe, expect, it } from 'vitest';
import { Interface } from 'ethers';
import {
  verifyAtomicInputFeeReceipt,
  type AtomicFillReceipt,
} from '../src/orders/atomic-input-fee-recovery.js';
import type { AtomicInputFeeOrderReview } from '../src/orders/atomic-input-fee.js';
import { baseDutchV3Reactor } from '../src/orders/uniswapx-v3.js';

const a = (digit: string) => '0x' + digit.repeat(40);
const hash = (digit: string) => '0x' + digit.repeat(64);
const token = new Interface([
  'event Transfer(address indexed from,address indexed to,uint256 value)',
]);
const reactor = new Interface([
  'event Fill(bytes32 indexed orderHash,address indexed filler,address indexed swapper,uint256 nonce)',
]);
const filler = new Interface([
  'event AtomicFeeFill(bytes32 indexed orderHash,address indexed swapper,uint256 grossInput,uint256 fee,uint256 output)',
]);
function event(
  iface: Interface,
  name: string,
  address: string,
  args: unknown[],
) {
  return { address, ...iface.encodeEventLog(iface.getEvent(name)!, args) };
}
function fixture() {
  const review: AtomicInputFeeOrderReview = {
    profile: 'uniswapx-v3-atomic-input-fee-v1',
    swapper: a('1'),
    nonce: '7',
    tokenIn: a('2'),
    tokenOut: a('3'),
    amountInUnits: '10000',
    minimumAmountOutUnits: '5900',
    deadline: 1_800_000_060,
    fee: {
      policy: 'uniswapx_fixed_input_fee_v1',
      token: a('2'),
      recipient: a('4'),
      amountUnits: '100',
    },
    settlement: { filler: a('5'), routeHash: hash('6'), encodedRoute: '0x01' },
    witnessHash: hash('a'),
    safeMessageDigest: hash('b'),
    permit2Digest: hash('c'),
    cosignerDigest: hash('d'),
  };
  const transfer = (asset: string, from: string, to: string, value: number) =>
    event(token, 'Transfer', asset, [from, to, value]);
  const receipt: AtomicFillReceipt = {
    status: '0x1',
    transactionHash: hash('7'),
    blockHash: hash('8'),
    blockNumber: '0x100',
    logs: [
      transfer(review.tokenIn, review.swapper, review.settlement.filler, 10000),
      transfer(review.tokenIn, review.settlement.filler, a('9'), 9900),
      transfer(review.tokenOut, a('9'), review.settlement.filler, 6000),
      transfer(
        review.tokenIn,
        review.settlement.filler,
        review.fee.recipient,
        100,
      ),
      transfer(review.tokenOut, review.settlement.filler, review.swapper, 5900),
      event(reactor, 'Fill', baseDutchV3Reactor, [
        review.witnessHash,
        review.settlement.filler,
        review.swapper,
        7,
      ]),
      transfer(review.tokenOut, review.settlement.filler, review.swapper, 100),
      event(filler, 'AtomicFeeFill', review.settlement.filler, [
        review.witnessHash,
        review.swapper,
        10000,
        100,
        6000,
      ]),
    ],
  };
  return { review, receipt, transfer };
}

it('accounts for exact input fee within gross debit and output surplus after reactor Fill', () => {
  const { review, receipt } = fixture();
  expect(verifyAtomicInputFeeReceipt(review, receipt)).toMatchObject({
    inputAmountUnits: '10000',
    feeAmountUnits: '100',
    outputAmountUnits: '6000',
    transactionHash: receipt.transactionHash,
  });
});

describe('ambiguous or inconsistent effects', () => {
  const cases: [string, (f: ReturnType<typeof fixture>) => void][] = [
    [
      'failed transaction',
      (f) => {
        f.receipt.status = '0x0';
      },
    ],
    [
      'removed log',
      (f) => {
        f.receipt.logs[0].removed = true;
      },
    ],
    [
      'missing fee',
      (f) => {
        f.receipt.logs.splice(3, 1);
      },
    ],
    [
      'extra input fee',
      (f) => {
        f.receipt.logs[3] = f.transfer(
          f.review.tokenIn,
          f.review.settlement.filler,
          f.review.fee.recipient,
          101,
        );
      },
    ],
    [
      'fee from another sender',
      (f) => {
        f.receipt.logs[3] = f.transfer(
          f.review.tokenIn,
          a('9'),
          f.review.fee.recipient,
          100,
        );
      },
    ],
    [
      'extra percentage output fee',
      (f) => {
        f.receipt.logs.splice(
          3,
          0,
          f.transfer(
            f.review.tokenOut,
            f.review.settlement.filler,
            f.review.fee.recipient,
            1,
          ),
        );
      },
    ],
    [
      'user output debit',
      (f) => {
        f.receipt.logs.splice(
          4,
          0,
          f.transfer(f.review.tokenOut, f.review.swapper, a('9'), 1),
        );
      },
    ],
    [
      'hidden input refund',
      (f) => {
        f.receipt.logs.splice(
          3,
          0,
          f.transfer(
            f.review.tokenIn,
            f.review.settlement.filler,
            f.review.swapper,
            1,
          ),
        );
      },
    ],
    [
      'fee returned after accounting',
      (f) => {
        f.receipt.logs.push(
          f.transfer(f.review.tokenIn, f.review.fee.recipient, a('9'), 100),
        );
      },
    ],
    [
      'missing surplus',
      (f) => {
        f.receipt.logs.splice(6, 1);
      },
    ],
    [
      'unrelated output credit',
      (f) => {
        f.receipt.logs[6] = f.transfer(
          f.review.tokenOut,
          a('9'),
          f.review.swapper,
          100,
        );
      },
    ],
    [
      'missing reactor event',
      (f) => {
        f.receipt.logs.splice(5, 1);
      },
    ],
    [
      'missing helper event',
      (f) => {
        f.receipt.logs.pop();
      },
    ],
    [
      'duplicate reactor event',
      (f) => {
        f.receipt.logs.push(f.receipt.logs[5]);
      },
    ],
    [
      'duplicate helper event',
      (f) => {
        f.receipt.logs.push(f.receipt.logs[7]);
      },
    ],
    [
      'wrong reactor witness',
      (f) => {
        f.receipt.logs[5] = event(reactor, 'Fill', baseDutchV3Reactor, [
          hash('e'),
          f.review.settlement.filler,
          f.review.swapper,
          7,
        ]);
      },
    ],
    [
      'wrong filler',
      (f) => {
        f.receipt.logs[5] = event(reactor, 'Fill', baseDutchV3Reactor, [
          f.review.witnessHash,
          a('9'),
          f.review.swapper,
          7,
        ]);
      },
    ],
    [
      'wrong nonce',
      (f) => {
        f.receipt.logs[5] = event(reactor, 'Fill', baseDutchV3Reactor, [
          f.review.witnessHash,
          f.review.settlement.filler,
          f.review.swapper,
          8,
        ]);
      },
    ],
    [
      'fee paid after reactor Fill',
      (f) => {
        const paid = f.receipt.logs.splice(3, 1)[0];
        f.receipt.logs.splice(5, 0, paid);
      },
    ],
    [
      'late output after helper settlement',
      (f) => {
        const surplus = f.receipt.logs.splice(6, 1)[0];
        f.receipt.logs.push(surplus);
      },
    ],
  ];
  it.each(cases)('holds %s for review', (_, mutate) => {
    const f = fixture();
    mutate(f);
    expect(verifyAtomicInputFeeReceipt(f.review, f.receipt)).toBeNull();
  });
});
