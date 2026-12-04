"""Unit tests for the search service (run: python3 -m unittest test_search.py). No model needed."""
import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

import porchlight_search as cs
from clip_tokenizer import Tokenizer

T = 1792090000.0  # 2026-10-15 18:46:40 UTC


class TokenizerTest(unittest.TestCase):
    def test_matches_open_clip(self):  # reference values from open_clip 3.3.0's tokenizer
        t = Tokenizer()(["a red pickup truck in the driveway", "Kid on a bike!"])
        self.assertEqual(t.shape, (2, 77))
        self.assertEqual(t[0, :8].tolist(), [49406, 320, 736, 15382, 4629, 530, 518, 26273])
        self.assertEqual(t[1, :8].tolist(), [49406, 3551, 525, 320, 3701, 256, 49407, 0])


class PreprocessTest(unittest.TestCase):
    def test_shape_and_normalisation(self):
        x = cs.preprocess(np.full((90, 300, 3), 255, np.uint8))
        self.assertEqual(x.shape, (3, 224, 224))
        self.assertAlmostEqual(float(x[0, 0, 0]), (1 - cs.MEAN[0]) / cs.STD[0], places=4)


def unit(*v):
    a = np.zeros(512, np.float32)
    a[: len(v)] = v
    return a / np.linalg.norm(a)


class IndexTest(unittest.TestCase):
    def test_add_search_filter_persist_prune(self):
        root = Path(tempfile.mkdtemp())
        ix = cs.Index(root)
        ix.add("2026-10-15", ["a", "b"], ["front_porch", "kitchen"], [T - 100, T - 50], np.stack([unit(1, 0), unit(0, 1)]))
        ix.add("2026-10-14", ["c"], ["front_porch"], [T - 86400], np.stack([unit(1, 1)]))
        hits = ix.search(unit(1, 0), T - 2 * 86400, T, None, 10)
        self.assertEqual([h["id"] for h in hits], ["a", "c", "b"])
        self.assertEqual([h["id"] for h in ix.search(unit(1, 0), T - 3600, T, {"kitchen"}, 10)], ["b"])
        ix.flush()
        (root / "vectors" / "2026-10-13.99.tmp.npz").write_bytes(b"half")  # a write cut short is ignored
        again = cs.Index(root)  # reloads from disk
        self.assertEqual(again.count(), 3)
        again.prune("2026-10-15")
        self.assertEqual(again.count(), 2)
        self.assertFalse((root / "vectors" / "2026-10-14.npz").exists())


class WordsTest(unittest.TestCase):
    def test_vectors_and_spread(self):
        ix = cs.Index(Path(tempfile.mkdtemp()))
        ix.add("2026-10-15", ["a", "b", "c"], ["front_porch", "front_porch", "kitchen"], [T - 100, T - 50, T - 10],
               np.stack([unit(1, 0), unit(0, 1), unit(1, 1)]))
        v = ix.vectors({"b", "zz"})
        self.assertEqual(list(v), ["b"])
        self.assertAlmostEqual(float(v["b"][1]), 1.0, places=3)
        sp = ix.spread(np.stack([unit(1, 0)]), T - 3600, None)
        self.assertEqual(sp[0]["front_porch"]["n"], 2)
        self.assertAlmostEqual(sp[0]["front_porch"]["mean"], 0.5, places=3)
        self.assertAlmostEqual(sp[0]["front_porch"]["sd"], 0.5, places=3)
        self.assertEqual(list(ix.spread(np.stack([unit(1, 0)]), T - 3600, {"kitchen"})[0]), ["kitchen"])


class HandlerTest(unittest.TestCase):
    """The HTTP endpoints over a real server on a free port, with a fake text model."""

    def setUp(self):
        import threading
        from http.server import ThreadingHTTPServer

        class FakeText:
            cache = {}

            def embed_text(self, q):
                return unit(1, 0) if "red" in q else unit(0, 1)

        self.ix = cs.Index(Path(tempfile.mkdtemp()))
        self.ix.add("2026-10-15", ["a", "b"], ["front_porch", "front_porch"], [T - 100, T - 50], np.stack([unit(1, 0), unit(1, 0.2)]))
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), cs.make_handler(self.ix, FakeText()))
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()

    def post(self, path, body):
        import urllib.error
        import urllib.request
        req = urllib.request.Request(f"http://127.0.0.1:{self.srv.server_port}{path}", json.dumps(body).encode(), {"content-type": "application/json"})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_odd_bodies_get_a_400(self):  # REC-10
        self.assertEqual(self.post("/search", {"q": "red car", "after": 1e400})[0], 400)  # json reads 1e400 as inf
        self.assertEqual(self.post("/similar", {"id": "a", "after": T - 3600, "before": 1e400})[0], 400)
        self.assertEqual(self.post("/search", {"q": "red car", "cameras": "front_porch"})[0], 400)
        self.assertEqual(self.post("/search", {"q": "red car", "cameras": ["front_porch"]})[0], 200)

    def test_similar_score_spread(self):
        code, body = self.post("/similar", {"id": "a", "after": T - 3600, "before": T})
        self.assertEqual((code, [h["id"] for h in body["hits"]]), (200, ["b"]))  # itself left out
        self.assertEqual(self.post("/similar", {"id": "nope"})[0], 404)
        code, body = self.post("/score", {"texts": ["red car", "a dog"], "ids": ["a", "x"]})
        self.assertEqual(code, 200)
        self.assertEqual(body["missing"], ["x"])
        self.assertAlmostEqual(body["scores"]["a"][0], 1.0, places=3)
        self.assertAlmostEqual(body["scores"]["a"][1], 0.0, places=3)
        code, body = self.post("/spread", {"texts": ["red car"], "after": T - 3600})
        self.assertEqual((code, body["spread"][0]["front_porch"]["n"]), (200, 2))
        self.assertEqual(self.post("/score", {"texts": [], "ids": ["a"]})[0], 400)
        import base64
        code, body = self.post("/vectors", {"ids": ["a", "zz"], "crops": {"zz": "../etc/passwd.jpg"}})
        self.assertEqual((code, list(body["vectors"])), (200, ["a"]))
        v = np.frombuffer(base64.b64decode(body["vectors"]["a"]), np.float16)
        self.assertEqual(v.shape, (512,))
        self.assertAlmostEqual(float(v[0]), 1.0, places=2)


class FakeClip:
    def embed_images(self, batch):
        return np.stack([unit(float(b.mean()) + 3, 1) for b in batch])


class IndexPassTest(unittest.TestCase):
    def test_indexes_new_crops_once_and_skips_gone_ones(self):
        d = Path(tempfile.mkdtemp())
        (d / "events").mkdir()
        (d / "snapshots" / "2026-10-15").mkdir(parents=True)
        with open(d / "events" / "2026-10-15.jsonl", "w") as f:
            for i, has in (("t1", True), ("t2", True), ("t3", False)):
                f.write(json.dumps({"type": "end", "id": i, "camera": "kitchen", "start": T - 3600, "snapshot": f"2026-10-15/{i}.jpg"}) + "\n")
                if has:
                    cv2.imwrite(str(d / "snapshots" / "2026-10-15" / f"{i}-crop.jpg"), np.full((60, 40, 3), 120, np.uint8))
        old = cs.DETECT
        cs.DETECT = d
        try:
            ix = cs.Index(Path(tempfile.mkdtemp()))
            self.assertEqual(cs.index_pass(ix, FakeClip(), T), 2)
            self.assertEqual(cs.index_pass(ix, FakeClip(), T), 0)
            self.assertIn("t3", cs.unreadable)
            self.assertEqual(sorted(ix.known("2026-10-15")), ["t1", "t2"])
        finally:
            cs.DETECT = old


    def test_a_close_up_rewritten_at_track_end_is_indexed_again(self):  # REC-6
        d = Path(tempfile.mkdtemp())
        (d / "events").mkdir()
        snaps = d / "snapshots" / "2026-10-15"
        snaps.mkdir(parents=True)
        log = d / "events" / "2026-10-15.jsonl"

        def record(kind, tid, score, grey):
            with open(log, "a") as f:
                f.write(json.dumps({"type": kind, "id": tid, "camera": "front_porch", "start": T - 60, "score": score,
                                    "snapshot": f"2026-10-15/{tid}.jpg"}) + "\n")
            cv2.imwrite(str(snaps / f"{tid}-crop.jpg"), np.full((60, 40, 3), grey, np.uint8))

        old = cs.DETECT
        cs.DETECT = d
        try:
            ix = cs.Index(Path(tempfile.mkdtemp()))
            record("start", "better", 0.7, 40)
            record("start", "same", 0.8, 40)
            self.assertEqual(cs.index_pass(ix, FakeClip(), T), 2)
            before = ix.vectors({"better", "same"})
            record("end", "better", 0.9, 220)  # the detector found a better frame and rewrote the close-up
            record("end", "same", 0.8, 40)  # no better frame: the same picture, nothing to redo
            self.assertEqual(cs.index_pass(ix, FakeClip(), T), 1)
            after = ix.vectors({"better", "same"})
            self.assertFalse(np.allclose(before["better"], after["better"]))
            np.testing.assert_allclose(before["same"], after["same"])
            self.assertEqual(ix.count(), 2)  # replaced, not added twice
            self.assertEqual(cs.index_pass(ix, FakeClip(), T), 0)
            ix.flush()
            again = cs.Index(ix.root.parent)
            self.assertEqual(again.final("2026-10-15"), {"better"})
            self.assertEqual(cs.index_pass(again, FakeClip(), T), 0)
        finally:
            cs.DETECT = old


class FacesPassTest(unittest.TestCase):
    def test_one_bad_track_doesnt_stop_the_ones_behind_it(self):
        """REC-3: an exception in one track (an ffmpeg timeout, a cv2 error) ended the whole pass, and the next pass hit
        the same track first: nobody behind it was ever named."""
        tracks = [("2026-10-15", {"id": f"t{i}"}) for i in range(4)]
        tried, added = [], []

        def index_track(faces, models, recordings, day, tr, decode):
            tried.append(tr["id"])
            if tr["id"] == "t1":
                raise RuntimeError("cv2 error on an odd frame")
            added.append(tr["id"])
            return 1

        class FakeFaces:
            def is_done(self, day, tid):
                return tid in added

            def prune(self, keep_from):
                pass

        saved = (cs.fc.finished_tracks, cs.fc.face_cameras, cs.fc.index_track, dict(cs.face_failures), dict(cs.stats))
        cs.fc.finished_tracks = lambda *a: tracks
        cs.fc.face_cameras = lambda path: ({"front_porch"}, Path("/nonexistent"))
        cs.fc.index_track = index_track
        cs.face_failures.clear()
        try:
            errors = cs.stats["face_track_errors"]
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(cs.faces_pass(FakeFaces(), None, T), 3)
                for _ in range(cs.FACE_TRIES + 1):
                    cs.faces_pass(FakeFaces(), None, T)
            self.assertEqual(added, ["t0", "t2", "t3"])
            self.assertEqual(tried.count("t1"), cs.FACE_TRIES)  # then left alone until a restart
            self.assertEqual(cs.stats["face_track_errors"] - errors, cs.FACE_TRIES)
        finally:
            (cs.fc.finished_tracks, cs.fc.face_cameras, cs.fc.index_track) = saved[:3]
            cs.face_failures.clear()
            cs.face_failures.update(saved[3])
            cs.stats.update(saved[4])


class FacesPrivacyTest(unittest.TestCase):
    """Faces come from the full recording, which isn't masked: privacy areas are blacked out of every frame first."""

    def run_pass(self, zones_text):
        root = Path(tempfile.mkdtemp())
        frames = []

        def index_track(faces, models, recordings, day, tr, decode):
            ok, png = cv2.imencode(".png", np.full((40, 80, 3), 255, np.uint8))
            frames.append(decode(png.tobytes()))
            return 1

        class FakeFaces:
            def is_done(self, day, tid):
                return False

            def prune(self, keep_from):
                pass

        saved = (cs.fc.finished_tracks, cs.fc.face_cameras, cs.fc.index_track, cs.ZONES, dict(cs.face_failures))
        cs.fc.finished_tracks = lambda *a: [("2026-10-15", {"id": "t1", "camera": "front_porch"}), ("2026-10-15", {"id": "t2", "camera": "back_yard"})]
        cs.fc.face_cameras = lambda path: ({"front_porch", "back_yard"}, Path("/nonexistent"))
        cs.fc.index_track = index_track
        cs.ZONES = root / "zones.json"
        if zones_text is not None:
            cs.ZONES.write_text(zones_text)
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                n = cs.faces_pass(FakeFaces(), None, T)
        finally:
            cs.fc.finished_tracks, cs.fc.face_cameras, cs.fc.index_track, cs.ZONES = saved[:4]
            cs.face_failures.clear()
            cs.face_failures.update(saved[4])
        return n, frames

    def test_privacy_area_is_black_before_faces_are_looked_for(self):
        window = {"id": "window", "kind": "privacy", "points": [[0.5, 0], [1, 0], [1, 1], [0.5, 1]]}
        n, frames = self.run_pass(json.dumps({"cameras": {"front_porch": [window]}}))
        self.assertEqual(n, 2)
        self.assertEqual(int(frames[0][:, 42:].max()), 0)
        self.assertEqual(int(frames[0][:, :38].min()), 255)
        self.assertEqual(int(frames[1].min()), 255)  # another camera: as recorded

    def test_unreadable_zones_skip_the_pass(self):
        self.assertEqual(self.run_pass('{"cameras": {"front_po'), (0, []))
        self.assertEqual(self.run_pass(None)[0], 2)  # no zones.json at all: nothing to hide


class CorruptFileTest(unittest.TestCase):
    def test_a_truncated_day_file_is_set_aside_not_fatal(self):
        """REC-4: after a power cut a zero-length or truncated .npz made Index() raise, and systemd restarted the service
        every 10 s with search, faces, watches and feedback all down."""
        root = Path(tempfile.mkdtemp())
        idx = cs.Index(root)
        idx.add("2026-10-14", ["a"], ["front_porch"], [T], np.ones((1, 4), np.float32))
        idx.flush()
        (root / "vectors" / "2026-10-15.npz").write_bytes(b"PK\x03\x04 cut short")
        (root / "vectors" / "2026-10-16.npz").write_bytes(b"")
        with contextlib.redirect_stdout(io.StringIO()):
            again = cs.Index(root)
        self.assertEqual(sorted(again.days), ["2026-10-14"])
        self.assertTrue((root / "vectors" / "2026-10-15.npz.bad").exists())
        self.assertFalse((root / "vectors" / "2026-10-16.npz").exists())

        faces = root / "faces"
        faces.mkdir()
        (faces / "2026-10-15.npz").write_bytes(b"")
        (faces / "2026-10-15.done.json").write_text('["t1", "t2"')
        with contextlib.redirect_stdout(io.StringIO()):
            f = cs.fc.Faces(root)
        self.assertEqual(f.count(), 0)
        self.assertFalse(f.is_done("2026-10-15", "t1"))
        self.assertTrue((faces / "2026-10-15.npz.bad").exists())
        self.assertTrue((faces / "2026-10-15.done.json.bad").exists())


if __name__ == "__main__":
    unittest.main()
