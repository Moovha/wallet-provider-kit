import { afterEach, expect, it, vi } from 'vitest';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './helpers/safe-4337.js';
import { Interface } from 'ethers';
import {
  SimulatedRpc,
  operationIdentity,
  operationOrdinal,
} from './soak/simulated-rpc.js';
import { safeUserOperationCallData } from '../src/sponsorship/preparation.js';
import {
  adapterCallTemplates,
  soakApproval,
  soakSwap,
} from './soak/adapter-workload.js';
import {
  adapterRouteFor,
  requestsAtSlot,
  walletGrowthWave,
  walletIndexFor,
  walletRequestFor,
  workloadFor,
} from './soak/workloads.mjs';
import { ArrivalTrend } from './soak/arrival-trend.js';
import { queueMetrics } from './soak/queue-metrics.js';
import { runLoad } from './soak/load.js';
import { SoakFixtureError } from './soak/errors.js';
import { writeSoakReport } from './soak/report.js';
import { monitorSoakWorker } from './soak/worker-loop.js';
import {
  firstFundingFaultSeconds,
  nextFundingFaultSeconds,
  resilienceCycleSeconds,
  resiliencePhase,
  underquoteCallGas,
} from './soak/resilience.js';
afterEach(() => vi.restoreAllMocks());

it('repeats separate outage, capacity and gas quote faults during paced traffic', () => {
  expect(
    [11, 12, 18, 38, 45, 52, 58, 612].map((seconds) =>
      resiliencePhase(seconds),
    ),
  ).toEqual([
    undefined,
    'outage',
    undefined,
    'quota',
    'capacity',
    'underquote',
    undefined,
    'outage',
  ]);
  const estimate = { callGasLimit: '0x186a0', preVerificationGas: '0x100' };
  expect(underquoteCallGas(estimate)).toEqual({
    callGasLimit: '0x15f90',
    preVerificationGas: '0x100',
  });
  expect(estimate.callGasLimit).toBe('0x186a0');
  expect(underquoteCallGas({ callGasLimit: '0x1' })).toBeUndefined();
});

it('schedules three full resilience cycles in ten minutes at triple frequency', () => {
  const interval = resilienceCycleSeconds(3);
  expect(interval).toBe(200);
  const starts = [0, interval, 2 * interval];
  for (const start of starts)
    expect(
      [11, 12, 17, 18, 52, 57, 92, 97, 132, 138].map((offset) =>
        resiliencePhase(start + offset, 3),
      ),
    ).toEqual([
      undefined,
      'outage',
      'outage',
      undefined,
      'quota',
      undefined,
      'capacity',
      undefined,
      'underquote',
      undefined,
    ]);
  expect(starts.map((start) => start + firstFundingFaultSeconds(3))).toEqual([
    172, 372, 572,
  ]);
  expect(
    [171, 172, 371, 372, 1042].map((second) =>
      nextFundingFaultSeconds(second, 3),
    ),
  ).toEqual([172, 372, 372, 572, 1172]);
});

it('builds all three swap routes with bounded calldata and exact allowance cleanup', () => {
  const [input, output, helper, intermediate] = [1, 2, 3, 4].map(
    (id) => '0x' + id.toString(16).padStart(40, '0'),
  );
  const adapterCalls = adapterCallTemplates(
    input,
    output,
    helper,
    intermediate,
  );
  const ordinals = Array.from({ length: 100 }, (_, index) => index);
  for (let route = 0; route < 3; route++) {
    const ordinal = ordinals.find(
      (index) => adapterRouteFor(index, 7, true) === route,
    )!;
    const payload = walletRequestFor(ordinal, {
      seed: 7,
      target: helper,
      selector: '0x00000000',
      chainId: '0x14a34',
      adapterCalls,
    });
    const [batch] = payload.params as [
      { calls: { to: string; value: string; data: string }[] },
    ];
    expect(batch.calls.map(({ to, value }) => [to, value])).toEqual([
      [input, '0x0'],
      [input, '0x0'],
      [helper, '0x0'],
      [input, '0x0'],
    ]);
    expect(
      batch.calls.reduce(
        (bytes, call) => bytes + (call.data.length - 2) / 2,
        0,
      ),
    ).toBeLessThanOrEqual(2048);
    const amount = BigInt(ordinal + 1);
    expect(
      [0, 1, 3].map((index) =>
        Array.from(
          soakApproval.decodeFunctionData('approve', batch.calls[index].data),
        ),
      ),
    ).toEqual([
      [helper, 0n],
      [helper, amount],
      [helper, 0n],
    ]);
    const [swap] = soakSwap.decodeFunctionData('execute', batch.calls[2].data);
    expect(swap.amount).toBe(amount);
    expect(swap.protocol).toBe(BigInt(route + 3));
    expect(swap.quote.amountOut).toBe(amount);
    expect(swap.quote.deadline - swap.quote.quotedAt).toBe(120n);
  }
});

it('routes only the busy wallet to single native and ERC-20 transfers', () => {
  const [input, output, helper, intermediate, token, recipient] = [
    1, 2, 3, 4, 5, 6,
  ].map((id) => '0x' + id.toString(16).padStart(40, '0'));
  const fixture = {
    seed: 7,
    target: helper,
    selector: '0x00000000',
    chainId: '0x14a34',
    adapterCalls: adapterCallTemplates(input, output, helper, intermediate),
    transfers: { token, recipient },
  };
  const calls = (ordinal: number, wallet?: number) => {
    const [batch] = walletRequestFor(ordinal, fixture, wallet).params as [
      { calls: { to: string; value: string; data: string }[] },
    ];
    return batch.calls;
  };
  const safe = new Interface([
    'function executeUserOp(address,uint256,bytes,uint8)',
  ]);
  for (const ordinal of [0, 1]) {
    const batch = calls(ordinal, 0);
    expect(batch).toHaveLength(1);
    const [{ to, value, data }] = batch;
    expect(
      operationIdentity(
        safe.encodeFunctionData('executeUserOp', [to, value, data, 0]),
      ),
    ).toEqual({
      ordinal,
      transfer:
        ordinal === 0
          ? { kind: 'native-transfer', recipient }
          : { kind: 'erc20-transfer', recipient, token },
    });
  }
  const swap = Array.from({ length: 100 }, (_, index) => index).find(
    (ordinal) => adapterRouteFor(ordinal, 7, true) !== undefined,
  )!;
  expect(calls(swap, 0)).toHaveLength(1);
  expect(calls(swap, 1)).toHaveLength(4);
  expect(calls(swap)).toHaveLength(4);
});

it('reports an event loop stall within the sampled worker interval', async () => {
  const monitor = monitorSoakWorker();
  try {
    await delay(65);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    await delay(45);
    const sample = monitor.sample();
    expect(sample.samples).toBeGreaterThan(0);
    expect(sample.maximumDelayMilliseconds).toBeGreaterThanOrEqual(80);
    expect(sample.elapsedMilliseconds).toBeGreaterThanOrEqual(200);
    expect(sample.cpuMilliseconds).toBeGreaterThanOrEqual(0);
    expect(sample.utilization).toBeGreaterThan(0);
    expect(sample.utilization).toBeLessThanOrEqual(1);
    expect(monitor.sample().samples).toBe(0);
  } finally {
    monitor.close();
  }
});

it('retains the last readable private checkpoint if its replacement cannot be written', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wpk-soak-progress-'));
  const progress = join(directory, 'progress.json');
  const latest = { status: 'running', admitted: 40 };
  try {
    await writeSoakReport(directory, 'progress', {
      status: 'running',
      admitted: 20,
    });
    await writeSoakReport(directory, 'progress', latest);
    expect((await stat(progress)).mode & 0o777).toBe(0o600);
    await expect(access(progress + '.tmp')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await mkdir(progress + '.tmp');
    await expect(
      writeSoakReport(directory, 'progress', {
        status: 'running',
        admitted: 41,
      }),
    ).rejects.toThrow('Cannot write offline soak progress');
    expect(JSON.parse(await readFile(progress, 'utf8'))).toEqual(latest);
    await writeSoakReport(directory, 'report', {
      status: 'passed',
      admitted: 40,
    });
    expect(
      JSON.parse(await readFile(join(directory, 'report.json'), 'utf8')),
    ).toEqual({
      status: 'passed',
      admitted: 40,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('reports only validated queue metrics and filesystem capacity', () => {
  const output = [
    '# Memory',
    'used_memory:100',
    'used_memory_peak:200',
    '# Persistence',
    'aof_enabled:1',
    'aof_current_size:300',
    'aof_base_size:100',
    'aof_rewrites:1',
    'aof_delayed_fsync:2',
    'aof_last_write_status:ok',
    'aof_last_bgrewrite_status:err',
    'Filesystem 1024-blocks Used Available Capacity Mounted on',
    '/dev/offline 10000 4000 6000 40% /data',
  ].join('\r\n');
  expect(queueMetrics(output)).toEqual({
    availableBytes: 6144000,
    usedMemoryBytes: 100,
    peakMemoryBytes: 200,
    aofBytes: 300,
    aofBaseBytes: 100,
    aofRewrites: 1,
    aofDelayedSyncs: 2,
    aofLastWriteOk: true,
    aofLastRewriteOk: false,
  });
  expect(() =>
    queueMetrics(output.replace('aof_rewrites:1', 'aof_rewrites:-1')),
  ).toThrow();
  expect(() =>
    queueMetrics(output.replace('aof_enabled:1', 'aof_enabled:0')),
  ).toThrow();
});

const k6Fixture = {
  origin: 'http://127.0.0.1',
  duration: '10s',
  seconds: 10,
  rate: 120,
  seed: 7,
  pattern: 'mixed',
  accounts: ['offline-a', 'offline-b'],
  target: '0x' + '12'.repeat(20),
  selector: '0x12345678',
  chainId: '0x14a34',
};

it('stops the live arrival process when the offline resource guard aborts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wpk-soak-abort-'));
  const executable = join(directory, 'offline-k6');
  const controller = new AbortController();
  const reason = Error('Offline resource limit reached');
  let result: Promise<unknown> | undefined;
  try {
    await writeFile(
      executable,
      '#!/bin/sh\nprintf ready > "$SOAK_FIXTURE.started"\nexec sleep 120\n',
      { mode: 0o700 },
    );
    vi.stubEnv('K6_BIN', executable);
    result = runLoad(directory, k6Fixture, controller.signal).then(
      () => null,
      (error) => error,
    );
    await expect
      .poll(() =>
        access(join(directory, 'load-fixture.json.started')).then(
          () => true,
          () => false,
        ),
      )
      .toBe(true);
    controller.abort(reason);
    expect(await result).toBe(reason);
  } finally {
    controller.abort(reason);
    await result;
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps the safe startup diagnostic for a missing load generator', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wpk-soak-missing-k6-'));
  try {
    vi.stubEnv('K6_BIN', join(directory, 'missing-k6'));
    await expect(runLoad(directory, k6Fixture)).rejects.toThrow(
      new SoakFixtureError('k6 did not start; install k6 or set K6_BIN'),
    );
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('rejects a paced load with missing same-wallet groups despite successful requests', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wpk-soak-missing-groups-'));
  const executable = join(directory, 'offline-k6');
  try {
    await writeFile(
      executable,
      '#!/bin/sh\ncp "$SOAK_FIXTURE.summary" "$4"\n',
      {
        mode: 0o700,
      },
    );
    await writeFile(
      join(directory, 'load-fixture.json.summary'),
      JSON.stringify({
        metrics: {
          checks: { value: 1, passes: 20 },
          concurrent_request_groups: { count: 2 },
          concurrent_same_wallet_groups: { count: 1 },
        },
      }),
    );
    vi.stubEnv('K6_BIN', executable);
    await expect(runLoad(directory, k6Fixture)).rejects.toThrow(
      new SoakFixtureError(
        'k6 concurrent arrival counts did not match the schedule',
      ),
    );
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it('measures sustained backlog growth across recurring mixed-wallet bursts', () => {
  const steady = new ArrivalTrend();
  const growing = new ArrivalTrend();
  expect(steady.perMinute).toBeNull();
  const ordinals = Array.from({ length: 20 }, (_, i) => i);
  expect(
    ordinals.filter((i) => walletIndexFor(i, 'mixed', 16) === 0),
  ).toHaveLength(14);
  expect(ordinals.every((i) => walletIndexFor(i, 'same', 1) === 0)).toBe(true);
  expect(ordinals.map((i) => walletIndexFor(i, 'many', 4)).slice(0, 5)).toEqual(
    [0, 1, 2, 3, 0],
  );
  for (const [sample, pending] of [0, 2, 4, 2, 0, 2, 4, 2, 0].entries()) {
    steady.add(60 + sample * 5, pending);
    growing.add(60 + sample * 5, pending + sample);
  }
  expect(steady.perMinute).toBe(0);
  expect(growing.perMinute).toBe(12);
});

it('ramps provisioning from one to six per minute and back down', () => {
  const offsets = walletGrowthWave(660);
  const counts = Array.from(
    { length: 11 },
    (_, minute) =>
      offsets.filter((offset) => Math.floor(offset / 60) === minute).length,
  );
  expect(counts).toEqual([1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1]);
  expect(offsets.slice(0, 3)).toEqual([30, 80, 100]);
  expect(walletGrowthWave(85)).toEqual([30, 80]);
  expect(walletGrowthWave(24 * 3600)).toHaveLength(5040);
});

it('spreads single arrivals between concurrent groups without changing request ordinals', () => {
  for (const count of [1, 2, 16, 17, 40, 41]) {
    const ordinals = Array.from({ length: count }, (_, i) => i);
    const groups = ordinals.map((slot) =>
      Array.from({ length: requestsAtSlot(slot, count) }, (_, i) => slot + i),
    );
    expect(groups.flat()).toEqual(ordinals);
    if (count === 40) {
      const bursts = groups.filter((group) => group.length > 1);
      expect(bursts).toEqual([
        [1, 2],
        [15, 16, 17],
        [21, 22],
        [35, 36, 37],
      ]);
      expect(
        bursts.map((group) => group.map((i) => walletIndexFor(i, 'mixed', 16))),
      ).toEqual([
        [0, 0],
        [0, 0, 3],
        [0, 0],
        [0, 0, 8],
      ]);
    }
  }
});

it('decodes the same workload identity from simple and atomic Safe execution', async () => {
  const f = await fixture();
  for (const count of [1, 2]) {
    const preview = await f.actions.previewWalletCalls(f.context.principal, {
      ...f.input,
      calls: Array.from({ length: count }, () => ({ ...f.input.calls[0] })),
    });
    expect(operationOrdinal(safeUserOperationCallData(preview.intent))).toBe(
      41,
    );
  }
  expect(
    new Set(Array.from({ length: 250 }, (_, i) => workloadFor(i, 7))).size,
  ).toBe(9);
});

it('produces explicit RPC fault classes on a repeatable schedule and restores a healthy view', async () => {
  const f = await fixture();
  const rpc = new SimulatedRpc(f.config, 7, f.request);
  const epoch = Date.now();
  let time = epoch;
  vi.spyOn(Date, 'now').mockImplementation(() => time);
  const request = { id: 1, method: 'eth_chainId', params: [] };
  const cases = [
    [8, 'primary', 'http-429'],
    [12, 'secondary', 'http-503'],
    [18, 'primary', 'rpc-error'],
    [24, 'primary', 'malformed-json'],
    [30, 'secondary', 'wrong-id'],
    [36, 'primary', 'connection-close'],
  ] as const;
  for (const [seconds, endpoint, kind] of cases) {
    time = epoch + seconds * 1000;
    const response = await rpc.respond(endpoint, request);
    expect(
      response === 'close' ||
        response.statusCode !== 200 ||
        !('json' in response) ||
        !('result' in response.json) ||
        response.json.result !== f.config.acceptance.domain.chainId,
    ).toBe(true);
    expect(rpc.faults[kind]).toBeGreaterThan(0);
  }
  rpc.faultsEnabled = false;
  const healthy = await rpc.respond('primary', request);
  expect(healthy).not.toBe('close');
  if (typeof healthy === 'string') throw Error('Expected a JSON-RPC response');
  expect(
    'json' in healthy ? healthy.json : JSON.parse(String(healthy.body)),
  ).toMatchObject({ result: f.config.acceptance.domain.chainId });
});

it('preserves canonical historical block times across a recovery gap larger than 32000 blocks', async () => {
  const f = await fixture();
  const rpc = new SimulatedRpc(f.config, 7, f.request);
  const before = rpc.head,
    time = Date.now();
  const hash = rpc.blockHash(before);
  rpc.skipHistory(40000n, time + 40000 * 1000);
  expect(rpc.head - before).toBe(40000n);
  expect(rpc.blockHash(before)).toBe(hash);
  expect(rpc.timestamp(before + 1n)).toBeGreaterThan(rpc.timestamp(before));
  expect(rpc.timestamp(rpc.head)).toBe(
    Math.floor((time + 40000 * 1000) / 1000),
  );
});

it('injects sponsorship rejection, response loss and malformed replies without repeating paymaster effects', async () => {
  const f = await fixture();
  const rpc = new SimulatedRpc(f.config, 7, f.request);
  rpc.paymasterFaults = true;
  const work = new (await import('ethers')).Interface([
    'function work(uint256)',
  ]);
  for (const [ordinal, fault] of [
    [19, 'paymaster-rejected'],
    [27, 'paymaster-lost-reply'],
    [43, 'paymaster-malformed'],
  ] as const) {
    const preview = await f.actions.previewWalletCalls(f.context.principal, {
      ...f.input,
      calls: [
        {
          ...f.input.calls[0],
          data: work.encodeFunctionData('work', [ordinal + 1]),
        },
      ],
    });
    const request = {
      id: ordinal,
      method: 'pm_getPaymasterStubData',
      params: [{ callData: safeUserOperationCallData(preview.intent) }],
    };
    await rpc.respond('paymaster', request);
    expect(rpc.faults[fault]).toBe(1);
    await expect(rpc.respond('paymaster', request)).rejects.toThrow(
      'Repeated paymaster effect',
    );
  }
});

it('models deposit depletion and refill at fixed historical blocks', async () => {
  const f = await fixture();
  const rpc = new SimulatedRpc(f.config, 7, f.request);
  const start = Date.now();
  const original = rpc.head;
  rpc.advance(start + 62000);
  const low = rpc.head;
  expect(rpc.balanceAt(original)).toBe(rpc.balance);
  expect(rpc.balanceAt(low)).toBe(1000000n);
  rpc.advance(start + 68000);
  expect(rpc.balanceAt()).toBe(rpc.balance);
  expect(rpc.balanceAt(low)).toBe(1000000n);
  expect(rpc.faults['paymaster-refill']).toBe(1);
});

it('supplies fixed-block nonces for the service aggregate authority interface', async () => {
  const f = await fixture();
  const rpc = new SimulatedRpc(f.config, 7, f.request);
  const abi = new (await import('ethers')).Interface([
    'function inspect4337((address wallet,address singleton,address owner,address module,address entryPoint) profile,address[] targets,bytes32[] hashes,bool[] allowEmpty) view returns(uint256)',
  ]);
  const account = f.config.basePolicy.accounts[0];
  const data = abi.encodeFunctionData('inspect4337', [
    [
      account.address,
      account.singleton.address,
      f.wallet.address,
      f.config.acceptance.module.address,
      f.config.acceptance.entryPoint.address,
    ],
    [],
    [],
    [],
  ]);
  const response = await rpc.respond('primary', {
    id: 1,
    method: 'eth_call',
    params: [{ data }, '0x64'],
  });
  expect(response).not.toBe('close');
  if (
    typeof response === 'string' ||
    !('json' in response) ||
    !('result' in response.json)
  )
    throw Error('Expected aggregate result');
  expect(
    abi.decodeFunctionResult('inspect4337', String(response.json.result))[0],
  ).toBe(0n);
});

it('keeps simulated block production independent of provider scheduling delays', async () => {
  const f = await fixture();
  const rpc = new SimulatedRpc(f.config, 7, f.request);
  rpc.faultsEnabled = false;
  const before = rpc.head;
  rpc.advance(Date.now() + 10000);
  expect(rpc.head - before).toBe(10n);
  expect(rpc.timestamp(rpc.head) - rpc.timestamp(before)).toBe(10);
});
