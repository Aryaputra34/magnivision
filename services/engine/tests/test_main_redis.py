import json
import os
import threading
import time
import uuid

import cv2
import numpy as np
import pytest
import redis
from core.env import load_env
from main import run
from test_api_client import FakeApi, entry, uc_entry

from conftest import FakeYOLO, example_dict

pytestmark = pytest.mark.skipif(not os.environ.get("REDIS_URL"), reason="needs REDIS_URL")

TOKEN = "t" * 40


def poll(cond, timeout):
    """The value `cond` returns once it is truthy, else None after `timeout` seconds."""
    deadline = time.monotonic() + timeout
    while True:
        value = cond()
        if value:
            return value
        if time.monotonic() >= deadline:
            return None
        time.sleep(0.05)


def _write_test_video(path) -> str:
    """Writes a tiny MJPG AVI so the test does not depend on Git LFS weights/sample videos in CI."""
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"MJPG"), 10.0, (160, 90))
    assert writer.isOpened(), f"could not create test video at {path}"
    frame = np.zeros((90, 160, 3), dtype=np.uint8)
    for i in range(10):
        frame[:, :, 0] = i * 20
        writer.write(frame)
    writer.release()
    return str(path)


def test_one_file_camera_runs_multi_usecase_and_reports_versions(tmp_path, fake_yolo):
    camera_id = f"cam_main_test_{uuid.uuid4().hex[:6]}"
    (tmp_path / "x.onnx").write_bytes(b"")
    video_path = _write_test_video(tmp_path / "test.avi")
    gate_settings = example_dict("vehicle_gate")
    gate_settings["anpr"] = {**gate_settings.get("anpr", {}), "enabled": False}
    cashier_settings = example_dict("cashier_presence")

    def camera(gate_version):
        return entry(
            camera_id,
            sourceUrl=video_path,
            streamFps=4,
            useCases=[
                uc_entry("vehicle_gate", version=gate_version, targetFps=4, settings=gate_settings,
                         model={"path": "x.onnx", "imgsz": 640}),
                uc_entry("cashier_presence", version=1, targetFps=2, settings=cashier_settings,
                         model={"path": "x.onnx", "imgsz": 640}),
            ],
        )

    api = FakeApi()
    api.serve([camera(1)])
    env = load_env({
        "REDIS_URL": os.environ["REDIS_URL"], "API_URL": api.url, "ENGINE_TOKEN": TOKEN,
        "ENGINE_GROUP": "main-test", "ZOO_MODELS_DIR": str(tmp_path), "SNAPSHOT_DIR": str(tmp_path / "snaps"),
    })
    r = redis.Redis.from_url(os.environ["REDIS_URL"])
    stop = threading.Event()
    thread = threading.Thread(target=run, args=(env, stop), kwargs={"loader": FakeYOLO}, name="engine-run")
    key = f"cam:{camera_id}:status"

    def slots_from_redis():
        raw = r.hget(key, "useCases")
        return json.loads(raw) if raw else {}

    try:
        thread.start()
        status = poll(
            lambda: (
                r.hget(key, "state") == b"running"
                and slots_from_redis().get("vehicle_gate", {}).get("appliedVersion") == 1
                and slots_from_redis().get("cashier_presence", {}).get("appliedVersion") == 1
            ),
            10,
        )
        assert status, f"no running status for version 1: {r.hgetall(key)}"
        assert r.hget(key, "engineGroup") == b"main-test"
        assert poll(lambda: r.exists(f"cam:{camera_id}:frame"), 10)

        api.serve([camera(2)])
        r.publish("cfg:changed", f'{{"cameraId": "{camera_id}", "useCase": "vehicle_gate", "version": 2}}')
        assert poll(lambda: slots_from_redis().get("vehicle_gate", {}).get("appliedVersion") == 2, 2), \
            f"version 2 not applied: {r.hgetall(key)}"
        assert slots_from_redis().get("cashier_presence", {}).get("appliedVersion") == 1
        assert all(h["Authorization"] == f"Bearer {TOKEN}" for _, _, h, _ in api.requests)
    finally:
        stop.set()
        thread.join(15)
        api.close()
        r.delete(key, f"cam:{camera_id}:frame")
        r.close()
    assert not thread.is_alive(), "run() did not return within 15 s of the stop"
    assert [t.name for t in threading.enumerate() if t.name.startswith(("cam-", "status-", "config-"))] == []
