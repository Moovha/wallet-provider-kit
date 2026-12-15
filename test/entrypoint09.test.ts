import { expect, it } from 'vitest';
import { getUserOperationHash } from 'viem/account-abstraction';
import { Interface, Wallet, getBytes } from 'ethers';
import {
  entryPointVersion,
  userOperationHashV07,
  type UserOperationV07,
} from '../src/sponsorship/user-operation.js';
import {
  entryPointMigrationAction,
  entryPointMigrationCallData,
} from '../src/sponsorship/entrypoint-migration.js';
const entryPoint = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';
const op: UserOperationV07 = {
  sender: '0x1111111111111111111111111111111111111111',
  nonce: '0x3',
  callData: '0x1234',
  callGasLimit: '0x186a0',
  verificationGasLimit: '0x30d40',
  preVerificationGas: '0xc350',
  maxFeePerGas: '0x3b9aca00',
  maxPriorityFeePerGas: '0x1',
  paymaster: '0x2222222222222222222222222222222222222222',
  paymasterVerificationGasLimit: '0x186a0',
  paymasterPostOpGasLimit: '0xc350',
  paymasterData: '0x010203',
};
it.each(['0x2105', '0x1', '0x14a34', '0xaa36a7'] as const)(
  'matches independent 0.9 EIP-712 hashing on %s and isolates every signing domain',
  (chainId) => {
    const input = Object.fromEntries(
      Object.entries(op).map(([key, value]) => [
        key,
        [
          'nonce',
          'callGasLimit',
          'verificationGasLimit',
          'preVerificationGas',
          'maxFeePerGas',
          'maxPriorityFeePerGas',
          'paymasterVerificationGasLimit',
          'paymasterPostOpGasLimit',
        ].includes(key)
          ? BigInt(value)
          : value,
      ]),
    );
    const actual = userOperationHashV07(op, {
      entryPoint,
      entryPointVersion: '0.9',
      chainId,
    });
    expect(actual).toBe(
      getUserOperationHash({
        userOperation: input as never,
        entryPointAddress: entryPoint,
        entryPointVersion: '0.9',
        chainId: Number(BigInt(chainId)),
      }),
    );
    expect(actual).not.toBe(
      userOperationHashV07(op, {
        entryPoint,
        entryPointVersion: '0.7',
        chainId,
      }),
    );
    expect(() =>
      userOperationHashV07(
        { ...op, paymasterData: '0x22e325a297439656' },
        { entryPoint, entryPointVersion: '0.9', chainId },
      ),
    ).toThrow();
    expect(entryPointVersion(entryPoint.toLowerCase())).toBe('0.9');
  },
);
it('constructs only an atomic enable, handler replacement and old-module removal and rejects altered actions', async () => {
  const owner = Wallet.createRandom();
  const input = {
    wallet: op.sender,
    owner: owner.address,
    previousModule: op.paymaster!,
    module: '0x3333333333333333333333333333333333333333',
    multiSend: '0x4444444444444444444444444444444444444444',
    nonce: '8',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    network: 'base' as const,
  };
  const action = entryPointMigrationAction(input);
  const signature = await owner.signTypedData(
    action.payload.domain,
    action.payload.types,
    action.payload.message,
  );
  const abi = new Interface([
    'function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) returns(bool)',
  ]);
  const tx = abi.decodeFunctionData(
    'execTransaction',
    entryPointMigrationCallData(input, action, signature),
  );
  expect(tx[0]).toBe(input.multiSend);
  expect(tx[1]).toBe(0n);
  expect(tx[3]).toBe(1n);
  const data = getBytes(
    new Interface(['function multiSend(bytes)']).decodeFunctionData(
      'multiSend',
      tx[2],
    )[0],
  );
  const calls = [];
  let offset = 0;
  while (offset < data.length) {
    expect(data[offset]).toBe(0);
    const n = Number(
      BigInt(
        '0x' +
          Buffer.from(data.slice(offset + 53, offset + 85)).toString('hex'),
      ),
    );
    calls.push(
      '0x' +
        Buffer.from(data.slice(offset + 85, offset + 85 + n)).toString('hex'),
    );
    offset += 85 + n;
  }
  const methods = new Interface([
    'function enableModule(address)',
    'function setFallbackHandler(address)',
    'function disableModule(address,address)',
  ]);
  expect(calls).toEqual([
    methods.encodeFunctionData('enableModule', [input.module]),
    methods.encodeFunctionData('setFallbackHandler', [input.module]),
    methods.encodeFunctionData('disableModule', [
      input.module,
      input.previousModule,
    ]),
  ]);
  for (const field of ['to', 'data', 'operation', 'value', 'nonce']) {
    const changed = structuredClone(action);
    changed.payload.message[field] = field === 'value' ? '1' : '0';
    expect(() =>
      entryPointMigrationCallData(input, changed, signature),
    ).toThrow();
  }
  expect(() =>
    entryPointMigrationAction({ ...input, module: input.previousModule }),
  ).toThrow();
});

it('preserves an explicitly reviewed equivalent call policy and rejects a changed permission limit', async () => {
  const { executionPolicyBinding, transitionMatches } =
    await import('../src/sponsorship/execution-transition.js');
  const config = {
    safeWallet: {
      entryPoint: { address: op.sender, codeHash: 'old' },
      module: { address: op.paymaster!, codeHash: 'old' },
      profile: 'safe-only-4337-v1',
      maximumSetupCostWei: '1',
    },
    approvedCalls: { policy: { maximumNativeValueWei: '0' } },
  } as never;
  const next = {
    entryPoint: { address: entryPoint, codeHash: 'new' },
    module: {
      address: '0x3333333333333333333333333333333333333333',
      codeHash: 'new',
    },
  };
  const transition = {
    from: {
      entryPoint: (config as any).safeWallet.entryPoint,
      module: (config as any).safeWallet.module,
    },
    to: next,
    actionPolicyRevision: 'retained-policy',
    policyBinding: executionPolicyBinding(config),
  };
  const updated = {
    ...(config as any),
    safeWallet: { ...(config as any).safeWallet, ...next },
  };
  expect(transitionMatches(updated, transition)).toBe(true);
  updated.approvedCalls = { policy: { maximumNativeValueWei: '1' } };
  expect(transitionMatches(updated, transition)).toBe(false);
});
