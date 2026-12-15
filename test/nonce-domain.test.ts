import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { fixture } from './helpers/safe-4337.js';
import { StorageConnection } from '../src/storage/connection.js';
import { compactSettledEvidence } from '../src/storage/settled-evidence.js';

const entryPoint09 = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';
const conflict = { code: 'wallet_attempt_conflict' };
const denied = { code: 'wallet_authorization_denied' };

async function publishedReservation() {
  const f = await fixture();
  const admitted = await f.service.requestCalls(
    f.context,
    f.input,
    f.operation,
  );
  await f.service.sponsor(f.context, admitted.operation_id);
  await f.service.prepareSignatureRequest(
    f.context,
    admitted.operation_id,
    '100',
  );
  return { f, id: admitted.operation_id };
}

it.each([
  { legacy: false, compact: false },
  { legacy: true, compact: false },
  { legacy: true, compact: true },
])(
  'admits a new EntryPoint nonce after restart while retaining history (legacy: $legacy, compact: $compact)',
  async ({ legacy, compact }) => {
    const { f, id } = await publishedReservation();
    if (legacy)
      await f.db.onboardingStore.transaction((state) => {
        delete state.supportedActions![id].executionDomain;
      });
    const retained = f.db.sponsorship.load(id)!;
    if (compact) {
      const connection = new StorageConnection({ directory: f.directory });
      try {
        connection.transaction(() => {
          const row = connection.get(
            "SELECT record FROM onboarding_records WHERE collection='sponsorships' AND id=?",
            id,
          )!;
          const summary = compactSettledEvidence(
            connection,
            'sponsorships',
            id,
            String(row.record),
          );
          expect(JSON.parse(summary).preparation).toBeNull();
          connection.run(
            "UPDATE onboarding_records SET record=? WHERE collection='sponsorships' AND id=?",
            summary,
            id,
          );
        });
      } finally {
        connection.close();
      }
    }
    f.config.acceptance.domain = {
      ...f.config.acceptance.domain,
      entryPointVersion: '0.9',
      entryPoint: entryPoint09,
    };
    f.config.acceptance.entryPoint.address = entryPoint09;
    await f.restart();
    const context = { ...f.context, idempotencyKey: randomUUID() };
    const next = await f.service.requestCalls(context, f.input, f.operation);
    expect(next.operation_id).not.toBe(id);
    expect(f.db.sponsorship.load(id)).toEqual(retained);
    expect(
      f.db.sponsorship.load(next.operation_id)!.preparation.domain,
    ).toEqual(f.config.acceptance.domain);
    await expect(
      f.service.requestCalls(
        { ...context, idempotencyKey: randomUUID() },
        f.input,
        f.operation,
      ),
    ).rejects.toMatchObject(conflict);
    await expect(
      f.service.requestCalls(f.context, f.input, f.operation),
    ).rejects.toMatchObject(conflict);
    await f.restart();
    expect(
      (await f.service.requestCalls(context, f.input, f.operation))
        .operation_id,
    ).toBe(next.operation_id);
    expect(f.db.sponsorship.load(id)).toEqual(retained);
    expect(f.state.signs).toBe(0);
    expect(f.state.posts).toBe(2);
  },
);

it('keeps published reservations exclusive on the same EntryPoint after restart', async () => {
  const { f, id } = await publishedReservation();
  await f.restart();
  await expect(
    f.service.requestCalls(
      { ...f.context, idempotencyKey: randomUUID() },
      f.input,
      f.operation,
    ),
  ).rejects.toMatchObject(conflict);
  expect(f.db.sponsorship.load(id)!.signatureCollection).toBeDefined();
  expect(f.state.signs).toBe(0);
  expect(f.state.posts).toBe(2);
});

it('retains conservative conflicts when a legacy reservation has no execution-domain evidence', async () => {
  const f = await fixture();
  const source = await f.source();
  f.config.acceptance.domain = {
    ...f.config.acceptance.domain,
    entryPointVersion: '0.9',
    entryPoint: entryPoint09,
  };
  f.config.acceptance.entryPoint.address = entryPoint09;
  await f.restart();
  await expect(
    f.service.requestCalls(
      { ...f.context, idempotencyKey: randomUUID() },
      f.input,
      f.operation,
    ),
  ).rejects.toMatchObject(conflict);
  expect(
    await f.db.onboardingStore.transaction(
      (state) => state.supportedActions![source.action_id].nonceReleased,
    ),
  ).not.toBe(true);
  expect(f.state.signs + f.state.posts).toBe(0);
});

it('persists unsigned execution domains without admitting an old reservation on the new EntryPoint', async () => {
  const f = await fixture();
  const oldDomain = structuredClone(f.config.acceptance.domain);
  const source = await f.actions.requestCalls(
    f.context,
    f.input,
    async () => '0',
    undefined,
    oldDomain,
  );
  f.config.acceptance.domain = {
    ...oldDomain,
    entryPointVersion: '0.9',
    entryPoint: entryPoint09,
  };
  f.config.acceptance.entryPoint.address = entryPoint09;
  await f.restart();
  await expect(
    f.service.admit(f.context, source.action_id, f.operation),
  ).rejects.toMatchObject(denied);
  const next = await f.service.requestCalls(
    { ...f.context, idempotencyKey: randomUUID() },
    f.input,
    f.operation,
  );
  expect(next.operation_id).not.toBe(source.action_id);
  expect(f.db.sponsorship.load(source.action_id)).toBeNull();
  expect(
    await f.db.onboardingStore.transaction(
      (state) => state.supportedActions![source.action_id].executionDomain,
    ),
  ).toEqual(oldDomain);
});

it('does not separate the same EntryPoint counter by address casing or hashing version', async () => {
  const { f } = await publishedReservation();
  f.config.acceptance.domain.entryPoint =
    f.config.acceptance.domain.entryPoint.toLowerCase();
  f.config.acceptance.domain.entryPointVersion = '0.9';
  await f.restart();
  await expect(
    f.service.requestCalls(
      { ...f.context, idempotencyKey: randomUUID() },
      f.input,
      f.operation,
    ),
  ).rejects.toMatchObject(conflict);
});

it('rejects contradictory persisted domain evidence without admitting a new action', async () => {
  const { f, id } = await publishedReservation();
  await f.db.onboardingStore.transaction((state) => {
    state.supportedActions![id].executionDomain!.entryPoint = entryPoint09;
  });
  await f.restart();
  await expect(
    f.service.requestCalls(
      { ...f.context, idempotencyKey: randomUUID() },
      f.input,
      f.operation,
    ),
  ).rejects.toMatchObject(denied);
  expect(f.state.signs).toBe(0);
  expect(f.state.posts).toBe(2);
});

it('rejects an execution domain on another network before reserving a nonce', async () => {
  const f = await fixture();
  await expect(
    f.actions.requestCalls(f.context, f.input, async () => '0', undefined, {
      ...f.config.acceptance.domain,
      chainId: '0x1',
    }),
  ).rejects.toMatchObject(denied);
  expect(f.state.signs + f.state.posts).toBe(0);
});
