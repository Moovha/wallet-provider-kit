import type { SignedUserOperationV07 } from './bundler.js';
import type {
  WalletCallsReceipt,
  WalletCallsMetadata,
  WalletCallsBatchSummary,
} from '../wallet-calls/types.js';
import type {
  ApprovedCallIntent,
  ApprovedCallInput,
} from '../execution/approved-calls.js';
import type {
  AuthorityContext,
  VerifiedPrincipal,
} from '../domain/principal.js';
export interface UserOperationObservation {
  state: 'pending' | 'included' | 'safe' | 'finalized' | 'reorged' | 'expired';
  /** Read-only absence-scan progress; grants no nonce or funding release. */
  expiryScan?: {
    verificationHash: string;
    finalizedBlock: string;
    blockHash: string;
    blockTimestamp: string;
    nextBlock: string;
  };
  expiry?: {
    validUntil: string;
    finalizedBlock: string;
    blockHash: string;
    blockTimestamp: string;
  };
  receipt?: WalletCallsReceipt;
  /** Binds the verified receipt to the operation and receipt-verifier inputs. */
  receiptEvidence?: string;
  actualGasCost?: string;
  actualGasUsed?: string;
  observedAt: string;
  scanNextBlock: string;
}
export interface UserOperationExecution {
  operationId: string;
  configurationHash: string;
  sponsorshipHash: string;
  operation: SignedUserOperationV07;
  intent: ApprovedCallIntent;
  userOperationHash: string;
  scanFromBlock: string;
  planHash: string;
  dispatch?: {
    token: string;
    expiresAt: number;
    state: 'dispatch' | 'accepted' | 'unknown';
  };
  observation: UserOperationObservation;
  observationRevision: number;
}
export interface UserOperationBatch {
  /** Unsigned waiting is bounded by current delegation, independently of a later signing window. */
  unsignedQueue?: true;
  signingExpiresAt?: string;
  firstFailure?: { code: string; at: string; origin?: string };
  lastFailure?: { code: string; at: string; origin?: string };
  retryCount?: number;
  timings?: Record<string, string>;
  id: string;
  metadata: WalletCallsMetadata;
  context: AuthorityContext;
  input: ApprovedCallInput;
  owner: string;
  grantId: string;
  consentReference: string;
  address: string;
  configurationHash: string;
  revision: string;
  expiresAt: string;
  sequence: number;
  operationId?: string;
  stage:
    | 'awaiting-signatures'
    | 'queued'
    | 'processing'
    | 'blocked'
    | 'included'
    | 'complete'
    | 'expired'
    | 'failed';
}
export interface WalletCallsDriver {
  subscribe?(listener: (batchId: string) => void): () => void;
  handles(accountId: string): boolean;
  capabilities(principal: VerifiedPrincipal, accountId: string): Promise<void>;
  acceptPaymaster(value: unknown): void;
  assertSize(
    principal: VerifiedPrincipal,
    input: ApprovedCallInput,
  ): Promise<void>;
  enqueue(
    context: AuthorityContext,
    input: ApprovedCallInput,
    metadata: WalletCallsMetadata,
  ): Promise<void>;
  status(
    principal: VerifiedPrincipal,
    accountId: string,
    id: string,
    refresh?: boolean,
  ): Promise<import('../wallet-calls/types.js').WalletCallsStatus>;
  list(
    principal: VerifiedPrincipal,
    authorizeOperator?: (
      state: import('../onboarding/types.js').ProviderState,
    ) => void,
    page?: import('../onboarding/record-pages.js').RecordPageInput,
  ): Promise<{
    truncated: boolean;
    next_cursor?: string | null;
    batches: WalletCallsBatchSummary[];
  }>;
}
