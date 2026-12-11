"""The briefing card (SPEC NEXT-71 to NEXT-75): the brief and nested details a put gives, what a returned card shows
as read, the rename and fresh-session suggestions, and live chat."""

from __future__ import annotations

import pytest

from cockpit import cards, db, delivery, review_sweep, sidechat, store
from cockpit.sessions import Session
from tests.conftest import SESSION_A, World
from tests.test_api import agent_client, put_item
from tests.test_sidechat import wait_for_answers

BRIEF = {"what": "Exports drop **done** tasks.", "recommendation": "Include them.", "why": "People expect a full copy."}
DETAILS = [
    {"title": "How export works", "body": "It reads open tasks.", "children": [{"title": "The query", "body": "One filter."}]},
    {"title": "Options", "body": "Include or add a toggle."},
]


def put(world: World, item: dict, **fields) -> dict:
    response = agent_client(world).post(
        "/api/steps", json={"item_key": item["key"], "need": "decide", **fields}, headers=world.agent()
    )
    assert response.status_code == 200, response.text
    return response.json()


def shown(world: World, step_id: int) -> dict:
    state = world.client.get("/api/state").json()
    return next(
        step for group in cards.STEP_GROUPS for step in state[group] if step["id"] == step_id
    )


def answer(world: World, step_id: int, text: str) -> None:
    response = world.client.post(f"/api/steps/{step_id}/hand-off", json={"text": text}, headers=world.user())
    assert response.status_code == 200, response.text


def test_a_card_carries_its_brief_and_nested_details_as_html(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    step = put(world, item, ask="Include done tasks?", brief=BRIEF, details=DETAILS)["step"]
    card = shown(world, step["id"])
    assert "<strong>done</strong>" in card["brief_html"]["what"]
    assert set(card["brief_html"]) == {"what", "recommendation", "why"}
    assert "One filter" in card["details"][0]["children"][0]["body_html"]
    assert card["returned"] is None


def test_a_new_card_without_a_brief_gets_a_hint(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    assert "brief" in put(world, item, ask="Include done tasks?")["hint"]


@pytest.mark.parametrize(("fields", "said"), [
    ({"brief": {"what": "x" * 501}}, "brief.what is 501 characters"),
    ({"brief": {"what": "word " * 90, "why": "word " * 111}}, "brief is 201 words"),
    ({"details": [{"title": "Empty"}]}, "is empty"),
    ({"details": [{"title": "1", "children": [{"title": "2", "children": [{"title": "3", "children": [
        {"title": "4", "body": "deep"}]}]}]}]}, "nested 4 levels deep"),
])
def test_a_brief_or_details_past_the_limits_is_refused(world: World, fields: dict, said: str) -> None:
    item = put_item(world, sessions=[SESSION_A])
    response = agent_client(world).post(
        "/api/steps", json={"item_key": item["key"], "need": "decide", "ask": "Include them?", **fields},
        headers=world.agent(),
    )
    assert response.status_code == 400, response.text
    assert said in response.text


def test_a_returned_card_says_what_the_user_read_and_what_is_new(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    step = put(world, item, ask="Include done tasks?", brief=BRIEF, body="Both work.", details=DETAILS)["step"]
    answer(world, step["id"], "What does a toggle cost?")
    assert shown(world, step["id"])["returned"] is None
    changed_options = {"title": "Options", "body": "A toggle is one day of work."}
    put(
        world, item, brief=BRIEF | {"recommendation": "Add a toggle.", "since_last": "I priced the toggle."},
        details=[DETAILS[0], changed_options, {"title": "Cost", "body": "One day."}],
    )
    returned = shown(world, step["id"])["returned"]
    assert returned["asked"] == "What does a toggle cost?"
    assert "I priced the toggle" in returned["since_html"]
    assert returned["unchanged"] == {"what": True, "recommendation": False, "why": True, "body": True, "draft": True}
    assert returned["details"] == {"0": "read", "0.0": "read", "1": "updated", "2": "new"}
    assert "Include them." in returned["previous"]["brief_html"]["recommendation"]


def test_a_note_left_from_an_earlier_turn_is_not_shown_as_new(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    step = put(world, item, ask="Include done tasks?", brief=BRIEF | {"since_last": "Old news."})["step"]
    answer(world, step["id"], "Check again")
    put(world, item, body="Checked: still true.")
    assert shown(world, step["id"])["returned"]["since_html"] == ""


def test_a_suggested_rename_shows_until_the_user_declines_it(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    step = put(world, item, ask="Include them?", brief=BRIEF, suggested_title={"title": "Export done tasks"})["step"]
    assert shown(world, step["id"])["suggest"]["title"] == "Export done tasks"
    response = world.client.post(
        f"/api/steps/{step['id']}/dismiss-suggestion", json={"kind": "title"}, headers=world.user()
    )
    assert response.status_code == 200, response.text
    assert shown(world, step["id"])["suggest"]["title"] is None
    put(world, item, suggested_title={"title": "Full task export"})
    assert shown(world, step["id"])["suggest"]["title"] == "Full task export"


def test_a_suggested_session_carries_the_agents_context(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    proposed = {"reason": "Most of this session was about sync.", "context": "Export drops done tasks; fix export.py."}
    step = put(world, item, ask="Include them?", brief=BRIEF, suggested_session=proposed)["step"]
    card = shown(world, step["id"])
    assert card["suggest"]["session"] == proposed
    assert "Include them?" in card["fresh_context"]
    response = world.client.post(
        f"/api/steps/{step['id']}/dismiss-suggestion", json={"kind": "session"}, headers=world.user()
    )
    assert response.status_code == 200, response.text
    assert shown(world, step["id"])["suggest"]["session"] is None


def test_a_long_session_is_offered_a_fresh_one(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    step = put(world, item, ask="Include them?", brief=BRIEF)["step"]
    with db.connect(world.db_path) as conn:
        for number in range(cards.FRESH_SESSION_EXCHANGES):
            conn.execute(
                "INSERT INTO messages (author, item_id, session_id, text, created_at, state)"
                " VALUES ('user', ?, ?, ?, ?, 'sent')",
                (item["id"], SESSION_A, f"turn {number}", db.now_iso()),
            )
    session = shown(world, step["id"])["suggest"]["session"]
    assert session == {"reason": "This session has had 8 of your messages.", "context": None}


@pytest.fixture
def live_copy(monkeypatch) -> list[str]:
    prompts: list[str] = []

    def fake(session: Session, text: str) -> tuple[str, dict]:
        prompts.append(text)
        return "Yes, both.", {}

    monkeypatch.setattr(sidechat, "ask_copy", fake)
    return prompts


def test_a_live_chat_waits_for_the_users_next_action_on_the_card(world: World, live_copy: list[str]) -> None:
    item = put_item(world, sessions=[SESSION_A])
    step = put(world, item, ask="Include them?", brief=BRIEF)["step"]
    response = world.client.post(
        f"/api/items/{item['id']}/ask",
        json={"session_id": SESSION_A, "step_id": step["id"], "text": "Text and CSV?", "mode": "live"},
        headers=world.user(),
    )
    assert response.status_code == 200, response.text
    wait_for_answers()
    state = world.client.get("/api/state").json()
    assert [(chat["mode"], chat["state"], chat["forwarded_message_id"]) for chat in state["side_chats"]] == [
        ("live", "answered", None)
    ]
    assert state["messages"] == []
    answer(world, step["id"], "Include them")
    state = world.client.get("/api/state").json()
    sent = state["messages"][0]
    assert "Include them" in sent["text"] and "Text and CSV?" in sent["text"] and "Yes, both." in sent["text"]
    assert [chat["forwarded_message_id"] for chat in state["side_chats"]] == [sent["id"]]


def test_a_reader_for_another_agents_card_is_given_the_card(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    step = put(world, item, ask="Include them?", brief=BRIEF)["step"]
    with db.connect(world.db_path) as conn:
        chat = sidechat.ask(conn, item["id"], step["id"], world.cache.sessions[0], "Why?", "live")
        prompt = sidechat.reader_prompt(conn, chat)
    assert "**Recommendation:** Include them." in prompt
    assert prompt.endswith("Why?")


def test_a_new_session_gets_the_brief_of_a_card_with_no_body(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    step = put(world, item, ask="Include done tasks?", brief=BRIEF)["step"]
    sent = world.client.post(
        f"/api/steps/{step['id']}/hand-off", json={"text": "Go ahead", "new_cwd": str(world.checkout)}, headers=world.user()
    )
    assert sent.status_code == 200, sent.text
    with db.connect(world.db_path) as conn:
        [message] = [store.get_message(conn, row["id"]) for row in conn.execute("SELECT id FROM messages")]
        text = delivery.compose(conn, message)
    assert "**What:** Exports drop **done** tasks." in text and "**Recommendation:** Include them." in text


def test_a_review_card_may_hold_its_summary_in_the_brief_alone() -> None:
    step = {"brief": {"what": "Adds a link.", "recommendation": "Would auto-approve."}, "body": ""}
    assert review_sweep._summary(step) == "**What:** Adds a link.\n\n**Recommendation:** Would auto-approve."
    assert review_sweep._summary({**step, "brief": '{"what": "Stored."}'}) == "**What:** Stored."
    assert review_sweep._summary({"brief": None, "body": ""}) == ""
