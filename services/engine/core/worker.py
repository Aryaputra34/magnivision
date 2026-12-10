"""
One camera's worker: a thread that owns the camera's single stream and 0..N use-case pipeline slots, fanning out each
decoded frame to every due slot according to its target FPS.

Threads, and what each one owns:
  * The worker thread (`cam-<id>`) owns each slot's `pipeline` and `detector` and the camera's single stream. It is the
    only thread that calls any pipeline (run, apply_config, set_model, shutdown) or swaps/updates the stream. Each pass
    of its loop first applies every queued change, then takes one frame and fans it out as a read-only view.
  * `start()`, `update()` and `stop()` run in the caller's thread (the supervisor's). They parse settings (cheap) and
    never wait for a model load or a stream connect: those run in helper threads.
  * Loaders (`cam-<id>-load`) acquire a detector from the shared ModelPool for a single slot; stream starters
    (`cam-<id>-stream`) start a new stream. Each hands its result to the worker thread through the queue. `stop()` does
    not wait for them: one that finishes after the worker stopped (or after its slot was removed) releases its detector
    or stops its stream itself. A stream starter whose stream cannot be started tries again (2 s, doubling to 30 s)
    until it starts, a newer stream change supersedes it, or stop().

Isolation & retries:
  * An exception in one slot's pipeline is caught per slot: only that slot is marked `error` and backed off
    (`ERROR_WAIT_S`), while sibling slots on the same camera keep running at their configured FPS.
  * Adding, updating, or removing one use case creates/reconfigures/shuts down only that slot between two frames —
    the stream does not reconnect (a `stream_fps` change updates the stream rate in-place via `set_target_fps`), and
    sibling slots keep their state, trackers, open intervals, and counters.
  * A slot version rejected because its model did not load is retried when `update()` receives the same config again
    (the supervisor's periodic resync), while its `config_rejected` event is sent once per `(use_case, version)`.

Generations: each slot has its own `settings_gen`, and the camera has one `stream_gen`. A helper queues its result only
while its generation is still current (and its slot is not removed), and the worker thread checks again before applying.
Stale results are released (detector) or stopped (stream), so superseded loads never run and never leak.

`_lock` guards the queue, generations, `_stopping`, `config`, `slots`, and status fields other threads read. It is
never held while a model loads, a stream starts/stops, or a pipeline runs. `_update_lock` serializes `start()` and
`update()` calls; the worker thread and helpers never take it.
"""

import logging
import threading
import time
from dataclasses import dataclass, replace
from typing import Any, Callable

import numpy as np

from core.base_pipeline import BasePipeline, CameraInfo
from core.camera_config import CameraConfig, UseCaseConfig
from core.event_stream import EventStream
from core.messages import event_message
from core.model_pool import ModelPool
from core.schedule import is_schedule_active
from core.settings import SettingsError, parse_settings
from core.snapshot_store import SnapshotStore
from core.stream_manager import StreamManager, mask_url
from nx_integration.nx_client import NxClient
from usecases import create_pipeline

logger = logging.getLogger("CameraWorker")

REASON_MAX = 500  # characters, for config_error and the config_rejected reason
SAME_FRAME_WAIT_S = 0.01  # the stream has no new frame yet
ERROR_WAIT_S = 1.0  # per-slot backoff after a pipeline exception
IDLE_WAIT_S = 0.5  # no active pipeline or no stream yet; a queued change or stop() wakes the thread at once
SCHEDULE_CHECK_S = 1.0  # how often the worker thread re-evaluates per-slot inference schedules
THROTTLE_JITTER_S = 0.005  # tolerance for timer jitter on throttled slots
STREAM_RETRY_MIN_S, STREAM_RETRY_MAX_S = 2.0, 30.0  # a stream that cannot be started is tried again


@dataclass
class WorkerDeps:
    pool: ModelPool
    events: EventStream | None
    snapshots: SnapshotStore | None
    nx_client: NxClient
    device: str
    boxes: Any = None
    stream_factory: Callable[..., Any] = StreamManager  # (source=, camera_id=, target_fps=) -> start/stop/get_frame
    preview: bool = False  # True with --preview: render annotations on every frame


class _PipelineSlot:
    """Per-use-case runtime state inside one CameraWorker."""

    def __init__(self, config: UseCaseConfig, *, rejected: set[int] | None = None):
        self.use_case = config.use_case
        self.config = config
        self.pipeline: BasePipeline | None = None
        self.detector: Any = None  # worker thread: the handle the pipeline holds
        self.installed_key: tuple | None = None  # (model_path, imgsz) of `detector`
        self.state = "starting"  # starting | running | error | scheduled_off | stopped
        self.scheduled_off = False
        self.applied_config: UseCaseConfig | None = None
        self.applied_version: int | None = None
        self.config_error: str | None = None
        self.error_version: int | None = None
        self.rejected_versions: set[int] = set(rejected) if rejected else set()
        self.load_failed: set[int] = set()
        self.settings_gen = 0
        self.settled_gen = 0
        self.fps = 0.0
        self.last_frame_at: float | None = None
        self.next_run_at = 0.0  # monotonic timestamp when this slot is next due
        self.failing = False
        self.removed = False


class _SlotSettings:
    """A settings change for one slot: its target `UseCaseConfig`, parsed settings, and loaded detector."""

    __slots__ = ("slot", "gen", "config", "settings", "detector")

    def __init__(self, slot: _PipelineSlot, gen: int, config: UseCaseConfig, settings=None):
        self.slot, self.gen, self.config, self.settings, self.detector = slot, gen, config, settings, None

    @property
    def key(self) -> tuple:
        return _model_key(self.config)


class _SlotRemove:
    __slots__ = ("slot",)

    def __init__(self, slot: _PipelineSlot):
        self.slot = slot


class _Stream:
    __slots__ = ("gen", "stream")

    def __init__(self, gen: int, stream):
        self.gen, self.stream = gen, stream


class _StreamFps:
    __slots__ = ("target_fps",)

    def __init__(self, target_fps: int):
        self.target_fps = target_fps


_IDENTITY = object()  # name or nx_camera_id changed: copy to every active slot's pipeline
_STREAM_STOP = object()  # no active use cases remain: stop the stream


def _model_key(config: UseCaseConfig) -> tuple:
    imgsz = tuple(config.imgsz) if isinstance(config.imgsz, (list, tuple)) else config.imgsz
    return config.model_path, imgsz


def _uc_settings_of(config: UseCaseConfig) -> tuple:
    """The fields whose change requires applying settings or swapping the model (unlike `target_fps`)."""
    return config.use_case, config.version, config.settings, config.model_path, config.imgsz


def _clip(text: str) -> str:
    return text if len(text) <= REASON_MAX else text[: REASON_MAX - 1] + "…"


class CameraWorker:
    def __init__(
        self,
        config: CameraConfig,
        deps: WorkerDeps,
        *,
        clock: Callable[[], float] = time.time,
        monotonic: Callable[[], float] = time.monotonic,
        rejected: dict[str, set[int]] | None = None,
    ):
        self.id = config.id
        self.config = config  # the newest config given to start() or update()
        self.slots: dict[str, _PipelineSlot] = {}
        # starting | running | error | stopped. `reconnecting` is derived by StatusPublisher from last_frame_at.
        self.state = "starting"
        self.restarts = 0  # set by the supervisor's watchdog
        self.started_at = clock()  # set again by start(): the worker's start (the status expiry anchor)
        self.stream_started_at: float | None = None  # when the stream of the first pipeline was requested
        self.last_frame_at: float | None = None  # when at least one slot last processed a frame
        # worker thread: the last time it was not behind its stream, and whether all ran slots are failing.
        self._idle_at: float | None = None
        self._failing = False
        self.fps = 0.0
        self.latest_raw: np.ndarray | None = None  # the last frame taken from the stream, before pipelines

        self._deps = deps
        self._clock = clock
        self._monotonic = monotonic
        self._initial_rejected: dict[str, set[int]] = {
            uc: set(versions) for uc, versions in (rejected or {}).items()
        }
        self._lock = threading.Lock()
        self._update_lock = threading.Lock()
        self._wake = threading.Event()
        self._queue: list = []
        self._stream_gen = 0
        self._stream_wanted = False  # at least one slot pipeline exists, so a stream was requested
        self._stream = None  # worker thread
        self._schedule_dirty = False  # set by update() when schedule or time_zone changes
        self._next_schedule_check = 0.0  # monotonic timestamp for next schedule check
        self._stopping = False
        self._stop_requested = False
        self._stop_event = threading.Event()  # set by stop() and at cleanup: ends the helpers' retry waits
        self._died_at: float | None = None  # when the worker thread ended without a stop() (see died())
        self._end_reason = "config_change"
        self._thread: threading.Thread | None = None
        self._cleaned_up = False

    # --- read helpers (any thread) ---------------------------------------------------------------------------

    def pipelines(self) -> dict[str, BasePipeline]:
        """Thread-safe snapshot of active pipelines keyed by use_case."""
        with self._lock:
            return {
                uc: slot.pipeline
                for uc, slot in self.slots.items()
                if not slot.removed and slot.pipeline is not None
            }

    def slots_snapshot(self) -> dict[str, _PipelineSlot]:
        """Thread-safe shallow copy of active slots keyed by use_case (for StatusPublisher)."""
        with self._lock:
            return {uc: slot for uc, slot in self.slots.items() if not slot.removed}

    def rejected_versions_by_slot(self) -> dict[str, set[int]]:
        """Per-use-case rejected versions already reported with a config_rejected event."""
        with self._lock:
            return {
                uc: set(slot.rejected_versions)
                for uc, slot in self.slots.items()
                if not slot.removed and slot.rejected_versions
            }

    # --- caller's thread -------------------------------------------------------------------------------------

    def start(self) -> None:
        initial_slots: list[tuple[_PipelineSlot, UseCaseConfig]] = []
        with self._update_lock:
            with self._lock:
                if self._thread is not None or self._stopping:
                    return
                self.started_at = self._clock()
                now = self.started_at
                for uc_cfg in self.config.use_cases:
                    slot = _PipelineSlot(uc_cfg, rejected=self._initial_rejected.get(uc_cfg.use_case))
                    self.slots[uc_cfg.use_case] = slot
                    if is_schedule_active(uc_cfg.schedule, now, self.config.time_zone):
                        initial_slots.append((slot, uc_cfg))
                    else:
                        slot.scheduled_off = True
                        slot.state = "scheduled_off"
                self._refresh_camera_state_locked()
                thread = threading.Thread(target=self._run, name=f"cam-{self.id}", daemon=True)
                thread.start()  # recorded once started, under the lock: stop() only ever joins a started thread
                self._thread = thread
            for slot, uc_cfg in initial_slots:
                self._request_slot_settings(slot, uc_cfg)
        summary = ", ".join(f"{u.use_case} v{u.version}@{u.target_fps}fps" for u in self.config.use_cases) or "none"
        logger.info("[%s] Camera worker started: [%s], stream %s at %d fps", self.id, summary,
                    mask_url(self.config.source_url), self.config.effective_stream_fps)

    def update(self, config: CameraConfig) -> None:
        """Takes a new config for this camera. Returns at once: model loads and stream starts run in helper threads,
        and the worker thread applies their results between two frames."""
        if config.id != self.id:
            raise ValueError(f"camera {config.id} given to the worker of camera {self.id}")
        with self._update_lock:
            stream_start = None
            to_request: list[tuple[_PipelineSlot, UseCaseConfig]] = []
            with self._lock:
                if self._stopping:
                    return
                old = self.config
                old_ucs = {u.use_case: u for u in old.use_cases}
                new_ucs = {u.use_case: u for u in config.use_cases}

                # Check if config is identical; if so, only retry slots whose model previously failed to load
                if config == old:
                    for uc_id, uc_cfg in new_ucs.items():
                        slot = self.slots.get(uc_id)
                        if (slot is not None and not slot.removed and uc_cfg.version in slot.load_failed
                                and slot.settled_gen == slot.settings_gen):
                            slot.load_failed.discard(uc_cfg.version)
                            to_request.append((slot, uc_cfg))
                    retry_only = True
                else:
                    retry_only = False
                    self.config = config
                    wake = False

                    # 1. Removed use cases: pop from `slots` now and shut down on worker thread
                    for uc_id in old_ucs.keys() - new_ucs.keys():
                        slot = self.slots.pop(uc_id, None)
                        if slot is not None:
                            slot.removed = True
                            slot.settings_gen += 1  # invalidates any in-flight loader for this slot
                            self._queue.append(_SlotRemove(slot))
                            wake = True

                    # 2. Added use cases: create new slot and request settings/model if schedule is active
                    now = self._clock()
                    for uc_id in new_ucs.keys() - old_ucs.keys():
                        uc_cfg = new_ucs[uc_id]
                        slot = _PipelineSlot(uc_cfg)
                        self.slots[uc_id] = slot
                        if is_schedule_active(uc_cfg.schedule, now, config.time_zone):
                            to_request.append((slot, uc_cfg))
                        else:
                            slot.scheduled_off = True
                            slot.state = "scheduled_off"

                    # 3. Retained use cases: update target_fps, schedule, retry failed loads, or request new settings/model
                    tz_changed = config.time_zone != old.time_zone
                    if tz_changed:
                        self._schedule_dirty = True
                        wake = True
                    for uc_id in old_ucs.keys() & new_ucs.keys():
                        old_uc, new_uc = old_ucs[uc_id], new_ucs[uc_id]
                        slot = self.slots.get(uc_id)
                        if slot is None:
                            slot = _PipelineSlot(new_uc)
                            self.slots[uc_id] = slot
                            if is_schedule_active(new_uc.schedule, now, config.time_zone):
                                to_request.append((slot, new_uc))
                            else:
                                slot.scheduled_off = True
                                slot.state = "scheduled_off"
                            continue
                        if new_uc == old_uc:
                            if (not slot.scheduled_off and new_uc.version in slot.load_failed
                                    and slot.settled_gen == slot.settings_gen):
                                slot.load_failed.discard(new_uc.version)
                                to_request.append((slot, new_uc))
                            continue
                        slot.config = new_uc
                        if new_uc.schedule != old_uc.schedule:
                            self._schedule_dirty = True
                            wake = True
                        if new_uc.target_fps != old_uc.target_fps:
                            slot.next_run_at = 0.0  # apply new throttle pace immediately on next frame
                        if not slot.scheduled_off and _uc_settings_of(new_uc) != _uc_settings_of(old_uc):
                            to_request.append((slot, new_uc))

                    # 4. Identity change (name / nxCameraId)
                    if (config.name, config.nx_camera_id) != (old.name, old.nx_camera_id):
                        self._queue.append(_IDENTITY)
                        wake = True

                    # 5. Stream changes: empty use_cases stops stream; source_url reconnects; stream_fps updates in-place
                    if not config.use_cases:
                        if self._stream_wanted:
                            self._stream_wanted = False
                            self._stream_gen += 1
                            self._queue.append(_STREAM_STOP)
                            wake = True
                    elif self._stream_wanted:
                        new_fps = config.effective_stream_fps
                        old_fps = old.effective_stream_fps
                        if config.source_url != old.source_url:
                            self._stream_gen += 1
                            stream_start = (self._stream_gen, config.source_url, new_fps)
                        elif new_fps != old_fps:
                            self._queue.append(_StreamFps(new_fps))
                            wake = True

                    self._refresh_camera_state_locked()
                    if wake:
                        self._wake.set()

            if retry_only:
                for slot, uc_cfg in to_request:
                    logger.info("[%s/%s] Loading the model of v%d again", self.id, uc_cfg.use_case, uc_cfg.version)
                    self._request_slot_settings(slot, uc_cfg)
                return

            if stream_start is not None:
                logger.info("[%s] Stream changed: %s at %d fps", self.id, mask_url(stream_start[1]), stream_start[2])
                self._spawn("stream", self._start_stream, *stream_start)
            for slot, uc_cfg in to_request:
                self._request_slot_settings(slot, uc_cfg)

    def stop(self, end_reason: str = "config_change", timeout: float = 10.0) -> None:
        """Ends the worker thread, which then shuts every slot pipeline down with `end_reason`, stops the stream and
        releases all detectors. Waits up to `timeout` s for the worker thread; helpers are not waited for."""
        with self._lock:
            if not self._stopping:
                self._stopping = self._stop_requested = True
                self._end_reason = end_reason
            thread = self._thread
        self._stop_event.set()
        self._wake.set()
        if thread is None:
            self._cleanup()  # never started
        elif thread is not threading.current_thread():
            thread.join(timeout)
            if thread.is_alive():
                logger.warning("[%s] The worker did not stop within %.1f s; it cleans up when its call returns",
                               self.id, timeout)

    def stalled(self, now: float, after: float = 30.0) -> bool:
        """True when the stream delivered a frame within `after` s and the worker has been behind its stream for more
        than `after` s: no slot processed a frame, no wait for a new frame with the last one processed (so a pipeline
        call that hangs, or all active slots raising on every frame), and the stream in use is older than `after`."""
        stream, stream_started_at = self._stream, self.stream_started_at
        if stream is None or self._stopping or stream_started_at is None:
            return False
        marks = (stream_started_at, self._idle_at, self.last_frame_at)
        if now - max(m for m in marks if m is not None) <= after:
            return False
        try:
            frame, timestamp_ms = stream.get_frame()
        except Exception:
            return False
        return frame is not None and now - timestamp_ms / 1000.0 <= after

    def died(self, now: float, after: float = 30.0) -> bool:
        """True when the worker thread ended more than `after` s ago without a stop() (an unexpected error)."""
        died_at = self._died_at
        return died_at is not None and now - died_at > after

    def restart_config(self) -> CameraConfig:
        """The config a watchdog restart starts from: the newest camera config, with any slot whose newest version was
        rejected rolled back to its last applied version (the supervisor then calls update(worker.config) so rejected
        slots are re-rejected without losing running sibling slots)."""
        with self._lock:
            latest = self.config
            slot_info = {
                uc: (slot.applied_config, set(slot.rejected_versions))
                for uc, slot in self.slots.items()
                if not slot.removed
            }
        rebuilt: list[UseCaseConfig] = []
        changed = False
        for uc_cfg in latest.use_cases:
            applied, rejected = slot_info.get(uc_cfg.use_case, (None, set()))
            if (applied is not None and uc_cfg.version in rejected
                    and _uc_settings_of(applied) != _uc_settings_of(uc_cfg)):
                rebuilt.append(replace(
                    uc_cfg,
                    version=applied.version,
                    schema_version=applied.schema_version,
                    settings=applied.settings,
                    model_path=applied.model_path,
                    imgsz=applied.imgsz,
                ))
                changed = True
            else:
                rebuilt.append(uc_cfg)
        return replace(latest, use_cases=tuple(rebuilt)) if changed else latest

    def _request_slot_settings(self, slot: _PipelineSlot, uc_cfg: UseCaseConfig) -> None:
        """Caller's thread, under _update_lock. An invalid version is rejected at once and supersedes nothing."""
        try:
            settings = parse_settings(uc_cfg.use_case, uc_cfg.settings, strict=True)
        except SettingsError as e:
            self._reject_slot(slot, uc_cfg, str(e))
            return
        with self._lock:
            if self._stopping or slot.removed:
                return
            slot.settings_gen += 1
            change = _SlotSettings(slot, slot.settings_gen, uc_cfg, settings)
            ready = not self._needs_detector(change)
            if ready:
                self._queue.append(change)
                self._wake.set()
        if not ready:
            self._spawn("load", self._prepare_slot, change)

    # --- helper threads --------------------------------------------------------------------------------------

    def _prepare_slot(self, change: _SlotSettings) -> None:
        """Parses (if not done yet) and acquires the detector for one slot, then queues the change or rejects it."""
        uc_cfg = change.config
        if change.settings is None:
            try:
                change.settings = parse_settings(uc_cfg.use_case, uc_cfg.settings, strict=True)
            except SettingsError as e:
                self._reject_slot(change.slot, uc_cfg, str(e), gen=change.gen)
                return
        if not self._is_slot_current(change):
            return  # superseded or slot removed before its load started
        try:
            change.detector = self._deps.pool.acquire(uc_cfg.model_path, uc_cfg.imgsz)
        except Exception as e:
            pointer = "/model_id" if "model_id" in uc_cfg.settings else "/model_name"
            self._reject_slot(
                change.slot,
                uc_cfg,
                f"{pointer}: could not load model {uc_cfg.model_path}: {type(e).__name__}: {e}",
                gen=change.gen,
                load_error=True,
            )
            return
        with self._lock:
            queued = self._is_slot_current_locked(change)
            if queued:
                self._queue.append(change)
        if queued:
            self._wake.set()
        else:
            self._release(change.detector)  # superseded, slot removed, or worker stopped

    def _start_stream(self, gen: int, source: str, target_fps: int) -> None:
        delay = STREAM_RETRY_MIN_S
        while True:
            stream = None
            try:
                stream = self._deps.stream_factory(source=source, camera_id=self.id, target_fps=target_fps)
                stream.start()
                break
            except Exception as e:  # the message may hold the URL: log its type only
                logger.error("[%s] Could not start the stream %s: %s; trying again in %.0f s", self.id,
                             mask_url(source), type(e).__name__, delay)
                if stream is not None:
                    self._stop_stream(stream)
            if self._stop_event.wait(delay) or not self._stream_is_current(gen):
                return
            delay = min(delay * 2, STREAM_RETRY_MAX_S)
        with self._lock:
            queued = not self._stopping and gen == self._stream_gen
            if queued:
                self._queue.append(_Stream(gen, stream))
        if queued:
            self._wake.set()
        else:
            self._stop_stream(stream)

    def _stream_is_current(self, gen: int) -> bool:
        with self._lock:
            return not self._stopping and gen == self._stream_gen

    def _spawn(self, kind: str, target: Callable, *args) -> None:
        """Runs target(*args) in a helper thread, unless the worker is stopping (then nothing was acquired yet)."""
        with self._lock:
            if self._stopping:
                return
        threading.Thread(target=self._helper, args=(target, args), name=f"cam-{self.id}-{kind}", daemon=True).start()

    def _helper(self, target: Callable, args: tuple) -> None:
        try:
            target(*args)
        except Exception:
            logger.exception("[%s] Camera worker helper failed", self.id)

    def _reject_slot(
        self,
        slot: _PipelineSlot,
        uc_cfg: UseCaseConfig,
        reason: str,
        gen: int | None = None,
        *,
        load_error: bool = False,
    ) -> None:
        """Records a rejected version for one slot (slot.config_error and one config_rejected event per version)."""
        reason = _clip(reason)
        with self._lock:
            superseded = self._stopping or slot.removed or (gen is not None and gen != slot.settings_gen)
            if not superseded:
                slot.config_error = _clip(f"v{uc_cfg.version} rejected: {reason}")
                slot.error_version = uc_cfg.version
                first = uc_cfg.version not in slot.rejected_versions
                slot.rejected_versions.add(uc_cfg.version)
                if load_error:
                    slot.load_failed.add(uc_cfg.version)
                if gen is not None:
                    slot.settled_gen = max(slot.settled_gen, gen)
                if slot.pipeline is None and slot.settled_gen == slot.settings_gen:
                    slot.state = "error"
                self._refresh_camera_state_locked()
        if superseded:
            logger.info("[%s/%s] v%d was superseded before it could run (%s)", self.id, uc_cfg.use_case,
                        uc_cfg.version, reason)
            return
        logger.warning("[%s/%s] Config v%d rejected: %s", self.id, uc_cfg.use_case, uc_cfg.version, reason)
        if first and self._deps.events is not None:
            event_reason = _clip(f"[{uc_cfg.use_case}] {reason}")
            self._deps.events.send(event_message(
                self.id, "system", "config_rejected", {"version": uc_cfg.version, "reason": event_reason}, "warning"))

    def _is_slot_current(self, change: _SlotSettings) -> bool:
        with self._lock:
            return self._is_slot_current_locked(change)

    def _is_slot_current_locked(self, change: _SlotSettings) -> bool:
        return not self._stopping and not change.slot.removed and change.gen == change.slot.settings_gen

    def _needs_detector(self, change: _SlotSettings) -> bool:
        """A slot change needs a detector when building its first pipeline or switching models. Under _lock or worker."""
        slot = change.slot
        return slot.pipeline is None or change.key != slot.installed_key

    def _refresh_camera_state_locked(self) -> None:
        """Under _lock. Derives camera-level state from active slots."""
        if self._stopping:
            return
        active = [s for s in self.slots.values() if not s.removed]
        if not active:
            self.state = "starting"
            return
        if all(s.state == "scheduled_off" for s in active):
            self.state = "scheduled_off"
            self.fps = 0.0
            return
        if any(s.state == "running" for s in active):
            self.state = "running"
            return
        non_off = [s for s in active if s.state != "scheduled_off"]
        if non_off and all(s.state == "error" and (s.failing or (s.pipeline is None and s.settled_gen == s.settings_gen))
                           for s in non_off):
            self.state = "error"
            return
        self.state = "starting"

    # --- worker thread ---------------------------------------------------------------------------------------

    def _run(self) -> None:
        try:
            self._loop()
        except Exception:
            logger.exception("[%s] Camera worker failed", self.id)
        finally:
            self._cleanup()

    def _loop(self) -> None:
        last_stream, last_ts = None, None
        while not self._stopping:
            self._wake.clear()
            self._apply_queued()
            if self._stopping:
                break
            mono_check = self._monotonic()
            if self._schedule_dirty or mono_check >= self._next_schedule_check:
                self._sync_schedules()
                self._next_schedule_check = mono_check + SCHEDULE_CHECK_S
            if self._stopping:
                break
            stream = self._stream
            with self._lock:
                runnable = [s for s in self.slots.values()
                            if not s.removed and not s.scheduled_off and s.pipeline is not None]
                effective_stream_fps = self.config.effective_stream_fps
            if stream is None or not runnable:
                self._wake.wait(IDLE_WAIT_S)
                continue
            try:
                frame, timestamp_ms = stream.get_frame()
            except Exception as e:
                logger.error("[%s] Reading the stream failed: %s", self.id, type(e).__name__)
                self._wake.wait(ERROR_WAIT_S)
                continue
            # A dead stream keeps returning its last frame: skip it, so YOLO doesn't rerun on it and the camera
            # doesn't look alive
            if frame is None or (stream is last_stream and timestamp_ms == last_ts):
                if not self._failing:
                    self._idle_at = self._clock()  # waiting for the stream, not behind it
                self._wake.wait(SAME_FRAME_WAIT_S)
                continue
            last_stream, last_ts = stream, timestamp_ms
            self.latest_raw = frame
            ro_frame = frame.view()
            ro_frame.setflags(write=False)

            mono_now = self._monotonic()
            ran_any = False
            succeeded_any = False
            failed_any = False

            for slot in runnable:
                if self._stopping or slot.removed or slot.pipeline is None:
                    continue
                target_fps = slot.config.target_fps
                if slot.failing:
                    due = mono_now >= slot.next_run_at
                elif target_fps >= effective_stream_fps:
                    due = True  # fastest slot runs every decoded frame (avoids beat-frequency FPS drop)
                else:
                    due = slot.next_run_at == 0.0 or (mono_now + THROTTLE_JITTER_S) >= slot.next_run_at
                if not due:
                    continue
                ran_any = True
                try:
                    slot.pipeline.run(ro_frame, timestamp_ms)
                except Exception:
                    # Isolate failure to this slot only; sibling slots keep running at their normal FPS
                    failed_any = True
                    slot.failing = True
                    slot.next_run_at = mono_now + ERROR_WAIT_S
                    with self._lock:
                        slot.state = "error"
                        self._refresh_camera_state_locked()
                    logger.exception("[%s/%s] Pipeline error, skipping frame", self.id, slot.use_case)
                    continue
                succeeded_any = True
                slot.failing = False
                slot.next_run_at = mono_now + (1.0 / target_fps)
                self._slot_frame_done(slot)

            if succeeded_any:
                self._failing = False
                self._frame_done()
            elif failed_any:
                self._failing = True
            elif not ran_any and not self._failing:
                self._idle_at = self._clock()

    def _slot_frame_done(self, slot: _PipelineSlot) -> None:
        now = self._clock()
        if slot.last_frame_at is not None:
            dt = now - slot.last_frame_at
            if 0 < dt < 10:
                slot.fps = 1 / dt if not slot.fps else 0.9 * slot.fps + 0.1 / dt
        slot.last_frame_at = now
        if slot.state != "running":
            with self._lock:
                if not slot.removed:
                    slot.state = "running"
                    self._refresh_camera_state_locked()

    def _frame_done(self) -> None:
        now = self._clock()
        if self.last_frame_at is not None:
            dt = now - self.last_frame_at
            if 0 < dt < 10:
                self.fps = 1 / dt if not self.fps else 0.9 * self.fps + 0.1 / dt
        self.last_frame_at = now
        if self.state != "running":
            with self._lock:
                self._refresh_camera_state_locked()

    def _apply_queued(self) -> None:
        with self._lock:
            queued, self._queue = self._queue, []
        for change in queued:
            try:
                if change is _IDENTITY:
                    self._apply_identity()
                elif change is _STREAM_STOP:
                    self._apply_stream_stop()
                elif isinstance(change, _Stream):
                    self._apply_stream(change)
                elif isinstance(change, _StreamFps):
                    self._apply_stream_fps(change)
                elif isinstance(change, _SlotRemove):
                    self._apply_slot_remove(change)
                elif isinstance(change, _SlotSettings):
                    self._apply_slot_settings(change)
            except Exception:
                logger.exception("[%s] Could not apply a config change", self.id)

    def _apply_identity(self) -> None:
        with self._lock:
            name, nx_camera_id = self.config.name, self.config.nx_camera_id
            pipelines = [s.pipeline for s in self.slots.values() if not s.removed and s.pipeline is not None]
        for pipeline in pipelines:
            pipeline.camera_name, pipeline.nx_camera_id = name, nx_camera_id

    def _apply_stream(self, change: _Stream) -> None:
        with self._lock:
            current = not self._stopping and change.gen == self._stream_gen
            latest_fps = self.config.effective_stream_fps
        if not current:
            self._stop_stream(change.stream)
            return
        if getattr(change.stream, "target_fps", None) != latest_fps and hasattr(change.stream, "set_target_fps"):
            change.stream.set_target_fps(latest_fps)
        old, self._stream = self._stream, change.stream
        # the stall check starts over with this stream: an outage of the old one is not this one's stall
        self._idle_at, self._failing = self._clock(), False
        if old is not None:
            self._stop_stream(old)

    def _apply_stream_fps(self, change: _StreamFps) -> None:
        stream = self._stream
        if stream is None:
            return
        if hasattr(stream, "set_target_fps"):
            stream.set_target_fps(change.target_fps)
            logger.info("[%s] Stream target FPS updated in-place to %d fps", self.id, change.target_fps)
            return
        # Fallback for custom stream implementations without set_target_fps
        with self._lock:
            if self._stopping or not self._stream_wanted:
                return
            self._stream_gen += 1
            start = (self._stream_gen, self.config.source_url, change.target_fps)
        self._spawn("stream", self._start_stream, *start)

    def _apply_stream_stop(self) -> None:
        old, self._stream = self._stream, None
        self.stream_started_at = None
        self._idle_at = None
        self._failing = False
        if old is not None:
            self._stop_stream(old)

    def _apply_slot_remove(self, change: _SlotRemove) -> None:
        slot = change.slot
        pipeline, detector = slot.pipeline, slot.detector
        slot.pipeline = slot.detector = None
        if pipeline is not None:
            self._shutdown_pipeline(pipeline, "config_change")
        self._release(detector)
        with self._lock:
            slot.state = "stopped"
            has_any_pipeline = any(not s.removed and s.pipeline is not None for s in self.slots.values())
            no_slots = not any(not s.removed for s in self.slots.values())
            if no_slots and self._stream_wanted:
                self._stream_wanted = False
                self._stream_gen += 1
            self._refresh_camera_state_locked()
        if no_slots and not has_any_pipeline:
            self._apply_stream_stop()
        logger.info("[%s/%s] Slot removed", self.id, slot.use_case)

    def _sync_schedules(self) -> None:
        """Worker thread: enforces per-slot inference schedules, releasing detectors on scheduled_off
        and pausing RTSP decode when all slots on the camera are scheduled_off."""
        now = self._clock()
        to_shutdown: list[tuple[str, BasePipeline | None, Any]] = []
        to_start: list[tuple[_PipelineSlot, UseCaseConfig]] = []
        stop_stream_now = False

        with self._lock:
            self._schedule_dirty = False
            if self._stopping:
                return
            time_zone = self.config.time_zone
            active_slots = [s for s in self.slots.values() if not s.removed]
            for slot in active_slots:
                active = is_schedule_active(slot.config.schedule, now, time_zone)
                if not active and not slot.scheduled_off:
                    slot.scheduled_off = True
                    slot.settings_gen += 1  # cancels any in-flight loader for this slot
                    slot.state = "scheduled_off"
                    slot.fps = 0.0
                    slot.failing = False
                    pipeline, detector = slot.pipeline, slot.detector
                    slot.pipeline = slot.detector = slot.installed_key = None
                    to_shutdown.append((slot.use_case, pipeline, detector))
                elif active and slot.scheduled_off:
                    slot.scheduled_off = False
                    slot.state = "starting"
                    slot.next_run_at = 0.0
                    to_start.append((slot, slot.config))

            all_off = bool(active_slots) and all(s.scheduled_off for s in active_slots)
            if all_off and (self._stream_wanted or self._stream is not None):
                self._stream_wanted = False
                self._stream_gen += 1
                stop_stream_now = True
            self._refresh_camera_state_locked()

        for uc_id, pipeline, detector in to_shutdown:
            if pipeline is not None:
                self._shutdown_pipeline(pipeline, "scheduled_off")
            self._release(detector)
            logger.info("[%s/%s] Entered scheduled_off (detector released)", self.id, uc_id)

        if stop_stream_now:
            self._apply_stream_stop()
            logger.info("[%s] All slots scheduled_off: RTSP decode paused", self.id)

        for slot, uc_cfg in to_start:
            logger.info("[%s/%s] Schedule active: starting slot", self.id, uc_cfg.use_case)
            self._request_slot_settings(slot, uc_cfg)

    def _apply_slot_settings(self, change: _SlotSettings) -> None:
        if not self._is_slot_current(change) or change.slot.scheduled_off:
            self._release(change.detector)
            return
        if change.detector is None and self._needs_detector(change):
            self._spawn("load", self._prepare_slot, change)
            return
        if change.slot.pipeline is None:
            self._build_slot(change)
        else:
            self._reconfigure_slot(change)

    def _build_slot(self, change: _SlotSettings) -> None:
        """Builds a slot's pipeline and starts the camera's single stream if not started yet."""
        slot, uc_cfg, detector = change.slot, change.config, change.detector
        with self._lock:
            camera = CameraInfo(self.id, self.config.name, self.config.nx_camera_id)
        try:
            pipeline = create_pipeline(
                camera,
                uc_cfg.use_case,
                change.settings,
                detector,
                device=self._deps.device,
                nx_client=self._deps.nx_client,
                config_version=uc_cfg.version,
            )
            pipeline.events = self._deps.events
            pipeline.snapshots = self._deps.snapshots
            pipeline.boxes = self._deps.boxes
            pipeline.draw_annotations = self._deps.preview
        except Exception as e:
            logger.exception("[%s/%s] The pipeline failed to start", self.id, uc_cfg.use_case)
            self._release(detector)
            self._reject_slot(
                slot,
                uc_cfg,
                f"(document): the {uc_cfg.use_case} pipeline failed to start: {type(e).__name__}: {e}",
                gen=change.gen,
            )
            return
        start = None
        with self._lock:
            if self._stopping or slot.removed or slot.scheduled_off or change.gen != slot.settings_gen:
                obsolete = True
            else:
                obsolete = False
                slot.pipeline, slot.detector = pipeline, detector
                self._slot_applied_locked(change)
                if slot.state == "error":
                    slot.state = "starting"
                if not self._stream_wanted:
                    self._stream_wanted = True
                    self._stream_gen += 1
                    self.stream_started_at = self._clock()  # stall check counts from here, past the first model load
                    start = (self._stream_gen, self.config.source_url, self.config.effective_stream_fps)
                self._refresh_camera_state_locked()
        if obsolete:
            self._shutdown_pipeline(pipeline, "config_change")
            self._release(detector)
            return
        if start is not None:
            self._spawn("stream", self._start_stream, *start)
        logger.info("[%s/%s] Running v%d at %d fps on model %s", self.id, uc_cfg.use_case, uc_cfg.version,
                    uc_cfg.target_fps, uc_cfg.model_path)

    def _reconfigure_slot(self, change: _SlotSettings) -> None:
        """Applies new settings (and optional model hot-swap) to an existing slot pipeline between two frames."""
        slot, uc_cfg = change.slot, change.config
        pipeline = slot.pipeline
        old_settings, old_version = pipeline.settings, pipeline.config_version
        try:
            pipeline.apply_config(change.settings, uc_cfg.version)
        except Exception as e:
            logger.exception("[%s/%s] Applying v%d failed; going back to v%s", self.id, uc_cfg.use_case,
                             uc_cfg.version, old_version)
            try:
                pipeline.apply_config(old_settings, old_version)
            except Exception:
                logger.exception("[%s/%s] Going back to v%s failed", self.id, uc_cfg.use_case, old_version)
            self._release(change.detector)
            self._reject_slot(
                slot,
                uc_cfg,
                f"(document): the settings could not be applied: {type(e).__name__}: {e}",
                gen=change.gen,
            )
            return
        previous = None
        if change.detector is not None:
            previous = pipeline.set_model(change.detector)
        with self._lock:
            if change.detector is not None:
                slot.detector = change.detector
            self._slot_applied_locked(change)
            self._refresh_camera_state_locked()
        self._release(previous)  # the pipeline no longer calls it
        logger.info("[%s/%s] Applied v%d", self.id, uc_cfg.use_case, uc_cfg.version)

    def _slot_applied_locked(self, change: _SlotSettings) -> None:
        """Under _lock, right after the worker thread installed `change`."""
        slot = change.slot
        slot.settled_gen = max(slot.settled_gen, change.gen)
        slot.installed_key = change.key
        slot.applied_config = change.config
        slot.applied_version = change.config.version
        if slot.error_version is not None and change.config.version >= slot.error_version:
            slot.config_error = slot.error_version = None

    def _cleanup(self) -> None:
        """Runs once: in the worker thread as it ends, or in stop() when the thread never started."""
        with self._lock:
            if self._cleaned_up:
                return
            self._cleaned_up = self._stopping = True
            queued, self._queue = self._queue, []
            slots = list(self.slots.values())
            # without a stop() request the thread died: its intervals close as at an engine stop, and the
            # supervisor's watchdog starts a new worker (died())
            reason = self._end_reason if self._stop_requested else "engine_stop"
        self._stop_event.set()
        for slot in slots:
            pipeline, detector = slot.pipeline, slot.detector
            slot.pipeline = slot.detector = None
            if pipeline is not None:
                self._shutdown_pipeline(pipeline, reason)
            self._release(detector)
        if self._stream is not None:
            self._stop_stream(self._stream)
            self._stream = None
        for change in queued:
            if isinstance(change, _SlotSettings):
                self._release(change.detector)
            elif isinstance(change, _SlotRemove):
                pipeline, detector = change.slot.pipeline, change.slot.detector
                change.slot.pipeline = change.slot.detector = None
                if pipeline is not None:
                    self._shutdown_pipeline(pipeline, reason)
                self._release(detector)
            elif isinstance(change, _Stream):
                self._stop_stream(change.stream)
        with self._lock:
            for slot in slots:
                slot.state = "stopped"
            self.state = "stopped"
            if not self._stop_requested:
                self._died_at = self._clock()
        logger.info("[%s] Camera worker stopped (%s)", self.id, reason)

    # --- any thread ------------------------------------------------------------------------------------------

    def _release(self, detector) -> None:
        if detector is None:
            return
        try:
            self._deps.pool.release(detector)
        except Exception:
            logger.exception("[%s] Releasing a detector failed", self.id)

    def _stop_stream(self, stream) -> None:
        try:
            stream.stop()
        except Exception as e:
            logger.error("[%s] Stopping a stream failed: %s", self.id, type(e).__name__)

    def _shutdown_pipeline(self, pipeline: BasePipeline, end_reason: str) -> None:
        try:
            pipeline.shutdown(end_reason)
        except Exception:
            logger.exception("[%s] Pipeline shutdown failed", self.id)
