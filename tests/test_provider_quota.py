"""A message to a session whose provider is out of quota waits, and the task asks what to do (SPEC SESSION-32)."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

import pytest

from cockpit import config, db, delivery, provider_quota, store
from cockpit.codex_agent import CodexError
from tests import test_agent_switching
from tests.test_acp_agent import idle, wait_until
from tests.test_agent_switching import working_session
from tests.test_api import put_item
from tests.test_codex_agent import finish
from tests.test_next_turn_options import post

four = test_agent_switching.four  # the fixture of all four agents
NOTICE = ("⚠ Individual quota reached. Please upgrade your subscription to increase your limits."
          " Resets in 82h42m33s.")


def one(world, sql: str, *args):
    conn = db.connect(world.db_path)
    try:
        return db.row(conn.execute(sql, args).fetchone())
    finally:
        conn.close()


def message(world, message_id: int) -> dict:
    return one(world, "SELECT * FROM messages WHERE id = ?", message_id)


def card(world) -> dict | None:
    return one(world, "SELECT * FROM steps WHERE need LIKE 'quota:%' AND status = 'open' AND withdrawn_at IS NULL")


def sync(world, now: datetime | None = None, reading=None) -> None:
    conn = db.connect(world.db_path)
    try:
        provider_quota.sync(conn, world.deliverer.enabled_providers, now or datetime.now(UTC), reading,
                            config.setup().checkouts)
    finally:
        conn.close()


def due(world, now: datetime) -> list[int]:
    conn = db.connect(world.db_path)
    try:
        return delivery.waiting_due(conn, world.cache.sessions, now)
    finally:
        conn.close()


def run_out(world, session_id: str, notice: str = NOTICE, table: str = "acp_sessions", state: str = "done") -> None:
    """The session's last turn ended on its quota."""
    conn = db.connect(world.db_path)
    try:
        at = db.now_iso_ms()
        conn.execute(f"UPDATE {table} SET state = ?, detail = ?, updated_at = ? WHERE session_id = ?",
                     (state, notice, at, session_id))
        conn.execute("INSERT INTO session_turns (session_id, started_at, ended_at, reply) VALUES (?, ?, ?, ?)",
                     (session_id, at, at, notice))
    finally:
        conn.close()


def say(world, session_id: str, text: str, **target) -> dict:
    return post(world, text, {"session_id": session_id, **target})


@pytest.fixture
def task(world, four):
    """A task with an idle Gemini session, with the other agents free."""
    item = put_item(world)
    return item, working_session(world, four, "gemini", item)


@pytest.mark.parametrize("text, wait", [
    (NOTICE, timedelta(hours=82, minutes=42, seconds=33)),
    ("I read it.\n⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset."
     " Resets in 3h26m42s.", timedelta(hours=3, minutes=26, seconds=42)),
    ("⚠ Individual quota reached. Resets in 2d3h.", timedelta(days=2, hours=3)),
    ('The log said "⚠ Individual quota reached. Resets in 82h." and I fixed the parser.', None),
    ("Individual quota reached", None),
])
def test_antigravity_s_notice_says_when_the_quota_returns(text, wait) -> None:
    at = datetime(2026, 12, 11, 16, 14, tzinfo=UTC)
    assert provider_quota.returns_at("gemini", text, at) == (None if wait is None else at + wait)


def test_codex_s_notice_says_when_the_quota_returns() -> None:
    at = datetime(2026, 12, 11, 16, 14, tzinfo=UTC)
    dated = ("You’ve hit your usage limit. Upgrade to Pro, visit https://example.com to purchase more credits or try"
             " again at Dec 14th, 2026 9:57 PM.")
    assert provider_quota.returns_at("codex", dated, at) == datetime(2026, 12, 14, 21, 57).astimezone(UTC)
    soon = (at + timedelta(hours=2)).astimezone()
    today = f"You've hit your usage limit. Try again at {soon.hour % 12 or 12}:{soon:%M %p}."
    assert provider_quota.returns_at("codex", today.replace("Try", "try"), at) == soon.astimezone(UTC)
    assert provider_quota.returns_at("codex", "You've hit your usage limit.", at) == at + timedelta(hours=1)
    assert provider_quota.returns_at("codex", "Tests pass.", at) is None


def test_a_message_waits_and_the_task_asks(world, task) -> None:
    item, session_id = task
    run_out(world, session_id)

    sent = say(world, session_id, "Please finish it")

    assert sent["state"] == "queued" and sent["quota_hold"] and sent["detail"].startswith("Held: out of quota until")
    sync(world)
    asked = card(world)
    assert asked["item_id"] == item["id"]
    assert "out of quota until" in asked["ask"]
    assert [answer["action"] for answer in asked["answers"]] == [
        "dismiss", "switch:claude", "switch:codex",
    ]
    assert message(world, sent["id"])["state"] == "queued"
    assert due(world, datetime.now(UTC)) == []


def test_two_held_messages_share_one_card(world, task) -> None:
    _, session_id = task
    run_out(world, session_id)
    say(world, session_id, "One")
    sync(world)
    first = card(world)

    say(world, session_id, "Two")
    sync(world)

    assert card(world)["id"] == first["id"]
    assert "2 messages of yours" in card(world)["body"]
    assert one(world, "SELECT COUNT(*) AS n FROM steps WHERE need LIKE 'quota:%'")["n"] == 1


def test_hold_sends_after_the_reset(world, four, task) -> None:
    _, session_id = task
    run_out(world, session_id)
    sent = say(world, session_id, "Later then")
    sync(world)
    asked = card(world)
    response = world.client.post(f"/api/steps/{asked['id']}/dismiss", json={}, headers=world.user())
    assert response.status_code == 200, response.text

    sync(world)
    assert card(world) is None
    assert message(world, sent["id"])["quota_hold"]

    later = datetime.now(UTC) + timedelta(hours=84)
    sync(world, later)
    assert message(world, sent["id"])["quota_hold"] is None
    assert due(world, later) == [sent["id"]]


@pytest.mark.parametrize("target", ["codex", "claude"])
def test_switch_moves_the_task_and_what_was_held(world, four, task, target) -> None:
    item, session_id = task
    run_out(world, session_id)
    first = say(world, session_id, "Please finish it")
    second = say(world, session_id, "And the docs")
    sync(world)
    asked = card(world)
    if target == "claude":
        from tests.test_agent_switching import claude_starts

        claude_starts(world)

    response = world.client.post(f"/api/steps/{asked['id']}/quota-switch", json={"provider": target},
                                 headers=world.user())

    assert response.status_code == 200, response.text
    assert response.json()["message_id"] == first["id"]
    moved = message(world, first["id"])
    assert moved["state"] == "sent", moved
    assert moved["session_id"] != session_id and moved["quota_hold"] is None
    conn = db.connect(world.db_path)
    assert store.get_item(conn, item["id"])["sessions"] == [moved["session_id"], session_id]
    conn.close()
    assert message(world, second["id"])["session_id"] == moved["session_id"]
    assert one(world, "SELECT status FROM steps WHERE id = ?", asked["id"])["status"] == "done"
    sync(world)
    assert card(world) is None
    assert message(world, second["id"])["quota_hold"] is None


def test_only_the_user_switches(world, task) -> None:
    _, session_id = task
    run_out(world, session_id)
    say(world, session_id, "Go")
    sync(world)

    response = world.client.post(f"/api/steps/{card(world)['id']}/quota-switch", json={"provider": "codex"},
                                 headers=world.agent())

    assert response.status_code in (401, 403), response.text


def test_a_wake_the_notice_swallowed_is_held_and_sent_again(world, four, task) -> None:
    _, session_id = task
    sync(world)  # from here on Cockpit takes lost messages back
    sent = say(world, session_id, "[[QUOTA]] check the PR")
    assert sent["state"] == "sent"
    wait_until(lambda: idle(four.acp["gemini"], session_id))

    sync(world)

    held = message(world, sent["id"])
    assert (held["state"], held["sent_at"]) == ("queued", None), held
    assert held["quota_hold"]
    assert card(world) is not None


def test_work_the_notice_stopped_is_continued_not_repeated(world, four, task) -> None:
    _, session_id = task
    sync(world)
    sent = say(world, session_id, "[[QUOTA AFTER WORK]] check the PR")
    wait_until(lambda: idle(four.acp["gemini"], session_id))

    sync(world)
    sync(world)

    assert message(world, sent["id"])["state"] == "sent"
    rows = one(world, "SELECT COUNT(*) AS n, MAX(author) AS author, MAX(text) AS text FROM messages"
                      " WHERE quota_hold IS NOT NULL")
    assert (rows["n"], rows["author"]) == (1, "cockpit")
    assert "Continue the task" in rows["text"]


def test_notices_from_before_are_left_alone(world, four, task) -> None:
    _, session_id = task
    sent = say(world, session_id, "[[QUOTA]] check the PR")
    wait_until(lambda: idle(four.acp["gemini"], session_id))

    sync(world, datetime.now(UTC) + timedelta(seconds=2))  # Cockpit starts holding after the notice
    sync(world)

    assert message(world, sent["id"])["state"] == "sent"
    assert card(world) is None


def test_claude_models_in_antigravity_have_their_own_quota(world, task) -> None:
    _, session_id = task
    run_out(world, session_id)

    sent = say(world, session_id, "On the other quota", provider="gemini", model="claude-sonnet")

    assert sent["state"] == "sent", sent


def test_a_later_turn_that_ran_shows_the_quota_is_back(world, task) -> None:
    _, session_id = task
    run_out(world, session_id)
    held = say(world, session_id, "Wait")
    conn = db.connect(world.db_path)
    started = (datetime.now(UTC) + timedelta(seconds=5)).isoformat()
    conn.execute("INSERT INTO session_turns (session_id, started_at, ended_at, reply) VALUES (?, ?, ?, 'Done.')",
                 (session_id, started, started))
    conn.execute("UPDATE acp_sessions SET detail = 'Done.' WHERE session_id = ?", (session_id,))
    conn.close()

    sync(world)

    assert message(world, held["id"])["quota_hold"] is None


def test_antigravity_s_figures_hold_before_any_notice(world, task) -> None:
    _, session_id = task
    now = datetime.now(UTC)
    window = {"used": 100.0, "resets_at": (now + timedelta(days=3)).isoformat()}
    free = {"used": 0.0, "resets_at": (now + timedelta(days=3)).isoformat()}
    figures = {"captured_at": now.isoformat(), "groups": [{"name": "Gemini Models", "week": window, "five_hour": free}]}
    world.deliverer.quota_reading = provider_quota.readings(lambda _: figures, None)

    sent = say(world, session_id, "Out already")

    assert sent["state"] == "queued" and sent["quota_hold"], sent


def test_cockpit_s_word_to_a_finished_task_is_set_aside(world, task) -> None:
    item, session_id = task
    run_out(world, session_id)
    conn = db.connect(world.db_path)
    queued = store.create_message(conn, "cockpit", "Check the PR", {"item_id": item["id"], "session_id": session_id},
                                  config.setup().checkouts)
    conn.close()
    world.deliverer.send(queued["id"])
    assert message(world, queued["id"])["quota_hold"]
    conn = db.connect(world.db_path)
    conn.execute("UPDATE items SET stage = 'done' WHERE id = ?", (item["id"],))
    conn.close()

    sync(world)

    left = message(world, queued["id"])
    assert left["dismissed_at"] and left["quota_hold"] is None
    assert card(world) is None


def test_a_failed_codex_thread_can_switch(world, four) -> None:
    item = put_item(world)
    session_id = working_session(world, four, "codex", item)
    notice = "You’ve hit your usage limit. Upgrade to Pro, or try again at Dec 14th, 2036 9:57 PM."
    run_out(world, session_id, notice, "codex_threads", "failed")
    held = say(world, session_id, "Carry on")
    assert held["quota_hold"], held
    sync(world)
    from tests.test_agent_switching import claude_starts

    claude_starts(world)

    response = world.client.post(f"/api/steps/{card(world)['id']}/quota-switch", json={"provider": "claude"},
                                 headers=world.user())

    assert response.status_code == 200, response.text
    assert message(world, held["id"])["state"] == "sent", message(world, held["id"])


def test_a_change_of_agent_the_notice_swallowed_is_continued_not_made_twice(world, four) -> None:
    item = put_item(world)
    codex_session = working_session(world, four, "codex", item)
    sync(world)
    moved = say(world, codex_session, "[[QUOTA]] carry on there", provider="gemini")
    assert moved["state"] == "sent", moved
    target = moved["session_id"]
    wait_until(lambda: idle(four.acp["gemini"], target))
    # The fake answers the handed-over prompt with the notice, as the words hold its marker.
    sync(world)
    assert message(world, moved["id"])["state"] == "sent"
    held = one(world, "SELECT * FROM messages WHERE quota_hold IS NOT NULL")
    assert (held["author"], held["session_id"]) == ("cockpit", target)
    assert "Continue the task" in held["text"]
    assert card(world) is not None


def test_a_released_message_waits_for_a_running_turn_afresh(world, task) -> None:
    _, session_id = task
    run_out(world, session_id)
    held = say(world, session_id, "Later")
    conn = db.connect(world.db_path)
    conn.execute("UPDATE messages SET waits_since = '2026-01-01T00:00:00+00:00' WHERE id = ?", (held["id"],))
    conn.close()
    later = datetime.now(UTC) + timedelta(hours=84)

    sync(world, later)

    assert datetime.fromisoformat(message(world, held["id"])["waits_since"]) > later - timedelta(minutes=1)


def test_a_dismissed_message_stays_dismissed(world, task) -> None:
    _, session_id = task
    run_out(world, session_id)
    held = say(world, session_id, "Never mind")
    conn = db.connect(world.db_path)
    store.dismiss_message(conn, held["id"], "changed my mind", "user")
    before = message(world, held["id"])
    provider_quota.hold(conn, [held["id"]], datetime.now(UTC) + timedelta(days=1), datetime.now(UTC), "queued")
    conn.close()

    assert message(world, held["id"]) == before


def codex_ran_out(world, four, *records: dict) -> tuple[str, int]:
    """A Codex thread that was sent a message, then failed on its limit with `records` in its own record."""
    item = put_item(world)
    session_id = working_session(world, four, "codex", item)
    sync(world)
    sent = say(world, session_id, "Ship it")
    assert sent["state"] == "sent", sent
    notice = "You've hit your usage limit. Try again at Dec 14th, 2036 9:57 PM."
    finish(four.codex)
    run_out(world, session_id, notice, "codex_threads", "failed")
    conn = db.connect(world.db_path)
    conn.execute("UPDATE session_turns SET reply = '' WHERE id = (SELECT MAX(id) FROM session_turns)")
    conn.close()
    path = next(config.CODEX_HOMES[0].glob(f"sessions/*{session_id}.jsonl"))
    with path.open("a") as handle:
        handle.writelines(json.dumps(record) + "\n" for record in records)
    return session_id, sent["id"]


def test_a_codex_message_nothing_ran_for_is_sent_again(world, four) -> None:
    _, sent = codex_ran_out(world, four)

    sync(world)

    assert message(world, sent)["state"] == "queued" and message(world, sent)["quota_hold"]


def test_codex_work_with_a_tool_call_is_not_repeated(world, four) -> None:
    call = {"type": "response_item", "timestamp": "2036-01-01T00:00:00Z",
            "payload": {"type": "function_call", "name": "exec_command"}}
    _, sent = codex_ran_out(world, four, call)

    sync(world)

    assert message(world, sent)["state"] == "sent"
    assert "Continue the task" in one(world, "SELECT text FROM messages WHERE quota_hold IS NOT NULL")["text"]


def test_codex_s_own_reading_frees_a_thread_before_the_stated_time(world, four) -> None:
    item = put_item(world)
    session_id = working_session(world, four, "codex", item)
    notice = "You've hit your usage limit. Try again at Dec 14th, 2036 9:57 PM."
    run_out(world, session_id, notice, "codex_threads", "failed")
    held = say(world, session_id, "Carry on")
    assert held["quota_hold"], held
    room = datetime.now(UTC) + timedelta(minutes=1)
    reading = provider_quota.readings(None, lambda: room)
    later = room + timedelta(minutes=1)

    sync(world, later, reading)

    assert message(world, held["id"])["quota_hold"] is None
    assert due(world, later) == [held["id"]]
    # The same limit stops a turn again: the reading was wrong about it, so it frees nothing more.
    run_out(world, session_id, notice, "codex_threads", "failed")
    again = datetime.now(UTC) + timedelta(minutes=2)
    conn = db.connect(world.db_path)
    until = provider_quota.out_until(conn, "codex", "Codex", again, provider_quota.readings(None, lambda: again))
    conn.close()
    assert until is not None


def test_a_switch_that_failed_can_be_asked_again(world, four, task, monkeypatch) -> None:
    _, session_id = task
    real = world.deliverer.codex.start_for_message
    calls: list[int] = []

    def down_once(*args, **kwargs):
        if not calls:
            calls.append(1)
            raise CodexError("Codex is down")
        return real(*args, **kwargs)

    monkeypatch.setattr(world.deliverer.codex, "start_for_message", down_once)
    run_out(world, session_id)
    first = say(world, session_id, "Please finish it")
    say(world, session_id, "And the docs")
    sync(world)
    asked = card(world)
    world.client.post(f"/api/steps/{asked['id']}/quota-switch", json={"provider": "codex"}, headers=world.user())
    assert message(world, first["id"])["state"] == "failed", message(world, first["id"])
    sync(world)

    response = world.client.post(f"/api/steps/{card(world)['id']}/quota-switch", json={"provider": "codex"},
                                 headers=world.user())

    assert response.status_code == 200, response.text
    assert message(world, first["id"])["state"] == "sent", message(world, first["id"])
