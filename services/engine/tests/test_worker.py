"""Camera workers: multi-usecase single-stream fan-out, per-slot FPS throttling, frame immutability, live slot
add/remove/reconfigure, model hot-swap off the frame loop, per-slot isolation, stop and stall."""

import logging

import numpy as np
import pytest
from conftest import (FakeClock, camera_threads, cfg, example_dict, opened_tables, people_in, sessions, table_dict,
                      uc_cfg, wait_until)
from core.camera_config import CameraConfig, UseCaseConfig
from usecases.cashier_presence.pipeline import CashierPresencePipeline
from usecases.restaurant_table.pipeline import TableOccupancyPipeline
from usecases.vehicle_gate.pipeline import VehicleGatePipeline

A, B, C = ("a.onnx", 1920), ("b.onnx", 1920), ("c.onnx", 1920)


def bad_settings() -> dict:
    d = table_dict("T1", "T2")
    d["tables"][0]["polygon"] = [[0, 0], [1, 0]]
    return d


def rejections(stream) -> list:
    return [m for m in stream.sent if m["message"] == "event" and m["type"] == "config_rejected"]


def running(w):
    return lambda: w.state == "running"


def slot(w, use_case="restaurant_table"):
    return w.slots[use_case]


def uc_entry(use_case="restaurant_table", **over) -> dict:
    u = {
        "useCase": use_case,
        "version": 3,
        "schemaVersion": 1,
        "targetFps": 5,
        "settings": {"model_name": "a.onnx"},
        "model": {"path": "a.onnx", "imgsz": [640, 640]},
    }
    u.update(over)
    return u


def entry(**over) -> dict:
    e = {
        "id": "cam1",
        "name": "Cam 1",
        "sourceUrl": "rtsp://u:p@h/s",
        "streamFps": 5,
        "nxCameraId": None,
        "useCases": [uc_entry()],
    }
    e.update(over)
    return e


def test_camera_config_from_api():
    c = CameraConfig.from_api(entry(
        streamFps=6,
        useCases=[
            uc_entry("cashier_presence", version=1, targetFps=2, model={"path": "b.onnx", "imgsz": 1280}),
            uc_entry("vehicle_gate", version=3, targetFps=6, model={"path": "a.onnx", "imgsz": [640, 480]}),
        ],
    ))
    assert (c.id, c.name, c.source_url, c.stream_fps, c.nx_camera_id) == ("cam1", "Cam 1", "rtsp://u:p@h/s", 6, None)
    assert [u.use_case for u in c.use_cases] == ["cashier_presence", "vehicle_gate"]
    assert c.use_cases[0] == UseCaseConfig(
        use_case="cashier_presence", version=1, schema_version=1, target_fps=2,
        settings={"model_name": "a.onnx"}, model_path="b.onnx", imgsz=1280,
    )
    assert c.use_cases[1].imgsz == (640, 480)
    assert c == CameraConfig.from_api(entry(
        streamFps=6,
        useCases=[
            uc_entry("cashier_presence", version=1, targetFps=2, model={"path": "b.onnx", "imgsz": 1280}),
            uc_entry("vehicle_gate", version=3, targetFps=6, model={"path": "a.onnx", "imgsz": [640, 480]}),
        ],
    ))  # compares by value
    assert CameraConfig.from_api(entry(useCases=[])).use_cases == ()


@pytest.mark.parametrize("over", [
    {"id": ""},
    {"sourceUrl": ""},
    {"streamFps": 0},
    {"streamFps": True},
    {"nxCameraId": 5},
    {"useCases": "not-a-list"},
    {"useCases": [uc_entry(version="3")]},
    {"useCases": [uc_entry(version=True)]},
    {"useCases": [uc_entry(version=0)]},
    {"useCases": [uc_entry(schemaVersion=0)]},
    {"useCases": [uc_entry(targetFps=0)]},
    {"useCases": [uc_entry(settings=[])]},
    {"useCases": [uc_entry(model={"path": "a.onnx", "imgsz": [640]})]},
    {"useCases": [uc_entry(model={"imgsz": 640})]},
    {"useCases": [uc_entry("vehicle_gate"), uc_entry("vehicle_gate")]},
])
def test_camera_config_from_api_rejects_malformed_entries(over):
    with pytest.raises(ValueError) as e:
        CameraConfig.from_api(entry(**over))
    assert "u:p" not in str(e.value)


def test_new_version_applies_between_frames_on_the_same_pipeline(make_worker, fake_yolo, stream):
    fake_yolo.boxes = people_in("T1", "T2")
    w = make_worker()
    w.start()
    assert wait_until(lambda: w.state == "running" and opened_tables(stream) == {"T1", "T2"})
    s = slot(w)
    pipeline = s.pipeline
    w.update(cfg(version=2, settings=table_dict("T1")))  # T2 is removed: its session closes at the change
    assert wait_until(lambda: s.applied_version == 2)
    assert s.pipeline is pipeline and pipeline.config_version == 2
    w.stop("engine_stop")  # closes T1 and flushes the metrics of the minute in progress

    subject = {m["sessionId"]: m["subjectId"] for m in sessions(stream, "interval_open")}
    assert [(subject[m["sessionId"]], m["endReason"], m["configVersion"]) for m in sessions(stream, "interval_close")] \
        == [("T2", "config_change", 2), ("T1", "engine_stop", 2)]
    versions = [m["configVersion"] for m in stream.sent if m["cameraId"] == "cam1"]
    first = versions.index(2)
    assert set(versions[:first]) == {1} and set(versions[first:]) == {2}


def test_source_change_restarts_stream_and_fps_change_updates_in_place(make_worker, streams, caplog):
    caplog.set_level(logging.DEBUG)
    w = make_worker()
    w.start()
    assert wait_until(running(w))
    pipeline = slot(w).pipeline
    w.update(cfg(source_url="rtsp://admin:s3cret@10.0.0.6/sub"))
    assert wait_until(lambda: streams.started() == 2 and streams.stopped() == 1)
    assert streams.made[0].stops == 1 and streams.made[1].source == "rtsp://admin:s3cret@10.0.0.6/sub"

    # Changing stream_fps updates the active stream in-place without reconnecting
    w.update(cfg(source_url="rtsp://admin:s3cret@10.0.0.6/sub", target_fps=10, stream_fps=10))
    assert wait_until(lambda: streams.made[1].target_fps == 10)
    assert streams.started() == 2 and streams.stopped() == 1
    assert streams.made[1].fps_updates == [10]

    last = w.last_frame_at
    assert wait_until(lambda: w.last_frame_at > last)
    assert slot(w).pipeline is pipeline and slot(w).applied_version == 1
    assert "s3cret" not in caplog.text


def test_name_change_is_assigned_between_frames_to_all_slots(make_worker, streams):
    w = make_worker(cfg(use_cases=[uc_cfg("restaurant_table"), uc_cfg("cashier_presence")]))
    w.start()
    assert wait_until(lambda: len(w.pipelines()) == 2 and w.state == "running")
    table_p, cashier_p = w.pipelines()["restaurant_table"], w.pipelines()["cashier_presence"]
    nx_id = "11111111-2222-3333-4444-555555555555"
    w.update(cfg(name="Front Booths", nx_camera_id=nx_id,
                 use_cases=[uc_cfg("restaurant_table"), uc_cfg("cashier_presence")]))
    assert wait_until(lambda: table_p.camera_name == "Front Booths" and cashier_p.camera_name == "Front Booths")
    assert table_p.nx_camera_id == nx_id and cashier_p.nx_camera_id == nx_id and streams.started() == 1


def test_multi_usecase_single_stream_fan_out_and_shared_model(make_worker, fake_yolo, fake_pool, streams, stream):
    fake_yolo.boxes = people_in("T1")
    w = make_worker(cfg(
        stream_fps=6,
        use_cases=[
            uc_cfg("vehicle_gate", target_fps=6, model_path="a.onnx", imgsz=1920),
            uc_cfg("cashier_presence", target_fps=6, model_path="a.onnx", imgsz=1920),
            uc_cfg("restaurant_table", target_fps=6, model_path="a.onnx", imgsz=1920),
        ],
    ))
    w.start()
    assert wait_until(lambda: (
        w.state == "running"
        and len(w.pipelines()) == 3
        and all(w.slots[uc].state == "running" for uc in ("vehicle_gate", "cashier_presence", "restaurant_table"))
        and opened_tables(stream) == {"T1"}
    ))
    # Only 1 stream decoded and 1 shared model loaded in ModelPool for all 3 slots
    assert streams.started() == 1 and streams.stopped() == 0
    assert fake_pool.loaded() == [A]
    assert all(p.live for p in w.pipelines().values())

    w.stop("engine_stop")
    assert fake_pool.loaded() == [] and streams.stopped() == 1


def test_per_usecase_fps_throttling_paces_slots_independently(make_worker, streams, monkeypatch):
    mono = FakeClock(100.0)
    counts = {"vehicle_gate": 0, "cashier_presence": 0}
    orig_gate = VehicleGatePipeline.process_frame
    orig_cashier = CashierPresencePipeline.process_frame

    def count_gate(self, frame, ts):
        counts["vehicle_gate"] += 1
        return orig_gate(self, frame, ts)

    def count_cashier(self, frame, ts):
        counts["cashier_presence"] += 1
        return orig_cashier(self, frame, ts)

    monkeypatch.setattr(VehicleGatePipeline, "process_frame", count_gate)
    monkeypatch.setattr(CashierPresencePipeline, "process_frame", count_cashier)

    # Manual frame-stepping stream so each frame arrives at an exact deterministic monotonic timestamp
    step_frames = []

    class SteppingStream:
        def __init__(self, source, camera_id, target_fps):
            self.target_fps = target_fps
            self.idx = -1
            self.stops = 0

        def set_target_fps(self, fps):
            self.target_fps = fps

        def start(self):
            pass

        def stop(self):
            self.stops += 1

        def get_frame(self):
            if self.idx < 0 or self.idx >= len(step_frames):
                return None, 0
            return step_frames[self.idx]

    made_streams = []

    def factory(source, camera_id, target_fps):
        s = SteppingStream(source, camera_id, target_fps)
        made_streams.append(s)
        return s

    w = make_worker(
        cfg(
            stream_fps=10,
            use_cases=[
                uc_cfg("vehicle_gate", target_fps=10),
                uc_cfg("cashier_presence", target_fps=2),
            ],
        ),
        monotonic=mono,
    )
    w._deps.stream_factory = factory
    w.start()
    assert wait_until(lambda: len(made_streams) == 1 and len(w.pipelines()) == 2)
    s = made_streams[0]

    # Step 10 frames over 1.0 s (every 0.1 s): vehicle_gate (10 FPS) runs 10x, cashier_presence (2 FPS) runs 2x
    frame = np.zeros((180, 320, 3), np.uint8)
    for i in range(10):
        mono.t = 100.0 + i * 0.1
        step_frames.append((frame, 1000 + i * 100))
        s.idx = i
        assert wait_until(lambda target=i + 1: counts["vehicle_gate"] == target)

    assert counts["vehicle_gate"] == 10
    assert counts["cashier_presence"] == 2  # at t=100.0 and t=100.5


def test_hot_add_and_hot_remove_preserve_stream_and_sibling_state(make_worker, fake_yolo, fake_pool, streams, stream):
    fake_yolo.boxes = people_in("T1", "T2")
    table_uc = uc_cfg("restaurant_table", target_fps=5, model_path="a.onnx", imgsz=1920)
    w = make_worker(cfg(stream_fps=5, use_cases=[table_uc]))
    w.start()
    assert wait_until(lambda: opened_tables(stream) == {"T1", "T2"})
    table_pipeline = w.pipelines()["restaurant_table"]

    # Hot-add vehicle_gate (10 FPS -> updates stream FPS in-place without reconnect)
    gate_uc = uc_cfg("vehicle_gate", target_fps=10, model_path="b.onnx", imgsz=1920)
    w.update(cfg(stream_fps=10, use_cases=[table_uc, gate_uc]))
    assert wait_until(lambda: "vehicle_gate" in w.pipelines() and w.slots["vehicle_gate"].state == "running")
    assert w.pipelines()["restaurant_table"] is table_pipeline
    assert streams.started() == 1 and streams.stopped() == 0
    assert streams.made[0].target_fps == 10
    assert sessions(stream, "interval_close") == []  # T1 & T2 sessions stayed open
    assert sorted(fake_pool.loaded()) == [A, B]

    # Hot-remove restaurant_table -> closes ONLY restaurant_table's intervals & releases ONLY A; gate stays running
    gate_pipeline = w.pipelines()["vehicle_gate"]
    w.update(cfg(stream_fps=10, use_cases=[gate_uc]))
    assert wait_until(lambda: "restaurant_table" not in w.slots and fake_pool.loaded() == [B])
    closes = sessions(stream, "interval_close")
    assert len(closes) == 2 and {(m["useCase"], m["endReason"]) for m in closes} == {("restaurant_table", "config_change")}
    assert w.pipelines() == {"vehicle_gate": gate_pipeline}
    assert streams.started() == 1 and streams.stopped() == 0

    w.stop("engine_stop")
    assert fake_pool.loaded() == []


def test_frame_immutability_isolates_mutating_slot_from_sibling(make_worker, monkeypatch):
    saw_clean_frame = []
    orig_cashier = CashierPresencePipeline.process_frame

    def mutating_gate(self, frame, ts):
        frame[0, 0] = 255  # must raise ValueError: assignment destination is read-only
        return frame

    def checking_cashier(self, frame, ts):
        assert not frame.flags.writeable
        assert int(frame[0, 0, 0]) == 0
        saw_clean_frame.append(ts)
        return orig_cashier(self, frame, ts)

    monkeypatch.setattr(VehicleGatePipeline, "process_frame", mutating_gate)
    monkeypatch.setattr(CashierPresencePipeline, "process_frame", checking_cashier)

    w = make_worker(cfg(use_cases=[uc_cfg("vehicle_gate"), uc_cfg("cashier_presence")]))
    w.start()
    assert wait_until(lambda: len(saw_clean_frame) >= 2 and w.slots["vehicle_gate"].state == "error")
    assert w.slots["cashier_presence"].state == "running"
    assert w.state == "running"


def test_invalid_version_on_one_slot_isolates_error_and_reports_once(make_worker, fake_pool, stream):
    table_v1 = uc_cfg("restaurant_table", version=1)
    cashier_v1 = uc_cfg("cashier_presence", version=1)
    w = make_worker(cfg(use_cases=[table_v1, cashier_v1]))
    w.start()
    assert wait_until(lambda: w.state == "running" and len(w.pipelines()) == 2)
    table_pipe = w.pipelines()["restaurant_table"]
    cashier_pipe = w.pipelines()["cashier_presence"]

    table_bad_v2 = uc_cfg("restaurant_table", version=2, settings=bad_settings())
    w.update(cfg(use_cases=[table_bad_v2, cashier_v1]))
    assert w.slots["restaurant_table"].config_error.startswith("v2 rejected: /tables/0/polygon")
    assert w.slots["restaurant_table"].applied_version == 1
    assert w.slots["cashier_presence"].config_error is None and w.slots["cashier_presence"].state == "running"
    assert w.pipelines()["restaurant_table"] is table_pipe and w.pipelines()["cashier_presence"] is cashier_pipe

    w.update(cfg(use_cases=[table_bad_v2, cashier_v1]))
    w.update(cfg(use_cases=[uc_cfg("restaurant_table", version=2, settings=bad_settings(), model_path="b.onnx"), cashier_v1]))
    [event] = rejections(stream)
    assert (event["cameraId"], event["useCase"], event["severity"]) == ("cam1", "system", "warning")
    assert event["data"]["version"] == 2
    assert event["data"]["reason"].startswith("[restaurant_table] /tables/0/polygon: ")
    assert fake_pool.loaded() == [A]
    last = w.last_frame_at
    assert wait_until(lambda: w.last_frame_at > last)  # both slots keep running v1


def test_reasons_are_at_most_500_characters(make_worker, stream):
    w = make_worker()
    w.start()
    assert wait_until(running(w))
    w.update(cfg(version=2, settings={**table_dict("T1"), "x" * 900: 1}))
    assert slot(w).config_error.startswith("v2 rejected: ") and len(slot(w).config_error) <= 500
    [event] = rejections(stream)  # RecordingStream validates maxLength 500
    assert 0 < len(event["data"]["reason"]) <= 500


def test_new_camera_with_invalid_settings_is_in_error_without_a_stream(make_worker, fake_pool, streams, stream):
    w = make_worker(cfg(settings=bad_settings()))
    w.start()
    assert wait_until(lambda: w.state == "error")
    assert slot(w).pipeline is None and slot(w).applied_version is None and streams.made == []
    assert slot(w).config_error.startswith("v1 rejected: /tables/0/polygon")
    assert len(rejections(stream)) == 1 and fake_pool.loaded() == []
    w.update(cfg(version=2))  # a valid version starts the camera
    assert wait_until(lambda: w.state == "running" and slot(w).applied_version == 2)
    assert slot(w).config_error is None and streams.started() == 1


def test_an_invalid_version_leaves_a_loading_camera_starting(make_worker, fake_yolo, stream):
    fake_yolo.load_gate.clear()
    w = make_worker()
    w.start()  # v1's model is loading
    w.update(cfg(version=2, settings=bad_settings()))
    assert w.state == "starting" and slot(w).config_error.startswith("v2 rejected: ")
    fake_yolo.load_gate.set()
    assert wait_until(lambda: w.state == "running" and slot(w).applied_version == 1)
    assert slot(w).config_error.startswith("v2 rejected: ") and len(rejections(stream)) == 1


def test_model_change_swaps_after_loading_and_releases_the_old_model(make_worker, fake_yolo, fake_pool, monkeypatch):
    w = make_worker()
    w.start()
    assert wait_until(running(w))
    assert fake_pool.loaded() == [A]
    pipeline, old_model = slot(w).pipeline, slot(w).pipeline.model
    loaded_at_release = []
    release = fake_pool.release

    def recording_release(detector):
        loaded_at_release.append(sorted(fake_pool.loaded()))
        release(detector)

    monkeypatch.setattr(fake_pool, "release", recording_release)
    fake_yolo.load_gate.clear()
    w.update(cfg(version=2, model_path="b.onnx"))
    assert fake_yolo.loads == 1 and slot(w).applied_version == 1  # update() returned without waiting for the load
    fake_yolo.load_gate.set()
    assert wait_until(lambda: slot(w).applied_version == 2 and fake_pool.loaded() == [B])
    assert loaded_at_release == [[A, B]]  # A was released once B had loaded and taken its place
    assert slot(w).pipeline is pipeline and slot(w).pipeline.model is not old_model


def test_superseded_model_load_is_discarded(make_worker, fake_yolo, fake_pool, monkeypatch):
    w = make_worker()
    w.start()
    assert wait_until(running(w))
    applied = []
    apply_config = slot(w).pipeline.apply_config

    def recording_apply(settings, version):
        applied.append(version)
        apply_config(settings, version)

    slot(w).pipeline.apply_config = recording_apply
    released = []
    release = fake_pool.release

    def recording_release(detector):
        release(detector)
        released.append(detector)

    monkeypatch.setattr(fake_pool, "release", recording_release)
    fake_yolo.load_gate.clear()
    w.update(cfg(version=2, model_path="b.onnx"))
    assert wait_until(lambda: fake_yolo.load_started == 2)  # B is loading (A was the first)
    w.update(cfg(version=3, model_path="c.onnx"))
    assert wait_until(lambda: fake_yolo.load_started == 3)  # and so is C
    assert slot(w).applied_version == 1
    fake_yolo.load_gate.set()
    assert wait_until(lambda: slot(w).applied_version == 3 and len(released) == 2)  # A after the swap, and B unused
    assert fake_yolo.loads == 3 and fake_pool.loaded() == [C] and applied == [3]  # B loaded, never ran, released


def test_model_load_error_keeps_the_running_model(make_worker, fake_yolo, fake_pool, stream):
    w = make_worker()
    w.start()
    assert wait_until(running(w))
    w.update(cfg(version=2, model_path="missing.onnx"))
    assert wait_until(lambda: len(rejections(stream)) == 1)
    assert slot(w).config_error.startswith("v2 rejected: /model_name: ")
    assert rejections(stream)[0]["data"]["version"] == 2
    assert slot(w).applied_version == 1 and w.state == "running" and fake_pool.loaded() == [A]
    calls = len(fake_yolo.batches)
    assert wait_until(lambda: len(fake_yolo.batches) > calls + 2)  # still running frames on A


def test_stop_closes_intervals_with_the_reason(make_worker, fake_yolo, fake_pool, streams, stream):
    fake_yolo.boxes = people_in("T1", "T2")
    w = make_worker()
    w.start()
    assert wait_until(lambda: opened_tables(stream) == {"T1", "T2"})
    w.stop("engine_stop")
    closes = sessions(stream, "interval_close")
    assert len(closes) == 2 and {m["endReason"] for m in closes} == {"engine_stop"}
    assert w.state == "stopped" and streams.stopped() == 1 and fake_pool.loaded() == []
    assert camera_threads() == []


def test_stop_during_a_model_load_releases_the_late_detector(make_worker, fake_yolo, fake_pool):
    w = make_worker()
    w.start()
    assert wait_until(running(w))
    fake_yolo.load_gate.clear()
    w.update(cfg(version=2, model_path="b.onnx"))
    assert wait_until(lambda: fake_yolo.load_started == 2)  # B is loading
    w.stop("engine_stop")  # returns at once: it doesn't wait for the loader
    assert camera_threads() == ["cam-cam1-load"]
    assert w.state == "stopped" and slot(w).applied_version == 1 and fake_pool.loaded() == []
    fake_yolo.load_gate.set()
    assert wait_until(lambda: camera_threads() == [])  # the loader got B, found the worker stopped, released B
    assert fake_yolo.loads == 2 and fake_pool.loaded() == []


def test_empty_use_cases_stops_stream_and_releases_detectors(make_worker, fake_pool, streams):
    w = make_worker()
    w.start()
    assert wait_until(running(w))
    w.update(cfg(use_cases=()))
    assert wait_until(lambda: streams.stopped() == 1 and fake_pool.loaded() == [] and w.slots == {})


def test_stalled_only_when_frames_arrive_but_none_is_processed(make_worker, streams, monkeypatch):
    clock = FakeClock()
    t0 = clock.t
    streams.clock = clock
    streams.silent = {"dead"}
    process_frame = TableOccupancyPipeline.process_frame

    def raising_for_bad(self, frame, timestamp_ms):
        if self.camera_id == "bad":
            raise RuntimeError("boom")
        return process_frame(self, frame, timestamp_ms)

    monkeypatch.setattr(TableOccupancyPipeline, "process_frame", raising_for_bad)
    ok, bad, dead = (make_worker(cfg(id=i), clock=clock) for i in ("ok", "bad", "dead"))
    for w in (ok, bad, dead):
        w.start()
    assert wait_until(lambda: len(streams.made) == 3 and all(s.reads for s in streams.made))
    assert wait_until(lambda: ok.last_frame_at == t0)
    assert not any(w.stalled(t0 + 29) for w in (ok, bad, dead))  # started less than 30 s ago

    clock.t = t0 + 31
    assert wait_until(lambda: bad.stalled(t0 + 31))  # frames arrive, none is processed
    assert wait_until(lambda: ok.last_frame_at == t0 + 31)
    assert not ok.stalled(t0 + 31)  # frames are processed
    assert not dead.stalled(t0 + 31)  # no frame ever arrived
    assert (ok.state, bad.state, dead.state) == ("running", "error", "starting")


def test_the_stall_check_counts_from_the_stream_start_and_started_at_stays_the_worker_start(
        make_worker, fake_yolo, streams, monkeypatch):
    clock = FakeClock()
    t0 = clock.t
    streams.clock = clock

    def raising(self, frame, timestamp_ms):
        raise RuntimeError("boom")

    monkeypatch.setattr(TableOccupancyPipeline, "process_frame", raising)
    fake_yolo.load_gate.clear()
    w = make_worker(clock=clock)
    w.start()
    assert wait_until(lambda: fake_yolo.load_started == 1)
    clock.t = t0 + 100  # a slow first model load
    fake_yolo.load_gate.set()
    assert wait_until(lambda: len(streams.made) == 1 and streams.made[0].reads > 0)
    assert (w.started_at, w.stream_started_at) == (t0, t0 + 100)  # the status expiry anchor stays the worker start
    assert not w.stalled(t0 + 120)  # the worker started 120 s ago, its stream only 20 s ago
    clock.t = t0 + 131
    assert wait_until(lambda: w.stalled(t0 + 131))


def test_a_stream_back_after_a_long_outage_is_not_a_stall(make_worker, fake_yolo, streams):
    clock = FakeClock()
    t0 = clock.t
    streams.clock = clock
    streams.silent_sources = {"missing.mp4"}
    w = make_worker(clock=clock)
    w.start()
    assert wait_until(lambda: w.last_frame_at == t0)
    w.update(cfg(source_url="missing.mp4"))  # a source that never delivers: nothing is processed meanwhile
    assert wait_until(lambda: len(streams.made) == 2 and streams.made[1].reads > 0)
    clock.t = t0 + 100
    calls = len(fake_yolo.batches)
    fake_yolo.gate.clear()  # the first frame of the next stream stays in the model
    w.update(cfg(source_url="rtsp://10.0.0.6/back"))
    assert wait_until(lambda: len(fake_yolo.batches) > calls)  # the new stream delivers; its frame is in the model
    clock.t = t0 + 101
    assert not w.stalled(t0 + 101)  # the last processed frame is 101 s old, but this stream delivers since t0 + 100
    clock.t = t0 + 130
    assert not w.stalled(t0 + 130)
    clock.t = t0 + 131
    assert wait_until(lambda: w.stalled(t0 + 131))  # the new stream delivers and nothing was processed for 31 s
    fake_yolo.gate.set()
    clock.t = t0 + 132
    assert wait_until(lambda: w.last_frame_at == t0 + 132)
    assert not w.stalled(t0 + 132)


def test_a_pipeline_failing_on_every_frame_of_a_slow_stream_is_a_stall(make_worker, streams, monkeypatch):
    clock = FakeClock()
    t0 = clock.t
    streams.clock = clock
    streams.period = 1.5  # a new frame every 1.5 s: after each error the worker finds no new frame for a while
    failures = []

    def raising(self, frame, timestamp_ms):
        failures.append(timestamp_ms)
        raise RuntimeError("boom")

    monkeypatch.setattr(TableOccupancyPipeline, "process_frame", raising)
    w = make_worker(clock=clock)
    w.start()
    assert wait_until(lambda: len(failures) == 1)
    assert wait_until(lambda: streams.made[0].reads > 3)  # the worker polls the stream between two frames
    clock.t = t0 + 31
    assert wait_until(lambda: w.stalled(t0 + 31), timeout=5.0)  # waiting between failing frames is no rest


def test_a_reconnect_within_the_same_stream_is_not_a_stall(make_worker, fake_yolo, streams):
    clock = FakeClock()
    t0 = clock.t
    streams.clock = clock
    w = make_worker(clock=clock)
    w.start()
    assert wait_until(lambda: w.last_frame_at == t0)
    stream = streams.made[0]
    stream.deliver = False  # the camera drops off; the stream reconnects by itself
    reads = stream.reads
    assert wait_until(lambda: stream.reads > reads + 3)
    clock.t = t0 + 100
    reads = stream.reads
    assert wait_until(lambda: stream.reads > reads + 3)  # the worker kept polling the silent stream
    calls = len(fake_yolo.batches)
    fake_yolo.gate.clear()
    stream.deliver = True
    assert wait_until(lambda: len(fake_yolo.batches) > calls)
    clock.t = t0 + 101
    assert not w.stalled(t0 + 101)  # the worker waited for frames until t0 + 100: it is not behind
    clock.t = t0 + 131
    assert wait_until(lambda: w.stalled(t0 + 131))  # but its frames are processed no longer


def test_a_model_that_failed_to_load_is_retried_when_its_config_comes_again(make_worker, fake_yolo, streams, stream):
    fake_yolo.unavailable = {"late.onnx"}
    w = make_worker(cfg(model_path="late.onnx"))
    w.start()
    assert wait_until(lambda: w.state == "error")
    assert slot(w).config_error.startswith("v1 rejected: /model_name: could not load model late.onnx")
    w.update(cfg(model_path="late.onnx"))  # the periodic resync brings the same config: the file is still missing
    assert wait_until(lambda: fake_yolo.load_started == 2 and camera_threads() == ["cam-cam1"])
    assert w.state == "error" and slot(w).config_error.startswith("v1 rejected: ")
    fake_yolo.unavailable = set()  # the file is there now
    w.update(cfg(model_path="late.onnx"))
    assert wait_until(lambda: w.state == "running" and slot(w).applied_version == 1)
    assert slot(w).config_error is None and streams.started() == 1
    assert len(rejections(stream)) == 1  # one config_rejected event for the version, however often it is retried


def test_a_running_camera_retries_a_new_model_that_failed_to_load(make_worker, fake_yolo, fake_pool, stream):
    fake_yolo.unavailable = {"late.onnx"}
    w = make_worker()
    w.start()
    assert wait_until(running(w))
    w.update(cfg(version=2, model_path="late.onnx"))
    assert wait_until(lambda: len(rejections(stream)) == 1)
    assert slot(w).applied_version == 1 and slot(w).config_error.startswith("v2 rejected: /model_name: ")
    fake_yolo.unavailable = set()
    w.update(cfg(version=2, model_path="late.onnx"))  # the resync
    assert wait_until(lambda: slot(w).applied_version == 2)
    assert slot(w).config_error is None and len(rejections(stream)) == 1 and fake_pool.loaded() == [("late.onnx", 1920)]


def test_a_stream_that_cannot_be_started_is_retried(make_worker, streams, monkeypatch):
    monkeypatch.setattr("core.worker.STREAM_RETRY_MIN_S", 0.05, raising=False)
    streams.fail_starts = 2
    w = make_worker()
    w.start()
    assert wait_until(running(w))  # the third attempt worked
    assert len(streams.made) == 1
    streams.fail_starts = 1
    w.update(cfg(source_url="rtsp://10.0.0.6/sub"))  # a swap whose first attempt fails
    assert wait_until(lambda: len(streams.made) == 2 and streams.made[0].stops == 1)
    assert streams.made[1].source == "rtsp://10.0.0.6/sub"
