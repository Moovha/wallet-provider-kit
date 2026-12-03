import {
  PaymasterEstimateFundingError,
  readUserOperationGasEstimate,
} from '../src/sponsorship/estimated-gas.js';
import { it, expect } from 'vitest';
import {
  applyEstimatedUserOperationGas,
  boundEstimateCallGas,
  userOperationGasCeilings,
} from '../src/sponsorship/estimated-gas.js';
import type { UserOperationV07 } from '../src/sponsorship/user-operation.js';
const operation: UserOperationV07 = {
  sender: '0x' + '1'.repeat(40),
  nonce: '0x0',
  callData: '0x',
  callGasLimit: '0x493e0',
  verificationGasLimit: '0x493e0',
  preVerificationGas: '0x493e0',
  maxFeePerGas: '0x64',
  maxPriorityFeePerGas: '0xa',
};
const estimate = {
  callGasLimit: '0x7a120',
  verificationGasLimit: '0xc350',
  preVerificationGas: '0xc350',
};
const ceilings = { ...operation, callGasLimit: '0xf4240' };
it('permits a composed operation inside the accepted total and preserves its payload', () => {
  const result = applyEstimatedUserOperationGas(
    operation,
    estimate,
    ceilings,
    '1000000',
  );
  expect(BigInt(result.callGasLimit)).toBe(600000n);
  expect(result.callData).toBe(operation.callData);
  expect(result.nonce).toBe(operation.nonce);
});
it('counts all buffered fields and paymaster gas against the accepted limit', () => {
  expect(() =>
    applyEstimatedUserOperationGas(operation, estimate, ceilings, '869999'),
  ).toThrow('wallet_authorization_denied');
  expect(() =>
    applyEstimatedUserOperationGas(operation, estimate, ceilings, '870000'),
  ).not.toThrow();
});
it('enforces an explicitly supplied lower per-field bound', () => {
  expect(() =>
    applyEstimatedUserOperationGas(operation, estimate, operation),
  ).toThrow('wallet_authorization_denied');
});
it.each(['0x0', '0x-1', 'invalid', '0x' + 'f'.repeat(31)])(
  'rejects an invalid estimator gas value %s',
  (value) => {
    expect(() =>
      applyEstimatedUserOperationGas(
        operation,
        { ...estimate, callGasLimit: value },
        ceilings,
        '1000000',
      ),
    ).toThrow('wallet_authorization_denied');
  },
);

it('classifies only a correlated execution revert as terminal before dispatch', () => {
  expect(() =>
    readUserOperationGasEstimate(
      true,
      { jsonrpc: '2.0', id: 'read', error: { code: -32521 } },
      'read',
    ),
  ).toThrow('wallet_provider_rejected');
  for (const code of [-32500, -32603, -32000])
    expect(() =>
      readUserOperationGasEstimate(
        true,
        { jsonrpc: '2.0', id: 'read', error: { code } },
        'read',
      ),
    ).toThrow('wallet_provider_unavailable');
  expect(() =>
    readUserOperationGasEstimate(
      false,
      { jsonrpc: '2.0', id: 'read', error: { code: -32521 } },
      'read',
    ),
  ).toThrow('wallet_provider_unavailable');
  expect(() =>
    readUserOperationGasEstimate(
      true,
      { jsonrpc: '2.0', id: 'other', error: { code: -32521 } },
      'read',
    ),
  ).toThrow('wallet_provider_unavailable');
});

it('recognizes a paymaster funding hint only on a correlated estimate response', () => {
  const reply = { jsonrpc: '2.0', id: 'read', error: { code: -32508 } };
  expect(() => readUserOperationGasEstimate(true, reply, 'read')).toThrow(
    PaymasterEstimateFundingError,
  );
  for (const [ok, body] of [
    [false, reply],
    [true, { ...reply, id: 'other' }],
    [true, { ...reply, result: {} }],
  ] as const)
    expect(() => readUserOperationGasEstimate(ok, body, 'read')).not.toThrow(
      PaymasterEstimateFundingError,
    );
});

it('accepts rollup pre-verification overhead within the unchanged monetary fee and total gas bounds', () => {
  const priced = { ...operation, maxFeePerGas: '0xa7d8c0' };
  const rollup = {
    callGasLimit: '0xeb6b',
    verificationGasLimit: '0x1320b',
    preVerificationGas: '0x1416da',
  };
  const limits = { ...operation, preVerificationGas: '0x4c4b40' };
  const fee = {
    maximumCostWei: '1000000000000000',
    l1FeeReserveWei: '1000000000000',
  };
  const result = applyEstimatedUserOperationGas(
    priced,
    rollup,
    limits,
    '5000000',
    150000n,
    fee,
  );
  expect(BigInt(result.preVerificationGas)).toBe(1579884n);
  expect(result.maxFeePerGas).toBe(priced.maxFeePerGas);
  expect(result.sender).toBe(priced.sender);
  expect(result.callData).toBe(priced.callData);
  expect(() =>
    applyEstimatedUserOperationGas(
      priced,
      rollup,
      limits,
      '500000',
      150000n,
      fee,
    ),
  ).toThrow('wallet_authorization_denied');
  expect(() =>
    applyEstimatedUserOperationGas(priced, rollup, limits, '5000000', 150000n, {
      ...fee,
      maximumCostWei: '21858441999999',
    }),
  ).toThrow('wallet_authorization_denied');
});
it('keeps execution and validation ceilings while allowing priced rollup overhead', () => {
  const limits = { ...operation, preVerificationGas: '0x4c4b40' };
  const fee = { maximumCostWei: '1000000000000000000', l1FeeReserveWei: '0' };
  for (const field of ['callGasLimit', 'verificationGasLimit'])
    expect(() =>
      applyEstimatedUserOperationGas(
        operation,
        { ...estimate, [field]: '0x7a120' },
        limits,
        '5000000',
        150000n,
        fee,
      ),
    ).toThrow('wallet_authorization_denied');
  expect(() =>
    applyEstimatedUserOperationGas(
      operation,
      { ...estimate, callGasLimit: '0xc350', preVerificationGas: '0x4c4b40' },
      limits,
      '5000000',
      150000n,
      fee,
    ),
  ).toThrow('wallet_authorization_denied');
});
it.each(['0x0', '0x-1', 'invalid'])(
  'rejects an invalid operation fee %s before accepting the estimate',
  (maxFeePerGas) => {
    expect(() =>
      applyEstimatedUserOperationGas(
        { ...operation, maxFeePerGas },
        estimate,
        ceilings,
        '1000000',
        150000n,
        { maximumCostWei: '1000000000000000', l1FeeReserveWei: '0' },
      ),
    ).toThrow('wallet_authorization_denied');
  },
);

it('prepares a swap above the former fallback without changing the gas or fee budget', () => {
  const priced = { ...operation, maxFeePerGas: '0xa7d8c0' };
  const swap = {
    callGasLimit: '0x50e00',
    verificationGasLimit: '0xc277',
    preVerificationGas: '0xe969',
  };
  // The unsigned swap fixture uses 331,264 call gas before the 20% buffer.
  expect(BigInt(swap.callGasLimit)).toBe(331264n);
  const limits = userOperationGasCeilings();
  const fee = {
    maximumCostWei: '1000000000000000',
    l1FeeReserveWei: '1000000000000',
  };
  const result = applyEstimatedUserOperationGas(
    priced,
    swap,
    limits,
    '5000000',
    150000n,
    fee,
  );
  expect(BigInt(result.callGasLimit)).toBe(397517n);
  expect(result.maxFeePerGas).toBe(priced.maxFeePerGas);
  expect(result.callData).toBe(priced.callData);
  expect(() =>
    applyEstimatedUserOperationGas(
      priced,
      swap,
      userOperationGasCeilings('500000'),
      '500000',
      150000n,
      fee,
    ),
  ).toThrow('wallet_authorization_denied');
  expect(() =>
    applyEstimatedUserOperationGas(priced, swap, limits, '5000000', 150000n, {
      ...fee,
      maximumCostWei: '1000000000000',
    }),
  ).toThrow('wallet_authorization_denied');
});
it('derives every field from an explicit accepted budget and keeps the buffered sum bounded', () => {
  const limits = userOperationGasCeilings('1000000');
  expect(Object.values(limits).map(BigInt)).toEqual([
    1000000n,
    1000000n,
    1000000n,
  ]);
  const validation = {
    callGasLimit: '0xc350',
    verificationGasLimit: '0x55730',
    preVerificationGas: '0xc350',
  };
  expect(
    BigInt(
      applyEstimatedUserOperationGas(operation, validation, limits, '1000000')
        .verificationGasLimit,
    ),
  ).toBe(420000n);
  expect(() =>
    applyEstimatedUserOperationGas(
      operation,
      { ...validation, callGasLimit: '0x7a120' },
      limits,
      '1000000',
    ),
  ).toThrow('wallet_authorization_denied');
});
it.each(['0', '-1', '01', '1.5', 'invalid', '5000001', '9'.repeat(78)])(
  'rejects invalid or above-protocol gas ceilings %s',
  (value) => {
    expect(() => userOperationGasCeilings(value)).toThrow(
      'wallet_authorization_denied',
    );
  },
);

it('limits probe prefund for a sponsored operation without changing the quoted price', () => {
  const liveShape = {
    ...operation,
    callGasLimit: '0x4c4b40',
    maxFeePerGas: '0x1dcd6500',
    paymasterVerificationGasLimit: '0x186a0',
    paymasterPostOpGasLimit: '0xc350',
  };
  const probe = boundEstimateCallGas(liveShape, 1000000000000000n, 0n);
  expect(BigInt(probe.callGasLimit)).toBe(1250000n);
  expect(probe.maxFeePerGas).toBe(liveShape.maxFeePerGas);
  expect(
    BigInt(
      boundEstimateCallGas(liveShape, 10000000000000000n, 0n).callGasLimit,
    ),
  ).toBe(4250000n);
  expect(() => boundEstimateCallGas(liveShape, 375000000000000n, 0n)).toThrow(
    'wallet_provider_unavailable',
  );
});
