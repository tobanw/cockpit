"""Where Desk keeps its files and how it is reached."""

from __future__ import annotations

import os
from pathlib import Path

HOME = Path.home()
DATA_DIR = HOME / ".local" / "share" / "desk"
DB_PATH = DATA_DIR / "desk.db"
BACKUP_DIR = DATA_DIR / "backups"
BACKUP_KEEP_DAYS = 14
CONFIG_DIR = HOME / ".config" / "desk"
TOKEN_PATH = CONFIG_DIR / "token"
COOKIE_KEY_PATH = CONFIG_DIR / "cookie-key"
GOOGLE_CLIENT_PATH = CONFIG_DIR / "google-oauth-client.json"
ORIGIN = "https://desk.34-74-51-185.sslip.io"
LISTEN_HOST = "127.0.0.1"
LISTEN_PORT = 8790
API_BASE = f"http://{LISTEN_HOST}:{LISTEN_PORT}"
# Checkouts offered as the working directory for a new session.
CHECKOUTS_DIR = HOME / "dev" / "keeper"
# Each live Claude Code session listens on <pid>.sock here.
SOCKETS_DIR = Path(f"/run/user/{os.getuid()}/cc-socks")
# Where "Sweep now" starts the sweep session.
SWEEP_CWD = HOME / "dev" / "keeper"
SWEEP_PROMPT = "Use the desk skill and run a sweep: update Desk and prepare Fela's next steps."
