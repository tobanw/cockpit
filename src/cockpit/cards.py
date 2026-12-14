"""What a step card shows beyond the step's own text, worked out as the page reads it.

A card that comes back (SPEC NEXT-73): the user's last message names the version of the card they answered, so the
page can show what is new and fold away what they read. A card whose session or title has gone stale (SPEC NEXT-74):
the page offers a rename or a fresh session, one press each.
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from cockpit import db, render, store
from cockpit.config import user_name

# A session holding this much context, or this many of the user's messages, gets a suggestion to start afresh.
FRESH_SESSION_TOKENS = 140_000
FRESH_SESSION_EXCHANGES = 8
# The most of the user's own message a fresh session's brief repeats.
BRIEF_QUOTE_CHARS = 1500
STEP_GROUPS = ("queue", "ready_next", "snoozed", "with_agents")


def enrich(conn: sqlite3.Connection, state: dict[str, Any]) -> None:
    """Add `returned`, `suggest` and `fresh_context` to each open step of the page's state. Runs after each step has
    its `target` and `cache`."""
    steps = [step for group in STEP_GROUPS for step in state[group]]
    if not steps:
        return
    refs = store.mention_refs(conn)
    revisions = dict(conn.execute("SELECT id, revision FROM item_pages").fetchall())
    replies = _last_replies(conn, [step["id"] for step in steps])
    for step in steps:
        message = replies.get(step["id"])
        step["returned"] = message and _returned(conn, step, message, revisions, refs)
        step["suggest"] = _suggestions(conn, step)
        step["fresh_context"] = fresh_context(step, message)


def _last_replies(conn: sqlite3.Connection, step_ids: list[int]) -> dict[int, dict[str, Any]]:
    """By card, the user's latest message sent from it, with the card's version they sent it from."""
    marks = ", ".join("?" for _ in step_ids)
    rows = conn.execute(
        f"SELECT step_id, text, created_at, step_version FROM messages WHERE step_id IN ({marks}) AND author = 'user'"
        " AND step_version IS NOT NULL AND state IN ('queued', 'sending', 'sent') AND dismissed_at IS NULL ORDER BY id",
        step_ids,
    ).fetchall()
    return {row["step_id"]: db.row(row) for row in rows}


def _returned(
    conn: sqlite3.Connection, step: dict[str, Any], message: dict[str, Any], revisions: dict[int, int], refs: render.Refs
) -> dict[str, Any] | None:
    """None unless an agent wrote this card after the version the user answered."""
    newer = conn.execute(
        "SELECT 1 FROM step_versions WHERE step_id = ? AND actor != 'user' AND id > ?",
        (step["id"], message["step_version"]),
    ).fetchone()
    previous = db.row(conn.execute("SELECT * FROM step_versions WHERE id = ?", (message["step_version"],)).fetchone())
    if not newer or previous is None:
        return None
    brief, before = step.get("brief") or {}, previous.get("brief") or {}
    unchanged = {field: brief.get(field, "") == before.get(field, "") for field in ("what", "recommendation", "why")}
    unchanged["body"] = step["body"] == previous["body"]
    unchanged["draft"] = step["draft"] == previous["draft"]
    # `since_last` counts only when written for this return: one left from an earlier turn is old news.
    since = brief.get("since_last", "")
    if since == before.get("since_last", ""):
        since, written = "", message["created_at"]
    else:
        # The first version that holds this recap: later notes tell what changed after it.
        written = next(
            (row["at"] for row in conn.execute(
                "SELECT at, brief FROM step_versions WHERE step_id = ? AND id > ? ORDER BY id",
                (step["id"], message["step_version"]),
            ) if (json.loads(row["brief"] or "null") or {}).get("since_last") == since),
            step["updated_at"],
        )
    notes = conn.execute(
        "SELECT note FROM step_changes WHERE step_id = ? AND at > ? AND note != '' ORDER BY id", (step["id"], written)
    ).fetchall()
    since = "\n\n".join(dict.fromkeys(part for part in [since, *(note["note"] for note in notes)] if part))
    return {
        "at": message["created_at"],
        "asked": message["text"],
        "since_html": render.markdown_html(since, refs) if since else "",
        "unchanged": unchanged,
        "details": _compare_details(step["details"], previous["details"] or []),
        "previous": {
            "ask_html": render.markdown_inline_html(previous["ask"], refs),
            "brief_html": store.brief_html(before, revisions, refs),
            "body_html": render.step_markdown_html(previous["body"], revisions, refs),
            "details": store.rendered_details(previous["details"] or [], revisions, refs),
            "draft_html": render.markdown_html(previous["draft"], render.NO_REFS),
        },
    }


def _flat_details(details: list[dict[str, Any]], path: str = "") -> list[tuple[str, dict[str, Any]]]:
    flat = []
    for index, detail in enumerate(details):
        at = f"{path}.{index}" if path else str(index)
        flat.append((at, detail))
        flat.extend(_flat_details(detail.get("children") or [], at))
    return flat


def _fingerprint(detail: dict[str, Any]) -> str:
    children = [_fingerprint(child) for child in detail.get("children") or []]
    return json.dumps([detail["title"], detail.get("body") or "", children])


def _compare_details(now: list[dict[str, Any]], before: list[dict[str, Any]]) -> dict[str, str]:
    """Each section of `now` by its place (`0`, `0.1`): "read" when the user saw it whole, "updated" when they saw
    one of that title that differs, "new" otherwise."""
    seen = {_fingerprint(detail) for _, detail in _flat_details(before)}
    titles = {detail["title"] for _, detail in _flat_details(before)}
    return {
        path: "read" if _fingerprint(detail) in seen else "updated" if detail["title"] in titles else "new"
        for path, detail in _flat_details(now)
    }


def _suggestions(conn: sqlite3.Connection, step: dict[str, Any]) -> dict[str, Any]:
    """The rename and the fresh session the card offers, each None when there is none or the user turned it down."""
    dismissed = set(step.get("dismissed_suggestions") or [])
    title = (step.get("suggested_title") or {}).get("title", "")
    if not title or title == step["item"]["title"] or f"title:{title}" in dismissed:
        title = None
    session = None
    target = step.get("target")
    if target and not target["is_sweep"] and not target["standing"] and f"session:{target['session_id']}" not in dismissed:
        proposed = step.get("suggested_session")
        if proposed and proposed.get("session_id") == target["session_id"]:
            session = {"reason": proposed["reason"], "context": proposed["context"]}
        else:
            tokens = (step.get("cache") or {}).get("tokens") or 0
            sent = conn.execute(
                "SELECT COUNT(*) FROM messages WHERE item_id = ? AND session_id = ? AND author = 'user' AND state = 'sent'",
                (step["item_id"], target["session_id"]),
            ).fetchone()[0]
            reason = (
                f"The current session already holds {tokens // 1000}k tokens of context." if tokens >= FRESH_SESSION_TOKENS
                else f"The current session has had {sent} of your messages." if sent >= FRESH_SESSION_EXCHANGES
                else None
            )
            if reason:
                session = {"reason": reason, "context": None}
    return {"title": title, "session": session}


def fresh_context(step: dict[str, Any], message: dict[str, Any] | None) -> str:
    """The brief a fresh session starts from: what the task is, where it stands and what the user last said. The
    new session reads the rest from Cockpit."""
    item = step["item"]
    brief = step.get("brief") or {}
    lines = [
        f"Take over this task in a fresh session: {item['title']}.",
        "",
        f"Read `cockpit item get {step['item_id']}` for its history. This brief replaces the earlier conversation.",
        "",
    ]
    stands = item.get("agent_summary") or item.get("summary")
    if stands:
        lines += [f"Where it stands: {stands}", ""]
    lines.append(f"Open card (step {step['id']}): {step['ask']}")
    lines += [
        f"{label}: {brief[field]}"
        for field, label in (("what", "What"), ("recommendation", "Recommendation"), ("why", "Why"))
        if brief.get(field)
    ]
    links = [link["url"] for link in [*(step.get("core_links") or []), *(item.get("links") or [])]]
    if links:
        lines += ["", "Links: " + " ".join(dict.fromkeys(links))]
    if message:
        words = message["text"]
        if len(words) > BRIEF_QUOTE_CHARS:
            words = words[:BRIEF_QUOTE_CHARS - 1] + "…"
        lines += ["", f"{user_name()} wrote earlier:", store.defused(words)]
    return "\n".join(lines)
