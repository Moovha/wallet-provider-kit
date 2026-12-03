import { fingerprint } from '../onboarding/policy.js';
import type { ProviderConfiguration } from '../deployment/config.js';
import type { PinnedContract } from '../execution/approved-calls.js';
export interface EntryPointTransition {
  from: { entryPoint: PinnedContract; module: PinnedContract };
  to: { entryPoint: PinnedContract; module: PinnedContract };
  actionPolicyRevision: string;
  policyBinding: string;
}
/** Execution transport changes preserve consent only when all delegated policy and other wallet settings remain equal. */
export function executionPolicyBinding(config: ProviderConfiguration): string {
  const {
    entryPoint: _entry,
    module: _module,
    ...settings
  } = config.safeWallet!;
  return fingerprint([config.approvedCalls, settings]);
}
export function transitionMatches(
  config: ProviderConfiguration,
  transition: EntryPointTransition,
): boolean {
  return (
    transition.policyBinding === executionPolicyBinding(config) &&
    fingerprint(transition.to) ===
      fingerprint({
        entryPoint: config.safeWallet!.entryPoint,
        module: config.safeWallet!.module,
      })
  );
}
