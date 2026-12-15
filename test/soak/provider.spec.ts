import { mkdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { createServer } from '../../src/service/server.js';
import { runWithBackgroundRpcReads } from '../../src/execution/rpc-capacity.js';
import { soakFixture } from './fixture.js';
import { execution } from './settings.js';
import { runLoad } from './load.js';
import { applicationPolling } from './application-polling.js';
import { writeSoakReport } from './report.js';

const duration = process.env.SOAK_DURATION ?? '10m';
const match = /^(\d+)(s|m|h)$/.exec(duration);
if (!match)
  throw Error('SOAK_DURATION must be an integer followed by s, m or h');
const seconds = Number(match[1]) * { s: 1, m: 60, h: 3600 }[match[2]]!;
if (seconds < 10 || seconds > 7 * 86400)
  throw Error('SOAK_DURATION must be between ten seconds and seven days');
const rate = Number(process.env.SOAK_RATE ?? 40),
  wallets = Number(process.env.SOAK_WALLETS ?? 16),
  seed = Number(process.env.SOAK_SEED ?? 7);
if (
  ![rate, wallets, seed].every(Number.isSafeInteger) ||
  rate < 1 ||
  rate > 10000 ||
  wallets < 2 ||
  wallets > 1000 ||
  seed < 0
)
  throw Error('Invalid soak rate, wallet count or seed');
const history = Number(process.env.SOAK_HISTORY ?? 5000),
  drainSeconds = Number(process.env.SOAK_DRAIN_SECONDS ?? 300),
  faults = process.env.SOAK_FAULTS !== 'false',
  maximumBacklogGrowth =
    process.env.SOAK_MAX_BACKLOG_GROWTH === undefined
      ? undefined
      : Number(process.env.SOAK_MAX_BACKLOG_GROWTH),
  recoveryGap =
    process.env.SOAK_RECOVERY_GAP === 'true' ||
    (faults && process.env.SOAK_RECOVERY_GAP !== 'false');
if (
  (maximumBacklogGrowth !== undefined &&
    (!Number.isFinite(maximumBacklogGrowth) || maximumBacklogGrowth < 0)) ||
  !Number.isSafeInteger(history) ||
  history < 0 ||
  history > 1000000 ||
  !Number.isSafeInteger(drainSeconds) ||
  drainSeconds < 1 ||
  drainSeconds > 86400
)
  throw Error('Invalid soak history or drain duration');
const selected = process.env.SOAK_PATTERN ?? 'mixed';
if (!['same', 'many', 'mixed', 'all'].includes(selected))
  throw Error('Invalid SOAK_PATTERN');
const patterns = selected === 'all' ? ['same', 'many', 'mixed'] : [selected];

it.skipIf(execution === 'evm').each(patterns)(
  'maintains paced traffic and checks recovery invariants for %s wallets',
  async (pattern) => {
    const setup = await soakFixture({
      wallets: pattern === 'same' ? 1 : wallets,
      seed,
      durationSeconds: seconds,
      history,
      faults,
    });
    const directory = resolve(
      process.env.SOAK_REPORT_DIRECTORY ?? 'artifacts/soak',
      `${pattern}-${seed}-${Date.now()}`,
    );
    await mkdir(directory, { recursive: true, mode: 0o700 }).catch(
      async (error) => {
        await setup.close();
        throw error;
      },
    );
    let run: Promise<void> | undefined,
      settlement: Promise<boolean> | undefined;
    const failures: string[] = [],
      ordinals = new Set<number>(),
      unsettled = new Set<number>();
    const settledStages: Record<string, number> = {};
    let settledRevertingInclusions = 0;
    const arrivalSamples: { seconds: number; pending: number }[] = [];
    let arrivalEnded = false;
    const report = {
      pattern,
      seed,
      requestedRatePerMinute: rate,
      arrivalTraffic: null as Awaited<ReturnType<typeof runLoad>> | null,
      applicationPolling: null as
        ReturnType<typeof applicationPolling>['report'] | null,
      admissionConcurrency: setup.admissionConcurrency,
      maximumBacklogGrowthPerMinute: maximumBacklogGrowth ?? null,
      duration,
      tools: { load: 'k6', rpc: 'mockttp' },
      execution: 'simulated-rpc' as const,
      rpcProfile: setup.rpcProfile,
      restartTimingMilliseconds: setup.restartTimingMilliseconds,
      settlementIntervalMilliseconds: setup.settlementIntervalMilliseconds,
      status: 'running' as 'running' | 'passed' | 'failed',
      historyPerCollection: history,
      recoveryGap,
      timingIncludesAcceleratedRecovery: false,
      arrivalPhase: {
        executionBacklogGrowthPerMinute: 0 as number | null,
        seconds: 0,
        admitted: 0,
        terminal: 0,
        pending: 0,
        included: 0,
        timingMilliseconds: {} as Record<
          string,
          { samples: number; p50: number; p95: number; maximum: number }
        >,
      },
      rpcMethods: setup.rpc.methods,
      timingMilliseconds: {} as Record<
        string,
        { samples: number; p50: number; p95: number; maximum: number }
      >,
      stageCounts: {} as Record<string, number>,
      blockedReasons: {} as Record<string, number>,
      attempted: 0,
      pending: 0,
      included: 0,
      revertingInclusions: 0,
      retainedUnresolvedReservations: 0,
      maximumBacklog: 0,
      maximumActivePreparations: 0,
      maximumRpcActive: 0,
      maximumRpcWaiting: 0,
      maximumHeapBytes: 0,
      maximumRssBytes: 0,
      databaseBytes: 0,
      admitted: 0,
      complete: 0,
      expired: 0,
      failed: 0,
      unknown: 0,
      simulatedGasUsed: '0',
      simulatedGasCostWei: '0',
      simulatedPaymasterDebitWei: '0',
      faults: setup.rpc.faults,
      checks: 0,
      realSeconds: 0,
    };
    let app: Awaited<ReturnType<typeof createServer>> | undefined;
    let application: ReturnType<typeof applicationPolling> | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let monitoring = false,
      restarted = false,
      lastSample = -Infinity,
      lastProgress = 0,
      lastSettlement = -Infinity;
    let restartTask: Promise<void> | undefined,
      monitorTask: Promise<void> | undefined;
    let clock: { epoch: number; monotonic: number } | undefined;
    const started = performance.now();
    const checkpoint = () =>
      writeSoakReport(directory, 'progress', {
        ...report,
        phase: arrivalEnded ? 'recovery-drain' : 'paced-traffic',
        failures: failures.slice(0, 100),
      });
    const audit = async (phase: 'progress' | 'arrival-end' | 'final') => {
      const exhaustive = phase !== 'progress';
      const stageCounts: Record<string, number> = exhaustive
        ? {}
        : { ...settledStages };
      let admitted =
          (stageCounts.complete ?? 0) +
          (stageCounts.expired ?? 0) +
          (stageCounts.failed ?? 0),
        retainedUnresolvedReservations = 0,
        revertingInclusions = exhaustive ? 0 : settledRevertingInclusions,
        unknown = 0,
        included = 0,
        backlog = 0;
      const timings: Record<string, number[]> = {};
      const blockedReasons: Record<string, number> = {};
      for (const ordinal of exhaustive ? ordinals : [...unsettled]) {
        const { batch, execution, sponsorship, sourceReleased } =
          await setup.record(ordinal);
        if (!batch) {
          if (phase === 'final') failures.push('missing-durable-batch');
          continue;
        }
        admitted++;
        if (exhaustive)
          for (const [label, from, to] of [
            ['preparation', 'preparation_started_at', 'prepared_at'],
            ['sponsorship', 'sponsorship_started_at', 'paymaster_signed_at'],
            ['signing', 'signing_started_at', 'signed_at'],
            ['dispatch', 'submission_started_at', 'accepted_at'],
            ['prepareToDispatch', 'preparation_started_at', 'accepted_at'],
            ['dispatchToInclusion', 'submission_started_at', 'included_at'],
            ['queueToInclusion', 'queued_at', 'included_at'],
          ]) {
            const start = Date.parse(batch.timings?.[from] ?? ''),
              end = Date.parse(batch.timings?.[to] ?? '');
            if (Number.isFinite(start) && Number.isFinite(end) && end >= start)
              (timings[label] ??= []).push(end - start);
          }

        const stage = batch.stage;
        const terminal =
          stage === 'complete' || stage === 'expired' || stage === 'failed';
        stageCounts[stage] = (stageCounts[stage] ?? 0) + 1;
        if (stage === 'blocked' && batch.lastFailure)
          blockedReasons[batch.lastFailure.code] =
            (blockedReasons[batch.lastFailure.code] ?? 0) + 1;
        const reservationUnresolved =
          !!sponsorship &&
          !execution &&
          !sponsorship.signatureCollection?.expiry &&
          !sourceReleased;
        if (reservationUnresolved) retainedUnresolvedReservations++;
        if (
          sourceReleased &&
          sponsorship &&
          !sponsorship.signatureCollection &&
          (setup.f.db.hasActionAttempts(sponsorship.id) ||
            setup.f.db.hasActionAttempts(sponsorship.signingActionId))
        )
          failures.push('unsigned-release-with-signing-exposure');
        const reverted = execution?.observation.receipt?.status === '0x0';
        if (reverted) revertingInclusions++;
        if (!terminal) {
          backlog++;
          if (stage === 'included') included++;
        }
        const op =
          execution && setup.rpc.operations.get(execution.userOperationHash);
        const dispatchUnknown =
          execution?.dispatch?.state === 'unknown' &&
          !['included', 'safe', 'finalized', 'expired'].includes(
            execution.observation.state,
          );
        if (dispatchUnknown) unknown++;
        if (
          terminal &&
          !reservationUnresolved &&
          !dispatchUnknown &&
          unsettled.delete(ordinal)
        ) {
          settledStages[stage] = (settledStages[stage] ?? 0) + 1;
          if (reverted) settledRevertingInclusions++;
        }
        if (
          stage === 'complete' &&
          (!op ||
            op.height === undefined ||
            execution?.observation.state !== 'finalized' ||
            execution.observation.receipt?.blockHash !==
              setup.rpc.blockHash(op.height))
        )
          failures.push('incorrect-completion');
        const proof =
          execution?.observation.expiry ??
          sponsorship?.signatureCollection?.expiry;
        if (
          proof &&
          (op?.height !== undefined ||
            BigInt(proof.blockTimestamp) <= BigInt(proof.validUntil))
        )
          failures.push('invalid-expiry-release');
        if (
          execution?.observation.receipt &&
          ['included', 'safe', 'finalized'].includes(
            execution.observation.state,
          )
        ) {
          // Read-only observations may become stale between passes; terminal completion must be canonical.
          if (
            execution.observation.state === 'finalized' &&
            (op?.height === undefined ||
              execution.observation.receipt.blockHash !==
                setup.rpc.blockHash(op.height))
          )
            failures.push('false-finality');
        }
        if (
          execution?.observation.actualGasCost !== undefined &&
          op?.height !== undefined &&
          BigInt(execution.observation.actualGasCost) !== setup.rpc.gasCost(op)
        )
          failures.push('incorrect-gas-cost');
        if (
          execution?.observation.actualGasUsed !== undefined &&
          op?.height !== undefined &&
          BigInt(execution.observation.actualGasUsed) !== setup.rpc.gasUsed(op)
        )
          failures.push('incorrect-gas-used');
        if (
          op?.height !== undefined &&
          sponsorship &&
          setup.rpc.gasCost(op) > BigInt(sponsorship.maximumCostWei)
        )
          failures.push('gas-reservation-exceeded');
        report.checks++;
      }
      if (exhaustive) {
        report.timingMilliseconds = Object.fromEntries(
          Object.entries(timings).map(([label, values]) => {
            values.sort((a, b) => a - b);
            return [
              label,
              {
                samples: values.length,
                p50: values[Math.floor((values.length - 1) * 0.5)],
                p95: values[Math.floor((values.length - 1) * 0.95)],
                maximum: values.at(-1)!,
              },
            ];
          }),
        );
        for (const count of setup.rpc.submissions.values())
          if (count !== 1) failures.push('duplicate-dispatch');
        for (const count of setup.signingAttempts.values())
          if (count !== 1) failures.push('duplicate-signing-effect');
      }
      const { complete = 0, expired = 0, failed = 0 } = stageCounts;
      report.maximumBacklog = Math.max(report.maximumBacklog, backlog);
      Object.assign(report, {
        stageCounts,
        blockedReasons,
        attempted: ordinals.size,
        admitted,
        pending: backlog,
        included,
        retainedUnresolvedReservations,
        revertingInclusions,
        complete,
        expired,
        failed,
        unknown,
      });
      const resources = setup.status(),
        memory = process.memoryUsage();
      report.maximumActivePreparations = Math.max(
        report.maximumActivePreparations,
        resources.active,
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
      report.maximumHeapBytes = Math.max(
        report.maximumHeapBytes,
        memory.heapUsed,
      );
      report.maximumRssBytes = Math.max(report.maximumRssBytes, memory.rss);
      if (
        resources.active > resources.maximumActive ||
        resources.durableWaiting > resources.maximumActive ||
        resources.rpc.active >
          resources.rpc.endpoints * resources.rpc.maximumConcurrentReads ||
        resources.rpc.waiting >
          resources.rpc.endpoints * resources.rpc.maximumQueuedReads
      )
        failures.push('resource-bound-exceeded');
      report.databaseBytes = (
        await Promise.all(
          ['provider.sqlite', 'provider.sqlite-wal', 'provider.sqlite-shm'].map(
            async (file) =>
              stat(resolve(setup.f.directory, file))
                .then((value) => value.size)
                .catch((error: NodeJS.ErrnoException) => {
                  if (error.code === 'ENOENT') return 0;
                  throw error;
                }),
          ),
        )
      ).reduce((sum, size) => sum + size, 0);
      if (failures.length > 100) failures.length = 100;
      report.realSeconds = Math.round((performance.now() - started) / 1000);
      if (
        !arrivalEnded &&
        report.realSeconds >= 60 &&
        report.realSeconds <= seconds
      )
        arrivalSamples.push({
          seconds: report.realSeconds,
          pending: backlog - included,
        });
      if (report.realSeconds - lastProgress >= 30) {
        lastProgress = report.realSeconds;
        await checkpoint();
        console.info(
          JSON.stringify({
            pattern,
            seconds: report.realSeconds,
            admitted,
            pending: backlog,
            complete,
            expired,
            failed,
            unknown,
          }),
        );
      }
      return backlog;
    };
    try {
      app = await createServer({
        documentation: false,
        service:
          {} as import('../../src/domain/embedded-wallet.js').EmbeddedWalletService,
        walletCalls: setup.stableCalls,
        authenticate: async (authorization, scope) => {
          if (
            authorization !== 'Bearer offline-soak' ||
            !setup.f.context.principal.scopes.includes(scope)
          )
            throw Error('Invalid offline authorization');
          return setup.f.context.principal;
        },
        ready: async () => true,
        authorizationServer: {
          register(server) {
            server.addHook('onResponse', async (request) => {
              const body = request.body as
                { id?: unknown; method?: unknown } | undefined;
              if (
                body?.method === 'wallet_sendCalls' &&
                typeof body.id === 'number' &&
                !ordinals.has(body.id)
              ) {
                ordinals.add(body.id);
                unsettled.add(body.id);
                application!.trackBatch(
                  (request.params as { accountId: string }).accountId,
                  `soak-${seed}-${body.id}`,
                );
              }
            });
          },
        },
      });
      const origin = await app.listen({ host: '127.0.0.1', port: 0 });
      application = applicationPolling(
        origin,
        setup.f.config.acceptance.domain.chainId,
      );
      report.applicationPolling = application.report;
      await checkpoint();
      timer = setInterval(() => {
        if (clock)
          vi.setSystemTime(clock.epoch + performance.now() - clock.monotonic);
        setup.rpc.advance();
        if (restartTask) return;
        if (!restarted && performance.now() - started > (seconds * 1000) / 2) {
          restarted = true;
          restartTask = Promise.allSettled([run, settlement, monitorTask])
            .then(() => setup.restart())
            .catch(() => {
              failures.push('unexpected-restart-error');
            })
            .finally(() => {
              restartTask = undefined;
            });
          return;
        }
        if (!run)
          run = setup.ports.driver
            .runOnce(undefined, false)
            .catch(() => {
              failures.push('unexpected-driver-error');
            })
            .finally(() => {
              run = undefined;
            });
        if (
          !settlement &&
          performance.now() - lastSettlement >=
            setup.settlementIntervalMilliseconds
        ) {
          lastSettlement = performance.now();
          settlement = runWithBackgroundRpcReads(() =>
            setup.ports.driver.settleOnce(),
          )
            .catch(() => {
              failures.push('unexpected-settlement-error');
              return false;
            })
            .finally(() => {
              settlement = undefined;
            });
        }
        if (!monitoring && performance.now() - lastSample > 5000) {
          monitoring = true;
          lastSample = performance.now();
          monitorTask = audit('progress')
            .then(() => undefined)
            .catch(() => {
              failures.push('unexpected-audit-error');
            })
            .finally(() => {
              monitoring = false;
              monitorTask = undefined;
            });
        }
      }, 100);
      report.arrivalTraffic = await runLoad(directory, {
        origin,
        duration,
        seconds,
        rate,
        seed,
        pattern,
        accounts: setup.f.config.basePolicy.accounts.map(
          (account) => account.accountId,
        ),
        target: setup.f.input.calls[0].to,
        selector: setup.f.input.calls[0].data.slice(0, 10),
        chainId: setup.f.config.acceptance.domain.chainId,
        applicationAction: setup.f.input.application_action,
      });
      setup.rpc.faultsEnabled = false;
      // Independent historical recovery phase; the paced traffic run above uses real time.
      clearInterval(timer);
      timer = undefined;
      await Promise.allSettled([run, settlement, restartTask, monitorTask]);
      run = undefined;
      settlement = undefined;
      await audit('arrival-end');
      arrivalEnded = true;
      const first = arrivalSamples[0],
        last = arrivalSamples.at(-1);
      const executionBacklogGrowthPerMinute =
        first && last && last.seconds > first.seconds
          ? Math.round(
              (((last.pending - first.pending) * 60) /
                (last.seconds - first.seconds)) *
                100,
            ) / 100
          : null;
      report.arrivalPhase = {
        executionBacklogGrowthPerMinute,
        seconds: report.realSeconds,
        admitted: report.admitted,
        terminal: report.complete + report.failed + report.expired,
        pending: report.pending,
        included: report.included,
        timingMilliseconds: structuredClone(report.timingMilliseconds),
      };
      await checkpoint();
      if (recoveryGap) {
        // The historical recovery phase is accelerated independently of real paced traffic.
        vi.useFakeTimers({ toFake: ['Date'] });
        clock = {
          epoch: Date.now() + 40000 * 1000,
          monotonic: performance.now(),
        };
        vi.setSystemTime(clock.epoch);
        setup.rpc.skipHistory(40000n, clock.epoch);
        report.timingIncludesAcceleratedRecovery = true;
      }
      const until = performance.now() + drainSeconds * 1000;
      let pending = Infinity;
      while (performance.now() < until) {
        if (clock)
          vi.setSystemTime(clock.epoch + performance.now() - clock.monotonic);
        setup.rpc.advance();
        await setup.ports.driver.runOnce(undefined, false);
        await runWithBackgroundRpcReads(() => setup.ports.driver.settleOnce());
        pending = await audit('progress');
        if (!pending) break;
        await delay(100);
      }
      if (!restarted) {
        await setup.restart();
        restarted = true;
      }
      await audit('progress');
      const totalFields = [
        'stageCounts',
        'blockedReasons',
        'attempted',
        'admitted',
        'pending',
        'included',
        'retainedUnresolvedReservations',
        'revertingInclusions',
        'complete',
        'expired',
        'failed',
        'unknown',
      ] as const;
      const progressTotals = totalFields.map((field) => report[field]);
      await audit('final');
      expect(totalFields.map((field) => report[field])).toEqual(progressTotals);
      report.realSeconds = Math.round((performance.now() - started) / 1000);
      const canonical = [...setup.rpc.operations.values()].filter(
        (op) => op.height !== undefined,
      );
      const gasCost = canonical.reduce(
        (sum, op) => sum + setup.rpc.gasCost(op),
        0n,
      );
      report.simulatedGasCostWei = gasCost.toString();
      report.simulatedGasUsed = canonical
        .reduce((sum, op) => sum + setup.rpc.gasUsed(op), 0n)
        .toString();
      report.simulatedPaymasterDebitWei = (
        setup.rpc.balance +
        setup.rpc.fundingChanges.reduce(
          (sum, change) => sum + change.delta,
          0n,
        ) -
        setup.rpc.balanceAt()
      ).toString();
      expect(report.simulatedPaymasterDebitWei).toBe(
        report.simulatedGasCostWei,
      );
      expect(setup.errors).toEqual([]);
      expect(failures).toEqual([]);
      if (pending !== 0) failures.push('recovery-drain-incomplete');
      expect(pending).toBe(0);
      await application.finish();
      expect(ordinals.size).toBeGreaterThanOrEqual(
        Math.floor((rate * seconds) / 60),
      );
      if (maximumBacklogGrowth !== undefined) {
        expect(
          executionBacklogGrowthPerMinute,
          'at least two post-warmup samples are required',
        ).not.toBeNull();
        expect(
          executionBacklogGrowthPerMinute,
          'arrival backlog grew faster than configured',
        ).toBeLessThanOrEqual(maximumBacklogGrowth);
      }
      report.status = 'passed';
      console.info(JSON.stringify(report));
    } catch (error) {
      report.status = 'failed';
      if (!failures.length) failures.push('soak-assertion-or-runner-failure');
      throw error;
    } finally {
      report.realSeconds = Math.round((performance.now() - started) / 1000);
      if (timer) clearInterval(timer);
      await Promise.allSettled([run, settlement, restartTask, monitorTask]);
      vi.useRealTimers();
      await application?.close();
      await app?.close();
      await setup.close();
      await writeSoakReport(directory, 'report', { ...report, failures });
    }
  },
);
