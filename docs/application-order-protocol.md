# Install application-owned order rules

Provider operators can install a reviewed module for application-specific validation
and settlement within the existing Base order service. The module's source, protocol
ABIs, fee rules, route checks and receipt interpretation belong to the application's
backend. Wallet Provider Kit supplies the `application-order-v1` host contract; it
does not include an application settlement adapter.

Keep ordinary wallet setup on the [installation path](provider-installation.md).
Use this developer reference only when an application needs custom order rules.
The existing `uniswapx-v3-order-v1` profile remains available with its original
request, consent, signing and recovery behavior.

## Prepare and pin the module

Build a self-contained ES module from the application repository. It must export
`createOrderProtocolAdapter()` returning version `1`, a stable `profile`, and these
functions:

| Function               | Responsibility                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------- |
| `validate(policy)`     | Accept only the application's complete host policy and protocol rules.                               |
| `review(input)`        | Independently decode the exact quote and return the generic review plus application-owned `details`. |
| `verifyState(input)`   | Verify protocol-specific invariants using read-only RPC at the host's canonical block.               |
| `settlement(input)`    | Encode the single provider-internal call from the retained order and private signature.              |
| `verifyReceipt(input)` | Prove protocol-specific effects from the canonical transaction receipt or return `null`.             |

The public `ApplicationOrderProtocol` types define the full interface. The factory
receives no signer, credential, grant or submission interface. The settlement
function receives the private signature inside the provider process to encode its
call; the signature is never returned through the HTTP API. Modules are trusted
host code with process privileges, not sandboxed plugins. Install only independently
reviewed application code; neither a request nor an application connection can
select a module, file, URL or executable implementation.

Set `uniswapXOrders.protocolAdapter.path` and `sha256` to the installed file and its
exact SHA-256 digest. The loader rejects symlink files, modules larger than 2 MiB,
changed bytes and incomplete exports. Set the policy's `profile` to
`application-order-v1`, and bind its `adapter.profile` and `adapter.sha256` to the
same module. The module digest is part of the policy consent revision. Replacement
bytes require a new policy revision and fresh owner consent.

The policy also requires reactor and token pins, gross per-order and lifetime
input limits, a price policy, bounded validity, application-owned `rules`, and
`settlement.target`, `settlement.pins` and `settlement.maximumCostWei`. The target
must be a directly pinned contract. The provider pins it and every declared
dependency independently of the module's protocol checks. New configuration stays
disabled until the application and provider acceptance gates pass.

## Authority and dispatch remain in the host

The host independently derives the canonical Base V3 order digests and checks the
review's sender, input token, maximum input, nonce, deadline and signed recipient
minimum. A module cannot increase a configured spending ceiling or substitute an
unrelated signing digest. Current owner, grant, identity, consent, allowance,
wallet configuration and price checks still apply before signing and again before
settlement effects. Existing grants do not acquire order permission.

The host retains the encrypted maker signature and durable order attempt. It
accepts only bounded calldata from the installed module, fixes the destination
from host configuration and sends zero native value. The internal execution
adapter is not an HTTP transaction or signing endpoint. The shared funding-wallet
journal enforces nonce exclusion, infrastructure/application budgets and the
additional per-settlement native cost ceiling. A restart or repeated request
cannot create another order dispatch.

The receipt's `review.profile` is `application-order-v1`; `fee` and `details`
contain the application's reviewed accounting contract. Integrating applications
must validate their own expected detail schema, including its consistency with
the generic review. No module path, credentials or private signature is disclosed.

## Recover and upgrade

The host proves canonical Base-safe receipt inclusion independently of the
module's effect checks. It verifies that the returned proof refers to that exact
receipt and respects the admitted gross debit and net minimum. A reverted gas
transaction consumes its funding nonce without becoming a successful trade.
Uncertain dispatches keep their original identity and reservations.

Keep the exact reviewed module needed by every outstanding order. Configure
`uniswapXOrders.recoveryProtocolAdapters` with up to eight retained path/digest
references when changing the primary module. These modules are selected only by
an old record's stored profile and digest during read-only recovery; new orders
always use the primary module. A changed or
missing module cannot reinterpret an old record: recovery requires the stored
policy's profile and digest. Keep a compatible recovery process and its encrypted
artifacts available until all retained effects are accounted for. Disabling new
order execution does not cancel previously signed authority. Do not roll back to
a reader that cannot interpret retained application-order records.

This host contract uses the existing JSON journals and requires no SQLite DDL.
Application storage, customer consent flows and production acceptance remain the
application's responsibility. Financial activation requires the independent
security review specified by [release preparation](releases.md#verify-the-candidate).
