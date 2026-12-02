import { fingerprint } from '../onboarding/policy.js';
import type { SponsorshipAdmission } from '../sponsorship/admission.js';
import { unavailable, type StorageConnection } from './connection.js';
import type { FinancialApproval } from './types.js';

interface ApprovalReference {
  approvalFingerprint: string;
  action: Pick<FinancialApproval['action'], 'action_id' | 'payload_hash'>;
}
interface PolicyReference {
  policySnapshotFingerprint: string;
}
type Preparation = SponsorshipAdmission['preparation'];
type StoredPreparation = Omit<Preparation, 'basePolicy' | 'runtimePolicy'> & {
  basePolicy: Preparation['basePolicy'] | PolicyReference;
  runtimePolicy: Preparation['runtimePolicy'] | PolicyReference;
};

type SignatureCollection = NonNullable<
  SponsorshipAdmission['signatureCollection']
>;
type StoredSponsorship = Omit<
  SponsorshipAdmission,
  'source' | 'signatureCollection' | 'preparation'
> & {
  source: FinancialApproval | ApprovalReference;
  preparation: StoredPreparation;
  signatureCollection?: Omit<SignatureCollection, 'action'> & {
    action: SignatureCollection['action'] | ApprovalReference;
  };
};

function approvalSnapshot(connection: StorageConnection, id: string) {
  const row = connection.get(
    'SELECT record,fingerprint FROM approvals WHERE id=?',
    id,
  );
  if (typeof row?.record !== 'string' || typeof row.fingerprint !== 'string')
    return;
  const approval = JSON.parse(row.record) as FinancialApproval;
  if (
    approval?.action?.action_id === id &&
    fingerprint(approval) === row.fingerprint
  )
    return { approval, approvalFingerprint: row.fingerprint };
}

function isReference(value: unknown): value is ApprovalReference {
  return !!value && typeof value === 'object' && 'approvalFingerprint' in value;
}

function readReference(
  connection: StorageConnection,
  reference: ApprovalReference,
  id: string,
) {
  if (reference.action?.action_id !== id) unavailable();
  const snapshot = approvalSnapshot(connection, id);
  if (
    !snapshot ||
    snapshot.approvalFingerprint !== reference.approvalFingerprint ||
    snapshot.approval.action.payload_hash !== reference.action.payload_hash
  )
    unavailable();
  return snapshot.approval;
}

function policySnapshot(
  connection: StorageConnection,
  policySnapshotFingerprint: string,
) {
  return connection.get(
    'SELECT record FROM sponsorship_policy_snapshots WHERE fingerprint=?',
    policySnapshotFingerprint,
  );
}

function retainPolicy(
  connection: StorageConnection,
  policy: object,
): PolicyReference {
  connection.requireTransaction();
  const policySnapshotFingerprint = fingerprint(policy);
  const encoded = JSON.stringify(policy);
  const existing = policySnapshot(connection, policySnapshotFingerprint);
  if (!existing)
    connection.run(
      'INSERT INTO sponsorship_policy_snapshots(fingerprint,record) VALUES(?,?)',
      policySnapshotFingerprint,
      encoded,
    );
  else if (existing.record !== encoded) unavailable();
  return { policySnapshotFingerprint };
}

function readPolicy<T extends object>(
  connection: StorageConnection,
  policy: T | PolicyReference,
): T {
  if (
    !policy ||
    typeof policy !== 'object' ||
    !('policySnapshotFingerprint' in policy)
  )
    return policy as T;
  const expected = policy.policySnapshotFingerprint;
  if (typeof expected !== 'string') unavailable();
  const row = policySnapshot(connection, expected);
  if (typeof row?.record !== 'string') unavailable();
  const decoded = JSON.parse(row.record) as T;
  if (fingerprint(decoded) !== expected) unavailable();
  return decoded;
}

/** Keep the index fields inline and load the exact snapshots as retained evidence. */
export function decodeSponsorshipRecord(
  connection: StorageConnection,
  encoded: string,
): SponsorshipAdmission {
  const record = JSON.parse(encoded) as StoredSponsorship;
  if (isReference(record?.source))
    record.source = readReference(connection, record.source, record.id);
  const collection = record?.signatureCollection;
  if (isReference(collection?.action))
    collection.action = readReference(
      connection,
      collection.action,
      record.signingActionId,
    ).action;
  const preparation = record?.preparation;
  if (preparation) {
    preparation.basePolicy = readPolicy(connection, preparation.basePolicy);
    preparation.runtimePolicy = readPolicy(
      connection,
      preparation.runtimePolicy,
    );
  }
  return record as SponsorshipAdmission;
}

function referenceFor(
  connection: StorageConnection,
  id: string,
  value: FinancialApproval | FinancialApproval['action'],
  field: 'approval' | 'action',
): ApprovalReference | undefined {
  const snapshot = approvalSnapshot(connection, id);
  if (!snapshot) return;
  const { approval, approvalFingerprint } = snapshot;
  if (
    JSON.stringify(field === 'approval' ? approval : approval.action) !==
    JSON.stringify(value)
  )
    return;
  return {
    approvalFingerprint,
    action: { action_id: id, payload_hash: approval.action.payload_hash },
  };
}

export function encodeSponsorshipRecord(
  connection: StorageConnection,
  record: SponsorshipAdmission,
): string {
  if (!record?.source) return JSON.stringify(record);
  const stored: StoredSponsorship = { ...record };
  const sourceId = record.source.action?.action_id;
  if (sourceId && sourceId === record.id)
    stored.source =
      referenceFor(connection, record.id, record.source, 'approval') ??
      record.source;
  const collection = record.signatureCollection;
  if (
    collection?.action &&
    record.signingActionId &&
    collection.action.action_id === record.signingActionId
  ) {
    const reference = referenceFor(
      connection,
      record.signingActionId,
      collection.action,
      'action',
    );
    if (reference)
      stored.signatureCollection = { ...collection, action: reference };
  }
  const preparation = record.preparation;
  if (preparation?.basePolicy && preparation.runtimePolicy)
    stored.preparation = {
      ...preparation,
      basePolicy: retainPolicy(connection, preparation.basePolicy),
      runtimePolicy: retainPolicy(connection, preparation.runtimePolicy),
    };
  return JSON.stringify(stored);
}
