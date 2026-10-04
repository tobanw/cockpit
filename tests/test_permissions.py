from __future__ import annotations

import json

from cockpit import db, sweeper
from tests.conftest import World
from tests.test_api import agent_client

SENTENCE = "Running the cockpit CLI against the local Cockpit server is fine."


def settings_of(world: World) -> dict:
    return json.loads(world.claude_settings.read_text())


def add(world: World, list_name: str, rule: str):
    return world.client.post("/api/permissions/rules", json={"list": list_name, "rule": rule}, headers=world.fela())


def remove(world: World, list_name: str, rule: str):
    return world.client.post("/api/permissions/rules/remove", json={"list": list_name, "rule": rule}, headers=world.fela())


def test_lists_read_both_allow_lists(world: World) -> None:
    rules = agent_client(world).get("/api/permissions", headers=world.agent()).json()
    assert rules["mode"] == "auto"
    assert rules["allow"] == ["Bash(gh pr view *)"]
    assert rules["auto"] == ["Reading files anywhere under the home directory is fine."]
    assert rules["auto_keeps_defaults"] is True


def test_adding_and_removing_keeps_the_rest_of_the_file(world: World) -> None:
    response = add(world, "allow", "  Bash(cockpit get *) ")
    assert response.status_code == 200, response.text
    assert response.json()["rule"] == "Bash(cockpit get *)"
    assert response.json()["added"] is True
    assert add(world, "auto", SENTENCE).status_code == 200
    settings = settings_of(world)
    assert settings["model"] == "opus"
    assert settings["permissions"]["ask"] == ["Bash(git push *)"]
    assert settings["permissions"]["allow"] == ["Bash(gh pr view *)", "Bash(cockpit get *)"]
    assert settings["autoMode"]["allow"][0] == "$defaults"
    assert settings["autoMode"]["allow"][-1] == SENTENCE
    assert world.claude_settings.stat().st_mode & 0o777 == 0o600

    assert add(world, "allow", "Bash(cockpit get *)").json()["added"] is False
    assert settings_of(world)["permissions"]["allow"].count("Bash(cockpit get *)") == 1

    assert remove(world, "allow", "Bash(cockpit get *)").status_code == 200
    assert remove(world, "auto", SENTENCE).json()["auto"] == ["Reading files anywhere under the home directory is fine."]
    assert remove(world, "allow", "Bash(cockpit get *)").status_code == 404
    assert remove(world, "auto", "$defaults").status_code == 404
    assert "$defaults" in settings_of(world)["autoMode"]["allow"]


def test_first_sentence_keeps_the_built_in_ones(world: World) -> None:
    world.claude_settings.write_text("{}\n")
    assert agent_client(world).get("/api/permissions", headers=world.agent()).json()["auto_keeps_defaults"] is True
    add(world, "auto", SENTENCE)
    assert settings_of(world)["autoMode"]["allow"] == ["$defaults", SENTENCE]


def test_bad_rules_are_refused(world: World) -> None:
    for rule in ("Bash", "Bash(*)", "rm -rf /", "Bash(", "(Bash)"):
        assert add(world, "allow", rule).status_code == 400, rule
    for sentence in ("short", "two\nlines are not one sentence", "$defaults"):
        assert add(world, "auto", sentence).status_code == 400, sentence
    assert settings_of(world)["permissions"]["allow"] == ["Bash(gh pr view *)"]


def test_only_fela_changes_rules(world: World) -> None:
    for path in ("/api/permissions/rules", "/api/permissions/rules/remove"):
        response = agent_client(world).post(path, json={"list": "allow", "rule": "Bash(gh pr view *)"}, headers=world.agent())
        assert response.status_code == 403
    assert settings_of(world)["permissions"]["allow"] == ["Bash(gh pr view *)"]


def test_rule_changes_are_recorded_and_leave_the_sweeper_asleep(world: World) -> None:
    add(world, "allow", "Bash(cockpit get *)")
    remove(world, "allow", "Bash(cockpit get *)")
    conn = db.connect(world.db_path)
    try:
        kinds = [row["kind"] for row in conn.execute("SELECT kind FROM events ORDER BY id")]
        assert kinds[-2:] == ["permission.rule_added", "permission.rule_removed"]
        assert set(kinds[-2:]) <= set(sweeper.QUIET_KINDS)
    finally:
        conn.close()
