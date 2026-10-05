from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from cockpit import cli, spec
from tests.conftest import ORIGIN, World


def test_goals_keep_ids_by_number_or_same_text() -> None:
    current = [{"id": 4, "text": "Ship A"}, {"id": 5, "text": "Fix B"}]
    assert cli.goals_body(current, ["#5 Fix B by Friday", "Ship A", "New C"]) == [
        {"id": 5, "text": "Fix B by Friday"},
        {"id": 4, "text": "Ship A"},
        {"id": None, "text": "New C"},
    ]


def test_summary_and_lean_json(world: World) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": "note:a", "title": "A", "stage": "building"}, headers=world.agent())
    step = agent.post(
        "/api/steps", json={"item_key": "note:a", "need": "decide", "ask": "Pick **A**", "body": "*context*",
                            "details": [{"title": "More", "body": "x"}]},
        headers=world.agent(),
    ).json()["step"]
    world.client.post(f"/api/steps/{step['id']}/pin", json={}, headers=world.fela())
    state = world.client.get("/api/state").json()
    text = cli.summary(state)
    assert f"1. step {step['id']} pinned #1" in text
    lean = cli.lean(state)
    queued = lean["queue"][0]
    assert "item" not in queued and "body_html" not in queued and "ask_html" not in queued
    assert queued["details"] == [{"title": "More", "body": "x"}]
    assert all("last_message_html" not in session for session in lean["waiting_sessions"])


TODOS_HEAD = "Fela's to-dos (Fela does these by hand; leave them to Fela):"


def test_get_lists_fela_s_open_to_dos_after_the_queue_and_only_when_there_are_some(world: World) -> None:
    assert TODOS_HEAD not in cli.summary(world.client.get("/api/state").json())
    done = world.client.post("/api/todos", json={"text": "Renew passport"}, headers=world.fela()).json()
    world.client.post(f"/api/todos/{done['id']}/done", headers=world.fela())
    state = world.client.get("/api/state").json()
    assert TODOS_HEAD not in cli.summary(state)
    assert [todo["id"] for todo in cli.lean(state)["todos"]] == [done["id"]]

    first = world.client.post("/api/todos", json={"text": "Call the bank"}, headers=world.fela()).json()
    second = world.client.post("/api/todos", json={"text": "Book flights"}, headers=world.fela()).json()
    text = cli.summary(world.client.get("/api/state").json())
    block = f"\n\n{TODOS_HEAD}\n  #{first['id']} Call the bank\n  #{second['id']} Book flights\n\nItems by who holds the ball:"
    assert block in text
    assert text.index("Queue (Fela's order):") < text.index(TODOS_HEAD)
    assert "Renew passport" not in text


def test_item_by_key_lists_every_step(world: World) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": "gh:Keeper-Dating/algo#7", "title": "PR 7"}, headers=world.agent())
    for need in ("merge", "review:abc"):
        agent.post("/api/steps", json={"item_key": "gh:Keeper-Dating/algo#7", "need": need, "ask": need},
                   headers=world.agent())
    first = agent.get("/api/items", params={"key": "gh:Keeper-Dating/algo#7"}, headers=world.agent()).json()
    world.client.post(f"/api/steps/{first['steps'][0]['id']}/dismiss", json={}, headers=world.fela())
    item = agent.get("/api/items", params={"key": "gh:Keeper-Dating/algo#7"}, headers=world.agent()).json()
    assert [(step["need"], step["status"]) for step in item["steps"]] == [("merge", "dismissed"), ("review:abc", "open")]
    assert agent.get("/api/items", params={"key": "note:none"}, headers=world.agent()).status_code == 404


def route_cli_to(world: World, monkeypatch) -> None:
    """Send the CLI's HTTP calls to the test app as an agent."""
    agent = TestClient(world.client.app, base_url=ORIGIN)

    def call(method: str, path: str, body: Any, name: str | None) -> Any:
        response = agent.request(method, path, json=body, headers=world.agent(name or "reader"))
        if response.status_code >= 400:
            raise cli.CockpitError(f"HTTP {response.status_code}: {response.json()['detail']}")
        return response.json()

    monkeypatch.setattr(cli, "call", call)


def test_feedback_mark_read_by_ids_leaves_the_rest_unread(world: World, monkeypatch, capsys) -> None:
    ids = [
        world.client.post(
            "/api/feedback", json={"text": text, "target": target, "quote": "", "step_id": None, "item_id": None},
            headers=world.fela(),
        ).json()["id"]
        for text, target in (("general", ""), ("on a row", "spec:ONE-1"))
    ]
    route_cli_to(world, monkeypatch)
    assert cli.main(["feedback", "--mark-read", "spec-keeper", "--ids", str(ids[1])]) == 0
    unread = world.client.get("/api/feedback").json()
    assert [entry["id"] for entry in unread] == [ids[0]]
    assert cli.main(["feedback", "--mark-read", "spec-keeper", "--ids", str(ids[1])]) == 1
    assert "not unread feedback" in capsys.readouterr().err
    assert cli.main(["feedback", "--mark-read", "spec-keeper"]) == 1


def test_spec_get_edit_and_put_go_through_the_server(world: World, tmp_path: Path, monkeypatch) -> None:
    route_cli_to(world, monkeypatch)
    out = tmp_path / "spec.md"
    version = cli.main(["spec", "get", "--out", str(out)]) == 0 and spec.version(out.read_text())
    row = next(line for line in out.read_text().splitlines() if line.startswith("| ONE-1"))
    (tmp_path / "old").write_text(row + "\n")
    (tmp_path / "new").write_text(row.replace("| Should |", "| Must |"))
    assert cli.main(["spec", "edit", "--as", "spec-keeper", "--old-file", str(tmp_path / "old"),
                     "--new-file", str(tmp_path / "new")]) == 0
    assert "| Must |" in (world.spec_repo / "docs" / "SPEC.md").read_text()
    assert cli.main(["spec", "put", "--as", "spec-keeper", "--version", version, str(out)]) == 1


def test_guidance_prints_fela_s_priority_messages_oldest_first(world: World, monkeypatch, capsys) -> None:
    route_cli_to(world, monkeypatch)
    assert cli.main(["guidance"]) == 0
    assert capsys.readouterr().out == "(no priority messages from Fela)\n"
    for text in ("Groom first", "Then the final judge PRs,\nmost of them"):
        world.client.post("/api/guidance", json={"text": text}, headers=world.fela())
    assert cli.main(["guidance"]) == 0
    stamp = r"\d{4}-\d\d-\d\d \d\d:\d\d UTC"
    expected = rf"Message 1, {stamp}:\nGroom first\n\nMessage 2, {stamp}:\nThen the final judge PRs,\nmost of them\n"
    assert re.fullmatch(expected, capsys.readouterr().out)


def test_step_checked_records_the_note(world: World, monkeypatch) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": "note:a", "title": "A"}, headers=world.agent())
    step = agent.post("/api/steps", json={"item_key": "note:a", "need": "n", "ask": "Ask"}, headers=world.agent()).json()
    route_cli_to(world, monkeypatch)
    assert cli.main(["step", "checked", str(step["step"]["id"]), "--as", "sweep", "--note", "PR open, CI green"]) == 0
    shown = world.client.get("/api/state").json()["queue"][0]
    assert (shown["checked_by"], shown["check_note"]) == ("agent:sweep", "PR open, CI green")
