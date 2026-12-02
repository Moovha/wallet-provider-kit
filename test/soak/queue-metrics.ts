import { SoakFixtureError } from './errors.js';

/** Parse the fixture's local Valkey and filesystem counters without retaining names or paths. */
export function queueMetrics(output: string) {
  const lines = output.trim().split(/\r?\n/);
  const fields = new Map<string, string>();
  for (const line of lines) {
    const separator = line.indexOf(':');
    if (separator > 0)
      fields.set(line.slice(0, separator), line.slice(separator + 1));
  }
  const count = (value: string | undefined) => {
    if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw new SoakFixtureError('Invalid offline queue metric');
    return Number(value);
  };
  const status = (name: string) => {
    const value = fields.get(name);
    if (value !== 'ok' && value !== 'err')
      throw new SoakFixtureError('Invalid offline queue status');
    return value === 'ok';
  };
  if (fields.get('aof_enabled') !== '1')
    throw new SoakFixtureError('Offline queue persistence unavailable');
  const availableBytes = count(lines.at(-1)?.trim().split(/\s+/)[3]) * 1024;
  if (!Number.isSafeInteger(availableBytes))
    throw new SoakFixtureError('Invalid offline queue filesystem size');
  return {
    availableBytes,
    usedMemoryBytes: count(fields.get('used_memory')),
    peakMemoryBytes: count(fields.get('used_memory_peak')),
    aofBytes: count(fields.get('aof_current_size')),
    aofBaseBytes: count(fields.get('aof_base_size')),
    aofRewrites: count(fields.get('aof_rewrites')),
    aofDelayedSyncs: count(fields.get('aof_delayed_fsync')),
    aofLastWriteOk: status('aof_last_write_status'),
    aofLastRewriteOk: status('aof_last_bgrewrite_status'),
  };
}
