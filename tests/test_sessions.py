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


def test_claude_runs_in_its_own_scope() -> None:
    command = sessions.claude_command(["claude", "agents"])
    assert command[:3] == ["systemd-run", "--user", "--scope"]
    assert command[-2:] == ["claude", "agents"]
