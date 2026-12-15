import { setTimeout as delay } from 'node:timers/promises';
import { Interface, toQuantity } from 'ethers';
import { canonicalHash } from '../../src/domain/canonical.js';
import {
  packedUserOperation,
  signedUserOperationHash,
  type SignedUserOperationV07,
} from '../../src/sponsorship/bundler.js';
import type { Safe4337SigningConfiguration } from '../../src/sponsorship/signing.js';
import { entryPointV07Interface as entry } from '../../src/sponsorship/receipts.js';
import { workloadFor, type Workload } from './workloads.mjs';
import { soakSwap } from './adapter-workload.js';

const nonce = new Interface([
  'function getNonce(address,uint192) view returns(uint256)',
]);
const deposit = new Interface([
  'function balanceOf(address) view returns(uint256)',
]);
export type { Workload } from './workloads.mjs';
const execute = new Interface([
  'function executeUserOp(address,uint256,bytes,uint8)',
]);
const inspection = new Interface([
  'function inspect4337((address wallet,address singleton,address owner,address module,address entryPoint) profile,address[] targets,bytes32[] hashes,bool[] allowEmpty) view returns(uint256)',
  'function inspect4337Batch(((address wallet,address singleton,address owner,address module,address entryPoint) profile,address[] targets,bytes32[] hashes,bool[] allowEmpty)[] items) view returns(bool[] valid,uint256[] nonces)',
]);
const multiSend = new Interface(['function multiSend(bytes)']);
const work = new Interface(['function work(uint256)']);
const transfer = new Interface(['function transfer(address,uint256)']);
export function operationOrdinal(callData: string): number {
  return operationIdentity(callData).ordinal;
}

export function operationIdentity(callData: string): {
  ordinal: number;
  protocol?: number;
  transfer?:
    | { kind: 'native-transfer'; recipient: string }
    | { kind: 'erc20-transfer'; recipient: string; token: string };
} {
  const decoded = execute.decodeFunctionData('executeUserOp', callData);
  const data = String(decoded[2]);
  if (BigInt(decoded[3]) !== 1n) {
    if (data === '0x')
      return {
        ordinal: Number(decoded[1]) - 1,
        transfer: {
          kind: 'native-transfer',
          recipient: String(decoded[0]).toLowerCase(),
        },
      };
    if (data.startsWith(transfer.getFunction('transfer')!.selector)) {
      const [recipient, amount] = transfer.decodeFunctionData('transfer', data);
      return {
        ordinal: Number(amount) - 1,
        transfer: {
          kind: 'erc20-transfer',
          recipient: String(recipient).toLowerCase(),
          token: String(decoded[0]).toLowerCase(),
        },
      };
    }
    return { ordinal: Number(work.decodeFunctionData('work', data)[0]) - 1 };
  }
  const packed = String(multiSend.decodeFunctionData('multiSend', data)[0]);
  for (let offset = 2; offset + 170 <= packed.length;) {
    const start = offset + 170;
    const size = Number(BigInt('0x' + packed.slice(start - 64, start)));
    const end = start + size * 2;
    if (!Number.isSafeInteger(end) || end > packed.length) break;
    const call = '0x' + packed.slice(start, end);
    if (call.startsWith(work.getFunction('work')!.selector))
      return { ordinal: Number(work.decodeFunctionData('work', call)[0]) - 1 };
    if (call.startsWith(soakSwap.getFunction('execute')!.selector)) {
      const [swap] = soakSwap.decodeFunctionData('execute', call);
      return {
        ordinal: Number(swap.amount) - 1,
        protocol: Number(swap.protocol),
      };
    }
    offset = end;
  }
  throw new Error('Offline batch has no workload ordinal');
}
export interface ScenarioOperation {
  operation: SignedUserOperationV07;
  hash: string;
  transactionHash: string;
  submittedAt: number;
  dueAt: number;
  workload: Workload;
  height?: bigint;
  reorged?: boolean;
}
export class SimulatedRpc {
  readonly operations = new Map<string, ScenarioOperation>();
  readonly submissions = new Map<string, number>();
  readonly faults: Record<string, number> = {};
  readonly methods: Record<string, number> = {};
  readonly balance = 10n ** 16n;
  readonly fundingChanges: { height: bigint; delta: bigint }[] = [];
  private fundingCycle = -1;
  private fundingLow = false;
  private withdrawal = 0n;
  readonly beneficiary = '0x0000000000000000000000000000000000000002';
  head = 100n;
  faultsEnabled = true;
  paymasterFaults = false;
  readonly paymasterEffects = new Set<string>();
  private readonly paymasterFaulted = new Set<number>();
  private readonly startedAt = Date.now();
  private lastBlockAt = Date.now();
  private readonly timestamps = new Map<bigint, number>();
  private readonly branches = new Map<bigint, number>();
  private readonly transactions = new Map<string, ScenarioOperation>();
  private readonly historicalSpans: {
    from: bigint;
    to: bigint;
    start: number;
    end: number;
  }[] = [];
  constructor(
    readonly config: Safe4337SigningConfiguration,
    readonly seed: number,
    private readonly fallback: typeof fetch,
    readonly blockMilliseconds = 1000,
  ) {
    this.timestamps.set(this.head, Date.now());
  }
  count(name: string) {
    this.faults[name] = (this.faults[name] ?? 0) + 1;
  }
  hash(value: unknown) {
    return '0x' + canonicalHash(value);
  }
  blockHash(height: bigint) {
    return height === 0n
      ? this.config.acceptance.genesisHash
      : this.hash(['block', height.toString(), this.branches.get(height) ?? 0]);
  }
  timestamp(height: bigint) {
    const span = this.historicalSpans.find(
      (value) => height > value.from && height <= value.to,
    );
    if (span)
      return Math.floor(
        (span.start +
          (Number(height - span.from) / Number(span.to - span.from)) *
            (span.end - span.start)) /
          1000,
      );
    return Math.floor(
      (this.timestamps.get(height) ??
        this.startedAt - Number(100n - height) * this.blockMilliseconds) / 1000,
    );
  }
  workload(sender: string, callData: string) {
    return workloadFor(operationOrdinal(callData), this.seed);
  }
  nonce(sender: string, height = this.head) {
    const included = [...this.operations.values()].filter(
      (op) =>
        op.height !== undefined &&
        op.height <= height &&
        op.operation.sender.toLowerCase() === sender.toLowerCase(),
    );
    const values = new Set(
      included.map((op) => BigInt(op.operation.nonce).toString()),
    );
    let current = 0n;
    while (values.has(current.toString())) current++;
    return current;
  }
  gasCost(op: ScenarioOperation) {
    return op.workload === 'gas-heavy'
      ? 3000n
      : op.workload === 'atomic'
        ? 2000n
        : 1000n;
  }
  gasUsed(op: ScenarioOperation) {
    return this.gasCost(op) / 10n;
  }
  balanceAt(height = this.head) {
    return (
      this.balance +
      this.fundingChanges.reduce(
        (sum, event) => sum + (event.height <= height ? event.delta : 0n),
        0n,
      ) -
      [...this.operations.values()].reduce(
        (sum, op) =>
          sum +
          (op.height !== undefined && op.height <= height
            ? this.gasCost(op)
            : 0n),
        0n,
      )
    );
  }
  block(height: bigint) {
    return {
      number: toQuantity(height),
      hash: this.blockHash(height),
      timestamp: toQuantity(this.timestamp(height)),
    };
  }
  advance(now = Date.now()) {
    while (now - this.lastBlockAt >= this.blockMilliseconds)
      this.mine(this.lastBlockAt + this.blockMilliseconds);
  }
  private mine(now: number) {
    this.lastBlockAt = now;
    this.head++;
    this.timestamps.set(this.head, now);
    const cycle = Math.floor((now - this.startedAt) / 90000);
    const phase = Math.floor((now - this.startedAt) / 1000) % 90;
    if (
      this.faultsEnabled &&
      !this.fundingLow &&
      phase >= 62 &&
      phase < 68 &&
      this.fundingCycle !== cycle
    ) {
      this.fundingCycle = cycle;
      this.fundingLow = true;
      const available = this.balanceAt();
      this.withdrawal = available > 1000000n ? available - 1000000n : 0n;
      this.fundingChanges.push({ height: this.head, delta: -this.withdrawal });
      this.count('paymaster-low-deposit');
    }
    if (
      this.fundingLow &&
      (!this.faultsEnabled || phase >= 68 || this.fundingCycle !== cycle)
    ) {
      this.fundingLow = false;
      this.fundingChanges.push({
        height: this.head,
        delta: this.withdrawal,
      });
      this.count('paymaster-refill');
    }
    // Reorgs remove only unfinalized local evidence. The mock bundler retains exact bytes.
    const reorg = [...this.operations.values()].find(
      (op) =>
        op.workload === 'reorg' &&
        !op.reorged &&
        op.height !== undefined &&
        now - (this.timestamps.get(op.height) ?? now) >= 1500,
    );
    if (reorg?.height !== undefined && this.faultsEnabled) {
      const fork = reorg.height;
      for (let height = fork; height <= this.head; height++)
        this.branches.set(height, (this.branches.get(height) ?? 0) + 1);
      for (const op of this.operations.values())
        if (op.height !== undefined && op.height >= fork) {
          op.height = undefined;
          op.dueAt = now + 2000;
        }
      reorg.reorged = true;
      this.count('reorg');
    }
    let units = 0;
    let available = this.balanceAt();
    const nonces = new Map<string, bigint>();
    for (const op of this.operations.values()) {
      if (
        op.height !== undefined ||
        op.workload === 'dropped' ||
        op.dueAt > now
      )
        continue;
      const until = BigInt('0x' + op.operation.signature.slice(14, 26));
      if (until !== 0n && until < BigInt(this.timestamp(this.head))) continue;
      const cost =
        op.workload === 'atomic' ? 3 : op.workload === 'gas-heavy' ? 4 : 1;
      const sender = op.operation.sender.toLowerCase();
      const expected = nonces.get(sender) ?? this.nonce(sender);
      nonces.set(sender, expected);
      if (units + cost > 12 || BigInt(op.operation.nonce) !== expected)
        continue;
      available -= this.gasCost(op);
      nonces.set(sender, expected + 1n);
      op.height = this.head;
      units += cost;
    }
  }
  skipHistory(blocks: bigint, now: number) {
    this.historicalSpans.push({
      from: this.head,
      to: this.head + blocks,
      start: this.lastBlockAt,
      end: now,
    });
    this.head += blocks;
    this.lastBlockAt = now;
    this.timestamps.set(this.head, now);
    this.count('historical-outage');
  }
  evidence(op: ScenarioOperation) {
    if (op.height === undefined) return undefined;
    const common = {
      transactionHash: op.transactionHash,
      blockHash: this.blockHash(op.height),
      blockNumber: toQuantity(op.height),
      removed: false,
    };
    const success = op.workload !== 'revert';
    const logs = [
      entry.encodeEventLog(entry.getEvent('BeforeExecution')!, []),
      entry.encodeEventLog(entry.getEvent('UserOperationEvent')!, [
        op.hash,
        op.operation.sender,
        op.operation.paymaster,
        op.operation.nonce,
        success,
        this.gasCost(op),
        this.gasUsed(op),
      ]),
    ].map((log, index) => ({
      ...log,
      ...common,
      address: this.config.acceptance.entryPoint.address,
      logIndex: toQuantity(index),
    }));
    return {
      logs,
      receipt: {
        ...common,
        to: this.config.acceptance.entryPoint.address,
        from: this.beneficiary,
        status: '0x1',
        gasUsed: '0xff',
        logs,
      },
      transaction: {
        ...common,
        hash: op.transactionHash,
        to: this.config.acceptance.entryPoint.address,
        from: this.beneficiary,
        chainId: this.config.acceptance.domain.chainId,
        value: '0x0',
        input: entry.encodeFunctionData('handleOps', [
          [packedUserOperation(op.operation)],
          this.beneficiary,
        ]),
      },
    };
  }
  async respond(
    endpoint: string,
    body: { id: unknown; method: string; params: unknown[] },
  ) {
    const { id, method, params } = body;
    const metric = endpoint + ':' + method;
    this.methods[metric] = (this.methods[metric] ?? 0) + 1;
    const call = params[0] as {
      data?: string;
      fromBlock?: string;
      toBlock?: string;
      topics?: string[];
    };
    const json = (result: unknown) => ({
      statusCode: 200,
      json: { jsonrpc: '2.0', id, result },
    });
    const error = (code: number, message: string) => ({
      statusCode: 200,
      json: { jsonrpc: '2.0', id, error: { code, message } },
    });
    await delay(3 + ((this.seed + method.length) % 8));
    if (endpoint === 'bundler') {
      if (method === 'eth_chainId')
        return json(this.config.acceptance.domain.chainId);
      if (method === 'eth_supportedEntryPoints')
        return json([this.config.acceptance.entryPoint.address]);
      if (method === 'eth_getUserOperationReceipt') return json(null);
      if (method !== 'eth_sendUserOperation')
        throw Error('Unsupported mock bundler method');
      const operation = params[0] as SignedUserOperationV07;
      const hash = signedUserOperationHash(
        operation,
        this.config.acceptance.domain,
      );
      const count = (this.submissions.get(hash) ?? 0) + 1;
      this.submissions.set(hash, count);
      if (count !== 1) throw Error('Duplicate provider dispatch');
      let workload = this.workload(operation.sender, operation.callData);
      if (
        !this.faultsEnabled &&
        ['dropped', 'lost-reply', 'reorg', 'delayed'].includes(workload)
      )
        workload = 'simple';
      const op: ScenarioOperation = {
        operation,
        hash,
        transactionHash: this.hash(['transaction', hash]),
        submittedAt: Date.now(),
        dueAt: Date.now() + (workload === 'delayed' ? 9000 : 500),
        workload,
      };
      this.operations.set(hash, op);
      this.transactions.set(op.transactionHash, op);
      if (workload === 'lost-reply' || workload === 'dropped') {
        this.count(workload);
        return 'close' as const;
      }
      return json(hash);
    }
    if (endpoint === 'paymaster') {
      const operation = params[0] as { callData?: string };
      const ordinal = operation.callData
        ? operationOrdinal(operation.callData)
        : -1;
      const effect = `${ordinal}:${method}`;
      if (this.paymasterEffects.has(effect))
        throw Error('Repeated paymaster effect');
      this.paymasterEffects.add(effect);
      this.count(
        method === 'pm_getPaymasterStubData'
          ? 'paymaster-stub'
          : 'paymaster-final',
      );
      if (
        this.faultsEnabled &&
        this.paymasterFaults &&
        !this.paymasterFaulted.has(ordinal)
      ) {
        const kind = ordinal % 71;
        if ([19, 27, 43].includes(kind)) {
          this.paymasterFaulted.add(ordinal);
          this.count(
            kind === 19
              ? 'paymaster-rejected'
              : kind === 27
                ? 'paymaster-lost-reply'
                : 'paymaster-malformed',
          );
          if (kind === 19)
            return error(-32501, 'Simulated sponsorship rejection');
          if (kind === 27) return 'close' as const;
          return { statusCode: 200, body: '{' };
        }
      }
    }
    if (
      endpoint !== 'primary' &&
      endpoint !== 'secondary' &&
      endpoint !== 'paymaster'
    )
      throw Error('Unexpected mock endpoint');
    const phase = Math.floor((Date.now() - this.startedAt) / 1000) % 90;
    if (this.faultsEnabled && endpoint !== 'paymaster') {
      if (phase >= 8 && phase < 10 && endpoint === 'primary') {
        this.count('http-429');
        return { statusCode: 429, headers: { 'retry-after': '1' }, body: '' };
      }
      if (phase >= 12 && phase < 14 && endpoint === 'secondary') {
        this.count('http-503');
        return { statusCode: 503, body: '' };
      }
      if (phase >= 18 && phase < 20 && endpoint === 'primary') {
        this.count('rpc-error');
        return error(-32603, 'Simulated temporary RPC failure');
      }
      if (phase >= 24 && phase < 26 && endpoint === 'primary') {
        this.count('malformed-json');
        return { statusCode: 200, body: '{' };
      }
      if (phase >= 30 && phase < 32 && endpoint === 'secondary') {
        this.count('wrong-id');
        return {
          statusCode: 200,
          json: { jsonrpc: '2.0', id: -999, result: null },
        };
      }
      if (phase >= 36 && phase < 38) {
        this.count('connection-close');
        return 'close' as const;
      }
      if (phase >= 70 && phase < 74) {
        this.count('read-timeout');
        await delay(4000);
        return 'close' as const;
      }
      if (
        phase >= 54 &&
        phase < 60 &&
        ['safe', 'finalized'].includes(String(params[0]))
      ) {
        this.count('missing-finality');
        return json(null);
      }
    }
    let result: unknown;
    if (method === 'eth_getBlockByNumber') {
      const height =
        params[0] === 'latest'
          ? this.head
          : ['safe', 'finalized'].includes(String(params[0]))
            ? this.head > 8n
              ? this.head - 8n
              : 0n
            : BigInt(String(params[0]));
      result = this.block(height);
      if (
        this.faultsEnabled &&
        phase >= 42 &&
        phase < 46 &&
        endpoint === 'secondary' &&
        height !== 0n
      ) {
        this.count('canonical-disagreement');
        result = {
          ...(result as object),
          hash: this.hash(['conflicting', height.toString()]),
        };
      }
    } else if (
      method === 'eth_call' &&
      typeof call?.data === 'string' &&
      (call.data.startsWith(inspection.getFunction('inspect4337')!.selector) ||
        call.data.startsWith(
          inspection.getFunction('inspect4337Batch')!.selector,
        ))
    ) {
      const height =
        params[1] === 'latest' ? this.head : BigInt(String(params[1]));
      // The model supplies fixed-block authority/nonce results; EVM helper execution is tested separately.
      if (
        call.data.startsWith(inspection.getFunction('inspect4337')!.selector)
      ) {
        const [profile] = inspection.decodeFunctionData(
          'inspect4337',
          call.data,
        );
        result = inspection.encodeFunctionResult('inspect4337', [
          this.nonce(String(profile[0]), height),
        ]);
      } else {
        const [items] = inspection.decodeFunctionData(
          'inspect4337Batch',
          call.data,
        );
        result = inspection.encodeFunctionResult('inspect4337Batch', [
          Array.from(items, () => true),
          Array.from(items, (item: { profile: string[] }) =>
            this.nonce(item.profile[0], height),
          ),
        ]);
      }
    } else if (
      method === 'eth_call' &&
      typeof call?.data === 'string' &&
      call.data.startsWith(nonce.getFunction('getNonce')!.selector)
    ) {
      const [sender] = nonce.decodeFunctionData('getNonce', call.data);
      result = nonce.encodeFunctionResult('getNonce', [
        this.nonce(
          String(sender),
          params[1] === 'latest' ? this.head : BigInt(String(params[1])),
        ),
      ]);
    } else if (
      method === 'eth_call' &&
      typeof call?.data === 'string' &&
      call.data.startsWith(deposit.getFunction('balanceOf')!.selector)
    ) {
      result = deposit.encodeFunctionResult('balanceOf', [
        this.balanceAt(
          params[1] === 'latest' ? this.head : BigInt(String(params[1])),
        ),
      ]);
    } else if (method === 'eth_getLogs') {
      if (
        typeof call?.fromBlock !== 'string' ||
        typeof call.toBlock !== 'string' ||
        !Array.isArray(call.topics) ||
        typeof call.topics[1] !== 'string'
      )
        return error(-32602, 'Invalid log filter');
      const from = BigInt(call.fromBlock),
        to = BigInt(call.toBlock);
      if (to - from + 1n > 200n) {
        this.count('log-range-limit');
        return error(35, 'Block range limit exceeded');
      }
      const op = this.operations.get(call.topics[1]);
      result =
        op?.height !== undefined && op.height >= from && op.height <= to
          ? this.evidence(op)!.logs.slice(1)
          : [];
    } else if (
      method === 'eth_getTransactionReceipt' ||
      method === 'eth_getTransactionByHash'
    ) {
      const op = this.transactions.get(String(params[0])),
        evidence = op && this.evidence(op);
      result = !evidence
        ? null
        : method === 'eth_getTransactionReceipt'
          ? evidence.receipt
          : evidence.transaction;
      if (
        this.faultsEnabled &&
        phase >= 48 &&
        phase < 52 &&
        endpoint === 'secondary' &&
        result &&
        method === 'eth_getTransactionReceipt'
      ) {
        this.count('receipt-disagreement');
        result = {
          ...(result as object),
          blockHash: this.hash('incorrect-receipt'),
        };
      }
    } else {
      const response = await this.fallback(
        endpoint === 'paymaster'
          ? this.config.paymaster.url
          : this.config.acceptance.rpcUrls[0],
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      );
      return { statusCode: response.status, body: await response.text() };
    }
    return json(result);
  }
}
