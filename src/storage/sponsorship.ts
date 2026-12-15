import { releaseUnsignedSponsorship } from './unsigned-sponsorship.js';
import { assertFundingCapacity, requiredFundingCapacity } from './funding.js';
import { reserveAdditionalBudgets } from './budget-reservations.js';
import { randomUUID } from 'node:crypto';
import { WalletProviderError } from '../domain/signing.js';
import { fingerprint, uuid } from '../onboarding/policy.js';
import type { SponsorshipAdmission } from '../sponsorship/admission.js';
import type { PaymasterStubV07 } from '../sponsorship/paymaster.js';
import { bindExecutionMechanism } from './execution-binding.js';
import { StorageConnection, unavailable } from './connection.js';
import { loadApproval } from './financial.js';
import { units } from './journal.js';
import { restoreSettledEvidence } from './settled-evidence.js';
import {
  decodeSponsorshipRecord,
  encodeSponsorshipRecord,
} from './sponsorship-record.js';

export function sqliteSponsorshipStore(connection: StorageConnection) {
  const collection = connection.recordCollection('sponsorships');
  const load = (id: string): SponsorshipAdmission | null => {
    if (!uuid.test(id)) throw new WalletProviderError('wallet_provider_input');
    const row = connection.get(
      'SELECT record FROM onboarding_records WHERE collection=? AND id=?',
      collection,
      id,
    );
    return row
      ? decodeSponsorshipRecord(
          connection,
          restoreSettledEvidence(
            connection,
            collection,
            id,
            String(row.record),
          ),
        )
      : null;
  };
  const save = (record: SponsorshipAdmission) =>
    connection.run(
      'INSERT INTO onboarding_records(collection,id,record) VALUES(?,?,?) ON CONFLICT(collection,id) DO UPDATE SET record=excluded.record',
      collection,
      record.id,
      encodeSponsorshipRecord(connection, record),
    );
  function claimedPhase(id: string, stage: 'stub' | 'final', token: string) {
    const record = load(id) ?? unavailable(),
      phase = record.phases[stage];
    if (
      !phase ||
      phase.state !== 'dispatch' ||
      phase.token !== token ||
      phase.expiresAt <= Date.now()
    )
      unavailable();
    return { record, phase };
  }
  function reserveBudget(id: string, amount: string) {
    const budget = connection.get(
      'SELECT maximum,reserved FROM budgets WHERE id=?',
      id,
    );
    if (!budget) throw new WalletProviderError('wallet_authorization_denied');
    const reserved = units(String(budget.reserved)) + units(amount);
    if (reserved > units(String(budget.maximum)))
      throw new WalletProviderError('wallet_authorization_denied');
    connection.run(
      'UPDATE budgets SET reserved=? WHERE id=?',
      reserved.toString(),
      id,
    );
  }
  return {
    load,
    releaseUnsigned(id: string) {
      connection.requireTransaction();
      const record = load(id);
      return record ? releaseUnsignedSponsorship(connection, record) : false;
    },
    requiredFunding(
      id: string,
      budgetId: string,
      funding: import('../sponsorship/funding.js').FundingReservation,
      additionalCost: string,
    ) {
      const previous = load(id);
      if (
        previous &&
        (previous.gasBudgetId !== budgetId ||
          previous.maximumCostWei !== additionalCost)
      )
        unavailable();
      return requiredFundingCapacity(
        connection,
        budgetId,
        funding,
        additionalCost,
        id,
      );
    },
    assertFunding(
      id: string,
      snapshot: import('../sponsorship/funding.js').FundingSnapshot,
      currentCountPolicy?: { maximumPendingOperations?: number },
    ) {
      connection.requireTransaction();
      const record = load(id) ?? unavailable();
      if (!record.funding)
        throw new WalletProviderError('wallet_authorization_denied');
      assertFundingCapacity(connection, record.gasBudgetId, {
        ...record.funding,
        ...snapshot,
        blockHash: snapshot.blockHash,
        fundingEpoch: snapshot.fundingEpoch,
        ...(currentCountPolicy
          ? {
              maximumPendingOperations:
                currentCountPolicy.maximumPendingOperations,
            }
          : {}),
      });
    },
    /** Invoke synchronously inside SupportedActions.withAuthorizedCalls on this database. */
    reserve(
      input: Omit<
        SponsorshipAdmission,
        'phases' | 'signingActionId' | 'signatureCollection'
      >,
    ): SponsorshipAdmission {
      connection.requireTransaction();
      const proposed = structuredClone(input),
        previous = load(proposed.id);
      if (previous) {
        const {
          phases: _,
          signingActionId: __,
          signatureCollection: ___,
          ...terms
        } = previous;
        if (fingerprint(terms) !== fingerprint(proposed))
          throw new WalletProviderError('wallet_attempt_conflict');
        return previous;
      }
      if (
        proposed.source.action.kind !== 'sign_typed_data' ||
        proposed.source.action.operation_id !== proposed.id ||
        fingerprint(loadApproval(connection, proposed.id)) !==
          fingerprint(proposed.source)
      )
        throw new WalletProviderError('wallet_authorization_denied');
      if (proposed.funding) {
        assertFundingCapacity(
          connection,
          proposed.gasBudgetId,
          proposed.funding,
          proposed.maximumCostWei,
        );
        if (proposed.funding.accountingOnly) {
          const previous = connection.get(
            'SELECT reserved FROM budgets WHERE id=?',
            proposed.gasBudgetId,
          );
          const maximum =
            (previous ? units(String(previous.reserved)) : 0n) +
            units(proposed.maximumCostWei);
          connection.run(
            'INSERT INTO budgets(id,maximum) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET maximum=excluded.maximum',
            proposed.gasBudgetId,
            maximum.toString(),
          );
        }
      }
      bindExecutionMechanism(connection, proposed.source, 'safe-4337-v07');
      // Both counters and mechanism selection commit together, before any usable sponsorship.
      reserveBudget(proposed.source.budgetId, proposed.source.units);
      reserveAdditionalBudgets(connection, proposed.source);
      reserveBudget(proposed.gasBudgetId, proposed.maximumCostWei);
      const record = { ...proposed, signingActionId: randomUUID(), phases: {} };
      save(record);
      connection.audit('sponsorship_reserved', record.id);
      return record;
    },
    /** Fresh exact-action authority must enclose the claim in the same shared transaction. */
    claim(id: string, stage: 'stub' | 'final', requestHash: string) {
      connection.requireTransaction();
      const record = load(id) ?? unavailable(),
        previous = record.phases[stage];
      if (previous) {
        if (previous.requestHash !== requestHash)
          throw new WalletProviderError('wallet_attempt_conflict');
        if (previous.state === 'succeeded' && previous.result)
          return { state: 'succeeded' as const, result: previous.result };
        if (previous.state !== 'not_dispatched')
          throw new WalletProviderError(
            previous.state === 'dispatch' && previous.expiresAt > Date.now()
              ? 'wallet_attempt_pending'
              : 'wallet_attempt_unavailable',
            'unknown',
          );
      }
      const phase = {
        requestHash,
        token: randomUUID(),
        expiresAt: Date.now() + 30000,
        state: 'dispatch' as const,
      };
      record.phases[stage] = phase;
      save(record);
      connection.audit('paymaster_dispatched', id);
      return { state: 'dispatch' as const, token: phase.token };
    },
    assertDispatch(
      id: string,
      stage: 'stub' | 'final',
      token: string,
      requestHash: string,
    ) {
      connection.requireTransaction();
      const { phase } = claimedPhase(id, stage, token);
      if (phase.requestHash !== requestHash) unavailable();
      return true;
    },
    /** Release an active claim when the request was never sent or the local signer did not run. */
    releaseUndispatched(id: string, stage: 'stub' | 'final', token: string) {
      connection.transaction(() => {
        const { record, phase } = claimedPhase(id, stage, token);
        phase.state = 'not_dispatched';
        save(record);
        connection.audit('paymaster_not_dispatched', id);
      });
    },
    complete(
      id: string,
      stage: 'stub' | 'final',
      token: string,
      result: PaymasterStubV07 | null,
    ) {
      connection.transaction(() => {
        const { record, phase } = claimedPhase(id, stage, token);
        phase.state = result ? 'succeeded' : 'unknown';
        if (result) phase.result = structuredClone(result);
        save(record);
        connection.audit(
          result ? 'paymaster_succeeded' : 'paymaster_unknown',
          id,
        );
      });
    },
  };
}
