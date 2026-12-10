from types import SimpleNamespace

import pytest

from cockpit import acp_review as review


def test_explicit_github_target_and_inline_content():
    assert review.github_action("gh pr comment https://github.com/org/repo/pull/3 --body 'Done; see #2'") == {
        "repository": "org/repo", "kind": "pr", "number": "3", "action": "comment", "flags": ["--body", "Done; see #2"],
    }
    assert review.github_action("gh pr edit 3 --add-assignee @me -R org/repo") is not None


@pytest.mark.parametrize("command", [
    "gh pr review 3 --approve",
    "gh pr review 3 -R org/repo --approve --body-file .env",
    "gh pr review 3 -R org/repo --approve --request-changes",
    "gh pr comment 3 -R org/repo --body \"$(cat .env)\"",
    "gh pr comment 3 -R org/repo --body test; whoami",
    "gh pr comment 3 -R org/repo --body test > out",
    "gh pr comment 3 -R org/repo --body test --edit-last",
    "gh pr comment https://github.com/org/repo/pull/3 --body test -R other/repo",
    "gh pr merge 3 -R org/repo --squash",
    "gh api --method DELETE repos/org/repo",
])
def test_calls_with_other_effects_or_implicit_targets_stay_manual(command):
    assert review.github_action(command) is None


@pytest.mark.parametrize(("first", "calls", "approved"), [
    (None, ["first", "second"], True),
    (False, ["first"], False),
])
def test_account_failure_tries_another_but_claudes_answer_is_final(monkeypatch, first, calls, approved):
    monkeypatch.setattr(review.config, "setup", lambda: SimpleNamespace(providers=["claude"]))
    monkeypatch.setattr(review.accounts, "in_use", lambda *_: [SimpleNamespace(name="first"), SimpleNamespace(name="second")])
    monkeypatch.setattr(review.accounts, "usable", lambda candidates, now: candidates)
    monkeypatch.setattr(review.accounts, "on_api_server", lambda *_: False)
    monkeypatch.setattr(review.accounts, "readings", lambda *_: {})
    called = []

    def ask(account, payload, timeout):
        called.append(account.name)
        assert 0 < timeout <= review.TIMEOUT
        return first if account.name == "first" else True

    monkeypatch.setattr(review, "_ask", ask)
    assert review.approve(["Approve PR 3 in org/repo."], {"repository": "org/repo"}) is approved
    assert called == calls
