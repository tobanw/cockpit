"""Claude's usage limit: one step for all the sessions it stopped, and a message to continue once usage is back (SPEC SESSION-8).

When the account's usage runs out, Claude Code ends each running session's turn with an error
("You've hit your weekly limit · resets Oct 10, 12pm (UTC)"); the session is `blocked`. The limit
belongs to the account, so Cockpit puts one step for every session it stopped, on the item
`note:claude-usage-limit`: Fela logs in to the other Claude account, or waits for the reset. A
session waits on the limit until a message reaches it after its stop, from Cockpit or anyone else.

Usage is back when the account logged in now (the one that reported last to
`~/.claude/rate-limits.json`, see usage.py) reported after the first stop with every window under
100 %, or every window it reported used up has reset since. Cockpit then sends each waiting
session a message to continue and closes the step. A session the limit stops again later starts a
new step: the need carries the first stop's time.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Any

from cockpit import db, rank, store
from cockpit.sessions import Session, limit_stop

log = logging.getLogger(__name__)

ACTOR = "cockpit"
ITEM_KEY = "note:claude-usage-limit"
ITEM_TITLE = "Claude usage limit"
NEED_PREFIX = "usage-limit:"
# The default score plus 15 for one quick action that unblocks others (cockpit skill).
SCORE = 65
REASONS = ["one quick action unblocks it"]
AFTER = (
    "Cockpit sends each of them a message to continue as soon as a call goes through on an account"
    " with usage left, or the limit resets. Nothing else to do here."
)
CONTINUE = (
    "Claude's usage works again: {why}. Your last turn ended on the usage limit."
    " Continue the task you were on from where it stopped."
)


def sync(
    conn: sqlite3.Connection, sessions: list[Session], records_path: Path, now: datetime, checkouts_dir: Path
) -> list[int]:
    """Put or close the usage-limit step; once usage is back, queue a message to each waiting session.

    Returns the ids of the queued messages, for the caller to deliver.
    """
    waiting = _waiting(conn, sessions)
    step = _open_step(conn)
    need = f"{NEED_PREFIX}{min(stopped_at for _, _, stopped_at in waiting)}" if waiting else None
    if step is not None and step["need"] != need:
        store.step_action(conn, step["id"], "done", {}, ACTOR)
        step = None
    if need is None:
        return []
    why = usage_back(records_path, rank.parse_time(need.removeprefix(NEED_PREFIX)), now)  # type: ignore[arg-type]
    if why is None:
        _put(conn, waiting, need, step)
        return []
    message_ids = []
    for session, _, _ in waiting:
        target = {"session_id": session.session_id, "step_id": step["id"] if step else None}
        message_ids.append(store.create_message(conn, ACTOR, CONTINUE.format(why=why), target, checkouts_dir)["id"])
        log.info("usage is back (%s); queued message %s for session %s", why, message_ids[-1], session.session_id)
    if step is not None:
        store.step_action(conn, step["id"], "done", {}, ACTOR)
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


def _waiting(conn: sqlite3.Connection, sessions: list[Session]) -> list[tuple[Session, str, str]]:
    """(session, Claude Code's line, stop time) for each session the limit stopped that no message reached since."""
    waiting = []
    for session in sessions:
        if session.state != "blocked":
            continue
        stop = limit_stop(session.session_id)
        if stop is None:
            continue
        text, stopped_at = stop
        reached = conn.execute(
            "SELECT 1 FROM messages WHERE session_id = ? AND created_at > ?", (session.session_id, _iso(stopped_at))
        ).fetchone()
        if reached is None:
            waiting.append((session, text, stopped_at))
    return waiting


def _iso(stamp: str) -> str:
    """A transcript time in the messages table's form, so the two compare as text."""
    return rank.parse_time(stamp).strftime("%Y-%m-%dT%H:%M:%SZ")  # type: ignore[union-attr]


def _open_step(conn: sqlite3.Connection) -> dict[str, Any] | None:
    return db.row(conn.execute(
        f"SELECT s.* FROM steps s JOIN items i ON i.id = s.item_id WHERE {store.OPEN} AND i.key = ?"
        " AND s.need LIKE ? ORDER BY s.id DESC LIMIT 1",
        (ITEM_KEY, f"{NEED_PREFIX}%"),
    ).fetchone())


def _put(conn: sqlite3.Connection, waiting: list[tuple[Session, str, str]], need: str, step: dict[str, Any] | None) -> None:
    """Put the step for this stop, or update it when another session joined. A step the sweep rewrote is the
    sweep's to keep current; one Fela or the sweep closed stays closed."""
    if step is not None and step["updated_by"] != ACTOR:
        return
    count = len(waiting)
    sessions = "1 session" if count == 1 else f"{count} sessions"
    line = waiting[-1][1] or "Claude's usage limit"
    fields = {
        "need": need,
        "ask": f"Claude's usage limit stopped {sessions}: log in to your other account, or wait for the reset?",
        "why": _clip(f"Claude Code: “{line}”. Cockpit tells them to continue once a call goes through again.", 160),
        "body": _clip("\n".join(
            ["Stopped on the limit:"]
            + [f"- {session.name or 'a session without a name'}, at {rank.parse_time(stopped_at):%H:%M} UTC"
               for session, _, stopped_at in waiting]
            + ["", AFTER]
        ), store.TEXT_LIMITS["body"]),
        "score": SCORE,
        "reasons": REASONS,
    }
    if step is not None and all(step[name] == fields[name] for name in ("ask", "why", "body")):
        return
    closed = conn.execute(
        "SELECT 1 FROM steps s JOIN items i ON i.id = s.item_id WHERE i.key = ? AND s.need = ?", (ITEM_KEY, need)
    ).fetchone()
    if step is None and closed is not None:
        return
    item = store.upsert_item(conn, {"key": ITEM_KEY, "title": ITEM_TITLE}, ACTOR)
    try:
        result = store.upsert_step(conn, fields | {"item_id": item["id"]}, ACTOR)
    except store.Invalid as exc:
        log.error("could not put the step for %s stopped on Claude's usage limit: %s", sessions, exc)
        return
    if result["skipped"] is None:
        log.info("put step %s for %s stopped on Claude's usage limit", result["step"]["id"], sessions)


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"
