"""Isolated browser fixture: temporary database, fake sessions, no live user data or agents."""

from __future__ import annotations

import json
import socket
import sys
import time
from dataclasses import replace
from pathlib import Path

import uvicorn

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "src"))

from cockpit import auth
from cockpit.app import create_app
from tests.conftest import COOKIE_KEY, EMAIL, SESSION_A, world


def main(work: Path) -> None:
    work.mkdir(parents=True, exist_ok=True)
    fixture = world.__wrapped__(work)
    for at, title in enumerate(("Alpha release review", "Beta model evaluation", "Gamma incident follow-up")):
        key = f"note:keyboard-{at}"
        response = fixture.client.put("/api/items", json={"key": key, "title": title},
                                      headers=fixture.agent())
        response.raise_for_status()
        response = fixture.client.post("/api/steps", json={"item_key": key, "need": "review", "ask": f"Review {title}",
                                                          "session_id": SESSION_A, "score": 90 - at},
                                       headers=fixture.agent())
        response.raise_for_status()
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    origin = f"http://127.0.0.1:{sock.getsockname()[1]}"
    settings = replace(fixture.settings, origin=origin, gcloud=[])
    app = create_app(settings, fixture.deliverer, fixture.cache, fixture.spend_index, fixture.codex_index)
    cookie = auth.session_cookie_value(COOKIE_KEY, EMAIL, int(time.time()) + 3600)
    (work / "runtime.json").write_text(json.dumps({"origin": origin, "cookie": f"{auth.SESSION_COOKIE}={cookie}"}))
    uvicorn.Server(uvicorn.Config(app, log_level="warning")).run(sockets=[sock])


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
