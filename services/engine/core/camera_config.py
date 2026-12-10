"""A camera's config as the engine runs it: one entry of the API's `GET /internal/engine/cameras` snapshot.

`source_url` holds credentials: log it only through `core.stream_manager.mask_url`, and never put it in an error.
"""

from dataclasses import dataclass
from typing import Any

from core.schedule import InferenceSchedule, parse_schedule


class ApiError(Exception):
    """The API could not give an answer (network, 4xx/5xx, bad body)."""


class CameraList(list):
    """The cameras of one snapshot that parsed. `skipped_ids`: the ids of entries that did not; the supervisor leaves
    those cameras as they are (as an invalid version keeps the previous one)."""

    def __init__(self, cameras=(), skipped_ids=()):
        super().__init__(cameras)
        self.skipped_ids = frozenset(skipped_ids)


@dataclass(frozen=True)
class UseCaseConfig:
    use_case: str
    version: int
    schema_version: int
    target_fps: int
    settings: dict  # API-filled (every default present); parsed strictly by the worker
    model_path: str  # relative to the models directory
    imgsz: int | tuple[int, int]  # a JSON list becomes a tuple, so configs compare by value and pool keys hash
    schedule: InferenceSchedule | None = None

    @classmethod
    def from_api(cls, entry: Any, *, index: int | None = None) -> "UseCaseConfig":
        """One EngineCameraUseCase entry. ValueError, naming the field but never its value, when malformed."""
        prefix = f"useCases[{index}]." if index is not None else ""
        if not isinstance(entry, dict):
            where = f"useCases[{index}]" if index is not None else "a use case entry"
            raise ValueError(f"'{where}' must be an object" if index is not None else f"{where} must be an object")
        model = entry.get("model")
        if not isinstance(model, dict):
            raise ValueError(f"'{prefix}model' must be an object")
        settings = entry.get("settings")
        if not isinstance(settings, dict):
            raise ValueError(f"'{prefix}settings' must be an object")
        schedule = parse_schedule(entry.get("schedule"), where=f"{prefix}schedule")
        return cls(
            use_case=_text(entry, "useCase", where=f"{prefix}useCase"),
            version=_positive_int(entry.get("version"), f"{prefix}version"),
            schema_version=_positive_int(entry.get("schemaVersion"), f"{prefix}schemaVersion"),
            target_fps=_positive_int(entry.get("targetFps"), f"{prefix}targetFps"),
            settings=settings,
            model_path=_text(model, "path", where=f"{prefix}model.path"),
            imgsz=_imgsz(model.get("imgsz"), where=f"{prefix}model.imgsz"),
            schedule=schedule,
        )


@dataclass(frozen=True)
class CameraConfig:
    id: str
    name: str
    source_url: str
    stream_fps: int
    nx_camera_id: str | None
    use_cases: tuple[UseCaseConfig, ...]
    time_zone: str = "Asia/Jakarta"

    @property
    def effective_stream_fps(self) -> int:
        """Decode ceiling for the camera's single stream: at least stream_fps and every slot's target_fps."""
        if not self.use_cases:
            return self.stream_fps
        return max(self.stream_fps, *(uc.target_fps for uc in self.use_cases))

    @classmethod
    def from_api(cls, entry: Any, *, time_zone: str = "Asia/Jakarta") -> "CameraConfig":
        """An EngineCamera (Spec 3.3B). ValueError, naming the field but never its value, when malformed."""
        if not isinstance(entry, dict):
            raise ValueError("a camera entry must be an object")
        nx_camera_id = entry.get("nxCameraId")
        if nx_camera_id is not None and not isinstance(nx_camera_id, str):
            raise ValueError("'nxCameraId' must be a string or null")
        raw_use_cases = entry.get("useCases")
        if not isinstance(raw_use_cases, list):
            raise ValueError("'useCases' must be a list")
        parsed: list[UseCaseConfig] = []
        seen: set[str] = set()
        for i, uc in enumerate(raw_use_cases):
            item = UseCaseConfig.from_api(uc, index=i)
            if item.use_case in seen:
                raise ValueError("duplicate useCase in 'useCases'")
            seen.add(item.use_case)
            parsed.append(item)
        return cls(
            id=_text(entry, "id"),
            name=_text(entry, "name", allow_empty=True),
            source_url=_text(entry, "sourceUrl"),
            stream_fps=_positive_int(entry.get("streamFps"), "streamFps"),
            nx_camera_id=nx_camera_id,
            use_cases=tuple(parsed),
            time_zone=time_zone,
        )


def _text(obj: dict, key: str, *, allow_empty: bool = False, where: str | None = None) -> str:
    value = obj.get(key)
    if not isinstance(value, str) or not (value or allow_empty):
        raise ValueError(f"'{where or key}' must be a {'' if allow_empty else 'non-empty '}string")
    return value


def _positive_int(value: Any, where: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"'{where}' must be an integer of at least 1")
    return value


def _imgsz(value: Any, *, where: str = "model.imgsz") -> int | tuple[int, int]:
    if isinstance(value, (list, tuple)):
        if len(value) != 2:
            raise ValueError(f"'{where}' must be an integer or a list of two integers")
        return (_positive_int(value[0], where), _positive_int(value[1], where))
    return _positive_int(value, where)
