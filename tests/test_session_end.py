from __future__ import annotations

import json
import sqlite3
from dataclasses import replace
from pathlib import Path

from fastapi.testclient import TestClient

from cockpit import store
from tests.conftest import ORIGIN, SESSION_A, World

ITEM = "gh:Keeper-Dating/algo#9"


def _step(world: World, need: str, session_id: str | None = SESSION_A) -> int:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": ITEM, "title": "PR 9"}, headers=world.agent())
    body = {"item_key": ITEM, "need": need, "ask": "Review", "session_id": session_id}
    response = agent.post("/api/steps", json=body, headers=world.agent())
    assert response.status_code == 200, response.text
    return response.json()["step"]["id"]


def _done(world: World, step_id: int) -> dict:
    response = world.client.post(f"/api/steps/{step_id}/done", json={}, headers=world.fela())
    assert response.status_code == 200, response.text
    return response.json()


def _ended_events(world: World) -> list[dict]:
    conn = sqlite3.connect(world.db_path)
    try:
        rows = conn.execute("SELECT data FROM events WHERE kind = 'session.ended' ORDER BY id").fetchall()
    finally:
        conn.close()
    return [json.loads(data) for (data,) in rows]


def test_done_on_the_last_open_step_deletes_the_session(world: World) -> None:
    step = _done(world, _step(world, "review"))
    assert world.runner.calls == [(["claude", "rm", SESSION_A[:8]], Path.home())]
    assert step["status"] == "done"
    assert step["session_end"] == {"name": "session 1111", "how": "deleted", "other_steps": 0, "detail": ""}
    assert _ended_events(world) == [{"session_id": SESSION_A, "how": "deleted", "detail": ""}]


def test_done_keeps_a_session_that_has_other_open_steps(world: World) -> None:
    first = _step(world, "review")
    _step(world, "decide")
    step = _done(world, first)
    assert world.runner.calls == []
    assert step["session_end"] == {"name": "session 1111", "how": "kept", "other_steps": 1, "detail": ""}
    assert _ended_events(world) == []


def test_done_ends_the_items_session_for_a_step_without_its_own(world: World) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": ITEM, "title": "PR 9", "sessions": [SESSION_A]}, headers=world.agent())
    step = _done(world, _step(world, "review", session_id=None))
    assert world.runner.calls == [(["claude", "rm", SESSION_A[:8]], Path.home())]
    assert step["session_end"]["how"] == "deleted"


def test_a_step_that_targets_the_session_through_its_item_keeps_it(world: World) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    other = {"key": "gh:Keeper-Dating/algo#10", "title": "PR 10", "sessions": [SESSION_A]}
    agent.put("/api/items", json=other, headers=world.agent())
    agent.post("/api/steps", json={"item_key": other["key"], "need": "merge", "ask": "Merge"}, headers=world.agent())
    step = _done(world, _step(world, "review"))
    assert world.runner.calls == []
    assert step["session_end"]["how"] == "kept"


def test_refused_rm_stops_a_live_session_and_says_why(world: World) -> None:
    world.cache.sessions = [replace(world.cache.sessions[0], pid=4242)]
    world.runner.returncode = 1
    world.runner.output = "worktree has unpushed commits"
    step = _done(world, _step(world, "review"))
    # The fake runner fails every call, so the stop fails too and the page hears that ending failed.
    assert [args for args, _ in world.runner.calls] == [["claude", "rm", SESSION_A[:8]], ["claude", "stop", SESSION_A[:8]]]
    assert step["session_end"]["how"] == "failed"
    assert "claude stop exited 1" in step["session_end"]["detail"]


def test_refused_rm_on_a_stopped_session_leaves_it_stopped(world: World) -> None:
    world.runner.returncode = 1
    world.runner.output = "worktree has unpushed commits"
    step = _done(world, _step(world, "review"))
    assert [args for args, _ in world.runner.calls] == [["claude", "rm", SESSION_A[:8]]]
    assert step["session_end"]["how"] == "stopped"
    assert "unpushed commits" in step["session_end"]["detail"]


def test_a_session_in_cockpits_spec_checkout_is_only_stopped(world: World) -> None:
    world.cache.sessions = [replace(world.cache.sessions[0], pid=4242, worktree=str(world.spec_repo))]
    step = _done(world, _step(world, "review"))
    assert [args for args, _ in world.runner.calls] == [["claude", "stop", SESSION_A[:8]]]
    assert step["session_end"] == {
        "name": "session 1111", "how": "stopped", "other_steps": 0,
        "detail": "its folder is Cockpit's spec checkout, which claude rm would delete",
    }


def test_an_agents_done_leaves_the_session_running(world: World) -> None:
    step_id = _step(world, "review")
    agent = TestClient(world.client.app, base_url=ORIGIN)
    response = agent.post(f"/api/steps/{step_id}/done", json={}, headers=world.agent())
    assert response.status_code == 200, response.text
    assert world.runner.calls == []
    assert "session_end" not in response.json()


def test_dismiss_leaves_the_session_running(world: World) -> None:
    step_id = _step(world, "review")
    response = world.client.post(f"/api/steps/{step_id}/dismiss", json={}, headers=world.fela())
    assert response.status_code == 200, response.text
    assert world.runner.calls == []


def test_done_without_a_session_ends_nothing(world: World) -> None:
    step = _done(world, _step(world, "review", session_id=None))
    assert world.runner.calls == []
    assert step["session_end"] is None


def test_done_never_ends_the_sweep(world: World) -> None:
    world.cache.sessions = [replace(world.cache.sessions[0], name=store.SWEEP_SESSION_NAME)]
    step = _done(world, _step(world, "review"))
    assert world.runner.calls == []
    assert step["session_end"] is None
