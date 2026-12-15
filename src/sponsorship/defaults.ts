import type { SafeWalletConfiguration } from './safe-wallet.js';
/** Safe 4337 0.3.0 artifact pins, with EntryPoint 0.9 on mainnets and retained 0.7 testnet deployments. */
export function defaultSafeWallet(
  genesisHash: string,
): SafeWalletConfiguration {
  const mainnet =
    genesisHash ===
    '0xf712aa9241cc24369b143cf6dce85f0902a9731e70d66818a3a5845b296c73dd'
      ? 'base'
      : genesisHash ===
          '0xd4e56740f876aef8c010b86a40d5f56745a118d0906a34e69aec8c0db1cb8fa3'
        ? 'ethereum'
        : undefined;
  return {
    profile: 'safe-only-4337-v1',
    genesisHash,
    entryPoint: mainnet
      ? {
          address: '0x433709009B8330FDa32311DF1C2AFA402eD8D009',
          codeHash:
            mainnet === 'base'
              ? '0x826b7ec542db9f3345234a25c2a6330a61f99483dedb6e6709928cc97e4e4d5d'
              : '0x14ee3fe0191de027aecf20ffd7dbd985f5023b898fa429485d2dfe2286b42750',
        }
      : {
          address: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
          codeHash:
            '0x8db5ff695839d655407cc8490bb7a5d82337a86a6b39c3f0258aa6c3b582fc58',
        },
    module: mainnet
      ? {
          address: '0x2Ece7C077538029104B6559a4604d069ce93B00B',
          codeHash:
            '0x9d6cfd951543cc7cf7ec561321a2106f03bb9cb56a5203917f708bab1cfaa7ef',
        }
      : {
          address: '0x75cf11467937ce3F2f357CE24ffc3DBF8fD5c226',
          codeHash:
            '0x2aea997c4e3cf0e2f333025372e219abcfde81c21fc2f8fb066414a5685dd3e0',
        },
    bundlerAuthorization: { env: 'SAFE_WALLET_BUNDLER_AUTHORIZATION' },
    runtimeDirectory: '.provider-data/bundler',
    maximumSetupCostWei: '250000000000000',
    executorBalanceWei: '30000000000000',
    paymasterDepositWei: '60000000000000',
  };
}
