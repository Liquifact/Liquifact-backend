# LiquiFact Backend Documentation Index

Every page under `docs/` is grouped below by area. Pages marked *(planned)* carry `Status: planned` at the top: they describe endpoints, modules, or storage that are not present in the current `src/` tree, or that document target behavior alongside what exists today.

Links in this index are relative and validated by [`tests/docs-index.test.js`](../tests/docs-index.test.js).

## API

- [API-Examples.md](./API-Examples.md) — Practical request/response examples and RFC 7807 error handling.
- [RFC7807-Error-Handling.md](./RFC7807-Error-Handling.md) — Problem+JSON error format, stable error codes, and implementation flow.
- [REQUEST_LIFECYCLE.md](./REQUEST_LIFECYCLE.md) — Request processing layers from edge middleware to route handlers.
- [request-lifecycle-middleware-order.md](./request-lifecycle-middleware-order.md) — Exact middleware order and route mount registry.
- [RATE_LIMITING.md](./RATE_LIMITING.md) — Sliding-window rate limiting behavior and configuration.
- [api-keys.md](./api-keys.md) — API key configuration, header contract, scopes, and error codes.
- [api-keys-flow.md](./api-keys-flow.md) — End-to-end API key authentication lifecycle.
- [cors.md](./cors.md) — CORS policy, origin rules, and error contract.
- [cors-flow.md](./cors-flow.md) — CORS request lifecycle and validation order.
- [health.md](./health.md) — Health and readiness route contracts and dependency checks.
- [patch-invoice-guard.md](./patch-invoice-guard.md) — PATCH invoice field mutability and prototype-pollution guard. *(planned)*
- [funding-errors.md](./funding-errors.md) — Funding endpoint error contract and failure modes. *(planned)*

## Invoices

- [INVOICE_IDEMPOTENCY.md](./INVOICE_IDEMPOTENCY.md) — Invoice creation idempotency semantics and state machine.
- [INVOICE_IDEMPOTENCY_OPERATIONS.md](./INVOICE_IDEMPOTENCY_OPERATIONS.md) — Idempotency metrics and operational monitoring.
- [INVOICE_OCC.md](./INVOICE_OCC.md) — Optimistic concurrency control with ETag and If-Match.
- [invoice-cursor-pagination.md](./invoice-cursor-pagination.md) — Cursor pagination for invoice listings.
- [invoice-correlation.md](./invoice-correlation.md) — Off-chain and on-chain invoice correlation strategy. *(planned)*
- [invoice-escrow-sequence.md](./invoice-escrow-sequence.md) — Invoice lifecycle and escrow funding sequence. *(planned)*
- [invoice-funding-reconciliation.md](./invoice-funding-reconciliation.md) — Read-only reconciliation of invoice funding projections. *(planned)*
- [invoice-lifecycle-api.md](./invoice-lifecycle-api.md) — Tenant-scoped invoice lifecycle state machine API. *(planned)*
- [invoice-state.md](./invoice-state.md) — Invoice-state API reference and the implemented lifecycle state machine (merged). *(planned)*
- [invoice-state-examples.md](./invoice-state-examples.md) — Runnable examples for the invoice-state endpoints. *(planned)*
- [invoice-state-flow.md](./invoice-state-flow.md) — Invoice-state request lifecycle and persistence flow. *(planned)*
- [invoice-state-retention.md](./invoice-state-retention.md) — Invoice-state retention and purge policy. *(planned)*
- [invoice-state-troubleshooting.md](./invoice-state-troubleshooting.md) — Symptom-to-code troubleshooting guide for invoice-state errors. *(planned)*
- [changelog-invoice-state.md](./changelog-invoice-state.md) — Changelog for the invoice-state API surface. *(planned)*

## Escrow/Indexer

- [escrow-integration-overview.md](./escrow-integration-overview.md) — End-to-end escrow architecture and current-versus-target behavior. *(planned)*
- [escrow-read.md](./escrow-read.md) — Escrow-read API contract and response fields. *(planned)*
- [escrow-read-examples.md](./escrow-read-examples.md) — Runnable examples for the escrow-read endpoints. *(planned)*
- [changelog-escrow-read.md](./changelog-escrow-read.md) — Consumer-facing changelog for the escrow-read API. *(planned)*
- [escrow-deployment-model.md](./escrow-deployment-model.md) — Escrow funding deployment and signing configuration. *(planned)*
- [escrow-indexing-strategy.md](./escrow-indexing-strategy.md) — Escrow event ingestion and durable event-store strategy.
- [batch-escrow-retry.md](./batch-escrow-retry.md) — Batch escrow reader retry and failure classification. *(planned)*
- [legal-hold-uniqueness.md](./legal-hold-uniqueness.md) — Atomic legal-hold creation and uniqueness guarantees. *(planned)*
- [indexer.md](./indexer.md) — Indexer API contract for escrow events. *(planned)*
- [indexer-flow.md](./indexer-flow.md) — Background indexing and admin read-path lifecycle. *(planned)*
- [indexer-examples.md](./indexer-examples.md) — Curl examples for the admin indexer endpoint. *(planned)*
- [indexing.md](./indexing.md) — Investor commitment indexing from durable lock rows. *(planned)*
- [investor-lock-persistence.md](./investor-lock-persistence.md) — Migration checklist for persisting investor locks. *(planned)*
- [SOROBAN_SIMULATION.md](./SOROBAN_SIMULATION.md) — Soroban transaction simulation utility and workflow. *(planned)*
- [TOKEN_METADATA.md](./TOKEN_METADATA.md) — Token metadata lookup and caching service. *(planned)*
- [soroban-resilience.md](./soroban-resilience.md) — Soroban RPC retry budgets, circuit breaker, and metrics. *(planned)*
- [bounty-contract-compatibility.md](./bounty-contract-compatibility.md) — BountyContract interface compatibility notes. *(planned)*

## Webhooks

- [webhooks.md](./webhooks.md) — Webhook subscription API, event types, signing, and delivery.
- [WEBHOOK_DELIVERY.md](./WEBHOOK_DELIVERY.md) — Signed outgoing webhook delivery contract and retry rules.
- [ops-webhook-replay.md](./ops-webhook-replay.md) — Dead-letter triage, replay, and resolution runbook. *(planned)*
- [kyc-webhooks.md](./kyc-webhooks.md) — KYC inbound webhook ingestion and listing API. *(planned)*
- [kyc-webhook-contract.md](./kyc-webhook-contract.md) — KYC inbound webhook payload and signature contract. *(planned)*
- [kyc-webhooks-examples.md](./kyc-webhooks-examples.md) — Copy-paste examples for KYC webhook endpoints. *(planned)*
- [changelog-kyc-webhooks.md](./changelog-kyc-webhooks.md) — Consumer-facing changelog for KYC webhooks. *(planned)*
- [runbook-kyc-webhooks.md](./runbook-kyc-webhooks.md) — KYC webhook subsystem operations runbook. *(planned)*

## Audit/Security

- [audit-log.md](./audit-log.md) — Hash-chained audit log service, persistence, queries, and exports.
- [multi-tenancy.md](./multi-tenancy.md) — Multi-tenant isolation model and invoice ownership checks. *(planned)*
- [compliance.md](./compliance.md) — KYC compliance framework and SME verification gating. *(planned)*
- [kyc-provider-integration.md](./kyc-provider-integration.md) — External KYC provider integration contract. *(planned)*
- [kyc-provider-resilience.md](./kyc-provider-resilience.md) — KYC provider timeout, retry, and circuit-breaker rules. *(planned)*
- [fraud-thresholds.md](./fraud-thresholds.md) — Configurable invoice verification and manual-review thresholds. *(planned)*

## Config

- [configuration.md](./configuration.md) — Environment-variable reference and boot-time configuration rules. *(planned)*
- [config.md](./config.md) — Internal configuration module reference. *(planned)*
- [config-flow.md](./config-flow.md) — Admin configuration request lifecycle. *(planned)*
- [config-examples.md](./config-examples.md) — Runnable HTTP examples for admin configuration endpoints. *(planned)*
- [config-retention.md](./config-retention.md) — Configuration-layer data retention and cache contents. *(planned)*
- [changelog-config.md](./changelog-config.md) — Changelog for the admin runtime-config API. *(planned)*
- [entrypoint-validation-boundaries.md](./entrypoint-validation-boundaries.md) — Boot-time configuration validation at the process entrypoint.

## Ops/Runbooks

- [ops-idempotency-purge.md](./ops-idempotency-purge.md) — Idempotency-key purge job operations. *(planned)*
- [ops-reconcile.md](./ops-reconcile.md) — Escrow reconciliation operations and recovery.
- [ops-signing.md](./ops-signing.md) — Server-orchestrated escrow transaction signing modes. *(planned)*
- [rate-limit-ops.md](./rate-limit-ops.md) — Rate-limit operator runbook and multi-instance guidance.
- [runbook-api-keys.md](./runbook-api-keys.md) — API key subsystem operations runbook.
- [runbook-config.md](./runbook-config.md) — Configuration subsystem operations runbook. *(planned)*
- [runbook-cors.md](./runbook-cors.md) — CORS subsystem operations runbook.
- [runbook-escrow-read.md](./runbook-escrow-read.md) — Escrow-read subsystem operations runbook. *(planned)*
- [runbook-health.md](./runbook-health.md) — Health subsystem operations runbook.
- [runbook-indexer.md](./runbook-indexer.md) — Escrow indexer subsystem operations runbook. *(planned)*
- [runbook-invoice-state.md](./runbook-invoice-state.md) — Invoice-state subsystem operations runbook. *(planned)*
- [runbook-metrics.md](./runbook-metrics.md) — Metrics subsystem operations runbook.
- [runbook-persistence.md](./runbook-persistence.md) — Persistence subsystem operations runbook. *(planned)*
- [wasm-ops.md](./wasm-ops.md) — LiquifactEscrow Wasm deployment and version-drift operations. *(planned)*
- [email-ops.md](./email-ops.md) — Settlement-reminder email worker operations. *(planned)*

## Metrics/Observability

- [metrics.md](./metrics.md) — Prometheus `/metrics` endpoint and exported metric families.
- [metrics-examples.md](./metrics-examples.md) — Examples for metrics, SME metrics, metrics audit, and health checks. *(planned)*
- [metrics-flow.md](./metrics-flow.md) — Request lifecycle and handler chain for `/metrics`.
- [metrics-request-logging.md](./metrics-request-logging.md) — Structured request logging for the metrics endpoint.
- [metrics-troubleshooting.md](./metrics-troubleshooting.md) — Symptom-to-cause guide for metrics endpoint failures.
- [metrics-audit.md](./metrics-audit.md) — In-memory metrics mutation audit log and admin endpoint. *(planned)*
- [metrics-validation.md](./metrics-validation.md) — Input validation contract for SME metrics endpoints. *(planned)*
- [metrics-retention.md](./metrics-retention.md) — Metrics and operational data retention and purge policy. *(planned)*
- [observability-request-context.md](./observability-request-context.md) — AsyncLocalStorage request context and correlation logging. *(planned)*
- [changelog-metrics.md](./changelog-metrics.md) — Changelog for the metrics API surface.
- [grafana-dashboard.json](./grafana-dashboard.json) — Grafana dashboard for the exported Prometheus metrics.
- [prometheus-rules.yml](./prometheus-rules.yml) — Prometheus alerting rules for the exported metrics.

## Data/Retention

- [database-choice-adr.md](./database-choice-adr.md) — ADR choosing SQLite for development and PostgreSQL for production.
- [persistence.md](./persistence.md) — Durable background job queue persistence model. *(planned)*
- [persistence-retention.md](./persistence-retention.md) — Persistence data retention, purge, and PII handling. *(planned)*
- [retention.md](./retention.md) — Automated PII retention and purge system. *(planned)*
- [retention-pii-fields.md](./retention-pii-fields.md) — PII field configuration for the retention purge job. *(planned)*
- [IDEMPOTENCY_PURGE_IMPLEMENTATION.md](./IDEMPOTENCY_PURGE_IMPLEMENTATION.md) — Implementation summary for the idempotency purge job. *(planned)*
- [ENV_ADDITIONS_FOR_IDEMPOTENCY_PURGE.md](./ENV_ADDITIONS_FOR_IDEMPOTENCY_PURGE.md) — Environment variables added for the idempotency purge job. *(planned)*
- [cache-middleware.md](./cache-middleware.md) — Response cache middleware keyed by route and tenant. *(planned)*
- [storage-ops.md](./storage-ops.md) — S3 object storage operations and health checks. *(planned)*
- [upload-validation.md](./upload-validation.md) — Post-upload MIME and size validation. *(planned)*

## Development/Testing

- [Test-Coverage-Analysis.md](./Test-Coverage-Analysis.md) — Coverage analysis for key middleware and service modules.
- [mutation-test-report.md](./mutation-test-report.md) — Historical mutation testing report.
- [typescript-plan.md](./typescript-plan.md) — Incremental TypeScript migration plan. *(planned)*
