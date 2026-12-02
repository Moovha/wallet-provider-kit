import { releaseUnsignedSponsorship } from './unsigned-sponsorship.js';
import { fundingCandidateRows } from './funding-candidates.js';
import { assertFundingEpoch } from './funding-ledger.js';
import {
  pendingFunding,
  requiredPendingFunding,
  type FundingReservation,
} from '../sponsorship/funding.js';
import { decodeSponsorshipRecord } from './sponsorship-record.js';
import { restoreSettledEvidence } from './settled-evidence.js';
import type { UserOperationExecution } from '../sponsorship/execution-types.js';
import type { StorageConnection } from './connection.js';

function fundingRecords(
  connection: StorageConnection,
  budgetId: string,
  blockNumber: string,
  excludeId?: string,
) {
  connection.requireTransaction();
  return fundingCandidateRows(connection, budgetId, blockNumber).flatMap(
    (row) => {
      const record = decodeSponsorshipRecord(
        connection,
        restoreSettledEvidence(
          connection,
          connection.recordCollection('sponsorships'),
          String(row.id),
          String(row.record),
        ),
      );
      const bound = record.id === row.id && record.gasBudgetId === budgetId;
      if (bound && record.id === excludeId) return [];
      // A malformed record cannot borrow another operation's settlement or exclusion identity.
      if (!bound)
        return [{ costWei: record.maximumCostWei, observation: undefined }];
      if (releaseUnsignedSponsorship(connection, record)) return [];
      const execution = connection.get(
        'SELECT record FROM onboarding_records WHERE collection=? AND id=?',
        connection.recordCollection('userOperationExecutions'),
        record.id,
      );
      return [
        {
          costWei: record.maximumCostWei,
          observation: record.signatureCollection?.expiry
            ? {
                state: 'expired' as const,
                expiry: record.signatureCollection.expiry,
                observedAt: new Date().toISOString(),
                scanNextBlock: (
                  BigInt(record.signatureCollection.expiry.finalizedBlock) + 1n
                ).toString(),
              }
            : execution
              ? (JSON.parse(String(execution.record)) as UserOperationExecution)
                  .observation
              : undefined,
        },
      ];
    },
  );
}

/** Read-only refill target; the final reservation still checks the fresh chain balance. */
export function requiredFundingCapacity(
  connection: StorageConnection,
  budgetId: string,
  funding: FundingReservation,
  additionalCost: string,
  excludeId: string,
) {
  assertFundingEpoch(connection, budgetId, funding);
  return requiredPendingFunding(
    fundingRecords(connection, budgetId, funding.blockNumber, excludeId),
    funding,
    additionalCost,
  );
}

/** The enclosing authority transaction serializes funding admission with the durable reservation. */
export function assertFundingCapacity(
  connection: StorageConnection,
  budgetId: string,
  funding: FundingReservation,
  additionalCost?: string,
) {
  assertFundingEpoch(connection, budgetId, funding);
  return pendingFunding(
    fundingRecords(connection, budgetId, funding.blockNumber),
    funding,
    additionalCost,
  );
}
