"""The sweeper's ideas for the user's next step (SPEC NEXT-45): put by agents, shown on the page, started or put
aside by the user."""

from __future__ import annotations

from fastapi.testclient import TestClient

from cockpit import cli, db
from tests.conftest import ORIGIN, World

IDEAS = [
    {"text": "Review Tony's dating pool PR", "why": "It waits on you since Thursday.", "project": "algo"},
    {"text": "Write the vision memo", "why": "", "project": ""},
]


def put(world: World, ideas: list[dict]) -> TestClient:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    response = agent.put("/api/ideas", json={"ideas": ideas}, headers=world.agent("sweep"))
    assert response.status_code == 200, response.text
    return agent


def test_the_sweeper_puts_ideas_that_the_page_shows_in_its_order(world: World) -> None:
    assert world.client.get("/api/state").json()["ideas"] == []
    put(world, IDEAS)
    shown = world.client.get("/api/state").json()["ideas"]
    assert [idea["text"] for idea in shown] == ["Review Tony's dating pool PR", "Write the vision memo"]
    assert [idea["id"] for idea in shown] == [1, 2]

    # A new put replaces the list; an idea it repeats keeps its id.
    put(world, [IDEAS[1], {"text": "Close the stale eval tickets", "why": "Three are done.", "project": ""}])
    shown = world.client.get("/api/state").json()["ideas"]
    assert [(idea["id"], idea["text"]) for idea in shown] == [
        (2, "Write the vision memo"),
        (3, "Close the stale eval tickets"),
    ]


def test_only_agents_put_ideas_and_the_list_stays_short(world: World) -> None:
    assert world.client.put("/api/ideas", json={"ideas": IDEAS}, headers=world.user()).status_code == 403
    agent = TestClient(world.client.app, base_url=ORIGIN)
    many = [{"text": f"Idea {n}", "why": "", "project": ""} for n in range(6)]
    assert "at most 5 ideas" in agent.put("/api/ideas", json={"ideas": many}, headers=world.agent("sweep")).text
    twice = [IDEAS[0], IDEAS[0]]
    assert "same text" in agent.put("/api/ideas", json={"ideas": twice}, headers=world.agent("sweep")).text


def test_start_makes_the_idea_a_to_do_whose_session_starts_in_its_checkout(world: World) -> None:
    put(world, IDEAS)
    started = world.client.post("/api/ideas/1/start", json={}, headers=world.user())
    assert started.status_code == 200, started.text
    body = started.json()
    assert body["item"]["key"].startswith("todo-")
    assert body["item"]["title"] == "Review Tony's dating pool PR"
    # The words are the sweeper's, and the to-do and the message that starts its session say so.
    said = "Started the sweeper's idea: Review Tony's dating pool PR\n\nThe sweeper's reason: It waits on you since Thursday."
    assert body["item"]["summary"] == said
    stored = world.client.get("/api/items", params={"key": body["item"]["key"]}).json()
    assert stored["title"] == "Review Tony's dating pool PR" and stored["summary"] == said
    assert body["message"]["author"] == "user" and body["message"]["new_cwd"] == str(world.checkout)
    assert body["message"]["text"] == said
    assert [idea["id"] for idea in world.client.get("/api/state").json()["ideas"]] == [2]

    # An idea without a checkout starts in the checkouts folder itself.
    second = world.client.post("/api/ideas/2/start", json={}, headers=world.user()).json()
    assert second["message"]["new_cwd"] == str(world.settings.checkouts_dir)

    assert world.client.post("/api/ideas/1/start", json={}, headers=world.user()).status_code == 404
    assert world.client.post("/api/ideas/1/start", json={}, headers=world.agent("sweep")).status_code == 403


def test_not_now_takes_an_idea_off_and_the_sweeper_sees_it_was_put_aside(world: World) -> None:
    agent = put(world, IDEAS)
    assert world.client.post("/api/ideas/2/set-aside", json={}, headers=world.user()).status_code == 200
    world.client.post("/api/ideas/1/start", json={}, headers=world.user())
    listing = agent.get("/api/ideas", headers=world.agent("sweep")).json()
    assert [(entry["how"], entry["text"]) for entry in listing["set_aside"]] == [
        ("started", "Review Tony's dating pool PR"),
        ("set aside", "Write the vision memo"),
    ]
    # A put prepared before those presses leaves both out.
    again = agent.put(
        "/api/ideas",
        json={"ideas": [*IDEAS, {"text": "Plan the rollout", "why": "", "project": ""}]},
        headers=world.agent("sweep"),
    ).json()
    assert [idea["text"] for idea in again["ideas"]] == ["Plan the rollout"]
    assert again["left_out"] == ["Review Tony's dating pool PR", "Write the vision memo"]
    listing = agent.get("/api/ideas", headers=world.agent("sweep")).json()
    text = cli.ideas_text(listing)
    assert "Plan the rollout" in text and "set aside: Write the vision memo" in text
    conn = db.connect(world.db_path)
    try:
        kinds = [row[0] for row in conn.execute("SELECT kind FROM events WHERE kind LIKE 'idea.%' ORDER BY id")]
    finally:
        conn.close()
    assert kinds == ["idea.set_aside", "idea.started"]
