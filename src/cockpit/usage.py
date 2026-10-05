"""Fela's Claude subscription usage: the rate-limit windows and the account (SPEC UI-12).

Claude Code hands its status line the account's rate limits after each API response.
Fela's status line script (`~/.claude/statusline-command.sh`) saves the latest ones per
account to `~/.claude/rate-limits.json`, shared by every Claude instance on the devbox:

    {"accounts": {"fela@keeper.ai": {
        "account": {"emailAddress", "displayName", "organizationName", "organizationType",
                    "organizationRateLimitTier", "billingType", "hasExtraUsageEnabled"},
        "rate_limits": {"five_hour": {"used_percentage", "resets_at"}, "seven_day": {...}},
        "captured_at": <unix seconds>, "session_id": "<uuid>", "config_dir": "<path>"}}}

`account` is the `oauthAccount` of the instance's `.claude.json`. A window Claude Code
leaves out (it does once a window has reset, until the next response) is missing.

Each window is shown as the share used and the share of the window that has passed,
coloured by pace exactly as the status line colours it.
"""

from __future__ import annotations

import json
import logging
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

# Claude Code's window keys, in display order: (label, name, length in seconds).
WINDOWS = {"five_hour": ("5h", "5-hour", 5 * 3600), "seven_day": ("7d", "7-day", 7 * 86400)}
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


def _window(key: str, reported: dict[str, Any] | None, now: float) -> dict[str, Any]:
    label, name, length = WINDOWS[key]
    window: dict[str, Any] = {"key": key, "label": label, "name": name, "used": None, "elapsed": None, "pace": None, "resets_at": None}
    # A window that has reset since the numbers were saved has unknown use.
    if reported is None or reported["resets_at"] <= now:
        return window
    used = float(reported["used_percentage"])
    elapsed_share = min(1.0, max(0.0, 1 - (reported["resets_at"] - now) / length))
    return window | {
        "used": round(used),
        "elapsed": round(elapsed_share * 100),
        "pace": pace(used, elapsed_share),
        "resets_at": _iso(reported["resets_at"]),
    }


def _plan(account: dict[str, Any]) -> str:
    name = PLAN_NAMES.get(account.get("organizationType") or "", account.get("organizationType") or "unknown plan")
    multiple = re.search(r"_(\d+x)$", account.get("organizationRateLimitTier") or "")
    return f"{name} {multiple[1]}" if multiple else name


def read(path: Path, now: datetime) -> dict[str, Any]:
    """The saved usage, the account reported most recently first: the one logged in now."""
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return {"accounts": [], "error": ""}
    except (OSError, ValueError) as exc:
        log.error("reading Claude usage from %s failed: %s", path, exc)
        return {"accounts": [], "error": f"{path} is unreadable: {exc}"}
    seconds = now.timestamp()
    accounts = []
    try:
        for email, record in data["accounts"].items():
            account = record["account"]
            limits = record["rate_limits"]
            accounts.append({
                "email": email,
                "name": account.get("displayName") or "",
                "plan": _plan(account),
                "organization": account.get("organizationName") or "",
                "extra_usage": bool(account.get("hasExtraUsageEnabled")),
                "captured_at": _iso(record["captured_at"]),
                "session_id": record["session_id"],
                "windows": [_window(key, limits.get(key), seconds) for key in WINDOWS],
            })
    except (KeyError, TypeError, AttributeError, ValueError) as exc:
        log.error("Claude usage in %s has an unexpected shape: %r", path, exc)
        return {"accounts": [], "error": f"{path} has an unexpected shape: {exc!r}"}
    accounts.sort(key=lambda entry: entry["captured_at"], reverse=True)
    return {"accounts": accounts, "error": ""}
