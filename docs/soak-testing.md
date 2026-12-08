# Test sustained wallet traffic offline

Contributors can run a paced soak test against the toolkit HTTP wallet interface,
SQLite authority records, private signing, sponsorship, dispatch and receipt
recovery. Choose a simulated chain for repeatable failure injection or a local
EVM with a real bundler and verifying paymaster for execution and gas checks.
Both modes use ephemeral wallets without connecting to a live provider or moving
real funds.

## Install the load generator

Run `npm ci` in this repository. Install [Grafana k6](https://grafana.com/docs/k6/latest/set-up/install-k6/)
separately, or set `K6_BIN` to its executable path. The harness uses k6's
[constant arrival rate executor](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/constant-arrival-rate/)
to request forty batches per minute even when earlier batches are waiting.
Most requests start individually. Every twenty request slots include a pair
and a triple sent in parallel, followed by gaps that keep the requested rate.
In `mixed` mode the pair targets the busiest wallet, and the triple targets
that wallet twice and another wallet once.
[Mockttp](https://github.com/httptoolkit/mockttp), installed as a development
dependency, supplies HTTP JSON-RPC endpoints and transport faults. No cloud
load-testing service is required.

## Run healthy traffic and recovery traffic separately

Start with a healthy ten-minute run on one wallet:

```sh
SOAK_DURATION=10m SOAK_PATTERN=same SOAK_FAULTS=false npm run test:soak
```

Then exercise faults across the three wallet distributions:

```sh
SOAK_DURATION=10m SOAK_PATTERN=all SOAK_PAYMASTER_FAULTS=true npm run test:soak
```

`same` directs every request to one wallet. `many` distributes requests across the
wallet set. `mixed` directs seventy percent to one wallet and distributes the
remaining requests. `all` runs those three cases sequentially; duration applies
to each case. Simple calls, atomic two-call batches, higher gas estimates,
preflight rejection and execution reverts occur on a repeatable schedule.

An application client polls `wallet_getCallsStatus` for each submitted batch
over HTTP while new requests continue to arrive. It first polls after one
second, doubles the delay while status is pending and caps the delay at eight
seconds. Each batch must reach a terminal status. For growing wallets, the
client reads `GET /v1/accounts/{accountId}` before provisioning and every
250 ms until it sees the provisioned Safe address. The `applicationPolling`
report separates these reads from batch admissions and counts observed outcomes.

The provider adapters restart halfway through each traffic phase using the same
SQLite database. The fixture RPC process remains available, modeling recovery
from a provider restart with an independent upstream service.
During paced traffic, active execution runs every 100 ms and historical
observation runs every second, matching the service's default cadences.
Reports record the historical interval in `settlementIntervalMilliseconds`.

## Measure local EVM execution

Install and start a Docker engine. `docker info` must succeed; an installed Docker
CLI alone does not provide an engine. Prepare the integrity-pinned contract
artifacts and build the repository's pinned Alto image:

```sh
npm run prepare:integration
docker build -f Dockerfile.bundler -t wallet-provider-kit-bundler:integration .
SOAK_EXECUTION=evm SOAK_DURATION=10m SOAK_PATTERN=all npm run test:soak
```

This mode starts Anvil with EntryPoint v0.7, Safe, the Safe 4337 module and a local
verifying paymaster. Alto and its Valkey queue run in temporary containers.
The whole-second cases deploy contracts with instant mining and use a separate
block clock during paced traffic. The launcher defaults to a 200 ms block clock.
The provider restarts halfway through traffic
while the chain and bundler continue running. Temporary containers, volumes and
signing material are removed after each case.

The workload includes native-value calls, atomic two-call batches, storage writes,
preflight rejections and on-chain reverts. Canonical EntryPoint events must match
the provider's observed inclusion, gas usage and gas cost. Contract events and
balances establish the expected effects without duplicate execution. The paymaster
deposit debit must equal total operation gas cost. The executor balance change
must equal beneficiary receipts plus refills less bundle transaction fees. The
audit verifies executor and paymaster refills against canonical transactions
before including them in either balance calculation.

Execution drains at verified inclusion. Finality is counted separately when
observed and does not delay the execution gate. EVM transport is healthy by default.
Set `SOAK_EVM_LOST_ACK=true` to replace selected successful bundler replies with
HTTP errors after Alto has accepted the operations. The same gas, effect and
single-dispatch checks must pass through uncertain-dispatch recovery. Simulated
fault flags and accelerated recovery clocks are rejected in EVM mode. Run the
broader simulated fault suite and Docker recovery integration separately.

Set `SOAK_EVM_RESILIENCE=true` in launcher mode to inject recurring faults during
the same paced arrivals and wallet growth. Use at least two minutes and forty
requests per minute. Each ten-minute cycle includes a six-second outage on both
toolkit RPC endpoints, a three-requests-per-second quota on the primary endpoint,
a single concurrent request limit on that endpoint, and a ten percent reduction
in successful bundler call gas estimates. The provider applies its usual gas
buffer and execution checks. The independent Anvil audit and the bundler's chain
connection stay available during the toolkit RPC outage.

The fixture also withdraws the local paymaster deposit during traffic and
expects the toolkit to replenish it from the configured offline funding wallet.
The fixture verifies the zero deposit within the withdrawal transaction. The
audit checks canonical withdrawal and refill order by block and transaction
index, including a refill later in the same block. The paymaster debit
calculation subtracts the fixture withdrawals. Each fault must be exercised,
and the usual duplicate, receipt, gas and recovery assertions still apply.

Set `SOAK_EVM_RESILIENCE_RATE=3` to repeat the cycle every 200 seconds. The five
faults start 40 seconds apart, at 12, 52, 92, 132 and 172 seconds into the cycle.
Fault durations, quota and concurrency caps, and the gas estimate reduction stay
the same. Use at least 200 seconds for one cycle or ten minutes for three. Lost
acknowledgements follow the separate per-operation workload schedule.

Use a host that stays awake for the full traffic window. The harness ends a
run after a minute without a scheduler tick and records the gap separately
from RPC and paymaster failures. Depletion faults stay on their original cycle
when a scheduled withdrawal starts late.

```sh
SOAK_EXECUTION=evm SOAK_EVM_RUNTIME=launcher SOAK_EVM_RESILIENCE=true SOAK_EVM_LOST_ACK=true SOAK_PATTERN=mixed SOAK_WALLET_GROWTH_PATTERN=wave SOAK_RATE=120 SOAK_DURATION=24h npm run test:soak
```

| Variable                     | Default                               | Meaning                                                                                                                                                                                                                 |
| ---------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SOAK_EXECUTION`             | `simulated`                           | `simulated` for failure injection; `evm` for local Anvil, Alto, Valkey and paymaster execution.                                                                                                                         |
| `SOAK_EVM_LOST_ACK`          | `false`                               | EVM only: lose selected bundler acknowledgements after native acceptance and recover from inclusion without resubmitting.                                                                                               |
| `SOAK_EVM_EXECUTORS`         | `2` in launcher mode, otherwise `1`   | EVM only: fund ephemeral bundler executors for capacity experiments. Launcher mode supports one or two, and the other EVM modes support up to four. The audit counts those used and sums their balance changes.         |
| `SOAK_ADAPTER_MIX`           | `true` in launcher mode               | Mix atomic two-hop swaps into traffic for wallets outside the transfer-only workload. Set `false` to disable swaps.                                                                                                     |
| `SOAK_BLOCK_SECONDS`         | `0.2` in launcher mode, otherwise `2` | EVM block interval. Use `0.2` for Base Denim cadence or a whole number from 1 to 60. Use `2` for the slow-network case.                                                                                                 |
| `SOAK_DURATION`              | `10m`                                 | Real paced traffic duration, from `10s` to `168h`.                                                                                                                                                                      |
| `SOAK_RATE`                  | `40`                                  | Requested batches per minute, from 1 to 10,000.                                                                                                                                                                         |
| `SOAK_PATTERN`               | `mixed`                               | `same`, `many`, `mixed` or `all`.                                                                                                                                                                                       |
| `SOAK_WALLETS`               | `16`                                  | Wallet count for `many` and `mixed`, from 2 to 1,000.                                                                                                                                                                   |
| `SOAK_WALLET_GROWTH_SECONDS` | Unset                                 | Launcher mode only. Add a Safe at each interval that starts during paced traffic, at intervals of at least five seconds.                                                                                                |
| `SOAK_WALLET_GROWTH_PATTERN` | Unset                                 | Launcher mode only. Set `wave` to cycle from one to six new Safes per minute and back down. Use one wallet growth setting per run.                                                                                      |
| `SOAK_RPC_PROFILE`           | `service`                             | `service` uses aggregate authority reads and endpoint failover; `quorum` uses individual reads verified against both endpoints.                                                                                         |
| `SOAK_MAX_BACKLOG_GROWTH`    | Unset                                 | Optional maximum growth in batches awaiting inclusion per minute after a one-minute warmup. Included batches awaiting finality are excluded. Requires at least two samples; exceeding it fails the case after recovery. |
| `SOAK_SEED`                  | `7`                                   | Nonnegative deterministic workload seed. Wallet keys remain ephemeral.                                                                                                                                                  |
| `SOAK_HISTORY`               | `5000`                                | Completed batches and execution records seeded into each historical collection, from 0 to 1,000,000.                                                                                                                    |
| `SOAK_FAULTS`                | `true` in simulated mode              | Set `false` for healthy simulated upstream transport and dispatch. EVM mode defaults to healthy transport and rejects `true`. Preflight and execution reverts remain part of the workload.                              |
| `SOAK_PAYMASTER_FAULTS`      | `false`                               | Set `true` to add sponsorship rejection, lost replies and malformed responses when faults are enabled.                                                                                                                  |
| `SOAK_RECOVERY_GAP`          | Same as faults                        | Set `true` to exercise a separate accelerated historical recovery phase; set `false` to omit it.                                                                                                                        |
| `SOAK_DRAIN_SECONDS`         | `300`                                 | Real time allowed to drain retained work after traffic stops, from 1 to 86,400 seconds.                                                                                                                                 |
| `SOAK_REPORT_DIRECTORY`      | `artifacts/soak`                      | Private local report directory.                                                                                                                                                                                         |
| `K6_BIN`                     | `k6`                                  | Load generator executable.                                                                                                                                                                                              |

For a day-long run, use `SOAK_DURATION=24h`. Monitor disk space and use a stable
host. A short smoke run cannot establish behavior over days. Large historical
fixtures increase setup time and disk use independently of traffic duration.
Set `SOAK_MINIMUM_AVAILABLE_BYTES` to reserve space for other work. The
EVM harness checks the provider database and Anvil cache filesystems and the
Valkey volume before pacing and samples them through the run. The floor is optional.
A storage stop produces a failed report and closes the fixture.

## Inspect results

Each case writes `report.json` and `k6-summary.json` under the ignored report
directory. The harness atomically replaces `progress.json` at the start of
traffic and about every thirty seconds. An interrupted run retains its latest
complete checkpoint. Use `report.json` for the terminal result.
The k6 summary counts concurrent request groups and groups with multiple
requests to the same wallet. `admissionConcurrency` records peak simultaneous
provider admissions overall and for any single wallet.
During the EVM canonical audit, checkpoints count checked blocks and verified
operations. Aggregate progress also appears in the terminal. Reports include
attempted and admitted batches, terminal states, current and maximum backlog,
uncertain dispatches, gas totals, peak preparation and sampled RPC activity, worker-process
memory and SQLite size (including its write-ahead log). The worker process contains
both provider code and the simulator, so its memory totals do not isolate provider
retention from the oracle's operation history. The load generator requires every request to be admitted
and every scheduled iteration to start. The provider must drain retained work
within the configured recovery window.

During simulated traffic, periodic checks revisit unsettled batches, including
inclusions that still await finality and terminal batches with unresolved
reservations or dispatches. The harness audits every admitted batch and
calculates latency percentiles at the end of traffic and after recovery.

The harness checks that each signing attempt and bundler submission happens at
most once, terminal completion has canonical evidence, expiry release has a
stable absence proof, resource concurrency stays within configuration, receipt
gas matches the independent simulator and modeled paymaster debits match canonical
gas costs in simulated mode. EVM mode checks canonical contract events and actual
local gas charges. Arrival-phase totals and backlog growth remain separate from drain
results. The growth threshold applies to batches awaiting inclusion; it excludes
already-included batches waiting for finality. Choose `SOAK_MAX_BACKLOG_GROWTH`
and a run duration that distinguish persistent growth from sampling noise;
a drained queue alone does not establish sustained throughput. A reverted operation still consumes its nonce and gas.

EVM growth estimates fit a line through the arrival samples after warmup so a
burst at either end of the window has less influence. `arrivalPhase.busiestWallet`
reports the most-requested wallet's admissions, outcomes and backlog growth
separately. The receipt audit checks that each operation used the wallet chosen
by the workload. These results omit wallet identifiers.

EVM reports retain the first and last sampled time and the peak number of
blocked batches for each failure code and origin in `blockedDuringRun`.
`terminalFirstFailures` counts the first recorded failure for each terminal
batch, including batches that recovered and were included.

EVM checkpoints report the age of the oldest queued batch in
`oldestQueuedMilliseconds` and stage timings for operations observed to finish
since the previous sample in `recentTimingMilliseconds`. `workerLoop` records
worker CPU time, event loop utilization, and p99 and maximum event loop delay
for the same reporting interval. Node samples loop delay at 20 ms resolution.
The worker runs the provider and fixture together. Use these measurements to
compare a queue spike with worker scheduling and operation timings.

`providerStorage` separates the main SQLite file from the write-ahead log and
shared-memory file, and records peak combined size and the lowest available
space on the database filesystem. `arrivalPhase.databaseGrowthBytesPerMinute`
estimates growth of the main file during arrivals. A restart can shrink the
write-ahead log while retained history continues to grow.

`anvilStorage` reports the size and count of on-disk state snapshots and the
lowest sampled free space on their filesystem. Whole-second cases keep at most
1,024 snapshots on disk. At 200 ms, the fixture keeps 64 recent states in memory,
or 512 with the resilience profile so receipt verification can read the
inclusion block after an RPC outage. The 200 ms profiles retain no disk
snapshots. The fixture removes its cache directory after Anvil shuts down.
Both block timings retain block, receipt and event history for the audit.

`queueStorage` reports Valkey memory, append-only log size and rewrite status,
delayed syncs, peak log size and the lowest sampled free space on its volume.
The test records sampling failures separately and stops if Valkey reports
an append-only write failure.

EVM reports separate latest-head, confidence-tag, genesis and numeric canonical
block reads in `rpcBlockReads`. These aggregate categories help distinguish
polling overhead from required canonical checks without recording block or wallet
identifiers.
`rpcMethods` counts toolkit calls to the RPC, bundler and paymaster interfaces.
It excludes their internal chain traffic and the independent audit's reads.
In EVM mode, `bundlerRpcMethods` counts Alto's chain requests through its
dedicated proxy, including startup and background polling. These counts are
separate from toolkit RPC calls and the independent gas audit. The arrival-phase
snapshot captures them before recovery drain begins.

Faults include RPC quota and server errors, malformed JSON, mismatched RPC IDs,
connection loss, read timeouts, inconsistent canonical views, missing finality
tags, delayed or dropped bundler work, lost bundler acknowledgements, a lost
private-signing response and a shallow reorganization. Deposit depletion and
refill exercise fresh funding reads. Paymaster faults exercise reservation recovery. An expired unpublished quote releases
its pending hold only when a shared storage transaction proves no owner payload,
owner signing admission or execution exists, and permanently denies the old
approval. Published or potentially signed operations retain their reservations
until independent chain evidence permits release. Lifetime charges remain
unchanged. The report counts unresolved reservations separately from completed
work; a drained queue alone does not establish sustainable funding behavior.

When enabled, historical recovery advances the fixture clock and chain by 40,000
blocks after real paced traffic ends. Expiry scans must resume across bounded
log pages. This phase is explicitly separate from the measured arrival phase;
it does not simulate 40,000 seconds of real traffic.
Use `arrivalPhase.timingMilliseconds` for paced simulated traffic latency. The
top-level timing totals include the artificial clock jump when
`timingIncludesAcceleratedRecovery` is true and cannot represent wall-clock latency.

## Interpret gas and compatibility limits

`simulatedGasUsed`, `simulatedGasCostWei` and `simulatedPaymasterDebitWei` are
fixture values. They test receipt validation and accounting, including a revert,
without measuring EVM execution costs, rollup data fees, market fee behavior or
a production bundler's admission rules. The simulated mode uses real toolkit signing
and recovery against simulated paymaster and bundler interfaces.

The repository's separate `test/integration/erc4337-recovery.spec.ts` uses Anvil,
Alto, Valkey, EntryPoint, Safe and a local verifying paymaster. It checks real EVM
execution, deposit effects and recovery from a lost bundler acknowledgement.
That integration requires Docker and prepared contract artifacts:

```sh
npm run prepare:integration
npm run test:integration -- test/integration/erc4337-recovery.spec.ts
```

The EVM soak measures the pinned local stack. Local measurements do not
establish rollup data fees, fee-market behavior, public bundler reputation rules
or live-provider capacity. Both RPC profiles reach the
same local chain; quorum mode exercises agreement checks without independent
infrastructure. EVM progress samples include worker heap and resident memory,
provider SQLite size, and counts of retained fixture submissions, inclusion
observations and signing attempts. Compare these trends over time. Worker memory
includes provider code and the fixture's records. The canonical audit checks
contract effects and bundle fees by block range and discards matched operation
records as it advances.

The fixture supplies authentication and an ephemeral in-memory owner signer.
The default EVM fixture uses one wallet-call driver for the fixture accounts.
Set `SOAK_EVM_RUNTIME=installed` to exercise the installed wallet runtime with
per-application wallet drivers, cohort scheduling, funding checks and restart
recovery. The direct and installed fixtures use fixed fee inputs and fixture
gas estimates. The canonical audit checks actual inclusion, contract effects,
gas and paymaster charges in both fixtures.

```sh
SOAK_EXECUTION=evm SOAK_EVM_RUNTIME=installed SOAK_PATTERN=many SOAK_DURATION=10m npm run test:soak
```

Set `SOAK_EVM_RUNTIME=launcher` to route the installed provider's calls through
the real bundled launcher. The provider publishes the executor configuration
and funds two executors during setup by default. This mode uses the
service RPC profile, accepts one or two executors, and uses the launcher's
real gas estimates against Anvil with a modeled OP Stack L1 fee oracle.
Deliberate contract reverts exercise native preflight rejection in this
profile. Use the other EVM fixtures to measure included operations that revert.

In launcher `mixed` and `same` runs, the busiest wallet receives single native
and ERC-20 transfers. The canonical audit checks the exact transfer identity,
token events, both sides' balances and gas usage. Other wallets, including
newly provisioned wallets, receive the mixed workload.

The mixed workload includes atomic swap batches that clear an allowance, approve
the exact input, execute a two-hop swap and clear the allowance again. The
workload alternates packed V3 paths, ABI-encoded V4 pools and mixed adapter steps.
Local contracts validate the route, quote deadline and token movements. The
canonical audit checks swap and approval events, token balances, and gas per
route. The contracts use offline liquidity and a fixed exchange rate.

The launcher fixture uses 200 ms canonical blocks by default, matching
[Base Denim's block cadence](https://www.base.org/blog/denim). An independent
fixture worker mines the blocks and Anvil retains whole-second EVM header
timestamps. The 200 ms fixture models safe and finalized heads at depths of 16
and 32 blocks to keep both available within its recent-state window. This
models canonical block and receipt traffic. BaseTime, L1 batch posting, and
Base-node acceptance require separate tests.

```sh
SOAK_EXECUTION=evm SOAK_EVM_RUNTIME=launcher SOAK_EVM_LOST_ACK=true SOAK_PATTERN=mixed SOAK_DURATION=10m npm run test:soak
```

Run the same workload with two-second blocks to measure slower inclusion.

```sh
SOAK_EXECUTION=evm SOAK_EVM_RUNTIME=launcher SOAK_BLOCK_SECONDS=2 SOAK_EVM_LOST_ACK=true SOAK_PATTERN=mixed SOAK_DURATION=10m npm run test:soak
```

Use wallet growth to provision new Safes while established wallets keep their
traffic pattern. The fixture enrolls and provisions each new account through
the installed provider, supplies it with offline test value and submits one
batch through the wallet API. In wave mode, the target rises by one wallet per
minute from one to six, then falls by one per minute and repeats. The fixture
spaces starts within each minute and fails if provisioning starts in a later
minute. The new-wallet batches supplement the paced k6 rate.
The `walletGrowth` report tracks provisioning time, retained wallets,
admissions and inclusions. It also counts bounded retries when a fee quote
exceeds the fixture's agreed ceiling before dispatch. The case requires a
verified inclusion for each scheduled new wallet.

```sh
SOAK_EXECUTION=evm SOAK_EVM_RUNTIME=launcher SOAK_PATTERN=mixed SOAK_WALLETS=16 SOAK_WALLET_GROWTH_PATTERN=wave SOAK_DURATION=10m npm run test:soak
```

OAuth issuer and OWS runtime acceptance remain separate.

With sequential preparation, a wallet cannot include its next batch until the
previous batch has been observed in a block. Block cadence therefore constrains
same-wallet throughput independently of HTTP admission capacity. Check backlog
during arrivals at the intended block interval; reducing the interval or allowing
a long drain can conceal that constraint.

Passing offline tests does not certify a provider or establish indefinite
operation. Live-provider acceptance remains separate and requires the operator's
authorization.
