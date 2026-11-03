"""Ideas for the user's next step (SPEC NEXT-45): a short list the sweeper prepares of work the user could start
when nothing waits for them. While Inbox holds no step, the ideas fill it, one on the card as a step; Start turns an
idea into a to-do whose session starts at once, as Add does, and Not now takes it off the list.

The sweeper replaces the whole list with each put, as puts replace lists elsewhere. An idea whose text matches one
already listed keeps its id, so a put that repeats it leaves the user's view of it alone. The ideas the user started
or put aside stay listed for the sweeper (`listing`), and a put leaves out any of them: a put the sweeper prepared
before the user's press would otherwise bring the idea back.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from cockpit import db, patterns
from cockpit.store import Invalid, NotFound

IDEAS_KEY = "ideas"
SET_ASIDE_KEY = "ideas_set_aside"
# More than a few ideas is a list to read, not a choice to make at a glance.
MAX_IDEAS = 5
# How many put-aside ideas the sweeper still sees.
SET_ASIDE_KEPT = 40
TEXT_CHARS = 120
WHY_CHARS = 300


def _stored(conn: sqlite3.Connection) -> dict[str, Any]:
    return db.kv_get(conn, IDEAS_KEY) or {"ideas": [], "put_at": None, "put_by": None, "next_id": 1}


def shown(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    """The ideas the page shows, in the sweeper's order."""
    return _stored(conn)["ideas"]


def listing(conn: sqlite3.Connection) -> dict[str, Any]:
    """The list as the sweeper reads it: the ideas, when and by whom they were put, and the ideas the user put
    aside or started, newest first."""
    stored = _stored(conn)
    return {
        "ideas": stored["ideas"],
        "put_at": stored["put_at"],
        "put_by": stored["put_by"],
        "set_aside": db.kv_get(conn, SET_ASIDE_KEY) or [],
    }


def put(conn: sqlite3.Connection, ideas: list[dict[str, str]], actor: str) -> dict[str, Any]:
    """Replace the list with `ideas`, each {text, why, project}: `text` is what the user would start, in the
    words of a to-do; `why` says why now; `project` names the checkout its session starts in, "" for the
    checkouts folder itself. Leaves out ideas the user already started or put aside, named in the listing's
    `left_out`. Returns the listing."""
    if len(ideas) > MAX_IDEAS:
        raise Invalid(f"at most {MAX_IDEAS} ideas; keep the best ones")
    texts = [" ".join(idea["text"].split()) for idea in ideas]
    for text, idea in zip(texts, ideas, strict=True):
        if not text:
            raise Invalid("an idea's text is empty")
        if len(text) > TEXT_CHARS:
            raise Invalid(f"an idea's text is over {TEXT_CHARS} characters: {text[:60]}…")
        if len(idea["why"]) > WHY_CHARS:
            raise Invalid(f"an idea's why is over {WHY_CHARS} characters: {text[:60]}…")
    if len(set(texts)) != len(texts):
        raise Invalid("two ideas have the same text")
    with db.transaction(conn):
        stored = _stored(conn)
        known = {idea["text"]: idea["id"] for idea in stored["ideas"]}
        taken = {entry["text"] for entry in db.kv_get(conn, SET_ASIDE_KEY) or []}
        next_id = stored["next_id"]
        listed = []
        for text, idea in zip(texts, ideas, strict=True):
            if text in taken:
                continue
            idea_id = known.get(text)
            if idea_id is None:
                idea_id, next_id = next_id, next_id + 1
            listed.append({"id": idea_id, "text": text, "why": idea["why"].strip(), "project": idea["project"]})
        db.kv_set(conn, IDEAS_KEY, {"ideas": listed, "put_at": db.now_iso(), "put_by": actor, "next_id": next_id})
    return listing(conn) | {"left_out": [text for text in texts if text in taken]}


def take(conn: sqlite3.Connection, idea_id: int, how: str) -> dict[str, Any]:
    """The user's Start ("started") or Not now ("set aside") on an idea: it leaves the list and joins the ones the
    sweeper does not offer again. Returns the idea."""
    with db.transaction(conn):
        stored = _stored(conn)
        idea = next((idea for idea in stored["ideas"] if idea["id"] == idea_id), None)
        if idea is None:
            raise NotFound(f"no idea {idea_id}; the sweeper may have replaced the list")
        db.kv_set(conn, IDEAS_KEY, stored | {"ideas": [one for one in stored["ideas"] if one["id"] != idea_id]})
        aside = [{"text": idea["text"], "how": how, "at": db.now_iso()}, *(db.kv_get(conn, SET_ASIDE_KEY) or [])]
        db.kv_set(conn, SET_ASIDE_KEY, aside[:SET_ASIDE_KEPT])
        patterns.record(conn, f"idea.{how.replace(' ', '_')}", "user", None, None, None, {"text": idea["text"]})
    return idea
