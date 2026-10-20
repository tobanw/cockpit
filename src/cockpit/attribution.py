"""A PreToolUse hook that holds the user's posting rules: a comment or review an agent posts under
The user's account says in its first line that Claude Code wrote it, and an HTML page a session
shares goes on Cockpit, never to Claude artifacts.

The user's settings let Linear comments and `gh pr comment` / `gh issue comment` run without the
auto-mode check, so this hook is what keeps the rule for them. It also checks `gh pr review`,
which still goes to the auto-mode check. Of the Artifact tool's calls, it lets through only those
that read or show an artifact that already exists (SPEC API-3).

Claude Code runs the hook before each matching call, with the call as JSON on stdin. The hook
refuses a post whose text lacks "[Claude Code]" in its first non-empty line: it exits 2 with the
reason on stderr, which Claude Code shows the session. Every other call passes with exit 0, and
the usual permission rules decide it. A post whose text the hook cannot find is refused, so a
command shape the hook does not know never lets an unattributed post through.
"""

from __future__ import annotations

import json
import os
import re
import shlex
import sys
from typing import Any

from cockpit.config import user_name

MARK = "[Claude Code]"
LINEAR_COMMENT = "mcp__claude_ai_Linear__save_comment"
ARTIFACT = "Artifact"
# The Artifact tool's actions that publish or change nothing; a call without an action publishes.
ARTIFACT_READS = frozenset({"read", "list", "open"})

# `gh pr comment`, `gh issue comment` or `gh pr review` where a command starts: at the start of
# the line or after `;`, `&`, `|` or `(`, with optional VAR=value prefixes. A mention inside a
# quoted string, such as a commit message, does not match.
GH_POST = re.compile(r"(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*gh\s+(?:pr\s+(?:comment|review)|issue\s+comment)\b")
# `gh pr comment --delete-last` removes a comment and posts no text.
DELETE = re.compile(r"\s--delete-last\b")
BODY_FILE = re.compile(r"\s(?:--body-file|-F)(?:\s+|=)(\S+)")
BODY = re.compile(r"\s(?:--body|-b)(?:\s+|=)")
# Any option that gives the text, attached short forms (`-bTEXT`, `-FFILE`) included.
ANY_BODY = re.compile(r"\s(?:--body|-b|-F)")
HEREDOC = re.compile(r"<<-?\s*(['\"]?)(\w+)\1[^\n]*\n(.*?)\n\s*\2\s*(?:\n|\)|$)", re.DOTALL)
REDIRECT = re.compile(r"(?<![<\d])<\s*([^\s<]\S*)")


def refusal(call: dict[str, Any]) -> str | None:
    """Why the call breaks the posting rule, or None when it does not."""
    tool = call.get("tool_name")
    tool_input = call.get("tool_input") or {}
    if tool == LINEAR_COMMENT:
        return _check(tool_input.get("body"), "This Linear comment")
    if tool == ARTIFACT:
        if tool_input.get("action") in ARTIFACT_READS:
            return None
        return (
            f"{user_name()} shares HTML pages through Cockpit, not Claude artifacts. Write the page as one"
            " self-contained HTML file and run `cockpit page add ITEM --file PAGE.html --title \"...\" --as NAME`"
            " (ITEM: your item's key or id); `cockpit page update ID ...` replaces it under the same link."
            " Link the printed URL from your step or message."
        )
    if tool == "Bash":
        command = tool_input.get("command") or ""
        posts = list(GH_POST.finditer(command))
        # Each post is read from its own end up to where the next one starts, so a command
        # with two posts has both checked.
        for post, after in zip(posts, posts[1:] + [None]):
            rest = command[post.end():after.start() if after else len(command)]
            # A delete posts nothing; one that also carries a body is checked like any post.
            if DELETE.search(rest) and not ANY_BODY.search(rest):
                continue
            reason = _check(_github_body(rest), "This GitHub post")
            if reason:
                return reason
    return None


def _example() -> str:
    return f"**[Claude Code]** _written and posted by Claude Code on {user_name()}'s behalf_"


def _check(text: str | None, what: str) -> str | None:
    if text is None:
        return (
            f"{what} has no text the attribution hook can read. Pass the text with --body \"...\", "
            f"--body-file FILE, or --body-file - with a heredoc, and start it with the line: {_example()}"
        )
    first = next((line.strip() for line in text.splitlines() if line.strip()), "")
    if MARK in first:
        return None
    return (
        f"{what} goes out under {user_name()}'s account, so its first line must say Claude Code wrote it "
        f"(the rule in ~/AGENTS.md). Start the text with: {_example()}"
    )


def _github_body(rest: str) -> str | None:
    """The text a `gh pr comment`, `gh issue comment` or `gh pr review` command posts, from the
    command after `gh ... comment`; None when it gives none the hook can read."""
    body_file = BODY_FILE.search(rest)
    if body_file:
        path = _unquote(body_file.group(1))
        if path == "-":
            heredoc = HEREDOC.search(rest)
            if heredoc:
                return heredoc.group(3)
            redirect = REDIRECT.search(rest)
            return _read(_unquote(redirect.group(1))) if redirect else None
        return _read(path)
    body = BODY.search(rest)
    if not body:
        return None
    lexer = shlex.shlex(rest[body.end():], posix=True)
    lexer.whitespace_split = True
    try:
        text = lexer.get_token()
    except ValueError:
        return None
    if text and text.lstrip().startswith("$("):
        heredoc = HEREDOC.search(text)
        return heredoc.group(3) if heredoc else None
    return text


def _unquote(word: str) -> str:
    try:
        parts = shlex.split(word)
    except ValueError:
        return word
    return parts[0] if parts else word


def _read(path: str) -> str | None:
    try:
        with open(os.path.expanduser(os.path.expandvars(path)), encoding="utf-8") as file:
            return file.read()
    except OSError:
        return None


def main() -> None:
    try:
        call = json.load(sys.stdin)
    except ValueError as exc:
        print(f"The attribution hook could not read the call: {exc}", file=sys.stderr)
        sys.exit(2)
    reason = refusal(call)
    if reason:
        print(reason, file=sys.stderr)
        sys.exit(2)
