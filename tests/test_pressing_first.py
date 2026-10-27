"""SPEC RANK-17 (item 313): a step on work the user marked urgent or high priority waited seven hours in ready next,
behind four steps agents had returned to the user and then behind finish steps."""

from __future__ import annotations

from tests.conftest import SESSION_A, World
from tests.test_api import add_item, agent_client, put_item, put_step, queue_ids, run_sql, start_timer


def returned(world: World, step_id: int) -> None:
    handed = world.client.post(f"/api/steps/{step_id}/hand-off", json={"text": "Check it"}, headers=world.user())
    assert handed.status_code == 200, handed.text
    back = agent_client(world).post(f"/api/steps/{step_id}/return", json={"note": "Checked."}, headers=world.agent())
    assert back.status_code == 200, back.text


def set_priority(world: World, key: str, priority: str) -> None:
    edited = world.client.put("/api/items", json={"key": key, "priority": priority}, headers=world.user())
    assert edited.status_code == 200, edited.text


def test_a_high_priority_step_takes_the_place_of_a_step_an_agent_returned(world: World) -> None:
    put_item(world, sessions=[SESSION_A])
    steps = [put_step(world, need=f"n{n}", ask=f"Step {n}", score=70 - n)["step"] for n in range(4)]
    for step in steps:
        returned(world, step["id"])
    put_item(world, key="note:login", title="Nameer's login")
    set_priority(world, "note:login", "high")
    pressing = put_step(world, item_key="note:login", need="reply:1", ask="Send Nameer to Michał?", score=20)["step"]
    queue, ready = queue_ids(world)
    assert pressing["id"] in queue and len(queue) == 4
    assert ready == [steps[3]["id"]]


def test_a_high_priority_step_takes_a_finish_step_s_place_and_comes_before_waiting_finish_steps(world: World) -> None:
    agent = agent_client(world)
    finish_ids = []
    for n in range(6):
        key = f"note:done-{n}"
        put_item(world, key=key, title=f"Done work {n}")
        finish_ids.append(agent.put("/api/items", json={"key": key, "stage": "done", "note": "Shipped."},
                                    headers=world.agent()).json()["finish_step"])
    queue, ready = queue_ids(world)
    assert sorted(queue) == sorted(finish_ids[:4])

    put_item(world, key="note:login", title="Nameer's login")
    set_priority(world, "note:login", "urgent")
    pressing = put_step(world, item_key="note:login", need="reply:1", ask="Send Nameer to Michał?", score=20)["step"]
    queue, ready = queue_ids(world)
    assert queue[0] == pressing["id"] and len(queue) == 4
    # A strong step on normal work still waits behind the finish steps; a second urgent one takes a finish step's place.
    put_item(world, key="note:other", title="Other work")
    normal = put_step(world, item_key="note:other", need="read:1", ask="Read the note", score=90)["step"]
    second = put_step(world, item_key="note:login", need="reply:2", ask="Tell Toban too?", score=10)["step"]
    queue, ready = queue_ids(world)
    assert second["id"] in queue and normal["id"] in ready


def test_raising_the_priority_on_the_page_brings_the_step_into_the_queue(world: World) -> None:
    put_item(world)
    steps = [put_step(world, need=f"n{n}", ask=f"Step {n}", score=90 - n)["step"] for n in range(4)]
    put_item(world, key="note:login", title="Nameer's login")
    waiting = put_step(world, item_key="note:login", need="reply:1", ask="Send Nameer to Michał?", score=20)["step"]
    assert waiting["id"] in queue_ids(world)[1]
    set_priority(world, "note:login", "high")
    queue, ready = queue_ids(world)
    assert waiting["id"] in queue and ready == [steps[3]["id"]]


def test_the_user_s_own_take_and_a_started_step_keep_their_places(world: World) -> None:
    put_item(world)
    steps = [put_step(world, need=f"n{n}", ask=f"Step {n}", score=70 - n)["step"] for n in range(4)]
    weak = put_step(world, need="weak", ask="Weak step", score=10)["step"]
    assert world.client.post(f"/api/steps/{weak['id']}/take", json={}, headers=world.user()).status_code == 200
    start_timer(world, steps[1]["id"])
    assert world.client.post(f"/api/steps/{steps[1]['id']}/timer/pause", headers=world.user()).status_code == 200
    put_item(world, key="note:login", title="Nameer's login")
    set_priority(world, "note:login", "high")
    first = put_step(world, item_key="note:login", need="reply:1", ask="Send Nameer to Michał?", score=20)["step"]
    second = put_step(world, item_key="note:login", need="reply:2", ask="Tell Toban too?", score=20)["step"]
    third = put_step(world, item_key="note:login", need="reply:3", ask="Tell Cody too?", score=20)["step"]
    queue, ready = queue_ids(world)
    assert weak["id"] in queue and steps[1]["id"] in queue
    assert first["id"] in queue and second["id"] in queue and third["id"] in ready


def test_add_takes_the_priority_from_the_user_s_words(world: World) -> None:
    def added(text: str) -> dict:
        response = world.client.post("/api/items/add", json={"text": text, "part": None, "pinned": False},
                                     headers=world.user())
        assert response.status_code == 200, response.text
        return response.json()

    high = added("Nameer needs the score-store writer login, can you check? High priority.")
    assert high["priority"] == "high" and "priority" in high["user_fields"]
    assert added("This is urgent: the DAG fails")["priority"] == "urgent"
    assert added("Look at the eval page, not urgent")["priority"] == "normal"
    assert added("Low priority: rename the chip")["priority"] == "low"
    assert added("Why is the combiner slow?")["priority"] == "normal"


def test_an_agent_s_return_does_not_push_urgent_work_out(world: World) -> None:
    put_item(world, sessions=[SESSION_A])
    steps = [put_step(world, need=f"n{n}", ask=f"Step {n}", score=70 - n)["step"] for n in range(4)]
    put_item(world, key="note:login", title="Nameer's login")
    set_priority(world, "note:login", "urgent")
    pressing = put_step(world, item_key="note:login", need="reply:1", ask="Send Nameer to Michał?", score=20)["step"]
    for step in steps:
        returned(world, step["id"])
    queue, ready = queue_ids(world)
    assert pressing["id"] in queue and len(queue) == 4


def test_a_returned_step_started_at_once_keeps_its_place(world: World) -> None:
    put_item(world, sessions=[SESSION_A])
    steps = [put_step(world, need=f"n{n}", ask=f"Step {n}", score=70 - n)["step"] for n in range(4)]
    for step in steps:
        returned(world, step["id"])
    # The last of several returns in one second holds a place time a few seconds ahead of the clock. The user opens
    # it a moment after its return, not in the same second.
    run_sql(world, "UPDATE events SET at = '2026-10-27T08:00:00Z' WHERE kind = 'step.return'")
    start_timer(world, steps[3]["id"])
    assert world.client.post(f"/api/steps/{steps[3]['id']}/timer/pause", headers=world.user()).status_code == 200
    put_item(world, key="note:login", title="Nameer's login")
    set_priority(world, "note:login", "high")
    pressing = [put_step(world, item_key="note:login", need=f"reply:{n}", ask=f"Ask {n}", score=20)["step"] for n in range(4)]
    queue, ready = queue_ids(world)
    assert steps[3]["id"] in queue and pressing[3]["id"] in ready


def test_undo_of_a_snooze_brings_the_step_back_and_urgent_work_stays(world: World) -> None:
    put_item(world)
    steps = [put_step(world, need=f"n{n}", ask=f"Step {n}", score=70 - n)["step"] for n in range(4)]
    world.client.post(f"/api/steps/{steps[0]['id']}/snooze", json={"until": "2099-01-01T08:00:00Z"}, headers=world.user())
    put_item(world, key="note:login", title="Nameer's login")
    set_priority(world, "note:login", "urgent")
    pressing = put_step(world, item_key="note:login", need="reply:1", ask="Send Nameer to Michał?", score=20)["step"]
    world.client.post(f"/api/steps/{steps[0]['id']}/snooze", json={"until": None}, headers=world.user())
    queue, ready = queue_ids(world)
    assert steps[0]["id"] in queue and pressing["id"] in queue and ready == [steps[3]["id"]]


def test_undo_keeps_four_places_and_urgent_work_when_only_urgent_work_could_give_way(world: World) -> None:
    put_item(world)
    normal = put_step(world, need="n0", ask="Step 0", score=70)["step"]
    world.client.post(f"/api/steps/{normal['id']}/snooze", json={"until": "2099-01-01T08:00:00Z"}, headers=world.user())
    put_item(world, key="note:login", title="Nameer's login")
    set_priority(world, "note:login", "urgent")
    pressing = [put_step(world, item_key="note:login", need=f"reply:{n}", ask=f"Ask {n}", score=20)["step"] for n in range(4)]
    world.client.post(f"/api/steps/{normal['id']}/snooze", json={"until": None}, headers=world.user())
    queue, ready = queue_ids(world)
    # The step the user had not started waits behind four steps of urgent work, as it would have without the snooze.
    assert sorted(queue) == sorted(step["id"] for step in pressing) and ready == [normal["id"]]


def test_a_step_worked_on_in_its_place_keeps_it_after_a_closing_answer_is_undone(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    closing = {"text": "I've sent it myself; close", "closes": True}
    step = put_step(world, need="reply:1", ask="Is the reply out?", answers=[closing])["step"]
    start_timer(world, step["id"])
    run_sql(world, "UPDATE time_spans SET started_at = '2026-10-27T08:00:00Z'")  # worked on it a while in its place
    run_sql(world, "UPDATE steps SET queued_at = '2026-10-27T07:00:00Z'")
    body = {"step_id": step["id"], "how": "complete", "answer": closing["text"], "reason": "done", "session_id": SESSION_A}
    assert world.client.post(f"/api/items/{item['id']}/finish", json=body, headers=world.user()).status_code == 200
    assert world.client.post(f"/api/items/{item['id']}/reopen", headers=world.user()).status_code == 200
    put_item(world, key="note:login", title="Nameer's login")
    set_priority(world, "note:login", "urgent")
    for n in range(4):
        put_step(world, item_key="note:login", need=f"reply:{n}", ask=f"Ask {n}", score=20)
    assert step["id"] in queue_ids(world)[0]


def test_a_step_worked_on_before_its_hand_off_gives_way_once_returned(world: World) -> None:
    put_item(world, sessions=[SESSION_A])
    steps = [put_step(world, need=f"n{n}", ask=f"Step {n}", score=70 - n)["step"] for n in range(4)]
    start_timer(world, steps[3]["id"])
    for step in steps:
        returned(world, step["id"])  # the hand-off ends the timer, often in the second of the return
    put_item(world, key="note:login", title="Nameer's login")
    set_priority(world, "note:login", "high")
    pressing = [put_step(world, item_key="note:login", need=f"reply:{n}", ask=f"Ask {n}", score=20)["step"] for n in range(4)]
    queue, ready = queue_ids(world)
    assert sorted(queue) == sorted(step["id"] for step in pressing)


def test_add_leaves_the_priority_alone_for_a_mention_or_a_negation(world: World) -> None:
    def priority(text: str) -> str:
        response = world.client.post("/api/items/add", json={"text": text, "part": None, "pinned": False},
                                     headers=world.user())
        assert response.status_code == 200, response.text
        return response.json()["priority"]

    assert priority("Can you check score-store-writer-credentials for prod writes; Nameer may have solved it,"
                    " else I ask Michal. High priority.") == "high"
    assert priority("Urgent: the DAG fails") == "urgent"
    assert priority("Not high priority: rename the chip") == "normal"
    assert priority("Non-urgent: tidy the README") == "normal"
    assert priority("This is not particularly urgent") == "normal"
    assert priority("Check why high priority steps wait behind finish steps") == "normal"
    assert priority("This is not\nurgent. Clean up the README.") == "normal"
    assert priority("Not\nhigh priority: rename the chip.") == "normal"
    assert priority("This is very urgent. Check the DAG.") == "urgent"
    assert priority("It’s urgent: the DAG fails.") == "urgent"
    assert priority("Investigate the DAG." + "\n" * 100_000 + "Could you check?") == "normal"


def test_urgent_work_sorts_above_steps_agents_returned_and_below_the_user_s_own_take(world: World) -> None:
    # Feedback 334: an urgent quick read sat third in the queue, under two steps agents had returned hours before.
    put_item(world, sessions=[SESSION_A])
    steps = [put_step(world, need=f"n{n}", ask=f"Step {n}", score=70 - n)["step"] for n in range(2)]
    for step in steps:
        returned(world, step["id"])
    put_item(world, key="note:aq", title="AutoQuant scores")
    set_priority(world, "note:aq", "urgent")
    urgent = put_step(world, item_key="note:aq", need="read:aq-v2", ask="Did Nameer upload?", score=20)["step"]
    queue, _ = queue_ids(world)
    assert queue == [urgent["id"], steps[1]["id"], steps[0]["id"]]
    assert world.client.get("/api/state").json()["queue"][1]["returned"] is True
    put_step(world, need="n2", ask="Step 2", score=10)  # fills the fourth place, so the next step waits
    own = put_step(world, need="n3", ask="Step 3", score=5)["step"]
    taken = world.client.post(f"/api/steps/{own['id']}/take", json={}, headers=world.user())
    assert taken.status_code == 200, taken.text
    queue, _ = queue_ids(world)
    assert queue == [own["id"], urgent["id"], steps[1]["id"], steps[0]["id"]]


def test_a_finish_step_that_arrives_waits_when_urgent_steps_hold_every_place(world: World) -> None:
    put_item(world, key="note:login", title="Nameer's login")
    set_priority(world, "note:login", "urgent")
    urgent = [put_step(world, item_key="note:login", need=f"reply:{n}", ask=f"Ask {n}", score=20)["step"]["id"] for n in range(4)]
    put_item(world, key="note:done", title="Done work")
    finish = agent_client(world).put("/api/items", json={"key": "note:done", "stage": "done", "note": "Shipped."},
                                     headers=world.agent()).json()["finish_step"]
    queue, ready = queue_ids(world)
    assert sorted(queue) == sorted(urgent)
    assert ready == [finish]


def test_the_answer_to_a_question_the_user_added_comes_before_steps_agents_returned(world: World) -> None:
    """Item 325: the answer to a quick question (to-do 310) came at 06:11 and the user reached it at 10:42, after
    steps agents had returned to them."""
    put_item(world, sessions=[SESSION_A])
    steps = [put_step(world, need=f"n{n}", ask=f"Step {n}", score=70 - n)["step"] for n in range(4)]
    for step in steps:
        returned(world, step["id"])
    question = add_item(world, "How do the usage bars work?")
    answer = put_step(world, item_key=question["key"], need="read:usage-bars", ask="Read how the bars work", score=20)["step"]
    queue, ready = queue_ids(world)
    assert queue[0] == answer["id"] and len(queue) == 4
    set_priority(world, question["key"], "low")
    assert queue_ids(world)[0][0] != answer["id"]
