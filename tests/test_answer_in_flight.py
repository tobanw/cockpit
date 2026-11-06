"""A step the user handed off with a message stays with its agent until that message has reached the session, and the
step card's reminder shows the user's message its text answers (SPEC NEXT-52, to-do 582).

On 5 Nov the user asked a second question on a step while the session was still busy with the first. The session
withdrew the step and put it again before either message reached it, so the step came back answering the earlier
question while the card's "You" line showed the later one.
"""

from __future__ import annotations

from datetime import UTC, datetime

from cockpit import db, history
from tests.conftest import SESSION_A, World
from tests.test_api import agent_client, all_reached, hand_off, put_item, put_step, run_sql
from tests.test_complete_task import ITEM, _agent, _item, _step
from tests.test_delivery import message


def handed(world: World, text: str = "Which machine, not my devbox?") -> tuple[dict, dict]:
    put_item(world, sessions=[SESSION_A])
    step = put_step(world, ask="sign in on the large machine?")["step"]
    response = world.client.post(f"/api/steps/{step['id']}/hand-off", json={"text": text}, headers=world.user())
    assert response.status_code == 200, response.text
    return step, response.json()


def test_a_return_waits_while_the_handing_message_is_on_its_way(world: World) -> None:
    step, sent = handed(world)
    assert message(world, sent["id"])["state"] == "queued"
    agent = agent_client(world)
    for action in ("return", "withdraw"):
        refused = agent.post(f"/api/steps/{step['id']}/{action}", json={}, headers=world.agent())
        assert refused.status_code == 409, refused.text
        detail = refused.json()["detail"]
        assert f"message {sent['id']}" in detail and "has not reached its session yet" in detail
        assert f"then {action} it" in detail
    # A rewrite still goes through, and the step stays with the agent.
    put_step(world, ask="sign in on ff-run-1?")
    state = world.client.get("/api/state").json()
    assert [each["id"] for each in state["with_agents"]] == [step["id"]]

    run_sql(world, "UPDATE messages SET state = 'sent', sent_at = ?, take_back_until = NULL WHERE id = ?",
            (datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"), sent["id"]))
    back = agent.post(f"/api/steps/{step['id']}/return", json={"note": "ff-run-1, not the devbox"}, headers=world.agent())
    assert back.status_code == 200, back.text
    assert world.client.get("/api/state").json()["with_agents"] == []


def test_a_message_that_failed_to_send_does_not_hold_the_step(world: World) -> None:
    step, sent = handed(world)
    run_sql(world, "UPDATE messages SET state = 'failed', take_back_until = NULL WHERE id = ?", (sent["id"],))
    back = agent_client(world).post(f"/api/steps/{step['id']}/return", json={"note": "it did not arrive"}, headers=world.agent())
    assert back.status_code == 200, back.text


def test_the_history_names_when_an_agent_last_wrote_each_step(world: World) -> None:
    put_item(world, sessions=[SESSION_A])
    step = put_step(world, ask="first text")["step"]
    run_sql(world, "UPDATE step_versions SET at = '2026-11-05T11:49:19Z' WHERE step_id = ?", (step["id"],))
    put_step(world, ask="second text")
    run_sql(world, "UPDATE step_versions SET at = '2026-11-05T11:57:23Z' WHERE step_id = ? AND ask = 'second text'",
            (step["id"],))
    # A sweep that only rescores writes no version.
    put_step(world, ask="second text", score=90)
    conn = db.connect(world.db_path)
    try:
        data = history.item_history(conn, step["item_id"], datetime(2026, 11, 5, 12, tzinfo=UTC), set())
    finally:
        conn.close()
    assert data["steps"][str(step["id"])]["written_at"] == "2026-11-05T11:57:23Z"


def test_a_rewrite_made_before_the_message_arrived_does_not_answer_it(world: World) -> None:
    """From the fix review: the session rewrote the step for an earlier question while the new message was on its way,
    then returned it with a reply once the message arrived; the reply went only into the check note and the step kept
    answering the earlier question."""
    step, sent = handed(world)
    put_step(world, ask="the large machine is ff-run-1")
    run_sql(world, "UPDATE step_versions SET at = '2026-11-05T12:00:00Z' WHERE step_id = ?", (step["id"],))
    run_sql(world, "UPDATE messages SET state = 'sent', sent_at = '2026-11-05T12:01:00Z', take_back_until = NULL"
            " WHERE id = ?", (sent["id"],))
    agent = agent_client(world)
    refused = agent.post(f"/api/steps/{step['id']}/return", json={}, headers=world.agent())
    assert refused.status_code == 400 and "still reads as before" in refused.json()["detail"]
    back = agent.post(f"/api/steps/{step['id']}/return", json={"note": "Codex moves to ff-run-2"}, headers=world.agent())
    assert back.status_code == 200, back.text
    conn = db.connect(world.db_path)
    try:
        [body] = conn.execute("SELECT body FROM steps WHERE id = ?", (step["id"],)).fetchone()
    finally:
        conn.close()
    assert "Codex moves to ff-run-2" in body


def test_an_item_close_waits_while_the_message_that_handed_its_finish_step_is_on_its_way(world: World) -> None:
    """CODEX-264: the hold covered only a step's return or withdraw, so an item put that returns a handed finish step
    took it back to the user before the message arrived, answering the earlier question."""
    _item(world)
    finish = _step(world, "complete", [])
    asked = hand_off(world, finish["id"], text="Also warn Nameer")
    close = {"key": ITEM, "stage": "done", "note": "tickets in Done; Nameer warned"}
    refused = _agent(world).put("/api/items", json=close, headers=world.agent())
    assert refused.status_code == 409 and f"message {asked['id']}" in refused.json()["detail"], refused.text
    all_reached(world)
    assert _agent(world).put("/api/items", json=close, headers=world.agent()).status_code == 200
