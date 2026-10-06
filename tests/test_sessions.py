from __future__ import annotations

import json
from pathlib import Path

from cockpit import sessions

SESSION = "33333333-3333-4333-8333-333333333333"


def assistant(message_id: str, *blocks: dict) -> dict:
    return {"type": "assistant", "message": {"id": message_id, "role": "assistant", "content": list(blocks)}}


def text(value: str) -> dict:
    return {"type": "text", "text": value}


def test_last_message_is_the_whole_last_assistant_message(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(sessions, "PROJECTS_DIR", tmp_path)
    entries = [
        assistant("m1", text("old answer")),
        {"type": "user", "message": {"role": "user", "content": "go on"}},
        assistant("m2", text("Part one: " + "x" * 5000)),
        assistant("m2", {"type": "tool_use", "id": "t", "name": "Bash", "input": {}}),
        assistant("m2", text("Part two: pick A or B?")),
        {"type": "system", "subtype": "turn_duration"},
    ]
    project = tmp_path / "-home-x"
    project.mkdir()
    (project / f"{SESSION}.jsonl").write_text("\n".join(json.dumps(entry) for entry in entries) + "\n")
    message = sessions.last_message(SESSION)
    assert message.startswith("Part one: ")
    assert message.endswith("Part two: pick A or B?")
    assert "old answer" not in message


def test_last_message_without_transcript_is_empty(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(sessions, "PROJECTS_DIR", tmp_path)
    assert sessions.last_message(SESSION) == ""


def write_transcript(tmp_path: Path, entries: list[dict]) -> None:
    project = tmp_path / "-home-x"
    project.mkdir(exist_ok=True)
    (project / f"{SESSION}.jsonl").write_text("\n".join(json.dumps(entry) for entry in entries) + "\n")


def limit_error(stamp: str) -> dict:
    return assistant("m3", text("You've hit your weekly limit · resets Oct 10, 12pm (UTC)")) | {
        "timestamp": stamp, "error": "rate_limit", "isApiErrorMessage": True,
    }


def test_limit_stop_is_the_limit_line_and_time_of_a_turn_that_ended_on_the_usage_limit(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(sessions, "PROJECTS_DIR", tmp_path)
    write_transcript(tmp_path, [
        assistant("m1", text("working on it")),
        {"type": "user", "message": {"role": "user", "content": "go on"}},
        limit_error("2026-10-06T13:36:42.201Z"),
        {"type": "system", "subtype": "turn_duration"},
    ])
    assert sessions.limit_stop(SESSION) == ("You've hit your weekly limit · resets Oct 10, 12pm (UTC)", "2026-10-06T13:36:42.201Z")


def test_limit_stop_is_none_once_a_later_turn_answered(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(sessions, "PROJECTS_DIR", tmp_path)
    write_transcript(tmp_path, [limit_error("2026-10-06T13:36:42.201Z"), assistant("m4", text("Continuing."))])
    assert sessions.limit_stop(SESSION) is None
    assert sessions.limit_stop("44444444-4444-4444-8444-444444444444") is None


def test_claude_runs_in_its_own_scope() -> None:
    command = sessions.claude_command(["claude", "agents"])
    assert command[:3] == ["systemd-run", "--user", "--scope"]
    assert command[-2:] == ["claude", "agents"]
