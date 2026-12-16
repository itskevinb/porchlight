"""Tests for the detector's I/O shell, porchlight_detect.py (run: python3 -m unittest test_detect_service.py).
No OpenVINO needed: a stand-in module is used when it isn't installed, and the model is faked."""
import contextlib
import io
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path

import numpy as np

try:
    import openvino  # noqa: F401
except ImportError:
    sys.modules["openvino"] = types.ModuleType("openvino")

import porchlight_detect as pd
from detect_core import Track

W, H = 64, 36


class FakeModel:
    side = 32

    def infer(self, rgb):
        return np.full((300, 91), -12.0, np.float32), np.zeros((300, 4), np.float32), 1.0


class Clock:
    """Stands in for time.time and time.monotonic in the module under test."""

    def __init__(self, t=1792090000.0):
        self.t = t

    def time(self):
        return self.t

    def monotonic(self):
        return self.t - 1792000000.0


class FakeProc:
    """A decoder that gives `frames` frames, each `step` seconds after the last, then ends."""

    def __init__(self, frames, clock, step):
        self.left, self.clock, self.step = frames, clock, step
        self.stdout = self

    def read(self, n):
        if self.left <= 0:
            return b""
        self.left -= 1
        self.clock.t += self.step
        return bytes(n)

    def poll(self):
        return 0


def camera(root: Path) -> pd.Camera:
    cam = {"id": "music_room", "detect": {"stream": "music_panel"}}
    return pd.Camera(cam, FakeModel(), pd.Writer(root), pd.Zones(root / "zones.json"), pd.Pause(root / "pause.json"))


class Harness:
    """Runs the real Camera.run() and loop() over decoder runs of the given frame counts, recording the backoff waits."""

    def __init__(self, runs, step=1.0):
        self.root = Path(tempfile.mkdtemp())
        self.clock = Clock()
        self.cam = camera(self.root)
        self.waits = []
        pending, h = list(runs), self

        class FakeStop:
            def is_set(self):
                return len(h.waits) >= len(runs)

            def wait(self, s):
                h.waits.append(s)
                h.clock.t += s
                return False

        self.cam.spawn = lambda w, hh: FakeProc(pending.pop(0), self.clock, step)
        self.fake_stop = FakeStop()

    def run(self):
        saved = (pd.stop, pd.probe_size, pd.time.time, pd.time.monotonic)
        pd.stop, pd.probe_size = self.fake_stop, lambda stream: (W, H)
        pd.time.time, pd.time.monotonic = self.clock.time, self.clock.monotonic
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                self.cam.run()
        finally:
            pd.stop, pd.probe_size, pd.time.time, pd.time.monotonic = saved
        return self


class LastFrameTest(unittest.TestCase):
    def test_a_decoder_that_gives_no_frames_never_stamps_last_frame(self):
        """PY-1: last_frame used to be set at spawn, so a crash-looping decoder kept DetectorBlind quiet and its
        minutes counted as watched (activity-only footage deleted as "no activity")."""
        h = Harness([0, 0, 0]).run()
        self.assertEqual(h.cam.last_frame, 0.0)
        self.assertEqual(h.cam.m["restarts"], 3)
        self.assertGreater(h.cam.spawned_at, 0)
        self.assertFalse(h.cam.watching(h.clock.t))
        old = pd.METRICS
        pd.METRICS = h.root / "detect.prom"
        try:
            pd.write_metrics([h.cam])
        finally:
            pd.METRICS = old
        self.assertIn('porchlight_detect_last_frame_age_seconds{camera="music_room"} 1000000000',
                      (h.root / "detect.prom").read_text())

    def test_frames_decoded_and_inferred_count_as_watching(self):
        h = Harness([5], step=0.2).run()
        self.assertEqual(h.cam.m["frames"], 5)
        self.assertGreater(h.cam.m["inferences"], 0)
        t_last = h.cam.last_frame
        self.assertTrue(h.cam.watching(t_last + 1))
        self.assertFalse(h.cam.watching(t_last + pd.WATCHED_S + 1))

    def test_decoding_without_inference_is_not_watching(self):
        cam = camera(Path(tempfile.mkdtemp()))
        cam.last_frame, cam.last_infer = 1000.0, 0.0
        self.assertFalse(cam.watching(1001.0))
        cam.last_infer = 995.0
        self.assertTrue(cam.watching(1001.0))

    def test_stall_watchdog_counts_from_the_spawn_until_a_frame(self):
        cam = camera(Path(tempfile.mkdtemp()))
        cam.proc, cam.spawned_at = object(), 1000.0
        self.assertFalse(cam.stalled(1010.0))
        self.assertTrue(cam.stalled(1000.0 + pd.STALL_S + 1))
        cam.last_frame = 1020.0
        self.assertFalse(cam.stalled(1040.0))
        self.assertTrue(cam.stalled(1020.0 + pd.STALL_S + 1))
        cam.proc = None
        self.assertFalse(cam.stalled(9999.0))


class BackoffTest(unittest.TestCase):
    def test_backoff_resets_after_a_healthy_run(self):
        """PY-5: loop() only ends by raising, so the reset after it never ran. Runs of 0, 0, 0 frames, then 400 frames
        a second apart (a healthy run), then 0: waits 5, 10, 20, back to 5, then 10."""
        h = Harness([0, 0, 0, 400, 0]).run()
        self.assertEqual(h.waits, [5, 10, 20, 5, 10])

    def test_short_runs_keep_backing_off(self):
        h = Harness([3, 3, 3, 3, 3]).run()
        self.assertEqual(h.waits, [5, 10, 20, 40, 60])


class StderrTailTest(unittest.TestCase):
    def test_keeps_and_logs_the_last_ffmpeg_lines(self):
        cam = camera(Path(tempfile.mkdtemp()))
        cam.decoder_cmd = lambda w, h: [sys.executable, "-c",
                                        "import sys\nfor i in range(100): print('err %d' % i, file=sys.stderr)"]
        proc = cam.spawn(W, H)
        proc.wait(timeout=10)
        proc.stdout.close()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            cam.log_stderr()
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), pd.STDERR_LINES)
        self.assertEqual(lines[0], f"[music_room] ffmpeg: err {100 - pd.STDERR_LINES}")
        self.assertEqual(lines[-1], "[music_room] ffmpeg: err 99")
        self.assertEqual(len(cam.stderr), 0)



class ThreadSurvivesTest(unittest.TestCase):
    """PY-8: a malformed pause.json or a failing disk raised outside run()'s try and ended the camera's thread for
    good while the process (and its metrics) stayed up."""

    def test_malformed_pause_file_pauses_nothing(self):
        root = Path(tempfile.mkdtemp())
        for text in ("null", "[]", '"x"', '{"at": "soon", "paused": {"music_room": 1}}', '{"at": null}',
                     '{"at": 1e300, "paused": ["music_room"]}'):
            (root / "pause.json").write_text(text)
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertFalse(pd.Pause(root / "pause.json").paused("music_room"), text)
        (root / "pause.json").write_text(json.dumps({"at": pd.time.time(), "paused": {"music_room": 1}}))
        self.assertTrue(pd.Pause(root / "pause.json").paused("music_room"))

    def test_a_failing_disk_doesnt_end_the_thread(self):
        h = Harness([400, 0, 0])

        def disk_full(*a, **k):
            raise OSError(28, "No space left on device")

        h.cam.writer.event = disk_full
        h.cam.tracker.update = lambda dets, now: []
        opened = Track("person", (0.1, 0.1, 0.2, 0.4), first=1.0, last=2.0)
        opened.event_open = True
        h.cam.tracker.tracks.append(opened)  # an open event whose end can't be written
        h.run()
        self.assertEqual(h.waits, [5, 10, 20])  # kept restarting after the end failed to write
        self.assertFalse(h.cam.tracker.tracks)


class GhostFileTest(unittest.TestCase):
    def test_parked_things_are_kept_across_a_restart(self):
        """PY-4: the tracker was in memory only, so after a deploy a car parked in the driveway was a new arrival."""
        root = Path(tempfile.mkdtemp())
        cam = camera(root)
        car = Track("car", (0.6, 0.71, 0.8, 0.9), first=pd.time.time() - 300, last=pd.time.time() - 5,
                       stationary=True)
        car.dwelled = {"driveway"}
        cam.tracker.tracks.append(car)
        with contextlib.redirect_stdout(io.StringIO()):
            cam.close_open()
            again = camera(root)
            again.load_ghosts()
        self.assertEqual([(g.label, g.box, g.dwelled) for g in again.tracker.ghosts],
                         [("car", (0.6, 0.71, 0.8, 0.9), {"driveway"})])
        cam.ghosts_file().write_text("{not json")
        with contextlib.redirect_stdout(io.StringIO()):
            third = camera(root)
            third.load_ghosts()  # a bad file is ignored, not fatal
        self.assertEqual(third.tracker.ghosts, [])


class HeartbeatTest(unittest.TestCase):
    def test_a_wedged_inference_stops_the_heartbeat(self):
        """TEST-16: the heartbeat behind PorchlightDetectorDown came from the main thread, so a model stuck in one
        inference (every camera blocked) still looked alive."""
        cam = camera(Path(tempfile.mkdtemp()))
        cam.model.busy_since = None
        self.assertEqual(pd.heartbeat([cam], 1000.0), 1000.0)
        cam.model.busy_since = 990.0  # a normal inference in progress
        self.assertEqual(pd.heartbeat([cam], 1000.0), 1000.0)
        self.assertEqual(pd.heartbeat([cam], 990.0 + pd.INFER_HUNG_S + 1), 990.0)
        self.assertEqual(pd.heartbeat([], 1000.0), 1000.0)


class ZonesTest(unittest.TestCase):
    def test_a_camera_with_no_zones_gets_the_same_list_every_frame(self):  # PY-21: the per-frame caches compare by identity
        root = Path(tempfile.mkdtemp())
        (root / "zones.json").write_text(json.dumps({"cameras": {"back_yard": [{"id": "z", "points": [[0, 0], [1, 0], [1, 1]]}]}}))
        z = pd.Zones(root / "zones.json")
        self.assertIs(z.for_camera("kitchen"), z.for_camera("kitchen"))
        self.assertIs(z.for_camera("back_yard"), z.for_camera("back_yard"))


class WalkingModel:
    """One person walking straight down the picture, 5% of the frame per inference (feet from y 0.30 down)."""
    side = 32

    def __init__(self):
        self.n = 0

    def infer(self, rgb):
        lg, boxes = np.full((300, 91), -12.0, np.float32), np.zeros((300, 4), np.float32)
        lg[0, 1] = 3.0  # person, ~0.95
        boxes[0] = [0.5, 0.3 + 0.05 * self.n - 0.1, 0.1, 0.2]  # cx, cy, w, h
        self.n += 1
        return lg, boxes, 1.0


class LineCrossingTest(unittest.TestCase):
    def run_walk(self, zones):
        h = Harness([20], step=0.4)
        (h.root / "zones.json").write_text(json.dumps({"cameras": {"music_room": zones}}))
        h.cam.model = WalkingModel()
        h.run()
        return [json.loads(x) for f in sorted((h.root / "events").glob("*.jsonl")) for x in f.read_text().splitlines()]

    def test_a_crossing_goes_in_the_zones_record_and_the_end(self):
        line = {"id": "front_walk", "kind": "line", "name": "Front walk", "points": [[0.1, 0.6], [0.9, 0.6]],
                "labels": [], "alert": True, "direction": "right"}  # toward the bottom of the picture
        recs = self.run_walk([line])
        start = next(r for r in recs if r["type"] == "start")
        self.assertNotIn("crossed", start)  # confirmed before it reached the line
        mid = [r for r in recs if r["type"] == "zones" and r.get("crossed")]
        self.assertEqual(len(mid), 1)
        self.assertEqual(mid[0]["crossed"], ["front_walk"])
        end = next(r for r in recs if r["type"] == "end")
        self.assertEqual(end["crossed"], ["front_walk"])
        self.assertEqual(end["zones"], [])  # a line is never a zone

    def test_the_wrong_way_and_no_lines_write_nothing_new(self):
        away = {"id": "front_walk", "kind": "line", "name": "Front walk", "points": [[0.1, 0.6], [0.9, 0.6]],
                "labels": [], "alert": True, "direction": "left"}
        recs = self.run_walk([away])
        self.assertTrue(recs)
        self.assertFalse(any("crossed" in r for r in recs))
        self.assertFalse(any(r["type"] == "zones" for r in recs))
        self.assertFalse(any("crossed" in r for r in self.run_walk([])))  # records stay as they were without lines


class PathRecordTest(unittest.TestCase):
    """The approach check: a person's path in the start, "path" and end records, on a camera whose zone asks for it."""

    ZONE = {"id": "porch", "kind": "zone", "name": "Porch", "points": [[0, 0.9], [1, 0.9], [1, 1]], "labels": ["person"],
            "alert": True, "minSize": 0.5}

    def test_the_path_goes_out_as_the_person_walks(self):
        recs = LineCrossingTest.run_walk(self, [self.ZONE])
        start = next(r for r in recs if r["type"] == "start")
        self.assertEqual(len(start["path"]), 3)  # confirmed on the third detection
        mid = [r for r in recs if r["type"] == "path"]
        self.assertTrue(mid)
        for r in mid:
            self.assertEqual((r["id"], r["start"], r["path"][0]), (start["id"], start["start"], start["path"][0]))
        end = next(r for r in recs if r["type"] == "end")
        self.assertGreaterEqual(len(end["path"]), len(mid[-1]["path"]))
        self.assertGreater(end["path"][-1][2], start["path"][-1][2])  # feet moved down the picture
        for r in (start, *mid, end):  # the height two detections in a row had goes with every path
            self.assertGreater(r["held"], 0)
            self.assertLessEqual(r["held"], max(x[3] for x in r["path"]))

    def test_nothing_new_is_written_without_the_zone(self):
        for zones in ([], [{**self.ZONE, "minSize": 0}], [{**self.ZONE, "labels": ["car"]}]):
            recs = LineCrossingTest.run_walk(self, zones)
            self.assertTrue(recs)
            self.assertFalse(any("path" in r or "held" in r or r["type"] == "path" for r in recs))

    def test_an_orphan_keeps_its_path(self):
        root = Path(tempfile.mkdtemp())
        w = pd.Writer(root)
        t = pd.time.time() - 60
        w.event({"type": "start", "id": "a", "camera": "c", "label": "person", "start": t, "score": 0.9, "box": [0, 0, 1, 1], "path": [[0, 0.5, 0.6, 0.1]]})
        w.event({"type": "path", "id": "a", "camera": "c", "label": "person", "start": t, "at": t + 5, "path": [[0, 0.5, 0.6, 0.1], [5, 0.5, 0.7, 0.3]], "held": 0.2})
        self.assertEqual(w.close_orphans(), ["a"])
        recs = [json.loads(x) for f in (root / "events").glob("*.jsonl") for x in f.read_text().splitlines()]
        end = next(r for r in recs if r["type"] == "end")
        self.assertEqual(end["path"][-1], [5, 0.5, 0.7, 0.3])
        self.assertEqual(end["held"], 0.2)
        self.assertAlmostEqual(end["end"], t + 5, places=2)


class OrphanTest(unittest.TestCase):
    """CORE-1: a detector killed without close_open (OOM, SIGKILL, segfault) leaves starts with no end; the next run
    ends them at their last sighting, so the app doesn't fold every later track into that old moment."""

    T = 1792090000.0  # 2026-10-15 UTC

    def write(self, root: Path, day: str, recs):
        d = root / "events"
        d.mkdir(parents=True, exist_ok=True)
        with open(d / f"{day}.jsonl", "a") as f:
            for r in recs:
                f.write(r if isinstance(r, str) else json.dumps(r) + "\n")  # a str: a cut-off line, no newline

    def read(self, root: Path, day: str):
        return [json.loads(x) for x in (root / "events" / f"{day}.jsonl").read_text().splitlines() if x.endswith("}")]

    def test_ends_what_the_last_run_left_open_at_its_last_sighting(self):
        root, T = Path(tempfile.mkdtemp()), self.T
        base = {"camera": "front_porch", "label": "person", "score": 0.8, "box": [0.1, 0.2, 0.3, 0.9],
                "zones": [], "current": [], "dwelled": []}
        self.write(root, "2026-10-14", [{**base, "type": "start", "id": "y1", "start": T - 86000}])  # yesterday, open
        self.write(root, "2026-10-15", [
            {**base, "type": "start", "id": "a1", "start": T - 100, "snapshot": "2026-10-15/a1.jpg"},
            {"type": "zones", "id": "a1", "camera": "front_porch", "label": "person", "start": T - 100, "at": T - 90,
             "zones": ["porch"], "current": ["porch"], "dwelled": ["porch"]},
            {**base, "type": "start", "id": "b1", "start": T - 80},
            {**base, "type": "end", "id": "b1", "start": T - 80, "end": T - 70},
            '{"type": "start", "id": "c1", "cam',  # the line the kill cut off
        ])
        w = pd.Writer(root)
        self.assertEqual(sorted(w.close_orphans(now=T)), ["a1", "y1"])
        ends = [r for r in self.read(root, "2026-10-15") if r.get("orphaned")]
        self.assertEqual(len(ends), 1)
        e = ends[0]
        self.assertEqual((e["type"], e["id"], e["start"], e["end"]), ("end", "a1", T - 100, T - 90))
        self.assertEqual((e["zones"], e["dwelled"], e["current"]), (["porch"], ["porch"], []))
        self.assertEqual(e["snapshot"], "2026-10-15/a1.jpg")
        y = [r for r in self.read(root, "2026-10-14") if r.get("orphaned")]
        self.assertEqual([(r["id"], r["end"]) for r in y], [("y1", T - 86000)])
        self.assertEqual(w.close_orphans(now=T), [])  # nothing left open: a second start writes nothing

    def test_an_orphan_keeps_the_lines_it_crossed(self):
        root, T = Path(tempfile.mkdtemp()), self.T
        base = {"camera": "front_porch", "label": "person", "start": T - 100}
        self.write(root, "2026-10-15", [
            {**base, "type": "start", "id": "a1", "score": 0.8, "box": [0.1, 0.2, 0.3, 0.9], "zones": [], "current": [],
             "dwelled": []},
            {**base, "type": "zones", "id": "a1", "at": T - 95, "zones": [], "current": [], "dwelled": [], "crossed": ["walk"]},
            {**base, "type": "zones", "id": "a1", "at": T - 90, "zones": ["porch"], "current": ["porch"], "dwelled": []},
        ])
        pd.Writer(root).close_orphans(now=T)
        e = next(r for r in self.read(root, "2026-10-15") if r.get("orphaned"))
        self.assertEqual((e["crossed"], e["zones"], e["end"]), (["walk"], ["porch"], T - 90))

    def test_no_event_files_is_a_no_op(self):
        self.assertEqual(pd.Writer(Path(tempfile.mkdtemp())).close_orphans(now=self.T), [])


class WhiteProc(FakeProc):
    """A decoder of plain white frames."""

    def read(self, n):
        return b"\xff" * n if FakeProc.read(self, n) else b""


class PrivacyTest(unittest.TestCase):
    """Privacy areas (zone kind "privacy", 2026-12): the model never sees them and every picture written has them black."""

    def test_privacy_area_is_black_for_the_model_and_in_every_snapshot(self):
        import cv2
        h = Harness([8], step=0.4)
        window = {"id": "window", "kind": "privacy", "name": "Window", "points": [[0.5, 0], [1, 0], [1, 1], [0.5, 1]]}
        (h.root / "zones.json").write_text(json.dumps({"cameras": {"music_room": [window]}}))
        seen = []

        class PersonModel(FakeModel):
            def infer(self, rgb):
                seen.append(rgb.copy())
                logits = np.full((300, 91), -12.0, np.float32)
                logits[0, 1] = 6.0  # a person (COCO 1) in the left half
                boxes = np.zeros((300, 4), np.float32)
                boxes[0] = (0.25, 0.5, 0.2, 0.6)
                return logits, boxes, 1.0

        h.cam.model = PersonModel()
        h.cam.spawn = lambda w, hh: WhiteProc(8, h.clock, 0.4)
        h.run()
        self.assertTrue(seen)
        for f in seen:
            self.assertEqual(int(f[:, W // 2 + 1:].max()), 0)  # the privacy half: black (grown by a pixel)
            self.assertEqual(int(f[:, :W // 2 - 2].min()), 255)  # the rest as decoded
        snaps = sorted((h.root / "snapshots").rglob("*.jpg"))
        frame = next(p for p in snaps if "-" not in p.stem)
        thumb = next(p for p in snaps if p.stem.endswith("-thumb"))
        self.assertTrue(any(p.stem.endswith("-crop") for p in snaps))
        img = cv2.imread(str(frame))
        self.assertLess(int(img[:, W // 2 + 4:].max()), 40)  # black, give or take JPEG noise
        self.assertGreater(int(img[2:-2, 2:7].min()), 200)  # left of the person's box: still white
        small = cv2.imread(str(thumb))
        self.assertLess(int(small[:, small.shape[1] // 2 + 12:].max()), 40)

    def test_an_alerts_only_pause_keeps_detecting(self):
        """The indoor rule's pauseWhat "alerts": such cameras are under "quiet" in pause.json, which the detector ignores."""
        root = Path(tempfile.mkdtemp())
        (root / "pause.json").write_text(json.dumps({"at": pd.time.time(), "paused": {}, "history": [], "quiet": {"music_room": 1}}))
        self.assertFalse(pd.Pause(root / "pause.json").paused("music_room"))

    def test_no_privacy_area_leaves_the_frame_as_it_is(self):
        rgb = np.full((4, 6, 3), 200, np.uint8)
        self.assertIs(pd.black_out(rgb, None), rgb)

if __name__ == "__main__":
    unittest.main()
