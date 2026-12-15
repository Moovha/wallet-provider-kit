---
prev: { 'text': 'Before welcoming users', 'link': '/docs/conformance' }
next:
  { 'text': 'Backups and maintenance', 'link': '/docs/provider-maintenance' }
---

# Keep an eye on your service

Start with the administration overview. It shows whether management is available,
which applications are connected and whether wallet operations are enabled. A new
installation can be healthy with no applications and wallet operations disabled.
See [health checks](provider-installation.md#interpret-health-correctly) for what
each probe means.

## Decide who responds when something needs attention

Assign responsibility for unavailable services, expiring access, low network-fee
balances and requests with uncertain outcomes. Keep private recovery records and
original request IDs so the team can investigate without repeating effects.

Monitor the structured `provider_authority_changed` warning on standard error.
It reports committed policy invalidations and grant revocations by reason and
count, without wallet or application identifiers. The private audit retains each
affected grant and its reason; policy changes include previous and expected
revisions. Rolled-back storage work does not emit this warning. Route the warning
to your operational alerting system and use the audit for investigation.

Changing backend/recovery acceptance references preserves existing execution
authority when the network's enabled state is unchanged. Disabling and enabling
execution still changes its authority binding and requires current consent.
[Backups and maintenance](provider-maintenance.md) cover recovery planning.

Your developer should monitor RPC availability, finality lag, unknown dispatches,
budget usage and integrity failures using the [verified wallet status](wallet-calls.md).
A request accepted by the service is not yet a verified transaction. Background
observation cannot clear an uncertain attempt without the required evidence.

## Use your existing monitoring

The service can send request traces and metrics to an OpenTelemetry collector.
This helps find slow or failing requests; it does not replace transaction journals
or establish permission to sign. Monitoring can drop data, so financial correctness
must never depend on it.

<details>
<summary>Configure OpenTelemetry export</summary>

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to a trusted HTTPS collector base URL. The SDK
adds `/v1/traces` and `/v1/metrics`; export is disabled when unset. Use a local
collector for authentication, tenant routing, TLS and buffering. Keep credentials
out of endpoint URLs and do not disable TLS verification.

Exported request fields are limited to service name/version, registered route template,
normalised method, status and duration. Unmatched routes are `unmatched`. The kit
does not automatically export request headers, queries, bodies, customer IDs,
account addresses, signatures or process environment. Tokens and provider
exceptions are not logged. Apply the same restrictions to proxies and collectors.
Traces are independent server spans, not an end-to-end propagation guarantee.

The configured service also exports two storage gauges in bytes, without
filesystem paths or wallet and application identifiers.

- `wallet_provider.storage.sqlite.size` measures the database, write-ahead log
  and shared-memory files together.
- `wallet_provider.storage.filesystem.available` measures the available space on
  the filesystem containing the database.

Compare growth across a representative traffic window with the remaining space.
Set alerts with enough time to expand the volume and verify backup capacity.
Execution and recovery records remain on disk as traffic continues.
Monitor the private Valkey volume separately. Its append-only log can grow
while queue memory stays flat. A rewrite needs free space for the replacement
log. Track available space and the append-only write and rewrite statuses
through the private administration connection.

Export timeouts are bounded. SIGTERM drains HTTP and flushes telemetry within a
bounded shutdown. Plan collector access, retention, capacity and egress costs for
your workload. Keep business audit and attempt records separately with access,
tamper-evidence and recovery controls.

</details>

## Explore metrics locally

Developers can use the optional Grafana stack without a cloud subscription.
It runs separately from the installation flow and needs Docker Engine and Compose.

<details>
<summary>Start and stop the development Grafana stack</summary>

From the repository, copy the environment example and set a unique
`GRAFANA_ADMIN_PASSWORD` privately before starting:

```sh
cp .env.example .env
docker compose --env-file .env -f ops/compose.yaml up --build -d
```

Open `http://127.0.0.1:3000` as `admin` with that password. Anonymous access and
sign-up are disabled. The development API explorer is at
`http://127.0.0.1:8080/docs/`. Call `/health/live` or `/v1/capabilities` to produce
signals; default signing is unavailable and needs no wallet credentials.

In Grafana Explore, choose Prometheus, find `http.server.requests` or
`http.server.request.duration` (often normalised with underscores), and filter
`service_name="wallet-provider-kit"`. Choose Tempo for traces of the same service.
Metrics export every 15 seconds.

All published ports bind loopback. Insecure HTTP is enabled only inside this
development network. The API runs nonroot with dropped capabilities, a read-only
filesystem and writable temporary storage. Monitoring has writable persistent
storage; inspect its disk use and stop it when unused:

```sh
docker compose --env-file .env -f ops/compose.yaml down
```

Adding `-v` deletes observability history. Review that separately before doing it.
Test startup, restart and storage on your Docker host; a CI image build alone does
not establish those behaviours. The
[Grafana development image](https://github.com/grafana/docker-otel-lgtm) bundles
the collector and stores; production availability and retention need separate planning.

</details>

## Protect the operating environment

Terminate TLS at a trusted edge, restrict access and set deployment-specific
quotas and timeouts. Disable the API explorer when appropriate. There is no
implicit global HTTP request quota. Set `http.requestsPerMinute` explicitly to
enable a per-source quota from 1 to 6000 requests per minute. Include status
reads and other API calls when sizing it. Login, setup and token-broker routes
retain their separate abuse protections. Forwarded client IPs are not trusted
automatically; a reverse proxy can concentrate traffic under one source IP. The supported runtime has one active writer, so
independent writable replicas are not a scaling option.

Rehearse recovery with the old writer stopped or fenced out. Missing evidence in
a backup does not prove an operation never happened. Use [launch checks](conformance.md)
to review the distinction between offline checks and deployment acceptance.

## Separate readiness from storage verification

Routine readiness checks validate the database identity, schema and connection
settings. They do not scan all stored records or certify database integrity. Full
integrity and foreign-key checks run when storage opens and through the offline
`doctor` command. Run the doctor during planned maintenance, as the storage owner,
using the retained configuration and matching toolkit build. Follow
[backup and maintenance](provider-maintenance.md) before changing storage.

Review pages and transaction-history pages are bounded. Complete bulk reports and
recovery still use disk and CPU as history grows, but their SQLite reads release
transactions and yield between pages. Broad revocation and policy changes remain
atomic writes and can hold the writer lock; schedule large changes outside normal
provisioning traffic. A successful readiness response does not replace recovery
drills, integrity verification or monitoring storage capacity.
