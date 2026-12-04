"""Smoke and CO alarm detection from a camera's microphone (pure, unit-tested; I/O is in porchlight_sound.py).

Alarms in North America sound standard temporal patterns (ISO 8201 / NFPA 72), a tone around 3 kHz:
- smoke (T3, UL 217): three 0.5 s beeps 0.5 s apart, then 1.5 s quiet; a 4 s cycle, repeated.
- carbon monoxide (T4, UL 2034): four 0.1 s beeps 0.1 s apart, then ~5 s quiet; a ~5.7 s cycle, repeated.

So the check is: short frames → is this frame a loud, narrow tone in 2.4-4.2 kHz? → runs of such frames are beeps →
groups of 3 (or 4) beeps (a frame counts while it's near the recent peak, so a room's echo doesn't join them) at the right length, spacing and the same pitch → an alarm once two groups follow each other
at the pattern's cycle. Requiring the repeat is what keeps it quiet: on 24 h of the porch microphone (2026-10-18) single
three-beep groups showed up twice (a 3.5 kHz bird or appliance), a repeated one never.

Nothing is recorded or sent anywhere by this module: it sees numbers and returns events.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

SR = 16000
WIN = 512  # 32 ms
HOP = 320  # 20 ms
FRAME_S = HOP / SR
BAND = (2400.0, 4200.0)


@dataclass
class Pattern:
    kind: str  # event label
    beeps: int
    on: tuple[float, float]  # beep length, s
    step: tuple[float, float]  # beep start to next beep start, s
    cycle: tuple[float, float]  # group start to next group start, s
    quiet_before: float  # silence (no beep) needed before a group starts, s
    hold: float  # an alarm ends this long after its last group, s


SMOKE = Pattern("smoke_alarm", 3, (0.3, 0.9), (0.7, 1.5), (3.0, 5.5), 0.9, 20.0)
CO = Pattern("co_alarm", 4, (0.04, 0.3), (0.14, 0.45), (4.5, 8.5), 1.5, 25.0)
PATTERNS = (SMOKE, CO)


@dataclass
class Beep:
    start: float
    length: float
    freq: float
    level: float  # dBFS of the tone


@dataclass
class Settings:
    min_ratio: float = 0.3  # share of the energy above 200 Hz that is in the band
    min_tonal: float = 8.0  # strongest band bin over the band's mean: a tone, not hiss (white noise peaks reach ~6)
    min_dbfs: float = -60.0  # the tone itself must be at least this loud
    # A group must reach this to count: a real smoke alarm reached -1 dBFS at the porch_cam mic (2026-10-18), while a
    # 3.5 kHz chirp at -56 dBFS once fell into the CO rhythm on 24 h of audio. -45 keeps 44 dB for a farther alarm.
    min_alarm_dbfs: float = -45.0
    max_dropout: int = 2  # frames a beep may drop out for and still be one beep
    min_beep: float = 0.06  # shorter blips are noise, not beeps (CO beeps are 0.1 s)
    # Echo: in a real house each beep (-3 dBFS at the mic) leaves a tail that fades from -20 to -50 dBFS over ~0.5 s,
    # which filled the gaps and turned a T3 group into one 2.7 s tone (2026-10-18 test). A frame counts only while it is
    # within `rel_drop` dB of a peak envelope that fades `env_decay` dB/s: the tail fades much faster and drops out.
    rel_drop: float = 12.0
    env_decay: float = 15.0
    pitch_spread: float = 200.0  # Hz, beeps of one group


class Frames:
    """Per-frame tone features from a stream of 16 kHz float samples."""

    def __init__(self):
        self.buf = np.zeros(0, np.float32)
        self.window = np.hanning(WIN).astype(np.float32)
        freqs = np.fft.rfftfreq(WIN, 1 / SR)
        self.band = (freqs >= BAND[0]) & (freqs <= BAND[1])
        self.above = freqs >= 200
        self.band_freqs = freqs[self.band]
        self.norm = (self.window.sum() / 2) ** 2  # a full-scale sine reads ~0 dBFS

    def push(self, x: np.ndarray):
        """Yields (ratio, tonal, dbfs, freq) for every whole frame now available."""
        self.buf = np.concatenate([self.buf, x.astype(np.float32)])
        n = (len(self.buf) - WIN) // HOP + 1
        if n <= 0:
            return
        f = np.lib.stride_tricks.sliding_window_view(self.buf, WIN)[: n * HOP : HOP] * self.window
        s = np.abs(np.fft.rfft(f, axis=1)) ** 2
        band = s[:, self.band]
        ratio = band.sum(1) / (s[:, self.above].sum(1) + 1e-12)
        peak = band.max(1)
        tonal = peak / (band.mean(1) + 1e-12)
        dbfs = 10 * np.log10(peak / self.norm + 1e-12)
        freq = self.band_freqs[band.argmax(1)]
        self.buf = self.buf[n * HOP:]
        yield from zip(ratio.tolist(), tonal.tolist(), dbfs.tolist(), freq.tolist())


@dataclass
class Alarm:
    kind: str
    start: float
    last: float  # end of the latest matching group
    level: float
    id: str = ""


@dataclass
class Detector:
    """Feed samples (16 kHz mono float32, -1..1) with the wall-clock time of the first one; get events back."""

    camera: str
    settings: Settings = field(default_factory=Settings)
    frames: Frames = field(default_factory=Frames)
    t0: float | None = None
    n: int = 0  # frames seen
    run: list = field(default_factory=list)  # (frame index, dbfs, freq) of the beep being heard
    gap: int = 0
    beeps: list = field(default_factory=list)  # recent beeps
    groups: dict = field(default_factory=dict)  # kind -> start times of recent groups
    alarms: dict = field(default_factory=dict)  # kind -> Alarm
    seq: int = 0
    peak_dbfs: float = -120.0  # loudest band tone since last read (metrics)
    env: float = -120.0  # peak envelope of the band tone, dBFS

    def feed(self, x: np.ndarray, t: float) -> list[dict]:
        if self.t0 is None:
            self.t0 = t
        out: list[dict] = []
        cfg = self.settings
        for ratio, tonal, dbfs, freq in self.frames.push(x):
            now = self.t0 + self.n * FRAME_S
            self.n += 1
            self.env = max(dbfs, self.env - cfg.env_decay * FRAME_S)
            on = ratio >= cfg.min_ratio and tonal >= cfg.min_tonal and dbfs >= cfg.min_dbfs and dbfs >= self.env - cfg.rel_drop
            if on:
                self.peak_dbfs = max(self.peak_dbfs, dbfs)
                if self.run and self.gap and abs(freq - self.run[-1][2]) > cfg.pitch_spread and self._close_beep():
                    out += self._match()  # a different tone: a new beep
                self.run.append((self.n - 1, dbfs, freq))
                self.gap = 0
            elif self.run:
                self.gap += 1
                if self.gap > cfg.max_dropout and self._close_beep():
                    out += self._match()
            out += self._expire(now)
        return out

    def _close_beep(self) -> bool:
        """Ends the beep being heard; False when it was too short to count."""
        first, last = self.run[0][0], self.run[-1][0]
        start = self.t0 + first * FRAME_S
        length = (last - first + 1) * FRAME_S + (WIN - HOP) / SR  # a frame covers WIN samples
        if length < self.settings.min_beep:
            self.run, self.gap = [], 0
            return False
        self.beeps.append(Beep(start, length, float(np.median([r[2] for r in self.run])), max(r[1] for r in self.run)))
        self.run, self.gap = [], 0
        cutoff = start - 30
        self.beeps = [b for b in self.beeps if b.start >= cutoff]
        return True

    def _match(self) -> list[dict]:
        """Does the newest beep complete a group of some pattern? Two groups at the pattern's cycle = an alarm."""
        out = []
        # Only beeps at the newest one's pitch: other sounds in between (in the 2026-10-18 test, short 2.4-2.8 kHz
        # blips right before a group) must not break the alarm's own sequence.
        newest = self.beeps[-1]
        same = [b for b in self.beeps if abs(b.freq - newest.freq) <= self.settings.pitch_spread]
        for p in PATTERNS:
            if len(same) < p.beeps:
                continue
            g = same[-p.beeps:]
            before = same[-p.beeps - 1] if len(same) > p.beeps else None
            if not all(p.on[0] <= b.length <= p.on[1] for b in g):
                continue
            if not all(p.step[0] <= g[i + 1].start - g[i].start <= p.step[1] for i in range(p.beeps - 1)):
                continue
            if max(b.freq for b in g) - min(b.freq for b in g) > self.settings.pitch_spread:
                continue
            if before and g[0].start - (before.start + before.length) < p.quiet_before:
                continue
            start, end, level = g[0].start, g[-1].start + g[-1].length, max(b.level for b in g)
            if level < self.settings.min_alarm_dbfs:
                continue
            starts = [s for s in self.groups.get(p.kind, []) if start - s <= 30]
            repeat = any(p.cycle[0] <= start - s <= p.cycle[1] for s in starts)
            self.groups[p.kind] = starts + [start]
            a = self.alarms.get(p.kind)
            if a:
                a.last, a.level = end, max(a.level, level)
            elif repeat:
                first = max(s for s in starts if p.cycle[0] <= start - s <= p.cycle[1])
                self.seq += 1
                a = Alarm(p.kind, first, end, level, f"{self.camera}-{p.kind}-{int(first)}-{self.seq}")
                self.alarms[p.kind] = a
                out.append({"type": "start", "id": a.id, "camera": self.camera, "label": p.kind, "start": round(a.start, 2),
                            "score": 1.0, "box": [0, 0, 1, 1], "level": round(level, 1), "freq": round(float(np.median([b.freq for b in g])))})
        return out

    def _expire(self, now: float) -> list[dict]:
        out = []
        for p in PATTERNS:
            a = self.alarms.get(p.kind)
            if a and now - a.last > p.hold:
                del self.alarms[p.kind]
                out.append({"type": "end", "id": a.id, "camera": self.camera, "label": a.kind, "start": round(a.start, 2),
                            "end": round(a.last, 2), "score": 1.0, "box": [0, 0, 1, 1], "level": round(a.level, 1)})
        return out

    def close(self) -> list[dict]:
        """End open alarms (stream lost or shutting down) so no moment stays 'happening now'."""
        out = []
        for a in list(self.alarms.values()):
            out.append({"type": "end", "id": a.id, "camera": self.camera, "label": a.kind, "start": round(a.start, 2),
                        "end": round(a.last, 2), "score": 1.0, "box": [0, 0, 1, 1], "level": round(a.level, 1)})
        self.alarms.clear()
        return out
