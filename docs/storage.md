# Keep the service’s records safe

Your service needs its saved permissions, transaction attempts and keys after a
restart. Keep them on persistent local storage and back them up as one recovery
set. For the backup procedure, follow [maintenance](provider-maintenance.md).

## Storage contract for developers

The provider uses SQLite schema version 10 for approvals, admissions, attempts, reservations, audit evidence and structured service records. New databases are initialized explicitly. Unsupported schema versions fail closed. Existing version 2 through 9 databases require the explicit, stopped-writer [storage upgrade](provider-maintenance.md#upgrade-sqlite-storage-from-version-2-to-3). Ordinary startup never migrates them.

Before serving requests, the configured service verifies the database schema,
foreign keys and SQLite integrity. It reads eligible database files in order
before the checks to reduce scattered disk reads on restart. Read-ahead is
bounded by database size and the host or container memory limit.

Financial authority binds an immutable Safe operation to its owner, application, grant, policy revision and sponsorship reservation. A lost response preserves the original attempt. Uncertain dispatch never releases authority merely because a reply is absent.

Audit records are append-only under transactional validation. Backups must include a consistent SQLite backup, OWS vault, retained owner passphrase and credential encryption key. Restore into an isolated environment and reconcile retained outcomes before enabling writes.

## Records across networks

A multi-network instance uses the same schema. Verified-user profiles,
application registrations and provider administration share instance records.
The default network keeps its existing collection names and IDs. Additional
networks use namespaced operational collections for accounts, grants, policies,
credentials, execution and sponsorship. Network-specific gas ledgers and encrypted
credential keys prevent an application’s funding or credentials from being reused
on another network. The financial tables retain immutable, chain-bound approvals
and globally unique account and action IDs. Removing a configured network fences
its retained transaction writers without deleting records. Include all networks
in one consistent recovery set.

Older builds cannot read network-prefixed collections. Retain a consistent pre-upgrade backup before enabling additional networks.

## Record lookup and growth

SQLite point reads use the `(collection, id)` primary key. Owner, account,
caller and resource lookups use durable SQLite indexes of candidate IDs. They
reload current records inside the transaction before checking authority. These
indexes contain no cached authorization decisions. Counts use maintained totals;
pagination seeks a bounded window of IDs before reading records. Appending audit
evidence does not load earlier audit events.

Database triggers update candidate IDs, counts and the collection catalog in the
same transaction as each record insert, update or delete. Writes through another
SQLite connection update the same indexes, including replacement writes. Ordinary
lookups need neither a first-use collection scan nor an invalidation rebuild after
external commits. Integrations must write through the supported record adapters;
derived lookup tables are not a public write interface.

Schema version 6 adds active execution and funding indexes and a durable
inclusion-coverage ledger to the record lookups, plus indexed owner-attempt checks
and release of expired sponsorship that has no published signing payload or owner attempt.
The upgrade from versions 2 through 5 builds these indexes once from the retained
records in a single transaction. Plan maintenance time
and disk space for that operation and its journal. Startup and the offline `doctor` command still verify database integrity and
foreign keys before acceptance. Request readiness checks verify the bounded schema
catalog, database identity and connection settings; they do not repeat a full
integrity scan or attest to every stored row. Physical corruption or I/O failures
observed by record reads or writes fence the connection. Full verification and a
complete backup still take time proportional to stored data.

Schema version 7 indexes retained approvals by account and operation ID. Before
binding an execution mechanism, the provider checks admitted approvals for that
operation across backend namespaces and compares their full operation identity.

Schema version 8 lets sponsorship records reference an exact retained approval
by fingerprint. Source approvals and owner-signing actions can share their
retained approval. A signing action stays inline until an identical approval
exists. The provider loads the original snapshot for recovery, including after
revocation. Current authority checks still apply before any provider effect.
Older sponsorship records with embedded approvals remain readable.

Schema version 9 stores each exact sponsorship policy snapshot once. Sponsorship
records identify the base and runtime policy by fingerprint. The provider
verifies the retained snapshot before using it. Older records can still carry
their full policies inline.

Schema version 10 compresses detailed evidence for completed batches with a
verified finalized receipt. The live rows retain the identities, outcomes and
fields used by queue and funding indexes. Status and recovery reads verify the
compressed evidence and reconstruct the original records before applying their
normal checks. The upgrade compacts eligible older batches while writers are
stopped. SQLite can reuse the released pages as the database grows.

Wallet queue admission uses indexed replay identities, pending lane entries and
a sequence-tail lookup. Scheduler reads seek bounded lane heads and included
predecessors rather than loading the full waiting queue; completed batches do
not need to be revisited on each sweep. Expiry-recovery candidates follow the
current operation evidence and nonce-release record. Funding checks select
unresolved obligations and settled evidence newer than their balance snapshot,
then reload and validate those records. Verified inclusion can cover gas already
charged in the sampled balance; finality is not required for this accounting.
The coverage ledger binds receipt identities to a canonical block checkpoint.
A changed branch or conflicting execution evidence restores the affected holds
and fences older funding snapshots. Monetary limits, explicit host queue quotas
and execution ordering still apply. Execution records and recovery evidence
remain retained; indexing is not archival or deletion.

SQLite reports use read-only transactions without reserving the writer lock.
The reviewer page and transaction ledger read bounded pages. Bulk account reports,
wallet recovery scans and bundler configuration publication yield between pages
of at most 100 records; no transaction spans a yield. Bundler configuration is
written in chunks and replaces the previous file only after completion. Current
authority is checked again before provider effects; a report is not authorization.

Pages are not a consistent full-database snapshot. Concurrent inserts, updates or
deletes can change later pages. Full exports and recovery scans still perform work
proportional to the relevant history and share CPU and disk capacity with the
service. Pagination bounds individual reads and permits provisioning between them;
it does not make bulk work free. File-backed reference stores remain suitable only
for small fixtures and retain their whole-file transaction behavior.

Global policy tightening, whole-collection replacement and revocation are writes
that still enumerate their affected records atomically. Schedule broad authority
changes and storage upgrades as maintenance; splitting those commits could expose
partially revoked authority. Full startup checks can delay service startup, before
it accepts provisioning requests. They are not repeated by request readiness.

Safe wallet metadata is stored as one `safeWalletAccounts` record per account,
scoped to its network. Runtime initialization moves an older inline wallet map
into these records in one database transaction. It preserves signer bindings,
owner policy and recovery recipes, rejects conflicting copies and rolls back
both sides if the transaction fails. Application capacity checks use the current
index count; a wallet driver reads its selected record. Bundler configuration
still includes all wallets currently authorized for that application.

Safe setup transactions are kept in a separate journal per application and
network. Initialization moves older inline journals in one transaction, keeping
the original attempts, nonces, reservations and receipt state. Conflicting
copies prevent initialization. Ordinary wallet authorization reads the current
deployment and policy records without loading the setup journal. Setup recovery
and infrastructure funding still read the journal when they need its history.

If an infrastructure submission returns HTTP 429 or 503, the provider can
send the same signed transaction once through another verified RPC endpoint.
It checks current authority and funding again and retains the original nonce
and reservation. A lost response leaves the transaction pending for
reconciliation.

Retain a consistent backup before upgrading. Earlier builds reject the new record
collections. To return to an earlier build, restore a compatible backup of the
database and entire vault together, following the
[recovery procedure](provider-maintenance.md).
