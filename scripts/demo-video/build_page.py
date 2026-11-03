"""Builds the self-contained Cockpit page for the video. Usage: python3 build_page.py <mp4> <poster.jpg> <out.html>

Cockpit keeps pages up to 10 MB and base64 adds a third, so the mp4 must stay under about 7 MB. A copy of the 1080p
video that fits: ffmpeg -i demo.mp4 -c:v libx264 -preset slow -tune animation -crf 32 -pix_fmt yuv420p
-c:a aac -b:a 96k -movflags +faststart page.mp4
"""
import base64
import sys
from pathlib import Path

mp4, poster, out = (Path(a) for a in sys.argv[1:4])
video = base64.b64encode(mp4.read_bytes()).decode()
still = base64.b64encode(poster.read_bytes()).decode()
out.write_text(f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cockpit in two minutes</title>
<style>
:root {{ --bg:#f8f5f0; --ink:#2b2420; --muted:#7a6d63; --accent:#b4541b; }}
@media (prefers-color-scheme: dark) {{ :root {{ --bg:#1c1714; --ink:#efe7de; --muted:#a89a8e; --accent:#e07a3c; }} }}
body {{ margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 Inter, system-ui, sans-serif; }}
main {{ max-width:1100px; margin:0 auto; padding:24px 16px 40px; }}
h1 {{ font:600 30px/1.2 Georgia, serif; margin:0 0 6px; }}
p {{ color:var(--muted); margin:0 0 16px; }}
.dl {{ display:inline-block; padding:10px 18px; border-radius:8px; background:var(--accent); color:#fff; font-weight:600; text-decoration:none; }}
.dl:hover {{ filter:brightness(1.08); }}
video {{ width:100%; height:auto; border-radius:10px; box-shadow:0 8px 30px rgba(0,0,0,.18); background:#000; }}
</style></head><body><main>
<h1>Cockpit in two minutes</h1>
<p>What Cockpit does, with captions: one decision at a time, and everything else when you need it.
Every task and number in it is made up.</p>
<p><a id="dl" class="dl" download="cockpit-in-two-minutes.mp4" href="#">Download the video (mp4, {mp4.stat().st_size / 1e6:.0f} MB)</a></p>
<video controls playsinline preload="metadata" poster="data:image/jpeg;base64,{still}" src="data:video/mp4;base64,{video}"></video>
</main>
<script>
// The video is embedded once, as a data URL; the button saves the same bytes as a file.
const v = document.querySelector("video"), a = document.getElementById("dl");
const bytes = Uint8Array.from(atob(v.getAttribute("src").split(",")[1]), (c) => c.charCodeAt(0));
a.href = URL.createObjectURL(new Blob([bytes], {{ type: "video/mp4" }}));
</script></body></html>
""")
print(f"{out}: {out.stat().st_size / 1e6:.1f} MB")
