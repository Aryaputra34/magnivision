# ADR-009: Camera-Centric Multi-UseCase Architecture & Single-Stream Fan-Out

* **Status**: Accepted
* **Date**: 2026-12-02
* **Deciders**: MagniVision Backend & Computer Vision Engineering Team
* **Technical Domain**: Database schema (`apps/api`), contracts (`packages/contracts`), inference engine (`services/engine`), white-label & live view (`P0`, `P1A`, `P1B`)
* **Related Spec**: [`2026-11-25-camera-centric-platform-evolution-design.md`](../superpowers/specs/2026-11-25-camera-centric-platform-evolution-design.md) (§2–§3)

---

## Context and Problem Statement

The initial architecture assumed a rigid **1 Camera = 1 Use Case** relationship (`Camera.useCase`, `Camera.activeVersion`, `CameraConfigVersion`), and a single-customer Safari theme with bounding boxes always overlaid on live video.

Real deployments need one physical camera to run **multiple analytics use cases simultaneously** (for example, `restaurant_counter` + `restaurant_table` or `vehicle_gate` + `cashier_presence`), toggle individual use cases without deleting ROI/tripwire configurations, and present a clean white-label VMS live view without bounding-box clutter.

Running multiple independent workers or RTSP connections per camera would multiply network bandwidth, hardware decode load, and GPU/CPU overhead. Meanwhile, opening a full out-of-process third-party runtime plugin SDK (like Nx Meta's C++ SDK) was unnecessary for a single-vendor multi-client product.

---

## Decision

1. **Modular Built-in Use-Case Catalog (`Camera` 1 → 0..N `CameraUseCase`)**:
   * Replaced `Camera.useCase`, `Camera.activeVersion`, and `CameraConfigVersion` with `CameraUseCase` (`UNIQUE(cameraId, useCase)`) and append-only `CameraUseCaseConfigVersion` via a zero-data-loss SQL migration (`20261126090000_p1a_multi_usecase`).
   * Multiple zones/lines of the *same* use case on one camera live inside that use case's `settings`, avoiding duplicate inference passes.
   * Toggling `CameraUseCase.enabled` stops/starts processing without deleting ROI configs or version history.
   * Active use cases per camera are capped by `SiteSettings.maxUseCasesPerCamera` (default `4`, soft limit `1..16`, returning `409 MAX_USE_CASES_REACHED` on new attach/enable).
   * `Metric` primary key changed from `(cameraId, name, minute)` to `(cameraId, useCase, name, minute)` so sibling use cases on the same camera never overwrite each other's metrics.

2. **Contract-Driven Summary Metadata (`packages/contracts`)**:
   * Extended `usecase.json` with `description`, `category`, `defaultFps`, and `summary[]` (validated in CI against `live.schema.json`) so camera cards can render generic per-use-case summaries without hardcoding per-use-case UI.

3. **Single-Stream Fan-Out in `services/engine`**:
   * `CameraWorker` opens **one** `StreamManager` per camera at `max(stream_fps, *(u.target_fps))` and fans frames out to independent `_PipelineSlot` instances keyed by `useCase`.
   * Slower slots throttle independently via monotonic timestamps; changing `streamFps` updates `StreamManager.set_target_fps()` in-place without an RTSP reconnect.
   * Adding, updating, or disabling one use case only affects that slot; sibling slots keep running without dropping the stream or resetting counters, and per-slot exceptions are isolated.
   * Cameras with `useCases: []` are skipped by the engine (0% decode/GPU load) while MediaMTX continues recording and serving WebRTC live view.
   * Decoded frames are wrapped in read-only NumPy views (`write=False`), and pipelines use **Draw-on-Demand** (`should_annotate`), skipping `frame.copy()` and OpenCV drawing unless a debug viewer (`GET /media/debug/:cameraId/:useCase`) or `--preview` is active.

4. **Clean Live View & White-Label Branding (`P0`)**:
   * `PUBLISH_BOXES` defaults to `false` so `BoxPublisher` does not serialize per-frame bounding boxes to Redis during normal operation; debug view remains `SUPERADMIN`-only per `(cameraId, useCase)`.
   * Added `APP_NAME` (default `MagniVision`) and `SiteSettings.brandSubtitle` / `brandLogoUrl` exposed via public `GET /api/v1/site-settings/branding`.

---

## Consequences

* **Positive**
  * A camera running 4 use cases decodes only **1 RTSP stream** instead of 4, dramatically reducing CPU/NVDEC and MediaMTX load.
  * Hot-swapping or misconfiguring one use case cannot disconnect the camera stream or corrupt sibling analytics slots.
  * Single repository and single release image serve all client profiles via contracts + future Hybrid License gating.
* **Negative / Trade-offs**
  * Use cases are built-in modular plugins rather than dynamically loaded third-party binaries; heavy/conflicting AI dependencies (e.g. VLM) will rely on the external plugin container escape hatch (Spec §6.2) with per-use-case routing in a later phase.
  * `GET /api/v1/cameras/:id/config*` and `GET /media/debug/:id` were breaking cutovers to `/cameras/:id/usecases/:useCase/config*` and `/media/debug/:cameraId/:useCase` (documented in `docs/fe-contract.md` `v0.7`).
* **Operational**
  * Legacy single-use-case Redis status hashes are parsed defensively during rollout, while `services/engine` now emits the multi-slot `useCases` JSON map in `cam:{id}:status`.

---

## Verification

* **Contracts (`packages/contracts`)**: `npm test` and `npm run check` validate `summary[]` fields against `live.schema.json` and the shared `fixtures/engine-camera-multi.json` contract.
* **API (`apps/api`)**: Zero-data-loss migration, `camera-usecases.e2e-spec.ts`, `engine-internal.e2e-spec.ts`, `append-only.e2e-spec.ts`, and `openapi:check` passed.
* **Engine (`services/engine`)**: Pytest suite (`test_apply_config.py`, `test_worker*`, `test_status*`, `test_debug_frames*`, `test_engine_camera_fixture.py`) verified single-stream fan-out, per-slot throttling, slot isolation, and draw-on-demand.
