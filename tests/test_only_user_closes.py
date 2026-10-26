"""Only the user closes a task (SPEC CONTROL-17): an agent's close of an item becomes a finish step the user presses."""

from __future__ import annotations

import logging
import subprocess
from typing import Any

import pytest

from cockpit import db, delivery, github, rank, store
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
        "complete", "merged and released", "small", "agent:sweep",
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
    assert finish["why"] == "sweep reports it done; it closes when you press Task done"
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
    assert _step_state(world, put["finish_step"])["ask"] == "answered in Slack"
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


def test_a_handed_finish_step_comes_back_only_with_a_note_on_what_was_done(world: World) -> None:
    """SPEC CONTROL-15, feedback 324: the user asked on finish step 634 to get a PR reviewed and on prod, and the
    step came back while the PR was still open."""
    item_id = _item(world)
    finish = _step(world, "complete", [{"text": "Task done", "closes": True}])
    hand_off(world, finish["id"], text="Please get it reviewed by IG-11 and in prod asap")
    for action, body in (("return", {}), ("done", {}), ("dismiss", {}), ("return", {"note": "  "})):
        refused = _agent(world).post(f"/api/steps/{finish['id']}/{action}", json=body, headers=world.agent())
        assert refused.status_code == 400, refused.text
        detail = refused.json()["detail"]
        assert "Please get it reviewed by IG-11 and in prod asap" in detail and "waiting_on" in detail
    # Withdrawing it and putting it again would bring it back with no note: the session keeps it instead.
    refused = _agent(world).post(f"/api/steps/{finish['id']}/withdraw", json={}, headers=world.agent())
    assert refused.status_code == 403 and "waiting_on" in refused.json()["detail"]
    # Closing or archiving the item does not hand it back without a note either, and changes nothing on the item.
    for close in ({"stage": "done"}, {"archived": True}):
        refused = _agent(world).put("/api/items", json={"key": ITEM, "summary": "Shipped"} | close, headers=world.agent())
        assert refused.status_code == 400, refused.text
    assert _item_state(world, item_id)["summary"] != "Shipped"
    step = _step_state(world, finish["id"])
    assert step["handoff_message_id"] is not None and finish["id"] not in queue_ids(world)[0]
    # While the PR is pending, the session rewrites the step as what is left; it stays with the session.
    pending = {"item_key": ITEM, "need": "complete", "ask": "algo-eval#87 waits on IG-11's review, then the prod release"}
    assert _agent(world).post("/api/steps", json=pending, headers=world.agent()).status_code == 200
    assert _step_state(world, finish["id"])["handoff_message_id"] is not None
    returned = _agent(world).post(
        f"/api/steps/{finish['id']}/return", json={"note": "algo-eval#87 merged and on prod"}, headers=world.agent()
    )
    assert returned.status_code == 200, returned.text
    step = _step_state(world, finish["id"])
    assert (step["handoff_message_id"], step["check_note"]) == (None, "algo-eval#87 merged and on prod")
    assert queue_ids(world)[0][0] == finish["id"]
    assert _item_state(world, item_id)["stage"] == "review"


def test_a_note_on_the_return_of_another_handed_step_is_its_check_note(world: World) -> None:
    _item(world)
    step = _step(world, "decide:memo", [])
    hand_off(world, step["id"], text="Which version?")
    rewrite = {"item_key": ITEM, "need": "decide:memo", "ask": "Send version B, which keeps the export?"}
    assert _agent(world).post("/api/steps", json=rewrite, headers=world.agent()).status_code == 200
    assert _agent(world).post(f"/api/steps/{step['id']}/return", json={}, headers=world.agent()).status_code == 200
    hand_off(world, step["id"], text="And the date?")
    rewrite["ask"] = "Send version B on Friday, which keeps the export?"
    assert _agent(world).post("/api/steps", json=rewrite, headers=world.agent()).status_code == 200
    assert _agent(world).post(
        f"/api/steps/{step['id']}/return", json={"note": "answered in the ask"}, headers=world.agent()
    ).status_code == 200
    shown = _step_state(world, step["id"])
    # The agent wrote the step again, so its text stays as the agent wrote it.
    assert (shown["check_note"], shown["ask"], shown["body"]) == (
        "answered in the ask", "Send version B on Friday, which keeps the export?", ""
    )


def test_a_returned_finish_step_opens_with_the_user_s_message_and_the_reply(world: World) -> None:
    """SPEC NEXT-37, feedback 329: on finish step 676 the user wrote "Don't hand them to Jake"; the session's reply
    went only into the check note and the step came back reading as before, still naming Jake: "the answer is
    totally in the wrong place"."""
    item_id = _item(world)
    last = _step(world, "decide:owners", [])
    assert _agent(world).post(
        f"/api/steps/{last['id']}/done", json={"note": "handed to Dawid, Jake and Nameer"}, headers=world.agent()
    ).status_code == 200
    finish = _step_state(world, _put(world, stage="done", summary="Tickets handed over", note="Tickets handed over.")["finish_step"])
    assert "Jake" in finish["body"]
    hand_off(world, finish["id"], text="Don't hand them to Jake, he is not technical")
    _put(world, summary="Every ticket is with Dawid, Michał or Nameer")
    returned = _agent(world).post(
        f"/api/steps/{finish['id']}/done",
        json={"note": "Nothing sits with Jake now. His two tickets went to Michał, with a comment."},
        headers=world.agent(),
    )
    assert returned.status_code == 200 and "back in" in returned.json()["returned"], returned.text
    shown = _step_state(world, finish["id"])
    handed = rank.parse_time(shown["updated_at"])
    assert (shown["ask"], shown["why"]) == ("Nothing sits with Jake now", "sweep: His two tickets went to Michał, with a comment.")
    assert shown["body"].split("\n\n") == [
        f"**You wrote on {handed.day} {handed:%b}:** Don't hand them to Jake, he is not technical",
        "**sweep's reply:** Nothing sits with Jake now. His two tickets went to Michał, with a comment.",
        "**The task:** PR 9",
        "**Where it stands:** Every ticket is with Dawid, Michał or Nameer",
    ]
    assert (shown["status"], shown["handoff_message_id"]) == ("open", None)
    assert queue_ids(world)[0][0] == finish["id"]
    conn = db.connect(world.db_path)
    try:
        kept = conn.execute("SELECT ask FROM step_versions WHERE step_id = ? ORDER BY id DESC", (finish["id"],)).fetchone()
    finally:
        conn.close()
    assert kept[0] == "Nothing sits with Jake now"
    # The same holds when the agent gives it back by closing the item again, and a one-sentence reply has a why
    # of its own.
    hand_off(world, finish["id"], text="And Dawid?")
    _put(world, stage="done", note="Dawid has WEB-13196 and knows it")
    shown = _step_state(world, finish["id"])
    assert (shown["ask"], shown["why"]) == (
        "Dawid has WEB-13196 and knows it", "sweep replied to your message on this step; only your press closes the task"
    )
    assert shown["body"].startswith(f"**You wrote on {handed.day} {handed:%b}:** And Dawid?\n\n**sweep's reply:** Dawid")
    assert _item_state(world, item_id)["stage"] == "review"


def test_another_handed_step_comes_back_only_with_its_answer_on_it(world: World) -> None:
    """SPEC NEXT-37: a step the user asked on comes back with the answer in its first lines. Left as it was, it needs
    the agent's reply as a note, which goes first on it; without one the return is refused with what to do."""
    _item(world)
    step = _step(world, "decide:memo", [])
    hand_off(world, step["id"], text="Which version keeps the export?")
    refused = _agent(world).post(f"/api/steps/{step['id']}/return", json={}, headers=world.agent())
    assert refused.status_code == 400, refused.text
    detail = refused.json()["detail"]
    assert "Which version keeps the export?" in detail and "cockpit step put" in detail and "--note" in detail
    assert _step_state(world, step["id"])["handoff_message_id"] is not None
    returned = _agent(world).post(
        f"/api/steps/{step['id']}/return", json={"note": "Version B keeps it."}, headers=world.agent()
    )
    assert returned.status_code == 200, returned.text
    shown = _step_state(world, step["id"])
    assert shown["ask"] == "Is the reply out?" and shown["handoff_message_id"] is None
    assert shown["body"].split("\n\n")[1:] == ["**sweep's reply:** Version B keeps it."]
    assert shown["body"].startswith("**You wrote on ") and "Which version keeps the export?" in shown["body"]


def test_a_handed_step_rewritten_in_the_second_of_the_hand_off_keeps_its_text(world: World) -> None:
    """All of this runs within one second: the hand-off notes the step's last version, so the agent's put of the
    body after it counts as the answer, and its put before it does not."""
    _item(world)
    step = _step(world, "decide:memo", [])
    rewritten = {"item_key": ITEM, "need": "decide:memo", "body": "Version A drops the export."}
    assert _agent(world).post("/api/steps", json=rewritten, headers=world.agent()).status_code == 200
    hand_off(world, step["id"], text="Which version keeps the export?")
    assert _agent(world).post(f"/api/steps/{step['id']}/return", json={}, headers=world.agent()).status_code == 400
    answered = {"item_key": ITEM, "need": "decide:memo", "body": "Version B keeps the export."}
    assert _agent(world).post("/api/steps", json=answered, headers=world.agent()).status_code == 200
    assert _agent(world).post(f"/api/steps/{step['id']}/return", json={}, headers=world.agent()).status_code == 200
    assert _step_state(world, step["id"])["body"] == "Version B keeps the export."


def test_the_hand_off_of_a_finish_step_tells_the_agent_to_reply_in_the_return_note(world: World) -> None:
    _item(world)
    finish = _step(world, "complete", [])
    message = hand_off(world, finish["id"], text="Did Ana see it?")
    conn = db.connect(world.db_path)
    try:
        delivered = delivery.compose(conn, store.get_message(conn, message["id"]))
    finally:
        conn.close()
    assert f'cockpit step return {finish["id"]} --as <your name> --note "<your reply>"' in delivered
    assert f"cockpit step done {finish['id']}" not in delivered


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
    assert (finish["need"], finish["ask"]) == ("complete", "On prod and waiting on no one")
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


def test_the_finish_step_asks_what_the_agent_s_note_says_was_done(world: World) -> None:
    """SPEC CONTROL-15, feedback 311: the note's first sentence is the ask, the rest the why; the body keeps it all."""
    _item(world)
    note = "PR renamed. Its title and description now match the change; CI is green."
    finish = _step_state(world, _put(world, stage="done", note=note)["finish_step"])
    assert finish["ask"] == "PR renamed"
    assert finish["why"] == "sweep: Its title and description now match the change; CI is green."
    assert f"**Why sweep thinks it is done:** {note}" in finish["body"]
    # A note of one phrase is the ask alone, and the why says who reports it and what the press does.
    other = {"key": "note:approved", "title": "Approve algo#1829", "stage": "review"}
    assert _agent(world).put("/api/items", json=other, headers=world.agent()).status_code == 200
    closed = _agent(world).put(
        "/api/items", json={"key": "note:approved", "archived": True, "note": "algo#1829 approved; Nameer merges"},
        headers=world.agent(),
    ).json()
    step = _step_state(world, closed["finish_step"])
    assert (step["ask"], step["why"]) == (
        "algo#1829 approved; Nameer merges", "sweep reports it is no longer needed; it closes when you press Close",
    )
    # With no note, the ask says who reports it.
    bare = {"key": "note:bare", "title": "Bare", "stage": "review"}
    assert _agent(world).put("/api/items", json=bare, headers=world.agent()).status_code == 200
    done = _agent(world).put("/api/items", json={"key": "note:bare", "stage": "done"}, headers=world.agent()).json()
    assert _step_state(world, done["finish_step"])["ask"] == "sweep reports it done"


def test_an_agent_s_close_of_a_merged_pr_closes_the_item_with_a_note(world: World, merged_pulls: set[str]) -> None:
    """SPEC CONTROL-15, feedback 312: a merge needs no finish step; the user's next step names it until they act."""
    item_id = _item(world)
    # A finish step from an earlier close is closed with it.
    earlier = _put(world, stage="done", note="approved")["finish_step"]
    merged_pulls.add("Keeper-Dating/algo#9")
    put = _put(world, stage="done", note="algo#9 merged")
    assert (put["stage"], put["finish_step"], put["merged"]) == ("done", None, "Keeper-Dating/algo#9")
    assert _item_state(world, item_id)["stage"] == "done" and _open_needs(world) == []
    assert _step_state(world, earlier)["status"] == "done"
    state = world.client.get("/api/state").json()
    assert [(entry["id"], entry["note"]) for entry in state["closed_recently"]["items"]] == [(item_id, "algo#9 merged")]
    assert [(entry["item_id"], entry["pull"], entry["title"], entry["closed_by"]) for entry in state["merged_closes"]] == [
        (item_id, "Keeper-Dating/algo#9", "PR 9", "agent:sweep"),
    ]
    # The user's next action on a step clears the line, also in the second the merge closed it.
    other = {"key": "note:other", "title": "Other", "stage": "review"}
    assert _agent(world).put("/api/items", json=other, headers=world.agent()).status_code == 200
    step = _agent(world).post("/api/steps", json={"item_key": "note:other", "need": "decide:x", "ask": "X?"}, headers=world.agent())
    assert world.client.post(f"/api/steps/{step.json()['step']['id']}/dismiss", json={}, headers=world.user()).status_code == 200
    assert world.client.get("/api/state").json()["merged_closes"] == []


def test_a_merge_does_not_close_a_finish_step_the_user_handed_back(world: World, merged_pulls: set[str]) -> None:
    """SPEC CONTROL-15: the merge is not all the user asked when they handed the finish step back; the step comes
    back only with a note on what was done, as any other close of the item."""
    item_id = _item(world)
    finish = _step(world, "complete", [{"text": "Task done", "closes": True}])
    hand_off(world, finish["id"], text="Merge it, get it to prod and warn Nameer")
    merged_pulls.add("Keeper-Dating/algo#9")
    refused = _agent(world).put("/api/items", json={"key": ITEM, "stage": "done"}, headers=world.agent())
    assert refused.status_code == 400 and "warn Nameer" in refused.json()["detail"]
    step = _step_state(world, finish["id"])
    assert (step["status"], step["handoff_message_id"] is not None) == ("open", True)
    assert _item_state(world, item_id)["stage"] == "review"
    put = _put(world, stage="done", note="algo#9 merged and on prod; Nameer warned")
    assert (put["merged"], put["finish_step"], put["stage"]) == (None, finish["id"], "review")
    step = _step_state(world, finish["id"])
    assert (step["status"], step["handoff_message_id"], step["check_note"]) == (
        "open", None, "algo#9 merged and on prod; Nameer warned"
    )


def test_the_merge_line_shows_each_item_once_and_goes_on_a_take(world: World, merged_pulls: set[str]) -> None:
    item_id = _item(world)
    merged_pulls.add("Keeper-Dating/algo#9")
    assert _put(world, stage="done", note="algo#9 merged")["merged"]
    # The agent takes the item back to work and closes it again: one line, for the latest close.
    assert _put(world, stage="building", summary="A follow-up")["stage"] == "building"
    assert _put(world, stage="done", note="algo#9 merged, follow-up included")["merged"]
    assert [entry["item_id"] for entry in world.client.get("/api/state").json()["merged_closes"]] == [item_id]
    # Taking a ready-next step to the top is an action on a step too.
    for n in range(5):
        _agent(world).post("/api/steps", json={"item_key": ITEM, "need": f"other:{n}", "ask": "X?"}, headers=world.agent())
    ready = queue_ids(world)[1]
    assert world.client.post(f"/api/steps/{ready[0]}/take", json={}, headers=world.user()).status_code == 200
    assert world.client.get("/api/state").json()["merged_closes"] == []


def test_a_merge_of_a_pr_the_item_no_longer_names_closes_nothing(
    world: World, merged_pulls: set[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """GitHub is asked before the put's transaction; a put in between that changes the item's PR wins."""
    item_id = _item(world)
    other_pr = {"label": "algo#10", "url": "https://github.com/Keeper-Dating/algo/pull/10"}
    note_item = {"key": "note:linked", "title": "Linked", "stage": "review", "links": [{"label": "algo#9", "url": "https://github.com/Keeper-Dating/algo/pull/9"}]}
    assert _agent(world).put("/api/items", json=note_item, headers=world.agent()).status_code == 200
    merged_pulls.add("Keeper-Dating/algo#9")

    def relinked(ref: str) -> bool:
        assert _agent(world).put("/api/items", json={"key": "note:linked", "links": [other_pr]}, headers=world.agent()).status_code == 200
        return ref in merged_pulls

    monkeypatch.setattr(github, "pull_merged", relinked)
    put = _agent(world).put("/api/items", json={"key": "note:linked", "stage": "done", "note": "merged"}, headers=world.agent()).json()
    assert put["merged"] is None and put["finish_step"] is not None and put["stage"] == "review"
    assert _item_state(world, item_id)["stage"] == "review"


def test_github_failures_are_github_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    """Any failure to learn whether a PR merged is a GitHubError, which the put turns into a finish step."""
    answers = iter([
        subprocess.CompletedProcess([], 0, stdout="null\n", stderr=""),
        subprocess.CompletedProcess([], 0, stdout="not json", stderr=""),
        subprocess.CompletedProcess([], 1, stdout="", stderr="HTTP 502"),
        subprocess.CompletedProcess([], 0, stdout='{"__typename": "PullRequest", "merged": true}', stderr=""),
    ])

    def run(*args: Any, **kwargs: Any) -> subprocess.CompletedProcess[str]:
        return next(answers)

    monkeypatch.setattr(github.subprocess, "run", run)
    for _ in range(3):
        with pytest.raises(github.GitHubError):
            github._number(github.MERGED_QUERY, "Keeper-Dating/algo#9")
    assert github._number(github.MERGED_QUERY, "Keeper-Dating/algo#9")["merged"] is True

    def missing(*args: Any, **kwargs: Any) -> subprocess.CompletedProcess[str]:
        raise FileNotFoundError("gh")

    monkeypatch.setattr(github.subprocess, "run", missing)
    with pytest.raises(github.GitHubError):
        github._number(github.MERGED_QUERY, "Keeper-Dating/algo#9")


def test_a_merged_pr_with_a_step_still_open_gets_a_finish_step(world: World, merged_pulls: set[str]) -> None:
    item_id = _item(world)
    _step(world, "reply:1", [])
    merged_pulls.add("Keeper-Dating/algo#9")
    put = _put(world, stage="done", note="algo#9 merged")
    assert put["merged"] is None and put["finish_step"] is not None
    assert _item_state(world, item_id)["stage"] == "review"
    assert world.client.get("/api/state").json()["merged_closes"] == []


def test_when_github_does_not_answer_the_close_gets_a_finish_step(
    world: World, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def fails(ref: str) -> bool:
        raise github.GitHubError("gh exited with 1")

    monkeypatch.setattr(github, "pull_merged", fails)
    item_id = _item(world)
    with caplog.at_level(logging.ERROR):
        put = _put(world, stage="done", note="algo#9 merged")
    assert put["merged"] is None and put["finish_step"] is not None
    assert _item_state(world, item_id)["stage"] == "review"
    assert "could not ask GitHub whether Keeper-Dating/algo#9 merged" in caplog.text
