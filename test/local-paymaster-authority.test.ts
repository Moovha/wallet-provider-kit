import { expect, it } from 'vitest';
import { getBytes, Wallet } from 'ethers';
import { fixture } from './helpers/safe-4337.js';
import { fingerprint } from '../src/onboarding/policy.js';
import { WalletProviderError } from '../src/domain/signing.js';
import { Safe4337SigningService } from '../src/sponsorship/signing.js';
import {
  createLocalPaymasterTransport,
  localPaymasterUrl,
} from '../src/sponsorship/local-paymaster.js';

async function setup(loseLocalReply = false) {
  const f = await fixture((config) => {
    config.paymaster.url = localPaymasterUrl;
    config.acceptance.rpcVerification = 'single';
    config.acceptance.rpcUrls = [config.acceptance.rpcUrls[0]];
  });
  const signer = Wallet.createRandom();
  let signatures = 0;
  let service: Safe4337SigningService;
  const transport = createLocalPaymasterTransport(
    {
      ...f.config.paymaster,
      maximumCostWei: '10000000',
      domain: f.config.acceptance.domain,
      paymaster: f.config.acceptance.paymaster.address,
      signer: signer.address,
      authorize: (request) => service.authorizeLocalPaymaster(request),
      sign: async (hash, request) => {
        await service.authorizeLocalPaymaster(request);
        signatures++;
        const signature = await signer.signMessage(getBytes(hash));
        if (loseLocalReply)
          throw new WalletProviderError(
            'wallet_provider_unavailable',
            'unknown',
          );
        return signature;
      },
    },
    f.request,
  );
  const start = () =>
    new Safe4337SigningService(
      f.actions,
      f.db,
      f.config,
      {
        backend: f.backend,
        authorization: async () => 'Bearer offline-internal',
        authorizeSponsorship: async (_context, terms) => {
          await f.state.consentHook?.();
          return f.state.consent
            ? {
                termsHash: fingerprint(terms),
                consentReference: 'offline-local-paymaster',
              }
            : null;
        },
      },
      transport,
    );
  service = start();
  return {
    f,
    service,
    async restart() {
      await f.restart();
      service = start();
      return service;
    },
    get signatures() {
      return signatures;
    },
  };
}
it('uses the common durable allowance and phase claim for a local final sponsorship quote, without vendor calls or a second quote', async () => {
  const t = await setup(),
    { f, service } = t;
  const admitted = await service.requestCalls(f.context, f.input, f.operation);
  const record = f.db.sponsorship.load(admitted.operation_id)!;
  const request = {
    method: 'pm_getPaymasterStubData' as const,
    operation: f.operation,
    maximumCostWei: record.maximumCostWei,
    context: {
      applicationId: record.preparation.runtimePolicy.application_id,
      policyRevision: record.preparation.runtimePolicy.revision,
      policyHash: record.preparation.runtimePolicy.policy_hash,
      actionId: record.id,
    },
  };
  await expect(service.authorizeLocalPaymaster(request)).rejects.toThrow();
  expect(t.signatures).toBe(0);
  await service.sponsor(f.context, record.id);
  const sponsored = f.db.sponsorship.load(record.id)!;
  expect(sponsored.phases.stub?.result?.isFinal).toBe(true);
  expect(sponsored.phases.final).toBeUndefined();
  expect(t.signatures).toBe(1);
  expect(f.state.posts).toBe(0);
  await service.sponsor(f.context, record.id);
  expect(t.signatures).toBe(1);
  await expect(service.authorizeLocalPaymaster(request)).rejects.toThrow();
});
it('rejects withdrawn sponsorship consent before local signing', async () => {
  const t = await setup(),
    { f, service } = t;
  const admitted = await service.requestCalls(f.context, f.input, f.operation);
  f.state.consent = false;
  await expect(
    service.sponsor(f.context, admitted.operation_id),
  ).rejects.toThrow();
  expect(t.signatures).toBe(0);
  expect(f.state.posts).toBe(0);
});

it.each([1, 2, 3])(
  'retries a local paymaster availability failure before signing at authority check %s',
  async (failedCheck) => {
    const t = await setup(),
      { f, service } = t;
    const { operation_id: id } = await service.requestCalls(
      f.context,
      f.input,
      f.operation,
    );
    const { gasBudgetId } = f.db.sponsorship.load(id)!;
    const reserved = await f.db.budget(gasBudgetId);
    let claimedChecks = 0;
    f.state.consentHook = async () => {
      if (
        f.db.sponsorship.load(id)?.phases.stub?.state === 'dispatch' &&
        ++claimedChecks === failedCheck
      )
        throw new WalletProviderError('wallet_provider_unavailable', 'unknown');
    };
    await expect(service.sponsor(f.context, id)).rejects.toMatchObject({
      code: 'wallet_provider_unavailable',
      outcome: 'not_dispatched',
    });
    expect(t.signatures).toBe(0);
    expect(f.db.sponsorship.load(id)!.phases.stub?.state).toBe(
      'not_dispatched',
    );
    await expect(
      f.db.onboardingStore.transaction(() =>
        f.db.sponsorship.claim(id, 'stub', 'f'.repeat(64)),
      ),
    ).rejects.toMatchObject({ code: 'wallet_attempt_conflict' });
    expect(await f.db.budget(gasBudgetId)).toEqual(reserved);
    const restarted = await t.restart();
    await restarted.sponsor(f.context, id);
    await restarted.sponsor(f.context, id);
    expect(f.db.sponsorship.load(id)!.phases.stub?.state).toBe('succeeded');
    expect(await f.db.budget(gasBudgetId)).toEqual(reserved);
    expect(t.signatures).toBe(1);
    expect(f.state.posts).toBe(0);
  },
);

it('keeps a local paymaster failure after signing uncertain', async () => {
  const t = await setup(true),
    { f, service } = t;
  const { operation_id: id } = await service.requestCalls(
    f.context,
    f.input,
    f.operation,
  );
  await expect(service.sponsor(f.context, id)).rejects.toMatchObject({
    code: 'wallet_provider_unavailable',
    outcome: 'unknown',
  });
  expect(f.db.sponsorship.load(id)!.phases.stub?.state).toBe('unknown');
  await expect(service.sponsor(f.context, id)).rejects.toMatchObject({
    code: 'wallet_attempt_unavailable',
    outcome: 'unknown',
  });
  expect(t.signatures).toBe(1);
});
