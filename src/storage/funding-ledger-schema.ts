/** Durable coverage of gas already charged on the current observed chain branch. */
export const fundingLedgerSchema = [
  `CREATE TABLE funding_checkpoints (
    budget_id TEXT PRIMARY KEY NOT NULL,
    source_collection TEXT NOT NULL,
    token TEXT NOT NULL,
    epoch TEXT NOT NULL,
    block_number TEXT NOT NULL,
    block_hash TEXT NOT NULL,
    invalid INTEGER NOT NULL DEFAULT 0 CHECK(invalid IN (0,1))
  ) STRICT`,
  `CREATE TABLE funding_inclusions (
    source_collection TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    budget_id TEXT NOT NULL REFERENCES funding_checkpoints(budget_id),
    epoch TEXT NOT NULL,
    terms_hash TEXT NOT NULL,
    operation_hash TEXT NOT NULL,
    block_number TEXT NOT NULL,
    block_hash TEXT NOT NULL,
    transaction_hash TEXT NOT NULL,
    PRIMARY KEY(source_collection,operation_id)
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX funding_inclusions_budget ON funding_inclusions(budget_id,operation_id)`,
];
const sponsorCollection = (ref: string) =>
  `(substr(${ref}.source_collection,1,length(${ref}.source_collection)-length('userOperationExecutions')) || 'sponsorships')`;
const refresh = (ref: string) =>
  `UPDATE onboarding_records SET record=record WHERE collection=${sponsorCollection(ref)} AND id=${ref}.operation_id;`;
export const fundingCoverageTriggers = [
  `CREATE TRIGGER funding_inclusion_insert AFTER INSERT ON funding_inclusions BEGIN ${refresh('NEW')} END`,
  `CREATE TRIGGER funding_inclusion_update AFTER UPDATE ON funding_inclusions BEGIN ${refresh('OLD')} ${refresh('NEW')} END`,
  `CREATE TRIGGER funding_inclusion_delete AFTER DELETE ON funding_inclusions BEGIN ${refresh('OLD')} END`,
  `CREATE TRIGGER funding_checkpoint_reset AFTER UPDATE ON funding_checkpoints
    WHEN NEW.invalid=1 OR NEW.epoch!=OLD.epoch OR NEW.source_collection!=OLD.source_collection BEGIN
      DELETE FROM funding_inclusions WHERE budget_id=OLD.budget_id;
    END`,
  `CREATE TRIGGER funding_checkpoint_delete BEFORE DELETE ON funding_checkpoints BEGIN
    DELETE FROM funding_inclusions WHERE budget_id=OLD.budget_id;
  END`,
];
/** Invalidate every receipt credit for a funding branch when retained execution evidence contradicts one credit. */
export function invalidateFundingCoverage(ref: 'NEW' | 'OLD') {
  return `UPDATE funding_checkpoints SET invalid=1,epoch=lower(hex(randomblob(16))),token=lower(hex(randomblob(16)))
    WHERE budget_id IN (
      SELECT credit.budget_id FROM funding_inclusions credit
      WHERE credit.source_collection=${ref}.collection AND credit.operation_id=${ref}.id
      AND NOT EXISTS(SELECT 1 FROM onboarding_records execution
        WHERE execution.collection=credit.source_collection AND execution.id=credit.operation_id
          AND json_extract(execution.record,'$.userOperationHash')=credit.operation_hash
          AND json_extract(execution.record,'$.observation.state') IN ('included','safe','finalized')
          AND json_extract(execution.record,'$.observation.receipt.blockNumber')=credit.block_number
          AND json_extract(execution.record,'$.observation.receipt.blockHash')=credit.block_hash
          AND json_extract(execution.record,'$.observation.receipt.transactionHash')=credit.transaction_hash)
    );
    DELETE FROM funding_inclusions WHERE source_collection=${ref}.collection AND operation_id=${ref}.id
      AND EXISTS(SELECT 1 FROM onboarding_records execution WHERE execution.collection=${ref}.collection AND execution.id=${ref}.id
        AND json_extract(execution.record,'$.observation.state')='finalized');`;
}
