import assert from 'node:assert/strict';
import { Mempool } from '/app/src/esm/mempool/mempool.js';
const entryPoint = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
const paymaster = '0x' + '1'.repeat(40);
const original = Array.from({ length: 8 }, (_, i) => ({
  userOpHash: '0x' + (i + 1).toString(16).padStart(64, '0'),
  submissionAttempts: 0,
  userOp: {
    sender: '0x' + (i + 10).toString(16).padStart(40, '0'),
    nonce: 0n,
    callData: '0x',
    signature: '0x' + '11'.repeat(77),
    callGasLimit: 10000n,
    verificationGasLimit: 10000n,
    preVerificationGas: 5000n,
    maxFeePerGas: 100n,
    maxPriorityFeePerGas: 1n,
    paymaster,
    paymasterData: '0x',
    paymasterVerificationGasLimit: 3000n,
    paymasterPostOpGasLimit: 2000n,
  },
}));
const pending = new Map(original.map((op) => [op.userOpHash, op]));
const processing = new Map();
let reads = 0,
  balance = 15000000n;
const worker = Object.create(Mempool.prototype);
Object.assign(worker, {
  config: {
    safeMode: false,
    entrypoints: [entryPoint],
    mempoolPopBatchSize: 10,
    executorGasMultiplier: 105n,
    utilityWalletAddress: '0x' + '3'.repeat(40),
    publicClient: {
      readContract: async ({ functionName }) => {
        if (functionName === 'getNonce') return 0n;
        reads++;
        return balance;
      },
    },
  },
  isShuttingDown: false,
  reputationManager: { decreaseUserOpCount() {} },
  store: {
    popOutstanding: async (_entry, count) => {
      const result = [...pending.values()].slice(0, count);
      result.forEach((op) => pending.delete(op.userOpHash));
      return result;
    },
    addProcessing: async ({ userOpInfos }) => {
      userOpInfos.forEach((op) => processing.set(op.userOpHash, op));
    },
    removeProcessing: async ({ userOpInfos }) => {
      userOpInfos.forEach((op) => processing.delete(op.userOpHash));
    },
    addOutstanding: async ({ userOpInfos }) => {
      userOpInfos.forEach((op) => pending.set(op.userOpHash, op));
    },
    dumpOutstanding: async () => [...pending.values()],
  },
});
const selectBundle = () =>
  worker.process({ maxGasLimit: 6000000n, entryPoint, maxBundleCount: 1 });
const first = await selectBundle();
assert.equal(first.length, 1);
assert.equal(first[0].userOps.length, 5);
assert.equal(pending.size, 3);
assert.equal(reads, 1);
for (const op of [...first[0].userOps, ...pending.values()])
  assert.equal(
    op,
    original.find((original) => original.userOpHash === op.userOpHash),
  );
assert.equal(
  first[0].userOps.reduce(
    (sum, info) =>
      sum +
      BigInt(
        info.userOp.callGasLimit +
          info.userOp.verificationGasLimit +
          info.userOp.preVerificationGas +
          info.userOp.paymasterVerificationGasLimit +
          info.userOp.paymasterPostOpGasLimit,
      ) *
        info.userOp.maxFeePerGas,
    0n,
  ),
  15000000n,
);
balance = 0n;
const unavailable = await selectBundle();
assert.equal(unavailable.length, 0);
assert.equal(pending.size, 3);
assert.equal(processing.size, 5);
const before = reads;
await selectBundle();
assert.equal(reads, before);
for (const op of pending.values()) assert.equal(op.submissionAttempts, 0);
console.log(
  JSON.stringify({
    pinnedMempoolSelectionPassed: true,
    selected: 5,
    deferred: 3,
    oneDepositReadPerBundle: true,
    unchangedDeferredIdentities: true,
    unchangedFundingBackoff: true,
    externalRequests: 0,
    broadcasts: 0,
  }),
);

for (const info of pending.values())
  info.userOp.signature =
    '0x' +
    '00'.repeat(6) +
    (BigInt(Math.floor(Date.now() / 1000)) - 1n)
      .toString(16)
      .padStart(12, '0') +
    '11'.repeat(65);
assert.equal((await selectBundle()).length, 0);
assert.equal(pending.size, 0);
assert.equal(processing.size, 5);
console.log(
  JSON.stringify({
    expiredOperationsRemovedWithoutBroadcast: true,
    externalRequests: 0,
  }),
);

const { ExecutorManager } =
  await import('/app/src/esm/executor/executorManager.js');
const { createRequire } = await import('node:module');
const { randomUUID } = await import('node:crypto');
const { createRedisSenderManager } =
  await import('/app/src/esm/executor/senderManager/createRedisSenderManager.js');
const wallet = { address: '0x' + '5'.repeat(40) };
const logger = { info() {}, trace() {}, warn() {}, error() {} };
const gauge = { set() {} };
assert.match(
  process.env.BUNDLER_REDIS_URL ?? '',
  /^redis:\/\/(bundler-store|127\.0\.0\.1):6379$/,
);
const poolConfig = {
  safeMode: false,
  executorPrivateKeys: [wallet],
  redisKeyPrefix: 'offline-funding-' + randomUUID(),
  chainId: 84532,
  entrypoints: [entryPoint],
  redisEndpoint: process.env.BUNDLER_REDIS_URL,
  getLogger: () => logger,
  publicClient: {
    async getTransactionCount() {
      return 0;
    },
  },
};
const manager = await createRedisSenderManager({
  config: poolConfig,
  metrics: { walletsTotal: gauge, walletsAvailable: gauge },
  redisEndpoint: poolConfig.redisEndpoint,
});
const { initializePrivateProcessing } =
  await import('/app/bundler-recovery.mjs');
await initializePrivateProcessing(poolConfig);
let release;
const executorGate = new Promise((resolve) => {
  release = resolve;
});
const events = [];
let queued = 1;
const scheduler = Object.create(ExecutorManager.prototype);
Object.assign(scheduler, {
  opsCount: [],
  bundlingMode: 'manual',
  config: {
    maxBundleCount: 1,
    minBundleInterval: 25,
    maxBundleInterval: 100,
    entrypoints: [entryPoint],
    ...poolConfig,
  },
  redisBlockCache: {
    redis: {
      zcard: async (key) => {
        assert.equal(
          key,
          poolConfig.redisKeyPrefix +
            ':84532:' +
            entryPoint +
            ':outstanding:ready-queue',
        );
        return queued;
      },
    },
  },
  senderManager: {
    getWallet: async () => {
      events.push('wait_executor');
      await executorGate;
      return manager.getWallet();
    },
    markWalletProcessed: async (value) => {
      assert.equal(value, wallet);
      events.push('release_executor');
      await manager.markWalletProcessed(value);
    },
  },
  mempool: {
    getBundles: async (count) => {
      assert.equal(count, 1);
      events.push('select_funded_batch');
      return [{ userOps: [{}] }];
    },
  },
  sendBundleToExecutor: async (_bundle, value) => {
    assert.equal(value, wallet);
    events.push('submit');
    await manager.markWalletProcessed(value);
  },
});
const scheduled = scheduler.autoScalingBundling();
await Promise.resolve();
assert.deepEqual(events, ['wait_executor']);
release(wallet);
await scheduled;
assert.deepEqual(events, ['wait_executor', 'select_funded_batch', 'submit']);
events.length = 0;
scheduler.mempool.getBundles = async () => [];
await scheduler.autoScalingBundling();
assert.deepEqual(events, ['wait_executor', 'release_executor']);
events.length = 0;
queued = 0;
await scheduler.autoScalingBundling();
assert.deepEqual(events, []);
queued = 1;
const queueRead = scheduler.redisBlockCache.redis.zcard;
scheduler.redisBlockCache.redis.zcard = async () => {
  throw Error('Offline unavailable');
};
await scheduler.autoScalingBundling();
assert.deepEqual(events, []);
scheduler.redisBlockCache.redis.zcard = queueRead;
events.length = 0;
scheduler.mempool.getBundles = async () => {
  throw Error('Offline unavailable');
};
await assert.rejects(scheduler.autoScalingBundling());
assert.deepEqual(events, ['wait_executor', 'release_executor']);
console.log(
  JSON.stringify({
    pinnedExecutorLeasePassed: true,
    selectionWaitsForExecutor: true,
    emptyOrFailedSelectionReleasesLease: true,
    idleQueueDoesNotAcquireExecutor: true,
    unavailableQueueDoesNotAcquireExecutor: true,
    externalRequests: 0,
    broadcasts: 0,
  }),
);

const acquired = await manager.getWallet();
assert.equal(acquired, wallet);
assert.deepEqual(manager.getActiveWallets(), [wallet]);
await manager.markWalletProcessed(wallet);
assert.deepEqual(manager.getActiveWallets(), []);
console.log(
  JSON.stringify({
    pinnedDurableSenderAcquisitionPassed: true,
    acquiredExecutorVisible: true,
    acquiredExecutorReleased: true,
    externalRequests: 0,
  }),
);

// Exercise the pinned calculator: Ethereum has no OP Stack L1 fee oracle.
const { createPublicClient, custom } = createRequire('/app/src/package.json')(
  'viem',
);
const { calcL2PvgComponent } =
  await import('/app/src/esm/rpc/estimation/preVerificationGasCalculator.js');
const { bundlerNetworkProfile } = await import('/app/wpk-bundler-rpc.mjs');
let oracleReads = 0;
const publicClient = createPublicClient({
  chain: {
    id: 11155111,
    name: 'Offline Ethereum Sepolia',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: ['https://offline.example.test'] } },
  },
  transport: custom({
    request: async ({ method }) => {
      assert.equal(method, 'eth_call');
      oracleReads++;
      return '0x';
    },
  }),
});
const pvgInput = {
  config: {
    chainType: bundlerNetworkProfile('0xaa36a7')['chain-type'],
    publicClient,
  },
  userOp: original[0].userOp,
  entryPoint,
  gasPriceManager: {
    getBaseFee: async () => 1n,
    getGasPrice: async () => ({ maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }),
  },
  validate: false,
};
assert.equal(await calcL2PvgComponent(pvgInput), 0n);
assert.equal(oracleReads, 0);
await assert.rejects(
  calcL2PvgComponent({
    ...pvgInput,
    config: { ...pvgInput.config, chainType: 'op-stack' },
  }),
);
assert.equal(oracleReads, 1);
console.log(
  JSON.stringify({
    pinnedEthereumFeeAccountingPassed: true,
    ethereumOracleReads: 0,
    wrongProfileReproduced: true,
    externalRequests: 0,
  }),
);

{
  const worker = Object.create(ExecutorManager.prototype),
    acquiredWallet = await manager.getWallet(),
    counts = { fees: 0, nonce: 0, base: 0, submitted: 0, resubmitted: 0 },
    userOpBundle = {
      entryPoint: '0x' + '22'.repeat(20),
      userOps: [{ userOp: {} }],
      version: '0.7',
    };
  Object.assign(worker, {
    config: {
      ...poolConfig,
      publicClient: {
        async getTransactionCount() {
          counts.nonce++;
          return 0;
        },
      },
    },
    gasPriceManager: {
      async tryGetNetworkGasPrice() {
        if (++counts.fees < 4) throw Error('Offline transient outage');
        return { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n };
      },
    },
    getBaseFee: async () => {
      counts.base++;
      return 1n;
    },
    senderManager: {
      getWallet: async () => acquiredWallet,
      markWalletProcessed: async (value) => manager.markWalletProcessed(value),
    },
    mempool: {
      resubmitUserOps: async () => {
        counts.resubmitted++;
      },
      dropUserOps: async () => {},
      markUserOpsAsSubmitted: async () => {},
    },
    executor: {
      bundle: async () => {
        counts.submitted++;
        return {
          success: true,
          userOpsBundled: [],
          rejectedUserOps: [],
          transactionRequest: {},
          transactionHash: '0x' + '33'.repeat(32),
        };
      },
    },
    bundleManager: { trackBundle() {} },
    startWatchingBlocks() {},
    metrics: { bundlesSubmitted: { labels: () => ({ inc() {} }) } },
  });
  await worker.sendBundleToExecutor(userOpBundle, acquiredWallet);
  assert.deepEqual(counts, {
    fees: 4,
    nonce: 1,
    base: 1,
    submitted: 1,
    resubmitted: 0,
  });
  console.log(
    JSON.stringify({
      pinnedParameterReadRetryPassed: true,
      counts,
      noBroadcasts: true,
    }),
  );
}

// The isolated fixture owns its Redis connections; no provider process is involved.
process.exit(0);
