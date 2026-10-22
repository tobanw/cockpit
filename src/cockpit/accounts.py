"""The Claude accounts Cockpit runs sessions on, and which one new work goes to (SPEC SESSION-17).

Each account (config.ACCOUNTS) has a config folder of its own: its sign-in, background daemon, jobs folder and
`claude agents` list. Every `claude` Cockpit runs names its account: the default one with CLAUDE_CONFIG_DIR
unset, any other with CLAUDE_CONFIG_DIR set to its folder (claude_env). A session stays on the account it started
on, so its resumes, messages, stops and limit wakes run there; only a new session, or a one-shot `claude -p`,
picks one (pick).

The default account is always in use. Another one is in use once its folder holds a sign-in; until then Cockpit
runs everything on the default one, and the page says so when the folder exists without a sign-in (in_use).

What the accounts share lives in the default folder, linked from every other folder (config.SHARED_ENTRIES), or
for projects bind-mounted there (config.MOUNTED_ENTRIES). Claude Code replaces a file it rewrites instead of
writing through the link, so a link that became a real file or folder splits the account off: link_problems
finds that, and the page shows it.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from cockpit import resets, usage
from cockpit.config import MOUNTED_ENTRIES, SHARED_ENTRIES, Account

log = logging.getLogger(__name__)

# The accounts whose folder is missing, logged once per process: before the setup that is the normal state.
_told_missing: set[str] = set()
# How long before a sign-in ends the page starts to say so.
SIGN_IN_WARNING = timedelta(days=3)


def claude_env(account: Account) -> list[str]:
    """The `env` words that run a `claude` command on `account`, whatever Cockpit's own environment holds."""
    if account.default:
        return ["env", "-u", "CLAUDE_CONFIG_DIR"]
    return ["env", f"CLAUDE_CONFIG_DIR={account.folder}"]


def signed_in(account: Account) -> bool:
    return (account.folder / ".credentials.json").is_file()


def sign_in_expires(account: Account) -> datetime | None:
    """When the account's sign-in ends: Claude renews its access on its own until its refresh token expires,
    and after that every call fails until the user signs in again. None without a sign-in or an expiry. Only
    that one field of the sign-in file is read."""
    try:
        oauth = json.loads((account.folder / ".credentials.json").read_text()).get("claudeAiOauth")
    except FileNotFoundError:
        return None
    except (OSError, ValueError, AttributeError) as exc:
        # The type only: a decode error's text quotes the file's bytes, which hold the tokens.
        log.error("reading the %s account's sign-in expiry failed: %s", account.name, type(exc).__name__)
        return None
    expires = oauth.get("refreshTokenExpiresAt") if isinstance(oauth, dict) else None
    return datetime.fromtimestamp(expires / 1000, UTC) if isinstance(expires, (int, float)) else None


def sign_in_warnings(accounts: tuple[Account, ...], now: datetime) -> list[str]:
    """A line for the page for each signed-in account whose sign-in ends within SIGN_IN_WARNING (SPEC UI-37)."""
    lines = []
    for account in accounts:
        expires = sign_in_expires(account)
        if expires is None or expires - now > SIGN_IN_WARNING:
            continue
        when = "has ended" if expires <= now else f"ends {expires:%a %d %b %H:%M} UTC"
        command = "claude auth login" if account.default else f"CLAUDE_CONFIG_DIR={account.folder} claude auth login"
        lines.append(
            f"The {account.name} Claude account's sign-in {when}. Ask a session to sign it in again ({command}) and"
            " put the link on Cockpit."
        )
    return lines


def in_use(accounts: tuple[Account, ...], warnings: list[str]) -> list[Account]:
    """The accounts sessions run on: the default one, and each other one whose folder holds a sign-in. A folder
    without one adds a line to `warnings`, which the page shows; a missing folder is logged once."""
    used = []
    for account in accounts:
        if account.default or signed_in(account):
            used.append(account)
        elif account.folder.is_dir():
            warnings.append(
                f"The {account.name} Claude account's folder {account.folder} has no sign-in, so every session runs on"
                f" the other account. Sign in there: CLAUDE_CONFIG_DIR={account.folder} claude, then /login."
            )
        elif account.name not in _told_missing:
            _told_missing.add(account.name)
            log.warning("no folder %s for the %s Claude account; sessions run without it", account.folder, account.name)
    return used


def email(account: Account) -> str:
    """The address the account's folder is signed in with (its state file's `oauthAccount`); empty when the file
    is missing or names none."""
    try:
        state = json.loads(account.state.read_text())
    except FileNotFoundError:
        return ""
    except (OSError, ValueError) as exc:
        log.error("reading the %s account's state %s failed: %s", account.name, account.state, exc)
        return ""
    oauth = state.get("oauthAccount") if isinstance(state, dict) else None
    address = oauth.get("emailAddress") if isinstance(oauth, dict) else None
    return address if isinstance(address, str) else ""


def readings(accounts: list[Account], records_path: Path) -> dict[str, dict[str, Any] | None]:
    """Each account's newest usage by account name (usage.latest): its record from the status line's file
    (usage.py), or Cockpit's own reading of the usage endpoint where that is newer; None for an account with
    neither. The record is matched by the address the account's folder is signed in with, not by the record's
    `config_dir`: records from before 2026-10-19 say ~/.claude for both accounts, since both were signed in there
    in turn."""
    try:
        records = json.loads(records_path.read_text())["accounts"]
        if not isinstance(records, dict):
            raise TypeError(f"accounts is a {type(records).__name__}")
    except FileNotFoundError:
        records = {}
    except (OSError, ValueError, KeyError, TypeError) as exc:
        log.error("reading Claude usage from %s failed: %r", records_path, exc)
        records = {}
    found: dict[str, dict[str, Any] | None] = {}
    for account in accounts:
        address = email(account)
        record = records.get(address) if address else None
        found[account.name] = usage.latest(address, record if isinstance(record, dict) else None) if address else None
    return found


def pick(accounts: list[Account], found: dict[str, dict[str, Any] | None], now: datetime) -> tuple[Account, str]:
    """The account a new session or a one-shot call goes to, with the reason in words (usage.pick_key): one that
    holds a banked usage-limit reset that clears its week and expires, while it is at no limit and its 5-hour window
    is not near one, so the week is used up before the reset is lost; else the one with the most weekly room left
    per hour until its weekly reset, of those at no limit and not near one (a 5-hour
    window on pace to fill before it resets counts as near, usage.room); then the same among those near a limit;
    when all are at one, one with a banked usage-limit reset that ends its limit now, else the one free soonest. Its first turn then ends
    on the limit, and limits.sync continues it once that account has room, as for any session the limit stopped.
    Ties go to the earlier account in config.ACCOUNTS."""
    rooms = [
        (account, usage.room(
            found.get(account.name), now.timestamp(), resets.spendable(email(account), now),
            resets.expiring(email(account), now),
        ))
        for account in accounts
    ]
    account, room = min(rooms, key=lambda pair: usage.pick_key(pair[1]))
    if room.reset_ends is not None:
        ends = datetime.fromtimestamp(room.reset_ends, now.tzinfo)
        why = (f"it holds a banked usage-limit reset that expires at {ends:%Y-%m-%d %H:%M} UTC, so its week is used up"
               f" first; {room.per_hour:.2f} % of its week left per hour until its weekly reset")
    elif room.blocked_until is None:
        why = f"{room.per_hour:.2f} % of its week left per hour until its weekly reset"
        if room.near:
            why += f"; every account is near a limit, this one because {room.near}"
        else:
            skipped = [f"the {other.name} account is near a limit: {other_room.near}" for other, other_room in rooms
                       if other_room.blocked_until is None and other_room.near]
            why += "; " + "; ".join(skipped) if skipped else ", the most of the accounts"
    elif room.banked:
        why = (f"every account is at a limit; this one holds {room.banked} banked usage-limit reset"
               f"{'s' if room.banked > 1 else ''} that end{'' if room.banked > 1 else 's'} it, to spend in Claude"
               " Code's limit dialog")
    else:
        free = datetime.fromtimestamp(room.blocked_until, now.tzinfo)
        why = f"every account is at a limit; this one's ends first, at {free:%Y-%m-%d %H:%M} UTC"
    return account, why


def link_problems(accounts: tuple[Account, ...]) -> list[str]:
    """What is wrong with the shared links of each account other than the default one, in words: an entry that is
    a real file or folder, a link that points elsewhere, a missing one, or a mounted entry that is not a bind mount
    of its target. An entry that cannot be checked is a problem too. Only folders that exist are checked."""
    home = next(account for account in accounts if account.default).folder
    problems = []
    for account in accounts:
        if account.default:
            continue
        try:
            if not account.folder.is_dir():
                continue
        except OSError as exc:
            problems.append(f"Checking {account.folder} failed: {exc}")
            continue
        for name in SHARED_ENTRIES:
            entry, target = account.folder / name, home / name
            try:
                problem = entry_problem(account, name, entry, target)
            except OSError as exc:
                problem = f"Checking {entry} failed: {exc}"
            if problem:
                problems.append(problem)
    return problems


def entry_problem(account: Account, name: str, entry: Path, target: Path) -> str | None:
    """What is wrong with one shared entry of `account`, in words, or None when it is right."""
    if name in MOUNTED_ENTRIES:
        if bind_mount_of(entry, target):
            return None
        return (
            f"{entry} is not a bind mount of {target}, so Claude Code asks before every auto-memory write on the"
            f" {account.name} account: run scripts/second-account.sh"
        )
    if entry.is_symlink():
        if entry.resolve() != target.resolve():
            return f"{entry} links to {entry.readlink()}, not {target}"
        return None
    if entry.exists():
        return (
            f"{entry} is a real {'folder' if entry.is_dir() else 'file'}, not a link to {target}: the"
            f" {account.name} account no longer shares it"
        )
    return f"{entry} is missing: run scripts/second-account.sh"


def bind_mount_of(entry: Path, target: Path) -> bool:
    """Whether `entry` is a real folder that is `target` itself, as a bind mount of it makes it."""
    return entry.is_dir() and not entry.is_symlink() and target.is_dir() and entry.samefile(target)
