from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from tests.conftest import World

COCKPIT_SKILL = """---
name: cockpit
description: "How sessions use Cockpit."
---

# Cockpit

Sessions post steps.

```bash
cockpit step put

# a comment, not a heading
```

- One step at a time.
"""
REVIEW_SKILL = """---
name: review-pr
description: Review a PR.
---

# Review

Read the diff.
"""


def git(repo: Path, *command: str) -> str:
    return subprocess.run(["git", "-C", str(repo), *command], check=True, capture_output=True, text=True).stdout


def clone(remote: Path, target: Path) -> Path:
    subprocess.run(["git", "clone", "-q", "-b", "fela/skills-sync", str(remote), str(target)], check=True, capture_output=True)
    git(target, "config", "user.name", "Test")
    git(target, "config", "user.email", "test@example.test")
    return target


@pytest.fixture
def remote(world: World, tmp_path: Path) -> Path:
    """Fela's skills on fela/skills-sync in a bare remote, cloned where the app reads them."""
    remote = tmp_path / "skills-remote.git"
    seed = tmp_path / "skills-seed"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "fela/skills-sync", str(remote)], check=True)
    subprocess.run(["git", "init", "-q", "-b", "fela/skills-sync", str(seed)], check=True)
    git(seed, "config", "user.name", "Test")
    git(seed, "config", "user.email", "test@example.test")
    for name, text in (("cockpit", COCKPIT_SKILL), ("review-pr", REVIEW_SKILL)):
        (seed / "user-skills" / "fela" / name).mkdir(parents=True)
        (seed / "user-skills" / "fela" / name / "SKILL.md").write_text(text)
    git(seed, "add", ".")
    git(seed, "commit", "-q", "-m", "skills")
    git(seed, "push", "-q", str(remote), "fela/skills-sync")
    clone(remote, tmp_path / "skills-repo")
    return remote


def comment(world: World, target: str) -> None:
    posted = world.client.post(
        "/api/feedback",
        json={"text": "Too long", "target": target, "quote": "Sessions post steps.", "step_id": None, "item_id": None, "seconds": 40},
        headers=world.fela(),
    )
    assert posted.status_code == 200


def test_skills_are_listed_with_description_length_and_unread_comments(world: World, remote: Path) -> None:
    comment(world, "skill:cockpit:Cockpit:Sessions post steps.")
    listed = world.client.get("/api/skills").json()
    assert [(skill["name"], skill["description"], skill["unread_comments"]) for skill in listed["skills"]] == [
        ("cockpit", "How sessions use Cockpit.", 1),
        ("review-pr", "Review a PR.", 0),
    ]
    assert listed["skills"][1]["words"] == len(REVIEW_SKILL.split())
    assert world.client.get("/skills").status_code == 200
    assert world.client.get("/skills/cockpit").status_code == 200


def test_a_skill_shows_frontmatter_and_code_whole_with_comments_on_blocks(world: World, remote: Path) -> None:
    comment(world, "skill:cockpit:Cockpit:Sessions post steps.")
    page = world.client.get("/api/skills/cockpit").json()
    assert [block["kind"] for block in page["blocks"]] == ["code", "heading", "paragraph", "code", "item"]
    front, _, paragraph, fence, _ = page["blocks"]
    assert front["text"].startswith("---\nname: cockpit") and front["text"].endswith("\n---")
    assert "# a comment, not a heading" in fence["text"] and fence["label"] == "a code block under Cockpit"
    assert paragraph["key"] == "skill:cockpit:Cockpit:Sessions post steps."
    assert [entry["text"] for entry in paragraph["comments"]] == ["Too long"]
    assert page["unplaced_comments"] == []


def test_fela_edit_of_a_skill_is_committed_and_pushed_on_top_of_newer_work(world: World, remote: Path, tmp_path: Path) -> None:
    other = clone(remote, tmp_path / "elsewhere")
    (other / "user-skills" / "fela" / "review-pr" / "SKILL.md").write_text(REVIEW_SKILL + "\nThen the tests.\n")
    git(other, "commit", "-q", "-am", "review-pr: tests")
    git(other, "push", "-q", "origin", "fela/skills-sync")

    response = world.client.post(
        "/api/skills/cockpit/part",
        json={"old": "Sessions post steps.", "new": "Sessions post short steps."},
        headers=world.fela(),
    )
    assert response.status_code == 200 and response.json()["committed"] is True, response.json()
    pushed = subprocess.run(
        ["git", "--git-dir", str(remote), "log", "--format=%s", "fela/skills-sync"], check=True, capture_output=True, text=True
    ).stdout.split("\n")
    assert pushed[:2] == ["cockpit: Fela edited a paragraph under Cockpit on Cockpit", "review-pr: tests"]
    text = (tmp_path / "skills-repo" / "user-skills" / "fela" / "cockpit" / "SKILL.md").read_text()
    assert "Sessions post short steps." in text and "Change log" not in text


def test_only_fela_edits_a_skill_and_only_skills_that_exist(world: World, remote: Path) -> None:
    edit = {"old": "Sessions post steps.", "new": "x"}
    assert world.client.post("/api/skills/cockpit/part", json=edit, headers=world.agent()).status_code == 403
    assert world.client.get("/api/skills/missing").status_code == 404
    assert world.client.get("/api/skills/Not_A_Skill").status_code == 404
    assert world.client.post("/api/skills/missing/part", json=edit, headers=world.fela()).status_code == 404


def test_a_skill_edit_waits_for_the_checkout_to_be_on_the_skills_branch(world: World, remote: Path, tmp_path: Path) -> None:
    git(tmp_path / "skills-repo", "switch", "-q", "-c", "elsewhere")
    response = world.client.post(
        "/api/skills/cockpit/part", json={"old": "Sessions post steps.", "new": "x"}, headers=world.fela()
    )
    assert response.status_code == 409 and "is on elsewhere, not fela/skills-sync" in response.json()["detail"]
