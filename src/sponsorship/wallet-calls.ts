import {
  readState,
  readRecordPage,
  type RecordPageInput,
} from '../onboarding/record-pages.js';
import {
  getRecord,
  appendAudit,
  matchingRecords,
  recordCount,
  maximumBatchSequence,
  batchLaneWork,
  putRecord,
} from '../onboarding/records.js';
import { failureOrigin } from './failure-origin.js';
import { batchRetryDelayMs, batchRetryNotBefore } from './retry-schedule.js';
import { WalletProviderError } from '../domain/signing.js';
import { NetworkFeeLimitError } from '../execution/network-fees.js';
import { waitForObservation } from '../execution/read-observation.js';
import { randomUUID } from 'node:crypto';
import type {
  AuthorityContext,
  VerifiedPrincipal,
} from '../domain/principal.js';
import type { SupportedActions } from '../deployment/actions.js';
import type { ProviderDatabase } from '../storage/index.js';
import type { ApprovedCallInput } from '../execution/approved-calls.js';
import type {
  WalletCallsMetadata,
  WalletCallsStatus,
  WalletCallsBatchSummary,
} from '../wallet-calls/types.js';
import type { ProviderState } from '../onboarding/types.js';
import { WalletCallsError } from '../wallet-calls/errors.js';
import { fingerprint, deny } from '../onboarding/policy.js';
import { canonicalHash } from '../domain/canonical.js';
import { runtimeApplicationId } from '../runtime-configuration/service.js';
import {
  normalizeUserOperationV07,
  type UserOperationV07,
} from './user-operation.js';
import { UserOperationExecutionCoordinator } from './execution.js';
import type {
  UserOperationBatch,
  UserOperationExecution,
  WalletCallsDriver,
} from './execution-types.js';

export interface UserOperationWalletCallsConfiguration {
  gas: Pick<
    UserOperationV07,
    | 'callGasLimit'
    | 'verificationGasLimit'
    | 'preVerificationGas'
    | 'maxFeePerGas'
    | 'maxPriorityFeePerGas'
  >;
  /** Optional host queue quota; omitted queues wait durably without a depth quota. */
  maxDepthPerSafe?: number;
  /** Optional unsigned queue deadline. Signed validity remains independently bounded. */
  maxWaitSeconds?: number;
  pollIntervalSeconds: number;
  maxConcurrentAccounts?: number;
  maxDepthTotal?: number;
}
/** Durable ERC-4337 batch lane. Uncertain batches retain their immutable operation identity. */
export class UserOperationWalletCallsDriver implements WalletCallsDriver {
  private readonly config: UserOperationWalletCallsConfiguration;
  private readonly configurationHash: string;
  private readonly configurationHashes: Set<string>;
  private laneCursor?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private stopped = true;
  private readonly lanes = new Map<string, Promise<void>>();
  private nextWakeAt = 0;
  private readonly retryAt = new Map<string, number>();
  private cursor = 0;
  private settlementAccountCursor = 0;
  private settlementAfter?: string;
  private settling?: Promise<boolean>;
  constructor(
    private readonly actions: SupportedActions,
    private readonly database: ProviderDatabase,
    private readonly execution: UserOperationExecutionCoordinator,
    configuration: UserOperationWalletCallsConfiguration,
    private readonly networkFees?: () => Promise<
      Pick<UserOperationV07, 'maxFeePerGas' | 'maxPriorityFeePerGas'>
    >,
    private readonly prepareWork?: (
      work: () => Promise<void>,
    ) => Promise<void | boolean>,
    private readonly estimateOperation?: (
      operation: UserOperationV07,
    ) => Promise<UserOperationV07>,
    private readonly wake?: (delay: number) => void,
  ) {
    this.config = structuredClone(configuration);
    if (
      [
        configuration.maxDepthPerSafe,
        configuration.maxDepthTotal,
        configuration.maxWaitSeconds,
      ].some(
        (value) =>
          value !== undefined && (!Number.isSafeInteger(value) || value < 1),
      ) ||
      !Number.isFinite(configuration.pollIntervalSeconds) ||
      configuration.pollIntervalSeconds < 0.05 ||
      configuration.pollIntervalSeconds > Math.floor(0x7fffffff / 1000) ||
      !Number.isSafeInteger(configuration.maxConcurrentAccounts ?? 10) ||
      (configuration.maxConcurrentAccounts ?? 10) < 1
    )
      throw new WalletCallsError(-32602);
    const gas = normalizeUserOperationV07({
      ...this.config.gas,
      sender: '0x1111111111111111111111111111111111111111',
      nonce: '0x0',
      callData: '0x',
    });
    if (
      [
        gas.callGasLimit,
        gas.verificationGasLimit,
        gas.preVerificationGas,
        gas.maxFeePerGas,
      ].some((g) => BigInt(g) === 0n)
    )
      throw new WalletCallsError(-32602);
    const binding = [
      execution.configurationHash,
      execution.signing.executionBinding().configurationHash,
    ];
    this.configurationHash = canonicalHash([
      { gas: this.config.gas },
      ...binding,
    ]);
    // Retain exact pre-scheduler bindings without treating their quotas as financial authority.
    this.configurationHashes = new Set([
      this.configurationHash,
      canonicalHash([this.config, ...binding]),
      canonicalHash([
        {
          gas: this.config.gas,
          maxDepthPerSafe: 10,
          maxWaitSeconds: 120,
          pollIntervalSeconds: 1,
          maxConcurrentAccounts: 10,
          maxDepthTotal: 100,
        },
        ...binding,
      ]),
    ]);
  }
  subscribe(listener: (batchId: string) => void) {
    return this.execution.subscribe((id) => {
      void this.actions.onboarding.store
        .transaction((state) =>
          matchingRecords(state, 'userOperationBatches', 'operationId', id)
            .filter((b) => b.operationId === id)
            .map((b) => b.metadata.id),
        )
        .then((ids) => ids.forEach(listener))
        .catch(() => undefined);
    });
  }
  handles(accountId: string) {
    return this.execution.signing
      .executionBinding()
      .accountIds.includes(accountId);
  }
  async capabilities(principal: VerifiedPrincipal, accountId: string) {
    await this.execution.signing.assertAccepted(principal, accountId);
  }
  async signingRequests(principal: VerifiedPrincipal, accountId: string) {
    await this.actions.onboarding.withAccountAccess(
      principal,
      accountId,
      'account:read',
      () => true,
    );
    const ids = await this.actions.onboarding.store.transaction((state) =>
      matchingRecords(
        state,
        'userOperationBatches',
        'input.account_id',
        accountId,
      )
        .filter(
          (b) =>
            b.input.account_id === accountId &&
            b.context.principal.issuer === principal.issuer &&
            b.context.principal.subject === principal.subject &&
            b.context.principal.clientId === principal.clientId &&
            b.operationId &&
            getRecord(state, 'sponsorships', b.operationId)
              ?.signatureCollection,
        )
        .sort((a, b) => b.sequence - a.sequence)
        .slice(0, 100)
        .map((b) => b.operationId!),
    );
    return {
      requests: await Promise.all(
        ids.map((id) => this.execution.signing.signatureRequest(principal, id)),
      ),
    };
  }
  async signingRequest(
    principal: VerifiedPrincipal,
    accountId: string,
    id: string,
  ) {
    const result = await this.execution.signing.signatureRequest(principal, id);
    if (result.account_id !== accountId) deny();
    return result;
  }
  async submitSignature(
    context: AuthorityContext,
    accountId: string,
    id: string,
    input: { payload_revision: string; owner: string; signature: string },
  ) {
    await this.signingRequest(context.principal, accountId, id);
    const result = await this.execution.signing.submitOwnerSignature(
      context,
      id,
      input,
    );
    if (!['cancelled', 'expired'].includes(result.state)) {
      await this.actions.onboarding.store.transaction((state) => {
        for (const batch of matchingRecords(
          state,
          'userOperationBatches',
          'operationId',
          id,
        ))
          if (batch.operationId === id && batch.stage === 'awaiting-signatures')
            batch.stage = 'processing';
      });
      this.schedule(0);
    }
    return result;
  }
  async cancelSigning(
    context: AuthorityContext,
    accountId: string,
    id: string,
  ) {
    await this.signingRequest(context.principal, accountId, id);
    const result = await this.execution.signing.cancelSignatureRequest(
      context,
      id,
    );
    await this.actions.onboarding.store.transaction((state) => {
      for (const batch of matchingRecords(
        state,
        'userOperationBatches',
        'operationId',
        id,
      ))
        if (batch.operationId === id) batch.stage = 'awaiting-signatures';
    });
    this.schedule(0);
    return result;
  }
  acceptPaymaster(value: unknown) {
    if (value === undefined) return;
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new WalletCallsError(-32602);
    const capability = value as Record<string, unknown>;
    if (
      Object.keys(capability).some(
        (k) => !['url', 'context', 'optional'].includes(k),
      ) ||
      capability.url !==
        this.execution.signing.executionBinding().paymasterUrl ||
      (capability.context !== undefined &&
        (!capability.context ||
          typeof capability.context !== 'object' ||
          Array.isArray(capability.context) ||
          Object.keys(capability.context).length !== 0))
    )
      throw new WalletCallsError(4100);
  }
  async assertSize(principal: VerifiedPrincipal, input: ApprovedCallInput) {
    const preview = await this.actions.previewWalletCalls(principal, input);
    if (Buffer.byteLength(JSON.stringify(preview), 'utf8') > 16384)
      throw new WalletCallsError(5740);
  }
  async enqueue(
    context: AuthorityContext,
    input: ApprovedCallInput,
    metadata: WalletCallsMetadata,
  ) {
    context = structuredClone(context);
    input = structuredClone(input);
    metadata = structuredClone(metadata);
    if (
      !['wallet:actions', 'wallet:sign', 'wallet:execute'].every((scope) =>
        context.principal.scopes.includes(scope),
      )
    )
      deny();
    const expiresAt = await this.actions.applicationQueueExpiry(
        context.principal,
        this.config.maxWaitSeconds ?? Number.MAX_SAFE_INTEGER,
        input.account_id,
      ),
      authority = await this.actions.queueAuthority(
        context.principal,
        input,
        expiresAt,
      );
    const result = await this.actions.onboarding.withAccountAccess(
      context.principal,
      input.account_id,
      'contracts:request',
      (state, grant) => {
        if (
          getRecord(state, 'deploymentBindings', 'service-v1')
            ?.activeRevision !== this.actions.revision ||
          authority.owner !== grant.owner ||
          authority.grantId !== grant.id ||
          authority.consentReference !== grant.requestId ||
          getRecord(state, 'accounts', grant.accountId).address !==
            authority.address
        )
          deny();
        const publication = getRecord(
          state,
          'requests',
          grant.requestId,
        )?.runtimePolicy;
        if (
          !publication ||
          publication.policy_hash !== metadata.policyHash ||
          publication.revision !== metadata.policyRevision ||
          metadata.sender.toLowerCase() !== authority.safeAddress
        )
          deny();
        const lane =
          this.config.maxDepthPerSafe === undefined
            ? []
            : matchingRecords(
                state,
                'userOperationBatches',
                '$pendingBatchSender',
                authority.safeAddress,
              );
        if (
          matchingRecords(
            state,
            'userOperationBatches',
            '$batchReplay',
            JSON.stringify([authority.safeAddress, metadata.id]),
          ).some(
            (e) =>
              e.metadata.id === metadata.id &&
              e.metadata.sender.toLowerCase() === authority.safeAddress &&
              e.context.principal.issuer === context.principal.issuer &&
              e.context.principal.clientId === context.principal.clientId,
          )
        )
          return 5720;
        if (
          this.config.maxDepthPerSafe !== undefined &&
          lane.filter(
            (e) =>
              !['included', 'complete', 'expired', 'failed'].includes(e.stage),
          ).length >= this.config.maxDepthPerSafe
        )
          return 5740;
        if (
          this.config.maxDepthTotal !== undefined &&
          recordCount(state, 'userOperationBatches', '$pendingBatch', 'yes') >=
            this.config.maxDepthTotal
        )
          return 5740;
        const sequence = maximumBatchSequence(state, authority.safeAddress) + 1;
        if (!Number.isSafeInteger(sequence)) deny();
        const id = randomUUID();
        putRecord(state, 'userOperationBatches', id, {
          id,
          metadata,
          context: {
            principal: context.principal,
            idempotencyKey: randomUUID(),
          },
          input,
          owner: grant.owner,
          grantId: grant.id,
          consentReference: grant.requestId,
          address: authority.address,
          configurationHash: this.configurationHash,
          revision: this.actions.revision,
          expiresAt:
            this.config.maxWaitSeconds === undefined
              ? new Date(grant.expiresAt).toISOString()
              : expiresAt,
          ...(this.config.maxWaitSeconds === undefined
            ? { unsignedQueue: true as const }
            : {}),
          sequence,
          stage: 'queued',
          timings: { queued_at: new Date().toISOString() },
        });
        appendAudit(state, {
          at: Date.now(),
          event: 'user_operation_batch_queued',
          resource: id,
          revision: this.actions.revision,
        });
      },
    );
    if (result) throw new WalletCallsError(result);
    this.schedule(0);
  }
  private async load(
    principal: VerifiedPrincipal,
    accountId: string,
    id: string,
  ) {
    const entry = await this.actions.onboarding.withAccountAccess(
      principal,
      accountId,
      'account:read',
      (state, grant) => {
        if (
          getRecord(state, 'deploymentBindings', 'service-v1')
            ?.activeRevision !== this.actions.revision
        )
          deny();
        return matchingRecords(
          state,
          'userOperationBatches',
          'metadata.id',
          id,
        ).find(
          (e) =>
            e.metadata.id === id &&
            e.input.account_id === accountId &&
            e.owner === grant.owner &&
            ['issuer', 'clientId', 'subject'].every(
              (key) =>
                e.context.principal[
                  key as 'issuer' | 'clientId' | 'subject'
                ] === principal[key as 'issuer' | 'clientId' | 'subject'],
            ) &&
            (this.configurationHashes.has(e.configurationHash) ||
              ['complete', 'expired', 'failed'].includes(e.stage)),
        );
      },
    );
    if (!entry) throw new WalletCallsError(5730);
    return entry;
  }
  private projection(
    entry: UserOperationBatch,
    plan: UserOperationExecution | null,
    fresh: boolean,
  ): WalletCallsStatus {
    const receipt = fresh ? plan?.observation.receipt : undefined;
    return {
      version: '2.0.0',
      id: entry.metadata.id,
      chainId: this.actions.network.hex,
      atomic: true,
      status: receipt
        ? receipt.status === '0x1'
          ? 200
          : 500
        : entry.stage === 'expired'
          ? 400
          : entry.stage === 'failed'
            ? 500
            : 100,
      ...(receipt ? { receipts: [receipt] } : {}),
    };
  }
  async status(
    principal: VerifiedPrincipal,
    accountId: string,
    id: string,
    refresh = true,
  ) {
    const entry = await this.load(principal, accountId, id);
    if (!this.configurationHashes.has(entry.configurationHash)) {
      const history = entry.operationId
        ? await this.execution.readRetained(principal, entry.operationId)
        : null;
      return this.projection(
        entry,
        history,
        history?.observation.state === 'finalized',
      );
    }
    const stored = entry.operationId
      ? await this.execution.load(entry.operationId)
      : null;
    let plan = stored
      ? await this.execution.read(principal, stored.operationId)
      : null;
    if (plan && refresh) {
      try {
        await waitForObservation(
          this.execution.refresh(plan.operationId).then(() => undefined),
          // Finish ordinary canonical rechecks before projecting the three-second freshness window.
          3000,
        );
      } catch {
        return this.projection(entry, plan, false);
      }
      plan = await this.execution.read(principal, plan.operationId);
    }
    const age = plan
      ? Date.now() - Date.parse(plan.observation.observedAt)
      : Infinity;
    return this.projection(
      entry,
      plan,
      Number.isFinite(age) && age >= 0 && age <= 3000,
    );
  }
  async list(
    principal: VerifiedPrincipal,
    authorizeOperator?: (state: ProviderState) => void,
    input: RecordPageInput = {},
  ) {
    if (!authorizeOperator && !principal.scopes.includes('wallet:execute:read'))
      deny();
    const page = await readRecordPage(
      this.actions.onboarding.store,
      'userOperationBatches',
      input,
      (_state, entry) => entry.id,
      (state) => {
        this.assertListAuthority(state, principal, authorizeOperator);
      },
      'input.account_id',
      this.execution.signing.executionBinding().accountIds,
    );
    const batches: WalletCallsBatchSummary[] = [];
    for (const id of page.items) {
      const summary = await this.listEntry(principal, id, authorizeOperator);
      if (summary) batches.push(summary);
    }
    return {
      truncated: page.next_cursor !== null,
      next_cursor: page.next_cursor,
      batches,
    };
  }
  private assertListAuthority(
    state: ProviderState,
    principal: VerifiedPrincipal,
    authorizeOperator?: (state: ProviderState) => void,
  ) {
    if (
      (!authorizeOperator &&
        !principal.scopes.includes('wallet:execute:read')) ||
      getRecord(state, 'deploymentBindings', 'service-v1')?.activeRevision !==
        this.actions.revision
    )
      deny();
    authorizeOperator?.(state);
  }
  /** Current authorized summary for an internal batch record ID. */
  async listEntry(
    principal: VerifiedPrincipal,
    id: string,
    authorizeOperator?: (state: ProviderState) => void,
  ): Promise<WalletCallsBatchSummary | undefined> {
    const entry = await readState(this.actions.onboarding.store, (state) => {
      this.assertListAuthority(state, principal, authorizeOperator);
      const entry = getRecord(state, 'userOperationBatches', id);
      if (
        !entry ||
        (!this.configurationHashes.has(entry.configurationHash) &&
          (!['complete', 'expired', 'failed'].includes(entry.stage) ||
            !this.execution.signing
              .executionBinding()
              .accountIds.includes(entry.input.account_id))) ||
        (!authorizeOperator &&
          !(['issuer', 'subject', 'clientId'] as const).every(
            (k) => entry.context.principal[k] === principal[k],
          ))
      )
        return undefined;
      return entry;
    });
    if (!entry) return undefined;
    if (!authorizeOperator)
      await this.load(principal, entry.input.account_id, entry.metadata.id);
    const plan = entry.operationId
      ? this.configurationHashes.has(entry.configurationHash)
        ? await this.execution.load(entry.operationId)
        : await this.execution.readRetained(
            principal,
            entry.operationId,
            authorizeOperator,
          )
      : null;
    return {
      account_id: entry.input.account_id,
      sender: entry.metadata.sender,
      queue_stage:
        entry.stage === 'awaiting-signatures'
          ? 'blocked'
          : entry.stage === 'processing'
            ? 'executing'
            : entry.stage === 'included' || entry.stage === 'complete'
              ? 'succeeded'
              : entry.stage,
      policy_revision: entry.metadata.policyRevision,
      expires_at: entry.signingExpiresAt ?? entry.expiresAt,
      application_id: runtimeApplicationId(
        entry.context.principal.issuer,
        entry.context.principal.clientId,
      ),
      ...this.projection(
        entry,
        plan,
        !!plan?.observation.receipt &&
          ['included', 'safe', 'finalized'].includes(plan.observation.state),
      ),
    };
  }
  private async timestamp(entry: UserOperationBatch, field: string) {
    await this.actions.onboarding.store.transaction((s) => {
      const current = getRecord(s, 'userOperationBatches', entry.id);
      if (!current || !this.configurationHashes.has(current.configurationHash))
        deny();
      (current.timings ??= {})[field] ??= new Date().toISOString();
    });
  }
  private async process(
    entry: UserOperationBatch,
    predecessor?: UserOperationBatch,
  ) {
    const context = entry.context;
    if (!entry.operationId) {
      const key = fingerprint([
        'supported-call',
        context.principal.issuer,
        context.principal.subject,
        context.principal.clientId,
        context.idempotencyKey,
      ]);
      const recovered = await this.actions.onboarding.store.transaction(
        (s) => getRecord(s, 'idempotency', key)?.id,
      );
      if (recovered) entry.operationId = recovered;
    }
    if (entry.operationId && entry.unsignedQueue && !entry.signingExpiresAt) {
      entry.signingExpiresAt = await this.actions.onboarding.store.transaction(
        (state) =>
          getRecord(state, 'supportedActions', entry.operationId!)?.approval
            .action.expires_at ?? deny(),
      );
    }
    const plan = entry.operationId
      ? await this.execution.load(entry.operationId)
      : null;
    if (!entry.operationId) {
      try {
        await this.actions.onboarding.withAccountAccess(
          context.principal,
          entry.input.account_id,
          'contracts:request',
          (_state, grant) => {
            if (grant.id !== entry.grantId || grant.owner !== entry.owner)
              deny();
          },
        );
      } catch (error) {
        if (
          !(error instanceof WalletProviderError) ||
          error.code !== 'wallet_authorization_denied'
        )
          throw error;
        await this.actions.onboarding.store.transaction((state) => {
          const current =
            getRecord(state, 'userOperationBatches', entry.id) ?? deny();
          if (
            !this.configurationHashes.has(current.configurationHash) ||
            getRecord(state, 'deploymentBindings', 'service-v1')
              ?.activeRevision !== this.actions.revision
          )
            deny();
          // Recover any concurrently admitted action before ending a request that has no financial effects.
          const admitted = getRecord(
            state,
            'idempotency',
            fingerprint([
              'supported-call',
              context.principal.issuer,
              context.principal.subject,
              context.principal.clientId,
              context.idempotencyKey,
            ]),
          )?.id;
          if (admitted) current.operationId = admitted;
          else if (
            !current.operationId &&
            !['complete', 'expired', 'failed'].includes(current.stage)
          ) {
            current.stage = 'failed';
            current.lastFailure = {
              code: 'wallet_authorization_denied',
              at: new Date().toISOString(),
            };
          }
        });
        return;
      }
    }
    if (predecessor) {
      if (!predecessor.operationId) deny();
      const previous = plan?.dispatch
        ? await this.execution.refreshPredecessorForProgress(
            predecessor.operationId,
          )
        : await this.execution.refresh(predecessor.operationId);
      if (
        !previous?.observation.receipt ||
        !['included', 'safe', 'finalized'].includes(previous.observation.state)
      ) {
        const expired =
          previous?.observation.state === 'expired' &&
          !!previous.observation.expiry;
        // Restore the original lane head when canonical inclusion disappears.
        // Only a verified expiry permits the next request to prepare a nonce.
        await this.update(predecessor, expired ? 'expired' : 'processing');
        if (!expired) return;
      }
    }
    if (plan?.dispatch) {
      await this.execution.refresh(plan.operationId);
    } else if (
      Date.parse(entry.signingExpiresAt ?? entry.expiresAt) <= Date.now()
    ) {
      const sponsorship =
        entry.operationId && this.database.sponsorship.load(entry.operationId);
      if (
        entry.operationId &&
        sponsorship &&
        sponsorship.signatureCollection &&
        (await this.execution.reconcileSigningExpiry(entry.operationId))
      ) {
        await this.update(entry, 'expired');
        return;
      }
      if (
        entry.operationId &&
        sponsorship &&
        !sponsorship.signatureCollection &&
        (await this.execution.signing.releaseUnsigned(entry.operationId))
      ) {
        await this.update(entry, 'expired');
        return;
      }
      const exposed =
        entry.operationId &&
        (this.database.hasActionAttempts(entry.operationId) ||
          (sponsorship &&
            (!!sponsorship.signatureCollection ||
              BigInt(sponsorship.validUntil) * 1000n > BigInt(Date.now()) ||
              this.database.hasActionAttempts(sponsorship.signingActionId))));
      await this.update(entry, exposed ? 'blocked' : 'expired');
      return;
    } else if (
      entry.operationId &&
      this.database.sponsorship.load(entry.operationId)
    ) {
      await this.execution.execute(context, entry.operationId);
    } else {
      await this.timestamp(entry, 'preparation_started_at');
      const authority = await this.actions.queueAuthority(
        context.principal,
        entry.input,
        entry.unsignedQueue
          ? await this.actions.applicationQueueExpiry(
              context.principal,
              Math.max(
                0,
                Math.floor((Date.parse(entry.expiresAt) - Date.now()) / 1000),
              ),
              entry.input.account_id,
            )
          : entry.expiresAt,
      );
      if (
        authority.owner !== entry.owner ||
        authority.grantId !== entry.grantId ||
        authority.consentReference !== entry.consentReference ||
        authority.address !== entry.address
      )
        deny();
      const feeQuote = this.networkFees?.();
      // After a fee-ceiling rejection, retry fees before any account or estimation reads.
      const availableFees =
        entry.lastFailure?.code === 'network_fee_limit'
          ? await feeQuote
          : feeQuote;
      const [prepared, fees] = await Promise.all([
        this.execution.signing.prepareCalls(
          context.principal,
          entry.input,
          this.config.gas,
        ),
        availableFees,
      ]);
      let operation = { ...prepared, ...fees };
      if (this.estimateOperation)
        operation = await this.estimateOperation(operation);
      await this.timestamp(entry, 'prepared_at');
      const signingExpiresAt =
        entry.unsignedQueue && !entry.operationId
          ? await this.actions.applicationQueueExpiry(
              context.principal,
              Math.max(
                0,
                Math.floor((Date.parse(entry.expiresAt) - Date.now()) / 1000),
              ),
              entry.input.account_id,
            )
          : (entry.signingExpiresAt ?? entry.expiresAt);
      const admitted = await this.execution.signing.requestCalls(
        context,
        entry.input,
        operation,
        signingExpiresAt,
      );
      entry.operationId = admitted.operation_id;
      if (entry.unsignedQueue) entry.signingExpiresAt = signingExpiresAt;
      await this.update(entry, 'processing');
      await this.execution.execute(context, entry.operationId);
    }
    const latest = entry.operationId
      ? await this.execution.load(entry.operationId)
      : null;
    await this.update(
      entry,
      latest?.observation.state === 'expired'
        ? 'expired'
        : latest?.observation.state === 'finalized'
          ? 'complete'
          : latest?.observation.receipt &&
              ['included', 'safe'].includes(latest.observation.state)
            ? 'included'
            : 'processing',
    );
  }
  private async update(
    entry: UserOperationBatch,
    stage: UserOperationBatch['stage'],
  ) {
    await this.actions.onboarding.store.transaction((state) => {
      const current =
        getRecord(state, 'userOperationBatches', entry.id) ?? deny();
      if (
        !this.configurationHashes.has(current.configurationHash) ||
        getRecord(state, 'deploymentBindings', 'service-v1')?.activeRevision !==
          this.actions.revision ||
        (current.operationId &&
          entry.operationId &&
          current.operationId !== entry.operationId)
      )
        deny();
      if (entry.operationId) current.operationId = entry.operationId;
      if (entry.signingExpiresAt) {
        if (
          current.signingExpiresAt &&
          current.signingExpiresAt !== entry.signingExpiresAt
        )
          deny();
        current.signingExpiresAt = entry.signingExpiresAt;
      }
      if (!['complete', 'expired', 'failed'].includes(current.stage))
        current.stage = stage;
    });
  }
  async runOnce(
    snapshot?: readonly UserOperationBatch[],
    settlement = true,
  ): Promise<void> {
    let selectedSnapshot = snapshot;
    if (!selectedSnapshot) {
      const read = () =>
        readState(this.actions.onboarding.store, (state) => {
          if (
            getRecord(state, 'deploymentBindings', 'service-v1')
              ?.activeRevision !== this.actions.revision
          )
            deny();
          return batchLaneWork(
            state,
            [...this.configurationHashes],
            this.laneCursor,
            Math.min(100, (this.config.maxConcurrentAccounts ?? 10) * 2),
          );
        });
      let page = await read();
      if (!page.entries.length && this.laneCursor) {
        this.laneCursor = undefined;
        page = await read();
      }
      this.laneCursor = page.lastSender;
      selectedSnapshot = page.entries;
    }
    const entries = selectedSnapshot
      .filter(
        (e) =>
          this.configurationHashes.has(e.configurationHash) &&
          !['complete', 'expired', 'failed'].includes(e.stage),
      )
      .sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id));
    const retained = new Set(entries.map((e) => e.id));
    for (const id of this.retryAt.keys())
      if (!retained.has(id)) this.retryAt.delete(id);
    const groups = new Map<string, UserOperationBatch[]>();
    for (const entry of entries) {
      const lane = entry.metadata.sender.toLowerCase();
      const group = groups.get(lane) ?? [];
      group.push(entry);
      groups.set(lane, group);
    }
    const heads = [...groups.values()].flatMap((group) => {
      const index = group.findIndex((e) => e.stage !== 'included');
      return index < 0
        ? []
        : [{ entry: group[index], predecessor: group.slice(0, index).at(-1) }];
    });
    const available = heads.filter(
      (head) =>
        !this.lanes.has(head.entry.metadata.sender.toLowerCase()) &&
        !(
          head.entry.stage === 'awaiting-signatures' &&
          Date.parse(head.entry.signingExpiresAt ?? head.entry.expiresAt) >
            Date.now()
        ) &&
        (this.stopped || this.retryNotBefore(head.entry) <= Date.now()),
    );
    const limit = Math.max(
      0,
      (this.config.maxConcurrentAccounts ?? 10) - this.lanes.size,
    );
    const selected = Array.from(
      { length: Math.min(limit, available.length) },
      (_, i) => available[(this.cursor + i) % available.length],
    );
    this.cursor = available.length
      ? (this.cursor + selected.length) % available.length
      : 0;
    if (!selected.length && !this.stopped) {
      const next = heads
        .filter(
          ({ entry }) => !this.lanes.has(entry.metadata.sender.toLowerCase()),
        )
        .map(({ entry }) => this.retryNotBefore(entry))
        .filter((at) => at > Date.now());
      if (next.length)
        this.schedule(Math.max(0, Math.min(...next) - Date.now()));
    }
    const work = selected.map(({ entry, predecessor }) => {
      const lane = entry.metadata.sender.toLowerCase();
      const existing = this.lanes.get(lane);
      if (existing) return existing;
      const running = (async () => {
        try {
          if (this.prepareWork)
            await this.prepareWork(() => this.process(entry, predecessor));
          else await this.process(entry, predecessor);
        } catch (error) {
          if (
            error instanceof WalletProviderError &&
            error.code === 'wallet_signatures_pending'
          ) {
            await this.update(entry, 'awaiting-signatures');
            return;
          }
          const code =
            error instanceof NetworkFeeLimitError
              ? error.reason
              : error instanceof WalletProviderError
                ? error.code
                : 'wallet_execution_unavailable';
          const delay = await this.actions.onboarding.store.transaction(
            (state) => {
              const current =
                getRecord(state, 'userOperationBatches', entry.id) ?? deny();
              if (
                !this.configurationHashes.has(current.configurationHash) ||
                getRecord(state, 'deploymentBindings', 'service-v1')
                  ?.activeRevision !== this.actions.revision
              )
                deny();
              const origin = failureOrigin(error);
              current.lastFailure = {
                code,
                at: new Date().toISOString(),
                ...(origin ? { origin } : {}),
              };
              current.firstFailure ??= structuredClone(current.lastFailure);
              current.retryCount = (current.retryCount ?? 0) + 1;
              return batchRetryDelayMs(
                current.retryCount,
                !!current.operationId,
              );
            },
          );
          const rejectedBeforeAdmission =
            error instanceof WalletProviderError &&
            error.code === 'wallet_provider_rejected' &&
            error.outcome === 'not_dispatched' &&
            !entry.operationId;
          await this.update(
            entry,
            rejectedBeforeAdmission ? 'failed' : 'blocked',
          );
          this.retryAt.set(entry.id, Date.now() + delay);
        }
      })().finally(() => {
        if (this.lanes.get(lane) === running) this.lanes.delete(lane);
        this.retryAt.set(
          entry.id,
          Math.max(
            this.retryAt.get(entry.id) ?? 0,
            Date.now() + this.config.pollIntervalSeconds * 1000,
          ),
        );
        this.schedule(0);
      });
      this.lanes.set(lane, running);
      return running;
    });
    await Promise.allSettled(work);
    if (settlement) await this.settleOnce(snapshot ? entries : undefined);
  }
  /** Observe historical inclusion separately so finality reads cannot hold an admission worker. */
  async settleOnce(snapshot?: readonly UserOperationBatch[]): Promise<boolean> {
    if (this.settling) return false;
    const running = this.settle(snapshot)
      .catch((error) => {
        if (
          error instanceof WalletProviderError &&
          error.code === 'wallet_authorization_denied'
        )
          return false;
        throw error;
      })
      .finally(() => {
        if (this.settling === running) this.settling = undefined;
      });
    this.settling = running;
    return running;
  }
  private async settle(snapshot?: readonly UserOperationBatch[]) {
    const accountIds = [
      ...new Set(this.execution.signing.executionBinding().accountIds),
    ];
    if (!accountIds.length) return false;
    const eligible = (state: ProviderState, entry: UserOperationBatch) =>
      accountIds.includes(entry.input.account_id) &&
      (entry.stage === 'included' ||
        (entry.stage === 'expired' &&
          entry.operationId &&
          !getRecord(state, 'supportedActions', entry.operationId)
            ?.nonceReleased &&
          getRecord(state, 'userOperationExecutions', entry.operationId)
            ?.observation.expiry));
    let entries: readonly UserOperationBatch[];
    if (snapshot)
      entries = await readState(this.actions.onboarding.store, (state) =>
        snapshot.filter((entry) => eligible(state, entry)).slice(0, 100),
      );
    else {
      const accountId =
        accountIds[this.settlementAccountCursor % accountIds.length];
      const page = await readRecordPage(
        this.actions.onboarding.store,
        'userOperationBatches',
        { after: this.settlementAfter, limit: 100 },
        (state, entry) => (eligible(state, entry) ? entry : undefined),
        (state) => {
          if (
            getRecord(state, 'deploymentBindings', 'service-v1')
              ?.activeRevision !== this.actions.revision
          )
            deny();
        },
        '$settlementBatchAccount',
        accountId,
      );
      entries = page.items;
      this.settlementAfter = page.next_cursor ?? undefined;
      if (!this.settlementAfter)
        this.settlementAccountCursor =
          (this.settlementAccountCursor + 1) % accountIds.length;
    }
    if (!entries.length) return false;
    let finalized: bigint | undefined;
    try {
      finalized = await this.execution.finalityHint();
    } catch {
      /* Confidence is advisory; independent reconciliation remains available. */
    }
    const work = await readState(this.actions.onboarding.store, (state) =>
      entries.filter((entry) => {
        if (entry.stage !== 'included' || finalized === undefined) return true;
        const plan = entry.operationId
          ? getRecord(state, 'userOperationExecutions', entry.operationId)
          : undefined;
        return (
          !plan?.observation.receipt ||
          BigInt(plan.observation.receipt.blockNumber) <= finalized
        );
      }),
    );
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(2, work.length) }, async () => {
        while (cursor < work.length) {
          const entry = work[cursor++];
          try {
            const plan = entry.operationId
              ? await this.execution.refreshSettlement(entry.operationId)
              : null;
            if (!plan) continue;
            const stage =
              plan.observation.state === 'finalized'
                ? 'complete'
                : plan.observation.state === 'expired' &&
                    plan.observation.expiry
                  ? 'expired'
                  : plan.observation.state === 'reorged'
                    ? 'processing'
                    : undefined;
            if (!stage) continue;
            await this.actions.onboarding.store.transaction((state) => {
              const current =
                getRecord(state, 'userOperationBatches', entry.id) ?? deny();
              if (
                getRecord(state, 'deploymentBindings', 'service-v1')
                  ?.activeRevision !== this.actions.revision ||
                current.configurationHash !== entry.configurationHash ||
                current.operationId !== plan.operationId ||
                current.stage !== entry.stage
              )
                deny();
              current.stage = stage;
            });
          } catch {
            /* Failed evidence retains the original identity and its obligations. */
          }
        }
      }),
    );
    return work.length > 0;
  }
  private retryNotBefore(entry: UserOperationBatch): number {
    return Math.max(
      this.retryAt.get(entry.id) ?? 0,
      batchRetryNotBefore(entry),
    );
  }
  private schedule(delay: number) {
    if (this.stopped) return;
    if (this.wake) {
      this.wake(delay);
      return;
    }
    const at = Date.now() + delay;
    if (this.timer && this.nextWakeAt <= at) return;
    if (this.timer) clearTimeout(this.timer);
    this.nextWakeAt = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.stopped) return;
      const running = this.runOnce();
      this.running = running;
      void running
        .catch(() => undefined)
        .finally(() => {
          if (this.running === running) this.running = undefined;
          this.schedule(this.config.pollIntervalSeconds * 1000);
        });
    }, delay);
  }
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
  }
  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.running;
    await this.settling;
    await Promise.allSettled([...this.lanes.values()]);
  }
}
