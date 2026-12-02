const waiting = new WeakMap();
const bundleNonces = new WeakMap();
const deferredNonces = new WeakMap();
const staleNonces = new WeakSet();
const address = /^0x[0-9a-fA-F]{40}$/;
const maximum = 1n << 128n;

/** EntryPoint v0.7 reserves every operation's maximum prefund before executing a bundle. */
export function requiredPaymasterPrefund(operation) {
  const gas = [
    operation.callGasLimit,
    operation.verificationGasLimit,
    operation.preVerificationGas,
    operation.paymasterVerificationGasLimit,
    operation.paymasterPostOpGasLimit,
  ];
  if (
    !address.test(operation.paymaster ?? '') ||
    [...gas, operation.maxFeePerGas].some(
      (value) => typeof value !== 'bigint' || value < 0n || value >= maximum,
    )
  )
    throw Error('Invalid private paymaster operation');
  const required =
    gas.reduce((sum, value) => sum + value, 0n) * operation.maxFeePerGas;
  if (required <= 0n || required >= 1n << 256n)
    throw Error('Invalid private paymaster prefund');
  return required;
}

/** Reserve within one bundle, deferring unavailable funding or nonce evidence without changing the operation. */
export async function reservePaymasterPrefund({
  scope,
  entryPoint,
  userOp,
  balances,
  readBalance,
  readNonce,
}) {
  const required = requiredPaymasterPrefund(userOp);
  if (!address.test(entryPoint)) throw Error('Invalid private EntryPoint');
  const paymaster = userOp.paymaster.toLowerCase();
  let nonces, deferred, lane, nonceKey;
  if (readNonce) {
    if (
      !address.test(userOp.sender ?? '') ||
      typeof userOp.nonce !== 'bigint' ||
      userOp.nonce < 0n ||
      userOp.nonce >= 1n << 256n
    )
      throw Error('Invalid private nonce');
    lane =
      entryPoint.toLowerCase() +
      ':' +
      userOp.sender.toLowerCase() +
      ':' +
      (userOp.nonce >> 64n);
    nonceKey = lane + ':' + userOp.nonce;
    nonces = bundleNonces.get(balances) ?? new Map();
    bundleNonces.set(balances, nonces);
    deferred = deferredNonces.get(scope) ?? new Map();
    deferredNonces.set(scope, deferred);
    if (!nonces.has(lane) && (deferred.get(nonceKey) ?? 0) > Date.now())
      return false;
  }
  let checks = waiting.get(scope);
  if (!checks) {
    checks = new Map();
    waiting.set(scope, checks);
  }
  const key = entryPoint.toLowerCase() + ':' + paymaster;
  if (balances[paymaster] === undefined) {
    const previous = checks.get(key);
    // Negative evidence can delay a retry but can never authorize a smaller operation.
    if (
      previous &&
      previous.expiresAt > Date.now() &&
      previous.required <= required
    )
      return false;
    let balance;
    try {
      balance = await readBalance(paymaster);
      if (typeof balance !== 'bigint' || balance < 0n || balance >= 1n << 256n)
        throw Error('Invalid private funding balance');
    } catch {
      if (checks.size >= 128) checks.delete(checks.keys().next().value);
      checks.set(key, { required: 0n, expiresAt: Date.now() + 2000 });
      return false;
    }
    balances[paymaster] = balance;
    if (balance < required) {
      if (checks.size >= 128) checks.delete(checks.keys().next().value);
      checks.set(key, { required, expiresAt: Date.now() + 2000 });
      return false;
    }
    checks.delete(key);
  }
  if (balances[paymaster] < required) return false;
  balances[paymaster] -= required;
  if (!readNonce) return true;
  let selected = false;
  try {
    const expected = nonces.get(lane) ?? (await readNonce());
    if (
      typeof expected !== 'bigint' ||
      expected < 0n ||
      expected >= 1n << 256n ||
      expected >> 64n !== userOp.nonce >> 64n
    )
      throw Error('Invalid private nonce read');
    nonces.set(lane, expected);
    if (userOp.nonce < expected) staleNonces.add(userOp);
    if (userOp.nonce === expected) {
      nonces.set(lane, expected + 1n);
      deferred.delete(nonceKey);
      selected = true;
      return true;
    }
  } catch {
    // Unavailable nonce evidence leaves the exact operation queued.
  } finally {
    if (!selected) balances[paymaster] += required;
  }
  if (deferred.size >= 128) deferred.delete(deferred.keys().next().value);
  deferred.set(nonceKey, Date.now() + 2000);
  return false;
}

/** A current EntryPoint counter can retire a stale pool member without releasing provider obligations. */
export function privateOperationStale(operation) {
  return staleNonces.has(operation);
}

/** Pool removal after signed expiry does not replace the provider's finalized absence proof. */
export function privateOperationExpired(operation) {
  if (
    typeof operation.signature !== 'string' ||
    !/^0x[0-9a-fA-F]{154}$/.test(operation.signature)
  )
    throw Error('Invalid private Safe signature');
  const until = BigInt('0x' + operation.signature.slice(14, 26));
  return until !== 0n && until <= BigInt(Math.floor(Date.now() / 1000));
}

/** Recognize the pinned simulator's EntryPoint v0.7 funding rejection. */
export function isPrivatePaymasterFundingRejection({ userOp, reason }) {
  return (
    /^FailedOp\(\d+, AA31 paymaster deposit too low\)$/.test(reason) &&
    address.test(userOp.paymaster ?? '') &&
    !privateOperationExpired(userOp)
  );
}

/** Retry only a pre-broadcast read; successful reads are never repeated. */
export async function readBundleParameter(
  read,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt === 3) throw error;
      await wait(1000 * 2 ** attempt);
    }
  }
}
/** Keep the selected slots for each sender and nonce key, in execution order. */
export function orderBundleNonces(userOps) {
  const lanes = new Map();
  const keys = userOps.map((info) => {
    const { userOp } = info;
    const key = userOp.sender.toLowerCase() + ':' + (userOp.nonce >> 64n);
    const lane = lanes.get(key) ?? [];
    lane.push(info);
    lanes.set(key, lane);
    return key;
  });
  for (const lane of lanes.values())
    lane.sort((a, b) =>
      a.userOp.nonce > b.userOp.nonce
        ? -1
        : a.userOp.nonce < b.userOp.nonce
          ? 1
          : 0,
    );
  return keys.map((key) => lanes.get(key).pop());
}
