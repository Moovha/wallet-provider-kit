# UniswapX V3 protocol adapter reference {#submit-a-bounded-base-uniswapx-order}

This reference describes the optional Base order adapter for provider operators
and integrating developers. Application repositories own quote selection, pricing
profiles and customer walkthroughs; the adapter enforces the contract below.
For ordinary wallet setup, start with [the installation guide](provider-installation.md).

The optional order service signs one exact UniswapX V3 swap or recipient-bound transfer for a deployed
personal Safe 1.4.1 wallet. It requires one current owner, threshold one, the pinned
Safe4337 fallback handler, an explicit `orders:authorize` grant and a fresh price
review. Applications receive an order receipt; they never receive the signature.
Shared, multi-owner, external-owner and counterfactual wallets are outside this
profile. The service is experimental; offline checks do not establish live order
service acceptance or solver participation.

UniswapX uses signed Permit2 orders that fillers settle on-chain. A quote or an
accepted order does not guarantee a fill. See the [UniswapX overview](https://developers.uniswap.org/docs/liquidity/uniswapx/overview).

## Configuration and authority {#configure-and-obtain-permission}

Start with a configured [Safe wallet service](user-operation-execution.md), an
application RPC connection and the existing encrypted credential-storage key.
The default configuration omits `uniswapXOrders` and cannot submit orders. A Base
configuration may add `uniswapXOrders.policy`, an `apiKey.env` reference and an
explicit `uniswapXOrders.enabled` setting; the
[configuration schema](../spec/provider-config.schema.json) defines the complete
shape. Keep the Trading API key in the referenced private environment variable.
Do not put a key in JSON, an example, a request body or a repository.

The `uniswapx-v3-order-v1` policy pins the reactor runtime, cosigner, input/output token runtimes and any
proxy implementation, price profile, fee recipient, fee rate, validity and gross
input ceilings. Each route has both `maximumInputUnits` and
`maximumLifetimeInputUnits`. The lifetime reservation is per application, account
and input token. A timeout, cancellation or expiry does not restore it. Increasing
a ceiling is a separate operator decision. This profile adds no paid service or
database dependency beyond the configured RPC and Trading API.

Prepare the capability with `enabled: false`. Set it to `true` only after reviewing
the configured limits, fresh consent and acceptance evidence. Set it back to
`false` to pause order signing and dispatch while preserving read-only recovery;
ordinary wallet-call activation remains independent.

Explicitly allow `orders:authorize` for the application. Read `GET /v1/access-policy`
on Base and disclose `order_authorization`, including fee denomination, net
minimum and limits. Obtain fresh owner consent using `order_policy_revision` as
`user.consent.action_policy_revision` in an account-connect access request. Existing
call grants retain their original permission and policy revision; they do not
authorize orders. Keep this new grant separately from any call grant. OAuth
`wallet:actions` and `wallet:sign` scopes are necessary but do not grant spending
authority.

## Atomic input-fee settlement

The separate `uniswapx-v3-atomic-input-fee-v1` policy signs a fixed-input,
self-swap order with two fixed outputs: an exact input-token fee to the configured
fee recipient and an output-token minimum to the sending Safe. A pinned custom
filler executes the committed swap route and settles both outputs in the same
transaction. The application owns fee calculation, route selection and independent
price policy. This profile does not submit mixed-token outputs to the public
Trading API or establish public solver support.

Configure the reactor, direct filler and swap-helper runtime hashes, token and
proxy pins, fee recipient, allowed protocols, quote age, slippage, validity,
`maximumFillCostWei` and route limits. Each route specifies `feeAmountUnits`,
`maximumInputUnits` and `maximumLifetimeInputUnits`. These are operator limits,
not request-selected prices. Changing the policy requires fresh owner consent.
The existing `uniswapx-v3-order-v1` profile retains its output-fee contract.

The submitted quote must include the exact ABI-encoded swap route in
`orderInfo.atomicRoute`. Its hash is signed as additional validation data. The
provider requires canonical fixed input and output amounts, no auction or gas
adjustments, no vault route, no recipient redirect, and a valid cosignature over
the exact envelope. The cosignature does not replace owner authorization. The
provider reads the pinned filler's immutable addresses, chain, fee, remaining
input capacity and limits at the same canonical snapshot as wallet admission.
Missing allowance returns `requires_approval` before maker signing. Approval
latency does not extend the quote's freshness; obtain a fresh quote and explicit
review if the original expires.

The provider retains the maker signature privately and constructs the fixed
filler call internally. Its gas-wallet journal shares nonce exclusion and budget
reservations with other infrastructure transactions. `maximumFillCostWei` adds a
per-fill ceiling; existing application and infrastructure ceilings still apply.
Current wallet authority, allowance, code pins and price policy are checked again
before gas signing and broadcast. The internal adapter accepts no generic call
or application-selected execution destination.

An interrupted dispatch remains uncertain. A restart or repeated application
request cannot create another maker signature or filler dispatch. Gas journal
recovery only observes existing transactions. A canonical reverted fill consumes
the gas nonce and retains its cost reservation without reporting a successful
swap. Order recovery separately requires the reactor Fill event, matching filler
settlement event, exact gross input debit, exact input fee and net output, including
any surplus returned to the sender. A reverted transaction does not prove that
an unexpired signed order can no longer fill.

Both order profiles require independent security review before financial
activation, as described in [release preparation](releases.md#verify-the-candidate).
Offline fixtures and local chain forks do not establish production readiness.

## Recipient binding {#deliver-directly-to-a-transfer-recipient}

For `uniswapx-v3-order-v1`, omitting `policy.recipientPolicy`, or setting it to `self`, restricts the output
to the sending Safe. `bound-transfer` permits an explicitly bound destination and
changes the order policy revision; existing call or self-swap grants do not gain
transfer authority without fresh consent.

For a bound transfer, the request's separate `recipient` must match the decoded
signed output. That destination is part of the immutable request, financial
approval and signature. Changing it under the same idempotency key is a conflict.
Zero, fee, token and settlement infrastructure destinations are rejected. Input
limits and lifetime reservations remain per sending account and input token,
shared across all destinations.

Canonical recovery must prove the sender's exact debit, recipient output and fee
in the fill transaction. There is no follow-up transfer. Receipt accounting
rejects output redirected to the sender, another recipient or the filler, and
receipts that debit the recipient's output. Acceptance alone is not delivery.
Existing records without a recipient field continue to recover as self-swaps.
This profile remains experimental; offline checks do not establish a live fill.

## Submission and receipt contract {#submit-and-follow-an-order}

| Interface                                                | Contract                                                                                                                                |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/accounts/{accountId}/uniswapx-orders`          | An unsigned quote, optional bound recipient, current `Wallet-Grant-Id` and UUID `Idempotency-Key` identify one immutable order attempt. |
| `GET /v1/accounts/{accountId}/uniswapx-orders/{orderId}` | Current `account:read` permission and `wallet:execute:read` scope are required to read and reconcile its retained result.               |

The [HTTP reference](http-reference.md#post-v1-accounts-accountid-uniswapx-orders)
defines the exact request and receipt schemas. The provider independently decodes
the canonical witness and derives the Permit2 and SafeMessage digests. No generic
digest, arbitrary signing payload or unbound recipient is accepted.

A `requires_approval` receipt has not signed or posted an order. Its bounded
Permit2 approval call requires separate Safe-call authority. After allowance is
confirmed, the original body and idempotency key identify the same attempt. A
changed quote requires a new key and all admission checks; an admitted nonce
cannot be reassigned. Order IDs are independent of wallet-call batch IDs and must
not be represented as batch receipts. Applications receive receipts, never signatures.

The provider checks current owner, application, identity, grant, consent, runtime
policy, exact action and durable attempt before signing. It verifies chain identity,
code and proxy pins, actual Safe owner/threshold/handler/guard, balance, unused
Permit2 nonce and the price benchmark. A missing allowance prevents signing;
allowance is checked again before posting. The local owner signature is recovered
independently and checked through the actual Safe ERC-1271 handler. Signature
copies retained by the order service and its signing journal use authenticated
encryption under the existing private credential key.

## Application-owned price policies

The toolkit does not select fiat assets, nominal peg mappings, commercial loss
budgets or reference-feed vendors. The application backend owns that logic and
builds a dependency-free ES module implementing `OrderPricePolicyAdapter`.
Install only operator-reviewed code: adapters run with the provider process's
privileges, not in a sandbox. The module exports `createOrderPricePolicyAdapter`
and returns version `1`, `validate(policy, routes)` and `assess(input)` functions.
The factory receives the host's `fetch` implementation. The assessment receives
copies of the configured policy and independently decoded order plus an abort
signal; it receives no signer, key, grant or signature.

Configure `uniswapXOrders.pricePolicyAdapter` with its local `path` and exact
`sha256` digest. Paths resolve from the provider configuration directory. The
loader verifies the bytes before importing them; the module must be self-contained
and must not depend on the application's runtime or a sibling checkout. The
adapter validates its policy and allowed token routes, independently reads its
reference and returns `minimumRequiredOutUnits`, `validUntil` and a bounded JSON
`proof`. The toolkit enforces a positive integer floor against the decoded net
minimum, evidence expiry and order expiry, and allows at most five seconds for
an assessment. Missing, invalid, unavailable or expired pricing denies admission.
All owner, grant, consent, fee, input/lifetime-limit, nonce, chain, signing and
recovery checks remain in the toolkit.

### Upgrade an existing application price policy

Build and test the application-owned module first, then install it on the provider
host before upgrading the toolkit. Apply the module path and SHA-256 setting
together with the compatible toolkit upgrade; older versions reject that host
setting. Follow the owning application's build and installation instructions.
Preserve the existing `policy` object, including the profile,
source, limits, route pins and field values. Installing equivalent code does not
change the order consent hash, request body, receipt shape or idempotency identity.
The module path and hash are host settings and are not returned in access policy.
Semantic changes require a new policy profile/revision and fresh consent; never
reuse an old profile name for different economics.

Deployments using an application-defined policy require the adapter for **new**
orders. Deploying the toolkit without it intentionally denies those admissions;
there is no fallback to an application-supplied rate or an unconditional approval.
Existing signed/dispatched orders retain their original policy, encrypted artifacts
and price proof. Their read-only recovery does not require another price assessment,
and an unavailable price reference never authorizes re-signing or re-posting.
If the module cannot load, disable new order execution and omit the adapter host
reference to run recovery with the original policy. Keep a compatible recovery
process and the complete backup set during upgrades.
No database migration or application HTTP payload change is required.

## Built-in protocol price benchmark

The reusable on-chain benchmark remains available for existing configurations and recovery:

`solver-twap-benchmark-v1` uses a pinned pool's spot and 30-minute time-weighted
average price from one canonical block no older than 30 seconds. It requires
active liquidity and successful observation history. Spot and average must agree
within 1%; the decoded **net user minimum after the output fee** must be at least
98% of the higher gross benchmark. Integer interval arithmetic and outward tick
rounding preserve a conservative bound in either token direction. Every integer
auction block must preserve the configured fee ratio within one base unit.

This is a bounded canary benchmark. A single thin pool can remain manipulated over
the observation window and is not an independent fiat-price or peg oracle. The
profile does not measure a solver's private liquidity impact, approve general
production routing, or replace an AMM integration's separate impact guard. Missing
history, divergent observations, stale blocks or an insufficient minimum deny the
order; there is no spot-only fallback.

## Recover uncertain effects

The signing attempt is durable before backend dispatch. A backend timeout retains
unknown signing exposure; a restart cannot issue a replacement signature. For `uniswapx-v3-order-v1`, before
the single Trading API POST, the provider records dispatch durably. An interrupted,
rejected or ambiguous POST is never automatically repeated. Retrying the same key
returns the retained order and performs read-only reconciliation.

The worker scans the bounded signed validity interval even after a long outage.
Success requires a canonical Base `safe` receipt with the pinned reactor's exact
Fill hash, swapper and nonce, exact gross input debit, recipient output and proportional
fee transfers for the configured profile. Ambiguous batch effects, unexplained consumed nonces or malformed
receipts become `needs_review`. API status and absent lookup results do not prove
success or failure. `chain_finalized` is separate from Base safe settlement; the
worker rechecks observations until finalized and holds contradictory effects.

Revoking permission prevents new signatures and dispatch but cannot retract a
signature already disclosed to fillers. To cancel it, use the receipt's bounded
`cancellation_calls` through the separately authorized Safe call service. That call
invalidates the exact Permit2 nonce; cancellation is confirmed only from its
canonical event and receipt. A successful fill wins a cancellation race. No
automatic refund, replacement order or budget release follows an uncertain
result. [Permit2's signature-transfer interface](https://github.com/Uniswap/permit2/blob/main/src/interfaces/ISignatureTransfer.sol)
defines the nonce bitmap and invalidation operation.

The [read-only storage catalog evidence](uniswapx-storage-schema-20261103.json)
establishes the existing JSON journal and attempt-result shape. No SQL migration,
helper RPC or probe row is required. Back up the database, vault and credential key
together; losing encrypted artifacts is not evidence that an order failed.
Once order records exist, do not roll back to a binary that cannot read their
collection or restore an older database over outstanding authority. Keep the
compatible recovery service running with order signing disabled until every
retained effect is accounted for. A code rollback cannot cancel a disclosed order.
