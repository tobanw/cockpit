"""Side chats (SPEC MSG-11): the user asks about an item's work while its session is busy, and the work goes on.

A message to a busy session waits for its turn to end, or cuts the turn with Send now; a message over the socket
reaches it between tool calls but counts as another agent's words and lands in the session's own log. A side chat
does neither. Each question goes to a fresh copy of the session as it stands then: `claude -p --resume
--fork-session` on the session's own account and model, so the copy reads the session's prompt cache and costs about
one more turn. The copy gets the earlier questions and answers of the item's side chat with that session, may read
files in the session's folder and changes nothing: it runs in dontAsk mode with no tool allowed, so only the reads
Claude Code allows without asking (files under its working folder) go through, minus the files that hold secrets;
without the user's settings files and MCP servers (so no hooks run and no permission cards reach the page); and keeps
no transcript. The session never sees the question; the page offers to send one on to it as a normal message.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import subprocess
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from cockpit import accounts, config, db, permissions, render, sessions, store
from cockpit.config import user_name
from cockpit.sessions import Session

log = logging.getLogger(__name__)

TIMEOUT_SECONDS = 600
# The page shows the side chats of this many days.
RECENT_DAYS = 7
# How much of the earlier questions and answers the copy reads, newest first.
EARLIER_CHARS = 20_000
# Files that hold secrets in a session's folder stay closed to the copy, whose answer the page stores and shows;
# the home folder's own (named too) are outside it, since a session in the home folder has no side chat (`ask`).
# The copy gets no shell: a command allowed by its prefix can still run other programs (`rg --pre`) or write
# (`git log --output`). Every credential place the card keeps closed (permissions.SECRET_PLACES, a file or a folder),
# and more besides.
SECRET_FILES = [
    *(path for place in permissions.SECRET_PLACES for path in (f"~/{place}", f"~/{place}/**")),
    "~/.claude*/.credentials.json", "~/.config/**",
    "**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/*credentials*", "**/*secret*",
    *(f"**/{name}" for name in permissions.SECRET_NAMES),
]


def denied_reads(home: Path) -> list[str]:
    """SECRET_FILES, and where the credential places lead, as absolute paths (`//`): each place as it resolves and
    every link target inside one, so a credential linked into the session's folder stays closed too (from the fix
    review of CODEX-88)."""
    places = [home / place for place in permissions.SECRET_PLACES]
    targets = {place.resolve() for place in places}
    targets |= {target for place in places for target in permissions.place_contents(place, home)[0]}
    return [*SECRET_FILES, *(path for target in sorted(targets) for path in (f"/{target}", f"/{target}/**"))]


Ask = Callable[[Session, str], tuple[str, dict[str, Any]]]


class SideChatError(Exception):
    """The copy gave no answer; the message says why, and the page shows it."""


def ask(conn: sqlite3.Connection, item_id: int, session: Session, question: str) -> dict[str, Any]:
    """Record the user's question; `answer` then puts it to a copy of `session`, in the background."""
    if not question.strip():
        raise store.Invalid("the question is empty")
    store.get_item(conn, item_id)
    if session.provider != "claude":
        raise store.Invalid("a side chat copies a Claude session; this one runs on Codex")
    if Path.home().is_relative_to(Path(session.cwd).resolve()):
        raise store.Invalid(
            f"this session works in {session.cwd}, which holds the home folder's credentials. A side chat's copy"
            " reads the session's folder, so Cockpit starts no copy here."
        )
    cursor = conn.execute(
        "INSERT INTO side_chats (item_id, session_id, question, state, asked_at) VALUES (?, ?, ?, 'asking', ?)",
        (item_id, session.session_id, question.strip(), db.now_iso()),
    )
    return get(conn, cursor.lastrowid)


def get(conn: sqlite3.Connection, side_chat_id: int | None) -> dict[str, Any]:
    found = db.row(conn.execute("SELECT * FROM side_chats WHERE id = ?", (side_chat_id,)).fetchone())
    if found is None:
        raise store.NotFound(f"no side chat {side_chat_id}")
    return found


def recent(conn: sqlite3.Connection, now: datetime) -> list[dict[str, Any]]:
    """The side chats of the last RECENT_DAYS, oldest first, each with its answer as HTML and the state of the
    message that sent its question on to the session."""
    since = (now - timedelta(days=RECENT_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    chats = db.rows(
        conn.execute(
            "SELECT side_chats.*, messages.state AS sent_state FROM side_chats"
            " LEFT JOIN messages ON messages.id = side_chats.sent_message_id"
            " WHERE side_chats.asked_at >= ? ORDER BY side_chats.id",
            (since,),
        ).fetchall()
    )
    return [chat | {"answer_html": render.markdown_html(chat["answer"]) if chat["answer"] else ""} for chat in chats]


def prompt(conn: sqlite3.Connection, chat: dict[str, Any]) -> str:
    """What the copy gets as the user's next message: what it is, what it may do, the earlier exchange, the question."""
    name = user_name()
    earlier: list[str] = []
    used = 0
    for record in conn.execute(
        "SELECT question, answer FROM side_chats WHERE item_id = ? AND session_id = ? AND id < ? AND state = 'answered'"
        " ORDER BY id DESC",
        (chat["item_id"], chat["session_id"], chat["id"]),
    ).fetchall():
        # The earlier answer is the copy's own text, so a sender header in it is marked (`store.defused`).
        exchange = f"{name} asked:\n{record['question']}\n\nYou answered:\n{store.defused(record['answer'])}"
        used += len(exchange)
        if used > EARLIER_CHARS:
            break
        earlier.append(exchange)
    lines = [
        f"Side chat from {name} via Cockpit.",
        "",
        (
            f"You are a copy of this session, made just now for a side chat with {name}. The session itself keeps"
            " working. It will not see this exchange, and this copy ends when you answer."
        ),
        (
            "Answer briefly and plainly, from what you know and from reading files in your working folder. Change"
            " nothing: edits, commands, messages and Cockpit updates are refused. When acting on the answer needs"
            f" the session itself, say what {name} should send it."
        ),
    ]
    if earlier:
        lines += ["", "Earlier in this side chat (oldest first):", "", "\n\n---\n\n".join(reversed(earlier))]
    lines += ["", f"{name}'s question:", chat["question"]]
    return "\n".join(lines)


def ask_copy(session: Session, text: str) -> tuple[str, dict[str, Any]]:
    """The answer of a read-only copy of `session` to `text`, and the copy's own token use."""
    args = [
        "claude", "-p", "--resume", session.session_id, "--fork-session", "--no-session-persistence",
        "--setting-sources", "", "--strict-mcp-config", "--permission-mode", "dontAsk",
        "--disallowedTools", ",".join(f"Read({path})" for path in denied_reads(config.HOME)),
        "--output-format", "json",
    ]
    model = sessions.last_model(session.session_id)
    if model:
        args += ["--model", model]
    account = config.account(session.account)
    if accounts.signed_out(account, datetime.now(UTC)):
        raise SideChatError(
            f"The session runs on the {account.name} Claude account, which is signed out. Sign it in again first."
        )
    # The copy runs in its own scope, which outlives a Cockpit restart; `timeout` ends it there too.
    limit = ["timeout", "--kill-after=30", str(TIMEOUT_SECONDS + 30)]
    try:
        done = subprocess.run(
            sessions.claude_command(account, [*limit, *args]), input=text, capture_output=True, text=True,
            timeout=TIMEOUT_SECONDS, cwd=session.cwd, check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise SideChatError(f"the copy gave no answer within {TIMEOUT_SECONDS // 60} minutes") from exc
    except OSError as exc:
        raise SideChatError(f"the copy could not start in {session.cwd}: {exc}") from exc
    try:
        result = json.loads(done.stdout)
    except ValueError as exc:
        raise SideChatError(
            f"claude exited with {done.returncode} and printed no answer: {(done.stderr or done.stdout).strip()[-400:]}"
        ) from exc
    answer = result.get("result")
    if result.get("is_error") or not isinstance(answer, str) or not answer.strip():
        raise SideChatError(f"the copy gave no answer: {str(answer or result.get('subtype'))[-400:]}")
    # `total_cost_usd` and `modelUsage` count the whole session the copy started from; `usage` is the copy's own.
    usage = result.get("usage") if isinstance(result.get("usage"), dict) else {}
    log.info("side chat with %s answered in %.0f s", session.session_id, result.get("duration_ms", 0) / 1000)
    return answer.strip(), usage


def answer(db_path: Path, side_chat_id: int, session: Session, ask_with: Ask) -> None:
    """Put the side chat's question to a copy of `session` and store its answer, or why there is none."""
    conn = db.connect(db_path)
    try:
        chat = get(conn, side_chat_id)
        try:
            text, usage = ask_with(session, prompt(conn, chat))
        except SideChatError as exc:
            log.error("side chat %s with %s failed: %s", side_chat_id, session.session_id, exc)
            _finish(conn, side_chat_id, "failed", None, str(exc), {})
            return
        except Exception as exc:  # a fault in Cockpit's own part: the page says so rather than wait for ever
            log.exception("side chat %s failed", side_chat_id)
            _finish(conn, side_chat_id, "failed", None, f"Cockpit failed while asking the copy: {exc}", {})
            return
        _finish(conn, side_chat_id, "answered", text, None, usage)
    finally:
        conn.close()


def _finish(
    conn: sqlite3.Connection, side_chat_id: int, state: str, text: str | None, error: str | None, usage: dict[str, Any]
) -> None:
    conn.execute(
        "UPDATE side_chats SET state = ?, answer = ?, error = ?, usage = ?, answered_at = ? WHERE id = ?",
        (state, text, error, json.dumps(usage), datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"), side_chat_id),
    )


def mark_interrupted(conn: sqlite3.Connection) -> int:
    """At start: a question whose copy was still answering lost its answer with the restart."""
    return conn.execute(
        "UPDATE side_chats SET state = 'failed', error = 'Cockpit restarted while the copy was answering; ask again.',"
        " answered_at = ? WHERE state = 'asking'",
        (db.now_iso(),),
    ).rowcount


def send_on(
    conn: sqlite3.Connection, side_chat_id: int, actor: str, checkouts_dir: Path
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Send the side chat's question to the session itself, as a normal message from the user; once (a message
    that did not arrive goes again with its own Retry)."""
    with db.transaction(conn):
        chat = get(conn, side_chat_id)
        if chat["sent_message_id"] is not None:
            raise store.Conflict("this question was already sent to the session")
        message = store.create_message(
            conn, actor, chat["question"], {"item_id": chat["item_id"], "session_id": chat["session_id"]}, checkouts_dir
        )
        conn.execute("UPDATE side_chats SET sent_message_id = ? WHERE id = ?", (message["id"], side_chat_id))
    return get(conn, side_chat_id), message
