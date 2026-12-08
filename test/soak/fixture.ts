import { randomUUID } from 'node:crypto';
import { Wallet, toQuantity } from 'ethers';
import { getLocal } from 'mockttp';
import { fixture } from '../helpers/safe-4337.js';
import { getRecord, matchingRecords } from '../../src/onboarding/records.js';
import { fingerprint } from '../../src/onboarding/policy.js';
import { WalletProviderError } from '../../src/domain/signing.js';
import { RpcReader } from '../../src/execution/chain.js';
import {
  configureRpcScheduling,
  rpcSchedulingStatus,
} from '../../src/execution/rpc-capacity.js';
import { FundingDepositReader } from '../../src/sponsorship/funding-deposit.js';
import { FundingInclusionReconciler } from '../../src/sponsorship/funding-reconciliation.js';
import { applicationGasBudgetId } from '../../src/sponsorship/budget.js';
import { Safe4337SigningService } from '../../src/sponsorship/signing.js';
import { PreparationWorkPool } from '../../src/sponsorship/work-pool.js';
import {
  UserOperationExecutionCoordinator,
  UserOperationWalletCallsDriver,
  userOperationExecutionBinding,
} from '../../src/sponsorship/index.js';
import { WalletCallsService } from '../../src/wallet-calls/service.js';
import { EvmRpc, type EvmStack } from './evm-stack.js';
import { SimulatedRpc } from './simulated-rpc.js';
import { workloadFor } from './workloads.mjs';
import { rpcProfile, loseEvmAcknowledgements, evmRuntime } from './settings.js';
import { installedEvmRuntime } from './installed-evm.js';

export interface SoakOptions {
  wallets: number;
  seed: number;
  durationSeconds: number;
  history: number;
  faults: boolean;
}
async function runtimeFixture(options: SoakOptions, evm?: EvmStack) {
  const installed =
    !!evm && (evmRuntime !== 'direct' || !!evm.launcherDirectory);
  const bundler = {
    profile: 'safe4337-bundler-v07' as const,
    url: 'https://bundler.example.test/rpc',
    maxLogRange: 1000,
  };
  const horizon = options.durationSeconds * 4 + 12 * 3600;
  const f = await fixture(
    (config) => {
      if (evm) {
        config.acceptance = evm.acceptance;
        config.paymaster = {
          url: evm.paymasterUrl,
          maximumVerificationGas: '0x493e0',
          maximumPostOpGas: '0x186a0',
          l1FeeReserveWei: '0',
        };
      }
      config.acceptance.aggregateReads = rpcProfile === 'service';
      config.acceptance.rpcVerification =
        rpcProfile === 'service' ? 'single' : 'quorum';
      config.submissionBinding = userOperationExecutionBinding(bundler);
      config.basePolicy.lifetimeOperations = '1000000000';
      config.sponsors = [
        {
          clientId: 'application',
          funding: {
            maximumOperationCostWei: evm?.maximumCostWei ?? '10000000',
            maximumPendingWei: evm
              ? (BigInt(evm.maximumCostWei) * 20n).toString()
              : '200000000',
          },
        },
      ];
      for (let i = 1; i < options.wallets; i++)
        config.basePolicy.accounts.push({
          ...config.basePolicy.accounts[0],
          ...(evm?.accounts[i] ?? { address: Wallet.createRandom().address }),
          accountId: randomUUID(),
        });
    },
    evm?.transfers?.recipient,
    undefined,
    true,
    false,
    false,
    evm
      ? {
          wallet: evm.owner,
          target: evm.target,
          account: evm.accounts[0],
          multiSend: evm.multiSend,
          additionalCalls: [
            ...(evm.adapter?.authority ?? []),
            ...(evm.transfers ? [evm.transfers.authority] : []),
          ],
          maximumNativeTransferWei: evm.transfers?.maximumValue,
          request: evm.request,
          maximumGasBudgetWei: evm.maximumCostWei,
        }
      : undefined,
    false,
    { claimAgeSeconds: horizon, accessSeconds: horizon },
    evm !== undefined,
  );
  (f.context.principal.scopes as string[]).push(
    'wallet:execute',
    'wallet:execute:read',
    'wallet:access:read',
    'wallet:account:read',
  );
  await f.db.onboardingStore.transaction((state) => {
    const account = state.accounts[f.grant.account_id!],
      grant = state.grants[f.grant.grant_id!],
      request = state.requests[grant.requestId],
      wallet = state.safeWalletAccounts![account.id];
    for (const binding of f.config.basePolicy.accounts.slice(1)) {
      const requestId = randomUUID(),
        grantId = randomUUID(),
        id = binding.accountId;
      state.accounts[id] = { ...account, id };
      state.requests[requestId] = {
        ...request,
        id: requestId,
        accountId: id,
        grantId,
      };
      state.grants[grantId] = {
        ...grant,
        id: grantId,
        accountId: id,
        requestId,
      };
      state.safeWalletAccounts![id] = {
        ...wallet,
        accountId: id,
        binding,
        signer: { ...wallet.signer, accountId: id },
      };
    }
    for (let i = 0; i < options.history; i++) {
      const id = 'historical-' + i;
      (state.userOperationBatches ??= {})[id] = {
        id,
        stage: 'complete',
        sequence: i,
        configurationHash: 'history',
        metadata: { sender: f.config.basePolicy.accounts[0].address },
      } as never;
      (state.userOperationExecutions ??= {})[id] = {
        operationId: id,
        observation: { state: 'finalized' },
      } as never;
    }
  });
  const rpc = evm
    ? new EvmRpc(
        evm,
        options.seed,
        loseEvmAcknowledgements,
        installed && !evm.launcherDirectory,
      )
    : new SimulatedRpc(f.config, options.seed, f.request);
  rpc.faultsEnabled = options.faults;
  if (rpc instanceof SimulatedRpc)
    rpc.paymasterFaults = process.env.SOAK_PAYMASTER_FAULTS === 'true';
  const mock = getLocal({
    recordTraffic: false,
    debug: false,
    suggestChanges: false,
    maxBodySize: 65536,
  });
  await mock.start(0);
  try {
    const errors: string[] = [];
    await mock.forAnyRequest().thenCallback(async (request) => {
      if (
        !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(
          request.remoteIpAddress ?? '',
        )
      )
        return { statusCode: 403 };
      try {
        const body = await request.body.getJson();
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          !('method' in body) ||
          typeof body.method !== 'string' ||
          !('params' in body) ||
          !Array.isArray(body.params)
        )
          throw Error('Invalid fixture RPC request');
        const endpoint = request.path.slice(1);
        const args = {
          id: 'id' in body ? body.id : null,
          method: body.method,
          params: body.params,
        };
        if (
          rpc instanceof EvmRpc &&
          evm?.launcherDirectory &&
          endpoint === 'bundler'
        )
          return await rpc.respond(
            endpoint,
            args,
            typeof request.headers.authorization === 'string'
              ? request.headers.authorization
              : undefined,
          );
        return await rpc.respond(endpoint, args);
      } catch {
        if (errors.length < 20) errors.push('rpc-fixture-error');
        return { statusCode: 500, body: '' };
      }
    });
    const targets = new Map<string, string>([
      [bundler.url, 'bundler'],
      [f.config.paymaster.url, 'paymaster'],
      ...f.config.acceptance.rpcUrls.map((url, i): [string, string] => [
        url,
        i === 0 ? 'primary' : 'secondary',
      ]),
    ]);
    const transport: typeof fetch = (url, init) => {
      const endpoint = targets.get(String(url));
      if (!endpoint) throw Error('Outbound network forbidden in soak fixture');
      return fetch(mock.urlFor('/' + endpoint), init);
    };
    configureRpcScheduling(transport);
    const pool = new PreparationWorkPool(10, 100);
    let maximumPreparing = 0,
      signerLoss = false;
    const signingAttempts = new Map<string, number>();
    const backend = {
      ...f.backend,
      signTypedData: async (
        ...args: Parameters<typeof f.backend.signTypedData>
      ) => {
        const attemptId = args[2];
        const count = (signingAttempts.get(attemptId) ?? 0) + 1;
        signingAttempts.set(attemptId, count);
        if (count > 1) throw Error('Repeated private signing effect');
        const signature = await f.backend.signTypedData(...args);
        if (
          !evm &&
          rpc.faultsEnabled &&
          !signerLoss &&
          signingAttempts.size === 13
        ) {
          signerLoss = true;
          rpc.count('lost-signature');
          throw Error('Simulated signer response loss');
        }
        return signature;
      },
    };
    const budgetId = applicationGasBudgetId(
      f.onboarding.policy.provider.origin,
      f.context.principal.issuer,
      f.context.principal.clientId,
    );
    const composeDirect = () => {
      const deposits = new FundingDepositReader(),
        ledger = new FundingInclusionReconciler(f.db.fundingLedger);
      const reader = new RpcReader(
        f.config.acceptance.rpcUrls[0],
        transport,
        4,
        true,
      );
      const signing = new Safe4337SigningService(
        f.actions,
        f.db,
        f.config,
        {
          backend,
          authorization: async () => 'Bearer offline',
          authorizeSponsorship: async (_context, terms) => ({
            termsHash: fingerprint(terms),
            consentReference: 'offline-soak-consent',
            funding: await ledger.read(
              budgetId,
              () =>
                deposits.read(
                  reader,
                  'offline-soak',
                  f.config.acceptance.entryPoint.address,
                  f.config.acceptance.paymaster.address,
                ),
              reader,
            ),
          }),
        },
        transport,
      );
      if (evm)
        evm.authorizeWith((request) =>
          signing.authorizeLocalPaymaster(request),
        );
      const execution = new UserOperationExecutionCoordinator(
        f.actions,
        f.db,
        signing,
        bundler,
        async () => 'Bearer offline',
        transport,
      );
      const driver = new UserOperationWalletCallsDriver(
        f.actions,
        f.db,
        execution,
        {
          gas: evm?.gas ?? f.operation,
          pollIntervalSeconds: 0.1,
          maxConcurrentAccounts: 10,
        },
        undefined,
        (work) =>
          pool.tryRun(async () => {
            maximumPreparing = Math.max(maximumPreparing, pool.status.active);
            await work();
          }),
        async (operation) => {
          const workload = rpc.workload(operation.sender, operation.callData);
          if (workload === 'preflight-revert') {
            rpc.count('preflight-revert');
            throw new WalletProviderError(
              'wallet_provider_rejected',
              'not_dispatched',
            );
          }
          return {
            ...operation,
            callGasLimit: toQuantity(
              workload === 'gas-heavy'
                ? evm
                  ? 800000
                  : 220000
                : workload === 'atomic'
                  ? evm
                    ? 600000
                    : 180000
                  : evm
                    ? 300000
                    : 100000,
            ),
          };
        },
        () => undefined,
      );
      driver.start();
      return {
        kind: 'direct' as const,
        driver,
        calls: new WalletCallsService(f.actions, driver),
      };
    };
    const compose =
      installed && evm
        ? await installedEvmRuntime(f, evm, backend, transport)
        : composeDirect;
    let ports = await compose();
    const stopExecution = () =>
      ports.kind === 'installed' ? ports.runtime.close() : ports.driver.stop();
    let restarting: Promise<void> | undefined;
    const restartTimingMilliseconds: Partial<
      Record<
        | 'drainRequests'
        | 'stopRuntime'
        | 'storageClose'
        | 'storageOpen'
        | 'serviceRestore'
        | 'runtimeRestore',
        number
      >
    > = {};
    const apiRequests = new Set<Promise<unknown>>();
    const activeByWallet = new Map<string, number>();
    let activeAdmissions = 0;
    const admissionConcurrency = { maximum: 0, sameWalletMaximum: 0 };
    const stableCalls = new Proxy({} as WalletCallsService, {
      get(_target, key) {
        if (key === 'request')
          return async (...args: Parameters<WalletCallsService['request']>) => {
            await restarting;
            const accountId = args[1];
            const admission = args[2] === 'wallet_sendCalls';
            const request = ports.calls.request(...args);
            apiRequests.add(request);
            if (admission) {
              const active = (activeByWallet.get(accountId) ?? 0) + 1;
              activeByWallet.set(accountId, active);
              admissionConcurrency.maximum = Math.max(
                admissionConcurrency.maximum,
                ++activeAdmissions,
              );
              admissionConcurrency.sameWalletMaximum = Math.max(
                admissionConcurrency.sameWalletMaximum,
                active,
              );
            }
            try {
              return await request;
            } finally {
              apiRequests.delete(request);
              if (admission) {
                activeAdmissions--;
                const remaining = activeByWallet.get(accountId)! - 1;
                if (remaining) activeByWallet.set(accountId, remaining);
                else activeByWallet.delete(accountId);
              }
            }
          };
        const value = Reflect.get(ports.calls, key);
        return typeof value === 'function' ? value.bind(ports.calls) : value;
      },
    });
    const record = (ordinal: number) =>
      f.db.onboardingStore.read!((state) => {
        const id = `soak-${options.seed}-${ordinal}`;
        const batch = matchingRecords(
          state,
          'userOperationBatches',
          'metadata.id',
          id,
        )[0];
        const execution = batch?.operationId
          ? getRecord(state, 'userOperationExecutions', batch.operationId)
          : undefined;
        const sponsorship = batch?.operationId
          ? getRecord(state, 'sponsorships', batch.operationId)
          : undefined;
        return {
          batch,
          execution,
          sponsorship,
          sourceReleased: batch?.operationId
            ? getRecord(state, 'supportedActions', batch.operationId)
                ?.nonceReleased === true
            : false,
          workload: workloadFor(ordinal, options.seed),
        };
      });
    return {
      f,
      rpcProfile,
      settlementIntervalMilliseconds: 1000,
      rpc,
      transport,
      stableCalls,
      admissionConcurrency,
      record,
      errors,
      signingAttempts,
      get ports() {
        return ports;
      },
      stopExecution,
      status: () => {
        if (ports.kind === 'installed') {
          const status = ports.runtime.schedulingStatus();
          maximumPreparing = Math.max(maximumPreparing, status.active);
          return { ...status, maximumPreparing };
        }
        return {
          ...pool.status,
          maximumPreparing,
          rpc: rpcSchedulingStatus(transport),
        };
      },
      restartTimingMilliseconds,
      restart: async () => {
        let resume!: () => void;
        restarting = new Promise<void>((resolve) => {
          resume = resolve;
        });
        try {
          const started = performance.now();
          await Promise.allSettled([...apiRequests]);
          const drained = performance.now();
          restartTimingMilliseconds.drainRequests = drained - started;
          await stopExecution();
          restartTimingMilliseconds.stopRuntime = performance.now() - drained;
          Object.assign(restartTimingMilliseconds, await f.restart());
          const restoring = performance.now();
          ports = await compose();
          restartTimingMilliseconds.runtimeRestore =
            performance.now() - restoring;
          rpc.count('provider-restart');
        } finally {
          restarting = undefined;
          resume();
        }
      },
      close: async () => {
        try {
          await stopExecution();
        } finally {
          await mock.stop();
        }
      },
    };
  } catch (error) {
    await mock.stop();
    throw error;
  }
}

export async function soakFixture(options: SoakOptions) {
  const setup = await runtimeFixture(options);
  if (!(setup.rpc instanceof SimulatedRpc) || setup.ports.kind !== 'direct')
    throw Error('Expected simulated fixture');
  return setup as Omit<typeof setup, 'rpc' | 'ports'> & {
    rpc: SimulatedRpc;
    ports: Extract<typeof setup.ports, { kind: 'direct' }>;
  };
}
export async function evmSoakFixture(options: SoakOptions, stack: EvmStack) {
  if (options.faults)
    throw Error(
      'Real EVM traffic currently requires SOAK_FAULTS=false; use the recovery integration and simulated fault suite separately',
    );
  const setup = await runtimeFixture(options, stack);
  if (!(setup.rpc instanceof EvmRpc)) throw Error('Expected EVM fixture');
  return setup as Omit<typeof setup, 'rpc'> & { rpc: EvmRpc };
}
