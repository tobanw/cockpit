"""Deliver a message from Desk to a Claude Code session.

A live session (its process runs) gets the text over its messaging socket: an
idle session starts a turn, a busy one reads it between tool calls. A stopped
session is resumed in the background with the text as its prompt. A new
session is started in the background in the chosen checkout.

Once a socket write has started, a failure is recorded and never followed by a
resume: the text may already have arrived, and resuming a live session would
start a copy. Desk cannot stop another process from starting the same session
between its lookup and the resume; deliveries Desk itself makes to one session
are serialized by a per-session lock and look the session up again inside it.
"""

from __future__ import annotations

import json
import logging
import re
import socket
import subprocess
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from desk import db
from desk.sessions import Session

log = logging.getLogger(__name__)

SOCKET_TIMEOUT_SECONDS = 5
COMMAND_TIMEOUT_SECONDS = 60
# After a resume the session's process shows up in the listing within seconds;
# the lock is held until then so a quick second message is written to the
# socket instead of resuming again (which would start a copy).
RESUME_SETTLE_SECONDS = 30
RESUME_POLL_SECONDS = 1.0
_ANSI = re.compile(r"\x1b\[[0-9;]*m")
_BACKGROUNDED = re.compile(r"backgrounded · (\S+)")

Runner = Callable[[list[str], Path], subprocess.CompletedProcess[str]]
Lookup = Callable[[str], Session | None]
ShortIdLookup = Callable[[str], str | None]


class DeliveryError(Exception):
    """The message did not reach the session; the text says why."""


def run_command(args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(args, cwd=cwd, capture_output=True, text=True, timeout=COMMAND_TIMEOUT_SECONDS)


def prefixed(author: str, text: str) -> str:
    # Agent names are [a-z0-9-], so no agent can produce Fela's prefix.
    sender = "Fela" if author == "fela" else f"agent {author.removeprefix('agent:')}"
    return f"Message from {sender} via Desk:\n\n{text}"


def write_to_socket(path: Path, text: str) -> None:
    line = json.dumps({"type": "user", "message": {"role": "user", "content": text}}) + "\n"
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(SOCKET_TIMEOUT_SECONDS)
        connection.connect(str(path))
        connection.sendall(line.encode())


def _checked(result: subprocess.CompletedProcess[str], what: str) -> str:
    output = _ANSI.sub("", (result.stdout or "") + (result.stderr or ""))
    if result.returncode != 0:
        raise DeliveryError(f"{what} exited {result.returncode}: {output.strip()[-500:]}")
    return output


@dataclass(frozen=True)
class Sent:
    via: str  # socket | resume | new
    session_id: str | None  # for a new session: its UUID once known
    detail: str


@dataclass
class Deliverer:
    db_path: Path
    sockets_dir: Path
    run: Runner
    lookup: Lookup
    short_id_to_uuid: ShortIdLookup

    def __post_init__(self) -> None:
        self._locks: dict[str, threading.Lock] = {}
        self._locks_guard = threading.Lock()

    def _lock(self, key: str) -> threading.Lock:
        with self._locks_guard:
            return self._locks.setdefault(key, threading.Lock())

    def send(self, message_id: int) -> None:
        """Deliver one queued message and record the outcome; safe to run in a thread."""
        conn = db.connect(self.db_path)
        try:
            message = db.row(conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone())
            if message is None:
                raise LookupError(f"message {message_id} does not exist")
            key = message["session_id"] or f"new:{message['new_cwd']}"
            with self._lock(key):
                conn.execute("UPDATE messages SET state = 'sending' WHERE id = ?", (message_id,))
                try:
                    sent = self._deliver(message)
                except (DeliveryError, OSError, subprocess.SubprocessError) as exc:
                    log.error("message %s failed: %s", message_id, exc)
                    conn.execute(
                        "UPDATE messages SET state = 'failed', detail = ? WHERE id = ?", (str(exc), message_id)
                    )
                    return
                with db.transaction(conn):
                    conn.execute(
                        "UPDATE messages SET state = 'sent', via = ?, detail = ?, sent_at = ?,"
                        " session_id = COALESCE(session_id, ?) WHERE id = ?",
                        (sent.via, sent.detail, db.now_iso(), sent.session_id, message_id),
                    )
                    if message["item_id"] is not None:
                        _after_send(conn, message, sent.session_id if sent.via == "new" else None)
        finally:
            conn.close()

    def _deliver(self, message: dict) -> Sent:
        text = prefixed(message["author"], message["text"])
        if message["session_id"] is None:
            return self._start_new(Path(message["new_cwd"]), message["new_name"], text)
        session = self.lookup(message["session_id"])
        if session is None:
            raise DeliveryError(f"No Claude session {message['session_id']} on this machine")
        if session.pid is not None:
            write_to_socket(self.sockets_dir / f"{session.pid}.sock", text)
            return Sent("socket", session.session_id, f"written to the live session (pid {session.pid})")
        if not session.cwd or not Path(session.cwd).is_dir():
            raise DeliveryError(f"The session's directory {session.cwd!r} no longer exists, so it cannot be resumed")
        result = self.run(["claude", "--bg", "--resume", session.session_id, text], Path(session.cwd))
        output = _checked(result, "claude --bg --resume")
        if "copy" in output.lower():
            raise DeliveryError(
                "The session was already running, so Claude started a copy with this message. "
                f"Check both sessions before retrying. Claude said: {output.strip()[-300:]}"
            )
        if not self._wait_for_process(session.session_id):
            return Sent(
                "resume",
                session.session_id,
                f"resumed in the background; its process did not show within {RESUME_SETTLE_SECONDS} s",
            )
        return Sent("resume", session.session_id, "resumed the stopped session in the background")

    def _wait_for_process(self, session_id: str) -> bool:
        deadline = time.monotonic() + RESUME_SETTLE_SECONDS
        while time.monotonic() < deadline:
            session = self.lookup(session_id)
            if session is not None and session.pid is not None:
                return True
            time.sleep(RESUME_POLL_SECONDS)
        return False

    def _start_new(self, cwd: Path, name: str, text: str) -> Sent:
        output = _checked(self.run(["claude", "--bg", "--name", name, text], cwd), "claude --bg")
        match = _BACKGROUNDED.search(output)
        if match is None:
            raise DeliveryError(f"claude --bg started, but its output named no session: {output.strip()[-300:]}")
        short_id = match.group(1)
        uuid = self.short_id_to_uuid(short_id)
        return Sent("new", uuid, f"started background session {short_id} in {cwd}")


def _after_send(conn, message: dict, new_session_id: str | None) -> None:
    """Fela writing about an item means he worked on it; a new session joins the item first in line."""
    item = db.row(conn.execute("SELECT sessions FROM items WHERE id = ?", (message["item_id"],)).fetchone())
    if item is None:
        return
    now = db.now_iso()
    if message["author"] == "fela":
        conn.execute("UPDATE items SET touched_at = ? WHERE id = ?", (now, message["item_id"]))
    if new_session_id and new_session_id not in item["sessions"]:
        conn.execute(
            "UPDATE items SET sessions = ?, updated_at = ?, updated_by = ? WHERE id = ?",
            (json.dumps([new_session_id, *item["sessions"]]), now, message["author"], message["item_id"]),
        )


def mark_interrupted(conn) -> int:
    """At start: messages left mid-delivery by a restart are failed, never resent blindly."""
    cursor = conn.execute(
        "UPDATE messages SET state = 'failed', detail = CASE state"
        " WHEN 'sending' THEN 'Delivery uncertain: Desk restarted while sending. Check the session before retrying.'"
        " ELSE 'Desk restarted before sending this message.' END"
        " WHERE state IN ('queued', 'sending')"
    )
    return cursor.rowcount
