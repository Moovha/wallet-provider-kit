import { randomBytes } from 'node:crypto';
import { WalletProviderError } from '../domain/signing.js';
import type { FundingSnapshot } from '../sponsorship/funding.js';
import type { SponsorshipAdmission } from '../sponsorship/admission.js';
import type { UserOperationExecution } from '../sponsorship/execution-types.js';
import type { StorageConnection } from './connection.js';
import { fundingBlock, fundingCandidateRows } from './funding-candidates.js';

export interface FundingCheckpoint {
  token: string;
  epoch: string;
  blockNumber: string;
  blockHash: string;
  invalid: boolean;
}
export interface FundingInclusion {
  operationId: string;
  termsHash: string;
  operationHash: string;
  blockNumber: string;
  blockHash: string;
  transactionHash: string;
}
const nonce = () => randomBytes(16).toString('hex');
const hash = (value: unknown): value is string =>
  typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);
function checkpoint(
  connection: StorageConnection,
  budgetId: string,
): FundingCheckpoint | undefined {
  const row = connection.get(
    'SELECT * FROM funding_checkpoints WHERE budget_id=?',
    budgetId,
  );
  if (!row) return undefined;
  if (
    row.source_collection !==
    connection.recordCollection('userOperationExecutions')
  )
    throw new WalletProviderError('wallet_authorization_denied');
  return {
    token: String(row.token),
    epoch: String(row.epoch),
    blockNumber: String(row.block_number),
    blockHash: String(row.block_hash),
    invalid: row.invalid === 1,
  };
}
export function assertFundingEpoch(
  connection: StorageConnection,
  budgetId: string,
  snapshot: FundingSnapshot,
) {
  const current = checkpoint(connection, budgetId);
  if (
    current
      ? current.invalid ||
        snapshot.fundingEpoch !== current.epoch ||
        !hash(snapshot.blockHash)
      : snapshot.fundingEpoch !== undefined
  )
    throw new WalletProviderError('wallet_authorization_denied');
}
export function sqliteFundingLedger(connection: StorageConnection) {
  const executionCollection = connection.recordCollection(
    'userOperationExecutions',
  );
  const loadInclusion = (
    id: string,
    termsHash: string,
  ): FundingInclusion | undefined => {
    const row = connection.get(
      'SELECT record FROM onboarding_records WHERE collection=? AND id=?',
      executionCollection,
      id,
    );
    if (!row) return undefined;
    const execution = JSON.parse(String(row.record)) as UserOperationExecution;
    const receipt = execution.observation?.receipt;
    if (
      !['included', 'safe'].includes(execution.observation?.state) ||
      !receipt ||
      !hash(receipt.blockHash) ||
      !hash(receipt.transactionHash) ||
      !hash(execution.userOperationHash)
    )
      return undefined;
    fundingBlock(receipt.blockNumber);
    return {
      operationId: id,
      termsHash,
      operationHash: execution.userOperationHash,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      transactionHash: receipt.transactionHash,
    };
  };
  return {
    checkpoint(budgetId: string) {
      return connection.transaction(
        () => checkpoint(connection, budgetId),
        true,
      );
    },
    candidates(budgetId: string, blockNumber: string) {
      return connection.transaction(
        () =>
          fundingCandidateRows(connection, budgetId, blockNumber).flatMap(
            (row) => {
              const sponsor = JSON.parse(
                String(row.record),
              ) as SponsorshipAdmission;
              if (
                sponsor.signatureCollection?.expiry ||
                sponsor.id !== row.id ||
                sponsor.gasBudgetId !== budgetId ||
                typeof sponsor.id !== 'string' ||
                typeof sponsor.termsHash !== 'string' ||
                !/^[0-9a-f]{64}$/.test(sponsor.termsHash)
              )
                return [];
              const inclusion = loadInclusion(sponsor.id, sponsor.termsHash);
              return inclusion &&
                fundingBlock(inclusion.blockNumber) <= fundingBlock(blockNumber)
                ? [inclusion]
                : [];
            },
          ),
        true,
      );
    },
    invalidate(budgetId: string, expectedToken: string) {
      return connection.transaction(
        () =>
          connection.run(
            'UPDATE funding_checkpoints SET invalid=1,token=?,epoch=? WHERE budget_id=? AND token=? AND source_collection=?',
            nonce(),
            nonce(),
            budgetId,
            expectedToken,
            executionCollection,
          ).changes === 1,
      );
    },
    commit(
      budgetId: string,
      expectedToken: string | undefined,
      snapshot: FundingSnapshot,
      inclusions: readonly FundingInclusion[],
    ): FundingSnapshot | undefined {
      return connection.transaction(() => {
        const current = checkpoint(connection, budgetId);
        if (current?.token !== expectedToken) return undefined;
        if (!hash(snapshot.blockHash))
          throw new WalletProviderError('wallet_authorization_denied');
        fundingBlock(snapshot.blockNumber);
        const epoch = current?.epoch ?? nonce();
        if (
          !current ||
          current.invalid ||
          current.blockNumber !== snapshot.blockNumber ||
          current.blockHash !== snapshot.blockHash
        )
          connection.run(
            `INSERT INTO funding_checkpoints(budget_id,source_collection,token,epoch,block_number,block_hash,invalid) VALUES(?,?,?,?,?,?,0)
          ON CONFLICT(budget_id) DO UPDATE SET token=excluded.token,epoch=excluded.epoch,block_number=excluded.block_number,block_hash=excluded.block_hash,invalid=0`,
            budgetId,
            executionCollection,
            nonce(),
            epoch,
            snapshot.blockNumber,
            snapshot.blockHash,
          );
        for (const inclusion of inclusions) {
          const source = connection.get(
            'SELECT record FROM onboarding_records WHERE collection=? AND id=?',
            connection.recordCollection('sponsorships'),
            inclusion.operationId,
          );
          if (!source) continue;
          const sponsor = JSON.parse(
            String(source.record),
          ) as SponsorshipAdmission;
          if (
            sponsor.id !== inclusion.operationId ||
            sponsor.gasBudgetId !== budgetId ||
            sponsor.termsHash !== inclusion.termsHash ||
            sponsor.signatureCollection?.expiry
          )
            continue;
          const retained = loadInclusion(
            inclusion.operationId,
            sponsor.termsHash,
          );
          if (
            !retained ||
            Object.entries(inclusion).some(
              ([key, value]) =>
                retained[key as keyof FundingInclusion] !== value,
            )
          )
            continue;
          if (
            fundingBlock(inclusion.blockNumber) >
            fundingBlock(snapshot.blockNumber)
          )
            continue;
          connection.run(
            `INSERT INTO funding_inclusions(source_collection,operation_id,budget_id,epoch,terms_hash,operation_hash,block_number,block_hash,transaction_hash) VALUES(?,?,?,?,?,?,?,?,?)
            ON CONFLICT(source_collection,operation_id) DO UPDATE SET budget_id=excluded.budget_id,epoch=excluded.epoch,terms_hash=excluded.terms_hash,operation_hash=excluded.operation_hash,block_number=excluded.block_number,block_hash=excluded.block_hash,transaction_hash=excluded.transaction_hash`,
            executionCollection,
            inclusion.operationId,
            budgetId,
            epoch,
            inclusion.termsHash,
            inclusion.operationHash,
            inclusion.blockNumber,
            inclusion.blockHash,
            inclusion.transactionHash,
          );
        }
        return { ...snapshot, fundingEpoch: epoch };
      });
    },
  };
}
