from __future__ import annotations

import sqlite3
from datetime import UTC, datetime
from pathlib import Path

from cockpit import db, store


def test_open_steps_wait_as_ready_next_after_migration_4_except_pinned(tmp_path: Path) -> None:
    conn = sqlite3.connect(tmp_path / "old.db", isolation_level=None)
    for number, script in enumerate(db.MIGRATIONS[:3], start=1):
        conn.executescript(f"BEGIN; {script}; PRAGMA user_version = {number}; COMMIT;")
    at = "2026-10-04T09:00:00Z"
    conn.execute(
        "INSERT INTO items (id, key, title, created_at, updated_at, updated_by) VALUES (1, 'note:a', 'A', ?, ?, 'x')",
        (at, at),
    )
    for step_id, score, pin in [(1, 10, 1), (2, 20, None), (3, 90, None), (4, 80, None), (5, 70, None), (6, 60, None)]:
        conn.execute(
            "INSERT INTO steps (id, item_id, need, ask, score, pin, created_at, updated_at, updated_by)"
            " VALUES (?, 1, ?, 'Ask', ?, ?, ?, ?, 'x')",
            (step_id, f"n{step_id}", score, pin, at, at),
        )
    conn.close()

    conn = db.connect(tmp_path / "old.db")
    try:
        db.migrate(conn)
        queued = [row["id"] for row in conn.execute("SELECT id FROM steps WHERE queued_at IS NOT NULL")]
        assert queued == [1]
        with db.transaction(conn):
            store.fill_queue(conn, datetime.now(UTC))
        queued = sorted(row["id"] for row in conn.execute("SELECT id FROM steps WHERE queued_at IS NOT NULL"))
    finally:
        conn.close()
    assert queued == [1, 3, 4, 5]  # the pinned step, then the three strongest


def test_migration_7_marks_the_last_launch_a_sweep(tmp_path: Path) -> None:
    conn = sqlite3.connect(tmp_path / "old.db", isolation_level=None)
    for number, script in enumerate(db.MIGRATIONS[:6], start=1):
        conn.executescript(f"BEGIN; {script}; PRAGMA user_version = {number}; COMMIT;")
    conn.execute("INSERT INTO kv (key, value) VALUES ('sweep_launch', '{\"message_id\": 3}')")
    conn.close()

    conn = db.connect(tmp_path / "old.db")
    try:
        db.migrate(conn)
        assert db.kv_get(conn, "sweep_launch") == {"message_id": 3, "kind": "sweep", "step_ids": []}
        columns = {row["name"] for row in conn.execute("PRAGMA table_info(steps)")}
    finally:
        conn.close()
    assert {"checked_at", "checked_by", "check_note"} <= columns
