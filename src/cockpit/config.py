"""Where Cockpit keeps its files and how it is reached."""

from __future__ import annotations

import os
from pathlib import Path

HOME = Path.home()
DATA_DIR = HOME / ".local" / "share" / "cockpit"
DB_PATH = DATA_DIR / "cockpit.db"
BACKUP_DIR = DATA_DIR / "backups"
BACKUP_KEEP_DAYS = 14
CONFIG_DIR = HOME / ".config" / "cockpit"
TOKEN_PATH = CONFIG_DIR / "token"
COOKIE_KEY_PATH = CONFIG_DIR / "cookie-key"
GOOGLE_CLIENT_PATH = CONFIG_DIR / "google-oauth-client.json"
ORIGIN = "https://cockpit.34-74-51-185.sslip.io"
LISTEN_HOST = "127.0.0.1"
LISTEN_PORT = 8790
API_BASE = f"http://{LISTEN_HOST}:{LISTEN_PORT}"
# Checkouts offered as the working directory for a new session.
CHECKOUTS_DIR = HOME / "dev" / "keeper"
# Each live Claude Code session listens on <pid>.sock here.
SOCKETS_DIR = Path(f"/run/user/{os.getuid()}/cc-socks")
# Where "Sweep now" starts the sweep session.
SWEEP_CWD = HOME / "dev" / "keeper"
SWEEP_PROMPT = "Use the cockpit skill and run a full sweep: check every source, decide what has priority, and get the top items ready."
# The checkout whose docs/SPEC.md the spec page shows and commits to: the branch
# Cockpit is built on.
SPEC_REPO = HOME / "dev" / "keeper" / "desk" / ".claude" / "worktrees" / "desk-v1"
# The checkout every session on this machine loads Fela's skills from (on fela/skills-sync);
# the skills page shows and edits them there.
SKILLS_REPO = HOME / "dev" / "keeper" / "keeper-agents-user-skills"
# Fela's Claude Code settings: the allow lists the page reads and changes.
CLAUDE_SETTINGS = HOME / ".claude" / "settings.json"
# The Claude rate limits and account Fela's status line saves (usage.py).
CLAUDE_RATE_LIMITS = HOME / ".claude" / "rate-limits.json"
# Claude Code's own state, which records per directory whether Fela trusts it.
CLAUDE_STATE = HOME / ".claude.json"
# The gcloud whose sign-in the page checks and renews (gcloud.py); Fela's sessions use the same.
GCLOUD = ["/snap/bin/gcloud"]
