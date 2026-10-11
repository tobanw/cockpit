"""The permission rules every Claude Code session on the devbox runs with, kept in git (SPEC
PERM-12), and `cockpit-standing-rules`, which writes them into ~/.claude/settings.json.

A call that matches an allow rule runs without auto mode's check. These rules cover calls that
only read git, GitHub or Linear, the cockpit CLI, and comments on Keeper-Dating's GitHub
repositories and on Linear tickets. Plain file reads (cat, grep, sed -n and the like) stay with
auto mode: in a test on 2026-10-11, allow rules for them let a session print a credentials file
outside its folder, a read auto mode stops. A write through `>` or a heredoc went to auto mode
in the same test whatever the rules said.

A comment goes out under the user's name, so the attribution hook (cockpit.attribution) checks
each one before it runs, and `gh pr review` too, which stays with auto mode.

The command adds what is missing and leaves the rest of the file as it is; run again, it changes
nothing. It refuses to write when the hook is not installed next to it, since every comment the
hook guards would then be refused.
"""

from __future__ import annotations

import copy
import difflib
import json
import shutil
import sys
from pathlib import Path
from typing import Any

from cockpit import config, permissions

ALLOW = [
    "Bash(cockpit *)",
    "Bash(git status *)",
    "Bash(git log *)",
    "Bash(git diff *)",
    "Bash(git show *)",
    "Bash(gh pr view *)",
    "Bash(gh pr checks *)",
    # A comment names its repository with --repo or by URL; one on any other owner's repository,
    # or with the repository left to the folder it runs in, goes to auto mode.
    "Bash(gh pr comment *--repo Keeper-Dating/*)",
    "Bash(gh pr comment https://github.com/Keeper-Dating/*)",
    "Bash(gh issue comment *--repo Keeper-Dating/*)",
    "Bash(gh issue comment https://github.com/Keeper-Dating/*)",
    "mcp__claude_ai_Linear__get_*",
    "mcp__claude_ai_Linear__list_*",
    "mcp__claude_ai_Linear__save_comment",
]
# Rules the ones above cover.
REPLACED = {"Bash(cockpit get *)"}
HOOK_NAME = "cockpit-attribution-hook"
# The calls the hook checks; `if` narrows a Bash handler to one command, written as an allow rule is.
HOOKED_BASH = ["Bash(gh pr comment *)", "Bash(gh issue comment *)", "Bash(gh pr review *)"]
LINEAR_COMMENT = "mcp__claude_ai_Linear__save_comment"


def _handler(hook: Path, condition: str | None) -> dict[str, Any]:
    entry: dict[str, Any] = {"type": "command", "command": str(hook), "timeout": 10, "onFailure": "block"}
    if condition:
        entry["if"] = condition
    return entry


def with_rules(settings: dict[str, Any], hook: Path) -> dict[str, Any]:
    """`settings` with the standing rules and the hook added; every other entry stays as it is."""
    settings = copy.deepcopy(settings)
    allow = settings.setdefault("permissions", {}).setdefault("allow", [])
    allow[:] = [rule for rule in allow if rule not in REPLACED]
    allow.extend(rule for rule in ALLOW if rule not in allow)
    groups = settings.setdefault("hooks", {}).setdefault("PreToolUse", [])
    # The hook's groups are replaced whole, so a change to them here reaches the file.
    groups[:] = [group for group in groups if all(h.get("command") != str(hook) for h in group.get("hooks", []))]
    groups.append({"matcher": "Bash", "hooks": [_handler(hook, condition) for condition in HOOKED_BASH]})
    groups.append({"matcher": LINEAR_COMMENT, "hooks": [_handler(hook, None)]})
    return settings


def install(path: Path, hook: Path) -> str:
    """Write the standing rules into the settings file at `path`, keeping its first version next
    to it; returns what changed, as a diff."""
    if not hook.is_file():
        raise SystemExit(f"{hook} is not installed, so every comment it checks would be refused. Nothing changed.")
    old = permissions._read(path)
    new = with_rules(old, hook)
    if new == old:
        return f"{path} already holds the standing rules; nothing changed."
    backup = path.with_name(path.name + ".before-standing-rules")
    if path.exists() and not backup.exists():
        shutil.copy2(path, backup)
    permissions._write(path, new)
    diff = difflib.unified_diff(
        json.dumps(old, indent=2, ensure_ascii=False).splitlines(),
        json.dumps(new, indent=2, ensure_ascii=False).splitlines(),
        str(backup),
        str(path),
        lineterm="",
    )
    return "\n".join(diff)


def main() -> None:
    print(install(config.CLAUDE_SETTINGS, Path(sys.executable).parent / HOOK_NAME))
