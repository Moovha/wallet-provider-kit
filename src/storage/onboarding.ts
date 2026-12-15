import {
  registerStateAccess,
  recordValues,
  selectBatchLaneWork,
  type CollectionName,
} from '../onboarding/records.js';
import { RecordIndexes } from './record-index.js';
import { reportAuthorityChanges } from '../onboarding/authority-alerts.js';
import { sharedCollections, scopedCollection } from './network-scope.js';
export { scopedCollection } from './network-scope.js';
import { providerNetwork, type ProviderNetwork } from '../networks.js';
import type { OnboardingStore, ProviderState } from '../onboarding/types.js';
import type { StorageConnection } from './connection.js';
import type { SponsorshipAdmission } from '../sponsorship/admission.js';
import type { UserOperationBatch } from '../sponsorship/execution-types.js';
import {
  compactSettledEvidence,
  hasSettledEvidence,
  pruneSettledBatch,
  restoreSettledEvidence,
} from './settled-evidence.js';
import {
  decodeSponsorshipRecord,
  encodeSponsorshipRecord,
} from './sponsorship-record.js';

const collections = [
  'verifiedUsers',
  'management',
  'managementCommands',
  'supportedActions',
  'safeWalletAccounts',
  'safeWalletSetupJournals',
  'uniswapXOrders',
  'assetReservations',
  'assetBudgetBindings',
  'executionBindings',
  'sponsorships',
  'userOperationExecutions',
  'userOperationBatches',
  'deploymentBindings',
  'requests',
  'accounts',
  'grants',
  'idempotency',
  'budgets',
  'evidenceOwners',
  'attempts',
  'admissions',
  'sessions',
  'logins',
] as const;

function knownCollection(value: string) {
  if (collections.includes(value as (typeof collections)[number])) return true;
  const [network, collection, extra] = value.split(':');
  if (extra || sharedCollections.has(collection)) return false;
  try {
    providerNetwork(network as ProviderNetwork);
  } catch {
    return false;
  }
  return collections.includes(collection as (typeof collections)[number]);
}

/** Hydrate a row only when read; nested changes are compared before committing. */
function lazyJson(
  target: object,
  key: string,
  load: () => string,
  decode: (encoded: string) => unknown = JSON.parse,
) {
  let materialized = false;
  let value: unknown;
  let encoded: string | undefined;
  const original = () => (encoded ??= load());
  const get = () => {
    if (!materialized) {
      value = decode(original());
      materialized = true;
    }
    return value;
  };
  const set = (replacement: unknown) => {
    value = replacement;
    materialized = true;
  };
  Object.defineProperty(target, key, {
    get,
    set,
    enumerable: true,
    configurable: true,
  });
  return {
    original,
    untouched(current: object) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      return !materialized && descriptor?.get === get && descriptor.set === set;
    },
    encode(current: object) {
      return JSON.stringify(Reflect.get(current, key));
    },
  };
}

export function sqliteOnboardingStore(
  connection: StorageConnection,
  network?: ProviderNetwork,
  allNetworkAccounts = false,
  readOnly = false,
): OnboardingStore {
  const decodeRecord = (
    logical: CollectionName,
    physical: string,
    id: string,
    encoded: string,
  ) => {
    const restored = restoreSettledEvidence(connection, physical, id, encoded);
    return logical === 'sponsorships'
      ? decodeSponsorshipRecord(connection, restored)
      : JSON.parse(restored);
  };
  return {
    read: (operation) =>
      sqliteOnboardingStore(
        connection,
        network,
        allNetworkAccounts,
        true,
      ).transaction(operation),
    async transaction<T>(operation: (state: ProviderState) => T): Promise<T> {
      let detached!: T;
      const authorityEvents: ProviderState['audit'] = [];
      connection.transaction(() => {
        const indexes = new RecordIndexes(connection);
        const state = {
          format: 'moovha-onboarding-1',
          audit: [],
        } as unknown as ProviderState;
        const previous = new Set<string>();
        const encode = new Map<string, ReturnType<typeof lazyJson>>();
        const sources = new Map<string, string>();
        const present = indexes.collections;
        for (const collection of present)
          if (!knownCollection(collection)) throw new Error();
        const loaded = new Set<string>();
        const loaders = new Map<string, () => void>();
        const targets = new Map<string, () => Record<string, unknown>>();
        const readers = new Map<string, (id: string) => unknown>();
        const physicals = new Map<string, string[]>();
        const checkedIds = new Map<string, Set<string>>();
        for (const collection of collections) {
          const physicalCollections =
            allNetworkAccounts &&
            ['accounts', 'requests', 'grants'].includes(collection)
              ? [
                  collection,
                  ...present.filter((name) => name.endsWith(':' + collection)),
                ]
              : [scopedCollection(collection, network)];
          physicals.set(collection, physicalCollections);
          let value: Record<string, unknown> = Object.create(null);
          let enumerated = false,
            replaced = false;
          const checked = new Set<string>();
          checkedIds.set(collection, checked);
          const attach = (physical: string, id: string, original?: string) => {
            checked.add(id);
            const key = JSON.stringify([collection, id]);
            if (sources.has(key)) {
              if (sources.get(key) !== physical) throw new Error();
              return;
            }
            sources.set(key, physical);
            encode.set(
              key,
              lazyJson(
                value,
                id,
                () => {
                  if (original !== undefined) return original;
                  const record = connection.get(
                    'SELECT record FROM onboarding_records WHERE collection=? AND id=?',
                    physical,
                    id,
                  );
                  if (typeof record?.record !== 'string') throw new Error();
                  return record.record;
                },
                (encoded) => decodeRecord(collection, physical, id, encoded),
              ),
            );
            previous.add(key);
          };
          const load = () => {
            loaded.add(collection);
            if (enumerated) return;
            enumerated = true;
            for (const physical of physicalCollections)
              for (const id of indexes.ids(physical)) attach(physical, id);
          };
          const read = (id: string) => {
            loaded.add(collection);
            if (replaced) return value[id];
            if (!checked.has(id) && !enumerated) {
              checked.add(id);
              for (const physical of physicalCollections) {
                const row = connection.get(
                  'SELECT record FROM onboarding_records WHERE collection=? AND id=?',
                  physical,
                  id,
                );
                if (row) attach(physical, id, String(row.record));
              }
            }
            return value[id];
          };
          const get = () => {
            load();
            return value;
          };
          const set = (replacement: object) => {
            load();
            value = replacement as Record<string, unknown>;
            replaced = true;
          };
          Object.defineProperty(state, collection, {
            get,
            set,
            enumerable: true,
            configurable: true,
          });
          const current = () => {
            const descriptor = Object.getOwnPropertyDescriptor(
              state,
              collection,
            );
            if (descriptor?.get !== get || descriptor.set !== set) {
              load();
              replaced = true;
              return Reflect.get(state, collection) as Record<string, unknown>;
            }
            return value;
          };
          targets.set(collection, current);
          readers.set(collection, (id) => {
            const target = current();
            return replaced ? target[id] : read(id);
          });
          loaders.set(collection, () => {
            const descriptor = Object.getOwnPropertyDescriptor(
              state,
              collection,
            );
            if (descriptor?.get !== get || descriptor.set !== set) load();
          });
        }
        const pendingAudit: ProviderState['audit'] = [];
        let originalAudit: ReturnType<StorageConnection['all']> | undefined;
        let auditEncoders: ReturnType<typeof lazyJson>[] = [];
        let audit: ProviderState['audit'];
        const loadAudit = () => {
          if (!originalAudit) {
            originalAudit = connection.all(
              'SELECT sequence FROM onboarding_audit ORDER BY sequence',
            );
            audit = new Array(originalAudit.length);
            auditEncoders = originalAudit.map((row, index) =>
              lazyJson(audit, String(index), () => {
                const record = connection.get(
                  'SELECT record FROM onboarding_audit WHERE sequence=?',
                  String(row.sequence),
                );
                if (typeof record?.record !== 'string') throw new Error();
                return record.record;
              }),
            );
          }
          if (pendingAudit.length) audit.push(...pendingAudit.splice(0));
          return audit;
        };
        const replaceAudit = (replacement: ProviderState['audit']) => {
          loadAudit();
          audit = replacement;
        };
        Object.defineProperty(state, 'audit', {
          get: loadAudit,
          set: replaceAudit,
          enumerable: true,
          configurable: true,
        });
        const read = (collection: CollectionName, id: string) =>
          readers.get(collection)!(id);
        const matches = (
          collection: CollectionName,
          field: string,
          key: string,
        ) => {
          const target = targets.get(collection)!();
          const ids = new Set<string>(Object.keys(target));
          for (const physical of physicals.get(collection)!)
            for (const id of indexes.ids(physical, field, key)) ids.add(id);
          return [...ids]
            .sort()
            .map((id) => [id, read(collection, id)] as [string, unknown])
            .filter(([, row]) => recordValues(row, field).includes(key));
        };
        registerStateAccess(state, {
          get: read,
          set(collection, id, value) {
            read(collection, id);
            targets.get(collection)!()[id] = value;
            loaded.add(collection);
          },
          remove(collection, id) {
            read(collection, id);
            delete targets.get(collection)!()[id];
          },
          select: matches,
          count(collection, field, key) {
            const physical = physicals.get(collection)!;
            if (physical.length !== 1)
              return matches(collection, field, key).length;
            const target = targets.get(collection)!();
            let count = indexes.count(physical[0], field, key);
            for (const id of new Set([
              ...Object.keys(target),
              ...checkedIds.get(collection)!,
            ])) {
              const before = indexes.has(physical[0], field, key, id);
              const after = recordValues(read(collection, id), field).includes(
                key,
              );
              count += Number(after) - Number(before);
            }
            return count;
          },
          page(collection, after, limit, field, key) {
            const target = targets.get(collection)!();
            const touched = [
              ...new Set([
                ...Object.keys(target),
                ...checkedIds.get(collection)!,
              ]),
            ];
            const ids = new Set(touched);
            for (const physical of physicals.get(collection)!) {
              for (const id of indexes.ids(
                physical,
                field,
                key,
                after,
                limit + touched.length,
              ))
                ids.add(id);
            }
            return [...ids]
              .sort()
              .filter(
                (id) =>
                  (!after || id > after) &&
                  read(collection, id) !== undefined &&
                  (!field ||
                    recordValues(read(collection, id), field).includes(key!)),
              )
              .slice(0, limit);
          },
          batchLaneWork(configurations, afterSender, limit) {
            const collection = 'userOperationBatches';
            // A caller that has edited this collection must include its uncommitted overlay.
            if (
              Object.keys(targets.get(collection)!()).length ||
              checkedIds.get(collection)!.size
            ) {
              const entries = Object.values(
                state.userOperationBatches ?? {},
              ).filter((entry) =>
                configurations.includes(entry.configurationHash),
              );
              return selectBatchLaneWork(entries, afterSender, limit);
            }
            const physical = physicals.get(collection)![0];
            const senders = new Set<string>();
            for (const configuration of configurations)
              for (const sender of indexes.pendingBatchLanes(
                physical,
                configuration,
                afterSender,
                limit,
              ))
                senders.add(sender);
            const entries: NonNullable<
              ProviderState['userOperationBatches']
            >[string][] = [];
            for (const sender of [...senders].sort().slice(0, limit)) {
              const heads = [];
              for (const configuration of configurations) {
                const id = indexes.batchLaneHead(
                  physical,
                  configuration,
                  sender,
                );
                if (id) {
                  const entry = read(collection, id) as NonNullable<
                    ProviderState['userOperationBatches']
                  >[string];
                  if (
                    entry &&
                    configurations.includes(entry.configurationHash) &&
                    entry.metadata.sender.toLowerCase() === sender &&
                    !['included', 'complete', 'expired', 'failed'].includes(
                      entry.stage,
                    )
                  )
                    heads.push(entry);
                }
              }
              if (!heads.length) continue;
              entries.push(...heads);
              const sequence = Math.min(
                ...heads.map((entry) => entry.sequence),
              );
              for (const configuration of configurations) {
                const id = indexes.batchLaneHead(
                  physical,
                  configuration,
                  sender,
                  sequence,
                );
                if (id)
                  entries.push(
                    read(collection, id) as NonNullable<
                      ProviderState['userOperationBatches']
                    >[string],
                  );
              }
            }
            return selectBatchLaneWork(entries, afterSender, limit);
          },
          maximumBatchSequence(sender) {
            const collection = 'userOperationBatches';
            const target = targets.get(collection)!();
            const touched = new Set([
              ...Object.keys(target),
              ...checkedIds.get(collection)!,
            ]);
            const candidates = new Set(touched);
            for (const physical of physicals.get(collection)!)
              for (const id of indexes.batchSequenceTail(
                physical,
                sender,
                touched.size + 1,
              ))
                candidates.add(id);
            let maximum = 0;
            for (const id of candidates) {
              const row = read(collection, id) as
                | NonNullable<ProviderState['userOperationBatches']>[string]
                | undefined;
              if (row?.metadata.sender.toLowerCase() === sender)
                maximum = Math.max(maximum, row.sequence);
            }
            return maximum;
          },
          append(event) {
            if (originalAudit) state.audit.push(event);
            else pendingAudit.push(structuredClone(event));
          },
        });
        const result = operation(state);
        if (result && typeof (result as { then?: unknown }).then === 'function')
          throw new Error();
        // Returned snapshots must be detached while original rows still exist.
        detached = structuredClone(result);
        if (
          Object.keys(state).some(
            (key) =>
              key !== 'format' &&
              key !== 'audit' &&
              !collections.includes(key as (typeof collections)[number]),
          ) ||
          state.format !== 'moovha-onboarding-1'
        )
          throw new Error();
        const auditDescriptor = Object.getOwnPropertyDescriptor(state, 'audit');
        if (
          auditDescriptor?.get !== loadAudit ||
          auditDescriptor.set !== replaceAudit
        )
          loadAudit();
        if (
          originalAudit &&
          (!Array.isArray(state.audit) ||
            state.audit.length < originalAudit.length ||
            auditEncoders.some((cell) => {
              if (cell.untouched(state.audit)) return false;
              const current = cell.encode(state.audit),
                original = cell.original();
              return (
                current !== original &&
                current !== JSON.stringify(JSON.parse(original))
              );
            }))
        )
          throw new Error();
        for (const collection of collections) {
          loaders.get(collection)!();
          if (!loaded.has(collection)) continue;
          const target = targets.get(collection)!();
          if (!target || typeof target !== 'object' || Array.isArray(target))
            throw new Error();
          for (const id of Object.keys(target)) {
            const key = JSON.stringify([collection, id]);
            const cell = encode.get(key);
            if (cell?.untouched(target)) {
              previous.delete(key);
              continue;
            }
            const encoded = JSON.stringify(target[id]);
            const original = cell?.original();
            const archived =
              original !== undefined && hasSettledEvidence(original);
            const physical =
              sources.get(key) ?? scopedCollection(collection, network);
            if (
              original === undefined ||
              (original !== encoded &&
                (!(readOnly || archived || collection === 'sponsorships') ||
                  JSON.stringify(
                    decodeRecord(collection, physical, id, original),
                  ) !== encoded))
            ) {
              let stored =
                collection === 'sponsorships' && !readOnly
                  ? encodeSponsorshipRecord(
                      connection,
                      target[id] as SponsorshipAdmission,
                    )
                  : encoded;
              if (!readOnly && archived)
                stored = compactSettledEvidence(
                  connection,
                  physical,
                  id,
                  stored,
                );
              connection.run(
                'INSERT INTO onboarding_records(collection,id,record) VALUES(?,?,?) ON CONFLICT(collection,id) DO UPDATE SET record=excluded.record',
                physical,
                id,
                stored,
              );
              if (
                !readOnly &&
                collection === 'userOperationBatches' &&
                (target[id] as UserOperationBatch | undefined)?.stage ===
                  'complete'
              )
                pruneSettledBatch(connection, physical, id, stored);
            }
            previous.delete(key);
          }
        }
        for (const key of previous.keys()) {
          const [collection, id] = JSON.parse(key) as string[];
          connection.run(
            'DELETE FROM onboarding_records WHERE collection=? AND id=?',
            sources.get(key) ?? scopedCollection(collection, network),
            id,
          );
        }
        for (const event of originalAudit
          ? state.audit.slice(originalAudit.length)
          : pendingAudit) {
          connection.run(
            'INSERT INTO onboarding_audit(record) VALUES(?)',
            JSON.stringify(network ? { ...event, network } : event),
          );
          if (
            ['access_policy_changed', 'grant_authority_revoked'].includes(
              event.event,
            )
          )
            authorityEvents.push(event);
        }
      }, readOnly);
      reportAuthorityChanges(authorityEvents);
      return detached;
    },
  };
}
