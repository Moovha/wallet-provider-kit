import type { ProviderDatabase } from '../storage/index.js';
import { WalletProviderError } from '../domain/signing.js';
import type { FundingSnapshot } from './funding.js';
import type { RpcReader } from '../execution/chain.js';

/** Reuse covered inclusion only while its funding checkpoint remains on the sampled canonical branch. */
export class FundingInclusionReconciler {
  private readonly running = new Map<string, Promise<FundingSnapshot>>();
  constructor(private readonly ledger: ProviderDatabase['fundingLedger']) {}
  read(
    budgetId: string,
    deposit: () => Promise<FundingSnapshot>,
    reader: Pick<RpcReader, 'call'>,
  ): Promise<FundingSnapshot> {
    const previous = this.running.get(budgetId);
    if (previous) return previous.then((value) => ({ ...value }));
    const pending = this.reconcile(budgetId, deposit, reader).finally(() => {
      if (this.running.get(budgetId) === pending) this.running.delete(budgetId);
    });
    this.running.set(budgetId, pending);
    return pending.then((value) => ({ ...value }));
  }
  private async reconcile(
    budgetId: string,
    deposit: () => Promise<FundingSnapshot>,
    reader: Pick<RpcReader, 'call'>,
  ) {
    const canonical = async (number: string, expected: string | undefined) => {
      const block = (await reader.call('eth_getBlockByNumber', [
        number,
        false,
      ])) as { hash?: string; number?: string } | null;
      return (
        typeof expected === 'string' &&
        /^0x[0-9a-f]{64}$/.test(expected) &&
        block?.hash?.toLowerCase() === expected &&
        (block.number === undefined || BigInt(block.number) === BigInt(number))
      );
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = this.ledger.checkpoint(budgetId);
      const snapshot = await deposit();
      const height = BigInt(snapshot.blockNumber);
      const sameCheckpoint =
        before &&
        !before.invalid &&
        height === BigInt(before.blockNumber) &&
        snapshot.blockHash === before.blockHash;
      if (
        before &&
        !before.invalid &&
        (height < BigInt(before.blockNumber) ||
          (!sameCheckpoint &&
            !(await canonical(before.blockNumber, before.blockHash))))
      ) {
        this.ledger.invalidate(budgetId, before.token);
        continue;
      }
      const candidates = this.ledger.candidates(budgetId, snapshot.blockNumber);
      // One block check covers all candidate operations in that block. Completed history is not reread.
      const blocks = new Map<string, Promise<boolean>>();
      const verified = [];
      for (const inclusion of candidates) {
        // The final balance block check also verifies inclusions at that height.
        if (BigInt(inclusion.blockNumber) === height) {
          if (inclusion.blockHash === snapshot.blockHash)
            verified.push(inclusion);
          continue;
        }
        const key = inclusion.blockNumber + ':' + inclusion.blockHash;
        let check = blocks.get(key);
        if (!check) {
          check = canonical(inclusion.blockNumber, inclusion.blockHash);
          blocks.set(key, check);
        }
        if (await check) verified.push(inclusion);
      }
      if (!(await canonical(snapshot.blockNumber, snapshot.blockHash))) {
        if (sameCheckpoint) this.ledger.invalidate(budgetId, before.token);
        throw new WalletProviderError('wallet_provider_unavailable');
      }
      const committed = this.ledger.commit(
        budgetId,
        before?.token,
        snapshot,
        verified,
      );
      if (committed) return committed;
    }
    throw new WalletProviderError('wallet_provider_unavailable');
  }
}
