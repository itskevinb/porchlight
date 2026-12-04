"""Glass breaking and dog barking from a camera's microphone, with YAMNet (pure parts unit-tested; I/O in
porchlight_sound.py).

YAMNet (Google, Apache-2.0; trained on AudioSet's 521 sound classes) scores a 0.975 s window of 16 kHz audio. Here:
- `patch()` turns a window into YAMNet's 96 x 64 log-mel patch exactly as its features.py does (25 ms periodic Hann
  frames every 10 ms, 512-point FFT magnitude, 64 HTK mel bands 125-7500 Hz, log(mel + 0.001)), so the model file is
  only the network (services/models/yamnet_to_openvino.py) and nothing here needs TensorFlow.
- `Model` runs it with OpenVINO on the CPU, one window every 0.24 s (half YAMNet's own hop), only for windows loud
  enough to count.
- `Classes` turns the per-window scores into start/end events in the detector's format. A hit is a run of windows in a
  row over the camera's threshold (and loud enough): one short sound fills about four overlapping windows, so it is
  one hit. Glass counts on its first hit (`span` 0). A bark needs a second, separate hit starting at least `span`
  seconds after the first within `within` seconds, or one hit that goes on for a window plus `span` (the dog sound
  itself lasted `span` seconds: rapid barking overlaps into one run). The event ends `hold` seconds after the last
  window over the threshold.

Thresholds come from a replay of real porch audio (docs/sound-classes.md): what the camera's microphone hears in a
normal week, against glass and bark recordings mixed into it. Nothing is recorded or sent anywhere: the audio is
looked at and dropped, like the smoke / CO check.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

SR = 16000
WIN = 15600  # 96 frames of 10 ms + the 25 ms window: one YAMNet patch
HOP = 3840  # 0.24 s: half YAMNet's own hop, so a short crash isn't split across two windows (docs/sound-classes.md)
STFT_WIN, STFT_HOP, NFFT = 400, 160, 512

# YAMNet class indices (yamnet_class_map.csv). A sound's score in a window: for each group the highest of its classes,
# then the lowest of the groups (every group has to agree).
SOUNDS: dict[str, tuple[tuple[int, ...], ...]] = {
    # Glass, and Shatter or Breaking: "Glass" alone (with "Chink, clink") is dishes and glasses in the kitchen, ~12 a
    # day on the porch microphone; real breaking glass scores Breaking 0.93 / Shatter 0.81 (median of 40 ESC-50 clips)
    "glass_break": ((435,), (437, 464)),
    "dog_bark": ((69, 70, 73),),  # Dog, Bark, Bow-wow
}


def sound_score(scores: np.ndarray, sound: str) -> float:
    """One window's [521] scores → this sound's score."""
    return float(min(max(scores[c] for c in group) for group in SOUNDS[sound]))


@dataclass(frozen=True)
class Rule:
    threshold: float
    span: float  # seconds between two separate hits, or how long one hit's sound must last (0: one window is enough)
    within: float  # the two hits inside this many seconds
    hold: float  # the event ends this long after its last window over the threshold
    min_dbfs: float = -50.0  # quieter windows never count (RMS of the window)


# Defaults from the replay of 4.6 days of the porch microphone (docs/sound-classes.md). A camera can set its own
# threshold and loudness floor per sound (config "sounds").
RULES = {
    # only loud glass: every quieter "breaking" on the porch microphone was the kitchen (0 a day at -25 dBFS, 0.4 at -30)
    "glass_break": Rule(threshold=0.5, span=0.0, within=0.0, hold=10.0, min_dbfs=-25.0),
    # two separate hits 1 s apart, or 1 s of dog sound on end: one short yelp (~4 overlapping windows) never fires
    "dog_bark": Rule(threshold=0.5, span=1.0, within=10.0, hold=30.0, min_dbfs=-50.0),
}


def _hz_to_mel(f):
    return 1127.0 * np.log(1.0 + np.asarray(f, np.float64) / 700.0)


def mel_matrix(bands=64, lo=125.0, hi=7500.0) -> np.ndarray:
    """tf.signal.linear_to_mel_weight_matrix(64, 257, 16000, 125, 7500): [257, 64], the DC bin left out."""
    bins = NFFT // 2 + 1
    mel = _hz_to_mel(np.linspace(0.0, SR / 2, bins)[1:])[:, None]
    edges = np.linspace(_hz_to_mel(lo), _hz_to_mel(hi), bands + 2)
    lower, center, upper = edges[:-2], edges[1:-1], edges[2:]
    w = np.maximum(0.0, np.minimum((mel - lower) / (center - lower), (upper - mel) / (upper - center)))
    return np.pad(w, [[1, 0], [0, 0]]).astype(np.float32)


_MEL = mel_matrix()
_HANN = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(STFT_WIN) / STFT_WIN)).astype(np.float32)  # periodic, as tf.signal


def patch(x: np.ndarray) -> np.ndarray:
    """One [96, 64] log-mel patch from WIN samples (16 kHz, -1..1)."""
    x = np.asarray(x, np.float32)
    assert len(x) == WIN, len(x)
    frames = np.lib.stride_tricks.sliding_window_view(x, STFT_WIN)[::STFT_HOP] * _HANN
    mag = np.abs(np.fft.rfft(frames, NFFT, axis=1)).astype(np.float32)
    return np.log(mag @ _MEL + 0.001).astype(np.float32)


def dbfs(x: np.ndarray) -> float:
    return float(20 * np.log10(np.sqrt(np.mean(np.square(x, dtype=np.float64))) + 1e-9))


class Model:
    """YAMNet in OpenVINO on the CPU, one thread, FP32 (the iGPU is the detector's). 3.2 ms a window on the reference install's CPU,
    the same scores as TensorFlow's YAMNet to 2.4e-4 (checked there 2026-11-30). Shared by the cameras' threads."""

    def __init__(self, xml: str):
        import threading

        import openvino as ov
        core = ov.Core()
        self.compiled = core.compile_model(core.read_model(xml), "CPU", {"INFERENCE_NUM_THREADS": 1, "INFERENCE_PRECISION_HINT": "f32"})
        self.lock = threading.Lock()

    def __call__(self, patches: np.ndarray) -> np.ndarray:
        """[N, 96, 64] → [N, 521] scores."""
        with self.lock:
            return self.compiled(np.ascontiguousarray(patches, np.float32))[0]


@dataclass
class _Open:
    id: str
    start: float
    last: float
    score: float
    level: float


@dataclass
class Classes:
    """Feed samples with the time of the first; get events for the sounds this camera listens for."""

    camera: str
    model: object  # callable [N, 96, 64] → [N, 521]
    rules: dict[str, Rule] = field(default_factory=dict)  # sound → rule, only the ones turned on
    buf: np.ndarray = field(default_factory=lambda: np.zeros(0, np.float32))
    t0: float | None = None  # time of buf[0]
    onsets: dict = field(default_factory=dict)  # sound → start times of recent hits (runs of windows over the threshold)
    run: dict = field(default_factory=dict)  # sound → start of the hit going on now (absent between hits)
    open: dict = field(default_factory=dict)  # sound → _Open
    peak: dict = field(default_factory=dict)  # sound → highest score since last read (metrics)
    windows: int = 0
    seq: int = 0

    def feed(self, x: np.ndarray, t: float) -> list[dict]:
        if self.t0 is None:
            self.t0 = t - len(self.buf) / SR
        self.buf = np.concatenate([self.buf, np.asarray(x, np.float32)])
        out: list[dict] = []
        starts = list(range(0, len(self.buf) - WIN + 1, HOP))
        if not starts:
            return out
        wins = [self.buf[s:s + WIN] for s in starts]
        loud = [dbfs(w) for w in wins]
        keep = [i for i, d in enumerate(loud) if d >= min(r.min_dbfs for r in self.rules.values())]
        scores = self.model(np.stack([patch(wins[i]) for i in keep])) if keep else np.zeros((0, 521), np.float32)
        by_win = dict(zip(keep, scores))
        for i, s in enumerate(starts):
            when = self.t0 + s / SR  # window start
            self.windows += 1
            for sound, rule in self.rules.items():
                score = sound_score(by_win[i], sound) if i in by_win and loud[i] >= rule.min_dbfs else 0.0
                self.peak[sound] = max(self.peak.get(sound, 0.0), score)
                out += self._step(sound, rule, when, score, loud[i])
        used = starts[-1] + HOP
        self.buf = self.buf[used:]
        self.t0 += used / SR
        return out

    def _step(self, sound: str, rule: Rule, when: float, score: float, level: float) -> list[dict]:
        out = []
        o = self.open.get(sound)
        if score < rule.threshold:
            self.run.pop(sound, None)  # the hit (if any) is over: the next window over starts a new one
        else:
            if sound not in self.run:
                self.run[sound] = when
                self.onsets[sound] = [h for h in self.onsets.get(sound, []) if when - h <= rule.within] + [when]
            onsets = self.onsets[sound]
            two = len(onsets) >= 2 and onsets[-1] - onsets[0] >= rule.span
            long = when - self.run[sound] >= (WIN / SR + rule.span if rule.span else 0)
            if o:
                o.last, o.score, o.level = when, max(o.score, score), max(o.level, level)
            elif two or long:
                self.seq += 1
                first = onsets[0]
                o = _Open(f"{self.camera}-{sound}-{int(first)}-{self.seq}", first, when, score, level)
                self.open[sound] = o
                out.append({"type": "start", "id": o.id, "camera": self.camera, "label": sound, "start": round(first, 2),
                            "score": round(score, 3), "box": [0, 0, 1, 1], "level": round(level, 1)})
        if o and when - o.last > rule.hold:
            out.append(self._end(sound))
        return out

    def _end(self, sound: str) -> dict:
        o = self.open.pop(sound)
        self.onsets.pop(sound, None)
        self.run.pop(sound, None)
        return {"type": "end", "id": o.id, "camera": self.camera, "label": sound, "start": round(o.start, 2),
                "end": round(o.last + WIN / SR, 2), "score": round(o.score, 3), "box": [0, 0, 1, 1], "level": round(o.level, 1)}

    def close(self) -> list[dict]:
        """End open sounds (stream lost or shutting down) so no moment stays 'happening now'."""
        return [self._end(s) for s in list(self.open)]
