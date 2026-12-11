import json
import subprocess
from types import SimpleNamespace

import pytest

from cockpit import acp_review as review

CALL = {"command": "cockpit spec edit --old-file a --new-file b", "folder": "/work", "outside_sandbox": True,
        "description": "Update the spec"}


@pytest.fixture
def claude(monkeypatch):
    """Two Claude accounts with room."""
    monkeypatch.setattr(review.config, "setup", lambda: SimpleNamespace(providers=["claude"]))
    monkeypatch.setattr(review.accounts, "in_use",
                        lambda *_: [SimpleNamespace(name="first"), SimpleNamespace(name="second")])
    monkeypatch.setattr(review.accounts, "usable", lambda candidates, now: candidates)
    monkeypatch.setattr(review.accounts, "on_api_server", lambda *_: False)
    monkeypatch.setattr(review.accounts, "readings", lambda *_: {})


@pytest.mark.parametrize(("first", "second", "calls", "answer"), [
    (None, True, ["first", "second"], True),
    (False, True, ["first"], False),
    (None, None, ["first", "second"], None),
])
def test_account_failure_tries_another_but_claudes_answer_is_final(claude, monkeypatch, first, second, calls, answer):
    called = []

    def ask(account, payload, timeout):
        called.append(account.name)
        assert 0 < timeout <= review.TIMEOUT
        return first if account.name == "first" else second

    monkeypatch.setattr(review, "_ask", ask)
    assert review.approve([], CALL) is answer
    assert called == calls


def test_claude_reads_the_call_and_the_users_newest_messages(claude, monkeypatch):
    monkeypatch.setattr(review, "MAX_WORDS", 10)
    seen = []
    monkeypatch.setattr(review, "_ask", lambda account, payload, timeout: seen.append(json.loads(payload)) or True)
    assert review.approve(["too old to fit", "then", "newest"], CALL)
    assert seen == [{"user_messages": ["then", "newest"], "call": CALL}]


def test_a_command_too_long_to_read_stays_manual(claude, monkeypatch):
    monkeypatch.setattr(review, "_ask", lambda *_: True)
    assert review.approve([], CALL | {"command": "x" * (review.MAX_COMMAND + 1)}) is None


@pytest.mark.parametrize(("stdout", "code", "answer"), [
    ('{"is_error": false, "structured_output": {"allow": true}}', 0, True),
    ('{"is_error": false, "structured_output": {"allow": false}}', 0, False),
    ('{"is_error": false, "structured_output": {"allow": "yes"}}', 0, None),
    ('{"is_error": true, "structured_output": {"allow": true}}', 0, None),
    ('{"is_error": false, "structured_output": {"allow": true}}', 1, None),
    ("not json", 0, None),
])
def test_only_a_clean_boolean_answer_counts(monkeypatch, stdout, code, answer):
    monkeypatch.setattr(review.sessions, "claude_command", lambda account, args: args)
    monkeypatch.setattr(review.accounts, "api_server_flags", lambda *_: [])
    monkeypatch.setattr(review.accounts, "api_server_env", lambda *_: None)
    monkeypatch.setattr(review.subprocess, "run",
                        lambda args, **_: subprocess.CompletedProcess(args, code, stdout, ""))
    assert review._ask(SimpleNamespace(name="first"), "{}", 1) is answer
