"""Codex use, counted apart from Claude's (SPEC SESSION-10): tokens per Codex session and Codex's own weekly limit.

Codex writes each session to `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<session id>.jsonl`. Its first entry,
`session_meta`, gives the session's folder (`cwd`) and how it started (`source`: `exec` for `codex exec`, `cli` for
the terminal, `subagent` for a subagent). After each model call an `event_msg` of type `token_count` gives the session's tokens so far
(`info.total_token_usage`) and the account's rate limits (`rate_limits.primary` and `.secondary`: the share used, the
window's length in minutes and when it resets). Input counts the cached input within it, and output the reasoning
within it. The same count can come twice, so each event adds what grew since the session's previous count.

Cockpit has no list price for Codex's models, so Codex use is shown in tokens and as a share of Codex's own weekly
limit. That share comes from the meter of the limit named `codex` (another, `codex_bengalfox`, always reads 0 %): the
meter moves in whole percents, and each rise is shared out over the calls since the rise before, by their tokens, so
use of the same account elsewhere counts on the calls here. Codex often resets the week early, to a new `resets_at`;
a week starts from 0 %, except the first one on record, which starts from its first reading. Sessions running at once
can read the meter a percent apart, so a week rises only past its highest reading.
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
# Readings of one week name the time it resets give or take a few seconds; weeks lie hours or days apart.
SAME_WEEK_SECONDS = 3600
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
    # The week each count's own line reported, by when it resets (epoch seconds); None without a reading.
    weeks: list[int | None] = field(default_factory=list)


class CodexIndex:
    def __init__(self, sessions_dir: Path) -> None:
        self.sessions_dir = sessions_dir
        self._lock = threading.Lock()
        self._files: dict[Path, Session] = {}
        # The latest weekly meter: {used, resets_at, plan, captured_at}.
        self._week: dict[str, Any] | None = None
        # Every reading of the weekly meter: (time, share used, resets_at in epoch seconds).
        self._readings: list[tuple[str, float, int]] = []
        # Each call's share of the weekly limit, per session file in the order of its `added`, worked out again
        # whenever a line adds a call or a reading.
        self._shares: dict[Path, list[float]] | None = None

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
            self._shares = None

    def _line(self, known: Session, entry: dict[str, Any]) -> None:
        payload, stamp = entry["payload"], str(entry["timestamp"])
        if entry.get("type") == "session_meta":
            source = payload.get("source") or ""
            # A subagent's session names its parent: {"subagent": {"thread_spawn": {"parent_thread_id": ...}}}.
            known.cwd, known.source = str(payload.get("cwd") or ""), source if isinstance(source, str) else "subagent"
            return
        if payload.get("type") != "token_count":
            return
        limits = payload.get("rate_limits") or {}
        weekly = [
            window for window in (limits.get("primary"), limits.get("secondary"))
            if limits.get("limit_id") == "codex" and window and window.get("window_minutes") == WEEK_MINUTES
        ]
        # Parsed before anything changes, so a line that does not parse leaves `added` and `weeks` in step.
        readings = [(stamp, float(window["used_percent"]), int(window["resets_at"])) for window in weekly]
        info = payload.get("info")
        if info:
            total = _tokens(info["total_token_usage"])
            # A count below the last one starts again from zero.
            grew = {kind: total[kind] - known.total[kind] for kind in KINDS}
            if any(value < 0 for value in grew.values()):
                grew = total
            if any(grew.values()):
                known.added.append((stamp, grew))
                known.weeks.append(readings[0][2] if readings else None)
                self._shares = None
            known.total = total
        for window, reading in zip(weekly, readings, strict=True):
            self._readings.append(reading)
            self._shares = None
            if self._week is None or stamp >= self._week["captured_at"]:
                self._week = {
                    "used": float(window["used_percent"]),
                    "resets_at": datetime.fromtimestamp(window["resets_at"], UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "plan": str(limits.get("plan_type") or ""), "captured_at": stamp,
                }

    def _week_shares(self) -> dict[Path, list[float]]:
        """Each call's share of the weekly limit, in percent: every rise of a week's meter shared out over that
        week's calls since its rise before, by their tokens. A call belongs to the week its own line reported, or,
        without a reading, to the week read last. Called under the lock."""
        if self._shares is not None:
            return self._shares
        shares = {path: [0.0] * len(session.added) for path, session in self._files.items()}
        # A call sorts before a reading of the same moment, since Codex reads the meter after the call, and of two
        # readings of the same moment the higher comes first, so the lower one adds nothing.
        events = sorted(
            [(stamp, 0, 0.0, path, at) for path, session in self._files.items() for at, (stamp, _) in enumerate(session.added)]
            + [(stamp, 1, -used, None, resets) for stamp, used, resets in self._readings],
            key=lambda event: event[:3])
        # Each week by when it first said it resets, since that jitters by seconds between readings.
        weeks: list[int] = []

        def week_of(resets: int) -> int:
            week = next((week for week in weeks if abs(week - resets) <= SAME_WEEK_SECONDS), None)
            if week is None:
                weeks.append(resets)
                return resets
            return week

        highest: dict[int, float] = {}
        pending: dict[int | None, list[tuple[Path, int]]] = {}
        latest: int | None = None
        for _, kind, minus, path, at in events:
            if path is not None:
                resets = self._files[path].weeks[at]
                pending.setdefault(week_of(resets) if resets is not None else latest, []).append((path, at))
                continue
            week, used = week_of(at), -minus
            latest = week
            if not highest:
                # The first reading on record: the calls before it count toward use from before the record.
                highest[week] = used
                pending = {}
                continue
            # A week first read here started from 0 %.
            rise = used - highest.get(week, 0.0)
            if rise <= 0:
                continue
            highest[week] = used
            calls = pending.pop(week, [])
            tokens = [self._files[path].added[at][1] for path, at in calls]
            weights = [grew["fresh"] + grew["cached"] + grew["output"] for grew in tokens]
            if sum(weights):
                for (path, at), weight in zip(calls, weights, strict=True):
                    shares[path][at] += rise * weight / sum(weights)
        self._shares = shares
        return shares

    def summary(self, since: datetime, now: datetime) -> dict[str, Any]:
        """The tokens counted since `since`, in total and per session (most first), and the latest weekly meter
        with its pace at `now`, as Claude's (usage.pace)."""
        start = since.strftime("%Y-%m-%dT%H:%M:%S")
        total, rows = dict.fromkeys(KINDS, 0), []
        with self._lock:
            shares = self._week_shares()
            for path, session in self._files.items():
                calls = [at for at, (stamp, _) in enumerate(session.added) if stamp >= start]
                if not calls:
                    continue
                tokens = {kind: sum(session.added[at][1][kind] for at in calls) for kind in KINDS}
                for kind in KINDS:
                    total[kind] += tokens[kind]
                rows.append({
                    "session_id": session.session_id, "cwd": session.cwd, "source": session.source,
                    "first": session.added[calls[0]][0], "last": session.added[calls[-1]][0], "calls": len(calls),
                    "tokens": tokens, "week_percent": round(sum(shares[path][at] for at in calls), 3),
                })
            week = self._week and dict(self._week)
            # Codex often resets its week early, so a period can span more than one of its weeks.
            weeks: list[int] = []
            for stamp, _, resets in self._readings:
                if stamp >= start and all(abs(each - resets) > SAME_WEEK_SECONDS for each in weeks):
                    weeks.append(resets)
        rows.sort(key=lambda row: (-row["week_percent"], -(row["tokens"]["fresh"] + row["tokens"]["cached"] + row["tokens"]["output"])))
        if week:
            left = (datetime.fromisoformat(week["resets_at"]) - now).total_seconds() / (WEEK_MINUTES * 60)
            # A week that reset since its last count has unknown use.
            if left <= 0:
                week |= {"used": None, "elapsed": None, "pace": None}
            else:
                elapsed = min(1.0, 1 - left)
                week |= {"elapsed": round(elapsed * 100), "pace": usage.pace(week["used"], elapsed)}
        return {"total": total, "calls": sum(row["calls"] for row in rows), "sessions": rows, "week": week,
                "week_percent": round(sum(row["week_percent"] for row in rows), 3), "weeks": len(weeks)}

    def hours(self, since: datetime) -> list[dict[str, Any]]:
        """Codex use per hour since `since`: its calls, tokens and share of the weekly limit, for the graph per day."""
        start = since.strftime("%Y-%m-%dT%H:%M:%S")
        per_hour: dict[str, dict[str, Any]] = {}
        with self._lock:
            shares = self._week_shares()
            for path, session in self._files.items():
                for at, (stamp, grew) in enumerate(session.added):
                    if stamp < start:
                        continue
                    hour = per_hour.setdefault(f"{stamp[:13]}:00:00Z", {"calls": 0, "tokens": dict.fromkeys(KINDS, 0), "week_percent": 0.0})
                    hour["calls"] += 1
                    hour["week_percent"] += shares[path][at]
                    for kind in KINDS:
                        hour["tokens"][kind] += grew[kind]
        return [{"hour": hour, **per_hour[hour], "week_percent": round(per_hour[hour]["week_percent"], 3)} for hour in sorted(per_hour)]
