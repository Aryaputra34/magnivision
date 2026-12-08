# Implementation Plan — Phase P2A: Hybrid Offline License System

- **Spec:** `docs/superpowers/specs/2026-11-25-camera-centric-platform-evolution-design.md` (Sections 4 & 7)
- **Date:** 2026-12-08
- **Scope (`packages/license`, `packages/contracts`, `apps/api`, `deploy/`, `docs/` + blueprint for `magnivision-license-issuer`):**
  - Zero-dependency `@magnivision/license` package (Node 22 `node:crypto` Ed25519): raw-bytes signed format `mv1.<b64url(payload)>.<b64url(sig)>`, `kid` multi-key keyring, `standard` vs `trial` (`machineId: "*"`, hard-capped `<= 35 days`), pure status & quota evaluation.
  - System event `license_expiring` in `packages/contracts/usecases/system/events.schema.json`.
  - Prisma singleton table `LicenseState` (`id = 1`, `CHECK ("id" = 1)`) for anti clock-rollback (`lastSeenAt`) & activation metadata, with `mv_api` SQL grants.
  - `apps/api/src/license/` module: `MachineIdService`, `LicenseService` (atomic file storage + DB clock state + deterministic soft-downgrade capping), `LicenseClockJob` (10-min monotonic clock advance + expiring warning event), and `GET/PUT /api/v1/license`.
  - Enforcement wiring across `UsecasesController`, `CamerasService`, `CameraUseCasesService`, `EngineCamerasService`, `WebhooksController`/`WebhookDispatcherService`, and `ExportJobsController`.
  - `cli.ts` commands (`machine-id`, `write-machine-id`) + `machine-id-init` one-shot container in `deploy/docker-compose.yml` (reusing `magnivision-api` image as `user: "0:0"` to read `0400` `/sys/class/dmi/id/product_uuid` while `api` stays non-root `uid 1000`).
  - Standalone internal repo blueprint for `magnivision-license-issuer` (CLI, `issued/` ledger, `sites.yaml`, `age`-encrypted 2-person key custody).
  - Unit tests, E2E tests, OpenAPI regeneration, and `docs/fe-contract.md` update.
- **Out of Scope:** Frontend Settings → License UI (`zoo-vision-fe`, covered by FE contract), Phase P3A/P3B release packaging & offline bundle (`MV_REGISTRY` / `install.sh` / `mvctl`), Ultralytics licensing decision.

---

## Confirmed Design Decisions

| # | Area | Final Decision |
|---|---|---|
| 1 | **Token signing format** | Sign raw ASCII bytes of `"mv1." + base64url(utf8(json))` with Ed25519 (`node:crypto`, zero third-party deps). Output format: `mv1.<b64url(payload)>.<b64url(sig)>`. Never rely on canonical JSON serialization. |
| 2 | **Key rotation (`kid`)** | Payload includes `kid` string; `packages/license` embeds a `kid -> publicKeyPem` map. Production Docker builds (`MV_LICENSE_BUILD=prod`) embed **only** production public keys and disable dev fallback; non-prod builds use dev public key + auto-generated dev trial license when no file exists. |
| 3 | **Trial licenses** | Support `type: "trial"` with `machineId: "*"` (default 30 days). Verifier enforces a hard cap `expiresAt - issuedAt <= 35 days` for any `machineId: "*"` token so long-lived wildcard keys are impossible. |
| 4 | **`machineId` on Linux non-root API** | `/sys/class/dmi/id/product_uuid` is `0400 root:root` while `api` runs as `USER node` (uid 1000). Use a one-shot init container `machine-id-init` (reusing `magnivision-api` image with `user: "0:0"`) running `node dist/cli.js write-machine-id` on every `docker compose up`, writing SHA-256 hex to a shared volume `/run/mv-machine/machine-id` mounted `:ro` into `api`. Non-Linux dev falls back cleanly to a persistent dev ID file. |
| 5 | **Storage split (File + DB)** | `${MV_DATA_DIR}/license/license.lic` (mounted `/data/license/license.lic`) is the source of truth so `pg_dump`/`pg_restore` across servers never overwrites a server's machine-bound license. Postgres `LicenseState` (singleton `id = 1`) stores runtime state (`lastSeenAt`, `lastLicenseId`, `installedAt`, `installedBy`, `lastExpiryWarningAt`). |
| 6 | **Anti clock-rollback** | `LicenseClockJob` advances `LicenseState.lastSeenAt` monotonically every 10 minutes (`now > lastSeenAt`). If `now < lastSeenAt - 24h`, status becomes `CLOCK_TAMPERED` (read-only mode + engine snapshot `[]`) until system clock is restored. |
| 7 | **Soft downgrade + deterministic cap** | Uploading a valid license with lower quotas than current active usage is **accepted** (never deadlocks renewal). UI shows `overQuota` warnings; API blocks new camera/use-case activations that exceed quota; `EngineCamerasService.snapshot()` applies a **deterministic cap** (`createdAt ASC, id ASC` for cameras; `createdAt ASC, useCase ASC` per camera; `createdAt ASC, cameraId ASC` per use case) so excess instances pause until admin disables them. |
| 8 | **Feature gating** | `features` gates `webhooks` (mutating endpoints + BullMQ event dispatching; read history remains available) and `pdf_export` (`POST /api/v1/exports/jobs`; existing PDF download & CSV exports stay accessible in read-only mode). |
| 9 | **Read-only on inactive license** | When status is `EXPIRED`, `UNLICENSED`, `INVALID`, `MACHINE_MISMATCH`, or `CLOCK_TAMPERED`: login, viewing events/intervals/reports, CSV export, and `GET/PUT /api/v1/license` remain available; `/internal/engine/cameras` returns `[]`; activating cameras/use cases and gated features return `403`. |

---

## Error Codes & API Contract

### New Error Codes (`apps/api/src/common/errors.ts`)
- `LICENSE_INVALID` (`400`) — malformed token, bad signature, unknown `kid`, wrong `machineId`, or already expired past grace on upload.
- `LICENSE_INACTIVE` (`403`) — current site license is `UNLICENSED`, `EXPIRED`, `INVALID`, `MACHINE_MISMATCH`, or `CLOCK_TAMPERED`.
- `LICENSE_QUOTA_EXCEEDED` (`403`) — `maxCameras` or global `useCases[id]` quota reached.
- `LICENSE_USE_CASE_NOT_LICENSED` (`403`) — requested use case has quota `0` / is absent from active license.
- `LICENSE_FEATURE_DISABLED` (`403`) — feature (`webhooks`, `pdf_export`) is not included in `license.features`.

### REST Endpoints (`/api/v1/license`)
- `GET /api/v1/license` (`USER`+):
  - Returns `{ status, mode, customer, type, issuedAt, expiresAt, graceEndsAt, daysRemaining, maxCameras, maxUseCasesPerCamera, effectiveMaxUseCasesPerCamera, useCases, features, usage, overQuota, clockTampered, warnings }`.
  - When actor is `MANAGER` or `SUPERADMIN`, also includes `{ machineId, licenseId, kid, installedAt, installedBy }`.
- `PUT /api/v1/license` (`MANAGER` or `SUPERADMIN`):
  - Accepts JSON `{ license: string }` (trimmed `mv1...` token) or raw `.lic` file upload (max 64 KiB).
  - Verifies signature, schema, `machineId` match (or valid `trial` `<= 35 days`), and that token is not already past `expiresAt + graceDays` (and not invalidated by `CLOCK_TAMPERED`).
  - Writes atomically to `LICENSE_FILE` (`tmp` + `fsync` + `rename`), updates `LicenseState`, records `AuditLog` (`action: 'license.install'`, redacting raw token signature), notifies engine via `ConfigNotifier` (broadcast resync), and returns the updated `GET /api/v1/license` view.

---

## Task Breakdown

- [x] **Task 0 — Pre-requisite Cleanup (P2A-0, in this repo):**
  - Replace the leftover MediaMTX MIT text in root `LICENSE` with the company's proprietary license notice.
  - Note: moving repos to the private GitHub org and updating `services/engine/models/manifest.json` private URLs is tracked operationally alongside P3A.

- [x] **Task 1 — `@magnivision/license` Package (`packages/license/`):**
  - Create `packages/license/package.json` (`@magnivision/license`, zero runtime deps, Node `>= 22`, `"test": "node --test"`).
  - Implement:
    - `src/types.ts`: `LicensePayload`, `LicenseType` (`standard | trial`), `LicenseFeature` (`webhooks | pdf_export`), `LicenseStatus`, `LicenseKeyring`, `VerifiedLicense`, `LicenseEvaluation`.
    - `src/codec.ts`: `encodeLicense(payload, privateKeyPem)`, `parseLicense(raw)` (`mv1.<b64url(payload)>.<b64url(sig)>`), `verifyLicense(raw, keyring)` using `node:crypto` `sign`/`verify(null, ...)`.
    - `src/validator.ts`: strict runtime validation of payload fields (`schemaVersion === 1`, non-empty `kid`/`licenseId`/`customer`, ISO timestamps with `expiresAt > issuedAt`, `trial` wildcard hard cap `<= 35 days`, non-negative integer quotas, valid `features` strings).
    - `src/evaluate.ts`: pure `evaluateLicense({ raw, keyring, machineId, now, lastSeenAt, clockSkewToleranceMs })` handling `UNLICENSED`, `INVALID`, `MACHINE_MISMATCH`, `CLOCK_TAMPERED`, `EXPIRED`, `GRACE`, `ACTIVE`, plus `daysRemaining` & `expiringSoon` (`<= 30 days`).
    - `src/keys.ts`: `DEV_KEYRING` (committed dev public key + helper `DEV_PRIVATE_KEY` for test/dev auto-license only) and `PROD_KEYRING` (placeholder/real production public keys map by `kid`).
    - `src/fingerprint.ts`: deterministic `hashMachineFingerprint({ machineId, productUuid })` (`sha256` hex).
  - Add thorough `node --test` unit tests covering valid standard/trial, tampered byte, wrong `kid`, key rotation (2 keys), wildcard > 35 days rejected, grace period boundaries, clock rollback > 24h vs <= 24h.
  - Wire `"@magnivision/license": "file:../../packages/license"` in `apps/api/package.json` and copy `packages/license` in `apps/api/Dockerfile` (with build arg `MV_LICENSE_BUILD=prod|dev`, defaulting `prod` in release builds).

- [x] **Task 2 — System Contract Event (`packages/contracts/`):**
  - Add `license_expiring` to `packages/contracts/usecases/system/events.schema.json` (fields: `licenseId`, `status` (`ACTIVE | GRACE`), `expiresAt`, `daysRemaining`) + example message.
  - Run `npm run generate && npm run check && npm test` in `packages/contracts`.

- [x] **Task 3 — Prisma Schema & Migration (`apps/api/prisma/`):**
  - Add singleton model `LicenseState` (`id Int @id @default(1)`, `lastSeenAt DateTime @db.Timestamptz(3)`, `lastLicenseId String?`, `installedAt DateTime? @db.Timestamptz(3)`, `installedBy String?`, `lastExpiryWarningAt DateTime? @db.Timestamptz(3)`, `updatedAt DateTime @updatedAt @db.Timestamptz(3)`).
  - Create migration `apps/api/prisma/migrations/<timestamp>_p2a_license_state/migration.sql` with `CHECK ("id" = 1)`, initial row seed (`id = 1, lastSeenAt = now()`), and `GRANT SELECT, INSERT, UPDATE ON "LicenseState" TO mv_api;`.
  - Run `npx prisma generate` and verify `append-only.e2e-spec.ts` remains green.

- [x] **Task 4 — Environment Config, Error Codes & CLI Commands (`apps/api/src/`):**
  - Add `LICENSE_FILE` (default `/data/license/license.lic`), `MACHINE_ID_FILE` (default `/run/mv-machine/machine-id`), and `LICENSE_MODE` (`prod` | `dev`, forced to `prod` in production Docker build) to `apps/api/src/config/env.ts` and `env.spec.ts`.
  - Add the 5 license error codes to `apps/api/src/common/errors.ts`.
  - Add `machine-id` and `write-machine-id` commands to `apps/api/src/cli.ts`:
    - `write-machine-id --out <path>` reads `/host/machine-id` and `/host/product-uuid` (if present), computes SHA-256 via `@magnivision/license`, and writes `0644` atomically.
    - `machine-id` prints the active `machineId` for operator copy/paste.

- [x] **Task 5 — Core License Module (`apps/api/src/license/`):**
  - `machine-id.service.ts`: reads `MACHINE_ID_FILE` on startup; in `LICENSE_MODE=dev` without Linux host file, creates/reads persistent `${dirname(LICENSE_FILE)}/.dev-machine-id`.
  - `license.service.ts`:
    - Loads & caches evaluated license state from `LICENSE_FILE` + `LicenseState.lastSeenAt` (reloads on `install()` and on periodic clock tick / mtime change).
    - In `LICENSE_MODE=dev` when `LICENSE_FILE` is absent, auto-synthesizes an in-memory dev trial license covering all assignable use cases & features so local dev and existing E2E suites continue working out of the box.
    - Exposes enforcement helpers:
      - `assertActive()`
      - `assertCanEnableCameras(additionalEnabled: number, tx?)`
      - `assertCanEnableUseCase(cameraId: string, useCase: string, tx?)` (checks licensed, global quota, and `effectiveMax = min(license.maxUseCasesPerCamera, siteSettings.maxUseCasesPerCamera)`)
      - `assertFeature(feature: LicenseFeature)`
      - `capEngineSnapshot(cameras)` — deterministic soft-downgrade cap (`createdAt ASC, id ASC` for cameras; `createdAt ASC, useCase ASC` per camera; `createdAt ASC, cameraId ASC` per use case)
      - `getView(role)` & `getOverQuotaSummary()`
      - `install(rawToken, actor)` — verifies, atomic writes `LICENSE_FILE`, updates `LicenseState`, triggers engine resync.
  - `license-clock.job.ts`: `@Interval(10 * 60 * 1000)` when `JOBS=on`: advances `LicenseState.lastSeenAt` if `now > lastSeenAt`; checks clock rollback; emits `system.license_expiring` event at most once per 24h when `daysRemaining <= 30` or in `GRACE`.
  - `license.controller.ts` & `dto/license.dto.ts`: `GET /api/v1/license` and `PUT /api/v1/license` (with `AuditLog` redaction in `audit/redact.ts`).
  - `license.module.ts` (Global module wired into `AppModule`).

- [x] **Task 6 — Enforcement Wiring in Existing Modules:**
  - `apps/api/src/usecases/usecases.controller.ts`: set `licensed` and `quota` from `LicenseService` instead of hardcoded `assignable` / `null`.
  - `apps/api/src/cameras/cameras.service.ts`:
    - Enforce `assertActive()`, `maxCameras`, `useCases` license/quota, and `effectiveMax` on `create()` and `update()` (when enabling a disabled camera).
  - `apps/api/src/cameras/camera-usecases.service.ts`:
    - Enforce `assertActive()`, `LICENSE_USE_CASE_NOT_LICENSED`, `LICENSE_QUOTA_EXCEEDED`, and `effectiveMax = min(license.maxUseCasesPerCamera, siteSettings.maxUseCasesPerCamera)` on `attach()` and `update()` (when toggling `enabled: false -> true`).
  - `apps/api/src/engine-internal/engine-cameras.service.ts`:
    - Return `[]` if license is not `ACTIVE` or `GRACE`.
    - Apply `license.capEngineSnapshot(...)` deterministically so downgraded licenses immediately respect the new quota ceiling without breaking existing camera records.
  - `apps/api/src/webhooks/webhooks.controller.ts` & `webhook-dispatcher.service.ts`:
    - Gate `create`, `update`, `rotateSecret`, `test` with `license.assertFeature('webhooks')`; skip dispatching events in `WebhookDispatcherService` when `webhooks` is not licensed or license is inactive.
  - `apps/api/src/exports/export-jobs.controller.ts`:
    - Gate `POST /api/v1/exports/jobs` with `license.assertFeature('pdf_export')`; keep `GET` download & CSV exports unrestricted.

- [x] **Task 7 — Docker Compose & Deploy Config (`deploy/`):**
  - Update `deploy/docker-compose.yml`:
    - Add `machine-id-init` one-shot service (`user: "0:0"`, `restart: "no"`, mounts `/etc/machine-id:/host/machine-id:ro`, `/sys/class/dmi/id/product_uuid:/host/product-uuid:ro`, named volume `machine_id:/run/mv-machine`, command `["node", "dist/cli.js", "write-machine-id", "--out", "/run/mv-machine/machine-id"]`).
    - Mount `machine_id:/run/mv-machine:ro` and `${MV_DATA_DIR:-./data}/license:/data/license` into `api`, and set `LICENSE_FILE=/data/license/license.lic`, `MACHINE_ID_FILE=/run/mv-machine/machine-id`.
    - Keep `docker-compose.override.yml.example` friendly for Windows/macOS laptops where `/sys/class/dmi/id/product_uuid` does not exist.
  - Update `deploy/.env.example` and `deploy/README.md` (`mkdir -p data/license` + `chown 1000:1000`).

- [x] **Task 8 — Internal Issuer CLI Blueprint (`docs/license-issuer-blueprint.md`):**
  - Document the exact structure and reference implementation of the separate private repo `magnivision-license-issuer`:
    - `mv-license keygen` (outputs public key PEM + instructions to encrypt private key with `age -p -o prod-2026-01.key.age`),
    - `mv-license issue` (reads `age -d` key from stdin/fd, validates payload, emits `.lic`, appends record to `issued/ledger.jsonl`),
    - `mv-license verify` & `mv-license inspect`,
    - `sites.yaml` template (customer, site, server, `machineId`, deployed version, `licenseId`, `expiresAt`),
    - 2-person passphrase & key rotation SOP.

- [x] **Task 9 — Tests, OpenAPI Regeneration & FE Contract:**
  - Unit tests: `packages/license` suite, `license.service.spec.ts` (including deterministic soft-downgrade capping, clock rollback, grace window, feature gating), `license-clock.job.spec.ts`.
  - E2E tests (`apps/api/test/license.e2e-spec.ts`):
    - Unlicensed startup → read-only works, engine snapshot `[]`, camera activation rejected (`403`).
    - Upload valid `standard` license (Client A: `maxCameras: 2`, `vehicle_gate: 1`, `features: []`) → `GET /api/v1/usecases` reflects quotas; camera #3 rejected (`403 LICENSE_QUOTA_EXCEEDED`); `vehicle_gate` #2 rejected; `cashier_presence` rejected (`403 LICENSE_USE_CASE_NOT_LICENSED`); webhook create & PDF export rejected (`403 LICENSE_FEATURE_DISABLED`).
    - Soft downgrade upload (from `vehicle_gate: 2` → `1` while 2 are active) → upload succeeds (`200`), `overQuota` reported, new enable blocked, `/internal/engine/cameras` deterministically caps to oldest 1 instance.
    - Trial license (`machineId: "*"`, 30 days) accepted; wildcard > 35 days rejected (`400 LICENSE_INVALID`).
    - Expired inside grace → continues running with `GRACE` status; expired past grace → engine snapshot `[]`, read-only reports/CSV still work.
    - Clock rollback > 24h → status `CLOCK_TAMPERED`, engine snapshot `[]`.
  - Regenerate `apps/api/openapi.json` and `apps/api/openapi-integration.json` (`npm run openapi:check`).
  - Update `docs/fe-contract.md` with `/api/v1/license` contract, error codes, and UI banner/gating rules for `zoo-vision-fe`.
  - Run full CI verification (`packages/license` test, `packages/contracts` check/test, `apps/api` unit + e2e + lint + build).
