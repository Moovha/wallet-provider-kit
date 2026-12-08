import { fingerprint } from '../onboarding/policy.js';
import type { ApprovedCallsRecord } from '../deployment/actions.js';
import type { SponsorshipAdmission } from '../sponsorship/admission.js';
import type { StorageConnection } from './connection.js';
import { restoreSettledEvidence } from './settled-evidence.js';

/** Retire expired sponsorship only while the shared transaction proves no owner signing payload or attempt ever escaped. */
export function releaseUnsignedSponsorship(
  connection: StorageConnection,
  record: SponsorshipAdmission,
): boolean {
  connection.requireTransaction();
  const until = Number(record.validUntil);
  if (
    !Number.isSafeInteger(until) ||
    until <= 0 ||
    until * 1000 > Date.now() ||
    record.signatureCollection != null ||
    record.source.action.action_id !== record.id ||
    connection.get(
      'SELECT 1 FROM onboarding_records WHERE collection=? AND id=?',
      connection.recordCollection('userOperationExecutions'),
      record.id,
    ) ||
    connection.get(
      'SELECT 1 FROM admissions WHERE approval_id IN (?,?) LIMIT 1',
      record.id,
      record.signingActionId,
    )
  )
    return false;
  const collection = connection.recordCollection('supportedActions');
  const row = connection.get(
    'SELECT record FROM onboarding_records WHERE collection=? AND id=?',
    collection,
    record.id,
  );
  if (!row) return false;
  const source = JSON.parse(
    restoreSettledEvidence(
      connection,
      collection,
      record.id,
      String(row.record),
    ),
  ) as ApprovedCallsRecord;
  if (
    source.nonceDomain !== 'safe-4337-v07' ||
    Date.parse(source.approval.action.expires_at) > Date.now() ||
    fingerprint(source.approval) !== fingerprint(record.source) ||
    Math.floor(Date.parse(source.approval.action.expires_at) / 1000) !==
      until ||
    source.intent?.nonce !==
      BigInt(record.preparation.operation.nonce).toString() ||
    source.intent.account.address.toLowerCase() !==
      record.preparation.operation.sender.toLowerCase()
  )
    return false;
  // Permanent denial also fences a late response or a later clock rollback.
  source.status = 'denied';
  source.nonceReleased = true;
  connection.run(
    'UPDATE approvals SET revoked=1 WHERE id IN (?,?)',
    record.id,
    record.signingActionId,
  );
  connection.run(
    'UPDATE onboarding_records SET record=? WHERE collection=? AND id=?',
    JSON.stringify(source),
    collection,
    record.id,
  );
  connection.audit('unsigned_sponsorship_released', record.id);
  return true;
}
