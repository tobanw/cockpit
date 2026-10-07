from __future__ import annotations

import sqlite3

from fastapi.testclient import TestClient

from tests.conftest import ORIGIN, SESSION_A, World

ITEM = "gh:Keeper-Dating/algo#7"


def _steps(world: World, *needs: str) -> list[int]:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": ITEM, "title": "PR 7", "sessions": [SESSION_A]}, headers=world.agent())
    return [
        agent.post("/api/steps", json={"item_key": ITEM, "need": need, "ask": "Review"}, headers=world.agent()).json()["step"]["id"]
        for need in needs
    ]


def _start(world: World, step_id: int) -> dict:
    response = world.client.post(f"/api/steps/{step_id}/timer/start", headers=world.fela())
    assert response.status_code == 200, response.text
    return response.json()


def _spans(world: World) -> list[tuple[int, str | None]]:
    conn = sqlite3.connect(world.db_path)
    try:
        return conn.execute("SELECT step_id, ended_by FROM time_spans ORDER BY id").fetchall()
    finally:
        conn.close()


def _state(world: World) -> dict:
    return world.client.get("/api/state").json()


def test_a_step_starts_paused_until_fela_presses_play(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    assert world.client.post(f"/api/steps/{step}/active", headers=world.fela()).status_code == 200
    assert _spans(world) == []
    assert _state(world)["timer"] is None


def test_play_starts_the_timer_and_the_header_shows_it(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    assert _start(world, step) == {"started": True}
    assert _start(world, step) == {"started": False}
    state = _state(world)
    assert state["timer"]["step_id"] == step and state["timer"]["item_title"] == "PR 7"
    shown = next(entry for entry in state["queue"] + state["ready_next"] if entry["id"] == step)
    assert shown["timer"]["started_at"]
    item = next(entry for entry in state["items"] if entry["key"] == ITEM)
    assert item["time_spent"]["started_at"] == state["timer"]["started_at"]


def test_play_focuses_the_step(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    assert _state(world)["queue"][0]["fela_on_it"] is False
    _start(world, step)
    assert _state(world)["queue"][0]["fela_on_it"] is True
    agent = TestClient(world.client.app, base_url=ORIGIN)
    assert agent.post(f"/api/steps/{step}/done", json={}, headers=world.agent()).status_code == 409


def test_one_timer_runs_at_a_time(world: World) -> None:
    first, second = _steps(world, "review@a1", "reply:b")
    _start(world, first)
    _start(world, second)
    assert _spans(world) == [(first, "switch"), (second, None)]


def test_pause_then_play(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    _start(world, step)
    assert world.client.post(f"/api/steps/{step}/timer/pause", headers=world.fela()).status_code == 200
    assert _state(world)["timer"] is None
    assert next(entry for entry in _state(world)["queue"] if entry["id"] == step)["timer"]["started_at"] is None
    assert _start(world, step) == {"started": True}
    assert world.client.post(f"/api/steps/{step}/timer/pause", headers=world.fela()).status_code == 200
    assert world.client.post(f"/api/steps/{step}/timer/pause", headers=world.fela()).status_code == 409
    assert _spans(world) == [(step, "pause"), (step, "pause")]


def test_done_and_hand_off_stop_the_timer(world: World) -> None:
    done, handed = _steps(world, "review@a1", "reply:b")
    _start(world, done)
    world.client.post(f"/api/steps/{done}/done", json={}, headers=world.fela())
    _start(world, handed)
    sent = world.client.post(f"/api/steps/{handed}/hand-off", json={"text": "Do A"}, headers=world.fela())
    assert sent.status_code == 200
    assert _spans(world) == [(done, "done"), (handed, "hand_off")]
    assert _state(world)["timer"] is None
    assert world.client.post(f"/api/steps/{handed}/timer/start", headers=world.fela()).status_code == 409


def test_the_item_total_adds_its_steps_time(world: World) -> None:
    first, second = _steps(world, "review@a1", "reply:b")
    _start(world, first)
    _start(world, second)
    conn = sqlite3.connect(world.db_path)
    with conn:
        conn.execute("UPDATE time_spans SET started_at = '2026-10-06T07:00:00Z', ended_at = '2026-10-06T07:10:00Z' WHERE step_id = ?", (first,))
        conn.execute("UPDATE time_spans SET started_at = '2026-10-06T07:10:00Z' WHERE step_id = ?", (second,))
    conn.close()
    state = _state(world)
    item = next(entry for entry in state["items"] if entry["key"] == ITEM)
    assert item["time_spent"] == {"seconds": 600, "started_at": "2026-10-06T07:10:00Z"}
    assert state["timer"]["seconds"] == 600 and state["timer"]["started_at"] == "2026-10-06T07:10:00Z"


def test_only_fela_starts_a_timer(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    agent = TestClient(world.client.app, base_url=ORIGIN)
    refused = agent.post(f"/api/steps/{step}/timer/start", headers=world.agent())
    assert refused.status_code == 403
