"""Serve this checkout's Cockpit on a fresh database filled with made-up work, for recording the demo video.

The same harness as tests/browser/serve_slow.py (fake sessions, FakeRunner, a signed-in cookie in
<work>/cookie.json), but with an empty database seeded here instead of a copy of the live one, so the video shows
no real work. Nothing reaches a real session.

Usage: <checkout>/.venv/bin/python scripts/demo-video/serve_demo.py <work-dir>, a folder that exists (its contents go)
"""

from __future__ import annotations

import json
import shutil
import socket
import sqlite3
import sys
import threading
import time
from dataclasses import replace
from datetime import UTC, datetime, timedelta


def later(hours: float) -> str:
    """An ISO time some hours from now, for a wait's until."""
    return (datetime.now(UTC) + timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")
from pathlib import Path

import uvicorn
from starlette.testclient import TestClient

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests" / "browser"))

from parent_watch import stop_with_parent, stopped

import serve_slow
from cockpit import auth, codex, config, db, delivery, emergency, gcloud, machine, sessions, sidechat, spend
from cockpit.app import Settings, create_app
from tests.conftest import COOKIE_KEY, EMAIL, TOKEN, FakeCache, FakeRunner, make_session

AGENT = {"authorization": f"Bearer {TOKEN}"}

# Made-up sessions: (uuid, name, state). "working" ones pulse in Busy.
SESSIONS = [
    ("a0000000-0000-4000-8000-000000000001", "pool page speed-up", "done"),
    ("a0000000-0000-4000-8000-000000000002", "photo model bench", "done"),
    ("a0000000-0000-4000-8000-000000000003", "nightly export", "done"),
    ("a0000000-0000-4000-8000-000000000004", "judge bench run", "working"),
    ("a0000000-0000-4000-8000-000000000005", "ranking retrain", "working"),
    ("a0000000-0000-4000-8000-000000000006", "cockpit video", "working"),
    ("a0000000-0000-4000-8000-000000000007", "ranking tweak", "done"),
    ("a0000000-0000-4000-8000-000000000008", "release notes", "done"),
    ("a0000000-0000-4000-8000-000000000009", "offsite plan", "done"),
]
S = {name: uuid for uuid, name, _ in SESSIONS}


def usage(work: Path) -> None:
    """Two made-up accounts with this week's use, so the usage capsules show."""
    now = time.time()

    def record(address: str, week: float) -> dict:
        return {
            "account": {"emailAddress": address, "displayName": "Demo", "organizationType": "claude_max"},
            "rate_limits": {
                "five_hour": {"used_percentage": 20, "resets_at": round(now + 2.5 * 3600)},
                "seven_day": {"used_percentage": week, "resets_at": round(now + 3.2 * 86400)},
            },
            "captured_at": round(now - 30),
            "session_id": "00000000-0000-4000-8000-000000000000",
            "config_dir": "/nonexistent",
        }

    accounts = {"me@example.com": record("me@example.com", 38), "team@example.com": record("team@example.com", 61)}
    (work / "rate-limits.json").write_text(json.dumps({"accounts": accounts}))


EXPLANATION = {
    "heading": "Copy the bench results and score them",
    "plain": "The Final Judge bench session wants to copy last night's bench results from the bucket and score the"
             " 400 pairs. It only reads the bucket and writes into its own folder.",
    "sentence": "",
    "moved_on": "",
}


def explain_calls(db_path: Path) -> None:
    """Stands in for Cockpit's explainer (explain.explain_next, run by the server loop): a blocked call gets its
    explanation a second after it arrives, as Claude's would."""
    while True:
        time.sleep(1)
        with sqlite3.connect(db_path) as conn:
            for (request_id,) in conn.execute(
                "SELECT id FROM permission_requests WHERE explanation = 'null' AND state = 'open'"
            ).fetchall():
                explanation = EXPLANATION | {"count": 1}
                conn.execute("UPDATE permission_requests SET explanation = ? WHERE id = ?",
                             (json.dumps(explanation), request_id))


def photo_item_id(client: TestClient) -> int:
    state = client.get("/api/state").json()
    return next(item["id"] for item in state["items"] if item["key"] == "note:demo-photo")


PAGE = """<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style>
:root { color-scheme: light dark; --bg:#fbf8f3; --ink:#2b2420; --muted:#7a6d63; --a:#b4541b; --b:#c9b8a8; }
body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 system-ui, sans-serif; padding:28px 32px; }
h1 { font:600 24px/1.2 Georgia, serif; margin:0 0 6px; } p { margin:0 0 18px; color:var(--muted); }
.bars { display:grid; gap:14px; margin:22px 0 28px; }
.row { display:grid; grid-template-columns: 150px 1fr 56px; align-items:center; gap:12px; }
.track { height:26px; background:#efe7dd; border-radius:6px; overflow:hidden; }
.fill { height:100%; border-radius:6px; animation: grow 1.4s cubic-bezier(.2,.8,.2,1) both; }
@keyframes grow { from { width:0 } }
.opt { display:flex; gap:12px; align-items:flex-start; padding:14px 16px; border:1.5px solid #e4d9cd; border-radius:10px; margin:0 0 10px; cursor:pointer; }
.opt:has(input:checked) { border-color:var(--a); background:#fff4ea; }
.opt b { display:block; } .opt span { color:var(--muted); font-size:14px; }
input { accent-color: var(--a); margin-top:5px; }
</style></head><body>
<h1>Photo model bench</h1>
<p>How often each model agrees with matchmakers on which of two members fits better, on 400 labelled pairs.</p>
<div class="bars">
 <div class="row"><b>New model</b><div class="track"><div class="fill" style="width:58%;background:var(--a)"></div></div><b>58 %</b></div>
 <div class="row"><b>Today's model</b><div class="track"><div class="fill" style="width:51%;background:var(--b)"></div></div><b>51 %</b></div>
</div>
<h1 style="font-size:19px">Which one ships?</h1><p>Your pick reaches the session with your next answer.</p>
<label class="opt"><input type="radio" name="model" value="new"><div><b>Ship the new model</b><span>Agrees more often; costs the same to run</span></div></label>
<label class="opt"><input type="radio" name="model" value="today"><div><b>Keep today's model</b><span>Wait for another week of labels</span></div></label>
</body></html>"""


def seed(client: TestClient) -> None:
    def item(name: str, **fields) -> None:
        response = client.put("/api/items", json=fields, headers=AGENT | {"x-cockpit-as": name})
        if response.is_error:
            raise RuntimeError(f"{fields['key']}: {response.text}")

    def step(name: str, **fields) -> dict:
        response = client.post("/api/steps", json=fields, headers=AGENT | {"x-cockpit-as": name})
        if response.is_error:
            raise RuntimeError(f"{fields['need']}: {response.text}")
        return response.json()

    for name, about in (("admin-portal", "The matchmakers' admin portal"), ("algo", "Ranking and matching models"),
                        ("team", "Team plans and events")):
        response = client.put("/api/projects", json={"name": name, "about": about}, headers=AGENT | {"x-cockpit-as": "demo"})
        if response.is_error:
            raise RuntimeError(f"project {name}: {response.text}")

    # Inbox: steps that need the user.
    item("pool-page", key="note:demo-pool", title="Speed up dating pool", project="admin-portal", stage="review",
         summary="Fix reviewed and green; waits for the merge", sessions=[S["pool page speed-up"]])
    step("pool-page", item_key="note:demo-pool", need="merge", session_id=S["pool page speed-up"], score=88,
         ask="fix reviewed, CI green; merge it?", size="small", progress=70,
         reply_hint="Say if anything should change first",
         body=("The dating pool page now opens in **1.2 s instead of 6 s** for matchmakers with big pools. "
               "IG-11 approved it and CI passes.\n\n"
               "**What changes for matchmakers?** The pool shows at once; the filters and the order stay the same.\n\n"
               "**Worth a second look?** No. The change only caches the member list for a minute.\n\n"
               "Say yes and I merge it into dev, then follow it to prod."),
         details=[{"title": "How I measured it",
                   "body": "Opened the pool page 20 times on staging for the three matchmakers with the biggest pools."}],
         answers=[{"text": "Merge it", "closes": False}])

    item("photo-bench", key="note:demo-photo", title="Compare photo models", project="algo", stage="building",
         summary="Bench finished; result to read", sessions=[S["photo model bench"]])
    page = client.post(f"/api/items/{photo_item_id(client)}/pages", json={"title": "Photo model bench", "html": PAGE},
                       headers=AGENT | {"x-cockpit-as": "photo-bench"})
    if page.is_error:
        raise RuntimeError(page.text)
    page_url = page.json()["url"]
    step("photo-bench", item_key="note:demo-photo", need="read:photo-bench", session_id=S["photo model bench"],
         score=80, ask="benched two photo models; pick one", size="small", progress=0,
         reply_hint="Say which model to ship, or what to test next",
         body=("The new photo model agrees with matchmakers on **58 % of pairs**, against 51 % for today's.\n\n"
               f"The chart and both options are on [the bench page]({page_url}). Pick one there and Send."))

    item("nightly", key="note:demo-nightly", title="Nightly export failing", project="algo", stage="building",
         summary="Found the cause; one command to run", sessions=[S["nightly export"]])
    step("nightly", item_key="note:demo-nightly", need="run:refresh", session_id=S["nightly export"], score=72,
         ask="export token expired; run the refresh", size="small", progress=0,
         body="The nightly export stopped on Sunday because its token expired. Run the refresh below and I rerun last night's export.",
         command={"run": "gcloud auth print-access-token > /dev/null && ./scripts/refresh-export-token.sh --stage dev",
                  "cwd": "/home/demo/algo",
                  "explain": ("Checks you are signed in to gcloud, then writes a fresh token for the export job on dev. "
                              "It changes nothing else.\n\n"
                              "- `gcloud auth print-access-token`: checks the sign-in works\n"
                              "- `refresh-export-token.sh --stage dev`: stores a new token for the dev export")})

    item("offsite", key="note:demo-offsite", title="Plan the team offsite", project="team", stage="planning",
         summary="Two venues shortlisted", sessions=[S["offsite plan"]])
    step("offsite", item_key="note:demo-offsite", need="define", session_id=S["offsite plan"], score=50,
         ask="two venues left; which one?", size="small", progress=20,
         reply_hint="Name the venue, or what matters most",
         body="Both venues fit twelve people on 20 Nov. The lake lodge is quieter; the city loft is a short walk from the office.")

    # Busy: agents working now.
    item("judge-bench", key="note:demo-judge", title="Final Judge bench", project="algo", stage="building",
         summary="Scoring 223 pairs on two models", doing="Score the bench on both models",
         sessions=[S["judge bench run"]])
    item("retrain", key="note:demo-retrain", title="Retrain ranking model", project="algo", stage="building",
         summary="Training on this week's labels", doing="Retrain with this week's labels",
         sessions=[S["ranking retrain"]])
    item("cockpit-video", key="note:demo-video", title="Cockpit feature video", project="cockpit", stage="building",
         summary="Recording the scenes", doing="Record a short feature video", sessions=[S["cockpit video"]])

    # Waiting: on a bot, a person or a release.
    item("ranking-tweak", key="note:demo-tweak", title="Ranking tweak", project="algo", stage="review",
         summary="IG-11 is reviewing", waiting_on=[{"kind": "bot", "who": "IG-11", "what": "review", "until": later(3)}],
         sessions=[S["ranking tweak"]])
    item("release-notes", key="note:demo-notes", title="Release notes", project="admin-portal", stage="staging",
         summary="On staging; Dawid releases Thursday",
         waiting_on=[{"kind": "release", "who": "admin-portal prod release", "until": later(20)}], sessions=[S["release notes"]])

    # Finished this week: work closed earlier in the week.
    for at, title in enumerate(("Fix login timeout", "Label review export", "Weekly metrics page")):
        item("done", key=f"note:demo-done-{at}", title=title, project="algo", stage="building", summary="Done")
    with db.connect(client.db_path) as conn:  # type: ignore[attr-defined]
        for at in range(3):
            conn.execute("UPDATE items SET stage = 'done', done_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?) "
                         "WHERE key = ?", (f"-{at + 1} days", f"note:demo-done-{at}"))
        conn.commit()

    # Priorities.
    for text in ("Attractiveness hit rate to 50 %", "Final Judge on prod", "Handover by Friday"):
        client.post("/api/goals", json={"text": text}).raise_for_status()

    # gcloud signed in five hours ago, so its cloud shows two thirds of the sign-in left.
    with db.connect(client.db_path) as conn:  # type: ignore[attr-defined]
        gcloud.record_sign_in(conn, datetime.now(UTC) - timedelta(hours=5))

    # The morning briefing's first-run card stays away.
    client.put("/api/team", json={"team": "Ana Ruiz, engineer on search"}).raise_for_status()


def busy_devbox() -> dict:
    """A made-up devbox reading with some work on it, so the rack shows three partly filled slots."""
    meminfo = "MemTotal: 67108864 kB\nMemAvailable: 24117248 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n"
    return machine.measure("9.4 8.8 8.1 3/900 1234", meminfo, 16, 1500 * machine.GB, 880 * machine.GB)


def main(work: Path) -> None:
    parent = stop_with_parent(work)
    try:
        serve(work)
    finally:
        stopped(work, parent)


def serve(work: Path) -> None:
    for entry in work.iterdir():
        if entry.is_dir() and not entry.is_symlink():
            shutil.rmtree(entry)
        else:
            entry.unlink()
    (work / "checkouts").mkdir()
    shutil.copy(ROOT / "tests" / "setup.toml" if (ROOT / "tests" / "setup.toml").exists() else config.SETUP_PATH,
                work / "setup.toml")
    config.SETUP_PATH = work / "setup.toml"
    (work / "claude-settings.json").write_text(json.dumps({"permissions": {"allow": [], "deny": []}}))
    usage(work)
    accounts = serve_slow.preview_accounts(work)
    spend_index = spend.SpendIndex(work / "projects")
    codex_index = codex.CodexIndex(())
    sessions.PROJECTS_DIR = work / "projects"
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
        spec_repo=serve_slow.spec_repo(work),
        spec_branch="",
        skills_repo=work / "skills-repo",
        skills_folder="user-skills/user",
        skills_branch="user/skills-sync",
        claude_settings=work / "claude-settings.json",
        claude_rate_limits=work / "rate-limits.json",
        claude_accounts=accounts,
        gcloud=[sys.executable, str(ROOT / "tests" / "fake_gcloud.py"), str(work / "gcloud-state")],
        codex="/bin/false",
        claude=[sys.executable, str(ROOT / "tests" / "fake_claude.py"), str(work / "accounts" / "personal")],
        attach="claude attach {session}",
        exchange=lambda client, code, redirect, verifier: {},
        secrets_dir=work / "secrets",
        providers=("claude",),
    )
    listed = []
    for at, (uuid, name, state) in enumerate(SESSIONS):
        session = make_session(uuid, pid=200 + at if state != "done" else None, state=state, cwd=str(work))
        listed.append(replace(session, name=name, tempo="active" if state == "working" else "",
                              job_state="working" if state == "working" else "", needs="",
                              detail=name))
    cache = FakeCache(listed)
    deliverer = delivery.Deliverer(
        db_path=settings.db_path,
        sockets_dir=work / "socks",
        run=FakeRunner(),
        trust=lambda account, cwd: None,
        lookup=lambda session_id: next((s for s in cache.sessions if s.session_id == session_id), None),
        short_id_to_uuid=lambda account, short_id: listed[0].session_id,
        pick=lambda: (config.ACCOUNTS[0], "the only account in use"),
    )
    sidechat.ask_copy = serve_slow.fake_copy
    deliver = deliverer.send

    def send_and_work(message_id: int) -> None:
        # A real session resumes on a message and starts working; the fake cache shows that the same way.
        deliver(message_id)
        with sqlite3.connect(settings.db_path) as conn:
            row = conn.execute("SELECT session_id FROM messages WHERE id = ?", (message_id,)).fetchone()
        for at, session in enumerate(cache.sessions):
            if row and session.session_id == row[0]:
                cache.sessions[at] = replace(session, state="working", pid=session.pid or 900 + at, status="",
                                             tempo="active", job_state="working", version="2.1.301")

    deliverer.send = send_and_work  # type: ignore[method-assign]
    threading.Thread(target=explain_calls, args=(settings.db_path,), daemon=True).start()
    machine.read = busy_devbox
    app = create_app(settings, deliverer, cache, spend_index, codex_index)
    client = TestClient(app, base_url=origin)
    client.cookies.set(auth.SESSION_COOKIE, auth.session_cookie_value(COOKIE_KEY, EMAIL, int(time.time()) + 86400))
    client.headers["origin"] = origin
    client.db_path = settings.db_path  # type: ignore[attr-defined]
    seed(client)
    cookie = auth.session_cookie_value(COOKIE_KEY, EMAIL, int(time.time()) + 86400)
    (work / "cookie.json.part").write_text(json.dumps({"name": auth.SESSION_COOKIE, "value": cookie, "origin": origin}))
    (work / "cookie.json.part").replace(work / "cookie.json")
    (work / "runtime.json").write_text(json.dumps({"origin": origin, "cookie": f"{auth.SESSION_COOKIE}={cookie}"}))
    uvicorn.Server(uvicorn.Config(app, log_level="warning")).run(sockets=[sock])


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
