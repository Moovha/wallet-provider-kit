import type { ApprovedCallInput } from '../../src/execution/approved-calls.js';

export type Workload =
  | 'simple'
  | 'atomic'
  | 'gas-heavy'
  | 'revert'
  | 'delayed'
  | 'lost-reply'
  | 'dropped'
  | 'reorg'
  | 'preflight-revert';
export function workloadFor(ordinal: number, seed: number): Workload;
export function requestsAtSlot(slot: number, requestCount: number): number;
export function walletGrowthWave(seconds: number): number[];
export function adapterRouteFor(
  ordinal: number,
  seed: number,
  enabled: boolean,
): number | undefined;
export function transferKindFor(
  ordinal: number,
  wallet: number | undefined,
  enabled: boolean,
): 'native-transfer' | 'erc20-transfer' | undefined;
export function walletIndexFor(
  ordinal: number,
  pattern: string,
  wallets: number,
): number;
export function walletRequestFor(
  ordinal: number,
  fixture: {
    seed: number;
    selector: string;
    target: string;
    chainId: string;
    adapterCalls?: { to: string; value: string; data: string }[][];
    transfers?: { token: string; recipient: string };
    applicationAction?: Extract<
      ApprovedCallInput,
      { kind: 'contract-call' }
    >['application_action'];
  },
  wallet?: number,
): Record<string, unknown>;
