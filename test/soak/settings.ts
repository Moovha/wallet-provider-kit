import { SoakFixtureError } from './errors.js';
import type { ResilienceRate } from './resilience.js';

export const execution = process.env.SOAK_EXECUTION ?? 'simulated';
export const rpcProfile = process.env.SOAK_RPC_PROFILE ?? 'service';
export const evmRuntime = process.env.SOAK_EVM_RUNTIME ?? 'direct';
if (!['simulated', 'evm'].includes(execution))
  throw new SoakFixtureError('Invalid SOAK_EXECUTION');
if (!['service', 'quorum'].includes(rpcProfile))
  throw new SoakFixtureError('Invalid SOAK_RPC_PROFILE');
if (
  !['direct', 'installed', 'launcher'].includes(evmRuntime) ||
  (evmRuntime !== 'direct' && execution !== 'evm') ||
  (evmRuntime === 'launcher' && rpcProfile !== 'service')
)
  throw new SoakFixtureError('Invalid SOAK_EVM_RUNTIME');
for (const name of [
  'SOAK_FAULTS',
  'SOAK_PAYMASTER_FAULTS',
  'SOAK_RECOVERY_GAP',
  'SOAK_EVM_LOST_ACK',
  'SOAK_EVM_RESILIENCE',
])
  if (
    process.env[name] !== undefined &&
    !['true', 'false'].includes(process.env[name]!)
  )
    throw new SoakFixtureError('Invalid soak boolean setting');
export const loseEvmAcknowledgements = process.env.SOAK_EVM_LOST_ACK === 'true';
export const evmResilience = process.env.SOAK_EVM_RESILIENCE === 'true';
if (loseEvmAcknowledgements && execution !== 'evm')
  throw new SoakFixtureError('SOAK_EVM_LOST_ACK requires EVM execution');
if (evmResilience && evmRuntime !== 'launcher')
  throw new SoakFixtureError('SOAK_EVM_RESILIENCE requires the EVM launcher');
const configuredResilienceRate = process.env.SOAK_EVM_RESILIENCE_RATE;
if (
  configuredResilienceRate !== undefined &&
  (!evmResilience || !['1', '3'].includes(configuredResilienceRate))
)
  throw new SoakFixtureError(
    'SOAK_EVM_RESILIENCE_RATE requires resilience mode and must be 1 or 3',
  );
export const evmResilienceRate: ResilienceRate =
  configuredResilienceRate === '3' ? 3 : 1;
