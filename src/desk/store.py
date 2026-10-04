"""Desk's rules on top of the tables: upserts, Fela's controls, goals, messages, sweeps, and the page state."""

from __future__ import annotations

import json
import sqlite3
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from desk import db, rank
from desk.render import markdown_html
from desk.sessions import Session, as_dict, last_message

SWEEP_STALE_MINUTES = 30
RECENT_MESSAGES = 30
DONE_RECENT_DAYS = 7
SESSION_RECENT_HOURS = 24
NEW_SESSION_NAME_CHARS = 60


class Conflict(Exception):
    """The request clashes with the current state (HTTP 409)."""


class NotFound(Exception):
    """The row does not exist (HTTP 404)."""


class Invalid(Exception):
    """The request is well-formed but cannot be carried out (HTTP 400)."""


class Forbidden(Exception):
    """This caller may not do this (HTTP 403)."""


ITEM_JSON = ("waiting_on", "sessions", "links")
STEP_JSON = ("details", "reasons")


def iso_week(moment: datetime) -> str:
    year, week, _ = moment.isocalendar()
    return f"{year}-W{week:02d}"


def _encode(fields: dict[str, Any], json_columns: tuple[str, ...]) -> dict[str, Any]:
    encoded = {}
    for name, value in fields.items():
        if name in json_columns:
            encoded[name] = json.dumps(value)
        elif isinstance(value, bool):
            encoded[name] = int(value)
        else:
            encoded[name] = value
    return encoded


def get_item(conn: sqlite3.Connection, item_id: int) -> dict[str, Any]:
    item = db.row(conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone())
    if item is None:
        raise NotFound(f"item {item_id} does not exist")
    return item


def get_step(conn: sqlite3.Connection, step_id: int) -> dict[str, Any]:
    step = db.row(conn.execute("SELECT * FROM steps WHERE id = ?", (step_id,)).fetchone())
    if step is None:
        raise NotFound(f"step {step_id} does not exist")
    return step


def _check_goal(conn: sqlite3.Connection, fields: dict[str, Any]) -> None:
    goal_id = fields.get("goal_id")
    if goal_id is not None and conn.execute("SELECT 1 FROM goals WHERE id = ?", (goal_id,)).fetchone() is None:
        raise Invalid(f"goal {goal_id} does not exist")


def upsert_item(conn: sqlite3.Connection, fields: dict[str, Any], actor: str) -> dict[str, Any]:
    """Create or update the item with `fields["key"]`; only the given fields change."""
    now = db.now_iso()
    _check_goal(conn, fields)
    with db.transaction(conn):
        existing = conn.execute("SELECT id FROM items WHERE key = ?", (fields["key"],)).fetchone()
        values = _encode({name: value for name, value in fields.items() if name != "key"}, ITEM_JSON)
        values |= {"updated_at": now, "updated_by": actor}
        if existing is None:
            if not fields.get("title"):
                raise Invalid("a new item needs a title")
            values |= {"key": fields["key"], "created_at": now}
            columns = ", ".join(values)
            marks = ", ".join("?" for _ in values)
            item_id = conn.execute(f"INSERT INTO items ({columns}) VALUES ({marks})", tuple(values.values())).lastrowid
        else:
            item_id = existing["id"]
            assignments = ", ".join(f"{name} = ?" for name in values)
            conn.execute(f"UPDATE items SET {assignments} WHERE id = ?", (*values.values(), item_id))
    return get_item(conn, item_id)


def patch_item(conn: sqlite3.Connection, item_id: int, fields: dict[str, Any], actor: str) -> dict[str, Any]:
    key = get_item(conn, item_id)["key"]
    return upsert_item(conn, fields | {"key": key}, actor)


def upsert_step(conn: sqlite3.Connection, fields: dict[str, Any], actor: str) -> dict[str, Any]:
    """Create or update the step for (item, need). A closed step stays closed.

    Returns the step and, when nothing changed because the step was closed,
    `skipped` with the reason, so a sweep never reopens what Fela finished or dismissed.
    """
    now = db.now_iso()
    item_id = fields["item_id"]
    get_item(conn, item_id)
    with db.transaction(conn):
        existing = db.row(
            conn.execute("SELECT * FROM steps WHERE item_id = ? AND need = ?", (item_id, fields["need"])).fetchone()
        )
        values = _encode({name: value for name, value in fields.items() if name not in ("item_id", "need")}, STEP_JSON)
        values |= {"updated_at": now, "updated_by": actor}
        if existing is None:
            if not fields.get("ask"):
                raise Invalid("a new step needs an ask")
            values |= {"item_id": item_id, "need": fields["need"], "created_at": now}
            columns = ", ".join(values)
            marks = ", ".join("?" for _ in values)
            step_id = conn.execute(f"INSERT INTO steps ({columns}) VALUES ({marks})", tuple(values.values())).lastrowid
        elif existing["status"] != "open":
            return {
                "step": existing,
                "skipped": f"step {existing['id']} was {existing['status']} by {existing['updated_by']}; "
                "use a new need for a new ask",
            }
        else:
            step_id = existing["id"]
            assignments = ", ".join(f"{name} = ?" for name in values)
            conn.execute(f"UPDATE steps SET {assignments} WHERE id = ?", (*values.values(), step_id))
    return {"step": get_step(conn, step_id), "skipped": None}


def _renumber_pins(conn: sqlite3.Connection) -> None:
    pinned = conn.execute("SELECT id FROM steps WHERE status = 'open' AND pin IS NOT NULL ORDER BY pin, id").fetchall()
    for position, record in enumerate(pinned, start=1):
        conn.execute("UPDATE steps SET pin = ? WHERE id = ?", (position, record["id"]))


def step_action(
    conn: sqlite3.Connection, step_id: int, action: str, body: dict[str, Any], actor: str
) -> dict[str, Any]:
    """Fela's controls on one step. They stay until he changes them; no sweep write touches them.

    `withdraw` is the agents' way to take an open step back out of the queue
    until it is ready again: it deletes the step, so a later put of the same
    need creates it afresh. A step with Fela's pin, raise/lower or snooze is his.
    """
    now = db.now_iso()
    with db.transaction(conn):
        step = get_step(conn, step_id)
        if action == "withdraw":
            if step["status"] != "open":
                raise Conflict(f"step {step_id} is {step['status']}")
            if step["pin"] is not None or step["nudge"] or step["snoozed_until"]:
                raise Conflict(f"step {step_id} has Fela's pin, raise/lower or snooze; update its text instead")
            conn.execute("DELETE FROM steps WHERE id = ?", (step_id,))
            return step | {"status": "withdrawn", "updated_at": now, "updated_by": actor}
        if action == "reopen":
            if step["status"] == "open":
                raise Conflict(f"step {step_id} is already open")
            conn.execute(
                "UPDATE steps SET status = 'open', closed_at = NULL, updated_at = ?, updated_by = ? WHERE id = ?",
                (now, actor, step_id),
            )
            return get_step(conn, step_id)
        if step["status"] != "open":
            raise Conflict(f"step {step_id} is {step['status']}")
        if action in ("done", "dismiss"):
            status = "done" if action == "done" else "dismissed"
            conn.execute(
                "UPDATE steps SET status = ?, closed_at = ?, pin = NULL, updated_at = ?, updated_by = ? WHERE id = ?",
                (status, now, now, actor, step_id),
            )
            _renumber_pins(conn)
        elif action == "pin":
            if step["pin"] is None:
                top = conn.execute("SELECT COALESCE(MAX(pin), 0) FROM steps WHERE status = 'open'").fetchone()[0]
                conn.execute("UPDATE steps SET pin = ? WHERE id = ?", (top + 1, step_id))
        elif action == "unpin":
            conn.execute("UPDATE steps SET pin = NULL WHERE id = ?", (step_id,))
            _renumber_pins(conn)
        elif action == "move":
            if step["pin"] is None:
                raise Invalid("only pinned steps can be moved")
            offset = -1 if body.get("direction") == "up" else 1
            neighbour = conn.execute(
                "SELECT id, pin FROM steps WHERE status = 'open' AND pin = ?", (step["pin"] + offset,)
            ).fetchone()
            if neighbour is not None:
                conn.execute("UPDATE steps SET pin = ? WHERE id = ?", (step["pin"], neighbour["id"]))
                conn.execute("UPDATE steps SET pin = ? WHERE id = ?", (neighbour["pin"], step_id))
        elif action in ("raise", "lower"):
            nudge = rank.nudged(step["nudge"], 1 if action == "raise" else -1)
            conn.execute("UPDATE steps SET nudge = ? WHERE id = ?", (nudge, step_id))
        elif action == "snooze":
            until = body.get("until")
            if until is not None:
                rank.parse_time(until)  # raises ValueError on a malformed time
            conn.execute("UPDATE steps SET snoozed_until = ? WHERE id = ?", (until, step_id))
        else:
            raise NotFound(f"unknown action {action!r}")
        conn.execute("UPDATE steps SET updated_at = ?, updated_by = ? WHERE id = ?", (now, actor, step_id))
    return get_step(conn, step_id)


def set_goals(conn: sqlite3.Connection, week: str, goals: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Replace the week's goals with the given ordered list; goals sent with an id keep it (and their items)."""
    with db.transaction(conn):
        kept = set()
        for position, goal in enumerate(goals, start=1):
            if goal.get("id") is not None:
                updated = conn.execute(
                    "UPDATE goals SET text = ?, position = ? WHERE id = ? AND week = ?",
                    (goal["text"], position, goal["id"], week),
                )
                if updated.rowcount == 0:
                    raise Invalid(f"goal {goal['id']} is not a goal of {week}")
                kept.add(goal["id"])
            else:
                cursor = conn.execute(
                    "INSERT INTO goals (week, text, position) VALUES (?, ?, ?)", (week, goal["text"], position)
                )
                kept.add(cursor.lastrowid)
        for record in conn.execute("SELECT id FROM goals WHERE week = ?", (week,)).fetchall():
            if record["id"] not in kept:
                conn.execute("DELETE FROM goals WHERE id = ?", (record["id"],))
    return goals_of(conn, week)


def goals_of(conn: sqlite3.Connection, week: str) -> list[dict[str, Any]]:
    return db.rows(conn.execute("SELECT * FROM goals WHERE week = ? ORDER BY position", (week,)).fetchall())


def checkouts(checkouts_dir: Path) -> list[str]:
    return sorted(
        str(path) for path in checkouts_dir.iterdir() if path.is_dir() and (path / ".git").exists()
    )


def create_message(
    conn: sqlite3.Connection,
    author: str,
    text: str,
    target: dict[str, Any],
    checkouts_dir: Path,
) -> dict[str, Any]:
    """Record a queued message with a resolved target; delivery happens afterwards."""
    if not text.strip():
        raise Invalid("the message is empty")
    item_id = target.get("item_id")
    session_id = target.get("session_id")
    new_cwd = target.get("new_cwd")
    new_name = None
    if session_id is None and new_cwd is None:
        if item_id is None:
            raise Invalid("pick where the message goes: an item, a session, or a new session")
        session_id = target_session(conn, item_id, target.get("step_id"))
        if session_id is None:
            raise Invalid("this item has no linked session; pick a session or start a new one")
    if new_cwd is not None:
        if session_id is not None:
            raise Invalid("a message goes to one session or a new session, not both")
        if new_cwd not in checkouts(checkouts_dir):
            raise Invalid(f"{new_cwd} is not a checkout under {checkouts_dir}")
        title = get_item(conn, item_id)["title"] if item_id is not None else text.strip().splitlines()[0]
        new_name = title[:NEW_SESSION_NAME_CHARS]
    if item_id is not None:
        get_item(conn, item_id)
    cursor = conn.execute(
        "INSERT INTO messages (author, item_id, session_id, new_cwd, new_name, text, state, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)",
        (author, item_id, session_id, new_cwd, new_name, text, db.now_iso()),
    )
    return get_message(conn, cursor.lastrowid)


def get_message(conn: sqlite3.Connection, message_id: int) -> dict[str, Any]:
    message = db.row(conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone())
    if message is None:
        raise NotFound(f"message {message_id} does not exist")
    return message


def retry_message(conn: sqlite3.Connection, message_id: int) -> dict[str, Any]:
    message = get_message(conn, message_id)
    if message["state"] != "failed":
        raise Conflict(f"message {message_id} is {message['state']}; only failed messages can be retried")
    conn.execute("UPDATE messages SET state = 'queued', detail = '' WHERE id = ?", (message_id,))
    return get_message(conn, message_id)


def target_session(conn: sqlite3.Connection, item_id: int, step_id: int | None) -> str | None:
    """The step's own target if it names one, else the item's first (primary) session."""
    if step_id is not None:
        step = get_step(conn, step_id)
        if step["session_id"]:
            return step["session_id"]
    sessions = get_item(conn, item_id)["sessions"]
    return sessions[0] if sessions else None


def add_feedback(conn: sqlite3.Connection, text: str, step_id: int | None, item_id: int | None) -> dict[str, Any]:
    if not text.strip():
        raise Invalid("the feedback is empty")
    if step_id is not None:
        item_id = get_step(conn, step_id)["item_id"]
    cursor = conn.execute(
        "INSERT INTO feedback (step_id, item_id, text, created_at) VALUES (?, ?, ?, ?)",
        (step_id, item_id, text, db.now_iso()),
    )
    return db.row(conn.execute("SELECT * FROM feedback WHERE id = ?", (cursor.lastrowid,)).fetchone())  # type: ignore[return-value]


def feedback_list(conn: sqlite3.Connection, unread_only: bool) -> list[dict[str, Any]]:
    where = "WHERE f.read_at IS NULL" if unread_only else ""
    return db.rows(
        conn.execute(
            "SELECT f.*, s.ask AS step_ask, i.title AS item_title FROM feedback f"
            " LEFT JOIN steps s ON s.id = f.step_id LEFT JOIN items i ON i.id = f.item_id"
            f" {where} ORDER BY f.created_at"
        ).fetchall()
    )


def mark_feedback_read(conn: sqlite3.Connection, ids: list[int]) -> None:
    conn.executemany("UPDATE feedback SET read_at = ? WHERE id = ? AND read_at IS NULL", [(db.now_iso(), i) for i in ids])


def sweep_running(conn: sqlite3.Connection, now: datetime) -> dict[str, Any] | None:
    sweep = db.kv_get(conn, "last_sweep")
    if sweep is None or sweep.get("finished_at"):
        return None
    started = rank.parse_time(sweep["started_at"])
    if started is None or now - started > timedelta(minutes=SWEEP_STALE_MINUTES):
        return None
    return sweep


def start_sweep(conn: sqlite3.Connection, actor: str) -> dict[str, Any]:
    with db.transaction(conn):
        running = sweep_running(conn, datetime.now(UTC))
        if running is not None:
            raise Conflict(f"a sweep started at {running['started_at']} by {running['by']} is still running")
        sweep = {
            "id": uuid.uuid4().hex[:12],
            "by": actor,
            "started_at": db.now_iso(),
            "finished_at": None,
            "summary": "",
            "error": "",
        }
        db.kv_set(conn, "last_sweep", sweep)
    return sweep


def finish_sweep(conn: sqlite3.Connection, sweep_id: str, summary: str, error: str) -> dict[str, Any]:
    with db.transaction(conn):
        sweep = db.kv_get(conn, "last_sweep")
        if sweep is None or sweep["id"] != sweep_id:
            raise Conflict(f"sweep {sweep_id} is not the latest sweep; a newer one replaced it")
        if sweep["finished_at"]:
            raise Conflict(f"sweep {sweep_id} already finished")
        sweep |= {"finished_at": db.now_iso(), "summary": summary, "error": error}
        db.kv_set(conn, "last_sweep", sweep)
    return sweep


# Who holds the ball on an item, first match wins. "you" is derived from open
# steps, so it always agrees with the queue.
BALLS = ("you", "agents", "bots", "people", "shipping", "done", "planning")
_WAITING_BALL = {"agent": "agents", "bot": "bots", "person": "people"}


def ball_holder(item: dict[str, Any], open_by_item: dict[int, int]) -> str:
    if open_by_item.get(item["id"]):
        return "you"
    kinds = {entry["kind"] for entry in item["waiting_on"]}
    for kind in ("agent", "bot", "person"):
        if kind in kinds:
            return _WAITING_BALL[kind]
    if item["stage"] in ("dev", "staging", "prod"):
        return "shipping"
    if item["stage"] == "done":
        return "done"
    return "planning"


def _rendered_step(step: dict[str, Any]) -> dict[str, Any]:
    return step | {
        "body_html": markdown_html(step["body"]),
        "draft_html": markdown_html(step["draft"]),
        "details": [detail | {"body_html": markdown_html(detail["body"])} for detail in step["details"]],
    }


def page_state(
    conn: sqlite3.Connection, me: str, sessions: list[Session], warnings: list[str], checkouts_dir: Path
) -> dict[str, Any]:
    """Everything the page and `desk get` show, in one response."""
    now = datetime.now(UTC)
    items = {item["id"]: item for item in db.rows(conn.execute("SELECT * FROM items WHERE archived = 0").fetchall())}
    open_steps = db.rows(
        conn.execute(
            "SELECT s.* FROM steps s JOIN items i ON i.id = s.item_id WHERE s.status = 'open' AND i.archived = 0"
        ).fetchall()
    )
    ordered = rank.order([_rendered_step(step) for step in open_steps], items, now)
    by_session = {session.session_id: session for session in sessions}

    def target(step: dict[str, Any]) -> dict[str, Any] | None:
        session_id = step["session_id"] or (step["item"]["sessions"][0] if step["item"]["sessions"] else None)
        if session_id is None:
            return None
        session = by_session.get(session_id)
        return {
            "session_id": session_id,
            "name": session.name if session else "",
            "state": session.state if session else "unknown",
            "alive": session.alive if session else False,
        }

    for group in ordered.values():
        for step in group:
            step["target"] = target(step)

    covered = {sid for step in open_steps for sid in items[step["item_id"]]["sessions"]}
    waiting_sessions = [
        as_dict(session) | {"last_message_html": markdown_html(last_message(session.id)) if session.id else ""}
        for session in sessions
        if session.state == "blocked" and session.session_id not in covered
    ]

    done_since = (now - timedelta(days=DONE_RECENT_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    recent_since = (now - timedelta(hours=SESSION_RECENT_HOURS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    open_by_item: dict[int, int] = {}
    for step in open_steps:
        open_by_item[step["item_id"]] = open_by_item.get(step["item_id"], 0) + 1
    item_list = [
        item | {"open_steps": open_by_item.get(item["id"], 0), "ball": ball_holder(item, open_by_item)}
        for item in items.values()
        if item["stage"] != "done" or item["updated_at"] >= done_since
    ]
    item_list.sort(key=lambda item: item["updated_at"], reverse=True)

    this_week, last_week = iso_week(now), iso_week(now - timedelta(days=7))
    queue = ordered["queue"]
    balls = [item["ball"] for item in item_list]
    sweep = db.kv_get(conn, "last_sweep")
    state_warnings = list(warnings)
    if sweep is not None and not sweep["finished_at"] and sweep_running(conn, now) is None:
        state_warnings.append(f"The sweep started at {sweep['started_at']} never finished.")
    return {
        "now": db.now_iso(),
        "me": me,
        "counts": {
            "waiting_on_fela": len(queue),
            "sessions_waiting": len(waiting_sessions),
            "agents_working": sum(1 for session in sessions if session.state == "working"),
            **{ball: balls.count(ball) for ball in BALLS},
            "snoozed": len(ordered["snoozed"]),
            "failed_messages": conn.execute("SELECT COUNT(*) FROM messages WHERE state = 'failed'").fetchone()[0],
        },
        "oldest_waiting_minutes": (
            int((now - min(rank.parse_time(step["created_at"]) for step in queue)).total_seconds() // 60)  # type: ignore[type-var]
            if queue
            else None
        ),
        "queue": queue,
        "snoozed": ordered["snoozed"],
        "waiting_sessions": waiting_sessions,
        "items": item_list,
        "goals": {
            "this_week": {"week": this_week, "goals": goals_of(conn, this_week)},
            "last_week": {"week": last_week, "goals": goals_of(conn, last_week)},
        },
        "sessions": [
            as_dict(session)
            for session in sorted(sessions, key=lambda session: session.updated_at, reverse=True)
            if session.alive or session.state == "blocked" or session.updated_at >= recent_since
        ],
        "linked_sessions": sorted({sid for item in items.values() for sid in item["sessions"]}),
        "messages": db.rows(
            conn.execute("SELECT * FROM messages ORDER BY id DESC LIMIT ?", (RECENT_MESSAGES,)).fetchall()
        ),
        "unread_feedback": len(feedback_list(conn, unread_only=True)),
        "guidance": db.kv_get(conn, "guidance") or "",
        "last_sweep": sweep,
        "sweep_running": sweep_running(conn, now) is not None,
        "checkouts": checkouts(checkouts_dir),
        "warnings": state_warnings,
    }
