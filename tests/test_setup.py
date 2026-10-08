"""One setup file per install (SPEC SCOPE-5): what it must hold, and that its user's name reaches the texts."""

from __future__ import annotations

import dataclasses
import io
import json
import tokenize
import tomllib
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from cockpit import cli, config, delivery
from tests.conftest import ORIGIN, World

ROOT = Path(__file__).resolve().parents[1]
TESTS_SETUP = Path(__file__).parent / "setup.toml"
# These files' texts still name Fela; SCOPE-5 lists them as open.
STILL_NAMING_FELA = {"patterns.py"}


def write_setup(folder: Path, changes: dict[str, Any]) -> Path:
    """The tests' setup with `changes` applied (None removes a key), written to `folder`. A list of tables
    goes last, as TOML's [[key]] tables; any other value as `key = <JSON>`, which TOML reads the same."""
    values = {key: value for key, value in (tomllib.loads(TESTS_SETUP.read_text()) | changes).items() if value is not None}
    tables = {key: value for key, value in values.items() if isinstance(value, list) and all(isinstance(e, dict) for e in value)}
    lines = [f"{key} = {json.dumps(value)}\n" for key, value in values.items() if key not in tables]
    for key, entries in tables.items():
        for entry in entries:
            lines += [f"\n[[{key}]]\n", *(f"{name} = {json.dumps(value)}\n" for name, value in entry.items())]
    path = folder / "setup.toml"
    path.write_text("".join(lines))
    return path


def test_the_example_setup_holds_every_key() -> None:
    example = config.read_setup(ROOT / "docs" / "setup.example.toml")
    assert "{session}" in example.attach


def test_the_timezone_and_the_team_are_read(tmp_path: Path) -> None:
    read = config.read_setup(write_setup(tmp_path, {}))
    assert read.timezone.key == "Etc/GMT-7"
    assert [(person.name, person.github) for person in read.team] == [("Nameer", "nameer-test"), ("Cody", "cody-test")]


def test_paths_may_start_with_home(tmp_path: Path) -> None:
    read = config.read_setup(write_setup(tmp_path, {"checkouts": "~/dev"}))
    assert read.checkouts == Path.home() / "dev"


@pytest.mark.parametrize(
    ("changes", "error"),
    [
        ({"email": None}, "missing email"),
        ({"colour": "blue"}, "unknown colour"),
        ({"name": " "}, "name must be text that is not empty"),
        ({"checkouts": "dev/keeper"}, "checkouts must be absolute paths"),
        ({"email": "fela"}, "email must be a Google account's address"),
        ({"origin": "https://cockpit.example.test/"}, "origin must be the page's https:// address"),
        ({"attach": "claude attach"}, "attach must contain {session}"),
        ({"timezone": "UTC+7"}, "timezone must be a zone name such as Europe/Berlin, not 'UTC\\+7'"),
        ({"team": None}, "missing team"),
        ({"team": "Nameer"}, "team must list at least one person"),
        ({"team": [{"name": "Nameer", "github": "nameer-test"}]}, "team entry 1 must have exactly name, github, role"),
        ({"team": [{"name": "Nameer", "github": " ", "role": "Engineer"}]}, "team entry 1 must have exactly"),
    ],
)
def test_a_wrong_setup_stops_with_the_key_it_names(tmp_path: Path, changes: dict, error: str) -> None:
    with pytest.raises(config.SetupError, match=error):
        config.read_setup(write_setup(tmp_path, changes))


def test_no_setup_file_says_where_it_goes(tmp_path: Path) -> None:
    with pytest.raises(config.SetupError, match="no setup file at .*docs/setup.example.toml"):
        config.read_setup(tmp_path / "setup.toml")


def test_another_user_s_name_reaches_the_texts(world: World, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setattr(config, "setup", lambda: dataclasses.replace(config.read_setup(TESTS_SETUP), name="Ana"))
    assert delivery.prefixed("fela", "hello").startswith("Message from Ana via Cockpit:")
    state = world.client.get("/api/state").json()
    assert state["attach"] == "claude attach {session}"
    summary = cli.summary(state)
    assert "steps waiting on Ana" in summary and "Queue (Ana's order):" in summary
    agent = TestClient(world.client.app, base_url=ORIGIN)
    refused = agent.post("/api/items/add", json={"text": "x", "part": None}, headers=world.agent())
    assert refused.status_code == 403 and "only Ana, signed in on the page" in refused.text
    with pytest.raises(SystemExit):
        cli.main(["item", "put", "--help"])
    assert "an item Ana added with Add" in capsys.readouterr().out


def test_texts_take_the_user_s_name_from_the_setup() -> None:
    """A string in the code that says "Fela" would show Fela's name to every other user; docstrings may."""
    found = []
    for path in sorted((ROOT / "src" / "cockpit").glob("*.py")):
        if path.name in STILL_NAMING_FELA:
            continue
        tokens = list(tokenize.generate_tokens(io.StringIO(path.read_text()).readline))
        for i, token in enumerate(tokens):
            if token.type not in (tokenize.STRING, tokenize.FSTRING_MIDDLE) or "Fela" not in token.string:
                continue
            before = next((t for t in reversed(tokens[:i]) if t.type not in (tokenize.NL, tokenize.COMMENT)), None)
            after = next((t for t in tokens[i + 1:] if t.type not in (tokenize.NL, tokenize.COMMENT)), None)
            statement_start = (tokenize.NEWLINE, tokenize.INDENT, tokenize.DEDENT, tokenize.ENCODING)
            docstring = (
                token.type == tokenize.STRING
                and (before is None or before.type in statement_start)
                and after is not None
                and after.type == tokenize.NEWLINE
            )
            if not docstring:
                found.append(f"{path.name}:{token.start[0]}")
    assert found == []
