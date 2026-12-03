# ADR-010: Public Integration OpenAPI & BullMQ Async Webhook Delivery

* **Status**: Accepted
* **Date**: 2026-12-03
* **Deciders**: MagniVision Backend Engineering Team
* **Technical Domain**: Public Integration API (`apps/api/src/openapi`), Webhooks & BullMQ (`apps/api/src/webhooks`), Retention (`apps/api/src/jobs`)
* **Related Spec**: [`2026-11-25-camera-centric-platform-evolution-design.md`](../superpowers/specs/2026-11-25-camera-centric-platform-evolution-design.md) (§5 & §7)

---

## Context and Problem Statement

Clients need to integrate MagniVision analytics with external ERP, POS, BI, and alerting systems without embedding customer-specific business logic into the core dashboard (`zoo-vision-fe`).

This introduced three architectural questions:

1. **Documentation boundary:** How do we give third-party integrators and site `MANAGER`s OpenAPI docs without exposing `SUPERADMIN`-only internal/admin routes and DTO schemas?
2. **Delivery queue mechanism:** Should outbound webhooks use direct HTTP `fetch()` from `IngestService`, Postgres polling (like `Evidence` and `ExportJob`), or a Redis-backed job queue (`BullMQ`)?
3. **Security & contract evolution:** How do we prevent SSRF against host/cloud metadata while supporting on-premise LAN receivers, prevent silent filter typos, avoid event-name collisions across use cases, and keep webhook payloads versioned?

---

## Decision

1. **Separated Integration OpenAPI (`/api/integration-docs`)**:
   * Marked stable third-party endpoints (`GET /cameras`, `GET /cameras/:id`, `GET /camera-status`, `GET /cameras/:id/status`, `GET /usecases`, `GET /events`, `GET /intervals`, `GET /reports/*`, and `/webhooks/*`) with `@ApiTags('Integration')`.
   * Added `createIntegrationOpenApiDocument()` to filter `paths` strictly to `Integration`-tagged operations and recursively prune unreachable `components.schemas` so admin DTOs never leak.
   * Generalized `docsAccess(resolver, minRole)`: under `SWAGGER=superadmin`, `/api/docs*` stays `SUPERADMIN`-only while `/api/integration-docs*` opens to `MANAGER`+. Both `openapi.json` and `openapi-integration.json` are generated and checked by `npm run openapi:check`.
   * Reused existing `zv_...` Bearer API tokens: `USER` tokens act as read-only integration tokens (including `/media/snapshots/*`), while `MANAGER`+ tokens can also manage and test webhooks.

2. **Direct `bullmq` Over Existing Redis (Decoupled from Ingest)**:
   * Chose **BullMQ on Redis** instead of Postgres polling (lower latency for near-real-time event delivery, higher throughput without DB poll load) and instead of inline `fetch()` or in-memory timers (zero impact on `IngestService` and durable retries across API restarts via Redis AOF).
   * Used `bullmq` **directly** rather than `@nestjs/bullmq`:
     * Initializes `Queue` in `onModuleInit()` and closes cleanly in `onModuleDestroy()`, guaranteeing `npm run openapi` and `swagger.spec.ts` (which never call `app.init()`) open zero Redis sockets.
     * Uses dedicated `ConnectionOptions` parsed from `REDIS_URL` (`maxRetriesPerRequest: null` for `Worker`), keeping the shared `REDIS` client's fail-fast `commandTimeout: 5000` intact.
     * Starts `WebhookWorkerService` only when `JOBS=on` so multi-replica deployments with `JOBS=off` do not spawn duplicate workers.
   * `WebhookDispatcherService` subscribes fire-and-forget to `IngestService.committed$` (catching and logging all errors) with a 30s active-endpoint cache invalidated locally and via `RedisPubSub` (`webhooks:changed`).

3. **Retry Backoff, Append-Only Observability & Synchronous Test**:
   * Configured `attempts: 6` (1 initial + 5 retries) with a custom BullMQ backoff strategy matching Spec §5.2 (`2s`, `10s`, `30s`, `2m`, `10m`) and a DI token (`WEBHOOK_BACKOFF_MS`) for deterministic fast E2E testing.
   * Each attempt writes one append-only `WebhookDelivery` row (`DELIVERED` or `FAILED`, HTTP status, attempt number, latency, truncated error). `zoo_api` receives `SELECT, INSERT, DELETE` plus `USAGE, SELECT` on `WebhookDelivery_id_seq` — no `UPDATE` grant. `RetentionJob` prunes rows older than 7 days in batches of 500.
   * `POST /api/v1/webhooks/:id/test` executes a single synchronous signed `webhook.test` delivery (no BullMQ retry storm), logs a `WebhookDelivery` row, and returns `{ delivered, deliveryId, httpStatus, latencyMs, error }`.

4. **Security, Catalog Validation & Versioned Payloads**:
   * Signing secrets are encrypted at rest with `UrlCipher` (AES-256-GCM), shown only once on create and `POST /webhooks/:id/rotate-secret`, and added to `AuditInterceptor`'s secret redaction list (`secret`, `secretEnc`).
   * Every POST carries `X-Webhook-Id`, `X-Event-Id`, `X-Webhook-Timestamp` (unix ms), and `X-Signature-256: sha256=HMAC-SHA256(secret, "${timestamp}.${rawBody}")`, with `payloadVersion: 1` in the JSON body.
   * `useCases` and qualified `<useCase>.<type>` `eventTypes` (e.g. `vehicle_gate.vehicle_crossing`) are validated against `ContractsService` on create/update to eliminate silent typos and future cross-use-case event name collisions.
   * URLs are validated on CRUD **and** re-resolved via `dns.lookup(..., { all: true })` before delivery with `redirect: 'error'`. Non-`http(s)`, credentials, link-local/metadata/unspecified ranges are always blocked; RFC1918/ULA LAN receivers require explicit `WEBHOOK_ALLOW_PRIVATE_LAN=true`; loopback requires `WEBHOOK_ALLOW_LOOPBACK=true` (dev/tests).

---

## Consequences

* **Positive**
  * Slow or offline webhook receivers never delay `IngestService` event persistence.
  * Integrators receive a clean, self-contained OpenAPI contract (`openapi-integration.json` & `/api/integration-docs`) and reproducible HMAC-SHA256 verification.
  * Validated, qualified `<useCase>.<type>` filters remain forward-compatible with a future multi-action Event Rules engine without schema changes.
* **Negative / Trade-offs**
  * Adds `bullmq` as a runtime dependency and dedicated Redis connections when `JOBS=on`.
  * Webhook `eventTypes` use qualified `<useCase>.<type>` while `GET /api/v1/events?types=` remains unqualified (explicitly documented in Swagger, `docs/fe-contract.md`, and `docs/integration-guide.md`).
* **Operational**
  * On-premise sites integrating with LAN ERP/POS servers must explicitly set `ZOO_WEBHOOK_ALLOW_PRIVATE_LAN=true` in `deploy/.env`.
  * Future Phase P2A Hybrid License gating can be added as a single `LicenseService.assertFeature('webhooks')` check in `WebhooksController` / `WebhookDispatcherService`.

---

## Verification (2026-12-03)

* **Unit tests (`apps/api`)**: 7/7 P2B suites (45/45 tests) passed covering HMAC signing, SSRF & DNS-rebinding checks (IPv4, IPv6, IPv4-mapped IPv6), qualified matcher, catalog validation, custom backoff schedule, fire-and-forget dispatcher, and Integration OpenAPI pruning.
* **E2E tests (`apps/api`, Testcontainers Postgres + Redis)**: `webhooks.e2e-spec.ts`, `swagger.e2e-spec.ts`, `append-only.e2e-spec.ts`, and `retention.e2e-spec.ts` passed (4/4 suites, 32/32 tests), including the resilience scenario (target `503` → immediate Postgres ingest → BullMQ retry logs `FAILED` → target `200` → retry succeeds with valid `X-Signature-256` and `payloadVersion: 1`).
* **Build, Lint & OpenAPI**: `prisma validate`, `nest build`, `eslint`, and `npm run openapi` passed with 0 errors.
