from __future__ import annotations

import json
import shlex
import subprocess
import sys
from pathlib import Path

import pytest

from cockpit.attribution import LINEAR_COMMENT, refusal

SIGNED = "**[Claude Code]** _written and posted by Claude Code on Sam's behalf_\n\nCI is green on 4f2a1c0."
UNSIGNED = "CI is green on 4f2a1c0.\n\n**[Claude Code]**"


def bash(command: str) -> dict:
    return {"tool_name": "Bash", "tool_input": {"command": command}}


def linear(body: str) -> dict:
    return {"tool_name": LINEAR_COMMENT, "tool_input": {"issueId": "AI-3508", "body": body}}


def test_linear_comment_needs_the_attribution_first() -> None:
    assert refusal(linear(SIGNED)) is None
    assert "first line" in refusal(linear(UNSIGNED))
    assert "no text" in refusal({"tool_name": LINEAR_COMMENT, "tool_input": {"issueId": "AI-3508"}})


@pytest.mark.parametrize("command", [
    "gh pr comment 12 --repo Keeper-Dating/algo --body {text}",
    "gh issue comment 7 -b {text}",
    "cd ~/dev/keeper/algo && gh pr comment 12 --body={text}",
    "GH_REPO=Keeper-Dating/algo gh pr review 12 --approve --body {text}",
])
def test_quoted_body(command: str) -> None:
    assert refusal(bash(command.format(text=shlex.quote(SIGNED)))) is None
    assert "first line" in refusal(bash(command.format(text=shlex.quote(UNSIGNED))))


def test_body_from_a_cat_heredoc() -> None:
    template = "gh pr comment 12 --body \"$(cat <<'EOF'\n{text}\nEOF\n)\""
    assert refusal(bash(template.format(text=SIGNED))) is None
    assert "first line" in refusal(bash(template.format(text=UNSIGNED)))


def test_body_file_from_stdin_heredoc() -> None:
    template = "gh pr comment 12 --body-file - <<'EOF'\n{text}\nEOF"
    assert refusal(bash(template.format(text=SIGNED))) is None
    assert "first line" in refusal(bash(template.format(text=UNSIGNED)))


def test_body_file(tmp_path: Path) -> None:
    signed, unsigned = tmp_path / "signed.md", tmp_path / "unsigned.md"
    signed.write_text(SIGNED)
    unsigned.write_text(UNSIGNED)
    assert refusal(bash(f"gh pr comment 12 --body-file {signed}")) is None
    assert refusal(bash(f"gh pr comment 12 -F '{signed}'")) is None
    assert refusal(bash(f"gh pr comment 12 --body-file - < {signed}")) is None
    assert "first line" in refusal(bash(f"gh pr comment 12 --body-file {unsigned}"))
    assert "no text" in refusal(bash(f"gh pr comment 12 --body-file {tmp_path / 'missing.md'}"))


def test_every_post_in_a_command_is_checked() -> None:
    signed = shlex.quote(f"{SIGNED}\n\nFirst.")
    assert "first line" in refusal(bash(f"gh pr comment 1 --body {signed} && gh pr comment 2 --body hi"))
    assert "first line" in refusal(bash("gh pr comment 1 --delete-last --yes; gh issue comment 2 --body hi"))
    assert refusal(bash(f"gh pr comment 1 --body {signed} && gh pr comment 2 --body {signed}")) is None


def test_a_comment_whose_text_names_delete_last_is_still_checked() -> None:
    assert "first line" in refusal(bash('gh pr comment 12 --body "Use --delete-last to undo it"'))
    # The short options also take their value attached; the hook then finds no text it can read and refuses.
    assert refusal(bash("gh pr comment 12 -b'Use --delete-last to undo it'")) is not None
    assert refusal(bash("gh pr comment 12 --delete-last -Fnotes.md")) is not None
    assert refusal(bash("gh pr comment 12 --delete-last --yes")) is None


def test_review_without_text_is_refused() -> None:
    assert "no text" in refusal(bash("gh pr review 12 --approve"))


@pytest.mark.parametrize("command", [
    "gh pr view 12 --comments",
    "gh pr checks 12",
    "gh pr comment 12 --delete-last --yes",
    "git commit -m \"Explain why gh pr comment needs the attribution\"",
    "grep -n 'gh pr comment' SKILL.md",
])
def test_other_calls_pass(command: str) -> None:
    assert refusal(bash(command)) is None


def test_other_tools_pass() -> None:
    assert refusal({"tool_name": "Read", "tool_input": {"file_path": "/tmp/x"}}) is None


@pytest.mark.parametrize("tool_input", [
    {"file_path": "/tmp/report.html", "icon": "chart"},
    {"action": "publish", "file_path": "/tmp/report.html"},
    {"action": "publish", "url": "https://claude.ai/artifact/abc", "file_path": "/tmp/report.html"},
    {"action": "quickstart", "intent": "other"},
    {"action": "delete", "url": "https://claude.ai/artifact/abc"},
])
def test_an_artifact_publish_is_refused_with_the_cockpit_page_command(tool_input: dict) -> None:
    reason = refusal({"tool_name": "Artifact", "tool_input": tool_input})
    assert reason is not None and "cockpit page add ITEM --file PAGE.html" in reason


@pytest.mark.parametrize("action", ["read", "list", "open"])
def test_reading_an_existing_artifact_passes(action: str) -> None:
    assert refusal({"tool_name": "Artifact", "tool_input": {"action": action, "url": "https://claude.ai/artifact/abc"}}) is None


def run_hook(call: dict | str) -> subprocess.CompletedProcess:
    stdin = call if isinstance(call, str) else json.dumps(call)
    return subprocess.run(
        [sys.executable, "-c", "from cockpit.attribution import main; main()"],
        input=stdin, capture_output=True, text=True, check=False,
    )


def test_hook_exits_2_with_the_reason_on_stderr() -> None:
    refused = run_hook(bash(f"gh pr comment 12 --body {shlex.quote(UNSIGNED)}"))
    assert refused.returncode == 2
    assert "[Claude Code]" in refused.stderr
    passed = run_hook(bash(f"gh pr comment 12 --body {shlex.quote(SIGNED)}"))
    assert (passed.returncode, passed.stderr) == (0, "")


def test_hook_refuses_a_call_it_cannot_read() -> None:
    assert run_hook("not json").returncode == 2
