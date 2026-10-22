"""Only the user closes a task (SPEC CONTROL-17): an agent's close of an item becomes a finish step the user presses."""

from __future__ import annotations

from typing import Any

from cockpit import rank
from tests.conftest import SESSION_A, World
from tests.test_api import hand_off, queue_ids
from tests.test_complete_task import ITEM, _agent, _finish, _item, _item_state, _step, _step_state


def _put(world: World, **fields: Any) -> dict[str, Any]:
    response = _agent(world).put("/api/items", json={"key": ITEM} | fields, headers=world.agent())
    assert response.status_code == 200, response.text
    return response.json()


def _open_needs(world: World) -> list[str]:
    item = world.client.get("/api/items", params={"key": ITEM}).json()
    return [step["need"] for step in item["steps"] if step["status"] == "open" and not step["withdrawn_at"]]


def test_an_agent_s_stage_done_becomes_a_finish_step(world: World) -> None:
    item_id = _item(world)
    put = _put(world, stage="done", summary="Merged and live on prod", note="merged and released")
    item = _item_state(world, item_id)
    assert (item["stage"], item["archived"], item["summary"]) == ("review", False, "Merged and live on prod")
    finish = _step_state(world, put["finish_step"])
    assert (finish["need"], finish["ask"], finish["size"], finish["updated_by"]) == (
        "complete", "Is this task done?", "small", "agent:sweep",
    )
    assert "merged and released" in finish["body"] and finish["session_id"] is None
    assert put["finish_step"] in queue_ids(world)[0]
    # A second close finds the same step; nothing is closed in the Closed group.
    assert _put(world, stage="done", note="still merged")["finish_step"] == put["finish_step"]
    assert _open_needs(world) == ["complete"]
    assert world.client.get("/api/state").json()["closed_recently"]["items"] == []


def test_a_finish_step_says_what_the_task_was_and_leads_the_queue(world: World) -> None:
    item_id = _item(world)
    last = _step(world, "reply:1", [])
    done = _agent(world).post(f"/api/steps/{last['id']}/done", json={"note": "posted in the thread"}, headers=world.agent())
    assert done.status_code == 200, done.text
    others = [_step(world, f"other:{n}", [])["id"] for n in range(4)]
    assert queue_ids(world)[0] == others
    put = _put(world, stage="done", summary="Merged and live on prod", note="merged and released")
    finish = _step_state(world, put["finish_step"])
    assert finish["why"] == "sweep: merged and released"
    closed = rank.parse_time(finish["created_at"])
    today = f"{closed.day} {closed:%b}"
    assert finish["body"].split("\n\n") == [
        "**The task:** PR 9",
        "**Where it stands:** Merged and live on prod",
        f"**Last step:** Is the reply out? (closed as done by sweep on {today}: posted in the thread)",
        "**Why sweep thinks it is done:** merged and released",
    ]
    # It takes a place at once, ahead of the others, and the weakest of them waits as ready next.
    queue, ready = queue_ids(world)
    assert queue[0] == put["finish_step"] and len(queue) == 4 and len(ready) == 1
    assert "finish steps come first" in world.client.get("/api/state").json()["queue"][0]["rank_chips"]


def test_a_finish_step_names_the_user_s_close_that_followed_an_agent_s(world: World) -> None:
    _item(world)
    last = _step(world, "reply:1", [])
    done = _agent(world).post(f"/api/steps/{last['id']}/done", json={"note": "posted in the thread"}, headers=world.agent())
    assert done.status_code == 200, done.text
    for action in ("reopen", "dismiss"):
        response = world.client.post(f"/api/steps/{last['id']}/{action}", json={}, headers=world.user())
        assert response.status_code == 200, response.text
    body = _step_state(world, _put(world, stage="done", note="merged")["finish_step"])["body"]
    assert "(dismissed by you on " in body and "posted in the thread" not in body


def test_an_agent_s_archive_becomes_a_finish_step_too(world: World) -> None:
    item_id = _item(world)
    put = _put(world, archived=True, note="answered in Slack")
    assert not _item_state(world, item_id)["archived"]
    assert _step_state(world, put["finish_step"])["ask"] == "Close this task?"
    # The user's press there closes it.
    assert _finish(world, item_id, put["finish_step"], "close", None, "answered").status_code == 200
    assert _item_state(world, item_id)["archived"]


def test_a_new_item_put_at_stage_done_starts_with_its_finish_step(world: World) -> None:
    put = _put(world, title="PR 9", stage="done", note="merged before Cockpit saw it")
    assert put["stage"] != "done" and _open_needs(world) == ["complete"]


def test_after_the_user_s_finish_a_new_close_takes_the_next_finish_need(world: World) -> None:
    item_id = _item(world)
    first = _put(world, stage="done", note="merged")["finish_step"]
    assert _finish(world, item_id, first, "complete", None, "").status_code == 200
    assert _item_state(world, item_id)["stage"] == "done"
    # The agent finds work left and brings the task back: that is its own to do.
    assert _put(world, stage="building", summary="A follow-up fix")["stage"] == "building"
    again = _put(world, stage="done", note="fix merged")["finish_step"]
    assert _step_state(world, again)["need"] == "complete:2"


def test_a_note_goes_only_with_a_close(world: World) -> None:
    _item(world)
    refused = _agent(world).put("/api/items", json={"key": ITEM, "summary": "x", "note": "y"}, headers=world.agent())
    assert refused.status_code == 400


def test_an_agent_s_done_on_a_finish_step_it_was_not_handed_is_refused(world: World) -> None:
    _item(world)
    finish = _step(world, "complete", [{"text": "Task done", "closes": True}])
    for action in ("done", "dismiss"):
        refused = _agent(world).post(f"/api/steps/{finish['id']}/{action}", json={"note": "done"}, headers=world.agent())
        assert refused.status_code == 403, refused.text
    assert _step_state(world, finish["id"])["status"] == "open"
    # Withdrawing it, when work is left, stays the agent's.
    assert _agent(world).post(f"/api/steps/{finish['id']}/withdraw", json={}, headers=world.agent()).status_code == 200


def test_an_agent_s_done_on_a_handed_finish_step_returns_it_to_the_user(world: World) -> None:
    item_id = _item(world)
    finish = _step(world, "complete", [{"text": "Looks good", "closes": False}])
    hand_off(world, finish["id"], text="Looks good")
    done = _agent(world).post(f"/api/steps/{finish['id']}/done", json={"note": "the user confirmed it"}, headers=world.agent())
    assert done.status_code == 200, done.text
    assert "back in" in done.json()["returned"]
    step = _step_state(world, finish["id"])
    assert (step["status"], step["handoff_message_id"], step["check_note"]) == ("open", None, "the user confirmed it")
    assert queue_ids(world)[0][0] == finish["id"]
    assert _item_state(world, item_id)["stage"] == "review"


def test_an_agent_s_done_on_another_handed_step_still_closes_it_as_handled(world: World) -> None:
    item_id = _item(world)
    step = _step(world, "decide:memo", [])
    hand_off(world, step["id"], text="I will write it myself tomorrow")
    assert _agent(world).post(f"/api/steps/{step['id']}/done", json={"note": "the user writes it"}, headers=world.agent()).status_code == 200
    closed = world.client.get("/api/state").json()["closed_recently"]["steps"]
    assert [(entry["id"], entry["closed_by"]) for entry in closed] == [(step["id"], "agent:sweep")]
    # The task stays open: only the user's press closes it.
    item = _item_state(world, item_id)
    assert (item["stage"], item["archived"]) == ("review", False)
    assert SESSION_A in item["sessions"]


def test_an_agent_s_close_of_a_finished_task_asks_nothing_more(world: World) -> None:
    item_id = _item(world)
    first = _put(world, stage="done", note="merged")["finish_step"]
    assert _finish(world, item_id, first, "complete", None, "").status_code == 200
    put = _put(world, archived=True, note="done and released")
    assert (put["finish_step"], put["archived"], put["stage"]) == (None, False, "done")
    # A close that also names a stage leaves the finished task at stage done.
    put = _put(world, stage="prod", archived=True, note="released")
    assert (put["finish_step"], put["archived"], put["stage"]) == (None, False, "done")
    assert _open_needs(world) == []


def test_an_agent_s_new_close_returns_a_finish_step_the_user_sent_back(world: World) -> None:
    item_id = _item(world)
    first = _put(world, stage="done", note="merged")["finish_step"]
    hand_off(world, first, text="Not done yet: the release is still to go")
    again = _put(world, stage="done", note="released to prod")
    assert again["finish_step"] == first
    step = _step_state(world, first)
    assert (step["status"], step["handoff_message_id"], step["check_note"]) == ("open", None, "released to prod")
    assert queue_ids(world)[0][0] == first
    assert _item_state(world, item_id)["stage"] == "review"


def test_shipped_work_with_no_next_move_gets_its_finish_step(world: World) -> None:
    """SPEC STATE-5: an item on prod with nothing waiting and no open step asks the user to finish it at once."""
    _item(world)
    put = _put(world, stage="prod", waiting_on=[], summary="On prod since 20 Oct; nothing left to ship")
    assert put["finish_how"] == "shipped" and put["stage"] == "prod"
    finish = _step_state(world, put["finish_step"])
    assert (finish["need"], finish["ask"]) == ("complete", "Is this task done?")
    assert finish["why"] == "sweep: it is on prod and waits on no one; it closes when you press Task done"
    assert "**Where it stands:** On prod since 20 Oct; nothing left to ship" in finish["body"]
    assert put["finish_step"] in queue_ids(world)[0]
    # The next put finds the item held by its finish step and asks nothing more.
    assert _put(world, summary="Still on prod")["finish_step"] is None
    assert _open_needs(world) == ["complete"]


def test_shipped_work_that_something_holds_asks_nothing(world: World) -> None:
    _item(world)
    # Waiting on a release, or with a step open, someone has the next move.
    release = [{"kind": "release", "who": "admin-portal prod release"}]
    assert _put(world, stage="prod", waiting_on=release)["finish_step"] is None
    try_it = _step(world, "try:prod", [])
    assert _put(world, waiting_on=[])["finish_step"] is None
    assert _open_needs(world) == ["try:prod"]
    # An agent's close of the last open step leaves it with no next move, so that asks too.
    done = _agent(world).post(f"/api/steps/{try_it['id']}/done", json={"note": "tried"}, headers=world.agent())
    assert done.status_code == 200, done.text
    assert done.json()["finish_how"] == "shipped" and _open_needs(world) == ["complete"]
    body = _step_state(world, done.json()["finish_step"])["body"]
    assert "(closed as done by sweep on " in body and ": tried)" in body
    # Withdrawn when work is left, it is not asked again by the next put: the sweep walks those.
    finish = done.json()["finish_step"]
    assert _agent(world).post(f"/api/steps/{finish}/withdraw", json={}, headers=world.agent()).status_code == 200
    assert _put(world, summary="A fix is still to ship")["finish_step"] is None
    assert _open_needs(world) == []
    # Closing a step that was already withdrawn removes nothing that held the work, so it asks nothing either.
    old = _step(world, "decide:old", [])
    assert _agent(world).post(f"/api/steps/{old['id']}/withdraw", json={}, headers=world.agent()).status_code == 200
    closed = _agent(world).post(f"/api/steps/{old['id']}/dismiss", json={"note": "gone"}, headers=world.agent())
    assert closed.status_code == 200, closed.text
    assert "finish_step" not in closed.json() and _open_needs(world) == []
    # The user's own edit asks nothing either.
    other = {"key": "gh:Keeper-Dating/algo#10", "title": "PR 10", "stage": "prod"}
    assert world.client.put("/api/items", json=other, headers=world.user()).json()["finish_step"] is None


def test_finish_steps_take_freed_places_first(world: World) -> None:
    """SPEC CONTROL-15: the queue keeps four places; finish steps that find them full lead ready next."""
    _item(world)
    strong = _agent(world).post(
        "/api/steps", json={"item_key": ITEM, "need": "review", "ask": "Review it?", "score": 95}, headers=world.agent()
    ).json()["step"]
    shipped = []
    for n in range(5):
        body = {"key": f"note:shipped-{n}", "title": f"Shipped {n}", "stage": "prod"}
        put = _agent(world).put("/api/items", json=body, headers=world.agent())
        assert put.status_code == 200, put.text
        shipped.append(put.json()["finish_step"])
    queue, ready = queue_ids(world)
    assert sorted(queue) == sorted(shipped[:4]) and ready == [shipped[4], strong["id"]]
    # A freed place goes to the waiting finish step, ahead of the stronger review.
    assert world.client.post(f"/api/steps/{queue[0]}/dismiss", json={}, headers=world.user()).status_code == 200
    queue, ready = queue_ids(world)
    assert shipped[4] in queue and ready == [strong["id"]]
