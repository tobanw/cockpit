from __future__ import annotations

from datetime import UTC, datetime, timedelta

from desk import rank

NOW = datetime(2026, 10, 4, 12, 0, tzinfo=UTC)


def iso(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def step(step_id: int, score: int, **fields) -> dict:
    return {"id": step_id, "item_id": 1, "score": score, "nudge": 0, "pin": None, "snoozed_until": None,
            "created_at": iso(NOW - timedelta(hours=step_id))} | fields


ITEM = {1: {"touched_at": None, "pinged_at": None}}


def test_live_bonus_decays() -> None:
    fresh, chips = rank.live_bonus({"touched_at": iso(NOW), "pinged_at": iso(NOW - timedelta(hours=6))}, NOW)
    assert fresh == 15
    assert chips == ["you touched it just now", "pinged 6 h ago"]
    stale, chips = rank.live_bonus({"touched_at": iso(NOW - timedelta(hours=30)), "pinged_at": None}, NOW)
    assert stale == 0 and chips == []


def test_pins_first_then_rank_then_oldest() -> None:
    ordered = rank.order(
        [step(1, 50), step(2, 50), step(3, 10, pin=2), step(4, 90), step(5, 5, pin=1)], ITEM, NOW
    )["queue"]
    assert [entry["id"] for entry in ordered] == [5, 3, 4, 2, 1]


def test_nudge_clamps() -> None:
    assert rank.nudged(15, 1) == 30
    assert rank.nudged(30, 1) == 30
    assert rank.nudged(-30, -1) == -30


def test_snoozed_steps_leave_the_queue_until_due() -> None:
    later = iso(NOW + timedelta(hours=1))
    earlier = iso(NOW - timedelta(minutes=1))
    result = rank.order([step(1, 50, snoozed_until=later), step(2, 50, snoozed_until=earlier, pin=1)], ITEM, NOW)
    assert [entry["id"] for entry in result["queue"]] == [2]
    assert [entry["id"] for entry in result["snoozed"]] == [1]
