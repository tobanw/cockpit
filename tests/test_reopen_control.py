"""A finished task reopens with one press (SPEC CONTROL-29): the user's Reopen takes it back to Busy as a message would
(CONTROL-28) and tells its session, and an agent that must still post on a completed task puts one `reopen` step whose
answer reopens it."""

from __future__ import annotations

import json

from cockpit import db, store
from tests.conftest import SESSION_A, World
from tests.test_api import run_sql
from tests.test_closed_items import _complete, _open_steps, _put_step, _shown
from tests.test_complete_task import CLOSING, ITEM, _agent, _finish, _item, _item_state, _step

REOPEN = {"text": "Reopen it", "closes": False}


def _reopen_step(world: World, need: str, answers: list[dict]) -> tuple[int, str]:
    body = {"item_key": ITEM, "need": need, "ask": "the test run still posts here; reopen it?", "answers": answers}
    response = _agent(world).post("/api/steps", json=body, headers=world.agent())
    return response.status_code, response.text


def test_reopen_takes_a_completed_task_back_to_busy_and_tells_its_session(world: World) -> None:
    item_id = _complete(world)
    response = world.client.post(f"/api/items/{item_id}/take-up", headers=world.user())
    assert response.status_code == 200, response.text
    item = _item_state(world, item_id)
    assert (item["stage"], item["archived"], item["waiting_on"]) == ("building", 0, [])
    send = response.json()["send"]
    # While Cockpit's message is on its way, the task shows in Busy, also with its session stopped (the test's fake
    # delivery fails it, so its state is set as delivery would have it).
    run_sql(world, "UPDATE messages SET state = 'queued' WHERE id = ?", (send["id"],))
    assert _shown(world, item_id) == {"group": "busy", "finished": False, "counted": False}
    assert send["author"] == "cockpit" and send["session_id"] == SESSION_A and send["item_id"] == item_id
    assert "reopened item" in send["text"] and "takes your steps again" in send["text"]
    # Its session may put steps on it again.
    assert _put_step(world, "read:answer")[0] == 200
    conn = db.connect(world.db_path)
    try:
        event = conn.execute("SELECT data FROM events WHERE kind = 'item.reopened' ORDER BY id DESC LIMIT 1").fetchone()
    finally:
        conn.close()
    assert '"by": "reopen"' in event["data"]


def test_reopen_on_an_open_task_is_refused(world: World) -> None:
    item_id = _item(world)
    response = world.client.post(f"/api/items/{item_id}/take-up", headers=world.user())
    assert response.status_code == 409
    assert "not finished" in response.json()["detail"]


def test_only_the_user_reopens(world: World) -> None:
    item_id = _complete(world)
    response = _agent(world).post(f"/api/items/{item_id}/take-up", headers=world.agent())
    assert response.status_code in (401, 403), response.text
    assert _item_state(world, item_id)["stage"] == "done"


def test_an_agent_s_reopen_step_on_a_completed_task_goes_in_and_its_press_reopens_it(world: World) -> None:
    item_id = _complete(world)
    status, text = _reopen_step(world, "reopen", [REOPEN])
    assert status == 200, text
    step = json.loads(text)["step"]
    assert _open_steps(world) == ["reopen"]
    assert _item_state(world, item_id)["stage"] == "done"
    handed = world.client.post(f"/api/steps/{step['id']}/hand-off", json={"text": "Reopen it"}, headers=world.user())
    assert handed.status_code == 200, handed.text
    assert _item_state(world, item_id)["stage"] == "building"


def test_a_reopen_step_needs_an_answer_that_does_the_reopening(world: World) -> None:
    _complete(world)
    status, text = _reopen_step(world, "reopen:run-2", [])
    assert status == 400, text
    assert "does not close" in text and "Reopen it" in text


def test_other_steps_on_a_completed_task_are_still_refused_and_point_to_reopen(world: World) -> None:
    _complete(world)
    status, detail = _put_step(world, "read:fj-comparison")
    assert status == 409
    assert "need `reopen`" in detail


def test_a_task_closed_as_not_needed_takes_no_reopen_step(world: World) -> None:
    item_id = _item(world)
    step = _step(world, "reply:1", [CLOSING])
    assert _finish(world, item_id, step["id"], "close", None, "not needed").status_code == 200
    status, text = _reopen_step(world, "reopen", [REOPEN])
    assert status == 409, text
    assert "need `reopen`" not in text


def test_reopen_plainly_with_no_session_sends_nothing(world: World) -> None:
    item_id = _complete(world)
    conn = db.connect(world.db_path)
    try:
        conn.execute("UPDATE items SET sessions = '[]' WHERE id = ?", (item_id,))
        conn.commit()
        assert store.reopen_plainly(conn, item_id, world.db_path.parent)["send"] is None
    finally:
        conn.close()
    assert _item_state(world, item_id)["stage"] == "building"


def test_reopen_after_a_close_landed_is_refused_and_the_task_stays_closed(world: World) -> None:
    item_id = _complete(world)
    assert world.client.put("/api/items", json={"key": ITEM, "archived": True}, headers=world.user()).status_code == 200
    response = world.client.post(f"/api/items/{item_id}/take-up", headers=world.user())
    assert response.status_code == 409 and "closed as not needed" in response.json()["detail"]
    assert _item_state(world, item_id)["archived"]


def test_a_reopen_step_takes_no_closing_answer(world: World) -> None:
    _complete(world)
    status, text = _reopen_step(world, "reopen", [REOPEN, {"text": "Keep it finished; close", "closes": True}])
    assert status == 400 and "nothing to close" in text, text


def test_a_task_completed_before_this_week_takes_no_reopen_step(world: World) -> None:
    item_id = _complete(world)
    run_sql(world, "UPDATE items SET done_at = '2026-01-01T00:00:00Z', updated_at = '2026-01-01T00:00:00Z' WHERE id = ?", (item_id,))
    status, text = _reopen_step(world, "reopen", [REOPEN])
    assert status == 409, text
