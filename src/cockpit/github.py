"""Who opened the pull request each open item is about (SPEC VIEW-5), so the overview tags the user's own PRs
apart from the ones the user reviews.

An item's PR is its `gh:` key, or else its first link to a GitHub pull request. Cockpit asks GitHub through
the `gh` command, which is signed in as the user, so `viewerDidAuthor` says whether the user opened it. A PR's author
never changes: Cockpit asks once per PR and keeps the answer in `pull_authors`. A `gh:` key can name an issue;
its row says so, and the page tags it as no PR. A lookup that fails is logged as an error and tried again
after RETRY_AFTER; until then the page tags the item by its step alone.

`pull_merged` asks whether an item's PR merged, for an agent's close of the item (SPEC CONTROL-15): a merge
needs no finish step from the user.

`check_states` keeps the state of every pull request the open items link to, so the page draws each link to one as
open, draft, merged or closed (SPEC NEXT-66). It asks GitHub about them in one query per STATE_BATCH, every
CHECK_SECONDS, and stops asking about a PR once it merged.
"""

from __future__ import annotations

import json
import logging
import re
import shutil
import sqlite3
import subprocess
import sys
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import datetime, timedelta
from time import monotonic, time
from typing import Any

from cockpit import db, rank

log = logging.getLogger(__name__)

CHECK_SECONDS = 60
TIMEOUT_SECONDS = 30
RETRY_AFTER = timedelta(hours=1)
STATE_BATCH = 50
RATE_LIMIT_DELAY = 60
RATE_LIMIT_MAX_DELAY = 3600
GH_SERVER_ERROR = re.compile(r"\AHTTP/[0-9.]+ 5[0-9]{2}(?: |\n|$)")
GH_THROTTLE_STATUS = re.compile(r"\AHTTP/[0-9.]+ (403|429)(?: |\n|$)")
GH_THROTTLE_MESSAGE = re.compile(r"\b(?:exceeded a secondary rate limit|API rate limit exceeded)\b", re.IGNORECASE)
GH_KEY = re.compile(r"^gh:([\w.-]+/[\w.-]+)#(\d+)$")
# A PR number has no leading zero, so it goes into a GraphQL query as written.
PULL_URL = re.compile(r"^https://github\.com/([\w.-]+/[\w.-]+)/pull/([1-9]\d*)(?:[/?#]|$)")
QUERY = (
    "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) {"
    " issueOrPullRequest(number: $number) { __typename"
    " ... on PullRequest { viewerDidAuthor author { login } } ... on Issue { viewerDidAuthor author { login } } } } }"
)
MERGED_QUERY = (
    "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) {"
    " issueOrPullRequest(number: $number) { __typename ... on PullRequest { merged } } } }"
)

STATE_PART = (
    'p{index}: repository(owner: "{owner}", name: "{name}") {{ issueOrPullRequest(number: {number}) {{ __typename'
    " ... on PullRequest {{ state isDraft }} }} }}"
)


@dataclass(frozen=True)
class Pull:
    """What GitHub says about a number: whether it is a pull request, who opened it, and whether the user did."""

    pull: bool
    author: str
    mine: bool


class GitHubError(Exception):
    """GitHub did not answer about an issue or PR."""


class GitHubRateLimit(GitHubError):
    def __init__(self, retry_after: float) -> None:
        super().__init__("GitHub rate-limited the pull request state check")
        self.retry_after = retry_after


@dataclass
class StateBackoff:
    """Pause polling across batches and newly added refs when GitHub throttles it."""

    until: float = 0
    delay: int = RATE_LIMIT_DELAY


def _rate_limit(headers: str, answer: Any, diagnostic: str) -> GitHubRateLimit | None:
    status = GH_THROTTLE_STATUS.match(headers)
    messages = [diagnostic]
    errors = []
    if isinstance(answer, dict):
        messages.append(str(answer.get("message", "")))
        entries = answer.get("errors")
        if isinstance(entries, list):
            errors = [error for error in entries if isinstance(error, dict)]
        messages.extend(str(error.get("message", "")) for error in errors)
    reported = any(error.get("type") == "RATE_LIMITED" for error in errors) or any(
        GH_THROTTLE_MESSAGE.search(message) for message in messages
    )
    if not status and not reported:
        return None
    values = {}
    for line in headers.splitlines()[1:]:
        name, _, value = line.partition(":")
        values[name.lower()] = value.strip()

    def seconds(name: str) -> int | None:
        value = values.get(name, "")
        return int(value) if value.isascii() and value.isdecimal() and len(value) <= 12 else None

    retry_after = seconds("retry-after")
    reset = seconds("x-ratelimit-reset") if values.get("x-ratelimit-remaining") == "0" else None
    reset_wait = reset - time() if reset is not None else 0
    if status and status[1] == "403" and retry_after is None and not reported and reset_wait <= 0:
        return None
    return GitHubRateLimit(max(retry_after or 0, reset_wait))


def url_ref(url: str) -> str | None:
    """The pull request `url` names, as `owner/repo#number`, or None when it names none."""
    match = PULL_URL.match(url)
    return f"{match[1]}#{match[2]}" if match else None


def pull_ref(item: dict[str, Any]) -> str | None:
    """The item's PR as `owner/repo#number`, or None when it names none."""
    match = GH_KEY.match(item["key"])
    if match:
        return f"{match[1]}#{match[2]}"
    for link in item["links"]:
        ref = url_ref(link["url"])
        if ref:
            return ref
    return None


def gh_command() -> str:
    """Resolve gh from PATH, including standard Homebrew locations for a minimal macOS service PATH."""
    if sys.platform == "darwin" and shutil.which("gh") is None:
        return shutil.which("gh", path="/opt/homebrew/bin:/usr/local/bin") or "gh"
    return "gh"


def rest(endpoint: str, *args: str, paginate: bool = False) -> Any:
    """Read a GitHub REST endpoint; pagination returns a list of pages."""
    command = [gh_command(), "api", "--hostname", "github.com", "--method", "GET", endpoint, *args]
    if paginate:
        command.extend(("--paginate", "--slurp"))
    try:
        result = subprocess.run(
            command, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60, check=False,
        )
        if result.returncode != 0:
            raise GitHubError(f"gh exited with status {result.returncode} reading {endpoint}")
        return json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
        raise GitHubError(f"Could not read {endpoint} with gh") from exc


@dataclass(frozen=True)
class PullActivity:
    """A submitted review, new comment, or PR-wide transition, without GitHub's free-form text."""

    at: datetime
    kind: str
    # None means the event is PR-wide. An empty login means its author is unavailable.
    login: str | None = None


PULL_TRANSITIONS = {
    "review_dismissed": "review dismissed",
    "merged": "PR merged",
    "closed": "PR closed",
    "reopened": "PR reopened",
}


def _activity_entry(
    entry: dict[str, Any], stamp: Any, kind: str, cutoff: datetime, *, authored: bool = False
) -> PullActivity | None:
    if not isinstance(stamp, str):
        return None
    try:
        at = rank.parse_time(stamp)
    except ValueError:
        return None
    if at is None or at <= cutoff:
        return None
    if not authored:
        return PullActivity(at, kind, None)
    user = entry.get("user")
    raw_login = user.get("login") if isinstance(user, dict) else None
    login = raw_login.casefold() if isinstance(raw_login, str) else ""
    return PullActivity(at, kind, login)


def _paginated_dicts(pages: Any, name: str) -> Iterator[dict[str, Any]]:
    if not isinstance(pages, list):
        raise TypeError(f"{name} is not a list")
    for page in pages:
        if not isinstance(page, list):
            raise TypeError(f"{name} page is not a list")
        for entry in page:
            if isinstance(entry, dict):
                yield entry


def _timeline_activity(timeline: Any, cutoff: datetime, out: list[PullActivity]) -> None:
    for entry in _paginated_dicts(timeline, "timeline"):
        event = entry.get("event")
        state = entry.get("state")
        if event == "reviewed" and (not isinstance(state, str) or state.lower() != "pending"):
            item = _activity_entry(entry, entry.get("submitted_at"), "review submitted", cutoff, authored=True)
        elif event == "commented":
            item = _activity_entry(entry, entry.get("created_at"), "PR comment added", cutoff, authored=True)
        elif isinstance(event, str) and event in PULL_TRANSITIONS:
            item = _activity_entry(entry, entry.get("created_at"), PULL_TRANSITIONS[event], cutoff)
        else:
            continue
        if item is not None:
            out.append(item)


def _inline_activity(comments: Any, cutoff: datetime, out: list[PullActivity]) -> None:
    for entry in _paginated_dicts(comments, "comments"):
        # The API's since filter includes edits. A wake requires a new comment.
        item = _activity_entry(
            entry, entry.get("created_at"), "inline review comment added", cutoff, authored=True
        )
        if item is not None:
            out.append(item)


def _reviews_activity(reviews: Any, cutoff: datetime, out: list[PullActivity]) -> None:
    for entry in _paginated_dicts(reviews, "reviews"):
        state = entry.get("state")
        if not isinstance(state, str) or state.lower() != "pending":
            item = _activity_entry(entry, entry.get("submitted_at"), "review submitted", cutoff, authored=True)
            if item is not None:
                out.append(item)


def _issue_comments_activity(comments: Any, cutoff: datetime, out: list[PullActivity]) -> None:
    for entry in _paginated_dicts(comments, "issue comments"):
        item = _activity_entry(entry, entry.get("created_at"), "PR comment added", cutoff, authored=True)
        if item is not None:
            out.append(item)


def _pull_state_activity(pull: Any, cutoff: datetime, out: list[PullActivity]) -> None:
    if not isinstance(pull, dict):
        raise TypeError("pull is not a dict")
    if pull.get("merged_at"):
        item = _activity_entry(pull, pull.get("merged_at"), "PR merged", cutoff)
    else:
        item = _activity_entry(pull, pull.get("closed_at"), "PR closed", cutoff)
    if item is not None:
        out.append(item)


def pull_activity(ref: str, since: str) -> list[PullActivity]:
    """Read review activity strictly after `since`. Read inline replies even on older reviews."""
    repo, number = ref.split("#")
    cutoff = rank.parse_time(since)
    assert cutoff is not None
    since_utc = f"{cutoff:%Y-%m-%dT%H:%M:%SZ}"
    activity: list[PullActivity] = []
    errors: list[str] = []

    def read(
        name: str,
        endpoint: str,
        args: tuple[str, ...],
        parser: Callable[[Any, datetime, list[PullActivity]], None],
        *,
        paginate: bool = True,
    ) -> bool:
        try:
            data = rest(endpoint, *args, paginate=paginate)
            parser(data, cutoff, activity)
        except GitHubError as exc:
            errors.append(str(exc))
            return False
        except (AttributeError, KeyError, TypeError, ValueError) as exc:
            errors.append(f"GitHub returned unexpected {name} for {ref}: {exc}")
            return False
        return True

    timeline_ok = read("timeline", f"repos/{repo}/issues/{number}/timeline", ("-F", "per_page=100"), _timeline_activity)
    read(
        "inline comments",
        f"repos/{repo}/pulls/{number}/comments",
        ("-F", "per_page=100", "-f", f"since={since_utc}"),
        _inline_activity,
    )
    if not timeline_ok:
        read("reviews", f"repos/{repo}/pulls/{number}/reviews", ("-F", "per_page=100"), _reviews_activity)
        read(
            "issue comments",
            f"repos/{repo}/issues/{number}/comments",
            ("-F", "per_page=100", "-f", f"since={since_utc}"),
            _issue_comments_activity,
        )
        read("pull state", f"repos/{repo}/pulls/{number}", (), _pull_state_activity, paginate=False)

    if errors and not activity:
        raise GitHubError("; ".join(errors))
    if errors:
        log.warning("partial GitHub activity error for %s: %s", ref, "; ".join(errors))
    return activity


def _number(query: str, ref: str) -> dict[str, Any]:
    """GitHub's answer to `query` about the issue or pull request `ref` (`owner/repo#number`)."""
    repo, number = ref.split("#")
    owner, name = repo.split("/")
    try:
        result = subprocess.run(
            [gh_command(), "api", "graphql", "-f", f"query={query}", "-f", f"owner={owner}", "-f", f"repo={name}",
             "-F", f"number={number}", "--jq", ".data.repository.issueOrPullRequest"],
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=TIMEOUT_SECONDS, check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise GitHubError(f"gh took over {TIMEOUT_SECONDS} s") from exc
    except OSError as exc:
        raise GitHubError(f"gh did not start: {exc}") from exc
    if result.returncode != 0:
        raise GitHubError(" ".join(result.stderr.split()) or f"gh exited with {result.returncode}")
    try:
        answer = json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise GitHubError(f"gh answered no JSON: {result.stdout[:200]!r}") from exc
    if not isinstance(answer, dict):
        raise GitHubError(f"GitHub knows no issue or pull request {ref}")
    return answer


def pull_merged(ref: str) -> bool:
    """Whether `ref` is a pull request that merged; False for an issue."""
    return bool(_number(MERGED_QUERY, ref).get("merged"))


def ask_github(ref: str) -> Pull:
    answer = _number(QUERY, ref)
    return Pull(
        pull=answer["__typename"] == "PullRequest",
        author=(answer["author"] or {}).get("login", ""),
        mine=answer["viewerDidAuthor"],
    )


def check_once(conn: sqlite3.Connection, ask: Callable[[str], Pull], failed: dict[str, datetime], now: datetime) -> list[str]:
    """Ask GitHub about each open item's PR it has not answered yet, and keep the answers; returns their refs.

    `failed` holds when each lookup last failed, so a broken one is asked again only after RETRY_AFTER.
    """
    known = {record["ref"] for record in conn.execute("SELECT ref FROM pull_authors")}
    items = db.rows(conn.execute("SELECT key, links FROM items WHERE archived = 0 AND stage IS NOT 'done'").fetchall())
    refs = sorted({ref for item in items if (ref := pull_ref(item)) and ref not in known})
    recorded = []
    for ref in refs:
        if ref in failed and now - failed[ref] < RETRY_AFTER:
            continue
        try:
            answer = ask(ref)
        except GitHubError as exc:
            failed[ref] = now
            log.error("asking GitHub who opened %s failed: %s", ref, exc)
            continue
        failed.pop(ref, None)
        conn.execute(
            "INSERT INTO pull_authors (ref, pull, author, mine, checked_at) VALUES (?, ?, ?, ?, ?)",
            (ref, int(answer.pull), answer.author, int(answer.mine), now.strftime("%Y-%m-%dT%H:%M:%SZ")),
        )
        recorded.append(ref)
    return recorded


def pulls(conn: sqlite3.Connection) -> dict[str, dict[str, Any]]:
    """Each known pull request by its ref, as `state.items[].pull` shows it."""
    return {
        record["ref"]: {"ref": record["ref"], "mine": bool(record["mine"])}
        for record in conn.execute("SELECT ref, mine FROM pull_authors WHERE pull = 1")
    }


@dataclass(frozen=True)
class States:
    """GitHub's answer about some pull requests: the state of each it knows (`found`), and why it gave none for
    the others (`missing`)."""

    found: dict[str, str]
    missing: dict[str, str]


def _state(answer: dict[str, Any]) -> str:
    if answer["state"] == "MERGED":
        return "merged"
    if answer["state"] == "CLOSED":
        return "closed"
    return "draft" if answer["isDraft"] else "open"


def ask_states(refs: list[str]) -> States:
    """The state of each pull request in `refs`, from one GitHub query. GitHub answers the PRs it can and names
    the others in its errors, with gh exiting nonzero, so the answer is read whatever gh's exit code."""
    parts = []
    for index, ref in enumerate(refs):
        repo, number = ref.split("#")
        owner, name = repo.split("/")
        parts.append(STATE_PART.format(index=index, owner=owner, name=name, number=number))
    args = [gh_command(), "api", "graphql", "--include", "-f", "query={ " + " ".join(parts) + " }"]
    timed_out = False
    for attempt in range(2):
        try:
            result = subprocess.run(
                args, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=TIMEOUT_SECONDS, check=False,
            )
        except subprocess.TimeoutExpired as exc:
            if attempt:
                when = "twice" if timed_out else "on the retry"
                raise GitHubError(f"gh took over {TIMEOUT_SECONDS} s {when}") from exc
            timed_out = True
            continue
        except OSError as exc:
            raise GitHubError(f"gh did not start: {exc}") from exc
        # gh --include prints the HTTP status and headers before the response body.
        headers, _, body = result.stdout.partition("\n\n") if result.stdout.startswith("HTTP/") else ("", "", result.stdout)
        answer = None
        decode_error = None
        try:
            answer = json.loads(body)
        except json.JSONDecodeError as exc:
            decode_error = exc
        if (limited := _rate_limit(headers, answer, result.stderr or "")) is not None:
            raise limited
        if isinstance(answer, dict) and isinstance(answer.get("data"), dict):
            break
        if not attempt and GH_SERVER_ERROR.match(result.stdout):
            continue
        missing = "JSON" if decode_error else "data"
        message = " ".join(result.stderr.split()) or f"gh answered no {missing}: {body[:200]!r}"
        raise GitHubError(message) from decode_error
    errors = {
        error["path"][0]: error.get("message", "")
        for error in answer.get("errors", []) if isinstance(error, dict) and error.get("path")
    }
    found: dict[str, str] = {}
    missing: dict[str, str] = {}
    for index, ref in enumerate(refs):
        part = answer["data"].get(f"p{index}")
        number = part["issueOrPullRequest"] if isinstance(part, dict) else None
        if isinstance(number, dict) and number["__typename"] == "PullRequest":
            found[ref] = _state(number)
        elif isinstance(number, dict):
            missing[ref] = "it is an issue"
        else:
            missing[ref] = errors.get(f"p{index}") or "GitHub knows no such pull request"
    return States(found=found, missing=missing)


def check_states(
    conn: sqlite3.Connection, ask: Callable[[list[str]], States], refs: list[str], failed: dict[str, datetime],
    now: datetime, backoff: StateBackoff,
) -> list[str]:
    """Ask GitHub the state of each pull request in `refs` that has not merged, and keep the answers; returns the
    refs whose state changed.

    `failed` holds when each lookup last failed, so a broken one is asked again only after RETRY_AFTER.
    `backoff` holds GitHub's cooldown for the whole state poll.
    """
    if monotonic() < backoff.until:
        return []
    known = {record["ref"]: record["state"] for record in conn.execute("SELECT ref, state FROM pull_states")}
    asking = [
        ref for ref in refs
        if known.get(ref) != "merged" and not (ref in failed and now - failed[ref] < RETRY_AFTER)
    ]
    changed = []
    answered = False
    for start in range(0, len(asking), STATE_BATCH):
        batch = asking[start:start + STATE_BATCH]
        try:
            answer = ask(batch)
        except GitHubRateLimit as exc:
            wait = max(backoff.delay, exc.retry_after)
            backoff.until = monotonic() + wait
            backoff.delay = min(backoff.delay * 2, RATE_LIMIT_MAX_DELAY)
            log.warning("GitHub rate-limited pull request state checks; retrying after %.0f s", wait)
            return changed
        except GitHubError as exc:
            for ref in batch:
                failed[ref] = now
            log.error("asking GitHub the state of %s failed: %s", ", ".join(batch), exc)
            continue
        answered = True
        for ref, reason in answer.missing.items():
            failed[ref] = now
            log.error("asking GitHub the state of %s failed: %s", ref, reason)
        for ref, state in answer.found.items():
            failed.pop(ref, None)
            conn.execute(
                "INSERT INTO pull_states (ref, state, checked_at) VALUES (?, ?, ?)"
                " ON CONFLICT (ref) DO UPDATE SET state = excluded.state, checked_at = excluded.checked_at",
                (ref, state, now.strftime("%Y-%m-%dT%H:%M:%SZ")),
            )
            if known.get(ref) != state:
                changed.append(ref)
    if answered:
        backoff.delay = RATE_LIMIT_DELAY
    return changed


def pull_states(conn: sqlite3.Connection) -> dict[str, str]:
    """Each known pull request's state by its ref, as `state.pull_states` shows it."""
    return {record["ref"]: record["state"] for record in conn.execute("SELECT ref, state FROM pull_states")}
