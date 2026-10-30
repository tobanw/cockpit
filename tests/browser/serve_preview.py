"""Serve this checkout's Cockpit on a copy of the live database, for screenshots while working on the look.

The same harness as serve_slow.py (a copy of the live database, fake sessions, FakeRunner, the signed-in
cookie in <work>/cookie.json), with no delay on writes. Nothing reaches the live database or a real session.
The static files are read from this checkout on each request, so a change to style.css or app.js shows on
the next page load without a restart.

Usage: <checkout>/.venv/bin/python tests/browser/serve_preview.py <work-dir>, a folder that exists (its contents go)
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import serve_slow

serve_slow.SLOW_SECONDS = 0

if __name__ == "__main__":
    serve_slow.main(Path(sys.argv[1]).resolve())
