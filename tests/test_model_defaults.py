"""The model each kind of session starts on (SPEC CONTROL-35, model_defaults.py): new tasks, the sweeper and reviews,
each Automatic until the user picks a provider, model and effort on the Settings page."""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime

import pytest

from cockpit import config, db, model_defaults, parts, store, sweeper
from tests.conftest import World


@pytest.fixture
def both(monkeypatch) -> None:
    setup = config.setup()
    monkeypatch.setattr(config, "setup", lambda: replace(setup, providers=("claude", "codex"), default_provider="claude"))


def put(world: World, **body) -> tuple[int, dict]:
    response = world.client.put("/api/settings/models", json=body, headers=world.user())
    return response.status_code, response.json()


def start(world: World, conn, **target) -> dict:
    """A new session's message as the store records it, with `target`'s picks."""
    message = store.create_message(conn, "user", "Look at it", {"new_cwd": str(world.checkout), **target},
                                   world.settings.checkouts_dir)
    return store.get_message(conn, message["id"])


@pytest.mark.usefixtures("both")
def test_automatic_until_picked_and_the_page_gets_what_it_offers(world: World) -> None:
    shown = world.client.get("/api/settings", headers=world.user()).json()["models"]
    assert shown["picks"] == {"task": None, "sweeper": None, "review": None}
    assert shown["providers"]["sweeper"] == ["claude", "codex"]
    assert shown["options"]["codex"]["efforts"] == config.SESSION_OPTIONS["codex"]["efforts"]
    status, shown = put(world, role="task", provider="codex", model="gpt-6.1-terra", effort="medium")
    assert status == 200
    assert shown["picks"]["task"] == {"provider": "codex", "model": "gpt-6.1-terra", "effort": "medium"}
    status, shown = put(world, role="task", provider=None, model=None, effort=None)
    assert status == 200 and shown["picks"]["task"] is None


@pytest.mark.usefixtures("both")
@pytest.mark.parametrize("body,said", [
    ({"role": "chores", "provider": "claude", "model": config.MAIN_MODEL, "effort": "high"}, "no model default"),
    ({"role": "task", "provider": "gemini", "model": "default", "effort": None}, "not a provider"),
    ({"role": "task", "provider": "claude", "model": "gpt-6.2-sol", "effort": "high"}, "offers no model"),
    ({"role": "task", "provider": "claude", "model": config.MAIN_MODEL, "effort": "turbo"}, "offers no effort"),
    ({"role": "task", "provider": "claude", "model": None, "effort": "high"}, "names its model"),
])
def test_a_pick_the_setup_does_not_offer_is_refused(world: World, body: dict, said: str) -> None:
    status, answer = put(world, **body)
    assert status == 400 and said in answer["detail"]


def test_a_pick_the_setup_no_longer_offers_counts_as_automatic(world: World, monkeypatch) -> None:
    conn = db.connect(world.db_path)
    try:
        db.kv_set(conn, model_defaults.KEY, {"task": {"provider": "codex", "model": "gpt-6.2-sol", "effort": "high"}})
        assert config.setup().providers == ("claude",)
        assert model_defaults.get(conn, "task") is None
        assert model_defaults.task_provider(conn) == "claude"
    finally:
        conn.close()


@pytest.mark.usefixtures("both")
def test_a_new_task_starts_on_the_task_default_where_its_picks_leave_it_open(world: World) -> None:
    put(world, role="task", provider="codex", model="gpt-6.1-terra", effort="medium")
    conn = db.connect(world.db_path)
    try:
        plain = start(world, conn)
        assert plain["provider"] == "codex"
        assert plain["new_options"] == {"model": "gpt-6.1-terra", "effort": "medium", "account": None}
        # Its own model keeps the default's effort; another agent keeps that agent's defaults.
        own = start(world, conn, provider="codex", model="gpt-6-luna")
        assert own["new_options"] == {"model": "gpt-6-luna", "effort": "medium", "account": None}
        other = start(world, conn, provider="claude")
        assert other["provider"] == "claude" and other["new_options"] is None
    finally:
        conn.close()
    # The page's pickers start on the default (the test app offers Claude alone).
    put(world, role="task", provider="claude", model="claude-sonnet-5-5", effort="low")
    state = world.client.get("/api/state", headers=world.user()).json()
    assert state["default_provider"] == "claude"
    assert state["session_options"]["claude"]["models"][0]["name"] == "claude-sonnet-5-5"
    assert state["session_options"]["claude"]["effort"] == "low"


@pytest.mark.usefixtures("both")
def test_the_sweeper_prefers_its_default_and_falls_back_to_the_other(world: World, monkeypatch) -> None:
    available = {"claude": True, "codex": True}
    monkeypatch.setattr(parts, "provider_availability", lambda conn, now: available)
    put(world, role="sweeper", provider="codex", model="gpt-6.1-terra", effort="xhigh")
    conn = db.connect(world.db_path)
    try:
        assert sweeper.provider(conn, datetime.now(UTC)) == "codex"
        message = sweeper.launch(conn, "cockpit", "sweep", world.checkout, lambda sid: False, "sweep", [])
        assert message["provider"] == "codex"
        assert store.get_message(conn, message["id"])["new_options"] == {"model": "gpt-6.1-terra", "effort": "xhigh"}
        available.update(codex=False)
        assert sweeper.provider(conn, datetime.now(UTC)) == "claude"
        assert model_defaults.sweeper_pick(conn, "claude") == (config.MAIN_MODEL, config.SESSION_OPTIONS["claude"]["effort"])
    finally:
        conn.close()


@pytest.mark.usefixtures("both")
def test_a_review_takes_the_repository_s_model_then_the_review_default(world: World) -> None:
    conn = db.connect(world.db_path)
    try:
        assert model_defaults.review_pick(conn, None, None) == ("claude", config.MAIN_MODEL, "high")
        put(world, role="review", provider="codex", model="gpt-6.2-sol", effort="xhigh")
        put(world, role="task", provider="claude", model="claude-sonnet-5-5", effort="low")
        assert model_defaults.review_pick(conn, None, None) == ("codex", "gpt-6.2-sol", "xhigh")
        assert model_defaults.review_pick(conn, "codex", "gpt-6-luna") == ("codex", "gpt-6-luna", "high")
        assert model_defaults.review_pick(conn, "claude", None) == ("claude", config.MAIN_MODEL, "high")
        # A review names all three, so the task default leaves it alone.
        runs, model, effort = model_defaults.review_pick(conn, "claude", None)
        review = start(world, conn, provider=runs, model=model, effort=effort)
        assert review["new_options"] == {"model": config.MAIN_MODEL, "effort": "high", "account": None}
    finally:
        conn.close()
