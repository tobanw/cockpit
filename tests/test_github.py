from __future__ import annotations

from datetime import UTC, datetime, timedelta

from fastapi.testclient import TestClient

from cockpit import db, github
from tests.conftest import ORIGIN, World

NOW = datetime(2026, 10, 8, 10, 0, tzinfo=UTC)
PR_LINK = {"label": "algo#7", "url": "https://github.com/Keeper-Dating/algo/pull/7/files"}


def put(world: World, key: str, **fields) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    response = agent.put("/api/items", json={"key": key, "title": key} | fields, headers=world.agent())
    assert response.status_code == 200, response.text


def pulls_on_the_page(world: World) -> dict[str, dict | None]:
    return {item["key"]: item["pull"] for item in world.client.get("/api/state").json()["items"]}


def test_an_items_pr_is_its_gh_key_or_else_its_first_pull_link() -> None:
    assert github.pull_ref({"key": "gh:Keeper-Dating/admin-portal#1762", "links": [PR_LINK]}) == "Keeper-Dating/admin-portal#1762"
    ticket_links = [{"label": "AI-1", "url": "https://linear.app/x/issue/AI-1"}, PR_LINK]
    assert github.pull_ref({"key": "linear:AI-1", "links": ticket_links}) == "Keeper-Dating/algo#7"
    issue_link = [{"label": "an issue", "url": "https://github.com/Keeper-Dating/algo/issues/7"}]
    assert github.pull_ref({"key": "note:x", "links": issue_link}) is None


def test_github_is_asked_once_per_open_pr_and_the_page_tags_users_own(world: World) -> None:
    put(world, "gh:Keeper-Dating/algo#1")
    put(world, "linear:AI-1", links=[PR_LINK])
    put(world, "gh:Keeper-Dating/algo#2")
    put(world, "gh:Keeper-Dating/algo#3")
    world.client.put("/api/items", json={"key": "gh:Keeper-Dating/algo#3", "stage": "done"}, headers=world.user())
    put(world, "note:plain")
    answers = {
        "Keeper-Dating/algo#1": github.Pull(pull=True, author="user", mine=True),
        "Keeper-Dating/algo#7": github.Pull(pull=True, author="codyzkeeper", mine=False),
        "Keeper-Dating/algo#2": github.Pull(pull=False, author="user", mine=True),
    }
    asked: list[str] = []

    def ask(ref: str) -> github.Pull:
        asked.append(ref)
        return answers[ref]

    conn = db.connect(world.db_path)
    assert pulls_on_the_page(world)["gh:Keeper-Dating/algo#1"] is None
    assert github.check_once(conn, ask, {}, NOW) == sorted(answers)
    assert github.check_once(conn, ask, {}, NOW) == []
    assert sorted(asked) == sorted(answers)
    assert pulls_on_the_page(world) == {
        "gh:Keeper-Dating/algo#1": {"ref": "Keeper-Dating/algo#1", "mine": True},
        "linear:AI-1": {"ref": "Keeper-Dating/algo#7", "mine": False},
        # An issue is no PR, and the page tags it by its step alone.
        "gh:Keeper-Dating/algo#2": None,
        "gh:Keeper-Dating/algo#3": None,
        "note:plain": None,
    }


def test_a_failed_lookup_is_logged_and_asked_again_after_an_hour(world: World, caplog) -> None:
    put(world, "gh:Keeper-Dating/algo#1")
    calls: list[datetime] = []

    def broken(ref: str) -> github.Pull:
        calls.append(ref)
        raise github.GitHubError("Could not resolve to a Repository")

    conn = db.connect(world.db_path)
    failed: dict[str, datetime] = {}
    assert github.check_once(conn, broken, failed, NOW) == []
    assert "asking GitHub who opened Keeper-Dating/algo#1 failed: Could not resolve to a Repository" in caplog.text
    github.check_once(conn, broken, failed, NOW + timedelta(minutes=59))
    assert len(calls) == 1
    assert github.check_once(conn, lambda ref: github.Pull(pull=True, author="user", mine=True), failed, NOW + github.RETRY_AFTER) == [
        "Keeper-Dating/algo#1"
    ]
    assert failed == {}
