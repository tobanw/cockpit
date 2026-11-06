from __future__ import annotations

import json
import subprocess

from cockpit import stages, wakes

REPO = "Keeper-Dating/algo"


def merge(base: str, commit: str, *carriers: stages.Carrier) -> stages.Merge:
    return stages.Merge(base, commit, "2026-11-01T01:48:05Z", tuple(carriers))


def test_a_pull_request_reaches_a_stage_by_promotion_or_by_a_pull_request_that_names_it() -> None:
    on = {("staging", "a1"), ("prod", "c3")}

    def holds(repo: str, branch: str, commit: str) -> bool:
        return (branch, commit) in on

    # A promotion: staging holds the merge commit, prod does not.
    assert stages.reached(REPO, merge("dev", "a1"), holds) == stages.Reached("staging", "", "")
    # A cherry-pick into staging names it; prod holds the cherry-pick's own merge commit.
    picked = stages.Carrier(2220, "staging", "c3", "2026-11-03T00:37:33Z")
    assert stages.reached(REPO, merge("dev", "b2", picked), holds) == stages.Reached("prod", "#2220", "")
    # A later pull request into dev that names it carries nothing on.
    follow_up = stages.Carrier(2222, "dev", "c3", "2026-11-02T05:21:49Z")
    assert stages.reached(REPO, merge("dev", "b2", follow_up), holds) == stages.Reached("dev", "", "2026-11-01T01:48:05Z")


def test_each_later_stage_is_checked_on_its_own_furthest_first() -> None:
    # A cherry-pick straight into prod, with nothing on staging.
    to_prod = stages.Carrier(31, "prod", "p1", "2026-11-04T01:00:00Z")
    assert stages.reached(REPO, merge("dev", "a1", to_prod), lambda r, b, c: False).stage == "prod"
    # Prod holds the merge commit; staging does not.
    assert stages.reached(REPO, merge("dev", "a1"), lambda r, b, c: b == "prod") == stages.Reached("prod", "", "")
    # A pull request into a feature branch is not on dev until a stage branch holds it.
    feature = stages.Merge("feature/scatter", "f1", "2026-11-01T01:48:05Z", ())
    assert stages.reached(REPO, feature, lambda r, b, c: False) is None
    assert stages.reached(REPO, feature, lambda r, b, c: b == "staging").stage == "staging"
    # No merge commit from GitHub: only the carriers count, and a carrier without one still names its stage.
    bare = stages.Merge("dev", "", "2026-11-01T01:48:05Z", ())
    assert stages.reached(REPO, bare, lambda r, b, c: True).stage == "dev"
    picked = stages.Carrier(2220, "staging", "", "2026-11-03T00:37:33Z")
    assert stages.reached(REPO, merge("dev", "a1", picked), lambda r, b, c: c == "").stage == "staging"


def test_a_feature_branch_merge_waits_until_a_stage_holds_it() -> None:
    feature = merge("feature/billing", "a1")
    ref = f"{REPO}#2209"
    check = {"kind": "reached", "stage": "dev", "pulls": ["https://github.com/Keeper-Dating/algo/pull/2209"]}
    asked: list[tuple[str, str, str]] = []

    def absent(repo: str, branch: str, commit: str) -> bool:
        asked.append((repo, branch, commit))
        return False

    reached = wakes.reacher(lambda ref: feature, absent)
    assert not wakes.holds(check, reached)
    assert not wakes.holds(check, reached)
    assert asked == [(REPO, branch, "a1") for branch in reversed(stages.STAGES)]
    for stage in stages.STAGES:
        reached = wakes.reacher(lambda ref: feature, lambda repo, branch, commit, stage=stage: branch == stage)
        assert reached(ref) == stage
        assert wakes.holds(check, reached)


def answer(stage_branches: bool, merge_commit: dict | None) -> str:
    refs = {stage: ({"name": stage} if stage_branches else None) for stage in stages.STAGES}
    pull = {"__typename": "PullRequest", "merged": True, "mergedAt": "2026-11-01T01:48:05Z", "baseRefName": "dev",
            "mergeCommit": merge_commit, "timelineItems": {"nodes": []}}
    return json.dumps(refs | {"issueOrPullRequest": pull})


def test_only_repositories_with_all_three_stage_branches_count(monkeypatch) -> None:
    replies: list[str] = []
    monkeypatch.setattr(stages, "_gh", lambda args: subprocess.CompletedProcess(args, 0, stdout=replies.pop(0), stderr=""))
    replies.append(answer(False, {"oid": "a1"}))
    assert stages.ask_merge(f"{REPO}#1") is None
    replies.append(answer(True, None))
    assert stages.ask_merge(f"{REPO}#1") == stages.Merge("dev", "", "2026-11-01T01:48:05Z", ())
    replies.append(answer(True, {"oid": "a1"}))
    assert stages.ask_merge(f"{REPO}#1") == stages.Merge("dev", "a1", "2026-11-01T01:48:05Z", ())
