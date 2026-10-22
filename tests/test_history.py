"""An item's history: each thing the user asked or did, what came back, and how the time between went
(SPEC VIEW-10, VIEW-13, history.py)."""

from __future__ import annotations

import json
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from cockpit import db, history
from tests.conftest import SESSION_A, World
from tests.test_api import put_item, put_step

NOW = datetime(2026, 10, 14, 12, 0, tzinfo=UTC)
LONG = "Rename the ticket to pipeline reproducibility and create five subtickets with priorities, " * 3


def connect(world: World) -> sqlite3.Connection:
    return db.connect(world.db_path)


def versions(conn: sqlite3.Connection, step_id: int) -> list[dict[str, Any]]:
    return db.rows(conn.execute("SELECT * FROM step_versions WHERE step_id = ? ORDER BY id", (step_id,)).fetchall())


def test_a_put_that_changes_the_text_keeps_a_version_and_a_score_change_does_not(world: World) -> None:
    put_item(world)
    step = put_step(world)["step"]
    put_step(world, score=80)
    put_step(world, ask="Approve PR 1 now", details=[{"title": "Checks", "body": "CI green"}])
    conn = connect(world)
    kept = versions(conn, step["id"])
    assert [version["ask"] for version in kept] == ["Approve PR 1", "Approve PR 1 now"]
    assert kept[1]["details"] == [{"title": "Checks", "body": "CI green"}]
    assert kept[1]["actor"] == "agent:sweep"


def turn(at: str, ms: int) -> dict[str, Any]:
    return {"type": "system", "subtype": "turn_duration", "durationMs": ms, "timestamp": at, "sessionId": SESSION_A}


def reply(at: str, text: str, message_id: str) -> dict[str, Any]:
    return {
        "type": "assistant", "timestamp": at, "isSidechain": False,
        "message": {"id": message_id, "role": "assistant", "stop_reason": "end_turn",
                    "content": [{"type": "text", "text": text}]},
    }


def transcript(folder: Path, *entries: dict[str, Any]) -> Path:
    project = folder / "-home-sam-dev-algo"
    project.mkdir(parents=True, exist_ok=True)
    path = project / f"{SESSION_A}.jsonl"
    with path.open("a") as handle:
        handle.write("".join(json.dumps(entry, separators=(",", ":")) + "\n" for entry in entries))
    return path


def test_turns_are_read_once_each_with_the_reply_that_ended_them(world: World, transcripts: Path) -> None:
    conn = connect(world)
    path = transcript(
        transcripts,
        reply("2026-10-14T10:00:00.000Z", "Renamed it.", "m1"),
        turn("2026-10-14T10:00:01.000Z", 61_000),
        reply("2026-10-14T10:05:00.000Z", "Still working", "m2"),
    )
    assert history.read_turns(conn, SESSION_A, path) == 1
    transcript(transcripts, turn("2026-10-14T10:05:02.000Z", 2_000))
    assert history.read_turns(conn, SESSION_A, path) == 1
    assert history.read_turns(conn, SESSION_A, path) == 0
    turns = db.rows(conn.execute("SELECT started_at, ended_at, reply FROM session_turns ORDER BY id").fetchall())
    assert turns == [
        {"started_at": "2026-10-14T09:59:00Z", "ended_at": "2026-10-14T10:00:01Z", "reply": "Renamed it."},
        {"started_at": "2026-10-14T10:05:00Z", "ended_at": "2026-10-14T10:05:02Z", "reply": "Still working"},
    ]


def test_a_reply_past_the_limit_says_where_it_was_cut(world: World, transcripts: Path) -> None:
    conn = connect(world)
    path = transcript(transcripts, reply("2026-10-14T10:00:00.000Z", "a" * (history.REPLY_CHARS + 5), "m1"),
                      turn("2026-10-14T10:00:01.000Z", 1_000))
    assert history.read_turns(conn, SESSION_A, path) == 1
    kept = conn.execute("SELECT reply FROM session_turns").fetchone()[0]
    assert kept == "a" * history.REPLY_CHARS + "\n\n[Cut at 20,000 characters; the rest is in the session.]"


def message(conn: sqlite3.Connection, item_id: int, step_id: int | None, text: str, at: str) -> int:
    return conn.execute(
        "INSERT INTO messages (author, item_id, session_id, step_id, text, state, created_at, sent_at)"
        " VALUES ('user', ?, ?, ?, ?, 'sent', ?, ?)",
        (item_id, SESSION_A, step_id, text, at, at),
    ).lastrowid


def test_each_action_pairs_with_the_rewrite_of_its_step_or_else_the_agents_reply(world: World, transcripts: Path) -> None:
    item = put_item(world, sessions=[SESSION_A])
    step = put_step(world)["step"]
    conn = connect(world)
    conn.execute("UPDATE step_versions SET at = '2026-10-14T08:00:00Z' WHERE step_id = ?", (step["id"],))
    message(conn, item["id"], step["id"], LONG, "2026-10-14T09:00:00Z")
    conn.execute(
        "INSERT INTO step_versions (step_id, at, actor, ask, why, body, details, draft, answers, command, permission)"
        " VALUES (?, '2026-10-14T09:20:00Z', 'agent:sweep', 'Pick the first subticket', 'Five are made', ?, '[]',"
        " '', '[]', 'null', 'null')",
        (step["id"], "**What changes.** " + "Each subticket has a priority and an owner. " * 4),
    )
    message(conn, item["id"], step["id"], "Start with the first", "2026-10-14T10:00:00Z")
    path = transcript(
        transcripts,
        reply("2026-10-14T09:19:00.000Z", "Made them.", "m1"),
        turn("2026-10-14T09:19:30.000Z", 1_140_000),
        reply("2026-10-14T10:30:00.000Z", "Started on it; a step follows.", "m2"),
        turn("2026-10-14T10:30:05.000Z", 300_000),
    )
    history.read_turns(conn, SESSION_A, path)

    found = history.item_history(conn, item["id"], NOW, set())
    first, second = found["entries"]
    assert first["you"]["text"] == LONG and first["you"]["summary"] is None
    assert first["answer"]["kind"] == "step"
    assert first["answer"]["text"] == "Pick the first subticket"
    assert second["answer"] == {
        "kind": "reply", "at": "2026-10-14T10:30:05Z", "session_id": SESSION_A,
        "text": "Started on it; a step follows.", "summary": None,
    }
    # From the first message to the second: the agent's turn, then the rewritten step waits on the user.
    assert first["after"]["time"]["seconds"] == {"you": 0, "agent": 1140, "waiting_on_you": 2400, "waiting": 60}
    # The long message and the long step that answered it wait for a summary; the short ones show whole.
    waiting = [record["ref"] for record in conn.execute("SELECT ref FROM summaries WHERE ref NOT LIKE 'story:%' ORDER BY ref")]
    assert waiting == ["message:1", "version:2"]

    def ask(kind: str, text: str) -> str:
        return f"{kind}: {text[:20]}"

    while history.summarize_next(conn, ask) is not None:
        pass
    again = history.item_history(conn, item["id"], NOW, set())
    assert again["entries"][0]["you"]["summary"] == f"message: {LONG[:20]}"
    assert again["entries"][0]["answer"]["summary"] == "version: Pick the first subti"


def test_an_item_with_an_open_step_and_an_earlier_exchange_gets_its_story_kept_until_a_newer_one_is_written(
    world: World,
) -> None:
    item = put_item(world)
    step = put_step(world)["step"]
    conn = connect(world)
    conn.execute("UPDATE step_versions SET at = '2026-10-14T08:00:00Z' WHERE step_id = ?", (step["id"],))
    message(conn, item["id"], step["id"], "Why is this needed?", "2026-10-14T09:00:00Z")
    # One exchange: nothing before it to tell, so no story.
    assert history.item_history(conn, item["id"], NOW, set())["story"] is None

    message(conn, item["id"], step["id"], "Merge it", "2026-10-14T10:00:00Z")
    found = history.item_history(conn, item["id"], NOW, set())
    assert found["story"] == {"lines": None, "made_at": None, "current": False, "failed": None}
    asked = conn.execute("SELECT text FROM summaries WHERE ref LIKE 'story:%'").fetchone()["text"]
    assert "Task: PR 1" in asked and "Why is this needed?" in asked and "Merge it" in asked

    stories: list[str] = []

    def ask(kind: str, text: str) -> str:
        stories.append(kind)
        return f"14 Oct: You asked why\n14 Oct: Story {len(stories)}"

    while history.summarize_next(conn, ask) is not None:
        pass
    assert history.item_history(conn, item["id"], NOW, set())["story"]["lines"] == [
        {"date": "14 Oct", "text": "You asked why"}, {"date": "14 Oct", "text": "Story 1"}]

    # The history changes twice before Claude gets to it: the last story shows meanwhile, and only the newest
    # history waits for a new one.
    message(conn, item["id"], step["id"], "Also the tests", "2026-10-14T11:00:00Z")
    history.item_history(conn, item["id"], NOW, set())
    message(conn, item["id"], step["id"], "And the docs", "2026-10-14T11:30:00Z")
    again = history.item_history(conn, item["id"], NOW, set())["story"]
    assert (again["lines"][-1]["text"], again["current"]) == ("Story 1", False)
    assert conn.execute("SELECT COUNT(*) FROM summaries WHERE ref LIKE 'story:%' AND summary IS NULL").fetchone()[0] == 1
    while history.summarize_next(conn, ask) is not None:
        pass
    assert history.item_history(conn, item["id"], NOW, set())["story"]["lines"][-1]["text"] == "Story 2"
    assert stories == ["story", "story"]

    # Once its last step closes, no card shows the item, so it gets no story.
    conn.execute("UPDATE steps SET status = 'done' WHERE id = ?", (step["id"],))
    assert history.item_history(conn, item["id"], NOW, set())["story"] is None


def test_a_story_without_a_date_on_each_line_is_not_kept(world: World) -> None:
    item = put_item(world)
    step = put_step(world)["step"]
    conn = connect(world)
    message(conn, item["id"], step["id"], "Why is this needed?", "2026-10-14T09:00:00Z")
    message(conn, item["id"], step["id"], "Merge it", "2026-10-14T10:00:00Z")
    history.item_history(conn, item["id"], NOW, set())

    def paragraph(kind: str, text: str) -> str:
        return "On 14 Oct you asked why it is needed. Then you asked to merge it."

    while history.summarize_next(conn, paragraph) is not None:
        pass
    story = history.item_history(conn, item["id"], NOW, set())["story"]
    assert story["lines"] is None
    assert story["failed"].startswith("a line of the story has no date first")


def test_a_failed_summary_is_kept_with_its_error_and_not_asked_again(world: World) -> None:
    item = put_item(world)
    conn = connect(world)
    message(conn, item["id"], None, LONG, "2026-10-14T09:00:00Z")
    history.item_history(conn, item["id"], NOW, set())

    def broken(kind: str, text: str) -> str:
        raise history.SummaryError("claude exited with 1")

    assert history.summarize_next(conn, broken) is not None
    assert history.summarize_next(conn, broken) is None
    record = conn.execute("SELECT summary, failed FROM summaries").fetchone()
    assert (record["summary"], record["failed"]) == (None, "claude exited with 1")


def test_the_time_between_counts_each_moment_once_strongest_first() -> None:
    split = history.time_split(
        {
            "you": [("2026-10-14T10:10:00Z", "2026-10-14T10:20:00Z")],
            "agent": [("2026-10-14T10:00:00Z", "2026-10-14T10:15:00Z"), ("2026-10-14T10:14:00Z", "2026-10-14T10:30:00Z")],
            "waiting_on_you": [("2026-10-14T10:30:00Z", "2026-10-14T11:00:00Z")],
        },
        "2026-10-14T10:05:00Z",
        "2026-10-14T11:30:00Z",
    )
    assert [segment[2] for segment in split["segments"]] == ["agent", "you", "agent", "waiting_on_you", "waiting"]
    assert split["seconds"] == {"you": 600, "agent": 900, "waiting_on_you": 1800, "waiting": 1800}


def test_the_page_reads_an_items_history_and_a_missing_item_is_404(world: World) -> None:
    item = put_item(world)
    put_step(world)
    response = world.client.get(f"/api/items/{item['id']}/history")
    assert response.status_code == 200, response.text
    assert response.json()["entries"] == []
    assert world.client.get("/api/items/999/history").status_code == 404
