"""Smoke and CO alarm detection from a camera's microphone (pure, unit-tested; I/O is in porchlight_sound.py).

Alarms in North America sound standard temporal patterns (ISO 8201 / NFPA 72), a tone around 3 kHz:
- smoke (T3, UL 217): three 0.5 s beeps 0.5 s apart, then 1.5 s quiet; a 4 s cycle, repeated.
- carbon monoxide (T4, UL 2034): four 0.1 s beeps 0.1 s apart, then ~5 s quiet; a ~5.7 s cycle, repeated.

So the check is: short frames → is this frame a loud, narrow tone in 2.4-4.2 kHz? → runs of such frames are beeps →
groups of 3 (or 4) beeps (a frame counts while it's near the recent peak, so a room's echo doesn't join them) at the right
length, spacing and the same pitch → an alarm once two groups follow each other at the pattern's cycle. CO's beeps are so
short and close that a room's echo fills their gaps, so a second, stricter pass over the same frames looks for CO alone
(Settings, co_*): it pairs only groups at the same pitch with no stray beep of theirs, nor a twin group, between. A
third pass segments and pairs exactly as main did before PR 75. Every pass only adds alarms, so nothing main caught is
ever missed, on any input: a second alarm out of phase, a beep in each pause, a slam's tone before a group (PR 75
secondary review; eval/smoke_co_replay.py --gate checks every replayed alarm against main's frozen copy).
Requiring the repeat is what keeps it quiet: on 24 h of the porch microphone (2026-10-18) single three-beep groups showed up twice (a 3.5 kHz bird or appliance), a repeated one never.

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
# Times are wall-clock seconds (~1.8e9), where a double keeps only ~0.2 us: 7 frames apart came out 0.139999866 s, under
# CO's 0.14 s step, and a real alarm's group was refused. Beeps sit on the 20 ms frame grid, so 1 ms only absorbs that.
EPS = 1e-3
ECHO_S = 0.5  # pieces of a group's echo the CO pass can hear as beeps, this long after its last beep


def within(x: float, lo_hi: tuple[float, float]) -> bool:
    return lo_hi[0] - EPS <= x <= lo_hi[1] + EPS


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
    grouped: bool = False  # part of a recognised group (of any alarm)


@dataclass
class Settings:
    min_ratio: float = 0.3  # share of the energy above 200 Hz that is in the band
    min_tonal: float = 8.0  # strongest band bin over the band's mean: a tone, not hiss (white noise peaks reach ~6)
    min_dbfs: float = -60.0  # the tone itself must be at least this loud
    # A group must reach this to count: a real smoke alarm reached -1 dBFS at the porch_cam mic (2026-10-18), while a
    # 3.5 kHz chirp at -56 dBFS once fell into the CO rhythm on 24 h of audio. -45 keeps 44 dB for a farther alarm.
    min_alarm_dbfs: float = -45.0
    max_dropout: int = 2  # frames a beep may drop out for and still be one beep
    # ...and frames it may be drowned for by a louder sound that isn't a tone (a slam or bark over the middle of a
    # smoke beep): the tone is still there under it, so it's one beep, not two short ones that break the group. Only
    # once the beep has lasted `masked_after` (longer than any CO beep): a bark over CO's 0.1 s gaps would merge beeps.
    max_masked: int = 15  # 0.3 s
    masked_after: int = 10  # 0.2 s
    min_beep: float = 0.06  # shorter blips are noise, not beeps (CO beeps are 0.1 s)
    # Echo: in a real house each beep (-3 dBFS at the mic) leaves a tail that fades from -20 to -50 dBFS over ~0.5 s,
    # which filled the gaps and turned a T3 group into one 2.7 s tone (2026-10-18 test). A frame counts only while it is
    # within `rel_drop` dB of a peak envelope that fades `env_decay` dB/s: the tail fades much faster and drops out.
    rel_drop: float = 12.0
    env_decay: float = 15.0
    pitch_spread: float = 200.0  # Hz, beeps of one group
    # CO's 0.1 s beeps are 0.1 s apart, and in a room their echo fills those gaps to only 5-12 dB under the beeps (RT60
    # 0.5-0.8 s), so with the window above the four beeps were one 0.9 s tone and CO was caught 0-40% of the time
    # (PR 75 review, eval/smoke_co_replay.py). A second, stricter pass over the same frames feeds CO only: a frame
    # counts within `co_rel_drop` of the envelope, a beep ends after `co_max_dropout` frames below it, and a new beep
    # starts where the tone jumps `co_onset` dB over the last two frames after dipping that far under the beep's peak
    # (the next beep's direct sound arriving over the echo of the last one).
    co_rel_drop: float = 6.0
    co_max_dropout: int = 1
    co_onset: float = 5.0
    # The CO pass pairs two groups only at the same pitch, with no beep of its pitch and length between them that no
    # recognised group took (within `co_veto_db` of the group), and no recognised group between at the pair's own pitch
    # and level (within `co_twin_hz` / `co_twin_db`: the same source repeating faster than CO's cycle). Kitchen timers
    # (groups every 1-4 s, recognised or not), washer tunes and notes of music made CO-shaped pairs. A second CO alarm out
    # of phase differs in pitch or level, so its groups never veto (PR 75 secondary review). The main pass pairs as it
    # always has, so the CO pass only ever adds alarms; what it refuses, main's way still catches.
    co_veto_db: float = 10.0
    co_twin_hz: float = 40.0
    co_twin_db: float = 3.0
    # ... and pairs only two groups within this of each other in pitch and level (one alarm repeats itself closely):
    # cut about half the CO pass's extra false alarms on held-out house sound with no single alarm lost (third review)
    co_pair_hz: float = 60.0
    co_pair_db: float = 6.0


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
class Segmenter:
    """Frames to beeps: runs of loud tone frames near a peak envelope (so a room's echo drops out), allowed to drop out
    for `max_dropout` frames and, with `bridge`, to be drowned by a louder non-tone sound (Settings) for a while."""

    rel_drop: float
    max_dropout: int
    bridge: bool
    patterns: tuple
    onset: float = 0.0  # dB; 0 = no onset split
    strict: bool = False  # pairs groups by the CO pass's rules (Settings.co_veto_db)
    loud_lifts: bool = False  # any loud frame lifts the envelope, as main's one pass did (main's way: Detector)
    groups: dict = field(default_factory=dict)  # kind -> (start, end, pitch, level) of its recent groups
    recent: list = field(default_factory=list)  # the last two frames' tone level, dBFS
    run: list = field(default_factory=list)  # (frame index, dbfs, freq) of the beep being heard
    gap: int = 0
    masked: int = 0  # frames of the beep being heard drowned by a loud non-tone sound
    env: float = -120.0  # peak envelope of the band tone, dBFS
    beeps: list = field(default_factory=list)  # recent beeps

    def step(self, i: int, tone: bool, dbfs: float, freq: float, cfg: Settings) -> tuple[bool, list]:
        """(is this frame part of a beep, the runs that ended with it)."""
        ended = []
        # Only a tone in the band lifts the envelope (a beep, and its echo when that's louder): a bark, shout or
        # slam (broadband, not tonal) used to lift it too and hide a quieter alarm's beeps for ~1-2 s after.
        self.env = max(dbfs if tone or self.loud_lifts else -120.0, self.env - cfg.env_decay * FRAME_S)
        on = tone and dbfs >= cfg.min_dbfs and dbfs >= self.env - self.rel_drop
        dip = min(self.recent) if self.recent else dbfs
        self.recent = (self.recent + [dbfs if tone else -120.0])[-2:]
        if on:
            if self.run and (self.gap or self.masked) and abs(freq - self.run[-1][2]) > cfg.pitch_spread:
                ended.append(self.run)  # a different tone: a new beep
                self.run = []
            elif self.run and self.onset and dbfs - dip >= self.onset and max(r[1] for r in self.run) - dip >= self.onset:
                ended.append(self.run)  # the next beep over the echo of this one
                self.run = []
            self.run.append((i, dbfs, freq))
            self.gap = self.masked = 0
        elif self.run:
            if (self.bridge and not tone and self.masked < cfg.max_masked and self.run[-1][0] - self.run[0][0] + 1 >= cfg.masked_after
                    and dbfs >= max(r[1] for r in self.run) - self.rel_drop):
                self.masked += 1  # drowned, not ended: the beep goes on under it
            else:
                self.gap += 1
                if self.gap > self.max_dropout:
                    ended.append(self.run)
                    self.run, self.gap, self.masked = [], 0, 0
        return on, ended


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
    segs: list = field(default_factory=list)  # the Segmenters (passes) over the same frames; any one confirms an alarm
    alarms: dict = field(default_factory=dict)  # kind -> Alarm
    seq: int = 0
    peak_dbfs: float = -120.0  # loudest band tone since last read (metrics)

    def __post_init__(self):
        cfg = self.settings
        # 1. every pattern, tone-only envelope, slams bridged (public review 5.2); 2. CO alone, stricter (CO in a room);
        # 3. main's way, exactly as before PR 75 (any loud sound lifts the envelope, no bridging, pairs any group at the
        # cycle): the others only add alarms, so nothing main caught is ever missed, on any input (PR 75 secondary
        # review: a slam's tone heard by 1. broke a first group main paired). eval/smoke_co_replay.py --gate checks it.
        self.segs = [Segmenter(cfg.rel_drop, cfg.max_dropout, True, PATTERNS),
                     Segmenter(cfg.co_rel_drop, cfg.co_max_dropout, False, (CO,), cfg.co_onset, True),
                     Segmenter(cfg.rel_drop, cfg.max_dropout, False, PATTERNS, loud_lifts=True)]

    def feed(self, x: np.ndarray, t: float) -> list[dict]:
        if self.t0 is None:
            self.t0 = t
        out: list[dict] = []
        cfg = self.settings
        for ratio, tonal, dbfs, freq in self.frames.push(x):
            now = self.t0 + self.n * FRAME_S
            self.n += 1
            tone = ratio >= cfg.min_ratio and tonal >= cfg.min_tonal
            for k, seg in enumerate(self.segs):
                on, ended = seg.step(self.n - 1, tone, dbfs, freq, cfg)
                if on and k == 0:
                    self.peak_dbfs = max(self.peak_dbfs, dbfs)
                for r in ended:
                    if self._close_beep(seg, r):
                        out += self._match(seg)
            out += self._expire(now)
        return out

    def _close_beep(self, seg: Segmenter, run: list) -> bool:
        """Ends a beep; False when it was too short to count."""
        first, last = run[0][0], run[-1][0]
        start = self.t0 + first * FRAME_S
        length = (last - first + 1) * FRAME_S + (WIN - HOP) / SR  # a frame covers WIN samples
        if length < self.settings.min_beep:
            return False
        seg.beeps.append(Beep(start, length, float(np.median([r[2] for r in run])), max(r[1] for r in run)))
        cutoff = start - 30
        seg.beeps = [b for b in seg.beeps if b.start >= cutoff]
        return True

    def _match(self, seg: Segmenter) -> list[dict]:
        """Does the newest beep complete a group of some pattern? Two groups at the pattern's cycle = an alarm."""
        out = []
        # Only beeps at the newest one's pitch: other sounds in between (in the 2026-10-18 test, short 2.4-2.8 kHz
        # blips right before a group) must not break the alarm's own sequence.
        newest = seg.beeps[-1]
        same = [b for b in seg.beeps if abs(b.freq - newest.freq) <= self.settings.pitch_spread]
        for p in seg.patterns:
            if len(same) < p.beeps:
                continue
            g = same[-p.beeps:]
            before = same[-p.beeps - 1] if len(same) > p.beeps else None
            if not all(within(b.length, p.on) for b in g):
                continue
            if not all(within(g[i + 1].start - g[i].start, p.step) for i in range(p.beeps - 1)):
                continue
            if max(b.freq for b in g) - min(b.freq for b in g) > self.settings.pitch_spread:
                continue
            if before and g[0].start - (before.start + before.length) < p.quiet_before - EPS:
                continue
            start, end, level = g[0].start, g[-1].start + g[-1].length, max(b.level for b in g)
            if level < self.settings.min_alarm_dbfs:
                continue
            pitch = float(np.median([b.freq for b in g]))
            for b in g:
                b.grouped = True
            recent = [r for r in seg.groups.get(p.kind, []) if start - r[0] <= 30]
            # the earlier group at the cycle: any (the main pass, as always), or for the CO pass one at its pitch and
            # level with no stray beep and no twin group between them (Settings.co_pair_*, co_veto_db, co_twin_*)
            prior = [s for s, e, f, lv in recent if within(start - s, p.cycle) and (not seg.strict or (
                abs(f - pitch) <= self.settings.co_pair_hz and abs(lv - level) <= self.settings.co_pair_db
                and not self._group_between(same, e, start, level, p)
                and not self._twin_between(recent, s, start, pitch, level)))]
            seg.groups[p.kind] = recent + [(start, end, pitch, level)]
            a = self.alarms.get(p.kind)
            if a:
                a.last, a.level = end, max(a.level, level)
            elif prior:
                first = max(prior)
                self.seq += 1
                a = Alarm(p.kind, first, end, level, f"{self.camera}-{p.kind}-{int(first)}-{self.seq}")
                self.alarms[p.kind] = a
                out.append({"type": "start", "id": a.id, "camera": self.camera, "label": p.kind, "start": round(a.start, 2),
                            "score": 1.0, "box": [0, 0, 1, 1], "level": round(level, 1), "freq": round(pitch),
                            "quiet": round(self._quiet_before(first, same, p), 1)})
        return out

    def _twin_between(self, recent: list, after: float, before: float, pitch: float, level: float) -> bool:
        """A recognised group between the two at their pitch and level: one source repeating faster than CO's cycle (a
        kitchen timer's CO-shaped groups every 3-4 s). A second alarm's groups differ in pitch or level and never veto."""
        cfg = self.settings
        return any(after < s < before and abs(f - pitch) <= cfg.co_twin_hz and abs(lv - level) <= cfg.co_twin_db
                   for s, _, f, lv in recent)

    def _group_between(self, same: list, after: float, before: float, level: float, p: Pattern) -> bool:
        """Between two groups, a beep of this pitch and pattern that no recognised group took, within co_veto_db of the
        group (past the first group's echo)."""
        return any(after + ECHO_S < b.start < before - EPS and within(b.length, p.on) and not b.grouped
                   and b.level >= level - self.settings.co_veto_db for b in same)

    def _quiet_before(self, first: float, same: list, p: Pattern) -> float:
        """Seconds of audio before `first` with no beep of this alarm (its pitch and its beep length), at most 30: what
        was really heard. The app pushes "sounding again" for an alarm that rejoins its old moment only after real
        quiet: a re-confirmation while its beeps went on (groups broken by barking: a flap), or right after a decoder
        restart (a new Detector: t0 is the audio's start), is the same alarm going on."""
        heard = [b.start + b.length for b in same if b.start < first - EPS and within(b.length, p.on)]
        since = max([self.t0 if self.t0 is not None else first, first - 30.0, *heard])
        return max(0.0, first - since)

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
