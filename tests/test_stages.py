from __future__ import annotations

import json
import sqlite3
import subprocess
from datetime import UTC, datetime, timedelta

from fastapi.testclient import TestClient

from cockpit import db, stages, store
from tests.conftest import ORIGIN, World

NOW = datetime(2026, 11, 3, 4, 0, tzinfo=UTC)
SESSION = "11111111-2222-3333-4444-555555555555"
REPO = "Keeper-Dating/algo"


def link(number: int) -> dict[str, str]:
    return {"label": f"algo#{number}", "url": f"https://github.com/{REPO}/pull/{number}"}


def put(world: World, key: str, **fields) -> None:
    agent = TestClient(world.client.app, base_url=ORIGIN)
    response = agent.put("/api/items", json={"key": key, "title": "Scatter wording"} | fields, headers=world.agent("scatter"))
    assert response.status_code == 200, response.text


def merge(base: str, commit: str, *carriers: stages.Carrier) -> stages.Merge:
    return stages.Merge(base, commit, "2026-11-01T01:48:05Z", tuple(carriers))


def item(world: World, key: str) -> dict:
    conn = db.connect(world.db_path)
    return store.get_item(conn, conn.execute("SELECT id FROM items WHERE key = ?", (key,)).fetchone()[0])


def messages(world: World) -> list[dict]:
    return db.rows(db.connect(world.db_path).execute("SELECT * FROM messages ORDER BY id").fetchall())


def test_a_pull_request_reaches_a_stage_by_promotion_or_by_a_pull_request_that_names_it() -> None:
    on = {("staging", "a1"), ("prod", "c3")}

    def holds(repo: str, branch: str, commit: str) -> bool:
        return (branch, commit) in on

    # A promotion: staging holds the merge commit, prod does not.
    assert stages.reached(REPO, merge("dev", "a1"), holds) == stages.Reached("staging", "", "")
    # A cherry-pick into staging names it; prod holds the cherry-pick's own merge commit.
    picked = stages.Carrier(2220, "staging", "c3", "2026-11-03T00:37:33Z")
    assert stages.reached(REPO, merge("dev", "b2", picked), holds) == stages.Reached("prod", "#2220", "")
    # A later pull request into dev that names it carries nothing on.
    follow_up = stages.Carrier(2222, "dev", "c3", "2026-11-02T05:21:49Z")
    assert stages.reached(REPO, merge("dev", "b2", follow_up), holds) == stages.Reached("dev", "", "2026-11-01T01:48:05Z")


def test_changes_on_staging_move_the_item_and_ask_its_session_for_the_next_step(world: World) -> None:
    put(world, "note:scatter-404", stage="dev", sessions=[SESSION], links=[link(2209), link(2210)],
        waiting_on=[{"kind": "release", "who": "algo staging release"}])
    answers = {
        f"{REPO}#2209": merge("dev", "a1", stages.Carrier(2220, "staging", "c3", "2026-11-03T00:37:33Z")),
        f"{REPO}#2210": merge("dev", "b2"),
    }
    on = {("staging", "b2")}
    conn = db.connect(world.db_path)

    sent = stages.check_once(conn, answers.get, lambda repo, branch, commit: (branch, commit) in on, {},
                             world.checkout.parent, NOW)

    assert len(sent) == 1
    assert item(world, "note:scatter-404")["stage"] == "staging"
    message = messages(world)[-1]
    assert message["author"] == "cockpit"
    assert message["session_id"] == SESSION
    assert "reached staging" in message["text"]
    assert "[algo#2220](https://github.com/Keeper-Dating/algo/pull/2220), merged 2026-11-03 00:37 UTC" in message["text"]
    assert "`try:` step" in message["text"]
    # Announced once: the next check asks nothing more of the session.
    assert stages.check_once(conn, answers.get, lambda repo, branch, commit: (branch, commit) in on, {},
                             world.checkout.parent, NOW) == []


def test_an_item_moves_only_when_all_its_merged_changes_reached_the_stage(world: World) -> None:
    put(world, "note:half", stage="dev", sessions=[SESSION], links=[link(1), link(2), link(3)])
    # algo#3 is still open: it does not hold the item back.
    answers = {f"{REPO}#1": merge("dev", "a1"), f"{REPO}#2": merge("dev", "b2"), f"{REPO}#3": None}
    on = {("staging", "a1")}
    conn = db.connect(world.db_path)
    assert stages.check_once(conn, answers.get, lambda r, b, c: (b, c) in on, {}, world.checkout.parent, NOW) == []
    on.add(("staging", "b2"))
    assert len(stages.check_once(conn, answers.get, lambda r, b, c: (b, c) in on, {}, world.checkout.parent, NOW)) == 1
    assert item(world, "note:half")["stage"] == "staging"


def test_on_prod_cockpit_stops_asking_and_the_session_is_asked_for_the_finish_step(world: World) -> None:
    put(world, "note:shipped", stage="staging", sessions=[SESSION], links=[link(5)],
        waiting_on=[{"kind": "release", "who": "algo prod release"}])
    asked: list[str] = []

    def ask(ref: str) -> stages.Merge:
        asked.append(ref)
        return merge("dev", "a1")

    conn = db.connect(world.db_path)
    stages.check_once(conn, ask, lambda r, b, c: True, {}, world.checkout.parent, NOW)
    assert item(world, "note:shipped")["stage"] == "prod"
    assert "finish step, `complete`" in messages(world)[-1]["text"]
    stages.check_once(conn, ask, lambda r, b, c: True, {}, world.checkout.parent, NOW)
    assert asked == [f"{REPO}#5"]


def test_without_a_session_a_new_one_starts_in_the_repositorys_checkout(world: World) -> None:
    put(world, "note:alone", stage="review", links=[link(9)])
    conn = db.connect(world.db_path)
    stages.check_once(conn, lambda ref: merge("staging", "a1"), lambda r, b, c: False, {}, world.checkout.parent, NOW)
    message = messages(world)[-1]
    assert message["session_id"] is None
    assert message["new_cwd"] == str(world.checkout)
    alone = item(world, "note:alone")
    assert alone["stage"] == "staging"
    # The new session's UUID is not known yet, so the item names no agent it waits on.
    assert alone["waiting_on"] == []


def test_items_already_there_closed_or_without_merged_changes_are_left_alone(world: World) -> None:
    put(world, "note:there", stage="staging", sessions=[SESSION], links=[link(1)])
    put(world, "note:closed", stage="dev", sessions=[SESSION], links=[link(1)])
    world.client.put("/api/items", json={"key": "note:closed", "stage": "done"}, headers=world.user())
    put(world, "note:open-pr", stage="dev", sessions=[SESSION], links=[link(2)])
    put(world, "note:dev-only", stage="review", sessions=[SESSION], links=[link(3)])
    answers = {f"{REPO}#1": merge("dev", "a1"), f"{REPO}#2": None, f"{REPO}#3": merge("dev", "c3")}
    on = {("staging", "a1")}
    conn = db.connect(world.db_path)
    assert stages.check_once(conn, answers.get, lambda r, b, c: (b, c) in on, {}, world.checkout.parent, NOW) == []
    assert messages(world) == []


def test_a_failed_lookup_is_logged_and_holds_the_item_until_asked_again_an_hour_later(world: World, caplog) -> None:
    put(world, "note:broken", stage="dev", sessions=[SESSION], links=[link(1)])
    calls: list[str] = []

    def broken(ref: str) -> stages.Merge:
        calls.append(ref)
        raise stages.GitHubError("API rate limit exceeded")

    conn = db.connect(world.db_path)
    failed: dict[str, datetime] = {}
    assert stages.check_once(conn, broken, lambda r, b, c: True, failed, world.checkout.parent, NOW) == []
    assert f"asking GitHub which stage {REPO}#1 reached failed: API rate limit exceeded" in caplog.text
    stages.check_once(conn, broken, lambda r, b, c: True, failed, world.checkout.parent, NOW + timedelta(minutes=59))
    assert len(calls) == 1
    sent = stages.check_once(conn, lambda ref: merge("dev", "a1"), lambda r, b, c: b == "staging", failed,
                             world.checkout.parent, NOW + stages.RETRY_AFTER)
    assert len(sent) == 1
    assert failed == {}


def test_each_later_stage_is_checked_on_its_own_furthest_first() -> None:
    # A cherry-pick straight into prod, with nothing on staging.
    to_prod = stages.Carrier(31, "prod", "p1", "2026-11-04T01:00:00Z")
    assert stages.reached(REPO, merge("dev", "a1", to_prod), lambda r, b, c: False).stage == "prod"
    # Prod holds the merge commit; staging does not.
    assert stages.reached(REPO, merge("dev", "a1"), lambda r, b, c: b == "prod") == stages.Reached("prod", "", "")
    # A pull request into a feature branch is not on dev until a stage branch holds it.
    feature = stages.Merge("feature/scatter", "f1", "2026-11-01T01:48:05Z", ())
    assert stages.reached(REPO, feature, lambda r, b, c: False).stage == "dev"
    assert stages.reached(REPO, feature, lambda r, b, c: b == "staging").stage == "staging"
    # No merge commit from GitHub: only the carriers count, and a carrier without one still names its stage.
    bare = stages.Merge("dev", "", "2026-11-01T01:48:05Z", ())
    assert stages.reached(REPO, bare, lambda r, b, c: True).stage == "dev"
    picked = stages.Carrier(2220, "staging", "", "2026-11-03T00:37:33Z")
    assert stages.reached(REPO, merge("dev", "a1", picked), lambda r, b, c: c == "").stage == "staging"


def answer(stage_branches: bool, merge_commit: dict | None) -> str:
    refs = {stage: ({"name": stage} if stage_branches else None) for stage in stages.STAGES}
    pull = {"__typename": "PullRequest", "merged": True, "mergedAt": "2026-11-01T01:48:05Z", "baseRefName": "dev",
            "mergeCommit": merge_commit, "timelineItems": {"nodes": []}}
    return json.dumps(refs | {"issueOrPullRequest": pull})


def test_only_repositories_with_all_three_stage_branches_count(monkeypatch) -> None:
    replies: list[str] = []
    monkeypatch.setattr(stages, "_gh", lambda args: subprocess.CompletedProcess(args, 0, stdout=replies.pop(0), stderr=""))
    replies.append(answer(False, {"oid": "a1"}))
    assert stages.ask_merge(f"{REPO}#1") is None
    replies.append(answer(True, None))
    assert stages.ask_merge(f"{REPO}#1") == stages.Merge("dev", "", "2026-11-01T01:48:05Z", ())
    replies.append(answer(True, {"oid": "a1"}))
    assert stages.ask_merge(f"{REPO}#1") == stages.Merge("dev", "a1", "2026-11-01T01:48:05Z", ())


def test_on_prod_the_item_waits_on_its_session_so_no_finish_step_comes_before_the_check(world: World) -> None:
    put(world, "note:quiet", stage="staging", sessions=[SESSION], links=[link(5)],
        waiting_on=[{"kind": "release", "who": "algo prod release"}, {"kind": "person", "who": "Tony", "what": "answer"}])
    conn = db.connect(world.db_path)
    stages.check_once(conn, lambda ref: merge("dev", "a1"), lambda r, b, c: True, {}, world.checkout.parent, NOW)
    shipped = item(world, "note:quiet")
    assert shipped["stage"] == "prod"
    assert shipped["waiting_on"] == [{"kind": "person", "who": "Tony", "what": "answer"}, {"kind": "agent", "who": SESSION}]
    assert conn.execute("SELECT COUNT(*) FROM steps WHERE item_id = ?", (shipped["id"],)).fetchone()[0] == 0


def test_an_item_closed_while_github_was_asked_is_left_closed(world: World) -> None:
    put(world, "note:raced", stage="dev", sessions=[SESSION], links=[link(1)])

    def ask(ref: str) -> stages.Merge:
        world.client.put("/api/items", json={"key": "note:raced", "stage": "done"}, headers=world.user())
        return merge("dev", "a1")

    conn = db.connect(world.db_path)
    assert stages.check_once(conn, ask, lambda r, b, c: b == "staging", {}, world.checkout.parent, NOW) == []
    assert item(world, "note:raced")["stage"] == "done"
    assert messages(world) == []


def test_one_items_failure_leaves_the_others_messages_to_deliver(world: World, monkeypatch, caplog) -> None:
    put(world, "note:first", stage="dev", sessions=[SESSION], links=[link(1)])
    put(world, "note:second", stage="dev", sessions=[SESSION], links=[link(2)])
    real = store.create_message
    calls = []

    def flaky(*args, **kwargs):
        calls.append(1)
        if len(calls) == 2:
            raise sqlite3.OperationalError("database is locked")
        return real(*args, **kwargs)

    monkeypatch.setattr(store, "create_message", flaky)
    conn = db.connect(world.db_path)
    sent = stages.check_once(conn, lambda ref: merge("dev", "a1"), lambda r, b, c: b == "staging", {},
                             world.checkout.parent, NOW)
    assert len(sent) == 1
    assert "database is locked" in caplog.text
    assert item(world, "note:second")["stage"] == "dev"


def test_a_pull_request_named_by_two_items_is_asked_about_once_a_pass(world: World) -> None:
    put(world, "note:one", stage="dev", sessions=[SESSION], links=[link(1)])
    put(world, "note:two", stage="dev", sessions=[SESSION], links=[link(1)])
    asked: list[str] = []
    compared: list[tuple[str, str]] = []

    def ask(ref: str) -> stages.Merge:
        asked.append(ref)
        return merge("dev", "a1")

    def holds(repo: str, branch: str, commit: str) -> bool:
        compared.append((branch, commit))
        return branch == "staging"

    conn = db.connect(world.db_path)
    assert len(stages.check_once(conn, ask, holds, {}, world.checkout.parent, NOW)) == 2
    assert asked == [f"{REPO}#1"]
    assert compared == [("prod", "a1"), ("staging", "a1")]
