from dataclasses import replace
from datetime import UTC, datetime

from cockpit import config, db, github, review_feedback, store
from tests.conftest import World


def test_cockpit_evidence_includes_closed_review_discussion(world: World, monkeypatch) -> None:
    setup = replace(config.setup(), review_sweep=())
    monkeypatch.setattr(config, "setup", lambda: setup)
    with db.connect(world.db_path) as conn:
        item = store.upsert_item(conn, {"key": "gh:example-org/app#12", "title": "Review changes"}, "agent:reviewer")
        step_id = conn.execute(
            "INSERT INTO steps (item_id, need, ask, session_id, created_at, updated_at, updated_by)"
            " VALUES (?, 'review:head', 'Review changes?', 'review-session', '2026-11-29T01:00:00Z', '', 'agent:reviewer')",
            (item["id"],),
        ).lastrowid
        other_step_id = conn.execute(
            "INSERT INTO steps (item_id, need, ask, created_at, updated_at, updated_by)"
            " VALUES (?, 'merge', 'Merge?', '', '', 'agent:reviewer')",
            (item["id"],),
        ).lastrowid
        conn.execute("UPDATE items SET archived = 1 WHERE id = ?", (item["id"],))
        conn.executemany(
            "INSERT INTO messages (author, item_id, step_id, session_id, text, state, created_at)"
            " VALUES (?, ?, ?, ?, ?, 'sent', ?)",
            [
                ("user", item["id"], step_id, None, "Why use a different approach?", "2026-11-29T01:00:00Z"),
                ("user", None, None, "review-session", "This makes sense. Please approve.", "2026-12-01T00:00:00Z"),
                ("user", None, None, "review-session", "Before the review", "2026-11-29T00:00:00Z"),
                ("agent:reviewer", item["id"], step_id, None, "A speculative finding", "2026-12-01T00:00:00Z"),
                ("user", item["id"], step_id, None, "Outside the period", "2026-11-28T23:59:59Z"),
                ("user", item["id"], step_id, None, "Next period", "2026-12-06T00:00:00Z"),
                ("user", item["id"], None, "unrelated-session", "Other work", "2026-12-01T00:00:00Z"),
                ("user", item["id"], other_step_id, "review-session", "Merge note", "2026-12-01T00:00:00Z"),
            ],
        )
        result = review_feedback.cockpit_evidence(conn, ["Example-Org/app"], 7, datetime(2026, 12, 6, tzinfo=UTC))
    messages = result["cockpit_messages"]
    assert len(messages) == 2
    assert messages[0]["text"] == "Why use a different approach?"
    assert messages[0]["pr_url"] == "https://github.com/Example-Org/app/pull/12"


def test_github_review_evidence_keeps_inline_only_reviews_and_excludes_other_reviewers(monkeypatch) -> None:
    repo = "example-org/app"
    pr_url = f"https://github.com/{repo}/pull/12"
    date = "2026-12-01T01:00:00Z"
    lead = {"login": "reviewer"}
    api = {
        "user": lead,
        "search/issues": [{"items": [{"number": 12, "html_url": pr_url, "title": "Merged change", "state": "closed"}],
                           "incomplete_results": False, "total_count": 1}],
        f"repos/{repo}/pulls/12/reviews": [[{"id": 7, "user": lead, "submitted_at": date, "state": "COMMENTED"}], [
            {"id": 8, "user": lead, "submitted_at": date, "state": "APPROVED", "body": ""},
            {"id": 9, "user": lead, "submitted_at": date, "state": "APPROVED", "body": "The rationale checks out."},
            {"id": 10, "user": {"login": "bot"}, "submitted_at": date, "body": "Review finding."},
            {"id": 11, "user": lead, "submitted_at": "2026-11-28T00:00:00Z", "body": "Too old."},
            {"id": 12, "user": lead, "state": "PENDING", "body": "Unsubmitted."},
        ]],
        f"repos/{repo}/pulls/12/comments": [[], [
            {"id": 17, "user": lead, "pull_request_review_id": 7, "path": "app.py", "line": 3, "body": "Why this approach?"},
            {"id": 18, "user": {"login": "bot"}, "pull_request_review_id": 7, "body": "Reply."},
        ]],
    }
    monkeypatch.setattr(review_feedback, "_gh", lambda endpoint, *_args, **_kwargs: api[endpoint])
    result = review_feedback.with_github({
        "repos": [repo], "since": "2026-11-29T00:00:00Z", "through": "2026-12-06T00:00:00Z",
    })
    assert result["github_errors"] == []
    inline, written = result["github_reviews"]
    assert inline["id"] == 7 and [comment["id"] for comment in inline["comments"]] == [17]
    assert written["id"] == 9 and written["pr_url"] == pr_url


def test_github_collection_reports_source_errors(monkeypatch) -> None:
    def unavailable(*_args, **_kwargs):
        raise github.GitHubError("unavailable")

    monkeypatch.setattr(review_feedback, "_gh", unavailable)
    result = review_feedback.with_github({
        "repos": ["example-org/app"],
        "since": "2026-11-29T00:00:00Z", "through": "2026-12-06T00:00:00Z",
    })
    assert result["github_reviews"] == []
    assert result["github_errors"] == [{"repo": "example-org/app", "error": "unavailable"}]
