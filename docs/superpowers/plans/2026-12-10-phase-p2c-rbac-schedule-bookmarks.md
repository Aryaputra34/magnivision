# Implementation Plan — Phase P2C: Camera Grouping & Per-User RBAC, Inference Scheduling, and Personal Event Bookmarks

- **Spec:** `docs/superpowers/specs/2026-12-08-rbac-grouping-schedule-bookmarks-admin-portal-design.md` (§1, §2, §3, §4)
- **Branch:** `feat/p2c-implementation` (from `main`)
- **Date:** 2026-12-10
- **Scope (`packages/contracts`, `apps/api`, `services/engine`, `docs/`):**
  - **Camera Grouping & Per-User Camera/Group RBAC (§2):**
    - Prisma tables `CameraGroup`, `UserCameraAccess`, `UserCameraGroupAccess` + `Camera.groupId` (one-to-many, 1 camera in at most 1 group, auto-move on reassign) + `User.allCamerasAccess` (`@default(true)`), with `mv_api` SQL grants.
    - Model B strict RBAC: when `allCamerasAccess = false`, `allowedCameraIds` comes strictly from `UserCameraAccess` (`cameraIds`), while `UserCameraGroupAccess` controls visible groups in `GET /api/v1/camera-groups` with each group's `cameraIds` intersected with `allowedCameraIds`.
    - Centralized `CameraAccessService` + invalidation events enforcing camera scope for `USER` accounts across all operational endpoints (`cameras`, `camera-status`, `camera-config`, `events`, `intervals`, `reports/*`, `exports/*.csv`, `exports/jobs`, `media/snapshots/*`, `media/clips/:eventId`, Caddy `forward_auth` `/api/v1/auth/check`, and WebSocket `/ws` rooms `status`, `alerts`, and `camera:<id>`).
    - CRUD endpoints `/api/v1/camera-groups*` and `/api/v1/users/:id/camera-access` (`MANAGER`+).
    - Open `/api/v1/api-tokens` to `MANAGER`+ with privilege-escalation guards matching `UsersService`.
  - **Model Inference Scheduling (§3):**
    - `CameraUseCase.schedule Json?` (`null` = 24/7; ISO days `1..7`, 1–4 `HH:MM` windows including overnight windows evaluated in `SiteSettings.timeZone`), editable by `MANAGER`+.
    - Add `"scheduled_off"` to `IntervalCloseMessage.endReason` in `packages/contracts`.
    - Pass `timeZone` & `schedule` in `/internal/engine/cameras`, and trigger `ConfigNotifier` when `SiteSettings.timeZone` changes.
    - In `services/engine`: evaluate schedule per `_PipelineSlot`; on transition to `scheduled_off`, shut down pipeline cleanly (closing open intervals with `endReason="scheduled_off"`), release detector back to `ModelPool` (freeing GPU VRAM), report `state: "scheduled_off"`, stop RTSP decode (`StreamManager`) when all slots on a camera are `scheduled_off`, and keep `cam:{id}:status` alive in `StatusPublisher` so `OfflineJob` never records false downtime.
  - **Personal Event Bookmarks (§4):**
    - Prisma table `EventBookmark` (`@@id([userId, eventId])`, separate from global `Evidence`), with `mv_api` SQL grants.
    - `PUT /api/v1/events/:id/bookmark`, `DELETE /api/v1/events/:id/bookmark`, `GET /api/v1/bookmarks` (cursor-paginated), plus `?bookmarked=true`, `bookmarked`, and `bookmarkNote` on `GET /api/v1/events`.
  - **Contracts, OpenAPI, Docs & Tests:**
    - Regenerate `packages/contracts`, `apps/api/openapi.json`, and `apps/api/openapi-integration.json`.
    - Update `docs/fe-contract.md`.
    - Unit & E2E tests (`apps/api`) and `pytest` (`services/engine`).
- **Out of Scope:** Frontend UI changes in `zoo-vision-fe` (covered via OpenAPI & `docs/fe-contract.md`), Phase P2D (POS adjustments), and Phase P4 (`magnivision-admin` & `mv-telemetry`).

---

## Confirmed Design Decisions

| # | Area | Final Decision |
|---|---|---|
| 1 | **`User.allCamerasAccess` default** | Default **`true`** for both new and existing `USER` accounts (`allCamerasAccess Boolean @default(true)`). Explicit boolean avoids "empty list = all" ambiguity so Managers can revoke a user down to **0 cameras** (`allCamerasAccess: false` + empty lists) while global operators automatically inherit newly added cameras. Exposed in `UserDto` and optional in `CreateUserDto`. |
| 2 | **`ApiToken` management & scope** | Open `/api/v1/api-tokens` to **`MANAGER`+** with the same privilege guard as `UsersService`: `MANAGER` can list, create, and revoke `USER`/`MANAGER` tokens only; cannot view, create, or revoke `SUPERADMIN` tokens (`403`). `ApiToken` (including `role: 'USER'`) retains **site-wide access to all cameras** (for external integrations such as POS). Per-user camera/group RBAC applies to human sessions (`actor.type === 'user'`, `role === 'USER'`). |
| 3 | **Bookmarks via `ApiToken`** | Human dashboard sessions (`USER`, `MANAGER`, `SUPERADMIN`) can freely bookmark events, add optional notes, filter `?bookmarked=true`, and list `/api/v1/bookmarks`. Because `ApiToken` has no `User.id`, `PUT/DELETE /api/v1/events/:id/bookmark` and `GET /api/v1/bookmarks` return **`403`** for `actor.type === 'token'`; `GET /api/v1/events` returns `bookmarked: false, bookmarkNote: null` (and `?bookmarked=true` yields `rows: []`) for token actors. |
| 4 | **`404` vs `403` & query scoping** | Single-resource routes out of scope for `USER` → **`404 NOT_FOUND`** (anti-enumeration): `GET /cameras/:id`, `/cameras/:id/status`, `/cameras/:id/frame`, `/cameras/:id/usecases/:useCase/config`, `/media/snapshots/*`, `/media/clips/:eventId`, `PUT/DELETE /events/:id/bookmark`, and WS `subscribe camera:<id>` (`NOT_FOUND`). Caddy `forward_auth` (`GET /api/v1/auth/check`) with valid auth but forbidden camera in `X-Forwarded-Uri` → **`403 FORBIDDEN`** (so browsers never misread it as session expiry; missing header stays `204`). List/report/CSV `?cameraIds=` → **silent intersection** (`requested ∩ allowed`; empty intersection returns empty rows / header-only CSV). `POST /exports/jobs` → rejects forbidden `dto.cameraIds` with `400 VALIDATION_FAILED`, freezes omitted `cameraIds` to `allowedCameraIds` for scoped `USER` (or `403` when `allowedCameraIds` is empty). |
| 5 | **Caddy `forward_auth` substream matching** | Parse `X-Forwarded-Uri` matching `/media/webrtc/mv_<path>/whep(/.*)?`. Check exact match `allowed.has(path)` first, then `path.endsWith('_sub') && allowed.has(path.slice(0, -4))` so camera IDs legitimately ending in `_sub` still work safely. |
| 6 | **Camera Grouping (1-to-many) & Model B visibility** | Each camera belongs to **at most 1 `CameraGroup`** via `Camera.groupId` (`onDelete: SetNull`). Assigning a camera to another group via `PUT /api/v1/camera-groups/:id/cameras` **automatically moves** it from its previous group. Under **Model B**, for a scoped `USER` (`allCamerasAccess = false`), camera access is determined **strictly by `UserCameraAccess` (`cameraIds`)**; `UserCameraGroupAccess` (`groupIds`) only filters which groups appear in `GET /api/v1/camera-groups`, and each returned group's `cameraIds` is intersected with `allowedCameraIds` (and `CameraView.groupId` is masked to `null` if the user lacks access to that group). `SUPERADMIN`, `MANAGER`, and `USER` with `allCamerasAccess = true` see all cameras and all groups. |
| 7 | **Engine `scheduled_off` lifecycle** | Per slot: when outside active schedule, call `pipeline.shutdown("scheduled_off")` to cleanly close open intervals, **release the detector back to `ModelPool`** (freeing GPU VRAM when no sibling camera uses that model), and mark `slot.state = "scheduled_off"`, `slot.fps = 0.0`. When all slots on a camera are `scheduled_off`, mark `worker.state = "scheduled_off"`, `worker.fps = 0.0`, and **stop `StreamManager` completely** (0% RTSP decode load while MediaMTX keeps recording and serving live WebRTC). When any slot enters an active window, re-acquire detector, rebuild pipeline, and restart `StreamManager`. |
| 8 | **`scheduled_off` TTL & `OfflineJob`** | In `StatusPublisher._publish_one`, when `worker.state == "scheduled_off"`, refresh `expire_at = now + STATUS_TTL_S` on every 5 s heartbeat so `cam:{id}:status` stays alive with `state: "scheduled_off"` and `OfflineJob` does not open false `camera_offline` intervals. `CameraWorker.stalled()` naturally returns `False` when `self._stream is None`. |
| 9 | **Overnight window evaluation** | When `end < start` (e.g., `22:00` → `06:00` with `days: [1,2,3,4,5]`), active iff `(today_iso in days and now_min >= start_min) or (yesterday_iso in days and now_min < end_min)`. Saturday `02:00` continues Friday's `22:00` shift; Monday `02:00` stays off because Sunday is not in `days`. |
| 10 | **WS `/ws` live scope enforcement** | `StatusBroadcaster` & `IngestPush` filter messages per socket using cached `allowedCameraIds` (invalidated immediately on access/group mutations). On revocation, sockets of affected `USER`s are evicted from disallowed `camera:<id>` rooms (`socket.leave(...)`). |

---

## REST & Internal API Contract Summary

### Camera Groups (`/api/v1/camera-groups`)
- `GET /api/v1/camera-groups` (`USER`+): list visible groups with `{ id, name, description, cameraIds, createdAt, updatedAt }` (and `userIds` for `MANAGER`+ or via detail).
- `POST /api/v1/camera-groups` (`MANAGER`+): create group `{ name, description?, cameraIds?, userIds? }`; unique name → `409 CAMERA_GROUP_NAME_TAKEN`. Audit: `camera_group.create`.
- `PATCH /api/v1/camera-groups/:id` (`MANAGER`+): update `{ name?, description? }`. Audit: `camera_group.update`.
- `DELETE /api/v1/camera-groups/:id` (`MANAGER`+): `204`, cascades memberships/assignments. Audit: `camera_group.delete`.
- `PUT /api/v1/camera-groups/:id/cameras` (`MANAGER`+): replace cameras belonging to the group `{ cameraIds: string[] }` (validates all exist → `400`; cameras currently in another group are automatically moved to this group; cameras removed from this group have `groupId` set to `null`). Audit: `camera_group.cameras`.
- `PUT /api/v1/camera-groups/:id/users` (`MANAGER`+): replace assigned users `{ userIds: string[] }` (validates all exist → `400`, rejects non-`USER`? Allow any existing user ID or enforce `role === 'USER'` — validate users exist and restrict to `USER` accounts with clear `400` so managers don't accidentally assign superadmins). Audit: `camera_group.users`.

### Per-User Camera Access (`/api/v1/users/:id/camera-access`)
- `GET /api/v1/users/:id/camera-access` (`MANAGER`+): returns `{ userId, role, allCamerasAccess, cameraIds, groupIds, effectiveCameraIds }` (`403` if `MANAGER` targets a `SUPERADMIN`).
- `PUT /api/v1/users/:id/camera-access` (`MANAGER`+): body `{ allCamerasAccess: boolean, cameraIds?: string[], groupIds?: string[] }`. Replaces `UserCameraAccess` & `UserCameraGroupAccess` transactionally, updates `User.allCamerasAccess`, emits access-changed invalidation event, records audit `user.camera_access`.

### Inference Schedule (`CameraUseCase.schedule`)
- DTO `InferenceScheduleDto`:
  ```ts
  {
    enabled: boolean;
    days: number[]; // unique integers 1..7, min 1, max 7
    windows: { start: string; end: string }[]; // 1..4 items, HH:MM (00:00..23:59), start !== end
  }
  ```
- Exposed as `schedule: InferenceScheduleDto | null` in `CameraUseCaseViewDto`.
- Editable via `PATCH /api/v1/cameras/:id/usecases/:useCase` (`MANAGER`+) and optional on `POST /api/v1/cameras/:id/usecases` & `POST /api/v1/cameras`. Passing `schedule: null` clears the schedule (24/7).
- `GET /internal/engine/cameras?group=...`: returns `{ timeZone: string, cameras: EngineCamera[] }`, where each `EngineCameraUseCase` adds `schedule: InferenceSchedule | null`.

### Personal Event Bookmarks
- `PUT /api/v1/events/:id/bookmark` (`USER`+ session only): body `{ note?: string | null }` (`maxLength: 500`, trimmed or null); idempotent upsert; `404` if event missing or camera out of scope; returns `EventBookmarkDto` (`{ eventId, note, createdAt }`).
- `DELETE /api/v1/events/:id/bookmark` (`USER`+ session only): `204` idempotent delete; `404` if event missing or camera out of scope.
- `GET /api/v1/bookmarks` (`USER`+ session only): cursor-paginated (`cursor`, `limit`, default 50, max 200) list of `{ event: EventRowDto, note: string | null, bookmarkedAt: string }`, ordered by `(createdAt DESC, eventId DESC)`, filtered by `CameraAccessService`.
- `GET /api/v1/events`:
  - New optional query param `bookmarked?: boolean` (accepts `true` / `false`; when `true`, filters to events bookmarked by the current user).
  - `EventRowDto` adds `bookmarked: boolean` and `bookmarkNote: string | null`.

---

## Task Breakdown

- [x] **Task 1 — Shared Contracts (`packages/contracts/`):**
  - Add `"scheduled_off"` to `IntervalCloseMessage.endReason.enum` in `packages/contracts/envelope/message.schema.json`.
  - Add a valid example or verify existing schema tests; run `npm run generate && npm run check && npm test` in `packages/contracts`.

- [x] **Task 2 — Prisma Schema & Migration (`apps/api/prisma/`):**
  - Update `apps/api/prisma/schema.prisma`:
    - Add `allCamerasAccess Boolean @default(true)` and relations (`cameraAccess`, `cameraGroupAccess`, `eventBookmarks`) to `User`.
    - Add `groupId String? @db.Uuid` + `group CameraGroup? @relation(fields: [groupId], references: [id], onDelete: SetNull)` + `@@index([groupId])` and `userAccess UserCameraAccess[]` to `Camera`.
    - Add `schedule Json?` to `CameraUseCase`.
    - Add `bookmarks EventBookmark[]` to `Event`.
    - Add models `CameraGroup`, `UserCameraAccess`, `UserCameraGroupAccess`, and `EventBookmark`.
  - Create migration `apps/api/prisma/migrations/20261210000000_p2c_rbac_schedule_bookmarks/migration.sql` including:
    - All `ALTER TABLE` / `CREATE TABLE` / `CREATE INDEX` / foreign keys.
    - Explicit SQL grants for `mv_api`: `GRANT SELECT, INSERT, UPDATE, DELETE ON "CameraGroup", "UserCameraAccess", "UserCameraGroupAccess", "EventBookmark" TO mv_api;`.
  - Run `npx prisma generate` and verify `append-only.e2e-spec.ts` passes.

- [x] **Task 3 — Centralized `CameraAccessService` & Access Invalidation (`apps/api/src/camera-access/`):**
  - Create global module `CameraAccessModule` exporting `CameraAccessService`:
    - `type CameraScope = { all: true } | { all: false; cameraIds: ReadonlySet<string>; groupIds: ReadonlySet<string> }`.
    - `scopeFor(actor: Actor): Promise<CameraScope>` (and `scopeForUserId(userId: string, role: Role)` for WebSocket sockets):
      - `SUPERADMIN`, `MANAGER`, or `actor.type === 'token'` → `{ all: true }`.
      - `USER` (`actor.type === 'user'`): reads `User.allCamerasAccess`; if `false`, `cameraIds` comes strictly from `UserCameraAccess` (Model B) and `groupIds` from `UserCameraGroupAccess` (cached briefly in memory with explicit invalidation via `invalidateUser(userId)` / `invalidateAll()`, emitting on `changed$` Subject so `LiveGateway` immediately evicts revoked `camera:<id>` rooms).
    - Helper methods:
      - `canAccess(actor, cameraId): Promise<boolean>`
      - `assertCanAccess(actor, cameraId): Promise<void>` (throws `NotFoundException('Camera not found')` when out of scope)
      - `intersectCameraIds(actor, requested?: string[]): Promise<{ all: true; cameraIds?: string[] } | { all: false; cameraIds: string[]; empty: boolean }>`
      - `assertCanAccessWebRtcUri(actor, forwardedUri?: string): Promise<void>` (parses `/media/webrtc/mv_<path>/whep...`, checks exact + `_sub` fallback, throws `ForbiddenException` when out of scope).
  - Add unit tests `camera-access.service.spec.ts` covering global vs scoped user, direct + group union, overlap deduplication, cache invalidation, token bypass, and `_sub` WebRTC URI edge cases.

- [x] **Task 4 — Camera Groups & Per-User Camera Access Endpoints (`apps/api/src/camera-groups/`, `apps/api/src/users/`):**
  - Create `CameraGroupsModule`, `CameraGroupsController`, `CameraGroupsService`, and DTOs (`camera-group.dto.ts`):
    - `GET /api/v1/camera-groups` (filtered by `User.allCamerasAccess` / `UserCameraGroupAccess` for `USER`; full list for `MANAGER`+).
    - `POST /api/v1/camera-groups`, `PATCH /api/v1/camera-groups/:id`, `DELETE /api/v1/camera-groups/:id` (`MANAGER`+, unique name → `409 CAMERA_GROUP_NAME_TAKEN`).
    - `PUT /api/v1/camera-groups/:id/cameras` (`MANAGER`+, validates camera IDs, invalidates camera access cache).
    - `PUT /api/v1/camera-groups/:id/users` (`MANAGER`+, validates user IDs exist and are `USER` role, invalidates affected users).
    - Full `AuditLog` coverage on all mutations.
  - Update `UsersModule` / `UsersController` / `UsersService` / `UserDto` / `CreateUserDto`:
    - Expose `allCamerasAccess` on `UserDto` and optional `allCamerasAccess` (`@default(true)`) on `CreateUserDto`.
    - Add `GET /api/v1/users/:id/camera-access` and `PUT /api/v1/users/:id/camera-access` (`MANAGER`+, forbids `MANAGER` touching `SUPERADMIN`, validates `cameraIds` & `groupIds`, updates transactionally, invalidates cache, audits `user.camera_access`).
    - When a user's role changes via `PATCH /api/v1/users/:id`, invalidate their camera access cache too.

- [x] **Task 5 — Open `/api/v1/api-tokens` to `MANAGER`+ (`apps/api/src/api-tokens/`):**
  - Change controller decorator from `@MinRole('SUPERADMIN')` to `@MinRole('MANAGER')`.
  - Enforce privilege guards in `ApiTokensService` (matching `UsersService`):
    - `list(actor)`: `SUPERADMIN` sees all tokens; `MANAGER` sees only `role IN ('USER', 'MANAGER')`.
    - `create(actor, dto)`: `MANAGER` cannot create `SUPERADMIN` token (`403`).
    - `revoke(actor, id)`: `MANAGER` cannot revoke a `SUPERADMIN` token (`403`).
  - Update existing `apps/api/test/api-tokens.e2e-spec.ts` to cover `MANAGER` permissions & `SUPERADMIN` guard.

- [x] **Task 6 — Enforce `CameraAccessService` Across All Operational Endpoints & WebSocket `/ws`:**
  - `apps/api/src/cameras/cameras.service.ts` & `cameras.controller.ts`: filter `list(actor)` and guard `get(actor, id)` (`404`).
  - `apps/api/src/cameras/camera-status.controller.ts`: filter `GET /camera-status`, guard `GET /cameras/:id/status` and `GET /cameras/:id/frame` (`404`).
  - `apps/api/src/cameras/camera-config.controller.ts`: guard `GET /cameras/:id/usecases/:useCase/config` (`404`).
  - `apps/api/src/reports/`:
    - `events.controller.ts`, `intervals.controller.ts`, `reports.controller.ts`: pass `@CurrentActor() actor` down to `ListsService`, `EventStatsService`, `IntervalStatsService`, `MetricSeriesService`.
    - Apply `CameraAccessService.intersectCameraIds`: empty intersection short-circuits to `{ rows: [], nextCursor: null }` / empty stats rows; non-empty restricts `cameraId IN (...)` (which also hides `cameraId = null` global system events from scoped `USER`s).
  - `apps/api/src/exports/`:
    - `exports.controller.ts` & `exports.service.ts`: pass `actor` into `events`, `intervals`, `metrics`, `summary` CSV exports; empty intersection yields header-only CSV.
    - `export-jobs.service.ts`: validate `dto.cameraIds` against `allowedCameraIds` (`400 no such camera` if out of scope); when `dto.cameraIds` omitted by scoped `USER`, freeze `params.cameraIds = [...allowedCameraIds]` (or throw `403` when empty) so `PdfJob` respects scope.
  - `apps/api/src/media/media.controller.ts` & `clips.service.ts`:
    - `GET /media/snapshots/*path`: validate `segments[0]` (`cameraId`) via `assertCanAccess(actor, cameraId)` (`404`) before opening file.
    - `GET /media/clips/:eventId`: after loading event, verify `event.cameraId` via `assertCanAccess(actor, event.cameraId)` (`404` if forbidden or null for scoped user).
  - `apps/api/src/auth/auth.controller.ts`:
    - `GET /api/v1/auth/check`: pass `actor` + `req.headers['x-forwarded-uri']` to `CameraAccessService.assertCanAccessWebRtcUri` (`403` when forbidden, `204` when allowed or header absent).
  - `apps/api/src/live/` (`live.gateway.ts`, `status-broadcaster.ts`, `ingest-push.ts`):
    - `LiveGateway.subscribe`: enforce `CameraAccessService.canAccess` on `camera:<id>` rooms (`{ ok: false, code: 'NOT_FOUND' }`).
    - Subscribe to `CameraAccessService.changed$` in `LiveGateway` to evict affected `USER` sockets from any `camera:<id>` room they can no longer access.
    - `StatusBroadcaster.tick()`: project `status.snapshot.cameras` per socket for scoped `USER`s (reuse shared full payload for `ALL` sockets).
    - `IngestPush`: deliver `event.created` only to sockets allowed to view `event.cameraId`; deliver `data.changed` filtered to each socket's allowed `cameraIds` (skip emitting if intersection is empty).

- [x] **Task 7 — Inference Schedule API & Internal Engine Payload (`apps/api/src/cameras/`, `site-settings/`, `engine-internal/`):**
  - Create schedule schema & validator (`apps/api/src/cameras/schedule.ts` + `dto/schedule.dto.ts`):
    - Validate `enabled` (boolean), `days` (1..7 unique ints, non-empty), `windows` (1..4 `{ start, end }`, regex `^([01]\d|2[0-3]):[0-5]\d$`, `start !== end`).
  - Update `CameraUseCaseView`, `toCameraUseCaseView`, `CameraUseCaseViewDto`, `AttachCameraUseCaseDto`, `UpdateCameraUseCaseDto`:
    - Add optional `schedule?: InferenceScheduleDto | null`.
    - Allow `MANAGER`+ to update `schedule` in `CameraUseCasesService.update()` (keeping `targetFps` as `SUPERADMIN`-only), record `before`/`after` in `AuditLog`, and notify engine via `ConfigNotifier`.
  - Update `SiteSettingsController` / `SiteSettingsService`: when `timeZone` changes via `PATCH /api/v1/site-settings`, call `ConfigNotifier.notify('*', null)` so running engines resync immediately with the new `timeZone`.
  - Update `EngineCamerasService` & `EngineInternalController`:
    - Include `timeZone: this.settings.timeZone` in `/internal/engine/cameras` response `{ timeZone, cameras }`.
    - Include `schedule: (uc.schedule as InferenceSchedule | null) ?? null` on every `EngineCameraUseCase`.

- [x] **Task 8 — Engine Schedule Evaluation, Detector Release & Stream Pause (`services/engine/`):**
  - Create `services/engine/core/schedule.py`:
    - Immutable dataclasses `ScheduleWindow(start_min, end_min)` & `InferenceSchedule(enabled, days, windows)`.
    - `parse_schedule(raw) -> InferenceSchedule | None` (strict validation matching API contract).
    - `is_schedule_active(schedule, now_utc_ts, time_zone) -> bool` using stdlib `zoneinfo.ZoneInfo` (with `tzdata` ensured in `services/engine/requirements.txt` for Windows/minimal Linux containers) and confirmed overnight window rule.
  - Update `services/engine/core/camera_config.py` & `api_client.py`:
    - Add `schedule: InferenceSchedule | None = None` to `UseCaseConfig` and `time_zone: str = "Asia/Jakarta"` to `CameraConfig`.
    - Read top-level `timeZone` in `EngineApi.cameras()` and inject into each `CameraConfig`.
  - Update `services/engine/core/worker.py`:
    - Add `_SCHEDULE_CHECK_S = 1.0` periodic check inside `CameraWorker._loop()` (and immediate re-evaluation when `update()` changes `schedule` or `time_zone`).
    - When a slot transitions **active → `scheduled_off`**:
      - Invalidate in-flight loader (`slot.settings_gen += 1`).
      - Shut down `slot.pipeline` with `end_reason="scheduled_off"` (closing open intervals cleanly).
      - Release `slot.detector` back to `ModelPool` (`self._release(detector)`), clear `slot.pipeline = slot.detector = slot.installed_key = None`, set `slot.fps = 0.0`, `slot.state = "scheduled_off"`.
    - When a slot transitions **`scheduled_off` → active**:
      - Set `slot.state = "starting"`, trigger `_request_slot_settings(slot, slot.config)` to acquire detector from `ModelPool` and build pipeline (which also starts the stream if paused).
    - When **all** non-removed slots are `scheduled_off`:
      - Set `self.state = "scheduled_off"`, `self.fps = 0.0`.
      - Stop `StreamManager` (`_stream_wanted = False`, `_stream_gen += 1`, `_apply_stream_stop()`) so RTSP decode CPU/GPU drops to 0%.
    - Ensure `CameraWorker.update()` handles schedule-only or `time_zone`-only config updates without tearing down sibling active slots.
  - Update `services/engine/core/status.py`:
    - In `_publish_one`: when `w.state == "scheduled_off"`, compute `expire_at = now + STATUS_TTL_S` (instead of `last_frame_at + STATUS_TTL_S`) so the Redis key stays alive with `state: "scheduled_off"` and `OfflineJob` never records false offline downtime.
    - Include `scheduled_off` cleanly in `_signature(w)` so transitions publish immediately.
  - Add thorough `pytest` unit tests (`services/engine/tests/test_schedule.py`, extend `test_worker.py` & `test_status.py`):
    - Day-of-week filtering, multi-window, overnight window (Friday 22:00 → Saturday 02:00 active; Monday 02:00 off), DST/IANA time zone handling, `enabled: false` / `null` (24/7).
    - Partial camera `scheduled_off` (1 of 2 slots off: off slot releases detector & closes interval with `"scheduled_off"`, stream stays open for active sibling).
    - Full camera `scheduled_off` (all slots off: stream stops, all detectors released, worker state `"scheduled_off"`, `stalled()` is `False`, `StatusPublisher` keeps Redis key alive past 15 s).
    - Re-entering active window: stream restarts, detector re-acquired, slot resumes `"running"`.

- [x] **Task 9 — Personal Event Bookmarks (`apps/api/src/bookmarks/`, `apps/api/src/reports/`):**
  - Create `BookmarksModule`, `BookmarksController`, `BookmarksService`, and DTOs (`bookmark.dto.ts`):
    - Reject `actor.type === 'token'` with `403 ForbiddenException('API tokens cannot manage bookmarks')`.
    - `PUT /api/v1/events/:id/bookmark`: verify event exists & `CameraAccessService.assertCanAccess(actor, event.cameraId)` (`404` if missing/forbidden; for `event.cameraId === null`, allow only if `scope.all`), upsert `(actor.id, eventId, note)`, return `{ eventId, note, createdAt }`.
    - `DELETE /api/v1/events/:id/bookmark`: verify event exists & accessible (`404` if missing/forbidden), delete `(actor.id, eventId)` idempotently (`204`).
    - `GET /api/v1/bookmarks`: cursor-paginated (`cursor`, `limit`) over `EventBookmark` joined with `Event` + `EVENT_INCLUDE`, filtered by `CameraAccessService` scope, ordered by `createdAt DESC, eventId DESC`.
  - Update `ListsService` & `EventListQueryDto` & `EventRowDto` (`apps/api/src/reports/`):
    - Add `@IsOptional() @IsBoolean()` (with query string `'true'`/`'false'` transform) `bookmarked?: boolean` to `EventListQueryDto`.
    - When `actor.type === 'user'`: join/query `bookmarks: { where: { userId: actor.id }, select: { note: true } }` in `ListsService.events()`, and when `q.bookmarked === true`, add `{ bookmarks: { some: { userId: actor.id } } }` to `where`.
    - When `actor.type === 'token'`: if `q.bookmarked === true`, short-circuit to `{ rows: [], nextCursor: null }`; otherwise set `bookmarked: false, bookmarkNote: null`.
    - Populate `bookmarked: boolean` and `bookmarkNote: string | null` on `EventRow` / `EventRowDto`.

- [x] **Task 10 — OpenAPI, FE Contract, E2E Tests & Full Verification:**
  - Add comprehensive E2E test suites in `apps/api/test/`:
    - `camera-access.e2e-spec.ts`: group CRUD, user camera-access assignment, `USER` default `allCamerasAccess = true`, revoking down to scoped & 0 cameras, verifying `404` on single-camera endpoints/snapshots/clips/config, `403` on `/auth/check` (`X-Forwarded-Uri` main + `_sub`), silent intersection on events/intervals/reports/CSV, `POST /exports/jobs` scope freezing & `403` on 0 cameras, WS `/ws` (`status.snapshot`, `event.created`, `data.changed`, `camera:<id>` subscribe + live eviction on revoke), and `ApiToken` `MANAGER`+ rules + site-wide `USER` token.
    - `schedule.e2e-spec.ts`: `PATCH /cameras/:id/usecases/:useCase` schedule validation (invalid time, `start === end`, >4 windows, invalid days), `MANAGER` allowed to update schedule while blocked from `targetFps`, `schedule: null` resets to 24/7, `/internal/engine/cameras` carries `timeZone` and `schedule`, `PATCH /site-settings` `timeZone` triggers `cfg:changed`.
    - `bookmarks.e2e-spec.ts`: `PUT`/`DELETE /events/:id/bookmark` upsert/update note/idempotent delete, user A vs user B isolation, `GET /bookmarks` cursor pagination, `GET /events?bookmarked=true` + `bookmarked`/`bookmarkNote` fields, RBAC enforcement (bookmarking forbidden camera event → `404`, revoking camera hides it from `/bookmarks`), API token rejection (`403`), separation from `Evidence`.
  - Regenerate OpenAPI specs (`npm run openapi:generate` / `npm run openapi:check` in `apps/api`).
  - Update `docs/fe-contract.md` with Camera Groups, User Camera Access, Manager API Tokens, Inference Schedule, `scheduled_off` status badge handling, and Personal Bookmarks contracts.
  - Run full verification suite:
    - `packages/contracts`: `npm run check && npm test`
    - `apps/api`: `npm run lint && npm run build && npm test && npm run test:e2e && npm run openapi:check`
    - `services/engine`: `pytest` (and `ruff check` if configured)

---

## Verification Checklist Before Merge
1. All existing and new unit + E2E tests pass in `packages/contracts`, `apps/api`, and `services/engine`.
2. `append-only.e2e-spec.ts` passes (confirming `mv_api` grants on all 4 new tables and append-only protection intact).
3. `apps/api/openapi.json` and `apps/api/openapi-integration.json` pass `openapi:check`.
4. `docs/fe-contract.md` matches the generated OpenAPI schemas and WS contract.
5. No unrequested edits outside Phase P2C scope.
