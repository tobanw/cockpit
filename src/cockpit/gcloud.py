"""The user's gcloud sign-in on the devbox (SPEC UI-17): Cockpit checks it and signs in again from the page.

Google ends a gcloud sign-in after some hours. From then on every gcloud call in the user's sessions
fails ("Reauthentication failed. cannot prompt during non-interactive execution") until someone
runs `gcloud auth login` again. Cockpit checks every CHECK_MINUTES with a forced token refresh and
keeps the outcome in the kv table; the page shows a banner while the refresh fails. Signing in
runs `gcloud auth login --no-launch-browser` for the page: the page opens Google's link, the user
pastes the code Google shows, and Cockpit hands it to gcloud.

The token and the code stay out of Cockpit's logs and database: the refresh's output goes
nowhere, the code goes only to gcloud's input, and gcloud's error lines that would repeat the
code are left out.
"""

from __future__ import annotations

import logging
import re
import sqlite3
import subprocess
import threading
from datetime import datetime, timedelta
from typing import Any

from cockpit import db, rank, store

log = logging.getLogger(__name__)

CHECK_MINUTES = 10
CHECK_TIMEOUT_SECONDS = 120
# A sign-in lapsed 15 h 12 min after `gcloud auth login` on 2026-10-05; the page counts down to this.
LAPSE_AFTER = timedelta(hours=15)
# How long gcloud may take to print Google's link, and to finish once it has the code.
LINK_TIMEOUT_SECONDS = 60
FINISH_TIMEOUT_SECONDS = 60
# A sign-in nobody finished ends after this; the page then offers to start again.
WAIT_FOR_CODE_SECONDS = 15 * 60
KV_KEY = "gcloud"
LINK = re.compile(r"^\s*(https://accounts\.google\.com/\S+)\s*$")
SIGNED_IN_AS = re.compile(r"You are now logged in as \[([^\]]+)\]")
ERROR_PREFIX = re.compile(r"^ERROR: (\(gcloud[.\w-]*\) )?")


def _iso(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def error_text(lines: list[str]) -> str:
    """gcloud's ERROR lines, without the prefix that names the command."""
    return " ".join(ERROR_PREFIX.sub("", line).strip() for line in lines if line.startswith("ERROR:"))


def check(command: list[str]) -> str:
    """Refresh gcloud's token: '' when that worked, else what gcloud said went wrong."""
    try:
        result = subprocess.run(
            [*command, "config", "config-helper", "--force-auth-refresh", "--format=none"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            text=True, timeout=CHECK_TIMEOUT_SECONDS, check=False,
        )
    except subprocess.TimeoutExpired:
        return f"gcloud took over {CHECK_TIMEOUT_SECONDS} s to refresh its token"
    if result.returncode == 0:
        return ""
    return error_text(result.stderr.splitlines()) or f"gcloud exited with {result.returncode}"


def record_check(conn: sqlite3.Connection, error: str, started: datetime, now: datetime) -> None:
    """Save the outcome of a check that began at `started`. `since` is when the sign-in last turned good or bad; a
    sign-in made elsewhere shows as turning good, so its time is known to within a check."""
    with db.transaction(conn):
        before = db.kv_get(conn, KV_KEY)
        # Stored times are whole seconds, so a sign-in in the second the check began counts as after it.
        if before is not None and rank.parse_time(before["checked_at"]) >= started.replace(microsecond=0):  # ty: ignore[unsupported-operator]
            # The user signed in while gcloud ran this check: the sign-in is newer than its outcome.
            return
        ok = not error
        turned = before is None or before["ok"] != ok
        signed_in_at = before["signed_in_at"] if before is not None and before["ok"] and ok else None
        if turned and ok and before is not None:
            signed_in_at = _iso(now)
        if turned and not ok and before is not None and before["signed_in_at"]:
            lasted = now - rank.parse_time(before["signed_in_at"])  # ty: ignore[unsupported-operator]
            log.warning("the gcloud sign-in from %s lapsed after %s: %s", before["signed_in_at"], lasted, error)
        elif turned and not ok:
            log.warning("gcloud cannot refresh its token: %s", error)
        db.kv_set(conn, KV_KEY, {
            "ok": ok,
            "error": error,
            "checked_at": _iso(now),
            "since": _iso(now) if turned else before["since"],
            "signed_in_at": signed_in_at,
        })


def record_sign_in(conn: sqlite3.Connection, now: datetime) -> None:
    db.kv_set(conn, KV_KEY, {"ok": True, "error": "", "checked_at": _iso(now), "since": _iso(now), "signed_in_at": _iso(now)})


def status(conn: sqlite3.Connection) -> dict[str, Any] | None:
    """The last check for the page, with when the sign-in is expected to lapse; None before the first."""
    record = db.kv_get(conn, KV_KEY)
    if record is None:
        return None
    lapses_at = None
    if record["ok"] and record["signed_in_at"]:
        lapses_at = _iso(rank.parse_time(record["signed_in_at"]) + LAPSE_AFTER)  # ty: ignore[unsupported-operator]
    return record | {"lapses_at": lapses_at, "lapse_after_hours": LAPSE_AFTER.total_seconds() / 3600}


class SignIn:
    """The one `gcloud auth login` waiting for the code Google shows the user; starting another ends it."""

    def __init__(self, command: list[str]) -> None:
        self._command = command
        self._lock = threading.Lock()
        self._process: subprocess.Popen[str] | None = None
        self._lines: list[str] = []
        self._reader: threading.Thread | None = None

    def start(self) -> str:
        """Start a sign-in; returns Google's link for the user to open."""
        with self._lock:
            self._end()
            process = subprocess.Popen(
                [*self._command, "auth", "login", "--no-launch-browser", "--quiet"],
                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True,
            )
            lines: list[str] = []
            linked = threading.Event()

            def read() -> None:
                assert process.stderr is not None
                for line in process.stderr:
                    lines.append(line.rstrip("\n"))
                    if LINK.match(line):
                        linked.set()
                linked.set()

            reader = threading.Thread(target=read, name="gcloud-sign-in", daemon=True)
            reader.start()
            linked.wait(LINK_TIMEOUT_SECONDS)
            link = next((match[1] for line in list(lines) if (match := LINK.match(line))), None)
            if link is None:
                process.kill()
                process.wait()
                reader.join(5)
                said = error_text(lines) or " ".join(line.strip() for line in lines if line.strip())[-300:]
                raise store.Invalid(f"gcloud gave no sign-in link: {said or 'it printed nothing'}")
            self._process, self._lines, self._reader = process, lines, reader
            timer = threading.Timer(WAIT_FOR_CODE_SECONDS, self._expire, args=(process,))
            timer.daemon = True
            timer.start()
            return link

    def finish(self, code: str) -> str:
        """Hand gcloud the code; returns the account it signed in."""
        with self._lock:
            process, lines, reader = self._process, self._lines, self._reader
            self._process = None
            if process is None or process.poll() is not None or reader is None:
                raise store.Invalid("no gcloud sign-in is waiting for a code: press Sign in to gcloud again")
            assert process.stdin is not None
            try:
                process.stdin.write(code + "\n")
                process.stdin.close()
                process.wait(FINISH_TIMEOUT_SECONDS)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
                raise store.Invalid(f"gcloud did not finish within {FINISH_TIMEOUT_SECONDS} s of getting the code") from None
            except BrokenPipeError:
                process.wait()
            reader.join(5)
            said = [line for line in lines if code not in line]
            if process.returncode != 0:
                reason = error_text(said) or f"gcloud exited with {process.returncode}"
                raise store.Invalid(f"gcloud did not sign in: {reason}. Press Sign in to gcloud to try again")
            account = next((match[1] for line in said if (match := SIGNED_IN_AS.search(line))), "")
            log.info("signed in to gcloud as %s from the page", account or "an unnamed account")
            return account

    def _expire(self, process: subprocess.Popen[str]) -> None:
        with self._lock:
            if self._process is process:
                log.info("a gcloud sign-in waited %d min for a code and ended", WAIT_FOR_CODE_SECONDS // 60)
                self._end()

    def _end(self) -> None:
        if self._process is not None and self._process.poll() is None:
            self._process.kill()
            self._process.wait()
        self._process = None

