from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from cockpit import codex

NOW = datetime(2026, 10, 12, 10, 0, tzinfo=UTC)
SESSION = "01a12f79-df9d-79e3-ad34-6b3671db75bf"
CHILD = "01a11b5f-b5a5-7ec2-85af-491cd172ea5c"


def at(hours: float) -> str:
    return (NOW - timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def meta(hours: float, source: Any, cwd: str = "/home/fela/dev/keeper/algo") -> dict[str, Any]:
    return {"timestamp": at(hours), "type": "session_meta", "payload": {"id": SESSION, "cwd": cwd, "source": source}}


def count(hours: float, total_input: int, cached: int, output: int, reasoning: int = 0, used: float = 3.0,
          resets: datetime = NOW + timedelta(days=5)) -> dict[str, Any]:
    usage = {"input_tokens": total_input, "cached_input_tokens": cached, "output_tokens": output,
             "reasoning_output_tokens": reasoning, "total_tokens": total_input + output}
    return {"timestamp": at(hours), "type": "event_msg", "payload": {
        "type": "token_count", "info": {"total_token_usage": usage, "last_token_usage": usage},
        "rate_limits": {"limit_id": "codex", "primary": {"used_percent": used, "window_minutes": 10080,
                                                         "resets_at": int(resets.timestamp())},
                        "secondary": None, "plan_type": "pro"}}}


def rollout(root: Path, session_id: str, entries: list[dict[str, Any]]) -> Path:
    path = root / "2026" / "10" / "12" / f"rollout-2026-10-12T09-37-59-{session_id}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as handle:
        for entry in entries:
            # Codex writes compact JSON, which the index looks for before parsing a line.
            handle.write(json.dumps(entry, separators=(",", ":")) + "\n")
    return path


def indexed(root: Path) -> codex.CodexIndex:
    index = codex.CodexIndex(root)
    index.refresh(NOW)
    return index


def test_each_count_adds_what_grew_since_the_last(tmp_path: Path) -> None:
    rollout(tmp_path, SESSION, [
        meta(3, "exec"),
        count(3, 1000, 600, 50, reasoning=20),
        # Codex can repeat a count; it adds nothing.
        count(3, 1000, 600, 50, reasoning=20),
        count(2, 2500, 1800, 90, reasoning=30),
    ])
    summary = indexed(tmp_path).summary(NOW - timedelta(days=1), NOW)
    assert summary["total"] == {"fresh": 700, "cached": 1800, "output": 90, "reasoning": 30}
    [row] = summary["sessions"]
    assert (row["session_id"], row["source"], row["cwd"], row["calls"]) == (SESSION, "exec", "/home/fela/dev/keeper/algo", 2)


def test_the_period_counts_what_grew_in_it(tmp_path: Path) -> None:
    rollout(tmp_path, SESSION, [meta(30, "cli"), count(30, 1000, 0, 10), count(2, 3000, 0, 40)])
    index = indexed(tmp_path)
    assert index.summary(NOW - timedelta(days=1), NOW)["total"]["fresh"] == 2000
    assert index.summary(NOW - timedelta(days=7), NOW)["total"]["fresh"] == 3000


def test_a_count_below_the_last_starts_again(tmp_path: Path) -> None:
    rollout(tmp_path, SESSION, [meta(3, "exec"), count(3, 5000, 0, 100), count(2, 800, 0, 20)])
    assert indexed(tmp_path).summary(NOW - timedelta(days=1), NOW)["total"]["fresh"] == 5800


def test_a_subagent_session_says_so(tmp_path: Path) -> None:
    source = {"subagent": {"thread_spawn": {"parent_thread_id": SESSION, "depth": 1}}}
    rollout(tmp_path, CHILD, [meta(3, source), count(3, 100, 0, 10)])
    assert indexed(tmp_path).summary(NOW - timedelta(days=1), NOW)["sessions"][0]["source"] == "subagent"


def test_the_weekly_meter_is_the_latest_count(tmp_path: Path) -> None:
    rollout(tmp_path, SESSION, [meta(5, "exec"), count(5, 100, 0, 10, used=40.0), count(1, 200, 0, 20, used=42.0)])
    rollout(tmp_path, CHILD, [meta(3, "exec"), count(3, 100, 0, 10, used=41.0)])
    index = indexed(tmp_path)
    week = index.summary(NOW - timedelta(days=1), NOW)["week"]
    assert (week["used"], week["plan"], week["captured_at"]) == (42.0, "pro", at(1))
    assert week["resets_at"] == (NOW + timedelta(days=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    # Two of the week's seven days are gone; 42 % used is near the pace, as the status line counts it.
    assert (week["elapsed"], week["pace"]) == (29, "near")
    # Once the week has reset, its use is unknown until Codex counts again.
    later = index.summary(NOW - timedelta(days=1), NOW + timedelta(days=6))["week"]
    assert (later["used"], later["elapsed"], later["pace"]) == (None, None, None)


def test_the_index_reads_only_what_was_appended(tmp_path: Path) -> None:
    path = rollout(tmp_path, SESSION, [meta(3, "exec"), count(3, 1000, 0, 10)])
    index = indexed(tmp_path)
    rollout(tmp_path, SESSION, [count(2, 1500, 0, 20)])
    with path.open("a") as handle:
        handle.write('{"timestamp": "unfinished')
    index.refresh(NOW)
    assert index.summary(NOW - timedelta(days=1), NOW)["total"]["fresh"] == 1500
