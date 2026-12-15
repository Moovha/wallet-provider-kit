import { createRequire } from 'node:module';
let Redis;
try {
  ({ Redis } = createRequire('/app/src/package.json')('ioredis'));
} catch {
  ({ Redis } = createRequire(import.meta.url)('ioredis'));
}
import {
  createBundlerStartupGate,
  hasBundlerRecoveryWork,
} from './wpk-bundler-startup.mjs';
import { createBundlerRpc, bundlerNetworkProfile } from './wpk-bundler-rpc.mjs';
import {
  createBundlerSimulations,
  maximumBundlerUserOperationGas,
  estimateNativeUserOperationGas,
  NativeEstimateFundingError,
} from './wpk-bundler-simulations.mjs';
import { createServer } from 'node:http';
import { open, readdir, writeFile, rename } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';

const root = process.env.SAFE_WALLET_RUNTIME_DIRECTORY;
if (!root || !process.env.BUNDLER_REDIS_URL)
  throw Error('Missing private bundler configuration');
const applications = new Map();
const configurations = new Map();
const admissions = new Map();
const redis = new Redis(process.env.BUNDLER_REDIS_URL, {
  maxRetriesPerRequest: 1,
  commandTimeout: 2000,
  enableOfflineQueue: false,
});
redis.on('error', () => {});
const startup = createBundlerStartupGate((config) =>
  hasBundlerRecoveryWork(redis, config),
);
const allocatedPorts = new Map();
let refreshing;
let nextPort = 3100;
const equal = (a, b) => {
  const x = Buffer.from(a ?? ''),
    y = Buffer.from(b ?? '');
  return x.length === y.length && timingSafeEqual(x, y);
};
const allowed = new Set([
  'eth_chainId',
  'eth_supportedEntryPoints',
  'eth_sendUserOperation',
  'eth_estimateUserOperationGas',
  'eth_getUserOperationReceipt',
]);
const server = createServer(async (request, response) => {
  response.setHeader('content-type', 'application/json');
  response.setHeader('cache-control', 'no-store');
  try {
    const match = /^\/rpc\/([a-f0-9]{64})$/.exec(request.url ?? '');
    const applicationId = match?.[1];
    let app = applications.get(applicationId);
    const config = app?.config ?? configurations.get(applicationId);
    if (
      !config ||
      request.method !== 'POST' ||
      !equal(request.headers.authorization, 'Bearer ' + config.authorization)
    ) {
      response.writeHead(403).end('{}');
      return;
    }
    if ((admissions.get(applicationId) ?? 0) >= 32) {
      response.writeHead(429).end('{}');
      return;
    }
    admissions.set(applicationId, (admissions.get(applicationId) ?? 0) + 1);
    try {
      let data = '';
      for await (const chunk of request) {
        data += chunk;
        if (Buffer.byteLength(data) > 65536) throw Error();
      }
      const body = JSON.parse(data);
      validateRequest(body, config);
      if (!app) {
        startup.request(applicationId);
        await refresh();
        app = applications.get(applicationId);
        if (!app) throw Error('Bundler unavailable');
      }
      if (!app.ready) {
        app.ready = waitForApplication(app).catch((error) => {
          app.ready = undefined;
          throw error;
        });
      }
      await app.ready;
      if (
        !equal(
          request.headers.authorization,
          'Bearer ' + app.config.authorization,
        )
      )
        throw Error('Bundler unavailable');
      validateRequest(body, app.config);
      const reply = await fetch('http://127.0.0.1:' + app.port, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: data,
        signal: AbortSignal.timeout(15000),
      });
      let payload = await reply.text();
      if (payload.length > 262144) throw Error();
      if (
        (app.config.chainId === '0xaa36a7' || app.config.chainId === '0x1') &&
        body.method === 'eth_estimateUserOperationGas' &&
        reply.ok
      ) {
        const result = JSON.parse(payload);
        if (result.result && !result.error) {
          if (result.jsonrpc !== '2.0' || result.id !== body.id) throw Error();
          try {
            result.result = await estimateNativeUserOperationGas({
              operation: body.params[0],
              estimate: result.result,
              entryPoint: app.config.entryPoint,
              executorKey: app.config.executorKey,
              request: (method, params) =>
                app.rpc({ jsonrpc: '2.0', id: body.id, method, params }),
            });
          } catch (error) {
            if (!(error instanceof NativeEstimateFundingError)) throw error;
            response.writeHead(200).end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                error: { code: -32508, message: 'Paymaster deposit too low' },
              }),
            );
            return;
          }
          payload = JSON.stringify(result);
        }
      }
      response.writeHead(reply.status).end(payload);
    } finally {
      const remaining = (admissions.get(applicationId) ?? 1) - 1;
      if (remaining) admissions.set(applicationId, remaining);
      else admissions.delete(applicationId);
    }
  } catch {
    response.writeHead(503).end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Bundler unavailable' },
      }),
    );
  }
});
function validateRequest(body, config) {
  if (
    body.jsonrpc !== '2.0' ||
    !allowed.has(body.method) ||
    !Array.isArray(body.params)
  )
    throw Error();
  if (
    ['eth_sendUserOperation', 'eth_estimateUserOperationGas'].includes(
      body.method,
    )
  ) {
    const [op, entry] = body.params;
    if (
      body.params.length !== 2 ||
      entry?.toLowerCase() !== config.entryPoint.toLowerCase() ||
      !config.accounts.has(op?.sender?.toLowerCase()) ||
      op?.paymaster?.toLowerCase() !== config.paymaster.toLowerCase()
    )
      throw Error();
  }
}
async function waitForApplication(app) {
  const deadline = Date.now() + 5000;
  while (
    Date.now() < deadline &&
    applications.get(app.config.applicationId) === app
  ) {
    try {
      const response = await fetch('http://127.0.0.1:' + app.port, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_supportedEntryPoints',
          params: [],
        }),
        signal: AbortSignal.timeout(1000),
      });
      const body = await response.json();
      if (
        response.ok &&
        body.result?.some(
          (entry) =>
            entry.toLowerCase() === app.config.entryPoint.toLowerCase(),
        )
      )
        return;
    } catch {
      /* The child may still be starting. No upstream probe is sent here. */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Error('Bundler unavailable');
}
async function readConfiguration(name) {
  const applicationId = name.slice(0, -5);
  const file = await open(join(root, name), 'r');
  try {
    // Check the open file so an atomic replacement cannot pair new data with old metadata.
    const { dev, ino, size, ctimeNs, mtimeNs } = await file.stat({
      bigint: true,
    });
    const version = `${dev}:${ino}:${size}:${ctimeNs}:${mtimeNs}`;
    const cached = configurations.get(applicationId);
    if (cached?.version === version) return cached;

    const config = JSON.parse(await file.readFile('utf8'));
    if (
      config.applicationId !== applicationId ||
      !/^0x[a-f0-9]{64}$/.test(config.executorKey) ||
      (config.additionalExecutorKey !== undefined &&
        (!/^0x[a-f0-9]{64}$/.test(config.additionalExecutorKey) ||
          config.additionalExecutorKey === config.executorKey)) ||
      typeof config.authorization !== 'string' ||
      config.authorization.length < 32 ||
      !/^0x[0-9a-f]+$/.test(config.chainId) ||
      !/^0x[0-9a-f]{64}$/.test(config.genesisHash) ||
      !Array.isArray(config.rpcUrls) ||
      config.rpcUrls.length > 3 ||
      !config.rpcUrls.length ||
      config.rpcUrls.some((u) => !u.startsWith('https://')) ||
      !Array.isArray(config.accounts)
    )
      throw Error();
    const accounts = new Set();
    for (const account of config.accounts) {
      if (typeof account !== 'string' || !/^0x[0-9a-f]{40}$/i.test(account))
        throw Error();
      accounts.add(account.toLowerCase());
    }
    return { ...config, accounts, version };
  } finally {
    await file.close();
  }
}
async function refreshApplications() {
  let names;
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  for (const name of names.filter((n) => /^[a-f0-9]{64}\.json$/.test(n))) {
    try {
      const config = await readConfiguration(name);
      const { applicationId } = config;
      const previous = applications.get(applicationId);
      if (previous) {
        // Account activation changes only admission, never an executor's nonce owner.
        if (
          previous.config.executorKey !== config.executorKey ||
          previous.config.entryPoint !== config.entryPoint ||
          previous.config.paymaster !== config.paymaster ||
          previous.config.chainId !== config.chainId ||
          previous.config.genesisHash !== config.genesisHash
        )
          throw Error();
        const active = {
          ...config,
          additionalExecutorKey: previous.config.additionalExecutorKey,
        };
        configurations.set(applicationId, active);
        previous.config = active;
        continue;
      }
      configurations.set(applicationId, config);
      if (!(await startup.shouldStart(config))) continue;
      if (applications.size >= 32) continue;
      const port = allocatedPorts.get(config.applicationId) ?? nextPort++;
      allocatedPorts.set(config.applicationId, port);
      const simulations = await createBundlerSimulations(config.entryPoint);
      const rpc = createBundlerRpc(() => configurations.get(applicationId));
      const proxy = createServer(async (request, response) => {
        try {
          let body = '';
          for await (const chunk of request) {
            body += chunk;
            if (body.length > 1048576) throw Error();
          }
          const parsed = JSON.parse(body);
          const temporary =
            parsed.method === 'eth_getCode' &&
            simulations.codeAt(parsed.params?.[0]);
          if (temporary) {
            response.setHeader('content-type', 'application/json');
            response.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                result: temporary,
              }),
            );
            return;
          }
          const result = await rpc(simulations.request(parsed));
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify(result));
        } catch {
          response.writeHead(503).end('{}');
        }
      });
      await new Promise((resolve) =>
        proxy.listen(port + 1000, '127.0.0.1', resolve),
      );
      try {
        const probe = await fetch('http://127.0.0.1:' + (port + 1000), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(simulations.probe()),
          signal: AbortSignal.timeout(10000),
        });
        const result = await probe.json();
        if (!probe.ok || result.error) throw Error('Simulation unavailable');
        simulations.verifyProbe(result.result);
      } catch {
        proxy.close();
        startup.failed(config);
        continue;
      }
      const path = join('/tmp', 'alto-' + config.applicationId + '.json');
      const alto = {
        entrypoints: config.entryPoint,
        ...simulations.configuration,
        'executor-private-keys': config.additionalExecutorKey
          ? [config.executorKey, config.additionalExecutorKey]
          : config.executorKey,
        'rpc-url': 'http://127.0.0.1:' + (port + 1000),
        port,
        'safe-mode': false,
        'refilling-wallets': false,
        ...bundlerNetworkProfile(config.chainId),
        'min-bundle-interval': 25,
        'block-polling-interval': 250,
        'enable-horizontal-scaling': true,
        'enable-redis-receipt-cache': true,
        'redis-endpoint': process.env.BUNDLER_REDIS_URL,
        'redis-key-prefix': 'safe-wallet-' + config.applicationId,
        'mempool-pop-batch-size': 10,
        'max-bundle-count': 1,
        'max-resubmits': 3,
        'max-gas-per-bundle': '6000000',
        'max-gas-per-user-op': maximumBundlerUserOperationGas.toString(),
        'mempool-max-queued-ops': 10,
        'rpc-methods': [...allowed].join(','),
        'log-level': 'fatal',
        'flush-stuck-transactions-during-startup': false,
      };
      await writeFile(path + '.tmp', JSON.stringify(alto), { mode: 0o600 });
      await rename(path + '.tmp', path);
      const child = spawn(
        process.execPath,
        ['/app/src/esm/cli/alto.js', 'run', '--config', path],
        { stdio: 'ignore' },
      );
      const application = { config, port, proxy, child, rpc };
      applications.set(applicationId, application);
      startup.started(applicationId);
      const failed = () => {
        applications.delete(applicationId);
        startup.failed(application.config);
        proxy.close();
      };
      child.once('exit', failed);
      child.once('error', failed);
    } catch {
      /* Readiness stays unavailable; never log private configuration or upstream exceptions. */
    }
  }
}
function refresh() {
  if (!refreshing) {
    refreshing = refreshApplications().finally(() => {
      refreshing = undefined;
    });
  }
  return refreshing;
}
await refresh();
const timer = setInterval(() => {
  void refresh();
}, 1000);
server.listen(3000, '0.0.0.0');
function close() {
  clearInterval(timer);
  for (const app of applications.values()) {
    app.child.kill('SIGTERM');
    app.proxy.close();
  }
  redis.disconnect();
  server.close();
}
process.on('SIGTERM', close);
process.on('SIGINT', close);
