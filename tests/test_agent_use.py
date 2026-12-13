"""Gemini's and Grok's use on the Usage page (SPEC SESSION-10), read from the files their CLIs keep."""

from __future__ import annotations

import json
import logging
import sqlite3
import time
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from cockpit import agent_use, auth, config, gemini_usage
from cockpit.app import create_app
from cockpit.views import read as read_view
from tests.conftest import COOKIE_KEY, EMAIL, ORIGIN, World

NOW = datetime.now(UTC).replace(microsecond=0)
GEMINI = "11111111-1111-4111-8111-111111111111"
GROK = "22222222-2222-4222-8222-222222222222"


def at(minutes_ago: int) -> str:
    return (NOW - timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")


def gemini_call(minutes_ago: int, fresh: int, cached: int, output: int, model: str = "gemini-4-neon-high") -> dict[str, Any]:
    # Antigravity's input_tokens leaves the cached input out.
    return {"type": "PLANNER_RESPONSE", "created_at": at(minutes_ago), "model": model,
            "input_tokens": fresh, "cache_read_tokens": cached, "output_tokens": output}


def gemini_session(brain: Path, session_id: str, entries: list[dict[str, Any]], tail: str = "") -> Path:
    logs = brain / session_id / ".system_generated" / "logs"
    logs.mkdir(parents=True, exist_ok=True)
    path = logs / "transcript_full.jsonl"
    path.write_text("".join(json.dumps(entry) + "\n" for entry in entries) + tail)
    return path


def grok_turn(minutes_ago: int, inputs: int, cached: int, output: int, reasoning: int, ticks: int) -> dict[str, Any]:
    # Grok's inputTokens counts the cached input within it.
    return {"turnNumber": 1, "endedAt": at(minutes_ago), "inputTokens": inputs, "cachedReadTokens": cached,
            "outputTokens": output, "reasoningTokens": reasoning, "totalTokens": inputs + output, "modelCalls": 3,
            "costUsdTicks": ticks, "primaryModelId": "grok-4.7-build"}


def grok_session(root: Path, session_id: str, turns: list[dict[str, Any]], cwd: str = "/example/parser") -> None:
    folder = root / "%2Fexample%2Fparser" / session_id
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "usage.json").write_text(json.dumps({"sessionId": session_id, "turns": turns}))
    (folder / "summary.json").write_text(json.dumps({"info": {"id": session_id, "cwd": cwd},
                                                    "generated_title": "Fix the parser"}))


def test_gemini_calls_add_up_per_session_and_leave_out_what_is_older(tmp_path: Path) -> None:
    brain = tmp_path / "brain"
    gemini_session(brain, GEMINI, [
        {"type": "USER_INPUT", "created_at": at(100), "content": "<USER_REQUEST>\nFix it\n</USER_REQUEST>"},
        gemini_call(90, 1000, 0, 50),
        gemini_call(10, 200, 900, 70, "gemini-4-hydrogen-high"),
        gemini_call(60 * 24 * 3, 5000, 0, 5000),
    ])
    use = agent_use.GeminiUse(brain).summary(NOW - timedelta(days=1), NOW)
    assert use["total"] == {"fresh": 1200, "cached": 900, "output": 120, "reasoning": 0}
    assert use["calls"] == 2
    # Antigravity records no price.
    assert use["usd"] is None
    [row] = use["sessions"]
    assert row["session_id"] == GEMINI
    assert row["models"] == ["gemini-4-hydrogen-high", "gemini-4-neon-high"]
    assert (row["first"], row["last"]) == (at(90), at(10))


def test_gemini_takes_a_sessions_title_and_folder_from_antigravitys_summaries(tmp_path: Path) -> None:
    brain = tmp_path / "brain"
    gemini_session(brain, GEMINI, [gemini_call(5, 1, 0, 1)])
    with sqlite3.connect(tmp_path / "conversation_summaries.db") as db:
        db.execute("CREATE TABLE conversation_summaries (conversation_id text, title text, preview text, workspace_uris text)")
        db.execute("INSERT INTO conversation_summaries VALUES (?, '', 'Organizing the talks', ?)",
                   (GEMINI, json.dumps(["file:///example/my%20talks"])))
    [row] = agent_use.GeminiUse(brain).summary(NOW - timedelta(days=1), NOW)["sessions"]
    assert (row["title"], row["cwd"]) == ("Organizing the talks", "/example/my talks")


def test_a_half_written_last_line_waits_for_the_next_read(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    brain = tmp_path / "brain"
    path = gemini_session(brain, GEMINI, [gemini_call(5, 10, 0, 1)], tail='{"type": "PLANNER_RESP')
    index = agent_use.GeminiUse(brain)
    assert index.summary(NOW - timedelta(days=1), NOW)["calls"] == 1
    assert not caplog.records
    path.write_text(json.dumps(gemini_call(5, 10, 0, 1)) + "\n" + json.dumps(gemini_call(1, 20, 0, 2)) + "\n")
    assert index.summary(NOW - timedelta(days=1), NOW)["total"]["fresh"] == 30


def test_an_unreadable_line_is_logged_and_the_rest_still_counts(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    brain = tmp_path / "brain"
    broken = gemini_call(2, 1, 0, 1)
    del broken["output_tokens"]
    gemini_session(brain, GEMINI, [broken, gemini_call(1, 10, 0, 1)], tail="not json\n")
    index = agent_use.GeminiUse(brain)
    with caplog.at_level(logging.ERROR):
        assert index.summary(NOW - timedelta(days=1), NOW)["total"]["fresh"] == 10
        index.summary(NOW - timedelta(days=1), NOW)
    # Once per file as it stands, not on every read of the page.
    assert len([record for record in caplog.records if "2 unreadable" in record.getMessage()]) == 1


def test_grok_turns_split_cached_input_out_and_carry_their_price(tmp_path: Path) -> None:
    root = tmp_path / "sessions"
    grok_session(root, GROK, [grok_turn(30, 1000, 800, 100, 40, 2_000_000_000), grok_turn(5, 500, 0, 20, 0, 500_000_000)])
    use = agent_use.GrokUse(root).summary(NOW - timedelta(days=1), NOW)
    assert use["total"] == {"fresh": 700, "cached": 800, "output": 120, "reasoning": 40}
    assert use["calls"] == 6
    assert use["usd"] == pytest.approx(0.25)
    [row] = use["sessions"]
    assert (row["title"], row["cwd"], row["models"]) == ("Fix the parser", "/example/parser", ["grok-4.7-build"])


def test_a_forked_grok_session_does_not_count_the_history_it_took_over_twice(tmp_path: Path) -> None:
    root = tmp_path / "sessions"
    shared = grok_turn(30, 100, 0, 10, 0, 0)
    grok_session(root, GROK, [shared])
    grok_session(root, "33333333-3333-4333-8333-333333333333", [shared, grok_turn(5, 200, 0, 20, 0, 0)])
    assert agent_use.GrokUse(root).summary(NOW - timedelta(days=1), NOW)["total"]["fresh"] == 300


def test_a_broken_grok_file_is_logged_once(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    root = tmp_path / "sessions"
    grok_session(root, GROK, [grok_turn(5, 100, 0, 10, 0, 0)])
    next(root.glob("*/*/usage.json")).write_text('{"turns": [{}]}')
    index = agent_use.GrokUse(root)
    index.summary(NOW - timedelta(days=1), NOW)
    index.hours(NOW - timedelta(days=1), NOW)
    assert len([record for record in caplog.records if "failed" in record.getMessage()]) == 1


def test_use_is_summed_per_hour(tmp_path: Path) -> None:
    root = tmp_path / "sessions"
    grok_session(root, GROK, [grok_turn(0, 100, 40, 10, 0, 1_000_000_000)])
    [hour] = agent_use.GrokUse(root).hours(NOW - timedelta(days=1), NOW)
    assert hour == {"hour": at(0)[:13] + ":00:00Z", "calls": 3,
                    "tokens": {"fresh": 60, "cached": 40, "output": 10, "reasoning": 0}, "usd": 0.1}


def test_no_folder_yet_is_no_use(tmp_path: Path) -> None:
    for index in (agent_use.GeminiUse(tmp_path / "none"), agent_use.GrokUse(tmp_path / "none")):
        assert index.summary(NOW - timedelta(days=1), NOW)["sessions"] == []


def report(world: World, providers: tuple[str, ...]) -> dict[str, Any]:
    app = create_app(replace(world.settings, providers=providers), world.deliverer, world.cache,
                     world.spend_index, world.codex_index, [], read_view)
    browser = TestClient(app, base_url=ORIGIN)
    browser.cookies.set(auth.SESSION_COOKIE, auth.session_cookie_value(COOKIE_KEY, EMAIL, int(time.time()) + 3600))
    return browser.get("/api/spend", params={"period": "1"}).json()


def test_the_report_carries_each_enabled_agents_use(world: World, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gemini_usage, "run_quota", lambda: "Gemini Models\tWeekly Limit Remaining\t88%\t\n")
    gemini_session(config.GEMINI_BRAIN, GEMINI, [gemini_call(5, 10, 0, 1)])
    grok_session(config.GROK_SESSIONS, GROK, [grok_turn(5, 100, 0, 10, 0, 1_000_000_000)])
    gemini, grok = report(world, ("claude", "gemini", "grok"))["agents"]
    assert (gemini["provider"], gemini["total"]["fresh"]) == ("gemini", 10)
    # Gemini's limits come from Antigravity, as at the foot of the page; Grok reports none Cockpit can read.
    assert set(gemini["limits"]) == {"groups", "captured_at", "error"}
    assert (grok["provider"], grok["usd"], grok["limits"]) == ("grok", 0.1, None)
    [row] = grok["sessions"]
    assert row["name"] == "Fix the parser"
    assert [hour["calls"] for hour in grok["hours"]] == [3]


def test_a_disabled_agent_is_left_out(world: World) -> None:
    grok_session(config.GROK_SESSIONS, GROK, [grok_turn(5, 100, 0, 10, 0, 0)])
    assert report(world, ("claude",))["agents"] == []


def test_gemini_meter_prefers_reported_usage_and_marks_incomplete_prices(tmp_path: Path) -> None:
    from cockpit.session_meters import gemini_update

    gemini_session(tmp_path, "example", [gemini_call(3, 500, 0, 10, "unknown"), gemini_call(1, 1000, 2000, 100, "gemini-pro-orchestrator-neon")])
    use = agent_use.GeminiUse(tmp_path)
    meter = use.meter("example", None)
    assert meter["context"]["tokens"] == 3000 and not meter["context"]["window"]
    assert meter["cost"]["usd"] == pytest.approx(.0048)
    assert meter["cost"]["skipped"] == 1
    reported = gemini_update({"used": 30, "size": 300, "cost": {"currency": "USD", "amount": 1.25}})
    assert use.meter("example", reported)["cost"] == {"reported": True, "usd": 1.25}
    context = gemini_update({"used": 30, "size": 300, "cost": {"currency": "EUR", "amount": 1}})
    assert use.meter("example", context)["cost"] == meter["cost"]
    assert gemini_update({"used": -1, "size": 0, "cost": {"currency": "USD", "amount": -1}}) is None
