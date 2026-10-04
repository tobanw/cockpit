"""Fela's Claude Code permission rules, read and changed from Cockpit (SPEC PERM-2).

Claude Code reads two allow lists from ~/.claude/settings.json:

- `permissions.allow`: patterns on tool calls, such as `Bash(gh pr view *)`. A call that
  matches runs without asking; in auto mode it skips the auto-mode check.
- `autoMode.allow`: plain sentences the auto-mode check weighs when it judges an action.
  The entry `$defaults` stands for Claude Code's built-in sentences; a list without it
  replaces them.

Only Fela changes them, on the page. The auto-mode check stops agents from loosening
their own rules, and the server holds to the same.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import threading
from pathlib import Path
from typing import Any, Literal

from cockpit import store

ListName = Literal["allow", "auto"]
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
