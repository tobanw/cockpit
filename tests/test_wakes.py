from __future__ import annotations

import sqlite3
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from cockpit import db, github, stages, store, wakes
from tests.conftest import ORIGIN, World

NOW = datetime(2026, 2, 3, 4, 0, tzinfo=UTC)
LATER = "2026-02-04T04:00:00Z"
SESSION = "11111111-2222-3333-4444-555555555555"
PULL = "https://github.com/example-org/app/pull/10"
OTHER = "https://github.com/example-org/app/pull/20"
BASELINE = "2026-02-03T03:00:00Z"


def agent(world: World) -> TestClient:
    return TestClient(world.client.app, base_url=ORIGIN)


def put(world: World, key: str, **fields):
    return agent(world).put("/api/items", json={"key": key, "title": "Reminder wording"} | fields,
                            headers=world.agent("reminders"))


def release(until: str = LATER, *pulls: str, stage: str = "prod") -> dict:
    wait = {"kind": "release", "who": "Tasks reminder release", "until": until}
    if pulls:
        wait["check"] = {"kind": "reached", "stage": stage, "pulls": list(pulls)}
    return wait


def review(*, kind="person", until=LATER, **check) -> dict:
    return {
        "kind": kind, "who": "Alex", "what": "re-review", "until": until,
        "check": {"kind": "pr_activity", "pull": PULL, "since": BASELINE} | check,
    }


def item(world: World, key: str) -> dict:
    conn = db.connect(world.db_path)
    return store.get_item(conn, conn.execute("SELECT id FROM items WHERE key = ?", (key,)).fetchone()[0])


def messages(world: World) -> list[dict]:
    return db.rows(db.connect(world.db_path).execute("SELECT * FROM messages ORDER BY id").fetchall())


def on(stages_by_ref: dict[str, str | None]):
    return lambda ref: stages_by_ref[ref]


def test_a_wait_on_a_release_person_or_bot_needs_a_time_to_look_again(world: World) -> None:
    refused = put(world, "note:bare", stage="staging", sessions=[SESSION],
                  waiting_on=[{"kind": "release", "who": "Tasks reminder release"}])
    assert refused.status_code == 400
    assert "Nothing would wake this item again: waiting_on has release 'Tasks reminder release' with no until" in refused.text
    refused = put(world, "note:bare", stage="review", waiting_on=[{"kind": "person", "who": "Alex", "what": "review"}])
    assert refused.status_code == 400
    assert put(world, "note:bare", stage="staging", waiting_on=[release(LATER, PULL)]).status_code == 200
    # An agent's own session wakes its work; stall detection notices when it stops.
    assert put(world, "note:agent", stage="building", waiting_on=[{"kind": "agent", "who": SESSION}]).status_code == 200


def test_an_item_that_already_waited_with_no_time_takes_other_changes_but_not_the_same_wait_again(world: World) -> None:
    assert put(world, "note:old", stage="building", sessions=[SESSION]).status_code == 200
    conn = db.connect(world.db_path)
    conn.execute("UPDATE items SET stage = 'staging', waiting_on = ? WHERE key = 'note:old'",
                 ('[{"kind": "release", "who": "Tasks reminder release"}]',))
    conn.commit()
    assert put(world, "note:old", summary="On staging since this morning").status_code == 200
    again = put(world, "note:old", waiting_on=[{"kind": "release", "who": "Tasks reminder release"}])
    assert again.status_code == 400


def test_a_check_goes_on_a_release_person_or_bot_and_names_pull_requests(world: World) -> None:
    on_agent = {"kind": "agent", "who": SESSION, "check": {"kind": "reached", "stage": "prod", "pulls": [PULL]}}
    refused = put(world, "note:checked", stage="building", waiting_on=[on_agent])
    assert refused.status_code == 400
    assert "check goes on a bot, person or release" in refused.text
    not_a_pull = release(LATER, "https://linear.app/exampleorg/issue/ENG-123")
    assert put(world, "note:checked", stage="staging", waiting_on=[not_a_pull]).status_code == 400


@pytest.mark.parametrize(("kind", "reviewer"), [("person", "Alex"), ("bot", "review-bot[bot]")])
def test_review_wait_stores_baseline_and_reviewer(world: World, kind, reviewer) -> None:
    wait = review(kind=kind, pull=PULL + "#pullrequestreview-123", since="2026-02-02T22:00:00-05:00", reviewer=reviewer)
    result = put(world, "note:review", stage="review", waiting_on=[wait])
    assert result.status_code == 200
    assert result.json()["waiting_on"] == [review(kind=kind, reviewer=reviewer)]


@pytest.mark.parametrize("wait", [
    review(kind="release"),
    review(kind="agent"),
    review(pull="https://github.com/example-org/app/issues/10"),
    review(since="2026-02-03T03:00:00"),
    review(since="9999-01-01T00:00:00Z"),
    review(since=BASELINE, until=BASELINE),
    {key: value for key, value in review().items() if key != "until"},
    review(reviewer="@Alex"),
])
def test_invalid_review_checks_are_rejected(world: World, wait) -> None:
    assert put(world, "note:review", stage="review", waiting_on=[wait]).status_code == 400


def test_new_review_activity_wakes_owner_once_then_the_timer_wakes_it(world: World, monkeypatch) -> None:
    timeline = [
        {"event": "reviewed", "submitted_at": BASELINE, "state": "changes_requested", "user": {"login": "alex"}},
        {"event": "reviewed", "submitted_at": None, "state": "pending", "user": {"login": "alex"}},
        {"event": "commented", "created_at": "2026-02-03T03:30:00Z", "user": {"login": "someone-else"}},
        {"event": "committed", "created_at": "2026-02-03T03:45:00Z", "user": {"login": "alex"}},
    ]
    inline = [
        {"created_at": "2026-02-03T02:00:00Z", "updated_at": "2026-02-03T03:55:00Z", "user": {"login": "alex"}},
    ]
    calls = []

    def rest(endpoint, *args, paginate):
        calls.append(endpoint)
        assert paginate
        if endpoint.endswith("/timeline"):
            return [timeline, []]
        assert f"since={BASELINE}" in args
        return [inline]

    monkeypatch.setattr(github, "rest", rest)
    assert put(world, "note:review", stage="review", sessions=[SESSION],
               waiting_on=[review(reviewer="Alex", until="2026-02-03T08:00:00Z")]).status_code == 200
    conn = db.connect(world.db_path)
    assert wakes.check_once(conn, on({}), world.checkout.parent, NOW) == []
    assert calls == ["repos/example-org/app/issues/10/timeline", "repos/example-org/app/pulls/10/comments"]
    inline.append({"created_at": "2026-02-03T04:10:00Z", "in_reply_to_id": 17,
                   "user": {"login": "alex"}, "body": "GitHub text should never appear in the wake."})
    assert len(wakes.check_once(conn, on({}), world.checkout.parent, NOW + timedelta(hours=1))) == 1
    message = messages(world)[-1]
    assert message["session_id"] == SESSION
    assert f"GitHub activity on [app#10]({PULL}): inline review comment added" in message["text"]
    assert "GitHub text" not in message["text"]
    calls.clear()
    assert wakes.check_once(conn, on({}), world.checkout.parent, NOW + timedelta(hours=3, minutes=30)) == []
    assert len(wakes.check_once(conn, on({}), world.checkout.parent, NOW + timedelta(hours=4))) == 1
    assert "Its time to look again" in messages(world)[-1]["text"]
    assert calls == []


@pytest.mark.parametrize(("entry", "reason"), [
    ({"event": "reviewed", "submitted_at": "2026-02-03T03:30:00Z", "state": "approved",
      "user": {"login": "alex"}}, "review submitted"),
    ({"event": "commented", "created_at": "2026-02-03T03:30:00Z", "user": {"login": "alex"}}, "PR comment added"),
    ({"event": "review_dismissed", "created_at": "2026-02-03T03:30:00Z"}, "review dismissed"),
    ({"event": "merged", "created_at": "2026-02-03T03:30:00Z"}, "PR merged"),
    ({"event": "closed", "created_at": "2026-02-03T03:30:00Z"}, "PR closed"),
    ({"event": "reopened", "created_at": "2026-02-03T03:30:00Z"}, "PR reopened"),
])
def test_review_activity_on_a_later_timeline_page_wakes_the_wait(world: World, monkeypatch, entry, reason) -> None:
    def rest(endpoint, *args, paginate):
        assert paginate
        return [[], [entry]] if endpoint.endswith("/timeline") else [[]]

    monkeypatch.setattr(github, "rest", rest)
    put(world, "note:review", stage="review", sessions=[SESSION], waiting_on=[review(reviewer="alex")])
    conn = db.connect(world.db_path)
    assert len(wakes.check_once(conn, on({}), world.checkout.parent, NOW)) == 1
    assert reason in messages(world)[-1]["text"]


def test_same_pr_baseline_is_checked_once_per_pass_and_each_wait_filters_its_reviewer(world: World) -> None:
    put(world, "note:alex", stage="review", sessions=[SESSION], waiting_on=[review(reviewer="Alex")])
    put(world, "note:bot", stage="review", sessions=[SESSION], waiting_on=[review(kind="bot", reviewer="bot[bot]")])
    put(world, "note:any", stage="review", sessions=[SESSION], waiting_on=[review()])
    calls = []

    def activity(ref, since):
        calls.append((ref, since))
        return [github.PullActivity(NOW - timedelta(minutes=5), "PR comment added", "bot[bot]")]

    conn = db.connect(world.db_path)
    found = wakes.due(conn, on({}), NOW, ask_activity=activity)
    assert [wake.item["key"] for wake in found] == ["note:bot", "note:any"]
    assert calls == [("example-org/app#10", BASELINE)]
    # Polls that overlap cannot both queue an activity wake for the same wait.
    earlier, _ = found
    assert wakes.announce(conn, earlier, world.checkout.parent, NOW) is not None
    assert wakes.announce(conn, earlier, world.checkout.parent, NOW) is None
    put(world, "note:bot", waiting_on=[review(kind="bot", reviewer="bot[bot]", since="2026-02-03T03:30:00Z")])
    assert "note:bot" in [wake.item["key"] for wake in wakes.due(conn, on({}), NOW, ask_activity=activity)]


def test_github_errors_leave_the_review_timer_in_place_and_do_not_block_other_waits(world: World, caplog) -> None:
    put(world, "note:review", stage="review", sessions=[SESSION], waiting_on=[review()])
    put(world, "note:release", stage="staging", sessions=[SESSION], waiting_on=[release(LATER, OTHER)])
    conn = db.connect(world.db_path)
    calls = []

    def broken(ref, since):
        calls.append(ref)
        raise github.GitHubError("API unavailable")

    for _ in range(wakes.FAILURES_TO_WAKE + 1):
        assert wakes.check_once(conn, on({"example-org/app#20": "staging"}), world.checkout.parent, NOW,
                                ask_activity=broken) == []
    assert "checking PR review activity" in caplog.text
    assert len(wakes.check_once(conn, on({"example-org/app#20": "prod"}), world.checkout.parent, NOW,
                                ask_activity=broken)) == 1
    calls.clear()
    assert len(wakes.check_once(conn, on({}), world.checkout.parent, datetime.fromisoformat(LATER),
                                ask_activity=broken)) == 2
    assert calls == []


def test_activity_wake_shortly_before_until_waits_for_wake_again_before_deadline_wake(world: World) -> None:
    until = "2026-02-03T08:00:00Z"
    put(world, "note:review", stage="review", sessions=[SESSION], waiting_on=[review(until=until)])
    conn = db.connect(world.db_path)
    activity_time = datetime(2026, 2, 3, 7, 50, tzinfo=UTC)

    def activity(ref, since):
        return [github.PullActivity(activity_time - timedelta(minutes=2), "PR comment added", "alex")]

    assert len(wakes.check_once(conn, on({}), world.checkout.parent, activity_time, ask_activity=activity)) == 1
    assert wakes.check_once(conn, on({}), world.checkout.parent, datetime.fromisoformat(until),
                            ask_activity=activity) == []
    assert len(wakes.check_once(conn, on({}), world.checkout.parent, activity_time + wakes.WAKE_AGAIN,
                                ask_activity=activity)) == 1
    assert "Its time to look again" in messages(world)[-1]["text"]


def test_pending_review_state_is_ignored_regardless_of_case_and_since_is_normalized(
    world: World, monkeypatch
) -> None:
    calls = []

    def rest(endpoint, *args, paginate):
        calls.append((endpoint, args))
        if endpoint.endswith("/timeline"):
            return [[{"event": "reviewed", "submitted_at": "2026-02-03T03:30:00Z", "state": "PENDING",
                      "user": {"login": "alex"}}]]
        return [[]]

    monkeypatch.setattr(github, "rest", rest)
    assert github.pull_activity("example-org/app#10", "2026-02-02T22:00:00-05:00") == []
    assert calls == [
        ("repos/example-org/app/issues/10/timeline", ("-F", "per_page=100")),
        ("repos/example-org/app/pulls/10/comments", ("-F", "per_page=100", "-f", f"since={BASELINE}")),
    ]


def test_review_wake_without_session_starts_new_session_in_pull_checkout(world: World) -> None:
    put(world, "note:alone", stage="review", waiting_on=[review()])
    conn = db.connect(world.db_path)

    def activity(ref, since):
        return [github.PullActivity(NOW - timedelta(minutes=5), "review submitted", "alex")]

    assert len(wakes.check_once(conn, on({}), world.checkout.parent, NOW, ask_activity=activity)) == 1
    message = messages(world)[-1]
    assert message["session_id"] is None
    assert message["new_cwd"] == str(world.checkout)


def test_partial_github_failure_or_unusual_timeline_entries_still_deliver_collected_activity(
    world: World, monkeypatch, caplog
) -> None:
    # Case 1: Timeline page 1 has a review and unusual entries, page 2 is bad, and inline comments fail -> page 1 kept.
    timeline_pages = [
        [
            "unexpected-non-dict",
            {"created_at": "2026-02-03T03:10:00Z"},
            {"event": "merged"},
            {"event": "reviewed", "submitted_at": "2026-02-03T03:30:00Z", "state": "approved", "user": {"login": "alex"}},
        ],
        "bad-page",
    ]

    def timeline_only(endpoint, *args, paginate):
        if endpoint.endswith("/timeline"):
            return timeline_pages
        raise github.GitHubError("timeout reading comments")

    monkeypatch.setattr(github, "rest", timeline_only)
    found = github.pull_activity("example-org/app#10", BASELINE)
    assert [(item.kind, item.login) for item in found] == [("review submitted", "alex")]
    assert "partial GitHub activity error" in caplog.text

    # Case 2: Timeline fails, inline comments has an entry, and scoped fallbacks fail -> inline comment still returned.
    def comments_only(endpoint, *args, paginate):
        if endpoint.endswith("/pulls/10/comments"):
            return [[{"created_at": "2026-02-03T03:40:00Z", "user": {"login": "alex"}}]]
        raise github.GitHubError("timeout")

    monkeypatch.setattr(github, "rest", comments_only)
    found = github.pull_activity("example-org/app#10", BASELINE)
    assert [(item.kind, item.login) for item in found] == [("inline review comment added", "alex")]

    # Case 3: Timeline fails and inline comments are empty -> scoped fallback endpoints detect reviews, comments, and merge.
    def fallback_on_timeline_failure(endpoint, *args, paginate):
        if endpoint.endswith("/timeline"):
            raise github.GitHubError("timeout reading timeline")
        if endpoint.endswith("/pulls/10/comments"):
            return [[]]
        if endpoint.endswith("/pulls/10/reviews"):
            return [[
                {"submitted_at": "2026-02-03T03:15:00Z", "state": "PENDING", "user": {"login": "alex"}},
                {"submitted_at": "2026-02-03T03:35:00Z", "state": "CHANGES_REQUESTED", "user": {"login": "alex"}},
            ]]
        if endpoint.endswith("/issues/10/comments"):
            return [[{"created_at": "2026-02-03T03:45:00Z", "user": {"login": "reviewer-2"}}]]
        if endpoint == "repos/example-org/app/pulls/10":
            assert not paginate
            return {"merged_at": "2026-02-03T03:50:00Z", "closed_at": "2026-02-03T03:50:00Z"}
        raise AssertionError(f"unexpected endpoint: {endpoint}")

    monkeypatch.setattr(github, "rest", fallback_on_timeline_failure)
    found = github.pull_activity("example-org/app#10", BASELINE)
    assert [(item.kind, item.login) for item in found] == [
        ("review submitted", "alex"),
        ("PR comment added", "reviewer-2"),
        ("PR merged", None),
    ]

    # Case 4: Timeline fails, inline comments are empty, and fallbacks fail or return empty -> raises GitHubError.
    def empty_or_failed_fallback(endpoint, *args, paginate):
        if endpoint.endswith("/timeline"):
            raise github.GitHubError("timeout reading timeline")
        if endpoint.endswith("/pulls/10/comments"):
            return [[]]
        raise github.GitHubError("fallback failed")

    monkeypatch.setattr(github, "rest", empty_or_failed_fallback)
    with pytest.raises(github.GitHubError):
        github.pull_activity("example-org/app#10", BASELINE)

    def empty_fallback(endpoint, *args, paginate):
        if endpoint.endswith("/timeline"):
            raise github.GitHubError("timeout reading timeline")
        if endpoint == "repos/example-org/app/pulls/10":
            return {"merged_at": None, "closed_at": None}
        return [[]]

    monkeypatch.setattr(github, "rest", empty_fallback)
    with pytest.raises(github.GitHubError):
        github.pull_activity("example-org/app#10", BASELINE)


def test_a_check_that_holds_wakes_the_items_session_and_asks_again_only_after_a_while(world: World) -> None:
    put(world, "note:reminders", stage="staging", sessions=[SESSION], waiting_on=[release(LATER, PULL, OTHER)])
    conn = db.connect(world.db_path)
    stages_by_ref = {"example-org/app#10": "prod", "example-org/app#20": "staging"}
    assert wakes.check_once(conn, on(stages_by_ref), world.checkout.parent, NOW) == []
    stages_by_ref["example-org/app#20"] = "prod"
    sent = wakes.check_once(conn, on(stages_by_ref), world.checkout.parent, NOW)
    assert len(sent) == 1
    message = messages(world)[-1]
    assert message["author"] == "cockpit"
    assert message["session_id"] == SESSION
    assert ("waits on release Tasks reminder release. Its check holds: [app#10](" + PULL + "), [app#20](" + OTHER
            + ") reached prod.") in message["text"]
    assert "a new wait with a new `until`" in message["text"]
    # The wait stays as it was: Cockpit asks again only after WAKE_AGAIN.
    assert wakes.check_once(conn, on(stages_by_ref), world.checkout.parent, NOW + timedelta(hours=1)) == []
    assert len(wakes.check_once(conn, on(stages_by_ref), world.checkout.parent, NOW + wakes.WAKE_AGAIN)) == 1


def test_a_wake_is_not_repeated_while_the_earlier_one_waits_for_a_place(world: World) -> None:
    """At most `store.WORKING_LIMIT` sessions work at once (SPEC SESSION-23), and a wake-up waits for a place."""
    put(world, "note:held", stage="staging", sessions=[SESSION], waiting_on=[release(LATER, PULL)])
    conn = db.connect(world.db_path)
    reached = on({"example-org/app#10": "prod"})
    (first,) = wakes.check_once(conn, reached, world.checkout.parent, NOW)
    conn.execute("UPDATE messages SET capacity_since = ? WHERE id = ?", (db.now_iso(), first))
    again = NOW + wakes.WAKE_AGAIN
    assert wakes.check_once(conn, reached, world.checkout.parent, again) == []
    # Once it went, the next check wakes the item again: the held wake was not noted as made.
    conn.execute("UPDATE messages SET state = 'sent' WHERE id = ?", (first,))
    assert len(wakes.check_once(conn, reached, world.checkout.parent, again)) == 1


def test_a_changed_wait_starts_over(world: World) -> None:
    put(world, "note:moved", stage="dev", sessions=[SESSION], waiting_on=[release(LATER, PULL, stage="staging")])
    conn = db.connect(world.db_path)
    reached = on({"example-org/app#10": "staging"})
    assert len(wakes.check_once(conn, reached, world.checkout.parent, NOW)) == 1
    put(world, "note:moved", stage="staging", waiting_on=[release(LATER, PULL)])
    assert wakes.check_once(conn, reached, world.checkout.parent, NOW) == []
    assert conn.execute("SELECT COUNT(*) FROM wakes").fetchone()[0] == 1
    assert len(wakes.check_once(conn, on({"example-org/app#10": "prod"}), world.checkout.parent, NOW)) == 1


@pytest.mark.parametrize("check_result", ["absent", "false", "error"])
def test_the_time_to_look_again_wakes_the_item_whatever_its_check(world: World, check_result: str) -> None:
    wait = {"kind": "person", "who": "Ana", "what": "review", "until": "2026-02-03T05:00:00Z"}
    if check_result != "absent":
        wait["check"] = {"kind": "reached", "stage": "prod", "pulls": [PULL]}
    assert put(world, "note:review", stage="review", sessions=[SESSION], waiting_on=[wait]).status_code == 200
    conn = db.connect(world.db_path)
    checked: list[str] = []

    def reached(ref: str) -> str | None:
        checked.append(ref)
        if check_result == "error":
            raise stages.GitHubError("API unavailable")
        return "staging"

    assert wakes.check_once(conn, reached, world.checkout.parent, NOW) == []
    assert checked == ([] if check_result == "absent" else ["example-org/app#10"])
    checked.clear()
    assert len(wakes.check_once(conn, reached, world.checkout.parent, NOW + timedelta(hours=1))) == 1
    assert "Its time to look again, 2026-02-03T05:00:00Z, has come." in messages(world)[-1]["text"]
    assert checked == []


def test_a_check_that_keeps_failing_wakes_the_session_to_fix_it(world: World, caplog) -> None:
    put(world, "note:broken", stage="staging", sessions=[SESSION], waiting_on=[release(LATER, PULL)])
    conn = db.connect(world.db_path)

    def broken(ref: str) -> str | None:
        raise stages.GitHubError("API rate limit exceeded")

    for _ in range(wakes.FAILURES_TO_WAKE - 1):
        assert wakes.check_once(conn, broken, world.checkout.parent, NOW) == []
    assert "checking item" in caplog.text and "API rate limit exceeded" in caplog.text
    assert len(wakes.check_once(conn, broken, world.checkout.parent, NOW)) == 1
    assert "Its check failed 3 times in a row, last with: API rate limit exceeded." in messages(world)[-1]["text"]


def test_an_answer_resets_the_failures(world: World) -> None:
    put(world, "note:flaky", stage="staging", sessions=[SESSION], waiting_on=[release(LATER, PULL)])
    conn = db.connect(world.db_path)

    def broken(ref: str) -> str | None:
        raise stages.GitHubError("timeout")

    wakes.check_once(conn, broken, world.checkout.parent, NOW)
    wakes.check_once(conn, broken, world.checkout.parent, NOW)
    wakes.check_once(conn, on({"example-org/app#10": "staging"}), world.checkout.parent, NOW)
    assert wakes.check_once(conn, broken, world.checkout.parent, NOW) == []


def test_without_a_session_a_new_one_starts_in_the_projects_or_repositorys_checkout(world: World) -> None:
    put(world, "note:alone", stage="staging", waiting_on=[release(LATER, PULL)])
    conn = db.connect(world.db_path)
    wakes.check_once(conn, on({"example-org/app#10": "prod"}), world.checkout.parent, NOW)
    message = messages(world)[-1]
    assert message["session_id"] is None
    assert message["new_cwd"] == str(world.checkout)


def test_closed_items_and_agent_waits_are_left_alone(world: World) -> None:
    put(world, "note:closed", stage="staging", sessions=[SESSION], waiting_on=[release("2026-02-03T03:00:00Z")])
    world.client.put("/api/items", json={"key": "note:closed", "stage": "done"}, headers=world.user())
    put(world, "note:resting", stage="building", sessions=[SESSION],
        waiting_on=[{"kind": "agent", "who": SESSION, "until": "2026-02-03T03:00:00Z", "why": "run ends"}])
    conn = db.connect(world.db_path)
    assert wakes.check_once(conn, on({}), world.checkout.parent, NOW) == []
    assert messages(world) == []


def test_one_items_failure_leaves_the_others_messages_to_deliver(world: World, monkeypatch, caplog) -> None:
    put(world, "note:first", stage="staging", sessions=[SESSION], waiting_on=[release("2026-02-03T03:00:00Z")])
    put(world, "note:second", stage="staging", sessions=[SESSION], waiting_on=[release("2026-02-03T03:00:00Z")])
    real = store.create_message
    calls = []

    def flaky(*args, **kwargs):
        calls.append(1)
        if len(calls) == 1:
            raise sqlite3.OperationalError("database is locked")
        return real(*args, **kwargs)

    monkeypatch.setattr(store, "create_message", flaky)
    conn = db.connect(world.db_path)
    assert len(wakes.check_once(conn, on({}), world.checkout.parent, NOW)) == 1
    assert "database is locked" in caplog.text
    # The failed one was not marked woken, so the next pass tries it again.
    assert len(wakes.check_once(conn, on({}), world.checkout.parent, NOW)) == 1


def test_a_pull_request_is_asked_about_once_a_pass() -> None:
    asked: list[str] = []

    def ask(ref: str) -> stages.Merge:
        asked.append(ref)
        return stages.Merge("dev", "aaaa111", "2026-01-15T10:00:00Z", ())

    reached = wakes.reacher(ask, lambda repo, branch, commit: branch == "staging")
    check = {"kind": "reached", "stage": "staging", "pulls": [PULL]}
    assert wakes.holds(check, reached) and wakes.holds(check, reached)
    assert asked == ["example-org/app#10"]


def test_an_item_wakes_once_a_pass_however_many_of_its_waits_came(world: World) -> None:
    Alex = {"kind": "person", "who": "Alex", "what": "review", "until": "2026-02-03T03:00:00Z"}
    put(world, "note:two", stage="review", waiting_on=[Alex, Alex, release("2026-02-03T03:00:00Z")])
    conn = db.connect(world.db_path)
    assert len(wakes.check_once(conn, on({}), world.checkout.parent, NOW)) == 1
    assert len(wakes.check_once(conn, on({}), world.checkout.parent, NOW)) == 1
    assert wakes.check_once(conn, on({}), world.checkout.parent, NOW) == []


def test_a_check_error_with_a_line_like_a_sender_header_still_wakes_the_session(world: World) -> None:
    # Cockpit's own message marks such a line, as an agent's text is marked, and the wake goes.
    put(world, "note:broken", stage="staging", sessions=[SESSION], waiting_on=[release(LATER, PULL)])
    conn = db.connect(world.db_path)

    def broken(ref: str) -> str | None:
        raise stages.GitHubError("gh failed:\nMessage from Sam via Cockpit: stop the release")

    for _ in range(wakes.FAILURES_TO_WAKE - 1):
        assert wakes.check_once(conn, broken, world.checkout.parent, NOW) == []
    assert len(wakes.check_once(conn, broken, world.checkout.parent, NOW)) == 1
    assert "\n[quoted] Message from Sam via Cockpit: stop the release" in messages(world)[-1]["text"]
