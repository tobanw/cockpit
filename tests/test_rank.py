from __future__ import annotations

from datetime import UTC, datetime, timedelta

from cockpit import rank

NOW = datetime(2026, 10, 4, 12, 0, tzinfo=UTC)


def iso(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def step(step_id: int, score: int, **fields) -> dict:
    return {"id": step_id, "item_id": 1, "need": f"need-{step_id}", "score": score, "snoozed_until": None,
            "created_at": iso(NOW - timedelta(hours=step_id))} | fields


ITEM = {1: {"id": 1, "key": "note:work", "touched_at": None, "pinged_at": None, "priority": "normal", "goal_id": None,
            "created_at": iso(NOW - timedelta(hours=1)), "seen_at": None, "set_aside": 0}}


def test_live_bonus_decays() -> None:
    fresh, chips = rank.live_bonus({"touched_at": iso(NOW), "pinged_at": iso(NOW - timedelta(hours=6))}, NOW)
    assert fresh == 15
    assert chips == ["you touched it just now", "pinged 6 h ago"]
    stale, chips = rank.live_bonus({"touched_at": iso(NOW - timedelta(hours=30)), "pinged_at": None}, NOW)
    assert stale == 0 and chips == []


def test_rank_then_oldest() -> None:
    ordered = rank.order([step(1, 50), step(2, 50), step(3, 10), step(4, 90)], ITEM, {}, {}, NOW)["queue"]
    assert [entry["id"] for entry in ordered] == [4, 2, 1, 3]


def test_finish_steps_lead_after_the_steps_the_user_took() -> None:
    took = iso(NOW - timedelta(minutes=5))
    steps = [step(1, 90), step(2, 10, need="complete"), step(3, 40, need="complete:2"),
             step(4, 20, taken_at=took, queued_at=took)]
    ordered = rank.order(steps, ITEM, {}, {}, NOW)["queue"]
    assert [entry["id"] for entry in ordered] == [4, 3, 2, 1]
    assert ordered[1]["rank_chips"] == [rank.FINISH_CHIP]
    assert ordered[3]["rank_chips"] == []


def test_snoozed_steps_leave_the_queue_until_due() -> None:
    later = iso(NOW + timedelta(hours=1))
    earlier = iso(NOW - timedelta(minutes=1))
    result = rank.order([step(1, 50, snoozed_until=later), step(2, 50, snoozed_until=earlier)], ITEM, {}, {}, NOW)
    assert [entry["id"] for entry in result["queue"]] == [2]
    assert [entry["id"] for entry in result["snoozed"]] == [1]


def test_item_priority_and_goal_move_steps() -> None:
    items = {
        1: ITEM[1],
        2: ITEM[1] | {"priority": "high"},
        3: ITEM[1] | {"priority": "low", "goal_id": 7},
    }
    steps = [step(1, 50), step(2, 40, item_id=2), step(3, 30, item_id=3)]
    ordered = rank.order(steps, items, {7: 1}, {}, NOW)["queue"]
    assert [entry["id"] for entry in ordered] == [2, 1, 3]
    assert ordered[0]["rank_parts"] == {"score": 40, "item": 20, "size": 0, "live": 0, "unseen": 0, "effort": 0}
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
    ordered = rank.order([step(1, 30), step(2, 45, item_id=2)], items, {}, {}, NOW)["queue"]
    assert [entry["id"] for entry in ordered] == [1, 2]  # 30 + 40 over 45 + 20
    assert ordered[0]["rank_parts"] == {"score": 30, "item": 40, "size": 0, "live": 0, "unseen": 0, "effort": 0}
    assert ordered[0]["rank"] == 70
    assert ordered[0]["rank_chips"] == ["urgent"]


def test_an_unseen_item_rises_slowly_after_three_days() -> None:
    def days_old(days: float, **fields) -> dict:
        return ITEM[1] | {"created_at": iso(NOW - timedelta(days=days))} | fields

    assert rank.unseen_rise(days_old(2.9), NOW) == (0.0, [])
    assert rank.unseen_rise(days_old(6), NOW) == (12.0, ["never seen, 6 d old"])
    assert rank.unseen_rise(days_old(30), NOW) == (40.0, ["never seen, 30 d old"])
    # Seen counts from the latest look, on the page or in a session.
    seen = days_old(30, seen_at=iso(NOW - timedelta(days=5)), touched_at=iso(NOW - timedelta(days=10)))
    assert rank.unseen_rise(seen, NOW) == (8.0, ["unseen for 5 d"])
    touched = days_old(30, seen_at=iso(NOW - timedelta(days=10)), touched_at=iso(NOW - timedelta(days=1)))
    assert rank.unseen_rise(touched, NOW) == (0.0, [])


def test_setting_an_item_aside_ends_the_rise_until_the_user_works_on_it_again() -> None:
    aside = ITEM[1] | {"created_at": iso(NOW - timedelta(days=30)), "seen_at": iso(NOW - timedelta(days=20)), "set_aside": 1}
    assert rank.unseen_rise(aside, NOW) == (0.0, [])
    assert rank.effort_bonus(aside, 3600) == (0.0, [])
    # A sweep's touch since leaves it aside; the user's next act on it (test_seen.py) clears set_aside.
    touched = aside | {"touched_at": iso(NOW - timedelta(days=5))}
    assert rank.unseen_rise(touched, NOW) == (0.0, [])
    assert rank.unseen_rise(touched | {"set_aside": 0}, NOW) == (8.0, ["unseen for 5 d"])


def test_time_spent_this_week_brings_the_work_back() -> None:
    assert rank.effort_bonus(ITEM[1], 90) == (1.5, [])
    assert rank.effort_bonus(ITEM[1], 12 * 60) == (12.0, ["you spent 12 min on it this week"])
    assert rank.effort_bonus(ITEM[1], 3 * 3600) == (25, ["you spent 180 min on it this week"])
    items = {1: ITEM[1], 2: ITEM[1] | {"id": 2}}
    ordered = rank.order([step(1, 60), step(2, 50, item_id=2)], items, {}, {2: 20 * 60}, NOW)["queue"]
    assert [entry["id"] for entry in ordered] == [2, 1]
    assert ordered[0]["rank_parts"]["effort"] == 20 and ordered[0]["rank"] == 70



def test_a_small_step_gains_on_a_large_one() -> None:
    steps = [step(1, 70, size="large"), step(2, 50, size="small"), step(3, 60, size="medium"), step(4, 60)]
    ordered = rank.order(steps, ITEM, {}, {}, NOW)["queue"]
    assert [entry["id"] for entry in ordered] == [2, 4, 3, 1]  # 3 and 4 tie; 4 is older
    assert [entry["rank_parts"]["size"] for entry in ordered] == [15, 0, 0, -15]
    assert ordered[0]["rank_chips"] == ["quick to do"]
    assert rank.order([step(5, 50, size="small", need="complete")], ITEM, {}, {}, NOW)["queue"][0]["rank_chips"] == [
        rank.FINISH_CHIP
    ]
