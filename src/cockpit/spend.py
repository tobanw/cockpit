"""Claude use per session and per skill, priced at API list prices (SPEC SESSION-9).

Claude Code writes each session's conversation to `~/.claude/projects/<folder>/<session id>.jsonl`, and each
subagent's to `<session id>/subagents/agent-<id>.jsonl` beside it. Every API call is an assistant entry whose
`message.usage` counts its tokens: input read fresh, input written to the prompt cache (kept 5 minutes or an
hour), input read from the cache, and output. Claude Code writes one entry per content block of a reply, all with
the same message id, and a copy of a session repeats its history under the same ids, so each message id counts once.

A turn runs from one prompt to the next prompt of the same session: one typed, or sent by Cockpit or by another
session. Background-task notices, subagent hand-backs and a compaction's summary continue the turn they arrive in.
A subagent's calls count in its session's turn that was running when the subagent started. A skill counts the turns
that loaded it, with the Skill tool (in the session or one of its subagents) or as a typed command; a turn that
loaded several skills splits its use evenly between them.

Use is shown at API list prices and as a share of one account's weekly limit. About WEEK_LIST_USD of list-price use
filled one Max 20x account's 7-day limit in October 2026 (three stretches agreed within 10 %); measure it again
when the plan or the prices change. The user counts 400 % of a weekly limit, a month of one account, as the plan's
$200, so one percent is PLAN_USD_PER_PERCENT of plan money.

The index reads each transcript once and then only what was appended since, every REFRESH_SECONDS.
"""

from __future__ import annotations

import bisect
import json
import logging
import re
import threading
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

WEEK_LIST_USD = 2300.0
PLAN_USD_PER_PERCENT = 0.5
REFRESH_SECONDS = 60
# Transcripts last written longer ago than this are not read; the page asks for at most this many days.
HORIZON_DAYS = 35
# $ per million tokens, by a part of the model's name, tried in this order: (input, output, cache read).
# Writing to the cache costs 1.25 times input for 5 minutes and 2 times input for an hour.
PRICES = {
    "opus-5-5": (4.0, 20.0, 0.20),
    "sonnet-5-5": (2.0, 10.0, 0.20),
    "haiku-5-5": (0.10, 0.50, 0.01),
    "fable-5-1": (10.0, 50.0, 0.25),
    "fable-5": (10.0, 50.0, 0.25),
    "opus-5": (5.0, 25.0, 0.50),
    "sonnet-5": (2.0, 10.0, 0.20),
    "opus-4": (5.0, 25.0, 0.50),
    "haiku-4-5": (1.0, 5.0, 0.10),
}
# Prompts that continue the turn they arrive in rather than start one.
CONTINUES = (
    "<system-reminder", "<local-command", "Caveat:", "<task-notification", "<agent-message", "<bash-",
    "<artifact-content-authored-by-others", "This session is being continued", "<command-message",
)
PEER_PROMPT = "Another Claude session sent a message:"
COMMAND = re.compile(r"<command-name>/?([^<\s]+)</command-name>")
# Claude Code writes an assistant entry's message as {"model", "id", ..., "content", ..., "usage", ...} and its
# timestamp after the message. These read a call without parsing its content, which can run to megabytes; an entry
# laid out otherwise is parsed whole.
CALL_HEAD = re.compile(r'"message":\{"model":"([^"]*)","id":"([^"]*)"')
USAGE_KEY = '"usage":{"input_tokens":'
STAMP_KEY = '"timestamp":"'
SKILL_CALL = re.compile(r'"name":"Skill","input":\{"skill":"([^"]+)"')
DECODER = json.JSONDecoder()


KINDS = ("fresh", "cache_write", "cache_read", "output")


@dataclass
class Use:
    """Tokens of each kind and what they cost at list prices: input read fresh, input written to the cache, input
    read from the cache, output."""

    tokens: dict[str, int] = field(default_factory=lambda: dict.fromkeys(KINDS, 0))
    usd: dict[str, float] = field(default_factory=lambda: dict.fromkeys(KINDS, 0.0))
    calls: int = 0

    def add(self, other: Use, share: float) -> None:
        for kind in KINDS:
            self.tokens[kind] += round(other.tokens[kind] * share)
            self.usd[kind] += other.usd[kind] * share
        self.calls += round(other.calls * share)

    def as_dict(self) -> dict[str, Any]:
        usd = sum(self.usd.values())
        percent = usd / WEEK_LIST_USD * 100
        return {
            "tokens": dict(self.tokens), "usd_by_kind": {kind: round(value, 2) for kind, value in self.usd.items()},
            "calls": self.calls, "usd": round(usd, 2), "week_percent": round(percent, 2),
            "plan_usd": round(percent * PLAN_USD_PER_PERCENT, 2),
        }


@dataclass
class Turn:
    start: str
    skills: list[str] = field(default_factory=list)
    use: Use = field(default_factory=Use)


@dataclass
class Transcript:
    """What has been read of one transcript file so far."""

    session_id: str
    subagent: bool
    offset: int = 0
    title: str = ""  # the name the session was given, from its latest custom-title entry
    first_prompt: str = ""
    cwd: str = ""
    first: str = ""  # times of its first and last priced call
    last: str = ""
    turns: list[Turn] = field(default_factory=list)
    # A subagent's file counts as one block of use, with the skills it loaded, in the turn running when it started.
    use: Use = field(default_factory=Use)
    skills: list[str] = field(default_factory=list)


def price(model: str) -> tuple[float, float, float] | None:
    for part, prices in PRICES.items():
        if part in model:
            return prices
    return None


def call_use(usage: dict[str, Any], prices: tuple[float, float, float]) -> Use:
    write = usage.get("cache_creation") or {}
    write_5m = int(write.get("ephemeral_5m_input_tokens") or 0)
    write_1h = int(write.get("ephemeral_1h_input_tokens") or 0)
    if not write:
        write_5m = int(usage.get("cache_creation_input_tokens") or 0)
    fresh = int(usage.get("input_tokens") or 0)
    cache_read = int(usage.get("cache_read_input_tokens") or 0)
    output = int(usage.get("output_tokens") or 0)
    per_input, per_output, per_read = prices
    return Use(
        tokens={"fresh": fresh, "cache_write": write_5m + write_1h, "cache_read": cache_read, "output": output},
        usd={
            "fresh": fresh * per_input / 1e6, "cache_write": (write_5m * 1.25 + write_1h * 2) * per_input / 1e6,
            "cache_read": cache_read * per_read / 1e6, "output": output * per_output / 1e6,
        },
        calls=1,
    )


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(block.get("text", "") for block in content if isinstance(block, dict) and block.get("type") == "text")
    return ""


def prompt(entry: dict[str, Any]) -> tuple[bool, str, str | None]:
    """Whether a user entry starts a turn, its text, and the command it typed, if any."""
    text = _text((entry.get("message") or {}).get("content")).strip()
    if entry.get("isMeta"):
        return text.startswith(PEER_PROMPT), text, None
    command = COMMAND.search(text[:300])
    if command:
        return True, text, command.group(1)
    if not text or text.startswith(CONTINUES):
        return False, text, None
    return True, text, None


def _call(line: str) -> tuple[str, str, dict[str, Any], str, list[str]] | None:
    """An assistant entry's model, message id, usage, timestamp and Skill calls; None when it has no usage."""
    head = CALL_HEAD.search(line, 0, 400)
    at = line.find(USAGE_KEY)
    stamp_at = line.rfind(STAMP_KEY)
    if head and at > 0 and stamp_at > at:
        usage, _ = DECODER.raw_decode(line, at + len('"usage":'))
        stamp = line[stamp_at + len(STAMP_KEY):line.index('"', stamp_at + len(STAMP_KEY))]
        return head.group(1), head.group(2), usage, stamp, SKILL_CALL.findall(line) if '"name":"Skill"' in line else []
    entry = json.loads(line)
    message = entry.get("message") or {}
    if not message.get("usage") or not message.get("id"):
        return None
    skills = [
        str((block.get("input") or {}).get("skill") or "")
        for block in message.get("content") or []
        if isinstance(block, dict) and block.get("type") == "tool_use" and block.get("name") == "Skill"
    ]
    return (str(message.get("model") or ""), str(message["id"]), message["usage"], str(entry.get("timestamp") or ""),
            [skill for skill in skills if skill])


class SpendIndex:
    def __init__(self, projects_dir: Path) -> None:
        self.projects_dir = projects_dir
        self._lock = threading.Lock()
        self._files: dict[Path, Transcript] = {}
        self._seen: set[str] = set()
        self.unpriced: set[str] = set()
        self.ready_at: str | None = None

    def refresh(self, now: datetime) -> None:
        """Read what was appended to every transcript written within HORIZON_DAYS."""
        oldest = (now - timedelta(days=HORIZON_DAYS)).timestamp()
        for path in self.projects_dir.glob("**/*.jsonl"):
            try:
                stat = path.stat()
            except OSError:
                continue
            if stat.st_mtime < oldest:
                continue
            known = self._files.get(path)
            if known is not None and stat.st_size == known.offset:
                continue
            try:
                self._read(path, known, stat.st_size)
            except OSError as exc:
                log.error("reading %s for Claude use failed: %s", path, exc)
        self.ready_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")

    def _read(self, path: Path, known: Transcript | None, size: int) -> None:
        if known is None:
            parts = path.relative_to(self.projects_dir).parts
            subagent = "subagents" in parts
            known = Transcript(session_id=parts[1] if subagent else path.stem, subagent=subagent)
        if size < known.offset:
            log.error("%s shrank from %d to %d bytes; Claude use keeps what it read", path, known.offset, size)
            known.offset = size
        with path.open("rb") as handle:
            handle.seek(known.offset)
            for raw in handle:
                # A line still being written is read on the next refresh.
                if not raw.endswith(b"\n"):
                    break
                with self._lock:
                    try:
                        self._line(known, raw.decode("utf-8", errors="replace"))
                    except (ValueError, KeyError, TypeError) as exc:
                        # Claude Code sometimes writes two entries into one line; that line's call is not counted.
                        log.warning("%s at byte %d is not one transcript entry, skipped: %s", path, known.offset, exc)
                    known.offset += len(raw)
        with self._lock:
            self._files[path] = known

    def _line(self, known: Transcript, line: str) -> None:
        if '"type":"assistant"' in line:
            if USAGE_KEY in line:
                self._assistant(known, line)
            return
        if '"type":"custom-title"' in line:
            known.title = str(json.loads(line).get("customTitle") or "")
            return
        if known.subagent or '"type":"user"' not in line or '"type":"tool_result"' in line:
            return
        entry = json.loads(line)
        if entry.get("type") != "user" or entry.get("isSidechain"):
            return
        if not known.cwd and entry.get("cwd"):
            known.cwd = str(entry["cwd"])
        starts, text, command = prompt(entry)
        stamp = str(entry.get("timestamp") or "")
        if starts and stamp:
            known.first_prompt = known.first_prompt or text[:200]
            known.turns.append(Turn(start=stamp, skills=[command] if command else []))

    def _assistant(self, known: Transcript, line: str) -> None:
        call = _call(line)
        if call is None:
            return
        model, message_id, usage, stamp, skills = call
        loaded = known.skills if known.subagent else (known.turns[-1].skills if known.turns else [])
        for skill in skills:
            if skill not in loaded:
                loaded.append(skill)
        if model.startswith("<") or message_id in self._seen:
            return
        self._seen.add(message_id)
        prices = price(model)
        if prices is None:
            if model not in self.unpriced:
                log.error("no price for Claude model %r; its calls count as $0", model)
                self.unpriced.add(model)
            return
        use = call_use(usage, prices)
        known.first = known.first or stamp
        known.last = max(known.last, stamp)
        if known.subagent:
            known.use.add(use, 1)
            return
        if not known.turns:
            known.turns.append(Turn(start=stamp))
        known.turns[-1].use.add(use, 1)

    def _sessions(self) -> dict[str, list[Transcript]]:
        """Each session's transcripts, its own first: a session resumed in a new folder has two."""
        sessions: dict[str, list[Transcript]] = {}
        for transcript in self._files.values():
            sessions.setdefault(transcript.session_id, []).append(transcript)
        for transcripts in sessions.values():
            transcripts.sort(key=lambda transcript: (transcript.subagent, not transcript.title))
        return sessions

    @staticmethod
    def _turns(transcripts: list[Transcript]) -> list[Turn]:
        """A session's turns, each with the use and skills of the subagents that started in it."""
        own = sorted((turn for transcript in transcripts if not transcript.subagent for turn in transcript.turns),
                     key=lambda turn: turn.start)
        turns = [Turn(start=turn.start, skills=list(turn.skills)) for turn in own]
        for turn, source in zip(turns, own):
            turn.use.add(source.use, 1)
        starts = [turn.start for turn in turns]
        for sub in sorted((t for t in transcripts if t.subagent and t.use.calls), key=lambda t: t.first):
            at = bisect.bisect_right(starts, sub.first) - 1
            if at < 0:
                # A subagent whose session's prompts were not read (written before HORIZON_DAYS) starts a turn.
                turns.insert(0, Turn(start=sub.first))
                starts.insert(0, sub.first)
                at = 0
            turns[at].use.add(sub.use, 1)
            turns[at].skills.extend(skill for skill in sub.skills if skill not in turns[at].skills)
        return turns

    def summary(self, now: datetime, days: int) -> dict[str, Any]:
        """Use of the turns started in the last `days` days: in total, per session, per skill, and per hour."""
        since = (now - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%S")
        total, per_skill, per_hour = Use(), {}, {}
        skill_turns: dict[str, int] = {}
        skill_sessions: dict[str, set[str]] = {}
        rows = []
        with self._lock:
            for session_id, transcripts in self._sessions().items():
                session_use, session_turns = Use(), 0
                for turn in self._turns(transcripts):
                    if turn.start < since or not turn.use.calls:
                        continue
                    session_use.add(turn.use, 1)
                    session_turns += 1
                    for skill in turn.skills or [""]:
                        per_skill.setdefault(skill, Use()).add(turn.use, 1 / max(1, len(turn.skills)))
                        skill_turns[skill] = skill_turns.get(skill, 0) + 1
                        skill_sessions.setdefault(skill, set()).add(session_id)
                    per_hour.setdefault(turn.start[:13] + ":00:00Z", Use()).add(turn.use, 1)
                if not session_use.calls:
                    continue
                total.add(session_use, 1)
                own = transcripts[0]
                rows.append({
                    "session_id": session_id, "title": own.title, "first_prompt": own.first_prompt, "cwd": own.cwd,
                    "first": min(transcript.first for transcript in transcripts if transcript.first),
                    "last": max(transcript.last for transcript in transcripts),
                    "turns": session_turns, "use": session_use.as_dict(),
                })
        rows.sort(key=lambda row: -row["use"]["usd"])
        skills = sorted(
            (
                {"skill": skill, "turns": skill_turns[skill], "sessions": len(skill_sessions[skill]), "use": use.as_dict()}
                for skill, use in per_skill.items()
            ),
            key=lambda row: -row["use"]["usd"],
        )
        return {
            "ready_at": self.ready_at, "days": days, "since": since + "Z", "total": total.as_dict(), "sessions": rows,
            "skills": skills, "hours": [{"hour": hour, "use": per_hour[hour].as_dict()} for hour in sorted(per_hour)],
            "unpriced_models": sorted(self.unpriced), "week_list_usd": WEEK_LIST_USD,
            "plan_usd_per_percent": PLAN_USD_PER_PERCENT,
        }

    def per_session(self) -> dict[str, dict[str, Any]]:
        """Every session's use over all its transcripts hold, for the Sessions panel."""
        result = {}
        with self._lock:
            for session_id, transcripts in self._sessions().items():
                use = Use()
                for transcript in transcripts:
                    use.add(transcript.use, 1)
                    for turn in transcript.turns:
                        use.add(turn.use, 1)
                if use.calls:
                    result[session_id] = use.as_dict()
        return result


def refresh_forever(index: SpendIndex) -> None:
    while True:
        started = time.monotonic()
        try:
            index.refresh(datetime.now(UTC))
        except Exception:
            log.exception("counting Claude use from the transcripts failed")
        log.info("Claude use counted in %.1f s", time.monotonic() - started)
        time.sleep(REFRESH_SECONDS)
