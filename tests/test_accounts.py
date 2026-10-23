"""Two Claude accounts at once (SPEC SESSION-17): listing both, running each session on its own account, picking
the account for new work, waking limit stops per account, trust per account and the shared links."""

from __future__ import annotations

import json
import logging
import subprocess
import threading
import time
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from cockpit import accounts, db, delivery, limits, resets, sessions
from cockpit.config import MOUNTED_ENTRIES, SHARED_ENTRIES, Account
from cockpit.sessions import LimitStop
from tests.conftest import ORIGIN, SESSION_A, SESSION_B, World, make_session
from tests.test_api import at_dialog
from tests.test_delivery import effort_claude, send

NOW = datetime(2026, 10, 19, 9, 0, tzinfo=UTC)
IDLE = {"personal": 0.0, "work": 0.0}
HOUR = 3600.0
DAY = 24 * HOUR


def sign_in(account: Account, email: str) -> None:
    """What `/login` leaves in an account's folder: a sign-in and a state file naming the address."""
    account.folder.mkdir(parents=True, exist_ok=True)
    (account.folder / ".credentials.json").write_text("{}")
    account.state.parent.mkdir(parents=True, exist_ok=True)
    account.state.write_text(json.dumps({"oauthAccount": {"emailAddress": email}, "projects": {}}))


def link_shared(personal: Account, work: Account) -> None:
    """What scripts/second-account.sh sets up. A test cannot bind-mount, so for a mounted entry the link runs the other
    way: the work entry is a real folder and the personal one links to it, which gives the same folder at both paths."""
    work.folder.mkdir(parents=True, exist_ok=True)
    personal.folder.mkdir(parents=True, exist_ok=True)
    for name in SHARED_ENTRIES:
        if name in MOUNTED_ENTRIES:
            (work.folder / name).mkdir()
            (personal.folder / name).symlink_to(work.folder / name)
        else:
            (work.folder / name).symlink_to(personal.folder / name)


def record(now: datetime, five: tuple[float, float] | None, week: tuple[float, float] | None, captured: float) -> dict[str, Any]:
    """A usage record: each window as (used %, hours from `now` until it resets)."""
    windows = {}
    for key, window in (("five_hour", five), ("seven_day", week)):
        if window is not None:
            windows[key] = {"used_percentage": window[0], "resets_at": now.timestamp() + window[1] * HOUR}
    return {"account": {}, "rate_limits": windows, "captured_at": captured}


# Listing


def fake_agents(monkeypatch: pytest.MonkeyPatch, rows: dict[str, list[dict[str, Any]]]) -> list[list[str]]:
    """`claude agents` answers with the rows of the folder its CLAUDE_CONFIG_DIR names ("" for the default)."""
    commands: list[list[str]] = []

    def run(command: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        commands.append(command)
        folder = next((word.split("=", 1)[1] for word in command if word.startswith("CLAUDE_CONFIG_DIR=")), "")
        return subprocess.CompletedProcess(command, 0, stdout=json.dumps(rows[folder]), stderr="")

    monkeypatch.setattr(sessions.subprocess, "run", run)
    return commands


def row(session_id: str) -> dict[str, Any]:
    return {"id": session_id[:8], "sessionId": session_id, "state": "done", "cwd": "/"}


def test_sessions_of_both_folders_are_listed_each_with_its_account(
    claude_accounts: tuple[Account, Account], monkeypatch: pytest.MonkeyPatch
) -> None:
    personal, work = claude_accounts
    sign_in(work, "sam@work.test")
    commands = fake_agents(monkeypatch, {"": [row(SESSION_A)], str(work.folder): [row(SESSION_B)]})
    listed = sessions.list_sessions((personal, work), {}, [])[0]
    assert [(session.session_id, session.account) for session in listed] == [(SESSION_A, "personal"), (SESSION_B, "work")]
    assert ["-u", "CLAUDE_CONFIG_DIR"] == commands[0][commands[0].index("env") + 1:][:2]


def test_without_a_signed_in_work_folder_cockpit_runs_on_personal_alone(
    claude_accounts: tuple[Account, Account], monkeypatch: pytest.MonkeyPatch
) -> None:
    personal, work = claude_accounts
    fake_agents(monkeypatch, {"": [row(SESSION_A)]})
    warnings: list[str] = []
    assert [session.account for session in sessions.list_sessions((personal, work), {}, warnings)[0]] == ["personal"]
    assert warnings == []  # no folder yet: the normal state before the setup
    work.folder.mkdir(parents=True)
    assert [session.account for session in sessions.list_sessions((personal, work), {}, warnings)[0]] == ["personal"]
    assert len(warnings) == 1 and "has no sign-in" in warnings[0]


# Each session runs on its own account


def on_work(session: Any) -> Any:
    return replace(session, account="work")


def test_a_message_resumes_a_work_session_on_the_work_account(world: World, tmp_path: Path, monkeypatch) -> None:
    world.cache.sessions = [on_work(make_session(SESSION_A, pid=None, cwd=str(tmp_path)))]
    monkeypatch.setattr(delivery, "RESUME_SETTLE_SECONDS", 0.05)
    monkeypatch.setattr(delivery, "RESUME_POLL_SECONDS", 0.01)
    send(world, {"session_id": SESSION_A})
    assert [args[:3] for args, _ in world.runner.calls] == [["claude", "--bg", "--resume"]]
    assert world.runner.accounts == ["work"]


def test_a_restart_stops_and_resumes_on_the_session_s_account(world: World, tmp_path: Path) -> None:
    held = on_work(replace(at_dialog(SESSION_A), cwd=str(tmp_path)))
    world.cache.sessions = [held]

    def runner(account: Account, args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        stopped = args[1] == "stop"
        world.cache.sessions = [replace(held, pid=None) if stopped else replace(held, pid=99, tempo="active")]
        return world.runner(account, args, cwd)

    world.deliverer.run = runner
    world.runner.output = f"backgrounded · {SESSION_A[:8]}\n"
    assert world.client.post(f"/api/sessions/{SESSION_A}/restart", headers=world.user()).status_code == 200
    assert [args[1] for args, _ in world.runner.calls] == ["stop", "--bg"]
    assert world.runner.accounts == ["work", "work"]


def test_an_effort_change_runs_on_the_session_s_account(world: World, tmp_path: Path, monkeypatch) -> None:
    effort_claude(world, on_work(replace(make_session(SESSION_A, pid=None, cwd=str(tmp_path)), effort="xhigh")), monkeypatch)
    send(world, {"session_id": SESSION_A})
    assert world.runner.calls[0][0][-1] == "/effort high"
    assert set(world.runner.accounts) == {"work"}


def test_a_new_session_starts_on_the_picked_account_and_is_found_in_its_list(
    world: World, claude_accounts: tuple[Account, Account]
) -> None:
    looked_up: list[str] = []
    world.deliverer.pick = lambda: (claude_accounts[1], "more room per hour")
    world.deliverer.short_id_to_uuid = lambda account, short_id: looked_up.append(account.name) or SESSION_B
    agent = TestClient(world.client.app, base_url=ORIGIN)
    item = agent.put("/api/items", json={"key": "note:a", "title": "Fix the thing"}, headers=world.agent()).json()
    sent = send(world, {"item_id": item["id"], "new_cwd": str(world.checkout)})
    assert sent["session_id"] == SESSION_B
    assert world.runner.accounts == ["work"] and looked_up == ["work"]
    assert sent["detail"].endswith("on the work account (more room per hour)")


def test_trust_is_written_into_the_state_of_the_account_that_runs_the_session(
    world: World, claude_accounts: tuple[Account, Account], tmp_path: Path, monkeypatch
) -> None:
    personal, work = claude_accounts
    sign_in(personal, "sam@home.test")
    sign_in(work, "sam@work.test")
    checkouts = world.checkout.parent
    world.deliverer.trust = lambda account, cwd: delivery.trust_checkout(checkouts, account.state, cwd)
    world.cache.sessions = [on_work(make_session(SESSION_A, pid=None, cwd=str(world.checkout)))]
    monkeypatch.setattr(delivery, "RESUME_SETTLE_SECONDS", 0.05)
    monkeypatch.setattr(delivery, "RESUME_POLL_SECONDS", 0.01)
    send(world, {"session_id": SESSION_A})
    assert str(world.checkout) in json.loads(work.state.read_text())["projects"]
    assert json.loads(personal.state.read_text())["projects"] == {}


# The picker


def test_the_account_with_more_weekly_room_per_hour_gets_new_work(claude_accounts: tuple[Account, Account]) -> None:
    personal, work = claude_accounts
    found = {
        # 85 % used, the week resets in 2.6 hours: 15 % / 2.6 h = 5.77 % per hour.
        "personal": record(NOW, (40, 3), (85, 2.6), NOW.timestamp()),
        # 77 % used, 4.4 days to go: 23 % / 105.6 h = 0.22 % per hour.
        "work": record(NOW, (10, 4), (77, 4.4 * 24), NOW.timestamp()),
    }
    account, why = pick(found, claude_accounts, IDLE)
    assert account == personal
    assert why.startswith("5.77 % of its week per hour for a new session")
    # Once personal's five-hour window is spent, it is skipped.
    found["personal"] = record(NOW, (100, 3), (85, 2.6), NOW.timestamp())
    assert pick(found, claude_accounts, IDLE)[0] == work


def test_a_reading_from_before_a_reset_counts_as_empty(claude_accounts: tuple[Account, Account]) -> None:
    personal = claude_accounts[0]
    found = {
        # Used up, but the week reset an hour ago: a fresh week, 100 % over the next 167 hours.
        "personal": record(NOW, None, (100, -1), NOW.timestamp() - 30 * HOUR),
        "work": record(NOW, None, (50, 100), NOW.timestamp()),
    }
    assert pick(found, claude_accounts, IDLE)[0] == personal


def test_when_both_accounts_are_at_a_limit_the_one_free_soonest_gets_new_work(claude_accounts: tuple[Account, Account]) -> None:
    work = claude_accounts[1]
    found = {
        "personal": record(NOW, (100, 4), (60, 50), NOW.timestamp()),
        "work": record(NOW, (30, 1), (100, 2), NOW.timestamp()),
    }
    account, why = pick(found, claude_accounts, IDLE)
    assert account == work
    assert why == "every account is at a limit; this one's ends first, at 2026-10-19 11:00 UTC"


def test_an_account_without_a_record_counts_as_a_fresh_week(claude_accounts: tuple[Account, Account]) -> None:
    personal, work = claude_accounts
    found = {"personal": record(NOW, None, (20, 100), NOW.timestamp()), "work": None}
    # 80 % / 100 h = 0.8 per hour against 100 % / 168 h = 0.6.
    assert pick(found, claude_accounts, IDLE)[0] == personal
    found["personal"] = record(NOW, None, (50, 100), NOW.timestamp())
    assert pick(found, claude_accounts, IDLE)[0] == work


def test_a_five_hour_window_on_pace_to_fill_sends_new_sessions_elsewhere(claude_accounts: tuple[Account, Account]) -> None:
    """Feedback 258 (2026-10-19 14:12): the work account's 5-hour window was 78 % used with 15 % of it gone, and
    new sessions still went there for its weekly room."""
    personal, work = claude_accounts
    found = {
        "personal": record(NOW, (7, 3.4), (60, 87), NOW.timestamp()),
        "work": record(NOW, (10, 4.25), (13, 117.8), NOW.timestamp()),
    }
    # 87 % / 117.8 h = 0.74 per hour against 40 % / 87 h = 0.46.
    assert pick(found, claude_accounts, IDLE) == (work, "0.74 % of its week per hour for a new session (0.74 % left per hour until its weekly reset, over 0 running or recent sessions plus the new one); the most of the accounts")
    found["work"] = record(NOW, (78, 4.25), (13, 117.8), NOW.timestamp())
    assert pick(found, claude_accounts, IDLE) == (personal, (
        "0.46 % of its week per hour for a new session (0.46 % left per hour until its weekly reset, over 0 running or"
        " recent sessions plus the new one); the work account's 5-hour window is way over: its 5-hour window"
        " is 78 % used with 15 % of it gone"))
    # Early in the window a little use is no pace yet: 15 % used with 3 % gone.
    found["work"] = record(NOW, (15, 4.85), (13, 117.8), NOW.timestamp())
    assert pick(found, claude_accounts, IDLE)[0] == work
    # A window over pace that fills only near its end is not way over: 70 % used with 60 % of it gone fills at 86 %.
    found["work"] = record(NOW, (70, 2), (13, 117.8), NOW.timestamp())
    assert pick(found, claude_accounts, IDLE)[0] == work
    # Nor is a fast start below the status line's red: 25 % used with 10 % gone.
    found["work"] = record(NOW, (25, 4.5), (13, 117.8), NOW.timestamp())
    assert pick(found, claude_accounts, IDLE)[0] == work


def test_a_week_near_full_that_resets_soon_gets_new_work_before_its_room_is_lost(
    claude_accounts: tuple[Account, Account],
) -> None:
    """To-do 257 (2026-10-23 01:32): with no banked resets, prefer the account whose weekly reset comes sooner,
    weighted smartly. That morning personal was 91 % used with its week resetting in 4.4 hours, and new work went to
    work for being "near a limit"."""
    personal, work = claude_accounts
    found = {
        # 9 % / 4.4 h = 2.05 % per hour against work's 39 % / 34.4 h = 1.13.
        "personal": record(NOW, (1, 3), (91, 4.4), NOW.timestamp()),
        "work": record(NOW, (1, 3.4), (61, 34.4), NOW.timestamp()),
    }
    assert pick(found, claude_accounts, IDLE) == (personal, "2.05 % of its week per hour for a new session (2.05 % left per hour until its weekly reset, over 0 running or recent sessions plus the new one); the most of the accounts")
    # The little that is left of a week wins only while its reset is close, when a session it stops waits little.
    found["personal"] = record(NOW, (1, 3), (99, 2), NOW.timestamp())
    assert pick(found, claude_accounts, IDLE)[0] == work
    found["personal"] = record(NOW, (1, 3), (99, 0.5), NOW.timestamp())
    assert pick(found, claude_accounts, IDLE)[0] == personal


def test_an_account_holding_a_reset_that_expires_gets_new_work_until_its_5_hour_window_is_near(
    claude_accounts: tuple[Account, Account], monkeypatch: pytest.MonkeyPatch,
) -> None:
    """To-do 219 (2026-10-20): the work account held a reset that expired in two days while new work went to
    personal for its weekly room per hour."""
    personal, work = claude_accounts
    sign_in(personal, "sam@home.test")
    sign_in(work, "sam@work.test")
    grant = {"label": "Launch offer", "left": 1, "total": 1, "ends_at": "2026-10-22T16:00:00+00:00",
             "usable_now": True, "needs_limit": False, "paused": False, "clears": ["five_hour", "seven_day"]}

    def bank(**changed: Any) -> None:
        answer = {"read_at": NOW.isoformat(), "grants": [grant | changed], "cooldown_until": None}
        monkeypatch.setattr(resets, "_known", {"sam@work.test": answer})

    bank()
    found = {
        # 80 % / 100 h = 0.8 per hour against work's 68 % / 100 h = 0.68.
        "personal": record(NOW, (10, 3), (20, 100), NOW.timestamp()),
        "work": record(NOW, (10, 3), (32, 100), NOW.timestamp()),
    }
    assert pick(found, claude_accounts, IDLE) == (work, (
        "it holds a banked usage-limit reset that expires at 2026-10-22 16:00 UTC, so its week is used up first;"
        " 0.68 % of its week left per hour until its weekly reset"))
    # Near the end of its week it still gets new work: reaching the limit is when the reset pays.
    found["work"] = record(NOW, (10, 3), (95, 100), NOW.timestamp())
    assert pick(found, claude_accounts, IDLE)[0] == work
    # Its 5-hour window on pace to fill, or a limit reached, sends new work elsewhere until it has room again.
    for five in ((78, 4.25), (100, 3)):
        found["work"] = record(NOW, five, (32, 100), NOW.timestamp())
        assert pick(found, claude_accounts, IDLE)[0] == personal
    # A reset spent, paused, expired, without an end or one that leaves the week in place counts for nothing.
    found["work"] = record(NOW, (10, 3), (32, 100), NOW.timestamp())
    for spent in ({"left": 0}, {"paused": True}, {"ends_at": "2026-10-19T08:59:00+00:00"}, {"ends_at": None},
                  {"clears": ["five_hour"]}):
        bank(**spent)
        assert pick(found, claude_accounts, IDLE)[0] == personal


def test_a_banked_reset_adds_no_room_and_ranks_its_account_first_once_all_are_at_a_limit(
    claude_accounts: tuple[Account, Account], monkeypatch: pytest.MonkeyPatch,
) -> None:
    personal, work = claude_accounts
    sign_in(personal, "sam@home.test")
    sign_in(work, "sam@work.test")
    grant = {"label": "Launch offer", "left": 1, "total": 1, "ends_at": "2026-10-22T16:00:00+00:00",
             "usable_now": True, "needs_limit": False, "paused": False, "clears": ["five_hour", "seven_day"]}

    def bank(cooldown_until: str | None = None, **changed: Any) -> None:
        answer = {"read_at": NOW.isoformat(), "grants": [grant | changed], "cooldown_until": cooldown_until}
        monkeypatch.setattr(resets, "_known", {"sam@work.test": answer})

    bank(ends_at=None)
    found = {
        "personal": record(NOW, (10, 3), (20, 100), NOW.timestamp()),
        "work": record(NOW, (10, 3), (30, 100), NOW.timestamp()),
    }
    assert pick(found, claude_accounts, IDLE)[0] == personal
    bank()
    # Both at their weekly limit: personal's ends first, but work's reset lets the user go on now.
    found = {
        "personal": record(NOW, (10, 3), (100, 10), NOW.timestamp()),
        "work": record(NOW, (10, 3), (100, 50), NOW.timestamp()),
    }
    assert pick(found, claude_accounts, IDLE) == (work, (
        "every account is at a limit; this one holds 1 banked usage-limit reset that ends it, to spend in Claude"
        " Code's limit dialog"))
    # A reset that leaves one of its limits in place, or one on cooldown, gets the account nowhere sooner.
    found["work"] = record(NOW, (100, 3), (100, 50), NOW.timestamp())
    for clears in (["five_hour"], ["seven_day"]):
        bank(clears=clears)
        assert pick(found, claude_accounts, IDLE)[0] == personal
    bank(clears=["five_hour", "seven_day"])
    assert pick(found, claude_accounts, IDLE)[0] == work
    bank(clears=["five_hour", "seven_day"], cooldown_until="2026-10-20T09:00:00+00:00")
    assert pick(found, claude_accounts, IDLE)[0] == personal
    # Only its 5-hour window at its limit: a reset that clears it gets past one that ends sooner elsewhere.
    found = {
        "personal": record(NOW, (100, 1), (20, 100), NOW.timestamp()),
        "work": record(NOW, (100, 4), (20, 100), NOW.timestamp()),
    }
    bank(clears=["five_hour"])
    assert pick(found, claude_accounts, IDLE)[0] == work
    for spent in ({"left": 0}, {"paused": True}, {"ends_at": "2026-10-19T08:59:00+00:00"}):
        bank(clears=["five_hour"], **spent)
        assert pick(found, claude_accounts, IDLE)[0] == personal


def test_new_sessions_are_split_by_weekly_room_per_session(claude_accounts: tuple[Account, Account]) -> None:
    """To-do 262 (2026-10-23 03:30): sessions should be somewhat balanced across the accounts, by number and
    especially the active and recently active ones. That morning work had 37 % of its week left over 30 hours
    (1.23 % per hour) once personal's week reset to 100 % over 168 hours (0.60 % per hour)."""
    personal, work = claude_accounts
    found = {
        "personal": record(NOW, (1, 4), (0, 168), NOW.timestamp()),
        "work": record(NOW, (1, 4), (63, 30), NOW.timestamp()),
    }
    assert pick(found, claude_accounts, IDLE)[0] == work
    # 1.23 / 2 = 0.62 still beats 0.60 / 1; 1.23 / 3 = 0.41 does not.
    assert pick(found, claude_accounts, {"personal": 0.0, "work": 1.0})[0] == work
    account, why = pick(found, claude_accounts, {"personal": 0.0, "work": 2.0})
    assert account == personal
    assert why.startswith("0.60 % of its week per hour for a new session (0.60 % left per hour until its weekly reset, over 0")
    # Sessions split about in proportion to the weekly room per hour, counting the new one: 1.23 / 4 = 0.31 beats
    # 0.60 / 2 = 0.30, while 1.23 / 5 = 0.25 does not.
    assert pick(found, claude_accounts, {"personal": 1.0, "work": 3.0})[0] == work
    assert pick(found, claude_accounts, {"personal": 1.0, "work": 4.0})[0] == personal
    # Load never outweighs a 5-hour window way over.
    found["personal"] = record(NOW, (95, 1), (0, 168), NOW.timestamp())
    assert pick(found, claude_accounts, {"personal": 0.0, "work": 9.0})[0] == work


def test_load_counts_active_and_recent_sessions_whole_and_open_ones_in_part(
    claude_accounts: tuple[Account, Account],
) -> None:
    personal, work = claude_accounts
    def at(session_id: str, state: str, ago: timedelta, account: str, tempo: str = "") -> sessions.Session:
        stamp = (NOW - ago).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        return replace(make_session(session_id, None, state, account=account), updated_at=stamp, tempo=tempo)
    listed = [
        at("a" * 36, "working", timedelta(hours=5), "work", tempo="active"),  # works now: 1
        at("b" * 36, "done", timedelta(minutes=20), "work"),  # changed in the last hour: 1
        at("c" * 36, "stopped", timedelta(hours=3), "work"),  # open, changed today: 0.25
        at("d" * 36, "blocked", timedelta(hours=20), "work"),  # open, changed today: 0.25
        at("e" * 36, "done", timedelta(hours=3), "work"),  # done: 0
        at("f" * 36, "stopped", timedelta(days=2), "work"),  # open but old: 0
        at("0" * 36, "working", timedelta(hours=2), "work", tempo="idle"),  # turn over, waits on a timer: 0.25
        at("1" * 36, "working", timedelta(minutes=5), "personal", tempo="active"),
    ]
    assert accounts.loads([personal, work], listed, NOW) == {"personal": 1.0, "work": 2.75}


def test_starts_count_new_sessions_until_the_listing_shows_them(claude_accounts: tuple[Account, Account]) -> None:
    """Sessions started back to back, or at once in different folders, read a listing that shows none of them: each
    pick counts the earlier ones until the listing shows a new session on their account, so none counts twice.
    The two accounts have equal room, so with equal loads they take turns, personal first."""
    personal, work = claude_accounts
    both = [personal, work]
    found = {
        "personal": record(NOW, (1, 4), (50, 50), NOW.timestamp()),
        "work": record(NOW, (1, 4), (50, 50), NOW.timestamp()),
    }
    def listed_on(account: str, *ids: str) -> list[sessions.Session]:
        stamp = NOW.strftime("%Y-%m-%dT%H:%M:%S.000Z")
        return [replace(make_session(i * 36, None, "working", account=account), updated_at=stamp, tempo="active") for i in ids]

    # Overlapping starts see each other.
    starts = accounts.Starts()
    picked: list[str] = []
    def start() -> None:
        picked.append(starts.pick(both, found, [], NOW)[0].name)
    threads = [threading.Thread(target=start) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(picked) == ["personal", "personal", "work", "work"]

    # One session shown on personal ends one of its two picks, once: personal 1 listed + 1 waiting against work's
    # 2 waiting, so personal; then personal has 3 against 2, so work.
    starts = accounts.Starts()
    assert [starts.pick(both, found, [], NOW)[0].name for _ in range(4)] == ["personal", "work"] * 2
    shown = listed_on("personal", "a")
    assert [starts.pick(both, found, shown, NOW)[0].name for _ in range(2)] == ["personal", "work"]
    # Once the listing shows them all, each counts once: 3 and 3.
    shown = listed_on("personal", "a", "c", "d") + listed_on("work", "b", "e", "f")
    assert starts.pick(both, found, shown, NOW)[0] == personal

    # Listings can come in out of order (each pick reads its listing before its turn): a session that ended a pick
    # ends no later one, even after a listing that did not show it.
    starts = accounts.Starts()
    shown = listed_on("personal", "s")
    assert [starts.pick(both, found, listing, NOW)[0].name for listing in ([], shown, [], shown)] == [
        "personal", "work", "personal", "work",
    ]

    # A start that never shows stops counting after STARTING, and the session that shows late ends the start still
    # waiting rather than the expired one.
    starts = accounts.Starts()
    work_session = listed_on("work", "w")
    assert starts.pick(both, found, work_session, NOW)[0] == personal  # fails to start
    assert starts.pick(both, found, work_session, NOW + timedelta(minutes=4))[0] == personal
    late = NOW + accounts.STARTING + timedelta(seconds=1)
    shown = work_session + listed_on("personal", "p")
    assert accounts.loads(both, shown, late) == {"personal": 1.0, "work": 1.0}
    assert starts.pick(both, found, shown, late)[0] == personal


def pick(found: dict[str, Any], both: tuple[Account, Account], loads: dict[str, float]) -> tuple[Account, str]:
    return accounts.pick(list(both), found, loads, NOW)


def test_readings_match_records_to_accounts_by_signed_in_address(claude_accounts: tuple[Account, Account], tmp_path: Path) -> None:
    personal, work = claude_accounts
    sign_in(personal, "sam@home.test")
    sign_in(work, "sam@work.test")
    path = tmp_path / "rate-limits.json"
    mine = record(NOW, (10, 2), None, NOW.timestamp())
    path.write_text(json.dumps({"accounts": {"sam@work.test": mine, "someone@else.test": mine}}))
    assert accounts.readings([personal, work], path) == {"personal": None, "work": mine | {"session_at": NOW.timestamp()}}


# Limit wakes, per account


def test_a_limit_stop_wakes_when_its_own_account_has_room(
    world: World, claude_accounts: tuple[Account, Account], monkeypatch
) -> None:
    stop = (datetime.now(UTC) - timedelta(minutes=30)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    monkeypatch.setattr(limits, "limit_stop", {SESSION_A: LimitStop(stop, None), SESSION_B: LimitStop(stop, None)}.get)
    world.cache.sessions = [make_session(SESSION_A, pid=None), on_work(make_session(SESSION_B, pid=None))]
    now = datetime.now(UTC)
    later = now.timestamp() - 60
    readings = {
        # Personal is still spent; work answered a call after the stop with room.
        "personal": {"rate_limits": {"five_hour": {"used_percentage": 100, "resets_at": now.timestamp() + HOUR}},
                     "captured_at": later},
        "work": {"rate_limits": {"five_hour": {"used_percentage": 12, "resets_at": now.timestamp() + HOUR}},
                 "captured_at": later},
    }
    conn = db.connect(world.db_path)
    try:
        sent = limits.sync(conn, world.cache.sessions, readings, now, world.checkout.parent)
        told = db.rows(conn.execute("SELECT session_id FROM messages").fetchall())
    finally:
        conn.close()
    assert len(sent) == 1
    assert told == [{"session_id": SESSION_B}]


# The shared links


def test_the_shared_links_are_checked_and_each_problem_is_named(claude_accounts: tuple[Account, Account]) -> None:
    personal, work = claude_accounts
    assert accounts.link_problems((personal, work)) == []  # no work folder yet
    link_shared(personal, work)
    assert accounts.link_problems((personal, work)) == []  # dangling links to the right place are fine
    (work.folder / "settings.json").unlink()
    (work.folder / "settings.json").write_text("{}")
    (work.folder / "skills").unlink()
    (work.folder / "skills").symlink_to(work.folder / "elsewhere")
    (work.folder / "agents").unlink()
    [problem] = accounts.link_problems((personal, work))
    # The words say what is wrong, what it breaks and what to do, with no paths; the paths are in the details.
    assert problem.text == (
        "The work account has stopped sharing your settings, your skills and your subagents with the personal"
        " account. Changes to your permission rules, auto-mode sentences and Cockpit's hooks no longer reach its"
        " sessions, so they may ask before calls you allowed, and their permission dialogs may not show on Cockpit."
        " Skills you add or change no longer reach its sessions. Subagents you add or change no longer reach its"
        " sessions. Ask a session to repair it with the script named in the details."
    )
    assert problem.detail.splitlines() == [
        f"{work.folder / 'settings.json'} is a real file, not a link to {personal.folder / 'settings.json'}. Claude"
        " Code writes a new file in place of a link when it rewrites one, so it may hold changes made on the work"
        f" account: merge them into {personal.folder / 'settings.json'}, remove it, then run the script.",
        f"{work.folder / 'skills'} links to {work.folder / 'elsewhere'}, not to {personal.folder / 'skills'}; point it"
        " back, then run the script.",
        f"{work.folder / 'agents'} is missing; the script links it to {personal.folder / 'agents'}.",
        accounts.SCRIPT,
    ]


def test_projects_reached_through_a_link_is_named_as_the_cause_of_memory_dialogs(
    claude_accounts: tuple[Account, Account],
) -> None:
    personal, work = claude_accounts
    link_shared(personal, work)
    (personal.folder / "projects").unlink()
    (work.folder / "projects").rmdir()
    (personal.folder / "projects").mkdir()
    (work.folder / "projects").symlink_to(personal.folder / "projects")  # the setup before PERM-15
    assert accounts.link_problems((personal, work)) == [accounts.Problem(
        "Sessions on the work account ask you before every memory note they save, because they reach the shared"
        " transcripts folder through a link. Ask a session to mount the folder instead, with the script named in the"
        " details.",
        f"{work.folder / 'projects'} is a link to {personal.folder / 'projects'}; it should be a bind mount of it"
        f" (SPEC PERM-15).\n{accounts.SCRIPT}",
    )]


def test_a_broken_mount_shows_on_the_page_and_is_logged_as_an_error(
    claude_accounts: tuple[Account, Account], monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    personal, work = claude_accounts
    link_shared(personal, work)
    (personal.folder / "projects").unlink()
    (personal.folder / "projects").mkdir()  # a mount that failed at boot: two separate folders
    fake_agents(monkeypatch, {"": []})
    cache = sessions.SessionCache((personal, work), dict)
    with caplog.at_level(logging.ERROR):
        listing = cache.snapshot(wait=False)
    [problem] = listing.account_problems
    assert problem.text.startswith(
        "The work account has stopped sharing your transcripts and memory notes with the personal account. A memory"
        " note saved on one account is missing on the other"
    )
    assert problem.detail.startswith(f"{work.folder / 'projects'} is a folder of its own, not a bind mount of")
    assert not any("stopped sharing" in warning for warning in listing.warnings)  # once, with its paths apart
    assert "Claude accounts no longer share what they should" in caplog.text


def test_an_entry_that_cannot_be_checked_is_named_instead_of_failing_the_page(
    claude_accounts: tuple[Account, Account], monkeypatch: pytest.MonkeyPatch
) -> None:
    personal, work = claude_accounts
    link_shared(personal, work)

    def unreadable(entry: Path, target: Path) -> bool:
        raise PermissionError(13, "Permission denied", str(entry))

    monkeypatch.setattr(accounts, "bind_mount_of", unreadable)
    [problem] = accounts.link_problems((personal, work))
    assert problem.text.startswith("Cockpit could not check what the work account shares with the personal account")
    assert problem.detail == (
        f"Checking {work.folder / 'projects'} failed: [Errno 13] Permission denied: '{work.folder / 'projects'}'"
    )


def test_a_link_that_loops_is_named_instead_of_failing_the_page(claude_accounts: tuple[Account, Account]) -> None:
    personal, work = claude_accounts
    link_shared(personal, work)
    (work.folder / "skills").unlink()
    (work.folder / "skills").symlink_to(work.folder / "skills")
    [problem] = accounts.link_problems((personal, work))
    assert problem.text.startswith("Cockpit could not check what the work account shares")
    assert problem.detail.startswith(f"Checking {work.folder / 'skills'} failed:")


def test_the_page_state_carries_account_problems_with_their_paths_apart(world: World) -> None:
    world.cache.account_problems = [accounts.Problem("The work account has stopped sharing your skills.", "a\nb")]
    state = world.client.get("/api/state").json()
    assert state["account_problems"] == [
        {"text": "The work account has stopped sharing your skills.", "detail": "a\nb"}
    ]


def test_only_the_folder_itself_counts_as_its_bind_mount(tmp_path: Path) -> None:
    target, other = tmp_path / "projects", tmp_path / "other"
    target.mkdir()
    other.mkdir()
    (tmp_path / "alias").symlink_to(tmp_path)
    (tmp_path / "link").symlink_to(target)
    # What a bind mount looks like: a path that is no symlink itself and is the same folder.
    assert accounts.bind_mount_of(tmp_path / "alias" / "projects", target)
    assert not accounts.bind_mount_of(tmp_path / "link", target)  # a symlink, which Claude Code refuses writes through
    assert not accounts.bind_mount_of(other, target)  # a folder of its own: the account no longer shares it
    assert not accounts.bind_mount_of(tmp_path / "missing", target)
    assert not accounts.bind_mount_of(other, tmp_path / "missing")


def test_a_stale_listing_answers_at_once_while_the_next_runs_in_the_background(
    claude_accounts: tuple[Account, Account], monkeypatch: pytest.MonkeyPatch
) -> None:
    personal, work = claude_accounts
    rows: dict[str, Any] = {"": [row(SESSION_A)]}
    commands = fake_agents(monkeypatch, rows)
    listed = threading.Event()
    hold = threading.Event()
    real_list = sessions.list_account

    def slow_list(account: Account, warnings: list[str]) -> list[sessions.Session]:
        hold.wait(5)
        result = real_list(account, warnings)
        listed.set()
        return result

    cache = sessions.SessionCache((personal, work), dict)
    hold.set()
    assert [session.session_id for session in cache.get()] == [SESSION_A]  # the first get waits for its listing
    monkeypatch.setattr(sessions, "list_account", slow_list)
    monkeypatch.setattr(sessions, "CACHE_SECONDS", 0)
    rows[""] = [row(SESSION_B)]
    hold.clear()
    listed.clear()
    # The listing is stale: the page gets the last list at once, and the next listing starts behind it.
    assert [session.session_id for session in cache.get()] == [SESSION_A]
    hold.set()
    assert listed.wait(5)
    monkeypatch.setattr(sessions, "CACHE_SECONDS", 3600)
    for _ in range(100):
        if [session.session_id for session in cache.get()] == [SESSION_B]:
            break
        time.sleep(0.01)
    assert [session.session_id for session in cache.get()] == [SESSION_B]
    count = len(commands)
    # After invalidate, get waits for a listing that started after it.
    rows[""] = [row(SESSION_A)]
    cache.invalidate()
    assert [session.session_id for session in cache.get()] == [SESSION_A]
    assert len(commands) == count + 1
    # The sweeper's snapshot waits for a new listing once the last one expired.
    monkeypatch.setattr(sessions, "CACHE_SECONDS", 0)
    rows[""] = [row(SESSION_B)]
    assert [session.session_id for session in cache.snapshot(wait=True).sessions] == [SESSION_B]
    assert len(commands) == count + 2


def test_a_listing_slower_than_the_cache_time_is_still_reused_after_it(
    claude_accounts: tuple[Account, Account], monkeypatch: pytest.MonkeyPatch
) -> None:
    personal, work = claude_accounts
    commands = fake_agents(monkeypatch, {"": [row(SESSION_A)]})
    real_list = sessions.list_account

    def slow_list(account: Account, warnings: list[str]) -> list[sessions.Session]:
        time.sleep(3)
        return real_list(account, warnings)

    monkeypatch.setattr(sessions, "list_account", slow_list)
    monkeypatch.setattr(sessions, "CACHE_SECONDS", 2)
    cache = sessions.SessionCache((personal, work), dict)
    cache.get()
    count = len(commands)
    # Its age counts from when it finished, so the next get answers from it and starts no listing.
    assert [session.session_id for session in cache.get()] == [SESSION_A]
    assert len(commands) == count and not cache._refreshing


def test_a_call_that_waits_behind_a_listing_takes_it_without_listing_again(
    claude_accounts: tuple[Account, Account], monkeypatch: pytest.MonkeyPatch
) -> None:
    personal, work = claude_accounts
    rows: dict[str, Any] = {"": [row(SESSION_A)]}
    commands = fake_agents(monkeypatch, rows)
    hold = threading.Event()
    real_list = sessions.list_account

    def held_list(account: Account, warnings: list[str]) -> list[sessions.Session]:
        hold.wait(5)
        return real_list(account, warnings)

    monkeypatch.setattr(sessions, "CACHE_SECONDS", 60)
    cache = sessions.SessionCache((personal, work), dict)
    cache.get()
    cache._finished -= 120  # the listing expired a minute ago
    monkeypatch.setattr(sessions, "list_account", held_list)
    rows[""] = [row(SESSION_B)]
    cache.get()  # the next listing starts in the background and waits on `hold`
    count = len(commands)
    # The sweeper's call waits behind that listing and takes it, as it finished after the call was made.
    answers: list[sessions.Listing] = []
    waiting = threading.Thread(target=lambda: answers.append(cache.snapshot(wait=True)))
    waiting.start()
    hold.set()
    waiting.join(10)
    assert [session.session_id for session in answers[0].sessions] == [SESSION_B]
    assert len(commands) == count + 1


def test_a_background_listing_queued_behind_a_waiting_call_does_not_list_again(
    claude_accounts: tuple[Account, Account], monkeypatch: pytest.MonkeyPatch
) -> None:
    personal, work = claude_accounts
    rows: dict[str, Any] = {"": [row(SESSION_A)]}
    commands = fake_agents(monkeypatch, rows)
    hold = threading.Event()
    started = threading.Event()
    real_list = sessions.list_account

    def held_list(account: Account, warnings: list[str]) -> list[sessions.Session]:
        started.set()
        hold.wait(5)
        return real_list(account, warnings)

    monkeypatch.setattr(sessions, "CACHE_SECONDS", 60)
    cache = sessions.SessionCache((personal, work), dict)
    cache.get()
    cache._finished -= 120  # the listing expired a minute ago
    monkeypatch.setattr(sessions, "list_account", held_list)
    rows[""] = [row(SESSION_B)]
    count = len(commands)
    waiting = threading.Thread(target=lambda: cache.snapshot(wait=True))
    waiting.start()  # the sweeper's call lists, held on `hold`
    assert started.wait(5)
    cache.get()  # a page poll meanwhile queues a background listing behind it
    hold.set()
    waiting.join(10)
    for _ in range(500):
        with cache._lock:
            if not cache._refreshing:
                break
        time.sleep(0.01)
    assert not cache._refreshing
    assert [session.session_id for session in cache.get()] == [SESSION_B]
    assert len(commands) == count + 1
