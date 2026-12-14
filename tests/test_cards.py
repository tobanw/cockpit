"""The briefing card (SPEC NEXT-71 to NEXT-75): the brief and nested details a put gives, what a returned card shows
as read, the rename and fresh-session suggestions, and live chat."""

from __future__ import annotations

from datetime import UTC, datetime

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
    assert session == {"reason": "The current session has had 8 of your messages.", "context": None}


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


def test_a_reply_to_one_card_does_not_fold_another_card_of_the_task(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    first = put(world, item, ask="Include done tasks?", brief=BRIEF)["step"]
    answer(world, first["id"], "Yes")
    world.client.post(f"/api/steps/{first['id']}/done", json={}, headers=world.agent())
    other = agent_client(world).post(
        "/api/steps", json={"item_key": item["key"], "need": "read:result", "ask": "Read the result", "brief": BRIEF},
        headers=world.agent(),
    ).json()["step"]
    assert shown(world, other["id"])["returned"] is None


def test_a_card_handed_to_a_new_session_goes_to_it_from_then_on(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    step = put(world, item, ask="Include done tasks?", brief=BRIEF, session_id=SESSION_A)["step"]
    sent = world.client.post(
        f"/api/steps/{step['id']}/hand-off", json={"text": "Go", "new_cwd": str(world.checkout)}, headers=world.user()
    ).json()
    new = "33333333-3333-4333-8333-333333333333"
    with db.connect(world.db_path) as conn:
        delivery._after_send(conn, store.get_message(conn, sent["id"]), True, new)
        assert store.get_step(conn, step["id"])["session_id"] == new


def test_task_done_with_no_words_carries_a_live_chat(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    step = put(world, item, ask="Include done tasks?", brief=BRIEF)["step"]
    with db.connect(world.db_path) as conn:
        assert not store._takes_page_answers(conn, step["id"])
        conn.execute(
            "INSERT INTO side_chats (item_id, step_id, session_id, question, answer, state, asked_at, mode)"
            " VALUES (?, ?, ?, 'Why?', 'Because.', 'answered', ?, 'live')",
            (item["id"], step["id"], SESSION_A, "2020-01-01T00:00:00Z"),
        )
        assert store._takes_page_answers(conn, step["id"])
        # An exchange not yet sent stays on the page however old it is.
        assert [chat["question"] for chat in sidechat.recent(conn, datetime.now(UTC))] == ["Why?"]


def test_a_repeat_that_leaves_defaults_out_is_no_rewrite() -> None:
    bare = [{"title": "How", "body": "x"}]
    assert store._comparable("details", bare) == store._comparable("details", store._whole_details(bare))
    asked = {"reason": "Long.", "context": "Goal."}
    assert store._comparable("suggested_session", asked) == store._comparable("suggested_session", asked | {"session_id": "s"})


def test_a_brief_renders_as_a_body_does_and_a_fresh_context_has_a_limit(world: World) -> None:
    item = put_item(world, sessions=[SESSION_A])
    html = store.brief_html({"what": "A **bold** [link](https://example.com)."}, {}, store.NO_REFS)["what"]
    assert "<strong>bold</strong>" in html and 'href="https://example.com"' in html
    step = put(world, item, ask="Include done tasks?", suggested_session={"reason": "Long.", "context": "g" * 7999})["step"]
    assert step["suggested_session"]["session_id"] == SESSION_A


@pytest.mark.parametrize("words", ["Start with the repeating ones.", ""])
def test_a_fresh_sessions_brief_follows_the_words_and_take_back_leaves_it_out(world: World, words: str) -> None:
    item = put_item(world, sessions=[SESSION_A])
    step = put(world, item, ask="Include them?", brief=BRIEF)["step"]
    # The brief has a limit of its own, so words near theirs still go, and its edges are trimmed.
    long = words + "x" * 19_000 if words else ""
    sent = world.client.post(
        f"/api/steps/{step['id']}/hand-off",
        json={"text": long, "brief": "Take over this task.\n" + "y" * 30_000 if words else "Take over this task.\n", "new_cwd": str(world.checkout)}, headers=world.user(),
    )
    assert sent.status_code == 200, sent.text
    brief = ("Take over this task.\n" + "y" * 30_000) if words else "Take over this task."
    assert sent.json()["text"] == "\n\n".join(part for part in (long, brief) if part)
    back = world.client.post(f"/api/steps/{step['id']}/return", json={}, headers=world.user())
    assert back.status_code == 200, back.text
    assert back.json()["unsent"] == long
