"""A reply box moves a task's conversation between any two of the four agents (SPEC SESSION-27, SESSION-30)."""

from __future__ import annotations

import dataclasses
import json
import time
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from cockpit import config, db, sessions, store
from cockpit.acp_agent import AcpAgent, Agents
from cockpit.codex_agent import CONTROL_PLANE, CodexAgent
from tests.conftest import SESSION_A, SESSION_B, make_session, write_prompt
from tests.test_acp_agent import idle, put_agents_on_path, received, wait_until
from tests.test_api import put_item, put_step
from tests.test_codex_agent import FakeRpc, finish
from tests.test_delivery import save_default
from tests.test_next_turn_options import post, replace_result

REQUEST = "Please finish the export feature"
ANSWER = "The export works; the tests remain"
OUTPUT = "tool-output-7f3a"
AGENTS = ("claude", "codex", "gemini", "grok")


@pytest.fixture
def four(world, monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    """Cockpit with all four agents on: Codex and the ACP agents stand in, Claude runs through the fake runner."""
    setup = config.setup()
    monkeypatch.setattr(config, "setup", lambda: dataclasses.replace(setup, providers=AGENTS))
    monkeypatch.setattr(config, "CODEX_HOMES", (tmp_path / "codex-home",))
    monkeypatch.setenv("FAKE_ACP_ARGS", str(tmp_path / "args.jsonl"))
    put_agents_on_path(tmp_path / "bin", monkeypatch)
    codex = CodexAgent(world.db_path)
    codex.rpc = FakeRpc(codex)
    acp = {provider: AcpAgent(world.db_path, provider) for provider in config.ACP_PROVIDERS}
    world.deliverer.codex = Agents(codex, acp)
    world.deliverer.default_provider = "codex"
    world.deliverer.enabled_providers = AGENTS
    yield SimpleNamespace(codex=codex, acp=acp, tmp_path=tmp_path)
    for agent in acp.values():
        for connection in agent._connections.values():
            connection.close()


def lines(path: Path, records: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(record) + "\n" for record in records))


def gemini_transcript(session_id: str) -> None:
    """The records Antigravity keeps for a conversation."""
    lines(config.GEMINI_BRAIN / session_id / ".system_generated" / "logs" / "transcript_full.jsonl", [
        {"type": "USER_INPUT", "source": "USER_EXPLICIT", "content":
            f"<USER_REQUEST>\n{REQUEST}{CONTROL_PLANE} Use the cockpit CLI.\n</USER_REQUEST>\n"
            "<ADDITIONAL_METADATA>\nThe current local time is noon.\n</ADDITIONAL_METADATA>"},
        {"type": "PLANNER_RESPONSE", "source": "MODEL", "tool_calls": [{"name": "run_command", "args": {}}]},
        {"type": "GENERIC", "source": "MODEL", "content": OUTPUT},
        {"type": "SYSTEM_MESSAGE", "source": "SYSTEM", "content": "A system note"},
        {"type": "PLANNER_RESPONSE", "source": "MODEL", "content": ANSWER},
    ])


def grok_transcript(session_id: str) -> None:
    """The records Grok keeps for a conversation, with the ones it adds itself."""
    lines(config.GROK_SESSIONS / "%2Fwork" / session_id / "chat_history.jsonl", [
        {"type": "system", "content": "You are Grok"},
        {"type": "user", "content": [{"type": "text", "text": "<user_info>\nOS Version: macos\n</user_info>"}]},
        {"type": "user", "synthetic_reason": "system_reminder",
         "content": [{"type": "text", "text": "<system-reminder>\nSkills\n</system-reminder>"}]},
        {"type": "user", "prompt_index": 0, "content": [
            {"type": "text", "text": f"<user_query>\n{REQUEST}{CONTROL_PLANE} Use the cockpit CLI.\n</user_query>"}]},
        {"type": "assistant", "content": "", "tool_calls": [{"id": "c1", "name": "run", "arguments": "{}"}]},
        {"type": "tool_result", "tool_call_id": "c1", "content": OUTPUT},
        {"type": "assistant", "content": ANSWER},
    ])


def working_session(world, four, provider: str, item: dict) -> str:
    """An idle session of `provider` that owns `item`, with its transcript where that agent keeps it."""
    if provider == "claude":
        world.cache.sessions = [make_session(SESSION_A, pid=None, state="stopped", cwd=str(world.checkout))]
        write_prompt(SESSION_A, REQUEST)
        path = next(sessions.PROJECTS_DIR.glob(f"*/{SESSION_A}.jsonl"))
        with path.open("a") as handle:
            for kind, block in (("user", {"type": "tool_result", "content": OUTPUT}),
                                ("assistant", {"type": "text", "text": ANSWER})):
                handle.write(json.dumps({"type": kind, "message": {"content": [block]}}) + "\n")
        conn = db.connect(world.db_path)
        conn.execute("UPDATE items SET sessions = ? WHERE id = ?", (json.dumps([SESSION_A]), item["id"]))
        conn.close()
        return SESSION_A
    started = post(world, "Start", {"item_id": item["id"], "new_cwd": str(world.checkout), "provider": provider})
    assert started["state"] == "sent", started
    session_id = started["session_id"]
    if provider == "codex":
        finish(four.codex)
        lines(config.CODEX_HOMES[0] / "sessions" / f"rollout-test-{session_id}.jsonl", [
            {"type": "response_item", "payload": {"type": "message", "role": "user",
                                                  "content": [{"type": "input_text", "text": REQUEST}]}},
            {"type": "response_item", "payload": {"type": "function_call_output", "output": OUTPUT}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant",
                                                  "content": [{"type": "output_text", "text": ANSWER}]}},
        ])
    else:
        wait_until(lambda: idle(four.acp[provider], session_id))
        (gemini_transcript if provider == "gemini" else grok_transcript)(session_id)
    return session_id


def claude_starts(world) -> None:
    """The fake `claude` brings up one new session, SESSION_A, ready for the transferred prompt."""
    successor = make_session(SESSION_A, pid=42, cwd=str(world.checkout), state="done")
    world.deliverer.short_id_to_uuid = lambda account, short_id: SESSION_A

    def run(account, args, cwd):
        if args[:2] == ["claude", "stop"]:
            world.cache.sessions = [replace(successor, pid=None, state="stopped", status="")]
        else:
            world.cache.sessions = [successor]
            if args[:3] != ["claude", "--bg", "--resume"]:
                save_default(account, args[-1])
                write_prompt(SESSION_A, args[-1])
        return replace_result(world.runner(account, args, cwd), "backgrounded · " + SESSION_A[:8])

    world.deliverer.run = run


def prompts_to(world, four, provider: str) -> list[str]:
    if provider == "claude":
        return [args[-1] for args, _ in world.runner.calls if args[:3] == ["claude", "--bg", "--resume"]]
    if provider == "codex":
        return [params["input"][0]["text"] for method, params in four.codex.rpc.calls if method == "turn/start"]
    return [each["params"]["prompt"][0]["text"] for each in received(four.tmp_path) if each.get("method") == "session/prompt"]


@pytest.mark.parametrize("source,target", [(a, b) for a in AGENTS for b in AGENTS if a != b])
def test_every_agent_hands_its_task_to_every_other(world, four, source: str, target: str) -> None:
    item = put_item(world, sessions=[], stage="building")
    old = working_session(world, four, source, item)
    step = put_step(world, item_key=item["key"], session_id=old)["step"]
    if target == "claude":
        claude_starts(world)

    sent = post(world, "Unique drafted instruction", {"item_id": item["id"], "session_id": old, "provider": target})

    assert sent["state"] == "sent", sent
    new = sent["session_id"]
    assert new != old
    conn = db.connect(world.db_path)
    assert store.get_item(conn, item["id"])["sessions"] == [new, old]
    assert store.get_step(conn, step["id"])["session_id"] == new
    conn.close()
    [prompt] = [each for each in prompts_to(world, four, target) if "Unique drafted instruction" in each]
    assert prompt.count("Unique drafted instruction") == 1
    names = config.PROVIDER_NAMES
    assert f"handed you the unfinished work of {names[source]} session {old}" in prompt
    assert f"use your own {names[target]} session UUID" in prompt
    quoted = prompt.split("Original request and recent user messages (excerpts):")[1]
    asked, answered = quoted.split(f"The {names[source]} agent's latest answers (excerpts, oldest first):")
    assert REQUEST in asked and ANSWER in answered
    for added_by_the_tool in ("ADDITIONAL_METADATA", "<user_query>", "<user_info>", "<system-reminder>", "Use the cockpit CLI."):
        assert added_by_the_tool not in asked
    readable = (world.db_path.parent / "handovers" / old / "transcript.md").read_text()
    assert OUTPUT in readable and ANSWER in readable
    if source in config.ACP_PROVIDERS:
        assert old not in four.acp[source]._loaded  # the old agent let go of the session
    if target in config.ACP_PROVIDERS:
        wait_until(lambda: idle(four.acp[target], new))


@pytest.mark.parametrize("source", config.ACP_PROVIDERS)
def test_a_change_of_agent_waits_for_the_running_turn(world, four, source: str) -> None:
    item = put_item(world, sessions=[], stage="building")
    started = post(world, "[[WAIT]]", {"item_id": item["id"], "new_cwd": str(world.checkout), "provider": source})

    queued = post(world, "Continue on Codex", {"item_id": item["id"], "session_id": started["session_id"],
                                              "provider": "codex"})

    assert queued["state"] == "queued" and queued["waits_since"], queued
    assert not any(method == "turn/start" for method, _ in four.codex.rpc.calls)
    four.acp[source].stop(started["session_id"])


@pytest.mark.parametrize("source", config.ACP_PROVIDERS)
def test_without_its_transcript_the_task_stays_with_its_agent(world, four, source: str) -> None:
    item = put_item(world, sessions=[], stage="building")
    started = post(world, "Start", {"item_id": item["id"], "new_cwd": str(world.checkout), "provider": source})
    wait_until(lambda: idle(four.acp[source], started["session_id"]))

    failed = post(world, "Continue on Codex", {"item_id": item["id"], "session_id": started["session_id"],
                                              "provider": "codex"})

    name = config.PROVIDER_NAMES[source]
    assert failed["state"] == "failed"
    assert failed["detail"].endswith(f"The {name} transcript is missing; Cockpit kept the task with {name}.")
    conn = db.connect(world.db_path)
    assert store.get_item(conn, item["id"])["sessions"] == [started["session_id"]]
    conn.close()


def gemini_calls(four) -> list[tuple[str, str]]:
    return [(each["method"], each["params"].get("value", "")) for each in received(four.tmp_path)
            if each.get("method") in ("session/load", "session/set_config_option", "session/prompt")]


def gemini_model(world, session_id: str) -> str:
    conn = db.connect(world.db_path)
    try:
        return conn.execute("SELECT model FROM acp_sessions WHERE session_id = ?", (session_id,)).fetchone()[0]
    finally:
        conn.close()


@pytest.mark.parametrize("loaded", [True, False])
def test_a_gemini_session_moves_to_another_of_its_models(world, four, loaded: bool) -> None:
    started = post(world, "Start", {"new_cwd": str(world.checkout), "provider": "gemini"})
    session_id = started["session_id"]
    wait_until(lambda: idle(four.acp["gemini"], session_id))
    if not loaded:
        four.acp["gemini"]._loaded.clear()
    before = len(gemini_calls(four))

    sent = post(world, "On Pro now", {"session_id": session_id, "provider": "gemini", "model": "gemini-3-pro"})

    assert (sent["state"], sent["session_id"]) == ("sent", session_id), sent
    wait_until(lambda: idle(four.acp["gemini"], session_id))
    calls = gemini_calls(four)[before:]
    assert calls[-2:] == [("session/set_config_option", "gemini-3-pro"), ("session/prompt", "")]
    assert gemini_model(world, session_id) == "gemini-3-pro"


def test_the_same_model_picked_again_only_sends(world, four) -> None:
    started = post(world, "Start", {"new_cwd": str(world.checkout), "provider": "gemini"})
    session_id = started["session_id"]
    wait_until(lambda: idle(four.acp["gemini"], session_id))
    before = len(gemini_calls(four))

    sent = post(world, "Carry on", {"session_id": session_id, "provider": "gemini", "model": "gemini-4-neon"})

    assert sent["state"] == "sent", sent
    wait_until(lambda: idle(four.acp["gemini"], session_id))
    assert gemini_calls(four)[before:] == [("session/prompt", "")]


def test_a_model_picked_without_an_agent_stays_with_gemini(world, four) -> None:
    started = post(world, "Start", {"new_cwd": str(world.checkout), "provider": "gemini"})
    session_id = started["session_id"]
    wait_until(lambda: idle(four.acp["gemini"], session_id))

    sent = post(world, "On Pro now", {"session_id": session_id, "model": "gemini-3-pro"})

    assert (sent["state"], sent["session_id"], sent["provider"]) == ("sent", session_id, "gemini"), sent
    wait_until(lambda: idle(four.acp["gemini"], session_id))


def test_a_running_gemini_session_cannot_go_back_to_the_default_model(world, four) -> None:
    started = post(world, "Start", {"new_cwd": str(world.checkout), "provider": "gemini"})
    session_id = started["session_id"]
    wait_until(lambda: idle(four.acp["gemini"], session_id))

    failed = post(world, "Back to default", {"session_id": session_id, "provider": "gemini", "model": "default"})

    assert failed["state"] == "failed" and "only a new Gemini session" in failed["detail"], failed
    assert gemini_model(world, session_id) == "gemini-4-neon"
