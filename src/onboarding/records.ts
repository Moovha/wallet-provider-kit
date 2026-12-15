import type { AccessGrant, ProviderState } from './types.js';

export function revokeGrant(
  state: ProviderState,
  grant: AccessGrant,
  reason: string,
) {
  if (grant.state === 'revoked') return;
  grant.state = 'revoked';
  appendAudit(state, {
    at: Date.now(),
    event: 'grant_authority_revoked',
    resource: grant.id,
    revision: grant.revision,
    reason,
  });
}

export type CollectionName = Exclude<keyof ProviderState, 'format' | 'audit'>;
export type CollectionRow<C extends CollectionName> =
  NonNullable<ProviderState[C]> extends Record<string, infer V> ? V : never;
export interface BatchLaneWork {
  entries: CollectionRow<'userOperationBatches'>[];
  lastSender?: string;
}
export interface StateAccess {
  get(collection: CollectionName, id: string): unknown;
  set(collection: CollectionName, id: string, value: unknown): void;
  remove(collection: CollectionName, id: string): void;
  select(
    collection: CollectionName,
    field: string,
    value: string,
  ): [string, unknown][];
  page(
    collection: CollectionName,
    after: string | undefined,
    limit: number,
    field?: string,
    value?: string,
  ): string[];
  count(collection: CollectionName, field: string, value: string): number;
  maximumBatchSequence(sender: string): number;
  batchLaneWork(
    configurations: readonly string[],
    afterSender: string | undefined,
    limit: number,
  ): BatchLaneWork;
  append(event: ProviderState['audit'][number]): void;
}
const access = new WeakMap<ProviderState, StateAccess>();
export function registerStateAccess(
  state: ProviderState,
  implementation: StateAccess,
) {
  access.set(state, implementation);
}
export function getRecord<C extends CollectionName>(
  state: ProviderState,
  collection: C,
  id: string,
): CollectionRow<C> {
  const adapter = access.get(state);
  return (
    adapter
      ? adapter.get(collection, id)
      : (state[collection] as Record<string, unknown> | undefined)?.[id]
  ) as CollectionRow<C>;
}
export function putRecord<C extends CollectionName>(
  state: ProviderState,
  collection: C,
  id: string,
  value: CollectionRow<C>,
): CollectionRow<C> {
  const adapter = access.get(state);
  if (adapter) adapter.set(collection, id, value);
  else
    ((state[collection] ??= {} as never) as Record<string, unknown>)[id] =
      value;
  return value;
}
export function removeRecord(
  state: ProviderState,
  collection: CollectionName,
  id: string,
): void {
  const adapter = access.get(state);
  if (adapter) adapter.remove(collection, id);
  else delete (state[collection] as Record<string, unknown> | undefined)?.[id];
}
/** Index keys select candidates only. Callers must still verify current records and authority. */
export function recordValues(record: unknown, field: string): string[] {
  if (!record || typeof record !== 'object') return [];
  const row = record as {
    metadata?: { sender?: string; id?: string };
    sequence?: number;
    configurationHash?: string;
    input?: { account_id?: string };
    stage?: string;
    nonceReleased?: boolean;
    status?: string;
    intent?: { account?: { address?: string }; nonce?: string };
    plan?: { review?: { swapper?: string; nonce?: string } };
    userOwner?: string;
    owner?: string;
    linkedOwners?: string[];
    sharing?: { subjectOwner?: string };
    members?: Record<string, unknown>;
    caller?: { issuer?: string; subject?: string; clientId?: string };
    request?: { namespace?: string; provider?: string; resourceKey?: string };
  };
  let value: unknown;
  if (field === '$batchSender') value = row.metadata?.sender?.toLowerCase();
  else if (field === '$pendingBatch')
    value = ['included', 'complete', 'expired', 'failed'].includes(
      row.stage ?? '',
    )
      ? 'no'
      : 'yes';
  else if (field === '$batchReplay')
    value = JSON.stringify([
      row.metadata?.sender?.toLowerCase(),
      row.metadata?.id,
    ]);
  else if (field === '$pendingBatchSender')
    value = !['included', 'complete', 'expired', 'failed'].includes(
      row.stage ?? '',
    )
      ? row.metadata?.sender?.toLowerCase()
      : undefined;
  else if (field === '$activeBatchConfiguration')
    value = !['complete', 'expired', 'failed'].includes(row.stage ?? '')
      ? row.configurationHash
      : undefined;
  else if (field === '$settlementBatchAccount')
    value = ['included', 'expired'].includes(row.stage ?? '')
      ? row.input?.account_id
      : undefined;
  else if (
    field === '$pendingBatchLane' ||
    field === '$pendingBatchOrder' ||
    field === '$includedBatchOrder'
  ) {
    const pending = !['included', 'complete', 'expired', 'failed'].includes(
      row.stage ?? '',
    );
    if (
      typeof row.configurationHash === 'string' &&
      typeof row.metadata?.sender === 'string' &&
      (field === '$includedBatchOrder' ? row.stage === 'included' : pending)
    ) {
      const lane =
        row.configurationHash + ':' + row.metadata.sender.toLowerCase();
      value =
        field === '$pendingBatchLane'
          ? lane
          : Number.isSafeInteger(row.sequence) && row.sequence! >= 0
            ? lane + ':' + String(row.sequence).padStart(16, '0')
            : undefined;
    }
  } else if (field === '$batchSequence')
    value =
      Number.isSafeInteger(row.sequence) &&
      row.sequence! >= 0 &&
      typeof row.metadata?.sender === 'string'
        ? row.metadata.sender.toLowerCase() +
          ':' +
          String(row.sequence).padStart(16, '0')
        : undefined;
  else if (field === '$actionNonce')
    value =
      row.nonceReleased === true && row.status === 'denied'
        ? undefined
        : JSON.stringify([
            row.intent?.account?.address?.toLowerCase(),
            row.intent?.nonce,
          ]);
  else if (field === '$orderNonce')
    value = JSON.stringify([
      row.plan?.review?.swapper?.toLowerCase(),
      row.plan?.review?.nonce,
    ]);
  else if (field === '$person')
    value = row.userOwner ?? row.sharing?.subjectOwner ?? row.owner;
  else if (field === '$walletOwner')
    value = [row.owner, ...(row.linkedOwners ?? [])];
  else if (field === '$walletPerson')
    value = [
      row.owner,
      ...(row.linkedOwners ?? []),
      ...Object.keys(row.members ?? {}),
    ];
  else if (field === '$caller')
    value = JSON.stringify([
      row.caller?.issuer,
      row.caller?.subject,
      row.caller?.clientId,
    ]);
  else if (field === '$resource')
    value = JSON.stringify([
      row.request?.namespace,
      row.request?.provider,
      row.request?.resourceKey,
    ]);
  else
    value = field
      .split('.')
      .reduce<unknown>(
        (v, part) =>
          v && typeof v === 'object'
            ? (v as Record<string, unknown>)[part]
            : undefined,
        record,
      );
  return (Array.isArray(value) ? value : [value]).filter(
    (v): v is string => typeof v === 'string',
  );
}
export function matchingEntries<C extends CollectionName>(
  state: ProviderState,
  collection: C,
  field: string,
  value: string,
): [string, CollectionRow<C>][] {
  const adapter = access.get(state);
  return (
    adapter
      ? adapter.select(collection, field, value)
      : Object.entries(state[collection] ?? {}).filter(([, row]) =>
          recordValues(row, field).includes(value),
        )
  ) as [string, CollectionRow<C>][];
}
export function matchingRecords<C extends CollectionName>(
  state: ProviderState,
  collection: C,
  field: string,
  value: string,
): CollectionRow<C>[] {
  return matchingEntries(state, collection, field, value).map(([, row]) => row);
}
export function recordPage(
  state: ProviderState,
  collection: CollectionName,
  after: string | undefined,
  limit: number,
  field?: string,
  value?: string,
): string[] {
  const adapter = access.get(state);
  if (adapter) return adapter.page(collection, after, limit, field, value);
  return Object.keys(state[collection] ?? {})
    .sort()
    .filter(
      (id) =>
        (!after || id > after) &&
        (!field ||
          recordValues(getRecord(state, collection, id), field).includes(
            value!,
          )),
    )
    .slice(0, limit);
}
export function appendAudit(
  state: ProviderState,
  event: ProviderState['audit'][number],
) {
  const adapter = access.get(state);
  if (adapter) adapter.append(event);
  else state.audit.push(event);
}

export function recordCount(
  state: ProviderState,
  collection: CollectionName,
  field: string,
  value: string,
): number {
  const adapter = access.get(state);
  return adapter
    ? adapter.count(collection, field, value)
    : matchingRecords(state, collection, field, value).length;
}

/** Latest retained lane sequence; SQLite seeks the tail rather than loading the lane's history. */
export function maximumBatchSequence(
  state: ProviderState,
  sender: string,
): number {
  const adapter = access.get(state);
  if (adapter) return adapter.maximumBatchSequence(sender);
  return matchingRecords(
    state,
    'userOperationBatches',
    '$batchSender',
    sender,
  ).reduce((maximum, entry) => Math.max(maximum, entry.sequence), 0);
}

/** Select only lane heads and their nearest included predecessor. Authority is rechecked before effects. */
export function selectBatchLaneWork(
  entries: CollectionRow<'userOperationBatches'>[],
  afterSender: string | undefined,
  limit: number,
): BatchLaneWork {
  const groups = new Map<string, typeof entries>();
  for (const entry of entries) {
    const sender = entry.metadata.sender.toLowerCase();
    if (afterSender && sender <= afterSender) continue;
    const group = groups.get(sender) ?? [];
    group.push(entry);
    groups.set(sender, group);
  }
  const selected: typeof entries = [];
  let lastSender: string | undefined;
  for (const sender of [...groups.keys()].sort()) {
    const group = groups
      .get(sender)!
      .sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id));
    const head = group.find(
      (entry) =>
        !['included', 'complete', 'expired', 'failed'].includes(entry.stage),
    );
    if (!head) continue;
    if (selected.filter((entry) => entry.stage !== 'included').length >= limit)
      break;
    const predecessor = group
      .filter(
        (entry) => entry.stage === 'included' && entry.sequence < head.sequence,
      )
      .at(-1);
    if (predecessor) selected.push(predecessor);
    selected.push(head);
    lastSender = sender;
  }
  return { entries: selected, ...(lastSender ? { lastSender } : {}) };
}
export function batchLaneWork(
  state: ProviderState,
  configurations: readonly string[],
  afterSender: string | undefined,
  limit: number,
): BatchLaneWork {
  const adapter = access.get(state);
  if (adapter) return adapter.batchLaneWork(configurations, afterSender, limit);
  const entries = Object.values(state.userOperationBatches ?? {}).filter(
    (entry) => configurations.includes(entry.configurationHash),
  );
  return selectBatchLaneWork(entries, afterSender, limit);
}
