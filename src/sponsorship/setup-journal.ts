import type { WalletAttemptRequest } from '../domain/attempt-journal.js';
import { canonicalHash } from '../domain/canonical.js';
import { WalletProviderError } from '../domain/signing.js';
import { getRecord, putRecord } from '../onboarding/records.js';
import type { ProviderState } from '../onboarding/types.js';
import type { ApplicationCredential } from '../runtime-configuration/credentials.js';
import type { RuntimeConfigurationState } from '../runtime-configuration/service.js';

export interface SetupTransaction {
  id: string;
  request: WalletAttemptRequest;
  feeReserveWei: string;
  unsigned: ApplicationCredential;
  purpose: string;
  requestHash: string;
  nonce: number;
  hash?: string;
  raw?: ApplicationCredential;
  maximumCostWei: string;
  included?: boolean;
  settled?: boolean;
  submitted?: boolean;
  /** A consumed funding-account nonce with reverted application settlement, not a successful customer order. */
  reverted?: boolean;
}

/** Move retained setup attempts without changing their order or dispatch identity. */
export function prepareSafeWalletSetupJournals(
  state: ProviderState,
  registry: RuntimeConfigurationState,
): void {
  for (const [applicationId, infrastructure] of Object.entries(
    registry.safeWalletInfrastructure ?? {},
  )) {
    const legacy = infrastructure.transactions;
    if (legacy === undefined) continue;
    const existing = getRecord(state, 'safeWalletSetupJournals', applicationId);
    if (
      infrastructure.applicationId !== applicationId ||
      !Array.isArray(legacy) ||
      (existing &&
        canonicalHash(existing.transactions) !== canonicalHash(legacy))
    )
      throw new WalletProviderError('wallet_provider_configuration');
    if (!existing)
      putRecord(state, 'safeWalletSetupJournals', applicationId, {
        transactions: legacy,
      });
    delete infrastructure.transactions;
  }
}
