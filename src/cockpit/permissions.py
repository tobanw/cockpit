"""Fela's Claude Code permissions on Cockpit: the rules (SPEC PERM-2) and the tool calls
Fela's hooks report (SPEC PERM-1).

Claude Code reads two allow lists from ~/.claude/settings.json and reloads the file in
running sessions when it changes:

- `permissions.allow`: patterns on tool calls, such as `Bash(gh pr view *)`. A call that
  matches runs without asking; in auto mode it skips the auto-mode check.
- `autoMode.allow`: plain sentences the auto-mode check weighs when it judges an action.
  The entry `$defaults` stands for Claude Code's built-in sentences; a list without it
  replaces them.

Only Fela changes them, on the page. The auto-mode check stops agents from loosening
their own rules, and the server holds to the same.

Two hooks report tool calls. `PermissionDenied` runs `cockpit permission report` when auto
mode blocks a call; Fela can add a rule for it, and Cockpit tells the session to retry.
`PermissionRequest` runs `cockpit permission ask` while a session shows a permission
dialog; the hook waits for Fela's answer here, and whichever of the dialog and Cockpit
answers first wins.
"""

from __future__ import annotations

import json
import os
import re
import shlex
import sqlite3
import tempfile
import threading
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit

from cockpit import db, patterns, store

ListName = Literal["allow", "auto"]
RequestKind = Literal["denied", "asked"]
LIST_WORDS = {"allow": "tool rules", "auto": "auto-mode sentences"}
DEFAULTS = "$defaults"
RULE = re.compile(r"[A-Za-z][\w.-]*(\(.+\))?")
RULE_MAX = 500
SENTENCE_MIN = 10
SENTENCE_MAX = 500
# Rules that let a shell run any command at all. Auto mode drops them anyway; in the
# other modes they would turn every check off.
ANY_COMMAND = frozenset({"Bash", "Bash(*)", "Bash(:*)", "Bash(* *)"})

_write_lock = threading.Lock()


def _read(path: Path) -> dict[str, Any]:
    try:
        text = path.read_text()
    except FileNotFoundError:
        return {}
    settings = json.loads(text)
    if not isinstance(settings, dict):
        raise store.Invalid(f"{path} does not hold a JSON object")
    return settings


def _write(path: Path, settings: dict[str, Any]) -> None:
    """Replace the file in one step, so Claude Code never reads half of it."""
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
    handle, temp = tempfile.mkstemp(dir=path.parent, prefix=".settings-", suffix=".json")
    try:
        with os.fdopen(handle, "w") as file:
            json.dump(settings, file, indent=2, ensure_ascii=False)
            file.write("\n")
        os.chmod(temp, mode)
        os.replace(temp, path)
    except BaseException:
        Path(temp).unlink(missing_ok=True)
        raise


def rules(path: Path) -> dict[str, Any]:
    settings = _read(path)
    auto = settings.get("autoMode", {}).get("allow")
    return {
        "path": str(path),
        "mode": settings.get("permissions", {}).get("defaultMode", "default"),
        "allow": list(settings.get("permissions", {}).get("allow", [])),
        # No list means only the built-in sentences apply.
        "auto": [entry for entry in auto if entry != DEFAULTS] if auto is not None else [],
        "auto_keeps_defaults": auto is None or DEFAULTS in auto,
    }


def check_rule(list_name: ListName, rule: str) -> str:
    """The rule as it is stored, or Invalid with what is wrong."""
    rule = rule.strip()
    if list_name == "allow":
        if len(rule) > RULE_MAX or not RULE.fullmatch(rule):
            raise store.Invalid("a rule is a tool name with an optional pattern, such as Bash(gh pr view *) or WebFetch(domain:github.com)")
        if rule in ANY_COMMAND:
            raise store.Invalid(f"{rule} allows any command; name the command, such as Bash(npm test *)")
        return rule
    if "\n" in rule or not SENTENCE_MIN <= len(rule) <= SENTENCE_MAX:
        raise store.Invalid(f"an auto-mode sentence is one line of {SENTENCE_MIN} to {SENTENCE_MAX} characters")
    if rule == DEFAULTS:
        raise store.Invalid("$defaults is not a sentence")
    return rule


def add(path: Path, list_name: ListName, rule: str) -> tuple[str, bool]:
    """Add a rule; returns it as stored and whether it was new."""
    rule = check_rule(list_name, rule)
    with _write_lock:
        settings = _read(path)
        if list_name == "allow":
            entries = settings.setdefault("permissions", {}).setdefault("allow", [])
        else:
            # A first sentence keeps the built-in ones next to it.
            entries = settings.setdefault("autoMode", {}).setdefault("allow", [DEFAULTS])
        if rule in entries:
            return rule, False
        entries.append(rule)
        _write(path, settings)
    return rule, True


def remove(path: Path, list_name: ListName, rule: str) -> None:
    with _write_lock:
        settings = _read(path)
        section = "permissions" if list_name == "allow" else "autoMode"
        entries = settings.get(section, {}).get("allow", [])
        if rule == DEFAULTS or rule not in entries:
            raise store.NotFound(f"no such rule in {section}.allow: {rule}")
        entries.remove(rule)
        _write(path, settings)


# Tool calls the hooks report (SPEC PERM-1)

# A waiting hook gives up after this long and leaves the dialog to the session.
# The hook's own timeout in settings.json is longer, so the hook ends first and
# says so; Cockpit stops showing an asked request a minute after the hook would
# have given up, in case the hook died.
ASK_WAIT_SECONDS = 1500
ASKED_SHOWN_SECONDS = ASK_WAIT_SECONDS + 60
DENIED_SHOWN_HOURS = 24
TOOL_INPUT_MAX = 20_000
SUMMARY_MAX = 2_000
# Read rules cover the search tools, which take a directory; Edit rules cover every
# tool that writes files.
DIRECTORY_TOOLS = frozenset({"Glob", "Grep", "LS"})
EDIT_TOOLS = frozenset({"Edit", "Write", "MultiEdit", "NotebookEdit"})
SHELL_SPLIT = re.compile(r"&&|\|\||;|\||\n")
SUBCOMMAND = re.compile(r"[a-z][\w:.-]*")
ENV_ASSIGNMENT = re.compile(r"[A-Za-z_]\w*=.*")
# Words that set up the shell before the command that matters, and programs that only start another one.
SHELL_SETUP = frozenset({"cd", "export", "source", ".", "set", "unset"})
WRAPPERS = frozenset({"bash", "sh", "zsh", "env", "sudo", "timeout", "nohup", "time", "xargs", "exec"})
PRODUCTION = re.compile(r"\bprod\b|-prod\b|\bproduction\b", re.IGNORECASE)
JOB_FOLDERS = "session job folders (~/.claude/jobs)"


def _iso(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def call_summary(tool_name: str, tool_input: dict[str, Any]) -> str:
    """The call in the words Fela reads it: the command, or the tool and its target."""
    if tool_name == "Bash":
        text = str(tool_input.get("command", ""))
    else:
        target = next(
            (tool_input[key] for key in ("file_path", "notebook_path", "path", "url", "query", "pattern") if key in tool_input),
            None,
        )
        text = f"{tool_name} {target}" if target is not None else f"{tool_name} {json.dumps(tool_input, ensure_ascii=False)}"
    return text if len(text) <= SUMMARY_MAX else text[:SUMMARY_MAX] + f"… ({len(text)} characters)"


def _path_rule(tool: str, directory: Path, home: Path) -> str:
    """A rule for everything under `directory`: ~/ under home, // for any other absolute path."""
    if directory.is_relative_to(home):
        shown = "~/" + str(directory.relative_to(home)) if directory != home else "~"
    else:
        shown = "/" + str(directory)
    return f"{tool}({shown.rstrip('/')}/**)"


def suggest_rule(tool_name: str, tool_input: dict[str, Any], cwd: str, home: Path) -> str:
    """A narrow tool rule that would let this call run, or "" when there is none to offer.

    Fela sees the whole call next to it and edits the rule before adding it.
    """
    if tool_name == "Bash":
        parts = [part.strip() for part in SHELL_SPLIT.split(str(tool_input.get("command", "")))]
        first = next((part for part in parts if part and not part.startswith("cd ")), "")
        try:
            words = shlex.split(first)
        except ValueError:
            words = first.split()
        while words and ENV_ASSIGNMENT.fullmatch(words[0]):
            words.pop(0)
        if not words:
            return ""
        if len(words) > 1 and SUBCOMMAND.fullmatch(words[1]):
            return f"Bash({words[0]} {words[1]} *)"
        return f"Bash({words[0]} *)"
    if tool_name == "WebFetch":
        host = urlsplit(str(tool_input.get("url", ""))).hostname
        return f"WebFetch(domain:{host})" if host else "WebFetch"
    if tool_name in DIRECTORY_TOOLS:
        return _path_rule("Read", Path(str(tool_input.get("path") or cwd)), home)
    path = next((tool_input[key] for key in ("file_path", "notebook_path") if key in tool_input), None)
    if path is None:
        return tool_name
    if tool_name == "Read":
        return _path_rule("Read", Path(str(path)).parent, home)
    if tool_name in EDIT_TOOLS:
        return _path_rule("Edit", Path(str(path)).parent, home)
    return tool_name


def call_description(tool_input: dict[str, Any]) -> str | None:
    """What the call is for, in the session's own words: Claude Code's Bash tool takes a description (SPEC PERM-3)."""
    description = tool_input.get("description")
    return description.strip() if isinstance(description, str) and description.strip() else None


def _program(command: str) -> str | None:
    """The program the command is about, as `git push` or `pytest`, or None when a wrapper hides it."""
    for part in SHELL_SPLIT.split(command):
        try:
            words = shlex.split(part)
        except ValueError:
            words = part.split()
        while words and ENV_ASSIGNMENT.fullmatch(words[0]):
            words.pop(0)
        if not words or words[0] in SHELL_SETUP:
            continue
        if words[0] in WRAPPERS:
            return None
        name = Path(words[0]).name
        return f"{name} {words[1]}" if len(words) > 1 and SUBCOMMAND.fullmatch(words[1]) else name
    return None


def _places(cwd: str, home: Path) -> tuple[str, str]:
    """Where the call ran, as a repository with its worktrees, and the wider folder that holds it."""
    if "/.claude/jobs/" in cwd:
        return JOB_FOLDERS, JOB_FOLDERS
    directory = Path(cwd.split("/.claude/worktrees/")[0])
    if not directory.is_relative_to(home) or directory == home:
        return str(directory), str(directory)
    parts = directory.relative_to(home).parts
    shown = "~/" + "/".join(parts)
    return (f"{shown} and its worktrees" if "/.claude/worktrees/" in cwd else shown), "~/" + "/".join(parts[:2])


def suggest_sentences(tool_name: str, tool_input: dict[str, Any], cwd: str, home: Path) -> list[str]:
    """Auto-mode sentences for the call, from the narrowest to the most general (SPEC PERM-4).

    Fela picks one and edits it before adding it.
    """
    place, wider = _places(cwd, home)
    sentences = []
    description = call_description(tool_input)
    if description:
        # "Retry the test" becomes "retry the test"; "IG-11 ..." keeps its capitals.
        first = description[0].lower() if description[1:2].islower() else description[0]
        sentences.append(f"Sessions may {first}{description[1:].rstrip('.')}.")
    if tool_name == "Bash":
        command = str(tool_input.get("command", ""))
        program = _program(command)
        if program:
            sentences.append(f"Running `{program}` commands in {place} is fine.")
        sentences.append(f"Read-only commands (searching, listing, reading logs and status) anywhere in {wider} are fine.")
        if "/.claude/jobs/" in command and "/.claude/jobs/" not in cwd:
            sentences.append(f"Commands that only read and write files in {JOB_FOLDERS} are fine.")
    else:
        sentences.append(f"Using {tool_name} in {place} is fine.")
    if PRODUCTION.search(json.dumps(tool_input)):
        sentences.append(
            "Read-only access to production is fine: SELECT queries, read-only Cloud SQL tunnels, gcloud describe,"
            " list and logging read, storage reads. Writes to production are not."
        )
    return [sentence for sentence in sentences if "\n" not in sentence and SENTENCE_MIN <= len(sentence) <= SENTENCE_MAX]


def get_request(conn: sqlite3.Connection, request_id: int) -> dict[str, Any]:
    request = db.row(conn.execute("SELECT * FROM permission_requests WHERE id = ?", (request_id,)).fetchone())
    if request is None:
        raise store.NotFound(f"permission request {request_id} does not exist")
    return request


def report(
    conn: sqlite3.Connection,
    actor: str,
    kind: RequestKind,
    session_id: str,
    cwd: str,
    tool_name: str,
    tool_input: dict[str, Any],
    tool_use_id: str,
    reason: str,
) -> dict[str, Any]:
    """Record a call a hook reported. A denial of a call already open counts up instead."""
    text = json.dumps(tool_input, sort_keys=True, ensure_ascii=False)
    if len(text) > TOOL_INPUT_MAX:
        raise store.Invalid(f"tool_input is {len(text)} characters as JSON; the hook clips it to {TOOL_INPUT_MAX}")
    now = db.now_iso()
    with db.transaction(conn):
        if kind == "denied":
            existing = conn.execute(
                "SELECT id FROM permission_requests WHERE kind = 'denied' AND state = 'open'"
                " AND session_id = ? AND tool_name = ? AND tool_input = ?",
                (session_id, tool_name, text),
            ).fetchone()
            if existing is not None:
                conn.execute(
                    "UPDATE permission_requests SET count = count + 1, last_at = ?, reason = ?, tool_use_id = ? WHERE id = ?",
                    (now, reason, tool_use_id, existing["id"]),
                )
                return get_request(conn, existing["id"])
        cursor = conn.execute(
            "INSERT INTO permission_requests (kind, state, session_id, cwd, tool_name, tool_input, tool_use_id, reason,"
            " count, created_at, last_at) VALUES (?, 'open', ?, ?, ?, ?, ?, ?, 1, ?, ?)",
            (kind, session_id, cwd, tool_name, text, tool_use_id, reason, now, now),
        )
        patterns.record(conn, "permission.requested", actor, None, None, None, {"kind": kind, "tool": tool_name})
    return get_request(conn, cursor.lastrowid)  # type: ignore[arg-type]


def open_requests(conn: sqlite3.Connection, now: datetime, home: Path) -> list[dict[str, Any]]:
    """Open requests Fela can still act on, waiting dialogs first, each with suggestions."""
    requests = db.rows(
        conn.execute(
            "SELECT * FROM permission_requests WHERE state = 'open'"
            " AND ((kind = 'asked' AND created_at >= ?) OR (kind = 'denied' AND last_at >= ?))"
            " ORDER BY kind = 'asked' DESC, last_at DESC, id DESC",
            (_iso(now - timedelta(seconds=ASKED_SHOWN_SECONDS)), _iso(now - timedelta(hours=DENIED_SHOWN_HOURS))),
        ).fetchall()
    )
    return [
        request
        | {
            "summary": call_summary(request["tool_name"], request["tool_input"]),
            "description": call_description(request["tool_input"]),
            "suggested_rule": suggest_rule(request["tool_name"], request["tool_input"], request["cwd"], home),
            "suggested_sentences": suggest_sentences(request["tool_name"], request["tool_input"], request["cwd"], home),
        }
        for request in requests
    ]


def _open_request(conn: sqlite3.Connection, request_id: int) -> dict[str, Any]:
    request = get_request(conn, request_id)
    if request["state"] != "open":
        raise store.Conflict(f"permission request {request_id} is already {request['state']}")
    return request


def _retry_text(request: dict[str, Any], rule: str, list_name: ListName) -> str:
    blocked_at = request["last_at"][11:16]
    if list_name == "allow":
        effect = f"Fela added `{rule}` to the Claude Code tool rules, so a matching call now runs without the auto-mode check"
    else:
        effect = f"Fela added the auto-mode sentence \"{rule}\", which the auto-mode check weighs from now on"
    return (
        f"The call that auto mode blocked in this session at {blocked_at} UTC is allowed now: {effect}. Your session"
        " reloads the rules by itself. Retry the call if you still need it:\n\n"
        f"{call_summary(request['tool_name'], request['tool_input'])}"
    )


def allow(
    conn: sqlite3.Connection,
    settings_path: Path,
    checkouts_dir: Path,
    request_id: int,
    rule: str | None,
    list_name: ListName | None,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Fela allows a reported call; returns the request and, for a denied call, the retry message to send.

    A denied call can only run again under a rule. An asked call runs once without one,
    or always with one.
    """
    request = _open_request(conn, request_id)
    if (rule is None) != (list_name is None):
        raise store.Invalid("give a rule together with its list, or neither")
    if request["kind"] == "denied" and rule is None:
        raise store.Invalid("auto mode already blocked this call; it can only run again under a rule")
    added = False
    if rule is not None and list_name is not None:
        rule, added = add(settings_path, list_name, rule)
    with db.transaction(conn):
        if added:
            patterns.record(conn, "permission.rule_added", "fela", None, None, None, {"list": list_name, "rule": rule})
        if conn.execute(
            "UPDATE permission_requests SET state = 'allowed', resolved_at = ?, rule = ?, rule_list = ?"
            " WHERE id = ? AND state = 'open'",
            (db.now_iso(), rule, list_name, request_id),
        ).rowcount == 0:
            raise store.Conflict(f"permission request {request_id} was answered meanwhile")
        message = None
        if request["kind"] == "denied":
            message = store.create_message(
                conn,
                "cockpit",
                _retry_text(request, rule, list_name),  # type: ignore[arg-type]
                {"session_id": request["session_id"]},
                checkouts_dir,
            )
            conn.execute("UPDATE permission_requests SET message_id = ? WHERE id = ?", (message["id"], request_id))
        patterns.record(
            conn, "permission.allowed", "fela", None, None, None,
            {"kind": request["kind"], "tool": request["tool_name"], "rule": rule},
        )
    return get_request(conn, request_id), message


def close(conn: sqlite3.Connection, request_id: int, state: Literal["denied", "dismissed"]) -> dict[str, Any]:
    """Fela denies a waiting dialog's call, or dismisses a request without acting on it."""
    request = _open_request(conn, request_id)
    if state == "denied" and request["kind"] != "asked":
        raise store.Conflict("auto mode already denied this call; dismiss it instead")
    with db.transaction(conn):
        conn.execute(
            "UPDATE permission_requests SET state = ?, resolved_at = ? WHERE id = ? AND state = 'open'",
            (state, db.now_iso(), request_id),
        )
        patterns.record(
            conn, f"permission.{state}", "fela", None, None, None, {"kind": request["kind"], "tool": request["tool_name"]}
        )
    return get_request(conn, request_id)


def settle(conn: sqlite3.Connection, request_id: int, state: Literal["answered", "expired"]) -> dict[str, Any]:
    """The waiting hook stopped: the dialog was answered in the session, or it gave up.

    Fela's answer may have landed at the same moment; then the request keeps it.
    """
    request = get_request(conn, request_id)
    if request["kind"] != "asked":
        raise store.Invalid("only a waiting dialog's request settles")
    conn.execute(
        "UPDATE permission_requests SET state = ?, resolved_at = ? WHERE id = ? AND state = 'open'",
        (state, db.now_iso(), request_id),
    )
    return get_request(conn, request_id)
