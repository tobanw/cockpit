from __future__ import annotations

import subprocess
from dataclasses import replace
from datetime import UTC, datetime

import pytest
from fastapi.testclient import TestClient

from cockpit import config, db, questions, sessions
from tests.conftest import ORIGIN, SESSION_A, SESSION_B, World, make_session

NEED_A = f"question:{SESSION_A}:2026-10-04T09:00:00Z"


@pytest.fixture(autouse=True)
def last_words(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(questions, "last_message", lambda session_id: "Commit abc1234f has A.\n\nWhich one?")


def agent(world: World) -> TestClient:
    return TestClient(world.client.app, base_url=ORIGIN)


def sync(world: World) -> None:
    conn = db.connect(world.db_path)
    try:
        questions.sync(conn, world.cache.sessions, datetime.now(UTC))
    finally:
        conn.close()


def state(world: World) -> dict:
    return world.client.get("/api/state").json()


def put_item(world: World, key: str, sessions: list[str]) -> None:
    response = agent(world).put("/api/items", json={"key": key, "title": key, "sessions": sessions}, headers=world.agent())
    assert response.status_code == 200, response.text


def steps(world: World) -> list[tuple]:
    conn = db.connect(world.db_path)
    try:
        return conn.execute("SELECT id, need, status, withdrawn_at IS NOT NULL, ask FROM steps ORDER BY id").fetchall()
    finally:
        conn.close()


def test_a_session_s_question_is_a_ranked_step_on_its_item(world: World) -> None:
    put_item(world, "note:a", [SESSION_A])
    sync(world)
    sync(world)
    board = state(world)
    assert board["waiting_sessions"] == []
    [step] = board["queue"]
    assert step["item"]["key"] == "note:a"
    assert step["need"] == NEED_A
    assert step["ask"] == "Pick A or B"
    assert step["why"] == 'Session "session 1111" stopped to ask you this and waits for your answer.'
    assert step["body"] == "> Commit abc1234f has A.\n>\n> Which one?"
    assert step["target"]["session_id"] == SESSION_A
    assert (step["score"], step["reasons"], step["updated_by"]) == (70, ["question for you"], "cockpit")


def test_a_session_without_an_item_gets_one_of_its_own(world: World) -> None:
    sync(world)
    [step] = state(world)["queue"]
    assert step["item"]["key"] == f"session:{SESSION_A}"
    assert step["item"]["title"] == "session 1111"
    assert step["item"]["sessions"] == [SESSION_A]


def test_covered_sessions_dialogs_and_the_sweep_get_no_question_step(world: World) -> None:
    sweep = "33333333-3333-4333-8333-333333333333"
    dialog = replace(make_session(SESSION_B, pid=101, state="working"), job_state="working", tempo="blocked")
    world.cache.sessions = [make_session(SESSION_A, pid=None), dialog, replace(make_session(sweep, pid=None), name="Cockpit sweep")]
    put_item(world, "note:a", [SESSION_A])
    response = agent(world).post(
        "/api/steps", json={"item_key": "note:a", "need": "merge", "ask": "Merge it", "answers": ["Merge it"]}, headers=world.agent()
    )
    assert response.status_code == 200, response.text
    sync(world)
    assert [need for _, need, *_ in steps(world)] == ["merge"]
    assert [session["session_id"] for session in state(world)["waiting_sessions"]] == [SESSION_B]


def test_a_session_s_question_goes_on_the_step_the_user_handed_it(world: World) -> None:
    """SPEC NEXT-37: the user asked on the step, so the session's answer comes back there."""
    put_item(world, "note:a", [SESSION_A])
    put = agent(world).post(
        "/api/steps", json={"item_key": "note:a", "need": "complete", "ask": "Is this task done?"}, headers=world.agent()
    ).json()["step"]
    handed = world.client.post(f"/api/steps/{put['id']}/hand-off", json={"text": "Which judge is pinned?"},
                               headers=world.user())
    assert handed.status_code == 200, handed.text
    conn = db.connect(world.db_path)
    conn.execute("UPDATE messages SET sent_at = '2026-10-04T08:00:00Z' WHERE step_id = ?", (put["id"],))
    conn.commit()
    conn.close()
    sync(world)
    sync(world)
    [(step_id, need, status, withdrawn, ask)] = steps(world)
    assert (step_id, need, status, withdrawn, ask) == (put["id"], "complete", "open", 0, "Pick A or B")
    [step] = state(world)["queue"]
    assert step["id"] == put["id"] and step["body"] == "> Commit abc1234f has A.\n>\n> Which one?"


def test_a_status_note_makes_no_question_step_and_withdraws_an_open_one(world: World, monkeypatch) -> None:
    sync(world)
    assert len(state(world)["queue"]) == 1
    note = "Nothing else has changed. Step 105, the approval to close the tickets, is in Sam's queue waiting for their answer."
    monkeypatch.setattr(questions, "last_message", lambda session_id: note)
    sync(world)
    assert state(world)["queue"] == []
    assert steps(world)[0][2:4] == ("open", True)


def test_a_message_asks_when_it_ends_in_a_question_or_says_what_input_it_needs() -> None:
    assert questions.asks_in("Commit abc1234f has A.\n\nWhich one?")
    assert questions.asks_in("Which one do you want?\n\n1. Keep the export\n2. Drop it")
    assert questions.asks_in("Shall I merge **now?**")
    assert questions.asks_in("The migration is ready.\n\nneeds input: Sam's go-ahead to run it on staging.")
    assert not questions.asks_in("Was it the cache? No, the index.\n\nNext I post the comments.")
    assert not questions.asks_in("Done:\n- the fix\n- the test")
    assert not questions.asks_in("")


def test_user_s_reply_closes_the_question_once_the_session_moves_on(world: World) -> None:
    sync(world)
    [step] = state(world)["queue"]
    conn = db.connect(world.db_path)
    conn.execute(
        "INSERT INTO messages (author, session_id, step_id, text, state, created_at) VALUES ('user', ?, ?, 'A', 'sent', ?)",
        (SESSION_A, step["id"], db.now_iso()),
    )
    conn.close()
    sync(world)
    assert steps(world)[0][2] == "open"
    world.cache.sessions = [make_session(SESSION_A, pid=101, state="working")]
    sync(world)
    assert steps(world)[0][2:4] == ("done", False)
    assert [closed["id"] for closed in state(world)["closed_recently"]["steps"]] == [step["id"]]


def test_a_question_the_session_dropped_is_withdrawn_and_its_next_one_comes_back(world: World) -> None:
    sync(world)
    world.cache.sessions = [make_session(SESSION_A, pid=101, state="working")]
    sync(world)
    assert steps(world)[0][2:4] == ("open", True)
    assert state(world)["queue"] == []
    world.cache.sessions = [replace(make_session(SESSION_A, pid=None), needs="pick C", updated_at="2026-10-04T10:00:00Z")]
    sync(world)
    [step] = state(world)["queue"]
    assert (step["ask"], step["need"]) == ("Pick C", f"question:{SESSION_A}:2026-10-04T10:00:00Z")


def test_a_question_stays_open_while_its_session_is_stopped(world: World) -> None:
    # Cockpit's idle stop (SPEC SESSION-15) stops a session that waits an hour for the user's answer.
    sync(world)
    [step] = state(world)["queue"]
    world.cache.sessions = [make_session(SESSION_A, pid=None, state="stopped")]
    sync(world)
    assert [entry["id"] for entry in state(world)["queue"]] == [step["id"]]
    response = world.client.post(
        f"/api/steps/{step['id']}/hand-off", json={"text": "Take A", "session_id": SESSION_A}, headers=world.user()
    )
    assert response.status_code == 200, response.text
    assert [entry["id"] for entry in state(world)["with_agents"]] == [step["id"]]


def test_an_unanswered_question_user_is_on_stays_until_they_pause(world: World) -> None:
    sync(world)
    [step] = state(world)["queue"]
    world.client.post(f"/api/steps/{step['id']}/timer/start", headers=world.user())
    world.cache.sessions = [make_session(SESSION_A, pid=101, state="working")]
    sync(world)
    assert [entry["id"] for entry in state(world)["queue"]] == [step["id"]]
    world.client.post(f"/api/steps/{step['id']}/timer/pause", headers=world.user())
    sync(world)
    assert state(world)["queue"] == []


def test_a_result_to_read_leaves_the_session_s_question_a_step(world: World) -> None:
    """SPEC VIEW-2: a read step asks nothing, so it neither covers nor replaces the session's question."""
    put_item(world, "note:a", [SESSION_A])
    response = agent(world).post(
        "/api/steps",
        json={"item_key": "note:a", "need": "read:result", "ask": "Read: round 1 is scored", "session_id": SESSION_A},
        headers=world.agent(),
    )
    assert response.status_code == 200, response.text
    sync(world)
    sync(world)
    assert sorted(step["need"] for step in state(world)["queue"]) == [NEED_A, "read:result"]


def test_a_step_that_names_the_session_replaces_its_question(world: World) -> None:
    put_item(world, "note:a", [SESSION_A])
    sync(world)
    put_item(world, "note:b", [])
    response = agent(world).post(
        "/api/steps",
        json={"item_key": "note:b", "need": "decide", "ask": "Pick A or B for the export", "session_id": SESSION_A},
        headers=world.agent(),
    )
    assert response.status_code == 200, response.text
    sync(world)
    assert [step["ask"] for step in state(world)["queue"]] == ["Pick A or B for the export"]


def test_a_step_on_an_archived_item_leaves_the_session_s_question_open(world: World) -> None:
    put_item(world, "note:b", [])
    response = agent(world).post(
        "/api/steps",
        json={"item_key": "note:b", "need": "decide", "ask": "Pick A or B for the export", "session_id": SESSION_A},
        headers=world.agent(),
    )
    assert response.status_code == 200, response.text
    conn = db.connect(world.db_path)
    conn.execute("UPDATE items SET archived = 1 WHERE key = 'note:b'")
    conn.close()
    sync(world)
    [step] = state(world)["queue"]
    rewrite = {"item_id": step["item_id"], "need": NEED_A, "ask": "Keep the export?", "answers": ["Keep it", "Drop it"]}
    assert agent(world).post("/api/steps", json=rewrite, headers=world.agent()).status_code == 200
    sync(world)
    [step] = state(world)["queue"]
    assert (step["ask"], [answer["text"] for answer in step["answers"]]) == ("Keep the export?", ["Keep it", "Drop it"])


def test_the_sweep_rewrites_the_question_in_place_and_a_dismissed_one_stays_closed(world: World) -> None:
    sync(world)
    [step] = state(world)["queue"]
    rewrite = {"item_id": step["item_id"], "need": NEED_A, "ask": "Keep the export?", "answers": ["Keep it", "Drop it"]}
    assert agent(world).post("/api/steps", json=rewrite, headers=world.agent()).status_code == 200
    sync(world)
    [step] = state(world)["queue"]
    assert (step["ask"], [answer["text"] for answer in step["answers"]]) == ("Keep the export?", ["Keep it", "Drop it"])
    assert agent(world).post(f"/api/steps/{step['id']}/dismiss", json={}, headers=world.agent()).status_code == 200
    sync(world)
    assert [(need, status) for _, need, status, *_ in steps(world)] == [(NEED_A, "dismissed")]


def test_a_handed_off_question_leaves_the_session_s_next_question_to_a_new_step(world: World) -> None:
    sync(world)
    [step] = state(world)["queue"]
    world.client.post(f"/api/steps/{step['id']}/hand-off", json={"text": "Keep it"}, headers=world.user())
    world.cache.sessions = [replace(make_session(SESSION_A, pid=None), needs="pick C", updated_at="2026-10-04T10:00:00Z")]
    sync(world)
    board = state(world)
    assert [entry["id"] for entry in board["with_agents"]] == [step["id"]]
    assert [entry["ask"] for entry in board["queue"]] == ["Pick C"]


def test_the_ask_and_why_keep_to_the_limits_and_leave_ids_out() -> None:
    session = make_session(SESSION_A, pid=None)
    long = replace(session, needs="decide " + "whether to keep the export " * 8)
    assert len(questions._ask(long)) <= 120
    assert questions._ask(long).endswith("…")
    assert questions._ask(replace(session, needs="merge abc1234f")) == 'Answer session "session 1111"'
    assert questions._ask(replace(session, needs="")) == 'Answer session "session 1111"'
    assert questions._why(replace(session, name="fix 0123abcd")) == "A session stopped to ask you this and waits for your answer."


def test_a_failed_listing_is_marked_so_questions_are_left_alone(monkeypatch: pytest.MonkeyPatch) -> None:
    def fail(account: config.Account, warnings: list[str]) -> list:
        raise subprocess.CalledProcessError(1, ["claude", "agents"])

    monkeypatch.setattr(sessions, "list_account", fail)
    cache = sessions.SessionCache(config.ACCOUNTS, dict)
    listing = cache.snapshot(wait=False)
    assert listing.sessions == []
    assert listing.failed
