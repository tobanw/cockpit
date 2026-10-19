"""Claude's usage limit: a message to each session it stopped, to continue once usage is back (SPEC SESSION-8).

When the account's usage runs out, Claude Code ends each running session's turn with an error
("You've hit your weekly limit · resets Oct 10, 12pm (UTC)"); the session is `blocked`. A session
waits on the limit until a message reaches it after its stop, from Cockpit or anyone else. The user has
nothing to do here, so Cockpit puts no step for it.

Each session waits on the account it runs on (SPEC SESSION-17): a reading of the other account
says nothing about it. Usage is back for an account when its latest record in
`~/.claude/rate-limits.json` (usage.py, accounts.readings) came after the first stop that waits on it,
with every window under 100 %, or every window it reported used up has reset since. Cockpit then
sends each session waiting on that account a message to continue, and resumes it there.
"""

from __future__ import annotations

import logging
import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Any

from cockpit import rank, store
from cockpit.sessions import Session, limit_stop

log = logging.getLogger(__name__)

ACTOR = "cockpit"
CONTINUE = (
    "Claude's usage works again: {why}. Your last turn ended on the usage limit."
    " Continue the task you were on from where it stopped."
)


def sync(
    conn: sqlite3.Connection,
    sessions: list[Session],
    readings: dict[str, dict[str, Any] | None],
    now: datetime,
    checkouts_dir: Path,
) -> list[int]:
    """Once usage is back on an account, queue a message to continue to each session the limit stopped there.
    `readings` holds each account's latest usage record by account name (accounts.readings).

    Returns the ids of the queued messages, for the caller to deliver.
    """
    waiting = _waiting(conn, sessions)
    message_ids = []
    for account in sorted({session.account for session, _ in waiting}):
        on_account = [(session, stopped_at) for session, stopped_at in waiting if session.account == account]
        why = usage_back(readings.get(account), min(stopped_at for _, stopped_at in on_account), now)
        if why is None:
            continue
        for session, _ in on_account:
            target = {"session_id": session.session_id}
            message_ids.append(store.create_message(conn, ACTOR, CONTINUE.format(why=why), target, checkouts_dir)["id"])
            log.info(
                "usage is back on the %s account (%s); queued message %s for session %s",
                account, why, message_ids[-1], session.session_id,
            )
    return message_ids


def usage_back(record: dict[str, Any] | None, since: datetime, now: datetime) -> str | None:
    """Why Claude's usage is back for the account of `record`, its latest usage record, in words, or None while
    it is not or the account has no record."""
    if record is None:
        return None
    try:
        windows = [window for window in record["rate_limits"].values() if window]
        spent = [window for window in windows if float(window["used_percentage"]) >= 100]
        captured = datetime.fromtimestamp(record["captured_at"], since.tzinfo)
    except (ValueError, KeyError, TypeError, AttributeError) as exc:
        log.error("reading Claude usage from a record failed: %r (%s)", exc, record)
        return None
    if spent:
        if all(window["resets_at"] <= now.timestamp() for window in spent):
            return "the limit has reset"
        return None
    if captured > since:
        return f"a call went through at {captured:%H:%M} UTC"
    return None


def _waiting(conn: sqlite3.Connection, sessions: list[Session]) -> list[tuple[Session, datetime]]:
    """(session, stop time) for each session the limit stopped that no message reached since."""
    waiting = []
    for session in sessions:
        if session.state != "blocked":
            continue
        stopped_at = rank.parse_time(limit_stop(session.session_id))
        if stopped_at is None:
            continue
        reached = conn.execute(
            "SELECT 1 FROM messages WHERE session_id = ? AND created_at > ?",
            (session.session_id, stopped_at.strftime("%Y-%m-%dT%H:%M:%SZ")),
        ).fetchone()
        if reached is None:
            waiting.append((session, stopped_at))
    return waiting
