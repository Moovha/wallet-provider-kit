// Copyright 2026 Moovha and contributors. Distributed under GPL-3.0.
// Claim each selected lane's lowest outstanding nonce in one Redis operation.
import { executorClaim } from './bundler-recovery.mjs';
const claimPrefixes = `
local selected = {}
local durable = ARGV[#ARGV] ~= ""
local base = string.gsub(KEYS[1], ":outstanding:ready%-queue$", "")
local processing = base .. ":processing:userOps"
local data
if durable then
  if redis.call("GET", KEYS[#KEYS]) ~= ARGV[#ARGV] then return redis.error_reply("Private executor lease unavailable") end
  data = cjson.decode(redis.call("HGET", KEYS[#KEYS - 1], "data"))
end
for i = 5, #KEYS - 2 do
  local lane = KEYS[i]
  redis.call("PERSIST", lane)
  local first = redis.call("ZRANGE", lane, 0, 0, "WITHSCORES")
  if #first > 0 then
    local peers = redis.call("ZRANGEBYSCORE", lane, first[2], first[2])
    local chosenHash, chosenPayload, chosenNonce
    for _, hash in ipairs(peers) do
      local payload = redis.call("HGET", KEYS[2], hash)
      if payload then
        local nonce = cjson.decode(payload).userOp.nonce
        if not chosenNonce or #nonce < #chosenNonce or
          (#nonce == #chosenNonce and nonce < chosenNonce) then
          chosenHash, chosenPayload, chosenNonce = hash, payload, nonce
        end
      else
        redis.call("ZREM", lane, hash)
      end
    end
    if chosenHash and (not durable or redis.call("SISMEMBER", processing, chosenHash) == 0)
      and redis.call("ZREM", KEYS[1], chosenHash) == 1 then
      if durable then
        data.claims[chosenHash] = { entryPoint = ARGV[#ARGV - 1], payload = chosenPayload, fenced = true }
        local info = cjson.decode(chosenPayload)
        local op = info.userOp
        local nonce = string.gsub(string.sub(chosenNonce, 3), "^0+", "")
        if nonce == "" then nonce = "0" end
        redis.call("SADD", processing, chosenHash)
        redis.call("SADD", base .. ":processing:senderNonce", op.sender .. ":" .. nonce)
        if type(op.factory) == "string" or (type(op.initCode) == "string" and op.initCode ~= "0x") then
          redis.call("SADD", base .. ":processing:deployment", op.sender)
        end
        if op.eip7702Auth and op.eip7702Auth ~= cjson.null then
          redis.call("SADD", base .. ":processing:eip7702Auth", op.sender)
        end
      end
      redis.call("ZREM", lane, chosenHash)
      redis.call("HDEL", KEYS[2], chosenHash)
      for index = 3, 4 do
        if redis.call("HGET", KEYS[index], ARGV[i - 4]) == chosenHash then
          redis.call("HDEL", KEYS[index], ARGV[i - 4])
        end
      end
      table.insert(selected, chosenPayload)
    end
  end
end
if durable then redis.call("HSET", KEYS[#KEYS - 1], "data", cjson.encode(data)) end
return selected
`;

/** Rebuild legacy lane indexes once before claiming retained operations. */
async function retainIndexes(redis, ready, payloads, laneFor, decode) {
  const marker = ready + ':nonce-prefix-index-v1';
  if ((await redis.call('GET', marker)) === '1') return;
  let cursor = '0';
  do {
    const [next, values] = await redis.call(
      'HSCAN',
      payloads,
      cursor,
      'COUNT',
      100,
    );
    cursor = next;
    const lanes = new Map();
    for (let index = 0; index < values.length; index += 2) {
      const info = decode(values[index + 1]);
      const lane = laneFor(info.userOp);
      const members = lanes.get(lane) ?? [];
      members.push(
        Number(info.userOp.nonce & ((1n << 64n) - 1n)),
        values[index],
      );
      lanes.set(lane, members);
    }
    for (const [lane, members] of lanes) {
      await redis.call('ZADD', lane, ...members);
      await redis.call('PERSIST', lane);
    }
  } while (cursor !== '0');
  await redis.call('SET', marker, '1');
}

/** Keep the selected lane slots while claiming each lane's earliest outstanding nonces. */
export async function popNoncePrefixes({
  redis,
  ready,
  payloads,
  deployments,
  authorizations,
  count,
  laneFor,
  decode,
}) {
  if (!Number.isSafeInteger(count) || count < 1)
    throw Error('Invalid private queue selection size');
  await retainIndexes(redis, ready, payloads, laneFor, decode);
  const hashes = await redis.call('ZREVRANGE', ready, 0, count - 1);
  if (!hashes.length) return [];
  const stored = await redis.call('HMGET', payloads, ...hashes);
  const candidates = [];
  for (const [index, value] of stored.entries()) {
    if (value === null) {
      await redis.call('ZREM', ready, hashes[index]);
      continue;
    }
    const info = decode(value);
    const lane = laneFor(info.userOp);
    candidates.push({ lane, sender: info.userOp.sender });
  }
  if (!candidates.length) return [];
  const claim = executorClaim();
  const entryPoint = ready.split(':').at(-3);
  if (
    !claim.legacy &&
    (!claim.entrypoints.includes(entryPoint) ||
      ready !== claim.prefix + ':' + entryPoint + ':outstanding:ready-queue')
  )
    throw Error('Private executor claim scope mismatch');
  const selected = await redis.call(
    'EVAL',
    claimPrefixes,
    6 + candidates.length,
    ready,
    payloads,
    deployments,
    authorizations,
    ...candidates.map(({ lane }) => lane),
    claim.jobKey ?? ready,
    claim.lockKey ?? ready,
    ...candidates.map(({ sender }) => sender),
    entryPoint,
    claim.token ?? '',
  );
  return selected.map(decode);
}
