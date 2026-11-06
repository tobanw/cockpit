"""Serve this checkout's Cockpit with a slow server, for instant_update.cjs.

Every non-GET request to /api/ waits SLOW_SECONDS before the app handles it, so a page change that
waits for the server shows up late. The app runs on a free port on 127.0.0.1, on a copy of the live
database (read with SQLite's backup, the live file is opened read-only) and copies of the user's Claude
settings and rate limits. Session transcripts come from <work>/projects, which a check fills itself.
Each address in the copied rate limits gets an account folder under <work>/accounts, signed in with it
until 30 days on (preview_accounts), so the usage shows a line per account; a check may rewrite a
folder's .credentials.json, and <work>/banked-resets.json ({address: resets.py's answer}) sets the
accounts' banked resets.
Two fake sessions: SESSION_A reports its work done, SESSION_B is working, or waits at a dialog in its
terminal when the check wrote <work>/dialog.json before the start ({"needs", "updated_at"}).
When the check wrote <work>/sessions.json before the start (a list of sessions as /api/state lists them), those sessions
are listed after the two fakes, so a check of the Sessions list sees as many as the live page.
The page shows the account problems in <work>/account-problems.json when the check wrote it before the start
([{"text", "detail"}], as accounts.link_problems makes them), and none without it.
Claude is the only agent offered, or the ones in <work>/providers.json when the check wrote it before the start
(["claude", "codex"]; Claude stays the default).
The spec is a copy of this checkout's docs/SPEC.md in a git repo of its own, <work>/spec-repo, so a spec edit commits
there and never into the checkout.
Nothing reaches a real session (FakeRunner); Ask's copy is a fake that answers after FAKE_COPY_SECONDS
(fake_copy). The harness writes <work>/cookie.json with the signed-in
cookie and the origin once it listens.
The database copy lives only as long as the server: the server removes it when it stops, also on SIGTERM, SIGHUP,
Ctrl-C, a failed start or its lifetime, and it stops within a second of the process that started it ending
(parent_watch.py), so start it from the test or a background command that waits for it, not with `&` from a
shell that exits.

Usage: <checkout>/.venv/bin/python tests/browser/serve_slow.py <work-dir>, a folder that exists (its contents go)
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
import time
from dataclasses import replace
from pathlib import Path

import uvicorn

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT))

from parent_watch import stop_with_parent, stopped

from cockpit import auth, codex, config, db, delivery, emergency, resets, sessions, sidechat, spend
from cockpit.accounts import Problem
from cockpit.app import Settings, create_app
from tests.conftest import (
    COOKIE_KEY,
    EMAIL,
    SESSION_A,
    SESSION_B,
    TOKEN,
    FakeCache,
    FakeRunner,
    make_session,
)

LIVE_DB = Path.home() / ".local" / "share" / "cockpit" / "cockpit.db"
SLOW_SECONDS = 2.0
FAKE_COPY_SECONDS = 2.0


class SlowWrites:
    """ASGI wrapper: holds every non-GET /api/ request for SLOW_SECONDS, then hands it to the app."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope["path"].startswith("/api/") and scope["method"] != "GET":
            await asyncio.sleep(SLOW_SECONDS)
        await self.app(scope, receive, send)


def fake_copy(session: sessions.Session, text: str) -> tuple[str, dict]:
    """Stands in for Ask's copy of a session (sidechat.ask_copy): it answers with the question it got."""
    time.sleep(FAKE_COPY_SECONDS)
    question = text.rsplit("question:\n", 1)[-1]
    return f"A fake copy of **{session.name}** got: {question}", {"output_tokens": 12}


def preview_accounts(work: Path) -> tuple[config.Account, ...]:
    """An account folder per address in <work>/rate-limits.json: personal (the default) first, then work, lab."""
    addresses = list(json.loads((work / "rate-limits.json").read_text())["accounts"])
    accounts = []
    for name, address in zip(("personal", "work", "lab"), addresses, strict=False):
        folder = work / "accounts" / name
        folder.mkdir(parents=True)
        oauth = {"emailAddress": address, "refreshTokenExpiresAt": (time.time() + 30 * 86400) * 1000}
        (folder / ".credentials.json").write_text(json.dumps({"claudeAiOauth": oauth}))
        (work / "accounts" / f"{name}.json").write_text(json.dumps({"oauthAccount": oauth}))
        accounts.append(config.Account(name=name, letter={"personal": "N", "work": "K", "lab": "L"}[name], folder=folder, state=work / "accounts" / f"{name}.json", default=not accounts))
    return tuple(accounts)


# `git bisect run` and git hooks export these, and they outrank `git -C`: under them the spec repo's setup wrote the
# test identity into the outer checkout's .git/config, so the checkout's commits were authored "Test" (2026-11-01
# and 11-02). tests/conftest.py drops them for pytest the same way.
OUTER_GIT = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE")


def own_git_env() -> dict[str, str]:
    """This process's environment without the variables that point git at another repo."""
    return {name: value for name, value in os.environ.items() if name not in OUTER_GIT}


def spec_repo(work: Path) -> Path:
    """A git repo of its own in the work folder holding this checkout's spec, so a spec edit through the harness
    commits there and never into the checkout."""
    repo = work / "spec-repo"
    (repo / "docs").mkdir(parents=True)
    shutil.copy(ROOT / "docs" / "SPEC.md", repo / "docs" / "SPEC.md")
    for command in (
        ["init", "-q", "-b", "main"],
        ["config", "user.name", "Test"],
        ["config", "user.email", "test@example.test"],
        ["add", "docs/SPEC.md"],
        ["commit", "-q", "-m", "spec"],
    ):
        subprocess.run(["git", "-C", str(repo), *command], check=True, capture_output=True, env=own_git_env())
    return repo


def remove_copy(work: Path) -> None:
    """Removes the database copy (about 200 MB): kept copies filled the devbox disk on 2026-10-29 (item 366)."""
    for name in ("cockpit.db", "cockpit.db-wal", "cockpit.db-shm"):
        (work / name).unlink(missing_ok=True)


def main(work: Path) -> None:
    # The server's own git, such as a spec edit's commit, stays in the harness's repos too.
    for name in OUTER_GIT:
        os.environ.pop(name, None)
    parent = stop_with_parent(work)
    try:
        serve(work)
    finally:
        stopped(work, parent)
        remove_copy(work)


def serve(work: Path) -> None:
    dialog = json.loads((work / "dialog.json").read_text()) if (work / "dialog.json").exists() else None
    problems_file = work / "account-problems.json"
    problems = json.loads(problems_file.read_text()) if problems_file.exists() else []
    listed = json.loads((work / "sessions.json").read_text()) if (work / "sessions.json").exists() else []
    providers = tuple(json.loads((work / "providers.json").read_text())) if (work / "providers.json").exists() else ("claude",)
    # A real `codex login` deletes a folder's sign-in. A test that presses it names scratch folders in codex-homes.json
    # and gets the stand-in; otherwise the folders are the real ones, read only, and the sign-in command does nothing.
    scratch_codex = json.loads((work / "codex-homes.json").read_text()) if (work / "codex-homes.json").exists() else None
    # Emptied, not removed and made again: a folder its test removed meanwhile stays gone (parent_watch.py).
    for entry in work.iterdir():
        if entry.is_dir() and not entry.is_symlink():
            shutil.rmtree(entry)
        else:
            entry.unlink()
    (work / "checkouts").mkdir()
    # The app's settings and config.setup() both say which agents are on.
    setup_copy = work / "setup.toml"
    setup_copy.write_text(config.SETUP_PATH.read_text() + f"providers = {json.dumps(list(providers))}\n")
    config.SETUP_PATH = setup_copy
    live = sqlite3.connect(f"file:{LIVE_DB}?mode=ro", uri=True)
    copy = sqlite3.connect(work / "cockpit.db")
    # In steps with a progress call, so a SIGTERM stops the copy between steps, also while it waits on a lock.
    live.backup(copy, pages=4096, progress=lambda status, remaining, total: None)
    live.close()
    # A sweep running on the live page at copy time would keep the copy's Update busy, so Full sweep
    # now and Update could not be pressed; in the copy it has finished.
    copy.row_factory = sqlite3.Row
    sweep = db.kv_get(copy, "last_sweep")
    if sweep is not None and not sweep.get("finished_at"):
        db.kv_set(copy, "last_sweep", sweep | {"finished_at": db.now_iso()})
        copy.commit()
    # A timer running on the live page would start the copy's page counting toward "No activity" from its start,
    # which covers the page and catches every click; in the copy the user paused it now.
    copy.execute("UPDATE time_spans SET ended_at = ?, ended_by = 'pause' WHERE ended_at IS NULL", (db.now_iso(),))
    # The live page's question after a stop for no activity (SPEC TRACK-5, kv `away`) would cover the copy's page
    # and catch every click; in the copy the user answered it.
    db.kv_set(copy, "away", None)
    copy.commit()
    copy.close()
    shutil.copy(Path.home() / ".claude" / "settings.json", work / "claude-settings.json")
    shutil.copy(Path.home() / ".claude" / "rate-limits.json", work / "rate-limits.json")
    accounts = preview_accounts(work)
    banked = work / "banked-resets.json"
    resets.known = lambda address: json.loads(banked.read_text()).get(address) if banked.exists() else None
    # The Usage page counts the real transcripts, read only, so it shows what the live page would.
    spend_index = spend.SpendIndex(sessions.PROJECTS_DIR)
    codex_index = codex.CodexIndex(tuple(Path(home) for home in scratch_codex) if scratch_codex else config.CODEX_HOMES)
    sessions.PROJECTS_DIR = work / "projects"
    # The emergency page's session and turns stay in the work folder; a check puts its own `claude` on PATH.
    emergency.STATE_PATH = work / "emergency.json"
    emergency.OUTPUT_DIR = work / "emergency"

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    origin = f"http://127.0.0.1:{sock.getsockname()[1]}"

    settings = Settings(
        db_path=work / "cockpit.db",
        token=TOKEN,
        cookie_key=COOKIE_KEY,
        google=auth.GoogleClient(client_id="client-id", client_secret="s" * 24),
        email=EMAIL,
        origin=origin,
        checkouts_dir=work / "checkouts",
        sweep_cwd=work,
        sweep_prompt="run a sweep",
        spec_repo=spec_repo(work),
        # Commit only: the repo has no remote.
        spec_branch="",
        skills_repo=work / "skills-repo",
        skills_folder="user-skills/user",
        skills_branch="user/skills-sync",
        claude_settings=work / "claude-settings.json",
        claude_rate_limits=work / "rate-limits.json",
        claude_accounts=accounts,
        gcloud=[sys.executable, str(ROOT / "tests" / "fake_gcloud.py"), str(work / "gcloud-state")],
        codex=str(ROOT / "tests" / "fake_codex.py") if scratch_codex else "/bin/false",
        claude=[sys.executable, str(ROOT / "tests" / "fake_claude.py"), str(work / "accounts" / "personal")],
        attach="claude attach {session}",
        exchange=lambda client, code, redirect, verifier: {},
        secrets_dir=work / "secrets",
        providers=providers,
    )
    working = replace(make_session(SESSION_B, pid=102, state="working", cwd=str(work)), name="instant test, working")
    if dialog is not None:
        working = replace(working, job_state="working", tempo="blocked", **dialog)
    # The state leaves out a session's first prompt (`intent`), so a listed session has none.
    names = [field.name for field in dataclasses.fields(sessions.Session)]
    more = [sessions.Session(**{name: entry.get(name, "") for name in names}) for entry in listed]
    cache = FakeCache([replace(make_session(SESSION_A, pid=None, state="done"), name="instant test, finished"), working, *more])
    cache.account_problems = [Problem(**problem) for problem in problems]
    deliverer = delivery.Deliverer(
        db_path=settings.db_path,
        sockets_dir=work / "socks",
        run=FakeRunner(),
        trust=lambda account, cwd: None,
        lookup=lambda session_id: next((s for s in cache.sessions if s.session_id == session_id), None),
        short_id_to_uuid=lambda account, short_id: SESSION_A if short_id == SESSION_A[:8] else SESSION_B,
        pick=lambda: (config.ACCOUNTS[0], "the only account in use"),
    )
    sidechat.ask_copy = fake_copy
    threading.Thread(target=spend.refresh_forever, args=(spend_index, codex_index), daemon=True).start()
    app = SlowWrites(create_app(settings, deliverer, cache, spend_index, codex_index))
    cookie = auth.session_cookie_value(COOKIE_KEY, EMAIL, int(time.time()) + 86400)
    # Written whole and then renamed, so a test that polls for the file never reads it half written.
    (work / "cookie.json.part").write_text(json.dumps({"name": auth.SESSION_COOKIE, "value": cookie, "origin": origin}))
    (work / "cookie.json.part").replace(work / "cookie.json")
    server = uvicorn.Server(uvicorn.Config(app, log_level="warning"))
    server.run(sockets=[sock])


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
