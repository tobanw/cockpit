"""Bootstrap a local install and manage the macOS LaunchAgent. No Google account required."""

from __future__ import annotations

import argparse
import getpass
import json
import os
import plistlib
import shutil
import subprocess
import sys
import webbrowser
from pathlib import Path

from cockpit import auth, config

LABEL = "com.keeper.cockpit"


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


def initialize(repo: Path, provider: str, name: str, timezone: str) -> Path:
    if config.SETUP_PATH.exists():
        raise ValueError(f"{config.SETUP_PATH} already exists; edit it to change your setup")
    repo = repo.resolve()
    if not (repo / "docs" / "SPEC.md").is_file():
        raise ValueError("--repo must name your Cockpit checkout (with docs/SPEC.md)")
    branch = subprocess.run(["git", "-C", str(repo), "branch", "--show-current"],
                            capture_output=True, text=True, check=True).stdout.strip()
    values = {
        "name": name, "email": f"{getpass.getuser()}@localhost", "auth_mode": "local",
        "origin": config.API_BASE, "providers": [provider], "default_provider": provider,
        "codex_command": codex_command(), "checkouts": str(repo.parent), "spec_repo": str(repo),
        "skills_repo": str(repo), "skills_folder": "src/cockpit/skills", "skills_branch": branch,
        "gcloud": "", "attach": "cockpit attach {session}", "timezone": timezone, "team": [],
    }
    # Validate before writing a durable setup or any credentials.
    import tempfile

    text = "".join(f"{key} = {json.dumps(value)}\n" for key, value in values.items())
    with tempfile.TemporaryDirectory() as folder:
        trial = Path(folder) / "setup.toml"
        trial.write_text(text)
        config.read_setup(trial)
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
        "EnvironmentVariables": {"PATH": path, "PYTHONUNBUFFERED": "1"},
        "StandardOutPath": str(log_dir / "server.log"), "StandardErrorPath": str(log_dir / "server.log"),
    })


def service(action: str) -> str:
    if sys.platform != "darwin":
        raise ValueError("cockpit service manages macOS launchd; on Linux use cockpit-server or systemd")
    target = f"gui/{os.getuid()}"
    plist = Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"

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


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="cockpit " + argv[0])
    if argv[0] == "setup":
        parser.add_argument("--local", action="store_true", required=True)
        parser.add_argument("--repo", type=Path, default=Path.cwd())
        parser.add_argument("--provider", choices=("claude", "codex"), default="codex")
        parser.add_argument("--name", default=getpass.getuser())
        parser.add_argument("--timezone", default="UTC")
    elif argv[0] == "service":
        parser.add_argument("action", choices=("install", "start", "stop", "status"))
    args = parser.parse_args(argv[1:])
    try:
        if argv[0] == "setup":
            print(f"Created {initialize(args.repo, args.provider, args.name, args.timezone)}. "
                  "Run cockpit-server, or cockpit service install on macOS.")
        elif argv[0] == "service":
            print(service(args.action))
        else:
            setup = config.setup()
            if setup.auth_mode != "local":
                webbrowser.open(setup.origin)
            else:
                token = auth.read_or_create_secret(config.LOCAL_LOGIN_PATH)
                if not webbrowser.open(setup.origin + auth.LOCAL_SIGN_IN_PATH + "#" + token):
                    raise ValueError("could not open your browser; check your default browser and run cockpit login again")
            print("Opened Cockpit in your browser.")
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        print(f"cockpit: {exc}", file=sys.stderr)
        return 1
    return 0
