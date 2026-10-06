from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

import pytest

from cockpit import db, limits, store
from tests.conftest import SESSION_A, SESSION_B, World, make_session

NOW = datetime.now(UTC).replace(microsecond=0)
STOP_A = (NOW - timedelta(minutes=40)).strftime("%Y-%m-%dT%H:%M:%S.201Z")
STOP_B = (NOW - timedelta(minutes=30)).strftime("%Y-%m-%dT%H:%M:%S.512Z")
LINE = "You've hit your weekly limit · resets Oct 10, 12pm (UTC)"


@pytest.fixture(autouse=True)
def stopped(monkeypatch: pytest.MonkeyPatch) -> dict[str, tuple[str, str]]:
    stops = {SESSION_A: (LINE, STOP_A), SESSION_B: (LINE, STOP_B)}
    monkeypatch.setattr(limits, "limit_stop", stops.get)
    return stops


def usage(world: World, captured: datetime, week: float, resets: datetime) -> None:
    world.claude_rate_limits.write_text(json.dumps({"accounts": {"a@example.test": {
        "account": {},
        "rate_limits": {"five_hour": {"used_percentage": 20, "resets_at": (NOW + timedelta(hours=2)).timestamp()},
                        "seven_day": {"used_percentage": week, "resets_at": resets.timestamp()}},
        "captured_at": captured.timestamp(),
        "session_id": SESSION_A,
        "config_dir": "/home/x/.claude",
    }}}))


def spent(world: World) -> None:
    usage(world, NOW - timedelta(minutes=45), 100, NOW + timedelta(days=3))


def sync(world: World) -> list[int]:
    conn = db.connect(world.db_path)
    try:
        return limits.sync(conn, world.cache.sessions, world.claude_rate_limits, NOW, world.checkout.parent)
    finally:
        conn.close()


def steps(world: World) -> list[dict]:
    conn = db.connect(world.db_path)
    try:
        return db.rows(conn.execute(
            "SELECT s.*, i.key FROM steps s JOIN items i ON i.id = s.item_id ORDER BY s.id"
        ).fetchall())
    finally:
        conn.close()


def messages(world: World) -> list[dict]:
    conn = db.connect(world.db_path)
    try:
        return db.rows(conn.execute("SELECT * FROM messages ORDER BY id").fetchall())
    finally:
        conn.close()


def test_one_step_names_every_session_the_limit_stopped(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None), make_session(SESSION_B, pid=101)]
    spent(world)
    assert sync(world) == []
    assert sync(world) == []
    [step] = steps(world)
    assert step["key"] == "note:claude-usage-limit"
    assert step["need"] == f"usage-limit:{STOP_A}"
    assert step["session_id"] is None
    assert step["ask"] == "Claude's usage limit stopped 2 sessions: log in to your other account, or wait for the reset?"
    assert LINE in step["why"]
    assert "- session 1111, at " in step["body"]
    assert "- session 2222, at " in step["body"]
    assert (step["score"], step["reasons"], step["updated_by"]) == (65, ["one quick action unblocks it"], "cockpit")
    assert messages(world) == []


def test_sessions_that_did_not_stop_on_the_limit_get_no_step(world: World, stopped: dict) -> None:
    del stopped[SESSION_B]
    world.cache.sessions = [make_session(SESSION_B, pid=None), make_session(SESSION_A, pid=101, state="working")]
    spent(world)
    assert sync(world) == []
    assert steps(world) == []


def test_once_a_call_goes_through_each_stopped_session_is_told_to_continue_once(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None), make_session(SESSION_B, pid=101)]
    spent(world)
    sync(world)
    usage(world, NOW - timedelta(minutes=2), 6, NOW + timedelta(days=6))
    sent = sync(world)
    assert len(sent) == 2
    [step] = steps(world)
    assert (step["status"], step["updated_by"]) == ("done", "cockpit")
    told = messages(world)
    assert [message["session_id"] for message in told] == [SESSION_A, SESSION_B]
    assert {message["author"] for message in told} == {"cockpit"}
    assert {message["step_id"] for message in told} == {step["id"]}
    assert told[0]["text"].startswith(f"Claude's usage works again: a call went through at {NOW - timedelta(minutes=2):%H:%M} UTC.")
    assert sync(world) == []
    assert len(messages(world)) == 2


def test_a_reset_of_the_used_up_window_counts_as_usage_back(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None)]
    usage(world, NOW - timedelta(minutes=45), 100, NOW - timedelta(minutes=1))
    [message_id] = sync(world)
    assert messages(world)[0]["text"].startswith("Claude's usage works again: the limit has reset.")
    assert message_id == messages(world)[0]["id"]
    assert steps(world) == []


def test_a_record_from_before_the_stop_is_no_sign_of_usage(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None)]
    usage(world, NOW - timedelta(hours=1), 40, NOW + timedelta(days=3))
    assert sync(world) == []
    assert len(steps(world)) == 1


def test_a_message_after_the_stop_takes_the_session_off_the_step(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None), make_session(SESSION_B, pid=101)]
    spent(world)
    sync(world)
    conn = db.connect(world.db_path)
    try:
        store.create_message(conn, "fela", "should work again now", {"session_id": SESSION_A}, world.checkout.parent)
    finally:
        conn.close()
    sync(world)
    [old, new] = steps(world)
    assert (old["need"], old["status"]) == (f"usage-limit:{STOP_A}", "done")
    assert (new["need"], new["status"]) == (f"usage-limit:{STOP_B}", "open")
    assert new["ask"].startswith("Claude's usage limit stopped 1 session: ")
    assert "session 1111" not in new["body"]
    conn = db.connect(world.db_path)
    try:
        store.create_message(conn, "fela", "go on", {"session_id": SESSION_B}, world.checkout.parent)
    finally:
        conn.close()
    sync(world)
    assert [step["status"] for step in steps(world)] == ["done", "done"]


def test_a_step_fela_closed_stays_closed_and_the_sessions_still_hear_when_usage_is_back(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None)]
    spent(world)
    sync(world)
    [step] = steps(world)
    conn = db.connect(world.db_path)
    try:
        store.step_action(conn, step["id"], "done", {}, "fela")
    finally:
        conn.close()
    sync(world)
    assert len(steps(world)) == 1
    usage(world, NOW - timedelta(minutes=1), 3, NOW + timedelta(days=6))
    assert len(sync(world)) == 1
    assert [message["session_id"] for message in messages(world)] == [SESSION_A]


def test_a_step_the_sweep_rewrote_is_left_as_the_sweep_wrote_it(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None)]
    spent(world)
    sync(world)
    [step] = steps(world)
    conn = db.connect(world.db_path)
    try:
        store.upsert_step(conn, {"item_id": step["item_id"], "need": step["need"], "ask": "Log in to your other Claude account"}, "agent:sweep")
    finally:
        conn.close()
    world.cache.sessions = [make_session(SESSION_A, pid=None), make_session(SESSION_B, pid=101)]
    sync(world)
    [step] = steps(world)
    assert step["ask"] == "Log in to your other Claude account"


def test_unreadable_usage_counts_as_not_back(world: World, caplog: pytest.LogCaptureFixture) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None)]
    world.claude_rate_limits.write_text("{not json")
    assert sync(world) == []
    assert len(steps(world)) == 1
    assert "reading Claude usage" in caplog.text
