import {
  getRecord,
  matchingRecords,
  putRecord,
} from '../onboarding/records.js';
import { randomUUID } from 'node:crypto';
import { WalletProviderError } from '../domain/signing.js';
import type {
  AuthorityContext,
  VerifiedPrincipal,
} from '../domain/principal.js';
import type { SupportedActions } from '../deployment/actions.js';
import type { ProviderState } from '../onboarding/types.js';
import type { ProviderDatabase } from '../storage/index.js';
import { deny, fingerprint } from '../onboarding/policy.js';
import { canonicalHash } from '../domain/canonical.js';
import { Safe4337SigningService } from './signing.js';
import {
  BundlerPaymasterFundingError,
  createBundlerClientV07,
  validateBundlerConfiguration,
  signedUserOperationHash,
  type BundlerConfigurationV07,
} from './bundler.js';
import { UserOperationReceiptObserver } from './receipts.js';
import type { UserOperationExecution } from './execution-types.js';

export function userOperationExecutionBinding(config: BundlerConfigurationV07) {
  validateBundlerConfiguration(config);
  return canonicalHash(config);
}
function planHash(plan: UserOperationExecution) {
  const {
    planHash: _,
    dispatch: __,
    observation: ___,
    observationRevision: ____,
    ...identity
  } = plan;
  return canonicalHash(identity);
}
/** Fence each dispatch of an admitted operation and reconcile uncertainty using independent chain evidence. */
export class UserOperationExecutionCoordinator {
  readonly configurationHash: string;
  private readonly listeners = new Set<(id: string) => void>();
  private readonly refreshing = new Map<
    string,
    Promise<UserOperationExecution | null>
  >();
  subscribe(listener: (id: string) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private readonly client: ReturnType<typeof createBundlerClientV07>;
  private readonly observer: UserOperationReceiptObserver;
  private readonly binding: ReturnType<
    Safe4337SigningService['executionBinding']
  >;
  constructor(
    readonly actions: SupportedActions,
    private readonly database: ProviderDatabase,
    readonly signing: Safe4337SigningService,
    configuration: BundlerConfigurationV07,
    authorization: () => Promise<string>,
    request: typeof fetch = fetch,
  ) {
    this.configurationHash = userOperationExecutionBinding(configuration);
    this.binding = signing.executionBinding();
    if (this.binding.submissionBinding !== this.configurationHash)
      throw new WalletProviderError('wallet_provider_configuration');
    this.client = createBundlerClientV07(
      configuration,
      this.binding.acceptance.domain,
      authorization,
      request,
    );
    this.observer = new UserOperationReceiptObserver(
      this.binding.acceptance,
      configuration.maxLogRange,
      request,
    );
  }
  private check(plan: UserOperationExecution, settlement = false) {
    const sponsorship = this.database.sponsorship.load(plan.operationId);
    if (
      plan.configurationHash !== this.configurationHash ||
      plan.planHash !== planHash(plan) ||
      plan.userOperationHash !==
        signedUserOperationHash(
          plan.operation,
          this.binding.acceptance.domain,
        ) ||
      !sponsorship ||
      plan.sponsorshipHash !== sponsorship.termsHash ||
      (!settlement &&
        sponsorship.configurationHash !== this.binding.configurationHash) ||
      (settlement &&
        (!plan.dispatch ||
          !this.binding.accountIds.includes(plan.intent.account.accountId) ||
          plan.intent.input.account_id !== plan.intent.account.accountId))
    )
      throw new WalletProviderError('wallet_attempt_unavailable', 'unknown');
  }
  async load(id: string) {
    return this.loadPlan(id, false);
  }
  private async loadPlan(
    id: string,
    settlement: boolean,
  ): Promise<UserOperationExecution | null> {
    const plan = await this.actions.onboarding.store.transaction((state) => {
      if (
        settlement &&
        getRecord(state, 'deploymentBindings', 'service-v1')?.activeRevision !==
          this.actions.revision
      )
        deny();
      return getRecord(state, 'userOperationExecutions', id) ?? null;
    });
    if (plan) this.check(plan, settlement);
    return plan;
  }
  private recordTimings(
    state: ProviderState,
    id: string,
    timings: Record<string, string>,
  ) {
    for (const batch of matchingRecords(
      state,
      'userOperationBatches',
      'operationId',
      id,
    )) {
      if (batch.operationId !== id || batch.revision !== this.actions.revision)
        continue;
      const current = (batch.timings ??= {});
      for (const [field, at] of Object.entries(timings)) current[field] ??= at;
    }
  }
  async execute(context: AuthorityContext, id: string) {
    context = structuredClone(context);
    if (!context.principal.scopes.includes('wallet:execute')) deny();
    const existing = await this.load(id);
    if (existing?.dispatch) {
      await this.signing.withExecutionRead(context.principal, id, () => true);
      return this.refresh(id);
    }
    if (!existing) {
      const [, anchor] = await Promise.all([
        this.client.ready(),
        this.observer.anchor(),
      ]);
      const timings: Record<string, string> = {
        sponsorship_started_at: new Date().toISOString(),
      };
      try {
        await this.signing.sponsor(context, id);
        timings.paymaster_signed_at = new Date().toISOString();
        await this.signing.prepareSignatureRequest(context, id, anchor);
        timings.signing_started_at = new Date().toISOString();
        const operation = await this.signing.sign(context, id),
          record = this.database.sponsorship.load(id) ?? deny();
        timings.signed_at = new Date().toISOString();
        await this.actions.withAuthorizedCalls(
          context.principal,
          id,
          (state, source) => {
            this.recordTimings(state, id, timings);
            if (getRecord(state, 'userOperationExecutions', id)) return;
            const plan: UserOperationExecution = {
              operationId: id,
              configurationHash: this.configurationHash,
              sponsorshipHash: record.termsHash,
              operation,
              intent: source.intent ?? deny(),
              userOperationHash: signedUserOperationHash(
                operation,
                this.binding.acceptance.domain,
              ),
              scanFromBlock: anchor,
              planHash: '',
              observation: {
                state: 'pending',
                observedAt: new Date().toISOString(),
                scanNextBlock: anchor,
              },
              observationRevision: 0,
            };
            plan.planHash = planHash(plan);
            putRecord(state, 'userOperationExecutions', id, plan);
          },
        );
      } catch (error) {
        await this.actions.onboarding.store
          .transaction((state) => this.recordTimings(state, id, timings))
          .catch(() => undefined);
        throw error;
      }
    }
    const plan = (await this.load(id)) ?? deny();
    let token: string | undefined;
    try {
      const submittedAt = new Date().toISOString();
      await this.client.send(plan.operation, async () => {
        // Check current consent, funding and chain authority immediately before
        // the durable dispatch claim. No earlier preflight can replace this check.
        await this.signing.authorizeSubmission(context, id);
        token = await this.actions.withAuthorizedCalls(
          context.principal,
          id,
          (state) => {
            const current =
              getRecord(state, 'userOperationExecutions', id) ?? deny();
            this.check(current);
            if (
              getRecord(state, 'sponsorships', id)?.signatureCollection
                ?.state === 'cancelled'
            )
              deny();
            if (current.dispatch)
              throw new WalletProviderError(
                'wallet_attempt_unavailable',
                'unknown',
              );
            const dispatch = {
              token: randomUUID(),
              expiresAt: Date.now() + 30000,
              state: 'dispatch' as const,
            };
            current.dispatch = dispatch;
            this.recordTimings(state, id, {
              submission_started_at: submittedAt,
            });
            return dispatch.token;
          },
        );
      });
      await this.finish(id, token ?? deny(), 'accepted');
    } catch (error) {
      if (!token) throw error;
      const fundingRejected = error instanceof BundlerPaymasterFundingError;
      const released = await this.finish(
        id,
        token,
        fundingRejected ? 'funding-rejected' : 'unknown',
      );
      if (released) throw error;
    }
    return this.refresh(id);
  }
  /** Prove expiry from finalized chain time and an exhaustive absence-of-execution scan, without signing or submitting. */
  async reconcileSigningExpiry(id: string) {
    const { operation, record } = this.signing.signingExposure(id);
    const collection = record.signatureCollection!;
    if (collection.expiry) return true;
    if (Number(record.validUntil) * 1000 > Date.now()) return false;
    const intent = await this.actions.onboarding.store.transaction(
      (state) => getRecord(state, 'supportedActions', id)?.intent ?? deny(),
    );
    const observation = await this.observer.observe(
      {
        operationId: id,
        configurationHash: this.configurationHash,
        sponsorshipHash: record.termsHash,
        operation,
        intent,
        userOperationHash: signedUserOperationHash(
          operation,
          this.binding.acceptance.domain,
        ),
        scanFromBlock: collection.scanFromBlock,
        planHash: '',
        observation: {
          state: 'pending',
          observedAt: new Date().toISOString(),
          scanNextBlock: collection.scanFromBlock,
          ...(collection.expiryScan
            ? { expiryScan: collection.expiryScan }
            : {}),
        },
        observationRevision: 0,
      },
      record.maximumCostWei,
    );
    return this.actions.onboarding.store.transaction((state) => {
      if (
        getRecord(state, 'deploymentBindings', 'service-v1')?.activeRevision !==
        this.actions.revision
      )
        deny();
      const current = getRecord(state, 'sponsorships', id) ?? deny();
      if (
        current.configurationHash !== record.configurationHash ||
        current.termsHash !== record.termsHash ||
        current.signatureCollection?.action.payload_hash !==
          collection.action.payload_hash ||
        canonicalHash(current.signatureCollection?.expiryScan ?? null) !==
          canonicalHash(collection.expiryScan ?? null) ||
        getRecord(state, 'userOperationExecutions', id)?.dispatch
      )
        deny();
      current.signatureCollection!.expiryScan = observation.expiryScan;
      if (observation.state !== 'expired' || !observation.expiry) return false;
      current.signatureCollection!.expiry = observation.expiry;
      const source = getRecord(state, 'supportedActions', id) ?? deny();
      source.status = 'denied';
      source.nonceReleased = true;
      return true;
    });
  }
  private async finish(
    id: string,
    token: string,
    state: 'accepted' | 'funding-rejected' | 'unknown',
  ) {
    return this.actions.onboarding.store.transaction((store) => {
      const plan = getRecord(store, 'userOperationExecutions', id) ?? deny();
      this.check(plan);
      if (plan.dispatch?.token !== token || plan.dispatch.state !== 'dispatch')
        throw new WalletProviderError('wallet_attempt_unavailable', 'unknown');
      const active = plan.dispatch.expiresAt > Date.now();
      if (
        state === 'funding-rejected' &&
        active &&
        plan.observation.state === 'pending' &&
        !plan.observation.receipt
      ) {
        delete plan.dispatch;
        plan.observationRevision++;
        return true;
      }
      plan.dispatch.state = active && state === 'accepted' ? state : 'unknown';
      if (state === 'accepted')
        this.recordTimings(store, id, {
          accepted_at: new Date().toISOString(),
        });
      return false;
    });
  }
  finalityHint() {
    return this.observer.finalityHint();
  }
  async refresh(id: string) {
    return this.refreshObservation(id, false);
  }
  /** Read predecessor progress while tracking an already-dispatched successor. */
  async refreshPredecessorForProgress(id: string) {
    const plan = await this.loadPlan(id, false);
    if (!plan) return null;
    const running = this.refreshing.get(id);
    if (running) return running;
    if (this.observer.hasCurrentProgressSample(plan)) return plan;
    return this.refreshObservation(id, false, plan);
  }
  /** Recheck dispatched historical operations without authorizing sponsorship, signing or submission. */
  async refreshSettlement(id: string) {
    return this.refreshObservation(id, true);
  }
  private async refreshObservation(
    id: string,
    settlement: boolean,
    before?: UserOperationExecution,
  ) {
    const key = settlement ? 'settlement:' + id : id;
    const existing = this.refreshing.get(key);
    if (existing) return existing;
    const running = this.observe(id, settlement, before).finally(() => {
      if (this.refreshing.get(key) === running) this.refreshing.delete(key);
    });
    this.refreshing.set(key, running);
    return running;
  }
  private async observe(
    id: string,
    settlement: boolean,
    snapshot?: UserOperationExecution,
  ) {
    const before = snapshot ?? (await this.loadPlan(id, settlement));
    if (!before) return null;
    if (
      !settlement &&
      before.observation.state === 'expired' &&
      before.observation.expiry
    )
      return before;
    const record = this.database.sponsorship.load(id) ?? deny();
    const observation = await this.observer.observe(
      before,
      record.maximumCostWei,
      before.observation.receipt?.transactionHash,
      async () => {
        try {
          return await this.client.transactionHint(before.userOperationHash);
        } catch {
          // Bundler lookup is a hint; independent log scans remain available.
          return undefined;
        }
      },
    );
    await this.actions.onboarding.store.transaction((state) => {
      const current = getRecord(state, 'userOperationExecutions', id) ?? deny();
      if (
        settlement &&
        getRecord(state, 'deploymentBindings', 'service-v1')?.activeRevision !==
          this.actions.revision
      )
        deny();
      this.check(current, settlement);
      if (current.observationRevision !== before.observationRevision) return;
      current.observation = observation;
      current.observationRevision++;
      if (
        observation.receipt &&
        ['included', 'safe', 'finalized'].includes(observation.state)
      )
        this.recordTimings(state, id, {
          included_at: new Date().toISOString(),
        });
      if (observation.state === 'expired' && observation.expiry) {
        const source = getRecord(state, 'supportedActions', id) ?? deny();
        source.status = 'denied';
        source.nonceReleased = true;
      }
    });
    if (
      canonicalHash([
        before.observation.state,
        before.observation.receipt ?? null,
      ]) !== canonicalHash([observation.state, observation.receipt ?? null])
    )
      for (const listener of this.listeners) listener(id);
    return this.loadPlan(id, settlement);
  }
  /** Read terminal evidence under current account authority after an execution-profile change. Never dispatch or refresh it. */
  async readRetained(
    principal: VerifiedPrincipal,
    id: string,
    authorizeOperator?: (state: ProviderState) => void,
  ) {
    const sponsorship = this.database.sponsorship.load(id) ?? deny();
    const account =
      sponsorship.source.userAccount ?? sponsorship.source.account;
    const read = (
      state: ProviderState,
      grant?: { owner: string; accountId: string },
    ) => {
      authorizeOperator?.(state);
      const plan = getRecord(state, 'userOperationExecutions', id) ?? deny();
      if (
        getRecord(state, 'deploymentBindings', 'service-v1')?.activeRevision !==
          this.actions.revision ||
        (!authorizeOperator &&
          (grant?.owner !== sponsorship.source.ownerSubject ||
            ['issuer', 'subject', 'clientId'].some(
              (key) =>
                principal[key as keyof VerifiedPrincipal] !==
                sponsorship.source.caller[
                  key as 'issuer' | 'subject' | 'clientId'
                ],
            ) ||
            getRecord(
              state,
              'accounts',
              grant!.accountId,
            ).address?.toLowerCase() !== account.address.toLowerCase())) ||
        fingerprint(getRecord(state, 'supportedActions', id)?.approval) !==
          fingerprint(sponsorship.source) ||
        !this.binding.accountIds.includes(plan.intent.account.accountId) ||
        plan.intent.input.account_id !== account.accountId ||
        plan.planHash !== planHash(plan) ||
        plan.sponsorshipHash !== sponsorship.termsHash ||
        plan.userOperationHash !==
          signedUserOperationHash(
            plan.operation,
            sponsorship.preparation.domain,
          ) ||
        (plan.observation.state !== 'finalized' &&
          !(plan.observation.state === 'expired' && plan.observation.expiry))
      )
        deny();
      return plan;
    };
    return authorizeOperator
      ? this.actions.onboarding.store.transaction((state) => read(state))
      : this.actions.onboarding.withAccountAccess(
          principal,
          account.accountId,
          'account:read',
          read,
        );
  }
  async read(principal: VerifiedPrincipal, id: string) {
    await this.signing.withExecutionRead(principal, id, () => true);
    return this.load(id);
  }
}
