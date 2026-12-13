"""Gemini's and Grok's use, for the Usage page (SPEC SESSION-10), counted apart from Claude's and Codex's.

Antigravity (the "gemini" provider) keeps each conversation under config.GEMINI_BRAIN, one folder per session, and
writes every step to `.system_generated/logs/transcript_full.jsonl`. A step that called a model carries `model`,
`input_tokens`, `cache_read_tokens` and `output_tokens`; its input leaves the cached part out. It records no price.
Beside that folder, `conversation_summaries.db` holds each conversation's title and workspace.

Grok keeps each session under config.GROK_SESSIONS as `<folder>/<session id>/usage.json`, with a record per turn
that ended: its tokens, its model calls and its price (`costUsdTicks`, 10^10 to a dollar). Its input counts the
cached input within it, and its output the reasoning, as Codex's do. `summary.json` beside it has the session's
folder and title. A forked or resumed session's file repeats the turns it took over, which count once.

Both are read when the page asks, each file again only after it changed.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import threading
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from cockpit import codex, session_meters, spend

log = logging.getLogger(__name__)

KINDS = codex.KINDS
TICKS_PER_USD = 1e10


@dataclass(frozen=True)
class Call:
    """One Gemini model call, or one Grok turn with the `calls` it made."""

    at: datetime
    model: str
    # In the order of KINDS.
    tokens: tuple[int, ...]
    calls: int
    usd: float


def _moment(stamp: str) -> datetime:
    moment = datetime.fromisoformat(stamp)
    if moment.tzinfo is None:
        raise ValueError(f"time without a zone: {stamp!r}")
    return moment


def _stamp(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def _sum(calls: Iterable[Call]) -> tuple[dict[str, int], int, float]:
    """The tokens by kind, the model calls and the price of `calls`."""
    tokens, count, usd = [0] * len(KINDS), 0, 0.0
    for call in calls:
        tokens = [total + more for total, more in zip(tokens, call.tokens, strict=True)]
        count += call.calls
        usd += call.usd
    return dict(zip(KINDS, tokens, strict=True)), count, usd


class _Use:
    """One agent's use. A subclass finds the session files and reads one."""

    priced = False

    def __init__(self, root: Path) -> None:
        self.root = root
        self._lock = threading.Lock()
        # Each file's calls as last read, with the size and time it had then.
        self._files: dict[Path, tuple[tuple[int, int], list[Call]]] = {}

    def _paths(self) -> dict[str, Path]:
        raise NotImplementedError

    def _calls(self, path: Path) -> list[Call]:
        raise NotImplementedError

    def _about(self, session_id: str, path: Path) -> tuple[str, str]:
        """The session's title and folder, each "" when the agent kept none."""
        raise NotImplementedError

    def _cached_calls(self, path: Path, size: int, modified: int) -> tuple[tuple[int, int], list[Call]]:
        version = (size, modified)
        known = self._files.get(path)
        if known and known[0] == version:
            calls = known[1]
        else:
            try:
                calls = self._calls(path)
            except ValueError as error:
                # Kept as empty until the file changes, so it is logged once, not on every read of the page.
                log.error("reading the session use in %s failed: %s", path, error)
                calls = []
        return version, calls

    def _sessions(self, since: datetime, now: datetime) -> list[tuple[str, Path, list[Call]]]:
        """Each session's calls from `since` on, oldest first, with its id and file."""
        horizon = (now - timedelta(days=spend.HORIZON_DAYS)).timestamp()
        read: dict[Path, tuple[tuple[int, int], list[Call]]] = {}
        found = []
        with self._lock:
            for session_id, path in sorted(self._paths().items()):
                try:
                    status = path.stat()
                    if status.st_mtime < horizon:
                        continue
                    version, calls = self._cached_calls(path, status.st_size, status.st_mtime_ns)
                except OSError as error:
                    log.error("reading the session use in %s failed: %s", path, error)
                    continue
                read[path] = (version, calls)
                found.append((session_id, path, sorted((call for call in calls if call.at >= since), key=lambda c: c.at)))
            self._files = read
        return [session for session in found if session[2]]

    def summary(self, since: datetime, now: datetime) -> dict[str, Any]:
        """The use since `since`: {total, calls, usd, sessions}, the sessions with the most tokens first and `usd`
        None for an agent that records no price."""
        sessions = []
        for session_id, path, calls in self._sessions(since, now):
            tokens, count, usd = _sum(calls)
            title, cwd = self._about(session_id, path)
            sessions.append({
                "session_id": session_id, "title": title, "cwd": cwd, "tokens": tokens, "calls": count,
                "usd": round(usd, 6) if self.priced else None,
                "models": sorted({call.model for call in calls}),
                "first": _stamp(calls[0].at), "last": _stamp(calls[-1].at),
            })
        # Output holds the reasoning, so the reasoning does not count again.
        sessions.sort(key=lambda row: (-sum(row["tokens"][kind] for kind in KINDS if kind != "reasoning"), row["session_id"]))
        return {
            "total": {kind: sum(row["tokens"][kind] for row in sessions) for kind in KINDS},
            "calls": sum(row["calls"] for row in sessions),
            "usd": round(sum(row["usd"] for row in sessions), 6) if self.priced else None,
            "sessions": sessions,
        }

    def hours(self, since: datetime, now: datetime) -> list[dict[str, Any]]:
        """The use per hour since `since`, for the graph per day, oldest first."""
        per_hour: dict[str, list[Call]] = {}
        for _, _, calls in self._sessions(since, now):
            for call in calls:
                per_hour.setdefault(_stamp(call.at.astimezone(UTC).replace(minute=0, second=0, microsecond=0)), []).append(call)
        rows = []
        for hour in sorted(per_hour):
            tokens, count, usd = _sum(per_hour[hour])
            rows.append({"hour": hour, "calls": count, "tokens": tokens, "usd": round(usd, 6) if self.priced else None})
        return rows


class GeminiUse(_Use):
    def meter(self, session_id: str, reported: dict[str, Any] | None) -> dict[str, Any] | None:
        if reported and reported["cost"] and reported["context"]:
            return reported
        if not session_id or Path(session_id).name != session_id or session_id == "..":
            return reported
        path = self.root / session_id / ".system_generated/logs/transcript_full.jsonl"
        try:
            with self._lock:
                status = path.stat()
                self._files[path] = self._cached_calls(path, status.st_size, status.st_mtime_ns)
                calls = self._files[path][1]
        except OSError:
            return reported
        if not calls:
            return reported
        estimate = session_meters.Estimate()
        for call in calls:
            estimate.add(call.model, *call.tokens[:3])
        latest = calls[-1]
        meter = estimate.meter("gemini", sum(latest.tokens[:2]), 0, latest.model)
        if not reported or not meter:
            return reported or meter
        return {**reported, "cost": reported["cost"] or meter["cost"],
                "context": reported["context"] or meter["context"]}


    def _paths(self) -> dict[str, Path]:
        return {path.parents[2].name: path
                for path in self.root.glob("*/.system_generated/logs/transcript_full.jsonl")}

    def _calls(self, path: Path) -> list[Call]:
        calls, unreadable = [], 0
        # The piece after the last newline is a line still being written.
        for line in path.read_bytes().split(b"\n")[:-1]:
            if not line.strip():
                continue
            try:
                entry = json.loads(line)
                if "input_tokens" not in entry:
                    continue
                calls.append(Call(
                    _moment(entry["created_at"]), str(entry.get("model") or "unknown"),
                    (int(entry["input_tokens"]), int(entry["cache_read_tokens"]), int(entry["output_tokens"]), 0),
                    1, 0.0))
            except (ValueError, KeyError, TypeError):
                unreadable += 1
        if unreadable:
            log.error("%s: %d unreadable line(s) are left out of Gemini's use", path, unreadable)
        return calls

    def _about(self, session_id: str, path: Path) -> tuple[str, str]:
        database = self.root.parent / "conversation_summaries.db"
        if not database.is_file():
            return "", ""
        try:
            conn = sqlite3.connect(f"{database.as_uri()}?mode=ro", uri=True, timeout=1)
            try:
                row = conn.execute("SELECT title, preview, workspace_uris FROM conversation_summaries "
                                   "WHERE conversation_id = ?", (session_id,)).fetchone()
            finally:
                conn.close()
            if row is None:
                return "", ""
            title, preview, uris = row
            workspaces = json.loads(uris or "[]")
            return title or preview or "", unquote(urlsplit(workspaces[0]).path) if workspaces else ""
        except (sqlite3.Error, ValueError, TypeError) as error:
            log.error("reading Antigravity's title of session %s failed: %s", session_id, error)
            return "", ""


class GrokUse(_Use):
    priced = True

    def _paths(self) -> dict[str, Path]:
        return {path.parent.name: path for path in self.root.glob("*/*/usage.json")}

    def _calls(self, path: Path) -> list[Call]:
        try:
            calls = []
            for turn in json.loads(path.read_text())["turns"]:
                cached = int(turn.get("cachedReadTokens") or 0)
                calls.append(Call(
                    _moment(turn["endedAt"]), str(turn.get("primaryModelId") or "unknown"),
                    (int(turn["inputTokens"]) - cached, cached, int(turn["outputTokens"]),
                     int(turn.get("reasoningTokens") or 0)),
                    int(turn.get("modelCalls") or 0), int(turn.get("costUsdTicks") or 0) / TICKS_PER_USD))
        except (KeyError, TypeError, AttributeError) as error:
            raise ValueError(f"unexpected shape: {type(error).__name__} {error}") from error
        return calls

    def _sessions(self, since: datetime, now: datetime) -> list[tuple[str, Path, list[Call]]]:
        # A fork repeats the turns before it: each counts once, in the shortest session that holds it.
        found = sorted(super()._sessions(since, now), key=lambda session: (len(session[2]), session[0]))
        seen: set[Call] = set()
        kept = []
        for session_id, path, calls in found:
            own = [call for call in calls if call not in seen]
            seen.update(own)
            if own:
                kept.append((session_id, path, own))
        return kept

    def _about(self, session_id: str, path: Path) -> tuple[str, str]:
        summary = path.with_name("summary.json")
        if not summary.is_file():
            return "", ""
        try:
            found = json.loads(summary.read_text())
            return (str(found.get("generated_title") or found.get("session_summary") or ""),
                    str(found["info"]["cwd"]))
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
            log.error("reading Grok's summary of session %s failed: %s", session_id, type(error).__name__)
            return "", ""
