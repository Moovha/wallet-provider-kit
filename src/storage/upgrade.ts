import { DatabaseSync } from 'node:sqlite';
import { isAbsolute, join } from 'node:path';
import { WalletProviderError } from '../domain/signing.js';
import {
  applicationId,
  approvalsOperationIndex,
  schemaStatements,
  schemaVersion,
  schemaV3Statements,
  schemaV4Statements,
  schemaV5Statements,
  schemaV6Statements,
  schemaV8Statements,
  schemaV9Statements,
  settledEvidenceSchema,
  sponsorshipPolicySnapshots,
} from './schema.js';
import {
  fundingLedgerSchema,
  fundingCoverageTriggers,
} from './funding-ledger-schema.js';
import { schemaV2 } from './schema-v2.js';
import { lookupSchema, executionLookupTriggers } from './lookup-schema.js';
import { privatePath } from './private-path.js';
import { pruneRetainedSettledBatches } from './settled-evidence.js';

const normalize = (sql: string) =>
  sql.trim().replace(/;$/, '').replace(/\s+/g, ' ');
function verify(
  database: DatabaseSync,
  version: number,
  statements: readonly string[],
) {
  const actual = database
    .prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'")
    .all()
    .map((row) => normalize(String(row.sql)))
    .sort();
  if (
    database.prepare('PRAGMA application_id').get()!.application_id !==
      applicationId ||
    database.prepare('PRAGMA user_version').get()!.user_version !== version ||
    JSON.stringify(actual) !==
      JSON.stringify(statements.map(normalize).sort()) ||
    database.prepare('PRAGMA quick_check').get()!.quick_check !== 'ok' ||
    database.prepare('PRAGMA foreign_key_check').all().length
  )
    throw new Error();
}
/**
 * Offline, explicit upgrade from a supported legacy schema to the current schema.
 * Stop every writer and retain a verified recovery backup first.
 */
export function upgradeProviderDatabase(directory: string): {
  fromVersion: number;
  toVersion: number;
} {
  let database: DatabaseSync | undefined;
  try {
    if (!isAbsolute(directory) || !privatePath(directory, true))
      throw new Error();
    const path = join(directory, 'provider.sqlite');
    if (!privatePath(path, false)) throw new Error();
    for (const suffix of ['-wal', '-shm', '-journal'])
      privatePath(path + suffix, false);
    database = new DatabaseSync(path, {
      timeout: 2000,
      allowExtension: false,
      enableForeignKeyConstraints: true,
    });
    database.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
    database.exec('BEGIN IMMEDIATE');
    const fromVersion = Number(
      database.prepare('PRAGMA user_version').get()!.user_version,
    );
    if (fromVersion === schemaVersion)
      verify(database, schemaVersion, schemaStatements);
    else if (fromVersion === 9) verify(database, 9, schemaV9Statements);
    else if (fromVersion === 7 || fromVersion === 8)
      verify(database, fromVersion, schemaV8Statements);
    else if (fromVersion === 6) verify(database, 6, schemaV6Statements);
    else {
      if (fromVersion === 2) {
        verify(
          database,
          2,
          schemaV2
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean),
        );
      } else if ([3, 4, 5].includes(fromVersion)) {
        verify(
          database,
          fromVersion,
          fromVersion === 3
            ? schemaV3Statements
            : fromVersion === 4
              ? schemaV4Statements
              : schemaV5Statements,
        );
        if (fromVersion >= 4)
          database.exec(
            `DROP TRIGGER execution_lookup_insert; DROP TRIGGER execution_lookup_update; DROP TRIGGER execution_lookup_delete;`,
          );
        database.exec(`DROP TRIGGER onboarding_records_insert;
          DROP TRIGGER onboarding_records_update;
          DROP TRIGGER onboarding_records_delete;
          DROP TABLE onboarding_lookup;
          DROP TABLE onboarding_lookup_counts;
          DROP TABLE onboarding_collections;`);
      } else throw new Error();
      database.exec(
        [
          'CREATE INDEX admissions_approval ON admissions(approval_id)',
          ...(fromVersion < 5 ? fundingLedgerSchema : []),
          ...lookupSchema,
          ...executionLookupTriggers,
          ...(fromVersion < 5 ? fundingCoverageTriggers : []),
        ].join(';\n') + ';',
      );
      // Reindex retained rows in SQLite without materializing a collection in the host or changing record bytes.
      database.exec('UPDATE onboarding_records SET record=record');
    }
    if (fromVersion !== schemaVersion) {
      if (fromVersion < 7) database.exec(approvalsOperationIndex);
      if (fromVersion < 9) database.exec(sponsorshipPolicySnapshots);
      database.exec(settledEvidenceSchema.join(';\n') + ';');
      const opened = database;
      pruneRetainedSettledBatches({
        all: (sql, ...args) => opened.prepare(sql).all(...args),
        get: (sql, ...args) => opened.prepare(sql).get(...args),
        run: (sql, ...args) => opened.prepare(sql).run(...args),
      });
      database.exec(`PRAGMA user_version=${schemaVersion}`);
      verify(database, schemaVersion, schemaStatements);
    }
    database.exec('COMMIT');
    return { fromVersion, toVersion: schemaVersion };
  } catch {
    if (database?.isTransaction) {
      try {
        database.exec('ROLLBACK');
      } catch {
        /* Closing also discards an uncommitted upgrade. */
      }
    }
    throw new WalletProviderError('wallet_provider_configuration');
  } finally {
    database?.close();
  }
}
