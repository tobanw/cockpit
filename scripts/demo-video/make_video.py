# /// script
# requires-python = ">=3.11"
# dependencies = ["pillow==11.3.0", "imageio-ffmpeg==0.6.0", "numpy==2.3.3", "scipy==1.16.2"]
# ///
"""Turns a take from record.cjs into the shareable 1080p mp4: the camera moves and the captions go on here.

Usage: uv run scripts/demo-video/make_video.py <take-dir> <out.mp4>

A take holds frames/*.jpg with frames.json (the screen as Chrome drew it, with the time of each frame), events.json
(camera moves and captions, timed by the same clock) and captions/*.png. Each output frame shows the frame drawn last
before its time, cropped to where the camera is then and scaled to 1920x1080, with the caption of that moment at the
bottom. A camera frame may reach past the screen's edge; the part beyond it is a plain background.
The soundtrack comes from make_audio.py, timed by the same events, and goes in at -15 LUFS.
Also writes poster.jpg and soundtrack.wav beside the mp4.
"""

import bisect
import json
import math
import subprocess
import sys
from pathlib import Path

import imageio_ffmpeg
from PIL import Image

import make_audio

SCREEN_W, SCREEN_H = 1152, 648  # record.cjs's screen, in CSS pixels; camera rectangles use them
OUT_W, OUT_H = 1920, 1080
FPS = 30
FADE = 0.28  # seconds a caption takes to fade in, and to fade out
RISE = 10  # pixels a caption rises while it fades in
BOTTOM = 30  # from the video's bottom edge to the caption's box
SHADOW = 24  # the clear border around the caption's box in its image, which holds its shadow
BACKGROUND = (236, 229, 219)  # beyond the screen's edge


def ease(p: float) -> float:
    p = min(1.0, max(0.0, p))
    return 4 * p ** 3 if p < 0.5 else 1 - (-2 * p + 2) ** 3 / 2


def between(a: dict, b: dict, p: float) -> dict:
    """The camera part way from a to b: its centre moves evenly and its zoom changes at an even rate. It stays on the
    screen except where a or b reaches past it."""
    e = ease(p)
    w = math.exp(math.log(a["w"]) + (math.log(b["w"]) - math.log(a["w"])) * e)
    h = w * SCREEN_H / SCREEN_W
    cx = a["x"] + a["w"] / 2 + (b["x"] + b["w"] / 2 - a["x"] - a["w"] / 2) * e
    cy = a["y"] + a["h"] / 2 + (b["y"] + b["h"] / 2 - a["y"] - a["h"] / 2) * e

    def within(start: float, size: float, key: str, extent: str, screen: float) -> float:
        lo = min(0.0, a[key], b[key])
        hi = max(screen, a[key] + a[extent], b[key] + b[extent])
        return min(max(lo, start), hi - size)

    return {"x": within(cx - w / 2, w, "x", "w", SCREEN_W), "y": within(cy - h / 2, h, "y", "h", SCREEN_H), "w": w, "h": h}


def camera_path(cams: list[tuple[float, dict, float]]):
    """camera(t) for the camera events (start, target, seconds), each starting from wherever the last one was."""
    full = {"x": 0.0, "y": 0.0, "w": float(SCREEN_W), "h": float(SCREEN_H)}
    moves = []  # (start, from, to, seconds)
    last = (-1.0, full, full, 1.0)
    for start, target, seconds in cams:
        here = between(last[1], last[2], (start - last[0]) / last[3])
        last = (start, here, target, seconds)
        moves.append(last)
    starts = [move[0] for move in moves]

    def camera(t: float) -> dict:
        at = bisect.bisect_right(starts, t) - 1
        if at < 0:
            return full
        start, a, b, seconds = moves[at]
        return between(a, b, (t - start) / seconds)

    return camera


def caption_track(says: list[tuple[float, dict]], take: Path):
    """caption(t): (image, alpha, rise) for the caption showing at t, or None; rise runs 0 to 1 as it comes in."""
    images = {}
    for _, event in says:
        if event.get("image") and event["image"] not in images:
            images[event["image"]] = Image.open(take / event["image"]).convert("RGBA")
    starts = [start for start, _ in says]

    def caption(t: float):
        at = bisect.bisect_right(starts, t) - 1
        if at < 0 or not says[at][1].get("text"):
            return None
        start, event = says[at]
        until = says[at + 1][0] if at + 1 < len(says) else math.inf
        alpha = max(0.0, min(1.0, (t - start) / FADE, (until - t) / FADE))
        return images[event["image"]], alpha, min(1.0, (t - start) / FADE)

    return caption


def view_of(source: Image.Image, view: dict, scale: float) -> Image.Image:
    """The camera's view of the source frame at the video's size; past the screen's edge, the background."""
    x0, y0 = view["x"] * scale, view["y"] * scale
    x1, y1 = (view["x"] + view["w"]) * scale, (view["y"] + view["h"]) * scale
    if x0 >= 0 and y0 >= 0 and x1 <= source.width and y1 <= source.height:
        return source.resize((OUT_W, OUT_H), Image.Resampling.LANCZOS, box=(x0, y0, x1, y1))
    k = OUT_W / (x1 - x0)
    inside = (max(0.0, x0), max(0.0, y0), min(float(source.width), x1), min(float(source.height), y1))
    left, top = round((inside[0] - x0) * k), round((inside[1] - y0) * k)
    size = (min(OUT_W - left, round((inside[2] - inside[0]) * k)), min(OUT_H - top, round((inside[3] - inside[1]) * k)))
    frame = Image.new("RGB", (OUT_W, OUT_H), BACKGROUND)
    frame.paste(source.resize(size, Image.Resampling.LANCZOS, box=inside), (left, top))
    return frame


def main() -> None:
    take, out = Path(sys.argv[1]), Path(sys.argv[2])
    frames = json.loads((take / "frames.json").read_text())
    events = json.loads((take / "events.json").read_text())
    origin = frames[0]["t"]
    times = [frame["t"] - origin for frame in frames]
    camera = camera_path([(e["t"] - origin, e, e["ms"] / 1000) for e in events if e["kind"] == "cam"])
    caption = caption_track([(e["t"] - origin, e) for e in events if e["kind"] == "say"], take)
    length = next(e["t"] for e in events if e["kind"] == "end") - origin
    first = Image.open(take / "frames" / frames[0]["name"])
    scale = first.width / SCREEN_W

    sound = out.with_name("soundtrack.wav")
    make_audio.write_wav(make_audio.soundtrack(events, origin, length), sound)
    print(f"wrote {sound}", flush=True)
    encoder = subprocess.Popen(
        [imageio_ffmpeg.get_ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo",
         "-pix_fmt", "rgb24", "-s", f"{OUT_W}x{OUT_H}", "-r", str(FPS), "-i", "-", "-i", str(sound),
         "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-pix_fmt", "yuv420p",
         "-af", "loudnorm=I=-15:TP=-1.5:LRA=11", "-ar", "48000", "-c:a", "aac", "-b:a", "192k", "-shortest",
         "-movflags", "+faststart", str(out)],
        stdin=subprocess.PIPE,
    )
    source_at, source = -1, None
    last_key, last_frame, last_bytes = None, None, b""
    poster_at = round(2.0 * FPS)
    for n in range(math.ceil(length * FPS)):
        t = n / FPS
        at = max(0, bisect.bisect_right(times, t) - 1)
        view = camera(t)
        shown = caption(t)
        key = (at, *(round(view[k], 3) for k in ("x", "y", "w")),
               shown and (id(shown[0]), round(shown[1], 3), round(shown[2], 3)))
        if key != last_key:
            if at != source_at:
                source_at, source = at, Image.open(take / "frames" / frames[at]["name"]).convert("RGB")
            frame = view_of(source, view, scale)
            if shown and shown[1] > 0:
                image, alpha, rise = shown
                mask = image.getchannel("A")
                if alpha < 1:
                    mask = mask.point(lambda v: round(v * alpha))
                place = ((OUT_W - image.width) // 2, round(OUT_H - BOTTOM + SHADOW - image.height + RISE * (1 - ease(rise))))
                frame.paste(image.convert("RGB"), place, mask)
            last_key, last_frame, last_bytes = key, frame, frame.tobytes()
        if n == poster_at:
            last_frame.save(out.with_name("poster.jpg"), quality=90)
        encoder.stdin.write(last_bytes)
        if n % (FPS * 10) == 0:
            print(f"{t:6.1f} s", flush=True)
    encoder.stdin.close()
    if encoder.wait():
        raise SystemExit(f"ffmpeg failed with {encoder.returncode}")
    print(f"wrote {out}: {length:.1f} s")


if __name__ == "__main__":
    main()
