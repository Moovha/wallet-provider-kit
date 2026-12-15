import type { PrivatePaymasterOperation } from './bundler-funding.mjs';

export function openSharedBundleFunding(input: {
  redis: {
    call(command: string, ...args: (string | number)[]): Promise<unknown>;
  };
  prefix: string;
  executors: string[];
  request(method: string, params: unknown[]): Promise<unknown>;
  checkQueue(uncoordinated: boolean): Promise<void>;
}): Promise<
  | ((input: {
      lockKey: string;
      token: string;
      wallet: string;
      nonce: number;
      entryPoint: string;
      maximumExecutorCost: bigint;
      operations: PrivatePaymasterOperation[];
    }) => Promise<boolean>)
  | undefined
>;
