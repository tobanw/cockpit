#!/usr/bin/env bash
# One take: a fresh demo server, the recorder against it, then the server stops.
# Usage: scripts/demo-video/take.sh <work-dir> <out-dir> [record.cjs flags]
# On a busy devbox, give the take most of the CPU, then build the mp4:
#   systemd-run --user --scope -p CPUWeight=1000 --quiet scripts/demo-video/take.sh WORK OUT
#   python3 scripts/demo-video/make_video.py FFMPEG OUT OUT/demo.mp4
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="$1"; out="$2"; shift 2
mkdir -p "$work" "$out"
rm -f "$work/runtime.json"
PYTHONPATH="$root/src" "$root/.venv/bin/python" "$here/serve_demo.py" "$work" > "$out/server.log" 2>&1 &
server=$!
trap 'kill $server 2>/dev/null || true' EXIT
for _ in $(seq 120); do
  [ -f "$work/runtime.json" ] && break
  if ! kill -0 $server 2>/dev/null; then cat "$out/server.log"; exit 1; fi
  sleep 1
done
node "$here/record.cjs" "$work" "$out" "$@"
