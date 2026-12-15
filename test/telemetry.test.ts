import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  startTelemetry,
  observeProviderStorage,
  observeRequest,
} from '../src/service/telemetry.js';

it('exports real OTLP traces and metrics with only allowlisted dimensions', async () => {
  const requests: { path: string; body: string }[] = [];
  const receiver = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({
        path: request.url!,
        body: Buffer.concat(chunks).toString(),
      });
      response.setHeader('content-type', 'application/json');
      response.end('{}');
    });
  });
  await new Promise<void>((resolve) =>
    receiver.listen(0, '127.0.0.1', resolve),
  );
  const address = receiver.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing receiver address');
  const directory = await mkdtemp(join(tmpdir(), 'wpk-metrics-'));
  const telemetry = startTelemetry(`http://127.0.0.1:${address.port}`, true);
  const stopStorageObservation = observeProviderStorage(directory);
  try {
    await writeFile(join(directory, 'provider.sqlite'), Buffer.alloc(4096));
    await writeFile(join(directory, 'provider.sqlite-wal'), Buffer.alloc(512));
    observeRequest('POST', '/v1/actions/:actionId/sign', 403, 0.01);
    await telemetry.shutdown();
    expect(requests.map((request) => request.path)).toEqual(
      expect.arrayContaining(['/v1/traces', '/v1/metrics']),
    );
    const output = requests.map((request) => request.body).join('');
    expect(output).toContain('wallet-provider-kit');
    expect(output).toContain('http.route');
    expect(output).toContain('/v1/actions/:actionId/sign');
    const metricBatches = requests.filter(({ path }) => path === '/v1/metrics');
    const gauges = new Map<
      string,
      { asDouble: number; attributes?: unknown[] }
    >();
    for (const { body } of metricBatches) {
      const decoded = JSON.parse(body) as {
        resourceMetrics: {
          scopeMetrics: {
            metrics: {
              name: string;
              gauge?: {
                dataPoints: { asDouble: number; attributes?: unknown[] }[];
              };
            }[];
          }[];
        }[];
      };
      for (const { scopeMetrics } of decoded.resourceMetrics)
        for (const { metrics } of scopeMetrics)
          for (const { name, gauge } of metrics)
            if (gauge?.dataPoints[0]) gauges.set(name, gauge.dataPoints[0]);
    }
    const size = gauges.get('wallet_provider.storage.sqlite.size');
    const available = gauges.get(
      'wallet_provider.storage.filesystem.available',
    );
    expect(size?.asDouble).toBe(4608);
    expect(available?.asDouble).toBeGreaterThanOrEqual(0);
    expect(size?.attributes ?? []).toEqual([]);
    expect(available?.attributes ?? []).toEqual([]);
    expect(output).not.toContain(directory);
    expect(output).not.toContain('provider.sqlite');
    expect(output).not.toMatch(
      /authorization|private_key|wallet_secret|process.command|host.name|url.full/i,
    );
  } finally {
    stopStorageObservation();
    await rm(directory, { recursive: true, force: true });
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('disables exporters by default and rejects insecure production endpoints', async () => {
  await expect(startTelemetry().shutdown()).resolves.toBeUndefined();
  expect(() => startTelemetry('http://external.example.test')).toThrow();
  expect(() => startTelemetry('https://user:password@example.test')).toThrow();
});
