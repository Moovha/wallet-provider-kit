import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Wallet } from 'ethers';
import type { fixture } from '../helpers/safe-4337.js';
import type { WalletSigningProvider } from '../../src/domain/signing.js';
import type { ProviderConfiguration } from '../../src/deployment/config.js';
import { fingerprint } from '../../src/onboarding/policy.js';
import { putRecord } from '../../src/onboarding/records.js';
import { currentRuntimePolicy } from '../../src/runtime-configuration/authority.js';
import { ApplicationCredentialCipher } from '../../src/runtime-configuration/credentials.js';
import {
  RuntimeConfigurationService,
  runtimeApplicationId,
} from '../../src/runtime-configuration/service.js';
import { SafeWalletRuntime } from '../../src/sponsorship/safe-wallet.js';
import { WalletCallsService } from '../../src/wallet-calls/service.js';
import type { EvmStack } from './evm-stack.js';
import { SoakFixtureError } from './errors.js';

/** Install the normal wallet runtime over the contracts and authority of the offline fixture. */
export const offlineBundlerAuthorization =
  'offline-bundler-authorization-with-32-characters';

export async function installedEvmRuntime(
  f: Awaited<ReturnType<typeof fixture>>,
  stack: EvmStack,
  backend: WalletSigningProvider,
  request: typeof fetch,
) {
  const config = JSON.parse(
    await readFile(
      new URL('../../docs/provider.config.safe.example.json', import.meta.url),
      'utf8',
    ),
  ) as ProviderConfiguration;
  const {
    entryPoint,
    module,
    genesisHash,
    rpcUrls,
    rpcVerification,
    paymaster,
  } = stack.acceptance;
  config.network = 'base-sepolia';
  config.policy = f.onboarding.policy;
  config.activation.enabled = true;
  config.approvedCalls = {
    policy: f.config.basePolicy,
    maxValiditySeconds: 120,
  };
  if (stack.provisioning) config.safeProvisioning = stack.provisioning;
  config.safeWallet = {
    profile: 'safe-only-4337-v1',
    entryPoint,
    module,
    genesisHash,
    bundlerAuthorization: { env: 'OFFLINE_BUNDLER' },
    runtimeDirectory: stack.launcherDirectory ?? 'soak-bundler',
    maximumSetupCostWei: stack.launcherDirectory
      ? (10n ** 18n).toString()
      : '1',
    executorBalanceWei: stack.launcherDirectory ? (10n ** 17n).toString() : '1',
    paymasterDepositWei: '1',
  };
  const { principal } = f.context;
  const applicationId = runtimeApplicationId(
    principal.issuer,
    principal.clientId,
  );
  const cipher = new ApplicationCredentialCipher(
    randomBytes(32).toString('base64'),
  );
  const seal = (reference: string, value: string, origin = '') =>
    cipher.seal(
      {
        application_id: applicationId,
        reference,
        origin,
        revision: '1',
        status: 'active',
      },
      value,
    );
  const funding = Wallet.createRandom();
  if (stack.launcherExecutorCount === 1)
    config.executionScheduling = { bundlerExecutors: 1 };
  if (stack.launcherExecutorCount === 2 || stack.walletLimit !== undefined) {
    const growthAllowance =
      BigInt(
        (stack.walletLimit ?? stack.accounts.length) - stack.accounts.length,
      ) *
      5n *
      10n ** 15n;
    await stack.fundLauncherSetup(
      funding.address,
      10n ** 18n + growthAllowance,
    );
  }
  await f.db.onboardingStore.transaction((state) => {
    const registry =
      state.deploymentBindings!['service-v1'].runtimeConfiguration!;
    const obligations = registry.obligations!.records;
    const rpcServices = rpcUrls.map((url, index) => {
      const reference = 'offline-rpc-' + index;
      (registry.credentials ??= {})[applicationId + ':' + reference] = seal(
        reference,
        url,
        new URL(url).origin,
      );
      return {
        id: reference,
        kind: 'rpc-verification' as const,
        vendor: 'Offline EVM fixture',
        credential_reference: reference,
        billing_owner: 'application' as const,
      };
    });
    obligations[applicationId + ':services'].value = rpcServices;
    obligations[applicationId + ':sponsorship'].value = {
      chain_id: 'eip155:84532',
      funding_agreement: 'offline-soak',
      account_model: 'provider-controlled-user-safe',
      asset_model: 'individual-user-wallets',
      maximum_execution_accounts:
        stack.walletLimit ?? f.config.basePolicy.accounts.length,
      funding_mode: 'balance',
      maximum_transaction_fee_wei: stack.maximumCostWei,
      maximum_pending_fees_wei: (BigInt(stack.maximumCostWei) * 20n).toString(),
      gas_limits: {
        gas_limit: '3000000',
        max_fee_per_gas: '3000000000',
        // Whole-second launcher blocks can carry slightly higher sampled tips.
        max_priority_fee_per_gas:
          stack.launcherDirectory && stack.blockSeconds >= 1
            ? '1100000000'
            : '1000000000',
        l1_fee_reserve_wei: '0',
      },
    };
    (registry.safeWalletInfrastructure ??= {})[applicationId] = {
      applicationId,
      fundingAddress: funding.address,
      fundingAccountId: f.grant.account_id!,
      fundingKey: seal('funding', funding.privateKey),
      executor: {
        address: stack.executor.address,
        key: seal('executor', stack.executor.privateKey),
      },
      paymasterSigner: {
        address: stack.paymasterSigner.address,
        key: seal('paymaster-signer', stack.paymasterSigner.privateKey),
      },
      paymaster,
    };
    putRecord(state, 'safeWalletSetupJournals', applicationId, {
      transactions: [],
    });
    const snapshot = currentRuntimePolicy(state, principal);
    const revision = fingerprint(['financial-terms', snapshot]);
    for (const grant of Object.values(state.grants)) {
      grant.actionPolicyRevision = revision;
      const retained = state.requests[grant.requestId];
      retained.actionPolicyRevision = revision;
      retained.runtimePolicy = snapshot;
    }
  });

  let launcherStarted = false;
  const authorization = offlineBundlerAuthorization;
  return async () => {
    const { issuer, subject, clientId } = f.operatorContext.principal;
    const resources = new RuntimeConfigurationService(
      f.onboarding.policy,
      f.db.onboardingStore,
      { operators: [{ issuer, subject, clientId }], rpcVerification },
      f.actions.revision,
      undefined,
      undefined,
      cipher,
    );
    const transport: typeof fetch = (url, init) => {
      if (String(url) === 'http://bundler:3000/rpc/' + applicationId)
        return request('https://bundler.example.test/rpc', init);
      if (rpcUrls.includes(String(url))) return request(url, init);
      throw new SoakFixtureError(
        'Outbound network forbidden in installed EVM fixture',
      );
    };
    const runtime = new SafeWalletRuntime(
      config,
      f.db,
      resources,
      f.onboarding,
      f.actions,
      backend,
      cipher,
      f.directory,
      authorization,
      transport,
    );
    try {
      if (stack.launcherDirectory && !launcherStarted) {
        await runtime.ensure(f.operatorContext, applicationId);
        await stack.startLauncher(applicationId, authorization);
        launcherStarted = true;
      }
      await runtime.start();
      return {
        kind: 'installed' as const,
        runtime,
        calls: new WalletCallsService(f.actions, runtime.walletDriver()),
      };
    } catch (error) {
      await runtime.close();
      throw error;
    }
  };
}
