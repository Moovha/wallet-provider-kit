import type { UserOperationBatch } from './execution-types.js';

/** Back off preparation without extending signed validity or changing the retained action. */
export function batchRetryDelayMs(failures: number, admitted: boolean): number {
  const count = Number.isSafeInteger(failures) && failures > 0 ? failures : 1;
  const base = admitted ? 1000 : 5000;
  const maximum = admitted ? 15000 : 60000;
  return Math.min(maximum, base * 2 ** Math.min(count - 1, 6));
}

/** Existing durable failure evidence also paces recovery after a process restart. */
export function batchRetryNotBefore(
  entry: Pick<
    UserOperationBatch,
    'stage' | 'lastFailure' | 'retryCount' | 'operationId'
  >,
): number {
  if (entry.stage !== 'blocked' || !entry.lastFailure) return 0;
  const failedAt = Date.parse(entry.lastFailure.at);
  if (!Number.isFinite(failedAt)) return 0;
  return (
    failedAt + batchRetryDelayMs(entry.retryCount ?? 1, !!entry.operationId)
  );
}
