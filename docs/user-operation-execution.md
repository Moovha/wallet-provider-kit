# Follow a transaction through execution

A saved request, submission to the chain and a verified result are different
stages. Use [wallet status](wallet-calls.md) in your application. This reference
helps developers investigate how the provider prepares, signs and verifies it.

## Execution and reconciliation contract

The configured service composes `Safe4337SigningService`, `UserOperationExecutionCoordinator`, `UserOperationWalletCallsDriver` and `WalletCallsService(actions, driver)`. Together they retain and execute the exact approved operation; retries cannot substitute another payload or account.

Accepted deployments use Safe 1.4.1, Safe4337Module 0.3.0 and EntryPoint 0.9 on mainnets; retained testnet deployments use EntryPoint 0.7 on the configured Base, Base Sepolia or Ethereum Sepolia domain. One instance can serve multiple configured networks with shared verified identity and separate wallets, consent, execution queues, funding keys and sponsorship budgets. The default network preserves existing account URLs. See [network configuration](provider-guide.md#offer-multiple-networks); bridge orchestration belongs to the application. Verify the owner, threshold, module, handler, guard, nonce and runtime/code pins against canonical chain state. Offline fixtures do not establish deployment acceptance.

The driver persists a batch, prepares nonce/fees and exact gas estimates, reserves bounded sponsorship, signs the SafeOp and dispatches its exact bytes. Account lanes serialize conflicting nonces while separate accounts can progress concurrently. A submission timeout retains the signed identity and anchor for read-only reconciliation. A correlated paymaster funding rejection (`-32508`) from the configured bundler lets the driver retry the same signed bytes and reservation after fresh authorization and funding checks.

If bundle simulation reports a low paymaster deposit for an accepted
operation, the bundled executor defers it. If an outer transaction reverts
and the next simulation reports the same funding error, the executor can
requeue the unexpired SafeOp. The next broadcast uses the original signature
and requires current nonce and funding checks.

The supported Safe profile uses EntryPoint nonce key zero. A wallet's next
operation starts after independently verified inclusion of its predecessor,
including an operation whose execution reverted. It does not wait for finality.
If that inclusion disappears, the original batch returns to active recovery;
the provider does not submit another payload or reuse an exposed nonce without
proof. A sustained arrival rate above that wallet's inclusion rate grows its
queue. More preparation workers improve concurrency across wallets, not the
ordered throughput of one wallet. Applications may group related calls in one
explicit atomic batch when that matches their intended execution semantics.

Unsigned waiting is separate from operation validity. The standard service leaves
accepted batches in durable storage while workers are occupied, subject to the
original delegation and exact-call deadlines. It creates the bounded signing
window only when admitting the operation. An interrupted admission recovers the
retained action and its original window; it never creates a fresh signing window
for an admitted or exposed operation. See [queue behavior](wallet-calls.md#waiting-for-execution)
and [worker sizing](self-hosted-sponsorship.md#size-preparation-workers).

Gas estimates include execution, account validation, paymaster work and
pre-verification overhead. On rollups, pre-verification gas can include data fees
expressed in gas units, so a larger unit estimate need not imply a larger ETH fee.
The provider retains separate execution and validation ceilings. It bounds the
total by any explicit accepted gas limit and its overall ceiling, and checks the
buffered maximum cost, including the fee reserve, against the accepted sponsorship
terms before signing. Increasing
account funding does not change those limits.

Success requires the canonical bundle transaction, exact packed operation and signature, individual successful operation event and required effects. Finality is tracked independently. Expiry releases a lane only after a bounded finalized absence proof; missing evidence leaves uncertainty intact. See [signing](durable-safe-op-signing.md) and [sponsorship](account-abstraction-sponsorship.md).

The service read profile shares pending inspections within a latest-head
sample. Receipt observation uses a 100 ms maximum sample age on Base and Base
Sepolia, and 250 ms on the other supported networks. Repeated pending polls can reuse completed bundler and log
lookups only for that exact endpoint and sample. A fresh sample retries indexing
even when the block hash is unchanged. Each observer retains at most 1,024 such
entries. Feed lifetimes expire on monotonic time as well as wall-clock time;
rolling the wall clock backward invalidates a cached sample.

While tracking an already-dispatched batch, the worker can reuse its
predecessor's verified receipt observation within the same unexpired head
sample. Each observer retains at most 1,024 of these observations by hash.
Preparing or dispatching the next batch still requires a fresh predecessor
check. Status reads and finalized absence proofs retain their independent
evidence checks.

The service read profile can reuse a verified receipt after restart when the
stored operation and verification inputs still match. Each reuse checks the
canonical block hash. A changed block requires fresh evidence.

The private bundler caps its delay between bundle selection attempts at 50 ms
on Base and Base Sepolia, and 100 ms on the other supported networks. Its
receipt and cancellation recovery use separate timing settings.

Expiry recovery scans at most 32 configured log pages per observation. If an
outage leaves more history, the provider saves read-only progress and resumes
after restart. Each pass rechecks the same finalized block before and after its
pages; advancing heads do not move that target. A changed anchor or verification
configuration restarts the scan. An event reported by any required source must
be reconciled as possible execution, even if another source reports no event.
Partial progress, an RPC outage or an unavailable finality tag never releases an
exposed nonce or a funding hold. The same rule applies to signing collections
that expired before bundler submission. The complete scan remains proportional
to the retained block range and requires historical RPC access.

When an account requires additional owners, the driver publishes an exact
[signing request](wallet-owners.md) after final sponsorship preparation and pauses
until signatures can satisfy quorum. It retains the same operation across
signature delivery and restart. Finalized expiry and an exhaustive absence proof
are required before an exposed nonce can be reused.

## Compare wallet traffic patterns offline

Contributors can run the execution-pattern experiment independently:

```sh
npm test -- test/execution-patterns.test.ts --silent=false
```

It executes forty retained operations on one wallet, then forty operations across
forty wallets. Each case starts with 5,000 completed batches and 5,000 execution
records, loses one bundler acknowledgement and restarts the provider adapters.
It checks exact nonce order, one dispatch per operation, verified inclusion and
bounded record hydration. Aggregate output reports scheduler passes, peak active
preparation, RPC reads and elapsed host time without wallet identifiers.

The chain and signing backend are ephemeral offline fixtures. The experiment
advances a synthetic chain between scheduler passes and uses a controlled clock
for retry backoff. Pass counts compare ordered execution with independent wallet
concurrency; they are not a transactions-per-minute benchmark for a deployed
network. Real inclusion time, upstream quotas, gas availability and owner quorum
still determine service capacity. Docker and live-provider acceptance are separate.

For real paced arrivals, repeatable upstream faults and aggregate gas accounting,
run the [offline soak harness](soak-testing.md). Its simulated gas values and
separate EVM integration requirements are documented with the commands.

## Upgrade an existing mainnet Safe

EntryPoint 0.9 prevents execution of an operation inside an attacker-controlled
contract call frame. Its operation hash differs from 0.7 even though both use
packed UserOperation fields. The exported `V07` wire-helper names remain available
for compatibility; select the exact `entryPointVersion` in the signing domain.
Factory deployment, EIP-7702 and the optional 0.9 detached paymaster-signature field
are outside this execution profile.

An operator installs and verifies the pinned module and replacement verifying
paymaster for the new EntryPoint. Existing module and paymaster instances have
immutable EntryPoint addresses. Each Safe can keep its address through one
owner-authorized transaction that enables the new module, changes the fallback
handler and removes the old module atomically.

Embedded hosts can use `SafeWalletRuntime.registerEntryPointTransition` to retain
an explicitly reviewed execution transition, and `migrateEntryPoint` to apply it
under current account authority and a host-supplied maintenance authorization.
No application API accepts module targets or raw migration payloads. These methods
require current ownership, contract-call permission and a quiescent wallet lane;
unknown signatures and dispatches retain their original durable attempts.

The original deployment initializer and recovery manifest remain unchanged.
The wallet stores verified active execution pins separately. A registered transition
preserves consent only while delegated call policy and other wallet settings are
equivalent. A retained wallet without current permission remains closed; its next
authorized provisioning or wallet-call request can apply the registered transition.
Finalized historical receipts remain readable under current account authority and
cannot be dispatched through the new profile. Read new nonces from the new
EntryPoint, and retain old records when recovering old attempts.

The host can pass a `maintenance` callback to `createConfiguredProvider` to inspect
network contexts and perform authorized maintenance without starting execution
workers. Run maintenance with normal request writers stopped. Back up the database,
vault and configuration together before cutover; an image rollback alone does not
reverse on-chain module changes.
