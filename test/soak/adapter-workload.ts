import {
  AbiCoder,
  Interface,
  ZeroAddress,
  getAddress,
  solidityPacked,
} from 'ethers';

export const swapSignature =
  'execute((address,address,address,address,uint256,uint8,bytes,(uint256,uint256,uint256,uint48,uint48,uint16)))';
export const soakSwap = new Interface([
  'function execute((address tokenIn,address tokenOut,address sourceVault,address destinationVault,uint256 amount,uint8 protocol,bytes path,(uint256 assetsIn,uint256 assetsOut,uint256 amountOut,uint48 quotedAt,uint48 deadline,uint16 slippageBps) quote) request)',
  'event AtomicSwap(address indexed account,address indexed tokenIn,address indexed tokenOut,address sourceVault,address destinationVault,uint256 amountIn,uint256 assetsIn,uint256 assetsOut,uint256 amountOut)',
]);
export const soakApproval = new Interface([
  'function approve(address,uint256) returns(bool)',
]);

export function adapterCallTemplates(
  tokenIn: string,
  tokenOut: string,
  helper: string,
  intermediate: string,
) {
  const coder = AbiCoder.defaultAbiCoder();
  const amount = (1n << 240n) - 1n,
    quotedAt = 0xabcdefabcdefn,
    deadline = 0xfedcbafedcban;
  const pool = (a: string, b: string) => [
    ...[getAddress(a), getAddress(b)].sort((x, y) =>
      x.toLowerCase().localeCompare(y.toLowerCase()),
    ),
    3000,
    60,
    ZeroAddress,
  ];
  const paths = [
    solidityPacked(
      ['address', 'uint24', 'address', 'uint24', 'address'],
      [tokenIn, 500, intermediate, 3000, tokenOut],
    ),
    coder.encode(
      ['tuple(address,address,uint24,int24,address)[]'],
      [[pool(tokenIn, intermediate), pool(intermediate, tokenOut)]],
    ),
    coder.encode(
      ['tuple(address,address,bytes)[]'],
      [
        [
          [tokenIn, intermediate, coder.encode(['uint24'], [500])],
          [tokenOut, tokenOut, coder.encode(['int24'], [60])],
        ],
      ],
    ),
  ];
  const approval = (value: bigint) => ({
    to: tokenIn,
    value: '0x0',
    data: soakApproval.encodeFunctionData('approve', [helper, value]),
  });
  return paths.map((path, index) => [
    approval(0n),
    approval(amount),
    {
      to: helper,
      value: '0x0',
      data: soakSwap.encodeFunctionData('execute', [
        [
          tokenIn,
          tokenOut,
          ZeroAddress,
          ZeroAddress,
          amount,
          index + 3,
          path,
          [amount, amount, amount, quotedAt, deadline, 50],
        ],
      ]),
    },
    approval(0n),
  ]);
}
