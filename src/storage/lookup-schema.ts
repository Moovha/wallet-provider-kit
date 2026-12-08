import { invalidateFundingCoverage } from './funding-ledger-schema.js';
// Pure SQLite projections keep indexes current for every writer, without process-local functions.
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const json = (path: string) =>
  `json_extract(NEW.record, ${quote('$.' + path)})`;
const strings = (path: string) =>
  `SELECT DISTINCT value FROM json_each(NEW.record, ${quote('$.' + path)}) WHERE type='text' AND json_type(NEW.record, ${quote('$.' + path)}) IN ('text','array')`;
const scalar = (expression: string) =>
  `SELECT ${expression} AS value WHERE typeof(${expression})='text' AND json_type(NEW.record) IN ('object','array')`;
const tuple = (...paths: string[]) =>
  scalar(`json_array(${paths.map(json).join(',')})`);
const owners = `${strings('owner')} UNION ${strings('linkedOwners')}`;
// Related records retain the same optional network prefix.
const relatedCollection = (ref: string, collection: string) =>
  `(CASE WHEN instr(${ref}.collection,':')=0 THEN '' ELSE substr(${ref}.collection,1,instr(${ref}.collection,':')) END || ${quote(collection)})`;
const relatedValue = (collection: string, path: string) =>
  `(SELECT json_extract(record,${quote('$.' + path)}) FROM onboarding_records WHERE collection=${relatedCollection('NEW', collection)} AND id=NEW.id)`;
const pendingBatch = `${json('stage')} NOT IN ('included','complete','expired','failed') OR ${json('stage')} IS NULL`;
const settlementBatch = `${json('stage')}='included' OR (${json('stage')}='expired'
  AND NOT EXISTS(SELECT 1 FROM onboarding_records WHERE collection=${relatedCollection('NEW', 'supportedActions')}
    AND id=${json('operationId')} AND json_extract(record,'$.nonceReleased'))
  AND EXISTS(SELECT 1 FROM onboarding_records WHERE collection=${relatedCollection('NEW', 'userOperationExecutions')}
    AND id=${json('operationId')} AND json_type(record,'$.observation.expiry')='object'))`;
const unsignedReleased = `
  ${relatedValue('supportedActions', 'nonceReleased')}=1
  AND ${relatedValue('supportedActions', 'status')}='denied'
  AND ${relatedValue('supportedActions', 'nonceDomain')}='safe-4337-v07'
  AND ${relatedValue('supportedActions', 'approval.action.action_id')}=NEW.id
  AND ${relatedValue('supportedActions', 'approval.action.payload_hash')}=${json('source.action.payload_hash')}
  AND ${json('source.action.action_id')}=NEW.id
  AND (json_type(NEW.record,'$.signatureCollection') IS NULL OR json_type(NEW.record,'$.signatureCollection')='null')
  AND NOT EXISTS(SELECT 1 FROM onboarding_records WHERE collection=${relatedCollection('NEW', 'userOperationExecutions')} AND id=NEW.id)
  AND NOT EXISTS(SELECT 1 FROM admissions WHERE approval_id IN (NEW.id,${json('signingActionId')}))`;
const settlementBlock = `CASE
  WHEN typeof(${json('id')})!='text' OR ${json('id')}!=NEW.id THEN NULL
  WHEN ${unsignedReleased} THEN '0'
  WHEN json_type(NEW.record,'$.signatureCollection.expiry') IS NOT NULL AND json_type(NEW.record,'$.signatureCollection.expiry')!='null' THEN ${json('signatureCollection.expiry.finalizedBlock')}
  WHEN ${relatedValue('userOperationExecutions', 'observation.state')}='finalized'
    THEN ${relatedValue('userOperationExecutions', 'observation.receipt.blockNumber')}
  WHEN ${relatedValue('userOperationExecutions', 'observation.state')} IN ('included','safe') AND EXISTS(
    SELECT 1 FROM funding_inclusions credit JOIN funding_checkpoints checkpoint ON checkpoint.budget_id=credit.budget_id
    JOIN onboarding_records execution ON execution.collection=credit.source_collection AND execution.id=credit.operation_id
    WHERE credit.source_collection=${relatedCollection('NEW', 'userOperationExecutions')} AND credit.operation_id=NEW.id
      AND credit.budget_id=${json('gasBudgetId')} AND credit.terms_hash=${json('termsHash')}
      AND credit.epoch=checkpoint.epoch AND checkpoint.invalid=0
      AND credit.operation_hash=json_extract(execution.record,'$.userOperationHash')
      AND credit.block_number=json_extract(execution.record,'$.observation.receipt.blockNumber')
      AND credit.block_hash=json_extract(execution.record,'$.observation.receipt.blockHash')
      AND credit.transaction_hash=json_extract(execution.record,'$.observation.receipt.transactionHash')
  ) THEN ${relatedValue('userOperationExecutions', 'observation.receipt.blockNumber')}
  ELSE NULL END`;
// Length-prefixed magnitudes compare without SQLite's signed 64-bit numeric conversion.
const magnitude = (value: string, kind: 'd' | 'h') => {
  const digits = kind === 'h' ? `lower(substr(${value},3))` : value;
  const normalized = `coalesce(nullif(ltrim(${digits},'0'),''),'0')`;
  return `${quote(kind)} || printf('%010d',length(${normalized})) || ${normalized}`;
};
const fundingKey = `SELECT json_quote(${json('gasBudgetId')}) || ':' || CASE
  WHEN typeof(block)='text' AND substr(block,1,2)='0x' AND length(block)>2
    AND substr(block,3) NOT GLOB '*[^0-9a-fA-F]*' THEN ${magnitude('block', 'h')}
  WHEN typeof(block)='text' AND (block='0' OR substr(block,1,1) GLOB '[1-9]') AND block NOT GLOB '*[^0-9]*'
    THEN ${magnitude('block', 'd')}
  ELSE 'u' END AS value FROM (SELECT ${settlementBlock} AS block)
  WHERE typeof(${json('gasBudgetId')})='text'`;
const batchLane = `${json('configurationHash')} || ':' || lower(${json('metadata.sender')})`;
const batchOrder = `${batchLane} || ':' || printf('%016d',${json('sequence')})`;
const batchSequenceValid = `typeof(${json('sequence')})='integer' AND ${json('sequence')} BETWEEN 0 AND 9007199254740991`;
export const lookupDefinitions = [
  ['accounts', 'owner', strings('owner')],
  ['accounts', '$walletOwner', owners],
  [
    'accounts',
    '$walletPerson',
    `${owners} UNION SELECT CAST(key AS TEXT) AS value FROM json_each(NEW.record, '$.members') WHERE json_type(NEW.record, '$.members') IN ('object','array')`,
  ],
  ['grants', 'owner', strings('owner')],
  ['grants', 'accountId', strings('accountId')],
  ['grants', 'caller.clientId', strings('caller.clientId')],
  [
    'grants',
    '$caller',
    tuple('caller.issuer', 'caller.subject', 'caller.clientId'),
  ],
  ['requests', 'owner', strings('owner')],
  ['requests', 'accountId', strings('accountId')],
  [
    'requests',
    '$person',
    scalar(
      `coalesce(${json('userOwner')},${json('sharing.subjectOwner')},${json('owner')})`,
    ),
  ],
  [
    'requests',
    'input.user.identity.fields.identity_number',
    strings('input.user.identity.fields.identity_number'),
  ],
  [
    'attempts',
    '$resource',
    tuple('request.namespace', 'request.provider', 'request.resourceKey'),
  ],
  ['attempts', 'request.accountId', strings('request.accountId')],
  ['attempts', 'request.attemptId', strings('request.attemptId')],
  ['admissions', 'accountId', strings('accountId')],
  ['verifiedUsers', 'clientId', strings('clientId')],
  ['safeWalletAccounts', 'applicationId', strings('applicationId')],
  ['userOperationBatches', 'operationId', strings('operationId')],
  ['userOperationBatches', 'input.account_id', strings('input.account_id')],
  ['userOperationBatches', 'metadata.id', strings('metadata.id')],
  ['userOperationBatches', 'configurationHash', strings('configurationHash')],
  [
    'userOperationBatches',
    '$batchSender',
    scalar(`lower(${json('metadata.sender')})`),
  ],
  [
    'userOperationBatches',
    '$pendingBatch',
    scalar(
      `CASE WHEN ${json('stage')} IN ('included','complete','expired','failed') THEN 'no' ELSE 'yes' END`,
    ),
  ],
  [
    'supportedActions',
    '$actionNonce',
    scalar(
      `CASE WHEN coalesce(${json('nonceReleased')},0)!=1 OR coalesce(${json('status')},'')!='denied'
        THEN json_array(lower(${json('intent.account.address')}),${json('intent.nonce')}) END`,
    ),
  ],
  [
    'uniswapXOrders',
    '$orderNonce',
    scalar(
      `json_array(lower(${json('plan.review.swapper')}),${json('plan.review.nonce')})`,
    ),
  ],
  [
    'userOperationBatches',
    '$batchReplay',
    scalar(
      `json_array(lower(${json('metadata.sender')}),${json('metadata.id')})`,
    ),
  ],
  [
    'userOperationBatches',
    '$pendingBatchSender',
    scalar(
      `CASE WHEN ${pendingBatch} THEN lower(${json('metadata.sender')}) END`,
    ),
  ],
  [
    'userOperationBatches',
    '$activeBatchConfiguration',
    scalar(
      `CASE WHEN ${json('stage')} NOT IN ('complete','expired','failed') OR ${json('stage')} IS NULL THEN ${json('configurationHash')} END`,
    ),
  ],
  [
    'userOperationBatches',
    '$settlementBatchAccount',
    scalar(`CASE WHEN ${settlementBatch} THEN ${json('input.account_id')} END`),
  ],
  [
    'userOperationBatches',
    '$batchSequence',
    scalar(
      `CASE WHEN typeof(${json('sequence')})='integer' AND ${json('sequence')} BETWEEN 0 AND 9007199254740991 THEN lower(${json('metadata.sender')}) || ':' || printf('%016d',${json('sequence')}) END`,
    ),
  ],
  ['sponsorships', '$fundingBudget', fundingKey],
  [
    'userOperationBatches',
    '$pendingBatchLane',
    scalar(`CASE WHEN ${pendingBatch} THEN ${batchLane} END`),
  ],
  [
    'userOperationBatches',
    '$pendingBatchOrder',
    scalar(
      `CASE WHEN (${pendingBatch}) AND ${batchSequenceValid} THEN ${batchOrder} END`,
    ),
  ],
  [
    'userOperationBatches',
    '$includedBatchOrder',
    scalar(
      `CASE WHEN ${json('stage')}='included' AND ${batchSequenceValid} THEN ${batchOrder} END`,
    ),
  ],
] as const;
const insert = lookupDefinitions
  .map(
    ([
      collection,
      field,
      values,
    ]) => `INSERT INTO onboarding_lookup(collection,field,value,id)
SELECT NEW.collection,${quote(field)},value,NEW.id FROM (${values})
WHERE NEW.collection=${quote(collection)} OR NEW.collection GLOB ${quote('*:' + collection)};`,
  )
  .join('\n');
const clear = (ref: string) =>
  `DELETE FROM onboarding_lookup WHERE collection=${ref}.collection AND id=${ref}.id;`;
const retainCollection = `INSERT INTO onboarding_collections(collection) VALUES(NEW.collection) ON CONFLICT(collection) DO NOTHING;`;
const pruneCollection = `DELETE FROM onboarding_collections WHERE collection=OLD.collection AND NOT EXISTS(SELECT 1 FROM onboarding_records WHERE collection=OLD.collection);`;
export const lookupSchema = [
  `CREATE TABLE onboarding_collections (collection TEXT PRIMARY KEY NOT NULL) STRICT, WITHOUT ROWID`,
  `CREATE TABLE onboarding_lookup (
    collection TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, id TEXT NOT NULL,
    PRIMARY KEY(collection,field,value,id)
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX onboarding_lookup_record ON onboarding_lookup(collection,id,field,value)`,
  `CREATE TABLE onboarding_lookup_counts (
    collection TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, count INTEGER NOT NULL CHECK(count>=0),
    PRIMARY KEY(collection,field,value)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TRIGGER onboarding_lookup_insert AFTER INSERT ON onboarding_lookup BEGIN
    INSERT INTO onboarding_lookup_counts(collection,field,value,count) VALUES(NEW.collection,NEW.field,NEW.value,1)
    ON CONFLICT(collection,field,value) DO UPDATE SET count=count+1;
  END`,
  `CREATE TRIGGER onboarding_lookup_delete AFTER DELETE ON onboarding_lookup BEGIN
    UPDATE onboarding_lookup_counts SET count=count-1 WHERE collection=OLD.collection AND field=OLD.field AND value=OLD.value;
    DELETE FROM onboarding_lookup_counts WHERE collection=OLD.collection AND field=OLD.field AND value=OLD.value AND count=0;
  END`,
  `CREATE TRIGGER onboarding_records_insert AFTER INSERT ON onboarding_records BEGIN
    ${clear('NEW')}
    ${insert}
    ${retainCollection}
  END`,
  `CREATE TRIGGER onboarding_records_update AFTER UPDATE ON onboarding_records BEGIN
    ${clear('OLD')}
    ${clear('NEW')}
    ${insert}
    ${retainCollection}
    ${pruneCollection}
  END`,
  `CREATE TRIGGER onboarding_records_delete AFTER DELETE ON onboarding_records BEGIN
    ${clear('OLD')}
    ${pruneCollection}
  END`,
];

const dependentRecord = (ref: string) =>
  `(${ref}.collection IN ('userOperationExecutions','supportedActions') OR ${ref}.collection GLOB '*:userOperationExecutions' OR ${ref}.collection GLOB '*:supportedActions')`;

// Refresh only dependent candidate keys; record bytes and financial authority remain unchanged.
function refreshExecutionLookups(ref: 'NEW' | 'OLD') {
  return `${invalidateFundingCoverage(ref)}
  UPDATE onboarding_records SET record=record
    WHERE collection=${relatedCollection(ref, 'sponsorships')} AND id=${ref}.id
      AND ${dependentRecord(ref)};
  UPDATE onboarding_records SET record=record
    WHERE collection=${relatedCollection(ref, 'userOperationBatches')}
      AND id IN (SELECT id FROM onboarding_lookup WHERE collection=${relatedCollection(ref, 'userOperationBatches')}
        AND field='operationId' AND value=${ref}.id);`;
}
const dependent = (ref: string) =>
  `(${ref}.collection IN ('userOperationExecutions','supportedActions') OR ${ref}.collection GLOB '*:userOperationExecutions' OR ${ref}.collection GLOB '*:supportedActions')`;
export const executionLookupTriggers = [
  `CREATE TRIGGER execution_lookup_insert AFTER INSERT ON onboarding_records WHEN ${dependent('NEW')} BEGIN ${refreshExecutionLookups('NEW')} END`,
  `CREATE TRIGGER execution_lookup_update AFTER UPDATE ON onboarding_records WHEN ${dependent('NEW')} OR ${dependent('OLD')} BEGIN
    ${refreshExecutionLookups('NEW')}
    ${invalidateFundingCoverage('OLD')}
    UPDATE onboarding_records SET record=record WHERE (OLD.collection!=NEW.collection OR OLD.id!=NEW.id)
      AND collection=${relatedCollection('OLD', 'sponsorships')} AND id=OLD.id
      AND ${dependentRecord('OLD')};
    UPDATE onboarding_records SET record=record WHERE (OLD.collection!=NEW.collection OR OLD.id!=NEW.id)
      AND collection=${relatedCollection('OLD', 'userOperationBatches')}
      AND id IN (SELECT id FROM onboarding_lookup WHERE collection=${relatedCollection('OLD', 'userOperationBatches')} AND field='operationId' AND value=OLD.id);
  END`,
  `CREATE TRIGGER execution_lookup_delete AFTER DELETE ON onboarding_records WHEN ${dependent('OLD')} BEGIN ${refreshExecutionLookups('OLD')} END`,
];
