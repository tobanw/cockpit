"""The emergency session (SPEC SESSION-21): one Claude session the user can talk to from a minimal page of its own,
for when the rest of Cockpit's page breaks.

The page (static/emergency.html and .js) loads none of the main page's scripts, and this module reads neither the
database nor the session list: its state is one JSON file (STATE_PATH) holding the session's id and its turns.
Each message the user sends is one `claude -p` turn on the account the user picked for it, `--session-id` for the
first and `--resume` after, so the conversation goes on across turns and accounts (both share the transcripts),
and no process waits between them for Cockpit to stop or archive. The turn runs in a systemd scope of its own,
which outlives a Cockpit restart, reads the user's message from a file and writes Claude's stream of events to
another file the page reads. A turn runs until Claude ends it or the user presses Stop.

The user cannot answer a permission dialog from this page, so COCKPIT_EMERGENCY makes the PermissionRequest hook
leave every dialog to the turn at once, instead of waiting for an answer on the main page (cli.permission_ask);
in a `claude -p` turn a call that would ask is refused, and the page shows that refusal.
"""

from __future__ import annotations

import json
import logging
import os
import signal
import subprocess
import sys
import threading
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from cockpit import accounts, config

log = logging.getLogger(__name__)

STATE_PATH = config.DATA_DIR / "emergency.json"
OUTPUT_DIR = config.DATA_DIR / "emergency"
SCOPE = ["systemd-run", "--user", "--scope", "--collect", "--quiet", "--"]
# The page shows this many of the latest turns.
SHOWN_TURNS = 30
# A call's input as the page shows it, and the end of a failed turn's output.
CALL_CHARS = 300
OUTPUT_TAIL_CHARS = 2000

# What each turn in the state file holds.
TURN_KEYS = {"at", "account", "text", "pid", "started", "output"}

# Held by every read of the state file as well as every write, since a read moves a damaged file aside.
_lock = threading.Lock()


class Busy(Exception):
    """A turn is still running."""


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _read_state() -> dict[str, Any]:
    """The session and its turns. A file that cannot be read as one is moved aside for a look later, and the page
    starts a new session rather than stop working."""
    try:
        state = json.loads(STATE_PATH.read_text())
    except FileNotFoundError:
        return {"session_id": None, "turns": []}
    except ValueError:
        state = None
    turns = state.get("turns") if isinstance(state, dict) else None
    if isinstance(turns, list) and all(isinstance(turn, dict) and TURN_KEYS <= turn.keys() for turn in turns):
        return state
    aside = STATE_PATH.with_name(f"emergency.broken-{datetime.now(UTC):%Y%m%dT%H%M%S}.json")
    STATE_PATH.replace(aside)
    log.error("emergency session: %s could not be read; moved it to %s and started a new session", STATE_PATH, aside)
    return {"session_id": None, "turns": []}


def _write_state(state: dict[str, Any]) -> None:
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    temporary = STATE_PATH.with_suffix(".tmp")
    temporary.write_text(json.dumps(state, indent=1))
    temporary.replace(STATE_PATH)


def _system_prompt() -> str:
    return (
        f"{config.user_name()} writes to you from Cockpit's emergency page, which they use when the main Cockpit"
        " page is broken or unreachable. They read only your text replies there, and cannot answer permission"
        " dialogs from it: a call that would ask is refused. Keep replies short and plain."
    )


def _started(pid: int) -> str | None:
    """When the process `pid` started, so a pid used again later is told apart; None once it has ended (a zombie
    included). Linux reads it from /proc, in clock ticks since boot; macOS asks `ps`, to the second."""
    if sys.platform != "linux":
        found = subprocess.run(
            ["ps", "-o", "stat=,lstart=", "-p", str(pid)], capture_output=True, text=True, check=False
        )
        state, _, start = found.stdout.strip().partition(" ")
        return None if found.returncode or not start or state.startswith("Z") else start.strip()
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
    except (FileNotFoundError, IndexError):
        return None
    # The fields after the command's name start at the third: state, then the start time as the 22nd.
    return None if fields[0] == "Z" else fields[19]


def _alive(turn: dict[str, Any]) -> bool:
    return turn["started"] is not None and _started(turn["pid"]) == turn["started"]


def _events(path: Path) -> tuple[list[dict[str, Any]], bool]:
    """What the turn's output shows the user, in order, and whether it holds Claude's final result."""
    try:
        lines = path.read_text(errors="replace").splitlines()
    except FileNotFoundError:
        return [], False
    shown: list[dict[str, Any]] = []
    other: list[str] = []
    finished = False
    for line in lines:
        try:
            event = json.loads(line)
        except ValueError:
            other.append(line)
            continue
        if not isinstance(event, dict):
            continue
        message = event.get("message") if isinstance(event.get("message"), dict) else {}
        blocks = message.get("content") if isinstance(message.get("content"), list) else []
        if event.get("type") == "assistant":
            for block in blocks:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text" and str(block.get("text", "")).strip():
                    shown.append({"kind": "says", "text": block["text"]})
                elif block.get("type") == "tool_use":
                    shown.append({"kind": "call", "text": f"{block.get('name')}: {_call_words(block.get('input'))}"})
        elif event.get("type") == "user":
            for block in blocks:
                if isinstance(block, dict) and block.get("type") == "tool_result" and block.get("is_error"):
                    shown.append({"kind": "refused", "text": _result_words(block.get("content"))})
        elif event.get("type") == "result":
            finished = True
            if event.get("is_error"):
                shown.append({"kind": "error", "text": str(event.get("result") or event.get("subtype"))})
    if other and not finished:
        shown.append({"kind": "output", "text": "\n".join(other)[-OUTPUT_TAIL_CHARS:]})
    return shown, finished


def _call_words(tool_input: Any) -> str:
    if isinstance(tool_input, dict):
        for key in ("command", "file_path", "pattern", "url", "description", "prompt"):
            if isinstance(tool_input.get(key), str):
                return tool_input[key][:CALL_CHARS]
    return json.dumps(tool_input, ensure_ascii=False)[:CALL_CHARS]


def _result_words(content: Any) -> str:
    if isinstance(content, list):
        content = "\n".join(str(part.get("text", "")) for part in content if isinstance(part, dict))
    return str(content)[:CALL_CHARS]


def view() -> dict[str, Any]:
    """The accounts to pick from, the session, and its latest turns as the page shows them."""
    with _lock:
        state = _read_state()
    turns = []
    for turn in state["turns"][-SHOWN_TURNS:]:
        events, finished = _events(Path(turn["output"]))
        running = not finished and _alive(turn)
        if not finished and not running:
            events.append({"kind": "error", "text": "The turn ended before Claude finished."})
        turns.append({
            "at": turn["at"], "account": turn["account"], "text": turn["text"], "running": running, "events": events,
        })
    return {
        "session_id": state["session_id"],
        "cwd": state.get("cwd"),
        "accounts": [{"name": each.name, "signed_in": accounts.signed_in(each)} for each in config.ACCOUNTS],
        "turns": turns,
    }


def summary() -> dict[str, Any] | None:
    """The session as the main page's list shows it: the user's last message, when and on which account it went,
    and whether Claude is still answering it; None before the first message."""
    with _lock:
        state = _read_state()
    if not state["turns"]:
        return None
    last = state["turns"][-1]
    return {"text": last["text"], "at": last["at"], "account": last["account"], "running": _running(state) is not None}


def _running(state: dict[str, Any]) -> dict[str, Any] | None:
    if not state["turns"]:
        return None
    last = state["turns"][-1]
    # The process first: an ended turn's output, however long, is not read again on every poll.
    return last if _alive(last) and not _events(Path(last["output"]))[1] else None


def _transcript_exists(session_id: str) -> bool:
    # Each account's own folder, should the folders stop sharing transcripts: `--resume` then fails loudly on an
    # account that cannot see it, where `--session-id` would quietly start a second conversation under the same id.
    return any(any((each.folder / "projects").glob(f"*/{session_id}.jsonl")) for each in config.ACCOUNTS)


def send(text: str, account_name: str, cwd: Path) -> None:
    """Start a turn with the user's `text` on `account_name`, in the session's folder (`cwd` for a new session)."""
    account = config.account(account_name)
    with _lock:
        state = _read_state()
        if _running(state):
            raise Busy("Claude is still answering; wait for it or stop it first")
        session_id = state["session_id"] or str(uuid.uuid4())
        folder = Path(state.get("cwd") or cwd)
        start = ["--resume", session_id] if _transcript_exists(session_id) else ["--session-id", session_id]
        OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        output = OUTPUT_DIR / f"{session_id}-{len(state['turns']) + 1}.jsonl"
        prompt = output.with_suffix(".prompt")
        # From a file rather than a pipe, so a turn that is slow to read its message cannot hold up the call.
        prompt.write_text(text)
        args = [
            *(SCOPE if sys.platform == "linux" else []),
            *accounts.claude_env(account), "COCKPIT_EMERGENCY=1",
            "claude", "-p", *start, "--model", config.MAIN_MODEL, "--append-system-prompt", _system_prompt(),
            "--output-format", "stream-json", "--verbose",
        ]
        with prompt.open() as message, output.open("w") as out:
            process = subprocess.Popen(
                args, cwd=folder, stdin=message, stdout=out, stderr=subprocess.STDOUT, start_new_session=True,
            )
        threading.Thread(target=process.wait, daemon=True).start()
        state.update(session_id=session_id, cwd=str(folder))
        state["turns"].append(
            {"at": _now(), "account": account.name, "text": text, "pid": process.pid, "started": _started(process.pid),
             "output": str(output)}
        )
        try:
            _write_state(state)
        except OSError:
            # A turn the page cannot see could be neither watched nor stopped from it.
            os.killpg(process.pid, signal.SIGTERM)
            raise
        log.info("emergency session %s: turn %d started on %s", session_id, len(state["turns"]), account.name)


def stop() -> bool:
    """End the running turn; False when none runs."""
    with _lock:
        running = _running(_read_state())
        if running is None:
            return False
        os.killpg(running["pid"], signal.SIGTERM)
        log.info("emergency session: stopped the turn of %s", running["at"])
        return True


def start_over() -> None:
    """Forget the session, so the next message starts a new one; its transcript stays on disk."""
    with _lock:
        state = _read_state()
        if _running(state):
            raise Busy("Claude is still answering; stop it before starting over")
        _write_state({"session_id": None, "turns": []})
        log.info("emergency session: started over after %s", state["session_id"])
