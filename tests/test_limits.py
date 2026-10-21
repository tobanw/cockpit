from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

import pytest

from cockpit import accounts, config, db, limits, store
from cockpit.sessions import LimitStop
from tests.conftest import SESSION_A, SESSION_B, World, make_session

NOW = datetime.now(UTC).replace(microsecond=0)
STOP_A = (NOW - timedelta(minutes=40)).strftime("%Y-%m-%dT%H:%M:%S.201Z")
STOP_B = (NOW - timedelta(minutes=30)).strftime("%Y-%m-%dT%H:%M:%S.512Z")


@pytest.fixture(autouse=True)
def signed_in(claude_accounts: tuple[config.Account, config.Account]) -> None:
    """The personal account's state file names the address its usage records come under."""
    claude_accounts[0].state.parent.mkdir(parents=True, exist_ok=True)
    claude_accounts[0].state.write_text(json.dumps({"oauthAccount": {"emailAddress": "a@example.test"}}))


@pytest.fixture(autouse=True)
def stopped(monkeypatch: pytest.MonkeyPatch) -> dict[str, LimitStop]:
    stops = {SESSION_A: LimitStop(at=STOP_A, resets=None), SESSION_B: LimitStop(at=STOP_B, resets=None)}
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
        readings = accounts.readings(accounts.in_use(config.ACCOUNTS, []), world.claude_rate_limits)
        return limits.sync(conn, world.cache.sessions, readings, NOW, world.checkout.parent)
    finally:
        conn.close()


def steps(world: World) -> list[dict]:
    conn = db.connect(world.db_path)
    try:
        return db.rows(conn.execute("SELECT * FROM steps").fetchall())
    finally:
        conn.close()


def messages(world: World) -> list[dict]:
    conn = db.connect(world.db_path)
    try:
        return db.rows(conn.execute("SELECT * FROM messages ORDER BY id").fetchall())
    finally:
        conn.close()


def test_sessions_the_limit_stopped_wait_without_a_step_while_usage_is_spent(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None), make_session(SESSION_B, pid=101)]
    spent(world)
    assert sync(world) == []
    assert sync(world) == []
    assert steps(world) == []
    assert messages(world) == []


def test_once_a_call_goes_through_each_stopped_session_is_told_to_continue_once(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None), make_session(SESSION_B, pid=101)]
    spent(world)
    sync(world)
    usage(world, NOW - timedelta(minutes=2), 6, NOW + timedelta(days=6))
    sent = sync(world)
    assert len(sent) == 2
    told = messages(world)
    assert [message["session_id"] for message in told] == [SESSION_A, SESSION_B]
    assert {message["author"] for message in told} == {"cockpit"}
    assert {message["step_id"] for message in told} == {None}
    assert told[0]["text"].startswith(f"Claude's usage works again: a call went through at {NOW - timedelta(minutes=2):%H:%M} UTC.")
    assert sync(world) == []
    assert len(messages(world)) == 2
    assert steps(world) == []


def test_sessions_that_did_not_stop_on_the_limit_are_not_told(world: World, stopped: dict) -> None:
    del stopped[SESSION_B]
    world.cache.sessions = [make_session(SESSION_B, pid=None), make_session(SESSION_A, pid=101, state="working")]
    usage(world, NOW - timedelta(minutes=2), 6, NOW + timedelta(days=6))
    assert sync(world) == []


def test_a_reset_of_the_used_up_window_counts_as_usage_back(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None)]
    usage(world, NOW - timedelta(minutes=45), 100, NOW - timedelta(minutes=1))
    [message_id] = sync(world)
    assert messages(world)[0]["text"].startswith("Claude's usage works again: the limit has reset.")
    assert message_id == messages(world)[0]["id"]


def test_a_record_from_before_the_first_stop_is_no_sign_of_usage(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None), make_session(SESSION_B, pid=101)]
    usage(world, NOW - timedelta(hours=1), 40, NOW + timedelta(days=3))
    assert sync(world) == []


def test_a_message_after_the_stop_means_the_session_no_longer_waits(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None), make_session(SESSION_B, pid=101)]
    spent(world)
    conn = db.connect(world.db_path)
    try:
        store.create_message(conn, "user", "should work again now", {"session_id": SESSION_A}, world.checkout.parent)
    finally:
        conn.close()
    usage(world, NOW - timedelta(minutes=1), 3, NOW + timedelta(days=6))
    assert len(sync(world)) == 1
    assert [message["session_id"] for message in messages(world)] == [SESSION_A, SESSION_B]


def test_unreadable_usage_counts_as_not_back(world: World, caplog: pytest.LogCaptureFixture) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None)]
    world.claude_rate_limits.write_text("{not json")
    assert sync(world) == []
    assert "reading Claude usage" in caplog.text


def test_a_session_wakes_at_the_reset_its_stop_names_without_a_new_record(world: World, stopped) -> None:
    # The last record said 99 %, taken before the stop: no record can come while every session waits.
    usage(world, NOW - timedelta(hours=2), 99, NOW + timedelta(days=3))
    world.cache.sessions = [make_session(SESSION_A, pid=None)]
    stopped[SESSION_A] = LimitStop(at=STOP_A, resets=NOW + timedelta(minutes=5))
    assert sync(world) == []
    stopped[SESSION_A] = LimitStop(at=STOP_A, resets=NOW - timedelta(minutes=1))
    assert len(sync(world)) == 1
    assert "the limit it stopped on ended at" in messages(world)[0]["text"]
