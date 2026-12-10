"""Inference schedule parsing, timezone/overnight evaluation, CameraWorker scheduled_off lifecycle, and StatusPublisher TTL."""

from datetime import datetime, timezone
import json
from types import SimpleNamespace

import pytest
from conftest import FakeClock, example_dict, people_in, sessions, table_dict, uc_cfg, wait_until
from core import worker as worker_module
from core.camera_config import CameraConfig
from core.schedule import is_schedule_active, parse_schedule
from core.status import STATUS_TTL_S, StatusPublisher
from test_status import FakeRedis, fake_slot


def _utc_ts(year: int, month: int, day: int, hour: int, minute: int) -> float:
    return datetime(year, month, day, hour, minute, tzinfo=timezone.utc).timestamp()


def test_parse_schedule_valid_and_invalid():
    assert parse_schedule(None) is None
    sched = parse_schedule({
        "enabled": True,
        "days": [1, 3, 5],
        "windows": [{"start": "08:00", "end": "22:00"}, {"start": "23:00", "end": "02:00"}],
    })
    assert sched is not None
    assert sched.enabled is True
    assert sched.days == frozenset({1, 3, 5})
    assert len(sched.windows) == 2

    for bad in [
        "bad",
        {"enabled": "yes", "days": [1], "windows": [{"start": "08:00", "end": "09:00"}]},
        {"enabled": True, "days": [], "windows": [{"start": "08:00", "end": "09:00"}]},
        {"enabled": True, "days": [0], "windows": [{"start": "08:00", "end": "09:00"}]},
        {"enabled": True, "days": [8], "windows": [{"start": "08:00", "end": "09:00"}]},
        {"enabled": True, "days": [1, 1], "windows": [{"start": "08:00", "end": "09:00"}]},
        {"enabled": True, "days": [1], "windows": []},
        {"enabled": True, "days": [1], "windows": [{"start": "08:00", "end": "08:00"}]},
        {"enabled": True, "days": [1], "windows": [{"start": "24:00", "end": "09:00"}]},
        {"enabled": True, "days": [1], "windows": [{"start": "08:00", "end": "09:00"}] * 5},
    ]:
        with pytest.raises(ValueError):
            parse_schedule(bad)


def test_is_schedule_active_daytime_and_timezone():
    # 2026-12-07 is a Monday (ISO weekday 1)
    sched = parse_schedule({
        "enabled": True,
        "days": [1, 2, 3, 4, 5],
        "windows": [{"start": "08:00", "end": "22:00"}],
    })
    # Asia/Jakarta = UTC+7: 01:00 UTC = 08:00 WIB (inclusive start)
    assert is_schedule_active(sched, _utc_ts(2026, 12, 7, 1, 0), "Asia/Jakarta") is True
    # 00:59 UTC = 07:59 WIB (before start)
    assert is_schedule_active(sched, _utc_ts(2026, 12, 7, 0, 59), "Asia/Jakarta") is False
    # 15:00 UTC = 22:00 WIB (exclusive end)
    assert is_schedule_active(sched, _utc_ts(2026, 12, 7, 15, 0), "Asia/Jakarta") is False
    # Saturday 2026-12-12 05:00 UTC = 12:00 WIB (day 6 not in days)
    assert is_schedule_active(sched, _utc_ts(2026, 12, 12, 5, 0), "Asia/Jakarta") is False

    # Disabled schedule -> 24/7 active
    disabled = parse_schedule({
        "enabled": False,
        "days": [1],
        "windows": [{"start": "08:00", "end": "09:00"}],
    })
    assert is_schedule_active(disabled, _utc_ts(2026, 12, 12, 5, 0), "Asia/Jakarta") is True
    assert is_schedule_active(None, _utc_ts(2026, 12, 12, 5, 0), "Asia/Jakarta") is True


def test_is_schedule_active_overnight_window():
    # Mon-Fri 22:00 -> 06:00 in UTC
    sched = parse_schedule({
        "enabled": True,
        "days": [1, 2, 3, 4, 5],
        "windows": [{"start": "22:00", "end": "06:00"}],
    })
    # Monday 2026-12-07 02:00 UTC: Sunday (7) is NOT in days -> inactive
    assert is_schedule_active(sched, _utc_ts(2026, 12, 7, 2, 0), "UTC") is False
    # Monday 2026-12-07 22:00 UTC -> active
    assert is_schedule_active(sched, _utc_ts(2026, 12, 7, 22, 0), "UTC") is True
    # Friday 2026-12-11 23:30 UTC -> active
    assert is_schedule_active(sched, _utc_ts(2026, 12, 11, 23, 30), "UTC") is True
    # Saturday 2026-12-12 02:00 UTC: continuation of Friday shift -> active
    assert is_schedule_active(sched, _utc_ts(2026, 12, 12, 2, 0), "UTC") is True
    # Saturday 2026-12-12 06:00 UTC: exclusive end -> inactive
    assert is_schedule_active(sched, _utc_ts(2026, 12, 12, 6, 0), "UTC") is False
    # Saturday 2026-12-12 23:00 UTC: Saturday not in days -> inactive
    assert is_schedule_active(sched, _utc_ts(2026, 12, 12, 23, 0), "UTC") is False
    # Sunday 2026-12-13 02:00 UTC: Saturday not in days -> inactive
    assert is_schedule_active(sched, _utc_ts(2026, 12, 13, 2, 0), "UTC") is False


def test_worker_starts_scheduled_off_without_loading_model_or_stream(
    make_worker, fake_pool, streams, monkeypatch
):
    monkeypatch.setattr(worker_module, "SCHEDULE_CHECK_S", 0.05)
    monkeypatch.setattr(worker_module, "IDLE_WAIT_S", 0.05)
    # Monday 02:00 UTC, schedule 08:00-22:00 UTC -> outside schedule
    clock = FakeClock(_utc_ts(2026, 12, 7, 2, 0))
    streams.clock = clock
    sched = parse_schedule({"enabled": True, "days": [1, 2, 3, 4, 5], "windows": [{"start": "08:00", "end": "22:00"}]})
    cam = CameraConfig(
        id="cam1",
        name="Cam 1",
        source_url="rtsp://x",
        stream_fps=5,
        nx_camera_id=None,
        use_cases=(uc_cfg("restaurant_table", settings=table_dict("T1"), schedule=sched),),
        time_zone="UTC",
    )
    w = make_worker(cam, clock=clock)
    w.start()
    assert w.state == "scheduled_off"
    assert w.slots["restaurant_table"].state == "scheduled_off"
    assert fake_pool.loaded() == []
    assert streams.made == []
    assert w.stalled(clock() + 120) is False

    # Advance clock into active window -> acquires detector, starts stream, reaches running
    clock.t += 6 * 3600 + 60  # 08:01 UTC
    assert wait_until(lambda: w.state == "running")
    assert len(streams.made) == 1
    assert ("a.onnx", 1920) in fake_pool.loaded()


def test_worker_partial_and_full_scheduled_off_releases_detector_closes_interval_and_pauses_stream(
    make_worker, fake_pool, fake_yolo, streams, stream, monkeypatch
):
    monkeypatch.setattr(worker_module, "SCHEDULE_CHECK_S", 0.05)
    monkeypatch.setattr(worker_module, "IDLE_WAIT_S", 0.05)
    # Monday 10:00 UTC
    clock = FakeClock(_utc_ts(2026, 12, 7, 10, 0))
    streams.clock = clock
    fake_yolo.boxes = people_in("T1")
    sched_short = parse_schedule({"enabled": True, "days": [1], "windows": [{"start": "08:00", "end": "11:00"}]})
    sched_long = parse_schedule({"enabled": True, "days": [1], "windows": [{"start": "08:00", "end": "12:00"}]})

    uc_table = uc_cfg("restaurant_table", settings=table_dict("T1"), model_path="a.onnx", schedule=sched_short)
    uc_cashier = uc_cfg(
        "cashier_presence", settings=example_dict("cashier_presence"), model_path="b.onnx", schedule=sched_long
    )
    cam = CameraConfig(
        id="cam1",
        name="Cam 1",
        source_url="rtsp://x",
        stream_fps=5,
        nx_camera_id=None,
        use_cases=(uc_table, uc_cashier),
        time_zone="UTC",
    )
    w = make_worker(cam, clock=clock)
    w.start()
    assert wait_until(lambda: w.state == "running" and all(s.state == "running" for s in w.slots.values()))
    assert wait_until(lambda: len(sessions(stream, "interval_open")) >= 1)
    assert len(streams.made) == 1
    first_stream = streams.made[0]
    assert ("a.onnx", 1920) in fake_pool.loaded()
    assert ("b.onnx", 1920) in fake_pool.loaded()

    # Advance to 11:05 UTC: restaurant_table goes scheduled_off, closes open interval, releases detector;
    # cashier_presence keeps running & stream stays open
    clock.t += 65 * 60
    assert wait_until(lambda: w.slots["restaurant_table"].state == "scheduled_off")
    assert wait_until(lambda: ("a.onnx", 1920) not in fake_pool.loaded())
    assert w.slots["cashier_presence"].state == "running"
    assert w.state == "running"
    assert ("b.onnx", 1920) in fake_pool.loaded()
    assert first_stream.stops == 0
    closed = sessions(stream, "interval_close")
    assert len(closed) >= 1 and closed[-1]["endReason"] == "scheduled_off"

    # Advance to 12:05 UTC: both slots scheduled_off -> stream stops, all detectors released
    clock.t += 60 * 60
    assert wait_until(lambda: w.state == "scheduled_off")
    assert wait_until(lambda: fake_pool.loaded() == [] and first_stream.stops == 1)
    assert w.slots["cashier_presence"].state == "scheduled_off"
    assert w.stalled(clock() + 300) is False


def test_status_publisher_keeps_scheduled_off_key_alive():
    r = FakeRedis()
    now = 1_000_000.0
    w = SimpleNamespace(
        id="cam1",
        state="scheduled_off",
        fps=0.0,
        restarts=0,
        started_at=now - 3600,
        last_frame_at=now - 3600,  # far older than STATUS_TTL_S
        latest_raw=None,
        slots={"restaurant_table": fake_slot(state="scheduled_off", fps=0.0, live=False)},
    )
    pub = StatusPublisher(r, lambda: [w], engine_group="default", boot_id="boot1", clock=lambda: now)
    pub.publish_status(now)

    assert len(r.statuses) == 1
    cam_id, fields = r.statuses[0]
    assert cam_id == "cam1"
    assert fields["state"] == "scheduled_off"
    assert fields["fps"] == "0.0"
    assert json.loads(fields["useCases"])["restaurant_table"]["state"] == "scheduled_off"
    assert STATUS_TTL_S > 0
