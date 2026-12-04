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


def run(x, chunk=8000, co_pass_only=False):
    d = sc.Detector("front_porch")
    if co_pass_only:  # the stricter CO pass alone: what it adds on top of the main pass
        d.segs = [s for s in d.segs if s.strict]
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

    def test_co_t4_in_a_room(self):
        # PR 75 review: in a room (RT60 0.6 s, as much echo as direct sound) each 0.1 s beep's echo fills the 0.1 s gap to
        # only 5-12 dB under it, the four beeps were one 0.9 s tone, and CO was caught 0-40% of the time
        own = np.random.default_rng(17)
        dry = np.concatenate([quiet(1), pattern(0.1, 0.1, 4, 5.0, 4, freq=3300), quiet(40)])
        L = int(0.7 * sc.SR)
        ir = own.normal(0, 1, L) * 10 ** (-3 * np.arange(L) / sc.SR / 0.6)
        ir /= np.sqrt((ir ** 2).sum())
        wet = np.fft.irfft(np.fft.rfft(dry, len(dry) + L) * np.fft.rfft(ir, len(dry) + L))[: len(dry)]
        x = (0.5 * (dry + wet) / np.abs(dry + wet).max() + own.normal(0, 0.001, len(dry))).astype(np.float32)
        _, ev = run(x)
        self.assertEqual([(e["type"], e["label"]) for e in ev], [("start", "co_alarm"), ("end", "co_alarm")])

    def test_co_beeps_exactly_at_the_shortest_step(self):
        # 0.06 s beeps every 0.14 s (CO's shortest step): at wall-clock times the step came out 0.139999866 and every
        # group was refused
        x = np.concatenate([quiet(1), pattern(0.06, 0.08, 4, 5.0, 3, freq=3300), quiet(40)])
        _, ev = run(x + np.random.default_rng(14).normal(0, 0.01, len(x)).astype(np.float32))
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

    def test_a_quieter_alarm_through_barking(self):
        # Public review 5.2: a bark (loud, broadband) lifted the echo envelope, so for 1-2 s after it a -38 dBFS alarm
        # in the next room was more than 12 dB under it and its beeps didn't count: never confirmed while a dog barked.
        # A bark 0.15 s long starts 0.05 s after every gap between beeps that is at least 0.4 s long.
        own = np.random.default_rng(11)  # not the module's rng: the other tests' random beeps stay as they were
        for on, off, n, pause, cycles, freq in ((0.5, 0.5, 3, 1.5, 4, 3150.0), (0.1, 0.1, 4, 5.0, 3, 3300.0)):
            x = np.concatenate([quiet(1), pattern(on, off, n, pause, cycles, freq=freq, amp=10 ** (-38 / 20)), quiet(30)])
            x = x + own.normal(0, 0.0005, len(x)).astype(np.float32)
            clean = x.copy()
            t = 1.0
            for _ in range(cycles):
                for i in range(n):
                    t += on
                    gap = off if i < n - 1 else pause
                    if gap >= 0.4:
                        s = int((t + 0.05) * sc.SR)
                        x[s:s + int(0.15 * sc.SR)] += own.normal(0, 0.5, int(0.15 * sc.SR)).astype(np.float32)
                    t += gap
            self.assertEqual([e["type"] for e in run(clean)[1]], ["start", "end"])
            self.assertEqual([e["type"] for e in run(x)[1]], ["start", "end"])

    def test_a_slam_over_the_middle_of_each_beep(self):
        # A loud non-tone sound in the middle of a beep split it in two short ones, and neither counted. The tone is
        # still there under it: up to 0.3 s drowned is one beep.
        own = np.random.default_rng(13)
        for on, off, n, pause, cycles, freq, slam in ((0.5, 0.5, 3, 1.5, 4, 3150.0, 0.1), (0.1, 0.1, 4, 5.0, 3, 3300.0, 0.03)):
            x = np.concatenate([quiet(1), pattern(on, off, n, pause, cycles, freq=freq, amp=10 ** (-30 / 20)), quiet(30)])
            x = x + own.normal(0, 0.0005, len(x)).astype(np.float32)
            t = 1.0
            for _ in range(cycles):
                for i in range(n):
                    s = int((t + on / 2 - slam / 2) * sc.SR)
                    x[s:s + int(slam * sc.SR)] += own.normal(0, 0.5, int(slam * sc.SR)).astype(np.float32)
                    t += on + (off if i < n - 1 else pause)
            self.assertEqual([e["type"] for e in run(x)[1]], ["start", "end"])

    # PR 75 review: the app pushes "sounding again" only when an alarm rejoins its moment after real quiet.
    def test_an_alarm_that_stops_and_starts_again_says_how_long_it_was_quiet(self):
        own = np.random.default_rng(15)
        burst = pattern(0.5, 0.5, 3, 1.5, 4)
        x = np.concatenate([quiet(1), burst, quiet(22), burst, quiet(30)])
        ev = [e for e in run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1] if e["type"] == "start"]
        self.assertEqual(len(ev), 2)
        self.assertLess(ev[0]["quiet"], 2)  # the audio had only just started
        self.assertGreaterEqual(ev[1]["quiet"], 20)  # 22 s of silence, less the 1.5 s pause after the last beep

    def test_a_flap_while_its_beeps_go_on_is_not_quiet(self):
        # 28 s of groups with their middle beep lost (a bark over each): no group, so the alarm ends; the beeps went on
        own = np.random.default_rng(16)
        two = np.concatenate([tone(0.5), quiet(1.5), tone(0.5), quiet(1.5)])
        x = np.concatenate([quiet(1), pattern(0.5, 0.5, 3, 1.5, 4), np.tile(two, 7), pattern(0.5, 0.5, 3, 1.5, 4), quiet(30)])
        ev = [e for e in run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1] if e["type"] == "start"]
        self.assertEqual(len(ev), 2)
        self.assertLess(ev[1]["quiet"], 5)

    def test_the_co_pass_never_adds_a_kitchen_timer(self):
        # PR 75 review replay: a timer beeping groups every 3.6 s, every other one with a beep lost (or not heard), put
        # its whole groups 7.2 s apart, at CO's cycle. The main pass pairs them as main always has (it must never miss
        # what main catches); the CO pass, which only adds alarms, doesn't.
        own = np.random.default_rng(18)
        four, three = pattern(0.1, 0.1, 4, 2.9, 1, freq=2900), pattern(0.1, 0.1, 3, 3.1, 1, freq=2900)
        x = np.concatenate([quiet(1)] + [four, three] * 6 + [quiet(30)])
        self.assertEqual(run(x + own.normal(0, 0.005, len(x)).astype(np.float32), co_pass_only=True)[1], [])

    def test_the_co_pass_never_adds_a_timer_of_whole_groups_every_3_6_s(self):
        # PR 75 secondary review replay: a timer's CO-shaped groups every 3.6 s, all recognised, pair across the one
        # between at CO's cycle. Two same-pitch CO alarms half a cycle apart look the same: the main pass pairs those as
        # main does; the CO pass refuses a recognised group between at the pair's own pitch and level (a twin).
        own = np.random.default_rng(22)
        x = np.concatenate([quiet(1), pattern(0.1, 0.1, 4, 2.9, 8, freq=2600), quiet(30)])
        self.assertEqual(run(x + own.normal(0, 0.005, len(x)).astype(np.float32), co_pass_only=True)[1], [])

    def test_the_co_pass_pairs_across_a_second_alarm_at_another_level_or_pitch(self):
        # ... while a second CO alarm's groups (another level or pitch) never stop it pairing the first one's
        own = np.random.default_rng(23)
        a = np.concatenate([quiet(1), pattern(0.1, 0.1, 4, 5.0, 6, freq=3300, amp=10 ** (-15 / 20)), quiet(40)])
        for down, dpitch in ((10, 0), (0, 150)):
            b = np.concatenate([quiet(1 + 2.85), pattern(0.1, 0.1, 4, 5.0, 6, freq=3300 + dpitch, amp=10 ** (-(15 + down) / 20))])
            x = a.copy(); x[:len(b)] += b[:len(x)]
            ev = run(x + own.normal(0, 0.002, len(x)).astype(np.float32), co_pass_only=True)[1]
            self.assertIn("co_alarm", {e["label"] for e in ev}, (down, dpitch))

    def test_the_co_pass_pairs_only_groups_close_in_pitch_and_level(self):
        # third review: one alarm repeats its pitch and level closely; game bleeps, hinges and toys drift between groups
        own = np.random.default_rng(25)
        for f2, amp2 in ((2990, 0.2), (2900, 0.06)):  # 90 Hz apart; 10 dB apart
            x = np.concatenate([quiet(1), pattern(0.1, 0.1, 4, 5.0, 1, freq=2900, amp=0.2), pattern(0.1, 0.1, 4, 5.0, 1, freq=f2, amp=amp2), quiet(30)])
            self.assertEqual(run(x + own.normal(0, 0.003, len(x)).astype(np.float32), co_pass_only=True)[1], [], (f2, amp2))
        x = np.concatenate([quiet(1), pattern(0.1, 0.1, 4, 5.0, 1, freq=2900, amp=0.2), pattern(0.1, 0.1, 4, 5.0, 1, freq=2940, amp=0.12), quiet(30)])
        ev = run(x + own.normal(0, 0.003, len(x)).astype(np.float32), co_pass_only=True)[1]
        self.assertIn("co_alarm", {e["label"] for e in ev})  # 40 Hz and 4.4 dB apart: the same alarm

    def test_the_co_pass_never_pairs_groups_at_two_pitches(self):
        # notes of music fall into CO's rhythm now and then; the two groups of a real alarm are at its one pitch
        own = np.random.default_rng(19)
        x = np.concatenate([quiet(1), pattern(0.1, 0.1, 4, 5.5, 1, freq=2900), pattern(0.1, 0.1, 4, 5.5, 1, freq=3500), quiet(30)])
        self.assertEqual(run(x + own.normal(0, 0.005, len(x)).astype(np.float32), co_pass_only=True)[1], [])

    # PR 75 secondary review: the CO pass's "nothing between the groups" rule ran on every pair, so a second CO alarm out
    # of phase (its beeps in the first one's pause) or a beep at the alarm's pitch in each pause stopped any CO alarm
    # being confirmed: main caught 100%, the PR 0%.
    def test_two_co_alarms_out_of_phase(self):
        own = np.random.default_rng(21)
        a = np.concatenate([quiet(1), pattern(0.1, 0.1, 4, 5.0, 6, freq=3300, amp=10 ** (-15 / 20)), quiet(40)])
        for offset in np.arange(0.9, 4.3, 0.3):
            # main misses one 30 dB quieter at 3.6 s+ too: its beeps break the first one's quiet before a group
            for down in (0, 10, 20, 30) if offset < 3.5 else (0, 10, 20):
                for dpitch in (0, 60, 150):
                    b = np.concatenate([quiet(1 + offset), pattern(0.1, 0.1, 4, 5.0, 6, freq=3300 + dpitch, amp=10 ** (-(15 + down) / 20))])
                    x = a.copy(); x[:len(b)] += b[:len(x)]
                    ev = run(x + own.normal(0, 0.002, len(x)).astype(np.float32))[1]
                    self.assertIn("co_alarm", {e["label"] for e in ev}, (round(offset, 1), down, dpitch))

    def test_a_slam_before_the_first_group_never_delays_the_alarm(self):
        # Fresh-seed replay (PR 75 secondary review): a door slam in the next room left a 0.13 s tone at the alarm's pitch
        # range 0.7 s before its first group. Main's envelope, lifted by the slam, never heard it; the tone-only envelope
        # did, and it broke the group's quiet before, so the alarm was confirmed cycles later than main's. A pass that
        # segments exactly as main did (any loud sound lifts its envelope, no bridging) keeps main's every catch.
        own = np.random.default_rng(24)
        slam = (own.normal(0, 0.5, int(0.2 * sc.SR)) * np.hanning(int(0.2 * sc.SR))).astype(np.float32)
        x = np.concatenate([quiet(0.1), slam, quiet(0.02), tone(0.13, freq=3480, amp=0.02), quiet(0.62),
                            pattern(0.5, 0.5, 3, 1.5, 2, freq=3330, amp=0.03), quiet(30)])
        ev = run(x + own.normal(0, 0.0005, len(x)).astype(np.float32))[1]
        starts = [e for e in ev if e["type"] == "start" and e["label"] == "smoke_alarm"]
        self.assertEqual(len(starts), 1, ev)
        self.assertLess(starts[0]["start"] - T, 1.5)

    def test_a_beep_at_its_pitch_in_every_pause(self):
        own = np.random.default_rng(22)
        # CO only: a beep in a smoke alarm's 1.5 s pause breaks its 0.9 s quiet before a group, on main too
        for kind, (on, off, n, pause) in (("co_alarm", (0.1, 0.1, 4, 5.0)),):
            for length, down in ((0.15, 0), (0.15, 20), (0.25, 20), (0.5, 0)):
                x = np.concatenate([quiet(1), pattern(on, off, n, pause, 6, freq=3300, amp=0.18), quiet(30)])
                cycle = n * on + (n - 1) * off + pause
                for c in range(6):
                    s = int((1 + c * cycle + n * on + (n - 1) * off + pause / 2 - length / 2) * sc.SR)
                    x[s:s + int(length * sc.SR)] += tone(length, freq=3300, amp=0.18 * 10 ** (-down / 20))
                ev = run(x + own.normal(0, 0.002, len(x)).astype(np.float32))[1]
                self.assertIn(kind, {e["label"] for e in ev}, (kind, length, down))

    def test_a_held_note_between_the_groups_does_not_hide_an_alarm(self):
        # music at the alarm's pitch between its groups is not one of its beeps
        own = np.random.default_rng(20)
        x = np.concatenate([quiet(1), pattern(0.1, 0.1, 4, 5.0, 4, freq=3300), quiet(30)])
        for c in range(4):
            s = int((1 + c * 5.6 + 2.0) * sc.SR)
            x[s:s + int(1.5 * sc.SR)] += tone(1.5, freq=3200, amp=0.1)
        _, ev = run(x + own.normal(0, 0.005, len(x)).astype(np.float32))
        self.assertEqual([(e["type"], e["label"]) for e in ev], [("start", "co_alarm"), ("end", "co_alarm")])

    def test_barking_alone_is_not_an_alarm(self):
        own = np.random.default_rng(12)
        x = own.normal(0, 0.001, 120 * sc.SR).astype(np.float32)
        t = 0.3
        while t < 119:
            s, n = int(t * sc.SR), int(own.uniform(0.1, 0.4) * sc.SR)
            x[s:s + n] += own.normal(0, 0.5, n).astype(np.float32)
            t += own.uniform(0.5, 1.5)
        self.assertEqual(run(x)[1], [])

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
