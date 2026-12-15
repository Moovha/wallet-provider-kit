import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { ApprovedCallsRecord } from '../deployment/actions.js';
import type { SponsorshipAdmission } from '../sponsorship/admission.js';
import type {
  UserOperationBatch,
  UserOperationExecution,
} from '../sponsorship/execution-types.js';
import { unavailable, type StorageConnection } from './connection.js';

type EvidenceStorage = Pick<StorageConnection, 'get' | 'run'>;
type EvidenceCollection =
  | 'supportedActions'
  | 'sponsorships'
  | 'userOperationExecutions'
  | 'userOperationBatches';
const collections = [
  'supportedActions',
  'sponsorships',
  'userOperationExecutions',
  'userOperationBatches',
] as const;
const batchCollection = 'userOperationBatches';
const maximumEvidenceBytes = 1024 * 1024;
const digest = (record: string) =>
  createHash('sha256').update(record).digest('hex');

export function hasSettledEvidence(record: string) {
  return (
    record.includes('"settledEvidenceHash":') &&
    Object.hasOwn(JSON.parse(record), 'settledEvidenceHash')
  );
}

function collectionKind(collection: string): EvidenceCollection {
  const kind = collection.slice(collection.lastIndexOf(':') + 1);
  if (!collections.some((name) => name === kind)) unavailable();
  return kind as EvidenceCollection;
}

/** Replace only the detailed fields and keep their original positions in the record. */
function partitionEvidence(
  collection: string,
  record: Record<string, unknown>,
  hash: string,
) {
  const summary: Record<string, unknown> = {
    ...record,
    settledEvidenceHash: hash,
  };
  const detail: Record<string, unknown> = {};
  const move = (field: string, projection: unknown = null) => {
    if (!Object.hasOwn(record, field)) return;
    detail[field] = record[field];
    summary[field] = projection;
  };
  switch (collectionKind(collection)) {
    case 'userOperationExecutions':
      move('intent');
      move('operation');
      break;
    case 'sponsorships': {
      const sponsor = record as unknown as SponsorshipAdmission;
      move('preparation');
      move('context');
      move('phases');
      move(
        'signatureCollection',
        sponsor.signatureCollection
          ? { expiry: sponsor.signatureCollection.expiry }
          : sponsor.signatureCollection,
      );
      break;
    }
    case 'supportedActions': {
      const { approval, intent } = record as unknown as ApprovedCallsRecord;
      move('approval', {
        action: {
          action_id: approval?.action?.action_id,
          payload_hash: approval?.action?.payload_hash,
        },
      });
      move(
        'intent',
        intent
          ? {
              account: { address: intent.account?.address },
              nonce: intent.nonce,
            }
          : intent,
      );
      move('runtimePolicy');
      break;
    }
    case 'userOperationBatches': {
      const { input, context } = record as unknown as UserOperationBatch;
      move('input', { account_id: input?.account_id });
      move('context', { principal: context?.principal });
      move('timings');
      break;
    }
  }
  return { summary, detail };
}

export function restoreSettledEvidence(
  storage: EvidenceStorage,
  collection: string,
  id: string,
  record: string,
): string {
  if (!hasSettledEvidence(record)) return record;
  const summary = JSON.parse(record) as Record<string, unknown>;
  const { settledEvidenceHash: hash, ...restored } = summary;
  if (hash === undefined) return record;
  const row = storage.get(
    'SELECT fingerprint,record FROM settled_operation_evidence WHERE collection=? AND id=?',
    collection,
    id,
  );
  if (
    typeof hash !== 'string' ||
    row?.fingerprint !== hash ||
    !(row.record instanceof Uint8Array)
  )
    unavailable();
  try {
    const detail = JSON.parse(
      gunzipSync(row.record, {
        maxOutputLength: maximumEvidenceBytes,
      }).toString('utf8'),
    ) as Record<string, unknown>;
    for (const [key, value] of Object.entries(detail)) {
      if (!Object.hasOwn(restored, key)) unavailable();
      restored[key] = value;
    }
  } catch {
    return unavailable();
  }
  const original = JSON.stringify(restored);
  if (
    digest(original) !== hash ||
    JSON.stringify(partitionEvidence(collection, restored, hash).summary) !==
      JSON.stringify(summary)
  )
    unavailable();
  return original;
}

/** Stage the compressed evidence in the same transaction as its row projection. */
export function compactSettledEvidence(
  storage: EvidenceStorage,
  collection: string,
  id: string,
  record: string,
): string {
  const bytes = Buffer.byteLength(record);
  if (bytes > maximumEvidenceBytes) return record;
  const value = JSON.parse(record) as Record<string, unknown>;
  if (!value || Array.isArray(value) || JSON.stringify(value) !== record)
    return record;
  const hash = digest(record);
  const { summary, detail } = partitionEvidence(collection, value, hash);
  const compact = JSON.stringify(summary);
  const evidence = gzipSync(JSON.stringify(detail), { level: 1 });
  if (evidence.length + Buffer.byteLength(compact) + 128 >= bytes)
    return record;
  storage.run(
    'INSERT INTO settled_operation_evidence(collection,id,fingerprint,record) VALUES(?,?,?,?) ON CONFLICT(collection,id) DO UPDATE SET fingerprint=excluded.fingerprint,record=excluded.record',
    collection,
    id,
    hash,
    evidence,
  );
  return compact;
}

/** Require both a completed batch and its verified finalized execution. */
export function pruneSettledBatch(
  storage: EvidenceStorage,
  collection: string,
  id: string,
  batchRecord: string,
) {
  const batch = JSON.parse(batchRecord) as UserOperationBatch;
  if (batch?.stage !== 'complete' || !batch.operationId) return;
  const prefix = collection.slice(0, -batchCollection.length);
  const load = (physical: string, key: string) =>
    storage.get(
      'SELECT record FROM onboarding_records WHERE collection=? AND id=?',
      physical,
      key,
    )?.record;
  const execution = load(prefix + 'userOperationExecutions', batch.operationId);
  if (typeof execution !== 'string') return;
  const plan = JSON.parse(execution) as UserOperationExecution;
  if (
    plan?.operationId !== batch.operationId ||
    !plan.dispatch ||
    plan.observation?.state !== 'finalized' ||
    !plan.observation.receipt ||
    !plan.observation.receiptEvidence
  )
    return;
  for (const kind of collections) {
    const key = kind === batchCollection ? id : batch.operationId;
    const physical = prefix + kind;
    const record =
      kind === batchCollection
        ? batchRecord
        : kind === 'userOperationExecutions'
          ? execution
          : load(physical, key);
    if (typeof record !== 'string' || hasSettledEvidence(record)) continue;
    const compact = compactSettledEvidence(storage, physical, key, record);
    if (compact !== record)
      storage.run(
        'UPDATE onboarding_records SET record=? WHERE collection=? AND id=?',
        compact,
        physical,
        key,
      );
  }
}

/** Upgrade retained records in bounded pages while the operator has stopped writers. */
export function pruneRetainedSettledBatches(
  storage: EvidenceStorage & Pick<StorageConnection, 'all'>,
) {
  const collections = storage.all(
    "SELECT collection FROM onboarding_collections WHERE collection='userOperationBatches' OR collection GLOB '*:userOperationBatches'",
  );
  for (const row of collections) {
    const collection = String(row.collection);
    let after = '';
    for (;;) {
      const page = storage.all(
        "SELECT id,record FROM onboarding_records WHERE collection=? AND id>? AND json_extract(record,'$.stage')='complete' ORDER BY id LIMIT 100",
        collection,
        after,
      );
      if (!page.length) break;
      for (const batch of page) {
        const id = String(batch.id);
        pruneSettledBatch(storage, collection, id, String(batch.record));
        after = id;
      }
    }
  }
}
