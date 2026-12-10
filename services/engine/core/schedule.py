"""Inference active-hours schedule parsing and evaluation in the site's IANA time zone."""

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import logging
import re
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

logger = logging.getLogger("Schedule")

_HHMM = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
_WARNED_ZONES: set[str] = set()
# Fallback for Windows/minimal environments without the `tzdata` package installed.
_FIXED_OFFSET_FALLBACKS: dict[str, int] = {
    "UTC": 0,
    "Etc/UTC": 0,
    "Asia/Jakarta": 7 * 60,
    "Asia/Pontianak": 7 * 60,
    "Asia/Bangkok": 7 * 60,
    "Asia/Makassar": 8 * 60,
    "Asia/Singapore": 8 * 60,
    "Asia/Kuala_Lumpur": 8 * 60,
    "Asia/Jayapura": 9 * 60,
    "Asia/Tokyo": 9 * 60,
}


@dataclass(frozen=True)
class ScheduleWindow:
    start_min: int  # 0..1439
    end_min: int  # 0..1439, never equal to start_min


@dataclass(frozen=True)
class InferenceSchedule:
    enabled: bool
    days: frozenset[int]  # ISO weekdays: 1 (Monday) .. 7 (Sunday)
    windows: tuple[ScheduleWindow, ...]


def _parse_hhmm(value: Any, where: str) -> int:
    if not isinstance(value, str):
        raise ValueError(f"'{where}' must be a string in HH:MM format")
    m = _HHMM.match(value)
    if not m:
        raise ValueError(f"'{where}' must be HH:MM (00:00..23:59)")
    return int(m.group(1)) * 60 + int(m.group(2))


def parse_schedule(raw: Any, *, where: str = "schedule") -> InferenceSchedule | None:
    """Parses a JSON schedule object into an immutable InferenceSchedule, or None when absent/null."""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError(f"'{where}' must be an object or null")

    enabled = raw.get("enabled")
    if not isinstance(enabled, bool):
        raise ValueError(f"'{where}.enabled' must be a boolean")

    raw_days = raw.get("days")
    if not isinstance(raw_days, list) or not (1 <= len(raw_days) <= 7):
        raise ValueError(f"'{where}.days' must be a list of 1 to 7 ISO weekdays")
    days: set[int] = set()
    for i, d in enumerate(raw_days):
        if isinstance(d, bool) or not isinstance(d, int) or not (1 <= d <= 7):
            raise ValueError(f"'{where}.days[{i}]' must be an integer between 1 and 7")
        if d in days:
            raise ValueError(f"'{where}.days' must not contain duplicates")
        days.add(d)

    raw_windows = raw.get("windows")
    if not isinstance(raw_windows, list) or not (1 <= len(raw_windows) <= 4):
        raise ValueError(f"'{where}.windows' must be a list of 1 to 4 windows")
    windows: list[ScheduleWindow] = []
    for i, w in enumerate(raw_windows):
        if not isinstance(w, dict):
            raise ValueError(f"'{where}.windows[{i}]' must be an object")
        start_min = _parse_hhmm(w.get("start"), f"{where}.windows[{i}].start")
        end_min = _parse_hhmm(w.get("end"), f"{where}.windows[{i}].end")
        if start_min == end_min:
            raise ValueError(f"'{where}.windows[{i}]' start and end must differ")
        windows.append(ScheduleWindow(start_min=start_min, end_min=end_min))

    return InferenceSchedule(
        enabled=enabled,
        days=frozenset(days),
        windows=tuple(windows),
    )


def _zone(name: str):
    try:
        return ZoneInfo(name)
    except ZoneInfoNotFoundError:
        offset_min = _FIXED_OFFSET_FALLBACKS.get(name)
        if offset_min is not None:
            return timezone(timedelta(minutes=offset_min), name)
        if name not in _WARNED_ZONES:
            _WARNED_ZONES.add(name)
            logger.warning("Unknown time zone '%s'; falling back to UTC", name)
        return timezone.utc


def is_schedule_active(
    schedule: InferenceSchedule | None,
    now_utc_ts: float,
    time_zone: str = "Asia/Jakarta",
) -> bool:
    """Returns True when inference should run at `now_utc_ts` in `time_zone`.

    `None` or `enabled=False` means 24/7 active.
    For an overnight window (`end_min < start_min`, e.g. 22:00 -> 06:00), a timestamp is active when:
      - today's ISO weekday is in `days` and `now_min >= start_min`, OR
      - yesterday's ISO weekday is in `days` and `now_min < end_min`.
    """
    if schedule is None or not schedule.enabled:
        return True

    local_dt = datetime.fromtimestamp(now_utc_ts, tz=_zone(time_zone))
    today_iso = local_dt.isoweekday()
    yesterday_iso = 7 if today_iso == 1 else today_iso - 1
    now_min = local_dt.hour * 60 + local_dt.minute

    for w in schedule.windows:
        if w.start_min < w.end_min:
            if today_iso in schedule.days and w.start_min <= now_min < w.end_min:
                return True
        else:
            if (today_iso in schedule.days and now_min >= w.start_min) or (
                yesterday_iso in schedule.days and now_min < w.end_min
            ):
                return True
    return False
