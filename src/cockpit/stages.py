"""Changes reaching staging and prod wake their item's session (SPEC STATE-6).

A repository that releases in stages has the branches `dev`, `staging` and `prod`; a pull request merged into one of
them is on that stage. It is on a later stage when the branch holds its merge commit (a promotion such as "dev ->
staging"), or when a pull request into that branch names it and merged (a cherry-pick such as "Attraction Scatter
changes to staging (cherry-picks of #2209, #2210)"), or holds the merge commit of such a pull request.

Every CHECK_SECONDS Cockpit looks at each open item that names merged pull requests in such repositories. The item
is on the stage all of them reached. When that stage is staging or prod and the item still shows an earlier one,
Cockpit moves the item there and asks its session, as a message from Cockpit itself, to check the change there and
give the user the next step. With no session on the item, a new session starts in the repository's checkout. Each
(item, stage) is announced once (`stage_arrivals`). A pull request on prod stays there, so Cockpit stops asking
about it (`pull_stages`).

The user, 2026-11-03 (to-do 503): "I think something went wrong my changes moved to staging but I never got steps
about it to do the next steps, cockpit should be way more proactive at creating next steps for me".
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from cockpit import db, github, store

log = logging.getLogger(__name__)

CHECK_SECONDS = 600
TIMEOUT_SECONDS = 30
RETRY_AFTER = timedelta(hours=1)
# The release stages, each a branch of the same name, in the order a change goes through them.
STAGES = ("dev", "staging", "prod")
# Item stages before a change ships, in order; an item at one of these whose changes reached a later stage moves.
ITEM_ORDER = (None, "planning", "building", "review", "dev", "staging", "prod")
PULL_URL = re.compile(r"^https://github\.com/([\w.-]+/[\w.-]+)/pull/(\d+)(?:[/?#]|$)")
MERGE_QUERY = (
    "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) {"
    ' dev: ref(qualifiedName: "refs/heads/dev") { name } staging: ref(qualifiedName: "refs/heads/staging") { name }'
    ' prod: ref(qualifiedName: "refs/heads/prod") { name }'
    " issueOrPullRequest(number: $number) { __typename ... on PullRequest { merged mergedAt baseRefName"
    " mergeCommit { oid } timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: 100) { nodes {"
    " ... on CrossReferencedEvent { source { __typename ... on PullRequest { number merged mergedAt baseRefName"
    " mergeCommit { oid } repository { nameWithOwner } } } } } } } } } }"
)


@dataclass(frozen=True)
class Carrier:
    """A merged pull request into a stage branch of the same repository that names another one."""

    number: int
    base: str
    commit: str
    merged_at: str


@dataclass(frozen=True)
class Merge:
    """A merged pull request in a repository that releases in stages, with the merged pull requests into its stage
    branches that name it. `base` may be another branch, such as a feature branch; `commit` is "" when GitHub
    gives no merge commit."""

    base: str
    commit: str
    merged_at: str
    carriers: tuple[Carrier, ...]


@dataclass(frozen=True)
class Reached:
    """The furthest stage a pull request reached, and how: `via` names the pull request that carried it there, or
    is "" when the branch holds its own merge commit or it merged there itself."""

    stage: str
    via: str
    at: str


class GitHubError(Exception):
    """GitHub did not answer."""


def _gh(args: list[str]) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            ["gh", *args], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=TIMEOUT_SECONDS, check=False
        )
    except subprocess.TimeoutExpired as exc:
        raise GitHubError(f"gh took over {TIMEOUT_SECONDS} s") from exc
    except OSError as exc:
        raise GitHubError(f"gh did not start: {exc}") from exc


def ask_merge(ref: str) -> Merge | None:
    """GitHub's answer for `ref` (`owner/repo#number`): None unless it is a pull request merged into a stage branch."""
    repo, number = ref.split("#")
    owner, name = repo.split("/")
    result = _gh([
        "api", "graphql", "-f", f"query={MERGE_QUERY}", "-f", f"owner={owner}", "-f", f"repo={name}",
        "-F", f"number={number}", "--jq", ".data.repository",
    ])
    if result.returncode != 0:
        raise GitHubError(" ".join(result.stderr.split()) or f"gh exited with {result.returncode}")
    try:
        answer = json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise GitHubError(f"gh answered no JSON: {result.stdout[:200]!r}") from exc
    if not isinstance(answer, dict) or not isinstance(answer.get("issueOrPullRequest"), dict):
        raise GitHubError(f"GitHub knows no issue or pull request {ref}")
    if not all(answer.get(stage) for stage in STAGES):
        return None
    answer = answer["issueOrPullRequest"]
    if answer.get("__typename") != "PullRequest" or not answer["merged"]:
        return None
    carriers = []
    for node in answer["timelineItems"]["nodes"]:
        source = (node or {}).get("source") or {}
        if (
            source.get("__typename") == "PullRequest" and source["merged"] and source["baseRefName"] in STAGES
            and source["repository"]["nameWithOwner"].casefold() == repo.casefold()
        ):
            commit = (source.get("mergeCommit") or {}).get("oid", "")
            carriers.append(Carrier(source["number"], source["baseRefName"], commit, source["mergedAt"]))
    own = (answer.get("mergeCommit") or {}).get("oid", "")
    return Merge(answer["baseRefName"], own, answer["mergedAt"], tuple(carriers))


def ask_holds(repo: str, branch: str, commit: str) -> bool:
    """Whether `branch` of `repo` holds `commit`."""
    result = _gh(["api", f"repos/{repo}/compare/{branch}...{commit}", "--jq", ".status"])
    if result.returncode != 0:
        raise GitHubError(" ".join(result.stderr.split()) or f"gh exited with {result.returncode}")
    return result.stdout.strip() in ("behind", "identical")


def reached(repo: str, merge: Merge, holds: Callable[[str, str, str], bool]) -> Reached:
    """The furthest stage `merge` reached, asking about the furthest stage first. A pull request into another
    branch, such as a feature branch, counts as dev until a stage branch holds it."""
    staged = merge.base in STAGES
    start = STAGES.index(merge.base) if staged else 0
    # Only a pull request into a later stage carries the change on: a later one into the same stage may hold
    # other work.
    later = STAGES[start + 1:] if staged else STAGES
    for branch in reversed(later):
        named = next((carrier for carrier in merge.carriers if carrier.base == branch), None)
        if named is not None:
            return Reached(branch, f"#{named.number}", named.merged_at)
        commits = [(merge.commit, "")] if merge.commit else []
        commits += [
            (carrier.commit, f"#{carrier.number}") for carrier in merge.carriers
            if carrier.commit and carrier.base in later and STAGES.index(carrier.base) < STAGES.index(branch)
        ]
        held = next((via for commit, via in commits if holds(repo, branch, commit)), None)
        if held is not None:
            return Reached(branch, held, "")
    return Reached(STAGES[start], "", merge.merged_at)


def pull_refs(item: dict[str, Any]) -> list[str]:
    """Every pull request the item names, its `gh:` key first, as `owner/repo#number`."""
    refs = []
    match = github.GH_KEY.match(item["key"])
    if match:
        refs.append(f"{match[1]}#{match[2]}")
    for link in item["links"]:
        match = PULL_URL.match(link["url"])
        if match and f"{match[1]}#{match[2]}" not in refs:
            refs.append(f"{match[1]}#{match[2]}")
    return refs


@dataclass(frozen=True)
class Arrival:
    """An open item whose merged pull requests all reached `stage`, later than the item shows."""

    item: dict[str, Any]
    stage: str
    pulls: tuple[tuple[str, Reached], ...]


def arrivals(
    conn: sqlite3.Connection,
    ask: Callable[[str], Merge | None],
    holds: Callable[[str, str, str], bool],
    failed: dict[str, datetime],
    now: datetime,
) -> list[Arrival]:
    """The open items whose changes reached staging or prod since Cockpit last announced it."""
    known = {
        record["ref"]: record["stage"] for record in conn.execute("SELECT ref, stage FROM pull_stages")
    }
    announced = {(record["item_id"], record["stage"]) for record in conn.execute("SELECT item_id, stage FROM stage_arrivals")}
    items = db.rows(conn.execute(
        "SELECT * FROM items WHERE archived = 0 AND (stage IS NULL OR stage != 'done') ORDER BY id"
    ).fetchall())
    # Each pull request and branch is asked about once a pass, however many items name it.
    answers: dict[str, Merge | None] = {}
    held: dict[tuple[str, str, str], bool] = {}

    def ask_once(ref: str) -> Merge | None:
        if ref not in answers:
            answers[ref] = ask(ref)
        return answers[ref]

    def holds_once(repo: str, branch: str, commit: str) -> bool:
        if (repo, branch, commit) not in held:
            held[(repo, branch, commit)] = holds(repo, branch, commit)
        return held[(repo, branch, commit)]

    found = []
    for item in items:
        if item["stage"] not in ITEM_ORDER:
            continue
        stages: list[tuple[str, Reached]] = []
        complete = True
        for ref in pull_refs(item):
            if known.get(ref) == "prod":
                stages.append((ref, Reached("prod", "", "")))
                continue
            if ref in failed and now - failed[ref] < RETRY_AFTER:
                complete = False
                break
            try:
                merge = ask_once(ref)
                result = None if merge is None else reached(ref.split("#")[0], merge, holds_once)
            except GitHubError as exc:
                failed[ref] = now
                log.error("asking GitHub which stage %s reached failed: %s", ref, exc)
                complete = False
                break
            failed.pop(ref, None)
            if result is None:
                continue
            if result.stage == "prod":
                known[ref] = "prod"
                conn.execute(
                    "INSERT OR REPLACE INTO pull_stages (ref, stage, checked_at) VALUES (?, 'prod', ?)",
                    (ref, f"{now:%Y-%m-%dT%H:%M:%SZ}"),
                )
            stages.append((ref, result))
        if not complete or not stages:
            continue
        stage = min((each.stage for _, each in stages), key=STAGES.index)
        if stage == "dev" or ITEM_ORDER.index(item["stage"]) >= ITEM_ORDER.index(stage):
            continue
        if (item["id"], stage) in announced:
            continue
        found.append(Arrival(item, stage, tuple(stages)))
    return found


def _label(ref: str) -> str:
    repo, number = ref.split("#")
    return f"[{repo.split('/')[1]}#{number}](https://github.com/{repo}/pull/{number})"


def message_text(arrival: Arrival, waits_on_session: bool) -> str:
    """What Cockpit tells the item's session: what reached the stage and how, and the next step it owes the user.
    `waits_on_session`: the item now waits on the session it goes to; a new session's UUID is not known yet."""
    lines = []
    for ref, each in arrival.pulls:
        if each.stage != arrival.stage:
            lines.append(f"- {_label(ref)} reached {each.stage}")
            continue
        how = f" in {_label(ref.split('#')[0] + each.via)}" if each.via else ""
        when = f", merged {each.at[:16].replace('T', ' ')} UTC" if each.at and each.via else ""
        lines.append(f"- {_label(ref)} is on {arrival.stage}{how}{when}")
    item = arrival.item
    if arrival.stage == "staging":
        next_move = (
            "Check the change on staging. Then, in this turn, give the user the next step on this item: a `try:` step"
            " with staging links when there is something to see or test there, or, when nothing on staging needs the"
            " user, `waiting_on` the prod release and a summary saying so. Then take this session out of `waiting_on`."
            " Once the check on staging passes, take the team's next step yourself: move the tickets to"
            " \"Staging - Ready for Prod\" and wait on the prod release; the task is done only on prod (SPEC STATE-7)."
        )
    else:
        next_move = (
            "Check the change on prod. Then, in this turn, move the tickets on as the team's process says for a change"
            " on prod (SPEC STATE-7), put the step the user owes (a `try:` step when the user still has something to"
            " check on prod, else the finish step, `complete`), and only then write the summary as the change in plain"
            " words and take this session out of `waiting_on`: Cockpit refuses a put that leaves the item on prod with"
            " no open step and nothing waiting (SPEC STATE-5)."
        )
    return (
        f"The changes of item {item['id']} ({item['title']}) reached {arrival.stage}:\n\n" + "\n".join(lines)
        + f"\n\nCockpit moved the item from stage {item['stage'] or 'none'} to {arrival.stage} and took the release out"
        " of `waiting_on`"
        + (
            ", and put this session there until the check is done." if waits_on_session
            else "."
        )
        + f" {next_move}"
        " If this item is not yours any more, or the change is not what reached the stage, say so in the summary"
        " and run `cockpit sweep request`."
    )


def announce(conn: sqlite3.Connection, arrival: Arrival, checkouts_dir: Path, now: datetime) -> int | None:
    """Move the item to its stage and queue the message to its session; returns the message's id, or None when the
    item changed while GitHub was asked: closed, moved on, or naming other pull requests."""
    with db.transaction(conn):
        item = store.get_item(conn, arrival.item["id"])
        if (
            item["archived"] or item["stage"] not in ITEM_ORDER
            or ITEM_ORDER.index(item["stage"]) >= ITEM_ORDER.index(arrival.stage)
            or set(pull_refs(item)) != set(pull_refs(arrival.item))
        ):
            return None
        session = store.target_session(conn, item["id"], None)
        if session is not None:
            target: dict[str, Any] = {"item_id": item["id"]}
        else:
            # No session on the item: one starts in the checkout of the first pull request's repository.
            repo = arrival.pulls[0][0].split("#")[0].split("/")[1]
            cwd = next((place for place in store.checkouts(checkouts_dir) if Path(place).name == repo), None)
            if cwd is None:
                log.error("no checkout of %s under %s; item %s's new session starts there", repo, checkouts_dir, item["id"])
                cwd = str(checkouts_dir)
            target = {"item_id": item["id"], "new_cwd": cwd}
        # The item waits on its session's check, so a move to prod does not set off the automatic finish step
        # (SPEC STATE-5) before the session wrote the summary and the step; the release it waited for has come.
        # A new session's UUID is not known yet: on prod the automatic finish step comes, and the message asks the
        # session to rewrite it.
        waits = [entry for entry in item["waiting_on"] if entry["kind"] != "release"]
        if session is not None:
            waits = [entry for entry in waits if entry["kind"] != "agent"] + [{"kind": "agent", "who": session}]
        store.upsert_item(conn, {"key": item["key"], "stage": arrival.stage, "waiting_on": waits}, "cockpit")
        message = store.create_message(conn, "cockpit", message_text(arrival, session is not None), target, checkouts_dir)
        conn.execute(
            "INSERT INTO stage_arrivals (item_id, stage, pulls, message_id, noticed_at) VALUES (?, ?, ?, ?, ?)",
            (item["id"], arrival.stage, json.dumps([ref for ref, _ in arrival.pulls]), message["id"], f"{now:%Y-%m-%dT%H:%M:%SZ}"),
        )
    return message["id"]


def check_once(
    conn: sqlite3.Connection,
    ask: Callable[[str], Merge | None],
    holds: Callable[[str, str, str], bool],
    failed: dict[str, datetime],
    checkouts_dir: Path,
    now: datetime,
) -> list[int]:
    """Announce each arrival (`arrivals`); returns the messages to deliver."""
    sent = []
    for arrival in arrivals(conn, ask, holds, failed, now):
        # One item's failure, such as a locked database, leaves the other items' messages to be delivered.
        try:
            message_id = announce(conn, arrival, checkouts_dir, now)
        except Exception:
            log.exception("telling item %s's session its changes reached %s failed", arrival.item["id"], arrival.stage)
            continue
        if message_id is not None:
            sent.append(message_id)
    return sent
