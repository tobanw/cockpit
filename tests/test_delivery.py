from __future__ import annotations

import json
import socket
import subprocess
import threading
from dataclasses import replace
from pathlib import Path

from fastapi.testclient import TestClient

from cockpit import cli, db, delivery, store
from tests.conftest import ORIGIN, SESSION_A, SESSION_B, World, make_session


def listen(path: Path) -> tuple[socket.socket, list[bytes]]:
    path.parent.mkdir(parents=True, exist_ok=True)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(str(path))
    server.listen(1)
    received: list[bytes] = []

    def accept() -> None:
        connection, _ = server.accept()
        with connection:
            received.append(connection.recv(65536))

    threading.Thread(target=accept, daemon=True).start()
    return server, received


def message(world: World, message_id: int) -> dict:
    conn = db.connect(world.db_path)
    try:
        return db.row(conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone())  # type: ignore[return-value]
    finally:
        conn.close()


def send(world: World, target: dict, text: str = "Go with A") -> dict:
    response = world.client.post("/api/messages", json={"text": text, "target": target}, headers=world.fela())
    assert response.status_code == 200, response.text
    return message(world, response.json()["id"])


def test_live_session_gets_the_socket_line(world: World, tmp_path: Path) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=4242)]
    server, received = listen(tmp_path / "socks" / "4242.sock")
    try:
        sent = send(world, {"session_id": SESSION_A})
    finally:
        server.close()
    assert sent["state"] == "sent" and sent["via"] == "socket"
    line = json.loads(received[0].decode())
    assert line["type"] == "user"
    assert line["message"]["content"].startswith("Message from Fela via Cockpit:")
    assert line["message"]["content"].endswith("Go with A")
    assert world.runner.calls == []


def test_socket_failure_is_recorded_and_never_resumes(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=4242)]
    sent = send(world, {"session_id": SESSION_A})
    assert sent["state"] == "failed"
    assert "uncertain" not in sent["detail"]  # nothing was written, so Retry is safe
    assert world.runner.calls == []


def test_stopped_session_is_resumed_in_its_directory(world: World, tmp_path: Path, monkeypatch) -> None:
    stopped = make_session(SESSION_A, pid=None, cwd=str(tmp_path))
    world.cache.sessions = [stopped]

    def runner(args, cwd):
        world.cache.sessions = [replace(stopped, pid=99)]  # the resumed process appears
        return world.runner(args, cwd)

    world.deliverer.run = runner
    world.runner.output = f"backgrounded · {SESSION_A[:8]}\n"
    sent = send(world, {"session_id": SESSION_A})
    assert sent["state"] == "sent" and sent["via"] == "resume"
    args, cwd = world.runner.calls[0]
    assert args[:4] == ["claude", "--bg", "--resume", SESSION_A]
    assert cwd == tmp_path


def test_resume_that_starts_a_copy_fails_loudly(world: World, tmp_path: Path) -> None:
    world.runner.output = (
        f"note: background session {SESSION_A[:8]} is open in another Claude Code process, so this started a copy"
        " as 9f8e7d6c.\nbackgrounded · 9f8e7d6c\n"
    )
    sent = send(world, {"session_id": SESSION_A})
    assert sent["state"] == "failed"
    assert "copy (9f8e7d6c)" in sent["detail"]


def test_item_routes_to_its_primary_session(world: World) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None, cwd="/"), make_session(SESSION_B, pid=None, cwd="/")]
    agent = TestClient(world.client.app, base_url=ORIGIN)
    item = agent.put(
        "/api/items", json={"key": "note:a", "title": "A", "sessions": [SESSION_B, SESSION_A]}, headers=world.agent()
    ).json()
    world.deliverer.lookup = lambda session_id: None  # stop after resolution
    sent = send(world, {"item_id": item["id"]})
    assert sent["session_id"] == SESSION_B
    assert sent["state"] == "failed"


def test_new_session_is_started_and_linked(world: World) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    item = agent.put("/api/items", json={"key": "note:a", "title": "Fix the thing"}, headers=world.agent()).json()
    sent = send(world, {"item_id": item["id"], "new_cwd": str(world.checkout)})
    assert sent["state"] == "sent" and sent["via"] == "new"
    assert sent["session_id"] == SESSION_B
    args, cwd = world.runner.calls[0]
    assert args[:8] == ["claude", "--bg", "--model", "opus", "--effort", "xhigh", "--name", "Fix the thing"]
    assert cwd == world.checkout
    state = world.client.get("/api/state").json()
    linked = next(entry for entry in state["items"] if entry["id"] == item["id"])
    assert linked["sessions"] == [SESSION_B]
    assert linked["touched_at"]


def test_a_to_do_s_new_session_learns_its_item_and_images(world: World) -> None:
    added = world.client.post("/api/items/add", json={"text": "Fill in the form\nBy Friday", "part": None},
                              headers=world.fela()).json()
    image = world.client.post(f"/api/items/{added['id']}/images", content=b"GIF89a\x00",
                              headers=world.fela() | {"content-type": "image/gif"}).json()
    sent = send(world, {"item_id": added["id"], "new_cwd": str(world.checkout)}, added["summary"])
    assert sent["state"] == "sent" and sent["via"] == "new"
    args, _ = world.runner.calls[0]
    assert args[7] == "Fill in the form"
    assert args[-1] == (
        "Message from Fela via Cockpit:\n\nFill in the form\nBy Friday\n\n---\n"
        f"Cockpit context: you are the session for item {added['id']}, Fill in the form (todo-{added['id']}).\n\n"
        f"Images on the item: {image['id']}; read one with `cockpit image get ID --out FILE`.\n\n"
        f"When you need Fela, put a step on item {added['id']} (`cockpit step put`); the sweeper ranks it in their queue."
    )
    item = next(entry for entry in world.client.get("/api/state").json()["items"] if entry["id"] == added["id"])
    assert item["sessions"] == [SESSION_B] and item["untriaged"] is False


def trusted_at_call(world: World) -> list[bool | None]:
    """Record, at each `claude --bg`, whether Claude's state trusts the test checkout."""
    seen: list[bool | None] = []

    def runner(args, cwd):
        projects = json.loads(world.claude_state.read_text())["projects"]
        seen.append(projects.get(str(world.checkout), {}).get("hasTrustDialogAccepted"))
        return world.runner(args, cwd)

    world.deliverer.run = runner
    return seen


def test_new_session_marks_its_untrusted_checkout_trusted_first(world: World) -> None:
    entry = {"hasTrustDialogAccepted": False, "lastCost": 1.5}
    world.claude_state.write_text(json.dumps({"projects": {str(world.checkout): entry}, "numStartups": 7}))
    seen = trusted_at_call(world)
    sent = send(world, {"new_cwd": str(world.checkout)})
    assert sent["state"] == "sent"
    assert seen == [True]
    state = json.loads(world.claude_state.read_text())
    assert state == {"projects": {str(world.checkout): {"hasTrustDialogAccepted": True, "lastCost": 1.5}}, "numStartups": 7}
    assert world.claude_state.stat().st_mode & 0o777 == 0o600


def test_resumed_session_in_a_worktree_marks_its_checkout_trusted_first(world: World) -> None:
    worktree = world.checkout / ".claude" / "worktrees" / "fix"
    worktree.mkdir(parents=True)
    world.claude_state.write_text(json.dumps({"projects": {str(world.checkout): {"hasTrustDialogAccepted": False}}}))
    stopped = make_session(SESSION_A, pid=None, cwd=str(worktree))
    world.cache.sessions = [stopped]
    seen = trusted_at_call(world)
    resume = world.deliverer.run

    def runner(args, cwd):
        world.cache.sessions = [replace(stopped, pid=99)]  # the resumed process appears
        return resume(args, cwd)

    world.deliverer.run = runner
    world.runner.output = f"backgrounded · {SESSION_A[:8]}\n"
    sent = send(world, {"session_id": SESSION_A})
    assert sent["state"] == "sent" and sent["via"] == "resume"
    assert seen == [True]


def test_new_session_adds_a_trusted_entry_for_a_checkout_without_one(world: World) -> None:
    seen = trusted_at_call(world)
    sent = send(world, {"new_cwd": str(world.checkout)})
    assert sent["state"] == "sent"
    assert seen == [True]
    assert json.loads(world.claude_state.read_text()) == {"projects": {str(world.checkout): delivery.TRUSTED_PROJECT}}


def test_trust_adds_an_entry_for_a_checkout_that_is_a_linked_worktree(tmp_path: Path) -> None:
    checkouts = tmp_path / "checkouts"
    skills = checkouts / "skills"
    (skills / "user-skills").mkdir(parents=True)
    (skills / ".git").write_text(f"gitdir: {checkouts}/agents/.git/worktrees/skills\n")
    claude_state = tmp_path / "claude.json"
    claude_state.write_text(json.dumps({"projects": {str(checkouts): {"hasTrustDialogAccepted": True}}}))
    delivery.trust_checkout(checkouts, claude_state, skills / "user-skills")
    projects = json.loads(claude_state.read_text())["projects"]
    assert projects == {str(checkouts): {"hasTrustDialogAccepted": True}, str(skills): delivery.TRUSTED_PROJECT}


def test_trust_leaves_other_directories_and_entries_alone(tmp_path: Path) -> None:
    checkouts = tmp_path / "checkouts"
    for name in ("algo", "matchmaking", "admin-portal"):
        (checkouts / name).mkdir(parents=True)
    (checkouts / "algo" / ".git").mkdir()  # matchmaking is a plain folder: the directory's trust covers it
    claude_state = tmp_path / "claude.json"
    text = json.dumps(
        {
            "projects": {
                str(tmp_path / "elsewhere"): {"hasTrustDialogAccepted": False},
                str(checkouts): {"hasTrustDialogAccepted": False},
                str(checkouts / "algo"): {"hasTrustDialogAccepted": True},
            }
        }
    )
    claude_state.write_text(text)
    (tmp_path / "elsewhere").mkdir()
    for cwd in (tmp_path / "elsewhere", checkouts, checkouts / "algo", checkouts / "matchmaking"):
        delivery.trust_checkout(checkouts, claude_state, cwd)
    assert claude_state.read_text() == text


def test_new_session_only_in_known_checkouts(world: World) -> None:
    response = world.client.post(
        "/api/messages", json={"text": "hi", "target": {"new_cwd": "/etc"}}, headers=world.fela()
    )
    assert response.status_code == 400


def test_agent_messages_carry_the_agent_prefix(world: World) -> None:
    assert delivery.prefixed("agent:sweep", "x").startswith("Message from agent sweep via Cockpit (another agent")
    assert delivery.prefixed("fela", "x").startswith("Message from Fela via Cockpit:")


def test_restart_marks_interrupted_messages_failed(world: World) -> None:
    conn = db.connect(world.db_path)
    try:
        conn.execute(
            "INSERT INTO messages (author, session_id, text, state, created_at)"
            " VALUES ('fela', ?, 'x', 'sending', '2026-10-04T10:00:00Z')",
            (SESSION_A,),
        )
        assert delivery.mark_interrupted(conn) == 1
        row = db.row(conn.execute("SELECT * FROM messages").fetchone())
    finally:
        conn.close()
    assert row["state"] == "failed"
    assert "uncertain" in row["detail"]


def resumable(world: World, tmp_path: Path, monkeypatch) -> None:
    world.cache.sessions = [make_session(SESSION_A, pid=None, cwd=str(tmp_path))]
    monkeypatch.setattr(delivery, "RESUME_SETTLE_SECONDS", 0.05)
    monkeypatch.setattr(delivery, "RESUME_POLL_SECONDS", 0.01)


def test_lookup_error_marks_the_message_failed(world: World) -> None:
    def broken(session_id):
        raise ValueError("claude agents printed garbage")

    world.deliverer.lookup = broken
    sent = send(world, {"session_id": SESSION_A})
    assert sent["state"] == "failed"
    assert sent["detail"] == "ValueError: claude agents printed garbage"


def test_a_session_named_like_a_copy_is_still_resumed(world: World, tmp_path: Path, monkeypatch) -> None:
    resumable(world, tmp_path, monkeypatch)
    stopped = world.cache.sessions[0]

    def runner(args, cwd):
        world.cache.sessions = [replace(stopped, pid=99, name="copy tweaks")]
        return world.runner(args, cwd)

    world.deliverer.run = runner
    world.runner.output = f'Resuming "copy tweaks"\nbackgrounded · {SESSION_A[:8]}\n'
    assert send(world, {"session_id": SESSION_A})["state"] == "sent"


def test_resume_timeout_is_uncertain(world: World, tmp_path: Path, monkeypatch) -> None:
    resumable(world, tmp_path, monkeypatch)

    def runner(args, cwd):
        raise subprocess.TimeoutExpired(args, 60)

    world.deliverer.run = runner
    sent = send(world, {"session_id": SESSION_A})
    assert sent["state"] == "failed"
    assert sent["detail"].startswith("Delivery uncertain:")


def test_resume_whose_process_never_shows_is_uncertain(world: World, tmp_path: Path, monkeypatch) -> None:
    resumable(world, tmp_path, monkeypatch)
    world.runner.output = f"backgrounded · {SESSION_A[:8]}\n"
    sent = send(world, {"session_id": SESSION_A})
    assert sent["state"] == "failed"
    assert sent["detail"].startswith("Delivery uncertain:")


def test_new_session_whose_uuid_is_not_found_is_sent_but_unlinked(world: World, monkeypatch) -> None:
    monkeypatch.setattr(delivery, "NEW_SESSION_LOOKUP_SECONDS", 0)
    monkeypatch.setattr(delivery, "NEW_SESSION_LOOKUP_PAUSE_SECONDS", 0)
    world.deliverer.short_id_to_uuid = lambda short_id: None
    agent = TestClient(world.client.app, base_url=ORIGIN)
    item = agent.put("/api/items", json={"key": "note:a", "title": "Fix the thing"}, headers=world.agent()).json()
    sent = send(world, {"item_id": item["id"], "new_cwd": str(world.checkout)})
    assert sent["state"] == "sent" and sent["session_id"] is None
    assert sent["detail"] == (
        f"started background session abcd1234 in {world.checkout}; its UUID was not found within 0 s"
        " (it is not in `claude agents`), so it is not linked to the item"
    )


def test_new_session_found_on_a_later_lookup_is_linked(world: World, monkeypatch) -> None:
    monkeypatch.setattr(delivery, "NEW_SESSION_LOOKUP_PAUSE_SECONDS", 0)
    lookups: list[str] = []

    def short_id_to_uuid(short_id: str) -> str | None:
        lookups.append(short_id)
        if len(lookups) == 1:
            raise RuntimeError("claude agents timed out")
        return SESSION_B if len(lookups) == 4 else None

    world.deliverer.short_id_to_uuid = short_id_to_uuid
    agent = TestClient(world.client.app, base_url=ORIGIN)
    item = agent.put("/api/items", json={"key": "note:a", "title": "Fix the thing"}, headers=world.agent()).json()
    sent = send(world, {"item_id": item["id"], "new_cwd": str(world.checkout)})
    assert lookups == ["abcd1234"] * 4
    assert sent["state"] == "sent" and sent["session_id"] == SESSION_B
    assert sent["detail"] == f"started background session abcd1234 in {world.checkout}"
    assert world.client.get("/api/state").json()["warnings"] == []


def test_unlinked_new_session_is_a_warning_and_keeps_the_sweeper_from_starting_another(
    world: World, monkeypatch
) -> None:
    monkeypatch.setattr(delivery, "NEW_SESSION_LOOKUP_SECONDS", 0)
    monkeypatch.setattr(delivery, "NEW_SESSION_LOOKUP_PAUSE_SECONDS", 0)
    world.deliverer.short_id_to_uuid = lambda short_id: None
    added = world.client.post("/api/items/add", json={"text": "Fill in the form", "part": None}, headers=world.fela()).json()
    assert added["untriaged"] is True
    sent = send(world, {"item_id": added["id"], "new_cwd": str(world.checkout)})
    state = world.client.get("/api/state").json()
    item = next(entry for entry in state["items"] if entry["id"] == added["id"])
    assert item["sessions"] == [] and item["untriaged"] is False
    conn = db.connect(world.db_path)
    try:
        assert store.untriaged_ids(conn) == set()
    finally:
        conn.close()
    warning = (
        f"Item {added['id']} (Fill in the form) has no session: message {sent['id']} {sent['detail']}."
        " Put the session's UUID (from `claude agents`) in the item's sessions, or archive the item."
    )
    assert state["warnings"] == [warning]
    assert f"WARNING: {warning}" in cli.summary(state)

    world.client.patch(f"/api/items/{added['id']}", json={"sessions": [SESSION_B]}, headers=world.fela())
    assert world.client.get("/api/state").json()["warnings"] == []


def test_message_on_a_step_carries_the_step(world: World, tmp_path: Path) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": "note:a", "title": "Fix the thing", "sessions": [SESSION_A]},
              headers=world.agent())
    step = agent.post("/api/steps", json={"item_key": "note:a", "need": "decide", "ask": "Pick A or B"},
                      headers=world.agent()).json()["step"]
    world.cache.sessions = [make_session(SESSION_A, pid=4242)]
    server, received = listen(tmp_path / "socks" / "4242.sock")
    try:
        sent = send(world, {"step_id": step["id"]})
    finally:
        server.close()
    assert sent["state"] == "sent" and sent["step_id"] == step["id"] and sent["session_id"] == SESSION_A
    content = json.loads(received[0].decode())["message"]["content"]
    assert f"this answers step {step['id']}" in content
    assert "The step asked: Pick A or B" in content
    assert f"cockpit step done {step['id']}" in content
