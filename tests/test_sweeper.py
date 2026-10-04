from __future__ import annotations

from datetime import UTC, datetime, timedelta

from fastapi.testclient import TestClient

from cockpit import db, store, sweeper
from tests.conftest import ORIGIN, SESSION_B, World


def iso(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def age_everything(world: World, minutes: int) -> None:
    """Move every event, and the last sweep's end, `minutes` into the past."""
    past = iso(datetime.now(UTC) - timedelta(minutes=minutes))
    conn = db.connect(world.db_path)
    try:
        conn.execute("UPDATE events SET at = ?", (past,))
        sweep = db.kv_get(conn, "last_sweep")
        if sweep is not None and sweep["finished_at"]:
            db.kv_set(conn, "last_sweep", sweep | {"finished_at": past})
    finally:
        conn.close()


def wake(world: World, exists: sweeper.SessionExists) -> dict | None:
    conn = db.connect(world.db_path)
    try:
        message_id = sweeper.wake_once(conn, world.checkout, exists)
        return store.get_message(conn, message_id) if message_id is not None else None
    finally:
        conn.close()


def test_changes_wake_the_sweeper_once_quiet_and_after_the_gap(world: World) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": "note:a", "title": "Fix the thing"}, headers=world.agent("algo-1"))
    step = agent.post(
        "/api/steps", json={"item_key": "note:a", "need": "merge", "ask": "Merge the fix"}, headers=world.agent("algo-1")
    ).json()["step"]
    world.client.post(f"/api/steps/{step['id']}/done", json={}, headers=world.fela())
    world.client.post(
        "/api/feedback", json={"text": "shorter", "target": "spec:ONE-1", "quote": "x", "step_id": None, "item_id": None},
        headers=world.fela(),
    )
    assert wake(world, lambda session_id: False) is None  # changes are less than a minute old

    age_everything(world, 2)
    message = wake(world, lambda session_id: False)
    assert message is not None
    assert (message["author"], message["new_name"], message["session_id"]) == ("cockpit", "Cockpit sweep", None)
    for words in (
        f'agent algo-1 put step {step["id"]} ("Merge the fix", on Fix the thing)',
        f"Fela marked step {step['id']} done",
        "Fela gave feedback on spec:ONE-1",
    ):
        assert words in message["text"]
    world.deliverer.send(message["id"])
    args, _ = world.runner.calls[-1]
    assert args[2:6] == ["--model", "opus", "--effort", "xhigh"]
    assert args[-1].startswith("Message from Cockpit itself (automatic, not from Fela or an agent):")
    assert wake(world, lambda session_id: True) is None  # launched, not checked in yet

    sweep = agent.post("/api/sweeps/start", headers=world.agent("sweep")).json()
    agent.post("/api/steps", json={"item_key": "note:a", "need": "deploy", "ask": "Deploy it"}, headers=world.agent("sweep"))
    agent.post("/api/sweeps/finish", json={"sweep_id": sweep["id"], "summary": "ok", "error": ""}, headers=world.agent("sweep"))
    age_everything(world, 2)
    assert wake(world, lambda session_id: True) is None  # only the sweeper's own writes since it started

    agent.post("/api/sweeps/request", json={"reason": "PR 7 is green"}, headers=world.agent("algo-1"))
    age_everything(world, 2)
    assert wake(world, lambda session_id: True) is None  # the last sweep finished less than the gap ago
    age_everything(world, sweeper.WAKE_GAP_MINUTES + 1)
    again = wake(world, lambda session_id: session_id == SESSION_B)
    assert again is not None
    assert again["session_id"] == SESSION_B and again["new_cwd"] is None  # the same sweeper session
    assert "agent algo-1 asked for a sweep: PR 7 is green" in again["text"]
    assert "Deploy it" not in again["text"]


def test_a_failed_launch_waits_the_gap_then_starts_a_new_session(world: World) -> None:
    world.client.put("/api/guidance", json={"text": "Focus on Groom"}, headers=world.fela())
    age_everything(world, 2)
    first = wake(world, lambda session_id: False)
    assert first is not None and "Fela saved new guidance" in first["text"]
    world.runner.returncode = 1
    world.deliverer.send(first["id"])
    assert wake(world, lambda session_id: True) is None  # failed just now
    conn = db.connect(world.db_path)
    try:
        conn.execute(
            "UPDATE messages SET created_at = ? WHERE id = ?",
            (iso(datetime.now(UTC) - timedelta(minutes=sweeper.WAKE_GAP_MINUTES + 1)), first["id"]),
        )
    finally:
        conn.close()
    second = wake(world, lambda session_id: True)
    assert second is not None and second["new_cwd"] == str(world.checkout)


def test_fela_item_edits_and_goals_count_as_changes(world: World) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    item = agent.put("/api/items", json={"key": "note:a", "title": "Fix the thing"}, headers=world.agent("algo-1")).json()
    world.client.patch(f"/api/items/{item['id']}", json={"priority": "high"}, headers=world.fela())
    world.client.put("/api/goals/2026-W40", json={"goals": [{"text": "Ship A"}]}, headers=world.fela())
    age_everything(world, 2)
    message = wake(world, lambda session_id: False)
    assert message is not None
    assert f"Fela edited item {item['id']} (Fix the thing): priority" in message["text"]
    assert "Fela saved the goals for 2026-W40" in message["text"]
