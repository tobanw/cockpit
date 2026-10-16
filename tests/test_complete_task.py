"""Complete task and Close item (SPEC CONTROL-15): the user's one action that ends an item from its step."""

from __future__ import annotations

from typing import Any

from fastapi.testclient import TestClient

from cockpit import db, delivery, store
from tests.conftest import ORIGIN, SESSION_A, World
from tests.test_delivery import live, message, stops_and_resumes
from tests.test_session_archive import _archives, _due, _turn_over

ITEM = "gh:Keeper-Dating/algo#9"
CLOSING = {"text": "I've sent it myself; close", "closes": True}


def _agent(world: World) -> TestClient:
    return TestClient(world.client.app, base_url=ORIGIN)


def _item(world: World) -> int:
    body = {
        "key": ITEM, "title": "PR 9", "stage": "review", "sessions": [SESSION_A],
        "waiting_on": [{"kind": "person", "who": "Ana"}],
    }
    response = _agent(world).put("/api/items", json=body, headers=world.agent())
    assert response.status_code == 200, response.text
    return response.json()["id"]


def _step(world: World, need: str, answers: list[Any]) -> dict[str, Any]:
    body = {"item_key": ITEM, "need": need, "ask": "Is the reply out?", "answers": answers}
    response = _agent(world).post("/api/steps", json=body, headers=world.agent())
    assert response.status_code == 200, response.text
    return response.json()["step"]


def _finish(world: World, item_id: int, step_id: int, how: str, answer: str | None, reason: str):
    body = {"step_id": step_id, "how": how, "answer": answer, "reason": reason}
    return world.client.post(f"/api/items/{item_id}/finish", json=body, headers=world.user())


def _item_state(world: World, item_id: int) -> dict[str, Any]:
    conn = db.connect(world.db_path)
    try:
        return store.get_item(conn, item_id)
    finally:
        conn.close()


def _step_state(world: World, step_id: int) -> dict[str, Any]:
    conn = db.connect(world.db_path)
    try:
        return store.get_step(conn, step_id)
    finally:
        conn.close()


def test_answers_carry_whether_they_close_the_item(world: World) -> None:
    _item(world)
    step = _step(world, "reply", ["Not yet", CLOSING])
    assert step["answers"] == [{"text": "Not yet", "closes": False}, CLOSING]
    assert _step_state(world, step["id"])["answers"] == [{"text": "Not yet", "closes": False}, CLOSING]


def test_a_closing_answer_completes_the_item_and_tells_the_session(world: World, monkeypatch) -> None:
    stops_and_resumes(world, live("done", "idle"), monkeypatch)
    item_id = _item(world)
    step = _step(world, "reply", ["Not yet", CLOSING])
    other = _step(world, "merge", [])
    response = _finish(world, item_id, step["id"], "complete", CLOSING["text"], "")
    assert response.status_code == 200, response.text
    finished = response.json()
    assert finished["steps"] == [step["id"], other["id"]]
    assert finished["session_end"] == {"name": "session 1111", "how": "archiving", "other_steps": 0}
    assert finished["send"] is None
    item = _item_state(world, item_id)
    assert (item["stage"], item["waiting_on"], item["archived"]) == ("done", [], 0)
    assert {_step_state(world, step["id"])["status"], _step_state(world, other["id"])["status"]} == {"done"}
    # The answer waits for Take back, then reaches the session as the user's message that completed the item.
    answer = message(world, finished["message"]["id"])
    assert (answer["author"], answer["completes"], answer["state"]) == ("user", 1, "queued")
    assert answer["take_back_until"] is not None
    [archive] = _archives(world)
    assert archive["message_id"] == answer["id"]
    conn = db.connect(world.db_path)
    try:
        text = delivery.compose(conn, store.get_message(conn, answer["id"]))
    finally:
        conn.close()
    assert "With this answer Sam completed the item" in text
    assert "hands you" not in text
    assert store.release_message(db.connect(world.db_path), answer["id"])
    world.deliverer.send(answer["id"])
    assert message(world, answer["id"])["state"] == "sent"
    # Once the session's turn on the answer is over, Cockpit stops it, as Archive does.
    world.cache.sessions = [_turn_over(world.cache.sessions[0])]
    assert _due(world) == [archive["id"]]


def test_complete_task_without_an_answer_archives_the_session_with_cockpit_s_message(world: World, monkeypatch) -> None:
    stops_and_resumes(world, live("working", "busy"), monkeypatch)
    item_id = _item(world)
    step = _step(world, "complete", [])
    finished = _finish(world, item_id, step["id"], "complete", None, "").json()
    assert finished["message"] is None
    assert "Sam completed item" in finished["send"]["text"]
    assert "Cockpit archives this session once this turn is over" in finished["send"]["text"]
    [archive] = _archives(world)
    assert archive["message_id"] == finished["send"]["id"]


def test_a_session_with_other_open_steps_is_told_and_kept(world: World, monkeypatch) -> None:
    stops_and_resumes(world, live("working", "busy"), monkeypatch)
    item_id = _item(world)
    step = _step(world, "complete", [])
    elsewhere = {"key": "gh:Keeper-Dating/algo#10", "title": "PR 10", "sessions": [SESSION_A]}
    _agent(world).put("/api/items", json=elsewhere, headers=world.agent())
    _agent(world).post(
        "/api/steps", json={"item_key": elsewhere["key"], "need": "merge", "ask": "Merge"}, headers=world.agent()
    )
    finished = _finish(world, item_id, step["id"], "complete", None, "").json()
    assert finished["session_end"] == {"name": "session 1111", "how": "kept", "other_steps": 1}
    assert "Cockpit archives" not in finished["send"]["text"]
    assert _archives(world) == []


def test_close_item_needs_a_reason_and_archives_the_item(world: World) -> None:
    item_id = _item(world)
    step = _step(world, "reply", [])
    assert _finish(world, item_id, step["id"], "close", None, " ").status_code == 400
    assert _finish(world, item_id, step["id"], "close", CLOSING["text"], "no").status_code == 400
    finished = _finish(world, item_id, step["id"], "close", None, "Ana answered it herself").json()
    assert "Sam's reason: Ana answered it herself" in finished["send"]["text"]
    item = _item_state(world, item_id)
    assert (item["archived"], item["stage"], "archived" in item["user_fields"]) == (1, "review", True)
    assert _step_state(world, step["id"])["status"] == "dismissed"
    assert _finish(world, item_id, step["id"], "close", None, "again").status_code == 409


def test_only_a_closing_answer_of_the_step_completes_from_its_text(world: World) -> None:
    item_id = _item(world)
    step = _step(world, "reply", ["Not yet", CLOSING])
    assert _finish(world, item_id, step["id"], "complete", "Not yet", "").status_code == 400
    assert _finish(world, item_id, step["id"], "complete", "Something else", "").status_code == 400
    assert agent_cannot_finish(world, item_id, step["id"])


def agent_cannot_finish(world: World, item_id: int, step_id: int) -> bool:
    body = {"step_id": step_id, "how": "complete", "answer": None, "reason": ""}
    return _agent(world).post(f"/api/items/{item_id}/finish", json=body, headers=world.agent()).status_code == 403


def test_undo_puts_the_item_and_its_steps_back_and_calls_off_the_archive(world: World, monkeypatch) -> None:
    stops_and_resumes(world, live("done", "idle"), monkeypatch)
    item_id = _item(world)
    step = _step(world, "reply", [CLOSING])
    finished = _finish(world, item_id, step["id"], "complete", CLOSING["text"], "").json()
    reopened = world.client.post(f"/api/items/{item_id}/reopen", headers=world.user())
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["send"] is None
    item = _item_state(world, item_id)
    assert (item["stage"], item["waiting_on"]) == ("review", [{"kind": "person", "who": "Ana"}])
    reopened_step = _step_state(world, step["id"])
    assert (reopened_step["status"], reopened_step["handoff_message_id"]) == ("open", None)
    # The answer still waited for Take back: it is set aside unsent.
    assert message(world, finished["message"]["id"])["state"] == "failed"
    [archive] = _archives(world)
    assert archive["cancelled_at"] is not None
    assert world.client.post(f"/api/items/{item_id}/reopen", headers=world.user()).status_code == 409
    # It can be completed again afterwards.
    assert _finish(world, item_id, step["id"], "complete", None, "").status_code == 200


def test_undo_after_the_message_reached_the_session_tells_it(world: World, monkeypatch) -> None:
    stops_and_resumes(world, live("done", "idle"), monkeypatch)
    item_id = _item(world)
    step = _step(world, "complete", [])
    finished = _finish(world, item_id, step["id"], "close", None, "Not needed").json()
    world.deliverer.send(finished["send"]["id"])
    assert message(world, finished["send"]["id"])["state"] == "sent"
    reopened = world.client.post(f"/api/items/{item_id}/reopen", headers=world.user()).json()
    assert "Sam undid the closed item" in reopened["send"]["text"]
    assert _item_state(world, item_id)["archived"] == 0




def test_the_migration_turns_stored_answers_into_buttons(world: World) -> None:
    _item(world)
    step = _step(world, "reply", ["Yes"])
    conn = db.connect(world.db_path)
    try:
        conn.execute("UPDATE steps SET answers = '[\"Yes\", \"No\"]' WHERE id = ?", (step["id"],))
        conn.execute("UPDATE step_versions SET answers = '[\"Yes\"]'")
        convert = next(m for m in db.MIGRATIONS if "'closes', json('false')" in m).split("ALTER TABLE")[0]
        conn.executescript(f"BEGIN; {convert}; COMMIT;")
        assert store.get_step(conn, step["id"])["answers"] == [
            {"text": "Yes", "closes": False}, {"text": "No", "closes": False},
        ]
        versions = {row[0] for row in conn.execute("SELECT answers FROM step_versions").fetchall()}
        assert versions == {'[{"text":"Yes","closes":false}]'}
    finally:
        conn.close()
