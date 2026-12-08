import { SoakFixtureError } from './errors.js';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createServer as createHttpServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  writeFile,
  rm,
  stat,
  statfs,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  Contract,
  ContractFactory,
  Interface,
  JsonRpcProvider,
  FetchRequest,
  Wallet,
  ZeroAddress,
  keccak256,
  getBytes,
  type ContractTransactionResponse,
  type InterfaceAbi,
} from 'ethers';
import {
  resiliencePhase,
  underquoteCallGas,
  type ResilienceRate,
} from './resilience.js';
import { paymasterWithdrawalAmount } from './funding-audit.js';
import solc from 'solc';
import { generateCACertificate, getLocal } from 'mockttp';
import { bundlerStoreImage } from '../../src/sponsorship/images.js';
import {
  createLocalPaymasterTransport,
  localPaymasterDeployment,
  localPaymasterUrl,
  type LocalPaymasterAuthorization,
} from '../../src/sponsorship/local-paymaster.js';
import {
  safeSetupInterface,
  type SafeProvisioningConfiguration,
} from '../../src/provisioning/safe.js';
import { safeModuleSetup } from '../../src/provisioning/atomic-safe.js';
import type { Safe4337SigningConfiguration } from '../../src/sponsorship/signing.js';
import { operationIdentity, operationOrdinal } from './simulated-rpc.js';
import {
  signedUserOperationHash,
  type SignedUserOperationV07,
} from '../../src/sponsorship/bundler.js';
import { workloadFor } from './workloads.mjs';
import { queueMetrics } from './queue-metrics.js';
import { adapterCallTemplates, swapSignature } from './adapter-workload.js';

const execute = promisify(execFile);
const maximumAnvilSnapshots = 1024;
const denimMemorySnapshots = 64;
const denimResilienceMemorySnapshots = 512;
const denimEpochSlots = 16;
const filterOpsV07Selector = '0xfccb5ff6';
async function docker(...args: string[]) {
  try {
    return await execute('docker', args, {
      timeout: 120000,
      maxBuffer: 1024 * 1024,
    });
  } catch {
    throw new SoakFixtureError(
      'Offline Docker operation failed; inspect the dedicated test engine',
    );
  }
}
async function anvilListener(anvil: ChildProcess) {
  const output = anvil.stdout!;
  const lines = createInterface({ input: output, crlfDelay: Infinity });
  const close = () => lines.close();
  const timer = setTimeout(close, 45000);
  anvil.once('error', close);
  try {
    // Keep the fixture banner and all other output out of test logs.
    for await (const line of lines) {
      const match = /^Listening on 127\.0\.0\.1:([1-9]\d{0,4})$/.exec(line);
      if (match && Number(match[1]) <= 65535) return Number(match[1]);
    }
  } catch {
    // An early stream failure has the same sanitized startup diagnostic.
  } finally {
    clearTimeout(timer);
    anvil.off('error', close);
    lines.close();
    output.resume();
  }
  throw new SoakFixtureError('Offline Anvil did not bind a loopback listener');
}
async function eventually(work: () => Promise<void>) {
  const deadline = Date.now() + 45000;
  for (;;) {
    try {
      await work();
      return;
    } catch {
      if (Date.now() > deadline)
        throw new SoakFixtureError('Offline EVM stack did not become ready');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
async function artifact(name: string) {
  const provenance = JSON.parse(
    await readFile(resolve('test/fixtures/contracts/provenance.json'), 'utf8'),
  ) as { file: string; fixtureSha256: string }[];
  const bytes = await readFile(
    resolve('artifacts/integration-contracts', name + '.json'),
  );
  if (
    createHash('sha256').update(bytes).digest('hex') !==
    provenance.find((item) => item.file === name + '.json')?.fixtureSha256
  )
    throw new SoakFixtureError('Pinned integration artifact mismatch');
  return JSON.parse(bytes.toString()) as {
    abi: InterfaceAbi;
    bytecode: string;
  };
}
export async function evmStack(
  wallets: number,
  seed: number,
  blockSeconds: number,
  bundleMode: 'auto' | 'manual' = 'auto',
  options: {
    maximumBundleGas?: number;
    executorCount?: number;
    initialExecutorCount?: number;
    launcher?: 1 | 2;
    walletLimit?: number;
    adapterMix?: boolean;
    maximumTransferValue?: string;
    resilience?: boolean;
  } = {},
) {
  await docker('info', '--format', '{{.ServerVersion}}');
  await docker('image', 'inspect', 'wallet-provider-kit-bundler:integration');
  await mkdir('artifacts/soak', { recursive: true });
  const directory = await mkdtemp(resolve('artifacts/soak/evm-runtime-'));
  const anvilCache = join(directory, 'anvil-cache');
  const denim = blockSeconds === 0.2;
  const memoryHistoryBlocks = options.resilience
    ? denimResilienceMemorySnapshots
    : denimMemorySnapshots;
  const prefix = 'wpk-soak-' + randomUUID();
  let anvil: ChildProcess | undefined, provider: JsonRpcProvider | undefined;
  let blockClock: Worker | undefined;
  let blockClockFailed = false;
  let anvilClosed: Promise<void> | undefined;
  let proxy: ReturnType<typeof createHttpServer> | undefined;
  const tlsProxies: ReturnType<typeof getLocal>[] = [];
  let network = false,
    volume = false;
  const containers: string[] = [];
  const close = async () => {
    let failed = false;
    const attempt = async (work: () => unknown | Promise<unknown>) => {
      try {
        await work();
      } catch {
        failed = true;
      }
    };
    for (const name of [...containers].reverse())
      await attempt(() => docker('rm', '--force', name));
    if (network) await attempt(() => docker('network', 'rm', prefix));
    if (volume) await attempt(() => docker('volume', 'rm', prefix));
    for (const tlsProxy of tlsProxies) await attempt(() => tlsProxy.stop());
    await attempt(async () => {
      if (!proxy) return;
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy!.close(() => resolve()));
    });
    await attempt(() => blockClock?.terminate());
    await attempt(() => provider?.destroy());
    await attempt(async () => {
      if (anvil?.pid && anvil.exitCode === null && anvil.signalCode === null)
        anvil.kill('SIGTERM');
      await anvilClosed;
    });
    await attempt(() => rm(directory, { recursive: true, force: true }));
    if (failed) throw new SoakFixtureError('Offline EVM stack cleanup failed');
  };
  let phase = 'node-start';
  try {
    await mkdir(anvilCache, { mode: 0o700 });
    anvil = spawn(
      process.execPath,
      [
        resolve('node_modules/@foundry-rs/anvil/bin.mjs'),
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--chain-id',
        '84532',
        '--base-fee',
        options.launcher ? '100000000' : '0',
        '--gas-price',
        '1',
        '--cache-path',
        anvilCache,
        ...(denim
          ? [
              '--no-mining',
              '--prune-history',
              String(memoryHistoryBlocks),
              '--slots-in-an-epoch',
              String(denimEpochSlots),
            ]
          : ['--max-persisted-states', String(maximumAnvilSnapshots)]),
      ],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TARGET_TOOL: 'anvil',
        },
      },
    );
    // The npm wrapper forwards signals and exits before its native child does.
    anvilClosed = new Promise<void>((resolve) => anvil!.once('close', resolve));
    const origin = 'http://127.0.0.1:' + (await anvilListener(anvil));
    await eventually(async () => {
      const response = await fetch(origin, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_chainId',
          params: [],
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (((await response.json()) as { result: string }).result !== '0x14a34')
        throw new SoakFixtureError();
    });
    const connection = new FetchRequest(origin);
    connection.timeout = 10000;
    provider = new JsonRpcProvider(connection, 84532, {
      staticNetwork: true,
      batchMaxCount: 1,
      cacheTimeout: -1,
      ...(denim ? { pollingInterval: 100 } : {}),
    });
    await provider.send('anvil_setLoggingEnabled', [false]);
    if (denim) {
      // Interval mining overrides Anvil's configured memory history limit.
      blockClock = new Worker(new URL('./anvil-clock.mjs', import.meta.url), {
        workerData: { origin, blockMilliseconds: blockSeconds * 1000 },
      });
      blockClock.on('error', () => {
        blockClockFailed = true;
      });
      await once(blockClock, 'message');
    }
    const rpc = provider,
      funder = await rpc.getSigner(0),
      owner = Wallet.createRandom(),
      executors = Array.from(
        { length: options.launcher ? 1 : (options.executorCount ?? 1) },
        () => Wallet.createRandom(),
      ),
      executor = executors[0],
      utility = Wallet.createRandom(),
      paymasterSigner = Wallet.createRandom();
    const deploy = async (name: string, args: unknown[] = []) => {
      const a = await artifact(name);
      const c = await new ContractFactory(a.abi, a.bytecode, funder).deploy(
        ...args,
      );
      await c.waitForDeployment();
      return new Contract(await c.getAddress(), a.abi, funder);
    };
    phase = 'workload-contract-deployment';
    const compiled = JSON.parse(
      solc.compile(
        JSON.stringify({
          language: 'Solidity',
          sources: {
            'SoakCounter.sol': {
              content: await readFile(
                resolve('test/soak/SoakCounter.sol'),
                'utf8',
              ),
            },
          },
          settings: {
            evmVersion: 'paris',
            outputSelection: {
              '*': {
                '*': [
                  'abi',
                  'evm.bytecode.object',
                  'evm.deployedBytecode.object',
                ],
              },
            },
          },
        }),
      ),
    );
    if (
      (compiled.errors ?? []).some(
        (error: { severity: string }) => error.severity === 'error',
      )
    )
      throw new SoakFixtureError('Offline workload contract did not compile');
    const counterArtifact = compiled.contracts['SoakCounter.sol'].SoakCounter;
    if (options.launcher) {
      const oracle = compiled.contracts['SoakCounter.sol'].SoakL1FeeOracle;
      await rpc.send('anvil_setCode', [
        '0x420000000000000000000000000000000000000f',
        '0x' + oracle.evm.deployedBytecode.object,
      ]);
    }
    const target = await new ContractFactory(
      counterArtifact.abi,
      '0x' + counterArtifact.evm.bytecode.object,
      funder,
    ).deploy(seed);
    await target.waitForDeployment();
    const counter = new Contract(
      await target.getAddress(),
      counterArtifact.abi,
      funder,
    );
    const liquidity = 10n ** 18n;
    const deployFixture = async (name: string, args: string[] = []) => {
      const artifact = compiled.contracts['SoakCounter.sol'][name];
      const contract = await new ContractFactory(
        artifact.abi,
        '0x' + artifact.evm.bytecode.object,
        funder,
      ).deploy(...args);
      await contract.waitForDeployment();
      return new Contract(await contract.getAddress(), artifact.abi, funder);
    };
    const swapInput = options.adapterMix
      ? await deployFixture('SoakToken')
      : undefined;
    const swapOutput = options.adapterMix
      ? await deployFixture('SoakToken')
      : undefined;
    const swap =
      swapInput && swapOutput
        ? await deployFixture('SoakSwap', [
            await swapInput.getAddress(),
            await swapOutput.getAddress(),
            await counter.getAddress(),
          ])
        : undefined;
    if (swap && swapOutput)
      await (await swapOutput.mint(await swap.getAddress(), liquidity)).wait();
    const transferToken = options.maximumTransferValue
      ? await deployFixture('SoakToken')
      : undefined;
    const entry = await deploy('EntryPoint'),
      singleton = await deploy('Safe'),
      factory = await deploy('SafeProxyFactory'),
      multiSend = await deploy('MultiSendCallOnly'),
      setup = await deploy('SafeModuleSetup');
    const entryAddress = await entry.getAddress(),
      module = await deploy('Safe4337Module', [entryAddress]),
      moduleAddress = await module.getAddress(),
      singletonAddress = await singleton.getAddress();
    const initializer = safeSetupInterface.encodeFunctionData('setup', [
      [owner.address],
      1,
      await setup.getAddress(),
      new Interface(['function enableModules(address[])']).encodeFunctionData(
        'enableModules',
        [[moduleAddress]],
      ),
      moduleAddress,
      ZeroAddress,
      0,
      ZeroAddress,
    ]);
    phase = 'safe-deployment';
    const safeAddresses: string[] = [];
    for (let i = 0; i < wallets; i++) {
      const address: string = await factory.createProxyWithNonce.staticCall(
        singletonAddress,
        initializer,
        i,
      );
      await (
        await factory.createProxyWithNonce(singletonAddress, initializer, i)
      ).wait();
      await (
        await funder.sendTransaction({ to: address, value: 10n ** 18n })
      ).wait();
      if (swapInput) await (await swapInput.mint(address, liquidity)).wait();
      if (i === 0 && transferToken)
        await (await transferToken.mint(address, liquidity)).wait();
      safeAddresses.push(address);
    }
    phase = 'paymaster-deployment-and-funding';
    const paymasterController = options.resilience
      ? await deployFixture('SoakPaymasterController')
      : undefined;
    const paymasterOwner = await (paymasterController ?? funder).getAddress();
    const plan = localPaymasterDeployment(
      entryAddress,
      paymasterOwner,
      paymasterOwner,
      paymasterSigner.address,
    );
    const receipt = await (
      await funder.sendTransaction({ data: plan.data })
    ).wait();
    const paymasterAddress = receipt!.contractAddress!,
      initialDeposit = 10n ** 21n;
    await (
      await entry.depositTo(paymasterAddress, { value: initialDeposit })
    ).wait();
    for (const { address } of [...executors, utility]) {
      await (
        await funder.sendTransaction({ to: address, value: 10n ** 20n })
      ).wait();
    }
    const pin = async (address: string) => ({
      address,
      codeHash: keccak256(await rpc.getCode(address)),
    });
    const transfers =
      transferToken && options.maximumTransferValue
        ? {
            token: transferToken,
            recipient: Wallet.createRandom().address.toLowerCase(),
            maximumValue: options.maximumTransferValue,
            authority: {
              target: await pin(await transferToken.getAddress()),
              signature: 'transfer(address,uint256)',
            },
          }
        : undefined;
    const adapter =
      swapInput && swapOutput && swap
        ? {
            input: swapInput,
            output: swapOutput,
            swap,
            liquidity,
            calls: adapterCallTemplates(
              await swapInput.getAddress(),
              await swapOutput.getAddress(),
              await swap.getAddress(),
              await counter.getAddress(),
            ),
            authority: [
              {
                target: await pin(await swapInput.getAddress()),
                signature: 'approve(address,uint256)',
              },
              {
                target: await pin(await swap.getAddress()),
                signature: swapSignature,
              },
            ],
          }
        : undefined;
    const singletonPin = await pin(singletonAddress);
    const accounts = await Promise.all(
      safeAddresses.map(async (address) => ({
        ...(await pin(address)),
        singleton: singletonPin,
      })),
    );
    let provisioning: SafeProvisioningConfiguration | undefined;
    if (options.walletLimit !== undefined) {
      const setupCode = await rpc.getCode(await setup.getAddress());
      if (keccak256(setupCode) !== safeModuleSetup.codeHash)
        throw new SoakFixtureError('Offline Safe setup pin mismatch');
      await rpc.send('anvil_setCode', [safeModuleSetup.address, setupCode]);
      provisioning = {
        profile: 'safe-1.4.1',
        factory: await pin(await factory.getAddress()),
        singleton: singletonPin,
        proxyCodeHash: accounts[0].codeHash,
        maxValiditySeconds: 120,
      };
    }
    const acceptance: Safe4337SigningConfiguration['acceptance'] = {
      profile: 'safe-4337-module-0.3.0-v07',
      domain: {
        chainId: '0x14a34',
        entryPointVersion: '0.7',
        entryPoint: entryAddress,
      },
      entryPoint: await pin(entryAddress),
      module: await pin(moduleAddress),
      paymaster: await pin(paymasterAddress),
      genesisHash: (await rpc.getBlock(0))!.hash!,
      rpcUrls: [
        'https://primary.example.test',
        'https://secondary.example.test',
      ],
      rpcVerification: 'single',
      aggregateReads: true,
    };
    const methods: Record<string, number> = {};
    const launcherResponses: Record<string, number> = {};
    let onBalanceRead: (() => Promise<void>) | undefined;
    let onBundleSimulation:
      { run(): Promise<void>; completed(): void } | undefined;
    let heldBroadcast:
      | { seen(hash: string): void; release: Promise<void>; forward: boolean }
      | undefined;
    proxy = createHttpServer(async (request, response) => {
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 1024 * 1024) throw new SoakFixtureError();
          chunks.push(Buffer.from(chunk));
        }
        const body = Buffer.concat(chunks).toString();
        const { method, params } = JSON.parse(body) as {
          method: string;
          params?: ({ data?: string } | string)[];
        };
        methods[method] = (methods[method] ?? 0) + 1;
        const calldata =
          method === 'eth_call' && typeof params?.[0] === 'object'
            ? params[0]?.data
            : undefined;
        if (calldata?.startsWith('0x70a08231')) {
          const run = onBalanceRead;
          onBalanceRead = undefined;
          await run?.();
        }
        const simulation = calldata?.startsWith(filterOpsV07Selector)
          ? onBundleSimulation
          : undefined;
        if (simulation) {
          onBundleSimulation = undefined;
          await simulation.run();
        }
        if (method === 'eth_sendRawTransaction' && heldBroadcast) {
          const held = heldBroadcast;
          heldBroadcast = undefined;
          const raw = params?.[0];
          if (typeof raw !== 'string') throw new SoakFixtureError();
          held.seen(keccak256(raw));
          await held.release;
          if (!held.forward) {
            response.writeHead(503).end('{}');
            return;
          }
        }
        const result = await fetch(origin, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(5000),
        });
        response.writeHead(result.status, {
          'content-type': 'application/json',
        });
        response.end(await result.text());
        simulation?.completed();
      } catch {
        response.writeHead(503).end('{}');
      }
    });
    proxy.listen(0, '0.0.0.0');
    await once(proxy, 'listening');
    const proxyPort = (proxy.address() as { port: number }).port;
    const launcherDirectory = options.launcher
      ? join(directory, 'published')
      : undefined;
    if (launcherDirectory) {
      const ca = await generateCACertificate();
      await mkdir(launcherDirectory, { mode: 0o700 });
      await writeFile(join(directory, 'rpc-ca.pem'), ca.cert, { mode: 0o600 });
      const count = options.resilience ? 2 : 1;
      for (let i = 0; i < count; i++) {
        const tlsProxy = getLocal({
          https: ca,
          recordTraffic: false,
          debug: false,
          suggestChanges: false,
        });
        tlsProxies.push(tlsProxy);
        await tlsProxy.start(0);
        await tlsProxy
          .forPost('/')
          .thenForwardTo('http://127.0.0.1:' + proxyPort);
      }
      acceptance.rpcUrls = tlsProxies.map(
        ({ port }) => 'https://host.docker.internal:' + port,
      );
    }
    phase = 'bundler-runtime';
    await docker(
      'network',
      'create',
      ...(process.platform === 'linux' ? ['--internal'] : []),
      prefix,
    );
    network = true;
    await docker('volume', 'create', prefix);
    volume = true;
    containers.push(prefix + '-store');
    await docker(
      'run',
      '--detach',
      '--name',
      prefix + '-store',
      '--network',
      prefix,
      '--mount',
      `type=volume,src=${prefix},dst=/data`,
      bundlerStoreImage,
      'valkey-server',
      '--appendonly',
      'yes',
      '--appendfsync',
      'always',
    );
    const { stdout: gateway } = await docker(
      'network',
      'inspect',
      '--format',
      '{{(index .IPAM.Config 0).Gateway}}',
      prefix,
    );
    const config = {
      entrypoints: entryAddress,
      'executor-private-keys': executors
        .slice(0, options.initialExecutorCount ?? executors.length)
        .map(({ privateKey }) => privateKey),
      'utility-private-key': utility.privateKey,
      'rpc-url': `http://host.docker.internal:${proxyPort}`,
      port: 3000,
      'bundle-mode': bundleMode,
      'enable-debug-endpoints': bundleMode === 'manual',
      'safe-mode': false,
      'refilling-wallets': false,
      'chain-type': 'default',
      'block-time': blockSeconds * 1000,
      'min-bundle-interval': 25,
      'max-bundle-interval': 100,
      'block-polling-interval': 250,
      'gas-price-refresh-interval': 0,
      'enable-horizontal-scaling': true,
      'enable-redis-receipt-cache': true,
      'redis-endpoint': `redis://${prefix}-store:6379`,
      'redis-key-prefix': prefix,
      'mempool-pop-batch-size': 10,
      'max-bundle-count': 1,
      ...(options.maximumBundleGas
        ? { 'max-gas-per-bundle': String(options.maximumBundleGas) }
        : {}),
      'mempool-max-queued-ops': 10,
      'max-resubmits': 3,
      'log-level': 'fatal',
      'flush-stuck-transactions-during-startup': false,
    };
    if (!launcherDirectory)
      await writeFile(join(directory, 'alto.json'), JSON.stringify(config), {
        mode: 0o600,
      });
    let bundlerUrl: string | undefined;
    const startContainer = (...command: string[]) =>
      docker(
        'run',
        '--detach',
        '--name',
        prefix + '-bundler',
        '--network',
        prefix,
        ...(process.platform === 'linux'
          ? ['--add-host', 'host.docker.internal:' + gateway.trim()]
          : []),
        ...(process.platform === 'linux'
          ? []
          : ['--publish', '127.0.0.1::3000']),
        '--mount',
        `type=bind,src=${directory},dst=/fixture,readonly`,
        ...command,
      );
    const waitForBundler = async (path = '', authorization?: string) => {
      let origin: string;
      if (process.platform === 'linux') {
        // Internal bridges retain host access without publishing a container port.
        const { stdout } = await docker(
          'inspect',
          '--format',
          `{{with index .NetworkSettings.Networks "${prefix}"}}{{.IPAddress}}{{end}}`,
          prefix + '-bundler',
        );
        const address = stdout.trim();
        if (
          !/^\d{1,3}(\.\d{1,3}){3}$/.test(address) ||
          address.split('.').some((part) => Number(part) > 255)
        )
          throw new SoakFixtureError('Missing offline bundler bridge address');
        origin = 'http://' + address + ':3000';
      } else {
        const { stdout } = await docker(
          'port',
          prefix + '-bundler',
          '3000/tcp',
        );
        const binding = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(stdout.trim());
        if (!binding || Number(binding[1]) > 65535)
          throw new SoakFixtureError(
            'Missing offline bundler loopback binding',
          );
        origin = 'http://' + binding[0];
      }
      await eventually(async () => {
        const response = await fetch(origin + path, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(authorization
              ? { authorization: 'Bearer ' + authorization }
              : {}),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'eth_supportedEntryPoints',
            params: [],
          }),
          signal: AbortSignal.timeout(5000),
        });
        const body = (await response.json()) as { result?: string[] };
        if (!body.result?.includes(entryAddress)) throw new SoakFixtureError();
      });
      bundlerUrl = origin;
    };
    if (!launcherDirectory) {
      await startContainer(
        '--entrypoint',
        'node',
        'wallet-provider-kit-bundler:integration',
        '/app/src/esm/cli/alto.js',
        'run',
        '--config',
        '/fixture/alto.json',
      );
      containers.push(prefix + '-bundler');
      await waitForBundler();
    }
    const maximumCostWei = '10000000000000000';
    let authorize:
      | ((
          request: LocalPaymasterAuthorization,
        ) => Promise<{ validAfter: string; validUntil: string } | null>)
      | undefined;
    let launcherApplicationId: string | undefined;
    let launcherReady: (() => Promise<void>) | undefined;
    let publishedExecutorAddresses: string[] | undefined;
    const base: typeof fetch = async (url, init) => {
      if (acceptance.rpcUrls.includes(String(url))) return fetch(origin, init);
      if (String(url) === 'https://bundler.example.test/rpc') {
        if (!bundlerUrl)
          throw new SoakFixtureError('Bundler fixture not ready');
        if (!launcherDirectory) return fetch(bundlerUrl, init);
        if (!launcherApplicationId)
          throw new SoakFixtureError('Launcher fixture not started');
        const { method } = JSON.parse(String(init?.body)) as { method: string };
        const response = await fetch(
          bundlerUrl + '/rpc/' + launcherApplicationId,
          {
            ...init,
            signal: init?.signal ?? AbortSignal.timeout(15000),
          },
        );
        const body = (await response
          .clone()
          .json()
          .catch(() => null)) as { error?: { code?: unknown } } | null;
        const code = body?.error?.code;
        const outcome =
          method +
          ':' +
          response.status +
          ':' +
          (typeof code === 'number' ? code : 'ok');
        launcherResponses[outcome] = (launcherResponses[outcome] ?? 0) + 1;
        return response;
      }
      throw new SoakFixtureError('Outbound network forbidden in EVM fixture');
    };
    const request = createLocalPaymasterTransport(
      {
        domain: acceptance.domain,
        paymaster: paymasterAddress,
        signer: paymasterSigner.address,
        maximumVerificationGas: '0x493e0',
        maximumPostOpGas: '0x186a0',
        maximumCostWei,
        l1FeeReserveWei: '0',
        authorize: (request) => authorize?.(request) ?? Promise.resolve(null),
        sign: (hash) => paymasterSigner.signMessage(getBytes(hash)),
      },
      base,
    );
    const gas = {
      callGasLimit: '0x493e0',
      verificationGasLimit: '0x7a120',
      preVerificationGas: '0x186a0',
      maxFeePerGas: '0x3b9aca00',
      maxPriorityFeePerGas: '0x3b9aca00',
    };
    phase = 'independent-block-clock';
    // The subsecond clock starts at launch. Whole-second fixtures deploy with instant mining.
    if (!denim) {
      await rpc.send('evm_setAutomine', [false]);
      await rpc.send('evm_setIntervalMining', [blockSeconds]);
    }
    return {
      owner,
      accounts,
      provisioning,
      walletLimit: options.walletLimit,
      acceptance,
      target: await pin(await counter.getAddress()),
      multiSend: await pin(await multiSend.getAddress()),
      request,
      gas,
      maximumCostWei,
      initialDeposit,
      provider: rpc,
      entry,
      counter,
      adapter,
      transfers,
      paymasterAddress,
      executor,
      executors,
      launcherDirectory,
      launcherExecutorCount: options.launcher,
      async anvilStorage() {
        if (blockClockFailed)
          throw new SoakFixtureError('Offline Anvil block clock failed');
        const [filesystem, entries] = await Promise.all([
          statfs(anvilCache),
          readdir(anvilCache, { recursive: true, withFileTypes: true }),
        ]);
        let snapshots = 0,
          allocatedBytes = 0;
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const file = await stat(join(entry.parentPath, entry.name)).catch(
            (error: NodeJS.ErrnoException) => {
              // Anvil can evict a snapshot between directory and file reads.
              if (error.code !== 'ENOENT') throw error;
            },
          );
          if (!file) continue;
          snapshots++;
          allocatedBytes += file.blocks * 512;
        }
        return {
          snapshots,
          maximumSnapshots: denim ? 0 : maximumAnvilSnapshots,
          memoryHistoryBlocks: denim ? memoryHistoryBlocks : null,
          allocatedBytes,
          availableBytes: filesystem.bavail * filesystem.bsize,
        };
      },
      executorAddresses: () =>
        publishedExecutorAddresses ?? executors.map(({ address }) => address),
      async fundWallet(address: string) {
        if (!provisioning)
          throw new SoakFixtureError('Offline wallet growth is disabled');
        await (
          await utility.connect(rpc).sendTransaction({
            to: address,
            value: 1000n,
          })
        ).wait();
        if (swapInput) await (await swapInput.mint(address, liquidity)).wait();
      },
      async fundLauncherSetup(address: string, amount = 10n ** 18n) {
        if (!launcherDirectory) throw new SoakFixtureError();
        await (
          await funder.sendTransaction({ to: address, value: amount })
        ).wait();
      },
      async startLauncher(applicationId: string, authorization: string) {
        if (!launcherDirectory) throw new SoakFixtureError();
        const publication = JSON.parse(
          await readFile(
            join(launcherDirectory, applicationId + '.json'),
            'utf8',
          ),
        ) as { executorKey: string; additionalExecutorKey?: string };
        publishedExecutorAddresses = [
          new Wallet(publication.executorKey).address,
        ];
        if (publication.additionalExecutorKey)
          publishedExecutorAddresses.push(
            new Wallet(publication.additionalExecutorKey).address,
          );
        if (
          publishedExecutorAddresses.length !== options.launcher ||
          publishedExecutorAddresses[0] !== executor.address
        )
          throw new SoakFixtureError(
            'Unexpected launcher executor publication',
          );
        await startContainer(
          '--env',
          'SAFE_WALLET_RUNTIME_DIRECTORY=/fixture/published',
          '--env',
          `BUNDLER_REDIS_URL=redis://${prefix}-store:6379`,
          '--env',
          'NODE_EXTRA_CA_CERTS=/fixture/rpc-ca.pem',
          'wallet-provider-kit-bundler:integration',
        );
        containers.push(prefix + '-bundler');
        const ready = () =>
          waitForBundler('/rpc/' + applicationId, authorization);
        await ready();
        launcherReady = ready;
        launcherApplicationId = applicationId;
      },
      launcherResponses,
      async queueResources() {
        const { stdout } = await execute(
          'docker',
          [
            'exec',
            prefix + '-store',
            'sh',
            '-c',
            'valkey-cli --raw INFO memory persistence && df -Pk /data',
          ],
          { timeout: 5000, maxBuffer: 64 * 1024 },
        ).catch(() => {
          throw new SoakFixtureError('Cannot sample offline queue storage');
        });
        return queueMetrics(stdout);
      },
      paymasterSigner,
      methods,
      blockSeconds,
      paymasterUrl: localPaymasterUrl,
      authorizeWith: (value: NonNullable<typeof authorize>) => {
        authorize = value;
      },
      async restartBundler(
        signal: 'KILL' | 'TERM' = 'KILL',
        settings?: { executorCount: number; expectFailure?: boolean },
      ) {
        const bundler = prefix + '-bundler';
        const { stdout: running } = await docker(
          'inspect',
          '--format',
          '{{.State.Running}}',
          bundler,
        );
        if (running.trim() === 'true') {
          await docker('kill', '--signal', signal, bundler);
          const { stdout } = await docker('wait', bundler);
          if (signal === 'TERM' && stdout.trim() !== '0')
            throw new SoakFixtureError('Bundler did not shut down gracefully');
        }
        if (settings)
          await writeFile(
            join(directory, 'alto.json'),
            JSON.stringify({
              ...config,
              'executor-private-keys': executors
                .slice(0, settings.executorCount)
                .map(({ privateKey }) => privateKey),
            }),
            { mode: 0o600 },
          );
        await docker('start', bundler);
        if (settings?.expectFailure) {
          const { stdout } = await docker('wait', bundler);
          if (stdout.trim() === '0')
            throw new SoakFixtureError(
              'Expected the offline bundler to refuse startup',
            );
        } else if (launcherReady) await launcherReady();
        else await waitForBundler();
      },
      async processingOperations() {
        const { stdout } = await docker(
          'exec',
          prefix + '-store',
          'valkey-cli',
          'SCARD',
          prefix + ':84532:' + entryAddress + ':processing:userOps',
        );
        return Number(stdout.trim());
      },
      holdNextBundleBroadcast(disposition: 'drop' | 'forward' = 'drop') {
        if (heldBroadcast) throw new SoakFixtureError('Broadcast already held');
        let seen: string | undefined;
        let release!: () => void;
        const hold = {
          seen: (hash: string) => {
            seen = hash;
          },
          forward: disposition === 'forward',
          release: new Promise<void>((resolve) => {
            release = resolve;
          }),
        };
        heldBroadcast = hold;
        return {
          async observed() {
            await eventually(async () => {
              if (!seen)
                throw new SoakFixtureError('Broadcast has not reached fixture');
            });
            return seen!;
          },
          release() {
            if (heldBroadcast === hold) heldBroadcast = undefined;
            release();
          },
        };
      },
      beforeNextBundleSimulation(run: () => Promise<void>) {
        if (onBundleSimulation)
          throw new SoakFixtureError('Bundle simulation already intercepted');
        let completed = false;
        onBundleSimulation = {
          run,
          completed: () => {
            completed = true;
          },
        };
        return () =>
          eventually(async () => {
            if (!completed)
              throw new SoakFixtureError('Bundle simulation has not completed');
          });
      },
      async removeLegacyNonceIndexes() {
        const pattern =
          prefix + ':84532:' + entryAddress + ':outstanding:sender:*';
        const { stdout } = await docker(
          'exec',
          prefix + '-store',
          'valkey-cli',
          'EVAL',
          'local keys = redis.call("KEYS", ARGV[1]); for _, key in ipairs(keys) do redis.call("DEL", key) end; return #keys',
          '0',
          pattern,
        );
        return Number(stdout.trim());
      },
      async failNextRequeueWrite() {
        const namespace = prefix + ':84532:' + entryAddress;
        const valkey = async (...args: string[]) =>
          (
            await docker('exec', prefix + '-store', 'valkey-cli', ...args)
          ).stdout.trim();
        const lane = await valkey('KEYS', namespace + ':outstanding:sender:*');
        if (
          !lane.startsWith(namespace + ':outstanding:sender:') ||
          lane.includes('\n')
        )
          throw new SoakFixtureError('Expected one fixture queue lane');
        let injected = false;
        onBalanceRead = async () => {
          if ((await valkey('SET', lane, 'fixture-blocked', 'NX')) !== 'OK')
            throw new SoakFixtureError(
              'Expected the fixture lane to be claimed',
            );
          injected = true;
        };
        return {
          async retained() {
            if (!injected)
              throw new SoakFixtureError('Queue write fault did not occur');
            return Number(
              await valkey('SCARD', namespace + ':processing:userOps'),
            );
          },
          async repair() {
            onBalanceRead = undefined;
            if (injected) await valkey('DEL', lane);
          },
        };
      },
      async setPaymasterDeposit(amount: bigint) {
        const balance = (await entry.balanceOf(paymasterAddress)) as bigint;
        if (amount < balance) {
          const paymaster = new Contract(
            paymasterAddress,
            ['function withdrawTo(address payable,uint256)'],
            funder,
          );
          await (
            await paymaster.withdrawTo(
              await funder.getAddress(),
              balance - amount,
            )
          ).wait();
        } else if (amount > balance)
          await (
            await entry.depositTo(paymasterAddress, { value: amount - balance })
          ).wait();
      },
      async drainPaymasterDeposit() {
        if (!paymasterController)
          throw new SoakFixtureError('Missing fixture paymaster controller');
        const transaction: ContractTransactionResponse =
          await paymasterController.drain(entryAddress, paymasterAddress);
        const receipt = await transaction.wait();
        if (!receipt || receipt.status !== 1)
          throw new SoakFixtureError('Missing paymaster withdrawal receipt');
        return {
          hash: receipt.hash,
          blockHash: receipt.blockHash,
          blockNumber: receipt.blockNumber,
          transactionIndex: receipt.index,
          amount: paymasterWithdrawalAmount(
            receipt.logs,
            entryAddress,
            paymasterAddress,
            receipt.from,
          ),
        };
      },
      close,
    };
  } catch (error) {
    await close();
    if (error instanceof SoakFixtureError) throw error;
    throw new SoakFixtureError('Offline EVM setup failed during ' + phase);
  }
}
export type EvmStack = Awaited<ReturnType<typeof evmStack>>;
type EvmRpcRequest = { id: unknown; method: string; params: unknown[] };

/** Real RPC forwarding and duplicate-dispatch accounting; no modeled chain responses. */
export class EvmRpc {
  readonly faults: Record<string, number> = {};
  readonly responseErrors: Record<string, number> = {};
  readonly blockReads: Record<string, number> = {};
  readonly operations = new Map<
    string,
    { sender: string; nonce: string } & ReturnType<typeof operationIdentity>
  >();
  readonly methods: Record<string, number> = {};
  private dropNextAcknowledgement = false;
  private resilience?: { start: number; end: number; rate: ResilienceRate };
  private quotaSecond = -1;
  private quotaRequests = 0;
  private primaryBusy = false;
  faultsEnabled = false;
  constructor(
    readonly stack: EvmStack,
    readonly seed: number,
    readonly loseAcknowledgements = false,
    readonly installed = false,
  ) {}
  count(name: string) {
    this.faults[name] = (this.faults[name] ?? 0) + 1;
  }
  loseNextBundlerAcknowledgement() {
    this.dropNextAcknowledgement = true;
  }
  scheduleResilience(start: number, seconds: number, rate: ResilienceRate) {
    this.resilience = { start, end: start + seconds * 1000, rate };
  }
  workload(_sender: string, data: string) {
    const identity = operationIdentity(data);
    const workload = workloadFor(identity.ordinal, this.seed);
    return identity.transfer && workload !== 'lost-reply' ? 'simple' : workload;
  }
  async respond(endpoint: string, body: EvmRpcRequest, authorization?: string) {
    const key = endpoint + ':' + body.method;
    this.methods[key] = (this.methods[key] ?? 0) + 1;
    const now = performance.now();
    const phase =
      this.resilience && now < this.resilience.end
        ? resiliencePhase(
            (now - this.resilience.start) / 1000,
            this.resilience.rate,
          )
        : undefined;
    if (
      phase === 'outage' &&
      (endpoint === 'primary' || endpoint === 'secondary')
    ) {
      this.count('rpc-outage-' + endpoint);
      return { statusCode: 503, body: '' };
    }
    if (phase === 'quota' && endpoint === 'primary') {
      const second = Math.floor(now / 1000);
      if (this.quotaSecond !== second) {
        this.quotaSecond = second;
        this.quotaRequests = 0;
      }
      if (++this.quotaRequests > 3) {
        this.count('rpc-quota');
        return { statusCode: 429, headers: { 'retry-after': '1' }, body: '' };
      }
    }
    if (phase === 'capacity' && endpoint === 'primary') {
      if (this.primaryBusy) {
        this.count('rpc-resource-limit');
        return { statusCode: 503, body: '' };
      }
      this.primaryBusy = true;
      try {
        await delay(120);
        return await this.forward(endpoint, body, authorization, false);
      } finally {
        this.primaryBusy = false;
      }
    }
    return this.forward(endpoint, body, authorization, phase === 'underquote');
  }
  private async forward(
    endpoint: string,
    body: EvmRpcRequest,
    authorization: string | undefined,
    underquote: boolean,
  ) {
    const key = endpoint + ':' + body.method;
    const fixtureResponse = (result: object) => ({
      statusCode: 200,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        ...result,
      }),
    });
    if (
      this.installed &&
      (endpoint === 'primary' || endpoint === 'secondary') &&
      body.method === 'eth_feeHistory'
    ) {
      return fixtureResponse({
        result: {
          baseFeePerGas: Array(6).fill('0x0'),
          reward: Array.from({ length: 5 }, () => [
            this.stack.gas.maxPriorityFeePerGas,
          ]),
        },
      });
    }
    if (
      this.installed &&
      endpoint === 'bundler' &&
      body.method === 'eth_estimateUserOperationGas'
    ) {
      const operation = body.params[0] as SignedUserOperationV07;
      const workload = this.workload(operation.sender, operation.callData);
      if (workload === 'preflight-revert') {
        this.count('preflight-revert');
        return fixtureResponse({
          error: { code: -32521, message: 'Offline preflight revert' },
        });
      }
      return fixtureResponse({
        result: {
          callGasLimit:
            workload === 'gas-heavy'
              ? '0xc3500'
              : workload === 'atomic'
                ? '0x927c0'
                : this.stack.gas.callGasLimit,
          verificationGasLimit: this.stack.gas.verificationGasLimit,
          preVerificationGas: this.stack.gas.preVerificationGas,
        },
      });
    }
    if (body.method === 'eth_getBlockByNumber') {
      const tag = body.params[0];
      const category =
        tag === '0x0'
          ? 'genesis'
          : ['latest', 'safe', 'finalized'].includes(String(tag))
            ? String(tag)
            : 'canonical';
      const label = endpoint + ':' + category;
      this.blockReads[label] = (this.blockReads[label] ?? 0) + 1;
    }
    let dispatchHash: string | undefined;
    if (endpoint === 'bundler' && body.method === 'eth_sendUserOperation') {
      const operation = body.params[0] as SignedUserOperationV07;
      dispatchHash = signedUserOperationHash(
        operation,
        this.stack.acceptance.domain,
      );
      if (this.operations.has(dispatchHash))
        throw new SoakFixtureError('Repeated EVM bundler dispatch');
      this.operations.set(dispatchHash, {
        sender: operation.sender,
        nonce: operation.nonce,
        ...operationIdentity(operation.callData),
      });
    }
    const url =
      endpoint === 'bundler'
        ? 'https://bundler.example.test/rpc'
        : endpoint === 'paymaster'
          ? this.stack.paymasterUrl
          : endpoint === 'primary' || endpoint === 'secondary'
            ? this.stack.acceptance.rpcUrls[endpoint === 'primary' ? 0 : 1]
            : undefined;
    if (!url) throw new SoakFixtureError('Unknown offline EVM endpoint');
    const response = await this.stack.request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(endpoint === 'bundler' && authorization ? { authorization } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    });
    if (!response.ok) {
      const category = key + ':http-' + response.status;
      this.responseErrors[category] = (this.responseErrors[category] ?? 0) + 1;
    }
    const text = await response.text();
    try {
      const result = JSON.parse(text) as {
        jsonrpc?: string;
        id?: unknown;
        error?: { code?: number; message?: string };
        result?: unknown;
      };
      if (result.error) {
        const category = key + ':' + result.error.code;
        this.responseErrors[category] =
          (this.responseErrors[category] ?? 0) + 1;
      }
      if (
        dispatchHash &&
        response.ok &&
        result.jsonrpc === '2.0' &&
        result.id === body.id &&
        !Object.hasOwn(result, 'result') &&
        result.error?.code === -32508 &&
        typeof result.error.message === 'string'
      )
        this.operations.delete(dispatchHash);
      if (
        underquote &&
        endpoint === 'bundler' &&
        body.method === 'eth_estimateUserOperationGas' &&
        response.ok &&
        !result.error
      ) {
        const estimate = underquoteCallGas(result.result);
        if (estimate) {
          this.count('gas-underquote');
          return {
            statusCode: response.status,
            body: JSON.stringify({ ...result, result: estimate }),
          };
        }
      }
      if (
        endpoint === 'bundler' &&
        body.method === 'eth_sendUserOperation' &&
        response.ok &&
        !result.error &&
        typeof result.result === 'string' &&
        (this.dropNextAcknowledgement ||
          (this.loseAcknowledgements &&
            workloadFor(
              operationOrdinal(
                (body.params[0] as SignedUserOperationV07).callData,
              ),
              this.seed,
            ) === 'lost-reply'))
      ) {
        this.dropNextAcknowledgement = false;
        this.count('lost-bundler-acknowledgement');
        return { statusCode: 503, body: '' };
      }
    } catch {
      this.responseErrors['malformed-json'] =
        (this.responseErrors['malformed-json'] ?? 0) + 1;
    }
    return { statusCode: response.status, body: text };
  }
}
