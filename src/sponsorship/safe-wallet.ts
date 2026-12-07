import {
  executionPolicyBinding,
  transitionMatches,
} from './execution-transition.js';
import {
  entryPointMigrationAction,
  entryPointMigrationCallData,
  type EntryPointMigrationInput,
} from './entrypoint-migration.js';
import { entryPointVersion } from './user-operation.js';
import { FundingInclusionReconciler } from './funding-reconciliation.js';
import { PreparationWorkPool } from './work-pool.js';
import {
  recordPages,
  readRecordPage,
  readState,
} from '../onboarding/record-pages.js';
import {
  getRecord,
  putRecord,
  matchingRecords,
  recordCount,
} from '../onboarding/records.js';
import { prepareSafeWalletRecords } from './wallet-records.js';
import {
  prepareSafeWalletSetupJournals,
  type SetupTransaction,
} from './setup-journal.js';
import { FundingDepositReader } from './funding-deposit.js';
import { verifiedRpcEndpoint } from '../execution/verified-rpc-endpoint.js';
import {
  FundingMonitor,
  fundingRecoveryIntervalMs,
  fundingLowWatermarkBps,
} from './funding-monitor.js';
import { maximumSponsorGasLimit } from '../execution/defaults.js';
import {
  SafeOwnerAdministration,
  type SafeOwnerAdministrationState,
} from './owner-administration.js';
import type { SafeOwnerChange } from './owner-policy.js';
import {
  infrastructureFundingPlan,
  fixedExecutorRefills,
  splitExecutorRefill,
  percentageFundingPlan,
  type FundingAllocation,
  fundingMessages,
  InfrastructureFundingUnavailable,
  type FundingObservation,
} from './infrastructure-funding.js';
import {
  createSafeRecoveryManifest,
  predictSafeAddress,
  type SafeRecoveryManifest,
} from '../provisioning/recovery.js';
import {
  applyEstimatedUserOperationGas,
  boundEstimateCallGas,
  PaymasterEstimateFundingError,
  readUserOperationGasEstimate,
  userOperationGasCeilings,
} from './estimated-gas.js';
import { maximumUserOperationCostV07 } from './user-operation.js';
import {
  atomicSafeInitializer,
  safeModuleSetup,
} from '../provisioning/atomic-safe.js';
import { moduleSetupAction, moduleSetupCallData } from './account-setup.js';
import {
  bindRpcTransport,
  configureRpcScheduling,
  rpcSchedulingStatus,
  runWithBackgroundRpcReads,
} from '../execution/rpc-capacity.js';
import { createWalletAttemptRequest } from '../providers/attempt-lifecycle.js';
import { applicationGasBudgetId, applicationGasFunding } from './budget.js';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, writeFile, rename, open, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  Interface,
  Transaction,
  Wallet,
  ZeroAddress,
  getBytes,
  getCreateAddress,
  keccak256,
  toQuantity,
  solidityPacked,
} from 'ethers';
import type { ProviderDatabase } from '../storage/index.js';
import type {
  AuthorityContext,
  VerifiedPrincipal,
} from '../domain/principal.js';
import type {
  EmbeddedAccount,
  WalletSigningProvider,
} from '../domain/signing.js';
import { WalletProviderError } from '../domain/signing.js';
import {
  reviewAtomicInputFeeOrder,
  type AtomicInputFeeOrderReview,
} from '../orders/atomic-input-fee.js';
import { atomicInputFeeFillerInterface } from '../orders/atomic-input-fee-chain.js';
import { atomicInputFeeRouteAbi } from '../orders/atomic-input-fee.js';
import { AbiCoder } from 'ethers';
import { deny, fingerprint, invalid, uuid } from '../onboarding/policy.js';
import type { ProviderState } from '../onboarding/types.js';
import type { OnboardingService } from '../onboarding/service.js';
import type {
  ProviderConfiguration,
  SecretReference,
} from '../deployment/config.js';
import type { SupportedActions } from '../deployment/actions.js';
import {
  RuntimeConfigurationService,
  runtimeApplicationId,
} from '../runtime-configuration/service.js';
import {
  ApplicationCredentialCipher,
  type ApplicationCredential,
} from '../runtime-configuration/credentials.js';
import { RpcReader } from '../execution/chain.js';
import { estimateInfrastructureGas } from './infrastructure-estimate.js';
import { quoteNetworkFees } from '../execution/network-fees.js';
import {
  type SafeAccountBinding,
  type PinnedContract,
  type ApprovedCallIntent,
} from '../execution/approved-calls.js';
import {
  safeFactoryInterface,
  safeSetupInterface,
} from '../provisioning/safe.js';
import {
  localPaymasterDeployment,
  createLocalPaymasterTransport,
  localPaymasterUrl,
} from './local-paymaster.js';
import { localPaymasterAbi } from './local-paymaster-contract.generated.js';
import { Safe4337SigningService } from './signing.js';
import { Safe4337Verifier, type Safe4337Acceptance } from './verifier.js';
import {
  UserOperationExecutionCoordinator,
  userOperationExecutionBinding,
} from './execution.js';
import { UserOperationWalletCallsDriver } from './wallet-calls.js';
import type { WalletCallsDriver } from './execution-types.js';
import { providerNetwork } from '../networks.js';
import {
  sponsorshipGas,
  type ApplicationObligations,
} from '../runtime-configuration/obligations.js';

export interface SafeWalletConfiguration {
  profile: 'safe-only-4337-v1';
  entryPoint: PinnedContract;
  module: PinnedContract;
  genesisHash: string;
  bundlerAuthorization: SecretReference;
  runtimeDirectory: string;
  maximumSetupCostWei: string;
  executorBalanceWei: string;
  paymasterDepositWei: string;
  fundingAllocation?: FundingAllocation;
}
export interface SafeWalletAccount {
  ownerAdministration?: SafeOwnerAdministrationState;
  applicationId: string;
  accountId: string;
  owner: string;
  signer: EmbeddedAccount;
  binding: SafeAccountBinding;
  status: 'prepared' | 'ready';
  initialization?: { profile: 'atomic-4337-v1'; initializer: string };
  recovery?: SafeRecoveryManifest;
  /** Verified active execution pins; the original deployment recipe remains immutable. */
  execution?: { entryPoint: PinnedContract; module: PinnedContract };
}
interface SetupPreparation {
  fees: import('../execution/network-fees.js').NetworkFeeQuote;
  estimate: unknown;
  balance: unknown;
  pendingNonce: unknown;
}
export interface SafeWalletInfrastructure {
  applicationId: string;
  fundingAddress: string;
  fundingAccountId: string;
  fundingKey: ApplicationCredential;
  executor: { address: string; key: ApplicationCredential };
  additionalExecutor?: {
    address: string;
    key: ApplicationCredential;
    published?: true;
  };
  paymasterSigner: { address: string; key: ApplicationCredential };
  paymaster?: PinnedContract;
  /** Legacy inline history moved to a separate record during initialization. */
  transactions?: SetupTransaction[];
  setup?: {
    phase:
      | 'checking'
      | 'deploying'
      | 'funding'
      | 'publishing'
      | 'ready'
      | 'attention';
    updated_at: string;
    services_revision?: string;
    sponsorship_revision?: string;
  };
  setupSignatures?: Record<
    string,
    {
      action: import('../domain/signing.js').TypedDataAction;
      attemptId: string;
      state: 'prepared' | 'dispatch' | 'signed';
      signature?: ApplicationCredential;
    }
  >;
}
const configAbi = new Interface([
  'function enableModule(address)',
  'function setFallbackHandler(address)',
  'function nonce() view returns(uint256)',
  'function getOwners() view returns(address[])',
  'function getModulesPaginated(address,uint256) view returns(address[],address)',
  'function getThreshold() view returns(uint256)',
  'function masterCopy() view returns(address)',
  'function VERSION() view returns(string)',
]);
const paymasterAbi = new Interface(localPaymasterAbi);
const entryAbi = new Interface([
  'function balanceOf(address) view returns(uint256)',
]);
const sentinel = '0x0000000000000000000000000000000000000001';
const internalBundler = 'https://bundled-bundler.invalid';
const pending = () =>
  new WalletProviderError('wallet_attempt_pending', 'unknown');

function walletHasWork(
  state: ProviderState,
  accountId: string,
  sender: string,
) {
  return (
    recordCount(
      state,
      'userOperationBatches',
      '$pendingBatchSender',
      sender.toLowerCase(),
    ) > 0 ||
    recordCount(
      state,
      'userOperationBatches',
      '$settlementBatchAccount',
      accountId,
    ) > 0
  );
}

/** One Safe asset address per wallet account; infrastructure keys never authorize user asset calls. */
export class SafeWalletRuntime {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly drivers = new Map<string, UserOperationWalletCallsDriver>();
  private readonly driverAgreements = new Map<string, string>();
  private readonly driverOwnerPolicies = new Map<string, string>();
  private readonly fundingObservations = new Map<string, FundingObservation>();
  private readonly priorityDrivers = new Set<UserOperationWalletCallsDriver>();
  private readonly activeDrivers = new Map<
    UserOperationWalletCallsDriver,
    (state: ProviderState) => boolean
  >();
  private walletTimer?: ReturnType<typeof setTimeout>;
  private walletWakeAt = Infinity;
  private walletTick?: Promise<void>;
  private settlement?: Promise<void>;
  private settlementStartedAt = -Infinity;
  private walletCursor?: IterableIterator<UserOperationWalletCallsDriver>;
  private settlementCursor?: IterableIterator<UserOperationWalletCallsDriver>;
  private readonly walletRuns = new Map<
    UserOperationWalletCallsDriver,
    Promise<void>
  >();

  /** Start bounded driver cohorts; each driver yields between read-only record pages. */
  private async runWallets() {
    if (!this.activeDrivers.size) return;
    const cohortSize = this.config.executionScheduling?.driverCohortSize ?? 10;
    const selected = new Set<UserOperationWalletCallsDriver>();
    for (const driver of this.priorityDrivers) {
      if (selected.size >= cohortSize) break;
      if (this.walletRuns.has(driver)) continue;
      this.priorityDrivers.delete(driver);
      selected.add(driver);
    }
    for (
      let i = 0;
      i < Math.min(cohortSize, this.activeDrivers.size) &&
      selected.size < cohortSize;
      i++
    ) {
      this.walletCursor ??= this.activeDrivers.keys();
      let next = this.walletCursor.next();
      if (next.done) {
        this.walletCursor = this.activeDrivers.keys();
        next = this.walletCursor.next();
      }
      if (next.done) break;
      if (!this.walletRuns.has(next.value)) selected.add(next.value);
    }
    for (const driver of selected) {
      const running = driver
        .runOnce(undefined, false)
        .then(async () => {
          const hasWork = this.activeDrivers.get(driver);
          if (!hasWork || this.priorityDrivers.has(driver)) return;
          const retained = await readState(this.onboarding.store, hasWork);
          // A request can wake this driver while the read result is in flight.
          if (!retained && !this.priorityDrivers.has(driver))
            this.activeDrivers.delete(driver);
        })
        .catch(() => undefined)
        .finally(() => {
          if (this.walletRuns.get(driver) === running)
            this.walletRuns.delete(driver);
        });
      this.walletRuns.set(driver, running);
    }
    const now = performance.now();
    const settlementInterval =
      (this.config.executionScheduling?.pollIntervalSeconds ?? 1) * 1000;
    if (
      !this.settlement &&
      (now < this.settlementStartedAt ||
        now - this.settlementStartedAt >= settlementInterval)
    ) {
      this.settlementStartedAt = now;
      const cohort: UserOperationWalletCallsDriver[] = [];
      for (let i = 0; i < Math.min(cohortSize, this.activeDrivers.size); i++) {
        this.settlementCursor ??= this.activeDrivers.keys();
        let next = this.settlementCursor.next();
        if (next.done) {
          this.settlementCursor = this.activeDrivers.keys();
          next = this.settlementCursor.next();
        }
        if (next.done) break;
        cohort.push(next.value);
      }
      const running = runWithBackgroundRpcReads(async () => {
        await Promise.allSettled(cohort.map((driver) => driver.settleOnce()));
      })
        .catch(() => undefined)
        .finally(() => {
          if (this.settlement === running) this.settlement = undefined;
        });
      this.settlement = running;
    }
  }
  private scheduleWallets(delay: number) {
    if (this.stopped) return;
    const at = Date.now() + delay;
    if (this.walletTimer && this.walletWakeAt <= at) return;
    clearTimeout(this.walletTimer);
    this.walletWakeAt = at;
    this.walletTimer = setTimeout(() => {
      this.walletTimer = undefined;
      if (this.stopped) return;
      const running = this.runWallets();
      this.walletTick = running;
      void running
        .catch(() => undefined)
        .finally(() => {
          if (this.walletTick === running) this.walletTick = undefined;
          if (this.activeDrivers.size)
            this.scheduleWallets(
              (this.config.executionScheduling?.pollIntervalSeconds ?? 1) *
                1000,
            );
        });
    }, delay);
    this.walletTimer.unref();
  }
  private readonly fundingDeposits = new FundingDepositReader();
  private readonly fundingReconciler: FundingInclusionReconciler;
  private readonly fees = new Map<
    string,
    Promise<import('../execution/network-fees.js').NetworkFeeQuote>
  >();
  private readonly domain;
  private readonly network;
  private stopped = false;
  private readonly listeners = new Set<(batchId: string) => void>();
  private readonly fundingMonitor: FundingMonitor;
  private readonly preparationPool: PreparationWorkPool;
  private prepare<T>(work: () => Promise<T>): Promise<T> {
    return this.preparationPool.run(work);
  }
  /** Aggregate resource counters; contains no request or wallet identifiers. */
  schedulingStatus() {
    return {
      ...this.preparationPool.status,
      rpc: rpcSchedulingStatus(this.request),
    };
  }

  constructor(
    private readonly config: ProviderConfiguration,
    private readonly database: ProviderDatabase,
    private readonly resources: RuntimeConfigurationService,
    private readonly onboarding: OnboardingService,
    private readonly actions: SupportedActions,
    private readonly backend: WalletSigningProvider,
    private readonly cipher: ApplicationCredentialCipher,
    private readonly directory: string,
    private readonly authorization: string,
    private readonly request: typeof fetch = fetch,
  ) {
    this.fundingReconciler = new FundingInclusionReconciler(
      database.fundingLedger,
    );
    const scheduling = config.executionScheduling;
    for (const value of [
      scheduling?.maximumConcurrentAccounts,
      scheduling?.driverCohortSize,
    ])
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1))
        throw new WalletProviderError('wallet_provider_configuration');
    if (
      scheduling?.pollIntervalSeconds !== undefined &&
      (!Number.isFinite(scheduling.pollIntervalSeconds) ||
        scheduling.pollIntervalSeconds < 0.05 ||
        scheduling.pollIntervalSeconds > Math.floor(0x7fffffff / 1000))
    )
      throw new WalletProviderError('wallet_provider_configuration');
    this.preparationPool = new PreparationWorkPool(
      scheduling?.maximumConcurrentPreparations,
      scheduling?.maximumQueuedPreparations,
    );
    this.fundingMonitor = new FundingMonitor(
      () =>
        this.transaction((r) => Object.keys(r.safeWalletInfrastructure ?? {})),
      (applicationId, force, minimumDeposit) =>
        this.exclusive(applicationId, () =>
          this.replenish(applicationId, force, minimumDeposit),
        ),
    );
    this.network = providerNetwork(config.network);
    this.domain = {
      chainId: this.network.hex,
      entryPoint: config.safeWallet!.entryPoint.address,
      entryPointVersion: entryPointVersion(
        this.config.safeWallet!.entryPoint.address,
      ),
    };
    configureRpcScheduling(request, scheduling?.rpc);
  }
  private transaction<T>(
    fn: (
      registry: import('../runtime-configuration/service.js').RuntimeConfigurationState,
      state: ProviderState,
    ) => T,
  ) {
    return this.database.onboardingStore.transaction((s) => {
      const deployment = getRecord(s, 'deploymentBindings', 'service-v1');
      if (
        deployment?.activeRevision !== this.actions.revision ||
        !deployment.runtimeConfiguration
      )
        deny();
      prepareSafeWalletRecords(s);
      prepareSafeWalletSetupJournals(s, deployment.runtimeConfiguration);
      return fn(deployment.runtimeConfiguration, s);
    });
  }
  private async exclusive<T>(
    applicationId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.locks.get(applicationId) ?? Promise.resolve();
    const running = previous.catch(() => undefined).then(operation);
    this.locks.set(applicationId, running);
    try {
      return await running;
    } finally {
      if (this.locks.get(applicationId) === running)
        this.locks.delete(applicationId);
    }
  }
  private seal(applicationId: string, reference: string, value: string) {
    return this.cipher.seal(
      {
        application_id: applicationId,
        reference,
        revision: '1',
        origin: '',
        status: 'active',
      },
      value,
    );
  }
  private async agreement(applicationId: string) {
    const result = await this.resources.acceptedSponsorship(applicationId);
    const agreement = result.value as ApplicationObligations['sponsorship'];
    if (agreement.account_model !== 'provider-controlled-user-safe') deny();
    return agreement;
  }
  private async reader(applicationId: string) {
    const endpoints = await this.resources.rpcEndpoints(applicationId);
    return new RpcReader(
      await verifiedRpcEndpoint({
        endpoints,
        request: this.request,
        chainId: Number(this.domain.chainId),
        genesisHash: this.config.safeWallet!.genesisHash,
      }),
      this.request,
      4,
      true,
      'endpoint-failover',
    );
  }
  private async networkFees(applicationId: string) {
    const previous = this.fees.get(applicationId);
    if (previous) return previous;
    const quote = this.resources
      .withRpc(
        applicationId,
        async (endpoints) => {
          const agreement = await this.agreement(applicationId);
          const reader = new RpcReader(
            await verifiedRpcEndpoint({
              endpoints,
              request: this.request,
              chainId: Number(this.domain.chainId),
              genesisHash: this.config.safeWallet!.genesisHash,
            }),
            this.request,
            4,
            true,
            'endpoint-failover',
          );
          // The selected endpoint has already passed chain and genesis verification.
          return quoteNetworkFees(reader, sponsorshipGas(agreement));
        },
        this.request,
      )
      .finally(() => {
        if (this.fees.get(applicationId) === quote)
          this.fees.delete(applicationId);
      });
    this.fees.set(applicationId, quote);
    return quote;
  }
  private async infrastructureRpc(
    applicationId: string,
    method: 'eth_estimateGas' | 'eth_sendRawTransaction',
    params: unknown[],
    beforeRetry?: () => Promise<void>,
  ) {
    const endpoints = await this.resources.rpcEndpoints(applicationId);
    if (method === 'eth_sendRawTransaction') await this.current(applicationId);
    const id = randomUUID();
    const select = (candidates: string[]) =>
      verifiedRpcEndpoint({
        endpoints: candidates,
        request: this.request,
        chainId: Number(this.domain.chainId),
        genesisHash: this.config.safeWallet!.genesisHash,
      });
    const broadcast = (endpoint: string) =>
      this.request(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
    try {
      const endpoint = await select(endpoints);
      let response =
        method === 'eth_estimateGas'
          ? await estimateInfrastructureGas(this.request, endpoint, id, params)
          : await broadcast(endpoint);
      if (
        method === 'eth_sendRawTransaction' &&
        beforeRetry &&
        endpoints.length > 1 &&
        (response.status === 429 || response.status === 503)
      ) {
        await response.body?.cancel();
        const alternate = await select(
          endpoints.filter((candidate) => candidate !== endpoint),
        );
        await beforeRetry();
        response = await broadcast(alternate);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error();
      }
      const body = (await response.json()) as {
        id: string;
        result?: unknown;
        error?: unknown;
      };
      if (body.id !== id || body.error || !Object.hasOwn(body, 'result'))
        throw new Error();
      return body.result;
    } catch {
      throw new WalletProviderError(
        'wallet_provider_unavailable',
        method === 'eth_sendRawTransaction' ? 'unknown' : 'not_dispatched',
      );
    }
  }
  private async pin(reader: RpcReader, contract: PinnedContract) {
    if (
      keccak256(
        String(await reader.call('eth_getCode', [contract.address, 'latest'])),
      ) !== contract.codeHash
    )
      deny();
  }
  private readonly operatorSetup = new AsyncLocalStorage<{
    applicationId: string;
    principal: VerifiedPrincipal;
    active: boolean;
    charged: Map<string, bigint>;
    servicesRevision: string;
    sponsorshipRevision: string;
    maximumCostWei: bigint;
  }>();
  private readonly setupRunning = new Set<string>();
  private async setupPhase(
    applicationId: string,
    phase: NonNullable<SafeWalletInfrastructure['setup']>['phase'],
  ) {
    await this.current(applicationId);
    await this.transaction((r) => {
      r.safeWalletInfrastructure![applicationId].setup = {
        phase,
        updated_at: new Date().toISOString(),
        services_revision: this.operatorSetup.getStore()?.servicesRevision,
        sponsorship_revision:
          this.operatorSetup.getStore()?.sponsorshipRevision,
      };
    });
  }
  private current(applicationId: string) {
    return this.readCurrentInfrastructure(applicationId, (record) => record);
  }
  private setupTransactions(state: ProviderState, applicationId: string) {
    const infrastructure = getRecord(state, 'deploymentBindings', 'service-v1')
      ?.runtimeConfiguration?.safeWalletInfrastructure?.[applicationId];
    const journal = getRecord(state, 'safeWalletSetupJournals', applicationId);
    if (!infrastructure || !Array.isArray(journal?.transactions)) deny();
    return journal.transactions;
  }
  private currentWithSetup(applicationId: string) {
    return this.readCurrentInfrastructure(applicationId, (record, state) => ({
      ...record,
      transactions: this.setupTransactions(state, applicationId),
    }));
  }
  private async readCurrentInfrastructure<T>(
    applicationId: string,
    select: (record: SafeWalletInfrastructure, state: ProviderState) => T,
  ) {
    const setup = this.operatorSetup.getStore();
    if (setup) {
      if (!setup.active || setup.applicationId !== applicationId) deny();
      this.resources.assertOperator(setup.principal);
      const resources = (
        await this.resources.readObligations(setup.principal, applicationId)
      ).resources;
      if (
        !resources.some(
          (r) =>
            r.kind === 'services' &&
            r.decision === 'accepted' &&
            r.revision === setup.servicesRevision,
        ) ||
        !resources.some(
          (r) =>
            r.kind === 'sponsorship' &&
            r.decision === 'accepted' &&
            r.revision === setup.sponsorshipRevision,
        )
      )
        deny();
    } else if (!this.config.activation.enabled) deny();
    await this.agreement(applicationId);
    return this.transaction((r, state) =>
      select(r.safeWalletInfrastructure?.[applicationId] ?? deny(), state),
    );
  }
  private async retainFundingAddress(applicationId: string) {
    await this.transaction((r, state) => {
      const records = (r.safeWalletInfrastructure ??= {});
      if (records[applicationId]) {
        if (!records[applicationId].fundingAccountId) deny();
        return;
      }
      const funding = Wallet.createRandom(),
        executor = Wallet.createRandom(),
        signer = Wallet.createRandom();
      records[applicationId] = {
        applicationId,
        fundingAddress: funding.address,
        fundingAccountId: randomUUID(),
        fundingKey: this.seal(
          applicationId,
          'safe-wallet-funding',
          funding.privateKey,
        ),
        executor: {
          address: executor.address,
          key: this.seal(
            applicationId,
            'bundler-executor',
            executor.privateKey,
          ),
        },
        paymasterSigner: {
          address: signer.address,
          key: this.seal(applicationId, 'paymaster-signer', signer.privateKey),
        },
      };
      if (getRecord(state, 'safeWalletSetupJournals', applicationId)) deny();
      putRecord(state, 'safeWalletSetupJournals', applicationId, {
        transactions: [],
      });
    });
  }
  private async retainAdditionalExecutor(applicationId: string) {
    if (this.config.executionScheduling?.bundlerExecutors === 1) return;
    await this.current(applicationId);
    await this.transaction((registry) => {
      const infrastructure =
        registry.safeWalletInfrastructure?.[applicationId] ?? deny();
      if (infrastructure.additionalExecutor) return;
      const wallet = Wallet.createRandom();
      infrastructure.additionalExecutor = {
        address: wallet.address,
        key: this.seal(
          applicationId,
          'bundler-executor-secondary',
          wallet.privateKey,
        ),
      };
    });
  }
  private async confirmAdditionalExecutor(
    applicationId: string,
    reader: RpcReader,
  ) {
    if (this.config.executionScheduling?.bundlerExecutors === 1) return;
    const { additionalExecutor } = await this.current(applicationId);
    if (!additionalExecutor || additionalExecutor.published) return;
    const [balance] = await this.executorBalances(
      [additionalExecutor.address],
      reader,
    );
    if (balance < BigInt(this.config.safeWallet!.executorBalanceWei)) {
      this.fundingObserved(applicationId, 'needs-funding');
      throw new InfrastructureFundingUnavailable('needs-funding');
    }
    await this.current(applicationId);
    await this.transaction((registry) => {
      const executor =
        registry.safeWalletInfrastructure?.[applicationId]?.additionalExecutor;
      if (executor?.address !== additionalExecutor.address) deny();
      executor.published = true;
    });
  }
  /** Prepare encrypted infrastructure identities without chain reads, dispatch or activation. */
  async prepareFundingAddress(
    context: AuthorityContext,
    applicationId: string,
  ) {
    this.resources.assertOperator(context.principal);
    const terms = (
      await this.resources.readObligations(context.principal, applicationId)
    ).resources.find((record) => record.kind === 'sponsorship');
    if (
      !terms ||
      (terms.decision !== 'accepted' &&
        !(terms.proposed_by === 'provider' && terms.decision === 'pending')) ||
      (terms.value as ApplicationObligations['sponsorship']).chain_id !==
        this.network.caip
    )
      deny();
    return this.exclusive(applicationId, async () => {
      await this.retainFundingAddress(applicationId);
      return this.read(context.principal, applicationId);
    });
  }
  async ensure(
    context: AuthorityContext,
    applicationId: string,
    maximumCostWei?: string,
  ) {
    this.resources.assertOperator(context.principal);
    if (
      maximumCostWei !== undefined &&
      (!/^[1-9][0-9]{0,77}$/.test(maximumCostWei) ||
        BigInt(maximumCostWei) >= 2n ** 256n)
    )
      invalid();
    const configuredMaximum = BigInt(
      this.config.safeWallet!.maximumSetupCostWei,
    );
    const requestedMaximum =
      maximumCostWei === undefined ? configuredMaximum : BigInt(maximumCostWei);
    await this.agreement(applicationId);
    return this.exclusive(applicationId, async () => {
      const resources = (
        await this.resources.readObligations(context.principal, applicationId)
      ).resources;
      const services = resources.find((r) => r.kind === 'services');
      const sponsorship = resources.find((r) => r.kind === 'sponsorship');
      if (
        services?.decision !== 'accepted' ||
        sponsorship?.decision !== 'accepted'
      )
        deny();
      const scope = {
        applicationId,
        principal: structuredClone(context.principal),
        active: true,
        charged: new Map<string, bigint>(),
        servicesRevision: services.revision,
        sponsorshipRevision: sponsorship.revision,
        maximumCostWei:
          requestedMaximum < configuredMaximum
            ? requestedMaximum
            : configuredMaximum,
      };
      return this.operatorSetup.run(scope, async () => {
        this.setupRunning.add(applicationId);
        try {
          await this.retainFundingAddress(applicationId);
          await this.setupPhase(applicationId, 'checking');
          const reader = await this.reader(applicationId);
          await Promise.all([
            this.pin(reader, this.config.safeWallet!.entryPoint),
            this.pin(reader, this.config.safeWallet!.module),
          ]);
          const infra = await this.current(applicationId);
          if (!infra.paymaster) {
            await this.setupPhase(applicationId, 'deploying');
            const deployment = localPaymasterDeployment(
              this.domain.entryPoint,
              infra.fundingAddress,
              infra.fundingAddress,
              infra.paymasterSigner.address,
            );
            const transaction = await this.send(
              applicationId,
              'paymaster-deployment',
              { data: deployment.data, value: '0' },
            );
            const address = getCreateAddress({
              from: infra.fundingAddress,
              nonce: transaction.nonce,
            });
            await this.pin(reader, {
              address,
              codeHash: deployment.runtimeCodeHash,
            });
            const call = async (name: string, args: unknown[] = []) =>
              paymasterAbi.decodeFunctionResult(
                name,
                String(
                  await reader.call('eth_call', [
                    {
                      to: address,
                      data: paymasterAbi.encodeFunctionData(name, args),
                    },
                    'latest',
                  ]),
                ),
              )[0];
            if (
              String(await call('entryPoint')).toLowerCase() !==
                this.domain.entryPoint.toLowerCase() ||
              !(await call('hasRole', [
                await call('DEFAULT_ADMIN_ROLE'),
                infra.fundingAddress,
              ])) ||
              !(await call('hasRole', [
                await call('MANAGER_ROLE'),
                infra.fundingAddress,
              ])) ||
              !(await call('signers', [infra.paymasterSigner.address]))
            )
              deny();
            await this.transaction((r) => {
              r.safeWalletInfrastructure![applicationId].paymaster = {
                address,
                codeHash: deployment.runtimeCodeHash,
              };
            });
          }
          await this.setupPhase(applicationId, 'funding');
          await this.retainAdditionalExecutor(applicationId);
          await this.replenish(applicationId);
          await this.confirmAdditionalExecutor(applicationId, reader);
          await this.setupPhase(applicationId, 'publishing');
          await this.publishBundler(applicationId);
          await this.setupPhase(applicationId, 'ready');
          const result = await this.read(context.principal, applicationId);
          result.setup.running = false;
          return result;
        } catch (error) {
          await this.transaction((r) => {
            const infra = r.safeWalletInfrastructure?.[applicationId];
            if (infra)
              infra.setup = {
                phase: 'attention',
                updated_at: new Date().toISOString(),
              };
          }).catch(() => undefined);
          throw error;
        } finally {
          scope.active = false;
          this.setupRunning.delete(applicationId);
        }
      });
    });
  }
  async read(principal: VerifiedPrincipal, applicationId: string) {
    await this.resources.readObligations(
      principal,
      runtimeApplicationId(principal.issuer, principal.clientId) ===
        applicationId
        ? undefined
        : applicationId,
    );
    return this.transaction((r, state) => {
      const infrastructure = r.safeWalletInfrastructure?.[applicationId];
      return {
        application_id: applicationId,
        chain_id: this.network.caip,
        profile: 'safe-only-4337-v1',
        setup: {
          phase:
            infrastructure?.setup?.phase === 'ready' &&
            (infrastructure.setup.services_revision !==
              r.obligations?.records[applicationId + ':services']?.revision ||
              infrastructure.setup.sponsorship_revision !==
                r.obligations?.records[applicationId + ':sponsorship']
                  ?.revision ||
              r.obligations?.records[applicationId + ':services']?.decision !==
                'accepted' ||
              r.obligations?.records[applicationId + ':sponsorship']
                ?.decision !== 'accepted')
              ? 'attention'
              : (infrastructure?.setup?.phase ?? 'not-started'),
          running: this.setupRunning.has(applicationId),
          execution_enabled: this.config.activation.enabled,
          verification_mode: this.resources.rpcVerification,
          maximum_cost_wei: this.config.safeWallet!.maximumSetupCostWei,
          ...(this.config.safeWallet!.fundingAllocation
            ? { funding_allocation: this.config.safeWallet!.fundingAllocation }
            : {}),
          transactions: (infrastructure
            ? this.setupTransactions(state, applicationId)
            : []
          )
            .filter((t) => !t.purpose.startsWith('atomic-order-fill-'))
            .slice(-20)
            .map((t) => ({
              step:
                t.purpose === 'paymaster-deployment'
                  ? 'fee-contract'
                  : t.purpose.startsWith('paymaster-deposit-')
                    ? 'fee-deposit'
                    : t.purpose.startsWith('bundler-working-balance-')
                      ? 'submission-funding'
                      : 'wallet-setup',
              status: t.included
                ? 'confirmed'
                : t.submitted
                  ? 'submitted'
                  : t.raw
                    ? 'uncertain'
                    : 'prepared',
            })),
        },
        execution_funding: this.fundingObservation(applicationId),
        status: infrastructure?.paymaster
          ? 'provisioned'
          : infrastructure
            ? 'needs-funding'
            : 'unprovisioned',
        ...(infrastructure
          ? { funding_address: infrastructure.fundingAddress }
          : {}),
        ...(infrastructure?.paymaster
          ? { paymaster: infrastructure.paymaster.address }
          : {}),
      };
    });
  }
  /** Private order-settlement adapter. Never accepts an application-selected destination or generic transaction. */
  async fillAtomicOrder(input: {
    applicationId: string;
    orderId: string;
    encodedOrder: string;
    signature: string;
    review: AtomicInputFeeOrderReview;
    beforeEffect: () => Promise<void>;
  }): Promise<void> {
    const configured = this.config.uniswapXOrders;
    if (
      !configured?.enabled ||
      !this.config.activation.enabled ||
      configured.policy.profile !== 'uniswapx-v3-atomic-input-fee-v1' ||
      !uuid.test(input.orderId) ||
      !/^0x[0-9a-fA-F]{130}$/.test(input.signature)
    )
      deny();
    const policy = configured.policy;
    const check = async () => {
      if (!configured.enabled || !this.config.activation.enabled) deny();
      const reviewed = reviewAtomicInputFeeOrder(
        input.encodedOrder,
        input.review.settlement.encodedRoute,
        input.review.swapper,
        policy,
      );
      if (fingerprint(reviewed) !== fingerprint(input.review)) deny();
      await input.beforeEffect();
    };
    await check();
    const coder = AbiCoder.defaultAbiCoder();
    const [route] = coder.decode(
      [atomicInputFeeRouteAbi],
      input.review.settlement.encodedRoute,
    );
    const data = atomicInputFeeFillerInterface.encodeFunctionData('fill', [
      { order: input.encodedOrder, sig: input.signature },
      input.review.witnessHash,
      route,
    ]);
    const sent = await this.send(
      input.applicationId,
      'atomic-order-fill-' + input.orderId,
      { to: policy.filler.address, data, value: '0' },
      check,
      policy.maximumFillCostWei,
    );
    const latest = await this.readCurrentInfrastructure(
      input.applicationId,
      (_record, state) =>
        this.setupTransactions(state, input.applicationId).find(
          (t) => t.id === sent.id,
        ),
    );
    if (!latest || latest.reverted)
      throw new WalletProviderError('wallet_provider_rejected');
  }

  private refillLimit(
    infrastructure: SafeWalletInfrastructure,
    balanceFunded: boolean,
  ) {
    if (balanceFunded && infrastructure.setup?.phase === 'ready')
      return this.config.walletServiceRefillLimits?.find(
        ({ network, applicationId }) =>
          network === this.network.name &&
          applicationId === infrastructure.applicationId,
      );
  }

  private infrastructureCostLimit(
    infrastructure: SafeWalletInfrastructure,
    balanceFunded: boolean,
    refill: boolean,
  ): bigint {
    return BigInt(
      (refill
        ? this.refillLimit(infrastructure, balanceFunded)?.maximumCostWei
        : undefined) ?? this.config.safeWallet!.maximumSetupCostWei,
    );
  }

  private async dispatchSetup(
    applicationId: string,
    purpose: string,
    transaction: { to?: string; data?: string; value: string },
    beforeEffect?: () => Promise<void>,
    prepared?: SetupPreparation,
    maximumCostWei?: string,
  ) {
    await this.agreement(applicationId);
    const reader = await this.reader(applicationId),
      requestHash = fingerprint(transaction);
    let infra = await this.currentWithSetup(applicationId),
      retained = infra.transactions.find((t) => t.purpose === purpose);
    if (retained && retained.requestHash !== requestHash) deny();
    if (
      retained &&
      maximumCostWei !== undefined &&
      BigInt(retained.maximumCostWei) > BigInt(maximumCostWei)
    )
      deny();
    if (!retained) {
      const agreement = await this.agreement(applicationId);
      const wallet = new Wallet(this.cipher.open(infra.fundingKey));
      if (wallet.address.toLowerCase() !== infra.fundingAddress.toLowerCase())
        deny();
      if (!prepared) throw pending();
      const { fees, estimate, balance, pendingNonce } = prepared;
      const gas = (BigInt(String(estimate)) * 12n) / 10n;
      const reserved =
        gas * BigInt(fees.maxFeePerGas) +
        BigInt(transaction.value) +
        BigInt(sponsorshipGas(agreement).l1FeeReserveWei);
      if (maximumCostWei !== undefined && reserved > BigInt(maximumCostWei))
        deny();
      const isRefill =
        purpose.startsWith('paymaster-deposit-') ||
        purpose.startsWith('bundler-working-balance-');
      const balanceFunded = agreement.funding_mode === 'balance';
      const limitWei = this.infrastructureCostLimit(
        infra,
        balanceFunded,
        isRefill,
      );
      const spent = infra.transactions
        .filter((t) => agreement.funding_mode !== 'balance' || !t.included)
        .reduce((sum, t) => sum + BigInt(t.maximumCostWei), 0n);
      if (spent + reserved > limitWei)
        throw new InfrastructureFundingUnavailable('limit-reached');
      const inflight = infra.transactions.filter((t) => !t.included);
      const limit = agreement.maximum_in_flight_per_sponsor ?? 10;
      if (
        inflight.length >= limit ||
        inflight.some((t) => !t.submitted || !t.hash || !t.raw)
      )
        throw pending();
      const held = inflight.reduce(
        (sum, t) => sum + BigInt(t.maximumCostWei),
        0n,
      );
      if (BigInt(String(balance)) < held + reserved)
        throw new InfrastructureFundingUnavailable('needs-funding');
      const observed = BigInt(String(pendingNonce));
      const tail = infra.transactions.reduce(
        (n, t) => Math.max(n, t.nonce + 1),
        0,
      );
      if (
        observed < 0n ||
        observed > BigInt(Number.MAX_SAFE_INTEGER) ||
        !Number.isSafeInteger(tail)
      )
        deny();
      const nonce = Math.max(Number(observed), tail);
      const unsigned = {
        ...transaction,
        value: transaction.value,
        nonce: String(nonce),
        type: '2',
        chainId: this.network.chainId,
        gasLimit: gas.toString(),
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      };
      const id = randomUUID();
      const effect = createWalletAttemptRequest(
        'safe-wallet-setup-v1',
        'safe-wallet-infrastructure-v1',
        'infrastructure_transaction',
        infra.fundingAccountId,
        id,
        infra.fundingAccountId + ':' + nonce,
        unsigned,
      );
      retained = {
        id,
        purpose,
        requestHash,
        nonce,
        request: effect,
        feeReserveWei: (reserved - BigInt(transaction.value)).toString(),
        unsigned: this.seal(
          applicationId,
          'unsigned-' + purpose,
          JSON.stringify(unsigned),
        ),
        maximumCostWei: reserved.toString(),
      };
      await this.transaction((registry, state) => {
        const currentInfra =
          registry.safeWalletInfrastructure?.[applicationId] ?? deny();
        const transactions = this.setupTransactions(state, applicationId);
        if (
          transactions.some(
            (t) =>
              t.purpose === purpose ||
              t.nonce >= nonce ||
              (!t.included && (!t.submitted || !t.hash || !t.raw)),
          )
        )
          deny();
        if (
          transactions
            .filter((t) => agreement.funding_mode !== 'balance' || !t.included)
            .reduce((sum, t) => sum + BigInt(t.maximumCostWei), 0n) +
            reserved >
          this.infrastructureCostLimit(currentInfra, balanceFunded, isRefill)
        )
          deny();
        const pendingTransactions = transactions.filter((t) => !t.included);
        if (
          pendingTransactions.length >=
          (agreement.maximum_in_flight_per_sponsor ?? 10)
        )
          throw pending();
        if (
          pendingTransactions.reduce(
            (sum, t) => sum + BigInt(t.maximumCostWei),
            0n,
          ) +
            reserved >
          BigInt(String(balance))
        )
          throw new WalletProviderError('wallet_provider_unavailable');
        transactions.push(retained!);
      });
    }
    const saved = retained;
    const setup = this.operatorSetup.getStore();
    if (setup) {
      await this.current(applicationId);
      setup.charged.set(saved.id, BigInt(saved.maximumCostWei));
      if (
        [...setup.charged.values()].reduce((sum, cost) => sum + cost, 0n) >
        setup.maximumCostWei
      )
        deny();
    }
    await this.assertFundingReserve(applicationId, saved, reader);
    const agreement = await this.agreement(applicationId);
    const application =
      this.config.policy.applications.find(
        (a) => runtimeApplicationId(a.issuer, a.clientId) === applicationId,
      ) ?? deny();
    let budgetId = applicationGasBudgetId(
      this.config.policy.provider.origin,
      application.issuer,
      application.clientId,
      this.database.networkScope,
    );
    let budgetMaximum = agreement.maximum_gas_budget_wei;
    if (budgetMaximum === undefined) {
      if (agreement.funding_mode !== 'balance') deny();
      budgetId += ':infrastructure';
      const previous = await this.database.budget(budgetId);
      budgetMaximum = (
        BigInt(previous?.reserved ?? '0') + BigInt(saved.feeReserveWei)
      ).toString();
    }
    await this.database.setBudget(
      budgetId,
      budgetMaximum,
      this.actions.revision,
    );
    await this.database.admitAttempt({
      request: saved.request,
      budgetId,
      units: saved.feeReserveWei,
    });
    const claim = await this.database.journal.claim(saved.request);
    if (claim.state === 'conflict') deny();
    let newlySigned = false;
    if (!saved.raw || !saved.hash) {
      if (claim.state !== 'dispatch') throw pending();
      await beforeEffect?.();
      await this.agreement(applicationId);
      const unsigned = JSON.parse(this.cipher.open(saved.unsigned));
      const wallet = new Wallet(
        this.cipher.open((await this.current(applicationId)).fundingKey),
      );
      const raw = await wallet.signTransaction(unsigned);
      saved.hash = keccak256(raw);
      saved.raw = this.seal(applicationId, 'setup-' + purpose, raw);
      newlySigned = true;
      await this.transaction((_r, state) => {
        const current =
          this.setupTransactions(state, applicationId).find(
            (t) => t.id === saved.id,
          ) ?? deny();
        if (
          current.hash ||
          current.request.requestHash !== saved.request.requestHash
        )
          deny();
        current.hash = saved.hash;
        current.raw = saved.raw;
      });
    }
    if (keccak256(this.cipher.open(saved.raw)) !== saved.hash) deny();
    if (
      !newlySigned &&
      (await this.observeSetup(applicationId, saved, reader, claim))
    )
      return { saved, claim, included: true };
    await this.agreement(applicationId);
    await beforeEffect?.();
    await this.current(applicationId);
    try {
      const hash = await this.infrastructureRpc(
        applicationId,
        'eth_sendRawTransaction',
        [this.cipher.open(saved.raw)],
        async () => {
          await this.assertFundingReserve(applicationId, saved, reader);
          await this.agreement(applicationId);
          await beforeEffect?.();
          await this.current(applicationId);
        },
      );
      if (hash !== saved.hash) throw pending();
      await this.markSubmitted(applicationId, saved);
    } catch {
      // A lost acknowledgement retains the original hash and blocks later nonce admission.
    }
    return { saved, claim, included: false };
  }

  private async markSubmitted(applicationId: string, saved: SetupTransaction) {
    await this.transaction((_r, state) => {
      const current =
        this.setupTransactions(state, applicationId).find(
          (t) => t.id === saved.id,
        ) ?? deny();
      if (
        current.hash !== saved.hash ||
        current.request.requestHash !== saved.request.requestHash
      )
        deny();
      current.submitted = true;
    });
  }

  private async send(
    applicationId: string,
    purpose: string,
    transaction: { to?: string; data?: string; value: string },
    beforeEffect?: () => Promise<void>,
    maximumCostWei?: string,
  ) {
    const reader = await this.reader(applicationId);
    const { fundingAddress, fundingKey, retained } =
      await this.readCurrentInfrastructure(
        applicationId,
        ({ fundingAddress, fundingKey }, state) => ({
          fundingAddress,
          fundingKey,
          retained: this.setupTransactions(state, applicationId).some(
            (t) => t.purpose === purpose,
          ),
        }),
      );
    let prepared: SetupPreparation | undefined;
    if (!retained) {
      const wallet = new Wallet(this.cipher.open(fundingKey));
      if (wallet.address.toLowerCase() !== fundingAddress.toLowerCase()) deny();
      const base = {
        from: wallet.address,
        ...(transaction.to ? { to: transaction.to } : {}),
        data: transaction.data ?? '0x',
        value: toQuantity(BigInt(transaction.value)),
      };
      const [fees, estimate, balance, pendingNonce] = await Promise.all([
        this.networkFees(applicationId),
        this.infrastructureRpc(applicationId, 'eth_estimateGas', [base]),
        reader.call('eth_getBalance', [wallet.address, 'pending']),
        reader.call('eth_getTransactionCount', [wallet.address, 'pending']),
      ]);
      prepared = { fees, estimate, balance, pendingNonce };
    }
    const { saved, claim, included } = await this.exclusive(
      'funding:' + applicationId,
      async () => {
        const needsRecovery = await this.readCurrentInfrastructure(
          applicationId,
          (_record, state) =>
            this.setupTransactions(state, applicationId).some(
              (t) => !t.included && !t.submitted,
            ),
        );
        if (needsRecovery) await this.recoverSetup(applicationId);
        return this.dispatchSetup(
          applicationId,
          purpose,
          transaction,
          beforeEffect,
          prepared,
          maximumCostWei,
        );
      },
    );
    if (included) return saved;
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        if (await this.observeSetup(applicationId, saved, reader, claim))
          return saved;
      } catch (error) {
        if (
          !(error instanceof WalletProviderError) ||
          error.code !== 'wallet_provider_unavailable'
        )
          throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw pending();
  }
  private async observeSetup(
    applicationId: string,
    saved: SetupTransaction,
    reader: RpcReader,
    claim?: import('../domain/attempt-journal.js').WalletAttemptClaim,
  ): Promise<boolean> {
    if (!saved.hash || !saved.raw) return false;
    if (keccak256(this.cipher.open(saved.raw)) !== saved.hash) deny();
    const receipt = (await reader.call('eth_getTransactionReceipt', [
      saved.hash,
    ])) as { status: string; blockNumber: string; blockHash: string } | null;
    if (!receipt) return false;
    const revertedAtomic =
      receipt.status === '0x0' &&
      saved.purpose.startsWith('atomic-order-fill-');
    if (receipt.status !== '0x1' && !revertedAtomic) deny();
    const block = (await reader.call('eth_getBlockByNumber', [
      receipt.blockNumber,
      false,
    ])) as { hash: string } | null;
    if (!block || block.hash !== receipt.blockHash) return false;
    const currentClaim =
      claim ?? (await this.database.journal.read(saved.request));
    const result = {
      kind: 'infrastructure_transaction' as const,
      transactionId: saved.id,
    };
    let settled = false;
    if (
      currentClaim?.state === 'dispatch' &&
      Date.parse(currentClaim.leaseExpiresAt) > Date.now()
    ) {
      await this.database.journal.complete(
        saved.request,
        currentClaim.leaseToken,
        result,
      );
      settled = true;
    } else if (
      currentClaim?.state === 'unknown' ||
      (currentClaim?.state === 'dispatch' &&
        Date.parse(currentClaim.leaseExpiresAt) <= Date.now())
    ) {
      await this.database.reconcileAttempt(
        saved.request,
        result,
        saved.hash,
        async (request, value, evidence) =>
          fingerprint(request) === fingerprint(saved.request) &&
          value.kind === 'infrastructure_transaction' &&
          value.transactionId === saved.id &&
          evidence === saved.hash &&
          (receipt.status === '0x1' || revertedAtomic) &&
          block.hash === receipt.blockHash,
      );
      settled = true;
    } else if (currentClaim?.state === 'succeeded') {
      if (fingerprint(currentClaim.result) !== fingerprint(result)) deny();
      settled = true;
    } else if (currentClaim?.state !== 'pending') deny();
    await this.transaction((_r, state) => {
      const retained =
        this.setupTransactions(state, applicationId).find(
          (t) => t.id === saved.id,
        ) ?? deny();
      if (
        retained.hash !== saved.hash ||
        retained.request.requestHash !== saved.request.requestHash
      )
        deny();
      retained.included = true;
      if (revertedAtomic) retained.reverted = true;
      if (settled) retained.settled = true;
    });
    return true;
  }

  /** Observe other accounts without acquiring their signing authority or rebroadcasting. */
  private async recoverSetup(applicationId: string) {
    const unsettled = await this.readCurrentInfrastructure(
      applicationId,
      (_record, state) =>
        this.setupTransactions(state, applicationId).filter(
          (t) => !t.settled && t.hash,
        ),
    );
    const reader = await this.reader(applicationId);
    for (const saved of unsettled) {
      // Completed historical records may predate the current journal protocol.
      if (saved.request.kind !== 'infrastructure_transaction') {
        if (!saved.included) throw pending();
        continue;
      }
      const claim = await this.database.journal.read(saved.request);
      if (claim?.state === 'succeeded' && saved.included) {
        if (
          claim.result.kind !== 'infrastructure_transaction' ||
          claim.result.transactionId !== saved.id
        )
          deny();
        await this.transaction((_r, state) => {
          this.setupTransactions(state, applicationId).find(
            (t) => t.id === saved.id,
          )!.settled = true;
        });
        continue;
      }
      try {
        const included = await this.observeSetup(
          applicationId,
          saved,
          reader,
          claim ?? undefined,
        );
        if (!included && !saved.submitted && saved.raw) {
          const found = (await reader.call('eth_getTransactionByHash', [
            saved.hash,
          ])) as { hash?: string; from?: string; nonce?: string } | null;
          const exact = Transaction.from(this.cipher.open(saved.raw));
          if (
            found &&
            found.hash === saved.hash &&
            found.from?.toLowerCase() === exact.from?.toLowerCase() &&
            BigInt(found.nonce ?? '-1') === BigInt(exact.nonce)
          )
            await this.markSubmitted(applicationId, saved);
        }
      } catch (error) {
        if (
          !(error instanceof WalletProviderError) ||
          error.code !== 'wallet_provider_unavailable'
        )
          throw error;
      }
    }
  }

  private fundingObservation(applicationId: string): FundingObservation {
    const saved = this.fundingObservations.get(applicationId);
    return saved?.checked_at &&
      Date.now() - Date.parse(saved.checked_at) <=
        fundingRecoveryIntervalMs + 30000
      ? structuredClone(saved)
      : { status: 'checking', message: fundingMessages.checking };
  }
  private fundingObserved(
    applicationId: string,
    status: FundingObservation['status'],
  ) {
    this.fundingObservations.set(applicationId, {
      status,
      message: fundingMessages[status],
      checked_at: new Date().toISOString(),
    });
  }
  private executorAddresses(infrastructure: SafeWalletInfrastructure) {
    const secondary = infrastructure.additionalExecutor;
    const configured = this.config.executionScheduling?.bundlerExecutors;
    return secondary &&
      (secondary.published ||
        configured === 2 ||
        (configured === undefined &&
          this.operatorSetup.getStore()?.applicationId ===
            infrastructure.applicationId))
      ? [infrastructure.executor.address, secondary.address]
      : [infrastructure.executor.address];
  }
  private executorBalances(addresses: readonly string[], reader: RpcReader) {
    return Promise.all(
      addresses.map(async (address) =>
        BigInt(
          String(await reader.call('eth_getBalance', [address, 'latest'])),
        ),
      ),
    );
  }
  private async assertFundingReserve(
    applicationId: string,
    saved: SetupTransaction,
    reader: RpcReader,
  ) {
    const allocation = this.config.safeWallet!.fundingAllocation;
    if (!allocation) return;
    const infrastructure = await this.currentWithSetup(applicationId);
    const funding = BigInt(
      String(
        await reader.call('eth_getBalance', [
          infrastructure.fundingAddress,
          'latest',
        ]),
      ),
    );
    const executors = [infrastructure.executor.address];
    if (infrastructure.additionalExecutor)
      executors.push(infrastructure.additionalExecutor.address);
    const executor = (await this.executorBalances(executors, reader)).reduce(
      (sum, balance) => sum + balance,
      0n,
    );
    const deposit = infrastructure.paymaster
      ? (entryAbi.decodeFunctionResult(
          'balanceOf',
          String(
            await reader.call('eth_call', [
              {
                to: this.domain.entryPoint,
                data: entryAbi.encodeFunctionData('balanceOf', [
                  infrastructure.paymaster.address,
                ]),
              },
              'latest',
            ]),
          ),
        )[0] as bigint)
      : 0n;
    const reserve =
      ((funding + executor + deposit) * BigInt(allocation.reserveBasisPoints) +
        9999n) /
      10000n;
    const held = infrastructure.transactions
      .filter((t) => t.id !== saved.id && !t.included)
      .reduce((sum, t) => sum + BigInt(t.maximumCostWei), 0n);
    if (funding < reserve + held + BigInt(saved.maximumCostWei))
      throw new InfrastructureFundingUnavailable('needs-funding');
  }
  private async replenish(
    applicationId: string,
    force = true,
    minimumDeposit = 0n,
  ) {
    try {
      const state = await this.replenishBalances(
        applicationId,
        force,
        minimumDeposit,
      );
      this.fundingObserved(applicationId, state ?? 'ready');
    } catch (error) {
      this.fundingObserved(
        applicationId,
        error instanceof InfrastructureFundingUnavailable
          ? error.reason
          : 'unavailable',
      );
      throw error;
    }
  }
  private async replenishBalances(
    applicationId: string,
    force = true,
    minimumDeposit = 0n,
  ) {
    await this.recoverSetup(applicationId);
    let infrastructure = await this.currentWithSetup(applicationId);
    const reader = await this.reader(applicationId);
    if (!infrastructure.paymaster) deny();
    for (const saved of infrastructure.transactions.filter(
      (t) =>
        !t.included &&
        (t.purpose.startsWith('paymaster-deposit-') ||
          t.purpose.startsWith('bundler-working-balance-')),
    )) {
      const original = saved.raw
        ? Transaction.from(this.cipher.open(saved.raw))
        : JSON.parse(this.cipher.open(saved.unsigned));
      await this.send(applicationId, saved.purpose, {
        to: original.to!,
        ...(original.data !== '0x' ? { data: original.data } : {}),
        value: original.value.toString(),
      });
    }
    infrastructure = await this.currentWithSetup(applicationId);

    const deposit = entryAbi.decodeFunctionResult(
      'balanceOf',
      String(
        await reader.call('eth_call', [
          {
            to: this.domain.entryPoint,
            data: entryAbi.encodeFunctionData('balanceOf', [
              infrastructure.paymaster!.address,
            ]),
          },
          'latest',
        ]),
      ),
    )[0] as bigint;
    const executors = this.executorAddresses(infrastructure);
    const executorBalances = await this.executorBalances(executors, reader);
    const executorBalance = executorBalances.reduce(
      (sum, balance) => sum + balance,
      0n,
    );
    const weakest = (balances: readonly bigint[]) =>
      balances.reduce((minimum, balance) =>
        balance < minimum ? balance : minimum,
      );
    const configuredTarget = BigInt(
      this.config.safeWallet!.paymasterDepositWei,
    );
    const target =
      minimumDeposit > configuredTarget ? minimumDeposit : configuredTarget;
    const agreement = await this.agreement(applicationId);
    const allocation = this.config.safeWallet!.fundingAllocation;
    const executorTarget = BigInt(
      (allocation
        ? undefined
        : this.refillLimit(infrastructure, agreement.funding_mode === 'balance')
            ?.executorBalanceWei) ?? this.config.safeWallet!.executorBalanceWei,
    );
    const watermark = force ? 10000 : fundingLowWatermarkBps;
    this.fundingMonitor?.observed(applicationId, {
      deposit,
      executor: weakest(executorBalances),
      depositTarget: target,
      executorTarget,
    });
    if (
      !allocation &&
      deposit * 10000n >= target * BigInt(watermark) &&
      weakest(executorBalances) * 10000n >= executorTarget * BigInt(watermark)
    )
      return;
    const fundingBalance = await reader.call('eth_getBalance', [
      infrastructure.fundingAddress,
      'pending',
    ]);
    const remaining =
      this.infrastructureCostLimit(
        infrastructure,
        agreement.funding_mode === 'balance',
        true,
      ) -
      infrastructure.transactions
        .filter((t) => agreement.funding_mode !== 'balance' || !t.included)
        .reduce((sum, t) => sum + BigInt(t.maximumCostWei), 0n);
    const balances = {
      deposit,
      depositTarget: target,
      executor: executorBalances,
      executorTarget,
      funding: BigInt(String(fundingBalance)),
      allowance: remaining > 0n ? remaining : 0n,
    };
    let plan = allocation
      ? percentageFundingPlan(
          {
            deposit,
            executor: executorBalance,
            funding: BigInt(String(fundingBalance)),
            allowance: balances.allowance,
          },
          allocation,
          watermark,
        )
      : infrastructureFundingPlan(balances, watermark);
    const pendingWallets = allocation
      ? await this.transaction((r, state) =>
          matchingRecords(
            state,
            'safeWalletAccounts',
            'applicationId',
            applicationId,
          ).filter(
            (wallet) =>
              wallet.applicationId === applicationId &&
              wallet.status !== 'ready' &&
              !infrastructure.transactions.some(
                (t) =>
                  t.purpose === 'safe-deployment-' + wallet.accountId &&
                  t.included,
              ),
          ),
        )
      : [];
    if (pendingWallets.length > 32)
      throw new WalletProviderError('wallet_provider_unavailable');
    if (
      allocation &&
      (plan.deposit > 0n || plan.executor > 0n || pendingWallets.length > 0)
    ) {
      const fees = await this.networkFees(applicationId);
      let feeReserve = 0n;
      const transfers = [
        ...(plan.deposit > 0n
          ? [
              {
                to: infrastructure.paymaster!.address,
                data: paymasterAbi.encodeFunctionData('deposit'),
                value: toQuantity(plan.deposit),
              },
            ]
          : []),
        ...splitExecutorRefill(plan.executor, executorBalances).flatMap(
          (amount, index) =>
            amount > 0n
              ? [{ to: executors[index], value: toQuantity(amount) }]
              : [],
        ),
      ];
      for (const wallet of pendingWallets) {
        this.assertRecoveryRecipe(wallet);
        const recovery = wallet.recovery;
        if (!recovery)
          throw new WalletProviderError('wallet_provider_unavailable');
        transfers.push({
          to: recovery.factory.address,
          data: safeFactoryInterface.encodeFunctionData(
            'createProxyWithNonce',
            [
              recovery.singleton.address,
              recovery.initializer,
              recovery.saltNonce,
            ],
          ),
          value: '0x0',
        });
      }
      for (const transfer of transfers) {
        const estimate = await this.infrastructureRpc(
          applicationId,
          'eth_estimateGas',
          [
            {
              from: infrastructure.fundingAddress,
              ...transfer,
            },
          ],
        );
        if (
          typeof estimate !== 'string' ||
          !/^0x[0-9a-fA-F]+$/.test(estimate) ||
          BigInt(estimate) <= 0n
        )
          throw new WalletProviderError('wallet_provider_unavailable');
        feeReserve +=
          ((BigInt(estimate) * 12n + 9n) / 10n) * BigInt(fees.maxFeePerGas) +
          BigInt(sponsorshipGas(agreement).l1FeeReserveWei);
      }
      // The retained fee headroom must remain available outside the protected percentage reserve.
      const spendableBasisPoints =
        10000n - BigInt(allocation.reserveBasisPoints);
      feeReserve =
        (feeReserve * 10000n + spendableBasisPoints - 1n) /
        spendableBasisPoints;
      const minimumReserve = BigInt(allocation.feeReserveWei);
      plan = percentageFundingPlan(
        {
          deposit,
          executor: executorBalance,
          funding: BigInt(String(fundingBalance)),
          allowance: balances.allowance,
        },
        {
          ...allocation,
          feeReserveWei: (feeReserve > minimumReserve
            ? feeReserve
            : minimumReserve
          ).toString(),
        },
        watermark,
      );
    }
    // Percentage allocations retain their approved split and reserve; never borrow from them to meet admission.
    if (deposit + plan.deposit < minimumDeposit)
      throw new InfrastructureFundingUnavailable('needs-funding');
    this.fundingObserved(applicationId, plan.status);
    if (plan.status === 'needs-funding' || plan.status === 'limit-reached')
      throw new InfrastructureFundingUnavailable(plan.status);
    if (plan.deposit > 0n)
      await this.send(
        applicationId,
        'paymaster-deposit-' +
          infrastructure.transactions.filter((t) =>
            t.purpose.startsWith('paymaster-deposit-'),
          ).length,
        {
          to: infrastructure.paymaster!.address,
          data: paymasterAbi.encodeFunctionData('deposit'),
          value: plan.deposit.toString(),
        },
      );
    // A deposit transaction can take several blocks while the executors spend.
    const currentExecutorBalances =
      plan.deposit > 0n
        ? await this.executorBalances(executors, reader)
        : executorBalances;
    const topUps = allocation
      ? splitExecutorRefill(plan.executor, executorBalances)
      : fixedExecutorRefills(
          currentExecutorBalances,
          executorTarget,
          watermark,
        );
    let fundingStep = infrastructure.transactions.filter((transaction) =>
      transaction.purpose.startsWith('bundler-working-balance-'),
    ).length;
    for (const [index, amount] of topUps.entries()) {
      if (amount === 0n) continue;
      await this.send(
        applicationId,
        'bundler-working-balance-' + fundingStep++,
        {
          to: executors[index],
          value: amount.toString(),
        },
      );
    }
    const funded = currentExecutorBalances.map(
      (balance, index) => balance + topUps[index],
    );
    this.fundingMonitor?.observed(applicationId, {
      deposit: deposit + plan.deposit,
      executor: weakest(funded),
      depositTarget: allocation ? deposit + plan.deposit : target,
      executorTarget: allocation
        ? funded.reduce((sum, balance) => sum + balance, 0n) /
          BigInt(executors.length)
        : executorTarget,
    });
    if (allocation) return plan.status;
  }
  private async acceptance(applicationId: string): Promise<Safe4337Acceptance> {
    const paymaster = await this.readCurrentInfrastructure(
      applicationId,
      (record) => record.paymaster ?? deny(),
    );
    return {
      profile: 'safe-4337-module-0.3.0-v07',
      domain: this.domain,
      entryPoint: this.config.safeWallet!.entryPoint,
      module: this.config.safeWallet!.module,
      paymaster,
      genesisHash: this.config.safeWallet!.genesisHash,
      rpcVerification: this.resources.rpcVerification,
      aggregateReads: true,
      observationRpcUrls: await this.resources.rpcEndpoints(
        applicationId,
        'rpc-observation',
      ),
      rpcUrls: await this.resources.rpcEndpoints(applicationId),
    };
  }
  private assertRecoveryRecipe(wallet: SafeWalletAccount) {
    if (
      wallet.initialization &&
      wallet.initialization.initializer !==
        atomicSafeInitializer(
          wallet.signer.address,
          wallet.recovery?.module.address ??
            this.config.safeWallet!.module.address,
        )
    )
      deny();
    if (
      wallet.recovery &&
      (wallet.recovery.owner.toLowerCase() !==
        wallet.signer.address.toLowerCase() ||
        wallet.recovery.initializer !== wallet.initialization?.initializer ||
        wallet.recovery.address.toLowerCase() !==
          wallet.binding.address.toLowerCase() ||
        predictSafeAddress(wallet.recovery).toLowerCase() !==
          wallet.binding.address.toLowerCase() ||
        JSON.stringify(wallet.recovery.factory) !==
          JSON.stringify(this.config.safeProvisioning!.factory) ||
        JSON.stringify(wallet.recovery.singleton) !==
          JSON.stringify(this.config.safeProvisioning!.singleton) ||
        wallet.recovery.proxyCodeHash !==
          this.config.safeProvisioning!.proxyCodeHash ||
        JSON.stringify(wallet.execution?.module ?? wallet.recovery.module) !==
          JSON.stringify(this.config.safeWallet!.module) ||
        JSON.stringify(
          wallet.execution?.entryPoint ?? wallet.recovery.entryPoint,
        ) !== JSON.stringify(this.config.safeWallet!.entryPoint))
    )
      deny();
  }
  /** Retain a reviewed transport transition without changing equivalent contract-call consent. */
  async registerEntryPointTransition(
    context: AuthorityContext,
    target: { entryPoint: PinnedContract; module: PinnedContract },
    authorizeMaintenance: () => Promise<void>,
  ) {
    await authorizeMaintenance();
    if (
      this.domain.entryPointVersion !== '0.7' ||
      entryPointVersion(target.entryPoint.address) !== '0.9'
    )
      deny();
    const policy = this.onboarding.accessPolicy(context.principal);
    if (!policy.action_policy_revision) deny();
    await this.transaction((_r, state) => {
      const binding = getRecord(state, 'deploymentBindings', 'service-v1');
      const transition = {
        from: {
          entryPoint: this.config.safeWallet!.entryPoint,
          module: this.config.safeWallet!.module,
        },
        to: structuredClone(target),
        actionPolicyRevision: policy.action_policy_revision!,
        policyBinding: executionPolicyBinding(this.config),
      };
      if (
        binding.executionTransition &&
        fingerprint(binding.executionTransition) !== fingerprint(transition)
      )
        deny();
      binding.executionTransition = transition;
    });
  }
  private async migrateConfigured(
    context: AuthorityContext,
    accountId: string,
  ) {
    if (this.domain.entryPointVersion !== '0.9') return;
    const saved = await this.onboarding.store.transaction((state) => ({
      wallet: getRecord(state, 'safeWalletAccounts', accountId),
      transition: getRecord(state, 'deploymentBindings', 'service-v1')
        ?.executionTransition,
    }));
    if (
      !saved.wallet ||
      !saved.transition ||
      !transitionMatches(this.config, saved.transition) ||
      fingerprint(saved.wallet.execution ?? null) ===
        fingerprint(saved.transition.to)
    )
      return;
    await this.migrateEntryPoint(
      context,
      accountId,
      saved.transition.to,
      async () => {
        const transition = await this.onboarding.store.transaction(
          (state) =>
            getRecord(state, 'deploymentBindings', 'service-v1')
              ?.executionTransition,
        );
        if (!transition || !transitionMatches(this.config, transition)) deny();
      },
    );
  }
  /** Operator-installed plan only; no HTTP route accepts migration targets or signing payloads. */
  async migrateEntryPoint(
    context: AuthorityContext,
    accountId: string,
    target: { entryPoint: PinnedContract; module: PinnedContract },
    authorizeMaintenance: () => Promise<void>,
  ) {
    target = structuredClone(target);
    if (
      entryPointVersion(target.entryPoint.address) !== '0.9' ||
      typeof authorizeMaintenance !== 'function'
    )
      deny();
    const applicationId = runtimeApplicationId(
      context.principal.issuer,
      context.principal.clientId,
    );
    return this.exclusive('entrypoint-migration:' + accountId, async () => {
      const authority = async () => {
        await authorizeMaintenance();
        return this.onboarding.withAccountAccess(
          context.principal,
          accountId,
          'contracts:request',
          (state, grant) => {
            const wallet = getRecord(state, 'safeWalletAccounts', accountId);
            const request = getRecord(state, 'requests', grant.requestId);
            if (
              !wallet ||
              wallet.applicationId !== applicationId ||
              wallet.owner !== grant.owner ||
              wallet.status !== 'ready' ||
              request?.sharing ||
              request?.membership ||
              wallet.ownerAdministration?.pending ||
              wallet.ownerAdministration?.status === 'suspended'
            )
              deny();
            for (const batch of matchingRecords(
              state,
              'userOperationBatches',
              'input.account_id',
              accountId,
            )) {
              if (!['complete', 'failed', 'expired'].includes(batch.stage))
                throw pending();
              const execution =
                batch.operationId &&
                getRecord(state, 'userOperationExecutions', batch.operationId);
              if (
                execution &&
                !['finalized', 'expired'].includes(execution.observation.state)
              )
                throw pending();
            }
            return wallet;
          },
        );
      };
      const wallet = await authority();
      if (wallet.initialization && !wallet.recovery)
        await this.recoveryManifest(context, accountId);
      if (
        wallet.binding.ownerPolicy &&
        (wallet.binding.ownerPolicy.threshold !== 1 ||
          wallet.binding.ownerPolicy.owners.length !== 1)
      )
        deny();
      const configured = await this.acceptance(applicationId);
      const retained = await this.onboarding.store.transaction(
        (state) =>
          getRecord(state, 'deploymentBindings', 'service-v1')
            ?.executionTransition,
      );
      const source =
        retained && transitionMatches(this.config, retained)
          ? retained.from
          : { entryPoint: configured.entryPoint, module: configured.module };
      const previous = {
        ...configured,
        ...source,
        domain: {
          ...configured.domain,
          entryPoint: source.entryPoint.address,
          entryPointVersion: entryPointVersion(source.entryPoint.address),
        },
      };
      const next = {
        ...previous,
        ...target,
        domain: {
          ...previous.domain,
          entryPoint: target.entryPoint.address,
          entryPointVersion: '0.9' as const,
        },
      };
      const intent = {
        account: wallet.binding,
        multiSend: this.config.approvedCalls!.policy.multiSend,
        calls: [],
        contracts: [],
      };
      const record = async () => {
        await authority();
        await this.transaction((_r, state) => {
          getRecord(state, 'safeWalletAccounts', accountId).execution =
            structuredClone(target);
        });
      };
      try {
        await new Safe4337Verifier(next, this.request).verify(
          intent,
          wallet.signer.address,
        );
        await record();
        return;
      } catch {
        /* Only a complete proof of the old configuration permits a migration. */
      }
      await new Safe4337Verifier(previous, this.request).verify(
        intent,
        wallet.signer.address,
      );
      const reader = await this.reader(applicationId);
      await Promise.all([
        this.pin(reader, target.module),
        this.pin(reader, target.entryPoint),
      ]);
      const moduleAbi = new Interface([
        'function SUPPORTED_ENTRYPOINT() view returns(address)',
      ]);
      const supported = moduleAbi.decodeFunctionResult(
        'SUPPORTED_ENTRYPOINT',
        String(
          await reader.call('eth_call', [
            {
              to: target.module.address,
              data: moduleAbi.encodeFunctionData('SUPPORTED_ENTRYPOINT'),
            },
            'latest',
          ]),
        ),
      )[0];
      if (
        String(supported).toLowerCase() !==
        target.entryPoint.address.toLowerCase()
      )
        deny();
      const nonce = configAbi
        .decodeFunctionResult(
          'nonce',
          String(
            await reader.call('eth_call', [
              {
                to: wallet.binding.address,
                data: configAbi.encodeFunctionData('nonce'),
              },
              'latest',
            ]),
          ),
        )[0]
        .toString();
      const purpose = 'entrypoint-09-' + accountId;
      const stored = await this.transaction((r) => {
        const signatures = (r.safeWalletInfrastructure![
          applicationId
        ].setupSignatures ??= {});
        const existing = signatures[purpose];
        if (existing) return existing;
        const input: EntryPointMigrationInput = {
          wallet: wallet.binding.address,
          owner: wallet.signer.address,
          previousModule: previous.module.address,
          module: target.module.address,
          multiSend: intent.multiSend.address,
          nonce,
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
          id: randomUUID(),
          network: this.config.network,
        };
        return (signatures[purpose] = {
          action: entryPointMigrationAction(input),
          attemptId: randomUUID(),
          state: 'prepared',
        });
      });
      const input: EntryPointMigrationInput = {
        wallet: wallet.binding.address,
        owner: wallet.signer.address,
        previousModule: previous.module.address,
        module: target.module.address,
        multiSend: intent.multiSend.address,
        nonce,
        expiresAt: stored.action.expires_at,
        id: stored.action.action_id,
        network: this.config.network,
      };
      if (
        fingerprint(entryPointMigrationAction(input)) !==
          fingerprint(stored.action) ||
        Date.parse(stored.action.expires_at) <= Date.now()
      )
        deny();
      let signature: string;
      if (stored.state === 'signed' && stored.signature)
        signature = this.cipher.open(stored.signature);
      else {
        await this.transaction((r) => {
          const phase =
            r.safeWalletInfrastructure![applicationId].setupSignatures![
              purpose
            ];
          if (phase.state !== 'prepared') throw pending();
          phase.state = 'dispatch';
        });
        await authority();
        signature = await this.backend.signTypedData(
          wallet.signer,
          stored.action,
          stored.attemptId,
        );
        await this.transaction((r) => {
          const phase =
            r.safeWalletInfrastructure![applicationId].setupSignatures![
              purpose
            ];
          if (
            phase.state !== 'dispatch' ||
            phase.action.payload_hash !== stored.action.payload_hash
          )
            deny();
          phase.signature = this.seal(
            applicationId,
            purpose + '-signature',
            signature,
          );
          phase.state = 'signed';
        });
      }
      await this.send(
        applicationId,
        purpose,
        {
          to: wallet.binding.address,
          data: entryPointMigrationCallData(input, stored.action, signature),
          value: '0',
        },
        async () => {
          await authority();
          await new Safe4337Verifier(previous, this.request).verify(
            intent,
            wallet.signer.address,
          );
        },
      );
      await new Safe4337Verifier(next, this.request).verify(
        intent,
        wallet.signer.address,
      );
      await record();
    });
  }
  async provision(context: AuthorityContext, accountId: string) {
    const applicationId = runtimeApplicationId(
      context.principal.issuer,
      context.principal.clientId,
    );
    await this.agreement(applicationId);
    await this.migrateConfigured(context, accountId);
    const work = async () => {
      const authority = async () =>
        this.onboarding.withProvisionAccess(
          context.principal,
          accountId,
          (s, grant) => ({
            owner: grant.owner,
            account: getRecord(s, 'accounts', accountId),
            shared: Boolean(
              (grant.requestId &&
                getRecord(s, 'requests', grant.requestId)?.sharing) ||
              (grant.requestId &&
                getRecord(s, 'requests', grant.requestId)?.membership),
            ),
          }),
        );
      const current = await authority();
      const retainedWallet = await this.transaction((r, state) =>
        getRecord(state, 'safeWalletAccounts', accountId),
      );
      if (
        current.shared &&
        (!retainedWallet || retainedWallet.status !== 'ready')
      )
        deny();
      if (retainedWallet && retainedWallet.applicationId !== applicationId) {
        if (
          retainedWallet.owner !== current.owner ||
          retainedWallet.status !== 'ready'
        )
          deny();
        await this.onboarding.withAccountAccess(
          context.principal,
          accountId,
          'contracts:request',
          (state) => {
            if (
              !this.onboarding.hasSharedWalletAccess(
                state,
                applicationId,
                accountId,
              )
            )
              deny();
          },
        );
        this.assertRecoveryRecipe(retainedWallet);
        await this.current(applicationId);
        await this.publishBundler(applicationId);
        await authority();
        return {
          account_id: accountId,
          address: retainedWallet.binding.address,
        };
      }
      if (retainedWallet) {
        if (
          retainedWallet.owner !== current.owner ||
          retainedWallet.applicationId !== applicationId
        )
          deny();
        this.assertRecoveryRecipe(retainedWallet);
      }
      await this.recoverSetup(applicationId);
      const infrastructure = await this.currentWithSetup(applicationId);
      for (const saved of infrastructure.transactions.filter(
        (t) =>
          !t.included &&
          ['safe-deployment-', 'enableModule-', 'setFallbackHandler-'].some(
            (prefix) => t.purpose === prefix + accountId,
          ),
      )) {
        const original = JSON.parse(this.cipher.open(saved.unsigned));
        await this.send(
          applicationId,
          saved.purpose,
          {
            ...(original.to ? { to: original.to } : {}),
            ...(original.data ? { data: original.data } : {}),
            value: original.value,
          },
          async () => {
            await authority();
          },
        );
      }
      await this.transaction((r, state) => {
        const existing = getRecord(state, 'safeWalletAccounts', accountId);
        if (existing) {
          if (
            existing.owner !== current.owner ||
            existing.applicationId !== applicationId
          )
            deny();
          return;
        }
        const accepted = r.obligations?.records[applicationId + ':sponsorship']
          ?.value as ApplicationObligations['sponsorship'];
        if (
          recordCount(
            state,
            'safeWalletAccounts',
            'applicationId',
            applicationId,
          ) >= (accepted.maximum_execution_accounts ?? 0)
        )
          deny();
        const signer = {
          accountId,
          address: current.account.address ?? deny(),
        };
        putRecord(state, 'safeWalletAccounts', accountId, {
          applicationId,
          accountId,
          owner: current.owner,
          signer,
          binding: {
            accountId,
            address: ZeroAddress,
            codeHash: this.config.safeProvisioning!.proxyCodeHash,
            singleton: this.config.safeProvisioning!.singleton,
          },
          status: 'prepared',
          initialization: {
            profile: 'atomic-4337-v1',
            initializer: atomicSafeInitializer(
              signer.address,
              this.config.safeWallet!.module.address,
            ),
          },
        });
      });
      let wallet = await this.transaction((r, state) =>
        getRecord(state, 'safeWalletAccounts', accountId),
      );
      this.assertRecoveryRecipe(wallet);
      if (wallet.status !== 'ready') {
        const reader = await this.reader(applicationId);
        await Promise.all([
          this.pin(reader, this.config.safeProvisioning!.factory),
          this.pin(reader, this.config.safeProvisioning!.singleton),
          ...(wallet.initialization
            ? [
                this.pin(reader, safeModuleSetup),
                this.pin(reader, this.config.safeWallet!.module),
              ]
            : []),
        ]);
      }
      if (wallet.binding.address === ZeroAddress) {
        const reader = await this.reader(applicationId);
        const initializer =
          wallet.initialization?.initializer ??
          safeSetupInterface.encodeFunctionData('setup', [
            [wallet.signer.address],
            1,
            ZeroAddress,
            '0x',
            ZeroAddress,
            ZeroAddress,
            0,
            ZeroAddress,
          ]);
        const salt = BigInt(
          fingerprint(['safe-wallet', applicationId, accountId]).replace(
            /^/,
            '0x',
          ),
        );
        const data = safeFactoryInterface.encodeFunctionData(
          'createProxyWithNonce',
          [this.config.safeProvisioning!.singleton.address, initializer, salt],
        );
        const creation = await reader.call('eth_call', [
          {
            to: this.config.safeProvisioning!.factory.address,
            data: safeFactoryInterface.encodeFunctionData('proxyCreationCode'),
          },
          'latest',
        ]);
        const proxyCreationCode = String(
          safeFactoryInterface.decodeFunctionResult(
            'proxyCreationCode',
            String(creation),
          )[0],
        );
        const recovery = wallet.initialization
          ? createSafeRecoveryManifest({
              config: this.config.safeProvisioning!,
              owner: wallet.signer.address,
              module: this.config.safeWallet!.module,
              entryPoint: this.config.safeWallet!.entryPoint,
              saltNonce: salt.toString(),
              proxyCreationCode,
            })
          : undefined;
        const address = predictSafeAddress({
          factory: this.config.safeProvisioning!.factory,
          singleton: this.config.safeProvisioning!.singleton,
          initializer,
          saltNonce: salt.toString(),
          proxyCreationCode,
        });
        await this.transaction((r, state) => {
          const saved = getRecord(state, 'safeWalletAccounts', accountId);
          saved.binding.address = address;
          if (recovery) saved.recovery = recovery;
        });
        await this.send(
          applicationId,
          'safe-deployment-' + accountId,
          {
            to: this.config.safeProvisioning!.factory.address,
            data,
            value: '0',
          },
          async () => {
            await authority();
          },
        );
        wallet = await this.transaction((r, state) =>
          getRecord(state, 'safeWalletAccounts', accountId),
        );
      }
      if (
        wallet.initialization &&
        !(await this.currentWithSetup(applicationId)).transactions.some(
          (t) => t.purpose === 'safe-deployment-' + accountId && t.included,
        )
      ) {
        await this.send(
          applicationId,
          'safe-deployment-' + accountId,
          {
            to: this.config.safeProvisioning!.factory.address,
            data: safeFactoryInterface.encodeFunctionData(
              'createProxyWithNonce',
              [
                this.config.safeProvisioning!.singleton.address,
                wallet.initialization.initializer,
                BigInt(
                  '0x' + fingerprint(['safe-wallet', applicationId, accountId]),
                ),
              ],
            ),
            value: '0',
          },
          async () => {
            await authority();
          },
        );
      }
      const reader = await this.reader(applicationId);
      if (
        !wallet.initialization &&
        wallet.status !== 'ready' &&
        (await reader.call('eth_getCode', [
          wallet.binding.address,
          'latest',
        ])) === '0x'
      ) {
        await Promise.all([
          this.pin(reader, this.config.safeProvisioning!.factory),
          this.pin(reader, this.config.safeProvisioning!.singleton),
        ]);
        const initializer = safeSetupInterface.encodeFunctionData('setup', [
          [wallet.signer.address],
          1,
          ZeroAddress,
          '0x',
          ZeroAddress,
          ZeroAddress,
          0,
          ZeroAddress,
        ]);
        const salt = BigInt(
          '0x' + fingerprint(['safe-wallet', applicationId, accountId]),
        );
        const data = safeFactoryInterface.encodeFunctionData(
          'createProxyWithNonce',
          [this.config.safeProvisioning!.singleton.address, initializer, salt],
        );
        await this.send(
          applicationId,
          'safe-deployment-' + accountId,
          {
            to: this.config.safeProvisioning!.factory.address,
            data,
            value: '0',
          },
          async () => {
            await authority();
          },
        );
      }
      if (!wallet.initialization && wallet.status !== 'ready')
        await this.configureAccount(applicationId, wallet, authority);
      const acceptance = await this.acceptance(applicationId);
      // The shared head can predate the deployment or module setup just verified.
      await new Safe4337Verifier(acceptance, this.request, 'fresh').verify(
        {
          account: wallet.binding,
          multiSend: this.config.approvedCalls!.policy.multiSend,
          calls: [],
          contracts: [],
        },
        wallet.signer.address,
      );
      await authority();
      await this.transaction((r, state) => {
        getRecord(state, 'safeWalletAccounts', accountId).status = 'ready';
      });
      await this.publishBundler(applicationId);

      return { account_id: accountId, address: wallet.binding.address };
    };
    return this.prepare(() =>
      this.exclusive('provision:' + applicationId + ':' + accountId, work),
    );
  }
  /** Read or reconstruct the original atomic deployment recipe under current account authority. */
  async recoveryManifest(
    context: AuthorityContext,
    accountId: string,
  ): Promise<SafeRecoveryManifest> {
    const access = () =>
      this.onboarding.withAccountAccess(
        context.principal,
        accountId,
        'contracts:request',
        () => undefined,
      );
    await access();
    const applicationId = runtimeApplicationId(
      context.principal.issuer,
      context.principal.clientId,
    );
    const wallet = await this.transaction((r, state) =>
      getRecord(state, 'safeWalletAccounts', accountId),
    );
    if (
      !wallet ||
      wallet.applicationId !== applicationId ||
      !wallet.initialization
    )
      deny();
    if (
      wallet.ownerAdministration?.pending ||
      wallet.ownerAdministration?.status === 'suspended' ||
      (wallet.binding.ownerPolicy &&
        (wallet.binding.ownerPolicy.owners.length !== 1 ||
          wallet.binding.ownerPolicy.threshold !== 1))
    )
      deny();
    await new Safe4337Verifier(
      await this.acceptance(applicationId),
      this.request,
    ).verify(
      {
        account: wallet.binding,
        multiSend: this.config.approvedCalls!.policy.multiSend,
        calls: [],
        contracts: [],
      },
      wallet.signer.address,
    );
    if (wallet.recovery) return structuredClone(wallet.recovery);
    const original = (
      await this.currentWithSetup(applicationId)
    ).transactions.find((t) => t.purpose === 'safe-deployment-' + accountId);
    if (!original) deny();
    const unsigned = JSON.parse(this.cipher.open(original.unsigned));
    if (
      unsigned.to?.toLowerCase() !==
      this.config.safeProvisioning!.factory.address.toLowerCase()
    )
      deny();
    const decoded = safeFactoryInterface.decodeFunctionData(
      'createProxyWithNonce',
      unsigned.data,
    );
    if (
      decoded[0].toLowerCase() !==
        this.config.safeProvisioning!.singleton.address.toLowerCase() ||
      decoded[1] !== wallet.initialization.initializer
    )
      deny();
    const reader = await this.reader(applicationId);
    await this.pin(reader, this.config.safeProvisioning!.factory);
    const creation = await reader.call('eth_call', [
      {
        to: unsigned.to,
        data: safeFactoryInterface.encodeFunctionData('proxyCreationCode'),
      },
      'latest',
    ]);
    const manifest = createSafeRecoveryManifest({
      config: this.config.safeProvisioning!,
      owner: wallet.signer.address,
      module: this.config.safeWallet!.module,
      entryPoint: this.config.safeWallet!.entryPoint,
      saltNonce: decoded[2].toString(),
      proxyCreationCode: String(
        safeFactoryInterface.decodeFunctionResult(
          'proxyCreationCode',
          String(creation),
        )[0],
      ),
    });
    if (
      manifest.initializer !== decoded[1] ||
      manifest.address.toLowerCase() !== wallet.binding.address.toLowerCase()
    )
      deny();
    await access();
    await this.transaction((r, state) => {
      getRecord(state, 'safeWalletAccounts', accountId).recovery = manifest;
    });
    return structuredClone(manifest);
  }
  private async configureAccount(
    applicationId: string,
    wallet: SafeWalletAccount,
    authority: () => Promise<unknown>,
  ) {
    const reader = await this.reader(applicationId);
    await Promise.all([
      this.pin(reader, wallet.binding),
      this.pin(reader, wallet.binding.singleton),
      this.pin(reader, this.config.safeWallet!.module),
    ]);
    for (const method of ['enableModule', 'setFallbackHandler'] as const) {
      await authority();
      const call = async (name: string, args: unknown[] = []) =>
        configAbi.decodeFunctionResult(
          name,
          String(
            await reader.call('eth_call', [
              {
                to: wallet.binding.address,
                data: configAbi.encodeFunctionData(name, args),
              },
              'latest',
            ]),
          ),
        );
      const [owners, threshold, singleton, version, modules] =
        await Promise.all([
          call('getOwners'),
          call('getThreshold'),
          call('masterCopy'),
          call('VERSION'),
          call('getModulesPaginated', [sentinel, 2]),
        ]);
      if (
        owners[0].length !== 1 ||
        String(owners[0][0]).toLowerCase() !==
          wallet.signer.address.toLowerCase() ||
        threshold[0] !== 1n ||
        String(singleton[0]).toLowerCase() !==
          wallet.binding.singleton.address.toLowerCase() ||
        version[0] !== '1.4.1' ||
        String(modules[1]).toLowerCase() !== sentinel ||
        modules[0].length > 1 ||
        (modules[0].length === 1 &&
          String(modules[0][0]).toLowerCase() !==
            this.config.safeWallet!.module.address.toLowerCase())
      )
        deny();
      const [rawHandler, guard] = await Promise.all([
        reader.call('eth_getStorageAt', [
          wallet.binding.address,
          keccak256(
            new TextEncoder().encode('fallback_manager.handler.address'),
          ),
          'latest',
        ]),
        reader.call('eth_getStorageAt', [
          wallet.binding.address,
          keccak256(new TextEncoder().encode('guard_manager.guard.address')),
          'latest',
        ]),
      ]);
      const handler = String(rawHandler);
      const expected =
        '0x' +
        '0'.repeat(24) +
        this.config.safeWallet!.module.address.slice(2).toLowerCase();
      const zero = '0x' + '0'.repeat(64);
      if (handler !== zero && handler !== expected) deny();
      if (guard !== zero) deny();
      if (
        (method === 'enableModule' && modules[0].length === 1) ||
        (method === 'setFallbackHandler' && handler === expected)
      )
        continue;
      const nonce = String((await call('nonce'))[0]);
      const data = configAbi.encodeFunctionData(method, [
        this.config.safeWallet!.module.address,
      ]);
      const action = moduleSetupAction(
        wallet.binding.address,
        wallet.signer.address,
        this.config.safeWallet!.module.address,
        method,
        nonce,
        new Date(Date.now() + 300000).toISOString(),
        randomUUID(),
        this.config.network,
      );
      await authority();
      const purpose = method + '-' + wallet.accountId;
      const stored = await this.transaction((r) => {
        const signatures = (r.safeWalletInfrastructure![
          applicationId
        ].setupSignatures ??= {});
        const existing = signatures[purpose];
        if (existing && existing.action.payload_hash !== action.payload_hash)
          deny();
        return (signatures[purpose] ??= {
          action,
          attemptId: randomUUID(),
          state: 'prepared',
        });
      });
      if (Date.parse(stored.action.expires_at) <= Date.now()) deny();
      let signature: string;
      if (stored.state === 'signed' && stored.signature)
        signature = this.cipher.open(stored.signature);
      else {
        await this.transaction((r) => {
          const phase =
            r.safeWalletInfrastructure![applicationId].setupSignatures![
              purpose
            ];
          if (phase.state !== 'prepared') throw pending();
          phase.state = 'dispatch';
        });
        await authority();
        signature = await this.backend.signTypedData(
          wallet.signer,
          stored.action,
          stored.attemptId,
        );
        await this.transaction((r) => {
          const phase =
            r.safeWalletInfrastructure![applicationId].setupSignatures![
              purpose
            ];
          if (
            phase.state !== 'dispatch' ||
            phase.action.payload_hash !== stored.action.payload_hash
          )
            deny();
          phase.signature = this.seal(
            applicationId,
            purpose + '-signature',
            signature,
          );
          phase.state = 'signed';
        });
      }
      await this.send(
        applicationId,
        method + '-' + wallet.accountId,
        {
          to: wallet.binding.address,
          data: moduleSetupCallData(
            stored.action,
            signature,
            wallet.binding.address,
            this.config.safeWallet!.module.address,
          ),
          value: '0',
        },
        async () => {
          await authority();
        },
      );
    }
  }
  private async publishBundler(applicationId: string) {
    return this.exclusive('publication:' + applicationId, () =>
      this.writeBundler(applicationId),
    );
  }
  private bundlerApplicationId(applicationId: string) {
    return this.database.networkScope
      ? fingerprint([
          'network-bundler-v1',
          this.database.networkScope,
          applicationId,
        ])
      : applicationId;
  }
  private assertReportRevision(state: ProviderState) {
    if (
      getRecord(state, 'deploymentBindings', 'service-v1')?.activeRevision !==
      this.actions.revision
    )
      deny();
  }
  private async *applicationWalletPages(applicationId: string) {
    yield* recordPages(
      this.onboarding.store,
      'safeWalletAccounts',
      (_state, wallet) => (wallet.status === 'ready' ? wallet : undefined),
      (state) => this.assertReportRevision(state),
      'applicationId',
      applicationId,
    );
    const app = this.config.policy.applications.find(
      (app) => runtimeApplicationId(app.issuer, app.clientId) === applicationId,
    );
    if (!app) return;
    yield* recordPages(
      this.onboarding.store,
      'grants',
      (state, grant) => {
        if (
          grant.caller.issuer !== app.issuer ||
          !this.onboarding.hasSharedWalletAccess(
            state,
            applicationId,
            grant.accountId,
          )
        )
          return undefined;
        const wallet = getRecord(state, 'safeWalletAccounts', grant.accountId);
        return wallet?.status === 'ready' ? wallet : undefined;
      },
      (state) => this.assertReportRevision(state),
      'caller.clientId',
      app.clientId,
    );
  }
  private async writeBundler(applicationId: string) {
    const infrastructure = await this.readCurrentInfrastructure(
        applicationId,
        ({ paymaster, executor, additionalExecutor }) => ({
          paymaster,
          executor,
          additionalExecutor,
        }),
      ),
      urls = await this.resources.rpcEndpoints(applicationId);
    if (!infrastructure.paymaster) deny();
    const root = resolve(
      this.directory,
      this.config.safeWallet!.runtimeDirectory,
    );
    await mkdir(root, { recursive: true, mode: 0o700 });
    const path = resolve(
      root,
      this.bundlerApplicationId(applicationId) + '.json',
    );
    const temporary = path + '.tmp';
    const file = await open(temporary, 'w', 0o600);
    let complete = false;
    try {
      const header = JSON.stringify({
        applicationId: this.bundlerApplicationId(applicationId),
        authorization: this.authorization,
        entryPoint: this.domain.entryPoint,
        paymaster: infrastructure.paymaster!.address,
        executorKey: this.cipher.open(infrastructure.executor.key),
        ...(infrastructure.additionalExecutor?.published
          ? {
              additionalExecutorKey: this.cipher.open(
                infrastructure.additionalExecutor.key,
              ),
            }
          : {}),
        chainId: this.domain.chainId,
        genesisHash: this.config.safeWallet!.genesisHash,
        rpcUrls: urls,
      });
      await file.writeFile(header.slice(0, -1) + ',"accounts":[');
      const seen = new Set<string>();
      let first = true;
      for await (const page of this.applicationWalletPages(applicationId)) {
        const addresses: string[] = [];
        for (const wallet of page) {
          const address = wallet.binding.address;
          if (!seen.has(address)) {
            seen.add(address);
            addresses.push(address);
          }
        }
        if (!addresses.length) continue;
        await file.writeFile(
          (first ? '' : ',') + JSON.stringify(addresses).slice(1, -1),
        );
        first = false;
      }
      await file.writeFile(']}');
      await file.close();
      await this.readCurrentInfrastructure(applicationId, () => undefined);
      await rename(temporary, path);
      complete = true;
      return seen;
    } finally {
      await file.close();
      if (!complete) await rm(temporary, { force: true });
    }
  }

  private transport(applicationId: string): typeof fetch {
    return (async (url, init) => {
      if (
        String(url) !==
        internalBundler + '/rpc/' + this.bundlerApplicationId(applicationId)
      )
        return this.request(url, init);
      return this.request(
        'http://bundler:3000/rpc/' + this.bundlerApplicationId(applicationId),
        init,
      );
    }) as typeof fetch;
  }
  private async readFundingSnapshot(
    applicationId: string,
  ): Promise<import('./funding.js').FundingSnapshot> {
    const paymaster = await this.readCurrentInfrastructure(
      applicationId,
      (record) => record.paymaster?.address ?? deny(),
    );
    const reader = await this.reader(applicationId);
    const application =
      this.config.policy.applications.find(
        (a) => runtimeApplicationId(a.issuer, a.clientId) === applicationId,
      ) ?? deny();
    const budgetId = applicationGasBudgetId(
      this.onboarding.policy.provider.origin,
      application.issuer,
      application.clientId,
      this.database.networkScope,
    );
    return this.fundingReconciler.read(
      budgetId,
      () =>
        this.fundingDeposits.read(
          reader,
          applicationId,
          this.domain.entryPoint,
          paymaster,
        ),
      reader,
    );
  }

  private configGas() {
    return {
      callGasLimit: '0x493e0',
      verificationGasLimit: '0x493e0',
      preVerificationGas: '0x493e0',
    };
  }
  private ownersService() {
    return new SafeOwnerAdministration(
      this.actions,
      this.database,
      this.config.approvedCalls!.policy.multiSend,
      (applicationId) => this.acceptance(applicationId),
      (applicationId, accountId) => this.driver(applicationId, accountId),
      this.request,
    );
  }
  async ownerPolicy(principal: VerifiedPrincipal, accountId: string) {
    return this.ownersService().read(principal, accountId);
  }
  async changeOwners(
    context: AuthorityContext,
    accountId: string,
    input: { expected_policy_revision: string; change: SafeOwnerChange },
  ) {
    return this.exclusive('owners:' + accountId, () =>
      this.ownersService().change(context, accountId, input),
    );
  }
  async signingDriver(principal: VerifiedPrincipal, accountId: string) {
    await this.onboarding.withAccountAccess(
      principal,
      accountId,
      'account:read',
      () => true,
    );
    return this.driver(
      runtimeApplicationId(principal.issuer, principal.clientId),
      accountId,
    );
  }
  async driver(applicationId: string, accountId: string) {
    return this.loadDriver(applicationId, accountId);
  }
  private loadDriver(
    applicationId: string,
    accountId: string,
    startupPublications?: Map<string, ReadonlySet<string>>,
  ) {
    return this.exclusive('driver:' + applicationId + ':' + accountId, () =>
      this.currentDriver(applicationId, accountId, startupPublications),
    );
  }
  private async currentDriver(
    applicationId: string,
    accountId: string,
    startupPublications?: Map<string, ReadonlySet<string>>,
  ) {
    const address = await this.transaction((r, state) => {
      const wallet = getRecord(state, 'safeWalletAccounts', accountId);
      if (
        !wallet ||
        (wallet.applicationId !== applicationId &&
          !this.onboarding.hasSharedWalletAccess(
            state,
            applicationId,
            accountId,
          )) ||
        wallet.status !== 'ready'
      )
        deny();
      return wallet.binding.address;
    });
    if (
      startupPublications &&
      !startupPublications.get(applicationId)?.has(address)
    ) {
      const published = await this.publishBundler(applicationId);
      if (!published.has(address)) deny();
      startupPublications.set(applicationId, published);
    }
    const driverKey = applicationId + ':' + accountId;
    const currentAgreement = await this.agreement(applicationId);
    const currentOwnerPolicy = fingerprint(
      await this.transaction(
        (r, state) =>
          getRecord(state, 'safeWalletAccounts', accountId)?.binding
            .ownerPolicy ?? null,
      ),
    );
    const ownerDriver = this.drivers.get(driverKey);
    if (
      ownerDriver &&
      this.driverOwnerPolicies.get(driverKey) !== currentOwnerPolicy
    ) {
      this.drivers.delete(driverKey);
      this.priorityDrivers.delete(ownerDriver);
      this.activeDrivers.delete(ownerDriver);
      this.driverOwnerPolicies.delete(driverKey);
      await ownerDriver.stop();
      await this.walletRuns.get(ownerDriver);
    }
    const existing = this.drivers.get(driverKey);
    if (
      existing &&
      this.driverAgreements.get(driverKey) === fingerprint(currentAgreement)
    )
      return existing;
    if (existing) {
      this.drivers.delete(driverKey);
      this.priorityDrivers.delete(existing);
      this.activeDrivers.delete(existing);
      this.driverAgreements.delete(driverKey);
      await existing.stop();
      await this.walletRuns.get(existing);
    }
    if (!startupPublications) await this.publishBundler(applicationId);
    const { paymaster, paymasterSigner } = await this.readCurrentInfrastructure(
        applicationId,
        ({ paymaster, paymasterSigner }) => ({
          paymaster: paymaster ?? deny(),
          paymasterSigner,
        }),
      ),
      agreement = await this.agreement(applicationId);
    const application =
      this.config.policy.applications.find(
        (a) => runtimeApplicationId(a.issuer, a.clientId) === applicationId,
      ) ?? deny();
    const accounts = await this.transaction((r, state) =>
      [getRecord(state, 'safeWalletAccounts', accountId)]
        .filter(
          (a) =>
            a &&
            (a.applicationId === applicationId ||
              this.onboarding.hasSharedWalletAccess(
                state,
                applicationId,
                accountId,
              )) &&
            a.accountId === accountId &&
            a.status === 'ready',
        )
        .map((a) => a.binding),
    );
    const bundler = {
      profile: 'safe4337-bundler-v07' as const,
      url: internalBundler + '/rpc/' + this.bundlerApplicationId(applicationId),
      maxLogRange: 1000,
    };
    let signing: Safe4337SigningService;
    const transport = createLocalPaymasterTransport(
      {
        domain: this.domain,
        paymaster: paymaster.address,
        signer: paymasterSigner.address,
        maximumVerificationGas: '0x186a0',
        maximumPostOpGas: '0xc350',
        maximumCostWei:
          agreement.maximum_transaction_fee_wei ??
          agreement.maximum_gas_budget_wei ??
          deny(),
        l1FeeReserveWei: sponsorshipGas(agreement).l1FeeReserveWei,
        authorize: (request) => signing.authorizeLocalPaymaster(request),
        sign: async (hash, request) => {
          await signing.authorizeLocalPaymaster(request);
          return new Wallet(this.cipher.open(paymasterSigner.key)).signMessage(
            getBytes(hash),
          );
        },
      },
      this.transport(applicationId),
    );
    bindRpcTransport(transport, this.request);
    const basePolicy = { ...this.config.approvedCalls!.policy, accounts };
    const sponsors = [
      {
        clientId: application.clientId,
        ...(agreement.maximum_gas_budget_wei !== undefined
          ? { lifetimeBudgetWei: agreement.maximum_gas_budget_wei }
          : {}),
        ...(agreement.funding_mode === 'balance'
          ? {
              funding: {
                maximumOperationCostWei: agreement.maximum_transaction_fee_wei!,
                maximumPendingWei: agreement.maximum_pending_fees_wei!,
                legacyPendingOperationLimit:
                  agreement.maximum_in_flight_per_sponsor ?? 10,
              },
            }
          : {}),
      },
    ];
    signing = new Safe4337SigningService(
      this.actions,
      this.database,
      {
        submissionBinding: userOperationExecutionBinding(bundler),
        acceptance: await this.acceptance(applicationId),
        basePolicy,
        sponsors,
        maxValiditySeconds: Math.min(
          300,
          this.config.approvedCalls!.maxValiditySeconds,
        ),
        paymaster: {
          url: localPaymasterUrl,
          maximumVerificationGas: '0x186a0',
          maximumPostOpGas: '0xc350',
          l1FeeReserveWei: sponsorshipGas(agreement).l1FeeReserveWei,
        },
      },
      {
        backend: this.backend,
        authorization: async () => 'Bearer ' + this.authorization,
        authorizeSponsorship: async (context, terms) => {
          const current = await this.agreement(applicationId);
          if (
            fingerprint(current) !== fingerprint(agreement) ||
            terms.preparation.runtimePolicy.application_id !== applicationId
          )
            return null;
          await this.actions.withAuthorizedCalls(
            context.principal,
            terms.operationId,
            () => true,
          );
          let funding =
            current.funding_mode === 'balance'
              ? await this.readFundingSnapshot(applicationId)
              : undefined;
          if (funding) {
            const fundingPolicy =
              applicationGasFunding(sponsors, application.clientId) ?? deny();
            const requiredDeposit = await this.actions.withAuthorizedCalls(
              context.principal,
              terms.operationId,
              () =>
                this.database.sponsorship.requiredFunding(
                  terms.operationId,
                  applicationGasBudgetId(
                    this.onboarding.policy.provider.origin,
                    context.principal.issuer,
                    context.principal.clientId,
                    this.database.networkScope,
                  ),
                  { ...funding!, ...fundingPolicy, accountingOnly: false },
                  terms.maximumCostWei,
                ),
            );
            const refreshed = await this.fundingMonitor.beforeAdmission(
              applicationId,
              BigInt(funding.balanceWei),
              requiredDeposit,
              BigInt(this.config.safeWallet!.paymasterDepositWei),
            );
            // A refill can advance the chain; refresh the financial snapshot after it completes.
            if (refreshed)
              funding = await this.readFundingSnapshot(applicationId);
          }
          return this.actions.withAuthorizedCalls(
            context.principal,
            terms.operationId,
            (_state, record) => ({
              termsHash: fingerprint(terms),
              consentReference: record.approval.consentReference,
              ...(funding ? { funding } : {}),
            }),
          );
        },
      },
      transport,
    );
    const execution = new UserOperationExecutionCoordinator(
      this.actions,
      this.database,
      signing,
      bundler,
      async () => 'Bearer ' + this.authorization,
      transport,
    );
    const hasWork = (state: ProviderState) =>
      walletHasWork(state, accountId, address);
    const wake = (delay: number) => {
      if (this.stopped || this.drivers.get(driverKey) !== driver) return;
      this.activeDrivers.set(driver, hasWork);
      this.priorityDrivers.add(driver);
      this.scheduleWallets(delay);
    };
    const driver = new UserOperationWalletCallsDriver(
      this.actions,
      this.database,
      execution,
      {
        gas: {
          callGasLimit: '0x493e0',
          verificationGasLimit: '0x493e0',
          preVerificationGas: '0x493e0',
          maxFeePerGas: '0x3b9aca00',
          maxPriorityFeePerGas: '0x3b9aca00',
        },
        pollIntervalSeconds:
          this.config.executionScheduling?.pollIntervalSeconds ?? 0.1,
        maxConcurrentAccounts:
          this.config.executionScheduling?.maximumConcurrentAccounts ?? 10,
      },
      async () => {
        const fees = await this.networkFees(applicationId);
        return {
          maxFeePerGas: toQuantity(BigInt(fees.maxFeePerGas)),
          maxPriorityFeePerGas: toQuantity(BigInt(fees.maxPriorityFeePerGas)),
        };
      },
      (work) => this.preparationPool.tryRun(work),
      async (operation) => {
        const dummy = await Wallet.createRandom().signMessage(
          'Safe wallet gas estimation',
        );
        const signature = solidityPacked(
          ['uint48', 'uint48', 'bytes'],
          [
            0,
            Math.floor(Date.now() / 1000) + 120,
            '0x' +
              dummy.slice(2).repeat(accounts[0].ownerPolicy?.threshold ?? 1),
          ],
        );
        const paymasterData = solidityPacked(
          ['uint8', 'uint48', 'uint48', 'bytes'],
          [1, Math.floor(Date.now() / 1000) + 120, 0, dummy],
        );
        const accepted = await this.agreement(applicationId);
        const maximumTotalGas =
          accepted.gas_limits?.gas_limit ?? maximumSponsorGasLimit().toString();
        const ceilings = userOperationGasCeilings(maximumTotalGas);
        const maximumCostWei =
          accepted.maximum_transaction_fee_wei ??
          accepted.maximum_gas_budget_wei ??
          deny();
        const { l1FeeReserveWei } = sponsorshipGas(accepted);
        const probe = boundEstimateCallGas(
          {
            ...operation,
            callGasLimit: ceilings.callGasLimit,
            paymaster: paymaster.address,
            paymasterData,
            paymasterVerificationGasLimit: '0x186a0',
            paymasterPostOpGasLimit: '0xc350',
          },
          BigInt(maximumCostWei),
          BigInt(l1FeeReserveWei),
        );
        const id = randomUUID();
        const response = await this.transport(applicationId)(bundler.url, {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + this.authorization,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'eth_estimateUserOperationGas',
            params: [{ ...probe, signature }, this.domain.entryPoint],
          }),
          signal: AbortSignal.timeout(15000),
        });
        let estimate: Record<string, string>;
        try {
          estimate = readUserOperationGasEstimate(
            response.ok,
            await response.json(),
            id,
          );
        } catch (error) {
          if (
            error instanceof PaymasterEstimateFundingError &&
            accepted.funding_mode === 'balance'
          ) {
            const maximum = BigInt(
              accepted.maximum_transaction_fee_wei ?? deny(),
            );
            const prefund = BigInt(
              maximumUserOperationCostV07(
                probe,
                sponsorshipGas(accepted).l1FeeReserveWei,
              ),
            );
            const target = prefund < maximum ? prefund : maximum;
            const funding = await this.readFundingSnapshot(applicationId);
            if (
              BigInt(funding.balanceWei) < target &&
              fingerprint(await this.agreement(applicationId)) ===
                fingerprint(accepted)
            )
              await this.fundingMonitor.check(applicationId, true, target);
          }
          throw error;
        }
        const threshold = accounts[0].ownerPolicy?.threshold ?? 1;
        // Unsigned simulation may stop at the first invalid owner; reserve validation work for every remaining ECDSA signer.
        if (
          threshold > 1 &&
          /^0x[0-9a-f]{1,30}$/.test(estimate.verificationGasLimit)
        )
          estimate.verificationGasLimit = toQuantity(
            BigInt(estimate.verificationGasLimit) +
              BigInt(threshold - 1) * 15000n,
          );
        return applyEstimatedUserOperationGas(
          operation,
          estimate,
          ceilings,
          maximumTotalGas,
          150000n,
          {
            maximumCostWei,
            l1FeeReserveWei,
          },
        );
      },
      wake,
    );
    execution.subscribe((id) => {
      wake(0);
      void execution
        .load(id)
        .then((plan) => {
          if (!plan || this.stopped) return;
          if (plan.observation.state === 'reorged')
            this.fundingMonitor.invalidate(applicationId);
          else if (
            plan.observation.receipt &&
            plan.observation.actualGasCost &&
            ['included', 'safe', 'finalized'].includes(plan.observation.state)
          )
            this.fundingMonitor.spent(
              applicationId,
              id,
              plan.observation.receipt.transactionHash,
              BigInt(plan.observation.actualGasCost),
            );
        })
        .catch(() => undefined);
    });
    driver.subscribe((batchId) => {
      for (const listener of this.listeners) listener(batchId);
    });
    this.drivers.set(driverKey, driver);
    this.driverAgreements.set(driverKey, fingerprint(agreement));
    this.driverOwnerPolicies.set(driverKey, currentOwnerPolicy);
    if (!this.stopped) driver.start();
    return driver;
  }
  walletDriver(): WalletCallsDriver {
    const get = async (principal: VerifiedPrincipal, accountId: string) => {
      await this.onboarding.withAccountAccess(
        principal,
        accountId,
        'account:read',
        () => true,
      );
      await this.migrateConfigured(
        { principal, idempotencyKey: randomUUID() },
        accountId,
      );
      return this.driver(
        runtimeApplicationId(principal.issuer, principal.clientId),
        accountId,
      );
    };
    return {
      subscribe: (listener) => {
        this.listeners.add(listener);
        return () => {
          this.listeners.delete(listener);
        };
      },
      handles: () => true,
      capabilities: async (principal, id) =>
        (await get(principal, id)).capabilities(principal, id),
      acceptPaymaster: (value) => {
        if (value !== undefined) deny();
      },
      assertSize: async (principal, input) =>
        (await get(principal, input.account_id)).assertSize(principal, input),
      enqueue: async (context, input, metadata) =>
        (await get(context.principal, input.account_id)).enqueue(
          context,
          input,
          metadata,
        ),
      status: async (principal, accountId, id, refresh) =>
        (await get(principal, accountId)).status(
          principal,
          accountId,
          id,
          refresh,
        ),
      list: async (principal, authorize, input = {}) => {
        if (!authorize && !principal.scopes.includes('wallet:execute:read'))
          deny();
        const page = await readRecordPage(
          this.onboarding.store,
          'userOperationBatches',
          input,
          (state, entry) => {
            if (
              !authorize &&
              !(['issuer', 'subject', 'clientId'] as const).every(
                (key) => entry.context.principal[key] === principal[key],
              )
            )
              return undefined;
            const wallet = getRecord(
              state,
              'safeWalletAccounts',
              entry.input.account_id,
            );
            if (wallet?.status !== 'ready') return undefined;
            return {
              id: entry.id,
              accountId: entry.input.account_id,
              applicationId: runtimeApplicationId(
                entry.context.principal.issuer,
                entry.context.principal.clientId,
              ),
            };
          },
          (state) => {
            if (
              getRecord(state, 'deploymentBindings', 'service-v1')
                ?.activeRevision !== this.actions.revision
            )
              deny();
            authorize?.(state);
          },
        );
        const batches = [];
        for (const entry of page.items) {
          const result = await (
            await this.driver(entry.applicationId, entry.accountId)
          ).listEntry(principal, entry.id, authorize);
          if (result) batches.push(result);
        }
        return {
          truncated: page.next_cursor !== null,
          next_cursor: page.next_cursor,
          batches,
        };
      },
    };
  }
  async start() {
    await this.transaction(() => undefined);
    const publications = new Map<string, ReadonlySet<string>>();
    const startupWallet = (
      state: ProviderState,
      wallet: SafeWalletAccount,
      applicationId = wallet.applicationId,
    ) => ({
      accountId: wallet.accountId,
      applicationId,
      hasWork: walletHasWork(state, wallet.accountId, wallet.binding.address),
    });
    const restore = async ({
      accountId,
      applicationId,
      hasWork,
    }: ReturnType<typeof startupWallet>) => {
      if (hasWork)
        await this.loadDriver(applicationId, accountId, publications);
      else if (!publications.has(applicationId))
        publications.set(
          applicationId,
          await this.publishBundler(applicationId),
        );
    };
    for await (const page of recordPages(
      this.onboarding.store,
      'safeWalletAccounts',
      (state, wallet) =>
        wallet.status === 'ready' ? startupWallet(state, wallet) : undefined,
      (state) => this.assertReportRevision(state),
    )) {
      for (const wallet of page) await restore(wallet);
    }
    for await (const page of recordPages(
      this.onboarding.store,
      'grants',
      (state, grant) => {
        const request = getRecord(state, 'requests', grant.requestId);
        if (!request?.sharing && !request?.membership) return undefined;
        const wallet = getRecord(state, 'safeWalletAccounts', grant.accountId);
        const applicationId = runtimeApplicationId(
          grant.caller.issuer,
          grant.caller.clientId,
        );
        return wallet?.status === 'ready' &&
          this.onboarding.hasSharedWalletAccess(
            state,
            applicationId,
            grant.accountId,
          )
          ? startupWallet(state, wallet, applicationId)
          : undefined;
      },
      (state) => this.assertReportRevision(state),
    )) {
      for (const link of page) await restore(link);
    }
    this.fundingMonitor.start();
  }

  async close() {
    this.stopped = true;
    await this.fundingMonitor.close();
    clearTimeout(this.walletTimer);
    await this.walletTick;
    await Promise.allSettled([...this.walletRuns.values()]);
    await this.settlement;
    await Promise.all(
      [...this.drivers.values()].map((driver) => driver.stop()),
    );
  }
}
