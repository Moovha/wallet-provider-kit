import { id, Interface, type JsonRpcProvider, type Log } from 'ethers';
import { SoakFixtureError } from './errors.js';

export interface TransactionPosition {
  blockNumber: number;
  transactionIndex: number;
}

export async function auditFundingTransfers(
  provider: JsonRpcProvider,
  fundingAddress: string,
  transactions: readonly { hash?: string; purpose: string }[],
  executors: ReadonlySet<string>,
  paymaster: string,
  firstBlock: number,
  lastBlock: number,
) {
  let executorRefills = 0n;
  let paymasterRefills = 0n;
  const paymasterRefillPositions: TransactionPosition[] = [];
  const counted = new Set<string>();
  for (const { hash, purpose } of transactions) {
    if (!hash) continue;
    const receipt = await provider.getTransactionReceipt(hash);
    if (
      !receipt ||
      receipt.blockNumber < firstBlock ||
      receipt.blockNumber > lastBlock ||
      receipt.status !== 1
    )
      continue;
    const [transaction, block] = await Promise.all([
      provider.getTransaction(hash),
      provider.getBlock(receipt.blockNumber),
    ]);
    const recipient = transaction?.to?.toLowerCase();
    if (
      !transaction ||
      !recipient ||
      block?.hash !== receipt.blockHash ||
      transaction.blockHash !== receipt.blockHash ||
      transaction.from.toLowerCase() !== fundingAddress.toLowerCase() ||
      transaction.value <= 0n ||
      counted.has(hash)
    )
      throw new SoakFixtureError('Invalid canonical infrastructure refill');
    counted.add(hash);
    if (purpose.startsWith('bundler-working-balance-')) {
      if (!executors.has(recipient) || transaction.data !== '0x')
        throw new SoakFixtureError('Unexpected executor refill');
      executorRefills += transaction.value;
    } else {
      if (
        recipient !== paymaster.toLowerCase() ||
        transaction.data !== id('deposit()').slice(0, 10)
      )
        throw new SoakFixtureError('Unexpected paymaster refill');
      paymasterRefills += transaction.value;
      paymasterRefillPositions.push({
        blockNumber: receipt.blockNumber,
        transactionIndex: receipt.index,
      });
    }
  }
  return { executorRefills, paymasterRefills, paymasterRefillPositions };
}

const entryPointAbi = new Interface([
  'event Withdrawn(address indexed account,address withdrawAddress,uint256 amount)',
]);

export interface PaymasterWithdrawal extends TransactionPosition {
  hash: string;
  amount: bigint;
  blockHash: string;
}

export function paymasterWithdrawalAmount(
  logs: readonly Log[],
  entryPoint: string,
  paymaster: string,
  recipient: string,
) {
  const events = logs.filter(
    (log) =>
      log.address.toLowerCase() === entryPoint.toLowerCase() &&
      log.topics[0] === entryPointAbi.getEvent('Withdrawn')!.topicHash,
  );
  const event = events.length === 1 && entryPointAbi.parseLog(events[0]);
  if (
    !event ||
    String(event.args.account).toLowerCase() !== paymaster.toLowerCase() ||
    String(event.args.withdrawAddress).toLowerCase() !==
      recipient.toLowerCase() ||
    typeof event.args.amount !== 'bigint' ||
    event.args.amount <= 0n
  )
    throw new SoakFixtureError('Invalid paymaster withdrawal event');
  return event.args.amount as bigint;
}

export async function auditPaymasterWithdrawals(
  provider: JsonRpcProvider,
  entryPoint: string,
  paymaster: string,
  withdrawals: readonly PaymasterWithdrawal[],
  firstBlock: number,
  lastBlock: number,
) {
  let withdrawnWei = 0n;
  const positions: TransactionPosition[] = [];
  for (const {
    hash,
    amount,
    blockHash,
    blockNumber,
    transactionIndex,
  } of withdrawals) {
    const receipt = await provider.getTransactionReceipt(hash);
    if (
      !receipt ||
      receipt.status !== 1 ||
      blockNumber < firstBlock ||
      blockNumber > lastBlock ||
      receipt.blockNumber !== blockNumber ||
      receipt.blockHash !== blockHash ||
      receipt.index !== transactionIndex
    )
      throw new SoakFixtureError('Missing canonical paymaster withdrawal');
    const block = await provider.getBlock(receipt.blockNumber);
    if (
      block?.hash !== receipt.blockHash ||
      paymasterWithdrawalAmount(
        receipt.logs,
        entryPoint,
        paymaster,
        receipt.from,
      ) !== amount
    )
      throw new SoakFixtureError('Invalid canonical paymaster depletion');
    positions.push({ blockNumber, transactionIndex });
    withdrawnWei += amount;
  }
  return { withdrawnWei, positions };
}

export function verifyPaymasterRefills(
  withdrawals: readonly TransactionPosition[],
  refills: readonly TransactionPosition[],
) {
  const before = (first: TransactionPosition, second: TransactionPosition) =>
    first.blockNumber < second.blockNumber ||
    (first.blockNumber === second.blockNumber &&
      first.transactionIndex < second.transactionIndex);
  for (const [index, withdrawal] of withdrawals.entries()) {
    const nextWithdrawal = withdrawals[index + 1];
    if (
      (nextWithdrawal && !before(withdrawal, nextWithdrawal)) ||
      !refills.some(
        (refill) =>
          before(withdrawal, refill) &&
          (!nextWithdrawal || before(refill, nextWithdrawal)),
      )
    )
      throw new SoakFixtureError(
        'Depleted paymaster must be refilled before the next fault',
      );
  }
  return withdrawals.length;
}
