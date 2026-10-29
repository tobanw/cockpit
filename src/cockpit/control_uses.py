"""Which controls the user presses and which hover texts they stop on (SPEC UI-46).

The page's uses.js names each control by where it sits and what it says, and sends counts in batches. A
control the page showed on a day counts as seen once that day, so the report can name the controls that
are on the page but never pressed.
"""

from __future__ import annotations

import sqlite3
from datetime import UTC, datetime, timedelta
from typing import Any

from cockpit import db

KINDS = ("press", "hover", "seen")


def record(conn: sqlite3.Connection, page: str, uses: list[dict[str, Any]], day: str) -> int:
    with db.transaction(conn):
        for use in uses:
            count = 1 if use["kind"] == "seen" else use["count"]
            conn.execute(
                "INSERT INTO control_uses (day, page, control, kind, count, sample) VALUES (?, ?, ?, ?, ?, ?)"
                " ON CONFLICT (day, page, control, kind) DO UPDATE SET"
                " count = CASE WHEN excluded.kind = 'seen' THEN 1 ELSE count + excluded.count END,"
                " sample = excluded.sample",
                (day, page, use["control"], use["kind"], count, use["sample"]),
            )
    return len(uses)


def report(conn: sqlite3.Connection, days: int, now: datetime) -> dict[str, Any]:
    """Per page and control: presses, hover stops, days seen, the last label, over the last `days` days."""
    since = (now.astimezone(UTC) - timedelta(days=days - 1)).strftime("%Y-%m-%d")
    records = conn.execute(
        "SELECT page, control, kind, SUM(count) AS total, MAX(sample) AS sample, MIN(day) AS first_day"
        " FROM control_uses WHERE day >= ? GROUP BY page, control, kind",
        (since,),
    ).fetchall()
    controls: dict[tuple[str, str], dict[str, Any]] = {}
    for record_ in records:
        key = (record_["page"], record_["control"])
        entry = controls.setdefault(
            key, {"page": key[0], "control": key[1], "press": 0, "hover": 0, "seen": 0, "sample": "", "since": ""}
        )
        entry[record_["kind"]] = record_["total"]
        entry["sample"] = entry["sample"] or record_["sample"]
        entry["since"] = min(filter(None, [entry["since"], record_["first_day"]]))
    first = conn.execute("SELECT MIN(day) FROM control_uses").fetchone()[0]
    listing = sorted(controls.values(), key=lambda c: (-c["press"], -c["hover"], -c["seen"], c["page"], c["control"]))
    return {"days": days, "since": since, "tracked_since": first, "controls": listing}
