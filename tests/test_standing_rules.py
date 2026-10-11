from __future__ import annotations

import json
from pathlib import Path

import pytest

from cockpit.standing_rules import ALLOW, install, with_rules

HOOK = Path("/venv/bin/cockpit-attribution-hook")
SETTINGS = {
    "permissions": {
        "allow": ["Bash(gh pr edit:*)", "Bash(cockpit get *)", "EnterWorktree"],
        "deny": [],
        "ask": ["Bash(gcloud * --project keeper-dating-prod *)"],
        "defaultMode": "auto",
    },
    "autoMode": {"allow": ["$defaults", "Writing step drafts in a session's job folder is fine."]},
    "hooks": {"PermissionDenied": [{"hooks": [{"type": "command", "command": "cockpit permission report"}]}]},
}


def test_adds_the_rules_and_keeps_everything_else() -> None:
    settings = with_rules(SETTINGS, HOOK)
    allow = settings["permissions"]["allow"]
    assert allow[:2] == ["Bash(gh pr edit:*)", "EnterWorktree"]
    assert allow[2:] == ALLOW
    assert "Bash(cockpit get *)" not in allow
    assert {key: settings["permissions"][key] for key in ("deny", "ask", "defaultMode")} == {
        key: SETTINGS["permissions"][key] for key in ("deny", "ask", "defaultMode")
    }
    assert settings["autoMode"] == SETTINGS["autoMode"]
    assert settings["hooks"]["PermissionDenied"] == SETTINGS["hooks"]["PermissionDenied"]
    assert SETTINGS["permissions"]["allow"] == ["Bash(gh pr edit:*)", "Bash(cockpit get *)", "EnterWorktree"]


def test_the_hook_checks_every_comment_and_review() -> None:
    groups = with_rules(SETTINGS, HOOK)["hooks"]["PreToolUse"]
    checked = {(group["matcher"], handler.get("if")) for group in groups for handler in group["hooks"]}
    assert checked == {
        ("Bash", "Bash(gh pr comment *)"),
        ("Bash", "Bash(gh issue comment *)"),
        ("Bash", "Bash(gh pr review *)"),
        ("mcp__claude_ai_Linear__save_comment", None),
    }
    assert all(h["command"] == str(HOOK) and h["onFailure"] == "block" for g in groups for h in g["hooks"])


def test_no_plain_file_reads_and_comments_only_on_keeper_dating() -> None:
    for rule in ALLOW:
        assert not rule.startswith(("Bash(cat", "Bash(grep", "Bash(sed", "Bash(head", "Bash(tail", "Bash(echo"))
        if " comment " in rule:
            assert "Keeper-Dating/" in rule


def test_applying_twice_changes_nothing() -> None:
    once = with_rules(SETTINGS, HOOK)
    assert with_rules(once, HOOK) == once


def test_install_writes_once_and_keeps_the_first_version(tmp_path: Path) -> None:
    hook = tmp_path / "cockpit-attribution-hook"
    hook.write_text("")
    path = tmp_path / "settings.json"
    path.write_text(json.dumps(SETTINGS, indent=2) + "\n")
    diff = install(path, hook)
    assert '+      "Bash(git log *)",' in diff
    assert '-      "Bash(cockpit get *)",' in diff
    assert json.loads(path.read_text()) == with_rules(SETTINGS, hook)
    assert json.loads((tmp_path / "settings.json.before-standing-rules").read_text()) == SETTINGS
    assert "nothing changed" in install(path, hook)


def test_install_refuses_without_the_hook(tmp_path: Path) -> None:
    path = tmp_path / "settings.json"
    path.write_text(json.dumps(SETTINGS))
    with pytest.raises(SystemExit, match="not installed"):
        install(path, tmp_path / "cockpit-attribution-hook")
    assert json.loads(path.read_text()) == SETTINGS
