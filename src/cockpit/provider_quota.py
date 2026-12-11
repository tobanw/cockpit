"""A message to a session whose provider is out of quota waits, and the user picks on its task (SPEC SESSION-32).

Antigravity ("gemini") ends a turn it has no quota for with a notice ("⚠ Individual quota reached. … Resets in
82h42m33s.") and Codex fails one ("You've hit your usage limit. … try again at …"). Without this the message shows as
sent and nothing runs it. Claude's limit has its own recovery (limits.py).

A held message is queued with `waits_since` and `quota_hold`, the time its quota returns. `sync`, run by the poll,
- notes each notice and takes back the messages whose turn it ended before anything ran,
- releases a held message once its quota is back, so `delivery.waiting_due` sends it, and
- keeps one card on each task with held messages: hold (dismiss it; the default) or switch provider, which carries the
  task's conversation to another provider as a handover does (delivery._next_turn).

Delivery asks `held_until` before it sends, so a message to an exhausted session does not go at all. Antigravity has
separate quotas for its Gemini models and for its Claude and GPT models, so a session's model decides which counts.
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from cockpit import config, db, handovers, model_defaults, parts, patterns, rank, store

log = logging.getLogger(__name__)

ACTOR = "cockpit"
GEMINI = "Gemini Models"
OTHERS = "Claude and GPT models"
CODEX = "Codex"
# The card's need names the provider and when its quota returns; a second card for the same outage adds a number.
NEED = re.compile(r"^quota:(?P<provider>gemini|codex):(?P<resets>\d{8}T\d{4}Z)(?::\d+)?$")
# Two notices of one outage name times a few seconds apart; times further apart than this are another outage.
SAME_OUTAGE = timedelta(hours=2)
# A held message goes a moment after the stated reset, so it does not arrive just before the quota does.
AFTER_RESET = timedelta(minutes=1)
# A notice that names no time to try again.
UNKNOWN_WAIT = timedelta(hours=1)
# The notice is the whole of Antigravity's last line, so an agent that quotes it in a sentence is not one.
GEMINI_NOTICE = re.compile(
    r"(?:\A|\n)[ \t]*⚠ (?:Individual quota reached\.|[^\n]*?usage limit reached\.)[^\n]*? Resets in"
    r" (?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\.\s*\Z"
)
CODEX_NOTICE = re.compile(r"\AYou[’']ve hit your usage limit\.")
CODEX_UNTIL = re.compile(r"try again at (?:(\w{3}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}:\d{2} [AP]M)")
OUTAGES = "quota_outages"
# Marks a message whose session has it though its turn stopped part way, so it is not taken back again.
STOPPED = "; its turn stopped on the quota"
SINCE = "quota_hold_since"
CONTINUE = (
    "{provider}'s quota stopped your last turn part way, and Cockpit held this until it could run. Continue the task"
    " you were on from where it stopped."
)
OPEN_CARDS = f"SELECT s.* FROM steps s WHERE {store.OPEN} AND s.need LIKE 'quota:%'"
# What the provider itself last said of a quota, (provider, group, now) -> (read at, when it returns): a time to
# return means used up, none means there was room when read. None when it has said nothing.
Reading = Callable[[str, str, datetime], tuple[datetime | None, datetime | None] | None] | None


def readings(
    antigravity: Callable[[datetime], dict[str, Any]] | None, codex_until: Callable[[], datetime | None] | None
) -> Reading:
    """A Reading from Antigravity's limits (gemini_usage.Quota.read) and Codex's own answer about its account
    (codex.CodexAccount.quota_until: the reset of a used-up window, else the time it showed room)."""

    def read(provider: str, group: str, now: datetime) -> tuple[datetime | None, datetime | None] | None:
        if provider == "codex":
            until = codex_until() if codex_until is not None else None
            if until is None:
                return None
            return (None, until) if until > now else (until, None)
        if antigravity is None:
            return None
        figures = antigravity(now)
        captured = rank.parse_time(figures.get("captured_at"))
        windows = next(
            ([each["week"], each["five_hour"]] for each in figures.get("groups", []) if each["name"] == group), None
        )
        if windows is None or captured is None:
            return None
        full = [
            rank.parse_time(window["resets_at"]) for window in windows
            if window["used"] is not None and window["used"] >= 100 and window["resets_at"]
        ]
        return captured, max((each for each in full if each > now), default=None)

    return read


def returns_at(provider: str, text: str, at: datetime) -> datetime | None:
    """When the quota returns, for the text of a turn that ended at `at`; None when it is no quota notice."""
    if provider == "gemini":
        found = GEMINI_NOTICE.search(text)
        if found is None:
            return None
        days, hours, minutes, seconds = (int(each or 0) for each in found.groups())
        wait = timedelta(days=days, hours=hours, minutes=minutes, seconds=seconds)
        return at + (wait or UNKNOWN_WAIT)
    if CODEX_NOTICE.match(text) is None:
        return None
    found = CODEX_UNTIL.search(text)
    if found is None:
        return at + UNKNOWN_WAIT
    month, day, year, clock = found.groups()
    # Codex writes the time in this machine's zone, and leaves the date out when it is today or tomorrow.
    local = at.astimezone()
    try:
        date = datetime.strptime(f"{month} {day} {year}", "%b %d %Y").date() if month else local.date()
        until = datetime.combine(date, datetime.strptime(clock, "%I:%M %p").time()).astimezone()
    except ValueError:
        return at + UNKNOWN_WAIT
    if not month and until < local - timedelta(minutes=1):
        until += timedelta(days=1)
    return until.astimezone(UTC)


def model_group(provider: str, model: str) -> str:
    """Which of the provider's quotas a session on `model` uses."""
    if provider == "codex":
        return CODEX
    return OTHERS if model.startswith(("claude", "gpt")) else GEMINI


def _sessions(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    """Every Antigravity session and Codex thread, as {session_id, provider, name, model, state, detail, updated_at}."""
    return db.rows(conn.execute(
        "SELECT session_id, provider, name, model, state, detail, updated_at FROM acp_sessions WHERE provider = 'gemini'"
        " UNION ALL SELECT session_id, 'codex', name, '', state, detail, updated_at FROM codex_threads"
    ).fetchall())


def _session(conn: sqlite3.Connection, session_id: str) -> dict[str, Any] | None:
    return db.row(conn.execute(
        "SELECT session_id, provider, name, model FROM acp_sessions WHERE session_id = ? AND provider = 'gemini'"
        " UNION ALL SELECT session_id, 'codex', name, '' FROM codex_threads WHERE session_id = ?",
        (session_id, session_id),
    ).fetchone())


def _stale(conn: sqlite3.Connection, row: dict[str, Any]) -> bool:
    """The notice is left over: something wrote the session's row since its last turn ended, such as a change of
    model, or that turn is not recorded yet."""
    return conn.execute(
        "SELECT MAX(julianday(ended_at)) < julianday(?) FROM session_turns WHERE session_id = ?",
        (row["updated_at"], row["session_id"]),
    ).fetchone()[0] == 1


def _stopped(row: dict[str, Any]) -> tuple[datetime, datetime] | None:
    """(when, until when) for a session whose last turn ended on its quota."""
    if row["state"] == "working" or (row["provider"] == "codex" and row["state"] != "failed"):
        return None
    at = rank.parse_time(row["updated_at"])
    until = returns_at(row["provider"], row["detail"], at) if at is not None else None
    return None if until is None else (at, until)


def record_stops(conn: sqlite3.Connection) -> None:
    """Keep the newest notice of each quota, as a session's next turn writes over the one it showed."""
    kept = db.kv_get(conn, OUTAGES) or {}
    changed = False
    for row in _sessions(conn):
        stop = _stopped(row)
        if stop is None or _stale(conn, row):
            continue
        key = f"{row['provider']}|{model_group(row['provider'], row['model'])}"
        old = kept.get(key)
        if old is None or datetime.fromisoformat(old["at"]) < stop[0]:
            # A reading said there was room and the same outage stopped a turn again: readings are wrong about it.
            firm = old is not None and abs(datetime.fromisoformat(old["until"]) - stop[1]) < SAME_OUTAGE and (
                old.get("firm", False) or old.get("freed", False))
            kept[key] = {"at": stop[0].isoformat(), "until": stop[1].isoformat(), "firm": firm}
            changed = True
    if changed:
        db.kv_set(conn, OUTAGES, kept)


def _ran_since(conn: sqlite3.Connection, provider: str, group: str, at: datetime) -> bool:
    """A turn that began after the notice got an answer on this quota, so it is back."""
    table = "codex_threads" if provider == "codex" else "acp_sessions"
    model = "''" if provider == "codex" else "s.model"
    wanted = "" if provider == "codex" else " AND s.provider = 'gemini'"
    rows = conn.execute(
        f"SELECT t.reply, {model} AS model FROM session_turns t JOIN {table} s ON s.session_id = t.session_id"
        f" WHERE julianday(t.started_at) > julianday(?) AND t.reply != ''{wanted}",
        (at.isoformat(),),
    ).fetchall()
    return any(
        model_group(provider, row["model"]) == group and returns_at(provider, row["reply"], at) is None for row in rows
    )


def out_until(
    conn: sqlite3.Connection, provider: str, group: str, now: datetime, reading: Reading = None
) -> datetime | None:
    """When this quota returns, or None while it is not known to be used up. The newest evidence wins: a notice, a
    later turn that ran, or what the provider itself says of its limits."""
    record_stops(conn)
    kept = db.kv_get(conn, OUTAGES) or {}
    stop = kept.get(f"{provider}|{group}")
    at, until = (datetime.fromisoformat(stop["at"]), datetime.fromisoformat(stop["until"])) if stop else (None, None)
    if until is not None and (until + AFTER_RESET <= now or _ran_since(conn, provider, group, at)):
        at, until = None, None
    answer = reading(provider, group, now) if reading is not None else None
    if answer is None:
        return until
    captured, back = answer
    if at is not None and captured is not None and captured <= at:
        return until
    if back is not None:
        return back
    if stop is None or until is None:
        return None
    if stop.get("firm"):
        return until
    if not stop.get("freed"):
        db.kv_set(conn, OUTAGES, kept | {f"{provider}|{group}": stop | {"freed": True}})
    return None


def task_of(conn: sqlite3.Connection, message: dict[str, Any]) -> dict[str, Any] | None:
    """The task a message is about: the one it names, else the open one its session works for first."""
    if message["item_id"] is not None:
        return db.row(conn.execute("SELECT * FROM items WHERE id = ?", (message["item_id"],)).fetchone())
    return db.row(conn.execute(
        "SELECT * FROM items WHERE json_extract(sessions, '$[0]') = ? AND archived = 0"
        " AND COALESCE(stage, '') != 'done' ORDER BY id LIMIT 1",
        (message["session_id"],),
    ).fetchone())


def _ended(task: dict[str, Any]) -> bool:
    return bool(task["archived"]) or task["stage"] == "done"


def destination(conn: sqlite3.Connection, message: dict[str, Any]) -> tuple[str, str] | None:
    """The provider and quota a message to an existing task session would use; None for one nothing here holds: a new
    session, Claude or Grok, the sweeper, or a message that moves its session to another provider."""
    if message["session_id"] is None:
        return None
    session = _session(conn, message["session_id"])
    if session is None or session["name"] in store.SWEEP_SESSION_NAMES:
        return None
    provider = session["provider"]
    if message["provider"] is not None and message["provider"] != provider:
        return None
    model = (message["new_options"] or {}).get("model") or session["model"]
    return provider, model_group(provider, model)


def held_until(
    conn: sqlite3.Connection, message: dict[str, Any], now: datetime, reading: Reading = None
) -> datetime | None:
    """When the quota a message needs returns, while it is used up (SPEC SESSION-32); None lets it go. A message that
    is about no task has nowhere to ask and goes as before, and so does Cockpit's word on a task that has ended."""
    found = destination(conn, message)
    if found is None:
        return None
    task = task_of(conn, message)
    if task is None or (_ended(task) and message["author"] != "user"):
        return None
    return out_until(conn, *found, now, reading)


def said(moment: datetime, now: datetime) -> str:
    """`Mon 10:07pm`, in the user's time zone, with the date when that is a week or more away."""
    local = moment.astimezone(config.setup().timezone)
    day = f"{local:%a} {local.day} {local:%b}," if moment - now >= timedelta(days=6) else f"{local:%a}"
    return f"{day} {local.hour % 12 or 12}:{local:%M}{'am' if local.hour < 12 else 'pm'}"


def hold(conn: sqlite3.Connection, ids: list[int], until: datetime, now: datetime, was: str) -> None:
    """Keep messages waiting for the quota. `was` is the state they are held from; one that changed meanwhile, as a
    dismissed one has, stays as it is."""
    detail = f"Held: out of quota until {said(until, now)}."
    with db.transaction(conn):
        for message_id in ids:
            conn.execute(
                "UPDATE messages SET state = 'queued', via = NULL, sent_at = NULL, capacity_since = NULL,"
                " waits_since = COALESCE(waits_since, ?), quota_hold = ?, detail = ? WHERE id = ? AND state = ?"
                " AND dismissed_at IS NULL",
                (db.now_iso(), until.isoformat(), detail, message_id, was),
            )


def _codex_called(session_id: str, since: datetime) -> bool:
    """Whether the thread's own record holds a tool call made since `since`; True where there is no record to read,
    so that work is not repeated."""
    paths = handovers.codex_rollouts(session_id)
    if not paths:
        return True
    for line in max(paths, key=lambda path: path.stat().st_mtime).read_text().split("\n"):
        if '_call"' not in line:
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            continue  # a record cut short as it is written
        kind = (entry.get("payload") or {}).get("type", "")
        if entry.get("type") == "response_item" and kind.endswith("_call"):
            at = rank.parse_time(entry.get("timestamp"))
            if at is None or at >= since:
                return True
    return False


def _did_work(conn: sqlite3.Connection, session: dict[str, Any], turn: sqlite3.Row) -> bool:
    """The turn that ended on the notice got somewhere first: it said something else, or made a tool call."""
    reply = turn["reply"]
    if session["provider"] == "codex":
        words = reply.strip()
        if words and CODEX_NOTICE.match(words) is None:
            return True
        return _codex_called(session["session_id"], datetime.fromisoformat(turn["started_at"]))
    if GEMINI_NOTICE.sub("", reply).strip():
        return True
    calls = conn.execute(
        "SELECT 1 FROM acp_log WHERE session_id = ?1 AND json_extract(part, '$.kind') = 'call' AND id > ("
        " SELECT COALESCE(MAX(id), 0) FROM acp_log WHERE session_id = ?1"
        " AND json_extract(part, '$.kind') = 'instruction')",
        (session["session_id"],),
    ).fetchone()
    return calls is not None


def take_back_lost(conn: sqlite3.Connection, now: datetime, checkouts_dir: Path) -> None:
    """Hold again each message marked sent whose turn ended on the quota notice. Notices from before Cockpit began
    holding are left alone."""
    since = db.kv_get(conn, SINCE)
    if since is None:
        # Session times keep whole seconds.
        db.kv_set(conn, SINCE, now.replace(microsecond=0).isoformat())
        return
    for session in _sessions(conn):
        stop = _stopped(session)
        if stop is None or stop[0] < datetime.fromisoformat(since) or stop[1] + AFTER_RESET <= now:
            continue
        if session["name"] in store.SWEEP_SESSION_NAMES:
            continue
        try:
            _take_back(conn, session, stop[1], now, checkouts_dir)
        except Exception:  # one session's trouble must not stop the others being held, released and asked about
            log.exception("holding what session %s lost to its quota failed", session["session_id"])


def _take_back(
    conn: sqlite3.Connection, session: dict[str, Any], until: datetime, now: datetime, checkouts_dir: Path
) -> None:
    turns = conn.execute(
        "SELECT started_at, ended_at, reply FROM session_turns WHERE session_id = ?"
        " ORDER BY julianday(ended_at) DESC, id DESC LIMIT 2",
        (session["session_id"],),
    ).fetchall()
    if not turns or _stale(conn, session):
        return
    turn = turns[0]
    before = turns[1]["ended_at"] if len(turns) > 1 else None
    # The turn's messages were marked sent as it started; sent_at keeps whole seconds.
    lost = db.rows(conn.execute(
        "SELECT * FROM messages WHERE session_id = ?1 AND state = 'sent' AND dismissed_at IS NULL"
        " AND julianday(sent_at) >= julianday(?2) - 1.0 / 86400 AND julianday(sent_at) <= julianday(?3) + 60.0 / 86400"
        " AND (?4 IS NULL OR julianday(sent_at) >= julianday(?4) - 1.0 / 86400) ORDER BY id",
        (session["session_id"], turn["started_at"], turn["ended_at"], before),
    ).fetchall())
    lost = [
        each for each in lost
        if not each["detail"].endswith(STOPPED) and (task := task_of(conn, each)) is not None and not _ended(task)
    ]
    if not lost:
        return
    # A message that moved the task here has done that, and sending it again would move it twice.
    moved = any(
        conn.execute("SELECT 1 FROM session_handovers WHERE message_id = ?", (each["id"],)).fetchone()
        for each in lost
    )
    with db.transaction(conn):
        if moved or _did_work(conn, session, turn):
            # The session has the messages; only what is left of the turn waits.
            text = CONTINUE.format(provider=config.PROVIDER_NAMES[session["provider"]])
            task = task_of(conn, lost[0])
            assert task is not None  # `lost` keeps only messages with one
            target = {"item_id": task["id"], "session_id": session["session_id"]}
            ids = [store.create_message(conn, ACTOR, text, target, checkouts_dir)["id"]]
            conn.executemany(
                "UPDATE messages SET detail = detail || ? WHERE id = ?", [(STOPPED, each["id"]) for each in lost],
            )
            was = "queued"
        else:
            ids = [each["id"] for each in lost]
            was = "sent"
        hold(conn, ids, until, now, was)
        for message_id in ids:
            patterns.record(conn, "message.held", ACTOR, lost[0]["item_id"], None, None, {"message_id": message_id})
    log.info("held message(s) %s: %s had no quota for session %s", ids, session["provider"], session["session_id"])


def held(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    return db.rows(conn.execute(
        "SELECT * FROM messages WHERE state = 'queued' AND quota_hold IS NOT NULL ORDER BY id"
    ).fetchall())


def release(conn: sqlite3.Connection, now: datetime, reading: Reading) -> None:
    """Free each held message whose quota is back or that now goes elsewhere; `delivery.waiting_due` sends it. Cockpit's
    own word on a task that ended meanwhile is set aside unsent."""
    for message in held(conn):
        task = task_of(conn, message)
        if task is not None and _ended(task) and message["author"] != "user":
            store.dismiss_message(conn, message["id"], "the task ended while the message waited for quota", ACTOR)
            conn.execute("UPDATE messages SET quota_hold = NULL WHERE id = ?", (message["id"],))
            continue
        until = held_until(conn, message, now, reading)
        if until is None:
            # Its wait for a running turn starts now, so it does not cut that turn short (SPEC MSG-7).
            conn.execute(
                "UPDATE messages SET quota_hold = NULL, detail = '', waits_since = ?"
                " WHERE id = ? AND state = 'queued' AND quota_hold IS NOT NULL",
                (now.isoformat(timespec="seconds"), message["id"]),
            )
            log.info("message %s no longer waits for quota", message["id"])
        elif until.isoformat() != message["quota_hold"]:
            hold(conn, [message["id"]], until, now, "queued")


def _switching(conn: sqlite3.Connection, session_id: str, provider: str) -> bool:
    """The session's task is on its way to another provider."""
    return handovers.held(conn, session_id) or conn.execute(
        "SELECT 1 FROM messages WHERE session_id = ? AND provider IS NOT NULL AND provider != ?"
        " AND state IN ('queued', 'sending')", (session_id, provider),
    ).fetchone() is not None


def _owns(conn: sqlite3.Connection, message: dict[str, Any], item_id: int) -> bool:
    """The message's session does the task, so its conversation is the one to move."""
    return any(item["id"] == item_id for item in handovers.items(conn, message["session_id"]))


def available(conn: sqlite3.Connection, provider: str, now: datetime, reading: Reading) -> bool:
    """Whether `provider` has quota to take a task over, as far as Cockpit knows."""
    if provider == "gemini":
        return out_until(conn, "gemini", GEMINI, now, reading) is None
    if provider == "codex":
        return out_until(conn, "codex", CODEX, now) is None
    from cockpit import sweeper

    try:
        known = parts.provider_availability(conn, now)
        if known is None:
            known = sweeper._native_availability(now)
    except Exception:
        log.exception("reading provider availability failed; offering %s", provider)
        return True
    return known.get(provider) is not False


def targets(
    conn: sqlite3.Connection, source: str, providers: tuple[str, ...], now: datetime, reading: Reading
) -> list[str]:
    """The providers the card offers to switch to. Grok reports no quota and takes no handover."""
    return [
        each for each in ("claude", "codex", "gemini")
        if each != source and each in providers and available(conn, each, now, reading)
    ]


def _card_text(
    conn: sqlite3.Connection, messages: list[dict[str, Any]], provider: str, group: str, until: datetime,
    others: list[str], now: datetime,
) -> dict[str, Any]:
    name = config.PROVIDER_NAMES[provider]
    quota = f"{name}'s {group}" if provider == "gemini" else name
    back = said(until, now)
    yours = sum(each["author"] == "user" for each in messages)
    rest = len(messages) - yours
    waiting = " and ".join(part for part in (
        yours and f"{yours} message{'s' if yours > 1 else ''} of yours",
        rest and f"{rest} automatic one{'s' if rest > 1 else ''}",
    ) if part)
    body = (
        f"**Held:** {waiting} for this task. The session runs on **{quota}**, whose quota is used up until"
        f" **{back}**.\n\n**Hold** sends {'them' if len(messages) > 1 else 'it'} then."
    )
    if others:
        body += " **Switch** moves the task's conversation to the other provider and sends now."
    answers: list[dict[str, Any]] = [{"text": f"Hold until {back}", "closes": False, "action": "dismiss"}]
    answers += [
        {"text": f"Switch to {config.PROVIDER_NAMES[each]}", "closes": False, "action": f"switch:{each}"}
        for each in others
    ]
    ask = f"{name} is out of quota until {back}: hold this task, or switch provider?"
    return {
        "ask": ask[: store.TEXT_LIMITS["ask"]],
        "why": f"{'Your message waits' if yours else 'A check on this task waits'}; its session cannot run until then.",
        "body": body,
        "answers": answers,
    }


def ask(
    conn: sqlite3.Connection, providers: tuple[str, ...], now: datetime, reading: Reading
) -> None:
    """One card on each task with held messages, and none left on a task without."""
    waiting: dict[int, list[dict[str, Any]]] = {}
    for message in held(conn):
        task = task_of(conn, message)
        if task is not None and not _ended(task):
            waiting.setdefault(task["id"], []).append(message)
    cards: dict[int, dict[str, Any]] = {}
    for card in db.rows(conn.execute(OPEN_CARDS).fetchall()):
        if card["item_id"] in waiting and card["item_id"] not in cards:
            cards[card["item_id"]] = card
        elif store.running_step(conn) != card["id"]:
            # Nothing waits any more. A snoozed card cannot be withdrawn, so it closes.
            action = "done" if (rank.parse_time(card["snoozed_until"]) or now) > now else "withdraw"
            store.step_action(conn, card["id"], action, {}, ACTOR)
    for item_id, messages in waiting.items():
        try:
            _ask_on(conn, item_id, messages, cards.get(item_id), providers, now, reading)
        except (store.Invalid, store.Conflict) as exc:
            log.error("could not ask about the messages item %s holds for quota: %s", item_id, exc)


def _ask_on(
    conn: sqlite3.Connection, item_id: int, messages: list[dict[str, Any]], card: dict[str, Any] | None,
    providers: tuple[str, ...], now: datetime, reading: Reading,
) -> None:
    owned = [each for each in messages if each["session_id"] is not None and _owns(conn, each, item_id)]
    first = (owned or messages)[0]
    found = destination(conn, first)
    if found is None or _switching(conn, first["session_id"], found[0]):
        return
    provider, group = found
    until = datetime.fromisoformat(first["quota_hold"])
    need = f"quota:{provider}:{until.astimezone(UTC):%Y%m%dT%H%MZ}"
    if card is None:
        earlier = [
            (row, NEED.match(row["need"])) for row in db.rows(conn.execute(
                "SELECT need, status, withdrawn_at FROM steps WHERE item_id = ? AND need LIKE ?",
                (item_id, f"quota:{provider}:%"),
            ).fetchall())
        ]
        same = [
            row for row, match in earlier if match and abs(
                datetime.strptime(match["resets"], "%Y%m%dT%H%MZ").replace(tzinfo=UTC) - until
            ) < SAME_OUTAGE
        ]
        # The user already chose to hold through this outage.
        if any(row["status"] == "dismissed" for row in same):
            return
        done = sum(row["status"] == "done" for row in same)
        if done:
            need = f"{need}:{done + 1}"
    others = targets(conn, provider, providers, now, reading) if owned else []
    fields = _card_text(conn, messages, provider, group, until, others, now)
    if card is not None:
        need = card["need"]
        changed = {key: value for key, value in fields.items() if card[key] != value}
        # While the user's timer runs on the card, or it is with an agent, it stays as the user has it.
        if not changed or store.running_step(conn) == card["id"] or card["handoff_message_id"] is not None:
            return
        fields = changed
    else:
        yours = any(each["author"] == "user" for each in messages)
        fields |= {
            "score": 70 if yours else 50,
            "reasons": ["your message is waiting" if yours else "a check is waiting"],
        }
    result = store.upsert_step(conn, {"item_id": item_id, "need": need, **fields}, ACTOR)
    if card is None and result["skipped"] is None:
        log.info("put step %s: item %s holds messages for %s quota", result["step"]["id"], item_id, provider)


def sync(
    conn: sqlite3.Connection, providers: tuple[str, ...], now: datetime, reading: Reading, checkouts_dir: Path
) -> None:
    record_stops(conn)
    take_back_lost(conn, now, checkouts_dir)
    release(conn, now, reading)
    ask(conn, providers, now, reading)


def switch(
    conn: sqlite3.Connection, step_id: int, provider: str, providers: tuple[str, ...]
) -> dict[str, Any]:
    """The user's Switch on a quota card: the oldest held message of theirs, else of Cockpit's, takes the task to
    `provider` (delivery._next_turn), and the others follow it there once it has the conversation. Returns
    {message_id, detail} for the caller to deliver."""
    with db.transaction(conn):
        step = store.get_step(conn, step_id)
        match = NEED.match(step["need"])
        if match is None or step["status"] != "open" or step["withdrawn_at"]:
            raise store.Conflict("This card no longer asks about a held message.")
        if provider not in providers or provider == match["provider"] or provider not in ("claude", "codex", "gemini"):
            raise store.Invalid(f"this task cannot switch to {provider!r}")
        waiting = [
            each for each in held(conn)
            if (task := task_of(conn, each)) is not None and task["id"] == step["item_id"]
        ]
        if not waiting:
            raise store.Conflict("Nothing on this task waits for quota any more.")
        waiting = [each for each in waiting if _owns(conn, each, step["item_id"])]
        if not waiting:
            raise store.Conflict("The held messages go to a session that no longer does this task.")
        message = next((each for each in waiting if each["author"] == "user"), waiting[0])
        # An earlier switch that failed keeps its transfer, and only its own message can carry it out.
        earlier = handovers.status(conn, message["session_id"])
        if earlier is not None:
            kept = store.get_message(conn, earlier["message_id"])
            if earlier["session_id"] is not None or kept["state"] != "failed" or kept["dismissed_at"]:
                raise store.Conflict(
                    "An earlier change of agent for this session is unfinished. Retry its message, or pick Hold."
                )
            conn.execute("UPDATE messages SET state = 'queued' WHERE id = ?", (kept["id"],))
            message = kept
        picked, chosen = model_defaults.task_start(conn, provider, {key: None for key in store.START_OPTION_KEYS})
        picked, options = store.start_options(conn, picked, chosen)
        conn.execute(
            "UPDATE messages SET item_id = ?, provider = ?, new_options = ?, waits_since = NULL, quota_hold = NULL,"
            " detail = '' WHERE id = ?",
            (step["item_id"], picked, json.dumps(options) if options is not None else None, message["id"]),
        )
        store.step_action(conn, step_id, "done", {}, "user")
    name = config.PROVIDER_NAMES[provider]
    return {"message_id": message["id"], "detail": f"Moving this task to {name}."}
