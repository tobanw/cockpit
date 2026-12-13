from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest

from cockpit import codex, config, db, delivery, github, review_sweep, store
from tests.conftest import SESSION_A, SESSION_B, World, make_session
from tests.test_api import agent_client

NOW = datetime(2026, 1, 2, tzinfo=UTC)
HEAD = "a" * 40
NEXT_HEAD = "b" * 40
REPO = "example-org/example-repo"
URL = f"https://github.com/{REPO}/pull/42"


def pull(head: str = HEAD, request: str = "first") -> dict:
    return {
        "url": URL,
        "title": "Add a documentation link",
        "headRefName": "docs/reference",
        "headRefOid": head,
        "baseRefName": "main",
        "baseRefOid": "c" * 40,
        "headRepository": {"nameWithOwner": REPO},
        "isDraft": False,
        "mergeable": "MERGEABLE",
        "reviewDecision": "REVIEW_REQUIRED",
        "commits": {"nodes": [{"commit": {"oid": head, "statusCheckRollup": {"state": "SUCCESS"}}}]},
        "reviews": {
            "nodes": [{"author": {"login": "octo-review", "__typename": "Bot"}, "commit": {"oid": head},
                       "state": "APPROVED"}],
            "pageInfo": {"hasPreviousPage": False},
        },
        "unresolved": False,
        "request": {"id": request, "createdAt": (NOW - timedelta(hours=18)).isoformat()},
    }


def setup_for(world: World) -> config.Setup:
    repo = config.ReviewRepository(REPO, world.checkout, "main", ("octo-review[bot]",))
    return replace(config.setup(), checkouts=world.settings.checkouts_dir, review_sweep=(repo,))


def publish(client, world: World, item_id: int, need: str, **overrides):
    fields = {"item_id": item_id, "need": need, "ask": "Review the documentation link",
              "session_id": SESSION_A, "body": "Would auto-approve. The diff adds a reference link.",
              "draft": "The link correctly points to the owning documentation.",
              "answers": ["Approve as drafted", "Request changes instead"]}
    return client.post("/api/steps", json=fields | overrides, headers=world.agent("pr-review"))


def test_only_exact_head_trusted_bot_approval_qualifies_for_shadow_triage(world: World) -> None:
    repo = setup_for(world).review_sweep[0]
    data = pull()
    assert review_sweep.route(data, repo)[0] == "shadow"
    data["reviews"]["nodes"][0]["commit"]["oid"] = NEXT_HEAD
    assert review_sweep.route(data, repo)[0] == "manual"
    data = pull()
    data["reviews"]["nodes"][0]["author"]["__typename"] = "User"
    assert review_sweep.route(data, repo)[0] == "manual"
    assert review_sweep.route(pull() | {"unresolved": True}, repo)[0] == "manual"
    assert review_sweep.route(pull() | {"isDraft": True}, repo)[0] == "wait"


def rerequested_pull(head: str = NEXT_HEAD) -> dict:
    data = pull(head, "second")
    data["reviewDecision"] = "CHANGES_REQUESTED"
    data["latestOpinionatedReviews"] = {
        "nodes": [
            {"state": "CHANGES_REQUESTED", "viewerDidAuthor": True, "commit": {"oid": HEAD},
             "submittedAt": (NOW - timedelta(days=1)).isoformat()},
            {"state": "APPROVED", "viewerDidAuthor": False, "commit": {"oid": head},
             "submittedAt": NOW.isoformat()},
        ],
        "pageInfo": {"hasNextPage": False},
    }
    return data


def stale_bot_pull() -> dict:
    data = rerequested_pull()
    # The direct request can already be open when the bot reviews the previous version.
    data["latestOpinionatedReviews"]["nodes"][0].update({
        "author": {"__typename": "Bot"}, "viewerDidAuthor": False,
        "submittedAt": (NOW - timedelta(hours=12)).isoformat(), "url": f"{URL}#pullrequestreview-12",
    })
    return data


def test_rereview_requires_a_new_request_and_only_the_viewers_changes_request(world: World) -> None:
    repo = setup_for(world).review_sweep[0]
    data = rerequested_pull()
    review = data["latestOpinionatedReviews"]["nodes"][0]
    assert review_sweep.route(data, repo)[0] == "rereview"
    assert review_sweep.route(data | {"request": {"createdAt": review["submittedAt"]}}, repo)[0] == "wait"
    assert review_sweep.route(data | {"request": {}}, repo)[0] == "wait"
    assert review_sweep.route(data | {"mergeable": "CONFLICTING"}, repo)[0] == "wait"
    commit = data["commits"]["nodes"][0]["commit"]
    commit["statusCheckRollup"]["state"] = "PENDING"
    assert review_sweep.route(data, repo)[0] == "wait"
    commit["statusCheckRollup"]["state"] = "SUCCESS"
    data["latestOpinionatedReviews"]["pageInfo"]["hasNextPage"] = True
    assert review_sweep.route(data, repo)[0] == "wait"
    data["latestOpinionatedReviews"]["pageInfo"]["hasNextPage"] = False
    review["viewerDidAuthor"] = False
    assert review_sweep.route(data, repo)[0] == "wait"


@pytest.mark.parametrize(("author", "commit"), [("Bot", NEXT_HEAD), ("User", HEAD), (None, HEAD), ("Bot", None)])
def test_only_a_bot_review_on_a_previous_commit_can_pass_the_gate(world: World, author, commit) -> None:
    data = stale_bot_pull()
    review = data["latestOpinionatedReviews"]["nodes"][0]
    review["author"] = {"__typename": author} if author else None
    review["commit"] = {"oid": commit} if commit else None
    assert review_sweep.route(data, setup_for(world).review_sweep[0])[0] == "wait"


@pytest.mark.parametrize(("head", "stale_bot"), [(HEAD, False), (NEXT_HEAD, False), (NEXT_HEAD, True)])
def test_rereview_launches_with_previous_commit_and_can_publish(world: World, monkeypatch, head: str, stale_bot: bool) -> None:
    setup = setup_for(world)
    monkeypatch.setattr(config, "setup", lambda: setup)
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    snapshot = stale_bot_pull() if stale_bot else rerequested_pull(head)
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: snapshot)
    with db.connect(world.db_path) as conn:
        [message_id] = review_sweep.check(conn, setup, NOW)
        message = store.get_message(conn, message_id)
        assert f"at commit {head}" in message["text"]
        assert f"({HEAD}) to the current head" in message["text"]
        if stale_bot:
            assert f"Read the bot's changes request at {URL}#pullrequestreview-12" in message["text"]
            assert "Record 'Needs human review'" in message["text"]
        item = store.item_by_ref(conn, f"gh:{REPO}#42")
        conn.execute("UPDATE messages SET state = 'sent', session_id = ? WHERE id = ?", (SESSION_A, message_id))
        other_review = snapshot["latestOpinionatedReviews"]["nodes"][1]
        other_review["state"] = "CHANGES_REQUESTED"
        assert not review_sweep.check(conn, setup, NOW + timedelta(minutes=10))
        client = agent_client(world)
        body = "The latest changes address the earlier findings."
        assert publish(client, world, item["id"], f"review:{head}", body=body).status_code == 409
        other_review["state"] = "APPROVED"
        assert not review_sweep.check(conn, setup, NOW + timedelta(minutes=20))
        card = publish(client, world, item["id"], f"review:{head}", body=body)
        assert card.status_code == 200, card.text
        reason = ("the bot requested changes on an earlier version of the PR." if stale_bot else
                  "you were asked to review again after requesting changes.")
        assert card.json()["step"]["why"] == f"Needs human review: {reason}"


@pytest.mark.parametrize(("prepared", "snoozed"), [(False, False), (True, False), (True, True)])
def test_a_late_bot_review_refreshes_the_draft_on_the_same_head(
    world: World, monkeypatch, prepared: bool, snoozed: bool,
) -> None:
    setup = setup_for(world)
    monkeypatch.setattr(config, "setup", lambda: setup)
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    snapshot = pull(NEXT_HEAD, "second")
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: snapshot)
    with db.connect(world.db_path) as conn:
        [first] = review_sweep.check(conn, setup, NOW)
        item = store.item_by_ref(conn, f"gh:{REPO}#42")
        conn.execute("UPDATE messages SET state = 'sent', session_id = ? WHERE id = ?", (SESSION_A, first))
        old_need = f"review:{NEXT_HEAD}"
        client = agent_client(world)
        if prepared:
            card = publish(client, world, item["id"], old_need)
            assert card.status_code == 200, card.text
        snapshot = stale_bot_pull()
        if snoozed:
            step_id = card.json()["step"]["id"]
            action = world.client.post(f"/api/steps/{step_id}/snooze", json={"until": "2099-01-01T00:00:00Z"},
                                       headers=world.user())
            assert action.status_code == 200, action.text
            assert not review_sweep.check(conn, setup, NOW + timedelta(minutes=1))
            assert not store.get_step(conn, step_id)["withdrawn_at"]
            conn.execute("UPDATE steps SET snoozed_until = '2026-01-02T00:01:00Z' WHERE id = ?", (step_id,))
        [second] = review_sweep.check(conn, setup, NOW + timedelta(minutes=2))
        message = store.get_message(conn, second)
        assert message["session_id"] == SESSION_A
        assert "#pullrequestreview-12" in message["text"]
        entry = db.kv_get(conn, review_sweep._key(REPO))["entries"]["42"]
        assert entry["need"] != old_need
        if prepared:
            assert store.get_step(conn, card.json()["step"]["id"])["withdrawn_at"]
        assert publish(client, world, item["id"], old_need).status_code == 409
        conn.execute("UPDATE messages SET state = 'sent' WHERE id = ?", (second,))
        refreshed = publish(client, world, item["id"], entry["need"], body="The new commit addresses the bot's findings.")
        assert refreshed.status_code == 200, refreshed.text


def test_reuses_item_and_session_and_withdraws_stale_steps(world: World, monkeypatch) -> None:
    setup = setup_for(world)
    monkeypatch.setattr(config, "setup", lambda: setup)
    scans = [pull(), pull(), pull(NEXT_HEAD), None, pull(NEXT_HEAD, "second")]
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: scans.pop(0))
    with db.connect(world.db_path) as conn:
        item = store.upsert_item(conn, {"key": "note:linked", "title": "Existing task", "stage": "review",
                                        "links": [{"url": URL, "label": "Pull request"}]}, "user")
        [first] = review_sweep.check(conn, setup, NOW)
        launch = store.get_message(conn, first)
        assert launch["item_id"] == item["id"]
        assert launch["new_cwd"] == str(world.checkout)
        assert "Would auto-approve" in launch["text"]
        assert "local review result in the PR description" in launch["text"]
        assert "Skip repeating narrow code review for changes covered by that pass" in launch["text"]
        assert review_sweep.AUTHOR_HANDOFF in launch["text"]
        assert store.item_by_ref(conn, item["key"])["steps"] == []
        conn.execute("UPDATE messages SET state = 'sent', session_id = ? WHERE id = ?", (SESSION_A, first))
        client = agent_client(world)
        assert publish(client, world, item["id"], f"review:{HEAD}", draft="").status_code == 400
        assert publish(client, world, item["id"], f"review:{HEAD}", body="Still checking.").status_code == 400
        first_card = publish(client, world, item["id"], f"review:{HEAD}")
        assert first_card.status_code == 200, first_card.text
        step_id = first_card.json()["step"]["id"]
        assert store.target_session(conn, item["id"], step_id) == SESSION_A
        unrelated = client.post("/api/steps", json={"item_id": item["id"], "need": f"review:{HEAD}",
                                                     "draft": "A different review draft."},
                                headers=world.agent("other"))
        assert unrelated.status_code == 409
        reply = world.client.post(f"/api/steps/{step_id}/hand-off", json={"text": "Can we use the existing page?"},
                                  headers=world.user())
        assert reply.status_code == 200, reply.text
        assert reply.json()["session_id"] == SESSION_A
        assert review_sweep.AUTHOR_HANDOFF in delivery.compose(conn, store.get_message(conn, reply.json()["id"]))
        conn.execute("UPDATE messages SET state = 'sent' WHERE id = ?", (reply.json()["id"],))
        amended = publish(client, world, item["id"], f"review:{HEAD}", draft="Use the existing reference page.",
                          changed="Revised the draft to use the existing page.")
        assert amended.status_code == 200, amended.text
        returned = client.post(f"/api/steps/{step_id}/return", json={"note": "Yes, the existing page covers it."},
                               headers=world.agent("pr-review"))
        assert returned.status_code == 200, returned.text
        assert returned.json()["draft"] == "Use the existing reference page."
        assert review_sweep.check(conn, setup, NOW + timedelta(minutes=10)) == []
        [second] = review_sweep.check(conn, setup, NOW + timedelta(minutes=20))
        assert store.get_message(conn, second)["session_id"] == SESSION_A
        assert publish(client, world, item["id"], f"review:{HEAD}").status_code == 409
        assert publish(client, world, item["id"], f"review:{NEXT_HEAD}").status_code == 200
        assert review_sweep.check(conn, setup, NOW + timedelta(minutes=30)) == []
        assert all(step["withdrawn_at"] for step in store.item_by_ref(conn, item["key"])["steps"])
        conn.execute("UPDATE messages SET state = 'sent' WHERE id = ?", (second,))
        [third] = review_sweep.check(conn, setup, NOW + timedelta(minutes=40))
        assert store.get_message(conn, third)["session_id"] == SESSION_A
        steps = store.item_by_ref(conn, item["key"])["steps"]
        assert len(steps) == 2 and all(step["withdrawn_at"] for step in steps)


def test_failed_search_leaves_the_review_queue_intact(world: World, monkeypatch) -> None:
    setup = setup_for(world)
    monkeypatch.setattr(config, "setup", lambda: setup)
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: pull())
    with db.connect(world.db_path) as conn:
        [message_id] = review_sweep.check(conn, setup, NOW)
        item = store.item_by_ref(conn, f"gh:{REPO}#42")
        conn.execute("UPDATE messages SET state = 'sent', session_id = ? WHERE id = ?", (SESSION_A, message_id))
        assert publish(agent_client(world), world, item["id"], f"review:{HEAD}").status_code == 200

        def offline(_repo: str) -> set[int]:
            raise github.GitHubError("offline")

        monkeypatch.setattr(review_sweep, "requested_numbers", offline)
        assert not review_sweep.check(conn, setup, NOW)
        assert review_sweep.warnings(conn, setup.review_sweep)
        assert not store.item_by_ref(conn, f"gh:{REPO}#42")["steps"][0]["withdrawn_at"]


def test_existing_blank_review_leaves_queue_and_its_session_retries(world: World, monkeypatch) -> None:
    setup = setup_for(world)
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: pull())
    with db.connect(world.db_path) as conn:
        [first] = review_sweep.check(conn, setup, NOW)
        item = store.item_by_ref(conn, f"gh:{REPO}#42")
        conn.execute("UPDATE messages SET state = 'sent', session_id = ?, created_at = ? WHERE id = ?",
                     (SESSION_A, NOW.isoformat(), first))
        store.upsert_step(conn, {"item_id": item["id"], "need": f"review:{HEAD}", "ask": "Review the pull request"},
                          "cockpit")
        [retry] = review_sweep.check(conn, setup, NOW + timedelta(hours=1))
        assert store.get_message(conn, retry)["session_id"] == SESSION_A
        assert store.item_by_ref(conn, item["key"])["steps"][0]["withdrawn_at"]
        conn.execute("UPDATE messages SET state = 'sent', created_at = ? WHERE id = ?",
                     ((NOW + timedelta(hours=1)).isoformat(), retry))
        assert not review_sweep.check(conn, setup, NOW + timedelta(hours=2))
        assert review_sweep.warnings(conn, setup.review_sweep) == [
            f"Review sweep could not prepare a draft for {REPO}#42 after retrying."
        ]
        monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: pull(NEXT_HEAD))
        [next_message] = review_sweep.check(conn, setup, NOW + timedelta(hours=3))
        assert f"review:{NEXT_HEAD}" in store.get_message(conn, next_message)["text"]
        assert not review_sweep.warnings(conn, setup.review_sweep)


def test_archiving_waits_for_linked_work_and_pending_delivery(world: World, monkeypatch) -> None:
    setup = setup_for(world)
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: pull())
    archived = []

    def archive(session_id: str) -> bool:
        archived.append(session_id)
        return True

    with db.connect(world.db_path) as conn:
        [message] = review_sweep.check(conn, setup, NOW)
        item = store.item_by_ref(conn, f"gh:{REPO}#42")
        conn.execute("INSERT INTO codex_threads (session_id, name, cwd, state, updated_at) VALUES (?, ?, ?, 'done', ?)",
                     (SESSION_A, "Example review", str(world.checkout), NOW.isoformat()))
        conn.execute("UPDATE messages SET session_id = ? WHERE id = ?", (SESSION_A, message))
        review_sweep.archive_finished_codex_reviews(conn, archive)
        assert not archived
        conn.execute("UPDATE items SET stage = 'done', done_at = ? WHERE id = ?", (NOW.isoformat(), item["id"]))
        review_sweep.archive_finished_codex_reviews(conn, archive)
        assert not archived
        conn.execute("UPDATE messages SET state = 'sent' WHERE id = ?", (message,))
        followup = store.upsert_item(conn, {"key": "note:check-release", "title": "Check release",
                                           "sessions": [SESSION_A]}, "user")
        review_sweep.archive_finished_codex_reviews(conn, archive)
        assert not archived
        conn.execute("UPDATE items SET archived = 1 WHERE id = ?", (followup["id"],))
        review_sweep.archive_finished_codex_reviews(conn, archive)
        review_sweep.archive_finished_codex_reviews(conn, archive)
        assert archived == [SESSION_A]


def test_a_blocked_request_stays_out_of_the_inbox(world: World, monkeypatch) -> None:
    setup = setup_for(world)
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: pull() | {"isDraft": True})
    with db.connect(world.db_path) as conn:
        assert review_sweep.check(conn, setup, NOW) == []
        assert conn.execute("SELECT COUNT(*) FROM steps").fetchone()[0] == 0


def test_codex_review_waits_for_the_short_window_and_resumes_once(world: World, monkeypatch) -> None:
    setup = setup_for(world)
    repo = replace(setup.review_sweep[0], provider="codex")
    setup = replace(setup, providers=("claude", "codex"), review_sweep=(repo,))
    monkeypatch.setattr(config, "setup", lambda: setup)
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: pull())
    with db.connect(world.db_path) as conn:
        [first] = review_sweep.check(conn, setup, NOW)
        assert store.get_message(conn, first)["provider"] == "codex"
        conn.execute("UPDATE messages SET state = 'sent', session_id = ?, created_at = ? WHERE id = ?",
                     (SESSION_A, NOW.isoformat(), first))
        reset = NOW + timedelta(minutes=25)
        assert not review_sweep.check(conn, setup, NOW + timedelta(minutes=10), codex_reset=reset)
        # After a restart the review worker has a recorded reset, even before the account reader gets a new meter.
        assert not review_sweep.check(conn, setup, NOW + timedelta(minutes=20))
        [retry] = review_sweep.check(conn, setup, reset)
        assert store.get_message(conn, retry)["session_id"] == SESSION_A
        conn.execute("UPDATE messages SET state = 'sent', created_at = ? WHERE id = ?", (reset.isoformat(), retry))
        assert not review_sweep.check(conn, setup, reset + timedelta(minutes=10), codex_reset=reset)
        busy = replace(make_session(SESSION_A, pid=42, state="working"), provider="codex", tempo="active")
        assert not review_sweep.check(conn, setup, reset + timedelta(hours=1), listed=[busy])


@pytest.mark.parametrize(("provider", "model"), [(None, "gpt-6.2-astra"), ("claude", "claude-sonnet-5-5")])
def test_new_review_uses_the_configured_model(world: World, monkeypatch, provider: str | None, model: str) -> None:
    table = {"repo": REPO, "checkout": str(world.checkout), "base": "main", "trusted_reviewers": [], "model": model}
    if provider:
        table["provider"] = provider
    repositories = config._read_review_sweep(world.checkout / "setup.toml", [table], ["claude", "codex"], "codex")
    setup = setup_for(world)
    setup = replace(setup, providers=("claude", "codex"), default_provider="codex", review_sweep=repositories)
    monkeypatch.setattr(config, "setup", lambda: setup)
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: pull())
    with db.connect(world.db_path) as conn:
        reset = NOW + timedelta(hours=5) if provider == "claude" else None
        [message] = review_sweep.check(conn, setup, NOW, codex_reset=reset)
        launch = store.get_message(conn, message)
        assert launch["provider"] == (provider or "codex")
        assert launch["new_options"]["model"] == model


def test_review_model_must_match_the_effective_provider(tmp_path) -> None:
    table = {"repo": REPO, "checkout": str(tmp_path), "base": "main", "trusted_reviewers": [],
             "model": "claude-sonnet-5-5"}
    with pytest.raises(config.SetupError, match="unavailable for review sweep provider codex"):
        config._read_review_sweep(tmp_path / "setup.toml", [table], ["claude", "codex"], "codex")


def test_quota_reset_covers_all_exhausted_codex_windows() -> None:
    short = NOW + timedelta(hours=2)
    week = NOW + timedelta(days=3)
    snapshot = {"primary": {"usedPercent": 100, "resetsAt": short.timestamp()},
                "secondary": {"usedPercent": 34, "resetsAt": week.timestamp()}}
    answer = {"result": {"rateLimitsByLimitId": {"codex": snapshot}}}
    assert codex._quota_reset(answer) == short
    snapshot["secondary"]["usedPercent"] = 100
    assert codex._quota_reset(answer) == week
    assert codex._quota_reset({"error": {"message": "unavailable"}}) is None


def test_complete_review_survives_readiness_changes_and_a_different_delivery_session(world: World, monkeypatch) -> None:
    setup = setup_for(world)
    monkeypatch.setattr(config, "setup", lambda: setup)
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    snapshot = pull()
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: snapshot)
    with db.connect(world.db_path) as conn:
        [first] = review_sweep.check(conn, setup, NOW)
        item = store.item_by_ref(conn, f"gh:{REPO}#42")
        conn.execute("UPDATE messages SET state = 'sent', session_id = ?, created_at = ? WHERE id = ?",
                     (SESSION_A, NOW.isoformat(), first))
        snapshot["mergeable"] = "UNKNOWN"
        assert not review_sweep.check(conn, setup, NOW + timedelta(minutes=10))
        ready = publish(agent_client(world), world, item["id"], f"review:{HEAD}")
        assert ready.status_code == 200, ready.text
        step = ready.json()["step"]
        assert step["why"].startswith("Draft ready, not yet reviewable:")
        conn.execute("UPDATE messages SET session_id = ? WHERE id = ?", (SESSION_B, first))
        for attempt, mergeable in enumerate(("UNKNOWN", "MERGEABLE", "CONFLICTING", "MERGEABLE"), start=1):
            snapshot["mergeable"] = mergeable
            assert not review_sweep.check(conn, setup, NOW + timedelta(hours=attempt))
            shown = store.get_step(conn, step["id"])
            assert shown["withdrawn_at"] is None
            assert shown["session_id"] == SESSION_A
            assert shown["draft"] == step["draft"]
        assert review_sweep.author_handoff(conn, {
            "author": "user", "session_id": SESSION_A, "item_id": item["id"],
        }) == review_sweep.AUTHOR_HANDOFF
        followup = publish(agent_client(world), world, item["id"], f"review:{HEAD}", draft="Keep the proposed link.")
        assert followup.status_code == 200, followup.text
        assert conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 1
        assert not conn.execute("SELECT 1 FROM events WHERE kind = 'step.withdraw' AND step_id = ?",
                                (step["id"],)).fetchone()


def test_complete_review_withdrawn_by_an_earlier_sweep_is_restored_without_a_new_turn(world: World, monkeypatch) -> None:
    setup = setup_for(world)
    monkeypatch.setattr(config, "setup", lambda: setup)
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: pull())
    with db.connect(world.db_path) as conn:
        [first] = review_sweep.check(conn, setup, NOW)
        item = store.item_by_ref(conn, f"gh:{REPO}#42")
        conn.execute("UPDATE messages SET state = 'sent', session_id = ?, created_at = ? WHERE id = ?",
                     (SESSION_A, NOW.isoformat(), first))
        ready = publish(agent_client(world), world, item["id"], f"review:{HEAD}")
        assert ready.status_code == 200, ready.text
        step = ready.json()["step"]
        store.step_action(conn, step["id"], "withdraw", {}, "cockpit")
        assert not review_sweep.check(conn, setup, NOW + timedelta(hours=1))
        restored = store.get_step(conn, step["id"])
        assert restored["withdrawn_at"] is None
        assert restored["body"] == step["body"]
        assert restored["draft"] == step["draft"]
        assert restored["session_id"] == SESSION_A
        store.step_action(conn, step["id"], "withdraw", {}, "agent:pr-review")
        assert not review_sweep.check(conn, setup, NOW + timedelta(hours=2))
        assert store.get_step(conn, step["id"])["withdrawn_at"]


def test_review_card_opens_with_status_and_pr_and_offers_the_choices(world: World, monkeypatch) -> None:
    setup = setup_for(world)
    monkeypatch.setattr(config, "setup", lambda: setup)
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    snapshot = pull()
    snapshot["reviews"]["nodes"] = []
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: snapshot)
    with db.connect(world.db_path) as conn:
        [first] = review_sweep.check(conn, setup, NOW)
        assert review_sweep.BRIEFING in store.get_message(conn, first)["text"]
        item = store.item_by_ref(conn, f"gh:{REPO}#42")
        conn.execute("UPDATE messages SET state = 'sent', session_id = ?, created_at = ? WHERE id = ?",
                     (SESSION_A, NOW.isoformat(), first))
        client = agent_client(world)
        bare = publish(client, world, item["id"], f"review:{HEAD}", answers=[])
        assert bare.status_code == 400 and "answers" in bare.text
        snapshot["author"] = {"login": "octocat"}
        review_sweep.check(conn, setup, NOW)
        ticket = {"label": "ENG-7", "url": "https://tracker.example.com/ENG-7"}
        card = publish(client, world, item["id"], f"review:{HEAD}",
                       core_links=[ticket, {"label": "Pull request", "url": URL + "/"}])
        assert card.status_code == 200, card.text
        step = card.json()["step"]
        assert step["why"] == "By @octocat · Needs human review: the review bot has not approved the latest commit."
        assert step["core_links"] == [{"label": "example-repo#42", "url": URL,
                                       "title": "Add a documentation link"}, ticket]
        assert [answer["text"] for answer in step["answers"]] == ["Approve as drafted", "Request changes instead"]
        revised = publish(client, world, item["id"], f"review:{HEAD}", draft="Keep the proposed link.")
        assert revised.status_code == 200, revised.text
        assert revised.json()["step"]["core_links"] == step["core_links"]


def test_status_reasons_name_what_needs_a_person(world: World) -> None:
    repo = setup_for(world).review_sweep[0]
    assert review_sweep.route(pull() | {"headRepository": {"nameWithOwner": "someone/fork"}}, repo)[1] == \
        "the branch comes from a fork."
    assert review_sweep.route(pull() | {"baseRefName": "release"}, repo)[1] == "it targets release rather than main."
    assert review_sweep.route(pull() | {"headRefName": "hotfix/login"}, repo)[1] == "it is a hotfix."
    assert review_sweep._review_why({"route": "wait", "reason": "the PR is still a draft."}) == \
        "Draft ready, not yet reviewable: the PR is still a draft."


def test_rereview_starts_fresh_session_when_configured_provider_changes(world: World, monkeypatch) -> None:
    codex_setup = setup_for(world)
    codex_setup = replace(
        codex_setup, providers=("claude", "codex", "gemini"),
        review_sweep=(replace(codex_setup.review_sweep[0], provider="codex", model="gpt-6.2-sol"),),
    )
    monkeypatch.setattr(config, "setup", lambda: codex_setup)
    monkeypatch.setattr(review_sweep, "requested_numbers", lambda _repo: {42})
    head_1 = pull(HEAD)
    monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: head_1)
    with db.connect(world.db_path) as conn:
        [first] = review_sweep.check(conn, codex_setup, NOW)
        conn.execute("UPDATE messages SET state = 'sent', session_id = ?, created_at = ? WHERE id = ?",
                     (SESSION_A, NOW.isoformat(), first))
        conn.execute("INSERT INTO codex_threads (session_id, name, cwd, state, updated_at) VALUES (?, 'Review', ?, 'done', ?)",
                     (SESSION_A, str(world.checkout), NOW.isoformat()))
        gemini_setup = replace(
            codex_setup,
            review_sweep=(replace(codex_setup.review_sweep[0], provider="gemini", model="gemini-4-neon"),),
        )
        monkeypatch.setattr(config, "setup", lambda: gemini_setup)
        head_2 = pull("b" * 40)
        monkeypatch.setattr(review_sweep, "read_pull", lambda _repo, _number: head_2)
        [second] = review_sweep.check(conn, gemini_setup, NOW + timedelta(minutes=20), codex_reset=NOW + timedelta(days=5))
        launched = store.get_message(conn, second)
        assert launched["session_id"] is None
        assert launched["provider"] == "gemini"
        assert launched["new_options"]["model"] == "gemini-4-neon"
        assert launched["new_options"]["effort"] is None
