"""Close finished tasks (SPEC CONTROL-23): one press completes every ticked task whose one open step is its finish step."""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi.testclient import TestClient

from cockpit import db, store
from tests.conftest import ORIGIN, SESSION_A, World


def _agent(world: World) -> TestClient:
    return TestClient(world.client.app, base_url=ORIGIN)


def _item(world: World, key: str) -> int:
    body = {"key": key, "title": f"Task {key}", "stage": "prod", "sessions": [SESSION_A]}
    response = _agent(world).put("/api/items", json=body, headers=world.agent())
    assert response.status_code == 200, response.text
    return response.json()["id"]


def _step(world: World, key: str, need: str) -> dict[str, Any]:
    body = {"item_key": key, "need": need, "ask": "Is this task done?"}
    response = _agent(world).post("/api/steps", json=body, headers=world.agent())
    assert response.status_code == 200, response.text
    return response.json()["step"]


def _task(item_id: int, step_id: int) -> dict[str, Any]:
    return {"item_id": item_id, "step_id": step_id, "session_id": SESSION_A}


def _close(world: World, tasks: list[dict[str, Any]], headers: dict[str, str]):
    return world.client.post("/api/finishes", json={"tasks": tasks}, headers=headers)


def _item_state(world: World, item_id: int) -> dict[str, Any]:
    conn = db.connect(world.db_path)
    try:
        return store.get_item(conn, item_id)
    finally:
        conn.close()


def test_one_press_completes_every_finished_task(world: World) -> None:
    first, second = _item(world, "note:a"), _item(world, "note:b")
    one, two = _step(world, "note:a", "complete"), _step(world, "note:b", "complete")
    response = _close(world, [_task(first, one["id"]), _task(second, two["id"])], world.user())
    assert response.status_code == 200, response.text
    assert response.json() == {"finished": [first, second], "refused": []}
    for item_id in (first, second):
        assert _item_state(world, item_id)["stage"] == "done"
    # Undo is each item's own reopen.
    assert world.client.post(f"/api/items/{first}/reopen", headers=world.user()).status_code == 200
    assert _item_state(world, first)["stage"] == "prod"


def test_a_task_with_another_open_step_stays_open_and_the_rest_close(world: World) -> None:
    busy, done = _item(world, "note:a"), _item(world, "note:b")
    finish = _step(world, "note:a", "complete")
    _step(world, "note:a", "decide:animation")
    other = _step(world, "note:b", "complete")
    response = _close(world, [_task(busy, finish["id"]), _task(done, other["id"])], world.user())
    assert response.status_code == 200, response.text
    assert response.json() == {"finished": [done], "refused": [{"item_id": busy, "error": f"item {busy} has other open steps"}]}
    assert _item_state(world, busy)["stage"] == "prod"
    assert _item_state(world, done)["stage"] == "done"


def test_only_a_finish_step_closes_its_task_this_way(world: World) -> None:
    item_id = _item(world, "note:a")
    step = _step(world, "note:a", "decide:animation")
    response = _close(world, [_task(item_id, step["id"])], world.user())
    assert response.json()["refused"] == [{"item_id": item_id, "error": f"step {step['id']} is not a finish step"}]
    assert _item_state(world, item_id)["stage"] == "prod"


def test_an_agent_cannot_close_tasks_this_way(world: World) -> None:
    item_id = _item(world, "note:a")
    step = _step(world, "note:a", "complete")
    assert _close(world, [_task(item_id, step["id"])], world.agent()).status_code == 403
    assert _item_state(world, item_id)["stage"] == "prod"


def test_a_task_with_a_run_waiting_stays_open(world: World) -> None:
    item_id = _item(world, "note:a")
    body = {"item_key": "note:a", "need": "complete", "ask": "Is this task done?",
            "command": {"run": "true", "cwd": "/tmp", "explain": "Does nothing."}}
    step = _agent(world).post("/api/steps", json=body, headers=world.agent()).json()["step"]
    response = _close(world, [_task(item_id, step["id"])], world.user())
    assert response.json()["refused"] == [{"item_id": item_id, "error": f"step {step['id']} has a Run waiting"}]
    assert _item_state(world, item_id)["stage"] == "prod"


def test_a_withdrawn_step_does_not_keep_a_task_open(world: World) -> None:
    item_id = _item(world, "note:a")
    old = _step(world, "note:a", "decide:animation")
    assert _agent(world).post(f"/api/steps/{old['id']}/withdraw", json={}, headers=world.agent()).status_code == 200
    step = _step(world, "note:a", "complete")
    response = _close(world, [_task(item_id, step["id"])], world.user())
    assert response.json() == {"finished": [item_id], "refused": []}
    assert _item_state(world, item_id)["stage"] == "done"


def test_a_failure_part_way_closes_none(world: World, monkeypatch) -> None:
    first, second = _item(world, "note:a"), _item(world, "note:b")
    one, two = _step(world, "note:a", "complete"), _step(world, "note:b", "complete")
    real = store.finish_item

    def failing(conn, item_id, *args, **kwargs):
        if item_id == second:
            raise sqlite3.OperationalError("disk I/O error")
        return real(conn, item_id, *args, **kwargs)

    monkeypatch.setattr(store, "finish_item", failing)
    client = TestClient(world.client.app, base_url=ORIGIN, raise_server_exceptions=False)
    client.cookies = world.client.cookies
    response = client.post("/api/finishes", json={"tasks": [_task(first, one["id"]), _task(second, two["id"])]}, headers=world.user())
    assert response.status_code >= 500
    for item_id in (first, second):
        assert _item_state(world, item_id)["stage"] == "prod"
