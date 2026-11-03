# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy==2.3.3", "scipy==1.16.2"]
# ///
"""The video's soundtrack, synthesized from a take's events: a dramatic score timed to the title cards, and sounds for
the clicks, the typing, the camera's moves and the captions. Everything is generated here, so nothing needs a licence.

Usage: uv run scripts/demo-video/make_audio.py <take-dir> <out.wav>
make_video.py calls soundtrack() itself and puts the result in the mp4.

The score runs in D minor. A low drone and an impact carry the opening title card. From the moment it fades the
score plays in bars, with the bar length stretched so that a whole number of bars ends exactly when the closing card
comes in. It builds in three stages (pads and a pulsing bass; then drums and hats; then an arpeggio and a kick on
every beat), climbs through a riser and a snare roll over the last two bars, lands on an impact with the closing
card, and rings out on D major.
"""

import json
import math
import sys
import wave
from pathlib import Path

import numpy as np
from scipy import signal

SR = 48000
BAR = 2.4  # seconds per bar before stretching: 100 beats a minute
rng = np.random.default_rng(488)


def note(name: str) -> float:
    """The frequency of a note such as "D3", "Bb2" or "F#4"."""
    steps = {"C": -9, "D": -7, "E": -5, "F": -4, "G": -2, "A": 0, "B": 2}[name[0]]
    rest = name[1:]
    if rest[0] in "#b":
        steps += 1 if rest[0] == "#" else -1
        rest = rest[1:]
    return 440.0 * 2 ** ((steps + 12 * (int(rest) - 4)) / 12)


CHORDS = {
    "Dm": (["D3", "F3", "A3", "D4"], "D2"),
    "Bb": (["D3", "F3", "Bb3", "D4"], "Bb1"),
    "F": (["C3", "F3", "A3", "C4"], "F1"),
    "C": (["C3", "E3", "G3", "C4"], "C2"),
    "D": (["D3", "F#3", "A3", "D4", "F#4"], "D2"),
}
LOOP = ["Dm", "Bb", "F", "C"]


# --- building blocks -------------------------------------------------------------------------------------------------

def saw(freq, n: int, phase: float = 0.0) -> np.ndarray:
    """A band-limited sawtooth (polyBLEP); freq is a number or one frequency per sample."""
    dt = np.broadcast_to(np.asarray(freq, dtype=np.float64) / SR, (n,))
    p = (phase + np.cumsum(dt)) % 1.0
    y = 2.0 * p - 1.0
    low = p < dt
    x = p[low] / dt[low]
    y[low] -= x + x - x * x - 1.0
    high = p > 1.0 - dt
    x = (p[high] - 1.0) / dt[high]
    y[high] -= x * x + x + x + 1.0
    return y


def sine(freq, n: int, phase: float = 0.0) -> np.ndarray:
    dt = np.broadcast_to(np.asarray(freq, dtype=np.float64) / SR, (n,))
    return np.sin(2 * np.pi * (phase + np.cumsum(dt)))


def noise(n: int) -> np.ndarray:
    return rng.standard_normal(n)


def lowpass(x: np.ndarray, hz: float, order: int = 2) -> np.ndarray:
    return signal.sosfilt(signal.butter(order, min(hz, SR * 0.45), "low", fs=SR, output="sos"), x, axis=0)


def highpass(x: np.ndarray, hz: float, order: int = 2) -> np.ndarray:
    return signal.sosfilt(signal.butter(order, hz, "high", fs=SR, output="sos"), x, axis=0)


def bandpass(x: np.ndarray, lo: float, hi: float, order: int = 2) -> np.ndarray:
    return signal.sosfilt(signal.butter(order, [lo, min(hi, SR * 0.45)], "band", fs=SR, output="sos"), x, axis=0)


def sweep(x: np.ndarray, cutoffs: np.ndarray, kind: str = "low", block: int = 256) -> np.ndarray:
    """A filter whose cutoff follows cutoffs (one per sample), changed every block."""
    out = np.empty_like(x)
    zi = None
    for start in range(0, len(x), block):
        fc = float(np.clip(cutoffs[min(start + block // 2, len(x) - 1)], 30, SR * 0.45))
        sos = signal.butter(2, fc, kind, fs=SR, output="sos")
        if zi is None:
            zi = np.zeros((sos.shape[0], 2))
        out[start:start + block], zi = signal.sosfilt(sos, x[start:start + block], zi=zi)
    return out


def env(n: int, attack: float, release: float) -> np.ndarray:
    """Rises over attack seconds, holds, and falls to silence over the last release seconds."""
    t = np.arange(n) / SR
    rise = np.clip(t / max(attack, 1e-4), 0, 1)
    fall = np.clip((n / SR - t) / max(release, 1e-4), 0, 1)
    return np.sin(rise * np.pi / 2) ** 2 * fall ** 1.5


def decay(n: int, seconds: float, attack: float = 0.002) -> np.ndarray:
    t = np.arange(n) / SR
    return np.clip(t / attack, 0, 1) * np.exp(-t / seconds)


def pan(mono: np.ndarray, where: float) -> np.ndarray:
    """Stereo with equal power, where from -1 (left) to 1 (right)."""
    a = (where + 1) * np.pi / 4
    return np.stack([mono * np.cos(a), mono * np.sin(a)], axis=1)


TAIL = int(0.006 * SR)
TAIL_FADE = np.cos(np.linspace(0, np.pi / 2, TAIL)) ** 2


def add(bus: np.ndarray, sound: np.ndarray, at: float, gain: float = 1.0) -> None:
    """Mixes sound into bus at a time; its last 6 ms fade to silence, so no sound ends in a step."""
    start = int(round(at * SR))
    if len(sound) > 2 * TAIL:
        sound = sound.copy()
        sound[-TAIL:] *= TAIL_FADE if sound.ndim == 1 else TAIL_FADE[:, None]
    if start >= len(bus) or start + len(sound) <= 0:
        return
    if start < 0:
        sound, start = sound[-start:], 0
    end = min(len(bus), start + len(sound))
    bus[start:end] += gain * (sound[: end - start] if sound.ndim == 2 else pan(sound[: end - start], 0))


def reverb(x: np.ndarray, seconds: float, damp: float = 5000.0, predelay: float = 0.025) -> np.ndarray:
    """A plate-like stereo reverb: the signal convolved with decaying, darkening noise, different in each ear."""
    n = int(seconds * SR)
    t = np.arange(n) / SR
    out = np.zeros_like(x)
    for ch in range(2):
        bright, dark = noise(n), lowpass(noise(n), damp * 0.25, 1)
        fade = np.exp(-t / (seconds * 0.18))
        ir = (bright * fade + dark * (1 - fade) * 2.2) * np.exp(-6.9 * t / seconds)
        ir = lowpass(ir, damp, 1)
        ir = np.concatenate([np.zeros(int(predelay * SR)), ir])
        out[:, ch] = signal.fftconvolve(x[:, ch], ir)[: len(x)]
    return out / np.sqrt(n) * 2.0


# --- instruments -----------------------------------------------------------------------------------------------------

def pad_chord(chord: str, seconds: float, brightness: float) -> np.ndarray:
    """A chord of detuned saws, spread across the stereo field, through a lowpass that brightness opens."""
    notes, _ = CHORDS[chord]
    n = int(seconds * SR)
    out = np.zeros((n, 2))
    for i, name in enumerate(notes):
        for k, cents in enumerate((-9, 0, 8)):
            f = note(name) * 2 ** (cents / 1200)
            wobble = 1 + 0.0015 * np.sin(2 * np.pi * (0.13 + 0.07 * k) * np.arange(n) / SR + i)
            voice = saw(f * wobble, n, rng.random())
            out += pan(voice, (k - 1) * 0.7 + (i - 1.5) * 0.08)
    cutoff = 450 + 2600 * brightness
    out = highpass(lowpass(out, cutoff, 2), 170, 2)  # the bass owns the lows
    return out / (len(notes) * 3) * 1.4


def bass_note(name: str, seconds: float, brightness: float) -> np.ndarray:
    n = int(seconds * SR)
    f = note(name)
    tone = 0.75 * saw(f, n) + 0.6 * sine(f, n) + 0.35 * saw(f * 1.004, n, 0.3)  # an octave lower is below what speakers play
    cutoffs = (180 + 900 * brightness) * (0.35 + 0.65 * decay(n, seconds * 0.35, 0.003))
    return sweep(tone, cutoffs) * env(n, 0.004, 0.05)


def kick() -> np.ndarray:
    n = int(0.55 * SR)
    t = np.arange(n) / SR
    body = sine(48 + 110 * np.exp(-t / 0.035), n) * np.exp(-t / 0.22)
    click = highpass(noise(n), 2500) * np.exp(-t / 0.004) * 0.4
    return np.tanh(1.6 * (body + click)) * env(n, 0.0003, 0.02)


def taiko() -> np.ndarray:
    n = int(1.4 * SR)
    t = np.arange(n) / SR
    body = sine(58 + 70 * np.exp(-t / 0.05), n) * np.exp(-t / 0.45)
    skin = lowpass(noise(n), 900) * np.exp(-t / 0.05) * 0.7
    return np.tanh(1.3 * (body + skin)) * env(n, 0.0003, 0.02)


def snare(level: float = 1.0) -> np.ndarray:
    n = int(0.3 * SR)
    t = np.arange(n) / SR
    rattle = bandpass(noise(n), 1400, 7000) * np.exp(-t / 0.07)
    body = sine(190 + 40 * np.exp(-t / 0.02), n) * np.exp(-t / 0.05) * 0.6
    return (rattle + body) * level * env(n, 0.0003, 0.02)


def hat(open_: bool = False) -> np.ndarray:
    n = int((0.35 if open_ else 0.08) * SR)
    return highpass(noise(n), 7500, 4) * decay(n, 0.12 if open_ else 0.025, 0.0005)


def pluck(name: str) -> np.ndarray:
    n = int(0.5 * SR)
    f = note(name)
    tone = saw(f, n) + 0.5 * saw(f * 2.003, n, 0.4)
    cutoffs = 400 + 4200 * decay(n, 0.09, 0.001)
    return sweep(tone, cutoffs) * decay(n, 0.16, 0.002) * 0.5


def impact(seconds: float = 4.5) -> np.ndarray:
    """A trailer hit: a falling sub boom, a burst of noise, and a low brass-like swell of saws (a "braam")."""
    n = int(seconds * SR)
    t = np.arange(n) / SR
    boom = sine(32 + 60 * np.exp(-t / 0.12), n) * np.exp(-t / 1.1)
    burst = lowpass(noise(n), 1800) * np.exp(-t / 0.18) * 0.5
    braam = np.zeros(n)
    for name, cents in (("D1", 0), ("D1", 11), ("A1", -6), ("D2", 4), ("D2", -10), ("A2", 7)):
        braam += saw(note(name) * 2 ** (cents / 1200), n, rng.random())
    opening = 140 + 1500 * np.clip(t / 0.18, 0, 1) * np.exp(-t / 1.4)
    braam = sweep(braam / 6, opening) * env(n, 0.03, seconds * 0.7) * 1.1
    mono = np.tanh(1.2 * (boom * 1.1 + burst)) + braam
    stereo = pan(mono, 0)
    stereo[:, 0] += 0.25 * lowpass(noise(n), 1200) * np.exp(-t / 0.25)
    stereo[:, 1] += 0.25 * lowpass(noise(n), 1200) * np.exp(-t / 0.25)
    return stereo


def riser(seconds: float) -> np.ndarray:
    """Noise sweeping up and a gliding saw, growing louder until it stops dead."""
    n = int(seconds * SR)
    p = np.arange(n) / n
    hiss = sweep(noise(n), 300 * (30 ** p), "low") * p ** 2.2
    glide = saw(note("D3") * 2 ** (2 * p ** 1.6), n) + saw(note("A3") * 2 ** (2 * p ** 1.6) * 1.006, n, 0.5)
    glide = sweep(glide * 0.35, 300 + 5000 * p ** 2) * p ** 2.5
    left, right = hiss + glide, sweep(noise(n), 300 * (30 ** p), "low") * p ** 2.2 + glide
    return np.stack([left, right], axis=1) * 0.6 * env(n, 0.0003, 0.005)[:, None]


def bell(name: str, seconds: float = 4.0) -> np.ndarray:
    n = int(seconds * SR)
    f = note(name)
    tone = sum(a * sine(f * r, n) * np.exp(-np.arange(n) / SR / (seconds * d))
               for r, a, d in ((1, 1, 0.5), (2.01, 0.45, 0.25), (3.0, 0.2, 0.15), (4.2, 0.12, 0.08)))
    return tone * np.clip(np.arange(n) / (0.002 * SR), 0, 1)


def drone(seconds: float) -> np.ndarray:
    n = int(seconds * SR)
    t = np.arange(n) / SR
    low = saw(note("D1"), n) + saw(note("D1") * 1.005, n, 0.3) + 0.7 * sine(note("D1"), n)
    low = lowpass(low, 160 + 120 * np.sin(np.pi * np.clip(t / seconds, 0, 1)).mean())
    air = bandpass(noise(n), 2500, 9000) * 0.05
    swell = np.clip(t / (seconds * 0.6), 0, 1) ** 2 * np.clip((seconds - t) / 1.2, 0, 1) ** 2
    return np.stack([low * 0.5 + air, low * 0.5 + bandpass(noise(n), 2500, 9000) * 0.05], axis=1) * swell[:, None]


# --- interface sounds ------------------------------------------------------------------------------------------------

def ui_click() -> np.ndarray:
    """A short, crisp mouse click: a tick of noise and a damped high tone."""
    n = int(0.06 * SR)
    t = np.arange(n) / SR
    tick = highpass(noise(n), 3000, 2) * np.exp(-t / 0.0012)
    tone = sine(1750, n) * np.exp(-t / 0.009) * 0.5 + sine(3100, n) * np.exp(-t / 0.004) * 0.25
    thump = sine(320, n) * np.exp(-t / 0.012) * 0.35
    return tick * 0.7 + tone + thump


def key_tap() -> np.ndarray:
    n = int(0.05 * SR)
    t = np.arange(n) / SR
    f = 2200 * rng.uniform(0.85, 1.2)
    tick = bandpass(noise(n), 1800, 9000) * np.exp(-t / 0.0025)
    body = sine(f, n) * np.exp(-t / 0.004) * 0.3 + sine(260 * rng.uniform(0.9, 1.1), n) * np.exp(-t / 0.01) * 0.3
    return (tick + body) * rng.uniform(0.7, 1.0)


def whoosh(seconds: float, rising: bool) -> np.ndarray:
    """Air moving past: noise through a band that sweeps up (rising) or down, louder in the middle."""
    n = int(seconds * SR)
    p = np.arange(n) / n
    shape = np.sin(np.pi * p) ** 2
    centre = 500 * (6 ** (p if rising else 1 - p))
    a, b = noise(n), noise(n)  # one source per ear, so subtracting its low band leaves only the sweeping band
    left = lowpass(sweep(a, centre, "low") - sweep(a, centre * 0.25, "low"), 5000, 4)
    right = lowpass(sweep(b, centre * 1.05, "low") - sweep(b, centre * 0.25, "low"), 5000, 4)
    side = np.linspace(-0.3, 0.3, n) if rising else np.linspace(0.3, -0.3, n)
    return np.stack([left * (1 - side), right * (1 + side)], axis=1) * shape[:, None] * 0.5


def caption_blip() -> np.ndarray:
    n = int(0.25 * SR)
    t = np.arange(n) / SR
    tick = bandpass(noise(n), 1500, 4500) * np.exp(-t / 0.035)  # unpitched, so it never clashes with the chords
    return tick * np.clip(t / 0.002, 0, 1) * 0.5


# --- the score -------------------------------------------------------------------------------------------------------

def score(length: float, opening: tuple[float, float], closing: float) -> np.ndarray:
    """The music: opening = (title card in, title card out); closing = when the closing card comes in."""
    total = int((length + 0.5) * SR)
    music = np.zeros((total, 2))
    wet = np.zeros((total, 2))  # sent to the long reverb
    card_in, card_out = opening

    add(music, drone(card_out + 1.5), 0, 0.5)
    add(wet, drone(card_out + 1.5), 0, 0.25)
    add(music, impact(), card_in + 0.25, 0.85)
    add(wet, impact(), card_in + 0.25, 0.45)
    add(wet, bell("A5", 5), card_in + 0.3, 0.12)
    add(wet, bell("D6", 5), card_in + 0.95, 0.08)

    bars = max(4, round((closing - card_out) / BAR))
    bar = (closing - card_out) / bars
    beat = bar / 4
    pads, bass, drums, arp = (np.zeros((total, 2)) for _ in range(4))
    kicks = []
    for b in range(bars):
        start = card_out + b * bar
        stage = 1 if b < bars * 0.28 else 2 if b < bars * 0.6 else 3
        last_two = b >= bars - 2
        chord = ("Bb", "C")[b - (bars - 2)] if last_two else LOOP[b % 4]
        progress = b / bars
        brightness = 0.15 + 0.75 * progress
        swell = min(1.0, (b + 1) / 2) * (0.85, 0.92, 1.0)[stage - 1]  # the first two bars fade in; each stage is louder
        held = bar + 0.12 if b == bars - 1 else bar + 1.2  # chords overlap, but the last one stops at the closing card
        add(pads, pad_chord(chord, held, brightness) * env(int(held * SR), 0.5, 0.2 if b == bars - 1 else 1.0)[:, None], start - 0.1, 0.55 * swell)
        root = CHORDS[chord][1]
        for e in range(8):
            accent = 1.0 if e % 2 == 0 else 0.7
            add(bass, pan(bass_note(root, beat * 0.45, brightness), 0), start + e * beat / 2, 0.42 * accent * swell)
        beats = range(4) if stage == 3 else (0, 2) if stage == 2 else (0,)
        if b == bars - 1:
            beats = (0,)
        for k in beats:
            kicks.append(start + k * beat)
            add(drums, kick(), start + k * beat, (0.6, 0.75, 0.9)[stage - 1])
        if stage >= 2 and not last_two:
            for k in range(4):
                add(drums, pan(hat(open_=(k == 3 and b % 2 == 1)), 0.25), start + k * beat + beat / 2, 0.16)
            if stage == 3:
                for k in range(8):
                    add(drums, pan(hat(), -0.3), start + k * beat / 2 + beat / 4, 0.06)
            add(drums, pan(snare(), 0.05), start + beat, 0.22)
            add(drums, pan(snare(), 0.05), start + 3 * beat, 0.22)
        if b % 4 == 0 and stage >= 2 or b in (0, round(bars * 0.28), round(bars * 0.6)):
            add(drums, pan(taiko(), -0.15), start, 0.75)
            add(wet, pan(taiko(), -0.15), start, 0.3)
        if stage == 3 and not last_two:
            tones = CHORDS[chord][0]
            pattern = [tones[i % len(tones)] for i in (0, 1, 2, 3, 2, 1, 2, 3, 0, 1, 2, 3, 3, 2, 1, 2)]
            for k, name in enumerate(pattern):
                up = name[:-1] + str(int(name[-1]) + 2)
                add(arp, pan(pluck(up), 0.35 if k % 2 else -0.35), start + k * beat / 4, 0.16)
    # The last bar: a snare roll that speeds up and grows, under the riser.
    roll_start = closing - bar
    hits, at = [], roll_start
    while at < closing - 0.03:
        hits.append(at)
        p = (at - roll_start) / bar
        at += beat / (2 if p < 0.25 else 4 if p < 0.6 else 8)
    for at in hits:
        p = (at - roll_start) / bar
        add(drums, pan(snare(), 0.05), at, 0.08 + 0.3 * p ** 1.5)
    add(music, riser(bar * 2), closing - bar * 2, 0.35)

    # Sidechain: the pads and bass duck under each kick, which gives the score its pulse.
    duck = np.ones(total)
    for at in kicks:
        start = int(at * SR)
        n = min(total - start, int(0.35 * SR))
        duck[start:start + n] = np.minimum(duck[start:start + n], 1 - 0.55 * np.exp(-np.arange(n) / SR / 0.11))
    duck = signal.sosfilt(signal.butter(1, 60, fs=SR, output="sos"), duck)
    pads *= duck[:, None]
    bass *= duck[:, None]

    # The arpeggio's echo: a dotted-eighth delay bouncing between the ears.
    echo = int(beat * 0.75 * SR)
    dry = arp.copy()
    for k, gain in enumerate((0.45, 0.25, 0.12), start=1):
        shifted = np.zeros_like(dry)
        shifted[echo * k:] = dry[: total - echo * k]
        arp += gain * (shifted[:, ::-1] if k % 2 else shifted)

    music += pads + bass + drums + arp
    wet += pads * 0.6 + arp * 0.5 + drums * 0.08

    # The ending: the closing card's impact, a D major chord, and bells, all ringing out to the end.
    add(music, impact(6), closing, 1.0)
    add(wet, impact(6), closing, 0.5)
    tail = length + 0.5 - closing
    final = pad_chord("D", tail, 0.55) * env(int(tail * SR), 0.08, tail * 0.75)[:, None]
    add(music, final, closing, 0.6)
    add(wet, final, closing, 0.6)
    for k, name in enumerate(("D5", "A5", "F#5", "D6")):
        add(wet, bell(name, 5), closing + 0.4 + k * beat, 0.11)
        add(music, bell(name, 5), closing + 0.4 + k * beat, 0.05)
    return music + reverb(wet, 3.2) * 0.9


def interface(events: list[dict], origin: float, length: float) -> np.ndarray:
    total = int((length + 0.5) * SR)
    fx = np.zeros((total, 2))
    last_cam = {"x": 0.0, "y": 0.0, "w": 1152.0, "h": 648.0}
    for e in events:
        t = e["t"] - origin
        if e["kind"] == "click":
            add(fx, pan(ui_click(), (e.get("x", 0.5) - 0.5) * 1.2), t, 0.55)
        elif e["kind"] == "key":
            add(fx, pan(key_tap(), 0.1), t, 0.45)
        elif e["kind"] == "type":
            for i in range(e["keys"]):
                add(fx, pan(key_tap(), rng.uniform(-0.25, 0.25)), t + i * e["delay"] / 1000, rng.uniform(0.16, 0.24))
        elif e["kind"] == "cam":
            zoom = math.log(last_cam["w"] / e["w"])
            moved = math.hypot(e["x"] + e["w"] / 2 - last_cam["x"] - last_cam["w"] / 2,
                               e["y"] + e["h"] / 2 - last_cam["y"] - last_cam["h"] / 2) / 1152
            if abs(zoom) > 0.25 or moved > 0.12:
                seconds = max(0.5, e["ms"] / 1000 * 1.1)
                add(fx, whoosh(seconds, zoom >= 0), t - 0.05, min(0.3, 0.1 + 0.08 * abs(zoom) + 0.25 * moved))
            last_cam = e
        elif e["kind"] == "say" and e.get("text"):
            add(fx, pan(caption_blip(), 0), t, 0.18)
    return fx + reverb(fx, 0.9, damp=7000, predelay=0.01) * 0.25


def soundtrack(events: list[dict], origin: float, length: float) -> np.ndarray:
    """Stereo samples at SR for a take: the score under the interface sounds, peaking at -1 dBFS."""
    cards = [(e["t"] - origin, e["on"]) for e in events if e["kind"] == "card"]
    opening = (cards[0][0], next(t for t, on in cards if not on))
    closing = [t for t, on in cards if on][-1]
    mix = score(length, opening, closing) * 0.9 + interface(events, origin, length)
    mix = highpass(mix, 25, 2)
    end = int(length * SR)
    mix = mix[:end]
    fade = int(1.2 * SR)
    mix[-fade:] *= np.linspace(1, 0, fade)[:, None] ** 2
    return mix / np.max(np.abs(mix)) * 10 ** (-1 / 20)  # ffmpeg's loudnorm sets the final loudness


def write_wav(samples: np.ndarray, path: Path) -> None:
    data = (np.clip(samples, -1, 1) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(data.tobytes())


def main() -> None:
    take, out = Path(sys.argv[1]), Path(sys.argv[2])
    frames = json.loads((take / "frames.json").read_text())
    events = json.loads((take / "events.json").read_text())
    origin = frames[0]["t"]
    length = next(e["t"] for e in events if e["kind"] == "end") - origin
    write_wav(soundtrack(events, origin, length), out)
    print(f"wrote {out}: {length:.1f} s")


if __name__ == "__main__":
    main()
