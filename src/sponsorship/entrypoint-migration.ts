import {
  Interface,
  TypedDataEncoder,
  ZeroAddress,
  concat,
  getBytes,
  solidityPacked,
} from 'ethers';
import { canonicalHash } from '../domain/canonical.js';
import type { TypedDataAction } from '../domain/signing.js';
import { WalletProviderError } from '../domain/signing.js';
import type { ProviderNetwork } from '../networks.js';
import { moduleSetupAction } from './account-setup.js';
import { operationAddress } from './user-operation.js';

const moduleCalls = new Interface([
  'function enableModule(address)',
  'function setFallbackHandler(address)',
  'function disableModule(address,address)',
]);
const multisend = new Interface(['function multiSend(bytes)']);
const safe = new Interface([
  'function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) returns(bool)',
]);
export interface EntryPointMigrationInput {
  wallet: string;
  owner: string;
  previousModule: string;
  module: string;
  multiSend: string;
  nonce: string;
  expiresAt: string;
  id: string;
  network?: ProviderNetwork;
}
/** Fixed owner-authorized module replacement. The host supplies reviewed contract pins, never application-selected code. */
export function entryPointMigrationAction(
  input: EntryPointMigrationInput,
): TypedDataAction {
  const wallet = operationAddress(input.wallet);
  const previous = operationAddress(input.previousModule);
  const next = operationAddress(input.module);
  const batch = operationAddress(input.multiSend);
  if (
    previous === next ||
    [previous, next, batch].includes(wallet) ||
    !/^(0|[1-9][0-9]*)$/.test(input.nonce)
  )
    throw new WalletProviderError('wallet_provider_input');
  const action = moduleSetupAction(
    wallet,
    input.owner,
    next,
    'enableModule',
    input.nonce,
    input.expiresAt,
    input.id,
    input.network,
  );
  const calls = [
    moduleCalls.encodeFunctionData('enableModule', [next]),
    moduleCalls.encodeFunctionData('setFallbackHandler', [next]),
    moduleCalls.encodeFunctionData('disableModule', [next, previous]),
  ];
  const transactions = concat(
    calls.map((data) =>
      solidityPacked(
        ['uint8', 'address', 'uint256', 'uint256', 'bytes'],
        [0, wallet, 0, getBytes(data).length, data],
      ),
    ),
  );
  action.payload.message.to = batch;
  action.payload.message.operation = '1';
  action.payload.message.data = multisend.encodeFunctionData('multiSend', [
    transactions,
  ]);
  const digest = TypedDataEncoder.hash(
    action.payload.domain,
    action.payload.types,
    action.payload.message,
  );
  action.payload_hash = action.plan_hash = digest;
  return action;
}
/** Reject altered destinations, calls, values, signing domains and nonces before constructing the Safe transaction. */
export function entryPointMigrationCallData(
  input: EntryPointMigrationInput,
  action: TypedDataAction,
  signature: string,
): string {
  const expected = entryPointMigrationAction(input);
  if (
    canonicalHash(action) !== canonicalHash(expected) ||
    !/^0x[0-9a-fA-F]{130}$/.test(signature)
  )
    throw new WalletProviderError('wallet_authorization_denied');
  const m = action.payload.message;
  return safe.encodeFunctionData('execTransaction', [
    m.to,
    0,
    m.data,
    1,
    0,
    0,
    0,
    ZeroAddress,
    ZeroAddress,
    signature,
  ]);
}
