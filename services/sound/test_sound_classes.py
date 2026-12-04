"""Tests for the glass / bark part of the sound service (run: python3 -m unittest test_sound_classes.py).

No model needed: YAMNet's front end is checked against numbers TensorFlow's own features.py gave (2026-11-30), and the
event logic runs on a fake model whose scores follow the audio's loudness.
"""
import unittest

import numpy as np

import sound_classes as scl

T = 1792090000.0


class FrontEndTest(unittest.TestCase):
    def test_mel_matrix_is_tensorflows(self):
        w = scl.mel_matrix()
        self.assertEqual(w.shape, (257, 64))
        self.assertTrue(np.all(w[0] == 0))  # the DC bin never counts
        # tf.signal.linear_to_mel_weight_matrix(64, 257, 16000, 125.0, 7500.0).numpy().sum()
        self.assertAlmostEqual(float(w.sum()), 230.91358947753906, places=3)

    def test_patch_is_yamnets(self):
        """A 1 kHz tone at 0.3: TensorFlow's YAMNet (features.py, 2.22) gave these log-mel values for its first patch."""
        t = np.arange(scl.WIN) / scl.SR
        p = scl.patch((0.3 * np.sin(2 * np.pi * 1000 * t)).astype(np.float32))
        self.assertEqual(p.shape, (96, 64))
        self.assertAlmostEqual(float(p.mean()), -5.274763584136963, places=3)
        for band, want in zip((0, 10, 20, 30, 40, 63), (-6.5789, -4.92563, 3.57102, -5.6589, -6.69305, -6.89526)):
            self.assertAlmostEqual(float(p[10, band]), want, places=2)

    def test_glass_needs_shatter_or_breaking_too(self):
        """Dishes and glasses clinking score high on Glass alone; breaking glass also scores Shatter or Breaking."""
        s = np.zeros(521, np.float32)
        s[435] = 0.95  # Glass
        s[436] = 0.9  # Chink, clink
        self.assertEqual(scl.sound_score(s, "glass_break"), 0.0)
        s[464] = 0.7  # Breaking
        self.assertAlmostEqual(scl.sound_score(s, "glass_break"), 0.7, places=5)
        s[437] = 0.99  # Shatter: still capped by Glass
        self.assertAlmostEqual(scl.sound_score(s, "glass_break"), 0.95, places=5)

    def test_bark_is_any_dog_class(self):
        s = np.zeros(521, np.float32)
        s[73] = 0.6  # Bow-wow
        self.assertAlmostEqual(scl.sound_score(s, "dog_bark"), 0.6, places=5)

    def test_silence(self):
        p = scl.patch(np.zeros(scl.WIN, np.float32))
        self.assertTrue(np.allclose(p, np.log(0.001)))
        self.assertLess(scl.dbfs(np.zeros(100, np.float32)), -150)


class FakeModel:
    """Scores from the patch itself: a window with a frame louder than faint noise (mean log-mel above -1.5: noise at
    0.02, about -40 dBFS, and up) is "glass" and "dog" at `level`, whatever the loudness floor says."""

    def __init__(self, level=0.9):
        self.level, self.calls, self.windows = level, 0, 0

    def __call__(self, patches):
        self.calls += 1
        self.windows += len(patches)
        out = np.zeros((len(patches), 521), np.float32)
        loud = patches.mean(axis=2).max(axis=1) > -1.5
        out[loud, 435] = out[loud, 464] = self.level  # Glass, Breaking
        out[loud, 70] = self.level  # Bark
        return out


def noise(seconds, amp, seed=0):
    return (np.random.default_rng(seed).standard_normal(int(seconds * scl.SR)) * amp).astype(np.float32)


def feed(c, x, t=T, chunk=scl.SR // 2):
    out = []
    for i in range(0, len(x), chunk):
        out += c.feed(x[i:i + chunk], t + i / scl.SR)
    return out


class ClassesTest(unittest.TestCase):
    def test_glass_starts_on_one_window_and_ends_after_the_hold(self):
        c = scl.Classes("front_porch", FakeModel(), {"glass_break": scl.RULES["glass_break"]})
        x = np.concatenate([noise(3, 0.0003), noise(0.3, 0.3, 1), noise(25, 0.0003, 2)])
        ev = feed(c, x)
        self.assertEqual([e["type"] for e in ev], ["start", "end"])
        s, e = ev
        self.assertEqual((s["label"], s["camera"], s["box"]), ("glass_break", "front_porch", [0, 0, 1, 1]))
        self.assertGreater(s["start"], T + 2)
        self.assertLess(s["start"], T + 3.5)
        self.assertEqual(s["id"], e["id"])
        self.assertGreaterEqual(e["end"], s["start"])
        self.assertAlmostEqual(s["score"], 0.9, places=3)

    def test_one_bark_is_not_enough(self):
        c = scl.Classes("front_porch", FakeModel(), {"dog_bark": scl.RULES["dog_bark"]})
        one = np.concatenate([noise(3, 0.0003), noise(0.2, 0.3, 1), noise(40, 0.0003, 2)])
        self.assertEqual(feed(c, one), [])

    def test_one_half_second_sound_is_one_hit(self):
        """A single 0.5 s dog sound spans ~1.5 s of window starts: under the first rule (first to last window 1 s apart)
        that alone was a bark event. It is one hit, so nothing."""
        c = scl.Classes("front_porch", FakeModel(), {"dog_bark": scl.RULES["dog_bark"]})
        x = np.concatenate([noise(3, 0.0003), noise(0.5, 0.3, 1), noise(40, 0.0003, 2)])
        self.assertEqual(feed(c, x), [])

    def test_a_long_dog_sound_counts(self):
        """Barking so fast the windows never drop below the threshold is one long hit: 1 s of it is enough."""
        c = scl.Classes("front_porch", FakeModel(), {"dog_bark": scl.RULES["dog_bark"]})
        x = np.concatenate([noise(3, 0.0003), noise(1.5, 0.3, 1), noise(40, 0.0003, 2)])
        self.assertEqual([e["type"] for e in feed(c, x)], ["start", "end"])

    def test_barks_close_together_start_one_event(self):
        rule = scl.RULES["dog_bark"]
        c = scl.Classes("front_porch", FakeModel(), {"dog_bark": rule})
        quiet = lambda s, seed: noise(s, 0.0003, seed)  # noqa: E731
        barks = [quiet(3, 0)] + [np.concatenate([noise(0.2, 0.3, i + 10), quiet(1.8, i + 20)]) for i in range(4)] + [quiet(rule.hold + 5, 9)]
        ev = feed(c, np.concatenate(barks))
        self.assertEqual([(e["type"], e["label"]) for e in ev], [("start", "dog_bark"), ("end", "dog_bark")])

    def test_quiet_glass_is_not_an_alert(self):
        """Glass under the -25 dBFS floor (the kitchen, heard from the porch camera) never counts."""
        c = scl.Classes("front_porch", FakeModel(), {"glass_break": scl.RULES["glass_break"]})
        self.assertEqual(feed(c, np.concatenate([noise(3, 0.0003), noise(0.3, 0.02, 1), noise(12, 0.0003, 2)])), [])

    def test_below_the_threshold_nothing(self):
        c = scl.Classes("front_porch", FakeModel(level=0.3), {"glass_break": scl.RULES["glass_break"]})
        self.assertEqual(feed(c, np.concatenate([noise(3, 0.0003), noise(0.3, 0.3, 1), noise(5, 0.0003, 2)])), [])

    def test_a_camera_threshold_overrides(self):
        r = scl.RULES["glass_break"]
        c = scl.Classes("front_porch", FakeModel(level=0.3), {"glass_break": scl.Rule(0.25, r.span, r.within, r.hold, r.min_dbfs)})
        ev = feed(c, np.concatenate([noise(3, 0.0003), noise(0.3, 0.3, 1), noise(5, 0.0003, 2)]))
        self.assertEqual([e["type"] for e in ev], ["start"])

    def test_quiet_windows_are_never_scored(self):
        """Below every rule's min_dbfs the model isn't even run: most of the porch's day costs no inference."""
        m = FakeModel()
        c = scl.Classes("front_porch", m, dict(scl.RULES))
        self.assertEqual(feed(c, noise(20, 0.0003)), [])  # about -70 dBFS
        self.assertEqual(m.windows, 0)
        self.assertGreater(c.windows, 30)

    def test_windows_follow_the_stream_clock(self):
        """0.24 s apart whatever the chunk size the decoder hands over."""
        for chunk in (1000, scl.SR // 2, 3 * scl.SR):
            c = scl.Classes("p", FakeModel(), dict(scl.RULES))
            feed(c, noise(10, 0.0003), chunk=chunk)
            self.assertEqual(c.windows, (10 * scl.SR - scl.WIN) // scl.HOP + 1)
            self.assertAlmostEqual(c.t0, T + c.windows * scl.HOP / scl.SR, places=6)

    def test_close_ends_what_is_open(self):
        c = scl.Classes("front_porch", FakeModel(), {"glass_break": scl.RULES["glass_break"]})
        ev = feed(c, np.concatenate([noise(3, 0.0003), noise(0.3, 0.3, 1), noise(1, 0.0003, 2)]))
        self.assertEqual([e["type"] for e in ev], ["start"])
        end = c.close()
        self.assertEqual([(e["type"], e["id"]) for e in end], [("end", ev[0]["id"])])
        self.assertEqual(c.close(), [])

    def test_two_events_get_different_ids(self):
        c = scl.Classes("front_porch", FakeModel(), {"glass_break": scl.RULES["glass_break"]})
        smash = lambda seed: np.concatenate([noise(3, 0.0003, seed), noise(0.3, 0.3, seed + 1)])  # noqa: E731
        ev = feed(c, np.concatenate([smash(0), noise(30, 0.0003, 5), smash(7), noise(30, 0.0003, 9)]))
        starts = [e for e in ev if e["type"] == "start"]
        self.assertEqual(len(starts), 2)
        self.assertNotEqual(starts[0]["id"], starts[1]["id"])

    def test_peak_is_kept_for_the_metrics(self):
        c = scl.Classes("front_porch", FakeModel(level=0.4), {"glass_break": scl.RULES["glass_break"]})
        feed(c, np.concatenate([noise(3, 0.0003), noise(0.3, 0.3, 1), noise(2, 0.0003, 2)]))
        self.assertAlmostEqual(c.peak["glass_break"], 0.4, places=3)


if __name__ == "__main__":
    unittest.main()
