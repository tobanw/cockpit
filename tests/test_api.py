from __future__ import annotations

from fastapi.testclient import TestClient

from tests.conftest import ORIGIN, SESSION_A, World


def agent_client(world: World) -> TestClient:
    return TestClient(world.client.app, base_url=ORIGIN)


def put_item(world: World, **fields) -> dict:
    response = agent_client(world).put("/api/items", json={"key": "gh:Keeper-Dating/algo#1", "title": "PR 1"} | fields,
                                       headers=world.agent())
    assert response.status_code == 200, response.text
    return response.json()


def put_step(world: World, **fields) -> dict:
    body = {"item_key": "gh:Keeper-Dating/algo#1", "need": "review@abc", "ask": "Approve PR 1", "score": 60} | fields
    response = agent_client(world).post("/api/steps", json=body, headers=world.agent())
    assert response.status_code == 200, response.text
    return response.json()


def test_item_upsert_keeps_unsent_fields(world: World) -> None:
    item = put_item(world, priority="high", sessions=[SESSION_A])
    again = put_item(world, summary="CI green")
    assert again["id"] == item["id"]
    assert again["priority"] == "high"
    assert again["sessions"] == [SESSION_A]
    assert again["summary"] == "CI green"


def test_new_item_needs_title(world: World) -> None:
    response = agent_client(world).put("/api/items", json={"key": "note:x"}, headers=world.agent())
    assert response.status_code == 400


def test_bad_link_scheme_rejected(world: World) -> None:
    response = agent_client(world).put(
        "/api/items",
        json={"key": "note:x", "title": "X", "links": [{"label": "x", "url": "javascript:alert(1)"}]},
        headers=world.agent(),
    )
    assert response.status_code == 400


def test_step_upsert_by_need_and_closed_steps_stay_closed(world: World) -> None:
    put_item(world)
    first = put_step(world)["step"]
    second = put_step(world, ask="Approve PR 1 now")["step"]
    assert first["id"] == second["id"]
    assert second["ask"] == "Approve PR 1 now"
    assert world.client.post(f"/api/steps/{first['id']}/dismiss", json={}, headers=world.fela()).status_code == 200
    result = put_step(world, ask="Approve PR 1 please")
    assert result["skipped"]
    assert result["step"]["status"] == "dismissed"
    assert result["step"]["ask"] == "Approve PR 1 now"


def test_controls_and_queue_order(world: World) -> None:
    put_item(world)
    low = put_step(world, need="a", ask="low", score=10)["step"]
    high = put_step(world, need="b", ask="high", score=90)["step"]
    queue = [step["ask"] for step in world.client.get("/api/state").json()["queue"]]
    assert queue == ["high", "low"]
    world.client.post(f"/api/steps/{low['id']}/pin", json={}, headers=world.fela())
    queue = [step["ask"] for step in world.client.get("/api/state").json()["queue"]]
    assert queue == ["low", "high"]
    world.client.post(
        f"/api/steps/{high['id']}/snooze", json={"until": "2099-01-01T08:00:00Z"}, headers=world.fela()
    )
    state = world.client.get("/api/state").json()
    assert [step["ask"] for step in state["queue"]] == ["low"]
    assert [step["ask"] for step in state["snoozed"]] == ["high"]
    for _ in range(4):
        world.client.post(f"/api/steps/{low['id']}/raise", json={}, headers=world.fela())
    assert world.client.get("/api/state").json()["queue"][0]["nudge"] == 30


def test_withdraw_frees_the_need_and_leaves_fela_controls_alone(world: World) -> None:
    put_item(world)
    step = put_step(world)["step"]
    feedback = world.client.post("/api/feedback", json={"step_id": step["id"], "text": "too long"}, headers=world.fela())
    assert feedback.status_code == 200, feedback.text
    withdrawn = agent_client(world).post(f"/api/steps/{step['id']}/withdraw", json={}, headers=world.agent())
    assert withdrawn.json()["status"] == "withdrawn"
    assert world.client.get("/api/state").json()["queue"] == []
    again = put_step(world)
    assert again["skipped"] is None
    assert again["step"]["status"] == "open"
    world.client.post(f"/api/steps/{again['step']['id']}/pin", json={}, headers=world.fela())
    refused = agent_client(world).post(f"/api/steps/{again['step']['id']}/withdraw", json={}, headers=world.agent())
    assert refused.status_code == 409


def test_done_then_reopen(world: World) -> None:
    put_item(world)
    step = put_step(world)["step"]
    world.client.post(f"/api/steps/{step['id']}/done", json={}, headers=world.fela())
    assert world.client.post(f"/api/steps/{step['id']}/pin", json={}, headers=world.fela()).status_code == 409
    reopened = world.client.post(f"/api/steps/{step['id']}/reopen", json={}, headers=world.fela())
    assert reopened.json()["status"] == "open"


def test_goals_keep_ids_when_reworded(world: World) -> None:
    week = "2026-W40"
    goals = world.client.put(f"/api/goals/{week}", json={"goals": [{"text": "Ship A"}]}, headers=world.fela()).json()
    put_item(world, goal_id=goals[0]["id"])
    reworded = world.client.put(
        f"/api/goals/{week}",
        json={"goals": [{"text": "New B"}, {"id": goals[0]["id"], "text": "Ship A by Friday"}]},
        headers=world.fela(),
    ).json()
    assert [goal["text"] for goal in reworded] == ["New B", "Ship A by Friday"]
    assert reworded[1]["id"] == goals[0]["id"]
    assert put_item(world)["goal_id"] == goals[0]["id"]


def test_feedback_is_fela_only(world: World) -> None:
    put_item(world)
    step = put_step(world)["step"]
    assert agent_client(world).post(
        "/api/feedback", json={"text": "more like this", "step_id": step["id"]}, headers=world.agent()
    ).status_code == 403
    assert world.client.post(
        "/api/feedback", json={"text": "more like this", "step_id": step["id"]}, headers=world.fela()
    ).status_code == 200
    unread = agent_client(world).get("/api/feedback", headers=world.agent()).json()
    assert unread[0]["step_ask"] == "Approve PR 1"
    agent_client(world).post("/api/feedback/read", json={"ids": [unread[0]["id"]]}, headers=world.agent())
    assert agent_client(world).get("/api/feedback", headers=world.agent()).json() == []
    everything = agent_client(world).get("/api/feedback?unread=false", headers=world.agent()).json()
    assert [entry["text"] for entry in everything] == ["more like this"]
    assert everything[0]["read_at"]


def test_sweep_guard_and_token(world: World) -> None:
    client = agent_client(world)
    sweep = client.post("/api/sweeps/start", headers=world.agent()).json()
    assert client.post("/api/sweeps/start", headers=world.agent()).status_code == 409
    wrong = client.post(
        "/api/sweeps/finish", json={"sweep_id": "nope", "summary": "x", "error": ""}, headers=world.agent()
    )
    assert wrong.status_code == 409
    done = client.post(
        "/api/sweeps/finish", json={"sweep_id": sweep["id"], "summary": "3 steps", "error": ""}, headers=world.agent()
    )
    assert done.json()["finished_at"]
    assert world.client.get("/api/state").json()["last_sweep"]["summary"] == "3 steps"


def test_blocked_session_without_open_step_is_listed_as_waiting(world: World) -> None:
    state = world.client.get("/api/state").json()
    assert [session["session_id"] for session in state["waiting_sessions"]] == [SESSION_A]
    put_item(world, sessions=[SESSION_A])
    put_step(world)
    state = world.client.get("/api/state").json()
    assert state["waiting_sessions"] == []
    assert state["queue"][0]["target"]["session_id"] == SESSION_A
    assert state["counts"]["you"] == 1


def test_markdown_rendered_safely(world: World) -> None:
    put_item(world)
    put_step(world, body="<script>x()</script> [a](javascript:alert(1)) [b](https://ok.example) ![i](https://t/p.png)")
    html = world.client.get("/api/state").json()["queue"][0]["body_html"]
    assert "<script>" not in html
    assert "javascript:" not in html.replace("[a](javascript:alert(1))", "")
    assert 'href="https://ok.example"' in html
    assert "<img" not in html
