"""Bootstrap a local install, manage the macOS LaunchAgent, and deploy to it or to the Linux systemd user service
`cockpit`. No Google account required. A named instance (SPEC SCOPE-7) has a LaunchAgent and a systemd unit of its
own, `cockpit.server.<name>` and `cockpit-<name>`."""

from __future__ import annotations

import argparse
import fcntl
import getpass
import io
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path
from typing import IO
from xml.parsers.expat import ExpatError

from cockpit import auth, cli, config, db, page_errors, parts, sessions

LABEL = "cockpit.server" + (f".{config.INSTANCE}" if config.INSTANCE else "")
# The setup's `attach`: a named instance's `cockpit attach` has to reach that instance.
ATTACH = (f"COCKPIT_INSTANCE={config.INSTANCE} " if config.INSTANCE else "") + "cockpit attach {session}"
# The Linux systemd user unit `cockpit deploy` restarts (TECH.md section 13).
SYSTEMD_UNIT = f"cockpit{config.SUFFIX}"


def codex_command() -> str:
    """Prefer a working CLI on PATH, then the CLI bundled with the desktop app."""
    candidates = [shutil.which("codex"),
                  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
                  "/Applications/Codex.app/Contents/Resources/codex"]
    for candidate in candidates:
        if candidate:
            try:
                result = subprocess.run([candidate, "--version"], capture_output=True, timeout=10, check=False)
                if result.returncode == 0:
                    return candidate
            except (OSError, subprocess.SubprocessError):
                pass
    return "codex"


def initialize(repo: Path, provider: str, name: str, timezone: str, port: int) -> Path:
    if config.SETUP_PATH.exists():
        raise ValueError(f"{config.SETUP_PATH} already exists; edit it to change your setup")
    repo = repo.resolve()
    if not (repo / "docs" / "SPEC.md").is_file():
        raise ValueError("--repo must name your Cockpit checkout (with docs/SPEC.md)")
    branch = subprocess.run(["git", "-C", str(repo), "branch", "--show-current"],
                            capture_output=True, text=True, check=True).stdout.strip()
    values = {
        "name": name, "email": f"{getpass.getuser()}@localhost", "auth_mode": "local",
        "origin": config.loopback_base(port), "providers": [provider], "default_provider": provider,
        "codex_command": codex_command(), "checkouts": str(repo.parent), "spec_repo": str(repo),
        "skills_repo": str(repo), "skills_folder": "src/cockpit/skills", "skills_branch": branch,
        "deploy_branch": branch, "attach": ATTACH, "timezone": timezone,
        **({"port": port} if port != config.DEFAULT_PORT else {}),
    }
    # Validate before writing a durable setup or any credentials.
    text = "".join(f"{key} = {json.dumps(value, ensure_ascii=False)}\n" for key, value in values.items())
    with tempfile.TemporaryDirectory() as folder:
        trial = Path(folder) / "setup.toml"
        trial.write_text(text)
        config.read_setup(trial, parts.setup_tables())
    config.CONFIG_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(config.SETUP_PATH, "x", opener=lambda path, flags: os.open(path, flags, 0o600)) as handle:
        handle.write(text)
    auth.read_or_create_secret(config.LOCAL_LOGIN_PATH)
    config.setup.cache_clear()
    return config.SETUP_PATH


def launch_agent(python: Path, log_dir: Path, path: str) -> bytes:
    return plistlib.dumps({
        "Label": LABEL, "ProgramArguments": [str(python), "-m", "cockpit.server"],
        "RunAtLoad": True, "KeepAlive": True, "ThrottleInterval": 10,
        "EnvironmentVariables": {"PATH": path, "PYTHONUNBUFFERED": "1",
                                 **({"COCKPIT_INSTANCE": config.INSTANCE} if config.INSTANCE else {})},
        "StandardOutPath": str(log_dir / "server.log"), "StandardErrorPath": str(log_dir / "server.log"),
    })


def service(action: str) -> str:
    if sys.platform != "darwin":
        raise ValueError("cockpit service manages macOS launchd; on Linux use cockpit-server or systemd")
    target = f"gui/{os.getuid()}"
    plist = _plist()

    def launchctl(*args: str, check: bool = True) -> subprocess.CompletedProcess:
        return subprocess.run(["launchctl", *args], capture_output=True, text=True, check=check)

    if action == "install":
        config.setup()  # Refuse an unconfigured service before writing anything.
        logs = config.DATA_DIR / "logs"
        logs.mkdir(parents=True, exist_ok=True, mode=0o700)
        plist.parent.mkdir(parents=True, exist_ok=True)
        plist.write_bytes(launch_agent(Path(sys.executable), logs, os.environ.get("PATH", "/usr/bin:/bin")))
        launchctl("bootout", f"{target}/{LABEL}", check=False)
        launchctl("bootstrap", target, str(plist))
        return f"Cockpit starts at login and is running at {config.setup().origin}. Run cockpit login. Logs: {logs / 'server.log'}"
    if action == "stop":
        launchctl("bootout", f"{target}/{LABEL}")
        return "Cockpit stopped."
    if action == "start":
        if launchctl("print", f"{target}/{LABEL}", check=False).returncode:
            launchctl("bootstrap", target, str(plist))
        launchctl("kickstart", "-k", f"{target}/{LABEL}")
        return "Cockpit started."
    return launchctl("print", f"{target}/{LABEL}").stdout


# Two idle observations span the server's Claude listing cache. The first request
# can start a refresh while returning the previous listing.
RESTART_POLL_SECONDS = sessions.CACHE_SECONDS + 1
# How long a deploy waits to restart an earlier server before it tells the sweeper; it keeps waiting after that.
RESTART_WAIT_SECONDS = 3600
RESTART_SCRIPT = ('if launchctl print "$1" >/dev/null 2>&1; then exec launchctl kickstart -k "$1";'
                  ' else exec launchctl bootstrap "$2" "$3"; fi')


def _plist() -> Path:
    return Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"


def _systemd_unit() -> Path:
    return Path.home() / ".config" / "systemd" / "user" / f"{SYSTEMD_UNIT}.service"


def _deploy_agent() -> tuple[Path, dict] | None:
    """Find the generated LaunchAgent, or one unambiguous older label serving this instance."""
    default = _plist()
    if default.is_file():
        return default, plistlib.loads(default.read_bytes())
    matches = []
    for path in default.parent.glob("*.plist"):
        try:
            data = plistlib.loads(path.read_bytes())
        except (ValueError, OSError, plistlib.InvalidFileException, ExpatError):
            continue
        if not isinstance(data, dict):
            continue
        args = data.get("ProgramArguments")
        environment = data.get("EnvironmentVariables", {})
        if (isinstance(data.get("Label"), str) and isinstance(args, list) and len(args) == 3
                and isinstance(args[0], str) and args[1:] == ["-m", "cockpit.server"]
                and isinstance(environment, dict) and environment.get("COCKPIT_INSTANCE", "") == config.INSTANCE):
            service = f"gui/{os.getuid()}/{data['Label']}"
            loaded = subprocess.run(["launchctl", "print", service], capture_output=True, timeout=10, check=False)
            if loaded.returncode == 0:
                matches.append((path, data))
    if len(matches) > 1:
        raise ValueError("Multiple LaunchAgents run this Cockpit instance. Configure one service before deploying.")
    return matches[0] if matches else None


def _restart_commands(agent: tuple[Path, dict] | None) -> tuple[list[str], list[str]] | None:
    if agent is not None:
        path, data = agent
        domain = f"gui/{os.getuid()}"
        service = f"{domain}/{data['Label']}"
        return ["launchctl", "print", service], ["/bin/sh", "-c", RESTART_SCRIPT, "sh", service, domain, str(path)]
    if sys.platform.startswith("linux") and _systemd_unit().is_file():
        return ["systemctl", "--user", "is-active", SYSTEMD_UNIT], ["systemctl", "--user", "restart", SYSTEMD_UNIT]
    return None


def _service_stopped(check: list[str]) -> bool:
    result = subprocess.run(check, capture_output=True, text=True, timeout=10, check=False)
    if check[0] == "launchctl":
        return result.returncode == 113 or (
            result.returncode == 0 and "\n\tstate = not running\n" in result.stdout
        )
    return result.stdout.strip() in {"inactive", "failed"}


def _restart_blockers(state: dict) -> int:
    """The sessions an earlier server's restart would cut off. A server whose state says its sessions outlive its
    restart has none (_wait_for_idle)."""
    # An earlier server returns its full state and only exposes listing failures in warnings.
    if state.get("listing_failed") or any(warning.startswith("Listing the ") for warning in state["warnings"]):
        raise ValueError("a Claude account listing failed")
    # The separate Codex worker survives a web restart. Sessions without a Claude job ID are terminal sessions,
    # independent of the web service. ACP sessions and Claude background jobs can depend on the service.
    return sum(
        bool(session["busy_with"]) or (session["provider"] == "claude" and session["alive"] and not session["job_state"])
        for session in state["sessions"]
        if session["provider"] != "codex" and (session["provider"] != "claude" or session["id"])
    )


def _wait_for_idle(check: list[str], *, after_install: bool = False) -> None:
    """Poll the running service until a restart cuts nothing off. Unreadable state never means idle.

    A server whose sessions all outlive its restart says so (`sessions_outlive_restart`): Codex, Gemini and Grok turns
    run in workers of their own, Claude's in Claude Code, every cockpit command sends again through the restart, and
    the server lets deliveries under way finish as it stops (SPEC SESSION-15). It restarts at once. An earlier server is
    waited for until its sessions are idle. The wait never gives up, so no deploy is dropped; past RESTART_WAIT_SECONDS
    it tells the sweeper once (_report_waiting)."""
    began = time.monotonic()
    previous = ""
    idle = reported = False
    while True:
        try:
            try:
                # Not sent again while refused: a stopped service is checked for below.
                state = cli.call("GET", "/api/state?background=1&fresh_sessions=1", None, "deploy", 0)
                if state.get("sessions_outlive_restart"):
                    return
                active = _restart_blockers(state)
            except cli.CockpitUnreachable:
                if _service_stopped(check):
                    return
                raise
            if active == 0 and (idle or (after_install and "listing_failed" in state)):
                return
            idle = active == 0
            note = (f"Waiting for {active} active session(s) before restarting."
                    if active else "Sessions look idle. Checking again before restarting.")
        except (cli.CockpitError, KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError) as exc:
            idle = False
            note = f"Waiting for Cockpit to report session state before restarting ({type(exc).__name__})."
        after_install = False
        if note != previous:
            print(note, flush=True)
            previous = note
        if not reported and time.monotonic() - began >= RESTART_WAIT_SECONDS:
            reported = True
            try:
                _report_waiting(note)
            except Exception as exc:  # noqa: BLE001 - the deploy keeps waiting whatever the report meets
                print(f"Could not tell the sweeper the deploy is waiting: {exc}", flush=True)
        time.sleep(RESTART_POLL_SECONDS)


def _report_waiting(note: str) -> None:
    """Tell the sweeper a deploy has waited RESTART_WAIT_SECONDS to restart Cockpit, as an error of the server's in the
    page errors (SPEC TRACK-12), so the deploy is not left waiting unseen."""
    conn = db.connect(config.DB_PATH)
    try:
        page_errors.record(conn, "server", "deploy",
                           f"A deploy has waited {RESTART_WAIT_SECONDS // 60} minutes to restart Cockpit and keeps"
                           f" waiting: {note} Its build installs and Cockpit restarts once nothing is cut off; see"
                           " logs/deploy.log.", "", 1, db.now_iso(), False)
    finally:
        conn.close()


def _deploy_wait_lock(data_dir: Path) -> Path:
    """The lock a deploy holds from its start until the detached restart ends, so two deploys do not overlap."""
    return config.deploy_lock(data_dir).with_name("deploy-wait.lock")


def _install(install: list[str], what: str) -> None:
    """Replace the installed package under the shared deploy lock, so a worker snapshot never sees half an install."""
    with open(config.deploy_lock(config.DATA_DIR), "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        _run(install, what)


def restart_when_idle(check: list[str], command: list[str], install: list[str], folder: str) -> None:
    """Finish the staged deploy once a restart cuts nothing off (_wait_for_idle)."""
    try:
        _wait_for_idle(check)
        print("Installing the staged Cockpit build.", flush=True)
        _install(install, "installing the staged Cockpit build")
        # A session may have begun work during installation.
        _wait_for_idle(check, after_install=True)
    finally:
        shutil.rmtree(folder, ignore_errors=True)
    print("Restarting Cockpit.", flush=True)
    subprocess.run(command, check=True)


def _run(args: list[str], what: str) -> bytes:
    result = subprocess.run(args, capture_output=True, check=False)
    if result.returncode:
        detail = (result.stderr or result.stdout).decode(errors="replace").strip()[-2000:]
        raise ValueError(f"{what} failed: {detail or f'exit code {result.returncode}'}")
    return result.stdout


def _detach(args: list[str], lock: IO) -> None:
    """Start `args` in a new session so it outlives the deploy command.
    It holds the deploy wait lock until it ends, so another deploy cannot replace the staged build while it waits."""
    logs = config.DATA_DIR / "logs"
    logs.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (logs / "deploy.log").open("a") as output:
        subprocess.Popen(args, start_new_session=True, pass_fds=(lock.fileno(),),
                         stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT)


def _uv() -> str:
    found = shutil.which("uv") or next(
        (str(path) for path in (Path.home() / ".local/bin/uv", Path("/opt/homebrew/bin/uv")) if path.is_file()), None)
    if found is None:
        raise ValueError("cockpit deploy needs uv on PATH")
    return found


def deploy() -> str:
    """Bring deploy_branch up to origin's, install its last commit into the service's venv, push the branch, and
    restart the service. Managed services finish installation and restart in a detached process after sessions go idle.
    Only one deploy runs at a time.

    The fast-forward lets a session in a worktree of its own deploy what it merged on origin: Claude Code refuses
    such a session any git command in the deploy checkout. It runs only while the checkout is on the
    deploy branch with no uncommitted changes to tracked files (CODE-8). A branch that split from origin's is
    refused, and so is a push origin rejects (the branch is behind or split from origin's), both before the service's
    venv changes. A caught-up branch whose origin only moved on past it during the install still deploys.
    Only committed code is installed (git archive), so a checkout mid-edit never reaches the page. The commit is
    installed into a scratch venv and imported there first; if that fails the running Cockpit is left alone.
    The restart changes the page's build version, so open pages offer Reload (SPEC UI-13).
    """
    with open(_deploy_wait_lock(config.DATA_DIR), "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ValueError("A Cockpit deploy is already in progress. Check logs/deploy.log.") from exc
        return _deploy(lock)


def _catch_up(git: list[str], repo: Path, branch: str) -> None:
    """Fast-forward the checked-out deploy branch to origin's; a branch origin lacks is left for the push to add."""
    refused = f"bringing {branch} up to origin/{branch} (nothing was deployed)"
    dirty = _run([*git, "status", "--porcelain", "--untracked-files=no"], "reading the checkout's state").decode()
    if dirty.strip():
        files = ", ".join(line[3:] for line in dirty.splitlines())
        raise ValueError(f"{refused} failed: {repo} has uncommitted changes ({files}). That checkout holds only {branch}:"
                         f" move the work into a worktree of its own, commit it and merge it to {branch}")
    listed = subprocess.run([*git, "ls-remote", "--exit-code", "--heads", "origin", f"refs/heads/{branch}"],
                            capture_output=True, check=False)
    if listed.returncode == 2:
        return
    if listed.returncode:
        raise ValueError(f"{refused} failed: {(listed.stderr or listed.stdout).decode(errors='replace').strip()[-500:]}")
    _run([*git, "fetch", "-q", "origin", f"+refs/heads/{branch}:refs/remotes/origin/{branch}"], refused)
    _run([*git, "merge", "-q", "--ff-only", "--no-autostash", "--no-overwrite-ignore", f"refs/remotes/origin/{branch}"],
         refused)


def _origin_moved_past(git: list[str], branch: str, commit: str) -> bool:
    """Whether origin's branch, fetched again, holds `commit` with later commits on top."""
    _run([*git, "fetch", "-q", "origin", f"+refs/heads/{branch}:refs/remotes/origin/{branch}"],
         f"fetching origin/{branch} (nothing was deployed)")
    return subprocess.run([*git, "merge-base", "--is-ancestor", commit, f"refs/remotes/origin/{branch}"],
                          capture_output=True, check=False).returncode == 0


def _deploy(lock: IO) -> str:
    setup = config.setup()
    branch, repo = setup.deploy_branch, setup.spec_repo
    if not branch:
        raise ValueError(f"set deploy_branch in {config.SETUP_PATH} to the branch of {repo} that Cockpit runs")
    git = ["git", "-C", str(repo)]
    has_origin = subprocess.run([*git, "remote", "get-url", "origin"], capture_output=True, check=False).returncode == 0
    current = _run([*git, "branch", "--show-current"], "reading the checkout's branch").decode().strip()
    notes = []
    if current != branch:
        notes.append(f"{repo} is on {current or 'a detached HEAD'}, not {branch}; deployed {branch} as committed,"
                     " without bringing it up to origin's.")
    elif has_origin:
        _catch_up(git, repo, branch)
    commit = _run([*git, "rev-parse", "--verify", f"{branch}^{{commit}}"], f"finding {branch}").decode().strip()
    agent = _deploy_agent() if sys.platform == "darwin" else None
    python = Path(agent[1]["ProgramArguments"][0]) if agent else Path(sys.executable)
    uv = _uv()
    restart_commands = _restart_commands(agent)
    folder = Path(tempfile.mkdtemp(prefix="cockpit-deploy-"))
    detached = False
    try:
        source, scratch = folder / "src", folder / "venv"
        source.mkdir()
        archive = _run([*git, "archive", "--format=tar", commit], "git archive")
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            tar.extractall(source, filter="data")
        _run([uv, "venv", "-q", "--python", str(python), str(scratch)], "creating a scratch venv")
        _run([uv, "pip", "install", "-q", "--python", str(scratch / "bin" / "python"), str(source)],
             f"installing {branch} into a scratch venv")
        try:
            _run([str(scratch / "bin" / "python"), "-c", "import cockpit.server, cockpit.cli"], "importing it")
        except ValueError as exc:
            raise ValueError(f"{branch} at {commit[:12]} does not start, so nothing was deployed. {exc}") from exc
        if has_origin:
            # Before the live install: a push origin rejects means the branch split from origin's meanwhile, unless
            # origin only moved on past the commit (other sessions' spec edits land during a slow install).
            try:
                _run([*git, "push", "-q", "origin", f"{commit}:refs/heads/{branch}"],
                     f"pushing {branch} at {commit[:12]} to origin (nothing was deployed)")
            except ValueError:
                if current != branch or not _origin_moved_past(git, branch, commit):
                    raise
                notes.append(f"origin's {branch} moved past {commit[:12]} during the install; deploy again to run it.")
        install = [uv, "pip", "install", "-q", "--reinstall-package", "cockpit", "--python", str(python), str(source)]
        if restart_commands:
            check, command = restart_commands
            # The deploy controller belongs to the invoking CLI, including when the target commit is older.
            controller = folder / "deploy_controller.py"
            shutil.copyfile(__file__, controller)
            _detach([str(scratch / "bin" / "python"), "-I", "-c",
                     "import json, runpy, sys; runpy.run_path(sys.argv[1])['restart_when_idle'](*json.loads(sys.argv[2]))",
                     str(controller), json.dumps([check, command, install, str(folder)])], lock)
            detached = True
            restart = ("Cockpit will install and restart once a restart cuts no session off, at once when the running"
                       " Cockpit says its sessions outlive it. Open pages then offer Reload.")
            return " ".join([f"Prepared {branch} at {commit[:12]}.", restart, *notes])
        _install(install, f"installing {branch} into {python.parent.parent}")
        return " ".join([f"Deployed {branch} at {commit[:12]}.", "Restart cockpit-server after active sessions go idle.", *notes])
    finally:
        if not detached:
            shutil.rmtree(folder, ignore_errors=True)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="cockpit " + argv[0])
    if argv[0] == "setup":
        parser.add_argument("--local", action="store_true", required=True)
        parser.add_argument("--repo", type=Path, default=Path.cwd())
        parser.add_argument("--provider", choices=("claude", "codex"), default="codex")
        parser.add_argument("--name", default=getpass.getuser())
        parser.add_argument("--timezone", default="UTC")
        parser.add_argument("--port", type=int, default=config.DEFAULT_PORT,
                            help="loopback port; a second instance (COCKPIT_INSTANCE) needs one of its own")
    elif argv[0] == "service":
        parser.add_argument("action", choices=("install", "start", "stop", "status"))
    elif argv[0] == "deploy":
        parser.description = ("Fast-forward deploy_branch (setup.toml) to origin's, install its last commit into the"
                              " service's venv, push the branch, and restart the service when sessions go idle; open pages then offer"
                              " Reload. Uncommitted changes are not deployed, and a branch that split from origin's or"
                              " a commit that does not import is refused.")
    args = parser.parse_args(argv[1:])
    try:
        if argv[0] == "setup":
            print(f"Created {initialize(args.repo, args.provider, args.name, args.timezone, args.port)}. "
                  "Run cockpit-server, or cockpit service install on macOS.")
        elif argv[0] == "service":
            print(service(args.action))
        elif argv[0] == "deploy":
            print(deploy())
        else:
            setup = config.setup()
            if setup.auth_mode != "local":
                webbrowser.open(setup.origin)
            else:
                token = auth.read_or_create_secret(config.LOCAL_LOGIN_PATH)
                request = urllib.request.Request(
                    config.loopback_base(setup.port) + auth.LOCAL_SIGN_IN_PATH + "/code", method="POST",
                    headers={"Authorization": f"Bearer {token}", "Origin": setup.origin,
                             "Host": setup.origin.removeprefix("http://")},
                )
                deadline = time.monotonic() + 15
                while True:
                    try:
                        with cli.LOCAL_OPENER.open(request, timeout=10) as response:
                            code = json.load(response)["code"]
                        break
                    except urllib.error.HTTPError as exc:
                        raise ValueError(f"Cockpit refused local sign-in (HTTP {exc.code}); run cockpit login again") from exc
                    except OSError as exc:
                        reason = exc.reason if isinstance(exc, urllib.error.URLError) else exc
                        if isinstance(reason, ConnectionRefusedError) and time.monotonic() < deadline:
                            time.sleep(0.5)
                            continue
                        raise ValueError("Cockpit is not running; start cockpit-server and run cockpit login again") from exc
                address = setup.origin + auth.LOCAL_SIGN_IN_PATH + "#" + code
                if not webbrowser.open(address):
                    print(f"Open this one-time address within two minutes:\n{address}")
                    return 0
            print("Opened Cockpit in your browser.")
    except (ValueError, OSError, subprocess.SubprocessError, config.SetupError) as exc:
        print(f"cockpit: {exc}", file=sys.stderr)
        return 1
    return 0
