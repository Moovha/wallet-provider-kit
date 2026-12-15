import {
  initialSafeOwnerPolicy,
  normalizeSafeOwnerPolicy,
  normalizeSafeOwners,
  sameSafeOwners,
  prepareSafeOwnerChange,
} from './owner-policy.js';
import { etherscanEndpoint } from '../execution/etherscan.js';
import { canonicalHash } from '../domain/canonical.js';
import { RpcEndpointPool } from '../execution/rpc-pool.js';
import { allowsEmptyRecipientCode } from '../execution/approved-calls.js';
import { vaultInterface } from '../execution/operation-interfaces.js';
import { Interface, keccak256, toQuantity, zeroPadValue } from 'ethers';
import { RpcReader } from '../execution/chain.js';
import { readSafe4337State } from '../execution/safe-state-reader.js';
import {
  safeInterface,
  proxyImplementationSlot,
  type ApprovedCallIntent,
  type PinnedContract,
} from '../execution/approved-calls.js';
import { WalletProviderError } from '../domain/signing.js';
import {
  operationAddress,
  operationQuantity,
  normalizeUserOperationDomainV07,
  type UserOperationDomainV07,
} from './user-operation.js';

const moduleInterface = new Interface([
  'function SUPPORTED_ENTRYPOINT() view returns(address)',
]);
const entryInterface = new Interface([
  'function getNonce(address sender,uint192 key) view returns(uint256)',
]);
const sentinel = '0x0000000000000000000000000000000000000001';
export interface Safe4337Acceptance {
  profile: 'safe-4337-module-0.3.0-v07';
  domain: UserOperationDomainV07;
  entryPoint: PinnedContract;
  module: PinnedContract;
  paymaster: PinnedContract;
  genesisHash: string;
  rpcUrls: string[];
  rpcVerification?: 'single' | 'quorum';
  aggregateReads?: boolean;
  observationRpcUrls?: string[];
}
/** Independent chain reads at a common block. Checks only the accepted ERC-4337 account configuration. */
export class Safe4337Verifier {
  private readonly config: Safe4337Acceptance;
  private readonly readers: RpcReader[];
  private readonly pool?: RpcEndpointPool;
  private readonly proofs = new Map<
    string,
    { nonce: string; expiresAt: number }
  >();
  constructor(
    config: Safe4337Acceptance,
    request: typeof fetch = fetch,
    private readonly headMode: 'shared' | 'fresh' = 'shared',
  ) {
    try {
      this.config = structuredClone(config);
      const c = this.config;
      normalizeUserOperationDomainV07(c.domain);
      if (
        (c.aggregateReads !== undefined &&
          typeof c.aggregateReads !== 'boolean') ||
        c.profile !== 'safe-4337-module-0.3.0-v07' ||
        (c.observationRpcUrls !== undefined &&
          (!Array.isArray(c.observationRpcUrls) ||
            c.observationRpcUrls.length + c.rpcUrls.length > 3 ||
            c.observationRpcUrls.some((url) => {
              const explorer = etherscanEndpoint(url);
              return (
                !explorer ||
                BigInt(explorer.searchParams.get('chainid')!) !==
                  BigInt(c.domain.chainId)
              );
            }))) ||
        c.entryPoint.address.toLowerCase() !==
          c.domain.entryPoint.toLowerCase() ||
        !/^0x[0-9a-f]{64}$/.test(c.genesisHash) ||
        (c.rpcVerification !== undefined &&
          !['single', 'quorum'].includes(c.rpcVerification)) ||
        (c.rpcVerification === 'single'
          ? c.rpcUrls.length < 1 || c.rpcUrls.length > 3
          : c.rpcUrls.length !== 2) ||
        new Set(c.rpcUrls.map((url) => new URL(url).origin)).size !==
          c.rpcUrls.length ||
        new Set(
          [c.entryPoint, c.module, c.paymaster].map((p) =>
            p.address.toLowerCase(),
          ),
        ).size !== 3
      )
        throw new WalletProviderError('wallet_provider_configuration');
      this.readers = c.rpcUrls.map(
        (url) =>
          new RpcReader(
            url,
            request,
            c.rpcVerification === 'single' ? 4 : 1,
            c.rpcVerification === 'single' && headMode === 'shared',
            c.rpcVerification === 'single' ? 'endpoint-failover' : 'bounded',
          ),
      );
      if (c.rpcVerification === 'single')
        this.pool = new RpcEndpointPool(c.rpcUrls, request, true);
    } catch {
      throw new WalletProviderError('wallet_provider_configuration');
    }
  }
  /** Read owners at a common canonical block; this observation alone authorizes no effects. */
  async observeOwners(account: string) {
    operationAddress(account);
    if (this.pool)
      return this.pool.run(
        (endpoint) =>
          this.observeOwnersAt(account, [
            this.readers[this.config.rpcUrls.indexOf(endpoint)],
          ]),
        ['genesis'],
      );
    return this.observeOwnersAt(account, this.readers);
  }
  private async observeOwnersAt(account: string, readers: RpcReader[]) {
    const heads = await Promise.all(
      readers.map(async (r) => {
        const chain = await r.call('eth_chainId', []);
        const genesis = (await r.call('eth_getBlockByNumber', [
          '0x0',
          false,
        ])) as { hash: string };
        const head = (await r.call('eth_getBlockByNumber', [
          'latest',
          false,
        ])) as { number: string; hash: string };
        if (
          BigInt(String(chain)) !== BigInt(this.config.domain.chainId) ||
          genesis.hash !== this.config.genesisHash
        )
          throw new WalletProviderError('wallet_authorization_denied');
        return BigInt(operationQuantity(head.number, 256));
      }),
    );
    const tag = toQuantity(heads.reduce((a, b) => (a < b ? a : b)));
    const values = await Promise.all(
      readers.map(async (r) => {
        const block = (await r.call('eth_getBlockByNumber', [tag, false])) as {
          hash: string;
        };
        const call = async (name: string) =>
          safeInterface.decodeFunctionResult(
            name,
            String(
              await r.call('eth_call', [
                { to: account, data: safeInterface.encodeFunctionData(name) },
                tag,
              ]),
            ),
          )[0];
        const [owners, threshold] = await Promise.all([
          call('getOwners'),
          call('getThreshold'),
        ]);
        const state = normalizeSafeOwners(
          Array.from(owners, String),
          Number(threshold),
        );
        const after = (await r.call('eth_getBlockByNumber', [tag, false])) as {
          hash: string;
        };
        if (!/^0x[0-9a-f]{64}$/.test(block.hash) || after.hash !== block.hash)
          throw new WalletProviderError('wallet_authorization_denied');
        return { ...state, blockNumber: tag, blockHash: block.hash };
      }),
    );
    if (
      values.some(
        (v) =>
          v.blockHash !== values[0].blockHash ||
          !sameSafeOwners(v, values[0]) ||
          v.owners.join(',') !== values[0].owners.join(','),
      )
    )
      throw new WalletProviderError('wallet_authorization_denied');
    return values[0];
  }
  /** Advisory nonce preparation only. Admission must still verify the complete account proof. */
  async prepareNonce(account: string): Promise<string> {
    operationAddress(account);
    const read = async (reader: RpcReader) => {
      const value = await reader.call('eth_call', [
        {
          to: this.config.entryPoint.address,
          data: entryInterface.encodeFunctionData('getNonce', [account, 0]),
        },
        'latest',
      ]);
      try {
        const nonce = entryInterface.decodeFunctionResult(
          'getNonce',
          String(value),
        )[0];
        if (nonce < 0n || nonce >= 2n ** 64n) throw new Error();
        return nonce.toString();
      } catch {
        throw new WalletProviderError('wallet_provider_response');
      }
    };
    if (this.pool)
      return this.pool.run((endpoint) =>
        read(this.readers[this.config.rpcUrls.indexOf(endpoint)]),
      );
    const nonces = await Promise.all(this.readers.map(read));
    if (nonces.some((nonce) => nonce !== nonces[0]))
      throw new WalletProviderError('wallet_authorization_denied');
    return nonces[0];
  }

  async verify(
    intent: Pick<
      ApprovedCallIntent,
      'account' | 'multiSend' | 'calls' | 'contracts' | 'nativeRecipients'
    > &
      Partial<Pick<ApprovedCallIntent, 'adapterInput' | 'effects' | 'input'>>,
    owner: string,
    nonce?: string,
  ) {
    if (this.pool)
      return this.pool.run(
        (endpoint) =>
          this.verifyAt(intent, owner, nonce, [
            this.readers[this.config.rpcUrls.indexOf(endpoint)],
          ]),
        this.config.aggregateReads
          ? ['genesis', 'state-overrides']
          : ['genesis'],
      );
    return this.verifyAt(intent, owner, nonce, this.readers);
  }
  private async verifyAt(
    intent: Parameters<Safe4337Verifier['verify']>[0],
    owner: string,
    nonce: string | undefined,
    readers: RpcReader[],
  ) {
    intent = structuredClone(intent);
    const config = this.config;
    try {
      const heads = await Promise.all(
        readers.map(async (r) => {
          const verifyGenesis = async () => {
            const genesis = (await r.call('eth_getBlockByNumber', [
              '0x0',
              false,
            ])) as { hash: string };
            if (genesis?.hash !== config.genesisHash) throw new Error();
          };
          const [chain, head] = await Promise.all([
            config.aggregateReads
              ? r.feed('eth_chainId', [])
              : r.call('eth_chainId', []),
            (config.aggregateReads && this.headMode === 'shared'
              ? r.feed('eth_getBlockByNumber', ['latest', false])
              : r.call('eth_getBlockByNumber', ['latest', false])) as Promise<{
              number: string;
              hash: string;
            }>,
            config.rpcVerification === 'single'
              ? r.verifyGenesis(config.genesisHash, verifyGenesis)
              : verifyGenesis(),
          ]);
          if (chain !== config.domain.chainId) throw new Error();
          if (!/^0x[0-9a-f]{64}$/.test(head.hash)) throw new Error();
          return {
            number: BigInt(operationQuantity(head.number, 256)),
            hash: head.hash,
          };
        }),
      );
      const height = heads.reduce((a, b) =>
        a.number < b.number ? a : b,
      ).number;
      const tag = toQuantity(height);
      const ownerPolicy = normalizeSafeOwnerPolicy(
        intent.account.ownerPolicy ?? initialSafeOwnerPolicy(owner),
      );
      if (ownerPolicy.providerSigner !== owner.toLowerCase()) throw new Error();
      const administration = intent.input?.kind === 'owner-change';
      if (administration) {
        const input = intent.input! as Extract<
          ApprovedCallIntent['input'],
          { kind: 'owner-change' }
        >;
        const expected = prepareSafeOwnerChange(ownerPolicy, input.change);
        if (
          input.expected_policy_revision !== ownerPolicy.revision ||
          intent.calls.length !== 1 ||
          intent.calls[0].to.toLowerCase() !==
            intent.account.address.toLowerCase() ||
          intent.calls[0].value !== '0' ||
          intent.calls[0].data !== expected.data
        )
          throw new Error();
      }
      const protectedAddresses = [
        config.entryPoint,
        config.module,
        config.paymaster,
        intent.account,
        intent.account.singleton,
        intent.multiSend,
      ].map((p) => p.address.toLowerCase());
      if (
        intent.calls.some(
          (c) =>
            protectedAddresses.includes(c.to.toLowerCase()) &&
            !(
              administration &&
              c.to.toLowerCase() === intent.account.address.toLowerCase()
            ),
        )
      )
        throw new Error();
      const values = await Promise.all(
        readers.map(async (r) => {
          const head = heads[readers.indexOf(r)];
          const block =
            head.number === height
              ? { hash: head.hash, number: tag }
              : ((await r.call('eth_getBlockByNumber', [tag, false])) as {
                  hash: string;
                  number: string;
                });
          if (!/^0x[0-9a-f]{64}$/.test(block?.hash) || block.number !== tag)
            throw new Error();
          const proofKey = canonicalHash([
            this.readers.indexOf(r),
            tag,
            block.hash,
            owner.toLowerCase(),
            intent.account,
            intent.multiSend,
            intent.contracts,
            intent.nativeRecipients ?? [],
            intent.adapterInput ?? null,
            intent.effects ?? [],
          ]);
          const cached =
            config.rpcVerification === 'single'
              ? this.proofs.get(proofKey)
              : undefined;
          if (cached && cached.expiresAt > Date.now()) {
            if (nonce !== undefined && BigInt(cached.nonce) !== BigInt(nonce))
              throw new Error();
            return { hash: block.hash, nonce: cached.nonce };
          }
          let verifiedNonce: string;
          if (intent.adapterInput?.kind === 'vault-deposit') {
            if (!intent.effects || intent.effects.length !== 2)
              throw new Error();
            const result = await r.call('eth_call', [
              {
                to: intent.effects[1].token,
                data: vaultInterface.encodeFunctionData('asset'),
              },
              tag,
            ]);
            if (
              String(
                vaultInterface.decodeFunctionResult('asset', String(result))[0],
              ).toLowerCase() !== intent.effects[0].token.toLowerCase()
            )
              throw new Error();
          }
          if (
            config.aggregateReads &&
            ownerPolicy.owners.length === 1 &&
            ownerPolicy.threshold === 1
          ) {
            const roots = [
              config.entryPoint,
              config.module,
              config.paymaster,
              intent.account,
              intent.account.singleton,
              intent.multiSend,
              ...intent.contracts,
            ];
            const pins: PinnedContract[] = [];
            const storage: Promise<void>[] = [];
            const add = (pin: PinnedContract) => {
              operationAddress(pin.address);
              if (!/^0x[0-9a-f]{64}$/.test(pin.codeHash)) throw new Error();
              pins.push(pin);
              if (pin.implementation) {
                storage.push(
                  r
                    .call('eth_getStorageAt', [
                      pin.address,
                      proxyImplementationSlot(pin),
                      tag,
                    ])
                    .then((slot) => {
                      if (
                        slot !==
                        zeroPadValue(
                          pin.implementation!.address,
                          32,
                        ).toLowerCase()
                      )
                        throw new Error();
                    }),
                );
                add(pin.implementation);
              }
            };
            roots.forEach(add);
            const [currentNonce] = await Promise.all([
              readSafe4337State(
                r,
                intent.account,
                owner,
                config,
                pins,
                tag,
                pins.map((p) => allowsEmptyRecipientCode(intent, p.address)),
              ),
              ...storage,
            ]);
            if (nonce !== undefined && BigInt(currentNonce) !== BigInt(nonce))
              throw new Error();
            verifiedNonce = currentNonce;
          } else {
            const pin = async (p: PinnedContract) => {
              operationAddress(p.address);
              if (!/^0x[0-9a-f]{64}$/.test(p.codeHash)) throw new Error();
              const code = await r.call('eth_getCode', [p.address, tag]);
              if (
                typeof code !== 'string' ||
                (code === '0x' &&
                  !allowsEmptyRecipientCode(intent, p.address)) ||
                keccak256(code) !== p.codeHash
              )
                throw new Error();
              if (p.implementation) {
                const slot = await r.call('eth_getStorageAt', [
                  p.address,
                  proxyImplementationSlot(p),
                  tag,
                ]);
                if (
                  slot !==
                  zeroPadValue(p.implementation.address, 32).toLowerCase()
                )
                  throw new Error();
                await pin({
                  address: p.implementation.address,
                  codeHash: p.implementation.codeHash,
                });
              }
            };
            await Promise.all(
              [
                config.entryPoint,
                config.module,
                config.paymaster,
                intent.account,
                intent.account.singleton,
                intent.multiSend,
                ...intent.contracts,
              ].map(pin),
            );
            const call = async (name: string, args: unknown[] = []) =>
              safeInterface.decodeFunctionResult(
                name,
                String(
                  await r.call('eth_call', [
                    {
                      to: intent.account.address,
                      data: safeInterface.encodeFunctionData(name, args),
                    },
                    tag,
                  ]),
                ),
              );
            const [
              owners,
              threshold,
              version,
              singleton,
              modules,
              handler,
              guard,
              entry,
              entryNonce,
            ] = await Promise.all([
              call('getOwners'),
              call('getThreshold'),
              call('VERSION'),
              call('masterCopy'),
              call('getModulesPaginated', [sentinel, 2]),
              r.call('eth_getStorageAt', [
                intent.account.address,
                keccak256(
                  new TextEncoder().encode('fallback_manager.handler.address'),
                ),
                tag,
              ]),
              r.call('eth_getStorageAt', [
                intent.account.address,
                keccak256(
                  new TextEncoder().encode('guard_manager.guard.address'),
                ),
                tag,
              ]),
              r.call('eth_call', [
                {
                  to: config.module.address,
                  data: moduleInterface.encodeFunctionData(
                    'SUPPORTED_ENTRYPOINT',
                  ),
                },
                tag,
              ]),
              r.call('eth_call', [
                {
                  to: config.entryPoint.address,
                  data: entryInterface.encodeFunctionData('getNonce', [
                    intent.account.address,
                    0,
                  ]),
                },
                tag,
              ]),
            ]);
            if (
              !sameSafeOwners(
                normalizeSafeOwners(
                  Array.from(owners[0], String),
                  Number(threshold[0]),
                ),
                ownerPolicy,
              ) ||
              version[0] !== '1.4.1' ||
              singleton[0].toLowerCase() !==
                intent.account.singleton.address.toLowerCase() ||
              modules[0].length !== 1 ||
              modules[0][0].toLowerCase() !==
                config.module.address.toLowerCase() ||
              modules[1].toLowerCase() !== sentinel ||
              handler !==
                zeroPadValue(config.module.address, 32).toLowerCase() ||
              guard !== zeroPadValue('0x00', 32) ||
              moduleInterface
                .decodeFunctionResult('SUPPORTED_ENTRYPOINT', String(entry))[0]
                .toLowerCase() !== config.domain.entryPoint.toLowerCase() ||
              entryInterface.decodeFunctionResult(
                'getNonce',
                String(entryNonce),
              )[0] >=
                2n ** 64n ||
              (nonce !== undefined &&
                entryInterface.decodeFunctionResult(
                  'getNonce',
                  String(entryNonce),
                )[0] !== BigInt(nonce))
            )
              throw new Error();
            verifiedNonce = entryInterface
              .decodeFunctionResult('getNonce', String(entryNonce))[0]
              .toString();
          }
          // Reject a reorg that occurred while reading this accepted account profile.
          const after = (await r.call('eth_getBlockByNumber', [
            tag,
            false,
          ])) as { hash: string };
          if (after?.hash !== block.hash) throw new Error();
          const verified = {
            hash: block.hash,
            nonce: verifiedNonce,
          };
          if (config.rpcVerification === 'single') {
            this.proofs.delete(proofKey);
            this.proofs.set(proofKey, {
              nonce: verified.nonce,
              expiresAt: Date.now() + 60000,
            });
            while (this.proofs.size > 256)
              this.proofs.delete(this.proofs.keys().next().value!);
          }
          return verified;
        }),
      );
      if (
        values.some(
          (value) =>
            value.hash !== values[0].hash || value.nonce !== values[0].nonce,
        )
      )
        throw new Error();
      return values[0].nonce;
    } catch (error) {
      if (
        error instanceof WalletProviderError &&
        error.code === 'wallet_provider_unavailable'
      )
        throw error;
      throw new WalletProviderError('wallet_authorization_denied');
    }
  }
}
