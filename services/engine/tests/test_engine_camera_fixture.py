"""The EngineCamera the API sends, as one JSON fixture shared with the API's e2e test
(packages/contracts/fixtures/engine-camera-multi.json): if either side changes the shape, both tests fail."""

import json
from pathlib import Path

from core.camera_config import CameraConfig
from core.settings import parse_settings

FIXTURE = Path(__file__).resolve().parents[3] / "packages" / "contracts" / "fixtures" / "engine-camera-multi.json"


def test_engine_parses_the_shared_fixture():
    fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
    config = CameraConfig.from_api(fixture["engineCamera"])

    assert config.id == "cam_fixture_multi"
    assert config.name == "Fixture multi-usecase gate"
    assert config.source_url == "rtsp://fixture:fixturepw@10.1.2.3:554/sub"
    assert config.stream_fps == 6
    assert config.effective_stream_fps == 6
    assert config.nx_camera_id == "nx-fixture-multi"
    assert [u.use_case for u in config.use_cases] == ["cashier_presence", "vehicle_gate"]

    cashier, gate = config.use_cases
    assert (cashier.version, cashier.schema_version, cashier.target_fps) == (1, 1, 2)
    assert (cashier.model_path, cashier.imgsz) == ("yolo11s.onnx", 640)
    assert (gate.version, gate.schema_version, gate.target_fps) == (1, 1, 6)
    assert (gate.model_path, gate.imgsz) == ("yolo26s.onnx", (384, 640))

    # Every slot's API-filled settings parse strictly against its contract
    for uc in config.use_cases:
        parsed = parse_settings(uc.use_case, uc.settings, strict=True)
        assert parsed.model_name == uc.model_path


def test_the_fixture_is_one_camera_in_the_shape_the_api_takes():
    fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
    assert set(fixture) == {"camera", "engineCamera"}
    # a sub stream the engine is told to read, with a main stream behind it
    assert fixture["camera"]["inferenceStream"] == "SUB"
    assert fixture["camera"]["subStreamUrl"] == fixture["engineCamera"]["sourceUrl"]
    assert fixture["camera"]["mainStreamUrl"] != fixture["engineCamera"]["sourceUrl"]
    expected_stream_fps = max(
        fixture["camera"]["targetFps"],
        *(u["targetFps"] for u in fixture["camera"]["useCases"]),
    )
    assert fixture["engineCamera"]["streamFps"] == expected_stream_fps
