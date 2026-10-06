"""The session's own say on its calls (withdraw, propose) and Fela's allow-once answer."""

from __future__ import annotations

import io
import json
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from cockpit import cli, db, permissions, server, store, sweeper
from tests.conftest import SESSION_A, SESSION_B, World
from tests.test_api import agent_client
from tests.test_cli import route_cli_to
from tests.test_permission_requests import PUSH, answer, state

NOW = datetime(2026, 10, 5, 9, 29, 30, tzinfo=UTC)
UNTIL = datetime(2026, 10, 5, 9, 45, tzinfo=UTC)
ONCE_SENTENCE = 'Fela allowed session "session 1111" to make this one call once, before 09:45 UTC: git push origin fela/x'


def report(world: World, kind: str, tool_input: dict, session_id: str = SESSION_A) -> dict:
    body = {
        "kind": kind, "session_id": session_id, "cwd": "/home/fela/dev/algo", "tool_name": "Bash",
        "tool_input": tool_input, "tool_use_id": "toolu_1", "reason": "",
    }
    response = agent_client(world).post("/api/permissions/requests", json=body, headers=world.agent("permission-hook"))
    assert response.status_code == 200, response.text
    return response.json()


def by_session(world: World, request_id: int, action: str, body: dict[str, Any]):
    return agent_client(world).post(
        f"/api/permissions/requests/{request_id}/{action}", json=body, headers=world.agent("fixer")
    )


def events(world: World, kind: str) -> list[dict[str, Any]]:
    conn = db.connect(world.db_path)
    try:
        rows = conn.execute("SELECT actor, data FROM events WHERE kind = ? ORDER BY id", (kind,)).fetchall()
    finally:
        conn.close()
    return [{"actor": row["actor"], **json.loads(row["data"])} for row in rows]


def auto_sentences(world: World) -> list[str]:
    return json.loads(world.claude_settings.read_text())["autoMode"]["allow"]


def test_new_event_kinds_stay_out_of_the_sweepers_change_count() -> None:
    assert {"permission.withdrawn", "permission.proposed", "permission.rule_expired"} <= set(sweeper.QUIET_KINDS)


# Withdraw (PERM-6)


def test_a_session_withdraws_its_own_open_call(world: World) -> None:
    request = report(world, "denied", PUSH)
    response = by_session(world, request["id"], "withdraw", {"session_id": SESSION_A})
    assert response.status_code == 200, response.text
    withdrawn = response.json()
    assert withdrawn["state"] == "withdrawn" and withdrawn["resolved_at"]
    assert events(world, "permission.withdrawn") == [{"actor": "agent:fixer", "kind": "denied", "tool": "Bash"}]
    assert state(world)["permission_requests"] == []
    assert by_session(world, request["id"], "withdraw", {"session_id": SESSION_A}).status_code == 409
    # Fela's page still showed the card: a late answer lands and the request stays withdrawn.
    late = answer(world, request["id"], "dismiss")
    assert late.status_code == 200, late.text
    assert (late.json()["state"], late.json()["resolved_at"]) == ("withdrawn", withdrawn["resolved_at"])


def test_withdraw_checks_the_session_and_the_request(world: World) -> None:
    request = report(world, "asked", PUSH)
    assert by_session(world, request["id"], "withdraw", {"session_id": SESSION_B}).status_code == 403
    fela = world.client.post(
        f"/api/permissions/requests/{request['id']}/withdraw", json={"session_id": SESSION_A}, headers=world.fela()
    )
    assert fela.status_code == 403
    assert by_session(world, 999, "withdraw", {"session_id": SESSION_A}).status_code == 404
    assert by_session(world, request["id"], "withdraw", {"session_id": "not-a-uuid"}).status_code == 400
    assert by_session(world, request["id"], "withdraw", {}).status_code == 400
    assert state(world)["permission_requests"][0]["state"] == "open"
    assert answer(world, request["id"], "dismiss").json()["state"] == "dismissed"


def test_withdraw_all_takes_back_only_the_sessions_own_open_calls(world: World) -> None:
    first = report(world, "denied", PUSH)
    second = report(world, "asked", {"command": "git push --tags"})
    other = report(world, "denied", PUSH, session_id=SESSION_B)
    response = agent_client(world).post(
        "/api/permissions/requests/withdraw-all", json={"session_id": SESSION_A}, headers=world.agent("fixer")
    )
    assert response.status_code == 200, response.text
    assert [(entry["id"], entry["state"]) for entry in response.json()["withdrawn"]] == [
        (first["id"], "withdrawn"), (second["id"], "withdrawn"),
    ]
    assert [entry["id"] for entry in state(world)["permission_requests"]] == [other["id"]]
    again = agent_client(world).post(
        "/api/permissions/requests/withdraw-all", json={"session_id": SESSION_A}, headers=world.agent("fixer")
    )
    assert again.json() == {"withdrawn": []}
    fela = world.client.post("/api/permissions/requests/withdraw-all", json={"session_id": SESSION_A}, headers=world.fela())
    assert fela.status_code == 403


# A withdrawal while Fela works on the card (PERM-9)

RULE = "Bash(git push origin fela/*)"


def on_card(world: World, request_id: int):
    return world.client.post(f"/api/permissions/requests/{request_id}/active", headers=world.fela())


def messages(world: World) -> int:
    conn = db.connect(world.db_path)
    try:
        return conn.execute("SELECT count(*) FROM messages").fetchone()[0]
    finally:
        conn.close()


def finish(world: World, now: datetime) -> list[int]:
    conn = db.connect(world.db_path)
    try:
        return permissions.finish_withdrawals(conn, now)
    finally:
        conn.close()


def test_a_withdrawal_waits_while_fela_works_on_the_card_and_the_answer_adds_the_rule(world: World) -> None:
    request = report(world, "denied", PUSH)
    assert on_card(world, request["id"]).status_code == 200
    held = by_session(world, request["id"], "withdraw", {"session_id": SESSION_A}).json()
    assert held["state"] == "open" and held["withdrawn_at"] and held["resolved_at"] is None
    assert events(world, "permission.withdrawn") == [{"actor": "agent:fixer", "kind": "denied", "tool": "Bash"}]
    [shown] = state(world)["permission_requests"]
    assert shown["withdrawn_at"] == held["withdrawn_at"]
    # Withdrawing again changes nothing and records nothing more.
    again = by_session(world, request["id"], "withdraw", {"session_id": SESSION_A}).json()
    assert again["withdrawn_at"] == held["withdrawn_at"] and len(events(world, "permission.withdrawn")) == 1
    response = answer(world, request["id"], "allow", {"rule": RULE, "list": "allow"})
    assert response.status_code == 200, response.text
    answered = response.json()
    assert (answered["state"], answered["rule"], answered["rule_list"]) == ("withdrawn", RULE, "allow")
    assert answered["resolved_at"] and answered["message_id"] is None
    assert RULE in json.loads(world.claude_settings.read_text())["permissions"]["allow"]
    assert messages(world) == 0
    assert state(world)["permission_requests"] == []
    assert finish(world, datetime.now(UTC) + timedelta(hours=1)) == []


def test_allow_once_on_a_held_withdrawal_adds_no_sentence_and_sends_nothing(world: World) -> None:
    request = report(world, "denied", PUSH)
    on_card(world, request["id"])
    by_session(world, request["id"], "withdraw", {"session_id": SESSION_A})
    before = auto_sentences(world)
    response = answer(world, request["id"], "allow", {"once": True})
    assert response.status_code == 200, response.text
    assert (response.json()["state"], response.json()["rule"], response.json()["rule_once"]) == ("withdrawn", None, 0)
    assert auto_sentences(world) == before
    assert messages(world) == 0


def test_a_held_withdrawal_ends_30_minutes_after_fela_last_worked_on_the_card(world: World) -> None:
    request = report(world, "denied", PUSH)
    on_card(world, request["id"])
    by_session(world, request["id"], "withdraw", {"session_id": SESSION_A})
    now = datetime.now(UTC)
    assert finish(world, now) == []
    assert finish(world, now + timedelta(minutes=31)) == [request["id"]]
    ended = permissions.get_request(db.connect(world.db_path), request["id"])
    assert ended["state"] == "withdrawn" and ended["resolved_at"]
    assert state(world)["permission_requests"] == []
    assert len(events(world, "permission.withdrawn")) == 1


def test_withdraw_all_holds_only_the_cards_fela_works_on(world: World) -> None:
    worked = report(world, "denied", PUSH)
    untouched = report(world, "denied", {"command": "rm -rf build"})
    on_card(world, worked["id"])
    response = agent_client(world).post(
        "/api/permissions/requests/withdraw-all", json={"session_id": SESSION_A}, headers=world.agent("fixer")
    )
    assert [(entry["id"], entry["state"]) for entry in response.json()["withdrawn"]] == [
        (worked["id"], "open"), (untouched["id"], "withdrawn"),
    ]
    assert [entry["id"] for entry in state(world)["permission_requests"]] == [worked["id"]]


def test_the_card_marker_takes_only_open_requests_and_only_from_fela(world: World) -> None:
    request = report(world, "denied", PUSH)
    marked = on_card(world, request["id"])
    assert marked.status_code == 200 and marked.json()["fela_active_at"]
    by_agent = agent_client(world).post(f"/api/permissions/requests/{request['id']}/active", headers=world.agent("fixer"))
    assert by_agent.status_code == 403
    assert on_card(world, 999).status_code == 404
    assert answer(world, request["id"], "dismiss").status_code == 200
    assert on_card(world, request["id"]).status_code == 409


def test_an_answered_request_still_refuses_a_second_answer(world: World) -> None:
    request = report(world, "denied", PUSH)
    assert answer(world, request["id"], "allow", {"rule": RULE, "list": "allow"}).status_code == 200
    second = answer(world, request["id"], "dismiss")
    assert second.status_code == 409 and "already allowed" in second.text
    assert by_session(world, request["id"], "withdraw", {"session_id": SESSION_A}).status_code == 409


def test_the_server_loop_closes_held_withdrawals(world: World, monkeypatch) -> None:
    request = report(world, "denied", PUSH)
    on_card(world, request["id"])
    by_session(world, request["id"], "withdraw", {"session_id": SESSION_A})
    conn = db.connect(world.db_path)
    try:
        conn.execute("UPDATE permission_requests SET fela_active_at = '2026-10-05T08:00:00Z'")
    finally:
        conn.close()
    monkeypatch.setattr(server.config, "DB_PATH", world.db_path)
    monkeypatch.setattr(server.config, "CLAUDE_SETTINGS", world.claude_settings)
    server.expire_permissions_once()
    assert state(world)["permission_requests"] == []


# Propose (PERM-7)


def test_a_proposed_sentence_comes_first_and_a_later_one_replaces_it(world: World) -> None:
    request = report(world, "denied", {"command": "git push origin fela/x && gh pr create --fill"})
    suggested = state(world)["permission_requests"][0]["suggested_sentences"]
    assert suggested == [
        "Sessions may change, build, test, commit and push code in /home/fela/dev/algo, on their own branches.",
        permissions.GITHUB_WORK,
    ]
    assert state(world)["permission_requests"][0]["proposed_sentence"] is None

    # A proposal that matches a suggestion is listed once, first.
    reordered = by_session(world, request["id"], "propose", {"session_id": SESSION_A, "sentence": suggested[1]})
    assert reordered.status_code == 200, reordered.text
    assert reordered.json()["proposed_sentence"] == suggested[1]
    shown = state(world)["permission_requests"][0]
    assert shown["suggested_sentences"] == [suggested[1], suggested[0], *suggested[2:]]

    sentence = "Pushing to Fela's own fela/ branches in the algo checkout is fine."
    by_session(world, request["id"], "propose", {"session_id": SESSION_A, "sentence": sentence})
    shown = state(world)["permission_requests"][0]
    assert shown["proposed_sentence"] == sentence
    assert shown["suggested_sentences"] == [sentence, *suggested]
    fetched = agent_client(world).get(f"/api/permissions/requests/{request['id']}", headers=world.agent()).json()
    assert fetched["proposed_sentence"] == sentence
    assert events(world, "permission.proposed")[-1] == {
        "actor": "agent:fixer", "kind": "denied", "tool": "Bash", "sentence": sentence,
    }

    # Fela allows with the session's sentence as usual.
    allowed = answer(world, request["id"], "allow", {"rule": sentence, "list": "auto"}).json()
    assert (allowed["state"], allowed["rule"], allowed["rule_once"]) == ("allowed", sentence, 0)
    assert auto_sentences(world)[-1] == sentence


def test_propose_checks_the_sentence_the_session_and_the_request(world: World) -> None:
    request = report(world, "asked", PUSH)
    good = {"session_id": SESSION_A, "sentence": "Pushing a branch is fine."}
    assert by_session(world, request["id"], "propose", good | {"sentence": "too short"}).status_code == 400
    too_long = "x" * (permissions.SENTENCE_MAX + 1)
    assert by_session(world, request["id"], "propose", good | {"sentence": too_long}).status_code == 400
    assert by_session(world, request["id"], "propose", good | {"sentence": "Two lines\nare not a sentence."}).status_code == 400
    assert by_session(world, request["id"], "propose", good | {"session_id": SESSION_B}).status_code == 403
    fela = world.client.post(f"/api/permissions/requests/{request['id']}/propose", json=good, headers=world.fela())
    assert fela.status_code == 403
    assert by_session(world, 999, "propose", good).status_code == 404
    answer(world, request["id"], "deny")
    assert by_session(world, request["id"], "propose", good).status_code == 409
    assert events(world, "permission.proposed") == []


# Allow once


def test_once_until_rounds_up_to_the_minute_the_sentence_names() -> None:
    assert permissions.once_until(NOW) == UNTIL
    assert permissions.once_until(datetime(2026, 10, 5, 9, 30, tzinfo=UTC)) == UNTIL
    assert permissions.once_until(datetime(2026, 10, 5, 9, 30, 0, 1, tzinfo=UTC)) == UNTIL + timedelta(minutes=1)


def test_the_once_sentence_is_one_line_within_the_limit() -> None:
    assert permissions.once_sentence("session 1111", UNTIL, "git push origin fela/x") == ONCE_SENTENCE
    two_lines = permissions.once_sentence("  my\nsession  ", UNTIL, "cd /x\ngit push")
    assert two_lines == 'Fela allowed session "my session" to make this one call once, before 09:45 UTC: cd /x\\ngit push'
    long = permissions.once_sentence("n" * 100, UNTIL, "y" * 1000)
    assert len(long) == permissions.SENTENCE_MAX
    assert long.endswith("y…")
    assert f'session "{"n" * permissions.ONCE_NAME_MAX}" to' in long
    assert permissions.check_rule("auto", long) == long


def test_allow_once_adds_a_temporary_sentence_and_tells_the_session_to_retry(world: World) -> None:
    request = report(world, "denied", PUSH)
    before = datetime.now(UTC)
    response = answer(world, request["id"], "allow", {"once": True})
    after = datetime.now(UTC)
    assert response.status_code == 200, response.text
    allowed = response.json()
    until = datetime.strptime(allowed["rule_expires_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
    assert until in {permissions.once_until(before), permissions.once_until(after)}
    sentence = permissions.once_sentence("session 1111", until, "git push origin fela/x")
    assert (allowed["state"], allowed["rule"], allowed["rule_list"], allowed["rule_once"], allowed["rule_ended_at"]) == (
        "allowed", sentence, "auto", 1, None,
    )
    assert auto_sentences(world)[-1] == sentence
    conn = db.connect(world.db_path)
    try:
        message = db.row(conn.execute("SELECT * FROM messages WHERE id = ?", (allowed["message_id"],)).fetchone())
    finally:
        conn.close()
    assert (message["author"], message["session_id"]) == ("cockpit", SESSION_A)
    assert message["text"] == (
        f"The call that auto mode blocked in this session at {request['last_at'][11:16]} UTC is allowed once, until"
        f" {until:%H:%M} UTC: Fela added a temporary auto-mode sentence that names this exact call, and Cockpit"
        " removes it then. Your session reloads the rules by itself. Retry the call now, unchanged, if you still"
        " need it:\n\ngit push origin fela/x"
    )
    assert world.runner.calls and "--resume" in world.runner.calls[-1][0]  # the retry message went out
    shown = state(world)
    assert shown["permission_requests"] == []
    assert [(entry["id"], entry["rule_expires_at"], entry["summary"]) for entry in shown["permission_allowed_once"]] == [
        (request["id"], allowed["rule_expires_at"], "git push origin fela/x"),
    ]
    assert events(world, "permission.allowed")[-1]["until"] == allowed["rule_expires_at"]
    assert answer(world, request["id"], "allow", {"once": True}).status_code == 409


def test_allow_once_takes_only_a_blocked_call_and_only_from_fela(world: World) -> None:
    asked = report(world, "asked", PUSH)
    assert answer(world, asked["id"], "allow", {"once": True}).status_code == 400
    denied = report(world, "denied", PUSH)
    assert answer(world, denied["id"], "allow", {"once": False}).status_code == 400
    assert answer(world, denied["id"], "allow", {"once": True, "rule": None, "list": None}).status_code == 400
    assert answer(world, denied["id"], "allow", {}).status_code == 400
    agent = agent_client(world).post(
        f"/api/permissions/requests/{denied['id']}/allow", json={"once": True}, headers=world.agent()
    )
    assert agent.status_code == 403
    assert answer(world, 999, "allow", {"once": True}).status_code == 404
    assert auto_sentences(world) == ["$defaults", "Reading files anywhere under the home directory is fine."]


def allow_once_at(world: World, request_id: int, now: datetime) -> dict[str, Any]:
    conn = db.connect(world.db_path)
    try:
        allowed, _ = permissions.allow_once(
            conn, world.claude_settings, world.checkout, request_id, "session 1111", now
        )
    finally:
        conn.close()
    return allowed


def expire_at(world: World, now: datetime) -> list[int]:
    conn = db.connect(world.db_path)
    try:
        return permissions.expire_once(conn, world.claude_settings, now)
    finally:
        conn.close()


def allowed_once_at(world: World, now: datetime) -> list[int]:
    conn = db.connect(world.db_path)
    try:
        return [entry["id"] for entry in permissions.allowed_once(conn, now)]
    finally:
        conn.close()


def test_the_temporary_sentence_goes_when_its_minute_comes(world: World) -> None:
    request = report(world, "denied", PUSH)
    allowed = allow_once_at(world, request["id"], NOW)
    assert (allowed["rule"], allowed["rule_expires_at"]) == (ONCE_SENTENCE, "2026-10-05T09:45:00Z")
    assert ONCE_SENTENCE in auto_sentences(world)
    assert allowed_once_at(world, UNTIL - timedelta(seconds=1)) == [request["id"]]

    assert expire_at(world, UNTIL - timedelta(seconds=1)) == []
    assert ONCE_SENTENCE in auto_sentences(world)

    assert expire_at(world, UNTIL) == [request["id"]]
    assert auto_sentences(world) == ["$defaults", "Reading files anywhere under the home directory is fine."]
    assert events(world, "permission.rule_expired") == [
        {"actor": "cockpit", "request_id": request["id"], "rule": ONCE_SENTENCE, "removed": True},
    ]
    assert allowed_once_at(world, UNTIL - timedelta(seconds=1)) == []
    assert expire_at(world, UNTIL + timedelta(hours=1)) == []
    ended = agent_client(world).get(f"/api/permissions/requests/{request['id']}", headers=world.agent()).json()
    assert (ended["state"], ended["rule_once"], ended["rule_ended_at"] is not None) == ("allowed", 1, True)


def test_a_sentence_fela_makes_lasting_meanwhile_stays(world: World) -> None:
    request = report(world, "denied", PUSH)
    allow_once_at(world, request["id"], NOW)
    response = world.client.post(
        "/api/permissions/rules", json={"list": "auto", "rule": ONCE_SENTENCE}, headers=world.fela()
    )
    assert response.status_code == 200, response.text
    assert response.json()["added"] is True
    assert events(world, "permission.rule_added")[-1] == {
        "actor": "fela", "list": "auto", "rule": ONCE_SENTENCE, "was_temporary": True,
    }
    assert allowed_once_at(world, NOW) == []
    assert expire_at(world, UNTIL) == []
    assert ONCE_SENTENCE in auto_sentences(world)


def test_an_allowance_whose_sentence_is_already_lasting_leaves_it(world: World) -> None:
    conn = db.connect(world.db_path)
    try:
        permissions.add_rule(conn, world.claude_settings, "auto", ONCE_SENTENCE)
    finally:
        conn.close()
    request = report(world, "denied", PUSH)
    assert allow_once_at(world, request["id"], NOW)["rule_ended_at"] is not None
    assert expire_at(world, UNTIL) == []
    assert ONCE_SENTENCE in auto_sentences(world)


def test_a_temporary_sentence_fela_removes_ends_at_once(world: World) -> None:
    request = report(world, "denied", PUSH)
    allow_once_at(world, request["id"], NOW)
    response = world.client.post(
        "/api/permissions/rules/remove", json={"list": "auto", "rule": ONCE_SENTENCE}, headers=world.fela()
    )
    assert response.status_code == 200, response.text
    assert allowed_once_at(world, NOW) == []
    assert expire_at(world, UNTIL) == []
    assert events(world, "permission.rule_removed")[-1]["rule"] == ONCE_SENTENCE


def test_two_identical_allowances_share_the_sentence_until_its_minute(world: World) -> None:
    first = report(world, "denied", PUSH)
    answer(world, first["id"], "dismiss")
    second = report(world, "denied", PUSH)
    allow_once_at(world, second["id"], NOW)
    third = report(world, "denied", PUSH)
    allow_once_at(world, third["id"], NOW + timedelta(seconds=20))
    assert auto_sentences(world).count(ONCE_SENTENCE) == 1
    assert allowed_once_at(world, NOW) == [second["id"], third["id"]]
    assert expire_at(world, UNTIL) == [second["id"], third["id"]]
    assert [event["removed"] for event in events(world, "permission.rule_expired")] == [True, False]
    assert ONCE_SENTENCE not in auto_sentences(world)


def test_allow_once_takes_the_sentence_back_when_recording_fails(world: World, monkeypatch) -> None:
    request = report(world, "denied", PUSH)

    def broken(*args: Any) -> dict[str, Any]:
        raise RuntimeError("disk full")

    monkeypatch.setattr(store, "create_message", broken)
    with pytest.raises(RuntimeError):
        allow_once_at(world, request["id"], NOW)
    assert ONCE_SENTENCE not in auto_sentences(world)
    assert state(world)["permission_requests"][0]["state"] == "open"


def test_the_server_loop_removes_expired_sentences(world: World, monkeypatch) -> None:
    monkeypatch.setattr(server.config, "DB_PATH", world.db_path)
    monkeypatch.setattr(server.config, "CLAUDE_SETTINGS", world.claude_settings)
    request = report(world, "denied", PUSH)
    allowed = allow_once_at(world, request["id"], datetime.now(UTC) - timedelta(minutes=permissions.ONCE_MINUTES + 2))
    assert allowed["rule"] in auto_sentences(world)
    server.expire_permissions_once()
    assert allowed["rule"] not in auto_sentences(world)
    assert [event["request_id"] for event in events(world, "permission.rule_expired")] == [request["id"]]


# The CLI


def test_cli_withdraws_by_id_or_all(world: World, monkeypatch, capsys) -> None:
    route_cli_to(world, monkeypatch)
    first = report(world, "denied", PUSH)
    second = report(world, "denied", {"command": "rm -rf build"})
    third = report(world, "asked", {"command": "git push --tags"})
    assert cli.main(["permission", "withdraw", str(first["id"]), "--session", SESSION_A, "--as", "fixer"]) == 0
    assert capsys.readouterr().out == f"withdrew request {first['id']}: git push origin fela/x\n"
    assert cli.main(["permission", "withdraw", "--all", "--session", SESSION_A, "--as", "fixer"]) == 0
    assert capsys.readouterr().out == (
        f"withdrew request {second['id']}: rm -rf build\nwithdrew request {third['id']}: git push --tags\n"
    )
    assert cli.main(["permission", "withdraw", "--all", "--session", SESSION_A, "--as", "fixer"]) == 0
    assert capsys.readouterr().out == f"session {SESSION_A} has no open calls\n"
    assert cli.main(["permission", "withdraw", "--session", SESSION_A, "--as", "fixer"]) == 1
    assert "name the request ids, or give --all" in capsys.readouterr().err
    assert cli.main(["permission", "withdraw", "1", "--all", "--session", SESSION_A, "--as", "fixer"]) == 1
    assert "name the request ids, or give --all" in capsys.readouterr().err
    assert cli.main(["permission", "withdraw", str(first["id"]), "--session", SESSION_A, "--as", "fixer"]) == 1
    assert "HTTP 409" in capsys.readouterr().err
    held = report(world, "denied", {"command": "make deploy"})
    assert world.client.post(f"/api/permissions/requests/{held['id']}/active", headers=world.fela()).status_code == 200
    assert cli.main(["permission", "withdraw", "--all", "--session", SESSION_A, "--as", "fixer"]) == 0
    assert capsys.readouterr().out == (
        f"request {held['id']} waits: Fela is answering it on Cockpit, so it is withdrawn once Fela answers,"
        " or 30 minutes after Fela last worked on it: make deploy\n"
    )


def test_cli_proposes_from_an_argument_or_stdin(world: World, monkeypatch, capsys) -> None:
    route_cli_to(world, monkeypatch)
    request = report(world, "denied", PUSH)
    sentence = "Pushing to Fela's own fela/ branches is fine."
    args = ["permission", "propose", str(request["id"]), "--session", SESSION_A, "--as", "fixer"]
    assert cli.main([*args, "--sentence", sentence]) == 0
    assert capsys.readouterr().out == f'request {request["id"]}: proposed the auto-mode sentence "{sentence}"\n'
    monkeypatch.setattr(cli.sys, "stdin", io.StringIO("Pushing any branch of the algo checkout is fine.\n"))
    assert cli.main(args) == 0
    assert state(world)["permission_requests"][0]["proposed_sentence"] == "Pushing any branch of the algo checkout is fine."
    assert cli.main([*args[:4], SESSION_B, *args[5:], "--sentence", sentence]) == 1
    assert "HTTP 403" in capsys.readouterr().err


def test_cli_lists_the_sessions_own_calls_with_their_ids(world: World, monkeypatch, capsys) -> None:
    route_cli_to(world, monkeypatch)
    assert cli.main(["permission", "list", "--session", SESSION_A]) == 0
    assert capsys.readouterr().out == f"Session {SESSION_A} has no open calls on Cockpit.\n"
    blocked = report(world, "denied", PUSH)
    asked = report(world, "asked", {"command": "git push --tags"})
    report(world, "denied", PUSH, session_id=SESSION_B)
    sentence = "Pushing to Fela's own fela/ branches is fine."
    by_session(world, blocked["id"], "propose", {"session_id": SESSION_A, "sentence": sentence})
    once = report(world, "denied", {"command": "rm -rf build"})
    allowed = answer(world, once["id"], "allow", {"once": True}).json()
    assert cli.main(["permission", "list", "--session", SESSION_A]) == 0
    assert capsys.readouterr().out == (
        f"Open calls of session {SESSION_A} (take one back with `cockpit permission withdraw ID --session UUID"
        " --as NAME`; propose the sentence that would allow one with `cockpit permission propose ID --session"
        " UUID --as NAME --sentence TEXT`):\n"
        f"  request {asked['id']}, waiting for permission: git push --tags\n"
        f"  request {blocked['id']}, blocked by auto mode ×1: git push origin fela/x\n"
        f"    you proposed: {sentence}\n"
        "Calls Fela allowed once (retry each unchanged before its time ends):\n"
        f"  request {once['id']}, allowed once until {allowed['rule_expires_at'][11:16]} UTC: rm -rf build\n"
    )


def test_cockpit_get_shows_request_ids_proposals_and_calls_allowed_once(world: World, monkeypatch, capsys) -> None:
    route_cli_to(world, monkeypatch)
    blocked = report(world, "denied", PUSH)
    sentence = "Pushing to Fela's own fela/ branches is fine."
    by_session(world, blocked["id"], "propose", {"session_id": SESSION_A, "sentence": sentence})
    once = report(world, "denied", {"command": "rm -rf build"})
    allowed = answer(world, once["id"], "allow", {"once": True}).json()
    assert cli.main(["get"]) == 0
    output = capsys.readouterr().out
    assert (
        f"  request {blocked['id']}, session {SESSION_A}, blocked by auto mode ×1: git push origin fela/x\n"
        f"    the session proposes: {sentence}\n"
        "Calls Fela allowed once (a temporary auto-mode sentence names each until it ends):\n"
        f"  request {once['id']}, session {SESSION_A}, allowed once until {allowed['rule_expires_at'][11:16]} UTC:"
        " rm -rf build\n"
    ) in output
    assert "`cockpit permission list --session UUID`" in output
    assert cli.main(["get", "--json"]) == 0
    shown = json.loads(capsys.readouterr().out)
    assert [entry["id"] for entry in shown["permission_allowed_once"]] == [once["id"]]
    assert "tool_input" not in shown["permission_allowed_once"][0]
