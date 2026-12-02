import { afterEach, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageConnection } from '../src/storage/connection.js';
import { sqliteOnboardingStore } from '../src/storage/onboarding.js';
import { RecordIndexes } from '../src/storage/record-index.js';
import { requiredFundingCapacity } from '../src/storage/funding.js';
import { bindExecutionMechanism } from '../src/storage/execution-binding.js';
import type { FinancialApproval } from '../src/storage/types.js';
import { fingerprint } from '../src/onboarding/policy.js';
import type { SponsorshipAdmission } from '../src/sponsorship/admission.js';
import { sqliteSponsorshipStore } from '../src/storage/sponsorship.js';
import {
  maximumBatchSequence,
  batchLaneWork,
  getRecord,
  putRecord,
  removeRecord,
} from '../src/onboarding/records.js';
const directories: string[] = [];
const connections: { close(): void }[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const connection of connections.splice(0)) connection.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'wpk-execution-index-'));
  directories.push(directory);
  const connection = new StorageConnection({ directory, initialize: true });
  connections.push(connection);
  const raw = new DatabaseSync(join(directory, 'provider.sqlite'));
  connections.push(raw);
  const insert = raw.prepare(
    'INSERT INTO onboarding_records VALUES(?,?,?) ON CONFLICT(collection,id) DO UPDATE SET record=excluded.record',
  );
  const write = (collection: string, id: string, record: unknown) =>
    insert.run(collection, id, JSON.stringify(record));
  const required = (height = '0x20', exclude?: string) =>
    connection.transaction(() =>
      requiredFundingCapacity(
        connection,
        'budget',
        {
          balanceWei: '1000',
          blockNumber: height,
          checkedAt: new Date().toISOString(),
          maximumPendingWei: '1000',
          maximumPendingOperations: 16,
          accountingOnly: false,
        },
        '1',
        exclude ?? 'new',
      ),
    );
  return {
    connection,
    raw,
    write,
    required,
    store: sqliteOnboardingStore(connection),
  };
}
it('seeks admitted approvals for the exact operation and retains legacy mechanism conflicts', () => {
  const f = fixture();
  const approval = {
    caller: { issuer: 'issuer', subject: 'subject', clientId: 'application' },
    ownerSubject: 'owner',
    account: { accountId: 'wallet' },
    action: {
      operation_id: '00000000-0000-4000-8000-000000000001',
      payload: { primaryType: 'SafeOp' },
    },
  } as FinancialApproval;
  const retained = structuredClone(approval);
  retained.action.payload.primaryType = 'SafeMessage';
  const insertApproval = f.raw.prepare(
    "INSERT INTO approvals VALUES(?,'wallet','sign_typed_data','fingerprint',?,1)",
  );
  const insertAdmission = f.raw.prepare(
    "INSERT INTO admissions VALUES('legacy','provider',?,?,'hash','{}',?,NULL,'budget','1')",
  );
  f.raw.exec(
    "BEGIN IMMEDIATE; INSERT INTO budgets VALUES('budget','1000','0')",
  );
  for (let index = 0; index < 1000; index++) {
    const id = `history-${index}`;
    const previous = structuredClone(retained);
    previous.action.operation_id = `00000000-0000-4000-8000-${String(index + 2).padStart(12, '0')}`;
    insertApproval.run(id, JSON.stringify(previous));
    insertAdmission.run(id, id, id);
  }
  insertApproval.run('exposed', JSON.stringify(retained));
  insertAdmission.run('exposed', 'exposed', 'exposed');
  f.raw.exec('COMMIT');

  const bind = (input: FinancialApproval) =>
    f.connection.transaction(() =>
      bindExecutionMechanism(f.connection, input, 'safe-4337-v07'),
    );
  const reads = vi.spyOn(f.connection, 'all');
  expect(() => bind(approval)).toThrow('wallet_attempt_conflict');
  const [query, ...parameters] = reads.mock.calls.find(([sql]) =>
    sql.includes('FROM approvals p'),
  )!;
  expect(
    f.connection
      .all('EXPLAIN QUERY PLAN ' + query, ...parameters)
      .map((row) => row.detail),
  ).toContain(
    'SEARCH p USING INDEX approvals_operation (account_id=? AND <expr>=?)',
  );

  const otherCaller = {
    ...approval,
    caller: { ...approval.caller, clientId: 'different-application' },
  };
  insertApproval.run(
    'unadmitted',
    JSON.stringify({ ...otherCaller, action: retained.action }),
  );
  expect(() => bind(otherCaller)).not.toThrow();
  const otherOperation = structuredClone(approval);
  otherOperation.action.operation_id = '00000000-0000-4000-8000-000000001002';
  expect(() => bind(otherOperation)).not.toThrow();
});

it('keeps the exact approval available when a sponsorship stores only its reference', async () => {
  const f = fixture();
  const id = '00000000-0000-4000-8000-000000000001';
  const source: FinancialApproval = {
    ownerSubject: 'owner',
    caller: { issuer: 'issuer', subject: 'subject', clientId: 'application' },
    grantId: 'grant',
    consentReference: 'consent',
    policyRevision: 'policy',
    budgetId: 'budget',
    units: '1',
    account: { accountId: 'wallet', address: '0x' + '1'.repeat(40) },
    action: {
      action_id: id,
      operation_id: id,
      plan_revision: '1',
      plan_hash: '0x' + '1'.repeat(64),
      binding_revision: '1',
      capability_revision: '1',
      profile: 'safe_owner_v1',
      profile_revision: '1',
      chain_id: '84532',
      chain_account_id: 'fixture',
      payload_hash: '0x' + 'a'.repeat(64),
      dependencies: [],
      expires_at: '2030-01-01T00:00:00.000Z',
      status: 'ready',
      kind: 'sign_typed_data',
      payload: {
        primaryType: 'SafeOp',
        domain: {},
        types: {},
        message: { callData: '0x' + 'ab'.repeat(512) },
      },
    },
  };
  const signingActionId = '00000000-0000-4000-8000-000000000002';
  const signing = {
    ...source,
    action: {
      ...source.action,
      action_id: signingActionId,
      payload_hash: '0x' + 'b'.repeat(64),
    },
  };
  const record = {
    id,
    source,
    signingActionId,
    signatureCollection: { action: signing.action },
    phases: {},
    validAfter: '1',
  } as SponsorshipAdmission;
  f.raw
    .prepare("INSERT INTO approvals VALUES(?,'wallet','sign_typed_data',?,?,0)")
    .run(id, fingerprint(source), JSON.stringify(source));
  f.write('sponsorships', id, record);
  const sponsorship = sqliteSponsorshipStore(f.connection);
  expect(sponsorship.load(id)).toEqual(record);
  expect(
    f.connection.transaction(() => sponsorship.claim(id, 'stub', 'request')),
  ).toMatchObject({ state: 'dispatch' });
  const stored = () =>
    JSON.parse(
      String(
        f.raw
          .prepare(
            "SELECT record FROM onboarding_records WHERE collection='sponsorships' AND id=?",
          )
          .get(id)?.record,
      ),
    );
  expect(stored().source).toEqual({
    approvalFingerprint: fingerprint(source),
    action: { action_id: id, payload_hash: source.action.payload_hash },
  });
  expect(sponsorship.load(id)?.source).toEqual(source);
  expect(stored().signatureCollection.action).toEqual(signing.action);
  f.raw
    .prepare("INSERT INTO approvals VALUES(?,'wallet','sign_typed_data',?,?,1)")
    .run(signingActionId, fingerprint(signing), JSON.stringify(signing));

  f.raw.prepare('UPDATE approvals SET revoked=1 WHERE id=?').run(id);
  expect(
    await f.store.read!(
      (state) => getRecord(state, 'sponsorships', id)?.source,
    ),
  ).toEqual(source);
  await f.store.transaction((state) => {
    getRecord(state, 'sponsorships', id)!.validAfter = '2';
  });
  expect(stored()).toMatchObject({
    validAfter: '2',
    source: { approvalFingerprint: fingerprint(source) },
    signatureCollection: {
      action: { approvalFingerprint: fingerprint(signing) },
    },
  });
  expect(sponsorship.load(id)?.signatureCollection?.action).toEqual(
    signing.action,
  );
  expect(sponsorship.load(id)?.source).toEqual(source);

  f.raw
    .prepare('UPDATE approvals SET record=? WHERE id=?')
    .run(JSON.stringify({ ...source, ownerSubject: 'changed' }), id);
  expect(() => sponsorship.load(id)).toThrow('wallet_attempt_unavailable');
  await expect(
    f.store.read!((state) => getRecord(state, 'sponsorships', id)),
  ).rejects.toThrow('wallet_attempt_unavailable');
});

it('shares identical sponsorship policy snapshots and verifies them on every read', async () => {
  const f = fixture();
  const basePolicy = { accounts: [{ accountId: 'offline-wallet' }] };
  const runtimePolicy = {
    application_id: 'offline-application',
    revision: '1',
  };
  const ids = [
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
  ];
  const sponsorships = ids.map(
    (id) =>
      ({
        id,
        source: { action: { action_id: id } },
        preparation: { basePolicy, runtimePolicy },
      }) as SponsorshipAdmission,
  );
  await f.store.transaction((state) => {
    for (const record of sponsorships)
      putRecord(state, 'sponsorships', record.id, record);
  });
  const snapshotCount = () =>
    f.raw
      .prepare('SELECT count(*) AS total FROM sponsorship_policy_snapshots')
      .get()?.total;
  expect(snapshotCount()).toBe(2);
  const stored = f.raw
    .prepare(
      "SELECT json_extract(record,'$.preparation.basePolicy.policySnapshotFingerprint') AS base, json_extract(record,'$.preparation.runtimePolicy.policySnapshotFingerprint') AS runtime FROM onboarding_records WHERE collection='sponsorships'",
    )
    .all();
  expect(stored).toEqual(
    ids.map(() => ({
      base: fingerprint(basePolicy),
      runtime: fingerprint(runtimePolicy),
    })),
  );
  const sponsorship = sqliteSponsorshipStore(f.connection);
  expect(ids.map(sponsorship.load)).toEqual(sponsorships);

  await f.store.transaction((state) => {
    getRecord(state, 'sponsorships', ids[1])!.preparation.basePolicy = {
      ...getRecord(state, 'sponsorships', ids[1])!.preparation.basePolicy,
      accounts: [],
    };
  });
  expect(snapshotCount()).toBe(3);
  expect(sponsorship.load(ids[0])?.preparation.basePolicy).toEqual(basePolicy);
  expect(sponsorship.load(ids[1])?.preparation.basePolicy.accounts).toEqual([]);

  f.raw
    .prepare(
      "UPDATE sponsorship_policy_snapshots SET record='{}' WHERE fingerprint=?",
    )
    .run(fingerprint(runtimePolicy));
  expect(() => sponsorship.load(ids[0])).toThrow('wallet_attempt_unavailable');
  await expect(
    f.store.read!((state) => getRecord(state, 'sponsorships', ids[1])),
  ).rejects.toThrow('wallet_attempt_unavailable');
});

it('prunes verified settled rows without losing evidence or changing their lookup keys', async () => {
  const f = fixture();
  const operationId = '00000000-0000-4000-8000-000000000001';
  const evidence = '0x' + '1234567890'.repeat(512);
  const approval = {
    action: { action_id: operationId, payload_hash: evidence },
  };
  const intent = { account: { address: 'sender' }, nonce: '7', evidence };
  const source = { approval, intent, status: 'authorized' };
  const sponsorship = {
    id: operationId,
    source: approval,
    gasBudgetId: 'budget',
    preparation: { evidence },
    phases: {},
    maximumCostWei: '1',
  };
  const plan = {
    operationId,
    intent,
    operation: { callData: evidence },
    userOperationHash: '0x' + 'a'.repeat(64),
    dispatch: { state: 'accepted' },
    observation: {
      state: 'included',
      receipt: { blockNumber: '0x1' },
      receiptEvidence: 'b'.repeat(64),
    },
  };
  const batch = {
    id: 'batch',
    operationId,
    metadata: { id: 'public', sender: 'sender' },
    input: { account_id: 'wallet', evidence },
    sequence: 7,
    configurationHash: 'config',
    stage: 'included',
  };
  f.write('supportedActions', operationId, source);
  f.write('sponsorships', operationId, sponsorship);
  f.write('userOperationExecutions', operationId, plan);
  f.write('userOperationBatches', batch.id, batch);
  const count = () =>
    f.raw.prepare('SELECT count(*) AS n FROM settled_operation_evidence').get()!
      .n;
  const setStage = (stage: 'included' | 'complete') =>
    f.store.transaction((state) => {
      getRecord(state, 'userOperationBatches', batch.id)!.stage = stage;
    });
  await setStage('complete');
  expect(count()).toBe(0);

  await setStage('included');
  plan.observation.state = 'finalized';
  f.write('userOperationExecutions', operationId, plan);
  const indexes = () =>
    f.raw
      .prepare(
        "SELECT collection,field,value,id FROM onboarding_lookup WHERE field IN ('$actionNonce','$fundingBudget','$batchReplay','input.account_id') ORDER BY collection,field,value,id",
      )
      .all();
  const before = indexes();
  await setStage('complete');
  expect(count()).toBe(4);
  expect(indexes()).toEqual(before);
  expect(
    await f.store.read!((state) => [
      getRecord(state, 'supportedActions', operationId),
      getRecord(state, 'sponsorships', operationId),
      getRecord(state, 'userOperationExecutions', operationId),
      getRecord(state, 'userOperationBatches', batch.id),
    ]),
  ).toEqual([source, sponsorship, plan, { ...batch, stage: 'complete' }]);
  expect(sqliteSponsorshipStore(f.connection).load(operationId)).toEqual(
    sponsorship,
  );

  await f.store.transaction((state) => {
    const saved = getRecord(state, 'userOperationExecutions', operationId)!;
    saved.observation.state = 'reorged';
  });
  expect(
    await f.store.read!((state) =>
      getRecord(state, 'userOperationExecutions', operationId),
    ),
  ).toEqual({
    ...plan,
    observation: { ...plan.observation, state: 'reorged' },
  });

  await f.store.transaction((state) =>
    removeRecord(state, 'userOperationBatches', batch.id),
  );
  expect(count()).toBe(3);
  f.raw
    .prepare(
      "UPDATE settled_operation_evidence SET record=x'00' WHERE collection='userOperationExecutions' AND id=?",
    )
    .run(operationId);
  await expect(
    f.store.read!((state) =>
      getRecord(state, 'userOperationExecutions', operationId),
    ),
  ).rejects.toThrow('wallet_attempt_unavailable');
});

it('seeks outstanding funding and the lane tail without hydrating completed history', async () => {
  const f = fixture();
  const sender = '0x' + '1'.repeat(40);
  f.raw.exec('BEGIN IMMEDIATE');
  for (let i = 0; i < 5000; i++) {
    f.write('sponsorships', 'history-' + i, {
      id: 'history-' + i,
      gasBudgetId: 'budget',
      maximumCostWei: '1',
    });
    f.write('userOperationExecutions', 'history-' + i, {
      observation: { state: 'finalized', receipt: { blockNumber: '0x10' } },
    });
    f.write('userOperationBatches', 'history-' + i, {
      sequence: i + 1,
      stage: 'complete',
      configurationHash: 'configuration',
      metadata: { sender, id: 'history-' + i },
      input: { account_id: 'wallet' },
    });
  }
  for (const [id, state, height] of [
    ['unknown', 'pending', '0x10'],
    ['included', 'included', '0x10'],
    ['future-hex', 'finalized', '0x21'],
    ['future-decimal', 'finalized', '33'],
  ]) {
    f.write('sponsorships', id, {
      id,
      gasBudgetId: 'budget',
      maximumCostWei: '1',
    });
    f.write('userOperationExecutions', id, {
      observation: { state, receipt: { blockNumber: height } },
    });
  }
  f.raw.exec('COMMIT');
  let rows = 0;
  const plans: string[] = [];
  const all = f.connection.all.bind(f.connection);
  vi.spyOn(f.connection, 'all').mockImplementation((sql, ...args) => {
    const result = all(sql, ...args);
    rows += result.length;
    if (sql.includes('UNION ALL SELECT id FROM onboarding_lookup'))
      plans.push(
        ...all('EXPLAIN QUERY PLAN ' + sql, ...args).map((row) =>
          String(row.detail),
        ),
      );
    return result;
  });
  expect(f.required()).toBe(5n);
  expect(f.required('0x30')).toBe(3n);
  expect(f.required('0x20', 'included')).toBe(4n);
  expect(rows).toBeLessThan(30);
  expect(
    plans.filter((plan) =>
      plan.includes('SEARCH onboarding_lookup USING PRIMARY KEY'),
    ).length,
  ).toBe(9);
  expect(plans.some((plan) => plan.includes('SCAN onboarding_records'))).toBe(
    false,
  );
  rows = 0;
  expect(
    await f.store.transaction((s) => maximumBatchSequence(s, sender)),
  ).toBe(5000);
  expect(rows).toBeLessThan(10);
  expect(
    await f.store.transaction((s) => {
      removeRecord(s, 'userOperationBatches', 'history-4999');
      expect(maximumBatchSequence(s, sender)).toBe(4999);
      putRecord(s, 'userOperationBatches', 'new', {
        sequence: 5001,
        metadata: { sender },
        stage: 'queued',
      } as never);
      return maximumBatchSequence(s, sender);
    }),
  ).toBe(5001);
  expect(
    new RecordIndexes(f.connection).ids(
      'userOperationBatches',
      '$activeBatchConfiguration',
      'configuration',
    ),
  ).toEqual([]);
}, 30000);
it.each(['OFF', 'ON'])(
  'updates funding and expiry candidates through another connection with recursive triggers %s',
  (recursive) => {
    const f = fixture();
    f.raw.exec(`PRAGMA recursive_triggers=${recursive}`);
    const indexes = new RecordIndexes(f.connection);
    const candidates = () =>
      indexes.ids('userOperationBatches', '$settlementBatchAccount', 'wallet');
    f.write('sponsorships', 'op', {
      id: 'op',
      gasBudgetId: 'budget',
      maximumCostWei: '1',
    });
    expect(f.required()).toBe(2n);
    f.write('userOperationExecutions', 'op', {
      observation: { state: 'finalized', receipt: { blockNumber: '0x10' } },
    });
    expect(f.required()).toBe(1n);
    f.write('userOperationExecutions', 'op', {
      observation: { state: 'included', receipt: { blockNumber: '0x10' } },
    });
    expect(f.required()).toBe(2n);
    f.raw
      .prepare('DELETE FROM onboarding_records WHERE collection=? AND id=?')
      .run('userOperationExecutions', 'op');
    expect(f.required()).toBe(2n);
    f.write('userOperationBatches', 'batch', {
      operationId: 'op',
      stage: 'expired',
      input: { account_id: 'wallet' },
    });
    expect(candidates()).toEqual([]);
    f.write('userOperationExecutions', 'op', {
      observation: { state: 'expired', expiry: { finalizedBlock: '16' } },
    });
    expect(candidates()).toEqual(['batch']);
    f.write('supportedActions', 'op', { nonceReleased: true });
    expect(candidates()).toEqual([]);
    f.write('supportedActions', 'op', { nonceReleased: false });
    expect(candidates()).toEqual(['batch']);
    f.raw.exec(
      "DELETE FROM onboarding_records WHERE collection='userOperationExecutions'",
    );
    expect(candidates()).toEqual([]);
    f.write('sponsorships', 'op', {
      id: 'op',
      gasBudgetId: 'budget',
      maximumCostWei: '1',
      signatureCollection: { expiry: { finalizedBlock: '16' } },
    });
    expect(f.required()).toBe(1n);
    f.write('sponsorships', 'op', {
      id: 'op',
      gasBudgetId: 'budget',
      maximumCostWei: '1',
      signatureCollection: { expiry: { finalizedBlock: '33' } },
    });
    expect(f.required()).toBe(2n);
    f.raw.exec('BEGIN IMMEDIATE');
    f.write('sponsorships', 'op', {
      id: 'op',
      gasBudgetId: 'budget',
      maximumCostWei: '1',
      signatureCollection: { expiry: { finalizedBlock: '16' } },
    });
    f.raw.exec('ROLLBACK');
    expect(f.required()).toBe(2n);
  },
);
it('compares large decimal and hexadecimal evidence without integer truncation and keeps networks isolated', async () => {
  const f = fixture();
  const height = 2n ** 200n;
  for (const [i, block] of [
    (height - 1n).toString(),
    height.toString(),
    (height + 1n).toString(),
    '0x' + (height + 1n).toString(16),
    'bad',
  ].entries()) {
    f.write('sponsorships', 'op-' + i, {
      id: 'op-' + i,
      gasBudgetId: 'budget',
      maximumCostWei: '1',
    });
    f.write('userOperationExecutions', 'op-' + i, {
      observation: { state: 'finalized', receipt: { blockNumber: block } },
    });
  }
  expect(() => f.required(height.toString())).toThrow(
    'wallet_authorization_denied',
  );
  f.raw
    .prepare('DELETE FROM onboarding_records WHERE collection=? AND id=?')
    .run('sponsorships', 'op-4');
  expect(f.required(height.toString())).toBe(3n);
  f.write('ethereum:sponsorships', 'op-0', {
    id: 'op-0',
    gasBudgetId: 'budget',
    maximumCostWei: '10000',
  });
  f.write('ethereum:userOperationExecutions', 'op-0', {
    observation: { state: 'finalized', receipt: { blockNumber: '0x1' } },
  });
  expect(f.required(height.toString())).toBe(3n);
  f.write('userOperationBatches', 'batch', {
    stage: 'included',
    configurationHash: 'configuration',
    input: { account_id: 'wallet' },
  });
  expect(
    await f.store.transaction(
      (s) => getRecord(s, 'userOperationBatches', 'batch').stage,
    ),
  ).toBe('included');
  f.raw.exec(
    "UPDATE onboarding_records SET collection='ethereum:userOperationExecutions' WHERE collection='userOperationExecutions' AND id='op-1'",
  );
  expect(f.required(height.toString())).toBe(4n);
});

it('does not omit malformed settlement evidence or a mismatched stored operation identity', () => {
  const f = fixture();
  for (const expiry of [[], 'invalid', { finalizedBlock: '0001' }]) {
    f.write('sponsorships', 'op', {
      id: 'op',
      gasBudgetId: 'budget',
      maximumCostWei: '1',
      signatureCollection: { expiry },
    });
    f.write('userOperationExecutions', 'op', {
      observation: { state: 'finalized', receipt: { blockNumber: '0x1' } },
    });
    expect(() => f.required()).toThrow();
  }
  f.write('sponsorships', 'op', {
    id: 'different',
    gasBudgetId: 'budget',
    maximumCostWei: '1',
  });
  expect(f.required()).toBe(2n);
  f.write('userOperationExecutions', 'different', {
    observation: { state: 'finalized', receipt: { blockNumber: '0x1' } },
  });
  expect(f.required()).toBe(2n);
  expect(f.required('0x20', 'different')).toBe(2n);
  expect(f.required('0x20', 'op')).toBe(2n);
});

it('loads bounded lane heads and predecessors despite a deep durable backlog, preserving lane fairness', async () => {
  const f = fixture();
  const sender = '0x' + '1'.repeat(40),
    other = '0x' + '2'.repeat(40);
  f.raw.exec('BEGIN IMMEDIATE');
  f.write('userOperationBatches', 'included', {
    id: 'included',
    sequence: 0,
    stage: 'included',
    configurationHash: 'configuration',
    metadata: { sender },
  });
  for (let i = 1; i <= 5000; i++)
    f.write('userOperationBatches', 'pending-' + i, {
      id: 'pending-' + i,
      sequence: i,
      stage: i === 1 ? 'blocked' : 'queued',
      configurationHash: 'configuration',
      metadata: { sender },
    });
  f.write('userOperationBatches', 'other', {
    id: 'other',
    sequence: 1,
    stage: 'queued',
    configurationHash: 'configuration',
    metadata: { sender: other },
  });
  f.raw.exec('COMMIT');
  let rows = 0;
  const all = f.connection.all.bind(f.connection);
  vi.spyOn(f.connection, 'all').mockImplementation((sql, ...args) => {
    const result = all(sql, ...args);
    rows += result.length;
    return result;
  });
  const page = await f.store.read!((state) =>
    batchLaneWork(state, ['configuration'], undefined, 2),
  );
  expect(page.entries.map((entry) => entry.id)).toEqual([
    'included',
    'pending-1',
    'other',
  ]);
  expect(rows).toBeLessThan(20);
  const next = await f.store.read!((state) =>
    batchLaneWork(state, ['configuration'], sender, 1),
  );
  expect(next.entries.map((entry) => entry.id)).toEqual(['other']);
  f.write('userOperationBatches', 'pending-1', {
    id: 'pending-1',
    sequence: 1,
    stage: 'complete',
    configurationHash: 'configuration',
    metadata: { sender },
  });
  const updated = await f.store.read!((state) =>
    batchLaneWork(state, ['configuration'], undefined, 1),
  );
  expect(updated.entries.map((entry) => entry.id)).toEqual([
    'included',
    'pending-2',
  ]);
}, 30000);

it('excludes retired nonce history from active collision reads and restores uncertain records on update', () => {
  const f = fixture();
  const intent = { account: { address: '0x' + '1'.repeat(40) }, nonce: '0' };
  const key = JSON.stringify([intent.account.address, intent.nonce]);
  f.raw.exec('BEGIN IMMEDIATE');
  for (let i = 0; i < 5000; i++)
    f.write('supportedActions', 'retired-' + i, {
      intent,
      status: 'denied',
      nonceReleased: true,
    });
  f.write('supportedActions', 'active', { intent, status: 'authorized' });
  f.raw.exec('COMMIT');
  const indexes = new RecordIndexes(f.connection);
  expect(indexes.ids('supportedActions', '$actionNonce', key)).toEqual([
    'active',
  ]);
  f.write('supportedActions', 'retired-0', {
    intent,
    status: 'authorized',
    nonceReleased: true,
  });
  expect(indexes.ids('supportedActions', '$actionNonce', key)).toEqual([
    'active',
    'retired-0',
  ]);
});

it('uses an indexed approval lookup to prove owner-attempt absence without scanning journal history', () => {
  const f = fixture();
  const plan = f.raw
    .prepare(
      'EXPLAIN QUERY PLAN SELECT 1 FROM admissions WHERE approval_id IN (?,?) LIMIT 1',
    )
    .all('source', 'signing');
  expect(plan.map((row) => row.detail).join('\n')).toContain(
    'admissions_approval',
  );
  expect(plan.map((row) => row.detail).join('\n')).not.toContain(
    'SCAN admissions',
  );
});
