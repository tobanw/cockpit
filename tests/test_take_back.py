"""A hand-off the user sent waits for Take back before it goes (SPEC MSG-8).

On 2026-10-09 the user pressed Take back 4 s after handing a step off, and the session got the message anyway:
delivery had already claimed it. Now nothing of a hand-off goes while the page's notice with Take back shows.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

from cockpit import db, delivery, store
from tests.conftest import SESSION_A, World
from tests.test_api import agent_client, put_item, put_step
from tests.test_delivery import live, message, stops_and_resumes


def hand_off(world: World) -> tuple[dict, dict]:
    put_item(world, sessions=[SESSION_A])
    step = put_step(world)["step"]
    response = world.client.post(f"/api/steps/{step['id']}/hand-off", json={"text": "Merge it"}, headers=world.user())
    assert response.status_code == 200, response.text
    return step, response.json()


def release(world: World, message_id: int) -> dict:
    response = world.client.post(f"/api/messages/{message_id}/release", headers=world.user())
    assert response.status_code == 200, response.text
    return response.json()


def take_back_due(world: World, now: datetime) -> list[int]:
    conn = db.connect(world.db_path)
    try:
        return delivery.take_back_due(conn, now)
    finally:
        conn.close()


def test_take_back_while_the_notice_shows_stops_the_hand_off_for_certain(
    world: World, tmp_path: Path, monkeypatch
) -> None:
    # The session's turn is over, so a released message would stop and resume it at once.
    stops_and_resumes(world, live("done", "idle", str(tmp_path)), monkeypatch)
    step, handed = hand_off(world)
    held = message(world, handed["id"])
    assert held["state"] == "queued" and held["waits_since"] is None
    until = datetime.fromisoformat(held["take_back_until"])
    assert timedelta(seconds=55) < until - datetime.now(UTC) <= store.TAKE_BACK_LIMIT
    assert world.runner.calls == []
    # A delivery that runs anyway, as a stray Retry or wake-up would, leaves it waiting.
    world.deliverer.send(handed["id"])
    assert message(world, handed["id"])["state"] == "queued" and world.runner.calls == []

    returned = world.client.post(f"/api/steps/{step['id']}/return", json={}, headers=world.user())
    assert returned.status_code == 200, returned.text
    unsent = message(world, handed["id"])
    assert (unsent["state"], unsent["dismissed_by"], unsent["take_back_until"]) == ("failed", "user", None)
    assert unsent["detail"] == "Not sent: Sam took the step back first."
    # The notice goes after Take back, and its time limit passes: nothing reaches the session.
    assert release(world, handed["id"])["state"] == "failed"
    assert take_back_due(world, datetime.now(UTC) + timedelta(minutes=5)) == []
    assert world.runner.calls == []


def test_the_message_goes_once_the_notice_is_gone(world: World, tmp_path: Path, monkeypatch) -> None:
    stops_and_resumes(world, live("done", "idle", str(tmp_path)), monkeypatch)
    _, handed = hand_off(world)
    assert agent_client(world).post(f"/api/messages/{handed['id']}/release", headers=world.agent()).status_code == 403
    release(world, handed["id"])
    sent = message(world, handed["id"])
    assert (sent["state"], sent["via"], sent["take_back_until"]) == ("sent", "resume", None)
    assert [args[1] for args, _ in world.runner.calls] == ["stop", "--bg"]
    # A second release, from a second tab, sends nothing more.
    release(world, handed["id"])
    assert len(world.runner.calls) == 2
    assert world.client.post("/api/messages/999/release", headers=world.user()).status_code == 404


def test_the_wake_loop_sends_a_hand_off_whose_page_closed_while_the_notice_showed(
    world: World, tmp_path: Path, monkeypatch
) -> None:
    stops_and_resumes(world, live("done", "idle", str(tmp_path)), monkeypatch)
    _, handed = hand_off(world)
    assert take_back_due(world, datetime.now(UTC)) == []
    assert take_back_due(world, datetime.now(UTC) + store.TAKE_BACK_LIMIT) == [handed["id"]]
    assert message(world, handed["id"])["take_back_until"] is None
    world.deliverer.send(handed["id"])
    assert message(world, handed["id"])["state"] == "sent"


def test_a_restart_keeps_a_hand_off_that_waits_for_take_back(world: World) -> None:
    _, handed = hand_off(world)
    conn = db.connect(world.db_path)
    try:
        assert delivery.mark_interrupted(conn) == 0
    finally:
        conn.close()
    kept = message(world, handed["id"])
    assert kept["state"] == "queued" and kept["take_back_until"] is not None


def test_send_now_skips_the_wait_for_take_back(world: World, tmp_path: Path, monkeypatch) -> None:
    # Mid-turn: Send now stops the session at once, as it does for a message that waits for the turn.
    stops_and_resumes(world, live("working", "busy", str(tmp_path)), monkeypatch)
    _, handed = hand_off(world)
    response = world.client.post(f"/api/messages/{handed['id']}/send-now", headers=world.user())
    assert response.status_code == 200, response.text
    sent = message(world, handed["id"])
    assert sent["state"] == "sent" and sent["take_back_until"] is None
    assert sent["detail"] == "stopped the session at once and resumed it with the message as its prompt"


def follow_up(world: World, message_id: int, text: str):
    return world.client.post(f"/api/messages/{message_id}/follow-up", json={"text": text}, headers=world.user())


def test_a_follow_up_while_the_notice_shows_joins_the_first_message(world: World, tmp_path: Path, monkeypatch) -> None:
    # SPEC MSG-10: the session reads the first message and the follow-up together, in order.
    stops_and_resumes(world, live("done", "idle", str(tmp_path)), monkeypatch)
    _, handed = hand_off(world)
    added = follow_up(world, handed["id"], "  and delete the branch  ")
    assert added.status_code == 200, added.text
    assert (added.json()["id"], added.json()["joined"]) == (handed["id"], True)
    assert world.runner.calls == []
    release(world, handed["id"])
    sent = message(world, handed["id"])
    assert (sent["state"], sent["text"]) == ("sent", "Merge it\n\nand delete the branch")
    assert [args[1] for args, _ in world.runner.calls] == ["stop", "--bg"]


def test_a_follow_up_after_the_first_went_goes_after_it_to_the_same_session(
    world: World, tmp_path: Path, monkeypatch
) -> None:
    stops_and_resumes(world, live("done", "idle", str(tmp_path)), monkeypatch)
    step, handed = hand_off(world)
    release(world, handed["id"])
    added = follow_up(world, handed["id"], "and delete the branch").json()
    assert added["joined"] is False and added["id"] != handed["id"]
    second = message(world, added["id"])
    assert (second["session_id"], second["step_id"], second["text"], second["author"]) == (
        SESSION_A, step["id"], "and delete the branch", "user")
    assert message(world, handed["id"])["text"] == "Merge it"


def test_a_follow_up_needs_words_the_users_own_message_and_one_not_taken_back(world: World) -> None:
    step, handed = hand_off(world)
    assert follow_up(world, handed["id"], "   ").status_code == 400
    agent = agent_client(world).post(f"/api/messages/{handed['id']}/follow-up", json={"text": "x"}, headers=world.agent())
    assert agent.status_code == 403
    assert world.client.post(f"/api/steps/{step['id']}/return", json={}, headers=world.user()).status_code == 200
    taken_back = follow_up(world, handed["id"], "and delete the branch")
    assert taken_back.status_code == 409 and "was not sent" in taken_back.json()["detail"]
    assert follow_up(world, 999, "x").status_code == 404
