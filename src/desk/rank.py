"""Order of Fela's queue.

Pinned steps first, in Fela's order. Then every other open, unsnoozed step by
score (the sweep's judgement) + nudge (Fela's raise/lower) + live (a bonus for
work he touched or was pinged about recently, computed now so it stays current
between sweeps). Ties go to the oldest step.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

TOUCHED_WINDOW_HOURS = 24
PINGED_WINDOW_HOURS = 12
LIVE_MAX_EACH = 10
NUDGE_STEP = 15
NUDGE_LIMIT = 30


def parse_time(value: str | None) -> datetime | None:
    if not value:
        return None
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(UTC)


def age_words(seconds: float) -> str:
    minutes = int(seconds // 60)
    if minutes < 1:
        return "just now"
    if minutes < 60:
        return f"{minutes} min ago"
    hours = minutes // 60
    if hours < 48:
        return f"{hours} h ago"
    return f"{hours // 24} d ago"


def _decaying_bonus(at: str | None, window_hours: int, now: datetime) -> tuple[float, float | None]:
    moment = parse_time(at)
    if moment is None:
        return 0.0, None
    age = max(0.0, (now - moment).total_seconds())
    window = window_hours * 3600
    if age >= window:
        return 0.0, age
    return LIVE_MAX_EACH * (1 - age / window), age


def live_bonus(item: dict[str, Any], now: datetime) -> tuple[float, list[str]]:
    touched, touched_age = _decaying_bonus(item.get("touched_at"), TOUCHED_WINDOW_HOURS, now)
    pinged, pinged_age = _decaying_bonus(item.get("pinged_at"), PINGED_WINDOW_HOURS, now)
    chips = []
    if touched > 0 and touched_age is not None:
        chips.append(f"you touched it {age_words(touched_age)}")
    if pinged > 0 and pinged_age is not None:
        chips.append(f"pinged {age_words(pinged_age)}")
    return touched + pinged, chips


def nudged(current: int, direction: int) -> int:
    return max(-NUDGE_LIMIT, min(NUDGE_LIMIT, current + direction * NUDGE_STEP))


def order(steps: list[dict[str, Any]], items: dict[int, dict[str, Any]], now: datetime) -> dict[str, list]:
    """Split open steps into the ranked queue and the snoozed group.

    Each step comes back with `rank`, `live_chips` and its item attached.
    """
    queue, snoozed = [], []
    for step in steps:
        item = items[step["item_id"]]
        live, chips = live_bonus(item, now)
        ranked = step | {"item": item, "live_chips": chips, "rank": round(step["score"] + step["nudge"] + live, 1)}
        until = parse_time(step.get("snoozed_until"))
        (snoozed if until is not None and until > now else queue).append(ranked)
    pinned = sorted((step for step in queue if step.get("pin") is not None), key=lambda step: step["pin"])
    rest = sorted(
        (step for step in queue if step.get("pin") is None),
        key=lambda step: (-step["rank"], step["created_at"]),
    )
    snoozed.sort(key=lambda step: step["snoozed_until"])
    return {"queue": pinned + rest, "snoozed": snoozed}
