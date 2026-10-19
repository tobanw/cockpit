"""The usage-limit resets each Claude account has banked, for the usage display's hover (SPEC UI-37).

Claude grants some accounts a usage-limit reset now and then; when a session reaches a limit, Claude Code's
limit dialog offers to spend one ("to reset your session limit now"). Claude Code reads them from its usage
endpoint, under the `cedar_ember` key:

    {"eligible": true, "grants": [{"label", "resets_total", "resets_left", "ends_at", "usable_now",
     "use_requires_limit", "paused", ...}], "cooldown_until": null, ...}

Cockpit asks the same endpoint with the access token the account's folder holds, as Claude Code does, and
sends the headers Claude Code sends: without them the endpoint answers `"eligible": false`. Cockpit never
renews that token; Claude Code does whenever a session runs on the account. While it is expired the
account keeps its last answer. Answers are kept by the address the folder is signed in with, so a folder
signed in with another address starts with none. Only the token is read from the sign-in file, and it is
neither logged nor shown.
"""

from __future__ import annotations

import json
import logging
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

from cockpit.config import Account

log = logging.getLogger(__name__)

URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1"
HEADERS = {"anthropic-beta": "oauth-2025-04-20", "x-app": "cli", "anthropic-client-platform": "cli",
           "User-Agent": "claude-cli (external, cli)"}
EVERY_SECONDS = 15 * 60
TIMEOUT_SECONDS = 20

_lock = threading.Lock()
# Signed-in address to its last answer: {"read_at", "grants", "cooldown_until"}.
_known: dict[str, dict[str, Any]] = {}


def known(address: str) -> dict[str, Any] | None:
    """The last answer for the account signed in with `address`, or None before the first one."""
    with _lock:
        return _known.get(address)


def refresh_forever(signed_in: Callable[[], list[tuple[Account, str]]]) -> None:
    """Ask for every signed-in account's resets every EVERY_SECONDS; `signed_in` gives each account's folder
    with the address it is signed in with."""
    while True:
        try:
            listed = signed_in()
        except Exception:
            log.exception("listing the signed-in Claude accounts for their banked resets failed")
            listed = []
        for account, address in listed:
            try:
                answer = fetch(account, datetime.now(UTC))
            except Exception:
                log.exception("reading the %s Claude account's banked resets failed", account.name)
                continue
            if answer is not None:
                with _lock:
                    _known[address] = answer
        time.sleep(EVERY_SECONDS)


def fetch(account: Account, now: datetime) -> dict[str, Any] | None:
    """The account's banked resets now, or None, logged, while its access token has expired or the endpoint
    fails."""
    try:
        oauth = json.loads((account.folder / ".credentials.json").read_text())["claudeAiOauth"]
        token, expires = oauth["accessToken"], oauth["expiresAt"]
    except (OSError, ValueError, KeyError, TypeError) as exc:
        # The type only: a decode error's text quotes the file's bytes, which hold the tokens.
        log.error("reading the %s Claude account's access token failed: %s", account.name, type(exc).__name__)
        return None
    if expires / 1000 <= now.timestamp():
        log.warning("the %s Claude account's banked resets stay as last read: its access token has expired, and"
                    " Claude Code renews it once a session runs on the account", account.name)
        return None
    request = urllib.request.Request(URL, headers=HEADERS | {"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            body = json.load(response)
    except (OSError, ValueError) as exc:
        detail = f"HTTP {exc.code}" if isinstance(exc, urllib.error.HTTPError) else type(exc).__name__
        log.error("reading the %s Claude account's banked resets failed: %s", account.name, detail)
        return None
    return parse(body.get("cedar_ember") if isinstance(body, dict) else None, now)


def parse(block: Any, now: datetime) -> dict[str, Any] | None:
    """The page's shape of the endpoint's `cedar_ember` block; None, logged, for a shape Cockpit cannot read."""
    try:
        grants = [
            {
                "label": grant["label"],
                "left": int(grant["resets_left"]),
                "total": int(grant["resets_total"]),
                "ends_at": grant.get("ends_at"),
                "usable_now": bool(grant.get("usable_now")),
                # Some offers can only be used once the account is at a limit.
                "needs_limit": bool(grant.get("use_requires_limit")),
                "paused": bool(grant.get("paused")),
            }
            for grant in ((block.get("grants") or []) if block.get("eligible") else [])
        ]
        return {"read_at": now.isoformat(), "grants": grants, "cooldown_until": block.get("cooldown_until")}
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        log.error("Claude's banked resets have an unexpected shape: %r", exc)
        return None
