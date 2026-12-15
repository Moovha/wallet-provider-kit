import { WalletProviderError } from '../domain/signing.js';
import type { StorageConnection } from './connection.js';

export function fundingBlock(value: string): bigint {
  if (
    typeof value !== 'string' ||
    !/^(0x[0-9a-fA-F]+|0|[1-9][0-9]*)$/.test(value)
  )
    throw new WalletProviderError('wallet_authorization_denied');
  return BigInt(value);
}
/** Indexed obligations not already reflected in the requested balance view. */
export function fundingCandidateRows(
  connection: StorageConnection,
  budgetId: string,
  blockNumber: string,
) {
  connection.requireTransaction();
  const height = fundingBlock(blockNumber),
    prefix = JSON.stringify(budgetId) + ':';
  const magnitude = (kind: 'd' | 'h', radix: number) => {
    const digits = height.toString(radix);
    return prefix + kind + String(digits.length).padStart(10, '0') + digits;
  };
  const collection = connection.recordCollection('sponsorships');
  return connection.all(
    `SELECT r.id,r.record FROM onboarding_records r JOIN (
    SELECT id FROM onboarding_lookup WHERE collection=? AND field='$fundingBudget' AND value=?
    UNION ALL SELECT id FROM onboarding_lookup WHERE collection=? AND field='$fundingBudget' AND value>? AND value<?
    UNION ALL SELECT id FROM onboarding_lookup WHERE collection=? AND field='$fundingBudget' AND value>? AND value<?
  ) candidates ON r.collection=? AND r.id=candidates.id`,
    collection,
    prefix + 'u',
    collection,
    magnitude('d', 10),
    prefix + 'e',
    collection,
    magnitude('h', 16),
    prefix + 'i',
    collection,
  );
}
