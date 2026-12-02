import type { PrivatePaymasterOperation } from './bundler-funding.mjs';

interface RecoveryConfiguration {
  safeMode?: boolean;
  redisKeyPrefix: string;
  redisEndpoint?: string;
  chainId: number;
  entrypoints: string[];
  publicClient: {
    getTransactionCount(input: {
      address: `0x${string}`;
      blockTag: 'latest' | 'pending';
    }): Promise<number>;
  };
}
interface RedisCommands {
  call(command: string, ...args: (string | number)[]): Promise<unknown>;
}
export function initializePrivateProcessing(
  config: RecoveryConfiguration,
): Promise<void>;
export function withExecutorLease<T>(
  config: Pick<
    RecoveryConfiguration,
    'safeMode' | 'redisKeyPrefix' | 'chainId'
  >,
  address: string,
  work: () => Promise<T>,
): Promise<T>;
export function executorClaim(): {
  legacy?: boolean;
  jobKey?: string;
  lockKey?: string;
  token?: string;
  prefix?: string;
  entrypoints?: string[];
};
export function createRecoverableWalletPool(input: {
  redis: RedisCommands;
  config: RecoveryConfiguration;
  entries: string[];
  logger: { error(message: string): void };
}): Promise<{
  size(): Promise<number>;
  pop(): Promise<string | null>;
  push(wallet: string): Promise<void>;
  lock(wallet: string): Promise<void>;
}>;
export class PrivateQueueWriteError extends Error {}
export class PrivateBundleFundingDeferred extends Error {}
export function assertSharedBundleFunding(
  config: Pick<
    RecoveryConfiguration,
    'safeMode' | 'redisKeyPrefix' | 'chainId'
  >,
  wallet: string,
  nonce: number,
  entryPoint: string,
  maximumExecutorCost: bigint,
  operations: PrivatePaymasterOperation[],
): Promise<boolean>;
export function hasPrivateProcessing(
  config: Pick<RecoveryConfiguration, 'redisKeyPrefix' | 'chainId'>,
  entryPoint: string,
  hash: string,
): Promise<boolean>;
