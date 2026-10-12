"""Codex use, counted apart from Claude's (SPEC SESSION-10): tokens per Codex session and Codex's own weekly limit.

Codex writes each session to `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<session id>.jsonl`. Its first entry,
`session_meta`, gives the session's folder (`cwd`) and how it started (`source`: `exec` for `codex exec`, `cli` for
the terminal, `subagent` for a subagent). After each model call an `event_msg` of type `token_count` gives the session's tokens so far
(`info.total_token_usage`) and the account's rate limits (`rate_limits.primary` and `.secondary`: the share used, the
window's length in minutes and when it resets). Input counts the cached input within it, and output the reasoning
within it. The same count can come twice, so each event adds what grew since the session's previous count.

Cockpit has no list price for Codex's models, so Codex use is shown in tokens and as Codex's own weekly meter.
The index reads each session file once and then only what was appended since, with the Claude transcripts.
"""

from __future__ import annotations

import json
import logging
import threading
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from cockpit import usage

log = logging.getLogger(__name__)

SESSIONS_DIR = Path.home() / ".codex" / "sessions"
# Session files last written longer ago than this are not read, as for Claude (spend.HORIZON_DAYS).
HORIZON_DAYS = 35
WEEK_MINUTES = 7 * 24 * 60
KINDS = ("fresh", "cached", "output", "reasoning")
# Only the first line and the token counts are parsed; the lines between can run to megabytes.
TOKEN_COUNT = b'"type":"token_count"'


def _tokens(total: dict[str, Any]) -> dict[str, int]:
    """Input read fresh and from the cache, output and the reasoning part of it."""
    cached = int(total.get("cached_input_tokens") or 0)
    return {
        "fresh": int(total.get("input_tokens") or 0) - cached, "cached": cached,
        "output": int(total.get("output_tokens") or 0), "reasoning": int(total.get("reasoning_output_tokens") or 0),
    }


@dataclass
class Session:
    session_id: str
    offset: int = 0
    cwd: str = ""
    source: str = ""
    # The tokens counted so far, and what each count added, by its time.
    total: dict[str, int] = field(default_factory=lambda: dict.fromkeys(KINDS, 0))
    added: list[tuple[str, dict[str, int]]] = field(default_factory=list)


class CodexIndex:
    def __init__(self, sessions_dir: Path) -> None:
        self.sessions_dir = sessions_dir
        self._lock = threading.Lock()
        self._files: dict[Path, Session] = {}
        # The latest weekly meter: {used, resets_at, plan, captured_at}.
        self._week: dict[str, Any] | None = None

    def refresh(self, now: datetime) -> None:
        """Read what was appended to every session file written within HORIZON_DAYS."""
        oldest = (now - timedelta(days=HORIZON_DAYS)).timestamp()
        for path in self.sessions_dir.glob("**/rollout-*.jsonl"):
            try:
                stat = path.stat()
            except OSError:
                continue
            known = self._files.get(path)
            if stat.st_mtime < oldest or (known is not None and stat.st_size == known.offset):
                continue
            try:
                self._read(path, known or Session(session_id=path.stem[-36:]), stat.st_size)
            except OSError as exc:
                log.error("reading %s for Codex use failed: %s", path, exc)

    def _read(self, path: Path, known: Session, size: int) -> None:
        if size < known.offset:
            log.error("%s shrank from %d to %d bytes; Codex use keeps what it read", path, known.offset, size)
            known.offset = size
        with path.open("rb") as handle:
            handle.seek(known.offset)
            for raw in handle:
                # A line still being written is read on the next refresh.
                if not raw.endswith(b"\n"):
                    break
                if known.offset == 0 or TOKEN_COUNT in raw[:200]:
                    try:
                        with self._lock:
                            self._line(known, json.loads(raw))
                    except (ValueError, KeyError, TypeError, AttributeError) as exc:
                        log.warning("%s at byte %d is not one Codex entry, skipped: %r", path, known.offset, exc)
                known.offset += len(raw)
        with self._lock:
            self._files[path] = known

    def _line(self, known: Session, entry: dict[str, Any]) -> None:
        payload, stamp = entry["payload"], str(entry["timestamp"])
        if entry.get("type") == "session_meta":
            source = payload.get("source") or ""
            # A subagent's session names its parent: {"subagent": {"thread_spawn": {"parent_thread_id": ...}}}.
            known.cwd, known.source = str(payload.get("cwd") or ""), source if isinstance(source, str) else "subagent"
            return
        if payload.get("type") != "token_count":
            return
        info = payload.get("info")
        if info:
            total = _tokens(info["total_token_usage"])
            # A count below the last one starts again from zero.
            grew = {kind: total[kind] - known.total[kind] for kind in KINDS}
            if any(value < 0 for value in grew.values()):
                grew = total
            if any(grew.values()):
                known.added.append((stamp, grew))
            known.total = total
        limits = payload.get("rate_limits") or {}
        for window in (limits.get("primary"), limits.get("secondary")):
            if window and window.get("window_minutes") == WEEK_MINUTES and (self._week is None or stamp >= self._week["captured_at"]):
                self._week = {
                    "used": float(window["used_percent"]),
                    "resets_at": datetime.fromtimestamp(window["resets_at"], UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "plan": str(limits.get("plan_type") or ""), "captured_at": stamp,
                }

    def summary(self, since: datetime, now: datetime) -> dict[str, Any]:
        """The tokens counted since `since`, in total and per session (most first), and the latest weekly meter
        with its pace at `now`, as Claude's (usage.pace)."""
        start = since.strftime("%Y-%m-%dT%H:%M:%S")
        total, rows = dict.fromkeys(KINDS, 0), []
        with self._lock:
            for session in self._files.values():
                counts = [added for stamp, added in session.added if stamp >= start]
                if not counts:
                    continue
                tokens = {kind: sum(added[kind] for added in counts) for kind in KINDS}
                for kind in KINDS:
                    total[kind] += tokens[kind]
                stamps = [stamp for stamp, _ in session.added if stamp >= start]
                rows.append({
                    "session_id": session.session_id, "cwd": session.cwd, "source": session.source,
                    "first": stamps[0], "last": stamps[-1], "calls": len(counts), "tokens": tokens,
                })
            week = self._week and dict(self._week)
        rows.sort(key=lambda row: -(row["tokens"]["fresh"] + row["tokens"]["cached"] + row["tokens"]["output"]))
        if week:
            left = (datetime.fromisoformat(week["resets_at"]) - now).total_seconds() / (WEEK_MINUTES * 60)
            # A week that reset since its last count has unknown use.
            if left <= 0:
                week |= {"used": None, "elapsed": None, "pace": None}
            else:
                elapsed = min(1.0, 1 - left)
                week |= {"elapsed": round(elapsed * 100), "pace": usage.pace(week["used"], elapsed)}
        return {"total": total, "calls": sum(row["calls"] for row in rows), "sessions": rows, "week": week}
