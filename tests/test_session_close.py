"""The sweeper closes a live session it judged done (SPEC SESSION-13; the user on step 258 of item 130)."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

from fastapi.testclient import TestClient

from cockpit import cli, db
from cockpit.sessions import Session
from tests.conftest import ORIGIN, SESSION_A, SESSION_B, World, make_session

REASON = {"reason": "PR merged on 10-09; nothing left on its item"}


def idle(cwd: Path, **changes) -> Session:
    """A live background session whose turn ended long ago, with nothing running in it."""
    session = replace(
        make_session(SESSION_A, pid=4242, state="done", cwd=str(cwd)),
        status="idle", tempo="idle", job_state="done", updated_at="2026-10-06T10:42:09.159Z",
    )
    return replace(session, **changes)


def close(world: World, as_: str = "sweep", session_id: str = SESSION_A):
    agent = TestClient(world.client.app, base_url=ORIGIN)
    return agent.post(f"/api/sessions/{session_id}/close", json=REASON, headers=world.agent(as_))


def stops(world: World, session: Session) -> None:
    """The fake `claude`: a stop leaves the session without a process."""
    world.cache.sessions = [session]

    def runner(args, cwd):
        if args[1] == "stop":
            world.cache.sessions = [replace(session, pid=None, status="")]
        return world.runner(args, cwd)

    world.deliverer.run = runner


def events(world: World) -> list[dict]:
    conn = db.connect(world.db_path)
    try:
        return db.rows(conn.execute("SELECT * FROM events WHERE kind = 'session.closed'").fetchall())
    finally:
        conn.close()


def test_the_sweeper_closes_an_idle_session_and_records_why(world: World, tmp_path: Path) -> None:
    stops(world, idle(tmp_path, in_flight=["artifact_watch"]))
    response = close(world)
    assert response.status_code == 200, response.text
    assert response.json() == {"session_id": SESSION_A, "closed": True, "detail": f"stopped session {SESSION_A[:8]}"}
    assert [args for args, _ in world.runner.calls] == [["claude", "stop", SESSION_A[:8]]]
    [event] = events(world)
    assert event["actor"] == "agent:sweep"
    assert event["data"] == {
        "session_id": SESSION_A, "reason": REASON["reason"], "idle_since": "2026-10-06T10:42:09.159Z",
        "in_flight": ["artifact_watch"],
    }


def test_only_the_sweeper_closes_sessions(world: World, tmp_path: Path) -> None:
    stops(world, idle(tmp_path))
    assert close(world, as_="algo-fix").status_code == 403
    page = world.client.post(f"/api/sessions/{SESSION_A}/close", json=REASON, headers=world.user())
    assert page.status_code == 403
    assert world.runner.calls == []


def test_a_stopped_session_is_left_as_it_is(world: World, tmp_path: Path) -> None:
    stops(world, idle(tmp_path, pid=None, status=""))
    response = close(world)
    assert response.json() == {"session_id": SESSION_A, "closed": False, "detail": f"session {SESSION_A[:8]} was already stopped"}
    assert world.runner.calls == [] and events(world) == []


def test_cockpit_keeps_a_session_running_while_something_in_it_runs_or_waits(world: World, tmp_path: Path) -> None:
    for changes, why in (
        ({"name": "Cockpit sweep"}, "the sweeper closes other sessions, not itself"),
        ({"job_state": ""}, "it is not a background session"),
        ({"state": "working", "status": "busy", "tempo": "active", "job_state": "working"}, "its turn is under way"),
        ({"job_state": "working", "tempo": "blocked"}, "a dialog in its terminal waits for an answer"),
        ({"status": "busy", "in_flight": ["local_agent"]}, "a subagent it started still runs"),
    ):
        stops(world, idle(tmp_path, **changes))
        response = close(world)
        assert response.status_code == 409, changes
        assert response.json()["detail"] == f"Cockpit keeps session {SESSION_A[:8]} running: {why}"
    assert world.runner.calls == []


def test_an_open_step_or_a_waiting_message_keeps_the_session_running(world: World, tmp_path: Path) -> None:
    stops(world, idle(tmp_path))
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": "note:x", "title": "X", "sessions": [SESSION_A]}, headers=world.agent())
    step = agent.post("/api/steps", json={"item_key": "note:x", "need": "decide", "ask": "A or B?"}, headers=world.agent())
    assert close(world).json()["detail"] == f"Cockpit keeps session {SESSION_A[:8]} running: 1 open step on Cockpit goes to it"
    agent.post(f"/api/steps/{step.json()['step']['id']}/withdraw", json={}, headers=world.agent())
    conn = db.connect(world.db_path)
    try:
        with db.transaction(conn):
            conn.execute(
                "INSERT INTO messages (author, text, session_id, state, as_prompt, waits_since, created_at)"
                " VALUES ('user', 'Go with A', ?, 'queued', 1, '2026-10-13T09:00:00Z', '2026-10-13T09:00:00Z')",
                (SESSION_A,),
            )
    finally:
        conn.close()
    assert close(world).json()["detail"] == f"Cockpit keeps session {SESSION_A[:8]} running: a message to it waits or is being sent"
    assert world.runner.calls == []


def test_cockpit_get_lists_the_idle_sessions_the_sweeper_may_close(world: World, tmp_path: Path) -> None:
    working = replace(
        make_session(SESSION_B, pid=7, state="working", cwd=str(tmp_path)),
        status="busy", tempo="active", job_state="working", updated_at="2026-10-06T10:42:09.159Z",
    )
    world.cache.sessions = [idle(tmp_path, name="Nameer asks", in_flight=["artifact_watch"]), working]
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": "note:x", "title": "Final Judge hand-over", "sessions": [SESSION_A]}, headers=world.agent())
    state = world.client.get("/api/state").json()
    text = cli.summary(state)
    item_id = state["items"][0]["id"]
    assert f"  {SESSION_A[:8]} Nameer asks [{SESSION_A}], done, last change " in text
    assert f"; background: artifact_watch; items: {item_id} Final Judge hand-over" in text
    assert SESSION_B not in text.split("Sessions idle over an hour")[1].split("Items by who holds the ball")[0]
    entries = {entry["session_id"]: entry for entry in state["sessions"]}
    assert entries[SESSION_A]["close_refusal"] is None
    assert entries[SESSION_B]["close_refusal"] == "its turn is under way"
