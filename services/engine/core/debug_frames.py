"""Encodes and publishes annotated debug JPEG frames per (camera, useCase) when a viewer is watching."""

import logging
import threading
import time
from typing import Any, Callable

import cv2

from core.base_pipeline import BasePipeline

logger = logging.getLogger("DebugPublisher")

# Capped by the slot's own processing rate; ~3 ms and ~110 KB per 960 px JPEG on the dev laptop, so 15 fps costs
# ~4% of a core and ~14 Mbit/s per viewer (a troubleshooting view, not the everyday one)
DEBUG_MAX_FPS = 15

SlotKey = tuple[str, str]  # (camera_id, use_case)


class DebugPublisher(threading.Thread):
    """Background thread that publishes debug MJPEG frames for camera use-case slots with active viewers.

    Once a second, checks if `cam:{id}:debug:{useCase}` exists in Redis for each active `(camera_id, use_case)` slot
    and toggles `pipeline.debug_active` for draw-on-demand. For any watched slot, encodes `latest_frame()` at up to
    DEBUG_MAX_FPS (15) per second scaled to at most 960 px wide at JPEG quality 70, and publishes the bytes to
    `cam:{id}:debugframes:{useCase}`. If the key does not exist, no frames are encoded.
    """

    def __init__(
        self,
        redis_client: Any,
        pipelines: Callable[[], dict[SlotKey, BasePipeline]],
        clock: Callable[[], float] = time.monotonic,
    ):
        super().__init__(name="debug-publisher", daemon=True)
        self.redis = redis_client
        self.pipelines = pipelines
        self.clock = clock
        self._stop_event = threading.Event()
        self._watched: set[SlotKey] = set()
        self._last_check_time = -1.0
        self._last_encoded_frame_at: dict[SlotKey, float] = {}
        self._last_publish_time: dict[SlotKey, float] = {}
        self._last_error_log = 0.0

    def stop(self, timeout: float = 2.0) -> None:
        """Stops the thread and waits for it to exit."""
        self._stop_event.set()
        if self.is_alive():
            self.join(timeout)

    def run(self) -> None:
        while not self._stop_event.is_set():
            now = self.clock()

            # 1. Once a second, pipeline EXISTS cam:{id}:debug:{useCase} for every active slot
            if now - self._last_check_time >= 1.0:
                self._last_check_time = now
                try:
                    current_pipelines = self.pipelines()
                    if current_pipelines:
                        pipe = self.redis.pipeline()
                        slot_keys = list(current_pipelines.keys())
                        for cid, uc in slot_keys:
                            pipe.exists(f"cam:{cid}:debug:{uc}")
                        results = pipe.execute()
                        self._watched = {key for key, res in zip(slot_keys, results) if res}
                    else:
                        self._watched = set()

                    for key, pipe_obj in current_pipelines.items():
                        if hasattr(pipe_obj, "debug_active"):
                            pipe_obj.debug_active = key in self._watched

                    # Prune tracking dicts for detached slots
                    self._last_encoded_frame_at = {
                        k: v for k, v in self._last_encoded_frame_at.items() if k in current_pipelines
                    }
                    self._last_publish_time = {
                        k: v for k, v in self._last_publish_time.items() if k in current_pipelines
                    }
                except Exception as e:
                    now_mono = time.monotonic()
                    if now_mono - self._last_error_log >= 60.0:
                        self._last_error_log = now_mono
                        logger.warning("DebugPublisher key check failed: %s", e)

            # 2. For each watched slot, publish latest_frame() at most DEBUG_MAX_FPS per second when a new frame exists
            if self._watched:
                try:
                    current_pipelines = self.pipelines()
                except Exception:
                    current_pipelines = {}

                for key in list(self._watched):
                    cid, uc = key
                    pipe_obj = current_pipelines.get(key)
                    if pipe_obj is None:
                        continue

                    if now - self._last_publish_time.get(key, 0.0) < 1.0 / DEBUG_MAX_FPS:
                        continue

                    frame_at = getattr(pipe_obj, "last_annotated_at", None)
                    if frame_at is None:
                        frame_at = getattr(pipe_obj, "last_frame_at", 0.0)
                    if frame_at == self._last_encoded_frame_at.get(key) or frame_at == 0.0:
                        continue

                    frame = pipe_obj.latest_frame()
                    if frame is None:
                        continue

                    try:
                        h, w = frame.shape[:2]
                        if w > 960:
                            scale = 960.0 / w
                            target_w = 960
                            target_h = max(1, int(round(h * scale)))
                            encoded_frame = cv2.resize(
                                frame, (target_w, target_h), interpolation=cv2.INTER_AREA
                            )
                        else:
                            encoded_frame = frame

                        success, buf = cv2.imencode(
                            ".jpg", encoded_frame, [int(cv2.IMWRITE_JPEG_QUALITY), 70]
                        )
                        if success:
                            jpeg_bytes = buf.tobytes()
                            self.redis.publish(f"cam:{cid}:debugframes:{uc}", jpeg_bytes)
                            self._last_encoded_frame_at[key] = frame_at
                            self._last_publish_time[key] = now
                    except Exception as e:
                        now_mono = time.monotonic()
                        if now_mono - self._last_error_log >= 60.0:
                            self._last_error_log = now_mono
                            logger.warning("DebugPublisher frame publish failed for %s/%s: %s", cid, uc, e)

            self._stop_event.wait(0.02)
