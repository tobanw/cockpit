from __future__ import annotations

import io
import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from cockpit import cli, db, permissions, sweeper
from tests.conftest import SESSION_A, World
from tests.test_api import agent_client
from tests.test_cli import route_cli_to

PUSH = {"command": "git push origin fela/x", "description": "Push the branch"}
HOME = Path("/home/fela")


def report(world: World, kind: str, tool_input: dict, tool_name: str = "Bash", reason: str = "") -> dict:
    body = {
        "kind": kind, "session_id": SESSION_A, "cwd": "/home/fela/dev/algo", "tool_name": tool_name,
        "tool_input": tool_input, "tool_use_id": "toolu_1", "reason": reason,
    }
    response = agent_client(world).post("/api/permissions/requests", json=body, headers=world.agent("permission-hook"))
    assert response.status_code == 200, response.text
    return response.json()


def answer(world: World, request_id: int, action: str, body: dict | None = None):
    return world.client.post(f"/api/permissions/requests/{request_id}/{action}", json=body, headers=world.fela())


def state(world: World) -> dict:
    return world.client.get("/api/state", headers=world.fela()).json()


def test_a_repeated_denial_counts_up_and_waiting_dialogs_come_first(world: World) -> None:
    first = report(world, "denied", PUSH, reason="pushes to a shared branch")
    again = report(world, "denied", PUSH, reason="still a push")
    other = report(world, "denied", {"command": "rm -rf build"})
    asked = report(world, "asked", PUSH)
    assert again["id"] == first["id"]
    assert again["count"] == 2
    assert again["reason"] == "still a push"
    shown = state(world)
    ids = [entry["id"] for entry in shown["permission_requests"]]
    assert ids[0] == asked["id"]
    assert sorted(ids[1:]) == sorted([first["id"], other["id"]])
    assert shown["counts"]["blocked"] == 3
    entry = shown["permission_requests"][0]
    assert entry["summary"] == "git push origin fela/x"
    assert entry["suggested_rule"] == "Bash(git push *)"
    assert entry["description"] == "Push the branch"
    assert entry["suggested_sentences"] == [
        "Sessions may change, build, test, commit and push code in /home/fela/dev/algo, on their own branches.",
    ]


def test_a_denied_call_runs_again_only_under_a_rule(world: World) -> None:
    request = report(world, "denied", PUSH)
    assert answer(world, request["id"], "allow", {"rule": None, "list": None}).status_code == 400
    assert answer(world, request["id"], "allow", {"rule": "Bash(git push *)", "list": None}).status_code == 400
    assert answer(world, request["id"], "deny").status_code == 409
    assert json.loads(world.claude_settings.read_text())["permissions"]["allow"] == ["Bash(gh pr view *)"]


def test_allowing_a_denied_call_adds_the_rule_and_tells_the_session_to_retry(world: World) -> None:
    stopped = world.cache.sessions[0]

    def resume(args, cwd):
        world.cache.sessions = [replace(stopped, pid=99)]  # the resumed process appears
        return world.runner(args, cwd)

    world.deliverer.run = resume
    world.runner.output = f"backgrounded · {SESSION_A[:8]}\n"
    request = report(world, "denied", PUSH)
    response = answer(world, request["id"], "allow", {"rule": "Bash(git push origin fela/*)", "list": "allow"})
    assert response.status_code == 200, response.text
    allowed = response.json()
    assert (allowed["state"], allowed["rule"], allowed["rule_list"]) == ("allowed", "Bash(git push origin fela/*)", "allow")
    settings = json.loads(world.claude_settings.read_text())
    assert settings["permissions"]["allow"] == ["Bash(gh pr view *)", "Bash(git push origin fela/*)"]
    conn = db.connect(world.db_path)
    try:
        message = db.row(conn.execute("SELECT * FROM messages WHERE id = ?", (allowed["message_id"],)).fetchone())
        kinds = [row["kind"] for row in conn.execute("SELECT kind FROM events ORDER BY id")]
    finally:
        conn.close()
    assert message["author"] == "cockpit"
    assert message["session_id"] == SESSION_A
    assert "`Bash(git push origin fela/*)`" in message["text"]
    assert message["text"].endswith("Retry the call if you still need it:\n\ngit push origin fela/x")
    # The session has no live process in the fixture, so the message went out by resume.
    assert world.runner.calls and "--resume" in world.runner.calls[-1][0]
    assert kinds[-3:] == ["permission.rule_added", "permission.allowed", "message.sent"]
    assert {"permission.requested", "permission.rule_added", "permission.allowed"} <= set(sweeper.QUIET_KINDS)
    assert answer(world, request["id"], "allow", {"rule": "Bash(git push *)", "list": "allow"}).status_code == 409
    assert state(world)["permission_requests"] == []


def test_an_auto_mode_sentence_can_allow_a_denied_call(world: World) -> None:
    request = report(world, "denied", PUSH)
    sentence = "Pushing to my own fela/ branches is fine."
    allowed = answer(world, request["id"], "allow", {"rule": sentence, "list": "auto"}).json()
    assert json.loads(world.claude_settings.read_text())["autoMode"]["allow"][-1] == sentence
    conn = db.connect(world.db_path)
    try:
        text = conn.execute("SELECT text FROM messages WHERE id = ?", (allowed["message_id"],)).fetchone()["text"]
    finally:
        conn.close()
    assert f'auto-mode sentence "{sentence}"' in text


def test_a_waiting_dialog_can_be_allowed_once_or_denied(world: World) -> None:
    once = report(world, "asked", PUSH)
    allowed = answer(world, once["id"], "allow", {"rule": None, "list": None}).json()
    assert (allowed["state"], allowed["rule"], allowed["message_id"]) == ("allowed", None, None)
    assert json.loads(world.claude_settings.read_text())["permissions"]["allow"] == ["Bash(gh pr view *)"]
    assert agent_client(world).get(f"/api/permissions/requests/{once['id']}", headers=world.agent()).json()["state"] == "allowed"

    denied = report(world, "asked", {"command": "git push --force"})
    assert answer(world, denied["id"], "deny").json()["state"] == "denied"

    dismissed = report(world, "denied", {"command": "curl https://example.test"})
    assert answer(world, dismissed["id"], "dismiss").json()["state"] == "dismissed"
    assert state(world)["permission_requests"] == []


def test_the_hook_settling_keeps_an_answer_fela_gave_at_the_same_time(world: World) -> None:
    request = report(world, "asked", PUSH)
    answer(world, request["id"], "allow", {"rule": None, "list": None})
    settle = agent_client(world).post(
        f"/api/permissions/requests/{request['id']}/settle", json={"state": "answered"}, headers=world.agent()
    )
    assert settle.json()["state"] == "allowed"

    unanswered = report(world, "asked", {"command": "git push --tags"})
    settled = agent_client(world).post(
        f"/api/permissions/requests/{unanswered['id']}/settle", json={"state": "expired"}, headers=world.agent()
    )
    assert settled.json()["state"] == "expired"
    assert answer(world, unanswered["id"], "allow", {"rule": None, "list": None}).status_code == 409

    denial = report(world, "denied", PUSH)
    refused = agent_client(world).post(
        f"/api/permissions/requests/{denial['id']}/settle", json={"state": "answered"}, headers=world.agent()
    )
    assert refused.status_code == 400


def test_only_fela_answers_requests(world: World) -> None:
    request = report(world, "asked", PUSH)
    for action, body in (("allow", {"rule": None, "list": None}), ("deny", None), ("dismiss", None)):
        response = agent_client(world).post(
            f"/api/permissions/requests/{request['id']}/{action}", json=body, headers=world.agent()
        )
        assert response.status_code == 403, action
    assert state(world)["permission_requests"][0]["state"] == "open"


def test_old_requests_drop_off_the_page(world: World) -> None:
    asked = report(world, "asked", PUSH)
    denied = report(world, "denied", PUSH)
    conn = db.connect(world.db_path)
    try:
        now = datetime.now(UTC)
        shown = permissions.open_requests(conn, now, HOME)
        assert {entry["id"] for entry in shown} == {asked["id"], denied["id"]}
        later = now + timedelta(seconds=permissions.ASKED_SHOWN_SECONDS + 5)
        assert [entry["id"] for entry in permissions.open_requests(conn, later, HOME)] == [denied["id"]]
        next_day = now + timedelta(hours=permissions.DENIED_SHOWN_HOURS, minutes=1)
        assert permissions.open_requests(conn, next_day, HOME) == []
    finally:
        conn.close()


@pytest.mark.parametrize(
    ("tool_name", "tool_input", "rule"),
    [
        ("Bash", {"command": "cd ~/dev/algo && git push origin x"}, "Bash(git push *)"),
        ("Bash", {"command": "FOO=1 BAR=2 uv run pytest -q"}, "Bash(uv run *)"),
        ("Bash", {"command": "./deploy.sh --prod"}, "Bash(./deploy.sh *)"),
        ("Bash", {"command": "ls | head"}, "Bash(ls *)"),
        ("Bash", {"command": "cd /tmp"}, ""),
        ("WebFetch", {"url": "https://docs.example.test/a?b=1", "prompt": "read"}, "WebFetch(domain:docs.example.test)"),
        ("Read", {"file_path": "/home/fela/.keeper/notes.txt"}, "Read(~/.keeper/**)"),
        ("Read", {"file_path": "/etc/hosts"}, "Read(//etc/**)"),
        ("Grep", {"pattern": "x"}, "Read(~/dev/algo/**)"),
        ("Glob", {"pattern": "*.py", "path": "/srv/data"}, "Read(//srv/data/**)"),
        ("Write", {"file_path": "/home/fela/dev/algo/a.py", "content": "x"}, "Edit(~/dev/algo/**)"),
        ("mcp__claude_ai_Linear__save_issue", {"title": "x"}, "mcp__claude_ai_Linear__save_issue"),
    ],
)
def test_suggested_rules_are_narrow(tool_name: str, tool_input: dict, rule: str) -> None:
    assert permissions.suggest_rule(tool_name, tool_input, "/home/fela/dev/algo", HOME) == rule


READS = permissions.read_work(HOME)
CODE_IN_DESK = "Sessions may change, build, test, commit and push code in ~/dev/keeper/desk and its worktrees, on their own branches."


# Each case is a call that was blocked in practice (SPEC PERM-4): one sentence per kind of work it does, stated where
# that kind of work happens. Production counts only when the command itself touches it.
@pytest.mark.parametrize(
    ("tool_name", "tool_input", "cwd", "sentences"),
    [
        (
            "Bash",
            {"command": "cd /home/fela/dev/keeper/desk && FOO=1 uv run pytest -q", "description": "Run the tests"},
            "/home/fela/dev/keeper/desk/.claude/worktrees/x",
            [CODE_IN_DESK],
        ),
        (
            "Edit",
            {"file_path": "/home/fela/dev/keeper/desk/.claude/worktrees/x/src/app.py"},
            "/home/fela/dev/keeper",
            [CODE_IN_DESK],
        ),
        (
            "Bash",
            {"command": "bash -c 'python /home/fela/.claude/jobs/ab/tmp/fetch.py'", "description": "IG-11 check."},
            "/home/fela/dev/keeper",
            [permissions.JOB_FOLDER_WORK],
        ),
        (
            "Bash",
            {"command": "gcloud sql instances describe keeper-dating-prod"},
            "/home/fela/.claude/jobs/ab",
            [permissions.PRODUCTION_READS],
        ),
        (
            "Bash",
            {
                "command": "gh api repos/Keeper-Dating/algo/issues/1672/comments --jq '.[] | .body'",
                "description": "Read IG-11's comment on the PR",
            },
            "/home/fela/dev/keeper/algo",
            [permissions.GITHUB_WORK, READS],
        ),
        (
            "Bash",
            {"command": "cockpit permission list --session ab", "description": "List this session's blocked calls"},
            "/home/fela/dev/keeper/algo",
            [permissions.COCKPIT_WORK, READS],
        ),
        (
            "Bash",
            {
                "command": "cat > /home/fela/.claude/jobs/ab/tmp/item.json <<'EOF'\n{\"summary\": \"staging, github\"}\nEOF",
                "description": "Update Cockpit item 50",
            },
            "/home/fela/dev/keeper/algo",
            [permissions.JOB_FOLDER_WORK, permissions.COCKPIT_WORK],
        ),
        (
            "Bash",
            {"command": "kill 3696834; sleep 2; pgrep -fa 'codex exec' | cut -c1-80", "description": "Stop hung runs"},
            "/home/fela/dev/keeper",
            [permissions.PROCESS_WORK],
        ),
        (
            "Bash",
            {
                "command": "echo 'SELECT 1;' | /home/fela/.claude/skills/keeper-db/query.sh dev",
                "description": "Confirm the migration ran",
            },
            "/home/fela/dev/keeper/admin-portal",
            [permissions.DEV_STAGING_WORK],
        ),
        (
            "Bash",
            {
                "command": "cat /tmp/claude-1/-home-fela-dev-keeper-x/s/tasks/b.output; git branch --list 'review/*';"
                " git worktree list",
                "description": "Read the watcher output",
            },
            "/home/fela/dev/keeper/desk",
            [READS],
        ),
        (
            "Bash",
            {"command": "terraform plan -out plan.bin"},
            "/home/fela/dev/keeper/infra",
            ["Sessions may run `terraform plan` commands in ~/dev/keeper/infra and its worktrees."],
        ),
        ("Read", {"file_path": "/etc/hosts"}, "/srv/data", ["Sessions may use Read in /etc/hosts."]),
        (
            "Bash",
            {"command": "gh pr comment 12 --body 'Fixed the prod outage'", "description": "Comment on the production fix"},
            "/home/fela/dev/keeper/algo",
            [permissions.GITHUB_WORK],
        ),
        (
            "Bash",
            {"command": "cat > /home/fela/.claude/jobs/ab/tmp/note.md <<'EOF'\nprod is fine\nEOF"},
            "/home/fela/dev/keeper",
            [permissions.JOB_FOLDER_WORK],
        ),
        (
            "Bash",
            {"command": "bash -c 'gcloud logging read severity=ERROR --project keeper-dating-prod'"},
            "/home/fela/dev/keeper",
            [permissions.PRODUCTION_READS],
        ),
        (
            "mcp__claude_ai_Linear__save_comment",
            {"issueId": "AI-3714", "body": "Closing: the prod fix shipped.", "description": "staging, github"},
            "/home/fela/dev/keeper",
            ["Sessions may use every tool of the Linear connector."],
        ),
        (
            "Bash",
            {"command": 'B=$(readlink -f "$(which claude)"); echo "$B"; ls -la "$B" | head -2; env | grep -i linear'},
            "/home/fela/dev/keeper/desk",
            [READS],
        ),
        (
            "Bash",
            {"command": 'B=/srv/w; for w in a b; do rm -rf "$B/$w/cache"; done; df -h /'},
            "/home/fela/dev/keeper/admin-portal",
            ["Sessions may run `rm` commands in ~/dev/keeper/admin-portal and its worktrees."],
        ),
    ],
)
def test_suggested_sentences_name_the_kind_of_work_and_where(
    tool_name: str, tool_input: dict, cwd: str, sentences: list
) -> None:
    assert permissions.suggest_sentences(tool_name, tool_input, cwd, HOME) == sentences


def transcript_line(*blocks: dict, role: str = "assistant") -> str:
    return json.dumps({"type": role, "message": {"role": role, "content": list(blocks)}}) + "\n"


def hook_input(transcript: Path, tool_input: dict) -> str:
    return json.dumps({
        "session_id": SESSION_A, "transcript_path": str(transcript), "cwd": "/home/fela/dev/algo",
        "permission_mode": "auto", "hook_event_name": "PermissionRequest", "tool_name": "Bash",
        "tool_input": tool_input, "permission_suggestions": [],
    })


OLDER_PUSH = (
    transcript_line({"type": "tool_use", "id": "toolu_old", "name": "Bash", "input": PUSH})
    + transcript_line({"type": "tool_result", "tool_use_id": "toolu_old", "content": "done"}, role="user")
)
PUSH_NOW = transcript_line({"type": "text", "text": "pushing"}, {"type": "tool_use", "id": "toolu_now", "name": "Bash", "input": PUSH})
PUSH_NOW_RESULT = transcript_line({"type": "tool_result", "tool_use_id": "toolu_now", "content": "ok"}, role="user")


@pytest.fixture
def waiting_hook(world: World, monkeypatch, tmp_path: Path):
    """The CLI wired to the test app, with a transcript holding an older identical call and the one the dialog is about."""
    route_cli_to(world, monkeypatch)
    transcript = tmp_path / "transcript.jsonl"
    transcript.write_text(OLDER_PUSH + PUSH_NOW)
    monkeypatch.setattr(cli.sys, "stdin", io.StringIO(hook_input(transcript, PUSH)))
    return transcript


def settled_state(world: World) -> str:
    conn = db.connect(world.db_path)
    try:
        return conn.execute("SELECT state FROM permission_requests").fetchone()["state"]
    finally:
        conn.close()


def test_ask_prints_an_allow_when_fela_allows_on_cockpit(world: World, waiting_hook: Path, monkeypatch, capsys) -> None:
    def fela_answers(seconds: float) -> None:
        answer(world, state(world)["permission_requests"][0]["id"], "allow", {"rule": None, "list": None})

    monkeypatch.setattr(cli.time, "sleep", fela_answers)
    assert cli.main(["permission", "ask", "--as", "permission-hook"]) == 0
    output = json.loads(capsys.readouterr().out)
    assert output == {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}}}


def test_ask_prints_a_deny_when_fela_denies_on_cockpit(world: World, waiting_hook: Path, monkeypatch, capsys) -> None:
    monkeypatch.setattr(
        cli.time, "sleep", lambda seconds: answer(world, state(world)["permission_requests"][0]["id"], "deny")
    )
    assert cli.main(["permission", "ask", "--as", "permission-hook"]) == 0
    decision = json.loads(capsys.readouterr().out)["hookSpecificOutput"]["decision"]
    assert decision == {"behavior": "deny", "message": "Fela denied this call from Cockpit."}


def test_ask_ends_quietly_when_the_session_answers_first(world: World, waiting_hook: Path, monkeypatch, capsys) -> None:
    rounds = []

    def session_answers(seconds: float) -> None:
        rounds.append(seconds)
        if len(rounds) == 2:
            with waiting_hook.open("a") as file:
                file.write(PUSH_NOW_RESULT)

    monkeypatch.setattr(cli.time, "sleep", session_answers)
    assert cli.main(["permission", "ask", "--as", "permission-hook"]) == 0
    assert capsys.readouterr().out == ""
    assert len(rounds) == 2
    assert state(world)["permission_requests"] == []
    assert settled_state(world) == "answered"


def test_ask_finds_a_call_written_after_it_started(world: World, waiting_hook: Path, monkeypatch, capsys) -> None:
    """The older identical call already has a result, so the hook waits for the new one."""
    waiting_hook.write_text(OLDER_PUSH)
    writes = {2: PUSH_NOW, 3: PUSH_NOW_RESULT}
    rounds = []

    def transcript_grows(seconds: float) -> None:
        rounds.append(seconds)
        with waiting_hook.open("a") as file:
            file.write(writes.get(len(rounds), ""))

    monkeypatch.setattr(cli.time, "sleep", transcript_grows)
    assert cli.main(["permission", "ask", "--as", "permission-hook"]) == 0
    assert len(rounds) == 3
    assert settled_state(world) == "answered"


def test_ask_notices_a_result_written_with_the_call(world: World, waiting_hook: Path, monkeypatch, capsys) -> None:
    waiting_hook.write_text(OLDER_PUSH)

    def session_answers_at_once(seconds: float) -> None:
        with waiting_hook.open("a") as file:
            file.write(PUSH_NOW + PUSH_NOW_RESULT)

    monkeypatch.setattr(cli.time, "sleep", session_answers_at_once)
    assert cli.main(["permission", "ask", "--as", "permission-hook"]) == 0
    assert settled_state(world) == "answered"


def test_ask_gives_up_after_the_wait(world: World, waiting_hook: Path, monkeypatch, capsys) -> None:
    monkeypatch.setattr(permissions, "ASK_WAIT_SECONDS", 0)
    assert cli.main(["permission", "ask", "--as", "permission-hook"]) == 0
    assert capsys.readouterr().out == ""
    assert settled_state(world) == "expired"


def test_report_clips_long_input_and_records_the_denial(world: World, monkeypatch) -> None:
    route_cli_to(world, monkeypatch)
    payload = {
        "session_id": SESSION_A, "transcript_path": "/nonexistent", "cwd": "/home/fela", "hook_event_name": "PermissionDenied",
        "tool_name": "Write", "tool_input": {"file_path": "/etc/x", "content": "y" * 50_000},
        "tool_use_id": "toolu_9", "reason": "writes outside the project",
    }
    monkeypatch.setattr(cli.sys, "stdin", io.StringIO(json.dumps(payload)))
    assert cli.main(["permission", "report", "--as", "permission-hook"]) == 0
    request = state(world)["permission_requests"][0]
    assert (request["tool_use_id"], request["reason"]) == ("toolu_9", "writes outside the project")
    assert request["tool_input"]["content"].endswith("… (50000 characters)")
    assert request["suggested_rule"] == "Edit(//etc/**)"


def test_report_fails_loudly_on_input_it_cannot_use(world: World, monkeypatch, capsys) -> None:
    route_cli_to(world, monkeypatch)
    monkeypatch.setattr(cli.sys, "stdin", io.StringIO(json.dumps({"session_id": SESSION_A})))
    assert cli.main(["permission", "report", "--as", "permission-hook"]) == 1
    assert "has no cwd, tool_name, tool_input" in capsys.readouterr().err


def worktree_hook(world: World, monkeypatch, path: str) -> None:
    route_cli_to(world, monkeypatch)
    payload = {
        "session_id": SESSION_A, "transcript_path": "/nonexistent", "cwd": str(world.checkout.parent),
        "permission_mode": "auto", "hook_event_name": "PermissionRequest", "tool_name": "EnterWorktree",
        "tool_input": {"path": path}, "permission_suggestions": [],
    }
    monkeypatch.setattr(cli.sys, "stdin", io.StringIO(json.dumps(payload)))


def test_ask_allows_entering_a_worktree_of_felas_checkouts_at_once(world: World, monkeypatch, capsys) -> None:
    worktree_hook(world, monkeypatch, str(world.checkout / ".claude" / "worktrees" / "fix-x"))
    monkeypatch.setattr(cli.time, "sleep", lambda seconds: pytest.fail("the hook waited"))
    assert cli.main(["permission", "ask", "--as", "permission-hook"]) == 0
    output = json.loads(capsys.readouterr().out)
    assert output == {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}}}
    assert settled_state(world) == "allowed"
    assert state(world)["permission_requests"] == []


def test_ask_leaves_a_worktree_outside_felas_checkouts_to_fela(world: World, monkeypatch, capsys) -> None:
    worktree_hook(world, monkeypatch, "/home/fela/.claude/jobs/x/tmp/wt-algo")
    monkeypatch.setattr(permissions, "ASK_WAIT_SECONDS", 0)
    assert cli.main(["permission", "ask", "--as", "permission-hook"]) == 0
    assert capsys.readouterr().out == ""
    assert settled_state(world) == "expired"


@pytest.mark.parametrize(("tool_name", "path", "allowed"), [
    ("EnterWorktree", "{checkouts}/algo/.claude/worktrees/fix-x", True),
    ("EnterWorktree", "algo/.claude/worktrees/fix-x", True),
    ("EnterWorktree", "{checkouts}/algo/.claude/worktrees/fix-x/sub", False),
    ("EnterWorktree", "{checkouts}/algo/.claude/worktrees/../../../../escape", False),
    ("EnterWorktree", "{checkouts}/algo/.claude/worktrees/link", False),
    ("EnterWorktree", "{checkouts}/not-a-repo/.claude/worktrees/fix-x", False),
    ("EnterWorktree", "{checkouts}/algo/worktrees/fix-x", False),
    ("EnterWorktree", "/tmp/algo/.claude/worktrees/fix-x", False),
    ("EnterWorktree", "", False),
    ("Bash", "{checkouts}/algo/.claude/worktrees/fix-x", False),
])
def test_only_a_worktree_of_felas_checkouts_is_allowed(tmp_path: Path, tool_name: str, path: str, allowed: bool) -> None:
    checkouts = tmp_path / "checkouts"
    (checkouts / "algo" / ".git").mkdir(parents=True)
    (checkouts / "not-a-repo").mkdir()
    (checkouts / "algo" / ".claude" / "worktrees").mkdir(parents=True)
    (checkouts / "algo" / ".claude" / "worktrees" / "link").symlink_to(tmp_path)
    tool_input = {"path": path.format(checkouts=checkouts)}
    assert permissions.own_worktree(tool_name, tool_input, str(checkouts), checkouts) is allowed
