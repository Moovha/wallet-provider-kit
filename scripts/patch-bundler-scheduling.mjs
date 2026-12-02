import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export function patchBundlerScheduling(source, expectedHash) {
  if (createHash('sha256').update(source).digest('hex') !== expectedHash)
    throw Error('Bundler scheduler source mismatch');
  const needle = 'this.sendBundleToExecutor(bundle)';
  if (source.split(needle).length !== 2)
    throw Error('Unexpected bundler scheduler layout');
  return source.replace(needle, 'await ' + needle);
}

/** Retain the pinned trusted-pool checks while enforcing the shared paymaster's cumulative prefund. */
export function patchBundlerFunding(source, expectedHash) {
  if (createHash('sha256').update(source).digest('hex') !== expectedHash)
    throw Error('Bundler funding source mismatch');
  const popped = 'const unusedUserOps = [...poppedUserOps]';
  if (source.split(popped).length !== 2)
    throw Error('Unexpected bundler selection layout');
  source = source.replace(
    popped,
    'const unusedUserOps = this.config.safeMode ? [...poppedUserOps] : orderBundleNonces(poppedUserOps)',
  );
  const clear = 'await this.store.clearAllProcessing(entryPoint)';
  if (source.includes(clear)) {
    if (source.split(clear).length !== 2)
      throw Error('Unexpected bundler processing initialization layout');
    const method = 'async clearProcessing()';
    if (source.split(method).length !== 2)
      throw Error('Unexpected bundler processing initialization method');
    source = source.replace(
      /async clearProcessing\(\)(?:: Promise<void>)?\s*\{/,
      '$&\n        if (!this.config.safeMode) { await initializePrivateProcessing(this.config); return; }',
    );
    const queued = 'return await this.store.getQueuedOutstandingUserOps(args)';
    if (source.split(queued).length !== 2)
      throw Error('Unexpected bundler queued validation layout');
    source = source.replace(
      queued,
      `const queued = await this.store.getQueuedOutstandingUserOps(args);
      if (this.config.safeMode || queued.length === 0) return queued;
      const current = await this.config.publicClient.readContract({
        address: args.entryPoint,
        abi: EntryPointV07Abi,
        functionName: "getNonce",
        args: [args.userOp.sender, args.userOp.nonce >> 64n],
      });
      return queued.filter((operation) => operation.nonce >= current)`,
    );
    source = patchPrivateRequeue(source);
  }
  const start = source.indexOf('async shouldSkip(');
  const branch = source.indexOf('if (!this.config.safeMode)', start);
  const position = source.indexOf('skip: false', branch);
  if (start < 0 || branch < 0 || position < 0 || position - branch > 150)
    throw Error('Unexpected bundler funding layout');
  const replacement = `skip: privateOperationExpired(userOp) || !(await reservePaymasterPrefund({
    scope: this.config.publicClient,
    entryPoint,
    userOp,
    balances: paymasterDeposit,
    readBalance: (paymaster) => this.config.publicClient.readContract({
      address: entryPoint,
      abi: EntryPointV07Abi,
      functionName: "balanceOf",
      args: [paymaster],
    }),
    readNonce: () => this.config.publicClient.readContract({
      address: entryPoint,
      abi: EntryPointV07Abi,
      functionName: "getNonce",
      args: [userOp.sender, userOp.nonce >> 64n],
    }),
  })), removeOutstanding: privateOperationExpired(userOp) || privateOperationStale(userOp)`;
  return (
    `import { hasPrivateProcessing, initializePrivateProcessing } from "/app/bundler-recovery.mjs";\nimport { reservePaymasterPrefund, privateOperationExpired, privateOperationStale, orderBundleNonces } from "/app/bundler-funding.mjs";\n` +
    source.slice(0, position) +
    replacement +
    source.slice(position + 'skip: false'.length)
  );
}

function replaceOnce(source, needle, replacement, purpose) {
  if ([...source.matchAll(new RegExp(needle.source, 'g'))].length !== 1)
    throw Error('Unexpected bundler ' + purpose + ' layout');
  return source.replace(needle, replacement);
}

function patchPrivateRequeue(source) {
  const unused =
    /\/\/ Remove from processing before putting back to outstanding\s*await this\.store\.removeProcessing\(\{\s*entryPoint,\s*userOpInfos: unusedUserOps\s*\}\);?\s*await this\.store\.addOutstanding\(\{\s*entryPoint,\s*userOpInfos: unusedUserOps\s*\}\);?/;
  source = replaceOnce(
    source,
    unused,
    'await this.requeueProcessing({ entryPoint, userOpInfos: unusedUserOps });',
    'unused-operation requeue',
  );
  const skipped =
    /\/\/ Remove from processing since it's going back to outstanding or being dropped\s*await this\.store\.removeProcessing\(\{\s*entryPoint,\s*userOpInfos: \[currentUserOp\]\s*\}\);?\s*\/\/ Re-add to outstanding\s*if \(!skipResult\.removeOutstanding\) \{\s*await this\.store\.addOutstanding\(\{\s*entryPoint,\s*userOpInfos: \[currentUserOp\]\s*\}\);?\s*\}/;
  source = replaceOnce(
    source,
    skipped,
    `const processing = { entryPoint, userOpInfos: [currentUserOp] };
    if (skipResult.removeOutstanding) await this.store.removeProcessing(processing);
    else await this.requeueProcessing(processing);`,
    'deferred-operation requeue',
  );
  const resubmit =
    /\/\/ Complete processing before re-adding to outstanding pool\.\s*(await this\.store\.removeProcessing\(\{\s*entryPoint,\s*userOpInfos: \[userOpInfo\]\s*\}\));?\s*(\/\/ Count this resubmit cycle,[\s\S]*?const resubmittedUserOp = \{\s*\.\.\.userOpInfo,\s*submissionAttempts: submissionAttempts \+ 1\s*\});?/;
  source = replaceOnce(
    source,
    resubmit,
    `$2;
    if (!this.config.safeMode && await hasPrivateProcessing(this.config, entryPoint, userOpHash)) {
      await this.requeueProcessing({ entryPoint, userOpInfos: [resubmittedUserOp] });
      await this.reputationManager.increaseUserOpSeenStatus(userOpInfo.userOp, entryPoint);
      await this.statusManager.set([userOpHash], { status: "not_submitted", transactionHash: null });
      this.eventManager.emitAddedToMempool(userOpHash);
      return;
    }
    $1;`,
    'resubmission',
  );
  source = replaceOnce(
    source,
    /(async resubmitUserOps\([\s\S]*?)await Promise\.all\((\s*userOps\.map[\s\S]*?)(this\.metrics\.userOpsResubmitted\.inc\(userOps\.length\))/,
    `$1const results = await Promise.allSettled($2const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    $3`,
    'resubmission completion',
  );
  const typed = source.includes('userOps: UserOpInfo[]');
  return replaceOnce(
    source,
    /async resubmitUserOps\(/,
    `async requeueProcessing(args${typed ? ': { entryPoint: Address; userOpInfos: UserOpInfo[] }' : ''}) {
      if (this.config.safeMode) {
        await this.store.removeProcessing(args);
        await this.store.addOutstanding(args);
        return;
      }
      await this.store.addOutstanding(args);
      await this.store.removeProcessing(args);
    }

    async resubmitUserOps(`,
    'requeue method',
  );
}

/** Select a funded batch only after the preceding bundle has released its executor. */
export function patchBundlerFundingLease(source, expectedHash) {
  if (createHash('sha256').update(source).digest('hex') !== expectedHash)
    throw Error('Bundler funding lease source mismatch');
  const selection =
    /const bundles = await this\.mempool\.getBundles\(\s*this\.config\.maxBundleCount\s*\);?/;
  if (
    !selection.test(source) ||
    source.split('const rpm = this.opsCount.length').length !== 2
  )
    throw Error('Unexpected bundler funding lease layout');
  let patched = source
    .replace(
      selection,
      'const selected = await this.selectPrivateBundle();\nconst bundles = selected ? [selected.bundle] : [];',
    )
    .replace(
      'await this.sendBundleToExecutor(bundle)',
      'await this.sendBundleToExecutor(bundle, selected?.executor)',
    );
  if (patched.includes('async sendBundleToExecutor(userOpBundle)'))
    patched = patched.replace(
      'async sendBundleToExecutor(userOpBundle)',
      'async sendBundleToExecutor(userOpBundle, executor)',
    );
  else if (patched.includes('userOpBundle: UserOperationBundle\n'))
    patched = patched.replace(
      'userOpBundle: UserOperationBundle\n',
      'userOpBundle: UserOperationBundle,\nexecutor?: Awaited<ReturnType<SenderManager["getWallet"]>>\n',
    );
  else throw Error('Unexpected executor parameter layout');
  const start = patched.indexOf('async sendBundleToExecutor(');
  const typed = patched.includes('userOpBundle: UserOperationBundle');
  const select = `async selectPrivateBundle() {
    if (this.config.maxBundleCount !== 1) throw Error("Private bundler requires one bundle per executor lease");
    if (!this.redisBlockCache) throw Error("Private bundler requires a shared queue");
    let queued = 0;
    try {
      for (const entryPoint of this.config.entrypoints) {
        const count = await this.redisBlockCache.redis.zcard(this.config.redisKeyPrefix + ":" + this.config.chainId + ":" + entryPoint + ":outstanding:ready-queue");
        if (!Number.isSafeInteger(count) || count < 0) throw Error("Invalid private queue count");
        queued += count;
      }
    } catch { queued = 0; }
    if (queued === 0) return undefined;
    const executor = await this.senderManager.getWallet();
    let bundle${typed ? ': UserOperationBundle | undefined' : ''};
    try {
      const bundles = await withExecutorLease(this.config, executor.address, () => this.mempool.getBundles(1));
      if (bundles.length > 1) throw Error("Private bundler exceeded its executor lease");
      bundle = bundles[0];
      return bundle && { bundle, executor };
    } catch (error) {
      if (!(error instanceof PrivateQueueWriteError)) throw error;
      return undefined;
    } finally {
      if (!bundle) await this.senderManager.markWalletProcessed(executor);
    }
  }
  `;
  const body = patched
    .slice(start)
    .replace(
      'const wallet = await this.senderManager.getWallet()',
      'const wallet = executor ?? (await this.senderManager.getWallet())',
    );
  // TypeScript and emitted JavaScript retain different indentation.
  const reads =
    /this\.gasPriceManager\.tryGetNetworkGasPrice\(\{\s*forExecutor: true\s*\}\),\s*this\.getBaseFee\(\),\s*this\.config\.publicClient\.getTransactionCount\(\{\s*address: wallet\.address,\s*blockTag: "latest"\s*\}\)/;
  if (!reads.test(body)) throw Error('Unexpected bundle parameter layout');
  let bounded = body.replace(
    reads,
    `readBundleParameter(() => this.gasPriceManager.tryGetNetworkGasPrice({ forExecutor: true })),
    readBundleParameter(() => this.getBaseFee()),
    readBundleParameter(() => this.config.publicClient.getTransactionCount({ address: wallet.address, blockTag: "latest" }))`,
  );
  const preflightRequeue =
    /await this\.senderManager\.markWalletProcessed\(wallet\);?\s*(await this\.mempool\.resubmitUserOps\(\{\s*userOps,\s*entryPoint,\s*reason: "Failed to get nonce and gas parameters for bundling"\s*\}\));?/;
  if (bounded.split(preflightRequeue).length !== 3)
    throw Error('Unexpected bundler preflight recovery layout');
  bounded = bounded.replace(
    preflightRequeue,
    'try { $1; } catch (error) { if (!(error instanceof PrivateQueueWriteError)) throw error; } finally { await this.senderManager.markWalletProcessed(wallet); }',
  );
  const requeue =
    /await this\.mempool\.resubmitUserOps\(\{\s*userOps: recoverableOps,\s*entryPoint,\s*reason\s*\}\);?/g;
  if ([...bounded.matchAll(requeue)].length !== 2)
    throw Error('Unexpected bundler recoverable-operation layout');
  let resubmission = 0;
  bounded = bounded.replace(requeue, (call) => {
    const replacing = resubmission++ === 1;
    return `try { ${call}; } catch (error) {
      ${replacing ? 'this.bundleManager.stopTrackingBundle(submittedBundle);' : ''}
      await this.senderManager.markWalletProcessed(${replacing ? 'executor' : 'wallet'});
      if (!(error instanceof PrivateQueueWriteError)) throw error;
      return;
    }`;
  });
  const broadcast =
    /const bundleResult = await this\.executor\.bundle\(\{([^}]+)\}\)/g;
  if ([...bounded.matchAll(broadcast)].length !== 2)
    throw Error('Unexpected bundler broadcast layout');
  bounded = bounded.replace(broadcast, (_, args) => {
    const wallet = args.includes('executor: wallet') ? 'wallet' : 'executor';
    const deferred =
      wallet === 'executor'
        ? `this.bundleManager.trackBundle({ ...submittedBundle, lastReplaced: Date.now() });
      this.startWatchingBlocks();`
        : `try { await this.mempool.requeueProcessing({ entryPoint, userOpInfos: userOps }); }
      catch (cause) { if (!(cause instanceof PrivateQueueWriteError)) throw cause; }
      finally { await this.senderManager.markWalletProcessed(wallet); }`;
    return `const bundleResult = await withExecutorLease(this.config, ${wallet}.address, () => this.executor.bundle({${args}})).catch(async (error) => {
      if (error instanceof PrivateBundleFundingDeferred) {
        ${deferred}
        return undefined;
      }
      ${wallet === 'executor' ? 'this.bundleManager.stopTrackingBundle(submittedBundle);' : ''}
      await this.senderManager.markWalletProcessed(${wallet});
      throw error;
    });
    if (!bundleResult) return undefined`;
  });
  return (
    `import { PrivateBundleFundingDeferred, PrivateQueueWriteError, withExecutorLease } from "/app/bundler-recovery.mjs";\nimport { readBundleParameter } from "/app/bundler-funding.mjs";\n` +
    patched.slice(0, start) +
    select +
    bounded
  );
}

function patchSharedFundingBroadcast(source, expectedHash) {
  if (createHash('sha256').update(source).digest('hex') !== expectedHash)
    throw Error('Bundler broadcast funding source mismatch');
  const patched = replaceOnce(
    source,
    /const maxAttempts = sendHandleOpsRetryCount;?/,
    `$&;
    const maximumExecutorCost = roundUpBigInt({ value: gas, multiple: this.config.gasLimitRoundingMultiple }) *
      (gasOpts.type === "legacy" ? gasOpts.gasPrice : gasOpts.maxFeePerGas);
    const sharedFunding = await assertSharedBundleFunding(this.config, account.address, nonce, entryPoint, maximumExecutorCost, userOps.map(({ userOp }) => userOp));`,
    'broadcast funding',
  );
  const deferredSimulation = replaceOnce(
    patched,
    /if \(filterOpsResult\.status === "unhandled_error"\) \{/,
    `if (!this.config.safeMode &&
        userOpBundle.version === "0.7" &&
        filterOpsResult.rejectedUserOps.some(isPrivatePaymasterFundingRejection))
        throw new PrivateBundleFundingDeferred();
    $&`,
    'bundle simulation funding deferral',
  );
  return (
    'import { assertSharedBundleFunding, PrivateBundleFundingDeferred } from "/app/bundler-recovery.mjs";\n' +
    'import { isPrivatePaymasterFundingRejection } from "/app/bundler-funding.mjs";\n' +
    replaceOnce(
      replaceOnce(
        deferredSimulation,
        /attempts\+\+;?/,
        'if (sharedFunding && request.nonce !== nonce) throw e;\n$&',
        'reserved broadcast nonce',
      ),
      /catch \(err(?:: unknown)?\) \{\s*const \{ rejectedUserOps, userOpsToBundle \} = filterOpsResult/,
      '$&;\nif (err instanceof PrivateBundleFundingDeferred) throw err',
      'pre-broadcast funding deferral',
    )
  );
}

/** Register an acquired executor immediately; delay only when no executor is available. */
export function patchBundlerSenderAcquisition(source, expectedHash) {
  if (createHash('sha256').update(source).digest('hex') !== expectedHash)
    throw Error('Bundler sender source mismatch');
  const acquisition =
    /walletAddress = await walletPool\.pop\(\);?\s*await delay\(100\);?/;
  if (!acquisition.test(source))
    throw Error('Unexpected bundler sender layout');
  source = source.replace(
    acquisition,
    'walletAddress = await walletPool.pop();\nif (!walletAddress) await delay(100);',
  );
  const pool = 'const keyPrefix =';
  const size = 'size: () => redis.scard(availableKey)';
  const mark = 'markWalletProcessed: async';
  if (source.includes(pool)) {
    if ([pool, size, mark].some((part) => source.split(part).length !== 2))
      throw Error('Unexpected bundler executor pool layout');
    const typed = source.includes('import type');
    source = source
      .replace(
        pool,
        'if (!config.safeMode) return createRecoverableWalletPool({ redis, config, logger, entries });\n' +
          pool,
      )
      .replace(size, 'lock: undefined,\n' + size)
      .replace(
        mark,
        `lockWallet: async (wallet${typed ? ': Account' : ''}) => {
        if (walletPool.lock) {
          await walletPool.lock(wallet.address);
          activeWallets.add(wallet);
        }
      },
      ` + mark,
      );
    source =
      'import { createRecoverableWalletPool } from "/app/bundler-recovery.mjs";\n' +
      source;
  }
  return source;
}

function patchBundlerRecoverySource(source, expectedHash, needle, replacement) {
  if (createHash('sha256').update(source).digest('hex') !== expectedHash)
    throw Error('Bundler recovery source mismatch');
  if (source.split(needle).length !== 2)
    throw Error('Unexpected bundler recovery layout');
  return source.replace(needle, replacement);
}

function patchBundlerReceiptCleanup(source, expectedHash) {
  const cleanup =
    /await this\.senderManager\.markWalletProcessed\(executor\);?\s*await this\.mempool\.removeProcessing\(\{ entryPoint, userOps \}\);?/;
  source = patchBundlerRecoverySource(
    source,
    expectedHash,
    cleanup,
    'await this.mempool.removeProcessing({ entryPoint, userOps });\nawait this.senderManager.markWalletProcessed(executor);',
  );
  const start = source.indexOf('async processRevertedBundle(');
  const end = source.indexOf('async processInternalErrorBundle(', start);
  if (start < 0 || end < 0)
    throw Error('Unexpected bundler reverted-bundle layout');
  const before = source.slice(start, end);
  const feeRead =
    /(const networkBaseFee = this\.config\.legacyTransactions\s*\? 0n\s*:\s*await this\.gasPriceManager\.getBaseFee\(\);?)\s*\/\/ make rest of the code non-blocking\s*return \(async \(\) => \{/;
  if (before.split(feeRead).length !== 3)
    throw Error('Unexpected bundler reverted-bundle fee layout');
  let after = before
    .replace(
      'await this.freeSubmittedBundle(submittedBundle)',
      'this.stopTrackingBundle(submittedBundle)',
    )
    .replace(feeRead, 'return (async () => {\n$1;')
    .replace(
      /\}\)\(\);?\s*\}\s*$/,
      '})().catch(async (error) => {\nawait this.senderManager.markWalletProcessed(submittedBundle.executor);\nthrow error;\n});\n}\n\n',
    );
  after = replaceOnce(
    after,
    /\/\/ Resubmit any userOps that we can recover[\s\S]*?(?=\/\/ Fire and forget)/,
    `const fundingRejected = this.config.safeMode || bundle.version !== "0.7"
        ? []
        : filterOpsResult.rejectedUserOps.filter(isPrivatePaymasterFundingRejection);
    const recoverable = filterOpsResult.status === "success"
        ? [...filterOpsResult.userOpsToBundle, ...fundingRejected]
        : fundingRejected;
    if (recoverable.length) {
        await this.mempool.resubmitUserOps({
            userOps: recoverable,
            entryPoint: bundle.entryPoint,
            reason: "bundle_reverted"
        });
    }
    const requeued = new Set(recoverable.map(({ userOpHash }) => userOpHash));
    await this.freeSubmittedBundle({
        ...submittedBundle,
        bundle: { ...bundle, userOps: bundle.userOps.filter(({ userOpHash }) => !requeued.has(userOpHash)) }
    });
    const rejectedUserOps = filterOpsResult.rejectedUserOps.filter(({ userOpHash }) => !requeued.has(userOpHash));
    `,
    'reverted-bundle funding recovery',
  );
  if (after === before || !after.includes('})().catch(async (error)'))
    throw Error('Unexpected bundler reverted-bundle cleanup layout');
  return (
    'import { isPrivatePaymasterFundingRejection } from "/app/bundler-funding.mjs";\n' +
    source.slice(0, start) +
    after +
    source.slice(end)
  );
}

/** Match replacements by the full nonce and remove only the selected queue member. */
export function patchBundlerRedisNonceConflicts(source, expectedHash) {
  if (createHash('sha256').update(source).digest('hex') !== expectedHash)
    throw Error('Bundler Redis queue source mismatch');
  const typed = source.includes('async remove(userOpHashes: HexData32[])');
  const replacements = [
    [
      'const [nonceSeq] = getNonceKeyAndSequence(nonce)',
      'const [, nonceSeq] = getNonceKeyAndSequence(nonce)',
    ],
    [
      /const conflictingHash = conflictingNonceHashes\[0\](?: as HexData32)?;?\s*const removedUserOps = await this\.remove\(\[conflictingHash\]\)/,
      typed
        ? 'const removedUserOps = await this.remove(conflictingNonceHashes as HexData32[], nonce)'
        : 'const removedUserOps = await this.remove(conflictingNonceHashes, nonce)',
    ],
    [
      typed
        ? 'async remove(userOpHashes: HexData32[])'
        : 'async remove(userOpHashes)',
      typed
        ? 'async remove(userOpHashes: HexData32[], expectedNonce?: bigint)'
        : 'async remove(userOpHashes, expectedNonce)',
    ],
    [
      /const \{ userOp \} = userOpInfo;?\s*const \[, nonceSequence\] = getNonceKeyAndSequence\(userOp\.nonce\);?\s*const senderNonceQueue = this\.getSenderNonceQueue\(userOp\)/,
      'const { userOp } = userOpInfo;\n            if (expectedNonce !== undefined && userOp.nonce !== expectedNonce) continue;\n            const senderNonceQueue = this.getSenderNonceQueue(userOp)',
    ],
    [
      /removalPipeline\.zremrangebyscore\(\s*senderNonceQueue,\s*Number\(nonceSequence\),\s*Number\(nonceSequence\)\s*\)/,
      'removalPipeline.zrem(senderNonceQueue, userOpHash)',
    ],
    [
      'removedUserOps.push(userOpInfo)',
      'removedUserOps.push(userOpInfo);\n            if (expectedNonce !== undefined) break',
    ],
  ];
  for (const [index, [needle, replacement]] of replacements.entries()) {
    if (source.split(needle).length !== 2)
      throw Error('Unexpected bundler Redis queue layout at edit ' + index);
    source = source.replace(needle, replacement);
  }
  const start = source.indexOf(
    typed ? 'async pop(count: number)' : 'async pop(count)',
  );
  const end = source.indexOf('async getQueuedUserOps(', start);
  const expiry = 'pipeline.expire(senderNonceQueue, this.senderNonceQueueTtl)';
  if (start < 0 || end < 0 || source.split(expiry).length !== 2)
    throw Error('Unexpected bundler Redis selection layout');
  const add = source.indexOf('async add(userOpInfos');
  const addPipeline = source.indexOf(
    'const pipeline = this.redis.pipeline()',
    add,
  );
  if (add < 0 || addPipeline < 0 || addPipeline >= start)
    throw Error('Unexpected bundler Redis insertion layout');
  source =
    source.slice(0, addPipeline) +
    source
      .slice(addPipeline)
      .replace(
        'const pipeline = this.redis.pipeline()',
        'const pipeline = this.redis.multi()',
      );
  const remove = source.indexOf('async remove(', add);
  const insert = source.slice(add, remove);
  source =
    source.slice(0, add) +
    replaceOnce(
      insert,
      /await pipeline\.exec\(\)/,
      'const results = await pipeline.exec();\nif (!results || results.some(([error]) => error)) throw Error("Private queue insertion failed")',
      'insertion acknowledgement',
    ) +
    source.slice(remove);
  for (const obsolete of [
    /^\s*(?:private readonly )?senderNonceQueueTtl(?:: number)?;? \/\/ TTL for sender nonce queues in seconds\n/m,
    /\s*\/\/ Calculate TTL for sender nonce queues \(10 blocks worth of time\)\s*this\.senderNonceQueueTtl = config\.blockTime \* 10;?\n/,
  ]) {
    if (source.split(obsolete).length !== 2)
      throw Error('Unexpected bundler Redis expiry layout');
    source = source.replace(obsolete, '\n');
  }
  const popStart = source.indexOf(
    typed ? 'async pop(count: number)' : 'async pop(count)',
  );
  const popEnd = source.indexOf('async getQueuedUserOps(', popStart);
  return (
    'import { popNoncePrefixes } from "/app/wpk-bundler-queue.mjs";\n' +
    (
      source.slice(0, popStart) +
      `async pop(${typed ? 'count: number' : 'count'}) {
        return popNoncePrefixes({
          redis: this.redis,
          ready: this.readyQueue,
          payloads: this.userOpHashMap,
          deployments: this.deploymentHashMap,
          authorizations: this.eip7702AuthHashMap,
          count,
          laneFor: ${typed ? '(userOp: UserOperation)' : '(userOp)'} => this.getSenderNonceQueue(userOp),
          decode: deserialize,
        });
      }
      ` +
      source.slice(popEnd)
    ).replace(expiry, 'pipeline.persist(senderNonceQueue)')
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [path, hash] of [
    [
      '/app/src/executor/executor.ts',
      'f1c73c9aa53690575261c33ae5d52e60523d66d118be34be255d2b7face79a35',
    ],
    [
      '/app/src/esm/executor/executor.js',
      '5fa524faf309aed2e56761eab307c8acc11919485a94033a126c70fb3ba1289d',
    ],
  ])
    await writeFile(
      path,
      patchSharedFundingBroadcast(await readFile(path, 'utf8'), hash),
    );
  for (const [path, hash, leaseHash] of [
    [
      '/app/src/executor/executorManager.ts',
      '844f0ee38b42dbc42c7e8700b2b74093a0c89cc0a487bd2db3d97f1df901e88c',
      'f3e71cc40834eade712d7d1740eabb12b1223eb8cc0d00cb65e858c2fcd7e8f9',
    ],
    [
      '/app/src/esm/executor/executorManager.js',
      'e10751e61fbed810445999e746dd7200e2c667b6e1f7694eb3e9a4aeceda652d',
      'b5455de24153974138244033804dd1e5e533d91fc277ee643e812a12c91ce0f4',
    ],
  ]) {
    await writeFile(
      path,
      patchBundlerFundingLease(
        patchBundlerScheduling(await readFile(path, 'utf8'), hash),
        leaseHash,
      ),
    );
  }
  for (const [path, hash] of [
    [
      '/app/src/store/outstanding/redis.ts',
      'f8f6352b460689e0d3904f712a37bde2dbda27e8627b25aa136443d450a98018',
    ],
    [
      '/app/src/esm/store/outstanding/redis.js',
      '2fd39b35adbf1e975b23998c3ce87ac46cee4b6ecaae42f66e04beecdc66dd6c',
    ],
  ]) {
    await writeFile(
      path,
      patchBundlerRedisNonceConflicts(await readFile(path, 'utf8'), hash),
    );
  }
  for (const [path, hash] of [
    [
      '/app/src/mempool/mempool.ts',
      '3bc6ad276346bec8325c409e254d3bc56816baaab6bdb287c35c94aef55c9e73',
    ],
    [
      '/app/src/esm/mempool/mempool.js',
      '5a4e05d3928b565c81962a2dae16d58754f0aeee1fe097eebf745199bd2a1efc',
    ],
  ]) {
    await writeFile(
      path,
      patchBundlerFunding(await readFile(path, 'utf8'), hash),
    );
  }
  for (const [path, hash] of [
    [
      '/app/src/executor/senderManager/createRedisSenderManager.ts',
      '4cbbf29cfef3e3958cb8ad17ce076f03755c8c9e264a088d1a5d940b8d092c0f',
    ],
    [
      '/app/src/esm/executor/senderManager/createRedisSenderManager.js',
      '1f64576e3b1b669a512c10d2198ca93aca077cb804d5a434b482200d5375988d',
    ],
  ]) {
    await writeFile(
      path,
      patchBundlerSenderAcquisition(await readFile(path, 'utf8'), hash),
    );
  }
  const restoration =
    /bundleManager\.trackBundle\(submittedBundle\);?\s*if \(senderManager\.lockWallet\) \{\s*senderManager\.lockWallet\(submittedBundle\.executor\);?\s*\}/;
  for (const [path, hash, needle, replacement] of [
    [
      '/app/src/store/processing/redis.ts',
      'cdef817809ed7e712cb3f0811cccdf39252897793dbe44b97653c2855f294049',
      '${sender}:${nonce}',
      '${sender}:${nonce.toString(16)}',
    ],
    [
      '/app/src/esm/store/processing/redis.js',
      '67708136f09a30c0c5b9f5237b66b384e8195054461c40c91e1ae52f5a24f154',
      '${sender}:${nonce}',
      '${sender}:${nonce.toString(16)}',
    ],
    [
      '/app/src/cli/shutDown.ts',
      '04fbe55555dd85e3772e0241274d9ed18ae9a54f24cc23e7ffb9209769cad485',
      restoration,
      'if (senderManager.lockWallet) await senderManager.lockWallet(submittedBundle.executor);\nbundleManager.trackBundle(submittedBundle)',
    ],
    [
      '/app/src/esm/cli/shutDown.js',
      '810b3fe7e2dde4dc069e55c485a44813aea33fe0a9d1413fd1b78941fb13d3c8',
      restoration,
      'if (senderManager.lockWallet) await senderManager.lockWallet(submittedBundle.executor);\nbundleManager.trackBundle(submittedBundle)',
    ],
  ]) {
    let source = patchBundlerRecoverySource(
      await readFile(path, 'utf8'),
      hash,
      needle,
      replacement,
    );
    if (needle === restoration) {
      const flush =
        /if \(config\.enableHorizontalScaling\) \{\s*await resubmitProcessingToOutstanding\(/;
      source = replaceOnce(
        source,
        flush,
        'if (config.enableHorizontalScaling) {\nif (!config.safeMode) return;\nawait resubmitProcessingToOutstanding(',
        'shutdown processing flush',
      );
      const close =
        /await restorationQueue\.close\(\);?\s*await client\.quit\(\);?\s*await subscriber\.quit\(\);?\s*\}\s*return done\(\)/;
      if (source.split(close).length !== 2)
        throw Error('Unexpected bundler restoration completion layout');
      source = source.replace(
        close,
        `restorationQueue.once("completed", () => {
          void (async () => {
            await restorationQueue.close();
            await client.quit();
            await subscriber.quit();
          })().catch(() => logger.warn("Private restoration listener cleanup unavailable"));
        });
      }
      return done()`,
      );
    }
    await writeFile(path, source);
  }
  for (const [path, hash] of [
    [
      '/app/src/store/createMempoolStore.ts',
      '7c4267613dc78911690c34c4ecd5818ea04b71f0b605160915efb33b36cda9bc',
    ],
    [
      '/app/src/esm/store/createMempoolStore.js',
      '27345dabd5ebf12501acb8651163c655e7914c2474fda7291a1e921aca0e78ef',
    ],
  ]) {
    const source = patchBundlerRecoverySource(
      await readFile(path, 'utf8'),
      hash,
      /await outstanding\.add\(userOpInfos\);?\s*\}\s*catch \(err\) \{/,
      '$&\nif (!config.safeMode) throw new PrivateQueueWriteError();',
    );
    await writeFile(
      path,
      'import { PrivateQueueWriteError } from "/app/bundler-recovery.mjs";\n' +
        source,
    );
  }
  const debugSelection =
    /const bundles = await rpcHandler\.mempool\.getBundles\(1\);?\s*const bundle = bundles\[0\];?\s*if \(bundles\.length === 0 \|\| bundle\.userOps\.length === 0\)/;
  for (const [path, hash] of [
    [
      '/app/src/rpc/methods/debug_bundler_sendBundleNow.ts',
      'cc72dbea7627d54dc35ed56c93ab55dbf57f631b1f220a8510613ba527bde1aa',
    ],
    [
      '/app/src/esm/rpc/methods/debug_bundler_sendBundleNow.js',
      '98a827e11aaa25b8cc00b432ac8328f800c4f964aaa0ef20d1c7c3a5383e0b86',
    ],
  ]) {
    const source = patchBundlerRecoverySource(
      await readFile(path, 'utf8'),
      hash,
      debugSelection,
      'const selected = await rpcHandler.executorManager.selectPrivateBundle();\nif (!selected || selected.bundle.userOps.length === 0)',
    );
    const send = 'sendBundleToExecutor(bundle)';
    if (source.split(send).length !== 2)
      throw Error('Unexpected bundler debug dispatch layout');
    await writeFile(
      path,
      source.replace(
        send,
        'sendBundleToExecutor(selected.bundle, selected.executor)',
      ),
    );
  }
  for (const [path, hash] of [
    [
      '/app/src/executor/bundleManager.ts',
      '315e8828ec3ce5da773f85d108e5199eb5ff78bf027a119275724f3b270d9fab',
    ],
    [
      '/app/src/esm/executor/bundleManager.js',
      'f3de10873f7a45129e72c75acba6764558636b299859bc8f41cdba0153f13f21',
    ],
  ]) {
    await writeFile(
      path,
      patchBundlerReceiptCleanup(await readFile(path, 'utf8'), hash),
    );
  }
}
