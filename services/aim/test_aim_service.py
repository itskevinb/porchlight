"""Tests for the aim service's I/O glue (run: python3 -m unittest test_aim_service.py)."""
import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path

import porchlight_aim as pa
import test_aim_core as scenes

T = 1792090000.0


class ServiceTest(unittest.TestCase):
    def setUp(self):
        d = Path(tempfile.mkdtemp())
        pa.STATE, pa.ZONES, pa.REQUESTS, pa.METRICS = d / "aim", d / "zones.json", d / "req", d / "aim.prom"
        pa.REQUESTS.mkdir()
        self.zones = {"cameras": {"front_porch": [{"id": "z1", "kind": "zone", "points": [[0, 0.5], [1, 0.5], [1, 1]]},
                                                  {"id": "clock", "kind": "mask", "points": [[0.68, 0], [1, 0], [1, 0.09], [0.68, 0.09]]}]}}
        pa.ZONES.write_text(json.dumps(self.zones))
        self.frames = []
        pa.grab = lambda stream: self.frames.pop(0)
        self.cam = {"id": "front_porch", "detect": {"stream": "porch_cam"}}

    def test_cameras_with_aim_off_are_not_checked(self):
        cfg = {"cameras": [{"id": "front_porch", "detect": {"stream": "porch_cam"}},
                           {"id": "music_room", "detect": {"stream": "music_panel"}, "aim": False},
                           {"id": "garage"}]}
        self.assertEqual([c["id"] for c in pa.cameras(cfg)], ["front_porch"])

    def test_moved_is_saved_with_the_still_overlay_and_survives_a_restart(self):
        c = pa.Camera(self.cam)
        self.frames = [scenes.view(), scenes.view(dy=-0.19), scenes.view(dy=-0.19)]
        for i in range(3):
            c.check(T + 300 * i)
        pa.write_state([c])
        st = json.loads((pa.STATE / "aim.json").read_text())["cameras"]["front_porch"]
        self.assertEqual((st["status"], st["still"]), ("moved", ["clock"]))
        self.assertAlmostEqual(st["shift"]["dy"], -0.19, delta=0.01)
        self.assertIn('porchlight_aim_status{camera="front_porch"} 1', pa.METRICS.read_text())
        self.assertTrue((pa.STATE / "front_porch" / "baseline.jpg").exists() and (pa.STATE / "front_porch" / "latest.jpg").exists())
        again = pa.Camera(self.cam)  # restart: references and state come back from disk
        self.assertEqual((again.aim.status, len(again.aim.refs)), ("moved", 1))
        self.frames = [scenes.view(dy=-0.19)]
        again.check(T + 1200)
        self.assertEqual(again.aim.status, "moved")

    def test_the_last_in_place_frame_loaded_at_start_leaves_out_the_ignore_areas(self):  # PY-19
        c = pa.Camera(self.cam)
        self.frames = [scenes.view()]
        c.check(T)
        h, w = c.aim.last_ok[1].shape
        in_clock = lambda f: [k for k in f.kp if k.pt[0] >= 0.68 * w and k.pt[1] <= 0.09 * h]
        self.assertFalse(in_clock(c.aim.last_ok[1]))
        again = pa.Camera(self.cam)
        self.assertTrue(again.aim.last_ok)
        self.assertFalse(in_clock(again.aim.last_ok[1]))

    def test_zones_changed_or_keep_request_start_over(self):
        c = pa.Camera(self.cam)
        self.frames = [scenes.view(), scenes.view(dy=-0.19), scenes.view(dy=-0.19)]
        for i in range(3):
            c.check(T + 300 * i)
        self.assertEqual(c.aim.status, "moved")
        (pa.REQUESTS / "front_porch").write_text("")
        os.utime(pa.REQUESTS / "front_porch", (T + 800, T + 800))
        self.frames = [scenes.view(dy=-0.19), scenes.view(dy=-0.19)]
        c.check(T + 900)
        self.assertEqual(c.aim.status, "ok")
        c.check(T + 1200)
        self.assertEqual(c.aim.status, "ok")  # the new aim is the reference now
        self.zones["cameras"]["front_porch"][0]["points"][0] = [0, 0.3]
        pa.ZONES.write_text(json.dumps(self.zones))
        self.frames = [scenes.view()]
        c.check(T + 1500)
        self.assertEqual((c.aim.status, len(c.aim.refs)), ("ok", 1))


    def test_privacy_areas_are_black_in_the_saved_pictures_and_never_a_still_overlay(self):
        import cv2
        window = {"id": "window", "kind": "privacy", "points": [[0.05, 0.15], [0.3, 0.15], [0.3, 0.4], [0.05, 0.4]]}
        self.zones["cameras"]["front_porch"].append(window)
        pa.ZONES.write_text(json.dumps(self.zones))
        c = pa.Camera(self.cam)
        self.frames = [scenes.view(), scenes.view(dy=-0.19), scenes.view(dy=-0.19)]
        for i in range(3):
            c.check(T + 300 * i)
        self.assertEqual((c.aim.status, c.meta["still"]), ("moved", ["clock"]))
        for name in ("baseline.jpg", "latest.jpg"):
            img = cv2.imread(str(pa.STATE / "front_porch" / name), cv2.IMREAD_GRAYSCALE)
            h, w = img.shape
            self.assertLess(int(img[int(0.17 * h):int(0.38 * h), int(0.07 * w):int(0.28 * w)].max()), 30, name)
            self.assertGreater(int(img[int(0.5 * h):, :].max()), 100, name)  # the rest is the picture
        plain = scenes.view()
        self.assertIs(pa.black_out(plain, self.zones["cameras"]["front_porch"][:2]), plain)  # no privacy area: as it is

    def test_blurry_is_saved_for_the_app_and_prometheus_and_its_looks_survive_a_restart(self):
        self.zones["cameras"]["front_porch"] = self.zones["cameras"]["front_porch"][:1]  # the synthetic clock is most of its sharp edges
        pa.ZONES.write_text(json.dumps(self.zones))
        c = pa.Camera(self.cam)
        self.frames = [scenes.view(), scenes.noisy(scenes.view()), scenes.blurred(), scenes.blurred(), scenes.blurred()]
        with contextlib.redirect_stdout(io.StringIO()) as out:
            for i in range(5):
                c.check(T + 300 * i)
        self.assertIn("sharpness ok -> blurry", out.getvalue())
        pa.write_state([c])
        st = json.loads((pa.STATE / "aim.json").read_text())["cameras"]["front_porch"]
        self.assertEqual((st["status"], st["sharp"]["status"], st["sharp"]["since"]), ("ok", "blurry", T + 1200))
        self.assertLess(st["sharp"]["ratio"], 0.65)
        prom = pa.METRICS.read_text()
        self.assertIn('porchlight_aim_blurry{camera="front_porch"} 1', prom)
        self.assertRegex(prom, r'porchlight_aim_sharpness_ratio\{camera="front_porch"\} 0\.\d+')
        again = pa.Camera(self.cam)  # restart: the looks and the blurry state come back from disk
        self.assertEqual((again.aim.sharp, len(again.aim.looks)), ("blurry", len(c.aim.looks)))
        self.frames = [scenes.noisy(scenes.view())]
        again.check(T + 1500)
        self.assertEqual(again.aim.sharp, "ok")

    def test_no_sharpness_ratio_line_without_a_look(self):
        c = pa.Camera(self.cam)
        pa.write_state([c])
        prom = pa.METRICS.read_text()
        self.assertIn('porchlight_aim_blurry{camera="front_porch"} 0', prom)
        self.assertNotIn("porchlight_aim_sharpness_ratio{", prom)

    def test_an_unreadable_zones_file_skips_the_check(self):
        """PY-15: a failed read gave no zones, which looked like "zones changed": a new baseline accepted the moved view."""
        c = pa.Camera(self.cam)
        self.frames = [scenes.view(), scenes.view(dy=-0.19), scenes.view(dy=-0.19)]
        for i in range(3):
            c.check(T + 300 * i)
        pa.ZONES.write_text('{"cameras": {"front_po')
        self.frames = [scenes.view(dy=-0.19)]
        with contextlib.redirect_stdout(io.StringIO()):
            c.check(T + 900)
        self.assertEqual(c.aim.status, "moved")
        self.assertEqual(len(self.frames), 1)  # not even a frame fetched
        pa.ZONES.write_text(json.dumps(self.zones))
        c.check(T + 1200)
        self.assertEqual(c.aim.status, "moved")


class DarkStartTest(ServiceTest):
    def test_a_black_first_frame_is_not_taken_as_the_aim(self):
        import numpy as np
        c = pa.Camera(self.cam)
        self.frames = [np.zeros((720, 1280, 3), np.uint8), scenes.view()]
        c.check(T)
        self.assertEqual((c.aim.status, len(c.aim.refs)), ("dark", 0))
        c.check(T + 300)
        self.assertEqual((c.aim.status, len(c.aim.refs)), ("ok", 1))


if __name__ == "__main__":
    unittest.main()
