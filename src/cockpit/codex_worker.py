"""Local Codex owner, independent of the web server's lifetime.

Only this process owns app-server and its live request IDs. The web process uses
one Unix socket connection per call; losing that connection never repeats a call.

The launch, the client's connection and the server here serve any kind of worker (WorkerKind): acp_worker.py runs
Gemini and Grok in a worker of its own the same way.
"""

from __future__ import annotations

import dataclasses
import fcntl
import hashlib
import json
import logging
import os
import plistlib
import resource
import shutil
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from cockpit import config, db, server_logs
from cockpit.codex_agent import CodexAgent, CodexError, CodexThreadGone, WorkerRetired, mark_interrupted
from cockpit.sessions import Session

log = logging.getLogger(__name__)
METHODS = {"sessions", "lookup", "start", "start_for_message", "send", "stop", "archive", "requests", "answer", "log"}
# The calls that give Codex new work. Before each, an idle worker on older Cockpit code than is installed retires.
NEW_WORK = {"start", "start_for_message", "send", "archive"}
MAX_REQUEST = 4 * 1024 * 1024


@dataclass(frozen=True)
class WorkerKind:
    """What sets one kind of worker apart. `name` names its socket, locks, code copies, service and log; `label` is
    what its errors call it; `module` is what it runs. `methods` are the calls it takes, `new_work` those before which
    an idle worker on older code retires, and `paths` the position of the argument that is a folder, per call."""

    name: str
    label: str
    module: str
    methods: frozenset[str]
    new_work: frozenset[str]
    paths: Mapping[str, int] = field(default_factory=dict)


CODEX = WorkerKind("codex", "Codex worker", "cockpit.codex_worker", frozenset(METHODS), frozenset(NEW_WORK),
                   {"start": 0, "start_for_message": 1})
# How long a caller waits for room in the worker's full listen queue before the call fails.
CONNECT_WAIT = 5
# How often a caller tries again to start the worker after a start failed.
LAUNCH_RETRY = 1
# A predecessor can take two 60 s drains plus up to 15 s to close Codex.
LOCK_WAIT = 150
START_WAIT = 15
# A retiring worker exits once it has had no call open for this long, so calls already queued on its socket get answers.
RETIRE_QUIET = 0.5
# A worker leaves code copies younger than this, which a worker starting at the same time may still be using.
COPY_MIN_AGE = 3600
# The open files the worker and its app-server may hold. app-server keeps a lock file open for each thread it has
# loaded, besides its database, pipes and connections, and launchd's default of 256 ran out after a few days of use.
OPEN_FILES = 10240


def socket_path(db_path: Path, kind: WorkerKind = CODEX) -> Path:
    return db_path.parent / f"{kind.name}.sock"


def code_stamp(package: Path) -> list[tuple[str, int, int]]:
    """Each file of a Cockpit package by path, size and change time. A deploy's install changes it, and a worker's
    copy keeps the times of the package it was copied from."""
    return sorted((str(path.relative_to(package)), stat.st_size, stat.st_mtime_ns)
                  for path in package.rglob("*") if "__pycache__" not in path.parts and path.is_file()
                  for stat in [path.stat()])


def launch(db_path: Path, command: str, kind: WorkerKind = CODEX) -> None:
    """Use a separate systemd service on Linux, and a separate launchd job on macOS.

    systemd-run's service mode gives the worker its own cgroup. setsid alone
    leaves children in cockpit.service, where its restart would kill them.
    """
    # Deploy replaces the installed package in place. Keep lazy imports on the
    # worker's original code, while children retain the normal CLI environment.
    releases = db_path.parent / f"{kind.name}-worker-code"
    releases.mkdir(mode=0o700, parents=True, exist_ok=True)
    release = Path(tempfile.mkdtemp(dir=releases))
    shutil.copytree(Path(__file__).parent, release / "cockpit", ignore=shutil.ignore_patterns("__pycache__"))
    bootstrap = ("import runpy,sys; sys.path.insert(0,sys.argv.pop(1)); "
                 f"runpy.run_module('{kind.module}',run_name='__main__')")
    # The installed package, which the worker compares with its copy to notice a deploy.
    args = [sys.executable, "-c", bootstrap, str(release), str(db_path), command, str(Path(__file__).parent)]
    if sys.platform == "linux":
        database_id = hashlib.sha256(str(db_path.resolve()).encode()).hexdigest()[:12]
        unit = f"cockpit-{kind.name}-{database_id}-{release.name}"
        # Pass the caller's environment by name, keeping values out of argv. In
        # particular CODEX_HOME and proxy settings keep the CLI's model routing.
        env = [f"--setenv={key}" for key in os.environ
               if key not in {"NOTIFY_SOCKET", "INVOCATION_ID", "JOURNAL_STREAM", "SYSTEMD_EXEC_PID"}]
        args = ["systemd-run", "--user", "--collect", "--quiet", f"--unit={unit}",
                "--property=Type=exec", "--expand-environment=no", *env, "--", *args]
        result = subprocess.run(args, capture_output=True, text=True, timeout=15, check=False)
        if result.returncode:
            # The service manager refused the start, so no worker uses this copy.
            shutil.rmtree(release)
            raise CodexError(f"Cannot start independent {kind.label}: {result.stderr.strip()}")
    elif sys.platform == "darwin":
        logs = db_path.parent / "logs"
        logs.mkdir(mode=0o700, exist_ok=True)
        # A separate launchd job survives kickstart/bootout of the web job.
        # A fresh label also lets a stopped worker be replaced without unloading
        # any other job. Each launch's plist stays beside its package snapshot.
        label = f"cockpit.{kind.name}." + release.name
        plist = release / "worker.plist"
        with open(plist, "xb", opener=lambda path, flags: os.open(path, flags, 0o600)) as handle:
            plistlib.dump({"Label": label, "ProgramArguments": args, "RunAtLoad": True,
                          "EnvironmentVariables": dict(os.environ),
                          "StandardOutPath": str(logs / f"{kind.name}-worker.log"),
                          "StandardErrorPath": str(logs / f"{kind.name}-worker.log")}, handle)
        result = subprocess.run(["launchctl", "bootstrap", f"gui/{os.getuid()}", str(plist)],
                                capture_output=True, text=True, timeout=15, check=False)
        if result.returncode:
            # The service manager refused the start, so no worker uses this copy.
            shutil.rmtree(release)
            raise CodexError(f"Cannot start independent {kind.label}: {result.stderr.strip()}")
    else:
        raise CodexError(f"Independent {kind.label} is unsupported on {sys.platform}")


class Worker:
    """A connection to a worker of `kind`, started when none runs. Each call is one connection, never sent twice."""

    kind: WorkerKind = CODEX

    def __init__(self, db_path: Path, command: str) -> None:
        self.db_path, self.command = db_path, command
        self._launch_lock = threading.Lock()

    def _connect(self) -> socket.socket:
        """A connection to the running worker. With a timeout set, Python's connect on a Unix socket raises
        BlockingIOError at once when the worker's listen queue is full instead of waiting for room, so a worker
        slow to accept, as under heavy host load, gets CONNECT_WAIT seconds to make room before this raises."""
        deadline = time.monotonic() + CONNECT_WAIT
        while True:
            connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            connection.settimeout(150)
            try:
                connection.connect(str(socket_path(self.db_path, self.kind)))
                return connection
            except BlockingIOError:
                connection.close()
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.05)
            except BaseException:
                connection.close()
                raise

    def _ready(self) -> socket.socket:
        try:
            return self._connect()
        except (FileNotFoundError, ConnectionRefusedError):
            pass
        with self._launch_lock, (self.db_path.parent / f"{self.kind.name}-launch.lock").open("a") as launch_lock:
            fcntl.flock(launch_lock, fcntl.LOCK_EX)
            connection = self._wait_for_predecessor()
            if connection is not None:
                return connection
            error = self._launch()
            deadline = time.monotonic() + START_WAIT
            retry_at = time.monotonic() + LAUNCH_RETRY
            while time.monotonic() < deadline:
                try:
                    return self._connect()
                except (FileNotFoundError, ConnectionRefusedError):
                    time.sleep(0.05)
                if error is not None and time.monotonic() >= retry_at:
                    error, retry_at = self._launch(), time.monotonic() + LAUNCH_RETRY
            raise CodexError(f"{self.kind.label} did not become ready: {error or 'check the worker log'}")

    def _wait_for_predecessor(self) -> socket.socket | None:
        """Reuse a socket that comes up, or wait until its previous owner lets go before launching."""
        deadline = time.monotonic() + LOCK_WAIT
        with (self.db_path.parent / f"{self.kind.name}-worker.lock").open("a") as lock:
            while True:
                try:
                    return self._connect()
                except (FileNotFoundError, ConnectionRefusedError):
                    pass
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    return None
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise CodexError(f"The previous {self.kind.label} did not release its connection in time")
                    time.sleep(0.05)

    def _launch(self) -> Exception | None:
        """The error that kept the worker from starting, or None when it started."""
        try:
            # Deploy holds this same lock while replacing package files.
            # Take a consistent snapshot, including when startup races a deploy.
            with config.deploy_lock(self.db_path.parent).open("a") as deploy_lock:
                fcntl.flock(deploy_lock, fcntl.LOCK_EX)
                self._start_worker()
        except (OSError, subprocess.SubprocessError, CodexError) as exc:
            return exc
        return None

    def _start_worker(self) -> None:
        launch(self.db_path, self.command)

    def _call(self, method: str, args: list):
        result = self._call_once(method, args)
        if result.get("retired"):
            # The worker found newer Cockpit code installed and exited without doing anything; this starts one on it.
            result = self._call_once(method, args)
        if "error" in result:
            raise CodexError(result["error"], session_id=result.get("session_id"))
        return result["result"]

    def _call_once(self, method: str, args: list) -> dict:
        try:
            connection = self._ready()
        except (OSError, CodexError) as exc:
            raise CodexError(f"{self.kind.label} unavailable; no request was sent: {exc}") from exc
        with connection:
            try:
                connection.sendall((json.dumps({"method": method, "args": args}) + "\n").encode())
                with connection.makefile("rb") as response:
                    line = response.readline()
                if not line:
                    raise EOFError("worker closed the connection")
                result = json.loads(line)
            except (OSError, EOFError, ValueError) as exc:
                raise CodexError(f"Delivery uncertain: connection to {self.kind.label} broke; check the session before"
                                 " retrying") from exc
        return result


class WorkerClient(Worker):
    """CodexAgent's web-facing methods, with no ownership of its subprocess."""

    def owns(self, session_id: str) -> bool:
        conn = db.connect(self.db_path)
        try:
            return conn.execute("SELECT 1 FROM codex_threads WHERE session_id = ?", (session_id,)).fetchone() is not None
        finally:
            conn.close()

    def sessions(self) -> list[Session]:
        return [Session(**row) for row in self._call("sessions", [])]

    def lookup(self, session_id: str) -> Session | None:
        row = self._call("lookup", [session_id])
        return Session(**row) if row else None

    def start(self, cwd: Path, name: str, text: str, model: str, effort: str, speed: str) -> str:
        return self._call("start", [str(cwd), name, text, model, effort, speed])

    def start_for_message(self, message_id: int, cwd: Path, name: str, text: str, model: str, effort: str, speed: str) -> str:
        return self._call("start_for_message", [message_id, str(cwd), name, text, model, effort, speed])

    def send(self, session_id: str, text: str, restart: bool = False) -> None:
        self._call("send", [session_id, text, restart])

    def stop(self, session_id: str) -> None:
        self._call("stop", [session_id])

    def archive(self, session_id: str) -> bool:
        return self._call("archive", [session_id])

    def requests(self) -> list[dict]:
        return self._call("requests", [])

    def answer(self, key: str, result: dict) -> None:
        self._call("answer", [key, result])

    def log(self, session_id: str) -> dict:
        return self._call("log", [session_id])


class WorkerServer(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    # socketserver's default queue of 5 fills when several pages call at once while the host is busy; the kernel
    # caps this at net.core.somaxconn.
    request_queue_size = 128

    def __init__(self, path: Path, agent: Any, installed: Path, kind: WorkerKind = CODEX) -> None:
        """`agent` serves the calls: CodexAgent, or what another kind of worker runs, with its retire_if_idle."""
        self.path, self.agent, self.installed, self.kind = path, agent, installed, kind
        self.own_stamp = code_stamp(Path(__file__).parent)
        self._open_calls = 0
        self._calls_changed = threading.Condition()
        self._retiring = False
        super().__init__(str(path), Handler)
        os.chmod(path, 0o600)

    def outdated(self) -> bool:
        try:
            return code_stamp(self.installed) != self.own_stamp
        except OSError:
            # A deploy is replacing the files; the next worker copies them under the deploy lock.
            log.warning("Could not read the installed Cockpit code; taking it as newer", exc_info=True)
            return True

    def process_request(self, request, client_address) -> None:
        with self._calls_changed:
            self._open_calls += 1
            self._calls_changed.notify_all()
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            with self._calls_changed:
                self._open_calls -= 1
                self._calls_changed.notify_all()

    def wait_for_open_calls(self, quiet: float, timeout: float) -> None:
        """Return once no call has been open for `quiet` seconds, or after `timeout`."""
        deadline = time.monotonic() + timeout
        with self._calls_changed:
            while (left := deadline - time.monotonic()) > 0:
                if self._open_calls:
                    self._calls_changed.wait(left)
                # No call opened or closed during the quiet wait, so none is open.
                elif not self._calls_changed.wait(min(quiet, left)):
                    return
        log.error("%s exits with %d calls still open", self.kind.label, self._open_calls)

    def retire(self) -> None:
        """Take no more calls and exit. Removing the socket first sends every later call to a new worker; calls
        already queued on this one get their answers before it stops."""
        with self._calls_changed:
            if self._retiring:
                return
            self._retiring = True
        log.info("%s is idle and newer Cockpit code is installed; it exits for one on that code", self.kind.label)
        self.path.unlink(missing_ok=True)

        def stop() -> None:
            self.wait_for_open_calls(RETIRE_QUIET, timeout=60)
            self.shutdown()
        threading.Thread(target=stop, daemon=True).start()


class Handler(socketserver.StreamRequestHandler):
    def handle(self) -> None:
        # A partial web request cannot hold a worker thread indefinitely.
        self.connection.settimeout(150)
        try:
            line = self.rfile.readline(MAX_REQUEST + 1)
            if not line.endswith(b"\n") or len(line) > MAX_REQUEST:
                raise ValueError("invalid or oversized worker request")
            request = json.loads(line)
            method, args = request["method"], request["args"]
            assert isinstance(self.server, WorkerServer)
            kind = self.server.kind
            if method not in kind.methods:
                raise ValueError("unknown worker method")
            if method in kind.paths:
                args[kind.paths[method]] = Path(args[kind.paths[method]])
            if method in kind.new_work:
                self.server.agent.retire_if_idle(self.server.outdated)
            result = getattr(self.server.agent, method)(*args)
            if isinstance(result, Session):
                result = dataclasses.asdict(result)
            elif method == "sessions":
                result = [dataclasses.asdict(row) for row in result]
            response = {"result": result}
        except WorkerRetired as exc:
            response = {"error": str(exc), "retired": True}
            self.server.retire()
        except CodexThreadGone as exc:
            # Delivery records the failed message and alerts the sweeper.
            response = {"error": str(exc), "session_id": exc.session_id}
        except Exception as exc:
            log.exception("%s request failed", self.server.kind.label)
            response = {"error": str(exc), "session_id": getattr(exc, "session_id", None)}
        try:
            self.wfile.write((json.dumps(response) + "\n").encode())
        except OSError:
            # Execution and event handling continue when a web deploy drops the
            # caller. There is deliberately no retry or cancellation here.
            log.warning("%s caller disconnected after request execution; delivery may be uncertain",
                        self.server.kind.label)


def serve(db_path: Path, command: str, installed: Path) -> None:
    def recover() -> None:
        # After log capture starts, so a refused increase reaches the warning history.
        raise_open_files()
        conn = db.connect(db_path)
        try:
            stopped = mark_interrupted(conn)
        finally:
            conn.close()
        if stopped:
            log.error("%d Codex turns lost their worker; check before continuing", stopped)

    serve_worker(db_path, CODEX, installed, recover, lambda: CodexAgent(db_path, command),
                 lambda agent: agent.rpc.close())


def serve_worker(db_path: Path, kind: WorkerKind, installed: Path, recover: Callable[[], None],
                 make_agent: Callable[[], Any], close: Callable[[Any], None]) -> None:
    """Run a worker of `kind` until it retires or stops: only one at a time, once `recover` dealt with what the last
    one left; `make_agent` makes what serves its calls, and `close` ends that when the worker stops."""
    db_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (db_path.parent / f"{kind.name}-worker.lock").open("a") as lock:
        # A retiring worker holds the lock until it has exited; any other running worker keeps it.
        deadline = time.monotonic() + LOCK_WAIT
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    return
                time.sleep(0.05)
        _remove_other_copies(db_path, kind)
        conn = db.connect(db_path)
        try:
            db.migrate(conn)
            _, capture, _ = server_logs.install(db_path, db.now_iso())
        finally:
            conn.close()
        recover()
        path = socket_path(db_path, kind)
        path.unlink(missing_ok=True)
        agent = make_agent()
        retired = False
        try:
            with WorkerServer(path, agent, installed, kind) as server:
                server.serve_forever(poll_interval=0.1)
                if server._retiring:
                    # Calls accepted in the last poll still get their answers before the agent closes.
                    server.wait_for_open_calls(0, timeout=60)
                    retired = True
        finally:
            close(agent)
            if not retired:
                # A retired worker removed its socket already; the path may now be its successor's.
                path.unlink(missing_ok=True)
            capture.stop()


def _remove_other_copies(db_path: Path, kind: WorkerKind = CODEX) -> None:
    """With the worker lock held no other worker runs, so the code copies beside this worker's are unused once
    they are old enough not to belong to a worker still starting."""
    own = Path(__file__).resolve().parents[1]
    releases = (db_path.parent / f"{kind.name}-worker-code").resolve()
    if own.parent != releases:
        return
    for other in releases.iterdir():
        if other != own:
            try:
                if time.time() - other.stat().st_mtime > COPY_MIN_AGE:
                    shutil.rmtree(other)
            except OSError:
                log.exception("Could not remove the unused %s code copy %s", kind.label, other)


def raise_open_files() -> None:
    """Raise the soft limit on open files to OPEN_FILES, within the hard limit, before app-server starts and inherits
    it. A soft limit already higher stays; a refusal leaves the limit as it was and says so in the worker's log."""
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    want = OPEN_FILES if hard == resource.RLIM_INFINITY else min(OPEN_FILES, hard)
    if soft != resource.RLIM_INFINITY and soft < want:
        try:
            resource.setrlimit(resource.RLIMIT_NOFILE, (want, hard))
        except (ValueError, OSError) as error:
            log.warning("Could not raise the open-file limit from %d to %d: %s", soft, want, error)


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    serve(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]))


if __name__ == "__main__":
    main()
