import { describe, expect, it } from 'vitest';
import { AbiCoder, keccak256 } from 'ethers';
import {
  reviewAtomicInputFeeOrder,
  validateAtomicInputFeeOrderPolicy,
} from '../src/orders/atomic-input-fee.js';
import { atomicOrderFixture as fixture } from './helpers/atomic-input-fee.js';
const coder = AbiCoder.defaultAbiCoder();
const now = 1_800_000_000;
const a = (digit: string) => '0x' + digit.repeat(40);
it('reviews fixed input fee and route commitments without treating a cosignature as owner authority', () => {
  const f = fixture();
  const result = reviewAtomicInputFeeOrder(
    f.encode(),
    f.encodedRoute(),
    f.safe,
    f.policy,
    now,
  );
  expect(result).toMatchObject({
    profile: 'uniswapx-v3-atomic-input-fee-v1',
    amountInUnits: '10000',
    minimumAmountOutUnits: '5900',
    fee: {
      policy: 'uniswapx_fixed_input_fee_v1',
      token: f.route.tokenIn,
      recipient: f.policy.feeRecipient,
      amountUnits: '100',
    },
    settlement: {
      filler: f.policy.filler.address,
      routeHash: keccak256(f.encodedRoute()),
    },
  });
  expect(result).not.toHaveProperty('signature');
  expect(result).not.toHaveProperty('approval');
  expect(result).not.toHaveProperty('executionAvailable');
});

describe('order mutations', () => {
  const cases: [string, (f: ReturnType<typeof fixture>) => void][] = [
    [
      'additional fee',
      (f) => {
        f.order.baseOutputs[0].startAmount = '101';
      },
    ],
    [
      'fee lower bound changed',
      (f) => {
        f.order.baseOutputs[0].minAmount = '99';
      },
    ],
    [
      'fee redirect',
      (f) => {
        f.order.baseOutputs[0].recipient = a('6');
      },
    ],
    [
      'output-token percentage fee',
      (f) => {
        f.order.baseOutputs[0].token = f.route.tokenOut;
      },
    ],
    [
      'user redirect',
      (f) => {
        f.order.baseOutputs[1].recipient = a('6');
      },
    ],
    [
      'changing user output',
      (f) => {
        f.order.baseOutputs[1].minAmount = '5800';
      },
    ],
    [
      'fee auction',
      (f) => {
        f.order.baseOutputs[0].curve.relativeAmounts = [1];
      },
    ],
    [
      'fee gas adjustment',
      (f) => {
        f.order.baseOutputs[0].adjustmentPerGweiBaseFee = 1;
      },
    ],
    [
      'variable input',
      (f) => {
        f.order.baseInput.maxAmount++;
      },
    ],
    [
      'gross over limit',
      (f) => {
        f.order.baseInput.startAmount = f.order.baseInput.maxAmount = 10001;
      },
    ],
    [
      'different validator',
      (f) => {
        f.order.info.additionalValidationContract = a('6');
      },
    ],
    [
      'no route commitment',
      (f) => {
        f.order.info.additionalValidationData = '0x';
      },
    ],
    [
      'different exclusive filler',
      (f) => {
        f.order.cosignerData.exclusiveFiller = a('6');
      },
    ],
    [
      'cosigner output override',
      (f) => {
        f.order.cosignerData.outputAmounts = [1, 0];
      },
    ],
    [
      'cosigner input override',
      (f) => {
        f.order.cosignerData.inputAmount = 1;
      },
    ],
    [
      'extra output',
      (f) => {
        f.order.baseOutputs.push(f.order.baseOutputs[1]);
      },
    ],
    [
      'expired',
      (f) => {
        f.order.info.deadline = now;
      },
    ],
    [
      'unbounded validity',
      (f) => {
        f.order.info.deadline = now + 121;
      },
    ],
  ];
  it.each(cases)(
    'rejects %s even with a valid fresh cosignature',
    (_, change) => {
      const f = fixture();
      change(f);
      f.sign();
      expect(() =>
        reviewAtomicInputFeeOrder(
          f.encode(),
          f.encodedRoute(),
          f.safe,
          f.policy,
          now,
        ),
      ).toThrow();
    },
  );
});

it('rejects a bad cosignature and noncanonical encoding', () => {
  const f = fixture();
  f.order.cosignature = '0x' + '00'.repeat(65);
  expect(() =>
    reviewAtomicInputFeeOrder(
      f.encode(),
      f.encodedRoute(),
      f.safe,
      f.policy,
      now,
    ),
  ).toThrow();
  f.sign();
  expect(() =>
    reviewAtomicInputFeeOrder(
      f.encode() + '00',
      f.encodedRoute(),
      f.safe,
      f.policy,
      now,
    ),
  ).toThrow();
  expect(() =>
    reviewAtomicInputFeeOrder(
      f.encode(),
      f.encodedRoute() + '00',
      f.safe,
      f.policy,
      now,
    ),
  ).toThrow();
});

describe('route mutations', () => {
  const cases: [string, (f: ReturnType<typeof fixture>) => void][] = [
    [
      'old quote',
      (f) => {
        f.route.quote.quotedAt = now - 31;
      },
    ],
    [
      'future quote',
      (f) => {
        f.route.quote.quotedAt++;
      },
    ],
    [
      'wrong principal',
      (f) => {
        f.route.amount = f.route.quote.assetsIn = '9901';
      },
    ],
    [
      'unapproved protocol',
      (f) => {
        f.route.protocol = 9;
      },
    ],
    [
      'excess slippage',
      (f) => {
        f.route.quote.slippageBps = 101;
      },
    ],
    [
      'vault input',
      (f) => {
        f.route.sourceVault = a('6');
      },
    ],
    [
      'vault output',
      (f) => {
        f.route.destinationVault = a('6');
      },
    ],
    [
      'lower route output',
      (f) => {
        f.route.quote.amountOut = '5800';
      },
    ],
  ];
  it.each(cases)(
    'rejects %s even when the maker commits the changed route',
    (_, change) => {
      const f = fixture();
      change(f);
      f.order.info.additionalValidationData = coder.encode(
        ['bytes32'],
        [keccak256(f.encodedRoute())],
      );
      f.sign();
      expect(() =>
        reviewAtomicInputFeeOrder(
          f.encode(),
          f.encodedRoute(),
          f.safe,
          f.policy,
          now,
        ),
      ).toThrow();
    },
  );
});

it('rejects unbounded or overlapping operator configuration', () => {
  const f = fixture();
  expect(() => validateAtomicInputFeeOrderPolicy(f.policy)).not.toThrow();
  f.policy.routes[0].feeAmountUnits = '10001';
  expect(() => validateAtomicInputFeeOrderPolicy(f.policy)).toThrow();
  f.policy.routes[0].feeAmountUnits = '100';
  f.policy.protocols.push(3);
  expect(() => validateAtomicInputFeeOrderPolicy(f.policy)).toThrow();
});
