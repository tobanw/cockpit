from __future__ import annotations

import dataclasses
import plistlib
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from cockpit import cli, config, local
from cockpit.app import create_app
from tests.test_setup import write_setup

ORIGIN = "http://127.0.0.1:8790"
LOGIN_TOKEN = "l" * 40


def client(world, peer="127.0.0.1", **changes):
    settings = dataclasses.replace(world.settings, auth_mode="local", origin=ORIGIN, google=None,
                                   local_login_token=LOGIN_TOKEN, **changes)
    app = create_app(settings, world.deliverer, world.cache, world.spend_index, world.codex_index)
    return TestClient(app, base_url=ORIGIN, client=(peer, 12345), follow_redirects=False)


def test_local_login_needs_its_own_secret_and_cookie(world):
    browser = client(world)
    assert browser.get("/api/state").status_code == 401
    assert browser.get("/").headers["location"] == "/auth/local"
    assert "cockpit login" in browser.get("/auth/local").text
    for secret in ("wrong", world.settings.token):
        assert browser.post("/auth/local", json={"token": secret}, headers={"Origin": ORIGIN}).status_code == 403
    response = browser.post("/auth/local", json={"token": LOGIN_TOKEN}, headers={"Origin": ORIGIN})
    assert response.status_code == 200
    cookie = response.headers["set-cookie"]
    assert "HttpOnly" in cookie and "SameSite=Strict" in cookie and "Secure" not in cookie
    assert "__Host-" not in cookie
    assert browser.get("/api/state").status_code == 200
    assert browser.post("/auth/sign-out", headers={"Origin": ORIGIN}).status_code == 200
    assert browser.get("/api/state").status_code == 401


def test_local_mode_rejects_cross_origin_rebinding_and_proxy_requests(world):
    browser = client(world)
    assert browser.post("/auth/local", json={"token": LOGIN_TOKEN}).status_code == 403
    assert browser.post("/auth/local", json={"token": LOGIN_TOKEN},
                        headers={"Origin": "https://evil.test"}).status_code == 403
    assert browser.get("/auth/local", headers={"Host": "evil.test:8790"}).status_code == 403
    assert client(world, peer="10.0.0.2").get("/auth/local", headers={"X-Forwarded-For": "127.0.0.1"}).status_code == 403
    assert browser.get("/auth/google/callback?code=test").status_code == 404


def test_local_token_is_not_a_user_credential_in_google_mode(world):
    browser = TestClient(world.client.app, base_url=world.settings.origin, follow_redirects=False)
    assert browser.post("/auth/local", json={"token": LOGIN_TOKEN}, headers=world.user()).status_code != 200


@pytest.mark.parametrize("origin", ["http://0.0.0.0:8790", "http://127.0.0.1.evil.test:8790", "http://localhost:8790/",
                                    "https://localhost:8790", "http://localhost:8790@evil.test"])
def test_local_setup_allows_only_exact_loopback_origin(tmp_path, origin):
    with pytest.raises(config.SetupError, match="local origin"):
        config.read_setup(write_setup(tmp_path, {"auth_mode": "local", "origin": origin}))


def test_existing_setups_keep_google_and_claude_defaults(tmp_path):
    setup = config.read_setup(write_setup(tmp_path, {}))
    assert (setup.auth_mode, setup.providers, setup.default_provider) == ("google", ("claude",), "claude")
    setup = config.read_setup(write_setup(tmp_path, {"auth_mode": "local", "origin": ORIGIN,
                                                    "providers": ["codex"], "default_provider": "codex",
                                                    "gcloud": ""}))
    assert not setup.gcloud


def test_bootstrap_and_login_work_without_existing_setup(tmp_path, monkeypatch):
    folder = tmp_path / "config"
    monkeypatch.setattr(config, "CONFIG_DIR", folder)
    monkeypatch.setattr(config, "SETUP_PATH", folder / "setup.toml")
    monkeypatch.setattr(config, "LOCAL_LOGIN_PATH", folder / "local-login-token")
    monkeypatch.setattr(local, "codex_command", lambda: "codex")
    config.setup.cache_clear()
    try:
        assert cli.main(["setup", "--local", "--repo", str(Path(__file__).resolve().parents[1])]) == 0
        assert config.SETUP_PATH.stat().st_mode & 0o077 == 0
        assert config.LOCAL_LOGIN_PATH.stat().st_mode & 0o077 == 0
        assert config.setup().providers == ("codex",)
        assert cli.main(["setup", "--local"]) == 1
        opened = []
        monkeypatch.setattr(local.webbrowser, "open", lambda url: opened.append(url) or True)
        assert cli.main(["login"]) == 0
        assert opened[0].startswith(ORIGIN + "/auth/local#")
        assert "?" not in opened[0]
    finally:
        config.setup.cache_clear()


def test_launch_agent_keeps_paths_with_spaces_as_arguments(tmp_path):
    python = tmp_path / "App Support" / "python"
    plist = plistlib.loads(local.launch_agent(python, tmp_path, "/usr/bin:/bin"))
    assert plist["ProgramArguments"] == [str(python), "-m", "cockpit.server"]
    assert plist["KeepAlive"] and plist["RunAtLoad"]


def deploy_world(tmp_path, monkeypatch, *, imports=True):
    """A Cockpit checkout on `me-main` with a committed file and an uncommitted edit, a LaunchAgent naming the
    service's Python, and fakes for uv, the scratch import and the restart; returns what they were asked to do."""
    repo = tmp_path / "cockpit"
    (repo / "docs").mkdir(parents=True)
    (repo / "docs" / "SPEC.md").write_text("spec\n")
    (repo / "app.txt").write_text("committed\n")
    for args in (["init", "-q", "-b", "me-main"], ["add", "."],
                 ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "first"]):
        subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)
    (repo / "app.txt").write_text("not committed\n")
    monkeypatch.setattr(config, "SETUP_PATH", write_setup(tmp_path, {"spec_repo": str(repo), "deploy_branch": "me-main"}))
    config.setup.cache_clear()
    monkeypatch.setattr(local.sys, "platform", "darwin")
    plist = tmp_path / "agent.plist"
    plist.write_bytes(local.launch_agent(Path("/service/venv/bin/python"), tmp_path, "/usr/bin:/bin"))
    monkeypatch.setattr(local, "_plist", lambda: plist)
    monkeypatch.setattr(local, "_uv", lambda: "uv")
    calls, real_run = [], subprocess.run

    def run(args, **kwargs):
        if args[0] == "git":
            return real_run(args, **kwargs)
        if args[:3] == ["uv", "pip", "install"]:
            calls.append(("install", args[args.index("--python") + 1], (Path(args[-1]) / "app.txt").read_text()))
        elif args[0] == "uv":
            calls.append(("venv",))
        else:
            calls.append(("import",))
            return subprocess.CompletedProcess(args, 0 if imports else 1, b"", b"" if imports else b"SyntaxError: bad")
        return subprocess.CompletedProcess(args, 0, b"", b"")

    monkeypatch.setattr(local.subprocess, "run", run)
    monkeypatch.setattr(local, "_detach", lambda args: calls.append(("restart", args)))
    return calls


def test_deploy_installs_the_committed_branch_checked_first_then_restarts_apart(tmp_path, monkeypatch):
    calls = deploy_world(tmp_path, monkeypatch)
    try:
        said = local.deploy()
    finally:
        config.setup.cache_clear()
    assert said.startswith("Deployed me-main at ") and "Reload" in said
    assert [call[0] for call in calls] == ["venv", "install", "import", "install", "restart"]
    scratch, live, restart = calls[1], calls[3], calls[4]
    assert scratch[1].endswith("/venv/bin/python") and scratch[2] == "committed\n"
    assert live[1] == "/service/venv/bin/python" and live[2] == "committed\n"
    assert restart[1][2] == local.RESTART_SCRIPT and restart[1][-1] == str(tmp_path / "agent.plist")


def test_deploy_on_linux_restarts_the_systemd_service_apart(tmp_path, monkeypatch):
    """CODEX-63: on Linux deploy installed the commit and left the old code running, while its help and the sweep
    skill promised the restart."""
    calls = deploy_world(tmp_path, monkeypatch)
    monkeypatch.setattr(local.sys, "platform", "linux")
    unit = tmp_path / "cockpit.service"
    monkeypatch.setattr(local, "_systemd_unit", lambda: unit)
    try:
        assert "Restart cockpit-server" in local.deploy()
        unit.write_text("[Service]\n")
        said = local.deploy()
    finally:
        config.setup.cache_clear()
    assert "restarts in" in said and "Reload" in said
    assert calls[-1] == ("restart", ["/bin/sh", "-c", local.SYSTEMD_RESTART_SCRIPT, "sh", str(local.RESTART_DELAY_SECONDS)])
    assert [call[0] for call in calls].count("restart") == 1


def test_deploy_leaves_the_service_alone_when_the_commit_does_not_import(tmp_path, monkeypatch):
    calls = deploy_world(tmp_path, monkeypatch, imports=False)
    try:
        with pytest.raises(ValueError, match="nothing was deployed.*SyntaxError"):
            local.deploy()
    finally:
        config.setup.cache_clear()
    assert [call[0] for call in calls] == ["venv", "install", "import"]


def with_origin(tmp_path, *, split):
    """Give deploy_world's checkout an origin that is one commit ahead; with `split`, the checkout has one of its own."""
    repo, origin, other = tmp_path / "cockpit", tmp_path / "origin.git", tmp_path / "other"
    commit = ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m"]
    subprocess.run(["git", "clone", "-q", "--bare", str(repo), str(origin)], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo), "remote", "add", "origin", str(origin)], check=True, capture_output=True)
    subprocess.run(["git", "clone", "-q", "-b", "me-main", str(origin), str(other)], check=True, capture_output=True)
    (other / "new.txt").write_text("merged from a worktree\n")
    for args in (["add", "."], [*commit, "merged"], ["push", "-q", "origin", "me-main"]):
        subprocess.run(["git", "-C", str(other), *args], check=True, capture_output=True)
    if split:
        (repo / "own.txt").write_text("only here\n")
        for args in (["add", "own.txt"], [*commit, "own"]):
            subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)
    return subprocess.run(["git", "-C", str(other), "rev-parse", "HEAD"], check=True, capture_output=True,
                          text=True).stdout.strip()


def test_deploy_first_brings_the_branch_up_to_origin(tmp_path, monkeypatch):
    """CODE-10: a session in a worktree of its own may run no git in the deploy checkout, so deploy pulls itself."""
    calls = deploy_world(tmp_path, monkeypatch)
    merged = with_origin(tmp_path, split=False)
    try:
        said = local.deploy()
    finally:
        config.setup.cache_clear()
    assert said.startswith(f"Deployed me-main at {merged[:12]}.")
    assert (tmp_path / "cockpit" / "new.txt").read_text() == "merged from a worktree\n"
    assert (tmp_path / "cockpit" / "app.txt").read_text() == "not committed\n"
    assert [call[0] for call in calls] == ["venv", "install", "import", "install", "restart"]


def test_deploy_refuses_a_branch_that_split_from_origin(tmp_path, monkeypatch):
    calls = deploy_world(tmp_path, monkeypatch)
    with_origin(tmp_path, split=True)
    try:
        with pytest.raises(ValueError, match="bringing me-main up to origin/me-main .nothing was deployed"):
            local.deploy()
    finally:
        config.setup.cache_clear()
    assert calls == []


def test_deploy_needs_a_deploy_branch(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "SETUP_PATH", write_setup(tmp_path, {}))
    config.setup.cache_clear()
    try:
        assert config.setup().deploy_branch == ""
        assert cli.main(["deploy"]) == 1
    finally:
        config.setup.cache_clear()
