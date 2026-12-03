# Implementation Plan — Phase P2B: Public Integration OpenAPI & Webhook Module

- **Spec:** `docs/superpowers/specs/2026-11-25-camera-centric-platform-evolution-design.md` (Sections 5 & 7)
- **Date:** 2026-12-02
- **Scope (`apps/api`, `deploy/`, `docs/`):**
  - Public Integration OpenAPI (`/api/integration-docs`, `/api/integration-docs-json`, `/api/integration-docs-yaml`) filtered to `@ApiTags('Integration')` endpoints with pruned schemas and `MANAGER`+ role gating, plus static `apps/api/openapi-integration.json`.
  - Prisma schema (`WebhookEndpoint`, `WebhookDelivery`) & SQL migration with `zoo_api` table + sequence grants.
  - `apps/api/src/webhooks/` module: CRUD + AES-256-GCM secret encryption (`UrlCipher`) + secret rotation + SSRF/DNS-rebinding validator + decoupled `IngestService.committed$` dispatcher + BullMQ `webhooks` queue/worker with exact Spec 5.2 backoff (`2s`, `10s`, `30s`, `2m`, `10m`) + HMAC-SHA256 signing + synchronous `POST /api/v1/webhooks/:id/test` + cursor-paginated delivery log.
  - 7-day `WebhookDelivery` cleanup sweep in `RetentionJob`.
  - Unit tests, E2E tests (including Spec Section 7 #5 resilience test), `openapi.json` + `openapi-integration.json` regeneration, `deploy/.env.example` / `docker-compose.yml`, and `docs/fe-contract.md`.
- **Out of Scope:** Frontend webhook UI (`zoo-vision-fe`), Phase P2A Hybrid License module (`apps/api/src/license/`).

---

## Confirmed Design Decisions

| # | Area | Final Decision |
|---|---|---|
| 1 | **Integration OpenAPI route mapping** | Tag `GET /api/v1/cameras`, `GET /api/v1/cameras/:id`, `GET /api/v1/camera-status`, `GET /api/v1/cameras/:id/status`, `GET /api/v1/usecases`, `GET /api/v1/events`, `GET /api/v1/intervals`, `GET /api/v1/reports/*`, and `/api/v1/webhooks/*` with `@ApiTags('Integration')`. Prune unreferenced `components.schemas`. |
| 2 | **Swagger & RBAC access** | Under `SWAGGER=superadmin`: `/api/docs*` requires `SUPERADMIN`, `/api/integration-docs*` requires `MANAGER` (`MANAGER` or `SUPERADMIN`), `USER` & anonymous get `404`. All `/api/v1/webhooks/*` routes require `@MinRole('MANAGER')` so `USER` API tokens stay strictly read-only. |
| 3 | **Direct `bullmq` integration** | Use `bullmq` directly with dedicated `ConnectionOptions` parsed from `REDIS_URL` (`maxRetriesPerRequest: null` on Worker). Initialize `Queue` in `onModuleInit()`, start `Worker` only when `JOBS=on`, close cleanly in `onModuleDestroy()` so `npm run openapi` / `swagger.spec.ts` never open Redis sockets. |
| 4 | **Retry backoff & `WebhookDelivery` logging** | `attempts: 6` (1 initial + 5 retries) with custom backoff `[2s, 10s, 30s, 2m, 10m]` (DI-overridable for fast E2E tests). Write one append-only `WebhookDelivery` row per attempt (`DELIVERED` or `FAILED`); no `UPDATE` grant for `zoo_api`. |
| 5 | **SSRF protection & on-prem LAN** | Enforce `http:`/`https:`, block credentials, block link-local/metadata/unspecified unconditionally, block DNS rebinding & redirects (`redirect: 'error'`). Private LAN requires `WEBHOOK_ALLOW_PRIVATE_LAN=true`; loopback requires `WEBHOOK_ALLOW_LOOPBACK=true`. |
| 6 | **Synchronous test endpoint** | `POST /api/v1/webhooks/:id/test` fires 1 synchronous dummy `webhook.test` event (no BullMQ retry), logs 1 `WebhookDelivery` row (`attempts: 1`), and returns `{ delivered, deliveryId, httpStatus, latencyMs, error }`. |
| 7 | **Catalog validation, qualified `eventTypes` & `payloadVersion`** | `useCases` and qualified `<useCase>.<type>` `eventTypes` are validated against `ContractsService` on create/update; webhook JSON bodies include `payloadVersion: 1`. |

---

## Task Breakdown

- [x] **Task 1 — Dependencies & Environment Config:** Install `bullmq` in `apps/api`; add `WEBHOOK_ALLOW_PRIVATE_LAN` & `WEBHOOK_ALLOW_LOOPBACK` to `env.ts`, `env.spec.ts`, `deploy/.env.example`, and `deploy/docker-compose.yml`.
- [x] **Task 2 — Prisma Schema & Migration:** Add `WebhookEndpoint` & `WebhookDelivery`, migration `20261202090000_p2b_webhooks` with `zoo_api` table + sequence grants, `prisma generate`, and `append-only.e2e-spec.ts` update.
- [x] **Task 3 — Public Integration OpenAPI (`/api/integration-docs`):** Tag Integration endpoints, add `createIntegrationOpenApiDocument` with schema pruning, generalize `docsAccess(resolver, minRole)`, mount in `bootstrap.ts`, and emit `openapi-integration.json` in `write-openapi.ts`.
- [x] **Task 4 — Webhook Core:** Implement `webhook-url.validator.ts`, `webhook-signer.ts`, `webhook-matcher.ts`, and `webhook-payload.ts`.
- [x] **Task 5 — Webhook CRUD & DTOs:** Implement `dto/webhook.dto.ts`, `webhooks.service.ts`, `webhooks.controller.ts` with `UrlCipher` encryption, `AuditLog` redaction (`redact.ts`), secret rotation, test endpoint, and cursor-paginated delivery log.
- [x] **Task 6 — BullMQ Queue, Worker & Ingest Dispatcher:** Implement `webhook-delivery.client.ts`, `webhook-queue.service.ts`, `webhook-worker.service.ts`, `webhook-dispatcher.service.ts`, `webhooks.module.ts`, and wire into `AppModule`.
- [x] **Task 7 — RetentionJob Cleanup:** Add batched 7-day `WebhookDelivery` cleanup sweep to `RetentionJob`.
- [x] **Task 8 — Tests, OpenAPI Regeneration & Verification:** Unit tests, E2E tests (`swagger.e2e-spec.ts`, `webhooks.e2e-spec.ts`, `append-only.e2e-spec.ts`), `openapi.json` + `openapi-integration.json`, `docs/fe-contract.md`, and full verification suite.
