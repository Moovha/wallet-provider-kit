export interface PrivatePaymasterOperation {
  sender?: string;
  nonce?: bigint;
  paymaster?: string | null;
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  paymasterVerificationGasLimit?: bigint | null;
  paymasterPostOpGasLimit?: bigint | null;
  maxFeePerGas: bigint;
}
export function requiredPaymasterPrefund(
  operation: PrivatePaymasterOperation,
): bigint;
export function reservePaymasterPrefund(input: {
  scope: object;
  entryPoint: string;
  userOp: PrivatePaymasterOperation;
  balances: Record<string, bigint>;
  readBalance(paymaster: `0x${string}`): Promise<bigint>;
  readNonce?(): Promise<bigint>;
}): Promise<boolean>;
export function privateOperationExpired(operation: {
  signature: string;
}): boolean;
export function privateOperationStale(operation: object): boolean;
export function isPrivatePaymasterFundingRejection(input: {
  userOp: { paymaster?: string | null; signature: string };
  reason: string;
}): boolean;
export function readBundleParameter<T>(
  read: () => Promise<T>,
  wait?: (milliseconds: number) => Promise<void>,
): Promise<T>;
export function orderBundleNonces<
  T extends { userOp: { sender: string; nonce: bigint } },
>(userOps: readonly T[]): T[];
