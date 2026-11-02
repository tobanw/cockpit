"""Turns a take (frames/, frames.json and subs.json from record.cjs) into the shareable mp4 with captions in a band under the page.

Usage: python3 make_video.py <ffmpeg> <take-dir> <out.mp4>

The recording's timeline drifts from the wall clock when the machine is busy, so the captions are timed from the
video itself: the overlay flips an 8 px square in the top-right corner at each say(), and the n-th flip starts the
n-th entry of subs.json. The top 8 px rows are cropped off with the square.
"""

import json
import re
import subprocess
import sys
from pathlib import Path

W, PAGE_H, CROP_TOP, BAND = 1600, 900, 8, 108
BAND_COLOR = "0x231c17"
FPS = 30


def frame_list(take: Path) -> list[str]:
    """ffmpeg's input arguments for the screencast frames, each shown until the next was drawn."""
    frames = json.loads((take / "frames.json").read_text())
    lines = ["ffconcat version 1.0"]
    for frame, after in zip(frames, frames[1:]):
        lines += [f"file 'frames/{frame['name']}'", f"duration {after['t'] - frame['t']:.4f}"]
    # The concat demuxer ignores the last entry's duration unless the file is listed once more.
    lines += [f"file 'frames/{frames[-1]['name']}'", "duration 1", f"file 'frames/{frames[-1]['name']}'"]
    (take / "frames.ffconcat").write_text("\n".join(lines) + "\n")
    return ["-f", "concat", "-safe", "0", "-i", str(take / "frames.ffconcat")]


def flips(ffmpeg: str, source: list[str]) -> list[float]:
    """When the corner square changes between dark and light, in video seconds."""
    probe = subprocess.run(
        [ffmpeg, "-hide_banner", "-nostats", *source, "-vf",
         f"fps={FPS},crop=4:4:{W - 6}:2,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-", "-f", "null", "-"],
        check=True, capture_output=True, text=True,
    ).stdout
    times = [float(t) for t in re.findall(r"pts_time:([\d.]+)", probe)]
    lumas = [float(y) for y in re.findall(r"YAVG=([\d.]+)", probe)]
    if len(times) != len(lumas) or not times:
        raise SystemExit(f"could not read the corner square: {len(times)} times, {len(lumas)} values")
    changes = []
    light = lumas[0] > 128
    for t, y in zip(times, lumas):
        if (y > 128) != light:
            light = y > 128
            changes.append(t)
    return changes


def ass_time(seconds: float) -> str:
    centis = round(seconds * 100)
    return f"{centis // 360000}:{centis // 6000 % 60:02d}:{centis // 100 % 60:02d}.{centis % 100:02d}"


def ass(subs: list[str | None], starts: list[float]) -> str:
    height = PAGE_H - CROP_TOP + BAND
    centre = PAGE_H - CROP_TOP + BAND // 2
    lines = [
        "[Script Info]", "ScriptType: v4.00+", f"PlayResX: {W}", f"PlayResY: {height}", "WrapStyle: 0", "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle,"
        " Outline, Shadow, Alignment, MarginL, MarginR, MarginV",
        "Style: Band,DejaVu Sans,29,&H00E6EFF6,&H00000000,&H00000000,0,0,1,0,0,5,140,140,0", "",
        "[Events]", "Format: Layer, Start, End, Style, Text",
    ]
    for i, text in enumerate(subs):
        if text is None:
            continue
        lines.append(f"Dialogue: 0,{ass_time(starts[i])},{ass_time(starts[i + 1])},Band,{{\\pos({W // 2},{centre})}}{text}")
    return "\n".join(lines) + "\n"


def main() -> None:
    ffmpeg, take, out = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
    source = frame_list(take)
    subs = json.loads((take / "subs.json").read_text())
    starts = flips(ffmpeg, source)
    if len(starts) != len(subs):
        raise SystemExit(f"{len(starts)} flips in the video but {len(subs)} captions in subs.json")
    if subs[-1] is not None:
        raise SystemExit("subs.json must end with null, where the last caption ends")
    (take / "subs.ass").write_text(ass(subs, starts))
    for start, text in zip(starts, subs):
        print(f"{start:7.2f}  {text}")
    subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", *source, "-vf",
         f"fps={FPS},crop={W}:{PAGE_H - CROP_TOP}:0:{CROP_TOP},pad={W}:{PAGE_H - CROP_TOP + BAND}:0:0:color={BAND_COLOR},"
         f"ass={take / 'subs.ass'}",
         "-c:v", "libx264", "-preset", "slow", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
         str(out)],
        check=True,
    )


if __name__ == "__main__":
    main()
