import { setTimeout as delay } from 'node:timers/promises';
import { SoakFixtureError } from './errors.js';

const headers = {
  authorization: 'Bearer offline-soak',
  'content-type': 'application/json',
};

/** Follow submitted batches over the public HTTP API independently of arrivals. */
export function applicationPolling(origin: string, chainId: string) {
  const pending = new Map<Promise<void>, AbortController>();
  const report = {
    batches: 0,
    batchReads: 0,
    statuses: { 100: 0, 200: 0, 400: 0, 500: 0 },
    peakPendingBatches: 0,
    failedReads: 0,
    timedOutBatches: 0,
    accountReads: 0,
    acceptedAccounts: 0,
    provisionedAccounts: 0,
  };
  const accountUrl = (accountId: string) =>
    `${origin}/v1/accounts/${accountId}`;
  const read = async (url: string, init: RequestInit, signal: AbortSignal) => {
    const response = await fetch(url, {
      ...init,
      headers,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    const body: unknown = await response.json();
    if (!response.ok || !body || typeof body !== 'object')
      throw new SoakFixtureError('Offline application status read failed');
    return body as Record<string, unknown>;
  };
  const trackBatch = (accountId: string, batchId: string) => {
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = performance.now() + 300000;
    report.batches++;
    const poll = async () => {
      let interval = 1000;
      while (performance.now() < deadline) {
        await delay(interval, undefined, { signal });
        report.batchReads++;
        const body = await read(
          accountUrl(accountId) + '/wallet',
          {
            method: 'POST',
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 'status',
              method: 'wallet_getCallsStatus',
              params: [batchId],
            }),
          },
          signal,
        );
        const status = body.result as Record<string, unknown> | undefined;
        const code = status?.status;
        if (
          body.jsonrpc !== '2.0' ||
          body.id !== 'status' ||
          body.error !== undefined ||
          status?.version !== '2.0.0' ||
          status.id !== batchId ||
          status.chainId !== chainId ||
          status.atomic !== true ||
          (code !== 100 && code !== 200 && code !== 400 && code !== 500)
        )
          throw new SoakFixtureError(
            'Offline application batch status was invalid',
          );
        report.statuses[code]++;
        if (code !== 100) return;
        interval = Math.min(interval * 2, 8000);
      }
      report.timedOutBatches++;
    };
    const task = poll()
      .catch(() => {
        if (!signal.aborted) report.failedReads++;
      })
      .finally(() => pending.delete(task));
    pending.set(task, controller);
    report.peakPendingBatches = Math.max(
      report.peakPendingBatches,
      pending.size,
    );
  };
  const readAccount = async (accountId: string, signal: AbortSignal) => {
    report.accountReads++;
    const body = await read(accountUrl(accountId), { method: 'GET' }, signal);
    if (
      body.account_id !== accountId ||
      (body.status !== 'accepted' && body.status !== 'provisioned')
    )
      throw new SoakFixtureError(
        'Offline application account status was invalid',
      );
    return body;
  };
  async function observeProvisioning<T extends { address: string }>(
    accountId: string,
    provision: () => Promise<T>,
  ) {
    const controller = new AbortController();
    const { signal } = controller;
    if ((await readAccount(accountId, signal)).status !== 'accepted')
      throw new SoakFixtureError(
        'Offline application did not observe an accepted account',
      );
    report.acceptedAccounts++;
    const provisioned = provision().catch((error: unknown) => {
      controller.abort();
      throw error;
    });
    const observe = async () => {
      const deadline = performance.now() + 30000;
      while (performance.now() < deadline) {
        await delay(250, undefined, { signal });
        const account = await readAccount(accountId, signal);
        if (account.status === 'provisioned') return account.address;
      }
      throw new SoakFixtureError(
        'Offline application did not observe provisioning',
      );
    };
    const [wallet, address] = await Promise.allSettled([
      provisioned,
      observe(),
    ]);
    if (wallet.status === 'rejected') throw wallet.reason;
    if (address.status === 'rejected') throw address.reason;
    if (
      typeof address.value !== 'string' ||
      address.value.toLowerCase() !== wallet.value.address.toLowerCase()
    )
      throw new SoakFixtureError(
        'Offline application observed the wrong wallet address',
      );
    report.provisionedAccounts++;
    return wallet.value;
  }
  const close = async () => {
    for (const controller of pending.values()) controller.abort();
    await Promise.all(pending.keys());
  };
  const finish = async () => {
    const timer = new AbortController();
    try {
      const complete = await Promise.race([
        Promise.all(pending.keys()).then(() => true),
        delay(20000, false, { signal: timer.signal }),
      ]);
      if (
        !complete ||
        report.failedReads ||
        report.timedOutBatches ||
        report.batches !==
          report.statuses[200] + report.statuses[400] + report.statuses[500]
      )
        throw new SoakFixtureError(
          'Offline application did not observe every batch outcome',
        );
    } finally {
      timer.abort();
      await close();
    }
  };
  return { report, trackBatch, observeProvisioning, finish, close };
}
