from __future__ import annotations

from datetime import UTC, datetime, timedelta

from cockpit import rank

NOW = datetime(2026, 10, 4, 12, 0, tzinfo=UTC)


def iso(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def step(step_id: int, score: int, **fields) -> dict:
    return {"id": step_id, "item_id": 1, "score": score, "pin": None, "snoozed_until": None,
            "created_at": iso(NOW - timedelta(hours=step_id))} | fields


ITEM = {1: {"touched_at": None, "pinged_at": None, "priority": "normal", "goal_id": None}}


def test_live_bonus_decays() -> None:
    fresh, chips = rank.live_bonus({"touched_at": iso(NOW), "pinged_at": iso(NOW - timedelta(hours=6))}, NOW)
    assert fresh == 15
    assert chips == ["you touched it just now", "pinged 6 h ago"]
    stale, chips = rank.live_bonus({"touched_at": iso(NOW - timedelta(hours=30)), "pinged_at": None}, NOW)
    assert stale == 0 and chips == []


def test_pins_first_then_rank_then_oldest() -> None:
    ordered = rank.order(
        [step(1, 50), step(2, 50), step(3, 10, pin=2), step(4, 90), step(5, 5, pin=1)], ITEM, {}, NOW
    )["queue"]
    assert [entry["id"] for entry in ordered] == [5, 3, 4, 2, 1]


def test_snoozed_steps_leave_the_queue_until_due() -> None:
    later = iso(NOW + timedelta(hours=1))
    earlier = iso(NOW - timedelta(minutes=1))
    result = rank.order([step(1, 50, snoozed_until=later), step(2, 50, snoozed_until=earlier, pin=1)], ITEM, {}, NOW)
    assert [entry["id"] for entry in result["queue"]] == [2]
    assert [entry["id"] for entry in result["snoozed"]] == [1]


def test_item_priority_and_goal_move_steps() -> None:
    items = {
        1: ITEM[1],
        2: ITEM[1] | {"priority": "high"},
        3: ITEM[1] | {"priority": "low", "goal_id": 7},
    }
    steps = [step(1, 50), step(2, 40, item_id=2), step(3, 30, item_id=3)]
    ordered = rank.order(steps, items, {7: 1}, NOW)["queue"]
    assert [entry["id"] for entry in ordered] == [2, 1, 3]
    assert ordered[0]["rank_parts"] == {"score": 40, "item": 20, "live": 0}
    assert ordered[0]["rank_chips"] == ["high priority"]
    assert ordered[2]["rank"] == 30 - 15 + 20
    assert ordered[2]["rank_chips"] == ["low priority", "goal 1"]


def test_a_goal_adds_less_the_lower_its_place_and_nothing_when_paused() -> None:
    item = ITEM[1] | {"goal_id": 7}
    assert rank.item_bonus(item, {7: 1}) == (20, ["goal 1"])
    assert rank.item_bonus(item, {7: 2}) == (16, ["goal 2"])
    assert rank.item_bonus(item, {7: 5}) == (4, ["goal 5"])
    assert rank.item_bonus(item, {7: 9}) == (4, ["goal 9"])
    # A paused or dropped goal has no place.
    assert rank.item_bonus(item, {8: 1}) == (0, [])


def test_urgent_adds_forty() -> None:
    items = {1: ITEM[1] | {"priority": "urgent"}, 2: ITEM[1] | {"priority": "high"}}
    ordered = rank.order([step(1, 30), step(2, 45, item_id=2)], items, {}, NOW)["queue"]
    assert [entry["id"] for entry in ordered] == [1, 2]  # 30 + 40 over 45 + 20
    assert ordered[0]["rank_parts"] == {"score": 30, "item": 40, "live": 0}
    assert ordered[0]["rank"] == 70
    assert ordered[0]["rank_chips"] == ["urgent"]


def test_pin_position_counts_queue_pins_only() -> None:
    later = iso(NOW + timedelta(hours=1))
    result = rank.order([step(1, 50, pin=3), step(2, 50, pin=1, snoozed_until=later), step(3, 50)], ITEM, {}, NOW)
    assert [(entry["id"], entry["pin_position"]) for entry in result["queue"]] == [(1, 1), (3, None)]
