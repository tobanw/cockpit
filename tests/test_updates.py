"""Keeping Codex's CLI up to date (SPEC SESSION-15): the newest release out for three days, installed with npm."""

from __future__ import annotations

import json
import subprocess
from datetime import UTC, datetime
from pathlib import Path

import pytest

from cockpit import updates

NOW = datetime(2026, 10, 16, 7, 0, tzinfo=UTC)
PUBLISHED = {
    "created": "2025-04-01T00:00:00.000Z",
    "modified": "2026-10-15T20:00:00.000Z",
    "0.159.2": "2026-09-29T10:00:00.000Z",
    "0.161.0": "2026-10-10T10:00:00.000Z",
    "0.162.1": "2026-10-12T10:00:00.000Z",
    "0.163.0-alpha.2": "2026-10-12T12:00:00.000Z",
    "0.163.0": "2026-10-15T10:00:00.000Z",
    # A fix to an older line, published after 0.162.1: publish time decides, not the number.
    "0.161.1": "2026-10-12T11:00:00.000Z",
}


class FakeNpm:
    def __init__(self, package_json: Path, install_fails: bool) -> None:
        self.package_json = package_json
        self.install_fails = install_fails
        self.calls: list[list[str]] = []

    def __call__(self, args: list[str]) -> subprocess.CompletedProcess[str]:
        self.calls.append(args)
        if args[:2] == ["npm", "view"]:
            return subprocess.CompletedProcess(args, 0, json.dumps(PUBLISHED), "")
        if self.install_fails:
            return subprocess.CompletedProcess(args, 1, "", "npm error code EACCES")
        self.package_json.write_text(json.dumps({"version": args[-1].rsplit("@", 1)[1]}))
        return subprocess.CompletedProcess(args, 0, "", "")


def test_the_newest_release_out_for_three_days_wins_by_publish_time() -> None:
    assert updates.newest_ready(PUBLISHED, NOW) == "0.161.1"
    assert updates.newest_ready({"0.163.0": "2026-10-15T10:00:00.000Z"}, NOW) is None


def test_an_older_cli_is_updated_and_a_current_one_is_left(tmp_path: Path) -> None:
    package_json = tmp_path / "package.json"
    package_json.write_text(json.dumps({"version": "0.159.2"}))
    npm = FakeNpm(package_json, install_fails=False)
    assert updates.update_codex(npm, package_json, NOW) == "0.161.1"
    assert npm.calls[-1] == ["npm", "install", "--global", "@openai/codex@0.161.1"]

    npm.calls.clear()
    assert updates.update_codex(npm, package_json, NOW) is None
    assert npm.calls == [["npm", "view", "@openai/codex", "time", "--json"]]


def test_a_cli_newer_than_the_ready_release_stays(tmp_path: Path) -> None:
    package_json = tmp_path / "package.json"
    package_json.write_text(json.dumps({"version": "0.163.0"}))
    npm = FakeNpm(package_json, install_fails=False)
    assert updates.update_codex(npm, package_json, NOW) is None
    assert len(npm.calls) == 1


def test_a_cli_not_installed_with_npm_is_left_alone(tmp_path: Path) -> None:
    # A Mac's Codex can come with its app: no npm package to read, so neither a lookup nor an install runs.
    npm = FakeNpm(tmp_path / "package.json", install_fails=False)
    assert updates.update_codex(npm, tmp_path / "package.json", NOW) is None
    assert npm.calls == []


def test_a_failed_install_raises(tmp_path: Path) -> None:
    package_json = tmp_path / "package.json"
    package_json.write_text(json.dumps({"version": "0.159.2"}))
    with pytest.raises(RuntimeError, match="EACCES"):
        updates.update_codex(FakeNpm(package_json, install_fails=True), package_json, NOW)


class FakeViews:
    """`npm view @openai/codex time`, and nothing else."""

    def __init__(self, fails: bool = False) -> None:
        self.fails = fails

    def __call__(self, args: list[str]) -> subprocess.CompletedProcess[str]:
        assert args[:3] == ["npm", "view", updates.PACKAGE]
        if self.fails:
            return subprocess.CompletedProcess(args, 1, "", "npm error network ETIMEDOUT")
        return subprocess.CompletedProcess(args, 0, json.dumps(PUBLISHED), "")


def claude_link(tmp_path: Path, version: str) -> Path:
    versions = tmp_path / "claude" / "versions"
    versions.mkdir(parents=True, exist_ok=True)
    (versions / version).write_text("")
    link = tmp_path / "bin-claude"
    link.unlink(missing_ok=True)
    link.symlink_to(versions / version)
    return link


def channel(newest: str, seen: list[str] | None = None):
    def fetch(url: str) -> str:
        if seen is not None:
            seen.append(url)
        return newest
    return fetch


def test_claude_code_is_behind_when_its_channel_serves_a_newer_release(tmp_path: Path) -> None:
    settings = tmp_path / "settings.json"
    seen: list[str] = []
    installed, problem = updates.claude_behind(channel("2.1.315", seen), claude_link(tmp_path, "2.1.314"), settings)
    assert installed == "2.1.314"
    assert "is 2.1.314, but its latest channel serves 2.1.315" in problem and "run `claude update`" in problem
    assert seen == [f"{updates.CLAUDE_CHANNEL_URL}/latest"]
    assert updates.claude_behind(channel("2.1.314"), claude_link(tmp_path, "2.1.314"), settings) is None
    # Newer than the channel, as after a hand install from npm: not behind. Versions compare as numbers.
    assert updates.claude_behind(channel("2.1.99"), claude_link(tmp_path, "2.1.314"), settings) is None


def test_claude_code_follows_the_channel_its_settings_name(tmp_path: Path) -> None:
    settings = tmp_path / "settings.json"
    settings.write_text(json.dumps({"autoUpdatesChannel": "stable"}))
    seen: list[str] = []
    assert updates.claude_behind(channel("2.1.300", seen), claude_link(tmp_path, "2.1.314"), settings) is None
    assert seen == [f"{updates.CLAUDE_CHANNEL_URL}/stable"]


def test_a_claude_code_from_another_installer_is_left_alone(tmp_path: Path) -> None:
    settings = tmp_path / "settings.json"
    plain = tmp_path / "plain-claude"
    plain.write_text("")
    assert updates.claude_behind(channel("2.1.315"), plain, settings) is None
    # A link to Homebrew's executable is not the native installer's versions folder.
    (tmp_path / "Cellar" / "bin").mkdir(parents=True)
    (tmp_path / "Cellar" / "bin" / "claude").write_text("")
    brew = tmp_path / "brew-claude"
    brew.symlink_to(tmp_path / "Cellar" / "bin" / "claude")
    assert updates.claude_behind(channel("2.1.315"), brew, settings) is None
    # The native installer's link to a release that is gone is broken, not current.
    link = claude_link(tmp_path, "2.1.315")
    (tmp_path / "claude" / "versions" / "2.1.315").unlink()
    with pytest.raises(RuntimeError, match="missing"):
        updates.claude_behind(channel("2.1.315"), link, settings)


def test_codex_is_behind_when_the_release_its_daily_update_installs_is_newer(tmp_path: Path) -> None:
    package_json = tmp_path / "package.json"
    package_json.write_text(json.dumps({"version": "0.159.2"}))
    installed, problem = updates.codex_behind(FakeViews(), package_json, NOW)
    assert installed == "0.159.2" and "is 0.159.2, but 0.161.1" in problem
    assert "If `codex --version` still says 0.159.2, run `npm install --global @openai/codex@0.161.1`" in problem
    for current in ("0.161.1", "0.163.0"):
        package_json.write_text(json.dumps({"version": current}))
        assert updates.codex_behind(FakeViews(), package_json, NOW) is None
    assert updates.codex_behind(FakeViews(), tmp_path / "missing.json", NOW) is None
    # A version npm does not list cannot be placed, so no install is advised that might go backwards.
    package_json.write_text(json.dumps({"version": "0.166.0"}))
    with pytest.raises(RuntimeError, match="not the installed 0.166.0"):
        updates.codex_behind(FakeViews(), package_json, NOW)


def test_a_check_that_fails_is_reported_like_a_tool_that_fell_behind(tmp_path: Path) -> None:
    settings = tmp_path / "settings.json"
    package_json = tmp_path / "package.json"
    package_json.write_text(json.dumps({"version": "0.161.1"}))

    def channel_down(url: str) -> str:
        raise OSError("connection refused")

    problems = updates.behind(FakeViews(fails=True), channel_down, claude_link(tmp_path, "2.1.314"), settings,
                              package_json, NOW)
    assert [(tool, installed) for tool, installed, _ in problems] == [("claude", None), ("codex", None)]
    assert problems[0][2] == ("Cockpit could not check whether Claude Code is up to date for a day (connection refused)."
                              " Check by hand: `claude update` installs a newer release if its channel has one.")
    assert "ETIMEDOUT" in problems[1][2] and "Check by hand" in problems[1][2]
    assert updates.behind(FakeViews(), channel("2.1.314"), claude_link(tmp_path, "2.1.314"), settings, package_json,
                          NOW) == []
