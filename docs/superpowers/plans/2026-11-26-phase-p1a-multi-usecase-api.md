# Implementation Plan — Phase P1A: Multi-UseCase Contracts, Prisma Migration & Backend API

- **Spec:** `docs/superpowers/specs/2026-11-25-camera-centric-platform-evolution-design.md` (Sections 3.1–3.3 & 7)
- **Date:** 2026-11-26
- **Prerequisite:** Phase P0 merged (`fec12d1`, including `SiteSettings.brandSubtitle` & `brandLogoUrl`).
- **Scope:** `packages/contracts`, `apps/api` (Prisma schema & zero-data-loss migration, REST API, Redis status/debug/pubsub, `/internal/engine/cameras`, `demo-seed`/`demo-feed`, `openapi.json` regeneration, unit & e2e tests), `tools/import_yaml_config.py`, and `docs/fe-contract.md`.
- **Out of Scope:** Python engine refactor (`services/engine`, Phase P1B), Frontend (`zoo-vision-fe`, Phase P1C), Ed25519 Hybrid License module (Phase P2A).

---

## Confirmed Design Decisions

| # | Area | Final Decision |
|---|---|---|
| 1 | **`usecase.json` metadata language** | **English** — consistent with existing `label` & `metrics.json` (e.g. `"In"`, `"Out"`, `"persons"`). |
| 2 | **`CameraStatus` & WS `status.snapshot`** | **Clean cutover** on REST/WS to `{ state, fps, lastFrameAt, restarts, updatedAt, useCases }`, with a **defensive fallback parser** in `CameraStatusService` for legacy Redis hashes (`useCase` without `useCases`) during the P1A → P1B transition. |
| 3 | **REST API & importer cutover** | **Clean hard cutover** per Spec 3.3A (`POST /cameras` accepts `useCases[]`, `PUT /cameras/:id/usecases/:useCase/config`, `GET /media/debug/:cameraId/:useCase`), and update `tools/import_yaml_config.py` + `tools/tests/test_import_yaml_config.py` in P1A. |
| 4 | **`SiteSettings.maxUseCasesPerCamera`** | **Soft limit (non-destructive)**, default `4`, validated integer **`1..16`**. Lowering below a camera's current active count is allowed; existing active use cases continue running, while attaching/enabling more returns `409 MAX_USE_CASES_REACHED`. |
| 5 | **Quota fields in `GET /api/v1/usecases`** | Include immediately in P1A: `licensed` (`true` for assignable, `false` for `system`), `quota: null` (unlimited before P2A), and `used` (live DB count of enabled `CameraUseCase` rows) so FE P1C contract stays stable through P2A. |
| 6 | **Demo stack (`demo-seed` & `demo-feed`)** | Keep the **5 existing demo cameras** (using `useCases[]`) **+ 1 multi-usecase camera** (`demo_restaurant_hub` running `restaurant_counter` + `restaurant_table`). |
| 7 | **Engine fixture & docs** | Add new `packages/contracts/fixtures/engine-camera-multi.json` (keep `engine-camera.json` intact until P1B so `engine.yml` CI stays green), save this plan in `docs/superpowers/plans/`, and update `docs/fe-contract.md`. |

---

## Task Breakdown

### Task 1 — `packages/contracts`: Metadata `summary[]`, WS `status.snapshot` & Multi-UseCase Fixture

- [ ] Expand all 6 `packages/contracts/usecases/<id>/usecase.json` files with English `description`, `category`, `defaultFps`, and `summary[]`:
  - `vehicle_gate`: `category: "traffic"`, `defaultFps: 5`, `summary`: `inCount` (`counter`), `outCount` (`counter`).
  - `cashier_presence`: `category: "retail"`, `defaultFps: 2`, `summary`: `clerkPresent` (`status`, `toneMap: { "true": "ok", "false": "warning" }`), `clerkCount` (`gauge`), `visitorCount` (`gauge`).
  - `restaurant_counter`: `category: "hospitality"`, `defaultFps: 2`, `summary`: `occupancy` (`gauge`, `unit: "persons"`), `maxCapacity` (`gauge`).
  - `restaurant_table`: `category: "hospitality"`, `defaultFps: 1`, `summary`: `occupiedTables` (`gauge`), `totalTables` (`gauge`), `occupancyRatePct` (`gauge`, `unit: "%"`) .
  - `horse_riding`: `category: "recreation"`, `defaultFps: 5`, `summary`: `activeHorses` (`gauge`), `departures` (`counter`), `returns` (`counter`).
  - `system`: `category: "system"`, `defaultFps: null`, `summary: []`.
- [ ] Update `packages/contracts/src/index.js` & `packages/contracts/src/index.d.ts` (`loadRegistry()` and `UseCaseContract` / `UseCaseSummaryItem`).
- [ ] Update `packages/contracts/ws/server/status.snapshot.schema.json`, `packages/contracts/ws/examples/status.snapshot/{valid,invalid}/*.json`, and `packages/contracts/test/ws.test.mjs` for `CameraStatus.useCases`.
- [ ] Add `packages/contracts/fixtures/engine-camera-multi.json` (leave `engine-camera.json` untouched until P1B).
- [ ] Add CI assertions in `packages/contracts/test/usecases.test.mjs` validating `description`, `category`, `defaultFps`, `summary[]` bounds (`1..4` for assignable), `field` presence in `live.schema.json.properties`, valid `kind`, and valid `toneMap`.
- [ ] Run `npm run generate`, `npm test`, and `npm run check` in `packages/contracts`; confirm `services/engine/contracts/**` has no unintended changes.

### Task 2 — Prisma Schema & Zero-Data-Loss SQL Migration

- [ ] Update `apps/api/prisma/schema.prisma`:
  - `Camera`: remove `useCase`, `activeVersion`, `versions`; set `targetFps` default to `10`; add `useCases CameraUseCase[]`.
  - Add `CameraUseCase` (`id @db.Uuid`, `cameraId`, `useCase`, `enabled @default(true)`, `targetFps @default(5)`, `activeVersion`, `createdAt`, `updatedAt`, `versions`, `@@unique([cameraId, useCase])`, `@@index([useCase, enabled])`, `onDelete: Cascade, onUpdate: Restrict`).
  - Replace `CameraConfigVersion` with `CameraUseCaseConfigVersion` (`cameraUseCaseId @db.Uuid`, `version`, `settings`, `schemaVersion`, `authorType`, `authorId`, `authorName`, `note`, `createdAt`, `@@id([cameraUseCaseId, version])`, `onDelete: Cascade, onUpdate: Restrict`).
  - `Metric`: change PK to `@@id([cameraId, useCase, name, minute])`.
  - `Event`: add `@@index([cameraId, useCase, time])`.
  - `Interval`: add `@@index([cameraId, useCase, start])`.
  - `SiteSettings`: add `maxUseCasesPerCamera Int @default(4)`.
- [ ] Create atomic zero-data-loss migration `apps/api/prisma/migrations/20261126090000_p1a_multi_usecase/migration.sql`:
  1. Add `SiteSettings.maxUseCasesPerCamera` (`DEFAULT 4`) and alter `Camera.targetFps` default to `10`.
  2. Create `CameraUseCase` and `CameraUseCaseConfigVersion` with PKs, FKs, and indexes.
  3. Migrate every existing `Camera` row into an active `CameraUseCase` row (`enabled = true`).
  4. Migrate historical switched `(cameraId, useCase)` pairs from `CameraConfigVersion` into disabled `CameraUseCase` rows (`enabled = false`, `activeVersion = MAX(version)`).
  5. Copy all `CameraConfigVersion` rows into `CameraUseCaseConfigVersion`.
  6. Alter `Metric` PK to `("cameraId", "useCase", "name", "minute")`.
  7. Create composite indexes on `Event` and `Interval`.
  8. Drop `CameraConfigVersion`, `Camera.useCase`, and `Camera.activeVersion`.
  9. Grant `zoo_api` permissions:
     - `GRANT SELECT, INSERT, UPDATE, DELETE ON "CameraUseCase" TO zoo_api;`
     - `GRANT SELECT, INSERT, DELETE ON "CameraUseCaseConfigVersion" TO zoo_api;` (no `UPDATE` — preserves append-only config history).
- [ ] Run `npx prisma generate` in `apps/api`.
- [ ] Update `apps/api/test/setup/db.ts`, `apps/api/test/helpers/analytics.ts`, and `apps/api/test/append-only.e2e-spec.ts`.

### Task 3 — `SiteSettings.maxUseCasesPerCamera`, Error Codes, `ConfigNotifier` & `GET /api/v1/usecases`

- [ ] Add `maxUseCasesPerCamera` (default `4`, `1..16`, soft limit) to `SiteSettingsService`, `SiteSettingsDto`, `UpdateSiteSettingsDto` (not on public `SiteBrandingDto`), and tests.
- [ ] Add `'USE_CASE_ALREADY_ATTACHED'` and `'MAX_USE_CASES_REACHED'` to `ERROR_CODES` in `apps/api/src/common/errors.ts`.
- [ ] Update `ConfigNotifier.notify(cameraId, version, useCase?)` in `apps/api/src/cameras/config-notifier.ts` to emit `{ cameraId, ...(useCase ? { useCase } : {}), version }`.
- [ ] Update `UseCaseDto` & `UsecasesController` to return `description`, `category`, `defaultFps`, `summary`, `licensed`, `quota: null`, and `used` (via Prisma `cameraUseCase.groupBy`).

### Task 4 — Refactor Cameras CRUD & Add `/api/v1/cameras/:id/usecases/...`

- [ ] Create `apps/api/src/cameras/dto/camera-usecase.dto.ts` (`CameraUseCaseViewDto`, `AttachCameraUseCaseDto`, `UpdateCameraUseCaseDto`).
- [ ] Refactor `CameraView`, `CameraViewDto`, `CreateCameraDto` (`useCases?: AttachCameraUseCaseDto[]`), `SaveConfigDto` (remove `useCase`), and `ConfigVersionDto`.
- [ ] Update `CamerasService` & `CamerasController` to include sorted `useCases[]`, support 0..N initial `useCases` on create with duplicate + `maxUseCasesPerCamera` validation, and publish camera-level `cfg:changed`.
- [ ] Add `CameraUseCasesService` & `CameraUseCasesController` (`@Controller('cameras/:id/usecases')`):
  - `POST /api/v1/cameras/:id/usecases` (`SUPERADMIN`, `201`) — row-locks parent `Camera` in transaction, enforces uniqueness (`409 USE_CASE_ALREADY_ATTACHED`), `maxUseCasesPerCamera` when `enabled !== false` (`409 MAX_USE_CASES_REACHED`), schema & model checks, audit, `cfg:changed`.
  - `PATCH /api/v1/cameras/:id/usecases/:useCase` (`MANAGER` for `enabled`, `SUPERADMIN` for `targetFps`, `200`) — enforces `403 ROLE_REQUIRED` on `targetFps` change, enforces `maxUseCasesPerCamera` on `false -> true`, preserves config versions, audit, `cfg:changed`.
  - `DELETE /api/v1/cameras/:id/usecases/:useCase` (`SUPERADMIN`, `204`) — cascades `CameraUseCaseConfigVersion`, keeps `Event`/`Interval`/`Metric` intact, audit, `cfg:changed` with `version: null`.
- [ ] Refactor `CameraConfigController` (`@Controller('cameras/:id/usecases/:useCase/config')`) & `ConfigVersionsService`:
  - `GET /`, `PUT /` (`200`), `GET /versions`, `GET /versions/:version`, `POST /rollback` (`201`), optimistic locking (`409 STALE_VERSION`), `x-minRole` enforcement, `cfg:changed { cameraId, useCase, version }`.
- [ ] Register new controller/service in `CamerasModule`.

### Task 5 — Engine Internal, Camera Status, Debug View & Downstream Services

- [ ] Refactor `EngineCamerasService` (`GET /internal/engine/cameras`) to return Spec 3.3B `EngineCamera` (`id`, `name`, `sourceUrl`, `streamFps`, `nxCameraId`, `useCases[]` with enabled use cases only; `useCases: []` when none enabled).
- [ ] Update `CameraStatusDto` & `CameraStatusService` to parse `useCases` JSON map from `cam:{id}:status` with defensive fallback for legacy Redis hashes (`hash.useCase` without `hash.useCases`).
- [ ] Update `DebugFramesService` & `MediaController` to `GET /media/debug/:cameraId/:useCase` (`SUPERADMIN`), verifying `(cameraId, useCase)` exists, using `cam:${cameraId}:debug:${useCase}` & `cam:${cameraId}:debugframes:${useCase}`.
- [ ] Update `IngestService.applyMetric()` `ON CONFLICT` clause to `("cameraId", "useCase", "name", "minute")`.
- [ ] Update `ModelsService.camerasUsing()` to inspect active `CameraUseCase` configs and return deduplicated camera IDs.
- [ ] Update `ExportsService.summaryTable()` to derive `use_case` from `range.useCase` or joined `camera.useCases`.

### Task 6 — Demo Seed, Demo Feed, Demo Generators & `tools/import_yaml_config.py`

- [ ] Update `demo-cameras.ts` & `demo-seed.ts` for `useCases[]` and add 6th multi-usecase camera `demo_restaurant_hub` (`restaurant_counter` + `restaurant_table`).
- [ ] Refactor `demo-generators.ts` & `demo-feed.ts` to run per `(cameraId, useCase)` slot, write multi-usecase `cam:{id}:status`, handle per-slot `adopt()` cleanup without resetting sibling slots, and pick snapshot stills by `msg.useCase`.
- [ ] Update `tools/import_yaml_config.py` (`camera_payload()` emits `useCases: [...]`) and `tools/tests/test_import_yaml_config.py`.

### Task 7 — Regenerate `openapi.json`, Update `docs/fe-contract.md` & Full Verification

- [ ] Add `apps/api/test/camera-usecases.e2e-spec.ts` and update all affected unit & e2e tests (`cameras`, `camera-config`, `engine-internal`, `ingest`, `camera-status`, `live`, `debug-view`, `usecases`, `site-settings`, `models`, `demo-seed`, `demo-feed`, `append-only`, etc.).
- [ ] Run `npm run openapi` in `apps/api` and verify `npm run openapi:check` passes.
- [ ] Update `docs/fe-contract.md` (Sections 4, 5, 6, 7, 11, 12, and 14 Changelog).
- [ ] Run full verification suite:
  - `packages/contracts`: `npm test` && `npm run check`
  - `apps/api`: `npx prisma validate`, `npm run lint`, `npm run build`, `npm run openapi:check`, `npm test`, `npm run test:e2e`
  - Root: `uvx --from "pytest>=8.3" --with pyyaml --with jsonschema --with requests pytest -q tools/tests`
  - `services/engine`: `uv run pytest -q`
