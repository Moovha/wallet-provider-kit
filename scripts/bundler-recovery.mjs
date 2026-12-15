// Copyright 2026 Moovha and contributors. Distributed under GPL-3.0.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { openSharedBundleFunding } from './bundler-shared-funding.mjs';

const claims = new AsyncLocalStorage();
const pools = new Map();
const scopeFor = (config) => config.redisKeyPrefix + ':' + config.chainId;
const markerFor = (config) => scopeFor(config) + ':durable-executors-v1';

export class PrivateQueueWriteError extends Error {
  constructor() {
    super('Private queue write unavailable');
  }
}

export class PrivateBundleFundingDeferred extends Error {
  constructor() {
    super('Private bundle funding unavailable');
  }
}

/** Run immediately before the first raw transaction attempt for a bundle. */
export async function assertSharedBundleFunding(
  config,
  wallet,
  nonce,
  entryPoint,
  maximumExecutorCost,
  operations,
) {
  if (config.safeMode) return false;
  const pool = pools.get(scopeFor(config));
  const lease = claims.getStore();
  if (!pool || !lease || lease.wallet !== wallet || lease.lost)
    throw new PrivateBundleFundingDeferred();
  if (!pool.reserveFunding) return false;
  const reserved = await pool
    .reserveFunding({
      lockKey: lease.lockKey,
      token: lease.token,
      wallet,
      nonce,
      entryPoint,
      maximumExecutorCost,
      operations,
    })
    .catch(() => false);
  if (!reserved || lease.lost) throw new PrivateBundleFundingDeferred();
  return true;
}

export async function hasPrivateProcessing(config, entryPoint, hash) {
  const scope = scopeFor(config);
  const pool = pools.get(scope);
  if (!pool) throw Error('Private executor coordination unavailable');
  return (
    (await pool.redis.call(
      'SISMEMBER',
      scope + ':' + entryPoint + ':processing:userOps',
      hash,
    )) === 1
  );
}

export async function initializePrivateProcessing(config) {
  if (config.safeMode) return;
  const pool = pools.get(scopeFor(config));
  if (!pool) throw Error('Private executor coordination unavailable');
  const keys = config.entrypoints.flatMap((entry) =>
    ['userOps', 'senderNonce', 'deployment', 'eip7702Auth'].map(
      (kind) => scopeFor(config) + ':' + entry + ':processing:' + kind,
    ),
  );
  await pool.redis.call(
    'EVAL',
    'if redis.call("EXISTS", KEYS[1]) == 0 then for i = 2, #KEYS do redis.call("DEL", KEYS[i]) end; redis.call("SET", KEYS[1], "ready") end; return 1',
    1 + keys.length,
    markerFor(config),
    ...keys,
  );
}

export function executorClaim() {
  const current = claims.getStore();
  if (!current) throw Error('Private executor claim unavailable');
  return current;
}

export async function withExecutorLease(config, address, work) {
  if (config.safeMode) return claims.run({ legacy: true }, work);
  const pool = pools.get(scopeFor(config));
  const lease = pool?.leases.get(address);
  if (
    !lease ||
    lease.lost ||
    (await pool.redis.call('GET', lease.lockKey)) !== lease.token
  )
    throw Error('Private executor lease unavailable');
  return claims.run(lease, work);
}

/** Bull provides renewable executor locks and stalled-job recovery. */
export async function createRecoverableWalletPool({
  redis,
  config,
  entries,
  logger,
}) {
  const require = createRequire('/app/src/package.json');
  const Queue = require('bull');
  const queue = new Queue(
    'wpk-executors:' + scopeFor(config),
    config.redisEndpoint,
    {
      settings: { lockDuration: 30000, stalledInterval: 5000 },
      defaultJobOptions: { removeOnComplete: true, removeOnFail: false },
    },
  );
  const leases = new Map();
  let reported = false;
  const unavailable = () => {
    if (!reported) logger.error('Private executor coordination unavailable');
    reported = true;
  };
  queue.on('error', unavailable);
  await queue.isReady();
  const reserveFunding = await openSharedBundleFunding({
    redis,
    prefix: scopeFor(config),
    executors: entries,
    request: (method, params) =>
      config.publicClient.request({ method, params }, { retryCount: 0 }),
    async checkQueue(uncoordinated) {
      const jobs = await queue.getJobs(
        ['active', 'waiting', 'delayed', 'paused', 'failed'],
        0,
        entries.length,
      );
      if (jobs.some((job) => !entries.includes(job.data.wallet)))
        throw Error('Private executor set mismatch');
      if (
        uncoordinated &&
        (jobs.some((job) => Object.keys(job.data.claims ?? {}).length > 0) ||
          (await queue.getActiveCount()) !== 0 ||
          (await legacyRestorationPending(redis, config.chainId)))
      )
        throw Error('Private executor recovery unavailable');
    },
  }).catch(async (error) => {
    await queue.close().catch(unavailable);
    throw error;
  });
  const pool = { redis, leases, reserveFunding };
  pools.set(scopeFor(config), pool);

  async function register() {
    for (const wallet of entries) {
      const job = await queue.add({ wallet, claims: {} }, { jobId: wallet });
      if ((await job.getState()) === 'failed') await job.retry();
    }
  }
  await register();

  function stopRenewal(lease) {
    clearInterval(lease.heartbeat);
    if (leases.get(lease.wallet) === lease) leases.delete(lease.wallet);
  }

  async function release(lease) {
    try {
      const unresolved = await redis.call(
        'EVAL',
        unresolvedClaims,
        2,
        lease.jobKey,
        lease.lockKey,
        lease.token,
        lease.prefix,
      );
      if (unresolved)
        await lease.job.moveToFailed(
          Error('Private operation recovery required'),
        );
      else await lease.job.moveToCompleted(0, false, true);
    } finally {
      stopRenewal(lease);
    }
    await register();
  }

  async function acquire(restore = true) {
    const job = await queue.moveToActive();
    if (!job) return null;
    const wallet = job.data.wallet;
    if (!entries.includes(wallet))
      throw Error('Private executor identity mismatch');
    // Never hand the same wallet to two callers in this process.
    if (leases.has(wallet)) return null;
    const lease = {
      job,
      wallet,
      prefix: scopeFor(config),
      entrypoints: config.entrypoints,
      jobKey: queue.toKey(job.id),
      lockKey: job.lockKey(),
      token: queue.token,
      lost: false,
    };
    leases.set(wallet, lease);
    let renewing = false;
    lease.heartbeat = setInterval(async () => {
      if (renewing) return;
      renewing = true;
      try {
        if ((await job.extendLock(30000)) !== 1) lease.lost = true;
      } catch {
        unavailable();
      } finally {
        renewing = false;
      }
    }, 5000);
    lease.heartbeat.unref();

    try {
      if (restore) await recover(lease);
    } catch {
      stopRenewal(lease);
      const failure = Error('Private operation recovery unavailable');
      await job.moveToFailed(failure).catch(unavailable);
      throw failure;
    }
    return lease;
  }

  async function pendingTransaction(wallet) {
    const [latest, pending] = await Promise.all([
      config.publicClient.getTransactionCount({
        address: wallet,
        blockTag: 'latest',
      }),
      config.publicClient.getTransactionCount({
        address: wallet,
        blockTag: 'pending',
      }),
    ]);
    return latest !== pending;
  }

  async function awaitingLegacyBundle() {
    if (!(await legacyRestorationPending(redis, config.chainId))) return false;
    try {
      return (await Promise.all(entries.map(pendingTransaction))).some(Boolean);
    } catch {
      return true;
    }
  }

  async function recover(lease) {
    const { job, wallet } = lease;
    const retained = Object.values(job.data.claims ?? {});
    if (retained.length) {
      // Wait for a transaction already accepted by this RPC before requeueing its operations.
      while (await pendingTransaction(wallet)) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (lease.lost) throw Error('Private executor lease unavailable');
      }
      const { userOpInfoSchema } = await import('/app/src/esm/types/index.js');
      const records = retained.map(({ entryPoint, payload, fenced }) => {
        if (!config.entrypoints.includes(entryPoint))
          throw Error('Private recovery scope mismatch');
        const info = userOpInfoSchema.parse(JSON.parse(payload));
        const op = info.userOp;
        const base = scopeFor(config) + ':' + entryPoint;
        const sequence = op.nonce & ((1n << 64n) - 1n);
        const score = (sequence << 32n) | (op.maxFeePerGas & 0xffffffffn);
        return {
          base,
          payload,
          fenced: fenced === true,
          hash: info.userOpHash,
          sender: op.sender,
          lane:
            base + ':outstanding:sender:' + op.sender + ':' + (op.nonce >> 64n),
          sequence: Number(sequence),
          score: Number(score),
          senderNonce: op.sender + ':' + op.nonce.toString(16),
          deployment:
            !!op.factory ||
            (typeof op.initCode === 'string' && op.initCode !== '0x'),
          authorization: !!op.eip7702Auth,
        };
      });
      await redis.call(
        'EVAL',
        restoreClaims,
        2,
        lease.jobKey,
        lease.lockKey,
        lease.token,
        JSON.stringify(records),
      );
      job.data.claims = {};
    }
  }

  let maintaining;
  const maintenance = setInterval(() => {
    if (maintaining) return;
    maintaining = (async () => {
      if ((await redis.call('GET', markerFor(config))) !== 'ready') return;
      await queue.moveUnlockedJobsToWait();
      await register();
      if (await awaitingLegacyBundle()) return;
      const waiting = await queue.getWaiting(0, entries.length - 1);
      if (!waiting.some((job) => Object.keys(job.data.claims ?? {}).length))
        return;
      const lease = await acquire();
      if (lease) await release(lease);
      reported = false;
    })()
      .catch(unavailable)
      .finally(() => {
        maintaining = undefined;
      });
  }, 1000);
  maintenance.unref();

  return {
    size: () => queue.getWaitingCount(),
    async pop() {
      if ((await redis.call('GET', markerFor(config))) !== 'ready') return null;
      if (await awaitingLegacyBundle()) return null;
      const lease = await acquire();
      return lease?.wallet ?? null;
    },
    async push(wallet) {
      const lease = leases.get(wallet);
      if (!lease) throw Error('Private executor lease unavailable');
      await release(lease);
    },
    async lock(wallet) {
      for (;;) {
        const lease = await acquire(false);
        if (lease?.wallet === wallet) return;
        if (lease && lease.wallet !== wallet) await release(lease);
        if (!lease) await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
  };
}

async function legacyRestorationPending(redis, chainId) {
  return (
    (await redis.call(
      'EXISTS',
      ...['wait', 'active', 'delayed', 'paused'].map(
        (state) => 'bull:alto:mempool:restoration:' + chainId + ':' + state,
      ),
    )) !== 0
  );
}

const unresolvedClaims = `
if redis.call("GET", KEYS[2]) ~= ARGV[1] then return redis.error_reply("Private executor lease unavailable") end
local data = cjson.decode(redis.call("HGET", KEYS[1], "data"))
for hash, item in pairs(data.claims) do
  if redis.call("SISMEMBER", ARGV[2] .. ":" .. item.entryPoint .. ":processing:userOps", hash) == 1 then
    return 1
  end
end
return 0
`;

const restoreClaims = `
if redis.call("GET", KEYS[2]) ~= ARGV[1] then return redis.error_reply("Private executor lease unavailable") end
local records = cjson.decode(ARGV[2])
for _, item in ipairs(records) do
  local processing = item.base .. ":processing:userOps"
  if not item.fenced or redis.call("SISMEMBER", processing, item.hash) == 1 then
    redis.call("HSETNX", item.base .. ":outstanding:userop-hash", item.hash, item.payload)
    redis.call("ZADD", item.lane, item.sequence, item.hash)
    redis.call("PERSIST", item.lane)
    if item.deployment then redis.call("HSET", item.base .. ":outstanding:deployment-senders", item.sender, item.hash) end
    if item.authorization then redis.call("HSET", item.base .. ":outstanding:eip7702-auth-senders", item.sender, item.hash) end
    redis.call("ZADD", item.base .. ":outstanding:ready-queue", item.score, item.hash)
    redis.call("SREM", item.base .. ":processing:senderNonce", item.senderNonce)
    if item.deployment then redis.call("SREM", item.base .. ":processing:deployment", item.sender) end
    if item.authorization then redis.call("SREM", item.base .. ":processing:eip7702Auth", item.sender) end
    redis.call("SREM", processing, item.hash)
  end
end
local data = cjson.decode(redis.call("HGET", KEYS[1], "data"))
data.claims = {}
redis.call("HSET", KEYS[1], "data", cjson.encode(data))
return #records
`;
