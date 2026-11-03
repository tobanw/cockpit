"""A closed task takes no new ask from an agent (SPEC CONTROL-27): a step put on an item the user completed or
closed is refused, and so is an item put that would move a completed item back to another stage."""

from __future__ import annotations

from tests.conftest import World
from tests.test_complete_task import CLOSING, ITEM, _agent, _finish, _item, _item_state, _step


def _complete(world: World) -> int:
    """The user presses the closing answer on a step: the task is done."""
    item_id = _item(world)
    step = _step(world, "reply:1", [CLOSING])
    assert _finish(world, item_id, step["id"], "complete", None, "done").status_code == 200
    assert _item_state(world, item_id)["stage"] == "done"
    return item_id


def _put_step(world: World, need: str) -> tuple[int, str]:
    body = {"item_key": ITEM, "need": need, "ask": "read the model comparison", "size": "small"}
    response = _agent(world).post("/api/steps", json=body, headers=world.agent())
    return response.status_code, response.json().get("detail", "")


def _open_steps(world: World) -> list[str]:
    item = world.client.get("/api/items", params={"key": ITEM}).json()
    return [step["need"] for step in item["steps"] if step["status"] == "open" and not step["withdrawn_at"]]


def test_an_agent_s_step_on_a_completed_item_is_refused(world: World) -> None:
    item_id = _complete(world)
    status, detail = _put_step(world, "read:fj-comparison")
    assert status == 409
    assert f"Item {item_id}" in detail and "is closed" in detail and "completed it" in detail
    assert "new item" in detail and "asked on" in detail
    assert _open_steps(world) == []
    assert _item_state(world, item_id)["stage"] == "done"
    # The need it closed answers the same way, not with a quiet skip.
    assert _put_step(world, "reply:1")[0] == 409


def test_an_agent_s_step_on_an_item_the_user_closed_is_refused(world: World) -> None:
    item_id = _item(world)
    step = _step(world, "reply:1", [CLOSING])
    assert _finish(world, item_id, step["id"], "close", None, "not needed").status_code == 200
    assert _item_state(world, item_id)["archived"]
    status, detail = _put_step(world, "read:later")
    assert status == 409 and "closed it" in detail


def test_an_agent_s_stage_put_does_not_reopen_a_completed_item(world: World) -> None:
    item_id = _complete(world)
    response = _agent(world).put("/api/items", json={"key": ITEM, "stage": "building"}, headers=world.agent())
    assert response.status_code == 409, response.text
    assert "back to stage building" in response.json()["detail"]
    assert _item_state(world, item_id)["stage"] == "done"
    # A summary or a link on the finished task still goes in, and leaves it done.
    response = _agent(world).put("/api/items", json={"key": ITEM, "summary": "Merged; live on prod"}, headers=world.agent())
    assert response.status_code == 200, response.text
    assert _item_state(world, item_id)["stage"] == "done"
    # A stage of null clears done as surely as another stage does.
    response = _agent(world).put("/api/items", json={"key": ITEM, "stage": None}, headers=world.agent())
    assert response.status_code == 409, response.text
    response = _agent(world).patch(f"/api/items/{item_id}", json={"stage": "prod"}, headers=world.agent())
    assert response.status_code == 409, response.text
    assert _item_state(world, item_id)["stage"] == "done"


def test_a_step_still_open_on_a_completed_item_is_still_answered_on(world: World) -> None:
    """The user can move an item to done from the stage menu with a step still open: its session and the sweeper
    still update that step, and only a new ask is refused."""
    item_id = _item(world)
    step = _step(world, "reply:1", [CLOSING])
    response = world.client.put("/api/items", json={"key": ITEM, "stage": "done"}, headers=world.user())
    assert response.status_code == 200, response.text
    body = {"item_key": ITEM, "need": "reply:1", "ask": "Is the reply out yet?"}
    response = _agent(world).post("/api/steps", json=body, headers=world.agent())
    assert response.status_code == 200, response.text
    assert response.json()["step"]["id"] == step["id"]
    assert _put_step(world, "read:new")[0] == 409
    assert _item_state(world, item_id)["stage"] == "done"


def test_the_user_s_own_writes_on_a_completed_item_go_through(world: World) -> None:
    item_id = _complete(world)
    response = world.client.put("/api/items", json={"key": ITEM, "stage": "building"}, headers=world.user())
    assert response.status_code == 200, response.text
    # Reopened by the user, the task takes the agent's step again.
    assert _put_step(world, "read:fj-comparison")[0] == 200
    assert _item_state(world, item_id)["stage"] == "building"
