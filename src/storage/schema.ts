import {
  fundingLedgerSchema,
  fundingCoverageTriggers,
} from './funding-ledger-schema.js';
import {
  lookupSchema as lookupSchemaV4,
  executionLookupTriggers as executionLookupTriggersV4,
} from './lookup-schema-v4.js';
import {
  lookupSchema as lookupSchemaV5,
  executionLookupTriggers as executionLookupTriggersV5,
} from './lookup-schema-v5.js';
import { schemaV2 } from './schema-v2.js';
import { lookupSchema, executionLookupTriggers } from './lookup-schema.js';
import { lookupSchema as lookupSchemaV3 } from './lookup-schema-v3.js';
/** Versioned, toolkit-owned schema. Existing databases require an explicit offline upgrade. */
export const schemaVersion = 10;
export const applicationId = 0x57504b54;
const baseStatements = [
  ...schemaV2
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean),
];
export const schemaV3Statements = [...baseStatements, ...lookupSchemaV3];
export const schemaV4Statements = [
  ...baseStatements,
  ...lookupSchemaV4,
  ...executionLookupTriggersV4,
];
export const schemaV5Statements = [
  ...baseStatements,
  ...fundingLedgerSchema,
  ...lookupSchemaV5,
  ...executionLookupTriggersV5,
  ...fundingCoverageTriggers,
];
export const schemaV6Statements = [
  ...baseStatements,
  'CREATE INDEX admissions_approval ON admissions(approval_id)',
  ...fundingLedgerSchema,
  ...lookupSchema,
  ...executionLookupTriggers,
  ...fundingCoverageTriggers,
];
export const approvalsOperationIndex =
  "CREATE INDEX approvals_operation ON approvals(account_id,json_extract(record,'$.action.operation_id'))";
// Versions 7 and 8 have the same tables but differ in the sponsorship record format.
export const schemaV8Statements = [
  ...schemaV6Statements,
  approvalsOperationIndex,
];
export const sponsorshipPolicySnapshots = `CREATE TABLE sponsorship_policy_snapshots (
  fingerprint TEXT PRIMARY KEY NOT NULL,
  record TEXT NOT NULL CHECK(json_valid(record) AND json_type(record)='object')
) STRICT, WITHOUT ROWID`;
export const schemaV9Statements = [
  ...schemaV8Statements,
  sponsorshipPolicySnapshots,
];
export const settledEvidenceSchema = [
  `CREATE TABLE settled_operation_evidence (
    collection TEXT NOT NULL,
    id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    record BLOB NOT NULL,
    PRIMARY KEY(collection,id),
    FOREIGN KEY(collection,id) REFERENCES onboarding_records(collection,id) ON DELETE CASCADE
  ) STRICT`,
  `CREATE TRIGGER settled_evidence_replaced AFTER UPDATE OF record ON onboarding_records
    WHEN json_type(OLD.record,'$.settledEvidenceHash')='text'
      AND json_type(NEW.record,'$.settledEvidenceHash') IS NULL
    BEGIN DELETE FROM settled_operation_evidence WHERE collection=OLD.collection AND id=OLD.id; END`,
];
export const schemaStatements = [
  ...schemaV9Statements,
  ...settledEvidenceSchema,
];
export const schema = schemaStatements.join(';\n') + ';';
