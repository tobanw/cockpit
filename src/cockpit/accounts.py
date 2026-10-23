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
import threading
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any

from cockpit import resets, usage
from cockpit.config import MOUNTED_ENTRIES, SHARED_ENTRIES, Account

if TYPE_CHECKING:
    from collections.abc import Callable

    from cockpit.sessions import Session

log = logging.getLogger(__name__)

# The accounts whose folder is missing, logged once per process: before the setup that is the normal state.
_told_missing: set[str] = set()
# How long before a sign-in ends the page starts to say so.
SIGN_IN_WARNING = timedelta(days=3)
# A session counts whole toward its account's load while it works or within RECENT of its last change, and by
# OPEN_WEIGHT while it is not done and within OPEN of its last change, as it may well resume there (load).
RECENT = timedelta(hours=1)
OPEN = timedelta(days=1)
OPEN_WEIGHT = 0.25
# How long a new session picked for an account counts toward its load at most while the listing does not show it
# yet (Starts): longer than any listing takes, short enough that a start that failed soon stops counting.
STARTING = timedelta(minutes=5)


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


def load(account: Account, listed: list[Session], now: datetime) -> float:
    """How many sessions run on `account` for new work to share its room with (SPEC SESSION-17): the active and
    recently active ones whole, the other open ones in part (RECENT, OPEN, OPEN_WEIGHT)."""
    total = 0.0
    for session in listed:
        if session.account != account.name:
            continue
        age = now - datetime.fromisoformat(session.updated_at) if session.updated_at else OPEN
        if session.working_now or age < RECENT:
            total += 1
        elif session.state != "done" and age < OPEN:
            total += OPEN_WEIGHT
    return total


def loads(accounts: list[Account], listed: list[Session], now: datetime) -> dict[str, float]:
    """Each account's load (load) by account name."""
    return {account.name: load(account, listed, now) for account in accounts}


# What a pick reads: each account's usage reading (readings), the session listing, and the time.
Situation = tuple[dict[str, dict[str, Any] | None], list["Session"], datetime]


@dataclass(frozen=True)
class _Start:
    account: str
    at: datetime
    listed: frozenset[str]  # the session UUIDs the listing showed on the account at the pick


class Starts:
    """New sessions picked but not yet in the session listing, which count toward their account's load (pick): the
    listing a pick reads is up to sessions.CACHE_SECONDS old plus the time a listing takes. A pick counts until the
    listing shows a session on its account that it did not show at the pick, each such session ending one pick,
    oldest first, or for STARTING at most. Picks take turns and read the usage, the listing and the time
    (`situation`) in their turn, so starts that overlap see each other and each reads a listing no older than the one
    before."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._starts: list[_Start] = []
        # The sessions that ended a pick, with when: each ends no other, at this pick or a later one. Kept for
        # STARTING, as long as a pick it could end still counts.
        self._ended: dict[str, datetime] = {}

    def pick(
        self, accounts: list[Account], situation: Callable[[], Situation],
    ) -> tuple[Account, str]:
        with self._lock:
            found, listed, now = situation()
            self._ended = {session: at for session, at in self._ended.items() if now - at < STARTING}
            shown = {account.name: {s.session_id for s in listed if s.account == account.name} for account in accounts}
            waiting = []
            for start in self._starts:
                if now - start.at >= STARTING:
                    continue
                new = shown.get(start.account, set()) - start.listed - self._ended.keys()
                if new:
                    self._ended[min(new)] = now
                else:
                    waiting.append(start)
            self._starts = waiting
            counted = loads(accounts, listed, now)
            for start in self._starts:
                if start.account in counted:
                    counted[start.account] += 1
            account, why = pick(accounts, found, counted, now)
            self._starts.append(_Start(account.name, now, frozenset(shown[account.name])))
            return account, why


def pick(
    accounts: list[Account], found: dict[str, dict[str, Any] | None], loads: dict[str, float], now: datetime,
) -> tuple[Account, str]:
    """The account a new session or a one-shot call goes to, with the reason in words (usage.pick_key): one that
    holds a banked usage-limit reset that clears its week and expires, while it is at no limit and its 5-hour window
    is not near one, so the week is used up before the reset is lost; else the one with the most weekly room left
    per hour until its weekly reset for each of its sessions (usage.share, with the load by account name in
    `loads`), of those at no limit whose 5-hour window is not way over (near full, or over pace and on course to
    fill well before it resets, usage.room); then the same among those way over;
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
    account, room = min(rooms, key=lambda pair: usage.pick_key(pair[1], loads[pair[0].name]))
    if room.reset_ends is not None:
        ends = datetime.fromtimestamp(room.reset_ends, now.tzinfo)
        why = (f"it holds a banked usage-limit reset that expires at {ends:%Y-%m-%d %H:%M} UTC, so its week is used up"
               f" first; {room.per_hour:.2f} % of its week left per hour until its weekly reset")
    elif room.blocked_until is None:
        why = (f"{usage.share(room, loads[account.name]):.2f} % of its week per hour for a new session"
               f" ({room.per_hour:.2f} % left per hour until its weekly reset, over {loads[account.name]:g} running"
               " or recent sessions plus the new one)")
        if room.near:
            why += f"; every account at no limit has its 5-hour window way over, this one because {room.near}"
        else:
            skipped = [f"the {other.name} account's 5-hour window is way over: {other_room.near}" for other, other_room in rooms
                       if other_room.blocked_until is None and other_room.near]
            why += "; " + "; ".join(skipped) if skipped else "; the most of the accounts"
    elif room.banked:
        why = (f"every account is at a limit; this one holds {room.banked} banked usage-limit reset"
               f"{'s' if room.banked > 1 else ''} that end{'' if room.banked > 1 else 's'} it, to spend in Claude"
               " Code's limit dialog")
    else:
        free = datetime.fromtimestamp(room.blocked_until, now.tzinfo)
        why = f"every account is at a limit; this one's ends first, at {free:%Y-%m-%d %H:%M} UTC"
    return account, why


@dataclass(frozen=True)
class Problem:
    """Something wrong with what an account shares, for the page (SPEC SESSION-19): `text` says in plain words what
    is wrong, what it breaks and what to do; `detail` names the paths, one line each, and shows collapsed."""

    text: str
    detail: str


# Each shared entry in words: what it is, and what an account that stops sharing it loses. An entry it stopped
# sharing may be missing or a copy of its own, so the words say what no longer reaches it, not what it lacks.
SHARED_WORDS = {
    "projects": (
        "transcripts and memory notes",
        "A memory note saved on one account is missing on the other, and a session cannot be resumed or moved"
        " across.",
    ),
    "settings.json": (
        "settings",
        "Changes to your permission rules, auto-mode sentences and Cockpit's hooks no longer reach its sessions, so"
        " they may ask before calls you allowed, and their permission dialogs may not show on Cockpit.",
    ),
    "skills": ("skills", "Skills you add or change no longer reach its sessions."),
    "plugins": ("plugins", "Plugins you add or change no longer reach its sessions."),
    "agents": ("subagents", "Subagents you add or change no longer reach its sessions."),
    "statusline-command.sh": (
        "status line",
        "Its status line may stop reporting its usage; the Usage page and the account Cockpit picks for new sessions"
        f" then go by Cockpit's own reading, taken every {resets.EVERY_SECONDS // 60} minutes.",
    ),
}
# The fix, named in the details so the words stay plain.
SCRIPT = "Repair: scripts/second-account.sh in Cockpit's repo. It stops and says why on anything it cannot fix itself."


def link_problems(accounts: tuple[Account, ...]) -> list[Problem]:
    """What is wrong with what each account other than the default one shares, at most three problems per account:
    the entries it stopped sharing (a real file or folder, a link that points elsewhere, a missing one, or a mounted
    entry that is not a bind mount of its target), a mounted entry still reached through the link it replaced, and
    the entries that could not be checked. Only folders that exist are checked."""
    home = next(account for account in accounts if account.default)
    problems = []
    for account in accounts:
        if account.default:
            continue
        try:
            if not account.folder.is_dir():
                continue
        except OSError as exc:
            problems.append(unchecked(account, home, [f"Checking {account.folder} failed: {exc}"]))
            continue
        split, linked, failed = [], [], []
        for name in SHARED_ENTRIES:
            entry, target = account.folder / name, home.folder / name
            try:
                if name in MOUNTED_ENTRIES and entry.is_symlink() and entry.resolve() == target.resolve():
                    linked.append(f"{entry} is a link to {target}; it should be a bind mount of it (SPEC PERM-15).")
                    continue
                problem = entry_problem(account, name, entry, target)
            # RuntimeError: a link that loops (Path.resolve on Python 3.12).
            except (OSError, RuntimeError) as exc:
                failed.append(f"Checking {entry} failed: {exc}")
                continue
            if problem:
                split.append((name, problem))
        if split:
            # "your" before each, so "transcripts and memory notes" reads as one thing in the list.
            things = [f"your {SHARED_WORDS[name][0]}" for name, _ in split]
            listed = things[0] if len(things) == 1 else f"{', '.join(things[:-1])} and {things[-1]}"
            losses = " ".join(SHARED_WORDS[name][1] for name, _ in split)
            problems.append(Problem(
                f"The {account.name} account has stopped sharing {listed} with the {home.name} account."
                f" {losses} Ask a session to repair it with the script named in the details.",
                "\n".join([*(problem for _, problem in split), SCRIPT]),
            ))
        if linked:
            problems.append(Problem(
                f"Sessions on the {account.name} account ask you before every memory note they save, because they"
                " reach the shared transcripts folder through a link. Ask a session to mount the folder instead, with"
                " the script named in the details.",
                "\n".join([*linked, SCRIPT]),
            ))
        if failed:
            problems.append(unchecked(account, home, failed))
    return problems


def unchecked(account: Account, home: Account, failures: list[str]) -> Problem:
    return Problem(
        f"Cockpit could not check what the {account.name} account shares with the {home.name} account, so it cannot"
        " tell whether its sessions see your transcripts, memory notes, settings and skills. Ask a session to look"
        " into the error in the details.",
        "\n".join(failures),
    )


def entry_problem(account: Account, name: str, entry: Path, target: Path) -> str | None:
    """What is wrong with one shared entry of `account`, as a line for the details, or None when it is right."""
    if name in MOUNTED_ENTRIES:
        if bind_mount_of(entry, target):
            return None
        if entry.is_symlink():
            return f"{entry} links to {entry.readlink()}; it should be a bind mount of {target}."
        if entry.is_dir():
            return (
                f"{entry} is a folder of its own, not a bind mount of {target}. A mount that failed at boot, or the"
                f" moment the script swaps a link for the mount, leaves it so: the {account.name} account's sessions"
                " write there meanwhile, and the script moves what they wrote across. A mount of another folder looks"
                " the same here; the script stops on that one."
            )
        if entry.exists():
            return f"{entry} is a file; it should be a bind mount of {target}. Move it aside, then run the script."
        return f"{entry} is missing; the script mounts {target} there."
    if entry.is_symlink():
        if entry.resolve() != target.resolve():
            return f"{entry} links to {entry.readlink()}, not to {target}; point it back, then run the script."
        return None
    if entry.exists():
        return (
            f"{entry} is a real {'folder' if entry.is_dir() else 'file'}, not a link to {target}. Claude Code writes a"
            f" new file in place of a link when it rewrites one, so it may hold changes made on the {account.name}"
            f" account: merge them into {target}, remove it, then run the script."
        )
    return f"{entry} is missing; the script links it to {target}."


def bind_mount_of(entry: Path, target: Path) -> bool:
    """Whether `entry` is a real folder that is `target` itself, as a bind mount of it makes it."""
    return entry.is_dir() and not entry.is_symlink() and target.is_dir() and entry.samefile(target)
