import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { SoakFixtureError } from './errors.js';
import {
  requestsAtSlot,
  walletIndexFor,
  type walletRequestFor,
} from './workloads.mjs';

type LoadFixture = Parameters<typeof walletRequestFor>[1] & {
  origin: string;
  duration: string;
  seconds: number;
  rate: number;
  pattern: string;
  accounts: string[];
};

/** k6 owns arrival scheduling; only private offline fixture data is passed to the child. */
export async function runLoad(
  directory: string,
  fixture: LoadFixture,
  signal?: AbortSignal,
) {
  const path = resolve(directory, 'load-fixture.json'),
    summary = resolve(directory, 'k6-summary.json');
  await writeFile(path, JSON.stringify(fixture), { mode: 0o600 });
  signal?.throwIfAborted();
  const child = spawn(
    process.env.K6_BIN ?? 'k6',
    [
      'run',
      '--quiet',
      '--summary-export',
      summary,
      resolve('test/soak/traffic.js'),
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        SOAK_FIXTURE: path,
        K6_NO_USAGE_REPORT: 'true',
        K6_NO_COLOR: 'true',
      },
      stdio: 'ignore',
      signal,
    },
  );
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', () =>
        reject(
          signal?.aborted
            ? signal.reason
            : new SoakFixtureError(
                'k6 did not start; install k6 or set K6_BIN',
              ),
        ),
      );
      child.once('exit', (code) =>
        code === 0
          ? resolve()
          : reject(
              signal?.aborted
                ? signal.reason
                : new SoakFixtureError(
                    'k6 admission or arrival threshold failed; inspect aggregate summary',
                  ),
            ),
      );
    });
    signal?.throwIfAborted();
    const result = JSON.parse(await readFile(summary, 'utf8')) as {
      metrics: {
        checks: { value: number; passes: number };
        dropped_iterations?: { count: number };
        concurrent_request_groups?: { count: number };
        concurrent_same_wallet_groups?: { count: number };
      };
    };
    const requestCount = Math.ceil((fixture.rate * fixture.seconds) / 60);
    if (
      result.metrics.checks.value !== 1 ||
      result.metrics.checks.passes !== requestCount ||
      (result.metrics.dropped_iterations?.count ?? 0) !== 0
    )
      throw new SoakFixtureError('k6 admission or arrival checks failed');
    let concurrentGroups = 0;
    let sameWalletGroups = 0;
    for (let slot = 0; slot < requestCount; slot++) {
      const count = requestsAtSlot(slot, requestCount);
      if (count < 2) continue;
      concurrentGroups++;
      const wallets = new Set<number>();
      for (let index = 0; index < count; index++)
        wallets.add(
          walletIndexFor(
            slot + index,
            fixture.pattern,
            fixture.accounts.length,
          ),
        );
      if (wallets.size < count) sameWalletGroups++;
    }
    if (
      (result.metrics.concurrent_request_groups?.count ?? 0) !==
        concurrentGroups ||
      (result.metrics.concurrent_same_wallet_groups?.count ?? 0) !==
        sameWalletGroups
    )
      throw new SoakFixtureError(
        'k6 concurrent arrival counts did not match the schedule',
      );
    return { requestCount, concurrentGroups, sameWalletGroups };
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await closed;
  }
}
