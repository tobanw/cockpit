"""Entry point for `cockpit-server`: wires config to the app, runs backups, serves."""

from __future__ import annotations

import logging
import threading
import time
from datetime import UTC, datetime, timedelta

import uvicorn

from cockpit import auth, config, db, delivery, sessions
from cockpit.app import Settings, create_app

log = logging.getLogger(__name__)

BACKUP_INTERVAL_SECONDS = 24 * 60 * 60


def backup_once() -> None:
    today = datetime.now(UTC).strftime("%Y-%m-%d")
    conn = db.connect(config.DB_PATH)
    try:
        db.backup(conn, config.BACKUP_DIR / f"cockpit-{today}.db")
    finally:
        conn.close()
    cutoff = (datetime.now(UTC) - timedelta(days=config.BACKUP_KEEP_DAYS)).strftime("%Y-%m-%d")
    for path in config.BACKUP_DIR.glob("cockpit-*.db"):
        if path.stem.removeprefix("cockpit-") < cutoff:
            path.unlink()
    log.info("backed up the database for %s", today)


def backup_forever() -> None:
    while True:
        try:
            backup_once()
        except Exception:
            log.exception("database backup failed")
        time.sleep(BACKUP_INTERVAL_SECONDS)


def short_id_to_uuid(short_id: str) -> str | None:
    match = next((session for session in sessions.list_sessions([]) if session.id == short_id), None)
    return match.session_id if match else None


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    settings = Settings(
        db_path=config.DB_PATH,
        token=auth.read_or_create_secret(config.TOKEN_PATH),
        cookie_key=auth.read_or_create_secret(config.COOKIE_KEY_PATH).encode(),
        google=auth.read_google_client(config.GOOGLE_CLIENT_PATH),
        origin=config.ORIGIN,
        checkouts_dir=config.CHECKOUTS_DIR,
        sweep_cwd=config.SWEEP_CWD,
        sweep_prompt=config.SWEEP_PROMPT,
        spec_repo=config.SPEC_REPO,
        exchange=auth.exchange_code,
    )
    deliverer = delivery.Deliverer(
        db_path=config.DB_PATH,
        sockets_dir=config.SOCKETS_DIR,
        run=delivery.run_command,
        lookup=sessions.find_session,
        short_id_to_uuid=short_id_to_uuid,
    )
    app = create_app(settings, deliverer, sessions.SessionCache())
    threading.Thread(target=backup_forever, name="backup", daemon=True).start()
    uvicorn.run(app, host=config.LISTEN_HOST, port=config.LISTEN_PORT, proxy_headers=False, log_level="info")
