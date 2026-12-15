import { WalletProviderError } from '../domain/signing.js';

/** Shared endpoint resources; these bounds do not authorize provider effects. */
export interface RpcSchedulingConfiguration {
  maximumConcurrentReads?: number;
  maximumBackgroundReads?: number;
  maximumQueuedReads?: number;
  maximumQueuedBackgroundReads?: number;
  maximumPendingReadsPerReader?: number;
  queueWaitMilliseconds?: number;
}
export function resolveRpcScheduling(
  input: RpcSchedulingConfiguration = {},
): Required<RpcSchedulingConfiguration> {
  const maximumConcurrentReads = input.maximumConcurrentReads ?? 8;
  const maximumQueuedReads = input.maximumQueuedReads ?? 64;
  const options = {
    maximumConcurrentReads,
    maximumBackgroundReads:
      input.maximumBackgroundReads ?? Math.min(2, maximumConcurrentReads),
    maximumQueuedReads,
    maximumQueuedBackgroundReads:
      input.maximumQueuedBackgroundReads ?? Math.min(32, maximumQueuedReads),
    maximumPendingReadsPerReader: input.maximumPendingReadsPerReader ?? 64,
    queueWaitMilliseconds: input.queueWaitMilliseconds ?? 3000,
  };
  if (
    Object.entries(options).some(
      ([key, value]) =>
        !Number.isSafeInteger(value) ||
        value <
          ([
            'maximumBackgroundReads',
            'maximumQueuedReads',
            'maximumQueuedBackgroundReads',
          ].includes(key)
            ? 0
            : 1),
    ) ||
    options.maximumBackgroundReads > maximumConcurrentReads ||
    options.maximumQueuedBackgroundReads > maximumQueuedReads ||
    options.queueWaitMilliseconds > 0x7fffffff
  )
    throw new WalletProviderError('wallet_provider_configuration');
  return Object.freeze(options);
}
