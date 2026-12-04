"""Unit tests for the alarm detector (run: python3 -m unittest test_sound_core.py). Synthetic alarms over noise."""
import unittest

import numpy as np

import sound_core as sc

T = 1792090000.0
rng = np.random.default_rng(7)


def tone(seconds, freq=3150.0, amp=0.2):
    t = np.arange(int(seconds * sc.SR)) / sc.SR
    return (amp * np.sin(2 * np.pi * freq * t)).astype(np.float32)


def quiet(seconds):
    return np.zeros(int(seconds * sc.SR), np.float32)


def pattern(on, off, n, pause, cycles, **kw):
    parts = []
    for _ in range(cycles):
        for i in range(n):
            parts.append(tone(on, **kw))
            parts.append(quiet(off if i < n - 1 else pause))
    return np.concatenate(parts)


def echo_pattern(on, off, n, pause, cycles, freq=3281.0, amp=0.7, blips=False):
    """As heard in a real house (2026-10-18 test): each beep at ~-3 dBFS leaves a tail at its pitch that starts ~17 dB
    lower and fades to ~-60 dBFS within the gap, and short blips at other pitches turn up just before some groups."""
    parts = []
    for c in range(cycles):
        for i in range(n):
            parts.append(tone(on, freq=freq, amp=amp))
            gap = off if i < n - 1 else pause
            t = np.arange(int(gap * sc.SR)) / sc.SR
            tail = amp * 0.14 * 10 ** (-(40 / 20) * t / 0.45) * np.sin(2 * np.pi * freq * (t + on))
            if blips and i == n - 1 and c % 2:
                b0 = int((gap - 0.6) * sc.SR)
                tail[b0:b0 + int(0.08 * sc.SR)] += tone(0.08, freq=2500, amp=0.3)[: len(tail[b0:b0 + int(0.08 * sc.SR)])]
            parts.append(tail.astype(np.float32))
    return np.concatenate(parts)


def noisy(x, level=0.01):
    return (x + rng.normal(0, level, len(x))).astype(np.float32)


def run(x, chunk=8000):
    d = sc.Detector("front_porch")
    events = []
    for i in range(0, len(x), chunk):
        events += d.feed(x[i:i + chunk], T + i / sc.SR)
    return d, events


class DetectorTest(unittest.TestCase):
    def test_smoke_t3_starts_after_the_repeat_and_ends_after_quiet(self):
        x = noisy(np.concatenate([quiet(2), pattern(0.5, 0.5, 3, 1.5, 4), quiet(30)]))
        _, ev = run(x)
        self.assertEqual([(e["type"], e["label"]) for e in ev], [("start", "smoke_alarm"), ("end", "smoke_alarm")])
        self.assertAlmostEqual(ev[0]["start"], T + 2, delta=0.1)  # the first group, not the one that confirmed it
        self.assertAlmostEqual(ev[1]["end"], T + 2 + 16 - 1.5, delta=0.2)
        self.assertTrue(3000 <= ev[0]["freq"] <= 3300)

    def test_smoke_t3_in_an_echoing_room(self):
        # 2026-10-18 test: the tails filled the 0.5 s gaps and the detector saw one 2.7 s tone per group
        x = noisy(np.concatenate([quiet(1), echo_pattern(0.55, 0.37, 3, 1.25, 4, blips=True), quiet(30)]), 0.002)
        _, ev = run(x)
        self.assertEqual([(e["type"], e["label"]) for e in ev], [("start", "smoke_alarm"), ("end", "smoke_alarm")])

    def test_co_t4(self):
        x = noisy(np.concatenate([quiet(1), pattern(0.1, 0.1, 4, 5.0, 3, freq=3300), quiet(40)]))
        _, ev = run(x)
        self.assertEqual([(e["type"], e["label"]) for e in ev], [("start", "co_alarm"), ("end", "co_alarm")])

    def test_one_group_is_not_an_alarm(self):
        _, ev = run(noisy(np.concatenate([pattern(0.5, 0.5, 3, 1.5, 1), quiet(10)])))
        self.assertEqual(ev, [])

    def test_irregular_beeps_noise_and_a_quiet_alarm_stay_silent(self):
        irregular = np.concatenate([np.concatenate([tone(rng.uniform(0.25, 0.85), freq=3490), quiet(rng.uniform(0.2, 2.5))]) for _ in range(40)])
        self.assertEqual(run(noisy(irregular))[1], [])
        self.assertEqual(run(rng.normal(0, 0.2, 60 * sc.SR).astype(np.float32))[1], [])  # loud hiss
        self.assertEqual(run(noisy(pattern(0.5, 0.5, 3, 1.5, 4, amp=0.0003), 0.00005))[1], [])  # under the level floor
        self.assertEqual(run(noisy(pattern(0.1, 0.1, 4, 5.0, 3, freq=3500, amp=0.003), 0.00005))[1], [])  # the -56 dBFS chirp
        wrong_pitch = pattern(0.5, 0.5, 3, 1.5, 4, freq=1000)
        self.assertEqual(run(noisy(wrong_pitch))[1], [])

    def test_close_ends_an_open_alarm(self):
        d, ev = run(noisy(pattern(0.5, 0.5, 3, 1.5, 3)))
        self.assertEqual([e["type"] for e in ev], ["start"])
        end = d.close()
        self.assertEqual((end[0]["type"], end[0]["id"]), ("end", ev[0]["id"]))
        self.assertEqual(d.close(), [])

    def test_chunk_size_does_not_matter(self):
        x = noisy(np.concatenate([pattern(0.5, 0.5, 3, 1.5, 3), quiet(25)]))
        a = [(e["type"], e["start"]) for e in run(x, 1000)[1]]
        b = [(e["type"], e["start"]) for e in run(x, 16000)[1]]
        self.assertEqual(a, b)


if __name__ == "__main__":
    unittest.main()
