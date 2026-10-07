"""Order of Fela's queue.

Pinned steps first, in Fela's order. Then every other open, unsnoozed step by
score (the sweep's judgement) + item (the item's priority and goal, so an edit
on the page reorders at once) + live (a bonus for work Fela touched or was
pinged about recently, computed now so it stays current between sweeps). Ties
go to the oldest step.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

TOUCHED_WINDOW_HOURS = 24
PINGED_WINDOW_HOURS = 12
LIVE_MAX_EACH = 10
PRIORITY_BONUS = {"urgent": 40, "high": 20, "normal": 0, "low": -15}
PRIORITY_CHIP = {"urgent": "urgent", "high": "high priority", "low": "low priority"}
# An item serving one of Fela's goals gains by the goal's place among those that hold
# (SPEC CONTROL-11): 20 for the first, 4 less for each place below it, at least 4.
GOAL_BONUS_FIRST = 20
GOAL_BONUS_STEP = 4
GOAL_BONUS_LEAST = 4
# Fela comes back to a step after working on it elsewhere; for this long after
# Fela last worked on it, agents update it in place and leave it where it is.
FELA_ON_IT_MINUTES = 30


def parse_time(value: str | None) -> datetime | None:
    if not value:
        return None
    return datetime.fromisoformat(value).astimezone(UTC)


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


def goal_places(goals: list[dict[str, Any]]) -> dict[int, int]:
    """Each goal that holds by its place among them, 1 for the most important; a paused goal has none.

    `goals` is Fela's list in order, without the dropped ones. The page and the CLI number goals the same way.
    """
    holding = [goal["id"] for goal in goals if goal["paused_at"] is None]
    return {goal_id: place for place, goal_id in enumerate(holding, start=1)}


def item_bonus(item: dict[str, Any], goal_places: dict[int, int]) -> tuple[int, list[str]]:
    """The item's priority and goal: Fela can change both on the page, so the server applies them.

    `goal_places` holds each goal that holds by its place (1 for the most important); a paused
    or dropped goal is not in it and adds nothing."""
    bonus = PRIORITY_BONUS[item["priority"]]
    chips = [PRIORITY_CHIP[item["priority"]]] if item["priority"] in PRIORITY_CHIP else []
    place = goal_places.get(item["goal_id"]) if item["goal_id"] is not None else None
    if place is not None:
        bonus += max(GOAL_BONUS_FIRST - GOAL_BONUS_STEP * (place - 1), GOAL_BONUS_LEAST)
        chips.append(f"goal {place}")
    return bonus, chips


def fela_on_it(step: dict[str, Any], now: datetime) -> bool:
    """Fela worked on the step on the page within FELA_ON_IT_MINUTES: agents update it in place."""
    active = parse_time(step.get("fela_active_at"))
    return active is not None and now - active < timedelta(minutes=FELA_ON_IT_MINUTES)


def order(
    steps: list[dict[str, Any]], items: dict[int, dict[str, Any]], goal_places: dict[int, int], now: datetime
) -> dict[str, list]:
    """Split open steps into the ranked queue and the snoozed group.

    Each step comes back with `rank`, its parts in `rank_parts`, the chips the
    server adds in `rank_chips`, its item attached, and `pin_position` (1, 2, ...
    among the pinned steps in the queue) when pinned.
    """
    queue, snoozed = [], []
    for step in steps:
        item = items[step["item_id"]]
        live, live_chips = live_bonus(item, now)
        from_item, item_chips = item_bonus(item, goal_places)
        ranked = step | {
            "item": item,
            "rank_chips": item_chips + live_chips,
            "rank_parts": {"score": step["score"], "item": from_item, "live": round(live, 1)},
            "rank": round(step["score"] + from_item + live, 1),
            "pin_position": None,
            "fela_on_it": fela_on_it(step, now),
        }
        until = parse_time(step.get("snoozed_until"))
        (snoozed if until is not None and until > now else queue).append(ranked)
    pinned = sorted((step for step in queue if step.get("pin") is not None), key=lambda step: step["pin"])
    for position, step in enumerate(pinned, start=1):
        step["pin_position"] = position
    rest = sorted(
        (step for step in queue if step.get("pin") is None),
        key=lambda step: (-step["rank"], step["created_at"]),
    )
    snoozed.sort(key=lambda step: step["snoozed_until"])
    return {"queue": pinned + rest, "snoozed": snoozed}
