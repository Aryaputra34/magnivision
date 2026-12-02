# Implementation Plan — Phase P1B: Multi-UseCase Engine Fan-Out, Status & Debug Frames

- **Spec:** `docs/superpowers/specs/2026-11-25-camera-centric-platform-evolution-design.md` (Sections 3.3B–3.4 & 7)
- **Handoff Fixture:** `packages/contracts/fixtures/engine-camera-multi.json`
- **Date:** 2026-12-02
- **Prerequisite:** Phase P1A merged on branch `feat/multi-usecase`.
- **Scope:** `services/engine` (`core/`, `usecases/`, `main.py`, `tests/`, `README.md`) and removal of legacy `packages/contracts/fixtures/engine-camera.json`.
- **Out of Scope:** `apps/api` changes, `packages/contracts` schema changes, Frontend (`zoo-vision-fe`, Phase P1C), Hybrid License (Phase P2A).

---

## Confirmed Design Decisions

| # | Area | Final Decision |
|---|---|---|
| 1 | **Cameras with `useCases: []`** | `CameraConfig.from_api()` accepts `useCases: []` as `use_cases=()`. `Supervisor.reconcile()` skips cameras with empty `use_cases` (starts no worker; stops any running worker with `end_reason="config_change"` and calls `on_stop` → `publisher.forget` to delete `cam:{id}:status`). `CameraWorker.update()` also guards against direct `use_cases=()` calls by closing all slots and stopping its stream. |
| 2 | **Dynamic `streamFps` without RTSP reconnect** | `StreamManager.set_target_fps(target_fps)` updates `target_fps` and `frame_interval` in-place. In `CameraWorker.update()`, only a `source_url` change restarts the stream; a `stream_fps` change updates the active stream between frames with zero RTSP reconnect (with fallback to stream swap if a custom `stream_factory` lacks `set_target_fps`). |
| 3 | **Per-usecase FPS throttling & clock** | `CameraWorker` uses an injectable `monotonic` clock (default `time.monotonic`, separate from wall-clock `clock`). Effective decode rate is `max(config.stream_fps, *(u.target_fps for u in config.use_cases))`. Slots with `target_fps >= effective_stream_fps` skip per-slot throttling to prevent beat-frequency FPS halving; slower slots gate on `slot.next_run_at == 0.0 or mono_now + 0.005 >= slot.next_run_at`. |
| 4 | **Frame immutability & Draw-on-Demand** | `CameraWorker._loop()` wraps each decoded frame in a read-only NumPy view (`ro_frame = frame.view(); ro_frame.setflags(write=False)`). `BasePipeline` adds `draw_annotations: bool = True` (set to `deps.preview` by `CameraWorker`), `debug_active: bool = False` (toggled by `DebugPublisher`), `last_annotated_at`, and `should_annotate`. All 5 pipelines skip `frame.copy()` and OpenCV/supervision drawing when `not self.should_annotate`. |
| 5 | **`config_rejected` event payload** | Preserves `packages/contracts/usecases/system/events.schema.json` (`{ version, reason }`, `additionalProperties: false`) by prefixing the system event reason with `[{use_case}] {reason}` (clipped to 500 chars), while per-slot `configError` in `cam:{id}:status` stays `v{version} rejected: {reason}`. |
| 6 | **Multi-slot `cam:{id}:status` cutover** | Publishes Spec 3.3C hash fields (`state`, `fps`, `lastFrameAt`, `engineGroup`, `bootId`, `restarts`, `useCases` JSON map, `updatedAt`) without legacy top-level `useCase`/`appliedVersion`/`configError`/`live`. Triggers immediate publish on any camera-level or slot-level `(state, applied_version, config_error)` or slot membership change. |
| 7 | **Legacy fixture replacement** | `services/engine/tests/test_engine_camera_fixture.py` validates `packages/contracts/fixtures/engine-camera-multi.json` (shared with `apps/api/test/engine-internal.e2e-spec.ts`), and legacy `packages/contracts/fixtures/engine-camera.json` is removed. |

---

## Task Breakdown

- [x] **Task 1 — Multi-UseCase `CameraConfig` & `EngineApi` Parsing** (`core/camera_config.py`)
- [x] **Task 2 — `StreamManager.set_target_fps()` & Draw-on-Demand** (`core/stream_manager.py`, `core/base_pipeline.py`, all 5 `usecases/*/pipeline.py`)
- [x] **Task 3 — Single-Stream Fan-Out `CameraWorker` with `_PipelineSlot`** (`core/worker.py`)
- [x] **Task 4 — `Supervisor`, `StatusPublisher`, `DebugPublisher` & `main.py`** (`core/supervisor.py`, `core/status.py`, `core/debug_frames.py`, `main.py`)
- [x] **Task 5 — Replace Legacy `engine-camera.json` Fixture & Update `README.md`** (`packages/contracts/fixtures/engine-camera.json`, `tests/test_engine_camera_fixture.py`, `README.md`)
- [x] **Task 6 — Update & Expand Pytest Suite + Full Verification** (`tests/conftest.py`, `tests/test_*.py`)
