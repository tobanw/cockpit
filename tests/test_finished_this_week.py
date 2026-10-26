"""Finished this week (SPEC VIEW-20): work the user marked done and work closed as not needed show in one list of
what ended this week, each row saying how it ended and who ended it (VIEW-4 for agents' closes)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from cockpit.store import DONE_RECENT_DAYS
from tests.conftest import World
from tests.test_api import run_sql
from tests.test_complete_task import CLOSING, ITEM, _finish, _item, _step
from tests.test_only_user_closes import _put


def _state(world: World) -> dict[str, Any]:
    return world.client.get("/api/state").json()


def _board(world: World, item_id: int) -> dict[str, Any]:
    return next(item for item in _state(world)["items"] if item["id"] == item_id)


def _ago(**delta: float) -> str:
    return (datetime.now(UTC) - timedelta(**delta)).strftime("%Y-%m-%dT%H:%M:%SZ")


def test_task_done_says_the_user_ended_it_with_the_closing_answer(world: World) -> None:
    item_id = _item(world)
    step = _step(world, "complete", [CLOSING])
    assert _finish(world, item_id, step["id"], "complete", CLOSING["text"], "").status_code == 200
    item = _board(world, item_id)
    assert (item["ball"], item["ended"]["by"], item["ended"]["note"]) == ("done", "user", CLOSING["text"])


def test_an_agent_s_close_of_a_merged_pr_says_who_closed_it_and_why(world: World, merged_pulls: set[str]) -> None:
    item_id = _item(world)
    merged_pulls.add("Keeper-Dating/algo#9")
    _put(world, stage="done", note="algo#9 merged")
    ended = _board(world, item_id)["ended"]
    assert (ended["by"], ended["note"]) == ("agent:sweep", "algo#9 merged")


def test_an_item_moved_to_done_some_other_way_has_no_ender(world: World) -> None:
    item_id = _item(world)
    world.client.patch(f"/api/items/{item_id}", json={"stage": "done"}, headers=world.user())
    assert _board(world, item_id)["ended"] is None
    assert _board(world, _put(world, key="note:open", title="Open work", stage="review")["id"])["ended"] is None


def test_closed_as_not_needed_stays_listed_for_the_week_with_the_user_s_reason(world: World) -> None:
    item_id = _item(world)
    step = _step(world, "complete", [])
    assert _finish(world, item_id, step["id"], "close", None, "Nameer took it over").status_code == 200
    closed = _state(world)["closed_recently"]["items"]
    assert [(entry["id"], entry["action"], entry["closed_by"], entry["note"]) for entry in closed] == [
        (item_id, "archived", "user", "Nameer took it over")
    ]
    # Closed in All work, with no reason, two days ago: still listed, past the day the closed steps keep.
    other = _put(world, key="note:other", title="Other work", stage="review")["id"]
    world.client.patch(f"/api/items/{other}", json={"archived": True}, headers=world.user())
    run_sql(world, "UPDATE items SET updated_at = ? WHERE id = ?", (_ago(days=2), other))
    old = _put(world, key="note:old", title="Old work", stage="review")["id"]
    world.client.patch(f"/api/items/{old}", json={"archived": True}, headers=world.user())
    run_sql(world, "UPDATE items SET updated_at = ? WHERE id = ?", (_ago(days=DONE_RECENT_DAYS, hours=1), old))
    closed = _state(world)["closed_recently"]["items"]
    assert [(entry["id"], entry["note"]) for entry in closed] == [(item_id, "Nameer took it over"), (other, "")]
    # Unarchived, it leaves the list and is open work again.
    world.client.patch(f"/api/items/{item_id}", json={"archived": False}, headers=world.user())
    assert [entry["id"] for entry in _state(world)["closed_recently"]["items"]] == [other]
    assert _board(world, item_id)["key"] == ITEM


def test_an_agent_s_stage_done_stays_in_the_closes_for_a_day_only(world: World) -> None:
    """The sweeper checks agents' closes of the day from `closed_recently` (VIEW-4); the week's done items show
    from `items` with their `ended`."""
    item_id = _put(world, key="note:other", title="Other work", stage="review")["id"]
    at = _ago(days=2)
    run_sql(world, "UPDATE items SET stage = 'done', done_at = ? WHERE id = ?", (at, item_id))
    run_sql(
        world, "INSERT INTO closures (kind, ref_id, item_id, action, closed_by, closed_at, note)"
        " VALUES ('item', ?, ?, 'stage done', 'agent:algo-1', ?, 'merged')", (item_id, item_id, at),
    )
    assert _state(world)["closed_recently"]["items"] == []
    assert _board(world, item_id)["ended"] == {"by": "agent:algo-1", "note": "merged", "at": at}


def test_a_close_reason_does_not_follow_the_item_past_unarchive(world: World) -> None:
    item_id = _item(world)
    step = _step(world, "complete", [])
    assert _finish(world, item_id, step["id"], "close", None, "Nameer took it over").status_code == 200
    world.client.patch(f"/api/items/{item_id}", json={"archived": False}, headers=world.user())
    world.client.patch(f"/api/items/{item_id}", json={"archived": True}, headers=world.user())
    assert [(entry["id"], entry["note"]) for entry in _state(world)["closed_recently"]["items"]] == [(item_id, "")]


def test_only_the_latest_move_to_done_says_how_it_ended(world: World, merged_pulls: set[str]) -> None:
    item_id = _item(world)
    merged_pulls.add("Keeper-Dating/algo#9")
    _put(world, stage="done", note="algo#9 merged")
    run_sql(world, "UPDATE closures SET closed_at = ? WHERE item_id = ?", (_ago(hours=2), item_id))
    run_sql(world, "UPDATE items SET done_at = ? WHERE id = ?", (_ago(hours=2), item_id))
    # The work went on, then the user moved it to done by hand: the agent's old close no longer describes it.
    world.client.patch(f"/api/items/{item_id}", json={"stage": "building"}, headers=world.user())
    world.client.patch(f"/api/items/{item_id}", json={"stage": "done"}, headers=world.user())
    assert _board(world, item_id)["ended"] is None


def test_the_user_s_finish_in_the_same_second_as_the_agent_s_close_counts_as_last(world: World) -> None:
    item_id = _item(world)
    step = _step(world, "complete", [CLOSING])
    assert _finish(world, item_id, step["id"], "complete", CLOSING["text"], "").status_code == 200
    at = _board(world, item_id)["ended"]["at"]
    run_sql(
        world, "INSERT INTO closures (kind, ref_id, item_id, action, closed_by, closed_at, note)"
        " VALUES ('item', ?, ?, 'stage done', 'agent:algo-1', ?, 'merged')", (item_id, item_id, at),
    )
    ended = _board(world, item_id)["ended"]
    assert (ended["by"], ended["note"]) == ("user", CLOSING["text"])


def test_a_done_item_still_waiting_on_someone_keeps_who_closed_it(world: World, merged_pulls: set[str]) -> None:
    item_id = _item(world)  # waits on Ana
    merged_pulls.add("Keeper-Dating/algo#9")
    _put(world, stage="done", note="algo#9 merged")
    item = _board(world, item_id)
    assert (item["ball"], item["ended"]["by"], item["ended"]["note"]) == ("people", "agent:sweep", "algo#9 merged")
