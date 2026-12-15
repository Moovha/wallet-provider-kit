// Copyright 2026 Moovha and contributors. Distributed under GPL-3.0.
import { randomUUID } from 'node:crypto';
import { requiredPaymasterPrefund } from './bundler-funding.mjs';

const address = /^0x[0-9a-f]{40}$/;
const hash = /^0x[0-9a-f]{64}$/;
const fieldPattern = /^(0x[0-9a-f]{40}):(\d{1,16})$/;
const depositPattern = /^0x[0-9a-f]{40}:0x[0-9a-f]{40}$/;
const maximum = 1n << 256n;
const revision = '@revision';
const executorSet = '@executors';

function quantity(value) {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(value))
    throw Error('Invalid private funding evidence');
  return BigInt(value);
}

function blockReference(block) {
  if (!hash.test(block?.hash ?? ''))
    throw Error('Invalid private funding block');
  return { blockHash: block.hash, requireCanonical: true };
}

function snapshot(flat) {
  if (!Array.isArray(flat) || flat.length % 2)
    throw Error('Invalid private funding reservations');
  const fields = new Map();
  let version;
  for (let i = 0; i < flat.length; i += 2) {
    const field = flat[i],
      value = flat[i + 1];
    if (field === revision) {
      version = value;
      continue;
    }
    if (field === executorSet) continue;
    const identity = fieldPattern.exec(field);
    if (!identity) throw Error('Invalid private funding reservation');
    const costs = new Map();
    for (const [deposit, amount] of Object.entries(JSON.parse(value))) {
      if (
        !depositPattern.test(deposit) ||
        typeof amount !== 'string' ||
        !/^[1-9][0-9]{0,77}$/.test(amount)
      )
        throw Error('Invalid private funding reservation');
      const wei = BigInt(amount);
      if (wei >= maximum) throw Error('Invalid private funding reservation');
      costs.set(deposit, wei);
    }
    fields.set(field, {
      wallet: identity[1],
      nonce: BigInt(identity[2]),
      costs,
    });
  }
  if (typeof version !== 'string') throw Error('Private funding unavailable');
  return { version, fields };
}

const commitReservation = `
if redis.call("GET", KEYS[2]) ~= ARGV[1] then return 0 end
if redis.call("HGET", KEYS[1], "@revision") ~= ARGV[2] then return 0 end
local expired = cjson.decode(ARGV[6])
for _, field in ipairs(expired) do redis.call("HDEL", KEYS[1], field) end
redis.call("HSET", KEYS[1], "@revision", ARGV[3], ARGV[4], ARGV[5])
return 1
`;

const establishExecutors = `
local current = redis.call("HGET", KEYS[1], "@executors")
if current then return current == ARGV[1] and 1 or 0 end
local revision = redis.call("HGET", KEYS[1], "@revision")
if (revision or "") ~= ARGV[2] then return 0 end
if not revision then redis.call("HSET", KEYS[1], "@revision", ARGV[3]) end
redis.call("HSET", KEYS[1], "@executors", ARGV[1])
return 1
`;

async function readNonces(request, wallets, block) {
  const reference = blockReference(block);
  return new Map(
    await Promise.all(
      [...wallets].map(async (wallet) => [
        wallet,
        quantity(await request('eth_getTransactionCount', [wallet, reference])),
      ]),
    ),
  );
}

async function checkExecutorSet(redis, key, executors, request, checkQueue) {
  const wallets = executors.map((wallet) => wallet.toLowerCase()).sort();
  if (
    wallets.length === 0 ||
    new Set(wallets).size !== wallets.length ||
    wallets.some((wallet) => !address.test(wallet))
  )
    throw Error('Invalid private executor set');
  const manifest = JSON.stringify(wallets);
  const [current, previous] = await redis.call(
    'HMGET',
    key,
    executorSet,
    revision,
  );
  if (current !== null) {
    if (current !== manifest || typeof previous !== 'string')
      throw Error('Private executor set mismatch');
    return true;
  }
  if (wallets.length === 1) {
    if (previous !== null) throw Error('Private executor set mismatch');
    return false;
  }
  await checkQueue(previous === null);
  if (previous === null) {
    const [head, finalized] = await Promise.all([
      request('eth_getBlockByNumber', ['latest', false]),
      request('eth_getBlockByNumber', ['finalized', false]),
    ]);
    if (quantity(finalized?.number) > quantity(head?.number))
      throw Error('Private executor recovery unavailable');
    const [latestNonces, finalizedNonces, pendingNonces] = await Promise.all([
      readNonces(request, wallets, head),
      readNonces(request, wallets, finalized),
      Promise.all(
        wallets.map((wallet) =>
          request('eth_getTransactionCount', [wallet, 'pending']).then(
            quantity,
          ),
        ),
      ),
    ]);
    const currentHead = await request('eth_getBlockByNumber', [
      head.number,
      false,
    ]);
    if (
      currentHead?.hash !== head.hash ||
      wallets.some(
        (wallet, index) =>
          latestNonces.get(wallet) !== finalizedNonces.get(wallet) ||
          latestNonces.get(wallet) !== pendingNonces[index],
      )
    )
      throw Error('Private executor recovery unavailable');
  } else {
    const { fields } = snapshot(await redis.call('HGETALL', key));
    if ([...fields.values()].some(({ wallet }) => !wallets.includes(wallet)))
      throw Error('Private executor set mismatch');
  }
  if (
    (await redis.call(
      'EVAL',
      establishExecutors,
      1,
      key,
      manifest,
      previous ?? '',
      randomUUID(),
    )) !== 1
  )
    throw Error('Private executor set unavailable');
  return true;
}

/** Persist possible broadcasts by executor nonce. Inclusion covers a hold only on the sampled branch. */
export async function openSharedBundleFunding({
  redis,
  prefix,
  executors,
  request,
  checkQueue,
}) {
  const key = prefix + ':shared-bundle-funding-v1';
  if (!(await checkExecutorSet(redis, key, executors, request, checkQueue)))
    return undefined;
  let nextPrune = 0;

  return async function reserve({
    lockKey,
    token,
    wallet,
    nonce,
    entryPoint,
    maximumExecutorCost,
    operations,
  }) {
    wallet = wallet.toLowerCase();
    entryPoint = entryPoint.toLowerCase();
    if (
      !address.test(wallet) ||
      !address.test(entryPoint) ||
      !Number.isSafeInteger(nonce) ||
      nonce < 0 ||
      typeof maximumExecutorCost !== 'bigint' ||
      maximumExecutorCost <= 0n ||
      maximumExecutorCost >= maximum ||
      !operations.length
    )
      throw Error('Invalid private funding request');
    const requested = new Map();
    for (const operation of operations) {
      const required = requiredPaymasterPrefund(operation);
      const deposit = entryPoint + ':' + operation.paymaster.toLowerCase();
      const total = (requested.get(deposit) ?? 0n) + required;
      if (total >= maximum) throw Error('Invalid private funding total');
      requested.set(deposit, total);
    }
    const field = wallet + ':' + nonce;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { version, fields } = snapshot(await redis.call('HGETALL', key));
      const costs = new Map(fields.get(field)?.costs);
      for (const [deposit, amount] of requested)
        if ((costs.get(deposit) ?? 0n) < amount) costs.set(deposit, amount);
      const wallets = new Set([wallet]);
      for (const item of fields.values()) wallets.add(item.wallet);
      const head = await request('eth_getBlockByNumber', ['latest', false]);
      const reference = blockReference(head);
      const headNumber = quantity(head.number);
      const [nonces, balances, executorBalance] = await Promise.all([
        readNonces(request, wallets, head),
        Promise.all(
          [...costs.keys()].map(async (deposit) => {
            const [to, paymaster] = deposit.split(':');
            const data = '0x70a08231' + paymaster.slice(2).padStart(64, '0');
            return [
              deposit,
              quantity(await request('eth_call', [{ to, data }, reference])),
            ];
          }),
        ),
        request('eth_getBalance', [wallet, reference]).then(quantity),
      ]);
      if (
        executorBalance < maximumExecutorCost ||
        nonces.get(wallet) !== BigInt(nonce)
      )
        return false;
      const deposits = new Map(balances);
      for (const [other, reservation] of fields) {
        if (
          other === field ||
          nonces.get(reservation.wallet) > reservation.nonce
        )
          continue;
        for (const [deposit, amount] of reservation.costs)
          if (deposits.has(deposit))
            deposits.set(deposit, deposits.get(deposit) - amount);
      }
      for (const [deposit, amount] of costs)
        if (deposits.get(deposit) < amount) return false;

      let pruned = [];
      if (fields.size && Date.now() >= nextPrune) {
        nextPrune = Date.now() + 30000;
        try {
          const finalized = await request('eth_getBlockByNumber', [
            'finalized',
            false,
          ]);
          if (quantity(finalized.number) <= headNumber) {
            const settled = await readNonces(request, wallets, finalized);
            pruned = [...fields]
              .filter(
                ([id, item]) =>
                  id !== field &&
                  settled.get(item.wallet) > item.nonce &&
                  nonces.get(item.wallet) > item.nonce,
              )
              .map(([id]) => id);
          }
        } catch {
          // Retain the reservations when finalized evidence is unavailable.
        }
      }

      const current = await request('eth_getBlockByNumber', [
        head.number,
        false,
      ]);
      if (current?.hash !== reference.blockHash) continue;
      const payload = JSON.stringify(
        Object.fromEntries(
          [...costs].map(([deposit, amount]) => [deposit, amount.toString()]),
        ),
      );
      if (
        (await redis.call(
          'EVAL',
          commitReservation,
          2,
          key,
          lockKey,
          token,
          version,
          randomUUID(),
          field,
          payload,
          JSON.stringify(pruned),
        )) === 1
      )
        return true;
    }
    return false;
  };
}
