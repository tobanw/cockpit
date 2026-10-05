"""The living spec, docs/SPEC.md in Cockpit's repo: read in blocks, edited in place, committed.

The server is the one writer that both the page and every session can reach, so
edits from either go through here. A part edit names the exact block it
replaces; a whole edit names the version it started from. Either fails with a
conflict when the file changed underneath it, and each edit is committed on its
own. Fela's edits also get a line in the change log and, on a requirement row,
in its "Last change" cell; agents write those themselves, as the spec's rules ask.
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import subprocess
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

from cockpit import render, store

log = logging.getLogger(__name__)

SPEC_FILE = "docs/SPEC.md"
CHANGE_LOG_HEADING = "## Change log"
REQUIREMENT_ID = re.compile(r"[A-Z]+-\d+")
TABLE_SEPARATOR = re.compile(r"\|[\s:|-]+\|?")
UNESCAPED_PIPE = re.compile(r"(?<!\\)\|")
GIT_TIMEOUT_SECONDS = 30

# One edit at a time: read, check, write and commit happen under this lock.
_lock = threading.Lock()


def version(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def read(repo: Path) -> str:
    path = repo / SPEC_FILE
    try:
        return path.read_text()
    except FileNotFoundError as exc:
        raise store.NotFound(f"no spec at {path}") from exc


def cells(line: str) -> list[str]:
    inner = line.strip().removeprefix("|")
    if inner.endswith("|") and not inner.endswith("\\|"):
        inner = inner[:-1]
    return [cell.strip().replace("\\|", "|") for cell in UNESCAPED_PIPE.split(inner)]


def row_text(values: list[str]) -> str:
    return "| " + " | ".join(" ".join(value.split()).replace("|", "\\|") for value in values) + " |"


def _words(text: str, length: int) -> str:
    flat = " ".join(text.split())
    return flat if len(flat) <= length else flat[: length - 1] + "…"


def _block(kind: str, lines: list[str], start: int, section: str, **extra: Any) -> dict[str, Any]:
    text = "\n".join(lines)
    where = section or "the top"
    if kind == "row" and REQUIREMENT_ID.fullmatch(extra["cells"][0]):
        key, label = f"spec:{extra['cells'][0]}", extra["cells"][0]
    elif kind == "row":
        key, label = f"spec:{section}:{_words(extra['cells'][0], 40)}", f"a row under {where}"
    elif kind == "heading":
        key, label = f"spec:#{extra['title']}", f"the heading {extra['title']}"
    else:
        noun = "a list item" if kind == "item" else "a paragraph"
        key, label = f"spec:{section}:{_words(text, 60)}", f"{noun} under {where}"
    return {"kind": kind, "text": text, "start": start, "end": start + len(lines), "section": section,
            "key": key, "label": label, **extra}


def blocks(markdown: str) -> list[dict[str, Any]]:
    """Headings, paragraphs, list items and table rows, each with its exact source text and line range.

    A table's header and separator lines are not blocks: they change only through a whole edit.
    """
    lines = markdown.split("\n")
    found: list[dict[str, Any]] = []
    section = ""
    index = 0
    while index < len(lines):
        line = lines[index]
        if not line.strip():
            index += 1
        elif line.startswith("#"):
            level = len(line) - len(line.lstrip("#"))
            section = line[level:].strip()
            found.append(_block("heading", [line], index, section, level=level, title=section))
            index += 1
        elif line.startswith("|"):
            start = index
            while index < len(lines) and lines[index].startswith("|"):
                index += 1
            table = lines[start:index]
            has_header = len(table) > 1 and TABLE_SEPARATOR.fullmatch(table[1].strip()) is not None
            columns = cells(table[0]) if has_header else []
            first_row = start + 2 if has_header else start
            for number in range(first_row, index):
                found.append(_block("row", [lines[number]], number, section, columns=columns, cells=cells(lines[number])))
        elif line.startswith("- "):
            start = index
            index += 1
            while index < len(lines) and lines[index].startswith("  ") and lines[index].strip():
                index += 1
            found.append(_block("item", lines[start:index], start, section))
        else:
            start = index
            while index < len(lines) and lines[index].strip() and not lines[index].startswith(("#", "|", "- ")):
                index += 1
            found.append(_block("paragraph", lines[start:index], start, section))
    return found


def page_blocks(markdown: str) -> list[dict[str, Any]]:
    """Blocks with HTML for the page: Markdown rendered without raw HTML, links allowlisted."""
    shown = []
    for block in blocks(markdown):
        if block["kind"] == "row":
            block["cells_html"] = [render.markdown_inline_html(cell) for cell in block["cells"]]
        elif block["kind"] == "item":
            block["html"] = render.markdown_html(block["text"].removeprefix("- "))
        elif block["kind"] == "paragraph":
            block["html"] = render.markdown_html(block["text"])
        shown.append(block)
    return shown


def edit_part(repo: Path, old: str, new: str, actor: str, now: datetime) -> dict[str, Any]:
    """Replace the one block whose text is `old`; an empty `new` removes it."""
    with _lock:
        current = read(repo)
        matches = [block for block in blocks(current) if block["text"] == old]
        if not matches:
            raise store.Conflict("this part of the spec changed since you opened it; reload and edit it again")
        if len(matches) > 1:
            raise store.Conflict(f"this text appears {len(matches)} times in the spec; edit the whole spec instead")
        block = matches[0]
        new = new.replace("\r\n", "\n").strip("\n")
        if new == block["text"]:
            return _save(repo, current, current, "")  # unchanged: no stamp, no log line, no commit
        if actor == "fela":
            new = _stamp_row(block, new, now)
        lines = current.split("\n")
        lines[block["start"] : block["end"]] = new.split("\n") if new.strip() else []
        start = block["start"]
        if not new.strip() and 0 < start < len(lines) and not lines[start - 1].strip() and not lines[start].strip():
            del lines[start]
        text = "\n".join(lines)
        what = block["label"] if new.strip() else f"{block['label']} (removed)"
        if actor == "fela":
            text = _log(text, f"Fela edited {what} on Cockpit", now)
        return _save(repo, current, text, f"Spec: {_who(actor)} edited {what} on Cockpit")


def edit_all(repo: Path, base_version: str, text: str, actor: str, now: datetime) -> dict[str, Any]:
    with _lock:
        current = read(repo)
        if version(current) != base_version:
            raise store.Conflict("the spec changed since you opened it; reload, then make your edit again")
        text = text.replace("\r\n", "\n")
        if not text.strip():
            raise store.Invalid("the spec cannot be empty")
        if not text.endswith("\n"):
            text += "\n"
        if text == current:
            return _save(repo, current, current, "")  # unchanged: no log line, no commit
        what = _changed_words(blocks(current), blocks(text))
        if actor == "fela":
            text = _log(text, f"Fela edited {what} on Cockpit, in the whole spec", now)
        return _save(repo, current, text, f"Spec: {_who(actor)} edited {what} on Cockpit")


def _who(actor: str) -> str:
    return "Fela" if actor == "fela" else actor


def _stamp_row(block: dict[str, Any], new: str, now: datetime) -> str:
    """Fela's edit of a requirement row is recorded in its "Last change" cell."""
    if block["kind"] != "row" or "Last change" not in block["columns"] or "\n" in new or not new.startswith("|"):
        return new
    values = cells(new)
    if len(values) != len(block["columns"]):
        return new
    index = block["columns"].index("Last change")
    stamp = f"{now:%Y-%m-%d} edited by Fela on Cockpit"
    values[index] = f"{values[index]}; {stamp}" if values[index] else stamp
    return row_text(values)


def _changed_words(before: list[dict[str, Any]], after: list[dict[str, Any]]) -> str:
    old_texts = {block["text"] for block in before}
    new_texts = {block["text"] for block in after}
    added = [block for block in after if block["text"] not in old_texts]
    removed = [block for block in before if block["text"] not in new_texts]
    ids = list(dict.fromkeys(
        block["label"] for block in added + removed if block["kind"] == "row" and REQUIREMENT_ID.fullmatch(block["label"])
    ))
    others = max(
        sum(1 for block in added if block["label"] not in ids),
        sum(1 for block in removed if block["label"] not in ids),
    )
    parts = ids + ([f"{others} other part{'s' if others != 1 else ''}"] if others else [])
    if not parts:
        return "the spec's spacing"
    return parts[0] if len(parts) == 1 else ", ".join(parts[:-1]) + " and " + parts[-1]


def _log(text: str, entry: str, now: datetime) -> str:
    """Add a line at the end of the change log section, creating the section if it is missing."""
    line = f"- {now:%Y-%m-%d %H:%M} UTC: {entry}."
    lines = text.rstrip("\n").split("\n")
    try:
        heading = lines.index(CHANGE_LOG_HEADING)
    except ValueError:
        return "\n".join([*lines, "", CHANGE_LOG_HEADING, "", line]) + "\n"
    end = next((number for number in range(heading + 1, len(lines)) if lines[number].startswith("## ")), len(lines))
    while end > heading + 1 and not lines[end - 1].strip():
        end -= 1
    lines.insert(end, line)
    return "\n".join(lines) + "\n"


def _save(repo: Path, before: str, after: str, message: str) -> dict[str, Any]:
    if after == before:
        return {"version": version(before), "changed": False, "committed": True, "commit_error": ""}
    path = repo / SPEC_FILE
    temporary = path.with_name(f".{path.name}.cockpit-tmp")
    temporary.write_text(after)
    os.replace(temporary, path)
    error = _commit(repo, message)
    return {"version": version(after), "changed": True, "committed": error is None, "commit_error": error or ""}


def _commit(repo: Path, message: str) -> str | None:
    """Commit the spec file alone. Uncommitted changes an agent left in that file go into the same commit."""
    try:
        result = subprocess.run(
            ["git", "-C", str(repo), "commit", "-q", "-m", message, "--", SPEC_FILE],
            capture_output=True, text=True, timeout=GIT_TIMEOUT_SECONDS, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        error = str(exc)
    else:
        if result.returncode == 0:
            return None
        error = (result.stderr or result.stdout).strip()[-500:] or f"git exited {result.returncode}"
    log.error("the spec was saved but not committed: %s", error)
    return error
