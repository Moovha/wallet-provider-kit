import { toQuantity } from 'ethers';

export type ResilienceRate = 1 | 3;
export const resilienceCycleSeconds = (rate: ResilienceRate) => 600 / rate;
const offsets = {
  1: { outage: 12, quota: 38, capacity: 45, underquote: 52, depletion: 70 },
  3: { outage: 12, quota: 52, capacity: 92, underquote: 132, depletion: 172 },
};
export const firstFundingFaultSeconds = (rate: ResilienceRate) =>
  offsets[rate].depletion;

/** Return the next future slot on the original cycle after a depletion starts. */
export function nextFundingFaultSeconds(seconds: number, rate: ResilienceRate) {
  const first = firstFundingFaultSeconds(rate);
  const cycle = resilienceCycleSeconds(rate);
  const cycles = Math.max(0, Math.floor((seconds - first) / cycle) + 1);
  return first + cycles * cycle;
}

/** Keep each fault's duration fixed while changing the time between cycles. */
export function resiliencePhase(seconds: number, rate: ResilienceRate = 1) {
  const phase = seconds % resilienceCycleSeconds(rate);
  const { outage, quota, capacity, underquote } = offsets[rate];
  if (phase >= outage && phase < outage + 6) return 'outage';
  if (phase >= quota && phase < quota + 5) return 'quota';
  if (phase >= capacity && phase < capacity + 5) return 'capacity';
  if (phase >= underquote && phase < underquote + 6) return 'underquote';
  return undefined;
}

/** Reduce a real estimate while leaving the toolkit's own safety buffer in place. */
export function underquoteCallGas(result: unknown) {
  if (typeof result !== 'object' || !result || !('callGasLimit' in result))
    return;
  const { callGasLimit } = result;
  if (
    typeof callGasLimit !== 'string' ||
    !/^0x[0-9a-fA-F]+$/.test(callGasLimit)
  )
    return;
  const original = BigInt(callGasLimit);
  const reduced = (original * 9n) / 10n;
  if (reduced > 0n && reduced < original)
    return { ...result, callGasLimit: toQuantity(reduced) };
}
