"""Where Cockpit keeps its files and how it is reached.

What differs between installs (SPEC SCOPE-5) is in one setup file, CONFIG_DIR/setup.toml:
the user's name, the Google account that may sign in, the page's address, the folders
Cockpit works in, the commands it shows, the user's timezone and the team the morning
briefing follows. Every key is required; a missing file or key stops Cockpit at start
with an error that names it. `docs/setup.example.toml` shows every key.
"""

from __future__ import annotations

import functools
import os
import sys
import tomllib
from dataclasses import dataclass, fields
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

HOME = Path.home()
DATA_DIR = HOME / ".local" / "share" / "cockpit"
DB_PATH = DATA_DIR / "cockpit.db"
BACKUP_DIR = DATA_DIR / "backups"
BACKUP_KEEP_DAYS = 14
CONFIG_DIR = HOME / ".config" / "cockpit"
TOKEN_PATH = CONFIG_DIR / "token"
LOCAL_LOGIN_PATH = CONFIG_DIR / "local-login-token"
COOKIE_KEY_PATH = CONFIG_DIR / "cookie-key"
GOOGLE_CLIENT_PATH = CONFIG_DIR / "google-oauth-client.json"
SETUP_PATH = CONFIG_DIR / "setup.toml"
LISTEN_HOST = "127.0.0.1"
LISTEN_PORT = 8790
API_BASE = f"http://{LISTEN_HOST}:{LISTEN_PORT}"
# Each live Claude Code session listens on <pid>.sock here.
SOCKETS_DIR = (Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")) / "cc-socks"
               if sys.platform == "linux" else Path(f"/tmp/cc-socks-{os.getuid()}"))
SWEEP_PROMPT = (
    "Use the cockpit skill, read its references/sweep.md, and run a full sweep (section \"Sweep\"): check every"
    " source, decide what has priority, and get the top items ready."
)
# The user's Claude Code settings: the allow lists the page reads and changes.
CLAUDE_SETTINGS = HOME / ".claude" / "settings.json"
# The Claude rate limits and account the user's status line saves (usage.py).
CLAUDE_RATE_LIMITS = HOME / ".claude" / "rate-limits.json"
# Claude Code's own state, which records per directory whether the user trusts it.
CLAUDE_STATE = HOME / ".claude.json"


class SetupError(Exception):
    """The setup file is missing, or a key in it is missing or wrong."""


@dataclass(frozen=True)
class Teammate:
    """One person on the user's team, whom the morning briefing follows (SPEC VIEW-8)."""

    name: str
    github: str
    # One line on what they do, which helps the briefing judge what matters.
    role: str


@dataclass(frozen=True)
class Setup:
    """One install's user and folders, read from the setup file."""

    # What the page and the messages to sessions call the user.
    name: str
    # The one Google account that may sign in on the page.
    email: str
    # The page's address, as the browser reaches it.
    origin: str
    # The folder of checkouts: offered as a new session's folder, and where the sweep session runs.
    checkouts: Path
    # The checkout whose docs/SPEC.md the spec page shows and commits to.
    spec_repo: Path
    # The checkout every session on this machine loads the user's skills from; the skills page edits them there.
    skills_repo: Path
    # The skills' folder inside skills_repo, a folder per skill holding its SKILL.md.
    skills_folder: str
    # The branch of skills_repo an edit on the skills page pulls first and pushes to.
    skills_branch: str
    # The gcloud whose sign-in the page checks and renews (gcloud.py); the user's sessions use the same.
    gcloud: Path | str
    # The command a terminal on the user's computer runs to open a session; {session} stands for its id.
    attach: str
    # The user's timezone: the morning briefing is ready at BRIEFING_HOUR there.
    timezone: ZoneInfo
    # The people the morning briefing follows.
    team: tuple[Teammate, ...]
    auth_mode: str = "google"
    providers: tuple[str, ...] = ("claude",)
    default_provider: str = "claude"
    codex_command: str = "codex"
    claude_sockets_dir: str = ""
    # The branch of spec_repo that `cockpit deploy` installs and restarts the service on; "" turns deploy off.
    deploy_branch: str = ""


PATH_KEYS = {"checkouts", "spec_repo", "skills_repo", "gcloud"}
TEAMMATE_KEYS = [field.name for field in fields(Teammate)]


def read_setup(path: Path) -> Setup:
    """The setup in `path`, checked: every key present, no unknown key, each value in its form."""
    if not path.is_file():
        raise SetupError(f"no setup file at {path}; copy docs/setup.example.toml there and fill in every key")
    try:
        values: dict[str, Any] = tomllib.loads(path.read_text())
    except tomllib.TOMLDecodeError as exc:
        raise SetupError(f"{path} is not valid TOML: {exc}") from exc
    keys = [field.name for field in fields(Setup)]
    optional = {"auth_mode", "providers", "default_provider", "codex_command", "claude_sockets_dir", "deploy_branch"}
    missing = [key for key in keys if key not in values and key not in optional]
    unknown = sorted(set(values) - set(keys))
    if missing or unknown:
        parts = [f"missing {', '.join(missing)}" if missing else "", f"unknown {', '.join(unknown)}" if unknown else ""]
        raise SetupError(f"{path}: {'; '.join(part for part in parts if part)} (docs/setup.example.toml lists every key)")
    values = {"auth_mode": "google", "providers": ["claude"], "default_provider": "claude",
              "codex_command": "codex", "claude_sockets_dir": "", "deploy_branch": "", **values}
    may_be_empty = {"gcloud", "claude_sockets_dir", "deploy_branch"}
    wrong = [key for key in keys if key not in {"team", "providers"}
             and (not isinstance(values[key], str) or (not values[key].strip() and key not in may_be_empty))]
    if wrong:
        raise SetupError(f"{path}: {', '.join(wrong)} must be text that is not empty")
    try:
        timezone = ZoneInfo(values["timezone"])
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise SetupError(f"{path}: timezone must be a zone name such as Europe/Berlin, not {values['timezone']!r}") from exc
    team = values["team"]
    if not isinstance(team, list) or (not team and values["auth_mode"] != "local"):
        raise SetupError(f"{path}: team must list at least one person, each as a [[team]] table")
    for number, person in enumerate(team, start=1):
        if not isinstance(person, dict) or sorted(person) != sorted(TEAMMATE_KEYS) or not all(
            isinstance(value, str) and value.strip() for value in person.values()
        ):
            raise SetupError(f"{path}: team entry {number} must have exactly {', '.join(TEAMMATE_KEYS)}, each as text")
    paths = {key: Path(values[key]).expanduser() for key in PATH_KEYS if values[key]}
    relative = [key for key, value in paths.items() if not value.is_absolute()]
    if relative:
        raise SetupError(f"{path}: {', '.join(relative)} must be absolute paths or start with ~/")
    if "@" not in values["email"]:
        raise SetupError(f"{path}: email must be a Google account's address, such as you@example.com")
    if values["auth_mode"] not in {"local", "google"}:
        raise SetupError(f"{path}: auth_mode must be local or google")
    if values["auth_mode"] == "local":
        validate_local_origin(values["origin"])
    elif not values["origin"].startswith("https://") or values["origin"].endswith("/"):
        raise SetupError(f"{path}: origin must be the page's https:// address without a trailing /")
    if "{session}" not in values["attach"]:
        raise SetupError(f"{path}: attach must contain {{session}}, where the session's id goes")
    providers = values["providers"]
    if (not isinstance(providers, list) or not providers or any(p not in ("claude", "codex") for p in providers)
            or len(set(providers)) != len(providers)):
        raise SetupError(f"{path}: providers must be a non-empty list of claude and/or codex")
    if values["default_provider"] not in providers:
        raise SetupError(f"{path}: default_provider must be enabled in providers")
    checked: dict[str, Any] = {**values, **paths, "timezone": timezone, "providers": tuple(providers),
                               "team": tuple(Teammate(**person) for person in team)}
    return Setup(**checked)


def validate_local_origin(origin: str) -> None:
    """Local mode is deliberately limited to the server's loopback HTTP address."""
    if origin not in {f"http://127.0.0.1:{LISTEN_PORT}", f"http://localhost:{LISTEN_PORT}"}:
        raise SetupError(f"local origin must be http://127.0.0.1:{LISTEN_PORT} or http://localhost:{LISTEN_PORT}")


@functools.cache
def setup() -> Setup:
    """This install's setup, read once from SETUP_PATH."""
    return read_setup(SETUP_PATH)


def user_name() -> str:
    """What the page and the messages to sessions call the user."""
    return setup().name


def cockpit_skill_folder() -> Path:
    user = setup()
    return user.skills_repo / user.skills_folder / "cockpit"
