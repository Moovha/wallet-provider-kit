/** Repeatable operation mix shared by the load generator and RPC fault fixture. */
export function workloadFor(ordinal, seed) {
  const value = ordinal + seed;
  if (value % 211 === 17) return 'dropped';
  if (value % 53 === 9) return 'lost-reply';
  if (value % 97 === 11) return 'reorg';
  if (value % 31 === 7) return 'preflight-revert';
  if (value % 17 === 5) return 'revert';
  if (value % 13 === 3) return 'delayed';
  return ['simple', 'atomic', 'gas-heavy'][value % 3];
}

/** Route the same workload ordinal in the load generator and the receipt audit. */
export function walletIndexFor(ordinal, pattern, wallets) {
  if (pattern === 'same') return 0;
  if (pattern === 'many') return ordinal % wallets;
  if (ordinal % 10 < 7) return 0;
  return 1 + (ordinal % (wallets - 1));
}

/** Coalesce adjacent slots into a pair and a triple every twenty requests. */
export function requestsAtSlot(slot, requestCount) {
  const position = slot % 20;
  if (position === 2 || position === 16 || position === 17) return 0;
  const size = position === 1 ? 2 : position === 15 ? 3 : 1;
  return Math.max(0, Math.min(size, requestCount - slot));
}

/** Space new wallets evenly within each minute of a repeating one-to-six wave. */
export function walletGrowthWave(seconds) {
  const offsets = [];
  for (let minute = 0; minute * 60 < seconds; minute++) {
    const position = minute % 10;
    const count = 1 + Math.min(position, 10 - position);
    for (let index = 1; index <= count; index++) {
      const offset = minute * 60 + (index * 60) / (count + 1);
      if (offset < seconds) offsets.push(offset);
    }
  }
  return offsets;
}

/** Choose a route independently of the fault attached to the operation. */
export function adapterRouteFor(ordinal, seed, enabled) {
  if (!enabled) return undefined;
  const value = ordinal + seed;
  const workload = workloadFor(ordinal, seed);
  if (workload === 'lost-reply') return Math.floor(value / 53) % 3;
  if (['simple', 'atomic', 'gas-heavy'].includes(workload) && value % 4 === 0)
    return Math.floor(value / 4) % 3;
  return undefined;
}

/** Only the continuously busy wallet receives the transfer workload. */
export function transferKindFor(ordinal, wallet, enabled) {
  if (!enabled || wallet !== 0) return undefined;
  return ordinal % 2 === 0 ? 'native-transfer' : 'erc20-transfer';
}

/** Build the same wallet request for paced traffic and newly provisioned Safes. */
export function walletRequestFor(ordinal, fixture, wallet) {
  const workload = workloadFor(ordinal, fixture.seed);
  const data = fixture.selector + (ordinal + 1).toString(16).padStart(64, '0');
  const call = { to: fixture.target, value: '0x2', data };
  const transfer = transferKindFor(ordinal, wallet, !!fixture.transfers);
  const route = adapterRouteFor(ordinal, fixture.seed, !!fixture.adapterCalls);
  const word = (value) => value.toString(16).padStart(64, '0');
  let calls;
  if (transfer === 'native-transfer')
    calls = [
      {
        to: fixture.transfers.recipient,
        value: '0x' + (ordinal + 1).toString(16),
        data: '0x',
      },
    ];
  else if (transfer === 'erc20-transfer')
    calls = [
      {
        to: fixture.transfers.token,
        value: '0x0',
        data:
          '0xa9059cbb' +
          fixture.transfers.recipient.slice(2).padStart(64, '0') +
          word(ordinal + 1),
      },
    ];
  else if (route !== undefined) {
    const quotedAt = Math.floor(Date.now() / 1000) - 2;
    calls = fixture.adapterCalls[route].map((entry) => ({
      ...entry,
      data: entry.data
        .replaceAll('0000' + 'ff'.repeat(30), word(ordinal + 1))
        .replace('abcdefabcdef'.padStart(64, '0'), word(quotedAt))
        .replace('fedcbafedcba'.padStart(64, '0'), word(quotedAt + 120)),
    }));
  } else calls = workload === 'atomic' ? [call, call] : [call];
  return {
    jsonrpc: '2.0',
    id: ordinal,
    method: 'wallet_sendCalls',
    params: [
      {
        id: `soak-${fixture.seed}-${ordinal}`,
        version: '2.0.0',
        atomicRequired: true,
        chainId: fixture.chainId,
        capabilities: { applicationAction: fixture.applicationAction },
        calls,
      },
    ],
  };
}
