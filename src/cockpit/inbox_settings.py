"""Inbox settings (SPEC UI-70): how the sweeper ranks the user's work, and what it checks for new work.

Each part is a list of sections, each a title, a text and whether it is on. The default sections live here, in code,
so an improvement to one reaches every user who has not changed it; the database (kv `inbox_settings`) keeps only the
user's changes: a default section's own text or its switch, and the sections the user added. The sweeper reads them
all with `cockpit inbox-settings` at the start of each sweep and follows the ones that are on.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from cockpit import db, store

KEY = "inbox_settings"
PARTS = ("rules", "sources")
TITLE_CHARS = 80
TEXT_CHARS = 1500
OWN_MAX = 20

# How to rank the user's work in general: the sweeper weighs them together, in this order, for a common-sense order.
RULES: list[dict[str, str]] = [
    {"id": "urgent", "title": "Urgent first",
     "text": "Steps on items marked urgent or high, production problems, and anything due today go above everything"
             " else of similar size."},
    {"id": "waited-for", "title": "Answers you wait for, at once",
     "text": "A result or answer to a question or to-do you added, a step an agent returned with its reply, and a"
             " short question a teammate waits on go near the top: they are quick and someone is waiting."},
    {"id": "quick", "title": "Quick before long",
     "text": "A glance, a one-press answer, an approval or a merge goes above a long review or design choice, also on"
             " your first priority. A long step leads only when it is urgent or you are already in the middle of it."},
    {"id": "finish", "title": "Finish steps high",
     "text": "Confirming that finished work is done takes a moment and closes work you know, so it goes near the top."},
    {"id": "briefing", "title": "The morning briefing at the top",
     "text": "The day's briefing on your team goes above everything but a production problem."},
    {"id": "priorities", "title": "Your priorities",
     "text": "Among steps of similar urgency and size, work that moves one of your priorities goes first, a higher"
             " priority before a lower one. They are weighed with the rules above, not over them."},
    {"id": "fresh", "title": "Near done and fresh in mind",
     "text": "The last step before work ships or closes, on work you put a lot of time into, goes first among its"
             " priority's steps. Work from today is still in your mind."},
    {"id": "low", "title": "Low priority last",
     "text": "Steps on low-priority or set-aside items go below the rest. Work nobody looked at for days may rise a"
             " little so it does not vanish, after checking that it still holds."},
    {"id": "cockpit", "title": "Cockpit changes below your work",
     "text": "Plans, fixes and spec work on Cockpit itself go below work on your priorities, unless a priority names"
             " Cockpit. A failure that stops you using the page ranks as a production problem."},
]

# What the sweeper checks regularly for new work.
SOURCES: list[dict[str, str]] = [
    {"id": "github-prs", "title": "GitHub: PRs for you",
     "text": "Open PRs assigned to you, PRs that ask for your review, and your own drafts."},
    {"id": "github-comments", "title": "GitHub: comments on your PRs",
     "text": "New reviews, review threads and comments on your PRs, and failing CI on them."},
    {"id": "github-issues", "title": "GitHub: issues assigned to you",
     "text": "Open issues assigned to you."},
    {"id": "linear", "title": "Linear",
     "text": "Your notifications from the last three days, and tickets assigned to you that are in progress, in the"
             " current cycle, urgent or high."},
    {"id": "slack-mentions", "title": "Slack: mentions and direct messages",
     "text": "Messages from the last three days that mention you or are sent to you, ask something, and have no reply"
             " from you."},
    {"id": "slack-saved", "title": "Slack: saved messages",
     "text": "Messages you saved for later, each as a task of its own."},
    {"id": "notion", "title": "Notion",
     "text": "Comments, mentions and review requests for you from the last three days."},
]

DEFAULTS = {"rules": RULES, "sources": SOURCES}


def _stored(conn: sqlite3.Connection) -> dict[str, Any]:
    return db.kv_get(conn, KEY) or {"changed": {}, "own": {"rules": [], "sources": []}}


def get(conn: sqlite3.Connection) -> dict[str, list[dict[str, Any]]]:
    """Both parts as the user sees them: the default sections, with the user's changes, then the user's own."""
    stored = _stored(conn)
    shown: dict[str, list[dict[str, Any]]] = {}
    for part in PARTS:
        sections = []
        for default in DEFAULTS[part]:
            change = stored["changed"].get(f"{part}:{default['id']}", {})
            sections.append({
                "id": default["id"], "title": default["title"], "text": change.get("text", default["text"]),
                "on": change.get("on", True), "default": True, "default_text": default["text"],
            })
        sections += [own | {"default": False, "default_text": None} for own in stored["own"][part]]
        shown[part] = sections
    return shown


def _clean(section: dict[str, Any]) -> tuple[str, str]:
    title = str(section.get("title", "")).strip()
    text = str(section.get("text", "")).strip()
    if len(title) > TITLE_CHARS:
        raise store.Invalid(f"a section's title is at most {TITLE_CHARS} characters")
    if len(text) > TEXT_CHARS:
        raise store.Invalid(f"a section's text is at most {TEXT_CHARS} characters")
    return title, text


def put(conn: sqlite3.Connection, settings: dict[str, list[dict[str, Any]]]) -> dict[str, list[dict[str, Any]]]:
    """Replace both parts with the user's lists. A default section is matched by its id and keeps its title; a blank
    text gives it its default text back. A section of the user's own needs a title and a text; one the list leaves
    out is gone."""
    changed: dict[str, dict[str, Any]] = {}
    own: dict[str, list[dict[str, Any]]] = {}
    for part in PARTS:
        defaults = {default["id"]: default for default in DEFAULTS[part]}
        own[part] = []
        for index, section in enumerate(settings.get(part, [])):
            _, text = _clean(section)
            on = bool(section.get("on", True))
            default = defaults.get(str(section.get("id", "")))
            if default is not None:
                change: dict[str, Any] = {}
                if text and text != default["text"]:
                    change["text"] = text
                if not on:
                    change["on"] = False
                if change:
                    changed[f"{part}:{default['id']}"] = change
                continue
            title, text = _clean(section)
            if not title or not text:
                raise store.Invalid("a section of your own needs a title and a text")
            own[part].append({"id": f"own-{index + 1}", "title": title, "text": text, "on": on})
        if len(own[part]) > OWN_MAX:
            raise store.Invalid(f"at most {OWN_MAX} sections of your own in each part")
    with db.transaction(conn):
        db.kv_set(conn, KEY, {"changed": changed, "own": own})
    return get(conn)


def as_text(conn: sqlite3.Connection, user: str) -> str:
    """Both parts as the sweeper reads them: the sections that are on, and a line naming the ones turned off."""
    shown = get(conn)
    heads = {
        "rules": f"## How to rank {user}'s work\n\nWeigh these together, in this order, for a common-sense order:",
        "sources": f"## What to check for new work\n\nCheck each of these for work that needs {user}:",
    }
    lines: list[str] = []
    for part in PARTS:
        lines += [heads[part], ""]
        on = [section for section in shown[part] if section["on"]]
        off = [section["title"] for section in shown[part] if not section["on"]]
        lines += [f"{index}. **{section['title']}.** {section['text']}" for index, section in enumerate(on, start=1)]
        if off:
            lines += ["", f"{user} turned these off; leave them out: {'; '.join(off)}."]
        lines.append("")
    return store.defused("\n".join(lines).rstrip() + "\n")
