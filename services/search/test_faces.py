"""Unit tests for face recognition (run: python3 -m unittest test_faces.py). No model needed."""
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np

import faces as fc

T = 1792090000.0  # 2026-10-15 18:46:40 UTC
DAY = "2026-10-15"
JPG = cv2.imencode(".jpg", np.full((112, 112, 3), 128, np.uint8))[1].tobytes()  # a close-up cv2 can read


def vec(seed: int, noise: float = 0.0, base: int | None = None) -> np.ndarray:
    """A random unit vector per identity (seed), plus a little noise for another picture of the same face."""
    v = np.random.default_rng(seed if base is None else base).normal(size=128)
    if noise:
        v = v + np.random.default_rng(seed).normal(scale=noise, size=128)
    return (v / np.linalg.norm(v)).astype(np.float32)


def face(fid: str, v: np.ndarray, t: float = T, w: float = 60) -> dict:
    return {"id": fid, "vec": v, "t": t, "w": w, "score": 0.9, "jpg": JPG}


class HelpersTest(unittest.TestCase):
    def test_frontal(self):
        row = np.zeros(15)
        row[2] = 60  # width
        row[4], row[6], row[8] = 20, 40, 30  # right eye, left eye, nose x: facing the camera
        self.assertTrue(fc.frontal(row))
        row[8] = 44  # nose outside the eyes: a profile
        self.assertFalse(fc.frontal(row))
        row[4], row[6], row[8] = 28, 32, 30  # eyes on top of each other: side view
        self.assertFalse(fc.frontal(row))

    def test_times_use_both_ends(self):
        self.assertEqual(fc.times(100, 108), [(100.3, "start"), (101.0, "start"), (102.0, "start"), (103.0, "start"),
                                              (105.0, "end"), (106.5, "end"), (107.7, "end")])
        self.assertEqual(fc.times(100, 101.5), [(100.3, "start"), (101.0, "start")])  # short track: no end frames

    def test_long_visits_add_middle_frames(self):
        mid = [t for t, w in fc.times(100, 160) if w == "both"]
        self.assertEqual(len(mid), fc.MIDDLE_MAX)
        self.assertTrue(105 <= mid[0] and mid[-1] <= 156)
        self.assertEqual([round(t, 1) for t, w in fc.times(100, 112) if w == "both"], [105.0, 108.0])
        self.assertEqual(fc.union([0.1, 0.2, 0.3, 0.4], [0.2, 0.1, 0.5, 0.3]), [0.1, 0.1, 0.5, 0.4])

    def test_grow_clips(self):
        self.assertEqual(fc.grow([0.0, 0.5, 0.2, 1.0], 0.5), [0.0, 0.25, 0.30000000000000004, 1.0])

    def test_match_needs_score_and_margin(self):
        ex = np.stack([vec(1), vec(2)])
        self.assertEqual(fc.match(np.stack([vec(1, 0.05)]), ex, ["a", "b"])[0][0], "a")
        self.assertIsNone(fc.match(np.stack([vec(3)]), ex, ["a", "b"])[0][0])  # a stranger
        mid = (vec(1) + vec(2)) / 2
        self.assertIsNone(fc.match(np.stack([mid]), ex, ["a", "b"])[0][0])  # as close to both: no one
        self.assertEqual(fc.match(np.stack([vec(3)]), np.zeros((0, 128)), []), [(None, 0.0)])

    def test_track_vote(self):
        self.assertEqual(fc.track_match([("a", 0.5), ("b", 0.9), ("a", 0.45), (None, 0.2)]), ("a", 0.5))
        self.assertEqual(fc.track_match([(None, 0.3)]), (None, 0.0))

    def test_closest_gives_the_margin(self):
        ex = np.stack([vec(1), vec(2)])
        (p, s, m), = fc.closest(np.stack([vec(1, 0.05)]), ex, ["a", "b"])
        self.assertEqual(p, "a")
        self.assertAlmostEqual(m, s - float(fc.unit(vec(1, 0.05)) @ fc.unit(vec(2))), places=5)
        (p, s, m), = fc.closest(np.stack([vec(1, 0.05)]), ex[:1], ["a"])  # one person named: a full lead
        self.assertAlmostEqual(m, 1.0, places=5)
        self.assertEqual(fc.closest(np.stack([vec(3)]), np.zeros((0, 128)), []), [(None, 0.0, 0.0)])

    def test_track_vote_with_margins(self):
        # the voted person's best face gives the margin, not the best face overall
        self.assertEqual(fc.track_match([("a", 0.5), ("b", 0.9), ("a", 0.45)], [0.2, 0.6, 0.3]), ("a", 0.5, 0.2))
        self.assertEqual(fc.track_match([(None, 0.3)], [0.1]), (None, 0.0, 0.0))


class FrameAtTest(unittest.TestCase):
    """Public review 5.6: a sighting in an hour's first seconds is in the hour before's last segment."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.calls: list[list[str]] = []
        self.real_run = fc.subprocess.run

        def run(args, **_kw):
            self.calls.append(args)
            return type("P", (), {"stdout": b"png"})()

        fc.subprocess.run = run

    def tearDown(self):
        fc.subprocess.run = self.real_run
        self.tmp.cleanup()

    def seg(self, rel: str):
        f = self.root / "porch_cam" / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(b"x")

    def frame(self, t: float):
        self.calls.clear()
        out = fc.frame_at(self.root, "porch_cam", t, lambda b: b)
        return out, (self.calls[0][self.calls[0].index("-i") + 1], self.calls[0][self.calls[0].index("-ss") + 1]) if self.calls else None

    def test_first_seconds_of_an_hour_come_from_the_hour_before(self):
        self.seg("2026-10-15/18/59-55.ts")
        self.seg("2026-10-15/19/00-07.ts")
        t = datetime(2026, 10, 15, 19, 0, 3, tzinfo=timezone.utc).timestamp()
        out, (src, off) = self.frame(t)
        self.assertEqual(out, b"png")
        self.assertTrue(src.endswith("2026-10-15/18/59-55.ts"))
        self.assertEqual(off, "8.00")
        _, (src, off) = self.frame(t + 5)  # 19:00:08: the hour's own first segment
        self.assertTrue(src.endswith("2026-10-15/19/00-07.ts"))
        self.assertEqual(off, "1.00")

    def test_across_midnight_and_gaps(self):
        self.seg("2026-10-15/23/59-58.ts")
        t = datetime(2026, 10, 16, 0, 0, 4, tzinfo=timezone.utc).timestamp()
        _, (src, off) = self.frame(t)
        self.assertTrue(src.endswith("2026-10-15/23/59-58.ts"))
        self.assertEqual(off, "6.00")
        self.assertEqual(self.frame(t + 20), (None, None))  # 24 s past the last segment's start: a gap
        self.seg("2026-10-15/23/not-a-segment.ts")
        self.assertEqual(self.frame(datetime(2026, 10, 15, 22, 0, 0, tzinfo=timezone.utc).timestamp()), (None, None))


class FacesStoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.f = fc.Faces(self.root)
        # two visits by person 1, one by person 2, one track with no face
        self.f.add(DAY, "trk1", "porch", [face("trk1-00", vec(1, 0.1, base=1)), face("trk1-10", vec(11, 0.1, base=1))])
        self.f.add(DAY, "trk2", "porch", [face("trk2-00", vec(12, 0.1, base=1), t=T + 600)])
        self.f.add(DAY, "trk3", "porch", [face("trk3-00", vec(2), t=T + 900)])
        self.f.add(DAY, "trk4", "porch", [])

    def tearDown(self):
        self.tmp.cleanup()

    def test_naming_matches_other_visits(self):
        self.assertEqual(self.f.matches_since(T - 60), {})
        self.assertEqual({t["track"] for t in self.f.unnamed(T - 60, None, 10)}, {"trk1", "trk2", "trk3"})
        p = self.f.add_examples(None, ["trk1-00"], name="Sam")
        m = self.f.matches_since(T - 60)
        self.assertEqual(set(m), {"trk1", "trk2"})  # the other visit is matched too
        self.assertEqual(m["trk2"]["name"], "Sam")
        self.assertGreaterEqual(m["trk2"]["margin"], fc.MARGIN)  # one person named: a full lead
        self.assertEqual([t["track"] for t in self.f.unnamed(T - 60, None, 10)], ["trk3"])
        self.assertTrue((self.root / "faces" / "examples" / "trk1-00.jpg").exists())
        self.assertEqual(self.f.list_people(), [{"id": p["id"], "name": "Sam", "ignore": False, "faces": ["trk1-00"]}])

    def test_naming_with_a_face_gone_meanwhile_changes_nothing(self):  # REC-9
        a = self.f.add_examples(None, ["trk1-00"], name="Alex")
        with self.assertRaises(KeyError):
            self.f.add_examples(None, ["trk1-00", "gone-00"], name="Sam")
        self.assertEqual(self.f.list_people(), [{"id": a["id"], "name": "Alex", "ignore": False, "faces": ["trk1-00"]}])
        for bad in (self.f.remove_examples, self.f.delete):  # REC-11: ids name files
            with self.assertRaises(ValueError):
                bad(["../people"])

    def test_moving_a_face_and_removing_people(self):
        a = self.f.add_examples(None, ["trk1-00"], name="Alex")
        b = self.f.add_examples(None, ["trk1-00"], name="Sam")  # it was Sam after all: moves, Alex is left with nothing
        self.assertEqual([p["name"] for p in self.f.list_people()], ["Sam"])
        self.assertEqual(self.f.matches_since(T - 60)["trk2"]["person"], b["id"])
        self.f.update_person(b["id"], name="Avery")
        self.assertEqual(self.f.matches_since(T - 60)["trk2"]["name"], "Avery")
        self.f.remove_examples(["trk1-00"])
        self.assertEqual(self.f.matches_since(T - 60), {})
        self.f.update_person(b["id"], delete=True)
        self.assertEqual(self.f.list_people(), [])
        with self.assertRaises(KeyError):
            self.f.add_examples(a["id"], ["trk3-00"])

    def test_survives_restart_and_prunes(self):
        self.f.add_examples(None, ["trk3-00"], name="Not a person", ignore=True)
        g = fc.Faces(self.root)
        self.assertTrue(g.is_done(DAY, "trk4"))
        self.assertEqual(g.count(), 4)
        self.assertTrue(g.matches_since(T - 60)["trk3"]["ignore"])
        self.assertEqual([r["id"] for r in g.faces_of({"trk1"})], ["trk1-00", "trk1-10"])
        g.prune("2026-10-16")
        self.assertEqual(g.count(), 0)
        self.assertFalse((self.root / "faces" / "crops" / DAY).exists())
        self.assertIsNotNone(g.crop("trk3-00"))  # a named example keeps its close-up
        self.assertIsNone(g.crop("trk1-00"))
        self.assertIsNone(g.crop("../x"))


class ModelChangeTest(unittest.TestCase):
    def test_new_model_remeasures_kept_faces_and_examples(self):
        with tempfile.TemporaryDirectory() as d:
            f = fc.Faces(Path(d))
            f.add(DAY, "trk1", "porch", [face("trk1-00", vec(1)), face("trk1-10", vec(2))])
            f.add_examples(None, ["trk1-00"], name="Sam")
            (Path(d) / "faces" / "crops" / DAY / "trk1-10.jpg").unlink()  # a close-up that's gone is dropped
            calls = []

            def embed(imgs):
                calls.append(len(imgs))
                return np.tile(np.eye(512, dtype=np.float32)[0], (len(imgs), 1))

            g = fc.Faces(Path(d), "arcface-r50", embed)
            self.assertEqual(calls, [1, 1])  # one kept face, one named example
            self.assertEqual(g.count(), 1)
            self.assertEqual(len(g.people[0]["examples"][0]["vec"]), 512)
            self.assertEqual(g.threshold, fc.MATCH["arcface-r50"])
            self.assertEqual(g.matches_since(T - 60)["trk1"]["name"], "Sam")
            calls.clear()
            fc.Faces(Path(d), "arcface-r50", embed)  # same model next start: nothing to redo
            self.assertEqual(calls, [])


class DeleteTest(FacesStoreTest):
    def test_delete_forgets_faces_for_good(self):
        p = self.f.add_examples(None, ["trk1-00"], name="Sam")
        self.f.delete(["trk2-00", "trk3-00", "trk1-00"])
        self.assertEqual(self.f.count(), 1)
        self.assertEqual(self.f.list_people(), [])  # its only example went
        self.assertEqual(self.f.unnamed(T - 60, None, 10)[0]["track"], "trk1")
        self.assertFalse((self.root / "faces" / "crops" / DAY / "trk2-00.jpg").exists())
        self.assertTrue(self.f.is_done(DAY, "trk2"))  # not looked at again
        g = fc.Faces(self.root)
        self.assertEqual(g.count(), 1)
        with self.assertRaises(KeyError):
            g.add_examples(p["id"], ["trk1-10"])


class TracksTest(unittest.TestCase):
    def test_finished_person_tracks_on_face_cameras(self):
        with tempfile.TemporaryDirectory() as d:
            ev = Path(d) / f"{DAY}.jsonl"
            rows = [
                {"type": "start", "id": "a", "camera": "porch", "label": "person", "start": T, "box": [0.1, 0.1, 0.2, 0.5]},
                {"type": "end", "id": "a", "camera": "porch", "label": "person", "start": T, "end": T + 9, "box": [0.5, 0.1, 0.6, 0.5]},
                {"type": "end", "id": "b", "camera": "yard", "label": "person", "start": T, "end": T + 9, "box": [0, 0, 1, 1]},
                {"type": "end", "id": "c", "camera": "porch", "label": "dog", "start": T, "end": T + 9, "box": [0, 0, 1, 1]},
                {"type": "end", "id": "d", "camera": "porch", "label": "person", "start": T, "end": T + 100, "box": [0, 0, 1, 1]},
            ]
            ev.write_text("\n".join(json.dumps(r) for r in rows) + "\nnot json\n")
            out = fc.finished_tracks(Path(d), {"porch"}, "2026-10-01", T + 60)
            self.assertEqual([t["id"] for _, t in out], ["a"])  # d ended 40 s ago: its last segment may not be on disk
            self.assertEqual(out[0][1]["start_box"], [0.1, 0.1, 0.2, 0.5])
            self.assertEqual(out[0][1]["end_box"], [0.5, 0.1, 0.6, 0.5])

    def test_face_cameras_from_config(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump({"recordingsDir": "/rec", "cameras": [{"id": "porch", "faces": True}, {"id": "yard"}]}, f)
        self.assertEqual(fc.face_cameras(f.name), ({"porch"}, Path("/rec")))
        self.assertEqual(fc.face_cameras("/nonexistent")[0], set())


if __name__ == "__main__":
    unittest.main()
