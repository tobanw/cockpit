"""A session's question to the user, as a step in the ranked queue (SPEC PERM-8).

A session that ended its turn waiting for the user's answer is `blocked`; it asks the user
something when its last message ends in a question or says what input it needs. A
status note, such as one saying a step waits in the user's queue, asks nothing. When no step in
The user's view covers it (the same rule the page used for its waiting cards: neither a
step's own session nor a session of the step's item), Cockpit puts a step for it: on
the session's item, or on an item of its own (`session:<uuid>`) when it has none. The
ask is the session's own line on what it needs, the body quotes its last message in
full, and the step names the session, so the user's reply goes to it. The step ranks like
any question for the user, and the sweep rewrites it in place with answers and a
recommendation.

A session that stopped to ask while it holds a step the user handed it asks on that step: Cockpit writes the
question into it and returns it to the user, so the answer comes back where the user asked (SPEC NEXT-37).

When the session moves on, or another step names it, Cockpit closes the step: done
when the user answered on it, else withdrawn. A step the user snoozed, or whose timer runs
right now, stays for the user. Each time a session stops to ask counts as its own question:
the need carries the time the session stopped, so a question the sweep dismissed stays
closed while the session waits on it.
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
from datetime import datetime
from typing import Any

from cockpit import db, store
from cockpit.sessions import Session, last_message

log = logging.getLogger(__name__)

ACTOR = "cockpit"
NEED = re.compile(r"^question:(?P<session_id>[0-9a-f-]{36}):")
# The default score plus the 20 every question for the user gets, with its reason (cockpit skill).
SCORE = 70
REASONS = ["question for you"]
# The line in which a background session says what it needs from the user.
NEEDS_INPUT = re.compile(r"^\W*needs input:", re.IGNORECASE | re.MULTILINE)
# A line of a list, such as the options under a question.
LIST_ITEM = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s")


def sync(conn: sqlite3.Connection, sessions: list[Session], now: datetime) -> None:
    """Close the question steps whose session moved on, then put one for each session that asks uncovered."""
    by_id = {session.session_id: session for session in sessions}
    for step in _open_questions(conn):
        session_id = NEED.match(step["need"]).group("session_id")  # ty: ignore[unresolved-attribute]
        session = by_id.get(session_id)
        if session is None or not (asks(session) or stopped_asking(session)) or _named_elsewhere(conn, step, session_id):
            _close(conn, step)
    covered = _covered(conn)
    for session in sessions:
        if session.session_id not in covered and asks(session):
            try:
                handed = _handed_to(conn, session)
                if handed is None:
                    _put(conn, session)
                else:
                    _ask_on(conn, handed, session)
            except store.Invalid as exc:
                log.error("could not put the question of session %s as a step: %s", session.session_id, exc)


def asks(session: Session) -> bool:
    """The session stopped to ask the user something; a dialog in its terminal shows under Blocked and waiting."""
    return (
        session.state == "blocked" and not session.waits_on_dialog and session.name not in store.SWEEP_SESSION_NAMES
        and asks_in(session.detail if session.provider == "codex" else last_message(session.session_id))
    )


def stopped_asking(session: Session) -> bool:
    """The session was stopped while it asked, as Cockpit's idle stop does after an hour (SPEC SESSION-15): its
    question stays open, and the user's answer resumes it."""
    return (
        session.state == "stopped" and session.name not in store.SWEEP_SESSION_NAMES
        and asks_in(session.detail if session.provider == "codex" else last_message(session.session_id))
    )


def asks_in(text: str) -> bool:
    """The message asks the user something: its last line of prose (only a list, such as the options, may
    follow it) ends in a question mark, or a line says what input it needs."""
    if NEEDS_INPUT.search(text):
        return True
    prose = [line for line in text.splitlines() if line.strip() and not LIST_ITEM.match(line)]
    return bool(prose) and prose[-1].rstrip(" *_`\")").endswith("?")


def _open_questions(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    """Open question steps still in the user's view; one the user handed to its session is that session's to close."""
    rows = db.rows(conn.execute(
        f"SELECT s.* FROM steps s WHERE {store.OPEN} AND s.handoff_message_id IS NULL AND s.need LIKE 'question:%'"
    ).fetchall())
    return [step for step in rows if NEED.match(step["need"])]


def _named_elsewhere(conn: sqlite3.Connection, step: dict[str, Any], session_id: str) -> bool:
    """Another step in the user's view that asks the user to act names the session: it or the sweep put the question
    there. A result to read (VIEW-16) asks nothing, so it does not, and a step on an archived item is out of view, as
    in `_covered`."""
    return conn.execute(
        f"SELECT 1 FROM steps s JOIN items i ON i.id = s.item_id WHERE {store.OPEN} AND {store.ASKS}"
        " AND s.handoff_message_id IS NULL AND i.archived = 0 AND s.session_id = ? AND s.id != ?",
        (session_id, step["id"]),
    ).fetchone() is not None


def _close(conn: sqlite3.Connection, step: dict[str, Any]) -> None:
    answered = conn.execute(
        "SELECT 1 FROM messages WHERE step_id = ? AND author = 'user'", (step["id"],)
    ).fetchone() is not None
    if answered:
        store.step_action(conn, step["id"], "done", {}, ACTOR)
    elif not step["snoozed_until"] and store.running_step(conn) != step["id"]:
        # Every poll weighs it again, so a question the user is on goes once they pause it.
        store.step_action(conn, step["id"], "withdraw", {}, ACTOR)


def _covered(conn: sqlite3.Connection) -> set[str]:
    """Sessions a step in the user's view speaks for: its own session and every session of its item. A result to read
    speaks for none: a question its session asks later still becomes a step."""
    covered: set[str] = set()
    for session_id, item_sessions in conn.execute(
        f"SELECT s.session_id, i.sessions FROM steps s JOIN items i ON i.id = s.item_id"
        f" WHERE {store.OPEN} AND {store.ASKS} AND s.handoff_message_id IS NULL AND i.archived = 0"
    ).fetchall():
        if session_id:
            covered.add(session_id)
        covered.update(json.loads(item_sessions))
    return covered


def _put(conn: sqlite3.Connection, session: Session) -> None:
    fields = {
        "item_id": _item_id(conn, session),
        "need": f"question:{session.session_id}:{session.updated_at}",
        "session_id": session.session_id,
        "ask": _ask(session),
        "why": _why(session),
        "body": _quoted(session.detail if session.provider == "codex" else last_message(session.session_id)),
        "score": SCORE,
        "reasons": REASONS,
    }
    result = store.upsert_step(conn, fields, ACTOR)
    if result["skipped"] is None:
        log.info("put step %s for the question of session %s", result["step"]["id"], session.session_id)


def _handed_to(conn: sqlite3.Connection, session: Session) -> dict[str, Any] | None:
    """The open step the user handed to the session whose message reached it before it stopped, the latest first."""
    return db.row(conn.execute(
        f"SELECT s.* FROM steps s JOIN messages m ON m.id = s.handoff_message_id WHERE {store.OPEN}"
        " AND m.session_id = ? AND m.sent_at IS NOT NULL AND m.sent_at <= ? ORDER BY m.sent_at DESC LIMIT 1",
        (session.session_id, session.updated_at),
    ).fetchone())


def _ask_on(conn: sqlite3.Connection, step: dict[str, Any], session: Session) -> None:
    """The session's question goes on the step the user handed it, which goes back to the user (SPEC NEXT-37:
    the user asked on step 527, and the session's answer had come back on a new step)."""
    fields = {
        "item_id": step["item_id"],
        "need": step["need"],
        "ask": _ask(session),
        "why": _why(session),
        "body": _quoted(session.detail if session.provider == "codex" else last_message(session.session_id)),
    }
    store.upsert_step(conn, fields, ACTOR)
    store.step_action(conn, step["id"], "return", {}, ACTOR)
    log.info("put the question of session %s on step %s, handed to it, and returned it", session.session_id, step["id"])


def _item_id(conn: sqlite3.Connection, session: Session) -> int:
    """The unarchived item the session is primary on, else the first one listing it, else its own item."""
    row = conn.execute(
        "SELECT i.id FROM items i WHERE i.archived = 0"
        " AND EXISTS (SELECT 1 FROM json_each(i.sessions) WHERE json_each.value = ?)"
        " ORDER BY json_extract(i.sessions, '$[0]') = ? DESC, i.id LIMIT 1",
        (session.session_id, session.session_id),
    ).fetchone()
    if row is not None:
        return row[0]
    fields = {"key": f"session:{session.session_id}", "title": session.name or f"Session {session.id}",
              "sessions": [session.session_id]}
    return store.upsert_item(conn, fields, ACTOR)["id"]


def _label(session: Session) -> str:
    """The session's name in quotes, or "a session" when it has none or the name holds an id."""
    if session.name and not store.HEX_ID.search(session.name):
        return f'session "{session.name}"'
    return "a session"


def _ask(session: Session) -> str:
    text = " ".join(session.needs.split())
    if not text or store.HEX_ID.search(text):
        text = f"Answer {_label(session)}"
    return _clip(text[0].upper() + text[1:], store.TEXT_LIMITS["ask"])


def _why(session: Session) -> str:
    label = _label(session)
    why = f"{label[0].upper() + label[1:]} stopped to ask you this and waits for your answer."
    return why if len(why) <= store.TEXT_LIMITS["why"] else "A session stopped to ask you this and waits for your answer."


def _quoted(text: str) -> str:
    """The session's own words, quoted: shown in full and free of the body's limits (SPEC NEXT-24)."""
    return "\n".join(f"> {line}" if line.strip() else ">" for line in text.strip().splitlines())


def _clip(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    return text[: limit - 1].rsplit(" ", 1)[0].rstrip(",;:") + "…"
