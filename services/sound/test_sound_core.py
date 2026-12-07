"""Unit tests for the alarm detector (run: python3 -m unittest test_sound_core.py). Synthetic alarms over noise."""
import unittest

import numpy as np

import sound_core as sc

T = 1792090000.0
SLOW_LEAD = 140.0  # quiet before a slowed-only alarm: two slowed slots the detector heard empty (long_slowed)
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


def run(x, chunk=8000, co_pass_only=False, heard=False):
    """(detector, its events); "heard" records (an open alarm still heard, for the app's reminder) only with `heard`."""
    d = sc.Detector("front_porch")
    if co_pass_only:  # the stricter CO pass alone: what it adds on top of the main pass
        d.segs = [s for s in d.segs if s.strict]
    events = []
    for i in range(0, len(x), chunk):
        events += d.feed(x[i:i + chunk], T + i / sc.SR)
    return d, [e for e in events if heard or e["type"] != "heard"]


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

    # PY-10: after 4 minutes a CO alarm may sound its T4 group once a minute (UL 2034 5.3; Kidde, First Alert)
    def slowed(self, fast, slow, seed, gap=60.0, f=3300):
        own = np.random.default_rng(seed)
        group = pattern(0.1, 0.1, 4, 0.0, 1, freq=f)[: int(0.7 * sc.SR)]
        parts = [quiet(1)] + ([pattern(0.1, 0.1, 4, 5.0, fast, freq=f)] if fast else [])
        for _ in range(slow):
            parts += [group, quiet(gap)]
        x = np.concatenate(parts + [quiet(90)])
        return run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1]

    def test_a_co_alarm_heard_only_once_slowed_is_confirmed_at_its_second_group(self):
        ev = self.slowed(0, 3, 30)
        self.assertEqual([(e["type"], e["label"]) for e in ev], [("start", "co_alarm"), ("end", "co_alarm")])
        self.assertAlmostEqual(ev[0]["start"], T + 1, delta=0.1)
        self.assertAlmostEqual(ev[1]["end"], T + 1 + 2 * 60.7 + 0.7, delta=0.3)  # held through each minute, to its last group

    def test_a_co_alarm_that_slows_down_stays_one_alarm_without_a_sounding_again(self):
        ev = self.slowed(4, 4, 31)
        starts = [e for e in ev if e["type"] == "start"]
        self.assertTrue(all(e["label"] == "co_alarm" for e in ev))
        # the fast alarm holds 25 s, so it ends once before the first slowed group; that group rejoins it (it starts
        # at the last fast group) with only the 5 s pause before it as quiet: the app joins the moment and pushes nothing
        self.assertEqual([e["type"] for e in ev], ["start", "end", "start", "end"])
        self.assertLess(starts[1]["quiet"], 10)  # alarms.ts AGAIN_QUIET
        self.assertLessEqual(starts[1]["start"], ev[1]["end"])
        self.assertAlmostEqual(ev[3]["end"], T + 1 + 4 * 5.7 + 3 * 60.7 + 0.7, delta=0.3)

    def test_a_slowed_group_the_detector_missed_is_not_quiet(self):
        # the first slowed group has a beep lost (not a group): the fast alarm ends, the next two slowed groups confirm
        # it again, and the minute before them is the alarm's own slowed pause, not quiet ("sounding again" every time)
        own = np.random.default_rng(35)
        group = pattern(0.1, 0.1, 4, 0.0, 1, freq=3300)[: int(0.7 * sc.SR)]
        three = pattern(0.1, 0.1, 3, 0.0, 1, freq=3300)[: int(0.5 * sc.SR)]
        x = np.concatenate([quiet(1), pattern(0.1, 0.1, 4, 5.0, 3, freq=3300), three, quiet(60.2), group, quiet(60), group, quiet(150)])
        ev = run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1]
        self.assertEqual([e["type"] for e in ev], ["start", "end", "start", "end"])
        self.assertLess(ev[2]["quiet"], 10)

    def test_slowed_groups_minutes_apart_at_two_pitches_or_levels_are_not_an_alarm(self):
        own = np.random.default_rng(32)
        group = lambda f, a: pattern(0.1, 0.1, 4, 0.0, 1, freq=f, amp=a)[: int(0.7 * sc.SR)]
        for a, b in (((3300, 0.2), (3500, 0.2)), ((3300, 0.2), (3300, 0.05))):
            x = np.concatenate([quiet(1), group(*a), quiet(60), group(*b), quiet(60), group(*a), quiet(80)])
            self.assertEqual(run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1], [])

    def test_five_end_of_life_chirps_a_minute_are_not_a_slowed_alarm(self):
        # First Alert: "5 chirps every minute" at end of life; the first four look like a T4 group
        ev = self.slowed(0, 0, 33)
        self.assertEqual(ev, [])
        own = np.random.default_rng(33)
        five = pattern(0.1, 0.1, 5, 0.0, 1, freq=3300)[: int(0.9 * sc.SR)]
        x = np.concatenate([quiet(1)] + [np.concatenate([five, quiet(59)]) for _ in range(4)] + [quiet(10)])
        self.assertEqual(run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1], [])

    # PR 86 review: end-of-life chirps ("5 chirps every minute", First Alert) with a chirp lost, and what a slowed hold hid
    @staticmethod
    def eol(minutes, lost=(), f=3300, amp=0.2):
        """`minutes` of five 0.1 s chirps 0.1 s apart once a minute; `lost` = (minute, chirp) pairs not heard."""
        x = quiet(1)
        for m in range(minutes):
            chirps = [quiet(0.1) if (m, i) in lost else tone(0.1, freq=f, amp=amp) for i in range(5)]
            minute = np.concatenate([np.concatenate([c, quiet(0.1)]) for c in chirps])
            x = np.concatenate([x, minute, quiet(60 - len(minute) / sc.SR)])
        return x

    def test_end_of_life_chirps_with_a_chirp_lost_are_not_an_alarm(self):
        own = np.random.default_rng(36)
        # ... and music masking a chirp in three minutes running (the replay's chirp table): the middle one of the first
        # leaves four heard over five slots
        for lost in (((4, 0),), ((4, 4),), ((4, 4), (5, 4)), ((0, 0),), ((0, 4),), ((3, 1), (4, 4), (5, 4))):
            x = self.eol(9, lost)
            self.assertEqual(run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1], [], lost)

    def test_end_of_life_chirps_losing_an_end_chirp_minutes_running_are_not_an_alarm(self):
        # PR 86 secondary review: an end chirp lost three minutes running made two clean four-beep groups a minute apart
        # with no run of five left in the 3 minutes kept (0.6 false alarms a day at 5% chirp loss); a lone burst of five
        # within FIVE_MEMORY_S refuses the pair, so it takes ten minutes running
        own = np.random.default_rng(40)
        for ends in ((0,) * 8, (4,) * 8, (0, 4, 0, 4, 4, 0, 0, 4)):
            x = self.eol(12, tuple((3 + i, c) for i, c in enumerate(ends)))
            self.assertEqual(run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1], [], ends)

    def test_end_of_life_chirps_heard_only_in_part_are_not_an_alarm(self):
        # out-of-sample replay: in a room where the detector itself misses chirps, no whole burst of five is heard for
        # minutes, then two four-beep minutes in a row made a pair; bursts on their own one and two periods before it
        # say something has been beeping once a minute (Detector._chirping)
        own = np.random.default_rng(43)
        lost = {(m, c) for m, cs in enumerate([(0, 2), (1, 3, 4), (0, 4), (2,), (1, 2), (0, 3), (3, 4), (1,), (0, 2)])
                for c in cs} | {(9, 4), (10, 0)}
        x = self.eol(12, lost)
        self.assertEqual(run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1], [])

    def long_slowed(self, n=20, beeps=None, amps=None, fast=0, extra=(), seed=44, lead=None):
        """`fast` fast cycles, then `n` slowed groups 60.7 s apart at 3300 Hz: group i has `beeps[i]` of its four
        (default 4) at amplitude `amps[i]` (default 0.2); `extra` = (seconds, amplitude) beeps added anywhere. With no
        fast phase the first group comes SLOW_LEAD in: the detector has heard two empty slowed slots before it (an alarm
        heard only once slowed from a detector's start is never trusted on its earlier bursts: _chirping).
        Returns (events, end of the last group)."""
        own = np.random.default_rng(seed)
        lead = lead or (1.0 + fast * 5.7 + 5.0 if fast else SLOW_LEAD)
        x = np.concatenate([quiet(1)] + ([pattern(0.1, 0.1, 4, 5.0, fast, freq=3300)] if fast else [])
                           + [quiet(lead - 1.0 - fast * 5.7 + n * 60.7 + 160)])
        for i in range(n):
            for b in range(4):
                if b < (beeps or {}).get(i, 4):
                    at = int((lead + i * 60.7 + b * 0.2) * sc.SR)
                    x[at:at + int(0.1 * sc.SR)] += tone(0.1, freq=3300, amp=(amps or {}).get(i, 0.2))
        for at, amp in extra:
            x[int(at * sc.SR):int(at * sc.SR) + int(0.1 * sc.SR)] += tone(0.1, freq=3300, amp=amp)
        return run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1], T + lead + (n - 1) * 60.7 + 0.7

    def test_a_long_slowed_alarm_with_damaged_groups_is_caught_and_held(self):
        # the PR 86 round-2 review's probes, 20 groups: once two of a real alarm's groups went by unpaired, the cadence
        # check (_chirping) refused every later pair, so it was never caught or never came back while it sounded
        lead = SLOW_LEAD
        cases = {
            "2nd group heard as 3 beeps": dict(beeps={1: 3}),
            "1st and 3rd groups as 3 beeps": dict(beeps={0: 3, 2: 3}),
            "a blip between groups 1-2 and 2-3": dict(extra=((lead + 30, 0.2), (lead + 91, 0.2))),
            "an echo piece after the 2nd group": dict(extra=((lead + 60.7 + 0.8, 0.08),)),
            "9 dB quieter from group 4 (a door closed)": dict(amps={i: 0.2 * 10 ** (-9 / 20) for i in range(3, 20)}),
            "groups 6 and 7 as 3 beeps mid-alarm": dict(beeps={5: 3, 6: 3}),
            "a fast phase, then slowed groups 1 and 2 as 3 beeps": dict(fast=8, beeps={0: 3, 1: 3}),
        }
        for name, kw in cases.items():
            ev, last = self.long_slowed(**kw)
            starts = [e for e in ev if e["type"] == "start"]
            self.assertTrue(starts, name)
            # sounding at its last group: the last start is open then and ends with it
            self.assertEqual(ev[-1]["type"], "end", name)
            self.assertAlmostEqual(ev[-1]["end"], last, delta=0.5, msg=name)
            self.assertLess(starts[-1]["start"], last - 60, name)

    def test_a_chirper_that_mostly_loses_its_fifth_chirp(self):
        # the PR 86 round-3 review: "5 chirps every minute" with the fifth chirp lost most minutes is four-beep bursts a
        # minute apart; 223e4f6 trusted their share of whole groups once no five had been heard for 10 minutes (4.3 CO
        # alarms a day at 80%). Fives only at bursts 0 and 12, 30 bursts.
        fives = (0, 12)
        def fifth(lead):
            return tuple((lead + i * 60.7 + 0.8, 0.2) for i in fives)
        # heard from its middle (a detector start): never an alarm
        ev, _ = self.long_slowed(n=30, extra=fifth(1.0), lead=1.0)
        self.assertEqual([e for e in ev if e["type"] == "start"], [])
        # heard from its first burst: its first two bursts pair like an alarm heard only once slowed (as on 4ea7aaa), and
        # it stays that one alarm, never starting again
        ev, _ = self.long_slowed(n=30, extra=fifth(SLOW_LEAD))
        self.assertLessEqual(len([e for e in ev if e["type"] == "start"]), 1)

    def test_a_stopped_slowed_alarm_is_never_held_by_a_chirp(self):
        # the PR 86 round-4 review: a low-battery chirp near the alarm's pitch and level every 40-60 s held a slowed
        # alarm that had stopped open for good (no end in 23 minutes): a stuck happening-now moment and a possible false
        # "still sounding". Bursts heard in part hold it only on its cadence, two to four beeps, and never past
        # PART_HOLD_S after its last whole group.
        own = np.random.default_rng(45)
        stop = SLOW_LEAD + 5 * 60.7 + 0.7
        def chirps(every, beeps):
            x = np.concatenate([quiet(1), quiet(stop - 1 + 25 * 60)])
            for i in range(6):
                for b in range(4):
                    at = int((SLOW_LEAD + i * 60.7 + b * 0.2) * sc.SR)
                    x[at:at + int(0.1 * sc.SR)] += tone(0.1, freq=3300, amp=0.2)
            t = stop + 30
            while t < stop + 23 * 60:
                for b in range(beeps):
                    at = int((t + b * 0.2) * sc.SR)
                    x[at:at + int(0.1 * sc.SR)] += tone(0.1, freq=3250, amp=0.18)
                t += every
            return run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1]
        # one chirp every 40, 50 or 60 s; two beeps a burst right on the alarm's own cadence
        for every, beeps in ((40, 1), (50, 1), (60, 1), (60.7, 2)):
            ev = chirps(every, beeps)
            self.assertEqual([e["type"] for e in ev if e["type"] in ("start", "end")], ["start", "end"], (every, beeps))
            end = [e for e in ev if e["type"] == "end"][0]["end"]
            self.assertLessEqual(end, T + stop + sc.PART_HOLD_S + 1, (every, beeps))
            self.assertFalse([e for e in ev if e["type"] == "heard" and e["heard"] > T + stop + sc.PART_HOLD_S + 1])

    def test_an_open_alarm_says_when_it_was_last_heard(self):
        # "heard" records (alarms.ts: "still sounding" only after a group newer than the first push); start and end
        # carry it too
        ev = run(np.concatenate([quiet(1)] + [np.concatenate([pattern(0.1, 0.1, 4, 0.0, 1, freq=3300)[: int(0.7 * sc.SR)],
                                                              quiet(60)]) for _ in range(3)] + [quiet(160)]), heard=True)[1]
        self.assertEqual([e["type"] for e in ev], ["start", "heard", "end"])
        self.assertAlmostEqual(ev[0]["heard"], T + 61.7 + 0.7, delta=0.3)
        self.assertAlmostEqual(ev[1]["heard"], T + 1 + 2 * 60.7 + 0.7, delta=0.3)
        self.assertEqual(ev[2]["heard"], ev[2]["end"])

    def test_a_fast_alarm_under_an_open_slowed_one_starts_again(self):
        # PR 86 secondary review: the same unit alarming fast again inside the 144 s hold refreshed the slowed alarm
        # silently (main gives it a start, and the app a "sounding again")
        own = np.random.default_rng(41)
        group = pattern(0.1, 0.1, 4, 0.0, 1, freq=3300)[: int(0.7 * sc.SR)]
        x = np.concatenate([quiet(1)] + [np.concatenate([group, quiet(60)]) for _ in range(3)] + [quiet(15)]
                           + [pattern(0.1, 0.1, 4, 5.0, 10, freq=3300), quiet(60)])
        ev = run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1]
        self.assertEqual([e["type"] for e in ev], ["start", "end", "start", "end"])
        self.assertGreaterEqual(ev[2]["quiet"], 10)  # alarms.ts AGAIN_QUIET: people hear it again

    def test_two_slowed_alarms_are_one_track(self):
        # PR 86 secondary review: each one's pair ended the other and started its own every 20-40 s
        own = np.random.default_rng(42)
        x = quiet(400)
        for f, at in ((3000, 1.0), (3400, 21.0)):
            g = pattern(0.1, 0.1, 4, 0.0, 1, freq=f)[: int(0.7 * sc.SR)]
            for k in range(6):
                i = int((at + k * 60.7) * sc.SR)
                x[i:i + len(g)] += g
        ev = run(np.concatenate([x, quiet(160)]) + own.normal(0, 0.01, len(x) + 160 * sc.SR).astype(np.float32))[1]
        self.assertEqual([e["type"] for e in ev], ["start", "end"])

    def test_a_real_co_alarm_during_chirps_with_a_chirp_lost_is_confirmed_at_once(self):
        # the review's probe: 11 min of chirps with one lost, a real CO alarm at another pitch from 400 s
        own = np.random.default_rng(37)
        x = self.eol(11, ((1, 4),))
        real = pattern(0.1, 0.1, 4, 5.0, 30, freq=3000, amp=0.5)
        x[int(400 * sc.SR):int(400 * sc.SR) + len(real)] += real
        ev = [e for e in run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1] if e["type"] == "start"]
        self.assertEqual([(e["label"], abs(e["freq"] - 3000) < 100) for e in ev], [("co_alarm", True)])
        self.assertAlmostEqual(ev[0]["start"], T + 400, delta=0.2)

    def test_an_open_slowed_alarm_never_hides_another_at_another_pitch(self):
        own = np.random.default_rng(38)
        group = pattern(0.1, 0.1, 4, 0.0, 1, freq=3300)[: int(0.7 * sc.SR)]
        x = np.concatenate([quiet(1)] + [np.concatenate([group, quiet(60)]) for _ in range(5)] + [quiet(30)])
        real = pattern(0.1, 0.1, 4, 5.0, 20, freq=3000, amp=0.5)
        x[int(130 * sc.SR):int(130 * sc.SR) + len(real)] += real
        ev = run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1]
        starts = [e for e in ev if e["type"] == "start"]
        # confirmed at its second group, as main does (main's pass pairs it with the slowed group 7.6 s before it)
        mine = [e for e in starts if abs(e["freq"] - 3000) < 100]
        self.assertTrue(mine, ev)
        self.assertLessEqual(mine[0]["start"], T + 130.2)

    def test_a_whole_slowed_group_missed_keeps_one_alarm(self):
        own = np.random.default_rng(39)
        group = pattern(0.1, 0.1, 4, 0.0, 1, freq=3300)[: int(0.7 * sc.SR)]
        gap = quiet(60.0)
        x = np.concatenate([quiet(1), group, gap, group, gap, quiet(0.7), gap, group, gap, group, quiet(160)])
        ev = run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1]
        self.assertEqual([e["type"] for e in ev], ["start", "end"])

    def test_a_timer_between_two_slowed_groups_stops_the_pair(self):
        own = np.random.default_rng(34)
        group = pattern(0.1, 0.1, 4, 0.0, 1, freq=3300)[: int(0.7 * sc.SR)]
        timer = np.tile(np.concatenate([tone(0.1, freq=3310), quiet(0.9)]), 10)
        x = np.concatenate([quiet(1), group, quiet(25), timer, quiet(25), group, quiet(80)])
        self.assertEqual(run(x + own.normal(0, 0.01, len(x)).astype(np.float32))[1], [])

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
