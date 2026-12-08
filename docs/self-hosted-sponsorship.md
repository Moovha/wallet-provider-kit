# Prepare the application’s fee-paying infrastructure

Your developer and infrastructure operator use this page after agreeing
[who pays network fees](assets-and-gas.md). The bundler submits operations; the
paymaster covers their fees. These private services do not need public ports.

## Prepare and fund the application

Each accepted application has retained funding infrastructure, a verifying paymaster and a private bundler. Each user has their own Safe. The provider’s encrypted credential registry retains infrastructure secrets; credential metadata never exposes values.

Provision application infrastructure with a dedicated operator token after accepting services and sponsorship terms. Fund the returned gas address within explicit limits. Infrastructure deployment and module setup have durable transaction journals and reconcile their exact signed transactions after uncertainty.

## Wallet setup and recovery

New user Safes deploy with their owner, ERC-4337 module and fallback handler in
one factory transaction. The service checks the pinned Safe 0.3.0
`SafeModuleSetup` helper before its initialization delegate call, then verifies
the exact owner, threshold, singleton, module, handler, guard and EntryPoint
configuration before returning the Safe as ready. Each new account retains its
initializer. Existing addresses and prepared accounts keep their original setup
path; a retry never replaces an account with a differently initialized Safe.

<details>
<summary>Concurrency, reservations and exact retry behaviour</summary>

Repeated provisioning of a ready Safe still checks current access and chain
configuration, but skips installation reads and setup signatures. Independent
fee, estimate, balance and nonce reads run concurrently before the bounded gas
reservation and durable admission.

Application infrastructure shares a funding address. A short per-application
lock assigns durable, consecutive nonces and dispatches the exact signed payload;
it does not wait for inclusion. Once a transaction is acknowledged, the next
Safe can dispatch while earlier receipts are observed independently. Preparation
runs concurrently across accounts. By default each network has ten active
preparation slots and at most one hundred waiting HTTP provisioning jobs.
Accepted wallet jobs remain in durable storage. Each pool prefetches at most one
wallet job per active-worker slot; excess work stays on disk without recording a
financial failure. Provisioning and wallet work alternate when both are waiting,
with FIFO ordering within each class.
Requests for the same Safe remain ordered.
Bundler configuration publication has a separate short application lock so concurrent
readiness updates cannot collide or replace a newer account snapshot with an older one.

The accepted sponsorship field `maximum_in_flight_per_sponsor` bounds pending
infrastructure transactions per application (default ten, maximum sixteen).
Admission checks the combined pending gas/value reservations against the observed
funding balance and the accepted gas budget. Pending balance reads may already
include queued costs; the additional reservation check is conservative. The
application must keep enough gas available for its configured concurrency. This
infrastructure ceiling does not impose a count limit on user wallet operations.
Their accepted monetary limits and current available funding still apply.
Embedded hosts may explicitly set a pending-operation count limit.

An unacknowledged transaction blocks later nonce allocation until its exact hash
is observed pending or included. Recovery never signs or rebroadcasts another
user's transaction. Verified inclusion settles expired or unknown journal
attempts through reconciliation. Active dispatch leases retain their fencing;
unknown outcomes retain their reservations. The service never declares a Safe
ready from broadcast acknowledgement alone.

</details>

## Component versions and licences

The bundler uses source-pinned Pimlico Alto v1.2.8 at `37cade5d2804a60ab30362ea27054514e1d7a7c8`. Its scheduler checks for queued work before acquiring the executor and selects a funded bundle only after acquisition. Successful acquisition enters the active set without a polling delay. Selection reserves each operation’s upfront paymaster requirement against a fresh deposit balance; operations that do not fit remain queued with their original identity. Expired private operations leave the bundler pool, while the provider requires finalized absence evidence before recording expiry. Submission retries are bounded at three resubmissions. The external process, scheduler patch and funding helper are GPL-3.0, with source and license material in the image. See [NOTICE](../NOTICE).

The local verifying paymaster includes pinned MIT-licensed contract sources listed in [contract provenance](../contracts/vendor/README.md). Keep the paymaster deposit and bundler submission-gas balance funded separately. A funded paymaster does not authorize user spending.

The Redis queue matches replacements by sender and full nonce. Selection keeps
the chosen sender and nonce-key slots, claiming each lane's earliest outstanding
operations atomically. Nonce order is preserved across selection batches and
bundle gas limits. Lane indexes persist with outstanding work. The first
selection after upgrading rebuilds legacy indexes from retained queue records
using paged reads, so recovery time depends on the outstanding queue size.
For an upgrade, stop every bundler worker sharing that queue, update each to the
same image, then restart the workers.
A candidate must use the next EntryPoint nonce for its sender and key, including
predecessors already selected in that bundle. Skipping an unfunded or expired
head keeps its successors queued. An unavailable nonce read defers the candidate
and restores its allocation in the bundle's prefund calculation.

The private bundler stores claimed operations in Bull executor jobs on the
Valkey volume before broadcast. When an operation returns to the queue, the
bundler keeps its processing marker until Valkey acknowledges the queue write.
A worker recovers unresolved claims from a stalled job after its lock expires.
If the RPC reports a pending executor transaction, recovery waits for
the pending and latest nonces to agree before returning claims to the queue.
Saved bundles from a graceful shutdown resume receipt tracking under an
executor lock. Preserve the Valkey volume when restarting the bundler.

For applications using two executors, Valkey records a shared prefund
reservation before each bundle broadcast. The bundler reads the paymaster deposit,
executor nonces and the executor's transaction balance at the same canonical
block hash. A reservation is covered
when that block includes consumption of the executor nonce. A reorganization
can restore the reservation's effect. Finalized nonce evidence permits removal
of obsolete reservations. A bundle that cannot reserve funds returns to the
queue with its original operations.

Before the shared journal is initialized, the bundler checks for retained
legacy claims and verifies that each configured executor has the same pending,
canonical and finalized nonce. This check applies to first activation only.
The journal retains the executor set across restarts so a configuration change
cannot silently remove an executor with retained work.

### Enable a second executor

**Prepare wallet services** prepares two private bundler executors by default
for each application and network. Set `executionScheduling.bundlerExecutors`
to `1` to prepare a single executor on a new installation. Setup
retains the new executor key in encrypted storage and funds it through the
application's existing infrastructure allowance. With fixed targets,
`safeWallet.executorBalanceWei` is the working balance for each executor.
With percentage funding, both executors share the existing bundler allocation,
and the second needs at least `executorBalanceWei` before setup publishes it.

To add the second executor to an existing deployment, pause new execution requests and let the original
bundler drain while it is still running. Wait for its last executor transaction
to finalize. Run **Prepare wallet services**, then restart all bundler workers sharing the application's queue
with the updated image and retained Valkey volume. Confirm that execution
progress resumes before admitting traffic. The running bundler applies account
allowlist updates immediately and loads the new executor set on restart.
The provider retains a published executor and its pending work when the
configured target changes to one.

The provider prepares the next wallet operation after verifying canonical
inclusion of its predecessor.

At startup, the provider publishes each application's complete bundler allowlist.
It restores wallet drivers for pending batches, included batches awaiting
settlement and expired executions whose nonce still needs reconciliation. A wallet
without retained work gets a driver when requested. If a wallet needing recovery
is absent from the current publication, the provider refreshes the allowlist before
restoring that driver.
After a wallet's queued work and settlement checks drain, its cached driver
leaves the polling cohorts. New durable work and changes to execution evidence
wake it again.
The launcher indexes the published addresses for sender checks and rebuilds that
index when the provider replaces the file. Wallet provisioning follows the
account count in the accepted sponsorship agreement.

See [deployment](operator-deployment.md), [gas](assets-and-gas.md), [wallet calls](wallet-calls.md) and [execution recovery](user-operation-execution.md).

The gas-funding endpoint’s `execution_funding` field reports the most recent background check without making a chain request for each page refresh. `needs-funding` means the funding account cannot restore the configured targets; `limit-reached` means the infrastructure limit needs review. Observations expire after 30 seconds and do not authorize a transfer.

A `ready` funding observation reports balances and refill constraints. Check executor availability and transaction progress separately; funding readiness does not establish inclusion or recovery from a process crash.

In balance funding mode, a correlated bundler estimate reporting insufficient
paymaster funds prompts a fresh deposit check before a refill. The provider
uses the configured infrastructure funding authority and limits, then retries
estimation through the wallet queue.

Historical receipt checks run separately from admission. Each wallet driver
rotates through pages of at most one hundred retained batches and uses at most
two concurrent settlement checks. A finalized-height hint skips receipts that
cannot yet have finalized; exact receipt verification still decides completion.
Missing confidence tags leave verified inclusion available. By default, historical
reads use at most two of each endpoint's eight shared read slots. Queued current
reads receive slots first. Overlapping checks share reads while retaining fresh
canonicality and current authority checks.
Historical cohorts follow the coordinator interval, which defaults to one second.
Active execution wakeups do not accelerate that background cadence.

## Size preparation workers

The optional installation setting `executionScheduling` controls resource work
for each network:

```json
{
  "executionScheduling": {
    "maximumConcurrentPreparations": 10,
    "maximumQueuedPreparations": 100,
    "maximumConcurrentAccounts": 10,
    "driverCohortSize": 10,
    "rpc": {
      "maximumConcurrentReads": 8,
      "maximumBackgroundReads": 2,
      "maximumQueuedReads": 64,
      "maximumQueuedBackgroundReads": 32,
      "maximumPendingReadsPerReader": 64,
      "queueWaitMilliseconds": 3000
    }
  }
}
```

This is a configuration fragment. Omitted resource counts use these defaults.
With `pollIntervalSeconds` omitted, active wallet observation uses 0.1 seconds,
while idle coordination and historical observation use one second. An explicit
`pollIntervalSeconds` sets both intervals and accepts fractional seconds
(minimum 0.05). Successful observation passes use the active interval; failures
retain their own backoff.
`maximumConcurrentPreparations` bounds active wallet preparation and provisioning.
`maximumQueuedPreparations` bounds only HTTP provisioning waiters; zero rejects
additional HTTP preparation work while all slots are occupied. Wallet work stays
in the durable queue, with a separate bounded prefetch queue sized to the worker
count. `maximumConcurrentAccounts` bounds account lanes per driver;
`driverCohortSize` bounds driver scheduling cohorts. Newly queued drivers receive
priority over idle-wallet scans. The scheduler reads lane heads and their nearest
included predecessor, keeping a deep queue out of active worker memory.

Scheduling settings do not revise consent, release fee reservations or alter
retained signatures. Changing them preserves the financial binding used to
recover queued work. Earlier standard queue bindings remain readable with their
original deadlines. RPC endpoint concurrency, background-read priority and retry
backoff remain resource protections; increasing workers does not increase an
upstream provider's quota. Monitor latency, queue age and upstream throttling when
sizing workers.

The `rpc` settings apply to readers sharing the same base transport and endpoint,
including foreground and historical observers. `maximumQueuedReads` bounds all
endpoint waiters; `maximumQueuedBackgroundReads` bounds the historical subset.
`maximumPendingReadsPerReader` includes active and queued calls within one reader.
Zero queued capacity rejects overflow immediately; active work still completes.
Background concurrency cannot exceed total concurrency, and its queue cannot
exceed the total queue. Omitted background limits are capped by the corresponding
total when the total is smaller than its default. A decreased active ceiling
lets existing reads finish before admitting more work. Upstream failure and
throttle backoff remains in force independently of these settings.

Embedded hosts can inspect aggregate preparation counts and `rpc` pressure through
`SafeWalletRuntime.schedulingStatus()`. RPC fields include endpoint count, active
and queued work, the background subset, endpoint rejections and queue expirations,
plus the configured bounds. No endpoint URLs or request identifiers are returned.
