"""Commands the user runs from a step with one press (SPEC NEXT-18).

A step can carry a command that only the user may run, such as a production write.
Run starts it on the devbox as the user's user, in the step's folder, through a
login shell, and hands the step to its session with a message that says so.
When the command ends, its session gets the exit code and the output.
"""

from __future__ import annotations

import logging
import os
import re
import signal
import sqlite3
import subprocess
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from cockpit import db, patterns, rank, store
from cockpit.config import user_name

log = logging.getLogger(__name__)

# A login shell, so the command finds the same tools as in the user's terminal.
SHELL = ("bash", "-lc")
TIMEOUT_MINUTES = 30
# After the timeout the command gets SIGTERM, then SIGKILL this much later.
KILL_GRACE_SECONDS = 10
# The output kept and sent to the session: its end, where errors and results are.
OUTPUT_CHARS = 20_000
BACKTICKS = re.compile(r"`+")
RESTARTED = "Cockpit restarted while the command ran, which stopped it; nothing says how far it got."


def _defused(output: str) -> str:
    """Output lines that look like Cockpit's sender header, marked so they cannot pass for one."""
    return store.FORGED_HEADER.sub(lambda match: "[output] " + match.group(), output)


def _fenced(text: str) -> str:
    """A code block whose fence is longer than any run of backticks inside it."""
    longest = max((len(match.group()) for match in BACKTICKS.finditer(text)), default=0)
    fence = "`" * max(3, longest + 1)
    return f"{fence}\n{text}\n{fence}"


def start(
    conn: sqlite3.Connection, step_id: int, seen: str, checkouts_dir: Path
) -> tuple[dict[str, Any], dict[str, Any]]:
    """The user pressed Run: record the run and hand the step to its session with a message saying it runs.

    `seen` is the command as the user's page showed it; when the step's command
    changed since, the press is refused, so the user runs only what they read.
    Returns the run and the message; the caller then starts `execute`.
    """
    with db.transaction(conn):
        step = store.get_step(conn, step_id)
        store.check_open_for_hand_off(step)
        command = step["command"]
        if command is None:
            raise store.Conflict(f"step {step_id} has no command to run")
        if command["run"] != seen:
            raise store.Conflict(f"step {step_id}'s command changed since your page showed it; read it again")
        session_id = store.target_session(conn, step["item_id"], step_id)
        if session_id is None:
            raise store.Conflict(f"step {step_id} has no session to send the output to")
        if not Path(command["cwd"]).is_dir():
            raise store.Invalid(f"{command['cwd']} is not a folder on the devbox")
        text = (
            f"{user_name()} pressed Run on step {step_id}. Cockpit is running this command as {user_name()}, in"
            f" `{command['cwd']}`, and"
            f" sends you its exit code and output when it ends; it stops the command after {TIMEOUT_MINUTES} minutes."
            " Wait for that message before you act on the result.\n\n" + _fenced(command["run"])
        )
        message = store.hand_off(conn, step_id, "cockpit", text, {"session_id": session_id}, checkouts_dir, "ran")
        run_id = conn.execute(
            "INSERT INTO command_runs (step_id, session_id, command_text, cwd, started_at) VALUES (?, ?, ?, ?, ?)",
            (step_id, session_id, command["run"], command["cwd"], db.now_iso()),
        ).lastrowid
    return store.get_run(conn, run_id), message  # ty: ignore[invalid-argument-type]


def execute(
    db_path: Path, checkouts_dir: Path, run_id: int, start_message_id: int, deliver: Callable[[int], None]
) -> None:
    """Run the command, deliver the start message meanwhile, then record the result and deliver it.

    The command starts first, so it runs at once; the result message always
    reaches the session after the start message.
    """
    conn = db.connect(db_path)
    try:
        run = store.get_run(conn, run_id)
        exit_code: int | None = None
        note = ""
        output = ""
        try:
            began = time.monotonic()
            process = subprocess.Popen(
                [*SHELL, run["command_text"]],
                cwd=run["cwd"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                errors="replace",
                start_new_session=True,
            )
            deliver(start_message_id)
            try:
                output, _ = process.communicate(timeout=max(0.0, TIMEOUT_MINUTES * 60 - (time.monotonic() - began)))
                exit_code = process.returncode
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    output, _ = process.communicate(timeout=KILL_GRACE_SECONDS)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    output, _ = process.communicate()
                note = f"Cockpit stopped it after {TIMEOUT_MINUTES} minutes."
        except Exception as exc:
            log.exception("command run %s failed", run_id)
            note = f"Cockpit could not run it: {exc}"
            deliver(start_message_id)
        message = finish(conn, checkouts_dir, run_id, exit_code, output, note)
    finally:
        conn.close()
    deliver(message["id"])


def finish(
    conn: sqlite3.Connection, checkouts_dir: Path, run_id: int, exit_code: int | None, output: str, note: str
) -> dict[str, Any]:
    """Record how a run ended and queue the message that tells its session; returns the message.

    `exit_code` is None when the command did not end by itself; `note` then says
    why, and the stored output ends with it.
    """
    output = _defused(output.rstrip())
    if len(output) > OUTPUT_CHARS:
        output = f"[the first {len(output) - OUTPUT_CHARS:,} characters are cut]\n" + output[-OUTPUT_CHARS:]
    with db.transaction(conn):
        run = store.get_run(conn, run_id)
        now = db.now_iso()
        seconds = round((rank.parse_time(now) - rank.parse_time(run["started_at"])).total_seconds())  # ty: ignore[unsupported-operator]
        ended = f"ended with exit code {exit_code} after {seconds} s" if exit_code is not None else f"did not finish: {note.rstrip('.')}"
        shown = f"Its output (stdout and stderr together):\n\n{_fenced(output)}" if output else "It printed nothing."
        text = (
            f"The command {user_name()} ran from step {run['step_id']} {ended}.\n\n{_fenced(run['command_text'])}"
            f"\n\n{shown}"
        )
        message = store.create_message(
            conn, "cockpit", text, {"session_id": run["session_id"], "step_id": run["step_id"]}, checkouts_dir
        )
        conn.execute(
            "UPDATE command_runs SET finished_at = ?, exit_code = ?, output = ?, result_message_id = ? WHERE id = ?",
            (now, exit_code, "\n\n".join(part for part in (output, note) if part), message["id"], run_id),
        )
        patterns.record_step(conn, "command_finished", "cockpit", store.get_step(conn, run["step_id"]))
    return message


def interrupted(conn: sqlite3.Connection, checkouts_dir: Path) -> list[int]:
    """At startup: end the runs a restart cut off and tell their sessions; returns the messages to deliver."""
    unfinished = [record["id"] for record in conn.execute("SELECT id FROM command_runs WHERE finished_at IS NULL")]
    return [finish(conn, checkouts_dir, run_id, None, "", RESTARTED)["id"] for run_id in unfinished]
