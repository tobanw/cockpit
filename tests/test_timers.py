from __future__ import annotations

import sqlite3
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from cockpit import db, store
from tests.conftest import ORIGIN, SESSION_A, World

ITEM = "gh:Keeper-Dating/algo#7"


def _steps(world: World, *needs: str) -> list[int]:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    agent.put("/api/items", json={"key": ITEM, "title": "PR 7", "sessions": [SESSION_A]}, headers=world.agent())
    return [
        agent.post("/api/steps", json={"item_key": ITEM, "need": need, "ask": "Review"}, headers=world.agent()).json()["step"]["id"]
        for need in needs
    ]


def _start(world: World, step_id: int) -> dict:
    response = world.client.post(f"/api/steps/{step_id}/timer/start", headers=world.user())
    assert response.status_code == 200, response.text
    return response.json()


def _spans(world: World) -> list[tuple[int, str | None]]:
    conn = sqlite3.connect(world.db_path)
    try:
        return conn.execute("SELECT step_id, ended_by FROM time_spans ORDER BY id").fetchall()
    finally:
        conn.close()


def _state(world: World) -> dict:
    return world.client.get("/api/state").json()


def test_a_step_starts_paused_until_user_presses_play(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    assert _spans(world) == []
    assert _state(world)["timer"] is None


def test_play_starts_the_timer_and_the_header_shows_it(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    assert _start(world, step) == {"started": True}
    assert _start(world, step) == {"started": False}
    state = _state(world)
    assert state["timer"]["step_id"] == step and state["timer"]["item_title"] == "PR 7"
    shown = next(entry for entry in state["queue"] + state["ready_next"] if entry["id"] == step)
    assert shown["timer"]["started_at"]
    item = next(entry for entry in state["items"] if entry["key"] == ITEM)
    assert item["time_spent"]["started_at"] == state["timer"]["started_at"]


def test_play_puts_user_on_the_step_and_switching_applies_what_waited(world: World) -> None:
    first, second = _steps(world, "review@a1", "reply:b")
    assert _state(world)["queue"][0]["user_on_it"] is False
    _start(world, first)
    assert _state(world)["queue"][0]["user_on_it"] is True
    agent = TestClient(world.client.app, base_url=ORIGIN)
    assert agent.post(f"/api/steps/{first}/done", json={}, headers=world.agent()).json()["held"]
    assert [entry["id"] for entry in _state(world)["queue"]] == [first, second]
    _start(world, second)
    assert [entry["id"] for entry in _state(world)["queue"]] == [second]


def test_one_timer_runs_at_a_time(world: World) -> None:
    first, second = _steps(world, "review@a1", "reply:b")
    _start(world, first)
    _start(world, second)
    assert _spans(world) == [(first, "switch"), (second, None)]


def test_pause_then_play(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    _start(world, step)
    assert world.client.post(f"/api/steps/{step}/timer/pause", headers=world.user()).status_code == 200
    assert _state(world)["timer"] is None
    assert next(entry for entry in _state(world)["queue"] if entry["id"] == step)["timer"]["started_at"] is None
    assert _start(world, step) == {"started": True}
    assert world.client.post(f"/api/steps/{step}/timer/pause", headers=world.user()).status_code == 200
    assert world.client.post(f"/api/steps/{step}/timer/pause", headers=world.user()).status_code == 409
    assert _spans(world) == [(step, "pause"), (step, "pause")]


def test_a_snoozed_step_starts_no_timer(world: World) -> None:
    # A play the page still sends again after the step was snoozed, here or on another device, starts nothing.
    (step,) = _steps(world, "review@a1")
    world.client.post(f"/api/steps/{step}/snooze", json={"until": "2099-01-01T08:00:00Z"}, headers=world.user())
    refused = world.client.post(f"/api/steps/{step}/timer/start", headers=world.user())
    assert refused.status_code == 409 and refused.json()["detail"] == f"step {step} is snoozed"
    assert _spans(world) == []


def test_a_held_change_whose_apply_fails_waits_for_the_next_release(world: World, monkeypatch: pytest.MonkeyPatch) -> None:
    first, second = _steps(world, "review@a1", "reply:b")
    _start(world, first)
    agent = TestClient(world.client.app, base_url=ORIGIN)
    assert agent.post(f"/api/steps/{first}/done", json={}, headers=world.agent()).json()["held"]
    conn = db.connect(world.db_path)
    conn.execute("UPDATE time_spans SET ended_at = started_at, ended_by = 'pause'")

    def broken(*args: object) -> None:
        raise RuntimeError("disk full")

    monkeypatch.setattr(store, "step_action", broken)
    with pytest.raises(RuntimeError):
        store.release_held(conn)
    assert conn.execute("SELECT COUNT(*) FROM held_changes").fetchone()[0] == 1
    monkeypatch.undo()
    assert store.release_held(conn) == 1
    conn.close()
    assert [entry["id"] for entry in _state(world)["queue"]] == [second]


def test_done_and_hand_off_stop_the_timer(world: World) -> None:
    done, handed = _steps(world, "review@a1", "reply:b")
    _start(world, done)
    world.client.post(f"/api/steps/{done}/done", json={}, headers=world.user())
    _start(world, handed)
    sent = world.client.post(f"/api/steps/{handed}/hand-off", json={"text": "Do A"}, headers=world.user())
    assert sent.status_code == 200
    assert _spans(world) == [(done, "done"), (handed, "hand_off")]
    assert _state(world)["timer"] is None
    assert world.client.post(f"/api/steps/{handed}/timer/start", headers=world.user()).status_code == 409


def test_the_item_total_adds_its_steps_time(world: World) -> None:
    first, second = _steps(world, "review@a1", "reply:b")
    _start(world, first)
    _start(world, second)
    conn = sqlite3.connect(world.db_path)
    with conn:
        conn.execute("UPDATE time_spans SET started_at = '2026-10-06T07:00:00Z', ended_at = '2026-10-06T07:10:00Z' WHERE step_id = ?", (first,))
        conn.execute("UPDATE time_spans SET started_at = '2026-10-06T07:10:00Z' WHERE step_id = ?", (second,))
    conn.close()
    state = _state(world)
    item = next(entry for entry in state["items"] if entry["key"] == ITEM)
    assert item["time_spent"] == {"seconds": 600, "started_at": "2026-10-06T07:10:00Z"}
    assert state["timer"]["seconds"] == 600 and state["timer"]["started_at"] == "2026-10-06T07:10:00Z"


def test_only_user_starts_a_timer(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    agent = TestClient(world.client.app, base_url=ORIGIN)
    refused = agent.post(f"/api/steps/{step}/timer/start", headers=world.agent())
    assert refused.status_code == 403


# Taking back time (SPEC TRACK-4).


def _ago(minutes: float, format: str = "%Y-%m-%dT%H:%M:%SZ") -> str:
    return (datetime.now(UTC) - timedelta(minutes=minutes)).strftime(format)


def _left(minutes_ago: int) -> str:
    """The end of an input minute `minutes_ago`: an input minute covers the minute after it."""
    minute = (datetime.now(UTC) - timedelta(minutes=minutes_ago)).replace(second=0, microsecond=0)
    return (minute + timedelta(minutes=1)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _running_since(world: World, minutes_ago: float, inputs_minutes_ago: list[int]) -> None:
    """The running span started `minutes_ago`, and the user gave input on a page in each of `inputs_minutes_ago`."""
    conn = sqlite3.connect(world.db_path)
    with conn:
        conn.execute("UPDATE time_spans SET started_at = ? WHERE ended_at IS NULL", (_ago(minutes_ago),))
        conn.execute("DELETE FROM input_minutes")
        conn.executemany(
            "INSERT INTO input_minutes (minute) VALUES (?)", [(_ago(ago, "%Y-%m-%dT%H:%M"),) for ago in inputs_minutes_ago]
        )
    conn.close()


def _span_rows(world: World) -> list[tuple[int, str, str | None, str | None]]:
    conn = sqlite3.connect(world.db_path)
    try:
        return conn.execute("SELECT step_id, started_at, ended_at, ended_by FROM time_spans ORDER BY id").fetchall()
    finally:
        conn.close()


def _put_spans(world: World, *spans: tuple[int, str, str | None]) -> None:
    conn = sqlite3.connect(world.db_path)
    with conn:
        conn.execute("DELETE FROM time_spans")
        conn.executemany(
            "INSERT INTO time_spans (step_id, started_at, ended_at, ended_by) VALUES (?, ?, ?, ?)",
            [(step_id, started, ended, "pause" if ended else None) for step_id, started, ended in spans],
        )
    conn.close()


def _item(world: World) -> dict:
    return next(entry for entry in _state(world)["items"] if entry["key"] == ITEM)


def test_no_question_while_user_keeps_giving_input(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    _start(world, step)
    _running_since(world, 50, [50, 30, 10])
    assert _state(world)["timer"]["away_since"] is None


def test_the_timer_asks_after_half_an_hour_without_input(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    _start(world, step)
    _running_since(world, 120, [120, 100])
    assert _state(world)["timer"]["away_since"] == _left(100)


def test_with_no_input_since_play_user_left_at_play(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    _start(world, step)
    _running_since(world, 40, [])
    timer = _state(world)["timer"]
    assert timer["away_since"] == timer["started_at"]


def test_user_coming_back_still_gets_the_question(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    _start(world, step)
    _running_since(world, 120, [120, 2, 1])
    assert _state(world)["timer"]["away_since"] == _left(120)


def test_remove_ends_the_timer_when_user_left(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    _start(world, step)
    _running_since(world, 120, [120, 100])
    since = _state(world)["timer"]["away_since"]
    answer = world.client.post(f"/api/steps/{step}/timer/away", json={"answer": "remove", "since": since}, headers=world.user())
    assert answer.status_code == 200, answer.text
    assert _state(world)["timer"] is None
    ((_, started, ended, ended_by),) = _span_rows(world)
    assert (ended, ended_by) == (since, "away")
    spent = datetime.fromisoformat(ended) - datetime.fromisoformat(started)
    assert _item(world)["time_spent"] == {"seconds": spent.total_seconds(), "started_at": None}


def test_remove_takes_the_time_back_from_a_step_closed_while_the_question_was_open(world: World) -> None:
    # Feedback 267: Task done ended the timer, and Remove a second later answered "no timer runs".
    (step,) = _steps(world, "review@a1")
    _start(world, step)
    _running_since(world, 120, [120, 100])
    since = _state(world)["timer"]["away_since"]
    finish = {"step_id": step, "how": "complete", "answer": None, "reason": "", "session_id": SESSION_A}
    done = world.client.post(f"/api/items/{_item(world)['id']}/finish", json=finish, headers=world.user())
    assert done.status_code == 200, done.text
    kept = world.client.post(f"/api/steps/{step}/timer/away", json={"answer": "keep", "since": since}, headers=world.user())
    assert kept.status_code == 200, kept.text
    answer = world.client.post(f"/api/steps/{step}/timer/away", json={"answer": "remove", "since": since}, headers=world.user())
    assert answer.status_code == 200, answer.text
    ((_, _, ended, ended_by),) = _span_rows(world)
    assert (ended, ended_by) == (since, "away")


def test_remove_ends_the_newest_span_when_two_start_in_the_same_second(world: World) -> None:
    # Play, pause and play within one second leave an empty span beside the running one.
    (step,) = _steps(world, "review@a1")
    started = _ago(60)
    _put_spans(world, (step, started, started), (step, started, None))
    answer = world.client.post(f"/api/steps/{step}/timer/away", json={"answer": "remove", "since": started}, headers=world.user())
    assert answer.status_code == 200, answer.text
    assert _state(world)["timer"] is None
    assert [row[2:] for row in _span_rows(world)] == [(started, "pause"), (started, "away")]


def test_keep_asks_again_only_after_a_new_half_hour(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    _start(world, step)
    _running_since(world, 120, [120])
    since = _state(world)["timer"]["away_since"]
    kept = world.client.post(f"/api/steps/{step}/timer/away", json={"answer": "keep", "since": since}, headers=world.user())
    assert kept.status_code == 200, kept.text
    timer = _state(world)["timer"]
    assert timer["away_since"] is None and timer["step_id"] == step
    conn = sqlite3.connect(world.db_path)
    with conn:
        conn.execute("UPDATE time_spans SET away_kept_until = ? WHERE ended_at IS NULL", (_ago(31),))
    conn.close()
    assert _state(world)["timer"]["away_since"] == _ago(31)


def test_an_answer_about_a_time_the_timer_did_not_run_is_refused(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    paused = world.client.post(f"/api/steps/{step}/timer/away", json={"answer": "remove", "since": _ago(5)}, headers=world.user())
    assert paused.status_code == 409
    _start(world, step)
    before = world.client.post(f"/api/steps/{step}/timer/away", json={"answer": "remove", "since": _ago(60)}, headers=world.user())
    assert before.status_code == 409
    assert _span_rows(world)[0][2:] == (None, None)


def test_correcting_the_time_takes_the_newest_time_first(world: World) -> None:
    first, second = _steps(world, "review@a1", "reply:b")
    _put_spans(
        world,
        (first, "2026-10-06T07:00:00Z", "2026-10-06T07:10:00Z"),
        (second, "2026-10-06T08:00:00Z", "2026-10-06T08:30:00Z"),
        (first, "2026-10-06T09:00:00Z", "2026-10-06T09:05:00Z"),
    )
    answer = world.client.post(f"/api/items/{_item(world)['id']}/time", json={"seconds": 15 * 60}, headers=world.user())
    assert answer.status_code == 200, answer.text
    assert _span_rows(world) == [
        (first, "2026-10-06T07:00:00Z", "2026-10-06T07:10:00Z", "pause"),
        (second, "2026-10-06T08:00:00Z", "2026-10-06T08:05:00Z", "pause"),
    ]
    assert _item(world)["time_spent"]["seconds"] == 15 * 60


def test_correcting_a_running_timer_keeps_it_running(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    _put_spans(world, (step, "2026-10-06T07:00:00Z", "2026-10-06T07:10:00Z"), (step, _ago(60), None))
    world.client.post(f"/api/items/{_item(world)['id']}/time", json={"seconds": 30 * 60}, headers=world.user())
    old, cut, running = _span_rows(world)
    assert old == (step, "2026-10-06T07:00:00Z", "2026-10-06T07:10:00Z", "pause")
    assert cut[3] == "corrected" and running[2:] == (None, None)
    spent = _item(world)["time_spent"]
    assert spent["started_at"] == running[1]
    assert spent["seconds"] + (datetime.now(UTC) - datetime.fromisoformat(running[1])).total_seconds() == pytest.approx(30 * 60, abs=2)
    assert _state(world)["timer"]["step_id"] == step


def test_correcting_to_nothing_runs_the_timer_from_now(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    _put_spans(world, (step, "2026-10-06T07:00:00Z", "2026-10-06T07:10:00Z"), (step, _ago(60), None))
    world.client.post(f"/api/items/{_item(world)['id']}/time", json={"seconds": 0}, headers=world.user())
    ((_, started, ended, _),) = _span_rows(world)
    assert ended is None and started >= _ago(0.1)


def test_raising_the_time_adds_a_span_before_the_newest(world: World) -> None:
    first, second = _steps(world, "review@a1", "reply:b")
    _put_spans(
        world,
        (first, "2026-10-06T07:00:00Z", "2026-10-06T07:10:00Z"),
        (second, "2026-10-06T08:00:00Z", "2026-10-06T08:05:00Z"),
    )
    answer = world.client.post(f"/api/items/{_item(world)['id']}/time", json={"seconds": 35 * 60}, headers=world.user())
    assert answer.status_code == 200, answer.text
    assert _span_rows(world)[2] == (second, "2026-10-06T07:40:00Z", "2026-10-06T08:00:00Z", "corrected")
    assert _item(world)["time_spent"]["seconds"] == 35 * 60


def test_raising_a_running_timer_keeps_it_running_and_asks_nothing(world: World) -> None:
    """Feedback 240: the timer showed 0:01 after the user pressed play late; the time added counts as work
    before play, and the running span keeps its start, so the away question does not count the added hour."""
    (step,) = _steps(world, "review@a1")
    _start(world, step)
    ((_, started, _, _),) = _span_rows(world)
    world.client.post(f"/api/items/{_item(world)['id']}/time", json={"seconds": 60 * 60}, headers=world.user())
    running, added = _span_rows(world)
    assert running == (step, started, None, None)
    assert added[2:] == (started, "corrected")
    assert (datetime.fromisoformat(added[2]) - datetime.fromisoformat(added[1])).total_seconds() == pytest.approx(60 * 60, abs=2)
    timer = _state(world)["timer"]
    assert timer["step_id"] == step and timer["away_since"] is None


def test_added_time_overlaps_no_timer_so_the_timesheet_counts_it_all(world: World) -> None:
    """Two additions and another item's timer: each added span goes at the latest time no span covers."""
    first, other = _steps(world, "review@a1", "reply:b")
    _put_spans(
        world,
        (other, "2026-10-06T07:50:00Z", "2026-10-06T07:55:00Z"),
        (first, "2026-10-06T08:00:00Z", "2026-10-06T08:05:00Z"),
    )
    item_id = _item(world)["id"]
    for _ in range(2):
        added = world.client.post(f"/api/items/{item_id}/time/add", json={"seconds": 10 * 60}, headers=world.user())
        assert added.status_code == 200, added.text
    assert _span_rows(world)[2:] == [
        (first, "2026-10-06T07:40:00Z", "2026-10-06T07:50:00Z", "corrected"),
        (first, "2026-10-06T07:30:00Z", "2026-10-06T07:40:00Z", "corrected"),
    ]
    assert _item(world)["time_spent"]["seconds"] == 30 * 60


def test_added_time_leaves_feedback_writing_counted_and_passes_empty_spans(world: World) -> None:
    """Feedback written 07:50-08:00 is taken time; a span that started and ended in one second is not."""
    (step,) = _steps(world, "review@a1")
    _put_spans(
        world,
        (step, "2026-10-06T07:45:00Z", "2026-10-06T07:45:00Z"),
        (step, "2026-10-06T08:00:00Z", "2026-10-06T08:05:00Z"),
    )
    conn = sqlite3.connect(world.db_path)
    with conn:
        conn.execute(
            "INSERT INTO feedback (text, target, quote, seconds, created_at) VALUES ('x', '', '', 600, '2026-10-06T08:00:00Z')"
        )
    conn.close()
    added = world.client.post(f"/api/items/{_item(world)['id']}/time/add", json={"seconds": 15 * 60}, headers=world.user())
    assert added.status_code == 200, added.text
    assert _span_rows(world)[2] == (step, "2026-10-06T07:35:00Z", "2026-10-06T07:50:00Z", "corrected")


def test_adding_more_than_a_day_at_once_is_refused(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    _put_spans(world, (step, "2026-10-06T07:00:00Z", "2026-10-06T07:10:00Z"))
    item_id = _item(world)["id"]
    for path, seconds in (("time/add", 10**15), ("time/add", 24 * 3600 + 1), ("time", 10**15)):
        refused = world.client.post(f"/api/items/{item_id}/{path}", json={"seconds": seconds}, headers=world.user())
        assert refused.status_code == 400 and "at most 24 hours" in refused.text, (path, refused.text)
    assert len(_span_rows(world)) == 1


def test_adding_time_keeps_a_running_timer_running_through_a_second_play(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    _start(world, step)
    world.client.post(f"/api/items/{_item(world)['id']}/time/add", json={"seconds": 5 * 60}, headers=world.user())
    running = _span_rows(world)[0]
    again = world.client.post(f"/api/steps/{step}/timer/start", headers=world.user())
    assert again.json() == {"started": False}
    assert _span_rows(world)[0] == running and running[2] is None


def test_time_goes_up_only_on_a_timed_item_and_only_user_sets_it(world: World) -> None:
    (step,) = _steps(world, "review@a1")
    item_id = _item(world)["id"]
    untimed = world.client.post(f"/api/items/{item_id}/time", json={"seconds": 10 * 60}, headers=world.user())
    assert untimed.status_code == 400 and "start a step's timer first" in untimed.text
    _put_spans(world, (step, "2026-10-06T07:00:00Z", "2026-10-06T07:10:00Z"))
    agent = TestClient(world.client.app, base_url=ORIGIN)
    assert agent.post(f"/api/items/{item_id}/time", json={"seconds": 0}, headers=world.agent()).status_code == 403
    assert agent.post(f"/api/items/{item_id}/time/add", json={"seconds": 60}, headers=world.agent()).status_code == 403
    assert world.client.post(f"/api/items/{item_id}/time/add", json={"seconds": 0}, headers=world.user()).status_code == 400
    away = {"answer": "keep", "since": _ago(1)}
    assert agent.post(f"/api/steps/{step}/timer/away", json=away, headers=world.agent()).status_code == 403
    assert _span_rows(world) == [(step, "2026-10-06T07:00:00Z", "2026-10-06T07:10:00Z", "pause")]
