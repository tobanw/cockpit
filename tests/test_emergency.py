"""The emergency session (SPEC SESSION-21): a turn per message on the account the user picks, its replies read back
from Claude's stream of events, and the page and its calls served without the database."""

from __future__ import annotations

import os
import time
from pathlib import Path

import pytest

from cockpit import config, emergency
from tests.conftest import World

# Stands in for `claude -p`: records its arguments, account and prompt, then answers in stream-json. A prompt
# holding "slow" keeps it running until stopped.
FAKE = """#!/bin/sh
prompt=$(cat)
printf '%s\\n' "$*" > "$EMERGENCY_LOG.args"
printf '%s\\n' "${CLAUDE_CONFIG_DIR:-default}" "$COCKPIT_EMERGENCY" > "$EMERGENCY_LOG.env"
case "$prompt" in *slow*) sleep 60;; esac
echo '{"type":"system","subtype":"init"}'
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"systemctl --user status cockpit"}}]}}'
echo '{"type":"user","message":{"content":[{"type":"tool_result","is_error":true,"content":"auto mode blocked this"}]}}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Cockpit is running again."}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"Cockpit is running again."}'
"""


@pytest.fixture
def fake_claude(world: World, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "claude").write_text(FAKE)
    (bin_dir / "claude").chmod(0o755)
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ['PATH']}")
    monkeypatch.setenv("EMERGENCY_LOG", str(tmp_path / "fake"))
    monkeypatch.setattr(emergency, "STATE_PATH", tmp_path / "emergency.json")
    monkeypatch.setattr(emergency, "OUTPUT_DIR", tmp_path / "emergency")
    monkeypatch.setattr(emergency, "SCOPE", [])
    return tmp_path / "fake"


def wait_until_answered(world: World) -> dict:
    for _ in range(100):
        view = world.client.get("/api/emergency", headers=world.user()).json()
        if view["turns"] and not view["turns"][-1]["running"]:
            return view
        time.sleep(0.05)
    raise AssertionError("the turn never finished")


def test_user_sends_a_message_on_the_account_they_pick_and_reads_the_reply(world: World, fake_claude: Path) -> None:
    sent = world.client.post(
        "/api/emergency/send", json={"text": "The page is blank", "account": "work"}, headers=world.user()
    )
    assert sent.status_code == 200
    view = wait_until_answered(world)
    session_id = view["session_id"]
    assert view["cwd"] == str(world.settings.checkouts_dir)
    [turn] = view["turns"]
    assert turn["account"] == "work"
    assert turn["text"] == "The page is blank"
    assert turn["events"] == [
        {"kind": "call", "text": "Bash: systemctl --user status cockpit"},
        {"kind": "refused", "text": "auto mode blocked this"},
        {"kind": "says", "text": "Cockpit is running again."},
    ]
    args = Path(f"{fake_claude}.args").read_text()
    assert f"--session-id {session_id}" in args and "--model claude-opus-5-5" in args
    folder, flag = Path(f"{fake_claude}.env").read_text().split()
    assert folder == str(config.account("work").folder) and flag == "1"


def test_the_next_message_resumes_the_session_on_another_account(world: World, fake_claude: Path) -> None:
    world.client.post("/api/emergency/send", json={"text": "first", "account": "work"}, headers=world.user())
    session_id = wait_until_answered(world)["session_id"]
    transcript = config.account("personal").folder / "projects" / "-home" / f"{session_id}.jsonl"
    transcript.parent.mkdir(parents=True)
    transcript.write_text("{}\n")
    world.client.post("/api/emergency/send", json={"text": "second", "account": "personal"}, headers=world.user())
    view = wait_until_answered(world)
    assert view["session_id"] == session_id
    assert [turn["account"] for turn in view["turns"]] == ["work", "personal"]
    assert f"--resume {session_id}" in Path(f"{fake_claude}.args").read_text()
    assert Path(f"{fake_claude}.env").read_text().split()[0] == "default"


def test_the_main_page_lists_the_session_once_it_has_a_message(world: World, fake_claude: Path) -> None:
    assert world.client.get("/api/state").json()["emergency"] is None
    world.client.post("/api/emergency/send", json={"text": "slow", "account": "work"}, headers=world.user())
    listed = world.client.get("/api/state").json()["emergency"]
    assert listed["text"] == "slow" and listed["account"] == "work" and listed["running"]
    world.client.post("/api/emergency/stop", headers=world.user())
    wait_until_answered(world)
    assert not world.client.get("/api/state").json()["emergency"]["running"]


def test_an_unreadable_session_leaves_the_main_page_working(
    world: World, fake_claude: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def broken() -> None:
        raise PermissionError("emergency.json")

    monkeypatch.setattr(emergency, "summary", broken)
    state = world.client.get("/api/state")
    assert state.status_code == 200 and state.json()["emergency"] is None


def test_a_running_turn_refuses_another_message_until_stopped(world: World, fake_claude: Path) -> None:
    world.client.post("/api/emergency/send", json={"text": "slow", "account": "personal"}, headers=world.user())
    view = world.client.get("/api/emergency", headers=world.user()).json()
    assert view["turns"][0]["running"]
    busy = world.client.post("/api/emergency/send", json={"text": "again", "account": "personal"}, headers=world.user())
    assert busy.status_code == 409
    assert world.client.post("/api/emergency/start-over", headers=world.user()).status_code == 409
    world.client.post("/api/emergency/stop", headers=world.user())
    view = wait_until_answered(world)
    assert view["turns"][0]["events"] == [{"kind": "error", "text": "The turn ended before Claude finished."}]
    restarted = world.client.post("/api/emergency/start-over", headers=world.user()).json()
    assert restarted["session_id"] is None and restarted["turns"] == []


def test_a_turn_that_ends_early_says_so_after_what_claude_said(world: World, fake_claude: Path) -> None:
    world.client.post("/api/emergency/send", json={"text": "slow", "account": "personal"}, headers=world.user())
    output = Path(emergency._read_state()["turns"][0]["output"])
    output.write_text('{"type":"assistant","message":{"content":[{"type":"text","text":"Restarting Cockpit."}]}}\n')
    world.client.post("/api/emergency/stop", headers=world.user())
    view = wait_until_answered(world)
    assert view["turns"][0]["events"] == [
        {"kind": "says", "text": "Restarting Cockpit."},
        {"kind": "error", "text": "The turn ended before Claude finished."},
    ]


def test_the_session_resumes_from_a_transcript_only_the_work_account_holds(world: World, fake_claude: Path) -> None:
    world.client.post("/api/emergency/send", json={"text": "first", "account": "work"}, headers=world.user())
    session_id = wait_until_answered(world)["session_id"]
    transcript = config.account("work").folder / "projects" / "-home" / f"{session_id}.jsonl"
    transcript.parent.mkdir(parents=True)
    transcript.write_text("{}\n")
    world.client.post("/api/emergency/send", json={"text": "second", "account": "work"}, headers=world.user())
    wait_until_answered(world)
    assert f"--resume {session_id}" in Path(f"{fake_claude}.args").read_text()


@pytest.mark.parametrize("damaged", ["{", '{"session_id": null, "turns": [{}]}'])
def test_a_damaged_state_file_is_set_aside_and_the_page_keeps_working(
    world: World, fake_claude: Path, damaged: str
) -> None:
    emergency.STATE_PATH.write_text(damaged)
    assert world.client.get("/api/state").json()["emergency"] is None
    view = world.client.get("/api/emergency", headers=world.user())
    assert view.status_code == 200 and view.json()["turns"] == []
    assert [path.read_text() for path in emergency.STATE_PATH.parent.glob("emergency.broken-*.json")] == [damaged]
    sent = world.client.post("/api/emergency/send", json={"text": "help", "account": "personal"}, headers=world.user())
    assert sent.status_code == 200


def test_an_unknown_account_is_refused(world: World, fake_claude: Path) -> None:
    refused = world.client.post("/api/emergency/send", json={"text": "hi", "account": "other"}, headers=world.user())
    assert refused.status_code == 400
    assert "no Claude account 'other'" in refused.json()["detail"]


def test_the_page_lists_each_account_and_whether_it_is_signed_in(world: World, fake_claude: Path) -> None:
    view = world.client.get("/api/emergency", headers=world.user()).json()
    assert [account["name"] for account in view["accounts"]] == ["personal", "work"]
    assert view["session_id"] is None
    page = world.client.get("/emergency")
    assert page.status_code == 200
    assert '<script src="/static/emergency.js"' in page.text and "app.js" not in page.text


def test_the_page_works_while_the_database_is_broken(world: World, fake_claude: Path) -> None:
    world.db_path.write_text("not a database")
    assert world.client.get("/api/emergency", headers=world.user()).status_code == 200
    sent = world.client.post("/api/emergency/send", json={"text": "help", "account": "personal"}, headers=world.user())
    assert sent.status_code == 200


def test_only_the_signed_in_user_reaches_the_emergency_session(world: World, anonymous, fake_claude: Path) -> None:
    assert anonymous.get("/emergency").status_code == 302
    assert anonymous.get("/api/emergency").status_code == 401
    assert anonymous.post("/api/emergency/send", json={"text": "x", "account": "personal"}).status_code in (401, 403)


def test_the_permission_hook_leaves_dialogs_to_an_emergency_turn(monkeypatch: pytest.MonkeyPatch) -> None:
    from cockpit import cli

    monkeypatch.setenv("COCKPIT_EMERGENCY", "1")
    payload = {"session_id": "s", "cwd": "/", "tool_name": "Bash", "tool_input": {"command": "ls"}}
    assert cli.permission_ask(payload, "permission-hook") is None
