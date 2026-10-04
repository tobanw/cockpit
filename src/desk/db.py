"""SQLite storage: schema, migrations and row helpers."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

MIGRATIONS: list[str] = [
    """
    CREATE TABLE goals (
        id INTEGER PRIMARY KEY,
        week TEXT NOT NULL,
        text TEXT NOT NULL,
        position INTEGER NOT NULL
    );
    CREATE INDEX goals_week ON goals(week, position);

    CREATE TABLE items (
        id INTEGER PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        project TEXT NOT NULL DEFAULT '',
        stage TEXT CHECK (stage IN ('planning', 'building', 'review', 'dev', 'staging', 'prod', 'done')),
        waiting_on TEXT NOT NULL DEFAULT '[]',
        priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high', 'normal', 'low')),
        goal_id INTEGER REFERENCES goals(id) ON DELETE SET NULL,
        blocks TEXT NOT NULL DEFAULT '',
        sessions TEXT NOT NULL DEFAULT '[]',
        links TEXT NOT NULL DEFAULT '[]',
        pinged_at TEXT,
        touched_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE steps (
        id INTEGER PRIMARY KEY,
        item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        need TEXT NOT NULL,
        session_id TEXT,
        ask TEXT NOT NULL,
        why TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        details TEXT NOT NULL DEFAULT '[]',
        draft TEXT NOT NULL DEFAULT '',
        score INTEGER NOT NULL DEFAULT 50 CHECK (score BETWEEN 0 AND 100),
        reasons TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed')),
        pin INTEGER,
        nudge INTEGER NOT NULL DEFAULT 0 CHECK (nudge BETWEEN -30 AND 30),
        snoozed_until TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        closed_at TEXT,
        UNIQUE (item_id, need)
    );
    CREATE INDEX steps_open ON steps(status, item_id);

    CREATE TABLE messages (
        id INTEGER PRIMARY KEY,
        author TEXT NOT NULL,
        item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
        session_id TEXT,
        new_cwd TEXT,
        new_name TEXT,
        text TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'sent', 'failed')),
        via TEXT CHECK (via IN ('socket', 'resume', 'new')),
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        sent_at TEXT
    );

    CREATE TABLE feedback (
        id INTEGER PRIMARY KEY,
        step_id INTEGER REFERENCES steps(id) ON DELETE SET NULL,
        item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        read_at TEXT
    );

    CREATE TABLE kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );
    """,
]

JSON_COLUMNS = frozenset({"waiting_on", "sessions", "links", "details", "reasons"})


def now_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def connect(path: Path) -> sqlite3.Connection:
    """One connection per request or worker, in autocommit mode.

    Multi-statement writes use `with transaction(conn)`; no transaction is held
    across a subprocess or network call. A write that waits longer than the busy
    timeout raises `sqlite3.OperationalError` and the request fails with a 503.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=10, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 10000")
    return conn


@contextmanager
def transaction(conn: sqlite3.Connection) -> Iterator[None]:
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    conn.execute("COMMIT")


def migrate(conn: sqlite3.Connection) -> None:
    version = conn.execute("PRAGMA user_version").fetchone()[0]
    for number, script in enumerate(MIGRATIONS[version:], start=version + 1):
        conn.executescript(f"BEGIN; {script}; PRAGMA user_version = {number}; COMMIT;")


def row(record: sqlite3.Row | None) -> dict[str, Any] | None:
    if record is None:
        return None
    result = dict(record)
    for column in JSON_COLUMNS & result.keys():
        result[column] = json.loads(result[column])
    return result


def rows(records: list[sqlite3.Row]) -> list[dict[str, Any]]:
    return [row(record) for record in records]  # type: ignore[misc]


def kv_get(conn: sqlite3.Connection, key: str) -> Any:
    record = conn.execute("SELECT value FROM kv WHERE key = ?", (key,)).fetchone()
    return None if record is None else json.loads(record["value"])


def kv_set(conn: sqlite3.Connection, key: str, value: Any) -> None:
    conn.execute(
        "INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, json.dumps(value)),
    )


def backup(conn: sqlite3.Connection, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    destination = sqlite3.connect(target)
    try:
        conn.backup(destination)
    finally:
        destination.close()
