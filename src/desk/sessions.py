"""Live Claude Code sessions on this machine.

`claude agents --json --all` names every session and whether its process is
alive; `~/.claude/jobs/<id>/state.json` adds the background session's one-line
activity, what it is blocked on, its starting prompt and the PRs it linked;
`timeline.jsonl` holds its last message.
"""

from __future__ import annotations

import json
import logging
import subprocess
import threading
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

JOBS_DIR = Path.home() / ".claude" / "jobs"
# How long one `claude agents` listing is reused; the page polls more often.
CACHE_SECONDS = 10
# The timeline is read from its end; the last messages fit in this many bytes.
TIMELINE_TAIL_BYTES = 256 * 1024


@dataclass(frozen=True)
class Session:
    id: str  # the short id `claude agents` prints
    session_id: str  # the full UUID that `--resume` takes
    name: str
    state: str  # working | blocked | done | stopped | failed
    pid: int | None  # set while a process runs; it can take a message right now
    status: str  # busy | idle while alive, empty otherwise
    cwd: str
    detail: str  # the session's own one-line summary of what it is doing
    needs: str  # what it is blocked on, when blocked
    intent: str  # the prompt it started with
    updated_at: str  # ISO time of the last state change
    links: list[dict[str, str]]  # PRs and other children it linked

    @property
    def alive(self) -> bool:
        return self.pid is not None


def _read_json(path: Path, warnings: list[str]) -> dict[str, Any]:
    # Interactive sessions have no job directory, so a missing file is normal.
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        log.error("could not read %s: %s", path, exc)
        warnings.append(f"Could not read {path}: {exc}")
        return {}
    if not isinstance(document, dict):
        log.error("%s is not a JSON object", path)
        warnings.append(f"{path} is not a JSON object")
        return {}
    return document


def _text(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _links(children: Any) -> list[dict[str, str]]:
    """The job's children as `{label, url}`, the same shape items use."""
    if not isinstance(children, list):
        return []
    return [
        {"label": " ".join(filter(None, (_text(child.get("kind")).upper(), _text(child.get("id"))))) or child["href"],
         "url": child["href"]}
        for child in children
        if isinstance(child, dict)
        and isinstance(child.get("href"), str)
        and child["href"].startswith(("https://", "http://"))
    ]


def last_message(short_id: str) -> str:
    """The session's last non-empty message (Markdown) from its timeline, or ''."""
    path = JOBS_DIR / short_id / "timeline.jsonl"
    try:
        with path.open("rb") as handle:
            handle.seek(0, 2)
            size = handle.tell()
            handle.seek(max(0, size - TIMELINE_TAIL_BYTES))
            tail = handle.read().decode("utf-8", errors="replace")
    except FileNotFoundError:
        return ""
    except OSError as exc:
        log.error("could not read %s: %s", path, exc)
        return ""
    for line in reversed(tail.splitlines()):
        try:
            entry = json.loads(line)
        except ValueError:
            continue  # the first line of a tail read is usually cut
        text = _text(entry.get("text")) if isinstance(entry, dict) else ""
        if text.strip():
            return text
    return ""


def _session(row: dict[str, Any], warnings: list[str]) -> Session:
    short_id = _text(row.get("id"))
    job = _read_json(JOBS_DIR / short_id / "state.json", warnings) if short_id else {}
    started_ms = row.get("startedAt")
    started = (
        time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(started_ms / 1000)) if isinstance(started_ms, int) else ""
    )
    pid = row.get("pid")
    return Session(
        id=short_id,
        session_id=_text(row.get("sessionId")),
        name=_text(row.get("name")) or _text(job.get("name")),
        state=_text(row.get("state")),
        pid=pid if isinstance(pid, int) else None,
        status=_text(row.get("status")),
        cwd=_text(row.get("cwd")),
        detail=_text(job.get("detail")),
        needs=_text(job.get("needs")),
        intent=_text(job.get("intent")),
        updated_at=_text(job.get("updatedAt")) or started,
        links=_links(job.get("children")),
    )


def list_sessions(warnings: list[str]) -> list[Session]:
    """All sessions; problems with individual job files are appended to `warnings`."""
    result = subprocess.run(
        ["claude", "agents", "--json", "--all"], capture_output=True, text=True, timeout=30, check=True
    )
    rows = json.loads(result.stdout)
    if not isinstance(rows, list):
        raise ValueError("`claude agents --json --all` did not answer with a list")
    return [
        _session(row, warnings) for row in rows if isinstance(row, dict) and isinstance(row.get("sessionId"), str)
    ]


def find_session(session_id: str) -> Session | None:
    """A fresh lookup that skips the cache: delivery must know whether the process runs now."""
    return next((session for session in list_sessions([]) if session.session_id == session_id), None)


def as_dict(session: Session) -> dict[str, Any]:
    return asdict(session) | {"alive": session.alive}


class SessionCache:
    """One listing shared by all requests for CACHE_SECONDS; problems surface as `warnings`."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._at = float("-inf")
        self._sessions: list[Session] = []
        self.warnings: list[str] = []

    def get(self) -> list[Session]:
        with self._lock:
            if time.monotonic() - self._at > CACHE_SECONDS:
                warnings: list[str] = []
                try:
                    self._sessions = list_sessions(warnings)
                except (OSError, subprocess.SubprocessError, ValueError) as exc:
                    log.error("listing Claude sessions failed: %s", exc)
                    warnings.append(f"Listing Claude sessions failed: {exc}")
                self.warnings = warnings
                self._at = time.monotonic()
            return self._sessions

    def invalidate(self) -> None:
        with self._lock:
            self._at = float("-inf")
