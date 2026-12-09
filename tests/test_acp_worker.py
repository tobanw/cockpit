"""Gemini and Grok in a worker of their own that outlives web restarts (acp_worker.py, SPEC SESSION-30), against the
stand-in agent (fake_acp.py)."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

import pytest

from cockpit import acp_worker, db, server
from cockpit.acp_agent import Agents
from cockpit.acp_worker import ACP, AcpClient, AcpHost
from cockpit.codex_agent import ProviderSessions, WorkerRetired
from tests.test_acp_agent import put_agents_on_path, wait_until

SRC = Path(__file__).resolve().parents[1] / "src"


@pytest.fixture
def db_path(tmp_path: Path) -> Path:
    path = tmp_path / "cockpit.db"
    conn = db.connect(path)
    db.migrate(conn)
    conn.close()
    return path


@pytest.fixture
def agents(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The stand-in `agy` and `grok` on PATH, which a worker started from the tests inherits."""
    monkeypatch.setenv("FAKE_ACP_ARGS", str(tmp_path / "args.jsonl"))
    put_agents_on_path(tmp_path / "bin", monkeypatch)


def start_worker_process(db_path: Path, installed: Path) -> subprocess.Popen:
    """The worker as launch() runs it, but from the source tree; `installed` stands for the deployed package."""
    return subprocess.Popen([sys.executable, "-m", "cockpit.acp_worker", str(db_path), "acp", str(installed)],
                            env={**os.environ, "PYTHONPATH": str(SRC)}, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, start_new_session=True)


@pytest.fixture
def launched(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    """The workers the clients start, each on the code `installed` names in turn (the source tree when it runs out)."""
    processes: list[subprocess.Popen] = []
    installed: list[Path] = []

    def launch(db_path: Path, command: str, kind) -> None:
        assert kind is ACP
        processes.append(start_worker_process(db_path, installed.pop(0) if installed else SRC / "cockpit"))

    monkeypatch.setattr("cockpit.codex_worker.launch", launch)
    yield [processes, installed]
    for process in processes:
        process.terminate()
        process.wait(timeout=5)


def new_message(db_path: Path, cwd: Path, text: str, provider: str) -> int:
    conn = db.connect(db_path)
    try:
        return conn.execute("INSERT INTO messages (author, text, state, created_at, new_cwd, provider)"
                            " VALUES ('user', ?, 'queued', ?, ?, ?)", (text, db.now_iso(), str(cwd), provider)).lastrowid
    finally:
        conn.close()


# A web process that starts a Gemini turn and exits. It launches the worker itself, as a web process does on its first
# call, and writes the worker's process id to the file it is given.
CALLER = '''
import subprocess, sys
from pathlib import Path
from cockpit import codex_worker
from cockpit.acp_worker import AcpClient
def launch(db_path, command, kind):
    worker = subprocess.Popen([sys.executable, "-m", "cockpit.acp_worker", str(db_path), command, sys.argv[4]],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    Path(sys.argv[5]).write_text(str(worker.pid))
codex_worker.launch = launch
client = AcpClient(Path(sys.argv[1]), "gemini")
print(client.start_for_message(int(sys.argv[2]), Path(sys.argv[3]), "a session", "[[ASK]] run it", "default", None,
                               "standard"))
'''


def test_a_turn_and_its_request_outlive_the_web_process(db_path: Path, tmp_path: Path, agents, launched) -> None:
    """A web process starts a Gemini turn that asks before a tool runs, then ends, as a deploy's restart ends it. The
    next web process finds the turn and its card in the worker, and the user's answer finishes the turn."""
    processes, _ = launched
    message = new_message(db_path, tmp_path, "[[ASK]] run it", "gemini")
    pid_file = tmp_path / "worker.pid"
    try:
        caller = subprocess.run([sys.executable, "-c", CALLER, str(db_path), str(message), str(tmp_path),
                                 str(SRC / "cockpit"), str(pid_file)], env={**os.environ, "PYTHONPATH": str(SRC)},
                                capture_output=True, text=True, timeout=60, check=True)
        session_id = caller.stdout.strip()
        # The next web process, as server.session_agents makes it.
        web_server = Agents(None, {"gemini": AcpClient(db_path, "gemini")})
        wait_until(web_server.requests)
        [card] = web_server.requests()
        assert card["params"]["threadId"] == session_id and card["provider"] == "gemini"
        assert web_server.lookup(session_id).state == "blocked"
        web_server.answer(card["id"], {"decision": "accept"})
        wait_until(lambda: web_server.lookup(session_id).state == "done")
        assert web_server.requests() == []
        assert web_server.lookup(session_id).pid is not None  # its agent still runs, in the worker
        assert not processes  # the caller's worker served both web processes
    finally:
        if pid_file.exists():
            os.kill(int(pid_file.read_text()), 15)


def test_the_web_server_runs_no_acp_agent_of_its_own(monkeypatch: pytest.MonkeyPatch) -> None:
    """The web server reaches Gemini and Grok through the worker's clients, so its restart ends none of their turns."""
    def no_agent(*args: Any) -> None:
        raise AssertionError("the web server made an ACP agent")

    monkeypatch.setattr(server.acp_agent, "AcpAgent", no_agent)
    router, acp = server.session_agents(("claude", "gemini", "grok"), None)
    assert isinstance(router, Agents)
    assert {provider: type(each) for provider, each in acp.items()} == {"gemini": AcpClient, "grok": AcpClient}
    assert [each.provider for each in acp.values()] == ["gemini", "grok"]


def test_an_idle_worker_on_older_code_hands_new_work_to_a_worker_on_installed_code(
        db_path: Path, tmp_path: Path, agents, launched) -> None:
    """A deploy leaves the worker running; its next new work starts a worker on the deployed code instead."""
    processes, installed = launched
    deployed = tmp_path / "deployed" / "cockpit"
    shutil.copytree(SRC / "cockpit", deployed, ignore=shutil.ignore_patterns("__pycache__"))
    (deployed / "acp_worker.py").write_text((deployed / "acp_worker.py").read_text() + "\n# deployed later\n")
    # The first worker runs code older than `deployed`; the one after it runs that code.
    installed[:] = [deployed, SRC / "cockpit"]
    client = AcpClient(db_path, "gemini")
    assert client.sessions() == []
    session_id = client.start_for_message(new_message(db_path, tmp_path, "Say hello", "gemini"), tmp_path,
                                          "a session", "Say hello", "default", None, "standard")
    assert len(processes) == 2
    assert processes[0].wait(timeout=10) == 0
    wait_until(lambda: client.lookup(session_id).state == "done")


def test_a_worker_with_work_open_keeps_taking_new_work(db_path: Path) -> None:
    host = AcpHost(db_path)
    gemini = host.agent("gemini")
    gemini._active["session"] = db.now_iso()
    assert not host.retire_if_idle(lambda: True)
    gemini._active.clear()
    gemini._pending["request"] = {"params": {"threadId": "session"}}
    assert not host.retire_if_idle(lambda: True)
    gemini._pending.clear()
    gemini._loading.add("session")
    assert not host.retire_if_idle(lambda: True)
    gemini._loading.clear()
    # A start or message the worker took and has not yet handed to a turn.
    with host._new_work():
        assert not host.retire_if_idle(lambda: True)
    assert not host.retire_if_idle(lambda: False)
    assert host.retire_if_idle(lambda: True)
    with pytest.raises(WorkerRetired):
        host.send("gemini", "session", "more work", False)


def test_a_worker_takes_any_acp_provider_and_refuses_others(db_path: Path) -> None:
    host = AcpHost(db_path)
    assert host.agent("grok") is host.agent("grok")
    assert host.sessions("grok") == []
    with pytest.raises(ValueError):
        host.agent("codex")


def test_a_starting_worker_fails_the_turns_its_predecessor_left(db_path: Path) -> None:
    conn = db.connect(db_path)
    try:
        for session_id, provider, state in [("g", "gemini", "working"), ("k", "grok", "working"), ("d", "grok", "done")]:
            conn.execute("INSERT INTO acp_sessions (session_id, provider, name, cwd, model, state, updated_at)"
                         " VALUES (?, ?, 'a session', '/tmp', 'default', ?, ?)", (session_id, provider, state, db.now_iso()))
    finally:
        conn.close()
    acp_worker.recover(db_path)
    conn = db.connect(db_path)
    try:
        rows = {row["session_id"]: (row["state"], row["detail"])
                for row in conn.execute("SELECT session_id, state, detail FROM acp_sessions")}
    finally:
        conn.close()
    assert rows["d"] == ("done", "")
    for each in ("g", "k"):
        state, detail = rows[each]
        assert state == "failed" and "worker" in detail and "check before continuing" in detail


def test_a_closing_worker_ends_its_agents(db_path: Path, tmp_path: Path, agents) -> None:
    host = AcpHost(db_path)
    session_id = host.start_for_message("gemini", new_message(db_path, tmp_path, "Say hello", "gemini"), tmp_path,
                                        "a session", "Say hello", "default", None, "standard")
    wait_until(lambda: host.lookup("gemini", session_id).state == "done")
    [connection] = host.agent("gemini")._connections.values()
    assert connection.alive()
    host.close()
    assert not connection.alive()
    assert host.agent("gemini")._connections == {}


def test_a_restart_waits_for_no_acp_session(db_path: Path) -> None:
    """The deploy's restart listing (SPEC SESSION-30) holds no Gemini or Grok session: their turns run in the worker."""
    class Busy:
        def sessions(self) -> list:
            raise AssertionError("the restart listing asked the ACP worker")

    listing = ProviderSessions(None, Agents(None, {"gemini": Busy()})).restart_listing()  # type: ignore[dict-item]
    assert listing.sessions == []


def test_calls_from_many_web_threads_share_one_worker(db_path: Path, agents, launched) -> None:
    processes, _ = launched
    clients = [AcpClient(db_path, provider) for provider in ("gemini", "grok")]
    results: list[Any] = []
    threads = [threading.Thread(target=lambda each=each: results.append(each.sessions())) for each in clients * 4]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    assert results == [[]] * 8
    assert len(processes) == 1
