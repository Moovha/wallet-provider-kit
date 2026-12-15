import { WalletProviderError } from '../domain/signing.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  resolveRpcScheduling,
  type RpcSchedulingConfiguration,
} from './rpc-scheduling.js';

const backgroundReads = new AsyncLocalStorage<boolean>();
export function isBackgroundRpcRead() {
  return backgroundReads.getStore() === true;
}
/** Historical observation yields endpoint capacity to current requests without changing read freshness. */
export function runWithBackgroundRpcReads<T>(
  work: () => Promise<T>,
): Promise<T> {
  return backgroundReads.run(true, work);
}

const transportScopes = new WeakMap<typeof fetch, typeof fetch>();
export function rpcTransportScope(transport: typeof fetch): typeof fetch {
  return transportScopes.get(transport) ?? transport;
}
export function bindRpcTransport(transport: typeof fetch, base: typeof fetch) {
  transportScopes.set(transport, rpcTransportScope(base));
}

/** Shared across application observers using the same transport and exact endpoint. */
export class RpcCapacity {
  private options: Required<RpcSchedulingConfiguration>;
  private rejected = 0;
  private expired = 0;
  constructor(options: RpcSchedulingConfiguration = {}) {
    this.options = resolveRpcScheduling(options);
  }
  configure(options: RpcSchedulingConfiguration) {
    this.options = resolveRpcScheduling(options);
    this.resumeWaiting();
  }
  get status() {
    return {
      active: this.active,
      backgroundActive: this.backgroundActive,
      waiting: this.waiting.length,
      backgroundWaiting: this.waiting.filter((entry) => entry.background)
        .length,
      rejected: this.rejected,
      expired: this.expired,
    };
  }
  private genesis?: { key: string; expiresAt: number };
  private checkingGenesis?: { key: string; promise: Promise<void> };
  private identityEpoch = 0;
  invalidateGenesis() {
    this.identityEpoch++;
    this.genesis = undefined;
  }
  async verifyGenesis(key: string, work: () => Promise<void>) {
    if (this.genesis?.key === key && this.genesis.expiresAt > Date.now())
      return;
    if (this.checkingGenesis?.key === key) return this.checkingGenesis.promise;
    const epoch = this.identityEpoch;
    const promise = work()
      .then(() => {
        if (epoch === this.identityEpoch)
          this.genesis = { key, expiresAt: Date.now() + 60000 };
      })
      .finally(() => {
        if (this.checkingGenesis?.promise === promise)
          this.checkingGenesis = undefined;
      });
    this.checkingGenesis = { key, promise };
    return promise;
  }
  private readonly unsupported = new Map<string, number>();
  supports(feature: string) {
    return (this.unsupported.get(feature) ?? 0) <= Date.now();
  }
  unsupportedFor(feature: string) {
    this.unsupported.set(feature, Date.now() + 300000);
  }
  private readonly feed = new Map<
    string,
    {
      value: unknown;
      createdAt: number;
      createdMonotonicAt: number;
      ttl: number;
      version: number;
    }
  >();
  private feedVersion = 0;
  async feedRead(key: string, ttl: number, work: () => Promise<unknown>) {
    return (await this.feedSample(key, ttl, work)).value;
  }
  isFeedSampleCurrent(key: string, version: number, maximumAge?: number) {
    const cached = this.feed.get(key);
    return (
      !!cached &&
      cached.version === version &&
      this.freshFeed(cached, maximumAge)
    );
  }
  invalidateFeedSample(key: string, version: number) {
    if (this.feed.get(key)?.version === version) this.feed.delete(key);
  }
  private freshFeed(
    cached: { createdAt: number; createdMonotonicAt: number; ttl: number },
    maximumAge = cached.ttl,
  ) {
    const now = Date.now();
    const ttl = Math.min(cached.ttl, maximumAge);
    return (
      cached.createdAt <= now &&
      cached.createdAt + ttl > now &&
      cached.createdMonotonicAt + ttl > performance.now()
    );
  }
  async feedSample(
    key: string,
    ttl: number,
    work: () => Promise<unknown>,
  ): Promise<{ value: unknown; version: number }> {
    const cached = this.feed.get(key);
    if (cached && this.freshFeed(cached, ttl))
      return { value: structuredClone(cached.value), version: cached.version };
    return this.shareRead('feed:' + key, async () => {
      const value = await work();
      const version = ++this.feedVersion;
      this.feed.set(key, {
        value: structuredClone(value),
        createdAt: Date.now(),
        createdMonotonicAt: performance.now(),
        ttl,
        version,
      });
      return { value, version };
    }) as Promise<{ value: unknown; version: number }>;
  }
  private latency?: number;
  lastReadAt = 0;
  get readLatencyMs() {
    return this.latency ?? 1000;
  }
  recordReadSuccess(milliseconds: number) {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) return;
    const sample = Math.max(1, Math.min(3000, milliseconds));
    this.latency =
      this.latency === undefined ? sample : this.latency * 0.8 + sample * 0.2;
    this.lastReadAt = Date.now();
  }
  private readonly reads = new Map<string, Promise<unknown>>();
  /** Share only overlapping identical reads; completed or failed responses are never cached. */
  async shareRead(key: string, work: () => Promise<unknown>): Promise<unknown> {
    let pending = this.reads.get(key);
    if (!pending) {
      if (this.reads.size >= 128) return work();
      pending = work().finally(() => {
        if (this.reads.get(key) === pending) this.reads.delete(key);
      });
      this.reads.set(key, pending);
    }
    return structuredClone(await pending);
  }
  retryAfter = 0;
  get maximumConcurrentReads() {
    return this.options.maximumConcurrentReads;
  }
  private active = 0;
  private backgroundActive = 0;
  private readFailures = 0;
  private lastReadFailure = -Infinity;
  recordReadFailure() {
    this.invalidateGenesis();
    const now = Date.now();
    this.readFailures =
      now - this.lastReadFailure >= 30000
        ? 1
        : Math.min(5, this.readFailures + 1);
    this.lastReadFailure = now;
    this.retryAfter = Math.max(
      this.retryAfter,
      now + Math.min(15000, 1000 * 2 ** (this.readFailures - 1)),
    );
  }
  private readonly waiting: {
    resume: () => void;
    timer: ReturnType<typeof setTimeout>;
    background: boolean;
  }[] = [];
  get readPressure() {
    // Historical waiters yield to current work and do not occupy its routing capacity.
    return (
      this.active +
      (isBackgroundRpcRead()
        ? this.waiting.length
        : this.waiting.filter((entry) => !entry.background).length)
    );
  }
  async run<T>(work: () => Promise<T>): Promise<T> {
    const background = isBackgroundRpcRead();
    if (
      this.active >= this.maximumConcurrentReads ||
      (background &&
        this.backgroundActive >= this.options.maximumBackgroundReads) ||
      this.waiting.some((entry) => !entry.background)
    ) {
      if (
        this.waiting.length >= this.options.maximumQueuedReads ||
        (background &&
          this.waiting.filter((entry) => entry.background).length >=
            this.options.maximumQueuedBackgroundReads)
      ) {
        this.rejected = Math.min(Number.MAX_SAFE_INTEGER, this.rejected + 1);
        throw new WalletProviderError('wallet_provider_unavailable', 'unknown');
      }
      await new Promise<void>((resolve, reject) => {
        const entry = {
          resume: resolve,
          background,
          timer: setTimeout(() => {
            const index = this.waiting.indexOf(entry);
            if (index >= 0) this.waiting.splice(index, 1);
            this.expired = Math.min(Number.MAX_SAFE_INTEGER, this.expired + 1);
            reject(
              new WalletProviderError('wallet_provider_unavailable', 'unknown'),
            );
          }, this.options.queueWaitMilliseconds),
        };
        this.waiting.push(entry);
      });
    } else {
      this.active++;
      if (background) this.backgroundActive++;
    }
    try {
      return await work();
    } finally {
      this.active--;
      if (background) this.backgroundActive--;
      this.resumeWaiting();
    }
  }
  private resumeWaiting() {
    while (this.active < this.maximumConcurrentReads && this.waiting.length) {
      let index = this.waiting.findIndex((entry) => !entry.background);
      if (index < 0) {
        if (this.backgroundActive >= this.options.maximumBackgroundReads)
          return;
        index = 0;
      }
      const [next] = this.waiting.splice(index, 1);
      clearTimeout(next.timer);
      this.active++;
      if (next.background) this.backgroundActive++;
      next.resume();
    }
  }
}
const transports = new WeakMap<typeof fetch, Map<string, RpcCapacity>>();
const configurations = new WeakMap<
  typeof fetch,
  Required<RpcSchedulingConfiguration>
>();
const defaultScheduling = resolveRpcScheduling();
export function rpcScheduling(transport: typeof fetch) {
  return configurations.get(rpcTransportScope(transport)) ?? defaultScheduling;
}
/** Resource tuning is shared by readers bound to the same base transport and endpoint. */
export function configureRpcScheduling(
  transport: typeof fetch,
  input: RpcSchedulingConfiguration = {},
) {
  transport = rpcTransportScope(transport);
  const options = resolveRpcScheduling(input);
  configurations.set(transport, options);
  for (const capacity of transports.get(transport)?.values() ?? [])
    capacity.configure(options);
}
/** Aggregate pressure only; endpoint URLs and application identifiers are never returned. */
export function rpcSchedulingStatus(transport: typeof fetch) {
  const capacities = [
    ...(transports.get(rpcTransportScope(transport))?.values() ?? []),
  ];
  const totals = {
    active: 0,
    backgroundActive: 0,
    waiting: 0,
    backgroundWaiting: 0,
    rejected: 0,
    expired: 0,
  };
  for (const capacity of capacities) {
    const status = capacity.status;
    for (const key of Object.keys(totals) as (keyof typeof totals)[])
      totals[key] = Math.min(
        Number.MAX_SAFE_INTEGER,
        totals[key] + status[key],
      );
  }
  return {
    endpoints: capacities.length,
    ...totals,
    ...rpcScheduling(transport),
  };
}
export function rpcCapacity(
  transport: typeof fetch,
  endpoint: string,
): RpcCapacity {
  transport = rpcTransportScope(transport);
  let endpoints = transports.get(transport);
  if (!endpoints) {
    endpoints = new Map();
    transports.set(transport, endpoints);
  }
  let capacity = endpoints.get(endpoint);
  if (!capacity) {
    capacity = new RpcCapacity(rpcScheduling(transport));
    endpoints.set(endpoint, capacity);
  }
  return capacity;
}
