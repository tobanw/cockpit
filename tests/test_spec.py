from __future__ import annotations

import re
import subprocess
from pathlib import Path

from fastapi.testclient import TestClient

from cockpit import spec
from tests.conftest import ORIGIN, SPEC_TEXT, World


def spec_text(world: World) -> str:
    return (world.spec_repo / "docs" / "SPEC.md").read_text()


def commits(world: World) -> list[str]:
    result = subprocess.run(
        ["git", "-C", str(world.spec_repo), "log", "--format=%s"], check=True, capture_output=True, text=True
    )
    return result.stdout.splitlines()


def block(world: World, key: str) -> dict:
    blocks = world.client.get("/api/spec").json()["blocks"]
    return next(entry for entry in blocks if entry["key"] == key)


def test_blocks_split_headings_paragraphs_items_and_rows() -> None:
    found = spec.blocks(SPEC_TEXT, "spec:")
    assert [entry["kind"] for entry in found] == [
        "heading", "paragraph", "heading", "row", "row", "heading", "item", "item",
    ]
    one, two = (entry for entry in found if entry["kind"] == "row")
    assert one["key"] == "spec:ONE-1" and one["columns"][6] == "Last change"
    assert two["cells"][1] == "A pipe | inside a cell."
    assert spec.row_text(two["cells"]) == two["text"]
    assert found[6]["label"] == "a list item under Notes"


def test_numbered_steps_are_items_of_their_own_with_their_number() -> None:
    text = "# Sweep\n\nDo this in order:\n1. Start the sweep.\n2. Collect what needs Sam:\n   - **Sessions**: the state.\n10. Finish.\n"
    found = spec.page_blocks(text, "skill:cockpit:")
    assert [entry["kind"] for entry in found] == ["heading", "paragraph", "item", "item", "item"]
    assert found[1]["text"] == "Do this in order:"
    assert [entry["number"] for entry in found[2:]] == [1, 2, 10]
    assert found[3]["text"] == "2. Collect what needs Sam:\n   - **Sessions**: the state."
    assert found[3]["html"].startswith("<p>Collect what needs Sam:</p>") and "<strong>Sessions</strong>" in found[3]["html"]
    assert spec.page_blocks("- One step at a time.\n", "skill:cockpit:")[0]["number"] is None


def test_spec_page_shows_blocks_with_their_comments(world: World) -> None:
    posted = world.client.post(
        "/api/feedback",
        json={"text": "Should be Must", "target": "spec:ONE-1", "quote": "| ONE-1 | ...", "step_id": None, "item_id": None, "seconds": 40},
        headers=world.user(),
    )
    assert posted.status_code == 200
    world.client.post(
        "/api/feedback",
        json={"text": "gone", "target": "spec:OLD-9", "quote": "old row", "step_id": None, "item_id": None, "seconds": 40},
        headers=world.user(),
    )
    page = world.client.get("/api/spec").json()
    assert page["version"] == spec.version(SPEC_TEXT)
    row = next(entry for entry in page["blocks"] if entry["key"] == "spec:ONE-1")
    assert [comment["text"] for comment in row["comments"]] == ["Should be Must"]
    assert row["cells_html"][5] == "2026-10-04 09:00:00 &quot;one thing&quot;"
    assert [comment["text"] for comment in page["unplaced_comments"]] == ["gone"]
    assert world.client.get("/spec").status_code == 200


def test_feedback_target_must_name_the_spec_or_the_page(world: World) -> None:
    response = world.client.post(
        "/api/feedback",
        json={"text": "x", "target": "elsewhere", "quote": "", "step_id": None, "item_id": None, "seconds": 40},
        headers=world.user(),
    )
    assert response.status_code == 400


def test_user_edits_a_row_and_it_is_stamped_and_committed(world: World) -> None:
    row = block(world, "spec:ONE-1")
    values = list(row["cells"])
    values[3] = "Must"
    response = world.client.post(
        "/api/spec/part", json={"old": row["text"], "new": spec.row_text(values)}, headers=world.user()
    )
    assert response.status_code == 200
    assert response.json()["committed"] is True
    text = spec_text(world)
    edited = next(line for line in text.splitlines() if line.startswith("| ONE-1"))
    assert "| Must |" in edited
    # The cell holds only the latest change; the repo's history holds the earlier ones.
    assert re.fullmatch(r"\d{4}-\d\d-\d\d edited by Sam on Cockpit", spec.cells(edited)[6])
    assert text.count("Sam edited") == 0  # no change log: git keeps the history
    assert commits(world)[0] == "Spec: Sam edited ONE-1 on Cockpit"


def git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True).stdout


def test_a_spec_edit_lands_on_top_of_code_pushed_elsewhere_and_is_pushed(world: World, tmp_path: Path) -> None:
    """CODE-7: a code push from a worktree no longer leaves the deploy checkout behind and ahead of the remote."""
    remote = git(world.spec_repo, "remote", "get-url", "origin").strip()
    worktree = tmp_path / "worktree"
    subprocess.run(["git", "clone", "-q", "-b", "main", remote, str(worktree)], check=True, capture_output=True)
    git(worktree, "config", "user.name", "Test")
    git(worktree, "config", "user.email", "test@example.test")
    (worktree / "code.py").write_text("print('new')\n")
    git(worktree, "add", "code.py")
    git(worktree, "commit", "-q", "-m", "Code from a worktree")
    git(worktree, "push", "-q", "origin", "main")

    row = block(world, "spec:ONE-2")
    response = world.client.post("/api/spec/part", json={"old": row["text"], "new": row["text"].replace("Could", "Should")}, headers=world.user())
    assert response.status_code == 200 and response.json()["committed"] is True, response.json()
    assert commits(world)[:2] == ["Spec: Sam edited ONE-2 on Cockpit", "Code from a worktree"]
    # The checkout and the remote hold the same commits: nothing ahead, nothing behind.
    git(world.spec_repo, "fetch", "-q", "origin")
    assert git(world.spec_repo, "rev-list", "--left-right", "--count", "HEAD...origin/main").split() == ["0", "0"]
    assert (world.spec_repo / "code.py").is_file()


def test_uncommitted_work_that_clashes_with_the_pull_stops_the_edit_without_conflict_markers(world: World, tmp_path: Path) -> None:
    """Sol's review of CODE-7: the pull succeeds while putting back clashing work with conflict markers."""
    remote = git(world.spec_repo, "remote", "get-url", "origin").strip()
    worktree = tmp_path / "worktree"
    subprocess.run(["git", "clone", "-q", "-b", "main", remote, str(worktree)], check=True, capture_output=True)
    git(worktree, "config", "user.name", "Test")
    git(worktree, "config", "user.email", "test@example.test")
    spec_file = worktree / "docs" / "SPEC.md"
    spec_file.write_text(SPEC_TEXT.replace("The tool does one thing.", "The tool does two things."))
    git(worktree, "commit", "-q", "-am", "ONE-1 upstream")
    git(worktree, "push", "-q", "origin", "main")
    (world.spec_repo / "docs" / "SPEC.md").write_text(SPEC_TEXT.replace("The tool does one thing.", "The tool does three things."))

    row = block(world, "spec:ONE-2")
    response = world.client.post("/api/spec/part", json={"old": row["text"], "new": row["text"].replace("Could", "Should")}, headers=world.user())
    assert response.status_code == 409 and "kept in git's stash" in response.json()["detail"], response.json()
    assert "<<<<<<<" not in spec_text(world) and "two things" in spec_text(world)
    assert "three things" in git(world.spec_repo, "stash", "show", "-p")
    assert git(world.spec_repo, "diff", "--name-only", "--diff-filter=U") == ""
    assert subprocess.run(["git", "--git-dir", remote, "log", "--format=%s", "main"], check=True, capture_output=True, text=True).stdout.split("\n")[0] == "ONE-1 upstream"


def test_a_clash_on_an_oddly_named_file_or_one_deleted_upstream_leaves_the_checkout_usable(world: World, tmp_path: Path) -> None:
    """Sol's second and third reviews of CODE-7: such files once stayed unmerged, or took a neighbour along."""
    # A leading space and brackets: once trimmed, and read as a pattern that also matched " a 1.md".
    note = " a [1].md"
    for name in (note, " a 1.md", "old.md"):
        (world.spec_repo / name).write_text("one\n")
    git(world.spec_repo, "add", "--", note, " a 1.md", "old.md")
    git(world.spec_repo, "commit", "-q", "-m", "Two files")
    git(world.spec_repo, "push", "-q", "origin", "main")
    remote = git(world.spec_repo, "remote", "get-url", "origin").strip()
    worktree = tmp_path / "worktree"
    subprocess.run(["git", "clone", "-q", "-b", "main", remote, str(worktree)], check=True, capture_output=True)
    git(worktree, "config", "user.name", "Test")
    git(worktree, "config", "user.email", "test@example.test")
    (worktree / note).write_text("two\n")
    git(worktree, "rm", "-q", "old.md")
    git(worktree, "commit", "-q", "-am", "Upstream")
    git(worktree, "push", "-q", "origin", "main")
    (world.spec_repo / note).write_text("three\n")
    (world.spec_repo / " a 1.md").write_text("mine\n")
    (world.spec_repo / "old.md").write_text("three\n")

    row = block(world, "spec:ONE-2")
    edit = {"old": row["text"], "new": row["text"].replace("Could", "Should")}
    response = world.client.post("/api/spec/part", json=edit, headers=world.user())
    assert response.status_code == 409 and "fixing by hand" not in response.json()["detail"], response.json()
    assert git(world.spec_repo, "diff", "--name-only", "--diff-filter=U") == ""
    assert (world.spec_repo / note).read_text() == "two\n" and not (world.spec_repo / "old.md").exists()
    assert (world.spec_repo / " a 1.md").read_text() == "mine\n"
    # With the clash cleared, the next edit goes through and is pushed.
    response = world.client.post("/api/spec/part", json=edit, headers=world.user())
    assert response.status_code == 200 and response.json()["committed"] is True, response.json()


def test_a_spec_edit_waits_for_the_checkout_to_be_on_the_deploy_branch(world: World) -> None:
    git(world.spec_repo, "switch", "-q", "-c", "elsewhere")
    row = block(world, "spec:ONE-2")
    response = world.client.post("/api/spec/part", json={"old": row["text"], "new": row["text"].replace("Could", "Should")}, headers=world.user())
    assert response.status_code == 409 and "is on elsewhere, not main" in response.json()["detail"]
    assert spec_text(world) == SPEC_TEXT


def test_part_edit_conflicts_when_the_text_moved(world: World) -> None:
    stale = "| ONE-1 | An older wording. | User | Should | Live | x | y |  |"
    response = world.client.post("/api/spec/part", json={"old": stale, "new": "anything"}, headers=world.user())
    assert response.status_code == 409
    assert spec_text(world) == SPEC_TEXT


def test_removing_a_list_item_and_an_agent_edit_without_stamps(world: World) -> None:
    client = TestClient(world.client.app, base_url=ORIGIN)
    response = client.post(
        "/api/spec/part", json={"old": "- First note.", "new": ""}, headers=world.agent("spec-keeper")
    )
    assert response.status_code == 200
    text = spec_text(world)
    assert "First note" not in text and "- Second note." in text
    assert "Sam edited" not in text
    assert commits(world)[0] == "Spec: agent:spec-keeper edited a list item under Notes (removed) on Cockpit"


def test_whole_edit_checks_the_version_and_names_what_changed(world: World) -> None:
    page = world.client.get("/api/spec").json()
    new_text = page["text"].replace("The tool does one thing.", "The tool does two things.")
    stale = world.client.put("/api/spec", json={"version": "0" * 16, "text": new_text}, headers=world.user())
    assert stale.status_code == 409
    response = world.client.put("/api/spec", json={"version": page["version"], "text": new_text}, headers=world.user())
    assert response.status_code == 200
    text = spec_text(world)
    assert text == new_text
    assert response.json()["version"] == spec.version(text)


def test_an_unchanged_edit_writes_nothing(world: World) -> None:
    before = commits(world)
    page = world.client.get("/api/spec").json()
    client = TestClient(world.client.app, base_url=ORIGIN)
    response = client.put("/api/spec", json={"version": page["version"], "text": page["text"]}, headers=world.agent())
    assert response.json()["changed"] is False
    whole = world.client.put("/api/spec", json={"version": page["version"], "text": page["text"]}, headers=world.user())
    assert whole.json()["changed"] is False
    row = block(world, "spec:ONE-1")
    part = world.client.post("/api/spec/part", json={"old": row["text"], "new": row["text"]}, headers=world.user())
    assert part.json()["changed"] is False
    assert commits(world) == before and spec_text(world) == SPEC_TEXT


def test_a_failed_commit_keeps_the_edit_and_says_so(world: World) -> None:
    lock = world.spec_repo / ".git" / "index.lock"
    lock.write_text("")
    row = block(world, "spec:ONE-2")
    response = world.client.post("/api/spec/part", json={"old": row["text"], "new": row["text"].replace("Could", "Should")}, headers=world.user())
    assert response.status_code == 200
    assert response.json()["committed"] is False and "index.lock" in response.json()["commit_error"]
    assert "| Should |" in next(line for line in spec_text(world).splitlines() if line.startswith("| ONE-2"))
