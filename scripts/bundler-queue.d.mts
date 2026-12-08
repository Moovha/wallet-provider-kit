interface QueuedOperation {
  userOp: { sender: string; nonce: bigint };
}
export function popNoncePrefixes<T extends QueuedOperation>(input: {
  redis: {
    call(command: string, ...args: (string | number)[]): Promise<unknown>;
  };
  ready: string;
  payloads: string;
  deployments: string;
  authorizations: string;
  count: number;
  laneFor(operation: T['userOp']): string;
  decode(payload: string): T;
}): Promise<T[]>;
