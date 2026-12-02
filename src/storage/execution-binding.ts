import { WalletProviderError } from '../domain/signing.js';
import { fingerprint } from '../onboarding/policy.js';
import type { StorageConnection } from './connection.js';
import type { FinancialApproval } from './types.js';

export type OperationMechanism = 'safe-4337-v07' | 'uniswapx-v3-permit2';
function identity(approval: FinancialApproval) {
  return fingerprint([
    'financial-operation-v1',
    approval.caller.issuer,
    approval.caller.subject,
    approval.caller.clientId,
    approval.ownerSubject,
    approval.account.accountId,
    approval.action.operation_id,
  ]);
}
export function approvalMechanism(
  approval: FinancialApproval,
): OperationMechanism {
  if (approval.action.payload.primaryType === 'SafeMessage')
    return 'uniswapx-v3-permit2';
  if (
    !['SafeOp', 'SafeCallIntent'].includes(approval.action.payload.primaryType)
  )
    throw new WalletProviderError('wallet_attempt_conflict');
  return 'safe-4337-v07';
}
/** Called inside the admission transaction. A financial operation never changes mechanisms. */
export function bindExecutionMechanism(
  connection: StorageConnection,
  approval: FinancialApproval,
  mechanism: OperationMechanism,
) {
  const key = identity(approval);
  const previous = connection.get(
    'SELECT record FROM onboarding_records WHERE collection=? AND id=?',
    connection.recordCollection('executionBindings'),
    key,
  );
  if (previous && JSON.parse(String(previous.record)).mechanism !== mechanism)
    throw new WalletProviderError('wallet_attempt_conflict');
  // Existing v1 admissions predate the lock. Treat every admitted signature as possible exposure,
  // including failures, unknown responses and expired leases, independent of backend namespace.
  for (const row of connection.all(
    `SELECT p.record FROM approvals p
     WHERE p.account_id=? AND json_extract(p.record,'$.action.operation_id')=?
       AND EXISTS (SELECT 1 FROM admissions a WHERE a.approval_id=p.id)`,
    approval.account.accountId,
    approval.action.operation_id,
  )) {
    const admitted: FinancialApproval = JSON.parse(String(row.record));
    if (identity(admitted) === key && approvalMechanism(admitted) !== mechanism)
      throw new WalletProviderError('wallet_attempt_conflict');
  }
  if (!previous) {
    connection.run(
      'INSERT INTO onboarding_records(collection,id,record) VALUES(?,?,?)',
      connection.recordCollection('executionBindings'),
      key,
      JSON.stringify({ mechanism }),
    );
    connection.audit('execution_mechanism_bound', key);
  }
}
