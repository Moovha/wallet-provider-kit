import { SoakFixtureError } from './errors.js';
import { WalletProviderError } from '../../src/domain/signing.js';
import type { WalletAttemptClaim } from '../../src/domain/attempt-journal.js';
import { mkdir, stat, statfs } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { createServer } from '../../src/service/server.js';
import { NetworkFeeLimitError } from '../../src/execution/network-fees.js';
import { runWithBackgroundRpcReads } from '../../src/execution/rpc-capacity.js';
import { getRecord, recordCount } from '../../src/onboarding/records.js';
import { runtimeApplicationId } from '../../src/runtime-configuration/service.js';
import { failureOrigin } from '../../src/sponsorship/failure-origin.js';
import { entryPointV07Interface } from '../../src/sponsorship/receipts.js';
import type { SetupTransaction } from '../../src/sponsorship/setup-journal.js';
import { evmStack } from './evm-stack.js';
import { evmSoakFixture } from './fixture.js';
import {
  adapterRouteFor,
  transferKindFor,
  walletGrowthWave,
  walletIndexFor,
  walletRequestFor,
  workloadFor,
} from './workloads.mjs';
import { ArrivalTrend } from './arrival-trend.js';
import { applicationPolling } from './application-polling.js';
import { runLoad } from './load.js';
import { writeSoakReport } from './report.js';
import { monitorSoakWorker } from './worker-loop.js';
import {
  auditFundingTransfers,
  auditPaymasterWithdrawals,
  verifyPaymasterRefills,
  type PaymasterWithdrawal,
  type TransactionPosition,
} from './funding-audit.js';
import {
  firstFundingFaultSeconds,
  nextFundingFaultSeconds,
  resilienceCycleSeconds,
} from './resilience.js';
import {
  execution,
  rpcProfile,
  loseEvmAcknowledgements,
  evmRuntime,
  evmResilience,
  evmResilienceRate,
} from './settings.js';

const selected = process.env.SOAK_PATTERN ?? 'mixed';
const patterns = selected === 'all' ? ['same', 'many', 'mixed'] : [selected];
const duration = process.env.SOAK_DURATION ?? '10m',
  match = /^(\d+)(s|m|h)$/.exec(duration);
const seconds = match
  ? Number(match[1]) * { s: 1, m: 60, h: 3600 }[match[2]]!
  : NaN;
const real = execution === 'evm';
const launcher = evmRuntime === 'launcher';
const adapterMix = launcher && process.env.SOAK_ADAPTER_MIX !== 'false';
const rate = Number(process.env.SOAK_RATE ?? 40),
  seed = Number(process.env.SOAK_SEED ?? 7),
  wallets = Number(process.env.SOAK_WALLETS ?? 16),
  history = Number(process.env.SOAK_HISTORY ?? 5000),
  executorCount = Number(process.env.SOAK_EVM_EXECUTORS ?? (launcher ? 2 : 1)),
  blockSeconds = Number(process.env.SOAK_BLOCK_SECONDS ?? (launcher ? 0.2 : 2)),
  drainSeconds = Number(process.env.SOAK_DRAIN_SECONDS ?? 300);
const minimumResilienceSeconds =
  evmResilienceRate === 3 ? resilienceCycleSeconds(3) : 120;
const maximumSchedulerGapMilliseconds = 60000;
if (evmResilience && (seconds < minimumResilienceSeconds || rate < 40))
  throw new SoakFixtureError(
    `EVM resilience requires ${minimumResilienceSeconds} seconds and forty requests per minute`,
  );
const maximumGrowth =
  process.env.SOAK_MAX_BACKLOG_GROWTH === undefined
    ? undefined
    : Number(process.env.SOAK_MAX_BACKLOG_GROWTH);
const storageFloor =
  process.env.SOAK_MINIMUM_AVAILABLE_BYTES === undefined
    ? undefined
    : Number(process.env.SOAK_MINIMUM_AVAILABLE_BYTES);
const walletGrowthInterval =
  process.env.SOAK_WALLET_GROWTH_SECONDS === undefined
    ? undefined
    : Number(process.env.SOAK_WALLET_GROWTH_SECONDS);
const walletGrowthPattern = process.env.SOAK_WALLET_GROWTH_PATTERN;
const wave = walletGrowthPattern === 'wave';
if (
  (walletGrowthPattern !== undefined && !wave) ||
  (walletGrowthInterval !== undefined &&
    (wave ||
      !Number.isSafeInteger(walletGrowthInterval) ||
      walletGrowthInterval < 5)) ||
  ((wave || walletGrowthInterval !== undefined) && (!real || !launcher))
)
  throw new SoakFixtureError('Invalid launcher wallet growth settings');
if (
  real &&
  (!patterns.every((p) => ['same', 'many', 'mixed'].includes(p)) ||
    ![seconds, rate, seed, wallets, history, drainSeconds, executorCount].every(
      Number.isSafeInteger,
    ) ||
    seconds < 10 ||
    seconds > 7 * 86400 ||
    rate < 1 ||
    rate > 10000 ||
    wallets < 2 ||
    wallets > 1000 ||
    seed < 0 ||
    seed > 0xffffffff ||
    history < 0 ||
    history > 1000000 ||
    executorCount < 1 ||
    executorCount > 4 ||
    (launcher && executorCount > 2) ||
    (blockSeconds !== 0.2 &&
      (!Number.isSafeInteger(blockSeconds) ||
        blockSeconds < 1 ||
        blockSeconds > 60)) ||
    drainSeconds < 1 ||
    drainSeconds > 86400 ||
    (storageFloor !== undefined &&
      (!Number.isSafeInteger(storageFloor) || storageFloor < 1)) ||
    (maximumGrowth !== undefined &&
      (!Number.isFinite(maximumGrowth) || maximumGrowth < 0)))
)
  throw new SoakFixtureError('Invalid real EVM soak settings');
const growthSchedule = wave
  ? walletGrowthWave(seconds)
  : walletGrowthInterval === undefined
    ? []
    : Array.from(
        { length: Math.floor((seconds - 1) / walletGrowthInterval) },
        (_, index) => (index + 1) * walletGrowthInterval,
      );
const expectedNewWallets = growthSchedule.length;
if (
  (wave || walletGrowthInterval !== undefined) &&
  (expectedNewWallets < 1 ||
    (selected === 'same' ? 1 : wallets) + expectedNewWallets > 100000)
)
  throw new SoakFixtureError('Invalid launcher wallet growth settings');
if (
  real &&
  (process.env.SOAK_FAULTS === 'true' ||
    process.env.SOAK_PAYMASTER_FAULTS === 'true' ||
    process.env.SOAK_RECOVERY_GAP === 'true')
)
  throw new SoakFixtureError(
    'Real EVM traffic does not accept simulated fault or accelerated-clock profiles',
  );

const rejectsInPreflight = (workload: ReturnType<typeof workloadFor>) =>
  workload === 'preflight-revert' || (launcher && workload === 'revert');
type StageTimings = Record<
  string,
  { samples: number; mean: number; maximum: number }
>;
type GrowthStage = 'enrollment' | 'provisioning' | 'funding' | 'admission';
type GrowthTransactionEvidence = {
  signed: boolean;
  submitted: boolean;
  included: boolean;
  settled: boolean;
  claimState: WalletAttemptClaim['state'] | null;
};
type GrowthBlockerKind =
  'paymaster-refill' | 'executor-refill' | 'wallet-deployment' | 'other';
type GrowthSetupEvidence = {
  walletStatus: string | null;
  unsettledTransactions: number;
  deployment: GrowthTransactionEvidence | null;
  nonceBlocker:
    (GrowthTransactionEvidence & { kind: GrowthBlockerKind }) | null;
};

it.skipIf(!real).each(patterns)(
  'checks sustained traffic and actual EVM gas for %s wallets',
  async (pattern) => {
    const initialWallets = pattern === 'same' ? 1 : wallets;
    const hotWalletTransfers = launcher && pattern !== 'many';
    const walletGrowth = !expectedNewWallets
      ? null
      : {
          pattern: wave ? 'wave' : 'fixed',
          intervalSeconds: walletGrowthInterval ?? null,
          initialWallets,
          expectedNewWallets,
          ready: 0,
          admitted: 0,
          included: 0,
          retainedWallets: initialWallets,
          maximumProvisioningMilliseconds: 0,
          maximumProvisioningStartDelayMilliseconds: 0,
          feeLimitRetries: 0,
          rpcAvailabilityRetries: 0,
          lastFailure: null as {
            stage: GrowthStage;
            code: string;
            outcome?: WalletProviderError['outcome'];
            origin?: string;
            attempts: number;
            provisioningMilliseconds: number | null;
            setup: GrowthSetupEvidence | null;
          } | null,
        };
    const stack = await evmStack(initialWallets, seed, blockSeconds, 'auto', {
      executorCount,
      adapterMix,
      maximumTransferValue: hotWalletTransfers
        ? String(Math.max(10, Math.ceil((rate * seconds) / 60)))
        : undefined,
      launcher: launcher ? (executorCount === 2 ? 2 : 1) : undefined,
      resilience: evmResilience,
      walletLimit: walletGrowth
        ? initialWallets + expectedNewWallets
        : undefined,
    });
    let setup: Awaited<ReturnType<typeof evmSoakFixture>> | undefined;
    let app: Awaited<ReturnType<typeof createServer>> | undefined;
    let application: ReturnType<typeof applicationPolling> | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let run: Promise<void> | undefined,
      settle: Promise<boolean> | undefined,
      restart: Promise<void> | undefined,
      growing: Promise<void> | undefined,
      fundingFault: Promise<void> | undefined,
      sample: Promise<void> | undefined;
    const withdrawals: PaymasterWithdrawal[] = [];
    let nextFundingFault = firstFundingFaultSeconds(evmResilienceRate);
    const directory = resolve(
      process.env.SOAK_REPORT_DIRECTORY ?? 'artifacts/soak',
      `evm-${pattern}-${seed}-${Date.now()}`,
    );

    const report = {
      execution: 'real-evm',
      runtime: evmRuntime,
      tools: {
        load: 'k6',
        rpc: 'mockttp',
        chain: 'anvil',
        bundler: 'alto',
        queue: 'valkey',
      },
      pattern,
      walletGrowth,
      seed,
      duration,
      resilienceEnabled: evmResilience,
      resilienceRate: evmResilience ? evmResilienceRate : null,
      blockSeconds,
      blockIntervalMilliseconds: blockSeconds * 1000,
      executorCount,
      rpcProfile,
      lostAcknowledgementsEnabled: loseEvmAcknowledgements,
      ...(launcher ? { launcherRpcResponses: stack.launcherResponses } : {}),
      requestedRatePerMinute: rate,
      arrivalTraffic: null as Awaited<ReturnType<typeof runLoad>> | null,
      applicationPolling: null as
        ReturnType<typeof applicationPolling>['report'] | null,
      admissionConcurrency: null as
        | Awaited<ReturnType<typeof evmSoakFixture>>['admissionConcurrency']
        | null,
      restartTimingMilliseconds: {} as Awaited<
        ReturnType<typeof evmSoakFixture>
      >['restartTimingMilliseconds'],
      settlementIntervalMilliseconds: 1000,
      maximumBacklogGrowthPerMinute: maximumGrowth ?? null,
      minimumAvailableStorageBytes: storageFloor ?? null,
      historyPerCollection: history,
      status: 'running',
      admitted: 0,
      finalizedWhenObserved: 0,
      failed: 0,
      included: 0,
      pending: 0,
      expired: 0,
      unknown: 0,
      maximumBacklog: 0,
      oldestQueuedMilliseconds: 0,
      maximumActivePreparations: 0,
      maximumRpcActive: 0,
      maximumRpcWaiting: 0,
      maximumHeapBytes: 0,
      maximumRssBytes: 0,
      databaseBytes: 0,
      providerStorage: {
        databaseBytes: 0,
        walBytes: 0,
        sharedMemoryBytes: 0,
        maximumCombinedBytes: 0,
        minimumAvailableBytes: null as number | null,
      },
      anvilStorage: {
        latest: null as Awaited<ReturnType<typeof stack.anvilStorage>> | null,
        maximumAllocatedBytes: 0,
        minimumAvailableBytes: null as number | null,
      },
      queueStorage: {
        latest: null as Awaited<ReturnType<typeof stack.queueResources>> | null,
        samples: 0,
        failedSamples: 0,
        maximumAofBytes: 0,
        minimumAvailableBytes: null as number | null,
      },
      realSeconds: 0,
      arrivalPhase: {
        executionBacklogGrowthPerMinute: null as number | null,
        databaseGrowthBytesPerMinute: null as number | null,
        busiestWallet: null as ReturnType<typeof busiestWallet> | null,
        admitted: 0,
        pending: 0,
        included: 0,
        terminal: 0,
        bundlerRpcMethods: {} as Record<string, number>,
      },
      actualGasCostWei: '0',
      minedBlocks: 0,
      actualGasUsed: '0',
      paymasterDebitWei: '0',
      paymasterRefillsWei: '0',
      paymasterWithdrawalsWei: '0',
      verifiedDepletionRecoveries: 0,
      maximumSchedulerGapMilliseconds: 0,
      paymasterDepletionFailure: null as {
        code: string;
        origin?: string;
      } | null,
      bundleTransactionFeesWei: '0',
      executorBalanceChangeWei: '0',
      executorRefillsWei: '0',
      executorsUsed: 0,
      contractEffects: 0,
      adapterMix,
      adapterEffects: 0,
      adapterGasUsed: {} as Record<string, string>,
      hotWalletTransfers,
      transferEffects: { native: 0, erc20: 0 },
      transferGasUsed: {} as Record<string, string>,
      revertedOperations: 0,
      workloads: {} as Record<string, number>,
      checks: 0,
      stageCounts: {} as Record<string, number>,
      blockedReasons: {} as Record<string, number>,
      blockedDuringRun: {} as Record<
        string,
        { firstSeconds: number; lastSeconds: number; maximumPending: number }
      >,
      terminalFirstFailures: {} as Record<string, number>,
      preparationProgress: {} as Record<string, number>,
      timingMilliseconds: {} as StageTimings,
      recentTimingMilliseconds: {} as StageTimings,
      workerLoop: {
        latest: null as ReturnType<
          ReturnType<typeof monitorSoakWorker>['sample']
        > | null,
        windows: 0,
        maximumDelayMilliseconds: 0,
      },
      rpcMethods: {} as Record<string, number>,
      bundlerRpcMethods: stack.methods,
      rpcBlockReads: {} as Record<string, number>,
      rpcErrors: {} as Record<string, number>,
      faults: {} as Record<string, number>,
      fixtureErrors: [] as string[],
    };
    const failures: string[] = [],
      attempted = new Set<number>(),
      pending = new Set<number>();
    const load = new AbortController();
    const stopLoad = (reason: string) => {
      if (load.signal.aborted) return;
      failures.push(reason);
      load.abort(new SoakFixtureError(reason));
    };
    const checkStorage = (available: number, reason: string) => {
      if (storageFloor !== undefined && available < storageFloor)
        stopLoad(reason);
    };
    const sampleAnvil = async () => {
      const latest = await stack.anvilStorage().catch(() => undefined);
      if (!latest) {
        stopLoad('anvil-storage-headroom-unavailable');
        return;
      }
      const storage = report.anvilStorage;
      storage.latest = latest;
      storage.maximumAllocatedBytes = Math.max(
        storage.maximumAllocatedBytes,
        latest.allocatedBytes,
      );
      storage.minimumAvailableBytes = Math.min(
        storage.minimumAvailableBytes ?? Infinity,
        latest.availableBytes,
      );
      checkStorage(latest.availableBytes, 'anvil-storage-headroom-exhausted');
    };
    const sampleQueue = async () => {
      const storage = report.queueStorage;
      const latest = await stack.queueResources().catch(() => undefined);
      if (!latest) {
        storage.failedSamples++;
        if (storageFloor !== undefined)
          stopLoad('queue-storage-headroom-unavailable');
        return;
      }
      storage.latest = latest;
      storage.samples++;
      storage.maximumAofBytes = Math.max(
        storage.maximumAofBytes,
        latest.aofBytes,
      );
      storage.minimumAvailableBytes = Math.min(
        storage.minimumAvailableBytes ?? Infinity,
        latest.availableBytes,
      );
      checkStorage(latest.availableBytes, 'queue-storage-headroom-exhausted');
      if (!latest.aofLastWriteOk) stopLoad('queue-aof-write-failed');
    };
    const terminal = new Map<
      string,
      {
        ordinal: number;
        gasCost: string;
        gasUsed: string;
        blockHash: string;
        success: boolean;
      }
    >();
    const backlog = new ArrivalTrend();
    const databaseGrowth = new ArrivalTrend();
    const newWalletTotals = () => ({
      admitted: 0,
      included: 0,
      terminal: 0,
      maximumBacklog: 0,
      backlog: new ArrivalTrend(),
    });
    const walletTotals = stack.accounts.map(newWalletTotals);
    const walletAddresses = stack.accounts.map(({ address }) =>
      address.toLowerCase(),
    );
    const growthRoutes = new Map<number, number>();
    const routeFor = (ordinal: number) =>
      growthRoutes.get(ordinal) ??
      walletIndexFor(ordinal, pattern, initialWallets);
    const transferFor = (ordinal: number) =>
      transferKindFor(ordinal, routeFor(ordinal), hotWalletTransfers);
    function busiestWallet() {
      const wallet = walletTotals.reduce((busiest, current) =>
        current.admitted > busiest.admitted ? current : busiest,
      );
      return {
        admitted: wallet.admitted,
        included: wallet.included,
        terminal: wallet.terminal,
        pending: wallet.admitted - wallet.terminal,
        maximumBacklog: wallet.maximumBacklog,
        executionBacklogGrowthPerMinute: wallet.backlog.perMinute,
      };
    }
    let restarted = false,
      lastSample = -Infinity,
      lastProgress = 0,
      lastSettlement = -Infinity,
      arrivalEnded = false;
    let started = performance.now();
    let phase = 'provider-fixture',
      reportDirectoryReady = false;
    let workerLoop: ReturnType<typeof monitorSoakWorker> | undefined;
    let recentTimings: StageTimings = {};
    const sampleWorker = () => {
      if (!workerLoop) return;
      const sample = workerLoop.sample();
      report.workerLoop.latest = sample;
      report.workerLoop.windows++;
      report.workerLoop.maximumDelayMilliseconds = Math.max(
        report.workerLoop.maximumDelayMilliseconds,
        sample.maximumDelayMilliseconds ?? 0,
      );
      report.recentTimingMilliseconds = recentTimings;
      recentTimings = {};
    };
    const checkpoint = (
      busiest = busiestWallet(),
      canonicalAudit?: { checkedBlocks: number; verifiedOperations: number },
    ) =>
      writeSoakReport(directory, 'progress', {
        ...report,
        phase,
        busiestWallet: busiest,
        ...(canonicalAudit ? { canonicalAudit } : {}),
        failures: failures.slice(0, 100),
      });
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      reportDirectoryReady = true;
      setup = await evmSoakFixture(
        {
          wallets: initialWallets,
          seed,
          durationSeconds: seconds,
          history,
          faults: false,
        },
        stack,
      );
      const f = setup;
      report.admissionConcurrency = f.admissionConcurrency;
      report.restartTimingMilliseconds = f.restartTimingMilliseconds;
      report.rpcMethods = f.rpc.methods;
      report.rpcBlockReads = f.rpc.blockReads;
      report.rpcErrors = f.rpc.responseErrors;
      report.faults = f.rpc.faults;
      report.fixtureErrors = f.errors;
      const configuredExecutors = stack.executorAddresses();
      const executorBalance = async (block: number) => {
        const balances = await Promise.all(
          configuredExecutors.map((address) =>
            stack.provider.getBalance(address, block),
          ),
        );
        return balances.reduce((sum, balance) => sum + balance, 0n);
      };
      const beforeBlock = await stack.provider.getBlockNumber();
      const beforeExecutor = await executorBalance(beforeBlock);
      const beforeDeposit = (await stack.entry.balanceOf(
        stack.paymasterAddress,
        { blockTag: beforeBlock },
      )) as bigint;
      const transfers = stack.transfers;
      const transferBalances = transfers
        ? {
            nativeSender: await stack.provider.getBalance(walletAddresses[0]),
            nativeRecipient: await stack.provider.getBalance(
              transfers.recipient,
            ),
            tokenSender: (await transfers.token.balanceOf(
              walletAddresses[0],
            )) as bigint,
            tokenRecipient: (await transfers.token.balanceOf(
              transfers.recipient,
            )) as bigint,
          }
        : undefined;
      const audit = async () => {
        const stages: Record<string, number> = {},
          reasons: Record<string, number> = {},
          timing: Record<string, number> = {};
        const failureLabel = (failure: { code: string; origin?: string }) =>
          failure.origin ? failure.code + ':' + failure.origin : failure.code;
        let unknown = 0,
          oldestQueuedAt = Infinity;
        for (const ordinal of [...pending]) {
          const wallet = walletTotals[routeFor(ordinal)];
          const { batch, execution, sponsorship, sourceReleased } =
            await f.record(ordinal);
          if (!batch) {
            failures.push('missing-durable-batch');
            continue;
          }
          stages[batch.stage] = (stages[batch.stage] ?? 0) + 1;
          if (batch.stage === 'queued') {
            const queuedAt = Date.parse(batch.timings?.queued_at ?? '');
            if (Number.isFinite(queuedAt))
              oldestQueuedAt = Math.min(oldestQueuedAt, queuedAt);
          }
          if (batch.stage === 'blocked' && batch.lastFailure) {
            const label = failureLabel(batch.lastFailure);
            reasons[label] = (reasons[label] ?? 0) + 1;
          }
          for (const key of Object.keys(batch.timings ?? {}))
            timing[key] = (timing[key] ?? 0) + 1;
          const done = ['included', 'complete', 'failed', 'expired'].includes(
            batch.stage,
          );
          if (
            execution?.dispatch?.state === 'unknown' &&
            !['included', 'safe', 'finalized', 'expired'].includes(
              execution.observation.state,
            )
          )
            unknown++;
          if (
            sourceReleased &&
            sponsorship &&
            !sponsorship.signatureCollection &&
            (f.f.db.hasActionAttempts(sponsorship.id) ||
              f.f.db.hasActionAttempts(sponsorship.signingActionId))
          )
            failures.push('unsafe-unsigned-release');
          if (batch.stage === 'complete' || batch.stage === 'included') {
            const observation = execution?.observation;
            if (
              !execution ||
              !observation?.receipt ||
              !['included', 'safe', 'finalized'].includes(observation.state) ||
              observation.actualGasCost === undefined ||
              observation.actualGasUsed === undefined
            )
              failures.push('inclusion-without-verified-receipt');
            else {
              terminal.set(execution.userOperationHash, {
                ordinal,
                gasCost: observation.actualGasCost,
                gasUsed: observation.actualGasUsed,
                blockHash: observation.receipt.blockHash,
                success: observation.receipt.status === '0x1',
              });
              report.included++;
              wallet.included++;
              if (walletGrowth && growthRoutes.has(ordinal))
                walletGrowth.included++;
              if (observation.state === 'finalized')
                report.finalizedWhenObserved++;
            }
          }
          if (batch.stage === 'failed') {
            report.failed++;
            if (
              transferFor(ordinal) ||
              !rejectsInPreflight(workloadFor(ordinal, seed)) ||
              (launcher &&
                (batch.lastFailure?.code !== 'wallet_provider_rejected' ||
                  execution?.dispatch))
            )
              failures.push('unexpected-execution-failure');
          }
          if (batch.stage === 'expired') {
            report.expired++;
            failures.push('healthy-operation-expired');
          }
          if (done) {
            pending.delete(ordinal);
            wallet.terminal++;
            const firstFailure = batch.firstFailure ?? batch.lastFailure;
            if (firstFailure) {
              const label = failureLabel(firstFailure);
              report.terminalFirstFailures[label] =
                (report.terminalFirstFailures[label] ?? 0) + 1;
            }
            for (const [label, from, to] of [
              ['queueToPreparation', 'queued_at', 'preparation_started_at'],
              ['preparation', 'preparation_started_at', 'prepared_at'],
              ['sponsorship', 'sponsorship_started_at', 'paymaster_signed_at'],
              ['signing', 'signing_started_at', 'signed_at'],
              ['prepareToDispatch', 'preparation_started_at', 'accepted_at'],
              ['dispatchToInclusion', 'submission_started_at', 'included_at'],
              ['queueToInclusion', 'queued_at', 'included_at'],
            ]) {
              const fromTime = Date.parse(batch.timings?.[from] ?? ''),
                toTime = Date.parse(batch.timings?.[to] ?? '');
              if (
                !Number.isFinite(fromTime) ||
                !Number.isFinite(toTime) ||
                toTime < fromTime
              )
                continue;
              const value = toTime - fromTime;
              for (const timings of [
                report.timingMilliseconds,
                recentTimings,
              ]) {
                const summary = (timings[label] ??= {
                  samples: 0,
                  mean: 0,
                  maximum: 0,
                });
                summary.mean += (value - summary.mean) / ++summary.samples;
                summary.maximum = Math.max(summary.maximum, value);
              }
            }
          }
          report.checks++;
        }
        report.stageCounts = stages;
        report.blockedReasons = reasons;
        report.preparationProgress = timing;
        report.unknown = unknown;
        const memory = process.memoryUsage(),
          resources = f.status();
        report.maximumHeapBytes = Math.max(
          report.maximumHeapBytes,
          memory.heapUsed,
        );
        report.maximumRssBytes = Math.max(report.maximumRssBytes, memory.rss);
        report.maximumActivePreparations = Math.max(
          report.maximumActivePreparations,
          resources.maximumPreparing,
        );
        report.maximumRpcActive = Math.max(
          report.maximumRpcActive,
          resources.rpc.active,
        );
        report.maximumRpcWaiting = Math.max(
          report.maximumRpcWaiting,
          resources.rpc.waiting,
        );
        if (
          resources.active > resources.maximumActive ||
          resources.durableWaiting > resources.maximumActive ||
          resources.rpc.active >
            resources.rpc.endpoints * resources.rpc.maximumConcurrentReads ||
          resources.rpc.waiting >
            resources.rpc.endpoints * resources.rpc.maximumQueuedReads
        )
          failures.push('resource-bound-exceeded');
        const optionalFileSize = (suffix: '-wal' | '-shm') =>
          stat(resolve(f.f.directory, 'provider.sqlite' + suffix))
            .then((file) => file.size)
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return 0;
              throw error;
            });
        const [database, walBytes, sharedMemoryBytes, filesystem] =
          await Promise.all([
            stat(resolve(f.f.directory, 'provider.sqlite')),
            optionalFileSize('-wal'),
            optionalFileSize('-shm'),
            statfs(f.f.directory),
          ]).catch(() => {
            throw new SoakFixtureError('Cannot sample offline database size');
          });
        const availableBytes = filesystem.bavail * filesystem.bsize;
        checkStorage(availableBytes, 'provider-storage-headroom-exhausted');
        report.databaseBytes = database.size + walBytes + sharedMemoryBytes;
        report.providerStorage = {
          databaseBytes: database.size,
          walBytes,
          sharedMemoryBytes,
          maximumCombinedBytes: Math.max(
            report.providerStorage.maximumCombinedBytes,
            report.databaseBytes,
          ),
          minimumAvailableBytes: Math.min(
            report.providerStorage.minimumAvailableBytes ?? Infinity,
            availableBytes,
          ),
        };
        report.realSeconds = Math.round((performance.now() - started) / 1000);
        report.admitted = attempted.size;
        report.pending = pending.size;
        report.maximumBacklog = Math.max(report.maximumBacklog, report.pending);
        report.oldestQueuedMilliseconds = Math.max(
          0,
          Date.now() - oldestQueuedAt,
        );
        for (const [reason, pending] of Object.entries(reasons)) {
          const history = (report.blockedDuringRun[reason] ??= {
            firstSeconds: report.realSeconds,
            lastSeconds: report.realSeconds,
            maximumPending: 0,
          });
          history.lastSeconds = report.realSeconds;
          history.maximumPending = Math.max(history.maximumPending, pending);
        }
        const arrivalsSample =
          !arrivalEnded &&
          report.realSeconds >= 60 &&
          report.realSeconds <= seconds;
        if (arrivalsSample) {
          backlog.add(report.realSeconds, report.pending);
          databaseGrowth.add(report.realSeconds, database.size);
        }
        for (const wallet of walletTotals) {
          const waiting = wallet.admitted - wallet.terminal;
          wallet.maximumBacklog = Math.max(wallet.maximumBacklog, waiting);
          if (arrivalsSample) wallet.backlog.add(report.realSeconds, waiting);
        }
        if (report.realSeconds - lastProgress >= 30) {
          lastProgress = report.realSeconds;
          sampleWorker();
          const busiest = busiestWallet();
          await sampleAnvil();
          await sampleQueue();
          await checkpoint(busiest);
          console.info(
            JSON.stringify({
              execution: 'real-evm',
              pattern,
              admissionConcurrency: report.admissionConcurrency,
              applicationPolling: report.applicationPolling,
              seconds: report.realSeconds,
              admitted: report.admitted,
              pending: report.pending,
              oldestQueuedMilliseconds: report.oldestQueuedMilliseconds,
              included: report.included,
              finalizedWhenObserved: report.finalizedWhenObserved,
              failed: report.failed,
              stages,
              blockedDuringRun: report.blockedDuringRun,
              terminalFirstFailures: report.terminalFirstFailures,
              busiestWallet: busiest,
              walletGrowth,
              heapBytes: memory.heapUsed,
              rssBytes: memory.rss,
              providerDatabaseBytes: report.databaseBytes,
              providerStorage: report.providerStorage,
              anvilStorage: report.anvilStorage,
              queueStorage: report.queueStorage,
              workerLoop: report.workerLoop,
              recentTimingMilliseconds: report.recentTimingMilliseconds,
              oracleSubmissions: f.rpc.operations.size,
              oracleObservations: terminal.size,
              oracleSigningAttempts: f.signingAttempts.size,
            }),
          );
        }
        if (failures.length > 100) failures.length = 100;
      };
      phase = 'storage-baseline';
      const baseline = await statfs(f.f.directory);
      report.providerStorage.minimumAvailableBytes =
        baseline.bavail * baseline.bsize;
      checkStorage(
        report.providerStorage.minimumAvailableBytes,
        'provider-storage-headroom-exhausted',
      );
      await sampleAnvil();
      await sampleQueue();
      load.signal.throwIfAborted();
      app = await createServer({
        documentation: false,
        service:
          {} as import('../../src/domain/embedded-wallet.js').EmbeddedWalletService,
        walletCalls: f.stableCalls,
        onboarding: {
          get service() {
            return f.f.onboarding;
          },
          reviewers: [],
        },
        authenticate: async (authorization, scope) => {
          if (
            authorization !== 'Bearer offline-soak' ||
            !f.f.context.principal.scopes.includes(scope)
          )
            throw new SoakFixtureError('Invalid offline authorization');
          return f.f.context.principal;
        },
        ready: async () => true,
        authorizationServer: {
          register(server) {
            server.addHook('onResponse', async (request) => {
              const body = request.body as
                { id?: unknown; method?: unknown } | undefined;
              if (
                body?.method === 'wallet_sendCalls' &&
                typeof body.id === 'number'
              ) {
                if (attempted.has(body.id)) {
                  failures.push('duplicate-load-ordinal');
                  return;
                }
                attempted.add(body.id);
                pending.add(body.id);
                application!.trackBatch(
                  (request.params as { accountId: string }).accountId,
                  `soak-${seed}-${body.id}`,
                );
                walletTotals[routeFor(body.id)].admitted++;
                if (walletGrowth && growthRoutes.has(body.id))
                  walletGrowth.admitted++;
              }
            });
          },
        },
      });
      phase = 'paced-traffic';
      const server = app;
      const origin = await server.listen({ host: '127.0.0.1', port: 0 });
      const applicationClient = applicationPolling(
        origin,
        f.f.config.acceptance.domain.chainId,
      );
      application = applicationClient;
      report.applicationPolling = applicationClient.report;
      const loadFixture = {
        origin,
        duration,
        seconds,
        rate,
        seed,
        pattern,
        accounts: f.f.config.basePolicy.accounts.map((a) => a.accountId),
        target: f.f.input.calls[0].to,
        selector: f.f.input.calls[0].data.slice(0, 10),
        chainId: f.f.config.acceptance.domain.chainId,
        applicationAction: f.f.input.application_action,
        adapterCalls: stack.adapter?.calls,
        transfers: transfers
          ? {
              recipient: transfers.recipient,
              token: await transfers.token.getAddress(),
            }
          : undefined,
      };
      const { principal } = f.f.context;
      const applicationId = runtimeApplicationId(
        principal.issuer,
        principal.clientId,
      );
      let nextGrowthOrdinal = Math.ceil((rate * seconds) / 60) + 30;
      let growthStage: GrowthStage = 'enrollment';
      let growthAccountId: string | undefined;
      let growthProvisioningStarted: number | undefined;
      let growthProvisioningAttempts = 0;
      const growthSetupEvidence = async (
        accountId: string,
      ): Promise<GrowthSetupEvidence> => {
        const { walletStatus, unsettledTransactions, deployment, blocker } =
          await f.f.db.onboardingStore.read!((state) => {
            const transactions =
              getRecord(state, 'safeWalletSetupJournals', applicationId)
                ?.transactions ?? [];
            return {
              walletStatus:
                getRecord(state, 'safeWalletAccounts', accountId)?.status ??
                null,
              unsettledTransactions: transactions.filter((tx) => !tx.settled)
                .length,
              deployment: transactions.find(
                (tx) => tx.purpose === 'safe-deployment-' + accountId,
              ),
              blocker: transactions.find(
                (tx) => !tx.included && (!tx.submitted || !tx.hash || !tx.raw),
              ),
            };
          });
        const evidence = async (
          tx: SetupTransaction,
        ): Promise<GrowthTransactionEvidence> => ({
          signed: !!tx.hash && !!tx.raw,
          submitted: tx.submitted === true,
          included: tx.included === true,
          settled: tx.settled === true,
          claimState: (await f.f.db.journal.read(tx.request))?.state ?? null,
        });
        let nonceBlocker: GrowthSetupEvidence['nonceBlocker'] = null;
        if (blocker) {
          let kind: GrowthBlockerKind = 'other';
          if (blocker.purpose.startsWith('paymaster-deposit-'))
            kind = 'paymaster-refill';
          else if (blocker.purpose.startsWith('bundler-working-balance-'))
            kind = 'executor-refill';
          else if (blocker.purpose.startsWith('safe-deployment-'))
            kind = 'wallet-deployment';
          nonceBlocker = { ...(await evidence(blocker)), kind };
        }
        return {
          walletStatus,
          unsettledTransactions,
          deployment: deployment ? await evidence(deployment) : null,
          nonceBlocker,
        };
      };
      const grow = async () => {
        if (!walletGrowth || f.ports.kind !== 'installed')
          throw new SoakFixtureError(
            'Offline wallet growth requires the installed provider',
          );
        const provisioningStarted = performance.now();
        const index = walletGrowth.ready;
        growthStage = 'enrollment';
        growthAccountId = undefined;
        growthProvisioningStarted = undefined;
        growthProvisioningAttempts = 0;
        const grant = await f.f.requestFixtureWallet('growth-' + index);
        growthStage = 'provisioning';
        growthAccountId = grant.account_id!;
        const runtime = f.ports.runtime;
        const wallet = await applicationClient.observeProvisioning(
          grant.account_id!,
          async () => {
            growthProvisioningStarted = performance.now();
            const scheduled = growthSchedule[index];
            const elapsed = (performance.now() - started) / 1000;
            walletGrowth.maximumProvisioningStartDelayMilliseconds = Math.max(
              walletGrowth.maximumProvisioningStartDelayMilliseconds,
              (elapsed - scheduled) * 1000,
            );
            if (wave && Math.floor(elapsed / 60) > Math.floor(scheduled / 60))
              throw new SoakFixtureError(
                'Offline wallet provisioning missed its scheduled minute',
              );
            const retryDeadline = performance.now() + 20000;
            for (let attempt = 0; ; attempt++) {
              try {
                growthProvisioningAttempts++;
                return await runtime.provision(f.f.context, grant.account_id!);
              } catch (error) {
                if (
                  evmResilienceRate === 3
                    ? performance.now() >= retryDeadline
                    : attempt === 3
                )
                  throw error;
                if (error instanceof NetworkFeeLimitError)
                  walletGrowth.feeLimitRetries++;
                else if (
                  evmResilience &&
                  error instanceof WalletProviderError &&
                  (error.code === 'wallet_provider_unavailable' ||
                    error.code === 'wallet_attempt_pending')
                )
                  walletGrowth.rpcAvailabilityRetries++;
                else throw error;
                await delay(2000, undefined, { signal: load.signal });
              }
            }
          },
        );
        growthStage = 'funding';
        await stack.fundWallet(wallet.address);
        growthStage = 'admission';
        walletGrowth.retainedWallets = await f.f.db.onboardingStore.read!(
          (state) =>
            recordCount(
              state,
              'safeWalletAccounts',
              'applicationId',
              applicationId,
            ),
        );
        if (walletGrowth.retainedWallets !== initialWallets + index + 1)
          throw new SoakFixtureError('Offline wallet growth count mismatch');
        const address = wallet.address.toLowerCase();
        if (walletAddresses.includes(address))
          throw new SoakFixtureError('Offline wallet growth reused an address');
        walletAddresses.push(address);
        walletTotals.push(newWalletTotals());
        walletGrowth.ready++;
        walletGrowth.maximumProvisioningMilliseconds = Math.max(
          walletGrowth.maximumProvisioningMilliseconds,
          performance.now() - provisioningStarted,
        );
        while (rejectsInPreflight(workloadFor(nextGrowthOrdinal, seed)))
          nextGrowthOrdinal++;
        const ordinal = nextGrowthOrdinal++;
        growthRoutes.set(ordinal, initialWallets + index);
        const response = await server.inject({
          method: 'POST',
          url: '/v1/accounts/' + wallet.account_id + '/wallet',
          headers: { authorization: 'Bearer offline-soak' },
          payload: walletRequestFor(ordinal, loadFixture),
        });
        const body = response.json() as { result?: unknown; error?: unknown };
        if (
          response.statusCode !== 200 ||
          body.error ||
          body.result === undefined
        )
          throw new SoakFixtureError(
            'Offline new wallet batch admission failed',
          );
      };
      await checkpoint();
      started = performance.now();
      if (evmResilience)
        f.rpc.scheduleResilience(started, seconds, evmResilienceRate);
      workerLoop = monitorSoakWorker();
      let previousSchedulerTick = started;
      timer = setInterval(() => {
        if (load.signal.aborted) return;
        const now = performance.now();
        const gap = now - previousSchedulerTick;
        previousSchedulerTick = now;
        report.maximumSchedulerGapMilliseconds = Math.max(
          report.maximumSchedulerGapMilliseconds,
          Math.round(gap),
        );
        if (gap >= maximumSchedulerGapMilliseconds) {
          stopLoad('fixture-scheduler-gap');
          return;
        }
        if (restart) return;
        const elapsed = (now - started) / 1000;
        if (!restarted && elapsed > seconds / 2) {
          restarted = true;
          restart = Promise.allSettled([
            run,
            settle,
            sample,
            growing,
            fundingFault,
          ])
            .then(() => f.restart())
            .catch(() => {
              failures.push('provider-restart-failed');
            })
            .finally(() => {
              restart = undefined;
            });
          return;
        }
        if (
          evmResilience &&
          !growing &&
          !fundingFault &&
          elapsed + 20 < seconds &&
          elapsed >= nextFundingFault
        ) {
          nextFundingFault = nextFundingFaultSeconds(
            elapsed,
            evmResilienceRate,
          );
          fundingFault = stack
            .drainPaymasterDeposit()
            .then((withdrawal) => {
              withdrawals.push(withdrawal);
              f.rpc.count('paymaster-depletion');
            })
            .catch((error: unknown) => {
              const code =
                error instanceof Error &&
                'code' in error &&
                typeof error.code === 'string' &&
                [
                  'CALL_EXCEPTION',
                  'NETWORK_ERROR',
                  'NONCE_EXPIRED',
                  'REPLACEMENT_UNDERPRICED',
                  'TIMEOUT',
                  'TRANSACTION_REPLACED',
                ].includes(error.code)
                  ? error.code
                  : error instanceof SoakFixtureError
                    ? error.message
                    : 'unexpected-funding-fault-error';
              report.paymasterDepletionFailure = {
                code,
                origin: failureOrigin(error),
              };
              stopLoad('paymaster-depletion-failed');
            })
            .finally(() => {
              fundingFault = undefined;
            });
        }
        if (
          walletGrowth &&
          !growing &&
          !fundingFault &&
          walletGrowth.ready < walletGrowth.expectedNewWallets &&
          elapsed >= growthSchedule[walletGrowth.ready]
        )
          growing = grow()
            .catch(async (error) => {
              if (load.signal.aborted) return;
              const provisioningMilliseconds =
                growthProvisioningStarted === undefined
                  ? null
                  : Math.round(performance.now() - growthProvisioningStarted);
              const setup =
                growthStage === 'provisioning' && growthAccountId
                  ? await growthSetupEvidence(growthAccountId).catch(() => null)
                  : null;
              walletGrowth.lastFailure = {
                stage: growthStage,
                code:
                  error instanceof NetworkFeeLimitError
                    ? error.reason
                    : error instanceof WalletProviderError
                      ? error.code
                      : error instanceof SoakFixtureError
                        ? error.message
                        : 'unexpected-growth-error',
                outcome:
                  error instanceof WalletProviderError
                    ? error.outcome
                    : undefined,
                origin: failureOrigin(error),
                attempts: growthProvisioningAttempts,
                provisioningMilliseconds,
                setup,
              };
              stopLoad('wallet-growth-failed');
            })
            .finally(() => {
              growing = undefined;
            });
        const ports = f.ports;
        if (ports.kind === 'direct' && !run)
          run = ports.driver
            .runOnce(undefined, false)
            .catch(() => {
              failures.push('unexpected-driver-error');
            })
            .finally(() => {
              run = undefined;
            });
        if (
          ports.kind === 'direct' &&
          !settle &&
          performance.now() - lastSettlement >= f.settlementIntervalMilliseconds
        ) {
          lastSettlement = performance.now();
          settle = runWithBackgroundRpcReads(() => ports.driver.settleOnce())
            .catch(() => {
              failures.push('unexpected-settlement-error');
              return false;
            })
            .finally(() => {
              settle = undefined;
            });
        }
        if (!sample && performance.now() - lastSample >= 5000) {
          lastSample = performance.now();
          sample = audit()
            .catch(() => {
              failures.push('unexpected-audit-error');
            })
            .finally(() => {
              sample = undefined;
            });
        }
      }, 100);
      report.arrivalTraffic = await runLoad(
        directory,
        loadFixture,
        load.signal,
      );
      clearInterval(timer);
      timer = undefined;
      await Promise.allSettled([
        run,
        settle,
        restart,
        sample,
        growing,
        fundingFault,
      ]);
      await audit();
      load.signal.throwIfAborted();
      arrivalEnded = true;
      const growth = backlog.perMinute;
      report.arrivalPhase = {
        executionBacklogGrowthPerMinute: growth,
        databaseGrowthBytesPerMinute: databaseGrowth.perMinute,
        busiestWallet: busiestWallet(),
        admitted: report.admitted,
        pending: report.pending,
        included: report.included,
        terminal: report.included + report.failed + report.expired,
        bundlerRpcMethods: structuredClone(stack.methods),
      };
      phase = 'recovery-drain';
      await checkpoint();
      const deadline = performance.now() + drainSeconds * 1000;
      while (pending.size && performance.now() < deadline) {
        const ports = f.ports;
        if (ports.kind === 'direct') {
          await ports.driver.runOnce(undefined, false);
          await runWithBackgroundRpcReads(() => ports.driver.settleOnce());
        }
        await audit();
        load.signal.throwIfAborted();
        if (pending.size) await delay(100);
      }
      await audit();
      await applicationClient.finish();
      if (launcher) {
        expect(applicationClient.report.statuses[200]).toBe(report.included);
        expect(applicationClient.report.statuses[500]).toBe(report.failed);
      }
      await sampleAnvil();
      await sampleQueue();
      load.signal.throwIfAborted();
      sampleWorker();
      workerLoop?.close();
      workerLoop = undefined;
      await f.stopExecution();
      phase = 'canonical-gas-and-effects-audit';
      const lastBlock = await stack.provider.getBlockNumber();
      const afterExecutor = await executorBalance(lastBlock);
      const depositAfter = (await stack.entry.balanceOf(
        stack.paymasterAddress,
        { blockTag: lastBlock },
      )) as bigint;
      const executorAddresses = new Set(
        configuredExecutors.map((address) => address.toLowerCase()),
      );
      const executorsUsed = new Set<string>();
      report.minedBlocks = lastBlock - beforeBlock;
      let audited = 0,
        gasCost = 0n,
        gasUsed = 0n,
        fees = 0n;
      let swapVolume = 0n;
      let nativeVolume = 0n;
      let tokenVolume = 0n;
      const adapter = stack.adapter;
      const swapAddress = await adapter?.swap.getAddress();
      await checkpoint(busiestWallet(), {
        checkedBlocks: 0,
        verifiedOperations: 0,
      });
      let lastAuditCheckpoint = performance.now();
      for (let from = beforeBlock + 1; from <= lastBlock; from += 1000) {
        const to = Math.min(lastBlock, from + 999);
        const transactions = new Set<string>(),
          effects = new Map<
            number,
            {
              sender: string;
              remaining: number;
              kind: 'counter' | 'swap' | 'native-transfer' | 'erc20-transfer';
            }
          >();
        const logs = await stack.provider.getLogs({
          address: stack.acceptance.entryPoint.address,
          topics: [
            entryPointV07Interface.getEvent('UserOperationEvent')!.topicHash,
          ],
          fromBlock: from,
          toBlock: to,
        });
        for (const log of logs) {
          const event = entryPointV07Interface.parseLog(log)!,
            hash = String(event.args.userOpHash),
            operation = f.rpc.operations.get(hash),
            observed = terminal.get(hash);
          if (!operation || !observed)
            throw new SoakFixtureError(
              'Unexpected or duplicate canonical operation',
            );
          if (
            String(event.args.sender).toLowerCase() !==
              operation.sender.toLowerCase() ||
            operation.sender.toLowerCase() !==
              walletAddresses[routeFor(operation.ordinal)] ||
            BigInt(event.args.nonce) !== BigInt(operation.nonce) ||
            String(event.args.paymaster).toLowerCase() !==
              stack.paymasterAddress.toLowerCase() ||
            observed.ordinal !== operation.ordinal ||
            effects.has(operation.ordinal)
          )
            throw new SoakFixtureError('Canonical operation identity mismatch');
          if (observed.blockHash !== log.blockHash)
            throw new SoakFixtureError('Canonical block mismatch');
          expect(observed.gasCost).toBe(event.args.actualGasCost.toString());
          expect(observed.gasUsed).toBe(event.args.actualGasUsed.toString());
          expect(observed.success).toBe(event.args.success);
          const ordinal = operation.ordinal;
          const workload = workloadFor(ordinal, seed);
          const transfer = transferFor(ordinal);
          const route = adapterRouteFor(ordinal, seed, adapterMix && !transfer);
          if (
            operation.transfer?.kind !== transfer ||
            (operation.transfer &&
              operation.transfer.recipient !== transfers?.recipient) ||
            (operation.transfer?.kind === 'erc20-transfer' &&
              operation.transfer.token !==
                transfers?.authority.target.address.toLowerCase())
          )
            throw new SoakFixtureError('Canonical transfer identity mismatch');
          if (
            operation.protocol !== (route === undefined ? undefined : route + 3)
          )
            throw new SoakFixtureError('Canonical adapter route mismatch');
          if (
            (!transfer && rejectsInPreflight(workload)) ||
            event.args.success !== (!!transfer || workload !== 'revert')
          )
            throw new SoakFixtureError(
              'Unexpected canonical execution outcome',
            );
          const executedWorkload =
            transfer ??
            (route !== undefined
              ? ['swap-v3', 'swap-v4', 'swap-mixed'][route]
              : ['atomic', 'gas-heavy', 'revert'].includes(workload)
                ? workload
                : 'simple');
          report.workloads[executedWorkload] =
            (report.workloads[executedWorkload] ?? 0) + 1;
          effects.set(ordinal, {
            sender: operation.sender.toLowerCase(),
            remaining:
              event.args.success && transfer !== 'native-transfer'
                ? !transfer && route === undefined && workload === 'atomic'
                  ? 2
                  : 1
                : 0,
            kind: transfer ?? (route !== undefined ? 'swap' : 'counter'),
          });
          if (transfer === 'native-transfer') {
            nativeVolume += BigInt(ordinal + 1);
            report.transferEffects.native++;
          }
          if (transfer)
            report.transferGasUsed[transfer] = (
              BigInt(report.transferGasUsed[transfer] ?? '0') +
              event.args.actualGasUsed
            ).toString();
          if (route !== undefined)
            report.adapterGasUsed[executedWorkload] = (
              BigInt(report.adapterGasUsed[executedWorkload] ?? '0') +
              event.args.actualGasUsed
            ).toString();
          if (!event.args.success) report.revertedOperations++;
          gasCost += event.args.actualGasCost;
          gasUsed += event.args.actualGasUsed;
          if (!transactions.has(log.transactionHash)) {
            transactions.add(log.transactionHash);
            const receipt = await stack.provider.getTransactionReceipt(
              log.transactionHash,
            );
            if (!receipt || receipt.blockHash !== log.blockHash)
              throw new SoakFixtureError('Invalid canonical bundle receipt');
            const executor = receipt.from.toLowerCase();
            if (!executorAddresses.has(executor))
              throw new SoakFixtureError(
                'Canonical bundle used an unknown executor',
              );
            executorsUsed.add(executor);
            fees += receipt.fee;
          }
          f.rpc.operations.delete(hash);
          terminal.delete(hash);
          audited++;
        }
        const calls = await stack.counter.queryFilter(
          stack.counter.filters.Executed(),
          from,
          to,
        );
        for (const log of calls) {
          if (!('args' in log))
            throw new SoakFixtureError('Malformed counter event');
          const ordinal = Number(log.args.ordinal),
            expected = effects.get(ordinal);
          if (
            !expected ||
            expected.kind !== 'counter' ||
            expected.sender !== String(log.args.wallet).toLowerCase() ||
            --expected.remaining < 0
          )
            throw new SoakFixtureError(
              'Unexpected or repeated contract effect',
            );
          report.contractEffects++;
        }
        if (adapter) {
          const [swaps, approvals] = await Promise.all([
            adapter.swap.queryFilter(
              adapter.swap.filters.AtomicSwap(),
              from,
              to,
            ),
            adapter.input.queryFilter(
              adapter.input.filters.Approval(null, swapAddress),
              from,
              to,
            ),
          ]);
          const approvalAmounts = new Map<string, bigint[]>();
          for (const log of approvals) {
            if (!('args' in log))
              throw new SoakFixtureError('Malformed adapter approval event');
            const key = `${log.transactionHash}:${String(log.args.owner).toLowerCase()}`;
            const amounts = approvalAmounts.get(key) ?? [];
            amounts.push(BigInt(log.args.value));
            approvalAmounts.set(key, amounts);
          }
          for (const log of swaps) {
            if (!('args' in log))
              throw new SoakFixtureError('Malformed adapter swap event');
            const amount = BigInt(log.args.amountIn);
            const sender = String(log.args.account).toLowerCase();
            const expected = effects.get(Number(amount) - 1);
            const key = `${log.transactionHash}:${sender}`;
            const amounts = approvalAmounts.get(key);
            if (
              expected?.kind !== 'swap' ||
              expected.sender !== sender ||
              --expected.remaining < 0 ||
              BigInt(log.args.amountOut) !== amount ||
              amounts?.shift() !== 0n ||
              amounts.shift() !== amount ||
              amounts.shift() !== 0n
            )
              throw new SoakFixtureError(
                'Unexpected adapter swap or approval sequence',
              );
            if (!amounts.length) approvalAmounts.delete(key);
            report.adapterEffects++;
            swapVolume += amount;
          }
          if (approvalAmounts.size)
            throw new SoakFixtureError('Unmatched adapter approvals');
        }
        if (transfers) {
          const logs = await transfers.token.queryFilter(
            transfers.token.filters.Transfer(null, transfers.recipient),
            from,
            to,
          );
          for (const log of logs) {
            if (!('args' in log))
              throw new SoakFixtureError('Malformed transfer event');
            const amount = BigInt(log.args.value);
            const expected = effects.get(Number(amount) - 1);
            if (
              expected?.kind !== 'erc20-transfer' ||
              expected.sender !== String(log.args.from).toLowerCase() ||
              --expected.remaining < 0
            )
              throw new SoakFixtureError(
                'Unexpected or repeated token transfer',
              );
            tokenVolume += amount;
            report.transferEffects.erc20++;
          }
        }
        for (const effect of effects.values()) {
          if (effect.remaining !== 0)
            throw new SoakFixtureError('Missing canonical contract effect');
        }
        if (performance.now() - lastAuditCheckpoint >= 30000) {
          lastAuditCheckpoint = performance.now();
          report.realSeconds = Math.round(
            (lastAuditCheckpoint - started) / 1000,
          );
          await checkpoint(busiestWallet(), {
            checkedBlocks: to - beforeBlock,
            verifiedOperations: audited,
          });
        }
      }
      expect(terminal.size).toBe(0);
      expect(f.rpc.operations.size).toBe(0);
      expect(audited).toBe(report.included);
      expect(await stack.counter.calls()).toBe(BigInt(report.contractEffects));
      expect(
        await stack.provider.getBalance(await stack.counter.getAddress()),
      ).toBe(BigInt(report.contractEffects) * 2n);
      if (adapter) {
        expect(await adapter.input.balanceOf(swapAddress)).toBe(swapVolume);
        expect(await adapter.output.balanceOf(swapAddress)).toBe(
          adapter.liquidity - swapVolume,
        );
      }
      if (transfers && transferBalances) {
        expect(await stack.provider.getBalance(walletAddresses[0])).toBe(
          transferBalances.nativeSender - nativeVolume,
        );
        expect(await stack.provider.getBalance(transfers.recipient)).toBe(
          transferBalances.nativeRecipient + nativeVolume,
        );
        expect(await transfers.token.balanceOf(walletAddresses[0])).toBe(
          transferBalances.tokenSender - tokenVolume,
        );
        expect(await transfers.token.balanceOf(transfers.recipient)).toBe(
          transferBalances.tokenRecipient + tokenVolume,
        );
      }
      let executorRefills = 0n;
      let paymasterRefills = 0n;
      let paymasterRefillPositions: TransactionPosition[] = [];
      if (launcher) {
        const funding = await f.f.db.onboardingStore.read!((state) => {
          const infrastructure = getRecord(
            state,
            'deploymentBindings',
            'service-v1',
          )?.runtimeConfiguration?.safeWalletInfrastructure?.[applicationId];
          const journal = getRecord(
            state,
            'safeWalletSetupJournals',
            applicationId,
          );
          if (!infrastructure || !journal)
            throw new SoakFixtureError(
              'Offline setup funding records unavailable',
            );
          return {
            address: infrastructure.fundingAddress,
            transactions: journal.transactions
              .filter(
                ({ purpose }) =>
                  purpose.startsWith('bundler-working-balance-') ||
                  purpose.startsWith('paymaster-deposit-'),
              )
              .map(({ hash, purpose }) => ({ hash, purpose })),
          };
        });
        ({ executorRefills, paymasterRefills, paymasterRefillPositions } =
          await auditFundingTransfers(
            stack.provider,
            funding.address,
            funding.transactions,
            executorAddresses,
            stack.paymasterAddress,
            beforeBlock + 1,
            lastBlock,
          ));
      }
      let paymasterWithdrawals = 0n;
      if (evmResilience) {
        for (const fault of [
          'rpc-outage-primary',
          'rpc-outage-secondary',
          'rpc-quota',
          'rpc-resource-limit',
          'gas-underquote',
          'paymaster-depletion',
        ])
          expect(report.faults[fault], fault).toBeGreaterThan(0);
        const depletion = await auditPaymasterWithdrawals(
          stack.provider,
          stack.acceptance.entryPoint.address,
          stack.paymasterAddress,
          withdrawals,
          beforeBlock + 1,
          lastBlock,
        );
        paymasterWithdrawals = depletion.withdrawnWei;
        report.verifiedDepletionRecoveries = verifyPaymasterRefills(
          depletion.positions,
          paymasterRefillPositions,
        );
      }
      report.actualGasCostWei = gasCost.toString();
      report.actualGasUsed = gasUsed.toString();
      report.paymasterDebitWei = (
        beforeDeposit +
        paymasterRefills -
        paymasterWithdrawals -
        depositAfter
      ).toString();
      report.paymasterRefillsWei = paymasterRefills.toString();
      report.paymasterWithdrawalsWei = paymasterWithdrawals.toString();
      report.executorRefillsWei = executorRefills.toString();
      report.bundleTransactionFeesWei = fees.toString();
      report.executorsUsed = executorsUsed.size;
      report.executorBalanceChangeWei = (
        afterExecutor - beforeExecutor
      ).toString();
      expect(report.paymasterDebitWei).toBe(gasCost.toString());
      expect(report.executorBalanceChangeWei).toBe(
        (executorRefills + gasCost - fees).toString(),
      );
      for (const count of f.signingAttempts.values()) {
        if (count !== 1)
          throw new SoakFixtureError('Repeated EVM signing attempt');
      }
      expect(f.errors).toEqual([]);
      if (loseEvmAcknowledgements) {
        let expected = 0;
        for (const ordinal of attempted) {
          if (workloadFor(ordinal, seed) === 'lost-reply') expected++;
        }
        expect(f.rpc.faults['lost-bundler-acknowledgement'] ?? 0).toBe(
          expected,
        );
      }
      expect(failures).toEqual([]);
      expect(pending.size).toBe(0);
      expect(
        attempted.size - (walletGrowth?.admitted ?? 0),
      ).toBeGreaterThanOrEqual(Math.floor((rate * seconds) / 60));
      if (walletGrowth) {
        expect(walletGrowth.ready).toBe(expectedNewWallets);
        expect(walletGrowth.admitted).toBe(expectedNewWallets);
        expect(walletGrowth.included).toBe(expectedNewWallets);
      }
      if (maximumGrowth !== undefined) {
        if (growth === null) failures.push('insufficient-capacity-samples');
        else if (growth > maximumGrowth)
          failures.push('arrival-backlog-growth-exceeded');
        expect(growth).not.toBeNull();
        expect(
          growth,
          'real EVM inclusion backlog exceeded configured growth',
        ).toBeLessThanOrEqual(maximumGrowth);
      }
      report.status = 'passed';
    } catch (error) {
      report.status = 'failed';
      if (!failures.length) failures.push('real-evm-soak-failed');
      if (
        error instanceof SoakFixtureError ||
        error instanceof WalletProviderError ||
        (error instanceof Error && error.name === 'AssertionError')
      )
        throw error;
      throw new SoakFixtureError('Real EVM soak failed during ' + phase);
    } finally {
      if (workerLoop) {
        sampleWorker();
        workerLoop.close();
      }
      if (timer) clearInterval(timer);
      await Promise.allSettled([
        run,
        settle,
        restart,
        sample,
        growing,
        fundingFault,
      ]);
      let cleanupFailed = false;
      for (const close of [
        () => application?.close(),
        () => app?.close(),
        () => setup?.close(),
        () => stack.close(),
      ]) {
        try {
          await close();
        } catch {
          cleanupFailed = true;
        }
      }
      if (cleanupFailed) {
        report.status = 'failed';
        failures.push('offline-fixture-cleanup-failed');
      }
      report.realSeconds = Math.round((performance.now() - started) / 1000);
      if (reportDirectoryReady)
        await writeSoakReport(directory, 'report', {
          ...report,
          phase,
          failures,
        });
      if (cleanupFailed)
        throw new SoakFixtureError('Offline EVM fixture cleanup failed');
      if (report.status === 'passed') console.info(JSON.stringify(report));
    }
  },
);
