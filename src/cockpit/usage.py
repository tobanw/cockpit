"""The user's Claude subscription usage: the rate-limit windows and the account (SPEC UI-12).

Claude Code hands its status line the account's rate limits after each API response.
The user's status line script (`~/.claude/statusline-command.sh`) saves the latest ones per
account to `~/.claude/rate-limits.json`, shared by every Claude instance on the devbox:

    {"accounts": {"sam@example.com": {
        "account": {"emailAddress", "displayName", "organizationName", "organizationType",
                    "organizationRateLimitTier", "billingType", "hasExtraUsageEnabled"},
        "rate_limits": {"five_hour": {"used_percentage", "resets_at"}, "seven_day": {...}},
        "captured_at": <unix seconds>, "session_id": "<uuid>", "config_dir": "<path>"}}}

`account` is the `oauthAccount` of the instance's `.claude.json`. A window Claude Code
leaves out (it does once a window has reset, until the next response) is missing.

Each window is shown as the share used and the share of the window that has passed,
coloured by pace exactly as the status line colours it.

The user alternates two accounts (SPEC UI-21): while one account's week is used up, the user works on
the other until it resets. The 7-day share passed then counts over a shorter span: from when the
used-up account last reported to the first reset ahead, this account's own or the used-up one's.
With both accounts signed in at once (SPEC SESSION-17) the rule still holds: while one account's week is
used up, all new work goes to the other, which must last until the first reset ahead. The status line
script applies the same rule, so the two keep agreeing.

Each record is labelled with the account folder signed in with its address (accounts.py), and carries
the room the picker weighs (room): when the week resets and how much of it is used, whether the 5-hour window
is way over, and until when a used-up window holds the account. Accounts come in the picker's order, the one new work goes to first.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from cockpit import accounts, resets
from cockpit.config import Account

log = logging.getLogger(__name__)

# Claude Code's window keys, in display order: (label, name, length in seconds).
WINDOWS = {"five_hour": ("5h", "5-hour", 5 * 3600), "seven_day": ("7d", "7-day", 7 * 86400)}
# A 5-hour window counts as way over for new work (Room.near) once it is this many percent used, or once it is over
# pace (the status line's red) and its use so far, kept up, fills it before FILLS_BY of it has passed.
FIVE_HOUR_NEAR = 90
FILLS_BY = 0.8
# A week this many percent used is nearly finished: new work goes to an account whose week is not, and the sessions
# already there use what is left (pick_key).
WEEK_NEAR_FULL = 95
PLAN_NAMES = {"claude_max": "Max", "claude_pro": "Pro", "claude_team": "Team", "claude_enterprise": "Enterprise"}


def _iso(seconds: float) -> str:
    return datetime.fromtimestamp(seconds, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def pace(used: float, elapsed_share: float) -> str:
    """How far use runs ahead of the clock, the status line's rule.

    lead = used% - elapsed%, against two thresholds that move linearly over the window:
    `under` (green) below +2 at the start to -5 at the end, `over` (red) above +20 to 0,
    `near` (orange) between them.
    """
    lead = used - elapsed_share * 100
    if lead > 20 - 20 * elapsed_share:
        return "over"
    if lead < 2 - 7 * elapsed_share:
        return "under"
    return "near"


def _bridge(email: str, week: dict[str, Any] | None, records: dict[str, Any], now: float) -> dict[str, Any] | None:
    """The span this account's week must last while another account's week is used up.

    It runs from when a session on the used-up account last reported (`session_at`, latest: the user moved
    to this one then; the week's start when none did) to the first reset ahead: this account's own, which
    brings a new week, or the used-up one's, when the user moves back. With several used up, the one that
    resets first counts. None when no other account is used up, or this account's week has no numbers.
    """
    if week is None or week["resets_at"] <= now:
        return None
    spent = [
        (other, record)
        for other, record in records.items()
        if other != email
        and (other_week := record["rate_limits"].get("seven_day")) is not None
        and float(other_week["used_percentage"]) >= 100
        and other_week["resets_at"] > now
    ]
    if not spent:
        return None
    other, record = min(spent, key=lambda pair: pair[1]["rate_limits"]["seven_day"]["resets_at"])
    other_resets = record["rate_limits"]["seven_day"]["resets_at"]
    week_start = week["resets_at"] - WINDOWS["seven_day"][2]
    start = week_start if record["session_at"] is None else max(week_start, record["session_at"])
    end = min(week["resets_at"], other_resets)
    if start >= end:
        return None
    return {"from": start, "until": end, "account": other, "account_resets_at": other_resets}


def _window(key: str, reported: dict[str, Any] | None, now: float, bridge: dict[str, Any] | None) -> dict[str, Any]:
    label, name, length = WINDOWS[key]
    window: dict[str, Any] = {
        "key": key, "label": label, "name": name, "used": None, "elapsed": None, "pace": None, "resets_at": None, "paced": None,
    }
    # A window that has reset since the numbers were saved has unknown use.
    if reported is None or reported["resets_at"] <= now:
        return window
    used = float(reported["used_percentage"])
    start, end = (bridge["from"], bridge["until"]) if bridge else (reported["resets_at"] - length, reported["resets_at"])
    elapsed_share = min(1.0, max(0.0, (now - start) / (end - start)))
    return window | {
        "used": round(used),
        "elapsed": round(elapsed_share * 100),
        "pace": pace(used, elapsed_share),
        "resets_at": _iso(reported["resets_at"]),
        "paced": bridge and {
            "from": _iso(bridge["from"]),
            "until": _iso(bridge["until"]),
            "account": bridge["account"],
            "account_resets_at": _iso(bridge["account_resets_at"]),
        },
    }


def _week_start(week: dict[str, Any] | None, now: float) -> float | None:
    """When the account's current 7-day window started. An account's windows follow one another without a gap
    (seen in October 2026: each reset at the same hour a week after the last, used or not), so a window that reset
    since its numbers were saved was followed by one that started at that reset. None without numbers."""
    if week is None:
        return None
    length = WINDOWS["seven_day"][2]
    resets = week["resets_at"]
    while resets <= now:
        resets += length
    return resets - length


def _plan(account: dict[str, Any]) -> str:
    name = PLAN_NAMES.get(account.get("organizationType") or "", account.get("organizationType") or "unknown plan")
    multiple = re.search(r"_(\d+x)$", account.get("organizationRateLimitTier") or "")
    return f"{name} {multiple[1]}" if multiple else name


@dataclass(frozen=True)
class Room:
    """An account's room for new work at one moment (SPEC SESSION-17)."""

    # The share of the week used (percent) and when the week resets (Unix seconds).
    week_used: float
    week_resets: float
    # The weekly share left (percentage points) per hour until the weekly window resets.
    per_hour: float
    # Unix seconds when the last of its used-up windows resets; None while no window is used up.
    blocked_until: float | None
    # Why a new session there would soon stop on its 5-hour limit, in words; "" when it would not: the window is way
    # over, near full (FIVE_HOUR_NEAR) or over pace and on course to fill well before it resets (FILLS_BY).
    near: str
    # Of its banked usage-limit resets (resets.spendable), how many would end its limit now: those that clear every
    # window at its limit. They add no room: spending one is the user's choice in Claude Code's limit dialog, so
    # they only rank an account first among those at a limit (pick_key). 0 while no window is at its limit.
    banked: int
    # Unix seconds when its soonest banked reset that clears its week expires (resets.expiring), while it is at no
    # limit and its 5-hour window is not near one; None otherwise. Such an account gets new work first, so its
    # week is used up before the reset is lost (pick_key).
    reset_ends: float | None


def room(record: dict[str, Any] | None, now: float, spendable: list[frozenset[str]], expiring: float | None) -> Room:
    """The room in an account's latest record. A window that has reset since the record counts as empty, and
    the week then runs to the reset after it (_week_start); an account with no record counts as a fresh week."""
    limits = record["rate_limits"] if record else {}
    length = WINDOWS["seven_day"][2]
    week = limits.get("seven_day")
    if week is None:
        used, resets = 0.0, now + length
    elif week["resets_at"] <= now:
        used, resets = 0.0, (_week_start(week, now) or now) + length
    else:
        used, resets = float(week["used_percentage"]), week["resets_at"]
    spent = {
        key: window["resets_at"] for key, window in limits.items()
        if window and float(window["used_percentage"]) >= 100 and window["resets_at"] > now
    }
    hours = max(resets - now, 60) / 3600
    five = limits.get("five_hour")
    near = five_near = ""
    if five and five["resets_at"] > now:
        five_used = float(five["used_percentage"])
        gone = min(1.0, max(0.0, 1 - (five["resets_at"] - now) / WINDOWS["five_hour"][2]))
        if five_used >= FIVE_HOUR_NEAR or (pace(five_used, gone) == "over" and five_used >= 100 * gone / FILLS_BY):
            near = five_near = f"its 5-hour window is {five_used:.0f} % used with {gone * 100:.0f} % of it gone"
    per_hour = max(0.0, 100 - used) / hours
    banked = sum(1 for clears in spendable if spent.keys() <= clears) if spent else 0
    return Room(
        week_used=used, week_resets=resets, per_hour=per_hour, blocked_until=max(spent.values()) if spent else None, near=near, banked=banked,
        reset_ends=None if spent or five_near else expiring,
    )


def pick_key(room: Room) -> tuple[int, int, float]:
    """Sorts accounts for new work, best first: one holding a banked reset that expires (Room.reset_ends), the
    soonest-expiring first, so its week is used up before the reset is lost; then those at no limit whose 5-hour
    window is not way over and whose week is not nearly finished (WEEK_NEAR_FULL), the soonest weekly reset first,
    so the week about to end is (almost) finished before its room is lost; then those whose week is nearly finished,
    then those whose 5-hour window is way over, each the soonest weekly reset first; then those at a limit: one with
    a banked reset first (the user can spend it in Claude Code's limit dialog), then by the earliest end of the
    limit."""
    if room.blocked_until is not None:
        return (4, 0 if room.banked else 1, room.blocked_until)
    if room.reset_ends is not None:
        return (0, 0, room.reset_ends)
    if room.near:
        return (3, 0, room.week_resets)
    return (2 if room.week_used >= WEEK_NEAR_FULL else 1, 0, room.week_resets)


def _folder_fields(email: str, folder: Account | None) -> dict[str, Any]:
    """The folder signed in with `email`: its name, its sign-in end and its banked resets; empty for none."""
    if folder is None:
        return {"folder": "", "sign_in_ends": None, "resets": None}
    signed_in_until = accounts.sign_in_expires(folder)
    return {"folder": folder.name, "sign_in_ends": signed_in_until and signed_in_until.isoformat(), "resets": resets.known(email)}


def latest(address: str, record: dict[str, Any] | None) -> dict[str, Any] | None:
    """The newest usage of the account signed in with `address`: the status line's record, or Cockpit's own
    reading of the usage endpoint (resets.reading) where that is newer, as it is while no session runs on the
    account. The endpoint's reading holds only the windows; the record's account and session stay. Either way
    `session_at` is when a session last reported (the record's `captured_at`), None before any did: the user's
    move away from a used-up account (_bridge) dates from then, not from Cockpit's last reading."""
    polled = resets.reading(address)
    session = {"session_at": record["captured_at"] if record is not None else None}
    if polled is None or (record is not None and record["captured_at"] >= polled["captured_at"]):
        return None if record is None else record | session
    return {"account": {}, "session_id": "", "config_dir": "", **(record or {}), **polled, **session}


def read(path: Path, now: datetime, in_use: list[Account]) -> dict[str, Any]:
    """The saved usage, each record labelled with the name of the folder in `in_use` signed in with its address
    (empty for a record no folder is signed in with now), that folder's sign-in end and its banked resets
    (resets.py). Each record is the account's newest usage (latest). A folder whose address has neither a record
    nor a reading yet gets one with unknown use and no report time. The accounts with a folder come first, in the
    order new work picks them (pick_key), then the others, reported most recently first."""
    folders = {address: account for account in in_use if (address := accounts.email(account))}
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        data = {"accounts": {}}
    except (OSError, ValueError) as exc:
        log.error("reading Claude usage from %s failed: %s", path, exc)
        return {"accounts": [], "error": f"{path} is unreadable: {exc}"}
    seconds = now.timestamp()
    listed = []
    keys: dict[str, tuple[int, int, float]] = {}
    try:
        saved = data["accounts"]
        # The file's order first, so records reported at the same moment keep it.
        emails = [*saved, *(email for email in folders if email not in saved)]
        records = {email: record for email in emails if (record := latest(email, saved.get(email))) is not None}
        for email, record in records.items():
            account = record["account"]
            limits = record["rate_limits"]
            bridges = {"five_hour": None, "seven_day": _bridge(email, limits.get("seven_day"), records, seconds)}
            week_start = _week_start(limits.get("seven_day"), seconds)
            room_now = room(record, seconds, resets.spendable(email, now), resets.expiring(email, now))
            keys[email] = pick_key(room_now)
            folder = folders.get(email)
            listed.append({
                "email": email,
                **_folder_fields(email, folder),
                "room_per_hour": round(room_now.per_hour, 3),
                "at_limit_until": room_now.blocked_until and _iso(room_now.blocked_until),
                "name": account.get("displayName") or "",
                "plan": _plan(account) if account else "",
                "organization": account.get("organizationName") or "",
                "extra_usage": bool(account.get("hasExtraUsageEnabled")),
                "captured_at": _iso(record["captured_at"]),
                "session_id": record["session_id"],
                "windows": [_window(key, limits.get(key), seconds, bridges[key]) for key in WINDOWS],
                "week_start": week_start and _iso(week_start),
            })
    except (KeyError, TypeError, AttributeError, ValueError) as exc:
        log.error("Claude usage in %s has an unexpected shape: %r", path, exc)
        return {"accounts": [], "error": f"{path} has an unexpected shape: {exc!r}"}
    for email, folder in folders.items():
        if email in records:
            continue
        room_now = room(None, seconds, resets.spendable(email, now), resets.expiring(email, now))
        keys[email] = pick_key(room_now)
        listed.append({
            "email": email,
            **_folder_fields(email, folder),
            "room_per_hour": round(room_now.per_hour, 3),
            "at_limit_until": None,
            "name": "",
            "plan": "",
            "organization": "",
            "extra_usage": False,
            "captured_at": None,
            "session_id": "",
            "windows": [_window(key, None, seconds, None) for key in WINDOWS],
            "week_start": None,
        })
    listed.sort(key=lambda entry: entry["captured_at"] or "", reverse=True)
    # Ties go to the earlier folder in `in_use`, as accounts.pick breaks them; a signed-out folder takes no new work
    # (accounts.usable), so it comes after the others.
    order = {email: index for index, email in enumerate(folders)}
    out = {email for email, account in folders.items() if accounts.signed_out(account, now)}
    listed.sort(key=lambda entry: (
        (0, entry["email"] in out, *keys[str(entry["email"])], order[str(entry["email"])])
        if entry["folder"] else (1, False, 0, 0, 0)
    ))
    return {"accounts": listed, "error": ""}
