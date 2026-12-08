"""Read-only evidence for the weekly review feedback workflow."""

from __future__ import annotations

import json
import re
import sqlite3
import subprocess
from contextlib import closing
from datetime import UTC, datetime, timedelta
from typing import Any

from cockpit import config, db, github, store

SCHEDULE_NAME = "weekly-review-feedback"
PROPOSALS_NEED = "decide:review-feedback"
DEFAULT_DAYS = 28
MAX_DAYS = 90
REPO = re.compile(r"[\w.-]+/[\w.-]+", re.ASCII)


def collect(repos: list[str], days: int, cockpit_only: bool) -> dict[str, Any]:
    # Reading directly on the Cockpit host keeps this bulk export off the HTTP API.
    try:
        with closing(sqlite3.connect(f"{config.DB_PATH.as_uri()}?mode=ro", uri=True)) as conn:
            conn.row_factory = sqlite3.Row
            evidence = cockpit_evidence(conn, repos, days, datetime.now(UTC))
    except sqlite3.Error as exc:
        raise store.Invalid("Could not read the local Cockpit database; run this on the Cockpit host") from exc
    return evidence if cockpit_only else with_github(evidence)


def cockpit_evidence(conn: sqlite3.Connection, repos: list[str], days: int, through: datetime) -> dict[str, Any]:
    """Find the user's messages, including replies to old and closed review cards."""
    if not 1 <= days <= MAX_DAYS:
        raise store.Invalid(f"review feedback days must be between 1 and {MAX_DAYS}")
    scope = repos or [entry.repo for entry in config.setup().review_sweep]
    if not scope or any(not REPO.fullmatch(repo) for repo in scope):
        raise store.Invalid("configure a review sweep repository or pass --repo OWNER/REPO")
    names = {repo.lower(): repo for repo in scope}
    since = through - timedelta(days=days)
    start, end = (moment.strftime("%Y-%m-%dT%H:%M:%SZ") for moment in (since, through))
    messages = []
    rows = conn.execute(
        """
        SELECT m.id, m.created_at, m.text, m.step_ask, i.id AS item_id, i.key, i.links, i.title
        FROM messages m
        LEFT JOIN steps direct ON direct.id = m.step_id AND (direct.need = 'review' OR direct.need LIKE 'review:%')
        JOIN items i ON i.id = COALESCE(direct.item_id, (
            SELECT MIN(s.item_id)
            FROM steps s
            WHERE m.step_id IS NULL AND s.session_id = m.session_id AND (s.need = 'review' OR s.need LIKE 'review:%')
              AND s.created_at <= m.created_at
              AND (m.item_id IS NULL OR s.item_id = m.item_id)
            HAVING COUNT(DISTINCT s.item_id) = 1
        ))
        WHERE m.author = 'user' AND m.dismissed_at IS NULL AND m.created_at >= ? AND m.created_at < ?
        ORDER BY m.id
        """,
        (start, end),
    )
    for row in db.rows(rows):
        ref = github.pull_ref(row)
        if ref is None:
            continue
        repo, number = ref.lower().split("#")
        if repo in names:
            messages.append({
                "id": row["id"], "at": row["created_at"], "text": row["text"], "question": row["step_ask"],
                "item_id": row["item_id"], "pr_url": f"https://github.com/{names[repo]}/pull/{number}",
                "title": row["title"],
            })
    previous = db.rows(conn.execute(
        "SELECT i.id AS item_id, s.status, s.closed_at"
        " FROM steps s JOIN items i ON i.id = s.item_id"
        " WHERE s.need = ? AND i.key LIKE ? AND i.created_at >= ? ORDER BY i.id DESC",
        (PROPOSALS_NEED, f"{store.SCHEDULE_RUN_KEY}{SCHEDULE_NAME}-%", (through - timedelta(days=90)).date().isoformat()),
    ))
    return {
        "since": start, "through": end,
        "repos": list(names.values()),
        "cockpit_messages": messages, "previous_proposals": previous,
    }


def _gh(endpoint: str, *args: str, paginate: bool = False) -> Any:
    command = [github.gh_command(), "api", "--hostname", "github.com", "--method", "GET", endpoint, *args]
    if paginate:
        command.extend(("--paginate", "--slurp"))
    try:
        result = subprocess.run(
            command, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60, check=False,
        )
        if result.returncode != 0:
            raise github.GitHubError(f"gh exited with status {result.returncode} reading {endpoint}")
        return json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
        raise github.GitHubError(f"Could not read {endpoint} with gh") from exc


def _authored(entry: dict[str, Any], login: str) -> bool:
    return (entry.get("user") or {}).get("login", "").casefold() == login.casefold()


def _reviews(repo: str, since: str, through: str) -> list[dict[str, Any]]:
    login = _gh("user")["login"]
    start = since[:10]
    pages = _gh("search/issues", "-f", f"q=repo:{repo} is:pr reviewed-by:{login} updated:>={start}",
                "-F", "per_page=100", paginate=True)
    pulls = {pr["number"]: pr for page in pages for pr in page["items"]}
    if any(page["incomplete_results"] or page["total_count"] > len(pulls) for page in pages):
        raise github.GitHubError(f"GitHub returned an incomplete pull request search for {repo}; try fewer days")
    found = []
    for number, pr in pulls.items():
        endpoint = f"repos/{repo}/pulls/{number}"
        reviews = {
            review["id"]: review
            for page in _gh(f"{endpoint}/reviews", "-F", "per_page=100", paginate=True)
            for review in page
            if (submitted := review.get("submitted_at"))
            and since <= submitted < through and _authored(review, login)
        }
        if not reviews:
            continue
        comments: dict[int, list[dict[str, Any]]] = {review_id: [] for review_id in reviews}
        for page in _gh(f"{endpoint}/comments", "-F", "per_page=100", paginate=True):
            for comment in page:
                review_id = comment.get("pull_request_review_id")
                if review_id in comments and _authored(comment, login):
                    comments[review_id].append({key: comment.get(key) for key in ("id", "path", "line", "body", "html_url")})
        for review_id, review in reviews.items():
            if (review.get("body") or "").strip() or comments[review_id]:
                found.append({
                    **{key: review.get(key) for key in ("id", "submitted_at", "state", "body", "commit_id", "html_url")},
                    "reviewer": login, "pr_url": pr["html_url"], "title": pr["title"], "comments": comments[review_id],
                })
    return found


def with_github(evidence: dict[str, Any]) -> dict[str, Any]:
    """Include all submitted reviews with text, including reviews on merged or closed PRs."""
    reviews, errors = [], []
    for repo in evidence["repos"]:
        try:
            reviews.extend(_reviews(repo, evidence["since"], evidence["through"]))
        except (github.GitHubError, KeyError, TypeError, AttributeError) as exc:
            errors.append({"repo": repo, "error": str(exc) if isinstance(exc, github.GitHubError) else "Unexpected GitHub response"})
    return evidence | {"github_reviews": reviews, "github_errors": errors}
