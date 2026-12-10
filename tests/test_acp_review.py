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


def test_api_assignment_and_review_include_the_whole_literal_payload():
    patch = "gh api --method PATCH repos/org/repo/issues/3 --input - <<'EOF'\n"
    body = '{"assignees": ["someone"]}'
    assert review.github_action(patch + body + "\nEOF") == {
        "repository": "org/repo", "kind": "issue or PR", "number": "3", "action": "replace assignees", "json_body": body,
    }
    post = "gh api --method POST repos/org/repo/pulls/3/reviews --input - <<'EOF'\n"
    body = '{"event": "APPROVE", "body": "Looks good", "commit_id": "' + "a" * 40 + '"}'
    assert review.github_action(post + body + "\nEOF\n") == {
        "repository": "org/repo", "kind": "pr", "number": "3", "action": "review", "json_body": body,
    }


@pytest.mark.parametrize("command", [
    "gh api --method PATCH repos/org/repo/issues/3 --input - <<EOF\n{\"assignees\": [\"$(whoami)\"]}\nEOF",
    "gh api --method PATCH repos/org/repo/issues/3 --input - <<'EOF'\n{\"assignees\": []}\nEOF\nwhoami",
    "gh api --method PATCH repos/org/repo/issues/3 --input - <<'EOF'\n{\"assignees\": [], \"state\": \"closed\"}\nEOF",
    "gh api --method PATCH repos/org/repo/issues/3 --input - <<'EOF'\n{\"assignees\": [], \"assignees\": []}\nEOF",
    "gh api --method POST repos/org/repo/pulls/3/reviews --input - <<'EOF'\n{\"event\": \"APPROVE\"}\nEOF",
])
def test_incomplete_or_more_general_api_calls_stay_manual(command):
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
    proposal = {"repository": "org/repo", "number": "3"}
    assert review.approve(["Approve https://github.com/org/repo/pull/3."], proposal) is approved
    assert called == calls


def test_proposed_target_must_appear_in_user_request():
    assert not review.approve(["Approve PR 13 in org/repo."], {"repository": "org/repo", "number": "3"})
    assert not review.approve(["Approve PR 3 in other/org/repo."], {"repository": "org/repo", "number": "3"})
