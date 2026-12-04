"""Unit tests for the camera moved / covered check (run: python3 -m unittest test_aim_core.py). Synthetic scenes."""
import unittest

import cv2
import numpy as np

import aim_core as ac

T = 1792090000.0
rng = np.random.default_rng(3)


def scene(w=1280, h=720, seed=3):
    """A textured 'street': random rectangles and circles (plenty of corners for ORB), with a clock in a corner."""
    r = np.random.default_rng(seed)
    img = np.full((h * 2, w * 2, 3), 90, np.uint8)  # bigger than the frame so shifts reveal more scene
    for _ in range(500):
        x, y = int(r.integers(0, w * 2)), int(r.integers(0, h * 2))
        c = tuple(int(v) for v in r.integers(0, 255, 3))
        if r.random() < 0.5:
            cv2.rectangle(img, (x, y), (x + int(r.integers(10, 80)), y + int(r.integers(10, 80))), c, -1)
        else:
            cv2.circle(img, (x, y), int(r.integers(5, 40)), c, -1)
    return img


BIG = scene()


def view(dx=0.0, dy=0.0, bright=1.0, clock=True):
    """The camera's picture of BIG, aimed dx/dy (fractions of the frame) away; the clock overlay never moves."""
    h, w = 720, 1280
    x0, y0 = int(w / 2 - dx * w), int(h / 2 - dy * h)
    img = np.clip(BIG[y0:y0 + h, x0:x0 + w].astype(np.float32) * bright, 0, 255).astype(np.uint8)
    if clock:
        cv2.putText(img, "2026-10-18 21:44:31", (900, 40), cv2.FONT_HERSHEY_SIMPLEX, 1.0, (255, 255, 255), 2)
    return img


def noisy(img):
    return np.clip(img.astype(np.int16) + rng.normal(0, 4, img.shape), 0, 255).astype(np.uint8)


def blurred(dx=0.0, dy=0.0):
    """The same view through a soft lens: blurred before the sensor's noise (sigma 1.2 px at the check's 640 px)."""
    return noisy(cv2.GaussianBlur(view(dx, dy), (0, 0), 2.4))


class AimTest(unittest.TestCase):
    def test_first_frame_is_the_baseline_and_small_jitter_stays_ok(self):
        a = ac.Aim("p")
        self.assertEqual(a.check(noisy(view()), T), "ok")
        for i in range(5):
            self.assertEqual(a.check(noisy(view(dx=0.004 * i)), T + 300 * (i + 1)), "ok")

    def test_a_tilt_is_moved_after_two_agreeing_checks_with_the_shift(self):
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        self.assertEqual(a.check(noisy(view(dy=-0.19)), T + 300), "ok")  # one check isn't enough
        self.assertEqual(a.check(noisy(view(dy=-0.19)), T + 600), "moved")
        self.assertAlmostEqual(a.shift["dy"], -0.19, delta=0.01)
        self.assertAlmostEqual(a.shift["affine"][1][2], -0.19, delta=0.01)
        self.assertEqual(a.since, T + 600)
        self.assertEqual(a.check(noisy(view()), T + 900), "ok")  # put back

    def test_one_odd_check_is_forgotten(self):
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        a.check(noisy(view(dy=-0.19)), T + 300)
        a.check(noisy(view()), T + 600)
        self.assertEqual(a.check(noisy(view(dx=0.1)), T + 900), "ok")

    def test_lights_off_is_dark_not_covered_and_the_check_resumes_with_light(self):
        a = ac.Aim("kitchen")
        a.check(noisy(view()), T)
        black = np.clip(rng.normal(1, 2, (720, 1280, 3)), 0, 255).astype(np.uint8)  # a wall panel at night
        for i in range(1, 6):
            self.assertEqual(a.check(black, T + 300 * i), "dark")
        self.assertEqual(a.check(noisy(view()), T + 2000), "ok")
        a.check(noisy(view(dy=-0.19)), T + 2300)
        self.assertEqual(a.check(noisy(view(dy=-0.19)), T + 2600), "moved")
        self.assertEqual(a.check(black, T + 2900), "moved")  # darkness doesn't hide a move

    def test_an_infrared_night_is_not_dark(self):
        self.assertFalse(ac.dark(ac.prepare(np.full((720, 1280, 3), 57, np.uint8))))

    def test_covered_after_three_checks(self):
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        dark = np.full((720, 1280, 3), 45, np.uint8)  # lit but featureless (a wall, a bag): not lights-off
        self.assertEqual(a.check(dark, T + 300), "ok")
        self.assertEqual(a.check(dark, T + 600), "ok")
        self.assertEqual(a.check(dark, T + 900), "covered")
        self.assertEqual(a.check(noisy(view()), T + 1200), "ok")

    def test_a_new_look_is_learned_by_chaining_and_ignore_areas_are_left_out(self):
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        other = scene(seed=9)[:720, :1280]  # stands in for a lighting look the first frame can't match
        a.last_ok = (T + 250, ac.Features.of(ac.prepare(other)))
        self.assertEqual(a.check(noisy(other), T + 300), "ok")
        self.assertEqual(len(a.refs), 2)
        m = ac.mask_for((360, 640), [[(0.5, 0.0), (1.0, 0.0), (1.0, 0.5), (0.5, 0.5)]])
        self.assertEqual((m[10, 600], m[300, 10]), (0, 255))

    def test_a_move_no_reference_matches_is_lost_after_a_day(self):
        """PY-11: a camera knocked so far that nothing matches stayed "ok" forever (no alert, zones silently wrong)."""
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        elsewhere = noisy(scene(seed=11)[:720, :1280])  # the neighbour's yard
        for i in range(1, 6):  # a night on infrared that doesn't chain yet: no alarm on the first day
            self.assertEqual(a.check(elsewhere, T + 300 * i), "ok")
        day = T + ac.LOST_SECONDS
        self.assertEqual(a.check(elsewhere, day), "lost")
        black = np.clip(rng.normal(1, 2, (720, 1280, 3)), 0, 255).astype(np.uint8)
        self.assertEqual(a.check(black, day + 300), "lost")  # darkness doesn't hide it
        self.assertEqual(a.check(noisy(view()), day + 600), "ok")  # put back

    def test_lost_needs_checks_in_a_row(self):
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        elsewhere = noisy(scene(seed=11)[:720, :1280])
        a.last_match = T - ac.LOST_SECONDS  # last matched over a day ago (the camera was dark meanwhile)
        self.assertEqual(a.check(elsewhere, T + 300), "ok")
        self.assertEqual(a.check(elsewhere, T + 600), "ok")
        self.assertEqual(a.check(elsewhere, T + 900), "lost")

    def test_a_check_that_matches_nothing_breaks_the_two_moved_checks(self):
        """PY-17: a pending move survived checks that matched nothing, so two poor matches hours apart made a move."""
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        self.assertEqual(a.check(noisy(view(dy=-0.19)), T + 300), "ok")
        a.check(noisy(scene(seed=11)[:720, :1280]), T + 600)
        self.assertEqual(a.check(noisy(view(dy=-0.19)), T + 900), "ok")
        self.assertEqual(a.check(noisy(view(dy=-0.19)), T + 1200), "moved")

    def test_sharpness_drops_with_blur_not_with_noise_and_the_look_stays_the_same(self):
        sharp = ac.prepare(view())
        self.assertGreater(ac.sharpness(ac.prepare(noisy(view()))) / ac.sharpness(sharp), 0.9)
        soft = ac.prepare(blurred())
        self.assertLess(ac.sharpness(soft) / ac.sharpness(sharp), ac.BLUR_RATIO)
        self.assertFalse(ac.covered(soft))  # soft, but plenty of detail left: not "covered"
        a, b = ac.look(sharp), ac.look(soft)
        self.assertGreater(float(np.dot(a, b)) / a.size, 0.95)  # the same look, sharp or blurred

    def test_blurry_after_three_checks_in_a_row_and_sharp_again_at_once(self):
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        self.assertEqual((a.check(noisy(view()), T + 300), a.sharp), ("ok", "ok"))
        self.assertAlmostEqual(a.sharp_ratio, 1.0, delta=0.1)
        for i in (2, 3):
            a.check(blurred(), T + 300 * i)
            self.assertEqual(a.sharp, "ok")  # one or two soft pictures (rain on the lens for a moment) aren't news
        a.check(blurred(), T + 1200)
        self.assertEqual((a.sharp, a.sharp_since, a.status), ("blurry", T + 1200, "ok"))
        self.assertLess(a.sharp_ratio, ac.BLUR_RATIO)
        a.check(noisy(view()), T + 1500)
        self.assertEqual((a.sharp, a.blur_n), ("ok", 0))

    def test_one_sharp_picture_breaks_the_row(self):
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        for i, img in enumerate([blurred(), blurred(), noisy(view()), blurred(), blurred()], 1):
            a.check(img, T + 300 * i)
        self.assertEqual(a.sharp, "ok")

    def test_never_blurry_when_dark_or_covered(self):
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        a.check(noisy(view()), T + 300)
        black = np.clip(rng.normal(1, 2, (720, 1280, 3)), 0, 255).astype(np.uint8)
        wall = np.full((720, 1280, 3), 45, np.uint8)
        for i, img in enumerate([black, black, black, wall, wall, wall], 2):
            a.check(img, T + 300 * i)
            self.assertEqual(a.sharp, "ok")
        self.assertEqual(a.status, "covered")
        self.assertEqual(a.blur_n, 0)

    def test_a_blurred_picture_never_becomes_a_look_of_its_own(self):
        """Replay 2026-11-27: at dusk a blurred picture matched no look, became dusk's usual, and hid the blur."""
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        for i in (1, 2, 3):
            a.check(blurred(), T + 300 * i)
        self.assertEqual(a.sharp, "blurry")
        looks = len(a.looks)
        other = scene(seed=9)[:720, :1280]  # a new lighting look, already blurred
        a.last_ok = (T + 1150, ac.Features.of(ac.prepare(cv2.GaussianBlur(other, (0, 0), 2.4))))
        a.check(noisy(cv2.GaussianBlur(other, (0, 0), 2.4)), T + 1200)
        self.assertEqual(len(a.looks), looks)
        self.assertEqual(a.sharp, "blurry")

    def test_a_lens_fogging_slowly_doesnt_drag_its_bar_down(self):
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        a.check(noisy(view()), T + 300)
        usual = a.looks[0].usual
        for i in range(2, 30):  # over two hours a bit soft, never soft enough for blurry on its own
            a.check(noisy(cv2.GaussianBlur(view(), (0, 0), 1.8)), T + 300 * i)
        self.assertEqual(a.sharp, "ok")
        self.assertAlmostEqual(a.looks[0].usual, usual, delta=usual * 0.02)
        for i in range(30, 33):
            a.check(blurred(), T + 300 * i)
        self.assertEqual(a.sharp, "blurry")

    def test_a_new_baseline_forgets_the_looks(self):
        a = ac.Aim("p")
        a.check(noisy(view()), T)
        for i in (1, 2, 3):
            a.check(blurred(), T + 300 * i)
        a.baseline(ac.prepare(blurred()), T + 1200)
        self.assertEqual((a.sharp, len(a.looks), a.blur_n), ("unknown", 1, 0))

    def test_the_clock_mask_is_found_as_a_still_overlay(self):
        masks = [[(0.68, 0.0), (1.0, 0.0), (1.0, 0.09), (0.68, 0.09)], [(0.0, 0.5), (0.2, 0.5), (0.2, 0.8), (0.0, 0.8)]]
        self.assertEqual(ac.static_masks(view(), view(dy=-0.19), masks, [[1, 0, 0], [0, 1, -0.19]]), [0])


if __name__ == "__main__":
    unittest.main()
