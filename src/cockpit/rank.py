"""Order of the user's queue.

Every open, unsnoozed step by
score (the sweep's judgement) + item (the item's priority and goal, so an edit
on the page reorders at once) + size (quick steps before long ones) + live (a bonus for work the user touched or was
pinged about recently, computed now so it stays current between sweeps) + unseen
(a slow rise for an item the user has not seen for days) + effort (the time the
user spent on the item this week). Ties go to the oldest step. Steps the user took to the top lead, then
steps on urgent or high-priority work (SPEC RANK-17), then finish steps, which take a moment each (SPEC
CONTROL-15), then the rest by rank.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Any

TOUCHED_WINDOW_HOURS = 24
PINGED_WINDOW_HOURS = 12
LIVE_MAX_EACH = 10
PRIORITY_BONUS = {"urgent": 40, "high": 20, "normal": 0, "low": -15}
PRIORITY_CHIP = {"urgent": "urgent", "high": "high priority", "low": "low priority"}
# An item serving one of the user's goals gains by the goal's place among those that hold
# (SPEC CONTROL-11): 20 for the first, 4 less for each place below it, at least 4.
GOAL_BONUS_FIRST = 20
GOAL_BONUS_STEP = 4
GOAL_BONUS_LEAST = 4
# An item the user has not seen for UNSEEN_GRACE_DAYS rises by UNSEEN_PER_DAY a day after that, up to UNSEEN_MAX
# (reached after 13 days), so nothing stays out of view for good; until then recent work leads (SPEC RANK-14).
UNSEEN_GRACE_DAYS = 3
UNSEEN_PER_DAY = 4
UNSEEN_MAX = 40
# The user's timer time on the item over the last EFFORT_DAYS adds a point a minute, up to EFFORT_MAX, so work
# the user put a lot into comes back as soon as its next step is ready; a skim adds next to nothing.
EFFORT_DAYS = 7
EFFORT_MAX = 25
EFFORT_CHIP_MINUTES = 5
# A small step (a glance, a click, a one-line answer) gains on a large one (a real review, a design choice), so
# quick answers and questions do not wait behind long reviews that carry a priority (SPEC RANK-16).
SIZE_BONUS = {"small": 15, "medium": 0, "large": -15, None: 0}
SIZE_CHIP = {"small": "quick to do"}
# The needs of a step that asks the user to finish its item (SPEC CONTROL-15, CONTROL-17).
FINISH_NEED = re.compile(r"complete(:.+)?")
FINISH_CHIP = "finish steps come first, after urgent work"
# The priorities whose steps come before finish steps and take the place of one the user has not started (SPEC RANK-17).
PRESSING_PRIORITIES = ("urgent", "high")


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


def unseen_rise(item: dict[str, Any], now: datetime) -> tuple[float, list[str]]:
    """The slow rise of an item the user has not seen: counted from when they last saw it (on the page, or
    `touched_at` for work in a session), or from its creation when they never did. None while the user's latest
    act on it set it aside (a snooze, a lowered priority): an agent's touch since leaves it aside, and the user's
    next act on it ends that."""
    if item["set_aside"]:
        return 0.0, []
    seen = max(filter(None, (parse_time(item["seen_at"]), parse_time(item["touched_at"]))), default=None)
    since: datetime = seen or parse_time(item["created_at"])  # ty: ignore[invalid-assignment]
    days = max(0.0, (now - since).total_seconds() / 86400)
    rise = min(max(0.0, days - UNSEEN_GRACE_DAYS) * UNSEEN_PER_DAY, UNSEEN_MAX)
    if rise <= 0:
        return 0.0, []
    return rise, [f"unseen for {int(days)} d" if seen else f"never seen, {int(days)} d old"]


def effort_bonus(item: dict[str, Any], seconds: float) -> tuple[float, list[str]]:
    """A point per minute the user's timer ran on the item in the last EFFORT_DAYS, none once they set it aside."""
    if item["set_aside"]:
        return 0.0, []
    minutes = seconds / 60
    chips = [f"you spent {round(minutes)} min on it this week"] if minutes >= EFFORT_CHIP_MINUTES else []
    return min(minutes, EFFORT_MAX), chips


def goal_places(goals: list[dict[str, Any]]) -> dict[int, int]:
    """Each goal that holds by its place among them, 1 for the most important; a paused goal has none.

    `goals` is the user's list in order, without the dropped ones. The page and the CLI number goals the same way.
    """
    holding = [goal["id"] for goal in goals if goal["paused_at"] is None]
    return {goal_id: place for place, goal_id in enumerate(holding, start=1)}


def item_bonus(item: dict[str, Any], goal_places: dict[int, int]) -> tuple[int, list[str]]:
    """The item's priority and goal: the user can change both on the page, so the server applies them.

    `goal_places` holds each goal that holds by its place (1 for the most important); a paused
    or dropped goal is not in it and adds nothing."""
    bonus = PRIORITY_BONUS[item["priority"]]
    chips = [PRIORITY_CHIP[item["priority"]]] if item["priority"] in PRIORITY_CHIP else []
    place = goal_places.get(item["goal_id"]) if item["goal_id"] is not None else None
    if place is not None:
        bonus += max(GOAL_BONUS_FIRST - GOAL_BONUS_STEP * (place - 1), GOAL_BONUS_LEAST)
        chips.append(f"goal {place}")
    return bonus, chips


def finishing(step: dict[str, Any]) -> bool:
    """Whether the step asks the user to finish its item."""
    return FINISH_NEED.fullmatch(step["need"]) is not None


def answering(step: dict[str, Any]) -> bool:
    """Whether the step brings the answer to a question the user added with Add: a `read:` step on a `todo-` item
    the user has not marked low priority (SPEC CONTROL-8)."""
    return step["item"]["key"].startswith("todo-") and step["need"].startswith("read:") and step["item"]["priority"] != "low"


def pressing(step: dict[str, Any]) -> bool:
    """Whether the step is on work the user marked urgent or high priority, or answers a question they added
    (`answering`), and asks for more than finishing it."""
    return (step["item"]["priority"] in PRESSING_PRIORITIES or answering(step)) and not finishing(step)


def taken(step: dict[str, Any]) -> bool:
    """Whether the user took the step to the top of their queue and it still holds that place (SPEC NEXT-36)."""
    return step.get("taken_at") is not None and step["taken_at"] == step.get("queued_at")


def returned(step: dict[str, Any]) -> bool:
    """Whether the step holds its place because an agent returned it to the user, not because the user took it
    (`store._ranked_open` sets the field)."""
    return taken(step) and bool(step.get("returned"))


def lead(step: dict[str, Any]) -> int:
    """Which part of the queue the step sorts in: the user's own takes, then urgent and high-priority work, then the
    steps agents returned (SPEC NEXT-36, RANK-17), then the rest."""
    if taken(step) and not returned(step):
        return 0
    if pressing(step):
        return 1
    return 2 if returned(step) else 3


def order(
    steps: list[dict[str, Any]],
    items: dict[int, dict[str, Any]],
    goal_places: dict[int, int],
    effort: dict[int, float],
    now: datetime,
) -> dict[str, list]:
    """Split open steps into the ranked queue and the snoozed group.

    `effort` holds the user's timer seconds per item over the last EFFORT_DAYS. Each step comes back with
    `rank`, its parts in `rank_parts`, the chips the server adds in `rank_chips`, and its item attached.
    """
    queue, snoozed = [], []
    for step in steps:
        item = items[step["item_id"]]
        live, live_chips = live_bonus(item, now)
        from_item, item_chips = item_bonus(item, goal_places)
        unseen, unseen_chips = unseen_rise(item, now)
        worked, effort_chips = effort_bonus(item, effort.get(item["id"], 0.0))
        size = SIZE_BONUS[step.get("size")]
        size_chips = [SIZE_CHIP[step["size"]]] if step.get("size") in SIZE_CHIP and not finishing(step) else []
        ranked = step | {
            "item": item,
            "rank_chips": ([FINISH_CHIP] if finishing(step) else [])
            + item_chips + size_chips + live_chips + unseen_chips + effort_chips,
            "rank_parts": {
                "score": step["score"], "item": from_item, "size": size, "live": round(live, 1),
                "unseen": round(unseen, 1), "effort": round(worked, 1),
            },
            "rank": round(step["score"] + from_item + size + live + unseen + worked, 1),
        }
        until = parse_time(step.get("snoozed_until"))
        (snoozed if until is not None and until > now else queue).append(ranked)
    queue.sort(key=lambda step: (not pressing(step), not finishing(step), -step["rank"], step["created_at"]))
    # A step the user took to the top (SPEC NEXT-36) leads, newest take first, while it holds the place that take
    # gave it; a step an agent returned comes after urgent and high-priority work (`lead`). The sorts are stable,
    # so the rest keep their rank order.
    queue.sort(key=lambda step: step["taken_at"] if taken(step) else "", reverse=True)
    queue.sort(key=lead)
    snoozed.sort(key=lambda step: step["snoozed_until"])
    return {"queue": queue, "snoozed": snoozed}
