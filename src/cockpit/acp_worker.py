"""Gemini and Grok's owner, independent of the web server's lifetime (SPEC SESSION-30), as codex_worker.py is Codex's.

The worker runs an AcpAgent for each ACP provider a call names, so their agent processes, live turns and open
permission requests are its own and a web restart, such as a deploy's, ends none of them. It is a separate worker from
Codex's, so neither one's trouble ends the other's turns. The web process reaches it with an AcpClient per provider,
one Unix socket connection per call; losing that connection never repeats a call. The launch, the connection and the
retirement are codex_worker's (WorkerKind): an idle worker on older Cockpit code than is installed refuses the next
start or message, exits, and the call starts a worker on that code; a busy one keeps taking work until it is idle.
"""

from __future__ import annotations

import logging
import sys
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from cockpit import codex_worker, config, db
from cockpit.acp_agent import WORKER_LABEL, AcpAgent
from cockpit.codex_agent import WorkerRetired
from cockpit.sessions import Session

log = logging.getLogger(__name__)

ACP = codex_worker.WorkerKind(
    "acp", WORKER_LABEL, "cockpit.acp_worker",
    methods=frozenset({"sessions", "lookup", "start_for_message", "send", "stop", "set_model", "log", "requests",
                       "answer"}),
    # The calls that give an agent a turn. Before each, an idle worker on older Cockpit code than is installed retires.
    new_work=frozenset({"start_for_message", "send"}),
    # Every call names its provider first, so a new session's folder is the third argument.
    paths={"start_for_message": 2},
)


class AcpHost:
    """What the worker serves: an AcpAgent per ACP provider, made on its first call; each call names its provider."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self._agents: dict[str, AcpAgent] = {}
        self._lock = threading.Lock()
        # Starts and messages the worker took and has not finished handing to an agent.
        self._taking = 0
        self.retired = False

    def agent(self, provider: str) -> AcpAgent:
        with self._lock:
            if provider not in self._agents:
                self._agents[provider] = AcpAgent(self.db_path, provider)  # refuses a provider that is not ACP's
            return self._agents[provider]

    def retire_if_idle(self, outdated: Callable[[], bool]) -> bool:
        """Whether this worker has stopped taking starts and messages. It stops once no agent has a turn, request,
        load or stop open, none is being handed work, and `outdated()` finds newer Cockpit code installed."""
        with self._lock:
            if not self.retired:
                idle = not self._taking and all(each.idle() for each in self._agents.values())
                self.retired = idle and outdated()
            return self.retired

    @contextmanager
    def _new_work(self) -> Iterator[None]:
        """Count a start or message from before it reaches its agent, so the worker retires before it or after its
        turn, never between. A retired worker refuses it before anything is sent."""
        with self._lock:
            if self.retired:
                raise WorkerRetired(f"This {WORKER_LABEL} runs older Cockpit code and takes no new work; nothing was"
                                    " sent")
            self._taking += 1
        try:
            yield
        finally:
            with self._lock:
                self._taking -= 1

    def sessions(self, provider: str) -> list[Session]:
        return self.agent(provider).sessions()

    def lookup(self, provider: str, session_id: str) -> Session | None:
        return self.agent(provider).lookup(session_id)

    def start_for_message(self, provider: str, message_id: int, cwd: Path, name: str, text: str, model: str,
                          effort: str | None, speed: str) -> str:
        with self._new_work():
            return self.agent(provider).start_for_message(message_id, cwd, name, text, model, effort, speed)

    def send(self, provider: str, session_id: str, text: str, restart: bool) -> None:
        with self._new_work():
            self.agent(provider).send(session_id, text, restart=restart)

    def stop(self, provider: str, session_id: str) -> None:
        self.agent(provider).stop(session_id)

    def set_model(self, provider: str, session_id: str, model: str, restart: bool) -> None:
        self.agent(provider).set_model(session_id, model, restart=restart)

    def log(self, provider: str, session_id: str) -> dict[str, Any]:
        return self.agent(provider).log(session_id)

    def requests(self, provider: str) -> list[dict[str, Any]]:
        return self.agent(provider).requests()

    def answer(self, provider: str, key: str, result: dict[str, Any]) -> None:
        self.agent(provider).answer(key, result)

    def close(self) -> None:
        with self._lock:
            agents = list(self._agents.values())
        for each in agents:
            each.close()


class AcpClient(codex_worker.Worker):
    """One ACP provider's sessions, with AcpAgent's web-facing methods, run in the worker."""

    kind = ACP

    def __init__(self, db_path: Path, provider: str) -> None:
        if provider not in config.ACP_PROVIDERS:
            raise ValueError(f"{provider} is not an ACP provider")
        super().__init__(db_path, ACP.name)
        self.provider = provider

    def _start_worker(self) -> None:
        codex_worker.launch(self.db_path, self.command, ACP)

    def owns(self, session_id: str) -> bool:
        """From the database, which the worker keeps, so routing a call needs no call to it."""
        conn = db.connect(self.db_path)
        try:
            return conn.execute("SELECT 1 FROM acp_sessions WHERE session_id = ? AND provider = ?",
                                (session_id, self.provider)).fetchone() is not None
        finally:
            conn.close()

    def sessions(self) -> list[Session]:
        return [Session(**row) for row in self._call("sessions", [self.provider])]

    def lookup(self, session_id: str) -> Session | None:
        row = self._call("lookup", [self.provider, session_id])
        return Session(**row) if row else None

    def start_for_message(self, message_id: int, cwd: Path, name: str, text: str, model: str, effort: str | None,
                          speed: str) -> str:
        return self._call("start_for_message", [self.provider, message_id, str(cwd), name, text, model, effort, speed])

    def send(self, session_id: str, text: str, restart: bool) -> None:
        self._call("send", [self.provider, session_id, text, restart])

    def stop(self, session_id: str) -> None:
        self._call("stop", [self.provider, session_id])

    def set_model(self, session_id: str, model: str, restart: bool) -> None:
        self._call("set_model", [self.provider, session_id, model, restart])

    def log(self, session_id: str) -> dict[str, Any]:
        return self._call("log", [self.provider, session_id])

    def requests(self) -> list[dict[str, Any]]:
        return self._call("requests", [self.provider])

    def answer(self, key: str, result: dict[str, Any]) -> None:
        self._call("answer", [self.provider, key, result])


def recover(db_path: Path) -> None:
    """At a worker's start, fail the turns the previous worker's agents were running, on every ACP provider."""
    for provider in config.ACP_PROVIDERS:
        AcpAgent(db_path, provider).mark_interrupted()


def serve(db_path: Path, installed: Path) -> None:
    codex_worker.serve_worker(db_path, ACP, installed, lambda: recover(db_path), lambda: AcpHost(db_path),
                              lambda host: host.close())


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    # As codex_worker's: the database, the command launch() passes (unused here) and the installed package.
    serve(Path(sys.argv[1]), Path(sys.argv[3]))


if __name__ == "__main__":
    main()
