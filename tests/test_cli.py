from __future__ import annotations

from fastapi.testclient import TestClient

from cockpit import cli
from tests.conftest import ORIGIN, World


def test_goals_keep_ids_by_number_or_same_text() -> None:
    current = [{"id": 4, "text": "Ship A"}, {"id": 5, "text": "Fix B"}]
    assert cli.goals_body(current, ["#5 Fix B by Friday", "Ship A", "New C"]) == [
        {"id": 5, "text": "Fix B by Friday"},
        {"id": 4, "text": "Ship A"},
        {"id": None, "text": "New C"},
    ]


def test_summary_and_lean_json(world: World) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": "note:a", "title": "A", "stage": "building"}, headers=world.agent())
    step = agent.post(
        "/api/steps", json={"item_key": "note:a", "need": "decide", "ask": "Pick **A**", "body": "*context*",
                            "details": [{"title": "More", "body": "x"}]},
        headers=world.agent(),
    ).json()["step"]
    world.client.post(f"/api/steps/{step['id']}/pin", json={}, headers=world.fela())
    state = world.client.get("/api/state").json()
    text = cli.summary(state)
    assert f"1. step {step['id']} pinned #1" in text
    lean = cli.lean(state)
    queued = lean["queue"][0]
    assert "item" not in queued and "body_html" not in queued and "ask_html" not in queued
    assert queued["details"] == [{"title": "More", "body": "x"}]
    assert all("last_message_html" not in session for session in lean["waiting_sessions"])


def test_item_by_key_lists_every_step(world: World) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": "gh:Keeper-Dating/algo#7", "title": "PR 7"}, headers=world.agent())
    for need in ("merge", "review:abc"):
        agent.post("/api/steps", json={"item_key": "gh:Keeper-Dating/algo#7", "need": need, "ask": need},
                   headers=world.agent())
    first = agent.get("/api/items", params={"key": "gh:Keeper-Dating/algo#7"}, headers=world.agent()).json()
    world.client.post(f"/api/steps/{first['steps'][0]['id']}/dismiss", json={}, headers=world.fela())
    item = agent.get("/api/items", params={"key": "gh:Keeper-Dating/algo#7"}, headers=world.agent()).json()
    assert [(step["need"], step["status"]) for step in item["steps"]] == [("merge", "dismissed"), ("review:abc", "open")]
    assert agent.get("/api/items", params={"key": "note:none"}, headers=world.agent()).status_code == 404
