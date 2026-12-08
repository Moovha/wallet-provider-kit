import { setTimeout as delay } from 'node:timers/promises';
import { parentPort, workerData } from 'node:worker_threads';

const { origin, blockMilliseconds } = workerData;
let first = true;
for (;;) {
  const started = performance.now();
  const response = await fetch(origin, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"jsonrpc":"2.0","id":1,"method":"evm_mine","params":[]}',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);
  const result = await response?.json().catch(() => null);
  if (!response?.ok || result?.id !== 1 || result.error !== undefined)
    throw new Error('Offline Anvil block clock failed');
  if (first) {
    first = false;
    parentPort.postMessage('ready');
  }
  await delay(Math.max(0, started + blockMilliseconds - performance.now()));
}
