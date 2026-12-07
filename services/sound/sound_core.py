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
CO alarms may slow down: UL 2034 (5.3) lets the 5 s pause become 60 s +-10% after the first 4 minutes, and Kidde and
First Alert units do (Kidde's battery backup after 5 minutes): one T4 group a minute until CO clears (PY-10; sources in
deploy/README.md, "CO alarms that slow down"). So the two non-main passes also pair two clean T4 groups a slowed
cycle apart (SLOW_CYCLE) at one pitch and level with nothing of theirs between, and a slowed alarm holds for SLOW_HOLD.
Requiring the repeat is what keeps it quiet: on 24 h of the porch microphone (2026-10-18) single three-beep groups showed up twice (a 3.5 kHz bird or appliance), a repeated one never.

Nothing is recorded or sent anywhere by this module: it sees numbers and returns events.
"""
from __future__ import annotations

from collections import deque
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
# A slowed CO alarm (PY-10): group start to group start is the group (~0.7 s) + 60 s +-10% (UL 2034 5.3), so 54.7-66.7 s;
# a few seconds' margin each side for units that aren't exact. It holds past two slowed cycles, so it never ends between
# its groups, nor for one group the detector missed (an end and a start would make a new moment and a second push). Only
# groups at its own pitch and level hold it (Detector._mine): a slowed hold never hides another alarm (PR 86 review).
SLOW_CYCLE = (50.0, 72.0)
SLOW_HOLD = 2 * SLOW_CYCLE[1]
KEEP_S = 2 * SLOW_CYCLE[1] + 30  # beeps and groups kept this long: a slowed pair looks back over its minute, its quiet
# over one more slowed pause and 30 s (_quiet_before)
# A burst of five beep slots on its own (nothing of its pitch and level within CO's longest cycle either side) is an
# end-of-life signal: First Alert's "5 chirps every minute". A slowed pair near one heard in the last FIVE_MEMORY_S is
# refused, so a chirping alarm has to lose an end chirp every minute for ten minutes running (about 10^-7 a day at 5%
# chirp loss, 0.01 a day at 20%), not three (0.6 and 12 a day; PR 86 secondary review). A real slowed CO alarm's groups are
# four slots; its fast phase's groups are 5 s apart, never on their own.
FIVE_MEMORY_S = 600.0
# A slowed pair with bursts on its cadence before it (_chirping) is trusted on the share of whole four-beep groups only
# for a CO alarm at its pitch already confirmed in FIVE_MEMORY_S, or when those bursts are a short chain (at most
# CHAIN_MAX, with two empty slots the detector heard before it): a real alarm's unpaired groups go back to where it
# started, a chirper's go back as far as anyone listened (PR 86 round-3 review: one that often loses its fifth chirp
# reads as whole groups and raised 4.3 CO alarms a day under the share alone).
CHAIN_MAX = 4
# An open slowed alarm is held by bursts heard in part (_held_by_bursts) for at most this long after its last whole group:
# never for good by a low-battery chirp near its pitch (PR 86 round-4 review: no end in 23 minutes)
PART_HOLD_S = 600.0
HEARD_EVERY_S = 30.0  # an open alarm's "heard" record at most this often (alarms.ts: "still sounding" needs a newer one)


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
    slow: bool = False  # also pairs CO groups a slowed cycle apart (SLOW_CYCLE)
    pending: list = field(default_factory=list)  # slowed pairs waiting out CO's quiet_before after their second group
    long: deque = field(default_factory=deque)  # CO-length beeps (start, freq, level) of the last FIVE_MEMORY_S (slow passes)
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
    slow: bool = False  # confirmed by a slowed pair: holds SLOW_HOLD, and only by groups at its pitch and level
    pitch: float = 0.0
    tone_level: float = 0.0  # level of its latest group
    others: list = field(default_factory=list)  # (pitch, level) of other slowed alarms it stands for (one track per kind)
    told: float = 0.0  # `last` as of its latest start or "heard" record
    known: bool = True  # fast, or slowed from two slots the detector heard empty: its pitch may vouch for later pairs
    whole: float = 0.0  # end of its latest whole group (_held_by_bursts holds PART_HOLD_S past it at most)
    beat: float = 0.0  # start of its latest group or holding burst (the next must come a slowed cycle or two after it)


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
    ended: list = field(default_factory=list)  # (last, pitch) of fast CO alarms ended in the last FIVE_MEMORY_S
    seq: int = 0
    peak_dbfs: float = -120.0  # loudest band tone since last read (metrics)

    def __post_init__(self):
        cfg = self.settings
        # 1. every pattern, tone-only envelope, slams bridged (public review 5.2); 2. CO alone, stricter (CO in a room);
        # 3. main's way, exactly as before PR 75 (any loud sound lifts the envelope, no bridging, pairs any group at the
        # cycle): the others only add alarms, so nothing main caught is ever missed, on any input (PR 75 secondary
        # review: a slam's tone heard by 1. broke a first group main paired). eval/smoke_co_replay.py --gate checks it.
        # 1. and 2. also pair slowed CO groups (PY-10); 3. never does, so it stays main's.
        self.segs = [Segmenter(cfg.rel_drop, cfg.max_dropout, True, PATTERNS, slow=True),
                     Segmenter(cfg.co_rel_drop, cfg.co_max_dropout, False, (CO,), cfg.co_onset, True, slow=True),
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
                if seg.pending:
                    out += self._confirm_slow(seg, now)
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
        cutoff = start - KEEP_S
        seg.beeps = [b for b in seg.beeps if b.start >= cutoff]
        if seg.slow:
            if within(length, CO.on):
                seg.long.append((start, seg.beeps[-1].freq, seg.beeps[-1].level))
            while seg.long and seg.long[0][0] < start - FIVE_MEMORY_S:
                seg.long.popleft()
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
            recent = [r for r in seg.groups.get(p.kind, []) if start - r[0] <= KEEP_S]
            # the earlier group at the cycle: any (the main pass, as always), or for the CO pass one at its pitch and
            # level with no stray beep and no twin group between them (Settings.co_pair_*, co_veto_db, co_twin_*)
            prior = [s for s, e, f, lv in recent if within(start - s, p.cycle) and (not seg.strict or (
                abs(f - pitch) <= self.settings.co_pair_hz and abs(lv - level) <= self.settings.co_pair_db
                and not self._group_between(same, e, start, level, p)
                and not self._twin_between(recent, s, start, pitch, level)))]
            slow = [s for s, e, f, lv in recent if seg.slow and p is CO and self._slow_pair((s, e, f, lv), recent, same, start, pitch, level)]
            seg.groups[p.kind] = recent + [(start, end, pitch, level)]
            a = self.alarms.get(p.kind)
            if a and self._mine(a, pitch, level) and not (a.slow and prior):
                out += self._refresh(a, end, pitch, level, beat=start)
            elif prior:
                # main's way: a group at the cycle starts the alarm. An open slowed alarm ends first, at any pitch: a
                # fast cycle is never a slowed alarm's own (it never speeds up again), so it is a re-alarm or another
                # unit, and its start (with its quiet) is what main gives it; a slowed hold never hides or delays it
                out += self._end(a) if a else []
                out += self._start(p, max(prior), end, pitch, level, same, slow=False)
            elif slow:
                # confirmed only once CO's quiet_before has passed after this group with no fifth beep (_confirm_slow)
                seg.pending.append((max(slow), start, end, pitch, level))
        return out

    def _mine(self, a: Alarm, pitch: float, level: float) -> bool:
        """Does a group at this pitch and level belong to open alarm `a`? Always for a fast alarm (main's way: any group
        holds it); for a slowed one only at its pitch and level (co_pair_*), or one of the other slowed alarms it stands
        for: a once-a-minute beeper elsewhere must never hold it open, nor a real alarm at another pitch go unannounced
        under it (PR 86 review)."""
        cfg = self.settings
        return not a.slow or any(abs(pitch - f) <= cfg.co_pair_hz and abs(level - lv) <= cfg.co_pair_db
                                 for f, lv in [(a.pitch, a.tone_level), *a.others])

    def _refresh(self, a: Alarm, end: float, pitch: float, level: float, beat: float | None = None,
                 part: bool = False) -> list[dict]:
        """A group of open alarm `a` heard (`part`: a burst of it heard in part, _held_by_bursts): it holds on, and every
        HEARD_EVERY_S a "heard" record says so (the app's "still sounding" push waits for one newer than its first push:
        a slowed alarm's hold outlives that reminder)."""
        a.beat = max(a.beat, beat if beat is not None else end - 0.8)
        if not part:
            a.whole = max(a.whole, end)
        if a.slow and not (abs(pitch - a.pitch) <= self.settings.co_pair_hz and abs(level - a.tone_level) <= self.settings.co_pair_db):
            a.last, a.level = max(a.last, end), max(a.level, level)  # one of its others: its own pitch stays
        else:
            a.last, a.level, a.pitch, a.tone_level = max(a.last, end), max(a.level, level), pitch, level
        if a.last - a.told < HEARD_EVERY_S:
            return []
        a.told = a.last
        return [{"type": "heard", "id": a.id, "camera": self.camera, "label": a.kind, "start": round(a.start, 2),
                 "heard": round(a.last, 2), "score": 1.0, "box": [0, 0, 1, 1], "level": round(a.level, 1)}]

    def _start(self, p: Pattern, first: float, end: float, pitch: float, level: float, same: list, slow: bool) -> list[dict]:
        self.seq += 1
        a = Alarm(p.kind, first, end, level, f"{self.camera}-{p.kind}-{int(first)}-{self.seq}", slow=slow, pitch=pitch,
                  tone_level=level, told=end, whole=end, beat=end - 0.8)
        self.alarms[p.kind] = a
        return [{"type": "start", "id": a.id, "camera": self.camera, "label": p.kind, "start": round(a.start, 2),
                 "score": 1.0, "box": [0, 0, 1, 1], "level": round(level, 1), "freq": round(pitch), "heard": round(end, 2),
                 "quiet": round(self._quiet_before(first, same, p, SLOW_CYCLE[1] if slow else 0.0), 1)}]

    def _end(self, a: Alarm) -> list[dict]:
        del self.alarms[a.kind]
        if a.kind == CO.kind and not a.slow:
            self.ended = [e for e in self.ended if e[0] >= a.last - FIVE_MEMORY_S]
            self.ended += [(a.last, f) for f in [a.pitch, *(f for f, _ in a.others)]]
        return [{"type": "end", "id": a.id, "camera": self.camera, "label": a.kind, "start": round(a.start, 2),
                 "end": round(a.last, 2), "heard": round(a.last, 2), "score": 1.0, "box": [0, 0, 1, 1],
                 "level": round(a.level, 1)}]

    def _confirm_slow(self, seg: Segmenter, now: float) -> list[dict]:
        """Slowed pairs whose second group has had CO's quiet_before since it ended: a whole group (no fifth beep after
        it either), and no run of five beeps at their pitch and level in what is kept (an end-of-life alarm's "5 chirps
        every minute" with one chirp lost made two four-beep groups a minute apart: PR 86 review)."""
        out, cfg = [], self.settings
        for item in [q for q in seg.pending if now >= q[2] + CO.quiet_before]:
            seg.pending.remove(item)
            first, start, end, pitch, level = item
            same = [b for b in seg.beeps if abs(b.freq - pitch) <= cfg.pitch_spread]
            if (any(end + EPS < b.start <= end + CO.quiet_before and within(b.length, CO.on) and b.level >= level - cfg.co_pair_db
                    for b in same) or self._five_run(same, level) or self._five_heard(start, pitch, level)
                    or self._chirping(first, start - first, pitch, level)):
                continue
            a = self.alarms.get(CO.kind)
            if a and a.slow and not self._mine(a, pitch, level) and len(a.others) < 4:
                a.others.append((pitch, level))  # a second slowed alarm (or this one, a door closed): the same track,
                # held by either, instead of each ending the other every minute (PR 86 secondary review)
            if a and self._mine(a, pitch, level):
                out += self._refresh(a, end, pitch, level, beat=start)
                continue
            out += self._end(a) if a else []
            out += self._start(CO, first, end, pitch, level, same, slow=True)
            # from a detector's start a slowed pair has no past: an alarm, or a chirper heard from its middle
            self.alarms[CO.kind].known = self.t0 is None or first - 2 * (start - first) - 9.0 >= self.t0
        return out

    def _five_heard(self, before: float, pitch: float, level: float) -> bool:
        """A burst of five beep slots on its own at this pitch and level in the last FIVE_MEMORY_S before `before`, as
        either slowed pass heard it: an end-of-life alarm chirping (FIVE_MEMORY_S). Either: the strict CO pass often
        loses a fifth chirp to its onset split, so alone it paired a chirper's four-beep bursts (24 h replay stream)."""
        return any(self._slots(r) >= 5 for seg in self.segs if seg.slow for r in self._lone(seg, before, pitch, level))

    def _chirping(self, first: float, period: float, pitch: float, level: float) -> bool:
        """Something beeping once a minute here for minutes without being an alarm: bursts on their own at this pitch and
        level one and two of the pair's periods before its first group (3 s either way), as either slowed pass heard
        them, and fewer than half of the bursts on that cadence in FIVE_MEMORY_S whole four-beep groups. An end-of-life
        alarm chirping in a room where the detector itself misses chirps (few whole five-chirp bursts reach
        FIVE_MEMORY_S) is heard as two or three beeps a minute, now and then four, and made a four-beep pair twice in
        24 h of out-of-sample replay. A real slowed CO alarm before its first pair has its fast phase (never on its own)
        or nothing, and its own earlier groups are mostly whole: one half heard, an echo piece on one, or a level step
        never locks it out (the PR 86 round-2 review: counting any burst refused every later pair of a real alarm once
        two of its groups went by unpaired). That share is trusted only for an alarm at this pitch that vouches
        (_alarm_here), or for a short chain of bursts (CHAIN_MAX) with two slots the detector heard empty before it: a
        chirper that loses its fifth chirp most minutes reads as whole groups too, and its bursts go back as far as the
        detector listened (the PR 86 round-3 review: 4.3 CO alarms a day at 80% on the share alone). One already open
        is held by its own groups (_mine) and its bursts (_held_by_bursts), never by this check."""
        runs = [r for seg in self.segs if seg.slow for r in self._lone(seg, first, pitch, level)]
        slots, at = [], first  # each slot one period before the burst found in the last (a pair's own period is a few
        # tenths off a unit's: fixed slots drifted off a chirper's cadence within minutes and cut its chain short)
        for _ in range(int(FIVE_MEMORY_S // period)):
            near = [r for r in runs if abs(r[0] - (at - period)) <= 3.0]
            slots.append(near)
            at = min((r[0] for r in near), key=lambda t: abs(t - (at - period))) if near else at - period
        if not (slots[0] and slots[1]):
            return False
        whole = lambda near: any(self._slots(r) == 4 and len(self._beeps(r)) == 4 for r in near)
        if self._alarm_here(first, pitch):
            seen = [near for near in slots if near]
            return 2 * sum(map(whole, seen)) < len(seen)
        # a fresh alarm: the chain of bursts before it must end, two empty slots in a row the detector heard (a gap of
        # one is a burst lost), and be short; what is kept starts FIVE_MEMORY_S before the latest frame (~ the pair's end)
        heard_from = max(self.t0 if self.t0 is not None else first, first + period - FIVE_MEMORY_S) + 6.0
        chain, k = [], 0
        while True:
            if k + 1 >= len(slots) or self._slot_time(slots, first, period, k + 2) - 3.0 < heard_from:
                return True  # it may go back further than the detector can tell
            if not slots[k] and not slots[k + 1]:
                break
            chain += [slots[k]] if slots[k] else []
            k += 1
        return len(chain) > CHAIN_MAX or 2 * sum(map(whole, chain)) < len(chain)

    def _spoiled(self, a: Alarm, before: float) -> bool:
        """A lone burst of five slots at alarm `a`'s pitch heard since it began: an end-of-life chirper (a real alarm's
        slowed groups are four), so it vouches for nothing (a chirper first heard as an alarm must not re-raise)."""
        return any(r[0] >= a.start and self._slots(r) >= 5 for seg in self.segs if seg.slow
                   for r in self._lone(seg, before, a.pitch, a.tone_level))

    @staticmethod
    def _slot_time(slots: list, first: float, period: float, k: int) -> float:
        """Where slot k (1 = one period before `first`) sits, following the bursts found in the slots before it."""
        at = first
        for near in slots[:k - 1]:
            at = min((r[0] for r in near), key=lambda t: abs(t - (at - period))) if near else at - period
        return at - period

    def _alarm_here(self, before: float, pitch: float) -> bool:
        """A CO alarm at this pitch that vouches for a pair after bursts on its cadence: a fast one open now or ended in the
        FIVE_MEMORY_S before `before` (a chirp never makes a fast cycle), or a slowed one open now that began from two
        slots the detector heard empty (`known`) and has heard no lone burst of five since (_spoiled). A slowed one that
        ended vouches for nothing: a chirper once taken for an alarm would vouch for itself every time it began again."""
        cfg, a = self.settings, self.alarms.get(CO.kind)
        near = [a.pitch, *(f for f, _ in a.others)] if a and a.known and not self._spoiled(a, before) else []
        near += [f for last, f in self.ended if last >= before - FIVE_MEMORY_S]
        return any(abs(f - pitch) <= cfg.co_pair_hz for f in near)

    def _lone(self, seg: Segmenter, before: float, pitch: float, level: float) -> list[list]:
        """Runs of CO-length beeps at this pitch and level before `before` (FIVE_MEMORY_S kept), each within CO's
        quiet_before of the last, with nothing of theirs within CO's longest cycle either side: never a fast CO group."""
        cfg = self.settings
        ts = [t for t, f, lv in seg.long if t < before and abs(f - pitch) <= cfg.pitch_spread and lv >= level - cfg.co_pair_db]
        runs, cur = [], []
        for t in ts:
            if cur and t - cur[-1] > CO.quiet_before:
                runs.append(cur); cur = []
            cur.append(t)
        if cur:
            runs.append(cur)
        return [r for i, r in enumerate(runs) if (i == 0 or r[0] - runs[i - 1][-1] > CO.cycle[1])
                and (i == len(runs) - 1 or runs[i + 1][0] - r[-1] > CO.cycle[1])]

    @staticmethod
    def _beeps(r: list) -> list:
        """A run's beep starts with pieces closer than any beep step (a split, a noise piece on one beep) as one."""
        out = []
        for t in r:
            if not out or t - out[-1] >= CO.step[0]:
                out.append(t)
        return out

    @staticmethod
    def _slots(r: list) -> int:
        """Beep slots a run of beep starts covers: heard ones, or a gap of a missing one at the run's own step (its lower
        median gap, never the smallest, which onset jitter shortens: a T4 group's 0.16 s gap read four beeps as five);
        pieces closer than any beep step (a split, a noise piece on one beep) count as one."""
        r2 = Detector._beeps(r)
        if len(r2) < 2:
            return len(r2)
        gaps = sorted(b - a for a, b in zip(r2, r2[1:]))
        step = max(gaps[(len(gaps) - 1) // 2], CO.step[0])
        return max(len(r2), round((r2[-1] - r2[0]) / step) + 1)

    def _five_run(self, same: list, level: float) -> bool:
        """A run of beeps at this level, each within CO's quiet_before of the last, that covers five or more beep slots
        (_slots): five chirps with one masked still cover five. A T4 alarm's groups are four, with 1.5 s of quiet on each
        side."""
        cfg = self.settings
        beeps = sorted((b.start for b in same if within(b.length, CO.on) and b.level >= level - cfg.co_pair_db))
        runs, cur = [], []
        for t in beeps:
            if cur and t - cur[-1] > CO.quiet_before:
                runs.append(cur); cur = []
            cur.append(t)
        runs.append(cur)
        return any(self._slots(r) >= 5 for r in runs)

    def _slow_pair(self, g1: tuple, recent: list, same: list, start: float, pitch: float, level: float) -> bool:
        """g1 and the group at `start` as one slowed CO alarm (PY-10): a slowed cycle apart, at one pitch and level
        (co_pair_*), g1 a whole group (no beep of its pitch within CO's quiet_before after it: not the first four of an
        end-of-life alarm's five chirps a minute), and between them no stray CO-length beep of their pitch and level and
        no other group at their pitch (a timer or alarm clock repeating)."""
        s, e, f, lv = g1
        cfg = self.settings
        if not (within(start - s, SLOW_CYCLE) and abs(f - pitch) <= cfg.co_pair_hz and abs(lv - level) <= cfg.co_pair_db):
            return False
        if any(e + EPS < b.start <= e + CO.quiet_before and within(b.length, CO.on) and b.level >= lv - cfg.co_pair_db
               for b in same):  # a fifth beep, not the group's echo (5-12 dB under it in a room)
            return False
        return not (self._group_between(same, e, start, level, CO)
                    or any(s < s2 < start and abs(f2 - pitch) <= cfg.co_pair_hz for s2, _, f2, _ in recent))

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

    def _quiet_before(self, first: float, same: list, p: Pattern, pause: float = 0.0) -> float:
        """Seconds of audio before `first` with no beep of this alarm (its pitch and its beep length), at most 30: what
        was really heard. The app pushes "sounding again" for an alarm that rejoins its old moment only after real
        quiet: a re-confirmation while its beeps went on (groups broken by barking: a flap), or right after a decoder
        restart (a new Detector: t0 is the audio's start), is the same alarm going on. A slowed CO alarm (PY-10) pauses a
        minute between groups by design, so its quiet is what was heard beyond one slowed `pause`: its fast phase ending
        is not quiet (one slowed group missed never ends it: SLOW_HOLD; a decoder restart still isn't quiet, t0 caps
        it, though the app makes a new moment of it when the new start is past its moment gap)."""
        heard = [b.start + b.length for b in same if b.start < first - EPS and within(b.length, p.on)]
        since = max([self.t0 if self.t0 is not None else first, first - 30.0 - pause, *heard])
        return min(30.0, max(0.0, first - since - pause)) if pause else max(0.0, first - since)

    def _expire(self, now: float) -> list[dict]:
        out = []
        for p in PATTERNS:
            a = self.alarms.get(p.kind)
            if a and a.slow and now - a.last > SLOW_HOLD:
                out += self._held_by_bursts(a)
            if a and now - a.last > (SLOW_HOLD if a.slow else p.hold):
                out += self._end(a)
        return out

    def _held_by_bursts(self, a: Alarm) -> list[dict]:
        """A slowed alarm's groups heard only in part (two or three beeps: barking, a door, the room) still hold it, on
        its own cadence, pitch and level, never a burst of five (a chirper): a real alarm damaged mid-way stays one alarm
        with no second push, and a chirper once taken for one stays that one alarm instead of starting again (PR 86
        round-3 review). Bounded (PR 86 round-4 review: a low-battery chirp near its pitch held a stopped alarm open for
        good): each burst two to four beeps at CO's step, a slowed cycle or two after the alarm's last group or holding
        burst (3 s either way), and none past PART_HOLD_S after its last whole group."""
        runs = sorted({tuple(r) for seg in self.segs if seg.slow for r in self._lone(seg, float("inf"), a.pitch, a.tone_level)
                       if r[0] > a.last and self._part(r)})
        out, lo, hi = [], SLOW_CYCLE[0] - 3.0, SLOW_CYCLE[1] + 3.0
        for r in runs:
            gap = r[0] - a.beat
            if r[0] <= a.whole + PART_HOLD_S and (lo <= gap <= hi or 2 * lo <= gap <= 2 * hi):
                out += self._refresh(a, r[-1] + CO.on[0], a.pitch, a.tone_level, beat=r[0], part=True)
        return out

    def _part(self, r: list) -> bool:
        """A burst of two to four beeps at CO's step: a T4 group heard in part, never a chirp alone or a chirper's five."""
        b = self._beeps(r)
        return 2 <= len(b) <= 4 and self._slots(r) <= 4 and all(within(y - x, CO.step) for x, y in zip(b, b[1:]))

    def close(self) -> list[dict]:
        """End open alarms (stream lost or shutting down) so no moment stays 'happening now'."""
        out = []
        for a in list(self.alarms.values()):
            out.append({"type": "end", "id": a.id, "camera": self.camera, "label": a.kind, "start": round(a.start, 2),
                        "end": round(a.last, 2), "score": 1.0, "box": [0, 0, 1, 1], "level": round(a.level, 1)})
        self.alarms.clear()
        return out
