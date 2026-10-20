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
