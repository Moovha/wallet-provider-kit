import { WalletProviderError } from '../domain/signing.js';

type WorkClass = 'http' | 'durable';
type Waiter = { kind: WorkClass; resume(): void };
/** Bound active preparation and prefetch; excess wallet jobs remain in durable storage. */
export class PreparationWorkPool {
  private active = 0;
  private lastServed: WorkClass = 'http';
  private readonly waiting: Waiter[] = [];
  private readonly durableWaiting: Waiter[] = [];
  constructor(
    readonly maximumActive = 10,
    readonly maximumWaiting = 100,
  ) {
    if (
      ![maximumActive, maximumWaiting].every(Number.isSafeInteger) ||
      maximumActive < 1 ||
      maximumWaiting < 0
    )
      throw new WalletProviderError('wallet_provider_configuration');
  }
  get status() {
    return {
      active: this.active,
      waiting: this.waiting.length,
      durableWaiting: this.durableWaiting.length,
      maximumActive: this.maximumActive,
      maximumWaiting: this.maximumWaiting,
    };
  }
  async tryRun(work: () => Promise<void>): Promise<boolean> {
    if (this.active >= this.maximumActive) {
      // At most one prefetched wallet job per worker; the remaining backlog stays on disk.
      if (this.durableWaiting.length >= this.maximumActive) return false;
      await new Promise<void>((resume) =>
        this.durableWaiting.push({ kind: 'durable', resume }),
      );
    } else {
      this.active++;
      this.lastServed = 'durable';
    }
    await this.perform(work);
    return true;
  }
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= this.maximumActive) {
      if (this.waiting.length >= this.maximumWaiting)
        throw new WalletProviderError('wallet_provider_unavailable');
      await new Promise<void>((resume) =>
        this.waiting.push({ kind: 'http', resume }),
      );
    } else {
      this.active++;
      this.lastServed = 'http';
    }
    return this.perform(work);
  }
  private async perform<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } finally {
      // FIFO within each class, alternating when both classes are waiting.
      const next =
        this.lastServed === 'http'
          ? (this.durableWaiting.shift() ?? this.waiting.shift())
          : (this.waiting.shift() ?? this.durableWaiting.shift());
      if (next) {
        this.lastServed = next.kind;
        next.resume();
      } else this.active--;
    }
  }
}
