"""Keep Codex's CLI up to date on the devbox, and notice when it or Claude Code falls behind (SPEC SESSION-15).

Claude Code updates itself: its installer puts each release under ~/.local/share/claude/versions, and its daemon
restarts on the new one and moves its idle sessions over. Codex's app-server updates itself too, under
~/.codex/packages. Codex's CLI comes from npm (`npm install -g @openai/codex`, into the prefix ~/.npmrc names) and
stays on the version installed until someone updates it: on 2026-10-16 it was 0.159.2 from 30 Sep, with 0.163.0 out.

Once a day Cockpit installs the newest release that has been out for MIN_AGE, the guard npm's min-release-age gives
against a freshly published bad release (npm 10 on the devbox lacks that setting). A running Codex keeps its
version; each new run starts on the new one.

Either updater can stop without anyone seeing it, so once a day Cockpit also checks both against their newest releases
and wakes the sweeper when one has stayed behind, or could not be checked, for a day (`behind`, `record_behind`):
Claude Code against the release its channel serves, Codex's CLI against the newest release out for MIN_AGE.
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
import subprocess
import urllib.request
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from cockpit import db, patterns

log = logging.getLogger(__name__)

CHECK_SECONDS = 24 * 60 * 60
PACKAGE = "@openai/codex"
# The native installer's link to the release it runs, ~/.local/share/claude/versions/<version>.
CLAUDE_BIN = Path.home() / ".local" / "bin" / "claude"
# Under it, each channel names the version Claude Code's own updater installs.
CLAUDE_CHANNEL_URL = "https://downloads.claude.ai/claude-code-releases"
CLAUDE_SETTINGS = Path.home() / ".claude" / "settings.json"
GRACE = timedelta(days=1)
PACKAGE_JSON = Path.home() / ".local" / "lib" / "node_modules" / "@openai" / "codex" / "package.json"
MIN_AGE = timedelta(days=3)
NPM_TIMEOUT_SECONDS = 600
# A release, not a prerelease such as 0.164.0-alpha.1.
RELEASE = re.compile(r"^\d+\.\d+\.\d+$")

Runner = Callable[[list[str]], subprocess.CompletedProcess[str]]


def run_npm(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(args, capture_output=True, text=True, timeout=NPM_TIMEOUT_SECONDS, check=False)


def newest_ready(published: dict[str, str], now: datetime) -> str | None:
    """The newest release (by publish time) out for MIN_AGE; `published` is `npm view <package> time`."""
    ready = [
        (datetime.fromisoformat(when), version) for version, when in published.items()
        if RELEASE.match(version) and datetime.fromisoformat(when) <= now - MIN_AGE
    ]
    return max(ready)[1] if ready else None


def installed_version(package_json: Path) -> str:
    return json.loads(package_json.read_text(encoding="utf-8"))["version"]


def _npm(run: Runner, args: list[str]) -> str:
    result = run(["npm", *args])
    if result.returncode != 0:
        raise RuntimeError(f"`npm {' '.join(args)}` exited {result.returncode}: {result.stderr.strip()[-500:]}")
    return result.stdout


def update_codex(run: Runner, package_json: Path, now: datetime) -> str | None:
    """Install the newest ready release when it is newer than the one installed; returns it, or None when the
    installed one is current or Codex's CLI was not installed with npm here (on a Mac it can come with the ChatGPT
    or Codex app, which updates it), so there is nothing for npm to update."""
    if not package_json.is_file():
        log.info("Codex's CLI is not installed with npm at %s; leaving its updates to how it was installed",
                 package_json.parent)
        return None
    published = json.loads(_npm(run, ["view", PACKAGE, "time", "--json"]))
    target = newest_ready(published, now)
    if target is None:
        raise RuntimeError(f"npm lists no release of {PACKAGE} out for {MIN_AGE.days} days")
    installed = installed_version(package_json)
    if installed == target or (installed in published and published[installed] >= published[target]):
        return None
    _npm(run, ["install", "--global", f"{PACKAGE}@{target}"])
    now_installed = installed_version(package_json)
    if now_installed != target:
        raise RuntimeError(f"`npm install` of {PACKAGE}@{target} finished, but {now_installed} is installed")
    log.info("updated Codex's CLI from %s to %s", installed, target)
    return target


def fetch_text(url: str) -> str:
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read().decode().strip()


def claude_channel(settings: Path) -> str:
    """The release channel Claude Code's updater follows: `autoUpdatesChannel` in its settings, else latest."""
    if not settings.is_file():
        return "latest"
    return json.loads(settings.read_text(encoding="utf-8")).get("autoUpdatesChannel", "latest")


def version_key(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.split("."))


def claude_behind(fetch: Callable[[str], str], claude_bin: Path, settings: Path) -> tuple[str, str] | None:
    """(installed version, sentence) when Claude Code's release channel serves a newer release than the one installed; None when
    it is current or was not installed with the native installer, whose updater this checks."""
    if not claude_bin.is_symlink():
        return None
    target = claude_bin.resolve()
    if target.parent.name != "versions" or target.parent.parent.name != "claude":
        return None
    if not target.is_file():
        raise RuntimeError(f"{claude_bin} links to {target}, which is missing")
    installed = target.name
    channel = claude_channel(settings)
    newest = fetch(f"{CLAUDE_CHANNEL_URL}/{channel}")
    if not RELEASE.match(newest) or not RELEASE.match(installed):
        raise RuntimeError(f"cannot compare the installed {installed[:80]!r} with the {channel} channel's {newest[:80]!r}")
    if version_key(installed) >= version_key(newest):
        return None
    return (
        installed,
        (f"Claude Code on this machine is {installed}, but its {channel} channel serves {newest} and its own updater"
         f" has not installed it for a day. If `claude --version` still says {installed}, run `claude update`."),
    )


def codex_behind(run: Runner, package_json: Path, now: datetime) -> tuple[str, str] | None:
    """(installed version, sentence) when Codex's CLI is older than the newest release out for MIN_AGE, which update_codex installs;
    None when it is current or was not installed with npm here."""
    if not package_json.is_file():
        return None
    published = json.loads(_npm(run, ["view", PACKAGE, "time", "--json"]))
    target = newest_ready(published, now)
    installed = installed_version(package_json)
    if target is None or installed not in published:
        raise RuntimeError(f"npm lists no release of {PACKAGE} out for {MIN_AGE.days} days, or not the installed {installed}")
    if installed == target or published[installed] >= published[target]:
        return None
    return (
        installed,
        (f"Codex's CLI on this machine is {installed}, but {target} has been out since {published[target][:10]}"
         f" and Cockpit's daily update has not installed it for a day. If `codex --version` still says {installed},"
         f" run `npm install --global {PACKAGE}@{target}`; Cockpit's log says why its own update failed."),
    )


def behind(
    run: Runner, fetch: Callable[[str], str], claude_bin: Path, settings: Path, package_json: Path, now: datetime
) -> list[tuple[str, str | None, str]]:
    """(tool, installed version, sentence) for each tool that is behind or could not be checked, so a check that
    fails is seen too; the version is None when the check failed."""
    problems = []
    for key, tool, check, by_hand in (
        ("claude", "Claude Code", lambda: claude_behind(fetch, claude_bin, settings),
         "`claude update` installs a newer release if its channel has one"),
        ("codex", "Codex's CLI", lambda: codex_behind(run, package_json, now),
         f"compare `codex --version` with `npm view {PACKAGE} version`"),
    ):
        try:
            found = check()
            problem = None if found is None else (key, *found)
        except Exception as exc:
            log.exception("checking %s's version failed", tool)
            problem = (key, None, (f"Cockpit could not check whether {tool} is up to date for a day ({exc})."
                                        f" Check by hand: {by_hand}."))
        if problem is not None:
            problems.append(problem)
    return problems


def record_behind(conn: sqlite3.Connection, problems: list[tuple[str, str | None, str]], now: datetime) -> None:
    """Record `tools.behind`, which wakes the sweeper (sweeper.unseen_changes), for each tool the checks have found
    behind or unable to check for GRACE on the same installed version: an updater's normal lag, a release the channel
    just started serving or a passing network failure clears by the next day's check, and a tool whose version
    changed was updated, so its day starts again. A failed check says nothing of the version and keeps the day going.
    A problem that lasts is recorded again once a day, since a wake-up lists only the latest changes; the checks at
    each restart in between repeat nothing."""
    noted = db.kv_get(conn, "tools_behind") or {}
    current: dict[str, dict[str, Any]] = {}
    with db.transaction(conn):
        for tool, installed, problem in problems:
            seen: dict[str, Any] | None = noted.get(tool)
            if seen is None or (installed is not None and seen["installed"] not in (None, installed)):
                seen = {"since": now.isoformat(), "recorded": None, "installed": installed}
            seen["installed"] = installed or seen["installed"]
            recorded = seen["recorded"]
            lasted = datetime.fromisoformat(seen["since"]) <= now - GRACE
            if lasted and (recorded is None or datetime.fromisoformat(recorded) <= now - GRACE):
                patterns.record(conn, "tools.behind", "cockpit", None, None, None, {"problem": problem})
                seen["recorded"] = now.isoformat()
            current[tool] = seen
        db.kv_set(conn, "tools_behind", current)
