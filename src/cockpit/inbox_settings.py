"""Inbox settings (SPEC UI-70): how the sweeper ranks the user's work, and what it checks for new work.

Each is one free text the user writes on the page. Cockpit's own text for each lives here, in code, so an improvement
to it reaches every user who has not written their own; the database (kv `inbox_settings`) keeps only a text the user
changed. A blank text gives Cockpit's back. The sweeper reads both with `cockpit inbox-settings` at the start of each
sweep and follows them.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from cockpit import db, store

KEY = "inbox_settings"
PARTS = ("rules", "sources")
TEXT_CHARS = 6000

# How to rank the user's work in general, in the user's voice: the sweeper weighs these together for a common-sense
# order.
RULES = (
    "- Urgent first: steps on urgent or high items, production problems and anything due today go above everything "
    "else of similar size.\n"
    "- Answers I wait for go near the top: a result or answer to something I asked or added, a step an agent "
    "returned with its reply, and a short question a teammate waits on. They are quick and someone is waiting.\n"
    "- Quick before long: a glance, a one-press answer, an approval or a merge goes above a long review or design "
    "choice, also on my first priority. A long step leads only when it is urgent or I am already in the middle of "
    "it.\n"
    "- Finish steps high: confirming that finished work is done takes a moment and closes work I know.\n"
    "- The morning briefing goes at the top, below only a production problem.\n"
    "- My priorities: among steps of similar urgency and size, work on one of my priorities goes first, a higher "
    "priority before a lower one. Weigh them with the rules above, not over them.\n"
    "- Near done and fresh in mind: the last step before work ships or closes, on work I put a lot of time into, "
    "goes first among its priority's steps. Work from today is still in my mind.\n"
    "- Low priority last: steps on low-priority or set-aside items go below the rest. Work nobody looked at for "
    "days may rise a little so it does not vanish, once it is checked that it still holds.\n"
    "- Cockpit changes go below work on my priorities, unless a priority names Cockpit. A failure that stops me "
    "using the page counts as a production problem."
)

# What the sweeper checks regularly for new work, in the user's voice.
SOURCES = (
    "- GitHub: open PRs assigned to me, PRs that ask for my review, and my own drafts; new reviews, review threads,"
    " comments and failing CI on my PRs; open issues assigned to me.\n"
    "- Linear: my notifications from the last three days, and tickets assigned to me that are in progress, in the "
    "current cycle, urgent or high.\n"
    "- Slack: messages from the last three days that mention me or are sent to me, ask something, and have no reply"
    " from me; and messages I saved for later, each as a task of its own.\n"
    "- Notion: comments, mentions and review requests for me from the last three days."
)

DEFAULTS = {"rules": RULES, "sources": SOURCES}


def get(conn: sqlite3.Connection) -> dict[str, dict[str, str]]:
    """Both texts as the user sees them, the user's own where they wrote one, each with Cockpit's text beside it."""
    stored = db.kv_get(conn, KEY) or {}
    return {part: {"text": stored.get(part) or DEFAULTS[part], "default_text": DEFAULTS[part]} for part in PARTS}


def put(conn: sqlite3.Connection, texts: dict[str, str]) -> dict[str, dict[str, str]]:
    """Replace both texts. A blank text, or Cockpit's own, stores nothing, so the part follows Cockpit's text."""
    stored: dict[str, Any] = {}
    for part in PARTS:
        text = texts[part].strip()
        if len(text) > TEXT_CHARS:
            raise store.Invalid(f"each text is at most {TEXT_CHARS} characters")
        if text and text != DEFAULTS[part]:
            stored[part] = text
    with db.transaction(conn):
        db.kv_set(conn, KEY, stored)
    return get(conn)


def as_text(conn: sqlite3.Connection, user: str) -> str:
    """Both texts as the sweeper reads them, under a heading each."""
    shown = get(conn)
    text = (f"## How to rank {user}'s work\n\n{shown['rules']['text']}\n\n"
            f"## What to check for new work\n\nCheck these for work that needs {user}:\n\n{shown['sources']['text']}")
    return store.defused(text)
