import { it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StorageConnection } from '../src/storage/connection.js';
import { sqliteOnboardingStore } from '../src/storage/onboarding.js';
import { appendAudit } from '../src/onboarding/records.js';

it('warns only after committed authority changes and omits private identifiers', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wpk-authority-audit-'));
  const connection = new StorageConnection({ directory, initialize: true });
  const store = sqliteOnboardingStore(connection);
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const event = {
    at: Date.now(),
    event: 'grant_authority_revoked',
    resource: 'private-grant-identifier',
    actor: 'private-operator-identifier',
    revision: '1',
    reason: 'explicit_withdrawal',
  };
  try {
    await expect(
      store.transaction((state) => {
        appendAudit(state, event);
        throw Error('rollback');
      }),
    ).rejects.toThrow('wallet_attempt_unavailable');
    expect(write).not.toHaveBeenCalled();
    expect(connection.all('select record from onboarding_audit')).toHaveLength(
      0,
    );
    await store.transaction((state) => appendAudit(state, event));
    expect(connection.all('select record from onboarding_audit')).toHaveLength(
      1,
    );
    expect(write).toHaveBeenCalledOnce();
    const message = String(write.mock.calls[0][0]);
    expect(JSON.parse(message)).toEqual({
      level: 'warn',
      event: 'provider_authority_changed',
      changes: { 'grant_authority_revoked:explicit_withdrawal': 1 },
    });
    expect(message).not.toContain('private-');
  } finally {
    write.mockRestore();
    connection.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
