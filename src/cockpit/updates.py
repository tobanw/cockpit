"""Keep Codex's CLI up to date on the devbox (SPEC SESSION-15).

Claude Code updates itself: its installer puts each release under ~/.local/share/claude/versions, and its daemon
restarts on the new one and moves its idle sessions over. Codex's app-server updates itself too, under
~/.codex/packages. Codex's CLI comes from npm (`npm install -g @openai/codex`, into the prefix ~/.npmrc names) and
stays on the version installed until someone updates it: on 2026-10-16 it was 0.159.2 from 30 Sep, with 0.163.0 out.

Once a day Cockpit installs the newest release that has been out for MIN_AGE, the guard npm's min-release-age gives
against a freshly published bad release (npm 10 on the devbox lacks that setting). A running Codex keeps its
version; each new run starts on the new one.
"""

from __future__ import annotations

import json
import logging
import re
import subprocess
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path

log = logging.getLogger(__name__)

CHECK_SECONDS = 24 * 60 * 60
PACKAGE = "@openai/codex"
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
