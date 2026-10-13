"""Claude's usage limit: a message to each session it stopped, to continue once usage is back (SPEC SESSION-8).

When the account's usage runs out, Claude Code ends each running session's turn with an error
("You've hit your weekly limit · resets Oct 10, 12pm (UTC)"); the session is `blocked`. A session
waits on the limit until a message reaches it after its stop, from Cockpit or anyone else. The user has
nothing to do here, so Cockpit puts no step for it.

Usage is back when the account logged in now (the one that reported last to
`~/.claude/rate-limits.json`, see usage.py) reported after the first waiting stop with every window
under 100 %, or every window it reported used up has reset since. Cockpit then sends each waiting
session a message to continue.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from datetime import datetime
from pathlib import Path

from cockpit import rank, store
from cockpit.sessions import Session, limit_stop

log = logging.getLogger(__name__)

ACTOR = "cockpit"
CONTINUE = (
    "Claude's usage works again: {why}. Your last turn ended on the usage limit."
    " Continue the task you were on from where it stopped."
)


def sync(
    conn: sqlite3.Connection, sessions: list[Session], records_path: Path, now: datetime, checkouts_dir: Path
) -> list[int]:
    """Once usage is back, queue a message to continue to each session the limit stopped.

    Returns the ids of the queued messages, for the caller to deliver.
    """
    waiting = _waiting(conn, sessions)
    if not waiting:
        return []
    why = usage_back(records_path, min(stopped_at for _, stopped_at in waiting), now)
    if why is None:
        return []
    message_ids = []
    for session, _ in waiting:
        target = {"session_id": session.session_id}
        message_ids.append(store.create_message(conn, ACTOR, CONTINUE.format(why=why), target, checkouts_dir)["id"])
        log.info("usage is back (%s); queued message %s for session %s", why, message_ids[-1], session.session_id)
    return message_ids


def usage_back(records_path: Path, since: datetime, now: datetime) -> str | None:
    """Why Claude's usage is back for the account logged in now, in words, or None while it is not."""
    try:
        records = json.loads(records_path.read_text())["accounts"]
        latest = max(records.values(), key=lambda record: record["captured_at"])
        windows = [window for window in latest["rate_limits"].values() if window]
        spent = [window for window in windows if float(window["used_percentage"]) >= 100]
        captured = datetime.fromtimestamp(latest["captured_at"], since.tzinfo)
    except FileNotFoundError:
        return None
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        log.error("reading Claude usage from %s failed: %r", records_path, exc)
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
