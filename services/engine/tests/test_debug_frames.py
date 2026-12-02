import time

import cv2
import numpy as np

from core.debug_frames import DebugPublisher


class FakePipeline:
    def __init__(self, frame, last_annotated_at=1.0):
        self._frame = frame
        self.last_annotated_at = last_annotated_at
        self.last_frame_at = last_annotated_at
        self.debug_active = False

    def latest_frame(self):
        return self._frame


class FakePipelineExecutor:
    def __init__(self, keys):
        self.keys = keys
        self.commands = []

    def exists(self, key):
        self.commands.append(("exists", key))

    def execute(self):
        results = [1 if k in self.keys else 0 for _, k in self.commands]
        self.commands.clear()
        return results


class FakeRedisForDebug:
    def __init__(self):
        self.keys = set()
        self.published = []

    def pipeline(self):
        return FakePipelineExecutor(self.keys)

    def publish(self, channel: str, message: bytes):
        self.published.append((channel, message))
        return 1


class ControlledClock:
    def __init__(self, start=0.0):
        self.t = start

    def __call__(self):
        return self.t

    def advance(self, dt):
        self.t += dt


def test_debug_publisher_encodes_only_watched_camera_usecase_and_toggles_debug_active():
    fake_redis = FakeRedisForDebug()
    clock = ControlledClock(0.0)

    # Two use cases on the same camera
    frame_gate = np.zeros((1080, 1920, 3), dtype=np.uint8)
    frame_cashier = np.full((720, 1280, 3), 50, dtype=np.uint8)
    gate_pipe = FakePipeline(frame_gate, last_annotated_at=1.0)
    cashier_pipe = FakePipeline(frame_cashier, last_annotated_at=1.0)
    pipelines_map = {
        ("cam_gate", "vehicle_gate"): gate_pipe,
        ("cam_gate", "cashier_presence"): cashier_pipe,
    }

    publisher = DebugPublisher(
        redis_client=fake_redis,
        pipelines=lambda: pipelines_map,
        clock=clock,
    )

    clock.advance(1.5)
    publisher.start()
    try:
        # 1. No debug keys: nothing published, both pipelines have debug_active == False
        time.sleep(0.05)
        assert len(fake_redis.published) == 0
        assert gate_pipe.debug_active is False and cashier_pipe.debug_active is False

        # 2. Only vehicle_gate watched: cam:cam_gate:debug:vehicle_gate
        fake_redis.keys.add("cam:cam_gate:debug:vehicle_gate")
        clock.advance(1.5)

        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and len(fake_redis.published) == 0:
            time.sleep(0.02)

        assert len(fake_redis.published) >= 1
        channel, jpeg_bytes = fake_redis.published[0]
        assert channel == "cam:cam_gate:debugframes:vehicle_gate"
        assert all(ch == "cam:cam_gate:debugframes:vehicle_gate" for ch, _ in fake_redis.published)
        assert gate_pipe.debug_active is True and cashier_pipe.debug_active is False
        assert jpeg_bytes.startswith(b"\xff\xd8")

        # Verify resized width <= 960
        decoded = cv2.imdecode(np.frombuffer(jpeg_bytes, np.uint8), cv2.IMREAD_COLOR)
        assert decoded is not None
        h, w = decoded.shape[:2]
        assert (w, h) == (960, 540)

        # 3. Key deleted -> debug_active resets to False and stops publishing
        fake_redis.keys.remove("cam:cam_gate:debug:vehicle_gate")
        clock.advance(1.5)
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and gate_pipe.debug_active:
            time.sleep(0.02)
        assert gate_pipe.debug_active is False
        count_after_removed = len(fake_redis.published)

        gate_pipe.last_annotated_at += 1.0
        clock.advance(0.5)
        time.sleep(0.05)
        assert len(fake_redis.published) == count_after_removed
    finally:
        publisher.stop()
